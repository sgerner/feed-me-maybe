import type Database from 'better-sqlite3';
import { validateStreamOrigin } from '#lib/reader-queue.ts';
import {
  buildRecoveryHideReasonExpression,
  RECOVERY_REASON_FILTERS,
  type HideReason,
  type RecoveryKind,
  type RecoveryReasonFilter,
} from '#lib/server/article-state.ts';
import { getCachedDigestNeighbors } from '#lib/server/digest.ts';
import {
  buildAutoHiddenWhereClause,
  HIDDEN_FEED_CONTENT_LIMIT,
} from '#lib/server/feed/articles.ts';
import {
  queryKeysetNeighbors,
  queryRankedFeedKeysetNeighbors,
  type ArticleNeighbors,
} from '#lib/server/neighbor-window.ts';
import {
  buildFeedDiversityCte,
  buildGlobalStreamFilter,
  diversifiedScoreExpression,
  effectiveTimestampExpression,
  parseArticleSort,
  rankingOrderExpression,
  rankingScoreExpression,
  savedTimestampExpression,
  type ArticleSort,
} from '#lib/server/ranking.ts';
import {
  findSearchNeighbors,
  normalizeFtsSearchQuery,
} from '#lib/server/search.ts';

export type { ArticleNeighbors };

type ArticleNeighborSeed = {
  id: string;
  feed_id: string;
  published_at?: number | null;
  fetched_at?: number | null;
};

const INTERNAL_ORIGIN = 'http://feed-me-maybe.local';
const RECOVERY_TIMESTAMP_EXPR =
  'COALESCE(a.hidden_at, a.rejected_at, a.fetched_at)';

function singleFeedNeighbors(
  db: Database.Database,
  article: ArticleNeighborSeed,
): ArticleNeighbors {
  const target = db
    .prepare(
      `
      SELECT ${effectiveTimestampExpression('')} AS ts
      FROM articles
      WHERE id = ? AND feed_id = ?
    `,
    )
    .get(article.id, article.feed_id) as { ts: number } | undefined;
  if (!target) {
    return { previous: null, next: null };
  }

  return queryKeysetNeighbors(db, {
    fromClause: 'articles',
    whereClause: 'feed_id = ? AND hidden = 0 AND thumbs_down = 0',
    whereParams: [article.feed_id],
    sortExpr: effectiveTimestampExpression(''),
    idExpr: 'id',
    targetSortValue: target.ts,
    articleId: article.id,
  });
}

