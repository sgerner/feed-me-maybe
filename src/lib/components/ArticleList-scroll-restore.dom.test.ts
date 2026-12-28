import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  READER_QUEUE_STORAGE_KEY,
  serializeReaderQueue,
} from '#lib/reader-queue.ts';
import { dispatchOfflineSyncReconciled } from '#lib/client/triage.ts';
import {
  clearSessionExpired,
  isSessionExpired,
} from '#lib/client/session-auth.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const navMocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
  fetch: vi.fn(),
}));

const offlineMocks = vi.hoisted(() => ({
  applyMutationsToCachedArticles: vi.fn(async () => undefined),
  applyMutationToCachedArticle: vi.fn(async () => undefined),
  cacheArticles: vi.fn(async () => undefined),
  clearSupersededOfflineMutations: vi.fn(async () => undefined),
  enqueueOfflineMutation: vi.fn(async () => ({})),
  getCachedArticleById: vi.fn(async () => null),
  getCachedArticles: vi.fn(async () => [] as Record<string, unknown>[]),
  getCachedHistoryArticles: vi.fn(async () => []),
  getCachedOfflineGlobalSettings: vi.fn(() => undefined),
  hasSyntheticOfflineFallback: vi.fn(() => false),
  matchesOfflineVisibility: vi.fn(
    (item: { read?: boolean; hidden?: boolean; saved?: boolean }) =>
      !item.read && !item.hidden && !item.saved,
  ),
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT: 'feed-me-maybe:private-data-cleared',
  reconcileArticlesWithOfflineState: vi.fn(
    async (_scope: string, items: unknown[]) => items,
  ),
  reconcileMutedArticlesInCache: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/inbox'),
    data: {
      sessionId: 'sess-1',
      userId: 'reader',
      feeds: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
      },
    } as Record<string, unknown>,
  },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/offline/index.ts', () => offlineMocks);

import ArticleList from './ArticleList.svelte';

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

function makeArticles(start: number, count: number) {
  return Array.from({ length: count }, (_, idx) => {
    const n = start + idx;
    return {
      id: `art-${n}`,
      url: `https://example.com/story-${n}`,
      title: `Story ${n}`,
      summary: `<p>Summary ${n}</p>`,
      feed_title: 'Systems Daily',
      read: false,
      saved: false,
      hidden: false,
    };
  });
}

describe('ArticleList live outbox reconciliation, stepped scroll restoration, and partial restore resume', () => {
  let env: DomTestEnv;
  let mainEl: HTMLElement;
  let mounted: Record<string, unknown> | null = null;
  let sessionStorageMock: Storage;
  let triggerIntersect: (() => void) | null = null;

  beforeEach(() => {
    clearSessionExpired();
    env = setupDomTestEnv();
    triggerIntersect = null;
    navMocks.goto.mockReset().mockResolvedValue(undefined);
    navMocks.invalidate.mockReset().mockResolvedValue(undefined);
    navMocks.refreshAll.mockReset().mockResolvedValue(undefined);
    csrfMocks.fetchWithCsrf
      .mockReset()
      .mockResolvedValue(Response.json({ articles: [], nextCursor: null }));
    csrfMocks.fetch
      .mockReset()
      .mockResolvedValue(Response.json({ articles: [], nextCursor: null }));
    offlineMocks.getCachedArticles.mockReset().mockResolvedValue([]);
    offlineMocks.hasSyntheticOfflineFallback.mockReset().mockReturnValue(false);
    offlineMocks.reconcileArticlesWithOfflineState
      .mockReset()
      .mockImplementation(async (_scope: string, items: unknown[]) => items);

    sessionStorageMock = createStorageMock();
    class MockIntersectionObserver {
      private cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe() {
        triggerIntersect = () => {
          this.cb(
            [{ isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
        };
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    Object.defineProperty(env.window, 'location', {
      value: new URL('http://localhost/inbox'),
      configurable: true,
    });
    Object.defineProperty(env.document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    vi.stubGlobal('location', new URL('http://localhost/inbox'));
    vi.stubGlobal('fetch', csrfMocks.fetch);
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    vi.stubGlobal('sessionStorage', sessionStorageMock);
    vi.stubGlobal('navigator', {
      userAgent: 'Linkedom',
      platform: 'Linux x86_64',
      onLine: true,
    });
    Object.assign(env.window, {
      IntersectionObserver: MockIntersectionObserver,
      sessionStorage: sessionStorageMock,
      getSelection: () => ({
        isCollapsed: true,
        rangeCount: 0,
        toString: () => '',
      }),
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
    mainEl.getBoundingClientRect = () =>
      ({
        top: 100,
        bottom: 900,
        left: 0,
        right: 400,
        width: 400,
        height: 800,
        x: 0,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;
    env.container.appendChild(mainEl);

    pageState.page.url = new URL('http://localhost/inbox');
    pageState.page.data = {
      sessionId: 'sess-1',
      userId: 'reader',
      feeds: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
      },
    };
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    clearSessionExpired();
    env.cleanup();
  });

  it('reconciles mounted multi-page cards in place on live outbox sync and online wake with 0px scroll shift and no refreshAll', async () => {
    csrfMocks.fetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/articles?')) {
        const parsed = new URL(url, 'http://localhost');
        if (parsed.searchParams.get('cursor') === 'cur-page-2') {
          return Response.json({
            articles: makeArticles(26, 25),
            nextCursor: 'cur-page-3',
          });
        }
      }
      return Response.json({ articles: [], nextCursor: null });
    });

    mounted = mount(ArticleList, {
      target: mainEl,
      props: {
        articles: makeArticles(1, 25),
        feedId: 'feed-1',
        initialHasMore: true,
        totalPages: 3,
        initialNextCursor: 'cur-page-2',
        loadMoreSearchParams: {
          snapshotAt: '1700000000000',
          snapshotRevision: '7',
        },
        hasLiveSnapshot: true,
        liveUpdates: true,
        showInfiniteScroll: true,
      },
    });
    flushSync();

    expect(triggerIntersect).toBeTruthy();
    triggerIntersect!();

    await vi.waitFor(() => {
      expect(mainEl.querySelectorAll('article[id^="article-"]')).toHaveLength(
        50,
      );
    });

    mainEl.scrollTop = 1480;
    offlineMocks.reconcileArticlesWithOfflineState.mockImplementationOnce(
      async (
        _scope: string,
        items: unknown[],
        opts?: { visibleOnly?: boolean },
      ) => {
        const mapped = (items as Array<Record<string, unknown>>).map((item) =>
          item.id === 'art-30' ? { ...item, hidden: true } : item,
        );
        return opts?.visibleOnly
          ? mapped.filter((item) => !item.hidden)
          : mapped;
      },
    );

    dispatchOfflineSyncReconciled('reader');
    env.window.dispatchEvent(new env.window.Event('online'));
    env.window.dispatchEvent(
      new env.window.Event('feed-me-maybe:sse-reconnected'),
    );

    await vi.waitFor(() => {
      expect(
        offlineMocks.reconcileArticlesWithOfflineState,
      ).toHaveBeenCalledWith(
        'reader',
        expect.any(Array),
        expect.objectContaining({
          snapshotAt: 1_700_000_000_000,
          snapshotRevision: 7,
          visibility: { filter: 'visible', feedId: 'feed-1', category: '' },
        }),
      );
      // Load more and in-place reconciliation must both stay scoped to the feed.
      for (const call of offlineMocks.reconcileArticlesWithOfflineState.mock
        .calls as unknown[][]) {
        expect(call[2]).toMatchObject({ visibility: { feedId: 'feed-1' } });
      }
      expect(mainEl.querySelectorAll('article[id^="article-"]')).toHaveLength(
        49,
      );
    });

    expect(mainEl.querySelector('#article-art-30')).toBeNull();
    expect(mainEl.querySelector('#article-art-50')).toBeTruthy();
    expect(mainEl.scrollTop).toBe(1480);
    expect(navMocks.refreshAll).not.toHaveBeenCalled();
    expect(navMocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
  });

  it('reconciles restored multi-page cards with offline state before settling and scrolls to next visible neighbor when targetArticleId was hidden', async () => {
    const queueIds = Array.from({ length: 75 }, (_, i) => `art-${i + 1}`);
    sessionStorageMock.setItem(
      READER_QUEUE_STORAGE_KEY,
      serializeReaderQueue({
        source: '/inbox',
        ids: queueIds,
        dismissedIds: ['art-55'],
        scope: 'reader',
        pagination: {
          kind: 'articles',
          page: 3,
          nextCursor: 'cur-page-4',
          params: {},
        },
      })!,
    );
    sessionStorageMock.setItem(
      'feed-me-maybe:article-list-scroll:/inbox',
      JSON.stringify({
        scrollTop: 320,
        page: 3,
        targetArticleId: 'art-55',
      }),
    );

    csrfMocks.fetch.mockImplementation(async (input: RequestInfo | URL) => {
      const parsed = new URL(String(input), 'http://localhost');
      const cursor = parsed.searchParams.get('cursor');
      if (cursor === 'cur-page-2') {
        return Response.json({
          articles: makeArticles(26, 25),
          nextCursor: 'cur-page-3',
        });
      }
      if (cursor === 'cur-page-3') {
        return Response.json({
          articles: makeArticles(51, 25),
          nextCursor: 'cur-page-4',
        });
      }
      return Response.json({ articles: [], nextCursor: null });
    });

    offlineMocks.reconcileArticlesWithOfflineState.mockImplementation(
      async (
        _scope: string,
        items: unknown[],
        opts?: { visibleOnly?: boolean },
      ) => {
        const mapped = (items as Array<Record<string, unknown>>).map((item) =>
          item.id === 'art-55' ? { ...item, hidden: true } : item,
        );
        return opts?.visibleOnly
          ? mapped.filter((item) => !item.hidden)
          : mapped;
      },
    );

    const origGetRect = env.window.HTMLElement.prototype.getBoundingClientRect;
    env.window.HTMLElement.prototype.getBoundingClientRect = function (
      this: HTMLElement,
    ) {
      if (this.id === 'article-art-56') {
        return {
          top: 2300,
          bottom: 2420,
          left: 0,
          right: 400,
          width: 400,
          height: 120,
          x: 0,
          y: 2300,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetRect
        ? origGetRect.call(this)
        : ({
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
            width: 0,
            height: 0,
          } as DOMRect);
    };

    try {
      mounted = mount(ArticleList, {
        target: mainEl,
        props: {
          articles: makeArticles(1, 25),
          initialHasMore: true,
          totalPages: 4,
          initialNextCursor: 'cur-page-2',
          loadMoreSearchParams: {
            snapshotAt: '1700000123000',
            snapshotRevision: '4',
          },
          hasLiveSnapshot: true,
          showInfiniteScroll: true,
        },
      });
      flushSync();

      await vi.waitFor(() => {
        expect(
          sessionStorageMock.getItem(
            'feed-me-maybe:article-list-scroll:/inbox',
          ),
        ).toBeNull();
      });
      await tick();
      flushSync();

      expect(
        offlineMocks.reconcileArticlesWithOfflineState,
      ).toHaveBeenCalledWith(
        'reader',
        expect.any(Array),
        expect.objectContaining({
          snapshotAt: 1_700_000_123_000,
          snapshotRevision: 4,
        }),
      );
      expect(mainEl.querySelector('#article-art-55')).toBeNull();
      expect(mainEl.querySelector('#article-art-56')).toBeTruthy();
      // mainEl.top = 100, art-56.top = 2300 -> 2300 - 100 = 2200
      expect(mainEl.scrollTop).toBe(2200);
    } finally {
      env.window.HTMLElement.prototype.getBoundingClientRect = origGetRect;
    }
  });

  it('preserves ScrollRestoreState on HTTP 503 partial restore, renders Resume position with offline shelf fallback, and completes restoration on click', async () => {
    sessionStorageMock.setItem(
      'feed-me-maybe:article-list-scroll:/inbox',
      JSON.stringify({
        scrollTop: 300,
        page: 3,
        targetArticleId: 'art-55',
      }),
    );

    offlineMocks.getCachedArticles.mockResolvedValue([
      {
        id: 'offline-extra-1',
        url: 'https://example.com/offline-1',
        title: 'Offline Cached 1',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'offline-extra-2',
        url: 'https://example.com/offline-2',
        title: 'Offline Cached 2',
        read: false,
        saved: false,
        hidden: false,
      },
    ]);

    let failPage2 = true;
    csrfMocks.fetch.mockImplementation(async (input: RequestInfo | URL) => {
      const parsed = new URL(String(input), 'http://localhost');
      const cursor = parsed.searchParams.get('cursor');
      if (cursor === 'cur-page-2') {
        if (failPage2) {
          return new Response('Service Unavailable', { status: 503 });
        }
        return Response.json({
          articles: makeArticles(26, 25),
          nextCursor: 'cur-page-3',
        });
      }
      if (cursor === 'cur-page-3') {
        return Response.json({
          articles: makeArticles(51, 25),
          nextCursor: 'cur-page-4',
        });
      }
      return Response.json({ articles: [], nextCursor: null });
    });

    const origGetRect = env.window.HTMLElement.prototype.getBoundingClientRect;
    env.window.HTMLElement.prototype.getBoundingClientRect = function (
      this: HTMLElement,
    ) {
      if (this.id === 'article-art-55') {
        return {
          top: 2100,
          bottom: 2220,
          left: 0,
          right: 400,
          width: 400,
          height: 120,
          x: 0,
          y: 2100,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetRect
        ? origGetRect.call(this)
        : ({
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
            width: 0,
            height: 0,
          } as DOMRect);
    };

    try {
      mounted = mount(ArticleList, {
        target: mainEl,
        props: {
          articles: makeArticles(1, 25),
          initialHasMore: true,
          totalPages: 4,
          initialNextCursor: 'cur-page-2',
          hasLiveSnapshot: true,
          showInfiniteScroll: true,
        },
      });
      flushSync();

      await vi.waitFor(() => {
        expect(mainEl.textContent).toContain(
          'Could not restore your reading position.',
        );
      });

      expect(
        sessionStorageMock.getItem('feed-me-maybe:article-list-scroll:/inbox'),
      ).not.toBeNull();
      expect(mainEl.querySelector('a[data-load-more-signin]')).toBeNull();
      expect(mainEl.textContent).toContain(
        'Stopped at page 1 of 3 · 27 stories loaded.',
      );
      expect(mainEl.querySelector('#article-offline-extra-1')).toBeTruthy();

      const resumeBtn = Array.from(mainEl.querySelectorAll('button')).find(
        (btn) => btn.textContent?.trim() === 'Resume position',
      ) as HTMLButtonElement;
      expect(resumeBtn).toBeTruthy();

      failPage2 = false;
      resumeBtn.click();

      await vi.waitFor(() => {
        expect(
          sessionStorageMock.getItem(
            'feed-me-maybe:article-list-scroll:/inbox',
          ),
        ).toBeNull();
      });
      await tick();
      flushSync();

      expect(mainEl.querySelector('#article-offline-extra-1')).toBeNull();
      expect(mainEl.querySelector('#article-art-55')).toBeTruthy();
      expect(mainEl.querySelectorAll('article[id^="article-"]')).toHaveLength(
        75,
      );
      // 2100 - 100 = 2000
      expect(mainEl.scrollTop).toBe(2000);
    } finally {
      env.window.HTMLElement.prototype.getBoundingClientRect = origGetRect;
    }
  });

  it('shows Sign in link, preserves ScrollRestoreState, and skips offline fallback on HTTP 401 during initial restoreScrollPosition', async () => {
    sessionStorageMock.setItem(
      'feed-me-maybe:article-list-scroll:/inbox',
      JSON.stringify({
        scrollTop: 300,
        page: 3,
        targetArticleId: 'art-55',
      }),
    );

    offlineMocks.getCachedArticles.mockResolvedValue([
      {
        id: 'offline-extra-1',
        url: 'https://example.com/offline-1',
        title: 'Offline Cached 1',
        read: false,
        saved: false,
        hidden: false,
      },
    ]);

    csrfMocks.fetch.mockImplementation(async () => {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
      });
    });

    mounted = mount(ArticleList, {
      target: mainEl,
      props: {
        articles: makeArticles(1, 25),
        initialHasMore: true,
        totalPages: 4,
        initialNextCursor: 'cur-page-2',
        hasLiveSnapshot: true,
        showInfiniteScroll: true,
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(mainEl.textContent).toContain(
        'Session expired — sign in to restore your reading position.',
      );
    });

    const signInLink = mainEl.querySelector(
      'a[data-load-more-signin]',
    ) as HTMLAnchorElement | null;
    expect(signInLink).toBeTruthy();
    expect(signInLink?.textContent?.trim()).toBe('Sign in');
    expect(signInLink?.getAttribute('href')).toBe('/login?returnTo=%2Finbox');
    expect(isSessionExpired()).toBe(true);
    expect(
      sessionStorageMock.getItem('feed-me-maybe:article-list-scroll:/inbox'),
    ).not.toBeNull();
    expect(mainEl.textContent).toContain(
      'Stopped at page 1 of 3 · 25 stories loaded.',
    );
    expect(mainEl.querySelector('#article-offline-extra-1')).toBeNull();
    expect(offlineMocks.getCachedArticles).not.toHaveBeenCalled();

    // If the reader re-authenticates in another tab, clearing session expiry
    // hides the Sign in link and lets Resume position recover cleanly.
    clearSessionExpired();
    await tick();
    flushSync();
    expect(mainEl.querySelector('a[data-load-more-signin]')).toBeNull();
  });

  it('shows Sign in link, skips offline fallback, and recovers on retry when resumeScrollPosition receives HTTP 401', async () => {
    sessionStorageMock.setItem(
      'feed-me-maybe:article-list-scroll:/inbox',
      JSON.stringify({
        scrollTop: 300,
        page: 3,
        targetArticleId: 'art-55',
      }),
    );

    offlineMocks.getCachedArticles.mockResolvedValue([
      {
        id: 'offline-extra-1',
        url: 'https://example.com/offline-1',
        title: 'Offline Cached 1',
        read: false,
        saved: false,
        hidden: false,
      },
    ]);

    let phase: '503' | '401' | 'ok' = '503';
    csrfMocks.fetch.mockImplementation(async (input: RequestInfo | URL) => {
      const parsed = new URL(String(input), 'http://localhost');
      const cursor = parsed.searchParams.get('cursor');
      if (phase === '503') {
        return new Response('Service Unavailable', { status: 503 });
      }
      if (phase === '401') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
        });
      }
      if (cursor === 'cur-page-2') {
        return Response.json({
          articles: makeArticles(26, 25),
          nextCursor: 'cur-page-3',
        });
      }
      if (cursor === 'cur-page-3') {
        return Response.json({
          articles: makeArticles(51, 25),
          nextCursor: 'cur-page-4',
        });
      }
      return Response.json({ articles: [], nextCursor: null });
    });

    mounted = mount(ArticleList, {
      target: mainEl,
      props: {
        articles: makeArticles(1, 25),
        initialHasMore: true,
        totalPages: 4,
        initialNextCursor: 'cur-page-2',
        hasLiveSnapshot: true,
        showInfiniteScroll: true,
      },
    });
    flushSync();

    // Initial 503 partial restore appends cached fallback and shows generic error.
    await vi.waitFor(() => {
      expect(mainEl.textContent).toContain(
        'Could not restore your reading position.',
      );
    });
    expect(mainEl.querySelector('#article-offline-extra-1')).toBeTruthy();
    expect(mainEl.querySelector('a[data-load-more-signin]')).toBeNull();

    // Manual retry hits HTTP 401: strips previous fallback, does not re-append
    // cached fallback, shows session-expired copy + Sign in link.
    offlineMocks.getCachedArticles.mockClear();
    phase = '401';
    const resumeBtn = Array.from(mainEl.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Resume position',
    ) as HTMLButtonElement;
    expect(resumeBtn).toBeTruthy();
    resumeBtn.click();

    await vi.waitFor(() => {
      expect(mainEl.textContent).toContain(
        'Session expired — sign in to restore your reading position.',
      );
    });
    const signInLink = mainEl.querySelector(
      'a[data-load-more-signin]',
    ) as HTMLAnchorElement | null;
    expect(signInLink).toBeTruthy();
    expect(signInLink?.getAttribute('href')).toBe('/login?returnTo=%2Finbox');
    expect(isSessionExpired()).toBe(true);
    expect(mainEl.querySelector('#article-offline-extra-1')).toBeNull();
    expect(offlineMocks.getCachedArticles).not.toHaveBeenCalled();
    expect(
      sessionStorageMock.getItem('feed-me-maybe:article-list-scroll:/inbox'),
    ).not.toBeNull();

    // Once authenticated again, clicking Resume position succeeds and clears state.
    phase = 'ok';
    const retryBtn = Array.from(mainEl.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Resume position',
    ) as HTMLButtonElement;
    expect(retryBtn).toBeTruthy();
    retryBtn.click();

    await vi.waitFor(() => {
      expect(
        sessionStorageMock.getItem('feed-me-maybe:article-list-scroll:/inbox'),
      ).toBeNull();
    });
    await tick();
    flushSync();
    expect(mainEl.querySelector('a[data-load-more-signin]')).toBeNull();
    expect(isSessionExpired()).toBe(false);
    expect(mainEl.querySelectorAll('article[id^="article-"]')).toHaveLength(75);
  });
});
