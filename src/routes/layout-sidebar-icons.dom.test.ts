import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import {
  emitFeedStateMutation,
  resetSidebarSessionStateForTests,
  setOpenSidebarCategories,
} from '#lib/utils/sidebar-state.ts';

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
  activateOfflineUser: vi.fn(async (scope: string) => scope),
  applyMutationToArticle: vi.fn((a) => a),
  cacheLayoutFeedSummary: vi.fn(async () => undefined),
  OFFLINE_OUTBOX_CHANGE_EVENT: 'feed-me-maybe:outbox-changed',
  dismissBlockedOfflineMutations: vi.fn(async () => ({
    dismissed: 0,
    remaining: 0,
    refreshed: false,
  })),
  clearOfflinePrivateData: vi.fn(async () => undefined),
  clearPrivateCacheStorage: vi.fn(async () => undefined),
  clearReaderWebStorage: vi.fn(() => undefined),
  enqueueOfflineMutation: vi.fn(async () => undefined),
  getOfflineMutations: vi.fn(async () => []),
  getOfflineSyncStatus: vi.fn(async () => ({
    pendingCount: 0,
    state: 'idle' as const,
    needsSignIn: false,
    lastSyncedAt: null,
    nextAttemptAt: null,
    lastError: null,
  })),
  getCachedArticles: vi.fn(async () => []),
  getCachedLayoutFeedSummary: vi.fn(async () => null),
  installOfflineSync: vi.fn(() => () => undefined),
  persistOfflineGlobalSettings: vi.fn(async () => undefined),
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
  reconcileCachedFeed: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/inbox'),
    params: {} as Record<string, string>,
    route: { id: '/inbox' as string | null },
    error: null as unknown,
    data: {} as Record<string, unknown>,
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
vi.mock('#lib/components/KeyboardShortcuts.svelte', () => ({
  default: () => {},
}));

import Layout from './+layout.svelte';

const sampleFeeds = [
  {
    id: 'feed-root',
    url: 'https://root.example/rss.xml',
    title: 'Root Dispatch',
    icon_url: 'https://root.example/favicon.ico',
    category: null,
    unread_count: 3,
  },
  {
    id: 'feed-ai',
    url: 'https://ai.example/rss.xml',
    title: 'AI Research',
    icon_url: 'https://ai.example/favicon.ico',
    category: 'AI',
    unread_count: 4,
  },
  {
    id: 'feed-tech',
    url: 'https://tech.example/rss.xml',
    title: 'Systems Weekly',
    icon_url: 'https://tech.example/favicon.ico',
    category: 'Tech',
    unread_count: 2,
  },
].map((feed) => ({
  enabled: 1,
  poll_suspended_reason: null,
  last_http_status: null,
  redirected_from_url: null,
  error_count: 0,
  last_fetch_status: null,
  last_fetch_at: null,
  last_error: null,
  saved_count: 0,
  visible_count: feed.unread_count,
  ...feed,
}));

const categorizedOnlyFeeds = sampleFeeds.filter((feed) =>
  Boolean(feed.category),
);

const baseLayoutData = {
  userId: 'alice',
  sessionId: 'sess-alice',
  feeds: sampleFeeds,
  totalFeeds: sampleFeeds.length,
  pausedFeeds: 0,
  feedCategories: ['AI', 'Tech'],
  pinnedSearches: [],
  globalSettings: {
    articleOpenMode: 'app' as const,
    hideOnOpen: false,
  },
};

function getSidebarFeedImages(container: ParentNode): HTMLImageElement[] {
  return Array.from(
    container.querySelectorAll<HTMLImageElement>(
      '#app-sidebar [data-sidebar-sources] img',
    ),
  );
}

function getAllSidebarImages(container: ParentNode): HTMLImageElement[] {
  return Array.from(
    container.querySelectorAll<HTMLImageElement>('#app-sidebar img'),
  );
}

function getSidebarIconSources(container: ParentNode): string[] {
  return getSidebarFeedImages(container)
    .map((img) => img.getAttribute('src') || '')
    .sort();
}

function isElementInert(el: Element | null): boolean {
  if (!el) return false;
  return (
    Boolean((el as HTMLElement & { inert?: boolean }).inert) ||
    el.hasAttribute('inert')
  );
}

