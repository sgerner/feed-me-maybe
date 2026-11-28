import type Database from 'better-sqlite3';

/**
 * Ranking expressions shared by the reading list, inbox, feed view, and API.
 *
 * A zero combined score is the legacy representation for "AI has not
 * produced a score yet". Treating it as a real score made healthy heuristic
 * articles disappear below every analyzed article. Freshness and a capped
 * per-feed penalty keep the list useful without allowing one prolific feed to
 * occupy the entire first page.
 */
export function effectiveScoreExpression(alias = 'a'): string {
  return `COALESCE(NULLIF(${alias}.combined_score, 0), ${alias}.heuristic_score, 0)`;
}

function resolveReferenceTimeExpression(referenceTimeMs?: number): string {
  if (
    typeof referenceTimeMs === 'number' &&
    Number.isFinite(referenceTimeMs) &&
    referenceTimeMs >= 0
  ) {
    return String(Math.floor(referenceTimeMs / 1000) * 1000);
  }
  return "strftime('%s', 'now') * 1000";
}

function articleAgeDaysExpression(
  alias = 'a',
  referenceTimeMs?: number,
): string {
  const nowExpr = resolveReferenceTimeExpression(referenceTimeMs);
  return `(MAX(0.0, (${nowExpr} - COALESCE(${alias}.published_at, ${alias}.fetched_at)) / 86400000.0))`;
}

export function rankingScoreExpression(
  alias = 'a',
  referenceTimeMs?: number,
): string {
  const effective = effectiveScoreExpression(alias);
  const nowExpr = resolveReferenceTimeExpression(referenceTimeMs);
  const ageDays = articleAgeDaysExpression(alias, referenceTimeMs);
  const recentBoost = `CASE
    WHEN ${alias}.published_at IS NULL THEN 0
    WHEN ${alias}.published_at >= ${nowExpr} - 86400000 THEN 8
    WHEN ${alias}.published_at >= ${nowExpr} - 259200000 THEN 4
    WHEN ${alias}.published_at >= ${nowExpr} - 604800000 THEN 2
    ELSE 0
  END`;
  const agePenalty = `MIN(${ageDays} / 45.0, 10.0)`;
  return `(${effective} + ${recentBoost} - ${agePenalty})`;
}

export type ArticleSort = 'ranked' | 'newest' | 'oldest';

export class ArticleCursorError extends Error {
  constructor(message = 'Invalid article cursor') {
    super(message);
    this.name = 'ArticleCursorError';
  }
}

export type ArticleCursor = {
  sort: ArticleSort;
  snapshotAt: number;
  score?: number;
  timestamp: number;
  id: string;
};

export function parseArticleSort(
  value: string | null | undefined,
): ArticleSort {
  if (value === 'newest' || value === 'latest') return 'newest';
  if (value === 'oldest') return 'oldest';
  return 'ranked';
}

export function parseStrictArticleSort(
  value: string | null | undefined,
): ArticleSort {
  if (
    value === null ||
    value === undefined ||
    value === '' ||
    value === 'ranked'
  ) {
    return 'ranked';
  }
  if (value === 'newest' || value === 'latest') return 'newest';
  if (value === 'oldest') return 'oldest';
  throw new ArticleCursorError('sort must be ranked, newest, or oldest');
}

