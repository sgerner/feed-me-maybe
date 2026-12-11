import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { parseHTML } from 'linkedom';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

const memory = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>();
  const meta = new Map<string, string | number>();
  const keyFor = (record: unknown) => {
    const value = record as { key?: string; id?: string };
    return value.key ?? value.id ?? '';
  };

  for (const name of ['articles', 'digests', 'outbox', 'feeds']) {
    stores.set(name, new Map());
  }

  return {
    stores,
    meta,
    reset() {
      for (const records of stores.values()) records.clear();
      meta.clear();
    },
    async getRecord(name: string, key: string) {
      return stores.get(name)?.get(key);
    },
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
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name)!;
      for (const record of records) store.set(keyFor(record), record);
    },
    async putRecord(name: string, record: unknown) {
      if (!stores.has(name)) stores.set(name, new Map());
      stores.get(name)!.set(keyFor(record), record);
    },
    async deleteRecord(name: string, key: string) {
      stores.get(name)?.delete(key);
    },
    async replaceRecords(name: string, records: unknown[], removed: string[]) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name)!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(record), record);
    },
    async commitOutboxBatch(
      records: unknown[],
      removed: string[],
      sequenceKey: string,
      nextSequence: number,
    ) {
      if (!stores.has('outbox')) stores.set('outbox', new Map());
      const store = stores.get('outbox')!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(record), record);
      meta.set(sequenceKey, nextSequence);
    },
    async settleOutboxReplay(updated: unknown[], removed: string[]) {
      if (!stores.has('outbox')) stores.set('outbox', new Map());
      const store = stores.get('outbox')!;
      for (const key of removed) store.delete(key);
      for (const record of updated) store.set(keyFor(record), record);
    },
  };
});

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  invalidateAll: vi.fn(async () => undefined),
  preloadCode: vi.fn(async () => undefined),
  preloadData: vi.fn(async () => undefined),
  pushState: vi.fn(),
  refreshAll: vi.fn(async () => undefined),
  replaceState: vi.fn(),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf:
    vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/saved'),
    params: {} as Record<string, string>,
    data: {
      userId: 'admin',
      sessionId: 'sess-live',
      feeds: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      feedCategories: [],
      pinnedSearches: [],
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
      },
    } as Record<string, unknown>,
  },
  navigating: { to: null },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/offline/db.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/db.ts')>();
  return {
    ...actual,
    ...memory,
  };
});
vi.mock('#lib/client/csrf.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/client/csrf.ts')>();
  return {
    ...actual,
    fetchWithCsrf: (input: RequestInfo | URL, init?: RequestInit) =>
      csrfMocks.fetchWithCsrf(input, init),
  };
});
vi.mock('#lib/components/PWABanner.svelte', () => ({
  default: () => {},
}));
vi.mock('#lib/components/KeyboardShortcuts.svelte', () => ({
  default: () => {},
}));

import { clearSessionExpired, isSessionExpired } from '#lib/client/auth.ts';
import { syncFeeds } from '#lib/feeds.ts';
import { withPostLoginReaderGate } from '#lib/redirect.ts';
import {
  cacheArticles,
  cacheDigest,
  enqueueOfflineMutation,
  getOfflineMutations,
  replayOfflineMutations,
} from '#lib/offline/index.ts';
import ArticleList from '#lib/components/ArticleList.svelte';
import RedditComments from '#lib/components/RedditComments.svelte';
import Layout from './+layout.svelte';
import ArticleReaderPage from './articles/[id]/+page.svelte';
import DigestPage from './digest/+page.svelte';
import RecoveryPage from './recovery/+page.svelte';
import SearchPage from './search/+page.svelte';

const layoutData = {
  userId: 'admin',
  sessionId: 'sess-live',
  feeds: [],
  totalFeeds: 1,
  pausedFeeds: 0,
  feedCategories: [],
  pinnedSearches: [],
  globalSettings: {
    articleOpenMode: 'app' as const,
    hideOnOpen: false,
  },
};

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  onerror: (() => void) | null = null;
  close = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
}

