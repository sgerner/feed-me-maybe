import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveProps } from '#lib/test-utils/reactive-props.svelte.ts';
import type { CachedArticle, OfflineArticle } from '#lib/offline/types.ts';

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const offlineMocks = vi.hoisted(() => ({
  activateOfflineUser: vi.fn(async (_scope: string) => 'admin'),
  applyMutationToArticle: vi.fn((a) => a),
  cacheArticles: vi.fn(async () => undefined),
  cacheLayoutFeedSummary: vi.fn(async () => undefined),
  cancelScheduledOfflineArticleBodyRefresh: vi.fn(() => undefined),
  clearOfflinePrivateData: vi.fn(async () => undefined),
  clearPrivateCacheStorage: vi.fn(async () => undefined),
  clearReaderWebStorage: vi.fn(() => undefined),
  dismissBlockedOfflineMutations: vi.fn(async () => ({
    dismissed: 0,
    remaining: 0,
    refreshed: false,
  })),
  enqueueOfflineMutation: vi.fn(async () => undefined),
  getCachedArticleById: vi.fn(
    async (_scope: string, _id: string): Promise<CachedArticle | null> => null,
  ),
  getCachedArticles: vi.fn(async () => []),
  getCachedLayoutFeedSummary: vi.fn(async () => null),
  getClearGeneration: vi.fn(() => 0),
  getOfflineMutations: vi.fn(async () => []),
  getOfflineSyncStatus: vi.fn(async () => ({
    pendingCount: 0,
    state: 'idle' as const,
    needsSignIn: false,
    lastSyncedAt: null as number | null,
    nextAttemptAt: null as number | null,
    lastError: null as string | null,
  })),
  installOfflineSync: vi.fn(() => () => undefined),
  OFFLINE_OUTBOX_CHANGE_EVENT: 'feed-me-maybe:outbox-changed',
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT: 'feed-me-maybe:private-data-cleared',
  persistOfflineGlobalSettings: vi.fn(async () => undefined),
  reconcileCachedFeed: vi.fn(async () => undefined),
  replayOfflineMutations: vi.fn(async () => ({
    state: 'idle' as const,
    synced: 0,
    retried: 0,
    blocked: 0,
    conflicts: 0,
    remaining: 0,
    nextAttemptAt: null,
    lastError: null,
  })),
  retryBlockedOfflineMutations: vi.fn(async () => ({
    state: 'idle' as const,
    remaining: 0,
    retried: 0,
    blocked: 0,
    conflicts: 0,
    synced: 0,
    nextAttemptAt: null,
    lastError: null,
  })),
  scheduleOfflineArticleBodyRefresh: vi.fn(() => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/'),
    params: {},
    data: {
      userId: 'admin',
      sessionId: 'sess-live',
      feeds: [],
      pinnedSearches: [],
    } as Record<string, unknown>,
  },
  navigating: { to: null },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', () => ({
  FEED_DISCOVERY_TIMEOUT_MS: 30_000,
  DEFAULT_CSRF_FETCH_TIMEOUT_MS: 15_000,
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/feeds.ts', () => ({
  syncFeeds: vi.fn(async () => undefined),
}));
vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    ...offlineMocks,
  };
});
vi.mock('#lib/components/PWABanner.svelte', () => ({
  default: () => {},
}));
vi.mock('#lib/components/KeyboardShortcuts.svelte', () => ({
  default: () => {},
}));

import Layout from './+layout.svelte';

