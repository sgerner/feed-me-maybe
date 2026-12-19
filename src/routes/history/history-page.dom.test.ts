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
    async getMetaValues(keys: readonly string[]) {
      return new Map(keys.map((key) => [key, meta.get(key)]));
    },
    async putMetaValue(key: string, value: string | number) {
      meta.set(key, value);
    },
    async putMetaValues(
      entries: ReadonlyArray<readonly [string, string | number]>,
    ) {
      for (const [key, value] of entries) meta.set(key, value);
    },
    async updateMetaValues<T>(
      readKeys: readonly string[],
      compute: (values: ReadonlyMap<string, string | number | undefined>) => {
        writes?: ReadonlyArray<readonly [string, string | number]>;
        result: T;
      },
    ) {
      const snapshot = new Map(readKeys.map((key) => [key, meta.get(key)]));
      const { writes, result } = compute(snapshot);
      if (writes) {
        for (const [key, value] of writes) meta.set(key, value);
      }
      return result;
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
    async commitOutboxBatch(
      records: unknown[],
      removed: string[],
      sequenceKey: string,
      nextSequence: number,
    ) {
      const store = stores.get('outbox')!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor('outbox', record), record);
      meta.set(sequenceKey, nextSequence);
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
vi.mock('#lib/offline/db.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/db.ts')>();
  return Object.assign(memory, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});
vi.mock('#lib/offline/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/db.ts')>();
  return Object.assign(memory, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});