function queryGlobalStreamNeighbors(
  db: Database.Database,
  articleId: string,
  options: {
    category: string;
    sort: ArticleSort;
    unreadOnly: boolean;
  },
): ArticleNeighbors {
  const targetWhereParts = ['a.id = ?', 'f.enabled = 1'];
  const targetParams: Array<string | number> = [articleId];
  if (options.category) {
    targetWhereParts.push('TRIM(f.category) = ?');
    targetParams.push(options.category);
  }

  if (options.sort === 'newest' || options.sort === 'oldest') {
    const target = db
      .prepare(
        `
        SELECT ${effectiveTimestampExpression('a')} AS ts
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${targetWhereParts.join(' AND ')}
      `,
      )
      .get(...targetParams) as { ts: number } | undefined;
    if (!target) {
      return { previous: null, next: null };
    }

    const { whereClause, params: whereParams } = buildGlobalStreamFilter({
      category: options.category,
      unreadOnly: options.unreadOnly,
    });

    return queryKeysetNeighbors(db, {
      fromClause: 'articles a JOIN feeds f ON f.id = a.feed_id',
      whereClause,
      whereParams,
      sortExpr: effectiveTimestampExpression('a'),
      idExpr: 'a.id',
      targetSortValue: target.ts,
      articleId,
      ascending: options.sort === 'oldest',
    });
  }

  const { whereClause, params: whereParams } = buildGlobalStreamFilter({
    category: options.category,
    unreadOnly: options.unreadOnly,
  });
  const partitionBy = options.unreadOnly ? 'a.feed_id' : 'a.feed_id, a.read';
  const liveDiversityCte = buildFeedDiversityCte(whereClause, {
    cteName: 'live_ranked',
    partitionBy,
  });
  const tsExpr = effectiveTimestampExpression('a');
  const scoreExpr = rankingScoreExpression('a');
  const siblingPartitionReadClause = options.unreadOnly
    ? ''
    : 'AND s.read = a.read';

  const row = db
    .prepare(
      `
      WITH ${liveDiversityCte},
      scored_live AS (
        SELECT id,
               feed_id,
               read,
               ${effectiveTimestampExpression('')} AS effective_ts,
               rank_score,
               ${diversifiedScoreExpression()} AS div_score
        FROM live_ranked
      ),
      anchor AS (
        SELECT a.id,
               ${tsExpr} AS effective_ts,
               (${scoreExpr} - MIN((
                 (
                   SELECT COUNT(*)
                   FROM scored_live s
                   WHERE s.feed_id = a.feed_id
                     ${siblingPartitionReadClause}
                     AND s.id != a.id
                     AND (s.rank_score, s.effective_ts, s.id)
                       > (${scoreExpr}, ${tsExpr}, a.id)
                 ) * 2.5
               ), 15)) AS div_score
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${targetWhereParts.join(' AND ')}
      )
      SELECT
        (
          SELECT s.id
          FROM scored_live s
          WHERE s.id != anchor.id
            AND (s.div_score, s.effective_ts, s.id)
              > (anchor.div_score, anchor.effective_ts, anchor.id)
          ORDER BY s.div_score ASC, s.effective_ts ASC, s.id ASC
          LIMIT 1
        ) AS previous_id,
        (
          SELECT s.id
          FROM scored_live s
          WHERE s.id != anchor.id
            AND (s.div_score, s.effective_ts, s.id)
              < (anchor.div_score, anchor.effective_ts, anchor.id)
          ORDER BY s.div_score DESC, s.effective_ts DESC, s.id DESC
          LIMIT 1
        ) AS next_id
      FROM anchor
    `,
    )
    .get(...whereParams, ...targetParams) as
    { previous_id: string | null; next_id: string | null } | undefined;

  return {
    previous: row?.previous_id ?? null,
    next: row?.next_id ?? null,
  };
}

