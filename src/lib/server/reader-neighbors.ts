import type Database from 'better-sqlite3';
import { validateStreamOrigin } from '#lib/reader-queue.ts';
import { getCachedDigestNeighbors } from '#lib/server/digest.ts';
import {
  buildAutoHiddenFeedQuery,
  buildFeedOrderByClause,
  HIDDEN_FEED_CONTENT_LIMIT,
} from '#lib/server/feed/articles.ts';
import {
  queryWindowNeighbors,
  type ArticleNeighbors,
} from '#lib/server/neighbor-window.ts';
import {
  buildFeedDiversityCte,
  buildGlobalStreamFilter,
  chronologicalOrderByClause,
  diversifiedOrderByClause,
  parseArticleSort,
  type ArticleSort,
} from '#lib/server/ranking.ts';
import { findSearchNeighbors } from '#lib/server/search.ts';

export type { ArticleNeighbors };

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
  const { whereClause, params: whereParams } = buildGlobalStreamFilter({
    category: options.category,
    unreadOnly: options.unreadOnly,
    includeArticleId: articleId,
  });

  if (options.sort === 'newest' || options.sort === 'oldest') {
    return queryWindowNeighbors(db, {
      fromClause: 'articles a JOIN feeds f ON f.id = a.feed_id',
      whereClause,
      idColumn: 'a.id',
      orderBy: chronologicalOrderByClause(options.sort, 'a'),
      params: whereParams,
      articleId,
    });
  }

  const partitionBy = options.unreadOnly
    ? 'a.feed_id, CASE WHEN a.id = ? THEN 0 ELSE a.read END'
    : 'a.feed_id, a.read';
  const partitionParams = options.unreadOnly ? [articleId] : [];

  return queryWindowNeighbors(db, {
    withCtes: [buildFeedDiversityCte(whereClause, { partitionBy })],
    fromClause: 'ranked_article_ids',
    orderBy: diversifiedOrderByClause(),
    params: [...partitionParams, ...whereParams],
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
      withCtes: [`limited AS (${buildAutoHiddenFeedQuery('a.id')})`],
      fromClause: 'limited',
      params: [feedId, HIDDEN_FEED_CONTENT_LIMIT],
      articleId,
    });
  }

  const whereParts = ['a.hidden = 0', 'a.feed_id = ?'];
  const whereParams: Array<string | number> = [feedId];
  if (options.unreadOnly) {
    whereParts.push('(a.read = 0 OR a.id = ?)');
    whereParams.push(articleId);
  }

  return queryWindowNeighbors(db, {
    fromClause: 'articles a JOIN feeds f ON f.id = a.feed_id',
    whereClause: whereParts.join(' AND '),
    idColumn: 'a.id',
    orderBy: buildFeedOrderByClause(options.sort, 'a'),
    params: whereParams,
    articleId,
  });
}

function querySavedNeighbors(
  db: Database.Database,
  articleId: string,
): ArticleNeighbors {
  return queryWindowNeighbors(db, {
    fromClause: 'articles a JOIN feeds f ON f.id = a.feed_id',
    whereClause: 'a.saved = 1',
    idColumn: 'a.id',
    orderBy: 'COALESCE(a.saved_at, a.updated_at, a.fetched_at) DESC, a.id DESC',
    articleId,
  });
}

function queryRecoveryNeighbors(
  db: Database.Database,
  articleId: string,
  options: { kind: string; feedId?: string | null },
): ArticleNeighbors {
  const kindClause =
    options.kind === 'hidden'
      ? 'a.hidden = 1'
      : options.kind === 'rejected'
        ? '(a.rejected = 1 OR a.thumbs_down = 1)'
        : '(a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)';
  const whereParts = ['a.cleared_at IS NULL', kindClause];
  const whereParams: Array<string | number> = [];
  if (options.feedId) {
    whereParts.push('a.feed_id = ?');
    whereParams.push(options.feedId);
  }

  return queryWindowNeighbors(db, {
    fromClause: 'articles a JOIN feeds f ON f.id = a.feed_id',
    whereClause: whereParts.join(' AND '),
    idColumn: 'a.id',
    orderBy:
      'COALESCE(a.hidden_at, a.rejected_at, a.fetched_at) DESC, a.id DESC',
    params: whereParams,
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
    const rawKind = (fromUrl.searchParams.get('kind') || 'all').toLowerCase();
    return {
      returnPath: validFrom,
      neighbors: queryRecoveryNeighbors(db, article.id, {
        kind: rawKind,
        feedId: fromUrl.searchParams.get('feedId'),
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
