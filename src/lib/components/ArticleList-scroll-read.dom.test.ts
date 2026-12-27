import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OFFLINE_SYNC_RECONCILED_EVENT } from '#lib/client/triage.ts';
import { STREAM_DENSITY_STORAGE_KEY } from '#lib/stream-density.ts';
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
  applyMutationToCachedArticle: vi.fn<
    (scope: string, articleId: string, action: string) => Promise<void>
  >(async () => undefined),
  applyMutationsToCachedArticles: vi.fn(async () => undefined),
  cacheArticles: vi.fn(async () => undefined),
  clearSupersededOfflineMutations: vi.fn(async () => undefined),
  enqueueOfflineMutation: vi.fn(async () => ({})),
  getCachedArticleById: vi.fn(async () => null),
  getCachedArticles: vi.fn<
    (
      scope: string,
      options?: { unreadOnly?: boolean; preserveReadIds?: readonly string[] },
    ) => Promise<Record<string, unknown>[]>
  >(async () => []),
  getCachedHistoryArticles: vi.fn(async () => []),
  getCachedOfflineGlobalSettings: vi.fn<
    () => { markReadOnScroll?: boolean; hideOnOpen?: boolean } | undefined
  >(() => undefined),
  hasSyntheticOfflineFallback: vi.fn(() => false),
  matchesOfflineVisibility: vi.fn(() => true),
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT: 'feed-me-maybe:private-data-cleared',
  reconcileArticlesWithOfflineState: vi.fn<
    (
      scope: string,
      items: Record<string, unknown>[],
      options?: { unreadOnly?: boolean; preserveReadIds?: readonly string[] },
    ) => Promise<Record<string, unknown>[]>
  >(async (_scope, items) => items),
  reconcileMutedArticlesInCache: vi.fn(async () => undefined),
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
        articleOpenMode: 'app',
        hideOnOpen: false,
        markReadOnScroll: false,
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

