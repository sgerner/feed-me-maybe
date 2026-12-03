import { isArticleEligibleForInteractiveAi } from '#lib/server/ai/eligibility.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import {
  MIN_EXTRACTED_ARTICLE_TEXT_LENGTH,
  MIN_MINI_SELECTOR_TEXT_LENGTH,
} from '#lib/constants/article-extraction.ts';
import * as archiveModule from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import type { ArticleBodyOrigin } from '#lib/server/feed/body-origin.ts';
import {
  enqueueAiProcess,
  enqueueJevProcess,
  enqueuePostCrawlEnrichment,
} from '#lib/server/feed/job-queue.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  applyPreferenceModelToArticle,
  hasExplicitHide,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { markArticleForRankingRefresh } from '#lib/server/ranking-freshness.ts';
import { broadcast } from '#lib/server/realtime.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import { restoresUserContentIds } from '#lib/utils/format.ts';

export const MAX_INLINE_SSE_CONTENT_CHARS = 250_000;

export type ArticleCrawlOutcome =
  | {
      status: 'upgraded';
      upgraded: true;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      selectorMatched?: boolean;
    }
  | {
      status: 'unchanged';
      upgraded: false;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      selectorMatched?: boolean;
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
      cause?: unknown;
    };

export type ArticleCrawlRow = {
  id: string;
  feed_id: string;
  url: string;
  external_url: string | null;
  title: string;
  author: string | null;
  categories: string | null;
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
  ai_analysis_status: string | null;
  ai_summary: string | null;
};

const ARTICLE_CRAWL_SELECT_SQL = `
  SELECT a.id, a.feed_id, a.url, a.external_url, a.title, a.author,
         a.categories, a.summary, a.content, a.body_origin,
         a.image_url, a.read, a.saved, a.hidden, a.rejected, a.thumbs_down,
         a.cleared_at,
         f.enabled AS feed_enabled,
         f.use_proxy AS feed_use_proxy,
         f.fetch_full_text AS feed_fetch_full_text,
         f.css_selector AS feed_css_selector,
         am.analysis_status AS ai_analysis_status,
         am.summary AS ai_summary
  FROM articles a
  JOIN feeds f ON f.id = a.feed_id
  LEFT JOIN article_ai_metadata am ON am.article_id = a.id
  WHERE a.id = ?
`;

export function getArticleCrawlRow(
  articleId: string,
  db = getDb(),
): ArticleCrawlRow | undefined {
  return db.prepare(ARTICLE_CRAWL_SELECT_SQL).get(articleId) as
    ArticleCrawlRow | undefined;
}

export function broadcastArticleCrawlUpdate(input: {
  articleId: string;
  feedId?: string | null;
  status?: 'upgraded' | 'unchanged' | 'failed';
  crawlStatus?: 'completed' | 'failed';
  upgraded: boolean;
  content?: string | null;
  imageUrl?: string | null;
  error?: string | null;
  retryable?: boolean;
}): void {
  const crawlStatus: 'completed' | 'failed' =
    input.crawlStatus ?? (input.status === 'failed' ? 'failed' : 'completed');
  const status: 'upgraded' | 'unchanged' | 'failed' =
    input.status ??
    (crawlStatus === 'failed'
      ? 'failed'
      : input.upgraded
        ? 'upgraded'
        : 'unchanged');
  const inlineContent =
    input.upgraded &&
    typeof input.content === 'string' &&
    input.content.length > 0 &&
    input.content.length <= MAX_INLINE_SSE_CONTENT_CHARS
      ? input.content
      : undefined;

  broadcast('article_updated', {
    articleId: input.articleId,
    feedId: input.feedId || null,
    crawlStatus,
    status,
    upgraded: input.upgraded,
    ...(inlineContent !== undefined ? { content: inlineContent } : {}),
    ...(input.imageUrl ? { imageUrl: input.imageUrl } : {}),
    ...(input.error ? { error: input.error } : {}),
    ...(typeof input.retryable === 'boolean'
      ? { retryable: input.retryable }
      : {}),
  });
}

