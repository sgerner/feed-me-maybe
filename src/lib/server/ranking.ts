import type Database from 'better-sqlite3';
import { normalizeCategory } from '#lib/category.ts';
import {
  ArticleCursorError,
  parseArticleSort,
  parseStrictArticleSort,
  type ArticleCursor,
  type ArticleSort,
} from '#lib/constants/article-sort.ts';

export {
  ArticleCursorError,
  parseArticleSort,
  parseStrictArticleSort,
  type ArticleCursor,
  type ArticleSort,
};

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

export function effectiveTimestampExpression(alias = 'a'): string {
  const prefix = alias ? `${alias}.` : '';
  return `COALESCE(${prefix}published_at, ${prefix}fetched_at)`;
}

export function savedTimestampExpression(alias = 'a'): string {
  const prefix = alias ? `${alias}.` : '';
  return `COALESCE(${prefix}saved_at, ${prefix}updated_at, ${prefix}fetched_at)`;
}

export function savedOrderByClause(alias = 'a'): string {
  const prefix = alias ? `${alias}.` : '';
  return `${savedTimestampExpression(alias)} DESC, ${prefix}id DESC`;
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
  return `(MAX(0.0, (${nowExpr} - ${effectiveTimestampExpression(alias)}) / 86400000.0))`;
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

export function chronologicalOrderByClause(
  sort: 'newest' | 'oldest',
  alias = 'a',
): string {
  const dir = sort === 'oldest' ? 'ASC' : 'DESC';
  const prefix = alias ? `${alias}.` : '';
  return `${effectiveTimestampExpression(alias)} ${dir}, ${prefix}id ${dir}`;
}

export function diversifiedScoreExpression(alias?: string): string {
  const prefix = alias ? `${alias}.` : '';
  return `(${prefix}rank_score - MIN((${prefix}feed_rank - 1) * 2.5, 15))`;
}

export function diversifiedOrderByClause(alias?: string): string {
  return `${diversifiedScoreExpression(alias)} DESC, ${chronologicalOrderByClause('newest', alias ?? '')}`;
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

export function buildSnapshotVisibleClause(
  alias: string,
  snapshotAt: number,
): { sql: string; params: [number, number, number, number] } {
  const snapshotSecondMs = Math.floor(snapshotAt / 1000) * 1000;
  return {
    sql: `(${alias}.hidden = 0 OR (${alias}.hidden_at IS NOT NULL AND (${alias}.hidden_at >= ? OR (${alias}.hidden_at % 1000 = 0 AND ${alias}.hidden_at >= ?)))) AND (${alias}.thumbs_down = 0 OR (${alias}.rejected_at IS NOT NULL AND (${alias}.rejected_at >= ? OR (${alias}.rejected_at % 1000 = 0 AND ${alias}.rejected_at >= ?))))`,
    params: [snapshotAt, snapshotSecondMs, snapshotAt, snapshotSecondMs],
  };
}

export function buildArticleCursorWhereClause(
  cursor: ArticleCursor,
  options: {
    idExpr?: string;
    timestampExpr?: string;
    scoreExpr?: string;
  } = {},
): { sql: string; params: Array<string | number> } {
  const idExpr = options.idExpr ?? 'id';
  const tsExpr = options.timestampExpr ?? 'effective_ts';
  if (cursor.sort === 'ranked') {
    const scoreExpr = options.scoreExpr ?? 'effective_score';
    const cursorScore = Number(cursor.score ?? 0);
    return {
      sql: `${idExpr} != ? AND (${scoreExpr} < ? OR (${scoreExpr} = ? AND ${tsExpr} < ?) OR (${scoreExpr} = ? AND ${tsExpr} = ? AND ${idExpr} < ?))`,
      params: [
        cursor.id,
        cursorScore,
        cursorScore,
        cursor.timestamp,
        cursorScore,
        cursor.timestamp,
        cursor.id,
      ],
    };
  }

  const cmp = cursor.sort === 'oldest' ? '>' : '<';
  return {
    sql: `${idExpr} != ? AND (${tsExpr} ${cmp} ? OR (${tsExpr} = ? AND ${idExpr} ${cmp} ?))`,
    params: [cursor.id, cursor.timestamp, cursor.timestamp, cursor.id],
  };
}

export function buildFeedDiversityCte(
  whereClause: string,
  options: {
    cteName?: string;
    partitionBy?: string;
    referenceTimeMs?: number;
    windowOrderPrefix?: string;
  } = {},
): string {
  const cteName = options.cteName ?? 'ranked_article_ids';
  const partitionBy = options.partitionBy ?? 'a.feed_id, a.read';
  const score = rankingScoreExpression('a', options.referenceTimeMs);
  const windowOrderPrefix = options.windowOrderPrefix ?? '';
  return `${cteName} AS (
      SELECT a.id, a.feed_id, a.read, a.hidden, a.thumbs_down, a.published_at, a.fetched_at,
             ${score} AS rank_score,
             ROW_NUMBER() OVER (
               PARTITION BY ${partitionBy}
               ORDER BY ${windowOrderPrefix}${score} DESC,
                        ${chronologicalOrderByClause('newest', 'a')}
             ) AS feed_rank
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE ${whereClause}
    )`;
}

export type GlobalStreamFilterOptions = {
  category?: string | null;
  unreadOnly?: boolean;
  unreadSnapshotAt?: number;
  visibleSnapshotAt?: number;
  includeArticleId?: string;
  anchorVisibility?: boolean;
  feedId?: string | null;
  snapshotAt?: number;
  excludeIds?: readonly string[];
};

export function buildGlobalStreamFilter(
  options: GlobalStreamFilterOptions = {},
): { whereClause: string; params: Array<string | number> } {
  const parts: string[] = [];
  const params: Array<string | number> = [];

  if (!options.feedId) {
    parts.push('f.enabled = 1');
  }
  if (
    options.visibleSnapshotAt !== undefined &&
    Number.isSafeInteger(options.visibleSnapshotAt)
  ) {
    const snapshotVisible = buildSnapshotVisibleClause(
      'a',
      options.visibleSnapshotAt,
    );
    parts.push(snapshotVisible.sql);
    params.push(...snapshotVisible.params);
  } else if (options.includeArticleId && options.anchorVisibility !== false) {
    parts.push('((a.hidden = 0 AND a.thumbs_down = 0) OR a.id = ?)');
    params.push(options.includeArticleId);
  } else {
    parts.push('a.hidden = 0', 'a.thumbs_down = 0');
  }

  const category = normalizeCategory(options.category);
  if (category) {
    parts.push('normalize_category(f.category) = ?');
    params.push(category);
  }

  if (options.unreadOnly) {
    if (
      options.unreadSnapshotAt !== undefined &&
      Number.isSafeInteger(options.unreadSnapshotAt)
    ) {
      const snapshotUnread = buildSnapshotUnreadClause(
        'a',
        options.unreadSnapshotAt,
      );
      parts.push(snapshotUnread.sql);
      params.push(...snapshotUnread.params);
    } else if (options.includeArticleId) {
      parts.push('(a.read = 0 OR a.id = ?)');
      params.push(options.includeArticleId);
    } else {
      parts.push('a.read = 0');
    }
  }

  if (options.feedId) {
    parts.push('a.feed_id = ?');
    params.push(options.feedId);
  }

  if (
    options.snapshotAt !== undefined &&
    Number.isSafeInteger(options.snapshotAt)
  ) {
    parts.push('a.fetched_at <= ?');
    params.push(options.snapshotAt);
  }

  if (options.excludeIds && options.excludeIds.length > 0) {
    parts.push(`a.id NOT IN (${options.excludeIds.map(() => '?').join(', ')})`);
    params.push(...options.excludeIds);
  }

  return {
    whereClause: parts.join(' AND '),
    params,
  };
}

const ARTICLE_COLUMNS = `
  a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author, a.summary, a.image_url, a.categories,
  a.published_at, a.fetched_at, a.read, a.saved, a.hidden, a.thumbs_up, a.thumbs_down,
  a.heuristic_score, a.combined_score,
  f.title as feed_title, f.category as feed_category, f.url as feed_url, f.open_mode as feed_open_mode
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
    retainSnapshotRanks?: boolean;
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
    retainSnapshotRanks = false,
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
    const tsExpr = effectiveTimestampExpression('a');
    const whereParts = [`(${preWindowWhere})`];
    const queryParams: unknown[] = [...preWindowParams];

    if (postWindowUnreadOnly) {
      whereParts.push('a.read = 0');
    }

    if (decodedCursor) {
      const cursorClause = buildArticleCursorWhereClause(decodedCursor, {
        idExpr: 'a.id',
        timestampExpr: tsExpr,
      });
      whereParts.push(cursorClause.sql);
      queryParams.push(...cursorClause.params);
    } else if (cleanExcludeIds.length > 0) {
      whereParts.push(
        `a.id NOT IN (${cleanExcludeIds.map(() => '?').join(', ')})`,
      );
      queryParams.push(...cleanExcludeIds);
    }

    const query = `
      WITH page AS (
        SELECT a.id,
               ${tsExpr} AS effective_ts
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${whereParts.join(' AND ')}
        ORDER BY ${chronologicalOrderByClause(sort, 'a')}
        LIMIT ? OFFSET ?
      )
      SELECT ${ARTICLE_COLUMNS},
             p.effective_ts AS _cursor_ts
      FROM page p
      JOIN articles a ON a.id = p.id
      JOIN feeds f ON f.id = a.feed_id
      ORDER BY p.effective_ts ${dir}, p.id ${dir}
    `;
    return db
      .prepare(query)
      .all(...queryParams, limit, effectiveOffset) as InternalScoredRow[];
  }

  const postWhereParts = ['hidden = 0', 'thumbs_down = 0'];
  const postWhereParams: unknown[] = [];

  if (postWindowUnreadOnly) {
    postWhereParts.push('read = 0');
  }

  if (decodedCursor) {
    const cursorClause = buildArticleCursorWhereClause(decodedCursor);
    postWhereParts.push(cursorClause.sql);
    postWhereParams.push(...cursorClause.params);
  } else if (cleanExcludeIds.length > 0) {
    postWhereParts.push(
      `id NOT IN (${cleanExcludeIds.map(() => '?').join(', ')})`,
    );
    postWhereParams.push(...cleanExcludeIds);
  }

  // In snapshot-bounded continuation queries, preWindowWhere retains items that
  // were visible (and unread, for unreadOnly) at snapshotAt so hiding or
  // rejecting a Page 1 item does not shift Page 2 feed_rank values. For unread
  // streams, keeping non-dismissed items read after snapshotAt ahead of unread
  // siblings preserves initial diversity penalties even if read interactions
  // recompute synthetic heuristic scores, without promoting lower-ranked hidden
  // or rejected items ahead of visible siblings.
  const windowOrderPrefix =
    referenceTimeMs !== undefined && retainSnapshotRanks && postWindowUnreadOnly
      ? 'CASE WHEN a.read = 1 AND a.hidden = 0 AND a.thumbs_down = 0 THEN 0 ELSE 1 END ASC, '
      : '';

  const diversityCte = buildFeedDiversityCte(preWindowWhere, {
    partitionBy: `a.feed_id, ${partitionReadExpr}`,
    referenceTimeMs,
    windowOrderPrefix,
  });

  const query = `
    WITH ${diversityCte},
    scored_articles AS (
      SELECT id,
             read,
             hidden,
             thumbs_down,
             ${effectiveTimestampExpression('')} AS effective_ts,
             ${diversifiedScoreExpression()} AS effective_score
      FROM ranked_article_ids
    ),
    page AS (
      SELECT id, effective_score, effective_ts
      FROM scored_articles
      WHERE ${postWhereParts.join(' AND ')}
      ORDER BY effective_score DESC, effective_ts DESC, id DESC
      LIMIT ? OFFSET ?
    )
    SELECT ${ARTICLE_COLUMNS},
           p.effective_score AS _cursor_score,
           p.effective_ts AS _cursor_ts
    FROM page p
    JOIN articles a ON a.id = p.id
    JOIN feeds f ON f.id = a.feed_id
    ORDER BY p.effective_score DESC, p.effective_ts DESC, p.id DESC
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

  const unreadOnly = Boolean(options.unreadOnly);
  const useSnapshotRetention = Boolean(
    decodedCursor ||
    (options.offset ?? 0) > 0 ||
    (options.excludeIds?.length ?? 0) > 0,
  );
  const { whereClause: preWindowWhere, params: preWindowParams } =
    buildGlobalStreamFilter({
      category: options.category,
      feedId: options.feedId,
      unreadOnly: sort === 'ranked' && unreadOnly,
      unreadSnapshotAt:
        sort === 'ranked' && unreadOnly && useSnapshotRetention
          ? snapshotAt
          : undefined,
      visibleSnapshotAt:
        sort === 'ranked' && useSnapshotRetention ? snapshotAt : undefined,
      snapshotAt,
    });

  let partitionReadExpr = 'a.read';
  let partitionParams: unknown[] = [];

  if (sort === 'ranked') {
    if (unreadOnly) {
      partitionReadExpr = '0';
    } else if (useSnapshotRetention) {
      const snapshotUnread = buildSnapshotUnreadClause('a', snapshotAt);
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
    retainSnapshotRanks: useSnapshotRetention,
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
    const query = `
      SELECT ${ARTICLE_COLUMNS}
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE (${whereClause}) AND a.id IN (${idPlaceholders})
      ORDER BY ${chronologicalOrderByClause(sort, 'a')}
    `;
    return db.prepare(query).all(...whereParams, ...articleIds);
  }

  const query = `
    WITH ${buildFeedDiversityCte(whereClause)}
    SELECT ${ARTICLE_COLUMNS}
    FROM ranked_article_ids p
    JOIN articles a ON a.id = p.id
    JOIN feeds f ON f.id = a.feed_id
    WHERE p.id IN (${idPlaceholders})
    ORDER BY ${diversifiedOrderByClause('p')}
  `;

  return db.prepare(query).all(...whereParams, ...articleIds);
}

export const rankingOrderExpression = rankingScoreExpression;