export function encodeArticleCursor(cursor: ArticleCursor): string {
  const payload: ArticleCursor = {
    sort: cursor.sort,
    snapshotAt: cursor.snapshotAt,
    ...(cursor.sort === 'ranked' ? { score: Number(cursor.score ?? 0) } : {}),
    timestamp: Number(cursor.timestamp),
    id: cursor.id,
  };
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

export function decodeArticleCursor(
  value: string,
  expectedSort: ArticleSort,
): ArticleCursor {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 2048 ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new ArticleCursorError('Invalid article cursor');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw new ArticleCursorError('Invalid article cursor');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ArticleCursorError('Invalid article cursor');
  }

  const record = parsed as Record<string, unknown>;
  if (
    record.sort !== 'ranked' &&
    record.sort !== 'newest' &&
    record.sort !== 'oldest'
  ) {
    throw new ArticleCursorError('Invalid article cursor');
  }
  if (record.sort !== expectedSort) {
    throw new ArticleCursorError('Cursor sort does not match requested sort');
  }
  if (
    typeof record.snapshotAt !== 'number' ||
    !Number.isSafeInteger(record.snapshotAt) ||
    record.snapshotAt < 0
  ) {
    throw new ArticleCursorError('Invalid article cursor');
  }
  if (
    typeof record.timestamp !== 'number' ||
    !Number.isFinite(record.timestamp)
  ) {
    throw new ArticleCursorError('Invalid article cursor');
  }
  if (
    typeof record.id !== 'string' ||
    record.id.trim().length === 0 ||
    record.id.length > 128
  ) {
    throw new ArticleCursorError('Invalid article cursor');
  }
  if (expectedSort === 'ranked') {
    if (typeof record.score !== 'number' || !Number.isFinite(record.score)) {
      throw new ArticleCursorError('Invalid article cursor');
    }
  }

  return {
    sort: expectedSort,
    snapshotAt: record.snapshotAt,
    ...(expectedSort === 'ranked' ? { score: record.score as number } : {}),
    timestamp: record.timestamp,
    id: record.id,
  };
}

export function buildSnapshotUnreadClause(
  alias: string,
  snapshotAt: number,
): { sql: string; params: [number, number] } {
  const snapshotSecondMs = Math.floor(snapshotAt / 1000) * 1000;
  return {
    sql: `(${alias}.read = 0 OR (${alias}.read_at IS NOT NULL AND (${alias}.read_at >= ? OR (${alias}.read_at % 1000 = 0 AND ${alias}.read_at >= ?))))`,
    params: [snapshotAt, snapshotSecondMs],
  };
}

const ARTICLE_COLUMNS = `
  a.id, a.feed_id, a.url, a.title, a.author, a.summary, a.image_url, a.categories,
  a.published_at, a.fetched_at, a.read, a.saved, a.hidden, a.thumbs_up, a.thumbs_down,
  a.heuristic_score, a.combined_score,
  f.title as feed_title, f.url as feed_url, f.open_mode as feed_open_mode
`;

export type GlobalArticlePageOptions = {
  category?: string;
  feedId?: string | null;
  unreadOnly?: boolean;
  sort?: ArticleSort;
  snapshotAt?: number;
  cursor?: string | ArticleCursor;
  limit?: number;
  offset?: number;
  excludeIds?: readonly string[];
};

export type GlobalArticlePageResult<T = Record<string, unknown>> = {
  articles: T[];
  hasMore: boolean;
  nextCursor: string | null;
  snapshotAt: number;
};

type InternalScoredRow = Record<string, unknown> & {
  id: string;
  _cursor_score?: number;
  _cursor_ts: number;
};

function stripCursorColumns<T extends Record<string, unknown>>(
  row: InternalScoredRow,
): T {
  const { _cursor_score, _cursor_ts, ...rest } = row;
  void _cursor_score;
  void _cursor_ts;
  return rest as unknown as T;
}

