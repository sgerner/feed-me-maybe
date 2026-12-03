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
  buildAutoHiddenFeedQuery,
  HIDDEN_FEED_CONTENT_LIMIT,
} from '#lib/server/feed/articles.ts';
import {
  queryKeysetNeighbors,
  queryRankedFeedKeysetNeighbors,
  queryWindowNeighbors,
  type ArticleNeighbors,
} from '#lib/server/neighbor-window.ts';
import {
  buildFeedDiversityCte,
  buildGlobalStreamFilter,
  diversifiedOrderByClause,
  effectiveScoreExpression,
  effectiveTimestampExpression,
  parseArticleSort,
  rankingOrderExpression,
  rankingScoreFromEffectiveExpression,
  recoverPriorStreamAnchorState,
  recoverPriorStreamEffectiveScore,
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
  if (options.sort === 'newest' || options.sort === 'oldest') {
    const targetWhereParts = ['a.id = ?', 'f.enabled = 1'];
    const targetParams: Array<string | number> = [articleId];
    if (options.category) {
      targetWhereParts.push('TRIM(f.category) = ?');
      targetParams.push(options.category);
    }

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

  const targetState = db
    .prepare(
      `
      SELECT a.read, a.hidden, a.thumbs_down, a.rejected
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE a.id = ? AND f.enabled = 1${options.category ? ' AND TRIM(f.category) = ?' : ''}
    `,
    )
    .get(
      ...(options.category ? [articleId, options.category] : [articleId]),
    ) as
    | {
        read: number;
        hidden: number;
        thumbs_down: number;
        rejected: number | null;
      }
    | undefined;
  if (!targetState) {
    return { previous: null, next: null };
  }

  const isRemovedFromStream = Boolean(
    targetState.hidden ||
    targetState.thumbs_down ||
    targetState.rejected ||
    (options.unreadOnly && targetState.read),
  );
  const priorAnchor = isRemovedFromStream
    ? recoverPriorStreamAnchorState(db, articleId, {
        unreadOnly: options.unreadOnly,
      })
    : null;
  const priorEffectiveScore = priorAnchor?.effectiveScore ?? null;

  const { whereClause, params: whereParams } = buildGlobalStreamFilter({
    category: options.category,
    unreadOnly: options.unreadOnly,
    includeArticleId: articleId,
  });

  const partitionBy =
    priorAnchor !== null
      ? 'a.feed_id, CASE WHEN a.id = ? THEN ? ELSE a.read END'
      : options.unreadOnly
        ? 'a.feed_id, CASE WHEN a.id = ? THEN 0 ELSE a.read END'
        : 'a.feed_id, a.read';
  const partitionParams =
    priorAnchor !== null
      ? [articleId, priorAnchor.priorRead]
      : options.unreadOnly
        ? [articleId]
        : [];
  const effectiveScoreExpr =
    priorEffectiveScore !== null
      ? `CASE WHEN a.id = ? THEN ? ELSE ${effectiveScoreExpression('a')} END`
      : undefined;
  const selectScoreParams =
    priorEffectiveScore !== null ? [articleId, priorEffectiveScore] : [];

  return queryWindowNeighbors(db, {
    withCtes: [
      buildFeedDiversityCte(whereClause, {
        partitionBy,
        effectiveScoreExpr,
      }),
    ],
    fromClause: 'ranked_article_ids',
    orderBy: diversifiedOrderByClause(),
    params: [
      ...selectScoreParams,
      ...partitionParams,
      ...selectScoreParams,
      ...whereParams,
    ],
    articleId,
  });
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
    return queryWindowNeighbors(db, {
      withCtes: [
        `limited AS (${buildAutoHiddenFeedQuery('a.id', { includeArticleId: true })})`,
      ],
      fromClause: 'limited',
      params: [feedId, articleId, HIDDEN_FEED_CONTENT_LIMIT],
      articleId,
    });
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

  const targetState = db
    .prepare(
      `
      SELECT a.read, a.hidden, a.thumbs_down, a.rejected
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE a.id = ? AND a.feed_id = ?
    `,
    )
    .get(articleId, feedId) as
    | {
        read: number;
        hidden: number;
        thumbs_down: number;
        rejected: number | null;
      }
    | undefined;
  if (!targetState) {
    return { previous: null, next: null };
  }

  const isRemovedFromFeedStream = Boolean(
    targetState.hidden ||
    targetState.thumbs_down ||
    targetState.rejected ||
    (options.unreadOnly && targetState.read),
  );
  const priorEffectiveScore = isRemovedFromFeedStream
    ? recoverPriorStreamEffectiveScore(db, articleId, {
        unreadOnly: options.unreadOnly,
      })
    : null;

  return queryRankedFeedKeysetNeighbors(db, {
    articleId,
    feedId,
    unreadOnly: options.unreadOnly,
    scoreExpr: rankingOrderExpression('a'),
    targetScoreExpr:
      priorEffectiveScore !== null
        ? rankingScoreFromEffectiveExpression('?', 'target')
        : rankingOrderExpression('target'),
    targetScoreParams:
      priorEffectiveScore !== null ? [priorEffectiveScore] : undefined,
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

function recoverPriorRecoveryTimestamp(
  db: Database.Database,
  articleId: string,
  kind: RecoveryKind | undefined,
  fallbackFetchedAt: number,
): number | null {
  const historyKindCondition =
    kind === 'hidden'
      ? "json_extract(ash.before_state, '$.hidden') = 1"
      : kind === 'rejected'
        ? "(json_extract(ash.before_state, '$.rejected') = 1 OR json_extract(ash.before_state, '$.thumbsDown') = 1)"
        : "(json_extract(ash.before_state, '$.hidden') = 1 OR json_extract(ash.before_state, '$.rejected') = 1 OR json_extract(ash.before_state, '$.thumbsDown') = 1)";
  const interactionKindCondition =
    kind === 'hidden'
      ? "ui.interaction_type = 'hide'"
      : kind === 'rejected'
        ? "ui.interaction_type = 'thumbs_down'"
        : "ui.interaction_type IN ('hide', 'thumbs_down')";

  const row = db
    .prepare(
      `
      SELECT
        (
          SELECT COALESCE(
            CAST(json_extract(ash.before_state, '$.hiddenAt') AS INTEGER),
            CAST(json_extract(ash.before_state, '$.rejectedAt') AS INTEGER)
          )
          FROM article_state_history ash
          WHERE ash.article_id = ?
            AND json_valid(ash.before_state) = 1
            AND ${historyKindCondition}
            AND ash.undone_at IS NULL
          ORDER BY ash.created_at DESC, ash.rowid DESC
          LIMIT 1
        ) AS history_ts,
        EXISTS (
          SELECT 1
          FROM article_state_history ash
          WHERE ash.article_id = ?
            AND json_valid(ash.before_state) = 1
            AND ${historyKindCondition}
            AND ash.undone_at IS NULL
        ) AS had_history,
        (
          SELECT ui.timestamp
          FROM user_interactions ui
          WHERE ui.article_id = ?
            AND ${interactionKindCondition}
          ORDER BY ui.timestamp DESC, ui.rowid DESC
          LIMIT 1
        ) AS interaction_ts
    `,
    )
    .get(articleId, articleId, articleId) as
    | {
        history_ts: number | null;
        had_history: number;
        interaction_ts: number | null;
      }
    | undefined;

  if (!row) return null;
  if (row.had_history || row.interaction_ts !== null) {
    return row.history_ts ?? row.interaction_ts ?? fallbackFetchedAt;
  }
  return null;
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

  const isCurrentlyInRecovery =
    target.cleared_at === null &&
    Boolean(target.hidden || target.rejected || target.thumbs_down);

  let targetTimestamp: number | null;
  if (isCurrentlyInRecovery) {
    if (
      effectiveReason === 'actionable' &&
      target.hide_reason === 'hide_on_open'
    ) {
      return { previous: null, next: null };
    }
    if (
      effectiveReason &&
      effectiveReason !== 'all' &&
      effectiveReason !== 'actionable' &&
      target.hide_reason !== effectiveReason
    ) {
      return { previous: null, next: null };
    }
    if (!effectiveReason && options.kind === 'hidden' && !target.hidden) {
      return { previous: null, next: null };
    }
    if (
      !effectiveReason &&
      options.kind === 'rejected' &&
      !target.rejected &&
      !target.thumbs_down
    ) {
      return { previous: null, next: null };
    }
    targetTimestamp = target.ts;
  } else if (
    target.cleared_at !== null &&
    Boolean(target.hidden || target.rejected || target.thumbs_down)
  ) {
    targetTimestamp = target.ts;
  } else {
    targetTimestamp = recoverPriorRecoveryTimestamp(
      db,
      articleId,
      options.kind,
      target.fetched_at,
    );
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
    return {
      returnPath: validFrom,
      neighbors: getCachedDigestNeighbors(article.id, parsedDays, {
        query: fromUrl.searchParams.get('q'),
        clusterId: fromUrl.searchParams.get('cluster'),
        feedId: fromUrl.searchParams.get('feedId'),
        showAll:
          fromUrl.searchParams.get('all') === '1' ||
          fromUrl.searchParams.get('all') === 'true',
      }),
    };
  }

  return {
    returnPath: validFrom,
    neighbors: singleFeedNeighbors(db, article),
  };
}
