import type Database from 'better-sqlite3';
import { validateStreamOrigin } from '#lib/reader-queue.ts';
import {
  buildRecoveryFilterSqlClause,
  buildRecoveryHideReasonExpression,
  buildRecoverySearchSqlParts,
  resolveEffectiveRecoveryReason,
} from '#lib/server/article-state.ts';
import { getCachedDigestNeighbors } from '#lib/server/digest.ts';
import {
  buildAutoHiddenWhereClause,
  HIDDEN_FEED_CONTENT_LIMIT,
} from '#lib/server/feed/articles.ts';
import { getPreferenceStateForArticle } from '#lib/server/preferences.ts';
import {
  parseArticleSort,
  rankingScoreExpression,
  type ArticleSort,
} from '#lib/server/ranking.ts';
import { findSearchNeighbors } from '#lib/server/search.ts';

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

function singleFeedNeighbors(
  db: Database.Database,
  article: ArticleNeighborSeed,
): ArticleNeighbors {
  const published = Number(article.published_at ?? article.fetched_at);
  const queryNeighbor = (previous: boolean): string | null => {
    const comparison = previous ? '>' : '<';
    const order = previous ? 'ASC' : 'DESC';
    const row = db
      .prepare(
        `
        SELECT id FROM articles
        WHERE feed_id = ? AND hidden = 0 AND thumbs_down = 0
          AND (COALESCE(published_at, fetched_at), id) ${comparison} (?, ?)
        ORDER BY COALESCE(published_at, fetched_at) ${order}, id ${order}
        LIMIT 1
      `,
      )
      .get(article.feed_id, published, article.id) as
      { id: string } | undefined;
    return row?.id ?? null;
  };

  return {
    previous: queryNeighbor(true),
    next: queryNeighbor(false),
  };
}

function resolveExcludedAnchorRankOverrides(
  db: Database.Database,
  articleId: string,
  options: { unreadOnly: boolean; excludeThumbsDown: boolean },
): {
  anchorHeuristicOverride: number | null;
  anchorPartitionRead: number | null;
} {
  const anchor = db
    .prepare(
      `SELECT id, read, saved, hidden, thumbs_up, thumbs_down, combined_score
       FROM articles WHERE id = ?`,
    )
    .get(articleId) as
    | {
        id: string;
        read: number;
        saved: number;
        hidden: number;
        thumbs_up: number;
        thumbs_down: number;
        combined_score: number | null;
      }
    | undefined;

  if (!anchor) {
    return { anchorHeuristicOverride: null, anchorPartitionRead: null };
  }

  const isExcluded =
    anchor.hidden === 1 ||
    (options.excludeThumbsDown && anchor.thumbs_down === 1) ||
    (options.unreadOnly && anchor.read === 1);
  if (!isExcluded) {
    return { anchorHeuristicOverride: null, anchorPartitionRead: null };
  }

  const explicitReadBefore =
    anchor.read === 1 && !options.unreadOnly
      ? Boolean(
          db
            .prepare(
              `SELECT 1 FROM article_state_history
               WHERE article_id = ? AND action = 'read' AND undone_at IS NULL
               LIMIT 1`,
            )
            .get(articleId),
        )
      : false;
  const anchorPartitionRead = explicitReadBefore ? 1 : 0;

  if (anchor.combined_score != null && Number(anchor.combined_score) !== 0) {
    return { anchorHeuristicOverride: null, anchorPartitionRead };
  }

  const openRow = db
    .prepare(
      `SELECT timestamp, metadata FROM user_interactions
       WHERE article_id = ? AND interaction_type = 'open'
       ORDER BY timestamp DESC, rowid DESC
       LIMIT 1`,
    )
    .get(articleId) as
    { timestamp: number; metadata: string | null } | undefined;

  let ignoreDeltas: unknown = undefined;
  if (openRow) {
    const cohortRefreshAfterOpen = db
      .prepare(
        `SELECT 1 FROM user_interactions
         WHERE interaction_type IN ('thumbs_up', 'thumbs_down', 'boost', 'save', 'hide')
           AND COALESCE(
             json_extract(
               CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
               '$.auto'
             ),
             0
           ) = 0
           AND timestamp >= ?
         LIMIT 1`,
      )
      .get(openRow.timestamp);
    if (!cohortRefreshAfterOpen) {
      try {
        const parsed = JSON.parse(openRow.metadata || '{}') as {
          preference_deltas?: unknown;
        };
        ignoreDeltas = parsed.preference_deltas;
      } catch {
        // Ignore malformed metadata.
      }
    }
  }

  const prefState = getPreferenceStateForArticle(articleId, { ignoreDeltas });
  const thumbsDownPenalty =
    !options.excludeThumbsDown && anchor.thumbs_down ? 20 : 0;
  const anchorHeuristicOverride = Math.max(
    0,
    Math.min(
      100,
      50 +
        (anchorPartitionRead ? 2 : 0) +
        (anchor.saved ? 10 : 0) +
        (anchor.thumbs_up ? 25 : 0) -
        thumbsDownPenalty +
        prefState.adjustment,
    ),
  );

  return { anchorHeuristicOverride, anchorPartitionRead };
}