const layoutData = {
  userId: 'admin',
  sessionId: 'sess-live',
  feeds: [],
  totalFeeds: 0,
  pausedFeeds: 0,
  feedCategories: [],
  pinnedSearches: [],
  globalSettings: {
    articleOpenMode: 'app' as const,
    hideOnOpen: false,
  },
};

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private listeners = new Map<string, Array<(event: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(
    type: string,
    listener: (event: MessageEvent) => void,
  ): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  emit(type: string, payload: unknown): void {
    const event = { data: JSON.stringify(payload) } as MessageEvent;
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  close(): void {}
}

describe('+layout.svelte SSE article_updated targeted upgrades', () => {
  let domEnv: DomTestEnv;
  let originalEventSource: unknown;
  let originalFetch: typeof fetch;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    MockEventSource.instances = [];
    domEnv = setupDomTestEnv();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    originalEventSource = (globalThis as Record<string, unknown>).EventSource;
    (globalThis as Record<string, unknown>).EventSource = MockEventSource;
    (window as unknown as Record<string, unknown>).EventSource =
      MockEventSource;
    originalFetch = globalThis.fetch;
    fetchSpy = vi.fn(async () => Response.json({ ok: true }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
    domEnv.cleanup();
  });

  it('keeps one event stream open when layout data reloads', async () => {
    const props = createReactiveProps({
      data: layoutData as never,
      children: createRawSnippet(() => ({ render: () => '<div>Main</div>' })),
    });
    const component = mount(Layout, { target: domEnv.container, props });
    flushSync();
    await tick();

    props.data = { ...layoutData, totalFeeds: 1 } as never;
    flushSync();
    await tick();

    expect(MockEventSource.instances).toHaveLength(1);
    await unmount(component);
  });

  it('updates only the target cached article inline when article_updated includes content without triggering GET /api/offline/articles', async () => {
    const existingCached: CachedArticle = {
      key: 'admin\u0000art-inline-1',
      scope: 'admin',
      id: 'art-inline-1',
      feed_id: 'feed-1',
      url: 'https://example.com/inline-1',
      title: 'Inline Upgrade Story',
      summary: 'Short summary',
      content: '<p>Short RSS snippet</p>',
      body_origin: 'feed',
      read: false,
      saved: false,
      hidden: false,
      thumbs_up: false,
      thumbs_down: false,
      cacheVersion: 'v1',
      cachedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
    offlineMocks.getCachedArticleById.mockResolvedValueOnce(existingCached);

    const component = mount(Layout, {
      target: domEnv.container,
      props: {
        data: layoutData as never,
        children: createRawSnippet(() => ({
          render: () => '<div>Main</div>',
        })),
      },
    });
    flushSync();
    await tick();

    expect(MockEventSource.instances.length).toBeGreaterThan(0);
    const es = MockEventSource.instances[0];
    es.emit('article_updated', {
      articleId: 'art-inline-1',
      status: 'upgraded',
      upgraded: true,
      bodyOrigin: 'crawled',
      content: '<p>Full crawled article body</p>',
      imageUrl: 'https://example.com/hero.jpg',
    });

    await Promise.resolve();
    await Promise.resolve();
    await tick();

    expect(
      offlineMocks.scheduleOfflineArticleBodyRefresh,
    ).not.toHaveBeenCalled();
    expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(
      fetchSpy.mock.calls.some(([url]) =>
        String(url).includes('/api/offline/articles'),
      ),
    ).toBe(false);
    expect(offlineMocks.getCachedArticleById).toHaveBeenCalledWith(
      'admin',
      'art-inline-1',
    );
    expect(offlineMocks.cacheArticles).toHaveBeenCalledWith('admin', [
      expect.objectContaining({
        id: 'art-inline-1',
        content: '<p>Full crawled article body</p>',
        body_origin: 'crawled',
        image_url: 'https://example.com/hero.jpg',
      }),
    ]);

    await unmount(component);
  });

  it('fetches only the single upgraded article via POST /api/offline/articles when SSE payload omits content and never invokes GET /api/offline/articles', async () => {
    const serverArticle: OfflineArticle = {
      id: 'art-post-1',
      feed_id: 'feed-1',
      url: 'https://example.com/post-1',
      title: 'Large Crawled Story',
      summary: 'Summary',
      content: '<p>Full crawled body fetched via POST</p>',
      body_origin: 'crawled',
    };
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ articles: [serverArticle] }),
    );

    const component = mount(Layout, {
      target: domEnv.container,
      props: {
        data: layoutData as never,
        children: createRawSnippet(() => ({
          render: () => '<div>Main</div>',
        })),
      },
    });
    flushSync();
    await tick();

    const es = MockEventSource.instances[0];
    es.emit('article_updated', {
      articleId: 'art-post-1',
      status: 'upgraded',
      upgraded: true,
      bodyOrigin: 'crawled',
    });

    await vi.waitFor(() => {
      expect(offlineMocks.cacheArticles).toHaveBeenCalledWith('admin', [
        serverArticle,
      ]);
    });

    expect(
      offlineMocks.scheduleOfflineArticleBodyRefresh,
    ).not.toHaveBeenCalled();
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/offline/articles',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ ids: ['art-post-1'] }),
      }),
    );
    expect(
      fetchSpy.mock.calls.some(([url]) =>
        String(url).includes('/api/offline/articles'),
      ),
    ).toBe(false);

    await unmount(component);
  });

  it('falls back to single-ID POST /api/offline/articles when inline content arrives for an uncached article without triggering GET /api/offline/articles', async () => {
    const serverArticle: OfflineArticle = {
      id: 'art-uncached-1',
      feed_id: 'feed-1',
      url: 'https://example.com/uncached-1',
      title: 'Uncached Upgraded Story',
      summary: 'Summary',
      content: '<p>Crawled body</p>',
      body_origin: 'crawled',
    };
    offlineMocks.getCachedArticleById.mockResolvedValueOnce(null);
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ articles: [serverArticle] }),
    );

    const component = mount(Layout, {
      target: domEnv.container,
      props: {
        data: layoutData as never,
        children: createRawSnippet(() => ({
          render: () => '<div>Main</div>',
        })),
      },
    });
    flushSync();
    await tick();

    const es = MockEventSource.instances[0];
    es.emit('article_updated', {
      articleId: 'art-uncached-1',
      status: 'upgraded',
      upgraded: true,
      bodyOrigin: 'crawled',
      content: '<p>Crawled body</p>',
    });

    await vi.waitFor(() => {
      expect(offlineMocks.cacheArticles).toHaveBeenCalledWith('admin', [
        serverArticle,
      ]);
    });

    expect(
      offlineMocks.scheduleOfflineArticleBodyRefresh,
    ).not.toHaveBeenCalled();
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/offline/articles',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ ids: ['art-uncached-1'] }),
      }),
    );
    expect(
      fetchSpy.mock.calls.some(([url]) =>
        String(url).includes('/api/offline/articles'),
      ),
    ).toBe(false);

    await unmount(component);
  });
});
