import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveProps } from '#lib/test-utils/reactive-props.svelte.ts';
import {
  clearSessionExpired,
  markSessionExpired,
} from '#lib/client/session-auth.ts';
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
  closed = false;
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

  close(): void {
    this.closed = true;
  }
}

describe('+layout.svelte SSE article_updated targeted upgrades', () => {
  let domEnv: DomTestEnv;
  let originalEventSource: unknown;
  let originalFetch: typeof fetch;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    clearSessionExpired();
    MockEventSource.instances = [];
    pageState.page.url = new URL('http://localhost/');
    pageState.page.data = { ...layoutData };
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
    clearSessionExpired();
    (globalThis as Record<string, unknown>).EventSource = originalEventSource;
    (window as unknown as Record<string, unknown>).EventSource =
      originalEventSource;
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

  it('reopens EventSource automatically after clearSessionExpired() and delayed refreshOfflineStatus resolution', async () => {
    type OfflineSyncStatus = Awaited<
      ReturnType<typeof offlineMocks.getOfflineSyncStatus>
    >;
    let resolveStatus!: (status: OfflineSyncStatus) => void;
    const baseStatus: OfflineSyncStatus = {
      pendingCount: 0,
      state: 'idle',
      needsSignIn: false,
      lastSyncedAt: null,
      nextAttemptAt: null,
      lastError: null,
    };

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

    try {
      expect(MockEventSource.instances).toHaveLength(1);
      const initialStream = MockEventSource.instances[0]!;
      expect(initialStream.closed).toBe(false);

      // Delay offline status while session is expired and recovering.
      offlineMocks.getOfflineSyncStatus.mockImplementationOnce(() =>
        Promise.resolve({ ...baseStatus, needsSignIn: true }),
      );
      markSessionExpired();
      flushSync();
      await tick();

      expect(initialStream.closed).toBe(true);
      expect(MockEventSource.instances).toHaveLength(1);

      // First recovery attempt resolves with needsSignIn: true -> must stay closed.
      offlineMocks.getOfflineSyncStatus.mockImplementationOnce(
        () =>
          new Promise<OfflineSyncStatus>((resolve) => {
            resolveStatus = resolve;
          }),
      );
      clearSessionExpired();
      flushSync();
      await tick();

      // Still waiting on refreshOfflineStatus: syncNeedsSignIn is still true.
      expect(MockEventSource.instances).toHaveLength(1);

      resolveStatus({ ...baseStatus, needsSignIn: true });
      await Promise.resolve();
      await tick();
      expect(MockEventSource.instances).toHaveLength(1);

      // Next recovery resolves with needsSignIn: false after a delay -> reopens automatically.
      offlineMocks.getOfflineSyncStatus.mockImplementationOnce(
        () =>
          new Promise<OfflineSyncStatus>((resolve) => {
            resolveStatus = resolve;
          }),
      );
      clearSessionExpired();
      flushSync();
      await tick();
      expect(MockEventSource.instances).toHaveLength(1);

      resolveStatus({ ...baseStatus, needsSignIn: false });
      await vi.waitFor(() => {
        expect(MockEventSource.instances).toHaveLength(2);
      });
      expect(MockEventSource.instances[1]!.url).toBe('/api/events');
      expect(MockEventSource.instances[1]!.closed).toBe(false);
    } finally {
      await unmount(component);
    }
  });

  it('reopens a disconnected EventSource on window focus and clears stale reconnect timers', async () => {
    vi.useFakeTimers();
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    fetchSpy.mockResolvedValue(new Response(null, { status: 503 }));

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

    try {
      expect(MockEventSource.instances).toHaveLength(1);
      const initialStream = MockEventSource.instances[0]!;

      // Focusing while already connected must leave the existing stream untouched.
      window.dispatchEvent(new Event('focus'));
      flushSync();
      await tick();
      expect(MockEventSource.instances).toHaveLength(1);
      expect(initialStream.closed).toBe(false);

      // Simulate a transient disconnect that schedules a backoff reconnect timer.
      initialStream.onerror?.(new Event('error'));
      await Promise.resolve();
      await Promise.resolve();
      await tick();
      expect(initialStream.closed).toBe(true);
      expect(MockEventSource.instances).toHaveLength(1);

      // Focusing the window reconnects immediately instead of waiting for backoff.
      window.dispatchEvent(new Event('focus'));
      flushSync();
      await tick();
      expect(MockEventSource.instances).toHaveLength(2);
      const reconnectedStream = MockEventSource.instances[1]!;
      expect(reconnectedStream.closed).toBe(false);

      // Advancing past the old backoff window must not create a duplicate connection.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(MockEventSource.instances).toHaveLength(2);
    } finally {
      consoleErrorSpy.mockRestore();
      vi.useRealTimers();
      await unmount(component);
    }
  });

  it('does not reconnect on recovery or focus while offline, in Data Saver mode, or logged out', async () => {
    const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      'onLine',
    );
    const originalConnectionDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      'connection',
    );
    let online = true;
    let saveData = false;
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => online,
    });
    Object.defineProperty(navigator, 'connection', {
      configurable: true,
      get: () => ({ saveData }),
    });

    const props = createReactiveProps({
      data: layoutData as never,
      children: createRawSnippet(() => ({
        render: () => '<div>Main</div>',
      })),
    });
    const component = mount(Layout, { target: domEnv.container, props });
    flushSync();
    await tick();

    try {
      expect(MockEventSource.instances).toHaveLength(1);

      // Offline mode: expire, go offline, recover, and focus -> must not open a stream.
      markSessionExpired();
      flushSync();
      await tick();
      expect(MockEventSource.instances[0]!.closed).toBe(true);

      online = false;
      window.dispatchEvent(new Event('offline'));
      clearSessionExpired();
      flushSync();
      await tick();
      window.dispatchEvent(new Event('focus'));
      flushSync();
      await tick();
      expect(MockEventSource.instances).toHaveLength(1);

      // Data Saver mode: return online with saveData enabled -> must not open EventSource.
      saveData = true;
      online = true;
      fetchSpy.mockResolvedValue(new Response(null, { status: 204 }));
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await tick();
      expect(MockEventSource.instances).toHaveLength(1);

      // Disable Data Saver, then enter unauthenticated route (/login -> showAppShell = false).
      saveData = false;
      pageState.page.url = new URL('http://localhost/login');
      props.data = { ...layoutData, sessionId: undefined } as never;
      flushSync();
      await tick();

      markSessionExpired();
      flushSync();
      await tick();
      clearSessionExpired();
      flushSync();
      await tick();
      window.dispatchEvent(new Event('focus'));
      flushSync();
      await tick();
      expect(MockEventSource.instances).toHaveLength(1);
    } finally {
      if (originalOnLineDescriptor) {
        Object.defineProperty(navigator, 'onLine', originalOnLineDescriptor);
      } else {
        delete (navigator as unknown as Record<string, unknown>).onLine;
      }
      if (originalConnectionDescriptor) {
        Object.defineProperty(
          navigator,
          'connection',
          originalConnectionDescriptor,
        );
      } else {
        delete (navigator as unknown as Record<string, unknown>).connection;
      }
      await unmount(component);
    }
  });
});
