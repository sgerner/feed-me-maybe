import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import * as archiveModule from '#lib/server/archive.ts';
import type {
  PublisherArticleResult,
  PublisherFetchFailure,
} from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import { enqueuePostCrawlEnrichment } from '#lib/server/feed/job-queue.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  applyPreferenceModelToArticle,
  hasExplicitHide,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { broadcast } from '#lib/server/realtime.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';

const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;

export type ArticleCrawlOutcome =
  | {
      status: 'upgraded';
      upgraded: true;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
    }
  | {
      status: 'unchanged';
      upgraded: false;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
    }
  | {
      status: 'skipped';
      upgraded: false;
      reason: string;
    }
  | {
      status: 'failed';
      upgraded: false;
      error: string;
      retryable: boolean;
      temporary: boolean;
      httpStatus?: number;
      retryAt?: number;
      ssrfBlocked?: boolean;
      reason?: string;
    };

export type ArticleCrawlRow = {
  id: string;
  feed_id: string;
  url: string;
  external_url: string | null;
  summary: string | null;
  content: string | null;
  body_origin: string | null;
  image_url: string | null;
  read: number | null;
  saved: number | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  cleared_at: number | null;
  feed_enabled: number | null;
  feed_use_proxy: number | null;
  feed_fetch_full_text: number | null;
  feed_css_selector: string | null;
};

const ARTICLE_CRAWL_SELECT_SQL = `
  SELECT a.id, a.feed_id, a.url, a.external_url, a.summary, a.content,
         a.body_origin, a.image_url, a.read, a.saved, a.hidden, a.rejected,
         a.thumbs_down, a.cleared_at,
         f.enabled AS feed_enabled,
         f.use_proxy AS feed_use_proxy,
         f.fetch_full_text AS feed_fetch_full_text,
         f.css_selector AS feed_css_selector
  FROM articles a
  JOIN feeds f ON f.id = a.feed_id
  WHERE a.id = ?
`;

export function getArticleCrawlRow(
  articleId: string,
  db = getDb(),
): ArticleCrawlRow | undefined {
  return db.prepare(ARTICLE_CRAWL_SELECT_SQL).get(articleId) as
    ArticleCrawlRow | undefined;
}

function isBlockedByArticleHide(
  articleId: string,
  row: Pick<ArticleCrawlRow, 'hidden' | 'read'>,
): boolean {
  if (!row.hidden) return false;
  // An open article auto-hidden by `hide_on_open` (`read = 1` without explicit hide)
  // should still finish extracting full text for the active reader.
  return !row.read || hasExplicitHide(articleId);
}

function getCrawlSkipOutcome(
  row: ArticleCrawlRow | undefined,
  options: { interactive?: boolean; force?: boolean },
): Extract<ArticleCrawlOutcome, { status: 'skipped' }> | null {
  if (!row) {
    return { status: 'skipped', upgraded: false, reason: 'article_not_found' };
  }
  if (
    !options.interactive &&
    !options.force &&
    row.saved &&
    (row.body_origin === 'full' || row.body_origin === 'crawled')
  ) {
    return { status: 'skipped', upgraded: false, reason: 'article_saved' };
  }
  if (!options.interactive) {
    if (!row.feed_enabled || !row.feed_fetch_full_text) {
      return { status: 'skipped', upgraded: false, reason: 'feed_inactive' };
    }
    if (
      row.cleared_at != null ||
      (isBlockedByArticleHide(row.id, row) && !row.saved) ||
      row.rejected ||
      row.thumbs_down
    ) {
      return { status: 'skipped', upgraded: false, reason: 'article_hidden' };
    }
  }
  return null;
}

export function getArticlePublisherTargetUrl(
  row: Pick<ArticleCrawlRow, 'url' | 'external_url'>,
): string {
  return (row.external_url || '').trim() || row.url;
}

export async function fetchArticlePublisherContent(
  row: Pick<
    ArticleCrawlRow,
    'url' | 'external_url' | 'feed_use_proxy' | 'feed_css_selector'
  >,
): Promise<PublisherArticleResult | null> {
  const targetUrl = getArticlePublisherTargetUrl(row);
  if (!targetUrl) return null;
  const proxyBaseUrl = row.feed_use_proxy
    ? getConfiguredProxyBaseUrl()
    : undefined;
  const cssSelector = row.feed_css_selector?.trim() || undefined;
  const extracted = await archiveModule.fetchPublisherArticle(
    targetUrl,
    proxyBaseUrl,
    cssSelector,
  );
  return extracted?.content?.trim() ? extracted : null;
}