import {
  clearSessionExpired,
  isSessionExpired,
} from '#lib/client/session-auth.ts';
import { executeArticleTriage } from '#lib/client/triage.ts';
import {
  activateOfflineUser,
  cacheHistoryArticles,
  cacheOfflineSnapshot,
  clearOfflinePrivateData,
  enqueueOfflineMutation,
  getCachedHistoryArticles,
  waitForInFlightOnlineSaves,
} from '#lib/offline/index.ts';
import HistoryPage from './+page.svelte';
import SavedPage from '../saved/+page.svelte';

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
        }
        observe(el: Element) {
          if (!(el as HTMLElement)?.dataset?.articleId) {
            triggerSentinelIntersect = () => {
              this.cb(
                [
                  {
                    isIntersecting: true,
                    target: el,
                  } as IntersectionObserverEntry,
                ],
                this as unknown as IntersectionObserver,
              );
            };
          }
        }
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
    clearSessionExpired();
    await activateOfflineUser('reader');
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    await waitForInFlightOnlineSaves('reader');
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    clearSessionExpired();
    await clearOfflinePrivateData();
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

  it('retains page 2+ cards and active button focus across Like, Save, SSE count invalidations, and OFFLINE_ARTICLES_CHANGED_EVENT on /history and /saved', async () => {
    csrfMocks.fetchWithCsrf.mockImplementation(
      async (_url: string, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body ?? '{}')) as {
          action?: string;
        };
        const action = payload.action;
        return Response.json({
          operationId: `op-${action}`,
          serverRevision: 12,
          serverStateAt: 1_727_000_005_000,
          changes: [
            {
              changed: true,
              createdAt: 1_727_000_005_000,
              after: {
                read: true,
                saved: action === 'unsave' ? false : true,
                hidden: false,
                thumbsUp: action === 'thumbs_up',
                thumbsDown: false,
              },
            },
          ],
        });
      },
    );

    const historyPage1 = Array.from({ length: 25 }, (_, i) => ({
      id: `hist-p1-${i + 1}`,
      url: `https://example.com/hist-p1-${i + 1}`,
      title: `History Page 1 Story ${i + 1}`,
      feed_id: 'feed-1',
      feed_title: 'Active Feed',
      feed_enabled: true,
      read: true,
      saved: false,
      thumbs_up: false,
      read_at: 50_000 - i * 10,
      hidden: false,
    }));

    const fetchMock = vi.fn(async () =>
      Response.json({
        articles: [
          {
            id: 'hist-p2-1',
            url: 'https://example.com/hist-p2-1',
            title: 'History Page 2 Story 1',
            feed_id: 'feed-1',
            feed_title: 'Active Feed',
            feed_enabled: true,
            read: true,
            saved: false,
            thumbs_up: false,
            read_at: 20_000,
            hidden: false,
          },
        ],
        page: 2,
        hasMore: false,
        nextCursor: null,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const historyData = createReactiveBox({
      articles: historyPage1,
      page: 1,
      totalPages: 2,
      totalArticles: 26,
      initialHasMore: true,
      nextCursor: 'cursor-hist-p2' as string | null,
      snapshotAt: 1_727_000_000_000,
      snapshotRevision: 11,
      offlineFallback: false,
    });

    mounted = mount(HistoryPage, {
      target: mainEl,
      props: {
        get data() {
          return historyData.current;
        },
      },
    });
    flushSync();
    await tick();

    expect(env.container.textContent).toContain('26 read stories.');

    // Load page 2
    triggerSentinelIntersect!();
    flushSync();
    await vi.waitFor(() => {
      expect(env.container.querySelector('#article-hist-p2-1')).toBeTruthy();
    });

    // Focus and click Like on page 2 card; simulate layout app:reader-counts refresh + SSE new_articles refresh
    const p2Card = env.container.querySelector('#article-hist-p2-1')!;
    const p2LikeBtn = p2Card.querySelector(
      'button[aria-label="Like History Page 2 Story 1"]',
    ) as HTMLButtonElement;
    p2LikeBtn.focus();
    expect(env.document.activeElement).toBe(p2LikeBtn);
    p2LikeBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(navMocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    });
    // Simulate layout data replacement caused by invalidate('app:reader-counts') and SSE new_articles
    pageState.page.data = {
      ...pageState.page.data,
      totalUnread: 14,
    };
    flushSync();
    await tick();

    expect(env.container.querySelector('#article-hist-p2-1')).toBeTruthy();
    expect(env.document.activeElement).toBe(p2LikeBtn);

    // Focus and click Save on page 2 card
    const p2SaveBtn = p2Card.querySelector(
      'button[aria-label="Save History Page 2 Story 1"]',
    ) as HTMLButtonElement;
    p2SaveBtn.focus();
    p2SaveBtn.click();
    flushSync();
    await tick();
    pageState.page.data = {
      ...pageState.page.data,
      savedCount: 1,
    };
    flushSync();
    await tick();

    expect(env.container.querySelector('#article-hist-p2-1')).toBeTruthy();
    expect(env.document.activeElement).toBe(p2SaveBtn);
    expect(env.container.textContent).toContain('26 read stories.');

    // Offline mutation on /history reconciles header story count via OFFLINE_ARTICLES_CHANGED_EVENT
    await enqueueOfflineMutation('reader', {
      articleId: 'hist-p2-1',
      type: 'unread',
    });
    flushSync();
    await vi.waitFor(() => {
      expect(env.container.textContent).toContain('25 read stories.');
      expect(env.container.querySelector('#article-hist-p2-1')).toBeNull();
    });

    await unmount(mounted);
    mounted = null;
    mainEl.innerHTML = '';
    navMocks.invalidate.mockClear();

    // Now verify /saved retains page 2+ cards and active button focus across Like & SSE, and does not resurrect unsaved solo cards
    pageState.page.url = new URL('http://localhost/saved');
    const savedPage1 = Array.from({ length: 25 }, (_, i) => ({
      id: `saved-p1-${i + 1}`,
      url: `https://example.com/saved-p1-${i + 1}`,
      title: `Saved Page 1 Story ${i + 1}`,
      feed_id: 'feed-1',
      feed_title: 'Active Feed',
      feed_enabled: true,
      read: false,
      saved: true,
      thumbs_up: false,
      hidden: false,
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          articles: [
            {
              id: 'saved-p2-1',
              url: 'https://example.com/saved-p2-1',
              title: 'Saved Page 2 Story 1',
              feed_id: 'feed-1',
              feed_title: 'Active Feed',
              feed_enabled: true,
              read: false,
              saved: true,
              thumbs_up: false,
              hidden: false,
            },
          ],
          page: 2,
          hasMore: false,
          nextCursor: null,
        }),
      ),
    );

    const savedData = createReactiveBox({
      articles: savedPage1,
      page: 1,
      totalPages: 2,
      totalArticles: 26,
      initialHasMore: true,
      nextCursor: 'cursor-saved-p2' as string | null,
      snapshotAt: 1_727_000_010_000,
      snapshotRevision: 15,
      serverStateAt: 1_727_000_010_000,
      offlineFallback: false,
    });

    mounted = mount(SavedPage, {
      target: mainEl,
      props: {
        get data() {
          return savedData.current;
        },
      },
    });
    flushSync();
    await vi.waitFor(() => {
      expect(env.container.querySelector('#article-saved-p1-1')).toBeTruthy();
    });

    triggerSentinelIntersect!();
    flushSync();
    await vi.waitFor(() => {
      expect(env.container.querySelector('#article-saved-p2-1')).toBeTruthy();
    });

    const savedP2Card = env.container.querySelector('#article-saved-p2-1')!;
    const savedP2LikeBtn = savedP2Card.querySelector(
      'button[aria-label="Like Saved Page 2 Story 1"]',
    ) as HTMLButtonElement;
    savedP2LikeBtn.focus();
    savedP2LikeBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(navMocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    });
    // Simulate SSE new_articles layout count refresh
    pageState.page.data = {
      ...pageState.page.data,
      totalUnread: 20,
    };
    flushSync();
    await tick();

    expect(env.container.querySelector('#article-saved-p2-1')).toBeTruthy();
    expect(env.document.activeElement).toBe(savedP2LikeBtn);
  });

  it('focuses named emptyState region, and does not resurrect an unsaved solo server card on OFFLINE_ARTICLES_CHANGED_EVENT', async () => {
    pageState.page.url = new URL('http://localhost/saved');
    csrfMocks.fetchWithCsrf.mockImplementation(async () =>
      Response.json({
        operationId: 'op-unsave-solo',
        serverRevision: 19,
        serverStateAt: 1_727_000_025_000,
        changes: [
          {
            changed: true,
            createdAt: 1_727_000_025_000,
            after: {
              read: false,
              saved: false,
              hidden: false,
              thumbsUp: false,
              thumbsDown: false,
            },
          },
        ],
      }),
    );

    mounted = mount(SavedPage, {
      target: mainEl,
      props: {
        data: {
          articles: [
            {
              id: 'saved-solo-1',
              url: 'https://example.com/saved-solo-1',
              title: 'Solo Saved Story',
              feed_id: 'feed-1',
              feed_title: 'Active Feed',
              feed_enabled: true,
              read: false,
              saved: true,
              thumbs_up: false,
              hidden: false,
            },
          ],
          page: 1,
          totalPages: 1,
          totalArticles: 1,
          initialHasMore: false,
          nextCursor: null,
          snapshotAt: 1_727_000_020_000,
          snapshotRevision: 18,
          serverStateAt: 1_727_000_020_000,
          offlineFallback: false,
        },
      },
    });
    flushSync();
    await vi.waitFor(() => {
      expect(memory.stores.get('articles')?.size).toBe(1);
    });

    const soloUnsaveBtn = env.container.querySelector(
      'button[aria-label="Save Solo Saved Story"][aria-pressed="true"]',
    ) as HTMLButtonElement;
    soloUnsaveBtn.focus();
    soloUnsaveBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(env.container.querySelector('#article-saved-solo-1')).toBeNull();
      const emptyRegion = env.container.querySelector('[role="region"]');
      expect(emptyRegion).toBeTruthy();
      expect(env.document.activeElement).toBe(emptyRegion);
    });

    // Dispatching OFFLINE_ARTICLES_CHANGED_EVENT must not resurrect the unsaved card or double-decrement savedCount
    env.window.dispatchEvent(
      new env.window.Event('feed-me-maybe:offline-articles-changed'),
    );
    flushSync();
    await tick();
    expect(env.container.querySelector('#article-saved-solo-1')).toBeNull();
  });

  it('navigates on feed, category, date range, and sort changes, forwards filters on load more, and confirms clear while preserving saved stories', async () => {
    pageState.page.data = {
      ...pageState.page.data,
      feeds: [
        {
          id: 'feed-tech',
          title: 'The Verge',
          url: 'https://theverge.com/rss',
          category: 'Tech',
        },
        {
          id: 'feed-design',
          title: 'CSS-Tricks',
          url: 'https://css-tricks.com/feed',
          category: 'Design',
        },
      ],
      feedCategories: ['Design', 'Tech'],
    };

    const unsavedArticle: OfflineArticle & { read_at: number } = {
      id: 'hist-unsaved-1',
      url: 'https://theverge.com/1',
      title: 'Unsaved Read Story',
      feed_id: 'feed-tech',
      feed_title: 'The Verge',
      feed_category: 'Tech',
      feed_enabled: true,
      read: true,
      read_at: 2_000,
      saved: false,
      thumbs_up: false,
      hidden: false,
    };
    const savedArticle: OfflineArticle & { read_at: number } = {
      id: 'hist-saved-1',
      url: 'https://css-tricks.com/1',
      title: 'Saved Read Story',
      feed_id: 'feed-design',
      feed_title: 'CSS-Tricks',
      feed_category: 'Design',
      feed_enabled: true,
      read: true,
      read_at: 3_000,
      saved: true,
      thumbs_up: false,
      hidden: false,
    };

    await cacheHistoryArticles('reader', [unsavedArticle, savedArticle]);

    const fetchMock = vi.fn(async () =>
      Response.json({
        articles: [],
        hasMore: false,
        nextCursor: null,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const reactiveData = createReactiveBox({
      articles: [savedArticle, unsavedArticle],
      page: 1,
      totalPages: 2,
      totalArticles: 2,
      initialHasMore: true,
      nextCursor: 'cursor-oldest-2' as string | null,
      snapshotAt: 10_000,
      snapshotRevision: 5,
      offlineFallback: false,
      feedId: 'feed-tech',
      category: 'Tech',
      range: '7d' as const,
      from: '',
      to: '',
      sort: 'oldest' as const,
      readAfter: 1_000,
      readBefore: undefined as number | undefined,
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

    // Load more forwards active filters and sort=oldest
    expect(triggerSentinelIntersect).toBeTypeOf('function');
    triggerSentinelIntersect!();
    flushSync();
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    const requestedUrl = new URL(
      String((fetchMock.mock.calls[0] as unknown[])[0]),
    );
    expect(requestedUrl.searchParams.get('history')).toBe('1');
    expect(requestedUrl.searchParams.get('feedId')).toBe('feed-tech');
    expect(requestedUrl.searchParams.get('category')).toBe('Tech');
    expect(requestedUrl.searchParams.get('readAfter')).toBe('1000');
    expect(requestedUrl.searchParams.get('sort')).toBe('oldest');

    // Sort pill navigates to newest (omitting default sort)
    const newestBtn = Array.from(env.container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Newest',
    ) as HTMLButtonElement;
    newestBtn.click();
    flushSync();
    expect(navMocks.goto).toHaveBeenCalledWith(
      '/history?feedId=feed-tech&category=Tech&range=7d',
      { replace: true, reset: false },
    );

    // Date range pill navigates with updated preset
    const thirtyDaysBtn = Array.from(
      env.container.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.trim() === '30 days') as HTMLButtonElement;
    thirtyDaysBtn.click();
    flushSync();
    expect(navMocks.goto).toHaveBeenCalledWith(
      '/history?feedId=feed-tech&category=Tech&range=30d&sort=oldest',
      { replace: true, reset: false },
    );

    // Reset filters returns to /history
    const resetBtn = env.container.querySelector(
      '[data-reset-history-filters]',
    ) as HTMLButtonElement;
    expect(resetBtn).toBeTruthy();
    resetBtn.click();
    flushSync();
    expect(navMocks.goto).toHaveBeenCalledWith('/history', {
      replace: true,
      reset: false,
    });

    // Clear history opens confirmation dialog mentioning saved stories stay intact
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        cleared: 1,
        preservedSaved: 1,
      }),
    );

    const clearTrigger = env.container.querySelector(
      '[data-clear-history]',
    ) as HTMLButtonElement;
    expect(clearTrigger.disabled).toBe(false);
    clearTrigger.click();
    flushSync();

    const dialog = env.container.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('Saved stories stay intact');

    // Cancel closes dialog without calling API
    const cancelBtn = Array.from(dialog.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Cancel',
    ) as HTMLButtonElement;
    cancelBtn.click();
    flushSync();
    expect(env.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();

    // Confirm calls POST /api/history/clear, removes unsaved from DOM & offline cache, keeps saved, and shows toast
    clearTrigger.click();
    flushSync();
    const confirmDialog = env.container.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    const confirmBtn = Array.from(
      confirmDialog.querySelectorAll('button'),
    ).find(
      (btn) => btn.textContent?.trim() === 'Clear history',
    ) as HTMLButtonElement;
    confirmBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/history/clear',
        expect.objectContaining({
          method: 'POST',
        }),
      );
      expect(env.container.querySelector('[role="alertdialog"]')).toBeNull();
      expect(env.container.textContent).not.toContain('Unsaved Read Story');
      expect(env.container.textContent).toContain('Saved Read Story');
    });

    const cachedAfterClear = await getCachedHistoryArticles('reader', 50);
    expect(cachedAfterClear.map((a) => a.id)).toEqual(['hist-saved-1']);
    expect(getToasts().some((t) => t.message.includes('Cleared 1 story'))).toBe(
      true,
    );

    // Offline disables Clear history button
    vi.stubGlobal('navigator', { onLine: false });
    env.window.dispatchEvent(new env.window.Event('offline'));
    flushSync();
    expect(clearTrigger.disabled).toBe(true);
  });

  it('disables Clear history on blank or inverted custom ranges, closes confirm banner on invalid date edit, summarizes active clear scope, and focuses empty state after clearing to zero', async () => {
    pageState.page.data = {
      ...pageState.page.data,
      feeds: [
        {
          id: 'feed-tech',
          title: 'Ars Technica',
          url: 'https://arstechnica.com/rss',
          category: 'Tech',
        },
      ],
      feedCategories: ['Tech'],
    };

    const story: OfflineArticle & { read_at: number } = {
      id: 'hist-clear-zero-1',
      url: 'https://arstechnica.com/1',
      title: 'Local-First Sync Engines',
      feed_id: 'feed-tech',
      feed_title: 'Ars Technica',
      feed_category: 'Tech',
      feed_enabled: true,
      read: true,
      read_at: Date.UTC(2026, 0, 5, 12, 0, 0),
      saved: false,
      thumbs_up: false,
      hidden: false,
    };

    const reactiveData = createReactiveBox({
      articles: [story] as OfflineArticle[],
      page: 1,
      totalPages: 1,
      totalArticles: 1,
      initialHasMore: false,
      nextCursor: null as string | null,
      snapshotAt: Date.UTC(2026, 0, 15, 0, 0, 0),
      snapshotRevision: 7,
      offlineFallback: false,
      feedId: '',
      category: '',
      range: 'custom' as const,
      from: '',
      to: '',
      sort: 'newest' as const,
      readAfter: undefined as number | undefined,
      readBefore: undefined as number | undefined,
      invalidCustomRange: false,
      incompleteCustomRange: true,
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

    const clearTrigger = env.container.querySelector(
      '[data-clear-history]',
    ) as HTMLButtonElement;
    // Blank custom range disables Clear history and shows inline hint
    expect(clearTrigger.disabled).toBe(true);
    expect(
      env.container.querySelector('[data-history-custom-range-hint]')
        ?.textContent,
    ).toContain('Choose a From or To date');

    // Valid custom range with feed + category enables Clear history and renders exact scope pills
    reactiveData.current = {
      ...reactiveData.current,
      feedId: 'feed-tech',
      category: 'Tech',
      from: '2026-01-01',
      to: '2026-01-14',
      readAfter: Date.UTC(2026, 0, 1, 0, 0, 0, 0),
      readBefore: Date.UTC(2026, 0, 14, 23, 59, 59, 999),
      incompleteCustomRange: false,
    };
    flushSync();

    expect(clearTrigger.disabled).toBe(false);
    clearTrigger.click();
    flushSync();

    const dialog = env.container.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('Clear filtered reading history?');
    expect(dialog.textContent).toContain('Remove 1 matching read story');
    const scopeSummary = dialog.querySelector('[data-history-clear-scope]');
    expect(scopeSummary?.textContent).toContain('Ars Technica');
    expect(scopeSummary?.textContent).toContain('Tech');
    expect(scopeSummary?.textContent).toContain('Jan 1, 2026 to Jan 14, 2026');

    // Entering an inverted custom date closes confirmingClear, shows alert, and disables Clear history
    const fromInput = env.container.querySelector(
      'input[aria-label="Read from date"]',
    ) as HTMLInputElement;
    fromInput.value = '2026-01-20';
    fromInput.dispatchEvent(new env.window.Event('change', { bubbles: true }));
    flushSync();

    expect(env.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(clearTrigger.disabled).toBe(true);
    expect(
      env.container.querySelector('[role="alert"]')?.textContent,
    ).toContain('Start date must be on or before end date.');
    expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();

    // Restore valid From date, open dialog, and confirm clear -> posts explicit scope='filtered' and moves focus to empty-state region
    fromInput.value = '2026-01-01';
    fromInput.dispatchEvent(new env.window.Event('change', { bubbles: true }));
    flushSync();
    expect(clearTrigger.disabled).toBe(false);

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        cleared: 1,
        preservedSaved: 0,
      }),
    );

    clearTrigger.click();
    flushSync();
    const confirmDialog = env.container.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    const confirmBtn = Array.from(
      confirmDialog.querySelectorAll('button'),
    ).find(
      (btn) => btn.textContent?.trim() === 'Clear history',
    ) as HTMLButtonElement;
    confirmBtn.focus();
    confirmBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
      expect(clearTrigger.disabled).toBe(true);
      const emptyRegion = env.container.querySelector(
        '.stream-focus-region[role="region"]',
      );
      expect(emptyRegion).toBeTruthy();
      expect(env.document.activeElement).toBe(emptyRegion);
    });

    const postBody = JSON.parse(
      String(
        (csrfMocks.fetchWithCsrf.mock.calls[0]?.[1] as RequestInit | undefined)
          ?.body ?? '{}',
      ),
    );
    expect(postBody).toEqual({
      scope: 'filtered',
      feedId: 'feed-tech',
      category: 'Tech',
      readAfter: Date.UTC(2026, 0, 1, 0, 0, 0, 0),
      readBefore: Date.UTC(2026, 0, 14, 23, 59, 59, 999),
    });
  });

  it('hydrates offline /history with active feed, category, date range, and sort query params and preserves them across OFFLINE_ARTICLES_CHANGED_EVENT', async () => {
    await cacheHistoryArticles('reader', [
      {
        id: 'off-tech-old',
        url: 'https://example.com/off-tech-old',
        title: 'Tech Older Read',
        feed_id: 'feed-tech',
        feed_title: 'Ars Technica',
        feed_category: 'Tech',
        feed_enabled: true,
        read: true,
        read_at: Date.UTC(2026, 0, 3, 12, 0, 0),
        hidden: false,
      },
      {
        id: 'off-tech-new',
        url: 'https://example.com/off-tech-new',
        title: 'Tech Newer Read',
        feed_id: 'feed-tech',
        feed_title: 'Ars Technica',
        feed_category: 'Tech',
        feed_enabled: true,
        read: true,
        read_at: Date.UTC(2026, 0, 10, 12, 0, 0),
        hidden: false,
      },
      {
        id: 'off-tech-out-of-range',
        url: 'https://example.com/off-tech-oor',
        title: 'Tech Out Of Range Read',
        feed_id: 'feed-tech',
        feed_title: 'Ars Technica',
        feed_category: 'Tech',
        feed_enabled: true,
        read: true,
        read_at: Date.UTC(2026, 1, 5, 12, 0, 0),
        hidden: false,
      },
      {
        id: 'off-design',
        url: 'https://example.com/off-design',
        title: 'Design Story Read',
        feed_id: 'feed-design',
        feed_title: 'CSS-Tricks',
        feed_category: 'Design',
        feed_enabled: true,
        read: true,
        read_at: Date.UTC(2026, 0, 6, 12, 0, 0),
        hidden: false,
      },
    ]);

    vi.stubGlobal('navigator', { onLine: false });
    pageState.page.url = new URL(
      'http://localhost/history?feedId=feed-tech&category=Tech&range=custom&from=2026-01-01&to=2026-01-14&sort=oldest',
    );
    pageState.page.data = {
      ...pageState.page.data,
      sessionId: 'offline',
      offlineFallback: true,
    };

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
      const ids = Array.from(
        env.container.querySelectorAll('[data-article-id]'),
      ).map((el) => (el as HTMLElement).dataset.articleId);
      expect(ids).toEqual(['off-tech-old', 'off-tech-new']);
    });
    expect(env.container.textContent).toContain('2 read stories.');
    expect(env.container.textContent).not.toContain('Tech Out Of Range Read');
    expect(env.container.textContent).not.toContain('Design Story Read');

    // Add a new matching story and a new non-matching story, then dispatch OFFLINE_ARTICLES_CHANGED_EVENT
    await cacheHistoryArticles('reader', [
      {
        id: 'off-tech-mid',
        url: 'https://example.com/off-tech-mid',
        title: 'Tech Middle Read',
        feed_id: 'feed-tech',
        feed_title: 'Ars Technica',
        feed_category: 'Tech',
        feed_enabled: true,
        read: true,
        read_at: Date.UTC(2026, 0, 7, 12, 0, 0),
        hidden: false,
      },
      {
        id: 'off-other-cat',
        url: 'https://example.com/off-other-cat',
        title: 'Science Story Read',
        feed_id: 'feed-science',
        feed_title: 'Quanta',
        feed_category: 'Science',
        feed_enabled: true,
        read: true,
        read_at: Date.UTC(2026, 0, 8, 12, 0, 0),
        hidden: false,
      },
    ]);

    env.window.dispatchEvent(
      new env.window.Event('feed-me-maybe:offline-articles-changed'),
    );
    flushSync();

    await vi.waitFor(() => {
      const ids = Array.from(
        env.container.querySelectorAll('[data-article-id]'),
      ).map((el) => (el as HTMLElement).dataset.articleId);
      expect(ids).toEqual(['off-tech-old', 'off-tech-mid', 'off-tech-new']);
    });
    expect(env.container.textContent).toContain('3 read stories.');
    expect(env.container.textContent).not.toContain('Science Story Read');
    expect(env.container.textContent).not.toContain('Design Story Read');
  });

  it('preserves active filters on initial offline mount, online-to-offline filter changes, and OFFLINE_ARTICLES_CHANGED_EVENT without reverting to unfiltered newest-first cache', async () => {
    const now = Date.now();
    const dayMs = 86_400_000;
    await cacheHistoryArticles('reader', [
      {
        id: 'hist-feed1-old',
        url: 'https://example.com/f1-old',
        title: 'Feed 1 Older Recent Story',
        feed_id: 'feed-1',
        feed_title: 'Feed One',
        feed_category: 'Systems',
        feed_enabled: true,
        read: true,
        read_at: now - 3 * dayMs,
        hidden: false,
      },
      {
        id: 'hist-feed1-new',
        url: 'https://example.com/f1-new',
        title: 'Feed 1 Newer Recent Story',
        feed_id: 'feed-1',
        feed_title: 'Feed One',
        feed_category: 'Systems',
        feed_enabled: true,
        read: true,
        read_at: now - 1 * dayMs,
        hidden: false,
      },
      {
        id: 'hist-feed1-too-old',
        url: 'https://example.com/f1-too-old',
        title: 'Feed 1 Too Old Story',
        feed_id: 'feed-1',
        feed_title: 'Feed One',
        feed_category: 'Systems',
        feed_enabled: true,
        read: true,
        read_at: now - 20 * dayMs,
        hidden: false,
      },
      {
        id: 'hist-feed2-new',
        url: 'https://example.com/f2-new',
        title: 'Feed 2 Other Story',
        feed_id: 'feed-2',
        feed_title: 'Feed Two',
        feed_category: 'Design',
        feed_enabled: true,
        read: true,
        read_at: now - 1_000,
        hidden: false,
      },
    ]);

    // 1. Cold initial offline mount with filtered URL + fallback payload
    vi.stubGlobal('navigator', { onLine: false });
    pageState.page.url = new URL(
      'http://localhost/history?feedId=feed-1&range=7d&sort=oldest',
    );
    pageState.page.data = {
      ...pageState.page.data,
      sessionId: 'offline',
      offlineFallback: true,
    };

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
          feedId: 'feed-1',
          category: '',
          range: '7d',
          from: '',
          to: '',
          sort: 'oldest',
          readAfter: now - 7 * dayMs,
          invalidCustomRange: false,
          offlineFallback: true,
        },
      },
    });
    flushSync();

    await vi.waitFor(() => {
      const renderedIds = Array.from(
        env.container.querySelectorAll<HTMLElement>('[data-article-id]'),
      ).map((el) => el.dataset.articleId);
      expect(renderedIds).toEqual(['hist-feed1-old', 'hist-feed1-new']);
    });
    expect(env.container.textContent).toContain('2 read stories.');
    expect(env.container.textContent).not.toContain('Feed 1 Too Old Story');
    expect(env.container.textContent).not.toContain('Feed 2 Other Story');

    // 2. OFFLINE_ARTICLES_CHANGED_EVENT re-applies filterAndSortOfflineHistory (not unfiltered newest-first)
    await cacheHistoryArticles('reader', [
      {
        id: 'hist-feed1-mid',
        url: 'https://example.com/f1-mid',
        title: 'Feed 1 Middle Recent Story',
        feed_id: 'feed-1',
        feed_title: 'Feed One',
        feed_category: 'Systems',
        feed_enabled: true,
        read: true,
        read_at: now - 2 * dayMs,
        hidden: false,
      },
      {
        id: 'hist-feed2-latest',
        url: 'https://example.com/f2-latest',
        title: 'Feed 2 Brand New Story',
        feed_id: 'feed-2',
        feed_title: 'Feed Two',
        feed_category: 'Design',
        feed_enabled: true,
        read: true,
        read_at: now - 500,
        hidden: false,
      },
    ]);
    env.window.dispatchEvent(
      new env.window.Event('feed-me-maybe:offline-articles-changed'),
    );
    flushSync();

    await vi.waitFor(() => {
      const renderedIds = Array.from(
        env.container.querySelectorAll<HTMLElement>('[data-article-id]'),
      ).map((el) => el.dataset.articleId);
      expect(renderedIds).toEqual([
        'hist-feed1-old',
        'hist-feed1-mid',
        'hist-feed1-new',
      ]);
    });
    expect(env.container.textContent).toContain('3 read stories.');
    expect(env.container.textContent).not.toContain('Feed 2 Brand New Story');

    await unmount(mounted);
    mounted = null;
    mainEl.innerHTML = '';

    // 3. Online-to-offline filter transition discards stale online snapshot and hydrates filtered cache
    vi.stubGlobal('navigator', { onLine: true });
    pageState.page.url = new URL('http://localhost/history');
    pageState.page.data = {
      ...pageState.page.data,
      sessionId: 'sess-1',
      offlineFallback: false,
    };

    const reactiveData = createReactiveBox({
      articles: [
        {
          id: 'online-stale-story',
          url: 'https://example.com/online-stale',
          title: 'Stale Online Story',
          feed_id: 'feed-2',
          feed_title: 'Feed Two',
          feed_category: 'Design',
          feed_enabled: true,
          read: true,
          read_at: now - 100,
          hidden: false,
        },
      ] as OfflineArticle[],
      page: 1,
      totalPages: 1,
      totalArticles: 1,
      initialHasMore: false,
      nextCursor: null as string | null,
      snapshotAt: now,
      snapshotRevision: 1,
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
    expect(env.container.textContent).toContain('Stale Online Story');

    // User loses connectivity and changes filters to feed-1 + 7d + oldest
    vi.stubGlobal('navigator', { onLine: false });
    pageState.page.url = new URL(
      'http://localhost/history?feedId=feed-1&range=7d&sort=oldest',
    );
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

    await vi.waitFor(() => {
      const renderedIds = Array.from(
        env.container.querySelectorAll<HTMLElement>('[data-article-id]'),
      ).map((el) => el.dataset.articleId);
      expect(renderedIds).toEqual([
        'hist-feed1-old',
        'hist-feed1-mid',
        'hist-feed1-new',
      ]);
    });
    expect(env.container.textContent).not.toContain('Stale Online Story');
    expect(env.container.textContent).toContain('3 read stories.');
  });
  it('hands off focus when Clear history drops historyCount to 0, returns focus when saved stories remain, and handles dialog cancel when disabled', async () => {
    const unsavedArticle: OfflineArticle & { read_at: number } = {
      id: 'hist-focus-unsaved-1',
      url: 'https://example.com/focus-unsaved-1',
      title: 'Focus Unsaved Story',
      feed_id: 'feed-1',
      feed_title: 'Feed One',
      feed_enabled: true,
      read: true,
      read_at: 2_000,
      saved: false,
      thumbs_up: false,
      hidden: false,
    };
    const savedArticle: OfflineArticle & { read_at: number } = {
      id: 'hist-focus-saved-1',
      url: 'https://example.com/focus-saved-1',
      title: 'Focus Saved Story',
      feed_id: 'feed-1',
      feed_title: 'Feed One',
      feed_enabled: true,
      read: true,
      read_at: 3_000,
      saved: true,
      thumbs_up: false,
      hidden: false,
    };

    const reactiveData = createReactiveBox({
      articles: [unsavedArticle],
      page: 1,
      totalPages: 1,
      totalArticles: 1,
      initialHasMore: false,
      nextCursor: null as string | null,
      snapshotAt: 20_000,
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

    const clearTrigger = env.container.querySelector(
      '[data-clear-history]',
    ) as HTMLButtonElement;
    const searchReadLink = env.container.querySelector(
      'a[href="/search?q=is%3Aread"]',
    ) as HTMLAnchorElement;
    expect(clearTrigger).toBeTruthy();
    expect(searchReadLink).toBeTruthy();

    // 1. Cancel while Clear history is enabled restores focus to Clear history
    clearTrigger.focus();
    clearTrigger.click();
    flushSync();
    let dialog = env.container.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    expect(dialog).toBeTruthy();
    let cancelBtn = Array.from(dialog.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Cancel',
    ) as HTMLButtonElement;
    cancelBtn.focus();
    cancelBtn.click();
    flushSync();
    await vi.waitFor(() => {
      expect(env.container.querySelector('[role="alertdialog"]')).toBeNull();
      expect(env.document.activeElement).toBe(clearTrigger);
    });

    // 2. Cancel when Clear history becomes disabled falls back to Search read
    clearTrigger.focus();
    clearTrigger.click();
    flushSync();
    dialog = env.container.querySelector('[role="alertdialog"]') as HTMLElement;
    vi.stubGlobal('navigator', { onLine: false });
    env.window.dispatchEvent(new env.window.Event('offline'));
    flushSync();
    expect(clearTrigger.disabled).toBe(true);
    cancelBtn = Array.from(dialog.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Cancel',
    ) as HTMLButtonElement;
    cancelBtn.focus();
    cancelBtn.click();
    flushSync();
    await vi.waitFor(() => {
      expect(env.container.querySelector('[role="alertdialog"]')).toBeNull();
      expect(env.document.activeElement).toBe(searchReadLink);
    });

    // Restore online state
    vi.stubGlobal('navigator', { onLine: true });
    env.window.dispatchEvent(new env.window.Event('online'));
    flushSync();
    expect(clearTrigger.disabled).toBe(false);

    // 3. Confirming Clear history when historyCount drops to 0 moves focus to Search read
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        cleared: 1,
        preservedSaved: 0,
      }),
    );
    clearTrigger.focus();
    clearTrigger.click();
    flushSync();
    dialog = env.container.querySelector('[role="alertdialog"]') as HTMLElement;
    let confirmBtn = Array.from(dialog.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Clear history',
    ) as HTMLButtonElement;
    confirmBtn.focus();
    confirmBtn.click();
    flushSync();
    await vi.waitFor(() => {
      expect(env.container.querySelector('[role="alertdialog"]')).toBeNull();
      expect(clearTrigger.disabled).toBe(true);
      expect(env.document.activeElement).toBe(
        env.container.querySelector('.stream-focus-region[role="region"]'),
      );
    });

    // 4. Confirming Clear history when saved items remain returns focus to Clear history
    reactiveData.current = {
      ...reactiveData.current,
      articles: [savedArticle, unsavedArticle],
      totalArticles: 2,
      snapshotAt: 25_000,
      snapshotRevision: 11,
    };
    flushSync();
    await tick();
    expect(clearTrigger.disabled).toBe(false);

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        cleared: 1,
        preservedSaved: 1,
      }),
    );
    clearTrigger.focus();
    clearTrigger.click();
    flushSync();
    dialog = env.container.querySelector('[role="alertdialog"]') as HTMLElement;
    confirmBtn = Array.from(dialog.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Clear history',
    ) as HTMLButtonElement;
    confirmBtn.focus();
    confirmBtn.click();
    flushSync();
    await vi.waitFor(() => {
      expect(env.container.querySelector('[role="alertdialog"]')).toBeNull();
      expect(clearTrigger.disabled).toBe(false);
      expect(env.document.activeElement).toBe(clearTrigger);
    });
  });

  it('hands off focus to Filter by feed when Reset filters unmounts on /history', async () => {
    const reactiveData = createReactiveBox({
      articles: [],
      page: 1,
      totalPages: 1,
      totalArticles: 0,
      initialHasMore: false,
      nextCursor: null as string | null,
      snapshotAt: 30_000,
      snapshotRevision: 12,
      offlineFallback: false,
      feedId: 'feed-tech',
      category: '',
      range: '7d' as '7d' | 'all',
      from: '',
      to: '',
      sort: 'oldest' as 'oldest' | 'newest',
    });

    navMocks.goto.mockImplementationOnce(async () => {
      reactiveData.current = {
        ...reactiveData.current,
        feedId: '',
        category: '',
        range: 'all',
        from: '',
        to: '',
        sort: 'newest',
      };
      flushSync();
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

    const resetBtn = env.container.querySelector(
      '[data-reset-history-filters]',
    ) as HTMLButtonElement;
    const feedSelect = env.container.querySelector(
      'select[aria-label="Filter by feed"]',
    ) as HTMLSelectElement;
    expect(resetBtn).toBeTruthy();
    expect(feedSelect).toBeTruthy();

    resetBtn.focus();
    resetBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(
        env.container.querySelector('[data-reset-history-filters]'),
      ).toBeNull();
      expect(env.document.activeElement).toBe(feedSelect);
    });
  });

  it('marks session expired, closes confirm dialog with focus handoff, and preserves articles on 401 clear', async () => {
    const unsavedArticle: OfflineArticle & { read_at: number } = {
      id: 'hist-401-unsaved',
      url: 'https://example.com/unsaved',
      title: 'Unsaved Story',
      feed_id: 'feed-tech',
      feed_title: 'Tech Feed',
      feed_enabled: true,
      read: true,
      read_at: 2_000,
      saved: false,
      thumbs_up: false,
      hidden: false,
    };
    const savedArticle: OfflineArticle & { read_at: number } = {
      id: 'hist-401-saved',
      url: 'https://example.com/saved',
      title: 'Saved Story',
      feed_id: 'feed-tech',
      feed_title: 'Tech Feed',
      feed_enabled: true,
      read: true,
      read_at: 3_000,
      saved: true,
      thumbs_up: false,
      hidden: false,
    };

    const reactiveData = createReactiveBox({
      articles: [savedArticle, unsavedArticle],
      page: 1,
      totalPages: 1,
      totalArticles: 2,
      initialHasMore: false,
      nextCursor: null as string | null,
      snapshotAt: 40_000,
      snapshotRevision: 13,
      offlineFallback: false,
      feedId: '',
      category: '',
      range: 'all' as const,
      from: '',
      to: '',
      sort: 'newest' as const,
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

    const clearTrigger = env.container.querySelector(
      '[data-clear-history]',
    ) as HTMLButtonElement;
    expect(clearTrigger).toBeTruthy();
    expect(clearTrigger.disabled).toBe(false);
    expect(isSessionExpired()).toBe(false);

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Unauthorized' }, { status: 401 }),
    );

    clearTrigger.focus();
    clearTrigger.click();
    flushSync();

    const dialog = env.container.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    expect(dialog).toBeTruthy();
    const confirmBtn = Array.from(dialog.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Clear history',
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();

    confirmBtn.focus();
    confirmBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(isSessionExpired()).toBe(true);
      expect(env.container.querySelector('[role="alertdialog"]')).toBeNull();
      expect(clearTrigger.disabled).toBe(false);
      expect(env.document.activeElement).toBe(clearTrigger);
    });

    expect(getToasts()).toContainEqual(
      expect.objectContaining({
        type: 'error',
        message: 'Session expired — sign in to clear reading history.',
      }),
    );
    expect(
      env.container.querySelector('[data-article-id="hist-401-saved"]'),
    ).toBeTruthy();
    expect(
      env.container.querySelector('[data-article-id="hist-401-unsaved"]'),
    ).toBeTruthy();

    // Subsequent successful clear resets shared session-expired state
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        cleared: 1,
        preservedSaved: 1,
      }),
    );

    clearTrigger.click();
    flushSync();
    const retryDialog = env.container.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    const retryConfirmBtn = Array.from(
      retryDialog.querySelectorAll('button'),
    ).find(
      (btn) => btn.textContent?.trim() === 'Clear history',
    ) as HTMLButtonElement;
    retryConfirmBtn.focus();
    retryConfirmBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(isSessionExpired()).toBe(false);
      expect(env.container.querySelector('[role="alertdialog"]')).toBeNull();
      expect(
        env.container.querySelector('[data-article-id="hist-401-unsaved"]'),
      ).toBeNull();
      expect(
        env.container.querySelector('[data-article-id="hist-401-saved"]'),
      ).toBeTruthy();
    });
  });
});
