import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';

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
    url: new URL('http://localhost/saved'),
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
  syncFeeds: vi.fn(async () => undefined),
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

const layoutData = {
  userId: 'admin',
  sessionId: 'sess-live',
  feeds: [],
  totalFeeds: 0,
  pausedFeeds: 0,
  feedCategories: [],
  pinnedSearches: [],
  globalSettings: {
    articleOpenMode: 'app' as const,
    hideOnOpen: false,
  },
};

describe('+layout.svelte logout resilience in DOM', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    domEnv = setupDomTestEnv();
    pageState.page.url = new URL('http://localhost/saved');
    pageState.page.data = { ...layoutData };
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    domEnv.cleanup();
  });

  it('warns when IndexedDB outbox read fails on Log out and keeps authenticated shell intact if cancelled', async () => {
    const confirmSpy = vi.fn<(message?: string) => boolean>(() => false);
    Object.defineProperty(window, 'confirm', {
      configurable: true,
      writable: true,
      value: confirmSpy,
    });
    offlineMocks.getOfflineMutations.mockRejectedValueOnce(
      new Error('IDB outbox read error'),
    );

    const children = createRawSnippet(() => ({
      render: () =>
        '<section id="protected-saved-view">Private Saved Articles</section>',
    }));

    mounted = mount(Layout, {
      target: domEnv.container,
      props: {
        data: { ...layoutData },
        children,
      },
    });
    flushSync();
    await tick();

    expect(domEnv.container.querySelector('#app-sidebar')).not.toBeNull();
    expect(
      domEnv.container.querySelector('#protected-saved-view'),
    ).not.toBeNull();

    const logoutBtn = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>(
        '#app-sidebar button',
      ),
    ).find((btn) => btn.textContent?.includes('Log out'));
    expect(logoutBtn).toBeDefined();

    logoutBtn!.click();
    await vi.waitFor(() => expect(confirmSpy).toHaveBeenCalledOnce());
    expect(confirmSpy.mock.calls[0]?.[0]).toContain(
      'Unsynced offline actions may be lost',
    );
    expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(domEnv.container.querySelector('#app-sidebar')).not.toBeNull();
    expect(domEnv.container.querySelector('.mobile-core-nav')).not.toBeNull();
    expect(
      domEnv.container.querySelector('#protected-saved-view'),
    ).not.toBeNull();
  });

  it('unmounts authenticated shell and protected children immediately and renders safe /login exit when cleanup fails after 200 /api/logout', async () => {
    const assignSpy = vi.fn(() => {
      throw new Error('location.assign blocked in sandbox');
    });
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...window.location,
        assign: assignSpy,
      },
    });

    offlineMocks.getOfflineMutations.mockResolvedValueOnce([]);
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ success: true }, { status: 200 }),
    );
    offlineMocks.clearOfflinePrivateData.mockRejectedValueOnce(
      new Error('IDB clear failed after server logout'),
    );

    const children = createRawSnippet(() => ({
      render: () =>
        '<section id="protected-saved-view">Private Saved Articles</section>',
    }));

    mounted = mount(Layout, {
      target: domEnv.container,
      props: {
        data: { ...layoutData },
        children,
      },
    });
    flushSync();
    await tick();

    const logoutBtn = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>(
        '#app-sidebar button',
      ),
    ).find((btn) => btn.textContent?.includes('Log out'));
    expect(logoutBtn).toBeDefined();

    logoutBtn!.click();
    await vi.waitFor(() =>
      expect(navMocks.goto).toHaveBeenCalledWith('/login', { replace: true }),
    );
    flushSync();
    await tick();

    expect(domEnv.container.querySelector('#app-sidebar')).toBeNull();
    expect(domEnv.container.querySelector('.mobile-core-nav')).toBeNull();
    expect(domEnv.container.querySelector('#protected-saved-view')).toBeNull();
    const loginFallbackLink =
      domEnv.container.querySelector<HTMLAnchorElement>('a[href="/login"]');
    expect(loginFallbackLink).not.toBeNull();
    expect(loginFallbackLink?.textContent).toContain('Continue to sign in');
    expect(offlineMocks.clearReaderWebStorage).toHaveBeenCalledOnce();
    expect(offlineMocks.clearPrivateCacheStorage).toHaveBeenCalledOnce();
    expect(
      getToasts().some(
        (toast) =>
          toast.type === 'warning' && toast.message.includes('Signed out'),
      ),
    ).toBe(true);
  });

  it('renders Sign in returnTo links on 401 outbox blocks, unmounts shell on /login, and activates bob in $effect.pre on user switch', async () => {
    const callOrder: string[] = [];
    offlineMocks.activateOfflineUser.mockImplementation(
      async (scope: string) => {
        callOrder.push(`activate:${scope}`);
        return scope;
      },
    );
    offlineMocks.getOfflineSyncStatus.mockResolvedValueOnce({
      pendingCount: 1,
      state: 'blocked',
      needsSignIn: true,
      lastSyncedAt: null,
      nextAttemptAt: null,
      lastError: 'Unauthorized',
    });

    const reactiveLayout = new SvelteMap<string, typeof layoutData>([
      [
        'data',
        {
          ...layoutData,
          sessionId: 'sess-alice',
          userId: 'alice',
        },
      ],
    ]);
    const reactiveUrl = new SvelteMap<string, URL>([
      ['url', new URL('http://localhost/saved?sort=newest')],
    ]);
    Object.defineProperty(pageState.page, 'url', {
      configurable: true,
      get: () => reactiveUrl.get('url')!,
      set: (next: URL) => {
        reactiveUrl.set('url', next);
      },
    });

    const children = createRawSnippet(() => ({
      render: () => {
        callOrder.push(`render:${reactiveLayout.get('data')?.userId}`);
        return '<section id="reader-view">Reader View</section>';
      },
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

    // 1. $effect.pre ran activateOfflineUser('alice') before child view render completed
    expect(callOrder[0]).toBe('activate:alice');
    expect(domEnv.container.querySelector('#app-sidebar')).not.toBeNull();
    await vi.waitFor(() => {
      const signInLinks = Array.from(
        domEnv.container.querySelectorAll<HTMLAnchorElement>(
          'a[href="/login?returnTo=%2Fsaved%3Fsort%3Dnewest"]',
        ),
      );
      expect(signInLinks.length).toBeGreaterThan(0);
    });

    // 2. Navigating to /login?returnTo=... unmounts the authenticated shell
    reactiveUrl.set(
      'url',
      new URL('http://localhost/login?returnTo=%2Fsaved%3Fsort%3Dnewest'),
    );
    reactiveLayout.set('data', {
      ...layoutData,
      sessionId: null as unknown as string,
      userId: 'admin',
    });
    flushSync();
    await tick();
    expect(domEnv.container.querySelector('#app-sidebar')).toBeNull();
    expect(domEnv.container.querySelector('.mobile-core-nav')).toBeNull();
    expect(domEnv.container.querySelector('#reader-view')).not.toBeNull();

    // 3. Signing in as bob back at /saved?sort=newest activates bob in $effect.pre and clears stale sign-in state
    callOrder.length = 0;
    offlineMocks.getOfflineSyncStatus.mockResolvedValue({
      pendingCount: 0,
      state: 'idle',
      needsSignIn: false,
      lastSyncedAt: null,
      nextAttemptAt: null,
      lastError: null,
    });
    reactiveUrl.set('url', new URL('http://localhost/saved?sort=newest'));
    reactiveLayout.set('data', {
      ...layoutData,
      sessionId: 'sess-bob',
      userId: 'bob',
    });
    flushSync();
    await tick();

    expect(callOrder[0]).toBe('activate:bob');
    expect(domEnv.container.querySelector('#app-sidebar')).not.toBeNull();
    expect(
      offlineMocks.activateOfflineUser.mock.calls.filter(
        ([scope]) => scope === 'bob',
      ),
    ).toHaveLength(1);
    expect(offlineMocks.installOfflineSync).toHaveBeenCalledWith(
      'bob',
      expect.any(Object),
    );
    expect(
      domEnv.container.querySelector(
        'a[href="/login?returnTo=%2Fsaved%3Fsort%3Dnewest"]',
      ),
    ).toBeNull();
  });
});
