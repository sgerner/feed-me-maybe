import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { listHistoryArticles } from '#lib/server/history.ts';

export const load: PageServerLoad = async ({ locals, url, depends }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');
  depends?.('app:reader-counts');

  const page = Math.max(
    1,
    parseInt(url.searchParams.get('page') || '1', 10) || 1,
  );
  const snapshotAt = Date.now();
  const result = listHistoryArticles({
    page,
    limit: 25,
    snapshotAt,
  });

  return {
    articles: result.articles,
    page: result.page,
    totalPages: result.totalPages,
    totalArticles: result.totalArticles,
    initialHasMore: result.hasMore,
    nextCursor: result.nextCursor,
    snapshotAt: result.snapshotAt,
    snapshotRevision: result.snapshotRevision,
  };
};
