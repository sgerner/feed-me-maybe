import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { getFeedArticles } from '#lib/server/feed/articles.ts';
import {
  ArticleCursorError,
  buildGlobalStreamFilter,
  decodeArticleCursor,
  parseArticleSort,
  parseStrictArticleSort,
  queryGlobalArticlePage,
  queryGlobalArticleRankingByIds,
  savedOrderByClause,
  savedTimestampExpression,
  type ArticleCursor,
  type ArticleSort,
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
  const rawSort = url.searchParams.get('sort');
  const rawCursor = url.searchParams.get('cursor');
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
  const parsedSnapshotAt =
    rawSnapshotAt !== null && /^\d{1,15}$/.test(rawSnapshotAt)
      ? Number(rawSnapshotAt)
      : undefined;
  const snapshotAt =
    parsedSnapshotAt !== undefined && Number.isSafeInteger(parsedSnapshotAt)
      ? parsedSnapshotAt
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
      const articles = db
        .prepare(
          `
          SELECT a.id, a.feed_id, a.title, a.url, a.external_url, a.comments_url, a.summary, a.image_url,
                 a.published_at, a.fetched_at, a.saved, a.read, a.hidden,
                 a.thumbs_up, a.thumbs_down,
                 f.title as feed_title, f.open_mode as feed_open_mode
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          WHERE ${savedWhere} AND a.id IN (${placeholders})
          ORDER BY ${savedOrderByClause('a')}
        `,
        )
        .all(...savedParams, ...articleIds);
      return Response.json({ articles });
    }

    if (snapshotAt !== undefined) {
      savedWhere += ` AND ${savedTimestampExpression('a')} <= ?`;
      savedParams.push(snapshotAt);
    }

    if (excludeIds.length > 0) {
      savedWhere += ` AND a.id NOT IN (${excludeIds.map(() => '?').join(', ')})`;
      savedParams.push(...excludeIds);
    }

    const articles = db
      .prepare(
        `
        SELECT a.id, a.feed_id, a.title, a.url, a.external_url, a.comments_url, a.summary, a.image_url,
               a.published_at, a.fetched_at, a.saved, a.read, a.hidden,
               a.thumbs_up, a.thumbs_down,
               f.title as feed_title, f.open_mode as feed_open_mode
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${savedWhere}
        ORDER BY ${savedOrderByClause('a')}
        LIMIT ? OFFSET ?
      `,
      )
      .all(...savedParams, limit, effectiveOffset);

    return Response.json({ articles });
  }

  let sort: ArticleSort;
  let decodedCursor: ArticleCursor | undefined;
  if (rawCursor !== null) {
    try {
      sort = parseStrictArticleSort(rawSort);
      decodedCursor = decodeArticleCursor(rawCursor, sort);
      if (
        rawSnapshotAt !== null &&
        rawSnapshotAt !== '' &&
        snapshotAt !== decodedCursor.snapshotAt
      ) {
        throw new ArticleCursorError(
          'Cursor snapshot does not match requested snapshotAt',
        );
      }
    } catch (err: unknown) {
      return Response.json(
        {
          error:
            err instanceof ArticleCursorError
              ? err.message
              : 'Invalid article cursor',
        },
        { status: 400 },
      );
    }
  } else {
    sort = parseArticleSort(rawSort);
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
      nextCursor: null,
    });
  }

  const effectiveSnapshotAt =
    decodedCursor?.snapshotAt ?? snapshotAt ?? Date.now();

  if (feedId) {
    try {
      const feedResult = getFeedArticles({
        feedId,
        page,
        limit,
        offset: effectiveOffset,
        unreadOnly,
        sort,
        snapshotAt: effectiveSnapshotAt,
        cursor: decodedCursor,
        excludeIds,
      });
      return Response.json({
        articles: feedResult.articles,
        nextCursor: feedResult.nextCursor,
      });
    } catch (err: unknown) {
      if (err instanceof ArticleCursorError) {
        return Response.json({ error: err.message }, { status: 400 });
      }
      throw err;
    }
  }

  try {
    const pageResult = queryGlobalArticlePage(db, {
      category: category ?? undefined,
      unreadOnly,
      sort,
      snapshotAt: effectiveSnapshotAt,
      cursor: decodedCursor,
      limit,
      offset: effectiveOffset,
      excludeIds,
    });

    return Response.json({
      articles: pageResult.articles,
      nextCursor: pageResult.nextCursor,
    });
  } catch (err: unknown) {
    if (err instanceof ArticleCursorError) {
      return Response.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }
};
