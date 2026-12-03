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
  pruneImmutableChunkCache,
  shouldSkipWaitingForUpgradedClients,
} from './lib/offline/store';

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

function buildOfflineSvelteKitDataResponse(url: URL): Response | null {
  const routePath = url.pathname.replace(/\/__data\.json$/, '') || '/';
  if (routePath !== '/' && routePath !== '/inbox' && routePath !== '/saved') {
    return null;
  }
  const category = url.searchParams.get('category')?.trim() || '';
  const rawSort = url.searchParams.get('sort');
  const sort =
    rawSort === 'newest' || rawSort === 'oldest' ? rawSort : 'ranked';
  const invalidated = url.searchParams.get('x-sveltekit-invalidated') || '';
  const layoutNode = invalidated.startsWith('1')
    ? {
        type: 'data',
        data: [
          {
            feeds: 1,
            feedCategories: 1,
            pinnedSearches: 1,
            savedSearches: 1,
            sessionId: 2,
            userId: 3,
            globalSettings: 4,
          },
          [],
          'offline',
          'admin',
          { articleOpenMode: 5, hideOnOpen: 6 },
          'app',
          false,
        ],
        uses: { dependencies: ['app:reader-counts'] },
      }
    : null;
  const pageNode = {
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
      },
      category,
      sort,
      [],
      1,
      0,
      false,
    ],
    uses: { url: 1 },
  };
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
        const fallback = buildOfflineSvelteKitDataResponse(url);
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
  try {
    const cacheNames = await caches.keys();
    await Promise.allSettled(
      cacheNames
        .filter((name) => PRIVATE_CACHE_NAMES.includes(name))
        .map((name) => caches.delete(name)),
    );
  } catch {
    await Promise.allSettled(
      PRIVATE_CACHE_NAMES.map((name) => caches.delete(name)),
    );
  }
}

async function replayForClients(scope?: string): Promise<void> {
  const resolvedScope = scope ?? (await getMetaValue('active-scope'));
  if (typeof resolvedScope !== 'string' || !resolvedScope) {
    await notifyClients({ type: 'FEED_ME_MAYBE_REPLAY_OUTBOX' });
    return;
  }

  const result = await replayOfflineMutations(resolvedScope, {
    fetchImpl: fetch.bind(self),
  });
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
