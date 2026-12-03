import { getDb } from '#lib/server/db/index.ts';
import {
  buildLatestHideInteractionSubquery,
  insertInteractionsBatch,
  interactionMetadataFieldSql,
} from '#lib/server/interaction-helpers.ts';
import {
  getPreferenceFeatureKeysForArticles,
  HEURISTIC_BASE_SCORE,
  HEURISTIC_EXPLICIT_HIDE_PENALTY,
  HEURISTIC_READ_BONUS,
  HEURISTIC_SAVED_BONUS,
  HEURISTIC_THUMBS_DOWN_PENALTY,
  HEURISTIC_THUMBS_UP_BONUS,
  updateHeuristicScore,
  updateHeuristicScores,
  updatePreferenceMemoryFromInteractions,
} from '#lib/server/preferences.ts';
import type { InteractionType } from '#lib/server/interactions.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { buildLegacyAiCombinedScoreSql } from '#lib/server/scoring.ts';

const FEEDBACK_REVISION_SETTING = 'ranking_feedback_revision';
const VISIBLE_ARTICLE_LIMIT = 30;
const RECENT_UNSCORED_LIMIT = 20;
const RECENT_AFFECTED_SCAN_LIMIT = 300;
const RECENT_AFFECTED_LIMIT = 20;
const MAX_RELATED_REFRESH_TARGETS = 60;
const MAX_FEEDBACK_ARTICLES = 500;
const RECENT_ARTICLE_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
export const RANKING_REFRESH_RATE_LIMIT_MS = 10_000;

type FeedbackType = Extract<
  InteractionType,
  'thumbs_up' | 'thumbs_down' | 'boost' | 'save' | 'hide'
>;

function parseRevision(value: string | null | undefined): number {
  const revision = Number(value || 0);
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
}

export function getRankingFeedbackRevision(db = getDb()): number {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(FEEDBACK_REVISION_SETTING) as { value: string | null } | undefined;
  return parseRevision(row?.value);
}

export function getLatestRankingFeedbackTimestamp(db = getDb()): number | null {
  const row = db
    .prepare(
      `SELECT MAX(ts) AS latest_feedback_at FROM (
         SELECT CASE
           WHEN CAST(COALESCE(value, '0') AS INTEGER) > 0 THEN updated_at
           ELSE NULL
         END AS ts
         FROM app_settings
         WHERE key = ?
         UNION ALL
         SELECT MAX(last_reinforced) AS ts
         FROM user_preference_memory
         WHERE evidence_count > 0
         UNION ALL
         SELECT MAX(archived_at) AS ts
         FROM user_preference_memory_archive
         UNION ALL
         SELECT MAX(timestamp) AS ts
         FROM user_interactions
         WHERE interaction_type IN (
           'open', 'read', 'save', 'unsave', 'hide', 'unhide',
           'thumbs_up', 'unthumbs_up', 'thumbs_down', 'boost',
           'restore', 'unreject'
         )
           AND COALESCE(${interactionMetadataFieldSql('auto')}, 0) = 0
       )`,
    )
    .get(FEEDBACK_REVISION_SETTING) as
    { latest_feedback_at: number | null } | undefined;
  const ts = row?.latest_feedback_at;
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : null;
}

function advanceRankingFeedbackRevision(now: number): number {
  const db = getDb();
  const row = db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?, '1', ?)
       ON CONFLICT(key) DO UPDATE SET
         value = CAST(COALESCE(value, '0') AS INTEGER) + 1,
         updated_at = excluded.updated_at
       RETURNING value`,
    )
    .get(FEEDBACK_REVISION_SETTING, now) as
    { value: string | null } | undefined;
  return parseRevision(row?.value);
}

function normalizeIds(values: unknown, limit: number): string[] {
  if (!Array.isArray(values)) return [];
  const unique = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const id = value.trim();
    if (!id || id.length > 200) continue;
    unique.add(id);
    if (unique.size >= limit) break;
  }
  return [...unique];
}

function getExistingIds(ids: string[], enabledOnly = false): string[] {
  if (!ids.length) return [];
  const db = getDb();
  const rows = db
    .prepare(
      enabledOnly
        ? `SELECT a.id FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE f.enabled = 1 AND a.id IN (SELECT value FROM json_each(?))`
        : `SELECT id FROM articles WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids)) as Array<{ id: string }>;
  const found = new Set(rows.map((row) => row.id));
  return ids.filter((id) => found.has(id));
}

