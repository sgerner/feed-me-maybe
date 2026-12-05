import crypto from 'node:crypto';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { getDb } from '#lib/server/db/index.ts';
import { sqlArticleNeedsEligibleCrawl } from '#lib/server/feed/body-origin.ts';
import {
  applyPreferenceModelToArticles,
  calculateHeuristicScoresForArticles,
  getPreferenceFeatureKeysForArticles,
  reconcileAutoHiddenArticlesWithDetails,
  updateHeuristicScore,
  updateHeuristicScores,
  updatePreferenceMemoryFromInteractions,
} from '#lib/server/preferences.ts';
import type { InteractionType } from '#lib/server/interactions.ts';
import { wakePoller } from '#lib/server/poller.ts';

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
         SELECT MAX(timestamp) AS ts
         FROM user_interactions
         WHERE interaction_type IN (
           'open', 'read', 'save', 'unsave', 'hide', 'unhide',
           'thumbs_up', 'unthumbs_up', 'thumbs_down', 'boost',
           'restore', 'unreject'
         )
           AND COALESCE(
             json_extract(
               CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
               '$.auto'
             ),
             0
           ) = 0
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

function sqlUnscoredFeedbackQueueReady(): string {
  return `NOT EXISTS (
           SELECT 1 FROM jobs crawl
           WHERE crawl.type = 'article_crawl'
             AND crawl.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(crawl.payload) = 1
                      THEN json_extract(crawl.payload, '$.articleId') END = +a.id
         )
         AND NOT ${sqlArticleNeedsEligibleCrawl('a', 'f')}
         AND (? = 0 OR (
           NOT EXISTS (
             SELECT 1 FROM jobs ai
             WHERE ai.type = 'ai_process'
               AND ai.status IN ('queued', 'processing')
               AND CASE WHEN json_valid(ai.payload) = 1
                        THEN json_extract(ai.payload, '$.articleId') END = +a.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM article_ai_metadata am_pending
             WHERE am_pending.article_id = a.id
               AND (
                 am_pending.analysis_status = 'pending'
                 OR (am_pending.analysis_status = 'ready' AND am_pending.processed_at IS NULL)
               )
               AND (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
               AND (
                 length(strip_html(COALESCE(a.summary, ''))) > 0
                 OR length(strip_html(COALESCE(a.content, ''))) > 0
               )
           )
           AND (
             (
               NOT EXISTS (
                 SELECT 1 FROM jobs ai_wave
                 WHERE ai_wave.type = 'ai_process'
                   AND ai_wave.status IN ('queued', 'processing')
               )
               AND CAST(COALESCE((
                 SELECT value FROM app_settings
                 WHERE key = 'provider_cooldown_ai_process'
               ), '0') AS INTEGER) <= ?
             )
             OR NOT (
               (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
               AND (
                 length(strip_html(COALESCE(a.summary, ''))) > 0
                 OR length(strip_html(COALESCE(a.content, ''))) > 0
               )
               AND NOT EXISTS (
                 SELECT 1 FROM article_ai_metadata am_done
                 WHERE am_done.article_id = a.id
                   AND (
                     (am_done.analysis_status IN ('ready', 'completed') AND am_done.processed_at IS NOT NULL)
                     OR am_done.analysis_status IN ('failed', 'skipped')
                   )
               )
               AND (
                 EXISTS (
                   SELECT 1 FROM article_ai_metadata am_tracked
                   WHERE am_tracked.article_id = a.id
                 )
                 OR NOT EXISTS (
                   SELECT 1 FROM jobs ai_done
                   WHERE ai_done.type = 'ai_process'
                     AND CASE WHEN json_valid(ai_done.payload) = 1
                              THEN json_extract(ai_done.payload, '$.articleId') END = +a.id
                     AND (
                       ai_done.status = 'failed'
                       OR (
                         ai_done.status = 'completed'
                         AND COALESCE(
                           CASE WHEN json_valid(ai_done.result) = 1
                                THEN json_extract(ai_done.result, '$.skipped') END,
                           0
                         ) != 1
                       )
                     )
                 )
               )
             )
           )
         ))`;
}

