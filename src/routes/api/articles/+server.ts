import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { getFeedArticles } from '#lib/server/feed/articles.ts';
import {
  buildPureHideOnOpenWhereClause,
  listHistoryArticles,
} from '#lib/server/history.ts';
import {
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
  const savedOnly = url.searchParams.get('saved') === '1';
  const historyOnly = url.searchParams.get('history') === '1';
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

  if (savedOnly) {
    let savedWhere = 'a.saved = 1';
    const savedParams: unknown[] = [];

    if (feedId) {
      savedWhere += ' AND a.feed_id = ?';
      savedParams.push(feedId);
    }

    if (isArticleIdRequest) {
      const articleIds = Array.from(
        new Set(requestedIds.filter((id) => id.length > 0 && id.length <= 128)),
      ).slice(0, 100);
      if (articleIds.length === 0) {
        return Response.json({ articles: [] });
      }
      const placeholders = articleIds.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `
          SELECT a.id, a.feed_id, a.title, a.author, a.categories, a.url, a.external_url, a.comments_url, a.summary, a.image_url,
                 a.published_at, a.fetched_at, a.saved, a.read, a.read_at, a.hidden, a.rejected,
                 a.thumbs_up, a.thumbs_down, a.cleared_at, a.heuristic_score, a.combined_score,
                 CASE WHEN ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END as hide_on_open,
                 f.title as feed_title, f.url as feed_url, f.site_url as feed_site_url,
                 f.category as feed_category, f.open_mode as feed_open_mode,
                 f.enabled as feed_enabled
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          WHERE ${savedWhere} AND a.id IN (${placeholders})
          ORDER BY COALESCE(a.saved_at, a.updated_at, a.fetched_at) DESC, a.id DESC
        `,
        )
        .all(...savedParams, ...articleIds) as Array<
        Record<string, unknown> & { hide_on_open?: number | boolean | null }
      >;
      const articles = rows.map((row) => ({
        ...row,
        hide_on_open: Boolean(row.hide_on_open),
      }));
      return Response.json({ articles });
    }

    if (snapshotAt !== undefined && Number.isSafeInteger(snapshotAt)) {
      savedWhere +=
        ' AND COALESCE(a.saved_at, a.updated_at, a.fetched_at) <= ?';
      savedParams.push(snapshotAt);
    }

    if (excludeIds.length > 0) {
      savedWhere += ` AND a.id NOT IN (${excludeIds.map(() => '?').join(', ')})`;
      savedParams.push(...excludeIds);
    }

    const rows = db
      .prepare(
        `
        SELECT a.id, a.feed_id, a.title, a.author, a.categories, a.url, a.external_url, a.comments_url, a.summary, a.image_url,
               a.published_at, a.fetched_at, a.saved, a.read, a.read_at, a.hidden, a.rejected,
               a.thumbs_up, a.thumbs_down, a.cleared_at, a.heuristic_score, a.combined_score,
               CASE WHEN ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END as hide_on_open,
               f.title as feed_title, f.url as feed_url, f.site_url as feed_site_url,
               f.category as feed_category, f.open_mode as feed_open_mode,
               f.enabled as feed_enabled
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${savedWhere}
        ORDER BY COALESCE(a.saved_at, a.updated_at, a.fetched_at) DESC, a.id DESC
        LIMIT ? OFFSET ?
      `,
      )
      .all(...savedParams, limit, effectiveOffset) as Array<
      Record<string, unknown> & { hide_on_open?: number | boolean | null }
    >;
    const articles = rows.map((row) => ({
      ...row,
      hide_on_open: Boolean(row.hide_on_open),
    }));

    return Response.json({ articles });
  }

  if (historyOnly) {
    const articleIds = isArticleIdRequest
      ? Array.from(
          new Set(
            requestedIds.filter((id) => id.length > 0 && id.length <= 128),
          ),
        ).slice(0, 100)
      : undefined;
    const historyResult = listHistoryArticles({
      page,
      limit,
      offset: effectiveOffset,
      feedId,
      snapshotAt:
        snapshotAt !== undefined && Number.isSafeInteger(snapshotAt)
          ? snapshotAt
          : undefined,
      excludeIds,
      ids: articleIds,
    });
    return Response.json(historyResult);
  }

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

  let whereClause = feedId
    ? 'a.hidden = 0 AND a.thumbs_down = 0'
    : 'f.enabled = 1 AND a.hidden = 0 AND a.thumbs_down = 0';
  const params: unknown[] = [];

  const category = url.searchParams.get('category');
  if (category) {
    whereClause += ' AND TRIM(f.category) = ?';
    params.push(category);
  }

  if (unreadOnly) {
    whereClause += ' AND a.read = 0';
  }

  if (feedId) {
    whereClause += ' AND a.feed_id = ?';
    params.push(feedId);
  }

  if (isArticleIdRequest) {
    const articleIds = Array.from(
      new Set(requestedIds.filter((id) => id.length > 0 && id.length <= 128)),
    ).slice(0, 100);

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

  if (snapshotAt !== undefined && Number.isSafeInteger(snapshotAt)) {
    whereClause += ' AND a.fetched_at <= ?';
    params.push(snapshotAt);
  }

  if (excludeIds.length > 0) {
    whereClause += ` AND a.id NOT IN (${excludeIds.map(() => '?').join(', ')})`;
    params.push(...excludeIds);
  }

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
