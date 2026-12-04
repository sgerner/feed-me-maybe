import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import type { OfflineArticle } from '#lib/offline/types.ts';
import {
  buildOptionalHideReasonExpression,
  getServerStateWatermark,
} from '#lib/server/article-state.ts';
import { getDb } from '#lib/server/db/index.ts';
import { buildPureHideOnOpenWhereClause } from '#lib/server/history.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');
  const db = getDb();
  const hideReasonExpr = buildOptionalHideReasonExpression('a');
  const stateChangedExpr = `CASE WHEN COALESCE(a.hidden, 0) = 1 OR COALESCE(a.rejected, 0) = 1 OR COALESCE(a.thumbs_down, 0) = 1 THEN COALESCE(a.hidden_at, a.rejected_at, a.fetched_at) ELSE NULL END`;
  const page = Math.max(
    1,
    parseInt(url?.searchParams.get('page') || '1', 10) || 1,
  );
  const limit = 25;
  const offset = (page - 1) * limit;
  const snapshotAt = Date.now();
  const whereClause =
    'a.saved = 1 AND COALESCE(a.saved_at, a.updated_at, a.fetched_at) <= ?';

  const totalResult = db
    .prepare(
      `SELECT COUNT(*) AS count FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE ${whereClause}`,
    )
    .get(snapshotAt) as { count: number };

  const initialRows = db
    .prepare(
      `
    SELECT a.id, a.feed_id, a.title, a.author, a.categories, a.url, a.external_url, a.comments_url, a.summary,
           a.image_url, a.published_at, a.fetched_at, a.updated_at, a.saved, a.read, a.read_at,
           a.hidden, a.rejected, a.thumbs_up, a.boosted, a.thumbs_down,
           a.cleared_at, a.heuristic_score, a.combined_score,
           (${hideReasonExpr}) as hide_reason,
           (${stateChangedExpr}) as state_changed_at,
           CASE WHEN ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END AS hide_on_open,
           f.title as feed_title, f.url as feed_url,
           f.site_url as feed_site_url, f.category as feed_category,
           f.open_mode as feed_open_mode, f.enabled as feed_enabled
    FROM articles a JOIN feeds f ON f.id = a.feed_id
    WHERE ${whereClause}
    ORDER BY COALESCE(a.saved_at, a.updated_at, a.fetched_at) DESC, a.id DESC
    LIMIT ? OFFSET ?
  `,
    )
    .all(snapshotAt, limit + 1, offset) as OfflineArticle[];

  const articles = initialRows.slice(0, limit);
  const totalArticles = totalResult.count;
  const totalPages = Math.max(1, Math.ceil(totalArticles / limit));

  return {
    articles,
    page,
    totalPages,
    totalArticles,
    initialHasMore: initialRows.length > limit,
    snapshotAt,
    serverStateAt: getServerStateWatermark(),
  };
};
