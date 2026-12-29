import {
  MAX_DIAGNOSTIC_ERROR_LENGTH,
  redactBoundedSecrets,
} from '#lib/server/ai/redact.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  hasStoredSensitiveFeedCredentials,
  inspectStoredFeedSecrets,
  resolveStoredFeedOutboundHeaders,
} from '#lib/server/feed-auth.ts';
import type { SafeFetchError } from '#lib/server/network.ts';
import { redactUrlCredentials } from '#lib/server/opml.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { isSavedPagesFeedRow } from '#lib/server/saved-pages.ts';
import {
  getGlobalAutoMarkReadDays,
  resolveEffectiveAutoMarkReadDays,
} from '#lib/server/settings.ts';
import { normalizeFeedSourceUrl } from '#lib/server/source-url.ts';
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
  source_type: string | null;
  use_proxy: number | null;
  auth_username: string | null;
  auth_password: string | null;
  cookie_header: string | null;
  user_agent: string | null;
  custom_headers: string | null;
  auto_mark_read_days: number | null;
};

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
      `SELECT id, url, enabled, next_page_url, source_type, use_proxy,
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

  const autoMarkReadDays = resolveEffectiveAutoMarkReadDays(
    feedRecord.auto_mark_read_days,
    getGlobalAutoMarkReadDays(db),
  );

  const initialCursor = sanitizeHttpCursorUrl(feedRecord.next_page_url);
  if (!initialCursor) {
    if (feedRecord.next_page_url) {
      db.prepare(
        'UPDATE feeds SET next_page_url = NULL, updated_at = ? WHERE id = ? AND url = ?',
      ).run(resolveNow(), feedId, feedRecord.url);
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

  const clearCursor = () => {
    db.prepare(
      'UPDATE feeds SET next_page_url = NULL, updated_at = ? WHERE id = ? AND url = ?',
    ).run(resolveNow(), feedId, feedRecord.url);
  };

  let currentUrl: string | null = initialCursor;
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
      clearCursor();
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
        clearCursor();
        currentUrl = null;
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
      clearCursor();
      currentUrl = null;
      exhausted = true;
      stopReason = 'empty_page';
      break;
    }

    const remainingCapacity = HARD_BACKFILL_MAX_ITEMS - totalItemsProcessed;
    const hitItemCapOnPage = fetchResult.items.length > remainingCapacity;
    const boundedItems = hitItemCapOnPage
      ? fetchResult.items.slice(0, remainingCapacity)
      : fetchResult.items;

    const rawNextCursor = sanitizeHttpCursorUrl(fetchResult.nextPageUrl);
    const nextCursorIsCycle =
      rawNextCursor !== null &&
      visitedUrls.has(normalizeFeedSourceUrl(rawNextCursor));
    const candidateNextUrl =
      rawNextCursor && !nextCursorIsCycle ? rawNextCursor : null;

    // If this page was truncated by the hard item cap, retain currentUrl so the
    // next backfill request can ingest the remaining items from this page.
    const nextCursorToStore = hitItemCapOnPage ? currentUrl : candidateNextUrl;

    const commitOutcome = commitFetchedFeedResult({
      feedId,
      fetchResult: {
        ...fetchResult,
        items: boundedItems,
      },
      now: options.now,
      expectedUrl: feedRecord.url,
      archiveMode: true,
      nextPageUrl: nextCursorToStore,
    });

    if (commitOutcome.skipped) {
      return {
        ok: true,
        pagesFetched,
        articlesFound: totalArticlesFound,
        articlesNew: totalArticlesNew,
        nextPageUrl: currentUrl,
        exhausted: false,
        stopReason: 'canceled',
        autoMarkReadDays,
      };
    }

    pagesFetched += 1;
    totalArticlesFound += boundedItems.length;
    totalArticlesNew += commitOutcome.articlesNew;
    totalItemsProcessed += boundedItems.length;

    if (commitOutcome.articlesNew === 0) {
      clearCursor();
      currentUrl = null;
      exhausted = true;
      stopReason = 'no_new_articles';
      break;
    }

    if (hitItemCapOnPage) {
      stopReason = 'item_limit';
      break;
    }

    currentUrl = candidateNextUrl;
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
