import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { normalizeCategory } from '#lib/category.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  parseArticleSort,
  queryGlobalArticlePage,
} from '#lib/server/ranking.ts';
import { getGlobalStreamDefaults } from '#lib/server/settings.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.sessionId) {
    throw error(401, 'Unauthorized');
  }

  const db = getDb();
  const streamDefaults = getGlobalStreamDefaults(db);
  const category = normalizeCategory(url.searchParams.get('category'));
  const sort = parseArticleSort(
    url.searchParams.get('sort'),
    streamDefaults.defaultArticleSort,
  );

  const page = Math.max(
    1,
    parseInt(url.searchParams.get('page') || '1', 10) || 1,
  );
  const limit = 25;
  const offset = (page - 1) * limit;
  const snapshotAt = Date.now();

  const pageResult = queryGlobalArticlePage(db, {
    category,
    sort,
    snapshotAt,
    limit,
    offset,
  });

  return {
    category,
    sort,
    articles: pageResult.articles,
    page,
    initialHasMore: pageResult.hasMore,
    nextCursor: pageResult.nextCursor,
    snapshotAt: pageResult.snapshotAt,
    snapshotRevision: pageResult.snapshotRevision,
  };
};
