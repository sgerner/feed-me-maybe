import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { getFeedArticles } from '#lib/server/feed/articles.ts';
import {
  ArticleCursorError,
  buildGlobalStreamFilter,
  decodeArticleCursor,
  encodeArticleCursor,
  parseArticleSort,
  parseStrictArticleSort,
  queryGlobalArticlePage,
  queryGlobalArticleRanking,
  queryGlobalArticleRankingByIds,
  savedOrderByClause,
  savedTimestampExpression,
  type ArticleCursor,
  type ArticleSort,
} from '#lib/server/ranking.ts';

type SavedCursorRow = Record<string, unknown> & {
  id: string;
  _cursor_ts: number;
};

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
  const showHidden = url.searchParams.get('showHidden') === '1';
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

  let sort: ArticleSort;
  let decodedCursor: ArticleCursor | undefined;
  if (rawCursor !== null) {
    try {
      if (showHidden) {
        throw new ArticleCursorError(
          'Hidden feed articles do not support cursor pagination',
        );
      }
      if (savedOnly) {
        if (
          rawSort !== null &&
          rawSort !== '' &&
          rawSort !== 'newest' &&
          rawSort !== 'latest'
        ) {
          throw new ArticleCursorError(
            'Saved articles cursor only supports newest sort',
          );
        }
        sort = 'newest';
      } else {
        sort = parseStrictArticleSort(rawSort);
      }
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

  if (savedOnly) {
    let savedWhere = 'a.saved = 1';
    const savedParams: unknown[] = [];
    const savedTsExpr = savedTimestampExpression('a');

    if (feedId) {
      savedWhere += ' AND a.feed_id = ?';
      savedParams.push(feedId);
    }

    if (isArticleIdRequest) {
      const articleIds = Array.from(
        new Set(requestedIds.filter((id) => id.length > 0 && id.length <= 128)),
      ).slice(0, 100);
      if (articleIds.length === 0) {
        return Response.json({ articles: [], nextCursor: null });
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
      return Response.json({ articles, nextCursor: null });
    }

    const savedSnapshotAt = decodedCursor?.snapshotAt ?? snapshotAt;
    if (
      savedSnapshotAt !== undefined &&
      Number.isSafeInteger(savedSnapshotAt)
    ) {
      savedWhere += ` AND ${savedTsExpr} <= ?`;
      savedParams.push(savedSnapshotAt);
    }

    if (decodedCursor) {
      savedWhere += ` AND (${savedTsExpr}, a.id) < (?, ?)`;
      savedParams.push(decodedCursor.timestamp, decodedCursor.id);
    } else if (excludeIds.length > 0) {
      savedWhere += ` AND a.id NOT IN (${excludeIds.map(() => '?').join(', ')})`;
      savedParams.push(...excludeIds);
    }

    const rows = db
      .prepare(
        `
        SELECT a.id, a.feed_id, a.title, a.url, a.external_url, a.comments_url, a.summary, a.image_url,
               a.published_at, a.fetched_at, a.saved, a.read, a.hidden,
               a.thumbs_up, a.thumbs_down,
               ${savedTsExpr} AS _cursor_ts,
               f.title as feed_title, f.open_mode as feed_open_mode
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${savedWhere}
        ORDER BY ${savedOrderByClause('a')}
        LIMIT ? OFFSET ?
      `,
      )
      .all(
        ...savedParams,
        limit + 1,
        decodedCursor ? 0 : effectiveOffset,
      ) as SavedCursorRow[];

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const lastRow = pageRows.at(-1);
    const cursorSnapshotAt = savedSnapshotAt ?? Date.now();
    const nextCursor =
      hasMore && lastRow
        ? encodeArticleCursor({
            sort: 'newest',
            snapshotAt: cursorSnapshotAt,
            timestamp: Number(lastRow._cursor_ts ?? 0),
            id: String(lastRow.id),
          })
        : null;
    const articles = pageRows.map(({ _cursor_ts, ...article }) => {
      void _cursor_ts;
      return article;
    });

    return Response.json({ articles, nextCursor });
  }

  const category = url.searchParams.get('category');

  if (isArticleIdRequest) {
    const streamFilter = buildGlobalStreamFilter({
      category,
      unreadOnly,
      feedId,
    });
    const articleIds = Array.from(
      new Set(requestedIds.filter((id) => id.length > 0 && id.length <= 128)),
    ).slice(0, 100);

    return Response.json({
      articles: queryGlobalArticleRankingByIds(
        db,
        streamFilter.whereClause,
        streamFilter.params,
        articleIds,
        sort,
      ),
      nextCursor: null,
    });
  }

  if (feedId) {
    try {
      const feedResult = getFeedArticles({
        feedId,
        page,
        limit,
        offset: effectiveOffset,
        showHiddenContent: showHidden,
        unreadOnly,
        sort,
        snapshotAt: decodedCursor?.snapshotAt ?? snapshotAt,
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

  // When neither cursor nor snapshotAt was supplied on an offset request,
  // preserve live reference-time evaluation while still emitting nextCursor
  // when requested via snapshot/cursor pagination.
  if (!decodedCursor && snapshotAt === undefined) {
    const streamFilter = buildGlobalStreamFilter({
      category,
      unreadOnly,
      excludeIds,
    });
    const rows = queryGlobalArticleRanking(
      db,
      streamFilter.whereClause,
      streamFilter.params,
      limit + 1,
      effectiveOffset,
      sort,
    ) as Array<
      Record<string, unknown> & {
        id: string;
        published_at?: number | null;
        fetched_at?: number | null;
      }
    >;
    if (rows.length <= limit) {
      return Response.json({ articles: rows, nextCursor: null });
    }
    const cursorSnapshotAt = Date.now();
    const pageResult = queryGlobalArticlePage(db, {
      category: category ?? undefined,
      unreadOnly,
      sort,
      snapshotAt: cursorSnapshotAt,
      limit,
      offset: effectiveOffset,
      excludeIds,
    });
    return Response.json({
      articles: pageResult.articles,
      nextCursor: pageResult.nextCursor,
    });
  }

  try {
    const pageResult = queryGlobalArticlePage(db, {
      category: category ?? undefined,
      unreadOnly,
      sort,
      snapshotAt: decodedCursor?.snapshotAt ?? snapshotAt ?? Date.now(),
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
