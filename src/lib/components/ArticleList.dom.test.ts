import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { clearSessionExpired, isSessionExpired } from '#lib/client/auth.ts';
import type { ArticleRankingReasons } from '#lib/article-ranking-reasons.ts';
import { READER_QUEUE_STORAGE_KEY } from '#lib/reader-queue.ts';
import { READER_TYPOGRAPHY_STORAGE_KEY } from '#lib/reader-typography.ts';
import {
  STREAM_DENSITY_STORAGE_KEY,
  writeStreamDensity,
} from '#lib/stream-density.ts';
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
  cacheArticles: vi.fn<(...args: unknown[]) => Promise<void>>(
    async () => undefined,
  ),
  clearSupersededOfflineMutations: vi.fn(async () => undefined),
  enqueueOfflineMutation: vi.fn<
    (...args: unknown[]) => Promise<Record<string, unknown>>
  >(async () => ({})),
  getCachedArticleById: vi.fn<
    (
      scope: string,
      articleId: string,
    ) => Promise<Record<string, unknown> | null>
  >(async () => null),
  getCachedArticles: vi.fn(async () => []),
  getCachedHistoryArticles: vi.fn(async () => []),
  getCachedOfflineGlobalSettings: vi.fn(() => undefined),
  hasSyntheticOfflineFallback: vi.fn(() => false),
  matchesOfflineVisibility: vi.fn(() => true),
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT: 'feed-me-maybe:private-data-cleared',
  reconcileArticlesWithOfflineState: vi.fn(
    async (
      _scope: string,
      items: unknown[],
      _options?: Record<string, unknown>,
    ) => items,
  ),
  reconcileMutedArticlesInCache: vi.fn<(...args: unknown[]) => Promise<void>>(
    async () => undefined,
  ),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/'),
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
vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/offline/index.ts', () => offlineMocks);

import ArticleList from './ArticleList.svelte';
import PullToRefresh from './PullToRefresh.svelte';
import {
  OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
  OFFLINE_SYNC_RECONCILED_EVENT,
} from '#lib/client/triage.ts';

