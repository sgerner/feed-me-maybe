import type Database from 'better-sqlite3';
import {
  ArticleCursorError,
  parseArticleSort,
  parseStrictArticleSort,
  type ArticleCursor,
  type ArticleSort,
} from '#lib/constants/article-sort.ts';
import { calculateCombinedScore } from '#lib/server/scoring.ts';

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

export function rankingScoreFromEffectiveExpression(
  effective: string,
  alias = 'a',
  referenceTimeMs?: number,
): string {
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

export function rankingScoreExpression(
  alias = 'a',
  referenceTimeMs?: number,
): string {
  return rankingScoreFromEffectiveExpression(
    effectiveScoreExpression(alias),
    alias,
    referenceTimeMs,
  );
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
    effectiveScoreExpr?: string;
  } = {},
): string {
  const cteName = options.cteName ?? 'ranked_article_ids';
  const partitionBy = options.partitionBy ?? 'a.feed_id, a.read';
  const score = options.effectiveScoreExpr
    ? rankingScoreFromEffectiveExpression(
        options.effectiveScoreExpr,
        'a',
        options.referenceTimeMs,
      )
    : rankingScoreExpression('a', options.referenceTimeMs);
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

export function recoverPriorStreamAnchorState(
  db: Database.Database,
  articleId: string,
  options: { unreadOnly?: boolean; digestMode?: boolean } = {},
): { effectiveScore: number; priorRead: 0 | 1 } | null {
  const historyEligibility = options.digestMode
    ? `COALESCE(json_extract(ash.before_state, '$.thumbsDown'), 0) = 0
       AND COALESCE(json_extract(ash.before_state, '$.rejected'), 0) = 0
       AND (
         COALESCE(json_extract(ash.before_state, '$.hidden'), 0) = 0
         OR COALESCE(json_extract(ash.before_state, '$.read'), 0) = 1
       )`
    : options.unreadOnly
      ? `COALESCE(json_extract(ash.before_state, '$.read'), 0) = 0
         AND COALESCE(json_extract(ash.before_state, '$.hidden'), 0) = 0
         AND COALESCE(json_extract(ash.before_state, '$.thumbsDown'), 0) = 0
         AND COALESCE(json_extract(ash.before_state, '$.rejected'), 0) = 0`
      : `COALESCE(json_extract(ash.before_state, '$.hidden'), 0) = 0
         AND COALESCE(json_extract(ash.before_state, '$.thumbsDown'), 0) = 0
         AND COALESCE(json_extract(ash.before_state, '$.rejected'), 0) = 0`;

  const interactionEligibility = options.digestMode
    ? `COALESCE(json_extract(ui.metadata, '$.prior_thumbs_down'), 0) = 0
       AND (
         COALESCE(json_extract(ui.metadata, '$.prior_hidden'), 0) = 0
         OR COALESCE(json_extract(ui.metadata, '$.prior_read'), 0) = 1
       )`
    : options.unreadOnly
      ? `COALESCE(json_extract(ui.metadata, '$.prior_read'), 0) = 0
         AND COALESCE(json_extract(ui.metadata, '$.prior_hidden'), 0) = 0
         AND COALESCE(json_extract(ui.metadata, '$.prior_thumbs_down'), 0) = 0`
      : `COALESCE(json_extract(ui.metadata, '$.prior_hidden'), 0) = 0
         AND COALESCE(json_extract(ui.metadata, '$.prior_thumbs_down'), 0) = 0`;

  const historyRow = db
    .prepare(
      `
      SELECT ash.created_at AS ts,
             COALESCE(json_extract(ash.before_state, '$.read'), 0) AS prior_read,
             CAST(json_extract(ash.before_state, '$.combinedScore') AS REAL) AS combined_score,
             CAST(json_extract(ash.before_state, '$.heuristicScore') AS REAL) AS heuristic_score
      FROM article_state_history ash
      WHERE ash.article_id = ?
        AND json_valid(ash.before_state) = 1
        AND ash.undone_at IS NULL
        AND (${historyEligibility})
      ORDER BY ash.created_at DESC, ash.rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId) as
    | {
        ts: number;
        prior_read: number;
        combined_score: number | null;
        heuristic_score: number | null;
      }
    | undefined;

  const interactionRow = db
    .prepare(
      `
      SELECT ui.timestamp AS ts,
             COALESCE(json_extract(ui.metadata, '$.prior_read'), 0) AS prior_read,
             CAST(json_extract(ui.metadata, '$.prior_combined_score') AS REAL) AS combined_score,
             CAST(json_extract(ui.metadata, '$.prior_heuristic_score') AS REAL) AS heuristic_score
      FROM user_interactions ui
      WHERE ui.article_id = ?
        AND json_valid(ui.metadata) = 1
        AND COALESCE(json_extract(ui.metadata, '$.undone_at'), 0) = 0
        AND (${interactionEligibility})
      ORDER BY ui.timestamp DESC, ui.rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId) as
    | {
        ts: number;
        prior_read: number;
        combined_score: number | null;
        heuristic_score: number | null;
      }
    | undefined;

  const chosen =
    historyRow && interactionRow
      ? historyRow.ts >= interactionRow.ts
        ? historyRow
        : interactionRow
      : (historyRow ?? interactionRow);
  if (!chosen) return null;

  const priorRead: 0 | 1 = options.unreadOnly ? 0 : chosen.prior_read ? 1 : 0;

  const current = db
    .prepare(
      `
      SELECT a.read, a.thumbs_down, a.heuristic_score, a.jev_score,
             CASE WHEN am.analysis_status = 'ready' THEN 1 ELSE 0 END AS has_ai_analysis,
             COALESCE(am.ai_relevance_score, 0) AS ai_relevance_score,
             COALESCE(am.quality_score, 0) AS quality_score,
             COALESCE(am.novelty_score, 0) AS novelty_score,
             (
               SELECT CASE WHEN ui.interaction_type = 'hide' THEN 1 ELSE 0 END
               FROM user_interactions ui
               WHERE ui.article_id = a.id
                 AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'boost')
                 AND (ui.interaction_type != 'hide' OR COALESCE(json_extract(
                   CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                   '$.auto'
                 ), 0) = 0)
                 AND COALESCE(json_extract(
                   CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                   '$.undone_at'
                 ), 0) = 0
               ORDER BY ui.timestamp DESC, ui.rowid DESC
               LIMIT 1
             ) AS explicit_hide
      FROM articles a
      LEFT JOIN article_ai_metadata am ON am.article_id = a.id
      WHERE a.id = ?
    `,
    )
    .get(articleId) as
    | {
        read: number;
        thumbs_down: number;
        heuristic_score: number | null;
        jev_score: number | null;
        has_ai_analysis: number;
        ai_relevance_score: number;
        quality_score: number;
        novelty_score: number;
        explicit_hide: number | null;
      }
    | undefined;

  const hasExplicitNegativeFeedback = Boolean(
    current?.explicit_hide || current?.thumbs_down,
  );

  if (current && hasExplicitNegativeFeedback) {
    const rawHeuristic = Number(current.heuristic_score ?? 50);
    const stateDelta =
      (current.read ? 2 : 0) -
      (priorRead ? 2 : 0) -
      (current.thumbs_down ? 20 : 0) -
      (current.explicit_hide ? 10 : 0);
    const counterfactualHeuristic =
      rawHeuristic > 0 && rawHeuristic < 100
        ? Math.max(0, Math.min(100, rawHeuristic - stateDelta))
        : typeof chosen.heuristic_score === 'number' &&
            Number.isFinite(chosen.heuristic_score)
          ? chosen.heuristic_score
          : Math.max(0, Math.min(100, rawHeuristic - stateDelta));

    const aiComposite =
      Number(current.ai_relevance_score || 0) * 0.7 +
      Number(current.quality_score || 0) * 0.2 +
      Number(current.novelty_score || 0) * 0.1;
    const combined = calculateCombinedScore({
      heuristic: counterfactualHeuristic,
      aiComposite,
      jevScore:
        current.jev_score == null || !Number.isFinite(Number(current.jev_score))
          ? null
          : Number(current.jev_score),
      hasAiAnalysis: Boolean(current.has_ai_analysis),
    });

    const effectiveScore =
      typeof combined === 'number' && Number.isFinite(combined) && combined > 0
        ? combined
        : counterfactualHeuristic;

    return { effectiveScore, priorRead };
  }

  if (
    typeof chosen.combined_score === 'number' &&
    Number.isFinite(chosen.combined_score) &&
    chosen.combined_score > 0
  ) {
    return { effectiveScore: chosen.combined_score, priorRead };
  }
  if (
    typeof chosen.heuristic_score === 'number' &&
    Number.isFinite(chosen.heuristic_score)
  ) {
    return { effectiveScore: chosen.heuristic_score, priorRead };
  }
  return null;
}

export function recoverPriorStreamEffectiveScore(
  db: Database.Database,
  articleId: string,
  options: { unreadOnly?: boolean; digestMode?: boolean } = {},
): number | null {
  return (
    recoverPriorStreamAnchorState(db, articleId, options)?.effectiveScore ??
    null
  );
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

  const category = options.category?.trim();
  if (category) {
    parts.push('TRIM(f.category) = ?');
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

  // In snapshot-bounded streams, preWindowWhere includes items that were
  // visible/unread at snapshotAt. Keeping items mutated after snapshotAt
  // (`read = 1`, `hidden = 1`, or `thumbs_down = 1`) ahead of remaining live
  // siblings in ROW_NUMBER() preserves initial diversity penalties even after
  // `recordInteraction` clears `jev_score`, recalculates `heuristic_score`, or
  // triggers `hide_on_open`, while postWhereParts omits them from the page.
  const windowOrderPrefix =
    referenceTimeMs !== undefined
      ? postWindowUnreadOnly
        ? 'CASE WHEN a.read = 1 OR a.hidden = 1 OR a.thumbs_down = 1 THEN 0 ELSE 1 END ASC, '
        : 'CASE WHEN a.hidden = 1 OR a.thumbs_down = 1 THEN 0 ELSE 1 END ASC, '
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
  const { whereClause: preWindowWhere, params: preWindowParams } =
    buildGlobalStreamFilter({
      category: options.category,
      feedId: options.feedId,
      visibleSnapshotAt: sort === 'ranked' ? snapshotAt : undefined,
      unreadOnly: sort === 'ranked' && unreadOnly,
      unreadSnapshotAt:
        sort === 'ranked' && unreadOnly ? snapshotAt : undefined,
      snapshotAt,
    });

  let partitionReadExpr = 'a.read';
  let partitionParams: unknown[] = [];

  if (sort === 'ranked') {
    if (unreadOnly) {
      partitionReadExpr = '0';
    } else {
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
