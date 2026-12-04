import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfflineArticle } from '#lib/offline/index.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import {
  SHORTCUT_SHELL_CONTEXT_KEY,
  type ShortcutShellContext,
  type ShortcutViewRegistration,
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

const offlineStore = vi.hoisted(() => ({
  cachedByScope: new Map<string, OfflineArticle[]>(),
  queuedMutations: [] as Array<{
    scope: string;
    articleId: string;
    type: string;
  }>,
}));

const offlineMocks = vi.hoisted(() => ({
  OFFLINE_OUTBOX_CHANGE_EVENT: 'offline-outbox-change',
  activateOfflineUser: vi.fn(async () => undefined),
  applyMutationToArticle: (
    article: OfflineArticle,
    type: string,
  ): OfflineArticle => {
    if (type === 'save') return { ...article, saved: true };
    if (type === 'unsave') return { ...article, saved: false };
    if (type === 'read') return { ...article, read: true };
    if (type === 'unread') return { ...article, read: false };
    if (type === 'hide') return { ...article, hidden: true };
    if (type === 'thumbs_up') {
      return { ...article, thumbs_up: true, thumbs_down: false };
    }
    if (type === 'thumbs_down') {
      return { ...article, thumbs_down: true, thumbs_up: false, hidden: true };
    }
    return article;
  },
  cacheArticles: vi.fn(async (scope: string, incoming: OfflineArticle[]) => {
    const existing = offlineStore.cachedByScope.get(scope) ?? [];
    const byId = new Map(existing.map((entry) => [entry.id, entry]));
    for (const item of incoming) {
      const prev = byId.get(item.id);
      byId.set(item.id, prev ? { ...prev, ...item } : { ...item });
    }
    offlineStore.cachedByScope.set(scope, Array.from(byId.values()));
  }),
  clearOfflinePrivateData: vi.fn(async () => undefined),
  dismissBlockedOfflineMutations: vi.fn(async () => ({
    dismissed: 0,
    remaining: 0,
  })),
  enqueueOfflineMutation: vi.fn(
    async (scope: string, mutation: { articleId: string; type: string }) => {
      offlineStore.queuedMutations.push({
        scope,
        articleId: mutation.articleId,
        type: mutation.type,
      });
      const existing = offlineStore.cachedByScope.get(scope) ?? [];
      offlineStore.cachedByScope.set(
        scope,
        existing.map((entry) =>
          entry.id === mutation.articleId
            ? offlineMocks.applyMutationToArticle(entry, mutation.type)
            : entry,
        ),
      );
    },
  ),
  getCachedArticles: vi.fn(async (scope: string) => {
    return [...(offlineStore.cachedByScope.get(scope) ?? [])];
  }),
  getOfflineSyncStatus: vi.fn(async () => ({
    pendingCount: offlineStore.queuedMutations.length,
    state:
      typeof navigator !== 'undefined' && navigator.onLine === false
        ? 'offline'
        : offlineStore.queuedMutations.length > 0
          ? 'queued'
          : 'online',
    needsSignIn: false,
  })),
  installOfflineSync: vi.fn(() => () => undefined),
  matchesOfflineVisibility: (article: OfflineArticle) =>
    !article.hidden && !article.thumbs_down,
  reconcileCachedFeed: vi.fn(async () => undefined),
  retryBlockedOfflineMutations: vi.fn(async () => ({
    remaining: 0,
    blocked: 0,
    conflicts: 0,
    synced: 0,
  })),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/articles/art-1'),
    route: { id: '/articles/[id]' as string | null },
    error: null as unknown,
    data: {
      userId: 'admin',
      sessionId: 'sess-1',
      feeds: [],
      feedCategories: [],
      pinnedSearches: [],
      savedSearches: [],
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
      },
    } as Record<string, unknown>,
  },
  navigating: { to: null },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/client/csrf.ts')>();
  return {
    ...actual,
    FEED_DISCOVERY_TIMEOUT_MS: 30_000,
    DEFAULT_CSRF_FETCH_TIMEOUT_MS: 15_000,
    fetchWithCsrf: csrfMocks.fetchWithCsrf,
  };
});
vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    ...offlineMocks,
  };
});
vi.mock('#lib/feeds.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/feeds.ts')>();
  return {
    ...actual,
    importOpmlWithToasts: vi.fn(),
    reconcileOpmlOfflineCache: vi.fn(async () => undefined),
    openOpmlImportPicker: vi.fn(),
    syncFeeds: vi.fn(async () => undefined),
    syncFeed: vi.fn(async () => 'completed'),
  };
});
vi.mock('#lib/components/PWABanner.svelte', () => ({
  default: () => {},
}));
vi.mock('#lib/components/KeyboardShortcuts.svelte', () => ({
  default: () => {},
}));
vi.mock('#lib/components/RedditComments.svelte', () => ({
  default: () => {},
}));