function getFeedbackTargets(
  articleIds: string[],
  visibleArticleIds: string[],
  changedFeatureKeys: string[],
  includeFeedSiblings: boolean,
  now: number,
): string[] {
  const db = getDb();
  const interactedIds = getExistingIds(articleIds);
  const visibleIds = getExistingIds(
    normalizeIds(visibleArticleIds, VISIBLE_ARTICLE_LIMIT),
    true,
  );
  const processingRows = db
    .prepare(
      `SELECT json_extract(j.payload, '$.articleId') AS article_id
       FROM jobs j
       JOIN articles a ON a.id = json_extract(j.payload, '$.articleId')
       JOIN feeds f ON f.id = a.feed_id
       WHERE j.type = 'jev_process' AND j.status = 'processing'
         AND j.started_at IS NOT NULL
         AND json_valid(j.payload) = 1
         AND json_type(j.payload, '$.articleId') = 'text'
         AND f.enabled = 1
       ORDER BY j.started_at ASC LIMIT 4`,
    )
    .all() as Array<{ article_id: string }>;
  const processingIds = processingRows.map((row) => row.article_id);

  const recentCutoff = now - RECENT_ARTICLE_WINDOW_MS;
  const unscoredRows = db
    .prepare(
      `SELECT a.id FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
         AND a.jev_score IS NULL
         AND COALESCE(a.hidden, 0) = 0
         AND COALESCE(a.rejected, 0) = 0
         AND COALESCE(a.thumbs_down, 0) = 0
         AND a.fetched_at >= ?
       ORDER BY a.fetched_at DESC, a.id DESC
       LIMIT ?`,
    )
    .all(recentCutoff, RECENT_UNSCORED_LIMIT) as Array<{ id: string }>;

  const affectedRows = db
    .prepare(
      `SELECT a.id, a.feed_id FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
         AND a.jev_score IS NOT NULL
         AND COALESCE(a.hidden, 0) = 0
         AND COALESCE(a.rejected, 0) = 0
         AND COALESCE(a.thumbs_down, 0) = 0
         AND a.fetched_at >= ?
       ORDER BY a.fetched_at DESC, a.id DESC
       LIMIT ?`,
    )
    .all(recentCutoff, RECENT_AFFECTED_SCAN_LIMIT) as Array<{
    id: string;
    feed_id: string;
  }>;
  const featureKeys = new Set(changedFeatureKeys);
  const articleFeatures = featureKeys.size
    ? getPreferenceFeatureKeysForArticles(affectedRows.map((row) => row.id))
    : new Map<string, Set<string>>();
  const feedIds =
    includeFeedSiblings && interactedIds.length
      ? new Set(
          (
            db
              .prepare(
                `SELECT DISTINCT feed_id FROM articles
                 WHERE id IN (SELECT value FROM json_each(?))`,
              )
              .all(JSON.stringify(interactedIds)) as Array<{ feed_id: string }>
          ).map((row) => row.feed_id),
        )
      : new Set<string>();
  const affectedIds = affectedRows
    .filter(
      (row) =>
        feedIds.has(row.feed_id) ||
        [...(articleFeatures.get(row.id) || [])].some((key) =>
          featureKeys.has(key),
        ),
    )
    .slice(0, RECENT_AFFECTED_LIMIT)
    .map((row) => row.id);

  const interactedSet = new Set(interactedIds);
  const relatedIds = [
    ...visibleIds,
    ...processingIds,
    ...unscoredRows.map((row) => row.id),
    ...affectedIds,
  ];
  const additionalIds = [...new Set(relatedIds)]
    .filter((id) => !interactedSet.has(id))
    .slice(0, MAX_RELATED_REFRESH_TARGETS);
  // State actions may contain a bounded bulk of explicitly changed articles.
  // Keep all of those fresh while independently capping the wider cohort.
  return [...interactedIds, ...additionalIds];
}

