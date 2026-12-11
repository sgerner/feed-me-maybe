import { flushSync, mount, settled, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  disableScrollHandling: () => {},
  goto: vi.fn(),
  invalidate: vi.fn(),
  onNavigate: () => {},
  preloadCode: async () => {},
  preloadData: async () => ({ type: 'loaded', status: 200, data: {} }),
  refreshAll: vi.fn(),
  snapshot: () => {},
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const offlineMocks = vi.hoisted(() => ({
  getCachedArticles: vi.fn<(...args: any[]) => Promise<any[]>>(async () => []),
}));

const pageState = vi.hoisted(() => ({
  page: null as unknown as {
    url: URL;
    state: Record<string, unknown>;
    data: Record<string, unknown>;
  },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => ({
  get page() {
    return pageState.page;
  },
}));
vi.mock('svelte/transition', () => ({
  fade: () => ({ duration: 0 }),
  fly: () => ({ duration: 0 }),
}));
vi.mock('#lib/client/csrf.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/client/csrf.ts')>();
  return {
    ...actual,
    fetchWithCsrf: (...args: any[]) => csrfMocks.fetchWithCsrf(...args),
  };
});
vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    getCachedArticles: (...args: any[]) =>
      offlineMocks.getCachedArticles(...args),
  };
});

