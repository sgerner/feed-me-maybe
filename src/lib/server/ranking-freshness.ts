import crypto from 'node:crypto';
import { getDb } from '#lib/server/db/index.ts';
import {
  forEachChunk,
  HIDE_DECISION_ACTIONS,
  insertInteractionsBatch,
  interactionActiveSql,
  interactionMetadataFieldSql,
  interactionNotTrainingResetSql,
  parseInteractionMetadata,
} from '#lib/server/interaction-helpers.ts';
import {
  applyPreferenceModelToArticles,
  calculateHeuristicScoresForArticles,
  getPreferenceFeatureKeysForArticles,
  HEURISTIC_BASE_SCORE,
  HEURISTIC_EXPLICIT_HIDE_PENALTY,
  HEURISTIC_READ_BONUS,
  HEURISTIC_SAVED_BONUS,
  HEURISTIC_THUMBS_DOWN_PENALTY,
  HEURISTIC_THUMBS_UP_BONUS,
  reconcileAutoHiddenArticlesWithDetails,
  updateHeuristicScore,
  updateHeuristicScores,
  updatePreferenceMemoryFromInteractions,
} from '#lib/server/preferences.ts';
import type { InteractionType } from '#lib/server/interactions.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  AI_NOVELTY_SCORE_WEIGHT,
  AI_QUALITY_SCORE_WEIGHT,
  AI_RELEVANCE_SCORE_WEIGHT,
  LEGACY_AI_COMPOSITE_WEIGHT,
  LEGACY_HEURISTIC_SCORE_WEIGHT,
} from '#lib/server/scoring.ts';

const FEEDBACK_REVISION_SETTING = 'ranking_feedback_revision';
const VISIBLE_ARTICLE_LIMIT = 30;
const RECENT_UNSCORED_LIMIT = 20;
const RECENT_AFFECTED_SCAN_LIMIT = 300;
const RECENT_AFFECTED_LIMIT = 20;
const MAX_RELATED_REFRESH_TARGETS = 60;
const MAX_FEEDBACK_ARTICLES = 500;
const RECENT_ARTICLE_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
export const RANKING_REFRESH_RATE_LIMIT_MS = 10_000;

