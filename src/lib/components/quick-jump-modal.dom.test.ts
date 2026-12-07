import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  setInputValue,
  setupDomTestEnv,
  type DomTestEnv,
} from '#lib/test-utils/dom.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';

const navMocks = vi.hoisted(() => {
  const afterNavigateCallbacks = new Set<() => void>();
  return {
    afterNavigateCallbacks,
    afterNavigate: vi.fn((cb: () => void) => {
      afterNavigateCallbacks.add(cb);
    }),
    goto: vi.fn(async (_href: string) => undefined),
    invalidate: vi.fn(async () => undefined),
    refreshAll: vi.fn(async () => undefined),
  };
});

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const offlineMocks = vi.hoisted(() => ({
  activateOfflineUser: vi.fn(async () => 'admin'),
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
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/inbox'),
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

vi.mock('$app/navigation', () => ({
  afterNavigate: navMocks.afterNavigate,
  goto: navMocks.goto,
  invalidate: navMocks.invalidate,
  refreshAll: navMocks.refreshAll,
}));
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', () => ({
  FEED_DISCOVERY_TIMEOUT_MS: 30_000,
  DEFAULT_CSRF_FETCH_TIMEOUT_MS: 15_000,
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/feeds.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/feeds.ts')>();
  return {
    ...actual,
    syncFeeds: vi.fn(async () => undefined),
  };
});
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

import QuickJumpModal from './QuickJumpModal.svelte';
import Layout from '../../routes/+layout.svelte';

const sampleFeeds = [
  {
    id: 'feed-ai',
    title: 'ArXiv AI',
    icon_url: null,
    category: 'AI',
    unread_count: 4,
  },
  {
    id: 'feed-web',
    title: 'Web Standards',
    icon_url: null,
    category: 'Tech',
    unread_count: 1,
  },
];

const sampleSearches = [
  {
    id: 'search-wcag',
    name: 'WCAG Updates',
    query: 'wcag is:unread',
    description: '',
    sort: 'recent' as const,
    pinned: true,
    unreadCount: 2,
    totalCount: 2,
    createdAt: 0,
    updatedAt: 0,
  },
];

function dispatchKey(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit & { alreadyPrevented?: boolean } = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  if (init.alreadyPrevented) {
    event.preventDefault();
  }
  target.dispatchEvent(event);
  return event;
}

async function settleFocus(): Promise<void> {
  flushSync();
  await tick();
  await Promise.resolve();
  await Promise.resolve();
  flushSync();
}

describe('QuickJumpModal focus, ARIA semantics, and +layout integration', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let mobileMatches = false;

  beforeEach(() => {
    vi.clearAllMocks();
    navMocks.afterNavigateCallbacks.clear();
    mobileMatches = false;
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    env = setupDomTestEnv();
    const customMatchMedia = (query: string) => ({
      matches: query.includes('max-width: 767px') ? mobileMatches : false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    });
    Object.assign(env.window, { matchMedia: customMatchMedia });
    vi.stubGlobal('matchMedia', customMatchMedia);
    pageState.page.url = new URL('http://localhost/inbox');
    pageState.page.data = {
      userId: 'admin',
      sessionId: 'sess-live',
      feeds: sampleFeeds,
      pinnedSearches: sampleSearches,
    };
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
  });

  it('exposes valid combobox ARIA states, hides #quick-jump-listbox on zero matches, and announces empty results in a persistent role="status" region', async () => {
    mounted = mount(QuickJumpModal, {
      target: env.container,
      props: {
        open: true,
        feeds: sampleFeeds,
        feedCategories: ['AI', 'Tech'],
        savedSearches: sampleSearches,
        currentUrl: new URL('http://localhost/inbox'),
      },
    });
    flushSync();
    env.flushRaf();

    const input = env.document.getElementById(
      'quick-jump-input',
    ) as HTMLInputElement;
    const listbox = env.document.getElementById(
      'quick-jump-listbox',
    ) as HTMLElement;
    const status = env.document.getElementById(
      'quick-jump-status',
    ) as HTMLElement;

    expect(env.document.activeElement).toBe(input);
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-controls')).toBe('quick-jump-listbox');
    expect(input.getAttribute('aria-activedescendant')).toBeTruthy();

    expect(listbox.hasAttribute('hidden')).toBe(false);
    expect(listbox.querySelectorAll('[role="option"]').length).toBeGreaterThan(
      0,
    );
    expect(listbox.querySelector(':scope > p')).toBeNull();

    // Persistent status region is mounted while non-empty, with empty text
    expect(status).toBeTruthy();
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent?.trim()).toBe('');

    // Filter down to zero matches
    setInputValue(input, 'zzz-no-destination-match-zzz');
    flushSync();

    const statusAfterZeroMatch = env.document.getElementById(
      'quick-jump-status',
    ) as HTMLElement;
    expect(statusAfterZeroMatch).toBe(status);
    expect(statusAfterZeroMatch.textContent?.trim()).toBe(
      'No matching categories, feeds, saved searches, or views.',
    );

    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.getAttribute('aria-activedescendant')).toBeNull();
    expect(listbox.hasAttribute('hidden')).toBe(true);
    expect(listbox.querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(listbox.querySelector('p')).toBeNull();

    // Typing a matching query again re-expands listbox on the same persistent live region
    setInputValue(input, 'ArXiv');
    flushSync();

    expect(env.document.getElementById('quick-jump-status')).toBe(status);
    expect(status.textContent?.trim()).toBe('');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'quick-jump-opt-feed%3Afeed-ai',
    );
    expect(listbox.hasAttribute('hidden')).toBe(false);
  });

  it('cycles Tab / Shift+Tab between Close and #quick-jump-input while skipping tabindex="-1" options and ignoring defaultPrevented events', () => {
    mounted = mount(QuickJumpModal, {
      target: env.container,
      props: {
        open: true,
        feeds: sampleFeeds,
        feedCategories: ['AI'],
        savedSearches: sampleSearches,
        currentUrl: new URL('http://localhost/inbox'),
      },
    });
    flushSync();
    env.flushRaf();

    const input = env.document.getElementById(
      'quick-jump-input',
    ) as HTMLInputElement;
    const closeBtn = env.container.querySelector(
      'button[aria-label="Close quick jump"]',
    ) as HTMLButtonElement;

    expect(env.document.activeElement).toBe(input);

    // defaultPrevented Tab or Escape must not trap focus or close the modal
    dispatchKey(input, 'Tab', { alreadyPrevented: true });
    expect(env.document.activeElement).toBe(input);
    dispatchKey(input, 'Escape', { alreadyPrevented: true });
    expect(
      env.container.querySelector('[data-quick-jump-dialog]'),
    ).toBeTruthy();

    // Forward Tab from #quick-jump-input (last tabbable control) wraps to Close button, skipping role="option"[tabindex="-1"]
    const forwardTab = dispatchKey(input, 'Tab');
    expect(forwardTab.defaultPrevented).toBe(true);
    expect(env.document.activeElement).toBe(closeBtn);

    // Backward Shift+Tab from Close button (first tabbable control) wraps to #quick-jump-input
    const backwardTab = dispatchKey(closeBtn, 'Tab', { shiftKey: true });
    expect(backwardTab.defaultPrevented).toBe(true);
    expect(env.document.activeElement).toBe(input);
  });

  it('falls back cleanly from inert openers to mobileMoreButtonEl or #main-content on Escape, and focuses #main-content on same-route and cross-route selection', async () => {
    const shellHost = env.document.createElement('div');
    shellHost.innerHTML = `
      <aside id="inert-sidebar" inert>
        <button id="inert-opener" type="button">Inert Sidebar Button</button>
      </aside>
      <button id="mobile-more" type="button">More</button>
      <main id="main-content" tabindex="-1">Stream</main>
    `;
    env.document.body.appendChild(shellHost);

    const inertOpener = env.document.getElementById(
      'inert-opener',
    ) as HTMLButtonElement;
    const mobileMore = env.document.getElementById(
      'mobile-more',
    ) as HTMLButtonElement;
    const mainContent = env.document.getElementById(
      'main-content',
    ) as HTMLElement;

    // 1. Inert opener falls back to mobileMoreButtonEl on Escape
    inertOpener.focus();
    mounted = mount(QuickJumpModal, {
      target: env.container,
      props: {
        open: true,
        feeds: sampleFeeds,
        feedCategories: ['AI'],
        savedSearches: sampleSearches,
        currentUrl: new URL('http://localhost/inbox'),
        previouslyFocused: inertOpener,
        mobileMoreButtonEl: mobileMore,
        mainContentEl: mainContent,
      },
    });
    flushSync();
    env.flushRaf();

    const input = env.document.getElementById(
      'quick-jump-input',
    ) as HTMLInputElement;
    dispatchKey(input, 'Escape');
    await settleFocus();

    expect(env.container.querySelector('[data-quick-jump-dialog]')).toBeNull();
    expect(env.document.activeElement).toBe(mobileMore);

    await unmount(mounted);
    mounted = null;

    // 2. Same-route selection (/inbox -> Unread /inbox) skips goto() and focuses #main-content
    mobileMore.focus();
    mounted = mount(QuickJumpModal, {
      target: env.container,
      props: {
        open: true,
        feeds: sampleFeeds,
        feedCategories: ['AI'],
        savedSearches: sampleSearches,
        currentUrl: new URL('http://localhost/inbox'),
        mainContentEl: mainContent,
      },
    });
    flushSync();
    env.flushRaf();

    const sameRouteBtn = env.document.getElementById(
      'quick-jump-opt-view%3Ainbox',
    ) as HTMLButtonElement;
    expect(sameRouteBtn).toBeTruthy();
    sameRouteBtn.click();
    await settleFocus();

    expect(navMocks.goto).not.toHaveBeenCalled();
    expect(env.container.querySelector('[data-quick-jump-dialog]')).toBeNull();
    expect(env.document.activeElement).toBe(mainContent);

    await unmount(mounted);
    mounted = null;

    // 3. Cross-route selection calls onNavigate + goto() and focuses #main-content
    const onNavigate = vi.fn();
    mobileMore.focus();
    mounted = mount(QuickJumpModal, {
      target: env.container,
      props: {
        open: true,
        feeds: sampleFeeds,
        feedCategories: ['AI'],
        savedSearches: sampleSearches,
        currentUrl: new URL('http://localhost/inbox'),
        mainContentEl: mainContent,
        onNavigate,
      },
    });
    flushSync();
    env.flushRaf();

    const savedViewBtn = env.document.getElementById(
      'quick-jump-opt-view%3Asaved',
    ) as HTMLButtonElement;
    savedViewBtn.click();
    await settleFocus();

    expect(onNavigate).toHaveBeenCalledOnce();
    expect(navMocks.goto).toHaveBeenCalledWith('/saved');
    expect(env.document.activeElement).toBe(mainContent);
  });

  it('guards Ctrl+K against route modals, isolates shell landmarks with inert, restores mobile More focus, and focuses #main-content after QuickJump navigation in +layout.svelte', async () => {
    mobileMatches = true;
    Object.defineProperty(env.window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });

    const routeSnippet = createRawSnippet(() => ({
      render: () =>
        '<div id="route-host"><button id="page-btn" type="button">Page Action</button></div>',
    }));

    mounted = mount(Layout, {
      target: env.container,
      props: {
        data: {
          userId: 'admin',
          sessionId: 'sess-live',
          feeds: sampleFeeds as never[],
          totalFeeds: sampleFeeds.length,
          pausedFeeds: 0,
          feedCategories: ['AI', 'Tech'],
          pinnedSearches: sampleSearches,
          savedSearches: sampleSearches,
          globalSettings: {
            articleOpenMode: 'app' as const,
            hideOnOpen: false,
          },
        },
        children: routeSnippet,
      },
    });
    await settleFocus();

    const mainContent = env.document.getElementById(
      'main-content',
    ) as HTMLElement;
    const sidebar = env.document.getElementById('app-sidebar') as HTMLElement;
    const mobileNav = env.container.querySelector(
      '.mobile-core-nav',
    ) as HTMLElement;
    const mobileStatus = env.container.querySelector(
      '.mobile-status-strip',
    ) as HTMLElement;

    expect(mainContent.className).not.toContain('focus:outline-none');

    // 1. Mount an active route modal (aria-modal="true") inside #route-host -> Ctrl+K MUST be blocked!
    const routeHost = env.document.getElementById('route-host') as HTMLElement;
    const routeModal = env.document.createElement('div');
    routeModal.setAttribute('role', 'dialog');
    routeModal.setAttribute('aria-modal', 'true');
    const routeModalBtn = env.document.createElement('button');
    routeModalBtn.type = 'button';
    routeModalBtn.textContent = 'Preview Close';
    routeModal.appendChild(routeModalBtn);
    routeHost.appendChild(routeModal);
    routeModalBtn.focus();

    const blockedCtrlK = dispatchKey(routeModalBtn, 'k', { ctrlKey: true });
    flushSync();
    expect(blockedCtrlK.defaultPrevented).toBe(false);
    expect(env.container.querySelector('[data-quick-jump-dialog]')).toBeNull();

    // Remove route modal
    routeModal.remove();

    // 2. Open mobile drawer via More button, then press Ctrl+K -> opens QuickJump, closes drawer, sets inert on shell landmarks
    const moreButtons = Array.from(
      mobileNav.querySelectorAll<HTMLButtonElement>('button'),
    );
    const mobileMoreBtn = moreButtons.find((btn) =>
      btn.textContent?.includes('More'),
    ) as HTMLButtonElement;
    expect(mobileMoreBtn).toBeTruthy();

    mobileMoreBtn.focus();
    mobileMoreBtn.click();
    await settleFocus();
    expect(sidebar.getAttribute('aria-modal')).toBe('true');

    const sidebarLink = sidebar.querySelector('a[href]') as HTMLElement;
    sidebarLink.focus();

    const openCtrlK = dispatchKey(sidebarLink, 'k', { ctrlKey: true });
    flushSync();
    env.flushRaf();

    expect(openCtrlK.defaultPrevented).toBe(true);
    expect(
      env.container.querySelector('[data-quick-jump-dialog]'),
    ).toBeTruthy();
    expect(sidebar.getAttribute('aria-modal')).toBeNull();
    expect(
      sidebar.hasAttribute('inert') ||
        Boolean((sidebar as HTMLElement & { inert?: boolean }).inert),
    ).toBe(true);
    expect(
      mainContent.hasAttribute('inert') ||
        Boolean((mainContent as HTMLElement & { inert?: boolean }).inert),
    ).toBe(true);
    expect(
      mobileNav.hasAttribute('inert') ||
        Boolean((mobileNav as HTMLElement & { inert?: boolean }).inert),
    ).toBe(true);
    if (mobileStatus) {
      expect(
        mobileStatus.hasAttribute('inert') ||
          Boolean((mobileStatus as HTMLElement & { inert?: boolean }).inert),
      ).toBe(true);
    }

    // Pressing Escape clears inert on mainContent and mobileNav and restores focus to mobileMoreBtn!
    const quickJumpInput = env.document.getElementById(
      'quick-jump-input',
    ) as HTMLInputElement;
    dispatchKey(quickJumpInput, 'Escape');
    await settleFocus();

    expect(env.container.querySelector('[data-quick-jump-dialog]')).toBeNull();
    expect(mainContent.hasAttribute('inert')).toBe(false);
    expect(mobileNav.hasAttribute('inert')).toBe(false);
    expect(env.document.activeElement).toBe(mobileMoreBtn);

    // 3. Re-open QuickJump and select a cross-route item -> afterNavigate focuses #main-content
    navMocks.goto.mockImplementationOnce(async (href: string) => {
      pageState.page.url = new URL(href, 'http://localhost');
      for (const cb of navMocks.afterNavigateCallbacks) {
        cb();
      }
    });

    dispatchKey(mobileMoreBtn, 'k', { ctrlKey: true });
    flushSync();
    env.flushRaf();

    const savedOption = env.document.getElementById(
      'quick-jump-opt-view%3Asaved',
    ) as HTMLButtonElement;
    savedOption.click();
    await settleFocus();

    expect(navMocks.goto).toHaveBeenCalledWith('/saved');
    expect(env.document.activeElement).toBe(mainContent);
  });
});
