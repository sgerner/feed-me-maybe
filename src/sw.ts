/// <reference lib="webworker" />

import {
  clientsClaim,
  setCacheNameDetails,
} from '@vite-pwa/workbox-swkit/core';
import { CacheableResponsePlugin } from '@vite-pwa/workbox-swkit/cacheable-response';
import { ExpirationPlugin } from '@vite-pwa/workbox-swkit/expiration';
import {
  cleanupOutdatedCaches,
  matchPrecache,
  precacheAndRoute,
} from '@vite-pwa/workbox-swkit/precaching';
import { registerRoute } from '@vite-pwa/workbox-swkit/routing';
import { CacheFirst } from '@vite-pwa/workbox-swkit/strategies';
import { getMetaValue } from './lib/offline/db';
import { replayOfflineMutations } from './lib/offline/outbox';
import { refreshOfflineArticleBodies } from './lib/offline/store';
import {
  buildOfflineDataEnvelope,
  parseStoredHideOnOpen,
} from './lib/offline/state';

declare let self: ServiceWorkerGlobalScope & typeof globalThis;

const OFFLINE_SYNC_TAG = 'feed-me-maybe-outbox-v1';
const PRIVATE_CACHE_NAMES = ['feed-me-maybe-article-images-v1'];

setCacheNameDetails({ prefix: 'feed-me-maybe' });
// Activate updates after existing tabs close so their lazy chunks stay cached.
clientsClaim();
precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

function buildOfflineSvelteKitDataResponse(
  url: URL,
  options: {
    userId?: string;
    articleOpenMode?: string;
    hideOnOpen?: boolean;
  } = {},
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
        const [storedHideOnOpen, storedOpenMode] = await Promise.all([
          getMetaValue(`hide-on-open:${activeScope}`).catch(() => undefined),
          getMetaValue(`article-open-mode:${activeScope}`).catch(
            () => undefined,
          ),
        ]);
        const fallback = buildOfflineSvelteKitDataResponse(url, {
          userId: activeScope,
          articleOpenMode:
            typeof storedOpenMode === 'string' && storedOpenMode
              ? storedOpenMode
              : 'app',
          hideOnOpen: parseStoredHideOnOpen(storedHideOnOpen),
        });
        if (fallback) return fallback;
      }
      return Response.error();
    }
  },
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
  const cacheNames = await caches.keys();
  await Promise.all(
    cacheNames
      .filter((name) => PRIVATE_CACHE_NAMES.includes(name))
      .map((name) => caches.delete(name)),
  );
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

self.addEventListener('message', (event) => {
  const message = event.data as { type?: string; scope?: string } | null;
  if (!message?.type) return;

  if (message.type === 'FEED_ME_MAYBE_CLEAR_PRIVATE_DATA') {
    event.waitUntil(clearPrivateCaches());
    return;
  }

  if (message.type === 'FEED_ME_MAYBE_REPLAY_OUTBOX') {
    event.waitUntil(replayForClients(message.scope));
  }
});

self.addEventListener('sync', ((event: ExtendableEvent & { tag: string }) => {
  if (isSyncEvent(event)) event.waitUntil(replayForClients());
}) as EventListener);
