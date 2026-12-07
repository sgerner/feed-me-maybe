import type Database from 'better-sqlite3';

export type ArticleNeighbors = {
  previous: string | null;
  next: string | null;
};

export function queryKeysetNeighbors(
  db: Database.Database,
  options: {
    fromClause: string;
    whereClause: string;
    whereParams?: ReadonlyArray<string | number>;
    sortExpr: string;
    idExpr?: string;
    targetSortValue: number;
    articleId: string;
    ascending?: boolean;
  },
): ArticleNeighbors {
  const idExpr = options.idExpr ?? 'a.id';
  const whereParams = options.whereParams ?? [];
  const ascending = Boolean(options.ascending);
  // Prevent SQLite from picking `idx_articles_search_counts` (`WHERE read = 0`),
  // an unordered covering count index that forces a temp B-tree sort instead of
  // walking the chronological/saved/recovery order index for `LIMIT 1` seeks.
  const seekWhereClause = options.whereClause.replace(
    /\b((?:a\.)?read)\s*=\s*0\b/g,
    '+$1 = 0',
  );

  const seekNeighbor = (seekHigher: boolean): string | null => {
    const boundOp = seekHigher ? '>=' : '<=';
    const tupleOp = seekHigher ? '>' : '<';
    const order = seekHigher ? 'ASC' : 'DESC';
    const row = db
      .prepare(
        `
        SELECT ${idExpr} AS id
        FROM ${options.fromClause}
        WHERE ${seekWhereClause}
          AND ${options.sortExpr} ${boundOp} ?
          AND (${options.sortExpr}, ${idExpr}) ${tupleOp} (?, ?)
        ORDER BY ${options.sortExpr} ${order}, ${idExpr} ${order}
        LIMIT 1
      `,
      )
      .get(
        ...whereParams,
        options.targetSortValue,
        options.targetSortValue,
        options.articleId,
      ) as { id: string } | undefined;
    return row?.id ?? null;
  };

  return {
    previous: seekNeighbor(!ascending),
    next: seekNeighbor(ascending),
  };
}

