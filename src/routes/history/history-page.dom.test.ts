import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import type { OfflineArticle } from '#lib/offline/index.ts';

const memory = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>();
  const meta = new Map<string, string | number>();
  const keyFor = (_store: string, record: unknown) => {
    const value = record as { key?: string; id?: string };
    return value.key ?? value.id ?? '';
  };

  for (const name of ['articles', 'digests', 'outbox']) {
    stores.set(name, new Map());
  }

  return {
    stores,
    meta,
    reset() {
      for (const records of stores.values()) records.clear();
      meta.clear();
    },
    normalizeOfflineScope: (scope: string) => scope.trim(),
    scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
    async getAllRecords(name: string) {
      return [...(stores.get(name)?.values() ?? [])];
    },
    async getMetaValue(key: string) {
      return meta.get(key);
    },
    async putMetaValue(key: string, value: string | number) {
      meta.set(key, value);
    },
    async clearOfflineStores() {
      for (const records of stores.values()) records.clear();
      meta.clear();
    },
    async putRecords(name: string, records: unknown[]) {
      const store = stores.get(name)!;
      for (const record of records) store.set(keyFor(name, record), record);
    },
    async replaceRecords(name: string, records: unknown[], removed: string[]) {
      const store = stores.get(name)!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(name, record), record);
    },
    async settleOutboxReplay() {},
  };
});

