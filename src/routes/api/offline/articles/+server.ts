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
  buildRankedStoryClustersCte,
  buildRequestedStoryScoresCte,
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
function snapshotHashValue(key: string, value: unknown): unknown {
  if (key === 'contribution') return undefined;
  if (
    (key === 'offline_base_rank_score' || key === 'offline_rank_score') &&
    typeof value === 'number'
  )
    return Math.round(value * 2);
  return value;
}

function buildOfflineUnreadVisibleWhere(referenceTimeMs: number): string {
  const safeNow = Math.trunc(referenceTimeMs);
  return `
  a.read = 0 AND f.enabled = 1
  AND COALESCE(f.hide_globally, 0) = 0
  AND (f.snoozed_until IS NULL OR f.snoozed_until <= ${safeNow})
  AND (a.snoozed_until IS NULL OR a.snoozed_until <= ${safeNow})
  AND a.hidden = 0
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
    // A bounded identity works across partial syncs and changes of leader.
    // Avoid duplicating long URLs in each offline response.
    offline_story_leader_id: row.offline_story_leader_id ?? null,
    offline_story_key: row.offline_story_key
      ? createHash('sha256').update(row.offline_story_key).digest('base64url')
      : null,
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
  const baseColumns = `a.id, a.feed_id, a.story_key AS offline_story_key, a.url, a.external_url, a.comments_url, a.title, a.author,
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
                   f.open_mode AS feed_open_mode, f.default_sort AS feed_default_sort,
                   f.enabled AS feed_enabled,
                   f.hide_globally AS feed_hide_globally,
                   f.snoozed_until AS feed_snoozed_until,
                   f.audio_playback_rate AS feed_audio_playback_rate,
                   f.audio_skip_intro_secs AS feed_audio_skip_intro_secs,
                   f.audio_skip_outro_secs AS feed_audio_skip_outro_secs`;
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
  const eligibleSavedUnreadIds = savedArticles
    .filter(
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
    )
    .map((row) => row.id);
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
  type StreamRank = {
    id: string;
    leader_id: string;
    offline_rank_score: number;
  };
  const savedIds = JSON.stringify(eligibleSavedUnreadIds);
  const savedScores = new Map<string, StreamRank>();
  const unreadScores = new Map<string, StreamRank>();
  if (unreadLimit > 0) {
    // Compute the global unread order once, including saved stories. Use
    // spare slots for additional copies so they remain available by feed.
    const order = buildRankedStoryClustersCte(offlineUnreadVisibleWhere, {
      referenceTimeMs,
    });
    // Only alternate copies need to look up a leader's rank. Scanning the
    // leaders directly avoids building a lookup index on the entire library.
    const ranks = db
      .prepare(
        `WITH ${order},
      members AS (
        SELECT id, saved, effective_score, effective_ts, id AS leader_id, 1 AS cluster_rank
        FROM ranked_stories
        UNION ALL
        -- A saved leader may fall outside the saved cache. Its first
        -- unsaved copy must still compete with the other representatives.
        SELECT c.id, c.saved, p.effective_score, p.effective_ts, p.id,
               (1 - p.saved) + ROW_NUMBER() OVER (
                 PARTITION BY p.id, c.saved ORDER BY c.cluster_rank
               )
        FROM ranked_stories p
        CROSS JOIN clustered c ON c.cluster_key = p.cluster_key AND c.cluster_rank > 1
      )
      SELECT id, saved, leader_id, effective_score AS offline_rank_score
      FROM members
      WHERE saved = 0 OR id IN (SELECT value FROM json_each(?))
      ORDER BY saved DESC, cluster_rank > 1, effective_score DESC,
               effective_ts DESC, leader_id DESC, cluster_rank
      LIMIT ?`,
      )
      // Allow space for each saved copy and its unsaved leader.
      .all(
        savedIds,
        unreadLimit + 2 * eligibleSavedUnreadIds.length,
      ) as (StreamRank & { saved: number })[];
    const covered = new Set<string>();
    const selected = new Set<string>();
    for (const row of ranks) {
      if (row.saved) savedScores.set(row.id, row);
      else if (!covered.has(row.leader_id) && selected.size < unreadLimit)
        selected.add(row.id);
      covered.add(row.leader_id);
    }
    // Fill spare slots with the best remaining copies, preserving rank order.
    let spare = unreadLimit - selected.size;
    for (const row of ranks) {
      if (row.saved) continue;
      if (!selected.has(row.id)) {
        if (!spare) continue;
        spare--;
      }
      unreadScores.set(row.id, row);
    }
  } else if (eligibleSavedUnreadIds.length) {
    const scoped = buildRequestedStoryScoresCte(
      offlineUnreadVisibleWhere,
      referenceTimeMs,
    );
    const ranks = db
      .prepare(
        `WITH ${scoped}
      SELECT id, leader_id, effective_score AS offline_rank_score FROM requested_scores`,
      )
      .all(savedIds) as StreamRank[];
    for (const row of ranks) savedScores.set(row.id, row);
  }
  const attachRank = (row: OfflineArticle, rank?: StreamRank) => {
    row.offline_rank_score =
      rank?.offline_rank_score ?? row.offline_base_rank_score ?? null;
    row.offline_story_leader_id = rank?.leader_id ?? null;
  };
  for (const row of savedArticles) attachRank(row, savedScores.get(row.id));

  let unreadArticles: OfflineArticle[] = [];
  if (unreadScores.size) {
    // Read bodies only for the bounded selection. Each copy retains its own
    // base score for saved and per-feed sort, even when another feed leads.
    unreadArticles = db
      .prepare(
        `
      SELECT ${baseColumns},
             NULL AS hide_reason,
             0 AS hide_on_open,
             (${scoreExpr}) AS offline_base_rank_score
      FROM json_each(?) selected
      CROSS JOIN articles a ON a.id = selected.value
      JOIN feeds f ON f.id = a.feed_id
      ${aiSummaryJoin}
      ORDER BY selected.key`,
      )
      .all(
        MAX_BODY_CHARS,
        JSON.stringify([...unreadScores.keys()]),
      ) as OfflineArticle[];
    for (const row of unreadArticles) attachRank(row, unreadScores.get(row.id));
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

  const stateSnapshot = captureStateSnapshot(db, referenceTimeMs);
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
  // Hash offline scores in half-point steps to capture freshness or source
  // penalty changes even in fixed saved order. Tiny continuous age changes
  // should not invalidate every poll. Bound any remaining drift to one day.
  const etag = `W/"${createHash('sha256')
    .update(String(Math.floor(referenceTimeMs / 86_400_000)))
    .update(JSON.stringify(snapshot, snapshotHashValue))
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
  const order = buildRequestedStoryScoresCte(
    postOfflineUnreadVisibleWhere,
    stateSnapshot.snapshotAt,
  );
  const rows = db
    .prepare(
      `WITH ${order}
       SELECT a.id, a.feed_id, a.story_key AS offline_story_key, a.url, a.external_url, a.comments_url, a.title, a.author,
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
              COALESCE(r.effective_score, (${scoreExpr})) AS offline_rank_score,
              r.leader_id AS offline_story_leader_id,
              f.title AS feed_title, f.url AS feed_url,
              f.site_url AS feed_site_url, f.category AS feed_category,
              f.language AS feed_language,
              f.open_mode AS feed_open_mode,
              f.default_sort AS feed_default_sort,
              f.enabled AS feed_enabled,
              f.hide_globally AS feed_hide_globally,
              f.snoozed_until AS feed_snoozed_until,
              f.audio_playback_rate AS feed_audio_playback_rate,
              f.audio_skip_intro_secs AS feed_audio_skip_intro_secs,
              f.audio_skip_outro_secs AS feed_audio_skip_outro_secs,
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
       LEFT JOIN requested_scores r ON r.id = a.id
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
