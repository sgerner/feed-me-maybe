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
  buildAutoHiddenWhereClause,
  HIDDEN_FEED_CONTENT_LIMIT,
} from '#lib/server/feed/articles.ts';
import {
  parseArticleSort,
  rankingOrderExpression,
  rankingScoreExpression,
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

function queryGlobalStreamNeighbors(
  db: Database.Database,
  articleId: string,
  options: {
    category: string;
    sort: ArticleSort;
    unreadOnly: boolean;
  },
): ArticleNeighbors {
  const whereParts = [
    'f.enabled = 1',
    '((a.hidden = 0 AND a.thumbs_down = 0) OR a.id = ?)',
  ];
  const whereParams: Array<string | number> = [articleId];

  if (options.unreadOnly) {
    whereParts.push('(a.read = 0 OR a.id = ?)');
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

  const score = rankingScoreExpression('a');
  const partitionReadExpr = options.unreadOnly
    ? 'CASE WHEN a.id = ? THEN 0 ELSE a.read END'
    : 'a.read';
  const partitionParams = options.unreadOnly ? [articleId] : [];
  const row = db
    .prepare(
      `
      WITH ranked_article_ids AS (
        SELECT a.id, a.feed_id, a.published_at, a.fetched_at,
               ${score} AS rank_score,
               ROW_NUMBER() OVER (
                 PARTITION BY a.feed_id, ${partitionReadExpr}
                 ORDER BY ${score} DESC,
                          COALESCE(a.published_at, a.fetched_at) DESC,
                          a.id DESC
               ) AS feed_rank
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${whereClause}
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
    .get(...partitionParams, ...whereParams, articleId) as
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
            AND ((${buildAutoHiddenWhereClause('a')}) OR a.id = ?)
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

  const whereParts = [
    '((a.hidden = 0 AND a.thumbs_down = 0) OR a.id = ?)',
    'a.feed_id = ?',
  ];
  const whereParams: Array<string | number> = [articleId, feedId];
  if (options.unreadOnly) {
    whereParts.push('(a.read = 0 OR a.id = ?)');
    whereParams.push(articleId);
  }

  const orderBy =
    options.sort === 'newest'
      ? 'COALESCE(a.published_at, a.fetched_at) DESC, a.id DESC'
      : options.sort === 'oldest'
        ? 'COALESCE(a.published_at, a.fetched_at) ASC, a.id ASC'
        : `${rankingOrderExpression('a')} DESC, COALESCE(a.published_at, a.fetched_at) DESC, a.id DESC`;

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

function querySavedNeighbors(
  db: Database.Database,
  articleId: string,
): ArticleNeighbors {
  const row = db
    .prepare(
      `
      WITH candidates AS (
        SELECT a.id,
               CASE
                 WHEN a.saved = 1 THEN COALESCE(a.saved_at, a.updated_at, a.fetched_at)
                 ELSE COALESCE(
                   (
                     SELECT CAST(json_extract(ash.before_state, '$.savedAt') AS INTEGER)
                     FROM article_state_history ash
                     WHERE ash.article_id = a.id
                       AND json_valid(ash.before_state) = 1
                       AND json_extract(ash.before_state, '$.saved') = 1
                       AND ash.undone_at IS NULL
                     ORDER BY ash.created_at DESC, ash.rowid DESC
                     LIMIT 1
                   ),
                   (
                     SELECT ui.timestamp
                     FROM user_interactions ui
                     WHERE ui.article_id = a.id
                       AND ui.interaction_type = 'save'
                     ORDER BY ui.timestamp DESC, ui.rowid DESC
                     LIMIT 1
                   ),
                   a.saved_at,
                   a.fetched_at
                 )
               END AS effective_saved_at
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.saved = 1 OR a.id = ?
      ),
      ordered AS (
        SELECT id,
               LAG(id) OVER (
                 ORDER BY effective_saved_at DESC, id DESC
               ) AS previous_id,
               LEAD(id) OVER (
                 ORDER BY effective_saved_at DESC, id DESC
               ) AS next_id
        FROM candidates
      )
      SELECT previous_id, next_id FROM ordered WHERE id = ?
    `,
    )
    .get(articleId, articleId) as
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

  const baseWhereParts = [
    '(a.cleared_at IS NULL OR a.id = ?)',
    '((a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1) OR a.id = ?)',
  ];
  const baseParams: Array<string | number> = [articleId, articleId];

  if (feedId) {
    baseWhereParts.push('a.feed_id = ?');
    baseParams.push(feedId);
  }
  if (hasPositiveFts && normalizedSearch) {
    baseWhereParts.push('article_search MATCH ?');
    baseParams.push(normalizedSearch.ftsQuery);
  } else if (normalizedSearch?.standaloneNegation) {
    baseWhereParts.push(
      'NOT EXISTS (SELECT 1 FROM article_search WHERE article_search.rowid = a.rowid AND article_search MATCH ?)',
    );
    baseParams.push(normalizedSearch.standaloneNegation);
  }

  const filterWhereParts: string[] = [];
  const filterParams: Array<string | number> = [];

  if (effectiveReason === 'actionable') {
    filterWhereParts.push("(hide_reason != 'hide_on_open' OR id = ?)");
    filterParams.push(articleId);
  } else if (effectiveReason && effectiveReason !== 'all') {
    filterWhereParts.push('(hide_reason = ? OR id = ?)');
    filterParams.push(effectiveReason, articleId);
  } else if (!effectiveReason && options.kind === 'hidden') {
    filterWhereParts.push('(hidden = 1 OR id = ?)');
    filterParams.push(articleId);
  } else if (!effectiveReason && options.kind === 'rejected') {
    filterWhereParts.push('(rejected = 1 OR thumbs_down = 1 OR id = ?)');
    filterParams.push(articleId);
  }

  const filterWhere = filterWhereParts.length
    ? `WHERE ${filterWhereParts.join(' AND ')}`
    : '';

  const row = db
    .prepare(
      `
      WITH classified AS (
        SELECT a.id, a.hidden, a.rejected, a.thumbs_down,
               CASE
                 WHEN a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1
                   THEN COALESCE(a.hidden_at, a.rejected_at, a.fetched_at)
                 ELSE COALESCE(
                   (
                     SELECT COALESCE(
                       CAST(json_extract(ash.before_state, '$.hiddenAt') AS INTEGER),
                       CAST(json_extract(ash.before_state, '$.rejectedAt') AS INTEGER)
                     )
                     FROM article_state_history ash
                     WHERE ash.article_id = a.id
                       AND json_valid(ash.before_state) = 1
                       AND (
                         json_extract(ash.before_state, '$.hidden') = 1
                         OR json_extract(ash.before_state, '$.rejected') = 1
                         OR json_extract(ash.before_state, '$.thumbsDown') = 1
                       )
                       AND ash.undone_at IS NULL
                     ORDER BY ash.created_at DESC, ash.rowid DESC
                     LIMIT 1
                   ),
                   (
                     SELECT ui.timestamp
                     FROM user_interactions ui
                     WHERE ui.article_id = a.id
                       AND ui.interaction_type IN ('hide', 'thumbs_down')
                     ORDER BY ui.timestamp DESC, ui.rowid DESC
                     LIMIT 1
                   ),
                   a.fetched_at
                 )
               END AS state_changed_at,
               ${buildRecoveryHideReasonExpression('a')} AS hide_reason
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        ${searchJoin}
        WHERE ${baseWhereParts.join(' AND ')}
      ),
      filtered AS (
        SELECT id, state_changed_at
        FROM classified
        ${filterWhere}
      ),
      ordered AS (
        SELECT id,
               LAG(id) OVER (
                 ORDER BY state_changed_at DESC, id DESC
               ) AS previous_id,
               LEAD(id) OVER (
                 ORDER BY state_changed_at DESC, id DESC
               ) AS next_id
        FROM filtered
      )
      SELECT previous_id, next_id FROM ordered WHERE id = ?
    `,
    )
    .get(...baseParams, ...filterParams, articleId) as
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
        showAll: fromUrl.searchParams.get('all') === '1',
      }),
    };
  }

  return {
    returnPath: validFrom,
    neighbors: singleFeedNeighbors(db, article),
  };
}
