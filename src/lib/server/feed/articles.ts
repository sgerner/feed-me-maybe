import { getDb } from '#lib/server/db/index.ts';
import {
  ArticleCursorError,
  buildArticleCursorWhereClause,
  buildSnapshotUnreadClause,
  buildSnapshotVisibleClause,
  chronologicalOrderByClause,
  decodeArticleCursor,
  effectiveTimestampExpression,
  encodeArticleCursor,
  parseArticleSort,
  rankingOrderExpression,
  type ArticleCursor,
  type ArticleSort,
} from '#lib/server/ranking.ts';

export const HIDDEN_FEED_CONTENT_LIMIT = 30;
export const DEFAULT_FEED_PAGE_LIMIT = 25;

export type FeedArticleRow = {
  id: string;
  feed_id: string;
  url: string;
  external_url?: string | null;
  comments_url?: string | null;
  title: string;
  author: string | null;
  summary: string | null;
  image_url: string | null;
  categories: string | null;
  published_at: number | null;
  fetched_at: number | null;
  read: number;
  saved: number;
  hidden: number;
  thumbs_up: number;
  thumbs_down: number;
  hide_reason?: 'preference_model' | null;
  heuristic_score: number | null;
  combined_score: number | null;
  feed_title: string | null;
  feed_url: string | null;
  feed_open_mode: string | null;
};

export type FeedArticlesQueryResult = {
  articles: FeedArticleRow[];
  page: number;
  totalPages: number;
  totalArticles: number;
  hiddenContentLimit: number | null;
  hasMore: boolean;
  nextCursor: string | null;
};

type FeedArticlesQueryOptions = {
  feedId: string;
  page?: number;
  limit?: number;
  offset?: number;
  showHiddenContent?: boolean;
  unreadOnly?: boolean;
  sort?: ArticleSort;
  snapshotAt?: number;
  cursor?: string | ArticleCursor;
  excludeIds?: readonly string[];
};

export function buildAutoHiddenWhereClause(alias: string): string {
  return `
    ${alias}.hidden = 1
    AND EXISTS (
      SELECT 1
      FROM user_interactions ui
      WHERE ui.article_id = ${alias}.id
        AND ui.interaction_type = 'hide'
        AND json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.auto') = 1
        AND json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.reason') = 'preference_model'
        AND COALESCE(json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.undone_at'), 0) = 0
    )
    AND NOT EXISTS (
      SELECT 1
      FROM user_interactions ui
      WHERE ui.article_id = ${alias}.id
        AND ui.interaction_type = 'hide'
        AND COALESCE(json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.undone_at'), 0) = 0
        AND (
          json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.auto') IS NULL
          OR json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.reason') IS NULL
          OR json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.reason') != 'preference_model'
        )
    )
  `;
}

const FEED_ARTICLE_COLUMNS = `
  a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author, a.summary, a.image_url, a.categories,
  a.published_at, a.fetched_at, a.read, a.saved, a.hidden, a.thumbs_up, a.thumbs_down,
  a.heuristic_score, a.combined_score,
  f.title as feed_title, f.url as feed_url, f.open_mode as feed_open_mode
`;

export function buildAutoHiddenFeedQuery(
  selectColumns: string,
  options: { includeArticleId?: boolean } = {},
): string {
  const autoHiddenPredicate = options.includeArticleId
    ? `((${buildAutoHiddenWhereClause('a')}) OR a.id = ?)`
    : buildAutoHiddenWhereClause('a');
  return `
    SELECT ${selectColumns}
    FROM articles a
    JOIN feeds f ON f.id = a.feed_id
    WHERE a.feed_id = ?
      AND ${autoHiddenPredicate}
    ORDER BY ${effectiveTimestampExpression('a')} DESC, a.fetched_at DESC
    LIMIT ?
  `;
}

export function buildFeedOrderByClause(
  sort: ArticleSort,
  alias = 'a',
  referenceTimeMs?: number,
): string {
  if (sort === 'newest' || sort === 'oldest') {
    return chronologicalOrderByClause(sort, alias);
  }
  return `${rankingOrderExpression(alias, referenceTimeMs)} DESC, ${chronologicalOrderByClause('newest', alias)}`;
}

