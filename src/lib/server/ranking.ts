import type Database from 'better-sqlite3';
import { PUBLICATION_CLOCK_SKEW_MS } from '#lib/publication-freshness.ts';
import { normalizeCategory } from '#lib/category.ts';
import {
  ArticleCursorError,
  parseArticleSort,
  parseSavedArticleSort,
  parseStrictArticleSort,
  parseStrictSavedArticleSort,
  type ArticleCursor,
  type ArticleCursorScope,
  type ArticleSort,
} from '#lib/constants/article-sort.ts';
import {
  captureStateSnapshot,
  getScoreHistoryWatermark,
  getServerStateRevision,
} from '#lib/server/state-revision.ts';
import { readingTimeSelectExpression } from '#lib/server/reading-time.ts';
import { resolveArticleDiscussionUrl } from '#lib/utils/article-links.ts';

export {
  ArticleCursorError,
  parseArticleSort,
  parseSavedArticleSort,
  parseStrictArticleSort,
  parseStrictSavedArticleSort,
  type ArticleCursor,
  type ArticleCursorScope,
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
export function effectiveScoreExpression(
  alias = 'a',
  scoreWatermark?: number,
): string {
  const liveExpr = `COALESCE(NULLIF(${alias}.combined_score, 0), ${alias}.heuristic_score, 0)`;
  if (!isNonNegativeSafeInt(scoreWatermark)) {
    return liveExpr;
  }
  return `COALESCE((SELECT sh.before_score FROM article_score_history sh WHERE sh.article_id = ${alias}.id AND sh.id > ${scoreWatermark} ORDER BY sh.id ASC LIMIT 1), ${liveExpr})`;
}

export function effectiveTimestampExpression(alias = 'a'): string {
  const prefix = alias ? `${alias}.` : '';
  return `COALESCE(${prefix}published_at, ${prefix}fetched_at)`;
}

export function savedTimestampExpression(alias = 'a'): string {
  const prefix = alias ? `${alias}.` : '';
  return `COALESCE(${prefix}saved_at, ${prefix}updated_at, ${prefix}fetched_at)`;
}

export function savedOrderByClause(
  alias = 'a',
  sort: ArticleSort = 'newest',
  referenceTimeMs?: number,
  scoreWatermark?: number,
): string {
  const prefix = alias ? `${alias}.` : '';
  if (sort === 'ranked') {
    return `${rankingScoreExpression(alias, referenceTimeMs, scoreWatermark)} DESC, ${savedTimestampExpression(alias)} DESC, ${prefix}id DESC`;
  }
  const dir = sort === 'oldest' ? 'ASC' : 'DESC';
  return `${savedTimestampExpression(alias)} ${dir}, ${prefix}id ${dir}`;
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

const MAX_RECENT_BOOST = 8;
const FEED_PENALTY = 2.5;
const MAX_FEED_PENALTY = 15;

export function rankingScoreExpression(
  alias = 'a',
  referenceTimeMs?: number,
  scoreWatermark?: number,
): string {
  const effective = effectiveScoreExpression(alias, scoreWatermark);
  const nowExpr = resolveReferenceTimeExpression(referenceTimeMs);
  // Keep in sync with scoreWithFreshness. Chronological queries still use
  // the indexed effectiveTimestampExpression unchanged.
  const undated = `${alias}.published_at IS NULL OR ${alias}.published_at > ${nowExpr} + ${PUBLICATION_CLOCK_SKEW_MS}`;
  const timestamp = `CASE WHEN ${undated} THEN ${alias}.fetched_at ELSE ${alias}.published_at END`;
  const ageDays = `MAX(0.0, (${nowExpr} - (${timestamp})) / 86400000.0)`;
  const recentBoost = `CASE
    WHEN ${undated} THEN 0
    WHEN ${alias}.published_at >= ${nowExpr} - 86400000 THEN ${MAX_RECENT_BOOST}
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
  return `(${prefix}rank_score - MIN((${prefix}feed_rank - 1) * ${FEED_PENALTY}, ${MAX_FEED_PENALTY}))`;
}

export function diversifiedOrderByClause(alias?: string): string {
  return `${diversifiedScoreExpression(alias)} DESC, ${chronologicalOrderByClause('newest', alias ?? '')}`;
}

export type SnapshotWatermarks = {
  ashId?: number;
  uiId?: number;
  revisionChanged?: boolean;
};

const SAFE_UI_META_SQL =
  "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";
const SAFE_PRIOR_UI_META_SQL =
  "CASE WHEN json_valid(prior_ui.metadata) THEN prior_ui.metadata ELSE '{}' END";

function isValidCursorScope(value: unknown): value is ArticleCursorScope {
  return (
    value === 'live' ||
    value === 'saved' ||
    value === 'history' ||
    value === 'hidden'
  );
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function encodeArticleCursor(cursor: ArticleCursor): string {
  const payload: ArticleCursor = {
    sort: cursor.sort,
    snapshotAt: cursor.snapshotAt,
    ...(cursor.scope ? { scope: cursor.scope } : {}),
    ...(isNonNegativeSafeInt(cursor.revision)
      ? { revision: cursor.revision }
      : {}),
    ...(isNonNegativeSafeInt(cursor.ashId) ? { ashId: cursor.ashId } : {}),
    ...(isNonNegativeSafeInt(cursor.uiId) ? { uiId: cursor.uiId } : {}),
    ...(isNonNegativeSafeInt(cursor.shId) ? { shId: cursor.shId } : {}),
    ...(cursor.sort === 'ranked' ? { score: Number(cursor.score ?? 0) } : {}),
    timestamp: Number(cursor.timestamp),
    id: cursor.id,
  };
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

export function decodeArticleCursor(
  value: string,
  expectedSort: ArticleSort,
  expectedScope?: ArticleCursorScope,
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
  if (record.scope !== undefined && !isValidCursorScope(record.scope)) {
    throw new ArticleCursorError('Invalid article cursor');
  }
  if (record.scope !== undefined && !isNonNegativeSafeInt(record.revision)) {
    throw new ArticleCursorError('Invalid article cursor');
  }
  if (expectedScope === 'saved' || expectedScope === 'history') {
    if (record.scope !== expectedScope) {
      throw new ArticleCursorError(
        'Cursor scope does not match requested stream',
      );
    }
  } else if (
    expectedScope === 'live' &&
    record.scope !== undefined &&
    record.scope !== 'live'
  ) {
    throw new ArticleCursorError(
      'Cursor scope does not match requested stream',
    );
  }
  if (
    typeof record.snapshotAt !== 'number' ||
    !Number.isSafeInteger(record.snapshotAt) ||
    record.snapshotAt < 0
  ) {
    throw new ArticleCursorError('Invalid article cursor');
  }
  if (record.revision !== undefined && !isNonNegativeSafeInt(record.revision)) {
    throw new ArticleCursorError('Invalid article cursor');
  }
  if (record.ashId !== undefined && !isNonNegativeSafeInt(record.ashId)) {
    throw new ArticleCursorError('Invalid article cursor');
  }
  if (record.uiId !== undefined && !isNonNegativeSafeInt(record.uiId)) {
    throw new ArticleCursorError('Invalid article cursor');
  }
  if (record.shId !== undefined && !isNonNegativeSafeInt(record.shId)) {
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
    ...(isValidCursorScope(record.scope) ? { scope: record.scope } : {}),
    ...(isNonNegativeSafeInt(record.revision)
      ? { revision: record.revision }
      : {}),
    ...(isNonNegativeSafeInt(record.ashId) ? { ashId: record.ashId } : {}),
    ...(isNonNegativeSafeInt(record.uiId) ? { uiId: record.uiId } : {}),
    ...(isNonNegativeSafeInt(record.shId) ? { shId: record.shId } : {}),
    ...(expectedSort === 'ranked' ? { score: record.score as number } : {}),
    timestamp: record.timestamp,
    id: record.id,
  };
}

export function buildSnapshotUnreadClause(
  alias: string,
  snapshotAt: number,
  watermarks?: SnapshotWatermarks,
): { sql: string; params: number[] } {
  const snapshotSecondMs = Math.floor(snapshotAt / 1000) * 1000;
  const hasWatermarks =
    isNonNegativeSafeInt(watermarks?.ashId) &&
    isNonNegativeSafeInt(watermarks?.uiId);

  if (hasWatermarks) {
    const ashId = watermarks!.ashId!;
    const uiId = watermarks!.uiId!;
    if (watermarks?.revisionChanged === false) {
      return {
        sql: `(${alias}.read = 0 OR (${alias}.read_at IS NOT NULL AND (${alias}.read_at > ? OR (${alias}.read_at = ? AND NOT EXISTS (SELECT 1 FROM article_state_history ash WHERE ash.article_id = ${alias}.id AND ash.rowid <= ? AND ash.undone_at IS NULL) AND NOT EXISTS (SELECT 1 FROM user_interactions ui WHERE ui.article_id = ${alias}.id AND ui.rowid <= ? AND ui.interaction_type IN ('read', 'open') AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0)))))`,
        params: [snapshotAt, snapshotSecondMs, ashId, uiId],
      };
    }

    return {
      sql: `(
        ${alias}.read = 0
        OR (${alias}.read_at IS NOT NULL AND ${alias}.read_at > ?)
        OR COALESCE((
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
        OR (
          ${alias}.read_at = ?
          AND NOT EXISTS (
            SELECT 1
            FROM article_state_history ash
            WHERE ash.article_id = ${alias}.id
              AND ash.rowid <= ?
              AND ash.undone_at IS NULL
          )
          AND NOT EXISTS (
            SELECT 1
            FROM user_interactions ui
            WHERE ui.article_id = ${alias}.id
              AND ui.rowid <= ?
              AND ui.interaction_type IN ('read', 'open')
              AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
          )
        )
      )`,
      params: [
        snapshotAt,
        ashId,
        ashId,
        uiId,
        uiId,
        snapshotSecondMs,
        ashId,
        uiId,
      ],
    };
  }

  return {
    sql: `(
      ${alias}.read = 0
      OR (${alias}.read_at IS NOT NULL AND (
        ${alias}.read_at > ?
        OR (
          ${alias}.read_at = ?
          AND NOT EXISTS (
            SELECT 1
            FROM article_state_history ash
            WHERE ash.article_id = ${alias}.id
              AND ash.undone_at IS NULL
          )
          AND NOT EXISTS (
            SELECT 1
            FROM user_interactions ui
            WHERE ui.article_id = ${alias}.id
              AND ui.interaction_type IN ('read', 'open')
              AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
          )
        )
      ))
    )`,
    params: [snapshotAt, snapshotSecondMs],
  };
}

export function buildSnapshotVisibleClause(
  alias: string,
  snapshotAt: number,
  watermarks?: SnapshotWatermarks,
): { sql: string; params: number[] } {
  const snapshotSecondMs = Math.floor(snapshotAt / 1000) * 1000;
  const hasWatermarks =
    isNonNegativeSafeInt(watermarks?.ashId) &&
    isNonNegativeSafeInt(watermarks?.uiId);

  if (hasWatermarks) {
    const ashId = watermarks!.ashId!;
    const uiId = watermarks!.uiId!;
    if (watermarks?.revisionChanged === false) {
      return {
        sql: `(
          (${alias}.cleared_at IS NULL OR ${alias}.cleared_at > ?)
          AND (
            ${alias}.hidden = 0
            OR (${alias}.hidden_at IS NOT NULL AND (
              ${alias}.hidden_at > ?
              OR (
                ${alias}.hidden_at = ?
                AND NOT EXISTS (
                  SELECT 1 FROM article_state_history ash
                  WHERE ash.article_id = ${alias}.id AND ash.rowid <= ? AND ash.undone_at IS NULL
                )
                AND NOT EXISTS (
                  SELECT 1 FROM user_interactions ui
                  WHERE ui.article_id = ${alias}.id AND ui.rowid <= ?
                    AND ui.interaction_type IN ('hide', 'thumbs_down')
                    AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
                )
              )
            ))
          )
          AND (
            (${alias}.thumbs_down = 0 AND COALESCE(${alias}.rejected, 0) = 0)
            OR (${alias}.rejected_at IS NOT NULL AND (
              ${alias}.rejected_at > ?
              OR (
                ${alias}.rejected_at = ?
                AND NOT EXISTS (
                  SELECT 1 FROM article_state_history ash
                  WHERE ash.article_id = ${alias}.id AND ash.rowid <= ? AND ash.undone_at IS NULL
                )
                AND NOT EXISTS (
                  SELECT 1 FROM user_interactions ui
                  WHERE ui.article_id = ${alias}.id AND ui.rowid <= ?
                    AND ui.interaction_type = 'thumbs_down'
                    AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
                )
              )
            ))
          )
        )`,
        params: [
          snapshotAt,
          snapshotAt,
          snapshotSecondMs,
          ashId,
          uiId,
          snapshotAt,
          snapshotSecondMs,
          ashId,
          uiId,
        ],
      };
    }

    return {
      sql: `(
        (${alias}.cleared_at IS NULL OR ${alias}.cleared_at > ?)
        AND (
          ${alias}.hidden = 0
          OR (${alias}.hidden_at IS NOT NULL AND ${alias}.hidden_at > ?)
          OR COALESCE((
            SELECT json_extract(ash.before_state, '$.hidden')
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
                AND ui.interaction_type IN ('hide', 'thumbs_down')
                AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
            )
            AND NOT EXISTS (
              SELECT 1
              FROM user_interactions prior_ui
              WHERE prior_ui.article_id = ${alias}.id
                AND prior_ui.rowid <= ?
                AND prior_ui.interaction_type IN ('hide', 'thumbs_down')
                AND COALESCE(json_extract(${SAFE_PRIOR_UI_META_SQL}, '$.undone_at'), 0) = 0
            )
          )
          OR (
            ${alias}.hidden_at = ?
            AND NOT EXISTS (
              SELECT 1
              FROM article_state_history ash
              WHERE ash.article_id = ${alias}.id
                AND ash.rowid <= ?
                AND ash.undone_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1
              FROM user_interactions ui
              WHERE ui.article_id = ${alias}.id
                AND ui.rowid <= ?
                AND ui.interaction_type IN ('hide', 'thumbs_down')
                AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
            )
          )
        )
        AND (
          (${alias}.thumbs_down = 0 AND COALESCE(${alias}.rejected, 0) = 0)
          OR (${alias}.rejected_at IS NOT NULL AND ${alias}.rejected_at > ?)
          OR COALESCE((
            SELECT CASE
              WHEN COALESCE(json_extract(ash.before_state, '$.rejected'), 0) = 0
                AND COALESCE(json_extract(ash.before_state, '$.thumbsDown'), 0) = 0
              THEN 0
              ELSE 1
            END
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
                AND ui.interaction_type = 'thumbs_down'
                AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
            )
            AND NOT EXISTS (
              SELECT 1
              FROM user_interactions prior_ui
              WHERE prior_ui.article_id = ${alias}.id
                AND prior_ui.rowid <= ?
                AND prior_ui.interaction_type = 'thumbs_down'
                AND COALESCE(json_extract(${SAFE_PRIOR_UI_META_SQL}, '$.undone_at'), 0) = 0
            )
          )
          OR (
            ${alias}.rejected_at = ?
            AND NOT EXISTS (
              SELECT 1
              FROM article_state_history ash
              WHERE ash.article_id = ${alias}.id
                AND ash.rowid <= ?
                AND ash.undone_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1
              FROM user_interactions ui
              WHERE ui.article_id = ${alias}.id
                AND ui.rowid <= ?
                AND ui.interaction_type = 'thumbs_down'
                AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
            )
          )
        )
      )`,
      params: [
        snapshotAt,
        snapshotAt,
        ashId,
        ashId,
        uiId,
        uiId,
        snapshotSecondMs,
        ashId,
        uiId,
        snapshotAt,
        ashId,
        ashId,
        uiId,
        uiId,
        snapshotSecondMs,
        ashId,
        uiId,
      ],
    };
  }

  return {
    sql: `(
      (${alias}.cleared_at IS NULL OR ${alias}.cleared_at > ?)
      AND (
        ${alias}.hidden = 0
        OR (${alias}.hidden_at IS NOT NULL AND (
          ${alias}.hidden_at > ?
          OR (
            ${alias}.hidden_at = ?
            AND NOT EXISTS (
              SELECT 1 FROM article_state_history ash
              WHERE ash.article_id = ${alias}.id AND ash.undone_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1 FROM user_interactions ui
              WHERE ui.article_id = ${alias}.id
                AND ui.interaction_type IN ('hide', 'thumbs_down')
                AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
            )
          )
        ))
      )
      AND (
        (${alias}.thumbs_down = 0 AND COALESCE(${alias}.rejected, 0) = 0)
        OR (${alias}.rejected_at IS NOT NULL AND (
          ${alias}.rejected_at > ?
          OR (
            ${alias}.rejected_at = ?
            AND NOT EXISTS (
              SELECT 1 FROM article_state_history ash
              WHERE ash.article_id = ${alias}.id AND ash.undone_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1 FROM user_interactions ui
              WHERE ui.article_id = ${alias}.id
                AND ui.interaction_type = 'thumbs_down'
                AND COALESCE(json_extract(${SAFE_UI_META_SQL}, '$.undone_at'), 0) = 0
            )
          )
        ))
      )
    )`,
    params: [
      snapshotAt,
      snapshotAt,
      snapshotSecondMs,
      snapshotAt,
      snapshotSecondMs,
    ],
  };
}

/** Keep article snooze membership fixed at the start of a paginated snapshot. */
export function buildSnapshotSnoozeClause(
  alias: string,
  snapshotAt: number,
  watermarks?: SnapshotWatermarks,
): { sql: string; params: number[] } {
  const current = `(${alias}.snoozed_until IS NULL OR ${alias}.snoozed_until <= ?)`;
  if (
    !isNonNegativeSafeInt(watermarks?.ashId) ||
    watermarks?.revisionChanged !== true
  ) {
    return { sql: current, params: [snapshotAt] };
  }

  const ashId = watermarks.ashId;
  return {
    sql: `COALESCE((
      SELECT CASE WHEN json_valid(ash.before_state) THEN
        CASE WHEN json_type(ash.before_state, '$.snoozedUntil') = 'null' THEN 1
          ELSE json_extract(ash.before_state, '$.snoozedUntil') <= ?
        END
      END
      FROM article_state_history ash
      WHERE ash.article_id = ${alias}.id AND ash.rowid > ?
      ORDER BY ash.rowid ASC
      LIMIT 1
    ), ${current}) = 1`,
    params: [snapshotAt, ashId, snapshotAt],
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

  const boundOp = cursor.sort === 'oldest' ? '>=' : '<=';
  const tupleOp = cursor.sort === 'oldest' ? '>' : '<';
  return {
    sql: `${tsExpr} ${boundOp} ? AND (${tsExpr}, ${idExpr}) ${tupleOp} (?, ?)`,
    params: [cursor.timestamp, cursor.timestamp, cursor.id],
  };
}

export function buildFeedDiversityCte(
  whereClause: string,
  options: {
    cteName?: string;
    partitionBy?: string;
    referenceTimeMs?: number;
    scoreWatermark?: number;
    windowOrderPrefix?: string;
  } = {},
): string {
  const cteName = options.cteName ?? 'ranked_article_ids';
  const partitionBy = options.partitionBy ?? 'a.feed_id, a.read';
  const score = rankingScoreExpression(
    'a',
    options.referenceTimeMs,
    options.scoreWatermark,
  );
  const windowOrderPrefix = options.windowOrderPrefix ?? '';
  return `${cteName} AS (
      SELECT a.id, a.feed_id, a.read, a.hidden, a.cleared_at, a.snoozed_until, COALESCE(a.rejected, 0) AS rejected, a.thumbs_down, a.published_at, a.fetched_at,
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

type GlobalStreamFilterOptions = {
  category?: string | null;
  unreadOnly?: boolean;
  unreadSnapshotAt?: number;
  visibleSnapshotAt?: number;
  watermarks?: SnapshotWatermarks;
  includeArticleId?: string;
  anchorVisibility?: boolean;
  feedId?: string | null;
  referenceTimeMs?: number;
  snapshotAt?: number;
  afterSnapshotAt?: number;
  excludeIds?: readonly string[];
  articleAlias?: string;
  feedAlias?: string;
};

export function buildGlobalStreamFilter(
  options: GlobalStreamFilterOptions = {},
): { whereClause: string; params: Array<string | number> } {
  const parts: string[] = [];
  const params: Array<string | number> = [];
  const a = options.articleAlias ?? 'a';
  const f = options.feedAlias ?? 'f';

  const category = normalizeCategory(options.category);
  const effectiveNow =
    options.snapshotAt ?? options.referenceTimeMs ?? Date.now();
  if (!options.feedId) {
    parts.push(`${f}.enabled = 1`);
    if (!category) {
      parts.push(`COALESCE(${f}.hide_globally, 0) = 0`);
      parts.push(`(${f}.snoozed_until IS NULL OR ${f}.snoozed_until <= ?)`);
      params.push(effectiveNow);
    }
  }
  if (options.visibleSnapshotAt !== undefined) {
    const snapshotSnooze = buildSnapshotSnoozeClause(
      a,
      options.visibleSnapshotAt,
      options.watermarks,
    );
    parts.push(snapshotSnooze.sql);
    params.push(...snapshotSnooze.params);
  } else if (options.includeArticleId && options.anchorVisibility !== false) {
    parts.push(
      `((${a}.snoozed_until IS NULL OR ${a}.snoozed_until <= ?) OR ${a}.id = ?)`,
    );
    params.push(effectiveNow, options.includeArticleId);
  } else {
    parts.push(`(${a}.snoozed_until IS NULL OR ${a}.snoozed_until <= ?)`);
    params.push(effectiveNow);
  }
  if (
    options.visibleSnapshotAt !== undefined &&
    Number.isSafeInteger(options.visibleSnapshotAt)
  ) {
    const snapshotVisible = buildSnapshotVisibleClause(
      a,
      options.visibleSnapshotAt,
      options.watermarks,
    );
    parts.push(snapshotVisible.sql);
    params.push(...snapshotVisible.params);
  } else if (options.includeArticleId && options.anchorVisibility !== false) {
    parts.push(
      `${a}.cleared_at IS NULL`,
      `((${a}.hidden = 0 AND ${a}.thumbs_down = 0 AND COALESCE(${a}.rejected, 0) = 0) OR ${a}.id = ?)`,
    );
    params.push(options.includeArticleId);
  } else {
    parts.push(
      `${a}.hidden = 0`,
      `${a}.thumbs_down = 0`,
      `COALESCE(${a}.rejected, 0) = 0`,
      `${a}.cleared_at IS NULL`,
    );
  }

  if (category) {
    parts.push(`normalize_category(${f}.category) = ?`);
    params.push(category);
  }

  if (options.unreadOnly) {
    if (
      options.unreadSnapshotAt !== undefined &&
      Number.isSafeInteger(options.unreadSnapshotAt)
    ) {
      const snapshotUnread = buildSnapshotUnreadClause(
        a,
        options.unreadSnapshotAt,
        options.watermarks,
      );
      parts.push(snapshotUnread.sql);
      params.push(...snapshotUnread.params);
    } else if (options.includeArticleId) {
      parts.push(`(${a}.read = 0 OR ${a}.id = ?)`);
      params.push(options.includeArticleId);
    } else {
      parts.push(`${a}.read = 0`);
    }
  }

  if (options.feedId) {
    parts.push(`${a}.feed_id = ?`);
    params.push(options.feedId);
  }

  if (
    options.afterSnapshotAt !== undefined &&
    Number.isSafeInteger(options.afterSnapshotAt) &&
    options.afterSnapshotAt >= 0
  ) {
    parts.push(`${a}.fetched_at > ?`);
    params.push(options.afterSnapshotAt);
  } else if (
    options.snapshotAt !== undefined &&
    Number.isSafeInteger(options.snapshotAt)
  ) {
    parts.push(`${a}.fetched_at <= ?`);
    params.push(options.snapshotAt);
  }

  if (options.excludeIds && options.excludeIds.length > 0) {
    parts.push(
      `${a}.id NOT IN (${options.excludeIds.map(() => '?').join(', ')})`,
    );
    params.push(...options.excludeIds);
  }

  return {
    whereClause: parts.join(' AND '),
    params,
  };
}

const ARTICLE_COLUMNS = `
  a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author, a.summary, a.image_url,
  a.enclosure_url, a.enclosure_kind, a.enclosure_duration_seconds, a.categories,
  a.published_at, a.fetched_at, a.read, a.saved, a.hidden, a.snoozed_until, a.thumbs_up, a.boosted, a.thumbs_down, a.rejected,
  a.heuristic_score, a.combined_score,
  f.title as feed_title, f.category as feed_category, f.url as feed_url, f.open_mode as feed_open_mode,
  f.audio_playback_rate as feed_audio_playback_rate,
  f.audio_skip_intro_secs as feed_audio_skip_intro_secs,
  f.audio_skip_outro_secs as feed_audio_skip_outro_secs
`;

function articleColumnsSql(db: Database.Database): string {
  return `${ARTICLE_COLUMNS}, ${readingTimeSelectExpression(db, 'a')}`;
}

export type ArticleClusterMember = {
  id: string;
  feedId: string;
  feedTitle: string;
  url: string;
  commentsUrl: string | null;
  read: boolean;
};

type GlobalArticlePageOptions = {
  category?: string | null;
  feedId?: string | null;
  clusterByCanonicalUrl?: boolean;
  unreadOnly?: boolean;
  sort?: ArticleSort | string | null;
  snapshotAt?: number;
  afterSnapshotAt?: number;
  snapshotRevision?: number;
  cursor?: string | ArticleCursor;
  limit?: number;
  offset?: number;
  excludeIds?: readonly string[];
};

type GlobalArticlePageResult<T = Record<string, unknown>> = {
  articles: T[];
  hasMore: boolean;
  nextCursor: string | null;
  snapshotAt: number;
  snapshotRevision: number;
};

type InternalScoredRow = Record<string, unknown> & {
  id: string;
  _cursor_score?: number;
  _cursor_ts: number;
  _cluster_members_json?: string | null;
};

type RawClusterMember = {
  id?: unknown;
  feedId?: unknown;
  feedTitle?: unknown;
  url?: unknown;
  externalUrl?: unknown;
  commentsUrl?: unknown;
  read?: unknown;
};

function parseClusterMembers(
  raw: string | null | undefined,
): ArticleClusterMember[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    const members: ArticleClusterMember[] = [];
    for (const item of parsed as RawClusterMember[]) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string') {
        continue;
      }
      const url = typeof item.url === 'string' ? item.url : '';
      const externalUrl =
        typeof item.externalUrl === 'string' ? item.externalUrl : '';
      const rawCommentsUrl =
        typeof item.commentsUrl === 'string' ? item.commentsUrl : '';
      const discussionUrl =
        resolveArticleDiscussionUrl({
          url,
          external_url: externalUrl,
          comments_url: rawCommentsUrl,
        }) || null;
      members.push({
        id: item.id,
        feedId: typeof item.feedId === 'string' ? item.feedId : '',
        feedTitle:
          typeof item.feedTitle === 'string' && item.feedTitle.trim()
            ? item.feedTitle
            : 'Unknown',
        url,
        commentsUrl: discussionUrl,
        read: Boolean(item.read),
      });
    }
    return members.length > 0 ? members : undefined;
  } catch {
    return undefined;
  }
}

// Chronological views show a story at its newest visible copy in either direction.
export function chronologicalStoryFilter(dupWhere: string): string {
  return `NOT EXISTS (
        SELECT 1
        FROM articles dup
        JOIN feeds df ON df.id = dup.feed_id
        WHERE dup.story_key = a.story_key
          AND ${dupWhere}
          AND (${effectiveTimestampExpression('dup')}, dup.id) > (${effectiveTimestampExpression('a')}, a.id)
      )`;
}

// A story costs one slot in the feed that supplies its best copy. Decide
// that copy before applying source penalties so syndicating a story cannot
// consume another feed's slots or give a story extra chances at a high rank.
// Keep snapshot-only rows in both windows, then filter them from delivery.
export function buildRankedStoryClustersCte(
  whereClause: string,
  options: {
    partitionReadExpr?: string;
    referenceTimeMs?: number;
    scoreWatermark?: number;
    windowOrderPrefix?: string;
    visibleWhere?: string;
    unlistedAnchor?: boolean;
    preferReadLeader?: boolean;
    /** Bind the JSON array of leader IDs immediately after the filter parameters. */
    shortlisted?: boolean;
  } = {},
): string {
  const score = rankingScoreExpression(
    'a',
    options.referenceTimeMs,
    options.scoreWatermark,
  );
  const prefix = options.windowOrderPrefix ?? '';
  const feedOrder = `PARTITION BY a.feed_id, a.rank_read
    ORDER BY ${prefix}a.rank_score DESC, a.effective_ts DESC, a.id DESC`;
  // A hidden reader anchor still participates in choosing the story's
  // leader. Give it a position without charging its feed another slot.
  const feedRank = options.unlistedAnchor
    ? `1 + COUNT(*) FILTER (WHERE a.id != ?) OVER (
         ${feedOrder} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)`
    : `ROW_NUMBER() OVER (${feedOrder})`;
  // Retain visibility columns only for snapshot windows that consult them.
  // Materialize historical scores once before the window reuses them.
  const visibilityFields =
    options.visibleWhere || prefix
      ? 'a.read, a.hidden, a.cleared_at, a.snoozed_until, COALESCE(a.rejected, 0) AS rejected, a.thumbs_down,'
      : '';
  // Without statistics, SQLite otherwise scans the entire unread index to
  // expand a shortlist of only a few stories.
  const candidates = options.shortlisted
    ? `articles a INDEXED BY idx_articles_canonical_url
       WHERE ${indexedEligibility(whereClause)} AND a.story_key IN (
         SELECT story_key FROM articles WHERE id IN (SELECT value FROM json_each(?))
       )`
    : `articles a JOIN feeds f ON f.id = a.feed_id WHERE ${whereClause}`;
  return `story_candidates AS ${options.scoreWatermark !== undefined ? 'MATERIALIZED' : ''} (
        SELECT a.id, a.feed_id, a.saved, ${visibilityFields}
               ${options.partitionReadExpr ?? 'a.read'} AS rank_read,
               ${score} AS rank_score,
               ${effectiveTimestampExpression('a')} AS effective_ts,
               a.story_key AS cluster_key
        FROM ${candidates}
      ),
      clustered AS (
        SELECT a.*, (${options.visibleWhere ?? '1'}) AS visible,
               ROW_NUMBER() OVER (
                 PARTITION BY cluster_key
                 ORDER BY ${options.preferReadLeader ? prefix : ''}rank_score DESC, effective_ts DESC, id DESC
               ) AS cluster_rank
        FROM story_candidates a
      ),
      ranked_article_ids AS (
        SELECT a.id, a.feed_id, a.saved, a.rank_read, a.rank_score, a.effective_ts, a.cluster_key, a.visible,
               ${feedRank} AS feed_rank
        FROM clustered a
        WHERE a.cluster_rank = 1
      ),
      ranked_stories AS (
        SELECT id, saved, ${diversifiedScoreExpression()} AS effective_score, effective_ts, cluster_key
        FROM ranked_article_ids
        WHERE visible
      )`;
}

const CLUSTER_MEMBERS_SELECT_SQL = `(
  SELECT json_group_array(
    json_object(
      'id', cm.id,
      'feedId', cm.feed_id,
      'feedTitle', COALESCE(cm.feed_title, ''),
      'url', cm.url,
      'externalUrl', COALESCE(cm.external_url, ''),
      'commentsUrl', COALESCE(cm.comments_url, ''),
      'read', cm.read
    )
  )
  FROM (
    SELECT ma.id, ma.feed_id, mf.title AS feed_title, ma.url, ma.external_url, ma.comments_url, ma.read
    FROM clustered c
    JOIN articles ma ON ma.id = c.id
    JOIN feeds mf ON mf.id = ma.feed_id
    WHERE c.cluster_key = p.cluster_key
      AND c.visible AND c.id != p.id
    ORDER BY c.cluster_rank ASC
  ) cm
) AS _cluster_members_json`;

function stripCursorColumns<T extends Record<string, unknown>>(
  row: InternalScoredRow,
): T {
  const { _cursor_score, _cursor_ts, _cluster_members_json, ...rest } = row;
  void _cursor_score;
  void _cursor_ts;
  const clusterMembers = parseClusterMembers(_cluster_members_json);
  if (clusterMembers) {
    return { ...rest, clusterMembers } as unknown as T;
  }
  return rest as unknown as T;
}

function executeGlobalArticleQuery(
  db: Database.Database,
  config: {
    preWindowWhere: string;
    preWindowParams: unknown[];
    chronoClusterWhere?: string;
    chronoClusterParams?: unknown[];
    partitionReadExpr: string;
    partitionParams: unknown[];
    postWindowUnreadOnly: boolean;
    retainSnapshotRanks?: boolean;
    shortlisted: boolean;
    clusterByCanonicalUrl?: boolean;
    sort: ArticleSort;
    referenceTimeMs?: number;
    scoreWatermark?: number;
    decodedCursor?: ArticleCursor;
    excludeIds?: readonly string[];
    limit: number;
    offset: number;
  },
): InternalScoredRow[] {
  const {
    preWindowWhere,
    preWindowParams,
    chronoClusterWhere,
    chronoClusterParams = [],
    partitionReadExpr,
    partitionParams,
    postWindowUnreadOnly,
    retainSnapshotRanks = false,
    clusterByCanonicalUrl = false,
    sort,
    referenceTimeMs,
    scoreWatermark,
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

    if (clusterByCanonicalUrl && chronoClusterWhere) {
      const dupTsExpr = effectiveTimestampExpression('dup');
      const dupWhere = postWindowUnreadOnly
        ? `(${chronoClusterWhere}) AND dup.read = 0`
        : `(${chronoClusterWhere})`;
      whereParts.push(chronologicalStoryFilter(dupWhere));
      queryParams.push(...chronoClusterParams);

      const query = `
        WITH page AS (
          SELECT a.id,
                 ${tsExpr} AS effective_ts
          FROM articles a
          CROSS JOIN feeds f ON f.id = a.feed_id
          WHERE ${whereParts.join(' AND ')}
          ORDER BY ${chronologicalOrderByClause(sort, 'a')}
          LIMIT ? OFFSET ?
        )
        SELECT ${articleColumnsSql(db)},
               p.effective_ts AS _cursor_ts,
               (
                 SELECT json_group_array(
                   json_object(
                     'id', cm.id,
                     'feedId', cm.feed_id,
                     'feedTitle', COALESCE(cm.feed_title, ''),
                     'url', cm.url,
                     'externalUrl', COALESCE(cm.external_url, ''),
                     'commentsUrl', COALESCE(cm.comments_url, ''),
                     'read', cm.read
                   )
                 )
                 FROM (
                   SELECT dup.id, dup.feed_id, df.title AS feed_title, dup.url, dup.external_url, dup.comments_url, dup.read
                   FROM articles dup
                   JOIN feeds df ON df.id = dup.feed_id
                   WHERE dup.story_key = a.story_key
                     AND dup.id != a.id
                     AND ${dupWhere}
                   ORDER BY ${dupTsExpr} DESC, dup.id DESC
                 ) cm
               ) AS _cluster_members_json
        FROM page p
        CROSS JOIN articles a ON a.id = p.id
        CROSS JOIN feeds f ON f.id = a.feed_id
        ORDER BY p.effective_ts ${dir}, p.id ${dir}
      `;
      return db
        .prepare(query)
        .all(
          ...queryParams,
          limit,
          effectiveOffset,
          ...chronoClusterParams,
        ) as InternalScoredRow[];
    }

    const query = `
      WITH page AS (
        SELECT a.id,
               ${tsExpr} AS effective_ts
        FROM articles a
        CROSS JOIN feeds f ON f.id = a.feed_id
        WHERE ${whereParts.join(' AND ')}
        ORDER BY ${chronologicalOrderByClause(sort, 'a')}
        LIMIT ? OFFSET ?
      )
      SELECT ${articleColumnsSql(db)},
             p.effective_ts AS _cursor_ts
      FROM page p
      CROSS JOIN articles a ON a.id = p.id
      CROSS JOIN feeds f ON f.id = a.feed_id
      ORDER BY p.effective_ts ${dir}, p.id ${dir}
    `;
    return db
      .prepare(query)
      .all(...queryParams, limit, effectiveOffset) as InternalScoredRow[];
  }

  const visibilityWhereParts = [
    'hidden = 0',
    'thumbs_down = 0',
    'rejected = 0',
    'cleared_at IS NULL',
  ];
  if (postWindowUnreadOnly) {
    visibilityWhereParts.push('read = 0');
  }

  const cursorWhereParts: string[] = [];
  const postWhereParams: unknown[] = [];
  // Keep a newly snoozed row in its original diversity slot but exclude it
  // from results and cluster members. Older snoozes remain off this snapshot.
  if (retainSnapshotRanks) postWhereParams.push(Date.now());
  const visibilityWhere = (prefix: string) => [
    ...visibilityWhereParts.map((part) => prefix + part),
    ...(retainSnapshotRanks
      ? [`(${prefix}snoozed_until IS NULL OR ${prefix}snoozed_until <= ?)`]
      : []),
  ];

  if (decodedCursor) {
    const cursorClause = buildArticleCursorWhereClause(decodedCursor);
    cursorWhereParts.push(cursorClause.sql);
    postWhereParams.push(...cursorClause.params);
  } else if (cleanExcludeIds.length > 0) {
    cursorWhereParts.push(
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
    referenceTimeMs !== undefined &&
    retainSnapshotRanks &&
    postWindowUnreadOnly &&
    scoreWatermark === undefined
      ? 'CASE WHEN a.read = 1 AND a.hidden = 0 AND a.thumbs_down = 0 AND COALESCE(a.rejected, 0) = 0 THEN 0 ELSE 1 END ASC, '
      : '';

  if (clusterByCanonicalUrl) {
    const storyCte = buildRankedStoryClustersCte(preWindowWhere, {
      partitionReadExpr,
      referenceTimeMs,
      scoreWatermark,
      windowOrderPrefix,
      shortlisted: config.shortlisted,
      preferReadLeader: decodedCursor?.shId === undefined,
      visibleWhere: visibilityWhere('a.').join(' AND '),
    });
    const query = `
      WITH ${storyCte},
      page AS (
        SELECT id, effective_score, effective_ts, cluster_key
        FROM ranked_stories
        ${cursorWhereParts.length ? `WHERE ${cursorWhereParts.join(' AND ')}` : ''}
        ORDER BY effective_score DESC, effective_ts DESC, id DESC
        LIMIT ? OFFSET ?
      )
      SELECT ${articleColumnsSql(db)},
             p.effective_score AS _cursor_score,
             p.effective_ts AS _cursor_ts,
             ${CLUSTER_MEMBERS_SELECT_SQL}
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

  const diversityCte = buildFeedDiversityCte(preWindowWhere, {
    partitionBy: `a.feed_id, ${partitionReadExpr}`,
    referenceTimeMs,
    scoreWatermark,
    windowOrderPrefix,
  });
  const postWhereParts = [...visibilityWhere(''), ...cursorWhereParts];

  const query = `
    WITH ${diversityCte},
    scored_articles AS (
      SELECT id,
             read,
             hidden,
             cleared_at,
             snoozed_until,
             rejected,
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
    SELECT ${articleColumnsSql(db)},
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

// Keep a feed lookup inside each indexed candidate scan. With statistics
// from a small feed list, SQLite can otherwise repeat a score range or
// story-key search once per feed. LIMIT prevents flattening the subquery.
function indexedEligibility(where: string): string {
  return `EXISTS (SELECT 1 FROM feeds f WHERE f.id = a.feed_id AND (${where}) LIMIT 1)`;
}

/**
 * Establish a lower bound for the kth diversified score with a bounded walk
 * of the base-score index. Only use stories with no other copy, so adding
 * unsampled articles cannot move a sampled leader to a different feed/read
 * partition. Adding leaders cannot lower the nth raw score in any partition.
 * Each slot has a fixed penalty, so the kth diversified score cannot fall.
 * Timestamp and ID ties within a partition do not change those scores.
 */
function sampledScoreFloor(
  db: Database.Database,
  where: string,
  params: unknown[],
  snapshotAt: number,
  limit: number,
): number | undefined {
  const score = rankingScoreExpression('a', snapshotAt);
  // Stop at four pages of eligible singletons, with a hard cap on index
  // visits even when most articles are read or their feeds are disabled.
  const maxVisits = Math.min(32 * limit, 1024);
  // Fall back for sparse filters or if a reverse seek finds even the last
  // index entry meets the floor. Check its raw score because tied base
  // scores can still differ enough by publication date to prune cheaply.
  const query = `
    WITH sample AS (
      SELECT a.rowid AS article_row FROM articles a
      WHERE a.hidden = 0
      ORDER BY ${effectiveScoreExpression('a')} DESC
      LIMIT ?
    ), eligible AS MATERIALIZED (
      SELECT a.feed_id, a.read, ${score} AS rank_score
      FROM sample CROSS JOIN articles a ON a.rowid = sample.article_row
      WHERE ${indexedEligibility(where)}
        AND NOT EXISTS (
          SELECT 1 FROM articles peer WHERE peer.story_key = a.story_key AND peer.id != a.id
        )
      LIMIT ?
    ), ranked AS (
      SELECT rank_score,
             ROW_NUMBER() OVER (PARTITION BY feed_id, read ORDER BY rank_score DESC) AS feed_rank
      FROM eligible
    ), cutoff AS (
      SELECT ${diversifiedScoreExpression()} AS floor FROM ranked
      ORDER BY floor DESC LIMIT 1 OFFSET ?
    )
    SELECT floor FROM cutoff WHERE floor > (
      SELECT ${score} FROM articles a
      WHERE a.hidden = 0
      ORDER BY ${effectiveScoreExpression('a')} ASC, a.published_at ASC LIMIT 1
    )
  `;
  const floor = db
    .prepare(query)
    .pluck()
    .get(maxVisits, ...params, 4 * limit, limit - 1);
  return typeof floor === 'number' && Number.isFinite(floor)
    ? floor
    : undefined;
}

/**
 * Both windows sort the full library. On a live first page, only the first
 * copy in raw order can lead a story. Use the weakest diversified score among
 * the first k leaders as a lower bound for the final kth score. A later leader
 * below that bound cannot win. Subsequent leaders in its feed and read partition
 * cannot win either, even if they take the first omitted leader's slot.
 *
 * Return leader IDs. The caller expands each retained story via the story
 * index so even a very low-scoring alternate is included. Keep ties and leave
 * final ordering, cursor scores and all historical queries to the same SQL.
 */
function firstPageLeaders(
  db: Database.Database,
  where: string,
  params: unknown[],
  snapshotAt: number,
  limit: number,
): string[] | null {
  // Only discard raw scores strictly below the bound. They cannot win or
  // precede a retained leader in its story or partition. Keep ties and
  // account for floating point rounding in both comparisons.
  const cutoff = sampledScoreFloor(db, where, params, snapshotAt, limit);
  let source = `articles a JOIN feeds f ON f.id = a.feed_id WHERE ${where}`;
  const bounds: number[] = [];
  if (cutoff !== undefined) {
    // Prevent the unread index from taking precedence over the score range.
    source = `articles a INDEXED BY idx_articles_visible_rank
      WHERE a.hidden = 0 AND ${effectiveScoreExpression('a')} >= ? AND rank_score >= ?
        AND ${indexedEligibility(where)}`;
    bounds.push(cutoff - MAX_RECENT_BOOST - 0.000001, cutoff - 0.000001);
  }
  const rows = db
    .prepare(
      `
      SELECT a.id, a.story_key, a.feed_id, a.read,
             ${rankingScoreExpression('a', snapshotAt)} AS rank_score
      FROM ${source}
      ORDER BY rank_score DESC, ${chronologicalOrderByClause('newest', 'a')}
    `,
    )
    .iterate(...bounds, ...params) as Iterable<{
    id: string;
    story_key: string;
    feed_id: string;
    read: number;
    rank_score: number;
  }>;
  const seen = new Set<string>();
  const positions = new Map<string, number>();
  const leaders: string[] = [];
  let floor = Infinity;
  let bestRaw = Infinity;
  for (const row of rows) {
    if (leaders.length >= limit && row.rank_score + 0.000001 < floor) break;
    if (seen.has(row.story_key)) continue;
    seen.add(row.story_key);
    const partition = row.read + ':' + row.feed_id;
    const position = positions.get(partition) ?? 0;
    const penalty = Math.min(position * FEED_PENALTY, MAX_FEED_PENALTY);
    const score = row.rank_score - penalty;
    if (leaders.length >= limit) {
      if (score + 0.000001 < floor) continue;
      // In a flat catalog all earlier leaders tied this raw score and won
      // the timestamp/ID tie-break. No need to retain the whole catalog.
      if (penalty === MAX_FEED_PENALTY && row.rank_score === bestRaw) continue;
    }
    if (!leaders.length) bestRaw = row.rank_score;
    positions.set(partition, position + 1);
    leaders.push(row.id);
    // Once k partitions have an unpenalized leader, all further rows lose
    // even a tie on raw score, since the SQL tie-breakers are identical.
    if (positions.size === limit) break;
    if (leaders.length <= limit) floor = Math.min(floor, score);
    // Many tied scores can leave most of the library eligible. Fall back to
    // the original query rather than building an unbounded list of IDs.
    if (leaders.length > 8 * limit) return null;
  }
  return leaders;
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
  // The watermarks, shortlist and final rows must share a SQLite snapshot.
  if (!db.inTransaction) {
    return db.transaction(() => readGlobalArticlePage<T>(db, options))();
  }
  return readGlobalArticlePage<T>(db, options);
}

function readGlobalArticlePage<T extends Record<string, unknown>>(
  db: Database.Database,
  options: GlobalArticlePageOptions,
): GlobalArticlePageResult<T> {
  const sort = parseArticleSort(options.sort);
  const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 25)));
  const decodedCursor =
    typeof options.cursor === 'string'
      ? decodeArticleCursor(options.cursor, sort, 'live')
      : options.cursor;
  if (decodedCursor && decodedCursor.sort !== sort) {
    throw new ArticleCursorError('Cursor sort does not match requested sort');
  }
  if (
    decodedCursor &&
    decodedCursor.scope !== undefined &&
    decodedCursor.scope !== 'live'
  ) {
    throw new ArticleCursorError(
      'Cursor scope does not match requested stream',
    );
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
  if (
    decodedCursor &&
    options.snapshotRevision !== undefined &&
    options.snapshotRevision !== decodedCursor.revision
  ) {
    throw new ArticleCursorError(
      'Cursor revision does not match requested snapshotRevision',
    );
  }

  const afterSnapshotAt = isNonNegativeSafeInt(options.afterSnapshotAt)
    ? options.afterSnapshotAt
    : undefined;
  if (decodedCursor && afterSnapshotAt !== undefined) {
    throw new ArticleCursorError('Cannot combine cursor with afterSnapshotAt');
  }

  const currentServerRevision = getServerStateRevision(db);
  const initialSnapshot = decodedCursor
    ? null
    : captureStateSnapshot(db, options.snapshotAt);
  const snapshotAt = decodedCursor?.snapshotAt ?? initialSnapshot!.snapshotAt;
  const snapshotRevision =
    decodedCursor?.revision ??
    (isNonNegativeSafeInt(options.snapshotRevision)
      ? options.snapshotRevision
      : initialSnapshot!.revision);
  const snapshotAshId =
    decodedCursor?.ashId ?? initialSnapshot?.historyWatermark;
  const snapshotUiId =
    decodedCursor?.uiId ?? initialSnapshot?.interactionWatermark;
  const snapshotShId = decodedCursor?.shId ?? initialSnapshot?.scoreWatermark;
  const watermarks: SnapshotWatermarks | undefined =
    isNonNegativeSafeInt(snapshotAshId) && isNonNegativeSafeInt(snapshotUiId)
      ? {
          ashId: snapshotAshId,
          uiId: snapshotUiId,
          revisionChanged:
            decodedCursor?.revision !== undefined
              ? currentServerRevision !== decodedCursor.revision
              : false,
        }
      : undefined;

  const unreadOnly = Boolean(options.unreadOnly);
  const useSnapshotRetention =
    afterSnapshotAt === undefined &&
    Boolean(
      decodedCursor ||
      (options.offset ?? 0) > 0 ||
      (options.excludeIds?.length ?? 0) > 0,
    );
  const reconstructScoreWatermark =
    sort === 'ranked' &&
    useSnapshotRetention &&
    isNonNegativeSafeInt(snapshotShId) &&
    getScoreHistoryWatermark(db) > snapshotShId
      ? snapshotShId
      : undefined;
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
      watermarks:
        sort === 'ranked' && useSnapshotRetention ? watermarks : undefined,
      ...(afterSnapshotAt !== undefined ? { afterSnapshotAt } : { snapshotAt }),
    });

  let partitionReadExpr = 'a.read';
  let partitionParams: unknown[] = [];

  if (sort === 'ranked') {
    if (unreadOnly) {
      partitionReadExpr = '0';
    } else if (useSnapshotRetention) {
      const snapshotUnread = buildSnapshotUnreadClause(
        'a',
        snapshotAt,
        watermarks,
      );
      partitionReadExpr = `CASE WHEN ${snapshotUnread.sql} THEN 0 ELSE 1 END`;
      partitionParams = [...snapshotUnread.params];
    }
  }

  const clusterByCanonicalUrl =
    options.clusterByCanonicalUrl ?? !options.feedId;
  const chronoClusterFilter =
    clusterByCanonicalUrl && (sort === 'newest' || sort === 'oldest')
      ? buildGlobalStreamFilter({
          category: options.category,
          feedId: options.feedId,
          unreadOnly: false,
          ...(afterSnapshotAt !== undefined
            ? { afterSnapshotAt }
            : { snapshotAt }),
          articleAlias: 'dup',
          feedAlias: 'df',
        })
      : null;

  const leaders =
    sort === 'ranked' &&
    clusterByCanonicalUrl &&
    !options.feedId &&
    !useSnapshotRetention &&
    afterSnapshotAt === undefined
      ? firstPageLeaders(
          db,
          preWindowWhere,
          preWindowParams,
          snapshotAt,
          limit + 1,
        )
      : null;
  const rows = executeGlobalArticleQuery(db, {
    shortlisted: Boolean(leaders),
    preWindowWhere,
    preWindowParams: leaders
      ? [...preWindowParams, JSON.stringify(leaders)]
      : preWindowParams,
    chronoClusterWhere: chronoClusterFilter?.whereClause,
    chronoClusterParams: chronoClusterFilter?.params,
    partitionReadExpr,
    partitionParams,
    postWindowUnreadOnly: unreadOnly,
    retainSnapshotRanks: useSnapshotRetention,
    clusterByCanonicalUrl,
    sort,
    referenceTimeMs: afterSnapshotAt !== undefined ? Date.now() : snapshotAt,
    scoreWatermark: reconstructScoreWatermark,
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
          scope: 'live',
          revision: snapshotRevision,
          ...(isNonNegativeSafeInt(snapshotAshId)
            ? { ashId: snapshotAshId }
            : {}),
          ...(isNonNegativeSafeInt(snapshotUiId) ? { uiId: snapshotUiId } : {}),
          ...(sort === 'ranked' && isNonNegativeSafeInt(snapshotShId)
            ? { shId: snapshotShId }
            : {}),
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
    snapshotRevision,
  };
}

/**
 * Score a batch of IDs in the live global stream, including alternate copies.
 * Locate their representatives via the story index. Only earlier leaders in
 * the same feed and read partition can change each representative's penalty.
 * Keep eligibility inline so SQLite can seek by ID, story and feed separately.
 * Use an indexed upper bound on freshness with slack for floating-point
 * rounding. No additional predecessor can matter after the penalty caps.
 */
export function buildRequestedStoryScoresCte(
  whereClause: string,
  referenceTimeMs: number,
): string {
  return `requested_ids AS (SELECT value AS id FROM json_each(?)),
    eligible AS NOT MATERIALIZED (
      SELECT a.id, a.feed_id, a.read, a.story_key,
             ${effectiveScoreExpression('a')} AS base_score,
             ${rankingScoreExpression('a', referenceTimeMs)} AS rank_score,
             ${effectiveTimestampExpression('a')} AS effective_ts
        FROM articles a JOIN feeds f ON f.id = a.feed_id
       WHERE ${whereClause}
    ),
    requested_copies AS MATERIALIZED (
      SELECT e.*,
             ROW_NUMBER() OVER (
               PARTITION BY e.story_key ORDER BY e.rank_score DESC, e.effective_ts DESC, e.id DESC
             ) AS cluster_rank
      FROM eligible e
      WHERE e.story_key IN (
        SELECT story_key FROM eligible WHERE id IN (SELECT id FROM requested_ids)
      )
    ),
    ranked_article_ids AS MATERIALIZED (
      SELECT leader.*,
             1 + (SELECT COUNT(*) FROM (
               SELECT 1 FROM eligible e
               WHERE e.feed_id = leader.feed_id AND e.read = leader.read
                 AND e.base_score >= leader.rank_score - ${MAX_RECENT_BOOST} - 0.000001
                 AND (e.rank_score, e.effective_ts, e.id) > (leader.rank_score, leader.effective_ts, leader.id)
                 AND NOT EXISTS (
                   SELECT 1 FROM eligible peer
                   WHERE peer.story_key = e.story_key AND peer.id != e.id
                     AND (peer.rank_score, peer.effective_ts, peer.id) > (e.rank_score, e.effective_ts, e.id)
                 )
               LIMIT ${Math.ceil(MAX_FEED_PENALTY / FEED_PENALTY)}
             )) AS feed_rank
      FROM requested_copies leader WHERE leader.cluster_rank = 1
    ),
    requested_scores AS (
      SELECT c.id, c.cluster_rank, p.id AS leader_id, p.effective_ts,
             ${diversifiedScoreExpression('p')} AS effective_score
      FROM requested_copies c JOIN ranked_article_ids p ON p.story_key = c.story_key
      WHERE c.id IN (SELECT id FROM requested_ids)
    )`;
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
  clusterByCanonicalUrl = true,
  referenceTimeMs = Date.now(),
): unknown[] {
  if (articleIds.length === 0) return [];

  const idPlaceholders = articleIds.map(() => '?').join(', ');
  if (articleIds.length === 1 || sort === 'newest' || sort === 'oldest') {
    const query = `
      SELECT ${articleColumnsSql(db)}
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE (${whereClause}) AND a.id IN (${idPlaceholders})
      ${sort === 'ranked' ? '' : 'ORDER BY ' + chronologicalOrderByClause(sort, 'a')}
    `;
    return db.prepare(query).all(...whereParams, ...articleIds);
  }

  if (clusterByCanonicalUrl) {
    const query = `
      WITH ${buildRequestedStoryScoresCte(whereClause, referenceTimeMs)}
      SELECT ${articleColumnsSql(db)}
      FROM requested_scores r
      JOIN articles a ON a.id = r.id
      JOIN feeds f ON f.id = a.feed_id
      ORDER BY r.effective_score DESC, r.effective_ts DESC, r.leader_id DESC, r.cluster_rank
    `;
    return db.prepare(query).all(JSON.stringify(articleIds), ...whereParams);
  }
  const query = `
    WITH ${buildFeedDiversityCte(whereClause, { referenceTimeMs })}
    SELECT ${articleColumnsSql(db)}
    FROM ranked_article_ids p
    JOIN articles a ON a.id = p.id
    JOIN feeds f ON f.id = a.feed_id
    WHERE p.id IN (${idPlaceholders})
    ORDER BY ${diversifiedOrderByClause('p')}
  `;

  return db.prepare(query).all(...whereParams, ...articleIds);
}

export const rankingOrderExpression = rankingScoreExpression;