function fallbackClassifyPublisherException(
  err: unknown,
): PublisherFetchFailure {
  if (
    'classifyPublisherFetchException' in archiveModule &&
    typeof archiveModule.classifyPublisherFetchException === 'function'
  ) {
    return archiveModule.classifyPublisherFetchException(err);
  }
  const obj =
    err && typeof err === 'object' ? (err as Record<string, unknown>) : {};
  const httpStatus =
    typeof obj.httpStatus === 'number'
      ? obj.httpStatus
      : typeof obj.status === 'number'
        ? obj.status
        : undefined;
  const ssrfBlocked = obj.ssrfBlocked === true;
  const retryable = ssrfBlocked
    ? false
    : typeof obj.retryable === 'boolean'
      ? obj.retryable
      : typeof obj.temporary === 'boolean'
        ? obj.temporary
        : httpStatus !== undefined
          ? httpStatus === 408 ||
            httpStatus === 425 ||
            httpStatus === 429 ||
            (httpStatus >= 500 && httpStatus <= 599)
          : true;
  return {
    error:
      err instanceof Error && err.message
        ? err.message
        : 'Failed to fetch article from publisher',
    retryable,
    permanent: !retryable,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(typeof obj.retryAt === 'number' && Number.isFinite(obj.retryAt)
      ? { retryAt: obj.retryAt }
      : {}),
    ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
    reason: ssrfBlocked
      ? 'blocked_fetch'
      : httpStatus !== undefined
        ? 'http_error'
        : 'network_error',
    cause: err,
  };
}

export async function fetchArticlePublisherContentWithDiagnostics(
  row: Pick<
    ArticleCrawlRow,
    'url' | 'external_url' | 'feed_use_proxy' | 'feed_css_selector'
  >,
  options: { now?: number } = {},
): Promise<{
  value: PublisherArticleResult | null;
  failure: PublisherFetchFailure | null;
}> {
  const runPublisherFetch = () => fetchArticlePublisherContent(row);
  if (
    'withPublisherFetchDiagnostics' in archiveModule &&
    typeof archiveModule.withPublisherFetchDiagnostics === 'function'
  ) {
    const diagnosed = await archiveModule.withPublisherFetchDiagnostics(
      runPublisherFetch,
      options,
    );
    return {
      value: diagnosed.value,
      failure: diagnosed.failure ?? null,
    };
  }
  try {
    return { value: await runPublisherFetch(), failure: null };
  } catch (err) {
    return {
      value: null,
      failure: fallbackClassifyPublisherException(err),
    };
  }
}

export function updateArticleExtractedContent(
  articleId: string,
  options: {
    content: string;
    imageUrl?: string | null;
    now?: number;
    clearJev?: boolean;
    expectedContent?: string | null;
    resetAiMetadata?: boolean;
  },
  db = getDb(),
): boolean {
  const commitNow = options.now ?? Date.now();
  const hasExpectedContent = 'expectedContent' in options;
  const whereClause = hasExpectedContent
    ? 'WHERE id = ? AND content IS ?'
    : 'WHERE id = ?';
  const params = hasExpectedContent
    ? [
        options.content,
        options.imageUrl || null,
        commitNow,
        articleId,
        options.expectedContent ?? null,
      ]
    : [options.content, options.imageUrl || null, commitNow, articleId];

  const update = db
    .prepare(
      options.clearJev
        ? `
            UPDATE articles
            SET content = ?,
                body_origin = 'crawled',
                image_url = COALESCE(NULLIF(image_url, ''), ?),
                jev_score = NULL,
                jev_processed_at = NULL,
                jev_error = '',
                updated_at = ?
            ${whereClause}
          `
        : `
            UPDATE articles
            SET content = ?,
                body_origin = 'crawled',
                image_url = COALESCE(NULLIF(image_url, ''), ?),
                updated_at = ?
            ${whereClause}
          `,
    )
    .run(...params);

  if (!update.changes) return false;

  if (options.clearJev) {
    db.prepare(
      `
        DELETE FROM jobs
        WHERE type = 'jev_process'
          AND status IN ('completed', 'failed')
          AND json_valid(payload) = 1
          AND json_extract(payload, '$.articleId') = ?
      `,
    ).run(articleId);
  }

  if (options.resetAiMetadata) {
    db.prepare(
      `
        UPDATE article_ai_metadata
        SET analysis_status = 'pending',
            analysis_error = '',
            processed_at = NULL
        WHERE article_id = ?
      `,
    ).run(articleId);
  }

  return true;
}

function getStoredPlainTextLength(
  content: string | null | undefined,
  summary: string | null | undefined,
): number {
  return Math.max(
    stripHtml(content || '').length,
    stripHtml(summary || '').length,
  );
}

