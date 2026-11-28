import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { getFeedArticles } from '#lib/server/feed/articles.ts';
import {
  buildGlobalStreamFilter,
  parseArticleSort,
  queryGlobalArticleRanking,
  queryGlobalArticleRankingByIds,
} from '#lib/server/ranking.ts';

export const GET: RequestHandler = async ({ locals, url }) => {
  if (!locals.sessionId) {
    throw error(401, 'Unauthorized');
  }

  const db = getDb();
  const page = Math.max(
    1,
    parseInt(url.searchParams.get('page') || '1', 10) || 1,
  );
  const feedId = url.searchParams.get('feedId');
  const unreadOnly = url.searchParams.get('unread') === '1';
  const sort = parseArticleSort(url.searchParams.get('sort'));
  const requestedIds = url.searchParams.getAll('id');
  const isArticleIdRequest = requestedIds.length > 0;
  const rawLimit = url.searchParams.get('limit');
  const parsedLimit =
    rawLimit !== null && /^\d{1,4}$/.test(rawLimit) ? Number(rawLimit) : 25;
  const limit = Math.min(200, Math.max(1, parsedLimit || 25));
  const rawOffset = url.searchParams.get('offset');
  const offset =
    rawOffset !== null && /^\d{1,8}$/.test(rawOffset)
      ? Number(rawOffset)
      : (page - 1) * limit;

  const rawExcludeIds = [
    ...url.searchParams.getAll('excludeIds'),
    ...url.searchParams.getAll('excludeId'),
  ];
  const excludeIds = Array.from(
    new Set(
      rawExcludeIds
        .flatMap((value) => value.split(','))
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && id.length <= 128),
    ),
  ).slice(0, 200);
  const effectiveOffset =
    excludeIds.length > 0 ? Math.max(0, offset - excludeIds.length) : offset;

  const rawSnapshotAt = url.searchParams.get('snapshotAt');
  const snapshotAt =
    rawSnapshotAt && /^\d{1,13}$/.test(rawSnapshotAt)
      ? Number(rawSnapshotAt)
      : undefined;

  if (feedId && !isArticleIdRequest) {
    return Response.json({
      articles: getFeedArticles({
        feedId,
        page,
        limit,
        offset: effectiveOffset,
        unreadOnly,
        sort,
        snapshotAt:
          snapshotAt !== undefined && Number.isSafeInteger(snapshotAt)
            ? snapshotAt
            : undefined,
        excludeIds,
      }).articles,
    });
  }

  const category = url.searchParams.get('category');

  if (isArticleIdRequest) {
    const articleIds = Array.from(
      new Set(requestedIds.filter((id) => id.length > 0 && id.length <= 128)),
    ).slice(0, 100);
    const { whereClause, params } = buildGlobalStreamFilter({
      category,
      unreadOnly,
      feedId,
    });

    return Response.json({
      articles: queryGlobalArticleRankingByIds(
        db,
        whereClause,
        params,
        articleIds,
        sort,
      ),
    });
  }

  const { whereClause, params } = buildGlobalStreamFilter({
    category,
    unreadOnly,
    feedId,
    snapshotAt,
    excludeIds,
  });

  const articles = queryGlobalArticleRanking(
    db,
    whereClause,
    params,
    limit,
    effectiveOffset,
    sort,
  );

  return Response.json({ articles });
};
