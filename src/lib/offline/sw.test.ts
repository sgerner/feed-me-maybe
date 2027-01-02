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
  const stores = new Map<string, Map<string, Record<string, unknown>>>([
    ['articles', new Map()],
    ['digests', new Map()],
    ['outbox', new Map()],
  ]);
  const keyFor = (record: unknown): string => {
    const entry = record as { key?: string; id?: string };
    return entry.key ?? entry.id ?? '';
  };
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const cacheFirstConfigs: Array<Record<string, unknown>> = [];
  const getCacheKeyForURL = vi.fn<(url: string) => string | null>(() => null);
  const matchPrecache = vi.fn<(url: string) => Promise<Response | undefined>>(
    async () => new Response('offline shell'),
  );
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
    stores,
    keyFor,
    listeners,
    cacheFirstConfigs,
    getCacheKeyForURL,
    matchPrecache,
    navigatorState,
    reset() {
      meta.clear();
      for (const store of stores.values()) store.clear();
      getCacheKeyForURL.mockReset();
      getCacheKeyForURL.mockReturnValue(null);
      matchPrecache.mockReset();
      matchPrecache.mockImplementation(
        async () => new Response('offline shell'),
      );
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
  matchPrecache: workerMocks.matchPrecache,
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
vi.mock('./db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db')>();
  return {
    ...actual,
    normalizeOfflineScope: (scope: string) => scope.trim(),
    scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
    getMetaValue: vi.fn(async (key: string) => workerMocks.meta.get(key)),
    getMetaValues: vi.fn(
      async (keys: readonly string[]) =>
        new Map(keys.map((key) => [key, workerMocks.meta.get(key)])),
    ),
    putMetaValue: vi.fn(async (key: string, value: string | number) => {
      workerMocks.meta.set(key, value);
    }),
    putMetaValues: vi.fn(
      async (entries: ReadonlyArray<readonly [string, string | number]>) => {
        for (const [key, value] of entries) workerMocks.meta.set(key, value);
      },
    ),
    updateMetaValues: vi.fn(
      async <T>(
        readKeys: readonly string[],
        compute: (values: ReadonlyMap<string, string | number | undefined>) => {
          writes?: ReadonlyArray<readonly [string, string | number]>;
          result: T;
        },
      ) => {
        const snapshot = new Map(
          readKeys.map((key) => [key, workerMocks.meta.get(key)]),
        );
        const { writes, result } = compute(snapshot);
        if (writes) {
          for (const [key, value] of writes) workerMocks.meta.set(key, value);
        }
        return result;
      },
    ),
    clearOfflineStores: vi.fn(async () => {
      workerMocks.meta.clear();
      for (const store of workerMocks.stores.values()) store.clear();
    }),
    getAllRecords: vi.fn(async (name: string) => [
      ...(workerMocks.stores.get(name)?.values() ?? []),
    ]),
    putRecords: vi.fn(async (name: string, records: unknown[]) => {
      const store = workerMocks.stores.get(name);
      if (!store) return;
      for (const record of records) {
        store.set(
          workerMocks.keyFor(record),
          record as Record<string, unknown>,
        );
      }
    }),
    replaceRecords: vi.fn(
      async (name: string, records: unknown[], removed: string[]) => {
        const store = workerMocks.stores.get(name);
        if (!store) return;
        for (const key of removed) store.delete(key);
        for (const record of records) {
          store.set(
            workerMocks.keyFor(record),
            record as Record<string, unknown>,
          );
        }
      },
    ),
    commitOutboxBatch: vi.fn(
      async (
        records: unknown[],
        removed: string[],
        sequenceKey: string,
        nextSequence: number,
      ) => {
        const store = workerMocks.stores.get('outbox')!;
        for (const key of removed) store.delete(key);
        for (const record of records) {
          store.set(
            workerMocks.keyFor(record),
            record as Record<string, unknown>,
          );
        }
        workerMocks.meta.set(sequenceKey, nextSequence);
      },
    ),
    settleOutboxReplay: vi.fn(
      async (updated: unknown[], removedIds: string[]) => {
        const store = workerMocks.stores.get('outbox')!;
        for (const id of removedIds) store.delete(id);
        for (const record of updated) {
          store.set(
            workerMocks.keyFor(record),
            record as Record<string, unknown>,
          );
        }
      },
    ),
  };
});

