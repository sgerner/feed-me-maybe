export type LiveArticleCandidate = {
  id: string;
  fetched_at?: number | null;
};

export type LiveArticleSort = 'ranked' | 'newest' | 'oldest';

export type LiveEventStreamState =
  'unmanaged' | 'connecting' | 'open' | 'closed';

export const LIVE_SSE_RECONNECTED_EVENT = 'feed-me-maybe:sse-reconnected';
export const LIVE_SSE_RECONNECT_SETTLED_EVENT =
  'feed-me-maybe:sse-reconnect-settled';

let currentLiveEventStreamState: LiveEventStreamState = 'unmanaged';

export function getLiveEventStreamState(): LiveEventStreamState {
  return currentLiveEventStreamState;
}

export function setLiveEventStreamState(state: LiveEventStreamState): void {
  currentLiveEventStreamState = state;
}

const OMITTED_DELTA_QUERY_KEYS = new Set([
  'page',
  'offset',
  'limit',
  'excludeIds',
  'excludeId',
  'feedId',
  'cursor',
  'snapshotAt',
  'snapshotRevision',
  'since',
]);

/**
 * Builds a `/api/articles` incremental delta catch-up URL above a `since`
 * timestamp watermark while omitting snapshot-ceiling and pagination tokens.
 */
export function buildLiveDeltaArticlesUrl(options: {
  origin: string;
  since: number;
  limit?: number;
  feedId?: string | null;
  unreadOnly?: boolean;
  searchParams?: Record<string, string>;
}): URL {
  const url = new URL('/api/articles', options.origin);
  if (options.limit !== undefined) {
    url.searchParams.set('limit', String(options.limit));
  }
  if (options.feedId) {
    url.searchParams.set('feedId', options.feedId);
  }
  if (options.searchParams) {
    for (const [key, value] of Object.entries(options.searchParams)) {
      if (OMITTED_DELTA_QUERY_KEYS.has(key)) continue;
      url.searchParams.set(key, String(value));
    }
  }
  if (options.unreadOnly && !url.searchParams.has('unread')) {
    url.searchParams.set('unread', '1');
  }
  url.searchParams.set('since', String(Math.max(0, Math.floor(options.since))));
  return url;
}

function getMaxFetchedAt(
  articles: readonly LiveArticleCandidate[],
): number | null {
  let max: number | null = null;
  for (const article of articles) {
    if (
      typeof article.fetched_at === 'number' &&
      Number.isFinite(article.fetched_at) &&
      article.fetched_at >= 0
    ) {
      const floored = Math.floor(article.fetched_at);
      if (max === null || floored > max) {
        max = floored;
      }
    }
  }
  return max;
}

export function resolveInitialLiveWatermark(options: {
  snapshotAt?: number | null;
  articles: readonly LiveArticleCandidate[];
  fallbackNow?: number | null;
}): number | null {
  const maxArticleTs = getMaxFetchedAt(options.articles);
  const validSnapshotAt =
    typeof options.snapshotAt === 'number' &&
    Number.isFinite(options.snapshotAt) &&
    options.snapshotAt > 0
      ? Math.floor(options.snapshotAt)
      : null;

  if (validSnapshotAt !== null && maxArticleTs !== null) {
    return Math.max(validSnapshotAt, maxArticleTs);
  }
  if (validSnapshotAt !== null) {
    return validSnapshotAt;
  }
  if (maxArticleTs !== null) {
    return maxArticleTs;
  }
  if (
    typeof options.fallbackNow === 'number' &&
    Number.isFinite(options.fallbackNow) &&
    options.fallbackNow > 0
  ) {
    return Math.floor(options.fallbackNow);
  }
  return null;
}

export function advanceLiveWatermark(
  currentWatermark: number | null,
  articles: readonly LiveArticleCandidate[],
): number | null {
  const maxArticleTs = getMaxFetchedAt(articles);
  if (maxArticleTs === null) {
    return currentWatermark;
  }
  if (currentWatermark === null) {
    return maxArticleTs;
  }
  return Math.max(currentWatermark, maxArticleTs);
}

/**
 * Extracts valid live-update article IDs from an incoming event payload while
 * ignoring broadcasts scoped to a different feed when viewing a single feed.
 */
export function extractLiveArticleIds(
  detail: { ids?: unknown; feedId?: unknown } | null | undefined,
  targetFeedId?: string | null,
): string[] {
  if (!Array.isArray(detail?.ids)) return [];
  if (
    targetFeedId &&
    typeof detail.feedId === 'string' &&
    detail.feedId.length > 0 &&
    detail.feedId !== targetFeedId
  ) {
    return [];
  }

  const validIds: string[] = [];
  for (const id of detail.ids) {
    if (typeof id === 'string' && id.length > 0 && id.length <= 128) {
      validIds.push(id);
    }
  }
  return validIds;
}

/**
 * Merges newly fetched live articles onto the current stream without
 * duplicating existing items, prepending for ranked/newest streams while
 * appending at the tail for ascending oldest-first streams, tracking
 * post-snapshot IDs, and keeping keyboard focus anchored when articles are
 * inserted above the active card.
 */
export function mergeLiveArticles<T extends LiveArticleCandidate>(options: {
  existingArticles: T[];
  incomingArticles: T[];
  snapshotAt?: number;
  focusedIndex: number;
  preserveFocusedArticle?: boolean;
  sort?: LiveArticleSort;
}): {
  articles: T[];
  newArticles: T[];
  addedAfterSnapshot: string[];
  focusedIndex: number;
  prepended: boolean;
} {
  const {
    existingArticles,
    incomingArticles,
    snapshotAt,
    focusedIndex,
    preserveFocusedArticle = false,
    sort = 'ranked',
  } = options;

  const seenIds = new Set(existingArticles.map((article) => article.id));
  const newArticles: T[] = [];
  for (const article of incomingArticles) {
    if (seenIds.has(article.id)) continue;
    seenIds.add(article.id);
    newArticles.push(article);
  }

  if (newArticles.length === 0) {
    return {
      articles: existingArticles,
      newArticles: [],
      addedAfterSnapshot: [],
      focusedIndex,
      prepended: false,
    };
  }

  const addedAfterSnapshot: string[] = [];
  if (typeof snapshotAt === 'number' && Number.isFinite(snapshotAt)) {
    for (const article of newArticles) {
      if (
        typeof article.fetched_at === 'number' &&
        article.fetched_at > snapshotAt
      ) {
        addedAfterSnapshot.push(article.id);
      }
    }
  }

  const appendToTail = sort === 'oldest';
  const nextFocusedIndex =
    !appendToTail && existingArticles.length > 0 && preserveFocusedArticle
      ? focusedIndex + newArticles.length
      : focusedIndex;

  return {
    articles: appendToTail
      ? [...existingArticles, ...newArticles]
      : [...newArticles, ...existingArticles],
    newArticles,
    addedAfterSnapshot,
    focusedIndex: nextFocusedIndex,
    prepended: !appendToTail,
  };
}
