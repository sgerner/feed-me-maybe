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
  buildOfflineDataEnvelope,
  isOfflineCapableRoutePath,
  type OfflineDataEnvelopeOptions,
} from './lib/offline/data-envelope';
import {
  parseStoredArticleSort,
  parseStoredFeedFilter,
  parseStoredHideOnOpen,
  parseStoredKeywordSpotlightsSetting,
} from './lib/offline/state';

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
  options: OfflineDataEnvelopeOptions = {},
): Response | null {
  const envelope = buildOfflineDataEnvelope(url, options);
  if (!envelope) return null;
  return new Response(JSON.stringify(envelope), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'private, no-store, max-age=0',
    },
  });
}

const NAVIGATE_NETWORK_TIMEOUT_MS = 5_000;

// Keep authenticated SSR navigations network-only. If the request fails at
// the network layer, stalls beyond 5 seconds, or returns 5xx on an
// offline-capable reading route, show the static shell that reads the
// signed-in user's bounded article snapshot from IndexedDB. HTTP responses
// such as 401 and 5xx on online-only routes remain untouched and no navigation
// response is written to Cache Storage.
registerRoute(
  ({ request, url }) =>
    request.mode === 'navigate' && url.origin === self.location.origin,
  async ({ request, url }) => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const fetchPromise = fetch(request);
      // Avoid unhandled rejections if fetch rejects after the timeout wins.
      void fetchPromise.catch(() => {});
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error('Navigation network timeout'));
        }, NAVIGATE_NETWORK_TIMEOUT_MS);
      });
      const response = await Promise.race([fetchPromise, timeoutPromise]);
      if (
        response.status >= 500 &&
        response.status <= 599 &&
        isOfflineCapableRoutePath(url.pathname)
      ) {
        return (await matchPrecache('/offline')) ?? response;
      }
      return response;
    } catch {
      // SvelteKit's PWA manifest normalizes static HTML assets to extensionless
      // URLs, so offline.html is precached under /offline.
      return (await matchPrecache('/offline')) ?? Response.error();
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  },
  'GET',
);

// Keep client-side SvelteKit route transitions inside the live PWA shell when
// offline or on 5xx server failures by returning an empty uncached devalue
// envelope, allowing the target route component to hydrate its reading shelf
// from IndexedDB.
const DATA_JSON_NETWORK_TIMEOUT_MS = 10_000;

async function buildOfflineDataFallbackResponse(
  url: URL,
): Promise<Response | null> {
  if (!isOfflineCapableRoutePath(url.pathname)) return null;
  const activeScope = await getMetaValue('active-scope').catch(() => undefined);
  if (typeof activeScope !== 'string' || !activeScope) return null;

  const invalidated = url.searchParams.get('x-sveltekit-invalidated') || '';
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
  const isFeedDetailRoute = /^\/feeds\/([^/]+)$/.test(routePath);
  const hideOnOpenKey = `hide-on-open:${activeScope}`;
  const openModeKey = `article-open-mode:${activeScope}`;
  const defaultSortKey = `default-article-sort:${activeScope}`;
  const defaultFilterKey = `default-feed-filter:${activeScope}`;
  const keywordSpotlightsKey = `keyword-spotlights:${activeScope}`;
  const metaKeys = includeLayoutMeta
    ? [
        hideOnOpenKey,
        openModeKey,
        defaultSortKey,
        defaultFilterKey,
        keywordSpotlightsKey,
      ]
    : [defaultSortKey, defaultFilterKey];
  const [layoutSummary, metaValues, cachedArticle] = await Promise.all([
    includeLayoutMeta || isFeedDetailRoute
      ? getCachedLayoutFeedSummary(activeScope).catch(() => null)
      : Promise.resolve(null),
    getMetaValues(metaKeys).catch(
      () => new Map<string, string | number | undefined>(),
    ),
    targetArticleId
      ? getCachedArticleById(activeScope, targetArticleId).catch(() => null)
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
  const storedKeywordSpotlights = includeLayoutMeta
    ? metaValues.get(keywordSpotlightsKey)
    : undefined;
  return buildOfflineSvelteKitDataResponse(url, {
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
    keywordSpotlights:
      storedKeywordSpotlights !== undefined
        ? parseStoredKeywordSpotlightsSetting(storedKeywordSpotlights)
        : layoutSummary?.globalSettings?.keywordSpotlights !== undefined
          ? parseStoredKeywordSpotlightsSetting(
              layoutSummary.globalSettings.keywordSpotlights,
            )
          : undefined,
  });
}

registerRoute(
  ({ url }) =>
    url.origin === self.location.origin &&
    url.pathname.endsWith('/__data.json'),
  async ({ request, url }) => {
    try {
      const timeoutSignal = AbortSignal.timeout(DATA_JSON_NETWORK_TIMEOUT_MS);
      const signal = request.signal
        ? AbortSignal.any([request.signal, timeoutSignal])
        : timeoutSignal;
      const response = await fetch(request, { signal });
      if (response.status >= 500 && response.status <= 599) {
        return (await buildOfflineDataFallbackResponse(url)) ?? response;
      }
      return response;
    } catch {
      return (await buildOfflineDataFallbackResponse(url)) ?? Response.error();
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
        maxEntries: 150,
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
      { prefetchHeroImages: false },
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

  if (message.type === 'FEED_ME_MAYBE_SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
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
