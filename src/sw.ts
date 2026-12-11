/// <reference lib="webworker" />

import {
  clientsClaim,
  setCacheNameDetails,
} from '@vite-pwa/workbox-swkit/core';
import { CacheableResponsePlugin } from '@vite-pwa/workbox-swkit/cacheable-response';
import { ExpirationPlugin } from '@vite-pwa/workbox-swkit/expiration';
import {
  cleanupOutdatedCaches,
  getCacheKeyForURL,
  matchPrecache,
  precacheAndRoute,
} from '@vite-pwa/workbox-swkit/precaching';
import { registerRoute } from '@vite-pwa/workbox-swkit/routing';
import { CacheFirst } from '@vite-pwa/workbox-swkit/strategies';
import { normalizeCategory } from './lib/category';
import {
  parseHistoryDateRange,
  parseHistorySort,
  resolveHistoryDateBounds,
  sanitizeHistoryDateInput,
} from './lib/history-filters';
import { getMetaValue, getMetaValues } from './lib/offline/db';
import {
  getOfflineMutations,
  replayOfflineMutations,
} from './lib/offline/outbox';
import {
  getCachedArticleById,
  getCachedLayoutFeedSummary,
  pruneImmutableChunkCache,
  refreshOfflineArticleBodies,
  shouldSkipWaitingForUpgradedClients,
} from './lib/offline/store';
import {
  parseStoredArticleSort,
  parseStoredFeedFilter,
  parseStoredHideOnOpen,
} from './lib/offline/state';
import type {
  CachedArticle,
  CachedLayoutFeedSummary,
  OfflineArticle,
  OfflineArticleSort,
  OfflineFeedFilter,
} from './lib/offline/types';

declare let self: ServiceWorkerGlobalScope &
  typeof globalThis & {
    __FMM_BUILD_IMMUTABLE_URLS__?: readonly string[];
  };

const OFFLINE_SYNC_TAG = 'feed-me-maybe-outbox-v1';
const PRIVATE_CACHE_NAMES = ['feed-me-maybe-article-images-v1'];
const verifiedBuildClientIds = new Set<string>();
const pingedBuildClientIds = new Set<string>();

setCacheNameDetails({ prefix: 'feed-me-maybe' });
// Activate updates after existing tabs close so their lazy chunks stay cached.
clientsClaim();
precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

const ALLOWED_RETURN_STREAM_PATHS = new Set([
  '/',
  '/inbox',
  '/saved',
  '/history',
  '/search',
  '/digest',
  '/recovery',
  '/today',
  '/feeds',
]);

function validateOfflineReturnPath(rawFrom: string | null): string {
  if (!rawFrom) return '/';
  const trimmed = rawFrom.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/';
  try {
    const parsed = new URL(trimmed, 'http://feed-me-maybe.local');
    if (parsed.origin !== 'http://feed-me-maybe.local') return '/';
    const isAllowed =
      ALLOWED_RETURN_STREAM_PATHS.has(parsed.pathname) ||
      /^\/feeds\/[^/]+$/.test(parsed.pathname);
    if (!isAllowed) return '/';
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '/';
  }
}

function flattenDevalueData(root: Record<string, unknown>): unknown[] {
  const out: unknown[] = [];
  const primitiveIndex = new Map<string | number | boolean | null, number>();

  function encode(value: unknown): number {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' &&
        Number.isFinite(value) &&
        !Object.is(value, -0))
    ) {
      const existing = primitiveIndex.get(value);
      if (existing !== undefined) return existing;
      const index = out.length;
      out.push(value);
      primitiveIndex.set(value, index);
      return index;
    }
    if (Array.isArray(value)) {
      const index = out.length;
      const placeholder: number[] = [];
      out.push(placeholder);
      for (const item of value) {
        placeholder.push(encode(item === undefined ? null : item));
      }
      return index;
    }
    if (value && typeof value === 'object') {
      const index = out.length;
      const record: Record<string, number> = {};
      out.push(record);
      for (const [key, entry] of Object.entries(value)) {
        if (entry === undefined) continue;
        record[key] = encode(entry);
      }
      return index;
    }
    return encode(null);
  }

  encode(root);
  return out;
}