export type FeedbackType = Extract<
  InteractionType,
  'thumbs_up' | 'thumbs_down' | 'boost' | 'save' | 'hide' | 'read' | 'open'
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
         SELECT MAX(
           MAX(
             timestamp,
             COALESCE(CAST(${interactionMetadataFieldSql('undone_at')} AS INTEGER), 0)
           )
         ) AS ts
         FROM user_interactions
         WHERE interaction_type IN (
           'open', 'read', 'unread', 'save', 'unsave', 'hide', 'unhide',
           'thumbs_up', 'unthumbs_up', 'thumbs_down', 'boost',
           'restore', 'unreject'
         )
           AND COALESCE(${interactionMetadataFieldSql('auto')}, 0) = 0
           AND ${interactionNotTrainingResetSql()}
         UNION ALL
         SELECT MAX(undone_at) AS ts
         FROM article_state_history
         WHERE undone_at IS NOT NULL
       )`,
    )
    .get(FEEDBACK_REVISION_SETTING) as
    { latest_feedback_at: number | null } | undefined;
  const ts = row?.latest_feedback_at;
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : null;
}

export function advanceRankingFeedbackRevision(now = Date.now()): number {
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
  visibleArticleIds: unknown,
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
  const unscoredRows = includeFeedSiblings
    ? (db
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
        .all(recentCutoff, RECENT_UNSCORED_LIMIT) as Array<{ id: string }>)
    : [];

  const affectedRows = db
    .prepare(
      `SELECT a.id, a.feed_id FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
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

  const featureMatchedIds: string[] = [];
  const feedSiblingIds: string[] = [];
  for (const row of affectedRows) {
    const matchesFeature = [...(articleFeatures.get(row.id) || [])].some(
      (key) => featureKeys.has(key),
    );
    if (matchesFeature) {
      featureMatchedIds.push(row.id);
    } else if (feedIds.has(row.feed_id)) {
      feedSiblingIds.push(row.id);
    }
  }
  const affectedIds = [...featureMatchedIds, ...feedSiblingIds].slice(
    0,
    RECENT_AFFECTED_LIMIT,
  );

  const interactedSet = new Set(interactedIds);
  const relatedIds = [
    ...visibleIds,
    ...processingIds,
    ...affectedIds,
    ...unscoredRows.map((row) => row.id),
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

function resetTargetJevAndRefreshHeuristic(
  articleId: string,
  revision: number,
): void {
  const db = getDb();
  // An old Jev score is personalized with an earlier reader profile. Remove
  // it before recomputing the local score so list reads stop using it now.
  db.prepare(
    `UPDATE articles
     SET jev_score = NULL, jev_processed_at = NULL, jev_error = ''
     WHERE id = ?`,
  ).run(articleId);
  updateHeuristicScore(articleId);
  db.prepare(
    'UPDATE ranking_refresh_queue SET heuristic_revision = ? WHERE article_id = ? AND requested_revision = ?',
  ).run(revision, articleId, revision);
}

function queueAndRefreshTargetScores(
  targetIds: string[],
  enabledIds: string[],
  revision: number,
  now: number,
  options: {
    evaluateAutoHideIds?: ReadonlySet<string>;
  } = {},
): { newlyAutoHiddenIds: string[]; activeEnabledIds: string[] } {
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

  const evalSet = options.evaluateAutoHideIds;
  let autoHiddenSet = new Set<string>();
  if (evalSet && evalSet.size > 0) {
    const scoreOnlyIds: string[] = [];
    const modelEvalIds: string[] = [];
    for (const id of targetIds) {
      if (evalSet.has(id)) modelEvalIds.push(id);
      else scoreOnlyIds.push(id);
    }
    if (scoreOnlyIds.length > 0) {
      updateHeuristicScores(scoreOnlyIds);
    }
    if (modelEvalIds.length > 0) {
      autoHiddenSet = applyPreferenceModelToArticles(modelEvalIds);
    }
  } else {
    updateHeuristicScores(targetIds);
  }

  const newlyAutoHiddenIds = [...autoHiddenSet];
  const activeEnabledIds = autoHiddenSet.size
    ? enabledIds.filter((id) => !autoHiddenSet.has(id))
    : enabledIds;

  if (activeEnabledIds.length > 0) {
    db.prepare(
      `UPDATE ranking_refresh_queue
       SET heuristic_revision = ?
       WHERE requested_revision = ? AND article_id IN (SELECT value FROM json_each(?))`,
    ).run(revision, revision, JSON.stringify(activeEnabledIds));
  }
  return { newlyAutoHiddenIds, activeEnabledIds };
}

export type RankingCohortResult = {
  revision: number;
  refreshedArticleIds: string[];
  enabledArticleIds: string[];
};

/**
 * Batch-refresh reader-profile ranking state across mutated articles in a
 * single revision bump and batched queue/score pass.
 */
export function refreshRankingAfterProfileMutations(
  articleIds: string[],
  options: { wakePoller?: boolean } = {},
): RankingCohortResult {
  const normalized = normalizeIds(
    articleIds,
    Math.max(
      MAX_FEEDBACK_ARTICLES,
      Array.isArray(articleIds) ? articleIds.length : 0,
    ),
  );
  if (!normalized.length) {
    return {
      revision: getRankingFeedbackRevision(),
      refreshedArticleIds: [],
      enabledArticleIds: [],
    };
  }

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
  if (!existingIds.length) {
    return {
      revision: getRankingFeedbackRevision(),
      refreshedArticleIds: [],
      enabledArticleIds: [],
    };
  }

  const enabledIds = existingIds.filter((id) => enabledById.get(id) === true);
  const now = Date.now();
  const runRefresh = () => {
    const revision = advanceRankingFeedbackRevision(now);
    const { activeEnabledIds } = queueAndRefreshTargetScores(
      existingIds,
      enabledIds,
      revision,
      now,
    );
    return { revision, activeEnabledIds };
  };

  const { revision, activeEnabledIds } = db.inTransaction
    ? runRefresh()
    : db.transaction(runRefresh).immediate();

  if (activeEnabledIds.length > 0 && options.wakePoller !== false) {
    wakePoller();
  }

  return {
    revision,
    refreshedArticleIds: existingIds,
    enabledArticleIds: activeEnabledIds,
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
  preserveHiddenArticleIds?: Iterable<string>;
  allowAutoHideReconcileUnhide?: boolean;
  allowAutoHideTargets?: boolean;
  revision: number;
  now: number;
  wakePoller?: boolean;
}): { targetIds: string[]; enabledTargetIds: string[] } {
  const db = getDb();
  const runTargets = () => {
    const reconciled = reconcileAutoHiddenArticlesWithDetails({
      featureKeys: input.changedFeatureKeys,
      excludeArticleIds: input.preserveHiddenArticleIds,
      allowUnhide: input.allowAutoHideReconcileUnhide ?? true,
    });
    const baseTargets = getFeedbackTargets(
      input.articleIds,
      input.visibleArticleIds,
      input.changedFeatureKeys,
      input.includeFeedSiblings,
      input.now,
    );
    const targetIds = [
      ...new Set([...baseTargets, ...reconciled.unhiddenArticleIds]),
    ];
    const skipAutoHideSet = new Set([
      ...input.articleIds,
      ...reconciled.unhiddenArticleIds,
    ]);
    const evaluateAutoHideIds =
      input.allowAutoHideTargets === false
        ? new Set<string>()
        : new Set(targetIds.filter((id) => !skipAutoHideSet.has(id)));
    const enabledIds = getExistingIds(targetIds, true);
    const { activeEnabledIds } = queueAndRefreshTargetScores(
      targetIds,
      enabledIds,
      input.revision,
      input.now,
      { evaluateAutoHideIds },
    );
    return { targetIds, enabledTargetIds: activeEnabledIds };
  };

  const { targetIds, enabledTargetIds } = db.inTransaction
    ? runTargets()
    : db.transaction(runTargets).immediate();
  if (enabledTargetIds.length && input.wakePoller !== false) wakePoller();
  return { targetIds, enabledTargetIds };
}

function runRankingCohortWorkflow(
  options: {
    articleIds: string[];
    visibleArticleIds?: unknown;
    wakePoller?: boolean;
  },
  prepare: (
    articleIds: string[],
    now: number,
  ) => {
    shouldRefreshCohort: boolean;
    changedFeatureKeys: string[];
    includeFeedSiblings: boolean;
    preserveHiddenArticleIds?: Iterable<string>;
    allowAutoHideReconcileUnhide?: boolean;
    allowAutoHideTargets?: boolean;
    revision?: number;
  },
): RankingCohortResult {
  const db = getDb();
  const now = Date.now();
  const articleIds = getExistingIds(
    normalizeIds(options.articleIds, MAX_FEEDBACK_ARTICLES),
  );
  if (!articleIds.length) {
    return {
      revision: getRankingFeedbackRevision(),
      refreshedArticleIds: [],
      enabledArticleIds: [],
    };
  }

  const prepared = prepare(articleIds, now);
  if (!prepared.shouldRefreshCohort) {
    updateHeuristicScores(articleIds);
    return {
      revision: prepared.revision ?? getRankingFeedbackRevision(),
      refreshedArticleIds: articleIds,
      enabledArticleIds: [],
    };
  }

  const revision =
    prepared.revision ??
    (db.inTransaction
      ? advanceRankingFeedbackRevision(now)
      : db.transaction(() => advanceRankingFeedbackRevision(now)).immediate());
  const { targetIds, enabledTargetIds } = refreshCohortTargets({
    articleIds,
    changedFeatureKeys: prepared.changedFeatureKeys,
    visibleArticleIds: options.visibleArticleIds,
    includeFeedSiblings: prepared.includeFeedSiblings,
    preserveHiddenArticleIds: prepared.preserveHiddenArticleIds,
    allowAutoHideReconcileUnhide: prepared.allowAutoHideReconcileUnhide,
    allowAutoHideTargets: prepared.allowAutoHideTargets,
    revision,
    now,
    wakePoller: options.wakePoller,
  });
  return {
    revision,
    refreshedArticleIds: targetIds,
    enabledArticleIds: enabledTargetIds,
  };
}

/**
 * Learn feedback and refresh a bounded ranking cohort. The only expensive Jev
 * work is durably queued for the background worker.
 */
export function refreshRankingAfterFeedback(input: {
  articleIds: string[];
  type: FeedbackType;
  visibleArticleIds?: unknown;
  interactionAlreadyRecorded?: boolean;
  existingInteractionIds?: string[];
  operationId?: string;
  idempotencyKey?: string;
  queuedAt?: number;
  extraFeatureKeys?: string[];
  includeFeedSiblings?: boolean;
  allowAutoHideReconcileUnhide?: boolean;
  wakePoller?: boolean;
}): RankingCohortResult {
  return runRankingCohortWorkflow(input, (articleIds, now) => {
    const db = getDb();
    const learnedFeatures = new Set<string>(input.extraFeatureKeys || []);
    const runMemoryUpdate = () => {
      const { changedFeatureKeys, deltasByItem } =
        updatePreferenceMemoryFromInteractions(
          articleIds.map((articleId) => ({ articleId, type: input.type })),
        );
      for (const featureKey of changedFeatureKeys) {
        learnedFeatures.add(featureKey);
      }
      if (input.existingInteractionIds?.length) {
        const updateMeta = db.prepare(
          'UPDATE user_interactions SET metadata = ? WHERE id = ?',
        );
        const selectMeta = db.prepare(
          'SELECT metadata FROM user_interactions WHERE id = ?',
        );
        input.existingInteractionIds.forEach((interactionId, idx) => {
          if (!interactionId) return;
          const row = selectMeta.get(interactionId) as
            { metadata: string | null } | undefined;
          const existingMeta = parseInteractionMetadata(row?.metadata ?? null);
          existingMeta.preference_deltas = deltasByItem[idx] || [];
          updateMeta.run(JSON.stringify(existingMeta), interactionId);
        });
      } else if (!input.interactionAlreadyRecorded) {
        insertInteractionsBatch(
          articleIds.map((articleId, idx) => ({
            id: crypto.randomUUID(),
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
      return advanceRankingFeedbackRevision(now);
    };
    const revision = db.inTransaction
      ? runMemoryUpdate()
      : db.transaction(runMemoryUpdate).immediate();

    return {
      shouldRefreshCohort: true,
      changedFeatureKeys: [...learnedFeatures],
      includeFeedSiblings:
        input.includeFeedSiblings ??
        (input.type !== 'read' && input.type !== 'open'),
      allowAutoHideReconcileUnhide: input.allowAutoHideReconcileUnhide ?? false,
      allowAutoHideTargets:
        input.type === 'thumbs_down' || input.type === 'hide',
      revision,
    };
  });
}

/** Refresh a bounded ranking cohort after preference deltas or state actions are reversed. */
export function refreshRankingAfterReversal(input: {
  articleIds: string[];
  changedFeatureKeys: string[];
  visibleArticleIds?: unknown;
  includeFeedSiblings?: boolean;
  preserveHiddenArticleIds?: Iterable<string>;
  allowAutoHideReconcileUnhide?: boolean;
  wakePoller?: boolean;
}): RankingCohortResult {
  return runRankingCohortWorkflow(input, () => {
    const changedFeatureKeys = [...new Set(input.changedFeatureKeys)].filter(
      Boolean,
    );
    return {
      shouldRefreshCohort: true,
      changedFeatureKeys,
      includeFeedSiblings: input.includeFeedSiblings ?? true,
      preserveHiddenArticleIds: input.preserveHiddenArticleIds,
      allowAutoHideReconcileUnhide: input.allowAutoHideReconcileUnhide ?? true,
      allowAutoHideTargets: changedFeatureKeys.length > 0,
    };
  });
}

/** Drain a small batch of durable refresh requests before ordinary backfill. */
export async function flushRankingRefreshQueue(
  now = Date.now(),
  limit = 8,
): Promise<number> {
  const db = getDb();
  const { isRankingProviderConfigured } = await import('#lib/server/ai/jev.ts');
  const rankingProviderConfigured = isRankingProviderConfigured();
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
       ORDER BY q.created_at ASC, q.article_id ASC
       LIMIT ?`,
    )
    .all(
      rankingProviderConfigured ? 1 : 0,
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
        resetTargetJevAndRefreshHeuristic(row.article_id, revision);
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

/**
 * Clear stale pending Jev refresh jobs and enqueue the bounded active visible
 * cohort for background ranking refresh in a single SQL pass.
 */
export function queueActiveWindowRankingRefresh(
  options: {
    now?: number;
    revision?: number;
    respectRateLimit?: boolean;
    heuristicReady?: boolean;
  } = {},
): { revision: number; articleCount: number } {
  const db = getDb();
  const now = options.now ?? Date.now();
  const respectRateLimit = options.respectRateLimit ?? true;
  const heuristicReady = options.heuristicReady ?? true;
  const activeCutoff = now - RECENT_ARTICLE_WINDOW_MS;

  const runQueue = () => {
    const revision = options.revision ?? advanceRankingFeedbackRevision(now);
    db.prepare('DELETE FROM ranking_refresh_queue').run();
    db.prepare(
      "DELETE FROM jobs WHERE type = 'jev_process' AND status != 'processing'",
    ).run();

    const activeRows = db
      .prepare(
        `SELECT a.id FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE a.fetched_at >= ?
           AND f.enabled = 1
           AND a.cleared_at IS NULL
           AND COALESCE(a.hidden, 0) = 0
           AND COALESCE(a.thumbs_down, 0) = 0
           AND COALESCE(a.rejected, 0) = 0
         ORDER BY a.fetched_at DESC, a.id DESC
         LIMIT ?`,
      )
      .all(activeCutoff, RECENT_AFFECTED_SCAN_LIMIT) as Array<{ id: string }>;

    if (activeRows.length > 0) {
      const idsJson = JSON.stringify(activeRows.map((row) => row.id));
      const rateLimitOffset = respectRateLimit
        ? RANKING_REFRESH_RATE_LIMIT_MS
        : 0;
      const heuristicRev = heuristicReady ? revision : null;
      db.prepare(
        `INSERT INTO ranking_refresh_queue
           (article_id, requested_revision, heuristic_revision, not_before, created_at)
         SELECT id, ?, ?, MAX(?, COALESCE(ranking_refreshed_at, 0) + ?), ?
         FROM articles
         WHERE id IN (SELECT value FROM json_each(?))`,
      ).run(revision, heuristicRev, now, rateLimitOffset, now, idsJson);
    }

    return { revision, articleCount: activeRows.length };
  };

  return db.inTransaction ? runQueue() : db.transaction(runQueue).immediate();
}

/** Invalidate every cached score after the reader-wide preference profile changes. */
export function refreshRankingAfterGlobalProfileMutation(
  options: {
    interactionsCleared?: boolean;
    unhiddenArticleIds?: string[];
  } = {},
): {
  revision: number;
  articleCount: number;
} {
  const db = getDb();
  const now = Date.now();
  const activeCutoff = now - RECENT_ARTICLE_WINDOW_MS;
  const interactionsCleared = Boolean(options.interactionsCleared);

  const result = db
    .transaction(() => {
      const reconciled = interactionsCleared
        ? { unhiddenArticleIds: [], remainingAutoHiddenIds: [] }
        : reconcileAutoHiddenArticlesWithDetails();
      const extraUnhiddenIds = [
        ...new Set([
          ...(options.unhiddenArticleIds || []),
          ...reconciled.unhiddenArticleIds,
        ]),
      ];
      const revision = advanceRankingFeedbackRevision(now);

      const activeRows = db
        .prepare(
          `SELECT a.id FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.fetched_at >= ?
             AND f.enabled = 1
             AND a.cleared_at IS NULL
             AND COALESCE(a.hidden, 0) = 0
             AND COALESCE(a.thumbs_down, 0) = 0
             AND COALESCE(a.rejected, 0) = 0
           ORDER BY a.fetched_at DESC, a.id DESC
           LIMIT ?`,
        )
        .all(activeCutoff, RECENT_AFFECTED_SCAN_LIMIT) as Array<{ id: string }>;
      const activeIds = activeRows.map((row) => row.id);
      const activeSet = new Set(activeIds);

      const savedRows = db
        .prepare(
          `SELECT id FROM articles
           WHERE saved = 1
             AND COALESCE(hidden, 0) = 0
             AND COALESCE(thumbs_down, 0) = 0
             AND COALESCE(rejected, 0) = 0`,
        )
        .all() as Array<{ id: string }>;
      const extraSavedIds = savedRows
        .map((row) => row.id)
        .filter((id) => !activeSet.has(id));
      const extraScoreIds = [
        ...new Set([
          ...extraSavedIds,
          ...extraUnhiddenIds.filter((id) => !activeSet.has(id)),
        ]),
      ];

      const hasAnyMemory = Boolean(
        db.prepare('SELECT 1 FROM user_preference_memory LIMIT 1').get(),
      );
      const calculatedOverrides = hasAnyMemory
        ? calculateHeuristicScoresForArticles(
            [...activeIds, ...extraScoreIds],
            { interactionsCleared, now },
          )
        : [];

      const actionList = HIDE_DECISION_ACTIONS.map((a) => `'${a}'`).join(', ');
      const explicitHidesCte = interactionsCleared
        ? `explicit_hides(article_id) AS (SELECT NULL WHERE 0)`
        : `explicit_hides(article_id) AS MATERIALIZED (
             SELECT article_id
             FROM (
               SELECT article_id, interaction_type,
                      ROW_NUMBER() OVER (
                        PARTITION BY article_id
                        ORDER BY timestamp DESC, rowid DESC
                      ) AS rn
               FROM user_interactions
               WHERE interaction_type IN (${actionList})
                 AND (interaction_type != 'hide' OR COALESCE(${interactionMetadataFieldSql('auto')}, 0) = 0)
                 AND ${interactionActiveSql()}
             )
             WHERE rn = 1 AND interaction_type = 'hide'
           )`;

      db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS _tmp_global_score_overrides (
          id TEXT PRIMARY KEY,
          heuristic_score REAL NOT NULL
        );
        DELETE FROM _tmp_global_score_overrides;
      `);
      forEachChunk(calculatedOverrides, 250, (chunk) => {
        const valuesSql = chunk.map(() => '(?, ?)').join(', ');
        const params = chunk.flatMap((row) => [row.id, row.heuristicScore]);
        db.prepare(
          `INSERT INTO _tmp_global_score_overrides (id, heuristic_score)
           VALUES ${valuesSql}`,
        ).run(...params);
      });

      db.prepare(
        `WITH
           ${explicitHidesCidesSql(explicitHidesCte)},
           ready_ai AS MATERIALIZED (
             SELECT
               article_id,
               MAX(0, MIN(1,
                 COALESCE(ai_relevance_score, 0) * ${AI_RELEVANCE_SCORE_WEIGHT} +
                 COALESCE(quality_score, 0) * ${AI_QUALITY_SCORE_WEIGHT} +
                 COALESCE(novelty_score, 0) * ${AI_NOVELTY_SCORE_WEIGHT}
               )) AS ai_composite
             FROM article_ai_metadata
             WHERE analysis_status = 'ready'
           ),
           computed AS MATERIALIZED (
             SELECT
               a.id,
               COALESCE(
                 ov.heuristic_score,
                 MAX(0, MIN(100,
                   ${HEURISTIC_BASE_SCORE} +
                   (a.read * ${HEURISTIC_READ_BONUS}) +
                   (a.saved * ${HEURISTIC_SAVED_BONUS}) +
                   (a.thumbs_up * ${HEURISTIC_THUMBS_UP_BONUS}) -
                   (a.thumbs_down * ${HEURISTIC_THUMBS_DOWN_PENALTY}) -
                   CASE WHEN eh.article_id IS NOT NULL THEN ${HEURISTIC_EXPLICIT_HIDE_PENALTY} ELSE 0 END
                 ))
               ) AS next_heuristic,
               ready_ai.ai_composite
             FROM articles a
             LEFT JOIN _tmp_global_score_overrides ov ON ov.id = a.id
             LEFT JOIN explicit_hides eh ON eh.article_id = a.id
             LEFT JOIN ready_ai ON ready_ai.article_id = a.id
           )
         UPDATE articles
         SET jev_score = NULL,
             jev_processed_at = NULL,
             jev_error = '',
             heuristic_score = computed.next_heuristic,
             combined_score = CASE
               WHEN computed.ai_composite IS NOT NULL THEN CAST(
                 ROUND(
                   MAX(0, MIN(100,
                     computed.next_heuristic * ${LEGACY_HEURISTIC_SCORE_WEIGHT} +
                     computed.ai_composite * ${LEGACY_AI_COMPOSITE_WEIGHT * 100}
                   ))
                 ) AS INTEGER
               )
               ELSE NULL
             END
         FROM computed
         WHERE articles.id = computed.id`,
      ).run();

      db.exec('DELETE FROM _tmp_global_score_overrides;');

      const hasNegativeMemory = Boolean(
        db
          .prepare(
            "SELECT 1 FROM user_preference_memory WHERE polarity = 'negative' LIMIT 1",
          )
          .get(),
      );
      if (hasNegativeMemory && activeIds.length > 0) {
        applyPreferenceModelToArticles(activeIds, {
          skipHeuristicUpdate: true,
        });
      }

      const queued = queueActiveWindowRankingRefresh({
        now,
        revision,
        respectRateLimit: true,
        heuristicReady: true,
      });

      const olderUnhiddenIds = extraUnhiddenIds.filter(
        (id) => !activeSet.has(id),
      );
      let extraQueued = 0;
      if (olderUnhiddenIds.length > 0) {
        const queueableOlderRows = db
          .prepare(
            `SELECT a.id FROM articles a
             JOIN feeds f ON f.id = a.feed_id
             WHERE a.id IN (SELECT value FROM json_each(?))
               AND f.enabled = 1
               AND COALESCE(a.hidden, 0) = 0
               AND COALESCE(a.thumbs_down, 0) = 0
               AND COALESCE(a.rejected, 0) = 0`,
          )
          .all(JSON.stringify(olderUnhiddenIds)) as Array<{ id: string }>;
        if (queueableOlderRows.length > 0) {
          const olderJson = JSON.stringify(
            queueableOlderRows.map((row) => row.id),
          );
          db.prepare(
            `INSERT INTO ranking_refresh_queue
               (article_id, requested_revision, heuristic_revision, not_before, created_at)
             SELECT id, ?, ?, MAX(?, COALESCE(ranking_refreshed_at, 0) + ?), ?
             FROM articles
             WHERE id IN (SELECT value FROM json_each(?))
             ON CONFLICT(article_id) DO UPDATE SET
               requested_revision = excluded.requested_revision,
               heuristic_revision = excluded.heuristic_revision,
               not_before = excluded.not_before`,
          ).run(
            revision,
            revision,
            now,
            RANKING_REFRESH_RATE_LIMIT_MS,
            now,
            olderJson,
          );
          extraQueued = queueableOlderRows.length;
        }
      }

      return { revision, articleCount: queued.articleCount + extraQueued };
    })
    .immediate();

  if (result.articleCount > 0) wakePoller();
  return result;
}

function explicitHidesCidesSql(cte: string): string {
  return cte;
}
