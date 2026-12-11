import crypto from 'node:crypto';
import { error } from '@sveltejs/kit';
import type Database from 'better-sqlite3';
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
} from '#lib/server/article-state.ts';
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
  diversifiedOrderByClause,
  diversifiedScoreExpression,
  rankingScoreExpression,
  savedOrderByClause,
} from '#lib/server/ranking.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import {
  captureStateSnapshot,
  verifyClientStateAnchor,
  type StateSnapshot,
} from '#lib/server/state-revision.ts';
import { safeFeedSiteUrl } from '#lib/utils/article-links.ts';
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
const OFFLINE_UNREAD_VISIBLE_WHERE = `
  a.read = 0 AND f.enabled = 1
  AND COALESCE(a.hidden, 0) = 0
  AND COALESCE(a.rejected, 0) = 0
  AND COALESCE(a.thumbs_down, 0) = 0
  AND a.cleared_at IS NULL
`;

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
): T {
  const matchedFeatures =
    row.hide_reason === 'preference_model'
      ? attributionByArticleId?.get(row.id)
      : undefined;
  return {
    ...row,
    summary: normalizeOfflineSummarySlice(row.summary),
    feed_site_url: safeFeedSiteUrl(row.feed_site_url),
    ...(matchedFeatures && matchedFeatures.length > 0
      ? { matched_features: matchedFeatures }
      : {}),
  };
}

function collectPreferenceModelArticleIds(
  ...groups: ReadonlyArray<
    ReadonlyArray<Pick<OfflineArticle, 'id' | 'hide_reason'>>
  >
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const row of group) {
      if (
        row.hide_reason !== 'preference_model' ||
        !row.id ||
        seen.has(row.id)
      ) {
        continue;
      }
      seen.add(row.id);
      ids.push(row.id);
    }
  }
  return ids;
}

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  Pragma: 'no-cache',
  Vary: 'Cookie',
} as const;

const GET_SNAPSHOT_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  Pragma: 'no-cache',
  Vary: 'Cookie, If-None-Match',
} as const;

function normalizeEntityTag(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

function ifNoneMatchMatches(
  headerValue: string | null | undefined,
  etag: string,
): boolean {
  if (!headerValue) return false;
  const target = normalizeEntityTag(etag);
  if (!target) return false;
  for (const candidate of headerValue.split(',')) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (trimmed === '*' || normalizeEntityTag(trimmed) === target) {
      return true;
    }
  }
  return false;
}

const RECENCY_BUCKET_24H_MS = 86_400_000;
const RECENCY_BUCKET_72H_MS = 259_200_000;
const RECENCY_BUCKET_7D_MS = 604_800_000;

function recencyBucket(
  publishedAt: number | null | undefined,
  referenceTimeMs: number,
): number {
  if (typeof publishedAt !== 'number' || !Number.isFinite(publishedAt)) {
    return 0;
  }
  const nowSecMs = Math.floor(referenceTimeMs / 1000) * 1000;
  if (publishedAt >= nowSecMs - RECENCY_BUCKET_24H_MS) return 3;
  if (publishedAt >= nowSecMs - RECENCY_BUCKET_72H_MS) return 2;
  if (publishedAt >= nowSecMs - RECENCY_BUCKET_7D_MS) return 1;
  return 0;
}

interface SnapshotOrderProjection {
  unreadOrder: string[];
  briefingOrder: string[];
  savedChronOrder: string[];
  savedRankedOrder: string[];
  combinedUnreadOrder: string[];
}

