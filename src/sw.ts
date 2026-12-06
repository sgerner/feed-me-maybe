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
import { getMetaValue } from './lib/offline/db';
import { replayOfflineMutations } from './lib/offline/outbox';
import {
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
  CachedLayoutFeedSummary,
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
  } = {},
): Response | null {
  const routePath = url.pathname.replace(/\/__data\.json$/, '') || '/';
  const feedDetailMatch = /^\/feeds\/([^/]+)$/.exec(routePath);
  const isStreamRoute =
    routePath === '/' ||
    routePath === '/inbox' ||
    routePath === '/saved' ||
    routePath === '/history';
  const isSearchRoute = routePath === '/search';
  const isFeedsListRoute = routePath === '/feeds';
  if (
    !isStreamRoute &&
    !isSearchRoute &&
    !isFeedsListRoute &&
    !feedDetailMatch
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
          : isGlobalStreamRoute
            ? defaultArticleSort
            : 'ranked';
  const invalidated = url.searchParams.get('x-sveltekit-invalidated') || '';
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
  } else if (isSearchRoute) {
    pageNode = {
      type: 'data',
      data: [{ savedSearches: 1 }, []],
      uses: { dependencies: ['app:reader-counts'] },
    };
  } else if (isFeedsListRoute) {
    pageNode = {
      type: 'data',
      data: [{ feeds: 1, userId: 2 }, [], resolvedScope],
      uses: {},
    };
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
  }

  if (invalidated.length >= 2 && invalidated[1] === '0')
    pageNode = { type: 'skip' };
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
        const [
          layoutSummary,
          storedHideOnOpen,
          storedOpenMode,
          storedDefaultSort,
          storedDefaultFilter,
        ] = await Promise.all([
          getCachedLayoutFeedSummary(activeScope).catch(() => null),
          invalidated.startsWith('1')
            ? getMetaValue(`hide-on-open:${activeScope}`).catch(() => undefined)
            : Promise.resolve(undefined),
          invalidated.startsWith('1')
            ? getMetaValue(`article-open-mode:${activeScope}`).catch(
                () => undefined,
              )
            : Promise.resolve(undefined),
          getMetaValue(`default-article-sort:${activeScope}`).catch(
            () => undefined,
          ),
          getMetaValue(`default-feed-filter:${activeScope}`).catch(
            () => undefined,
          ),
        ]);
        const fallback = buildOfflineSvelteKitDataResponse(url, {
          scope: activeScope,
          layoutSummary,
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

  const result = await replayOfflineMutations(resolvedScope, {
    fetchImpl: fetch.bind(self),
  });
  if (result.synced > 0 || result.conflicts > 0) {
    await refreshOfflineArticleBodies(resolvedScope, fetch.bind(self)).catch(
      () => false,
    );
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
