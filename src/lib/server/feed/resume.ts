import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  canAnalyzeExistingArticle,
  hasInteractiveCrawlUpgrade,
} from '#lib/server/ai/eligibility.ts';
import {
  isRankingProviderConfigured,
  wasArticleScoredAtFeedbackState,
} from '#lib/server/ai/jev.ts';
import { markTrackedReadyRowsWithChangedPromptsStale } from '#lib/server/ai/prompt-snapshots.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  isArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import {
  AI_PROCESS_JOB_TYPE,
  ARTICLE_CRAWL_JOB_TYPE,
  DEFAULT_AI_PROCESS_MAX_ATTEMPTS,
  DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
  DEFAULT_FEED_FETCH_MAX_ATTEMPTS,
  FEED_FETCH_JOB_TYPE,
  getArticleCrawlBatchDelayMs,
  MAX_RETRY_DELAY_MS,
  normalizeCrawlSettings,
  type AiProcessJobPayload,
  type ArticleCrawlJobPayload,
  type FeedFetchJobPayload,
} from '#lib/server/feed/job-queue.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  reconcileAutoHiddenArticles,
  reconcileFeedArticlesPreferences,
} from '#lib/server/preferences.ts';
import {
  getLatestRankingFeedbackTimestamp,
  getRankingFeedbackRevision,
  RANKING_REFRESH_RATE_LIMIT_MS,
} from '#lib/server/ranking-freshness.ts';
import { getRankingProviderSnapshot } from '#lib/server/ranking-provider.ts';

const RECENT_RESUME_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
const JOB_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_CRAWLED_PLAIN_TEXT_CHARS = 1200;
const MIN_PER_FEED_RECENT_ARTICLES = 25;
const MAX_PER_FEED_RECENT_ARTICLES = 100;
const SQLITE_IN_CHUNK_SIZE = 400;
const JOB_INSERT_CHUNK_SIZE = 100;
const REFRESH_UPSERT_CHUNK_SIZE = 150;
export const MAX_RESUME_RECONCILE_ARTICLES = 500;

export type ResumeFeedsOptions = {
  now?: number;
  enqueueFetch?: boolean;
  db?: Database.Database;
};

export type ResumeFeedsResult = {
  feedsResumed: number;
  articlesReconciled: number;
  articlesHidden: number;
  staleScoresCleared: number;
  refreshesQueued: number;
  crawlJobsQueued: number;
  aiJobsQueued: number;
  fetchJobsQueued: number;
};

type StaleScoreCandidateRow = {
  id: string;
  jev_processed_at: number | null;
  ranking_refreshed_at: number | null;
  created_at: number | null;
  fetched_at: number | null;
  scored_at_current_state: number;
};

type ResumeArticleCandidateRow = {
  id: string;
  feed_id: string;
  read: number;
  saved: number;
  hidden: number;
  allow_enrichment: number;
  summary: string | null;
  content: string | null;
  body_origin: string | null;
  jev_score: number | null;
  ranking_refreshed_at: number | null;
  fetched_at: number;
  fetch_full_text: number;
  css_selector: string | null;
  use_proxy: number;
  ai_article_id: string | null;
  ai_analysis_status: string | null;
  ai_needs_upgrade_reanalysis: number;
  has_any_crawl_job: number;
  has_active_or_blocking_ai_job: number;
  has_completed_jev_job: number;
  has_active_or_blocked_jev_job: number;
};

function normalizeFeedIds(feedIds: string[]): string[] {
  const unique = new Set<string>();
  for (const raw of feedIds) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed) unique.add(trimmed);
  }
  return [...unique];
}