function queryFeedStreamNeighbors(
  db: Database.Database,
  articleId: string,
  feedId: string,
  options: {
    showHiddenContent: boolean;
    unreadOnly: boolean;
    sort: ArticleSort;
  },
): ArticleNeighbors {
  if (options.showHiddenContent) {
    const tsExpr = effectiveTimestampExpression('a');
    const autoHiddenClause = buildAutoHiddenWhereClause('a');
    const safeMeta =
      "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";
    const target = db
      .prepare(
        `
        SELECT a.id,
               ${tsExpr} AS ts,
               a.fetched_at,
               CASE WHEN (${autoHiddenClause}) THEN 1 ELSE 0 END AS is_live_auto_hidden,
               EXISTS (
                 SELECT 1
                 FROM user_interactions ui
                 WHERE ui.article_id = a.id
                   AND ui.interaction_type = 'hide'
                   AND json_extract(${safeMeta}, '$.auto') = 1
                   AND json_extract(${safeMeta}, '$.reason') = 'preference_model'
               ) AS had_auto_hide
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.id = ? AND a.feed_id = ?
      `,
      )
      .get(articleId, feedId) as
      | {
          id: string;
          ts: number;
          fetched_at: number;
          is_live_auto_hidden: number;
          had_auto_hide: number;
        }
      | undefined;
    if (!target || (!target.is_live_auto_hidden && !target.had_auto_hide)) {
      return { previous: null, next: null };
    }

    const limitedRows = db
      .prepare(
        `
        SELECT a.id,
               ${tsExpr} AS ts,
               a.fetched_at
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.feed_id = ?
          AND ${autoHiddenClause}
        ORDER BY ${tsExpr} DESC, a.fetched_at DESC, a.id DESC
        LIMIT ?
      `,
      )
      .all(feedId, HIDDEN_FEED_CONTENT_LIMIT) as Array<{
      id: string;
      ts: number;
      fetched_at: number;
    }>;

    const compareHiddenOrder = (
      left: { ts: number; fetched_at: number; id: string },
      right: { ts: number; fetched_at: number; id: string },
    ): number => {
      if (left.ts !== right.ts) return right.ts - left.ts;
      if (left.fetched_at !== right.fetched_at) {
        return right.fetched_at - left.fetched_at;
      }
      if (left.id === right.id) return 0;
      return left.id > right.id ? -1 : 1;
    };

    const liveIndex = limitedRows.findIndex((item) => item.id === articleId);
    if (liveIndex >= 0) {
      return {
        previous: liveIndex > 0 ? limitedRows[liveIndex - 1].id : null,
        next:
          liveIndex + 1 < limitedRows.length
            ? limitedRows[liveIndex + 1].id
            : null,
      };
    }

    if (target.is_live_auto_hidden) {
      return { previous: null, next: null };
    }

    const tail = limitedRows.at(-1);
    if (
      limitedRows.length >= HIDDEN_FEED_CONTENT_LIMIT &&
      tail &&
      compareHiddenOrder(target, tail) > 0
    ) {
      return { previous: null, next: null };
    }

    let previous: string | null = null;
    let next: string | null = null;
    for (const row of limitedRows) {
      if (compareHiddenOrder(row, target) < 0) {
        previous = row.id;
      } else if (compareHiddenOrder(row, target) > 0) {
        next = row.id;
        break;
      }
    }
    return { previous, next };
  }

  if (options.sort === 'newest' || options.sort === 'oldest') {
    const target = db
      .prepare(
        `
        SELECT ${effectiveTimestampExpression('a')} AS ts
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.id = ? AND a.feed_id = ?
      `,
      )
      .get(articleId, feedId) as { ts: number } | undefined;
    if (!target) {
      return { previous: null, next: null };
    }

    const whereParts = ['a.hidden = 0', 'a.thumbs_down = 0', 'a.feed_id = ?'];
    if (options.unreadOnly) {
      whereParts.push('a.read = 0');
    }

    return queryKeysetNeighbors(db, {
      fromClause: 'articles a JOIN feeds f ON f.id = a.feed_id',
      whereClause: whereParts.join(' AND '),
      whereParams: [feedId],
      sortExpr: effectiveTimestampExpression('a'),
      idExpr: 'a.id',
      targetSortValue: target.ts,
      articleId,
      ascending: options.sort === 'oldest',
    });
  }

  return queryRankedFeedKeysetNeighbors(db, {
    articleId,
    feedId,
    unreadOnly: options.unreadOnly,
    scoreExpr: rankingOrderExpression('a'),
    targetScoreExpr: rankingOrderExpression('target'),
    timestampExpr: effectiveTimestampExpression('a'),
    targetTimestampExpr: effectiveTimestampExpression('target'),
  });
}

function recoverPriorSavedTimestamp(
  db: Database.Database,
  articleId: string,
  fallbackFetchedAt: number,
): number | null {
  const row = db
    .prepare(
      `
      SELECT
        (
          SELECT CAST(json_extract(ash.before_state, '$.savedAt') AS INTEGER)
          FROM article_state_history ash
          WHERE ash.article_id = ?
            AND json_valid(ash.before_state) = 1
            AND json_extract(ash.before_state, '$.saved') = 1
            AND ash.undone_at IS NULL
          ORDER BY ash.created_at DESC, ash.rowid DESC
          LIMIT 1
        ) AS history_saved_at,
        EXISTS (
          SELECT 1
          FROM article_state_history ash
          WHERE ash.article_id = ?
            AND json_valid(ash.before_state) = 1
            AND json_extract(ash.before_state, '$.saved') = 1
            AND ash.undone_at IS NULL
        ) AS had_saved_history,
        (
          SELECT ui.timestamp
          FROM user_interactions ui
          WHERE ui.article_id = ?
            AND ui.interaction_type = 'save'
          ORDER BY ui.timestamp DESC, ui.rowid DESC
          LIMIT 1
        ) AS interaction_saved_at
    `,
    )
    .get(articleId, articleId, articleId) as
    | {
        history_saved_at: number | null;
        had_saved_history: number;
        interaction_saved_at: number | null;
      }
    | undefined;

  if (!row) return null;
  if (row.had_saved_history || row.interaction_saved_at !== null) {
    return (
      row.history_saved_at ?? row.interaction_saved_at ?? fallbackFetchedAt
    );
  }
  return null;
}

