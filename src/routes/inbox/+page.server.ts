import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  parseArticleSort,
  queryGlobalArticlePage,
} from '#lib/server/ranking.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');

  const db = getDb();
  const category = url.searchParams.get('category')?.trim() || '';
  const sort = parseArticleSort(url.searchParams.get('sort'));
  const conditions = category ? ' AND TRIM(f.category) = ?' : '';
  const snapshotAt = Date.now();
  const parameters = category ? [category, snapshotAt] : [snapshotAt];
  const whereClause =
    'f.enabled = 1 AND a.hidden = 0 AND a.read = 0 AND a.thumbs_down = 0' +
    conditions +
    ' AND a.fetched_at <= ?';

  const totalResult = db
    .prepare(
      `SELECT COUNT(*) AS count FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE ${whereClause}`,
    )
    .get(...parameters) as { count: number };
  const limit = 25;
  const pageResult = queryGlobalArticlePage(db, {
    category,
    sort,
    unreadOnly: true,
    snapshotAt,
    limit,
    offset: 0,
  });

  return {
    category,
    sort,
    articles: pageResult.articles,
    totalPages: Math.max(1, Math.ceil(totalResult.count / limit)),
    totalArticles: totalResult.count,
    initialHasMore: pageResult.hasMore,
    nextCursor: pageResult.nextCursor,
    snapshotAt,
  };
};
