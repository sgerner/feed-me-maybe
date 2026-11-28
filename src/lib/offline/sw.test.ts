import * as devalue from 'devalue';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const workerMocks = vi.hoisted(() => {
  type RouteEntry = {
    match: (ctx: { request: Request; url: URL }) => boolean;
    handler: (ctx: { request: Request; url: URL }) => Promise<Response>;
    method?: string;
  };

  const routes: RouteEntry[] = [];
  const meta = new Map<string, string | number>();

  const selfGlobal = Object.assign(globalThis, {
    __WB_MANIFEST: [],
    location: new URL('https://reader.example.com/'),
    clients: {
      matchAll: vi.fn(async () => []),
    },
    addEventListener: vi.fn(),
  });
  Object.defineProperty(globalThis, 'self', {
    value: selfGlobal,
    configurable: true,
    writable: true,
  });

  return {
    routes,
    meta,
    reset() {
      meta.clear();
    },
  };
});

vi.mock('@vite-pwa/workbox-swkit/core', () => ({
  clientsClaim: vi.fn(),
  setCacheNameDetails: vi.fn(),
}));
vi.mock('@vite-pwa/workbox-swkit/cacheable-response', () => ({
  CacheableResponsePlugin: class {},
}));
vi.mock('@vite-pwa/workbox-swkit/expiration', () => ({
  ExpirationPlugin: class {},
}));
vi.mock('@vite-pwa/workbox-swkit/precaching', () => ({
  cleanupOutdatedCaches: vi.fn(),
  matchPrecache: vi.fn(async () => new Response('offline shell')),
  precacheAndRoute: vi.fn(),
}));
vi.mock('@vite-pwa/workbox-swkit/strategies', () => ({
  CacheFirst: class {},
}));
vi.mock('@vite-pwa/workbox-swkit/routing', () => ({
  registerRoute: vi.fn(
    (
      match: (ctx: { request: Request; url: URL }) => boolean,
      handler: (ctx: { request: Request; url: URL }) => Promise<Response>,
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

import { buildOfflineSvelteKitDataResponse } from '../../sw';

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

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Unauthorized', { status: 401 })),
    );
    const unauthorized = await dataRoute!.handler({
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
    const fallback = await dataRoute!.handler({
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
});
