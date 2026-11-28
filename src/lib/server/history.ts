import type { OfflineArticle } from '#lib/offline/types.ts';
import { getDb } from '#lib/server/db/index.ts';

export const DEFAULT_HISTORY_PAGE_LIMIT = 25;

export type HistoryArticleRow = OfflineArticle & {
  read_at: number | null;
  hide_on_open: boolean;
};

export type HistoryArticlesQueryOptions = {
  page?: number;
  limit?: number;
  offset?: number;
  snapshotAt?: number;
  excludeIds?: string[];
};

export type HistoryArticlesQueryResult = {
  articles: HistoryArticleRow[];
  page: number;
  totalPages: number;
  totalArticles: number;
};

export function readOrderExpression(alias = 'a'): string {
  return `COALESCE(${alias}.read_at, ${alias}.updated_at, ${alias}.fetched_at)`;
}

/**
 * Matches hidden articles whose active hide state comes solely from automatic
 * `hide_on_open` state management (excluding rejections, feed-cleared items,
 * manual hides, bare `hidden = 1` rows without interaction history, and
 * `preference_model` auto-hides).
 */
export function buildPureHideOnOpenWhereClause(alias = 'a'): string {
  const safeMeta =
    "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";
  return `(
    ${alias}.hidden = 1
    AND COALESCE(${alias}.rejected, 0) = 0
    AND COALESCE(${alias}.thumbs_down, 0) = 0
    AND ${alias}.cleared_at IS NULL
    AND COALESCE((
      SELECT ui.interaction_type
      FROM user_interactions ui
      WHERE ui.article_id = ${alias}.id
        AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
        AND (
          ui.interaction_type != 'hide'
          OR COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 0
        )
        AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
      ORDER BY ui.timestamp DESC, ui.rowid DESC
      LIMIT 1
    ), '') != 'hide'
    AND COALESCE((
      SELECT CASE
        WHEN ui.interaction_type = 'hide'
          AND COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 1
          AND json_extract(${safeMeta}, '$.reason') = 'hide_on_open'
        THEN 1
        ELSE 0
      END
      FROM user_interactions ui
      WHERE ui.article_id = ${alias}.id
        AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
        AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
      ORDER BY ui.timestamp DESC, ui.rowid DESC
      LIMIT 1
    ), 0) = 1
  )`;
}

export function buildHistoryVisibleWhereClause(alias = 'a'): string {
  return `(
    ${alias}.read = 1
    AND ${alias}.cleared_at IS NULL
    AND COALESCE(${alias}.rejected, 0) = 0
    AND COALESCE(${alias}.thumbs_down, 0) = 0
    AND (
      ${alias}.hidden = 0
      OR ${buildPureHideOnOpenWhereClause(alias)}
    )
  )`;
}

export function hasPureHideOnOpen(articleId: string): boolean {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT 1 AS matched
       FROM articles a
       WHERE a.id = ?
         AND ${buildPureHideOnOpenWhereClause('a')}
       LIMIT 1`,
    )
    .get(articleId) as { matched: number } | undefined;
  return Boolean(row);
}

export function markHideOnOpenInteractionsUndone(
  articleId: string,
  now: number,
  undoOperationId?: string,
): number {
  const db = getDb();
  const safeMeta = "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";
  const rows = db
    .prepare(
      `SELECT id, metadata
       FROM user_interactions
       WHERE article_id = ?
         AND interaction_type = 'hide'
         AND COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 1
         AND json_extract(${safeMeta}, '$.reason') = 'hide_on_open'
         AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0`,
    )
    .all(articleId) as Array<{ id: string; metadata: string | null }>;
  if (!rows.length) return 0;

  const update = db.prepare(
    'UPDATE user_interactions SET metadata = ? WHERE id = ?',
  );
  for (const row of rows) {
    let parsed: Record<string, unknown> = {};
    if (row.metadata) {
      try {
        const candidate = JSON.parse(row.metadata) as unknown;
        if (
          candidate &&
          typeof candidate === 'object' &&
          !Array.isArray(candidate)
        ) {
          parsed = { ...(candidate as Record<string, unknown>) };
        }
      } catch {
        parsed = {};
      }
    }
    parsed.auto = true;
    parsed.reason = 'hide_on_open';
    parsed.undone_at = now;
    if (undoOperationId) {
      parsed.undo_operation_id = undoOperationId;
    }
    update.run(JSON.stringify(parsed), row.id);
  }
  return rows.length;
}

export function listHistoryArticles(
  options: HistoryArticlesQueryOptions = {},
): HistoryArticlesQueryResult {
  const db = getDb();
  const page = Math.max(1, Math.floor(options.page || 1));
  const limit = Math.min(
    200,
    Math.max(1, Math.floor(options.limit || DEFAULT_HISTORY_PAGE_LIMIT)),
  );
  const offset = Math.max(0, options.offset ?? (page - 1) * limit);
  const readExpr = readOrderExpression('a');

  const filterWhere: string[] = [buildHistoryVisibleWhereClause('a')];
  const filterParams: Array<string | number> = [];

  if (
    typeof options.snapshotAt === 'number' &&
    Number.isSafeInteger(options.snapshotAt) &&
    options.snapshotAt > 0
  ) {
    filterWhere.push(`${readExpr} <= ?`);
    filterParams.push(options.snapshotAt);
  }

  const countRow = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE ${filterWhere.join(' AND ')}`,
    )
    .get(...filterParams) as { count: number } | undefined;
  const totalArticles = Number(countRow?.count ?? 0);
  const totalPages = Math.max(1, Math.ceil(totalArticles / limit));

  const queryWhere = [...filterWhere];
  const queryParams = [...filterParams];
  const excludeIds = (options.excludeIds || []).filter(Boolean).slice(0, 200);
  if (excludeIds.length > 0) {
    queryWhere.push(`a.id NOT IN (${excludeIds.map(() => '?').join(', ')})`);
    queryParams.push(...excludeIds);
  }

  const rows = db
    .prepare(
      `SELECT a.id, a.feed_id, a.url, a.title, a.author, a.summary, a.image_url,
              a.published_at, a.fetched_at, a.read, a.read_at, a.saved,
              a.hidden, a.thumbs_up, a.thumbs_down,
              a.heuristic_score, a.combined_score,
              CASE WHEN a.hidden = 1 THEN 1 ELSE 0 END AS hide_on_open,
              f.title AS feed_title, f.url AS feed_url,
              f.site_url AS feed_site_url, f.open_mode AS feed_open_mode,
              f.enabled AS feed_enabled
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE ${queryWhere.join(' AND ')}
       ORDER BY ${readExpr} DESC, a.id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...queryParams, limit, offset) as Array<
    Omit<HistoryArticleRow, 'hide_on_open'> & { hide_on_open: number }
  >;

  const articles: HistoryArticleRow[] = rows.map((row) => ({
    ...row,
    read: Boolean(row.read),
    saved: Boolean(row.saved),
    hidden: Boolean(row.hidden),
    thumbs_up: Boolean(row.thumbs_up),
    thumbs_down: Boolean(row.thumbs_down),
    hide_on_open: Boolean(row.hide_on_open),
  }));

  return {
    articles,
    page,
    totalPages,
    totalArticles,
  };
}