function executeGlobalArticleQuery(
  db: Database.Database,
  config: {
    preWindowWhere: string;
    preWindowParams: unknown[];
    partitionReadExpr: string;
    partitionParams: unknown[];
    postWindowUnreadOnly: boolean;
    sort: ArticleSort;
    referenceTimeMs?: number;
    decodedCursor?: ArticleCursor;
    excludeIds?: readonly string[];
    limit: number;
    offset: number;
  },
): InternalScoredRow[] {
  const {
    preWindowWhere,
    preWindowParams,
    partitionReadExpr,
    partitionParams,
    postWindowUnreadOnly,
    sort,
    referenceTimeMs,
    decodedCursor,
    excludeIds = [],
    limit,
    offset,
  } = config;

  const cleanExcludeIds = decodedCursor
    ? []
    : Array.from(
        new Set(
          excludeIds.filter(
            (id) => typeof id === 'string' && id.length > 0 && id.length <= 128,
          ),
        ),
      ).slice(0, 200);
  const effectiveOffset = decodedCursor ? 0 : Math.max(0, Math.floor(offset));

  if (sort === 'newest' || sort === 'oldest') {
    const dir = sort === 'oldest' ? 'ASC' : 'DESC';
    const cmp = sort === 'oldest' ? '>' : '<';
    const whereParts = [`(${preWindowWhere})`];
    const queryParams: unknown[] = [...preWindowParams];

    if (postWindowUnreadOnly) {
      whereParts.push('a.read = 0');
    }

    if (decodedCursor) {
      const tsExpr = 'COALESCE(a.published_at, a.fetched_at, 0)';
      whereParts.push(
        `a.id != ? AND (${tsExpr} ${cmp} ? OR (${tsExpr} = ? AND a.id ${cmp} ?))`,
      );
      queryParams.push(
        decodedCursor.id,
        decodedCursor.timestamp,
        decodedCursor.timestamp,
        decodedCursor.id,
      );
    } else if (cleanExcludeIds.length > 0) {
      whereParts.push(
        `a.id NOT IN (${cleanExcludeIds.map(() => '?').join(', ')})`,
      );
      queryParams.push(...cleanExcludeIds);
    }

    const query = `
      WITH page AS (
        SELECT a.id,
               COALESCE(a.published_at, a.fetched_at, 0) AS effective_ts
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${whereParts.join(' AND ')}
        ORDER BY effective_ts ${dir},
                 a.id ${dir}
        LIMIT ? OFFSET ?
      )
      SELECT ${ARTICLE_COLUMNS},
             p.effective_ts AS _cursor_ts
      FROM page p
      JOIN articles a ON a.id = p.id
      JOIN feeds f ON f.id = a.feed_id
      ORDER BY p.effective_ts ${dir},
               p.id ${dir}
    `;
    return db
      .prepare(query)
      .all(...queryParams, limit, effectiveOffset) as InternalScoredRow[];
  }

  const score = rankingScoreExpression('a', referenceTimeMs);
  const postWhereParts = ['1 = 1'];
  const postWhereParams: unknown[] = [];

  if (postWindowUnreadOnly) {
    postWhereParts.push('read = 0');
  }

  if (decodedCursor) {
    const cursorScore = decodedCursor.score as number;
    postWhereParts.push(
      'id != ? AND (effective_score < ? OR (effective_score = ? AND effective_ts < ?) OR (effective_score = ? AND effective_ts = ? AND id < ?))',
    );
    postWhereParams.push(
      decodedCursor.id,
      cursorScore,
      cursorScore,
      decodedCursor.timestamp,
      cursorScore,
      decodedCursor.timestamp,
      decodedCursor.id,
    );
  } else if (cleanExcludeIds.length > 0) {
    postWhereParts.push(
      `id NOT IN (${cleanExcludeIds.map(() => '?').join(', ')})`,
    );
    postWhereParams.push(...cleanExcludeIds);
  }

  // In snapshot-bounded unread streams, preWindowWhere already restricts rows
  // to items that were unread at snapshotAt. Keeping newly-read items
  // (`a.read = 1`) ahead of remaining unread siblings in ROW_NUMBER() preserves
  // initial diversity penalties even after `recordInteraction` clears `jev_score`
  // or recalculates `heuristic_score` on opened/read items, while post-window
  // `read = 0` omits them from the returned page.
  const windowOrderPrefix =
    postWindowUnreadOnly && referenceTimeMs !== undefined
      ? 'a.read DESC, '
      : '';

  const query = `
    WITH ranked_article_ids AS (
      SELECT a.id,
             a.feed_id,
             a.read,
             COALESCE(a.published_at, a.fetched_at, 0) AS effective_ts,
             ${score} AS rank_score,
             ROW_NUMBER() OVER (
               PARTITION BY a.feed_id, ${partitionReadExpr}
               ORDER BY ${windowOrderPrefix}${score} DESC,
                        COALESCE(a.published_at, a.fetched_at, 0) DESC,
                        a.id DESC
             ) AS feed_rank
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE ${preWindowWhere}
    ),
    scored_articles AS (
      SELECT id,
             read,
             effective_ts,
             (rank_score - MIN((feed_rank - 1) * 2.5, 15)) AS effective_score
      FROM ranked_article_ids
    ),
    page AS (
      SELECT id, effective_score, effective_ts
      FROM scored_articles
      WHERE ${postWhereParts.join(' AND ')}
      ORDER BY effective_score DESC,
               effective_ts DESC,
               id DESC
      LIMIT ? OFFSET ?
    )
    SELECT ${ARTICLE_COLUMNS},
           p.effective_score AS _cursor_score,
           p.effective_ts AS _cursor_ts
    FROM page p
    JOIN articles a ON a.id = p.id
    JOIN feeds f ON f.id = a.feed_id
    ORDER BY p.effective_score DESC,
             p.effective_ts DESC,
             p.id DESC
  `;

  return db
    .prepare(query)
    .all(
      ...partitionParams,
      ...preWindowParams,
      ...postWhereParams,
      limit,
      effectiveOffset,
    ) as InternalScoredRow[];
}

