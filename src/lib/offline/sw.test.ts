import * as devalue from 'devalue';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const workerMocks = vi.hoisted(() => {
  type RouteEntry = {
    match: (ctx: { request: Request; url: URL }) => boolean;
    handler: unknown;
    method?: string;
  };

  const routes: RouteEntry[] = [];
  const meta = new Map<string, string | number>();
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const cacheFirstConfigs: Array<Record<string, unknown>> = [];
  const getCacheKeyForURL = vi.fn<(url: string) => string | null>(() => null);
  const navigatorState = { onLine: true };

  Object.defineProperty(globalThis, 'navigator', {
    value: navigatorState,
    configurable: true,
    writable: true,
  });

  const selfGlobal = Object.assign(globalThis, {
    __WB_MANIFEST: [],
    location: new URL('https://reader.example.com/'),
    clients: {
      matchAll: vi.fn(async () => []),
    },
    addEventListener: vi.fn(
      (type: string, listener: (event: unknown) => void) => {
        const group = listeners.get(type) ?? [];
        group.push(listener);
        listeners.set(type, group);
      },
    ),
  });
  Object.defineProperty(globalThis, 'self', {
    value: selfGlobal,
    configurable: true,
    writable: true,
  });

  return {
    routes,
    meta,
    listeners,
    cacheFirstConfigs,
    getCacheKeyForURL,
    navigatorState,
    reset() {
      meta.clear();
      getCacheKeyForURL.mockReset();
      getCacheKeyForURL.mockReturnValue(null);
      navigatorState.onLine = true;
    },
  };
});

vi.mock('@vite-pwa/workbox-swkit/core', () => ({
  clientsClaim: vi.fn(),
  setCacheNameDetails: vi.fn(),
}));
vi.mock('@vite-pwa/workbox-swkit/cacheable-response', () => ({
  CacheableResponsePlugin: class {
    options: unknown;
    constructor(options: unknown) {
      this.options = options;
    }
  },
}));
vi.mock('@vite-pwa/workbox-swkit/expiration', () => ({
  ExpirationPlugin: class {
    options: unknown;
    constructor(options: unknown) {
      this.options = options;
    }
  },
}));
vi.mock('@vite-pwa/workbox-swkit/precaching', () => ({
  cleanupOutdatedCaches: vi.fn(),
  getCacheKeyForURL: workerMocks.getCacheKeyForURL,
  matchPrecache: vi.fn(async () => new Response('offline shell')),
  precacheAndRoute: vi.fn(),
}));
vi.mock('@vite-pwa/workbox-swkit/strategies', () => ({
  CacheFirst: class {
    options: Record<string, unknown>;
    constructor(options: Record<string, unknown>) {
      this.options = options;
      workerMocks.cacheFirstConfigs.push(options);
    }
  },
}));
vi.mock('@vite-pwa/workbox-swkit/routing', () => ({
  registerRoute: vi.fn(
    (
      match: (ctx: { request: Request; url: URL }) => boolean,
      handler: unknown,
      method?: string,
    ) => {
      workerMocks.routes.push({ match, handler, method });
    },
  ),
}));
vi.mock('./db', () => ({
  normalizeOfflineScope: (scope: string) => scope.trim(),
  scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
  getMetaValue: vi.fn(async (key: string) => workerMocks.meta.get(key)),
  putMetaValue: vi.fn(async (key: string, value: string | number) => {
    workerMocks.meta.set(key, value);
  }),
  clearOfflineStores: vi.fn(async () => workerMocks.meta.clear()),
  getAllRecords: vi.fn(async () => []),
  putRecords: vi.fn(async () => undefined),
  replaceRecords: vi.fn(async () => undefined),
  settleOutboxReplay: vi.fn(async () => undefined),
}));

import type { CachedLayoutFeedSummary } from './types';

type BuildOfflineSvelteKitDataResponse = (
  url: URL,
  options?: {
    scope?: string;
    layoutSummary?: CachedLayoutFeedSummary | null;
  },
) => Response | null;

