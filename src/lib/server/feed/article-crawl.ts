import { isArticleEligibleForInteractiveAi } from '#lib/server/ai/eligibility.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import * as archiveModule from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  enqueueAiProcess,
  enqueueJevProcess,
} from '#lib/server/feed/job-queue.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  applyPreferenceModelToArticle,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { markArticleForRankingRefresh } from '#lib/server/ranking-freshness.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';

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
      httpStatus?: number;
      retryAt?: number;
      failureReason?: archiveModule.PublisherFetchFailure['reason'];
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
  image_url: string | null;
  read: number | null;
  saved: number | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  cleared_at: number | null;
  jev_score: number | null;
  feed_enabled: number | null;
  feed_use_proxy: number | null;
  feed_fetch_full_text: number | null;
  feed_css_selector: string | null;
  ai_analysis_status: string | null;
  ai_processed_at: number | null;
  ai_summary: string | null;
};

const ARTICLE_CRAWL_SELECT_SQL = `
  SELECT a.id, a.feed_id, a.url, a.external_url, a.title, a.author,
         a.categories, a.summary, a.content,
         a.image_url, a.read, a.saved, a.hidden, a.rejected, a.thumbs_down,
         a.cleared_at, a.jev_score,
         f.enabled AS feed_enabled,
         f.use_proxy AS feed_use_proxy,
         f.fetch_full_text AS feed_fetch_full_text,
         f.css_selector AS feed_css_selector,
         am.analysis_status AS ai_analysis_status,
         am.processed_at AS ai_processed_at,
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

function getCrawlSkipOutcome(
  row: ArticleCrawlRow | undefined,
  interactive?: boolean,
): Extract<ArticleCrawlOutcome, { status: 'skipped' }> | null {
  if (!row) {
    return { status: 'skipped', upgraded: false, reason: 'article_not_found' };
  }
  if (!interactive) {
    if (!row.feed_enabled || !row.feed_fetch_full_text) {
      return { status: 'skipped', upgraded: false, reason: 'feed_inactive' };
    }
    if (
      row.cleared_at != null ||
      row.hidden ||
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
): Promise<{ title: string; content: string; imageUrl?: string } | null> {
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
    deleteQueuedJevJobs?: boolean;
    clearAiJobs?: boolean;
    expectedContent?: string | null;
    markReadyAiStale?: boolean;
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
                image_url = COALESCE(NULLIF(image_url, ''), ?),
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
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
      `,
    ).run(articleId);
  } else if (options.clearJev) {
    db.prepare(
      `
        DELETE FROM jobs
        WHERE type = 'jev_process'
          AND status IN ('completed', 'failed')
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
      `,
    ).run(articleId);
  }

  if (options.clearAiJobs) {
    db.prepare(
      `
        DELETE FROM jobs
        WHERE type = 'ai_process'
          AND status IN ('completed', 'failed')
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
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

export async function crawlAndSaveArticleFullText(
  articleId: string,
  options: {
    /** Allow interactive reader extraction even if automatic feed crawling is off or article was auto-hidden on open. */
    interactive?: boolean;
    now?: number | (() => number);
  } = {},
): Promise<ArticleCrawlOutcome> {
  const db = getDb();
  const initial = getArticleCrawlRow(articleId, db);
  const initialSkip = getCrawlSkipOutcome(initial, options.interactive);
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
    return {
      status: 'failed',
      upgraded: false,
      error: 'Article has no publisher URL',
      retryable: false,
    };
  }

  const runPublisherFetch = () => fetchArticlePublisherContent(initial);
  const { value: extracted, failure } =
    'withPublisherFetchDiagnostics' in archiveModule &&
    typeof archiveModule.withPublisherFetchDiagnostics === 'function'
      ? await archiveModule.withPublisherFetchDiagnostics(runPublisherFetch, {
          now: options.now,
        })
      : {
          value: await runPublisherFetch(),
          failure: undefined,
        };
  if (!extracted) {
    return {
      status: 'failed',
      upgraded: false,
      error: failure?.error || 'Failed to extract full text from publisher',
      retryable: failure?.retryable ?? false,
      ...(failure?.httpStatus !== undefined
        ? { httpStatus: failure.httpStatus }
        : {}),
      ...(failure?.retryAt !== undefined ? { retryAt: failure.retryAt } : {}),
      ...(failure?.reason ? { failureReason: failure.reason } : {}),
    };
  }

  const extractedPlainLength = stripHtml(extracted.content).length;
  const queueAi = isAiProcessingConfigured();
  const commitNow =
    typeof options.now === 'function'
      ? options.now()
      : (options.now ?? Date.now());

  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(articleId, db);
      const freshSkip = getCrawlSkipOutcome(fresh, options.interactive);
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

      const isRead = Boolean(fresh.read);
      const isSaved = Boolean(fresh.saved);
      const isUnreadOrSaved = !isRead || isSaved;
      let isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;
      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
      );

      if (extractedPlainLength <= previousLength) {
        let shouldQueueAiOnUnchanged = false;
        const hasUnchangedAnalysisText = hasArticleAnalysisText(
          fresh.summary,
          fresh.content,
        );
        const eligibleForAiOnUnchanged =
          isVisible ||
          ((Boolean(options.interactive) || isSaved) &&
            isArticleEligibleForInteractiveAi(articleId, db));
        if (
          eligibleForAiOnUnchanged &&
          (Boolean(options.interactive) || isUnreadOrSaved) &&
          queueAi &&
          hasUnchangedAnalysisText
        ) {
          const alreadySettledAi = Boolean(
            db
              .prepare(
                `SELECT 1
                 FROM articles a
                 LEFT JOIN article_ai_metadata am ON am.article_id = a.id
                 WHERE a.id = ?
                   AND (
                     (am.analysis_status = 'ready' AND am.processed_at IS NOT NULL)
                     OR am.analysis_status IN ('failed', 'skipped')
                     OR (
                       am.article_id IS NULL
                       AND EXISTS (
                         SELECT 1 FROM jobs ai_done
                         WHERE ai_done.type = 'ai_process'
                           AND ai_done.status IN ('completed', 'failed')
                           AND CASE WHEN json_valid(ai_done.payload) = 1
                                    THEN json_extract(ai_done.payload, '$.articleId') END = +a.id
                           AND COALESCE(
                             CASE WHEN json_valid(ai_done.result) = 1
                                  THEN json_extract(ai_done.result, '$.skipped') END,
                             0
                           ) != 1
                       )
                     )
                   )`,
              )
              .get(articleId),
          );
          shouldQueueAiOnUnchanged = !alreadySettledAi;
        }
        return {
          outcome: {
            status: 'unchanged',
            upgraded: false,
            content: fresh.content || '',
            imageUrl: fresh.image_url || '',
            extractedLength: extractedPlainLength,
            previousLength,
          } satisfies ArticleCrawlOutcome,
          shouldQueueAi: shouldQueueAiOnUnchanged,
          shouldQueueJev:
            !shouldQueueAiOnUnchanged &&
            isVisible &&
            isUnreadOrSaved &&
            fresh.jev_score == null,
          feedId: fresh.feed_id,
        };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || extracted.imageUrl?.trim() || '';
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
          now: commitNow,
          clearJev: shouldClearJev,
          deleteQueuedJevJobs: Boolean(fresh.hidden),
          clearAiJobs: promptChanged,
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
               AND CASE WHEN json_valid(payload) = 1
                        THEN json_extract(payload, '$.articleId') END = ?`,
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
        } satisfies ArticleCrawlOutcome,
        shouldQueueAi,
        shouldQueueJev:
          isVisible &&
          !shouldQueueAi &&
          (shouldRefreshRanking ||
            (isUnreadOrSaved && fresh.jev_score == null)),
        feedId: fresh.feed_id,
      };
    })
    .immediate();

  if (
    txResult.outcome.status === 'upgraded' ||
    txResult.outcome.status === 'unchanged'
  ) {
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

  return txResult.outcome;
}