function computeOfflineSnapshotEtag(
  db: Database.Database,
  stateSnapshot: StateSnapshot,
  projection: SnapshotOrderProjection,
): string {
  const articleStats = db
    .prepare(
      `SELECT
         COUNT(*) AS article_count,
         COALESCE(MAX(updated_at), 0) AS max_updated_at,
         COALESCE(SUM(updated_at), 0) AS sum_updated_at,
         COALESCE(MAX(fetched_at), 0) AS max_fetched_at
       FROM articles`,
    )
    .get() as
    | {
        article_count: number | null;
        max_updated_at: number | null;
        sum_updated_at: number | null;
        max_fetched_at: number | null;
      }
    | undefined;

  const metaStats = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM feeds) AS feed_count,
         COALESCE((SELECT MAX(updated_at) FROM feeds), 0) AS max_feed_updated_at,
         (SELECT COUNT(*) FROM article_ai_metadata WHERE analysis_status = 'ready') AS ai_ready_count,
         COALESCE(
           (SELECT MAX(COALESCE(processed_at, created_at))
            FROM article_ai_metadata
            WHERE analysis_status = 'ready'),
           0
         ) AS max_ai_ts,
         (SELECT COUNT(*)
          FROM app_settings
          WHERE key = 'weekly_digest_cache'
             OR key LIKE 'weekly_digest_cache:%'
             OR key = 'calm_daily_briefing_history') AS digest_count,
         COALESCE(
           (SELECT MAX(updated_at)
            FROM app_settings
            WHERE key = 'weekly_digest_cache'
               OR key LIKE 'weekly_digest_cache:%'
               OR key = 'calm_daily_briefing_history'),
           0
         ) AS max_digest_updated_at`,
    )
    .get() as
    | {
        feed_count: number | null;
        max_feed_updated_at: number | null;
        ai_ready_count: number | null;
        max_ai_ts: number | null;
        digest_count: number | null;
        max_digest_updated_at: number | null;
      }
    | undefined;

  const fingerprint = [
    stateSnapshot.stateLineageId,
    stateSnapshot.revision,
    stateSnapshot.scoreWatermark,
    stateSnapshot.historyAnchor ?? '',
    articleStats?.article_count ?? 0,
    articleStats?.max_updated_at ?? 0,
    articleStats?.sum_updated_at ?? 0,
    articleStats?.max_fetched_at ?? 0,
    metaStats?.feed_count ?? 0,
    metaStats?.max_feed_updated_at ?? 0,
    metaStats?.ai_ready_count ?? 0,
    metaStats?.max_ai_ts ?? 0,
    metaStats?.digest_count ?? 0,
    metaStats?.max_digest_updated_at ?? 0,
    projection.unreadOrder.join(','),
    projection.briefingOrder.join(','),
    projection.savedChronOrder.join(','),
    projection.savedRankedOrder.join(','),
    projection.combinedUnreadOrder.join(','),
  ].join('|');

  const digest = crypto
    .createHash('sha256')
    .update(fingerprint)
    .digest('hex')
    .slice(0, 32);
  return `W/"${digest}"`;
}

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
  const ifNoneMatch = request?.headers?.get('if-none-match');
  const referenceTimeMs = Date.now();
  const stateSnapshot = captureStateSnapshot(db, referenceTimeMs);
  const stateAnchorPresent = verifyClientStateAnchor(clientAnchor, db);

  const scoreExpr = rankingScoreExpression('a', referenceTimeMs);
  const unreadDiversityCte = buildFeedDiversityCte(
    OFFLINE_UNREAD_VISIBLE_WHERE,
    {
      partitionBy: 'a.feed_id',
      referenceTimeMs,
    },
  );

  const digests = getCachedOfflineDigests(DEFAULT_OFFLINE_LIMITS.digests);
  const candidateBriefingIds = collectBriefingCandidateArticleIds(digests);

  let selectedBriefingReadRows: Array<{
    id: string;
    published_at: number | null;
  }> = [];
  if (candidateBriefingIds.length > 0) {
    const placeholders = candidateBriefingIds.map(() => '?').join(', ');
    const candidateRows = db
      .prepare(
        `SELECT a.id, a.published_at
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE a.id IN (${placeholders})
          AND a.saved = 0
          AND a.read = 1
          AND f.enabled = 1
          AND (COALESCE(a.hidden, 0) = 0 OR ${buildPureHideOnOpenWhereClause('a')})
          AND COALESCE(a.rejected, 0) = 0
          AND COALESCE(a.thumbs_down, 0) = 0
          AND a.cleared_at IS NULL`,
      )
      .all(...candidateBriefingIds) as Array<{
      id: string;
      published_at: number | null;
    }>;
    const priorityMap = new Map(
      candidateBriefingIds.map((id, idx) => [id, idx]),
    );
    selectedBriefingReadRows = candidateRows
      .sort(
        (left, right) =>
          (priorityMap.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
          (priorityMap.get(right.id) ?? Number.MAX_SAFE_INTEGER),
      )
      .slice(0, BRIEFING_READ_ARTICLE_LIMIT);
  }

  const unreadLimit = Math.max(
    0,
    DEFAULT_OFFLINE_LIMITS.articles - selectedBriefingReadRows.length,
  );

  const savedProjectionRows = db
    .prepare(
      `SELECT a.id, a.feed_id, a.published_at, a.fetched_at,
              a.read, f.enabled AS feed_enabled,
              a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
              COALESCE(a.saved_at, a.updated_at, a.fetched_at) AS saved_ts,
              (${scoreExpr}) AS offline_base_rank_score,
              (${scoreExpr}) AS offline_rank_score,
              0 AS is_ranked_unread
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.saved = 1
       ORDER BY ${savedOrderByClause('a')}
       LIMIT ?`,
    )
    .all(SAVED_ARTICLE_LIMIT) as Array<{
    id: string;
    feed_id: string | null;
    published_at: number | null;
    fetched_at: number | null;
    read: number | null;
    feed_enabled: number | null;
    hidden: number | null;
    rejected: number | null;
    thumbs_down: number | null;
    cleared_at: number | null;
    saved_ts: number | null;
    offline_base_rank_score: number;
    offline_rank_score: number;
    is_ranked_unread: number;
  }>;

  const eligibleSavedUnreadRows = savedProjectionRows.filter(
    (row) =>
      row.read != null &&
      Number(row.read) === 0 &&
      Number(row.feed_enabled ?? 0) === 1 &&
      Number(row.hidden ?? 0) === 0 &&
      Number(row.rejected ?? 0) === 0 &&
      Number(row.thumbs_down ?? 0) === 0 &&
      row.cleared_at == null,
  );
  const eligibleSavedUnreadIds = eligibleSavedUnreadRows.map((row) =>
    String(row.id),
  );

  let rankedUnreadRows: Array<{
    id: string;
    published_at: number | null;
    fetched_at: number | null;
    offline_base_rank_score: number;
    offline_rank_score: number;
  }> = [];

  if (unreadLimit > 0 && eligibleSavedUnreadIds.length === 0) {
    rankedUnreadRows = db
      .prepare(
        `WITH ${unreadDiversityCte}
         SELECT r.id, r.published_at, r.fetched_at,
                r.rank_score AS offline_base_rank_score,
                ${diversifiedScoreExpression('r')} AS offline_rank_score
         FROM ranked_article_ids r
         JOIN articles a ON a.id = r.id
         WHERE a.saved = 0
         ORDER BY ${diversifiedOrderByClause('r')}
         LIMIT ?`,
      )
      .all(unreadLimit) as Array<{
      id: string;
      published_at: number | null;
      fetched_at: number | null;
      offline_base_rank_score: number;
      offline_rank_score: number;
    }>;
  } else if (eligibleSavedUnreadIds.length > 0) {
    const savedScoreById = new Map<string, number>();
    if (unreadLimit > 0) {
      const combinedRows = db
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
           SELECT 'unread' AS row_kind,
                  r.id,
                  r.published_at,
                  r.fetched_at,
                  r.offline_base_rank_score,
                  r.offline_rank_score
           FROM ranked_unread r
           UNION ALL
           SELECT 'saved' AS row_kind,
                  r.id,
                  NULL AS published_at,
                  NULL AS fetched_at,
                  r.rank_score AS offline_base_rank_score,
                  ${diversifiedScoreExpression('r')} AS offline_rank_score
           FROM ranked_article_ids r
           WHERE r.id IN (SELECT value FROM json_each(?))`,
        )
        .all(unreadLimit, JSON.stringify(eligibleSavedUnreadIds)) as Array<{
        row_kind: 'unread' | 'saved';
        id: string;
        published_at: number | null;
        fetched_at: number | null;
        offline_base_rank_score: number;
        offline_rank_score: number;
      }>;
      for (const row of combinedRows) {
        if (row.row_kind === 'unread') {
          rankedUnreadRows.push({
            id: row.id,
            published_at: row.published_at,
            fetched_at: row.fetched_at,
            offline_base_rank_score: row.offline_base_rank_score,
            offline_rank_score: row.offline_rank_score,
          });
        } else {
          savedScoreById.set(row.id, row.offline_rank_score);
        }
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
          `${OFFLINE_UNREAD_VISIBLE_WHERE} AND a.feed_id IN (SELECT value FROM json_each(?))`,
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

    for (const row of savedProjectionRows) {
      const diversifiedScore = savedScoreById.get(String(row.id));
      if (diversifiedScore !== undefined) {
        row.offline_rank_score = diversifiedScore;
        row.is_ranked_unread = 1;
      }
    }
  }

  const savedRankedOrder = [...savedProjectionRows]
    .sort(
      (left, right) =>
        right.offline_rank_score - left.offline_rank_score ||
        (right.saved_ts ?? 0) - (left.saved_ts ?? 0) ||
        (left.id < right.id ? 1 : left.id > right.id ? -1 : 0),
    )
    .map((row) => row.id);

  const combinedUnreadOrder = [
    ...rankedUnreadRows,
    ...savedProjectionRows.filter((row) => row.is_ranked_unread === 1),
  ]
    .sort(
      (left, right) =>
        right.offline_rank_score - left.offline_rank_score ||
        (right.published_at ?? right.fetched_at ?? 0) -
          (left.published_at ?? left.fetched_at ?? 0) ||
        (left.id < right.id ? 1 : left.id > right.id ? -1 : 0),
    )
    .map((row) => row.id);

  const etag = computeOfflineSnapshotEtag(db, stateSnapshot, {
    unreadOrder: rankedUnreadRows.map(
      (row) => `${row.id}:${recencyBucket(row.published_at, referenceTimeMs)}`,
    ),
    briefingOrder: selectedBriefingReadRows.map(
      (row) => `${row.id}:${recencyBucket(row.published_at, referenceTimeMs)}`,
    ),
    savedChronOrder: savedProjectionRows.map(
      (row) => `${row.id}:${recencyBucket(row.published_at, referenceTimeMs)}`,
    ),
    savedRankedOrder,
    combinedUnreadOrder,
  });

  if (stateAnchorPresent !== false && ifNoneMatchMatches(ifNoneMatch, etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        ...GET_SNAPSHOT_HEADERS,
        ETag: etag,
      },
    });
  }

  const optionalHideReasonExpr = buildOptionalHideReasonExpression('a');
  const recoveryHideReasonExpr = buildRecoveryHideReasonExpression('a');
  const stateChangedExpr = 'COALESCE(a.hidden_at, a.rejected_at, a.fetched_at)';
  const rejectedExpr =
    'CASE WHEN COALESCE(a.rejected, 0) = 1 OR COALESCE(a.thumbs_down, 0) = 1 THEN 1 ELSE 0 END';
  const baseColumns = `a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author,
                   substr(COALESCE(NULLIF(TRIM(am.summary), ''), a.summary, ''), 1, ${MAX_SUMMARY_CHARS}) AS summary,
                   CASE WHEN length(a.content) <= ? THEN a.content END AS content,
                   a.body_origin,
                   a.image_url, a.categories, a.published_at, a.fetched_at, a.updated_at,
                   a.read, a.read_at, a.saved, a.saved_at,
                   a.hidden, (${rejectedExpr}) AS rejected, a.thumbs_up, a.boosted, a.thumbs_down, a.cleared_at,
                   a.heuristic_score, a.combined_score,
                   a.reading_progress_ratio, a.reading_checkpoint_heading_id,
                   a.reading_checkpoint_heading_text, a.reading_checkpoint_updated_at,
                   f.title AS feed_title, f.url AS feed_url,
                   f.site_url AS feed_site_url, f.category AS feed_category,
                   f.open_mode AS feed_open_mode, f.enabled AS feed_enabled`;
  const aiSummaryJoin = `LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'`;
  const savedArticles: OfflineArticle[] = [];
  if (savedProjectionRows.length > 0) {
    const savedRows = db
      .prepare(
        `SELECT ${baseColumns},
                (${optionalHideReasonExpr}) AS hide_reason,
                CASE WHEN ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END AS hide_on_open,
                CASE
                  WHEN a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1
                  THEN ${stateChangedExpr}
                  ELSE NULL
                END AS state_changed_at
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         ${aiSummaryJoin}
         WHERE a.id IN (SELECT value FROM json_each(?))`,
      )
      .all(
        MAX_BODY_CHARS,
        JSON.stringify(savedProjectionRows.map((row) => row.id)),
      ) as OfflineArticle[];
    const savedById = new Map(savedRows.map((row) => [row.id, row]));
    for (const proj of savedProjectionRows) {
      const hydrated = savedById.get(proj.id);
      if (hydrated) {
        savedArticles.push({
          ...hydrated,
          offline_base_rank_score: proj.offline_base_rank_score,
          offline_rank_score: proj.offline_rank_score,
        });
      }
    }
  }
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

  let briefingReadArticles: OfflineArticle[] = [];
  if (selectedBriefingReadRows.length > 0) {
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
         WHERE a.id IN (SELECT value FROM json_each(?))`,
      )
      .all(
        MAX_BODY_CHARS,
        JSON.stringify(selectedBriefingReadRows.map((row) => row.id)),
      ) as OfflineArticle[];
    const briefingById = new Map(rows.map((row) => [row.id, row]));
    briefingReadArticles = selectedBriefingReadRows
      .map((proj) => briefingById.get(proj.id) ?? null)
      .filter((row): row is OfflineArticle => row !== null);
  }

  const unreadArticles: OfflineArticle[] = [];
  if (rankedUnreadRows.length > 0) {
    const rows = db
      .prepare(
        `SELECT ${baseColumns},
                NULL AS hide_reason,
                0 AS hide_on_open
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         ${aiSummaryJoin}
         WHERE a.id IN (SELECT value FROM json_each(?))`,
      )
      .all(
        MAX_BODY_CHARS,
        JSON.stringify(rankedUnreadRows.map((row) => row.id)),
      ) as OfflineArticle[];
    const unreadById = new Map(rows.map((row) => [row.id, row]));
    for (const proj of rankedUnreadRows) {
      const hydrated = unreadById.get(proj.id);
      if (hydrated) {
        unreadArticles.push({
          ...hydrated,
          offline_base_rank_score: proj.offline_base_rank_score,
          offline_rank_score: proj.offline_rank_score,
        });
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
  const snapshotAt = stateSnapshot.snapshotAt;
  const serverRevision = stateSnapshot.revision;
  const serverStateAt = getServerStateWatermark();

  return Response.json(
    {
      articles: articles.map((row) =>
        normalizeOfflineArticleRow(row, attributionByArticleId),
      ),
      savedArticles: savedArticles.map((row) =>
        normalizeOfflineArticleRow(row, attributionByArticleId),
      ),
      savedArticleIds,
      historyArticles: historyArticles.map((row) =>
        normalizeOfflineArticleRow(row, attributionByArticleId),
      ),
      digests,
      recoveryArticles: recoveryArticles.map((row) =>
        normalizeOfflineArticleRow(row, attributionByArticleId),
      ),
      snapshotAt,
      serverStateAt,
      serverRevision,
      stateLineageId: stateSnapshot.stateLineageId,
      stateHistoryAnchor: stateSnapshot.historyAnchor,
      ...(stateAnchorPresent !== undefined ? { stateAnchorPresent } : {}),
    },
    {
      headers: {
        ...GET_SNAPSHOT_HEADERS,
        ETag: etag,
      },
    },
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
  const postUnreadDiversityCte = buildFeedDiversityCte(
    `a.feed_id IN (SELECT feed_id FROM requested_unread_feeds) AND ${OFFLINE_UNREAD_VISIBLE_WHERE}`,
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
           AND ${OFFLINE_UNREAD_VISIBLE_WHERE}
       ),
       ${postUnreadDiversityCte}
       SELECT a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author,
              substr(COALESCE(a.summary, ''), 1, ${MAX_SUMMARY_CHARS}) AS summary,
              CASE WHEN length(a.content) <= ? THEN a.content END AS content,
              a.body_origin,
              a.image_url, a.categories, a.published_at, a.fetched_at,
              a.read, a.read_at, a.saved, a.saved_at,
              a.hidden, a.rejected, a.thumbs_up, a.boosted, a.thumbs_down, a.cleared_at,
              (${hideReasonExpr}) AS hide_reason,
              CASE WHEN ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END AS hide_on_open,
              CASE WHEN a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1 THEN COALESCE(a.hidden_at, a.rejected_at, a.fetched_at) ELSE NULL END AS state_changed_at,
              a.heuristic_score, a.combined_score,
              (${scoreExpr}) AS offline_base_rank_score,
              CASE
                WHEN r.id IS NOT NULL THEN ${diversifiedScoreExpression('r')}
                ELSE (${scoreExpr})
              END AS offline_rank_score,
              f.title AS feed_title, f.url AS feed_url,
              f.site_url AS feed_site_url, f.category AS feed_category,
              f.open_mode AS feed_open_mode,
              f.enabled AS feed_enabled,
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

  const articles = rows.map((row) => ({
    ...normalizeOfflineArticleRow(row, attributionByArticleId),
    crawl_status: row.crawl_status ?? 'idle',
  }));

  return Response.json(
    { articles, ...stateMeta },
    { headers: NO_STORE_HEADERS },
  );
};