function buildAnchorScoreSql(
  alias: string,
  articleId: string,
  anchorHeuristicOverride: number | null,
): { expr: string; params: Array<string | number> } {
  const baseScore = rankingScoreExpression(alias);
  if (anchorHeuristicOverride === null) {
    return { expr: baseScore, params: [] };
  }
  return {
    expr: `(${baseScore} + CASE
      WHEN ${alias}.id = ? AND NULLIF(${alias}.combined_score, 0) IS NULL
        THEN (? - COALESCE(${alias}.heuristic_score, 0))
      ELSE 0
    END)`,
    params: [articleId, anchorHeuristicOverride],
  };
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
  const whereParts = ['f.enabled = 1'];
  const whereParams: Array<string | number> = [];

  if (options.unreadOnly) {
    whereParts.push(
      '((a.hidden = 0 AND a.thumbs_down = 0 AND a.read = 0) OR a.id = ?)',
    );
    whereParams.push(articleId);
  } else {
    whereParts.push('((a.hidden = 0 AND a.thumbs_down = 0) OR a.id = ?)');
    whereParams.push(articleId);
  }
  if (options.category) {
    whereParts.push('TRIM(f.category) = ?');
    whereParams.push(options.category);
  }

  const whereClause = whereParts.join(' AND ');

  if (options.sort === 'newest' || options.sort === 'oldest') {
    const dir = options.sort === 'oldest' ? 'ASC' : 'DESC';
    const row = db
      .prepare(
        `
        WITH ordered AS (
          SELECT a.id,
                 LAG(a.id) OVER (
                   ORDER BY COALESCE(a.published_at, a.fetched_at) ${dir}, a.id ${dir}
                 ) AS previous_id,
                 LEAD(a.id) OVER (
                   ORDER BY COALESCE(a.published_at, a.fetched_at) ${dir}, a.id ${dir}
                 ) AS next_id
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          WHERE ${whereClause}
        )
        SELECT previous_id, next_id FROM ordered WHERE id = ?
      `,
      )
      .get(...whereParams, articleId) as
      { previous_id: string | null; next_id: string | null } | undefined;
    return {
      previous: row?.previous_id ?? null,
      next: row?.next_id ?? null,
    };
  }

  const { anchorHeuristicOverride, anchorPartitionRead } =
    resolveExcludedAnchorRankOverrides(db, articleId, {
      unreadOnly: options.unreadOnly,
      excludeThumbsDown: true,
    });
  const scoreSql = buildAnchorScoreSql('a', articleId, anchorHeuristicOverride);
  const partitionReadExpr =
    anchorPartitionRead !== null
      ? 'CASE WHEN a.id = ? THEN ? ELSE a.read END'
      : 'a.read';
  const partitionParams =
    anchorPartitionRead !== null ? [articleId, anchorPartitionRead] : [];
  const row = db
    .prepare(
      `
      WITH scored_articles AS (
        SELECT a.id, a.feed_id, a.published_at, a.fetched_at,
               ${partitionReadExpr} AS partition_read,
               ${scoreSql.expr} AS rank_score
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${whereClause}
      ),
      ranked_article_ids AS (
        SELECT id, feed_id, published_at, fetched_at, rank_score,
               ROW_NUMBER() OVER (
                 PARTITION BY feed_id, partition_read
                 ORDER BY rank_score DESC,
                          COALESCE(published_at, fetched_at) DESC,
                          id DESC
               ) AS feed_rank
        FROM scored_articles
      ),
      ordered AS (
        SELECT id,
               LAG(id) OVER (
                 ORDER BY rank_score - MIN((feed_rank - 1) * 2.5, 15) DESC,
                          COALESCE(published_at, fetched_at) DESC,
                          id DESC
               ) AS previous_id,
               LEAD(id) OVER (
                 ORDER BY rank_score - MIN((feed_rank - 1) * 2.5, 15) DESC,
                          COALESCE(published_at, fetched_at) DESC,
                          id DESC
               ) AS next_id
        FROM ranked_article_ids
      )
      SELECT previous_id, next_id FROM ordered WHERE id = ?
    `,
    )
    .get(...partitionParams, ...scoreSql.params, ...whereParams, articleId) as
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
    const row = db
      .prepare(
        `
        WITH limited AS (
          SELECT a.id
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          WHERE a.feed_id = ?
            AND (${buildAutoHiddenWhereClause('a')} OR a.id = ?)
          ORDER BY COALESCE(a.published_at, a.fetched_at) DESC, a.fetched_at DESC
          LIMIT ?
        ),
        ordered AS (
          SELECT id,
                 LAG(id) OVER () AS previous_id,
                 LEAD(id) OVER () AS next_id
          FROM limited
        )
        SELECT previous_id, next_id FROM ordered WHERE id = ?
      `,
      )
      .get(feedId, articleId, HIDDEN_FEED_CONTENT_LIMIT, articleId) as
      { previous_id: string | null; next_id: string | null } | undefined;

    return {
      previous: row?.previous_id ?? null,
      next: row?.next_id ?? null,
    };
  }

  const whereParts = ['a.feed_id = ?'];
  const whereParams: Array<string | number> = [feedId];
  if (options.unreadOnly) {
    whereParts.push('((a.hidden = 0 AND a.read = 0) OR a.id = ?)');
    whereParams.push(articleId);
  } else {
    whereParts.push('(a.hidden = 0 OR a.id = ?)');
    whereParams.push(articleId);
  }

  if (options.sort === 'newest' || options.sort === 'oldest') {
    const dir = options.sort === 'oldest' ? 'ASC' : 'DESC';
    const orderBy = `COALESCE(a.published_at, a.fetched_at) ${dir}, a.id ${dir}`;
    const row = db
      .prepare(
        `
        WITH ordered AS (
          SELECT a.id,
                 LAG(a.id) OVER (ORDER BY ${orderBy}) AS previous_id,
                 LEAD(a.id) OVER (ORDER BY ${orderBy}) AS next_id
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          WHERE ${whereParts.join(' AND ')}
        )
        SELECT previous_id, next_id FROM ordered WHERE id = ?
      `,
      )
      .get(...whereParams, articleId) as
      { previous_id: string | null; next_id: string | null } | undefined;

    return {
      previous: row?.previous_id ?? null,
      next: row?.next_id ?? null,
    };
  }

  const { anchorHeuristicOverride } = resolveExcludedAnchorRankOverrides(
    db,
    articleId,
    {
      unreadOnly: options.unreadOnly,
      excludeThumbsDown: false,
    },
  );
  const scoreSql = buildAnchorScoreSql('a', articleId, anchorHeuristicOverride);
  const row = db
    .prepare(
      `
      WITH scored AS (
        SELECT a.id, a.published_at, a.fetched_at,
               ${scoreSql.expr} AS rank_score
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${whereParts.join(' AND ')}
      ),
      ordered AS (
        SELECT id,
               LAG(id) OVER (
                 ORDER BY rank_score DESC, COALESCE(published_at, fetched_at) DESC, id DESC
               ) AS previous_id,
               LEAD(id) OVER (
                 ORDER BY rank_score DESC, COALESCE(published_at, fetched_at) DESC, id DESC
               ) AS next_id
        FROM scored
      )
      SELECT previous_id, next_id FROM ordered WHERE id = ?
    `,
    )
    .get(...scoreSql.params, ...whereParams, articleId) as
    { previous_id: string | null; next_id: string | null } | undefined;

  return {
    previous: row?.previous_id ?? null,
    next: row?.next_id ?? null,
  };
}