function buildOfflineArticlePayload(
  cached: OfflineArticle | CachedArticle,
): Record<string, unknown> {
  const explicitHide =
    cached.hide_reason === 'manual_hide' ||
    (Boolean(cached.hidden) &&
      cached.hide_reason !== 'hide_on_open' &&
      cached.hide_reason !== 'preference_model' &&
      !cached.hide_on_open &&
      !cached.rejected &&
      !cached.thumbs_down);
  return {
    id: cached.id,
    feed_id: cached.feed_id ?? null,
    url: cached.url,
    external_url: cached.external_url ?? null,
    comments_url: cached.comments_url ?? null,
    title: cached.title,
    author: cached.author ?? null,
    categories: cached.categories ?? null,
    summary: cached.summary ?? null,
    content: cached.content ?? null,
    body_origin: cached.body_origin ?? null,
    image_url: cached.image_url ?? null,
    published_at: cached.published_at ?? null,
    fetched_at: cached.fetched_at ?? null,
    feed_title: cached.feed_title ?? null,
    feed_url: cached.feed_url ?? null,
    feed_site_url: cached.feed_site_url ?? null,
    feed_category: cached.feed_category ?? null,
    feed_enabled: cached.feed_enabled ?? true,
    feed_open_mode: cached.feed_open_mode ?? 'app',
    read: Boolean(cached.read),
    read_at: cached.read_at ?? null,
    ai_summary: null,
    thumbs_up: Boolean(cached.thumbs_up),
    boosted: Boolean(cached.boosted),
    thumbs_down: Boolean(cached.thumbs_down),
    saved: Boolean(cached.saved),
    hidden: Boolean(cached.hidden),
    hide_reason: cached.hide_reason ?? null,
    explicitly_hidden: explicitHide,
    rejected: Boolean(cached.rejected || cached.thumbs_down),
    archive_url: null,
    reading_progress_ratio: cached.reading_progress_ratio ?? null,
    reading_checkpoint_heading_id: cached.reading_checkpoint_heading_id ?? null,
    reading_checkpoint_heading_text:
      cached.reading_checkpoint_heading_text ?? null,
    reading_checkpoint_updated_at: cached.reading_checkpoint_updated_at ?? null,
  };
}

