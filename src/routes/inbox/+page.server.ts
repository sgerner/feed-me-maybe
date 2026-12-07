import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { normalizeCategory } from '#lib/category.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  buildGlobalStreamFilter,
  parseArticleSort,
  queryGlobalArticlePage,
} from '#lib/server/ranking.ts';
import { getGlobalStreamDefaults } from '#lib/server/settings.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');

  const db = getDb();
  const streamDefaults = getGlobalStreamDefaults(db);
  const category = normalizeCategory(url.searchParams.get('category'));
  const sort = parseArticleSort(
    url.searchParams.get('sort'),
    streamDefaults.defaultArticleSort,
  );
  const snapshotAt = Date.now();
  const { whereClause, params } = buildGlobalStreamFilter({
    category,
    unreadOnly: true,
    snapshotAt,
  });

  const totalResult = db
    .prepare(
      `SELECT COUNT(*) AS count FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE ${whereClause}`,
    )
    .get(...params) as { count: number };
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
    snapshotAt: pageResult.snapshotAt,
    snapshotRevision: pageResult.snapshotRevision,
  };
};
