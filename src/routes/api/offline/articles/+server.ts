import { createHash } from 'node:crypto';
import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { WeeklyDigestResult } from '#lib/digest-types.ts';
import {
  DEFAULT_OFFLINE_LIMITS,
  type OfflineArticle,
  type OfflineDigest,
} from '#lib/offline/types.ts';
import {
  buildOptionalHideReasonExpression,
  buildRecoveryHideReasonExpression,
  getServerStateWatermark,
  resolveFilterRuleAttributionForArticles,
  type FilterRuleAttribution,
} from '#lib/server/article-state.ts';
import { attachUserTagsToArticles } from '#lib/server/article-tags.ts';
import { getDb } from '#lib/server/db/index.ts';
import { getCachedOfflineDigests } from '#lib/server/digest.ts';
import {
  buildHistoryVisibleWhereClause,
  buildPureHideOnOpenWhereClause,
  readOrderExpression,
} from '#lib/server/history.ts';
import { ARTICLE_CRAWL_JOB_TYPE } from '#lib/server/feed/job-queue.ts';
import { resolveAutoHideAttributionForArticles } from '#lib/server/preferences.ts';
import {
  buildFeedDiversityCte,
  chronologicalOrderByClause,
  diversifiedOrderByClause,
  diversifiedScoreExpression,
  rankingScoreExpression,
  savedOrderByClause,
} from '#lib/server/ranking.ts';
import { readingTimeSelectExpression } from '#lib/server/reading-time.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import {
  captureStateSnapshot,
  verifyClientStateAnchor,
} from '#lib/server/state-revision.ts';
import { safeFeedSiteUrl } from '#lib/utils/article-links.ts';
import { normalizeBcp47Tag } from '#lib/utils/language.ts';
import type { AutoHideAttributionFeature } from '#lib/utils/preference-format.ts';

const SAVED_ARTICLE_LIMIT = DEFAULT_OFFLINE_LIMITS.savedArticles;
const RECOVERY_ARTICLE_LIMIT = DEFAULT_OFFLINE_LIMITS.recoveryArticles;
const BRIEFING_READ_ARTICLE_LIMIT = 25;
const BRIEFING_CANDIDATE_ID_LIMIT = 80;
const HISTORY_ARTICLE_LIMIT = 50;
const MAX_SUMMARY_CHARS = 3000;
const MAX_BODY_CHARS = 30_000;
const MAX_TARGETED_IDS = 50;
const MAX_TARGETED_BODY_CHARS = 512 * 1024;
const TIME_DECAYED_KEYS = new Set([
  'offline_base_rank_score',
  'offline_rank_score',
  'contribution',
]);
function buildOfflineUnreadVisibleWhere(referenceTimeMs: number): string {
  const safeNow = Math.trunc(referenceTimeMs);
  return `
  a.read = 0 AND f.enabled = 1
  AND COALESCE(f.hide_globally, 0) = 0
  AND (f.snoozed_until IS NULL OR f.snoozed_until <= ${safeNow})
  AND (a.snoozed_until IS NULL OR a.snoozed_until <= ${safeNow})
  AND COALESCE(a.hidden, 0) = 0
  AND COALESCE(a.rejected, 0) = 0
  AND COALESCE(a.thumbs_down, 0) = 0
  AND a.cleared_at IS NULL
`;
}