function querySavedNeighbors(
  db: Database.Database,
  articleId: string,
): ArticleNeighbors {
  const target = db
    .prepare(
      `
      SELECT a.saved,
             a.saved_at,
             a.fetched_at,
             ${savedTimestampExpression('a')} AS ts
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE a.id = ?
    `,
    )
    .get(articleId) as
    | {
        saved: number;
        saved_at: number | null;
        fetched_at: number;
        ts: number;
      }
    | undefined;
  if (!target) {
    return { previous: null, next: null };
  }

  let effectiveSavedAt: number | null = target.saved ? target.ts : null;
  if (effectiveSavedAt === null) {
    effectiveSavedAt =
      target.saved_at ??
      recoverPriorSavedTimestamp(db, articleId, target.fetched_at);
  }
  if (effectiveSavedAt === null) {
    return { previous: null, next: null };
  }

  return queryKeysetNeighbors(db, {
    fromClause: 'articles a JOIN feeds f ON f.id = a.feed_id',
    whereClause: 'a.saved = 1',
    sortExpr: savedTimestampExpression('a'),
    idExpr: 'a.id',
    targetSortValue: effectiveSavedAt,
    articleId,
  });
}

function matchesRecoveryFilter(options: {
  hideReason: HideReason | undefined;
  isHidden: boolean;
  isRejected: boolean;
  effectiveReason: RecoveryReasonFilter | null;
  kind: RecoveryKind | undefined;
}): boolean {
  const { hideReason, isHidden, isRejected, effectiveReason, kind } = options;
  if (effectiveReason === 'actionable') {
    return hideReason !== 'hide_on_open';
  }
  if (effectiveReason && effectiveReason !== 'all') {
    return hideReason === effectiveReason;
  }
  if (!effectiveReason && kind === 'hidden') {
    return isHidden;
  }
  if (!effectiveReason && kind === 'rejected') {
    return isRejected;
  }
  return true;
}

