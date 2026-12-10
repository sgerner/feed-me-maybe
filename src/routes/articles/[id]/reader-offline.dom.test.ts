import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { clearSessionExpired, isSessionExpired } from '#lib/client/auth.ts';
import { SHORTCUT_SHELL_CONTEXT_KEY } from '#lib/utils/keyboard-shortcuts.ts';
import type { OfflineArticle } from '#lib/offline/types.ts';

const navMocks = vi.hoisted(() => ({
  beforeNavigate: vi.fn(),
  goto: vi.fn<(href: string, opts?: Record<string, unknown>) => Promise<void>>(
    async () => undefined,
  ),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const offlineState = vi.hoisted(() => {
  const articles = new Map<string, OfflineArticle>();
  const outbox: Array<Record<string, unknown>> = [];
  return {
    articles,
    outbox,
    reset() {
      articles.clear();
      outbox.length = 0;
    },
  };
});

const offlineMocks = vi.hoisted(() => ({
  OFFLINE_ARTICLES_CHANGED_EVENT: 'feed-me-maybe:offline-articles-changed',
  getCachedArticles: vi.fn(async () => [...offlineState.articles.values()]),
  cacheArticles: vi.fn(async (_scope: string, items: OfflineArticle[]) => {
    for (const item of items) {
      offlineState.articles.set(item.id, { ...item });
    }
  }),
  enqueueOfflineMutation: vi.fn(
    async (_scope: string, mutation: Record<string, unknown>) => {
      offlineState.outbox.push(mutation);
    },
  ),
  clearSupersededOfflineMutations: vi.fn(async () => []),
  applyMutationToCachedArticle: vi.fn(async () => undefined),
  advanceServerStateWatermark: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/articles/art-1?from=%2Finbox&queued=1'),
    route: { id: '/articles/[id]' as string | null },
    data: {
      userId: 'admin',
      sessionId: 'sess-offline',
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: true,
      },
    } as Record<string, unknown>,
  },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    ...offlineMocks,
  };
});

import ReaderPage from './+page.svelte';

function makeArticle(
  id: string,
  title: string,
  overrides: Partial<OfflineArticle> = {},
): OfflineArticle {
  return {
    id,
    url: `https://example.com/${id}`,
    title,
    author: 'Ada Lovelace',
    summary: `${title} summary`,
    content: `<p>${title} full cached body paragraph.</p>`,
    body_origin: 'crawled',
    feed_id: 'feed-1',
    feed_title: 'Systems Weekly',
    feed_category: 'Tech',
    read: false,
    saved: false,
    hidden: false,
    hide_reason: null,
    rejected: false,
    thumbs_up: false,
    boosted: false,
    thumbs_down: false,
    ...overrides,
  };
}

function createStorageMock() {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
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

describe('offline reader transitions, neighbor filtering, dismissals, and mode guards', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let localStorageMock: ReturnType<typeof createStorageMock>;
  let sessionStorageMock: ReturnType<typeof createStorageMock>;

  beforeEach(() => {
    vi.clearAllMocks();
    offlineState.reset();
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    env = setupDomTestEnv();
    localStorageMock = createStorageMock();
    sessionStorageMock = createStorageMock();
    const locationUrl = new URL(
      'http://localhost/articles/art-1?from=%2Finbox&queued=1',
    );
    for (const target of [globalThis, env.window]) {
      Object.defineProperty(target, 'location', {
        configurable: true,
        writable: true,
        value: locationUrl,
      });
      Object.defineProperty(target, 'localStorage', {
        configurable: true,
        writable: true,
        value: localStorageMock,
      });
      Object.defineProperty(target, 'sessionStorage', {
        configurable: true,
        writable: true,
        value: sessionStorageMock,
      });
    }
    pageState.page.url = new URL(
      'http://localhost/articles/art-1?from=%2Finbox&queued=1',
    );
    pageState.page.data = {
      userId: 'admin',
      sessionId: 'sess-offline',
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: true,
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

  it('skips uncached art-2 in [art-1, art-2, art-3], hydrates art-3 in place without opening cachedReader, applies hideOnOpen, and emits offline-article-updated', async () => {
    const art1 = makeArticle('art-1', 'Article One', {
      read: true,
      hidden: true,
      hide_reason: 'hide_on_open',
    });
    const art3 = makeArticle('art-3', 'Article Three');
    offlineState.articles.set('art-1', art1);
    offlineState.articles.set('art-3', art3);

    sessionStorageMock.setItem(
      'feed-me-maybe:reader-queue',
      JSON.stringify({
        ids: ['art-1', 'art-2', 'art-3'],
        source: '/inbox',
        scope: 'admin',
        updatedAt: Date.now(),
      }),
    );

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { onLine: false, userAgent: 'Linkedom' },
    });

    const openCachedArticleSpy = vi.fn(async () => undefined);
    const updatedEvents: OfflineArticle[] = [];
    const onOfflineUpdated = (event: Event) => {
      updatedEvents.push((event as CustomEvent<OfflineArticle>).detail);
    };
    env.window.addEventListener(
      'feed-me-maybe:offline-article-updated',
      onOfflineUpdated,
    );

    // Simulate goto failing if SW was bypassed, proving in-place hydration keeps reader mounted
    navMocks.goto.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const dataBox = createReactiveBox({
      article: { ...art1, explicitly_hidden: false },
      effectiveMode: 'app' as const,
      neighbors: { previous: null, next: 'art-2' },
      returnPath: '/inbox',
      archiveFailed: false,
      markedReadOnOpen: false,
      crawlStatus: 'idle' as const,
    });

    mounted = mount(ReaderPage, {
      target: env.container,
      context: new Map<unknown, unknown>([
        ['openCachedArticle', openCachedArticleSpy],
      ]),
      props: {
        get data() {
          return dataBox.current;
        },
      },
    });
    flushSync();

    await vi.waitFor(() => {
      flushSync();
      const nextLink = env.container.querySelector<HTMLAnchorElement>(
        'a[aria-label="Next article"]',
      );
      expect(nextLink?.getAttribute('href')).toContain('/articles/art-3');
    });

    const nextLink = env.container.querySelector<HTMLAnchorElement>(
      'a[aria-label="Next article"]',
    )!;
    const clickEv = Object.assign(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
      { button: 0 },
    );
    nextLink.dispatchEvent(clickEv);

    await vi.waitFor(() => {
      flushSync();
      expect(env.container.querySelector('article h1')?.textContent).toBe(
        'Article Three',
      );
    });

    expect(openCachedArticleSpy).not.toHaveBeenCalled();
    expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledWith(
      'admin',
      expect.objectContaining({
        articleId: 'art-3',
        type: 'open',
        hideOnOpen: true,
        articleSnapshot: expect.objectContaining({ id: 'art-3' }),
      }),
    );
    expect(offlineState.articles.get('art-3')).toMatchObject({
      id: 'art-3',
      read: true,
      hidden: true,
      hide_reason: 'hide_on_open',
    });
    expect(updatedEvents).toEqual([
      expect.objectContaining({
        id: 'art-3',
        read: true,
        hidden: true,
        hide_reason: 'hide_on_open',
      }),
    ]);

    env.window.removeEventListener(
      'feed-me-maybe:offline-article-updated',
      onOfflineUpdated,
    );
  });

  it('routes Hide, Dislike, shortcuts h/x, and swipe-left through offline-safe neighbor transitions and returns to stream on final dismissal (including silent link drops)', async () => {
    const art1 = makeArticle('art-1', 'Story Alpha');
    const art2 = makeArticle('art-2', 'Story Beta');
    const art3 = makeArticle('art-3', 'Story Gamma');
    const art4 = makeArticle('art-4', 'Story Delta');
    const art5 = makeArticle('art-5', 'Story Epsilon');
    for (const item of [art1, art2, art3, art4, art5]) {
      offlineState.articles.set(item.id, item);
    }

    sessionStorageMock.setItem(
      'feed-me-maybe:reader-queue',
      JSON.stringify({
        ids: ['art-1', 'art-2', 'art-3', 'art-4', 'art-5'],
        source: '/digest',
        scope: 'admin',
        updatedAt: Date.now(),
      }),
    );
    pageState.page.url = new URL(
      'http://localhost/articles/art-1?from=%2Fdigest&queued=1',
    );

    // Start with silent link drop: navigator.onLine === true, but fetchWithCsrf and goto fail over network
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { onLine: true, userAgent: 'Linkedom' },
    });
    csrfMocks.fetchWithCsrf.mockRejectedValue(new TypeError('Failed to fetch'));
    navMocks.goto.mockImplementation(async (href: string) => {
      if (href.startsWith('/articles/')) {
        throw new TypeError('Failed to fetch');
      }
    });

    let registeredViewHandler:
      | {
          onShortcut?: (event: KeyboardEvent) => boolean;
        }
      | undefined;
    const shortcutShell = {
      registerViewHandler: vi.fn((handlers) => {
        registeredViewHandler = handlers;
        return () => {
          registeredViewHandler = undefined;
        };
      }),
      focusMainContent: vi.fn(),
    };

    mounted = mount(ReaderPage, {
      target: env.container,
      context: new Map<unknown, unknown>([
        [SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell],
        ['openCachedArticle', vi.fn()],
      ]),
      props: {
        data: {
          article: { ...art1, explicitly_hidden: false },
          effectiveMode: 'app' as const,
          neighbors: { previous: null, next: 'art-2' },
          returnPath: '/digest',
          archiveFailed: false,
          markedReadOnOpen: false,
          crawlStatus: 'idle' as const,
        },
      },
    });
    flushSync();
    await tick();

    // 1. Hide button during silent link drop -> queues hide and hydrates art-2 in place
    const moreSummary = env.container.querySelector('#reader-more-actions')
      ?.previousElementSibling as HTMLElement;
    moreSummary?.click();
    flushSync();
    const hideBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>(
        '#reader-more-actions button',
      ),
    ).find((btn) => btn.textContent?.includes('Hide'))!;
    hideBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(env.container.querySelector('article h1')?.textContent).toBe(
        'Story Beta',
      );
    });

    // Switch navigator offline for remaining interactions
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { onLine: false, userAgent: 'Linkedom' },
    });
    env.window.dispatchEvent(new Event('offline'));
    flushSync();

    // 2. Dislike button -> advances to art-3
    const dislikeBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>(
        '#reader-more-actions button',
      ),
    ).find((btn) => btn.textContent?.includes('Dislike'))!;
    dislikeBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(env.container.querySelector('article h1')?.textContent).toBe(
        'Story Gamma',
      );
    });

    // 3. Keyboard shortcut 'h' (toggleHide) -> advances to art-4
    expect(registeredViewHandler?.onShortcut).toBeTypeOf('function');
    registeredViewHandler!.onShortcut!(
      new KeyboardEvent('keydown', { key: 'h', cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.querySelector('article h1')?.textContent).toBe(
        'Story Delta',
      );
    });

    // 4. Keyboard shortcut 'x' (dislike) -> advances to art-5
    registeredViewHandler!.onShortcut!(
      new KeyboardEvent('keydown', { key: 'x', cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.querySelector('article h1')?.textContent).toBe(
        'Story Epsilon',
      );
    });

    // 5. Touch swipe-left on final item art-5 -> hides art-5 and routes to returnPath ('/digest') via goto
    const swipeSurface = env.container.querySelector(
      'article.reader-article',
    ) as HTMLElement;
    expect(swipeSurface).not.toBeNull();
    swipeSurface.dispatchEvent(
      Object.assign(new Event('pointerdown', { bubbles: true }), {
        pointerType: 'touch',
        isPrimary: true,
        clientX: 280,
        clientY: 200,
      }),
    );
    swipeSurface.dispatchEvent(
      Object.assign(new Event('pointermove', { bubbles: true }), {
        pointerType: 'touch',
        isPrimary: true,
        clientX: 150,
        clientY: 202,
      }),
    );
    swipeSurface.dispatchEvent(
      Object.assign(new Event('pointerup', { bubbles: true }), {
        pointerType: 'touch',
        isPrimary: true,
        clientX: 150,
        clientY: 202,
      }),
    );

    await vi.waitFor(() => {
      expect(navMocks.goto).toHaveBeenCalledWith('/digest', { replace: true });
    });
  });

  it('blocks offline Proxy and Archive clicks and Enter/Space keys with warning toasts in both More menu and Blocked frame recovery', async () => {
    const art1 = makeArticle('art-1', 'Guarded Modes Story');
    offlineState.articles.set('art-1', art1);

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { onLine: false, userAgent: 'Linkedom' },
    });
    pageState.page.url = new URL(
      'http://localhost/articles/art-1?mode=iframe&from=%2Fsaved',
    );

    mounted = mount(ReaderPage, {
      target: env.container,
      props: {
        data: {
          article: { ...art1, explicitly_hidden: false },
          effectiveMode: 'iframe' as const,
          neighbors: { previous: null, next: null },
          returnPath: '/saved',
          archiveFailed: false,
          markedReadOnOpen: false,
          crawlStatus: 'idle' as const,
        },
      },
    });
    flushSync();

    const moreProxy = env.container.querySelector<HTMLAnchorElement>(
      '#reader-more-actions a[aria-label="Proxy mode"]',
    )!;
    const moreArchive = env.container.querySelector<HTMLAnchorElement>(
      '#reader-more-actions a[aria-label="Archive mode"]',
    )!;
    const recoveryProxy = env.container.querySelector<HTMLAnchorElement>(
      '[aria-label="Blocked frame recovery"] a[aria-label="Proxy mode"]',
    )!;

    expect(moreProxy.getAttribute('aria-disabled')).toBe('true');
    expect(moreArchive.getAttribute('aria-disabled')).toBe('true');
    expect(recoveryProxy.getAttribute('aria-disabled')).toBe('true');

    const proxyClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    moreProxy.dispatchEvent(proxyClick);
    expect(proxyClick.defaultPrevented).toBe(true);
    expect(getToasts().at(-1)).toMatchObject({
      message:
        'Proxy mode requires an internet connection — showing Reader mode',
      type: 'warning',
    });

    const archiveEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    moreArchive.dispatchEvent(archiveEnter);
    expect(archiveEnter.defaultPrevented).toBe(true);
    expect(getToasts().at(-1)).toMatchObject({
      message:
        'Archive mode requires an internet connection — showing Reader mode',
      type: 'warning',
    });

    const recoverySpace = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    recoveryProxy.dispatchEvent(recoverySpace);
    expect(recoverySpace.defaultPrevented).toBe(true);
    expect(navMocks.goto).not.toHaveBeenCalled();
  });

  it('completes returnToStream within 120ms before a 220ms HTTP 503 settles for Save, Like, Hide, and Read while retaining optimistic cache on unmount and queuing outbox mutations', async () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: { onLine: true, userAgent: 'Linkedom' },
      });

      const scenarios: Array<{
        id: string;
        actionType: 'save' | 'thumbs_up' | 'hide' | 'read';
        trigger: (container: HTMLElement) => void;
        clickBack: boolean;
        expectedOptimistic: Partial<OfflineArticle>;
      }> = [
        {
          id: 'art-503-save',
          actionType: 'save',
          clickBack: true,
          trigger: (container) => {
            container
              .querySelector<HTMLButtonElement>(
                'button[aria-label="Save article"]',
              )!
              .click();
          },
          expectedOptimistic: { saved: true },
        },
        {
          id: 'art-503-like',
          actionType: 'thumbs_up',
          clickBack: true,
          trigger: (container) => {
            container
              .querySelector<HTMLButtonElement>(
                'button[aria-label="Like article"]',
              )!
              .click();
          },
          expectedOptimistic: { thumbs_up: true },
        },
        {
          id: 'art-503-read',
          actionType: 'read',
          clickBack: true,
          trigger: (container) => {
            container
              .querySelector<HTMLButtonElement>(
                'button[aria-label="Read article"]',
              )!
              .click();
          },
          expectedOptimistic: { read: true },
        },
        {
          id: 'art-503-hide',
          actionType: 'hide',
          clickBack: true,
          trigger: (container) => {
            const moreSummary = container.querySelector('#reader-more-actions')
              ?.previousElementSibling as HTMLElement;
            moreSummary?.click();
            flushSync();
            const hideBtn = Array.from(
              container.querySelectorAll<HTMLButtonElement>(
                '#reader-more-actions button',
              ),
            ).find((btn) => btn.textContent?.includes('Hide'))!;
            hideBtn.click();
          },
          expectedOptimistic: {
            hidden: true,
            hide_reason: 'manual_hide',
          },
        },
      ];

      for (const scenario of scenarios) {
        vi.clearAllMocks();
        offlineState.reset();
        const baseArticle = makeArticle(
          scenario.id,
          `Story ${scenario.actionType}`,
        );
        offlineState.articles.set(scenario.id, baseArticle);
        pageState.page.url = new URL(
          `http://localhost/articles/${scenario.id}?from=%2Finbox`,
        );

        let responseSettled = false;
        csrfMocks.fetchWithCsrf.mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              setTimeout(() => {
                responseSettled = true;
                resolve(
                  new Response(
                    JSON.stringify({ error: 'Upstream gateway restarting' }),
                    {
                      status: 503,
                      headers: { 'Content-Type': 'application/json' },
                    },
                  ),
                );
              }, 220);
            }),
        );

        mounted = mount(ReaderPage, {
          target: env.container,
          props: {
            data: {
              article: { ...baseArticle, explicitly_hidden: false },
              effectiveMode: 'app' as const,
              neighbors: { previous: null, next: null },
              returnPath: '/inbox',
              archiveFailed: false,
              markedReadOnOpen: false,
              crawlStatus: 'idle' as const,
            },
          },
        });
        flushSync();

        scenario.trigger(env.container);
        flushSync();

        if (scenario.clickBack) {
          const backLink =
            env.container.querySelector<HTMLAnchorElement>('a[href="/inbox"]')!;
          expect(backLink).not.toBeNull();
          const backClick = Object.assign(
            new MouseEvent('click', { bubbles: true, cancelable: true }),
            { button: 0 },
          );
          backLink.dispatchEvent(backClick);
          expect(backClick.defaultPrevented).toBe(true);
        }

        // Before 120ms wait expires, returnToStream is still waiting on in-flight triage
        await vi.advanceTimersByTimeAsync(110);
        expect(navMocks.goto).not.toHaveBeenCalled();
        expect(responseSettled).toBe(false);

        // At 120ms (well before the 220ms 503 settles), navigation completes promptly
        await vi.advanceTimersByTimeAsync(15);
        expect(responseSettled).toBe(false);
        expect(navMocks.goto).toHaveBeenCalledTimes(1);

        // Unmount the reader immediately after returnToStream resolves (at ~125ms)
        await unmount(mounted);
        mounted = null;
        env.container.innerHTML = '';

        // Optimistic cached state is already retained upon unmount
        expect(offlineState.articles.get(scenario.id)).toMatchObject({
          id: scenario.id,
          ...scenario.expectedOptimistic,
        });

        // When the 220ms 503 response arrives after unmount, detached triage queues to outbox without reverting cache
        await vi.advanceTimersByTimeAsync(110);
        expect(responseSettled).toBe(true);
        expect(offlineState.outbox).toEqual([
          expect.objectContaining({
            articleId: scenario.id,
            type: scenario.actionType,
          }),
        ]);
        expect(offlineState.articles.get(scenario.id)).toMatchObject({
          id: scenario.id,
          ...scenario.expectedOptimistic,
        });
        expect(
          offlineMocks.applyMutationToCachedArticle,
        ).not.toHaveBeenCalled();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves cached reading checkpoint fields through offline IndexedDB hydration and shows the resume banner', async () => {
    offlineState.articles.set(
      'art-hydrated-cp',
      makeArticle('art-hydrated-cp', 'Cached Long Read', {
        saved: true,
        content:
          '<h2 id="chapter-2">Chapter 2: Deep Dive</h2><p>' +
          'Long paragraph content. '.repeat(60) +
          '</p>',
        reading_progress_ratio: 0.52,
        reading_checkpoint_heading_id: 'chapter-2',
        reading_checkpoint_heading_text: 'Chapter 2: Deep Dive',
        reading_checkpoint_updated_at: 1_700_000_900_000,
      }),
    );
    pageState.page.url = new URL(
      'http://localhost/articles/art-hydrated-cp?from=%2Fsaved',
    );
    Object.defineProperty(globalThis.navigator, 'onLine', {
      value: false,
      configurable: true,
    });

    try {
      const main = document.createElement('main');
      main.id = 'main-content';
      env.container.appendChild(main);

      mounted = mount(ReaderPage, {
        target: main,
        props: {
          data: {
            article: {
              id: 'art-hydrated-cp',
              url: 'https://example.com/art-hydrated-cp',
              title: 'Cached Long Read',
              content: '<p>Placeholder</p>',
              saved: true,
              explicitly_hidden: false,
            },
            effectiveMode: 'app' as const,
            neighbors: { previous: null, next: null },
            returnPath: '/saved',
            archiveFailed: false,
            markedReadOnOpen: false,
            crawlStatus: 'idle' as const,
            readingCheckpoint: null,
            offlineFallback: true,
          },
        },
      });
      flushSync();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 25));
      flushSync();

      expect(env.container.textContent).toContain('Resume');
      expect(env.container.textContent).toContain('52%');
      expect(env.container.textContent).toContain('Chapter 2: Deep Dive');
    } finally {
      Object.defineProperty(globalThis.navigator, 'onLine', {
        value: true,
        configurable: true,
      });
    }
  });

  it('marks session expired and queues a 401-blocked reading_checkpoint when online checkpoint save returns HTTP 401', async () => {
    Object.defineProperty(globalThis.navigator, 'onLine', {
      value: true,
      configurable: true,
    });
    clearSessionExpired();
    expect(isSessionExpired()).toBe(false);
    vi.useFakeTimers();
    try {
      const article = makeArticle('art-cp-401', 'Expiring Session Story', {
        saved: true,
        content:
          '<h2 id="part-1">Part 1</h2><p>' +
          'Long article text. '.repeat(80) +
          '</p>',
      });
      pageState.page.url = new URL(
        'http://localhost/articles/art-cp-401?from=%2Fsaved',
      );
      csrfMocks.fetchWithCsrf.mockImplementation(async (input) => {
        if (String(input) === '/api/interactions') {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const main = document.createElement('main');
      main.id = 'main-content';
      env.container.appendChild(main);

      mounted = mount(ReaderPage, {
        target: main,
        props: {
          data: {
            article: { ...article, explicitly_hidden: false },
            effectiveMode: 'app' as const,
            neighbors: { previous: null, next: null },
            returnPath: '/saved',
            archiveFailed: false,
            markedReadOnOpen: false,
            crawlStatus: 'idle' as const,
          },
        },
      });
      flushSync();
      await tick();
      await vi.advanceTimersByTimeAsync(100);

      Object.defineProperty(main, 'scrollHeight', {
        value: 2000,
        configurable: true,
      });
      Object.defineProperty(main, 'clientHeight', {
        value: 500,
        configurable: true,
      });
      main.scrollTop = 750;
      main.dispatchEvent(new Event('scroll'));

      // Advance past rAF coalescing and checkpoint debounce
      await vi.advanceTimersByTimeAsync(2500);
      await tick();
      await Promise.resolve();
      await Promise.resolve();

      expect(isSessionExpired()).toBe(true);
      expect(offlineState.outbox).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            articleId: 'art-cp-401',
            type: 'reading_checkpoint',
            blockedStatus: 401,
            checkpoint: expect.objectContaining({
              ratio: 0.5,
            }),
          }),
        ]),
      );
    } finally {
      clearSessionExpired();
      vi.useRealTimers();
    }
  });
});