/** Persist one article's pending refresh; callers can safely repeat this. */
export function markArticleForRankingRefresh(
  articleId: string,
  requestedRevision = getRankingFeedbackRevision(),
  now = Date.now(),
): void {
  const db = getDb();
  const article = db
    .prepare(
      `SELECT a.ranking_refreshed_at
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ? AND f.enabled = 1`,
    )
    .get(articleId) as { ranking_refreshed_at: number | null } | undefined;
  if (!article) return;

  const lastRefresh = Number(article.ranking_refreshed_at || 0);
  const notBefore = Math.max(now, lastRefresh + RANKING_REFRESH_RATE_LIMIT_MS);
  db.prepare(
    `INSERT INTO ranking_refresh_queue
       (article_id, requested_revision, heuristic_revision, not_before, created_at)
     VALUES (?, ?, NULL, ?, ?)
     ON CONFLICT(article_id) DO UPDATE SET
       requested_revision = MAX(ranking_refresh_queue.requested_revision, excluded.requested_revision),
       not_before = MAX(ranking_refresh_queue.not_before, excluded.not_before)`,
  ).run(articleId, requestedRevision, notBefore, now);
}

export type RankingCohortResult = {
  revision: number;
  refreshedArticleIds: string[];
  enabledArticleIds: string[];
};

function runInImmediateTransaction<T>(fn: () => T): T {
  const db = getDb();
  return db.inTransaction ? fn() : db.transaction(fn).immediate();
}

function emptyRankingCohortResult(): RankingCohortResult {
  return {
    revision: getRankingFeedbackRevision(),
    refreshedArticleIds: [],
    enabledArticleIds: [],
  };
}

function normalizeExistingFeedbackArticleIds(rawIds: string[]): string[] {
  return getExistingIds(normalizeIds(rawIds, MAX_FEEDBACK_ARTICLES));
}

function resetTargetJevAndRefreshHeuristic(
  existingIds: string[],
  enabledIds: string[],
  revision: number,
  now: number,
): void {
  const db = getDb();
  if (enabledIds.length > 0) {
    const enabledJson = JSON.stringify(enabledIds);
    db.prepare(
      `INSERT INTO ranking_refresh_queue
         (article_id, requested_revision, heuristic_revision, not_before, created_at)
       SELECT id, ?, NULL, MAX(?, COALESCE(ranking_refreshed_at, 0) + ?), ?
       FROM articles WHERE id IN (SELECT value FROM json_each(?))
       ON CONFLICT(article_id) DO UPDATE SET
         requested_revision = MAX(ranking_refresh_queue.requested_revision, excluded.requested_revision),
         not_before = MAX(ranking_refresh_queue.not_before, excluded.not_before)`,
    ).run(revision, now, RANKING_REFRESH_RATE_LIMIT_MS, now, enabledJson);
    db.prepare(
      `UPDATE articles
       SET jev_score = NULL, jev_processed_at = NULL, jev_error = '', combined_score = NULL
       WHERE id IN (SELECT value FROM json_each(?))`,
    ).run(enabledJson);
  }
  updateHeuristicScores(existingIds, { now });
  if (enabledIds.length > 0) {
    db.prepare(
      `UPDATE ranking_refresh_queue
       SET heuristic_revision = ?
       WHERE requested_revision = ? AND article_id IN (SELECT value FROM json_each(?))`,
    ).run(revision, revision, JSON.stringify(enabledIds));
  }
}

/**
 * Batch-refresh reader-profile ranking state across mutated articles in a
 * single revision bump and batched queue/score pass.
 */