export function getFeedArticles(
  options: FeedArticlesQueryOptions,
): FeedArticlesQueryResult {
  const db = getDb();
  const page = Math.max(1, Math.floor(options.page || 1));

  if (options.showHiddenContent) {
    const countResult = db
      .prepare(
        `
        SELECT COUNT(*) as count
        FROM articles a
        WHERE a.feed_id = ?
          AND ${buildAutoHiddenWhereClause('a')}
      `,
      )
      .get(options.feedId) as { count: number };

    const articles = db
      .prepare(
        buildAutoHiddenFeedQuery(
          `${FEED_ARTICLE_COLUMNS}, 'preference_model' as hide_reason`,
        ),
      )
      .all(options.feedId, HIDDEN_FEED_CONTENT_LIMIT) as FeedArticleRow[];

    return {
      articles,
      page: 1,
      totalPages: 1,
      totalArticles: countResult.count,
      hiddenContentLimit: HIDDEN_FEED_CONTENT_LIMIT,
      hasMore: false,
      nextCursor: null,
    };
  }

  const limit = Math.min(
    200,
    Math.max(1, Math.floor(options.limit || DEFAULT_FEED_PAGE_LIMIT)),
  );
  const offset = Math.max(0, Math.floor(options.offset ?? (page - 1) * limit));
  const sort = parseArticleSort(options.sort);
  const decodedCursor =
    typeof options.cursor === 'string'
      ? decodeArticleCursor(options.cursor, sort)
      : options.cursor;
  if (decodedCursor && decodedCursor.sort !== sort) {
    throw new ArticleCursorError('Cursor sort does not match requested sort');
  }
  if (
    decodedCursor &&
    typeof options.snapshotAt === 'number' &&
    Number.isSafeInteger(options.snapshotAt) &&
    options.snapshotAt !== decodedCursor.snapshotAt
  ) {
    throw new ArticleCursorError(
      'Cursor snapshot does not match requested snapshotAt',
    );
  }

  const explicitSnapshotAt =
    decodedCursor?.snapshotAt ??
    (typeof options.snapshotAt === 'number' &&
    Number.isSafeInteger(options.snapshotAt) &&
    options.snapshotAt >= 0
      ? options.snapshotAt
      : undefined);
  const cursorSnapshotAt = explicitSnapshotAt ?? Date.now();

  const filterWhere: string[] = ['a.feed_id = ?'];
  const filterParams: Array<string | number> = [options.feedId];
  if (explicitSnapshotAt !== undefined) {
    const visibleSnapshot = buildSnapshotVisibleClause('a', explicitSnapshotAt);
    filterWhere.push(visibleSnapshot.sql);
    filterParams.push(...visibleSnapshot.params);
    if (options.unreadOnly) {
      const unreadSnapshot = buildSnapshotUnreadClause('a', explicitSnapshotAt);
      filterWhere.push(unreadSnapshot.sql);
      filterParams.push(...unreadSnapshot.params);
    }
    filterWhere.push('a.fetched_at <= ?');
    filterParams.push(explicitSnapshotAt);
  } else {
    filterWhere.push('a.hidden = 0', 'a.thumbs_down = 0');
    if (options.unreadOnly) {
      filterWhere.push('a.read = 0');
    }
  }

  const countResult = db
    .prepare(
      `SELECT COUNT(*) as count FROM articles a WHERE ${filterWhere.join(' AND ')}`,
    )
    .get(...filterParams) as { count: number };

  const postWhere: string[] = ['1 = 1'];
  const postParams: Array<string | number> = [];

  if (decodedCursor) {
    const cursorClause = buildArticleCursorWhereClause(decodedCursor, {
      idExpr: 's.id',
      timestampExpr: 's.effective_ts',
      scoreExpr: 's.effective_score',
    });
    postWhere.push(cursorClause.sql);
    postParams.push(...cursorClause.params);
  } else {
    const excludeIds = Array.from(
      new Set((options.excludeIds || []).filter(Boolean)),
    ).slice(0, 200);
    if (excludeIds.length > 0) {
      postWhere.push(`s.id NOT IN (${excludeIds.map(() => '?').join(', ')})`);
      postParams.push(...excludeIds);
    }
  }

  const scoreExpr =
    sort === 'ranked' ? rankingOrderExpression('a', cursorSnapshotAt) : '0.0';
  const orderBy =
    sort === 'newest'
      ? 'effective_ts DESC, id DESC'
      : sort === 'oldest'
        ? 'effective_ts ASC, id ASC'
        : 'effective_score DESC, effective_ts DESC, id DESC';
  const outerOrderBy =
    sort === 'newest'
      ? 'p.effective_ts DESC, p.id DESC'
      : sort === 'oldest'
        ? 'p.effective_ts ASC, p.id ASC'
        : 'p.effective_score DESC, p.effective_ts DESC, p.id DESC';
  const effectiveOffset = decodedCursor ? 0 : offset;

  const rawRows = db
    .prepare(
      `
      WITH scored AS (
        SELECT a.id,
               ${effectiveTimestampExpression('a')} AS effective_ts,
               ${scoreExpr} AS effective_score
        FROM articles a
        WHERE ${filterWhere.join(' AND ')}
      ),
      page AS (
        SELECT s.id, s.effective_ts, s.effective_score
        FROM scored s
        WHERE ${postWhere.join(' AND ')}
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      )
      SELECT ${FEED_ARTICLE_COLUMNS},
             p.effective_score AS _cursor_score,
             p.effective_ts AS _cursor_ts
      FROM page p
      JOIN articles a ON a.id = p.id
      JOIN feeds f ON f.id = a.feed_id
      ORDER BY ${outerOrderBy}
    `,
    )
    .all(...filterParams, ...postParams, limit + 1, effectiveOffset) as Array<
    FeedArticleRow & { _cursor_score: number; _cursor_ts: number }
  >;

  const hasMore = rawRows.length > limit;
  const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const last = pageRows.at(-1);
  const nextCursor =
    hasMore && last
      ? encodeArticleCursor({
          sort,
          snapshotAt: cursorSnapshotAt,
          ...(sort === 'ranked'
            ? { score: Number(last._cursor_score ?? 0) }
            : {}),
          timestamp: Number(last._cursor_ts ?? 0),
          id: last.id,
        })
      : null;

  const articles: FeedArticleRow[] = pageRows.map(
    ({ _cursor_score, _cursor_ts, ...row }) => {
      void _cursor_score;
      void _cursor_ts;
      return row;
    },
  );

  return {
    articles,
    page,
    totalPages: Math.ceil(countResult.count / limit),
    totalArticles: countResult.count,
    hiddenContentLimit: null,
    hasMore,
    nextCursor,
  };
}
