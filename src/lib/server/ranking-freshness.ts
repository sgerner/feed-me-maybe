import crypto from 'node:crypto';
import { getDb } from '#lib/server/db/index.ts';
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
         SELECT MAX(
           MAX(
             timestamp,
             CASE
               WHEN json_type(
                 CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
                 '$.undone_at'
               ) IN ('integer', 'real') THEN CAST(
                 json_extract(
                   CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
                   '$.undone_at'
                 ) AS INTEGER
               )
               ELSE 0
             END
           )
         ) AS ts
         FROM user_interactions
         WHERE interaction_type IN (
           'open', 'read', 'unread', 'save', 'unsave', 'hide', 'unhide',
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
           AND COALESCE(
             json_extract(
               CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
               '$.training_reset_at'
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

/**
 * Batch-refresh reader-profile ranking state across mutated articles in a
 * single revision bump and batched queue/score pass.
 */
export function refreshRankingAfterProfileMutations(
  articleIds: string[],
  options: { wakePoller?: boolean } = {},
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
    updateHeuristicScores(existingIds);
    if (enabledIds.length > 0) {
      db.prepare(
        `UPDATE ranking_refresh_queue
         SET heuristic_revision = ?
         WHERE requested_revision = ? AND article_id IN (SELECT value FROM json_each(?))`,
      ).run(revision, revision, JSON.stringify(enabledIds));
    }
    return revision;
  };

  const revision = db.inTransaction
    ? runRefresh()
    : db.transaction(runRefresh).immediate();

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
  allowAutoHideReconcileUnhide?: boolean;
  allowAutoHideEvaluate?: boolean;
  preserveHiddenArticleIds?: Iterable<string>;
  revision: number;
  now: number;
  wakePoller?: boolean;
}): { targetIds: string[]; enabledTargetIds: string[] } {
  const db = getDb();
  const interactedSet = new Set(input.articleIds);
  const runTargets = () => {
    const reconciled = input.changedFeatureKeys.length
      ? reconcileAutoHiddenArticlesWithDetails({
          featureKeys: input.changedFeatureKeys,
          excludeArticleIds: input.preserveHiddenArticleIds,
          allowUnhide: input.allowAutoHideReconcileUnhide !== false,
          skipHeuristicUpdate: true,
        })
      : { unhiddenArticleIds: [], remainingAutoHiddenIds: [] };

    const baseTargets = getFeedbackTargets(
      input.articleIds,
      normalizeIds(input.visibleArticleIds, VISIBLE_ARTICLE_LIMIT),
      input.changedFeatureKeys,
      input.includeFeedSiblings,
      input.now,
    );

    const newlyAutoHidden = new Set<string>();
    if (input.allowAutoHideEvaluate) {
      const evalCandidateSet = new Set<string>(
        baseTargets.filter((id) => !interactedSet.has(id)),
      );
      if (input.changedFeatureKeys.length > 0) {
        const recentCutoff = input.now - RECENT_ARTICLE_WINDOW_MS;
        const recentUnreadRows = db
          .prepare(
            `SELECT a.id FROM articles a
             JOIN feeds f ON f.id = a.feed_id
             WHERE f.enabled = 1
               AND COALESCE(a.read, 0) = 0
               AND COALESCE(a.saved, 0) = 0
               AND COALESCE(a.hidden, 0) = 0
               AND COALESCE(a.rejected, 0) = 0
               AND COALESCE(a.thumbs_up, 0) = 0
               AND COALESCE(a.thumbs_down, 0) = 0
               AND a.cleared_at IS NULL
               AND a.fetched_at >= ?
             ORDER BY a.fetched_at DESC, a.id DESC
             LIMIT ?`,
          )
          .all(recentCutoff, RECENT_AFFECTED_SCAN_LIMIT) as Array<{
          id: string;
        }>;
        const featureSet = new Set(input.changedFeatureKeys);
        const unreadIds = recentUnreadRows
          .map((row) => row.id)
          .filter((id) => !interactedSet.has(id));
        const unreadFeatures = getPreferenceFeatureKeysForArticles(unreadIds);
        for (const id of unreadIds) {
          if (
            [...(unreadFeatures.get(id) || [])].some((key) =>
              featureSet.has(key),
            )
          ) {
            evalCandidateSet.add(id);
          }
        }
      }
      if (evalCandidateSet.size > 0) {
        for (const hiddenId of applyPreferenceModelToArticles(
          [...evalCandidateSet],
          { skipHeuristicUpdate: true },
        )) {
          newlyAutoHidden.add(hiddenId);
        }
      }
    }

    const allTargetIds = [
      ...new Set([
        ...baseTargets,
        ...reconciled.unhiddenArticleIds,
        ...reconciled.remainingAutoHiddenIds,
        ...newlyAutoHidden,
      ]),
    ];

    const queueCandidateIds = [
      ...new Set([
        ...baseTargets.filter((id) => !newlyAutoHidden.has(id)),
        ...reconciled.unhiddenArticleIds,
      ]),
    ];
    const enabledQueueRows = queueCandidateIds.length
      ? (db
          .prepare(
            `SELECT a.id FROM articles a
             JOIN feeds f ON f.id = a.feed_id
             WHERE f.enabled = 1
               AND (
                 a.id IN (SELECT value FROM json_each(?))
                 OR (
                   COALESCE(a.hidden, 0) = 0
                   AND COALESCE(a.rejected, 0) = 0
                   AND COALESCE(a.thumbs_down, 0) = 0
                 )
               )
               AND a.id IN (SELECT value FROM json_each(?))`,
          )
          .all(
            JSON.stringify(input.articleIds),
            JSON.stringify(queueCandidateIds),
          ) as Array<{ id: string }>)
      : [];
    const enabledSet = new Set(enabledQueueRows.map((row) => row.id));
    const enabledTargetIds = queueCandidateIds.filter((id) =>
      enabledSet.has(id),
    );

    if (enabledTargetIds.length) {
      const enabledJson = JSON.stringify(enabledTargetIds);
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
        enabledJson,
      );
      db.prepare(
        `UPDATE articles SET jev_score = NULL, jev_processed_at = NULL, jev_error = '', combined_score = NULL
         WHERE id IN (SELECT value FROM json_each(?))`,
      ).run(enabledJson);
    }
    updateHeuristicScores(allTargetIds);
    if (enabledTargetIds.length) {
      db.prepare(
        `UPDATE ranking_refresh_queue SET heuristic_revision = ?
         WHERE requested_revision = ? AND article_id IN (SELECT value FROM json_each(?))`,
      ).run(input.revision, input.revision, JSON.stringify(enabledTargetIds));
    }
    return { targetIds: allTargetIds, enabledTargetIds };
  };
  const outcome = db.inTransaction
    ? runTargets()
    : db.transaction(runTargets).immediate();
  if (outcome.enabledTargetIds.length && input.wakePoller !== false) {
    wakePoller();
  }
  return outcome;
}