const navMocks = vi.hoisted(() => ({
  beforeNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/history'),
    data: {
      sessionId: 'sess-1',
      userId: 'reader',
      feeds: [],
      totalFeeds: 2,
      pausedFeeds: 1,
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: true,
      },
    } as Record<string, unknown>,
  },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/offline/db.ts', () => memory);
vi.mock('#lib/offline/db', () => memory);

import { executeArticleTriage } from '#lib/client/triage.ts';
import {
  activateOfflineUser,
  cacheHistoryArticles,
  cacheOfflineSnapshot,
  clearOfflinePrivateData,
  enqueueOfflineMutation,
  getCachedHistoryArticles,
} from '#lib/offline/index.ts';
import HistoryPage from './+page.svelte';

function createStorageMock(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('/history +page.svelte pagination, offline shelf fallback, sign-out clear, and reader offline triage', () => {
  let env: DomTestEnv;
  let mainEl: HTMLElement;
  let mounted: Record<string, unknown> | null = null;
  let triggerSentinelIntersect: (() => void) | null = null;

  beforeEach(async () => {
    memory.reset();
    triggerSentinelIntersect = null;
    env = setupDomTestEnv();
    Object.defineProperty(env.window, 'location', {
      value: new URL('http://localhost/history'),
      configurable: true,
    });
    mainEl = env.document.createElement('main');
    mainEl.id = 'main-content';
    Object.defineProperty(mainEl, 'scrollTop', {
      value: 0,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(mainEl, 'clientHeight', {
      value: 800,
      configurable: true,
    });
    Object.defineProperty(mainEl, 'scrollHeight', {
      value: 1000,
      configurable: true,
    });
    env.container.appendChild(mainEl);
    vi.stubGlobal('localStorage', createStorageMock());
    vi.stubGlobal('sessionStorage', createStorageMock());
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private cb: IntersectionObserverCallback;
        constructor(cb: IntersectionObserverCallback) {
          this.cb = cb;
          triggerSentinelIntersect = () => {
            this.cb(
              [{ isIntersecting: true } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver,
            );
          };
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    pageState.page.url = new URL('http://localhost/history');
    pageState.page.data = {
      sessionId: 'sess-1',
      userId: 'reader',
      feeds: [],
      totalFeeds: 2,
      pausedFeeds: 1,
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: true,
      },
    };
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    await activateOfflineUser('reader');
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    env.cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('keeps hide_on_open and paused-feed reads on page 2+, decrements count for pending local dismissals, ignores synthetic offline fallbacks, and clears on sign-out', async () => {
    await enqueueOfflineMutation('reader', {
      articleId: 'p2-pending-unread',
      type: 'unread',
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'p2-pending-reject',
      type: 'thumbs_down',
    });

    pageState.page.url = new URL('http://localhost/history?category=Tech');
    const fetchMock = vi.fn(async () =>
      Response.json({
        articles: [
          {
            id: 'p2-auto-hidden',
            url: 'https://example.com/p2-auto',
            title: 'Page 2 Auto-Hidden Read',
            feed_id: 'feed-1',
            feed_title: 'Active Feed',
            feed_enabled: true,
            read: true,
            read_at: 8_000,
            hidden: true,
            hide_on_open: true,
          },
          {
            id: 'p2-paused-feed',
            url: 'https://example.com/p2-paused',
            title: 'Page 2 Paused Feed Read',
            feed_id: 'feed-2',
            feed_title: 'Paused Feed',
            feed_enabled: false,
            read: true,
            read_at: 7_500,
            hidden: false,
          },
          {
            id: 'p2-pending-unread',
            url: 'https://example.com/p2-unread',
            title: 'Page 2 Marked Unread Locally',
            feed_id: 'feed-1',
            feed_title: 'Active Feed',
            feed_enabled: true,
            read: true,
            read_at: 7_000,
            hidden: false,
          },
          {
            id: 'p2-pending-reject',
            url: 'https://example.com/p2-reject',
            title: 'Page 2 Rejected Locally',
            feed_id: 'feed-1',
            feed_title: 'Active Feed',
            feed_enabled: true,
            read: true,
            read_at: 6_500,
            hidden: false,
          },
        ],
        page: 2,
        hasMore: false,
        nextCursor: null,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const reactiveData = createReactiveBox({
      articles: [
        {
          id: 'p1-read',
          url: 'https://example.com/p1-read',
          title: 'Page 1 Read Story',
          feed_id: 'feed-1',
          feed_title: 'Active Feed',
          feed_enabled: true,
          read: true,
          read_at: 9_000,
          hidden: true,
          hide_on_open: true,
        },
      ],
      page: 1,
      totalPages: 2,
      totalArticles: 5,
      initialHasMore: true,
      nextCursor: 'cursor-page-2' as string | null,
      snapshotAt: 1_727_000_000_000,
      snapshotRevision: 10,
      offlineFallback: false,
    });

    mounted = mount(HistoryPage, {
      target: mainEl,
      props: {
        get data() {
          return reactiveData.current;
        },
      },
    });
    flushSync();

    expect(env.container.textContent).toContain('5 read stories.');
    expect(env.container.textContent).toContain('Page 1 Read Story');

    // Trigger page 2 infinite scroll via sentinel IntersectionObserver
    expect(triggerSentinelIntersect).toBeTypeOf('function');
    triggerSentinelIntersect!();
    flushSync();
    await tick();

    await vi.waitFor(() => {
      expect(env.container.textContent).toContain('Page 2 Auto-Hidden Read');
      expect(env.container.textContent).toContain('Page 2 Paused Feed Read');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requestedUrl = new URL(
      String((fetchMock.mock.calls[0] as unknown[])[0]),
    );
    expect(requestedUrl.searchParams.get('history')).toBe('1');
    expect(requestedUrl.searchParams.has('category')).toBe(false);
    expect(env.container.textContent).not.toContain(
      'Page 2 Marked Unread Locally',
    );
    expect(env.container.textContent).not.toContain('Page 2 Rejected Locally');
    // 5 initial - 2 filtered out on page 2 = 3 read stories
    expect(env.container.textContent).toContain('3 read stories.');

    // Synthetic offline fallback from service worker must NOT wipe rendered cards or count
    vi.stubGlobal('navigator', { onLine: false });
    reactiveData.current = {
      articles: [],
      page: 1,
      totalPages: 1,
      totalArticles: 0,
      initialHasMore: false,
      nextCursor: null,
      snapshotAt: 0,
      snapshotRevision: 0,
      offlineFallback: true,
    };
    flushSync();
    await tick();

    expect(env.container.textContent).toContain('Page 1 Read Story');
    expect(env.container.textContent).toContain('Page 2 Auto-Hidden Read');
    expect(env.container.textContent).toContain('Page 2 Paused Feed Read');
    expect(env.container.textContent).toContain('3 read stories.');

    // Sign-out clears private offline data and dispatches OFFLINE_PRIVATE_DATA_CLEARED_EVENT -> clears live/cached state immediately
    await clearOfflinePrivateData();
    flushSync();
    await tick();

    expect(env.container.textContent).toContain('0 read stories.');
    expect(env.container.textContent).not.toContain('Page 1 Read Story');
    expect(env.container.textContent).toContain('No reading history yet');
  });

  it('hydrates up to 50 cached read stories with the offline shelf toast when opening /history offline and retains reader offline read/unsave stories', async () => {
    // Seed 52 cached history stories -> bounded to 50
    await cacheHistoryArticles(
      'reader',
      Array.from({ length: 52 }, (_, idx) => ({
        id: `cached-hist-${idx + 1}`,
        url: `https://example.com/ch-${idx + 1}`,
        title: `Cached History Story ${idx + 1}`,
        feed_id: idx % 2 === 0 ? 'feed-1' : 'feed-paused',
        feed_title: idx % 2 === 0 ? 'Active Feed' : 'Paused Feed',
        feed_enabled: idx % 2 === 0,
        read: true,
        read_at: 100_000 - idx * 100,
        hidden: idx % 2 === 0,
        hide_on_open: idx % 2 === 0,
      })),
    );

    // Also simulate reader offline bookmark removal on a read story not previously in cache
    vi.stubGlobal('navigator', { onLine: false });
    pageState.page.data = {
      ...pageState.page.data,
      sessionId: 'offline',
      offlineFallback: true,
    };
    await executeArticleTriage({
      articleId: 'reader-unsaved-offline',
      action: 'unsave',
      scope: 'reader',
      cacheSnapshot: {
        id: 'reader-unsaved-offline',
        url: 'https://example.com/reader-unsaved',
        title: 'Reader Unsaved Read Story',
        content: '<p>Full reader article HTML</p>',
        body_origin: 'crawled',
        read: true,
        read_at: 200_000,
        saved: false,
        hidden: true,
        hide_on_open: true,
        history_cached: true,
      },
    });
    // Clear the queued-action toast before mounting /history so we isolate the offline shelf toast
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }

    // Confirm trimArticles retains 50 newest history items including reader-unsaved-offline
    await cacheOfflineSnapshot('reader', {
      snapshotAt: 1_727_500_000_000,
      articles: [],
      savedArticles: [],
    });
    const retainedHistory = await getCachedHistoryArticles('reader');
    expect(retainedHistory).toHaveLength(50);
    expect(retainedHistory[0]?.id).toBe('reader-unsaved-offline');

    mounted = mount(HistoryPage, {
      target: mainEl,
      props: {
        data: {
          articles: [],
          page: 1,
          totalPages: 1,
          totalArticles: 0,
          initialHasMore: false,
          nextCursor: null,
          snapshotAt: 0,
          offlineFallback: true,
        },
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(env.container.textContent).toContain('50 read stories.');
      expect(env.container.textContent).toContain('Reader Unsaved Read Story');
    });
    expect(
      getToasts().some(
        (toast) => toast.message === 'Showing your saved offline reading shelf',
      ),
    ).toBe(true);
  });

  it('keeps cached read stories and counts intact and re-hydrates newly read items across repeat offline visits', async () => {
    await cacheHistoryArticles('reader', [
      {
        id: 'hist-initial-1',
        url: 'https://example.com/hist-1',
        title: 'Initial Cached Read 1',
        feed_id: 'feed-1',
        feed_title: 'Systems Weekly',
        feed_enabled: true,
        read: true,
        read_at: 50_000,
        hidden: false,
      },
      {
        id: 'hist-initial-2',
        url: 'https://example.com/hist-2',
        title: 'Initial Cached Read 2',
        feed_id: 'feed-1',
        feed_title: 'Systems Weekly',
        feed_enabled: true,
        read: true,
        read_at: 40_000,
        hidden: false,
      },
    ]);

    vi.stubGlobal('navigator', { onLine: false });
    pageState.page.data = {
      ...pageState.page.data,
      sessionId: 'offline',
      offlineFallback: true,
    };

    const reactiveData = createReactiveBox({
      articles: [] as OfflineArticle[],
      page: 1,
      totalPages: 1,
      totalArticles: 0,
      initialHasMore: false,
      nextCursor: null as string | null,
      snapshotAt: 0,
      offlineFallback: true,
    });

    mounted = mount(HistoryPage, {
      target: mainEl,
      props: {
        get data() {
          return reactiveData.current;
        },
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(env.container.textContent).toContain('2 read stories.');
      expect(env.container.textContent).toContain('Initial Cached Read 1');
      expect(env.container.textContent).toContain('Initial Cached Read 2');
    });

    // Reader marks another story read offline, then re-visits /history (new synthetic fallback delivery)
    await cacheHistoryArticles('reader', [
      {
        id: 'hist-repeat-3',
        url: 'https://example.com/hist-3',
        title: 'Newly Read Offline Story 3',
        feed_id: 'feed-1',
        feed_title: 'Systems Weekly',
        feed_enabled: true,
        read: true,
        read_at: 60_000,
        hidden: false,
      },
    ]);

    reactiveData.current = {
      articles: [],
      page: 1,
      totalPages: 1,
      totalArticles: 0,
      initialHasMore: false,
      nextCursor: null,
      snapshotAt: 0,
      offlineFallback: true,
    };
    flushSync();

    // Existing shelf must not flash to 0 during repeat offline fallback delivery
    expect(env.container.textContent).toContain('Initial Cached Read 1');

    await vi.waitFor(() => {
      expect(env.container.textContent).toContain('3 read stories.');
      expect(env.container.textContent).toContain('Newly Read Offline Story 3');
      expect(env.container.textContent).toContain('Initial Cached Read 1');
      expect(env.container.textContent).toContain('Initial Cached Read 2');
    });
  });
});
