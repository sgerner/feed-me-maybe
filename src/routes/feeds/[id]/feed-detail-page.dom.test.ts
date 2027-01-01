import { parseHTML } from 'linkedom';
import { flushSync, mount, tick, unmount } from 'svelte';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  buildFeedFirstPageHref,
  formatClearFeedResultToast,
  formatSavedBookmarkDeleteWarning,
  getFeedSyncAnnouncement,
} from '#lib/feeds.ts';
import { hasSyntheticOfflineFallback } from '#lib/offline/state.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import {
  hasShortcutModifiers,
  isEditableTarget,
  isModalTargetOrOpen,
} from '#lib/utils/keyboard-shortcuts.ts';
import {
  completeFeedStateMutation,
  emitFeedStateMutation,
  SHELL_FEED_STATE_CONTEXT_KEY,
} from '#lib/utils/sidebar-state.ts';
import {
  createToggleLabelInvariant,
  resolveToggleButtonContract,
} from '#lib/utils/toggle-button.ts';
import FeedDetailComponent from './+page.svelte';

vi.mock('svelte/transition', () => ({
  fade: () => ({ duration: 0 }),
  fly: () => ({ duration: 0 }),
}));

vi.mock('$app/navigation', () => ({
  goto: (...args: unknown[]) => globalThis.__feedDetailTestMocks?.goto(...args),
  refreshAll: (...args: unknown[]) =>
    globalThis.__feedDetailTestMocks?.refreshAll(...args),
}));

vi.mock('$app/state', () => ({
  page: {
    get url() {
      return globalThis.__feedDetailTestMocks!.pageStore.url;
    },
    get data() {
      return globalThis.__feedDetailTestMocks!.pageStore.data;
    },
  },
}));

vi.mock('#lib/constants/article-open-modes.ts', () => ({
  ARTICLE_OPEN_MODES: [
    { value: 'reader', label: 'Reader' },
    { value: 'tab', label: 'Original Tab' },
  ],
}));

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: (...args: unknown[]) =>
    globalThis.__feedDetailTestMocks?.fetchWithCsrf(...args),
}));

vi.mock('#lib/feeds.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/feeds.ts')>();
  return {
    ...actual,
    syncFeed: (...args: unknown[]) =>
      globalThis.__feedDetailTestMocks?.syncFeed(...args),
    cancelFeedSync: (...args: unknown[]) =>
      globalThis.__feedDetailTestMocks?.cancelFeedSync(...args),
    retryFailedCrawls: (...args: unknown[]) =>
      (
        globalThis.__feedDetailTestMocks as FeedDetailMocks & {
          retryFailedCrawls?: (...a: unknown[]) => unknown;
        }
      )?.retryFailedCrawls?.(...args) ??
      Promise.resolve({ ok: true, retried: 0 }),
  };
});

vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    getCachedArticles: (...args: unknown[]) =>
      globalThis.__feedDetailTestMocks?.getCachedArticles(...args),
    hasSyntheticOfflineFallback: (
      ...args: Parameters<typeof actual.hasSyntheticOfflineFallback>
    ) =>
      globalThis.__feedDetailTestMocks?.hasSyntheticOfflineFallback(...args) ??
      actual.hasSyntheticOfflineFallback(...args),
    refreshCachedSnapshot: (...args: unknown[]) =>
      globalThis.__feedDetailTestMocks?.refreshCachedSnapshot(...args),
    replayOfflineMutations: (...args: unknown[]) =>
      globalThis.__feedDetailTestMocks?.replayOfflineMutations(...args),
    syncOfflineFeedAction: (...args: unknown[]) =>
      globalThis.__feedDetailTestMocks?.syncOfflineFeedAction(...args),
  };
});

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: (...args: unknown[]) =>
    globalThis.__feedDetailTestMocks?.addToast(...args),
}));

vi.mock('#lib/utils/sidebar-state.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/utils/sidebar-state.ts')>();
  return {
    ...actual,
    completeFeedStateMutation: (
      ...args: Parameters<typeof actual.completeFeedStateMutation>
    ) =>
      globalThis.__feedDetailTestMocks?.completeFeedStateMutation(...args) ??
      actual.completeFeedStateMutation(...args),
    emitFeedStateMutation: (
      ...args: Parameters<typeof actual.emitFeedStateMutation>
    ) =>
      globalThis.__feedDetailTestMocks?.emitFeedStateMutation(...args) ??
      actual.emitFeedStateMutation(...args),
  };
});

vi.mock('#lib/components/ArticleList.svelte', async () => ({
  default: (await import('#lib/test-utils/ArticleListStub.svelte')).default,
}));

const FeedDetailHostComponent = Symbol('FeedDetailHost');

const svelteClient = {
  mount(
    component: unknown,
    options: {
      target: Element;
      props?: Record<string, unknown>;
      context?: Map<unknown, unknown>;
    },
  ): Record<string, unknown> {
    if (component === FeedDetailHostComponent) {
      const dataBox = createReactiveBox(options.props?.initialData);
      const instance = mount(FeedDetailComponent, {
        target: options.target,
        props: {
          get data() {
            return dataBox.current;
          },
        } as any,
        context: options.context,
      });
      return Object.assign(instance, {
        setData(nextData: unknown) {
          dataBox.current = nextData;
        },
      });
    }
    return mount(component as any, {
      target: options.target,
      props: options.props as any,
      context: options.context,
    });
  },
  unmount,
  flushSync,
  tick,
};

type FeedDetailMocks = {
  goto: Mock<(...args: any[]) => any>;
  refreshAll: Mock<(...args: any[]) => any>;
  fetchWithCsrf: Mock<(...args: any[]) => any>;
  syncFeed: Mock<(...args: any[]) => any>;
  cancelFeedSync: Mock<(...args: any[]) => any>;
  getCachedArticles: Mock<(...args: any[]) => any>;
  hasSyntheticOfflineFallback: typeof hasSyntheticOfflineFallback;
  refreshCachedSnapshot: Mock<(...args: any[]) => any>;
  replayOfflineMutations: Mock<(...args: any[]) => any>;
  syncOfflineFeedAction: Mock<(...args: any[]) => any>;
  addToast: Mock<(...args: any[]) => any>;
  pageStore: {
    url: URL;
    data: Record<string, unknown>;
  };
  buildFeedFirstPageHref: typeof buildFeedFirstPageHref;
  formatClearFeedResultToast: typeof formatClearFeedResultToast;
  formatSavedBookmarkDeleteWarning: typeof formatSavedBookmarkDeleteWarning;
  getFeedSyncAnnouncement: typeof getFeedSyncAnnouncement;
  hasShortcutModifiers: typeof hasShortcutModifiers;
  isEditableTarget: typeof isEditableTarget;
  isModalTargetOrOpen: typeof isModalTargetOrOpen;
  completeFeedStateMutation: typeof completeFeedStateMutation;
  emitFeedStateMutation: typeof emitFeedStateMutation;
  createToggleLabelInvariant: typeof createToggleLabelInvariant;
  resolveToggleButtonContract: typeof resolveToggleButtonContract;
};

declare global {
  var __feedDetailTestMocks: FeedDetailMocks | undefined;
}

let resetActiveElement: () => void = () => {};

function createDomEnvironment() {
  const dom = parseHTML(
    '<!doctype html><html><head></head><body><main><div id="app"></div></main></body></html>',
  );
  let activeEl: Element | null = dom.document.body;

  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };

  resetActiveElement = () => {
    setActiveElement(dom.document.body);
  };

  const nodeProto = dom.Node.prototype;
  for (const prop of ['firstChild', 'nextSibling'] as const) {
    const getterCache = new Map<object, (() => Node | null) | null>();
    const resolveSubclassGetter = (
      proto: object | null,
    ): (() => Node | null) | null => {
      let current = proto;
      while (current && current !== nodeProto) {
        const desc = Object.getOwnPropertyDescriptor(current, prop);
        if (desc?.get) return desc.get;
        current = Object.getPrototypeOf(current);
      }
      return null;
    };

    Object.defineProperty(nodeProto, prop, {
      get(this: Node) {
        const proto = Object.getPrototypeOf(this) as object | null;
        if (!proto) return null;
        let getter = getterCache.get(proto);
        if (getter === undefined) {
          getter = resolveSubclassGetter(proto);
          getterCache.set(proto, getter);
        }
        return getter ? getter.call(this) : null;
      },
      configurable: true,
    });
  }

  Object.defineProperty(dom.document, 'activeElement', {
    get() {
      return activeEl;
    },
    configurable: true,
  });

  dom.HTMLElement.prototype.focus = function (this: HTMLElement) {
    const isDisabled =
      (this as unknown as { disabled?: boolean }).disabled === true ||
      this.hasAttribute('disabled');
    if (isDisabled || !this.isConnected) return;
    setActiveElement(this);
  };

  dom.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (activeEl === this) {
      setActiveElement(dom.document.body);
    }
  };

  const eventTargetProto = Object.getPrototypeOf(dom.Node.prototype) as {
    addEventListener: typeof EventTarget.prototype.addEventListener;
    removeEventListener: typeof EventTarget.prototype.removeEventListener;
  };
  const origAdd = eventTargetProto.addEventListener;
  const origRemove = eventTargetProto.removeEventListener;
  const boundListeners = new WeakMap<
    object,
    Map<string, WeakMap<EventListener, EventListener>>
  >();

  eventTargetProto.addEventListener = function (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origAdd.call(this, type, listener, options);
    }
    let byType = boundListeners.get(this);
    if (!byType) {
      byType = new Map();
      boundListeners.set(this, byType);
    }
    let byFn = byType.get(type);
    if (!byFn) {
      byFn = new WeakMap();
      byType.set(type, byFn);
    }
    let bound = byFn.get(listener);
    if (!bound) {
      bound = listener.bind(this);
      byFn.set(listener, bound);
    }
    return origAdd.call(this, type, bound, options);
  };

  eventTargetProto.removeEventListener = function (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origRemove.call(this, type, listener, options);
    }
    const bound =
      boundListeners.get(this)?.get(type)?.get(listener) ?? listener;
    return origRemove.call(this, type, bound, options);
  };

  if (
    typeof (dom.Element.prototype as unknown as { animate?: unknown })
      .animate !== 'function'
  ) {
    (dom.Element.prototype as unknown as { animate: unknown }).animate = () => {
      const anim = {
        onfinish: null as null | (() => void),
        cancel() {},
        finish() {
          anim.onfinish?.();
        },
      };
      queueMicrotask(() => anim.onfinish?.());
      return anim;
    };
  }

  return dom;
}

function stubDomGlobals(dom: ReturnType<typeof parseHTML>) {
  class StubMediaElement {}
  const globalsToStub: Record<string, unknown> = {
    window: dom.window,
    document: dom.document,
    navigator: dom.window.navigator ?? { userAgent: 'node' },
    HTMLElement: dom.HTMLElement,
    HTMLButtonElement: dom.HTMLButtonElement ?? dom.HTMLElement,
    HTMLHeadingElement: dom.HTMLHeadingElement ?? dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement ?? dom.HTMLElement,
    HTMLMediaElement:
      (dom as unknown as { HTMLMediaElement?: unknown }).HTMLMediaElement ??
      StubMediaElement,
    Element: dom.Element,
    Node: dom.Node,
    Text: dom.Text,
    Comment: dom.Comment,
    DocumentFragment: dom.DocumentFragment,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    KeyboardEvent: dom.KeyboardEvent ?? dom.Event,
    MouseEvent: dom.MouseEvent ?? dom.Event,
    MutationObserver: dom.MutationObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  };

  for (const [key, value] of Object.entries(globalsToStub)) {
    vi.stubGlobal(key, value);
  }
}

