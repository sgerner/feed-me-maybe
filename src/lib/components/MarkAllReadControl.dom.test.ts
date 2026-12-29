import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import {
  SHORTCUT_SHELL_CONTEXT_KEY,
  type ShortcutKeyEvent,
  type ShortcutShellContext,
  type ShortcutViewRegistration,
} from '#lib/utils/keyboard-shortcuts.ts';

const navMocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const offlineMocks = vi.hoisted(() => ({
  applyMutationsToCachedArticles: vi.fn(async () => undefined),
  applyMutationToCachedArticle: vi.fn(async () => undefined),
  cacheArticles: vi.fn(async () => undefined),
  clearSupersededOfflineMutations: vi.fn(async () => undefined),
  enqueueOfflineMutation: vi.fn(async () => ({})),
  enqueueOfflineMutations: vi.fn(async () => []),
  getCachedArticleById: vi.fn(async () => null),
  getCachedArticles: vi.fn(async () => []),
  getCachedHistoryArticles: vi.fn(async () => []),
  getCachedOfflineGlobalSettings: vi.fn(() => undefined),
  hasSyntheticOfflineFallback: vi.fn(() => false),
  matchesOfflineVisibility: vi.fn(() => true),
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT: 'feed-me-maybe:private-data-cleared',
  reconcileArticlesWithOfflineState: vi.fn(
    async (_scope: string, items: unknown[]) => items,
  ),
  refreshCachedSnapshot: vi.fn(async () => true),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/inbox?category=Tech'),
    data: {
      sessionId: 'sess-1',
      userId: 'admin',
      feeds: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      globalSettings: {
        articleOpenMode: 'tab',
        hideOnOpen: false,
      },
    } as Record<string, unknown>,
  },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', () => csrfMocks);
vi.mock('#lib/offline/index.ts', () => offlineMocks);

import FeedToolbar from '#lib/components/FeedToolbar.svelte';
import ArticleList from '#lib/components/ArticleList.svelte';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function clearAllToasts(): void {
  for (const toast of [...getToasts()]) {
    removeToast(toast.id);
  }
}

describe('FeedToolbar scoped mark-all-read control and Shift+A', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let originalNavigator: Navigator | undefined;

  beforeEach(() => {
    env = setupDomTestEnv();
    clearAllToasts();
    vi.clearAllMocks();
    originalNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: true },
    });
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    clearAllToasts();
    if (originalNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: originalNavigator,
      });
    }
    env.cleanup();
  });

  const emptyChildren = createRawSnippet(() => ({
    render: () => '<span>Toolbar Title</span>',
  }));

  it('renders split-action options, executes category age-filtered mark-read without confirmation when <= 100, and supports Undo', async () => {
    const onApplied = vi.fn();
    const onUndo = vi.fn();
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> =
      [];

    csrfMocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        fetchCalls.push({ url, body });
        if (url === '/api/articles/mark-read' && body.dryRun) {
          return jsonResponse({
            dryRun: true,
            matchingCount: 12,
            markedCount: 0,
            operationId: null,
            affectedArticleIds: [],
          });
        }
        if (url === '/api/articles/mark-read') {
          return jsonResponse({
            dryRun: false,
            matchingCount: 12,
            markedCount: 12,
            operationId: 'op-cat-7d',
            idempotencyKey: body.idempotencyKey,
            idempotent: false,
            affectedArticleIds: ['art-1', 'art-2'],
            loadedAffectedArticleIds: ['art-1'],
            serverRevision: 42,
            previousServerRevision: 41,
            serverStateAt: 2000,
          });
        }
        if (url === '/api/article-state/undo') {
          return jsonResponse({
            operationId: 'op-cat-7d',
            restoredArticleIds: ['art-1', 'art-2'],
            conflicts: [],
            serverRevision: 43,
          });
        }
        return jsonResponse({ error: 'unexpected' }, 500);
      },
    );

    mounted = mount(FeedToolbar, {
      target: env.container,
      props: {
        children: emptyChildren,
        markAllRead: {
          category: 'Tech',
          scopeLabel: '“Tech”',
          snapshotAt: 1_750_000_000_000,
          getLoadedArticleIds: () => ['art-1', 'art-3'],
          onApplied,
          onUndo,
        },
      },
    });
    flushSync();

    const options = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>(
        '[data-mark-read-option]',
      ),
    ).map((btn) => btn.textContent?.trim());
    expect(options).toEqual([
      'Mark all read',
      'Older than 1 day',
      'Older than 7 days',
      'Older than 30 days',
    ]);

    const older7Btn = env.container.querySelector<HTMLButtonElement>(
      '[data-mark-read-option="7"]',
    );
    expect(older7Btn).toBeTruthy();
    older7Btn!.click();
    await tick();
    await vi.waitFor(() => {
      expect(onApplied).toHaveBeenCalledTimes(1);
    });

    // No confirmation dialog shown for <= 100 in a category
    expect(env.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0]).toEqual({
      url: '/api/articles/mark-read',
      body: {
        category: 'Tech',
        olderThanDays: 7,
        snapshotAt: 1_750_000_000_000,
        dryRun: true,
      },
    });
    expect(fetchCalls[1]?.body).toMatchObject({
      category: 'Tech',
      olderThanDays: 7,
      snapshotAt: 1_750_000_000_000,
      loadedArticleIds: ['art-1', 'art-3'],
    });
    expect(navMocks.invalidate).toHaveBeenCalled();

    const undoToast = getToasts().find((t) => t.action?.label === 'Undo');
    expect(undoToast?.message).toBe(
      'Marked 12 articles as read (older than 7 days)',
    );
    await undoToast!.action!.run();

    expect(fetchCalls[2]).toEqual({
      url: '/api/article-state/undo',
      body: { operationId: 'op-cat-7d' },
    });
    expect(onUndo).toHaveBeenCalledWith(['art-1', 'art-2']);
  });

  it('shows inline FeedConfirmDialog when matchingCount > 100 on a feed and executes after confirmation', async () => {
    const onApplied = vi.fn();
    let realCallCount = 0;

    csrfMocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        if (url === '/api/articles/mark-read' && body.dryRun) {
          return jsonResponse({
            dryRun: true,
            matchingCount: 180,
            markedCount: 0,
            operationId: null,
            affectedArticleIds: [],
          });
        }
        if (url === '/api/articles/mark-read') {
          realCallCount += 1;
          return jsonResponse({
            dryRun: false,
            matchingCount: 180,
            markedCount: 180,
            operationId: 'op-feed-180',
            affectedArticleIds: ['a-1'],
            loadedAffectedArticleIds: ['a-1'],
            serverRevision: 10,
          });
        }
        return jsonResponse({}, 200);
      },
    );

    mounted = mount(FeedToolbar, {
      target: env.container,
      props: {
        children: emptyChildren,
        markAllRead: {
          feedId: 'feed-1',
          scopeLabel: '“High Volume Feed”',
          getLoadedArticleIds: () => ['a-1'],
          onApplied,
        },
      },
    });
    flushSync();

    const primaryBtn = env.container.querySelector<HTMLButtonElement>(
      '[data-mark-all-read-trigger]',
    );
    primaryBtn!.click();
    await vi.waitFor(() => {
      expect(env.container.querySelector('[role="alertdialog"]')).toBeTruthy();
    });

    expect(realCallCount).toBe(0);
    const dialog = env.container.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain('180 unread articles');
    expect(dialog.textContent).toContain('Saved bookmarks will stay saved');

    const confirmBtn = Array.from(dialog.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Mark as read',
    );
    expect(confirmBtn).toBeTruthy();
    confirmBtn!.focus();
    confirmBtn!.click();

    await vi.waitFor(() => {
      expect(onApplied).toHaveBeenCalledTimes(1);
    });
    expect(realCallCount).toBe(1);
    expect(env.container.querySelector('[role="alertdialog"]')).toBeNull();
    await vi.waitFor(() => {
      expect(env.document.activeElement).toBe(primaryBtn);
    });
  });

  it('anchors options to the outer control with right alignment and forces left-0 when right-alignment would clip <main>', async () => {
    const mainEl = env.document.createElement('main');
    mainEl.id = 'main-content';
    mainEl.getBoundingClientRect = () =>
      ({
        left: 260,
        right: 1024,
        top: 0,
        bottom: 800,
        width: 764,
        height: 800,
        x: 260,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    env.container.appendChild(mainEl);

    mounted = mount(FeedToolbar, {
      target: mainEl,
      props: {
        children: emptyChildren,
        markAllRead: {
          feedId: 'feed-1',
        },
      },
    });
    flushSync();

    const control = mainEl.querySelector<HTMLElement>(
      '[data-mark-all-read-control]',
    )!;
    const details = mainEl.querySelector<HTMLDetailsElement>(
      '[data-mark-all-read-menu]',
    )!;
    const options = mainEl.querySelector<HTMLElement>(
      '[data-mark-all-read-options]',
    )!;

    expect(control.classList.contains('relative')).toBe(true);
    expect(details.classList.contains('relative')).toBe(false);
    expect(options.classList.contains('left-0')).toBe(false);
    expect(options.classList.contains('right-0')).toBe(true);

    // Wrapped toolbar: control right (420) - menu width (180) = 240 < main left (260)
    control.getBoundingClientRect = () =>
      ({
        left: 272,
        right: 420,
        top: 40,
        bottom: 76,
        width: 148,
        height: 36,
        x: 272,
        y: 40,
        toJSON: () => ({}),
      }) as DOMRect;
    options.getBoundingClientRect = () =>
      ({
        left: 272,
        right: 452,
        top: 82,
        bottom: 220,
        width: 180,
        height: 138,
        x: 272,
        y: 82,
        toJSON: () => ({}),
      }) as DOMRect;

    details.open = true;
    details.dispatchEvent(new env.window.Event('toggle'));
    await tick();

    expect(options.classList.contains('left-0')).toBe(true);
    expect(options.classList.contains('right-0')).toBe(false);

    // Closing resets alignment back to right-alignment
    details.open = false;
    details.dispatchEvent(new env.window.Event('toggle'));
    await tick();

    expect(options.classList.contains('left-0')).toBe(false);
    expect(options.classList.contains('right-0')).toBe(true);
  });

  it('restores focus on cancel and on confirm HTTP error, but does not steal focus moved elsewhere during an in-flight confirm', async () => {
    let resolveConfirmRequest: ((response: Response) => void) | null = null;
    let requestMode: 'deferred' | 'error' = 'deferred';

    csrfMocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        if (url === '/api/articles/mark-read' && body.dryRun) {
          return jsonResponse({
            dryRun: true,
            matchingCount: 150,
            markedCount: 0,
            operationId: null,
            affectedArticleIds: [],
          });
        }
        if (url === '/api/articles/mark-read') {
          if (requestMode === 'error') {
            return jsonResponse({ error: 'Server failed' }, 500);
          }
          return await new Promise<Response>((resolve) => {
            resolveConfirmRequest = resolve;
          });
        }
        return jsonResponse({}, 200);
      },
    );

    const externalButton = env.document.createElement('button');
    externalButton.type = 'button';
    externalButton.textContent = 'External action';
    env.container.appendChild(externalButton);

    const toolbarHost = env.document.createElement('div');
    env.container.appendChild(toolbarHost);

    mounted = mount(FeedToolbar, {
      target: toolbarHost,
      props: {
        children: emptyChildren,
        markAllRead: {
          feedId: 'feed-1',
          scopeLabel: '“High Volume Feed”',
        },
      },
    });
    flushSync();

    const primaryBtn = toolbarHost.querySelector<HTMLButtonElement>(
      '[data-mark-all-read-trigger]',
    )!;

    // 1. Cancel restores focus to primaryBtn
    primaryBtn.click();
    await vi.waitFor(() => {
      expect(toolbarHost.querySelector('[role="alertdialog"]')).toBeTruthy();
    });
    const cancelBtn = Array.from(
      toolbarHost.querySelectorAll<HTMLButtonElement>(
        '[role="alertdialog"] button',
      ),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;
    cancelBtn.focus();
    cancelBtn.click();
    await tick();
    expect(toolbarHost.querySelector('[role="alertdialog"]')).toBeNull();
    expect(env.document.activeElement).toBe(primaryBtn);

    // 2. Focus moved elsewhere while confirm request is in flight -> focus is NOT stolen
    requestMode = 'deferred';
    primaryBtn.click();
    await vi.waitFor(() => {
      expect(toolbarHost.querySelector('[role="alertdialog"]')).toBeTruthy();
    });
    const confirmBtn1 = Array.from(
      toolbarHost.querySelectorAll<HTMLButtonElement>(
        '[role="alertdialog"] button',
      ),
    ).find((btn) => btn.textContent?.trim() === 'Mark as read')!;
    confirmBtn1.focus();
    confirmBtn1.click();

    await vi.waitFor(() => {
      expect(resolveConfirmRequest).not.toBeNull();
    });

    externalButton.focus();
    expect(env.document.activeElement).toBe(externalButton);

    resolveConfirmRequest!(
      jsonResponse({
        dryRun: false,
        matchingCount: 150,
        markedCount: 150,
        operationId: 'op-feed-150',
        affectedArticleIds: ['a-1'],
        loadedAffectedArticleIds: [],
        serverRevision: 11,
      }),
    );

    await vi.waitFor(() => {
      expect(toolbarHost.querySelector('[role="alertdialog"]')).toBeNull();
    });
    await tick();
    expect(env.document.activeElement).toBe(externalButton);

    // 3. HTTP error during confirm still clears dialog and restores focus when dialog owned focus
    requestMode = 'error';
    primaryBtn.click();
    await vi.waitFor(() => {
      expect(toolbarHost.querySelector('[role="alertdialog"]')).toBeTruthy();
    });
    const confirmBtn2 = Array.from(
      toolbarHost.querySelectorAll<HTMLButtonElement>(
        '[role="alertdialog"] button',
      ),
    ).find((btn) => btn.textContent?.trim() === 'Mark as read')!;
    confirmBtn2.focus();
    confirmBtn2.click();

    await vi.waitFor(() => {
      expect(toolbarHost.querySelector('[role="alertdialog"]')).toBeNull();
    });
    await vi.waitFor(() => {
      expect(env.document.activeElement).toBe(primaryBtn);
    });
  });

  it('requires confirmation on global stream with no age cutoff even when matchingCount <= 100', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      jsonResponse({
        dryRun: true,
        matchingCount: 15,
        markedCount: 0,
        operationId: null,
        affectedArticleIds: [],
      }),
    );

    mounted = mount(FeedToolbar, {
      target: env.container,
      props: {
        children: emptyChildren,
        markAllRead: {
          scopeLabel: 'all feeds',
        },
      },
    });
    flushSync();

    const primaryBtn = env.container.querySelector<HTMLButtonElement>(
      '[data-mark-all-read-trigger]',
    );
    primaryBtn!.click();
    await vi.waitFor(() => {
      expect(env.container.querySelector('[role="alertdialog"]')).toBeTruthy();
    });
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
  });

  it('shows server-connection notice offline and leaves offline queue and articles intact', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: false },
    });
    const onApplied = vi.fn();

    mounted = mount(FeedToolbar, {
      target: env.container,
      props: {
        children: emptyChildren,
        markAllRead: {
          feedId: 'feed-1',
          onApplied,
        },
      },
    });
    flushSync();

    const primaryBtn = env.container.querySelector<HTMLButtonElement>(
      '[data-mark-all-read-trigger]',
    );
    primaryBtn!.click();
    await tick();

    expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(offlineMocks.enqueueOfflineMutation).not.toHaveBeenCalled();
    expect(offlineMocks.enqueueOfflineMutations).not.toHaveBeenCalled();
    expect(onApplied).not.toHaveBeenCalled();
    expect(getToasts().map((t) => t.message)).toContain(
      'Mark all as read requires a server connection',
    );
  });

  it('triggers onMarkAllRead via Shift+A in ArticleList outside editable inputs even without a focused card', async () => {
    const previousIO = globalThis.IntersectionObserver;
    class MockIntersectionObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      configurable: true,
      value: MockIntersectionObserver,
    });
    try {
      let registeredView: ShortcutViewRegistration | null = null;
      const shortcutShell: ShortcutShellContext = {
        registerViewHandler(registration) {
          registeredView = registration;
          return () => {
            registeredView = null;
          };
        },
        focusMainContent: vi.fn(),
      };
      const onMarkAllRead = vi.fn();

      mounted = mount(ArticleList, {
        target: env.container,
        context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell]]),
        props: {
          articles: [
            {
              id: 'story-1',
              url: 'https://example.com/story-1',
              title: 'Story One',
              read: false,
            },
          ],
          showInfiniteScroll: false,
          onMarkAllRead,
        },
      });
      flushSync();

      expect(registeredView).toBeTruthy();

      // Shift+A when no card is focused -> triggers onMarkAllRead
      const preventDefault = vi.fn();
      const handled = registeredView!.onShortcut?.({
        key: 'A',
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        repeat: false,
        defaultPrevented: false,
        target: env.document.body,
        preventDefault,
      } as unknown as ShortcutKeyEvent);
      expect(handled).toBe(true);
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(onMarkAllRead).toHaveBeenCalledTimes(1);

      // Shift+A inside an <input> -> ignored
      const inputEl = env.document.createElement('input');
      env.container.appendChild(inputEl);
      const inputPreventDefault = vi.fn();
      const ignored = registeredView!.onShortcut?.({
        key: 'A',
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        repeat: false,
        defaultPrevented: false,
        target: inputEl,
        preventDefault: inputPreventDefault,
      } as unknown as ShortcutKeyEvent);
      expect(ignored).toBe(false);
      expect(inputPreventDefault).not.toHaveBeenCalled();
      expect(onMarkAllRead).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, 'IntersectionObserver', {
        configurable: true,
        value: previousIO,
      });
    }
  });

  it('forwards searchQuery/savedSearchId, confirms over 100 matches with active scope label, and resets confirmation when query changes', async () => {
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> =
      [];

    csrfMocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        fetchCalls.push({ url, body });
        if (url === '/api/articles/mark-read' && body.dryRun) {
          return jsonResponse({
            dryRun: true,
            matchingCount: 125,
            markedCount: 0,
            operationId: null,
            affectedArticleIds: [],
          });
        }
        return jsonResponse({ error: 'unexpected' }, 500);
      },
    );

    const reactiveProps = (
      await import('#lib/test-utils/reactive-props.svelte.ts')
    ).createReactiveProps({
      children: emptyChildren,
      markAllRead: {
        savedSearchId: 'saved-1',
        scopeLabel: '“Wasm Watch”',
      } as {
        savedSearchId?: string | null;
        searchQuery?: string | null;
        scopeLabel?: string;
      },
    });

    mounted = mount(FeedToolbar, {
      target: env.container,
      props: reactiveProps,
    });
    flushSync();

    const triggerBtn = env.container.querySelector<HTMLButtonElement>(
      '[data-mark-all-read-trigger]',
    );
    expect(triggerBtn).toBeTruthy();
    triggerBtn!.click();
    await tick();

    await vi.waitFor(() => {
      expect(
        env.container.querySelector('#confirm-scoped-mark-read-heading'),
      ).toBeTruthy();
    });

    expect(fetchCalls[0]).toEqual({
      url: '/api/articles/mark-read',
      body: {
        savedSearchId: 'saved-1',
        dryRun: true,
      },
    });
    expect(env.container.textContent).toContain(
      'Mark all 125 unread articles in “Wasm Watch” as read?',
    );

    // Changing the search query resets the pending confirmation dialog
    reactiveProps.markAllRead = {
      searchQuery: 'rust is:unread',
      scopeLabel: '“rust is:unread”',
    };
    flushSync();
    await tick();

    expect(
      env.container.querySelector('#confirm-scoped-mark-read-heading'),
    ).toBeNull();
  });
});