function recoverPriorRecoveryState(
  db: Database.Database,
  articleId: string,
  fallbackFetchedAt: number,
): {
  timestamp: number;
  hideReason: HideReason;
  isHidden: boolean;
  isRejected: boolean;
} | null {
  const safeUiMeta =
    "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";
  const historyRow = db
    .prepare(
      `
      SELECT
        ash.operation_id,
        ash.created_at,
        COALESCE(json_extract(ash.before_state, '$.hidden'), 0) AS before_hidden,
        COALESCE(json_extract(ash.before_state, '$.rejected'), 0) AS before_rejected,
        COALESCE(json_extract(ash.before_state, '$.thumbsDown'), 0) AS before_thumbs_down,
        COALESCE(
          CAST(json_extract(ash.before_state, '$.hiddenAt') AS INTEGER),
          CAST(json_extract(ash.before_state, '$.rejectedAt') AS INTEGER)
        ) AS history_ts
      FROM article_state_history ash
      WHERE ash.article_id = ?
        AND json_valid(ash.before_state) = 1
        AND (
          json_extract(ash.before_state, '$.hidden') = 1
          OR json_extract(ash.before_state, '$.rejected') = 1
          OR json_extract(ash.before_state, '$.thumbsDown') = 1
        )
        AND ash.undone_at IS NULL
      ORDER BY ash.created_at DESC, ash.rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId) as
    | {
        operation_id: string;
        created_at: number;
        before_hidden: number;
        before_rejected: number;
        before_thumbs_down: number;
        history_ts: number | null;
      }
    | undefined;

  if (historyRow) {
    const isHidden = Boolean(historyRow.before_hidden);
    const isRejected = Boolean(
      historyRow.before_rejected || historyRow.before_thumbs_down,
    );
    let hideReason: HideReason = isRejected ? 'rejected' : 'manual_hide';
    let interactionTs: number | null = null;

    if (!isRejected) {
      const priorHide = db
        .prepare(
          `
          SELECT
            ui.timestamp,
            COALESCE(json_extract(${safeUiMeta}, '$.auto'), 0) AS is_auto,
            json_extract(${safeUiMeta}, '$.reason') AS reason
          FROM user_interactions ui
          WHERE ui.article_id = ?
            AND ui.interaction_type = 'hide'
            AND ui.timestamp <= ?
            AND (
              COALESCE(json_extract(${safeUiMeta}, '$.undone_at'), 0) = 0
              OR json_extract(${safeUiMeta}, '$.undo_operation_id') = ?
            )
          ORDER BY ui.timestamp DESC, ui.rowid DESC
          LIMIT 1
        `,
        )
        .get(articleId, historyRow.created_at, historyRow.operation_id) as
        | {
            timestamp: number;
            is_auto: number;
            reason: string | null;
          }
        | undefined;

      if (priorHide) {
        interactionTs = priorHide.timestamp;
        if (!priorHide.is_auto) {
          hideReason = 'manual_hide';
        } else if (priorHide.reason === 'preference_model') {
          hideReason = 'preference_model';
        } else {
          hideReason = 'hide_on_open';
        }
      }
    }

    return {
      timestamp: historyRow.history_ts ?? interactionTs ?? fallbackFetchedAt,
      hideReason,
      isHidden,
      isRejected,
    };
  }

  const interactionRow = db
    .prepare(
      `
      SELECT
        ui.interaction_type,
        ui.timestamp,
        COALESCE(json_extract(${safeUiMeta}, '$.auto'), 0) AS is_auto,
        json_extract(${safeUiMeta}, '$.reason') AS reason
      FROM user_interactions ui
      WHERE ui.article_id = ?
        AND ui.interaction_type IN ('hide', 'thumbs_down')
      ORDER BY ui.timestamp DESC, ui.rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId) as
    | {
        interaction_type: string;
        timestamp: number;
        is_auto: number;
        reason: string | null;
      }
    | undefined;

  if (!interactionRow) {
    return null;
  }

  const isRejected = interactionRow.interaction_type === 'thumbs_down';
  const isHidden = interactionRow.interaction_type === 'hide';
  const hideReason: HideReason = isRejected
    ? 'rejected'
    : !interactionRow.is_auto
      ? 'manual_hide'
      : interactionRow.reason === 'preference_model'
        ? 'preference_model'
        : 'hide_on_open';

  return {
    timestamp: interactionRow.timestamp ?? fallbackFetchedAt,
    hideReason,
    isHidden,
    isRejected,
  };
}

