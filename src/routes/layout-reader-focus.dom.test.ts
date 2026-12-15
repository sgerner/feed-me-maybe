import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createRawSnippet,
  flushSync,
  getContext,
  mount,
  tick,
  unmount,
} from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import {
  READER_FOCUS_CONTEXT_KEY,
  resetSidebarSessionStateForTests,
  type ReaderFocusContext,
} from '#lib/utils/sidebar-state.ts';
import {
  setSingleKeyShortcutsEnabled,
  SHORTCUT_SHELL_CONTEXT_KEY,
  type ShortcutShellContext,
} from '#lib/utils/keyboard-shortcuts.ts';

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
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
  applyMutationToCachedArticle: vi.fn(async () => undefined),
  OFFLINE_ARTICLES_CHANGED_EVENT: 'feed-me-maybe:offline-articles-changed',
  OFFLINE_OUTBOX_CHANGE_EVENT: 'feed-me-maybe:outbox-changed',
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT: 'feed-me-maybe:private-data-cleared',
  cacheArticles: vi.fn(async () => undefined),
  cacheLayoutFeedSummary: vi.fn(async () => undefined),
  cancelScheduledOfflineArticleBodyRefresh: vi.fn(),
  clearOfflinePrivateData: vi.fn(async () => undefined),
  clearPrivateCacheStorage: vi.fn(async () => undefined),
  clearReaderWebStorage: vi.fn(() => undefined),
  dismissBlockedOfflineMutations: vi.fn(async () => ({
    dismissed: 0,
    remaining: 0,
    refreshed: false,
  })),
  enqueueOfflineMutation: vi.fn(async () => undefined),
  getCachedArticleById: vi.fn(async () => null),
  getCachedArticles: vi.fn(async () => []),
  getCachedLayoutFeedSummary: vi.fn(async () => null),
  getClearGeneration: vi.fn(() => 0),
  getOfflineMutations: vi.fn(async () => []),
  getOfflineSyncStatus: vi.fn(async () => ({
    pendingCount: 0,
    state: 'idle' as const,
    needsSignIn: false,
    lastSyncedAt: null,
    nextAttemptAt: null,
    lastError: null,
  })),
  hasSyntheticOfflineFallback: vi.fn(() => false),
  installOfflineSync: vi.fn(() => () => undefined),
  isOfflineQueueDrained: vi.fn(() => true),
  isTransientHttpStatus: vi.fn(() => false),
  persistOfflineGlobalSettings: vi.fn(async () => undefined),
  reconcileCachedFeed: vi.fn(async () => undefined),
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
  scheduleOfflineArticleBodyRefresh: vi.fn(),
}));

let reactiveUrlBox = createReactiveBox(new URL('http://localhost/articles/a1'));
let reactiveRouteIdBox = createReactiveBox<string | null>('/articles/[id]');
let reactiveDataBox = createReactiveBox<Record<string, unknown>>({});

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => ({
  page: {
    get url() {
      return reactiveUrlBox.current;
    },
    get route() {
      return { id: reactiveRouteIdBox.current };
    },
    get error() {
      return null;
    },
    get params() {
      return {};
    },
    get data() {
      return reactiveDataBox.current;
    },
  },
  navigating: { to: null },
}));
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

import Layout from './+layout.svelte';
import ReaderPage from './articles/[id]/+page.svelte';

