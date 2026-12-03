import type Database from 'better-sqlite3';
import { validateStreamOrigin } from '#lib/reader-queue.ts';
import {
  buildRecoveryHideReasonExpression,
  RECOVERY_REASON_FILTERS,
  type RecoveryKind,
  type RecoveryReasonFilter,
} from '#lib/server/article-state.ts';
import { getCachedDigestNeighbors } from '#lib/server/digest.ts';
import {
  buildAutoHiddenFeedQuery,
  buildAutoHiddenWhereClause,
  HIDDEN_FEED_CONTENT_LIMIT,
} from '#lib/server/feed/articles.ts';
import {
  queryKeysetNeighbors,
  queryRankedFeedKeysetNeighbors,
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

export type ArticleNeighbors = {
  previous: string | null;
  next: string | null;
};

type ArticleNeighborSeed = {
  id: string;
  feed_id: string;
  published_at?: number | null;
  fetched_at?: number | null;
};

const INTERNAL_ORIGIN = 'http://feed-me-maybe.local';

function hasHideOrRejectHistory(
  db: Database.Database,
  articleId: string,
): boolean {
  const row = db
    .prepare(
      `
      SELECT 1 AS matched
      WHERE EXISTS (
        SELECT 1 FROM article_state_history ash
        WHERE ash.article_id = ?
          AND ash.action IN ('hide', 'reject', 'thumbs_down')
      ) OR EXISTS (
        SELECT 1 FROM user_interactions ui
        WHERE ui.article_id = ?
          AND ui.interaction_type IN ('hide', 'reject', 'thumbs_down')
      )
    `,
    )
    .get(articleId, articleId) as { matched: number } | undefined;
  return Boolean(row);
}

function hasReadTransitionHistory(
  db: Database.Database,
  articleId: string,
): boolean {
  const row = db
    .prepare(
      `
      SELECT 1 AS matched
      WHERE EXISTS (
        SELECT 1 FROM article_state_history ash
        WHERE ash.article_id = ?
          AND json_extract(
            CASE WHEN json_valid(ash.before_state) THEN ash.before_state ELSE '{}' END,
            '$.read'
          ) = 0
      ) OR EXISTS (
        SELECT 1 FROM user_interactions ui
        WHERE ui.article_id = ?
          AND ui.interaction_type = 'read'
      )
    `,
    )
    .get(articleId, articleId) as { matched: number } | undefined;
  return Boolean(row);
}

function canActAsVisibleStreamAnchor(
  db: Database.Database,
  articleId: string,
  target: {
    read: number;
    hidden: number;
    thumbs_down: number;
    read_at: number | null;
    hidden_at: number | null;
    rejected_at: number | null;
  },
  unreadOnly: boolean,
): boolean {
  if (target.hidden !== 0 || target.thumbs_down !== 0) {
    if (
      target.hidden_at === null &&
      target.rejected_at === null &&
      !hasHideOrRejectHistory(db, articleId)
    ) {
      return false;
    }
  }
  if (unreadOnly && target.read !== 0) {
    if (target.read_at === null && !hasReadTransitionHistory(db, articleId)) {
      return false;
    }
  }
  return true;
}

function singleFeedNeighbors(
  db: Database.Database,
  article: ArticleNeighborSeed,
): ArticleNeighbors {
  const target = db
    .prepare(
      `
      SELECT ${effectiveTimestampExpression('a')} AS effective_ts,
             a.read, a.hidden, a.thumbs_down,
             a.read_at, a.hidden_at, a.rejected_at
      FROM articles a
      WHERE a.id = ? AND a.feed_id = ?
    `,
    )
    .get(article.id, article.feed_id) as
    | {
        effective_ts: number;
        read: number;
        hidden: number;
        thumbs_down: number;
        read_at: number | null;
        hidden_at: number | null;
        rejected_at: number | null;
      }
    | undefined;

  if (!target || !canActAsVisibleStreamAnchor(db, article.id, target, false)) {
    return { previous: null, next: null };
  }

  return queryKeysetNeighbors(db, {
    fromClause: 'articles a',
    whereClause: 'a.feed_id = ? AND a.hidden = 0 AND a.thumbs_down = 0',
    whereParams: [article.feed_id],
    sortExpr: effectiveTimestampExpression('a'),
    idExpr: 'a.id',
    targetSortValue: Number(target.effective_ts),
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
  const targetWhere = ['a.id = ?', 'f.enabled = 1'];
  const targetParams: Array<string | number> = [articleId];
  if (options.category) {
    targetWhere.push('TRIM(f.category) = ?');
    targetParams.push(options.category);
  }

  const target = db
    .prepare(
      `
      SELECT ${effectiveTimestampExpression('a')} AS effective_ts,
             a.feed_id, a.read, a.hidden, a.thumbs_down,
             a.read_at, a.hidden_at, a.rejected_at
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE ${targetWhere.join(' AND ')}
    `,
    )
    .get(...targetParams) as
    | {
        effective_ts: number;
        feed_id: string;
        read: number;
        hidden: number;
        thumbs_down: number;
        read_at: number | null;
        hidden_at: number | null;
        rejected_at: number | null;
      }
    | undefined;

  if (
    !target ||
    !canActAsVisibleStreamAnchor(db, articleId, target, options.unreadOnly)
  ) {
    return { previous: null, next: null };
  }

  const liveFilter = buildGlobalStreamFilter({
    category: options.category,
    unreadOnly: options.unreadOnly,
  });

  if (options.sort === 'newest' || options.sort === 'oldest') {
    return queryKeysetNeighbors(db, {
      fromClause: 'articles a JOIN feeds f ON f.id = a.feed_id',
      whereClause: liveFilter.whereClause,
      whereParams: liveFilter.params,
      sortExpr: effectiveTimestampExpression('a'),
      idExpr: 'a.id',
      targetSortValue: Number(target.effective_ts),
      articleId,
      ascending: options.sort === 'oldest',
    });
  }

  // Ranked global stream: compute feed_rank strictly over live items so a
  // removed current item acts only as an ordering anchor without perturbing
  // sibling feed diversity penalties or ever appearing as a neighbor.
  const referenceTimeMs = Date.now();
  const scoreExpr = rankingScoreExpression('a', referenceTimeMs);
  const anchorScoreRow = db
    .prepare(`SELECT ${scoreExpr} AS rank_score FROM articles a WHERE a.id = ?`)
    .get(articleId) as { rank_score: number } | undefined;
  if (!anchorScoreRow) {
    return { previous: null, next: null };
  }

  const anchorRankScore = Number(anchorScoreRow.rank_score);
  const anchorTs = Number(target.effective_ts);
  const anchorPartitionRead = options.unreadOnly ? 0 : Number(target.read);

  const aheadRow = db
    .prepare(
      `
      SELECT COUNT(*) AS ahead_count
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE ${liveFilter.whereClause}
        AND a.feed_id = ?
        AND a.read = ?
        AND a.id != ?
        AND (
          ${scoreExpr} > ?
          OR (${scoreExpr} = ? AND ${effectiveTimestampExpression('a')} > ?)
          OR (${scoreExpr} = ? AND ${effectiveTimestampExpression('a')} = ? AND a.id > ?)
        )
    `,
    )
    .get(
      ...liveFilter.params,
      target.feed_id,
      anchorPartitionRead,
      articleId,
      anchorRankScore,
      anchorRankScore,
      anchorTs,
      anchorRankScore,
      anchorTs,
      articleId,
    ) as { ahead_count: number };

  const anchorFeedRank = 1 + Number(aheadRow?.ahead_count ?? 0);
  const anchorEffectiveScore =
    anchorRankScore - Math.min((anchorFeedRank - 1) * 2.5, 15);

  const diversityCte = buildFeedDiversityCte(liveFilter.whereClause, {
    cteName: 'ranked_article_ids',
    partitionBy: options.unreadOnly ? 'a.feed_id' : 'a.feed_id, a.read',
    referenceTimeMs,
  });

  const seekNeighbor = (previous: boolean): string | null => {
    const cmp = previous ? '>' : '<';
    const dir = previous ? 'ASC' : 'DESC';
    const row = db
      .prepare(
        `
        WITH ${diversityCte},
        scored AS (
          SELECT id,
                 ${diversifiedScoreExpression()} AS effective_score,
                 COALESCE(published_at, fetched_at) AS effective_ts
          FROM ranked_article_ids
        )
        SELECT id
        FROM scored
        WHERE id != ?
          AND (
            effective_score ${cmp} ?
            OR (effective_score = ? AND effective_ts ${cmp} ?)
            OR (effective_score = ? AND effective_ts = ? AND id ${cmp} ?)
          )
        ORDER BY effective_score ${dir}, effective_ts ${dir}, id ${dir}
        LIMIT 1
      `,
      )
      .get(
        ...liveFilter.params,
        articleId,
        anchorEffectiveScore,
        anchorEffectiveScore,
        anchorTs,
        anchorEffectiveScore,
        anchorTs,
        articleId,
      ) as { id: string } | undefined;
    return row?.id ?? null;
  };

  return {
    previous: seekNeighbor(true),
    next: seekNeighbor(false),
  };
}

function hasPreferenceModelHideHistory(
  db: Database.Database,
  articleId: string,
): boolean {
  const row = db
    .prepare(
      `
      SELECT 1 AS matched
      FROM user_interactions ui
      WHERE ui.article_id = ?
        AND ui.interaction_type = 'hide'
        AND json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.auto') = 1
        AND json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.reason') = 'preference_model'
      LIMIT 1
    `,
    )
    .get(articleId) as { matched: number } | undefined;
  return Boolean(row);
}

function compareAutoHiddenOrder(
  left: { effective_ts: number; fetched_at: number; id: string },
  right: { effective_ts: number; fetched_at: number; id: string },
): number {
  if (left.effective_ts !== right.effective_ts) {
    return right.effective_ts - left.effective_ts;
  }
  if (left.fetched_at !== right.fetched_at) {
    return right.fetched_at - left.fetched_at;
  }
  if (left.id === right.id) return 0;
  return left.id > right.id ? -1 : 1;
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
    const target = db
      .prepare(
        `
        SELECT a.id,
               ${effectiveTimestampExpression('a')} AS effective_ts,
               COALESCE(a.fetched_at, 0) AS fetched_at,
               CASE WHEN ${buildAutoHiddenWhereClause('a')} THEN 1 ELSE 0 END AS is_auto_hidden
        FROM articles a
        WHERE a.id = ? AND a.feed_id = ?
      `,
      )
      .get(articleId, feedId) as
      | {
          id: string;
          effective_ts: number;
          fetched_at: number;
          is_auto_hidden: number;
        }
      | undefined;

    if (
      !target ||
      (!target.is_auto_hidden && !hasPreferenceModelHideHistory(db, articleId))
    ) {
      return { previous: null, next: null };
    }

    const liveRows = db
      .prepare(
        buildAutoHiddenFeedQuery(
          `a.id, ${effectiveTimestampExpression('a')} AS effective_ts, COALESCE(a.fetched_at, 0) AS fetched_at`,
        ),
      )
      .all(feedId, HIDDEN_FEED_CONTENT_LIMIT) as Array<{
      id: string;
      effective_ts: number;
      fetched_at: number;
    }>;

    const existingIdx = liveRows.findIndex((row) => row.id === articleId);
    if (existingIdx >= 0) {
      return {
        previous: existingIdx > 0 ? liveRows[existingIdx - 1].id : null,
        next:
          existingIdx + 1 < liveRows.length
            ? liveRows[existingIdx + 1].id
            : null,
      };
    }

    const anchor = {
      id: articleId,
      effective_ts: Number(target.effective_ts),
      fetched_at: Number(target.fetched_at),
    };
    const tail = liveRows.at(-1);
    if (
      liveRows.length >= HIDDEN_FEED_CONTENT_LIMIT &&
      tail &&
      compareAutoHiddenOrder(anchor, tail) > 0
    ) {
      return { previous: null, next: null };
    }

    const insertIdx = liveRows.findIndex(
      (row) => compareAutoHiddenOrder(anchor, row) < 0,
    );
    if (insertIdx === -1) {
      return {
        previous: liveRows.at(-1)?.id ?? null,
        next: null,
      };
    }
    return {
      previous: insertIdx > 0 ? liveRows[insertIdx - 1].id : null,
      next: liveRows[insertIdx]?.id ?? null,
    };
  }

  const target = db
    .prepare(
      `
      SELECT ${effectiveTimestampExpression('a')} AS effective_ts,
             a.read, a.hidden, a.thumbs_down,
             a.read_at, a.hidden_at, a.rejected_at
      FROM articles a
      WHERE a.id = ? AND a.feed_id = ?
    `,
    )
    .get(articleId, feedId) as
    | {
        effective_ts: number;
        read: number;
        hidden: number;
        thumbs_down: number;
        read_at: number | null;
        hidden_at: number | null;
        rejected_at: number | null;
      }
    | undefined;

  if (
    !target ||
    !canActAsVisibleStreamAnchor(db, articleId, target, options.unreadOnly)
  ) {
    return { previous: null, next: null };
  }

  const whereParts = ['a.feed_id = ?', 'a.hidden = 0', 'a.thumbs_down = 0'];
  const whereParams: Array<string | number> = [feedId];
  if (options.unreadOnly) {
    whereParts.push('a.read = 0');
  }
  const whereClause = whereParts.join(' AND ');

  if (options.sort === 'newest' || options.sort === 'oldest') {
    return queryKeysetNeighbors(db, {
      fromClause: 'articles a',
      whereClause,
      whereParams,
      sortExpr: effectiveTimestampExpression('a'),
      idExpr: 'a.id',
      targetSortValue: Number(target.effective_ts),
      articleId,
      ascending: options.sort === 'oldest',
    });
  }

  const referenceTimeMs = Date.now();
  return queryRankedFeedKeysetNeighbors(db, {
    articleId,
    feedId,
    unreadOnly: options.unreadOnly,
    scoreExpr: rankingOrderExpression('a', referenceTimeMs),
    targetScoreExpr: rankingOrderExpression('target', referenceTimeMs),
    timestampExpr: effectiveTimestampExpression('a'),
    targetTimestampExpr: effectiveTimestampExpression('target'),
  });
}

function recoverPriorSavedTimestamp(
  db: Database.Database,
  articleId: string,
  target: {
    saved_at: number | null;
    published_at: number | null;
    fetched_at: number | null;
    updated_at: number | null;
  },
): number | null {
  if (target.saved_at !== null) {
    return Number(target.saved_at);
  }

  const historyRow = db
    .prepare(
      `
      SELECT CAST(
        json_extract(
          CASE WHEN json_valid(ash.before_state) THEN ash.before_state ELSE '{}' END,
          '$.savedAt'
        ) AS INTEGER
      ) AS saved_at
      FROM article_state_history ash
      WHERE ash.article_id = ?
        AND json_extract(
          CASE WHEN json_valid(ash.before_state) THEN ash.before_state ELSE '{}' END,
          '$.saved'
        ) = 1
      ORDER BY ash.created_at DESC, ash.rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId) as { saved_at: number | null } | undefined;

  if (historyRow !== undefined) {
    return Number(
      historyRow.saved_at ??
        target.published_at ??
        target.fetched_at ??
        target.updated_at ??
        0,
    );
  }

  const interactionRow = db
    .prepare(
      `
      SELECT MAX(ui.timestamp) AS saved_ts
      FROM user_interactions ui
      WHERE ui.article_id = ? AND ui.interaction_type = 'save'
    `,
    )
    .get(articleId) as { saved_ts: number | null } | undefined;

  if (
    interactionRow?.saved_ts !== null &&
    interactionRow?.saved_ts !== undefined
  ) {
    return Number(interactionRow.saved_ts);
  }

  return null;
}

function querySavedNeighbors(
  db: Database.Database,
  articleId: string,
): ArticleNeighbors {
  const savedTsExpr = savedTimestampExpression('a');
  const target = db
    .prepare(
      `
      SELECT a.saved, a.saved_at, a.updated_at, a.fetched_at, a.published_at,
             ${savedTsExpr} AS saved_ts
      FROM articles a
      WHERE a.id = ?
    `,
    )
    .get(articleId) as
    | {
        saved: number;
        saved_at: number | null;
        updated_at: number | null;
        fetched_at: number | null;
        published_at: number | null;
        saved_ts: number;
      }
    | undefined;

  if (!target) {
    return { previous: null, next: null };
  }

  const anchorSortValue =
    target.saved === 1
      ? Number(target.saved_ts)
      : recoverPriorSavedTimestamp(db, articleId, target);

  if (anchorSortValue === null) {
    return { previous: null, next: null };
  }

  return queryKeysetNeighbors(db, {
    fromClause: 'articles a',
    whereClause: 'a.saved = 1',
    whereParams: [],
    sortExpr: savedTsExpr,
    idExpr: 'a.id',
    targetSortValue: anchorSortValue,
    articleId,
  });
}

function matchesRecoveryScope(
  state: {
    hidden: number;
    rejected: number;
    thumbs_down: number;
    hide_reason: string;
  },
  effectiveReason: RecoveryReasonFilter | null,
  kind?: RecoveryKind,
): boolean {
  if (effectiveReason === 'actionable') {
    return state.hide_reason !== 'hide_on_open';
  }
  if (effectiveReason && effectiveReason !== 'all') {
    return state.hide_reason === effectiveReason;
  }
  if (!effectiveReason && kind === 'hidden') {
    return state.hidden === 1;
  }
  if (!effectiveReason && kind === 'rejected') {
    return state.rejected === 1 || state.thumbs_down === 1;
  }
  return true;
}

function recoverRestoredRecoveryAnchor(
  db: Database.Database,
  articleId: string,
  fallbackFetchedAt: number,
  effectiveReason: RecoveryReasonFilter | null,
  kind?: RecoveryKind,
): number | null {
  const historyRow = db
    .prepare(
      `
      SELECT ash.before_state, ash.created_at
      FROM article_state_history ash
      WHERE ash.article_id = ?
        AND ash.action IN ('unhide', 'restore', 'unreject', 'boost')
        AND ash.undone_at IS NULL
      ORDER BY ash.created_at DESC, ash.rowid DESC
      LIMIT 1
    `,
    )
    .get(articleId) as
    { before_state: string | null; created_at: number } | undefined;

  let priorHidden = 0;
  let priorRejected = 0;
  let priorTimestamp: number | null = null;
  let restoreTimestamp: number;

  if (historyRow) {
    restoreTimestamp = Number(historyRow.created_at);
    try {
      const parsed = JSON.parse(historyRow.before_state || '{}') as Record<
        string,
        unknown
      >;
      priorHidden = parsed.hidden ? 1 : 0;
      priorRejected = parsed.rejected || parsed.thumbsDown ? 1 : 0;
      const rawTs = parsed.hiddenAt ?? parsed.rejectedAt;
      if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
        priorTimestamp = rawTs;
      }
    } catch {
      priorHidden = 1;
    }
  } else {
    const uiRestore = db
      .prepare(
        `
        SELECT ui.timestamp
        FROM user_interactions ui
        WHERE ui.article_id = ?
          AND ui.interaction_type IN ('unhide', 'restore', 'unreject', 'boost')
          AND COALESCE(json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.undone_at'), 0) = 0
        ORDER BY ui.timestamp DESC, ui.rowid DESC
        LIMIT 1
      `,
      )
      .get(articleId) as { timestamp: number } | undefined;
    if (!uiRestore) {
      return null;
    }
    restoreTimestamp = Number(uiRestore.timestamp);
  }

  let priorReason = priorRejected ? 'rejected' : 'manual';
  if (!priorRejected) {
    const lastHideBeforeRestore = db
      .prepare(
        `
        SELECT ui.interaction_type, ui.timestamp, ui.metadata
        FROM user_interactions ui
        WHERE ui.article_id = ?
          AND ui.interaction_type IN ('hide', 'reject', 'thumbs_down')
          AND ui.timestamp <= ?
          AND COALESCE(json_extract(CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END, '$.undone_at'), 0) = 0
        ORDER BY ui.timestamp DESC, ui.rowid DESC
        LIMIT 1
      `,
      )
      .get(articleId, restoreTimestamp) as
      | { interaction_type: string; timestamp: number; metadata: string | null }
      | undefined;

    if (lastHideBeforeRestore) {
      if (priorTimestamp === null) {
        priorTimestamp = Number(lastHideBeforeRestore.timestamp);
      }
      if (
        lastHideBeforeRestore.interaction_type === 'reject' ||
        lastHideBeforeRestore.interaction_type === 'thumbs_down'
      ) {
        priorRejected = 1;
        priorReason = 'rejected';
      } else {
        priorHidden = 1;
        try {
          const meta = JSON.parse(
            lastHideBeforeRestore.metadata || '{}',
          ) as Record<string, unknown>;
          if (meta.auto && meta.reason === 'preference_model') {
            priorReason = 'preference_model';
          } else if (meta.auto && meta.reason === 'hide_on_open') {
            priorReason = 'hide_on_open';
          } else {
            priorReason = 'manual';
          }
        } catch {
          priorReason = 'manual';
        }
      }
    } else if (!historyRow) {
      return null;
    }
  }

  if (
    !matchesRecoveryScope(
      {
        hidden: priorHidden,
        rejected: priorRejected,
        thumbs_down: priorRejected,
        hide_reason: priorReason,
      },
      effectiveReason,
      kind,
    )
  ) {
    return null;
  }

  return priorTimestamp ?? fallbackFetchedAt;
}

function queryRecoveryNeighbors(
  db: Database.Database,
  articleId: string,
  options: {
    rawReason?: string | null;
    rawKind?: string | null;
    feedId?: string | null;
    q?: string | null;
  },
): ArticleNeighbors {
  let reason: RecoveryReasonFilter | undefined;
  if (
    options.rawReason !== null &&
    options.rawReason !== undefined &&
    options.rawReason.trim() !== ''
  ) {
    const normalizedReason = options.rawReason.trim().toLowerCase();
    if (
      !RECOVERY_REASON_FILTERS.includes(
        normalizedReason as RecoveryReasonFilter,
      )
    ) {
      return { previous: null, next: null };
    }
    reason = normalizedReason as RecoveryReasonFilter;
  }

  let kind: RecoveryKind | undefined;
  if (
    options.rawKind !== null &&
    options.rawKind !== undefined &&
    options.rawKind.trim() !== ''
  ) {
    const normalizedKind = options.rawKind.trim().toLowerCase();
    if (!['all', 'hidden', 'rejected'].includes(normalizedKind)) {
      return { previous: null, next: null };
    }
    kind = normalizedKind as RecoveryKind;
  }

  let normalizedSearch: ReturnType<typeof normalizeFtsSearchQuery> = null;
  if (options.q !== null && options.q !== undefined) {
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
    reason ?? (kind ? null : 'actionable');
  const feedId = options.feedId?.trim() || undefined;
  const hasPositiveFts = Boolean(
    normalizedSearch &&
    normalizedSearch.ftsQuery &&
    !normalizedSearch.standaloneNegation,
  );
  const fromClause = hasPositiveFts
    ? 'articles a JOIN article_search ON article_search.rowid = a.rowid'
    : 'articles a';

  const structuralWhere = ['a.cleared_at IS NULL'];
  const structuralParams: Array<string | number> = [];
  if (feedId) {
    structuralWhere.push('a.feed_id = ?');
    structuralParams.push(feedId);
  }
  if (hasPositiveFts && normalizedSearch) {
    structuralWhere.push('article_search MATCH ?');
    structuralParams.push(normalizedSearch.ftsQuery);
  } else if (normalizedSearch?.standaloneNegation) {
    structuralWhere.push(
      'NOT EXISTS (SELECT 1 FROM article_search WHERE article_search.rowid = a.rowid AND article_search MATCH ?)',
    );
    structuralParams.push(normalizedSearch.standaloneNegation);
  }

  const hideReasonExpr = buildRecoveryHideReasonExpression('a');
  const recoveryTsExpr = 'COALESCE(a.hidden_at, a.rejected_at, a.fetched_at)';

  const target = db
    .prepare(
      `
      SELECT a.hidden,
             a.rejected,
             a.thumbs_down,
             COALESCE(a.fetched_at, 0) AS fetched_at,
             ${recoveryTsExpr} AS state_changed_at,
             ${hideReasonExpr} AS hide_reason
      FROM ${fromClause}
      WHERE a.id = ? AND ${structuralWhere.join(' AND ')}
    `,
    )
    .get(articleId, ...structuralParams) as
    | {
        hidden: number;
        rejected: number;
        thumbs_down: number;
        fetched_at: number;
        state_changed_at: number;
        hide_reason: string;
      }
    | undefined;

  if (!target) {
    return { previous: null, next: null };
  }

  let anchorSortValue: number | null;
  if (
    target.hidden === 1 ||
    target.rejected === 1 ||
    target.thumbs_down === 1
  ) {
    if (!matchesRecoveryScope(target, effectiveReason, kind)) {
      return { previous: null, next: null };
    }
    anchorSortValue = Number(target.state_changed_at);
  } else {
    anchorSortValue = recoverRestoredRecoveryAnchor(
      db,
      articleId,
      Number(target.fetched_at),
      effectiveReason,
      kind,
    );
    if (anchorSortValue === null) {
      return { previous: null, next: null };
    }
  }

  const liveWhere = [
    ...structuralWhere,
    '(a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)',
  ];
  const liveParams = [...structuralParams];

  if (effectiveReason === 'actionable') {
    liveWhere.push(`(${hideReasonExpr}) != 'hide_on_open'`);
  } else if (effectiveReason && effectiveReason !== 'all') {
    liveWhere.push(`(${hideReasonExpr}) = ?`);
    liveParams.push(effectiveReason);
  } else if (!effectiveReason && kind === 'hidden') {
    liveWhere.push('a.hidden = 1');
  } else if (!effectiveReason && kind === 'rejected') {
    liveWhere.push('(a.rejected = 1 OR a.thumbs_down = 1)');
  }

  return queryKeysetNeighbors(db, {
    fromClause,
    whereClause: liveWhere.join(' AND '),
    whereParams: liveParams,
    sortExpr: recoveryTsExpr,
    idExpr: 'a.id',
    targetSortValue: anchorSortValue,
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
    return {
      returnPath: validFrom,
      neighbors: queryRecoveryNeighbors(db, article.id, {
        rawReason: fromUrl.searchParams.get('reason'),
        rawKind: fromUrl.searchParams.get('kind'),
        feedId: fromUrl.searchParams.get('feedId'),
        q: fromUrl.searchParams.get('q'),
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
    return {
      returnPath: validFrom,
      neighbors: getCachedDigestNeighbors(article.id, parsedDays, {
        query: fromUrl.searchParams.get('q'),
        clusterId: fromUrl.searchParams.get('cluster'),
        feedId: fromUrl.searchParams.get('feedId'),
        showAll: fromUrl.searchParams.get('all') === '1',
      }),
    };
  }

  return {
    returnPath: validFrom,
    neighbors: singleFeedNeighbors(db, article),
  };
}
