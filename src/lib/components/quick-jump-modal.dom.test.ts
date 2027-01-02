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
const feedMocks = vi.hoisted(() => ({
  syncFeeds: vi.fn(async () => undefined),
}));

vi.mock('#lib/feeds.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/feeds.ts')>();
  return {
    ...actual,
    syncFeeds: feedMocks.syncFeeds,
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

  it('exposes valid combobox ARIA states, announces article-search fallback on zero destination matches in a persistent role="status" region, and navigates on Enter', async () => {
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

    // Whitespace-only query does not append an article-search fallback item
    setInputValue(input, '   ');
    flushSync();
    expect(
      env.document.getElementById('quick-jump-opt-search%3Aarticle-fallback'),
    ).toBeNull();

    // Filter down to zero destination matches -> falls back to full-text article search
    setInputValue(input, 'zzz-no-destination-match-zzz');
    flushSync();

    const statusAfterZeroMatch = env.document.getElementById(
      'quick-jump-status',
    ) as HTMLElement;
    expect(statusAfterZeroMatch).toBe(status);
    expect(statusAfterZeroMatch.textContent?.trim()).toBe(
      'No matching destinations or commands. Press Enter to search articles for "zzz-no-destination-match-zzz".',
    );

    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'quick-jump-opt-search%3Aarticle-fallback',
    );
    expect(listbox.hasAttribute('hidden')).toBe(false);
    const fallbackOptions = listbox.querySelectorAll('[role="option"]');
    expect(fallbackOptions).toHaveLength(1);
    expect(fallbackOptions[0]?.textContent).toContain(
      'Search articles for "zzz-no-destination-match-zzz"',
    );
    expect(listbox.querySelector(':scope > p')).toBeNull();

    // Typing a matching query again clears the fallback status message on the same persistent live region
    setInputValue(input, 'ArXiv');
    flushSync();

    expect(env.document.getElementById('quick-jump-status')).toBe(status);
    expect(status.textContent?.trim()).toBe('');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'quick-jump-opt-feed%3Afeed-ai',
    );
    expect(listbox.hasAttribute('hidden')).toBe(false);

    // Unmatched query + Enter navigates to /search?q=...
    setInputValue(input, 'sqlite & fts5');
    flushSync();
    dispatchKey(input, 'Enter');
    await settleFocus();

    expect(navMocks.goto).toHaveBeenCalledWith('/search?q=sqlite+%26+fts5');
    expect(env.container.querySelector('[data-quick-jump-dialog]')).toBeNull();
  });

  it('executes enabled commands, ignores disabled commands, and restores opener focus for non-modal commands', async () => {
    const opener = env.document.createElement('button');
    opener.type = 'button';
    opener.textContent = 'Trigger';
    env.document.body.appendChild(opener);
    opener.focus();

    const onCommand = vi.fn();
    mounted = mount(QuickJumpModal, {
      target: env.container,
      props: {
        open: true,
        feeds: sampleFeeds,
        commands: [
          {
            id: 'sync-feeds',
            label: 'Sync feeds',
            subtitle: 'Command · Refresh all RSS and web feeds',
            badge: 'Syncing…',
            disabled: true,
            keywords: ['sync'],
          },
          {
            id: 'toggle-unread-only',
            label: 'Toggle unread-only sources',
            subtitle: 'Command · Filter sidebar sources to unread',
            badge: 'Off',
            keywords: ['unread'],
          },
        ],
        currentUrl: new URL('http://localhost/inbox'),
        previouslyFocused: opener,
        onCommand,
      },
    });
    flushSync();
    env.flushRaf();

    const disabledOpt = env.document.getElementById(
      'quick-jump-opt-command%3Async-feeds',
    ) as HTMLButtonElement;
    expect(disabledOpt).toBeTruthy();
    expect(disabledOpt.getAttribute('aria-disabled')).toBe('true');
    disabledOpt.click();
    await settleFocus();

    expect(onCommand).not.toHaveBeenCalled();
    expect(
      env.container.querySelector('[data-quick-jump-dialog]'),
    ).toBeTruthy();

    const enabledOpt = env.document.getElementById(
      'quick-jump-opt-command%3Atoggle-unread-only',
    ) as HTMLButtonElement;
    expect(enabledOpt).toBeTruthy();
    enabledOpt.click();
    await settleFocus();

    expect(onCommand).toHaveBeenCalledWith('toggle-unread-only');
    expect(navMocks.goto).not.toHaveBeenCalled();
    expect(env.container.querySelector('[data-quick-jump-dialog]')).toBeNull();
    expect(env.document.activeElement).toBe(opener);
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

    // 2. Same-route selection (/ -> All /) skips goto() and focuses #main-content
    mobileMore.focus();
    mounted = mount(QuickJumpModal, {
      target: env.container,
      props: {
        open: true,
        feeds: sampleFeeds,
        feedCategories: ['AI'],
        savedSearches: sampleSearches,
        currentUrl: new URL('http://localhost/'),
        mainContentEl: mainContent,
      },
    });
    flushSync();
    env.flushRaf();

    const sameRouteBtn = env.document.getElementById(
      'quick-jump-opt-view%3Aall',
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

  it('wires shell commands in +layout.svelte with focus handoff, unread toggle state, disabled sync guard, and settings subpage navigation', async () => {
    Object.defineProperty(env.window.navigator, 'onLine', {
      configurable: true,
      value: true,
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

    const pageBtn = env.document.getElementById(
      'page-btn',
    ) as HTMLButtonElement;
    pageBtn.focus();

    // 1. Add feed command hands focus to Add Feed modal (#modal-feed-url) without restoring to pageBtn
    dispatchKey(pageBtn, 'k', { ctrlKey: true });
    flushSync();
    env.flushRaf();

    const addFeedOpt = env.document.getElementById(
      'quick-jump-opt-command%3Aadd-feed',
    ) as HTMLButtonElement;
    expect(addFeedOpt).toBeTruthy();
    addFeedOpt.click();
    await settleFocus();
    env.flushRaf();

    expect(env.container.querySelector('[data-quick-jump-dialog]')).toBeNull();
    const addFeedDialog = env.container.querySelector(
      '[aria-labelledby="add-feed-title"]',
    );
    expect(addFeedDialog).toBeTruthy();
    expect(env.document.activeElement).toBe(
      env.document.getElementById('modal-feed-url'),
    );

    // Close Add Feed modal and restore focus to pre-Quick-Jump opener
    dispatchKey(env.document.activeElement as HTMLElement, 'Escape');
    await settleFocus();
    expect(
      env.container.querySelector('[aria-labelledby="add-feed-title"]'),
    ).toBeNull();
    expect(env.document.activeElement).toBe(pageBtn);

    // 2. Keyboard shortcuts command hands focus into KeyboardShortcuts dialog
    dispatchKey(pageBtn, 'k', { ctrlKey: true });
    flushSync();
    env.flushRaf();

    const shortcutsOpt = env.document.getElementById(
      'quick-jump-opt-command%3Ashortcuts',
    ) as HTMLButtonElement;
    expect(shortcutsOpt).toBeTruthy();
    shortcutsOpt.click();
    await settleFocus();
    env.flushRaf();

    expect(env.container.querySelector('[data-quick-jump-dialog]')).toBeNull();
    const shortcutsDialog = env.container.querySelector(
      '[aria-labelledby="keyboard-shortcuts-title"]',
    ) as HTMLElement;
    expect(shortcutsDialog).toBeTruthy();
    expect(
      shortcutsDialog === env.document.activeElement ||
        shortcutsDialog.contains(env.document.activeElement),
    ).toBe(true);

    // Close Keyboard Shortcuts modal and restore focus to pre-Quick-Jump opener
    dispatchKey(shortcutsDialog, 'Escape');
    await settleFocus();
    expect(
      env.container.querySelector(
        '[aria-labelledby="keyboard-shortcuts-title"]',
      ),
    ).toBeNull();
    expect(env.document.activeElement).toBe(pageBtn);

    // 3. Toggle unread-only sources command updates sidebar toggle and badge Off -> On
    pageBtn.focus();
    dispatchKey(pageBtn, 'k', { ctrlKey: true });
    flushSync();
    env.flushRaf();

    const toggleOptBefore = env.document.getElementById(
      'quick-jump-opt-command%3Atoggle-unread-only',
    ) as HTMLButtonElement;
    expect(toggleOptBefore.textContent).toContain('Off');
    toggleOptBefore.click();
    await settleFocus();

    const sidebarUnreadBtn = env.container.querySelector(
      '[data-sidebar-unread-toggle]',
    ) as HTMLButtonElement;
    expect(sidebarUnreadBtn?.getAttribute('aria-pressed')).toBe('true');

    // Reopen Quick Jump -> badge is now On
    dispatchKey(pageBtn, 'k', { ctrlKey: true });
    flushSync();
    env.flushRaf();
    const toggleOptAfter = env.document.getElementById(
      'quick-jump-opt-command%3Atoggle-unread-only',
    ) as HTMLButtonElement;
    expect(toggleOptAfter.textContent).toContain('On');

    // 4. Sync feeds command fires syncFeeds() once and stays disabled while syncing is in flight
    let resolveSync!: () => void;
    feedMocks.syncFeeds.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          resolveSync = () => resolve(undefined);
        }),
    );

    const syncOpt = env.document.getElementById(
      'quick-jump-opt-command%3Async-feeds',
    ) as HTMLButtonElement;
    expect(syncOpt.getAttribute('aria-disabled')).toBeNull();
    syncOpt.click();
    await settleFocus();
    expect(feedMocks.syncFeeds).toHaveBeenCalledTimes(1);

    // Reopen while sync is in flight -> Sync feeds is disabled and ignores click
    dispatchKey(pageBtn, 'k', { ctrlKey: true });
    flushSync();
    env.flushRaf();

    const syncOptBusy = env.document.getElementById(
      'quick-jump-opt-command%3Async-feeds',
    ) as HTMLButtonElement;
    expect(syncOptBusy.getAttribute('aria-disabled')).toBe('true');
    expect(syncOptBusy.textContent).toContain('Syncing…');
    syncOptBusy.click();
    await settleFocus();
    expect(feedMocks.syncFeeds).toHaveBeenCalledTimes(1);

    resolveSync();
    await settleFocus();
  });

  it('disables /settings* views with muted Offline badges when QuickJumpModal is offline and blocks click and Enter navigation', async () => {
    const onNavigate = vi.fn();
    const onSelect = vi.fn();

    mounted = mount(QuickJumpModal, {
      target: env.container,
      props: {
        open: true,
        feeds: sampleFeeds,
        feedCategories: ['AI', 'Tech'],
        savedSearches: sampleSearches,
        currentUrl: new URL('http://localhost/inbox'),
        offline: true,
        onNavigate,
        onSelect,
      },
    });
    flushSync();
    env.flushRaf();

    const settingsIds = [
      'view:settings',
      'view:settings-ai',
      'view:settings-memory',
      'view:settings-webhooks',
      'view:settings-tokens',
      'view:settings-status',
    ];

    for (const id of settingsIds) {
      const opt = env.document.getElementById(
        `quick-jump-opt-${encodeURIComponent(id)}`,
      ) as HTMLButtonElement;
      expect(opt).toBeTruthy();
      expect(opt.getAttribute('aria-disabled')).toBe('true');
      expect(opt.textContent).toContain('Offline');
      const badge = opt.querySelector('[data-quick-jump-badge]');
      expect(badge?.textContent?.trim()).toBe('Offline');
      expect(badge?.className).toContain('text-[var(--fmm-ink-muted)]');
      expect(badge?.className).not.toContain('text-[var(--fmm-accent-fg)]');
    }

    // Clicking a disabled settings view does not navigate or close the modal
    const settingsAiOpt = env.document.getElementById(
      'quick-jump-opt-view%3Asettings-ai',
    ) as HTMLButtonElement;
    settingsAiOpt.click();
    await settleFocus();

    expect(navMocks.goto).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(
      env.container.querySelector('[data-quick-jump-dialog]'),
    ).toBeTruthy();

    // Filtering to Settings: AI keeps it reachable via keyboard but Enter is blocked
    const input = env.document.getElementById(
      'quick-jump-input',
    ) as HTMLInputElement;
    setInputValue(input, 'Settings: AI');
    flushSync();

    expect(input.getAttribute('aria-activedescendant')).toBe(
      'quick-jump-opt-view%3Asettings-ai',
    );
    dispatchKey(input, 'Enter');
    await settleFocus();

    expect(navMocks.goto).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(
      env.container.querySelector('[data-quick-jump-dialog]'),
    ).toBeTruthy();

    // Supported offline reading routes remain enabled and navigable
    setInputValue(input, '');
    flushSync();
    const savedOpt = env.document.getElementById(
      'quick-jump-opt-view%3Asaved',
    ) as HTMLButtonElement;
    expect(savedOpt.getAttribute('aria-disabled')).toBeNull();
    savedOpt.click();
    await settleFocus();

    expect(onNavigate).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledOnce();
    expect(navMocks.goto).toHaveBeenCalledWith('/saved');
    expect(env.container.querySelector('[data-quick-jump-dialog]')).toBeNull();
  });

  it('disables add-feed, sync-feeds, and /settings* in +layout.svelte while offline and re-enables them immediately on online recovery', async () => {
    const navigatorStub = { userAgent: 'Linkedom', onLine: false };
    vi.stubGlobal('navigator', navigatorStub);

    try {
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

      const pageBtn = env.document.getElementById(
        'page-btn',
      ) as HTMLButtonElement;
      pageBtn.focus();

      dispatchKey(pageBtn, 'k', { ctrlKey: true });
      flushSync();
      env.flushRaf();

      const addFeedOffline = env.document.getElementById(
        'quick-jump-opt-command%3Aadd-feed',
      ) as HTMLButtonElement;
      const syncFeedsOffline = env.document.getElementById(
        'quick-jump-opt-command%3Async-feeds',
      ) as HTMLButtonElement;
      const settingsGeneralOffline = env.document.getElementById(
        'quick-jump-opt-view%3Asettings',
      ) as HTMLButtonElement;

      expect(addFeedOffline.getAttribute('aria-disabled')).toBe('true');
      expect(addFeedOffline.textContent).toContain('Offline');
      expect(syncFeedsOffline.getAttribute('aria-disabled')).toBe('true');
      expect(syncFeedsOffline.textContent).toContain('Offline');
      expect(settingsGeneralOffline.getAttribute('aria-disabled')).toBe('true');
      expect(settingsGeneralOffline.textContent).toContain('Offline');

      // Clicking disabled add-feed or settings while offline does nothing
      addFeedOffline.click();
      await settleFocus();
      expect(
        env.container.querySelector('[aria-labelledby="add-feed-title"]'),
      ).toBeNull();
      expect(
        env.container.querySelector('[data-quick-jump-dialog]'),
      ).toBeTruthy();

      settingsGeneralOffline.click();
      await settleFocus();
      expect(navMocks.goto).not.toHaveBeenCalled();
      expect(
        env.container.querySelector('[data-quick-jump-dialog]'),
      ).toBeTruthy();

      // Pressing Enter on filtered disabled Add feed does nothing
      const input = env.document.getElementById(
        'quick-jump-input',
      ) as HTMLInputElement;
      setInputValue(input, 'Add feed');
      flushSync();
      expect(input.getAttribute('aria-activedescendant')).toBe(
        'quick-jump-opt-command%3Aadd-feed',
      );
      dispatchKey(input, 'Enter');
      await settleFocus();
      expect(
        env.container.querySelector('[aria-labelledby="add-feed-title"]'),
      ).toBeNull();
      expect(
        env.container.querySelector('[data-quick-jump-dialog]'),
      ).toBeTruthy();

      // Clear filter and recover connectivity while Quick Jump is still open
      setInputValue(input, '');
      flushSync();
      navigatorStub.onLine = true;
      env.window.dispatchEvent(new Event('online'));
      await settleFocus();

      const addFeedOnline = env.document.getElementById(
        'quick-jump-opt-command%3Aadd-feed',
      ) as HTMLButtonElement;
      const syncFeedsOnline = env.document.getElementById(
        'quick-jump-opt-command%3Async-feeds',
      ) as HTMLButtonElement;
      const settingsAiOnline = env.document.getElementById(
        'quick-jump-opt-view%3Asettings-ai',
      ) as HTMLButtonElement;

      expect(addFeedOnline.getAttribute('aria-disabled')).toBeNull();
      expect(addFeedOnline.textContent).not.toContain('Offline');
      expect(addFeedOnline.textContent).toContain('+');
      expect(syncFeedsOnline.getAttribute('aria-disabled')).toBeNull();
      expect(settingsAiOnline.getAttribute('aria-disabled')).toBeNull();
      expect(settingsAiOnline.textContent).not.toContain('Offline');

      // Selecting Settings: AI now navigates normally
      settingsAiOnline.click();
      await settleFocus();

      expect(navMocks.goto).toHaveBeenCalledWith('/settings/ai');
      expect(
        env.container.querySelector('[data-quick-jump-dialog]'),
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back to #main-content when a Quick Jump opener disconnects and restores direct ? shortcut focus', async () => {
    const routeSnippet = createRawSnippet(() => ({
      render: () =>
        '<div id="route-host"><button id="page-btn" type="button">Page Action</button><button id="ephemeral-add-btn" type="button">Ephemeral Add</button><button id="ephemeral-shortcuts-btn" type="button">Ephemeral Shortcuts</button></div>',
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
    const pageBtn = env.document.getElementById(
      'page-btn',
    ) as HTMLButtonElement;
    const ephemeralAddBtn = env.document.getElementById(
      'ephemeral-add-btn',
    ) as HTMLButtonElement;
    const ephemeralShortcutsBtn = env.document.getElementById(
      'ephemeral-shortcuts-btn',
    ) as HTMLButtonElement;

    // 1. Disconnected opener falls back to #main-content when closing Add Feed from Quick Jump
    ephemeralAddBtn.focus();
    dispatchKey(ephemeralAddBtn, 'k', { ctrlKey: true });
    flushSync();
    env.flushRaf();

    const addFeedOpt = env.document.getElementById(
      'quick-jump-opt-command%3Aadd-feed',
    ) as HTMLButtonElement;
    addFeedOpt.click();
    await settleFocus();
    env.flushRaf();

    ephemeralAddBtn.remove();
    dispatchKey(env.document.activeElement as HTMLElement, 'Escape');
    await settleFocus();
    expect(
      env.container.querySelector('[aria-labelledby="add-feed-title"]'),
    ).toBeNull();
    expect(env.document.activeElement).toBe(mainContent);

    // 2. Disconnected opener falls back to #main-content when closing Keyboard Shortcuts from Quick Jump
    ephemeralShortcutsBtn.focus();
    dispatchKey(ephemeralShortcutsBtn, 'k', { ctrlKey: true });
    flushSync();
    env.flushRaf();

    const shortcutsOpt = env.document.getElementById(
      'quick-jump-opt-command%3Ashortcuts',
    ) as HTMLButtonElement;
    shortcutsOpt.click();
    await settleFocus();
    env.flushRaf();

    const shortcutsFromQuickJump = env.container.querySelector(
      '[aria-labelledby="keyboard-shortcuts-title"]',
    ) as HTMLElement;
    expect(shortcutsFromQuickJump).toBeTruthy();

    ephemeralShortcutsBtn.remove();
    dispatchKey(shortcutsFromQuickJump, 'Escape');
    await settleFocus();
    expect(
      env.container.querySelector(
        '[aria-labelledby="keyboard-shortcuts-title"]',
      ),
    ).toBeNull();
    expect(env.document.activeElement).toBe(mainContent);

    // 3. Direct '?' shortcut opens Keyboard Shortcuts and restores focus to #page-btn on Escape
    pageBtn.focus();
    dispatchKey(pageBtn, '?');
    await settleFocus();
    env.flushRaf();

    const directShortcutsDialog = env.container.querySelector(
      '[aria-labelledby="keyboard-shortcuts-title"]',
    ) as HTMLElement;
    expect(directShortcutsDialog).toBeTruthy();
    expect(
      directShortcutsDialog === env.document.activeElement ||
        directShortcutsDialog.contains(env.document.activeElement),
    ).toBe(true);

    dispatchKey(directShortcutsDialog, 'Escape');
    await settleFocus();
    expect(
      env.container.querySelector(
        '[aria-labelledby="keyboard-shortcuts-title"]',
      ),
    ).toBeNull();
    expect(env.document.activeElement).toBe(pageBtn);
  });

  it('lists and executes random and quick-read picker commands online, on zero matches, and offline', async () => {
    pageState.page.url = new URL('http://localhost/articles/art-current');
    pageState.page.params = { id: 'art-current' };
    (pageState.page as Record<string, unknown>).route = {
      id: '/articles/[id]',
    };
    pageState.page.data = {
      userId: 'admin',
      sessionId: 'sess-live',
      feeds: sampleFeeds,
      pinnedSearches: [],
      article: { id: 'art-current' },
    };

    const routeSnippet = createRawSnippet(() => ({
      render: () => `<button id="reader-btn" type="button">Reader</button>`,
    }));

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/articles/random')) {
          if (url.includes('maxMinutes=5')) {
            return new Response(
              JSON.stringify({ article: null, totalMatching: 0 }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          }
          if (url.includes('scope=unread')) {
            return new Response(
              JSON.stringify({
                article: { id: 'unread-picked' },
                totalMatching: 3,
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          }
          return new Response(
            JSON.stringify({
              article: { id: 'saved-picked' },
              totalMatching: 2,
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    try {
      mounted = mount(Layout, {
        target: env.container,
        props: {
          data: {
            userId: 'admin',
            sessionId: 'sess-live',
            feeds: [],
            totalFeeds: 0,
            pausedFeeds: 0,
            feedCategories: ['AI', 'Tech'],
            savedSearches: [],
            pinnedSearches: [],
            globalSettings: {
              articleOpenMode: 'app' as const,
              hideOnOpen: false,
            },
          },
          children: routeSnippet,
        },
      });
      await settleFocus();

      const readerBtn = env.document.getElementById(
        'reader-btn',
      ) as HTMLButtonElement;
      readerBtn.focus();

      // 1. Open Quick Jump and verify all 3 picker commands are listed
      dispatchKey(readerBtn, 'k', { ctrlKey: true });
      flushSync();
      env.flushRaf();

      const savedOpt = env.document.getElementById(
        'quick-jump-opt-command%3Asurprise-saved',
      ) as HTMLButtonElement | null;
      const unreadOpt = env.document.getElementById(
        'quick-jump-opt-command%3Asurprise-unread',
      ) as HTMLButtonElement | null;
      const quickOpt = env.document.getElementById(
        'quick-jump-opt-command%3Aquick-read-5m',
      ) as HTMLButtonElement | null;
      expect(savedOpt?.textContent).toContain('Surprise me (Saved)');
      expect(unreadOpt?.textContent).toContain('Surprise me (Unread)');
      expect(quickOpt?.textContent).toContain('Quick read (<= 5 min)');

      // Execute Surprise me (Saved) — forwards excludeId=art-current and navigates
      savedOpt!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await settleFocus();
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/articles/random?scope=saved&excludeId=art-current',
        expect.objectContaining({
          signal: expect.any(AbortSignal),
        }),
      );
      expect(navMocks.goto).toHaveBeenCalledWith('/articles/saved-picked');

      // 2. Execute Quick read (<= 5 min) — zero matches announces accessible toast status
      navMocks.goto.mockClear();
      dispatchKey(readerBtn, 'k', { ctrlKey: true });
      flushSync();
      env.flushRaf();
      (
        env.document.getElementById(
          'quick-jump-opt-command%3Aquick-read-5m',
        ) as HTMLButtonElement
      ).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await settleFocus();
      expect(navMocks.goto).not.toHaveBeenCalled();
      expect(
        getToasts().some((t) =>
          t.message.includes('No saved articles of 5 min or less'),
        ),
      ).toBe(true);

      // A pick that resolves after the reader moved on does not hijack them
      const readerUrl = pageState.page.url;
      dispatchKey(readerBtn, 'k', { ctrlKey: true });
      flushSync();
      env.flushRaf();
      (
        env.document.getElementById(
          'quick-jump-opt-command%3Asurprise-saved',
        ) as HTMLButtonElement
      ).click();
      pageState.page.url = new URL('http://localhost/history');
      await new Promise((resolve) => setTimeout(resolve, 0));
      await settleFocus();
      expect(navMocks.goto).not.toHaveBeenCalled();
      pageState.page.url = readerUrl;

      // 3. Offline fallback samples cached OfflineArticle rows by reading_time_minutes
      for (const t of [...getToasts()]) removeToast(t.id);
      vi.stubGlobal('navigator', { onLine: false });
      env.window.dispatchEvent(new Event('offline'));
      flushSync();
      offlineMocks.getCachedArticles.mockResolvedValue([
        {
          id: 'offline-long',
          saved: true,
          reading_time_minutes: 18,
          hidden: false,
          rejected: false,
          thumbs_down: false,
        },
        {
          id: 'offline-short',
          saved: true,
          reading_time_minutes: 4,
          hidden: false,
          rejected: false,
          thumbs_down: false,
        },
      ] as never);

      dispatchKey(readerBtn, 'k', { ctrlKey: true });
      flushSync();
      env.flushRaf();
      (
        env.document.getElementById(
          'quick-jump-opt-command%3Aquick-read-5m',
        ) as HTMLButtonElement
      ).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await settleFocus();
      expect(navMocks.goto).toHaveBeenCalledWith('/articles/offline-short');
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllGlobals();
      offlineMocks.getCachedArticles.mockResolvedValue([]);
      pageState.page.url = new URL('http://localhost/inbox');
      pageState.page.params = {};
      delete (pageState.page as Record<string, unknown>).route;
    }
  });
});
