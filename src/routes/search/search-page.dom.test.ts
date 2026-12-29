import { flushSync, mount, tick, unmount } from 'svelte';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  setInputValue,
  setupDomTestEnv,
  type DomTestEnv,
} from '#lib/test-utils/dom.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import {
  clearSessionExpired,
  isSessionExpired,
  markSessionExpired,
} from '#lib/client/auth.ts';
import { OFFLINE_SYNC_RECONCILED_EVENT } from '#lib/client/triage.ts';

const beforeNavigateCallbacks = vi.hoisted(
  () =>
    new Set<
      (navigation: {
        to: { url: URL } | null;
        type: 'link' | 'goto' | 'popstate' | 'leave';
      }) => void
    >(),
);

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(
    (
      cb: (navigation: {
        to: { url: URL } | null;
        type: 'link' | 'goto' | 'popstate' | 'leave';
      }) => void,
    ) => {
      beforeNavigateCallbacks.add(cb);
    },
  ),
  goto: vi.fn(
    async (_target: string | URL, _opts?: Record<string, unknown>) => undefined,
  ),
  invalidate: vi.fn(async (_href?: string) => undefined),
  invalidateAll: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
  replaceState: vi.fn(),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const offlineMocks = vi.hoisted(() => ({
  getCachedArticles: vi.fn(async (): Promise<any[]> => []),
  searchCachedArticles: vi.fn(
    (
      articles: unknown[],
      options: { query: string; sort: 'recent' | 'oldest' | 'relevance' },
    ) => ({
      articles,
      total: articles.length,
      sort: options.sort,
    }),
  ),
  cacheArticles: vi.fn(async () => undefined),
  enqueueOfflineMutation: vi.fn(async () => undefined),
  getCachedOfflineGlobalSettings: vi.fn(() => null),
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT: 'feed-me-maybe:private-data-cleared',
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
vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    ...offlineMocks,
  };
});

import SearchPage from './+page.svelte';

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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushAsync(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
    await tick();
  }
  flushSync();
}

