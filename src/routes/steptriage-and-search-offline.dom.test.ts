import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import {
  READER_QUEUE_STORAGE_KEY,
  serializeReaderQueue,
} from '#lib/reader-queue.ts';
import { buildSearchOriginUrl } from '#lib/search-query.ts';
import {
  SHORTCUT_SHELL_CONTEXT_KEY,
  type ShortcutKeyEvent,
  type ShortcutShellContext,
} from '#lib/utils/keyboard-shortcuts.ts';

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
    normalizeOfflineScope: (scope: string | null | undefined) =>
      typeof scope === 'string' ? scope.trim() : '',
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
    async putRecord(name: string, record: unknown) {
      stores.get(name)!.set(keyFor(name, record), record);
    },
    async deleteRecord(name: string, key: string) {
      stores.get(name)?.delete(key);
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
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
  replaceState: vi.fn(),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/articles/art-24?from=%2Finbox'),
    route: { id: '/articles/[id]' as string | null },
    error: null as unknown,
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
  activateOfflineUser,
  cacheArticles,
  enqueueOfflineMutation,
} from '#lib/offline/index.ts';
import ReaderPage from './articles/[id]/+page.svelte';
import SearchPage from './search/+page.svelte';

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

describe('Reader stepped scroll restoration state and offline /search snapshot restoration', () => {
  let env: DomTestEnv;
  let mainEl: HTMLElement;
  let mounted: Record<string, unknown> | null = null;
  let sessionStorageMock: Storage;

  beforeEach(async () => {
    memory.reset();
    await activateOfflineUser('reader');
    env = setupDomTestEnv();
    navMocks.afterNavigate.mockReset();
    navMocks.beforeNavigate.mockReset();
    navMocks.goto.mockReset().mockResolvedValue(undefined);
    navMocks.invalidate.mockReset().mockResolvedValue(undefined);
    navMocks.refreshAll.mockReset().mockResolvedValue(undefined);
    navMocks.replaceState.mockReset();
    csrfMocks.fetchWithCsrf
      .mockReset()
      .mockResolvedValue(Response.json({ articles: [], nextCursor: null }));

    sessionStorageMock = createStorageMock();
    const localStorageMock = createStorageMock();
    class MockIntersectionObserver {
      observe() {}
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
    vi.stubGlobal('location', new URL('http://localhost/inbox'));
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    vi.stubGlobal('sessionStorage', sessionStorageMock);
    vi.stubGlobal('localStorage', localStorageMock);
    vi.stubGlobal('navigator', {
      userAgent: 'Linkedom',
      platform: 'Linux x86_64',
      onLine: true,
    });
    Object.assign(env.window, {
      IntersectionObserver: MockIntersectionObserver,
      sessionStorage: sessionStorageMock,
      localStorage: localStorageMock,
      getSelection: () => ({
        isCollapsed: true,
        rangeCount: 0,
        toString: () => '',
      }),
    });

    const selectProto = Object.getPrototypeOf(
      env.document.createElement('select'),
    ) as object;
    const selectValues = new WeakMap<object, string>();
    Object.defineProperty(selectProto, 'value', {
      get(this: HTMLSelectElement) {
        if (selectValues.has(this)) return selectValues.get(this)!;
        const firstOpt = this.querySelector('option');
        return firstOpt?.getAttribute('value') ?? '';
      },
      set(this: HTMLSelectElement, next: unknown) {
        selectValues.set(this, next == null ? '' : String(next));
      },
      configurable: true,
    });
    const optionProto = Object.getPrototypeOf(
      env.document.createElement('option'),
    ) as object;
    if (!Object.getOwnPropertyDescriptor(optionProto, 'value')?.set) {
      Object.defineProperty(optionProto, 'value', {
        get(this: HTMLOptionElement) {
          return this.getAttribute('value') ?? this.textContent ?? '';
        },
        set(this: HTMLOptionElement, next: unknown) {
          this.setAttribute('value', next == null ? '' : String(next));
        },
        configurable: true,
      });
    }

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
      value: 1600,
      configurable: true,
    });
    env.container.appendChild(mainEl);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    env.cleanup();
  });

  it('updates feed-me-maybe:article-list-scroll:/inbox as reader stepping prefetches pages 2 and 3 to item 55 and returns to stream', async () => {
    const page1Ids = Array.from({ length: 25 }, (_, i) => `art-${i + 1}`);
    sessionStorageMock.setItem(
      'feed-me-maybe:article-list-scroll:/inbox',
      JSON.stringify({ scrollTop: 120, page: 1 }),
    );
    sessionStorageMock.setItem(
      READER_QUEUE_STORAGE_KEY,
      serializeReaderQueue({
        source: '/inbox',
        ids: page1Ids,
        scope: 'reader',
        pagination: {
          kind: 'articles',
          page: 1,
          nextCursor: 'cur-page-2',
          params: {},
        },
      })!,
    );

    csrfMocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      const parsed = new URL(url, 'http://localhost');
      const cursor = parsed.searchParams.get('cursor');
      if (cursor === 'cur-page-2') {
        return Response.json({
          articles: Array.from({ length: 25 }, (_, i) => ({
            id: `art-${26 + i}`,
          })),
          nextCursor: 'cur-page-3',
        });
      }
      if (cursor === 'cur-page-3') {
        return Response.json({
          articles: Array.from({ length: 25 }, (_, i) => ({
            id: `art-${51 + i}`,
          })),
          nextCursor: 'cur-page-4',
        });
      }
      return Response.json({ articles: [], nextCursor: null });
    });
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      csrfMocks.fetchWithCsrf(String(input), init),
    );

    let shortcutHandler: ((event: ShortcutKeyEvent) => boolean) | null = null;
    const shellCtx = {
      registerViewHandler(handler: {
        onShortcut?: (event: ShortcutKeyEvent) => boolean;
      }) {
        shortcutHandler = handler.onShortcut ?? null;
        return () => {
          shortcutHandler = null;
        };
      },
      focusMainContent: vi.fn(),
    } as unknown as ShortcutShellContext;

    const makeReaderData = (id: string) => ({
      article: {
        id,
        url: `https://example.com/${id}`,
        title: `Reader Story ${id}`,
        content: `<p>Body for ${id}</p>`,
        body_origin: 'crawled',
        feed_id: 'feed-1',
        feed_title: 'Systems Daily',
        read: true,
        saved: false,
        hidden: false,
      },
      effectiveMode: 'app' as const,
      neighbors: { previous: null, next: null },
      returnPath: '/inbox',
      markedReadOnOpen: false,
      crawlStatus: 'idle' as const,
    });

    pageState.page.url = new URL(
      'http://localhost/articles/art-24?from=%2Finbox',
    );
    pageState.page.route = { id: '/articles/[id]' };

    const dataBox = createReactiveBox(makeReaderData('art-24'));
    mounted = mount(ReaderPage, {
      target: mainEl,
      context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shellCtx]]),
      props: {
        get data() {
          return dataBox.current;
        },
      },
    });
    flushSync();

    // Near end of page 1 (art-24) -> prefetches page 2 -> scroll state updated to page 2
    await vi.waitFor(() => {
      const saved = JSON.parse(
        sessionStorageMock.getItem(
          'feed-me-maybe:article-list-scroll:/inbox',
        ) ?? '{}',
      ) as { page?: number; targetArticleId?: string };
      expect(saved.page).toBe(2);
      expect(saved.targetArticleId).toBe('art-24');
    });

    // Step to end of page 2 (art-49) -> prefetches page 3 -> scroll state updated to page 3
    pageState.page.url = new URL(
      'http://localhost/articles/art-49?from=%2Finbox',
    );
    dataBox.current = makeReaderData('art-49');
    flushSync();

    await vi.waitFor(() => {
      const saved = JSON.parse(
        sessionStorageMock.getItem(
          'feed-me-maybe:article-list-scroll:/inbox',
        ) ?? '{}',
      ) as { page?: number; targetArticleId?: string };
      expect(saved.page).toBe(3);
      expect(saved.targetArticleId).toBe('art-49');
    });

    // Step to item 55 (art-55) on page 3 and return to stream ('u' shortcut)
    pageState.page.url = new URL(
      'http://localhost/articles/art-55?from=%2Finbox',
    );
    dataBox.current = makeReaderData('art-55');
    flushSync();

    expect(shortcutHandler).toBeTruthy();
    shortcutHandler!({
      key: 'u',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      repeat: false,
      defaultPrevented: false,
      target: mainEl,
      preventDefault: vi.fn(),
    });

    await vi.waitFor(() => {
      expect(navMocks.goto).toHaveBeenCalledWith('/inbox', { replace: true });
    });

    const finalSaved = JSON.parse(
      sessionStorageMock.getItem('feed-me-maybe:article-list-scroll:/inbox') ??
        '{}',
    ) as { scrollTop?: number; page?: number; targetArticleId?: string };
    expect(finalSaved).toEqual({
      scrollTop: 120,
      page: 3,
      targetArticleId: 'art-55',
    });
  });

  it('restores awaitingReaderReturn /search snapshots while offline (navigator.onLine === false), reconciling dismissed and queued offline actions and preserving nextCursor + scrollTop', async () => {
    const searchItems = [
      {
        id: 'srch-1',
        url: 'https://example.com/srch-1',
        title: 'Systems Dismissed Story',
        feed_title: 'Systems Weekly',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'srch-2',
        url: 'https://example.com/srch-2',
        title: 'Systems Offline Hidden Story',
        feed_title: 'Systems Weekly',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'srch-3',
        url: 'https://example.com/srch-3',
        title: 'Systems Active Page 2 Story',
        feed_title: 'Systems Weekly',
        read: false,
        saved: false,
        hidden: false,
      },
    ];

    await cacheArticles('reader', searchItems);
    await enqueueOfflineMutation('reader', {
      articleId: 'srch-2',
      type: 'hide',
    });

    const origin = buildSearchOriginUrl('systems', 'relevance');
    sessionStorageMock.setItem(
      READER_QUEUE_STORAGE_KEY,
      serializeReaderQueue({
        source: origin,
        ids: ['srch-1', 'srch-2', 'srch-3'],
        dismissedIds: ['srch-1'],
        scope: 'reader',
      })!,
    );
    sessionStorageMock.setItem(
      `feed-me-maybe:search-snapshot:${origin}`,
      JSON.stringify({
        scope: 'reader',
        articles: searchItems,
        total: 45,
        sort: 'relevance',
        activeSearchQuery: 'systems',
        activeSearchSort: 'relevance',
        nextCursor: 'search-cur-page-3',
        scrollTop: 780,
        awaitingReaderReturn: true,
      }),
    );

    vi.stubGlobal('navigator', {
      userAgent: 'Linkedom',
      platform: 'Linux x86_64',
      onLine: false,
    });
    pageState.page.url = new URL('http://localhost/search?q=systems');
    pageState.page.route = { id: '/search' };

    mounted = mount(SearchPage, {
      target: mainEl,
      props: {
        data: {
          initialQuery: 'systems',
          initialSort: 'relevance',
          initialSavedSearches: [],
          feeds: [],
          categories: [],
        } as never,
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(mainEl.querySelector('#article-srch-3')).toBeTruthy();
      expect(mainEl.querySelector('#article-srch-2')).toBeNull();
    });
    await tick();
    flushSync();

    expect(mainEl.querySelector('#article-srch-1')).toBeNull();
    expect(mainEl.querySelector('#article-srch-2')).toBeNull();
    expect(mainEl.querySelector('#article-srch-3')).toBeTruthy();
    expect(
      Array.from(mainEl.querySelectorAll('button')).some((btn) =>
        btn.textContent?.includes('Load more'),
      ),
    ).toBe(true);
    expect(mainEl.scrollTop).toBe(780);
  });
});