/**
 * Read a snapshot-consistent page from the globally ranked article stream,
 * computing per-feed diversity ranks across the full snapshot before applying
 * keyset cursors, post-window unread omission, or fallback offsets/exclusions.
 */
export function queryGlobalArticlePage<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  db: Database.Database,
  options: GlobalArticlePageOptions = {},
): GlobalArticlePageResult<T> {
  const sort = parseArticleSort(options.sort);
  const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 25)));
  const decodedCursor =
    typeof options.cursor === 'string'
      ? decodeArticleCursor(options.cursor, sort)
      : options.cursor;
  if (decodedCursor && decodedCursor.sort !== sort) {
    throw new ArticleCursorError('Cursor sort does not match requested sort');
  }
  if (
    decodedCursor &&
    options.snapshotAt !== undefined &&
    options.snapshotAt !== decodedCursor.snapshotAt
  ) {
    throw new ArticleCursorError(
      'Cursor snapshot does not match requested snapshotAt',
    );
  }

  const snapshotAt =
    decodedCursor?.snapshotAt ??
    (typeof options.snapshotAt === 'number' &&
    Number.isSafeInteger(options.snapshotAt) &&
    options.snapshotAt >= 0
      ? options.snapshotAt
      : Date.now());

  const preWhereParts = options.feedId
    ? ['a.hidden = 0', 'a.thumbs_down = 0', 'a.feed_id = ?']
    : ['f.enabled = 1', 'a.hidden = 0', 'a.thumbs_down = 0'];
  const preWhereParams: unknown[] = options.feedId ? [options.feedId] : [];

  const category = options.category?.trim();
  if (category) {
    preWhereParts.push('TRIM(f.category) = ?');
    preWhereParams.push(category);
  }

  preWhereParts.push('a.fetched_at <= ?');
  preWhereParams.push(snapshotAt);

  const unreadOnly = Boolean(options.unreadOnly);
  const snapshotUnread = buildSnapshotUnreadClause('a', snapshotAt);
  let partitionReadExpr = 'a.read';
  let partitionParams: unknown[] = [];

  if (sort === 'ranked') {
    if (unreadOnly) {
      preWhereParts.push(snapshotUnread.sql);
      preWhereParams.push(...snapshotUnread.params);
      partitionReadExpr = '0';
    } else {
      partitionReadExpr = `CASE WHEN ${snapshotUnread.sql} THEN 0 ELSE 1 END`;
      partitionParams = [...snapshotUnread.params];
    }
  }

  const rows = executeGlobalArticleQuery(db, {
    preWindowWhere: preWhereParts.join(' AND '),
    preWindowParams: preWhereParams,
    partitionReadExpr,
    partitionParams,
    postWindowUnreadOnly: unreadOnly,
    sort,
    referenceTimeMs: snapshotAt,
    decodedCursor,
    excludeIds: options.excludeIds,
    limit: limit + 1,
    offset: options.offset ?? 0,
  });

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows.at(-1);
  const nextCursor =
    hasMore && last
      ? encodeArticleCursor({
          sort,
          snapshotAt,
          ...(sort === 'ranked'
            ? { score: Number(last._cursor_score ?? 0) }
            : {}),
          timestamp: Number(last._cursor_ts ?? 0),
          id: String(last.id),
        })
      : null;

  return {
    articles: pageRows.map((row) => stripCursorColumns<T>(row)),
    hasMore,
    nextCursor,
    snapshotAt,
  };
}

