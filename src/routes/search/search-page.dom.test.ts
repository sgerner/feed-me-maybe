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
      { replace: true, reset: false },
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
});