import Layout from '../../+layout.svelte';
import ArticleList from '#lib/components/ArticleList.svelte';
import ReaderPage from './+page.svelte';

function createStorageMock(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

type InstalledPolyfills = {
  setIframeReadyState: (
    state: { URL: string; readyState: string } | null,
  ) => void;
  restore: () => void;
};

function installDomPolyfills(doc: Document): InstalledPolyfills {
  const win = doc.defaultView as unknown as {
    HTMLElement: typeof HTMLElement;
    Element: typeof Element;
    MouseEvent: typeof MouseEvent;
  };
  const proto = win.HTMLElement.prototype as unknown as HTMLElement & {
    open?: boolean;
    showModal?: () => void;
    close?: () => void;
  };

  let iframeDocState: { URL: string; readyState: string } | null = {
    URL: 'about:blank',
    readyState: 'loading',
  };

  const prevOpenDesc = Object.getOwnPropertyDescriptor(proto, 'open');
  const prevShowModal = proto.showModal;
  const prevClose = proto.close;
  const prevClick = proto.click;
  const prevContentDocDesc = Object.getOwnPropertyDescriptor(
    proto,
    'contentDocument',
  );
  const prevScrollIntoView = win.Element.prototype.scrollIntoView;
  const prevIntersectionObserver = Object.getOwnPropertyDescriptor(
    globalThis,
    'IntersectionObserver',
  );
  const prevCss = Object.getOwnPropertyDescriptor(globalThis, 'CSS');

  Object.defineProperty(proto, 'open', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('open');
    },
    set(this: HTMLElement, value: boolean) {
      if (value) {
        this.setAttribute('open', '');
      } else {
        this.removeAttribute('open');
      }
    },
  });

  Object.defineProperty(proto, 'contentDocument', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.tagName === 'IFRAME') {
        return iframeDocState;
      }
      return undefined;
    },
  });

  proto.showModal = function showModal(this: HTMLElement) {
    this.setAttribute('open', '');
  };

  proto.close = function close(this: HTMLElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };

  proto.click = function click(this: HTMLElement) {
    if ((this as unknown as { disabled?: boolean }).disabled) return;
    const ev = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    if ((ev as { button?: number }).button === undefined) {
      Object.defineProperty(ev, 'button', { value: 0 });
    }
    const notCancelled = this.dispatchEvent(ev);
    if (
      notCancelled &&
      this.localName === 'button' &&
      (this.getAttribute('type') ?? 'submit') === 'submit'
    ) {
      const form = this.closest('form');
      form?.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    }
  };

  win.Element.prototype.scrollIntoView = function scrollIntoView() {};

  class MockIntersectionObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    configurable: true,
    writable: true,
    value: MockIntersectionObserver,
  });
  Object.assign(win, { IntersectionObserver: MockIntersectionObserver });

  const cssPolyfill = {
    escape(value: string): string {
      return String(value)
        .replace(/([^a-zA-Z0-9_-])/gu, '\\$1')
        .replace(/^(-?\d)/u, '\\$1');
    },
  };
  Object.defineProperty(globalThis, 'CSS', {
    configurable: true,
    writable: true,
    value: cssPolyfill,
  });
  Object.assign(win, { CSS: cssPolyfill });

  return {
    setIframeReadyState(next) {
      iframeDocState = next;
    },
    restore() {
      if (prevOpenDesc) Object.defineProperty(proto, 'open', prevOpenDesc);
      else delete proto.open;
      if (prevContentDocDesc) {
        Object.defineProperty(proto, 'contentDocument', prevContentDocDesc);
      } else {
        delete (proto as { contentDocument?: unknown }).contentDocument;
      }
      proto.showModal = prevShowModal;
      proto.close = prevClose;
      proto.click = prevClick;
      win.Element.prototype.scrollIntoView = prevScrollIntoView;
      if (prevIntersectionObserver) {
        Object.defineProperty(
          globalThis,
          'IntersectionObserver',
          prevIntersectionObserver,
        );
      }
      if (prevCss) {
        Object.defineProperty(globalThis, 'CSS', prevCss);
      }
    },
  };
}

