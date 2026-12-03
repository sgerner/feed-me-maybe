import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { OfflineArticle } from '#lib/offline/types.ts';
import { getDb } from '#lib/server/db/index.ts';
import { ARTICLE_CRAWL_JOB_TYPE } from '#lib/server/feed/job-queue.ts';
import { rankingOrderExpression } from '#lib/server/ranking.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

const SAVED_ARTICLE_LIMIT = 100;
const UNREAD_ARTICLE_LIMIT = 150;
const MAX_BODY_CHARS = 30_000;
const MAX_TARGETED_IDS = 50;
const MAX_TARGETED_BODY_CHARS = 512 * 1024;

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  Pragma: 'no-cache',
  Vary: 'Cookie',
} as const;

export const GET: RequestHandler = async ({ locals }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');

  const db = getDb();
  const columns = `a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author,
                   substr(COALESCE(a.summary, ''), 1, 3000) AS summary,
                   CASE WHEN length(a.content) <= ? THEN a.content END AS content,
                   a.body_origin,
                   a.image_url, a.published_at, a.fetched_at, a.read, a.saved,
                   a.hidden, a.thumbs_up, a.thumbs_down, a.cleared_at,
                   a.heuristic_score, a.combined_score,
                   f.title AS feed_title, f.url AS feed_url,
                   f.site_url AS feed_site_url, f.open_mode AS feed_open_mode,
                   f.enabled AS feed_enabled`;
  const savedSort = `ORDER BY COALESCE(a.saved_at, a.updated_at, a.fetched_at) DESC, a.id DESC`;
  const savedArticles = db
    .prepare(
      `SELECT ${columns}
       FROM articles a JOIN feeds f ON f.id = a.feed_id
       WHERE a.saved = 1
       ${savedSort}
       LIMIT ?`,
    )
    .all(MAX_BODY_CHARS, SAVED_ARTICLE_LIMIT) as OfflineArticle[];

  const scoreExpr = rankingOrderExpression('a');
  const articles = db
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
       ORDER BY offline_rank_score DESC,
                COALESCE(a.published_at, a.fetched_at) DESC,
                a.id DESC`,
    )
    .all(UNREAD_ARTICLE_LIMIT, MAX_BODY_CHARS) as OfflineArticle[];

  return Response.json(
    { articles, savedArticles },
    {
      headers: NO_STORE_HEADERS,
    },
  );
};

export const POST: RequestHandler = async ({ locals, request }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');

  const body = await readJsonObject(request);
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

  if (ids.length === 0) {
    return Response.json({ articles: [] }, { headers: NO_STORE_HEADERS });
  }

  const db = getDb();
  const rows = db
    .prepare(
      `SELECT a.id, a.feed_id, a.url, a.title, a.author,
              substr(COALESCE(a.summary, ''), 1, 3000) AS summary,
              CASE WHEN length(a.content) <= ? THEN a.content END AS content,
              a.body_origin,
              a.image_url, a.published_at, a.fetched_at, a.read, a.saved,
              a.hidden, a.thumbs_up, a.thumbs_down, a.cleared_at,
              a.heuristic_score, a.combined_score,
              f.title AS feed_title, f.url AS feed_url,
              f.site_url AS feed_site_url, f.open_mode AS feed_open_mode,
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
       WHERE a.id IN (SELECT value FROM json_each(?))`,
    )
    .all(
      MAX_TARGETED_BODY_CHARS,
      ARTICLE_CRAWL_JOB_TYPE,
      JSON.stringify(ids),
    ) as Array<
    OfflineArticle & { crawl_status?: 'pending' | 'failed' | 'idle' | null }
  >;

  const articles = rows.map((row) => ({
    ...row,
    crawl_status: row.crawl_status ?? 'idle',
  }));

  return Response.json({ articles }, { headers: NO_STORE_HEADERS });
};
