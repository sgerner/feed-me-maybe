import {
  clearSessionExpired,
  markSessionExpired,
} from '#lib/client/session-auth.ts';

export type PaginatableArticle = {
  id: string;
};

export type BuildArticlesStreamUrlOptions = {
  origin: string;
  cursor: string;
  limit?: number;
  feedId?: string | null;
  searchParams?: Record<string, string>;
};

const OMITTED_CURSOR_QUERY_KEYS = new Set([
  'page',
  'offset',
  'limit',
  'excludeIds',
  'excludeId',
  'feedId',
  'cursor',
]);

function buildArticlesQueryUrl(
  options: Omit<BuildArticlesStreamUrlOptions, 'cursor'> & {
    page?: number;
    cursor?: string;
  },
): URL {
  const url = new URL('/api/articles', options.origin);
  if (options.page !== undefined) {
    url.searchParams.set('page', String(options.page));
  }
  if (options.limit !== undefined) {
    url.searchParams.set('limit', String(options.limit));
  }
  if (options.feedId) {
    url.searchParams.set('feedId', options.feedId);
  }
  if (options.searchParams) {
    for (const [key, value] of Object.entries(options.searchParams)) {
      if (OMITTED_CURSOR_QUERY_KEYS.has(key)) continue;
      url.searchParams.set(key, String(value));
    }
  }
  if (options.cursor !== undefined) {
    url.searchParams.set('cursor', options.cursor);
  }
  return url;
}

async function fetchArticlesBatch<T>(
  fetcher: typeof fetch,
  url: URL,
  signal?: AbortSignal,
): Promise<
  | { ok: true; articles: T[]; nextCursor: string | null }
  | { ok: false; status: number }
> {
  const response = await fetcher(
    url.toString(),
    signal ? { signal } : undefined,
  );
  if (!response.ok) {
    if (response.status === 401) {
      markSessionExpired();
    }
    return { ok: false, status: response.status };
  }
  clearSessionExpired();

  const payload = (await response.json()) as {
    articles?: unknown;
    nextCursor?: unknown;
  } | null;
  const articles = Array.isArray(payload?.articles)
    ? (payload.articles as T[])
    : [];
  const nextCursor =
    typeof payload?.nextCursor === 'string' && payload.nextCursor.trim()
      ? payload.nextCursor.trim()
      : null;

  return { ok: true, articles, nextCursor };
}

function collectUniqueArticles<T extends PaginatableArticle>(
  incoming: readonly T[],
  seen: Set<string>,
  target: T[] = [],
): T[] {
  for (const article of incoming) {
    if (seen.has(article.id)) continue;
    seen.add(article.id);
    target.push(article);
  }
  return target;
}

function resolveAdvancingCursor(
  rawNextCursor: string | null,
  requestCursor: string,
): string | null {
  return rawNextCursor && rawNextCursor !== requestCursor
    ? rawNextCursor
    : null;
}

function buildUnchangedPageResult<T extends PaginatableArticle>(
  articles: readonly T[],
  page: number,
): FetchNextArticlesPageResult<T> {
  return {
    ok: true,
    articles: [...articles],
    appendedArticles: [],
    page,
    nextCursor: null,
    hasMore: false,
    advanced: false,
  };
}

/**
 * Builds a `/api/articles` request URL advancing strictly from an opaque
 * snapshot keyset cursor without legacy offset or exclusion parameters.
 */
export function buildArticlesStreamUrl(
  options: BuildArticlesStreamUrlOptions,
): URL {
  return buildArticlesQueryUrl(options);
}

export type FetchNextArticlesPageOptions<T extends PaginatableArticle> = {
  articles: readonly T[];
  page: number;
  nextCursor: string | null;
  allowPageFallback?: boolean;
  origin: string;
  feedId?: string | null;
  searchParams?: Record<string, string>;
  limit?: number;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
};

export type FetchNextArticlesPageResult<T extends PaginatableArticle> =
  | {
      ok: true;
      articles: T[];
      appendedArticles: T[];
      page: number;
      nextCursor: string | null;
      hasMore: boolean;
      advanced: boolean;
    }
  | {
      ok: false;
      status: number;
    };

const MAX_OVERLAPPING_CURSOR_PAGES = 3;