/**
 * Read a page from the globally ranked article list, projecting only rank
 * inputs into the window and fetching display fields for selected rows.
 */
export function queryGlobalArticleRanking(
  db: Database.Database,
  whereClause: string,
  whereParams: unknown[],
  limit: number,
  offset = 0,
  sort: ArticleSort = 'ranked',
  options?: {
    cursor?: string | ArticleCursor;
    snapshotAt?: number;
    unreadOnly?: boolean;
    excludeIds?: readonly string[];
  },
): unknown[] {
  const decodedCursor =
    typeof options?.cursor === 'string'
      ? decodeArticleCursor(options.cursor, sort)
      : options?.cursor;
  if (decodedCursor && decodedCursor.sort !== sort) {
    throw new ArticleCursorError('Cursor sort does not match requested sort');
  }
  const referenceTimeMs = decodedCursor?.snapshotAt ?? options?.snapshotAt;
  const unreadOnly = Boolean(options?.unreadOnly);

  let partitionReadExpr = 'a.read';
  let partitionParams: unknown[] = [];
  let preWindowWhere = whereClause;
  let preWindowParams = [...whereParams];

  if (sort === 'ranked' && referenceTimeMs !== undefined) {
    const snapshotUnread = buildSnapshotUnreadClause('a', referenceTimeMs);
    if (unreadOnly) {
      preWindowWhere = `(${whereClause}) AND ${snapshotUnread.sql}`;
      preWindowParams = [...whereParams, ...snapshotUnread.params];
      partitionReadExpr = '0';
    } else {
      partitionReadExpr = `CASE WHEN ${snapshotUnread.sql} THEN 0 ELSE 1 END`;
      partitionParams = [...snapshotUnread.params];
    }
  }

  const rows = executeGlobalArticleQuery(db, {
    preWindowWhere,
    preWindowParams,
    partitionReadExpr,
    partitionParams,
    postWindowUnreadOnly: unreadOnly,
    sort,
    referenceTimeMs,
    decodedCursor,
    excludeIds: options?.excludeIds,
    limit,
    offset,
  });

  return rows.map((row) => stripCursorColumns(row));
}

/**
 * Read selected article IDs in their position within the full global ranking.
 * The ID filter is deliberately applied after per-feed ranks are calculated,
 * so a small live-update batch keeps the same ordering as the complete list.
 */
export function queryGlobalArticleRankingByIds(
  db: Database.Database,
  whereClause: string,
  whereParams: unknown[],
  articleIds: string[],
  sort: ArticleSort = 'ranked',
): unknown[] {
  if (articleIds.length === 0) return [];

  const idPlaceholders = articleIds.map(() => '?').join(', ');
  if (sort === 'newest' || sort === 'oldest') {
    const dir = sort === 'oldest' ? 'ASC' : 'DESC';
    const query = `
      SELECT ${ARTICLE_COLUMNS}
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE (${whereClause}) AND a.id IN (${idPlaceholders})
      ORDER BY COALESCE(a.published_at, a.fetched_at) ${dir},
               a.id ${dir}
    `;
    return db.prepare(query).all(...whereParams, ...articleIds);
  }

  const score = rankingScoreExpression('a');
  const query = `
    WITH ranked_article_ids AS (
      SELECT a.id, a.feed_id, a.published_at, a.fetched_at,
             ${score} AS rank_score,
             ROW_NUMBER() OVER (
               PARTITION BY a.feed_id, a.read
               ORDER BY ${score} DESC,
                        COALESCE(a.published_at, a.fetched_at) DESC,
                        a.id DESC
             ) AS feed_rank
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE ${whereClause}
    )
    SELECT ${ARTICLE_COLUMNS}
    FROM ranked_article_ids p
    JOIN articles a ON a.id = p.id
    JOIN feeds f ON f.id = a.feed_id
    WHERE p.id IN (${idPlaceholders})
    ORDER BY p.rank_score - MIN((p.feed_rank - 1) * 2.5, 15) DESC,
             COALESCE(p.published_at, p.fetched_at) DESC,
             p.id DESC
  `;

  return db.prepare(query).all(...whereParams, ...articleIds);
}

export const rankingOrderExpression = rankingScoreExpression;