function normalizeOfflineCheckpointHeading(
  value: unknown,
  maxLength: number,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function buildOfflineReadingCheckpoint(
  cached: OfflineArticle | CachedArticle,
): {
  ratio: number;
  headingId: string | null;
  headingText: string | null;
  updatedAt: number;
} | null {
  if (
    typeof cached.reading_progress_ratio !== 'number' ||
    !Number.isFinite(cached.reading_progress_ratio)
  ) {
    return null;
  }
  const ratio =
    Math.round(
      Math.min(1, Math.max(0, cached.reading_progress_ratio)) * 10000,
    ) / 10000;
  const updatedAt =
    typeof cached.reading_checkpoint_updated_at === 'number' &&
    Number.isFinite(cached.reading_checkpoint_updated_at) &&
    cached.reading_checkpoint_updated_at > 0
      ? Math.floor(cached.reading_checkpoint_updated_at)
      : 0;
  return {
    ratio,
    headingId: normalizeOfflineCheckpointHeading(
      cached.reading_checkpoint_heading_id,
      200,
    ),
    headingText: normalizeOfflineCheckpointHeading(
      cached.reading_checkpoint_heading_text,
      240,
    ),
    updatedAt,
  };
}

export function buildOfflineSvelteKitDataResponse(
  url: URL,
  options: {
    scope?: string;
    userId?: string;
    articleOpenMode?: string;
    hideOnOpen?: boolean;
    defaultArticleSort?: OfflineArticleSort;
    defaultFeedFilter?: OfflineFeedFilter;
    layoutSummary?: CachedLayoutFeedSummary | null;
    cachedArticle?: OfflineArticle | CachedArticle | null;
  } = {},
): Response | null {
  const routePath = url.pathname.replace(/\/__data\.json$/, '') || '/';
  const feedDetailMatch = /^\/feeds\/([^/]+)$/.exec(routePath);
  const articleDetailMatch = /^\/articles\/([^/]+)$/.exec(routePath);
  const isStreamRoute =
    routePath === '/' || routePath === '/inbox' || routePath === '/saved';
  const isHistoryRoute = routePath === '/history';
  const isSearchRoute = routePath === '/search';
  const isFeedsListRoute = routePath === '/feeds';
  const isDigestRoute = routePath === '/digest';
  const isRecoveryRoute = routePath === '/recovery';
  if (
    !isStreamRoute &&
    !isHistoryRoute &&
    !isSearchRoute &&
    !isFeedsListRoute &&
    !isDigestRoute &&
    !isRecoveryRoute &&
    !feedDetailMatch &&
    !articleDetailMatch
  ) {
    return null;
  }

  let decodedFeedId = '';
  if (feedDetailMatch) {
    try {
      decodedFeedId = decodeURIComponent(feedDetailMatch[1]);
    } catch {
      return null;
    }
    if (!decodedFeedId) return null;
  }

  let decodedArticleId = '';
  if (articleDetailMatch) {
    try {
      decodedArticleId = decodeURIComponent(articleDetailMatch[1]);
    } catch {
      return null;
    }
    if (!decodedArticleId) return null;
  }

  const layoutSummary = options.layoutSummary;
  const rawDefaultSort =
    options.defaultArticleSort ??
    layoutSummary?.globalSettings?.defaultArticleSort;
  const rawDefaultFilter =
    options.defaultFeedFilter ??
    layoutSummary?.globalSettings?.defaultFeedFilter;
  const defaultArticleSort =
    rawDefaultSort === 'newest' || rawDefaultSort === 'oldest'
      ? rawDefaultSort
      : 'ranked';
  const defaultFeedFilter = rawDefaultFilter === 'unread' ? 'unread' : 'all';
  const hasStreamDefaults =
    rawDefaultSort !== undefined || rawDefaultFilter !== undefined;
  const isGlobalStreamRoute =
    routePath === '/' || routePath === '/inbox' || Boolean(feedDetailMatch);

  const category = url.searchParams.get('category')?.trim() || '';
  const rawSort = url.searchParams.get('sort');
  const sort =
    rawSort === 'ranked'
      ? 'ranked'
      : rawSort === 'newest' || rawSort === 'latest'
        ? 'newest'
        : rawSort === 'oldest'
          ? 'oldest'
          : routePath === '/saved'
            ? 'newest'
            : isGlobalStreamRoute
              ? defaultArticleSort
              : 'ranked';
  const invalidated = url.searchParams.get('x-sveltekit-invalidated') || '';
  const skipPageNode = invalidated.length >= 2 && invalidated[1] === '0';
  if (
    articleDetailMatch &&
    !skipPageNode &&
    (!options.cachedArticle || options.cachedArticle.id !== decodedArticleId)
  ) {
    return null;
  }

  const resolvedScope = options.scope || options.userId || 'admin';
  const feedCategories = Array.isArray(layoutSummary?.feedCategories)
    ? layoutSummary.feedCategories.filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      )
    : [];
  const totalFeeds =
    typeof layoutSummary?.totalFeeds === 'number' &&
    Number.isFinite(layoutSummary.totalFeeds) &&
    layoutSummary.totalFeeds >= 0
      ? Math.floor(layoutSummary.totalFeeds)
      : 0;
  const pausedFeeds =
    typeof layoutSummary?.pausedFeeds === 'number' &&
    Number.isFinite(layoutSummary.pausedFeeds) &&
    layoutSummary.pausedFeeds >= 0
      ? Math.min(totalFeeds, Math.floor(layoutSummary.pausedFeeds))
      : 0;
  const articleOpenMode =
    layoutSummary?.globalSettings?.articleOpenMode ||
    options.articleOpenMode ||
    'app';
  const hideOnOpen =
    layoutSummary?.globalSettings?.hideOnOpen !== undefined
      ? Boolean(layoutSummary.globalSettings.hideOnOpen)
      : Boolean(options.hideOnOpen);
  const categoryStartIndex = hasStreamDefaults ? 13 : 11;
  const categoryIndices = feedCategories.map(
    (_, index) => categoryStartIndex + index,
  );
  const layoutNode = invalidated.startsWith('1')
    ? {
        type: 'data',
        data: hasStreamDefaults
          ? [
              {
                feeds: 1,
                totalFeeds: 2,
                pausedFeeds: 3,
                feedCategories: 4,
                pinnedSearches: 1,
                savedSearches: 1,
                sessionId: 5,
                userId: 6,
                globalSettings: 7,
                offlineFallback: 12,
              },
              [],
              totalFeeds,
              pausedFeeds,
              categoryIndices,
              'offline',
              resolvedScope,
              {
                articleOpenMode: 8,
                hideOnOpen: 9,
                defaultArticleSort: 10,
                defaultFeedFilter: 11,
              },
              articleOpenMode,
              hideOnOpen,
              defaultArticleSort,
              defaultFeedFilter,
              true,
              ...feedCategories,
            ]
          : [
              {
                feeds: 1,
                totalFeeds: 2,
                pausedFeeds: 3,
                feedCategories: 4,
                pinnedSearches: 1,
                savedSearches: 1,
                sessionId: 5,
                userId: 6,
                globalSettings: 7,
                offlineFallback: 10,
              },
              [],
              totalFeeds,
              pausedFeeds,
              categoryIndices,
              'offline',
              resolvedScope,
              { articleOpenMode: 8, hideOnOpen: 9 },
              articleOpenMode,
              hideOnOpen,
              true,
              ...feedCategories,
            ],
        uses: { dependencies: ['app:reader-counts'] },
      }
    : null;

  let pageNode: Record<string, unknown> | null = null;
  if (isStreamRoute) {
    pageNode = {
      type: 'data',
      data: [
        {
          category: 1,
          sort: 2,
          articles: 3,
          page: 4,
          totalPages: 4,
          totalArticles: 5,
          initialHasMore: 6,
          snapshotAt: 5,
          offlineFallback: 7,
        },
        category,
        sort,
        [],
        1,
        0,
        false,
        true,
      ],
      uses: { url: 1 },
    };
  } else if (isHistoryRoute) {
    const historyFeedId = url.searchParams.get('feedId')?.trim() || '';
    const historyCategory = normalizeCategory(url.searchParams.get('category'));
    const historyRange = parseHistoryDateRange(url.searchParams.get('range'));
    const historyFrom =
      historyRange === 'custom'
        ? sanitizeHistoryDateInput(url.searchParams.get('from'))
        : '';
    const historyTo =
      historyRange === 'custom'
        ? sanitizeHistoryDateInput(url.searchParams.get('to'))
        : '';
    const historySort = parseHistorySort(url.searchParams.get('sort'));
    const { readAfter, readBefore, invalidCustomRange, incompleteCustomRange } =
      resolveHistoryDateBounds({
        range: historyRange,
        from: historyFrom,
        to: historyTo,
      });
    pageNode = {
      type: 'data',
      data: flattenDevalueData({
        articles: [],
        page: 1,
        totalPages: 1,
        totalArticles: 0,
        initialHasMore: false,
        nextCursor: null,
        snapshotAt: 0,
        feedId: historyFeedId,
        category: historyCategory,
        range: historyRange,
        from: historyFrom,
        to: historyTo,
        sort: historySort,
        readAfter,
        readBefore,
        invalidCustomRange,
        incompleteCustomRange,
        offlineFallback: true,
      }),
      uses: { url: 1 },
    };
  } else if (isSearchRoute) {
    pageNode = {
      type: 'data',
      data: [{ savedSearches: 1, offlineFallback: 2 }, [], true],
      uses: { dependencies: ['app:reader-counts'] },
    };
  } else if (isFeedsListRoute) {
    pageNode = {
      type: 'data',
      data: [
        { feeds: 1, userId: 2, offlineFallback: 3 },
        [],
        resolvedScope,
        true,
      ],
      uses: {},
    };
  } else if (isDigestRoute) {
    const rawDays = (
      url.searchParams.get('days') ??
      url.searchParams.get('windowDays') ??
      '7'
    ).trim();
    const parsedDays = /^\d+$/.test(rawDays) ? Number(rawDays) : NaN;
    const windowDays =
      Number.isInteger(parsedDays) && parsedDays >= 1 && parsedDays <= 30
        ? parsedDays
        : 7;
    const digestCategory = category || null;
    const rawFeed = (
      url.searchParams.get('feedId') ??
      url.searchParams.get('feed') ??
      ''
    ).trim();
    const digestFeedId = !digestCategory && rawFeed ? rawFeed : null;
    pageNode = {
      type: 'data',
      data: flattenDevalueData({
        windowDays,
        category: digestCategory,
        feedId: digestFeedId,
        offlineFallback: true,
      }),
      uses: { url: 1 },
    };
  } else if (isRecoveryRoute) {
    pageNode = null;
  } else if (feedDetailMatch) {
    const showHiddenContent = url.searchParams.get('showHidden') === '1';
    const rawUnread = url.searchParams.get('unread');
    const unreadOnly =
      rawUnread === '1' || rawUnread === 'true'
        ? true
        : rawUnread === '0' || rawUnread === 'false'
          ? false
          : defaultFeedFilter === 'unread';
    pageNode = {
      type: 'data',
      data: [
        {
          feed: 1,
          articles: 5,
          page: 6,
          totalPages: 6,
          hiddenContentLimit: 7,
          showHiddenContent: 8,
          unreadOnly: 9,
          sort: 10,
          snapshotAt: 3,
          feedId: 2,
          proxyAvailable: 11,
          offlineFallback: 4,
        },
        { id: 2, error_count: 3, enabled: 4, saved_count: 3 },
        decodedFeedId,
        0,
        true,
        [],
        1,
        null,
        showHiddenContent,
        unreadOnly,
        sort,
        false,
      ],
      uses: { params: ['id'], url: 1 },
    };
  } else if (articleDetailMatch && options.cachedArticle) {
    const readingCheckpoint = buildOfflineReadingCheckpoint(
      options.cachedArticle,
    );
    pageNode = {
      type: 'data',
      data: flattenDevalueData({
        article: buildOfflineArticlePayload(options.cachedArticle),
        effectiveMode: 'app',
        neighbors: { previous: null, next: null },
        returnPath: validateOfflineReturnPath(url.searchParams.get('from')),
        archiveFailed: url.searchParams.get('mode') === 'archive',
        markedReadOnOpen: false,
        crawlStatus: 'idle',
        offlineFallback: true,
        ...(readingCheckpoint ? { readingCheckpoint } : {}),
      }),
      uses: { params: ['id'], url: 1 },
    };
  }

  if (skipPageNode) pageNode = { type: 'skip' };
  return new Response(
    JSON.stringify({
      type: 'data',
      nodes: [layoutNode, pageNode],
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'private, no-store, max-age=0',
      },
    },
  );
}

