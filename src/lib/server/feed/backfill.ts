import {
  MAX_DIAGNOSTIC_ERROR_LENGTH,
  redactBoundedSecrets,
} from '#lib/server/ai/redact.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  hasStoredSensitiveFeedCredentials,
  inspectStoredFeedSecrets,
  redactUrlCredentials,
  resolveStoredFeedOutboundHeaders,
} from '#lib/server/feed-auth.ts';
import type { SafeFetchError } from '#lib/server/network.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { isSavedPagesFeedRow } from '#lib/server/saved-pages.ts';
import {
  getGlobalAutoMarkReadDays,
  resolveEffectiveAutoMarkReadDays,
} from '#lib/server/settings.ts';
import { normalizeFeedSourceUrl } from '#lib/server/source-url.ts';
import { isWebhookFeedRow } from '#lib/server/webhook-ingest.ts';
import { fetchFeed } from './fetcher.ts';
import { commitFetchedFeedResult } from './ingester.ts';

export const DEFAULT_BACKFILL_MAX_PAGES = 3;
export const HARD_BACKFILL_MAX_PAGES = 5;
export const HARD_BACKFILL_MAX_ITEMS = 200;

export type BackfillStopReason =
  | 'no_cursor'
  | 'page_limit'
  | 'item_limit'
  | 'end_of_archive'
  | 'cycle'
  | 'empty_page'
  | 'no_new_articles'
  | 'canceled'
  | 'fetch_error';

export type BackfillFeedResult =
  | {
      ok: true;
      pagesFetched: number;
      articlesFound: number;
      articlesNew: number;
      nextPageUrl: string | null;
      exhausted: boolean;
      stopReason: BackfillStopReason;
      autoMarkReadDays: number;
    }
  | {
      ok: false;
      status: number;
      error: string;
      reason?: string;
      errorCode?: SafeFetchError['code'];
      pagesFetched?: number;
      articlesFound?: number;
      articlesNew?: number;
      nextPageUrl?: string | null;
      autoMarkReadDays?: number;
    };

type BackfillFeedRow = {
  id: string;
  url: string;
  enabled: number | null;
  next_page_url: string | null;
  next_page_offset: number | null;
  source_type: string | null;
  use_proxy: number | null;
  auth_username: string | null;
  auth_password: string | null;
  cookie_header: string | null;
  user_agent: string | null;
  custom_headers: string | null;
  auto_mark_read_days: number | null;
};

function parseBackfillMetadataObject(
  sourceMetadata: string | null | undefined,
): Record<string, unknown> {
  if (!sourceMetadata || typeof sourceMetadata !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(sourceMetadata);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    // Ignore malformed metadata JSON and treat as empty object.
  }
  return {};
}

export function isBackfillExhaustedInMetadata(
  sourceMetadata: string | null | undefined,
): boolean {
  return parseBackfillMetadataObject(sourceMetadata).backfillExhausted === true;
}

export function writeBackfillExhaustedMetadata(
  sourceMetadata: string | null | undefined,
  exhausted = true,
): string {
  const next = parseBackfillMetadataObject(sourceMetadata);
  if (exhausted) {
    next.backfillExhausted = true;
  } else {
    delete next.backfillExhausted;
  }
  return JSON.stringify(next);
}

export function clearBackfillExhaustedMetadata(
  sourceMetadata: string | null | undefined,
): string {
  const next = parseBackfillMetadataObject(sourceMetadata);
  delete next.backfillExhausted;
  return JSON.stringify(next);
}

function sanitizeHttpCursorUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function normalizeCursorOffset(value: unknown): number {
  const num = Number(value ?? 0);
  if (!Number.isInteger(num) || num <= 0) return 0;
  return num;
}

function getOriginOrNull(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function normalizeBackfillMaxPages(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_BACKFILL_MAX_PAGES;
  }
  const rounded = Math.floor(value);
  if (rounded < 1) return 1;
  return Math.min(HARD_BACKFILL_MAX_PAGES, rounded);
}