function querySavedNeighbors(
  db: Database.Database,
  articleId: string,
): ArticleNeighbors {
  const row = db
    .prepare(
      `
      WITH matched AS (
        SELECT a.id,
               COALESCE(
                 a.saved_at,
                 CASE WHEN a.id = ? THEN COALESCE(
                   (
                     SELECT CAST(json_extract(h.before_state, '$.savedAt') AS INTEGER)
                     FROM article_state_history h
                     WHERE h.article_id = a.id
                       AND h.undone_at IS NULL
                       AND json_valid(h.before_state) = 1
                       AND json_extract(h.before_state, '$.savedAt') IS NOT NULL
                     ORDER BY h.created_at DESC, h.rowid DESC
                     LIMIT 1
                   ),
                   (
                     SELECT ui.timestamp
                     FROM user_interactions ui
                     WHERE ui.article_id = a.id AND ui.interaction_type = 'save'
                     ORDER BY ui.timestamp DESC, ui.rowid DESC
                     LIMIT 1
                   )
                 ) END,
                 a.updated_at,
                 a.fetched_at
               ) AS saved_sort_at
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.saved = 1 OR a.id = ?
      ),
      ordered AS (
        SELECT id,
               LAG(id) OVER (
                 ORDER BY saved_sort_at DESC, id DESC
               ) AS previous_id,
               LEAD(id) OVER (
                 ORDER BY saved_sort_at DESC, id DESC
               ) AS next_id
        FROM matched
      )
      SELECT previous_id, next_id FROM ordered WHERE id = ?
    `,
    )
    .get(articleId, articleId, articleId) as
    { previous_id: string | null; next_id: string | null } | undefined;

  return {
    previous: row?.previous_id ?? null,
    next: row?.next_id ?? null,
  };
}