// Keep authenticated SSR navigations network-only. If the request fails at
// the network layer, show the static shell that reads the signed-in user's
// bounded article snapshot from IndexedDB. HTTP responses such as 401 remain
// untouched and no navigation response is written to Cache Storage.
registerRoute(
  ({ request, url }) =>
    request.mode === 'navigate' && url.origin === self.location.origin,
  async ({ request }) => {
    try {
      return await fetch(request);
    } catch {
      // SvelteKit's PWA manifest normalizes static HTML assets to extensionless
      // URLs, so offline.html is precached under /offline.
      return (await matchPrecache('/offline')) ?? Response.error();
    }
  },
  'GET',
);

// Keep client-side SvelteKit route transitions inside the live PWA shell when
// offline by returning an empty uncached devalue envelope on network error,
// allowing the target route component to hydrate its reading shelf from IndexedDB.
registerRoute(
  ({ url }) =>
    url.origin === self.location.origin &&
    url.pathname.endsWith('/__data.json'),
  async ({ request, url }) => {
    try {
      return await fetch(request);
    } catch {
      const activeScope = await getMetaValue('active-scope').catch(
        () => undefined,
      );
      if (typeof activeScope === 'string' && activeScope) {
        const invalidated =
          url.searchParams.get('x-sveltekit-invalidated') || '';
        const skipPageNode = invalidated.length >= 2 && invalidated[1] === '0';
        const routePath = url.pathname.replace(/\/__data\.json$/, '') || '/';
        const articleMatch = /^\/articles\/([^/]+)$/.exec(routePath);
        let targetArticleId = '';
        if (articleMatch && !skipPageNode) {
          try {
            targetArticleId = decodeURIComponent(articleMatch[1]);
          } catch {
            targetArticleId = '';
          }
        }
        const includeLayoutMeta = invalidated.startsWith('1');
        const hideOnOpenKey = `hide-on-open:${activeScope}`;
        const openModeKey = `article-open-mode:${activeScope}`;
        const defaultSortKey = `default-article-sort:${activeScope}`;
        const defaultFilterKey = `default-feed-filter:${activeScope}`;
        const metaKeys = includeLayoutMeta
          ? [hideOnOpenKey, openModeKey, defaultSortKey, defaultFilterKey]
          : [defaultSortKey, defaultFilterKey];
        const [layoutSummary, metaValues, cachedArticle] = await Promise.all([
          includeLayoutMeta
            ? getCachedLayoutFeedSummary(activeScope).catch(() => null)
            : Promise.resolve(null),
          getMetaValues(metaKeys).catch(
            () => new Map<string, string | number | undefined>(),
          ),
          targetArticleId
            ? getCachedArticleById(activeScope, targetArticleId).catch(
                () => null,
              )
            : Promise.resolve(null),
        ]);
        const storedHideOnOpen = includeLayoutMeta
          ? metaValues.get(hideOnOpenKey)
          : undefined;
        const storedOpenMode = includeLayoutMeta
          ? metaValues.get(openModeKey)
          : undefined;
        const storedDefaultSort = metaValues.get(defaultSortKey);
        const storedDefaultFilter = metaValues.get(defaultFilterKey);
        const fallback = buildOfflineSvelteKitDataResponse(url, {
          scope: activeScope,
          layoutSummary,
          cachedArticle,
          articleOpenMode:
            typeof storedOpenMode === 'string' && storedOpenMode
              ? storedOpenMode
              : undefined,
          hideOnOpen:
            storedHideOnOpen !== undefined
              ? parseStoredHideOnOpen(
                  storedHideOnOpen as string | number | boolean | null,
                )
              : undefined,
          defaultArticleSort:
            storedDefaultSort !== undefined
              ? parseStoredArticleSort(
                  storedDefaultSort as string | number | boolean | null,
                )
              : (layoutSummary?.globalSettings?.defaultArticleSort ?? 'ranked'),
          defaultFeedFilter:
            storedDefaultFilter !== undefined
              ? parseStoredFeedFilter(
                  storedDefaultFilter as string | number | boolean | null,
                )
              : (layoutSummary?.globalSettings?.defaultFeedFilter ?? 'all'),
        });
        if (fallback) return fallback;
      }
      return Response.error();
    }
  },
  'GET',
);