function getCrawlSkipOutcome(
  db: ReturnType<typeof getDb>,
  row: ArticleCrawlRow | undefined,
  options: { interactive?: boolean; force?: boolean },
): Extract<ArticleCrawlOutcome, { status: 'skipped' }> | null {
  if (!row) {
    return { status: 'skipped', upgraded: false, reason: 'article_not_found' };
  }
  if (!options.interactive) {
    if (!row.feed_enabled || !row.feed_fetch_full_text) {
      return { status: 'skipped', upgraded: false, reason: 'feed_inactive' };
    }
    if (
      row.cleared_at != null ||
      isHiddenForBackgroundCrawl(db, row) ||
      row.rejected ||
      row.thumbs_down
    ) {
      return { status: 'skipped', upgraded: false, reason: 'article_hidden' };
    }
    if (
      !options.force &&
      row.saved &&
      (row.body_origin === 'crawled' ||
        stripHtml(row.content || '').length >
          stripHtml(row.summary || '').length)
    ) {
      return { status: 'skipped', upgraded: false, reason: 'article_saved' };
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

export async function fetchArticlePublisherContentWithDiagnostics(
  row: Pick<
    ArticleCrawlRow,
    'url' | 'external_url' | 'feed_use_proxy' | 'feed_css_selector'
  >,
): Promise<{
  value: {
    title: string;
    content: string;
    imageUrl?: string;
    selectorMatched?: boolean;
  } | null;
  failure: archiveModule.PublisherFetchFailure | null;
}> {
  if (
    'withPublisherFetchDiagnostics' in archiveModule &&
    typeof archiveModule.withPublisherFetchDiagnostics === 'function'
  ) {
    return archiveModule.withPublisherFetchDiagnostics(() =>
      fetchArticlePublisherContent(row),
    );
  }
  if (
    'capturePublisherFetchFailure' in archiveModule &&
    typeof archiveModule.capturePublisherFetchFailure === 'function'
  ) {
    return archiveModule.capturePublisherFetchFailure(() =>
      fetchArticlePublisherContent(row),
    );
  }

  try {
    const value = await fetchArticlePublisherContent(row);
    return { value, failure: null };
  } catch (error) {
    const record =
      error && typeof error === 'object'
        ? (error as Record<string, unknown>)
        : undefined;
    const httpStatus =
      typeof record?.httpStatus === 'number'
        ? record.httpStatus
        : typeof record?.status === 'number'
          ? record.status
          : undefined;
    const retryAt =
      typeof record?.retryAt === 'number' && Number.isFinite(record.retryAt)
        ? record.retryAt
        : undefined;
    const retryable =
      typeof record?.retryable === 'boolean'
        ? record.retryable
        : typeof record?.temporary === 'boolean'
          ? record.temporary
          : httpStatus !== undefined
            ? httpStatus === 408 ||
              httpStatus === 425 ||
              httpStatus === 429 ||
              (httpStatus >= 500 && httpStatus <= 599)
            : true;
    return {
      value: null,
      failure: {
        error:
          error instanceof Error && error.message
            ? error.message
            : 'Publisher request failed',
        retryable,
        permanent: !retryable,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(retryAt !== undefined ? { retryAt } : {}),
        ...(record?.ssrfBlocked === true ? { ssrfBlocked: true } : {}),
        cause: error,
      },
    };
  }
}

export function updateArticleExtractedContent(
  articleId: string,
  options: {
    content: string;
    imageUrl?: string | null;
    bodyOrigin?: ArticleBodyOrigin;
    preferIncomingImage?: boolean;
    now?: number;
    clearJev?: boolean;
    deleteQueuedJevJobs?: boolean;
    expectedContent?: string | null;
    markReadyAiStale?: boolean;
  },
  db = getDb(),
): boolean {
  const commitNow = options.now ?? Date.now();
  const bodyOrigin: ArticleBodyOrigin = options.bodyOrigin ?? 'crawled';
  const hasExpectedContent = 'expectedContent' in options;
  const whereClause = hasExpectedContent
    ? 'WHERE id = ? AND content IS ?'
    : 'WHERE id = ?';
  const imageExpr = options.preferIncomingImage
    ? "COALESCE(NULLIF(?, ''), image_url)"
    : "COALESCE(NULLIF(image_url, ''), ?)";
  const params = hasExpectedContent
    ? [
        options.content,
        bodyOrigin,
        options.imageUrl || null,
        commitNow,
        articleId,
        options.expectedContent ?? null,
      ]
    : [
        options.content,
        bodyOrigin,
        options.imageUrl || null,
        commitNow,
        articleId,
      ];

  const update = db
    .prepare(
      options.clearJev
        ? `
            UPDATE articles
            SET content = ?,
                body_origin = ?,
                image_url = ${imageExpr},
                jev_score = NULL,
                jev_processed_at = NULL,
                jev_error = '',
                updated_at = ?
            ${whereClause}
          `
        : `
            UPDATE articles
            SET content = ?,
                body_origin = ?,
                image_url = ${imageExpr},
                updated_at = ?
            ${whereClause}
          `,
    )
    .run(...params);

  if (!update.changes) return false;

  if (options.deleteQueuedJevJobs) {
    db.prepare(
      `
        DELETE FROM jobs
        WHERE type = 'jev_process'
          AND status != 'processing'
          AND json_valid(payload) = 1
          AND json_extract(payload, '$.articleId') = ?
      `,
    ).run(articleId);
  } else if (options.clearJev) {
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

  if (options.markReadyAiStale) {
    db.prepare(
      `
        UPDATE article_ai_metadata
        SET analysis_error = '',
            processed_at = NULL
        WHERE article_id = ?
          AND analysis_status = 'ready'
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

function isHiddenForBackgroundCrawl(
  db: ReturnType<typeof getDb>,
  row: Pick<ArticleCrawlRow, 'id' | 'read' | 'hidden'>,
): boolean {
  if (!row.hidden) return false;
  if (!row.read || hasExplicitHide(row.id)) return true;
  const autoHiddenOnOpen = db
    .prepare(
      `
        SELECT 1 FROM user_interactions
        WHERE article_id = ?
          AND interaction_type = 'hide'
          AND json_extract(
            CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
            '$.reason'
          ) = 'hide_on_open'
          AND COALESCE(
            json_extract(
              CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
              '$.undone_at'
            ),
            0
          ) = 0
        LIMIT 1
      `,
    )
    .get(row.id);
  return !autoHiddenOnOpen;
}

export async function crawlAndSaveArticleFullText(
  articleId: string,
  options: {
    /** Allow interactive reader extraction even if automatic feed crawling is off or article was auto-hidden on open. */
    interactive?: boolean;
    /** Allow custom CSS selector matches to replace longer bloated feed HTML. */
    force?: boolean;
    broadcastUpdate?: boolean;
    enqueueFollowup?: boolean;
    now?: number;
  } = {},
): Promise<ArticleCrawlOutcome> {
  const db = getDb();
  const initial = getArticleCrawlRow(articleId, db);
  const initialSkip = getCrawlSkipOutcome(db, initial, options);
  if (initialSkip || !initial) {
    const skipOutcome =
      initialSkip ??
      ({
        status: 'skipped',
        upgraded: false,
        reason: 'article_not_found',
      } satisfies ArticleCrawlOutcome);
    if (
      skipOutcome.reason === 'feed_inactive' &&
      initial &&
      options.enqueueFollowup !== false
    ) {
      enqueuePostCrawlEnrichment(articleId, {
        feedId: initial.feed_id,
        now: options.now,
      });
    }
    return skipOutcome;
  }

  if (!getArticlePublisherTargetUrl(initial)) {
    return {
      status: 'failed',
      upgraded: false,
      error: 'Article has no publisher URL',
      retryable: false,
      permanent: true,
      explicitPermanent: true,
    };
  }

  const { value: extracted, failure } =
    await fetchArticlePublisherContentWithDiagnostics(initial);
  if (!extracted) {
    return {
      status: 'failed',
      upgraded: false,
      error: failure?.error || 'Failed to extract full text from publisher',
      retryable: failure?.retryable ?? false,
      permanent: failure?.permanent ?? true,
      explicitPermanent: failure ? failure.permanent : false,
      ...(failure?.ssrfBlocked ? { ssrfBlocked: true } : {}),
      ...(failure?.httpStatus !== undefined
        ? { httpStatus: failure.httpStatus }
        : {}),
      ...(failure?.retryAt !== undefined ? { retryAt: failure.retryAt } : {}),
      ...(failure?.cause !== undefined ? { cause: failure.cause } : {}),
    };
  }

  const extractedPlainLength = stripHtml(extracted.content).length;
  const queueAi = isAiProcessingConfigured();
  const commitNow = options.now ?? Date.now();

  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(articleId, db);
      const freshSkip = getCrawlSkipOutcome(db, fresh, options);
      if (freshSkip || !fresh) {
        return {
          outcome: (freshSkip ?? {
            status: 'skipped',
            upgraded: false,
            reason: 'article_not_found',
          }) satisfies ArticleCrawlOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          feedId: fresh?.feed_id ?? initial.feed_id,
        };
      }

      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
      );
      const hasCustomSelector = Boolean(fresh.feed_css_selector?.trim());
      const allowForcedSelectorReplacement = Boolean(
        options.force &&
        hasCustomSelector &&
        extracted.selectorMatched &&
        extractedPlainLength >= MIN_MINI_SELECTOR_TEXT_LENGTH,
      );
      const restoresIds =
        extractedPlainLength === previousLength &&
        restoresUserContentIds(
          extracted.content,
          fresh.content,
          previousLength,
        );

      if (!allowForcedSelectorReplacement && !restoresIds) {
        if (extractedPlainLength <= previousLength) {
          return {
            outcome: {
              status: 'unchanged',
              upgraded: false,
              content: fresh.content || '',
              imageUrl: fresh.image_url || '',
              extractedLength: extractedPlainLength,
              previousLength,
              ...(extracted.selectorMatched !== undefined
                ? { selectorMatched: extracted.selectorMatched }
                : {}),
            } satisfies ArticleCrawlOutcome,
            shouldQueueAi: false,
            shouldQueueJev: false,
            feedId: fresh.feed_id,
          };
        }

        if (extractedPlainLength < MIN_EXTRACTED_ARTICLE_TEXT_LENGTH) {
          return {
            outcome: {
              status: 'failed',
              upgraded: false,
              error: 'Extracted publisher text was too short',
              retryable: false,
              permanent: true,
              explicitPermanent: true,
            } satisfies ArticleCrawlOutcome,
            shouldQueueAi: false,
            shouldQueueJev: false,
            feedId: fresh.feed_id,
          };
        }
      }

      const nextImageUrl = allowForcedSelectorReplacement
        ? extracted.imageUrl?.trim() || fresh.image_url?.trim() || ''
        : fresh.image_url?.trim() || extracted.imageUrl?.trim() || '';
      const isRead = Boolean(fresh.read);
      const isSaved = Boolean(fresh.saved);
      const promptChanged = !areArticlePromptInputsEquivalent(
        {
          title: fresh.title,
          author: fresh.author,
          categories: fresh.categories,
          summary: fresh.summary,
          content: fresh.content,
        },
        {
          title: fresh.title,
          author: fresh.author,
          categories: fresh.categories,
          summary: fresh.summary,
          content: extracted.content,
        },
      );
      const rankingExcerptChanged = !areRankingExcerptsEquivalent(
        fresh.content,
        extracted.content,
      );
      const keepReadyAi =
        fresh.ai_analysis_status === 'ready' && !promptChanged;
      const hasAnalysisText = hasArticleAnalysisText(
        fresh.summary,
        extracted.content,
      );
      let isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;
      const skipOrdinaryReadArchive =
        !options.interactive && isRead && !isSaved;
      const candidateQueueAi =
        !skipOrdinaryReadArchive && queueAi && hasAnalysisText && !keepReadyAi;
      const shouldClearJev =
        !isRead && isVisible && (rankingExcerptChanged || candidateQueueAi);

      updateArticleExtractedContent(
        articleId,
        {
          content: extracted.content,
          imageUrl: extracted.imageUrl,
          bodyOrigin: 'crawled',
          preferIncomingImage: allowForcedSelectorReplacement,
          now: commitNow,
          clearJev: shouldClearJev,
          deleteQueuedJevJobs: Boolean(fresh.hidden),
          markReadyAiStale: promptChanged && (!fresh.hidden || isSaved),
        },
        db,
      );

      if (!options.interactive && isVisible && !isRead && !isSaved) {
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
        if (!isVisible) {
          db.prepare(
            `DELETE FROM jobs
             WHERE type = 'jev_process'
               AND status != 'processing'
               AND json_valid(payload) = 1
               AND json_extract(payload, '$.articleId') = ?`,
          ).run(articleId);
        }
      }

      updateHeuristicScore(articleId);
      refreshCombinedScore(articleId);

      const aiEligible =
        options.interactive || isSaved
          ? isArticleEligibleForInteractiveAi(articleId, db)
          : isVisible && !isRead;
      const shouldQueueAi = aiEligible && candidateQueueAi;
      if (shouldQueueAi) {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_status = 'pending',
               analysis_error = '',
               processed_at = NULL
           WHERE article_id = ?
             AND analysis_status IN ('failed', 'skipped')`,
        ).run(articleId);
      }
      const shouldRefreshRanking =
        !isRead && isVisible && (rankingExcerptChanged || shouldQueueAi);
      if (shouldRefreshRanking) {
        markArticleForRankingRefresh(articleId, undefined, commitNow);
      }

      return {
        outcome: {
          status: 'upgraded',
          upgraded: true,
          content: extracted.content,
          imageUrl: nextImageUrl,
          extractedLength: extractedPlainLength,
          previousLength,
          ...(extracted.selectorMatched !== undefined
            ? { selectorMatched: extracted.selectorMatched }
            : {}),
        } satisfies ArticleCrawlOutcome,
        shouldQueueAi,
        shouldQueueJev: shouldRefreshRanking && !shouldQueueAi,
        feedId: fresh.feed_id,
      };
    })
    .immediate();

  if (txResult.outcome.upgraded) {
    if (options.enqueueFollowup !== false) {
      if (txResult.shouldQueueAi) {
        enqueueAiProcess(articleId, {
          feedId: txResult.feedId,
          now: commitNow,
          ...(options.interactive ? { interactive: true } : {}),
        });
      } else if (txResult.shouldQueueJev) {
        enqueueJevProcess(articleId, {
          feedId: txResult.feedId,
          now: commitNow,
        });
      }
    }
    if (options.broadcastUpdate !== false) {
      broadcastArticleCrawlUpdate({
        articleId,
        feedId: txResult.feedId,
        status: 'upgraded',
        upgraded: true,
        content: txResult.outcome.content,
        imageUrl: txResult.outcome.imageUrl || null,
      });
    }
  } else if (txResult.outcome.status === 'unchanged') {
    if (options.enqueueFollowup !== false) {
      enqueuePostCrawlEnrichment(articleId, {
        feedId: txResult.feedId,
        now: commitNow,
      });
    }
    if (options.broadcastUpdate !== false) {
      broadcastArticleCrawlUpdate({
        articleId,
        feedId: txResult.feedId,
        status: 'unchanged',
        upgraded: false,
      });
    }
  } else if (
    txResult.outcome.status === 'skipped' &&
    txResult.outcome.reason === 'feed_inactive' &&
    options.enqueueFollowup !== false
  ) {
    enqueuePostCrawlEnrichment(articleId, {
      feedId: txResult.feedId,
      now: commitNow,
    });
  }

  return txResult.outcome;
}
