import crypto from 'node:crypto';
import {
  buildReadingInterests,
  withReadingInterestSnapshot,
} from '#lib/server/reading-interests.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  FEEDBACK_REVISION_SETTING,
  getRankingFeedbackRevision,
  advanceRankingFeedbackRevision,
} from '#lib/server/db/ranking-revision.ts';
import {
  sqlArticleAiWaveHeld,
  sqlArticleCrawlUnsettled,
} from '#lib/server/feed/enrichment-sql.ts';
import {
  applyPreferenceModelToArticles,
  calculateHeuristicScoresForArticles,
  getPreferenceFeatureKeysForArticles,
  reconcileAutoHiddenArticlesWithDetails,
  updateHeuristicScores,
  updatePreferenceMemoryFromInteractions,
} from '#lib/server/preferences.ts';
import { reconcileRejectionTraining } from '#lib/server/interaction-training.ts';
import type { InteractionType } from '#lib/server/interactions.ts';
import { finishLocalRankingPass } from '#lib/server/local-ranking-refresh.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  captureAllEffectiveScores,
  recordScoreChangesFromBeforeMap,
  withScoreMutationContext,
} from '#lib/server/score-history.ts';

export { getRankingFeedbackRevision };

const VISIBLE_ARTICLE_LIMIT = 30;
const RECENT_UNSCORED_LIMIT = 20;
const RECENT_AFFECTED_SCAN_LIMIT = 300;
const RECENT_AFFECTED_LIMIT = 20;
const MAX_RELATED_REFRESH_TARGETS = 60;
const MAX_FEEDBACK_ARTICLES = 500;
const RECENT_ARTICLE_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;

type FeedbackType = Extract<
  InteractionType,
  'thumbs_up' | 'thumbs_down' | 'boost' | 'save' | 'hide' | 'read' | 'open'
>;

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
         SELECT timestamp AS ts
         FROM (
           SELECT timestamp
           FROM user_interactions
           WHERE +interaction_type IN (
             'open', 'read', 'save', 'unsave', 'hide', 'unhide',
             'thumbs_up', 'unthumbs_up', 'thumbs_down', 'boost',
             'restore', 'unreject'
           )
             AND CASE
               WHEN json_valid(metadata) = 1 AND (metadata ->> '$.auto') IS NOT NULL
               THEN (metadata ->> '$.auto')
               ELSE 0
             END = 0
           ORDER BY timestamp DESC
           LIMIT 1
         )
       )`,
    )
    .get(FEEDBACK_REVISION_SETTING) as
    { latest_feedback_at: number | null } | undefined;
  const ts = row?.latest_feedback_at;
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : null;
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

function getHiddenArticleIds(ids: string[]): string[] {
  if (!ids.length) return [];
  const rows = getDb()
    .prepare(
      `SELECT id FROM articles
       WHERE COALESCE(hidden, 0) = 1
         AND id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids)) as Array<{ id: string }>;
  const hidden = new Set(rows.map((row) => row.id));
  return ids.filter((id) => hidden.has(id));
}

