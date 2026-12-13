import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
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

import Layout from './+layout.svelte';

type TestFeed = {
  id: string;
  url: string;
  title: string;
  icon_url: string | null;
  category: string | null;
  enabled: number | boolean;
  poll_suspended_reason: string | null;
  last_http_status: number | null;
  redirected_from_url: string | null;
  error_count: number;
  last_fetch_status: string | null;
  last_fetch_at: number | null;
  last_error: string | null;
  unread_count: number;
  saved_count?: number;
  visible_count?: number;
};

function makeFeed(
  overrides: Partial<TestFeed> & { id: string; title: string },
): TestFeed {
  return {
    url: `https://example.com/${overrides.id}.xml`,
    icon_url: null,
    category: 'Engineering',
    enabled: 1,
    poll_suspended_reason: null,
    last_http_status: null,
    redirected_from_url: null,
    error_count: 0,
    last_fetch_status: null,
    last_fetch_at: null,
    last_error: null,
    unread_count: 0,
    saved_count: 0,
    visible_count: 0,
    ...overrides,
  };
}

describe('primary navigation unread and saved count badges', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    resetSidebarSessionStateForTests();
    domEnv = setupDomTestEnv();
    pageState.page.url = new URL('http://localhost/inbox');
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    resetSidebarSessionStateForTests();
    domEnv.cleanup();
  });

  function mountLayout(feeds: TestFeed[]) {
    const pausedFeeds = feeds.filter(
      (feed) => feed.enabled === 0 || feed.enabled === false,
    ).length;
    const layoutData = {
      sessionId: 'sess-live',
      userId: 'admin',
      setupComplete: true,
      proxyAvailable: false,
      feeds,
      pinnedSearches: [],
      savedSearches: [],
      totalFeeds: feeds.length,
      pausedFeeds,
      feedCategories: ['Engineering'],
      globalSettings: {
        articleOpenMode: 'app' as const,
        hideOnOpen: false,
        defaultArticleSort: 'ranked' as const,
        defaultFeedFilter: 'all' as const,
      },
    };
    pageState.page.data = layoutData;
    const children = createRawSnippet(() => ({
      render: () => '<div>Page content</div>',
    }));
    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted = mount(Layout, {
      target,
      props: {
        data: layoutData as never,
        children,
      },
    });
    flushSync();
    return target;
  }

  it('omits desktop, mobile, and sidebar count badges even when unread and saved counts are non-zero', () => {
    const target = mountLayout([
      makeFeed({
        id: 'feed-active-1',
        title: 'Kernel Notes',
        enabled: 1,
        unread_count: 11,
        saved_count: 2,
      }),
      makeFeed({
        id: 'feed-active-2',
        title: 'Web Platform Weekly',
        enabled: 1,
        unread_count: 13,
        saved_count: 1,
      }),
      makeFeed({
        id: 'feed-paused',
        title: 'Paused Archive',
        enabled: 0,
        unread_count: 40,
        saved_count: 3,
      }),
    ]);

    const desktopNav = target.querySelector(
      'nav[aria-label="Primary navigation"]',
    );
    const mobileNav = target.querySelector(
      'nav[aria-label="Mobile primary navigation"]',
    );
    expect(desktopNav).not.toBeNull();
    expect(mobileNav).not.toBeNull();

    const desktopUnreadLink = desktopNav!.querySelector('a[href="/inbox"]');
    const desktopSavedLink = desktopNav!.querySelector('a[href="/saved"]');
    const desktopAllLink = desktopNav!.querySelector('a[href="/"]');

    expect(desktopUnreadLink?.getAttribute('aria-label')).toBeNull();
    expect(desktopSavedLink?.getAttribute('aria-label')).toBeNull();
    expect(desktopAllLink?.getAttribute('aria-label')).toBeNull();

    expect(desktopNav!.querySelector('[data-nav-badge="/inbox"]')).toBeNull();
    expect(desktopNav!.querySelector('[data-nav-badge="/saved"]')).toBeNull();

    const mobileUnreadLink = mobileNav!.querySelector('a[href="/inbox"]');
    const mobileSavedLink = mobileNav!.querySelector('a[href="/saved"]');

    expect(mobileUnreadLink?.getAttribute('aria-label')).toBeNull();
    expect(mobileSavedLink?.getAttribute('aria-label')).toBeNull();

    expect(
      mobileNav!.querySelector('[data-mobile-nav-badge="/inbox"]'),
    ).toBeNull();
    expect(
      mobileNav!.querySelector('[data-mobile-nav-badge="/saved"]'),
    ).toBeNull();

    expect(desktopNav!.textContent).not.toMatch(/\b(11|13|24|40)\b/);
  });
});