export function queryRankedFeedKeysetNeighbors(
  db: Database.Database,
  options: {
    articleId: string;
    feedId: string;
    unreadOnly: boolean;
    scoreExpr: string;
    targetScoreExpr: string;
    timestampExpr: string;
    targetTimestampExpr: string;
    resolveScoreExpressions?: (target: {
      read: number;
      hidden: number;
      rejected: number;
      thumbs_down: number;
      cleared_at: number | null;
    }) => { scoreExpr: string; targetScoreExpr: string };
    canAnchorRemovedTarget?: (target: {
      read: number;
      hidden: number;
      rejected: number;
      thumbs_down: number;
      cleared_at: number | null;
    }) => boolean;
  },
): ArticleNeighbors {
  const unreadClause = options.unreadOnly ? 'AND +a.read = 0' : '';
  let scoreExpr = options.scoreExpr;
  let targetScoreExpr = options.targetScoreExpr;

  if (options.resolveScoreExpressions) {
    const targetState = db
      .prepare(
        `
        SELECT
          target.read,
          target.hidden,
          COALESCE(target.rejected, 0) AS rejected,
          target.thumbs_down,
          target.cleared_at
        FROM articles target
        JOIN feeds f ON f.id = target.feed_id
        WHERE target.id = ? AND target.feed_id = ?
      `,
      )
      .get(options.articleId, options.feedId) as
      | {
          read: number;
          hidden: number;
          rejected: number;
          thumbs_down: number;
          cleared_at: number | null;
        }
      | undefined;
    if (!targetState) {
      return { previous: null, next: null };
    }
    const isRemovedFromScope =
      targetState.hidden !== 0 ||
      targetState.rejected !== 0 ||
      targetState.thumbs_down !== 0 ||
      targetState.cleared_at !== null ||
      (options.unreadOnly && targetState.read !== 0);
    if (
      isRemovedFromScope &&
      options.canAnchorRemovedTarget &&
      !options.canAnchorRemovedTarget(targetState)
    ) {
      return { previous: null, next: null };
    }
    const resolved = options.resolveScoreExpressions(targetState);
    scoreExpr = resolved.scoreExpr;
    targetScoreExpr = resolved.targetScoreExpr;
  }

  const row = db
    .prepare(
      `
      WITH target_row AS (
        SELECT
          target.id,
          target.feed_id,
          target.read,
          target.hidden,
          COALESCE(target.rejected, 0) AS rejected,
          target.thumbs_down,
          target.cleared_at,
          ${targetScoreExpr} AS target_score,
          ${options.targetTimestampExpr} AS target_ts
        FROM articles target
        JOIN feeds f ON f.id = target.feed_id
        WHERE target.id = ? AND target.feed_id = ?
      )
      SELECT
        target_row.read,
        target_row.hidden,
        target_row.rejected,
        target_row.thumbs_down,
        target_row.cleared_at,
        (
          SELECT a.id
          FROM articles a
          WHERE a.hidden = 0 AND a.thumbs_down = 0 AND COALESCE(a.rejected, 0) = 0 AND a.cleared_at IS NULL AND a.feed_id = target_row.feed_id AND a.id != target_row.id ${unreadClause}
            AND (${scoreExpr}, ${options.timestampExpr}, a.id)
              > (target_row.target_score, target_row.target_ts, target_row.id)
          ORDER BY ${scoreExpr} ASC, ${options.timestampExpr} ASC, a.id ASC
          LIMIT 1
        ) AS previous_id,
        (
          SELECT a.id
          FROM articles a
          WHERE a.hidden = 0 AND a.thumbs_down = 0 AND COALESCE(a.rejected, 0) = 0 AND a.cleared_at IS NULL AND a.feed_id = target_row.feed_id AND a.id != target_row.id ${unreadClause}
            AND (${scoreExpr}, ${options.timestampExpr}, a.id)
              < (target_row.target_score, target_row.target_ts, target_row.id)
          ORDER BY ${scoreExpr} DESC, ${options.timestampExpr} DESC, a.id DESC
          LIMIT 1
        ) AS next_id
      FROM target_row
    `,
    )
    .get(options.articleId, options.feedId) as
    | {
        read: number;
        hidden: number;
        rejected: number;
        thumbs_down: number;
        cleared_at: number | null;
        previous_id: string | null;
        next_id: string | null;
      }
    | undefined;
  if (!row) {
    return { previous: null, next: null };
  }

  if (!options.resolveScoreExpressions) {
    const isRemovedFromScope =
      row.hidden !== 0 ||
      row.rejected !== 0 ||
      row.thumbs_down !== 0 ||
      row.cleared_at !== null ||
      (options.unreadOnly && row.read !== 0);
    if (
      isRemovedFromScope &&
      options.canAnchorRemovedTarget &&
      !options.canAnchorRemovedTarget(row)
    ) {
      return { previous: null, next: null };
    }
  }

  return {
    previous: row.previous_id ?? null,
    next: row.next_id ?? null,
  };
}

export function queryWindowNeighbors(
  db: Database.Database,
  options: {
    withCtes?: string[];
    fromClause: string;
    whereClause?: string;
    idColumn?: string;
    orderBy?: string;
    params?: ReadonlyArray<string | number>;
    articleId: string;
  },
): ArticleNeighbors {
  const idColumn = options.idColumn ?? 'id';
  const overClause = options.orderBy ? `ORDER BY ${options.orderBy}` : '';
  const whereSql = options.whereClause
    ? `\n    WHERE ${options.whereClause}`
    : '';
  const ctes = [
    ...(options.withCtes ?? []),
    `ordered AS (
      SELECT ${idColumn} AS id,
             LAG(${idColumn}) OVER (${overClause}) AS previous_id,
             LEAD(${idColumn}) OVER (${overClause}) AS next_id
      FROM ${options.fromClause}${whereSql}
    )`,
  ];

  const row = db
    .prepare(
      `WITH ${ctes.join(',\n')}\nSELECT previous_id, next_id FROM ordered WHERE id = ?`,
    )
    .get(...(options.params ?? []), options.articleId) as
    { previous_id: string | null; next_id: string | null } | undefined;

  return {
    previous: row?.previous_id ?? null,
    next: row?.next_id ?? null,
  };
}