function collectStaleScoredArticleIds(
  db: Database.Database,
  serializedFeedIds: string,
  feedbackRevision: number,
  latestFeedbackAt: number,
): string[] {
  const candidates = db
    .prepare(
      `
        SELECT a.id,
               a.jev_processed_at,
               a.ranking_refreshed_at,
               a.created_at,
               a.fetched_at,
               CASE
                 WHEN COALESCE(a.jev_processed_at, a.ranking_refreshed_at) = ?
                  AND EXISTS (
                    SELECT 1 FROM jobs j
                    WHERE j.type = 'jev_process'
                      AND j.status = 'completed'
                      AND CASE WHEN json_valid(j.payload) = 1
                               THEN json_extract(j.payload, '$.articleId') END = +a.id
                      AND COALESCE(j.completed_at, 0) >= COALESCE(a.jev_processed_at, a.ranking_refreshed_at, 0)
                      AND CASE WHEN json_valid(j.result) = 1
                               THEN CAST(COALESCE(json_extract(j.result, '$.feedbackRevision'), -1) AS INTEGER)
                               ELSE -1 END >= ?
                      AND CASE WHEN json_valid(j.result) = 1
                               THEN CAST(COALESCE(json_extract(j.result, '$.feedbackTimestamp'), -1) AS INTEGER)
                               ELSE -1 END >= ?
                  )
                 THEN 1
                 ELSE 0
               END AS scored_at_current_state
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.feed_id IN (SELECT value FROM json_each(?))
          AND f.enabled = 1
          AND a.cleared_at IS NULL
          AND COALESCE(a.hidden, 0) = 0
          AND COALESCE(a.rejected, 0) = 0
          AND COALESCE(a.thumbs_down, 0) = 0
          AND a.jev_score IS NOT NULL
          AND COALESCE(a.jev_processed_at, a.ranking_refreshed_at, a.created_at, a.fetched_at, 0) <= ?
      `,
    )
    .all(
      latestFeedbackAt,
      feedbackRevision,
      latestFeedbackAt,
      serializedFeedIds,
      latestFeedbackAt,
    ) as StaleScoreCandidateRow[];

  const staleIds: string[] = [];
  for (const row of candidates) {
    const priorScoredAt = row.jev_processed_at ?? row.ranking_refreshed_at;
    if (priorScoredAt == null) {
      const baselineAt = row.created_at ?? row.fetched_at ?? 0;
      if (latestFeedbackAt >= baselineAt) {
        staleIds.push(row.id);
      }
      continue;
    }

    if (priorScoredAt < latestFeedbackAt) {
      staleIds.push(row.id);
      continue;
    }

    if (
      priorScoredAt === latestFeedbackAt &&
      row.scored_at_current_state === 0 &&
      !wasArticleScoredAtFeedbackState(
        row.id,
        priorScoredAt,
        feedbackRevision,
        latestFeedbackAt,
        db,
      )
    ) {
      staleIds.push(row.id);
    }
  }
  return staleIds;
}

/**
 * Synchronously reconcile preferences, stale personalized scores, refresh
 * queue entries, and missing background crawl/AI/fetch jobs when feeds
 * transition back to enabled. Callers invoke this inside the activation
 * transaction after setting `feeds.enabled = 1`.
 */