function setNavigatorOnline(onLine: boolean): void {
  Object.defineProperty(globalThis.navigator, 'onLine', {
    configurable: true,
    writable: true,
    value: onLine,
  });
}

describe('Embedded frame escape controls, stored archive fast path, and cached/offline entry points', () => {
  let env: DomTestEnv;
  let polyfills: InstalledPolyfills;
  let mounted: Record<string, unknown> | null = null;
  let originalOpen: typeof window.open | undefined;

  beforeEach(() => {
    vi.useRealTimers();
    navMocks.goto.mockReset();
    navMocks.goto.mockResolvedValue(undefined);
    navMocks.invalidate.mockReset();
    navMocks.invalidate.mockResolvedValue(undefined);
    navMocks.refreshAll.mockReset();
    navMocks.refreshAll.mockResolvedValue(undefined);
    csrfMocks.fetchWithCsrf.mockReset();
    offlineStore.cachedByScope.clear();
    offlineStore.queuedMutations.length = 0;
    offlineMocks.cacheArticles.mockClear();
    offlineMocks.enqueueOfflineMutation.mockClear();
    offlineMocks.getCachedArticles.mockClear();

    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }

    env = setupDomTestEnv();
    polyfills = installDomPolyfills(env.document);

    const localStore = createStorageMock();
    const sessionStore = createStorageMock();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: localStore,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStore,
    });
    Object.assign(env.window, {
      localStorage: localStore,
      sessionStorage: sessionStore,
    });
    originalOpen = env.window.open;
    env.window.open = vi.fn(() => null) as unknown as typeof window.open;
    Object.defineProperty(globalThis, 'open', {
      configurable: true,
      writable: true,
      value: env.window.open,
    });

    setNavigatorOnline(true);
    pageState.page.url = new URL('http://localhost/articles/art-1');
    pageState.page.route = { id: '/articles/[id]' };
    pageState.page.error = null;
    pageState.page.data = {
      userId: 'admin',
      sessionId: 'sess-1',
      feeds: [],
      feedCategories: [],
      pinnedSearches: [],
      savedSearches: [],
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
      },
    };
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    if (originalOpen) {
      env.window.open = originalOpen;
    }
    polyfills.restore();
    setNavigatorOnline(true);
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    env.cleanup();
  });

  it('auto-clears blocked iframe loading spinner after 4000ms, supports manual Dismiss & frame notice dismissal, keeps iframe stable across triage, and exits on Escape', async () => {
    vi.useFakeTimers();
    pageState.page.url = new URL(
      'http://localhost/articles/art-frame?from=%2Finbox',
    );

    let registeredHandler: ShortcutViewRegistration | null = null;
    const shortcutShell: ShortcutShellContext = {
      registerViewHandler: (handler) => {
        registeredHandler = handler;
        return () => {
          if (registeredHandler === handler) registeredHandler = null;
        };
      },
      focusMainContent: vi.fn(),
    };

    csrfMocks.fetchWithCsrf.mockResolvedValue(
      new Response(
        JSON.stringify({
          after: {
            read: true,
            saved: true,
            hidden: false,
            thumbs_up: true,
            thumbs_down: false,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    // Server-resolved openMode='iframe' without ?mode= query param
    mounted = mount(ReaderPage, {
      target: env.container,
      context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell]]),
      props: {
        data: {
          article: {
            id: 'art-frame',
            url: 'https://publisher.example/blocked-story',
            title: 'Blocked Frame Story',
            summary: 'Short teaser',
            content: '<p>Short teaser</p>',
            read: true,
            saved: false,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
          },
          effectiveMode: 'iframe',
          returnPath: '/inbox',
        },
      },
    });
    flushSync();

    const iframeBefore = env.document.querySelector('iframe');
    expect(iframeBefore).not.toBeNull();
    expect(iframeBefore?.getAttribute('src')).toBe(
      'https://publisher.example/blocked-story',
    );
    expect(env.document.body.textContent).toContain('Loading Article...');

    const recoveryRegion = env.document.querySelector(
      '[role="region"][aria-label="Blocked frame recovery"]',
    );
    expect(recoveryRegion).not.toBeNull();
    expect(
      recoveryRegion
        ?.querySelector('a[aria-label="Reader mode"]')
        ?.getAttribute('href'),
    ).toBe('/articles/art-frame?mode=app&from=%2Finbox');
    expect(
      recoveryRegion
        ?.querySelector('a[aria-label="Proxy mode"]')
        ?.getAttribute('href'),
    ).toBe('/articles/art-frame?mode=proxy&from=%2Finbox');
    expect(
      recoveryRegion
        ?.querySelector('a[aria-label="Archive mode"]')
        ?.getAttribute('href'),
    ).toBe('/articles/art-frame?mode=archive&from=%2Finbox');

    // Cross-origin frame never fires onload -> 4000ms timeout clears loading overlay automatically
    vi.advanceTimersByTime(4000);
    flushSync();
    expect(env.document.body.textContent).not.toContain('Loading Article...');

    // Dismissing the blocked-frame notice hides the recovery bar without remounting the iframe
    const dismissNoticeBtn = env.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss frame notice"]',
    );
    expect(dismissNoticeBtn).not.toBeNull();
    dismissNoticeBtn!.click();
    flushSync();
    expect(
      env.document.querySelector(
        '[role="region"][aria-label="Blocked frame recovery"]',
      ),
    ).toBeNull();
    expect(env.document.querySelector('iframe')).toBe(iframeBefore);

    // Toggling Save and opening #reader-more-actions do NOT reset iframeLoading or remount the iframe
    const saveBtn = env.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Save article"]',
    );
    expect(saveBtn).not.toBeNull();
    saveBtn!.click();
    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    });
    flushSync();
    expect(env.document.querySelector('iframe')).toBe(iframeBefore);
    expect(env.document.body.textContent).not.toContain('Loading Article...');

    // Escape shortcut exits the embedded frame back to returnPath
    const activeHandler = registeredHandler as ShortcutViewRegistration | null;
    expect(activeHandler?.onEscape).toBeDefined();
    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      cancelable: true,
    });
    const handled = activeHandler!.onEscape!(escapeEvent);
    expect(handled).toBe(true);
    expect(navMocks.goto).toHaveBeenCalledWith('/inbox', { replace: true });

    // Pre-ready SSR cross-origin iframe (contentDocument === null) skips loading spinner on mount
    await unmount(mounted);
    mounted = null;
    polyfills.setIframeReadyState(null);
    mounted = mount(ReaderPage, {
      target: env.container,
      props: {
        data: {
          article: {
            id: 'art-frame-ssr',
            url: 'https://publisher.example/already-ready',
            title: 'SSR Ready Frame',
            summary: 'Teaser',
            content: '<p>Teaser</p>',
            read: true,
            saved: false,
          },
          effectiveMode: 'iframe',
        },
      },
    });
    flushSync();
    expect(env.document.body.textContent).not.toContain('Loading Article...');
  });

  it('supports manual Dismiss on proxy loading overlay and offline in-place frame escape to cached Reader/Archive prose', async () => {
    const richCachedHtml =
      '<p>Cached full-text body recovered offline when escaping a broken embedded frame.</p><p id="fn1">Offline footnote detail.</p>';
    await offlineMocks.cacheArticles('admin', [
      {
        id: 'art-escape-offline',
        url: 'https://publisher.example/offline-frame',
        title: 'Offline Frame Escape Story',
        summary: 'Tiny RSS summary',
        content: richCachedHtml,
        read: true,
        saved: true,
      },
    ]);

    // 1. Online proxy mode: shows "Fetching via Proxy..." and manual Dismiss clears overlay immediately
    pageState.page.url = new URL(
      'http://localhost/articles/art-escape-offline?mode=proxy&from=%2Fsaved',
    );
    mounted = mount(ReaderPage, {
      target: env.container,
      props: {
        data: {
          article: {
            id: 'art-escape-offline',
            url: 'https://publisher.example/offline-frame',
            title: 'Offline Frame Escape Story',
            summary: 'Tiny RSS summary',
            content: '<p>Tiny RSS summary</p>',
            archive_url: 'https://archive.is/snap-offline',
            read: true,
            saved: true,
          },
          effectiveMode: 'proxy',
        },
      },
    });
    flushSync();

    expect(env.document.body.textContent).toContain('Fetching via Proxy...');
    const dismissSpinnerBtn = Array.from(
      env.document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Dismiss');
    expect(dismissSpinnerBtn).toBeDefined();
    dismissSpinnerBtn!.click();
    flushSync();
    expect(env.document.body.textContent).not.toContain(
      'Fetching via Proxy...',
    );
    expect(env.document.querySelector('iframe')?.getAttribute('src')).toBe(
      '/api/proxy?url=https%3A%2F%2Fpublisher.example%2Foffline-frame',
    );

    // Go offline while viewing the proxy iframe and click "Archive mode" in #reader-more-actions
    setNavigatorOnline(false);
    const archiveModeLink = env.document.querySelector<HTMLAnchorElement>(
      '#reader-more-actions a[aria-label="Archive mode"]',
    );
    expect(archiveModeLink).not.toBeNull();
    archiveModeLink!.click();
    await tick();
    await vi.waitFor(() => {
      expect(env.document.querySelector('iframe')).toBeNull();
      expect(env.document.body.textContent).toContain(
        'Cached full-text body recovered offline when escaping a broken embedded frame.',
      );
    });
    expect(navMocks.goto).not.toHaveBeenCalled();
    expect(
      env.document
        .querySelector('#reader-more-actions a[aria-label="Archive mode"]')
        ?.getAttribute('aria-current'),
    ).toBe('page');

    await unmount(mounted);
    mounted = null;

    // 2. Offline iframe mode: clicking "Reader mode" in Blocked frame recovery escapes in-place to cached prose
    pageState.page.url = new URL(
      'http://localhost/articles/art-escape-offline?mode=iframe&from=%2Fsaved',
    );
    mounted = mount(ReaderPage, {
      target: env.container,
      props: {
        data: {
          article: {
            id: 'art-escape-offline',
            url: 'https://publisher.example/offline-frame',
            title: 'Offline Frame Escape Story',
            summary: 'Tiny RSS summary',
            content: '<p>Tiny RSS summary</p>',
            read: true,
            saved: true,
          },
          effectiveMode: 'iframe',
        },
      },
    });
    flushSync();

    expect(env.document.querySelector('iframe')).not.toBeNull();
    const recoveryReaderLink = env.document.querySelector<HTMLAnchorElement>(
      '[role="region"][aria-label="Blocked frame recovery"] a[aria-label="Reader mode"]',
    );
    expect(recoveryReaderLink).not.toBeNull();
    recoveryReaderLink!.click();
    await tick();
    await vi.waitFor(() => {
      expect(env.document.querySelector('iframe')).toBeNull();
      expect(env.document.body.textContent).toContain(
        'Cached full-text body recovered offline when escaping a broken embedded frame.',
      );
    });
    expect(navMocks.goto).not.toHaveBeenCalled();
  });

  it('persists stored archive fast-path HTML to offline cache and preserves #275 <picture> lightbox and <a name> footnote focus', async () => {
    pageState.page.url = new URL(
      'http://localhost/articles/art-arch-275?mode=archive',
    );

    const archivedHtml = [
      '<p>Stored archive fast-path intro with <a id="cite-1" href="https://archive.is/snap-275#fn1">[1]</a>.</p>',
      '<p><picture><source media="(prefers-color-scheme: dark)" srcset="https://publisher.example/media/diagram-dark.avif" type="image/avif"><img src="https://publisher.example/media/diagram-light.jpg" alt="Architecture diagram"></picture></p>',
      '<p><a name="fn1"></a>Archived footnote target reached cleanly.</p>',
    ].join('');

    mounted = mount(ReaderPage, {
      target: env.container,
      props: {
        data: {
          article: {
            id: 'art-arch-275',
            url: 'https://publisher.example/post-275',
            archive_url: 'https://archive.is/snap-275',
            title: 'Archive Fast Path 275 Story',
            summary: 'Short summary',
            content: archivedHtml,
            read: true,
            saved: true,
          },
          effectiveMode: 'archive',
          archiveFailed: false,
        },
      },
    });
    flushSync();
    await tick();

    // Stored archive body persisted into offline cache for subsequent offline/cached entry points
    await vi.waitFor(async () => {
      const cached = await offlineMocks.getCachedArticles('admin');
      expect(
        cached.find((item) => item.id === 'art-arch-275')?.content,
      ).toContain('Archived footnote target reached cleanly.');
    });

    // Clicking the <picture>-wrapped image promotes the active media <source> currentSrc in lightbox (#275)
    const pictureImg =
      env.document.querySelector<HTMLImageElement>('picture img');
    expect(pictureImg).not.toBeNull();
    Object.defineProperty(pictureImg!, 'currentSrc', {
      configurable: true,
      get: () => 'https://publisher.example/media/diagram-dark.avif',
    });
    const enlargeBtn = env.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Enlarge image: Architecture diagram"]',
    );
    expect(enlargeBtn).not.toBeNull();
    enlargeBtn!.click();
    flushSync();

    const lightboxDialog = env.document.querySelector(
      '[role="dialog"][aria-label="Article image viewer"]',
    );
    expect(lightboxDialog).not.toBeNull();
    const stageImg = lightboxDialog?.querySelector<HTMLImageElement>('img');
    expect(stageImg?.getAttribute('src')).toBe(
      'https://publisher.example/media/diagram-dark.avif',
    );

    const closeBtn = lightboxDialog?.querySelector<HTMLButtonElement>(
      'button[aria-label="Close image viewer"]',
    );
    closeBtn?.click();
    flushSync();
    expect(
      env.document.querySelector(
        '[role="dialog"][aria-label="Article image viewer"]',
      ),
    ).toBeNull();

    // Clicking archive-prefixed same-document fragment promotes empty <a name="fn1"></a> focus to its readable <p> container (#275)
    const citeLink = env.document.getElementById(
      'user-content-cite-1',
    ) as HTMLAnchorElement | null;
    expect(citeLink).not.toBeNull();
    citeLink!.click();
    flushSync();

    const active = env.document.activeElement as HTMLElement | null;
    expect(active?.tagName).toBe('P');
    expect(active?.textContent).toContain(
      'Archived footnote target reached cleanly.',
    );
    expect(active?.getAttribute('tabindex')).toBe('-1');
  });

  it.each(['iframe', 'proxy', 'archive', 'tab'] as const)(
    'opens sanitized cached full text via cachedReader modal across %s mode when offline and when online navigation fails',
    async (feedOpenMode) => {
      const cachedHtmlWithUntrustedEmbed = [
        '<p>Full cached archive prose for offline reading with <a id="modal-cite" href="https://publisher.example/story#fn1">[1]</a>.</p>',
        '<iframe src="https://evil.example/frame"></iframe>',
        '<script>window.__xss = true;</script>',
        '<p><a name="fn1"></a>Cached modal footnote anchor.</p>',
      ].join('');

      await offlineMocks.cacheArticles('admin', [
        {
          id: `art-cached-${feedOpenMode}`,
          url: 'https://publisher.example/story',
          title: `Cached ${feedOpenMode} Story`,
          summary: 'Teaser only on list card',
          content: cachedHtmlWithUntrustedEmbed,
          feed_title: 'Systems Weekly',
          feed_open_mode: feedOpenMode,
          read: false,
          saved: false,
        },
      ]);

      pageState.page.url = new URL('http://localhost/');
      pageState.page.route = { id: '/' };

      const listArticles = [
        {
          id: `art-cached-${feedOpenMode}`,
          url: 'https://publisher.example/story',
          title: `Cached ${feedOpenMode} Story`,
          summary: 'Teaser only on list card',
          feed_title: 'Systems Weekly',
          feed_open_mode: feedOpenMode,
          read: false,
          saved: false,
        },
      ];

      const children = createRawSnippet(() => ({
        render: () => '<div data-list-slot></div>',
        setup: (slotEl) => {
          const inner = mount(ArticleList, {
            target: slotEl.parentElement ?? slotEl,
            props: {
              articles: listArticles,
              showInfiniteScroll: false,
            },
          });
          return () => {
            void unmount(inner);
          };
        },
      }));

      // 1. Offline entry point (navigator.onLine === false)
      setNavigatorOnline(false);
      mounted = mount(Layout, {
        target: env.container,
        props: {
          data: {
            sessionId: 'sess-1',
            userId: 'admin',
            feeds: [],
            feedCategories: [],
            pinnedSearches: [],
            savedSearches: [],
            globalSettings: {
              articleOpenMode: feedOpenMode,
              hideOnOpen: false,
            },
          },
          children,
        } as never,
      });
      flushSync();
      await tick();

      const cardLink = env.document.querySelector<HTMLAnchorElement>(
        'a.article-card-link',
      );
      expect(cardLink).not.toBeNull();
      cardLink!.click();

      const dialog = env.document.querySelector<HTMLElement>(
        'dialog[aria-labelledby="offline-article-title"]',
      );
      await vi.waitFor(() => {
        expect(dialog?.hasAttribute('open')).toBe(true);
        expect(dialog?.textContent).toContain(
          'Full cached archive prose for offline reading',
        );
      });

      // Never triggers online navigation or external tab popup while offline
      expect(navMocks.goto).not.toHaveBeenCalled();
      expect(env.window.open).not.toHaveBeenCalled();

      // Untrusted iframe/script stripped inside cachedReader modal
      expect(dialog?.querySelector('iframe')).toBeNull();
      expect(dialog?.querySelector('script')).toBeNull();

      // Queues 'read' in offline outbox
      expect(offlineStore.queuedMutations).toContainEqual({
        scope: 'admin',
        articleId: `art-cached-${feedOpenMode}`,
        type: 'read',
      });

      // Same-document #fn1 link inside cachedReader promotes empty <a name="fn1"></a> focus to its readable <p> container (#275)
      const modalCite = dialog?.querySelector<HTMLAnchorElement>(
        '#user-content-modal-cite',
      );
      expect(modalCite).not.toBeNull();
      modalCite!.click();
      flushSync();
      const modalFocused = env.document.activeElement as HTMLElement | null;
      expect(modalFocused?.tagName).toBe('P');
      expect(modalFocused?.textContent).toContain(
        'Cached modal footnote anchor.',
      );
      expect(modalFocused?.getAttribute('tabindex')).toBe('-1');

      // Close modal and verify online navigation failure fallback for non-tab modes
      (dialog as unknown as { close: () => void }).close();
      flushSync();

      if (feedOpenMode !== 'tab') {
        offlineStore.queuedMutations.length = 0;
        setNavigatorOnline(true);
        navMocks.goto.mockRejectedValueOnce(new Error('Failed to fetch'));

        await unmount(mounted);
        mounted = null;

        mounted = mount(Layout, {
          target: env.container,
          props: {
            data: {
              sessionId: 'sess-1',
              userId: 'admin',
              feeds: [],
              feedCategories: [],
              pinnedSearches: [],
              savedSearches: [],
              globalSettings: {
                articleOpenMode: feedOpenMode,
                hideOnOpen: false,
              },
            },
            children,
          } as never,
        });
        flushSync();
        await tick();

        const onlineCardLink = env.document.querySelector<HTMLAnchorElement>(
          'a.article-card-link',
        );
        onlineCardLink!.click();

        const fallbackDialog = env.document.querySelector<HTMLElement>(
          'dialog[aria-labelledby="offline-article-title"]',
        );
        await vi.waitFor(() => {
          expect(navMocks.goto).toHaveBeenCalledTimes(1);
          expect(fallbackDialog?.hasAttribute('open')).toBe(true);
          expect(fallbackDialog?.textContent).toContain(
            'Full cached archive prose for offline reading',
          );
        });
        expect(offlineStore.queuedMutations).toContainEqual({
          scope: 'admin',
          articleId: `art-cached-${feedOpenMode}`,
          type: 'read',
        });
      }
    },
  );
});
