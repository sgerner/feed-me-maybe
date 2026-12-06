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
  const articles = new Map<string, unknown>();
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
    articles,
    listeners,
    cacheFirstConfigs,
    getCacheKeyForURL,
    navigatorState,
    reset() {
      meta.clear();
      articles.clear();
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
  clearOfflineStores: vi.fn(async () => {
    workerMocks.meta.clear();
    workerMocks.articles.clear();
  }),
  getAllRecords: vi.fn(async (storeName: string) =>
    storeName === 'articles' ? [...workerMocks.articles.values()] : [],
  ),
  putRecords: vi.fn(async () => undefined),
  replaceRecords: vi.fn(async () => undefined),
  settleOutboxReplay: vi.fn(async () => undefined),
}));

import {
  OFFLINE_CACHE_VERSION,
  type CachedLayoutFeedSummary,
  type OfflineArticle,
} from './types';

type BuildOfflineSvelteKitDataResponse = (
  url: URL,
  options?: {
    scope?: string;
    layoutSummary?: CachedLayoutFeedSummary | null;
    cachedArticle?: OfflineArticle | null;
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

  it('mirrors saved stream defaults in offline __data.json envelopes and honors explicit ?sort=ranked and ?unread=0', async () => {
    const dataRoute = workerMocks.routes.find((entry) =>
      entry.match({
        request: new Request('https://reader.example.com/inbox/__data.json'),
        url: new URL('https://reader.example.com/inbox/__data.json'),
      }),
    );
    const runDataHandler = dataRoute!.handler as (ctx: {
      request: Request;
      url: URL;
    }) => Promise<Response>;

    workerMocks.meta.set('active-scope', 'admin');
    workerMocks.meta.set('default-article-sort:admin', 'newest');
    workerMocks.meta.set('default-feed-filter:admin', 'unread');
    workerMocks.meta.set(
      'layout-feed-summary:admin',
      JSON.stringify({
        totalFeeds: 3,
        pausedFeeds: 0,
        feedCategories: ['AI', 'Systems'],
        globalSettings: {
          articleOpenMode: 'app',
          hideOnOpen: true,
          defaultArticleSort: 'newest',
          defaultFeedFilter: 'unread',
        },
      }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    const bareInboxRes = await runDataHandler({
      request: new Request(
        'https://reader.example.com/inbox/__data.json?x-sveltekit-invalidated=11',
      ),
      url: new URL(
        'https://reader.example.com/inbox/__data.json?x-sveltekit-invalidated=11',
      ),
    });
    const bareInboxJson = (await bareInboxRes.json()) as {
      nodes: Array<{ data: unknown[] }>;
    };
    expect(devalue.unflatten(bareInboxJson.nodes[0].data)).toMatchObject({
      feedCategories: ['AI', 'Systems'],
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: true,
        defaultArticleSort: 'newest',
        defaultFeedFilter: 'unread',
      },
      offlineFallback: true,
    });
    expect(devalue.unflatten(bareInboxJson.nodes[1].data)).toMatchObject({
      sort: 'newest',
      offlineFallback: true,
    });

    const bareFeedRes = await runDataHandler({
      request: new Request(
        'https://reader.example.com/feeds/f-1/__data.json?x-sveltekit-invalidated=01',
      ),
      url: new URL(
        'https://reader.example.com/feeds/f-1/__data.json?x-sveltekit-invalidated=01',
      ),
    });
    const bareFeedJson = (await bareFeedRes.json()) as {
      nodes: Array<{ data: unknown[] } | null>;
    };
    expect(bareFeedJson.nodes[0]).toBeNull();
    expect(devalue.unflatten(bareFeedJson.nodes[1]!.data)).toMatchObject({
      feedId: 'f-1',
      sort: 'newest',
      unreadOnly: true,
    });

    const overrideFeedRes = await runDataHandler({
      request: new Request(
        'https://reader.example.com/feeds/f-1/__data.json?unread=0&sort=ranked&x-sveltekit-invalidated=01',
      ),
      url: new URL(
        'https://reader.example.com/feeds/f-1/__data.json?unread=0&sort=ranked&x-sveltekit-invalidated=01',
      ),
    });
    const overrideFeedJson = (await overrideFeedRes.json()) as {
      nodes: Array<{ data: unknown[] } | null>;
    };
    expect(devalue.unflatten(overrideFeedJson.nodes[1]!.data)).toMatchObject({
      feedId: 'f-1',
      sort: 'ranked',
      unreadOnly: false,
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

  it('serves synthetic __data.json envelopes for cached /articles/[id] on silent link drops and returns network error when uncached unless x-sveltekit-invalidated=10', async () => {
    const sampleArticle: OfflineArticle = {
      id: 'art-1',
      url: 'https://example.com/art-1',
      title: 'Cached Commuter Story',
      author: 'Ada',
      summary: 'Short teaser',
      content: '<p>Full cached body</p>',
      body_origin: 'crawled',
      feed_id: 'feed-1',
      feed_title: 'Systems Weekly',
      feed_category: 'Tech',
      read: false,
      saved: true,
      hidden: false,
      hide_reason: null,
      thumbs_up: false,
      thumbs_down: false,
    };

    const directResponse = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/articles/art-1/__data.json?from=%2Fdigest%3Fwindow%3D24h&mode=archive&x-sveltekit-invalidated=01',
      ),
      {
        scope: 'admin',
        cachedArticle: sampleArticle,
      },
    );
    expect(directResponse).not.toBeNull();
    const directPayload = (await directResponse!.json()) as {
      type: string;
      nodes: Array<{ type: string; data?: unknown[] } | null>;
    };
    expect(directPayload.nodes[0]).toBeNull();
    expect(devalue.unflatten(directPayload.nodes[1]!.data!)).toEqual({
      article: expect.objectContaining({
        id: 'art-1',
        title: 'Cached Commuter Story',
        content: '<p>Full cached body</p>',
        saved: true,
        read: false,
        explicitly_hidden: false,
      }),
      effectiveMode: 'app',
      neighbors: { previous: null, next: null },
      returnPath: '/digest?window=24h',
      archiveFailed: true,
      markedReadOnOpen: false,
      crawlStatus: 'idle',
      offlineFallback: true,
    });

    //Unsafe external from= query falls back to '/'
    const sanitizedResponse = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/articles/art-1/__data.json?from=%2F%2Fevil.example%2Fphish&x-sveltekit-invalidated=01',
      ),
      {
        scope: 'admin',
        cachedArticle: sampleArticle,
      },
    );
    const sanitizedPayload = (await sanitizedResponse!.json()) as {
      nodes: Array<{ type: string; data?: unknown[] } | null>;
    };
    expect(devalue.unflatten(sanitizedPayload.nodes[1]!.data!)).toMatchObject({
      returnPath: '/',
      archiveFailed: false,
      offlineFallback: true,
    });

    // Silent link drop via registered __data.json route handler (navigator.onLine === true)
    workerMocks.navigatorState.onLine = true;
    workerMocks.meta.set('active-scope', 'admin');
    workerMocks.articles.set('admin\u0000art-1', {
      ...sampleArticle,
      key: 'admin\u0000art-1',
      scope: 'admin',
      cacheVersion: OFFLINE_CACHE_VERSION,
      cachedAt: 1700000000000,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    const dataRoute = workerMocks.routes.find((entry) =>
      entry.match({
        request: new Request(
          'https://reader.example.com/articles/art-1/__data.json',
        ),
        url: new URL('https://reader.example.com/articles/art-1/__data.json'),
      }),
    );
    expect(dataRoute).toBeDefined();
    const runDataHandler = dataRoute!.handler as (ctx: {
      request: Request;
      url: URL;
    }) => Promise<Response>;

    const cachedRes = await runDataHandler({
      request: new Request(
        'https://reader.example.com/articles/art-1/__data.json?from=%2Finbox&x-sveltekit-invalidated=11',
      ),
      url: new URL(
        'https://reader.example.com/articles/art-1/__data.json?from=%2Finbox&x-sveltekit-invalidated=11',
      ),
    });
    expect(cachedRes.status).toBe(200);
    const cachedJson = (await cachedRes.json()) as {
      nodes: Array<{ type: string; data?: unknown[] }>;
    };
    expect(devalue.unflatten(cachedJson.nodes[1].data!)).toMatchObject({
      effectiveMode: 'app',
      returnPath: '/inbox',
      offlineFallback: true,
    });

    // Uncached article returns Response.error() unless only layout was invalidated (x-sveltekit-invalidated=10)
    const uncachedRes = await runDataHandler({
      request: new Request(
        'https://reader.example.com/articles/art-missing/__data.json?x-sveltekit-invalidated=01',
      ),
      url: new URL(
        'https://reader.example.com/articles/art-missing/__data.json?x-sveltekit-invalidated=01',
      ),
    });
    expect(uncachedRes.status).toBe(0);

    const layoutOnlyRes = await runDataHandler({
      request: new Request(
        'https://reader.example.com/articles/art-missing/__data.json?x-sveltekit-invalidated=10',
      ),
      url: new URL(
        'https://reader.example.com/articles/art-missing/__data.json?x-sveltekit-invalidated=10',
      ),
    });
    expect(layoutOnlyRes.status).toBe(200);
    const layoutOnlyJson = (await layoutOnlyRes.json()) as {
      nodes: Array<{ type: string; data?: unknown[] } | null>;
    };
    expect(layoutOnlyJson.nodes[0]?.type).toBe('data');
    expect(layoutOnlyJson.nodes[1]).toEqual({ type: 'skip' });
  });

  it('serves synthetic __data.json envelopes for /digest and /recovery streams offline', async () => {
    const digestResponse = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/digest/__data.json?days=1&category=Tech&x-sveltekit-invalidated=11',
      ),
      { scope: 'admin' },
    );
    expect(digestResponse).not.toBeNull();
    const digestJson = (await digestResponse!.json()) as {
      nodes: Array<{ type: string; data?: unknown[] } | null>;
    };
    expect(devalue.unflatten(digestJson.nodes[1]!.data!)).toEqual({
      windowDays: 1,
      category: 'Tech',
      feedId: null,
      offlineFallback: true,
    });

    const recoveryResponse = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/recovery/__data.json?reason=manual_hide&x-sveltekit-invalidated=11',
      ),
      { scope: 'admin' },
    );
    expect(recoveryResponse).not.toBeNull();
    const recoveryJson = (await recoveryResponse!.json()) as {
      nodes: Array<{ type: string; data?: unknown[] } | null>;
    };
    expect(devalue.unflatten(recoveryJson.nodes[0]!.data!)).toMatchObject({
      userId: 'admin',
      offlineFallback: true,
    });
    expect(recoveryJson.nodes[1]).toBeNull();

    const recoveryLayoutSkip = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/recovery/__data.json?x-sveltekit-invalidated=10',
      ),
      { scope: 'admin' },
    );
    const recoverySkipJson = (await recoveryLayoutSkip!.json()) as {
      nodes: Array<{ type: string; data?: unknown[] } | null>;
    };
    expect(recoverySkipJson.nodes[1]).toEqual({ type: 'skip' });
  });
});