describe('/search +page.svelte fallback, live updates, pin toggle, and undo deletion', () => {
  let env: DomTestEnv;
  let mainEl: HTMLElement;
  let mounted: Record<string, unknown> | null = null;
  let fetchMock: Mock<(...args: any[]) => any>;
  let reactivePage: {
    current: {
      url: URL;
      state: Record<string, unknown>;
      data: Record<string, unknown>;
    };
  };

  function setTestUrl(rawUrl: string): URL {
    const next = new URL(rawUrl);
    Object.defineProperty(env.window, 'location', {
      value: next,
      configurable: true,
    });
    reactivePage.current = {
      ...reactivePage.current,
      url: next,
    };
    return next;
  }

  beforeEach(() => {
    beforeNavigateCallbacks.clear();
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }

    env = setupDomTestEnv();
    const selectProto = Object.getPrototypeOf(
      env.document.createElement('select'),
    ) as object;
    if (!Object.getOwnPropertyDescriptor(selectProto, 'value')?.set) {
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
    }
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
    const initialUrl = new URL('http://localhost/search');
    Object.defineProperty(env.window, 'location', {
      value: initialUrl,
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
      get: () =>
        820 + mainEl.querySelectorAll('[data-article-id]').length * 180,
      configurable: true,
    });
    env.container.appendChild(mainEl);

    vi.stubGlobal('localStorage', createStorageMock());
    vi.stubGlobal('sessionStorage', createStorageMock());
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    csrfMocks.fetchWithCsrf.mockReset();
    offlineMocks.getCachedArticles.mockReset().mockResolvedValue([]);

    navMocks.goto.mockImplementation(async (target: string | URL) => {
      const resolved = new URL(String(target), 'http://localhost');
      setTestUrl(resolved.href);
    });
    navMocks.invalidate.mockReset().mockResolvedValue(undefined);

    reactivePage = createReactiveBox({
      url: initialUrl,
      state: {},
      data: {
        sessionId: 'sess-1',
        userId: 'reader',
        feeds: [{ id: 'f1', title: 'Systems Daily', category: 'Tech' }],
        feedCategories: ['Tech'],
        savedSearches: [],
        pinnedSearches: [],
        totalFeeds: 1,
        pausedFeeds: 0,
        globalSettings: {
          articleOpenMode: 'app',
          hideOnOpen: false,
        },
      },
    });
    Object.defineProperty(pageState, 'page', {
      get: () => reactivePage.current,
      configurable: true,
    });
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    vi.useRealTimers();
    env.cleanup();
  });

  it('offers an in-place Show all matches empty-state fallback when an is:unread search returns zero stories', async () => {
    setTestUrl('http://localhost/search?q=quantum+is%3Aunread&sort=relevance');

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      const q = url.searchParams.get('q');
      if (q === 'quantum is:unread') {
        return jsonResponse({
          articles: [],
          total: 0,
          sort: 'relevance',
          nextCursor: null,
        });
      }
      if (q === 'quantum') {
        return jsonResponse({
          articles: [
            {
              id: 'art-read-1',
              feedId: 'f1',
              feedTitle: 'Systems Daily',
              url: 'https://example.com/read-1',
              title: 'Quantum Read Archive Story',
              read: 1,
              saved: 0,
              hidden: 0,
            },
          ],
          total: 1,
          sort: 'relevance',
          nextCursor: null,
        });
      }
      throw new Error(`Unexpected fetch: ${url.href}`);
    });

    mounted = mount(SearchPage, {
      target: mainEl,
      props: { data: { savedSearches: [] } as any },
    });
    await flushAsync();

    expect(mainEl.textContent).toContain('No unread stories matched');
    const showAllBtn = Array.from(mainEl.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Show all matches',
    );
    expect(showAllBtn).toBeDefined();
    expect(
      Array.from(mainEl.querySelectorAll('a')).find(
        (link) => link.textContent?.trim() === 'Return to the feed',
      ),
    ).toBeUndefined();

    showAllBtn!.click();
    await flushAsync();

    expect(navMocks.goto).toHaveBeenCalledWith(
      '/search?q=quantum&sort=relevance',
      {
        state: reactivePage.current.state,
        shallow: true,
        replace: true,
        reset: false,
      },
    );
    const searchInput = mainEl.querySelector(
      '#search-query',
    ) as HTMLInputElement;
    expect(searchInput.value).toBe('quantum');
    expect(mainEl.textContent).toContain('Quantum Read Archive Story');
  });

  it('prepends new matches on recent sort while preserving scroll, and shows a refresh banner on relevance sort', async () => {
    vi.useFakeTimers();
    setTestUrl('http://localhost/search?q=quantum+is%3Aunread&sort=recent');

    let phase: 'initial' | 'live' = 'initial';
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      const sort = url.searchParams.get('sort');
      if (phase === 'initial') {
        return jsonResponse({
          articles: [
            {
              id: 'art-1',
              feedId: 'f1',
              feedTitle: 'Systems Daily',
              url: 'https://example.com/1',
              title: 'Existing Quantum Story',
              read: 0,
            },
          ],
          total: 1,
          sort: sort === 'relevance' ? 'relevance' : 'recent',
          nextCursor: null,
        });
      }
      return jsonResponse({
        articles: [
          {
            id: 'art-2',
            feedId: 'f1',
            feedTitle: 'Systems Daily',
            url: 'https://example.com/2',
            title: 'Fresh Live Quantum Story',
            read: 0,
          },
          {
            id: 'art-1',
            feedId: 'f1',
            feedTitle: 'Systems Daily',
            url: 'https://example.com/1',
            title: 'Existing Quantum Story',
            read: 0,
          },
        ],
        total: 2,
        sort: sort === 'relevance' ? 'relevance' : 'recent',
        nextCursor: null,
      });
    });

    mounted = mount(SearchPage, {
      target: mainEl,
      props: { data: { savedSearches: [] } as any },
    });
    await flushAsync();

    expect(mainEl.textContent).toContain('Existing Quantum Story');

    // Simulate user scrolled down before new recent match arrives
    mainEl.scrollTop = 240;
    phase = 'live';

    env.window.dispatchEvent(
      new CustomEvent('feed-me-maybe:new-articles', {
        detail: { ids: ['art-2'], feedId: 'f1' },
      }),
    );
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    const cards = Array.from(mainEl.querySelectorAll('[data-article-id]')).map(
      (node) => node.getAttribute('data-article-id'),
    );
    expect(cards).toEqual(['art-2', 'art-1']);
    expect(mainEl.scrollTop).toBe(420);
    expect(mainEl.querySelector('[data-search-live-refresh]')).toBeNull();

    // Switch to relevance sort: new matches show a refresh button instead of mutating order
    phase = 'initial';
    setTestUrl('http://localhost/search?q=quantum+is%3Aunread&sort=relevance');
    flushSync();
    await flushAsync();

    expect(
      Array.from(mainEl.querySelectorAll('[data-article-id]')).map((n) =>
        n.getAttribute('data-article-id'),
      ),
    ).toEqual(['art-1']);

    phase = 'live';
    env.window.dispatchEvent(
      new CustomEvent('feed-me-maybe:new-articles', {
        detail: { ids: ['art-2'], feedId: 'f1' },
      }),
    );
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    // Order stays intact until Refresh results is clicked
    expect(
      Array.from(mainEl.querySelectorAll('[data-article-id]')).map((n) =>
        n.getAttribute('data-article-id'),
      ),
    ).toEqual(['art-1']);
    const refreshBanner = mainEl.querySelector('[data-search-live-refresh]');
    expect(refreshBanner).not.toBeNull();
    expect(refreshBanner?.textContent).toContain(
      '1 new matching story arrived.',
    );

    const refreshBtn = refreshBanner?.querySelector(
      'button',
    ) as HTMLButtonElement;
    refreshBtn.click();
    await flushAsync();

    expect(mainEl.querySelector('[data-search-live-refresh]')).toBeNull();
    expect(
      Array.from(mainEl.querySelectorAll('[data-article-id]')).map((n) =>
        n.getAttribute('data-article-id'),
      ),
    ).toEqual(['art-2', 'art-1']);
  });

  it('skips live /api/search background fetches when viewing offline cached search results', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { onLine: false });
    offlineMocks.getCachedArticles.mockResolvedValue([
      {
        id: 'cached-1',
        title: 'Offline Quantum Story',
        url: 'https://example.com/offline-1',
        read: false,
      } as any,
    ]);

    setTestUrl('http://localhost/search?q=quantum+is%3Aunread&sort=recent');

    mounted = mount(SearchPage, {
      target: mainEl,
      props: { data: { savedSearches: [] } as any },
    });
    await flushAsync();

    expect(mainEl.querySelector('[data-offline-search-notice]')).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    env.window.dispatchEvent(
      new CustomEvent('feed-me-maybe:new-articles', {
        detail: { ids: ['art-live-ignored'], feedId: 'f1' },
      }),
    );
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('re-runs runSearch(false) when re-clicking an active pinned search link', async () => {
    const activeHref = '/search?q=quantum+is%3Aunread&sort=relevance';
    setTestUrl(`http://localhost${activeHref}`);

    let callCount = 0;
    fetchMock.mockImplementation(async () => {
      callCount += 1;
      return jsonResponse({
        articles: [
          {
            id: `art-run-${callCount}`,
            feedId: 'f1',
            feedTitle: 'Systems Daily',
            url: `https://example.com/${callCount}`,
            title: `Quantum Run ${callCount}`,
            read: 0,
          },
        ],
        total: 1,
        sort: 'relevance',
        nextCursor: null,
      });
    });

    const pinnedLink = env.document.createElement('a');
    pinnedLink.setAttribute('href', activeHref);
    pinnedLink.setAttribute('data-pinned-search-id', 'ss-1');
    pinnedLink.textContent = 'Quantum Monitor';
    env.container.appendChild(pinnedLink);

    mounted = mount(SearchPage, {
      target: mainEl,
      props: { data: { savedSearches: [] } as any },
    });
    await flushAsync();

    expect(callCount).toBe(1);
    expect(mainEl.textContent).toContain('Quantum Run 1');

    // Re-click via sidebar pinned link click
    pinnedLink.click();
    await flushAsync();

    expect(callCount).toBe(2);
    expect(mainEl.textContent).toContain('Quantum Run 2');

    // Also verify SvelteKit link-type beforeNavigate + same-search URL update
    const targetUrl = new URL(`http://localhost${activeHref}`);
    for (const cb of beforeNavigateCallbacks) {
      cb({ to: { url: targetUrl }, type: 'link' });
    }
    setTestUrl(targetUrl.href);
    flushSync();
    await flushAsync();

    expect(callCount).toBe(3);
    expect(mainEl.textContent).toContain('Quantum Run 3');
  });

  it('binds Pin to sidebar (default true) in #save-search-form and replaces confirm() delete with Undo toast recreation', async () => {
    const confirmSpy = vi.fn();
    vi.stubGlobal('confirm', confirmSpy);

    setTestUrl('http://localhost/search?q=quantum&sort=relevance');

    fetchMock.mockResolvedValue(
      jsonResponse({
        articles: [
          {
            id: 'art-1',
            feedId: 'f1',
            feedTitle: 'Systems Daily',
            url: 'https://example.com/1',
            title: 'Quantum Story',
            read: 0,
          },
        ],
        total: 1,
        sort: 'relevance',
        nextCursor: null,
      }),
    );

    csrfMocks.fetchWithCsrf.mockImplementation(
      async (_url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (init?.method === 'POST') {
          const createdId =
            body.name === 'Unpinned Watch' ? 'ss-unpinned' : 'ss-restored-new';
          return jsonResponse(
            {
              search: {
                id: createdId,
                name: body.name,
                query: body.query,
                sort: body.sort ?? 'relevance',
                pinned: Boolean(body.pinned),
                unreadCount: 1,
                totalCount: 1,
                updatedAt: Date.now(),
              },
            },
            201,
          );
        }
        if (init?.method === 'DELETE') {
          return jsonResponse({ success: true });
        }
        throw new Error(`Unexpected CSRF request: ${init?.method}`);
      },
    );

    mounted = mount(SearchPage, {
      target: mainEl,
      props: {
        data: {
          savedSearches: [
            {
              id: 'ss-initial',
              name: 'QuantumPinned',
              query: 'quantum',
              sort: 'relevance',
              pinned: true,
              unreadCount: 1,
              totalCount: 3,
            },
          ],
        } as any,
      },
    });
    await flushAsync();

    // 1. Open Save search form: Pin to sidebar defaults to checked (true), uncheck to save unpinned
    const saveToggle = mainEl.querySelector(
      '#save-search-toggle',
    ) as HTMLButtonElement;
    saveToggle.click();
    await flushAsync();

    const pinCheckbox = mainEl.querySelector(
      '#saved-search-pinned',
    ) as HTMLInputElement;
    expect(pinCheckbox).not.toBeNull();
    expect(pinCheckbox.checked).toBe(true);

    pinCheckbox.checked = false;
    pinCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    const nameInput = mainEl.querySelector(
      '#saved-search-name',
    ) as HTMLInputElement;
    setInputValue(nameInput, 'Unpinned Watch');
    flushSync();

    const saveForm = mainEl.querySelector(
      '#save-search-form',
    ) as HTMLFormElement;
    saveForm.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushAsync();

    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/searches',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          name: 'Unpinned Watch',
          query: 'quantum',
          sort: 'relevance',
          pinned: false,
        }),
      }),
    );
    expect(
      mainEl.querySelector('[data-saved-search-row="ss-unpinned"]'),
    ).not.toBeNull();

    // Re-opening #save-search-form resets Pin to sidebar back to true
    saveToggle.click();
    await flushAsync();
    expect(
      (mainEl.querySelector('#saved-search-pinned') as HTMLInputElement)
        .checked,
    ).toBe(true);

    // 2. Delete saved search without calling confirm(), then Undo via toast action
    const deleteBtn = mainEl.querySelector(
      '[data-saved-search-delete="ss-initial"]',
    ) as HTMLButtonElement;
    expect(deleteBtn).not.toBeNull();
    deleteBtn.click();
    await flushAsync();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/searches',
      expect.objectContaining({
        method: 'DELETE',
        body: JSON.stringify({ id: 'ss-initial' }),
      }),
    );
    expect(
      mainEl.querySelector('[data-saved-search-row="ss-initial"]'),
    ).toBeNull();

    const activeToasts = getToasts();
    expect(activeToasts).toHaveLength(1);
    expect(activeToasts[0]?.message).toBe(
      'Deleted saved search "QuantumPinned"',
    );
    expect(activeToasts[0]?.action?.label).toBe('Undo');

    await activeToasts[0]?.action?.run();
    await flushAsync();

    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/searches',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          name: 'QuantumPinned',
          query: 'quantum',
          sort: 'relevance',
          pinned: true,
        }),
      }),
    );
    expect(
      mainEl.querySelector('[data-saved-search-row="ss-initial"]'),
    ).toBeNull();
    expect(
      mainEl.querySelector('[data-saved-search-row="ss-restored-new"]'),
    ).not.toBeNull();
  });

  it('binds #search-feed-select to feed.id with duplicate host labels, defaults filter-only queries to Newest, supports Oldest sort, and shows Back to stream link', async () => {
    const afterNavigateCallbacks: Array<
      (nav: { from: { url: URL } | null; to: { url: URL } | null }) => void
    > = [];
    navMocks.afterNavigate.mockImplementation((cb: any) => {
      afterNavigateCallbacks.push(cb);
    });

    setTestUrl('http://localhost/search?q=is%3Asaved');
    reactivePage.current = {
      ...reactivePage.current,
      data: {
        ...reactivePage.current.data,
        feeds: [
          {
            id: 'feed-go',
            title: 'Golang Weekly',
            url: 'https://golangweekly.com/rss',
            site_url: 'https://golangweekly.com',
            category: 'Engineering',
          },
          {
            id: 'feed-rel-a',
            title: 'Releases',
            url: 'https://alpha.example/feed.xml',
            site_url: 'https://alpha.example',
            category: 'Engineering',
          },
          {
            id: 'feed-rel-b',
            title: 'Releases',
            url: 'https://beta.example/feed.xml',
            site_url: 'https://beta.example',
            category: 'Engineering',
          },
        ],
      },
    };

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      const requestedSort = url.searchParams.get('sort') || 'recent';
      return jsonResponse({
        articles: [],
        total: 0,
        sort: requestedSort,
        nextCursor: null,
      });
    });

    mounted = mount(SearchPage, {
      target: mainEl,
      props: { data: { savedSearches: [], pinnedSearches: [] } as any },
    });
    flushSync();
    await flushAsync();

    // Filter-only query is:saved defaults to recent (Newest)
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/search?q=is%3Asaved&sort=recent'),
      expect.anything(),
    );

    // Duplicate titles in #search-feed-select use feed.id values and include host labels
    const feedSelect = mainEl.querySelector<HTMLSelectElement>(
      '#search-feed-select',
    );
    expect(feedSelect).not.toBeNull();
    const options = Array.from(feedSelect!.querySelectorAll('option')).map(
      (opt) => ({ value: opt.value, text: opt.textContent?.trim() }),
    );
    expect(options).toContainEqual({
      value: 'feed-go',
      text: 'Golang Weekly',
    });
    expect(options).toContainEqual({
      value: 'feed-rel-a',
      text: 'Releases (alpha.example)',
    });
    expect(options).toContainEqual({
      value: 'feed-rel-b',
      text: 'Releases (beta.example)',
    });

    // Oldest sort tab triggers sort=oldest request
    const oldestBtn = Array.from(mainEl.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Oldest',
    );
    expect(oldestBtn).toBeDefined();
    oldestBtn!.click();
    flushSync();
    await flushAsync();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('sort=oldest'),
      expect.anything(),
    );

    // Navigating from /feeds/feed-go renders Back to Golang Weekly link
    for (const cb of afterNavigateCallbacks) {
      cb({
        from: { url: new URL('http://localhost/feeds/feed-go') },
        to: { url: new URL('http://localhost/search?q=feed%3Afeed-go') },
      });
    }
    flushSync();
    const backLink = mainEl.querySelector<HTMLAnchorElement>(
      '[data-search-return-link]',
    );
    expect(backLink).not.toBeNull();
    expect(backLink?.getAttribute('href')).toBe('/feeds/feed-go');
    expect(backLink?.textContent).toContain('Back to Golang Weekly');
  });

  it('guards focus across Refresh results loading and restores to the first result anchor or retry button', async () => {
    vi.useFakeTimers();
    setTestUrl('http://localhost/search?q=quantum&sort=relevance');

    let phase: 'initial' | 'live' | 'refresh-ok' | 'refresh-err' = 'initial';
    let resolveRefresh: ((res: Response) => void) | null = null;

    fetchMock.mockImplementation(async () => {
      if (phase === 'initial') {
        return jsonResponse({
          articles: [
            {
              id: 'art-1',
              feedId: 'f1',
              feedTitle: 'Systems Daily',
              url: 'https://example.com/1',
              title: 'Existing Quantum Story',
              read: 0,
            },
          ],
          total: 1,
          sort: 'relevance',
          nextCursor: null,
        });
      }
      if (phase === 'live') {
        return jsonResponse({
          articles: [
            {
              id: 'art-2',
              feedId: 'f1',
              feedTitle: 'Systems Daily',
              url: 'https://example.com/2',
              title: 'Fresh Live Quantum Story',
              read: 0,
            },
            {
              id: 'art-1',
              feedId: 'f1',
              feedTitle: 'Systems Daily',
              url: 'https://example.com/1',
              title: 'Existing Quantum Story',
              read: 0,
            },
          ],
          total: 2,
          sort: 'relevance',
          nextCursor: null,
        });
      }
      return await new Promise<Response>((resolve) => {
        resolveRefresh = resolve;
      });
    });

    mounted = mount(SearchPage, {
      target: mainEl,
      props: { data: { savedSearches: [] } as any },
    });
    await flushAsync();

    // Trigger live arrival banner on relevance sort
    phase = 'live';
    env.window.dispatchEvent(
      new CustomEvent('feed-me-maybe:new-articles', {
        detail: { ids: ['art-2'], feedId: 'f1' },
      }),
    );
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    const refreshBtn = mainEl.querySelector(
      '[data-search-live-refresh] button',
    ) as HTMLButtonElement | null;
    expect(refreshBtn).not.toBeNull();
    refreshBtn!.focus();
    expect(env.document.activeElement).toBe(refreshBtn);

    phase = 'refresh-ok';
    refreshBtn!.click();
    await flushAsync();

    // During loading, focus moves to an interim search control (never document.body)
    expect(env.document.activeElement).not.toBe(env.document.body);
    expect(mainEl.contains(env.document.activeElement)).toBe(true);

    resolveRefresh!(
      jsonResponse({
        articles: [
          {
            id: 'art-2',
            feedId: 'f1',
            feedTitle: 'Systems Daily',
            url: 'https://example.com/2',
            title: 'Fresh Live Quantum Story',
            read: 0,
          },
        ],
        total: 1,
        sort: 'relevance',
        nextCursor: null,
      }),
    );
    await flushAsync();

    const firstAnchor = mainEl.querySelector(
      '#article-art-2 .article-card-link',
    );
    expect(firstAnchor).not.toBeNull();
    expect(env.document.activeElement).toBe(firstAnchor);

    // Trigger another live arrival and fail Refresh results -> focuses #search-retry-button
    phase = 'live';
    env.window.dispatchEvent(
      new CustomEvent('feed-me-maybe:new-articles', {
        detail: { ids: ['art-3'], feedId: 'f1' },
      }),
    );
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    const refreshBtn2 = mainEl.querySelector(
      '[data-search-live-refresh] button',
    ) as HTMLButtonElement | null;
    expect(refreshBtn2).not.toBeNull();
    refreshBtn2!.focus();

    phase = 'refresh-err';
    refreshBtn2!.click();
    await flushAsync();
    expect(env.document.activeElement).not.toBe(env.document.body);

    resolveRefresh!(jsonResponse({ error: 'Search backend error' }, 500));
    await flushAsync();

    const retryBtn = mainEl.querySelector('#search-retry-button');
    expect(retryBtn).not.toBeNull();
    expect(env.document.activeElement).toBe(retryBtn);
  });

  it('guards focus across Show all matches loading and restores to the first result anchor or search input', async () => {
    setTestUrl('http://localhost/search?q=quantum+is%3Aunread&sort=relevance');

    let resolveShowAll: ((res: Response) => void) | null = null;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      const q = url.searchParams.get('q');
      if (q === 'quantum is:unread') {
        return jsonResponse({
          articles: [],
          total: 0,
          sort: 'relevance',
          nextCursor: null,
        });
      }
      if (q === 'quantum') {
        return await new Promise<Response>((resolve) => {
          resolveShowAll = resolve;
        });
      }
      throw new Error(`Unexpected fetch: ${url.href}`);
    });

    mounted = mount(SearchPage, {
      target: mainEl,
      props: { data: { savedSearches: [] } as any },
    });
    await flushAsync();

    const showAllBtn = Array.from(mainEl.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Show all matches',
    );
    expect(showAllBtn).toBeDefined();
    showAllBtn!.focus();
    expect(env.document.activeElement).toBe(showAllBtn);

    showAllBtn!.click();
    await flushAsync();

    // During loading, focus moves to an interim search control (never document.body)
    expect(env.document.activeElement).not.toBe(env.document.body);
    expect(mainEl.contains(env.document.activeElement)).toBe(true);

    resolveShowAll!(
      jsonResponse({
        articles: [
          {
            id: 'art-read-1',
            feedId: 'f1',
            feedTitle: 'Systems Daily',
            url: 'https://example.com/read-1',
            title: 'Quantum Read Archive Story',
            read: 1,
            saved: 0,
            hidden: 0,
          },
        ],
        total: 1,
        sort: 'relevance',
        nextCursor: null,
      }),
    );
    await flushAsync();

    const firstAnchor = mainEl.querySelector(
      '#article-art-read-1 .article-card-link',
    );
    expect(firstAnchor).not.toBeNull();
    expect(env.document.activeElement).toBe(firstAnchor);
  });

  it('supports custom date pickers, blocks invalid from > to ranges with an alert, and resets filters while preserving search terms', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        articles: [],
        total: 0,
        nextCursor: null,
        sort: 'recent',
      }),
    );

    mounted = mount(SearchPage, { target: mainEl });
    await flushAsync();

    const searchInput =
      mainEl.querySelector<HTMLInputElement>('#search-query')!;
    setInputValue(searchInput, 'sveltekit is:unread');
    await flushAsync();

    const dateSelect = mainEl.querySelector<HTMLSelectElement>(
      '#search-date-select',
    )!;
    expect(
      [...dateSelect.querySelectorAll('option')].map((o) => o.value),
    ).toContain('custom');

    // Select Custom range -> reveals From and To date inputs without firing search yet
    dateSelect.value = 'custom';
    dateSelect.dispatchEvent(new env.window.Event('change', { bubbles: true }));
    await flushAsync();

    const fromInput =
      mainEl.querySelector<HTMLInputElement>('#search-date-from')!;
    const toInput = mainEl.querySelector<HTMLInputElement>('#search-date-to')!;
    expect(fromInput).not.toBeNull();
    expect(toInput).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Set valid From date -> updates query and runs search
    fromInput.value = '2026-11-01';
    fromInput.dispatchEvent(new env.window.Event('change', { bubbles: true }));
    await flushAsync();

    expect(searchInput.value).toBe('sveltekit is:unread after:2026-11-01');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Set invalid To date (from > to) -> blocks search and renders role="alert"
    fetchMock.mockClear();
    toInput.value = '2026-10-15';
    toInput.dispatchEvent(new env.window.Event('change', { bubbles: true }));
    await flushAsync();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(searchInput.value).toBe('sveltekit is:unread after:2026-11-01');
    const alert = mainEl.querySelector(
      '[data-search-custom-range] [role="alert"]',
    );
    expect(alert?.textContent).toContain(
      'Start date must be on or before end date.',
    );

    // Fix To date -> clears alert, updates query, and runs search
    toInput.value = '2026-12-01';
    toInput.dispatchEvent(new env.window.Event('change', { bubbles: true }));
    await flushAsync();

    expect(
      mainEl.querySelector('[data-search-custom-range] [role="alert"]'),
    ).toBeNull();
    expect(searchInput.value).toBe(
      'sveltekit is:unread after:2026-11-01 before:2026-12-01',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Click Reset filters -> removes filter operators while keeping plain term and re-runs search
    fetchMock.mockClear();
    const resetBtn = mainEl.querySelector<HTMLButtonElement>(
      '[data-reset-search-filters]',
    )!;
    expect(resetBtn).not.toBeNull();
    resetBtn.click();
    await flushAsync();

    expect(searchInput.value).toBe('sveltekit');
    expect(mainEl.querySelector('#search-date-from')).toBeNull();
    expect(mainEl.querySelector('[data-reset-search-filters]')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('q=sveltekit');

    // Filter-only query reset clears results without firing a new search
    setInputValue(searchInput, 'is:saved after:7d');
    await flushAsync();
    fetchMock.mockClear();
    const resetFilterOnlyBtn = mainEl.querySelector<HTMLButtonElement>(
      '[data-reset-search-filters]',
    )!;
    expect(resetFilterOnlyBtn).not.toBeNull();
    resetFilterOnlyBtn.click();
    await flushAsync();

    expect(searchInput.value).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('persists, replays, removes, and clears recent searches and responds to private-data clearing', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        articles: [
          {
            id: 'a-1',
            title: 'Rust Async Runtime',
            url: 'https://example.com/rust-async',
            feed_id: 'f1',
            feed_title: 'Systems Daily',
            published_at: Date.now(),
          },
        ],
        total: 1,
        nextCursor: null,
        sort: 'relevance',
      }),
    );

    mounted = mount(SearchPage, { target: mainEl });
    await flushAsync();

    const searchInput =
      mainEl.querySelector<HTMLInputElement>('#search-query')!;
    const form = searchInput.closest('form')!;

    // Execute two searches
    setInputValue(searchInput, 'rust async');
    form.dispatchEvent(
      new env.window.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushAsync();

    setInputValue(searchInput, 'is:saved after:7d');
    form.dispatchEvent(
      new env.window.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushAsync();

    // Verify deduplicated localStorage persistence under user scope
    const stored = JSON.parse(
      localStorage.getItem('feed-me-maybe:recent-searches:reader') || '[]',
    ) as string[];
    expect(stored).toEqual(['is:saved after:7d', 'rust async']);

    // Focus search input -> Recent row appears above #search-operator-suggestions
    searchInput.dispatchEvent(new env.window.Event('focus'));
    await flushAsync();

    const recentRow = mainEl.querySelector('[data-recent-searches]');
    expect(recentRow).not.toBeNull();
    expect(recentRow?.textContent).toContain('Recent:');
    expect(recentRow?.textContent).toContain('is:saved after:7d');
    expect(recentRow?.textContent).toContain('rust async');

    // Replay a recent chip
    fetchMock.mockClear();
    const replayBtn = [...recentRow!.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'rust async',
    )!;
    replayBtn.click();
    await flushAsync();

    expect(searchInput.value).toBe('rust async');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Re-focus and remove a single recent chip
    searchInput.dispatchEvent(new env.window.Event('focus'));
    await flushAsync();

    const removeBtn = mainEl.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove recent search is:saved after:7d"]',
    )!;
    expect(removeBtn).not.toBeNull();
    removeBtn.click();
    await flushAsync();

    expect(
      JSON.parse(
        localStorage.getItem('feed-me-maybe:recent-searches:reader') || '[]',
      ),
    ).toEqual(['rust async']);

    // Clear all button removes remaining recent searches
    const clearBtn = mainEl.querySelector<HTMLButtonElement>(
      '[data-clear-recent-searches]',
    )!;
    expect(clearBtn).not.toBeNull();
    clearBtn.click();
    await flushAsync();

    expect(
      localStorage.getItem('feed-me-maybe:recent-searches:reader'),
    ).toBeNull();
    expect(mainEl.querySelector('[data-recent-searches]')).toBeNull();

    // Re-record a search then verify OFFLINE_PRIVATE_DATA_CLEARED_EVENT wipes it
    setInputValue(searchInput, 'domain:lwn.net');
    form.dispatchEvent(
      new env.window.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushAsync();
    expect(
      JSON.parse(
        localStorage.getItem('feed-me-maybe:recent-searches:reader') || '[]',
      ),
    ).toEqual(['domain:lwn.net']);

    env.window.dispatchEvent(
      new env.window.CustomEvent(
        offlineMocks.OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
      ),
    );
    await flushAsync();

    expect(
      localStorage.getItem('feed-me-maybe:recent-searches:reader'),
    ).toBeNull();
    expect(mainEl.querySelector('[data-recent-searches]')).toBeNull();
  });

  it('degrades gracefully when localStorage throws during search', async () => {
    vi.stubGlobal('localStorage', {
      length: 0,
      clear() {
        throw new Error('QuotaExceededError');
      },
      getItem() {
        throw new Error('SecurityError');
      },
      key() {
        return null;
      },
      removeItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    });
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        articles: [],
        total: 0,
        nextCursor: null,
        sort: 'recent',
      }),
    );

    mounted = mount(SearchPage, { target: mainEl });
    await flushAsync();

    const searchInput =
      mainEl.querySelector<HTMLInputElement>('#search-query')!;
    const form = searchInput.closest('form')!;
    setInputValue(searchInput, 'sveltekit');
    form.dispatchEvent(
      new env.window.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushAsync();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSearchArticle(overrides: {
  id: string;
  feedId: string;
  feedTitle: string;
  title?: string;
}) {
  return {
    id: overrides.id,
    feed_id: overrides.feedId,
    feed_title: overrides.feedTitle,
    title: overrides.title ?? `Story ${overrides.id}`,
    url: `https://example.com/${overrides.id}`,
    summary: `Summary for ${overrides.id}`,
    published_at: 1_700_000_000_000,
    read: false,
    saved: false,
    hidden: false,
  };
}

describe('/search +page.svelte combobox semantics and loading focus preservation', () => {
  let env: DomTestEnv;
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    vi.unstubAllGlobals();
  });

  async function mountSearchPage(
    options: {
      initialUrl?: string;
      savedSearches?: unknown[];
      onSearchFetch?: (
        url: string,
        init?: RequestInit,
      ) => Promise<Response> | Response;
      onSearchesFetch?: (
        url: string,
        init?: RequestInit,
      ) => Promise<Response> | Response;
    } = {},
  ) {
    env = setupDomTestEnv();
    const { window, document, container } = env;

    // Preserve activeElement + focus/blur event dispatch semantics for combobox tests
    const prevActiveElementDesc = Object.getOwnPropertyDescriptor(
      document,
      'activeElement',
    );
    const prevFocus = window.HTMLElement.prototype.focus;
    const prevBlur = window.HTMLElement.prototype.blur;
    const prevGetComputedStyle = window.getComputedStyle;
    const prevRaf = window.requestAnimationFrame;
    const prevCancelRaf = window.cancelAnimationFrame;

    let activeEl: Element | null = document.body;
    Object.defineProperty(document, 'activeElement', {
      configurable: true,
      get() {
        if (
          activeEl &&
          activeEl.isConnected &&
          !activeEl.hasAttribute('disabled')
        ) {
          return activeEl;
        }
        return document.body;
      },
    });
    const setActiveEl = (el: Element | null) => {
      activeEl = el;
    };
    window.HTMLElement.prototype.focus = function (this: HTMLElement) {
      if (this.hasAttribute('disabled') || !this.isConnected) return;
      if (activeEl === this) return;
      const prev = activeEl;
      setActiveEl(this);
      if (prev && prev !== document.body && prev.isConnected) {
        prev.dispatchEvent(new Event('blur', { bubbles: false }));
      }
      this.dispatchEvent(new Event('focus', { bubbles: false }));
    };
    window.HTMLElement.prototype.blur = function (this: HTMLElement) {
      if (activeEl === this) {
        activeEl = document.body;
        this.dispatchEvent(new Event('blur', { bubbles: false }));
      }
    };

    const selectionMap = new WeakMap<
      object,
      { start: number | null; end: number | null }
    >();
    const inputProto = (window.HTMLInputElement ?? window.HTMLElement)
      .prototype as HTMLInputElement;
    Object.defineProperty(inputProto, 'selectionStart', {
      configurable: true,
      get(this: HTMLInputElement) {
        const state = selectionMap.get(this);
        if (state && state.start !== null) return state.start;
        return String(this.value ?? '').length;
      },
      set(this: HTMLInputElement, value: number | null) {
        const prev = selectionMap.get(this) ?? { start: null, end: null };
        selectionMap.set(this, { start: value, end: prev.end ?? value });
      },
    });
    Object.defineProperty(inputProto, 'selectionEnd', {
      configurable: true,
      get(this: HTMLInputElement) {
        const state = selectionMap.get(this);
        if (state && state.end !== null) return state.end;
        return String(this.value ?? '').length;
      },
      set(this: HTMLInputElement, value: number | null) {
        const prev = selectionMap.get(this) ?? { start: null, end: null };
        selectionMap.set(this, { start: prev.start ?? value, end: value });
      },
    });
    inputProto.setSelectionRange = function (
      this: HTMLInputElement,
      start: number | null,
      end: number | null,
    ) {
      selectionMap.set(this, { start, end });
    };

    const selectProto = Object.getPrototypeOf(
      document.createElement('select'),
    ) as object;
    if (!Object.getOwnPropertyDescriptor(selectProto, 'value')?.set) {
      const selectValues = new WeakMap<object, string>();
      Object.defineProperty(selectProto, 'value', {
        configurable: true,
        get(this: HTMLSelectElement) {
          if (selectValues.has(this)) return selectValues.get(this)!;
          const firstOpt = this.querySelector('option');
          return firstOpt?.getAttribute('value') ?? '';
        },
        set(this: HTMLSelectElement, next: unknown) {
          selectValues.set(this, next == null ? '' : String(next));
        },
      });
    }

    const computedStyleStub = ((el?: Element) => {
      const isHidden =
        el instanceof window.HTMLElement &&
        (el.hasAttribute('hidden') ||
          (el.getAttribute('class') ?? '').split(/\s+/).includes('hidden'));
      return {
        display: isHidden ? 'none' : 'block',
        visibility: 'visible',
        opacity: '1',
        transform: 'none',
        getPropertyValue: () => '',
      };
    }) as unknown as typeof window.getComputedStyle;
    window.getComputedStyle = computedStyleStub;
    vi.stubGlobal('getComputedStyle', computedStyleStub);

    const timerRaf = (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0) as unknown as number;
    const timerCancelRaf = (id: number) =>
      clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
    window.requestAnimationFrame = timerRaf;
    window.cancelAnimationFrame = timerCancelRaf;
    vi.stubGlobal('requestAnimationFrame', timerRaf);
    vi.stubGlobal('cancelAnimationFrame', timerCancelRaf);

    (
      window.Element.prototype as unknown as { scrollIntoView?: () => void }
    ).scrollIntoView ??= () => {};

    const initialUrl = new URL(options.initialUrl ?? 'http://localhost/search');
    Object.defineProperty(window, 'location', {
      value: initialUrl,
      configurable: true,
      writable: true,
    });
    vi.stubGlobal('location', initialUrl);
    vi.stubGlobal('localStorage', createStorageMock());
    vi.stubGlobal('sessionStorage', createStorageMock());
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: true });
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    const reactivePage = createReactiveBox({
      url: initialUrl,
      state: {} as Record<string, unknown>,
      data: {
        userId: 'reader-1',
        feeds: [
          { id: 'feed-alpha', title: 'Alpha Tech', category: 'Tech' },
          { id: 'feed-beta', title: 'Beta Science', category: 'Science' },
        ],
        feedCategories: ['Science', 'Tech'],
        savedSearches: options.savedSearches ?? [],
      } as Record<string, unknown>,
    });
    Object.defineProperty(pageState, 'page', {
      get: () => reactivePage.current,
      configurable: true,
    });

    navMocks.goto.mockImplementation(async (target: string | URL) => {
      const resolved = new URL(String(target), 'http://localhost');
      initialUrl.href = resolved.href;
      reactivePage.current = { ...reactivePage.current, url: resolved };
    });
    navMocks.replaceState.mockImplementation((target: string | URL) => {
      const resolved = new URL(String(target), 'http://localhost');
      initialUrl.href = resolved.href;
      reactivePage.current = { ...reactivePage.current, url: resolved };
    });
    navMocks.invalidate.mockReset().mockResolvedValue(undefined);
    navMocks.refreshAll.mockReset().mockResolvedValue(undefined);

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/search?') || url === '/api/search') {
          if (options.onSearchFetch) {
            return await options.onSearchFetch(url, init);
          }
          return Response.json({
            articles: [],
            total: 0,
            nextCursor: null,
            sort: 'relevance',
          });
        }
        if (url.startsWith('/api/searches')) {
          if (options.onSearchesFetch) {
            return await options.onSearchesFetch(url, init);
          }
          return Response.json({ searches: options.savedSearches ?? [] });
        }
        return Response.json({});
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    cleanupFns.push(() => {
      if (prevActiveElementDesc) {
        Object.defineProperty(document, 'activeElement', prevActiveElementDesc);
      }
      window.HTMLElement.prototype.focus = prevFocus;
      window.HTMLElement.prototype.blur = prevBlur;
      window.getComputedStyle = prevGetComputedStyle;
      window.requestAnimationFrame = prevRaf;
      window.cancelAnimationFrame = prevCancelRaf;
      env.cleanup();
    });

    const instance = mount(SearchPage, {
      target: container,
      props: { data: { savedSearches: options.savedSearches ?? [] } as any },
    });
    cleanupFns.push(() => unmount(instance));
    flushSync();

    const flushUi = async () => {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 0));
      }
      flushSync();
    };

    await flushUi();

    const input = document.getElementById(
      'search-query',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();

    function typeQuery(value: string) {
      input!.value = value;
      input!.setSelectionRange(value.length, value.length);
      input!.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
    }

    function pressKey(key: string) {
      const event = Object.assign(
        new Event('keydown', { bubbles: true, cancelable: true }),
        { key },
      );
      input!.dispatchEvent(event);
      flushSync();
      return event;
    }

    return {
      document,
      fetchMock,
      flushUi,
      input: input!,
      typeQuery,
      pressKey,
    };
  }

  it('keeps non-option Operators label outside role="listbox", sets aria-haspopup="listbox", and assigns tabindex="-1" to every option', async () => {
    const { document, input } = await mountSearchPage();

    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
    expect(input.getAttribute('aria-haspopup')).toBe('listbox');
    expect(input.getAttribute('aria-controls')).toBe(
      'search-operator-suggestions',
    );
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.className).toContain('pr-36');

    const listbox = document.getElementById('search-operator-suggestions');
    expect(listbox).not.toBeNull();
    expect(listbox!.getAttribute('role')).toBe('listbox');
    expect(listbox!.getAttribute('aria-label')).toBe(
      'Search operator suggestions',
    );
    expect(listbox!.className).toContain('flex');
    expect(listbox!.className).not.toContain('contents');
    expect(listbox!.children.length).toBe(0);

    // Focusing #search-query opens default operator suggestions.
    input.focus();
    flushSync();

    expect(input.getAttribute('aria-expanded')).toBe('true');
    const wrapper = listbox!.parentElement as HTMLElement | null;
    expect(wrapper).not.toBeNull();
    expect(wrapper!.hasAttribute('hidden')).toBe(false);
    expect(wrapper!.textContent).toContain('Operators:');

    // Every direct child of role="listbox" must be role="option" (SC 1.3.1 / SC 4.1.2 / Failure F15).
    const children = Array.from(listbox!.children) as HTMLElement[];
    expect(children.length).toBeGreaterThan(0);
    for (const child of children) {
      expect(child.tagName.toUpperCase()).toBe('BUTTON');
      expect(child.getAttribute('role')).toBe('option');
      expect(child.getAttribute('tabindex')).toBe('-1');
      expect(child.tabIndex).toBe(-1);
      expect(child.textContent).not.toContain('Operators:');
    }
  });

  it('dismisses operator suggestions on Escape without losing input focus and reopens via typing for is:, feed:, category:, and after:', async () => {
    const { document, input, typeQuery, pressKey } = await mountSearchPage();

    input.focus();
    flushSync();
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-expanded')).toBe('true');

    // Escape dismisses suggestions while keeping #search-query focused.
    const escEvent = pressKey('Escape');
    expect(escEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-expanded')).toBe('false');

    const listbox = document.getElementById('search-operator-suggestions')!;
    expect(listbox.children.length).toBe(0);

    const expectedByPrefix: Array<{ prefix: string; expectedToken: string }> = [
      { prefix: 'is:', expectedToken: 'is:unread' },
      { prefix: 'feed:', expectedToken: 'Alpha Tech' },
      { prefix: 'category:', expectedToken: 'category:Tech' },
      { prefix: 'after:', expectedToken: 'after:7d' },
    ];

    for (const { prefix, expectedToken } of expectedByPrefix) {
      // Without blurring/refocusing, typing each operator prefix reopens the listbox.
      typeQuery(prefix);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('aria-expanded')).toBe('true');
      expect(listbox.children.length).toBeGreaterThan(0);
      expect(listbox.textContent).toContain(expectedToken);

      // Dismiss again with Escape to prove subsequent prefixes also reopen cleanly.
      pressKey('Escape');
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('aria-expanded')).toBe('false');
      expect(listbox.children.length).toBe(0);
    }
  });

  it('reopens dismissed suggestions on ArrowDown/ArrowUp, input click, and applyScope, keeps incomplete operators open, and dismisses on complete selection or submit', async () => {
    const { document, input, typeQuery, pressKey, flushUi } =
      await mountSearchPage();

    input.focus();
    flushSync();
    pressKey('Escape');
    expect(input.getAttribute('aria-expanded')).toBe('false');

    // ArrowDown reopens suggestions and sets aria-activedescendant to the first option.
    pressKey('ArrowDown');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'search-suggestion-0',
    );

    // Escape clears active descendant and collapses suggestions.
    pressKey('Escape');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);

    // ArrowUp reopens suggestions and highlights the last option.
    pressKey('ArrowUp');
    const listbox = document.getElementById('search-operator-suggestions')!;
    const lastIdx = listbox.children.length - 1;
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      `search-suggestion-${lastIdx}`,
    );

    // Escape then clicking the input reopens suggestions.
    pressKey('Escape');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    input.click();
    flushSync();
    expect(input.getAttribute('aria-expanded')).toBe('true');

    // Selecting an incomplete operator suggestion (`feed:`) keeps completions open.
    const feedOption = Array.from(listbox.children).find((el) =>
      el.textContent?.includes('feed:'),
    ) as HTMLButtonElement | undefined;
    expect(feedOption).toBeDefined();
    feedOption!.click();
    await flushUi();
    expect(input.value).toBe('feed:');
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(listbox.textContent).toContain('Alpha Tech');

    // Selecting a complete feed suggestion dismisses the listbox and triggers search.
    const alphaOption = Array.from(listbox.children).find((el) =>
      el.textContent?.includes('Alpha Tech'),
    ) as HTMLButtonElement | undefined;
    expect(alphaOption).toBeDefined();
    alphaOption!.click();
    await flushUi();
    expect(input.getAttribute('aria-expanded')).toBe('false');

    // Type incomplete `is:`, dismiss via Escape while keeping input focused, then use Scope select (`applyScope('title')`).
    typeQuery('is:');
    pressKey('Escape');
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-expanded')).toBe('false');

    const scopeSelect = document.getElementById(
      'search-scope-select',
    ) as HTMLSelectElement | null;
    expect(scopeSelect).not.toBeNull();
    scopeSelect!.value = 'title';
    scopeSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();
    expect(input.value).toBe('is: title:');
    expect(document.activeElement).toBe(input);
    // Moving cursor back onto `is:` (index 3) without input/focus/click proves applyScope reset suggestionsDismissed = false.
    input.setSelectionRange(3, 3);
    input.dispatchEvent(
      Object.assign(new Event('keyup', { bubbles: true }), {
        key: 'ArrowLeft',
      }),
    );
    flushSync();
    expect(input.getAttribute('aria-expanded')).toBe('true');

    // Submitting the search form dismisses operator suggestions.
    const form = input.closest('form')!;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();
    expect(input.getAttribute('aria-expanded')).toBe('false');
  });

  it('preserves focus on the Search submit SpinnerButton throughout loading and completion', async () => {
    const searchDeferred = createDeferred<Response>();
    const { document, typeQuery, flushUi } = await mountSearchPage({
      onSearchFetch: () => searchDeferred.promise,
    });

    typeQuery('svelte');

    const submitButton = document.getElementById(
      'search-submit-button',
    ) as HTMLButtonElement | null;
    expect(submitButton).not.toBeNull();

    submitButton!.focus();
    expect(document.activeElement).toBe(submitButton);

    submitButton!.click();
    flushSync();

    // During loading: aria-disabled + aria-busy instead of native disabled; focus never drops to BODY.
    expect(submitButton!.hasAttribute('disabled')).toBe(false);
    expect(submitButton!.getAttribute('aria-disabled')).toBe('true');
    expect(submitButton!.getAttribute('aria-busy')).toBe('true');
    expect(submitButton!.textContent).toContain('Searching…');
    expect(document.activeElement).toBe(submitButton);

    searchDeferred.resolve(
      Response.json({
        articles: [
          makeSearchArticle({
            id: 'art-1',
            feedId: 'feed-alpha',
            feedTitle: 'Alpha Tech',
          }),
        ],
        total: 1,
        nextCursor: null,
        sort: 'relevance',
      }),
    );
    await flushUi();

    expect(submitButton!.getAttribute('aria-busy')).toBe('false');
    expect(submitButton!.getAttribute('aria-disabled')).toBe('false');
    expect(submitButton!.textContent).toContain('Search');
    expect(document.activeElement).toBe(submitButton);
  });

  it('keeps Matching feeds mounted during loading and preserves/restores focus for both filter and exclude ToggleButtons', async () => {
    let pendingSearch: Deferred<Response> | null = null;
    const { document, typeQuery, flushUi } = await mountSearchPage({
      onSearchFetch: () => {
        if (pendingSearch) return pendingSearch.promise;
        return Response.json({
          articles: [
            makeSearchArticle({
              id: 'art-alpha',
              feedId: 'feed-alpha',
              feedTitle: 'Alpha Tech',
            }),
            makeSearchArticle({
              id: 'art-beta',
              feedId: 'feed-beta',
              feedTitle: 'Beta Science',
            }),
          ],
          total: 2,
          nextCursor: null,
          sort: 'relevance',
        });
      },
    });

    // Run initial search to populate Matching feeds.
    typeQuery('science');
    const submitButton = document.getElementById(
      'search-submit-button',
    ) as HTMLButtonElement;
    submitButton.click();
    await flushUi();

    const matchingGroup = document.querySelector(
      '[role="group"][aria-label="Matching feeds"]',
    );
    expect(matchingGroup).not.toBeNull();

    // 1. Filter ToggleButton (`#search-source-filter-feed-alpha`)
    const filterAlpha = document.getElementById(
      'search-source-filter-feed-alpha',
    ) as HTMLButtonElement | null;
    expect(filterAlpha).not.toBeNull();
    filterAlpha!.focus();
    expect(document.activeElement).toBe(filterAlpha);

    pendingSearch = createDeferred<Response>();
    filterAlpha!.click();
    flushSync();

    // Group and button stay mounted during refresh with aria-busy/aria-disabled; focus stays on filterAlpha.
    expect(filterAlpha!.isConnected).toBe(true);
    expect(filterAlpha!.hasAttribute('disabled')).toBe(false);
    expect(filterAlpha!.getAttribute('aria-busy')).toBe('true');
    expect(filterAlpha!.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(filterAlpha);

    pendingSearch.resolve(
      Response.json({
        articles: [
          makeSearchArticle({
            id: 'art-alpha',
            feedId: 'feed-alpha',
            feedTitle: 'Alpha Tech',
          }),
          makeSearchArticle({
            id: 'art-beta',
            feedId: 'feed-beta',
            feedTitle: 'Beta Science',
          }),
        ],
        total: 2,
        nextCursor: null,
        sort: 'relevance',
      }),
    );
    pendingSearch = null;
    await flushUi();

    const filterAlphaAfter = document.getElementById(
      'search-source-filter-feed-alpha',
    ) as HTMLButtonElement;
    expect(filterAlphaAfter.getAttribute('aria-pressed')).toBe('true');
    expect(filterAlphaAfter.getAttribute('aria-busy')).toBe('false');
    expect(document.activeElement).toBe(filterAlphaAfter);

    // 2. Exclude ToggleButton (`#search-source-exclude-feed-alpha`)
    const excludeAlpha = document.getElementById(
      'search-source-exclude-feed-alpha',
    ) as HTMLButtonElement | null;
    expect(excludeAlpha).not.toBeNull();
    excludeAlpha!.focus();
    expect(document.activeElement).toBe(excludeAlpha);

    pendingSearch = createDeferred<Response>();
    excludeAlpha!.click();
    flushSync();

    // During loading, exclude button remains mounted and focused.
    expect(excludeAlpha!.isConnected).toBe(true);
    expect(excludeAlpha!.hasAttribute('disabled')).toBe(false);
    expect(excludeAlpha!.getAttribute('aria-busy')).toBe('true');
    expect(excludeAlpha!.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(excludeAlpha);

    // Resolve with Alpha excluded so `#search-source-exclude-feed-alpha` unmounts;
    // createFocusGuard restores focus to the remaining feed pill (`#search-source-filter-feed-beta`).
    pendingSearch.resolve(
      Response.json({
        articles: [
          makeSearchArticle({
            id: 'art-beta',
            feedId: 'feed-beta',
            feedTitle: 'Beta Science',
          }),
        ],
        total: 1,
        nextCursor: null,
        sort: 'relevance',
      }),
    );
    pendingSearch = null;
    await flushUi();

    expect(
      document.getElementById('search-source-exclude-feed-alpha'),
    ).toBeNull();
    const filterBeta = document.getElementById(
      'search-source-filter-feed-beta',
    );
    expect(filterBeta).not.toBeNull();
    expect(document.activeElement).toBe(filterBeta);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('keeps error card mounted during Try again retry, preserves focus on repeated failure, and restores focus on recovery without stale retries stealing focus', async () => {
    let nextResponse: () => Promise<Response> | Response = () =>
      new Response(JSON.stringify({ error: 'Search backend unavailable.' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });

    const { document, input, typeQuery, flushUi } = await mountSearchPage({
      onSearchFetch: () => nextResponse(),
    });

    typeQuery('resilience');
    const submitButton = document.getElementById(
      'search-submit-button',
    ) as HTMLButtonElement;
    submitButton.click();
    await flushUi();

    const retryButton = document.getElementById(
      'search-retry-button',
    ) as HTMLButtonElement | null;
    expect(retryButton).not.toBeNull();
    expect(retryButton!.textContent).toContain('Try again');

    // 1. Retry while focused on #search-retry-button -> stays mounted with "Retrying…" and retains focus on repeated failure.
    retryButton!.focus();
    expect(document.activeElement).toBe(retryButton);

    const retryFailDeferred = createDeferred<Response>();
    nextResponse = () => retryFailDeferred.promise;

    retryButton!.click();
    flushSync();

    expect(retryButton!.isConnected).toBe(true);
    expect(retryButton!.hasAttribute('disabled')).toBe(false);
    expect(retryButton!.getAttribute('aria-busy')).toBe('true');
    expect(retryButton!.getAttribute('aria-disabled')).toBe('true');
    expect(retryButton!.textContent).toContain('Retrying…');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Search backend unavailable.',
    );
    expect(document.activeElement).toBe(retryButton);

    retryFailDeferred.resolve(
      new Response(JSON.stringify({ error: 'Still unavailable.' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushUi();

    expect(retryButton!.getAttribute('aria-busy')).toBe('false');
    expect(retryButton!.textContent).toContain('Try again');
    expect(document.activeElement).toBe(retryButton);

    // 2. Superseded retry guard: start retry #1, then move focus to #search-query and start a newer search #2.
    const staleRetryDeferred = createDeferred<Response>();
    nextResponse = () => staleRetryDeferred.promise;
    retryButton!.click();
    flushSync();

    // User moves focus to #search-query and triggers a newer search via scope/filter.
    const newerSearchDeferred = createDeferred<Response>();
    nextResponse = () => newerSearchDeferred.promise;
    input.focus();
    const unreadChip = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Article status"] button',
      ),
    ).find((btn) => btn.textContent?.trim() === 'Unread');
    expect(unreadChip).toBeDefined();
    unreadChip!.click();
    flushSync();
    input.focus();
    expect(document.activeElement).toBe(input);

    // Stale retry resolves first — must NOT steal focus from #search-query.
    staleRetryDeferred.resolve(
      new Response(JSON.stringify({ error: 'Stale error' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushUi();
    expect(document.activeElement).toBe(input);

    // Newer search fails so we get back to the retry state cleanly.
    newerSearchDeferred.resolve(
      new Response(JSON.stringify({ error: 'Temporary outage.' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushUi();

    // 3. Successful retry restores focus from unmounted #search-retry-button to first article card anchor.
    const retryAfter = document.getElementById(
      'search-retry-button',
    ) as HTMLButtonElement;
    retryAfter.focus();
    expect(document.activeElement).toBe(retryAfter);

    const retrySuccessDeferred = createDeferred<Response>();
    nextResponse = () => retrySuccessDeferred.promise;
    retryAfter.click();
    flushSync();
    expect(document.activeElement).toBe(retryAfter);

    retrySuccessDeferred.resolve(
      Response.json({
        articles: [
          makeSearchArticle({
            id: 'art-recovered-1',
            feedId: 'feed-alpha',
            feedTitle: 'Alpha Tech',
            title: 'Recovered Search Result',
          }),
        ],
        total: 1,
        nextCursor: null,
        sort: 'relevance',
      }),
    );
    await flushUi();

    expect(document.getElementById('search-retry-button')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    const firstCard = document.querySelector(
      '[data-article-id="art-recovered-1"]',
    );
    expect(firstCard).not.toBeNull();
    expect(firstCard!.contains(document.activeElement)).toBe(true);
  });

  it('renders AutoHideAttribution on preference_model hidden search cards, restores focus after archive, and blocks offline archive clicks', async () => {
    const ctx = await mountSearchPage({
      initialUrl: 'http://localhost/search?q=is%3Ahidden',
      onSearchFetch: () =>
        Response.json({
          articles: [
            {
              ...makeSearchArticle({
                id: 'art-hidden-search-1',
                feedId: 'feed-alpha',
                feedTitle: 'Alpha Tech',
                title: 'Auto-Hidden Search Result',
              }),
              hidden: 1,
              hideReason: 'preference_model',
              matchedFeatures: [
                {
                  id: 'pref-crypto',
                  type: 'topic',
                  label: 'topic:crypto',
                  contribution: -1.4,
                  active: true,
                },
                {
                  id: 'pref-sponsored',
                  type: 'phrase',
                  label: 'phrase:sponsored',
                  contribution: -1.1,
                  active: true,
                },
              ],
            },
          ],
          total: 1,
          nextCursor: null,
          sort: 'relevance',
        }),
    });
    const { document, flushUi } = ctx;
    await flushUi();

    const card = document.querySelector<HTMLElement>(
      '[data-article-id="art-hidden-search-1"]',
    );
    expect(card).not.toBeNull();
    const attribution = card!.querySelector<HTMLElement>(
      '[data-auto-hide-attribution]',
    );
    expect(attribution).not.toBeNull();
    expect(attribution!.textContent).toContain('Topic · Crypto');
    expect(attribution!.textContent).toContain('Title Phrase · Sponsored');

    // Archive chip -> focus moves cleanly to chip Memory link (never body)
    const archiveDeferred = createDeferred<Response>();
    csrfMocks.fetchWithCsrf.mockImplementationOnce(
      () => archiveDeferred.promise,
    );

    const cryptoArchiveBtn = attribution!.querySelector<HTMLButtonElement>(
      '[data-pref-id="pref-crypto"] button',
    );
    expect(cryptoArchiveBtn).not.toBeNull();
    cryptoArchiveBtn!.focus();
    expect(document.activeElement).toBe(cryptoArchiveBtn);
    cryptoArchiveBtn!.click();
    await flushUi();

    expect(cryptoArchiveBtn!.hasAttribute('disabled')).toBe(false);
    expect(cryptoArchiveBtn!.getAttribute('aria-disabled')).toBe('true');
    expect(cryptoArchiveBtn!.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(cryptoArchiveBtn);

    archiveDeferred.resolve(
      new Response(JSON.stringify({ success: true, restoredCount: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushUi();

    const chipMemoryLink = attribution!.querySelector<HTMLAnchorElement>(
      '[data-pref-id="pref-crypto"] a[href="/settings/memory?pref=pref-crypto"]',
    );
    expect(chipMemoryLink).not.toBeNull();
    expect(document.activeElement).toBe(chipMemoryLink);
    expect(document.activeElement).not.toBe(document.body);

    // Offline click on remaining active chip fires zero network requests and shows offline toast
    csrfMocks.fetchWithCsrf.mockClear();
    const prevOnLine = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    try {
      const sponsoredBtn = attribution!.querySelector<HTMLButtonElement>(
        '[data-pref-id="pref-sponsored"] button',
      );
      expect(sponsoredBtn).not.toBeNull();
      sponsoredBtn!.focus();
      sponsoredBtn!.click();
      await flushUi();

      expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();
      expect(getToasts().some((toast) => /offline/i.test(toast.message))).toBe(
        true,
      );
    } finally {
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        value: prevOnLine,
      });
    }
  });

  it('uses shallow goto online/offline, keeps cached results when goto rejects, falls back on transient 5xx with cached articles, and supports reconnect + manual refresh', async () => {
    clearSessionExpired();
    const cachedStories = [
      {
        id: 'cached-quantum-1',
        feed_id: 'feed-quanta',
        feed_title: 'Quanta Magazine',
        title: 'Cached Quantum Memory Story',
        summary: 'Fault-tolerant qubit lattice architecture.',
        url: 'https://example.com/cached-quantum-1',
        published_at: 1700000100000,
        read: false,
        saved: false,
        hidden: false,
      },
    ];
    offlineMocks.getCachedArticles.mockResolvedValue(cachedStories);

    let searchFetches = 0;
    let nextSearchResponse: () => Promise<Response> | Response = () =>
      new Response(JSON.stringify({ error: 'Bad gateway' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      });

    const { document, input, typeQuery, flushUi } = await mountSearchPage({
      onSearchFetch: () => {
        searchFetches += 1;
        return nextSearchResponse();
      },
    });

    // 1. Transient 502 with cached articles falls back to cached matches + shallow goto even when goto rejects
    navMocks.goto.mockRejectedValueOnce(new Error('router state unavailable'));
    typeQuery('quantum');
    const submitButton = document.getElementById(
      'search-submit-button',
    ) as HTMLButtonElement;
    submitButton.click();
    await flushUi();

    expect(searchFetches).toBe(1);
    expect(navMocks.goto).toHaveBeenCalledWith(
      '/search?q=quantum&sort=relevance',
      {
        state: expect.anything(),
        shallow: true,
        replace: true,
        reset: false,
      },
    );
    const notice = document.querySelector('[data-offline-search-notice]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain('Cached stories:');
    expect(notice!.textContent?.replace(/\s+/g, ' ')).toContain(
      'while the server is unreachable',
    );
    expect(document.body.textContent).toContain('Cached Quantum Memory Story');
    expect(document.getElementById('search-retry-button')).toBeNull();

    // 2. Offline event updates banner copy to offline state
    const prevOnLine = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    try {
      window.dispatchEvent(new Event('offline'));
      await flushUi();
      expect(
        document.querySelector('[data-offline-search-notice]')?.textContent,
      ).toContain('You’re offline.');

      // 3. Online event while server returns 504 triggers silent refresh and keeps cached results
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        value: true,
      });
      nextSearchResponse = () =>
        new Response(JSON.stringify({ error: 'Gateway timeout' }), {
          status: 504,
          headers: { 'Content-Type': 'application/json' },
        });
      window.dispatchEvent(new Event('online'));
      await flushUi();
      expect(searchFetches).toBe(2);
      expect(
        document.querySelector('[data-offline-search-notice]'),
      ).not.toBeNull();
      expect(document.body.textContent).toContain(
        'Cached Quantum Memory Story',
      );

      // 4. Expired session blocks automatic reconnect refresh
      markSessionExpired();
      window.dispatchEvent(
        new CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
          detail: { scope: 'reader-1' },
        }),
      );
      await flushUi();
      expect(searchFetches).toBe(2);
      clearSessionExpired();

      // 5. Manual click on Refresh live search shows busy spinner, retries /api/search, and clears notice on success
      const refreshBtn = document.getElementById(
        'search-offline-refresh-button',
      ) as HTMLButtonElement | null;
      expect(refreshBtn).not.toBeNull();
      expect(refreshBtn!.textContent).toContain('Refresh live search');
      refreshBtn!.focus();
      expect(document.activeElement).toBe(refreshBtn);

      const liveRefreshDeferred = createDeferred<Response>();
      nextSearchResponse = () => liveRefreshDeferred.promise;
      refreshBtn!.click();
      flushSync();

      expect(searchFetches).toBe(3);
      expect(refreshBtn!.getAttribute('aria-busy')).toBe('true');
      expect(refreshBtn!.textContent).toContain('Refreshing…');

      liveRefreshDeferred.resolve(
        new Response(
          JSON.stringify({
            articles: [
              {
                id: 'live-quantum-1',
                feed_id: 'feed-quanta',
                feed_title: 'Quanta Magazine',
                title: 'Live Quantum Search Result',
                summary: 'Fresh server match.',
                url: 'https://example.com/live-quantum-1',
                published_at: 1700000200000,
              },
            ],
            total: 1,
            sort: 'relevance',
            nextCursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await flushUi();

      expect(document.querySelector('[data-offline-search-notice]')).toBeNull();
      expect(document.body.textContent).toContain('Live Quantum Search Result');
      expect(document.activeElement).not.toBe(document.body);

      // 6. 401 unauthorized never falls back to cached search even when cache is populated
      nextSearchResponse = () =>
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      typeQuery('quantum unauthorized');
      submitButton.click();
      await flushUi();

      expect(document.querySelector('[data-offline-search-notice]')).toBeNull();
      expect(document.getElementById('search-retry-button')).not.toBeNull();
      expect(document.body.textContent).toContain('Session expired');

      // 7. Re-enter cached fallback via 503 and verify OFFLINE_SYNC_RECONCILED_EVENT refreshes live results
      clearSessionExpired();
      nextSearchResponse = () =>
        new Response(JSON.stringify({ error: 'Service unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      typeQuery('quantum');
      submitButton.click();
      await flushUi();
      expect(
        document.querySelector('[data-offline-search-notice]'),
      ).not.toBeNull();

      nextSearchResponse = () =>
        new Response(
          JSON.stringify({
            articles: [
              {
                id: 'reconciled-quantum-1',
                feed_id: 'feed-quanta',
                feed_title: 'Quanta Magazine',
                title: 'Reconciled Quantum Story',
                summary: 'Back online after sync.',
                url: 'https://example.com/reconciled-quantum-1',
                published_at: 1700000300000,
              },
            ],
            total: 1,
            sort: 'relevance',
            nextCursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      window.dispatchEvent(
        new CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
          detail: { scope: 'reader-1' },
        }),
      );
      await flushUi();

      expect(document.querySelector('[data-offline-search-notice]')).toBeNull();
      expect(document.body.textContent).toContain('Reconciled Quantum Story');
      expect(input.value).toBe('quantum');
    } finally {
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        value: prevOnLine,
      });
      offlineMocks.getCachedArticles.mockReset().mockResolvedValue([]);
      clearSessionExpired();
    }
  });

  it('refreshes activeSearchQuery and activeSearchSort on reconnect and manual refresh without overwriting unsubmitted or invalid syntax drafts', async () => {
    clearSessionExpired();
    const cachedStories = [
      {
        id: 'cached-quantum-draft-1',
        feed_id: 'feed-quanta',
        feed_title: 'Quanta Magazine',
        title: 'Cached Quantum Draft Story',
        summary: 'Fault-tolerant qubit lattice architecture.',
        url: 'https://example.com/cached-quantum-draft-1',
        published_at: 1700000100000,
        read: false,
        saved: false,
        hidden: false,
      },
    ];
    offlineMocks.getCachedArticles.mockResolvedValue(cachedStories);

    const fetchedUrls: string[] = [];
    let nextSearchResponse: () => Promise<Response> | Response = () =>
      new Response(JSON.stringify({ error: 'Bad gateway' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      });

    const { document, input, typeQuery, flushUi } = await mountSearchPage({
      onSearchFetch: (url) => {
        fetchedUrls.push(url);
        return nextSearchResponse();
      },
    });

    const prevOnLine = navigator.onLine;
    try {
      // Enter cached fallback for committed query "quantum"
      typeQuery('quantum');
      const submitButton = document.getElementById(
        'search-submit-button',
      ) as HTMLButtonElement;
      submitButton.click();
      await flushUi();

      expect(fetchedUrls).toEqual(['/api/search?q=quantum&sort=relevance']);
      expect(
        document.querySelector('[data-offline-search-notice]'),
      ).not.toBeNull();
      expect(document.body.textContent).toContain('Cached Quantum Draft Story');

      const gotoCallsBeforeReconnect = navMocks.goto.mock.calls.length;

      // Edit #search-query offline to an invalid DSL syntax draft without submitting
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        value: false,
      });
      window.dispatchEvent(new Event('offline'));
      await flushUi();
      typeQuery('before:not-a-date');
      expect(input.value).toBe('before:not-a-date');

      // Reconnect while server returns HTTP 400: should still send activeSearchQuery,
      // preserve cached results + notice, and keep invalid draft intact
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        value: true,
      });
      nextSearchResponse = () =>
        new Response(JSON.stringify({ error: 'Invalid query' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      window.dispatchEvent(new Event('online'));
      await flushUi();

      expect(fetchedUrls).toEqual([
        '/api/search?q=quantum&sort=relevance',
        '/api/search?q=quantum&sort=relevance',
      ]);
      expect(input.value).toBe('before:not-a-date');
      expect(
        document.querySelector('[data-offline-search-notice]'),
      ).not.toBeNull();
      expect(document.body.textContent).toContain('Cached Quantum Draft Story');
      expect(document.getElementById('search-retry-button')).toBeNull();
      expect(navMocks.goto.mock.calls.length).toBe(gotoCallsBeforeReconnect);

      // Clear draft to empty string and click manual refresh -> still refreshes activeSearchQuery
      typeQuery('');
      expect(input.value).toBe('');
      nextSearchResponse = () =>
        new Response(
          JSON.stringify({
            articles: [
              {
                id: 'live-quantum-draft-1',
                feed_id: 'feed-quanta',
                feed_title: 'Quanta Magazine',
                title: 'Live Quantum Active Query Result',
                summary: 'Fresh server match for active query.',
                url: 'https://example.com/live-quantum-draft-1',
                published_at: 1700000200000,
              },
            ],
            total: 1,
            sort: 'relevance',
            nextCursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      const refreshBtn = document.getElementById(
        'search-offline-refresh-button',
      ) as HTMLButtonElement;
      refreshBtn.click();
      await flushUi();

      expect(fetchedUrls).toEqual([
        '/api/search?q=quantum&sort=relevance',
        '/api/search?q=quantum&sort=relevance',
        '/api/search?q=quantum&sort=relevance',
      ]);
      expect(input.value).toBe('');
      expect(document.querySelector('[data-offline-search-notice]')).toBeNull();
      expect(document.body.textContent).toContain(
        'Live Quantum Active Query Result',
      );
      expect(navMocks.goto.mock.calls.length).toBe(gotoCallsBeforeReconnect);
    } finally {
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        value: prevOnLine,
      });
      offlineMocks.getCachedArticles.mockReset().mockResolvedValue([]);
      clearSessionExpired();
    }
  });

  it('preserves cached results on HTTP 401 during reconnect and manual refresh, marks session expired, blocks repeated reconnect refreshes, and announces + restores focus on manual refresh', async () => {
    clearSessionExpired();
    const cachedStories = [
      {
        id: 'cached-quantum-401-1',
        feed_id: 'feed-quanta',
        feed_title: 'Quanta Magazine',
        title: 'Cached Quantum 401 Story',
        summary: 'Preserved when session expires during reconnect.',
        url: 'https://example.com/cached-quantum-401-1',
        published_at: 1700000100000,
        read: false,
        saved: false,
        hidden: false,
      },
    ];
    offlineMocks.getCachedArticles.mockResolvedValue(cachedStories);

    const fetchedUrls: string[] = [];
    let nextSearchResponse: () => Promise<Response> | Response = () =>
      new Response(JSON.stringify({ error: 'Bad gateway' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      });

    const { document, typeQuery, flushUi } = await mountSearchPage({
      onSearchFetch: (url) => {
        fetchedUrls.push(url);
        return nextSearchResponse();
      },
    });

    const prevOnLine = navigator.onLine;
    try {
      // Enter cached fallback for "quantum"
      typeQuery('quantum');
      const submitButton = document.getElementById(
        'search-submit-button',
      ) as HTMLButtonElement;
      submitButton.click();
      await flushUi();

      expect(fetchedUrls).toHaveLength(1);
      expect(
        document.querySelector('[data-offline-search-notice]'),
      ).not.toBeNull();
      expect(document.body.textContent).toContain('Cached Quantum 401 Story');

      // Reconnect hits HTTP 401: marks session expired, preserves cached cards + notice
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        value: true,
      });
      nextSearchResponse = () =>
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      window.dispatchEvent(new Event('online'));
      await flushUi();

      expect(fetchedUrls).toHaveLength(2);
      expect(isSessionExpired()).toBe(true);
      expect(
        document.querySelector('[data-offline-search-notice]'),
      ).not.toBeNull();
      expect(document.body.textContent).toContain('Cached Quantum 401 Story');
      expect(document.querySelector('[data-search-signin-notice]')).toBeNull();
      expect(document.getElementById('search-retry-button')).toBeNull();

      // Repeated reconnect and offline-sync-reconciled events do not re-fetch
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(
        new CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
          detail: { scope: 'reader-1' },
        }),
      );
      await flushUi();
      expect(fetchedUrls).toHaveLength(2);

      // Manual click on #search-offline-refresh-button still preserves cached results,
      // announces session expiry, and restores focus to the refresh button
      const refreshBtn = document.getElementById(
        'search-offline-refresh-button',
      ) as HTMLButtonElement | null;
      expect(refreshBtn).not.toBeNull();
      refreshBtn!.focus();
      expect(document.activeElement).toBe(refreshBtn);

      refreshBtn!.click();
      await flushUi();

      expect(fetchedUrls).toHaveLength(3);
      expect(fetchedUrls[2]).toBe('/api/search?q=quantum&sort=relevance');
      expect(
        document.querySelector('[data-offline-search-notice]'),
      ).not.toBeNull();
      expect(document.body.textContent).toContain('Cached Quantum 401 Story');
      expect(document.querySelector('[data-search-signin-notice]')).toBeNull();
      const statusEl = document.querySelector(
        'p.sr-only[role="status"]',
      ) as HTMLElement | null;
      expect(statusEl?.textContent).toContain('Session expired');
      expect(document.activeElement).toBe(refreshBtn);
    } finally {
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        value: prevOnLine,
      });
      offlineMocks.getCachedArticles.mockReset().mockResolvedValue([]);
      clearSessionExpired();
    }
  });

  it('reloads active search results and refreshes counts when archiving and undoing a preference chip', async () => {
    const firstHiddenArticle = {
      ...makeSearchArticle({
        id: 'art-hidden-search-sync-1',
        feedId: 'feed-alpha',
        feedTitle: 'Alpha Tech',
        title: 'First Auto-Hidden Story',
      }),
      hidden: 1,
      hideReason: 'preference_model',
      matchedFeatures: [
        {
          id: 'pref-crypto',
          type: 'topic',
          label: 'topic:crypto',
          contribution: -1.4,
          active: true,
        },
      ],
    };
    const secondHiddenArticle = {
      ...makeSearchArticle({
        id: 'art-hidden-search-sync-2',
        feedId: 'feed-alpha',
        feedTitle: 'Alpha Tech',
        title: 'Second Auto-Hidden Story',
      }),
      hidden: 1,
      hideReason: 'preference_model',
      matchedFeatures: [
        {
          id: 'pref-sponsored',
          type: 'phrase',
          label: 'phrase:sponsored',
          contribution: -1.1,
          active: true,
        },
      ],
    };

    let currentArticles = [firstHiddenArticle, secondHiddenArticle];
    let searchFetchCount = 0;

    const ctx = await mountSearchPage({
      initialUrl: 'http://localhost/search?q=is%3Ahidden',
      onSearchFetch: () => {
        searchFetchCount += 1;
        return Response.json({
          articles: currentArticles,
          total: currentArticles.length,
          nextCursor: null,
          sort: 'relevance',
        });
      },
    });
    const { document, flushUi } = ctx;
    await flushUi();

    expect(searchFetchCount).toBe(1);
    expect(
      document.querySelector('[data-article-id="art-hidden-search-sync-1"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-article-id="art-hidden-search-sync-2"]'),
    ).not.toBeNull();
    expect(document.body.textContent).toContain('2 matches');

    navMocks.invalidate.mockClear();
    csrfMocks.fetchWithCsrf.mockImplementationOnce(async () => {
      currentArticles = [secondHiddenArticle];
      return new Response(JSON.stringify({ success: true, restoredCount: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const archiveBtn = document.querySelector<HTMLButtonElement>(
      '[data-article-id="art-hidden-search-sync-1"] [data-pref-id="pref-crypto"] button',
    );
    expect(archiveBtn).not.toBeNull();
    archiveBtn!.focus();
    archiveBtn!.click();
    await flushUi();

    expect(navMocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    expect(searchFetchCount).toBe(2);
    expect(
      document.querySelector('[data-article-id="art-hidden-search-sync-1"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-article-id="art-hidden-search-sync-2"]'),
    ).not.toBeNull();
    expect(document.body.textContent).toContain('1 match');
    expect(document.activeElement).not.toBe(document.body);

    const undoToast = getToasts().find(
      (toast) => toast.action?.label === 'Undo',
    );
    expect(undoToast?.action?.run).toBeTypeOf('function');

    navMocks.invalidate.mockClear();
    csrfMocks.fetchWithCsrf.mockImplementationOnce(async () => {
      currentArticles = [firstHiddenArticle, secondHiddenArticle];
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    await undoToast!.action!.run();
    await flushUi();

    expect(navMocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    expect(searchFetchCount).toBe(3);
    expect(
      document.querySelector('[data-article-id="art-hidden-search-sync-1"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-article-id="art-hidden-search-sync-2"]'),
    ).not.toBeNull();
    expect(document.body.textContent).toContain('2 matches');
  });

  it('wires MarkAllReadControl on /search for active saved searches, updates results and saved search counts on apply/undo, and hides it for is:read queries', async () => {
    const savedSearch = {
      id: 'saved-wasm',
      name: 'Wasm Watch',
      query: 'wasm is:unread',
      description: '',
      sort: 'recent' as const,
      pinned: true,
      unreadCount: 2,
      totalCount: 2,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
    const articleOne = makeSearchArticle({
      id: 'art-wasm-1',
      feedId: 'feed-alpha',
      feedTitle: 'Alpha Tech',
      title: 'Wasm Story One',
    });
    const articleTwo = makeSearchArticle({
      id: 'art-wasm-2',
      feedId: 'feed-alpha',
      feedTitle: 'Alpha Tech',
      title: 'Wasm Story Two',
    });

    const markReadBodies: Array<Record<string, unknown>> = [];
    let searchesFetchCount = 0;

    const ctx = await mountSearchPage({
      initialUrl: 'http://localhost/search?q=wasm%20is%3Aunread&sort=recent',
      savedSearches: [savedSearch],
      onSearchFetch: () =>
        Response.json({
          articles: [articleOne, articleTwo],
          total: 2,
          nextCursor: null,
          sort: 'recent',
        }),
      onSearchesFetch: () => {
        searchesFetchCount += 1;
        return Response.json({
          searches: [
            {
              ...savedSearch,
              unreadCount: searchesFetchCount === 1 ? 0 : 2,
            },
          ],
        });
      },
    });
    const { document, flushUi } = ctx;
    await flushUi();

    const triggerBtn = document.querySelector<HTMLButtonElement>(
      '[data-mark-all-read-trigger]',
    );
    expect(triggerBtn).not.toBeNull();
    expect(
      Array.from(
        document.querySelectorAll<HTMLButtonElement>('[data-mark-read-option]'),
      ).map((btn) => btn.textContent?.trim()),
    ).toEqual([
      'Mark all read',
      'Older than 1 day',
      'Older than 7 days',
      'Older than 30 days',
    ]);

    csrfMocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        if (url === '/api/articles/mark-read') {
          markReadBodies.push(body);
          if (body.dryRun) {
            return Response.json({
              dryRun: true,
              matchingCount: 2,
              markedCount: 0,
              operationId: null,
              affectedArticleIds: [],
            });
          }
          return Response.json({
            dryRun: false,
            matchingCount: 2,
            markedCount: 2,
            operationId: 'op-wasm-read',
            idempotencyKey: body.idempotencyKey,
            idempotent: false,
            affectedArticleIds: ['art-wasm-1', 'art-wasm-2'],
            loadedAffectedArticleIds: ['art-wasm-1', 'art-wasm-2'],
            serverRevision: 10,
            previousServerRevision: 9,
            serverStateAt: 2000,
          });
        }
        if (url === '/api/article-state/undo') {
          return Response.json({
            operationId: 'op-wasm-read',
            restoredArticleIds: ['art-wasm-1', 'art-wasm-2'],
            conflicts: [],
            serverRevision: 11,
          });
        }
        return Response.json({ error: 'unexpected' }, { status: 500 });
      },
    );

    navMocks.invalidate.mockClear();
    triggerBtn!.click();
    await flushUi();

    expect(markReadBodies).toHaveLength(2);
    expect(markReadBodies[0]).toEqual({
      savedSearchId: 'saved-wasm',
      dryRun: true,
    });
    expect(markReadBodies[1]).toMatchObject({
      savedSearchId: 'saved-wasm',
      loadedArticleIds: ['art-wasm-1', 'art-wasm-2'],
    });
    expect(navMocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    expect(searchesFetchCount).toBe(1);

    const undoToast = getToasts().find(
      (toast) => toast.action?.label === 'Undo',
    );
    expect(undoToast?.action?.run).toBeTypeOf('function');

    navMocks.invalidate.mockClear();
    await undoToast!.action!.run();
    await flushUi();

    expect(navMocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    expect(searchesFetchCount).toBe(2);
  });

  it('hides MarkAllReadControl for is:read queries', async () => {
    const readOnlyCtx = await mountSearchPage({
      initialUrl: 'http://localhost/search?q=rust%20is%3Aread',
      onSearchFetch: () =>
        Response.json({
          articles: [
            {
              ...makeSearchArticle({
                id: 'art-read-1',
                feedId: 'feed-alpha',
                feedTitle: 'Alpha Tech',
                title: 'Read Rust Story',
              }),
              read: 1,
            },
          ],
          total: 1,
          nextCursor: null,
          sort: 'recent',
        }),
    });
    await readOnlyCtx.flushUi();
    expect(
      readOnlyCtx.document.querySelector('[data-mark-all-read-trigger]'),
    ).toBeNull();
  });

  it('shows offline message when triggering MarkAllReadControl offline on /search', async () => {
    const offlineCtx = await mountSearchPage({
      initialUrl: 'http://localhost/search?q=rust',
      onSearchFetch: () =>
        Response.json({
          articles: [
            makeSearchArticle({
              id: 'art-rust-1',
              feedId: 'feed-alpha',
              feedTitle: 'Alpha Tech',
              title: 'Unread Rust Story',
            }),
          ],
          total: 1,
          nextCursor: null,
          sort: 'relevance',
        }),
    });
    await offlineCtx.flushUi();

    const originalNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: false },
    });
    try {
      const triggerBtn = offlineCtx.document.querySelector<HTMLButtonElement>(
        '[data-mark-all-read-trigger]',
      );
      expect(triggerBtn).not.toBeNull();
      triggerBtn!.click();
      await offlineCtx.flushUi();
      expect(
        getToasts().some(
          (toast) =>
            toast.message === 'Mark all as read requires a server connection',
        ),
      ).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: originalNavigator,
      });
    }
  });
});