import MemoryPageClient from './settings/memory/+page.svelte';
import SearchPageClient from './search/+page.svelte';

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
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('Memory and Search client navigation contracts', () => {
  let env: DomTestEnv;
  let localStorageMock: Storage;
  let sessionStorageMock: Storage;
  let reactivePage: {
    current: {
      url: URL;
      state: Record<string, unknown>;
      data: Record<string, unknown>;
    };
  };
  const mountedComponents: Array<Record<string, unknown>> = [];

  function setClientPageState(next: {
    url?: string;
    state?: Record<string, unknown>;
    data?: Record<string, unknown>;
  }) {
    reactivePage.current = {
      url:
        next.url !== undefined ? new URL(next.url) : reactivePage.current.url,
      state: next.state !== undefined ? next.state : reactivePage.current.state,
      data: next.data !== undefined ? next.data : reactivePage.current.data,
    };
  }

  function getClientPageSnapshot() {
    return {
      url: reactivePage.current.url,
      state: reactivePage.current.state,
      data: reactivePage.current.data,
    };
  }

  async function flushAsyncWork() {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
    await settled();
    flushSync();
  }

  function prepareMount(href: string): HTMLElement {
    localStorageMock.clear();
    sessionStorageMock.clear();
    Object.defineProperty(env.window, 'location', {
      configurable: true,
      writable: true,
      value: new URL(href),
    });
    const mainEl = env.document.createElement('main');
    mainEl.id = 'main-content';
    mainEl.setAttribute('tabindex', '-1');
    const target = env.document.createElement('div');
    mainEl.appendChild(target);
    env.container.innerHTML = '';
    env.container.appendChild(mainEl);
    return target;
  }

  beforeEach(() => {
    env = setupDomTestEnv();
    const selectProto = Object.getPrototypeOf(
      env.document.createElement('select'),
    ) as object;
    if (!Object.getOwnPropertyDescriptor(selectProto, 'value')?.set) {
      Object.defineProperty(selectProto, 'value', {
        configurable: true,
        get(this: HTMLSelectElement) {
          return (
            this.getAttribute('value') ??
            this.querySelector('option')?.getAttribute('value') ??
            ''
          );
        },
        set(this: HTMLSelectElement, next: unknown) {
          this.setAttribute('value', next == null ? '' : String(next));
        },
      });
    }
    const optionProto = Object.getPrototypeOf(
      env.document.createElement('option'),
    ) as object;
    if (!Object.getOwnPropertyDescriptor(optionProto, 'value')?.set) {
      Object.defineProperty(optionProto, 'value', {
        configurable: true,
        get(this: HTMLOptionElement) {
          return this.getAttribute('value') ?? this.textContent ?? '';
        },
        set(this: HTMLOptionElement, next: unknown) {
          this.setAttribute('value', next == null ? '' : String(next));
        },
      });
    }

    localStorageMock = createStorageMock();
    sessionStorageMock = createStorageMock();
    vi.stubGlobal('localStorage', localStorageMock);
    vi.stubGlobal('sessionStorage', sessionStorageMock);
    Object.defineProperty(env.window, 'localStorage', {
      configurable: true,
      writable: true,
      value: localStorageMock,
    });
    Object.defineProperty(env.window, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    reactivePage = createReactiveBox({
      url: new URL('http://localhost/search'),
      state: {} as Record<string, unknown>,
      data: {
        userId: 'admin',
        sessionId: 'test-session',
        pinnedSearches: [],
      } as Record<string, unknown>,
    });
    Object.defineProperty(pageState, 'page', {
      get: () => reactivePage.current,
      configurable: true,
    });

    navMocks.afterNavigate.mockReset();
    navMocks.beforeNavigate.mockReset();
    navMocks.goto.mockReset();
    navMocks.invalidate.mockReset();
    navMocks.refreshAll.mockReset();
    csrfMocks.fetchWithCsrf.mockReset();
    offlineMocks.getCachedArticles.mockReset().mockResolvedValue([]);
  });

  afterEach(async () => {
    while (mountedComponents.length > 0) {
      const instance = mountedComponents.pop();
      if (instance) await unmount(instance);
    }
    env.cleanup();
    vi.unstubAllGlobals();
  });

  it('omits deprecated invalidateAll and replaceState stubs from the $app/navigation mock', () => {
    expect('invalidateAll' in navMocks).toBe(false);
    expect('replaceState' in navMocks).toBe(false);
    expect(typeof navMocks.refreshAll).toBe('function');
    expect(typeof navMocks.goto).toBe('function');
  });

  it('awaits refreshAll() across /settings/memory delete, reset, single restore, and bulk restore while preserving page.state', async () => {
    const target = prepareMount('http://localhost/settings/memory');
    vi.stubGlobal('navigator', { userAgent: 'Linkedom', onLine: true });

    csrfMocks.fetchWithCsrf.mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    navMocks.refreshAll.mockImplementation(async () => undefined);

    const preservedState = { filterDrawer: 'open' };
    setClientPageState({
      url: 'http://localhost/settings/memory',
      state: preservedState,
      data: { userId: 'admin', sessionId: 'test-session' },
    });

    const instance = mount(MemoryPageClient, {
      target,
      props: {
        data: {
          preferences: [
            {
              id: 'pref-1',
              polarity: 'positive',
              type: 'topic',
              label: 'topic:distributed_systems',
              displayLabel: 'Distributed Systems',
              displayType: 'Topic',
              strength: 0.85,
              evidence_count: 3,
            },
            {
              id: 'pref-2',
              polarity: 'negative',
              type: 'author',
              label: 'author:spam_bot',
              displayLabel: 'Spam Bot',
              displayType: 'Author',
              strength: 0.6,
              evidence_count: 2,
            },
          ],
          archivedPreferences: [
            {
              id: 'arch-1',
              polarity: 'positive',
              type: 'topic',
              label: 'topic:sqlite',
              displayLabel: 'SQLite',
              displayType: 'Topic',
              strength: 0.9,
              evidence_count: 4,
              archive_reason: 'user_deleted',
            },
            {
              id: 'arch-2',
              polarity: 'negative',
              type: 'signal',
              label: 'signal:clickbait',
              displayLabel: 'Clickbait',
              displayType: 'Quality Signal',
              strength: 0.5,
              evidence_count: 2,
              archive_reason: 'reset_training',
            },
          ],
        } as any,
      },
    });
    mountedComponents.push(instance);
    flushSync();

    // 1. Delete single preference via updateTraining
    (env.document.getElementById('delete-pref-pref-1') as HTMLElement).click();
    flushSync();
    await settled();
    (
      env.document.getElementById('confirm-delete-pref-pref-1') as HTMLElement
    ).click();
    await settled();
    flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(
      env.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('Preference removed.');
    expect(getClientPageSnapshot().state).toEqual(preservedState);

    // 2. Reset all training via updateTraining
    (
      env.document.getElementById('reset-training-trigger') as HTMLElement
    ).click();
    flushSync();
    await settled();
    (
      env.document.getElementById('confirm-reset-training') as HTMLElement
    ).click();
    await settled();
    flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(2);
    expect(
      env.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('Training data reset.');
    expect(getClientPageSnapshot().state).toEqual(preservedState);

    // 3. Single restore via restorePreference
    (env.document.getElementById('restore-pref-arch-1') as HTMLElement).click();
    await settled();
    flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(3);
    expect(
      env.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('Preference restored.');
    expect(getClientPageSnapshot().state).toEqual(preservedState);

    // 4. Bulk restore via restoreAllArchived
    (
      env.document.getElementById('restore-all-archived-prefs') as HTMLElement
    ).click();
    await settled();
    flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(4);
    expect(
      env.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toContain('preferences restored.');
    expect(getClientPageSnapshot().state).toEqual(preservedState);
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(4);
  });

  it('ignores rejected refreshAll() calls in /settings/memory outside an initialized router', async () => {
    const target = prepareMount('http://localhost/settings/memory');
    vi.stubGlobal('navigator', { userAgent: 'Linkedom', onLine: true });

    csrfMocks.fetchWithCsrf.mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    navMocks.refreshAll.mockRejectedValue(
      new Error('Cannot call refreshAll(...) before router start'),
    );

    setClientPageState({
      url: 'http://localhost/settings/memory',
      state: { tab: 'memory' },
      data: { userId: 'admin', sessionId: 'test-session' },
    });

    const instance = mount(MemoryPageClient, {
      target,
      props: {
        data: {
          preferences: [
            {
              id: 'pref-1',
              polarity: 'positive',
              type: 'topic',
              label: 'topic:rust',
              displayLabel: 'Rust',
              displayType: 'Topic',
              strength: 0.8,
              evidence_count: 2,
            },
          ],
          archivedPreferences: [
            {
              id: 'arch-1',
              polarity: 'positive',
              type: 'topic',
              label: 'topic:sqlite',
              displayLabel: 'SQLite',
              displayType: 'Topic',
              strength: 0.9,
              evidence_count: 4,
              archive_reason: 'user_deleted',
            },
            {
              id: 'arch-2',
              polarity: 'negative',
              type: 'author',
              label: 'author:jane_doe',
              displayLabel: 'Jane Doe',
              displayType: 'Author',
              strength: 0.7,
              evidence_count: 2,
              archive_reason: 'user_deleted',
            },
          ],
        } as any,
      },
    });
    mountedComponents.push(instance);
    flushSync();

    (env.document.getElementById('delete-pref-pref-1') as HTMLElement).click();
    flushSync();
    await settled();
    (
      env.document.getElementById('confirm-delete-pref-pref-1') as HTMLElement
    ).click();
    await settled();
    flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(env.document.querySelector('[role="alert"]')).toBeNull();
    expect(
      env.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('Preference removed.');

    (env.document.getElementById('restore-pref-arch-1') as HTMLElement).click();
    await settled();
    flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(2);
    expect(env.document.querySelector('[role="alert"]')).toBeNull();
    expect(
      env.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('Preference restored.');

    (
      env.document.getElementById('restore-all-archived-prefs') as HTMLElement
    ).click();
    await settled();
    flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(3);
    expect(env.document.querySelector('[role="alert"]')).toBeNull();
    expect(
      env.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('2 preferences restored.');
  });

  it('syncs offline /search URLs with shallow goto({ state, shallow: true, replace: true, reset: false }) without duplicate searches or snapshot writes', async () => {
    const target = prepareMount('http://localhost/search');
    vi.stubGlobal('navigator', { userAgent: 'Linkedom', onLine: false });
    const onlineFetchSpy = vi.fn(async () => {
      throw new Error('Unexpected network fetch while offline');
    });
    vi.stubGlobal('fetch', onlineFetchSpy);

    const beforeNavigateCallbacks: Array<
      (nav: { to: { url: URL } | null; shallow: boolean; type: string }) => void
    > = [];
    navMocks.beforeNavigate.mockImplementation((cb) => {
      beforeNavigateCallbacks.push(cb);
    });

    const initialState = { scrollAnchor: 'offline-shelf' };
    setClientPageState({
      url: 'http://localhost/search',
      state: initialState,
      data: {
        userId: 'admin',
        sessionId: 'test-session',
        pinnedSearches: [],
      },
    });

    navMocks.goto.mockImplementation(
      async (
        gotoTarget: string | URL,
        opts?: {
          state?: Record<string, unknown>;
          shallow?: boolean;
          replace?: boolean;
          reset?: boolean;
        },
      ) => {
        const nextUrl = new URL(String(gotoTarget), 'http://localhost');
        for (const cb of beforeNavigateCallbacks) {
          cb({
            to: { url: nextUrl },
            shallow: Boolean(opts?.shallow),
            type: 'goto',
          });
        }
        Object.defineProperty(env.window, 'location', {
          configurable: true,
          writable: true,
          value: nextUrl,
        });
        setClientPageState({
          url: nextUrl.href,
          state: opts?.state ?? {},
        });
      },
    );

    offlineMocks.getCachedArticles.mockResolvedValue([
      {
        id: 'art-sqlite-1',
        feed_id: 'feed-db',
        feed_title: 'Database Internals',
        url: 'https://example.com/sqlite-wal',
        title: 'SQLite WAL Internals',
        summary: 'Write-ahead logging deep dive.',
        content: 'Detailed notes on SQLite WAL checkpoints.',
        published_at: 1_700_000_000_000,
        fetched_at: 1_700_000_000_000,
        read: false,
        saved: true,
        hidden: false,
        rejected: false,
      },
    ]);

    const instance = mount(SearchPageClient, {
      target,
      props: {
        data: {
          savedSearches: [],
          feeds: [{ id: 'feed-db', title: 'Database Internals', enabled: 1 }],
        } as any,
      },
    });
    mountedComponents.push(instance);
    flushSync();
    await settled();

    const input = env.document.getElementById(
      'search-query',
    ) as HTMLInputElement;
    input.value = 'sqlite';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const form = input.closest('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushAsyncWork();

    expect(onlineFetchSpy).not.toHaveBeenCalled();
    expect(navMocks.goto).toHaveBeenCalledTimes(1);
    expect(navMocks.goto).toHaveBeenCalledWith(
      '/search?q=sqlite&sort=relevance',
      {
        state: initialState,
        shallow: true,
        replace: true,
        reset: false,
      },
    );
    expect(offlineMocks.getCachedArticles).toHaveBeenCalledTimes(1);
    expect(sessionStorageMock.length).toBe(0);
    expect(getClientPageSnapshot().state).toEqual(initialState);
    expect(
      env.document.querySelector('[data-article-id="art-sqlite-1"]')
        ?.textContent,
    ).toContain('SQLite WAL Internals');
    expect(
      env.document.querySelector('p[role="status"]')?.textContent?.trim(),
    ).toBe('Showing 1 cached match from your offline reading shelf.');
  });

  it('catches rejected shallow goto() calls during offline /search URL sync in non-router contexts', async () => {
    const target = prepareMount('http://localhost/search');
    vi.stubGlobal('navigator', { userAgent: 'Linkedom', onLine: false });

    const initialState = { preserved: true };
    setClientPageState({
      url: 'http://localhost/search',
      state: initialState,
      data: {
        userId: 'admin',
        sessionId: 'test-session',
        pinnedSearches: [],
      },
    });

    navMocks.goto.mockRejectedValueOnce(
      new Error('Cannot call goto(...) before router initialization'),
    );

    offlineMocks.getCachedArticles.mockResolvedValue([
      {
        id: 'art-offline-2',
        feed_id: 'feed-db',
        feed_title: 'Database Internals',
        url: 'https://example.com/offline-fts',
        title: 'Offline FTS5 Ranking',
        summary: 'Local search fallback.',
        content: 'Cached offline story body.',
        published_at: 1_700_000_100_000,
        fetched_at: 1_700_000_100_000,
        read: false,
        saved: true,
        hidden: false,
        rejected: false,
      },
    ]);

    const instance = mount(SearchPageClient, {
      target,
      props: {
        data: {
          savedSearches: [],
          feeds: [{ id: 'feed-db', title: 'Database Internals', enabled: 1 }],
        } as any,
      },
    });
    mountedComponents.push(instance);
    flushSync();
    await settled();

    const input = env.document.getElementById(
      'search-query',
    ) as HTMLInputElement;
    input.value = 'offline';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const form = input.closest('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushAsyncWork();

    expect(navMocks.goto).toHaveBeenCalledTimes(1);
    expect(navMocks.goto).toHaveBeenCalledWith(
      '/search?q=offline&sort=relevance',
      {
        state: initialState,
        shallow: true,
        replace: true,
        reset: false,
      },
    );
    expect(
      env.document.querySelector('[data-article-id="art-offline-2"]')
        ?.textContent,
    ).toContain('Offline FTS5 Ranking');
    expect(env.document.body.textContent).not.toContain(
      'Offline search is unavailable right now.',
    );
    expect(
      env.document.querySelector('p[role="status"]')?.textContent?.trim(),
    ).toBe('Showing 1 cached match from your offline reading shelf.');
  });
});
