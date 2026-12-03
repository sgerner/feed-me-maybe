import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import {
  MIN_CSS_SELECTOR_TEXT_LENGTH,
  MIN_EXTRACTED_ARTICLE_TEXT_LENGTH,
} from '#lib/constants/article-extraction.ts';
import * as archiveModule from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  enqueueAiProcess,
  enqueueJevProcess,
} from '#lib/server/feed/job-queue.ts';
import { SafeFetchError } from '#lib/server/network.ts';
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
      retryable?: boolean;
      permanent?: boolean;
      explicitPermanent?: boolean;
      ssrfBlocked?: boolean;
      httpStatus?: number;
      retryAt?: number;
    };

export type ArticleCrawlRow = {
  id: string;
  feed_id: string;
  url: string;
  external_url: string | null;
  summary: string | null;
  content: string | null;
  body_origin?: string | null;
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

function buildArticleCrawlSelectSql(includeBodyOrigin: boolean): string {
  return `
    SELECT a.id, a.feed_id, a.url, a.external_url, a.summary, a.content,
           ${includeBodyOrigin ? 'a.body_origin,' : ''}
           a.image_url, a.read, a.saved, a.hidden, a.rejected, a.thumbs_down,
           a.cleared_at,
           f.enabled AS feed_enabled,
           f.use_proxy AS feed_use_proxy,
           f.fetch_full_text AS feed_fetch_full_text,
           f.css_selector AS feed_css_selector
    FROM articles a
    JOIN feeds f ON f.id = a.feed_id
    WHERE a.id = ?
  `;
}

export function getArticleCrawlRow(
  articleId: string,
  db = getDb(),
): ArticleCrawlRow | undefined {
  return db
    .prepare(buildArticleCrawlSelectSql(hasBodyOriginColumn(db)))
    .get(articleId) as ArticleCrawlRow | undefined;
}

function hasBodyOriginColumn(db: ReturnType<typeof getDb>): boolean {
  const columns = db.prepare('PRAGMA table_info(articles)').all() as Array<{
    name: string;
  }>;
  return columns.some((column) => column.name === 'body_origin');
}

function isBlockedByArticleHide(
  articleId: string,
  row: Pick<ArticleCrawlRow, 'hidden' | 'read' | 'saved'>,
): boolean {
  if (!row.hidden) return false;
  if (row.saved && !hasExplicitHide(articleId)) return false;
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
  if (!options.force && row.saved && stripHtml(row.content || '').length > 0) {
    return { status: 'skipped', upgraded: false, reason: 'article_saved' };
  }
  if (!options.interactive) {
    if (!row.feed_enabled || !row.feed_fetch_full_text) {
      return { status: 'skipped', upgraded: false, reason: 'feed_inactive' };
    }
    if (
      row.cleared_at != null ||
      isBlockedByArticleHide(row.id, row) ||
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
): Promise<{
  title: string;
  content: string;
  imageUrl?: string;
  selectorMatched?: boolean;
} | null> {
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
  const bodyOriginAssignment = hasBodyOriginColumn(db)
    ? "body_origin = 'crawled',\n                "
    : '';

  const update = db
    .prepare(
      options.clearJev
        ? `
            UPDATE articles
            SET content = ?,
                ${bodyOriginAssignment}image_url = COALESCE(NULLIF(image_url, ''), ?),
                jev_score = NULL,
                jev_processed_at = NULL,
                jev_error = '',
                updated_at = ?
            ${whereClause}
          `
        : `
            UPDATE articles
            SET content = ?,
                ${bodyOriginAssignment}image_url = COALESCE(NULLIF(image_url, ''), ?),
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
          AND status != 'processing'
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

function classifyThrownCrawlError(err: unknown): {
  error: string;
  retryable: boolean;
  httpStatus?: number;
  retryAt?: number;
  ssrfBlocked?: boolean;
} {
  if (
    err instanceof Error &&
    (err.name === 'PublisherFetchError' || 'retryable' in err)
  ) {
    const pubErr = err as {
      message: string;
      retryable?: boolean;
      httpStatus?: number;
      retryAt?: number;
      ssrfBlocked?: boolean;
    };
    return {
      error: pubErr.message || 'Failed to fetch publisher article',
      retryable: Boolean(pubErr.retryable),
      ...(typeof pubErr.httpStatus === 'number'
        ? { httpStatus: pubErr.httpStatus }
        : {}),
      ...(typeof pubErr.retryAt === 'number'
        ? { retryAt: pubErr.retryAt }
        : {}),
      ...(pubErr.ssrfBlocked ? { ssrfBlocked: true } : {}),
    };
  }
  if (err instanceof SafeFetchError) {
    const retryable = err.code === 'dns_failure';
    const ssrfBlocked =
      err.code === 'private_network' ||
      err.code === 'invalid_url' ||
      err.code === 'unsafe_redirect';
    return {
      error: err.message,
      retryable,
      ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
    };
  }
  return {
    error:
      err instanceof Error && err.message
        ? err.message
        : 'Failed to fetch publisher article',
    retryable: true,
  };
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
  const initial = getArticleCrawlRow(articleId, db);
  const initialSkip = getCrawlSkipOutcome(initial, options);
  if (initialSkip || !initial) {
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
      permanent: true,
      explicitPermanent: true,
    };
  }

  const retriesRemaining = (options.attempt ?? 1) < (options.maxAttempts ?? 1);

  let extracted: Awaited<ReturnType<typeof fetchArticlePublisherContent>> =
    null;
  let capturedFailure: archiveModule.PublisherFetchFailure | null = null;
  try {
    if (
      'capturePublisherFetchFailure' in archiveModule &&
      typeof archiveModule.capturePublisherFetchFailure === 'function'
    ) {
      const captured = await archiveModule.capturePublisherFetchFailure(() =>
        fetchArticlePublisherContent(initial),
      );
      extracted = captured.value;
      capturedFailure = captured.failure;
    } else {
      extracted = await fetchArticlePublisherContent(initial);
    }
  } catch (err) {
    const classified = classifyThrownCrawlError(err);
    if (!classified.retryable || !retriesRemaining) {
      broadcast('article_updated', {
        articleId,
        feedId: initial.feed_id,
        status: 'failed',
        upgraded: false,
        error: classified.error,
      });
    }
    return {
      status: 'failed',
      upgraded: false,
      error: classified.error,
      retryable: classified.retryable,
      permanent: !classified.retryable,
      explicitPermanent: !classified.retryable,
      ...(classified.ssrfBlocked ? { ssrfBlocked: true } : {}),
      ...(classified.httpStatus !== undefined
        ? { httpStatus: classified.httpStatus }
        : {}),
      ...(classified.retryAt !== undefined
        ? { retryAt: classified.retryAt }
        : {}),
    };
  }

  if (!extracted) {
    const error =
      capturedFailure?.error || 'Failed to extract full text from publisher';
    const retryable = capturedFailure?.retryable ?? false;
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
      permanent: !retryable,
      explicitPermanent: capturedFailure ? capturedFailure.permanent : true,
      ...(capturedFailure?.ssrfBlocked ? { ssrfBlocked: true } : {}),
      ...(capturedFailure?.httpStatus !== undefined
        ? { httpStatus: capturedFailure.httpStatus }
        : {}),
      ...(capturedFailure?.retryAt !== undefined
        ? { retryAt: capturedFailure.retryAt }
        : {}),
    };
  }

  const extractedPlainText = stripHtml(extracted.content);
  const extractedPlainLength = extractedPlainText.length;
  const queueAi = isAiProcessingConfigured();
  const commitNow = options.now ?? Date.now();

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
          shouldQueueScoring: false,
          feedId: fresh?.feed_id ?? initial.feed_id,
          summary: fresh?.summary ?? null,
        };
      }

      const freshCssSelector = fresh.feed_css_selector?.trim() || '';
      const previousPlainText = stripHtml(fresh.content || '');
      const summaryPlainLength = stripHtml(fresh.summary || '').length;
      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
      );
      const shouldReplaceShorter = Boolean(
        (extracted.selectorMatched &&
          extractedPlainLength >= MIN_CSS_SELECTOR_TEXT_LENGTH &&
          (options.force || extractedPlainText !== previousPlainText)) ||
        (options.force &&
          extractedPlainLength >= MIN_CSS_SELECTOR_TEXT_LENGTH &&
          extractedPlainLength > summaryPlainLength &&
          extractedPlainText !== previousPlainText),
      );
      if (
        (extractedPlainLength <= previousLength && !shouldReplaceShorter) ||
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
          shouldQueueScoring: false,
          feedId: fresh.feed_id,
          summary: fresh.summary,
        };
      }

      if (
        !extracted.selectorMatched &&
        !shouldReplaceShorter &&
        !freshCssSelector &&
        extractedPlainLength < MIN_EXTRACTED_ARTICLE_TEXT_LENGTH
      ) {
        return {
          outcome: {
            status: 'failed',
            upgraded: false,
            error: 'Extracted publisher text was too short',
            retryable: false,
            permanent: true,
            explicitPermanent: true,
          } satisfies ArticleCrawlOutcome,
          shouldQueueScoring: false,
          feedId: fresh.feed_id,
          summary: fresh.summary,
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

      let isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;

      if (isVisible && !fresh.read && !fresh.saved) {
        applyPreferenceModelToArticle(articleId);
        const refreshed = db
          .prepare(
            'SELECT hidden, rejected, thumbs_down FROM articles WHERE id = ?',
          )
          .get(articleId) as
          { hidden: number; rejected: number; thumbs_down: number } | undefined;
        isVisible =
          Boolean(refreshed) &&
          !refreshed?.hidden &&
          !refreshed?.rejected &&
          !refreshed?.thumbs_down;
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
        shouldQueueScoring: isVisible,
        feedId: fresh.feed_id,
        summary: fresh.summary,
      };
    })
    .immediate();

  if (txResult.outcome.upgraded && txResult.shouldQueueScoring) {
    if (
      queueAi &&
      hasArticleAnalysisText(txResult.summary, txResult.outcome.content)
    ) {
      enqueueAiProcess(articleId, { feedId: txResult.feedId, now: commitNow });
    } else {
      enqueueJevProcess(articleId, { feedId: txResult.feedId, now: commitNow });
    }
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
  } else if (txResult.outcome.status === 'failed') {
    broadcast('article_updated', {
      articleId,
      feedId: txResult.feedId,
      status: 'failed',
      upgraded: false,
      error: txResult.outcome.error,
    });
  }

  return txResult.outcome;
}