function getFeedbackTargets(
  articleIds: string[],
  visibleArticleIds: string[],
  changedFeatureKeys: string[],
  includeFeedSiblings: boolean,
  now: number,
): { targetIds: string[]; alwaysQueueIds: string[] } {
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

  const aiConfigured = isAiProcessingConfigured();
  const recentCutoff = now - RECENT_ARTICLE_WINDOW_MS;
  const unscoredRows = db
    .prepare(
      `SELECT a.id FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
         AND a.cleared_at IS NULL
         AND COALESCE(a.read, 0) = 0
         AND a.jev_score IS NULL
         AND COALESCE(a.hidden, 0) = 0
         AND COALESCE(a.rejected, 0) = 0
         AND COALESCE(a.thumbs_down, 0) = 0
         AND a.fetched_at >= ?
         AND ${sqlUnscoredFeedbackQueueReady()}
       ORDER BY a.fetched_at DESC, a.id DESC
       LIMIT ?`,
    )
    .all(
      recentCutoff,
      aiConfigured ? 1 : 0,
      now,
      RECENT_UNSCORED_LIMIT,
    ) as Array<{
    id: string;
  }>;

  const affectedRows = db
    .prepare(
      `SELECT a.id, a.feed_id FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
         AND a.cleared_at IS NULL
         AND COALESCE(a.read, 0) = 0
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
    ...processingIds,
    ...affectedIds,
    ...unscoredRows.map((row) => row.id),
  ];
  const additionalIds = [...new Set(relatedIds)]
    .filter((id) => !interactedSet.has(id))
    .slice(0, MAX_RELATED_REFRESH_TARGETS);
  // State actions may contain a bounded bulk of explicitly changed articles.
  // Keep all of those fresh while independently capping the wider cohort.
  return {
    targetIds: [...interactedIds, ...additionalIds],
    alwaysQueueIds: [...interactedIds, ...visibleIds, ...processingIds],
  };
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
       WHERE a.id = ?
         AND f.enabled = 1
         AND a.cleared_at IS NULL
         AND COALESCE(a.hidden, 0) = 0
         AND COALESCE(a.rejected, 0) = 0
         AND COALESCE(a.thumbs_down, 0) = 0`,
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

/**
 * Batch-refresh reader-profile ranking state across mutated articles in a
 * single revision bump and batched queue/score pass.
 */
export function refreshRankingAfterProfileMutations(
  articleIds: string[],
  options: { wakePoller?: boolean; changedFeatureKeys?: string[] } = {},
): {
  revision: number;
  refreshedArticleIds: string[];
  enabledArticleIds: string[];
} {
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
      `SELECT a.id,
              CASE
                WHEN COALESCE(f.enabled, 0) = 1
                  AND a.cleared_at IS NULL
                  AND COALESCE(a.hidden, 0) = 0
                  AND COALESCE(a.rejected, 0) = 0
                  AND COALESCE(a.thumbs_down, 0) = 0
                THEN 1
                ELSE 0
              END AS enabled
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
    const reconciled = options.changedFeatureKeys?.length
      ? reconcileAutoHiddenArticlesWithDetails({
          featureKeys: options.changedFeatureKeys,
          allowUnhide: true,
          skipUnhiddenScoreUpdate: true,
          now,
          db,
        })
      : { unhiddenArticleIds: [] };
    const enabledUnhidden = reconciled.unhiddenArticleIds.length
      ? getExistingIds(reconciled.unhiddenArticleIds, true)
      : [];
    const allExistingIds = [
      ...new Set([...existingIds, ...reconciled.unhiddenArticleIds]),
    ];
    const allEnabledIds = [...new Set([...enabledIds, ...enabledUnhidden])];

    if (allEnabledIds.length > 0) {
      const enabledJson = JSON.stringify(allEnabledIds);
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
    updateHeuristicScores(allExistingIds, { now, db });
    if (allEnabledIds.length > 0) {
      db.prepare(
        `UPDATE ranking_refresh_queue
         SET heuristic_revision = ?
         WHERE requested_revision = ? AND article_id IN (SELECT value FROM json_each(?))`,
      ).run(revision, revision, JSON.stringify(allEnabledIds));
    }
    return {
      revision,
      refreshedArticleIds: allExistingIds,
      enabledArticleIds: allEnabledIds,
    };
  };

  const result = db.inTransaction
    ? runRefresh()
    : db.transaction(runRefresh).immediate();

  if (result.enabledArticleIds.length > 0 && options.wakePoller !== false) {
    wakePoller();
  }

  return result;
}

/** Keep Jev's reader-profile snapshot guard honest for other profile inputs. */
export function refreshRankingAfterProfileMutation(
  articleId: string,
  changedFeatureKeysOrOptions?:
    string[] | { wakePoller?: boolean; changedFeatureKeys?: string[] },
): {
  revision: number;
  refreshedArticleIds: string[];
  enabledArticleIds: string[];
} {
  const options = Array.isArray(changedFeatureKeysOrOptions)
    ? { changedFeatureKeys: changedFeatureKeysOrOptions }
    : (changedFeatureKeysOrOptions ?? {});
  return refreshRankingAfterProfileMutations([articleId], options);
}

function refreshCohortTargets(input: {
  articleIds: string[];
  changedFeatureKeys: string[];
  visibleArticleIds?: unknown;
  includeFeedSiblings: boolean;
  allowAutoHideReconcileUnhide?: boolean;
  preserveHiddenArticleIds?: string[];
  preserveCachedRankingIds?: string[];
  revision: number;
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
  const { targetIds, alwaysQueueIds } = getFeedbackTargets(
    input.articleIds,
    normalizeIds(input.visibleArticleIds, VISIBLE_ARTICLE_LIMIT),
    input.changedFeatureKeys,
    input.includeFeedSiblings,
    input.now,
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
    const alwaysQueueSet = new Set([
      ...alwaysQueueIds,
      ...reconciled.unhiddenArticleIds,
    ]);
    const candidateCheckIds = enabledTargetIds.filter(
      (id) => !alwaysQueueSet.has(id),
    );
    const readyCandidateSet = new Set<string>();
    if (candidateCheckIds.length > 0) {
      const aiConfigured = isAiProcessingConfigured();
      const readyRows = db
        .prepare(
          `SELECT a.id FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.id IN (SELECT value FROM json_each(?))
             AND (
               a.jev_score IS NOT NULL
               OR (
                 ${sqlUnscoredFeedbackQueueReady()}
               )
             )`,
        )
        .all(
          JSON.stringify(candidateCheckIds),
          aiConfigured ? 1 : 0,
          input.now,
        ) as Array<{ id: string }>;
      for (const row of readyRows) {
        readyCandidateSet.add(row.id);
      }
    }
    const queueableEnabledIds = enabledTargetIds.filter(
      (id) => alwaysQueueSet.has(id) || readyCandidateSet.has(id),
    );
    if (queueableEnabledIds.length) {
      const queueableJson = JSON.stringify(queueableEnabledIds);
      db.prepare(
        `INSERT INTO ranking_refresh_queue
           (article_id, requested_revision, heuristic_revision, not_before, created_at)
         SELECT id, ?, NULL, MAX(?, COALESCE(ranking_refreshed_at, 0) + ?), ?
         FROM articles WHERE id IN (SELECT value FROM json_each(?))
         ON CONFLICT(article_id) DO UPDATE SET
           requested_revision = MAX(ranking_refresh_queue.requested_revision, excluded.requested_revision),
           not_before = MAX(ranking_refresh_queue.not_before, excluded.not_before)`,
      ).run(
        input.revision,
        input.now,
        RANKING_REFRESH_RATE_LIMIT_MS,
        input.now,
        queueableJson,
      );
      db.prepare(
        `UPDATE articles SET jev_score = NULL, jev_processed_at = NULL, jev_error = '', combined_score = NULL
         WHERE id IN (SELECT value FROM json_each(?))`,
      ).run(queueableJson);
    }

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
    const activeQueueableEnabledIds = queueableEnabledIds.filter(
      (id) => !newlyHiddenSet.has(id),
    );
    if (activeQueueableEnabledIds.length) {
      db.prepare(
        `UPDATE ranking_refresh_queue SET heuristic_revision = ?
         WHERE requested_revision = ? AND article_id IN (SELECT value FROM json_each(?))`,
      ).run(
        input.revision,
        input.revision,
        JSON.stringify(activeQueueableEnabledIds),
      );
    }
    return {
      targetIds: combinedTargets,
      enabledTargetIds: activeEnabledTargetIds,
    };
  };
  const result = db.inTransaction
    ? runTargets()
    : db.transaction(runTargets).immediate();
  if (result.enabledTargetIds.length && input.wakePoller !== false) {
    wakePoller();
  }
  return result;
}

/**
 * Learn explicit feedback and refresh a bounded ranking cohort. The only
 * expensive Jev work is durably queued for the background worker.
 */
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
    const { changedFeatureKeys, deltasByItem } =
      updatePreferenceMemoryFromInteractions(
        articleIds.map((articleId) => ({ articleId, type: input.type })),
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
    return advanceRankingFeedbackRevision(now);
  };
  const revision = db.inTransaction
    ? runMemoryUpdate()
    : db.transaction(runMemoryUpdate).immediate();

  const { targetIds, enabledTargetIds } = refreshCohortTargets({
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
    revision,
    now,
    wakePoller: input.wakePoller,
  });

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
  const revision = db.inTransaction
    ? advanceRankingFeedbackRevision(now)
    : db.transaction(() => advanceRankingFeedbackRevision(now)).immediate();
  const { targetIds, enabledTargetIds } = refreshCohortTargets({
    articleIds,
    changedFeatureKeys: featureKeys,
    visibleArticleIds: input.visibleArticleIds,
    includeFeedSiblings: input.includeFeedSiblings ?? true,
    preserveHiddenArticleIds: input.preserveHiddenArticleIds,
    allowAutoHideReconcileUnhide: input.allowAutoHideReconcileUnhide,
    revision,
    now,
    wakePoller: input.wakePoller,
  });
  return {
    revision,
    refreshedArticleIds: targetIds,
    enabledArticleIds: enabledTargetIds,
  };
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
  const rankingProviderConfigured = isRankingProviderConfigured();
  const aiConfigured = isAiProcessingConfigured();
  // Normally the foreign key removes these with their articles. Clean up
  // leftovers from databases where foreign-key enforcement was disabled so
  // they cannot keep the poller waking on work that can never be processed.
  db.prepare(
    `DELETE FROM ranking_refresh_queue
     WHERE NOT EXISTS (
       SELECT 1 FROM articles a WHERE a.id = ranking_refresh_queue.article_id
     )`,
  ).run();
  const maxQueued = Math.max(1, Math.floor(limit));
  const scanLimit = Math.max(32, maxQueued * 4);
  const ungatedActiveJevCount = rankingProviderConfigured
    ? (db
        .prepare(
          `SELECT COUNT(*) FROM jobs j
           WHERE j.type = 'jev_process'
             AND j.status IN ('queued', 'processing')
             AND NOT EXISTS (
               SELECT 1 FROM jobs crawl
               WHERE crawl.type = 'article_crawl'
                 AND crawl.status IN ('queued', 'processing')
                 AND CASE WHEN json_valid(crawl.payload) = 1
                          THEN json_extract(crawl.payload, '$.articleId') END =
                     CASE WHEN json_valid(j.payload) = 1
                          THEN json_extract(j.payload, '$.articleId') END
             )`,
        )
        .pluck()
        .get() as number)
    : 0;
  const jevQueueAtCapacity =
    rankingProviderConfigured && ungatedActiveJevCount >= 8;
  const rows = db
    .prepare(
      `SELECT article_id, requested_revision, heuristic_revision, not_before, feed_id
       FROM (
         SELECT q.article_id, q.requested_revision, q.heuristic_revision,
                q.not_before, q.created_at, a.feed_id,
                CASE WHEN f.enabled = 0 THEN 0 ELSE 1 END AS disabled_first,
                ROW_NUMBER() OVER (
                  PARTITION BY a.feed_id
                  ORDER BY q.created_at ASC, q.article_id ASC
                ) AS feed_rank
         FROM ranking_refresh_queue q
         JOIN articles a ON a.id = q.article_id
         JOIN feeds f ON f.id = a.feed_id
         WHERE (? = 0 OR f.enabled = 0 OR q.not_before <= ?)
           AND (
             ? = 0
             OR f.enabled = 0
             OR a.cleared_at IS NOT NULL
             OR COALESCE(a.hidden, 0) != 0
             OR COALESCE(a.rejected, 0) != 0
             OR COALESCE(a.thumbs_down, 0) != 0
             OR q.heuristic_revision IS NULL
             OR q.heuristic_revision != q.requested_revision
             OR EXISTS (
               SELECT 1 FROM jobs j_up
               WHERE j_up.type = 'jev_process'
                 AND j_up.status = 'queued'
                 AND CASE WHEN json_valid(j_up.payload) = 1
                          THEN json_extract(j_up.payload, '$.articleId') END = +q.article_id
             )
           )
           AND (
             ? = 0
             OR f.enabled = 0
             OR a.cleared_at IS NOT NULL
             OR COALESCE(a.hidden, 0) != 0
             OR COALESCE(a.rejected, 0) != 0
             OR COALESCE(a.thumbs_down, 0) != 0
             OR q.heuristic_revision IS NULL
             OR q.heuristic_revision != q.requested_revision
             OR (
               NOT EXISTS (
                 SELECT 1 FROM jobs crawl
                 WHERE crawl.type = 'article_crawl'
                   AND crawl.status IN ('queued', 'processing')
                   AND CASE WHEN json_valid(crawl.payload) = 1
                            THEN json_extract(crawl.payload, '$.articleId') END = +q.article_id
               )
               AND NOT ${sqlArticleNeedsEligibleCrawl('a', 'f')}
               AND (? = 0 OR (
                 NOT EXISTS (
                   SELECT 1 FROM jobs ai
                   WHERE ai.type = 'ai_process'
                     AND ai.status IN ('queued', 'processing')
                     AND CASE WHEN json_valid(ai.payload) = 1
                              THEN json_extract(ai.payload, '$.articleId') END = +q.article_id
                 )
                 AND NOT (
                   (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
                   AND (
                     length(strip_html(COALESCE(a.summary, ''))) > 0
                     OR length(strip_html(COALESCE(a.content, ''))) > 0
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM article_ai_metadata am_done
                     WHERE am_done.article_id = a.id
                       AND (
                         (am_done.analysis_status IN ('ready', 'completed') AND am_done.processed_at IS NOT NULL)
                         OR am_done.analysis_status IN ('failed', 'skipped')
                       )
                   )
                   AND (
                     EXISTS (
                       SELECT 1 FROM article_ai_metadata am_tracked
                       WHERE am_tracked.article_id = a.id
                     )
                     OR NOT EXISTS (
                       SELECT 1 FROM jobs ai_done
                       WHERE ai_done.type = 'ai_process'
                         AND CASE WHEN json_valid(ai_done.payload) = 1
                                  THEN json_extract(ai_done.payload, '$.articleId') END = +a.id
                         AND (
                           ai_done.status = 'failed'
                           OR (
                             ai_done.status = 'completed'
                             AND COALESCE(
                               CASE WHEN json_valid(ai_done.result) = 1
                                    THEN json_extract(ai_done.result, '$.skipped') END,
                               0
                             ) != 1
                           )
                         )
                     )
                   )
                 )
               ))
             )
           )
       ) ranked
       ORDER BY ranked.disabled_first ASC,
                ranked.feed_rank ASC,
                ranked.created_at ASC,
                ranked.article_id ASC
       LIMIT ?`,
    )
    .all(
      rankingProviderConfigured ? 1 : 0,
      now,
      jevQueueAtCapacity ? 1 : 0,
      rankingProviderConfigured ? 1 : 0,
      aiConfigured ? 1 : 0,
      scanLimit,
    ) as Array<{
    article_id: string;
    requested_revision: number;
    heuristic_revision: number | null;
    not_before: number;
    feed_id: string;
  }>;
  if (!rows.length) return 0;

  const { enqueueJevProcess, isArticleReadyForRanking } =
    await import('#lib/server/feed/job-queue.ts');

  const activeArticleStmt = db.prepare(
    `SELECT 1 FROM articles a
     JOIN feeds f ON f.id = a.feed_id
     WHERE a.id = ?
       AND f.enabled = 1
       AND a.cleared_at IS NULL
       AND COALESCE(a.hidden, 0) = 0
       AND COALESCE(a.rejected, 0) = 0
       AND COALESCE(a.thumbs_down, 0) = 0`,
  );
  const deleteInactiveQueueStmt = db.prepare(
    'DELETE FROM ranking_refresh_queue WHERE article_id = ? AND requested_revision = ?',
  );
  const readRequestedRevisionStmt = db.prepare(
    'SELECT requested_revision FROM ranking_refresh_queue WHERE article_id = ?',
  );
  const clearJevScoreStmt = db.prepare(
    `UPDATE articles
     SET jev_score = NULL, jev_processed_at = NULL, jev_error = ''
     WHERE id = ?`,
  );
  const updateHeuristicRevisionStmt = db.prepare(
    'UPDATE ranking_refresh_queue SET heuristic_revision = ? WHERE article_id = ? AND requested_revision = ?',
  );
  const readCurrentQueueStmt = db.prepare(
    'SELECT requested_revision, heuristic_revision FROM ranking_refresh_queue WHERE article_id = ?',
  );
  const deleteCompletedQueueStmt = db.prepare(
    'DELETE FROM ranking_refresh_queue WHERE article_id = ? AND requested_revision = ? AND heuristic_revision = ?',
  );
  const hasQueuedJevStmt = db.prepare(
    `SELECT 1 FROM jobs
     WHERE type = 'jev_process'
       AND status = 'queued'
       AND CASE WHEN json_valid(payload) = 1
                THEN json_extract(payload, '$.articleId') END = ?
     LIMIT 1`,
  );

  let queued = 0;
  let hitJevCapacity = jevQueueAtCapacity;
  for (const row of rows) {
    const revision = Number(row.requested_revision || 0);
    const activeArticle = activeArticleStmt.get(row.article_id);
    if (!activeArticle) {
      deleteInactiveQueueStmt.run(row.article_id, revision);
      continue;
    }

    if (
      row.heuristic_revision === null ||
      Number(row.heuristic_revision) !== revision
    ) {
      const transaction = db.transaction(() => {
        const current = readRequestedRevisionStmt.get(row.article_id) as
          { requested_revision: number } | undefined;
        if (!current || Number(current.requested_revision) !== revision)
          return false;
        clearJevScoreStmt.run(row.article_id);
        updateHeuristicScore(row.article_id);
        updateHeuristicRevisionStmt.run(revision, row.article_id, revision);
        return true;
      });
      transaction.immediate();
    }

    const current = readCurrentQueueStmt.get(row.article_id) as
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
      deleteCompletedQueueStmt.run(row.article_id, revision, revision);
      continue;
    }

    if (hitJevCapacity && !hasQueuedJevStmt.get(row.article_id)) {
      continue;
    }

    if (!isArticleReadyForRanking(row.article_id)) {
      continue;
    }

    const job = enqueueJevProcess(row.article_id, {
      feedId: row.feed_id,
      now,
      feedback: true,
    });
    if (!job) {
      hitJevCapacity = true;
      continue;
    }

    const deleted = deleteCompletedQueueStmt.run(
      row.article_id,
      revision,
      revision,
    );
    if (deleted.changes === 1) {
      queued += 1;
      if (queued >= maxQueued) break;
    }
  }
  return queued;
}

/**
 * Queue immediate ranking refreshes for up to the 60-day, 300-row active window
 * from enabled feeds while leaving older unscored active items to backfill.
 */
export function queueActiveWindowRankingRefresh(options: {
  now: number;
  revision: number;
  respectRateLimit: boolean;
}): number {
  const db = getDb();
  const activeCutoff = options.now - RECENT_ARTICLE_WINDOW_MS;
  const result = options.respectRateLimit
    ? db
        .prepare(
          `INSERT INTO ranking_refresh_queue
             (article_id, requested_revision, heuristic_revision, not_before, created_at)
           SELECT
             a.id,
             ?,
             ?,
             MAX(?, COALESCE(a.ranking_refreshed_at, 0) + ?),
             ?
           FROM articles a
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
        .run(
          options.revision,
          options.revision,
          options.now,
          RANKING_REFRESH_RATE_LIMIT_MS,
          options.now,
          activeCutoff,
          RECENT_AFFECTED_SCAN_LIMIT,
        )
    : db
        .prepare(
          `INSERT INTO ranking_refresh_queue
             (article_id, requested_revision, heuristic_revision, not_before, created_at)
           SELECT
             a.id,
             ?,
             ?,
             ?,
             ?
           FROM articles a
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
        .run(
          options.revision,
          options.revision,
          options.now,
          options.now,
          activeCutoff,
          RECENT_AFFECTED_SCAN_LIMIT,
        );
  return result.changes;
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
      const revision = advanceRankingFeedbackRevision(now);

      db.prepare('DELETE FROM ranking_refresh_queue').run();
      db.prepare(
        "DELETE FROM jobs WHERE type = 'jev_process' AND status != 'processing'",
      ).run();

      const reconciled = interactionsCleared
        ? {
            unhiddenArticleIds: [] as string[],
            remainingAutoHiddenIds: [] as string[],
          }
        : reconcileAutoHiddenArticlesWithDetails({
            skipHeuristicUpdate: true,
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
           SET jev_score = NULL,
               jev_processed_at = NULL,
               jev_error = '',
               heuristic_score = computed.next_heuristic_score,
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

        if (hasPreferences) {
          applyPreferenceModelToArticles(
            recentCandidateRows.map((row) => row.id),
            { skipHeuristicUpdate: true, now, db },
          );
        }

        const savedArticles = db
          .prepare(
            `SELECT id FROM articles
             WHERE saved = 1
               AND COALESCE(hidden, 0) = 0
               AND COALESCE(thumbs_down, 0) = 0
               AND COALESCE(rejected, 0) = 0`,
          )
          .all() as Array<{ id: string }>;

        const personalizedScores = calculateHeuristicScoresForArticles(
          [
            ...recentCandidateRows.map((row) => row.id),
            ...savedArticles.map((row) => row.id),
            ...extraUnhiddenIds,
            ...reconciled.remainingAutoHiddenIds,
          ],
          { interactionsCleared, now, db },
        );
        const overridesJson = JSON.stringify(
          Object.fromEntries(personalizedScores),
        );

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
             SET jev_score = NULL,
                 jev_processed_at = NULL,
                 jev_error = '',
                 heuristic_score = computed.next_heuristic_score,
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
             SET jev_score = NULL,
                 jev_processed_at = NULL,
                 jev_error = '',
                 heuristic_score = computed.next_heuristic_score,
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

      const activeCount = queueActiveWindowRankingRefresh({
        now,
        revision,
        respectRateLimit: true,
      });

      let extraQueuedCount = 0;
      if (!interactionsCleared && extraUnhiddenIds.length > 0) {
        const extraRows = db
          .prepare(
            `SELECT a.id FROM articles a
             JOIN feeds f ON f.id = a.feed_id
             WHERE a.id IN (SELECT value FROM json_each(?))
               AND f.enabled = 1
               AND a.cleared_at IS NULL
               AND COALESCE(a.hidden, 0) = 0
               AND COALESCE(a.thumbs_down, 0) = 0
               AND COALESCE(a.rejected, 0) = 0
               AND NOT EXISTS (
                 SELECT 1 FROM ranking_refresh_queue q WHERE q.article_id = a.id
               )`,
          )
          .all(JSON.stringify(extraUnhiddenIds)) as Array<{ id: string }>;
        if (extraRows.length > 0) {
          const extraJson = JSON.stringify(extraRows.map((row) => row.id));
          extraQueuedCount = db
            .prepare(
              `INSERT INTO ranking_refresh_queue
                 (article_id, requested_revision, heuristic_revision, not_before, created_at)
               SELECT
                 a.id,
                 ?,
                 ?,
                 MAX(?, COALESCE(a.ranking_refreshed_at, 0) + ?),
                 ?
               FROM articles a
               WHERE a.id IN (SELECT value FROM json_each(?))
               ON CONFLICT(article_id) DO NOTHING`,
            )
            .run(
              revision,
              revision,
              now,
              RANKING_REFRESH_RATE_LIMIT_MS,
              now,
              extraJson,
            ).changes;
        }
      }

      return { revision, articleCount: activeCount + extraQueuedCount };
    })
    .immediate();
  if (result.articleCount > 0) wakePoller();
  return result;
}