function makeArticles(count: number, overrides: Record<string, unknown> = {}) {
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    return {
      id: `art-${n}`,
      url: `https://example.com/story-${n}`,
      title: `Story ${n}`,
      summary: `<p>Summary ${n}</p>`,
      feed_title: 'Systems Daily',
      read: false,
      saved: false,
      hidden: false,
      ...overrides,
    };
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface MockObserverRecord {
  callback: IntersectionObserverCallback;
  options?: IntersectionObserverInit;
  observed: Set<Element>;
}

function installMockIntersectionObserver(env: DomTestEnv) {
  const observers: MockObserverRecord[] = [];
  class MockIntersectionObserver implements IntersectionObserver {
    readonly root: Element | Document | null;
    readonly rootMargin: string;
    readonly scrollMargin: string;
    readonly thresholds: ReadonlyArray<number>;
    private readonly record: MockObserverRecord;

    constructor(
      callback: IntersectionObserverCallback,
      options?: IntersectionObserverInit,
    ) {
      this.root = options?.root ?? null;
      this.rootMargin = options?.rootMargin ?? '0px';
      this.scrollMargin = '0px';
      this.thresholds = Array.isArray(options?.threshold)
        ? options.threshold
        : [options?.threshold ?? 0];
      this.record = { callback, options, observed: new Set() };
      observers.push(this.record);
    }

    observe(target: Element) {
      this.record.observed.add(target);
    }

    unobserve(target: Element) {
      this.record.observed.delete(target);
    }

    disconnect() {
      this.record.observed.clear();
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }

  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  Object.defineProperty(env.window, 'IntersectionObserver', {
    configurable: true,
    value: MockIntersectionObserver,
  });

  function findArticleObserver(): MockObserverRecord {
    const match = observers.find((obs) =>
      [...obs.observed].some((el) => el.tagName === 'ARTICLE'),
    );
    if (!match) {
      throw new Error('Article visibility IntersectionObserver not found');
    }
    return match;
  }

  function triggerExit(
    articleEl: Element,
    {
      bottom,
      rootTop = 0,
      isIntersecting = false,
    }: { bottom: number; rootTop?: number; isIntersecting?: boolean },
  ) {
    const obs = findArticleObserver();
    const entry = {
      target: articleEl,
      isIntersecting,
      intersectionRatio: isIntersecting ? 0.5 : 0,
      boundingClientRect: {
        top: bottom - 200,
        bottom,
        left: 0,
        right: 600,
        width: 600,
        height: 200,
        x: 0,
        y: bottom - 200,
        toJSON: () => ({}),
      },
      rootBounds: {
        top: rootTop,
        bottom: rootTop + 800,
        left: 0,
        right: 600,
        width: 600,
        height: 800,
        x: 0,
        y: rootTop,
        toJSON: () => ({}),
      },
      intersectionRect: {
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      },
      time: Date.now(),
    } as IntersectionObserverEntry;
    obs.callback([entry], {} as IntersectionObserver);
  }

  return { observers, findArticleObserver, triggerExit };
}

function getArticleStateBatchCalls() {
  return csrfMocks.fetchWithCsrf.mock.calls.filter(
    ([url]) => url === '/api/article-state',
  );
}

describe('ArticleList opt-in mark-as-read on scroll', () => {
  let domEnv: DomTestEnv;
  let mainEl: HTMLElement;
  let mounted: Record<string, unknown> | null = null;
  let ioControl: ReturnType<typeof installMockIntersectionObserver>;
  let shortcutRegistration: ShortcutViewRegistration | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    shortcutRegistration = null;
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }

    domEnv = setupDomTestEnv();
    const storage = createStorageMock();
    vi.stubGlobal('sessionStorage', storage);
    Object.defineProperty(domEnv.window, 'sessionStorage', {
      configurable: true,
      value: storage,
    });

    mainEl = domEnv.document.createElement('main');
    mainEl.scrollTop = 0;
    domEnv.document.body.innerHTML = '';
    domEnv.document.body.appendChild(mainEl);
    const container = domEnv.document.createElement('div');
    mainEl.appendChild(container);
    domEnv.container = container;

    ioControl = installMockIntersectionObserver(domEnv);

    pageState.page.url = new URL('http://localhost/');
    pageState.page.data = {
      sessionId: 'sess-1',
      userId: 'admin',
      feeds: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
        markReadOnScroll: false,
      },
    };
    offlineMocks.getCachedOfflineGlobalSettings.mockReturnValue(undefined);
    offlineMocks.getCachedArticles.mockReset().mockResolvedValue([]);
    offlineMocks.reconcileArticlesWithOfflineState
      .mockReset()
      .mockImplementation(async (_scope, items) => items);

    csrfMocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url === '/api/article-state') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            action?: string;
            articleIds?: string[];
            articleId?: string;
          };
          const ids =
            body.articleIds ?? (body.articleId ? [body.articleId] : []);
          const isRead = body.action === 'read';
          const changes = ids.map((id) => ({
            articleId: id,
            changed: true,
            after: {
              read: isRead,
              saved: false,
              hidden: false,
              thumbsUp: false,
              thumbsDown: false,
            },
          }));
          return jsonResponse({
            success: true,
            operationId: `op-${ids.join(',')}`,
            changes,
          });
        }
        if (url === '/api/article-state/undo') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            operationId?: string;
          };
          const restoredArticleIds = body.operationId?.startsWith('op-')
            ? body.operationId.slice(3).split(',').filter(Boolean)
            : [];
          return jsonResponse({ success: true, restoredArticleIds });
        }
        return jsonResponse({ success: true });
      },
    );
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    vi.useRealTimers();
    domEnv.cleanup();
  });

  function createShortcutContext(): Map<string, ShortcutShellContext> {
    const ctx = new Map<string, ShortcutShellContext>();
    ctx.set(SHORTCUT_SHELL_CONTEXT_KEY, {
      registerViewHandler(reg: ShortcutViewRegistration) {
        shortcutRegistration = reg;
        return () => {
          if (shortcutRegistration === reg) {
            shortcutRegistration = null;
          }
        };
      },
    } as ShortcutShellContext);
    return ctx;
  }

  function scrollMainTo(scrollTop: number) {
    mainEl.scrollTop = scrollTop;
    mainEl.dispatchEvent(new domEnv.window.Event('scroll'));
  }

  it('triggers zero batch read calls when markReadOnScroll is off (default)', async () => {
    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: makeArticles(4),
      },
    });
    flushSync();
    await tick();

    scrollMainTo(320);
    const card1 = domEnv.container.querySelector('#article-art-1')!;
    const card2 = domEnv.container.querySelector('#article-art-2')!;
    ioControl.triggerExit(card1, { bottom: -40, rootTop: 0 });
    ioControl.triggerExit(card2, { bottom: -10, rootTop: 0 });

    await vi.advanceTimersByTimeAsync(700);
    expect(getArticleStateBatchCalls()).toHaveLength(0);
  });

  it('marks only top-exited unread cards in a debounced batch during downward scroll and supports atomic Undo', async () => {
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).markReadOnScroll = true;

    const initialArticles = makeArticles(4);
    initialArticles[2]!.read = true; // already read

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: initialArticles,
      },
    });
    flushSync();
    await tick();

    // Downward scroll past art-1, art-2 (unread), art-3 (already read), and art-4 exiting bottom
    scrollMainTo(450);
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-1')!, {
      bottom: -80,
      rootTop: 0,
    });
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-2')!, {
      bottom: -5,
      rootTop: 0,
    });
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-3')!, {
      bottom: -2,
      rootTop: 0,
    });
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-4')!, {
      bottom: 920,
      rootTop: 0,
    });

    // Not flushed before debounce window settles
    await vi.advanceTimersByTimeAsync(300);
    expect(getArticleStateBatchCalls()).toHaveLength(0);

    // Flushed after 500ms debounce
    await vi.advanceTimersByTimeAsync(250);
    const batchCalls = getArticleStateBatchCalls();
    expect(batchCalls).toHaveLength(1);
    const payload = JSON.parse(String(batchCalls[0]![1]?.body ?? '{}')) as {
      action: string;
      articleIds: string[];
    };
    expect(payload.action).toBe('read');
    expect(payload.articleIds).toEqual(['art-1', 'art-2']);

    flushSync();
    await tick();

    // Undo toast surfaced and restores both articles in batch
    const undoToast = getToasts().find((t) => Boolean(t.action));
    expect(undoToast).toBeDefined();
    expect(undoToast?.message).toBe('Marked 2 articles as read');
    await undoToast?.action?.run();
    flushSync();
    await tick();

    const card1ReadBadge = domEnv.container
      .querySelector('#article-art-1')
      ?.textContent?.includes('Read');
    const card2ReadBadge = domEnv.container
      .querySelector('#article-art-2')
      ?.textContent?.includes('Read');
    expect(card1ReadBadge).toBe(false);
    expect(card2ReadBadge).toBe(false);
  });

  it('falls back to cached offline globalSettings when pageStore.data.globalSettings is absent', async () => {
    pageState.page.data = {
      sessionId: 'sess-1',
      userId: 'admin',
      feeds: [],
      totalFeeds: 1,
      pausedFeeds: 0,
    };
    offlineMocks.getCachedOfflineGlobalSettings.mockReturnValue({
      markReadOnScroll: true,
      hideOnOpen: false,
    });

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: makeArticles(2),
      },
    });
    flushSync();
    await tick();

    scrollMainTo(280);
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-1')!, {
      bottom: -30,
      rootTop: 0,
    });
    await vi.advanceTimersByTimeAsync(550);

    expect(getArticleStateBatchCalls()).toHaveLength(1);
  });

  it('ignores upward scrolling and never queues scroll-read mutations', async () => {
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).markReadOnScroll = true;

    mainEl.scrollTop = 600;
    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: makeArticles(3),
      },
    });
    flushSync();
    await tick();

    // Scroll upward
    scrollMainTo(300);
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-1')!, {
      bottom: -20,
      rootTop: 0,
    });

    await vi.advanceTimersByTimeAsync(700);
    expect(getArticleStateBatchCalls()).toHaveLength(0);
  });

  it('never queues scroll-read during back-navigation scroll restoration', async () => {
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).markReadOnScroll = true;

    // Seed a scroll restore snapshot so onMount enters isRestoringScroll
    sessionStorage.setItem(
      'feed-me-maybe:scroll-restore:/',
      JSON.stringify({
        scrollTop: 500,
        page: 1,
        targetArticleId: 'art-3',
        savedAt: Date.now(),
      }),
    );

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: makeArticles(4),
      },
    });
    flushSync();

    // Fire top-edge exit during restoration
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-1')!, {
      bottom: -60,
      rootTop: 0,
    });

    await vi.advanceTimersByTimeAsync(700);
    expect(getArticleStateBatchCalls()).toHaveLength(0);
  });

  it.each([
    ['savedOnly', { savedOnly: true }],
    ['historyOnly', { historyOnly: true }],
    ['isBoostReview', { feedbackMode: 'boost' as const }],
    ['keepHiddenCards', { keepHiddenCards: true }],
  ])(
    'never queues scroll-read in protected view: %s',
    async (_label, extraProps) => {
      (
        pageState.page.data.globalSettings as Record<string, unknown>
      ).markReadOnScroll = true;

      mounted = mount(ArticleList, {
        target: domEnv.container,
        props: {
          articles: makeArticles(3),
          ...extraProps,
        },
      });
      flushSync();
      await tick();

      scrollMainTo(300);
      ioControl.triggerExit(domEnv.container.querySelector('#article-art-1')!, {
        bottom: -50,
        rootTop: 0,
      });

      await vi.advanceTimersByTimeAsync(700);
      expect(getArticleStateBatchCalls()).toHaveLength(0);
    },
  );

  it('pins manually unread articles (via m shortcut and card menu) for the session', async () => {
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).markReadOnScroll = true;

    const initialArticles = makeArticles(3);
    initialArticles[0]!.read = true;
    initialArticles[1]!.read = true;

    mounted = mount(ArticleList, {
      target: domEnv.container,
      context: createShortcutContext(),
      props: {
        articles: initialArticles,
      },
    });
    flushSync();
    await tick();

    // 1. Mark art-1 unread via 'm' keyboard shortcut
    const card1 =
      domEnv.container.querySelector<HTMLElement>('#article-art-1')!;
    card1.dispatchEvent(new domEnv.window.Event('focusin', { bubbles: true }));
    flushSync();
    shortcutRegistration?.onShortcut?.({
      key: 'm',
      preventDefault: vi.fn(),
    } as unknown as ShortcutKeyEvent);
    await tick();

    // 2. Mark art-2 unread via card overflow button
    const unreadBtn2 = domEnv.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Mark as unread Story 2"]',
    );
    expect(unreadBtn2).not.toBeNull();
    unreadBtn2!.click();
    await tick();

    csrfMocks.fetchWithCsrf.mockClear();

    // Scroll down past art-1, art-2, and art-3: only art-3 should be queued
    scrollMainTo(600);
    ioControl.triggerExit(card1, { bottom: -100, rootTop: 0 });
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-2')!, {
      bottom: -60,
      rootTop: 0,
    });
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-3')!, {
      bottom: -20,
      rootTop: 0,
    });

    await vi.advanceTimersByTimeAsync(550);
    const batchCalls = getArticleStateBatchCalls();
    expect(batchCalls).toHaveLength(1);
    const payload = JSON.parse(String(batchCalls[0]![1]?.body ?? '{}')) as {
      articleIds: string[];
    };
    expect(payload.articleIds).toEqual(['art-3']);
  });

  it('keeps scroll-marked cards mounted in place with read styling in unread-only views with zero scroll jumps', async () => {
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).markReadOnScroll = true;

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: makeArticles(4),
        unreadOnly: true,
      },
    });
    flushSync();
    await tick();

    scrollMainTo(420);
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-1')!, {
      bottom: -50,
      rootTop: 0,
    });
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-2')!, {
      bottom: -10,
      rootTop: 0,
    });

    await vi.advanceTimersByTimeAsync(550);
    flushSync();
    await tick();

    // All 4 cards remain mounted in place (no removal in unread-only view)
    expect(domEnv.container.querySelectorAll('article')).toHaveLength(4);
    expect(mainEl.scrollTop).toBe(420);

    // Scroll-marked cards display read styling in place
    expect(
      domEnv.container.querySelector('#article-art-1')?.textContent,
    ).toContain('Read');
    expect(
      domEnv.container.querySelector('#article-art-2')?.textContent,
    ).toContain('Read');
    expect(
      domEnv.container.querySelector('#article-art-3')?.textContent,
    ).not.toContain('Read');
  });

  it('cancels pending scroll-read debounce timer cleanly on unmount', async () => {
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).markReadOnScroll = true;

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: makeArticles(3),
      },
    });
    flushSync();
    await tick();

    scrollMainTo(300);
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-1')!, {
      bottom: -40,
      rootTop: 0,
    });

    await unmount(mounted);
    mounted = null;

    await vi.advanceTimersByTimeAsync(700);
    expect(getArticleStateBatchCalls()).toHaveLength(0);
  });

  it('cancels pending scroll-read when a top-exited card re-enters on upward scroll before debounce timeout', async () => {
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).markReadOnScroll = true;

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: makeArticles(3),
      },
    });
    flushSync();
    await tick();

    const card1 = domEnv.container.querySelector('#article-art-1')!;

    // Scroll down past art-1 so it exits above the top edge and enters the pending debounce queue
    scrollMainTo(420);
    ioControl.triggerExit(card1, {
      bottom: -40,
      rootTop: 0,
      isIntersecting: false,
    });

    // Reverse direction before the 500ms debounce settles so art-1 re-enters the viewport
    await vi.advanceTimersByTimeAsync(250);
    scrollMainTo(120);
    ioControl.triggerExit(card1, {
      bottom: 160,
      rootTop: 0,
      isIntersecting: true,
    });

    // Advance well past the debounce timeout
    await vi.advanceTimersByTimeAsync(700);
    flushSync();
    await tick();

    expect(getArticleStateBatchCalls()).toHaveLength(0);
    expect(card1.textContent).not.toContain('Read');
    expect(getToasts().filter((t) => Boolean(t.action))).toHaveLength(0);
  });

  it('rechecks top-exit eligibility at flush time so a card back inside the viewport is skipped while still-exited cards flush', async () => {
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).markReadOnScroll = true;

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: makeArticles(3),
      },
    });
    flushSync();
    await tick();

    const card1 =
      domEnv.container.querySelector<HTMLElement>('#article-art-1')!;
    const card2 =
      domEnv.container.querySelector<HTMLElement>('#article-art-2')!;

    vi.spyOn(mainEl, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 800,
      left: 0,
      right: 600,
      width: 600,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(card1, 'getBoundingClientRect').mockReturnValue({
      top: -260,
      bottom: -60,
      left: 0,
      right: 600,
      width: 600,
      height: 200,
      x: 0,
      y: -260,
      toJSON: () => ({}),
    });
    const card2Rect = vi.spyOn(card2, 'getBoundingClientRect').mockReturnValue({
      top: -220,
      bottom: -20,
      left: 0,
      right: 600,
      width: 600,
      height: 200,
      x: 0,
      y: -220,
      toJSON: () => ({}),
    });

    // Scroll down past art-1 and art-2
    scrollMainTo(500);
    ioControl.triggerExit(card1, { bottom: -60, rootTop: 0 });
    ioControl.triggerExit(card2, { bottom: -20, rootTop: 0 });

    // Before debounce fires, user reverses slightly so card2's live DOM rect is back in view
    // (even if IntersectionObserver re-entry hasn't fired yet)
    await vi.advanceTimersByTimeAsync(200);
    card2Rect.mockReturnValue({
      top: 10,
      bottom: 210,
      left: 0,
      right: 600,
      width: 600,
      height: 200,
      x: 0,
      y: 10,
      toJSON: () => ({}),
    });
    scrollMainTo(360);

    await vi.advanceTimersByTimeAsync(600);
    flushSync();
    await tick();

    const batchCalls = getArticleStateBatchCalls();
    expect(batchCalls).toHaveLength(1);
    const payload = JSON.parse(String(batchCalls[0]![1]?.body ?? '{}')) as {
      action: string;
      articleIds: string[];
    };
    expect(payload.action).toBe('read');
    expect(payload.articleIds).toEqual(['art-1']);
    expect(card1.textContent).toContain('Read');
    expect(card2.textContent).not.toContain('Read');

    const undoToast = getToasts().find((t) => Boolean(t.action));
    expect(undoToast?.message).toBe('Marked 1 article as read');
  });

  it('propagates scroll-read to unread cluster siblings without modifying already-read members and restores only changed members on Undo', async () => {
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).markReadOnScroll = true;

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: [
          {
            id: 'rep-1',
            url: 'https://blog.example.com/clustered-launch',
            title: 'Clustered Launch Story',
            summary: '<p>Clustered summary</p>',
            feed_id: 'feed-blog',
            feed_title: 'Source Blog',
            read: false,
            saved: false,
            hidden: false,
            clusterMembers: [
              {
                id: 'sib-unread',
                feedId: 'feed-hn',
                feedTitle: 'Hacker News',
                url: 'https://news.ycombinator.com/item?id=101',
                commentsUrl: 'https://news.ycombinator.com/item?id=101',
                read: false,
              },
              {
                id: 'sib-already-read',
                feedId: 'feed-lobsters',
                feedTitle: 'Lobsters',
                url: 'https://lobste.rs/s/abc',
                commentsUrl: 'https://lobste.rs/s/abc',
                read: true,
              },
            ],
          },
          ...makeArticles(2),
        ],
      },
    });
    flushSync();
    await tick();

    const clusterCard =
      domEnv.container.querySelector<HTMLElement>('#article-rep-1')!;
    const toggleBtn = clusterCard.querySelector<HTMLButtonElement>(
      '[data-cluster-toggle="rep-1"]',
    )!;
    toggleBtn.click();
    flushSync();

    const getSiblingRowText = (feedTitle: string) => {
      const panel = clusterCard.querySelector('[data-cluster-panel="rep-1"]');
      const rows = Array.from(panel?.querySelectorAll('li') ?? []);
      return (
        rows.find((row) => row.textContent?.includes(feedTitle))?.textContent ??
        ''
      );
    };

    // Initial state: unread sibling has no Read badge, already-read sibling shows Read
    expect(getSiblingRowText('Hacker News')).not.toContain('Read');
    expect(getSiblingRowText('Lobsters')).toContain('Read');

    // Scroll down past the clustered card and allow debounce to flush
    scrollMainTo(420);
    ioControl.triggerExit(clusterCard, { bottom: -60, rootTop: 0 });
    await vi.advanceTimersByTimeAsync(550);
    flushSync();
    await tick();

    // Only representative + unread sibling are sent to /api/article-state; already-read sibling is untouched
    const batchCalls = getArticleStateBatchCalls();
    expect(batchCalls).toHaveLength(1);
    const readPayload = JSON.parse(String(batchCalls[0]![1]?.body ?? '{}')) as {
      action: string;
      articleIds: string[];
    };
    expect(readPayload.action).toBe('read');
    expect(readPayload.articleIds).toEqual(['rep-1', 'sib-unread']);

    // Both representative and previously-unread sibling now show Read; already-read sibling stays Read
    expect(
      clusterCard.querySelector(
        'button[aria-label="Mark as unread Clustered Launch Story"]',
      ),
    ).not.toBeNull();
    expect(getSiblingRowText('Hacker News')).toContain('Read');
    expect(getSiblingRowText('Lobsters')).toContain('Read');

    // Trigger Undo from the batch toast
    const undoToast = getToasts().find((t) => Boolean(t.action));
    expect(undoToast?.action?.label).toBe('Undo');
    offlineMocks.applyMutationToCachedArticle.mockClear();

    await undoToast!.action!.run();
    flushSync();
    await tick();

    const undoCalls = csrfMocks.fetchWithCsrf.mock.calls.filter(
      ([url]) => url === '/api/article-state/undo',
    );
    expect(undoCalls).toHaveLength(1);
    const undoPayload = JSON.parse(String(undoCalls[0]![1]?.body ?? '{}')) as {
      operationId: string;
    };
    expect(undoPayload.operationId).toBe('op-rep-1,sib-unread');

    // Cached unread mutations only touch rep-1 and sib-unread, never sib-already-read
    const cachedUnreadIds = offlineMocks.applyMutationToCachedArticle.mock.calls
      .filter(([, , action]) => action === 'unread')
      .map(([, id]) => id);
    expect(cachedUnreadIds).toEqual(['rep-1', 'sib-unread']);

    // Representative and previously-unread sibling are restored to unread; already-read sibling remains Read
    expect(
      clusterCard.querySelector(
        'button[aria-label="Mark as read Clustered Launch Story"]',
      ),
    ).not.toBeNull();
    expect(getSiblingRowText('Hacker News')).not.toContain('Read');
    expect(getSiblingRowText('Lobsters')).toContain('Read');

    // Scrolling past the undone clustered card again in the same session does not re-mark it
    scrollMainTo(620);
    ioControl.triggerExit(clusterCard, { bottom: -120, rootTop: 0 });
    await vi.advanceTimersByTimeAsync(600);
    flushSync();
    await tick();
    expect(getArticleStateBatchCalls()).toHaveLength(1);
  });

  it('preserves scroll-marked read cards and scrollTop during offline-articles-changed shelf refreshes in unread-only views', async () => {
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).markReadOnScroll = true;

    const initialArticles = makeArticles(4);
    const cachedSnapshot = initialArticles.map((article) => ({
      ...article,
      read: article.id === 'art-1' || article.id === 'art-2',
    }));

    offlineMocks.getCachedArticles.mockImplementation(
      async (_scope, options) => {
        const preserveSet = new Set(options?.preserveReadIds ?? []);
        return cachedSnapshot.filter(
          (article) =>
            !options?.unreadOnly ||
            !article.read ||
            preserveSet.has(article.id),
        );
      },
    );

    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    try {
      mounted = mount(ArticleList, {
        target: domEnv.container,
        props: {
          articles: initialArticles,
          unreadOnly: true,
          hasMore: false,
          hasLiveSnapshot: false,
          isOfflineFallback: true,
        },
      });
      flushSync();
      await tick();

      scrollMainTo(420);
      ioControl.triggerExit(domEnv.container.querySelector('#article-art-1')!, {
        bottom: -50,
        rootTop: 0,
      });
      ioControl.triggerExit(domEnv.container.querySelector('#article-art-2')!, {
        bottom: -10,
        rootTop: 0,
      });

      await vi.advanceTimersByTimeAsync(550);
      flushSync();
      await tick();

      offlineMocks.getCachedArticles.mockClear();
      domEnv.window.dispatchEvent(
        new domEnv.window.CustomEvent('feed-me-maybe:offline-articles-changed'),
      );
      await Promise.resolve();
      await Promise.resolve();
      flushSync();
      await tick();

      expect(offlineMocks.getCachedArticles).toHaveBeenCalledWith(
        'admin',
        expect.objectContaining({
          unreadOnly: true,
          preserveReadIds: expect.arrayContaining(['art-1', 'art-2']),
        }),
      );
      expect(domEnv.container.querySelectorAll('article')).toHaveLength(4);
      expect(mainEl.scrollTop).toBe(420);
      expect(
        domEnv.container.querySelector('#article-art-1')?.textContent,
      ).toContain('Read');
      expect(
        domEnv.container.querySelector('#article-art-2')?.textContent,
      ).toContain('Read');
      expect(
        domEnv.container.querySelector('#article-art-3')?.textContent,
      ).not.toContain('Read');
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

  it('preserves scroll-marked read cards and scrollTop during OFFLINE_SYNC_RECONCILED_EVENT reconnect reconciliation in unread-only views', async () => {
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).markReadOnScroll = true;

    offlineMocks.reconcileArticlesWithOfflineState.mockImplementation(
      async (_scope, items, options) => {
        const preserveSet = new Set(options?.preserveReadIds ?? []);
        return items.filter(
          (item) =>
            !options?.unreadOnly ||
            !item.read ||
            preserveSet.has(String(item.id)),
        );
      },
    );

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: makeArticles(4),
        unreadOnly: true,
      },
    });
    flushSync();
    await tick();

    scrollMainTo(420);
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-1')!, {
      bottom: -50,
      rootTop: 0,
    });
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-2')!, {
      bottom: -10,
      rootTop: 0,
    });

    await vi.advanceTimersByTimeAsync(550);
    flushSync();
    await tick();

    offlineMocks.reconcileArticlesWithOfflineState.mockClear();
    domEnv.window.dispatchEvent(
      new domEnv.window.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
        detail: { scope: 'admin' },
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    flushSync();
    await tick();

    expect(offlineMocks.reconcileArticlesWithOfflineState).toHaveBeenCalledWith(
      'admin',
      expect.any(Array),
      expect.objectContaining({
        unreadOnly: true,
        preserveReadIds: expect.arrayContaining(['art-1', 'art-2']),
      }),
    );
    expect(domEnv.container.querySelectorAll('article')).toHaveLength(4);
    expect(mainEl.scrollTop).toBe(420);
    expect(
      domEnv.container.querySelector('#article-art-1')?.textContent,
    ).toContain('Read');
    expect(
      domEnv.container.querySelector('#article-art-2')?.textContent,
    ).toContain('Read');
    expect(
      domEnv.container.querySelector('#article-art-3')?.textContent,
    ).not.toContain('Read');
  });

  it('marks scrolled-past compact rows as read when markReadOnScroll is enabled', async () => {
    const localStorageMock = createStorageMock();
    localStorageMock.setItem(STREAM_DENSITY_STORAGE_KEY, 'compact');
    vi.stubGlobal('localStorage', localStorageMock);
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).markReadOnScroll = true;

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: makeArticles(3),
      },
    });
    flushSync();
    await tick();

    const grid = domEnv.container.querySelector('.article-feed-grid');
    expect(grid?.classList.contains('article-feed-grid-compact')).toBe(true);

    scrollMainTo(240);
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-1')!, {
      bottom: -30,
      rootTop: 0,
    });
    ioControl.triggerExit(domEnv.container.querySelector('#article-art-2')!, {
      bottom: -5,
      rootTop: 0,
    });

    await vi.advanceTimersByTimeAsync(550);
    flushSync();
    await tick();

    const batchCalls = getArticleStateBatchCalls();
    expect(batchCalls).toHaveLength(1);
    const body = JSON.parse(String(batchCalls[0]?.[1]?.body ?? '{}')) as {
      articleIds?: string[];
      action?: string;
    };
    expect(body.action).toBe('read');
    expect(body.articleIds).toEqual(['art-1', 'art-2']);
    expect(
      domEnv.container.querySelector('#article-art-1')?.textContent,
    ).toContain('Read');
    expect(
      domEnv.container.querySelector('#article-art-2')?.textContent,
    ).toContain('Read');
    expect(
      domEnv.container.querySelector('#article-art-3')?.textContent,
    ).not.toContain('Read');
  });

  it.each(['unread', 'read'] as const)(
    'does not re-read cards on scroll after a batch Mark unread or undone Mark read (%s)',
    async (action) => {
      (
        pageState.page.data.globalSettings as Record<string, unknown>
      ).markReadOnScroll = true;

      mounted = mount(ArticleList, {
        target: domEnv.container,
        props: { articles: makeArticles(3), selectMode: true },
      });
      flushSync();
      await tick();

      domEnv.container
        .querySelector<HTMLInputElement>(
          '[data-article-select-checkbox="art-1"]',
        )!
        .click();
      flushSync();
      const card = domEnv.container.querySelector('#article-art-1')!;
      // A scroll read already pending when the batch action starts.
      scrollMainTo(300);
      ioControl.triggerExit(card, { bottom: -40, rootTop: 0 });
      domEnv.container
        .querySelector<HTMLButtonElement>(`[data-batch-action="${action}"]`)!
        .click();
      await vi.advanceTimersByTimeAsync(0);
      if (action === 'read') {
        await getToasts()
          .find((t) => Boolean(t.action))
          ?.action?.run();
      }
      flushSync();
      await tick();

      scrollMainTo(450);
      ioControl.triggerExit(domEnv.container.querySelector('#article-art-1')!, {
        bottom: -40,
        rootTop: 0,
      });
      await vi.advanceTimersByTimeAsync(700);

      expect(getArticleStateBatchCalls()).toHaveLength(1);
    },
  );
});