describe('+layout.svelte sidebar icon gating in DOM', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let storageMap: Map<string, string>;
  let isMobileMatches = false;
  let mediaChangeListeners: Array<() => void> = [];

  function installViewportAndStorage() {
    storageMap = new Map<string, string>();
    mediaChangeListeners = [];

    const storageStub = {
      get length() {
        return storageMap.size;
      },
      key: (index: number) => Array.from(storageMap.keys())[index] ?? null,
      getItem: vi.fn((key: string) => storageMap.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        storageMap.set(key, String(value));
      }),
      removeItem: vi.fn((key: string) => {
        storageMap.delete(key);
      }),
      clear: vi.fn(() => {
        storageMap.clear();
      }),
    };
    vi.stubGlobal('localStorage', storageStub);
    Object.defineProperty(domEnv.window, 'localStorage', {
      configurable: true,
      writable: true,
      value: storageStub,
    });

    const matchMediaMock = vi.fn((query: string) => ({
      get matches() {
        return query === '(max-width: 767px)' ? isMobileMatches : false;
      },
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: (_type: string, cb: () => void) => {
        mediaChangeListeners.push(cb);
      },
      removeEventListener: (_type: string, cb: () => void) => {
        mediaChangeListeners = mediaChangeListeners.filter((fn) => fn !== cb);
      },
      dispatchEvent: () => false,
    }));
    vi.stubGlobal('matchMedia', matchMediaMock);
    Object.defineProperty(domEnv.window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: matchMediaMock,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetSidebarSessionStateForTests();
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    domEnv = setupDomTestEnv();
    isMobileMatches = false;
    installViewportAndStorage();
    pageState.page.url = new URL('http://localhost/inbox');
    pageState.page.route = { id: '/inbox' };
    pageState.page.params = {};
    pageState.page.data = { ...baseLayoutData };
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    resetSidebarSessionStateForTests();
    domEnv.cleanup();
    vi.unstubAllGlobals();
  });

  it('fires zero closed-folder icon requests on cold desktop and mobile loads across /, /inbox, /saved, /articles/[id], /search, and /digest while caching offline feed summaries with icon_url', async () => {
    const routes = [
      'http://localhost/',
      'http://localhost/inbox',
      'http://localhost/saved',
      'http://localhost/articles/art-1',
      'http://localhost/search',
      'http://localhost/digest',
    ];

    for (const mobile of [false, true]) {
      isMobileMatches = mobile;
      for (const href of routes) {
        pageState.page.url = new URL(href);
        pageState.page.route = {
          id: href.includes('/articles/')
            ? '/articles/[id]'
            : new URL(href).pathname,
        };
        const children = createRawSnippet(() => ({
          render: () => '<section>Stream</section>',
        }));

        const routeData = {
          ...baseLayoutData,
          feeds: categorizedOnlyFeeds,
          totalFeeds: categorizedOnlyFeeds.length,
        };
        pageState.page.data = routeData;

        mounted = mount(Layout, {
          target: domEnv.container,
          props: {
            data: routeData,
            children,
          },
        });
        flushSync();
        await tick();

        expect(getSidebarFeedImages(domEnv.container)).toHaveLength(0);
        for (const img of getAllSidebarImages(domEnv.container)) {
          expect(img.getAttribute('loading')).toBe('lazy');
          expect(img.getAttribute('decoding')).toBe('async');
        }
        expect(
          domEnv.container.querySelectorAll(
            '#app-sidebar [data-sidebar-category]',
          ),
        ).toHaveLength(2);

        await unmount(mounted);
        mounted = null;
        domEnv.container.innerHTML = '';
      }
    }

    expect(offlineMocks.cacheLayoutFeedSummary).toHaveBeenCalledWith(
      'alice',
      expect.objectContaining({
        feeds: expect.arrayContaining([
          expect.objectContaining({
            id: 'feed-ai',
            icon_url: 'https://ai.example/favicon.ico',
          }),
        ]),
      }),
    );
  });

  it('evaluates mobile matchMedia before hydration so loose feeds and saved open categories mount zero <img> elements until sidebarOpen becomes true', async () => {
    isMobileMatches = true;
    setOpenSidebarCategories(['AI']);

    const observedSidebarImgMutations: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (node instanceof Element) {
            if (
              node.localName === 'img' &&
              node.closest('[data-sidebar-sources]')
            ) {
              observedSidebarImgMutations.push(node.getAttribute('src') || '');
            }
            for (const img of Array.from(node.querySelectorAll('img'))) {
              if (img.closest('[data-sidebar-sources]')) {
                observedSidebarImgMutations.push(img.getAttribute('src') || '');
              }
            }
          }
        }
      }
    });
    observer.observe(domEnv.container, { childList: true, subtree: true });

    const children = createRawSnippet(() => ({
      render: () => '<section>Mobile Inbox</section>',
    }));

    mounted = mount(Layout, {
      target: domEnv.container,
      props: {
        data: { ...baseLayoutData },
        children,
      },
    });
    flushSync();
    await tick();

    const sidebar = domEnv.container.querySelector('#app-sidebar');
    expect(sidebar).not.toBeNull();
    expect(isElementInert(sidebar)).toBe(true);
    expect(getSidebarFeedImages(domEnv.container)).toHaveLength(0);
    // Verify no transient <img> was ever inserted and removed during hydration
    expect(observedSidebarImgMutations).toEqual([]);
    observer.disconnect();

    // Open mobile sidebar via More button -> sidebarOpen becomes true
    const moreBtn = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>(
        '.mobile-core-nav button',
      ),
    ).find((btn) => btn.textContent?.includes('More'));
    expect(moreBtn).toBeDefined();

    moreBtn!.click();
    flushSync();
    await tick();

    expect(isElementInert(sidebar)).toBe(false);
    const imgs = getAllSidebarImages(domEnv.container);
    expect(getSidebarIconSources(domEnv.container)).toEqual([
      'https://ai.example/favicon.ico',
      'https://root.example/favicon.ico',
    ]);
    for (const img of imgs) {
      expect(img.getAttribute('loading')).toBe('lazy');
      expect(img.getAttribute('decoding')).toBe('async');
    }

    // Closing mobile drawer returns #app-sidebar to inert with null icon sources
    const closeBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#app-sidebar button[aria-label="Close navigation"]',
    );
    expect(closeBtn).not.toBeNull();
    closeBtn!.click();
    flushSync();
    await tick();

    expect(isElementInert(sidebar)).toBe(true);
    expect(getSidebarFeedImages(domEnv.container)).toHaveLength(0);
  });

  it('loads icons only for loose feeds and open categories on desktop, keeps icons mounted when collapsing an opened category, and resets on logout or user switch', async () => {
    isMobileMatches = false;
    setOpenSidebarCategories(['AI']);

    const reactiveLayout = new SvelteMap<string, typeof baseLayoutData>([
      ['data', { ...baseLayoutData }],
    ]);
    const reactiveUrl = new SvelteMap<string, URL>([
      ['url', new URL('http://localhost/inbox')],
    ]);
    Object.defineProperty(pageState.page, 'url', {
      configurable: true,
      get: () => reactiveUrl.get('url')!,
      set: (next: URL) => {
        reactiveUrl.set('url', next);
      },
    });

    const children = createRawSnippet(() => ({
      render: () => '<section>Desktop Inbox</section>',
    }));

    mounted = mount(Layout, {
      target: domEnv.container,
      props: {
        get data() {
          return reactiveLayout.get('data')!;
        },
        children,
      },
    });
    flushSync();
    await tick();

    // 1. Hydrated desktop sidebar loads loose root feed + saved open category (AI), keeping closed category (Tech) at zero
    expect(getSidebarIconSources(domEnv.container)).toEqual([
      'https://ai.example/favicon.ico',
      'https://root.example/favicon.ico',
    ]);
    for (const img of getAllSidebarImages(domEnv.container)) {
      expect(img.getAttribute('loading')).toBe('lazy');
      expect(img.getAttribute('decoding')).toBe('async');
    }

    // 2. Open Tech category -> loads Tech icon as well
    const techToggle = domEnv.container.querySelector<HTMLButtonElement>(
      '#app-sidebar [data-sidebar-category="Tech"] button.nav-folder-toggle',
    );
    expect(techToggle).not.toBeNull();
    expect(techToggle?.getAttribute('aria-expanded')).toBe('false');
    techToggle!.click();
    flushSync();
    await tick();

    expect(techToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(getSidebarIconSources(domEnv.container)).toEqual([
      'https://ai.example/favicon.ico',
      'https://root.example/favicon.ico',
      'https://tech.example/favicon.ico',
    ]);

    // 3. Collapse Tech category -> keeps Tech <img> mounted in hidden/inert session panel
    techToggle!.click();
    flushSync();
    await tick();

    expect(techToggle?.getAttribute('aria-expanded')).toBe('false');
    const techPanel = domEnv.container.querySelector<HTMLElement>(
      '#app-sidebar [data-sidebar-category="Tech"] .nav-folder-children',
    );
    expect(techPanel).not.toBeNull();
    expect(techPanel?.hasAttribute('hidden')).toBe(true);
    expect(isElementInert(techPanel)).toBe(true);
    expect(getSidebarIconSources(domEnv.container)).toEqual([
      'https://ai.example/favicon.ico',
      'https://root.example/favicon.ico',
      'https://tech.example/favicon.ico',
    ]);

    // Renaming a collapsed session-opened category preserves its mounted icon under the new name
    emitFeedStateMutation({
      type: 'rename_category',
      category: 'Tech',
      nextCategory: 'Systems',
      feedIds: ['feed-tech'],
    });
    flushSync();
    await tick();
    expect(getSidebarIconSources(domEnv.container)).toEqual([
      'https://ai.example/favicon.ico',
      'https://root.example/favicon.ico',
      'https://tech.example/favicon.ico',
    ]);

    // 4. Switch user from alice to bob -> resets openCategories and sessionOpenedCategories
    setOpenSidebarCategories([]);
    reactiveLayout.set('data', {
      ...baseLayoutData,
      userId: 'bob',
      sessionId: 'sess-bob',
    });
    flushSync();
    await tick();

    // Uncategorized root feed remains visible, while collapsed categories unmount/reset
    expect(getSidebarIconSources(domEnv.container)).toEqual([
      'https://root.example/favicon.ico',
    ]);

    // Re-open AI as bob, collapse it, then log out -> resets session state
    const bobAiToggle = domEnv.container.querySelector<HTMLButtonElement>(
      '#app-sidebar [data-sidebar-category="AI"] button.nav-folder-toggle',
    );
    bobAiToggle!.click();
    flushSync();
    bobAiToggle!.click();
    flushSync();
    expect(getSidebarIconSources(domEnv.container)).toEqual([
      'https://ai.example/favicon.ico',
      'https://root.example/favicon.ico',
    ]);

    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...window.location,
        assign: vi.fn(),
      },
    });
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ success: true }, { status: 200 }),
    );
    const logoutBtn = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>(
        '#app-sidebar button',
      ),
    ).find((btn) => btn.textContent?.includes('Log out'));
    logoutBtn!.click();
    await vi.waitFor(() =>
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith('/api/logout', {
        method: 'POST',
      }),
    );
    flushSync();
    await tick();
    expect(domEnv.container.querySelector('#app-sidebar')).toBeNull();

    // Signing back in with a fresh session starts with cleared sessionOpenedCategories
    setOpenSidebarCategories([]);
    reactiveLayout.set('data', {
      ...baseLayoutData,
      userId: 'bob',
      sessionId: 'sess-bob-relogin',
    });
    flushSync();
    await tick();
    expect(getSidebarIconSources(domEnv.container)).toEqual([
      'https://root.example/favicon.ico',
    ]);
  });

  it('loads icons only for auto-expanded target category after hydration on /feeds/[id], /?category=, and /digest?feedId= (and defers on closed mobile drawer)', async () => {
    const children = createRawSnippet(() => ({
      render: () => '<section>Auto-expanded Target</section>',
    }));

    for (const [href, expectedSources] of [
      [
        'http://localhost/feeds/feed-ai',
        ['https://ai.example/favicon.ico', 'https://root.example/favicon.ico'],
      ],
      [
        'http://localhost/?category=Tech',
        [
          'https://root.example/favicon.ico',
          'https://tech.example/favicon.ico',
        ],
      ],
      [
        'http://localhost/digest?feedId=feed-ai',
        ['https://ai.example/favicon.ico', 'https://root.example/favicon.ico'],
      ],
      [
        'http://localhost/feeds/feed-root',
        ['https://root.example/favicon.ico'],
      ],
    ] as const) {
      resetSidebarSessionStateForTests();
      storageMap.clear();
      isMobileMatches = false;
      pageState.page.url = new URL(href);
      pageState.page.route = { id: new URL(href).pathname };

      mounted = mount(Layout, {
        target: domEnv.container,
        props: {
          data: { ...baseLayoutData },
          children,
        },
      });
      flushSync();
      await tick();

      expect(getSidebarIconSources(domEnv.container)).toEqual(expectedSources);

      await unmount(mounted);
      mounted = null;
      domEnv.container.innerHTML = '';
    }

    // On mobile, auto-expanded /feeds/feed-ai keeps sidebar icon sources null until More opens #app-sidebar
    resetSidebarSessionStateForTests();
    storageMap.clear();
    isMobileMatches = true;
    pageState.page.url = new URL('http://localhost/feeds/feed-ai');
    pageState.page.route = { id: '/feeds/[id]' };

    mounted = mount(Layout, {
      target: domEnv.container,
      props: {
        data: { ...baseLayoutData },
        children,
      },
    });
    flushSync();
    await tick();

    expect(getSidebarFeedImages(domEnv.container)).toHaveLength(0);

    const moreBtn = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>(
        '.mobile-core-nav button',
      ),
    ).find((btn) => btn.textContent?.includes('More'));
    moreBtn!.click();
    flushSync();
    await tick();

    expect(getSidebarIconSources(domEnv.container)).toEqual([
      'https://ai.example/favicon.ico',
      'https://root.example/favicon.ico',
    ]);
  });

  it('sets inert on the mounted PWABanner container when mobile #app-sidebar or QuickJumpModal opens and removes it on close', async () => {
    const uaSpy = vi
      .spyOn(navigator, 'userAgent', 'get')
      .mockReturnValue(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36',
      );
    try {
      isMobileMatches = true;
      const children = createRawSnippet(() => ({
        render: () => '<section>Mobile Inbox</section>',
      }));

      mounted = mount(Layout, {
        target: domEnv.container,
        props: {
          data: { ...baseLayoutData },
          children,
        },
      });
      flushSync();
      await tick();

      const promptEvent = new Event('beforeinstallprompt', {
        cancelable: true,
      }) as Event & {
        prompt: () => void;
        userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
      };
      promptEvent.prompt = vi.fn();
      promptEvent.userChoice = new Promise(() => undefined);
      domEnv.window.dispatchEvent(promptEvent);
      flushSync();
      await tick();

      const bannerContainer = domEnv.container.querySelector<HTMLDivElement>(
        '[role="region"][aria-label="Install Feed Me Maybe"]',
      );
      expect(bannerContainer).not.toBeNull();
      expect(bannerContainer!.className).toContain('z-40');
      expect(bannerContainer!.className).not.toContain('z-[100]');
      expect(bannerContainer!.className).toContain('--fmm-mobile-nav-height');
      expect(isElementInert(bannerContainer)).toBe(false);

      const dismissButton = bannerContainer!.querySelector<HTMLButtonElement>(
        'button[aria-label="Dismiss"]',
      );
      expect(dismissButton).not.toBeNull();

      // Opening mobile #app-sidebar drawer marks PWABanner inert
      const moreBtn = Array.from(
        domEnv.container.querySelectorAll<HTMLButtonElement>(
          '.mobile-core-nav button',
        ),
      ).find((btn) => btn.textContent?.includes('More'));
      expect(moreBtn).toBeDefined();

      moreBtn!.click();
      flushSync();
      await tick();
      expect(isElementInert(bannerContainer)).toBe(true);

      // Closing mobile #app-sidebar drawer restores PWABanner interactivity
      const closeSidebarBtn = domEnv.container.querySelector<HTMLButtonElement>(
        '#app-sidebar button[aria-label="Close navigation"]',
      );
      expect(closeSidebarBtn).not.toBeNull();
      closeSidebarBtn!.click();
      flushSync();
      await tick();
      expect(isElementInert(bannerContainer)).toBe(false);

      // Opening QuickJumpModal marks PWABanner inert and keeps focus inside modal on Escape
      domEnv.document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'k',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      flushSync();
      await tick();
      const quickJumpDialog = domEnv.container.querySelector(
        '[data-quick-jump-dialog]',
      );
      expect(quickJumpDialog).not.toBeNull();
      expect(isElementInert(bannerContainer)).toBe(true);

      // Closing QuickJumpModal via Escape leaves PWABanner visible and restores interactivity
      quickJumpDialog!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      flushSync();
      await tick();
      expect(
        domEnv.container.querySelector('[data-quick-jump-dialog]'),
      ).toBeNull();
      expect(
        domEnv.container.querySelector(
          '[role="region"][aria-label="Install Feed Me Maybe"]',
        ),
      ).not.toBeNull();
      expect(isElementInert(bannerContainer)).toBe(false);

      // Dismissing PWABanner from keyboard hands focus off to #main-content
      const mainContent = domEnv.container.querySelector('#main-content');
      expect(mainContent).not.toBeNull();
      dismissButton!.focus();
      expect(domEnv.document.activeElement).toBe(dismissButton);
      dismissButton!.click();
      flushSync();
      await tick();
      expect(domEnv.document.activeElement).toBe(mainContent);
      expect(
        domEnv.container.querySelector(
          '[role="region"][aria-label="Install Feed Me Maybe"]',
        ),
      ).toBeNull();
    } finally {
      uaSpy.mockRestore();
    }
  });
});