let sentinelIntersectionCallback: IntersectionObserverCallback | null = null;
let lastObserverCallback: IntersectionObserverCallback | null = null;

function setupDomWithUrl(urlStr: string): DomTestEnv {
  sentinelIntersectionCallback = null;
  lastObserverCallback = null;
  const env = setupDomTestEnv();
  const parsed = new URL(urlStr);
  const loc = {
    href: parsed.href,
    origin: parsed.origin,
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash,
    assign: vi.fn(),
    replace: vi.fn(),
    reload: vi.fn(),
  };
  Object.defineProperty(env.window, 'location', {
    configurable: true,
    writable: true,
    value: loc,
  });
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    writable: true,
    value: loc,
  });
  if (env.window.HTMLSelectElement?.prototype) {
    Object.defineProperty(env.window.HTMLSelectElement.prototype, 'value', {
      configurable: true,
      get(this: HTMLSelectElement) {
        return this.getAttribute('value') ?? '';
      },
      set(this: HTMLSelectElement, next: string) {
        this.setAttribute('value', String(next ?? ''));
      },
    });
  }
  class FakeIntersectionObserver {
    constructor(
      cb: IntersectionObserverCallback,
      options?: IntersectionObserverInit,
    ) {
      lastObserverCallback = cb;
      if (options?.rootMargin === '400px') {
        sentinelIntersectionCallback = cb;
      }
    }
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  }
  Object.defineProperty(env.window, 'IntersectionObserver', {
    configurable: true,
    writable: true,
    value: FakeIntersectionObserver,
  });
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    configurable: true,
    writable: true,
    value: FakeIntersectionObserver,
  });
  return env;
}

function configureMobileViewport(env: DomTestEnv, getVisibility: () => string) {
  Object.defineProperty(env.document, 'visibilityState', {
    configurable: true,
    get: getVisibility,
  });
  env.window.matchMedia = vi.fn((query: string) => ({
    matches: query.includes('max-width: 767px'),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  })) as unknown as typeof window.matchMedia;
}