import { isOfflineCapableRoutePath } from './data-envelope';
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
        'https://reader.example.com/__data.json?category=Tech&sort=newest&x-sveltekit-invalidated=11',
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
    const layoutData = devalue.unflatten(payload.nodes[0]!.data!) as Record<
      string,
      unknown
    >;
    expect(layoutData).toEqual({
      feeds: [],
      totalFeeds: 5,
      pausedFeeds: 2,
      feedCategories: ['News', 'Tech'],
      pinnedSearches: [],
      savedSearches: [],
      userId: 'admin',
      globalSettings: { articleOpenMode: 'reader', hideOnOpen: true },
      offlineFallback: true,
    });
    expect('sessionId' in layoutData).toBe(false);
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
      nodes: [null, null];
    };
    expect(recoveryJson.nodes[1]).toBeNull();

    const recoveryLayoutOnlyRes = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/recovery/__data.json?x-sveltekit-invalidated=10',
      ),
      { scope: 'reader' },
    );
    const recoveryLayoutOnlyJson = (await recoveryLayoutOnlyRes!.json()) as {
      nodes: [{ type: string; data: unknown[] }, { type: string }];
    };
    const recoveryLayoutData = devalue.unflatten(
      recoveryLayoutOnlyJson.nodes[0].data,
    ) as Record<string, unknown>;
    expect(recoveryLayoutData).toMatchObject({
      userId: 'reader',
      offlineFallback: true,
    });
    expect('sessionId' in recoveryLayoutData).toBe(false);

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
      initialSubscribeUrl: '',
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
        default_sort: null,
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

  it('serializes /history/__data.json offline fallback filter contract with default newest sort and date bounds', async () => {
    const fixedNow = Date.UTC(2026, 4, 15, 12, 0, 0);
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

    const defaultRes = buildOfflineSvelteKitDataResponse(
      new URL('https://reader.example.com/history/__data.json'),
      { scope: 'reader' },
    );
    expect(defaultRes?.status).toBe(200);
    const defaultJson = (await defaultRes!.json()) as {
      nodes: [null, { type: string; data: unknown[] }];
    };
    expect(devalue.unflatten(defaultJson.nodes[1].data)).toEqual({
      articles: [],
      page: 1,
      totalPages: 1,
      totalArticles: 0,
      initialHasMore: false,
      nextCursor: null,
      snapshotAt: 0,
      feedId: '',
      category: '',
      range: 'all',
      from: '',
      to: '',
      sort: 'newest',
      invalidCustomRange: false,
      offlineFallback: true,
    });

    const filteredRes = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/history/__data.json?feedId=%20feed-1%20&category=%20Systems%20&range=7d&sort=oldest',
      ),
      { scope: 'reader' },
    );
    const filteredJson = (await filteredRes!.json()) as {
      nodes: [null, { type: string; data: unknown[] }];
    };
    expect(devalue.unflatten(filteredJson.nodes[1].data)).toEqual({
      articles: [],
      page: 1,
      totalPages: 1,
      totalArticles: 0,
      initialHasMore: false,
      nextCursor: null,
      snapshotAt: 0,
      feedId: 'feed-1',
      category: 'Systems',
      range: '7d',
      from: '',
      to: '',
      sort: 'oldest',
      readAfter: fixedNow - 7 * 86_400_000,
      invalidCustomRange: false,
      offlineFallback: true,
    });

    const customRes = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/history/__data.json?range=custom&from=2026-05-01&to=2026-05-10&sort=oldest',
      ),
      { scope: 'reader' },
    );
    const customJson = (await customRes!.json()) as {
      nodes: [null, { type: string; data: unknown[] }];
    };
    expect(devalue.unflatten(customJson.nodes[1].data)).toEqual({
      articles: [],
      page: 1,
      totalPages: 1,
      totalArticles: 0,
      initialHasMore: false,
      nextCursor: null,
      snapshotAt: 0,
      feedId: '',
      category: '',
      range: 'custom',
      from: '2026-05-01',
      to: '2026-05-10',
      sort: 'oldest',
      readAfter: Date.UTC(2026, 4, 1, 0, 0, 0, 0),
      readBefore: Date.UTC(2026, 4, 10, 23, 59, 59, 999),
      invalidCustomRange: false,
      offlineFallback: true,
    });

    const invalidCustomRes = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/history/__data.json?range=custom&from=2026-05-12&to=2026-05-01',
      ),
      { scope: 'reader' },
    );
    const invalidCustomJson = (await invalidCustomRes!.json()) as {
      nodes: [null, { type: string; data: unknown[] }];
    };
    expect(devalue.unflatten(invalidCustomJson.nodes[1].data)).toEqual({
      articles: [],
      page: 1,
      totalPages: 1,
      totalArticles: 0,
      initialHasMore: false,
      nextCursor: null,
      snapshotAt: 0,
      feedId: '',
      category: '',
      range: 'custom',
      from: '2026-05-12',
      to: '2026-05-01',
      sort: 'newest',
      invalidCustomRange: true,
      offlineFallback: true,
    });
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
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
      ),
      url: new URL(
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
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
        request: new Request('https://reader.example.com/__data.json'),
        url: new URL('https://reader.example.com/__data.json'),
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
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
      ),
      url: new URL(
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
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

    // Stored keyword-spotlights metadata overrides layoutSummary and normalizes terms.
    workerMocks.meta.set(
      'keyword-spotlights:admin',
      JSON.stringify([' local-first ', 'SQLite', 'sqlite', 'x']),
    );
    const withSpotlightsRes = await runDataHandler({
      request: new Request(
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
      ),
      url: new URL(
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
      ),
    });
    const withSpotlightsJson = (await withSpotlightsRes.json()) as {
      nodes: Array<{ data: unknown[] }>;
    };
    expect(devalue.unflatten(withSpotlightsJson.nodes[0].data)).toMatchObject({
      globalSettings: {
        keywordSpotlights: ['local-first', 'SQLite'],
      },
    });

    // Explicit empty array metadata overrides stale layoutSummary terms.
    workerMocks.meta.set('keyword-spotlights:admin', '[]');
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
          keywordSpotlights: ['StaleTerm'],
        },
      }),
    );
    const clearedSpotlightsRes = await runDataHandler({
      request: new Request(
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
      ),
      url: new URL(
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
      ),
    });
    const clearedSpotlightsJson = (await clearedSpotlightsRes.json()) as {
      nodes: Array<{ data: unknown[] }>;
    };
    expect(
      devalue.unflatten(clearedSpotlightsJson.nodes[0].data),
    ).toMatchObject({
      globalSettings: {
        keywordSpotlights: [],
      },
    });

    // Malformed metadata normalizes safely to [] without breaking envelope synthesis.
    workerMocks.meta.set('keyword-spotlights:admin', '{bad-json');
    const malformedSpotlightsRes = await runDataHandler({
      request: new Request(
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
      ),
      url: new URL(
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
      ),
    });
    const malformedSpotlightsJson = (await malformedSpotlightsRes.json()) as {
      nodes: Array<{ data: unknown[] }>;
    };
    expect(
      devalue.unflatten(malformedSpotlightsJson.nodes[0].data),
    ).toMatchObject({
      globalSettings: {
        keywordSpotlights: [],
      },
    });

    // Restore metadata for subsequent assertions in this test.
    workerMocks.meta.delete('keyword-spotlights:admin');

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

  it('calls refreshOfflineArticleBodies and replays re-queued saves when Background Sync save replay hits HTTP 404 rollback', async () => {
    const t0 = 1_710_500_000_000;
    workerMocks.meta.set('active-scope', 'admin');
    workerMocks.meta.set('cache-version', 'v1');
    workerMocks.meta.set('server-state-at:admin', t0 + 5_000);
    workerMocks.meta.set('server-state-lineage:admin', 'lineage-1');
    workerMocks.meta.set('server-state-revision:admin', 5);
    workerMocks.meta.set('server-state-anchor:admin', 'op-post-5');

    workerMocks.stores.get('articles')!.set('admin\u0000bm-pre-saved-post', {
      key: 'admin\u0000bm-pre-saved-post',
      id: 'bm-pre-saved-post',
      scope: 'admin',
      cacheVersion: 'v1',
      url: 'https://example.com/bm-pre-saved-post',
      title: 'Pre-backup Story Saved Post-Backup',
      content: '<p>Cached pre-backup story body</p>',
      saved: true,
      saved_at: t0 + 4_000,
      syncedServerStateAt: t0 + 5_000,
      updatedAt: t0 + 5_000,
    });
    workerMocks.stores.get('articles')!.set('admin\u0000art-post-404', {
      key: 'admin\u0000art-post-404',
      id: 'art-post-404',
      scope: 'admin',
      cacheVersion: 'v1',
      url: 'https://example.com/art-post-404',
      title: 'Post-backup Story Queued Offline',
      content: '<article><p>Protected offline HTML body</p></article>',
      saved: true,
      saved_at: t0 + 6_000,
      local_only: true,
      updatedAt: t0 + 6_000,
    });
    workerMocks.stores.get('outbox')!.set('mut-404', {
      id: 'mut-404',
      idempotencyKey: 'idem-404',
      scope: 'admin',
      articleId: 'art-post-404',
      type: 'save',
      dedupeKey: 'art-post-404:save',
      sequence: 1,
      queuedAt: t0 + 6_000,
      attempts: 0,
      nextAttemptAt: t0 + 6_000,
      state: 'pending',
    });

    const calls: Array<{
      url: string;
      method: string;
      anchor: string | null;
      articleId?: string;
    }> = [];
    const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const headers = new Headers(init?.headers);
      const method = (init?.method ?? 'GET').toUpperCase();
      const anchor = headers.get('X-Offline-State-Anchor');
      if (url.endsWith('/api/interactions')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          articleId?: string;
        };
        calls.push({ url, method, anchor, articleId: body.articleId });
        if (body.articleId === 'art-post-404') {
          return Response.json(
            {
              error: 'Article not found',
              serverStateAt: t0 + 1_000,
              serverRevision: 2,
              stateLineageId: 'lineage-1',
              stateHistoryAnchor: 'op-pre-2',
              stateAnchorPresent: false,
            },
            { status: 404 },
          );
        }
        if (body.articleId === 'bm-pre-saved-post') {
          return Response.json({
            success: true,
            operationId: 'op-resaved-3',
            previousServerStateAt: t0 + 1_000,
            serverStateAt: t0 + 7_000,
            previousServerRevision: 2,
            serverRevision: 3,
            stateLineageId: 'lineage-1',
            previousStateHistoryAnchor: 'op-pre-2',
            stateHistoryAnchor: 'op-resaved-3',
            stateAnchorPresent: true,
          });
        }
      }
      if (url.endsWith('/api/offline/articles') && method === 'GET') {
        calls.push({ url, method, anchor });
        return Response.json({
          articles: [
            {
              id: 'bm-pre-saved-post',
              url: 'https://example.com/bm-pre-saved-post',
              title: 'Pre-backup Story Saved Post-Backup',
              content: '<p>Cached pre-backup story body</p>',
              saved: false,
            },
          ],
          savedArticles: [],
          savedArticleIds: [],
          historyArticles: [],
          recoveryArticles: [],
          digests: [],
          snapshotAt: t0 + 6_500,
          serverStateAt: t0 + 1_000,
          serverRevision: 2,
          stateLineageId: 'lineage-1',
          stateHistoryAnchor: 'op-pre-2',
          stateAnchorPresent: false,
        });
      }
      throw new Error(`Unexpected SW fetch: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const syncListeners = workerMocks.listeners.get('sync') ?? [];
    expect(syncListeners.length).toBeGreaterThan(0);

    let syncPromise: Promise<unknown> | undefined;
    for (const listener of syncListeners) {
      listener({
        tag: 'feed-me-maybe-outbox-v1',
        waitUntil: (promise: Promise<unknown>) => {
          syncPromise = promise;
        },
      });
    }
    await syncPromise;

    // 1) Initial 404 save replay -> 2) GET /api/offline/articles snapshot refresh -> 3) Immediate replay of re-queued bm-pre-saved-post:save
    expect(
      calls.map(
        (c) => `${c.method} ${c.url}${c.articleId ? ` (${c.articleId})` : ''}`,
      ),
    ).toEqual([
      'POST /api/interactions (art-post-404)',
      'GET /api/offline/articles',
      'POST /api/interactions (bm-pre-saved-post)',
    ]);

    // Retained 404 post-backup bookmark and its full HTML body remain protected in IndexedDB
    const retainedPost = workerMocks.stores
      .get('articles')!
      .get('admin\u0000art-post-404') as
      { saved?: boolean; local_only?: boolean; content?: string } | undefined;
    expect(retainedPost?.saved).toBe(true);
    expect(retainedPost?.local_only).toBe(true);
    expect(retainedPost?.content).toContain('Protected offline HTML body');

    // Outbox retains only the 404-deferred post-backup save; bm-pre-saved-post was re-queued and synced
    const remainingOutbox = [
      ...workerMocks.stores.get('outbox')!.values(),
    ] as Array<{ articleId: string; blockedStatus?: number }>;
    expect(remainingOutbox).toHaveLength(1);
    expect(remainingOutbox[0]).toMatchObject({
      articleId: 'art-post-404',
      blockedStatus: 404,
    });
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
    workerMocks.stores.get('articles')!.set('admin\u0000art-1', {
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
      returnPath: '/',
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

  it('aborts a hanging /__data.json fetch after 10s timeout and returns synthetic offline devalue envelope', async () => {
    vi.useFakeTimers();
    try {
      workerMocks.meta.set('active-scope', 'admin');
      const dataRoute = workerMocks.routes.find((route) =>
        route.match({
          request: new Request('https://reader.example.com/search/__data.json'),
          url: new URL('https://reader.example.com/search/__data.json'),
        }),
      );
      expect(dataRoute).toBeDefined();
      const runDataHandler = dataRoute!.handler as (ctx: {
        request: Request;
        url: URL;
      }) => Promise<Response>;

      let capturedSignal: AbortSignal | undefined;
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation((_input, init) => {
          capturedSignal = init?.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            capturedSignal?.addEventListener(
              'abort',
              () => reject(capturedSignal?.reason ?? new Error('aborted')),
              { once: true },
            );
          });
        });

      const url = new URL(
        'https://reader.example.com/search/__data.json?x-sveltekit-invalidated=11',
      );
      const responsePromise = runDataHandler({
        request: new Request(url),
        url,
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal!.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(10_000);
      const response = await responsePromise;

      expect(capturedSignal!.aborted).toBe(true);
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('application/json');
      const payload = (await response.json()) as {
        type: string;
        nodes: Array<{ type: string; data?: unknown[] } | null>;
      };
      expect(payload.type).toBe('data');
      const timeoutLayoutData = devalue.unflatten(
        payload.nodes[0]!.data!,
      ) as Record<string, unknown>;
      expect(timeoutLayoutData).toMatchObject({
        userId: 'admin',
        offlineFallback: true,
      });
      expect('sessionId' in timeoutLayoutData).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves cached reading checkpoint columns and readingCheckpoint node on /articles/[id]/__data.json', async () => {
    const cachedWithCheckpoint: OfflineArticle = {
      id: 'art-checkpoint',
      url: 'https://example.com/art-checkpoint',
      title: 'Longform Checkpoint Story',
      content: '<p>Full body</p>',
      body_origin: 'crawled',
      feed_id: 'feed-1',
      feed_title: 'Systems Weekly',
      read: false,
      saved: true,
      hidden: false,
      hide_reason: null,
      thumbs_up: false,
      thumbs_down: false,
      ai_summary: 'Cached article summary',
      archive_url: 'https://example.com/archive/art-checkpoint',
      reading_progress_ratio: 0.6345,
      reading_checkpoint_heading_id: 'deep-dive',
      reading_checkpoint_heading_text: 'Deep dive',
      reading_checkpoint_updated_at: 1700001234567,
    };

    const response = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/articles/art-checkpoint/__data.json?from=%2Fsaved&x-sveltekit-invalidated=01',
      ),
      {
        scope: 'admin',
        cachedArticle: cachedWithCheckpoint,
      },
    );
    expect(response).not.toBeNull();
    const payload = (await response!.json()) as {
      nodes: Array<{ type: string; data?: unknown[] } | null>;
    };
    const pageData = devalue.unflatten(payload.nodes[1]!.data!) as Record<
      string,
      unknown
    >;

    expect(pageData.article).toMatchObject({
      id: 'art-checkpoint',
      ai_summary: 'Cached article summary',
      archive_url: 'https://example.com/archive/art-checkpoint',
      reading_progress_ratio: 0.6345,
      reading_checkpoint_heading_id: 'deep-dive',
      reading_checkpoint_heading_text: 'Deep dive',
      reading_checkpoint_updated_at: 1700001234567,
    });
    expect(pageData.readingCheckpoint).toEqual({
      ratio: 0.6345,
      headingId: 'deep-dive',
      headingText: 'Deep dive',
      updatedAt: 1700001234567,
    });

    // Without a finite reading_progress_ratio, checkpoint columns are null and readingCheckpoint is omitted
    const withoutCheckpointResponse = buildOfflineSvelteKitDataResponse(
      new URL(
        'https://reader.example.com/articles/art-no-cp/__data.json?x-sveltekit-invalidated=01',
      ),
      {
        scope: 'admin',
        cachedArticle: {
          ...cachedWithCheckpoint,
          id: 'art-no-cp',
          reading_progress_ratio: null,
          reading_checkpoint_heading_id: null,
          reading_checkpoint_heading_text: null,
          reading_checkpoint_updated_at: null,
        },
      },
    );
    const withoutCheckpointPayload =
      (await withoutCheckpointResponse!.json()) as {
        nodes: Array<{ type: string; data?: unknown[] } | null>;
      };
    const withoutCheckpointData = devalue.unflatten(
      withoutCheckpointPayload.nodes[1]!.data!,
    ) as Record<string, unknown>;
    expect(withoutCheckpointData.article).toMatchObject({
      reading_progress_ratio: null,
      reading_checkpoint_heading_id: null,
      reading_checkpoint_heading_text: null,
      reading_checkpoint_updated_at: null,
    });
    expect('readingCheckpoint' in withoutCheckpointData).toBe(false);
  });

  it('registers feed-me-maybe-article-images-v1 with maxEntries 150, 30-day maxAgeSeconds, and purgeOnQuotaError', () => {
    const imageCacheConfig = workerMocks.cacheFirstConfigs.find(
      (config) => config.cacheName === 'feed-me-maybe-article-images-v1',
    );
    expect(imageCacheConfig).toBeDefined();
    const plugins = imageCacheConfig?.plugins as Array<{
      options?: Record<string, unknown>;
    }>;
    const expirationPlugin = plugins.find(
      (plugin) => plugin.options && 'maxEntries' in plugin.options,
    );
    expect(expirationPlugin?.options).toEqual({
      maxEntries: 150,
      maxAgeSeconds: 30 * 24 * 60 * 60,
      purgeOnQuotaError: true,
    });
  });

  describe('navigate fast-fail timeout and broad 5xx offline fallback', () => {
    function createNavigateRequest(url: URL): Request {
      const request = new Request(url);
      Object.defineProperty(request, 'mode', {
        value: 'navigate',
        configurable: true,
      });
      return request;
    }

    function getNavigateHandler(): (ctx: {
      request: Request;
      url: URL;
    }) => Promise<Response> {
      const url = new URL('https://reader.example.com/');
      const request = createNavigateRequest(url);
      const navRoute = workerMocks.routes.find((route) =>
        route.match({ request, url }),
      );
      expect(navRoute).toBeDefined();
      return navRoute!.handler as (ctx: {
        request: Request;
        url: URL;
      }) => Promise<Response>;
    }

    function getDataHandler(): (ctx: {
      request: Request;
      url: URL;
    }) => Promise<Response> {
      const url = new URL('https://reader.example.com/__data.json');
      const dataRoute = workerMocks.routes.find((route) =>
        route.match({ request: new Request(url), url }),
      );
      expect(dataRoute).toBeDefined();
      return dataRoute!.handler as (ctx: {
        request: Request;
        url: URL;
      }) => Promise<Response>;
    }

    it('matches the 10 offline-capable route paths and rejects online-only routes', () => {
      for (const path of [
        '/',
        '/saved',
        '/history',
        '/search',
        '/feeds',
        '/digest',
        '/recovery',
        '/feeds/feed-123',
        '/articles/art-456',
        '/__data.json',
        '/articles/art-456/__data.json',
      ]) {
        expect(isOfflineCapableRoutePath(path), path).toBe(true);
      }

      for (const path of [
        '',
        '/login',
        '/settings',
        '/offline',
        '/api/articles',
        '/feeds/feed-123/extra',
        '/articles/art-456/extra',
        '/login/__data.json',
        '/settings/__data.json',
      ]) {
        expect(isOfflineCapableRoutePath(path), path).toBe(false);
      }
    });

    it('falls back to /offline after 5,000 ms on a stalled navigate request without modifying RequestInit', async () => {
      vi.useFakeTimers();
      try {
        const runNavigate = getNavigateHandler();
        let rejectFetch!: (reason?: unknown) => void;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
          () =>
            new Promise<Response>((_resolve, reject) => {
              rejectFetch = reject;
            }),
        );

        const url = new URL('https://reader.example.com/');
        const request = createNavigateRequest(url);
        let settled = false;
        const responsePromise = runNavigate({ request, url }).then((res) => {
          settled = true;
          return res;
        });

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy.mock.calls[0]).toEqual([request]);
        expect(vi.getTimerCount()).toBe(1);

        await vi.advanceTimersByTimeAsync(4_999);
        expect(settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        const response = await responsePromise;

        expect(settled).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        expect(workerMocks.matchPrecache).toHaveBeenCalledWith('/offline');
        expect(await response.text()).toBe('offline shell');

        // Late rejection after timeout must not cause an unhandled rejection.
        rejectFetch(new TypeError('Failed to fetch'));
        await Promise.resolve();
      } finally {
        vi.useRealTimers();
      }
    });

    it('clears the navigation timeout timer when fetch resolves promptly', async () => {
      vi.useFakeTimers();
      try {
        const runNavigate = getNavigateHandler();
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(
          new Response('<html>ok</html>', { status: 200 }),
        );

        const url = new URL('https://reader.example.com/');
        const response = await runNavigate({
          request: createNavigateRequest(url),
          url,
        });

        expect(response.status).toBe(200);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns Response.error() when navigate fails or times out and precache misses', async () => {
      workerMocks.matchPrecache.mockResolvedValue(undefined);
      const runNavigate = getNavigateHandler();
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(
        new TypeError('Failed to fetch'),
      );

      const url = new URL('https://reader.example.com/');
      const response = await runNavigate({
        request: createNavigateRequest(url),
        url,
      });

      expect(response.type).toBe('error');
    });

    it('serves /offline on 500, 502, 503, and 504 navigate responses for offline-capable routes and returns original 5xx on precache miss', async () => {
      const runNavigate = getNavigateHandler();
      const routes = [
        '/',
        '/saved',
        '/digest',
        '/articles/art-1',
        '/feeds/feed-1',
      ];
      for (const status of [500, 502, 503, 504]) {
        for (const pathname of routes) {
          workerMocks.matchPrecache.mockClear();
          vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(`Server error ${status}`, { status }),
          );

          const url = new URL(`https://reader.example.com${pathname}`);
          const response = await runNavigate({
            request: createNavigateRequest(url),
            url,
          });

          expect(workerMocks.matchPrecache).toHaveBeenCalledWith('/offline');
          expect(response.status).toBe(200);
          expect(await response.text()).toBe('offline shell');
        }
      }

      // If precache misses on 5xx, return the original 5xx response.
      workerMocks.matchPrecache.mockResolvedValueOnce(undefined);
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('Bad Gateway', { status: 502 }),
      );
      const url = new URL('https://reader.example.com/');
      const passthrough = await runNavigate({
        request: createNavigateRequest(url),
        url,
      });
      expect(passthrough.status).toBe(502);
      expect(await passthrough.text()).toBe('Bad Gateway');
    });

    it('passes through 500, 502, 503, and 504 navigate responses on /login and /settings', async () => {
      const runNavigate = getNavigateHandler();
      for (const pathname of ['/login', '/settings']) {
        for (const status of [500, 502, 503, 504]) {
          workerMocks.matchPrecache.mockClear();
          vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(`Server error ${status}`, { status }),
          );

          const url = new URL(`https://reader.example.com${pathname}`);
          const response = await runNavigate({
            request: createNavigateRequest(url),
            url,
          });

          expect(workerMocks.matchPrecache).not.toHaveBeenCalled();
          expect(response.status).toBe(status);
          expect(await response.text()).toBe(`Server error ${status}`);
        }
      }
    });

    it('passes through 401, 403, 404, and 302 navigate responses unchanged', async () => {
      const runNavigate = getNavigateHandler();
      for (const status of [302, 401, 403, 404]) {
        workerMocks.matchPrecache.mockClear();
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
          new Response(`Status ${status}`, { status }),
        );

        const url = new URL('https://reader.example.com/');
        const response = await runNavigate({
          request: createNavigateRequest(url),
          url,
        });

        expect(workerMocks.matchPrecache).not.toHaveBeenCalled();
        expect(response.status).toBe(status);
      }
    });

    it('returns synthetic offline devalue envelope on 500, 502, 503, and 504 /__data.json responses for offline-capable routes when active-scope is set', async () => {
      workerMocks.meta.set('active-scope', 'admin');
      const runDataHandler = getDataHandler();

      for (const status of [500, 502, 503, 504]) {
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
          new Response(`Server error ${status}`, { status }),
        );
        const url = new URL(
          'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
        );
        const response = await runDataHandler({
          request: new Request(url),
          url,
        });

        expect(response.status).toBe(200);
        expect(response.headers.get('Content-Type')).toBe('application/json');
        const payload = (await response.json()) as {
          type: string;
          nodes: Array<{ type: string; data?: unknown[] } | null>;
        };
        expect(payload.type).toBe('data');
        const errorFallbackLayout = devalue.unflatten(
          payload.nodes[0]!.data!,
        ) as Record<string, unknown>;
        expect(errorFallbackLayout).toMatchObject({
          userId: 'admin',
          offlineFallback: true,
        });
        expect('sessionId' in errorFallbackLayout).toBe(false);
        expect(devalue.unflatten(payload.nodes[1]!.data!)).toMatchObject({
          offlineFallback: true,
        });
      }
    });

    it('passes through 500, 502, 503, and 504 /__data.json responses on online-only routes or when no offline envelope is produced', async () => {
      workerMocks.meta.set('active-scope', 'admin');
      const runDataHandler = getDataHandler();

      for (const pathname of ['/login/__data.json', '/settings/__data.json']) {
        for (const status of [500, 502, 503, 504]) {
          vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(`Server error ${status}`, { status }),
          );
          const url = new URL(`https://reader.example.com${pathname}`);
          const response = await runDataHandler({
            request: new Request(url),
            url,
          });

          expect(response.status).toBe(status);
          expect(await response.text()).toBe(`Server error ${status}`);
        }
      }

      // Offline-capable route without active-scope returns original 5xx.
      workerMocks.meta.delete('active-scope');
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('Service Unavailable', { status: 503 }),
      );
      const url = new URL('https://reader.example.com/__data.json');
      const noScopeResponse = await runDataHandler({
        request: new Request(url),
        url,
      });
      expect(noScopeResponse.status).toBe(503);
      expect(await noScopeResponse.text()).toBe('Service Unavailable');
    });

    it('passes through HTTP 401 on /__data.json unchanged', async () => {
      workerMocks.meta.set('active-scope', 'admin');
      const runDataHandler = getDataHandler();
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('Unauthorized', { status: 401 }),
      );
      const url = new URL('https://reader.example.com/__data.json');
      const response = await runDataHandler({
        request: new Request(url),
        url,
      });
      expect(response.status).toBe(401);
      expect(await response.text()).toBe('Unauthorized');
    });
  });

  it('finishes Background Sync replay and posts FEED_ME_MAYBE_OUTBOX_RESULT without fetching external hero images', async () => {
    const t0 = 1_710_600_000_000;
    workerMocks.meta.set('active-scope', 'admin');
    workerMocks.meta.set('cache-version', 'v1');
    workerMocks.stores.get('outbox')!.set('mut-bg-1', {
      id: 'mut-bg-1',
      idempotencyKey: 'idem-bg-1',
      scope: 'admin',
      articleId: 'art-bg-1',
      type: 'read',
      dedupeKey: 'art-bg-1:read',
      sequence: 1,
      queuedAt: t0,
      attempts: 0,
      nextAttemptAt: t0,
      state: 'pending',
    });

    const postedMessages: unknown[] = [];
    const swClients = (
      self as unknown as { clients: { matchAll: ReturnType<typeof vi.fn> } }
    ).clients;
    swClients.matchAll.mockResolvedValueOnce([
      {
        postMessage: (message: unknown) => {
          postedMessages.push(message);
        },
      },
    ]);

    const originalCaches = globalThis.caches;
    const imageCachePut = vi.fn(async () => undefined);
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: {
        open: vi.fn(async () => ({
          keys: vi.fn(async () => []),
          put: imageCachePut,
        })),
      },
    });

    const requestedUrls: string[] = [];
    const fetchSpy = vi.fn<typeof fetch>(async (input) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      requestedUrls.push(url);
      if (url.endsWith('/api/interactions')) {
        return Response.json({
          success: true,
          operationId: 'op-bg-1',
          serverStateAt: t0 + 1_000,
          serverRevision: 1,
        });
      }
      if (url.endsWith('/api/offline/articles')) {
        return Response.json({
          articles: [
            {
              id: 'art-bg-1',
              url: 'https://example.com/art-bg-1',
              title: 'Background Sync Story',
              image_url: 'https://cdn.example.net/sw-hero.jpg',
            },
          ],
          savedArticles: [],
          digests: [],
          snapshotAt: t0 + 1_500,
          serverStateAt: t0 + 1_000,
          serverRevision: 1,
        });
      }
      throw new Error(`Unexpected SW fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    try {
      const syncListeners = workerMocks.listeners.get('sync') ?? [];
      expect(syncListeners.length).toBeGreaterThan(0);

      let syncPromise: Promise<unknown> | undefined;
      for (const listener of syncListeners) {
        listener({
          tag: 'feed-me-maybe-outbox-v1',
          waitUntil: (promise: Promise<unknown>) => {
            syncPromise = promise;
          },
        });
      }
      await syncPromise;

      expect(requestedUrls).toEqual([
        '/api/interactions',
        '/api/offline/articles',
      ]);
      expect(imageCachePut).not.toHaveBeenCalled();
      expect(postedMessages).toContainEqual(
        expect.objectContaining({
          type: 'FEED_ME_MAYBE_OUTBOX_RESULT',
          scope: 'admin',
        }),
      );
    } finally {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: originalCaches,
      });
    }
  });
});
