import { MIN_EXTRACTED_ARTICLE_TEXT_LENGTH } from '#lib/constants/article-extraction.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { fetchPublisherArticle } from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import { resolveArticleBodyOrigin } from '#lib/server/feed/body-origin.ts';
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
import {
  PublisherFetchError,
  capturePublisherFetchFailure,
} from '#lib/server/publisher-fetch-context.ts';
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
      ssrfBlocked?: boolean;
      retryAt?: number;
      httpStatus?: number;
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
  row: Pick<ArticleCrawlRow, 'hidden' | 'read' | 'saved'>,
): boolean {
  if (!row.hidden) return false;
  // Saved articles or open articles auto-hidden by `hide_on_open` (`read = 1`
  // without an explicit hide interaction) can still finish full-text extraction.
  if (row.saved && !hasExplicitHide(articleId)) return false;
  return !row.read || hasExplicitHide(articleId);
}

function getCrawlSkipOutcome(
  row: ArticleCrawlRow | undefined,
  interactive?: boolean,
  force?: boolean,
): Extract<ArticleCrawlOutcome, { status: 'skipped' }> | null {
  if (!row) {
    return { status: 'skipped', upgraded: false, reason: 'article_not_found' };
  }
  if (!interactive) {
    if (!row.feed_enabled || !row.feed_fetch_full_text) {
      return { status: 'skipped', upgraded: false, reason: 'feed_inactive' };
    }
    if (!force && row.saved) {
      const savedOrigin = resolveArticleBodyOrigin({
        bodyOrigin: row.body_origin,
        summary: row.summary,
        content: row.content,
      });
      if (savedOrigin === 'full' || savedOrigin === 'crawled') {
        return { status: 'skipped', upgraded: false, reason: 'article_saved' };
      }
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
  options?: { force?: boolean },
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
  const extracted = options?.force
    ? await fetchPublisherArticle(targetUrl, proxyBaseUrl, cssSelector, {
        force: true,
      })
    : await fetchPublisherArticle(targetUrl, proxyBaseUrl, cssSelector);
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
  const initial = getArticleCrawlRow(articleId, db);
  const initialSkip = getCrawlSkipOutcome(
    initial,
    options.interactive,
    options.force,
  );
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
    };
  }

  const retriesRemaining = (options.attempt ?? 1) < (options.maxAttempts ?? 1);

  let extracted: Awaited<ReturnType<typeof fetchArticlePublisherContent>> =
    null;
  let capturedFailure: Awaited<
    ReturnType<typeof capturePublisherFetchFailure>
  >['failure'] = null;
  try {
    const captured = await capturePublisherFetchFailure(() =>
      fetchArticlePublisherContent(initial, { force: options.force }),
    );
    extracted = captured.value;
    capturedFailure = captured.failure;
  } catch (error) {
    const retryable =
      error instanceof PublisherFetchError
        ? error.retryable
        : error instanceof SafeFetchError
          ? error.code === 'dns_failure'
          : true;
    const ssrfBlocked =
      (error instanceof PublisherFetchError && Boolean(error.ssrfBlocked)) ||
      (error instanceof SafeFetchError &&
        (error.code === 'private_network' ||
          error.code === 'invalid_url' ||
          error.code === 'unsafe_redirect'));
    const httpStatus =
      error instanceof PublisherFetchError ? error.httpStatus : undefined;
    const retryAt =
      error instanceof PublisherFetchError ? error.retryAt : undefined;
    const errorMessage =
      error instanceof Error && error.message
        ? error.message
        : 'Failed to fetch publisher article';
    if (!retryable || !retriesRemaining) {
      broadcast('article_updated', {
        articleId,
        feedId: initial.feed_id,
        status: 'failed',
        upgraded: false,
        error: errorMessage,
      });
    }
    return {
      status: 'failed',
      upgraded: false,
      error: errorMessage,
      retryable,
      permanent: !retryable,
      ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(retryAt !== undefined ? { retryAt } : {}),
    };
  }

  if (!extracted) {
    const retryable = capturedFailure?.retryable ?? false;
    const error =
      capturedFailure?.error || 'Failed to extract full text from publisher';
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
      permanent: capturedFailure?.permanent ?? !retryable,
      ...(capturedFailure?.ssrfBlocked ? { ssrfBlocked: true } : {}),
      ...(capturedFailure?.retryAt !== undefined
        ? { retryAt: capturedFailure.retryAt }
        : {}),
      ...(capturedFailure?.httpStatus !== undefined
        ? { httpStatus: capturedFailure.httpStatus }
        : {}),
    };
  }

  const extractedPlainLength = stripHtml(extracted.content).length;
  const queueAi = isAiProcessingConfigured();
  const commitNow = options.now ?? Date.now();

  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(articleId, db);
      const freshSkip = getCrawlSkipOutcome(
        fresh,
        options.interactive,
        options.force,
      );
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

      const selectorMatched = extracted.selectorMatched === true;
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
          shouldQueueScoring: false,
          feedId: fresh.feed_id,
          summary: fresh.summary,
        };
      }

      if (
        !allowShorterForcedSelector &&
        extractedPlainLength < MIN_EXTRACTED_ARTICLE_TEXT_LENGTH
      ) {
        return {
          outcome: {
            status: 'failed',
            upgraded: false,
            error: 'Extracted publisher text was too short',
            retryable: false,
            permanent: true,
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
        !isBlockedByArticleHide(articleId, fresh) &&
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