function normalizeOfflineSummarySlice(
  value: string | null | undefined,
): string {
  if (typeof value !== 'string' || !value) return '';
  if (value.length < MAX_SUMMARY_CHARS) return value;
  let cleaned = value;
  const lastCharCode = cleaned.charCodeAt(cleaned.length - 1);
  if (lastCharCode >= 0xd800 && lastCharCode <= 0xdbff) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned.replace(/&[#a-zA-Z0-9]{0,31}$/, '');
}

function normalizeOfflineArticleRow<T extends OfflineArticle>(
  row: T,
  attributionByArticleId?: ReadonlyMap<string, AutoHideAttributionFeature[]>,
  filterRuleInfoByArticleId?: ReadonlyMap<string, FilterRuleAttribution>,
): T {
  const matchedFeatures =
    row.hide_reason === 'preference_model'
      ? attributionByArticleId?.get(row.id)
      : undefined;
  const filterRuleInfo =
    row.hide_reason === 'filter_rule'
      ? filterRuleInfoByArticleId?.get(row.id)
      : undefined;
  return {
    ...row,
    summary: normalizeOfflineSummarySlice(row.summary),
    language: normalizeBcp47Tag(row.language),
    feed_language: normalizeBcp47Tag(row.feed_language),
    feed_site_url: safeFeedSiteUrl(row.feed_site_url),
    ...(matchedFeatures && matchedFeatures.length > 0
      ? { matched_features: matchedFeatures }
      : {}),
    ...(filterRuleInfo?.matchedRule
      ? {
          filter_rule_match: filterRuleInfo.matchedRule,
          ...(filterRuleInfo.ruleType
            ? { filter_rule_type: filterRuleInfo.ruleType }
            : {}),
          ...(filterRuleInfo.ruleScope
            ? { filter_rule_scope: filterRuleInfo.ruleScope }
            : {}),
        }
      : {}),
  };
}

function collectArticleIdsByHideReason(
  hideReason: OfflineArticle['hide_reason'],
  ...groups: ReadonlyArray<
    ReadonlyArray<Pick<OfflineArticle, 'id' | 'hide_reason'>>
  >
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const row of group) {
      if (row.hide_reason !== hideReason || !row.id || seen.has(row.id)) {
        continue;
      }
      seen.add(row.id);
      ids.push(row.id);
    }
  }
  return ids;
}

function collectPreferenceModelArticleIds(
  ...groups: ReadonlyArray<
    ReadonlyArray<Pick<OfflineArticle, 'id' | 'hide_reason'>>
  >
): string[] {
  return collectArticleIdsByHideReason('preference_model', ...groups);
}

function collectFilterRuleArticleIds(
  ...groups: ReadonlyArray<
    ReadonlyArray<Pick<OfflineArticle, 'id' | 'hide_reason'>>
  >
): string[] {
  return collectArticleIdsByHideReason('filter_rule', ...groups);
}

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  Pragma: 'no-cache',
  Vary: 'Cookie',
} as const;

function collectBriefingCandidateArticleIds(
  digests: OfflineDigest[],
): string[] {
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const addId = (id: unknown) => {
    if (typeof id !== 'string') return;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    orderedIds.push(trimmed);
  };

  for (const digest of digests) {
    if (
      !digest.payload ||
      typeof digest.payload !== 'object' ||
      Array.isArray(digest.payload)
    ) {
      continue;
    }
    const payload = digest.payload as Partial<WeeklyDigestResult>;
    const featuredStories = [
      ...(payload.briefing?.topSignal ?? []),
      ...(payload.briefing?.worthYourTime ?? []),
      ...(payload.briefing?.whatChanged ?? []),
      ...(payload.topStories ?? []),
      ...(payload.missedStories ?? []),
    ];
    for (const story of featuredStories) {
      addId(story?.article?.id);
      if (orderedIds.length >= BRIEFING_CANDIDATE_ID_LIMIT) return orderedIds;
    }
    for (const theme of payload.themes ?? []) {
      for (const article of (theme?.articles ?? []).slice(0, 3)) {
        addId(article?.id);
        if (orderedIds.length >= BRIEFING_CANDIDATE_ID_LIMIT) return orderedIds;
      }
    }
  }

  for (const digest of digests) {
    if (
      !digest.payload ||
      typeof digest.payload !== 'object' ||
      Array.isArray(digest.payload)
    ) {
      continue;
    }
    const payload = digest.payload as Partial<WeeklyDigestResult>;
    for (const article of payload.allArticles ?? []) {
      addId(article?.id);
      if (orderedIds.length >= BRIEFING_CANDIDATE_ID_LIMIT) return orderedIds;
    }
  }

  return orderedIds;
}