function queryRecoveryNeighbors(
  db: Database.Database,
  articleId: string,
  options: {
    reason?: RecoveryReasonFilter;
    kind?: RecoveryKind;
    feedId?: string | null;
    q?: string;
  },
): ArticleNeighbors {
  let normalizedSearch: ReturnType<typeof normalizeFtsSearchQuery> = null;
  if (options.q !== undefined) {
    try {
      normalizedSearch = normalizeFtsSearchQuery(options.q);
    } catch {
      return { previous: null, next: null };
    }
  }
  if (normalizedSearch?.emptyMatch) {
    return { previous: null, next: null };
  }

  const effectiveReason: RecoveryReasonFilter | null =
    options.reason ?? (options.kind ? null : 'actionable');
  const feedId = options.feedId?.trim() || undefined;
  const hasPositiveFts = Boolean(
    normalizedSearch &&
    normalizedSearch.ftsQuery &&
    !normalizedSearch.standaloneNegation,
  );
  const searchJoin = hasPositiveFts
    ? 'JOIN article_search ON article_search.rowid = a.rowid'
    : '';
  const fromClause = `articles a JOIN feeds f ON f.id = a.feed_id${searchJoin ? ` ${searchJoin}` : ''}`;

  const structuralWhereParts = ['a.id = ?'];
  const structuralParams: Array<string | number> = [articleId];
  if (feedId) {
    structuralWhereParts.push('a.feed_id = ?');
    structuralParams.push(feedId);
  }
  if (hasPositiveFts && normalizedSearch) {
    structuralWhereParts.push('article_search MATCH ?');
    structuralParams.push(normalizedSearch.ftsQuery);
  } else if (normalizedSearch?.standaloneNegation) {
    structuralWhereParts.push(
      'NOT EXISTS (SELECT 1 FROM article_search WHERE article_search.rowid = a.rowid AND article_search MATCH ?)',
    );
    structuralParams.push(normalizedSearch.standaloneNegation);
  }

  const hideReasonExpr = buildRecoveryHideReasonExpression('a');
  const selectHideReason =
    effectiveReason && effectiveReason !== 'all'
      ? `, (${hideReasonExpr}) AS hide_reason`
      : '';

  const target = db
    .prepare(
      `
      SELECT a.hidden,
             a.rejected,
             a.thumbs_down,
             a.cleared_at,
             a.fetched_at,
             ${RECOVERY_TIMESTAMP_EXPR} AS ts${selectHideReason}
      FROM ${fromClause}
      WHERE ${structuralWhereParts.join(' AND ')}
    `,
    )
    .get(...structuralParams) as
    | {
        hidden: number;
        rejected: number;
        thumbs_down: number;
        cleared_at: number | null;
        fetched_at: number;
        ts: number;
        hide_reason?: HideReason;
      }
    | undefined;
  if (!target) {
    return { previous: null, next: null };
  }

  const hasCurrentOrClearedRecoveryFlags = Boolean(
    target.hidden || target.rejected || target.thumbs_down,
  );

  let targetTimestamp: number | null;
  if (hasCurrentOrClearedRecoveryFlags) {
    if (
      !matchesRecoveryFilter({
        hideReason: target.hide_reason,
        isHidden: Boolean(target.hidden),
        isRejected: Boolean(target.rejected || target.thumbs_down),
        effectiveReason,
        kind: options.kind,
      })
    ) {
      return { previous: null, next: null };
    }
    targetTimestamp = target.ts;
  } else {
    const recovered = recoverPriorRecoveryState(
      db,
      articleId,
      target.fetched_at,
    );
    if (
      !recovered ||
      !matchesRecoveryFilter({
        hideReason: recovered.hideReason,
        isHidden: recovered.isHidden,
        isRejected: recovered.isRejected,
        effectiveReason,
        kind: options.kind,
      })
    ) {
      return { previous: null, next: null };
    }
    targetTimestamp = recovered.timestamp;
  }

  if (targetTimestamp === null) {
    return { previous: null, next: null };
  }

  const baseRecoveryPredicate =
    '(a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)';
  const neighborWhereParts = ['a.cleared_at IS NULL', baseRecoveryPredicate];
  const neighborParams: Array<string | number> = [];

  if (feedId) {
    neighborWhereParts.push('a.feed_id = ?');
    neighborParams.push(feedId);
  }
  if (hasPositiveFts && normalizedSearch) {
    neighborWhereParts.push('article_search MATCH ?');
    neighborParams.push(normalizedSearch.ftsQuery);
  } else if (normalizedSearch?.standaloneNegation) {
    neighborWhereParts.push(
      'NOT EXISTS (SELECT 1 FROM article_search WHERE article_search.rowid = a.rowid AND article_search MATCH ?)',
    );
    neighborParams.push(normalizedSearch.standaloneNegation);
  }

  if (effectiveReason === 'actionable') {
    neighborWhereParts.push(`(${hideReasonExpr}) != 'hide_on_open'`);
  } else if (effectiveReason && effectiveReason !== 'all') {
    neighborWhereParts.push(`(${hideReasonExpr}) = ?`);
    neighborParams.push(effectiveReason);
  } else if (!effectiveReason && options.kind === 'hidden') {
    neighborWhereParts.push('a.hidden = 1');
  } else if (!effectiveReason && options.kind === 'rejected') {
    neighborWhereParts.push('(a.rejected = 1 OR a.thumbs_down = 1)');
  }

  return queryKeysetNeighbors(db, {
    fromClause,
    whereClause: neighborWhereParts.join(' AND '),
    whereParams: neighborParams,
    sortExpr: RECOVERY_TIMESTAMP_EXPR,
    idExpr: 'a.id',
    targetSortValue: targetTimestamp,
    articleId,
  });
}