/**
 * Learn explicit or implicit feedback and refresh a bounded ranking cohort.
 * Expensive Jev work is durably queued for the background worker.
 */
export function refreshRankingAfterFeedback(input: {
  articleIds: string[];
  type: FeedbackType;
  visibleArticleIds?: unknown;
  interactionAlreadyRecorded?: boolean;
  existingInteractionId?: string;
  operationId?: string;
  idempotencyKey?: string;
  queuedAt?: number;
  extraFeatureKeys?: string[];
  includeFeedSiblings?: boolean;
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
      if (input.existingInteractionId && articleIds.length === 1) {
        const preferenceDeltas = deltasByItem[0] || [];
        db.prepare(
          'UPDATE user_interactions SET timestamp = ?, metadata = ? WHERE id = ?',
        ).run(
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
          input.existingInteractionId,
        );
      } else {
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
                ...(input.operationId
                  ? { operation_id: input.operationId }
                  : {}),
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
    allowAutoHideReconcileUnhide:
      input.type !== 'thumbs_down' && input.type !== 'hide',
    allowAutoHideEvaluate:
      input.type === 'thumbs_down' || input.type === 'hide',
    preserveHiddenArticleIds: articleIds,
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
    allowAutoHideReconcileUnhide: true,
    allowAutoHideEvaluate: true,
    preserveHiddenArticleIds: articleIds,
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
    extraPersonalizedArticleIds?: string[];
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

      const hasPreferences = Boolean(
        db.prepare('SELECT 1 FROM user_preference_memory LIMIT 1').get(),
      );

      let unhiddenArticleIds: string[] = [];
      let remainingAutoHiddenIds: string[] = [];
      let newlyHiddenRecentIds: string[] = [];
      if (!interactionsCleared) {
        const reconciled = reconcileAutoHiddenArticlesWithDetails({
          skipHeuristicUpdate: true,
        });
        unhiddenArticleIds = reconciled.unhiddenArticleIds;
        remainingAutoHiddenIds = reconciled.remainingAutoHiddenIds;

        if (hasPreferences) {
          const eligibleRecentRows = db
            .prepare(
              `SELECT a.id FROM articles a
               JOIN feeds f ON f.id = a.feed_id
               WHERE a.fetched_at >= ?
                 AND f.enabled = 1
                 AND a.cleared_at IS NULL
                 AND COALESCE(a.read, 0) = 0
                 AND COALESCE(a.saved, 0) = 0
                 AND COALESCE(a.hidden, 0) = 0
                 AND COALESCE(a.thumbs_down, 0) = 0
                 AND COALESCE(a.rejected, 0) = 0
                 AND COALESCE(a.thumbs_up, 0) = 0
               ORDER BY a.fetched_at DESC, a.id DESC
               LIMIT ?`,
            )
            .all(activeCutoff, RECENT_AFFECTED_SCAN_LIMIT) as Array<{
            id: string;
          }>;
          if (eligibleRecentRows.length > 0) {
            newlyHiddenRecentIds = [
              ...applyPreferenceModelToArticles(
                eligibleRecentRows.map((row) => row.id),
                { skipHeuristicUpdate: true },
              ),
            ];
          }
        }
      }

      if (interactionsCleared && !hasPreferences) {
        // After reset_training clears preferences and resets training state,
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
        const recentArticles = db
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
            ...recentArticles.map((row) => row.id),
            ...savedArticles.map((row) => row.id),
            ...unhiddenArticleIds,
            ...remainingAutoHiddenIds,
            ...newlyHiddenRecentIds,
            ...(options.extraPersonalizedArticleIds || []),
          ],
          { interactionsCleared },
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
                     AND COALESCE(json_extract(
                       CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                       '$.undone_at'
                     ), 0) = 0
                     AND COALESCE(json_extract(
                       CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                       '$.training_reset_at'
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

      let articleCount = queueActiveWindowRankingRefresh({
        now,
        revision,
        respectRateLimit: true,
      });

      if (unhiddenArticleIds.length > 0) {
        const extraQueued = db
          .prepare(
            `INSERT OR IGNORE INTO ranking_refresh_queue
               (article_id, requested_revision, heuristic_revision, not_before, created_at)
             SELECT
               a.id,
               ?,
               ?,
               MAX(?, COALESCE(a.ranking_refreshed_at, 0) + ?),
               ?
             FROM articles a
             JOIN feeds f ON f.id = a.feed_id
             WHERE a.id IN (SELECT value FROM json_each(?))
               AND f.enabled = 1
               AND a.cleared_at IS NULL
               AND COALESCE(a.hidden, 0) = 0
               AND COALESCE(a.thumbs_down, 0) = 0
               AND COALESCE(a.rejected, 0) = 0`,
          )
          .run(
            revision,
            revision,
            now,
            RANKING_REFRESH_RATE_LIMIT_MS,
            now,
            JSON.stringify(unhiddenArticleIds),
          );
        articleCount += extraQueued.changes;
      }

      return { revision, articleCount };
    })
    .immediate();
  if (result.articleCount > 0) wakePoller();
  return result;
}