export async function backfillFeedArchive(options: {
  feedId: string;
  maxPages?: number;
  now?: number | (() => number);
}): Promise<BackfillFeedResult> {
  const db = getDb();
  const { feedId } = options;
  const maxPages = normalizeBackfillMaxPages(options.maxPages);
  const resolveNow = () =>
    typeof options.now === 'function'
      ? options.now()
      : (options.now ?? Date.now());

  const feedRecord = db
    .prepare(
      `SELECT id, url, enabled, next_page_url, next_page_offset, source_type, use_proxy,
              auth_username, auth_password, cookie_header, user_agent,
              custom_headers, auto_mark_read_days
       FROM feeds
       WHERE id = ?`,
    )
    .get(feedId) as BackfillFeedRow | undefined;

  if (!feedRecord || isSavedPagesFeedRow(feedRecord)) {
    return { ok: false, status: 404, error: 'Feed not found' };
  }

  if (!feedRecord.enabled) {
    return {
      ok: false,
      status: 409,
      error: 'Feed is paused. Enable it before fetching older posts.',
      reason: 'feed_disabled',
    };
  }

  if (feedRecord.source_type === 'web_scrape' || isWebhookFeedRow(feedRecord)) {
    return {
      ok: false,
      status: 400,
      error: 'Archive backfill is not supported for this feed type.',
      reason: 'unsupported_source_type',
    };
  }

  const autoMarkReadDays = resolveEffectiveAutoMarkReadDays(
    feedRecord.auto_mark_read_days,
    getGlobalAutoMarkReadDays(db),
  );

  const updateCursorIfExpected = (params: {
    expectedCursor: string | null;
    expectedOffset: number;
    nextCursor: string | null;
    nextOffset: number;
    markExhausted?: boolean;
  }): boolean => {
    return db
      .transaction(() => {
        const shouldMarkExhausted = Boolean(params.markExhausted);
        let nextSourceMetadata: string | null = null;
        if (shouldMarkExhausted) {
          const currentRow = db
            .prepare(
              `SELECT source_metadata
               FROM feeds
               WHERE id = ?
                 AND enabled = 1
                 AND url = ?
                 AND next_page_url IS ?
                 AND COALESCE(next_page_offset, 0) = ?`,
            )
            .get(
              feedId,
              feedRecord.url,
              params.expectedCursor,
              params.expectedOffset,
            ) as { source_metadata: string | null } | undefined;
          if (!currentRow) return false;
          nextSourceMetadata = writeBackfillExhaustedMetadata(
            currentRow.source_metadata,
            true,
          );
        }
        const result = db
          .prepare(
            `UPDATE feeds
             SET next_page_url = ?,
                 next_page_offset = ?,
                 ${shouldMarkExhausted ? 'source_metadata = ?,' : ''}
                 updated_at = ?
             WHERE id = ?
               AND enabled = 1
               AND url = ?
               AND next_page_url IS ?
               AND COALESCE(next_page_offset, 0) = ?`,
          )
          .run(
            params.nextCursor,
            params.nextCursor !== null
              ? normalizeCursorOffset(params.nextOffset)
              : 0,
            ...(shouldMarkExhausted ? [nextSourceMetadata] : []),
            resolveNow(),
            feedId,
            feedRecord.url,
            params.expectedCursor,
            params.expectedOffset,
          );
        return result.changes > 0;
      })
      .immediate();
  };

  const readLiveCursor = (): string | null => {
    const row = db
      .prepare('SELECT url, next_page_url FROM feeds WHERE id = ?')
      .get(feedId) as { url: string; next_page_url: string | null } | undefined;
    if (!row || row.url !== feedRecord.url) return null;
    return sanitizeHttpCursorUrl(row.next_page_url);
  };

  const initialOffset = normalizeCursorOffset(feedRecord.next_page_offset);
  const initialCursor = sanitizeHttpCursorUrl(feedRecord.next_page_url);
  if (!initialCursor) {
    if (feedRecord.next_page_url || initialOffset > 0) {
      updateCursorIfExpected({
        expectedCursor: feedRecord.next_page_url,
        expectedOffset: initialOffset,
        nextCursor: null,
        nextOffset: 0,
      });
    }
    return {
      ok: true,
      pagesFetched: 0,
      articlesFound: 0,
      articlesNew: 0,
      nextPageUrl: null,
      exhausted: true,
      stopReason: 'no_cursor',
      autoMarkReadDays,
    };
  }

  const secretState = inspectStoredFeedSecrets(feedRecord);
  if (secretState.unreadableError) {
    return {
      ok: false,
      status: 422,
      error: secretState.unreadableError,
      nextPageUrl: initialCursor,
      autoMarkReadDays,
    };
  }

  const outboundHeaders = resolveStoredFeedOutboundHeaders(feedRecord, {
    strictSecretRead: true,
  });
  const feedExtraSecrets = [
    secretState.authPassword,
    secretState.cookieHeader,
    ...Object.values(secretState.customHeaders),
  ];
  const proxyBaseUrl =
    outboundHeaders.hasSensitiveAuthHeaders ||
    hasStoredSensitiveFeedCredentials(feedRecord)
      ? undefined
      : getConfiguredProxyBaseUrl();

  const primaryOrigin = getOriginOrNull(feedRecord.url);
  const visitedUrls = new Set<string>([normalizeFeedSourceUrl(feedRecord.url)]);

  let currentUrl: string | null = initialCursor;
  let currentOffset = initialOffset;
  let expectedDbCursor: string | null = feedRecord.next_page_url;
  let expectedDbOffset = initialOffset;
  let pagesFetched = 0;
  let totalArticlesFound = 0;
  let totalArticlesNew = 0;
  let totalItemsProcessed = 0;
  let exhausted = false;
  let stopReason: BackfillStopReason = 'page_limit';

  while (
    currentUrl &&
    pagesFetched < maxPages &&
    totalItemsProcessed < HARD_BACKFILL_MAX_ITEMS
  ) {
    const canonicalCurrent = normalizeFeedSourceUrl(currentUrl);
    if (visitedUrls.has(canonicalCurrent)) {
      const cleared = updateCursorIfExpected({
        expectedCursor: expectedDbCursor,
        expectedOffset: expectedDbOffset,
        nextCursor: null,
        nextOffset: 0,
        markExhausted: true,
      });
      if (!cleared) {
        return {
          ok: true,
          pagesFetched,
          articlesFound: totalArticlesFound,
          articlesNew: totalArticlesNew,
          nextPageUrl: readLiveCursor(),
          exhausted: false,
          stopReason: 'canceled',
          autoMarkReadDays,
        };
      }
      currentUrl = null;
      exhausted = true;
      stopReason = 'cycle';
      break;
    }
    visitedUrls.add(canonicalCurrent);

    const pageOrigin = getOriginOrNull(currentUrl);
    const sameOrigin = Boolean(
      primaryOrigin && pageOrigin && pageOrigin === primaryOrigin,
    );

    const fetchResult = await fetchFeed(currentUrl, {
      discover: false,
      adoptSelfLink: false,
      proxyBaseUrl: feedRecord.use_proxy ? proxyBaseUrl : undefined,
      ...(outboundHeaders.userAgent
        ? { userAgent: outboundHeaders.userAgent }
        : {}),
      ...(sameOrigin && outboundHeaders.authorization
        ? { authorization: outboundHeaders.authorization }
        : {}),
      ...(sameOrigin && outboundHeaders.cookie
        ? { cookie: outboundHeaders.cookie }
        : {}),
      ...(sameOrigin && outboundHeaders.customHeaders
        ? { customHeaders: outboundHeaders.customHeaders }
        : {}),
    });

    if (!fetchResult.success) {
      const safeError = redactBoundedSecrets(
        redactUrlCredentials(
          fetchResult.error || 'Failed to fetch older archive page',
        ),
        MAX_DIAGNOSTIC_ERROR_LENGTH,
        feedExtraSecrets,
      );
      const isSafetyOrUrlBlock =
        fetchResult.errorCode === 'private_network' ||
        fetchResult.errorCode === 'invalid_url' ||
        fetchResult.errorCode === 'unsafe_redirect';
      if (isSafetyOrUrlBlock) {
        const cleared = updateCursorIfExpected({
          expectedCursor: expectedDbCursor,
          expectedOffset: expectedDbOffset,
          nextCursor: null,
          nextOffset: 0,
          markExhausted: true,
        });
        currentUrl = cleared ? null : readLiveCursor();
      } else {
        currentUrl = readLiveCursor();
      }
      return {
        ok: false,
        status: isSafetyOrUrlBlock ? 422 : 502,
        error: safeError,
        ...(fetchResult.errorCode ? { errorCode: fetchResult.errorCode } : {}),
        pagesFetched,
        articlesFound: totalArticlesFound,
        articlesNew: totalArticlesNew,
        nextPageUrl: currentUrl,
        autoMarkReadDays,
      };
    }

    if (fetchResult.items.length === 0) {
      const cleared = updateCursorIfExpected({
        expectedCursor: expectedDbCursor,
        expectedOffset: expectedDbOffset,
        nextCursor: null,
        nextOffset: 0,
        markExhausted: true,
      });
      if (!cleared) {
        return {
          ok: true,
          pagesFetched,
          articlesFound: totalArticlesFound,
          articlesNew: totalArticlesNew,
          nextPageUrl: readLiveCursor(),
          exhausted: false,
          stopReason: 'canceled',
          autoMarkReadDays,
        };
      }
      currentUrl = null;
      exhausted = true;
      stopReason = 'empty_page';
      break;
    }

    const rawNextCursor = sanitizeHttpCursorUrl(fetchResult.nextPageUrl);
    const nextCursorIsCycle =
      rawNextCursor !== null &&
      visitedUrls.has(normalizeFeedSourceUrl(rawNextCursor));
    const candidateNextUrl =
      rawNextCursor && !nextCursorIsCycle ? rawNextCursor : null;

    if (currentOffset >= fetchResult.items.length) {
      const advanced = updateCursorIfExpected({
        expectedCursor: expectedDbCursor,
        expectedOffset: expectedDbOffset,
        nextCursor: candidateNextUrl,
        nextOffset: 0,
        markExhausted: candidateNextUrl === null,
      });
      if (!advanced) {
        return {
          ok: true,
          pagesFetched,
          articlesFound: totalArticlesFound,
          articlesNew: totalArticlesNew,
          nextPageUrl: readLiveCursor(),
          exhausted: false,
          stopReason: 'canceled',
          autoMarkReadDays,
        };
      }
      pagesFetched += 1;
      currentUrl = candidateNextUrl;
      currentOffset = 0;
      expectedDbCursor = candidateNextUrl;
      expectedDbOffset = 0;
      if (!currentUrl) {
        exhausted = true;
        stopReason = nextCursorIsCycle ? 'cycle' : 'end_of_archive';
        break;
      }
      continue;
    }

    const remainingCapacity = HARD_BACKFILL_MAX_ITEMS - totalItemsProcessed;
    const remainingPageItems = fetchResult.items.length - currentOffset;
    const hitItemCapOnPage = remainingPageItems > remainingCapacity;
    const boundedItems = hitItemCapOnPage
      ? fetchResult.items.slice(
          currentOffset,
          currentOffset + remainingCapacity,
        )
      : fetchResult.items.slice(currentOffset);

    // If this page was truncated by the hard item cap, retain currentUrl and
    // persist the bounded resume offset so the next backfill request ingests
    // the remaining tail of this page.
    const nextCursorToStore = hitItemCapOnPage ? currentUrl : candidateNextUrl;
    const nextOffsetToStore = hitItemCapOnPage
      ? currentOffset + boundedItems.length
      : 0;

    const commitOutcome = commitFetchedFeedResult({
      feedId,
      fetchResult: {
        ...fetchResult,
        items: boundedItems,
      },
      now: options.now,
      expectedUrl: feedRecord.url,
      expectedNextPageUrl: expectedDbCursor,
      expectedNextPageOffset: expectedDbOffset,
      archiveMode: true,
      nextPageUrl: nextCursorToStore,
      nextPageOffset: nextOffsetToStore,
      clearCursorIfNoNewArticles: !hitItemCapOnPage,
    });

    if (commitOutcome.skipped) {
      return {
        ok: true,
        pagesFetched,
        articlesFound: totalArticlesFound,
        articlesNew: totalArticlesNew,
        nextPageUrl: readLiveCursor(),
        exhausted: false,
        stopReason: 'canceled',
        autoMarkReadDays,
      };
    }

    pagesFetched += 1;
    totalArticlesFound += boundedItems.length;
    totalArticlesNew += commitOutcome.articlesNew;
    totalItemsProcessed += boundedItems.length;

    if (!hitItemCapOnPage && commitOutcome.articlesNew === 0) {
      currentUrl = null;
      exhausted = true;
      stopReason = 'no_new_articles';
      break;
    }

    expectedDbCursor = nextCursorToStore;
    expectedDbOffset = nextOffsetToStore;

    if (hitItemCapOnPage) {
      stopReason = 'item_limit';
      break;
    }

    currentUrl = candidateNextUrl;
    currentOffset = 0;
    if (!currentUrl) {
      exhausted = true;
      stopReason = nextCursorIsCycle ? 'cycle' : 'end_of_archive';
      break;
    }

    if (totalItemsProcessed >= HARD_BACKFILL_MAX_ITEMS) {
      stopReason = 'item_limit';
      break;
    }
  }

  return {
    ok: true,
    pagesFetched,
    articlesFound: totalArticlesFound,
    articlesNew: totalArticlesNew,
    nextPageUrl: currentUrl,
    exhausted,
    stopReason,
    autoMarkReadDays,
  };
}
