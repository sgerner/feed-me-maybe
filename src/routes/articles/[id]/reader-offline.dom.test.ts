import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { SHORTCUT_SHELL_CONTEXT_KEY } from '#lib/utils/keyboard-shortcuts.ts';
import { clearSessionExpired, isSessionExpired } from '#lib/client/auth.ts';
import {
  OFFLINE_OUTBOX_CHANGED_EVENT,
  requeueUnauthorizedMutations,
} from '#lib/offline/outbox.ts';
import {
  FULL_TEXT_TIMEOUT_NOTICE,
  OFFLINE_FULL_TEXT_NOTICE,
  READER_CONTENT_FETCH_TIMEOUT_MS,
  READER_OFFLINE_ABORT_REASON,
} from '#lib/client/reader-crawl.ts';
import type { OfflineArticle, OfflineMutation } from '#lib/offline/types.ts';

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
    ).find((btn) => btn.textContent?.trim() === 'Hide')!;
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
            ).find((btn) => btn.textContent?.trim() === 'Hide')!;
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

  it('restores resumeCheckpoint and displays the resume banner during offline navigation when cached checkpoint data exists', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { onLine: false, userAgent: 'Linkedom' },
    });

    const main = env.document.createElement('main');
    main.id = 'main-content';
    Object.defineProperties(main, {
      scrollHeight: { configurable: true, writable: true, value: 2000 },
      clientHeight: { configurable: true, writable: true, value: 1000 },
      scrollTop: { configurable: true, writable: true, value: 0 },
      scrollLeft: { configurable: true, writable: true, value: 0 },
    });
    env.container.appendChild(main);

    const cachedArticle = makeArticle('art-1', 'Offline Resume Story', {
      content:
        '<h2 id="intro">Intro</h2><p>First paragraph.</p><h2 id="details">Details</h2><p>Second paragraph.</p>',
      reading_progress_ratio: 0.58,
      reading_checkpoint_heading_id: 'details',
      reading_checkpoint_heading_text: 'Details',
      reading_checkpoint_updated_at: 1700001234567,
    });
    offlineState.articles.set('art-1', cachedArticle);

    const dataBox = createReactiveBox({
      article: { ...cachedArticle, explicitly_hidden: false },
      effectiveMode: 'app' as const,
      neighbors: { previous: null, next: null },
      returnPath: '/inbox',
      archiveFailed: false,
      markedReadOnOpen: false,
      crawlStatus: 'idle' as const,
      offlineFallback: true,
      readingCheckpoint: {
        ratio: 0.58,
        headingId: 'details',
        headingText: 'Details',
        updatedAt: 1700001234567,
      },
    });

    mounted = mount(ReaderPage, {
      target: main,
      props: {
        get data() {
          return dataBox.current;
        },
      },
    });
    flushSync();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    flushSync();

    const banner = main.querySelector('[data-reading-checkpoint-banner]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('Details');
    expect(banner?.textContent).toContain('58%');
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

  it('queues reading_checkpoint with blockedStatus 401, marks session expired, and notifies outbox listeners on HTTP 401 while ignoring HTTP 400 and 404', async () => {
    vi.useFakeTimers();
    clearSessionExpired();
    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: { onLine: true, userAgent: 'Linkedom' },
      });

      const main = env.document.createElement('main');
      main.id = 'main-content';
      Object.defineProperties(main, {
        scrollHeight: { configurable: true, writable: true, value: 2000 },
        clientHeight: { configurable: true, writable: true, value: 1000 },
        scrollTop: { configurable: true, writable: true, value: 0 },
        scrollLeft: { configurable: true, writable: true, value: 0 },
      });
      env.container.appendChild(main);

      const outboxEvents: Array<Record<string, unknown>> = [];
      const onOutboxChanged = (event: Event) => {
        outboxEvents.push(
          (event as CustomEvent<Record<string, unknown>>).detail ?? {},
        );
      };
      env.window.addEventListener(
        OFFLINE_OUTBOX_CHANGED_EVENT,
        onOutboxChanged,
      );

      const longArticle = makeArticle('art-1', 'Expired Session Story', {
        content:
          '<h2 id="sec-1">Section One</h2><p>Paragraph 1</p><h2 id="sec-2">Section Two</h2><p>Paragraph 2</p>',
      });
      offlineState.articles.set('art-1', longArticle);

      const dataBox = createReactiveBox({
        article: { ...longArticle, explicitly_hidden: false },
        effectiveMode: 'app' as const,
        neighbors: { previous: null, next: null },
        returnPath: '/inbox',
        archiveFailed: false,
        markedReadOnOpen: false,
        crawlStatus: 'idle' as const,
      });

      mounted = mount(ReaderPage, {
        target: main,
        props: {
          get data() {
            return dataBox.current;
          },
        },
      });
      flushSync();
      await vi.advanceTimersByTimeAsync(120);

      // 1. HTTP 401 marks session expired, queues blockedStatus: 401 + lastError: 'Unauthorized', and notifies outbox listeners
      csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
        }),
      );
      main.scrollTop = 400;
      main.dispatchEvent(new env.window.Event('scroll'));
      await vi.advanceTimersByTimeAsync(1_600);

      expect(isSessionExpired()).toBe(true);
      expect(offlineState.outbox).toHaveLength(1);
      expect(offlineState.outbox[0]).toMatchObject({
        articleId: 'art-1',
        type: 'reading_checkpoint',
        blockedStatus: 401,
        lastError: 'Unauthorized',
        checkpoint: expect.objectContaining({
          ratio: 0.4,
        }),
      });
      expect(outboxEvents).toEqual([{ scope: 'admin' }]);

      // Verify requeueUnauthorizedMutations resumes the queued 401 checkpoint after sign-in
      const queuedMutation: OfflineMutation = {
        id: 'mut-401-cp',
        idempotencyKey: 'idem-401-cp',
        scope: 'admin',
        articleId: 'art-1',
        type: 'reading_checkpoint',
        checkpoint: offlineState.outbox[0]
          .checkpoint as OfflineMutation['checkpoint'],
        dedupeKey: 'admin:art-1:reading_checkpoint',
        sequence: 1,
        queuedAt: Number(offlineState.outbox[0].queuedAt),
        attempts: 0,
        nextAttemptAt: 0,
        state: 'blocked',
        blockedStatus: 401,
        lastError: 'Unauthorized',
      };
      const resumed = requeueUnauthorizedMutations([queuedMutation], 50_000);
      expect(resumed[0]).toMatchObject({
        state: 'pending',
        blockedStatus: undefined,
        lastError: undefined,
        nextAttemptAt: 50_000,
      });

      // 2. HTTP 400 and HTTP 404 must NOT queue checkpoints or mark session expired
      clearSessionExpired();
      offlineState.outbox.length = 0;
      outboxEvents.length = 0;

      csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Bad request' }), { status: 400 }),
      );
      main.scrollTop = 600;
      main.dispatchEvent(new env.window.Event('scroll'));
      await vi.advanceTimersByTimeAsync(1_600);

      csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Not found' }), { status: 404 }),
      );
      main.scrollTop = 800;
      main.dispatchEvent(new env.window.Event('scroll'));
      await vi.advanceTimersByTimeAsync(1_600);

      expect(isSessionExpired()).toBe(false);
      expect(offlineState.outbox).toHaveLength(0);
      expect(outboxEvents).toHaveLength(0);
    } finally {
      clearSessionExpired();
      vi.useRealTimers();
    }
  });

  it('passes timeoutMs for full-text and archive fetches, surfaces retryable TimeoutError notices, and aborts in-flight fetches on offline transitions', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { onLine: true, userAgent: 'Linkedom' },
    });

    const art = makeArticle('art-1', 'Stalled Mobile Fetch Story', {
      body_origin: 'feed',
      content: '<p>Short feed teaser.</p>',
    });

    const dataBox = createReactiveBox({
      article: { ...art, explicitly_hidden: false },
      effectiveMode: 'app' as 'app' | 'archive',
      neighbors: { previous: null, next: null },
      returnPath: '/inbox',
      archiveFailed: false,
      markedReadOnOpen: false,
      crawlStatus: 'idle' as const,
    });

    mounted = mount(ReaderPage, {
      target: env.container,
      props: {
        get data() {
          return dataBox.current;
        },
      },
    });
    flushSync();

    // 1. TimeoutError resets fetchingContent, unlocks the button, and shows a retryable timeout notice
    csrfMocks.fetchWithCsrf.mockRejectedValueOnce(
      new DOMException('The operation timed out.', 'TimeoutError'),
    );

    const fetchBtn = env.container.querySelector<HTMLButtonElement>(
      'button[title="Fetch full text (d)"]',
    )!;
    expect(fetchBtn).not.toBeNull();
    fetchBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(
        env.container.querySelector('[role="alert"]')?.textContent,
      ).toContain(FULL_TEXT_TIMEOUT_NOTICE);
    });

    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/articles/art-1/content',
      expect.objectContaining({
        method: 'POST',
        signal: expect.any(AbortSignal),
        timeoutMs: READER_CONTENT_FETCH_TIMEOUT_MS,
      }),
    );
    expect(fetchBtn.getAttribute('aria-busy')).toBe('false');
    expect(fetchBtn.getAttribute('aria-disabled')).toBe('false');
    expect(fetchBtn.textContent).toContain('Retry full text');

    // 2. Going offline while a full-text fetch is in flight aborts the controller, unlocks the button, and shows the offline notice
    let capturedSignal: AbortSignal | undefined;
    csrfMocks.fetchWithCsrf.mockImplementationOnce(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = init?.signal;
          init?.signal?.addEventListener('abort', () => {
            reject(
              init.signal?.reason ?? new DOMException('Aborted', 'AbortError'),
            );
          });
        }),
    );

    fetchBtn.click();
    flushSync();
    expect(fetchBtn.getAttribute('aria-busy')).toBe('true');
    expect(fetchBtn.getAttribute('aria-disabled')).toBe('true');
    expect(capturedSignal?.aborted).toBe(false);

    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    env.window.dispatchEvent(new env.window.Event('offline'));

    await vi.waitFor(() => {
      flushSync();
      expect(fetchBtn.getAttribute('aria-busy')).toBe('false');
      expect(fetchBtn.getAttribute('aria-disabled')).toBe('false');
      expect(
        env.container.querySelector('[role="alert"]')?.textContent,
      ).toContain(OFFLINE_FULL_TEXT_NOTICE);
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(capturedSignal?.reason).toBe(READER_OFFLINE_ABORT_REASON);

    // 3. After reconnecting, the reader can immediately retry and load full text
    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    env.window.dispatchEvent(new env.window.Event('online'));
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        content: '<p>Recovered full article text after reconnect.</p>',
      }),
    );

    fetchBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain(
        'Recovered full article text after reconnect.',
      );
    });

    // 4. Archive snapshot mode also passes READER_CONTENT_FETCH_TIMEOUT_MS alongside signal
    await unmount(mounted);
    mounted = null;
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        archiveContent: '<p>Archived snapshot body.</p>',
      }),
    );
    const archiveDataBox = createReactiveBox({
      article: { ...art, explicitly_hidden: false },
      effectiveMode: 'archive' as const,
      neighbors: { previous: null, next: null },
      returnPath: '/inbox',
      archiveFailed: false,
      markedReadOnOpen: false,
      crawlStatus: 'idle' as const,
    });
    mounted = mount(ReaderPage, {
      target: env.container,
      props: {
        get data() {
          return archiveDataBox.current;
        },
      },
    });
    flushSync();

    const archiveBtn = env.container.querySelector<HTMLButtonElement>(
      'button[title="Fetch archived text (d)"]',
    )!;
    expect(archiveBtn).not.toBeNull();
    archiveBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Archived snapshot body.');
    });
    expect(csrfMocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/articles/art-1/content',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ mode: 'archive', force: true }),
        signal: expect.any(AbortSignal),
        timeoutMs: READER_CONTENT_FETCH_TIMEOUT_MS,
      }),
    );
  });

  it('preserves enclosure player across synthetic offline hydration and hydrateOfflineNeighborInPlace, shows offline hint, and surfaces accessible playback errors', async () => {
    const ep1 = makeArticle('ep-1', 'Episode One', {
      enclosure_url: 'https://cdn.podcast.example/ep-1.mp3',
      enclosure_type: 'audio/mpeg',
      enclosure_kind: 'audio',
      enclosure_length: 10 * 1024 * 1024,
    });
    const ep2 = makeArticle('ep-2', 'Episode Two', {
      enclosure_url: 'https://cdn.podcast.example/ep-2.mp4',
      enclosure_type: 'video/mp4',
      enclosure_kind: 'video',
      enclosure_length: 25 * 1024 * 1024,
    });
    offlineState.articles.set(ep1.id, ep1);
    offlineState.articles.set(ep2.id, ep2);

    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    pageState.page.url = new URL(
      'http://localhost/articles/ep-1?from=%2Finbox&queued=1',
    );
    sessionStorageMock.setItem(
      'feed-me-maybe:reader-queue',
      JSON.stringify({
        ids: ['ep-1', 'ep-2'],
        source: '/inbox',
        scope: 'admin',
        updatedAt: Date.now(),
      }),
    );

    const dataBox = createReactiveBox({
      article: {
        id: 'ep-1',
        url: 'https://example.com/ep-1',
        title: 'Episode One',
        content: null,
        summary: null,
        explicitly_hidden: false,
      },
      effectiveMode: 'app' as const,
      neighbors: { previous: null, next: null },
      returnPath: '/inbox',
      archiveFailed: false,
      markedReadOnOpen: false,
      offlineFallback: true,
      crawlStatus: 'idle' as const,
    });

    mounted = mount(ReaderPage, {
      target: env.container,
      props: {
        get data() {
          return dataBox.current;
        },
      },
    });
    flushSync();

    const audioStore = await import('#lib/stores/audio-player.svelte.ts');
    audioStore.resetAudioPlayerForTests();
    audioStore.configureAudioPlayerForTests({
      mediaSession: null,
      offline: true,
    });

    await vi.waitFor(() => {
      flushSync();
      const player = env.container.querySelector('#reader-enclosure-player');
      expect(player).not.toBeNull();
      expect(
        player
          ?.querySelector('#reader-enclosure-audio-bar')
          ?.getAttribute('data-enclosure-url'),
      ).toBe('https://cdn.podcast.example/ep-1.mp3');
      expect(player?.querySelector('audio')).toBeNull();
    });

    const offlineHint = env.container.querySelector(
      '#reader-enclosure-offline-hint',
    );
    expect(offlineHint).not.toBeNull();
    expect(offlineHint?.textContent).toContain('requires a connection');

    const playBtn = env.container.querySelector<HTMLButtonElement>(
      '#reader-enclosure-play-toggle',
    )!;
    playBtn.click();
    await Promise.resolve();
    flushSync();

    const audioErr = env.container.querySelector(
      '#reader-enclosure-playback-error',
    );
    expect(audioErr).not.toBeNull();
    expect(audioErr?.getAttribute('role')).toBe('alert');
    expect(audioErr?.textContent).toContain('Unable to play this audio');
    audioStore.resetAudioPlayerForTests();

    // Navigate to next cached neighbor in place -> preserves video enclosure and resets prior error
    await vi.waitFor(() => {
      flushSync();
      expect(
        env.container.querySelector('a[aria-label="Next article"]'),
      ).not.toBeNull();
    });
    const nextLink = env.container.querySelector<HTMLAnchorElement>(
      'a[aria-label="Next article"]',
    )!;
    nextLink.dispatchEvent(
      Object.assign(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
        { button: 0 },
      ),
    );

    await vi.waitFor(() => {
      flushSync();
      const videoEl = env.container.querySelector(
        '#reader-enclosure-player video',
      );
      expect(videoEl).not.toBeNull();
      expect(videoEl?.getAttribute('src')).toBe(
        'https://cdn.podcast.example/ep-2.mp4',
      );
    });
    expect(
      env.container.querySelector('#reader-enclosure-playback-error'),
    ).toBeNull();
    expect(
      env.container.querySelector('#reader-enclosure-offline-hint')
        ?.textContent,
    ).toContain('Streaming video requires a connection');

    const videoEl = env.container.querySelector<HTMLVideoElement>(
      '#reader-enclosure-player video',
    )!;
    videoEl.dispatchEvent(new env.window.Event('error'));
    flushSync();
    const videoErr = env.container.querySelector(
      '#reader-enclosure-playback-error',
    );
    expect(videoErr?.getAttribute('role')).toBe('alert');
    expect(videoErr?.textContent).toContain('Unable to play this video');
  });

  it('persists reader tag edits to IndexedDB via cacheArticles and shows updated tags in offline fallback with editing disabled', async () => {
    const baseArticle = makeArticle('art-tag-reader', 'Reader Tagged Story', {
      saved: true,
      user_tags: ['initial'],
    });
    offlineState.articles.set(baseArticle.id, baseArticle);

    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    pageState.page.url = new URL(
      'http://localhost/articles/art-tag-reader?from=%2Fsaved',
    );

    const onlineBox = createReactiveBox({
      article: {
        ...baseArticle,
        explicitly_hidden: false,
      },
      allTags: ['initial'],
      effectiveMode: 'app' as const,
      neighbors: { previous: null, next: null },
      returnPath: '/saved',
      archiveFailed: false,
      markedReadOnOpen: false,
      offlineFallback: false,
      crawlStatus: 'idle' as const,
    });

    mounted = mount(ReaderPage, {
      target: env.container,
      props: {
        get data() {
          return onlineBox.current;
        },
      },
    });
    flushSync();

    const addTrigger = env.container.querySelector<HTMLButtonElement>(
      '[data-article-tag-add-trigger]',
    );
    expect(addTrigger).toBeTruthy();
    addTrigger!.click();
    flushSync();
    await tick();

    const tagInput = env.container.querySelector<HTMLInputElement>(
      '[data-article-tag-input]',
    );
    expect(tagInput).toBeTruthy();
    tagInput!.value = 'systems';
    tagInput!.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    flushSync();

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ tags: ['initial', 'systems'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const submitBtn = env.container.querySelector<HTMLButtonElement>(
      '[data-article-tag-submit]',
    );
    expect(submitBtn).toBeTruthy();
    submitBtn!.click();
    flushSync();

    await vi.waitFor(() => {
      expect(offlineMocks.cacheArticles).toHaveBeenCalledWith(
        'admin',
        expect.arrayContaining([
          expect.objectContaining({
            id: 'art-tag-reader',
            user_tags: ['initial', 'systems'],
          }),
        ]),
      );
    });
    expect(offlineState.articles.get('art-tag-reader')?.user_tags).toEqual([
      'initial',
      'systems',
    ]);

    await unmount(mounted);
    mounted = null;

    // Reopen the same article in offline reader fallback using the cached record.
    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    const cachedRecord = offlineState.articles.get('art-tag-reader')!;
    const offlineBox = createReactiveBox({
      article: {
        ...cachedRecord,
        explicitly_hidden: false,
      },
      effectiveMode: 'app' as const,
      neighbors: { previous: null, next: null },
      returnPath: '/saved',
      archiveFailed: false,
      markedReadOnOpen: false,
      offlineFallback: true,
      crawlStatus: 'idle' as const,
    });

    mounted = mount(ReaderPage, {
      target: env.container,
      props: {
        get data() {
          return offlineBox.current;
        },
      },
    });
    flushSync();

    expect(
      env.container.querySelector('[data-article-tag-pill="initial"]'),
    ).toBeTruthy();
    expect(
      env.container.querySelector('[data-article-tag-pill="systems"]'),
    ).toBeTruthy();
    // Editing remains disabled in offline reader mode.
    expect(
      env.container.querySelector('[data-article-tag-add-trigger]'),
    ).toBeNull();
    expect(env.container.querySelector('[data-article-tag-remove]')).toBeNull();
  });
});