// Cache visited lazy-loaded client chunks outside the core offline precache
// shell so previously opened routes continue resolving inside the live shell.
registerRoute(
  ({ url }) =>
    url.origin === self.location.origin &&
    url.pathname.startsWith('/_app/immutable/') &&
    !getCacheKeyForURL(url.href),
  new CacheFirst({
    cacheName: 'feed-me-maybe-immutable-chunks-v1',
    plugins: [
      new CacheableResponsePlugin({ statuses: [200] }),
      new ExpirationPlugin({
        maxEntries: 64,
        maxAgeSeconds: 30 * 24 * 60 * 60,
        purgeOnQuotaError: true,
      }),
    ],
  }),
  'GET',
);

// Keep the existing bounded external-image cache. Article JSON/content is
// stored in the authenticated client's IndexedDB library instead of a Cache
// Storage response, so SSR/auth responses never become shared cache entries.
registerRoute(
  ({ request, url }) =>
    request.destination === 'image' && url.origin !== self.location.origin,
  new CacheFirst({
    cacheName: 'feed-me-maybe-article-images-v1',
    plugins: [
      new CacheableResponsePlugin({ statuses: [0, 200] }),
      new ExpirationPlugin({
        maxEntries: 80,
        maxAgeSeconds: 30 * 24 * 60 * 60,
        purgeOnQuotaError: true,
      }),
    ],
  }),
  'GET',
);