export async function crawlAndSaveArticleFullText(
  articleId: string,
  options: {
    /** Allow interactive reader extraction even if automatic feed crawling is off or article was auto-hidden on open. */
    interactive?: boolean;
    /** Allow overwriting longer stored bodies when a configured CSS selector matches non-empty prose. */
    force?: boolean;
    now?: number;
    attempt?: number;
    maxAttempts?: number;
  } = {},
): Promise<ArticleCrawlOutcome> {
  const db = getDb();
  const commitNow = options.now ?? Date.now();
  const initial = getArticleCrawlRow(articleId, db);
  const initialSkip = getCrawlSkipOutcome(initial, options);
  if (initialSkip || !initial) {
    if (initial && initialSkip?.reason === 'feed_inactive') {
      enqueuePostCrawlEnrichment(articleId, {
        feedId: initial.feed_id,
        allowProcessingCrawl: true,
        now: commitNow,
      });
    }
    return (
      initialSkip ?? {
        status: 'skipped',
        upgraded: false,
        reason: 'article_not_found',
      }
    );
  }

  if (!getArticlePublisherTargetUrl(initial)) {
    const error = 'Article has no publisher URL';
    broadcast('article_updated', {
      articleId,
      feedId: initial.feed_id,
      status: 'failed',
      upgraded: false,
      error,
    });
    return {
      status: 'failed',
      upgraded: false,
      error,
      retryable: false,
      temporary: false,
      reason: 'blocked_fetch',
    };
  }

  const retriesRemaining = (options.attempt ?? 1) < (options.maxAttempts ?? 1);
  const { value: extracted, failure } =
    await fetchArticlePublisherContentWithDiagnostics(initial, {
      now: options.now,
    });

  if (!extracted) {
    const error =
      failure?.error || 'Failed to extract full text from publisher';
    const retryable = failure?.retryable ?? false;
    if (!retryable || !retriesRemaining) {
      broadcast('article_updated', {
        articleId,
        feedId: initial.feed_id,
        status: 'failed',
        upgraded: false,
        error,
      });
    }
    return {
      status: 'failed',
      upgraded: false,
      error,
      retryable,
      temporary: retryable,
      ...(failure?.httpStatus !== undefined
        ? { httpStatus: failure.httpStatus }
        : {}),
      ...(failure?.retryAt !== undefined ? { retryAt: failure.retryAt } : {}),
      ...(failure?.ssrfBlocked !== undefined
        ? { ssrfBlocked: failure.ssrfBlocked }
        : {}),
      ...(failure?.reason !== undefined ? { reason: failure.reason } : {}),
    };
  }

  const extractedPlainLength = stripHtml(extracted.content).length;
  const queueAi = isAiProcessingConfigured();

  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(articleId, db);
      const freshSkip = getCrawlSkipOutcome(fresh, options);
      if (freshSkip || !fresh) {
        return {
          outcome: (freshSkip ?? {
            status: 'skipped',
            upgraded: false,
            reason: 'article_not_found',
          }) satisfies ArticleCrawlOutcome,
          feedId: fresh?.feed_id ?? initial.feed_id,
        };
      }

      const freshCssSelector = fresh.feed_css_selector?.trim() || '';
      const selectorMatched =
        extracted.selectorMatched ?? Boolean(freshCssSelector);
      const allowShorterForcedSelector = Boolean(
        options.force && selectorMatched && extractedPlainLength > 0,
      );
      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
      );
      if (
        (extractedPlainLength <= previousLength &&
          !allowShorterForcedSelector) ||
        extracted.content === (fresh.content || '')
      ) {
        return {
          outcome: {
            status: 'unchanged',
            upgraded: false,
            content: fresh.content || '',
            imageUrl: fresh.image_url || '',
            extractedLength: extractedPlainLength,
            previousLength,
          } satisfies ArticleCrawlOutcome,
          feedId: fresh.feed_id,
        };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || extracted.imageUrl?.trim() || '';

      updateArticleExtractedContent(
        articleId,
        {
          content: extracted.content,
          imageUrl: extracted.imageUrl,
          now: commitNow,
          clearJev: true,
          resetAiMetadata: queueAi,
        },
        db,
      );

      const isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;

      if (isVisible && !fresh.read && !fresh.saved) {
        applyPreferenceModelToArticle(articleId);
      }

      updateHeuristicScore(articleId);
      refreshCombinedScore(articleId);

      return {
        outcome: {
          status: 'upgraded',
          upgraded: true,
          content: extracted.content,
          imageUrl: nextImageUrl,
          extractedLength: extractedPlainLength,
          previousLength,
        } satisfies ArticleCrawlOutcome,
        feedId: fresh.feed_id,
      };
    })
    .immediate();

  if (
    txResult.outcome.status === 'upgraded' ||
    txResult.outcome.status === 'unchanged' ||
    (txResult.outcome.status === 'skipped' &&
      txResult.outcome.reason === 'feed_inactive')
  ) {
    enqueuePostCrawlEnrichment(articleId, {
      feedId: txResult.feedId,
      upgraded: txResult.outcome.status === 'upgraded',
      allowProcessingCrawl: true,
      now: commitNow,
    });
  }

  if (txResult.outcome.status === 'upgraded') {
    broadcast('article_updated', {
      articleId,
      feedId: txResult.feedId,
      status: 'upgraded',
      upgraded: true,
      ...(txResult.outcome.content.length <= MAX_SSE_ARTICLE_CONTENT_CHARS
        ? { content: txResult.outcome.content }
        : {}),
      ...(txResult.outcome.imageUrl
        ? { imageUrl: txResult.outcome.imageUrl }
        : {}),
    });
  } else if (txResult.outcome.status === 'unchanged') {
    broadcast('article_updated', {
      articleId,
      feedId: txResult.feedId,
      status: 'unchanged',
      upgraded: false,
    });
  }

  return txResult.outcome;
}