export const GET: RequestHandler = async ({ locals, request, url }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');

  const db = getDb();
  const clientAnchor =
    request?.headers?.get('x-offline-state-anchor') ??
    url?.searchParams?.get('stateAnchor') ??
    url?.searchParams?.get('anchor');
  const optionalHideReasonExpr = buildOptionalHideReasonExpression('a');
  const recoveryHideReasonExpr = buildRecoveryHideReasonExpression('a');
  const stateChangedExpr = 'COALESCE(a.hidden_at, a.rejected_at, a.fetched_at)';
  const rejectedExpr =
    'CASE WHEN COALESCE(a.rejected, 0) = 1 OR COALESCE(a.thumbs_down, 0) = 1 THEN 1 ELSE 0 END';
  const readingTimeExpr = readingTimeSelectExpression(db, 'a');
  const baseColumns = `a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author,
                   substr(COALESCE(NULLIF(TRIM(am.summary), ''), a.summary, ''), 1, ${MAX_SUMMARY_CHARS}) AS summary,
                   CASE WHEN length(a.content) <= ? THEN a.content END AS content,
                   a.body_origin,
                   ${readingTimeExpr},
                   a.image_url, a.enclosure_url, a.enclosure_type, a.enclosure_kind, a.enclosure_length,
                   a.enclosure_duration_seconds,
                   a.language, a.categories, a.note, a.note_updated_at, a.published_at, a.fetched_at, a.snoozed_until, a.updated_at,
                   a.read, a.read_at, a.saved, a.saved_at,
                   a.hidden, (${rejectedExpr}) AS rejected, a.thumbs_up, a.boosted, a.thumbs_down, a.cleared_at,
                   a.heuristic_score, a.combined_score,
                   a.reading_progress_ratio, a.reading_checkpoint_heading_id,
                   a.reading_checkpoint_heading_text, a.reading_checkpoint_updated_at,
                   f.title AS feed_title, f.url AS feed_url,
                   f.site_url AS feed_site_url, f.category AS feed_category,
                   f.language AS feed_language,
                   f.open_mode AS feed_open_mode, f.enabled AS feed_enabled,
                   f.hide_globally AS feed_hide_globally,
                   f.snoozed_until AS feed_snoozed_until`;
  const aiSummaryJoin = `LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'`;
  const referenceTimeMs = Date.now();
  const offlineUnreadVisibleWhere =
    buildOfflineUnreadVisibleWhere(referenceTimeMs);
  const scoreExpr = rankingScoreExpression('a', referenceTimeMs);
  const savedArticles = db
    .prepare(
      `SELECT ${baseColumns},
              (${optionalHideReasonExpr}) AS hide_reason,
              CASE WHEN ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END AS hide_on_open,
              CASE
                WHEN a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1
                THEN ${stateChangedExpr}
                ELSE NULL
              END AS state_changed_at,
              (${scoreExpr}) AS offline_base_rank_score,
              (${scoreExpr}) AS offline_rank_score
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       ${aiSummaryJoin}
       WHERE a.saved = 1
       ORDER BY ${savedOrderByClause('a')}
       LIMIT ?`,
    )
    .all(MAX_BODY_CHARS, SAVED_ARTICLE_LIMIT) as OfflineArticle[];
  const eligibleSavedUnreadRows = savedArticles.filter(
    (row) =>
      row.read != null &&
      Number(row.read) === 0 &&
      Number(row.feed_enabled ?? 0) === 1 &&
      Number(row.feed_hide_globally ?? 0) === 0 &&
      (row.feed_snoozed_until == null ||
        Number(row.feed_snoozed_until) <= referenceTimeMs) &&
      (row.snoozed_until == null ||
        Number(row.snoozed_until) <= referenceTimeMs) &&
      Number(row.hidden ?? 0) === 0 &&
      Number(row.rejected ?? 0) === 0 &&
      Number(row.thumbs_down ?? 0) === 0 &&
      row.cleared_at == null,
  );
  const eligibleSavedUnreadIds = eligibleSavedUnreadRows.map((row) =>
    String(row.id),
  );
  const savedArticleIds =
    savedArticles.length < SAVED_ARTICLE_LIMIT
      ? savedArticles.map((row) => String(row.id))
      : (
          db
            .prepare(
              `SELECT a.id
               FROM articles a
               JOIN feeds f ON f.id = a.feed_id
               WHERE a.saved = 1
               ORDER BY ${savedOrderByClause('a')}`,
            )
            .all() as Array<{ id: string }>
        ).map((row) => String(row.id));

  const digests = getCachedOfflineDigests(DEFAULT_OFFLINE_LIMITS.digests);
  const candidateBriefingIds = collectBriefingCandidateArticleIds(digests);

  let briefingReadArticles: OfflineArticle[] = [];
  if (candidateBriefingIds.length > 0) {
    const placeholders = candidateBriefingIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT ${baseColumns},
                (${optionalHideReasonExpr}) AS hide_reason,
                CASE WHEN ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END AS hide_on_open,
                CASE
                  WHEN a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1
                  THEN ${stateChangedExpr}
                  ELSE NULL
                END AS state_changed_at,
                (${scoreExpr}) AS offline_base_rank_score,
                (${scoreExpr}) AS offline_rank_score
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         ${aiSummaryJoin}
         WHERE a.id IN (${placeholders})
          AND a.saved = 0
          AND a.read = 1
          AND f.enabled = 1
          AND COALESCE(f.hide_globally, 0) = 0
          AND (f.snoozed_until IS NULL OR f.snoozed_until <= ?)
          AND (a.snoozed_until IS NULL OR a.snoozed_until <= ?)
          AND (COALESCE(a.hidden, 0) = 0 OR ${buildPureHideOnOpenWhereClause('a')})
          AND COALESCE(a.rejected, 0) = 0
          AND COALESCE(a.thumbs_down, 0) = 0
          AND a.cleared_at IS NULL`,
      )
      .all(
        MAX_BODY_CHARS,
        ...candidateBriefingIds,
        referenceTimeMs,
        referenceTimeMs,
      ) as OfflineArticle[];
    const priorityMap = new Map(
      candidateBriefingIds.map((id, idx) => [id, idx]),
    );
    briefingReadArticles = rows
      .sort(
        (left, right) =>
          (priorityMap.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
          (priorityMap.get(right.id) ?? Number.MAX_SAFE_INTEGER),
      )
      .slice(0, BRIEFING_READ_ARTICLE_LIMIT);
  }

  const unreadLimit = Math.max(
    0,
    DEFAULT_OFFLINE_LIMITS.articles - briefingReadArticles.length,
  );
  let unreadArticles: OfflineArticle[] = [];
  if (unreadLimit > 0 && eligibleSavedUnreadIds.length === 0) {
    const unreadDiversityCte = buildFeedDiversityCte(
      offlineUnreadVisibleWhere,
      {
        partitionBy: 'a.feed_id',
        referenceTimeMs,
      },
    );
    unreadArticles = db
      .prepare(
        `WITH ${unreadDiversityCte},
         ranked_unread AS (
           SELECT r.id, r.published_at, r.fetched_at,
                  r.rank_score AS offline_base_rank_score,
                  ${diversifiedScoreExpression('r')} AS offline_rank_score
           FROM ranked_article_ids r
           JOIN articles a ON a.id = r.id
           WHERE a.saved = 0
           ORDER BY ${diversifiedOrderByClause('r')}
           LIMIT ?
         )
         SELECT ${baseColumns},
                NULL AS hide_reason,
                0 AS hide_on_open,
                r.offline_base_rank_score AS offline_base_rank_score,
                r.offline_rank_score AS offline_rank_score
         FROM ranked_unread r
         JOIN articles a ON a.id = r.id
         JOIN feeds f ON f.id = a.feed_id
         ${aiSummaryJoin}
         ORDER BY r.offline_rank_score DESC,
                  ${chronologicalOrderByClause('newest', 'r')}`,
      )
      .all(unreadLimit, MAX_BODY_CHARS) as OfflineArticle[];
  } else if (eligibleSavedUnreadIds.length > 0) {
    const savedScoreById = new Map<string, number>();
    if (unreadLimit > 0) {
      const unreadDiversityCte = buildFeedDiversityCte(
        offlineUnreadVisibleWhere,
        {
          partitionBy: 'a.feed_id',
          referenceTimeMs,
        },
      );
      const combinedRows = db
        .prepare(
          `WITH ${unreadDiversityCte},
           ranked_unread AS (
             SELECT r.id,
                    ${diversifiedScoreExpression('r')} AS offline_rank_score
             FROM ranked_article_ids r
             JOIN articles a ON a.id = r.id
             WHERE a.saved = 0
             ORDER BY ${diversifiedOrderByClause('r')}
             LIMIT ?
           )
           SELECT 'unread' AS row_kind,
                  r.id,
                  r.offline_rank_score
           FROM ranked_unread r
           UNION ALL
           SELECT 'saved' AS row_kind,
                  r.id,
                  ${diversifiedScoreExpression('r')} AS offline_rank_score
           FROM ranked_article_ids r
           WHERE r.id IN (SELECT value FROM json_each(?))`,
        )
        .all(unreadLimit, JSON.stringify(eligibleSavedUnreadIds)) as Array<{
        row_kind: 'unread' | 'saved';
        id: string;
        offline_rank_score: number;
      }>;

      const unreadOrder = new Map<string, number>();
      const unreadScoreById = new Map<string, number>();
      const unreadIds: string[] = [];
      for (const row of combinedRows) {
        if (row.row_kind === 'unread') {
          unreadOrder.set(row.id, unreadIds.length);
          unreadScoreById.set(row.id, row.offline_rank_score);
          unreadIds.push(row.id);
        } else {
          savedScoreById.set(row.id, row.offline_rank_score);
        }
      }

      if (unreadIds.length > 0) {
        const hydratedUnread = db
          .prepare(
            `SELECT ${baseColumns},
                    NULL AS hide_reason,
                    0 AS hide_on_open,
                    (${scoreExpr}) AS offline_base_rank_score
             FROM articles a
             JOIN feeds f ON f.id = a.feed_id
             ${aiSummaryJoin}
             WHERE a.id IN (SELECT value FROM json_each(?))`,
          )
          .all(MAX_BODY_CHARS, JSON.stringify(unreadIds)) as OfflineArticle[];
        unreadArticles = hydratedUnread
          .map((row) => ({
            ...row,
            offline_rank_score:
              unreadScoreById.get(row.id) ?? row.offline_rank_score,
          }))
          .sort(
            (left, right) =>
              (unreadOrder.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
              (unreadOrder.get(right.id) ?? Number.MAX_SAFE_INTEGER),
          );
      }
    } else {
      const eligibleSavedFeedIds = [
        ...new Set(
          eligibleSavedUnreadRows
            .map((row) => row.feed_id)
            .filter(
              (feedId): feedId is string =>
                typeof feedId === 'string' && feedId.length > 0,
            ),
        ),
      ];
      if (eligibleSavedFeedIds.length > 0) {
        const scopedSavedDiversityCte = buildFeedDiversityCte(
          `${offlineUnreadVisibleWhere} AND a.feed_id IN (SELECT value FROM json_each(?))`,
          {
            partitionBy: 'a.feed_id',
            referenceTimeMs,
          },
        );
        const savedScoreRows = db
          .prepare(
            `WITH ${scopedSavedDiversityCte}
             SELECT r.id,
                    ${diversifiedScoreExpression('r')} AS offline_rank_score
             FROM ranked_article_ids r
             WHERE r.id IN (SELECT value FROM json_each(?))`,
          )
          .all(
            JSON.stringify(eligibleSavedFeedIds),
            JSON.stringify(eligibleSavedUnreadIds),
          ) as Array<{ id: string; offline_rank_score: number }>;
        for (const row of savedScoreRows) {
          savedScoreById.set(row.id, row.offline_rank_score);
        }
      }
    }

    for (const row of savedArticles) {
      const diversifiedScore = savedScoreById.get(String(row.id));
      if (diversifiedScore !== undefined) {
        row.offline_rank_score = diversifiedScore;
      }
    }
  }

  const articles = [...unreadArticles, ...briefingReadArticles];

  const historyOrder = readOrderExpression('a');
  const historyArticles = db
    .prepare(
      `SELECT ${baseColumns},
              CASE WHEN a.hidden = 1 THEN 'hide_on_open' ELSE NULL END AS hide_reason,
              CASE WHEN a.hidden = 1 THEN 1 ELSE 0 END AS hide_on_open,
              (${scoreExpr}) AS offline_base_rank_score,
              (${scoreExpr}) AS offline_rank_score
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       ${aiSummaryJoin}
       WHERE ${buildHistoryVisibleWhereClause('a')}
       ORDER BY ${historyOrder} DESC, a.id DESC
       LIMIT ?`,
    )
    .all(MAX_BODY_CHARS, HISTORY_ARTICLE_LIMIT) as OfflineArticle[];

  // Stream over idx_articles_recovery_uncleared_order using two co-routine legs
  // (actionable items first, then hide_on_open fallback) so SQLite stops early
  // without a full-table TEMP B-TREE sort and loads 30KB bodies only for the top 100 IDs.
  const recoveryArticles = db
    .prepare(
      `WITH top_recovery AS (
         SELECT id, hide_reason, state_changed_at
         FROM (
           SELECT id, hide_reason, state_changed_at
           FROM (
             SELECT a.id,
                    (${recoveryHideReasonExpr}) AS hide_reason,
                    ${stateChangedExpr} AS state_changed_at
             FROM articles a
             WHERE a.cleared_at IS NULL
               AND (a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)
               AND a.saved = 0
             ORDER BY ${stateChangedExpr} DESC, a.id DESC
             LIMIT -1 OFFSET 0
           )
           WHERE hide_reason != 'hide_on_open'
           LIMIT ?
         )
         UNION ALL
         SELECT id, hide_reason, state_changed_at
         FROM (
           SELECT id, hide_reason, state_changed_at
           FROM (
             SELECT a.id,
                    (${recoveryHideReasonExpr}) AS hide_reason,
                    ${stateChangedExpr} AS state_changed_at
             FROM articles a
             WHERE a.cleared_at IS NULL
               AND (a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)
               AND a.saved = 0
               AND a.hidden = 1
               AND COALESCE(a.rejected, 0) = 0
               AND COALESCE(a.thumbs_down, 0) = 0
             ORDER BY ${stateChangedExpr} DESC, a.id DESC
             LIMIT -1 OFFSET 0
           )
           WHERE hide_reason = 'hide_on_open'
           LIMIT ?
         )
         LIMIT ?
       )
       SELECT ${baseColumns},
              r.hide_reason AS hide_reason,
              CASE WHEN r.hide_reason = 'hide_on_open' THEN 1 ELSE 0 END AS hide_on_open,
              r.state_changed_at AS state_changed_at,
              (${scoreExpr}) AS offline_base_rank_score,
              (${scoreExpr}) AS offline_rank_score
       FROM top_recovery r
       CROSS JOIN articles a ON a.id = r.id
       CROSS JOIN feeds f ON f.id = a.feed_id
       ${aiSummaryJoin}`,
    )
    .all(
      RECOVERY_ARTICLE_LIMIT,
      RECOVERY_ARTICLE_LIMIT,
      RECOVERY_ARTICLE_LIMIT,
      MAX_BODY_CHARS,
    ) as OfflineArticle[];

  const preferenceHiddenIds = collectPreferenceModelArticleIds(
    articles,
    savedArticles,
    historyArticles,
    recoveryArticles,
  );
  const attributionByArticleId =
    preferenceHiddenIds.length > 0
      ? resolveAutoHideAttributionForArticles(db, preferenceHiddenIds)
      : undefined;
  const filterRuleHiddenIds = collectFilterRuleArticleIds(
    articles,
    savedArticles,
    historyArticles,
    recoveryArticles,
  );
  const filterRuleInfoByArticleId =
    filterRuleHiddenIds.length > 0
      ? resolveFilterRuleAttributionForArticles(db, filterRuleHiddenIds)
      : undefined;

  const stateSnapshot = captureStateSnapshot(db, Date.now());
  const snapshotAt = stateSnapshot.snapshotAt;
  const serverRevision = stateSnapshot.revision;
  const serverStateAt = getServerStateWatermark();
  const stateAnchorPresent = verifyClientStateAnchor(clientAnchor, db);

  const snapshot = {
    articles: attachUserTagsToArticles(
      articles.map((row) =>
        normalizeOfflineArticleRow(
          row,
          attributionByArticleId,
          filterRuleInfoByArticleId,
        ),
      ),
      db,
    ),
    savedArticles: attachUserTagsToArticles(
      savedArticles.map((row) =>
        normalizeOfflineArticleRow(
          row,
          attributionByArticleId,
          filterRuleInfoByArticleId,
        ),
      ),
      db,
    ),
    savedArticleIds,
    historyArticles: attachUserTagsToArticles(
      historyArticles.map((row) =>
        normalizeOfflineArticleRow(
          row,
          attributionByArticleId,
          filterRuleInfoByArticleId,
        ),
      ),
      db,
    ),
    digests,
    recoveryArticles: attachUserTagsToArticles(
      recoveryArticles.map((row) =>
        normalizeOfflineArticleRow(
          row,
          attributionByArticleId,
          filterRuleInfoByArticleId,
        ),
      ),
      db,
    ),
    serverStateAt,
    serverRevision,
    stateLineageId: stateSnapshot.stateLineageId,
    stateHistoryAnchor: stateSnapshot.historyAnchor,
  };
  // The capture timestamp and the client's anchor check are request metadata.
  // Rank scores and attribution contributions decay continuously, so hashing
  // them would change the tag between requests on an unchanged database. Rank
  // order, stored scores and every other field are hashed; the day bucket
  // bounds how old the cached decayed values can get.
  const etag = `W/"${createHash('sha256')
    .update(String(Math.floor(referenceTimeMs / 86_400_000)))
    .update(
      JSON.stringify(snapshot, (key, value: unknown) =>
        TIME_DECAYED_KEYS.has(key) ? undefined : value,
      ),
    )
    .digest('hex')}"`;
  const headers = { ...NO_STORE_HEADERS, ETag: etag };
  const candidates = request?.headers.get('if-none-match')?.split(',') ?? [];
  if (
    stateAnchorPresent !== false &&
    candidates.some((tag) => {
      const candidate = tag.trim();
      return (
        candidate === '*' || candidate.replace(/^W\//, '') === etag.slice(2)
      );
    })
  ) {
    return new Response(null, { status: 304, headers });
  }

  return Response.json(
    {
      ...snapshot,
      snapshotAt,
      ...(stateAnchorPresent !== undefined ? { stateAnchorPresent } : {}),
    },
    { headers },
  );
};

export const POST: RequestHandler = async ({ locals, request }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');

  const body = await readJsonObject(request);
  const clientAnchor =
    typeof body?.stateHistoryAnchor === 'string'
      ? body.stateHistoryAnchor
      : request?.headers?.get('x-offline-state-anchor');
  const rawIds = Array.isArray(body?.ids) ? body.ids : [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawIds) {
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      entry.length > 128 ||
      seen.has(entry)
    ) {
      continue;
    }
    seen.add(entry);
    ids.push(entry);
    if (ids.length >= MAX_TARGETED_IDS) break;
  }

  const db = getDb();
  const stateSnapshot = captureStateSnapshot(db);
  const serverStateAt = getServerStateWatermark();
  const stateAnchorPresent = verifyClientStateAnchor(clientAnchor, db);
  const stateMeta = {
    serverStateAt,
    serverRevision: stateSnapshot.revision,
    stateLineageId: stateSnapshot.stateLineageId,
    stateHistoryAnchor: stateSnapshot.historyAnchor,
    ...(stateAnchorPresent !== undefined ? { stateAnchorPresent } : {}),
  };

  if (ids.length === 0) {
    return Response.json(
      { articles: [], ...stateMeta },
      { headers: NO_STORE_HEADERS },
    );
  }

  const hideReasonExpr = buildOptionalHideReasonExpression('a');
  const scoreExpr = rankingScoreExpression('a', stateSnapshot.snapshotAt);
  const postOfflineUnreadVisibleWhere = buildOfflineUnreadVisibleWhere(
    stateSnapshot.snapshotAt,
  );
  const postUnreadDiversityCte = buildFeedDiversityCte(
    `a.feed_id IN (SELECT feed_id FROM requested_unread_feeds) AND ${postOfflineUnreadVisibleWhere}`,
    {
      partitionBy: 'a.feed_id',
      referenceTimeMs: stateSnapshot.snapshotAt,
    },
  );
  const rows = db
    .prepare(
      `WITH requested_ids AS (
         SELECT value AS id FROM json_each(?)
       ),
       requested_unread_feeds AS (
         SELECT DISTINCT a.feed_id
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE a.id IN (SELECT id FROM requested_ids)
           AND ${postOfflineUnreadVisibleWhere}
       ),
       ${postUnreadDiversityCte}
       SELECT a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author,
              substr(COALESCE(NULLIF(TRIM(am.summary), ''), a.summary, ''), 1, ${MAX_SUMMARY_CHARS}) AS summary,
              CASE WHEN length(a.content) <= ? THEN a.content END AS content,
              a.body_origin,
              ${readingTimeSelectExpression(db, 'a')},
              a.image_url, a.enclosure_url, a.enclosure_type, a.enclosure_kind, a.enclosure_length,
              a.enclosure_duration_seconds,
              a.language, a.categories, a.note, a.note_updated_at, a.published_at, a.fetched_at, a.snoozed_until,
              a.read, a.read_at, a.saved, a.saved_at,
              a.hidden, a.rejected, a.thumbs_up, a.boosted, a.thumbs_down, a.cleared_at,
              (${hideReasonExpr}) AS hide_reason,
              CASE WHEN ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END AS hide_on_open,
              CASE WHEN a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1 THEN COALESCE(a.hidden_at, a.rejected_at, a.fetched_at) ELSE NULL END AS state_changed_at,
              a.heuristic_score, a.combined_score,
              a.reading_progress_ratio, a.reading_checkpoint_heading_id,
              a.reading_checkpoint_heading_text, a.reading_checkpoint_updated_at,
              (${scoreExpr}) AS offline_base_rank_score,
              CASE
                WHEN r.id IS NOT NULL THEN ${diversifiedScoreExpression('r')}
                ELSE (${scoreExpr})
              END AS offline_rank_score,
              f.title AS feed_title, f.url AS feed_url,
              f.site_url AS feed_site_url, f.category AS feed_category,
              f.language AS feed_language,
              f.open_mode AS feed_open_mode,
              f.enabled AS feed_enabled,
              f.hide_globally AS feed_hide_globally,
              f.snoozed_until AS feed_snoozed_until,
              (
                SELECT CASE
                  WHEN j.status IN ('queued', 'processing') THEN 'pending'
                  WHEN j.status = 'failed' THEN 'failed'
                  ELSE 'idle'
                END
                FROM jobs j
                WHERE j.type = ?
                  AND CASE WHEN json_valid(j.payload) = 1
                           THEN json_extract(j.payload, '$.articleId') END = a.id
                ORDER BY CASE WHEN j.status IN ('processing', 'queued') THEN 0 ELSE 1 END ASC,
                         COALESCE(j.completed_at, j.created_at) DESC,
                         j.rowid DESC
                LIMIT 1
              ) AS crawl_status
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
       LEFT JOIN ranked_article_ids r ON r.id = a.id
       WHERE a.id IN (SELECT id FROM requested_ids)`,
    )
    .all(
      JSON.stringify(ids),
      MAX_TARGETED_BODY_CHARS,
      ARTICLE_CRAWL_JOB_TYPE,
    ) as Array<
    OfflineArticle & { crawl_status?: 'pending' | 'failed' | 'idle' | null }
  >;

  const preferenceHiddenIds = collectPreferenceModelArticleIds(rows);
  const attributionByArticleId =
    preferenceHiddenIds.length > 0
      ? resolveAutoHideAttributionForArticles(db, preferenceHiddenIds)
      : undefined;
  const filterRuleHiddenIds = collectFilterRuleArticleIds(rows);
  const filterRuleInfoByArticleId =
    filterRuleHiddenIds.length > 0
      ? resolveFilterRuleAttributionForArticles(db, filterRuleHiddenIds)
      : undefined;

  const articles = attachUserTagsToArticles(
    rows.map((row) => ({
      ...normalizeOfflineArticleRow(
        row,
        attributionByArticleId,
        filterRuleInfoByArticleId,
      ),
      crawl_status: row.crawl_status ?? 'idle',
    })),
    db,
  );

  return Response.json(
    { articles, ...stateMeta },
    { headers: NO_STORE_HEADERS },
  );
};
