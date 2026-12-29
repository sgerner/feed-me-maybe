import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  isRankingProviderConfigured,
  wasArticleScoredAtFeedbackState,
} from '#lib/server/ai/jev.ts';
import { markTrackedReadyRowsWithChangedPromptsStale } from '#lib/server/ai/prompt-snapshots.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { getDb } from '#lib/server/db/index.ts';
import { inspectStoredFeedSecrets } from '#lib/server/feed-auth.ts';
import { sqlHasPermanentTruncationFailure } from '#lib/server/feed/enrichment-sql.ts';
import {
  hasStoredFullArticleBody,
  isArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import {
  AI_PROCESS_JOB_TYPE,
  ARTICLE_CRAWL_JOB_TYPE,
  DEFAULT_AI_BACKFILL_BATCH_SIZE,
  DEFAULT_AI_PROCESS_MAX_ATTEMPTS,
  DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
  DEFAULT_FEED_FETCH_MAX_ATTEMPTS,
  FEED_FETCH_JOB_TYPE,
  getArticleCrawlBatchDelayMs,
  MAX_RETRY_DELAY_MS,
  normalizeCrawlSettings,
  registerPendingFeedFollowUpJobs,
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
import {
  captureEffectiveScores,
  recordScoreChangesFromBeforeMap,
} from '#lib/server/score-history.ts';
import { excludeWebhookFeedSql } from '#lib/server/webhook-ingest.ts';

const RECENT_RESUME_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
const JOB_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_CRAWLED_PLAIN_TEXT_CHARS = 1200;
const MIN_PER_FEED_RECENT_ARTICLES = 25;
const MAX_PER_FEED_RECENT_ARTICLES = 100;
const SQLITE_IN_CHUNK_SIZE = 400;
const JOB_INSERT_CHUNK_SIZE = 100;
const REFRESH_UPSERT_CHUNK_SIZE = 150;
export const MAX_RESUME_RECONCILE_ARTICLES = 500;
export { DEFAULT_AI_BACKFILL_BATCH_SIZE as MAX_RESUME_AI_JOBS };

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
  prior_scored_at: number | null;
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
  remove_selector: string | null;
  url_rewrite_rules: string | null;
  use_proxy: number;
  auth_username: string | null;
  auth_password: string | null;
  cookie_header: string | null;
  custom_headers: string | null;
  poll_suspended_reason: string | null;
  ai_article_id: string | null;
  ai_analysis_status: string | null;
  ai_processed_at: number | null;
  has_any_crawl_job: number;
  has_active_ai_job: number;
  has_recent_failed_ai_job: number;
  has_permanent_truncation: number;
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
  // Failed attempts update jev_processed_at without replacing the cached score.
  // Legacy rows without a success timestamp cannot reliably date their score.
  const candidates = db
    .prepare(
      `
        SELECT a.id,
               a.ranking_refreshed_at AS prior_scored_at,
               a.created_at,
               a.fetched_at,
               CASE
                 WHEN a.ranking_refreshed_at = ?
                  AND EXISTS (
                    SELECT 1 FROM jobs j
                    WHERE j.type = 'jev_process'
                      AND j.status = 'completed'
                      AND CASE WHEN json_valid(j.payload) = 1
                               THEN json_extract(j.payload, '$.articleId') END = +a.id
                      AND CASE WHEN json_valid(j.result) = 1
                               THEN COALESCE(json_extract(j.result, '$.skipped'), 0)
                               ELSE 0 END != 1
                      AND CASE WHEN json_valid(j.result) = 1
                               THEN COALESCE(json_extract(j.result, '$.processed'), 1)
                               ELSE 1 END != 0
                      AND COALESCE(j.completed_at, 0) >= COALESCE(a.ranking_refreshed_at, 0)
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
          AND COALESCE(a.ranking_refreshed_at, a.created_at, a.fetched_at, 0) <= ?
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
    const priorScoredAt = row.prior_scored_at;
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
    markTrackedReadyRowsWithChangedPromptsStale(db, now, {
      feedIds: uniqueFeedIds,
    });
  }

  // Restore decayed preference_model auto-hides before selection and scoring.
  // Skip immediate score writes here because reconcileFeedArticlesPreferences
  // scores all visible items (including newly unhidden rows) in one pass below.
  reconcileAutoHiddenArticles({
    feedIds: uniqueFeedIds,
    maxAgeMs: null,
    now,
    db,
    skipScoreUpdate: true,
  });

  // Evaluate local preference filtering and heuristic scores across all visible
  // items and saved bookmarks without row caps before selecting the bounded
  // enrichment window so newly auto-hidden items do not consume window slots.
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
      const staleIdList = [...staleScoredIds];
      const serializedStaleIds = JSON.stringify(staleIdList);
      const beforeStaleScores = captureEffectiveScores(db, staleIdList);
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
      recordScoreChangesFromBeforeMap(db, beforeStaleScores, {
        now,
        reason: 'background',
      });
    }
  }

  const recentCutoff = now - RECENT_RESUME_WINDOW_MS;
  const jobRetentionCutoff = now - JOB_HISTORY_RETENTION_MS;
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
               f.remove_selector,
               f.url_rewrite_rules,
               COALESCE(f.use_proxy, 0) AS use_proxy,
               f.auth_username,
               f.auth_password,
               f.cookie_header,
               f.custom_headers,
               f.poll_suspended_reason,
               am.article_id AS ai_article_id,
               am.analysis_status AS ai_analysis_status,
               am.processed_at AS ai_processed_at,
               CASE WHEN EXISTS (
                 SELECT 1 FROM jobs crawl
                 WHERE crawl.type = 'article_crawl'
                   AND CASE WHEN json_valid(crawl.payload) = 1
                            THEN json_extract(crawl.payload, '$.articleId') END = +a.id
               ) THEN 1 ELSE 0 END AS has_any_crawl_job,
               CASE WHEN EXISTS (
                 SELECT 1 FROM jobs ai
                 WHERE ai.type = 'ai_process'
                   AND ai.status IN ('queued', 'processing')
                   AND CASE WHEN json_valid(ai.payload) = 1
                            THEN json_extract(ai.payload, '$.articleId') END = +a.id
               ) THEN 1 ELSE 0 END AS has_active_ai_job,
               CASE WHEN EXISTS (
                 SELECT 1 FROM jobs ai_fail
                 WHERE ai_fail.type = 'ai_process'
                   AND ai_fail.status = 'failed'
                   AND CASE WHEN json_valid(ai_fail.payload) = 1
                            THEN json_extract(ai_fail.payload, '$.articleId') END = +a.id
                   AND COALESCE(ai_fail.completed_at, ai_fail.created_at, 0) >= ?
               ) THEN 1 ELSE 0 END AS has_recent_failed_ai_job,
               CASE WHEN ${sqlHasPermanentTruncationFailure('a', 'am')} THEN 1 ELSE 0 END AS has_permanent_truncation,
               CASE WHEN EXISTS (
                 SELECT 1 FROM jobs jev_done
                 WHERE jev_done.type = 'jev_process'
                   AND jev_done.status = 'completed'
                   AND CASE WHEN json_valid(jev_done.payload) = 1
                            THEN json_extract(jev_done.payload, '$.articleId') END = +a.id
                   AND CASE WHEN json_valid(jev_done.result) = 1
                            THEN COALESCE(json_extract(jev_done.result, '$.skipped'), 0)
                            ELSE 0 END != 1
                   AND CASE WHEN json_valid(jev_done.result) = 1
                            THEN COALESCE(json_extract(jev_done.result, '$.processed'), 1)
                            ELSE 1 END != 0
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
      jobRetentionCutoff,
      failedJevCooldownCutoff,
    ) as ResumeArticleCandidateRow[];

  const skippedAiArticleIds: string[] = [];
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
    result?: string;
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

    const isUnreadOrSaved = row.read === 0 || row.saved === 1;

    if (row.allow_enrichment === 1) {
      if (
        isUnreadOrSaved &&
        !isHidden &&
        row.fetch_full_text === 1 &&
        row.has_any_crawl_job === 0 &&
        !inspectStoredFeedSecrets(row).hasUnreadableSecret &&
        !(row.saved === 1 && hasStoredFullArticleBody(row))
      ) {
        const crawlSettings = normalizeCrawlSettings({
          cssSelector: row.css_selector,
          removeSelector: row.remove_selector,
          urlRewriteRules: row.url_rewrite_rules,
          useProxy: row.use_proxy,
          authUsername: row.auth_username,
          authPassword: row.auth_password,
          cookieHeader: row.cookie_header,
          customHeaders: row.custom_headers,
          pollSuspendedReason: row.poll_suspended_reason,
        });
        const olderThanJobRetention =
          row.fetched_at < now - JOB_HISTORY_RETENTION_MS;
        const shouldCrawl = isArticleBodyOrigin(row.body_origin)
          ? shouldCrawlArticleBody(
              row.body_origin,
              crawlSettings.cssSelector,
              crawlSettings.removeSelector,
            )
          : !olderThanJobRetention
            ? true
            : (() => {
                const contentLen = stripHtml(row.content || '').length;
                const summaryLen = stripHtml(row.summary || '').length;
                return (
                  Boolean(
                    crawlSettings.cssSelector || crawlSettings.removeSelector,
                  ) ||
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
              removeSelector: crawlSettings.removeSelector,
              urlRewriteRules: crawlSettings.urlRewriteRules,
              useProxy: crawlSettings.useProxy,
              ...(crawlSettings.authFingerprint
                ? { authFingerprint: crawlSettings.authFingerprint }
                : {}),
              ...((crawlSettings.cssSelector || crawlSettings.removeSelector) &&
              row.body_origin === 'full'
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

      const isAiEligible =
        aiConfigured &&
        isUnreadOrSaved &&
        (!isHidden || row.saved === 1) &&
        row.has_active_ai_job === 0 &&
        row.has_permanent_truncation === 0 &&
        (row.ai_article_id === null
          ? row.has_recent_failed_ai_job === 0
          : row.ai_analysis_status === 'pending' ||
            row.ai_analysis_status === 'skipped' ||
            (row.ai_analysis_status === 'ready' &&
              row.ai_processed_at === null &&
              row.has_recent_failed_ai_job === 0)) &&
        hasArticleAnalysisText(row.summary, row.content);

      if (isAiEligible) {
        if (row.ai_analysis_status === 'skipped') {
          skippedAiArticleIds.push(row.id);
        }
        if (aiJobsQueued < DEFAULT_AI_BACKFILL_BATCH_SIZE) {
          queuedJobsToInsert.push({
            id: crypto.randomUUID(),
            type: AI_PROCESS_JOB_TYPE,
            payload: JSON.stringify({
              articleId: row.id,
              feedId: row.feed_id,
            } satisfies AiProcessJobPayload),
            maxAttempts: DEFAULT_AI_PROCESS_MAX_ATTEMPTS,
            scheduledAt: now,
            createdAt: now,
          });
          aiJobsQueued += 1;
        }
      }
    } else if (
      aiConfigured &&
      isUnreadOrSaved &&
      (!isHidden || row.saved === 1) &&
      row.has_permanent_truncation === 0 &&
      row.ai_analysis_status === 'skipped' &&
      hasArticleAnalysisText(row.summary, row.content)
    ) {
      skippedAiArticleIds.push(row.id);
    }

    const effectiveJevScore = staleScoredIds.has(row.id) ? null : row.jev_score;
    const shouldQueueRefresh =
      rankingProviderSnapshot.provider !== 'local' &&
      !isHidden &&
      (staleScoredIds.has(row.id) ||
        (isUnreadOrSaved &&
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
  const followUpJobIdsToRegister: string[] = [];
  if (enqueueFetch) {
    const existingActiveFeeds = db
      .prepare(
        `
          SELECT id,
                 status,
                 CASE WHEN json_valid(payload) = 1
                      THEN json_extract(payload, '$.feedId') END AS feed_id,
                 CASE WHEN json_valid(payload) = 1
                      THEN json_extract(payload, '$.force') END AS is_forced,
                 CASE WHEN json_valid(payload) = 1
                      THEN json_extract(payload, '$.supersedeProcessing') END AS is_superseding,
                 CASE WHEN json_valid(result) = 1
                      THEN CAST(json_extract(result, '$.retryAt') AS INTEGER) END AS retry_at,
                 EXISTS (
                   SELECT 1 FROM feed_fetch_logs l
                   WHERE l.feed_id = CASE WHEN json_valid(payload) = 1
                                          THEN json_extract(payload, '$.feedId') END
                     AND l.status IN ('pending', 'fetching')
                 ) AS has_active_fetch_log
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
      is_superseding: unknown;
      retry_at: number | null;
      has_active_fetch_log: number;
    }>;

    const failedRetryRows = db
      .prepare(
        `
          SELECT CASE WHEN json_valid(payload) = 1
                      THEN json_extract(payload, '$.feedId') END AS feed_id,
                 MAX(
                   CASE WHEN json_valid(result) = 1
                        THEN CAST(json_extract(result, '$.retryAt') AS INTEGER) END
                 ) AS max_retry_at
          FROM jobs
          WHERE type = ?
            AND status = 'failed'
            AND CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.feedId') END IN (
              SELECT value FROM json_each(?)
            )
            AND COALESCE(
                  CASE WHEN json_valid(result) = 1
                       THEN json_extract(result, '$.permanent') END,
                  0
                ) != 1
            AND COALESCE(
                  CASE WHEN json_valid(result) = 1
                       THEN json_extract(result, '$.reason') END,
                  ''
                ) != 'superseded'
            AND COALESCE(
                  CASE WHEN json_valid(result) = 1
                       THEN CAST(json_extract(result, '$.retryAt') AS INTEGER) END,
                  0
                ) > ?
          GROUP BY feed_id
        `,
      )
      .all(FEED_FETCH_JOB_TYPE, serializedFeedIds, now) as Array<{
      feed_id: string | null;
      max_retry_at: number | null;
    }>;

    const failedRetryFloorByFeedId = new Map<string, number>();
    for (const row of failedRetryRows) {
      if (
        row.feed_id &&
        typeof row.max_retry_at === 'number' &&
        Number.isFinite(row.max_retry_at) &&
        row.max_retry_at > now
      ) {
        failedRetryFloorByFeedId.set(row.feed_id, Math.round(row.max_retry_at));
      }
    }

    const queuedJobByFeedId = new Map<
      string,
      { id: string; isSuperseding: boolean }
    >();
    const processingFeedIds = new Set<string>();
    const processingForcedFeedIds = new Set<string>();
    const processingRetryFloorByFeedId = new Map<string, number>();
    for (const row of existingActiveFeeds) {
      if (!row.feed_id) continue;
      if (row.status === 'queued' && !queuedJobByFeedId.has(row.feed_id)) {
        queuedJobByFeedId.set(row.feed_id, {
          id: row.id,
          isSuperseding:
            row.is_superseding === true || row.is_superseding === 1,
        });
      } else if (row.status === 'processing') {
        processingFeedIds.add(row.feed_id);
        if (
          typeof row.retry_at === 'number' &&
          Number.isFinite(row.retry_at) &&
          row.retry_at > now
        ) {
          const prev = processingRetryFloorByFeedId.get(row.feed_id) ?? 0;
          if (row.retry_at > prev) {
            processingRetryFloorByFeedId.set(
              row.feed_id,
              Math.round(row.retry_at),
            );
          }
        }
        if (
          (row.is_forced === true || row.is_forced === 1) &&
          Boolean(row.has_active_fetch_log)
        ) {
          processingForcedFeedIds.add(row.feed_id);
        }
      }
    }

    const pollableFeedIds = new Set(
      (
        db
          .prepare(
            `SELECT id FROM feeds
             WHERE id IN (SELECT value FROM json_each(?))
               AND ${excludeWebhookFeedSql(undefined, db)}`,
          )
          .all(serializedFeedIds) as Array<{ id: string }>
      ).map((row) => row.id),
    );
    const jobIdsToWake: string[] = [];
    const jobsToWakeWithRetryFloor: Array<{ id: string; retryFloor: number }> =
      [];
    for (const feedId of uniqueFeedIds) {
      if (!pollableFeedIds.has(feedId)) continue;
      const existingQueued = queuedJobByFeedId.get(feedId);
      const mergedFloor = Math.max(
        failedRetryFloorByFeedId.get(feedId) ?? 0,
        processingRetryFloorByFeedId.get(feedId) ?? 0,
      );
      const effectiveRetryFloor = mergedFloor > now ? mergedFloor : undefined;
      if (existingQueued) {
        if (
          !existingQueued.isSuperseding &&
          effectiveRetryFloor !== undefined
        ) {
          jobsToWakeWithRetryFloor.push({
            id: existingQueued.id,
            retryFloor: effectiveRetryFloor,
          });
        } else {
          jobIdsToWake.push(existingQueued.id);
        }
        if (processingFeedIds.has(feedId)) {
          followUpJobIdsToRegister.push(existingQueued.id);
        }
        fetchJobsQueued += 1;
      } else if (!processingForcedFeedIds.has(feedId)) {
        const jobId = crypto.randomUUID();
        queuedJobsToInsert.push({
          id: jobId,
          type: FEED_FETCH_JOB_TYPE,
          payload: JSON.stringify({
            feedId,
            force: true,
          } satisfies FeedFetchJobPayload),
          ...(effectiveRetryFloor !== undefined
            ? { result: JSON.stringify({ retryAt: effectiveRetryFloor }) }
            : {}),
          maxAttempts: DEFAULT_FEED_FETCH_MAX_ATTEMPTS,
          scheduledAt:
            effectiveRetryFloor !== undefined
              ? Math.max(now, effectiveRetryFloor)
              : now,
          createdAt: now,
        });
        if (processingFeedIds.has(feedId)) {
          followUpJobIdsToRegister.push(jobId);
        }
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
          SET attempts = 0,
              scheduled_at = MAX(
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

    if (jobsToWakeWithRetryFloor.length > 0) {
      const wakeWithFloorStmt = db.prepare(
        `
          UPDATE jobs
          SET attempts = 0,
              scheduled_at = MAX(
                MIN(COALESCE(scheduled_at, ?), ?),
                CASE
                  WHEN json_valid(result) = 1
                  THEN COALESCE(CAST(json_extract(result, '$.retryAt') AS INTEGER), 0)
                  ELSE 0
                END,
                ?
              ),
              error_message = '',
              payload = json_set(payload, '$.force', json('true')),
              result = json_set(
                CASE WHEN json_valid(result) = 1 THEN result ELSE '{}' END,
                '$.retryAt',
                MAX(
                  CASE
                    WHEN json_valid(result) = 1
                    THEN COALESCE(CAST(json_extract(result, '$.retryAt') AS INTEGER), 0)
                    ELSE 0
                  END,
                  ?
                )
              )
          WHERE id = ?
            AND status = 'queued'
        `,
      );
      for (const item of jobsToWakeWithRetryFloor) {
        wakeWithFloorStmt.run(
          now,
          now,
          item.retryFloor,
          item.retryFloor,
          item.id,
        );
      }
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
      .map(() => "(?, ?, 'queued', ?, ?, '', 0, ?, ?, ?)")
      .join(', ');
    const params = chunk.flatMap((job) => [
      job.id,
      job.type,
      job.payload,
      job.result ?? '{}',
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

  if (followUpJobIdsToRegister.length > 0) {
    registerPendingFeedFollowUpJobs(followUpJobIdsToRegister);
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
