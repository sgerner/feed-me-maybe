import crypto from 'node:crypto';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  getPreferenceFeatureKeysForArticles,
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

  const aiConfigured = isAiProcessingConfigured();
  const recentCutoff = now - RECENT_ARTICLE_WINDOW_MS;
  const unscoredRows = db
    .prepare(
      `SELECT a.id FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
         AND a.cleared_at IS NULL
         AND a.jev_score IS NULL
         AND COALESCE(a.hidden, 0) = 0
         AND COALESCE(a.rejected, 0) = 0
         AND COALESCE(a.thumbs_down, 0) = 0
         AND a.fetched_at >= ?
         AND NOT EXISTS (
           SELECT 1 FROM jobs crawl
           WHERE crawl.type = 'article_crawl'
             AND crawl.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(crawl.payload) = 1
                      THEN json_extract(crawl.payload, '$.articleId') END = +a.id
         )
         AND NOT (
           COALESCE(f.fetch_full_text, 0) = 1
           AND TRIM(COALESCE(NULLIF(TRIM(a.external_url), ''), a.url, '')) != ''
           AND (
             length(strip_html(COALESCE(a.content, ''))) <= length(strip_html(COALESCE(a.summary, '')))
             OR (
               length(strip_html(COALESCE(a.summary, ''))) = 0
               AND length(strip_html(COALESCE(a.content, ''))) < 400
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM jobs crawl_done
             WHERE crawl_done.type = 'article_crawl'
               AND CASE WHEN json_valid(crawl_done.payload) = 1
                        THEN json_extract(crawl_done.payload, '$.articleId') END = +a.id
               AND (
                 crawl_done.status = 'failed'
                 OR (
                   crawl_done.status = 'completed'
                   AND COALESCE(
                     CASE WHEN json_valid(crawl_done.result) = 1
                          THEN json_extract(crawl_done.result, '$.status') END,
                     ''
                   ) != 'skipped'
                 )
               )
           )
         )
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
                 OR (
                   am_pending.analysis_status = 'ready'
                   AND am_pending.processed_at IS NULL
                 )
               )
               AND (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
               AND (
                 length(strip_html(COALESCE(a.summary, ''))) > 0
                 OR length(strip_html(COALESCE(a.content, ''))) > 0
               )
           )
           AND (
             NOT EXISTS (
               SELECT 1 FROM jobs ai_wave
               WHERE ai_wave.type = 'ai_process'
                 AND ai_wave.status IN ('queued', 'processing')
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
                     (am_done.analysis_status = 'ready' AND am_done.processed_at IS NOT NULL)
                     OR am_done.analysis_status IN ('failed', 'skipped')
                   )
               )
               AND NOT EXISTS (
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
       WHERE a.id = ? AND f.enabled = 1 AND a.cleared_at IS NULL`,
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
export function refreshRankingAfterProfileMutation(
  articleId: string,
  options: { wakePoller?: boolean } = {},
): void {
  refreshRankingAfterProfileMutations([articleId], options);
}

function refreshCohortTargets(input: {
  articleIds: string[];
  changedFeatureKeys: string[];
  visibleArticleIds?: unknown;
  includeFeedSiblings: boolean;
  revision: number;
  now: number;
  wakePoller?: boolean;
}): { targetIds: string[]; enabledTargetIds: string[] } {
  const db = getDb();
  const targetIds = getFeedbackTargets(
    input.articleIds,
    normalizeIds(input.visibleArticleIds, VISIBLE_ARTICLE_LIMIT),
    input.changedFeatureKeys,
    input.includeFeedSiblings,
    input.now,
  );
  const enabledTargetIds = getExistingIds(targetIds, true);
  const runTargets = () => {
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
    updateHeuristicScores(targetIds);
    if (enabledTargetIds.length) {
      db.prepare(
        `UPDATE ranking_refresh_queue SET heuristic_revision = ?
         WHERE requested_revision = ? AND article_id IN (SELECT value FROM json_each(?))`,
      ).run(input.revision, input.revision, JSON.stringify(enabledTargetIds));
    }
  };
  if (db.inTransaction) {
    runTargets();
  } else {
    db.transaction(runTargets).immediate();
  }
  if (enabledTargetIds.length && input.wakePoller !== false) wakePoller();
  return { targetIds, enabledTargetIds };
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
    return learnedFeatures.size
      ? advanceRankingFeedbackRevision(now)
      : getRankingFeedbackRevision();
  };
  const revision = db.inTransaction
    ? runMemoryUpdate()
    : db.transaction(runMemoryUpdate).immediate();

  if (!learnedFeatures.size) {
    if (input.type === 'boost') {
      return refreshRankingAfterProfileMutations(articleIds, {
        wakePoller: input.wakePoller,
      });
    }
    updateHeuristicScores(articleIds);
    return {
      revision,
      refreshedArticleIds: articleIds,
      enabledArticleIds: [],
    };
  }

  const { targetIds, enabledTargetIds } = refreshCohortTargets({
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
  if (!featureKeys.length && !input.includeFeedSiblings) {
    updateHeuristicScores(articleIds);
    return {
      revision: getRankingFeedbackRevision(),
      refreshedArticleIds: articleIds,
      enabledArticleIds: [],
    };
  }

  const revision = db.inTransaction
    ? advanceRankingFeedbackRevision(now)
    : db.transaction(() => advanceRankingFeedbackRevision(now)).immediate();
  const { targetIds, enabledTargetIds } = refreshCohortTargets({
    articleIds,
    changedFeatureKeys: featureKeys,
    visibleArticleIds: input.visibleArticleIds,
    includeFeedSiblings: Boolean(input.includeFeedSiblings),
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
  const hasAny = db
    .prepare('SELECT 1 FROM ranking_refresh_queue LIMIT 1')
    .get();
  if (!hasAny) return 0;

  const { isRankingProviderConfigured } = await import('#lib/server/ai/jev.ts');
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
                  ORDER BY q.not_before ASC, q.created_at ASC, q.article_id ASC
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
             f.enabled = 0
             OR (
               NOT EXISTS (
                 SELECT 1 FROM jobs crawl
                 WHERE crawl.type = 'article_crawl'
                   AND crawl.status IN ('queued', 'processing')
                   AND CASE WHEN json_valid(crawl.payload) = 1
                            THEN json_extract(crawl.payload, '$.articleId') END = +q.article_id
               )
               AND (
                 ? = 0
                 OR NOT (
                   COALESCE(f.fetch_full_text, 0) = 1
                   AND TRIM(COALESCE(NULLIF(TRIM(a.external_url), ''), a.url, '')) != ''
                   AND (
                     length(strip_html(COALESCE(a.content, ''))) <= length(strip_html(COALESCE(a.summary, '')))
                     OR (
                       length(strip_html(COALESCE(a.summary, ''))) = 0
                       AND length(strip_html(COALESCE(a.content, ''))) < 400
                     )
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM jobs crawl_done
                     WHERE crawl_done.type = 'article_crawl'
                       AND CASE WHEN json_valid(crawl_done.payload) = 1
                                THEN json_extract(crawl_done.payload, '$.articleId') END = +a.id
                       AND (
                         crawl_done.status = 'failed'
                         OR (
                           crawl_done.status = 'completed'
                           AND COALESCE(
                             CASE WHEN json_valid(crawl_done.result) = 1
                                  THEN json_extract(crawl_done.result, '$.status') END,
                             ''
                           ) != 'skipped'
                         )
                       )
                   )
                 )
               )
               AND (? = 0 OR (
                 NOT EXISTS (
                   SELECT 1 FROM jobs ai
                   WHERE ai.type = 'ai_process'
                     AND ai.status IN ('queued', 'processing')
                     AND CASE WHEN json_valid(ai.payload) = 1
                              THEN json_extract(ai.payload, '$.articleId') END = +q.article_id
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM article_ai_metadata am_pending
                   WHERE am_pending.article_id = a.id
                     AND (
                       am_pending.analysis_status = 'pending'
                       OR (
                         am_pending.analysis_status = 'ready'
                         AND am_pending.processed_at IS NULL
                       )
                     )
                     AND (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
                     AND (
                       length(strip_html(COALESCE(a.summary, ''))) > 0
                       OR length(strip_html(COALESCE(a.content, ''))) > 0
                     )
                 )
                 AND (
                   NOT EXISTS (
                     SELECT 1 FROM jobs ai_wave
                     WHERE ai_wave.type = 'ai_process'
                       AND ai_wave.status IN ('queued', 'processing')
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
                           (am_done.analysis_status = 'ready' AND am_done.processed_at IS NOT NULL)
                           OR am_done.analysis_status IN ('failed', 'skipped')
                         )
                     )
                     AND NOT EXISTS (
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

  const {
    canEnqueueRankingRefreshJevJob,
    enqueueJevProcess,
    isArticleReadyForRanking,
  } = await import('#lib/server/feed/job-queue.ts');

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

    if (!canEnqueueRankingRefreshJevJob(row.article_id, row.feed_id, db)) {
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
      db.prepare(
        `UPDATE articles AS a
         SET heuristic_score = MAX(0, MIN(100,
           50 + (a.read * 2) + (a.saved * 10) + (a.thumbs_up * 25) -
           (a.thumbs_down * 20) - CASE WHEN (
             SELECT
               ui.interaction_type
             FROM user_interactions ui
             WHERE ui.article_id = a.id
               AND ui.interaction_type IN ('hide', 'unhide', 'restore')
               AND (ui.interaction_type != 'hide' OR json_extract(
                 CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                 '$.auto'
               ) IS NULL)
               AND COALESCE(json_extract(
                 CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                 '$.undone_at'
               ), 0) = 0
             ORDER BY ui.timestamp DESC, ui.rowid DESC
             LIMIT 1
           ) = 'hide' THEN 10 ELSE 0 END
         ))`,
      ).run();
      db.prepare(
        `UPDATE articles AS a
         SET combined_score = CASE
           WHEN EXISTS (
             SELECT 1 FROM article_ai_metadata am
             WHERE am.article_id = a.id AND am.analysis_status = 'ready'
           ) THEN ROUND(MAX(0, MIN(100,
             COALESCE(a.heuristic_score, 50) * 0.6 +
             (
               COALESCE((SELECT ai_relevance_score FROM article_ai_metadata WHERE article_id = a.id), 0) * 0.7 +
               COALESCE((SELECT quality_score FROM article_ai_metadata WHERE article_id = a.id), 0) * 0.2 +
               COALESCE((SELECT novelty_score FROM article_ai_metadata WHERE article_id = a.id), 0) * 0.1
             ) * 40
           )))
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