function queryRecoveryNeighbors(
  db: Database.Database,
  articleId: string,
  options: {
    reason?: string | null;
    kind?: string | null;
    feedId?: string | null;
    q?: string;
  },
): ArticleNeighbors {
  const searchSql = buildRecoverySearchSqlParts(options.q, { strict: false });
  if (searchSql.emptyMatch) {
    return { previous: null, next: null };
  }

  const { effectiveReason, effectiveKind } = resolveEffectiveRecoveryReason({
    reason: options.reason,
    kind: options.kind,
  });

  const baseWhereParts = [
    'a.cleared_at IS NULL',
    '((a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1) OR a.id = ?)',
  ];
  const baseParams: Array<string | number> = [articleId];

  const trimmedFeedId = options.feedId?.trim();
  if (trimmedFeedId) {
    baseWhereParts.push('a.feed_id = ?');
    baseParams.push(trimmedFeedId);
  }
  baseWhereParts.push(...searchSql.searchWhereParts);
  baseParams.push(...searchSql.searchParams);

  const reasonFilter = buildRecoveryFilterSqlClause({
    effectiveReason,
    effectiveKind,
    anchorArticleId: articleId,
  });
  const filterWhere = reasonFilter.clause ? `WHERE ${reasonFilter.clause}` : '';

  const row = db
    .prepare(
      `
      WITH classified AS (
        SELECT a.id,
               a.hidden,
               a.rejected,
               a.thumbs_down,
               COALESCE(
                 a.hidden_at,
                 a.rejected_at,
                 CASE WHEN a.id = ? THEN COALESCE(
                   (
                     SELECT COALESCE(
                       CAST(json_extract(h.before_state, '$.hiddenAt') AS INTEGER),
                       CAST(json_extract(h.before_state, '$.rejectedAt') AS INTEGER)
                     )
                     FROM article_state_history h
                     WHERE h.article_id = a.id
                       AND h.undone_at IS NULL
                       AND json_valid(h.before_state) = 1
                       AND (
                         json_extract(h.before_state, '$.hiddenAt') IS NOT NULL
                         OR json_extract(h.before_state, '$.rejectedAt') IS NOT NULL
                       )
                     ORDER BY h.created_at DESC, h.rowid DESC
                     LIMIT 1
                   ),
                   (
                     SELECT ui.timestamp
                     FROM user_interactions ui
                     WHERE ui.article_id = a.id
                       AND ui.interaction_type IN ('hide', 'thumbs_down')
                     ORDER BY ui.timestamp DESC, ui.rowid DESC
                     LIMIT 1
                   )
                 ) END,
                 a.fetched_at
               ) AS state_changed_at,
               ${buildRecoveryHideReasonExpression('a')} AS hide_reason
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        ${searchSql.searchJoin}
        WHERE ${baseWhereParts.join(' AND ')}
      ),
      ordered AS (
        SELECT id,
               LAG(id) OVER (
                 ORDER BY state_changed_at DESC, id DESC
               ) AS previous_id,
               LEAD(id) OVER (
                 ORDER BY state_changed_at DESC, id DESC
               ) AS next_id
        FROM classified
        ${filterWhere}
      )
      SELECT previous_id, next_id FROM ordered WHERE id = ?
    `,
    )
    .get(articleId, ...baseParams, ...reasonFilter.params, articleId) as
    { previous_id: string | null; next_id: string | null } | undefined;

  return {
    previous: row?.previous_id ?? null,
    next: row?.next_id ?? null,
  };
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
        reason: fromUrl.searchParams.get('reason'),
        kind: fromUrl.searchParams.get('kind'),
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
      neighbors: getCachedDigestNeighbors(article.id, parsedDays),
    };
  }

  return {
    returnPath: validFrom,
    neighbors: singleFeedNeighbors(db, article),
  };
}