function createStorageMock(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function dispatchPointerMouseEvent(
  env: DomTestEnv,
  target: Element,
  type: 'click' | 'auxclick' | 'mousedown',
  init: Partial<{
    button: number;
    detail: number;
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
  }> = {},
): MouseEvent {
  const event = Object.assign(
    new env.window.Event(type, {
      bubbles: true,
      cancelable: true,
    }),
    {
      button: 0,
      detail: 1,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      ...init,
    },
  ) as unknown as MouseEvent;
  target.dispatchEvent(event);
  flushSync();
  return event;
}

describe('ArticleList tab triage, b shortcut, overflow reader link, and normal click fallbacks', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let windowOpenMock: Mock<(...args: any[]) => any>;
  let sessionStorageMock: Storage;

  beforeEach(() => {
    env = setupDomTestEnv();
    navMocks.goto.mockReset();
    navMocks.goto.mockResolvedValue(undefined);
    navMocks.invalidate.mockReset();
    navMocks.invalidate.mockResolvedValue(undefined);
    navMocks.refreshAll.mockReset();
    navMocks.refreshAll.mockResolvedValue(undefined);
    csrfMocks.fetchWithCsrf.mockReset();
    csrfMocks.fetchWithCsrf.mockResolvedValue(Response.json({ success: true }));
    offlineMocks.applyMutationsToCachedArticles.mockReset();
    offlineMocks.applyMutationsToCachedArticles.mockResolvedValue(undefined);
    offlineMocks.applyMutationToCachedArticle.mockReset();
    offlineMocks.applyMutationToCachedArticle.mockResolvedValue(undefined);
    offlineMocks.cacheArticles.mockReset();
    offlineMocks.cacheArticles.mockResolvedValue(undefined);
    offlineMocks.enqueueOfflineMutation.mockReset();
    offlineMocks.enqueueOfflineMutation.mockResolvedValue({});
    offlineMocks.getCachedArticleById.mockReset();
    offlineMocks.getCachedArticleById.mockResolvedValue(null);

    windowOpenMock = vi.fn();
    sessionStorageMock = createStorageMock();
    class MockIntersectionObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    Object.assign(env.window, {
      IntersectionObserver: MockIntersectionObserver,
      open: windowOpenMock,
      sessionStorage: sessionStorageMock,
      getSelection: () => ({
        isCollapsed: true,
        rangeCount: 0,
        toString: () => '',
      }),
    });
    const htmlElProto = env.window.HTMLElement.prototype as {
      scrollIntoView?: () => void;
    };
    if (!htmlElProto.scrollIntoView) {
      htmlElProto.scrollIntoView = () => undefined;
    }
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        userAgent: 'Linkedom',
        platform: 'Linux x86_64',
        onLine: true,
      },
    });

    const detailsProto = (
      (env.window as unknown as { HTMLDetailsElement?: { prototype: object } })
        .HTMLDetailsElement ?? env.window.HTMLElement
    ).prototype as { open?: boolean };
    if (!Object.getOwnPropertyDescriptor(detailsProto, 'open')) {
      Object.defineProperty(detailsProto, 'open', {
        configurable: true,
        get(this: Element) {
          return this.hasAttribute('open');
        },
        set(this: Element, value: boolean) {
          if (value) {
            this.setAttribute('open', '');
          } else {
            this.removeAttribute('open');
          }
        },
      });
    }

    pageState.page.url = new URL('http://localhost/');
    pageState.page.data = {
      sessionId: 'sess-1',
      userId: 'admin',
      feeds: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      globalSettings: {
        articleOpenMode: 'tab',
        hideOnOpen: false,
      },
    };
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    env.cleanup();
  });

  describe('Ranking signals', () => {
    const article = {
      id: 'feed/1',
      title: 'Kernel notes',
      url: 'https://example.com/story',
    };
    const reasons: ArticleRankingReasons = {
      freshness: 'new',
      feedback: ['liked', 'saved'],
      preferences: [
        {
          id: 'topic+a/b',
          type: 'Topic',
          label: 'Kernel',
          polarity: 'positive',
        },
        {
          id: 'phrase',
          type: 'Title Phrase',
          label: 'Daily',
          polarity: 'negative',
        },
      ],
      recentTerms: ['Linux', 'Rust'],
      hasArticleAnalysis: true,
      pending: true,
    };

    function mountMenu(shortcuts?: ShortcutShellContext) {
      mounted = mount(ArticleList, {
        target: env.container,
        context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shortcuts]]),
        props: {
          articles: [article, { ...article, id: 'local', local_only: true }],
          showInfiniteScroll: false,
        },
      });
      flushSync();
      const menu = env.container.querySelector<HTMLDetailsElement>(
        '[data-article-overflow]',
      )!;
      menu.open = true;
      menu.dispatchEvent(new Event('toggle'));
      flushSync();
      return menu;
    }

    function press(key: string, shiftKey = false) {
      const event = new KeyboardEvent('keydown', {
        key,
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      env.document.activeElement!.dispatchEvent(event);
      flushSync();
      expect(event.defaultPrevented).toBe(true);
    }

    it('loads only on request, links to Memory and traps focus without opening or triaging the article', async () => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json(reasons));
      vi.stubGlobal('fetch', request);
      let shortcuts: ShortcutViewRegistration | undefined;
      const menu = mountMenu({
        registerViewHandler(handler) {
          shortcuts = handler;
          return () => {
            shortcuts = undefined;
          };
        },
        focusMainContent: vi.fn(),
      });
      expect(request).not.toHaveBeenCalled();
      expect(env.container.querySelector('[role="dialog"]')).toBeNull();
      const action = menu.querySelector<HTMLButtonElement>(
        '[aria-label="Ranking signals for Kernel notes"]',
      )!;
      expect(action.getAttribute('aria-haspopup')).toBe('dialog');
      action.focus();
      action.click();
      await tick();
      expect(menu.open).toBe(false);
      expect(request).toHaveBeenCalledExactlyOnceWith(
        '/api/articles/feed%2F1/ranking-reasons',
        expect.objectContaining({
          credentials: 'same-origin',
          cache: 'no-store',
        }),
      );
      const dialog = env.container.querySelector<HTMLElement>(
        '[role="dialog"][aria-modal="true"]',
      )!;
      await vi.waitFor(() =>
        expect(dialog.textContent).toContain('Can raise rank'),
      );
      expect(dialog.textContent).toContain('Can lower rank');
      expect(dialog.textContent).toContain('Published in the last 24 hours');
      expect(dialog.textContent).toContain('Liked · Saved');
      expect(dialog.textContent).toContain('Linux · Rust');
      expect(dialog.textContent).toContain('Article analysis');
      expect(dialog.textContent).toContain('order may take time');
      const links = dialog.querySelectorAll('a');
      expect(Array.from(links, (a) => a.getAttribute('href'))).toEqual([
        '/settings/memory?pref=topic%2Ba%2Fb',
        '/settings/memory?pref=phrase',
        '/settings/memory#reading-interest-mode',
      ]);
      expect(links[0].textContent).toContain('Topic · Kernel');
      const close = dialog.querySelector('[aria-label="Close"]');
      expect(env.document.activeElement).toBe(dialog);
      expect(
        shortcuts?.onShortcut?.({
          key: 's',
          target: dialog,
          preventDefault: vi.fn(),
        }),
      ).toBe(false);
      press('Tab', true);
      expect(env.document.activeElement).toBe(links[2]);
      press('Tab');
      expect(env.document.activeElement).toBe(close);
      press('Escape');
      expect(dialog.isConnected).toBe(false);
      expect(env.document.activeElement).toBe(menu.querySelector('summary'));
      expect(navMocks.goto).not.toHaveBeenCalled();
      expect(windowOpenMock).not.toHaveBeenCalled();
      expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();
      expect(offlineMocks.enqueueOfflineMutation).not.toHaveBeenCalled();
    });

    it('shows an undated story without matched preferences or cached analysis', async () => {
      const result: ArticleRankingReasons = {
        freshness: 'undated',
        feedback: [],
        preferences: [],
        recentTerms: [],
        hasArticleAnalysis: false,
        pending: false,
      };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(result)));
      mountMenu()
        .querySelector<HTMLButtonElement>('[aria-label^="Ranking signals"]')!
        .click();
      await tick();
      const dialog =
        env.container.querySelector<HTMLElement>('[role="dialog"]')!;
      await vi.waitFor(() =>
        expect(dialog.textContent).toContain('No matching preferences.'),
      );
      expect(dialog.textContent).toContain('Publication date unknown');
      expect(dialog.textContent).not.toContain('Article analysis');
      expect(dialog.textContent).not.toContain('Recent interests');
      expect(dialog.textContent).not.toContain('order may take time');
      expect(dialog.querySelector('a')).toBeNull();
    });

    it('returns focus to the dialog on retry and cancels the request on close', async () => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockImplementationOnce(
          (_, init) =>
            new Promise((_, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => reject(init.signal?.reason),
                { once: true },
              );
            }),
        );
      vi.stubGlobal('fetch', request);
      const menu = mountMenu();
      menu
        .querySelector<HTMLButtonElement>('[aria-label^="Ranking signals"]')!
        .click();
      await tick();
      const dialog =
        env.container.querySelector<HTMLElement>('[role="dialog"]')!;
      await vi.waitFor(() => expect(dialog.textContent).toContain('Retry'));
      const retry = dialog.querySelector<HTMLButtonElement>(
        '[role="alert"] button',
      )!;
      retry.focus();
      retry.click();
      await tick();
      expect(env.document.activeElement).toBe(dialog);
      expect(dialog.textContent).toContain('Loading ranking signals');
      expect(request).toHaveBeenCalledTimes(2);
      const signal = request.mock.calls[1][1]?.signal;
      expect(signal?.aborted).toBe(false);
      dialog.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
      await tick();
      expect(signal?.aborted).toBe(true);
      expect(env.document.activeElement).toBe(menu.querySelector('summary'));
    });

    it('omits the action for local-only articles and when offline', async () => {
      mountMenu();
      const actions = () =>
        env.container.querySelectorAll(
          '[data-article-overflow] [aria-label^="Ranking signals"]',
        );
      expect(actions()).toHaveLength(1);
      vi.stubGlobal('navigator', { onLine: false });
      env.window.dispatchEvent(new Event('offline'));
      await tick();
      expect(actions()).toHaveLength(0);
    });
  });

  it('tracks modified and middle clicks on tab-mode links and card bodies while routing unmodified clicks through the normal openArticle path and rolling back failed online removals', async () => {
    const articles = [
      {
        id: 'art-tab-1',
        url: 'https://publisher.example.com/story-1',
        title: 'Tab Story One',
        summary: '<p>Summary paragraph one.</p>',
        feed_title: 'Systems Daily',
        feed_open_mode: 'tab',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'art-tab-2',
        url: 'https://publisher.example.com/story-2',
        title: 'Tab Story Two',
        summary: '<p>Summary paragraph two.</p>',
        feed_title: 'Systems Daily',
        feed_open_mode: 'tab',
        read: false,
        saved: false,
        hidden: false,
      },
    ];

    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles,
        showInfiniteScroll: false,
      },
    });
    flushSync();

    const firstLink = env.container.querySelector(
      '#article-art-tab-1 a.article-card-link',
    ) as HTMLAnchorElement;
    expect(firstLink).toBeTruthy();
    expect(firstLink.getAttribute('href')).toBe(
      'https://publisher.example.com/story-1',
    );
    expect(firstLink.getAttribute('target')).toBe('_blank');

    // Modified primary click on a.article-card-link allows native new-tab click (defaultPrevented === false) and records idempotent open
    const cmdClick = dispatchPointerMouseEvent(env, firstLink, 'click', {
      button: 0,
      metaKey: true,
    });
    expect(cmdClick.defaultPrevented).toBe(false);
    expect(windowOpenMock).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    });
    const [, firstReqInit] = csrfMocks.fetchWithCsrf.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(String(firstReqInit.body))).toMatchObject({
      articleId: 'art-tab-1',
      type: 'open',
      hideOnOpen: false,
    });

    // Middle auxclick on .article-card-body opens external tab via window.open and records open
    const secondBody = env.container.querySelector(
      '#article-art-tab-2 .article-card-body',
    ) as HTMLElement;
    const middleBodyClick = dispatchPointerMouseEvent(
      env,
      secondBody,
      'auxclick',
      { button: 1 },
    );
    expect(middleBodyClick.defaultPrevented).toBe(true);
    expect(windowOpenMock).toHaveBeenCalledWith(
      'https://publisher.example.com/story-2',
      '_blank',
      'noopener,noreferrer',
    );
    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    });

    // Right click and Alt click do not record open
    dispatchPointerMouseEvent(env, firstLink, 'auxclick', { button: 2 });
    dispatchPointerMouseEvent(env, firstLink, 'click', {
      button: 0,
      altKey: true,
    });
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(2);

    // Unmodified primary click on a.article-card-link uses openArticle normal click path,
    // and if online open drops with 503 while hideOnOpen=true, queues idempotent open in outbox without leaving removedFromPage skewed
    windowOpenMock.mockClear();
    pageState.page.data.globalSettings = {
      articleOpenMode: 'tab',
      hideOnOpen: true,
    };
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response('Unavailable', { status: 503 }),
    );

    const normalClick = dispatchPointerMouseEvent(env, firstLink, 'click', {
      button: 0,
    });
    expect(normalClick.defaultPrevented).toBe(true);
    expect(windowOpenMock).toHaveBeenCalledWith(
      'https://publisher.example.com/story-1',
      '_blank',
      'noopener,noreferrer',
    );
    await vi.waitFor(() => {
      expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledWith(
        'admin',
        expect.objectContaining({
          articleId: 'art-tab-1',
          type: 'open',
          hideOnOpen: true,
        }),
      );
    });
  });

  it('supports b background-tab shortcut (with window.open fallback) and Open in reader overflow normal vs modified click fallback, plus app-mode offline modal fallback', async () => {
    let registeredShortcut:
      ((event: ShortcutKeyEvent) => boolean | void) | undefined;
    const shortcutShell: ShortcutShellContext = {
      registerViewHandler: (handler) => {
        registeredShortcut = handler.onShortcut;
        return () => {
          registeredShortcut = undefined;
        };
      },
      focusMainContent: () => undefined,
    };
    const openCachedArticle = vi.fn(async () => undefined);

    mounted = mount(ArticleList, {
      target: env.container,
      context: new Map<unknown, unknown>([
        [SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell],
        ['openCachedArticle', openCachedArticle],
      ]),
      props: {
        articles: [
          {
            id: 'art-tab-reader',
            url: 'https://publisher.example.com/deep-dive',
            title: 'Deep Dive Story',
            feed_title: 'Kernel Notes',
            feed_open_mode: 'tab',
            read: false,
            saved: false,
            hidden: false,
          },
        ],
        showInfiniteScroll: false,
      },
    });
    flushSync();

    const cardLink = env.container.querySelector(
      '#article-art-tab-reader a.article-card-link',
    ) as HTMLAnchorElement;
    cardLink.focus();
    cardLink.dispatchEvent(new env.window.Event('focusin', { bubbles: true }));
    flushSync();

    // 1. Pressing `b` dispatches synthetic Ctrl+click on a temporary _blank anchor; when cancelled, falls back to window.open
    let syntheticAnchorClicks = 0;
    const cancelSyntheticClick = (ev: Event) => {
      const target = ev.target as Element | null;
      if (
        target?.tagName?.toLowerCase() === 'a' &&
        !target.classList.contains('article-card-link')
      ) {
        syntheticAnchorClicks += 1;
        ev.preventDefault();
      }
    };
    env.document.body.addEventListener('click', cancelSyntheticClick);
    try {
      const handled = registeredShortcut?.({
        key: 'b',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        repeat: false,
        isComposing: false,
        defaultPrevented: false,
        target: cardLink,
        preventDefault: vi.fn(),
      });
      expect(handled).toBe(true);
      expect(syntheticAnchorClicks).toBe(1);
      expect(windowOpenMock).toHaveBeenCalledWith(
        'https://publisher.example.com/deep-dive',
        '_blank',
        'noopener,noreferrer',
      );
      await vi.waitFor(() => {
        expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
      });
    } finally {
      env.document.body.removeEventListener('click', cancelSyntheticClick);
    }

    // 2. Overflow menu `Open in reader`: modified click writes queue and falls back to normal <a href> new-tab navigation
    const details = env.container.querySelector(
      '#article-art-tab-reader [data-article-overflow]',
    ) as HTMLDetailsElement;
    details.open = true;
    details.dispatchEvent(new env.window.Event('toggle'));
    flushSync();

    const readerOverflowLink = details.querySelector(
      'a[aria-label="Open in reader Deep Dive Story"]',
    ) as HTMLAnchorElement;
    expect(readerOverflowLink).toBeTruthy();
    expect(readerOverflowLink.getAttribute('href')).toContain(
      '/articles/art-tab-reader?mode=app',
    );

    const modifiedReaderClick = dispatchPointerMouseEvent(
      env,
      readerOverflowLink,
      'click',
      { button: 0, ctrlKey: true },
    );
    expect(modifiedReaderClick.defaultPrevented).toBe(false);
    expect(details.open).toBe(false);
    expect(navMocks.goto).not.toHaveBeenCalled();
    expect(sessionStorageMock.getItem(READER_QUEUE_STORAGE_KEY)).toContain(
      'art-tab-reader',
    );

    // 3. Unmodified primary click on `Open in reader` routes through openArticle({ modeOverride: 'app' }),
    //    and if goto rejects (e.g. sudden offline drop), falls back to openCachedArticle modal + enqueues open
    details.open = true;
    details.dispatchEvent(new env.window.Event('toggle'));
    flushSync();
    navMocks.goto.mockRejectedValueOnce(new Error('Offline navigation failed'));

    const normalReaderClick = dispatchPointerMouseEvent(
      env,
      readerOverflowLink,
      'click',
      { button: 0 },
    );
    expect(normalReaderClick.defaultPrevented).toBe(true);
    expect(details.open).toBe(false);
    await tick();
    await vi.waitFor(() => {
      expect(navMocks.goto).toHaveBeenCalledWith(
        expect.stringContaining('/articles/art-tab-reader?mode=app'),
      );
      expect(openCachedArticle).toHaveBeenCalledTimes(1);
      expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledWith(
        'admin',
        expect.objectContaining({
          articleId: 'art-tab-reader',
          type: 'open',
          hideOnOpen: false,
        }),
      );
    });
  });

  it('renders Hide on hide_on_open read cards in /search?q=is:read, keeps saved or liked cards mounted, and renders Restore on /search?q=is:hidden', async () => {
    const { matchesSearchStateFilters } = await import('#lib/client/triage.ts');
    const { parseSearchQuery } = await import('#lib/search-query.ts');

    pageState.page.url = new URL('http://localhost/search?q=is%3Aread');
    const readFilters = parseSearchQuery('is:read').filters;

    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: [
          {
            id: 'search-open-hidden-save',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: 'Auto-Hidden Read Story To Save',
            url: 'https://publisher.example.com/open-hidden-save',
            read: true,
            read_at: 1_700_000_002_000,
            saved: false,
            hidden: true,
            hide_on_open: true,
            thumbs_up: false,
            thumbs_down: false,
            rejected: false,
          },
          {
            id: 'search-open-hidden-like',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: 'Auto-Hidden Read Story To Like',
            url: 'https://publisher.example.com/open-hidden-like',
            read: true,
            read_at: 1_700_000_001_000,
            saved: false,
            hidden: true,
            hide_on_open: true,
            thumbs_up: false,
            thumbs_down: false,
            rejected: false,
          },
        ],
        showInfiniteScroll: false,
        loadMoreSearchParams: { q: 'is:read' },
        matchesArticleFilter: (article: Record<string, unknown>) =>
          matchesSearchStateFilters(article as never, readFilters),
      },
    });
    flushSync();

    const saveCard = env.container.querySelector(
      '#article-search-open-hidden-save',
    )!;
    const likeCard = env.container.querySelector(
      '#article-search-open-hidden-like',
    )!;
    expect(saveCard).toBeTruthy();
    expect(likeCard).toBeTruthy();

    // Pure hide_on_open read cards in /search?q=is:read offer Hide (not Restore)
    expect(
      saveCard.querySelector(
        'button[aria-label="Hide Auto-Hidden Read Story To Save"]',
      ),
    ).toBeTruthy();
    expect(
      saveCard.querySelector(
        'button[aria-label="Restore Auto-Hidden Read Story To Save"]',
      ),
    ).toBeNull();

    // Saving a hide_on_open read card keeps it mounted in /search?q=is:read
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-search-save',
        changes: [
          {
            changed: true,
            after: {
              read: true,
              saved: true,
              hidden: true,
              thumbsUp: false,
              thumbsDown: false,
            },
          },
        ],
      }),
    );
    const saveBtn = saveCard.querySelector(
      'button[aria-label="Save Auto-Hidden Read Story To Save"]',
    ) as HTMLButtonElement;
    expect(saveBtn).toBeTruthy();
    saveBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"action":"save"'),
        }),
      );
    });
    await tick();
    flushSync();
    expect(
      env.container.querySelector('#article-search-open-hidden-save'),
    ).toBeTruthy();

    // Liking a hide_on_open read card also keeps it mounted in /search?q=is:read
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-search-like',
        changes: [
          {
            changed: true,
            after: {
              read: true,
              saved: false,
              hidden: false,
              thumbsUp: true,
              thumbsDown: false,
            },
          },
        ],
      }),
    );
    const likeBtn = likeCard.querySelector(
      'button[aria-label="Like Auto-Hidden Read Story To Like"]',
    ) as HTMLButtonElement;
    expect(likeBtn).toBeTruthy();
    likeBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"action":"thumbs_up"'),
        }),
      );
    });
    await tick();
    flushSync();
    expect(
      env.container.querySelector('#article-search-open-hidden-like'),
    ).toBeTruthy();

    // Explicit /search?q=is:hidden continues rendering Restore on hidden cards
    await unmount(mounted);
    mounted = null;
    env.container.innerHTML = '';
    pageState.page.url = new URL('http://localhost/search?q=is%3Ahidden');
    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: [
          {
            id: 'search-explicit-hidden',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: 'Auto-Hidden In Hidden Search',
            url: 'https://publisher.example.com/explicit-hidden',
            read: true,
            saved: false,
            hidden: true,
            hide_on_open: true,
            thumbs_up: false,
            thumbs_down: false,
            rejected: false,
          },
        ],
        keepHiddenCards: true,
        showInfiniteScroll: false,
        loadMoreSearchParams: { q: 'is:hidden' },
      },
    });
    flushSync();

    const explicitHiddenCard = env.container.querySelector(
      '#article-search-explicit-hidden',
    )!;
    expect(
      explicitHiddenCard.querySelector(
        'button[aria-label="Restore Auto-Hidden In Hidden Search"]',
      ),
    ).toBeTruthy();
    expect(
      explicitHiddenCard.querySelector(
        'button[aria-label="Hide Auto-Hidden In Hidden Search"]',
      ),
    ).toBeNull();
  });

  it('toggles boost cards to unthumbs_up on repeat clicks and l shortcuts without aria-pressed, keeps previously liked auto-hidden cards hidden on unlike, and forwards pre-boost snapshots offline', async () => {
    let registeredShortcut:
      ((event: ShortcutKeyEvent) => boolean | void) | undefined;
    const shortcutShell: ShortcutShellContext = {
      registerViewHandler: (handler) => {
        registeredShortcut = handler.onShortcut;
        return () => {
          registeredShortcut = undefined;
        };
      },
      focusMainContent: () => undefined,
    };

    mounted = mount(ArticleList, {
      target: env.container,
      context: new Map<unknown, unknown>([
        [SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell],
      ]),
      props: {
        articles: [
          {
            id: 'boost-toggle-card',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: 'Model Hidden Candidate',
            url: 'https://publisher.example.com/model-hidden',
            read: false,
            saved: false,
            hidden: true,
            hide_reason: 'preference_model',
            thumbs_up: false,
            boosted: false,
            thumbs_down: false,
            rejected: false,
          },
          {
            id: 'boost-liked-hidden',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: 'Previously Liked Auto Hidden',
            url: 'https://publisher.example.com/liked-hidden',
            read: false,
            saved: false,
            hidden: true,
            hide_reason: 'preference_model',
            thumbs_up: true,
            boosted: false,
            thumbs_down: false,
            rejected: false,
          },
        ],
        feedbackMode: 'boost',
        keepHiddenCards: true,
        showInfiniteScroll: false,
      },
    });
    flushSync();

    const boostButton = env.container.querySelector(
      '#article-boost-toggle-card button[aria-label="Keep & boost Model Hidden Candidate"]',
    ) as HTMLButtonElement;
    expect(boostButton).toBeTruthy();
    expect(boostButton.hasAttribute('aria-pressed')).toBe(false);

    // 1. First click sends boost; second click toggles active boost card to unthumbs_up without aria-pressed
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-boost-1',
        changes: [
          {
            changed: true,
            after: {
              read: false,
              saved: false,
              hidden: false,
              thumbsUp: true,
              boosted: true,
              thumbsDown: false,
            },
          },
        ],
      }),
    );
    boostButton.click();
    flushSync();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"action":"boost"'),
        }),
      );
      flushSync();
      expect(boostButton.getAttribute('aria-disabled')).not.toBe('true');
    });
    expect(boostButton.hasAttribute('aria-pressed')).toBe(false);

    csrfMocks.fetchWithCsrf.mockClear();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-unboost-1',
        changes: [
          {
            changed: true,
            after: {
              read: false,
              saved: false,
              hidden: false,
              thumbsUp: false,
              boosted: false,
              thumbsDown: false,
            },
          },
        ],
      }),
    );
    boostButton.click();
    flushSync();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"action":"unthumbs_up"'),
        }),
      );
      flushSync();
      expect(boostButton.getAttribute('aria-disabled')).not.toBe('true');
    });
    expect(boostButton.hasAttribute('aria-pressed')).toBe(false);

    // 2. Keyboard shortcut `l` boosts when unliked and toggles to `unthumbs_up` when repeated
    const firstLink = env.container.querySelector(
      '#article-boost-toggle-card a.article-card-link',
    ) as HTMLAnchorElement;
    firstLink.focus();
    firstLink.dispatchEvent(new env.window.Event('focusin', { bubbles: true }));
    flushSync();

    csrfMocks.fetchWithCsrf.mockClear();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-boost-key',
        changes: [
          {
            changed: true,
            after: {
              read: false,
              saved: false,
              hidden: false,
              thumbsUp: false,
              boosted: true,
              thumbsDown: false,
            },
          },
        ],
      }),
    );
    expect(
      registeredShortcut?.({
        key: 'l',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        repeat: false,
        isComposing: false,
        defaultPrevented: false,
        target: firstLink,
        preventDefault: vi.fn(),
      }),
    ).toBe(true);

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({
          body: expect.stringContaining('"action":"boost"'),
        }),
      );
      flushSync();
      expect(boostButton.getAttribute('aria-disabled')).not.toBe('true');
    });

    csrfMocks.fetchWithCsrf.mockClear();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-unboost-key',
        changes: [
          {
            changed: true,
            after: {
              read: false,
              saved: false,
              hidden: false,
              thumbsUp: false,
              boosted: false,
              thumbsDown: false,
            },
          },
        ],
      }),
    );
    expect(
      registeredShortcut?.({
        key: 'l',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        repeat: false,
        isComposing: false,
        defaultPrevented: false,
        target: firstLink,
        preventDefault: vi.fn(),
      }),
    ).toBe(true);

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({
          body: expect.stringContaining('"action":"unthumbs_up"'),
        }),
      );
      flushSync();
      expect(boostButton.getAttribute('aria-disabled')).not.toBe('true');
    });

    // 3. Unliking a previously liked auto-hidden card clears thumbs_up while keeping hidden=true (even when keepHiddenCards=false)
    await unmount(mounted);
    mounted = null;
    env.container.innerHTML = '';

    const reactiveArticles = [
      {
        id: 'boost-liked-hidden',
        feed_id: 'feed-1',
        feed_title: 'Systems Weekly',
        title: 'Previously Liked Auto Hidden',
        url: 'https://publisher.example.com/liked-hidden',
        read: false,
        saved: false,
        hidden: true,
        hide_reason: 'preference_model' as const,
        thumbs_up: true,
        boosted: false,
        thumbs_down: false,
        rejected: false,
      },
      {
        id: 'offline-boost-uncached',
        feed_id: 'feed-1',
        feed_title: 'Systems Weekly',
        title: 'Offline Uncached Hidden Story',
        url: 'https://publisher.example.com/offline-boost',
        read: false,
        saved: false,
        hidden: true,
        hide_reason: 'preference_model' as const,
        thumbs_up: false,
        boosted: false,
        thumbs_down: true,
        rejected: true,
      },
    ];

    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: reactiveArticles,
        feedbackMode: 'boost',
        showInfiniteScroll: false,
      },
    });
    flushSync();

    csrfMocks.fetchWithCsrf.mockClear();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-unlike-hidden',
        changes: [
          {
            changed: true,
            after: {
              read: false,
              saved: false,
              hidden: true,
              thumbsUp: false,
              boosted: false,
              thumbsDown: false,
            },
          },
        ],
      }),
    );

    const likedHiddenBtn = env.container.querySelector(
      '#article-boost-liked-hidden button[aria-label="Keep & boost Previously Liked Auto Hidden"]',
    ) as HTMLButtonElement;
    likedHiddenBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({
          body: expect.stringContaining('"action":"unthumbs_up"'),
        }),
      );
      flushSync();
      expect(likedHiddenBtn.disabled).toBe(false);
    });
    await tick();
    flushSync();
    expect(
      env.container.querySelector('#article-boost-liked-hidden'),
    ).toBeTruthy();
    expect(likedHiddenBtn.querySelector('svg')?.getAttribute('fill')).toBe(
      'none',
    );

    // 4. Offline boost forwards pre-mutation baseline snapshot to enqueueOfflineMutation without persisting optimistic boost flags via cacheArticles
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        userAgent: 'Linkedom',
        platform: 'Linux x86_64',
        onLine: false,
      },
    });
    offlineMocks.cacheArticles.mockClear();
    offlineMocks.enqueueOfflineMutation.mockClear();

    const offlineBoostBtn = env.container.querySelector(
      '#article-offline-boost-uncached button[aria-label="Keep & boost Offline Uncached Hidden Story"]',
    ) as HTMLButtonElement;
    offlineBoostBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledWith(
        'admin',
        expect.objectContaining({
          articleId: 'offline-boost-uncached',
          type: 'boost',
          articleSnapshot: expect.objectContaining({
            id: 'offline-boost-uncached',
            hidden: true,
            hide_reason: 'preference_model',
            thumbs_down: true,
            rejected: true,
            thumbs_up: false,
            boosted: false,
          }),
        }),
      );
    });
    expect(offlineMocks.cacheArticles).not.toHaveBeenCalled();
  });

  it('keeps focus on sentinelEl off BODY when removing the 25th card with hasMore=true and focuses the first page-2 .article-card-link on load completion', async () => {
    pageState.page.url = new URL('http://localhost/saved');
    Object.defineProperty(env.window, 'location', {
      value: new URL('http://localhost/saved'),
      configurable: true,
    });
    const mainEl = env.document.createElement('main');
    mainEl.id = 'main-content';
    Object.defineProperty(mainEl, 'scrollTop', {
      value: 0,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(mainEl, 'clientHeight', {
      value: 800,
      configurable: true,
    });
    Object.defineProperty(mainEl, 'scrollHeight', {
      value: 600,
      configurable: true,
    });
    env.container.appendChild(mainEl);

    let resolvePage2Fetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvePage2Fetch = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    csrfMocks.fetchWithCsrf.mockImplementation(async () =>
      Response.json({
        operationId: 'op-unsave-25',
        changes: [
          {
            changed: true,
            after: {
              read: false,
              saved: false,
              hidden: false,
              thumbsUp: false,
              thumbsDown: false,
            },
          },
        ],
      }),
    );

    // Simulate the 25th (final loaded page-1) card remaining on screen while hasMore is true
    mounted = mount(ArticleList, {
      target: mainEl,
      props: {
        articles: [
          {
            id: 'card-25',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: '25th Saved Story',
            url: 'https://publisher.example.com/25',
            read: false,
            saved: true,
            hidden: false,
          },
        ],
        savedOnly: true,
        initialPage: 1,
        totalPages: 2,
        initialHasMore: true,
        initialNextCursor: 'cursor-page-2',
        showInfiniteScroll: true,
        loadMoreSearchParams: { saved: '1', snapshotAt: '1700000000000' },
      },
    });
    flushSync();

    const unsaveBtn = mainEl.querySelector(
      'button[aria-label="Save 25th Saved Story"][aria-pressed="true"]',
    ) as HTMLButtonElement;
    expect(unsaveBtn).toBeTruthy();
    unsaveBtn.focus();
    expect(env.document.activeElement).toBe(unsaveBtn);

    unsaveBtn.click();
    flushSync();
    await tick();

    // Immediately after card-25 unmounts, focus moves to sentinelEl (never BODY) with polite status text
    expect(env.document.activeElement).not.toBe(env.document.body);
    const activeSentinel = env.document.activeElement as HTMLElement;
    expect(activeSentinel.getAttribute('role')).toBe('status');
    expect(activeSentinel.getAttribute('aria-live')).toBe('polite');
    expect(activeSentinel.getAttribute('tabindex')).toBe('-1');
    expect(activeSentinel.textContent).toContain('Loading more articles...');

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    expect(env.document.activeElement).toBe(activeSentinel);

    resolvePage2Fetch(
      Response.json({
        articles: [
          {
            id: 'page2-card-1',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: 'First Page 2 Saved Story',
            url: 'https://publisher.example.com/26',
            read: false,
            saved: true,
            hidden: false,
          },
          {
            id: 'page2-card-2',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: 'Second Page 2 Saved Story',
            url: 'https://publisher.example.com/27',
            read: false,
            saved: true,
            hidden: false,
          },
        ],
        page: 2,
        hasMore: false,
        nextCursor: null,
      }),
    );

    await vi.waitFor(() => {
      const firstPage2Link = mainEl.querySelector(
        '#article-page2-card-1 a.article-card-link',
      );
      expect(firstPage2Link).toBeTruthy();
      expect(env.document.activeElement).toBe(firstPage2Link);
    });

    // Also verify when automatic loadMore fails after removing the final card, focus moves to PaginationControl Retry button
    await unmount(mounted);
    mounted = null;
    mainEl.innerHTML = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Server error', { status: 500 })),
    );

    mounted = mount(ArticleList, {
      target: mainEl,
      props: {
        articles: [
          {
            id: 'card-fail-25',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: '25th Story Before Failure',
            url: 'https://publisher.example.com/fail-25',
            read: false,
            saved: true,
            hidden: false,
          },
        ],
        savedOnly: true,
        initialPage: 1,
        totalPages: 2,
        initialHasMore: true,
        initialNextCursor: 'cursor-page-2-fail',
        showInfiniteScroll: true,
        loadMoreSearchParams: { saved: '1', snapshotAt: '1700000000000' },
      },
    });
    flushSync();

    const failUnsaveBtn = mainEl.querySelector(
      'button[aria-label="Save 25th Story Before Failure"][aria-pressed="true"]',
    ) as HTMLButtonElement;
    failUnsaveBtn.focus();
    failUnsaveBtn.click();
    flushSync();

    await vi.waitFor(() => {
      const retryBtn = Array.from(mainEl.querySelectorAll('button')).find(
        (btn) => btn.textContent?.includes('Retry'),
      );
      expect(retryBtn).toBeTruthy();
      expect(env.document.activeElement).toBe(retryBtn);
    });
  });

  it('exposes a named region on emptyState, focuses its CTA first when rendered, and restores card title focus on HTTP 500 rollback or toast Undo without stealing external focus', async () => {
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    pageState.page.url = new URL('http://localhost/inbox');
    const headerButton = env.document.createElement('button');
    headerButton.type = 'button';
    headerButton.textContent = 'Sidebar Nav Control';
    env.container.appendChild(headerButton);

    const mainEl = env.document.createElement('main');
    mainEl.id = 'main-content';
    env.container.appendChild(mainEl);

    // 1. When emptyCtaHref is rendered, removing sole card focuses CTA inside named emptyState region, and HTTP 500 restores .article-card-link focus
    let rejectTriage!: (err: Error) => void;
    csrfMocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectTriage = reject;
        }),
    );

    mounted = mount(ArticleList, {
      target: mainEl,
      props: {
        articles: [
          {
            id: 'solo-inbox-1',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: 'Sole Inbox Story',
            url: 'https://publisher.example.com/solo-1',
            read: false,
            saved: false,
            hidden: false,
          },
        ],
        unreadOnly: true,
        initialHasMore: false,
        showInfiniteScroll: false,
        emptyTitle: 'Inbox caught up',
        emptyMessage: 'Everything unread has been triaged.',
        emptyCtaHref: '/feeds',
        emptyCtaLabel: 'Manage feeds',
      },
    });
    flushSync();

    const hideBtn = mainEl.querySelector(
      'button[aria-label="Hide Sole Inbox Story"]',
    ) as HTMLButtonElement;
    hideBtn.focus();
    hideBtn.click();
    flushSync();
    await tick();

    const emptyRegion = mainEl.querySelector(
      '[role="region"]',
    ) as HTMLElement | null;
    expect(emptyRegion).toBeTruthy();
    const labelId = emptyRegion!.getAttribute('aria-labelledby');
    expect(labelId).toBeTruthy();
    expect(env.document.getElementById(labelId!)?.textContent?.trim()).toBe(
      'Inbox caught up',
    );
    const ctaLink = emptyRegion!.querySelector(
      'a[href="/feeds"]',
    ) as HTMLAnchorElement;
    expect(ctaLink).toBeTruthy();
    expect(env.document.activeElement).toBe(ctaLink);

    // Trigger HTTP 500 / network failure rollback -> focus returns to restored card title link
    rejectTriage(new Error('HTTP 500'));
    await vi.waitFor(() => {
      const restoredLink = mainEl.querySelector(
        '#article-solo-inbox-1 a.article-card-link',
      );
      expect(restoredLink).toBeTruthy();
      expect(env.document.activeElement).toBe(restoredLink);
    });

    // Verify rollback NEVER steals focus if user tabbed to sidebar/header control while request was in flight
    let rejectSecondTriage!: (err: Error) => void;
    csrfMocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectSecondTriage = reject;
        }),
    );
    const hideBtnAgain = mainEl.querySelector(
      'button[aria-label="Hide Sole Inbox Story"]',
    ) as HTMLButtonElement;
    hideBtnAgain.focus();
    hideBtnAgain.click();
    flushSync();
    await tick();
    headerButton.focus();
    expect(env.document.activeElement).toBe(headerButton);

    rejectSecondTriage(new Error('HTTP 500'));
    await vi.waitFor(() => {
      expect(mainEl.querySelector('#article-solo-inbox-1')).toBeTruthy();
    });
    await tick();
    expect(env.document.activeElement).toBe(headerButton);

    await unmount(mounted);
    mounted = null;
    mainEl.innerHTML = '';
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }

    // 2. When emptyCtaHref={null} (/saved or /history), emptyState itself receives focus, and toast Undo restores .article-card-link focus
    pageState.page.url = new URL('http://localhost/saved');
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-unsave-solo',
          changes: [
            {
              changed: true,
              after: {
                read: false,
                saved: false,
                hidden: false,
                thumbsUp: false,
                thumbsDown: false,
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: ['solo-saved-1'],
          conflicts: [],
          serverRevision: 20,
        }),
      );

    mounted = mount(ArticleList, {
      target: mainEl,
      props: {
        articles: [
          {
            id: 'solo-saved-1',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: 'Sole Saved Story',
            url: 'https://publisher.example.com/solo-saved',
            read: false,
            saved: true,
            hidden: false,
          },
        ],
        savedOnly: true,
        initialHasMore: false,
        showInfiniteScroll: true,
        emptyTitle: 'No saved articles',
        emptyMessage: 'Save an article to read it later.',
        emptyCtaHref: null,
      },
    });
    flushSync();

    const unsaveSoloBtn = mainEl.querySelector(
      'button[aria-label="Save Sole Saved Story"][aria-pressed="true"]',
    ) as HTMLButtonElement;
    unsaveSoloBtn.focus();
    unsaveSoloBtn.click();
    flushSync();
    await tick();

    const savedEmptyRegion = mainEl.querySelector(
      '[role="region"]',
    ) as HTMLElement;
    expect(savedEmptyRegion).toBeTruthy();
    const savedLabelId = savedEmptyRegion.getAttribute('aria-labelledby')!;
    expect(env.document.getElementById(savedLabelId)?.textContent?.trim()).toBe(
      'No saved articles',
    );
    expect(env.document.activeElement).toBe(savedEmptyRegion);

    // Wait for toast with Undo action, then invoke Undo while focus is in emptyState
    await vi.waitFor(() => {
      expect(getToasts().some((t) => t.action?.label === 'Undo')).toBe(true);
    });
    const undoToast = getToasts().find((t) => t.action?.label === 'Undo')!;
    await undoToast.action!.run();
    flushSync();
    await tick();

    const restoredSavedLink = mainEl.querySelector(
      '#article-solo-saved-1 a.article-card-link',
    );
    expect(restoredSavedLink).toBeTruthy();
    expect(env.document.activeElement).toBe(restoredSavedLink);

    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
  });

  it('reconciles wake events incrementally without refreshAll, ignores window focus events, preserves loaded cards and nextCursor, and detaches listeners when liveUpdates turns false', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    Object.defineProperty(env.document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });

    let liveEnabled = true;
    const hostProps = {
      articles: [
        {
          id: 'p1-art-1',
          feed_id: 'feed-1',
          feed_title: 'Systems Daily',
          title: 'Page One Story',
          url: 'https://publisher.example.com/p1-1',
          read: false,
          saved: false,
          hidden: false,
          thumbs_up: false,
          thumbs_down: false,
        },
        {
          id: 'p2-art-26',
          feed_id: 'feed-1',
          feed_title: 'Systems Daily',
          title: 'Page Two Loaded Story',
          url: 'https://publisher.example.com/p2-26',
          read: false,
          saved: false,
          hidden: false,
          thumbs_up: false,
          thumbs_down: false,
        },
      ],
    };

    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: hostProps.articles,
        initialPage: 1,
        initialHasMore: true,
        initialNextCursor: 'cursor-page-2',
        liveUpdates: liveEnabled,
        showInfiniteScroll: true,
        loadMoreSearchParams: { sort: 'ranked', snapshotAt: '1500000' },
      },
    });
    flushSync();

    // 1. Focusing the window NEVER triggers fetch, refreshAll, or invalidate (SC 3.2.1 / G107)
    env.window.dispatchEvent(new env.window.Event('focus'));
    flushSync();
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(navMocks.refreshAll).not.toHaveBeenCalled();
    expect(navMocks.invalidate).not.toHaveBeenCalled();

    // 2. Wake event (visibilitychange) fetches post-watermark delta + stateIds, prepends new cards, syncs triage flags in place without reordering, and invalidates only app:reader-counts
    fetchMock.mockResolvedValueOnce(
      Response.json({
        articles: [
          {
            id: 'wake-new-1',
            feed_id: 'feed-1',
            feed_title: 'Systems Daily',
            title: 'Post Watermark Story',
            url: 'https://publisher.example.com/wake-new-1',
            fetched_at: 1_600_000,
            read: false,
            saved: false,
            hidden: false,
          },
        ],
        articleStates: [
          {
            id: 'p1-art-1',
            read: 1,
            saved: 1,
            hidden: 0,
            thumbs_up: 1,
            boosted: 0,
            thumbs_down: 0,
            rejected: 0,
          },
          {
            id: 'p2-art-26',
            read: 0,
            saved: 0,
            hidden: 1,
            hide_reason: 'manual',
            thumbs_up: 0,
            boosted: 0,
            thumbs_down: 0,
            rejected: 0,
          },
        ],
      }),
    );

    const p2Link = env.container.querySelector(
      '#article-p2-art-26 .article-card-link',
    ) as HTMLAnchorElement;
    p2Link.focus();
    expect(env.document.activeElement).toBe(p2Link);

    env.document.dispatchEvent(new env.window.Event('visibilitychange'));
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(() => {
      expect(navMocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    });
    await tick();
    flushSync();

    expect(navMocks.refreshAll).not.toHaveBeenCalled();
    const requestUrl = new URL(
      String(fetchMock.mock.calls[0]?.[0]),
      'http://localhost',
    );
    expect(requestUrl.pathname).toBe('/api/articles');
    expect(requestUrl.searchParams.get('afterSnapshotAt')).toBe('1500000');
    expect(requestUrl.searchParams.get('stateIds')).toBe('p1-art-1,p2-art-26');
    expect(requestUrl.searchParams.get('snapshotAt')).toBeNull();

    const renderedIds = Array.from(
      env.container.querySelectorAll('article[data-article-id]'),
    ).map((el) => el.getAttribute('data-article-id'));
    expect(renderedIds).toEqual(['wake-new-1', 'p1-art-1', 'p2-art-26']);

    // Existing card p1-art-1 synced saved=true & thumbs_up=true in place, and p2-art-26 remained stationary without unmounting
    expect(
      env.container.querySelector(
        '#article-p1-art-1 button[aria-label="Save Page One Story"][aria-pressed="true"]',
      ),
    ).toBeTruthy();
    expect(
      env.container.querySelector(
        '#article-p1-art-1 button[aria-label="Like Page One Story"][aria-pressed="true"]',
      ),
    ).toBeTruthy();
    expect(
      env.container.querySelector(
        '#article-p2-art-26 button[aria-label="Restore Page Two Loaded Story"]',
      ),
    ).toBeTruthy();

    // 3. online and feed-me-maybe:sse-reconnected also use incremental fetchLiveArticles after cooldown and pass excludeIds=wake-new-1
    const baseTime = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseTime + 10_000);
    fetchMock.mockResolvedValueOnce(
      Response.json({ articles: [], articleStates: [] }),
    );
    env.window.dispatchEvent(new env.window.Event('online'));
    await vi.waitFor(() => {
      expect(navMocks.invalidate).toHaveBeenCalledTimes(2);
    });
    const secondUrl = new URL(
      String(fetchMock.mock.calls[1]?.[0]),
      'http://localhost',
    );
    expect(secondUrl.searchParams.get('excludeIds')).toBe('wake-new-1');
    expect(secondUrl.searchParams.get('stateIds')).toBe(
      'wake-new-1,p1-art-1,p2-art-26',
    );

    nowSpy.mockReturnValue(baseTime + 25_000);
    fetchMock.mockResolvedValueOnce(
      Response.json({ articles: [], articleStates: [] }),
    );
    env.window.dispatchEvent(
      new env.window.CustomEvent('feed-me-maybe:sse-reconnected'),
    );
    await vi.waitFor(() => {
      expect(navMocks.invalidate).toHaveBeenCalledTimes(3);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(navMocks.refreshAll).not.toHaveBeenCalled();

    // 4. Mounting with liveUpdates=false ignores SSE and wake events completely
    await unmount(mounted);
    mounted = null;
    env.container.innerHTML = '';
    fetchMock.mockClear();
    navMocks.invalidate.mockClear();
    liveEnabled = false;

    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: hostProps.articles,
        loadMoreSearchParams: { snapshotAt: '1500000' },
        liveUpdates: liveEnabled,
      },
    });
    flushSync();

    nowSpy.mockReturnValue(Date.now() + 40_000);
    env.window.dispatchEvent(new env.window.Event('online'));
    env.document.dispatchEvent(new env.window.Event('visibilitychange'));
    env.window.dispatchEvent(
      new env.window.CustomEvent('feed-me-maybe:new-articles', {
        detail: { ids: ['live-ignored-1'] },
      }),
    );
    await tick();
    flushSync();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(navMocks.invalidate).not.toHaveBeenCalled();
    nowSpy.mockRestore();
  });

  it('restores active sub-card controls with preventScroll on keyed card reorder and closes orphaned overflow menus without stealing focus', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    Object.defineProperty(env.document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });

    const initialArticles = [
      {
        id: 'card-a',
        feed_id: 'feed-1',
        feed_title: 'Systems Daily',
        title: 'Card Alpha',
        url: 'https://publisher.example.com/alpha',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'card-b',
        feed_id: 'feed-1',
        feed_title: 'Systems Daily',
        title: 'Card Beta',
        url: 'https://publisher.example.com/beta',
        read: false,
        saved: false,
        hidden: false,
      },
    ];

    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: initialArticles,
        loadMoreSearchParams: { snapshotAt: '2000000' },
        liveUpdates: true,
      },
    });
    flushSync();

    // Simulate DOM move dropping activeElement to document.body whenever insertBefore moves a focused card's ancestor
    const origInsertBefore = env.window.Node.prototype.insertBefore;
    const insertBeforeSpy = vi
      .spyOn(env.window.Node.prototype, 'insertBefore')
      .mockImplementation(function (
        this: Node,
        newNode: Node,
        refNode: Node | null,
      ) {
        const active = env.document.activeElement;
        const result = origInsertBefore.call(this, newNode, refNode);
        if (
          active &&
          active !== env.document.body &&
          newNode instanceof env.window.Element &&
          newNode.contains(active)
        ) {
          env.document.body.focus();
        }
        return result;
      });

    let seq = 1;
    const triggerPrependMove = async () => {
      const nextId = `prepended-${seq++}`;
      fetchMock.mockResolvedValueOnce(
        Response.json({
          articles: [
            {
              id: nextId,
              feed_id: 'feed-1',
              feed_title: 'Systems Daily',
              title: `Prepended ${nextId}`,
              url: `https://publisher.example.com/${nextId}`,
              read: false,
              saved: false,
              hidden: false,
            },
          ],
          articleStates: [],
        }),
      );
      const nowSpy = vi
        .spyOn(Date, 'now')
        .mockReturnValue(2_000_000 + seq * 20_000);
      env.window.dispatchEvent(new env.window.Event('online'));
      await vi.waitFor(() => {
        expect(env.container.querySelector(`#article-${nextId}`)).toBeTruthy();
      });
      await tick();
      flushSync();
      nowSpy.mockRestore();
    };

    // 1. Sub-control: Save button keeps focus with { preventScroll: true } across card prepend
    const saveBtnB = env.container.querySelector(
      '#article-card-b button[aria-label="Save Card Beta"]',
    ) as HTMLButtonElement;
    const saveFocusSpy = vi.spyOn(saveBtnB, 'focus');
    saveBtnB.focus();
    saveFocusSpy.mockClear();
    env.document.body.focus(); // Drop focus right as move reconciles? Wait: keep focus BEFORE move so $effect.pre captures it!
    saveBtnB.focus();
    saveFocusSpy.mockClear();

    // Also open an unrelated overflow menu on card-a (unfocused -> orphaned!) while focusing Save on card-b
    const detailsA = env.container.querySelector(
      '#article-card-a [data-article-overflow]',
    ) as HTMLDetailsElement;
    detailsA.setAttribute('open', '');
    saveBtnB.focus();
    saveFocusSpy.mockClear();

    // Force focus drop when card-b shifts down by simulating browser move drop inside a MutationObserver / effect
    const origGetById = env.document.getElementById.bind(env.document);
    let dropOnResolve = true;
    const getByIdSpy = vi
      .spyOn(env.document, 'getElementById')
      .mockImplementation((id: string) => {
        if (dropOnResolve && id === 'article-card-b') {
          dropOnResolve = false;
          env.document.body.focus();
        }
        return origGetById(id);
      });

    await triggerPrependMove();

    expect(env.document.activeElement).toBe(saveBtnB);
    expect(saveFocusSpy).toHaveBeenCalledWith({ preventScroll: true });
    // Orphaned unfocused overflow menu on card-a was closed!
    expect(detailsA.hasAttribute('open')).toBe(false);

    // 2. Sub-control: Open overflow menu item keeps menu open and restores focus with { preventScroll: true }
    const detailsB = env.container.querySelector(
      '#article-card-b [data-article-overflow]',
    ) as HTMLDetailsElement;
    detailsB.setAttribute('open', '');
    const menuItemB = detailsB.querySelector(
      '.article-menu-item',
    ) as HTMLElement;
    expect(menuItemB).toBeTruthy();
    menuItemB.focus();
    const menuFocusSpy = vi.spyOn(menuItemB, 'focus');
    menuFocusSpy.mockClear();
    dropOnResolve = true;

    await triggerPrependMove();

    expect(detailsB.hasAttribute('open')).toBe(true);
    expect(env.document.activeElement).toBe(menuItemB);
    expect(menuFocusSpy).toHaveBeenCalledWith({ preventScroll: true });

    getByIdSpy.mockRestore();
    insertBeforeSpy.mockRestore();
  });

  it('prevents PullToRefresh misfires during horizontal ArticleList card swipes while allowing vertical pull-to-refresh starting on a card', async () => {
    env.document.body.innerHTML = '<main></main>';
    const mainEl = env.document.querySelector('main') as HTMLElement;
    Object.defineProperty(mainEl, 'scrollTop', {
      value: 0,
      writable: true,
      configurable: true,
    });
    mainEl.appendChild(env.container);

    const onSync = vi.fn(async () => 'completed' as const);
    let listInstance: Record<string, unknown> | null = null;
    const children = createRawSnippet(() => ({
      render: () => '<div data-testid="list-slot"></div>',
      setup: (slotEl) => {
        listInstance = mount(ArticleList, {
          target: slotEl,
          props: {
            articles: [
              {
                id: 'top-card-1',
                feed_id: 'feed-1',
                feed_title: 'Mobile Web Notes',
                title: 'Top Stream Card',
                url: 'https://publisher.example.com/top-card-1',
                read: false,
                saved: false,
                hidden: false,
              },
            ],
            showInfiniteScroll: false,
          },
        });
        return () => {
          if (listInstance) {
            void unmount(listInstance);
            listInstance = null;
          }
        };
      },
    }));

    mounted = mount(PullToRefresh, {
      target: env.container,
      props: {
        onSync,
        syncing: false,
        children,
      },
    });
    flushSync();

    const wrapper = env.container.querySelector(
      '[role="presentation"]',
    ) as HTMLElement;
    const banner = wrapper.firstElementChild as HTMLElement;
    const card = env.container.querySelector(
      '#article-top-card-1',
    ) as HTMLElement;
    card.setPointerCapture = vi.fn();
    card.releasePointerCapture = vi.fn();
    card.hasPointerCapture = vi.fn(() => false);

    const firePointer = (type: string, x: number, y: number) => {
      const ev = Object.assign(
        new env.window.Event(type, { bubbles: true, cancelable: true }),
        {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
        },
      );
      card.dispatchEvent(ev);
      flushSync();
    };

    const fireTouch = (type: string, x: number, y: number) => {
      const ev = Object.assign(
        new env.window.Event(type, { bubbles: true, cancelable: true }),
        {
          changedTouches: [{ screenX: x, screenY: y, clientX: x, clientY: y }],
          touches:
            type === 'touchend'
              ? []
              : [{ screenX: x, screenY: y, clientX: x, clientY: y }],
        },
      );
      card.dispatchEvent(ev);
      flushSync();
    };

    // 1. Horizontal right-swipe to save with downward drift -> card swipes, PullToRefresh stays at 0px
    firePointer('pointerdown', 60, 100);
    expect(card.classList.contains('article-swiping')).toBe(false);
    fireTouch('touchstart', 60, 100);

    firePointer('pointermove', 160, 130);
    expect(card.classList.contains('article-swiping')).toBe(true);
    expect(card.getAttribute('style')).toContain('--swipe-offset: 80px');

    fireTouch('touchmove', 160, 130);
    expect(banner.getAttribute('style')).toContain('height: 0px');

    firePointer('pointerup', 160, 130);
    fireTouch('touchend', 160, 130);
    await tick();
    expect(onSync).not.toHaveBeenCalled();

    // 2. Vertical pull starting on the card -> undecided pointerdown does NOT block PullToRefresh
    const remainingCard = env.container.querySelector(
      '#article-top-card-1',
    ) as HTMLElement;
    remainingCard.setPointerCapture = vi.fn();
    remainingCard.releasePointerCapture = vi.fn();
    remainingCard.hasPointerCapture = vi.fn(() => false);

    firePointer('pointerdown', 120, 40);
    fireTouch('touchstart', 120, 40);
    firePointer('pointermove', 122, 210);
    fireTouch('touchmove', 122, 210);
    expect(banner.getAttribute('style')).toContain('height: 68px');

    firePointer('pointerup', 122, 210);
    fireTouch('touchend', 122, 210);
    await tick();
    expect(onSync).toHaveBeenCalledTimes(1);
  });

  it('rolls back optimistic UI state and displays storage-full toast when offline outbox commit hits unrecoverable QuotaExceededError', async () => {
    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    const consoleErrSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    offlineMocks.enqueueOfflineMutation.mockRejectedValueOnce(
      new DOMException('Quota exceeded', 'QuotaExceededError'),
    );

    try {
      const target = env.document.createElement('div');
      env.document.body.appendChild(target);
      mounted = mount(ArticleList, {
        target,
        props: {
          articles: [
            {
              id: 'quota-art-1',
              feed_id: 'feed-1',
              feed_title: 'Systems Daily',
              title: 'Quota Full Story',
              url: 'https://publisher.example.com/quota-art-1',
              fetched_at: 1_500_000,
              read: false,
              saved: false,
              hidden: false,
              thumbs_up: false,
              thumbs_down: false,
            },
          ],
        },
      });
      await tick();

      const saveBtn = target.querySelector(
        'button[aria-label="Save Quota Full Story"]',
      ) as HTMLButtonElement;
      expect(saveBtn).toBeTruthy();
      expect(saveBtn.getAttribute('aria-pressed')).toBe('false');

      saveBtn.click();
      await vi.waitFor(() => {
        expect(
          getToasts().some(
            (t) =>
              t.type === 'error' &&
              t.message === OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
          ),
        ).toBe(true);
      });
      await tick();

      // Optimistic saved state rolled back
      expect(saveBtn.getAttribute('aria-pressed')).toBe('false');
    } finally {
      consoleErrSpy.mockRestore();
      if (originalOnLine) {
        Object.defineProperty(navigator, 'onLine', originalOnLine);
      } else {
        Object.defineProperty(navigator, 'onLine', {
          configurable: true,
          value: true,
        });
      }
    }
  });

  it('renders reading progress cue and bottom progress bar only on saved cards between 5% and 94% without word counts or reading time', async () => {
    const target = env.document.createElement('div');
    env.document.body.appendChild(target);
    mounted = mount(ArticleList, {
      target,
      props: {
        savedOnly: true,
        articles: [
          {
            id: 'prog-mid',
            feed_id: 'feed-1',
            feed_title: 'Stratechery',
            title: 'The AI Hardware Bottleneck',
            url: 'https://example.com/prog-mid',
            fetched_at: 1_500_000,
            read: false,
            saved: true,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
            reading_progress_ratio: 0.42,
            reading_checkpoint_heading_id: 'platform-dynamics',
            reading_checkpoint_heading_text: 'Platform dynamics',
            reading_checkpoint_updated_at: 1_600_000,
          },
          {
            id: 'prog-low',
            feed_id: 'feed-1',
            feed_title: 'LWN',
            title: 'Unstarted Kernel Story',
            url: 'https://example.com/prog-low',
            fetched_at: 1_500_000,
            read: false,
            saved: true,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
            reading_progress_ratio: 0.04,
            reading_checkpoint_heading_text: 'Intro',
          },
          {
            id: 'prog-done',
            feed_id: 'feed-1',
            feed_title: 'Ars',
            title: 'Finished Story',
            url: 'https://example.com/prog-done',
            fetched_at: 1_500_000,
            read: true,
            saved: true,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
            reading_progress_ratio: 0.96,
            reading_checkpoint_heading_text: 'Conclusion',
          },
        ],
      },
    });
    await tick();

    const midCard = target.querySelector('#article-prog-mid') as HTMLElement;
    const lowCard = target.querySelector('#article-prog-low') as HTMLElement;
    const doneCard = target.querySelector('#article-prog-done') as HTMLElement;

    const cue = midCard.querySelector('[data-reading-progress-cue]');
    expect(cue).toBeTruthy();
    expect(cue?.textContent).toContain('42%');
    expect(cue?.textContent).toContain('Platform dynamics');
    expect(cue?.textContent).not.toMatch(/min read|words/i);

    const bar = midCard.querySelector('[data-reading-progress-bar]');
    expect(bar).toBeTruthy();
    expect(bar?.getAttribute('role')).toBe('progressbar');
    expect(bar?.getAttribute('aria-valuenow')).toBe('42');

    expect(lowCard.querySelector('[data-reading-progress-cue]')).toBeNull();
    expect(lowCard.querySelector('[data-reading-progress-bar]')).toBeNull();
    expect(doneCard.querySelector('[data-reading-progress-cue]')).toBeNull();
    expect(doneCard.querySelector('[data-reading-progress-bar]')).toBeNull();
  });

  it('renders [data-reading-time-cue] when reading_time_minutes is a positive integer, omits it when null, and keeps [data-reading-progress-cue] separate', async () => {
    const now = Date.now();
    const target = env.document.createElement('div');
    env.document.body.appendChild(target);
    mounted = mount(ArticleList, {
      target,
      props: {
        savedOnly: true,
        articles: [
          {
            id: 'rt-with-progress',
            url: 'https://example.com/rt-with-progress',
            title: 'Longform with progress',
            summary: 'Summary',
            published_at: now - 3600_000,
            fetched_at: now - 3600_000,
            feed_id: 'feed-1',
            feed_title: 'Feed One',
            read: false,
            saved: true,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
            reading_time_minutes: 6,
            reading_progress_ratio: 0.42,
            reading_checkpoint_heading_text: 'Platform dynamics',
          },
          {
            id: 'rt-null',
            url: 'https://example.com/rt-null',
            title: 'Summary stub',
            summary: 'Short stub',
            published_at: now - 7200_000,
            fetched_at: now - 7200_000,
            feed_id: 'feed-1',
            feed_title: 'Feed One',
            read: false,
            saved: true,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
            reading_time_minutes: null,
          },
        ],
      },
    });
    await tick();

    const withRtCard = target.querySelector(
      '#article-rt-with-progress',
    ) as HTMLElement;
    const nullRtCard = target.querySelector('#article-rt-null') as HTMLElement;

    const readingTimeCue = withRtCard.querySelector('[data-reading-time-cue]');
    expect(readingTimeCue).toBeTruthy();
    expect(readingTimeCue?.textContent).toContain('6 min read');

    const progressCue = withRtCard.querySelector('[data-reading-progress-cue]');
    expect(progressCue).toBeTruthy();
    expect(progressCue?.textContent).toContain('42%');
    expect(progressCue?.textContent).toContain('Platform dynamics');
    expect(progressCue?.textContent).not.toMatch(/min read|words/i);
    expect(progressCue?.contains(readingTimeCue)).toBe(false);
    expect(readingTimeCue?.contains(progressCue)).toBe(false);

    expect(nullRtCard.querySelector('[data-reading-time-cue]')).toBeNull();
  });

  it('rolls back optimistic external open and shows OFFLINE_STORAGE_FULL_TOAST_MESSAGE when fallback outbox persistence hits QuotaExceededError', async () => {
    csrfMocks.fetchWithCsrf.mockRejectedValueOnce(
      new TypeError('Failed to fetch'),
    );
    const windowOpenSpy = vi
      .spyOn(env.window, 'open')
      .mockImplementation(() => null);
    offlineMocks.enqueueOfflineMutation.mockRejectedValueOnce(
      new DOMException('Quota exceeded', 'QuotaExceededError'),
    );

    const onSnapshotCountDelta = vi.fn();
    const prevGlobalSettings = pageState.page.data.globalSettings;

    try {
      pageState.page.data.globalSettings = {
        articleOpenMode: 'tab',
        hideOnOpen: true,
      };

      const target = env.document.createElement('div');
      env.document.body.appendChild(target);
      mounted = mount(ArticleList, {
        target,
        props: {
          onSnapshotCountDelta,
          articles: [
            {
              id: 'open-quota-1',
              feed_id: 'feed-1',
              feed_title: 'Systems Daily',
              title: 'External Open Quota Story',
              url: 'https://publisher.example.com/open-quota-1',
              fetched_at: 1_500_000,
              read: false,
              saved: false,
              hidden: false,
              thumbs_up: false,
              thumbs_down: false,
            },
          ],
        },
      });
      await tick();

      const cardLink = target.querySelector(
        '#article-open-quota-1 a[href="https://publisher.example.com/open-quota-1"]',
      ) as HTMLAnchorElement;
      expect(cardLink).toBeTruthy();

      dispatchPointerMouseEvent(env, cardLink, 'click', { button: 0 });

      await vi.waitFor(() => {
        expect(
          getToasts().some(
            (t) =>
              t.type === 'error' &&
              t.message === OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
          ),
        ).toBe(true);
      });

      // Optimistic removal was rolled back so the card remains mounted and unread
      await vi.waitFor(() => {
        expect(target.querySelector('#article-open-quota-1')).toBeTruthy();
      });
      expect(onSnapshotCountDelta).toHaveBeenCalledWith(-1);
      expect(onSnapshotCountDelta).toHaveBeenCalledWith(1);
    } finally {
      pageState.page.data.globalSettings = prevGlobalSettings;
      windowOpenSpy.mockRestore();
    }
  });

  it('shows OFFLINE_STORAGE_FULL_TOAST_MESSAGE when openOfflineArticleInModal hits QuotaExceededError', async () => {
    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    offlineMocks.enqueueOfflineMutation.mockRejectedValueOnce(
      new DOMException('Quota exceeded', 'QuotaExceededError'),
    );
    const openCachedArticle = vi.fn(async () => undefined);

    try {
      const target = env.document.createElement('div');
      env.document.body.appendChild(target);
      mounted = mount(ArticleList, {
        target,
        context: new Map<unknown, unknown>([
          ['openCachedArticle', openCachedArticle],
        ]),
        props: {
          articles: [
            {
              id: 'offline-modal-quota-1',
              feed_id: 'feed-1',
              feed_title: 'Systems Daily',
              title: 'Offline Modal Quota Story',
              url: 'https://publisher.example.com/offline-modal-quota-1',
              fetched_at: 1_500_000,
              read: false,
              saved: false,
              hidden: false,
              thumbs_up: false,
              thumbs_down: false,
            },
          ],
        },
      });
      await tick();

      const cardLink = target.querySelector(
        '#article-offline-modal-quota-1 a',
      ) as HTMLAnchorElement;
      expect(cardLink).toBeTruthy();

      cardLink.click();

      await vi.waitFor(() => {
        expect(
          getToasts().some(
            (t) =>
              t.type === 'error' &&
              t.message === OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
          ),
        ).toBe(true);
      });
      expect(openCachedArticle).toHaveBeenCalledTimes(1);
    } finally {
      if (originalOnLine) {
        Object.defineProperty(navigator, 'onLine', originalOnLine);
      } else {
        Object.defineProperty(navigator, 'onLine', {
          configurable: true,
          value: true,
        });
      }
    }
  });

  it('omits or trims duplicate card summaries while preserving search highlight excerpts', async () => {
    const target = env.document.createElement('div');
    env.document.body.appendChild(target);
    mounted = mount(ArticleList, {
      target,
      props: {
        articles: [
          {
            id: 'mastodon-short',
            feed_id: 'feed-m',
            feed_title: 'Mastodon · @juliaevans',
            title:
              'Spent the morning debugging a sneaky DNS caching bug and finally found the culprit.',
            summary:
              '<p>Spent the morning debugging a sneaky DNS caching bug and finally found the culprit.</p>',
            url: 'https://mastodon.social/@juliaevans/1',
            fetched_at: 1_500_000,
            read: false,
            saved: false,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
          },
          {
            id: 'mastodon-long',
            feed_id: 'feed-m',
            feed_title: 'Mastodon · @gargron',
            title:
              'We just shipped a faster timeline indexing pipeline for federated instances.',
            summary:
              '<p>We just shipped a faster timeline indexing pipeline for federated instances. Memory usage dropped significantly on medium servers.</p>',
            url: 'https://mastodon.social/@gargron/2',
            fetched_at: 1_490_000,
            read: false,
            saved: false,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
          },
          {
            id: 'titled-standard',
            feed_id: 'feed-s',
            feed_title: 'Simon Willison',
            title: 'SQLite full-text search tricks for local web apps',
            summary:
              '<p>Exploring FTS5 indexing, prefix queries, and ranking results.</p>',
            url: 'https://simonwillison.net/2026/sqlite',
            fetched_at: 1_480_000,
            read: false,
            saved: false,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
          },
          {
            id: 'search-highlight-match',
            feed_id: 'feed-m',
            feed_title: 'Mastodon · @juliaevans',
            title:
              'Spent the morning debugging a sneaky DNS caching bug and finally found the culprit.',
            summary:
              '<p>Spent the morning debugging a sneaky DNS caching bug and finally found the culprit.</p>',
            summary_highlight:
              'Spent the morning debugging a sneaky <mark>DNS</mark> caching bug and finally found the culprit.',
            url: 'https://mastodon.social/@juliaevans/3',
            fetched_at: 1_470_000,
            read: false,
            saved: false,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
          },
        ],
      },
    });
    await tick();

    const shortCard = target.querySelector('#article-mastodon-short');
    expect(shortCard?.querySelector('.prose')).toBeNull();

    const longCard = target.querySelector('#article-mastodon-long');
    expect(longCard?.querySelector('.prose')?.textContent?.trim()).toBe(
      'Memory usage dropped significantly on medium servers.',
    );

    const standardCard = target.querySelector('#article-titled-standard');
    expect(standardCard?.querySelector('.prose')?.textContent?.trim()).toBe(
      'Exploring FTS5 indexing, prefix queries, and ranking results.',
    );

    const highlightCard = target.querySelector(
      '#article-search-highlight-match',
    );
    expect(highlightCard?.querySelector('.prose mark')?.textContent).toBe(
      'DNS',
    );
  });

  it('passes unreadOnly: effectiveOfflineUnreadOnly and inProgressOnly across scroll restore, reconnect sync, and pagination on filtered saved views', async () => {
    const prevUrl = pageState.page.url;
    pageState.page.url = new URL(
      'http://localhost/saved?unread=1&inProgress=1',
    );
    const mainEl = env.document.createElement('main');
    mainEl.id = 'main-content';
    Object.defineProperty(mainEl, 'scrollTop', {
      value: 0,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(mainEl, 'clientHeight', {
      value: 800,
      configurable: true,
    });
    Object.defineProperty(mainEl, 'scrollHeight', {
      value: 900,
      configurable: true,
    });
    env.container.appendChild(mainEl);

    sessionStorageMock.setItem(
      'feed-me-maybe:article-list-scroll:/saved?unread=1&inProgress=1',
      JSON.stringify({
        scrollTop: 120,
        page: 1,
        targetArticleId: 'saved-keep-1',
        targetOffset: 0,
      }),
    );

    const fetchMock = vi.fn(async () =>
      Response.json({
        articles: [
          {
            id: 'saved-page2-keep',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: 'Page 2 Still In Progress',
            url: 'https://publisher.example.com/page2-keep',
            read: false,
            saved: true,
            hidden: false,
            reading_progress_ratio: 0.35,
          },
          {
            id: 'saved-page2-finished',
            feed_id: 'feed-1',
            feed_title: 'Systems Weekly',
            title: 'Page 2 Finished Offline',
            url: 'https://publisher.example.com/page2-finished',
            read: false,
            saved: true,
            hidden: false,
            reading_progress_ratio: 0.98,
          },
        ],
        page: 2,
        totalPages: 2,
        hasMore: false,
        nextCursor: null,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    offlineMocks.reconcileArticlesWithOfflineState.mockReset();
    offlineMocks.reconcileArticlesWithOfflineState.mockImplementation(
      async (_scope: string, items: unknown[]) =>
        (items as Array<{ id: string }>).filter(
          (item) =>
            item.id !== 'saved-finished-on-sync' &&
            item.id !== 'saved-page2-finished',
        ),
    );

    const onSnapshotCountDelta = vi.fn();

    try {
      mounted = mount(ArticleList, {
        target: mainEl,
        props: {
          articles: [
            {
              id: 'saved-keep-1',
              feed_id: 'feed-1',
              feed_title: 'Systems Weekly',
              title: 'Still Unread In Progress',
              url: 'https://publisher.example.com/keep-1',
              read: false,
              saved: true,
              hidden: false,
              reading_progress_ratio: 0.4,
            },
            {
              id: 'saved-finished-on-sync',
              feed_id: 'feed-1',
              feed_title: 'Systems Weekly',
              title: 'Finished On Reconnect',
              url: 'https://publisher.example.com/finished-on-sync',
              read: false,
              saved: true,
              hidden: false,
              reading_progress_ratio: 0.5,
            },
          ],
          savedOnly: true,
          unreadOnly: true,
          inProgressOnly: true,
          hasLiveSnapshot: true,
          initialPage: 1,
          totalPages: 2,
          initialHasMore: true,
          initialNextCursor: 'cursor-2',
          showInfiniteScroll: true,
          onSnapshotCountDelta,
          loadMoreSearchParams: {
            saved: '1',
            unread: '1',
            inProgress: '1',
            snapshotAt: '1700000000000',
          },
        },
      });
      flushSync();

      // Scroll restoration + near-bottom pagination both reconcile with unreadOnly and inProgressOnly
      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(
          offlineMocks.reconcileArticlesWithOfflineState.mock.calls.length,
        ).toBeGreaterThanOrEqual(2);
      });

      for (const call of offlineMocks.reconcileArticlesWithOfflineState.mock
        .calls) {
        expect(call[2]).toMatchObject({
          savedOnly: true,
          unreadOnly: true,
          inProgressOnly: true,
        });
      }

      await vi.waitFor(() => {
        expect(mainEl.querySelector('#article-saved-keep-1')).toBeTruthy();
        expect(mainEl.querySelector('#article-saved-page2-keep')).toBeTruthy();
        expect(
          mainEl.querySelector('#article-saved-page2-finished'),
        ).toBeNull();
      });

      // Reconnect sync event also reconciles with unreadOnly and inProgressOnly and updates snapshot count
      offlineMocks.reconcileArticlesWithOfflineState.mockClear();
      offlineMocks.reconcileArticlesWithOfflineState.mockImplementationOnce(
        async (_scope: string, items: unknown[]) =>
          (items as Array<{ id: string }>).filter(
            (item) => item.id !== 'saved-page2-keep',
          ),
      );
      onSnapshotCountDelta.mockClear();

      env.window.dispatchEvent(
        new env.window.CustomEvent('feed-me-maybe:offline-sync-reconciled', {
          detail: { scope: 'admin' },
        }),
      );

      await vi.waitFor(() => {
        expect(
          offlineMocks.reconcileArticlesWithOfflineState,
        ).toHaveBeenCalledTimes(1);
        expect(mainEl.querySelector('#article-saved-page2-keep')).toBeNull();
      });
      expect(
        offlineMocks.reconcileArticlesWithOfflineState.mock.calls[0]?.[2],
      ).toMatchObject({
        savedOnly: true,
        unreadOnly: true,
        inProgressOnly: true,
      });
      expect(onSnapshotCountDelta).toHaveBeenCalledWith(-1);
    } finally {
      pageState.page.url = prevUrl;
    }
  });

  it('propagates reading checkpoint fields onto merged before matchesArticleFilter on live offline article updates', async () => {
    const prevUrl = pageState.page.url;
    pageState.page.url = new URL('http://localhost/saved?inProgress=1');
    const seenMerged: Array<Record<string, unknown>> = [];
    const onSnapshotCountDelta = vi.fn();
    const matchesArticleFilter = vi.fn((item: Record<string, unknown>) => {
      seenMerged.push({
        reading_progress_ratio: item.reading_progress_ratio,
        reading_checkpoint_heading_id: item.reading_checkpoint_heading_id,
        reading_checkpoint_heading_text: item.reading_checkpoint_heading_text,
        reading_checkpoint_updated_at: item.reading_checkpoint_updated_at,
      });
      const ratio = Number(item.reading_progress_ratio ?? 0);
      return Boolean(item.saved) && ratio >= 0.05 && ratio < 0.95;
    });

    try {
      const target = env.document.createElement('div');
      env.document.body.appendChild(target);
      mounted = mount(ArticleList, {
        target,
        props: {
          articles: [
            {
              id: 'saved-progress-1',
              feed_id: 'feed-1',
              feed_title: 'Systems Daily',
              title: 'Long Read In Progress',
              url: 'https://publisher.example.com/progress-1',
              read: false,
              saved: true,
              hidden: false,
              thumbs_up: false,
              thumbs_down: false,
              reading_progress_ratio: 0.4,
              reading_checkpoint_heading_id: 'sec-1',
              reading_checkpoint_heading_text: 'Section 1',
              reading_checkpoint_updated_at: 1_000,
            },
          ],
          savedOnly: true,
          inProgressOnly: true,
          matchesArticleFilter,
          onSnapshotCountDelta,
        },
      });
      await tick();

      expect(target.querySelector('#article-saved-progress-1')).toBeTruthy();

      // Update still within in-progress range keeps the card and propagates all four checkpoint fields
      env.window.dispatchEvent(
        new env.window.CustomEvent('feed-me-maybe:offline-article-updated', {
          detail: {
            id: 'saved-progress-1',
            read: false,
            saved: true,
            hidden: false,
            thumbs_down: false,
            reading_progress_ratio: 0.65,
            reading_checkpoint_heading_id: 'sec-2',
            reading_checkpoint_heading_text: 'Section 2',
            reading_checkpoint_updated_at: 2_000,
          },
        }),
      );
      flushSync();
      await tick();

      expect(seenMerged[0]).toEqual({
        reading_progress_ratio: 0.65,
        reading_checkpoint_heading_id: 'sec-2',
        reading_checkpoint_heading_text: 'Section 2',
        reading_checkpoint_updated_at: 2_000,
      });
      expect(target.querySelector('#article-saved-progress-1')).toBeTruthy();
      expect(onSnapshotCountDelta).not.toHaveBeenCalled();

      // Completing the article (or clearing its checkpoint) removes it immediately
      env.window.dispatchEvent(
        new env.window.CustomEvent('feed-me-maybe:offline-article-updated', {
          detail: {
            id: 'saved-progress-1',
            read: true,
            saved: true,
            hidden: false,
            thumbs_down: false,
            reading_progress_ratio: 0.98,
            reading_checkpoint_heading_id: null,
            reading_checkpoint_heading_text: null,
            reading_checkpoint_updated_at: 3_000,
          },
        }),
      );
      flushSync();
      await tick();

      expect(seenMerged[1]).toEqual({
        reading_progress_ratio: 0.98,
        reading_checkpoint_heading_id: null,
        reading_checkpoint_heading_text: null,
        reading_checkpoint_updated_at: 3_000,
      });
      expect(target.querySelector('#article-saved-progress-1')).toBeNull();
      expect(onSnapshotCountDelta).toHaveBeenCalledWith(-1);
    } finally {
      pageState.page.url = prevUrl;
    }
  });

  it('merges reading_progress_ratio and reading_checkpoint metadata on visible cards when feed-me-maybe:offline-article-updated fires', async () => {
    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        savedOnly: true,
        articles: [
          {
            id: 'saved-cp-1',
            feed_id: 'feed-1',
            feed_title: 'Systems Daily',
            title: 'Saved Checkpoint Story',
            url: 'https://publisher.example.com/saved-cp-1',
            read: false,
            saved: true,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
            reading_progress_ratio: null,
            reading_checkpoint_heading_id: null,
            reading_checkpoint_heading_text: null,
            reading_checkpoint_updated_at: null,
          },
        ],
      },
    });
    flushSync();

    const card = env.container.querySelector(
      '#article-saved-cp-1',
    ) as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.textContent).not.toContain('54%');

    env.window.dispatchEvent(
      new env.window.CustomEvent('feed-me-maybe:offline-article-updated', {
        detail: {
          id: 'saved-cp-1',
          read: false,
          saved: true,
          hidden: false,
          thumbs_down: false,
          reading_progress_ratio: 0.54,
          reading_checkpoint_heading_id: 'architecture',
          reading_checkpoint_heading_text: 'Architecture',
          reading_checkpoint_updated_at: 1_700_000_500_000,
        },
      }),
    );
    flushSync();
    await tick();

    expect(card.textContent).toContain('54%');
    expect(card.textContent).toContain('Architecture');
  });

  it('applies z-[38] on open card wrappers and measures visible .mobile-status-strip bottom clearance', async () => {
    const prevInnerWidth = env.window.innerWidth;
    const prevInnerHeight = env.window.innerHeight;
    Object.defineProperty(env.window, 'innerWidth', {
      value: 390,
      configurable: true,
    });
    Object.defineProperty(env.window, 'innerHeight', {
      value: 400,
      configurable: true,
    });

    const mainEl = env.document.createElement('main');
    mainEl.id = 'main-content';
    mainEl.getBoundingClientRect = () =>
      ({
        top: 0,
        bottom: 400,
        left: 0,
        right: 390,
        width: 390,
        height: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    const mountTarget = env.document.createElement('div');
    mainEl.appendChild(mountTarget);

    const mobileNav = env.document.createElement('nav');
    mobileNav.className = 'mobile-core-nav';
    mobileNav.getBoundingClientRect = () =>
      ({
        top: 336,
        bottom: 400,
        left: 0,
        right: 390,
        width: 390,
        height: 64,
        x: 0,
        y: 336,
        toJSON: () => ({}),
      }) as DOMRect;

    const statusStrip = env.document.createElement('div');
    statusStrip.className = 'mobile-status-strip';
    // Start hidden (zero dimensions) so measureMobileNavHeight skips it.
    statusStrip.getBoundingClientRect = () =>
      ({
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    env.document.body.appendChild(mainEl);
    env.document.body.appendChild(statusStrip);
    env.document.body.appendChild(mobileNav);

    try {
      mounted = mount(ArticleList, {
        target: mountTarget,
        props: {
          articles: [
            {
              id: 'mobile-strip-1',
              feed_id: 'feed-1',
              feed_title: 'Mobile Feed',
              title: 'Mobile Overflow Card',
              url: 'https://publisher.example.com/mobile-strip-1',
              read: false,
              saved: false,
              hidden: false,
            },
          ],
          showInfiniteScroll: false,
        },
      });
      flushSync();

      const wrapper = mountTarget.querySelector(
        '.article-card-wrapper',
      ) as HTMLElement;
      const details = mountTarget.querySelector(
        '#article-mobile-strip-1 [data-article-overflow]',
      ) as HTMLDetailsElement;
      const summary = details.querySelector('summary') as HTMLElement;
      const menu = details.querySelector(
        '[data-article-overflow-menu]',
      ) as HTMLElement;

      expect(wrapper).not.toBeNull();
      expect(wrapper.classList.contains('z-[38]')).toBe(false);
      expect(wrapper.classList.contains('z-[35]')).toBe(false);

      summary.getBoundingClientRect = () =>
        ({
          top: 154,
          bottom: 240,
          left: 330,
          right: 374,
          width: 44,
          height: 86,
          x: 330,
          y: 154,
          toJSON: () => ({}),
        }) as DOMRect;
      Object.defineProperties(menu, {
        scrollHeight: { value: 154, configurable: true },
        offsetHeight: { value: 154, configurable: true },
        clientHeight: { value: 154, configurable: true },
      });
      menu.getBoundingClientRect = () =>
        ({
          top: 0,
          bottom: 154,
          left: 0,
          right: 224,
          width: 224,
          height: 154,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;

      // With only .mobile-core-nav (64px) visible and hidden .mobile-status-strip (0x0),
      // unobstructedBottom = 336 >= 2 * (154 + 8) = 324 (non-tight), so upward wins.
      details.open = true;
      details.dispatchEvent(new env.window.Event('toggle'));
      flushSync();
      await tick();

      expect(wrapper.classList.contains('z-[38]')).toBe(true);
      expect(wrapper.classList.contains('z-[35]')).toBe(false);
      expect(menu.classList.contains('bottom-full')).toBe(true);
      expect(menu.classList.contains('top-full')).toBe(false);

      // Closing clears z-[38].
      details.open = false;
      details.dispatchEvent(new env.window.Event('toggle'));
      flushSync();
      await tick();

      expect(wrapper.classList.contains('z-[38]')).toBe(false);

      // Now make .mobile-status-strip visible (36px above the 64px nav => 100px total chrome).
      // unobstructedBottom drops to 300 < 324 (tight container), flipping placement downward
      // where z-[38] stacks above .mobile-status-strip (z-index: 35).
      statusStrip.getBoundingClientRect = () =>
        ({
          top: 300,
          bottom: 336,
          left: 0,
          right: 390,
          width: 390,
          height: 36,
          x: 0,
          y: 300,
          toJSON: () => ({}),
        }) as DOMRect;

      details.open = true;
      details.dispatchEvent(new env.window.Event('toggle'));
      flushSync();
      await tick();

      expect(wrapper.classList.contains('z-[38]')).toBe(true);
      expect(wrapper.classList.contains('z-[35]')).toBe(false);
      expect(menu.classList.contains('top-full')).toBe(true);
      expect(menu.classList.contains('bottom-full')).toBe(false);
    } finally {
      mainEl.remove();
      statusStrip.remove();
      mobileNav.remove();
      Object.defineProperty(env.window, 'innerWidth', {
        value: prevInnerWidth,
        configurable: true,
      });
      Object.defineProperty(env.window, 'innerHeight', {
        value: prevInnerHeight,
        configurable: true,
      });
    }
  });

  it('renders Mark above/below as read with accurate disabled states, updates unread-only streams with Undo and rollback, and handles Shift+K / Shift+J with shortcut gating and offline queueing', async () => {
    const registeredShortcut: { current: ShortcutViewRegistration | null } = {
      current: null,
    };
    const shortcutShellContext: ShortcutShellContext = {
      registerViewHandler: (handler) => {
        registeredShortcut.current = handler;
        return () => {
          registeredShortcut.current = null;
        };
      },
      focusMainContent: vi.fn(),
    };

    const snapshotDeltas: number[] = [];
    const articles = [
      {
        id: 'pos-1',
        url: 'https://example.com/1',
        title: 'Story One',
        feed_title: 'Feed A',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'pos-2',
        url: 'https://example.com/2',
        title: 'Story Two',
        feed_title: 'Feed A',
        read: true,
        saved: false,
        hidden: false,
      },
      {
        id: 'pos-3',
        url: 'https://example.com/3',
        title: 'Story Three',
        feed_title: 'Feed A',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'pos-4',
        url: 'https://example.com/4',
        title: 'Story Four',
        feed_title: 'Feed A',
        read: false,
        saved: false,
        hidden: false,
        local_only: true,
      },
      {
        id: 'pos-5',
        url: 'https://example.com/5',
        title: 'Story Five',
        feed_title: 'Feed A',
        read: false,
        saved: false,
        hidden: false,
      },
    ];

    mounted = mount(ArticleList, {
      target: env.container,
      context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shortcutShellContext]]),
      props: {
        articles,
        unreadOnly: true,
        showInfiniteScroll: false,
        onSnapshotCountDelta: (delta: number) => snapshotDeltas.push(delta),
      },
    });
    flushSync();

    // Verify disabled states on first, middle, and last cards
    const firstAbove = env.container.querySelector<HTMLButtonElement>(
      '#article-pos-1 button[aria-label="Mark above as read Story One"]',
    );
    const firstBelow = env.container.querySelector<HTMLButtonElement>(
      '#article-pos-1 button[aria-label="Mark below as read Story One"]',
    );
    const middleAbove = env.container.querySelector<HTMLButtonElement>(
      '#article-pos-3 button[aria-label="Mark above as read Story Three"]',
    );
    const middleBelow = env.container.querySelector<HTMLButtonElement>(
      '#article-pos-3 button[aria-label="Mark below as read Story Three"]',
    );
    const lastAbove = env.container.querySelector<HTMLButtonElement>(
      '#article-pos-5 button[aria-label="Mark above as read Story Five"]',
    );
    const lastBelow = env.container.querySelector<HTMLButtonElement>(
      '#article-pos-5 button[aria-label="Mark below as read Story Five"]',
    );

    expect(firstAbove?.disabled).toBe(true);
    expect(firstBelow?.disabled).toBe(false);
    expect(middleAbove?.disabled).toBe(false);
    expect(middleBelow?.disabled).toBe(false);
    expect(lastAbove?.disabled).toBe(false);
    expect(lastBelow?.disabled).toBe(true);

    // Click "Mark above as read" on Story Three: should target only pos-1 (skipping read pos-2 and anchor pos-3)
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-above-1',
          changes: [{ articleId: 'pos-1', changed: true }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: ['pos-1'],
        }),
      );

    middleAbove!.click();
    flushSync();
    await tick();

    expect(env.container.querySelector('#article-pos-1')).toBeNull();
    expect(env.container.querySelector('#article-pos-3')).not.toBeNull();
    expect(snapshotDeltas).toEqual([-1]);

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    });
    const [aboveUrl, aboveInit] = csrfMocks.fetchWithCsrf.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(aboveUrl).toBe('/api/article-state');
    expect(JSON.parse(String(aboveInit.body))).toMatchObject({
      articleIds: ['pos-1'],
      action: 'read',
    });

    // Click Undo on the toast and verify pos-1 is restored
    let undoToast: ReturnType<typeof getToasts>[number] | undefined;
    await vi.waitFor(() => {
      undoToast = getToasts().find((t) => t.action?.label === 'Undo');
      expect(undoToast?.message).toBe('Marked 1 article as read');
    });
    await undoToast!.action!.run();
    flushSync();
    await tick();

    expect(env.container.querySelector('#article-pos-1')).not.toBeNull();
    expect(snapshotDeltas).toEqual([-1, 1]);
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }

    // Focus Story Three and verify Shift+K rolls back on non-transient HTTP 400
    const middleLink = env.container.querySelector<HTMLAnchorElement>(
      '#article-pos-3 a.article-card-link',
    );
    middleLink!.focus();
    middleLink!.dispatchEvent(
      new env.window.Event('focusin', { bubbles: true }),
    );
    flushSync();

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Invalid request' }, { status: 400 }),
    );
    const shiftKEvent: ShortcutKeyEvent = {
      key: 'K',
      shiftKey: true,
      target: middleLink,
      preventDefault: vi.fn(),
    };
    expect(registeredShortcut.current?.onShortcut?.(shiftKEvent)).toBe(true);
    expect(shiftKEvent.preventDefault).toHaveBeenCalled();
    flushSync();
    await tick();

    await vi.waitFor(() => {
      expect(env.container.querySelector('#article-pos-1')).not.toBeNull();
    });
    expect(snapshotDeltas).toEqual([-1, 1, -1, 1]);

    // Gating: Shift+J must NOT fire when an overflow menu is open
    const details = env.container.querySelector<HTMLDetailsElement>(
      '#article-pos-3 details[data-article-overflow]',
    );
    details!.open = true;
    details!.setAttribute('open', '');
    const blockedEvent: ShortcutKeyEvent = {
      key: 'J',
      shiftKey: true,
      target: middleLink,
      preventDefault: vi.fn(),
    };
    expect(registeredShortcut.current?.onShortcut?.(blockedEvent)).toBe(false);
    expect(blockedEvent.preventDefault).not.toHaveBeenCalled();
    details!.open = false;
    details!.removeAttribute('open');

    // Now fire Shift+J offline -> optimistic removal + offline outbox enqueue
    const prevNavigator = globalThis.navigator;
    vi.stubGlobal('navigator', { onLine: false });
    try {
      const shiftJEvent: ShortcutKeyEvent = {
        key: 'J',
        shiftKey: true,
        target: middleLink,
        preventDefault: vi.fn(),
      };
      expect(registeredShortcut.current?.onShortcut?.(shiftJEvent)).toBe(true);
      expect(shiftJEvent.preventDefault).toHaveBeenCalled();
      flushSync();
      await tick();

      expect(env.container.querySelector('#article-pos-5')).toBeNull();
      expect(env.container.querySelector('#article-pos-4')).not.toBeNull();
      expect(env.container.querySelector('#article-pos-3')).not.toBeNull();
      await vi.waitFor(() => {
        expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledWith(
          'admin',
          expect.objectContaining({
            articleId: 'pos-5',
            type: 'read',
          }),
        );
      });
    } finally {
      vi.stubGlobal('navigator', prevNavigator);
    }
  });

  it('handles multi-chunk partial success with UI rollback of only uncommitted articles and Undo on permanent error and offline enqueue failure', async () => {
    const snapshotDeltas: number[] = [];
    const targetArticles = Array.from({ length: 501 }, (_, idx) => ({
      id: `bulk-${idx + 1}`,
      url: `https://example.com/bulk-${idx + 1}`,
      title: `Bulk Story ${idx + 1}`,
      feed_title: 'Feed Bulk',
      read: false,
      saved: false,
      hidden: false,
    }));
    const anchorArticle = {
      id: 'bulk-anchor',
      url: 'https://example.com/bulk-anchor',
      title: 'Bulk Anchor',
      feed_title: 'Feed Bulk',
      read: false,
      saved: false,
      hidden: false,
    };
    const firstChunkIds = targetArticles.slice(0, 500).map((item) => item.id);

    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: [...targetArticles, anchorArticle],
        unreadOnly: true,
        showInfiniteScroll: false,
        onSnapshotCountDelta: (delta: number) => snapshotDeltas.push(delta),
      },
    });
    flushSync();

    // 1. Chunk 1 (500) succeeds, Chunk 2 (bulk-501) fails with permanent HTTP 400
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-dom-partial-1',
          changes: firstChunkIds.map((articleId) => ({
            articleId,
            changed: true,
          })),
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ error: 'Invalid articleId' }, { status: 400 }),
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: firstChunkIds,
        }),
      );

    const anchorAboveBtn = env.container.querySelector<HTMLButtonElement>(
      '#article-bulk-anchor button[aria-label="Mark above as read Bulk Anchor"]',
    );
    anchorAboveBtn!.click();
    flushSync();
    await tick();

    let partialToast: ReturnType<typeof getToasts>[number] | undefined;
    await vi.waitFor(() => {
      partialToast = getToasts().find((t) => t.action?.label === 'Undo');
      expect(partialToast?.message).toBe(
        'Marked 500 articles as read; 1 failed',
      );
    });
    expect(partialToast?.type).toBe('warning');
    expect(getToasts().filter((t) => t.type === 'error')).toHaveLength(0);

    // Only bulk-501 rolled back in the UI; committed bulk-1..bulk-500 stay removed
    expect(env.container.querySelector('#article-bulk-1')).toBeNull();
    expect(env.container.querySelector('#article-bulk-500')).toBeNull();
    expect(env.container.querySelector('#article-bulk-501')).not.toBeNull();
    expect(env.container.querySelector('#article-bulk-anchor')).not.toBeNull();
    const cardsAfterPartial = [
      ...env.container.querySelectorAll<HTMLElement>('[data-article-id]'),
    ].map((el) => el.dataset.articleId);
    expect(cardsAfterPartial).toEqual(['bulk-501', 'bulk-anchor']);
    expect(snapshotDeltas).toEqual([-501, 1]);

    // Click Undo on the partial toast -> restores all 500 committed articles in original order
    await partialToast!.action!.run();
    flushSync();
    await tick();

    expect(env.container.querySelector('#article-bulk-1')).not.toBeNull();
    expect(env.container.querySelector('#article-bulk-500')).not.toBeNull();
    const cardsAfterUndo = [
      ...env.container.querySelectorAll<HTMLElement>('[data-article-id]'),
    ].map((el) => el.dataset.articleId);
    expect(cardsAfterUndo).toHaveLength(502);
    expect(cardsAfterUndo[0]).toBe('bulk-1');
    expect(cardsAfterUndo[499]).toBe('bulk-500');
    expect(cardsAfterUndo[500]).toBe('bulk-501');
    expect(cardsAfterUndo[501]).toBe('bulk-anchor');
    expect(snapshotDeltas).toEqual([-501, 1, 500]);

    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }

    // 2. Chunk 1 (500) succeeds, Chunk 2 (bulk-501) hits transient 503 and offline enqueue throws QuotaExceededError
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-dom-enq-1',
          changes: firstChunkIds.map((articleId) => ({
            articleId,
            changed: true,
          })),
        }),
      )
      .mockResolvedValueOnce(
        new Response('Service Unavailable', { status: 503 }),
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: firstChunkIds,
        }),
      );
    offlineMocks.enqueueOfflineMutation.mockRejectedValueOnce(
      new DOMException('Quota exceeded', 'QuotaExceededError'),
    );

    const anchorAboveBtnAgain = env.container.querySelector<HTMLButtonElement>(
      '#article-bulk-anchor button[aria-label="Mark above as read Bulk Anchor"]',
    );
    anchorAboveBtnAgain!.click();
    flushSync();
    await tick();

    let enqueuePartialToast: ReturnType<typeof getToasts>[number] | undefined;
    await vi.waitFor(() => {
      enqueuePartialToast = getToasts().find((t) => t.action?.label === 'Undo');
      expect(enqueuePartialToast?.message).toBe(
        'Marked 500 articles as read; 1 could not be queued',
      );
    });
    expect(enqueuePartialToast?.type).toBe('warning');
    expect(getToasts().filter((t) => t.type === 'error')).toHaveLength(0);
    expect(env.container.querySelector('#article-bulk-1')).toBeNull();
    expect(env.container.querySelector('#article-bulk-500')).toBeNull();
    expect(env.container.querySelector('#article-bulk-501')).not.toBeNull();
    expect(snapshotDeltas).toEqual([-501, 1, 500, -501, 1]);

    await enqueuePartialToast!.action!.run();
    flushSync();
    await tick();

    expect(env.container.querySelector('#article-bulk-1')).not.toBeNull();
    expect(env.container.querySelector('#article-bulk-500')).not.toBeNull();
    expect(snapshotDeltas).toEqual([-501, 1, 500, -501, 1, 500]);

    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
  });

  it('queues unread only for changed chunks during multi-chunk transient Undo in ArticleList', async () => {
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    const targetArticles = Array.from({ length: 501 }, (_, idx) => ({
      id: `unchanged-${idx + 1}`,
      url: `https://example.com/unchanged-${idx + 1}`,
      title: `Mixed Story ${idx + 1}`,
      feed_title: 'Feed Mixed',
      read: false,
      saved: false,
      hidden: false,
    }));
    const anchorArticle = {
      id: 'unchanged-anchor',
      url: 'https://example.com/unchanged-anchor',
      title: 'Mixed Anchor',
      feed_title: 'Feed Mixed',
      read: false,
      saved: false,
      hidden: false,
    };
    const firstChunkIds = targetArticles.slice(0, 500).map((item) => item.id);

    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: [...targetArticles, anchorArticle],
        unreadOnly: true,
        showInfiniteScroll: false,
      },
    });
    flushSync();

    // Chunk 1 was already read on the server; only Chunk 2 (unchanged-501) actually changed
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-dom-already-read-1',
          changes: firstChunkIds.map((articleId) => ({
            articleId,
            changed: false,
          })),
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-dom-changed-2',
          changes: [{ articleId: 'unchanged-501', changed: true }],
        }),
      )
      .mockResolvedValueOnce(
        new Response('Service Unavailable', { status: 503 }),
      );

    const anchorAboveBtn = env.container.querySelector<HTMLButtonElement>(
      '#article-unchanged-anchor button[aria-label="Mark above as read Mixed Anchor"]',
    );
    anchorAboveBtn!.click();
    flushSync();
    await tick();

    let undoToast: ReturnType<typeof getToasts>[number] | undefined;
    await vi.waitFor(() => {
      undoToast = getToasts().find((t) => t.action?.label === 'Undo');
      expect(undoToast?.message).toBe('Marked 1 article as read');
    });

    offlineMocks.enqueueOfflineMutation.mockClear();
    await undoToast!.action!.run();
    flushSync();
    await tick();

    expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledTimes(1);
    expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledWith(
      'admin',
      expect.objectContaining({
        articleId: 'unchanged-501',
        type: 'unread',
      }),
    );
    // Only the changed article is restored; already-read chunk 1 articles remain out of the unread-only list
    expect(
      env.container.querySelector('#article-unchanged-501'),
    ).not.toBeNull();
    expect(env.container.querySelector('#article-unchanged-1')).toBeNull();
    expect(env.container.querySelector('#article-unchanged-500')).toBeNull();
  });

  it('renders expandable Also in N feeds badge with sibling feeds and discussion links and propagates read/hide/thumbs_down to all cluster members', async () => {
    csrfMocks.fetchWithCsrf.mockImplementation(
      async (input: string | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/article-state') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            articleIds?: string[];
            articleId?: string;
            action?: string;
          };
          const ids =
            body.articleIds ?? (body.articleId ? [body.articleId] : []);
          return new Response(
            JSON.stringify({
              operationId: `op-${body.action ?? 'read'}`,
              serverRevision: 100,
              changes: ids.map((id) => ({
                articleId: id,
                changed: true,
                before: {
                  read: false,
                  saved: false,
                  hidden: false,
                  thumbsUp: false,
                  thumbsDown: false,
                },
                after: {
                  read: body.action === 'read',
                  saved: false,
                  hidden: body.action === 'hide' || body.action === 'reject',
                  thumbsUp: false,
                  thumbsDown: body.action === 'reject',
                },
              })),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    );

    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: [
          {
            id: 'rep-story',
            url: 'https://blog.example.com/clustered',
            title: 'Clustered Launch Story',
            feed_id: 'feed-blog',
            feed_title: 'Source Blog',
            feed_open_mode: 'app',
            published_at: Date.now() - 60_000,
            read: false,
            clusterMembers: [
              {
                id: 'sib-hn',
                feedId: 'feed-hn',
                feedTitle: 'Hacker News',
                url: 'https://news.ycombinator.com/item?id=555',
                commentsUrl: 'https://news.ycombinator.com/item?id=555',
                read: false,
              },
              {
                id: 'sib-lobsters',
                feedId: 'feed-lobsters',
                feedTitle: 'Lobsters',
                url: 'https://lobste.rs/s/xyz',
                commentsUrl: 'https://lobste.rs/s/xyz',
                read: false,
              },
            ],
          },
          {
            id: 'solo-story',
            url: 'https://blog.example.com/solo',
            title: 'Unclustered Story',
            feed_id: 'feed-blog',
            feed_title: 'Source Blog',
            feed_open_mode: 'app',
            published_at: Date.now() - 120_000,
            read: false,
          },
        ],
        totalPages: 1,
        initialHasMore: false,
      },
    });
    flushSync();

    // Unclustered card has no cluster toggle badge.
    expect(
      env.container.querySelector('[data-cluster-toggle="solo-story"]'),
    ).toBeNull();

    // Clustered card renders "Also in 2 feeds" badge with aria-expanded="false".
    const toggleBtn = env.container.querySelector<HTMLButtonElement>(
      '[data-cluster-toggle="rep-story"]',
    );
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Also in 2 feeds',
    );
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(toggleBtn?.getAttribute('aria-controls')).toBe(
      'cluster-sources-rep-story',
    );
    expect(toggleBtn?.classList.contains('min-h-11')).toBe(true);
    expect(toggleBtn?.classList.contains('md:min-h-0')).toBe(true);
    expect(
      env.container.querySelector('[data-cluster-panel="rep-story"]'),
    ).toBeNull();

    // Expanding via click reveals sibling feed names, copy links, and discussion links.
    toggleBtn!.click();
    flushSync();
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');
    const panel = env.container.querySelector<HTMLElement>(
      '[data-cluster-panel="rep-story"]',
    );
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain('Hacker News');
    expect(panel?.textContent).toContain('Lobsters');
    const copyLinkEls = Array.from(
      panel!.querySelectorAll<HTMLAnchorElement>('a[href^="/articles/"]'),
    );
    const copyLinks = copyLinkEls.map((a) => a.getAttribute('href'));
    expect(copyLinks).toEqual([
      '/articles/sib-hn?from=%2F',
      '/articles/sib-lobsters?from=%2F',
    ]);
    for (const link of copyLinkEls) {
      expect(link.classList.contains('min-h-11')).toBe(true);
      expect(link.classList.contains('md:min-h-0')).toBe(true);
    }
    const discussionLinkEls = Array.from(
      panel!.querySelectorAll<HTMLAnchorElement>('a[target="_blank"]'),
    );
    const discussionLinks = discussionLinkEls.map((a) =>
      a.getAttribute('href'),
    );
    expect(discussionLinks).toEqual([
      'https://news.ycombinator.com/item?id=555',
      'https://lobste.rs/s/xyz',
    ]);
    for (const link of discussionLinkEls) {
      expect(link.classList.contains('min-h-11')).toBe(true);
      expect(link.classList.contains('md:min-h-0')).toBe(true);
    }

    // Collapsing back via click hides the panel again.
    toggleBtn!.click();
    flushSync();
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(
      env.container.querySelector('[data-cluster-panel="rep-story"]'),
    ).toBeNull();

    // Marking the clustered card read propagates all member IDs to /api/article-state.
    const markReadBtn = env.container.querySelector<HTMLButtonElement>(
      '#article-rep-story button[aria-label="Mark as read Clustered Launch Story"]',
    );
    expect(markReadBtn).not.toBeNull();
    markReadBtn!.click();
    flushSync();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    const readBody = JSON.parse(
      String(
        (csrfMocks.fetchWithCsrf.mock.calls[0] as [string, RequestInit])?.[1]
          ?.body ?? '{}',
      ),
    ) as {
      articleIds: string[];
      feedbackArticleIds?: string[];
      action: string;
    };
    expect(readBody.articleIds).toEqual([
      'rep-story',
      'sib-hn',
      'sib-lobsters',
    ]);
    expect(readBody.feedbackArticleIds).toEqual(['rep-story']);
    expect(readBody.action).toBe('read');

    // Hiding the clustered card also propagates all member IDs while scoping feedback to the primary card.
    await vi.waitFor(() => {
      const btn = env.container.querySelector<HTMLButtonElement>(
        '#article-rep-story button[aria-label="Hide Clustered Launch Story"]',
      );
      expect(btn).not.toBeNull();
      expect(btn?.getAttribute('aria-disabled')).not.toBe('true');
    });
    csrfMocks.fetchWithCsrf.mockClear();
    const hideBtn = env.container.querySelector<HTMLButtonElement>(
      '#article-rep-story button[aria-label="Hide Clustered Launch Story"]',
    );
    hideBtn!.click();
    flushSync();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    const hideBody = JSON.parse(
      String(
        (csrfMocks.fetchWithCsrf.mock.calls[0] as [string, RequestInit])?.[1]
          ?.body ?? '{}',
      ),
    ) as {
      articleIds: string[];
      feedbackArticleIds?: string[];
      action: string;
    };
    expect(hideBody.articleIds).toEqual([
      'rep-story',
      'sib-hn',
      'sib-lobsters',
    ]);
    expect(hideBody.feedbackArticleIds).toEqual(['rep-story']);
    expect(hideBody.action).toBe('hide');
  });

  it('scopes feedbackArticleIds to the primary card when clicking Dislike and hide on a clustered card', async () => {
    csrfMocks.fetchWithCsrf.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            operationId: 'op-cluster-reject',
            serverRevision: 2,
            changes: [
              { articleId: 'rep-story', changed: true },
              { articleId: 'sib-hn', changed: true },
              { articleId: 'sib-lobsters', changed: true },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: [
          {
            id: 'rep-story',
            url: 'https://blog.example.com/launch',
            title: 'Clustered Dislike Story',
            feed_id: 'feed-primary',
            feed_title: 'Primary Tech',
            feed_open_mode: 'app',
            published_at: Date.now() - 60_000,
            read: false,
            clusterMembers: [
              {
                id: 'sib-hn',
                feedId: 'feed-hn',
                feedTitle: 'Hacker News',
                url: 'https://news.ycombinator.com/item?id=1',
                commentsUrl: 'https://news.ycombinator.com/item?id=1',
                read: false,
              },
              {
                id: 'sib-lobsters',
                feedId: 'feed-lobsters',
                feedTitle: 'Lobsters',
                url: 'https://lobste.rs/s/abc',
                commentsUrl: 'https://lobste.rs/s/abc',
                read: false,
              },
            ],
          },
        ],
        totalPages: 1,
        initialHasMore: false,
      },
    });
    flushSync();

    const dislikeBtn = env.container.querySelector<HTMLButtonElement>(
      '#article-rep-story button[aria-label="Dislike and hide Clustered Dislike Story"]',
    );
    expect(dislikeBtn).not.toBeNull();
    dislikeBtn!.click();
    flushSync();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    const dislikeBody = JSON.parse(
      String(
        (csrfMocks.fetchWithCsrf.mock.calls[0] as [string, RequestInit])?.[1]
          ?.body ?? '{}',
      ),
    ) as {
      articleIds: string[];
      feedbackArticleIds?: string[];
      action: string;
    };
    expect(dislikeBody.articleIds).toEqual([
      'rep-story',
      'sib-hn',
      'sib-lobsters',
    ]);
    expect(dislikeBody.feedbackArticleIds).toEqual(['rep-story']);
    expect(dislikeBody.action).toBe('reject');
  });

  it('keeps j/k/Space/Enter focus on the lead a.article-card-link when a cluster is expanded and opens sibling commentsUrl with c', async () => {
    let registeredShortcut:
      ((event: ShortcutKeyEvent) => boolean | void) | undefined;
    const shortcutShell: ShortcutShellContext = {
      registerViewHandler: (handler) => {
        registeredShortcut = handler.onShortcut;
        return () => {
          registeredShortcut = undefined;
        };
      },
      focusMainContent: () => undefined,
    };

    mounted = mount(ArticleList, {
      target: env.container,
      context: new Map<unknown, unknown>([
        [SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell],
      ]),
      props: {
        articles: [
          {
            id: 'rep-kbd',
            url: 'https://blog.example.com/launch',
            title: 'Lead Launch Story',
            feed_id: 'feed-blog',
            feed_title: 'Source Blog',
            feed_open_mode: 'app',
            published_at: Date.now() - 60_000,
            read: false,
            clusterMembers: [
              {
                id: 'sib-kbd-hn',
                feedId: 'feed-hn',
                feedTitle: 'Hacker News',
                url: 'https://news.ycombinator.com/item?id=999',
                commentsUrl: 'https://news.ycombinator.com/item?id=999',
                read: false,
              },
            ],
          },
          {
            id: 'solo-kbd',
            url: 'https://blog.example.com/next',
            title: 'Second Story',
            feed_id: 'feed-blog',
            feed_title: 'Source Blog',
            feed_open_mode: 'app',
            published_at: Date.now() - 120_000,
            read: false,
          },
        ],
        totalPages: 1,
        initialHasMore: false,
      },
    });
    flushSync();

    const toggleBtn = env.container.querySelector<HTMLButtonElement>(
      '[data-cluster-toggle="rep-kbd"]',
    );
    expect(toggleBtn).not.toBeNull();
    toggleBtn!.click();
    flushSync();

    const leadCardLink = env.container.querySelector<HTMLAnchorElement>(
      '#article-rep-kbd a.article-card-link',
    );
    const secondCardLink = env.container.querySelector<HTMLAnchorElement>(
      '#article-solo-kbd a.article-card-link',
    );
    expect(leadCardLink).not.toBeNull();
    expect(secondCardLink).not.toBeNull();

    const makeKeyEvent = (
      key: string,
      target: EventTarget | null = env.document.activeElement,
    ): ShortcutKeyEvent => ({
      key,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      defaultPrevented: false,
      target,
      preventDefault: vi.fn(),
    });

    // `j` from unfocused state focuses the lead article's a.article-card-link, not the sibling link in [data-cluster-panel].
    expect(registeredShortcut?.(makeKeyEvent('j', env.document.body))).toBe(
      true,
    );
    expect(env.document.activeElement).toBe(leadCardLink);

    // `Space` on the focused lead link opens the lead story.
    const spaceEv = makeKeyEvent(' ', env.document.activeElement);
    expect(registeredShortcut?.(spaceEv)).toBe(true);
    expect(spaceEv.preventDefault).toHaveBeenCalledTimes(1);
    await tick();
    await vi.waitFor(() => {
      expect(navMocks.goto).toHaveBeenCalledWith(
        expect.stringContaining('/articles/rep-kbd'),
      );
    });

    // `Enter` activation (native click on the focused anchor) also opens the lead story, not the sibling.
    navMocks.goto.mockClear();
    const enterClick = dispatchPointerMouseEvent(
      env,
      env.document.activeElement as Element,
      'click',
      { button: 0, detail: 0 },
    );
    expect(enterClick.defaultPrevented).toBe(true);
    await tick();
    await vi.waitFor(() => {
      expect(navMocks.goto).toHaveBeenCalledWith(
        expect.stringContaining('/articles/rep-kbd'),
      );
    });

    // `j` then `k` moves to second story and back to the expanded cluster's lead a.article-card-link.
    expect(registeredShortcut?.(makeKeyEvent('j'))).toBe(true);
    expect(env.document.activeElement).toBe(secondCardLink);
    expect(registeredShortcut?.(makeKeyEvent('k'))).toBe(true);
    expect(env.document.activeElement).toBe(leadCardLink);

    // `c` shortcut uses resolveMergedDiscussionUrl and opens the sibling's commentsUrl.
    const cEv = makeKeyEvent('c', leadCardLink);
    expect(registeredShortcut?.(cEv)).toBe(true);
    expect(cEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(windowOpenMock).toHaveBeenCalledWith(
      'https://news.ycombinator.com/item?id=999',
      '_blank',
      'noopener,noreferrer',
    );
  });

  it('routes cluster sibling link clicks through openArticle (preserving streamOrigin, modified/middle clicks, and offline modal/toast fallbacks)', async () => {
    const openCachedArticle = vi.fn(async () => undefined);
    const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      'onLine',
    );
    const setNavigatorOnline = (online: boolean) => {
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        get: () => online,
      });
    };

    try {
      setNavigatorOnline(true);
      mounted = mount(ArticleList, {
        target: env.container,
        context: new Map<unknown, unknown>([
          ['openCachedArticle', openCachedArticle],
        ]),
        props: {
          streamOrigin: '/saved',
          articles: [
            {
              id: 'rep-offline',
              url: 'https://blog.example.com/offline-story',
              title: 'Offline Cluster Story',
              summary: 'Lead summary that must not leak',
              author: 'Lead Author',
              saved: true,
              thumbs_up: true,
              feed_id: 'feed-blog',
              feed_title: 'Source Blog',
              feed_open_mode: 'tab',
              published_at: Date.now() - 60_000,
              read: false,
              clusterMembers: [
                {
                  id: 'sib-offline-hn',
                  feedId: 'feed-hn',
                  feedTitle: 'Hacker News',
                  url: 'https://news.ycombinator.com/item?id=777',
                  commentsUrl: 'https://news.ycombinator.com/item?id=777',
                  read: false,
                },
              ],
            },
          ],
          totalPages: 1,
          initialHasMore: false,
        },
      });
      flushSync();

      env.container
        .querySelector<HTMLButtonElement>(
          '[data-cluster-toggle="rep-offline"]',
        )!
        .click();
      flushSync();

      const siblingLink = env.container.querySelector<HTMLAnchorElement>(
        '[data-cluster-panel="rep-offline"] a[href^="/articles/"]',
      );
      expect(siblingLink).not.toBeNull();
      expect(siblingLink?.getAttribute('href')).toBe(
        '/articles/sib-offline-hn?from=%2Fsaved',
      );

      // Ctrl-click preserves native new-tab opening and writes reader queue.
      const ctrlClick = dispatchPointerMouseEvent(env, siblingLink!, 'click', {
        button: 0,
        ctrlKey: true,
      });
      expect(ctrlClick.defaultPrevented).toBe(false);
      expect(navMocks.goto).not.toHaveBeenCalled();
      expect(sessionStorageMock.getItem(READER_QUEUE_STORAGE_KEY)).toContain(
        'rep-offline',
      );

      // Middle-click (auxclick) preserves native new-tab opening and writes reader queue.
      sessionStorageMock.clear();
      const middleClick = dispatchPointerMouseEvent(
        env,
        siblingLink!,
        'auxclick',
        { button: 1 },
      );
      expect(middleClick.defaultPrevented).toBe(false);
      expect(navMocks.goto).not.toHaveBeenCalled();
      expect(sessionStorageMock.getItem(READER_QUEUE_STORAGE_KEY)).toContain(
        'rep-offline',
      );

      // Unmodified online click routes through openArticle with forceReader: true and streamOrigin.
      const onlineClick = dispatchPointerMouseEvent(
        env,
        siblingLink!,
        'click',
        { button: 0 },
      );
      expect(onlineClick.defaultPrevented).toBe(true);
      await tick();
      await vi.waitFor(() => {
        expect(navMocks.goto).toHaveBeenCalledWith(
          '/articles/sib-offline-hn?mode=app&from=%2Fsaved',
        );
      });

      // Online goto failure fallback for an uncached sibling shows offline toast instead of lead content.
      for (const toast of [...getToasts()]) {
        removeToast(toast.id);
      }
      navMocks.goto.mockRejectedValueOnce(new Error('Network offline'));
      offlineMocks.getCachedArticleById.mockResolvedValueOnce(null);
      openCachedArticle.mockClear();
      offlineMocks.enqueueOfflineMutation.mockClear();

      const gotoFallbackClick = dispatchPointerMouseEvent(
        env,
        siblingLink!,
        'click',
        { button: 0 },
      );
      expect(gotoFallbackClick.defaultPrevented).toBe(true);
      await tick();
      await vi.waitFor(() => {
        expect(
          getToasts().some(
            (t) =>
              t.type === 'error' &&
              t.message === 'Could not open article offline',
          ),
        ).toBe(true);
      });
      expect(openCachedArticle).not.toHaveBeenCalled();
      expect(offlineMocks.enqueueOfflineMutation).not.toHaveBeenCalled();
      expect(
        env.container.querySelector('[data-cluster-panel="rep-offline"]')
          ?.textContent,
      ).not.toContain('Read');

      // Offline click on an uncached sibling shows offline toast without opening modal or queueing outbox writes.
      for (const toast of [...getToasts()]) {
        removeToast(toast.id);
      }
      navMocks.goto.mockClear();
      openCachedArticle.mockClear();
      offlineMocks.enqueueOfflineMutation.mockClear();
      offlineMocks.getCachedArticleById.mockResolvedValueOnce(null);
      setNavigatorOnline(false);

      const uncachedOfflineClick = dispatchPointerMouseEvent(
        env,
        siblingLink!,
        'click',
        { button: 0 },
      );
      expect(uncachedOfflineClick.defaultPrevented).toBe(true);
      await tick();
      await vi.waitFor(() => {
        expect(
          getToasts().some(
            (t) =>
              t.type === 'error' &&
              t.message === 'Could not open article offline',
          ),
        ).toBe(true);
      });
      expect(openCachedArticle).not.toHaveBeenCalled();
      expect(offlineMocks.enqueueOfflineMutation).not.toHaveBeenCalled();
      expect(navMocks.goto).not.toHaveBeenCalled();
      expect(
        env.container.querySelector('[data-cluster-panel="rep-offline"]')
          ?.textContent,
      ).not.toContain('Read');

      // Offline click on a cached sibling opens its real cached record, queues open without articleSnapshot, and updates Read badge immediately.
      offlineMocks.getCachedArticleById.mockResolvedValueOnce({
        id: 'sib-offline-hn',
        feed_id: 'feed-hn',
        feed_title: 'Hacker News',
        url: 'https://news.ycombinator.com/item?id=777',
        comments_url: 'https://news.ycombinator.com/item?id=777',
        title: 'Real Cached HN Sibling Title',
        summary: 'Real cached sibling summary',
        author: 'HN Author',
        read: false,
        saved: false,
        thumbs_up: false,
      });

      const cachedOfflineClick = dispatchPointerMouseEvent(
        env,
        siblingLink!,
        'click',
        { button: 0 },
      );
      expect(cachedOfflineClick.defaultPrevented).toBe(true);
      await tick();
      await vi.waitFor(() => {
        expect(openCachedArticle).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'sib-offline-hn',
            feed_id: 'feed-hn',
            feed_title: 'Hacker News',
            url: 'https://news.ycombinator.com/item?id=777',
            comments_url: 'https://news.ycombinator.com/item?id=777',
            title: 'Real Cached HN Sibling Title',
            summary: 'Real cached sibling summary',
            author: 'HN Author',
            read: true,
            saved: false,
            thumbs_up: false,
          }),
          { origin: '/saved' },
        );
      });
      expect(offlineMocks.getCachedArticleById).toHaveBeenCalledWith(
        'admin',
        'sib-offline-hn',
      );
      expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledWith(
        'admin',
        {
          articleId: 'sib-offline-hn',
          type: 'open',
          hideOnOpen: false,
        },
      );
      const queuedMutation = offlineMocks.enqueueOfflineMutation.mock
        .calls[0]?.[1] as Record<string, unknown> | undefined;
      expect(queuedMutation?.articleSnapshot).toBeUndefined();
      expect(navMocks.goto).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(
          env.container.querySelector('[data-cluster-panel="rep-offline"]')
            ?.textContent,
        ).toContain('Read');
      });

      // Offline click without openCachedArticle shows error toast instead of navigating.
      await unmount(mounted);
      mounted = null;
      navMocks.goto.mockClear();

      mounted = mount(ArticleList, {
        target: env.container,
        props: {
          streamOrigin: '/saved',
          articles: [
            {
              id: 'rep-offline-no-modal',
              url: 'https://blog.example.com/offline-story-2',
              title: 'Offline No Modal Story',
              feed_id: 'feed-blog',
              feed_title: 'Source Blog',
              feed_open_mode: 'app',
              published_at: Date.now() - 60_000,
              read: false,
              clusterMembers: [
                {
                  id: 'sib-offline-no-modal',
                  feedId: 'feed-hn',
                  feedTitle: 'Hacker News',
                  url: 'https://news.ycombinator.com/item?id=778',
                  read: false,
                },
              ],
            },
          ],
          totalPages: 1,
          initialHasMore: false,
        },
      });
      flushSync();

      env.container
        .querySelector<HTMLButtonElement>(
          '[data-cluster-toggle="rep-offline-no-modal"]',
        )!
        .click();
      flushSync();

      const noModalSiblingLink = env.container.querySelector<HTMLAnchorElement>(
        '[data-cluster-panel="rep-offline-no-modal"] a[href^="/articles/"]',
      );
      expect(noModalSiblingLink).not.toBeNull();

      const offlineToastClick = dispatchPointerMouseEvent(
        env,
        noModalSiblingLink!,
        'click',
        { button: 0 },
      );
      expect(offlineToastClick.defaultPrevented).toBe(true);
      await tick();
      expect(navMocks.goto).not.toHaveBeenCalled();
      expect(
        getToasts().some(
          (t) =>
            t.type === 'error' &&
            t.message === 'Could not open article offline',
        ),
      ).toBe(true);
    } finally {
      if (originalOnLineDescriptor) {
        Object.defineProperty(navigator, 'onLine', originalOnLineDescriptor);
      } else {
        Object.defineProperty(navigator, 'onLine', {
          configurable: true,
          get: () => true,
        });
      }
    }
  });
  it('expands clusterMembers on positional mark-read with undo and partial batch rollback', async () => {
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    const articles = [
      {
        id: 'pos-lead-1',
        url: 'https://blog.example.com/pos-lead-1',
        title: 'Clustered Positional One',
        feed_id: 'feed-blog',
        feed_title: 'Source Blog',
        feed_open_mode: 'app' as const,
        published_at: Date.now() - 60_000,
        read: true,
        clusterMembers: [
          {
            id: 'pos-sib-1',
            feedId: 'feed-hn',
            feedTitle: 'Hacker News',
            url: 'https://news.ycombinator.com/item?id=101',
            commentsUrl: 'https://news.ycombinator.com/item?id=101',
            read: false,
          },
          {
            id: 'pos-sib-2',
            feedId: 'feed-lobsters',
            feedTitle: 'Lobsters',
            url: 'https://lobste.rs/s/102',
            commentsUrl: 'https://lobste.rs/s/102',
            read: false,
          },
        ],
      },
      {
        id: 'pos-anchor',
        url: 'https://blog.example.com/pos-anchor',
        title: 'Positional Anchor',
        feed_id: 'feed-blog',
        feed_title: 'Source Blog',
        feed_open_mode: 'app' as const,
        published_at: Date.now() - 120_000,
        read: false,
      },
    ];

    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-pos-cluster-1',
          serverRevision: 10,
          changes: [
            {
              articleId: 'pos-sib-1',
              changed: true,
              after: {
                read: true,
                saved: false,
                hidden: false,
                thumbsUp: false,
                thumbsDown: false,
              },
            },
            {
              articleId: 'pos-sib-2',
              changed: true,
              after: {
                read: true,
                saved: false,
                hidden: false,
                thumbsUp: false,
                thumbsDown: false,
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: ['pos-sib-1', 'pos-sib-2'],
          conflicts: [],
          serverRevision: 11,
        }),
      );

    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles,
        totalPages: 1,
        initialHasMore: false,
      },
    });
    flushSync();
    env.container
      .querySelector<HTMLButtonElement>('[data-cluster-toggle="pos-lead-1"]')!
      .click();
    flushSync();

    const markAboveBtn = env.container.querySelector<HTMLButtonElement>(
      '#article-pos-anchor button[aria-label="Mark above as read Positional Anchor"]',
    );
    expect(markAboveBtn).not.toBeNull();
    markAboveBtn!.click();
    flushSync();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    const batchBody = JSON.parse(
      String(
        (csrfMocks.fetchWithCsrf.mock.calls[0] as [string, RequestInit])?.[1]
          ?.body ?? '{}',
      ),
    ) as { articleIds: string[]; action: string };
    expect(batchBody.articleIds).toEqual(['pos-sib-1', 'pos-sib-2']);
    expect(batchBody.action).toBe('read');
    expect(
      env.container.querySelector(
        '#article-pos-lead-1 button[aria-label="Mark as unread Clustered Positional One"]',
      ),
    ).not.toBeNull();
    expect(
      env.container.querySelector('[data-cluster-panel="pos-lead-1"]')
        ?.textContent,
    ).toContain('Read');

    // Undo restores the targeted clusterMembers while leaving the read lead alone.
    await vi.waitFor(() => {
      expect(getToasts().some((t) => t.action?.label === 'Undo')).toBe(true);
    });
    offlineMocks.cacheArticles.mockClear();
    offlineMocks.applyMutationsToCachedArticles.mockClear();
    const undoToast = getToasts().find((t) => t.action?.label === 'Undo');
    await undoToast!.action!.run();
    flushSync();

    await vi.waitFor(() => {
      expect(
        env.container.querySelector(
          '#article-pos-lead-1 button[aria-label="Mark as unread Clustered Positional One"]',
        ),
      ).not.toBeNull();
      expect(
        env.container.querySelector('[data-cluster-panel="pos-lead-1"]')
          ?.textContent,
      ).not.toContain('Read');
    });

    // Undo caches only the real top-level article and updates cluster siblings via applyMutationsToCachedArticles without fallbackArticle.
    expect(offlineMocks.cacheArticles).toHaveBeenCalledWith('admin', [
      expect.objectContaining({ id: 'pos-lead-1' }),
    ]);
    const cachedIds = (
      offlineMocks.cacheArticles.mock.calls[0]?.[1] as Array<{ id: string }>
    ).map((item) => item.id);
    expect(cachedIds).toEqual(['pos-lead-1']);
    expect(offlineMocks.applyMutationsToCachedArticles).toHaveBeenCalledWith(
      'admin',
      [
        { articleId: 'pos-sib-1', type: 'unread' },
        { articleId: 'pos-sib-2', type: 'unread' },
      ],
    );

    // A failed batch restores the targeted clusterMembers and preserves the read lead.
    csrfMocks.fetchWithCsrf.mockClear();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Invalid request' }, { status: 400 }),
    );
    const markAboveRetry = env.container.querySelector<HTMLButtonElement>(
      '#article-pos-anchor button[aria-label="Mark above as read Positional Anchor"]',
    );
    markAboveRetry!.click();
    flushSync();

    await vi.waitFor(() => {
      expect(
        env.container.querySelector(
          '#article-pos-lead-1 button[aria-label="Mark as unread Clustered Positional One"]',
        ),
      ).not.toBeNull();
      expect(
        env.container.querySelector('[data-cluster-panel="pos-lead-1"]')
          ?.textContent,
      ).not.toContain('Read');
    });
  });

  it('queues offline positional mark-read without synthetic sibling snapshots', async () => {
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      'onLine',
    );
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => false,
    });

    try {
      mounted = mount(ArticleList, {
        target: env.container,
        props: {
          articles: [
            {
              id: 'offline-pos-lead',
              url: 'https://blog.example.com/offline-pos-lead',
              title: 'Offline Lead Story',
              summary: 'Lead summary',
              saved: true,
              feed_id: 'feed-blog',
              feed_title: 'Source Blog',
              feed_open_mode: 'app' as const,
              published_at: Date.now() - 60_000,
              read: false,
              clusterMembers: [
                {
                  id: 'offline-pos-sib',
                  feedId: 'feed-hn',
                  feedTitle: 'Hacker News',
                  url: 'https://news.ycombinator.com/item?id=505',
                  read: false,
                },
              ],
            },
            {
              id: 'offline-pos-anchor',
              url: 'https://blog.example.com/offline-pos-anchor',
              title: 'Offline Anchor',
              feed_id: 'feed-blog',
              feed_title: 'Source Blog',
              feed_open_mode: 'app' as const,
              published_at: Date.now() - 120_000,
              read: false,
            },
          ],
          totalPages: 1,
          initialHasMore: false,
        },
      });
      flushSync();

      const markAboveBtn = env.container.querySelector<HTMLButtonElement>(
        '#article-offline-pos-anchor button[aria-label="Mark above as read Offline Anchor"]',
      );
      expect(markAboveBtn).not.toBeNull();
      markAboveBtn!.click();
      flushSync();

      await vi.waitFor(() => {
        expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledTimes(2);
      });
      const queuedByArticleId = new Map(
        offlineMocks.enqueueOfflineMutation.mock.calls.map((call) => {
          const payload = call[1] as {
            articleId: string;
            type: string;
            articleSnapshot?: Record<string, unknown>;
          };
          return [payload.articleId, payload] as const;
        }),
      );
      expect(
        queuedByArticleId.get('offline-pos-lead')?.articleSnapshot,
      ).toMatchObject({
        id: 'offline-pos-lead',
        title: 'Offline Lead Story',
      });
      expect(
        queuedByArticleId.get('offline-pos-sib')?.articleSnapshot,
      ).toBeUndefined();
    } finally {
      if (originalOnLineDescriptor) {
        Object.defineProperty(navigator, 'onLine', originalOnLineDescriptor);
      } else {
        Object.defineProperty(navigator, 'onLine', {
          configurable: true,
          get: () => true,
        });
      }
    }
  });

  it('propagates clusterMembers on online external opens and offline modal opens', async () => {
    const prevGlobalSettings = pageState.page.data.globalSettings;
    pageState.page.data.globalSettings = {
      ...(prevGlobalSettings ?? {}),
      hideOnOpen: false,
    };

    try {
      csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
        Response.json({ success: true, read: true, hidden: false }),
      );

      mounted = mount(ArticleList, {
        target: env.container,
        props: {
          articles: [
            {
              id: 'ext-cluster-lead',
              url: 'https://publisher.example.com/ext-cluster',
              title: 'External Clustered Story',
              feed_id: 'feed-blog',
              feed_title: 'Source Blog',
              feed_open_mode: 'tab',
              published_at: Date.now() - 60_000,
              read: false,
              clusterMembers: [
                {
                  id: 'ext-cluster-sib-1',
                  feedId: 'feed-hn',
                  feedTitle: 'Hacker News',
                  url: 'https://news.ycombinator.com/item?id=777',
                  commentsUrl: 'https://news.ycombinator.com/item?id=777',
                  read: false,
                },
                {
                  id: 'ext-cluster-sib-2',
                  feedId: 'feed-lobsters',
                  feedTitle: 'Lobsters',
                  url: 'https://lobste.rs/s/778',
                  commentsUrl: 'https://lobste.rs/s/778',
                  read: false,
                },
              ],
            },
          ],
          totalPages: 1,
          initialHasMore: false,
        },
      });
      flushSync();

      const extLink = env.container.querySelector<HTMLAnchorElement>(
        '#article-ext-cluster-lead a.article-card-link',
      );
      expect(extLink).not.toBeNull();
      extLink!.click();
      flushSync();

      await vi.waitFor(() => {
        expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
          '/api/interactions',
          expect.objectContaining({ method: 'POST' }),
        );
      });
      const openBody = JSON.parse(
        String(
          (csrfMocks.fetchWithCsrf.mock.calls[0] as [string, RequestInit])?.[1]
            ?.body ?? '{}',
        ),
      ) as {
        articleId: string;
        articleIds?: string[];
        feedbackArticleIds?: string[];
        type: string;
      };
      expect(openBody.type).toBe('open');
      expect(openBody.articleId).toBe('ext-cluster-lead');
      expect(openBody.articleIds).toEqual([
        'ext-cluster-lead',
        'ext-cluster-sib-1',
        'ext-cluster-sib-2',
      ]);
      expect(openBody.feedbackArticleIds).toEqual(['ext-cluster-lead']);

      // Unmount and verify offline modal open enqueues per-ID open mutations with suffixed idempotency keys.
      await unmount(mounted);
      mounted = null;
      offlineMocks.enqueueOfflineMutation.mockClear();

      const originalOnLine = Object.getOwnPropertyDescriptor(
        navigator,
        'onLine',
      );
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        value: false,
      });
      const openCachedArticle = vi.fn(async () => undefined);

      try {
        mounted = mount(ArticleList, {
          target: env.container,
          context: new Map<unknown, unknown>([
            ['openCachedArticle', openCachedArticle],
          ]),
          props: {
            articles: [
              {
                id: 'off-cluster-lead',
                url: 'https://publisher.example.com/off-cluster',
                title: 'Offline Clustered Story',
                feed_id: 'feed-blog',
                feed_title: 'Source Blog',
                feed_open_mode: 'app',
                published_at: Date.now() - 60_000,
                read: false,
                clusterMembers: [
                  {
                    id: 'off-cluster-sib-1',
                    feedId: 'feed-hn',
                    feedTitle: 'Hacker News',
                    url: 'https://news.ycombinator.com/item?id=888',
                    commentsUrl: 'https://news.ycombinator.com/item?id=888',
                    read: false,
                  },
                ],
              },
            ],
            totalPages: 1,
            initialHasMore: false,
          },
        });
        flushSync();

        const offlineLink = env.container.querySelector<HTMLAnchorElement>(
          '#article-off-cluster-lead a',
        );
        expect(offlineLink).not.toBeNull();
        offlineLink!.click();
        flushSync();

        await vi.waitFor(() => {
          expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledTimes(2);
        });
        const firstCall = offlineMocks.enqueueOfflineMutation.mock
          .calls[0] as unknown as [
          string,
          {
            articleId: string;
            idempotencyKey: string;
            articleSnapshot?: unknown;
            feedbackArticleIds?: string[];
          },
        ];
        const secondCall = offlineMocks.enqueueOfflineMutation.mock
          .calls[1] as unknown as [
          string,
          {
            articleId: string;
            idempotencyKey: string;
            articleSnapshot?: unknown;
            feedbackArticleIds?: string[];
          },
        ];
        expect(firstCall[1].articleId).toBe('off-cluster-lead');
        expect(firstCall[1].articleSnapshot).toBeDefined();
        expect(firstCall[1].feedbackArticleIds).toBeUndefined();
        expect(secondCall[1].articleId).toBe('off-cluster-sib-1');
        expect(secondCall[1].idempotencyKey).toBe(
          `${firstCall[1].idempotencyKey}:off-cluster-sib-1`,
        );
        expect(secondCall[1].articleSnapshot).toBeUndefined();
        expect(secondCall[1].feedbackArticleIds).toEqual([]);
      } finally {
        if (originalOnLine) {
          Object.defineProperty(navigator, 'onLine', originalOnLine);
        } else {
          Object.defineProperty(navigator, 'onLine', {
            configurable: true,
            value: true,
          });
        }
      }
    } finally {
      pageState.page.data.globalSettings = prevGlobalSettings;
    }
  });

  it('deduplicates folded clusterMembers IDs during appendCachedFallbackArticles', async () => {
    offlineMocks.getCachedArticles.mockResolvedValueOnce([
      {
        id: 'fallback-sib-hn',
        feed_id: 'feed-hn',
        feed_title: 'Hacker News',
        title: 'Folded Sibling Duplicate',
        url: 'https://news.ycombinator.com/item?id=999',
        fetched_at: 1_500_000,
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'fallback-unique-story',
        feed_id: 'feed-other',
        feed_title: 'Other Feed',
        title: 'Unique Offline Story',
        url: 'https://other.example.com/unique',
        fetched_at: 1_400_000,
        read: false,
        saved: false,
        hidden: false,
      },
    ] as never);

    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: [
          {
            id: 'fallback-lead',
            url: 'https://blog.example.com/fallback-lead',
            title: 'Clustered Fallback Lead',
            feed_id: 'feed-blog',
            feed_title: 'Source Blog',
            feed_open_mode: 'app',
            published_at: Date.now() - 60_000,
            read: false,
            clusterMembers: [
              {
                id: 'fallback-sib-hn',
                feedId: 'feed-hn',
                feedTitle: 'Hacker News',
                url: 'https://news.ycombinator.com/item?id=999',
                commentsUrl: 'https://news.ycombinator.com/item?id=999',
                read: false,
              },
            ],
          },
        ],
        totalPages: 1,
        initialHasMore: false,
        hasLiveSnapshot: false,
        isOfflineFallback: true,
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(
        env.container.querySelector('#article-fallback-unique-story'),
      ).not.toBeNull();
    });
    expect(
      env.container.querySelector('#article-fallback-lead'),
    ).not.toBeNull();
    expect(env.container.querySelector('#article-fallback-sib-hn')).toBeNull();
  });

  it('preserves pinch-zoom and renders media badges with formatted duration', () => {
    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: [
          {
            id: 'enc-audio-timed',
            url: 'https://podcast.example/ep1',
            title: 'Podcast With Duration',
            feed_id: 'feed-pod',
            feed_title: 'Podcast Feed',
            feed_open_mode: 'app',
            published_at: Date.now() - 60_000,
            enclosure_kind: 'audio',
            enclosure_duration_seconds: 2520,
          },
          {
            id: 'enc-video-timed',
            url: 'https://video.example/v1',
            title: 'Video With Duration',
            feed_id: 'feed-vid',
            feed_title: 'Video Feed',
            feed_open_mode: 'app',
            published_at: Date.now() - 120_000,
            enclosure_kind: 'video',
            enclosure_duration_seconds: 4320,
          },
          {
            id: 'enc-audio-nodur',
            url: 'https://podcast.example/ep2',
            title: 'Podcast Without Duration',
            feed_id: 'feed-pod',
            feed_title: 'Podcast Feed',
            feed_open_mode: 'app',
            published_at: Date.now() - 180_000,
            enclosure_kind: 'audio',
            enclosure_duration_seconds: null,
          },
          {
            id: 'enc-text-only',
            url: 'https://blog.example/post',
            title: 'Text Article',
            feed_id: 'feed-blog',
            feed_title: 'Blog Feed',
            feed_open_mode: 'app',
            published_at: Date.now() - 240_000,
            enclosure_kind: null,
            enclosure_duration_seconds: null,
          },
          {
            id: 'pinch-zoom-card',
            url: 'https://blog.example.com/pinch-zoom-card',
            title: 'Pinch Zoom Story',
            feed_id: 'feed-blog',
            feed_title: 'Source Blog',
            feed_open_mode: 'app',
            published_at: Date.now() - 60_000,
            read: false,
          },
        ],
        totalPages: 1,
        initialHasMore: false,
      },
    });
    flushSync();

    const card = env.container.querySelector(
      '#article-pinch-zoom-card',
    ) as HTMLElement | null;
    expect(card).not.toBeNull();
    expect(card?.getAttribute('style')).toContain(
      'touch-action: pan-y pinch-zoom',
    );
    const audioBadge = env.container.querySelector(
      '#article-enc-audio-timed [data-enclosure-badge]',
    );
    expect(audioBadge?.getAttribute('data-enclosure-kind')).toBe('audio');
    expect(audioBadge?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Audio · 42m',
    );

    const videoBadge = env.container.querySelector(
      '#article-enc-video-timed [data-enclosure-badge]',
    );
    expect(videoBadge?.getAttribute('data-enclosure-kind')).toBe('video');
    expect(videoBadge?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Video · 1h 12m',
    );

    const noDurBadge = env.container.querySelector(
      '#article-enc-audio-nodur [data-enclosure-badge]',
    );
    expect(noDurBadge?.getAttribute('data-enclosure-kind')).toBe('audio');
    expect(noDurBadge?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Audio');

    expect(
      env.container.querySelector(
        '#article-enc-text-only [data-enclosure-badge]',
      ),
    ).toBeNull();
  });

  it('renders Compact mode without thumbnails or summary excerpts while preserving links, j/k navigation, cluster expansion, and triage actions', async () => {
    const localStorageMock = createStorageMock();
    localStorageMock.setItem(STREAM_DENSITY_STORAGE_KEY, 'compact');
    vi.stubGlobal('localStorage', localStorageMock);

    let registeredHandler: ShortcutViewRegistration | null = null;
    const shortcutShell: ShortcutShellContext = {
      focusMainContent: vi.fn(),
      registerViewHandler(handler) {
        registeredHandler = handler;
        return () => {
          registeredHandler = null;
        };
      },
    };

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          saved: true,
          read: false,
          hidden: false,
          thumbs_up: false,
          thumbs_down: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    mounted = mount(ArticleList, {
      target: env.container,
      context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell]]),
      props: {
        articles: [
          {
            id: 'compact-1',
            url: 'https://example.com/compact-1',
            title: 'Compact Story One',
            summary: '<p>Detailed summary excerpt that should be hidden</p>',
            image_url: 'https://example.com/hero-1.jpg',
            feed_id: 'feed-1',
            feed_title: 'Systems Daily',
            published_at: Date.now() - 120_000,
            read: false,
            saved: false,
            hidden: false,
            clusterMembers: [
              {
                id: 'compact-1-sib',
                feedId: 'feed-2',
                feedTitle: 'Hacker News',
                url: 'https://news.ycombinator.com/item?id=101',
                commentsUrl: 'https://news.ycombinator.com/item?id=101',
                read: false,
              },
            ],
          },
          {
            id: 'compact-2',
            url: 'https://example.com/compact-2',
            title: 'Compact Story Two',
            summary: '<p>Second summary excerpt that should be hidden</p>',
            image_url: 'https://example.com/hero-2.jpg',
            feed_id: 'feed-2',
            feed_title: 'Kernel Notes',
            published_at: Date.now() - 240_000,
            read: false,
            saved: false,
            hidden: false,
          },
        ],
        totalPages: 1,
        initialHasMore: false,
      },
    });
    flushSync();

    const grid = env.container.querySelector('.article-feed-grid');
    expect(grid?.classList.contains('article-feed-grid-compact')).toBe(true);
    expect(grid?.getAttribute('data-stream-density')).toBe('compact');

    expect(env.container.querySelector('.article-card-media')).toBeNull();
    expect(env.container.querySelector('.article-card-scrim')).toBeNull();
    expect(env.container.querySelector('.line-clamp-2')).toBeNull();
    expect(env.container.textContent).not.toContain(
      'Detailed summary excerpt that should be hidden',
    );

    const firstLink = env.container.querySelector<HTMLAnchorElement>(
      '#article-compact-1 a.article-card-link',
    );
    const secondLink = env.container.querySelector<HTMLAnchorElement>(
      '#article-compact-2 a.article-card-link',
    );
    expect(firstLink?.textContent?.trim()).toBe('Compact Story One');
    expect(secondLink?.textContent?.trim()).toBe('Compact Story Two');

    const jEvent: ShortcutKeyEvent = {
      key: 'j',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault: vi.fn(),
    };
    expect(registeredHandler).not.toBeNull();
    registeredHandler!.onShortcut?.(jEvent);
    expect(env.document.activeElement).toBe(firstLink);

    registeredHandler!.onShortcut?.(jEvent);
    expect(env.document.activeElement).toBe(secondLink);

    const kEvent: ShortcutKeyEvent = {
      key: 'k',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault: vi.fn(),
    };
    registeredHandler!.onShortcut?.(kEvent);
    expect(env.document.activeElement).toBe(firstLink);

    const clusterToggle = env.container.querySelector<HTMLButtonElement>(
      '[data-cluster-toggle="compact-1"]',
    );
    expect(clusterToggle?.getAttribute('aria-expanded')).toBe('false');
    clusterToggle?.click();
    flushSync();
    expect(clusterToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(
      env.container.querySelector('[data-cluster-panel="compact-1"]'),
    ).not.toBeNull();

    const saveBtn = env.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Save Compact Story One"]',
    );
    expect(saveBtn).not.toBeNull();
    saveBtn?.click();
    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // Switching back to cards via writeStreamDensity restores media and summary live.
    writeStreamDensity('cards');
    flushSync();
    expect(grid?.classList.contains('article-feed-grid-compact')).toBe(false);
    expect(env.container.querySelector('.article-card-media')).not.toBeNull();
    expect(env.container.querySelector('.line-clamp-2')).not.toBeNull();
  });

  it('emits accurate stream count callbacks and reconciles offline cache on inline mute and undo', async () => {
    const onSnapshotCountDelta = vi.fn();
    const onLiveArticleVisibilityChanged = vi.fn();

    const snapshotArticle = {
      id: 'mute-snap-1',
      feed_id: 'feed-1',
      url: 'https://example.com/mute-snap-1',
      title: 'Snapshot Muted Story',
      author: 'Jane Doe',
      summary: 'Snapshot summary',
      published_at: 1_750_000_000_000,
      fetched_at: 1_750_000_000_000,
      feed_title: 'Example Feed',
      read: false,
      saved: false,
      hidden: false,
    };
    const localOnlyArticle = {
      id: 'mute-local-2',
      feed_id: 'feed-1',
      url: 'https://example.com/mute-local-2',
      title: 'Local-Only Muted Story',
      author: 'Jane Doe',
      summary: 'Local-only summary',
      published_at: 1_750_000_000_500,
      fetched_at: 1_750_000_000_500,
      feed_title: 'Example Feed',
      read: false,
      saved: false,
      hidden: false,
      local_only: true,
    };
    const liveArticle = {
      id: 'mute-live-3',
      feed_id: 'feed-1',
      url: 'https://example.com/mute-live-3',
      title: 'Live Muted Story',
      author: 'Jane Doe',
      summary: 'Live summary',
      published_at: 1_750_000_002_000,
      fetched_at: 1_750_000_002_000,
      feed_title: 'Example Feed',
      read: false,
      saved: false,
      hidden: false,
    };
    const untouchedArticle = {
      id: 'mute-keep-4',
      feed_id: 'feed-1',
      url: 'https://example.com/mute-keep-4',
      title: 'Other Author Story',
      author: 'Someone Else',
      summary: 'Other summary',
      published_at: 1_750_000_000_100,
      fetched_at: 1_750_000_000_100,
      feed_title: 'Example Feed',
      read: false,
      saved: false,
      hidden: false,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/articles')) {
        return Response.json({
          articles: [liveArticle],
          watermark: 1_750_000_002_000,
        });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          rule: 'author:Jane Doe',
          added: true,
          hiddenArticleIds: [
            'mute-snap-1',
            'mute-local-2',
            'mute-live-3',
            'mute-offscreen-5',
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          rule: 'author:Jane Doe',
          removed: true,
          restoredArticleIds: [
            'mute-snap-1',
            'mute-local-2',
            'mute-live-3',
            'mute-offscreen-5',
          ],
          restoredCount: 4,
        }),
      );

    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: [snapshotArticle, localOnlyArticle, untouchedArticle],
        loadMoreEndpoint: '/api/articles',
        loadMoreSearchParams: {
          snapshotAt: '1750000001000',
        },
        liveUpdates: true,
        liveWatermark: 1_750_000_001_000,
        onSnapshotCountDelta,
        onLiveArticleVisibilityChanged,
      },
    });
    flushSync();

    // Inject a live-only article so liveOnlyArticleIds tracks mute-live-3.
    env.window.dispatchEvent(
      new env.window.CustomEvent('feed-me-maybe:new-articles', {
        detail: { ids: ['mute-live-3'], feedId: 'feed-1' },
      }),
    );

    await vi.waitFor(() => {
      expect(
        env.container.querySelector('#article-mute-live-3'),
      ).not.toBeNull();
    });

    const muteAuthorBtn = env.container.querySelector<HTMLButtonElement>(
      '#article-mute-snap-1 button[data-mute-author]',
    );
    expect(muteAuthorBtn).not.toBeNull();
    muteAuthorBtn?.click();

    await vi.waitFor(() => {
      expect(env.container.querySelector('#article-mute-snap-1')).toBeNull();
      expect(env.container.querySelector('#article-mute-local-2')).toBeNull();
      expect(env.container.querySelector('#article-mute-live-3')).toBeNull();
      expect(
        env.container.querySelector('#article-mute-keep-4'),
      ).not.toBeNull();
    });

    expect(onSnapshotCountDelta).toHaveBeenCalledTimes(1);
    expect(onSnapshotCountDelta).toHaveBeenCalledWith(-1);
    expect(onLiveArticleVisibilityChanged).toHaveBeenCalledTimes(1);
    expect(onLiveArticleVisibilityChanged).toHaveBeenCalledWith(
      'mute-live-3',
      false,
    );
    expect(offlineMocks.reconcileMutedArticlesInCache).toHaveBeenCalledWith(
      'admin',
      expect.objectContaining({
        articleIds: [
          'mute-snap-1',
          'mute-local-2',
          'mute-live-3',
          'mute-offscreen-5',
        ],
        action: 'mute',
        rule: 'author:Jane Doe',
      }),
    );

    onSnapshotCountDelta.mockClear();
    onLiveArticleVisibilityChanged.mockClear();

    const undoToast = getToasts().find(
      (toast) => toast.action?.label === 'Undo',
    );
    expect(undoToast?.action).toBeDefined();
    await undoToast?.action?.run();
    flushSync();

    await vi.waitFor(() => {
      expect(
        env.container.querySelector('#article-mute-snap-1'),
      ).not.toBeNull();
      expect(
        env.container.querySelector('#article-mute-local-2'),
      ).not.toBeNull();
      expect(
        env.container.querySelector('#article-mute-live-3'),
      ).not.toBeNull();
    });

    expect(onSnapshotCountDelta).toHaveBeenCalledTimes(1);
    expect(onSnapshotCountDelta).toHaveBeenCalledWith(1);
    expect(onLiveArticleVisibilityChanged).toHaveBeenCalledTimes(1);
    expect(onLiveArticleVisibilityChanged).toHaveBeenCalledWith(
      'mute-live-3',
      true,
    );
    expect(offlineMocks.reconcileMutedArticlesInCache).toHaveBeenLastCalledWith(
      'admin',
      expect.objectContaining({
        articleIds: [
          'mute-snap-1',
          'mute-local-2',
          'mute-live-3',
          'mute-offscreen-5',
        ],
        action: 'undo',
        rule: 'author:Jane Doe',
      }),
    );
  });

  it('renders clickable author search links on stream cards without opening the article on click, and skips unsearchable authors', async () => {
    const windowOpen = vi.fn(() => ({ closed: false }));
    Object.defineProperty(window, 'open', {
      value: windowOpen,
      configurable: true,
      writable: true,
    });
    navMocks.goto.mockClear();

    const articles = [
      {
        id: 'art-author-1',
        feed_id: 'feed-1',
        feed_title: 'Tech Blog',
        feed_open_mode: 'app' as const,
        url: 'https://blog.example/post-1',
        title: 'Post One',
        author: 'Jane "The Boss" Doe',
        summary: 'Summary one',
        published_at: Date.now() - 60_000,
        fetched_at: Date.now() - 60_000,
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'art-author-empty',
        feed_id: 'feed-1',
        feed_title: 'Tech Blog',
        feed_open_mode: 'app' as const,
        url: 'https://blog.example/post-2',
        title: 'Post Two',
        author: '---',
        summary: 'Summary two',
        published_at: Date.now() - 120_000,
        fetched_at: Date.now() - 120_000,
        read: false,
        saved: false,
        hidden: false,
      },
    ];

    let mounted: Record<string, unknown> | null = mount(ArticleList, {
      target: env.container,
      props: {
        articles,
        loading: false,
        loadingMore: false,
        hasMore: false,
        emptyTitle: 'Empty',
        emptyDescription: 'No articles',
        streamOrigin: '/',
      },
    });
    try {
      flushSync();

      const card1 = env.container.querySelector('#article-art-author-1');
      const authorLink = card1?.querySelector(
        '[data-author-search-link]',
      ) as HTMLAnchorElement | null;
      expect(authorLink).not.toBeNull();
      expect(authorLink?.getAttribute('href')).toBe(
        '/search?q=author%3A%22Jane%20%22%22The%20Boss%22%22%20Doe%22',
      );
      expect(authorLink?.textContent).toContain('Jane "The Boss" Doe');

      const card2 = env.container.querySelector('#article-art-author-empty');
      expect(card2?.querySelector('[data-author-search-link]')).toBeNull();

      // Clicking the author link must stop propagation so card-body openArticle is not triggered
      const clickEvent = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      authorLink?.dispatchEvent(clickEvent);
      await tick();

      expect(navMocks.goto).not.toHaveBeenCalled();
      expect(windowOpen).not.toHaveBeenCalled();

      // Verify compact density also renders the author search link cleanly
      await unmount(mounted);
      mounted = null;
      writeStreamDensity('compact');

      mounted = mount(ArticleList, {
        target: env.container,
        props: {
          articles,
          loading: false,
          loadingMore: false,
          hasMore: false,
          emptyTitle: 'Empty',
          emptyDescription: 'No articles',
          streamOrigin: '/',
        },
      });
      flushSync();

      const compactLink = env.container.querySelector(
        '#article-art-author-1 [data-author-search-link]',
      ) as HTMLAnchorElement | null;
      expect(compactLink?.getAttribute('href')).toBe(
        '/search?q=author%3A%22Jane%20%22%22The%20Boss%22%22%20Doe%22',
      );
      expect(
        env.container.querySelector(
          '#article-art-author-empty [data-author-search-link]',
        ),
      ).toBeNull();
    } finally {
      if (mounted) {
        await unmount(mounted);
      }
    }
  });

  it('exposes Play next and Add to Up Next controls on audio cards with valid enclosure_url without triggering navigation', async () => {
    const audioStore = await import('#lib/stores/audio-player.svelte.ts');
    audioStore.resetAudioPlayerForTests();
    audioStore.configureAudioPlayerForTests({
      storage: createStorageMock(),
      mediaSession: null,
      offline: false,
    });
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null);
    let mounted: Record<string, unknown> | null = null;
    try {
      const articles = [
        {
          id: 'pod-ep-1',
          url: 'https://podcast.example/ep1',
          title: 'Podcast Episode One',
          feed_id: 'feed-pod',
          feed_title: 'Podcast Feed',
          feed_open_mode: 'app',
          published_at: Date.now() - 60_000,
          enclosure_kind: 'audio',
          enclosure_url: 'https://cdn.podcast.example/ep1.mp3',
          enclosure_duration_seconds: 1800,
        },
        {
          id: 'pod-ep-2',
          url: 'https://podcast.example/ep2',
          title: 'Podcast Episode Two',
          feed_id: 'feed-pod',
          feed_title: 'Podcast Feed',
          feed_open_mode: 'app',
          published_at: Date.now() - 120_000,
          enclosure_kind: 'audio',
          enclosure_url: 'https://cdn.podcast.example/ep2.mp3',
          enclosure_duration_seconds: 2400,
        },
        {
          id: 'pod-ep-no-url',
          url: 'https://podcast.example/ep3',
          title: 'Audio Without URL',
          feed_id: 'feed-pod',
          feed_title: 'Podcast Feed',
          feed_open_mode: 'app',
          published_at: Date.now() - 180_000,
          enclosure_kind: 'audio',
          enclosure_url: null,
          enclosure_duration_seconds: 900,
        },
        {
          id: 'vid-ep-1',
          url: 'https://video.example/v1',
          title: 'Video Episode',
          feed_id: 'feed-vid',
          feed_title: 'Video Feed',
          feed_open_mode: 'app',
          published_at: Date.now() - 240_000,
          enclosure_kind: 'video',
          enclosure_url: 'https://cdn.video.example/v1.mp4',
          enclosure_duration_seconds: 1200,
        },
      ];

      mounted = mount(ArticleList, {
        target: env.container,
        props: {
          articles,
          loading: false,
          loadingMore: false,
          hasMore: false,
          emptyTitle: 'Empty',
          emptyDescription: 'No articles',
          streamOrigin: '/',
        },
      });
      flushSync();

      // Only audio cards with valid http/https enclosure_url expose queue controls.
      expect(
        env.container.querySelector(
          '#article-pod-ep-no-url [data-audio-queue-next]',
        ),
      ).toBeNull();
      expect(
        env.container.querySelector(
          '#article-vid-ep-1 [data-audio-queue-next]',
        ),
      ).toBeNull();

      const addLastBtn = env.container.querySelector<HTMLButtonElement>(
        '#article-pod-ep-1 [data-audio-queue-last]',
      )!;
      const playNextBtn = env.container.querySelector<HTMLButtonElement>(
        '#article-pod-ep-2 [data-audio-queue-next]',
      )!;
      expect(addLastBtn).not.toBeNull();
      expect(playNextBtn).not.toBeNull();

      addLastBtn.click();
      playNextBtn.click();
      await tick();

      expect(navMocks.goto).not.toHaveBeenCalled();
      expect(windowOpen).not.toHaveBeenCalled();
      expect(
        audioStore.getAudioPlayerState().queue.map((item) => item.articleId),
      ).toEqual(['pod-ep-2', 'pod-ep-1']);
    } finally {
      windowOpen.mockRestore();
      audioStore.resetAudioPlayerForTests();
      if (mounted) {
        await unmount(mounted);
      }
    }
  });

  it('expands and collapses articles inline in cards and compact densities with clickable links, caching, and propagation guards', async () => {
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null);
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/articles/inline-1/content') {
        return new Response(
          JSON.stringify({
            content:
              '<p>Short microblog note with <a href="https://example.com/linked">clickable link</a><script>evil()</script>.</p>',
            hasFullBody: true,
            bodyOrigin: 'full',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    csrfMocks.fetchWithCsrf.mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          after: {
            read: true,
            saved: false,
            hidden: false,
            thumbsUp: false,
            thumbsDown: false,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    try {
      const articles = [
        {
          id: 'inline-1',
          url: 'https://example.com/posts/inline-1',
          title: 'Short Note One',
          summary: '<p>Clamped preview text</p>',
          feed_id: 'feed-1',
          feed_title: 'Link Blog',
          feed_open_mode: 'app',
          published_at: Date.now() - 60_000,
          read: false,
          saved: false,
        },
      ];

      mounted = mount(ArticleList, {
        target: env.container,
        props: {
          articles,
          unreadOnly: true,
          streamOrigin: '/?unread=1',
        },
      });
      flushSync();

      const expandBtn = env.container.querySelector<HTMLButtonElement>(
        '#article-inline-1 [data-expand-article="inline-1"]',
      )!;
      expect(expandBtn).not.toBeNull();
      expect(expandBtn.getAttribute('aria-expanded')).toBe('false');
      expect(expandBtn.getAttribute('aria-controls')).toBe(
        'article-inline-body-inline-1',
      );

      // Clicking expand stops propagation (no navigation), loads body, and marks unread article as read while keeping it in stream.
      dispatchPointerMouseEvent(env, expandBtn, 'click');
      await vi.waitFor(() => {
        expect(
          env.container.querySelector('[data-inline-article-html]'),
        ).not.toBeNull();
      });

      expect(navMocks.goto).not.toHaveBeenCalled();
      expect(windowOpen).not.toHaveBeenCalled();
      expect(expandBtn.getAttribute('aria-expanded')).toBe('true');

      const inlineBody = env.container.querySelector<HTMLElement>(
        '#article-inline-body-inline-1 [data-inline-article-html]',
      )!;
      expect(inlineBody.textContent).toContain('Short microblog note with');
      expect(inlineBody.innerHTML).not.toContain('<script');
      const inlineLink = inlineBody.querySelector<HTMLAnchorElement>('a[href]');
      expect(inlineLink?.getAttribute('href')).toBe(
        'https://example.com/linked',
      );

      // Inline footer has Open in reader link and Collapse button.
      const openReaderLink = env.container.querySelector<HTMLAnchorElement>(
        '[data-inline-open-reader="inline-1"]',
      );
      const collapseBtn = env.container.querySelector<HTMLButtonElement>(
        '[data-inline-collapse="inline-1"]',
      );
      expect(openReaderLink?.getAttribute('href')).toContain(
        '/articles/inline-1',
      );
      expect(collapseBtn).not.toBeNull();

      // Unread article was marked read via interact flow without removing the expanded card.
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/article-state',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"action":"read"'),
        }),
      );
      expect(env.container.querySelector('#article-inline-1')).not.toBeNull();

      // Collapse via footer button and re-expand -> body is served from in-memory cache without re-fetching.
      collapseBtn!.click();
      flushSync();
      expect(
        env.container.querySelector('#article-inline-body-inline-1'),
      ).toBeNull();
      expect(expandBtn.getAttribute('aria-expanded')).toBe('false');

      expandBtn.click();
      flushSync();
      await tick();
      expect(
        env.container.querySelector('#article-inline-body-inline-1'),
      ).not.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Switch to compact density and verify inline body renders and toggles cleanly.
      writeStreamDensity('compact');
      flushSync();
      expect(
        env.container
          .querySelector('#article-inline-1')
          ?.getAttribute('data-stream-density'),
      ).toBe('compact');
      expect(
        env.container.querySelector('#article-inline-body-inline-1'),
      ).not.toBeNull();
      // A separate stacking context on the compact row traps the menu under
      // the expanded panel, even with a higher z-index on the actions.
      const compactRow = env.container.querySelector(
        '#article-inline-1 .article-card-body',
      )!.parentElement!;
      expect(compactRow.querySelector('[data-article-overflow]')).toBeTruthy();
      expect(compactRow.className).not.toMatch(/\bz-\d+/);
    } finally {
      globalThis.fetch = originalFetch;
      windowOpen.mockRestore();
      writeStreamDensity('cards');
    }
  });

  it('toggles inline expansion with unmodified e shortcut, respects editable/modal guards, and skips mark-read in boost-review mode', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          content: '<p>Expanded via shortcut</p>',
          hasFullBody: true,
          bodyOrigin: 'full',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    let registeredHandler:
      ((event: ShortcutKeyEvent) => boolean | void) | undefined;
    const shortcutShellContext: ShortcutShellContext = {
      focusMainContent: vi.fn(),
      registerViewHandler(registration: ShortcutViewRegistration) {
        registeredHandler = registration.onShortcut;
        return () => {
          registeredHandler = undefined;
        };
      },
    };

    try {
      mounted = mount(ArticleList, {
        target: env.container,
        props: {
          articles: [
            {
              id: 'shortcut-1',
              url: 'https://example.com/posts/shortcut-1',
              title: 'Shortcut Article',
              summary: '<p>Summary text</p>',
              feed_id: 'feed-1',
              feed_title: 'Feed One',
              published_at: Date.now() - 60_000,
              read: false,
            },
          ],
          feedbackMode: 'boost',
          streamOrigin: '/recovery',
        },
        context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shortcutShellContext]]),
      });
      flushSync();

      const cardLink = env.container.querySelector<HTMLElement>(
        '#article-shortcut-1 a.article-card-link',
      )!;
      cardLink.focus();
      flushSync();

      expect(registeredHandler).not.toBeNull();

      // Pressing e inside an editable input must NOT toggle expansion.
      const inputEl = document.createElement('input');
      document.body.appendChild(inputEl);
      const inputEvent: ShortcutKeyEvent = {
        key: 'e',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
        target: inputEl,
        preventDefault: vi.fn(),
      };
      expect(registeredHandler!(inputEvent)).toBe(false);
      expect(
        env.container.querySelector('#article-inline-body-shortcut-1'),
      ).toBeNull();
      inputEl.remove();

      // Pressing e while an aria-modal="true" dialog is open must NOT toggle expansion.
      const modalEl = document.createElement('div');
      modalEl.setAttribute('aria-modal', 'true');
      document.body.appendChild(modalEl);
      const modalEvent: ShortcutKeyEvent = {
        key: 'e',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
        target: cardLink,
        preventDefault: vi.fn(),
      };
      expect(registeredHandler!(modalEvent)).toBe(false);
      expect(
        env.container.querySelector('#article-inline-body-shortcut-1'),
      ).toBeNull();
      modalEl.remove();

      // Shift+E must not toggle expansion.
      const shiftEvent: ShortcutKeyEvent = {
        key: 'E',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: true,
        repeat: false,
        target: cardLink,
        preventDefault: vi.fn(),
      };
      expect(registeredHandler!(shiftEvent)).toBe(false);

      // Unmodified e expands the focused article; boost-review mode does not mark read.
      const expandEvent: ShortcutKeyEvent = {
        key: 'e',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
        target: cardLink,
        preventDefault: vi.fn(),
      };
      expect(registeredHandler!(expandEvent)).toBe(true);
      expect(expandEvent.preventDefault).toHaveBeenCalled();

      await vi.waitFor(() => {
        expect(
          env.container.querySelector('#article-inline-body-shortcut-1')
            ?.textContent,
        ).toContain('Expanded via shortcut');
      });
      expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();

      // Pressing e again collapses the article.
      const collapseEvent: ShortcutKeyEvent = {
        key: 'e',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
        target: cardLink,
        preventDefault: vi.fn(),
      };
      expect(registeredHandler!(collapseEvent)).toBe(true);
      flushSync();
      expect(
        env.container.querySelector('#article-inline-body-shortcut-1'),
      ).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('falls back to sanitized summary with reader notice when full text is unavailable or fetch fails offline', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/articles/summary-only-1/content') {
        return new Response(
          JSON.stringify({
            content:
              '<p>Stored summary with <a href="https://example.com/s">summary link</a></p>',
            hasFullBody: false,
            bodyOrigin: 'summary',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    try {
      mounted = mount(ArticleList, {
        target: env.container,
        props: {
          articles: [
            {
              id: 'summary-only-1',
              url: 'https://example.com/posts/summary-only-1',
              title: 'Summary Only Entry',
              summary:
                '<p>Stored summary with <a href="https://example.com/s">summary link</a></p>',
              feed_id: 'feed-1',
              feed_title: 'Feed One',
              published_at: Date.now() - 60_000,
              read: true,
            },
            {
              id: 'offline-fail-1',
              url: 'https://example.com/posts/offline-fail-1',
              title: 'Offline Entry',
              summary:
                '<p>Cached summary <a href="https://example.com/off">offline link</a><script>bad()</script></p>',
              feed_id: 'feed-1',
              feed_title: 'Feed One',
              published_at: Date.now() - 120_000,
              read: true,
            },
          ],
          streamOrigin: '/',
        },
      });
      flushSync();

      // 1. Summary-only API response shows full sanitized summary + notice linking to reader.
      env.container
        .querySelector<HTMLButtonElement>(
          '[data-expand-article="summary-only-1"]',
        )!
        .click();
      await vi.waitFor(() => {
        expect(
          env.container.querySelector(
            '#article-inline-body-summary-only-1 [data-inline-article-notice]',
          ),
        ).not.toBeNull();
      });
      const summaryNotice = env.container.querySelector(
        '#article-inline-body-summary-only-1 [data-inline-article-notice]',
      )!;
      expect(summaryNotice.textContent).toContain('Open full reader');
      expect(
        env.container
          .querySelector(
            '#article-inline-body-summary-only-1 [data-inline-article-html] a[href]',
          )
          ?.getAttribute('href'),
      ).toBe('https://example.com/s');

      // 2. Network/offline fetch failure falls back to sanitized summary + notice linking to reader.
      env.container
        .querySelector<HTMLButtonElement>(
          '[data-expand-article="offline-fail-1"]',
        )!
        .click();
      await vi.waitFor(() => {
        expect(
          env.container.querySelector(
            '#article-inline-body-offline-fail-1 [data-inline-article-notice]',
          ),
        ).not.toBeNull();
      });
      const offlineHtml = env.container.querySelector<HTMLElement>(
        '#article-inline-body-offline-fail-1 [data-inline-article-html]',
      )!;
      expect(offlineHtml.textContent).toContain('Cached summary');
      expect(offlineHtml.innerHTML).not.toContain('<script');
      expect(offlineHtml.querySelector('a[href]')?.getAttribute('href')).toBe(
        'https://example.com/off',
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  function mountInlineArticle(overrides: Record<string, unknown> = {}) {
    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: [
          {
            id: 'inline-fix',
            url: 'https://example.com/posts/inline-fix',
            title: 'Inline fix',
            summary: '<p>Saved summary</p>',
            feed_id: 'feed-1',
            feed_title: 'Feed',
            feed_open_mode: 'app',
            published_at: Date.now() - 60_000,
            read: true,
            saved: false,
            ...overrides,
          },
        ],
      },
    });
    flushSync();
    return env.container.querySelector<HTMLButtonElement>(
      '[data-expand-article="inline-fix"]',
    )!;
  }

  const inlinePanel = () =>
    env.container.querySelector<HTMLElement>(
      '[data-inline-article-body="inline-fix"]',
    );

  it('honors hidden images inline, stays under card menus, and returns focus on collapse', async () => {
    vi.stubGlobal('localStorage', createStorageMock());
    localStorage.setItem(
      READER_TYPOGRAPHY_STORAGE_KEY,
      JSON.stringify({ hideImages: true }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          content: '<p>Body</p><img src="https://example.com/a.png" alt="A">',
          hasFullBody: true,
          bodyOrigin: 'full',
        }),
      ),
    );
    try {
      const expandBtn = mountInlineArticle();
      expandBtn.click();
      await vi.waitFor(() => {
        expect(inlinePanel()?.querySelector('img')).toBeTruthy();
      });
      const image = () => inlinePanel()!.querySelector('img')!;
      expect(image().hasAttribute('src')).toBe(false);
      // The action row (and its overflow menu) is z-20.
      expect(inlinePanel()!.classList.contains('z-10')).toBe(true);

      inlinePanel()!
        .querySelector<HTMLButtonElement>('[data-inline-show-images]')!
        .click();
      flushSync();
      expect(image().getAttribute('src')).toBe('https://example.com/a.png');

      const collapse = inlinePanel()!.querySelector<HTMLButtonElement>(
        '[data-inline-collapse]',
      )!;
      collapse.focus();
      collapse.click();
      flushSync();
      expect(document.activeElement).toBe(expandBtn);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows the article text saved on this device when the content request fails', async () => {
    offlineMocks.getCachedArticleById.mockResolvedValueOnce({
      content: '<p>Offline copy of the full article</p>',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('offline');
      }),
    );
    try {
      mountInlineArticle().click();
      await vi.waitFor(() => {
        expect(inlinePanel()?.textContent).toContain(
          'Offline copy of the full article',
        );
      });
      expect(inlinePanel()!.textContent).toContain('saved on this device');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('drops an in-flight inline body after private data is cleared', async () => {
    let respond!: (response: Response) => void;
    const fetchMock = vi.fn(
      () => new Promise<Response>((resolve) => (respond = resolve)),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      mountInlineArticle().click();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      window.dispatchEvent(
        new env.window.Event(offlineMocks.OFFLINE_PRIVATE_DATA_CLEARED_EVENT),
      );
      flushSync();
      respond(Response.json({ content: '<p>Private</p>', hasFullBody: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();
      expect(env.container.textContent).not.toContain('Private');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  const clearPrivateData = () => {
    window.dispatchEvent(
      new env.window.Event(offlineMocks.OFFLINE_PRIVATE_DATA_CLEARED_EVENT),
    );
    flushSync();
  };

  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  };

  it('marks the session expired on a current 401 but not on one arriving after private data is cleared', async () => {
    let respond!: (response: Response) => void;
    const fetchMock = vi.fn(
      () => new Promise<Response>((resolve) => (respond = resolve)),
    );
    vi.stubGlobal('fetch', fetchMock);
    clearSessionExpired();
    try {
      mountInlineArticle().click();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      clearPrivateData();
      respond(new Response('{}', { status: 401 }));
      await settle();
      expect(isSessionExpired()).toBe(false);
      expect(offlineMocks.getCachedArticleById).not.toHaveBeenCalled();

      void unmount(mounted!);
      mountInlineArticle().click();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      respond(new Response('{}', { status: 401 }));
      await vi.waitFor(() => expect(isSessionExpired()).toBe(true));
    } finally {
      clearSessionExpired();
      vi.unstubAllGlobals();
    }
  });

  it('does not read cached article text when a request fails after private data is cleared', async () => {
    let fail!: (error: Error) => void;
    const fetchMock = vi.fn(
      () => new Promise<Response>((_resolve, reject) => (fail = reject)),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      mountInlineArticle().click();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      clearPrivateData();
      fail(new TypeError('offline'));
      await settle();
      expect(offlineMocks.getCachedArticleById).not.toHaveBeenCalled();
      expect(inlinePanel()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refetches a summary-only body on re-expand', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ content: '<p>Summary</p>', hasFullBody: false }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const expandBtn = mountInlineArticle();
      expandBtn.click();
      await vi.waitFor(() =>
        expect(inlinePanel()?.textContent).toContain('Summary'),
      );
      expandBtn.click();
      flushSync();
      expandBtn.click();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('drops a collapsed in-flight body when pagination resets', async () => {
    const responders: ((response: Response) => void)[] = [];
    const fetchMock = vi.fn(
      () => new Promise<Response>((resolve) => responders.push(resolve)),
    );
    vi.stubGlobal('fetch', fetchMock);
    const feed = new SvelteMap([['id', 'feed-1']]);
    try {
      mounted = mount(ArticleList, {
        target: env.container,
        props: {
          articles: [
            {
              id: 'inline-fix',
              url: 'https://example.com/posts/inline-fix',
              title: 'Inline fix',
              summary: '',
              feed_id: 'feed-1',
              feed_title: 'Feed',
              feed_open_mode: 'app',
              published_at: Date.now(),
              read: true,
              saved: false,
            },
          ],
          get feedId() {
            return feed.get('id');
          },
        },
      });
      flushSync();
      const expandBtn = env.container.querySelector<HTMLButtonElement>(
        '[data-expand-article="inline-fix"]',
      )!;
      expandBtn.click();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expandBtn.click();
      feed.set('id', 'feed-2');
      flushSync();
      responders[0](
        Response.json({ content: '<p>Stale</p>', hasFullBody: true }),
      );
      await settle();
      expandBtn.click();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(inlinePanel()!.textContent).not.toContain('Stale');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps an expanded card in unread streams across sync and offline update events', async () => {
    offlineMocks.reconcileArticlesWithOfflineState.mockImplementation(
      async (_scope, items, options) => {
        const keep = (options?.preserveReadIds ?? []) as string[];
        return (items as { id: string; read?: boolean }[])
          .map((item) =>
            item.id === 'unread-1' ? { ...item, read: true } : item,
          )
          .filter((item) => !item.read || keep.includes(item.id));
      },
    );
    csrfMocks.fetchWithCsrf.mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ content: '<p>Full</p>', hasFullBody: true }),
      ),
    );
    const article = {
      id: 'unread-1',
      url: 'https://example.com/unread-1',
      title: 'Unread',
      feed_id: 'feed-1',
      feed_title: 'Feed',
      published_at: Date.now(),
      read: false,
      saved: false,
    };
    try {
      mounted = mount(ArticleList, {
        target: env.container,
        props: { articles: [article], unreadOnly: true },
      });
      flushSync();
      env.container
        .querySelector<HTMLButtonElement>('[data-expand-article="unread-1"]')!
        .click();
      await vi.waitFor(() =>
        expect(env.container.textContent).toContain('Full'),
      );
      offlineMocks.reconcileArticlesWithOfflineState.mockClear();
      window.dispatchEvent(
        new env.window.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT),
      );
      await vi.waitFor(() =>
        expect(
          offlineMocks.reconcileArticlesWithOfflineState,
        ).toHaveBeenCalled(),
      );
      await settle();
      window.dispatchEvent(
        new env.window.CustomEvent('feed-me-maybe:offline-article-updated', {
          detail: { ...article, read: true, hidden: false },
        }),
      );
      await settle();
      expect(env.container.querySelector('#article-unread-1')).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('wires t and z shortcuts for focused article cards in standard and compact densities with focus restoration and offline guards', async () => {
    let registeredHandler:
      ((event: ShortcutKeyEvent) => boolean | void) | undefined;
    const shortcutShellContext: ShortcutShellContext = {
      focusMainContent: vi.fn(),
      registerViewHandler(registration: ShortcutViewRegistration) {
        registeredHandler = registration.onShortcut;
        return () => {
          registeredHandler = undefined;
        };
      },
    };

    const makeShortcutEvent = (
      key: string,
      target: EventTarget | null = env.document.activeElement ??
        env.document.body,
    ): ShortcutKeyEvent => ({
      key,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      target,
      preventDefault: vi.fn(),
    });

    const article = {
      id: 'card-tz-1',
      url: 'https://example.com/posts/card-tz-1',
      title: 'Card Shortcut Story',
      summary: '<p>Summary</p>',
      feed_id: 'feed-1',
      feed_title: 'Feed One',
      published_at: Date.now() - 60_000,
      read: false,
      saved: false,
      user_tags: ['news'],
    };

    for (const density of ['cards', 'compact'] as const) {
      mounted = mount(ArticleList, {
        target: env.container,
        props: {
          articles: [article],
          enableTagging: true,
          density,
        },
        context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shortcutShellContext]]),
      });
      flushSync();

      const cardLink = env.container.querySelector<HTMLElement>(
        '#article-card-tz-1 a.article-card-link',
      )!;
      cardLink.focus();
      flushSync();

      // 1. Pressing t focuses the focused card's tag input and restores focus to a.article-card-link on Escape
      const tEvent = makeShortcutEvent('t', cardLink);
      expect(registeredHandler!(tEvent)).toBe(true);
      expect(tEvent.preventDefault).toHaveBeenCalledOnce();
      await settle();

      const tagInput = env.container.querySelector<HTMLInputElement>(
        '#article-card-tz-1 [data-article-tag-input]',
      );
      expect(tagInput).not.toBeNull();
      expect(env.document.activeElement).toBe(tagInput);

      // Single-key shortcuts must not fire while typing inside the tag input
      expect(registeredHandler!(makeShortcutEvent('z', tagInput))).toBe(false);

      tagInput!.dispatchEvent(
        Object.assign(
          new env.window.Event('keydown', { bubbles: true, cancelable: true }),
          { key: 'Escape' },
        ),
      );
      await settle();
      expect(
        env.container.querySelector(
          '#article-card-tz-1 [data-article-tag-input]',
        ),
      ).toBeNull();
      expect(env.document.activeElement).toBe(cardLink);

      // 2. Pressing z opens [data-article-overflow] and focuses first snooze option; Escape restores card link focus
      const zEvent = makeShortcutEvent('z', cardLink);
      expect(registeredHandler!(zEvent)).toBe(true);
      expect(zEvent.preventDefault).toHaveBeenCalledOnce();
      await settle();

      const overflowDetails = env.container.querySelector<HTMLDetailsElement>(
        '#article-card-tz-1 [data-article-overflow]',
      );
      const firstSnoozeBtn = env.container.querySelector<HTMLButtonElement>(
        '#article-card-tz-1 [data-article-snooze-menu] button:not(:disabled)',
      );
      expect(overflowDetails?.hasAttribute('open')).toBe(true);
      expect(firstSnoozeBtn).not.toBeNull();
      expect(env.document.activeElement).toBe(firstSnoozeBtn);

      firstSnoozeBtn!.dispatchEvent(
        Object.assign(
          new env.window.Event('keydown', { bubbles: true, cancelable: true }),
          { key: 'Escape' },
        ),
      );
      await settle();
      expect(overflowDetails?.hasAttribute('open')).toBe(false);
      expect(env.document.activeElement).toBe(cardLink);

      await unmount(mounted);
      mounted = null;
    }

    // 3. Pressing t does nothing when tagging is disabled
    mounted = mount(ArticleList, {
      target: env.container,
      props: {
        articles: [article],
        enableTagging: false,
      },
      context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shortcutShellContext]]),
    });
    flushSync();

    const disabledCardLink = env.container.querySelector<HTMLElement>(
      '#article-card-tz-1 a.article-card-link',
    )!;
    disabledCardLink.focus();
    flushSync();

    const disabledTEvent = makeShortcutEvent('t', disabledCardLink);
    expect(registeredHandler!(disabledTEvent)).toBe(false);
    expect(disabledTEvent.preventDefault).not.toHaveBeenCalled();
    expect(
      env.container.querySelector(
        '#article-card-tz-1 [data-article-tag-input]',
      ),
    ).toBeNull();
  });
});