describe('auth coordination, offline login fallback, and reader open gating', () => {
  let domEnv: DomTestEnv | null = null;
  let mounted: Record<string, unknown> | null = null;
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-auth-coord-');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    FakeEventSource.instances = [];
    memory.reset();
    clearSessionExpired();
    testDb.reset();
    pageState.page.url = new URL('http://localhost/saved');
    pageState.page.params = {};
    pageState.page.data = { ...layoutData };
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    if (domEnv) {
      if (domEnv.window.navigator) {
        Reflect.deleteProperty(domEnv.window.navigator, 'connection');
      }
      domEnv.cleanup();
      domEnv = null;
    }
    if (typeof globalThis.navigator !== 'undefined') {
      Reflect.deleteProperty(globalThis.navigator, 'connection');
    }
    clearSessionExpired();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('keeps zero Set-Cookie headers on steady-state HEAD /api/events checks', async () => {
    const { createSession, validateSession } =
      await import('#lib/server/auth/session.ts');
    const { HEAD } = await import('./api/events/+server.ts');

    const unauthRes = await HEAD({ locals: {} } as never);
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('set-cookie')).toBeNull();

    const session = createSession();
    const validation = validateSession(session.id);
    expect(validation).not.toBeNull();
    expect(validation?.renewed).toBe(false);

    const authRes = await HEAD({
      locals: { sessionId: session.id },
    } as never);

    expect(authRes.status).toBe(204);
    expect(authRes.headers.get('x-session-authenticated')).toBe('1');
    expect(authRes.headers.get('cache-control')).toBe('no-store');
    expect(authRes.headers.get('set-cookie')).toBeNull();
  });

  it('AC 1: preserves blocked expired-session status and .mobile-status-strip across empty-outbox focus and visibilitychange replays', async () => {
    domEnv = setupDomWithUrl('http://localhost/saved');
    configureMobileViewport(domEnv, () => 'visible');
    vi.stubGlobal('EventSource', FakeEventSource);
    (domEnv.window as unknown as Record<string, unknown>).EventSource =
      FakeEventSource;

    let headAuthStatus = 401;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/events') && init?.method === 'HEAD') {
          return new Response(null, {
            status: headAuthStatus,
            headers:
              headAuthStatus === 204 ? { 'X-Session-Authenticated': '1' } : {},
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    vi.stubGlobal('fetch', fetchMock);
    domEnv.window.fetch = fetchMock;

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Authentication required' }), {
        status: 401,
      }),
    );

    mounted = mount(Layout, {
      target: domEnv.container,
      props: {
        data: layoutData,
        children: createRawSnippet(() => ({
          render: () => '<div data-child>Saved stream</div>',
        })),
      },
    });
    flushSync();

    const synced = await syncFeeds({ silent: true });
    expect(synced).toBe(false);
    expect(isSessionExpired()).toBe(true);

    await vi.waitFor(() => {
      const strip = domEnv!.container.querySelector('.mobile-status-strip');
      expect(strip).not.toBeNull();
      expect(strip?.textContent).toContain('Sync needs attention');
      expect(strip?.textContent).toContain('Sign in');
    });

    domEnv.window.dispatchEvent(new domEnv.window.Event('focus'));
    domEnv.document.dispatchEvent(new domEnv.window.Event('visibilitychange'));
    await tick();
    await new Promise((r) => setTimeout(r, 30));
    flushSync();

    const stripAfterReplay = domEnv.container.querySelector(
      '.mobile-status-strip',
    );
    expect(stripAfterReplay).not.toBeNull();
    const signInLink = stripAfterReplay?.querySelector('a');
    expect(signInLink?.getAttribute('href')).toBe('/login?returnTo=%2Fsaved');
    expect(isSessionExpired()).toBe(true);

    headAuthStatus = 204;
    domEnv.window.dispatchEvent(new domEnv.window.Event('focus'));

    await vi.waitFor(() => {
      expect(isSessionExpired()).toBe(false);
      expect(
        domEnv!.container.querySelector('.mobile-status-strip'),
      ).toBeNull();
    });
  });

  it('AC 2: runs one lightweight HEAD /api/events check on Data Saver resume without opening SSE', async () => {
    domEnv = setupDomWithUrl('http://localhost/saved');
    let visibility = 'hidden';
    configureMobileViewport(domEnv, () => visibility);
    const connectionStub = {
      saveData: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    Object.defineProperty(globalThis.navigator, 'connection', {
      configurable: true,
      value: connectionStub,
    });
    if (domEnv.window.navigator) {
      Object.defineProperty(domEnv.window.navigator, 'connection', {
        configurable: true,
        value: connectionStub,
      });
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    (domEnv.window as unknown as Record<string, unknown>).EventSource =
      FakeEventSource;

    let headCalls = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/events') && init?.method === 'HEAD') {
          headCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return new Response(null, { status: 401 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    vi.stubGlobal('fetch', fetchMock);
    domEnv.window.fetch = fetchMock;

    mounted = mount(Layout, {
      target: domEnv.container,
      props: {
        data: layoutData,
        children: createRawSnippet(() => ({
          render: () => '<div data-child>Mobile Data Saver</div>',
        })),
      },
    });
    flushSync();

    expect(FakeEventSource.instances).toHaveLength(0);
    expect(domEnv.container.querySelector('.mobile-status-strip')).toBeNull();

    visibility = 'visible';
    domEnv.document.dispatchEvent(new domEnv.window.Event('visibilitychange'));
    domEnv.window.dispatchEvent(new domEnv.window.Event('focus'));

    await vi.waitFor(() => {
      const strip = domEnv!.container.querySelector('.mobile-status-strip');
      expect(strip).not.toBeNull();
      expect(strip?.textContent).toContain('Sync needs attention');
      expect(strip?.textContent).toContain('Sign in');
    });

    expect(headCalls).toBe(1);
    expect(FakeEventSource.instances).toHaveLength(0);
    expect(isSessionExpired()).toBe(true);
  });

  it('AC 3: separates online HTTP 401 from offline fallbacks on /digest and stops ArticleList cached pagination', async () => {
    domEnv = setupDomWithUrl('http://localhost/digest');
    pageState.page.url = new URL('http://localhost/digest');

    await cacheDigest('admin', {
      id: 'briefing-7',
      generatedAt: Date.now(),
      payload: {
        windowDays: 7,
        headline: 'Cached Offline Digest Should Stay Hidden Online',
        summary: 'Cached summary',
      },
    });

    const digestFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'Authentication required' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', digestFetch);
    domEnv.window.fetch = digestFetch;

    mounted = mount(DigestPage, {
      target: domEnv.container,
      props: {
        data: {
          userId: 'admin',
          sessionId: 'sess-live',
          feeds: [],
          feedCategories: [],
          totalFeeds: 1,
          pausedFeeds: 0,
          pinnedSearches: [],
          globalSettings: {
            articleOpenMode: 'app' as const,
            hideOnOpen: false,
          },
          windowDays: 7,
          category: null,
          feedId: null,
        } as never,
      },
    });
    flushSync();

    await vi.waitFor(() => {
      const signInNotice = domEnv!.container.querySelector(
        '[data-digest-signin-notice]',
      );
      expect(signInNotice).not.toBeNull();
      expect(signInNotice?.textContent).toContain('Session expired');
    });

    expect(domEnv.container.querySelector('[data-offline-banner]')).toBeNull();
    expect(domEnv.container.textContent).not.toContain(
      'Cached Offline Digest Should Stay Hidden Online',
    );
    const digestSignInLink = domEnv.container.querySelector(
      '[data-digest-signin-notice] a',
    );
    expect(digestSignInLink?.getAttribute('href')).toBe(
      '/login?returnTo=%2Fdigest',
    );
    expect(isSessionExpired()).toBe(true);

    await unmount(mounted);
    mounted = null;
    domEnv.container.innerHTML = '<main id="main-content"></main>';
    const mainTarget = domEnv.container.querySelector('main') as HTMLElement;
    Object.assign(mainTarget, {
      scrollTop: 0,
      clientHeight: 600,
      scrollHeight: 800,
    });
    clearSessionExpired();
    pageState.page.url = new URL('http://localhost/');

    await cacheArticles('admin', [
      {
        id: 'cached-page-2',
        feed_id: 'feed-1',
        feed_title: 'Feed One',
        title: 'Cached Second Page Article Must Not Append',
        url: 'https://example.com/cached-2',
        read: false,
        saved: false,
        hidden: false,
      },
    ]);

    const listFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'Authentication required' }), {
          status: 401,
        }),
    );
    vi.stubGlobal('fetch', listFetch);
    domEnv.window.fetch = listFetch;

    mounted = mount(ArticleList, {
      target: mainTarget,
      props: {
        articles: [
          {
            id: 'live-page-1',
            feed_id: 'feed-1',
            feed_title: 'Feed One',
            title: 'Initial Live Article',
            url: 'https://example.com/live-1',
            read: false,
            saved: false,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
            rejected: false,
          },
        ],
        initialNextCursor: 'cursor-page-2',
        showInfiniteScroll: true,
      },
    });
    flushSync();

    expect(sentinelIntersectionCallback).not.toBeNull();
    sentinelIntersectionCallback!(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    flushSync();

    await vi.waitFor(() => {
      const signInPrompt = domEnv!.container.querySelector(
        '[data-load-more-signin]',
      );
      expect(signInPrompt).not.toBeNull();
      expect(signInPrompt?.getAttribute('href')).toBe('/login?returnTo=%2F');
    });

    expect(domEnv.container.textContent).not.toContain(
      'Cached Second Page Article Must Not Append',
    );
    expect(isSessionExpired()).toBe(true);

    await unmount(mounted);
    mounted = null;
    domEnv.container.innerHTML = '';
    clearSessionExpired();
    pageState.page.url = new URL('http://localhost/search?q=live');
    domEnv.window.location.href = 'http://localhost/search?q=live';
    domEnv.window.location.pathname = '/search';
    domEnv.window.location.search = '?q=live';

    const searchFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'Authentication required' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', searchFetch);
    domEnv.window.fetch = searchFetch;

    mounted = mount(SearchPage, {
      target: domEnv.container,
      props: {
        data: {
          ...layoutData,
          savedSearches: [],
        } as never,
      },
    });
    flushSync();

    await vi.waitFor(() => {
      const searchNotice = domEnv!.container.querySelector(
        '[data-search-signin-notice]',
      );
      expect(searchNotice).not.toBeNull();
      expect(searchNotice?.textContent).toContain('Session expired');
      expect(searchNotice?.querySelector('a')?.getAttribute('href')).toBe(
        '/login?returnTo=%2Fsearch%3Fq%3Dlive',
      );
    });
    expect(isSessionExpired()).toBe(true);

    await unmount(mounted);
    mounted = null;
    domEnv.container.innerHTML = '';
    clearSessionExpired();
    domEnv.window.location.href = 'http://localhost/articles/art-reddit-1';
    domEnv.window.location.pathname = '/articles/art-reddit-1';
    domEnv.window.location.search = '';

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Authentication required' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    mounted = mount(RedditComments, {
      target: domEnv.container,
      props: {
        permalink: '/r/programming/comments/abc123/test_thread/',
      },
    });
    flushSync();
    expect(lastObserverCallback).not.toBeNull();
    lastObserverCallback!(
      [
        {
          isIntersecting: true,
          intersectionRatio: 1,
        } as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    );
    flushSync();

    await vi.waitFor(() => {
      const commentsSignIn = domEnv!.container.querySelector(
        '[data-comments-signin]',
      );
      expect(commentsSignIn).not.toBeNull();
      expect(commentsSignIn?.getAttribute('href')).toBe(
        '/login?returnTo=%2Farticles%2Fart-reddit-1',
      );
    });
    expect(isSessionExpired()).toBe(true);
  });

  it('AC 4: queues up to 500 selected restores on /recovery with blockedStatus 401 and replays after sign-in', async () => {
    domEnv = setupDomWithUrl('http://localhost/recovery');
    pageState.page.url = new URL('http://localhost/recovery');
    pageState.page.data = {
      ...layoutData,
      feeds: [
        {
          id: 'feed-1',
          title: 'Systems Feed',
          category: 'Tech',
          enabled: true,
        },
      ],
    };

    const recoveryArticles = Array.from({ length: 500 }, (_, idx) => {
      const n = idx + 1;
      return {
        id: `rec-${n}`,
        feed_id: 'feed-1',
        feed_title: 'Systems Feed',
        title: `Hidden Recovery Article ${n}`,
        url: `https://example.com/rec-${n}`,
        read: 1,
        saved: 0,
        hidden: 1,
        hide_reason: 'manual',
        published_at: 1_760_000_000_000 - n * 1000,
      };
    });

    const recoveryFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            articles: recoveryArticles,
            nextCursor: null,
            counts: { total: 500, hidden: 500, rejected: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', recoveryFetch);
    domEnv.window.fetch = recoveryFetch;

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Authentication required' }), {
        status: 401,
      }),
    );

    mounted = mount(RecoveryPage, {
      target: domEnv.container,
      props: {
        data: {
          userId: 'admin',
          feeds: [
            {
              id: 'feed-1',
              title: 'Systems Feed',
              category: 'Tech',
              enabled: true,
            },
          ],
        } as never,
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(
        domEnv!.container.querySelector('#select-all-recovery'),
      ).not.toBeNull();
    });

    const selectAll = domEnv.container.querySelector(
      '#select-all-recovery',
    ) as HTMLInputElement;
    selectAll.checked = true;
    selectAll.dispatchEvent(
      new domEnv.window.Event('change', { bubbles: true }),
    );
    flushSync();

    const batchBtn = domEnv.container.querySelector(
      '#batch-restore-button',
    ) as HTMLButtonElement;
    expect(batchBtn).not.toBeNull();
    expect(batchBtn.getAttribute('aria-disabled')).toBe('false');
    batchBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(navMocks.goto).toHaveBeenCalledWith(
        '/login?returnTo=%2Frecovery',
        { replace: true },
      );
    });

    const queued = await getOfflineMutations('admin');
    expect(queued).toHaveLength(500);
    expect(
      queued.every(
        (item) =>
          item.type === 'restore' &&
          item.state === 'blocked' &&
          item.blockedStatus === 401,
      ),
    ).toBe(true);

    const replaySummary = await replayOfflineMutations('admin', {
      resumeUnauthorized: true,
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    expect(replaySummary.synced).toBe(500);
    expect(replaySummary.remaining).toBe(0);
  });

  it('AC 5: preserves unread and restore state on /articles/[id] across refreshAll and post-login return', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { createSession, markPostLoginReaderReturn } =
      await import('#lib/server/auth/session.ts');
    const { load } = await import('./articles/[id]/+page.server.ts');

    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-gate', 'https://example.com/feed.xml', 'Gate Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, state_version, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`,
    ).run(
      'art-gate-1',
      'feed-gate',
      'https://example.com/art-gate-1',
      'Reader Gate Story',
      'Summary text.',
      '<p>Full reader body for testing passive open gating.</p>',
      now,
      now,
      now,
    );

    const initialLoad = (await load({
      params: { id: 'art-gate-1' },
      locals: { sessionId: 'sess-initial' },
      isDataRequest: false,
      request: new Request('http://localhost/articles/art-gate-1'),
      url: new URL('http://localhost/articles/art-gate-1'),
    } as never)) as {
      article: { read: number; hidden: number };
      markedReadOnOpen: boolean;
    };
    expect(initialLoad.markedReadOnOpen).toBe(true);
    expect(initialLoad.article.read).toBe(1);

    applyArticleState({ articleIds: ['art-gate-1'], action: 'hide' });
    applyArticleState({ articleIds: ['art-gate-1'], action: 'unread' });
    applyArticleState({ articleIds: ['art-gate-1'], action: 'restore' });
    const afterTriage = db
      .prepare('SELECT read, hidden FROM articles WHERE id = ?')
      .get('art-gate-1') as { read: number; hidden: number };
    expect(afterTriage).toEqual({ read: 0, hidden: 0 });

    const refreshWithReferer = (await load({
      params: { id: 'art-gate-1' },
      locals: { sessionId: 'sess-initial' },
      isDataRequest: true,
      request: new Request('http://localhost/articles/art-gate-1/__data.json', {
        headers: { Referer: 'http://localhost/articles/art-gate-1' },
      }),
      url: new URL('http://localhost/articles/art-gate-1'),
    } as never)) as {
      article: { read: number; hidden: number };
      markedReadOnOpen: boolean;
    };
    expect(refreshWithReferer.markedReadOnOpen).toBe(false);
    expect(refreshWithReferer.article.read).toBe(0);
    expect(refreshWithReferer.article.hidden).toBe(0);

    const refreshNoReferer = (await load({
      params: { id: 'art-gate-1' },
      locals: { sessionId: 'sess-initial' },
      isDataRequest: true,
      request: new Request('http://localhost/articles/art-gate-1/__data.json'),
      url: new URL('http://localhost/articles/art-gate-1'),
    } as never)) as {
      article: { read: number; hidden: number };
      markedReadOnOpen: boolean;
    };
    expect(refreshNoReferer.markedReadOnOpen).toBe(false);
    expect(refreshNoReferer.article.read).toBe(0);
    expect(refreshNoReferer.article.hidden).toBe(0);

    const redirectTarget = withPostLoginReaderGate('/articles/art-gate-1');
    expect(redirectTarget).toBe('/articles/art-gate-1?skipOpen=1');

    const postLoginSession = createSession();
    markPostLoginReaderReturn(postLoginSession.id, '/articles/art-gate-1');

    const loginReturnLoad = (await load({
      params: { id: 'art-gate-1' },
      locals: { sessionId: postLoginSession.id },
      isDataRequest: false,
      request: new Request(`http://localhost${redirectTarget}`),
      url: new URL(`http://localhost${redirectTarget}`),
    } as never)) as {
      article: { read: number; hidden: number };
      markedReadOnOpen: boolean;
    };
    expect(loginReturnLoad.markedReadOnOpen).toBe(false);
    expect(loginReturnLoad.article.read).toBe(0);
    expect(loginReturnLoad.article.hidden).toBe(0);

    domEnv = setupDomWithUrl('http://localhost/articles/art-gate-1?skipOpen=1');
    pageState.page.url = new URL(
      'http://localhost/articles/art-gate-1?skipOpen=1',
    );
    pageState.page.params = { id: 'art-gate-1' };

    await enqueueOfflineMutation('admin', {
      articleId: 'art-gate-1',
      type: 'unread',
      blockedStatus: 401,
    });
    await enqueueOfflineMutation('admin', {
      articleId: 'art-gate-1',
      type: 'restore',
      blockedStatus: 401,
    });

    mounted = mount(ArticleReaderPage, {
      target: domEnv.container,
      props: {
        data: {
          ...layoutData,
          article: {
            id: 'art-gate-1',
            feed_id: 'feed-gate',
            feed_title: 'Gate Feed',
            url: 'https://example.com/art-gate-1',
            title: 'Reader Gate Story',
            summary: 'Summary text.',
            content: '<p>Full reader body for testing passive open gating.</p>',
            read: 1,
            saved: 0,
            hidden: 1,
            explicitly_hidden: 1,
            hide_reason: 'manual_hide',
            thumbs_up: 0,
            thumbs_down: 0,
            rejected: 0,
            boosted: 0,
            body_origin: 'feed',
          },
          mode: 'app',
          markedReadOnOpen: false,
          crawlStatus: 'idle',
          neighbors: { prev: null, next: null },
        } as never,
      },
    });
    flushSync();

    await vi.waitFor(() => {
      const readToggleBtn = domEnv!.container.querySelector(
        'button[aria-label="Read article"]',
      );
      const hideBtn = domEnv!.container.querySelector(
        'button[aria-label="Hide article"]',
      );
      expect(readToggleBtn).not.toBeNull();
      expect(readToggleBtn?.getAttribute('aria-pressed')).toBe('false');
      expect(readToggleBtn?.getAttribute('title')).toBe('Mark as read (m)');
      expect(hideBtn).not.toBeNull();
    });
  });

  it('AC 6: static/offline.js renders an offline sign-in notice at /login and sets needsSignIn with safeReturnTo on HTTP 401', async () => {
    const offlineHtml = readFileSync(
      resolve(process.cwd(), 'static/offline.html'),
      'utf8',
    );
    const offlineScript = readFileSync(
      resolve(process.cwd(), 'static/offline.js'),
      'utf8',
    );

    const runOfflineShell = async (options: {
      pathname: string;
      search: string;
      onLine: boolean;
      articles?: unknown[];
      outbox?: Array<Record<string, unknown>>;
      fetchImpl?: (url: string) => Promise<{ ok: boolean; status: number }>;
    }) => {
      const dom = parseHTML(offlineHtml);
      const outboxRecords = options.outbox ?? [];
      const makeIdbReq = <T>(result: T) => {
        const req: {
          result: T;
          onsuccess?: (() => void) | null;
          onerror?: (() => void) | null;
        } = { result };
        queueMicrotask(() => {
          if (typeof req.onsuccess === 'function') req.onsuccess();
        });
        return req;
      };
      const fakeIndexedDB = {
        open: () => {
          const req: Record<string, unknown> = {
            result: {
              objectStoreNames: { contains: () => true },
              transaction: () => {
                const tx: Record<string, unknown> = {
                  objectStore: (name: string) => ({
                    get: (key: string) =>
                      makeIdbReq(
                        key === 'active-scope'
                          ? { key: 'active-scope', value: 'admin' }
                          : name === 'outbox'
                            ? outboxRecords.find((item) => item.id === key)
                            : undefined,
                      ),
                    getAll: () =>
                      makeIdbReq(
                        name === 'articles'
                          ? (options.articles ?? [])
                          : name === 'outbox'
                            ? [...outboxRecords]
                            : [],
                      ),
                    put: (record: Record<string, unknown>) => {
                      if (name === 'outbox') {
                        const idx = outboxRecords.findIndex(
                          (item) => item.id === record.id,
                        );
                        if (idx >= 0) outboxRecords[idx] = record;
                        else outboxRecords.push(record);
                      }
                      return makeIdbReq(undefined);
                    },
                    delete: (id: string) => {
                      if (name === 'outbox') {
                        const idx = outboxRecords.findIndex(
                          (item) => item.id === id,
                        );
                        if (idx >= 0) outboxRecords.splice(idx, 1);
                      }
                      return makeIdbReq(undefined);
                    },
                  }),
                };
                setTimeout(() => {
                  if (typeof tx.oncomplete === 'function') tx.oncomplete();
                }, 0);
                return tx;
              },
            },
          };
          queueMicrotask(() => {
            if (typeof req.onsuccess === 'function') req.onsuccess();
          });
          return req;
        },
      };

      const fakeLocation = {
        pathname: options.pathname,
        search: options.search,
        hash: '',
        origin: 'http://localhost:4173',
        reload: () => undefined,
      };
      const SafeURL = class extends URL {
        constructor(input: string | URL, base?: string | URL) {
          super(input, base ?? 'http://localhost:4173');
        }
      };
      const fakeWindow = {
        location: fakeLocation,
        addEventListener: () => undefined,
      };

      const runScript = new Function(
        'window',
        'document',
        'location',
        'navigator',
        'indexedDB',
        'fetch',
        'Element',
        'HTMLElement',
        'HTMLAnchorElement',
        'HTMLInputElement',
        'Node',
        'DOMParser',
        'URL',
        'URLSearchParams',
        offlineScript,
      );

      runScript(
        fakeWindow,
        dom.document,
        fakeLocation,
        { onLine: options.onLine },
        fakeIndexedDB,
        options.fetchImpl ?? (async () => ({ ok: true, status: 200 })),
        dom.Element,
        dom.HTMLElement,
        dom.HTMLAnchorElement,
        dom.HTMLInputElement,
        dom.Node,
        dom.DOMParser,
        SafeURL,
        URLSearchParams,
      );

      await new Promise((r) => setTimeout(r, 60));
      return { document: dom.document, outboxRecords };
    };

    const loginView = await runOfflineShell({
      pathname: '/login',
      search: '?returnTo=%2Frecovery',
      onLine: false,
      articles: [
        {
          scope: 'admin',
          id: 'stream-1',
          title: 'Cached Stream Card Should Not Appear On Login',
          feed_title: 'Stream Feed',
          read: 0,
          saved: 0,
          hidden: 0,
        },
      ],
    });
    const loginNotice = loginView.document.querySelector(
      '[data-offline-login-notice]',
    );
    expect(loginNotice).not.toBeNull();
    expect(loginNotice?.textContent).toContain('Sign-in needs network access');
    expect(loginView.document.body.textContent).not.toContain(
      'Cached Stream Card Should Not Appear On Login',
    );
    const returnLink = loginNotice?.querySelector('a');
    expect(returnLink?.getAttribute('href')).toBe('/recovery');

    const unsafeLoginView = await runOfflineShell({
      pathname: '/login',
      search: '?returnTo=%2F%2Fevil.example',
      onLine: false,
    });
    expect(
      unsafeLoginView.document
        .querySelector('[data-offline-login-notice] a')
        ?.getAttribute('href'),
    ).toBe('/');

    const blockedReplay = await runOfflineShell({
      pathname: '/saved',
      search: '?q=rust',
      onLine: true,
      outbox: [
        {
          id: 'mut-401',
          idempotencyKey: 'idem-401',
          dedupeKey: 'save:art-1',
          scope: 'admin',
          articleId: 'art-1',
          type: 'save',
          sequence: 1,
          queuedAt: 100,
          nextAttemptAt: 0,
          attempts: 0,
          state: 'pending',
        },
      ],
      fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
    });

    expect(blockedReplay.outboxRecords[0]?.state).toBe('blocked');
    expect(blockedReplay.outboxRecords[0]?.blockedStatus).toBe(401);
    const statusSignInLink = blockedReplay.document.querySelector('#status a');
    expect(statusSignInLink?.getAttribute('href')).toBe(
      '/login?returnTo=%2Fsaved%3Fq%3Drust',
    );
  });
});