function getFeedbackTargets(
  articleIds: string[],
  visibleArticleIds: string[],
  changedFeatureKeys: string[],
  includeFeedSiblings: boolean,
  now: number,
  feedSiblingArticleIds?: string[],
): string[] {
  const db = getDb();
  const interactedIds = getExistingIds(articleIds);
  const visibleIds = getExistingIds(
    normalizeIds(visibleArticleIds, VISIBLE_ARTICLE_LIMIT),
    true,
  );
  const aiConfigured = isAiProcessingConfigured();
  const recentCutoff = now - RECENT_ARTICLE_WINDOW_MS;
  const unscoredRows = db
    .prepare(
      `SELECT a.id FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
         AND a.cleared_at IS NULL
         AND a.read = 0
         AND a.heuristic_score IS NULL
         AND a.hidden = 0
         AND a.rejected = 0
         AND a.thumbs_down = 0
         AND a.fetched_at >= ?
         AND NOT ${sqlArticleCrawlUnsettled('a', 'f')}
         AND (? = 0 OR NOT ${sqlArticleAiWaveHeld('a')})
       ORDER BY a.fetched_at DESC, a.id DESC
       LIMIT ?`,
    )
    .all(recentCutoff, aiConfigured ? 1 : 0, RECENT_UNSCORED_LIMIT) as Array<{
    id: string;
  }>;

  const affectedRows = db
    .prepare(
      `SELECT a.id, a.feed_id FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
         AND a.cleared_at IS NULL
         AND a.read = 0
         AND a.hidden = 0
         AND a.rejected = 0
         AND a.thumbs_down = 0
         AND a.fetched_at >= ?
         AND NOT ${sqlArticleCrawlUnsettled('a', 'f')}
         AND (? = 0 OR NOT ${sqlArticleAiWaveHeld('a')})
       ORDER BY a.fetched_at DESC, a.id DESC
       LIMIT ?`,
    )
    .all(
      recentCutoff,
      aiConfigured ? 1 : 0,
      RECENT_AFFECTED_SCAN_LIMIT,
    ) as Array<{
    id: string;
    feed_id: string;
  }>;
  const featureKeys = new Set(changedFeatureKeys);
  const articleFeatures = featureKeys.size
    ? getPreferenceFeatureKeysForArticles(affectedRows.map((row) => row.id))
    : new Map<string, Set<string>>();
  const feedLookupIds =
    feedSiblingArticleIds && feedSiblingArticleIds.length
      ? getExistingIds(feedSiblingArticleIds)
      : interactedIds;
  const feedIds =
    includeFeedSiblings && feedLookupIds.length
      ? new Set(
          (
            db
              .prepare(
                `SELECT DISTINCT feed_id FROM articles
                 WHERE id IN (SELECT value FROM json_each(?))`,
              )
              .all(JSON.stringify(feedLookupIds)) as Array<{ feed_id: string }>
          ).map((row) => row.feed_id),
        )
      : new Set<string>();
  const featureMatchedIds: string[] = [];
  const feedOnlyIds: string[] = [];
  for (const row of affectedRows) {
    if (
      [...(articleFeatures.get(row.id) || [])].some((key) =>
        featureKeys.has(key),
      )
    ) {
      featureMatchedIds.push(row.id);
    } else if (feedIds.has(row.feed_id)) {
      feedOnlyIds.push(row.id);
    }
  }
  const affectedIds = [...featureMatchedIds, ...feedOnlyIds].slice(
    0,
    RECENT_AFFECTED_LIMIT,
  );

  const interactedSet = new Set(interactedIds);
  const relatedIds = [
    ...visibleIds,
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

function refreshCohortTargets(input: {
  articleIds: string[];
  changedFeatureKeys: string[];
  visibleArticleIds?: unknown;
  includeFeedSiblings: boolean;
  feedSiblingArticleIds?: string[];
  allowAutoHideReconcileUnhide?: boolean;
  preserveHiddenArticleIds?: string[];
  preserveCachedRankingIds?: string[];
  now: number;
  wakePoller?: boolean;
}): { targetIds: string[]; enabledTargetIds: string[] } {
  if (
    !input.includeFeedSiblings &&
    getExistingIds(input.articleIds, true).length === 0
  ) {
    return { targetIds: [], enabledTargetIds: [] };
  }
  const db = getDb();
  const interactedSet = new Set(getExistingIds(input.articleIds));
  const targetIds = getFeedbackTargets(
    input.articleIds,
    normalizeIds(input.visibleArticleIds, VISIBLE_ARTICLE_LIMIT),
    input.changedFeatureKeys,
    input.includeFeedSiblings,
    input.now,
    input.feedSiblingArticleIds,
  );
  const runTargets = () => {
    const reconciled = reconcileAutoHiddenArticlesWithDetails({
      featureKeys: input.changedFeatureKeys,
      excludeArticleIds: input.preserveHiddenArticleIds,
      allowUnhide: input.allowAutoHideReconcileUnhide,
      skipUnhiddenScoreUpdate: true,
      now: input.now,
      db,
    });
    const combinedTargets = [
      ...new Set([...targetIds, ...reconciled.unhiddenArticleIds]),
    ];
    const preserveCachedRankingIds = new Set(
      input.preserveCachedRankingIds || [],
    );
    const enabledTargetIds = getExistingIds(combinedTargets, true).filter(
      (id) => !preserveCachedRankingIds.has(id),
    );
    const unhiddenSet = new Set(reconciled.unhiddenArticleIds);
    let newlyHiddenIds: Iterable<string> = [];
    if (input.changedFeatureKeys.length > 0) {
      const scoreOnlyIds: string[] = [];
      const modelEvalIds: string[] = [];
      for (const articleId of combinedTargets) {
        if (interactedSet.has(articleId) || unhiddenSet.has(articleId)) {
          scoreOnlyIds.push(articleId);
        } else {
          modelEvalIds.push(articleId);
        }
      }
      updateHeuristicScores(scoreOnlyIds, { now: input.now, db });
      newlyHiddenIds = applyPreferenceModelToArticles(modelEvalIds, {
        now: input.now,
        db,
      });
    } else {
      updateHeuristicScores(combinedTargets, { now: input.now, db });
    }
    const newlyHiddenSet = new Set(newlyHiddenIds);
    const activeEnabledTargetIds = enabledTargetIds.filter(
      (id) => !newlyHiddenSet.has(id),
    );
    return {
      targetIds: combinedTargets,
      enabledTargetIds: activeEnabledTargetIds,
    };
  };
  const result = withReadingInterestSnapshot(db, () =>
    db.inTransaction ? runTargets() : db.transaction(runTargets).immediate(),
  );
  if (result.enabledTargetIds.length && input.wakePoller !== false) {
    wakePoller();
  }
  return result;
}

/** Learn explicit feedback and refresh a bounded ranking cohort. */
export function refreshRankingAfterFeedback(input: {
  articleIds: string[];
  type: FeedbackType;
  visibleArticleIds?: unknown;
  interactionAlreadyRecorded?: boolean;
  operationId?: string;
  idempotencyKey?: string;
  queuedAt?: number;
  extraFeatureKeys?: string[];
  includeFeedSiblings?: boolean;
  preserveHiddenArticleIds?: string[];
  wakePoller?: boolean;
}): {
  revision: number;
  refreshedArticleIds: string[];
  enabledArticleIds: string[];
} {
  const db = getDb();
  const now = Date.now();
  const articleIds = getExistingIds(
    normalizeIds(input.articleIds, MAX_FEEDBACK_ARTICLES),
  );
  if (!articleIds.length) {
    return {
      revision: getRankingFeedbackRevision(),
      refreshedArticleIds: [],
      enabledArticleIds: [],
    };
  }

  const learnedFeatures = new Set<string>(input.extraFeatureKeys || []);
  const runMemoryUpdate = () => {
    // Feedback changes these scores, so log what ranked the article beforehand.
    const scoresById = new Map(
      (
        db
          .prepare(
            `SELECT id, heuristic_score AS heuristic,
                    combined_score AS combined
             FROM articles
             WHERE id IN (SELECT value FROM json_each(?))`,
          )
          .all(JSON.stringify(articleIds)) as Array<{
          id: string;
          heuristic: number | null;
          combined: number | null;
        }>
      ).map(({ id, ...scores }) => [id, scores]),
    );
    const { changedFeatureKeys, deltasByItem } =
      updatePreferenceMemoryFromInteractions(
        articleIds.map((articleId) => ({ articleId, type: input.type })),
        now,
      );
    for (const featureKey of changedFeatureKeys) {
      learnedFeatures.add(featureKey);
    }
    if (!input.interactionAlreadyRecorded) {
      for (let offset = 0; offset < articleIds.length; offset += 150) {
        const chunkIds = articleIds.slice(offset, offset + 150);
        const valuesSql = chunkIds.map(() => '(?, ?, ?, ?, ?)').join(', ');
        const params: Array<string | number> = [];
        chunkIds.forEach((articleId, idx) => {
          const preferenceDeltas = deltasByItem[offset + idx] || [];
          params.push(
            crypto.randomUUID(),
            articleId,
            input.type,
            now,
            JSON.stringify({
              ...(input.operationId ? { operation_id: input.operationId } : {}),
              ...(input.idempotencyKey
                ? { idempotency_key: input.idempotencyKey }
                : {}),
              ...(input.queuedAt !== undefined
                ? { queued_at: input.queuedAt }
                : {}),
              ranking_scores: scoresById.get(articleId),
              preference_deltas: preferenceDeltas,
            }),
          );
        });
        db.prepare(
          `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
           VALUES ${valuesSql}`,
        ).run(...params);
      }
    }
    // A story can still be saved or marked read from recovery. Resolve
    // competing signals before the cohort sees the new preference weights.
    if (
      input.type === 'thumbs_down' ||
      input.type === 'save' ||
      input.type === 'hide' ||
      input.type === 'read'
    ) {
      for (const key of reconcileRejectionTraining(articleIds)) {
        learnedFeatures.add(key);
      }
    }
    return advanceRankingFeedbackRevision(now);
  };
  const revision = db.inTransaction
    ? runMemoryUpdate()
    : db.transaction(runMemoryUpdate).immediate();

  const { targetIds, enabledTargetIds } = withScoreMutationContext(
    {
      db,
      reason: input.type,
      triggerArticleId: articleIds.length === 1 ? articleIds[0] : null,
    },
    () =>
      refreshCohortTargets({
        articleIds,
        changedFeatureKeys: [...learnedFeatures],
        visibleArticleIds: input.visibleArticleIds,
        includeFeedSiblings:
          input.includeFeedSiblings ??
          (input.type !== 'read' && input.type !== 'open'),
        preserveHiddenArticleIds: input.preserveHiddenArticleIds,
        preserveCachedRankingIds:
          input.type === 'open' ? getHiddenArticleIds(articleIds) : [],
        allowAutoHideReconcileUnhide:
          input.type === 'thumbs_up' ||
          input.type === 'boost' ||
          input.type === 'save',
        now,
        wakePoller: input.wakePoller,
      }),
  );

  return {
    revision,
    refreshedArticleIds: targetIds,
    enabledArticleIds: enabledTargetIds,
  };
}

/** Refresh a bounded ranking cohort after preference deltas are reversed. */
export function refreshRankingAfterReversal(input: {
  articleIds: string[];
  changedFeatureKeys: string[];
  visibleArticleIds?: unknown;
  includeFeedSiblings?: boolean;
  feedSiblingArticleIds?: string[];
  preserveHiddenArticleIds?: string[];
  allowAutoHideReconcileUnhide?: boolean;
  wakePoller?: boolean;
}): {
  revision: number;
  refreshedArticleIds: string[];
  enabledArticleIds: string[];
} {
  const db = getDb();
  const now = Date.now();
  const articleIds = getExistingIds(
    normalizeIds(input.articleIds, MAX_FEEDBACK_ARTICLES),
  );
  if (!articleIds.length) {
    return {
      revision: getRankingFeedbackRevision(),
      refreshedArticleIds: [],
      enabledArticleIds: [],
    };
  }

  const featureKeys = [...new Set(input.changedFeatureKeys)].filter(Boolean);
  const feedSiblingArticleIds = input.feedSiblingArticleIds
    ? getExistingIds(
        normalizeIds(input.feedSiblingArticleIds, MAX_FEEDBACK_ARTICLES),
      )
    : undefined;
  const revision = db.inTransaction
    ? advanceRankingFeedbackRevision(now)
    : db.transaction(() => advanceRankingFeedbackRevision(now)).immediate();
  const { targetIds, enabledTargetIds } = refreshCohortTargets({
    articleIds,
    changedFeatureKeys: featureKeys,
    visibleArticleIds: input.visibleArticleIds,
    includeFeedSiblings: input.includeFeedSiblings ?? true,
    ...(feedSiblingArticleIds?.length ? { feedSiblingArticleIds } : {}),
    preserveHiddenArticleIds: input.preserveHiddenArticleIds,
    allowAutoHideReconcileUnhide: input.allowAutoHideReconcileUnhide,
    now,
    wakePoller: input.wakePoller,
  });
  return {
    revision,
    refreshedArticleIds: targetIds,
    enabledArticleIds: enabledTargetIds,
  };
}

/** Invalidate every cached score after the reader-wide preference profile changes. */
export function refreshRankingAfterGlobalProfileMutation(
  options: {
    interactionsCleared?: boolean;
    unhiddenArticleIds?: string[];
  } = {},
): {
  revision: number;
  unhiddenCount: number;
} {
  const db = getDb();
  const now = Date.now();
  const activeCutoff = now - RECENT_ARTICLE_WINDOW_MS;
  const interactionsCleared = Boolean(options.interactionsCleared);
  const result = db
    .transaction(() => {
      const revision = advanceRankingFeedbackRevision(now);

      const reconciled = interactionsCleared
        ? {
            unhiddenArticleIds: [] as string[],
            remainingAutoHiddenIds: [] as string[],
          }
        : reconcileAutoHiddenArticlesWithDetails({
            skipHeuristicUpdate: true,
            maxAgeMs: null,
            now,
            db,
          });
      const extraUnhiddenIds = [
        ...new Set([
          ...(options.unhiddenArticleIds || []),
          ...reconciled.unhiddenArticleIds,
        ]),
      ];

      const hasPreferences = Boolean(
        db.prepare('SELECT 1 FROM user_preference_memory LIMIT 1').get(),
      );

      const beforeRebuildScores = captureAllEffectiveScores(db);
      if (interactionsCleared && !hasPreferences) {
        // After reset_training clears preferences and training interactions,
        // every article's heuristic score equals the non-personalized base
        // formula and no interaction lookup or cohort override is needed.
        db.prepare(
          `WITH computed AS (
             SELECT
               a.rowid AS target_rowid,
               MAX(0.0, MIN(100.0,
                 50.0 +
                 (a.read * 2.0) +
                 (a.saved * 10.0) +
                 (a.thumbs_up * 25.0) -
                 (a.thumbs_down * 20.0)
               )) AS next_heuristic_score,
               am.analysis_status,
               am.ai_relevance_score,
               am.quality_score,
               am.novelty_score
             FROM articles a
             LEFT JOIN article_ai_metadata am ON am.article_id = a.id
           )
           UPDATE articles
               SET heuristic_score = computed.next_heuristic_score,
               combined_score = CASE
                 WHEN computed.analysis_status = 'ready' THEN ROUND(
                   MAX(0.0, MIN(100.0,
                     MAX(0.0, MIN(100.0, COALESCE(computed.next_heuristic_score, 50.0))) * 0.6 +
                     MAX(0.0, MIN(1.0,
                       COALESCE(computed.ai_relevance_score, 0.0) * 0.7 +
                       COALESCE(computed.quality_score, 0.0) * 0.2 +
                       COALESCE(computed.novelty_score, 0.0) * 0.1
                     )) * 100.0 * 0.4
                   ))
                 )
                 ELSE NULL
               END
           FROM computed
           WHERE articles.rowid = computed.target_rowid`,
        ).run();
      } else {
        let overridesJson = '{}';
        const readingInterests = interactionsCleared
          ? null
          : buildReadingInterests(db, now);
        if (hasPreferences) {
          const recentCandidateRows = db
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
            .all(activeCutoff, RECENT_AFFECTED_SCAN_LIMIT) as Array<{
            id: string;
          }>;

          applyPreferenceModelToArticles(
            recentCandidateRows.map((row) => row.id),
            { skipHeuristicUpdate: true, now, db },
          );
        }

        if (hasPreferences || readingInterests) {
          const allArticleIds = (
            db.prepare('SELECT id FROM articles').all() as Array<{ id: string }>
          ).map((row) => row.id);

          const personalizedScores = calculateHeuristicScoresForArticles(
            allArticleIds,
            { interactionsCleared, now, db, readingInterests },
          );
          overridesJson = JSON.stringify(
            Object.fromEntries(personalizedScores),
          );
        }

        if (interactionsCleared) {
          db.prepare(
            `WITH
               overrides AS MATERIALIZED (
                 SELECT key AS article_id, CAST(value AS REAL) AS heuristic_score
                 FROM json_each(?)
               ),
               computed AS (
                 SELECT
                   a.rowid AS target_rowid,
                   COALESCE(
                     ov.heuristic_score,
                     MAX(0.0, MIN(100.0,
                       50.0 +
                       (a.read * 2.0) +
                       (a.saved * 10.0) +
                       (a.thumbs_up * 25.0) -
                       (a.thumbs_down * 20.0)
                     ))
                   ) AS next_heuristic_score,
                   am.analysis_status,
                   am.ai_relevance_score,
                   am.quality_score,
                   am.novelty_score
                 FROM articles a
                 LEFT JOIN overrides ov ON ov.article_id = a.id
                 LEFT JOIN article_ai_metadata am ON am.article_id = a.id
               )
             UPDATE articles
                 SET heuristic_score = computed.next_heuristic_score,
                 combined_score = CASE
                   WHEN computed.analysis_status = 'ready' THEN ROUND(
                     MAX(0.0, MIN(100.0,
                       MAX(0.0, MIN(100.0, COALESCE(computed.next_heuristic_score, 50.0))) * 0.6 +
                       MAX(0.0, MIN(1.0,
                         COALESCE(computed.ai_relevance_score, 0.0) * 0.7 +
                         COALESCE(computed.quality_score, 0.0) * 0.2 +
                         COALESCE(computed.novelty_score, 0.0) * 0.1
                       )) * 100.0 * 0.4
                     ))
                   )
                   ELSE NULL
                 END
             FROM computed
             WHERE articles.rowid = computed.target_rowid`,
          ).run(overridesJson);
        } else {
          db.prepare(
            `WITH
               overrides AS MATERIALIZED (
                 SELECT key AS article_id, CAST(value AS REAL) AS heuristic_score
                 FROM json_each(?)
               ),
               explicit_hides AS MATERIALIZED (
                 SELECT article_id
                 FROM (
                   SELECT
                     ui.article_id,
                     ui.interaction_type,
                     ROW_NUMBER() OVER (
                       PARTITION BY ui.article_id
                       ORDER BY ui.timestamp DESC, ui.rowid DESC
                     ) AS rn
                   FROM user_interactions ui
                   WHERE ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
                     AND (ui.interaction_type != 'hide' OR COALESCE(json_extract(
                       CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                       '$.auto'
                     ), 0) = 0)
                     AND (ui.interaction_type != 'hide' OR COALESCE(json_extract(
                       CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                       '$.training_reset_at'
                     ), 0) = 0)
                     AND COALESCE(json_extract(
                       CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                       '$.undone_at'
                     ), 0) = 0
                 )
                 WHERE rn = 1 AND interaction_type = 'hide'
               ),
               computed AS (
                 SELECT
                   a.rowid AS target_rowid,
                   COALESCE(
                     ov.heuristic_score,
                     MAX(0.0, MIN(100.0,
                       50.0 +
                       (a.read * 2.0) +
                       (a.saved * 10.0) +
                       (a.thumbs_up * 25.0) -
                       (a.thumbs_down * 20.0) -
                       CASE WHEN eh.article_id IS NOT NULL THEN 10.0 ELSE 0.0 END
                     ))
                   ) AS next_heuristic_score,
                   am.analysis_status,
                   am.ai_relevance_score,
                   am.quality_score,
                   am.novelty_score
                 FROM articles a
                 LEFT JOIN overrides ov ON ov.article_id = a.id
                 LEFT JOIN explicit_hides eh ON eh.article_id = a.id
                 LEFT JOIN article_ai_metadata am ON am.article_id = a.id
               )
             UPDATE articles
                 SET heuristic_score = computed.next_heuristic_score,
                 combined_score = CASE
                   WHEN computed.analysis_status = 'ready' THEN ROUND(
                     MAX(0.0, MIN(100.0,
                       MAX(0.0, MIN(100.0, COALESCE(computed.next_heuristic_score, 50.0))) * 0.6 +
                       MAX(0.0, MIN(1.0,
                         COALESCE(computed.ai_relevance_score, 0.0) * 0.7 +
                         COALESCE(computed.quality_score, 0.0) * 0.2 +
                         COALESCE(computed.novelty_score, 0.0) * 0.1
                       )) * 100.0 * 0.4
                     ))
                   )
                   ELSE NULL
                 END
             FROM computed
             WHERE articles.rowid = computed.target_rowid`,
          ).run(overridesJson);
        }
      }

      recordScoreChangesFromBeforeMap(db, beforeRebuildScores, {
        now,
        reason: 'preference',
      });

      // A global rebuild already covered the entire library, including any
      // pending background cursor. Reset must not read old interactions.
      finishLocalRankingPass(db, revision, now, interactionsCleared);
      return {
        revision,
        unhiddenCount: extraUnhiddenIds.length,
      };
    })
    .immediate();
  return result;
}
