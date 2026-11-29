import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { fetchPublisherArticle } from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  canProcessAiForExistingArticle,
  enqueueAiProcess,
  enqueueJevProcess,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  applyPreferenceModelToArticle,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import {
  getRankingFeedbackRevision,
  markArticleForRankingRefresh,
} from '#lib/server/ranking-freshness.ts';
import {
  countUserContentIds,
  restoresUserContentIds,
} from '#lib/utils/format.ts';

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
    };

export type CommitArticleContentUpgradeOutcome =
  | {
      status: 'upgraded';
      upgraded: true;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      queuedWork: boolean;
    }
  | {
      status: 'unchanged';
      upgraded: false;
      content: string;
      imageUrl: string;
      extractedLength: number;
      previousLength: number;
      queuedWork: false;
    }
  | {
      status: 'skipped';
      upgraded: false;
      reason: string;
      queuedWork: false;
    }
  | {
      status: 'conflict';
      upgraded: false;
      queuedWork: false;
    };

export type ArticleCrawlRow = {
  id: string;
  feed_id: string;
  url: string;
  external_url: string | null;
  summary: string | null;
  content: string | null;
  image_url: string | null;
  read: number | null;
  saved: number | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  thumbs_up: number | null;
  cleared_at: number | null;
  feed_enabled: number | null;
  feed_use_proxy: number | null;
  feed_fetch_full_text: number | null;
  feed_css_selector: string | null;
  ai_analysis_status: string | null;
};