export async function fetchNextArticlesPage<T extends PaginatableArticle>(
  options: FetchNextArticlesPageOptions<T>,
): Promise<FetchNextArticlesPageResult<T>> {
  const fetcher = options.fetcher ?? fetch;
  let requestCursor = options.nextCursor;
  if (!requestCursor) {
    if (!options.allowPageFallback) {
      return buildUnchangedPageResult(options.articles, options.page);
    }

    const fallbackUrl = buildArticlesQueryUrl({
      origin: options.origin,
      page: options.page + 1,
      limit: options.limit,
      feedId: options.feedId,
      searchParams: options.searchParams,
    });
    const batch = await fetchArticlesBatch<T>(
      fetcher,
      fallbackUrl,
      options.signal,
    );
    if (!batch.ok) {
      return batch;
    }

    if (batch.articles.length === 0) {
      return buildUnchangedPageResult(options.articles, options.page);
    }

    const seen = new Set(options.articles.map((article) => article.id));
    const appendedArticles = collectUniqueArticles(batch.articles, seen);
    const pageSize = options.limit ?? 25;
    const hasMore =
      batch.nextCursor !== null ? true : batch.articles.length >= pageSize;

    return {
      ok: true,
      articles: [...options.articles, ...appendedArticles],
      appendedArticles,
      page: options.page + 1,
      nextCursor: batch.nextCursor,
      hasMore,
      advanced: true,
    };
  }

  const seen = new Set(options.articles.map((article) => article.id));
  const appendedArticles: T[] = [];
  let nextCursor: string | null = null;

  for (let hop = 0; hop <= MAX_OVERLAPPING_CURSOR_PAGES; hop += 1) {
    const url = buildArticlesStreamUrl({
      origin: options.origin,
      cursor: requestCursor,
      limit: options.limit,
      feedId: options.feedId,
      searchParams: options.searchParams,
    });
    const batch = await fetchArticlesBatch<T>(fetcher, url, options.signal);
    if (!batch.ok) {
      return batch;
    }

    if (batch.articles.length === 0) {
      nextCursor = null;
      break;
    }

    collectUniqueArticles(batch.articles, seen, appendedArticles);
    nextCursor = resolveAdvancingCursor(batch.nextCursor, requestCursor);

    if (appendedArticles.length > 0 || !nextCursor) {
      break;
    }
    requestCursor = nextCursor;
  }

  if (appendedArticles.length === 0 && !nextCursor) {
    return buildUnchangedPageResult(options.articles, options.page);
  }

  return {
    ok: true,
    articles: [...options.articles, ...appendedArticles],
    appendedArticles,
    page: options.page + (appendedArticles.length > 0 ? 1 : 0),
    nextCursor,
    hasMore: Boolean(nextCursor),
    advanced: appendedArticles.length > 0,
  };
}

export type RestoreArticlesThroughPageOptions<T extends PaginatableArticle> = {
  articles: readonly T[];
  page: number;
  targetPage: number;
  hasMore: boolean;
  nextCursor: string | null;
  origin: string;
  feedId?: string | null;
  searchParams?: Record<string, string>;
  pageSize?: number;
  fetcher?: typeof fetch;
  createSignal?: () => AbortSignal | undefined;
};

export type RestoreArticlesThroughPageResult<T extends PaginatableArticle> = {
  articles: T[];
  page: number;
  nextCursor: string | null;
  hasMore: boolean;
  error: boolean;
  status?: number;
};

/**
 * Restores multi-page article lists using opaque `nextCursor` tokens so scroll
 * restoration preserves full-corpus diversity ranks and avoids duplicate cards.
 */
export async function restoreArticlesThroughPage<T extends PaginatableArticle>(
  options: RestoreArticlesThroughPageOptions<T>,
): Promise<RestoreArticlesThroughPageResult<T>> {
  const fetcher = options.fetcher ?? fetch;
  const pageSize = Math.max(1, Math.floor(options.pageSize ?? 25));
  let currentArticles = [...options.articles];
  let currentPage = options.page;
  let currentHasMore = options.hasMore;
  let currentCursor = options.nextCursor;
  const seen = new Set(currentArticles.map((article) => article.id));

  while (
    currentPage < options.targetPage &&
    currentHasMore &&
    Boolean(currentCursor)
  ) {
    const requestCursor = currentCursor as string;
    const pagesNeeded = options.targetPage - currentPage;
    const fetchLimit = Math.min(200, pagesNeeded * pageSize);
    const url = buildArticlesStreamUrl({
      origin: options.origin,
      cursor: requestCursor,
      limit: fetchLimit,
      feedId: options.feedId,
      searchParams: options.searchParams,
    });

    try {
      const batch = await fetchArticlesBatch<T>(
        fetcher,
        url,
        options.createSignal?.(),
      );
      if (!batch.ok) {
        return {
          articles: currentArticles,
          page: currentPage,
          nextCursor: currentCursor,
          hasMore: currentHasMore,
          error: true,
          status: batch.status,
        };
      }

      if (batch.articles.length === 0) {
        currentCursor = null;
        currentHasMore = false;
        break;
      }

      const appended = collectUniqueArticles(batch.articles, seen);
      if (appended.length > 0) {
        currentArticles = [...currentArticles, ...appended];
      }

      currentPage = Math.min(
        options.targetPage,
        currentPage + Math.max(1, Math.ceil(batch.articles.length / pageSize)),
      );
      currentCursor = resolveAdvancingCursor(batch.nextCursor, requestCursor);
      currentHasMore = Boolean(currentCursor);

      if (!currentCursor) {
        break;
      }
    } catch {
      return {
        articles: currentArticles,
        page: currentPage,
        nextCursor: currentCursor,
        hasMore: currentHasMore,
        error: true,
      };
    }
  }

  return {
    articles: currentArticles,
    page: currentPage,
    nextCursor: currentCursor,
    hasMore: currentHasMore,
    error: false,
  };
}
