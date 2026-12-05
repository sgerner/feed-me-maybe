import type Database from 'better-sqlite3';
import type { OfflineArticle } from '#lib/offline/types.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  ArticleCursorError,
  decodeArticleCursor,
  encodeArticleCursor,
  type ArticleCursor,
} from '#lib/server/ranking.ts';
import {
  captureStateSnapshot,
  getServerStateRevision,
} from '#lib/server/state-revision.ts';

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
  snapshotRevision?: number;
  cursor?: string | ArticleCursor;
  excludeIds?: string[];
  requestedIds?: string[];
};

export type HistoryArticlesQueryResult = {
  articles: HistoryArticleRow[];
  page: number;
  totalPages: number;
  totalArticles: number;
  hasMore: boolean;
  nextCursor: string | null;
  snapshotAt: number;
  snapshotRevision: number;
};

const SAFE_UI_META_SQL =
  "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";
const SAFE_PRIOR_UI_META_SQL =
  "CASE WHEN json_valid(prior_ui.metadata) THEN prior_ui.metadata ELSE '{}' END";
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
          OR COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.auto'), 0) = 0
        )
        AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
      ORDER BY ui.timestamp DESC, ui.rowid DESC
      LIMIT 1
    ), '') != 'hide'
    AND COALESCE((
      SELECT CASE
        WHEN ui.interaction_type = 'hide'
          AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.auto'), 0) = 1
          AND json_extract(${SAFE_UI_META_SQL}, '$.reason') = 'hide_on_open'
        THEN 1
        ELSE 0
      END
      FROM user_interactions ui
      WHERE ui.article_id = ${alias}.id
        AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
        AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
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

const HISTORY_IN_CHUNK_SIZE = 400;

export function getPureHideOnOpenArticleIds(
  articleIds: string[],
  dbOverride?: Database.Database,
): Set<string> {
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  const matched = new Set<string>();
  if (!uniqueIds.length) return matched;

  const db = dbOverride ?? getDb();
  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += HISTORY_IN_CHUNK_SIZE
  ) {
    const chunk = uniqueIds.slice(offset, offset + HISTORY_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `SELECT a.id
         FROM articles a
         WHERE a.id IN (${chunk.map(() => '?').join(', ')})
           AND ${buildPureHideOnOpenWhereClause('a')}`,
      )
      .all(...chunk) as Array<{ id: string }>;
    for (const row of rows) {
      matched.add(row.id);
    }
  }
  return matched;
}

export function hasPureHideOnOpen(articleId: string): boolean {
  return getPureHideOnOpenArticleIds([articleId]).has(articleId);
}

export function markHideOnOpenInteractionsUndoneBatch(
  articleIds: string[],
  now: number,
  undoOperationId?: string,
): number {
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return 0;

  const db = getDb();
  const safeMeta = "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";
  let updatedCount = 0;

  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += HISTORY_IN_CHUNK_SIZE
  ) {
    const chunk = uniqueIds.slice(offset, offset + HISTORY_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const result = undoOperationId
      ? db
          .prepare(
            `UPDATE user_interactions
             SET metadata = json_set(
               ${safeMeta},
               '$.auto', json('true'),
               '$.reason', 'hide_on_open',
               '$.undone_at', ?,
               '$.undo_operation_id', ?
             )
             WHERE article_id IN (${placeholders})
               AND interaction_type = 'hide'
               AND COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 1
               AND json_extract(${safeMeta}, '$.reason') = 'hide_on_open'
               AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0`,
          )
          .run(now, undoOperationId, ...chunk)
      : db
          .prepare(
            `UPDATE user_interactions
             SET metadata = json_set(
               ${safeMeta},
               '$.auto', json('true'),
               '$.reason', 'hide_on_open',
               '$.undone_at', ?
             )
             WHERE article_id IN (${placeholders})
               AND interaction_type = 'hide'
               AND COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 1
               AND json_extract(${safeMeta}, '$.reason') = 'hide_on_open'
               AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0`,
          )
          .run(now, ...chunk);
    updatedCount += result.changes;
  }

  return updatedCount;
}

export function markHideOnOpenInteractionsUndone(
  articleId: string,
  now: number,
  undoOperationId?: string,
): number {
  return markHideOnOpenInteractionsUndoneBatch(
    [articleId],
    now,
    undoOperationId,
  );
}

function buildPostWatermarkReadExclusionClause(
  alias: string,
  ashId: number,
  uiId: number,
): { sql: string; params: [number, number, number, number] } {
  return {
    sql: `NOT (
      COALESCE((
        SELECT json_extract(ash.before_state, '$.read')
        FROM article_state_history ash
        WHERE ash.article_id = ${alias}.id
          AND ash.rowid > ?
          AND ash.undone_at IS NULL
          AND json_valid(ash.before_state) = 1
        ORDER BY ash.rowid ASC
        LIMIT 1
      ), -1) = 0
      OR (
        NOT EXISTS (
          SELECT 1
          FROM article_state_history ash
          WHERE ash.article_id = ${alias}.id
            AND ash.rowid > ?
            AND ash.undone_at IS NULL
        )
        AND EXISTS (
          SELECT 1
          FROM user_interactions ui
          WHERE ui.article_id = ${alias}.id
            AND ui.rowid > ?
            AND (
              ui.interaction_type = 'read'
              OR (
                ui.interaction_type = 'open'
                AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.already_read'), 0) = 0
              )
            )
            AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
        )
        AND NOT EXISTS (
          SELECT 1
          FROM user_interactions prior_ui
          WHERE prior_ui.article_id = ${alias}.id
            AND prior_ui.rowid <= ?
            AND prior_ui.interaction_type IN ('read', 'open')
            AND COALESCE(json_extract(${SAFE_PRIOR_UI_META_SQL}, '$.undone_at'), 0) = 0
        )
      )
    )`,
    params: [ashId, ashId, uiId, uiId],
  };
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

  const decodedCursor =
    typeof options.cursor === 'string'
      ? decodeArticleCursor(options.cursor, 'newest', 'history')
      : options.cursor;
  if (decodedCursor) {
    if (decodedCursor.sort !== 'newest') {
      throw new ArticleCursorError(
        'History articles cursor only supports newest sort',
      );
    }
    if (decodedCursor.scope !== 'history') {
      throw new ArticleCursorError(
        'Cursor scope does not match requested stream',
      );
    }
    if (
      options.snapshotAt !== undefined &&
      options.snapshotAt !== decodedCursor.snapshotAt
    ) {
      throw new ArticleCursorError(
        'Cursor snapshot does not match requested snapshotAt',
      );
    }
    if (
      options.snapshotRevision !== undefined &&
      options.snapshotRevision !== decodedCursor.revision
    ) {
      throw new ArticleCursorError(
        'Cursor revision does not match requested snapshotRevision',
      );
    }
  }

  const currentServerRevision = getServerStateRevision(db);
  const initialSnapshot = decodedCursor
    ? null
    : captureStateSnapshot(
        db,
        typeof options.snapshotAt === 'number' &&
          Number.isSafeInteger(options.snapshotAt) &&
          options.snapshotAt > 0
          ? options.snapshotAt
          : undefined,
      );
  const effectiveSnapshotAt =
    decodedCursor?.snapshotAt ?? initialSnapshot!.snapshotAt;
  const snapshotRevision =
    decodedCursor?.revision ??
    (typeof options.snapshotRevision === 'number' &&
    Number.isSafeInteger(options.snapshotRevision) &&
    options.snapshotRevision >= 0
      ? options.snapshotRevision
      : initialSnapshot!.revision);
  const snapshotAshId =
    decodedCursor?.ashId ?? initialSnapshot?.historyWatermark;
  const snapshotUiId =
    decodedCursor?.uiId ?? initialSnapshot?.interactionWatermark;

  const hasExplicitSnapshot = Boolean(
    !decodedCursor &&
    typeof options.snapshotAt === 'number' &&
    Number.isSafeInteger(options.snapshotAt) &&
    options.snapshotAt > 0,
  );

  const filterWhere: string[] = [buildHistoryVisibleWhereClause('a')];
  const filterParams: Array<string | number> = [];

  if (hasExplicitSnapshot) {
    filterWhere.push(`${readExpr} <= ?`);
    filterParams.push(effectiveSnapshotAt);
  }

  if (
    decodedCursor &&
    decodedCursor.ashId !== undefined &&
    decodedCursor.uiId !== undefined &&
    decodedCursor.revision !== undefined &&
    currentServerRevision !== decodedCursor.revision
  ) {
    const watermarkClause = buildPostWatermarkReadExclusionClause(
      'a',
      decodedCursor.ashId,
      decodedCursor.uiId,
    );
    filterWhere.push(watermarkClause.sql);
    filterParams.push(...watermarkClause.params);
  }

  const countRow = decodedCursor
    ? null
    : (db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE ${filterWhere.join(' AND ')}`,
        )
        .get(...filterParams) as { count: number } | undefined);
  const totalArticles = Number(countRow?.count ?? 0);
  const totalPages = Math.max(1, Math.ceil(totalArticles / limit));

  const queryWhere = [...filterWhere];
  const queryParams = [...filterParams];
  if (options.requestedIds !== undefined) {
    const requestedIds = Array.from(
      new Set(
        options.requestedIds.filter((id) => id.length > 0 && id.length <= 128),
      ),
    ).slice(0, 100);
    if (requestedIds.length === 0) {
      return {
        articles: [],
        page,
        totalPages,
        totalArticles,
        hasMore: false,
        nextCursor: null,
        snapshotAt: effectiveSnapshotAt,
        snapshotRevision,
      };
    }
    queryWhere.push(`a.id IN (${requestedIds.map(() => '?').join(', ')})`);
    queryParams.push(...requestedIds);
  }

  if (decodedCursor) {
    queryWhere.push(`${readExpr} <= ?`);
    queryWhere.push(`(${readExpr}, a.id) < (?, ?)`);
    queryParams.push(
      decodedCursor.timestamp,
      decodedCursor.timestamp,
      decodedCursor.id,
    );
  } else {
    const excludeIds = (options.excludeIds || []).filter(Boolean).slice(0, 200);
    if (excludeIds.length > 0) {
      queryWhere.push(`a.id NOT IN (${excludeIds.map(() => '?').join(', ')})`);
      queryParams.push(...excludeIds);
    }
  }

  const effectiveOffset = decodedCursor ? 0 : offset;

  const rows = db
    .prepare(
      `SELECT a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author, a.summary, a.image_url,
              a.categories, a.published_at, a.fetched_at, a.updated_at, a.read, a.read_at, a.saved,
              a.hidden, a.thumbs_up, a.boosted, a.thumbs_down, a.rejected,
              a.heuristic_score, a.combined_score,
              CASE WHEN a.hidden = 1 THEN 1 ELSE 0 END AS hide_on_open,
              ${readExpr} AS _cursor_ts,
              f.title AS feed_title, f.url AS feed_url,
              f.site_url AS feed_site_url, f.category AS feed_category,
              f.open_mode AS feed_open_mode,
              f.enabled AS feed_enabled
       FROM articles a
       CROSS JOIN feeds f ON f.id = a.feed_id
       WHERE ${queryWhere.join(' AND ')}
       ORDER BY ${readExpr} DESC, a.id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...queryParams, limit + 1, effectiveOffset) as Array<
    Omit<HistoryArticleRow, 'hide_on_open' | 'rejected'> & {
      hide_on_open: number;
      rejected: number;
      _cursor_ts: number;
    }
  >;

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = pageRows.at(-1);
  const nextCursor =
    hasMore && lastRow && options.requestedIds === undefined
      ? encodeArticleCursor({
          sort: 'newest',
          snapshotAt: effectiveSnapshotAt,
          scope: 'history',
          revision: snapshotRevision,
          ...(typeof snapshotAshId === 'number'
            ? { ashId: snapshotAshId }
            : {}),
          ...(typeof snapshotUiId === 'number' ? { uiId: snapshotUiId } : {}),
          timestamp: Number(lastRow._cursor_ts ?? 0),
          id: String(lastRow.id),
        })
      : null;

  const articles: HistoryArticleRow[] = pageRows.map(
    ({ _cursor_ts, ...row }) => {
      void _cursor_ts;
      return {
        ...row,
        read: Boolean(row.read),
        saved: Boolean(row.saved),
        hidden: Boolean(row.hidden),
        thumbs_up: Boolean(row.thumbs_up),
        boosted: Boolean(row.boosted),
        thumbs_down: Boolean(row.thumbs_down),
        rejected: Boolean(row.rejected || row.thumbs_down),
        hide_on_open: Boolean(row.hide_on_open),
      };
    },
  );

  return {
    articles,
    page,
    totalPages,
    totalArticles,
    hasMore,
    nextCursor,
    snapshotAt: effectiveSnapshotAt,
    snapshotRevision,
  };
}