const ARTICLE_CRAWL_SELECT_SQL = `
  SELECT a.id, a.feed_id, a.url, a.external_url, a.summary, a.content,
         a.image_url, a.read, a.saved, a.hidden, a.rejected, a.thumbs_down,
         a.thumbs_up, a.cleared_at,
         f.enabled AS feed_enabled,
         f.use_proxy AS feed_use_proxy,
         f.fetch_full_text AS feed_fetch_full_text,
         f.css_selector AS feed_css_selector,
         am.analysis_status AS ai_analysis_status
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
  const extracted = await fetchPublisherArticle(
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

export function commitArticleContentUpgrade(
  articleId: string,
  options: {
    content: string;
    imageUrl?: string | null;
    interactive?: boolean;
    source?: 'crawl' | 'app_open' | 'manual' | 'archive';
    settleCrawl?: boolean;
    recordCrawlIfMissing?: boolean;
    expectedContent?: string | null;
    allowFootnoteIdRestore?: boolean;
    now?: number;
  },
): CommitArticleContentUpgradeOutcome {
  const db = getDb();
  const extractedPlainLength = stripHtml(options.content).length;
  const queueAi = isAiProcessingConfigured();
  const commitNow = options.now ?? Date.now();

  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(articleId, db);

      if (!fresh) {
        return {
          outcome: {
            status: 'skipped',
            upgraded: false,
            reason: 'article_not_found',
            queuedWork: false,
          } satisfies CommitArticleContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasRankingRefreshMarker: false,
          feedId: '',
        };
      }

      if (
        options.expectedContent !== undefined &&
        (fresh.content ?? null) !== (options.expectedContent ?? null)
      ) {
        return {
          outcome: {
            status: 'conflict',
            upgraded: false,
            queuedWork: false,
          } satisfies CommitArticleContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasRankingRefreshMarker: false,
          feedId: fresh.feed_id,
        };
      }

      const freshSkip = getCrawlSkipOutcome(fresh, options.interactive);
      if (freshSkip) {
        return {
          outcome: {
            ...freshSkip,
            queuedWork: false,
          } satisfies CommitArticleContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasRankingRefreshMarker: false,
          feedId: fresh.feed_id,
        };
      }

      const previousLength = getStoredPlainTextLength(
        fresh.content,
        fresh.summary,
      );
      const restoresMissingIds =
        Boolean(options.allowFootnoteIdRestore) &&
        (restoresUserContentIds(options.content, fresh.content) ||
          (extractedPlainLength > 0 &&
            extractedPlainLength === previousLength &&
            stripHtml(options.content) === stripHtml(fresh.content || '') &&
            countUserContentIds(options.content) >
              countUserContentIds(fresh.content)));

      if (extractedPlainLength <= previousLength && !restoresMissingIds) {
        return {
          outcome: {
            status: 'unchanged',
            upgraded: false,
            content: fresh.content || '',
            imageUrl: fresh.image_url || '',
            extractedLength: extractedPlainLength,
            previousLength,
            queuedWork: false,
          } satisfies CommitArticleContentUpgradeOutcome,
          shouldQueueAi: false,
          shouldQueueJev: false,
          hasRankingRefreshMarker: false,
          feedId: fresh.feed_id,
        };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || options.imageUrl?.trim() || '';

      let isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;

      const hasAnalysisText = hasArticleAnalysisText(
        fresh.summary,
        options.content,
      );

      if (isVisible) {
        updateArticleExtractedContent(
          articleId,
          {
            content: options.content,
            imageUrl: options.imageUrl,
            now: commitNow,
            clearJev: true,
            resetAiMetadata: Boolean(queueAi || options.interactive),
          },
          db,
        );

        if (options.settleCrawl) {
          settleArticleCrawlJob(articleId, 'completed', {
            feedId: fresh.feed_id,
            recordIfMissing: options.recordCrawlIfMissing,
            result: {
              upgraded: true,
              status: 'upgraded',
              ...(options.source ? { source: options.source } : {}),
            },
            now: commitNow,
          });
        }

        if (
          !options.interactive &&
          !fresh.read &&
          !fresh.saved &&
          !fresh.thumbs_up
        ) {
          applyPreferenceModelToArticle(articleId);
          const refreshed = db
            .prepare(
              'SELECT hidden, rejected, thumbs_down FROM articles WHERE id = ?',
            )
            .get(articleId) as
            | { hidden: number; rejected: number; thumbs_down: number }
            | undefined;
          isVisible =
            Boolean(refreshed) &&
            !refreshed?.hidden &&
            !refreshed?.rejected &&
            !refreshed?.thumbs_down;
        } else {
          updateHeuristicScore(articleId);
        }

        const shouldQueueAi = isVisible && queueAi && hasAnalysisText;
        const shouldQueueJev = isVisible && !shouldQueueAi;
        let hasRankingRefreshMarker = false;
        if (isVisible && options.interactive) {
          markArticleForRankingRefresh(
            articleId,
            getRankingFeedbackRevision(),
            commitNow,
          );
          hasRankingRefreshMarker = true;
        }

        return {
          outcome: {
            status: 'upgraded',
            upgraded: true,
            content: options.content,
            imageUrl: nextImageUrl,
            extractedLength: extractedPlainLength,
            previousLength,
            queuedWork: false,
          } satisfies CommitArticleContentUpgradeOutcome,
          shouldQueueAi,
          shouldQueueJev,
          hasRankingRefreshMarker,
          feedId: fresh.feed_id,
        };
      }

      // Hidden or inactive article upgrade (e.g. `hide_on_open` reader upgrade):
      // preserve `jev_score` and `ready` AI metadata, skip `applyPreferenceModelToArticle`,
      // and recompute heuristic + combined scores via `updateHeuristicScore`.
      updateArticleExtractedContent(
        articleId,
        {
          content: options.content,
          imageUrl: options.imageUrl,
          now: commitNow,
        },
        db,
      );

      if (options.settleCrawl) {
        settleArticleCrawlJob(articleId, 'completed', {
          feedId: fresh.feed_id,
          recordIfMissing: options.recordCrawlIfMissing,
          result: {
            upgraded: true,
            status: 'upgraded',
            ...(options.source ? { source: options.source } : {}),
          },
          now: commitNow,
        });
      }

      const shouldQueueHiddenInitialAi =
        queueAi &&
        fresh.ai_analysis_status !== 'ready' &&
        hasAnalysisText &&
        canProcessAiForExistingArticle(articleId);

      if (shouldQueueHiddenInitialAi) {
        db.prepare(
          `
            UPDATE article_ai_metadata
            SET analysis_status = 'pending',
                analysis_error = '',
                processed_at = NULL
            WHERE article_id = ? AND analysis_status != 'ready'
          `,
        ).run(articleId);
      }

      updateHeuristicScore(articleId);

      return {
        outcome: {
          status: 'upgraded',
          upgraded: true,
          content: options.content,
          imageUrl: nextImageUrl,
          extractedLength: extractedPlainLength,
          previousLength,
          queuedWork: false,
        } satisfies CommitArticleContentUpgradeOutcome,
        shouldQueueAi: shouldQueueHiddenInitialAi,
        shouldQueueJev: false,
        hasRankingRefreshMarker: false,
        feedId: fresh.feed_id,
      };
    })
    .immediate();

  if (txResult.outcome.upgraded) {
    let queuedJob = txResult.hasRankingRefreshMarker;
    if (txResult.shouldQueueAi) {
      queuedJob =
        Boolean(
          enqueueAiProcess(articleId, {
            feedId: txResult.feedId,
            now: commitNow,
          }),
        ) || queuedJob;
    } else if (txResult.shouldQueueJev) {
      queuedJob =
        Boolean(
          enqueueJevProcess(articleId, {
            feedId: txResult.feedId,
            now: commitNow,
          }),
        ) || queuedJob;
    }
    return {
      ...txResult.outcome,
      queuedWork: queuedJob,
    };
  }

  return txResult.outcome;
}

export async function crawlAndSaveArticleFullText(
  articleId: string,
  options: {
    /** Allow interactive reader extraction even if automatic feed crawling is off or article was auto-hidden on open. */
    interactive?: boolean;
    settleCrawl?: boolean;
    recordCrawlIfMissing?: boolean;
    source?: 'crawl' | 'app_open' | 'manual' | 'archive';
    now?: number;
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
    };
  }

  const extracted = await fetchArticlePublisherContent(initial);
  if (!extracted) {
    return {
      status: 'failed',
      upgraded: false,
      error: 'Failed to extract full text from publisher',
    };
  }

  const committed = commitArticleContentUpgrade(articleId, {
    content: extracted.content,
    imageUrl: extracted.imageUrl,
    interactive: options.interactive,
    source: options.source ?? (options.interactive ? 'app_open' : 'crawl'),
    settleCrawl: options.settleCrawl,
    recordCrawlIfMissing: options.recordCrawlIfMissing,
    allowFootnoteIdRestore: options.interactive,
    now: options.now,
  });

  if (committed.status === 'upgraded') {
    return {
      status: 'upgraded',
      upgraded: true,
      content: committed.content,
      imageUrl: committed.imageUrl,
      extractedLength: committed.extractedLength,
      previousLength: committed.previousLength,
    };
  }
  if (committed.status === 'unchanged') {
    return {
      status: 'unchanged',
      upgraded: false,
      content: committed.content,
      imageUrl: committed.imageUrl,
      extractedLength: committed.extractedLength,
      previousLength: committed.previousLength,
    };
  }
  return {
    status: 'skipped',
    upgraded: false,
    reason: committed.status === 'skipped' ? committed.reason : 'conflict',
  };
}