function isSyncEvent(event: ExtendableEvent): event is ExtendableEvent & {
  tag: string;
} {
  return (
    'tag' in event &&
    (event as ExtendableEvent & { tag?: string }).tag === OFFLINE_SYNC_TAG
  );
}

async function notifyClients(message: Record<string, unknown>): Promise<void> {
  const clients = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  });
  for (const client of clients) client.postMessage(message);
}

async function clearPrivateCaches(): Promise<void> {
  let targets: readonly string[];
  try {
    const cacheNames = await caches.keys();
    targets = cacheNames.filter((name) => PRIVATE_CACHE_NAMES.includes(name));
  } catch {
    targets = PRIVATE_CACHE_NAMES;
  }
  await Promise.allSettled(targets.map((name) => caches.delete(name)));
}

async function replayForClients(scope?: string): Promise<void> {
  if (self.navigator.onLine === false) {
    return;
  }
  const resolvedScope = scope ?? (await getMetaValue('active-scope'));
  if (typeof resolvedScope !== 'string' || !resolvedScope) {
    await notifyClients({ type: 'FEED_ME_MAYBE_REPLAY_OUTBOX' });
    return;
  }

  let result = await replayOfflineMutations(resolvedScope, {
    fetchImpl: fetch.bind(self),
  });
  if (
    result.synced > 0 ||
    result.conflicts > 0 ||
    (result.rollbackDetected && !result.needsSignIn)
  ) {
    const refreshed = await refreshOfflineArticleBodies(
      resolvedScope,
      fetch.bind(self),
    ).catch(() => false);
    if (refreshed && result.rollbackDetected && !result.needsSignIn) {
      const pendingAfterRefresh = await getOfflineMutations(
        resolvedScope,
      ).catch(() => []);
      const stillMissing404Ids = pendingAfterRefresh
        .filter((mutation) => mutation.blockedStatus === 404)
        .map((mutation) => mutation.id);
      const hasReadyMutations = pendingAfterRefresh.some(
        (mutation) =>
          mutation.state === 'pending' &&
          mutation.attempts === 0 &&
          mutation.blockedStatus !== 404,
      );
      if (hasReadyMutations) {
        const followUp = await replayOfflineMutations(resolvedScope, {
          fetchImpl: fetch.bind(self),
          skipMutationIds: stillMissing404Ids,
        });
        result = {
          ...followUp,
          rollbackDetected: true,
          synced: result.synced + followUp.synced,
        };
      }
    }
  }
  await notifyClients({
    type: 'FEED_ME_MAYBE_OUTBOX_RESULT',
    scope: resolvedScope,
    result,
  });
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    pruneImmutableChunkCache({
      isPrecachedUrl: (url) => Boolean(getCacheKeyForURL(url)),
      currentBuildUrls: self.__FMM_BUILD_IMMUTABLE_URLS__ ?? null,
    }),
  );
});