export function reconcileResumedFeeds(
  feedIds: string[],
  options: ResumeFeedsOptions = {},
): ResumeFeedsResult {
  const uniqueFeedIds = normalizeFeedIds(feedIds);
  if (uniqueFeedIds.length === 0) {
    return {
      feedsResumed: 0,
      articlesReconciled: 0,
      articlesHidden: 0,
      staleScoresCleared: 0,
      refreshesQueued: 0,
      crawlJobsQueued: 0,
      aiJobsQueued: 0,
      fetchJobsQueued: 0,
    };
  }

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const enqueueFetch = options.enqueueFetch !== false;
  const serializedFeedIds = JSON.stringify(uniqueFeedIds);

  const feedbackRevision = getRankingFeedbackRevision(db);
  const rankingProviderSnapshot = getRankingProviderSnapshot(db);
  const providerRevision = rankingProviderSnapshot.revision;
  const latestFeedbackAt = getLatestRankingFeedbackTimestamp(db);
  const aiConfigured = isAiProcessingConfigured(db);
  const rankingConfigured = isRankingProviderConfigured(
    rankingProviderSnapshot.provider,
  );
  if (aiConfigured) {
    markTrackedReadyRowsWithChangedPromptsStale(db, now);
  }

  // Restore decayed preference_model auto-hides before selection and scoring.
  // Skip immediate score writes here because reconcileFeedArticlesPreferences
  // scores all visible items (including newly unhidden rows) in one pass below.
  reconcileAutoHiddenArticles({
    feedIds: uniqueFeedIds,
    now,
    db,
    skipScoreUpdate: true,
  });

  const recentCutoff = now - RECENT_RESUME_WINDOW_MS;
  const failedJevCooldownCutoff = now - MAX_RETRY_DELAY_MS;
  const candidates = db
    .prepare(
      `
        WITH visible_items AS (
          SELECT a.id,
                 a.feed_id,
                 a.fetched_at,
                 COALESCE(a.saved, 0) AS saved,
                 ROW_NUMBER() OVER (
                   PARTITION BY a.feed_id
                   ORDER BY a.fetched_at DESC, a.id DESC
                 ) AS overall_feed_rank,
                 CASE WHEN COALESCE(a.saved, 0) = 0 THEN
                   ROW_NUMBER() OVER (
                     PARTITION BY a.feed_id, COALESCE(a.saved, 0)
                     ORDER BY a.fetched_at DESC, a.id DESC
                   )
                 ELSE NULL END AS non_saved_rank
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          WHERE a.feed_id IN (SELECT value FROM json_each(?))
            AND f.enabled = 1
            AND a.cleared_at IS NULL
            AND (COALESCE(a.hidden, 0) = 0 OR COALESCE(a.saved, 0) = 1)
            AND COALESCE(a.rejected, 0) = 0
            AND COALESCE(a.thumbs_down, 0) = 0
        ),
        enrichment_window AS (
          SELECT id,
                 overall_feed_rank,
                 fetched_at
          FROM visible_items
          WHERE (
            saved = 0
            AND non_saved_rank <= ?
            AND (fetched_at >= ? OR non_saved_rank <= ?)
          )
          OR (
            saved = 1
            AND overall_feed_rank <= ?
          )
          ORDER BY overall_feed_rank ASC, fetched_at DESC, id DESC
          LIMIT ?
        ),
        selected_ids AS (
          SELECT v.id,
                 v.overall_feed_rank AS feed_recency_rank,
                 v.fetched_at,
                 CASE WHEN ew.id IS NOT NULL THEN 1 ELSE 0 END AS allow_enrichment
          FROM visible_items v
          LEFT JOIN enrichment_window ew ON ew.id = v.id
          WHERE ew.id IS NOT NULL OR v.saved = 1
        )
        SELECT a.id,
               a.feed_id,
               COALESCE(a.read, 0) AS read,
               COALESCE(a.saved, 0) AS saved,
               COALESCE(a.hidden, 0) AS hidden,
               s.allow_enrichment,
               a.summary,
               a.content,
               a.body_origin,
               a.jev_score,
               a.ranking_refreshed_at,
               a.fetched_at,
               COALESCE(f.fetch_full_text, 0) AS fetch_full_text,
               f.css_selector,
               COALESCE(f.use_proxy, 0) AS use_proxy,
               am.article_id AS ai_article_id,
               am.analysis_status AS ai_analysis_status,
               CASE WHEN am.analysis_status = 'ready' AND (
                 am.processed_at IS NULL
                 OR EXISTS (
                   SELECT 1 FROM jobs c
                   WHERE c.type = 'article_crawl'
                     AND c.status = 'completed'
                     AND CASE WHEN json_valid(c.payload) = 1
                              THEN json_extract(c.payload, '$.articleId') END = +a.id
                     AND CASE WHEN json_valid(c.result) = 1
                              THEN json_extract(c.result, '$.upgraded') END = 1
                     AND COALESCE(c.completed_at, c.created_at) > am.processed_at
                 )
               ) THEN 1 ELSE 0 END AS ai_needs_upgrade_reanalysis,
               CASE WHEN EXISTS (
                 SELECT 1 FROM jobs crawl
                 WHERE crawl.type = 'article_crawl'
                   AND CASE WHEN json_valid(crawl.payload) = 1
                            THEN json_extract(crawl.payload, '$.articleId') END = +a.id
               ) THEN 1 ELSE 0 END AS has_any_crawl_job,
               CASE WHEN EXISTS (
                 SELECT 1 FROM jobs ai
                 WHERE ai.type = 'ai_process'
                   AND ai.status IN ('queued', 'processing', 'failed')
                   AND (am.article_id IS NULL OR ai.status != 'failed')
                   AND CASE WHEN json_valid(ai.payload) = 1
                            THEN json_extract(ai.payload, '$.articleId') END = +a.id
               ) THEN 1 ELSE 0 END AS has_active_or_blocking_ai_job,
               CASE WHEN EXISTS (
                 SELECT 1 FROM jobs jev_done
                 WHERE jev_done.type = 'jev_process'
                   AND jev_done.status = 'completed'
                   AND CASE WHEN json_valid(jev_done.payload) = 1
                            THEN json_extract(jev_done.payload, '$.articleId') END = +a.id
               ) THEN 1 ELSE 0 END AS has_completed_jev_job,
               CASE WHEN EXISTS (
                 SELECT 1 FROM jobs jev_block
                 WHERE jev_block.type = 'jev_process'
                   AND CASE WHEN json_valid(jev_block.payload) = 1
                            THEN json_extract(jev_block.payload, '$.articleId') END = +a.id
                   AND (
                     jev_block.status IN ('queued', 'processing')
                     OR (
                       jev_block.status = 'failed'
                       AND (
                         CASE WHEN json_valid(jev_block.payload) = 1
                              THEN json_extract(jev_block.payload, '$.backfillRecovery') END = 1
                         OR COALESCE(jev_block.completed_at, jev_block.created_at) > ?
                       )
                     )
                   )
               ) THEN 1 ELSE 0 END AS has_active_or_blocked_jev_job
        FROM selected_ids s
        JOIN articles a ON a.id = s.id
        JOIN feeds f ON f.id = a.feed_id
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id
        ORDER BY s.feed_recency_rank ASC, s.fetched_at DESC, a.id DESC
      `,
    )
    .all(
      serializedFeedIds,
      MAX_PER_FEED_RECENT_ARTICLES,
      recentCutoff,
      MIN_PER_FEED_RECENT_ARTICLES,
      MAX_PER_FEED_RECENT_ARTICLES,
      MAX_RESUME_RECONCILE_ARTICLES,
      failedJevCooldownCutoff,
    ) as ResumeArticleCandidateRow[];

  // Evaluate local preference filtering and heuristic scores across all visible
  // items and saved bookmarks without row caps.
  const { reconciledCount, hiddenIds } = reconcileFeedArticlesPreferences(
    uniqueFeedIds,
    { now, db },
  );

  const staleScoredIds = new Set<string>();
  if (latestFeedbackAt !== null && latestFeedbackAt > 0) {
    for (const id of collectStaleScoredArticleIds(
      db,
      serializedFeedIds,
      feedbackRevision,
      latestFeedbackAt,
    )) {
      staleScoredIds.add(id);
    }
    if (staleScoredIds.size > 0) {
      const serializedStaleIds = JSON.stringify([...staleScoredIds]);
      db.prepare(
        `
          UPDATE articles AS a
          SET jev_score = NULL,
              jev_processed_at = NULL,
              jev_error = '',
              combined_score = (
                SELECT ROUND(MAX(0, MIN(100,
                  COALESCE(a.heuristic_score, 50) * 0.6 +
                  (
                    COALESCE(am.ai_relevance_score, 0) * 0.7 +
                    COALESCE(am.quality_score, 0) * 0.2 +
                    COALESCE(am.novelty_score, 0) * 0.1
                  ) * 40
                )))
                FROM article_ai_metadata am
                WHERE am.article_id = a.id AND am.analysis_status = 'ready'
              )
          WHERE a.id IN (SELECT value FROM json_each(?))
        `,
      ).run(serializedStaleIds);
    }
  }

  const skippedAiArticleIds: string[] = [];
  const upgradeReadyAiArticleIds: string[] = [];
  const refreshRowsToUpsert: Array<{
    articleId: string;
    requestedRevision: number;
    heuristicRevision: number;
    notBefore: number;
    createdAt: number;
  }> = [];
  const queuedJobsToInsert: Array<{
    id: string;
    type: string;
    payload: string;
    maxAttempts: number;
    scheduledAt: number;
    createdAt: number;
  }> = [];

  const articlesHidden = hiddenIds.size;
  let refreshesQueued = 0;
  let crawlJobsQueued = 0;
  let aiJobsQueued = 0;

  for (const row of candidates) {
    if (hiddenIds.has(row.id)) {
      continue;
    }
    const isHidden = row.hidden === 1;
    if (isHidden && row.saved === 0) {
      continue;
    }

    if (row.allow_enrichment === 1) {
      const canCrawlHiddenSavedLinkpost =
        isHidden &&
        row.saved === 1 &&
        stripHtml(row.content || '').length <=
          stripHtml(row.summary || '').length;
      if (
        row.read === 0 &&
        (!isHidden || canCrawlHiddenSavedLinkpost) &&
        row.fetch_full_text === 1 &&
        row.has_any_crawl_job === 0
      ) {
        const crawlSettings = normalizeCrawlSettings({
          cssSelector: row.css_selector,
          useProxy: row.use_proxy,
        });
        const olderThanJobRetention =
          row.fetched_at < now - JOB_HISTORY_RETENTION_MS;
        const shouldCrawl = isArticleBodyOrigin(row.body_origin)
          ? shouldCrawlArticleBody(row.body_origin, crawlSettings.cssSelector)
          : !olderThanJobRetention
            ? true
            : (() => {
                const contentLen = stripHtml(row.content || '').length;
                const summaryLen = stripHtml(row.summary || '').length;
                return (
                  contentLen <= summaryLen ||
                  contentLen < MIN_CRAWLED_PLAIN_TEXT_CHARS
                );
              })();
        if (shouldCrawl) {
          const scheduledAt =
            now + getArticleCrawlBatchDelayMs(crawlJobsQueued);
          queuedJobsToInsert.push({
            id: crypto.randomUUID(),
            type: ARTICLE_CRAWL_JOB_TYPE,
            payload: JSON.stringify({
              articleId: row.id,
              feedId: row.feed_id,
              cssSelector: crawlSettings.cssSelector,
              useProxy: crawlSettings.useProxy,
              ...(crawlSettings.cssSelector && row.body_origin === 'full'
                ? { force: true }
                : {}),
            } satisfies ArticleCrawlJobPayload),
            maxAttempts: DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
            scheduledAt,
            createdAt: now,
          });
          crawlJobsQueued += 1;
        }
      }

      const needsInitialOrRetryAi =
        row.ai_article_id === null ||
        row.ai_analysis_status === 'pending' ||
        row.ai_analysis_status === 'skipped' ||
        row.ai_needs_upgrade_reanalysis === 1;
      const interactiveUpgrade =
        row.read === 1 && row.saved === 0
          ? hasInteractiveCrawlUpgrade(row.id, db)
          : false;
      if (
        aiConfigured &&
        (row.read === 0 || row.saved === 1 || interactiveUpgrade) &&
        (!isHidden || row.saved === 1) &&
        row.has_active_or_blocking_ai_job === 0 &&
        needsInitialOrRetryAi &&
        hasArticleAnalysisText(row.summary, row.content)
      ) {
        if (row.ai_analysis_status === 'skipped') {
          skippedAiArticleIds.push(row.id);
        } else if (row.ai_needs_upgrade_reanalysis === 1) {
          upgradeReadyAiArticleIds.push(row.id);
        }
        queuedJobsToInsert.push({
          id: crypto.randomUUID(),
          type: AI_PROCESS_JOB_TYPE,
          payload: JSON.stringify({
            articleId: row.id,
            feedId: row.feed_id,
            ...(interactiveUpgrade ? { interactive: true } : {}),
          } satisfies AiProcessJobPayload),
          maxAttempts: DEFAULT_AI_PROCESS_MAX_ATTEMPTS,
          scheduledAt: now,
          createdAt: now,
        });
        aiJobsQueued += 1;
      }
    }

    const effectiveJevScore = staleScoredIds.has(row.id) ? null : row.jev_score;
    const shouldQueueRefresh =
      !isHidden &&
      (staleScoredIds.has(row.id) ||
        ((row.read === 0 || row.saved === 1) &&
          effectiveJevScore == null &&
          row.has_active_or_blocked_jev_job === 0 &&
          (row.has_completed_jev_job === 1 ||
            rankingConfigured ||
            latestFeedbackAt !== null ||
            providerRevision > 0)));

    if (shouldQueueRefresh) {
      const lastRefreshedAt = Number(row.ranking_refreshed_at || 0);
      const notBefore = Math.max(
        now,
        lastRefreshedAt + RANKING_REFRESH_RATE_LIMIT_MS,
      );
      refreshRowsToUpsert.push({
        articleId: row.id,
        requestedRevision: feedbackRevision,
        heuristicRevision: feedbackRevision,
        notBefore,
        createdAt: now,
      });
      refreshesQueued += 1;
    }
  }

  if (aiConfigured) {
    const interactiveHiddenCandidates = db
      .prepare(
        `
          SELECT a.id,
                 a.feed_id,
                 a.summary,
                 a.content,
                 am.analysis_status AS ai_analysis_status
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          LEFT JOIN article_ai_metadata am ON am.article_id = a.id
          WHERE a.feed_id IN (SELECT value FROM json_each(?))
            AND f.enabled = 1
            AND a.cleared_at IS NULL
            AND COALESCE(a.hidden, 0) = 1
            AND COALESCE(a.saved, 0) = 0
            AND COALESCE(a.read, 0) = 1
            AND COALESCE(a.rejected, 0) = 0
            AND COALESCE(a.thumbs_down, 0) = 0
            AND a.fetched_at >= ?
            AND (am.article_id IS NULL OR am.analysis_status IN ('pending', 'skipped'))
            AND NOT EXISTS (
              SELECT 1 FROM jobs ai
              WHERE ai.type = 'ai_process'
                AND ai.status IN ('queued', 'processing', 'failed')
                AND (am.article_id IS NULL OR ai.status != 'failed')
                AND CASE WHEN json_valid(ai.payload) = 1
                         THEN json_extract(ai.payload, '$.articleId') END = +a.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM jobs crawl
              WHERE crawl.type = 'article_crawl'
                AND crawl.status IN ('queued', 'processing')
                AND CASE WHEN json_valid(crawl.payload) = 1
                         THEN json_extract(crawl.payload, '$.articleId') END = +a.id
            )
          ORDER BY a.fetched_at DESC, a.id DESC
          LIMIT 50
        `,
      )
      .all(serializedFeedIds, recentCutoff) as Array<{
      id: string;
      feed_id: string;
      summary: string | null;
      content: string | null;
      ai_analysis_status: string | null;
    }>;

    for (const row of interactiveHiddenCandidates) {
      if (!hasArticleAnalysisText(row.summary, row.content)) continue;
      if (!canAnalyzeExistingArticle(row.id, { db })) continue;
      if (row.ai_analysis_status === 'skipped') {
        skippedAiArticleIds.push(row.id);
      }
      queuedJobsToInsert.push({
        id: crypto.randomUUID(),
        type: AI_PROCESS_JOB_TYPE,
        payload: JSON.stringify({
          articleId: row.id,
          feedId: row.feed_id,
          interactive: true,
        } satisfies AiProcessJobPayload),
        maxAttempts: DEFAULT_AI_PROCESS_MAX_ATTEMPTS,
        scheduledAt: now,
        createdAt: now,
      });
      aiJobsQueued += 1;
    }
  }

  for (
    let offset = 0;
    offset < skippedAiArticleIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = skippedAiArticleIds.slice(
      offset,
      offset + SQLITE_IN_CHUNK_SIZE,
    );
    db.prepare(
      `
        UPDATE article_ai_metadata
        SET analysis_status = 'pending',
            analysis_error = '',
            processed_at = NULL
        WHERE article_id IN (${chunk.map(() => '?').join(', ')})
          AND analysis_status = 'skipped'
      `,
    ).run(...chunk);
  }

  for (
    let offset = 0;
    offset < upgradeReadyAiArticleIds.length;
    offset += SQLITE_IN_CHUNK_SIZE
  ) {
    const chunk = upgradeReadyAiArticleIds.slice(
      offset,
      offset + SQLITE_IN_CHUNK_SIZE,
    );
    db.prepare(
      `
        UPDATE article_ai_metadata
        SET analysis_error = '',
            processed_at = NULL
        WHERE article_id IN (${chunk.map(() => '?').join(', ')})
          AND analysis_status = 'ready'
      `,
    ).run(...chunk);
  }

  for (
    let offset = 0;
    offset < refreshRowsToUpsert.length;
    offset += REFRESH_UPSERT_CHUNK_SIZE
  ) {
    const chunk = refreshRowsToUpsert.slice(
      offset,
      offset + REFRESH_UPSERT_CHUNK_SIZE,
    );
    const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ');
    const params = chunk.flatMap((entry) => [
      entry.articleId,
      entry.requestedRevision,
      entry.heuristicRevision,
      entry.notBefore,
      entry.createdAt,
    ]);
    db.prepare(
      `
        INSERT INTO ranking_refresh_queue
          (article_id, requested_revision, heuristic_revision, not_before, created_at)
        VALUES ${valuesSql}
        ON CONFLICT(article_id) DO UPDATE SET
          requested_revision = MAX(ranking_refresh_queue.requested_revision, excluded.requested_revision),
          heuristic_revision = CASE
            WHEN excluded.requested_revision >= ranking_refresh_queue.requested_revision
            THEN excluded.heuristic_revision
            ELSE ranking_refresh_queue.heuristic_revision
          END,
          not_before = MAX(ranking_refresh_queue.not_before, excluded.not_before)
      `,
    ).run(...params);
  }

  let fetchJobsQueued = 0;
  if (enqueueFetch) {
    const existingActiveFeeds = db
      .prepare(
        `
          SELECT id,
                 status,
                 CASE WHEN json_valid(payload) = 1
                      THEN json_extract(payload, '$.feedId') END AS feed_id,
                 CASE WHEN json_valid(payload) = 1
                      THEN json_extract(payload, '$.force') END AS is_forced
          FROM jobs
          WHERE type = ?
            AND status IN ('queued', 'processing')
            AND CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.feedId') END IN (
              SELECT value FROM json_each(?)
            )
          ORDER BY created_at ASC, id ASC
        `,
      )
      .all(FEED_FETCH_JOB_TYPE, serializedFeedIds) as Array<{
      id: string;
      status: string;
      feed_id: string | null;
      is_forced: unknown;
    }>;

    const queuedJobByFeedId = new Map<string, string>();
    const processingForcedFeedIds = new Set<string>();
    for (const row of existingActiveFeeds) {
      if (!row.feed_id) continue;
      if (row.status === 'queued' && !queuedJobByFeedId.has(row.feed_id)) {
        queuedJobByFeedId.set(row.feed_id, row.id);
      } else if (
        row.status === 'processing' &&
        (row.is_forced === true || row.is_forced === 1)
      ) {
        processingForcedFeedIds.add(row.feed_id);
      }
    }

    const jobIdsToWake: string[] = [];
    for (const feedId of uniqueFeedIds) {
      const existingJobId = queuedJobByFeedId.get(feedId);
      if (existingJobId) {
        jobIdsToWake.push(existingJobId);
        fetchJobsQueued += 1;
      } else if (!processingForcedFeedIds.has(feedId)) {
        queuedJobsToInsert.push({
          id: crypto.randomUUID(),
          type: FEED_FETCH_JOB_TYPE,
          payload: JSON.stringify({
            feedId,
            force: true,
          } satisfies FeedFetchJobPayload),
          maxAttempts: DEFAULT_FEED_FETCH_MAX_ATTEMPTS,
          scheduledAt: now,
          createdAt: now,
        });
        fetchJobsQueued += 1;
      }
    }

    for (
      let offset = 0;
      offset < jobIdsToWake.length;
      offset += SQLITE_IN_CHUNK_SIZE
    ) {
      const chunk = jobIdsToWake.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
      db.prepare(
        `
          UPDATE jobs
          SET scheduled_at = MAX(
                MIN(COALESCE(scheduled_at, ?), ?),
                CASE
                  WHEN json_valid(result) = 1
                  THEN COALESCE(CAST(json_extract(result, '$.retryAt') AS INTEGER), 0)
                  ELSE 0
                END
              ),
              error_message = '',
              payload = json_set(payload, '$.force', json('true'))
          WHERE id IN (${chunk.map(() => '?').join(', ')})
            AND status = 'queued'
        `,
      ).run(now, now, ...chunk);
    }
  }

  for (
    let offset = 0;
    offset < queuedJobsToInsert.length;
    offset += JOB_INSERT_CHUNK_SIZE
  ) {
    const chunk = queuedJobsToInsert.slice(
      offset,
      offset + JOB_INSERT_CHUNK_SIZE,
    );
    const valuesSql = chunk
      .map(() => "(?, ?, 'queued', ?, '{}', '', 0, ?, ?, ?)")
      .join(', ');
    const params = chunk.flatMap((job) => [
      job.id,
      job.type,
      job.payload,
      job.maxAttempts,
      job.scheduledAt,
      job.createdAt,
    ]);
    db.prepare(
      `
        INSERT INTO jobs (
          id, type, status, payload, result, error_message, attempts,
          max_attempts, scheduled_at, created_at
        ) VALUES ${valuesSql}
      `,
    ).run(...params);
  }

  return {
    feedsResumed: uniqueFeedIds.length,
    articlesReconciled: reconciledCount,
    articlesHidden,
    staleScoresCleared: staleScoredIds.size,
    refreshesQueued,
    crawlJobsQueued,
    aiJobsQueued,
    fetchJobsQueued,
  };
}
