import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { resetSidebarSessionStateForTests } from '#lib/utils/sidebar-state.ts';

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
  activateOfflineUser: vi.fn(async (_scope: string) => 'admin'),
  applyMutationToArticle: vi.fn((a) => a),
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
    state: 'idle' as 'idle' | 'syncing' | 'retrying' | 'blocked',
    needsSignIn: false,
    lastSyncedAt: null as number | null,
    nextAttemptAt: null as number | null,
    lastError: null as string | null,
  })),
  getCachedArticles: vi.fn(async () => []),
  installOfflineSync: vi.fn(() => () => undefined),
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
    url: new URL('http://localhost/'),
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

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', () => ({
  FEED_DISCOVERY_TIMEOUT_MS: 30_000,
  DEFAULT_CSRF_FETCH_TIMEOUT_MS: 15_000,
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/feeds.ts', () => ({
  syncFeeds: vi.fn(async () => false),
}));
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
vi.mock('#lib/components/KeyboardShortcuts.svelte', () => ({
  default: () => {},
}));
vi.mock('#lib/components/ArticleList.svelte', () => ({
  default: () => {},
}));

import Layout from './+layout.svelte';
import HomePage from './+page.svelte';
import InboxPage from './inbox/+page.svelte';

const sampleShellFeeds = [
  {
    id: 'feed-loose',
    title: 'Loose Root Dispatch',
    icon_url: null,
    category: '',
    unread_count: 1,
  },
  {
    id: 'feed-sys-1',
    title: 'Kernel Notes',
    icon_url: null,
    category: 'Systems & Engineering',
    unread_count: 3,
  },
  {
    id: 'feed-ai-1',
    title: 'AI Research Lab',
    icon_url: null,
    category: 'AI',
    unread_count: 2,
  },
].map((feed) => ({
  url: `https://example.com/${feed.id}.xml`,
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

describe('sidebar split folder rows, active category navigation, and Manage feeds stream links', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    resetSidebarSessionStateForTests();
    domEnv = setupDomTestEnv();
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    resetSidebarSessionStateForTests();
    domEnv.cleanup();
  });

  function mountShell(url: string) {
    pageState.page.url = new URL(url);
    const data = {
      userId: 'admin',
      sessionId: 'sess-live',
      feeds: sampleShellFeeds,
      totalFeeds: sampleShellFeeds.length,
      pausedFeeds: 0,
      feedCategories: ['AI', 'Systems & Engineering'],
      pinnedSearches: [],
      savedSearches: [],
      globalSettings: {
        articleOpenMode: 'app' as const,
        hideOnOpen: false,
      },
    };
    pageState.page.data = data;
    const children = createRawSnippet(() => ({
      render: () => '<div data-testid="page-slot">Stream</div>',
    }));
    const target = domEnv.document.createElement('div');
    domEnv.document.body.appendChild(target);
    mounted = mount(Layout, {
      target,
      props: { data, children },
    });
    flushSync();
    return target;
  }

  it('removes Browse sources wrapper, renders named folders before loose feeds, and toggles compact scope pills and indented child feeds', async () => {
    const target = mountShell('http://localhost/');
    await tick();
    flushSync();

    // Outer Browse sources wrapper is removed
    expect(target.querySelector('[data-sidebar-browse-sources]')).toBeNull();
    expect(target.textContent).not.toContain('Browse sources');

    // Named folders appear before loose feeds
    const sidebar = target.querySelector('#app-sidebar') as HTMLElement;
    const aiFolder = sidebar.querySelector(
      '[data-sidebar-category="AI"]',
    ) as HTMLElement;
    const sysFolder = sidebar.querySelector(
      '[data-sidebar-category="Systems & Engineering"]',
    ) as HTMLElement;
    const looseLink = sidebar.querySelector(
      'a[href="/feeds/feed-loose"]',
    ) as HTMLAnchorElement;
    expect(aiFolder).not.toBeNull();
    expect(sysFolder).not.toBeNull();
    expect(looseLink).not.toBeNull();
    expect(looseLink.classList.contains('nav-item-indented')).toBe(false);

    const sourceContainer = aiFolder.parentElement as HTMLElement;
    const sourceChildren = Array.from(sourceContainer.children);
    expect(sourceChildren.indexOf(aiFolder)).toBeLessThan(
      sourceChildren.indexOf(sysFolder),
    );
    expect(sourceChildren.indexOf(sysFolder)).toBeLessThan(
      sourceChildren.indexOf(looseLink),
    );

    // Folder row splits chevron toggle and category stream link
    const toggleBtn = sysFolder.querySelector(
      'button.nav-folder-toggle',
    ) as HTMLButtonElement;
    const folderLink = sysFolder.querySelector(
      'a.nav-folder-link',
    ) as HTMLAnchorElement;
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(folderLink.getAttribute('href')).toBe(
      '/?category=Systems+%26+Engineering',
    );
    expect(
      toggleBtn
        .querySelector('.nav-section-chevron')
        ?.classList.contains('nav-section-chevron-open'),
    ).toBe(false);

    // Click chevron to expand folder
    toggleBtn.click();
    await tick();
    flushSync();

    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(
      toggleBtn
        .querySelector('.nav-section-chevron')
        ?.classList.contains('nav-section-chevron-open'),
    ).toBe(true);

    // Scope pills replace full-height All/Unread/Briefing rows
    const pillGroup = sysFolder.querySelector(
      '[role="group"][aria-label="Systems & Engineering views"]',
    ) as HTMLElement;
    expect(pillGroup).not.toBeNull();
    const pills = Array.from(pillGroup.querySelectorAll('a.nav-folder-pill'));
    expect(pills.map((p) => p.textContent?.trim())).toEqual([
      'All',
      'Unread',
      'Briefing',
    ]);

    // Child feed is indented
    const childFeed = sysFolder.querySelector(
      'a[href="/feeds/feed-sys-1"]',
    ) as HTMLAnchorElement;
    expect(childFeed).not.toBeNull();
    expect(childFeed.classList.contains('nav-item-indented')).toBe(true);
  });

  it('highlights one active sidebar item on desktop and one mobile tab on /?category=... and /inbox?category=...', async () => {
    const target = mountShell(
      'http://localhost/?category=Systems+%26+Engineering',
    );
    await tick();
    flushSync();

    const sidebar = target.querySelector('#app-sidebar') as HTMLElement;
    const activeDesktopItems = Array.from(
      sidebar.querySelectorAll('.nav-item-active'),
    );
    expect(activeDesktopItems).toHaveLength(1);
    expect(activeDesktopItems[0]?.textContent).toContain(
      'Systems & Engineering',
    );

    const mobileNav = target.querySelector('.mobile-core-nav') as HTMLElement;
    const activeMobileLinks = Array.from(
      mobileNav.querySelectorAll('a.mobile-core-nav-link-active'),
    );
    expect(activeMobileLinks).toHaveLength(1);
    expect(activeMobileLinks[0]?.textContent?.trim()).toBe('All');
    expect(activeMobileLinks[0]?.getAttribute('aria-current')).toBe('page');

    // Unmount and check /inbox?category=Systems+%26+Engineering
    await unmount(mounted!);
    mounted = null;

    const inboxTarget = mountShell(
      'http://localhost/inbox?category=Systems+%26+Engineering',
    );
    await tick();
    flushSync();

    const inboxSidebar = inboxTarget.querySelector(
      '#app-sidebar',
    ) as HTMLElement;
    const inboxActiveDesktop = Array.from(
      inboxSidebar.querySelectorAll('.nav-item-active'),
    );
    expect(inboxActiveDesktop).toHaveLength(1);
    expect(inboxActiveDesktop[0]?.textContent).toContain(
      'Systems & Engineering',
    );

    const inboxMobileNav = inboxTarget.querySelector(
      '.mobile-core-nav',
    ) as HTMLElement;
    const inboxActiveMobile = Array.from(
      inboxMobileNav.querySelectorAll('a.mobile-core-nav-link-active'),
    );
    expect(inboxActiveMobile).toHaveLength(1);
    expect(inboxActiveMobile[0]?.textContent).toContain('Unread');
    expect(inboxActiveMobile[0]?.getAttribute('aria-label')).toBe(
      'Unread, 6 unread',
    );
    expect(inboxActiveMobile[0]?.getAttribute('aria-current')).toBe('page');
  });

  it('renders Manage feeds link to /feeds on / and /inbox category streams', async () => {
    pageState.page.url = new URL(
      'http://localhost/?category=Systems+%26+Engineering',
    );
    const homeTarget = domEnv.document.createElement('div');
    domEnv.document.body.appendChild(homeTarget);
    mounted = mount(HomePage, {
      target: homeTarget,
      props: {
        data: {
          articles: [],
          totalPages: 1,
          initialHasMore: false,
          nextCursor: null,
          page: 1,
          sort: 'ranked',
          category: 'Systems & Engineering',
          userId: 'admin',
          sessionId: 'sess-live',
          feeds: sampleShellFeeds,
          totalFeeds: 3,
          pausedFeeds: 0,
          feedCategories: ['AI', 'Systems & Engineering'],
          pinnedSearches: [],
          globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
        } as never,
      },
    });
    flushSync();
    const homeManageLink = homeTarget.querySelector(
      'a[href="/feeds"]',
    ) as HTMLAnchorElement;
    expect(homeManageLink).not.toBeNull();
    expect(homeManageLink.textContent?.trim()).toBe('Manage feeds');
    await unmount(mounted);
    mounted = null;

    pageState.page.url = new URL(
      'http://localhost/inbox?category=Systems+%26+Engineering',
    );
    const inboxTarget = domEnv.document.createElement('div');
    domEnv.document.body.appendChild(inboxTarget);
    mounted = mount(InboxPage, {
      target: inboxTarget,
      props: {
        data: {
          articles: [],
          unreadCount: 3,
          totalPages: 1,
          initialHasMore: false,
          nextCursor: null,
          page: 1,
          sort: 'ranked',
          category: 'Systems & Engineering',
          userId: 'admin',
          sessionId: 'sess-live',
          feeds: sampleShellFeeds,
          totalFeeds: 3,
          pausedFeeds: 0,
          feedCategories: ['AI', 'Systems & Engineering'],
          pinnedSearches: [],
          globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
        } as never,
      },
    });
    flushSync();
    const inboxManageLink = inboxTarget.querySelector(
      'a[href="/feeds"]',
    ) as HTMLAnchorElement;
    expect(inboxManageLink).not.toBeNull();
    expect(inboxManageLink.textContent?.trim()).toBe('Manage feeds');
  });
});