const swModulePath: string = '../../sw';
const { buildOfflineSvelteKitDataResponse } = (await import(swModulePath)) as {
  buildOfflineSvelteKitDataResponse: BuildOfflineSvelteKitDataResponse;
};

describe('service worker synthetic SvelteKit __data.json fallback', () => {
  beforeEach(() => {
    workerMocks.reset();
    vi.restoreAllMocks();
  });

  it('marks pageNode and invalidated layoutNode with offlineFallback and preserves cached feed counts', async () => {
    const response = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/inbox/__data.json?category=Tech&sort=newest&x-sveltekit-invalidated=11',
      ),
      {
        scope: 'admin',
        layoutSummary: {
          totalFeeds: 5,
          pausedFeeds: 2,
          feedCategories: ['News', 'Tech'],
          globalSettings: { articleOpenMode: 'reader', hideOnOpen: true },
        },
      },
    );

    expect(response).not.toBeNull();
    expect(response!.headers.get('Cache-Control')).toBe(
      'private, no-store, max-age=0',
    );
    const payload = (await response!.json()) as {
      type: string;
      nodes: Array<{ type: string; data?: unknown[] } | null>;
    };
    expect(payload.type).toBe('data');
    expect(devalue.unflatten(payload.nodes[0]!.data!)).toEqual({
      feeds: [],
      totalFeeds: 5,
      pausedFeeds: 2,
      feedCategories: ['News', 'Tech'],
      pinnedSearches: [],
      savedSearches: [],
      sessionId: 'offline',
      userId: 'admin',
      globalSettings: { articleOpenMode: 'reader', hideOnOpen: true },
      offlineFallback: true,
    });
    expect(devalue.unflatten(payload.nodes[1]!.data!)).toEqual({
      category: 'Tech',
      sort: 'newest',
      articles: [],
      page: 1,
      totalPages: 1,
      totalArticles: 0,
      initialHasMore: false,
      snapshotAt: 0,
      offlineFallback: true,
    });
  });

  it('skips pageNode overwrite when only layout counts are invalidated (x-sveltekit-invalidated=10)', async () => {
    const response = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/saved/__data.json?x-sveltekit-invalidated=10',
      ),
      {
        scope: 'admin',
        layoutSummary: {
          totalFeeds: 3,
          pausedFeeds: 0,
          feedCategories: ['Tech'],
        },
      },
    );

    const payload = (await response!.json()) as {
      nodes: Array<{ type: string; data?: unknown[] } | null>;
    };
    expect(payload.nodes[0]?.type).toBe('data');
    expect(payload.nodes[1]).toEqual({ type: 'skip' });
  });

  it('returns uncached HTTP 200 offlineFallback envelopes for /digest, /recovery, /search, /feeds, and /feeds/[id] while excluding online-only routes', async () => {
    const digestRes = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/digest/__data.json?days=14&category=Engineering&x-sveltekit-invalidated=01',
      ),
      { scope: 'reader' },
    );
    expect(digestRes?.status).toBe(200);
    expect(digestRes?.headers.get('Cache-Control')).toBe(
      'private, no-store, max-age=0',
    );
    const digestJson = (await digestRes!.json()) as {
      nodes: [null, { type: string; data: unknown[] }];
    };
    expect(digestJson.nodes[0]).toBeNull();
    expect(devalue.unflatten(digestJson.nodes[1].data)).toEqual({
      windowDays: 14,
      category: 'Engineering',
      feedId: null,
      offlineFallback: true,
    });

    const recoveryRes = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/recovery/__data.json?x-sveltekit-invalidated=01',
      ),
      { scope: 'reader' },
    );
    expect(recoveryRes?.status).toBe(200);
    expect(recoveryRes?.headers.get('Cache-Control')).toBe(
      'private, no-store, max-age=0',
    );
    const recoveryJson = (await recoveryRes!.json()) as {
      nodes: [null, { type: string; data: unknown[] }];
    };
    expect(devalue.unflatten(recoveryJson.nodes[1].data)).toEqual({
      offlineFallback: true,
    });

    const recoveryLayoutOnlyRes = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/recovery/__data.json?x-sveltekit-invalidated=10',
      ),
      { scope: 'reader' },
    );
    const recoveryLayoutOnlyJson = (await recoveryLayoutOnlyRes!.json()) as {
      nodes: [{ type: string; data: unknown[] }, { type: string }];
    };
    expect(
      devalue.unflatten(recoveryLayoutOnlyJson.nodes[0].data),
    ).toMatchObject({
      sessionId: 'offline',
      userId: 'reader',
      offlineFallback: true,
    });
    expect(recoveryLayoutOnlyJson.nodes[1]).toEqual({ type: 'skip' });

    const searchRes = buildOfflineSvelteKitDataResponse(
      new URL('https://reader.example.com/search/__data.json'),
      { scope: 'reader' },
    );
    const searchJson = (await searchRes!.json()) as {
      nodes: [null, { type: string; data: unknown[] }];
    };
    expect(devalue.unflatten(searchJson.nodes[1].data)).toEqual({
      savedSearches: [],
      offlineFallback: true,
    });

    const feedsRes = buildOfflineSvelteKitDataResponse(
      new URL('https://reader.example.com/feeds/__data.json'),
      { scope: 'reader' },
    );
    const feedsJson = (await feedsRes!.json()) as {
      nodes: [null, { type: string; data: unknown[] }];
    };
    expect(devalue.unflatten(feedsJson.nodes[1].data)).toEqual({
      feeds: [],
      userId: 'reader',
      offlineFallback: true,
    });

    const feedDetailRes = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/feeds/feed%20alpha/__data.json?showHidden=1&unread=1&sort=oldest',
      ),
      { scope: 'reader' },
    );
    const feedDetailJson = (await feedDetailRes!.json()) as {
      nodes: [null, { type: string; data: unknown[] }];
    };
    expect(devalue.unflatten(feedDetailJson.nodes[1].data)).toEqual({
      feed: {
        id: 'feed alpha',
        error_count: 0,
        enabled: true,
        saved_count: 0,
      },
      articles: [],
      page: 1,
      totalPages: 1,
      hiddenContentLimit: null,
      showHiddenContent: true,
      unreadOnly: true,
      sort: 'oldest',
      snapshotAt: 0,
      feedId: 'feed alpha',
      proxyAvailable: false,
      offlineFallback: true,
    });

    for (const excluded of [
      'https://reader.example.com/articles/art-1/__data.json',
      'https://reader.example.com/settings/__data.json',
      'https://reader.example.com/login/__data.json',
      'https://reader.example.com/onboarding/__data.json',
    ]) {
      expect(buildOfflineSvelteKitDataResponse(new URL(excluded))).toBeNull();
    }
  });

  it('leaves HTTP 401 responses untouched and reads layout summary from meta on network failure', async () => {
    const dataRoute = workerMocks.routes.find((entry) =>
      entry.match({
        request: new Request('https://reader.example.com/saved/__data.json'),
        url: new URL('https://reader.example.com/saved/__data.json'),
      }),
    );
    expect(dataRoute).toBeDefined();
    const runDataHandler = dataRoute!.handler as (ctx: {
      request: Request;
      url: URL;
    }) => Promise<Response>;

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Unauthorized', { status: 401 })),
    );
    const unauthorized = await runDataHandler({
      request: new Request('https://reader.example.com/saved/__data.json'),
      url: new URL('https://reader.example.com/saved/__data.json'),
    });
    expect(unauthorized.status).toBe(401);

    workerMocks.meta.set('active-scope', 'admin');
    workerMocks.meta.set(
      'layout-feed-summary:admin',
      JSON.stringify({
        totalFeeds: 2,
        pausedFeeds: 1,
        feedCategories: ['Releases', 'Tech'],
      }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const fallback = await runDataHandler({
      request: new Request(
        'https://reader.example.com/inbox/__data.json?x-sveltekit-invalidated=11',
      ),
      url: new URL(
        'https://reader.example.com/inbox/__data.json?x-sveltekit-invalidated=11',
      ),
    });
    expect(fallback.status).toBe(200);
    const json = (await fallback.json()) as {
      nodes: Array<{ type: string; data: unknown[] }>;
    };
    expect(devalue.unflatten(json.nodes[0].data)).toMatchObject({
      totalFeeds: 2,
      pausedFeeds: 1,
      feedCategories: ['Releases', 'Tech'],
      offlineFallback: true,
    });
    expect(devalue.unflatten(json.nodes[1].data)).toMatchObject({
      snapshotAt: 0,
      offlineFallback: true,
    });
  });

  it('registers bounded CacheFirst runtime caching for non-precached immutable chunks and excludes private routes', () => {
    const chunkRoute = workerMocks.routes.find((entry) => {
      const handler = entry.handler as { options?: { cacheName?: string } };
      return (
        handler?.options?.cacheName === 'feed-me-maybe-immutable-chunks-v1'
      );
    });
    expect(chunkRoute).toBeDefined();
    expect(chunkRoute?.method).toBe('GET');

    const chunkUrl = new URL(
      'https://reader.example.com/_app/immutable/chunks/lazy-view.abc123.js',
    );
    workerMocks.getCacheKeyForURL.mockReturnValueOnce(null);
    expect(
      chunkRoute!.match({
        request: new Request(chunkUrl),
        url: chunkUrl,
      }),
    ).toBe(true);

    // Already-precached immutable asset must be left to precacheAndRoute
    workerMocks.getCacheKeyForURL.mockReturnValueOnce(
      'https://reader.example.com/_app/immutable/chunks/lazy-view.abc123.js?__WB_REVISION__=1',
    );
    expect(
      chunkRoute!.match({
        request: new Request(chunkUrl),
        url: chunkUrl,
      }),
    ).toBe(false);

    // Never match __data.json, API routes, or cross-origin assets
    for (const excluded of [
      'https://reader.example.com/saved/__data.json',
      'https://reader.example.com/api/offline/articles',
      'https://cdn.example.net/_app/immutable/chunks/external.js',
    ]) {
      expect(
        chunkRoute!.match({
          request: new Request(excluded),
          url: new URL(excluded),
        }),
      ).toBe(false);
    }
  });

  it('clears private image caches on sign-out without deleting public immutable chunks and skips SW replay while offline', async () => {
    const deletedCaches: string[] = [];
    vi.stubGlobal('caches', {
      keys: vi.fn(async () => [
        'feed-me-maybe-article-images-v1',
        'feed-me-maybe-immutable-chunks-v1',
      ]),
      delete: vi.fn(async (name: string) => {
        deletedCaches.push(name);
        return true;
      }),
    });

    const messageListeners = workerMocks.listeners.get('message') ?? [];
    expect(messageListeners.length).toBeGreaterThan(0);

    let clearPromise: Promise<unknown> | undefined;
    for (const listener of messageListeners) {
      listener({
        data: { type: 'FEED_ME_MAYBE_CLEAR_PRIVATE_DATA' },
        waitUntil: (promise: Promise<unknown>) => {
          clearPromise = promise;
        },
      });
    }
    await clearPromise;
    expect(deletedCaches).toEqual(['feed-me-maybe-article-images-v1']);
    expect(deletedCaches).not.toContain('feed-me-maybe-immutable-chunks-v1');

    // Offline guard in replayForClients
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    workerMocks.navigatorState.onLine = false;
    let replayPromise: Promise<unknown> | undefined;
    for (const listener of messageListeners) {
      listener({
        data: { type: 'FEED_ME_MAYBE_REPLAY_OUTBOX', scope: 'admin' },
        waitUntil: (promise: Promise<unknown>) => {
          replayPromise = promise;
        },
      });
    }
    await replayPromise;
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