export function resolveStreamNeighbors(
  db: Database.Database,
  article: ArticleNeighborSeed,
  rawFrom: string | null | undefined,
): { returnPath: string; neighbors: ArticleNeighbors } {
  const validFrom = validateStreamOrigin(rawFrom);
  if (!validFrom) {
    return {
      returnPath: '/',
      neighbors: singleFeedNeighbors(db, article),
    };
  }

  const fromUrl = new URL(validFrom, INTERNAL_ORIGIN);
  const pathname = fromUrl.pathname;

  if (pathname === '/' || pathname === '/today') {
    return {
      returnPath: validFrom,
      neighbors: queryGlobalStreamNeighbors(db, article.id, {
        category: fromUrl.searchParams.get('category')?.trim() || '',
        sort: parseArticleSort(fromUrl.searchParams.get('sort')),
        unreadOnly: false,
      }),
    };
  }

  if (pathname === '/inbox') {
    return {
      returnPath: validFrom,
      neighbors: queryGlobalStreamNeighbors(db, article.id, {
        category: fromUrl.searchParams.get('category')?.trim() || '',
        sort: parseArticleSort(fromUrl.searchParams.get('sort')),
        unreadOnly: true,
      }),
    };
  }

  const feedMatch = pathname.match(/^\/feeds\/([^/]+)$/);
  if (feedMatch) {
    let feedId = feedMatch[1];
    try {
      feedId = decodeURIComponent(feedId);
    } catch {
      // Keep raw segment if malformed percent-encoding was passed.
    }
    return {
      returnPath: validFrom,
      neighbors: queryFeedStreamNeighbors(db, article.id, feedId, {
        showHiddenContent: fromUrl.searchParams.get('showHidden') === '1',
        unreadOnly: fromUrl.searchParams.get('unread') === '1',
        sort: parseArticleSort(fromUrl.searchParams.get('sort')),
      }),
    };
  }

  if (pathname === '/saved') {
    return {
      returnPath: validFrom,
      neighbors: querySavedNeighbors(db, article.id),
    };
  }

  if (pathname === '/recovery') {
    const rawReason = fromUrl.searchParams.get('reason')?.trim().toLowerCase();
    const reason =
      rawReason &&
      RECOVERY_REASON_FILTERS.includes(rawReason as RecoveryReasonFilter)
        ? (rawReason as RecoveryReasonFilter)
        : undefined;
    const rawKind = fromUrl.searchParams.get('kind')?.trim().toLowerCase();
    const kind: RecoveryKind | undefined =
      rawKind === 'all' || rawKind === 'hidden' || rawKind === 'rejected'
        ? rawKind
        : undefined;
    return {
      returnPath: validFrom,
      neighbors: queryRecoveryNeighbors(db, article.id, {
        reason,
        kind,
        feedId: fromUrl.searchParams.get('feedId'),
        q: fromUrl.searchParams.get('q') ?? undefined,
      }),
    };
  }

  if (pathname === '/search') {
    return {
      returnPath: validFrom,
      neighbors: findSearchNeighbors(article.id, {
        query:
          fromUrl.searchParams.get('q') ||
          fromUrl.searchParams.get('query') ||
          '',
        sort: fromUrl.searchParams.get('sort'),
      }),
    };
  }

  if (pathname === '/digest') {
    const rawDays =
      fromUrl.searchParams.get('days') ||
      fromUrl.searchParams.get('windowDays');
    const parsedDays =
      rawDays !== null && rawDays !== '' && /^\d+$/.test(rawDays)
        ? Number(rawDays)
        : null;
    const rawAll = fromUrl.searchParams.get('all');
    return {
      returnPath: validFrom,
      neighbors: getCachedDigestNeighbors(article.id, parsedDays, {
        query: fromUrl.searchParams.get('q'),
        clusterId: fromUrl.searchParams.get('cluster'),
        feedId: fromUrl.searchParams.get('feedId'),
        showAll: rawAll === '1' || rawAll === 'true',
      }),
    };
  }

  return {
    returnPath: validFrom,
    neighbors: singleFeedNeighbors(db, article),
  };
}