export function refreshRankingAfterProfileMutations(
  articleIds: string[],
  options: { wakePoller?: boolean; now?: number } = {},
): RankingCohortResult {
  const normalized = normalizeIds(
    articleIds,
    Math.max(
      MAX_FEEDBACK_ARTICLES,
      Array.isArray(articleIds) ? articleIds.length : 0,
    ),
  );
  if (!normalized.length) return emptyRankingCohortResult();

  const db = getDb();
  const rows = db
    .prepare(
      `SELECT a.id, COALESCE(f.enabled, 0) AS enabled
       FROM articles a
       LEFT JOIN feeds f ON f.id = a.feed_id
       WHERE a.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(normalized)) as Array<{ id: string; enabled: number }>;
  const enabledById = new Map(
    rows.map((row) => [row.id, Boolean(row.enabled)]),
  );
  const existingIds = normalized.filter((id) => enabledById.has(id));
  if (!existingIds.length) return emptyRankingCohortResult();

  const enabledIds = existingIds.filter((id) => enabledById.get(id) === true);
  const now = options.now ?? Date.now();
  const revision = runInImmediateTransaction(() => {
    const nextRevision = advanceRankingFeedbackRevision(now);
    resetTargetJevAndRefreshHeuristic(
      existingIds,
      enabledIds,
      nextRevision,
      now,
    );
    return nextRevision;
  });

  if (enabledIds.length > 0 && options.wakePoller !== false) {
    wakePoller();
  }

  return {
    revision,
    refreshedArticleIds: existingIds,
    enabledArticleIds: enabledIds,
  };
}

/** Keep Jev's reader-profile snapshot guard honest for other profile inputs. */
export function refreshRankingAfterProfileMutation(articleId: string): void {
  refreshRankingAfterProfileMutations([articleId]);
}

function refreshCohortTargets(input: {
  articleIds: string[];
  changedFeatureKeys: string[];
  visibleArticleIds?: unknown;
  includeFeedSiblings: boolean;
  revision: number;
  now: number;
  wakePoller?: boolean;
}): RankingCohortResult {
  const targetIds = getFeedbackTargets(
    input.articleIds,
    normalizeIds(input.visibleArticleIds, VISIBLE_ARTICLE_LIMIT),
    input.changedFeatureKeys,
    input.includeFeedSiblings,
    input.now,
  );
  const enabledTargetIds = getExistingIds(targetIds, true);
  runInImmediateTransaction(() => {
    resetTargetJevAndRefreshHeuristic(
      targetIds,
      enabledTargetIds,
      input.revision,
      input.now,
    );
  });
  if (enabledTargetIds.length && input.wakePoller !== false) wakePoller();
  return {
    revision: input.revision,
    refreshedArticleIds: targetIds,
    enabledArticleIds: enabledTargetIds,
  };
}

type CohortRefreshOptions = {
  articleIds: string[];
  visibleArticleIds?: unknown;
  includeFeedSiblings?: boolean;
  wakePoller?: boolean;
  now?: number;
};

function withPreparedCohortInput(
  input: CohortRefreshOptions,
  fn: (ctx: { now: number; articleIds: string[] }) => RankingCohortResult,
): RankingCohortResult {
  const articleIds = normalizeExistingFeedbackArticleIds(input.articleIds);
  if (!articleIds.length) return emptyRankingCohortResult();
  return fn({ now: input.now ?? Date.now(), articleIds });
}

function refreshHeuristicOnlyResult(
  articleIds: string[],
  now: number,
  revision = getRankingFeedbackRevision(),
): RankingCohortResult {
  updateHeuristicScores(articleIds, { now });
  return {
    revision,
    refreshedArticleIds: articleIds,
    enabledArticleIds: [],
  };
}

/**
 * Learn explicit feedback and refresh a bounded ranking cohort. The only
 * expensive Jev work is durably queued for the background worker.
 */
export function refreshRankingAfterFeedback(
  input: CohortRefreshOptions & {
    type: FeedbackType;
    interactionAlreadyRecorded?: boolean;
    operationId?: string;
    idempotencyKey?: string;
    queuedAt?: number;
    extraFeatureKeys?: string[];
  },
): RankingCohortResult {
  return withPreparedCohortInput(input, ({ now, articleIds }) => {
    const learnedFeatures = new Set<string>(input.extraFeatureKeys || []);
    const revision = runInImmediateTransaction(() => {
      const { changedFeatureKeys, deltasByItem } =
        updatePreferenceMemoryFromInteractions(
          articleIds.map((articleId) => ({ articleId, type: input.type })),
          { now },
        );
      for (const featureKey of changedFeatureKeys) {
        learnedFeatures.add(featureKey);
      }
      if (!input.interactionAlreadyRecorded) {
        insertInteractionsBatch(
          articleIds.map((articleId, idx) => ({
            articleId,
            interactionType: input.type,
            timestamp: now,
            metadata: JSON.stringify({
              ...(input.operationId ? { operation_id: input.operationId } : {}),
              ...(input.idempotencyKey
                ? { idempotency_key: input.idempotencyKey }
                : {}),
              ...(input.queuedAt !== undefined
                ? { queued_at: input.queuedAt }
                : {}),
              preference_deltas: deltasByItem[idx] || [],
            }),
          })),
        );
      }
      return learnedFeatures.size
        ? advanceRankingFeedbackRevision(now)
        : getRankingFeedbackRevision();
    });

    if (!learnedFeatures.size) {
      return refreshHeuristicOnlyResult(articleIds, now, revision);
    }

    return refreshCohortTargets({
      articleIds,
      changedFeatureKeys: [...learnedFeatures],
      visibleArticleIds: input.visibleArticleIds,
      includeFeedSiblings:
        input.type === 'thumbs_down' ||
        input.type === 'hide' ||
        Boolean(input.includeFeedSiblings),
      revision,
      now,
      wakePoller: input.wakePoller,
    });
  });
}

/** Refresh a bounded ranking cohort after preference deltas are reversed. */
export function refreshRankingAfterReversal(
  input: CohortRefreshOptions & {
    changedFeatureKeys: string[];
  },
): RankingCohortResult {
  return withPreparedCohortInput(input, ({ now, articleIds }) => {
    const featureKeys = [...new Set(input.changedFeatureKeys)].filter(Boolean);
    if (!featureKeys.length && !input.includeFeedSiblings) {
      return refreshHeuristicOnlyResult(articleIds, now);
    }

    const revision = runInImmediateTransaction(() =>
      advanceRankingFeedbackRevision(now),
    );
    return refreshCohortTargets({
      articleIds,
      changedFeatureKeys: featureKeys,
      visibleArticleIds: input.visibleArticleIds,
      includeFeedSiblings: Boolean(input.includeFeedSiblings),
      revision,
      now,
      wakePoller: input.wakePoller,
    });
  });
}

/** Drain a small batch of durable refresh requests before ordinary backfill. */
export async function flushRankingRefreshQueue(
  now = Date.now(),
  limit = 8,
): Promise<number> {
  const db = getDb();
  const { isRankingProviderConfigured } = await import('#lib/server/ai/jev.ts');
  const { isAiProcessingConfigured } =
    await import('#lib/server/ai/runtime.ts');
  const { AI_PROCESS_JOB_TYPE, getProviderCooldown } =
    await import('#lib/server/feed/job-queue.ts');
  const rankingProviderConfigured = isRankingProviderConfigured();
  const aiCanRunNow =
    isAiProcessingConfigured() &&
    getProviderCooldown(AI_PROCESS_JOB_TYPE, db) <= now;
  // Normally the foreign key removes these with their articles. Clean up
  // leftovers from databases where foreign-key enforcement was disabled so
  // they cannot keep the poller waking on work that can never be processed.
  db.prepare(
    `DELETE FROM ranking_refresh_queue
     WHERE NOT EXISTS (
       SELECT 1 FROM articles a WHERE a.id = ranking_refresh_queue.article_id
     )`,
  ).run();
  const rows = db
    .prepare(
      `SELECT q.article_id, q.requested_revision, q.heuristic_revision,
              q.not_before, a.feed_id
       FROM ranking_refresh_queue q
       JOIN articles a ON a.id = q.article_id
       JOIN feeds f ON f.id = a.feed_id
       WHERE (? = 0 OR f.enabled = 0 OR q.not_before <= ?)
         AND (
           f.enabled = 0
           OR NOT EXISTS (
             SELECT 1 FROM jobs crawl
             WHERE crawl.type = 'article_crawl'
               AND crawl.status IN ('queued', 'processing')
               AND CASE WHEN json_valid(crawl.payload) = 1
                        THEN json_extract(crawl.payload, '$.articleId') END = q.article_id
           )
         )
         AND (
           ? = 0
           OR f.enabled = 0
           OR NOT EXISTS (
             SELECT 1 FROM jobs ai
             WHERE ai.type = 'ai_process'
               AND (
                 ai.status = 'processing'
                 OR (
                   ai.status = 'queued'
                   AND ai.attempts < ai.max_attempts
                   AND (ai.scheduled_at IS NULL OR ai.scheduled_at <= ?)
                 )
               )
               AND CASE WHEN json_valid(ai.payload) = 1
                        THEN json_extract(ai.payload, '$.articleId') END = q.article_id
           )
         )
       ORDER BY q.created_at ASC, q.article_id ASC
       LIMIT ?`,
    )
    .all(
      rankingProviderConfigured ? 1 : 0,
      now,
      aiCanRunNow ? 1 : 0,
      now,
      Math.max(1, Math.floor(limit)),
    ) as Array<{
    article_id: string;
    requested_revision: number;
    heuristic_revision: number | null;
    not_before: number;
    feed_id: string;
  }>;
  if (!rows.length) return 0;

  const { enqueueJevProcess } = await import('#lib/server/feed/job-queue.ts');

  let queued = 0;
  for (const row of rows) {
    const revision = Number(row.requested_revision || 0);
    const activeArticle = db
      .prepare(
        `SELECT 1 FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE a.id = ?
           AND f.enabled = 1
           AND COALESCE(a.hidden, 0) = 0
           AND COALESCE(a.rejected, 0) = 0
           AND COALESCE(a.thumbs_down, 0) = 0`,
      )
      .get(row.article_id);
    if (!activeArticle) {
      db.prepare(
        'DELETE FROM ranking_refresh_queue WHERE article_id = ? AND requested_revision = ?',
      ).run(row.article_id, revision);
      continue;
    }

    if (
      row.heuristic_revision === null ||
      Number(row.heuristic_revision) !== revision
    ) {
      const transaction = db.transaction(() => {
        const current = db
          .prepare(
            'SELECT requested_revision FROM ranking_refresh_queue WHERE article_id = ?',
          )
          .get(row.article_id) as { requested_revision: number } | undefined;
        if (!current || Number(current.requested_revision) !== revision)
          return false;
        db.prepare(
          `UPDATE articles
           SET jev_score = NULL, jev_processed_at = NULL, jev_error = ''
           WHERE id = ?`,
        ).run(row.article_id);
        updateHeuristicScore(row.article_id);
        db.prepare(
          'UPDATE ranking_refresh_queue SET heuristic_revision = ? WHERE article_id = ? AND requested_revision = ?',
        ).run(revision, row.article_id, revision);
        return true;
      });
      transaction.immediate();
    }

    const current = db
      .prepare(
        'SELECT requested_revision, heuristic_revision FROM ranking_refresh_queue WHERE article_id = ?',
      )
      .get(row.article_id) as
      | { requested_revision: number; heuristic_revision: number | null }
      | undefined;
    if (
      !current ||
      Number(current.requested_revision) !== revision ||
      current.heuristic_revision === null ||
      Number(current.heuristic_revision) !== revision
    ) {
      continue;
    }
    if (!rankingProviderConfigured) {
      db.prepare(
        'DELETE FROM ranking_refresh_queue WHERE article_id = ? AND requested_revision = ? AND heuristic_revision = ?',
      ).run(row.article_id, revision, revision);
      continue;
    }

    const job = enqueueJevProcess(row.article_id, {
      feedId: row.feed_id,
      now,
      feedback: true,
    });
    if (!job) continue;

    const deleted = db
      .prepare(
        'DELETE FROM ranking_refresh_queue WHERE article_id = ? AND requested_revision = ? AND heuristic_revision = ?',
      )
      .run(row.article_id, revision, revision);
    if (deleted.changes === 1) queued += 1;
  }
  return queued;
}

/** Invalidate every cached score after the reader-wide preference profile changes. */
export function refreshRankingAfterGlobalProfileMutation(): {
  revision: number;
  articleCount: number;
} {
  const db = getDb();
  const now = Date.now();
  const activeCutoff = now - RECENT_ARTICLE_WINDOW_MS;
  const result = db
    .transaction(() => {
      const revision = advanceRankingFeedbackRevision(now);

      // Clear personalized snapshots everywhere, then leave archives on a
      // single-statement, non-personalized local fallback. Only the bounded
      // recent visible cohort gets per-article heuristic work and Jev jobs.
      db.prepare(
        `UPDATE articles
         SET jev_score = NULL, jev_processed_at = NULL, jev_error = ''`,
      ).run();
      const explicitHideSubquery = buildLatestHideInteractionSubquery({
        articleIdExpr: 'a.id',
        actions: ['hide', 'unhide', 'restore'],
        manualHideFilter: 'auto_is_null',
      });
      db.prepare(
        `UPDATE articles AS a
         SET heuristic_score = MAX(0, MIN(100,
           ${HEURISTIC_BASE_SCORE} +
           (a.read * ${HEURISTIC_READ_BONUS}) +
           (a.saved * ${HEURISTIC_SAVED_BONUS}) +
           (a.thumbs_up * ${HEURISTIC_THUMBS_UP_BONUS}) -
           (a.thumbs_down * ${HEURISTIC_THUMBS_DOWN_PENALTY}) -
           CASE WHEN (${explicitHideSubquery}) = 'hide'
             THEN ${HEURISTIC_EXPLICIT_HIDE_PENALTY}
             ELSE 0
           END
         ))`,
      ).run();
      db.prepare(
        `UPDATE articles AS a
         SET combined_score = CASE
           WHEN EXISTS (
             SELECT 1 FROM article_ai_metadata am
             WHERE am.article_id = a.id AND am.analysis_status = 'ready'
           ) THEN ${buildLegacyAiCombinedScoreSql(
             'a.heuristic_score',
             '(SELECT ai_relevance_score FROM article_ai_metadata WHERE article_id = a.id)',
             '(SELECT quality_score FROM article_ai_metadata WHERE article_id = a.id)',
             '(SELECT novelty_score FROM article_ai_metadata WHERE article_id = a.id)',
           )}
           ELSE NULL
         END`,
      ).run();
      db.prepare('DELETE FROM ranking_refresh_queue').run();
      db.prepare(
        "DELETE FROM jobs WHERE type = 'jev_process' AND status != 'processing'",
      ).run();

      const articles = db
        .prepare(
          `SELECT a.id FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.fetched_at >= ? AND f.enabled = 1 AND a.hidden = 0 AND a.thumbs_down = 0 AND a.rejected = 0
           ORDER BY a.fetched_at DESC, a.id DESC
           LIMIT ?`,
        )
        .all(activeCutoff, RECENT_AFFECTED_SCAN_LIMIT) as Array<{ id: string }>;

      const recentSet = new Set(articles.map((row) => row.id));
      const savedArticles = db
        .prepare(
          `SELECT id FROM articles
           WHERE saved = 1 AND hidden = 0 AND thumbs_down = 0 AND rejected = 0`,
        )
        .all() as Array<{ id: string }>;
      for (const { id } of savedArticles) {
        if (!recentSet.has(id)) {
          updateHeuristicScore(id);
        }
      }

      for (const { id } of articles) {
        updateHeuristicScore(id);
        markArticleForRankingRefresh(id, revision, now);
        db.prepare(
          `UPDATE ranking_refresh_queue
           SET heuristic_revision = ?
           WHERE article_id = ? AND requested_revision = ?`,
        ).run(revision, id, revision);
      }

      return { revision, articleCount: articles.length };
    })
    .immediate();
  if (result.articleCount > 0) wakePoller();
  return result;
}
