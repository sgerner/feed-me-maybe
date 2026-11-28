import type Database from 'better-sqlite3';

export type ArticleNeighbors = {
  previous: string | null;
  next: string | null;
};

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