self.addEventListener('message', (event) => {
  const message = event.data as {
    type?: string;
    scope?: string;
    assetPaths?: unknown;
  } | null;
  if (!message?.type) return;

  if (message.type === 'FEED_ME_MAYBE_CLEAR_PRIVATE_DATA') {
    const replyPort = event.ports?.[0];
    event.waitUntil(
      clearPrivateCaches().finally(() => {
        replyPort?.postMessage({ ok: true });
      }),
    );
    return;
  }

  if (message.type === 'FEED_ME_MAYBE_ACTIVATE_IF_CLIENTS_MATCH') {
    const sourceClientId =
      event.source && 'id' in event.source ? event.source.id : null;
    event.waitUntil(
      self.clients
        .matchAll({ type: 'window', includeUncontrolled: true })
        .then(async (clients) => {
          if (
            shouldSkipWaitingForUpgradedClients({
              sourceClientId,
              reportedAssetPaths: message.assetPaths,
              currentBuildUrls: self.__FMM_BUILD_IMMUTABLE_URLS__ ?? null,
              verifiedClientIds: verifiedBuildClientIds,
              openWindowClientIds: clients.map((client) => client.id),
            })
          ) {
            await self.skipWaiting();
            return;
          }
          if (sourceClientId && verifiedBuildClientIds.has(sourceClientId)) {
            for (const client of clients) {
              if (
                !verifiedBuildClientIds.has(client.id) &&
                !pingedBuildClientIds.has(client.id)
              ) {
                pingedBuildClientIds.add(client.id);
                client.postMessage({
                  type: 'FEED_ME_MAYBE_REPORT_BUILD_ASSETS',
                });
              }
            }
          }
        }),
    );
    return;
  }

  if (message.type === 'FEED_ME_MAYBE_REPLAY_OUTBOX') {
    event.waitUntil(replayForClients(message.scope));
  }
});

self.addEventListener('sync', ((event: ExtendableEvent & { tag: string }) => {
  if (isSyncEvent(event)) event.waitUntil(replayForClients());
}) as EventListener);