const layoutData = {
  userId: 'admin',
  sessionId: 'sess-focus-test',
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

function makeArticlePageData(id: string) {
  return {
    ...layoutData,
    article: {
      id,
      feed_id: 'feed-1',
      feed_title: 'Tech Daily',
      feed_url: 'https://example.com/rss',
      feed_icon_url: null,
      feed_open_mode: 'app',
      title: `Article ${id}`,
      url: `https://example.com/${id}`,
      author: 'Ada Lovelace',
      summary: '<p>Article summary.</p>',
      content: '<p>Full article content for distraction-free reading.</p>',
      ai_summary: null,
      image_url: null,
      published_at: Date.now() - 60_000,
      created_at: Date.now() - 60_000,
      read: 0,
      saved: 0,
      hidden: 0,
      explicitly_hidden: 0,
      thumbs_up: 0,
      thumbs_down: 0,
      rejected: 0,
      boosted: 0,
      categories: [],
      tags: [],
      reading_checkpoint: null,
    },
    effectiveMode: 'app' as const,
    proxyAvailable: false,
    archiveAvailable: false,
    aiConfigured: false,
    crawlStatus: null,
  };
}

function createMockMatchMedia(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<(event: { matches: boolean }) => void>();
  const mql = {
    get matches() {
      return matches;
    },
    media: '(max-width: 767px)',
    addEventListener: vi.fn(
      (_event: string, listener: (event: { matches: boolean }) => void) => {
        listeners.add(listener);
      },
    ),
    removeEventListener: vi.fn(
      (_event: string, listener: (event: { matches: boolean }) => void) => {
        listeners.delete(listener);
      },
    ),
  };
  return {
    matchMedia: vi.fn(() => mql),
    setMatches(next: boolean) {
      matches = next;
      for (const listener of listeners) {
        listener({ matches: next });
      }
    },
  };
}

describe('Reader-only focus mode on article pages', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let mountedChild: Record<string, unknown> | null = null;
  let sessionMap: Map<string, string>;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionMap = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => sessionMap.get(key) ?? null,
      setItem: (key: string, value: string) => {
        sessionMap.set(key, String(value));
      },
      removeItem: (key: string) => {
        sessionMap.delete(key);
      },
      clear: () => {
        sessionMap.clear();
      },
    });
    resetSidebarSessionStateForTests();
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    domEnv = setupDomTestEnv();
    setSingleKeyShortcutsEnabled(true);
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    reactiveUrlBox = createReactiveBox(new URL('http://localhost/articles/a1'));
    reactiveRouteIdBox = createReactiveBox<string | null>('/articles/[id]');
    reactiveDataBox = createReactiveBox<Record<string, unknown>>(
      makeArticlePageData('a1'),
    );
  });

  afterEach(async () => {
    if (mountedChild) {
      await unmount(mountedChild);
      mountedChild = null;
    }
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    resetSidebarSessionStateForTests();
    domEnv.cleanup();
    vi.unstubAllGlobals();
  });

  function isInert(el: HTMLElement): boolean {
    return (
      Boolean((el as HTMLElement & { inert?: boolean }).inert) ||
      el.hasAttribute('inert')
    );
  }

  it('toggles desktop focus mode from Layout context, collapses and restores #app-sidebar across article/list navigation, preserves mobile drawer, and moves focus out of inert sidebar', async () => {
    const mediaCtrl = createMockMatchMedia(false);
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: mediaCtrl.matchMedia,
    });

    let capturedFocusCtx: ReaderFocusContext | undefined;
    let capturedShortcutCtx: ShortcutShellContext | undefined;

    const children = createRawSnippet(() => ({
      render: () =>
        '<div id="reader-probe"><button id="probe-toggle" type="button">Focus</button></div>',
      setup: () => {
        capturedFocusCtx = getContext<ReaderFocusContext | undefined>(
          READER_FOCUS_CONTEXT_KEY,
        );
        capturedShortcutCtx = getContext<ShortcutShellContext | undefined>(
          SHORTCUT_SHELL_CONTEXT_KEY,
        );
      },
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

    const sidebar = domEnv.container.querySelector(
      '#app-sidebar',
    ) as HTMLElement;
    const main = domEnv.container.querySelector('#main-content') as HTMLElement;
    expect(sidebar).not.toBeNull();
    expect(main).not.toBeNull();
    expect(capturedFocusCtx).toBeDefined();
    expect(capturedShortcutCtx).toBeDefined();
    expect(capturedFocusCtx!.active).toBe(false);
    expect(sidebar.getAttribute('data-desktop-collapsed')).toBeNull();
    expect(isInert(sidebar)).toBe(false);

    // Focus a link inside #app-sidebar before entering focus mode
    const sidebarLink = sidebar.querySelector('a') as HTMLAnchorElement;
    expect(sidebarLink).not.toBeNull();
    sidebarLink.focus();
    expect(document.activeElement).toBe(sidebarLink);

    // Enable focus mode on /articles/a1
    capturedFocusCtx!.toggleFocusMode();
    flushSync();
    await tick();

    expect(capturedFocusCtx!.active).toBe(true);
    expect(sidebar.getAttribute('data-desktop-collapsed')).toBe('true');
    expect(isInert(sidebar)).toBe(true);
    expect(sessionStorage.getItem('feed-me-maybe:reader-focus-mode')).toBe(
      'true',
    );
    // Focus moved out of inert sidebar to #main-content
    expect(document.activeElement).toBe(main);

    // Stepping to another article (/articles/a2) keeps focus mode active
    reactiveUrlBox.current = new URL('http://localhost/articles/a2');
    reactiveDataBox.current = makeArticlePageData('a2');
    flushSync();
    await tick();

    expect(sidebar.getAttribute('data-desktop-collapsed')).toBe('true');
    expect(isInert(sidebar)).toBe(true);

    // Navigating back to / restores #app-sidebar automatically
    reactiveUrlBox.current = new URL('http://localhost/');
    reactiveRouteIdBox.current = '/';
    reactiveDataBox.current = { ...layoutData };
    flushSync();
    await tick();

    expect(sidebar.getAttribute('data-desktop-collapsed')).toBeNull();
    expect(isInert(sidebar)).toBe(false);

    // Navigating to /inbox keeps #app-sidebar visible
    reactiveUrlBox.current = new URL('http://localhost/inbox');
    reactiveRouteIdBox.current = '/inbox';
    flushSync();
    await tick();

    expect(sidebar.getAttribute('data-desktop-collapsed')).toBeNull();
    expect(isInert(sidebar)).toBe(false);

    // Returning to an article page restores session focus mode on desktop
    reactiveUrlBox.current = new URL('http://localhost/articles/a3');
    reactiveRouteIdBox.current = '/articles/[id]';
    reactiveDataBox.current = makeArticlePageData('a3');
    flushSync();
    await tick();

    expect(sidebar.getAttribute('data-desktop-collapsed')).toBe('true');
    expect(isInert(sidebar)).toBe(true);

    // Switching to mobile viewport disables desktop collapse so mobile drawer works normally
    mediaCtrl.setMatches(true);
    flushSync();
    await tick();

    expect(sidebar.getAttribute('data-desktop-collapsed')).toBeNull();
    expect(isInert(sidebar)).toBe(true); // closed mobile drawer is inert

    // Switching back to desktop re-applies desktop collapse
    mediaCtrl.setMatches(false);
    flushSync();
    await tick();

    expect(sidebar.getAttribute('data-desktop-collapsed')).toBe('true');
    expect(isInert(sidebar)).toBe(true);

    // Toggling off restores sidebar and clears sessionStorage key
    capturedFocusCtx!.toggleFocusMode();
    flushSync();
    await tick();

    expect(capturedFocusCtx!.active).toBe(false);
    expect(sidebar.getAttribute('data-desktop-collapsed')).toBeNull();
    expect(isInert(sidebar)).toBe(false);
    expect(
      sessionStorage.getItem('feed-me-maybe:reader-focus-mode'),
    ).toBeNull();
  });

  it('renders desktop-only Focus mode ToggleButton in .reader-bar-primary, toggles on click and ] shortcut, preserves focus on button, and respects single-key shortcut preference', async () => {
    const focusState = createReactiveBox(false);
    const readerFocusCtx: ReaderFocusContext = {
      get active() {
        return focusState.current;
      },
      setFocusMode(enabled: boolean) {
        focusState.current = Boolean(enabled);
      },
      toggleFocusMode() {
        focusState.current = !focusState.current;
        return focusState.current;
      },
    };

    let registeredHandler:
      ((event: KeyboardEvent) => boolean | void) | undefined;
    const shortcutShell: ShortcutShellContext = {
      registerViewHandler(handler) {
        registeredHandler = handler.onShortcut as (
          event: KeyboardEvent,
        ) => boolean | void;
        return () => {
          registeredHandler = undefined;
        };
      },
      focusMainContent: vi.fn(),
    };

    const pageData = makeArticlePageData('a-toolbar');
    reactiveUrlBox.current = new URL('http://localhost/articles/a-toolbar');
    reactiveDataBox.current = pageData;

    mountedChild = mount(ReaderPage, {
      target: domEnv.container,
      props: {
        data: pageData as any,
      },
      context: new Map<unknown, unknown>([
        [SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell],
        [READER_FOCUS_CONTEXT_KEY, readerFocusCtx],
      ]),
    });
    flushSync();
    await tick();

    const primaryBar = domEnv.container.querySelector('.reader-bar-primary');
    expect(primaryBar).not.toBeNull();

    const focusBtn = primaryBar!.querySelector<HTMLButtonElement>(
      '[data-reader-focus-toggle]',
    );
    expect(focusBtn).not.toBeNull();
    expect(focusBtn!.className).toContain('hidden');
    expect(focusBtn!.className).toContain('md:inline-flex');
    expect(focusBtn!.getAttribute('aria-controls')).toBe('app-sidebar');
    expect(focusBtn!.getAttribute('aria-pressed')).toBe('false');
    expect(focusBtn!.getAttribute('aria-label')).toBe('Focus mode');

    // Click toggles focus mode and keeps focus on the toggle button
    focusBtn!.focus();
    focusBtn!.click();
    flushSync();
    await tick();

    expect(focusState.current).toBe(true);
    expect(focusBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(focusBtn!.className).toContain('reader-bar-btn-active');
    expect(document.activeElement).toBe(focusBtn);

    // Pressing ] toggles focus mode off via reader view shortcut handler
    expect(registeredHandler).toBeDefined();
    const keyEvent = new KeyboardEvent('keydown', {
      key: ']',
      cancelable: true,
    });
    const handled = registeredHandler!(keyEvent);
    flushSync();
    await tick();

    expect(handled).toBe(true);
    expect(keyEvent.defaultPrevented).toBe(true);
    expect(focusState.current).toBe(false);
    expect(focusBtn!.getAttribute('aria-pressed')).toBe('false');

    // When single-key shortcuts are disabled, ] does not toggle focus mode
    setSingleKeyShortcutsEnabled(false);
    const disabledEvent = new KeyboardEvent('keydown', {
      key: ']',
      cancelable: true,
    });
    const handledWhenDisabled = registeredHandler!(disabledEvent);
    expect(handledWhenDisabled).toBe(false);
    expect(focusState.current).toBe(false);
  });

  it('documents ] in KeyboardShortcuts readerSection and overrides --fmm-sidebar-width to 0px in app.css when collapsed', () => {
    const shortcutsSource = readFileSync(
      resolve(process.cwd(), 'src/lib/components/KeyboardShortcuts.svelte'),
      'utf8',
    );
    expect(shortcutsSource).toContain("key: ']'");
    expect(shortcutsSource).toContain('Toggle focus mode');

    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');
    expect(css).toMatch(
      /body:has\(#app-sidebar\[data-desktop-collapsed=['"]true['"]\]\)\s*\{\s*--fmm-sidebar-width:\s*0px;\s*\}/,
    );
    expect(css).toMatch(
      /#app-sidebar\[data-desktop-collapsed=['"]true['"]\]\s*\{\s*display:\s*none;\s*\}/,
    );
  });
});
