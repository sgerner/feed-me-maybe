import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { WeeklyDigestResult } from '#lib/digest-types.ts';
import {
  DEFAULT_OFFLINE_LIMITS,
  type OfflineArticle,
  type OfflineDigest,
} from '#lib/offline/types.ts';
import { buildOptionalHideReasonExpression } from '#lib/server/article-state.ts';
import { getDb } from '#lib/server/db/index.ts';
import { getCachedOfflineDigests } from '#lib/server/digest.ts';
import { rankingOrderExpression } from '#lib/server/ranking.ts';

const SAVED_ARTICLE_LIMIT = DEFAULT_OFFLINE_LIMITS.savedArticles;
const UNREAD_ARTICLE_LIMIT = DEFAULT_OFFLINE_LIMITS.articles;
const RECOVERY_ARTICLE_LIMIT = DEFAULT_OFFLINE_LIMITS.recoveryArticles;
const BRIEFING_READ_ARTICLE_LIMIT = 25;
const BRIEFING_CANDIDATE_ID_LIMIT = 80;
const MAX_BODY_CHARS = 30_000;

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

export const GET: RequestHandler = async ({ locals }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');

  const db = getDb();
  const hideReasonExpr = buildOptionalHideReasonExpression('a');
  const columns = `a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author,
                   substr(COALESCE(NULLIF(trim(am.summary), ''), a.summary, ''), 1, 3000) AS summary,
                   CASE WHEN length(a.content) <= ? THEN a.content END AS content,
                   a.image_url, a.categories, a.published_at, a.fetched_at, a.read, a.saved,
                   a.hidden, a.rejected, a.thumbs_up, a.thumbs_down, a.cleared_at,
                   (${hideReasonExpr}) AS hide_reason,
                   a.heuristic_score, a.combined_score,
                   f.title AS feed_title, f.url AS feed_url,
                   f.site_url AS feed_site_url, f.category AS feed_category,
                   f.open_mode AS feed_open_mode, f.enabled AS feed_enabled`;
  const aiSummaryJoin = `LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'`;
  const savedSort = `ORDER BY COALESCE(a.saved_at, a.updated_at, a.fetched_at) DESC, a.id DESC`;
  const savedArticles = db
    .prepare(
      `SELECT ${columns},
              CASE
                WHEN a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1
                THEN COALESCE(a.hidden_at, a.rejected_at, a.fetched_at)
              END AS state_changed_at
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       ${aiSummaryJoin}
       WHERE a.saved = 1
       ${savedSort}
       LIMIT ?`,
    )
    .all(MAX_BODY_CHARS, SAVED_ARTICLE_LIMIT) as OfflineArticle[];

  const digests = getCachedOfflineDigests(DEFAULT_OFFLINE_LIMITS.digests);
  const candidateBriefingIds = collectBriefingCandidateArticleIds(digests);
  const scoreExpr = rankingOrderExpression('a');

  let briefingReadArticles: OfflineArticle[] = [];
  if (candidateBriefingIds.length > 0) {
    const placeholders = candidateBriefingIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT ${columns},
                CASE
                  WHEN a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1
                  THEN COALESCE(a.hidden_at, a.rejected_at, a.fetched_at)
                END AS state_changed_at,
                (${scoreExpr}) AS offline_rank_score
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         ${aiSummaryJoin}
         WHERE a.id IN (${placeholders})
           AND a.saved = 0
           AND a.read = 1
           AND f.enabled = 1
           AND COALESCE(a.rejected, 0) = 0
           AND COALESCE(a.thumbs_down, 0) = 0
           AND a.cleared_at IS NULL`,
      )
      .all(MAX_BODY_CHARS, ...candidateBriefingIds) as OfflineArticle[];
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
    UNREAD_ARTICLE_LIMIT - briefingReadArticles.length,
  );
  const unreadArticles =
    unreadLimit > 0
      ? (db
          .prepare(
            `WITH ranked_unread AS (
               SELECT a.id,
                      (${scoreExpr}) AS rank_score,
                      ROW_NUMBER() OVER (
                        PARTITION BY a.feed_id
                        ORDER BY ${scoreExpr} DESC,
                                 COALESCE(a.published_at, a.fetched_at) DESC,
                                 a.id DESC
                      ) AS feed_rank
               FROM articles a
               JOIN feeds f ON f.id = a.feed_id
               WHERE a.saved = 0 AND a.read = 0 AND f.enabled = 1
                 AND COALESCE(a.hidden, 0) = 0
                 AND COALESCE(a.rejected, 0) = 0
                 AND COALESCE(a.thumbs_down, 0) = 0
                 AND a.cleared_at IS NULL
               ORDER BY rank_score - MIN((feed_rank - 1) * 2.5, 15) DESC,
                        COALESCE(a.published_at, a.fetched_at) DESC,
                        a.id DESC
               LIMIT ?
             )
             SELECT ${columns},
                    (r.rank_score - MIN((r.feed_rank - 1) * 2.5, 15)) AS offline_rank_score
             FROM ranked_unread r
             JOIN articles a ON a.id = r.id
             JOIN feeds f ON f.id = a.feed_id
             ${aiSummaryJoin}
             ORDER BY offline_rank_score DESC,
                      COALESCE(a.published_at, a.fetched_at) DESC,
                      a.id DESC`,
          )
          .all(unreadLimit, MAX_BODY_CHARS) as OfflineArticle[])
      : [];

  const articles = [...unreadArticles, ...briefingReadArticles];

  const recoveryArticles = db
    .prepare(
      `WITH recovery_items AS (
         SELECT ${columns},
                COALESCE(a.hidden_at, a.rejected_at, a.fetched_at) AS state_changed_at
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         ${aiSummaryJoin}
         WHERE a.saved = 0
           AND a.cleared_at IS NULL
           AND (a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)
       )
       SELECT id, feed_id, url, external_url, comments_url, title, author, summary, content,
              image_url, categories, published_at, fetched_at, read, saved,
              hidden, rejected, thumbs_up, thumbs_down, cleared_at,
              hide_reason, state_changed_at, heuristic_score, combined_score,
              feed_title, feed_url, feed_site_url, feed_category,
              feed_open_mode, feed_enabled
       FROM recovery_items
       ORDER BY CASE WHEN hide_reason != 'hide_on_open' THEN 0 ELSE 1 END ASC,
                state_changed_at DESC,
                id DESC
       LIMIT ?`,
    )
    .all(MAX_BODY_CHARS, RECOVERY_ARTICLE_LIMIT) as OfflineArticle[];

  return Response.json(
    { articles, savedArticles, recoveryArticles, digests },
    {
      headers: {
        'Cache-Control': 'private, no-store, max-age=0',
        Pragma: 'no-cache',
        Vary: 'Cookie',
      },
    },
  );
};
