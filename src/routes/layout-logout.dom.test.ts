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
  installOfflineSync: vi.fn(
    (_scope?: string, _opts?: Record<string, unknown>) => () => undefined,
  ),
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

  it('skips refreshAll() on clean live outbox sync (invalidating app:reader-counts and dispatching offline-sync-reconciled) while preserving refreshAll() on synthetic fallback, conflicts, rollback, and dismiss', async () => {
    const { OFFLINE_SYNC_RECONCILED_EVENT } =
      await import('#lib/client/triage.ts');
    let capturedOnReplay:
      | ((result: {
          state: 'idle' | 'retrying' | 'blocked';
          synced: number;
          retried: number;
          blocked: number;
          conflicts: number;
          remaining: number;
          rollbackDetected?: boolean;
          needsSignIn?: boolean;
          nextAttemptAt: number | null;
          lastError: string | null;
        }) => void)
      | null = null;

    offlineMocks.installOfflineSync.mockImplementation(
      (_scope?: string, opts?: { onReplay?: typeof capturedOnReplay }) => {
        capturedOnReplay = opts?.onReplay ?? null;
        return () => undefined;
      },
    );

    const reconciledScopes: string[] = [];
    const onReconciled = (event: Event) => {
      reconciledScopes.push(
        (event as CustomEvent<{ scope: string }>).detail?.scope ?? '',
      );
    };
    window.addEventListener(OFFLINE_SYNC_RECONCILED_EVENT, onReconciled);

    try {
      pageState.page.url = new URL('http://localhost/inbox');
      pageState.page.data = {
        ...layoutData,
        snapshotAt: 1_700_000_123_000,
        sessionId: 'sess-live',
      };

      const children = createRawSnippet(() => ({
        render: () => '<section id="inbox-view">Inbox</section>',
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

      expect(capturedOnReplay).toBeTypeOf('function');
      navMocks.refreshAll.mockClear();
      navMocks.invalidate.mockClear();

      // 1. Clean outbox replay on a live snapshot skips refreshAll(), invalidates app:reader-counts, and dispatches reconciliation event
      capturedOnReplay!({
        state: 'idle',
        synced: 3,
        retried: 0,
        blocked: 0,
        conflicts: 0,
        remaining: 0,
        rollbackDetected: false,
        nextAttemptAt: null,
        lastError: null,
      });
      flushSync();
      await tick();

      expect(navMocks.refreshAll).not.toHaveBeenCalled();
      expect(navMocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
      expect(reconciledScopes).toEqual(['admin']);

      // 2. retryOfflineActions on a live blocked item that drains cleanly ALSO skips refreshAll() and reconciles in place
      offlineMocks.getOfflineSyncStatus.mockResolvedValueOnce({
        pendingCount: 1,
        state: 'blocked',
        needsSignIn: false,
        lastSyncedAt: null,
        nextAttemptAt: null,
        lastError: 'Temporary failure',
      });
      capturedOnReplay!({
        state: 'blocked',
        synced: 0,
        retried: 0,
        blocked: 1,
        conflicts: 0,
        remaining: 1,
        nextAttemptAt: null,
        lastError: 'Temporary failure',
      });
      flushSync();
      await tick();

      const retryBtn = await vi.waitFor(() => {
        const btn = Array.from(
          domEnv.container.querySelectorAll<HTMLButtonElement>('button'),
        ).find((el) => el.textContent?.trim() === 'Retry');
        expect(btn).toBeDefined();
        return btn!;
      });

      navMocks.refreshAll.mockClear();
      navMocks.invalidate.mockClear();
      offlineMocks.retryBlockedOfflineMutations.mockResolvedValueOnce({
        state: 'idle',
        synced: 1,
        retried: 1,
        blocked: 0,
        conflicts: 0,
        remaining: 0,
        nextAttemptAt: null,
        lastError: null,
      });
      retryBtn.click();
      await vi.waitFor(() =>
        expect(navMocks.invalidate).toHaveBeenCalledWith('app:reader-counts'),
      );
      expect(navMocks.refreshAll).not.toHaveBeenCalled();
      expect(reconciledScopes).toEqual(['admin', 'admin']);

      // 3. Synthetic offline fallback (snapshotAt === 0 or sessionId === 'offline') STILL calls refreshAll()
      pageState.page.data = {
        ...layoutData,
        snapshotAt: 0,
        offlineFallback: true,
        sessionId: 'offline',
      };
      navMocks.refreshAll.mockClear();
      capturedOnReplay!({
        state: 'idle',
        synced: 2,
        retried: 0,
        blocked: 0,
        conflicts: 0,
        remaining: 0,
        nextAttemptAt: null,
        lastError: null,
      });
      flushSync();
      await tick();
      expect(navMocks.refreshAll).toHaveBeenCalledTimes(1);

      // 4. Conflicts or rollbackDetected on live snapshot STILL call refreshAll()
      pageState.page.data = {
        ...layoutData,
        snapshotAt: 1_700_000_123_000,
        sessionId: 'sess-live',
      };
      navMocks.refreshAll.mockClear();
      capturedOnReplay!({
        state: 'blocked',
        synced: 0,
        retried: 0,
        blocked: 0,
        conflicts: 1,
        remaining: 1,
        nextAttemptAt: null,
        lastError: 'Conflict',
      });
      flushSync();
      await tick();
      expect(navMocks.refreshAll).toHaveBeenCalledTimes(1);

      navMocks.refreshAll.mockClear();
      capturedOnReplay!({
        state: 'idle',
        synced: 1,
        retried: 0,
        blocked: 0,
        conflicts: 0,
        remaining: 0,
        rollbackDetected: true,
        nextAttemptAt: null,
        lastError: null,
      });
      flushSync();
      await tick();
      expect(navMocks.refreshAll).toHaveBeenCalledTimes(1);

      // 5. dismissOfflineActions STILL calls refreshAll()
      offlineMocks.getOfflineSyncStatus.mockResolvedValue({
        pendingCount: 1,
        state: 'blocked',
        needsSignIn: false,
        lastSyncedAt: null,
        nextAttemptAt: null,
        lastError: 'Conflict',
      });
      capturedOnReplay!({
        state: 'blocked',
        synced: 0,
        retried: 0,
        blocked: 1,
        conflicts: 0,
        remaining: 1,
        nextAttemptAt: null,
        lastError: 'Conflict',
      });
      flushSync();
      await tick();

      await vi.waitFor(() => {
        const btns = Array.from(
          domEnv.container.querySelectorAll<HTMLButtonElement>('button'),
        ).filter((el) => el.textContent?.trim() === 'Dismiss');
        expect(btns.length).toBeGreaterThanOrEqual(2);
      });
      const retryButtons = Array.from(
        domEnv.container.querySelectorAll<HTMLButtonElement>('button'),
      ).filter((el) => el.textContent?.trim() === 'Retry');
      expect(retryButtons.length).toBeGreaterThanOrEqual(2);

      // While offline, both desktop and mobile Dismiss buttons are disabled to match Retry
      Object.defineProperty(navigator, 'onLine', {
        value: false,
        configurable: true,
      });
      window.dispatchEvent(new Event('offline'));
      await vi.waitFor(() => {
        const currentDismiss = Array.from(
          domEnv.container.querySelectorAll<HTMLButtonElement>('button'),
        ).filter((el) => el.textContent?.trim() === 'Dismiss');
        const currentRetry = Array.from(
          domEnv.container.querySelectorAll<HTMLButtonElement>('button'),
        ).filter((el) => el.textContent?.trim() === 'Retry');
        expect(currentDismiss.length).toBeGreaterThanOrEqual(2);
        expect(currentRetry.length).toBeGreaterThanOrEqual(2);
        for (const btn of [...currentDismiss, ...currentRetry]) {
          expect(btn.disabled).toBe(true);
        }
      });

      // Reconnecting re-enables both desktop and mobile Dismiss and Retry buttons
      Object.defineProperty(navigator, 'onLine', {
        value: true,
        configurable: true,
      });
      window.dispatchEvent(new Event('online'));
      const reenabledDismissButtons = await vi.waitFor(() => {
        const currentDismiss = Array.from(
          domEnv.container.querySelectorAll<HTMLButtonElement>('button'),
        ).filter((el) => el.textContent?.trim() === 'Dismiss');
        const currentRetry = Array.from(
          domEnv.container.querySelectorAll<HTMLButtonElement>('button'),
        ).filter((el) => el.textContent?.trim() === 'Retry');
        expect(currentDismiss.length).toBeGreaterThanOrEqual(2);
        expect(currentRetry.length).toBeGreaterThanOrEqual(2);
        for (const btn of [...currentDismiss, ...currentRetry]) {
          expect(btn.disabled).toBe(false);
        }
        return currentDismiss;
      });

      const dismissBtn = reenabledDismissButtons[0]!;
      offlineMocks.getOfflineSyncStatus.mockResolvedValue({
        pendingCount: 0,
        state: 'idle',
        needsSignIn: false,
        lastSyncedAt: null,
        nextAttemptAt: null,
        lastError: null,
      });
      navMocks.refreshAll.mockClear();
      offlineMocks.dismissBlockedOfflineMutations.mockResolvedValueOnce({
        dismissed: 1,
        remaining: 0,
        refreshed: true,
      });
      dismissBtn.click();
      await vi.waitFor(() =>
        expect(navMocks.refreshAll).toHaveBeenCalledTimes(1),
      );
    } finally {
      window.removeEventListener(OFFLINE_SYNC_RECONCILED_EVENT, onReconciled);
    }
  });

  it('opens QuickJumpModal from toolbar and #app-sidebar Jump buttons, lists active and paused feeds while keeping sidebar unread groups active-only, restores focus on close, and navigates on selection', async () => {
    const richLayoutData = {
      ...layoutData,
      totalFeeds: 2,
      pausedFeeds: 1,
      feedCategories: ['Engineering'],
      feeds: [
        {
          id: 'feed-active',
          url: 'https://active.example/rss.xml',
          title: 'Active Systems',
          icon_url: null,
          category: '',
          enabled: 1,
          poll_suspended_reason: null,
          last_http_status: 200,
          redirected_from_url: null,
          error_count: 0,
          last_fetch_status: 'success',
          last_fetch_at: 1_760_000_000_000,
          last_error: null,
          unread_count: 3,
          saved_count: 0,
          visible_count: 3,
        },
        {
          id: 'feed-paused',
          url: 'https://paused.example/rss.xml',
          title: 'Paused Archive',
          icon_url: null,
          category: '',
          enabled: 0,
          poll_suspended_reason: null,
          last_http_status: 200,
          redirected_from_url: null,
          error_count: 0,
          last_fetch_status: 'success',
          last_fetch_at: 1_760_000_000_000,
          last_error: null,
          unread_count: 7,
          saved_count: 1,
          visible_count: 8,
        },
      ],
    };
    pageState.page.url = new URL('http://localhost/saved');
    pageState.page.data = { ...richLayoutData };

    const StreamHeader = (await import('#lib/components/StreamHeader.svelte'))
      .default;
    let headerMounted: Record<string, unknown> | null = null;

    const children = createRawSnippet(() => ({
      render: () => '<div id="child-stream-slot"></div>',
      setup: (target) => {
        headerMounted = mount(StreamHeader, {
          target,
          props: {
            title: 'Saved',
            subtitle: '2 saved articles',
          },
        });
        return () => {
          if (headerMounted) {
            void unmount(headerMounted);
            headerMounted = null;
          }
        };
      },
    }));

    mounted = mount(Layout, {
      target: domEnv.container,
      props: {
        data: richLayoutData,
        children,
      },
    });
    flushSync();
    await tick();

    // 1. Five-tab .mobile-core-nav bar remains unchanged with 5 primary nav items
    const mobileNavItems = domEnv.container.querySelectorAll(
      '.mobile-core-nav a, .mobile-core-nav button',
    );
    expect(mobileNavItems).toHaveLength(5);

    // 2. Sidebar unread badge counts only active feeds (3, NOT 3 + 7 = 10)
    const sidebarText =
      domEnv.container.querySelector('#app-sidebar')?.textContent ?? '';
    expect(sidebarText).toContain('Active Systems');
    expect(sidebarText).not.toContain('Paused Archive');

    // 3. Tapping toolbar Jump button opens QuickJumpModal, focuses #quick-jump-input, and Escape restores focus to toolbar Jump button
    const streamJumpBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#child-stream-slot [data-quick-jump-trigger]',
    );
    expect(streamJumpBtn).not.toBeNull();
    streamJumpBtn!.focus();
    streamJumpBtn!.click();
    flushSync();
    await tick();
    domEnv.flushRaf();

    const quickJumpInput =
      domEnv.container.querySelector<HTMLInputElement>('#quick-jump-input');
    expect(quickJumpInput).not.toBeNull();
    expect(document.activeElement).toBe(quickJumpInput);

    // QuickJumpModal includes BOTH Active Systems and Paused Archive (with Paused badge)
    const modalDialog = domEnv.container.querySelector(
      '[aria-labelledby="quick-jump-title"]',
    );
    expect(modalDialog?.textContent).toContain('Active Systems');
    expect(modalDialog?.textContent).toContain('Paused Archive');
    expect(modalDialog?.textContent).toContain('Paused');

    // Close without navigating via Escape -> restores focus to streamJumpBtn
    domEnv.document.dispatchEvent(
      new domEnv.window.KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
      }),
    );
    flushSync();
    await tick();
    expect(
      domEnv.container.querySelector('[aria-labelledby="quick-jump-title"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(streamJumpBtn);

    // 4. Open mobile #app-sidebar via More button, tap sidebar Jump button, and select Paused Archive -> navigates and closes modal
    const moreBtn = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>(
        '.mobile-core-nav button',
      ),
    ).find((btn) => btn.textContent?.includes('More'));
    expect(moreBtn).toBeDefined();
    moreBtn!.click();
    flushSync();
    await tick();

    const sidebarJumpBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#app-sidebar [data-quick-jump-trigger]',
    );
    expect(sidebarJumpBtn).not.toBeNull();
    sidebarJumpBtn!.focus();
    sidebarJumpBtn!.click();
    flushSync();
    await tick();
    domEnv.flushRaf();

    const pausedOption = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>(
        '#quick-jump-listbox [role="option"]',
      ),
    ).find((opt) => opt.textContent?.includes('Paused Archive'));
    expect(pausedOption).toBeDefined();
    pausedOption!.click();
    flushSync();
    await tick();

    expect(navMocks.goto).toHaveBeenCalledWith('/feeds/feed-paused');
    expect(
      domEnv.container.querySelector('[aria-labelledby="quick-jump-title"]'),
    ).toBeNull();
  });

  it('routes checkSessionAuthLightweight recovery through scoped feed-me-maybe:replay-outbox instead of retryBlockedOfflineMutations and reconciles via onReplay', async () => {
    const { OFFLINE_SYNC_RECONCILED_EVENT } =
      await import('#lib/client/triage.ts');
    const originalEventSource = (globalThis as Record<string, unknown>)
      .EventSource;
    const originalFetch = globalThis.fetch;

    class MockEventSource {
      static instances: MockEventSource[] = [];
      readonly url: string;
      onopen: ((event: Event) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      constructor(url: string) {
        this.url = url;
        MockEventSource.instances.push(this);
      }
      addEventListener(): void {}
      close(): void {}
    }

    let capturedOnReplay:
      | ((result: {
          state: 'idle' | 'retrying' | 'blocked';
          synced: number;
          retried: number;
          blocked: number;
          conflicts: number;
          remaining: number;
          rollbackDetected?: boolean;
          needsSignIn?: boolean;
          nextAttemptAt: number | null;
          lastError: string | null;
        }) => void)
      | null = null;

    offlineMocks.installOfflineSync.mockImplementation(
      (_scope?: string, opts?: { onReplay?: typeof capturedOnReplay }) => {
        capturedOnReplay = opts?.onReplay ?? null;
        return () => undefined;
      },
    );

    const replayWakeEvents: Array<{ resumeAuth?: boolean; scope?: string }> =
      [];
    const reconciledScopes: string[] = [];
    const onReplayWake = (event: Event) => {
      const detail = (
        event as CustomEvent<{ resumeAuth?: boolean; scope?: string } | null>
      ).detail;
      replayWakeEvents.push(detail ?? {});
      if (detail?.resumeAuth && detail.scope === 'admin') {
        capturedOnReplay?.({
          state: 'idle',
          synced: 2,
          retried: 0,
          blocked: 0,
          conflicts: 0,
          remaining: 0,
          rollbackDetected: false,
          nextAttemptAt: null,
          lastError: null,
        });
      }
    };
    const onReconciled = (event: Event) => {
      reconciledScopes.push(
        (event as CustomEvent<{ scope: string }>).detail?.scope ?? '',
      );
    };

    let probeStatus = 401;
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/events') {
        return new Response(null, { status: probeStatus });
      }
      return Response.json({ ok: true });
    });

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    (globalThis as Record<string, unknown>).EventSource = MockEventSource;
    (window as unknown as Record<string, unknown>).EventSource =
      MockEventSource;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    window.addEventListener('feed-me-maybe:replay-outbox', onReplayWake);
    window.addEventListener(OFFLINE_SYNC_RECONCILED_EVENT, onReconciled);

    const realDateNow = Date.now;
    let fakeNow = realDateNow();
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    try {
      pageState.page.url = new URL('http://localhost/inbox');
      pageState.page.data = {
        ...layoutData,
        snapshotAt: 1_700_000_123_000,
        sessionId: 'sess-live',
      };

      const children = createRawSnippet(() => ({
        render: () => '<section id="inbox-view">Inbox</section>',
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

      await vi.waitFor(() => {
        expect(MockEventSource.instances.length).toBeGreaterThan(0);
        expect(capturedOnReplay).toBeTypeOf('function');
      });

      // 1. SSE error triggers HEAD /api/events -> 401 marks session auth-blocked.
      const es = MockEventSource.instances[0]!;
      es.onerror?.(new Event('error'));
      await vi.waitFor(() =>
        expect(fetchSpy).toHaveBeenCalledWith(
          '/api/events',
          expect.objectContaining({ method: 'HEAD' }),
        ),
      );
      await tick();

      navMocks.invalidate.mockClear();
      navMocks.refreshAll.mockClear();
      offlineMocks.retryBlockedOfflineMutations.mockClear();

      // 2. Session recovers and focus triggers HEAD /api/events -> 204.
      fakeNow += 1_000;
      probeStatus = 204;
      window.dispatchEvent(new Event('focus'));

      await vi.waitFor(() => expect(replayWakeEvents).toHaveLength(1));
      flushSync();
      await tick();

      expect(offlineMocks.retryBlockedOfflineMutations).not.toHaveBeenCalled();
      expect(replayWakeEvents).toEqual([{ resumeAuth: true, scope: 'admin' }]);
      expect(navMocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
      expect(navMocks.refreshAll).not.toHaveBeenCalled();
      expect(reconciledScopes).toEqual(['admin']);
      expect(
        getToasts().some(
          (toast) =>
            toast.type === 'success' &&
            toast.message === '2 offline actions synced',
        ),
      ).toBe(true);
    } finally {
      vi.restoreAllMocks();
      window.removeEventListener('feed-me-maybe:replay-outbox', onReplayWake);
      window.removeEventListener(OFFLINE_SYNC_RECONCILED_EVENT, onReconciled);
      (globalThis as Record<string, unknown>).EventSource = originalEventSource;
      (window as unknown as Record<string, unknown>).EventSource =
        originalEventSource;
      globalThis.fetch = originalFetch;
    }
  });
});