function findButtonByText(root: ParentNode, label: string): HTMLButtonElement {
  const buttons = Array.from(root.querySelectorAll('button'));
  const match = buttons.find(
    (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === label,
  );
  if (!match) {
    throw new Error(`Button with text "${label}" not found`);
  }
  return match as HTMLButtonElement;
}

function dispatchEscape(
  target: EventTarget = document.activeElement ?? document.body,
) {
  const event = new Event('keydown', {
    bubbles: true,
    cancelable: true,
  }) as KeyboardEvent;
  Object.assign(event, {
    key: 'Escape',
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    isComposing: false,
    repeat: false,
  });
  target.dispatchEvent(event);
  return event;
}

describe('/feeds/[id] unified sync, confirm dialogs, and settings controls', () => {
  let dom: ReturnType<typeof parseHTML>;
  let mountedInstance: Record<string, unknown> | null = null;
  let mocks: FeedDetailMocks;

  beforeAll(() => {
    dom = createDomEnvironment();
    stubDomGlobals(dom);
  });

  afterAll(() => {
    globalThis.__feedDetailTestMocks = undefined;
    vi.unstubAllGlobals();
  });

  beforeEach(async () => {
    stubDomGlobals(dom);
    dom.document.head.innerHTML = '';
    dom.document.body.innerHTML = '<main><div id="app"></div></main>';
    resetActiveElement();
    const actualSidebarState = await vi.importActual<
      typeof import('#lib/utils/sidebar-state.ts')
    >('#lib/utils/sidebar-state.ts');
    mocks = {
      goto: vi.fn().mockResolvedValue(undefined),
      refreshAll: vi.fn().mockResolvedValue(undefined),
      fetchWithCsrf: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({}),
      }),
      syncFeed: vi.fn().mockResolvedValue('completed'),
      cancelFeedSync: vi.fn(),
      getCachedArticles: vi.fn().mockResolvedValue([]),
      hasSyntheticOfflineFallback,
      refreshCachedSnapshot: vi.fn().mockResolvedValue(true),
      replayOfflineMutations: vi.fn().mockResolvedValue({
        state: 'idle',
        synced: 0,
        failed: 0,
        conflicts: 0,
        remaining: 0,
      }),
      syncOfflineFeedAction: vi.fn().mockResolvedValue(undefined),
      addToast: vi.fn(),
      pageStore: {
        url: new URL('http://localhost/feeds/feed-1'),
        data: {
          feedCategories: ['Engineering', 'Security'],
          userId: 'reader',
        },
      },
      buildFeedFirstPageHref,
      formatClearFeedResultToast,
      formatSavedBookmarkDeleteWarning,
      getFeedSyncAnnouncement,
      hasShortcutModifiers,
      isEditableTarget,
      isModalTargetOrOpen,
      completeFeedStateMutation: actualSidebarState.completeFeedStateMutation,
      emitFeedStateMutation: actualSidebarState.emitFeedStateMutation,
      createToggleLabelInvariant,
      resolveToggleButtonContract,
    };
    globalThis.__feedDetailTestMocks = mocks;
    Object.defineProperty(dom.window, 'location', {
      configurable: true,
      get: () =>
        globalThis.__feedDetailTestMocks?.pageStore.url ??
        new URL('http://localhost/feeds/feed-1'),
    });
  });

  afterEach(async () => {
    if (mountedInstance) {
      await svelteClient.unmount(mountedInstance);
      mountedInstance = null;
    }
    vi.unstubAllGlobals();
  });

  function mountFeedDetail(overrides: Record<string, unknown> = {}) {
    const target = document.getElementById('app') as HTMLElement;
    const defaultFeed = {
      id: 'feed-1',
      url: 'https://alpha.example.com/rss.xml',
      title: 'Alpha Feed',
      category: 'Engineering',
      enabled: 1,
      error_count: 0,
      saved_count: 2,
    };
    mountedInstance = svelteClient.mount(FeedDetailComponent, {
      target,
      props: {
        data: {
          articles: [],
          feedId: 'feed-1',
          page: 1,
          totalPages: 1,
          unreadOnly: false,
          sort: 'ranked',
          showHiddenContent: false,
          proxyAvailable: true,
          feedCategories: ['Engineering', 'Security'],
          userId: 'reader',
          ...overrides,
          feed: {
            ...defaultFeed,
            ...((overrides.feed as Record<string, unknown> | undefined) ?? {}),
          },
        },
      },
    });
    svelteClient.flushSync();
    return target;
  }

  async function flushUi() {
    svelteClient.flushSync();
    for (let i = 0; i < 6; i++) {
      await svelteClient.tick();
      await Promise.resolve();
    }
    svelteClient.flushSync();
  }

  it('disables Refresh feed and PullToRefresh when paused, preserves multi-page articles on failed/skipped/canceled syncs, and refreshes or resets page > 1 only on completed sync', async () => {
    // 1. Paused feed disables manual sync button and blocks pull-to-refresh gesture
    const target = mountFeedDetail({
      feed: { enabled: 0 },
    });

    const refreshBtn = findButtonByText(target, 'Refresh feed');
    expect(refreshBtn.hasAttribute('disabled')).toBe(false);
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
    expect(refreshBtn.getAttribute('title')).toBe(
      'Feed is paused. Enable it in Settings to refresh.',
    );
    refreshBtn.click();
    await flushUi();
    expect(mocks.syncFeed).not.toHaveBeenCalled();

    const presentation = target.querySelector(
      '[role="presentation"]',
    ) as HTMLElement;
    const touchStart = new Event('touchstart', { bubbles: true }) as TouchEvent;
    Object.assign(touchStart, { changedTouches: [{ screenY: 10 }] });
    presentation.dispatchEvent(touchStart);

    const touchMove = new Event('touchmove', {
      bubbles: true,
      cancelable: true,
    }) as TouchEvent;
    Object.assign(touchMove, { changedTouches: [{ screenY: 220 }] });
    presentation.dispatchEvent(touchMove);
    presentation.dispatchEvent(new Event('touchend', { bubbles: true }));
    await flushUi();

    expect(mocks.syncFeed).not.toHaveBeenCalled();

    // 2. Enabled feed with multiple infinite-scroll pages loaded: failed, skipped, and canceled syncs keep loaded articles without calling refreshAll() or goto()
    await svelteClient.unmount(mountedInstance!);
    mountedInstance = null;
    target.innerHTML = '';

    mocks.pageStore.url = new URL(
      'http://localhost/feeds/feed-1?page=3&unread=1&sort=newest&showHidden=1',
    );
    mountFeedDetail({
      articles: [
        {
          id: 'art-1',
          title: 'Page 1 Item',
          url: 'https://alpha.example.com/1',
        },
      ],
      page: 3,
      totalPages: 4,
      unreadOnly: true,
      sort: 'newest',
      showHiddenContent: true,
      feed: { enabled: 1 },
    });

    const appendPageBtn = target.querySelector(
      '[data-testid="append-page-stub"]',
    ) as HTMLButtonElement;
    appendPageBtn.click();
    await flushUi();
    const listStub = target.querySelector(
      '[data-testid="article-list-stub"]',
    ) as HTMLElement;
    expect(listStub.textContent).toBe('2');

    const enabledRefreshBtn = findButtonByText(target, 'Refresh feed');
    expect(enabledRefreshBtn.getAttribute('aria-disabled')).toBe('false');
    const liveStatus = target.querySelector('[role="status"]');

    for (const [outcome, expectedAnnouncement] of [
      ['failed', 'Feed sync failed.'],
      ['skipped', 'Feed sync skipped because this feed is paused.'],
      ['canceled', 'Feed sync canceled.'],
    ] as const) {
      mocks.syncFeed.mockResolvedValueOnce(outcome);
      enabledRefreshBtn.click();
      await flushUi();

      expect(mocks.syncFeed).toHaveBeenLastCalledWith('feed-1');
      expect(mocks.refreshAll).not.toHaveBeenCalled();
      expect(mocks.goto).not.toHaveBeenCalled();
      expect(listStub.textContent).toBe('2');
      expect(liveStatus?.textContent?.trim()).toBe(expectedAnnouncement);
    }

    // 3. Completed sync on page > 1 navigates to page 1 while keeping ?unread=1, ?sort=newest, and ?showHidden=1
    mocks.syncFeed.mockResolvedValueOnce('completed');
    enabledRefreshBtn.click();
    await flushUi();

    expect(mocks.goto).toHaveBeenCalledWith(
      '/feeds/feed-1?unread=1&sort=newest&showHidden=1',
      { replace: false },
    );
    expect(mocks.refreshAll).not.toHaveBeenCalled();
    expect(liveStatus?.textContent?.trim()).toBe('Feed sync finished.');

    // 4. Completed sync on page 1 calls refreshAll()
    await svelteClient.unmount(mountedInstance!);
    mountedInstance = null;
    target.innerHTML = '';
    mocks.goto.mockClear();
    mocks.refreshAll.mockClear();
    mocks.pageStore.url = new URL('http://localhost/feeds/feed-1');
    mountFeedDetail({
      page: 1,
      totalPages: 2,
      feed: { enabled: 1 },
    });

    mocks.syncFeed.mockResolvedValueOnce('completed');
    findButtonByText(target, 'Refresh feed').click();
    await flushUi();

    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(mocks.goto).not.toHaveBeenCalled();
  });

  it('opens accessible alertdialogs for Delete Feed and Clear Items, warns on saved bookmarks, formats clear counts, and isolates refreshAll errors', async () => {
    const target = mountFeedDetail({
      feed: { saved_count: 2, enabled: 1 },
    });

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    // Delete Feed opens FeedConfirmDialog focusing Cancel, showing saved_count warning, and dismissing on Escape
    const deleteBtn = findButtonByText(target, 'Delete Feed');
    deleteBtn.click();
    await flushUi();

    const deleteDialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    expect(deleteDialog).not.toBeNull();
    expect(deleteDialog.getAttribute('aria-labelledby')).toBe(
      'confirm-feed-delete-heading',
    );
    expect(deleteDialog.getAttribute('aria-describedby')).toBe(
      'confirm-feed-delete-description confirm-feed-delete-warning',
    );
    expect(
      document.getElementById('confirm-feed-delete-warning')?.textContent,
    ).toContain(
      'Warning: This will permanently delete 2 saved bookmarks stored in this feed.',
    );

    const cancelDeleteBtn = findButtonByText(deleteDialog, 'Cancel');
    expect(document.activeElement).toBe(cancelDeleteBtn);

    const esc = dispatchEscape();
    await flushUi();
    expect(esc.defaultPrevented).toBe(true);
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(deleteBtn);

    // Clear Items opens FeedConfirmDialog and formats { cleared: 0, preservedSaved: 2 } with an info toast
    const clearBtn = findButtonByText(target, 'Clear Items');
    clearBtn.click();
    await flushUi();

    const clearDialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    expect(clearDialog).not.toBeNull();
    expect(document.activeElement).toBe(
      findButtonByText(clearDialog, 'Cancel'),
    );

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ cleared: 0, preservedSaved: 2 }),
    });
    mocks.refreshAll.mockRejectedValueOnce(new Error('refresh glitch'));

    findButtonByText(clearDialog, 'Confirm clear').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1/clear',
      {
        method: 'POST',
      },
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'reader',
      ['feed-1'],
      { type: 'clear' },
    );
    expect(mocks.addToast).toHaveBeenCalledWith(
      'No unsaved stories to clear · 2 saved bookmarks preserved',
      'info',
    );
    expect(mocks.addToast).not.toHaveBeenCalledWith(
      'Failed to clear feed items',
      'error',
    );
    expect(document.activeElement).toBe(clearBtn);

    // Preserves user focus navigation if user moves focus to Title input during in-flight Clear Items
    clearBtn.click();
    await flushUi();
    const secondClearDialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    let resolveClear!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClear = resolve;
        }),
    );
    findButtonByText(secondClearDialog, 'Confirm clear').click();
    await flushUi();

    const titleInput = target.querySelector(
      'input[type="text"]',
    ) as HTMLInputElement;
    titleInput.focus();
    expect(document.activeElement).toBe(titleInput);

    resolveClear({
      ok: true,
      json: async () => ({ cleared: 3, preservedSaved: 2 }),
    });
    await flushUi();
    expect(document.activeElement).toBe(titleInput);
  });

  it('mounts role="alert" only when saveError is non-empty, populates Category datalist, and triggers resumed offline sync when re-enabling a paused feed', async () => {
    const target = mountFeedDetail({
      feed: { enabled: 0, category: 'Engineering' },
      feedCategories: ['Engineering', 'Security', 'Design'],
    });

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    // No empty role="alert" before an error occurs
    expect(target.querySelector('[role="alert"]')).toBeNull();

    // Category input connects to datalist populated with feedCategories
    const categoryInput = target.querySelector(
      'input[list="feed-detail-categories"]',
    ) as HTMLInputElement;
    expect(categoryInput).not.toBeNull();
    const datalistOptions = Array.from(
      target.querySelectorAll('#feed-detail-categories option'),
    ).map((opt) => opt.getAttribute('value'));
    expect(datalistOptions).toEqual(['Design', 'Engineering', 'Security']);

    // Validation failure mounts role="alert" with error text
    const pollInput = target.querySelector(
      'input[type="number"]',
    ) as HTMLInputElement;
    pollInput.value = '0';
    pollInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    const alertEl = target.querySelector('[role="alert"]');
    expect(alertEl).not.toBeNull();
    expect(alertEl?.textContent?.trim()).toBe(
      'Poll interval must be a whole number from 1 to 1440 minutes.',
    );

    // Fix interval, enable paused feed, and save -> clears role="alert", reconciles offline with resumed: true, and isolates refreshAll error
    pollInput.value = '30';
    pollInput.dispatchEvent(new Event('input', { bubbles: true }));
    const checkboxes = Array.from(
      target.querySelectorAll('input[type="checkbox"]'),
    ) as HTMLInputElement[];
    const enabledCheckbox = checkboxes[0];
    enabledCheckbox.checked = true;
    enabledCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feed: {
          id: 'feed-1',
          title: 'Alpha Feed',
          url: 'https://alpha.example.com/rss.xml',
          category: 'Engineering',
          enabled: 1,
          poll_interval_mins: 30,
          error_count: 0,
        },
      }),
    });
    mocks.refreshAll.mockRejectedValueOnce(new Error('transient refresh'));

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(target.querySelector('[role="alert"]')).toBeNull();
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'reader',
      ['feed-1'],
      expect.objectContaining({
        type: 'update',
        enabled: true,
        category: 'Engineering',
      }),
      { resumed: true },
    );
  });

  it('prevents a canceled manual sync that settles after a newer sync starts from clearing syncing or overwriting status', async () => {
    let resolveRun1!: (outcome: string | boolean) => void;
    let resolveRun2!: (outcome: string | boolean) => void;

    mocks.syncFeed
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRun1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRun2 = resolve;
          }),
      );

    const target = mountFeedDetail({
      feed: { enabled: 1, category: 'Tech' },
    });

    const refreshBtn = findButtonByText(target, 'Refresh feed');
    const statusRegion = target.querySelector('[role="status"]') as HTMLElement;

    // 1. Start manual sync 1
    refreshBtn.click();
    await flushUi();
    expect(mocks.syncFeed).toHaveBeenCalledTimes(1);
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(statusRegion.textContent?.trim()).toBe('Syncing feed.');

    // 2. Open Settings and pause the feed -> cancels feed sync and clears syncing
    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    const enabledCheckbox = (
      Array.from(
        target.querySelectorAll('input[type="checkbox"]'),
      ) as HTMLInputElement[]
    )[0];
    enabledCheckbox.checked = false;
    enabledCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feed: {
          id: 'feed-1',
          title: 'Alpha Feed',
          url: 'https://alpha.example.com/rss.xml',
          category: 'Tech',
          enabled: 0,
          error_count: 0,
        },
      }),
    });
    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(mocks.cancelFeedSync).toHaveBeenCalledWith('feed-1');
    expect(statusRegion.textContent?.trim()).toBe(
      'Feed is paused. Enable it to sync.',
    );

    // 3. Re-enable the feed and start manual sync 2 BEFORE run 1 settles
    enabledCheckbox.checked = true;
    enabledCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feed: {
          id: 'feed-1',
          title: 'Alpha Feed',
          url: 'https://alpha.example.com/rss.xml',
          category: 'Tech',
          enabled: 1,
          error_count: 0,
        },
      }),
    });
    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    mocks.refreshAll.mockClear();
    refreshBtn.click();
    await flushUi();
    expect(mocks.syncFeed).toHaveBeenCalledTimes(2);
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(statusRegion.textContent?.trim()).toBe('Syncing feed.');

    // 4. Settle canceled run 1 (even with 'failed') -> must NOT clear syncing or overwrite run 2's status
    resolveRun1('failed');
    await flushUi();
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(statusRegion.textContent?.trim()).toBe('Syncing feed.');
    expect(mocks.refreshAll).not.toHaveBeenCalled();

    // 5. Settle run 2 -> updates status to finished and releases syncing
    resolveRun2('completed');
    await flushUi();
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('false');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('false');
    expect(statusRegion.textContent?.trim()).toBe('Feed sync finished.');
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
  });

  it('hydrates cached feed articles and shell metadata when offline and emits normalized feed-state mutations on settings save', async () => {
    const emitSpy = vi.fn().mockReturnValue(42);
    const completeSpy = vi.fn();
    mocks.emitFeedStateMutation = emitSpy;
    mocks.completeFeedStateMutation = completeSpy;

    // 1. Offline navigation to /feeds/[id] hydrates cached articles and shell title/category
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: false });
    mocks.getCachedArticles.mockResolvedValueOnce([
      {
        id: 'offline-art-1',
        url: 'https://alpha.example.com/1',
        title: 'Cached Alpha Story',
        feed_title: 'Alpha Offline Title',
        feed_category: 'Systems',
      },
    ]);

    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedDetailComponent, {
      target,
      props: {
        data: {
          articles: [],
          feed: { id: 'feed-1', error_count: 0, enabled: true, saved_count: 0 },
          feedId: 'feed-1',
          page: 1,
          totalPages: 1,
          unreadOnly: true,
          sort: 'newest',
          showHiddenContent: false,
          proxyAvailable: false,
        },
      },
      context: new Map([
        [
          SHELL_FEED_STATE_CONTEXT_KEY,
          {
            getFeeds: () => [
              {
                id: 'feed-1',
                title: 'Shell Feed Title',
                category: 'Systems',
                unread_count: 1,
              },
            ],
            getFeedCategories: () => ['\u00a0Systems\u3000', 'Security'],
            getSavedSearches: () => [],
            getUserId: () => 'offline-user',
            getTotalFeeds: () => 1,
            getPausedFeeds: () => 0,
          },
        ],
      ]),
    });
    svelteClient.flushSync();
    await flushUi();

    expect(mocks.getCachedArticles).toHaveBeenCalledWith('offline-user', {
      visibleOnly: true,
      feedId: 'feed-1',
      unreadOnly: true,
      sort: 'newest',
      limit: 150,
    });
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Shell Feed Title',
    );
    expect(
      target.querySelector('[data-testid="article-list-stub"]')?.textContent,
    ).toBe('1');

    // 2. Reconnect and save settings with non-ASCII category whitespace -> normalizes category and emits feed-state mutation
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: true });
    findButtonByText(target, 'Settings').click();
    await flushUi();

    const urlInput = target.querySelector(
      'input[inputmode="url"]',
    ) as HTMLInputElement;
    urlInput.value = 'https://alpha.example.com/rss.xml';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feed: {
          id: 'feed-1',
          title: 'Shell Feed Title',
          url: 'https://alpha.example.com/rss.xml',
          category: '\u00a0Platform\u3000',
          enabled: 1,
          error_count: 0,
        },
      }),
    });
    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(emitSpy).toHaveBeenCalledWith({
      type: 'update_feed',
      feedId: 'feed-1',
      title: 'Shell Feed Title',
      category: 'Platform',
      enabled: true,
    });
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'offline-user',
      ['feed-1'],
      {
        type: 'update',
        enabled: true,
        hideGlobally: false,
        title: 'Shell Feed Title',
        category: 'Platform',
        openMode: null,
        defaultSort: null,
      },
      { resumed: false },
    );
    expect(completeSpy).toHaveBeenCalledWith(42, { refreshSucceeded: true });
  });
  it('handles redirect loops and interrupted migrations through the normal Feed Settings edit path while keeping suspension distinct from disabled feeds', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://private.example.com/rss.xml',
        title: 'Private Feed',
        category: 'Security',
        enabled: 1,
        poll_suspended_reason: 'auth_redirect',
        error_count: 1,
        last_error:
          'Cross-origin permanent redirect to https://moved.example.com/rss.xml paused to protect stored credentials.',
      },
    });

    // Suspended feed stays enabled (Refresh feed active), displays Reauth needed badge rather than Disabled, and mounts inline redirect banner
    expect(target.textContent).toContain('Reauth needed');
    expect(target.textContent).not.toContain('Disabled');
    const bannerSection = target.querySelector(
      'section[aria-labelledby="feed-redirect-banner-heading"]',
    );
    expect(bannerSection).not.toBeNull();
    expect(bannerSection?.textContent).toContain(
      'Cross-origin redirect requires confirmation',
    );
    expect(bannerSection?.textContent).toContain('private.example.com');
    expect(bannerSection?.textContent).toContain('moved.example.com');
    expect(findButtonByText(target, 'Authorize redirect')).toBeDefined();
    expect(findButtonByText(target, 'Update credentials')).toBeDefined();
    expect(findButtonByText(target, 'Pause feed')).toBeDefined();
    const refreshBtn = findButtonByText(target, 'Refresh feed');
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('false');

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    const urlInput = target.querySelector(
      'input[inputmode="url"]',
    ) as HTMLInputElement;
    expect(urlInput.value).toBe('https://private.example.com/rss.xml');

    // 1. Entering a 301/308 redirect-loop URL sends only { url } and surfaces Redirect loop detected
    urlInput.value = 'https://loop-a.example.com/rss.xml';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 422,
      json: async () => ({ error: 'Redirect loop detected' }),
    });

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ url: 'https://loop-a.example.com/rss.xml' }),
      }),
    );

    const alertEl = target.querySelector('[role="alert"]');
    expect(alertEl?.textContent?.trim()).toBe('Redirect loop detected');
    expect(urlInput.getAttribute('aria-invalid')).toBe('true');
    expect(urlInput.getAttribute('aria-describedby')).toBe(
      'feed-settings-error',
    );
    expect(mocks.syncOfflineFeedAction).not.toHaveBeenCalled();

    // 2. Saving a routine metadata edit with unchanged URL sends only the modified field without url or enabled
    urlInput.value = 'https://private.example.com/rss.xml';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    const categoryInput = target.querySelector(
      'input[list="feed-detail-categories"]',
    ) as HTMLInputElement;
    categoryInput.value = 'SecOps';
    categoryInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(urlInput.getAttribute('aria-invalid')).toBeNull();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://private.example.com/rss.xml',
          title: 'Private Feed',
          category: 'SecOps',
          enabled: 1,
          poll_suspended_reason: 'auth_redirect',
          error_count: 1,
          last_error:
            'Cross-origin permanent redirect to https://moved.example.com/rss.xml paused to protect stored credentials.',
        },
      }),
    });

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ category: 'SecOps' }),
      }),
    );

    // 3. Clicking Authorize redirect in the inline banner sends { confirm_redirect: true }, updates to canonical URL, swaps badge to Migrated from, and sets resumed: false
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://moved.example.com/rss.xml',
          redirected_from_url: 'https://private.example.com/rss.xml',
          title: 'Moved Feed',
          category: 'SecOps',
          enabled: 1,
          poll_suspended_reason: null,
          error_count: 0,
          last_error: null,
        },
      }),
    });

    findButtonByText(target, 'Authorize redirect').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ confirm_redirect: true }),
      }),
    );
    expect(urlInput.value).toBe('https://moved.example.com/rss.xml');
    expect(target.textContent).not.toContain('Reauth needed');
    expect(
      target.querySelector(
        'section[aria-labelledby="feed-redirect-banner-heading"]',
      ),
    ).toBeNull();
    expect(target.textContent).toContain(
      'Migrated from https://private.example.com/rss.xml',
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'reader',
      ['feed-1'],
      expect.objectContaining({
        type: 'update',
        enabled: true,
        title: 'Moved Feed',
        category: 'SecOps',
      }),
      { resumed: false },
    );
  });

  it('supports Update credentials one-step redirect confirmation and Pause feed from the inline recovery banner without modals', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        title: 'Subscriber Dispatch',
        url: 'https://old.publisher.example/feed.xml',
        category: 'News',
        enabled: 1,
        has_auth_password: true,
        error_count: 1,
        poll_suspended_reason: 'auth_redirect',
        last_error:
          'Cross-origin permanent redirect to https://cdn.publisher-new.example/feed.xml paused to protect stored credentials.',
      },
    });

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(target.querySelector('[role="dialog"]')).toBeNull();

    // 1. Update credentials opens settings, focuses password input, and includes confirm_redirect: true on save
    findButtonByText(target, 'Update credentials').click();
    await flushUi();

    const passwordInput = target.querySelector(
      '#feed-settings-auth-password',
    ) as HTMLInputElement;
    expect(passwordInput).not.toBeNull();
    expect(document.activeElement).toBe(passwordInput);

    passwordInput.value = 'rotated-secret-2026';
    passwordInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://cdn.publisher-new.example/feed.xml',
          redirected_from_url: 'https://old.publisher.example/feed.xml',
          title: 'Subscriber Dispatch',
          category: 'News',
          enabled: 1,
          has_auth_password: true,
          poll_suspended_reason: 'duplicate_redirect',
          error_count: 1,
          last_error:
            'Permanent redirect target https://merged.publisher.example/feed.xml is already subscribed.',
        },
      }),
    });

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          auth_password: 'rotated-secret-2026',
          confirm_redirect: true,
        }),
      }),
    );

    // 2. duplicate_redirect banner renders all recovery actions and lets the reader Pause feed inline
    const dupBanner = target.querySelector(
      'section[aria-labelledby="feed-redirect-banner-heading"]',
    );
    expect(dupBanner?.textContent).toContain(
      'Redirect target matches an existing subscription',
    );
    expect(
      Array.from(dupBanner?.querySelectorAll('button') ?? []).map((btn) =>
        btn.textContent?.trim(),
      ),
    ).toEqual(['Authorize redirect', 'Update credentials', 'Pause feed']);

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://cdn.publisher-new.example/feed.xml',
          title: 'Subscriber Dispatch',
          category: 'News',
          enabled: 0,
          poll_suspended_reason: 'duplicate_redirect',
          error_count: 1,
        },
      }),
    });

    findButtonByText(target, 'Pause feed').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ enabled: false }),
      }),
    );
    expect(
      target.querySelector(
        'section[aria-labelledby="feed-redirect-banner-heading"]',
      ),
    ).toBeNull();
  });

  it('replaces Saved badges with Password unreadable and Cookie unreadable badges on /feeds/[id] while keeping Clear controls and non-URL saves functional', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://private.example.com/rss.xml',
        title: 'Private Dispatch',
        category: 'Security',
        enabled: 1,
        poll_suspended_reason: 'credentials_unreadable',
        error_count: 0,
        auth_username: 'member',
        has_auth_password: false,
        auth_password_unreadable: true,
        has_cookie_header: false,
        cookie_header_unreadable: true,
      },
    });

    // Header badges show unreadable warnings and never Saved
    expect(target.textContent).toContain('Credentials unreadable');
    expect(target.textContent).toContain('Password unreadable');
    expect(target.textContent).toContain('Cookie unreadable');
    expect(target.textContent).not.toContain('Saved ••••••••');

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    expect(target.textContent).not.toContain('Saved ••••••••');
    const pwInput = target.querySelector(
      '#feed-settings-auth-password',
    ) as HTMLInputElement;
    expect(pwInput.getAttribute('placeholder')).toBe(
      'Enter a new password to replace unreadable password',
    );
    const clearPasswordBtn = findButtonByText(target, 'Clear password');
    const clearCookieBtn = findButtonByText(target, 'Clear cookie');
    expect(clearPasswordBtn).not.toBeNull();
    expect(clearCookieBtn).not.toBeNull();

    // 1. Non-URL metadata save omits auth_password and cookie_header so ciphertext stays untouched
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://private.example.com/rss.xml',
          title: 'Private Dispatch',
          category: 'Engineering',
          enabled: 1,
          poll_suspended_reason: 'credentials_unreadable',
          error_count: 0,
          auth_username: 'member',
          has_auth_password: false,
          auth_password_unreadable: true,
          has_cookie_header: false,
          cookie_header_unreadable: true,
        },
      }),
    });

    const categoryInput = target.querySelector(
      'input[list="feed-detail-categories"]',
    ) as HTMLInputElement;
    categoryInput.value = 'Engineering';
    categoryInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    const firstPatchBody = JSON.parse(
      (mocks.fetchWithCsrf.mock.calls.at(-1)?.[1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(firstPatchBody.category).toBe('Engineering');
    expect('auth_password' in firstPatchBody).toBe(false);
    expect('cookie_header' in firstPatchBody).toBe(false);

    // 2. Settings stays open after save; click Clear password and Clear cookie, and verify Save Changes clears both secrets and removes unreadable badges
    findButtonByText(target, 'Clear password').click();
    findButtonByText(target, 'Clear cookie').click();
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://private.example.com/rss.xml',
          title: 'Private Dispatch',
          category: 'Engineering',
          enabled: 1,
          poll_suspended_reason: null,
          error_count: 0,
          auth_username: 'member',
          has_auth_password: false,
          auth_password_unreadable: false,
          has_cookie_header: false,
          cookie_header_unreadable: false,
        },
      }),
    });

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    const clearPatchBody = JSON.parse(
      (mocks.fetchWithCsrf.mock.calls.at(-1)?.[1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(clearPatchBody.auth_password).toBeNull();
    expect(clearPatchBody.cookie_header).toBeNull();
    expect(target.textContent).not.toContain('Password unreadable');
    expect(target.textContent).not.toContain('Cookie unreadable');
    expect(target.textContent).not.toContain('Credentials unreadable');
  });

  it('hydrates enabled feeds without a Disabled flash, opens ?settings=1, preserves dirty fields across refresh/reload/Save Rules, and forwards draft preview credentials', async () => {
    mocks.pageStore.url = new URL('http://localhost/feeds/feed-1?settings=1');

    const target = document.getElementById('app') as HTMLElement;
    const propsState = svelteClient.flushSync(() => {
      // Mount with reactive state wrapper so we can simulate refreshAll() updating pageData
      return {
        articles: [
          {
            id: 'art-sample-1',
            url: 'https://alpha.example.com/posts/1',
            title: 'Sample Story One',
          },
        ],
        previewArticles: [
          {
            id: 'art-sample-1',
            url: 'https://alpha.example.com/posts/1',
            title: 'Sample Story One',
          },
        ],
        feedId: 'feed-1',
        page: 1,
        totalPages: 1,
        unreadOnly: false,
        sort: 'ranked',
        showHiddenContent: false,
        proxyAvailable: true,
        feedCategories: ['Engineering', 'Security'],
        userId: 'reader',
        feed: {
          id: 'feed-1',
          url: 'https://alpha.example.com/rss.xml',
          title: 'Alpha Feed',
          category: 'Engineering',
          enabled: 1,
          error_count: 0,
          fetch_full_text: 0,
          css_selector: '',
          remove_selector: '',
          auth_username: '',
          user_agent: '',
        },
      };
    });

    mountedInstance = svelteClient.mount(FeedDetailComponent, {
      target,
      props: { data: propsState },
    });
    // Check immediately before async ticks: no Disabled flash and Settings panel already open via ?settings=1
    expect(target.textContent).not.toContain('Disabled');
    expect(target.querySelector('#feed-settings-auth-password')).not.toBeNull();
    await flushUi();

    const textInputs = Array.from(
      target.querySelectorAll('input[type="text"]'),
    ) as HTMLInputElement[];
    const titleInput = textInputs[0];
    const urlInput = target.querySelector(
      'input[inputmode="url"]',
    ) as HTMLInputElement;
    const cssInput = target.querySelector(
      'input[aria-describedby*="feed-css-selector-help"]',
    ) as HTMLInputElement;
    const removeInput = target.querySelector(
      'input[aria-describedby*="feed-remove-selector-help"]',
    ) as HTMLInputElement;
    const pwInput = target.querySelector(
      '#feed-settings-auth-password',
    ) as HTMLInputElement;
    const cookieInput = target.querySelector(
      '#feed-settings-cookie-header',
    ) as HTMLInputElement;
    const usernameInput = target.querySelector(
      'input[placeholder="Optional username"]',
    ) as HTMLInputElement;
    const uaInput = target.querySelector(
      'input[placeholder="Use default Feed Me Maybe User-Agent"]',
    ) as HTMLInputElement;

    titleInput.value = 'Draft Custom Title';
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    urlInput.value = 'https://draft-origin.example.com/rss.xml';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    usernameInput.value = 'draft-member';
    usernameInput.dispatchEvent(new Event('input', { bubbles: true }));
    pwInput.value = 'draft-password-123';
    pwInput.dispatchEvent(new Event('input', { bubbles: true }));
    cookieInput.value = 'sid=draft-cookie-456';
    cookieInput.dispatchEvent(new Event('input', { bubbles: true }));
    uaInput.value = 'DraftReader/3.0';
    uaInput.dispatchEvent(new Event('input', { bubbles: true }));
    cssInput.value = 'article .entry-body';
    cssInput.dispatchEvent(new Event('input', { bubbles: true }));
    removeInput.value = '.promo-box';
    removeInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    expect(target.querySelectorAll('[data-dirty-badge]').length).toBe(8);

    // 1. Reload Unread Articles rebases ONLY fetchFullText/cssSelector/removeSelector and preserves dirty Title, URL, and Auth inputs
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://alpha.example.com/rss.xml',
          title: 'Alpha Feed',
          category: 'Engineering',
          enabled: 1,
          error_count: 0,
          fetch_full_text: 0,
          css_selector: 'article .entry-body',
          remove_selector: '.promo-box',
          auth_username: '',
          user_agent: '',
        },
        queuedCrawls: 2,
      }),
    });

    findButtonByText(target, 'Reload Unread Articles').click();
    await flushUi();

    expect(titleInput.value).toBe('Draft Custom Title');
    expect(urlInput.value).toBe('https://draft-origin.example.com/rss.xml');
    expect(usernameInput.value).toBe('draft-member');
    expect(pwInput.value).toBe('draft-password-123');
    expect(cookieInput.value).toBe('sid=draft-cookie-456');
    expect(uaInput.value).toBe('DraftReader/3.0');
    // Selector fields were rebased to saved baseline, leaving 6 non-selector dirty badges
    expect(target.querySelectorAll('[data-dirty-badge]').length).toBe(6);

    // 2. Preview Selectors forwards unsaved draft feed_url, auth_username, auth_password, cookie_header, and user_agent
    cssInput.value = 'article .updated-selector';
    cssInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        article: {
          id: 'art-sample-1',
          title: 'Sample Story One',
          url: 'https://alpha.example.com/posts/1',
        },
        title: 'Sample Story One',
        content: '<p>Preview extracted with draft credentials.</p>',
        plainTextLength: 42,
        selectorMatches: 1,
        removedMatches: 1,
        matchCounts: { selector: 1, removed: 1 },
        mode: 'selector',
        usedFallback: false,
        finalUrl: 'https://alpha.example.com/posts/1',
      }),
    });

    findButtonByText(target, 'Preview Selectors').click();
    await flushUi();

    const previewCall = mocks.fetchWithCsrf.mock.calls.at(-1);
    expect(previewCall?.[0]).toBe('/api/feeds/feed-1/preview-selector');
    const previewBody = JSON.parse(
      (previewCall?.[1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(previewBody).toEqual({
      article_id: 'art-sample-1',
      css_selector: 'article .updated-selector',
      remove_selector: '.promo-box',
      use_proxy: false,
      feed_url: 'https://draft-origin.example.com/rss.xml',
      auth_username: 'draft-member',
      auth_password: 'draft-password-123',
      cookie_header: 'sid=draft-cookie-456',
      user_agent: 'DraftReader/3.0',
    });

    // 3. Clicking Save Rules inside drawer PATCHes ONLY { css_selector, remove_selector } and preserves all dirty non-selector inputs
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://alpha.example.com/rss.xml',
          title: 'Alpha Feed',
          category: 'Engineering',
          enabled: 1,
          error_count: 0,
          fetch_full_text: 0,
          css_selector: 'article .updated-selector',
          remove_selector: '.promo-box',
          auth_username: '',
          user_agent: '',
        },
        queuedCrawls: 1,
      }),
    });

    const drawer = target.querySelector('[role="dialog"]') as HTMLElement;
    expect(drawer).not.toBeNull();
    findButtonByText(drawer, 'Save Rules').click();
    await flushUi();

    const saveRulesCall = mocks.fetchWithCsrf.mock.calls.at(-1);
    expect(saveRulesCall?.[0]).toBe('/api/feeds/feed-1');
    expect(JSON.parse((saveRulesCall?.[1] as { body: string }).body)).toEqual({
      css_selector: 'article .updated-selector',
      remove_selector: '.promo-box',
    });
    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(titleInput.value).toBe('Draft Custom Title');
    expect(urlInput.value).toBe('https://draft-origin.example.com/rss.xml');
    expect(pwInput.value).toBe('draft-password-123');
    expect(cookieInput.value).toBe('sid=draft-cookie-456');
  });

  it('guards Preview Selectors when zero stored articles exist, preserves preview samples when unread filter empties stream, and renders guided suspension banners', async () => {
    // 1. Zero stored articles disables Preview Selectors with inline guidance
    mocks.pageStore.url = new URL('http://localhost/feeds/feed-1?settings=1');
    const target = mountFeedDetail({
      articles: [],
      previewArticles: [],
      feed: { enabled: 1 },
    });

    const previewBtn = findButtonByText(target, 'Preview Selectors');
    expect(previewBtn.getAttribute('aria-disabled')).toBe('true');
    expect(target.textContent).toContain('No stored articles available yet.');
    previewBtn.click();
    await flushUi();
    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    // 2. Unread filter emptying articles still keeps Preview Selectors enabled via previewArticles; gone_410 & duplicate_redirect render guided recovery
    await svelteClient.unmount(mountedInstance!);
    mountedInstance = null;
    target.innerHTML = '';

    mountFeedDetail({
      articles: [],
      unreadOnly: true,
      previewArticles: [
        {
          id: 'stored-read-art',
          title: 'Archived Read Story',
          url: 'https://retired.example/p1',
        },
      ],
      redirectTargetUrl: 'https://replacement.example/feed.xml',
      feed: {
        id: 'feed-1',
        title: 'Retired Feed',
        url: 'https://retired.example/rss.xml',
        enabled: 1,
        error_count: 1,
        poll_suspended_reason: 'gone_410',
        last_http_status: 410,
      },
    });

    const enabledPreviewBtn = findButtonByText(target, 'Preview Selectors');
    expect(enabledPreviewBtn.getAttribute('aria-disabled')).toBe('false');
    expect(target.textContent).toContain('Archived Read Story');

    const goneBanner = target.querySelector(
      'section[aria-labelledby="feed-suspension-banner-heading"]',
    );
    expect(goneBanner).not.toBeNull();
    expect(goneBanner?.textContent).toContain(
      'Publisher retired this feed URL (HTTP 410 Gone)',
    );
    const refreshBtn = findButtonByText(target, 'Refresh feed');
    expect(refreshBtn.className).toContain('opacity-70');

    findButtonByText(goneBanner as HTMLElement, 'Use redirected URL').click();
    await flushUi();
    const urlInput = target.querySelector(
      'input[inputmode="url"]',
    ) as HTMLInputElement;
    expect(urlInput.value).toBe('https://replacement.example/feed.xml');
    expect(document.activeElement).toBe(urlInput);

    // 3. duplicate_redirect surfaces direct link to colliding subscription
    await svelteClient.unmount(mountedInstance!);
    mountedInstance = null;
    target.innerHTML = '';

    mountFeedDetail({
      collidingFeed: {
        id: 'feed-canonical',
        title: 'Canonical Subscription',
        url: 'https://canonical.example/feed.xml',
      },
      feed: {
        id: 'feed-1',
        title: 'Duplicate Feed',
        url: 'https://legacy.example/rss.xml',
        enabled: 1,
        error_count: 1,
        poll_suspended_reason: 'duplicate_redirect',
        last_error:
          'Permanent redirect target https://canonical.example/feed.xml is already subscribed.',
      },
    });

    const dupBanner = target.querySelector(
      'section[aria-labelledby="feed-redirect-banner-heading"]',
    ) as HTMLElement;
    expect(dupBanner).not.toBeNull();
    const dupLinks = Array.from(
      dupBanner.querySelectorAll('a[href="/feeds/feed-canonical"]'),
    );
    expect(dupLinks.length).toBeGreaterThanOrEqual(1);
    expect(dupBanner.textContent).toContain('Canonical Subscription');
  });

  it('loads cached paused-feed archive offline, passes showHidden when showHiddenContent is true, and triggers mobile Quick jump', async () => {
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: false });
    const openQuickJump = vi.fn();
    mocks.pageStore.url = new URL(
      'http://localhost/feeds/feed-paused?unread=0&showHidden=1',
    );
    mocks.getCachedArticles.mockResolvedValueOnce([
      {
        id: 'paused-unread-1',
        feed_id: 'feed-paused',
        feed_enabled: 0,
        title: 'Paused Unread Story',
        url: 'https://paused.example/1',
        read: false,
        saved: false,
      },
      {
        id: 'paused-saved-1',
        feed_id: 'feed-paused',
        feed_enabled: 0,
        title: 'Paused Saved Story',
        url: 'https://paused.example/2',
        read: true,
        saved: true,
      },
      {
        id: 'paused-hidden-1',
        feed_id: 'feed-paused',
        feed_enabled: 0,
        title: 'Paused Hidden Story',
        url: 'https://paused.example/3',
        read: false,
        saved: false,
        hidden: true,
      },
    ]);

    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedDetailComponent, {
      target,
      props: {
        data: {
          articles: [],
          feed: {
            id: 'feed-paused',
            error_count: 0,
            enabled: true,
            saved_count: 0,
          },
          feedId: 'feed-paused',
          page: 1,
          totalPages: 1,
          unreadOnly: false,
          sort: 'newest',
          showHiddenContent: true,
          proxyAvailable: false,
          snapshotAt: 0,
        },
      },
      context: new Map<unknown, unknown>([
        ['openQuickJump', openQuickJump],
        [
          SHELL_FEED_STATE_CONTEXT_KEY,
          {
            getFeeds: () => [
              {
                id: 'feed-paused',
                url: 'https://paused.example/rss.xml',
                title: 'Paused Archive Feed',
                category: 'Archive',
                enabled: 0,
                unread_count: 1,
                saved_count: 1,
                visible_count: 2,
              },
            ],
            getFeedCategories: () => ['Archive'],
            getSavedSearches: () => [],
            getUserId: () => 'offline-user',
            getTotalFeeds: () => 1,
            getPausedFeeds: () => 1,
          },
        ],
      ]),
    });
    svelteClient.flushSync();
    await flushUi();

    expect(mocks.getCachedArticles).toHaveBeenCalledWith('offline-user', {
      visibleOnly: true,
      feedId: 'feed-paused',
      unreadOnly: false,
      sort: 'newest',
      showHidden: true,
      limit: 150,
    });
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Paused Archive Feed',
    );
    expect(target.textContent).toContain('Disabled');
    expect(
      target.querySelector('[data-testid="article-list-stub"]')?.textContent,
    ).toBe('3');

    const jumpButtons = target.querySelectorAll<HTMLButtonElement>(
      '[data-quick-jump-trigger]',
    );
    expect(jumpButtons.length).toBeGreaterThanOrEqual(1);
    jumpButtons[0]!.click();
    expect(openQuickJump).toHaveBeenCalledTimes(1);
  });

  it('preserves dirty Settings and Live Selector Preview edits across background pageData.feed refreshes while pausing ArticleList liveUpdates when the preview drawer is open', async () => {
    const target = document.getElementById('app') as HTMLElement;
    const baseData = {
      articles: [
        {
          id: 'sample-1',
          url: 'https://alpha.example.com/post-1',
          title: 'Sample Story 1',
        },
      ],
      feedId: 'feed-1',
      page: 1,
      totalPages: 1,
      unreadOnly: false,
      sort: 'ranked',
      showHiddenContent: false,
      proxyAvailable: true,
      feedCategories: ['Engineering', 'Security'],
      userId: 'reader',
      feed: {
        id: 'feed-1',
        url: 'https://alpha.example.com/rss.xml',
        title: 'Alpha Feed',
        category: 'Engineering',
        open_mode: null,
        poll_interval_mins: 15,
        enabled: 1,
        use_proxy: 0,
        fetch_full_text: 0,
        css_selector: 'article.initial',
        remove_selector: '.initial-ad',
        auth_username: 'initial-user',
        has_auth_password: true,
        has_cookie_header: true,
        user_agent: 'InitialAgent/1.0',
        error_count: 0,
        saved_count: 1,
      },
    };

    const hostExports = svelteClient.mount(FeedDetailHostComponent, {
      target,
      props: { initialData: baseData },
    }) as { setData: (nextData: unknown) => void };
    mountedInstance = hostExports;
    await flushUi();

    const listStub = () =>
      target.querySelector('[data-testid="article-list-stub"]') as HTMLElement;
    expect(listStub().getAttribute('data-live-updates')).toBe('true');

    // Open Settings and make unsaved edits across all Settings inputs + secret clear toggles
    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    const textInputs = Array.from(
      target.querySelectorAll('input[type="text"]'),
    ) as HTMLInputElement[];
    const [
      titleInput,
      urlInput,
      categoryInput,
      cssSelectorInput,
      authUsernameInput,
      userAgentInput,
      removeSelectorInput,
    ] = textInputs;
    const selects = Array.from(
      target.querySelectorAll('select'),
    ) as HTMLSelectElement[];
    const openModeSelect = selects[0];
    const pollInput = target.querySelector(
      'input[type="number"]',
    ) as HTMLInputElement;
    const checkboxes = Array.from(
      target.querySelectorAll('input[type="checkbox"]'),
    ) as HTMLInputElement[];
    const [enabledCheckbox, useProxyCheckbox, fullTextCheckbox] = checkboxes;
    const pwInput = target.querySelector(
      '#feed-settings-auth-password',
    ) as HTMLInputElement;

    const setInputValue = (el: HTMLInputElement, val: string) => {
      el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const setSelectValue = (el: HTMLSelectElement, val: string) => {
      for (const opt of Array.from(el.querySelectorAll('option'))) {
        const match = opt.getAttribute('value') === val;
        (opt as HTMLOptionElement).selected = match;
        if (match) {
          opt.setAttribute('selected', '');
        } else {
          opt.removeAttribute('selected');
        }
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const setCheckbox = (el: HTMLInputElement, checked: boolean) => {
      el.checked = checked;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    setInputValue(titleInput, 'Unsaved Title Draft');
    setInputValue(urlInput, 'https://alpha.example.com/draft.xml');
    // Leave category clean so we verify clean fields STILL sync from background refresh!
    setSelectValue(openModeSelect, 'tab');
    setInputValue(pollInput, '45');
    setCheckbox(enabledCheckbox, false);
    setCheckbox(useProxyCheckbox, true);
    setCheckbox(fullTextCheckbox, true);
    setInputValue(cssSelectorInput, 'main .draft-body');
    setInputValue(authUsernameInput, 'draft-user');
    setInputValue(pwInput, 'super-secret-draft');
    findButtonByText(target, 'Clear cookie').click();
    setInputValue(userAgentInput, 'DraftAgent/2.0');
    setInputValue(removeSelectorInput, '.draft-banner');
    await flushUi();

    titleInput.focus();
    expect(document.activeElement).toBe(titleInput);

    // Simulate background pageData.feed refresh arriving with updated server metadata
    hostExports.setData({
      ...baseData,
      feed: {
        ...baseData.feed,
        title: 'Server Refreshed Title',
        url: 'https://alpha.example.com/server.xml',
        category: 'Security', // Clean field -> updates to Security
        open_mode: 'reader',
        poll_interval_mins: 60,
        enabled: 1,
        use_proxy: 0,
        fetch_full_text: 0,
        css_selector: 'article.server-overwrite',
        remove_selector: '.server-ad',
        auth_username: 'server-user',
        user_agent: 'ServerAgent/9.0',
      },
    });
    await flushUi();

    // Every dirty field kept its unsaved draft value & focus stayed on titleInput!
    expect(document.activeElement).toBe(titleInput);
    expect(titleInput.value).toBe('Unsaved Title Draft');
    expect(urlInput.value).toBe('https://alpha.example.com/draft.xml');
    expect(categoryInput.value).toBe('Security'); // Clean field synced!
    expect(openModeSelect.value).toBe('tab');
    expect(pollInput.value).toBe('45');
    expect(enabledCheckbox.checked).toBe(false);
    expect(useProxyCheckbox.checked).toBe(true);
    expect(fullTextCheckbox.checked).toBe(true);
    expect(cssSelectorInput.value).toBe('main .draft-body');
    expect(authUsernameInput.value).toBe('draft-user');
    expect(pwInput.value).toBe('super-secret-draft');
    expect(target.textContent).toContain('Will clear on save');
    expect(userAgentInput.value).toBe('DraftAgent/2.0');
    expect(removeSelectorInput.value).toBe('.draft-banner');

    // Open Live Selector Preview -> ArticleList liveUpdates pauses immediately
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        mode: 'selector',
        usedFallback: false,
        selectorMatches: 1,
        removedMatches: 1,
        plainTextLength: 120,
        title: 'Sample Story 1',
        finalUrl: 'https://alpha.example.com/post-1',
        content: '<p>Preview body</p>',
        article: {
          id: 'sample-1',
          title: 'Sample Story 1',
          url: 'https://alpha.example.com/post-1',
        },
      }),
    });

    findButtonByText(target, 'Preview Selectors').click();
    await flushUi();

    const dialog = target.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(listStub().getAttribute('data-live-updates')).toBe('false');

    const previewInputs = Array.from(
      dialog.querySelectorAll('input[type="text"]'),
    ) as HTMLInputElement[];
    expect(previewInputs).toHaveLength(3);
    setInputValue(previewInputs[0], 'article .preview-live-edit');
    setInputValue(previewInputs[1], '.preview-promo');
    previewInputs[0].focus();
    await flushUi();

    // Another background pageData.feed refresh while Live Selector Preview is open
    hostExports.setData({
      ...baseData,
      feed: {
        ...baseData.feed,
        css_selector: 'article.another-server-update',
        remove_selector: '.another-server-remove',
      },
    });
    await flushUi();

    expect(previewInputs[0].value).toBe('article .preview-live-edit');
    expect(previewInputs[1].value).toBe('.preview-promo');
    expect(document.activeElement).toBe(previewInputs[0]);

    // Closing Preview drawer re-enables ArticleList liveUpdates
    const closePreviewBtn = dialog.querySelector(
      'button[aria-label="Close selector preview"]',
    ) as HTMLButtonElement;
    closePreviewBtn.click();
    await flushUi();
    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(listStub().getAttribute('data-live-updates')).toBe('true');
  });

  it('sets explicit ?sort=ranked and ?unread=0 overrides when Newest and Unread are global defaults and saves toolbar defaults in one action', async () => {
    mocks.pageStore.url = new URL('http://localhost/feeds/feed-1');
    mocks.pageStore.data = {
      feedCategories: ['Engineering', 'Security'],
      userId: 'reader',
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: true,
        defaultArticleSort: 'newest',
        defaultFeedFilter: 'unread',
      },
    };

    const target = mountFeedDetail({
      sort: 'newest',
      unreadOnly: true,
    });
    await flushUi();

    // When active sort/filter match saved defaults, Save as default is hidden
    expect(target.querySelector('[data-save-stream-default]')).toBeNull();

    // Clicking Ranked when Newest is global default sets ?sort=ranked without mutating settings
    findButtonByText(target, 'Ranked').click();
    await flushUi();
    expect(mocks.goto).toHaveBeenLastCalledWith('/feeds/feed-1?sort=ranked', {
      replace: true,
      reset: false,
    });
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    // Clicking All when Unread is global default sets ?unread=0
    findButtonByText(target, 'All').click();
    await flushUi();
    expect(mocks.goto).toHaveBeenLastCalledWith('/feeds/feed-1?unread=0', {
      replace: true,
      reset: false,
    });

    await svelteClient.unmount(mountedInstance!);
    mountedInstance = null;

    // Mounting with non-default active state (Oldest + All) surfaces Save as default button
    mocks.pageStore.url = new URL(
      'http://localhost/feeds/feed-1?unread=0&sort=oldest',
    );
    const nonDefaultTarget = mountFeedDetail({
      sort: 'oldest',
      unreadOnly: false,
    });
    await flushUi();

    const saveDefaultBtn = nonDefaultTarget.querySelector(
      '[data-save-stream-default]',
    ) as HTMLButtonElement | null;
    expect(saveDefaultBtn).not.toBeNull();
    expect(saveDefaultBtn?.textContent).toContain('Save as default');

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          feed: {
            id: 'feed-1',
            url: 'https://alpha.example.com/rss.xml',
            title: 'Alpha Feed',
            category: 'Engineering',
            enabled: 1,
            error_count: 0,
            default_sort: 'oldest',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    saveDefaultBtn!.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ default_sort: 'oldest' }),
      }),
    );
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalledWith(
      '/api/settings',
      expect.anything(),
    );
    expect(mocks.refreshAll).toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledWith('Saved as default', 'success');
    expect(
      nonDefaultTarget.querySelector('[data-save-stream-default]'),
    ).toBeNull();
  });
  it('preserves focus and constant labels on Clear password and Clear cookie ToggleButtons across toggles and secret input', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://private.example.com/rss.xml',
        title: 'Subscriber Feed',
        category: 'Security',
        enabled: 1,
        error_count: 0,
        has_auth_password: true,
        has_cookie_header: true,
      },
    });

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    const clearPasswordBtn = findButtonByText(target, 'Clear password');
    const clearCookieBtn = findButtonByText(target, 'Clear cookie');
    const pwInput = target.querySelector(
      '#feed-settings-auth-password',
    ) as HTMLInputElement;
    const cookieInput = target.querySelector(
      '#feed-settings-cookie-header',
    ) as HTMLInputElement;

    expect(clearPasswordBtn.getAttribute('aria-pressed')).toBe('false');
    expect(clearPasswordBtn.getAttribute('aria-label')).toBe('Clear password');
    expect(clearCookieBtn.getAttribute('aria-pressed')).toBe('false');
    expect(clearCookieBtn.getAttribute('aria-label')).toBe('Clear cookie');

    // Toggle Clear password on and off -> same DOM button stays mounted and retains focus
    clearPasswordBtn.focus();
    expect(document.activeElement).toBe(clearPasswordBtn);
    clearPasswordBtn.click();
    await flushUi();

    expect(clearPasswordBtn.isConnected).toBe(true);
    expect(document.activeElement).toBe(clearPasswordBtn);
    expect(clearPasswordBtn.getAttribute('aria-pressed')).toBe('true');
    expect(clearPasswordBtn.getAttribute('aria-label')).toBe('Clear password');
    expect(clearPasswordBtn.textContent?.trim()).toBe('Clear password');
    expect(target.textContent).toContain('Will clear on save');
    expect(target.textContent).not.toContain('Keep saved');

    clearPasswordBtn.click();
    await flushUi();
    expect(document.activeElement).toBe(clearPasswordBtn);
    expect(clearPasswordBtn.getAttribute('aria-pressed')).toBe('false');
    expect(clearPasswordBtn.textContent?.trim()).toBe('Clear password');

    // Toggle Clear password on, then type a new secret -> resets aria-pressed to false while keeping constant label
    clearPasswordBtn.click();
    await flushUi();
    expect(clearPasswordBtn.getAttribute('aria-pressed')).toBe('true');
    pwInput.value = 'fresh-secret';
    pwInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(clearPasswordBtn.getAttribute('aria-pressed')).toBe('false');
    expect(clearPasswordBtn.textContent?.trim()).toBe('Clear password');

    // Toggle Clear cookie on -> same DOM button stays mounted and retains focus; typing resets aria-pressed
    clearCookieBtn.focus();
    clearCookieBtn.click();
    await flushUi();
    expect(clearCookieBtn.isConnected).toBe(true);
    expect(document.activeElement).toBe(clearCookieBtn);
    expect(clearCookieBtn.getAttribute('aria-pressed')).toBe('true');
    expect(clearCookieBtn.getAttribute('aria-label')).toBe('Clear cookie');
    expect(clearCookieBtn.textContent?.trim()).toBe('Clear cookie');

    cookieInput.value = 'session=rotated';
    cookieInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(clearCookieBtn.getAttribute('aria-pressed')).toBe('false');
    expect(clearCookieBtn.textContent?.trim()).toBe('Clear cookie');
  });

  it('keeps Sanitized HTML ToggleButton mounted across preview failures, surfaces modal validation alerts without duplicates, and hands off focus on candidate discovery', async () => {
    const samplePreview = {
      article: {
        id: 'art-1',
        title: 'Sample Article',
        url: 'https://alpha.example.com/1',
      },
      title: 'Sample Article',
      content:
        '<p>Extracted body with <a id="preview-inline-link" href="https://alpha.example.com/ref">inline reference</a>.</p>',
      plainTextLength: 42,
      selectorMatches: 1,
      removedMatches: 0,
      matchCounts: { selector: 1, removed: 0 },
      mode: 'selector' as const,
      usedFallback: false,
      finalUrl: 'https://alpha.example.com/1',
    };

    const target = mountFeedDetail({
      articles: [
        {
          id: 'art-1',
          url: 'https://alpha.example.com/1',
          title: 'Sample Article',
        },
      ],
      feed: {
        id: 'feed-1',
        url: 'https://alpha.example.com/rss.xml',
        title: 'Alpha Feed',
        category: 'Engineering',
        enabled: 1,
        error_count: 0,
      },
    });

    findButtonByText(target, 'Settings').click();
    await flushUi();

    // 1. Open Live Selector Preview -> Sanitized HTML ToggleButton is mounted before/after preview loads
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => samplePreview,
    });

    const previewTriggerBtn = findButtonByText(target, 'Preview Selectors');
    previewTriggerBtn.focus();
    previewTriggerBtn.click();
    await flushUi();

    const drawer = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(drawer).not.toBeNull();

    const modeToggleBtn = findButtonByText(drawer, 'Sanitized HTML');
    expect(modeToggleBtn.getAttribute('aria-pressed')).toBe('false');
    expect(modeToggleBtn.getAttribute('aria-disabled')).toBe('false');
    expect(modeToggleBtn.getAttribute('aria-label')).toBe('Sanitized HTML');

    // Toggle to Sanitized HTML mode -> label stays constant, aria-pressed becomes true
    modeToggleBtn.focus();
    modeToggleBtn.click();
    await flushUi();
    expect(document.activeElement).toBe(modeToggleBtn);
    expect(modeToggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(modeToggleBtn.textContent?.trim()).toBe('Sanitized HTML');
    expect(drawer.querySelector('pre')?.textContent).toContain(
      'Extracted body',
    );

    // Failed preview refresh sets previewResult = null -> Sanitized HTML button stays mounted with aria-disabled="true" and retains focus
    let rejectPreview!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          rejectPreview = resolve;
        }),
    );
    findButtonByText(drawer, 'Test Preview').click();
    await flushUi();
    modeToggleBtn.focus();
    expect(modeToggleBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(modeToggleBtn);

    rejectPreview({
      ok: false,
      status: 502,
      json: async () => ({ error: 'Upstream publisher timed out.' }),
    });
    await flushUi();

    expect(modeToggleBtn.isConnected).toBe(true);
    expect(modeToggleBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(modeToggleBtn);
    expect(document.activeElement).not.toBe(document.body);

    // Recover preview, focus an inline link inside rendered preview content, and fail refresh -> createFocusGuard retains focus inside drawer
    modeToggleBtn.click(); // guarded while aria-disabled="true"
    expect(modeToggleBtn.getAttribute('aria-pressed')).toBe('true');

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => samplePreview,
    });
    findButtonByText(drawer, 'Test Preview').click();
    await flushUi();
    expect(modeToggleBtn.getAttribute('aria-disabled')).toBe('false');

    modeToggleBtn.click(); // switch back to rendered view
    await flushUi();
    const inlineLink = drawer.querySelector(
      '#preview-inline-link',
    ) as HTMLAnchorElement;
    expect(inlineLink).not.toBeNull();

    let resolveFailingRefresh!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFailingRefresh = resolve;
        }),
    );
    const articleSelect = drawer.querySelector('select') as HTMLSelectElement;
    inlineLink.focus();
    expect(document.activeElement).toBe(inlineLink);
    articleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    resolveFailingRefresh({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Preview failed' }),
    });
    await flushUi();

    expect(inlineLink.isConnected).toBe(false);
    expect(drawer.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(
      findButtonByText(drawer, 'Test Preview'),
    );

    // 2. Modal selector validation errors render #selector-preview-save-error inside drawer, hide #feed-settings-error, and wire aria-invalid / aria-describedby
    const modalInputs = Array.from(
      drawer.querySelectorAll('input[type="text"]'),
    ) as HTMLInputElement[];
    const [modalCssInput, modalRemoveInput] = modalInputs;
    modalCssInput.value = 'article[[';
    modalCssInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({
        error: 'Invalid CSS selector syntax',
        field: 'css_selector',
      }),
    });

    const saveRulesBtn = findButtonByText(drawer, 'Save Rules');
    saveRulesBtn.click();
    await flushUi();

    const modalAlert = drawer.querySelector('#selector-preview-save-error');
    expect(modalAlert).not.toBeNull();
    expect(modalAlert?.getAttribute('role')).toBe('alert');
    expect(modalAlert?.textContent?.trim()).toBe('Invalid CSS selector syntax');
    expect(document.getElementById('feed-settings-error')).toBeNull();
    expect(modalCssInput.getAttribute('aria-invalid')).toBe('true');
    expect(modalCssInput.getAttribute('aria-describedby')).toBe(
      'selector-preview-save-error',
    );
    expect(modalRemoveInput.getAttribute('aria-invalid')).toBeNull();

    // Typing into modal CSS selector clears error and aria-invalid
    modalCssInput.value = 'article .post-body';
    modalCssInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(drawer.querySelector('#selector-preview-save-error')).toBeNull();
    expect(modalCssInput.getAttribute('aria-invalid')).toBeNull();

    // Remove Elements Selector validation error also wires aria-invalid and aria-describedby inside modal
    modalRemoveInput.value = '.ads[[';
    modalRemoveInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({
        error: 'Invalid remove selector syntax',
        field: 'remove_selector',
      }),
    });

    saveRulesBtn.click();
    await flushUi();
    expect(
      drawer.querySelector('#selector-preview-save-error')?.textContent?.trim(),
    ).toBe('Invalid remove selector syntax');
    expect(modalRemoveInput.getAttribute('aria-invalid')).toBe('true');
    expect(modalRemoveInput.getAttribute('aria-describedby')).toBe(
      'selector-preview-save-error',
    );
    expect(modalCssInput.getAttribute('aria-invalid')).toBeNull();

    modalRemoveInput.value = '.ads';
    modalRemoveInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(drawer.querySelector('#selector-preview-save-error')).toBeNull();
    expect(modalRemoveInput.getAttribute('aria-invalid')).toBeNull();
  });
  it('sanitizes publisher site_url and HTML description, displays quiet-poll backoff and next check, and renders up to 15 redacted sync history logs', async () => {
    const { createTestDb } = await import('#lib/server/db/test-db.ts');
    const { protectFeedSecret } = await import('#lib/server/feed-auth.ts');
    const { load: loadFeedDetail } = await import('./+page.server');
    const testDb = createTestDb('feed-detail-diag-');
    try {
      const db = testDb.db;
      const now = Date.now();
      const dayMs = 24 * 60 * 60 * 1000;

      db.prepare(
        `INSERT OR REPLACE INTO feeds (
           id, url, title, description, site_url, category, enabled,
           poll_interval_mins, fetch_count_since_change,
           auth_username, auth_password, cookie_header,
           error_count, last_fetch_status, last_fetch_at, last_error,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'Systems', 1, 15, 55, 'reader', ?, ?, 0, 'success', ?, '', ?, ?)`,
      ).run(
        'feed-diag-1',
        'https://diag.example.com/rss.xml',
        'Diagnostics Weekly',
        '<p>Deep <strong>distributed</strong> systems notes &amp; benchmarks.</p>',
        'https://leakeduser:leakedpass@diag.example.com/publications',
        protectFeedSecret('SuperSecretFeedPass!'),
        protectFeedSecret('sid=SuperSecretCookieVal'),
        now - 10 * 60_000,
        now - 45 * dayMs,
        now,
      );

      // Insert 18 fetch logs; verify load caps at 15 and redacts credentials/headers
      for (let i = 1; i <= 18; i += 1) {
        const ts = now - (19 - i) * 60_000;
        const isErr = i === 17;
        const rawErr = isErr
          ? 'Upstream 403 at https://reader:SuperSecretFeedPass!@diag.example.com/rss.xml (Cookie: sid=SuperSecretCookieVal) Authorization: Bearer tok_secret_555'
          : null;
        db.prepare(
          `INSERT INTO feed_fetch_logs (
             id, feed_id, status, articles_found, articles_new, error_message, started_at, completed_at, created_at
           ) VALUES (?, 'feed-diag-1', ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          `diag-log-${i}`,
          isErr ? 'error' : 'success',
          12,
          i % 4,
          rawErr,
          ts - 400,
          ts,
          ts,
        );
      }

      const loaded = (await loadFeedDetail({
        locals: { sessionId: 'test-session' },
        params: { id: 'feed-diag-1' },
        url: new URL('http://localhost/feeds/feed-diag-1'),
      } as unknown as Parameters<typeof loadFeedDetail>[0])) as {
        feed: Record<string, unknown>;
        feedHealth: Record<string, unknown>;
        fetchLogs: Array<{
          id: string;
          status: string;
          articlesFound: number;
          articlesNew: number;
          errorMessage: string;
          startedAt: number | null;
          completedAt: number | null;
          createdAt: number;
        }>;
        snapshotAt: number;
      };

      expect(loaded.feed.site_url).toBe(
        'https://diag.example.com/publications',
      );
      expect(loaded.feed.description).toBe(
        'Deep distributed systems notes & benchmarks.',
      );
      expect(loaded.feedHealth).toMatchObject({
        status: 'dormant',
        effectivePollIntervalMins: 60,
        quietBackoffMultiplier: 4,
      });
      expect(loaded.fetchLogs).toHaveLength(15);
      expect(loaded.fetchLogs[0]?.id).toBe('diag-log-18');
      expect(loaded.fetchLogs[1]?.errorMessage).not.toContain(
        'SuperSecretFeedPass!',
      );
      expect(loaded.fetchLogs[1]?.errorMessage).not.toContain(
        'SuperSecretCookieVal',
      );
      expect(loaded.fetchLogs[1]?.errorMessage).not.toContain('tok_secret_555');

      const target = mountFeedDetail({
        feedId: 'feed-diag-1',
        feed: loaded.feed,
        feedHealth: loaded.feedHealth,
        fetchLogs: loaded.fetchLogs,
        snapshotAt: loaded.snapshotAt,
      });
      await flushUi();

      expect(target.textContent).toContain(
        'Deep distributed systems notes & benchmarks.',
      );
      expect(target.textContent).toContain('Dormant');
      expect(target.textContent).toContain(
        'Poll: every 60m (4x quiet backoff)',
      );
      expect(target.textContent).toContain('Next check: in 50m');

      const publisherLink = target.querySelector(
        'a[href="https://diag.example.com/publications"]',
      ) as HTMLAnchorElement | null;
      expect(publisherLink).not.toBeNull();
      expect(publisherLink?.getAttribute('target')).toBe('_blank');
      expect(publisherLink?.getAttribute('rel')).toContain('noopener');
      expect(publisherLink?.textContent).toContain('diag.example.com');

      const syncHistoryDetails = target.querySelector(
        'details[data-sync-history]',
      ) as HTMLDetailsElement | null;
      expect(syncHistoryDetails).not.toBeNull();
      const syncText =
        syncHistoryDetails?.textContent?.replace(/\s+/g, ' ') ?? '';
      expect(syncText).toContain('Sync history');
      expect(syncText).toContain('(15 recent polls)');
      expect(syncHistoryDetails?.querySelectorAll('li')).toHaveLength(15);
      expect(syncText).toContain('12 found · 2 new');
      expect(syncText).toContain('Cookie: [REDACTED]');
      expect(syncText).not.toContain('SuperSecretFeedPass!');
      expect(syncText).not.toContain('SuperSecretCookieVal');
    } finally {
      testDb.cleanup();
    }
  });

  it('omits unsafe non-http site_url schemes on /feeds/[id]', async () => {
    const target = mountFeedDetail({
      feed: {
        site_url: 'javascript:alert(document.cookie)',
        description: 'Plain text summary',
      },
      fetchLogs: [],
    });
    await flushUi();

    expect(target.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(target.textContent).toContain('Plain text summary');
    expect(target.textContent).toContain('No sync attempts recorded yet.');
  });
  it('renders supported input shorthands and streamLabel badges in the Feed Settings candidate radio picker', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://example.com/old.xml',
        title: 'Old Feed',
        category: 'Videos',
        enabled: 1,
      },
    });

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    expect(target.textContent).toContain('GitHub');
    expect(target.textContent).toContain('YouTube');
    expect(target.textContent).toContain('@user@domain');
    expect(target.textContent).toContain('feed://');

    const urlInput = target.querySelector(
      'input[inputmode="url"]',
    ) as HTMLInputElement;
    expect(urlInput.getAttribute('aria-describedby')).toBeNull();

    urlInput.value = 'https://www.youtube.com/@TED';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            url: 'https://www.youtube.com/feeds/videos.xml?playlist_id=UULFAuUUnT6oDeKwE6v1NGQxug',
            title: 'TED — Videos (no Shorts)',
            type: 'atom',
            format: 'atom',
            streamLabel: 'Videos (no Shorts)',
          },
          {
            url: 'https://www.youtube.com/feeds/videos.xml?playlist_id=UUSHAuUUnT6oDeKwE6v1NGQxug',
            title: 'TED — Shorts',
            type: 'atom',
            format: 'atom',
            streamLabel: 'Shorts',
          },
        ],
      }),
    });

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(target.textContent).toContain('Select a feed stream');
    expect(target.textContent).toContain('Videos (no Shorts)');
    expect(target.textContent).toContain('Shorts');

    const radios = Array.from(
      target.querySelectorAll(
        'input[type="radio"][name="feed-settings-candidate"]',
      ),
    ) as HTMLInputElement[];
    expect(radios).toHaveLength(2);

    // Select the second radio option (Shorts) and save
    radios[1]!.checked = true;
    radios[1]!.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://www.youtube.com/feeds/videos.xml?playlist_id=UUSHAuUUnT6oDeKwE6v1NGQxug',
          title: 'TED — Shorts',
          category: 'Videos',
          enabled: 1,
        },
      }),
    });

    findButtonByText(target, 'Confirm & Save Changes').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          url: 'https://www.youtube.com/feeds/videos.xml?playlist_id=UUSHAuUUnT6oDeKwE6v1NGQxug',
          discover: false,
          origin_url: 'https://www.youtube.com/@TED',
          candidateTitle: 'TED — Shorts',
        }),
      }),
    );
  });

  it('drains outbox via replayOfflineMutations before POST /api/feeds/[id]/clear when online and forwards deletedArticleIds from DELETE /api/feeds/[id]', async () => {
    const target = mountFeedDetail({
      feed: { saved_count: 1, enabled: 1 },
    });

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    const callOrder: string[] = [];
    mocks.replayOfflineMutations.mockImplementationOnce(async () => {
      callOrder.push('replayOfflineMutations');
      return {
        state: 'idle',
        synced: 2,
        failed: 0,
        conflicts: 0,
        remaining: 0,
      };
    });
    mocks.fetchWithCsrf.mockImplementationOnce(async (url: string) => {
      callOrder.push(`fetch:${url}`);
      return {
        ok: true,
        status: 200,
        json: async () => ({ cleared: 4, preservedSaved: 1 }),
      };
    });

    findButtonByText(target, 'Clear Items').click();
    await flushUi();
    let dialog = target.querySelector('[role="alertdialog"]') as HTMLElement;
    findButtonByText(dialog, 'Confirm clear').click();
    await flushUi();

    expect(callOrder).toEqual([
      'replayOfflineMutations',
      'fetch:/api/feeds/feed-1/clear',
    ]);
    expect(mocks.replayOfflineMutations).toHaveBeenCalledWith('reader', {
      fetchImpl: expect.any(Function),
    });

    // When navigator.onLine === false, skips replayOfflineMutations before clear attempt
    mocks.replayOfflineMutations.mockClear();
    Object.defineProperty(navigator, 'onLine', {
      value: false,
      configurable: true,
    });
    try {
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ cleared: 1, preservedSaved: 1 }),
      });
      findButtonByText(target, 'Clear Items').click();
      await flushUi();
      dialog = target.querySelector('[role="alertdialog"]') as HTMLElement;
      findButtonByText(dialog, 'Confirm clear').click();
      await flushUi();
      expect(mocks.replayOfflineMutations).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, 'onLine', {
        value: true,
        configurable: true,
      });
    }

    // Confirm delete forwards deletedArticleIds to syncOfflineFeedAction
    mocks.syncOfflineFeedAction.mockClear();
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        deletedArticleIds: ['art-del-1', 'art-del-2'],
      }),
    });

    findButtonByText(target, 'Delete Feed').click();
    await flushUi();
    dialog = target.querySelector('[role="alertdialog"]') as HTMLElement;
    findButtonByText(dialog, 'Confirm delete').click();
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'reader',
      ['feed-1'],
      {
        type: 'delete',
        articleIds: ['art-del-1', 'art-del-2'],
      },
    );
  });

  it('resolves pendingRedirectUrl from source_metadata over truncated last_error, matches redirected_from_url duplicates with direct-match priority, and falls back on null metadata', async () => {
    const { createTestDb } = await import('#lib/server/db/test-db.ts');
    const { load: loadFeedDetail } = await import('./+page.server');
    const testDb = createTestDb('feed-detail-redirect-meta-');
    try {
      const db = testDb.db;
      const now = Date.now();
      const longTargetUrl = `https://canonical.publisher.example/feeds/${'segment-'.repeat(130)}rss.xml`;
      const truncatedError = `Permanent redirect target ${longTargetUrl.slice(0, 940)}...`;

      // 1. Suspended feed with full pendingRedirectUrl in source_metadata and truncated last_error
      db.prepare(
        `INSERT INTO feeds (
           id, url, title, category, enabled, error_count,
           poll_suspended_reason, last_error, source_metadata,
           created_at, updated_at
         ) VALUES (?, ?, ?, 'News', 1, 1, 'duplicate_redirect', ?, ?, ?, ?)`,
      ).run(
        'feed-susp-long',
        'https://old.publisher.example/feed.xml',
        'Old Publisher Feed',
        truncatedError,
        JSON.stringify({ pendingRedirectUrl: longTargetUrl }),
        now,
        now,
      );

      // Migrated duplicate whose redirected_from_url matches longTargetUrl (lexicographically smaller id)
      db.prepare(
        `INSERT INTO feeds (
           id, url, redirected_from_url, title, category, enabled,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'News', 1, ?, ?)`,
      ).run(
        'feed-aaa-migrated',
        'https://final.publisher.example/feed.xml',
        longTargetUrl,
        'Migrated Publisher Feed',
        now,
        now,
      );

      const loadedMigratedMatch = (await loadFeedDetail({
        locals: { sessionId: 'test-session' },
        params: { id: 'feed-susp-long' },
        url: new URL('http://localhost/feeds/feed-susp-long'),
      } as unknown as Parameters<typeof loadFeedDetail>[0])) as {
        redirectTargetUrl: string | null;
        collidingFeed: { id: string; title: string; url: string } | null;
      };

      expect(loadedMigratedMatch.redirectTargetUrl).toBe(longTargetUrl);
      expect(loadedMigratedMatch.collidingFeed).toEqual({
        id: 'feed-aaa-migrated',
        title: 'Migrated Publisher Feed',
        url: 'https://final.publisher.example/feed.xml',
      });

      // 2. Add a direct URL match with a lexicographically larger id; direct match must win
      db.prepare(
        `INSERT INTO feeds (
           id, url, title, category, enabled, created_at, updated_at
         ) VALUES (?, ?, ?, 'News', 1, ?, ?)`,
      ).run(
        'feed-zzz-direct',
        longTargetUrl,
        'Direct Canonical Feed',
        now,
        now,
      );

      const loadedDirectMatch = (await loadFeedDetail({
        locals: { sessionId: 'test-session' },
        params: { id: 'feed-susp-long' },
        url: new URL('http://localhost/feeds/feed-susp-long'),
      } as unknown as Parameters<typeof loadFeedDetail>[0])) as {
        redirectTargetUrl: string | null;
        collidingFeed: { id: string; title: string; url: string } | null;
      };

      expect(loadedDirectMatch.redirectTargetUrl).toBe(longTargetUrl);
      expect(loadedDirectMatch.collidingFeed).toEqual({
        id: 'feed-zzz-direct',
        title: 'Direct Canonical Feed',
        url: longTargetUrl,
      });

      // 3. Null and malformed source_metadata fall back to last_error
      db.prepare(
        `INSERT INTO feeds (
           id, url, title, category, enabled, error_count,
           poll_suspended_reason, last_error, source_metadata,
           created_at, updated_at
         ) VALUES (?, ?, ?, 'News', 1, 1, 'auth_redirect', ?, NULL, ?, ?)`,
      ).run(
        'feed-null-meta',
        'https://null-meta.example/feed.xml',
        'Null Metadata Feed',
        'Cross-origin permanent redirect to https://fallback.example/rss.xml paused.',
        now,
        now,
      );

      db.prepare(
        `INSERT INTO feeds (
           id, url, title, category, enabled, error_count,
           poll_suspended_reason, last_error, source_metadata,
           created_at, updated_at
         ) VALUES (?, ?, ?, 'News', 1, 1, 'auth_redirect', ?, '{broken', ?, ?)`,
      ).run(
        'feed-bad-meta',
        'https://bad-meta.example/feed.xml',
        'Malformed Metadata Feed',
        'Cross-origin permanent redirect to https://bad-meta-fallback.example/rss.xml paused.',
        now,
        now,
      );

      const loadedNullMeta = (await loadFeedDetail({
        locals: { sessionId: 'test-session' },
        params: { id: 'feed-null-meta' },
        url: new URL('http://localhost/feeds/feed-null-meta'),
      } as unknown as Parameters<typeof loadFeedDetail>[0])) as {
        redirectTargetUrl: string | null;
        collidingFeed: { id: string; title: string; url: string } | null;
      };
      expect(loadedNullMeta.redirectTargetUrl).toBe(
        'https://fallback.example/rss.xml',
      );
      expect(loadedNullMeta.collidingFeed).toBeNull();

      const loadedBadMeta = (await loadFeedDetail({
        locals: { sessionId: 'test-session' },
        params: { id: 'feed-bad-meta' },
        url: new URL('http://localhost/feeds/feed-bad-meta'),
      } as unknown as Parameters<typeof loadFeedDetail>[0])) as {
        redirectTargetUrl: string | null;
        collidingFeed: { id: string; title: string; url: string } | null;
      };
      expect(loadedBadMeta.redirectTargetUrl).toBe(
        'https://bad-meta-fallback.example/rss.xml',
      );
      expect(loadedBadMeta.collidingFeed).toBeNull();
    } finally {
      testDb.cleanup();
    }
  });

  it('prefers feed.source_metadata.pendingRedirectUrl over truncated last_error in client banner fallback', async () => {
    const longTargetUrl = `https://metadata-target.example/feeds/${'segment-'.repeat(130)}rss.xml`;
    const truncatedLastError = `Permanent redirect target ${longTargetUrl.slice(0, 940)}...`;

    const targetWithMeta = mountFeedDetail({
      redirectTargetUrl: null,
      collidingFeed: {
        id: 'feed-migrated',
        title: 'Migrated Duplicate',
        url: 'https://newest.example/feed.xml',
      },
      feed: {
        id: 'feed-1',
        title: 'Truncated Banner Feed',
        url: 'https://old.example/rss.xml',
        category: 'News',
        enabled: 1,
        error_count: 1,
        poll_suspended_reason: 'duplicate_redirect',
        last_error: truncatedLastError,
        source_metadata: JSON.stringify({
          pendingRedirectUrl: longTargetUrl,
        }),
      },
    });

    const bannerWithMeta = targetWithMeta.querySelector(
      'section[aria-labelledby="feed-redirect-banner-heading"]',
    );
    expect(bannerWithMeta?.textContent).toContain(longTargetUrl);
    expect(bannerWithMeta?.textContent).toContain('Migrated Duplicate');
    expect(
      bannerWithMeta?.querySelector('a[href="/feeds/feed-migrated"]'),
    ).not.toBeNull();
  });

  it('falls back to feed.last_error in client banner when feed.source_metadata is null', async () => {
    const targetNullMeta = mountFeedDetail({
      redirectTargetUrl: null,
      feed: {
        id: 'feed-2',
        title: 'Null Metadata Banner Feed',
        url: 'https://old-null.example/rss.xml',
        category: 'News',
        enabled: 1,
        error_count: 1,
        poll_suspended_reason: 'duplicate_redirect',
        last_error:
          'Permanent redirect target https://error-fallback.example/feed.xml is already subscribed.',
        source_metadata: null,
      },
    });

    const bannerNullMeta = targetNullMeta.querySelector(
      'section[aria-labelledby="feed-redirect-banner-heading"]',
    );
    expect(bannerNullMeta?.textContent).toContain(
      'https://error-fallback.example/feed.xml',
    );
  });

  it('displays saved hide_globally state, tracks dirty changes, and submits hide_globally only when changed', async () => {
    const patchCalls: Array<Record<string, unknown>> = [];
    let currentHideGlobally = 0;
    globalThis.__feedDetailTestMocks!.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url === '/api/feeds/feed-1' && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body ?? '{}')) as Record<
            string,
            unknown
          >;
          patchCalls.push(body);
          if (body.hide_globally !== undefined) {
            currentHideGlobally = body.hide_globally ? 1 : 0;
          }
          return new Response(
            JSON.stringify({
              feed: {
                id: 'feed-1',
                title:
                  typeof body.title === 'string' ? body.title : 'Alpha Feed',
                url: 'https://alpha.example.com/rss.xml',
                category: 'Engineering',
                enabled: 1,
                hide_globally: currentHideGlobally,
                error_count: 0,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 200 });
      },
    );

    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        title: 'Alpha Feed',
        url: 'https://alpha.example.com/rss.xml',
        category: 'Engineering',
        enabled: 1,
        hide_globally: 0,
        error_count: 0,
      },
    });

    // Open settings panel
    const settingsBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Settings'),
    );
    expect(settingsBtn).toBeDefined();
    settingsBtn!.click();
    flushSync();

    const hideLabel = Array.from(target.querySelectorAll('label')).find((el) =>
      el.textContent?.includes('Hide from global stream'),
    );
    expect(hideLabel).toBeDefined();
    const hideCheckbox = hideLabel!.querySelector(
      'input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(hideCheckbox).not.toBeNull();
    expect(hideCheckbox.checked).toBe(false);
    expect(hideLabel!.textContent).not.toContain('Modified');

    // Toggle checkbox -> marks dirty
    hideCheckbox.checked = true;
    hideCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(hideLabel!.textContent).toContain('Modified');

    // Save -> sends hide_globally: true
    const saveBtn = Array.from(target.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Save Changes'),
    );
    expect(saveBtn).toBeDefined();
    saveBtn!.click();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]).toEqual({ hide_globally: true });
    expect(hideLabel!.textContent).not.toContain('Modified');
    expect(hideCheckbox.checked).toBe(true);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'reader',
      ['feed-1'],
      expect.objectContaining({
        type: 'update',
        enabled: true,
        hideGlobally: true,
      }),
      { resumed: false },
    );

    // Changing another field without changing hide_globally omits hide_globally from payload
    const titleInput = target.querySelector(
      'input[type="text"]',
    ) as HTMLInputElement | null;
    expect(titleInput).not.toBeNull();
    titleInput!.value = 'Alpha Feed Renamed';
    titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    saveBtn!.click();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(patchCalls).toHaveLength(2);
    expect(patchCalls[1]).not.toHaveProperty('hide_globally');

    // Toggling hide_globally back off on an enabled feed passes hideGlobally: false and unhiddenGlobally: true
    hideCheckbox.checked = false;
    hideCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    saveBtn!.click();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(patchCalls).toHaveLength(3);
    expect(patchCalls[2]).toEqual({ hide_globally: false });
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'reader',
      ['feed-1'],
      expect.objectContaining({
        type: 'update',
        enabled: true,
        hideGlobally: false,
      }),
      { resumed: false, unhiddenGlobally: true },
    );
  });

  it('displays saved ignore_entry_updates state, tracks dirty changes, and submits ignore_entry_updates only when changed', async () => {
    const patchCalls: Array<Record<string, unknown>> = [];
    let currentIgnoreEntryUpdates = 0;
    globalThis.__feedDetailTestMocks!.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url === '/api/feeds/feed-1' && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body ?? '{}')) as Record<
            string,
            unknown
          >;
          patchCalls.push(body);
          if (body.ignore_entry_updates !== undefined) {
            currentIgnoreEntryUpdates = body.ignore_entry_updates ? 1 : 0;
          }
          return new Response(
            JSON.stringify({
              feed: {
                id: 'feed-1',
                title:
                  typeof body.title === 'string' ? body.title : 'Alpha Feed',
                url: 'https://alpha.example.com/rss.xml',
                category: 'Engineering',
                enabled: 1,
                hide_globally: 0,
                ignore_entry_updates: currentIgnoreEntryUpdates,
                error_count: 0,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 200 });
      },
    );

    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        title: 'Alpha Feed',
        url: 'https://alpha.example.com/rss.xml',
        category: 'Engineering',
        enabled: 1,
        hide_globally: 0,
        ignore_entry_updates: 0,
        error_count: 0,
      },
    });

    const settingsBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Settings'),
    );
    expect(settingsBtn).toBeDefined();
    settingsBtn!.click();
    flushSync();

    const ignoreLabel = Array.from(target.querySelectorAll('label')).find(
      (el) => el.textContent?.includes('Ignore entry updates'),
    );
    expect(ignoreLabel).toBeDefined();
    const ignoreCheckbox = ignoreLabel!.querySelector(
      'input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(ignoreCheckbox).not.toBeNull();
    expect(ignoreCheckbox.checked).toBe(false);
    expect(ignoreLabel!.textContent).not.toContain('Modified');

    ignoreCheckbox.checked = true;
    ignoreCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(ignoreLabel!.textContent).toContain('Modified');

    const saveBtn = Array.from(target.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Save Changes'),
    );
    expect(saveBtn).toBeDefined();
    saveBtn!.click();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]).toEqual({ ignore_entry_updates: true });
    expect(ignoreLabel!.textContent).not.toContain('Modified');
    expect(ignoreCheckbox.checked).toBe(true);

    // Changing another field without changing ignore_entry_updates omits it from payload
    const titleInput = target.querySelector(
      'input[type="text"]',
    ) as HTMLInputElement | null;
    expect(titleInput).not.toBeNull();
    titleInput!.value = 'Alpha Feed Renamed';
    titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    saveBtn!.click();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(patchCalls).toHaveLength(2);
    expect(patchCalls[1]).not.toHaveProperty('ignore_entry_updates');
  });

  it('shows View blogroll in feed settings when blogroll_url is stored and launches OpmlImportPreviewModal on click', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        resolvedUrl: 'https://alpha.example.com/blogroll.opml',
        new: [
          {
            status: 'new',
            url: 'https://peer.example/rss.xml',
            displayUrl: 'https://peer.example/rss.xml',
            title: 'Peer Publication',
            category: 'Recommended',
            duplicateCount: 0,
          },
        ],
        existing: [],
        invalid: [],
        summary: {
          total: 1,
          newCount: 1,
          existingCount: 0,
          invalidCount: 0,
          duplicateCount: 0,
        },
      }),
    );

    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://alpha.example.com/rss.xml',
        title: 'Alpha Feed',
        category: 'Engineering',
        enabled: 1,
        error_count: 0,
        blogroll_url: 'https://alpha.example.com/blogroll.opml',
      },
    });

    const settingsBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Settings'),
    );
    expect(settingsBtn).toBeDefined();
    settingsBtn!.click();
    await flushUi();

    expect(target.textContent).toContain('Blogroll');
    expect(target.textContent).toContain(
      'https://alpha.example.com/blogroll.opml',
    );
    const viewBlogrollBtn = findButtonByText(target, 'View blogroll');
    expect(viewBlogrollBtn).toBeDefined();
    viewBlogrollBtn.click();

    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(target.textContent).toContain('Preview OPML Import');
      expect(target.textContent).toContain('Peer Publication');
    });

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/opml/preview',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          url: 'https://alpha.example.com/blogroll.opml',
        }),
      }),
    );
  });

  it('renders per-feed Auto-Mark Read Override with dirty badge, validation, and PATCH API persistence', async () => {
    const { createTestDb, insertTestFeed } =
      await import('#lib/server/db/test-db.ts');
    const { PATCH } = await import('../../api/feeds/[id]/+server');
    const { load: loadFeedDetail } = await import('./+page.server');
    const testDb = createTestDb('feed-detail-auto-expire-');
    try {
      const db = testDb.db;
      const now = Date.now();
      db.prepare(
        "UPDATE app_settings SET value = '14', updated_at = ? WHERE key = 'auto_mark_read_days'",
      ).run(now);
      const feedId = insertTestFeed(db, {
        id: 'feed-expire-1',
        url: 'https://expire.example.com/rss.xml',
        title: 'Expire Test Feed',
        enabled: 1,
        now,
      });

      const loaded = (await loadFeedDetail({
        locals: { sessionId: 'sess-1' },
        params: { id: feedId },
        url: new URL(`http://localhost/feeds/${feedId}`),
      } as never)) as {
        globalAutoMarkReadDays: number;
        feed: { auto_mark_read_days: number | null };
      };
      expect(loaded.globalAutoMarkReadDays).toBe(14);
      expect(loaded.feed.auto_mark_read_days).toBeNull();

      // PATCH API rejects invalid values with HTTP 400
      for (const badVal of [-1, 1.5, 366, 'not-a-number']) {
        const res = await PATCH({
          params: { id: feedId },
          locals: { sessionId: 'sess-1' },
          request: new Request(`http://localhost/api/feeds/${feedId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ auto_mark_read_days: badVal }),
          }),
        } as never);
        expect(res.status).toBe(400);
      }

      // PATCH API accepts 0 (Never), 3 (days), and null (inherit global)
      for (const validVal of [0, 3, null]) {
        const res = await PATCH({
          params: { id: feedId },
          locals: { sessionId: 'sess-1' },
          request: new Request(`http://localhost/api/feeds/${feedId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ auto_mark_read_days: validVal }),
          }),
        } as never);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          feed: { auto_mark_read_days: number | null };
        };
        expect(body.feed.auto_mark_read_days).toBe(validVal);
      }
    } finally {
      testDb.cleanup();
    }

    // DOM test: placeholder shows global default, dirty badge appears, invalid value shows error, valid 0 submits PATCH
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://alpha.example.com/rss.xml',
          title: 'Alpha Feed',
          category: 'Engineering',
          enabled: 1,
          error_count: 0,
          auto_mark_read_days: 0,
        },
        health: null,
      }),
    });

    const target = mountFeedDetail({
      globalAutoMarkReadDays: 14,
      feed: {
        id: 'feed-1',
        url: 'https://alpha.example.com/rss.xml',
        title: 'Alpha Feed',
        category: 'Engineering',
        enabled: 1,
        error_count: 0,
        auto_mark_read_days: null,
      },
    });

    const settingsBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Settings'),
    );
    expect(settingsBtn).toBeDefined();
    settingsBtn!.click();
    await flushUi();

    const overrideInput = target.querySelector<HTMLInputElement>(
      '#feed-auto-mark-read-days',
    );
    expect(overrideInput).not.toBeNull();
    expect(overrideInput!.placeholder).toBe('Use global default (14d)');

    // Edit to invalid value 400 -> dirty badge appears, saving fails client-side validation
    overrideInput!.value = '400';
    overrideInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(overrideInput!.closest('label')?.textContent).toContain('Modified');

    const saveBtn = findButtonByText(target, 'Save Changes');
    saveBtn.click();
    await flushUi();
    expect(overrideInput!.getAttribute('aria-invalid')).toBe('true');
    expect(target.querySelector('#feed-settings-error')?.textContent).toContain(
      '0 to 365',
    );
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    // Edit to valid 0 (Never) -> clears error and sends PATCH payload { auto_mark_read_days: 0 }
    overrideInput!.value = '0';
    overrideInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(overrideInput!.getAttribute('aria-invalid')).toBeNull();

    saveBtn.click();
    await flushUi();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ auto_mark_read_days: 0 }),
      }),
    );
  });

  it('validates, persists, and renders per-feed max_unread_items via API and feed settings DOM', async () => {
    const { createTestDb, insertTestFeed } =
      await import('#lib/server/db/test-db.ts');
    const { PATCH } = await import('../../api/feeds/[id]/+server');
    const testDb = createTestDb('feed-detail-max-unread-');
    try {
      const db = testDb.db;
      const now = Date.now();
      const feedId = insertTestFeed(db, {
        id: 'feed-cap-api-1',
        url: 'https://firehose.example.com/rss.xml',
        title: 'Tech News Wire',
        enabled: 1,
        now,
      });

      // PATCH API rejects invalid values with HTTP 400 and field: 'max_unread_items'
      for (const badVal of [-1, 1.5, 1001, 'not-a-number']) {
        const res = await PATCH({
          params: { id: feedId },
          locals: { sessionId: 'sess-1' },
          request: new Request(`http://localhost/api/feeds/${feedId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ max_unread_items: badVal }),
          }),
        } as never);
        expect(res.status).toBe(400);
        const body = (await res.json()) as { field?: string };
        expect(body.field).toBe('max_unread_items');
      }

      // PATCH API accepts 10, 1000, 0 (normalized to null), '' (null), and null
      const expectedByInput: Array<[number | string | null, number | null]> = [
        [10, 10],
        [1000, 1000],
        [0, null],
        [25, 25],
        ['', null],
        [null, null],
      ];
      for (const [inputVal, expectedVal] of expectedByInput) {
        const res = await PATCH({
          params: { id: feedId },
          locals: { sessionId: 'sess-1' },
          request: new Request(`http://localhost/api/feeds/${feedId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ max_unread_items: inputVal }),
          }),
        } as never);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          feed: { max_unread_items: number | null };
        };
        expect(body.feed.max_unread_items).toBe(expectedVal);
      }
    } finally {
      testDb.cleanup();
    }

    // DOM test: placeholder, helper text, dirty badge, client-side validation, and saving 25
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://alpha.example.com/rss.xml',
          title: 'Alpha Feed',
          category: 'Engineering',
          enabled: 1,
          error_count: 0,
          max_unread_items: 25,
        },
        health: null,
      }),
    });

    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://alpha.example.com/rss.xml',
        title: 'Alpha Feed',
        category: 'Engineering',
        enabled: 1,
        error_count: 0,
        max_unread_items: null,
      },
    });

    const settingsBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Settings'),
    );
    expect(settingsBtn).toBeDefined();
    settingsBtn!.click();
    await flushUi();

    const capInput = target.querySelector<HTMLInputElement>(
      '#feed-max-unread-items',
    );
    expect(capInput).not.toBeNull();
    expect(capInput!.placeholder).toBe('Unlimited');
    expect(
      target
        .querySelector('#feed-max-unread-items-help')
        ?.textContent?.replace(/\s+/g, ' '),
    ).toContain(
      'marked read when new items arrive or during daily cleanup. Saved, snoozed, and boosted items are kept.',
    );

    // Invalid value > 1000 shows dirty badge and fails client-side validation
    capInput!.value = '1500';
    capInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(capInput!.closest('label')?.textContent).toContain('Modified');

    const saveBtn = findButtonByText(target, 'Save Changes');
    saveBtn.click();
    await flushUi();
    expect(capInput!.getAttribute('aria-invalid')).toBe('true');
    expect(capInput!.getAttribute('aria-describedby')).toContain(
      'feed-settings-error',
    );
    expect(target.querySelector('#feed-settings-error')?.textContent).toContain(
      '0 to 1000',
    );
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    // Valid value 25 clears error and submits PATCH { max_unread_items: 25 }
    capInput!.value = '25';
    capInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(capInput!.getAttribute('aria-invalid')).toBeNull();

    saveBtn.click();
    await flushUi();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ max_unread_items: 25 }),
      }),
    );
  });

  it('validates, saves, and resets per-feed audio playback speed and intro/outro skip overrides via API and feed settings DOM', async () => {
    const { createTestDb, insertTestFeed } =
      await import('#lib/server/db/test-db.ts');
    const { PATCH } = await import('../../api/feeds/[id]/+server');
    const testDb = createTestDb('feed-detail-audio-prefs-');
    try {
      const db = testDb.db;
      const now = Date.now();
      const feedId = insertTestFeed(db, {
        id: 'feed-audio-1',
        url: 'https://podcast.example.com/rss.xml',
        title: 'Interview Show',
        enabled: 1,
        now,
      });

      // PATCH API rejects unsupported playback speeds with HTTP 400 + field
      for (const badRate of [0.5, 1.3, 3, '1.5', true]) {
        const res = await PATCH({
          params: { id: feedId },
          locals: { sessionId: 'sess-1' },
          request: new Request(`http://localhost/api/feeds/${feedId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ audio_playback_rate: badRate }),
          }),
        } as never);
        expect(res.status).toBe(400);
        const body = (await res.json()) as { field?: string };
        expect(body.field).toBe('audio_playback_rate');
      }

      // PATCH API rejects out-of-range or non-integer intro/outro skip seconds
      for (const field of [
        'audio_skip_intro_secs',
        'audio_skip_outro_secs',
      ] as const) {
        for (const badSkip of [-1, 12.5, 601, '45']) {
          const res = await PATCH({
            params: { id: feedId },
            locals: { sessionId: 'sess-1' },
            request: new Request(`http://localhost/api/feeds/${feedId}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ [field]: badSkip }),
            }),
          } as never);
          expect(res.status).toBe(400);
          const body = (await res.json()) as { field?: string };
          expect(body.field).toBe(field);
        }
      }

      // PATCH API saves valid overrides
      const saveRes = await PATCH({
        params: { id: feedId },
        locals: { sessionId: 'sess-1' },
        request: new Request(`http://localhost/api/feeds/${feedId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            audio_playback_rate: 1.5,
            audio_skip_intro_secs: 45,
            audio_skip_outro_secs: 30,
          }),
        }),
      } as never);
      expect(saveRes.status).toBe(200);
      const savedBody = (await saveRes.json()) as {
        feed: {
          audio_playback_rate: number | null;
          audio_skip_intro_secs: number | null;
          audio_skip_outro_secs: number | null;
        };
      };
      expect(savedBody.feed.audio_playback_rate).toBe(1.5);
      expect(savedBody.feed.audio_skip_intro_secs).toBe(45);
      expect(savedBody.feed.audio_skip_outro_secs).toBe(30);

      // PATCH API clears overrides on null or empty string
      const clearRes = await PATCH({
        params: { id: feedId },
        locals: { sessionId: 'sess-1' },
        request: new Request(`http://localhost/api/feeds/${feedId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            audio_playback_rate: '',
            audio_skip_intro_secs: null,
            audio_skip_outro_secs: '',
          }),
        }),
      } as never);
      expect(clearRes.status).toBe(200);
      const clearedBody = (await clearRes.json()) as {
        feed: {
          audio_playback_rate: number | null;
          audio_skip_intro_secs: number | null;
          audio_skip_outro_secs: number | null;
        };
      };
      expect(clearedBody.feed.audio_playback_rate).toBeNull();
      expect(clearedBody.feed.audio_skip_intro_secs).toBeNull();
      expect(clearedBody.feed.audio_skip_outro_secs).toBeNull();
    } finally {
      testDb.cleanup();
    }

    // DOM test: placeholders, dirty tracking, validation error, save, and reset to defaults
    mocks.fetchWithCsrf
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          feed: {
            id: 'feed-1',
            url: 'https://podcast.example.com/rss.xml',
            title: 'Interview Show',
            category: 'Podcasts',
            enabled: 1,
            error_count: 0,
            audio_playback_rate: 1.5,
            audio_skip_intro_secs: 45,
            audio_skip_outro_secs: 30,
          },
          health: null,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          feed: {
            id: 'feed-1',
            url: 'https://podcast.example.com/rss.xml',
            title: 'Interview Show',
            category: 'Podcasts',
            enabled: 1,
            error_count: 0,
            audio_playback_rate: null,
            audio_skip_intro_secs: null,
            audio_skip_outro_secs: null,
          },
          health: null,
        }),
      });

    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://podcast.example.com/rss.xml',
        title: 'Interview Show',
        category: 'Podcasts',
        enabled: 1,
        error_count: 0,
        audio_playback_rate: null,
        audio_skip_intro_secs: null,
        audio_skip_outro_secs: null,
      },
    });

    const settingsBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Settings'),
    );
    expect(settingsBtn).toBeDefined();
    settingsBtn!.click();
    await flushUi();

    const speedSelect = target.querySelector<HTMLSelectElement>(
      '#feed-audio-playback-rate',
    );
    const introInput = target.querySelector<HTMLInputElement>(
      '#feed-audio-skip-intro-secs',
    );
    const outroInput = target.querySelector<HTMLInputElement>(
      '#feed-audio-skip-outro-secs',
    );
    expect(speedSelect).not.toBeNull();
    expect(introInput).not.toBeNull();
    expect(outroInput).not.toBeNull();
    expect(speedSelect!.value).toBe('');
    expect(introInput!.placeholder).toBe('Use global default (0s)');
    expect(outroInput!.placeholder).toBe('Use global default (0s)');

    // Invalid intro skip (> 600) fails client-side validation
    introInput!.value = '650';
    introInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(introInput!.closest('label')?.textContent).toContain('Modified');

    const saveBtn = findButtonByText(target, 'Save Changes');
    saveBtn.click();
    await flushUi();
    expect(introInput!.getAttribute('aria-invalid')).toBe('true');
    expect(target.querySelector('#feed-settings-error')?.textContent).toContain(
      '0 to 600',
    );
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    const selectOption = (selectEl: HTMLSelectElement, value: string) => {
      for (const option of Array.from(selectEl.querySelectorAll('option'))) {
        if (option.value === value) {
          option.setAttribute('selected', '');
        } else {
          option.removeAttribute('selected');
        }
      }
      selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    };

    // Fix to valid overrides and save
    selectOption(speedSelect!, '1.5');
    introInput!.value = '45';
    introInput!.dispatchEvent(new Event('input', { bubbles: true }));
    outroInput!.value = '30';
    outroInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(introInput!.getAttribute('aria-invalid')).toBeNull();

    saveBtn.click();
    await flushUi();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          audio_playback_rate: 1.5,
          audio_skip_intro_secs: 45,
          audio_skip_outro_secs: 30,
        }),
      }),
    );

    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'reader',
      ['feed-1'],
      expect.objectContaining({
        audioPlaybackRate: 1.5,
        audioSkipIntroSecs: 45,
        audioSkipOutroSecs: 30,
      }),
      { resumed: false },
    );

    // Clear overrides back to defaults and save
    selectOption(speedSelect!, '');
    introInput!.value = '';
    introInput!.dispatchEvent(new Event('input', { bubbles: true }));
    outroInput!.value = '';
    outroInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    saveBtn.click();
    await flushUi();
    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          audio_playback_rate: null,
          audio_skip_intro_secs: null,
          audio_skip_outro_secs: null,
        }),
      }),
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'reader',
      ['feed-1'],
      expect.objectContaining({
        audioPlaybackRate: null,
        audioSkipIntroSecs: null,
        audioSkipOutroSecs: null,
      }),
      { resumed: false },
    );
  });

  it('shows Find replacement feed on gone_410, error_limit, and pre-suspension error blocks, but not on credentials_unreadable, auth_redirect, or duplicate_redirect', async () => {
    const resetMount = async (target: HTMLElement) => {
      if (mountedInstance) {
        await svelteClient.unmount(mountedInstance);
        mountedInstance = null;
      }
      target.innerHTML = '';
    };

    const goneTarget = mountFeedDetail({
      feed: {
        id: 'feed-gone',
        url: 'https://gone.example.com/old.xml',
        site_url: 'https://gone.example.com',
        title: 'Gone Feed',
        enabled: 1,
        error_count: 1,
        poll_suspended_reason: 'gone_410',
      },
    });
    expect(
      Array.from(goneTarget.querySelectorAll('button')).some((b) =>
        b.textContent?.includes('Find replacement feed'),
      ),
    ).toBe(true);
    await resetMount(goneTarget);

    const errorLimitTarget = mountFeedDetail({
      feed: {
        id: 'feed-err-limit',
        url: 'https://err.example.com/old.xml',
        title: 'Error Limit Feed',
        enabled: 1,
        error_count: 10,
        poll_suspended_reason: 'error_limit',
        last_error: 'HTTP 404 Not Found',
      },
    });
    expect(
      Array.from(errorLimitTarget.querySelectorAll('button')).some((b) =>
        b.textContent?.includes('Find replacement feed'),
      ),
    ).toBe(true);
    await resetMount(errorLimitTarget);

    const preSuspensionTarget = mountFeedDetail({
      feed: {
        id: 'feed-pre',
        url: 'https://pre.example.com/old.xml',
        title: 'Pre-suspension Feed',
        enabled: 1,
        error_count: 3,
        last_fetch_status: 'error',
        last_error: 'HTTP 404 Not Found',
      },
    });
    expect(
      Array.from(preSuspensionTarget.querySelectorAll('button')).some((b) =>
        b.textContent?.includes('Find replacement feed'),
      ),
    ).toBe(true);
    await resetMount(preSuspensionTarget);

    for (const reason of [
      'credentials_unreadable',
      'auth_redirect',
      'duplicate_redirect',
    ] as const) {
      const hiddenTarget = mountFeedDetail({
        feed: {
          id: `feed-${reason}`,
          url: 'https://hidden.example.com/rss.xml',
          title: 'Hidden Action Feed',
          enabled: 1,
          error_count: 1,
          poll_suspended_reason: reason,
        },
        redirectTargetUrl:
          reason === 'credentials_unreadable'
            ? null
            : 'https://other.example.com/rss.xml',
      });
      expect(
        Array.from(hiddenTarget.querySelectorAll('button')).some((b) =>
          b.textContent?.includes('Find replacement feed'),
        ),
      ).toBe(false);
      await resetMount(hiddenTarget);
    }
  });

  it('hides Find replacement feed on error, gone_410, and error_limit banners for web_scrape feeds while keeping other controls', async () => {
    const resetMount = async (target: HTMLElement) => {
      if (mountedInstance) {
        await svelteClient.unmount(mountedInstance);
        mountedInstance = null;
      }
      target.innerHTML = '';
    };

    const scrapeGoneTarget = mountFeedDetail({
      feed: {
        id: 'scrape-gone',
        url: 'https://scrape.example.com/releases',
        site_url: 'https://scrape.example.com',
        source_type: 'web_scrape',
        title: 'Scrape Gone',
        enabled: 1,
        error_count: 1,
        poll_suspended_reason: 'gone_410',
      },
    });
    const goneButtons = Array.from(scrapeGoneTarget.querySelectorAll('button'));
    expect(
      goneButtons.some((b) => b.textContent?.includes('Find replacement feed')),
    ).toBe(false);
    expect(
      goneButtons.some((b) => b.textContent?.includes('Update feed URL')),
    ).toBe(true);
    await resetMount(scrapeGoneTarget);

    const scrapeErrorLimitTarget = mountFeedDetail({
      feed: {
        id: 'scrape-err-limit',
        url: 'https://scrape.example.com/releases',
        source_type: 'web_scrape',
        title: 'Scrape Error Limit',
        enabled: 1,
        error_count: 10,
        poll_suspended_reason: 'error_limit',
        last_error: 'Selector matched 0 items',
      },
    });
    const errorLimitButtons = Array.from(
      scrapeErrorLimitTarget.querySelectorAll('button'),
    );
    expect(
      errorLimitButtons.some((b) =>
        b.textContent?.includes('Find replacement feed'),
      ),
    ).toBe(false);
    expect(
      errorLimitButtons.some((b) => b.textContent?.includes('Retry now')),
    ).toBe(true);
    expect(
      errorLimitButtons.some((b) => b.textContent?.includes('Review settings')),
    ).toBe(true);
    await resetMount(scrapeErrorLimitTarget);

    const scrapePreSuspensionTarget = mountFeedDetail({
      feed: {
        id: 'scrape-pre',
        url: 'https://scrape.example.com/releases',
        source_type: 'web_scrape',
        title: 'Scrape Pre-suspension',
        enabled: 1,
        error_count: 3,
        last_fetch_status: 'error',
        last_error: 'Selector matched 0 items',
      },
    });
    expect(
      Array.from(scrapePreSuspensionTarget.querySelectorAll('button')).some(
        (b) => b.textContent?.includes('Find replacement feed'),
      ),
    ).toBe(false);
    await resetMount(scrapePreSuspensionTarget);
  });

  it('disables concurrent banner actions with aria-busy while discovering and prefills Settings on a single replacement candidate without auto-saving', async () => {
    let resolveDiscovery!: (value: Response) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveDiscovery = resolve;
        }),
    );

    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://alpha.example.com/old.xml',
        site_url: 'https://alpha.example.com',
        title: 'Alpha Feed',
        enabled: 1,
        error_count: 10,
        poll_suspended_reason: 'gone_410',
      },
    });

    const findBtn = findButtonByText(target, 'Find replacement feed');
    const updateUrlBtn = findButtonByText(target, 'Update feed URL');
    const pauseBtn = findButtonByText(target, 'Pause feed');

    findBtn.click();
    await flushUi();

    expect(findBtn.getAttribute('aria-busy')).toBe('true');
    expect(findBtn.getAttribute('aria-disabled')).toBe('true');
    expect(updateUrlBtn.getAttribute('aria-disabled')).toBe('true');
    expect(pauseBtn.getAttribute('aria-disabled')).toBe('true');
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1/discover-replacement',
      expect.objectContaining({ method: 'POST', timeoutMs: null }),
    );

    resolveDiscovery(
      Response.json({
        discoveryUrl: 'https://alpha.example.com',
        sourceType: 'rss',
        candidates: [
          {
            url: 'https://alpha.example.com/new-feed.xml',
            title: 'Alpha New Feed',
            format: 'atom',
            type: 'atom',
            alreadySubscribed: false,
          },
        ],
      }),
    );

    await vi.waitFor(() => {
      svelteClient.flushSync();
      const urlInput = target.querySelector<HTMLInputElement>(
        'input[inputmode="url"]',
      );
      expect(urlInput).not.toBeNull();
      expect(urlInput!.value).toBe('https://alpha.example.com/new-feed.xml');
    });

    // Must not auto-save without explicit user confirmation
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
  });

  it('opens the Settings radio picker with already-subscribed streams disabled and the first unsubscribed candidate preselected', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        discoveryUrl: 'https://multi.example.com',
        sourceType: 'rss',
        candidates: [
          {
            url: 'https://multi.example.com/comments.xml',
            title: 'Comments',
            format: 'rss',
            type: 'rss',
            alreadySubscribed: true,
          },
          {
            url: 'https://multi.example.com/posts.xml',
            title: 'All Posts',
            format: 'atom',
            type: 'atom',
            alreadySubscribed: false,
          },
        ],
      }),
    );

    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://multi.example.com/old.xml',
        site_url: 'https://multi.example.com',
        title: 'Multi Feed',
        enabled: 1,
        error_count: 10,
        poll_suspended_reason: 'error_limit',
      },
    });

    const findBtn = findButtonByText(target, 'Find replacement feed');
    findBtn.click();

    await vi.waitFor(() => {
      svelteClient.flushSync();
      const radios = Array.from(
        target.querySelectorAll<HTMLInputElement>(
          'input[name="feed-settings-candidate"]',
        ),
      );
      expect(radios).toHaveLength(2);
      expect(radios[0].disabled).toBe(true);
      expect(radios[1].disabled).toBe(false);
      expect(radios[1].checked).toBe(true);
    });
  });

  it('shows an accessible inline error message in the banner when no replacement feed is found and preserves manual editing', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        discoveryUrl: 'https://dead.example.com',
        sourceType: 'rss',
        candidates: [],
      }),
    );

    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://dead.example.com/old.xml',
        site_url: 'https://dead.example.com',
        title: 'Dead Feed',
        enabled: 1,
        error_count: 10,
        poll_suspended_reason: 'gone_410',
      },
    });

    const findBtn = findButtonByText(target, 'Find replacement feed');
    findBtn.click();

    await vi.waitFor(() => {
      svelteClient.flushSync();
      const alert = target.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert!.textContent).toContain('No replacement feed was found');
    });

    // Manual Update feed URL action still opens Settings
    const updateUrlBtn = findButtonByText(target, 'Update feed URL');
    updateUrlBtn.click();
    await flushUi();
    expect(target.querySelector('input[inputmode="url"]')).not.toBeNull();
  });

  it('edits, saves, and inline-validates mark_read_rules and auto_save_rules in feed settings', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://rules.example.com/rss.xml',
        title: 'Rules Feed',
        enabled: 1,
        error_count: 0,
        block_rules: 'Sponsored',
        keep_rules: '',
        mark_read_rules: 'title:patch notes',
        auto_save_rules: 'tag:security',
      },
    });

    const settingsBtn = findButtonByText(target, 'Settings');
    settingsBtn.click();
    await flushUi();

    const markReadEl = target.querySelector<HTMLTextAreaElement>(
      '#feed-mark-read-rules',
    )!;
    const autoSaveEl = target.querySelector<HTMLTextAreaElement>(
      '#feed-auto-save-rules',
    )!;
    expect(markReadEl.value).toBe('title:patch notes');
    expect(autoSaveEl.value).toBe('tag:security');

    markReadEl.value = 'title:patch notes\ntag:changelog';
    markReadEl.dispatchEvent(new Event('input', { bubbles: true }));
    autoSaveEl.value = 'tag:security\nauthor:Jane Doe';
    autoSaveEl.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        feed: {
          id: 'feed-1',
          url: 'https://rules.example.com/rss.xml',
          title: 'Rules Feed',
          enabled: 1,
          error_count: 0,
          block_rules: 'Sponsored',
          keep_rules: '',
          mark_read_rules: 'title:patch notes\ntag:changelog',
          auto_save_rules: 'tag:security\nauthor:Jane Doe',
        },
      }),
    );

    const saveBtn = findButtonByText(target, 'Save Changes');
    saveBtn.click();

    await vi.waitFor(() => {
      expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/feeds/feed-1',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({
            mark_read_rules: 'title:patch notes\ntag:changelog',
            auto_save_rules: 'tag:security\nauthor:Jane Doe',
          }),
        }),
      );
    });

    // Inline error state for mark_read_rules
    markReadEl.value = 'x'.repeat(20);
    markReadEl.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          error: 'Combined filter rules must be 4000 characters or fewer.',
          field: 'mark_read_rules',
        },
        { status: 400 },
      ),
    );

    saveBtn.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(markReadEl.getAttribute('aria-invalid')).toBe('true');
    });
  });

  it('supports timed snooze presets, displays Snoozed until badge, and clears snooze via Unsnooze now', async () => {
    const patchCalls: Array<Record<string, unknown>> = [];
    let currentSnoozedUntil: number | null = null;
    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url === '/api/feeds/feed-1' && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body ?? '{}')) as Record<
            string,
            unknown
          >;
          patchCalls.push(body);
          if ('snoozed_until' in body) {
            currentSnoozedUntil =
              typeof body.snoozed_until === 'number'
                ? body.snoozed_until
                : null;
          }
          return new Response(
            JSON.stringify({
              feed: {
                id: 'feed-1',
                title: 'Alpha Feed',
                url: 'https://alpha.example.com/rss.xml',
                category: 'Engineering',
                enabled: 1,
                hide_globally: 0,
                snoozed_until: currentSnoozedUntil,
                error_count: 0,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 200 });
      },
    );

    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        title: 'Alpha Feed',
        url: 'https://alpha.example.com/rss.xml',
        category: 'Engineering',
        enabled: 1,
        hide_globally: 0,
        snoozed_until: null,
        error_count: 0,
      },
    });

    expect(target.querySelector('[data-snooze-badge]')).toBeNull();

    // Open settings panel
    const settingsBtn = findButtonByText(target, 'Settings');
    settingsBtn.click();
    await flushUi();

    // Verify all 3 preset buttons exist and Unsnooze now is hidden before snoozing
    const oneDayBtn = target.querySelector(
      'button[aria-label="Snooze feed for 1 day"]',
    ) as HTMLButtonElement | null;
    const oneWeekBtn = target.querySelector(
      'button[aria-label="Snooze feed for 1 week"]',
    ) as HTMLButtonElement | null;
    const oneMonthBtn = target.querySelector(
      'button[aria-label="Snooze feed for 1 month"]',
    ) as HTMLButtonElement | null;
    expect(oneDayBtn).not.toBeNull();
    expect(oneWeekBtn).not.toBeNull();
    expect(oneMonthBtn).not.toBeNull();
    expect(
      Array.from(target.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Unsnooze now'),
      ),
    ).toBeUndefined();

    // Click "1 week" preset
    const beforeClick = Date.now();
    oneWeekBtn!.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      const badge = target.querySelector('[data-snooze-badge]');
      expect(badge).not.toBeNull();
      expect(badge!.textContent).toContain('Snoozed until');
    });
    expect(patchCalls).toHaveLength(1);
    const sentTs = patchCalls[0].snoozed_until as number;
    expect(typeof sentTs).toBe('number');
    expect(sentTs).toBeGreaterThanOrEqual(
      beforeClick + 7 * 24 * 60 * 60 * 1000 - 1000,
    );

    const unsnoozeBtn = findButtonByText(target, 'Unsnooze now');
    unsnoozeBtn.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(patchCalls).toHaveLength(2);
      expect(target.querySelector('[data-snooze-badge]')).toBeNull();
    });
    expect(patchCalls[1]).toEqual({ snoozed_until: null });
  });

  it('reconciles offline cache on snooze/unsnooze and restores keyboard focus when Unsnooze now unmounts', async () => {
    const snoozedUntilResponse = Date.now() + 7 * 24 * 60 * 60 * 1000;
    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url === '/api/feeds/feed-1' && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body ?? '{}')) as Record<
            string,
            unknown
          >;
          const nextSnoozedUntil =
            typeof body.snoozed_until === 'number'
              ? snoozedUntilResponse
              : null;
          return new Response(
            JSON.stringify({
              feed: {
                id: 'feed-1',
                title: 'Alpha Feed',
                url: 'https://alpha.example.com/rss.xml',
                category: 'Engineering',
                enabled: 1,
                hide_globally: 0,
                snoozed_until: nextSnoozedUntil,
                error_count: 0,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 200 });
      },
    );

    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        title: 'Alpha Feed',
        url: 'https://alpha.example.com/rss.xml',
        category: 'Engineering',
        enabled: 1,
        hide_globally: 0,
        snoozed_until: null,
        error_count: 0,
      },
    });

    const settingsBtn = findButtonByText(target, 'Settings');
    settingsBtn.click();
    await flushUi();

    const oneDayBtn = target.querySelector(
      'button[aria-label="Snooze feed for 1 day"]',
    ) as HTMLButtonElement | null;
    const oneWeekBtn = target.querySelector(
      'button[aria-label="Snooze feed for 1 week"]',
    ) as HTMLButtonElement | null;
    expect(oneDayBtn).not.toBeNull();
    expect(oneWeekBtn).not.toBeNull();

    oneWeekBtn!.focus();
    oneWeekBtn!.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(1);
    });
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'reader',
      ['feed-1'],
      {
        type: 'update',
        enabled: true,
        snoozedUntil: snoozedUntilResponse,
      },
      { unsnoozed: false },
    );

    const unsnoozeBtn = findButtonByText(target, 'Unsnooze now');
    unsnoozeBtn.focus();
    expect(document.activeElement).toBe(unsnoozeBtn);
    unsnoozeBtn.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(oneDayBtn);
    });
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'reader',
      ['feed-1'],
      {
        type: 'update',
        enabled: true,
        snoozedUntil: null,
      },
      { unsnoozed: true },
    );
  });

  it('renders Custom HTTP Headers status badges without raw values, supports clear-on-save, and displays unreadable state', async () => {
    const feed = {
      id: 'feed-1',
      title: 'Alpha Feed',
      url: 'https://alpha.example.com/rss.xml',
      category: 'Engineering',
      enabled: 1,
      hide_globally: 0,
      snoozed_until: null,
      error_count: 0,
      has_custom_headers: true,
      custom_headers_unreadable: false,
      custom_header_names: ['Authorization', 'X-API-Key'],
    };
    const target = mountFeedDetail({ feed });

    // Header badge shows count without exposing any raw values
    expect(target.textContent).toContain('Custom Headers (2)');

    const settingsBtn = findButtonByText(target, 'Settings');
    settingsBtn.click();
    await flushUi();

    const textarea = target.querySelector(
      '#feed-settings-custom-headers',
    ) as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    expect(textarea!.value).toBe('');
    expect(target.textContent).toContain('Saved (2): Authorization, X-API-Key');

    const clearBtn = findButtonByText(target, 'Clear headers');
    clearBtn.click();
    await flushUi();
    expect(target.textContent).toContain('Will clear on save');

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          feed: {
            ...feed,
            has_custom_headers: false,
            custom_headers_unreadable: false,
            custom_header_names: [],
          },
          queuedCrawls: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const saveBtn = findButtonByText(target, 'Save Changes');
    saveBtn.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    const [, init] = mocks.fetchWithCsrf.mock.calls[0];
    expect(JSON.parse(String(init.body))).toMatchObject({
      custom_headers: null,
    });
  });

  it('previews draft per-feed filter rules, marks preview stale on edit, handles empty feeds, and surfaces validation errors', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        title: 'Alpha Feed',
        url: 'https://alpha.example.com/rss.xml',
        category: 'Engineering',
        enabled: 1,
        hide_globally: 0,
        snoozed_until: null,
        error_count: 0,
      },
    });

    const settingsBtn = findButtonByText(target, 'Settings');
    settingsBtn.click();
    await flushUi();

    const blockTextarea =
      target.querySelector<HTMLTextAreaElement>('#feed-block-rules')!;
    const testButton = target.querySelector<HTMLButtonElement>(
      '#feed-test-filter-rules-trigger',
    )!;
    expect(blockTextarea).not.toBeNull();
    expect(testButton).not.toBeNull();
    expect(testButton.getAttribute('aria-expanded')).toBe('false');

    blockTextarea.value = 'title:Sponsored';
    blockTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          evaluatedCount: 5,
          articleLimit: 200,
          sampleLimit: 20,
          totalMatched: 1,
          counts: {
            hiddenByBlock: 1,
            hiddenByKeep: 0,
            autoSaved: 0,
            markedRead: 0,
            unchanged: 4,
          },
          samples: [
            {
              articleId: 'art-1',
              title: 'Sponsored release',
              outcome: 'hidden_by_block',
              ruleScope: 'feed',
              matchedRule: 'title:Sponsored',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    testButton.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      const panel = target.querySelector<HTMLElement>(
        '#feed-filter-rules-preview-panel',
      );
      expect(panel?.textContent).toContain('Sponsored release');
    });

    const panel = target.querySelector<HTMLElement>(
      '#feed-filter-rules-preview-panel',
    )!;
    expect(testButton.getAttribute('aria-expanded')).toBe('true');
    expect(panel.textContent).toContain('Hidden (block)');
    expect(panel.textContent).toContain('Feed rule');
    expect(panel.textContent).toContain('title:Sponsored');
    expect(panel.textContent).not.toContain('Preview is outdated');
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1/preview-rules',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          block_rules: 'title:Sponsored',
          keep_rules: '',
          mark_read_rules: '',
          auto_save_rules: '',
          auto_tag_rules: '',
        }),
      }),
    );

    // Editing textarea marks preview stale
    blockTextarea.value = 'title:Sponsored\nauthor:Bot';
    blockTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(panel.textContent).toContain('Preview is outdated');

    // Empty feed response shows clear empty-state message
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          evaluatedCount: 0,
          articleLimit: 200,
          sampleLimit: 20,
          totalMatched: 0,
          counts: {
            hiddenByBlock: 0,
            hiddenByKeep: 0,
            autoSaved: 0,
            markedRead: 0,
            unchanged: 0,
          },
          samples: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    testButton.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(panel.textContent).toContain('no recent stored articles');
    });

    // Validation 400 surfaces field error on block_rules
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'Combined filter rules must be 4000 characters or fewer.',
          field: 'block_rules',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    testButton.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(blockTextarea.getAttribute('aria-invalid')).toBe('true');
      expect(panel.textContent).toContain('4000 characters or fewer');
    });
  });

  it('edits, previews Auto-tagged counts and tag badges, validates, and saves auto_tag_rules in feed settings', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        title: 'Engineering Feed',
        url: 'https://example.com/eng.xml',
        category: 'Engineering',
        enabled: 1,
        hide_globally: 0,
        snoozed_until: null,
        error_count: 0,
        auto_tag_rules: '',
      },
    });

    const settingsBtn = findButtonByText(target, 'Settings');
    settingsBtn.click();
    await flushUi();

    const autoTagTextarea = target.querySelector<HTMLTextAreaElement>(
      '#feed-auto-tag-rules',
    )!;
    expect(autoTagTextarea).toBeTruthy();

    autoTagTextarea.value = 'security <= tag:cve';
    autoTagTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const testButton = target.querySelector<HTMLButtonElement>(
      '#feed-test-filter-rules-trigger',
    )!;
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          evaluatedCount: 4,
          articleLimit: 200,
          sampleLimit: 20,
          totalMatched: 1,
          counts: {
            hiddenByBlock: 0,
            hiddenByKeep: 0,
            autoSaved: 0,
            markedRead: 0,
            autoTagged: 1,
            unchanged: 3,
          },
          samples: [
            {
              articleId: 'art-cve',
              title: 'OpenSSL CVE advisory',
              outcome: 'auto_tagged',
              ruleScope: 'feed',
              matchedRule: 'security <= tag:cve',
              matchedTags: ['security'],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    testButton.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      const panel = target.querySelector<HTMLElement>(
        '#feed-filter-rules-preview-panel',
      );
      expect(panel?.textContent).toContain('OpenSSL CVE advisory');
    });

    const panel = target.querySelector<HTMLElement>(
      '#feed-filter-rules-preview-panel',
    )!;
    expect(panel.textContent).toContain('Auto-tagged');
    expect(panel.textContent).toContain('#security');

    // Validation 400 binds aria-invalid on auto_tag_rules
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'Auto-tag rule on line 1 must use "tag <= pattern" syntax.',
          field: 'auto_tag_rules',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    testButton.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(autoTagTextarea.getAttribute('aria-invalid')).toBe('true');
    });
  });

  it('renders Deduplication Strategy selector, tracks unsaved changes, and saves dedup_strategy', async () => {
    const feed = {
      id: 'feed-1',
      url: 'https://alpha.example.com/rss.xml',
      title: 'Alpha Feed',
      category: 'Engineering',
      enabled: 1,
      hide_globally: 0,
      snoozed_until: null,
      error_count: 0,
      dedup_strategy: 'default',
    };
    const target = mountFeedDetail({ feed });
    await flushUi();

    const settingsBtn = findButtonByText(target, 'Settings');
    settingsBtn.click();
    await flushUi();

    const dedupSelect = target.querySelector<HTMLSelectElement>(
      'select[aria-describedby="feed-dedup-strategy-help"]',
    );
    expect(dedupSelect).not.toBeNull();
    const optionValues = Array.from(
      dedupSelect!.querySelectorAll('option'),
    ).map((opt) => opt.getAttribute('value'));
    expect(optionValues).toEqual(['default', 'url', 'title', 'url_and_title']);

    const helpText = target.querySelector('#feed-dedup-strategy-help');
    expect(helpText?.textContent).toContain('Matches items by GUID');

    // Select 'url' option and dispatch change
    for (const opt of Array.from(dedupSelect!.querySelectorAll('option'))) {
      if (opt.getAttribute('value') === 'url') {
        opt.setAttribute('selected', '');
      } else {
        opt.removeAttribute('selected');
      }
    }
    dedupSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    expect(helpText?.textContent).toContain('ignoring rotated GUIDs');
    const dedupLabel = dedupSelect!.closest('label');
    expect(dedupLabel?.querySelector('[data-dirty-badge]')).not.toBeNull();

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          feed: {
            ...feed,
            dedup_strategy: 'url',
          },
          queuedCrawls: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const saveBtn = findButtonByText(target, 'Save Changes');
    saveBtn.click();

    await vi.waitFor(() => {
      expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/feeds/feed-1',
        expect.objectContaining({
          method: 'PATCH',
        }),
      );
    });
    const patchCall = mocks.fetchWithCsrf.mock.calls.find(
      ([url, init]) => url === '/api/feeds/feed-1' && init?.method === 'PATCH',
    );
    expect(patchCall).toBeDefined();
    expect(JSON.parse(String(patchCall![1]!.body))).toMatchObject({
      dedup_strategy: 'url',
    });
  });

  it('renders Default Sort Override selector, tracks unsaved changes, saves default_sort, and clears back to null', async () => {
    mocks.pageStore.url = new URL('http://localhost/feeds/feed-1');
    mocks.pageStore.data = {
      feedCategories: ['Engineering'],
      userId: 'reader',
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: true,
        defaultArticleSort: 'newest',
        defaultFeedFilter: 'all',
      },
    };
    const feed = {
      id: 'feed-1',
      url: 'https://comic.example.com/rss.xml',
      title: 'Webcomic Feed',
      category: 'Comics',
      enabled: 1,
      hide_globally: 0,
      snoozed_until: null,
      error_count: 0,
      default_sort: null as string | null,
    };
    const target = mountFeedDetail({ feed, sort: 'newest' });
    await flushUi();

    const settingsBtn = findButtonByText(target, 'Settings');
    settingsBtn.click();
    await flushUi();

    const sortSelect =
      target.querySelector<HTMLSelectElement>('#feed-default-sort');
    expect(sortSelect).not.toBeNull();
    const options = Array.from(sortSelect!.querySelectorAll('option'));
    expect(options.map((opt) => opt.getAttribute('value'))).toEqual([
      '',
      'ranked',
      'newest',
      'oldest',
    ]);
    expect(options[0]!.textContent?.trim()).toBe('Use Global Default (Newest)');

    // Select 'oldest' and dispatch change
    for (const opt of options) {
      if (opt.getAttribute('value') === 'oldest') {
        opt.setAttribute('selected', '');
      } else {
        opt.removeAttribute('selected');
      }
    }
    sortSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    const sortLabel = sortSelect!.closest('label');
    expect(sortLabel?.querySelector('[data-dirty-badge]')).not.toBeNull();

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          feed: {
            ...feed,
            default_sort: 'oldest',
          },
          queuedCrawls: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    findButtonByText(target, 'Save Changes').click();
    await vi.waitFor(() => {
      expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/feeds/feed-1',
        expect.objectContaining({ method: 'PATCH' }),
      );
    });
    const firstPatch = mocks.fetchWithCsrf.mock.calls.find(
      ([url, init]) => url === '/api/feeds/feed-1' && init?.method === 'PATCH',
    );
    expect(JSON.parse(String(firstPatch![1]!.body))).toEqual({
      default_sort: 'oldest',
    });
    await flushUi();

    // Effective default sort is now 'oldest'; active sort is 'newest' so Save as default appears
    expect(target.querySelector('[data-save-stream-default]')).not.toBeNull();

    // Revert back to Use Global Default ('') -> sends default_sort: null
    mocks.fetchWithCsrf.mockClear();
    for (const opt of Array.from(sortSelect!.querySelectorAll('option'))) {
      if (opt.getAttribute('value') === '') {
        opt.setAttribute('selected', '');
      } else {
        opt.removeAttribute('selected');
      }
    }
    sortSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          feed: {
            ...feed,
            default_sort: null,
          },
          queuedCrawls: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    findButtonByText(target, 'Save Changes').click();
    await vi.waitFor(() => {
      expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
        '/api/feeds/feed-1',
        expect.objectContaining({ method: 'PATCH' }),
      );
    });
    const clearPatch = mocks.fetchWithCsrf.mock.calls.find(
      ([url, init]) => url === '/api/feeds/feed-1' && init?.method === 'PATCH',
    );
    expect(JSON.parse(String(clearPatch![1]!.body))).toEqual({
      default_sort: null,
    });
  });

  it('marks session expired with actionable feedback on HTTP 401 in handleFollowBlogroll and saveSelectorRules', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://alpha.example.com/rss.xml',
        title: 'Alpha Feed',
        category: 'Engineering',
        enabled: 1,
        error_count: 0,
        blogroll_url: 'https://alpha.example.com/blogroll.opml',
        css_selector: 'article .body',
        fetch_full_text: 1,
      },
      articles: [
        {
          id: 'art-1',
          title: 'Sample article',
          url: 'https://alpha.example.com/post-1',
          published_at: Date.now() - 60_000,
          is_read: false,
          is_saved: false,
          content: '<p>Hello</p>',
          summary: 'Hello',
        },
      ],
    });
    await flushUi();

    const settingsToggle = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Settings'),
    )!;
    settingsToggle.click();
    await flushUi();

    // 1. handleFollowBlogroll HTTP 401
    const followBlogrollBtn = findButtonByText(target, 'Follow blogroll');
    mocks.addToast.mockClear();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Unauthorized' }, { status: 401 }),
    );
    followBlogrollBtn.click();
    await flushUi();

    expect(mocks.addToast).toHaveBeenCalledWith(
      'Session expired — sign in to follow this blogroll.',
      'error',
    );
    expect(mocks.addToast).not.toHaveBeenCalledWith('Unauthorized', 'error');
    expect(target.textContent).toContain('Session expired');

    // 2. saveSelectorRules HTTP 401 inside selector preview drawer
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          ok: true,
          mode: 'selector',
          articleTitle: 'Sample article',
          articleUrl: 'https://alpha.example.com/post-1',
          extractedHtml: '<p>Extracted</p>',
          extractedText: 'Extracted',
          wordCount: 1,
          selectorMatches: 1,
          removedMatches: 0,
          matchCounts: { selector: 1, removed: 0 },
        },
        { status: 200 },
      ),
    );
    const previewBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Preview Selector'),
    )!;
    previewBtn.click();
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Unauthorized' }, { status: 401 }),
    );
    const saveRulesBtn = findButtonByText(target, 'Save Rules');
    saveRulesBtn.click();
    await flushUi();

    const modalAlert = document.getElementById('selector-preview-save-error');
    expect(modalAlert?.textContent?.trim()).toBe(
      'Session expired — sign in to save selector rules.',
    );
  });

  it('renders URL Rewrite Rule input with inline validation and sends url_rewrite_rules on preview and save', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://alpha.example.com/rss.xml',
        title: 'Alpha Feed',
        category: 'Engineering',
        enabled: 1,
        error_count: 0,
        css_selector: 'article .body',
        fetch_full_text: 1,
        url_rewrite_rules: '',
      },
      articles: [
        {
          id: 'art-1',
          title: 'Sample article',
          url: 'https://alpha.example.com/post-1',
          published_at: Date.now() - 60_000,
          is_read: false,
          is_saved: false,
          content: '<p>Hello</p>',
          summary: 'Hello',
        },
      ],
    });
    await flushUi();

    const settingsToggle = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Settings'),
    )!;
    settingsToggle.click();
    await flushUi();

    const rewriteInput = Array.from(target.querySelectorAll('input')).find(
      (el) => (el.placeholder ?? '').includes('text.npr.org'),
    ) as HTMLInputElement | undefined;
    expect(rewriteInput).toBeTruthy();

    // Entering an invalid rule shows inline validation feedback immediately
    rewriteInput!.value = 'bad-rule';
    rewriteInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const inlineAlert = document.getElementById(
      'feed-url-rewrite-rules-inline-error',
    );
    expect(inlineAlert?.textContent).toContain(
      'rewrite("pattern"|"replacement")',
    );

    // Entering a valid rule clears the inline alert and sends it in preview-selector
    const validRule =
      'rewrite("^https://alpha\\\\.example\\\\.com/(.+)$"|"https://text.example.com/$1")';
    rewriteInput!.value = validRule;
    rewriteInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    expect(
      document.getElementById('feed-url-rewrite-rules-inline-error'),
    ).toBeNull();

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          article: {
            id: 'art-1',
            title: 'Sample article',
            url: 'https://text.example.com/post-1',
          },
          title: 'Sample article',
          content: '<p>Rewritten preview body</p>',
          plainTextLength: 22,
          selectorMatches: 0,
          removedMatches: 0,
          matchCounts: { selector: 0, removed: 0 },
          mode: 'readability',
          usedFallback: false,
          finalUrl: 'https://text.example.com/post-1',
        },
        { status: 200 },
      ),
    );
    const previewBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Preview Selector'),
    )!;
    previewBtn.click();
    await flushUi();

    const previewCall = mocks.fetchWithCsrf.mock.calls.find(
      ([url]) => typeof url === 'string' && url.includes('/preview-selector'),
    );
    expect(previewCall).toBeTruthy();
    const previewBody = JSON.parse(String(previewCall?.[1]?.body ?? '{}')) as {
      url_rewrite_rules?: string;
    };
    expect(previewBody.url_rewrite_rules).toBe(validRule);
  });

  it('preserves sanitized feed fields on saveFeedDefaultSort and ignores stale cross-feed completions', async () => {
    const target = document.getElementById('app')!;
    const feedAData = {
      feedId: 'feed-a',
      page: 1,
      totalPages: 1,
      sort: 'oldest' as const,
      articles: [],
      feed: {
        id: 'feed-a',
        url: 'https://a.example.com/rss.xml',
        title: 'Feed A',
        description: 'Sanitized description A',
        site_url: 'https://a.example.com',
        category: 'Tech',
        enabled: 1,
        error_count: 0,
        default_sort: null,
        last_error: 'Sanitized error A',
      },
      fetchLogs: [],
    };
    const feedBData = {
      feedId: 'feed-b',
      page: 1,
      totalPages: 1,
      sort: 'newest' as const,
      articles: [],
      feed: {
        id: 'feed-b',
        url: 'https://b.example.com/rss.xml',
        title: 'Feed B',
        description: 'Sanitized description B',
        site_url: 'https://b.example.com',
        category: 'News',
        enabled: 1,
        error_count: 0,
        default_sort: 'ranked',
        last_error: null,
      },
      fetchLogs: [],
    };

    const hostExports = svelteClient.mount(FeedDetailHostComponent, {
      target,
      props: { initialData: feedAData },
    }) as { setData: (nextData: unknown) => void };
    mountedInstance = hostExports;
    await flushUi();

    // 1. Saving default_sort updates only default_sort and does NOT clobber sanitized description/site_url/last_error
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        feed: {
          id: 'feed-a',
          url: 'https://a.example.com/rss.xml',
          title: 'Feed A',
          description: '<script>alert(1)</script>Raw unsanitized',
          site_url: 'javascript:alert(1)',
          last_error: 'Raw secret token leaked',
          default_sort: 'oldest',
        },
      }),
    );

    const saveDefaultBtn = target.querySelector<HTMLButtonElement>(
      '[data-save-stream-default]',
    );
    expect(saveDefaultBtn).not.toBeNull();
    saveDefaultBtn!.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-a',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ default_sort: 'oldest' }),
      }),
    );
    expect(target.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(target.textContent).toContain('Sanitized description A');
    expect(target.textContent).not.toContain('Raw unsanitized');
    expect(target.textContent).not.toContain('Raw secret token leaked');

    // 2. Stale cross-feed race: start saving default_sort on Feed A, navigate to Feed B before PATCH resolves
    hostExports.setData({
      ...feedAData,
      sort: 'newest' as const,
      feed: { ...feedAData.feed, default_sort: 'oldest' },
    });
    await flushUi();
    mocks.addToast.mockClear();
    mocks.refreshAll.mockClear();

    let resolveRace!: (value: Response) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveRace = resolve;
        }),
    );

    const raceSaveBtn = target.querySelector<HTMLButtonElement>(
      '[data-save-stream-default]',
    );
    expect(raceSaveBtn).not.toBeNull();
    raceSaveBtn!.click();
    await flushUi();

    // Navigate to Feed B while Feed A's PATCH is still in-flight
    hostExports.setData(feedBData);
    await flushUi();

    resolveRace(
      Response.json({
        feed: {
          id: 'feed-a',
          default_sort: 'newest',
        },
      }),
    );
    await flushUi();

    // Feed B must NOT receive Feed A's toast, refreshAll, or mutated default_sort
    expect(mocks.addToast).not.toHaveBeenCalled();
    expect(mocks.refreshAll).not.toHaveBeenCalled();
    // Feed B has sort='newest' and default_sort='ranked', so Save as default must remain visible
    expect(target.querySelector('[data-save-stream-default]')).not.toBeNull();
  });

  it('renders Fetch older posts only when next_page_url is set and enabled, shows busy state, refreshes articles, and hides when archive ends', async () => {
    const target = document.getElementById('app')!;
    const baseData = {
      feedId: 'feed-alpha',
      page: 1,
      totalPages: 1,
      sort: 'newest' as const,
      articles: [],
      feed: {
        id: 'feed-alpha',
        url: 'https://alpha.example.com/feed.xml',
        title: 'Alpha Feed',
        description: 'Alpha description',
        site_url: 'https://alpha.example.com',
        category: 'Tech',
        enabled: 1,
        error_count: 0,
        default_sort: null,
        last_error: null,
        next_page_url: null as string | null,
      },
      fetchLogs: [],
    };
    const withoutCursor = {
      ...baseData,
      feed: {
        ...baseData.feed,
        enabled: 1,
        next_page_url: null,
      },
    };
    const hostExports = svelteClient.mount(FeedDetailHostComponent, {
      target,
      props: { initialData: withoutCursor },
    }) as { setData: (nextData: unknown) => void };
    mountedInstance = hostExports;
    await flushUi();

    const findBackfillButton = () =>
      Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) =>
          btn.textContent?.includes('Fetch older posts') ||
          btn.textContent?.includes('Fetching older posts'),
      ) ?? null;

    // Hidden when next_page_url is null
    expect(findBackfillButton()).toBeNull();

    // Hidden when feed is paused even if next_page_url is set
    hostExports.setData({
      ...baseData,
      feed: {
        ...baseData.feed,
        enabled: 0,
        next_page_url: 'https://alpha.example.com/feed.xml?page=2',
      },
    });
    await flushUi();
    expect(findBackfillButton()).toBeNull();

    // Visible when enabled and next_page_url is set
    hostExports.setData({
      ...baseData,
      feed: {
        ...baseData.feed,
        enabled: 1,
        next_page_url: 'https://alpha.example.com/feed.xml?page=2',
      },
    });
    await flushUi();

    const backfillBtn = findBackfillButton();
    expect(backfillBtn).not.toBeNull();
    expect(backfillBtn!.textContent).toContain('Fetch older posts');

    // Click and verify busy state while request is in flight
    let resolveBackfill!: (value: Response) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveBackfill = resolve;
        }),
    );

    backfillBtn!.click();
    await flushUi();

    const busyBtn = findBackfillButton();
    expect(busyBtn).not.toBeNull();
    expect(busyBtn!.textContent).toContain('Fetching older posts');
    expect(busyBtn!.getAttribute('aria-busy')).toBe('true');
    expect(busyBtn!.getAttribute('aria-disabled')).toBe('true');

    // Resolve with new posts and archive end (nextPageUrl: null) plus autoMarkReadDays notice
    resolveBackfill(
      Response.json({
        ok: true,
        pagesFetched: 2,
        articlesFound: 4,
        articlesNew: 4,
        nextPageUrl: null,
        exhausted: true,
        autoMarkReadDays: 14,
      }),
    );
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      `/api/feeds/${encodeURIComponent(baseData.feedId)}/backfill`,
      expect.objectContaining({ method: 'POST' }),
    );
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenCalledWith(
      expect.stringContaining('Added 4 older posts'),
      'success',
    );
    expect(mocks.addToast).toHaveBeenCalledWith(
      expect.stringContaining('auto-mark-read after 14 days'),
      'success',
    );
    // Button disappears when archive ends
    expect(findBackfillButton()).toBeNull();
  });

  it('hides Fetch older posts on 422 error when server clears nextPageUrl and resets backfilling on feed navigation', async () => {
    const target = document.getElementById('app')!;
    const makeFeedData = (id: string, nextPageUrl: string | null) => ({
      feedId: id,
      page: 1,
      totalPages: 1,
      sort: 'newest' as const,
      articles: [],
      feed: {
        id,
        url: `https://${id}.example.com/feed.xml`,
        title: `Feed ${id}`,
        description: `Description ${id}`,
        site_url: `https://${id}.example.com`,
        category: 'Tech',
        enabled: 1,
        error_count: 0,
        default_sort: null,
        last_error: null,
        next_page_url: nextPageUrl,
      },
      fetchLogs: [],
    });

    const hostExports = svelteClient.mount(FeedDetailHostComponent, {
      target,
      props: {
        initialData: makeFeedData(
          'feed-a',
          'https://feed-a.example.com/feed.xml?page=2',
        ),
      },
    }) as { setData: (nextData: unknown) => void };
    mountedInstance = hostExports;
    await flushUi();

    const findBackfillButton = () =>
      Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) =>
          btn.textContent?.includes('Fetch older posts') ||
          btn.textContent?.includes('Fetching older posts'),
      ) ?? null;

    // 1. Start backfill on feed-a, then navigate to feed-b while in flight
    let resolveFeedA!: (value: Response) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveFeedA = resolve;
        }),
    );

    findBackfillButton()!.click();
    await flushUi();
    expect(findBackfillButton()!.getAttribute('aria-busy')).toBe('true');

    // Navigate to feed-b -> button should reset to idle (not busy)
    hostExports.setData(
      makeFeedData('feed-b', 'https://feed-b.example.com/feed.xml?page=2'),
    );
    await flushUi();

    const feedBButton = findBackfillButton();
    expect(feedBButton).not.toBeNull();
    expect(feedBButton!.getAttribute('aria-busy')).not.toBe('true');
    expect(feedBButton!.textContent).toContain('Fetch older posts');

    // Even when feed-a's stale request finishes with nextPageUrl: null, feed-b must keep its button
    resolveFeedA(
      Response.json(
        {
          error: 'Blocked private network target',
          nextPageUrl: null,
        },
        { status: 422 },
      ),
    );
    await flushUi();
    expect(findBackfillButton()).not.toBeNull();

    // 2. Now click backfill on feed-b and receive a 422 with nextPageUrl: null -> button disappears and error toast shows
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          error: 'Blocked private network target',
          nextPageUrl: null,
        },
        { status: 422 },
      ),
    );
    findBackfillButton()!.click();
    await flushUi();

    expect(mocks.addToast).toHaveBeenCalledWith(
      'Blocked private network target',
      'error',
    );
    expect(findBackfillButton()).toBeNull();
  });

  it('merges a duplicate_redirect feed from the banner confirmation dialog and navigates to the surviving feed', async () => {
    const target = mountFeedDetail({
      feedId: 'feed-dup-src',
      collidingFeed: {
        id: 'feed-surviving',
        title: 'Surviving Dispatch',
        url: 'https://new.example/feed.xml',
      },
      feed: {
        id: 'feed-dup-src',
        title: 'Old Dispatch',
        url: 'https://old.example/feed.xml',
        category: 'News',
        enabled: 1,
        error_count: 1,
        article_count: 12,
        saved_count: 3,
        poll_suspended_reason: 'duplicate_redirect',
        source_metadata: JSON.stringify({
          pendingRedirectUrl: 'https://new.example/feed.xml',
        }),
      },
    });

    const banner = target.querySelector(
      'section[aria-labelledby="feed-redirect-banner-heading"]',
    );
    expect(banner).not.toBeNull();
    const mergeBtn = Array.from(
      banner?.querySelectorAll<HTMLButtonElement>('button') ?? [],
    ).find((btn) => btn.textContent?.trim() === 'Merge into existing feed');
    expect(mergeBtn).toBeDefined();

    mergeBtn!.click();
    await flushUi();

    const dialog = target.querySelector(
      '[role="alertdialog"][aria-labelledby="confirm-banner-feed-merge-heading"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Surviving Dispatch');
    expect(dialog?.textContent).toContain('12 articles (3 saved bookmarks)');

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        sourceFeedId: 'feed-dup-src',
        targetFeedId: 'feed-surviving',
        movedArticles: 9,
        mergedArticles: 3,
        preservedHighlights: 2,
        preservedTags: 4,
        deletedArticleIds: ['art-dup-1', 'art-dup-2', 'art-dup-3'],
      }),
    );

    const confirmBtn = Array.from(
      dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [],
    ).find((btn) => btn.textContent?.trim() === 'Confirm merge');
    expect(confirmBtn).toBeDefined();

    confirmBtn!.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-dup-src/merge',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ targetFeedId: 'feed-surviving' }),
      }),
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'reader',
      ['feed-dup-src'],
      {
        type: 'merge',
        targetFeedId: 'feed-surviving',
        targetFeedTitle: 'Surviving Dispatch',
        deletedArticleIds: ['art-dup-1', 'art-dup-2', 'art-dup-3'],
      },
    );
    expect(mocks.goto).toHaveBeenCalledWith('/feeds/feed-surviving');
    expect(mocks.refreshAll).toHaveBeenCalled();
  });

  it('merges a feed from the feed settings maintenance selector and confirmation dialog', async () => {
    const target = mountFeedDetail({
      feedId: 'feed-manual-src',
      mergeTargetFeeds: [
        {
          id: 'feed-target-a',
          title: 'Alpha News',
          url: 'https://alpha.example/rss.xml',
          category: 'Tech',
        },
        {
          id: 'feed-target-b',
          title: 'Beta News',
          url: 'https://beta.example/rss.xml',
          category: 'News',
        },
      ],
      feed: {
        id: 'feed-manual-src',
        title: 'Redundant News',
        url: 'https://redundant.example/rss.xml',
        category: 'News',
        enabled: 1,
        error_count: 0,
        article_count: 5,
        saved_count: 1,
      },
    });

    // Open Feed Settings panel
    findButtonByText(target, 'Settings').click();
    await flushUi();

    const mergeFeedBtn = findButtonByText(target, 'Merge Feed');
    mergeFeedBtn.click();
    await flushUi();

    const dialog = target.querySelector(
      '[role="alertdialog"][aria-labelledby="confirm-feed-merge-heading"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('5 articles (1 saved bookmark)');

    const select = dialog?.querySelector<HTMLSelectElement>(
      '#merge-target-feed-select',
    );
    expect(select).not.toBeNull();
    expect(select?.value).toBe('feed-target-a');

    // Select Beta News
    for (const opt of Array.from(select!.querySelectorAll('option'))) {
      const match = opt.getAttribute('value') === 'feed-target-b';
      (opt as HTMLOptionElement).selected = match;
      if (match) {
        opt.setAttribute('selected', '');
      } else {
        opt.removeAttribute('selected');
      }
    }
    select!.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();
    expect(dialog?.textContent).toContain('Beta News');

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        sourceFeedId: 'feed-manual-src',
        targetFeedId: 'feed-target-b',
        movedArticles: 4,
        mergedArticles: 1,
        preservedHighlights: 0,
        preservedTags: 1,
        deletedArticleIds: ['art-dup-b'],
      }),
    );

    const confirmBtn = Array.from(
      dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [],
    ).find((btn) => btn.textContent?.trim() === 'Confirm merge');
    expect(confirmBtn).toBeDefined();

    confirmBtn!.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-manual-src/merge',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ targetFeedId: 'feed-target-b' }),
      }),
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'reader',
      ['feed-manual-src'],
      {
        type: 'merge',
        targetFeedId: 'feed-target-b',
        targetFeedTitle: 'Beta News',
        targetFeedCategory: 'News',
        deletedArticleIds: ['art-dup-b'],
      },
    );
    expect(mocks.goto).toHaveBeenCalledWith('/feeds/feed-target-b');
    expect(mocks.refreshAll).toHaveBeenCalled();
  });

  it('displays 30-day per-feed rule hit counts, enforces save-before-apply guard, confirms retroactive apply, and supports inline Undo', async () => {
    const lastMatchedTs = Date.UTC(2026, 11, 21, 9, 0, 0);
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        title: 'Alpha Feed',
        url: 'https://alpha.example.com/rss.xml',
        category: 'Engineering',
        enabled: 1,
        hide_globally: 0,
        snoozed_until: null,
        error_count: 0,
        block_rules: 'title:Sponsored',
        auto_tag_rules: 'security <= tag:cve',
      },
      feedFilterRuleStats: {
        windowDays: 30,
        block: [
          {
            rule: 'title:Sponsored',
            hits: 2,
            lastMatchedAt: lastMatchedTs,
          },
        ],
        keep: [],
        markRead: [],
        autoSave: [],
        autoTag: [
          {
            rule: 'security <= tag:cve',
            hits: 0,
            lastMatchedAt: null,
          },
        ],
      },
    } as never);

    // Open feed settings panel
    const settingsBtn = findButtonByText(target, 'Settings');
    settingsBtn.click();
    await flushUi();

    // Verify 30-day hit counts render inline
    expect(
      target.querySelector('[data-rule-stat-item="title:Sponsored"]')
        ?.textContent,
    ).toContain('2 hits');
    expect(
      target.querySelector('[data-rule-stat-item="security <= tag:cve"]')
        ?.textContent,
    ).toContain('0 hits');

    // Run Test rules with unreadPreview
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        evaluatedCount: 6,
        articleLimit: 200,
        sampleLimit: 20,
        totalMatched: 2,
        counts: {
          hiddenByBlock: 1,
          hiddenByKeep: 0,
          autoSaved: 0,
          markedRead: 0,
          autoTagged: 1,
          unchanged: 4,
        },
        samples: [],
        unreadPreview: {
          evaluatedCount: 5,
          articleLimit: 1000,
          matchedCount: 2,
          counts: {
            hiddenByBlock: 1,
            hiddenByKeep: 0,
            autoSaved: 0,
            markedRead: 0,
            autoTagged: 1,
            unchanged: 3,
          },
        },
      }),
    );

    const testBtn = target.querySelector<HTMLButtonElement>(
      '#feed-test-filter-rules-trigger',
    )!;
    testBtn.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(
        target.querySelector('[data-apply-filter-rules-trigger]'),
      ).not.toBeNull();
    });

    const applyBtn = target.querySelector<HTMLButtonElement>(
      '[data-apply-filter-rules-trigger]',
    )!;
    expect(applyBtn.disabled).toBe(false);

    // Click Apply -> confirmation box shows scope 'this feed' and count 2, and moves focus to Confirm
    applyBtn.focus();
    applyBtn.click();
    await flushUi();
    const confirmBox = target.querySelector('[data-apply-confirm-box]');
    expect(confirmBox?.textContent).toContain('this feed');
    expect(confirmBox?.textContent).toContain('2');
    expect(dom.document.activeElement).toBe(
      target.querySelector('[data-confirm-apply-filter-rules]'),
    );

    // Click Cancel -> confirmation closes and focus restores to Apply trigger
    target
      .querySelector<HTMLButtonElement>('[data-cancel-apply-filter-rules]')!
      .click();
    await flushUi();
    expect(target.querySelector('[data-apply-confirm-box]')).toBeNull();
    expect(dom.document.activeElement).toBe(
      target.querySelector('[data-apply-filter-rules-trigger]'),
    );

    // Re-open confirmation -> focus moves to Confirm button again
    target
      .querySelector<HTMLButtonElement>('[data-apply-filter-rules-trigger]')!
      .click();
    await flushUi();
    expect(dom.document.activeElement).toBe(
      target.querySelector('[data-confirm-apply-filter-rules]'),
    );

    // Confirm apply -> POST /api/feeds/feed-1/apply-rules
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        runId: 'run-feed-1',
        scope: 'feed',
        evaluatedCount: 5,
        articleLimit: 1000,
        affectedCount: 2,
        counts: {
          hiddenByBlock: 1,
          hiddenByKeep: 0,
          autoSaved: 0,
          markedRead: 0,
          autoTagged: 1,
          unchanged: 3,
        },
        affectedArticleIds: ['a1', 'a2'],
        stats: {
          windowDays: 30,
          block: [
            {
              rule: 'title:Sponsored',
              hits: 3,
              lastMatchedAt: lastMatchedTs + 2000,
            },
          ],
          keep: [],
          markRead: [],
          autoSave: [],
          autoTag: [
            {
              rule: 'security <= tag:cve',
              hits: 1,
              lastMatchedAt: lastMatchedTs + 2000,
            },
          ],
        },
      }),
    );

    target
      .querySelector<HTMLButtonElement>('[data-confirm-apply-filter-rules]')!
      .click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(target.querySelector('[data-apply-result-banner]')).not.toBeNull();
      expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    });
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1/apply-rules',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(mocks.refreshCachedSnapshot).toHaveBeenCalledTimes(1);
    expect(mocks.refreshCachedSnapshot).toHaveBeenCalledWith('reader', {
      force: true,
    });
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(dom.document.activeElement).toBe(
      target.querySelector('[data-undo-apply-filter-rules]'),
    );
    expect(
      target.querySelector('[data-rule-stat-item="title:Sponsored"]')
        ?.textContent,
    ).toContain('3 hits');

    // Click Undo -> DELETE /api/feeds/feed-1/apply-rules
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        runId: 'run-feed-1',
        revertedCount: 2,
        skippedCount: 0,
        reverted: { unhidden: 1, unsaved: 0, unread: 0, untagged: 1 },
        stats: {
          windowDays: 30,
          block: [
            {
              rule: 'title:Sponsored',
              hits: 2,
              lastMatchedAt: lastMatchedTs,
            },
          ],
          keep: [],
          markRead: [],
          autoSave: [],
          autoTag: [
            {
              rule: 'security <= tag:cve',
              hits: 0,
              lastMatchedAt: null,
            },
          ],
        },
      }),
    );

    target
      .querySelector<HTMLButtonElement>('[data-undo-apply-filter-rules]')!
      .click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(target.querySelector('[data-undo-result-banner]')).not.toBeNull();
      expect(mocks.refreshAll).toHaveBeenCalledTimes(2);
    });
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1/apply-rules',
      expect.objectContaining({
        method: 'DELETE',
        body: JSON.stringify({ runId: 'run-feed-1' }),
      }),
    );
    expect(mocks.refreshCachedSnapshot).toHaveBeenCalledTimes(2);
    expect(mocks.refreshCachedSnapshot).toHaveBeenLastCalledWith('reader', {
      force: true,
    });
    expect(mocks.refreshAll).toHaveBeenCalledTimes(2);
    expect(dom.document.activeElement).toBe(
      target.querySelector('[data-undo-result-banner]'),
    );
    expect(
      target.querySelector('[data-rule-stat-item="title:Sponsored"]')
        ?.textContent,
    ).toContain('2 hits');
  });

  it('skips post-apply refresh when zero articles are affected, focuses result banner fallback, and isolates refresh failures', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        title: 'Alpha Feed',
        url: 'https://alpha.example.com/rss.xml',
        category: 'Engineering',
        enabled: 1,
        hide_globally: 0,
        snoozed_until: null,
        error_count: 0,
        block_rules: 'title:Sponsored',
      },
    } as never);

    findButtonByText(target, 'Settings').click();
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        evaluatedCount: 4,
        articleLimit: 200,
        sampleLimit: 20,
        totalMatched: 1,
        counts: {
          hiddenByBlock: 1,
          hiddenByKeep: 0,
          autoSaved: 0,
          markedRead: 0,
          autoTagged: 0,
          unchanged: 3,
        },
        samples: [],
        unreadPreview: {
          evaluatedCount: 4,
          articleLimit: 1000,
          matchedCount: 1,
          counts: {
            hiddenByBlock: 1,
            hiddenByKeep: 0,
            autoSaved: 0,
            markedRead: 0,
            autoTagged: 0,
            unchanged: 3,
          },
        },
      }),
    );

    target
      .querySelector<HTMLButtonElement>('#feed-test-filter-rules-trigger')!
      .click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(
        target.querySelector('[data-apply-filter-rules-trigger]'),
      ).not.toBeNull();
    });

    // 1. affectedCount === 0: skip refreshCachedSnapshot & refreshAll, focus result banner fallback
    target
      .querySelector<HTMLButtonElement>('[data-apply-filter-rules-trigger]')!
      .click();
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        runId: 'run-zero',
        scope: 'feed',
        evaluatedCount: 4,
        articleLimit: 1000,
        affectedCount: 0,
        counts: {
          hiddenByBlock: 0,
          hiddenByKeep: 0,
          autoSaved: 0,
          markedRead: 0,
          autoTagged: 0,
          unchanged: 4,
        },
        affectedArticleIds: [],
      }),
    );

    target
      .querySelector<HTMLButtonElement>('[data-confirm-apply-filter-rules]')!
      .click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(target.querySelector('[data-apply-result-banner]')).not.toBeNull();
    });
    await flushUi();

    expect(mocks.refreshCachedSnapshot).not.toHaveBeenCalled();
    expect(mocks.refreshAll).not.toHaveBeenCalled();
    expect(target.querySelector('[data-undo-apply-filter-rules]')).toBeNull();
    const zeroBanner = target.querySelector('[data-apply-result-banner]');
    expect(zeroBanner?.getAttribute('tabindex')).toBe('-1');
    expect(dom.document.activeElement).toBe(zeroBanner);

    // 2. Refresh failures on apply & undo are isolated and preserve inline banners
    mocks.refreshCachedSnapshot.mockRejectedValue(new Error('offline db busy'));
    mocks.refreshAll.mockRejectedValue(new Error('transient refresh error'));

    target
      .querySelector<HTMLButtonElement>('[data-apply-filter-rules-trigger]')!
      .click();
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        runId: 'run-fail-refresh',
        scope: 'feed',
        evaluatedCount: 4,
        articleLimit: 1000,
        affectedCount: 1,
        counts: {
          hiddenByBlock: 1,
          hiddenByKeep: 0,
          autoSaved: 0,
          markedRead: 0,
          autoTagged: 0,
          unchanged: 3,
        },
        affectedArticleIds: ['a1'],
      }),
    );

    target
      .querySelector<HTMLButtonElement>('[data-confirm-apply-filter-rules]')!
      .click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    });
    await flushUi();

    expect(mocks.refreshCachedSnapshot).toHaveBeenCalledTimes(1);
    expect(target.querySelector('[data-apply-result-banner]')).not.toBeNull();
    expect(
      target.querySelector('#feed-filter-rules-preview-panel [role="alert"]'),
    ).toBeNull();
    expect(dom.document.activeElement).toBe(
      target.querySelector('[data-undo-apply-filter-rules]'),
    );

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        runId: 'run-fail-refresh',
        revertedCount: 1,
        skippedCount: 0,
        reverted: { unhidden: 1, unsaved: 0, unread: 0, untagged: 0 },
      }),
    );

    target
      .querySelector<HTMLButtonElement>('[data-undo-apply-filter-rules]')!
      .click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(mocks.refreshAll).toHaveBeenCalledTimes(2);
    });
    await flushUi();

    expect(mocks.refreshCachedSnapshot).toHaveBeenCalledTimes(2);
    expect(target.querySelector('[data-undo-result-banner]')).not.toBeNull();
    expect(
      target.querySelector('#feed-filter-rules-preview-panel [role="alert"]'),
    ).toBeNull();
    expect(dom.document.activeElement).toBe(
      target.querySelector('[data-undo-result-banner]'),
    );
  });
});
