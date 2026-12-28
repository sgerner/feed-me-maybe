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
import { isBrokenThumbnailElement } from '#lib/client/article-card.ts';
import FeedIconComponent from '#lib/components/FeedIcon.svelte';
import {
  buildOpmlExportHref,
  formatSavedBookmarkDeleteWarning,
  isErroredFeed,
  resolveFeedDisplayStatus,
} from '#lib/feeds.ts';
import { hasSyntheticOfflineFallback } from '#lib/offline/state.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import {
  hasShortcutModifiers,
  isEditableTarget,
  isModalTargetOrOpen,
} from '#lib/utils/keyboard-shortcuts.ts';
import {
  applyFeedStateMutationToFeeds,
  completeFeedStateMutation,
  emitFeedStateMutation,
  previewClearCategorySavedSearches,
  removeSidebarCategory,
  renameSidebarCategory,
  SHELL_FEED_STATE_CONTEXT_KEY,
} from '#lib/utils/sidebar-state.ts';
import FeedsPageComponent from './+page.svelte';

vi.mock('svelte/transition', () => ({
  fade: () => ({ duration: 0 }),
  fly: () => ({ duration: 0 }),
}));

vi.mock('$app/state', () => ({
  page: { data: { userId: 'admin' } },
}));

vi.mock('$app/navigation', () => ({
  refreshAll: (...args: unknown[]) =>
    globalThis.__feedsPageTestMocks?.refreshAll(...args),
}));

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: (...args: unknown[]) =>
    globalThis.__feedsPageTestMocks?.fetchWithCsrf(...args),
}));

vi.mock('#lib/feeds.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/feeds.ts')>();
  return {
    ...actual,
    importOpmlWithToasts: (...args: unknown[]) =>
      globalThis.__feedsPageTestMocks?.importOpmlWithToasts(...args),
    importOpmlUrlWithToasts: (...args: unknown[]) =>
      globalThis.__feedsPageTestMocks?.importOpmlUrlWithToasts(...args),
    cancelFeedSync: (...args: unknown[]) =>
      globalThis.__feedsPageTestMocks?.cancelFeedSync(...args),
    retryFailedCrawls: (...args: unknown[]) =>
      globalThis.__feedsPageTestMocks?.retryFailedCrawls(...args),
    syncFeed: (...args: unknown[]) =>
      globalThis.__feedsPageTestMocks?.syncFeed(...args),
    syncFeeds: (...args: unknown[]) =>
      globalThis.__feedsPageTestMocks?.syncFeeds(...args),
  };
});

vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    getCachedArticles: (...args: unknown[]) =>
      globalThis.__feedsPageTestMocks?.getCachedArticles(...args),
    getCachedLayoutFeedSummary: (...args: unknown[]) =>
      globalThis.__feedsPageTestMocks?.getCachedLayoutFeedSummary(...args),
    hasSyntheticOfflineFallback: (
      ...args: Parameters<typeof actual.hasSyntheticOfflineFallback>
    ) =>
      globalThis.__feedsPageTestMocks?.hasSyntheticOfflineFallback(...args) ??
      actual.hasSyntheticOfflineFallback(...args),
    syncOfflineFeedAction: (...args: unknown[]) =>
      globalThis.__feedsPageTestMocks?.syncOfflineFeedAction(...args),
  };
});

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: (...args: unknown[]) =>
    globalThis.__feedsPageTestMocks?.addToast(...args),
}));

vi.mock('#lib/utils/sidebar-state.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/utils/sidebar-state.ts')>();
  return {
    ...actual,
    removeSidebarCategory: (
      ...args: Parameters<typeof actual.removeSidebarCategory>
    ) =>
      globalThis.__feedsPageTestMocks?.removeSidebarCategory(...args) ??
      actual.removeSidebarCategory(...args),
    renameSidebarCategory: (
      ...args: Parameters<typeof actual.renameSidebarCategory>
    ) =>
      globalThis.__feedsPageTestMocks?.renameSidebarCategory(...args) ??
      actual.renameSidebarCategory(...args),
    applyFeedStateMutationToFeeds: (
      ...args: Parameters<typeof actual.applyFeedStateMutationToFeeds>
    ) =>
      globalThis.__feedsPageTestMocks?.applyFeedStateMutationToFeeds(...args) ??
      actual.applyFeedStateMutationToFeeds(...args),
    completeFeedStateMutation: (
      ...args: Parameters<typeof actual.completeFeedStateMutation>
    ) =>
      globalThis.__feedsPageTestMocks?.completeFeedStateMutation(...args) ??
      actual.completeFeedStateMutation(...args),
    emitFeedStateMutation: (
      ...args: Parameters<typeof actual.emitFeedStateMutation>
    ) =>
      globalThis.__feedsPageTestMocks?.emitFeedStateMutation(...args) ??
      actual.emitFeedStateMutation(...args),
    previewClearCategorySavedSearches: (
      ...args: Parameters<typeof actual.previewClearCategorySavedSearches>
    ) =>
      globalThis.__feedsPageTestMocks?.previewClearCategorySavedSearches(
        ...args,
      ) ?? actual.previewClearCategorySavedSearches(...args),
  };
});

type TestFeed = {
  id: string;
  url: string;
  title?: string | null;
  category?: string | null;
  icon_url?: string | null;
  enabled: boolean | number;
  error_count: number;
  poll_suspended_reason?: string | null;
  last_http_status?: number | null;
  redirected_from_url?: string | null;
  last_fetch_status?: string | null;
  last_fetch_at?: number | null;
  last_error?: string | null;
  health_status?: string;
  health_stale?: boolean;
  crawl_failure_count?: number;
  last_crawl_error?: string | null;
  unread_count: number;
  saved_count?: number;
  visible_count: number;
  auth_password_unreadable?: boolean;
  cookie_header_unreadable?: boolean;
  total_items?: number;
  last_published_at?: number | null;
  last_activity_at?: number | null;
  last_activity_undated?: boolean;
  posts_30d?: number;
  tracked_30d?: number;
  posts_per_week?: number;
  read_count_30d?: number;
  read_rate_30d?: number | null;
  hidden_count_30d?: number;
  hidden_rate_30d?: number;
  is_dormant?: boolean;
  effective_poll_interval_mins?: number;
  quiet_backoff_multiplier?: number;
};

type FeedsPageMocks = {
  refreshAll: Mock<(...args: any[]) => any>;
  fetchWithCsrf: Mock<(...args: any[]) => any>;
  importOpmlWithToasts: Mock<(...args: any[]) => any>;
  importOpmlUrlWithToasts: Mock<(...args: any[]) => any>;
  buildOpmlExportHref: typeof buildOpmlExportHref;
  cancelFeedSync: Mock<(...args: any[]) => any>;
  retryFailedCrawls: Mock<(...args: any[]) => any>;
  syncFeed: Mock<(...args: any[]) => any>;
  syncFeeds: Mock<(...args: any[]) => any>;
  getCachedArticles: Mock<(...args: any[]) => any>;
  getCachedLayoutFeedSummary: Mock<(...args: any[]) => any>;
  hasSyntheticOfflineFallback: typeof hasSyntheticOfflineFallback;
  syncOfflineFeedAction: Mock<(...args: any[]) => any>;
  addToast: Mock<(...args: any[]) => any>;
  openAddFeed: Mock<(...args: any[]) => any>;
  hasShortcutModifiers: typeof hasShortcutModifiers;
  isEditableTarget: typeof isEditableTarget;
  isModalTargetOrOpen: typeof isModalTargetOrOpen;
  isBrokenThumbnailElement: typeof isBrokenThumbnailElement;
  formatSavedBookmarkDeleteWarning: typeof formatSavedBookmarkDeleteWarning;
  isErroredFeed: typeof isErroredFeed;
  resolveFeedDisplayStatus: typeof resolveFeedDisplayStatus;
  removeSidebarCategory: typeof removeSidebarCategory;
  renameSidebarCategory: typeof renameSidebarCategory;
  applyFeedStateMutationToFeeds: typeof applyFeedStateMutationToFeeds;
  completeFeedStateMutation: typeof completeFeedStateMutation;
  emitFeedStateMutation: typeof emitFeedStateMutation;
  previewClearCategorySavedSearches: typeof previewClearCategorySavedSearches;
};

declare global {
  var __feedsPageTestMocks: FeedsPageMocks | undefined;
}

const svelteClient = { mount, unmount, flushSync, tick };
let resetActiveElement: () => void = () => {};

function createDomEnvironment() {
  const dom = parseHTML(
    '<!doctype html><html><head></head><body><div id="app"></div></body></html>',
  );
  let activeEl: Element | null = dom.document.body;

  resetActiveElement = () => {
    activeEl = dom.document.body;
  };

  // Svelte 5 caches firstChild/nextSibling getters from Node.prototype, while
  // linkedom defines them on ParentNode/ChildNode subclasses.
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

  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };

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

  dom.HTMLElement.prototype.click = function (this: HTMLElement) {
    const isDisabled =
      (this as unknown as { disabled?: boolean }).disabled === true ||
      this.hasAttribute('disabled');
    if (isDisabled || !this.isConnected) return;

    const clickEvent = new dom.Event('click', {
      bubbles: true,
      cancelable: true,
    }) as MouseEvent;
    Object.assign(clickEvent, { button: 0 });
    this.dispatchEvent(clickEvent);

    if (
      !clickEvent.defaultPrevented &&
      this.tagName.toUpperCase() === 'BUTTON' &&
      (this.getAttribute('type') ?? 'submit').toLowerCase() === 'submit'
    ) {
      const form = this.closest('form');
      if (form) {
        const submitEvent = new dom.Event('submit', {
          bubbles: true,
          cancelable: true,
        });
        Object.assign(submitEvent, { submitter: this });
        form.dispatchEvent(submitEvent);
      }
    }
  };

  // linkedom invokes bubbling listeners with `this` set to event.target rather
  // than the registered EventTarget, whereas Svelte 5's delegated listener
  // reads `this` as the delegation root.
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

function sampleFeeds(
  overrides: Array<Partial<TestFeed> & Pick<TestFeed, 'id' | 'url'>> = [],
): TestFeed[] {
  const defaults: TestFeed[] = [
    {
      id: 'feed-1',
      url: 'https://alpha.example.com/rss.xml',
      title: 'Alpha News',
      category: 'Tech',
      enabled: 1,
      error_count: 0,
      health_status: 'healthy',
      unread_count: 4,
      saved_count: 0,
      visible_count: 10,
    },
    {
      id: 'feed-2',
      url: 'https://beta.example.com/feed.xml',
      title: 'Beta Dispatch',
      category: 'Tech',
      enabled: 1,
      error_count: 0,
      health_status: 'healthy',
      unread_count: 2,
      saved_count: 3,
      visible_count: 8,
    },
  ];

  if (overrides.length === 0) return defaults;
  return overrides.map((item, idx) => ({
    id: item.id,
    url: item.url,
    title: item.title ?? `Feed ${idx + 1}`,
    category: item.category === undefined ? 'Tech' : item.category,
    icon_url: item.icon_url ?? null,
    enabled: item.enabled ?? 1,
    error_count: item.error_count ?? 0,
    last_fetch_status: item.last_fetch_status ?? null,
    last_fetch_at: item.last_fetch_at ?? null,
    last_error: item.last_error ?? null,
    poll_suspended_reason: item.poll_suspended_reason ?? null,
    last_http_status: item.last_http_status ?? null,
    redirected_from_url: item.redirected_from_url ?? null,
    crawl_failure_count: item.crawl_failure_count ?? 0,
    last_crawl_error: item.last_crawl_error ?? null,
    health_status: item.health_status ?? 'healthy',
    unread_count: item.unread_count ?? 1,
    saved_count: item.saved_count ?? 0,
    visible_count: item.visible_count ?? 5,
    ...(item.auth_password_unreadable !== undefined
      ? { auth_password_unreadable: item.auth_password_unreadable }
      : {}),
    ...(item.cookie_header_unreadable !== undefined
      ? { cookie_header_unreadable: item.cookie_header_unreadable }
      : {}),
    ...(item.total_items !== undefined
      ? { total_items: item.total_items }
      : {}),
    ...(item.last_published_at !== undefined
      ? { last_published_at: item.last_published_at }
      : {}),
    ...(item.last_activity_at !== undefined
      ? { last_activity_at: item.last_activity_at }
      : {}),
    ...(item.last_activity_undated !== undefined
      ? { last_activity_undated: item.last_activity_undated }
      : {}),
    ...(item.posts_30d !== undefined ? { posts_30d: item.posts_30d } : {}),
    ...(item.tracked_30d !== undefined
      ? { tracked_30d: item.tracked_30d }
      : {}),
    ...(item.posts_per_week !== undefined
      ? { posts_per_week: item.posts_per_week }
      : {}),
    ...(item.read_count_30d !== undefined
      ? { read_count_30d: item.read_count_30d }
      : {}),
    ...(item.read_rate_30d !== undefined
      ? { read_rate_30d: item.read_rate_30d }
      : {}),
    ...(item.hidden_count_30d !== undefined
      ? { hidden_count_30d: item.hidden_count_30d }
      : {}),
    ...(item.hidden_rate_30d !== undefined
      ? { hidden_rate_30d: item.hidden_rate_30d }
      : {}),
    ...(item.is_dormant !== undefined ? { is_dormant: item.is_dormant } : {}),
    ...(item.effective_poll_interval_mins !== undefined
      ? { effective_poll_interval_mins: item.effective_poll_interval_mins }
      : {}),
    ...(item.quiet_backoff_multiplier !== undefined
      ? { quiet_backoff_multiplier: item.quiet_backoff_multiplier }
      : {}),
  }));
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

function toggleCheckbox(input: HTMLInputElement, checked: boolean) {
  input.checked = checked;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function setInputValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatchEnterSubmit(input: HTMLElement) {
  const keydownEvent = new Event('keydown', {
    bubbles: true,
    cancelable: true,
  }) as KeyboardEvent;
  Object.assign(keydownEvent, {
    key: 'Enter',
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    isComposing: false,
    repeat: false,
  });
  input.dispatchEvent(keydownEvent);
  if (!keydownEvent.defaultPrevented) {
    const form = input.closest('form');
    if (form) {
      const submitEvent = new Event('submit', {
        bubbles: true,
        cancelable: true,
      });
      Object.assign(submitEvent, {
        submitter: form.querySelector('button[type="submit"]'),
      });
      form.dispatchEvent(submitEvent);
    }
  }
  return keydownEvent;
}

function dispatchEscape(
  target: EventTarget = document.activeElement ?? document.body,
  extra: Partial<{
    ctrlKey: boolean;
    altKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
  }> = {},
) {
  const event = new Event('keydown', {
    bubbles: true,
    cancelable: true,
  }) as KeyboardEvent;
  Object.assign(event, {
    key: 'Escape',
    shiftKey: extra.shiftKey ?? false,
    ctrlKey: extra.ctrlKey ?? false,
    altKey: extra.altKey ?? false,
    metaKey: extra.metaKey ?? false,
    isComposing: false,
    repeat: false,
  });
  target.dispatchEvent(event);
  return event;
}

describe('feeds page batch delete alertdialog accessibility', () => {
  let dom: ReturnType<typeof parseHTML>;
  let mountedInstance: Record<string, unknown> | null = null;
  let mocks: FeedsPageMocks;

  beforeAll(() => {
    dom = createDomEnvironment();
    stubDomGlobals(dom);
  });

  afterAll(() => {
    globalThis.__feedsPageTestMocks = undefined;
    vi.unstubAllGlobals();
  });

  beforeEach(async () => {
    stubDomGlobals(dom);
    dom.document.head.innerHTML = '';
    dom.document.body.innerHTML = '<div id="app"></div>';
    resetActiveElement();
    const actualSidebarState = await vi.importActual<
      typeof import('#lib/utils/sidebar-state.ts')
    >('#lib/utils/sidebar-state.ts');
    mocks = {
      refreshAll: vi.fn().mockResolvedValue(undefined),
      fetchWithCsrf: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ updated: 1 }),
      }),
      importOpmlWithToasts: vi.fn(),
      importOpmlUrlWithToasts: vi.fn().mockResolvedValue(undefined),
      buildOpmlExportHref,
      cancelFeedSync: vi.fn(),
      retryFailedCrawls: vi.fn().mockResolvedValue(true),
      syncFeed: vi.fn().mockResolvedValue('synced'),
      syncFeeds: vi.fn().mockResolvedValue(true),
      getCachedArticles: vi.fn().mockResolvedValue([]),
      getCachedLayoutFeedSummary: vi.fn().mockResolvedValue(null),
      hasSyntheticOfflineFallback,
      syncOfflineFeedAction: vi.fn().mockResolvedValue(undefined),
      addToast: vi.fn(),
      openAddFeed: vi.fn(),
      hasShortcutModifiers,
      isEditableTarget,
      isModalTargetOrOpen,
      isBrokenThumbnailElement,
      formatSavedBookmarkDeleteWarning,
      isErroredFeed,
      resolveFeedDisplayStatus,
      removeSidebarCategory: actualSidebarState.removeSidebarCategory,
      renameSidebarCategory: actualSidebarState.renameSidebarCategory,
      applyFeedStateMutationToFeeds:
        actualSidebarState.applyFeedStateMutationToFeeds,
      completeFeedStateMutation: actualSidebarState.completeFeedStateMutation,
      emitFeedStateMutation: actualSidebarState.emitFeedStateMutation,
      previewClearCategorySavedSearches:
        actualSidebarState.previewClearCategorySavedSearches,
    };
    globalThis.__feedsPageTestMocks = mocks;
  });

  afterEach(async () => {
    if (mountedInstance) {
      await svelteClient.unmount(mountedInstance);
      mountedInstance = null;
    }
    vi.unstubAllGlobals();
  });

  function mountFeedsPage(
    feeds: TestFeed[] = sampleFeeds(),
    extraData: Record<string, unknown> = {},
  ) {
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: { data: { feeds, ...extraData } },
      context: new Map([['openAddFeed', mocks.openAddFeed]]),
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

  it('focuses Cancel on open and wires aria-labelledby and aria-describedby without bookmark warning when saved_count is 0', async () => {
    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.focus();
    expect(document.activeElement).toBe(deleteButton);

    deleteButton.click();
    await flushUi();

    const alertdialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement | null;
    expect(alertdialog).not.toBeNull();
    expect(alertdialog?.hasAttribute('aria-label')).toBe(false);

    const labelledBy = alertdialog?.getAttribute('aria-labelledby') ?? '';
    expect(labelledBy).toBe('confirm-batch-delete-heading');
    const headingEl = document.getElementById(labelledBy);
    expect(headingEl?.tagName.toUpperCase()).toBe('H2');
    expect(headingEl?.textContent?.trim()).toBe('Confirm feed deletion');

    const describedByIds = (alertdialog?.getAttribute('aria-describedby') ?? '')
      .split(/\s+/)
      .filter(Boolean);
    expect(describedByIds).toEqual(['confirm-batch-delete-description']);
    expect(describedByIds).not.toContain(labelledBy);

    const descriptionEl = document.getElementById(describedByIds[0]);
    expect(descriptionEl?.textContent?.replace(/\s+/g, ' ').trim()).toContain(
      'Delete 1 selected feed? All of their articles will be removed.',
    );
    expect(document.getElementById('confirm-batch-delete-warning')).toBeNull();

    const cancelButton = findButtonByText(alertdialog!, 'Cancel');
    expect(document.activeElement).toBe(cancelButton);
  });

  it('includes the saved-bookmark warning ID in aria-describedby when selectedSavedCount > 0', async () => {
    const target = mountFeedsPage();

    const selectShownButton = findButtonByText(target, 'Select shown');
    selectShownButton.click();
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    const alertdialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    const describedByIds = (alertdialog.getAttribute('aria-describedby') ?? '')
      .split(/\s+/)
      .filter(Boolean);

    expect(describedByIds).toEqual([
      'confirm-batch-delete-description',
      'confirm-batch-delete-warning',
    ]);

    for (const id of describedByIds) {
      const node = document.getElementById(id);
      expect(node).not.toBeNull();
      expect(node?.textContent?.trim().length).toBeGreaterThan(0);
    }

    expect(
      document
        .getElementById('confirm-batch-delete-warning')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toContain(
      'Warning: This will permanently delete 3 saved bookmarks stored in these feeds.',
    );
  });

  it('restores focus to Delete when clicking Cancel or pressing Escape', async () => {
    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    const cancelButton = findButtonByText(target, 'Cancel');
    expect(document.activeElement).toBe(cancelButton);

    // Dismiss via Cancel button
    cancelButton.click();
    await flushUi();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(deleteButton);

    // Reopen and dismiss via Escape key
    deleteButton.click();
    await flushUi();
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();

    const escapeEvent = dispatchEscape();
    await flushUi();

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(deleteButton);
  });

  it('ignores Escape when an aria-modal or open dialog overlay is active or while batchPending is true', async () => {
    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    // 1. Active aria-modal="true" overlay (e.g., Add Feed or KeyboardShortcuts)
    const modalOverlay = document.createElement('div');
    modalOverlay.setAttribute('role', 'dialog');
    modalOverlay.setAttribute('aria-modal', 'true');
    document.body.appendChild(modalOverlay);

    const modalEscape = dispatchEscape(modalOverlay);
    await flushUi();
    expect(modalEscape.defaultPrevented).toBe(false);
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    modalOverlay.remove();

    // 2. Open native <dialog open> overlay (e.g., Offline article reader)
    const nativeDialog = document.createElement('dialog');
    nativeDialog.setAttribute('open', '');
    document.body.appendChild(nativeDialog);

    const dialogEscape = dispatchEscape(document.body);
    await flushUi();
    expect(dialogEscape.defaultPrevented).toBe(false);
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    nativeDialog.remove();

    // 3. While batchPending is true (e.g., an in-flight batch mutation)
    let resolveFetch!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const pauseButton = findButtonByText(target, 'Pause');
    pauseButton.click();
    await flushUi();

    // Even if Escape is pressed while batchPending is true, nothing throws or steals focus
    const pendingEscape = dispatchEscape(document.body);
    expect(pendingEscape.defaultPrevented).toBe(false);

    resolveFetch({ ok: true, json: async () => ({ updated: 1 }) });
    await flushUi();
  });

  it('moves focus to the Feeds heading when Confirm delete clears selectedIds and unmounts the bulk toolbar', async () => {
    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    const confirmDeleteButton = findButtonByText(target, 'Confirm delete');
    confirmDeleteButton.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ feedIds: ['feed-1'], action: 'delete' }),
      }),
    );
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(
      target.querySelector('[role="region"][aria-label="Bulk feed actions"]'),
    ).toBeNull();

    const feedsHeading = document.getElementById('feeds-heading');
    expect(feedsHeading).not.toBeNull();
    expect(document.activeElement).toBe(feedsHeading);
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'admin',
      ['feed-1'],
      { type: 'delete' },
      { resumed: false },
    );
  });

  it('restores focus to Delete when a batch delete request fails and keeps selection intact', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: 'Server busy' }),
    });

    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    const confirmDeleteButton = findButtonByText(target, 'Confirm delete');
    confirmDeleteButton.click();
    await flushUi();

    expect(mocks.addToast).toHaveBeenCalledWith('Server busy', 'error');
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(deleteButton.disabled).toBe(false);
    expect(document.activeElement).toBe(deleteButton);
  });

  it('reconciles offline cache in one batch pass across enable, disable, set_category, and delete and isolates refreshAll rejections', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        { id: 'feed-paused', url: 'https://p.example/rss', enabled: 0 },
        { id: 'feed-active', url: 'https://a.example/rss', enabled: 1 },
      ]),
    );

    const selectShown = findButtonByText(target, 'Select shown');
    selectShown.click();
    await flushUi();

    // 1. Batch enable (one selected feed was paused -> resumed: true)
    mocks.refreshAll.mockRejectedValueOnce(
      new Error('transient refresh error'),
    );
    findButtonByText(target, 'Enable').click();
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(1);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-paused', 'feed-active'],
      { type: 'update', enabled: true },
      { resumed: true },
    );
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Enabled 1 feed',
      'success',
    );
    expect(mocks.addToast).not.toHaveBeenCalledWith(expect.anything(), 'error');

    // 2. Batch disable
    findButtonByText(target, 'Select shown').click();
    await flushUi();
    findButtonByText(target, 'Pause').click();
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(2);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-paused', 'feed-active'],
      { type: 'update', enabled: false },
      { resumed: false },
    );

    // 3. Batch set_category
    findButtonByText(target, 'Select shown').click();
    await flushUi();
    const batchCategoryInput = target.querySelector(
      'input[aria-label="Category for selected feeds"]',
    ) as HTMLInputElement;
    batchCategoryInput.value = 'Security';
    batchCategoryInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const batchForm = batchCategoryInput.closest('form') as HTMLFormElement;
    batchForm.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(3);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-paused', 'feed-active'],
      { type: 'update', category: 'Security' },
      { resumed: false },
    );

    // 4. Batch delete
    findButtonByText(target, 'Select shown').click();
    await flushUi();
    findButtonByText(target, 'Delete').click();
    await flushUi();
    findButtonByText(target, 'Confirm delete').click();
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(4);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-paused', 'feed-active'],
      { type: 'delete' },
      { resumed: false },
    );
  });

  it('requires Boolean(feed.enabled) for Errored filter counts and card last_error display', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'paused-err',
          url: 'https://paused.example/rss',
          title: 'Paused Stale Error Feed',
          enabled: 0,
          error_count: 4,
          health_status: 'error',
          last_fetch_status: 'error',
          last_error: 'Stale paused upstream 502 error',
        },
        {
          id: 'active-err',
          url: 'https://active.example/rss',
          title: 'Active Errored Feed',
          enabled: 1,
          error_count: 2,
          health_status: 'error',
          last_fetch_status: 'error',
          last_error: 'Live upstream 500 error',
        },
      ]),
    );

    expect(target.textContent).not.toContain('Stale paused upstream 502 error');
    expect(target.textContent).toContain('Live upstream 500 error');

    const erroredTab = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').includes('Errored'),
    ) as HTMLButtonElement;
    expect(erroredTab.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Errored (1)',
    );

    erroredTab.click();
    await flushUi();

    expect(target.textContent).toContain('Active Errored Feed');
    expect(target.textContent).not.toContain('Paused Stale Error Feed');
  });

  it('replaces broken or zero-width feed icons with fallback glyph in cards and RSS icon in sidebar', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'icon-err',
          url: 'https://icon-err.example/rss',
          title: 'Broken Icon Feed',
          icon_url: 'https://icon-err.example/favicon.ico',
        },
        {
          id: 'icon-zero',
          url: 'https://icon-zero.example/rss',
          title: 'Zero Width Icon Feed',
          icon_url: 'https://icon-zero.example/empty.png',
        },
      ]),
    );

    const imgs = Array.from(target.querySelectorAll('img'));
    expect(imgs).toHaveLength(2);

    // Trigger onerror on first feed icon
    imgs[0].dispatchEvent(new Event('error'));
    // Trigger onload with naturalWidth === 0 on second feed icon
    Object.defineProperty(imgs[1], 'naturalWidth', {
      value: 0,
      configurable: true,
    });
    imgs[1].dispatchEvent(new Event('load'));
    await flushUi();

    expect(target.querySelectorAll('img')).toHaveLength(0);
    expect(
      Array.from(target.querySelectorAll('span[aria-hidden="true"]')).filter(
        (el) => el.textContent === '✦',
      ),
    ).toHaveLength(2);

    // Also verify sidebar variant renders RSS SVG on zero-width/broken icon
    await svelteClient.unmount(mountedInstance!);
    mountedInstance = null;
    target.innerHTML = '';

    mountedInstance = svelteClient.mount(FeedIconComponent, {
      target,
      props: {
        src: 'https://sidebar.example/broken.ico',
        variant: 'sidebar',
      },
    });
    svelteClient.flushSync();

    const sidebarImg = target.querySelector('img') as HTMLImageElement;
    expect(sidebarImg).not.toBeNull();
    sidebarImg.dispatchEvent(new Event('error'));
    await flushUi();

    expect(target.querySelector('img')).toBeNull();
    expect(target.querySelector('svg')).not.toBeNull();
  });

  it('groups feeds with cleared empty category under Unsorted and renders full OPML import counts and expandable error disclosure', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'feed-curated',
          url: 'https://curated.example/rss',
          title: 'Curated Tech Feed',
          category: 'Engineering',
        },
        {
          id: 'feed-cleared-fmm',
          url: 'https://unsorted.example/rss',
          title: 'Restored Top-Level Backup Feed',
          category: '',
        },
      ]),
    );

    const headings = Array.from(target.querySelectorAll('h2')).map((h) =>
      h.textContent?.trim(),
    );
    expect(headings).toContain('Engineering');
    expect(headings).toContain('Unsorted');

    const unsortedSection = Array.from(target.querySelectorAll('section')).find(
      (sec) => sec.querySelector('h2')?.textContent?.trim() === 'Unsorted',
    );
    expect(unsortedSection?.textContent).toContain(
      'Restored Top-Level Backup Feed',
    );

    const importButton = findButtonByText(target, 'Import OPML');
    importButton.click();
    await flushUi();

    expect(mocks.importOpmlWithToasts).toHaveBeenCalledTimes(1);
    const callOptions = mocks.importOpmlWithToasts.mock.calls[0]?.[0] as {
      userScope?: string;
      onStart?: () => void;
      onResult?: (result: {
        imported: number;
        added: number;
        updated: number;
        unchanged: number;
        errors: string[];
      }) => void;
      onError?: (message: string) => void;
      onInspectErrors?: () => Promise<void>;
      onImported?: () => Promise<void>;
    };
    expect(callOptions.userScope).toBe('admin');
    await callOptions.onImported?.();
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);

    const allErrors = [
      'Error importing https://bad-one.example/rss: Feed URL must use http or https',
      'Error importing http://127.0.0.1/feed.xml: Blocked private address',
      'Error importing https://bad-three.example/rss: Invalid hostname',
    ];
    callOptions.onStart?.();
    callOptions.onResult?.({
      imported: 3,
      added: 2,
      updated: 1,
      unchanged: 4,
      errors: allErrors,
    });
    await flushUi();

    expect(target.textContent).toContain('2 added');
    expect(target.textContent).toContain('1 updated');
    expect(target.textContent).toContain('4 unchanged');
    expect(target.textContent).toContain('3 failed');

    const detailsEl = target.querySelector(
      'details',
    ) as HTMLDetailsElement | null;
    expect(detailsEl).not.toBeNull();
    expect(detailsEl?.textContent).toContain(
      '3 failed subscriptions — view error details',
    );

    const errorItems = Array.from(detailsEl!.querySelectorAll('li')).map((li) =>
      li.textContent?.trim(),
    );
    expect(errorItems).toEqual(allErrors);

    await callOptions.onInspectErrors?.();
    await flushUi();
    expect(Boolean(detailsEl?.open || detailsEl?.hasAttribute('open'))).toBe(
      true,
    );
    expect(document.activeElement).toBe(detailsEl?.querySelector('summary'));

    // Refresh failure during onImported does not throw or wipe structured OPML summary and error disclosure
    mocks.refreshAll.mockRejectedValueOnce(new Error('Refresh failed'));
    await expect(callOptions.onImported?.()).resolves.toBeUndefined();
    await flushUi();
    expect(target.textContent).toContain('2 added');
    expect(target.textContent).toContain('3 failed');
    expect(
      Array.from(detailsEl!.querySelectorAll('li')).map((li) =>
        li.textContent?.trim(),
      ),
    ).toEqual(allErrors);

    // Dismissing the OPML summary card clears it and restores focus to Import OPML
    const dismissButton = findButtonByText(target, 'Dismiss');
    dismissButton.focus();
    dismissButton.click();
    await flushUi();
    expect(target.querySelector('details')).toBeNull();
    expect(document.activeElement).toBe(importButton);
  });

  it('manages focus and offline reconciliation across inline category Edit, Cancel, Escape, Save, Enter, and filter-hidden fallbacks', async () => {
    const target = mountFeedsPage();

    const editButton = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(editButton).not.toBeNull();
    editButton.focus();
    editButton.click();
    await flushUi();

    // Opening category edit focuses #feed-category-input-feed-1
    let categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    expect(categoryInput).not.toBeNull();
    expect(document.activeElement).toBe(categoryInput);

    // Dismissing via Cancel restores focus to #feed-edit-category-feed-1
    const cancelBtn = findButtonByText(target, 'Cancel');
    cancelBtn.focus();
    cancelBtn.click();
    await flushUi();

    expect(document.getElementById('feed-category-input-feed-1')).toBeNull();
    const restoredAfterCancel = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredAfterCancel);

    // Reopen and dismiss via Escape from inside the category input
    restoredAfterCancel.click();
    await flushUi();
    categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(categoryInput);

    const escapeFromInput = dispatchEscape(categoryInput);
    await flushUi();
    expect(escapeFromInput.defaultPrevented).toBe(true);
    expect(document.getElementById('feed-category-input-feed-1')).toBeNull();
    const restoredAfterEscape = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredAfterEscape);

    // Save button submits PATCH, reconciles offline cache, and restores focus to Edit category (even if refreshAll rejects)
    mocks.refreshAll.mockRejectedValueOnce(new Error('Refresh failed'));
    restoredAfterEscape.click();
    await flushUi();
    categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    setInputValue(categoryInput, 'Security');
    await flushUi();

    const saveBtn = findButtonByText(target, 'Save');
    saveBtn.focus();
    saveBtn.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ category: 'Security' }),
      }),
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'admin',
      ['feed-1'],
      { type: 'update', category: 'Security' },
    );
    expect(mocks.addToast).toHaveBeenCalledWith('Category updated', 'success');
    const restoredAfterSave = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredAfterSave);

    // Enter key submits PATCH, reconciles offline cache, and restores focus to Edit category
    restoredAfterSave.click();
    await flushUi();
    categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    setInputValue(categoryInput, 'Systems');
    await flushUi();

    dispatchEnterSubmit(categoryInput);
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ category: 'Systems' }),
      }),
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-1'],
      { type: 'update', category: 'Systems' },
    );
    const restoredAfterEnter = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredAfterEnter);

    // Falls back to Search feeds when an active query hides the card before save completes
    restoredAfterEnter.click();
    await flushUi();
    categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;

    let resolveFilteredSave!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFilteredSave = resolve;
        }),
    );
    dispatchEnterSubmit(categoryInput);
    await flushUi();

    const searchInput = target.querySelector(
      'input[placeholder="Search feeds"]',
    ) as HTMLInputElement;
    setInputValue(searchInput, 'Beta Dispatch');
    await flushUi();

    resolveFilteredSave({ ok: true, json: async () => ({ ok: true }) });
    await flushUi();
    expect(document.getElementById('feed-edit-category-feed-1')).toBeNull();
    expect(document.activeElement).toBe(searchInput);
  });

  it('coordinates Escape dismissal when FeedConfirmDialog and inline category editing are simultaneously open', async () => {
    const target = mountFeedsPage();

    // Open inline category edit first
    const editButton = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    editButton.click();
    await flushUi();

    // Select feed and open batch delete FeedConfirmDialog second
    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();
    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    const categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    expect(categoryInput).not.toBeNull();

    // 1. Escape in Search feeds dismisses neither dialog nor inline category edit
    const searchInput = target.querySelector(
      'input[placeholder="Search feeds"]',
    ) as HTMLInputElement;
    searchInput.focus();
    const searchEsc = dispatchEscape(searchInput);
    await flushUi();
    expect(searchEsc.defaultPrevented).toBe(false);
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(
      document.getElementById('feed-category-input-feed-1'),
    ).not.toBeNull();

    // 2. Escape inside #feed-category-input-feed-1 cancels ONLY the inline category edit
    categoryInput.focus();
    const categoryEsc = dispatchEscape(categoryInput);
    await flushUi();
    expect(categoryEsc.defaultPrevented).toBe(true);
    expect(document.getElementById('feed-category-input-feed-1')).toBeNull();
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();

    // 3. Reopen inline category edit, focus Cancel on FeedConfirmDialog, and press Escape -> dismisses ONLY FeedConfirmDialog
    (
      document.getElementById('feed-edit-category-feed-1') as HTMLButtonElement
    ).click();
    await flushUi();
    const alertdialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    const dialogCancel = findButtonByText(alertdialog, 'Cancel');
    dialogCancel.focus();

    const dialogEsc = dispatchEscape(dialogCancel);
    await flushUi();
    expect(dialogEsc.defaultPrevented).toBe(true);
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(
      document.getElementById('feed-category-input-feed-1'),
    ).not.toBeNull();
    expect(document.activeElement).toBe(deleteButton);
  });

  it('restores the active control on 400 category errors, respects user focus navigation, and guards Escape against modals and Search feeds', async () => {
    const target = mountFeedsPage();

    const editButton = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    editButton.focus();
    editButton.click();
    await flushUi();

    const categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(categoryInput);

    // 1. Escape guards: modal overlays, Search feeds input, and savingCategory=true
    const modalOverlay = document.createElement('div');
    modalOverlay.setAttribute('role', 'dialog');
    modalOverlay.setAttribute('aria-modal', 'true');
    document.body.appendChild(modalOverlay);
    const modalEscape = dispatchEscape(categoryInput);
    await flushUi();
    expect(modalEscape.defaultPrevented).toBe(false);
    expect(
      document.getElementById('feed-category-input-feed-1'),
    ).not.toBeNull();
    modalOverlay.remove();

    const nativeDialog = document.createElement('dialog');
    nativeDialog.setAttribute('open', '');
    document.body.appendChild(nativeDialog);
    const dialogEscape = dispatchEscape(categoryInput);
    await flushUi();
    expect(dialogEscape.defaultPrevented).toBe(false);
    expect(
      document.getElementById('feed-category-input-feed-1'),
    ).not.toBeNull();
    nativeDialog.remove();

    const searchInput = target.querySelector(
      'input[placeholder="Search feeds"]',
    ) as HTMLInputElement;
    searchInput.focus();
    const searchEscape = dispatchEscape(searchInput);
    await flushUi();
    expect(searchEscape.defaultPrevented).toBe(false);
    expect(
      document.getElementById('feed-category-input-feed-1'),
    ).not.toBeNull();
    expect(document.activeElement).toBe(searchInput);

    // 2. 400 error via Enter restores focus to categoryInput (even after browser disabled blur)
    categoryInput.focus();
    let resolveEnter400!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEnter400 = resolve;
        }),
    );
    dispatchEnterSubmit(categoryInput);
    await flushUi();

    // While savingCategory is true, Escape does not cancel the edit and input stays focus-safe (readonly + aria-disabled)
    expect(categoryInput.disabled).toBe(false);
    expect(categoryInput.readOnly).toBe(true);
    expect(categoryInput.getAttribute('aria-disabled')).toBe('true');
    const savingEscape = dispatchEscape(categoryInput);
    expect(savingEscape.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(categoryInput);

    resolveEnter400({
      ok: false,
      status: 400,
      json: async () => ({ error: 'Category too long' }),
    });
    await flushUi();

    expect(mocks.addToast).toHaveBeenCalledWith('Category too long', 'error');
    expect(categoryInput.disabled).toBe(false);
    expect(categoryInput.readOnly).toBe(false);
    expect(categoryInput.getAttribute('aria-disabled')).toBeNull();
    expect(document.activeElement).toBe(categoryInput);

    // 3. 400 error via Save button restores focus to Save button
    const saveButton = findButtonByText(target, 'Save');
    saveButton.focus();
    let resolveSave400!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave400 = resolve;
        }),
    );
    saveButton.click();
    await flushUi();
    saveButton.blur();

    resolveSave400({
      ok: false,
      status: 400,
      json: async () => ({ error: 'Invalid category name' }),
    });
    await flushUi();

    expect(saveButton.disabled).toBe(false);
    expect(document.activeElement).toBe(saveButton);

    // 4. User tabbing to Add feed during in-flight save keeps focus on Add feed
    const addFeedButton = findButtonByText(target, 'Add feed');
    let resolveNavigatedSave!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNavigatedSave = resolve;
        }),
    );
    saveButton.click();
    await flushUi();
    addFeedButton.focus();

    resolveNavigatedSave({ ok: true, json: async () => ({ ok: true }) });
    await flushUi();
    expect(document.activeElement).toBe(addFeedButton);
  });

  it('restores focus across Clear, Retry, Enable, Pause, Set category, 500 batch errors, Clear filters, and aria-disabled Import OPML', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'feed-1',
          url: 'https://alpha.example.com/rss.xml',
          title: 'Alpha News',
          enabled: 1,
        },
        {
          id: 'feed-2',
          url: 'https://beta.example.com/feed.xml',
          title: 'Beta Dispatch',
          enabled: 0,
          health_status: 'disabled',
        },
      ]),
    );
    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    const betaCheckbox = target.querySelector(
      'input[aria-label="Select Beta Dispatch"]',
    ) as HTMLInputElement;
    const feedsHeading = document.getElementById(
      'feeds-heading',
    ) as HTMLElement;
    const searchInput = target.querySelector(
      'input[placeholder="Search feeds"]',
    ) as HTMLInputElement;

    // 1. Clear restores Select shown
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();
    const clearButton = findButtonByText(target, 'Clear');
    clearButton.focus();
    clearButton.click();
    await flushUi();

    const selectShownButton = findButtonByText(target, 'Select shown');
    expect(document.activeElement).toBe(selectShownButton);

    // 2a. Retry 500 error restores Retry (while Enable is disabled for active-only selection); Retry success focuses Feeds heading
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();
    expect(
      findButtonByText(target, 'Enable').getAttribute('aria-disabled'),
    ).toBe('true');
    const retryButton = findButtonByText(target, 'Retry');
    expect(retryButton.getAttribute('aria-disabled')).toBe('false');
    retryButton.focus();
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Retry failed' }),
    });
    retryButton.click();
    retryButton.blur();
    await flushUi();
    expect(retryButton.disabled).toBe(false);
    expect(document.activeElement).toBe(retryButton);

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ updated: 1, queued: 1 }),
    });
    retryButton.click();
    await flushUi();
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Queued retry for 1 feed',
      'success',
    );
    expect(document.activeElement).toBe(feedsHeading);

    // 2b. Enable 500 error restores Enable on paused selection (while Retry/Pause are disabled); Enable success focuses Feeds heading
    toggleCheckbox(betaCheckbox, true);
    await flushUi();
    expect(
      findButtonByText(target, 'Retry').getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      findButtonByText(target, 'Pause').getAttribute('aria-disabled'),
    ).toBe('true');
    const enableButton = findButtonByText(target, 'Enable');
    enableButton.focus();
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Enable failed' }),
    });
    enableButton.click();
    enableButton.blur();
    await flushUi();
    expect(enableButton.disabled).toBe(false);
    expect(document.activeElement).toBe(enableButton);

    enableButton.click();
    await flushUi();
    expect(document.activeElement).toBe(feedsHeading);

    // 3. Pause 500 error restores Pause; Pause success focuses Feeds heading (even if refreshAll rejects)
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();
    const pauseButton = findButtonByText(target, 'Pause');
    pauseButton.focus();
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Pause failed' }),
    });
    pauseButton.click();
    pauseButton.blur();
    await flushUi();
    expect(pauseButton.disabled).toBe(false);
    expect(document.activeElement).toBe(pauseButton);

    mocks.refreshAll.mockRejectedValueOnce(new Error('Refresh error'));
    pauseButton.click();
    await flushUi();
    expect(document.activeElement).toBe(feedsHeading);

    // 4. Set category 500 error restores Set category; Set category success focuses Feeds heading
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();
    const batchCategoryInput = target.querySelector(
      'input[aria-label="Category for selected feeds"]',
    ) as HTMLInputElement;
    setInputValue(batchCategoryInput, 'Infra');
    await flushUi();

    const setCategoryButton = findButtonByText(target, 'Set category');
    setCategoryButton.focus();
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Category batch failed' }),
    });
    setCategoryButton.click();
    setCategoryButton.blur();
    await flushUi();
    expect(setCategoryButton.disabled).toBe(false);
    expect(document.activeElement).toBe(setCategoryButton);

    setCategoryButton.click();
    await flushUi();
    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          feedIds: ['feed-1'],
          action: 'set_category',
          category: 'Infra',
        }),
      }),
    );
    expect(document.activeElement).toBe(feedsHeading);

    // 5. Clear filters restores Search feeds
    setInputValue(searchInput, 'no-matching-feed-anywhere');
    await flushUi();
    const clearFiltersButton = findButtonByText(target, 'Clear filters');
    clearFiltersButton.focus();
    clearFiltersButton.click();
    await flushUi();
    expect(searchInput.value).toBe('');
    expect(document.activeElement).toBe(searchInput);

    // 6. Import OPML uses aria-disabled instead of disabled, keeps focus, and blocks duplicate clicks while busy
    let capturedSetBusy: ((busy: boolean) => void) | undefined;
    mocks.importOpmlWithToasts.mockImplementationOnce(
      (opts: {
        setBusy?: (busy: boolean) => void;
        trigger?: () => unknown;
        fallbackFocus?: Array<() => unknown>;
      }) => {
        capturedSetBusy = opts.setBusy;
        expect(opts.trigger?.()).toBe(importOpmlButton);
        expect(opts.fallbackFocus?.map((fn) => fn())).toEqual([
          searchInput,
          feedsHeading,
        ]);
        opts.setBusy?.(true);
      },
    );

    const importOpmlButton = findButtonByText(target, 'Import OPML');
    expect(importOpmlButton.hasAttribute('disabled')).toBe(false);
    expect(importOpmlButton.getAttribute('aria-disabled')).toBe('false');
    importOpmlButton.focus();
    importOpmlButton.click();
    await flushUi();

    expect(mocks.importOpmlWithToasts).toHaveBeenCalledTimes(1);
    expect(importOpmlButton.hasAttribute('disabled')).toBe(false);
    expect(importOpmlButton.getAttribute('aria-disabled')).toBe('true');
    expect(importOpmlButton.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(importOpmlButton);

    // Duplicate click while aria-disabled="true" is ignored
    importOpmlButton.click();
    expect(mocks.importOpmlWithToasts).toHaveBeenCalledTimes(1);

    capturedSetBusy?.(false);
    await flushUi();
    expect(importOpmlButton.getAttribute('aria-disabled')).toBe('false');
    expect(importOpmlButton.getAttribute('aria-busy')).toBe('false');
  });

  it('matches redirected_from_url in feed search and renders migration provenance and Reauth needed status badges', async () => {
    const target = mountFeedsPage([
      {
        id: 'feed-migrated',
        url: 'https://new-publisher.example/feed.xml',
        redirected_from_url: 'https://legacy-publisher.example/rss.xml',
        title: 'Publisher Dispatch',
        category: 'Tech',
        enabled: 1,
        error_count: 0,
        last_fetch_status: 'success',
        health_status: 'healthy',
        unread_count: 4,
        saved_count: 0,
        visible_count: 10,
      },
      {
        id: 'feed-reauth',
        url: 'https://private-origin.example/member.xml',
        title: 'Private Dispatch',
        category: 'Tech',
        enabled: 1,
        error_count: 1,
        poll_suspended_reason: 'auth_redirect',
        last_fetch_status: 'error',
        last_error: 'Feed permanently redirects to a new origin',
        health_status: 'suspended',
        unread_count: 1,
        saved_count: 0,
        visible_count: 3,
      },
    ]);

    expect(target.textContent).toContain(
      'Migrated from legacy-publisher.example',
    );
    expect(target.textContent).toContain('Reauth needed');

    const searchInput = target.querySelector(
      'input[type="search"]',
    ) as HTMLInputElement;
    setInputValue(searchInput, 'legacy-publisher.example');
    await flushUi();

    expect(target.textContent).toContain('Publisher Dispatch');
    expect(target.textContent).not.toContain('Private Dispatch');
  });

  it('synchronizes offline feed state and sidebar folders on category rename and ungroup and survives mid-edit or failing feed-state refreshes', async () => {
    const renameSpy = vi.fn();
    const removeSpy = vi.fn();
    mocks.renameSidebarCategory = renameSpy;
    mocks.removeSidebarCategory = removeSpy;

    const reactiveProps = svelteClient
      ? (() => {
          const target = document.getElementById('app') as HTMLElement;
          let currentFeeds = sampleFeeds();
          const stateWrapper = {
            get feeds() {
              return currentFeeds;
            },
            set feeds(next: TestFeed[]) {
              currentFeeds = next;
            },
            userId: 'reader-scope',
          };
          mountedInstance = svelteClient.mount(FeedsPageComponent, {
            target,
            props: { data: stateWrapper },
            context: new Map([['openAddFeed', mocks.openAddFeed]]),
          });
          svelteClient.flushSync();
          return { target };
        })()
      : { target: mountFeedsPage() };
    const { target } = reactiveProps;

    const renameBtn = document.getElementById(
      'feed-group-rename-btn-Tech',
    ) as HTMLButtonElement;
    expect(renameBtn).not.toBeNull();
    renameBtn.focus();
    renameBtn.click();
    await flushUi();

    let renameInput = document.getElementById(
      'feed-group-rename-input-Tech',
    ) as HTMLInputElement;
    expect(renameInput).not.toBeNull();
    expect(document.activeElement).toBe(renameInput);

    // Escape cancels group rename and restores focus to Rename button
    const escCancel = dispatchEscape(renameInput);
    await flushUi();
    expect(escCancel.defaultPrevented).toBe(true);
    expect(document.getElementById('feed-group-rename-input-Tech')).toBeNull();
    expect(document.getElementById('feed-group-rename-btn-Tech')).toBe(
      document.activeElement,
    );

    // Reopen, type new name, and submit while refreshAll rejects (simulating concurrent/failing feed-state refresh)
    const reopenedRenameBtn = document.getElementById(
      'feed-group-rename-btn-Tech',
    ) as HTMLButtonElement;
    reopenedRenameBtn.click();
    await flushUi();
    renameInput = document.getElementById(
      'feed-group-rename-input-Tech',
    ) as HTMLInputElement;
    setInputValue(renameInput, 'Engineering');
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        action: 'rename_category',
        updated: 2,
        category: 'Engineering',
        feedIds: ['feed-1', 'feed-2'],
      }),
    });
    mocks.refreshAll.mockRejectedValueOnce(new Error('Refresh interrupted'));

    dispatchEnterSubmit(renameInput);
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'rename_category',
          category: 'Tech',
          nextCategory: 'Engineering',
        }),
      }),
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'reader-scope',
      ['feed-1', 'feed-2'],
      { type: 'update', category: 'Engineering' },
    );
    expect(renameSpy).toHaveBeenCalledWith('Tech', 'Engineering');
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Renamed Tech to Engineering (2 feeds)',
      'success',
    );
    expect(mocks.addToast).not.toHaveBeenCalledWith(
      expect.any(String),
      'error',
    );
    expect(document.getElementById('feed-group-rename-input-Tech')).toBeNull();
    // Renamed category renders immediately and restores focus to the new Rename button even when refreshAll failed
    const renamedBtn = document.getElementById(
      'feed-group-rename-btn-Engineering',
    ) as HTMLButtonElement;
    expect(renamedBtn).not.toBeNull();
    expect(document.activeElement).toBe(renamedBtn);

    // Ungroup syncs empty category to offline cache, clears sidebar folder, and focuses #feeds-heading
    const ungroupBtn = document.getElementById(
      'feed-group-ungroup-btn-Engineering',
    ) as HTMLButtonElement;
    expect(ungroupBtn).not.toBeNull();
    ungroupBtn.focus();
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        action: 'clear_category',
        updated: 2,
        category: '',
        feedIds: ['feed-1', 'feed-2'],
      }),
    });
    ungroupBtn.click();
    await flushUi();

    const confirmUngroupBtn = findButtonByText(target, 'Confirm ungroup');
    confirmUngroupBtn.click();
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'reader-scope',
      ['feed-1', 'feed-2'],
      { type: 'update', category: '' },
    );
    expect(removeSpy).toHaveBeenCalledWith('Engineering');
    expect(document.activeElement).toBe(target.querySelector('#feeds-heading'));
  });

  it('keeps renamed category during a concurrent stale feed-state refresh and restores focus if external refresh removes an active rename group', async () => {
    const target = document.getElementById('app') as HTMLElement;
    const feedsSignal = createReactiveBox(sampleFeeds());

    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: {
        get data() {
          return {
            feeds: feedsSignal.current,
            userId: 'reader-scope',
          };
        },
      } as any,
      context: new Map([['openAddFeed', mocks.openAddFeed]]),
    });
    svelteClient.flushSync();

    // 1. Start renaming Tech -> Systems while refreshAll is still pending and a stale refresh arrives mid-flight
    const renameBtn = document.getElementById(
      'feed-group-rename-btn-Tech',
    ) as HTMLButtonElement;
    renameBtn.focus();
    renameBtn.click();
    await flushUi();

    const renameInput = document.getElementById(
      'feed-group-rename-input-Tech',
    ) as HTMLInputElement;
    setInputValue(renameInput, 'Systems');
    await flushUi();

    let resolveRefresh!: () => void;
    mocks.refreshAll.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        action: 'rename_category',
        updated: 2,
        category: 'Systems',
        feedIds: ['feed-1', 'feed-2'],
      }),
    });

    dispatchEnterSubmit(renameInput);
    await flushUi();

    // Even before refreshAll settles, Systems is rendered
    expect(
      document.getElementById('feed-group-rename-btn-Systems'),
    ).not.toBeNull();

    // Simulate an older in-flight feed-state refresh arriving with stale 'Tech' feeds!
    feedsSignal.current = sampleFeeds();
    await flushUi();
    expect(
      document.getElementById('feed-group-rename-btn-Systems'),
    ).not.toBeNull();
    expect(document.getElementById('feed-group-rename-btn-Tech')).toBeNull();

    // Now the post-rename refreshAll delivers the fresh server feeds ('Systems') and resolves
    feedsSignal.current = sampleFeeds().map((feed) =>
      feed.category === 'Tech' ? { ...feed, category: 'Systems' } : feed,
    );
    resolveRefresh();
    await flushUi();
    expect(document.activeElement).toBe(
      document.getElementById('feed-group-rename-btn-Systems'),
    );

    // 2. Open rename on 'Systems', then simulate an external feed-state refresh removing 'Systems' while input is focused
    const systemsRenameBtn = document.getElementById(
      'feed-group-rename-btn-Systems',
    ) as HTMLButtonElement;
    systemsRenameBtn.click();
    await flushUi();
    const systemsInput = document.getElementById(
      'feed-group-rename-input-Systems',
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(systemsInput);

    feedsSignal.current = sampleFeeds().map((feed) =>
      feed.category === 'Tech' ? { ...feed, category: 'Platform' } : feed,
    );
    await flushUi();

    expect(
      document.getElementById('feed-group-rename-input-Systems'),
    ).toBeNull();
    expect(
      document.getElementById('feed-group-rename-btn-Platform'),
    ).not.toBeNull();
    // Focus must NOT fall to document.body when the active rename form is pruned externally
    expect(document.activeElement).not.toBe(document.body);
    expect([
      target.querySelector('input[type="search"]'),
      target.querySelector('#feeds-heading'),
    ]).toContain(document.activeElement);
  });

  it('blocks category rename and ungroup while offline without corrupting input, sidebar state, or offline cache', async () => {
    const renameSpy = vi.fn();
    const removeSpy = vi.fn();
    mocks.renameSidebarCategory = renameSpy;
    mocks.removeSidebarCategory = removeSpy;
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: false });

    mountFeedsPage();

    const renameBtn = document.getElementById(
      'feed-group-rename-btn-Tech',
    ) as HTMLButtonElement;
    renameBtn.focus();
    renameBtn.click();
    await flushUi();

    const renameInput = document.getElementById(
      'feed-group-rename-input-Tech',
    ) as HTMLInputElement;
    setInputValue(renameInput, 'Offline Attempt');
    await flushUi();

    dispatchEnterSubmit(renameInput);
    await flushUi();

    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.syncOfflineFeedAction).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Cannot rename category while offline. Reconnect and try again.',
      'error',
    );
    // Input stays mounted with the user's draft value
    const keptInput = document.getElementById(
      'feed-group-rename-input-Tech',
    ) as HTMLInputElement;
    expect(keptInput).not.toBeNull();
    expect(keptInput.value).toBe('Offline Attempt');

    // Cancel rename and verify Ungroup is also safely blocked while offline
    dispatchEscape(keptInput);
    await flushUi();

    const ungroupBtn = document.getElementById(
      'feed-group-ungroup-btn-Tech',
    ) as HTMLButtonElement;
    ungroupBtn.focus();
    ungroupBtn.click();
    await flushUi();

    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    findButtonByText(document, 'Confirm ungroup').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(mocks.syncOfflineFeedAction).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Cannot ungroup category while offline. Reconnect and try again.',
      'error',
    );
    expect(document.activeElement).toBe(ungroupBtn);
  });

  it('groups legacy feeds with non-ASCII whitespace under one category and accurately reports updated vs zero-row rename outcomes', async () => {
    const renameSpy = vi.fn();
    const removeSpy = vi.fn();
    mocks.renameSidebarCategory = renameSpy;
    mocks.removeSidebarCategory = removeSpy;

    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'legacy-1',
          url: 'https://legacy1.example.com/rss.xml',
          title: 'Legacy One',
          category: '\u00a0Legacy\u3000',
          enabled: 1,
        },
        {
          id: 'legacy-2',
          url: 'https://legacy2.example.com/rss.xml',
          title: 'Legacy Two',
          category: '\u2003Legacy\u202f',
          enabled: 0,
        },
      ]),
    );

    const renameBtn = document.getElementById(
      'feed-group-rename-btn-Legacy',
    ) as HTMLButtonElement;
    expect(renameBtn).not.toBeNull();
    renameBtn.focus();
    renameBtn.click();
    await flushUi();

    const renameInput = document.getElementById(
      'feed-group-rename-input-Legacy',
    ) as HTMLInputElement;
    setInputValue(renameInput, '\u00a0Curated\u3000');
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        action: 'rename_category',
        updated: 2,
        category: 'Curated',
        feedIds: ['legacy-1', 'legacy-2'],
      }),
    });
    dispatchEnterSubmit(renameInput);
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'rename_category',
          category: 'Legacy',
          nextCategory: 'Curated',
        }),
      }),
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'admin',
      ['legacy-1', 'legacy-2'],
      { type: 'update', category: 'Curated' },
    );
    expect(renameSpy).toHaveBeenCalledWith('Legacy', 'Curated');
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Renamed Legacy to Curated (2 feeds)',
      'success',
    );

    // If a subsequent rename finds 0 matching rows on the server (e.g. modified in another tab),
    // do not apply a false success toast or mutate sidebar/offline state.
    mocks.syncOfflineFeedAction.mockClear();
    renameSpy.mockClear();
    mocks.addToast.mockClear();

    const curatedRenameBtn = target.querySelector(
      '#feed-group-rename-btn-Curated',
    ) as HTMLButtonElement;
    expect(
      curatedRenameBtn,
      Array.from(target.querySelectorAll('[id^="feed-group-"]'))
        .map((el) => el.id)
        .join(', '),
    ).not.toBeNull();
    curatedRenameBtn.click();
    await flushUi();

    const curatedInput = document.getElementById(
      'feed-group-rename-input-Curated',
    ) as HTMLInputElement;
    setInputValue(curatedInput, 'Stale Target');
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        action: 'rename_category',
        updated: 0,
        category: 'Stale Target',
        feedIds: [],
      }),
    });
    dispatchEnterSubmit(curatedInput);
    await flushUi();

    expect(mocks.syncOfflineFeedAction).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledWith(
      'No feeds found in Curated to rename.',
      'info',
    );
  });

  it('hydrates /feeds from ShellFeedStateContext when offline navigation returns empty server feeds without throwing on missing feed URLs', async () => {
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: false });
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: { data: { feeds: [], userId: 'offline-reader' } },
      context: new Map<string, unknown>([
        ['openAddFeed', mocks.openAddFeed],
        [
          SHELL_FEED_STATE_CONTEXT_KEY,
          {
            getFeeds: () => [
              {
                id: 'shell-feed-1',
                title: 'Offline Systems Digest',
                category: 'Systems',
                icon_url: null,
                unread_count: 5,
              },
            ],
            getFeedCategories: () => ['Systems'],
            getSavedSearches: () => [],
            getUserId: () => 'offline-reader',
            getTotalFeeds: () => 1,
            getPausedFeeds: () => 0,
          },
        ],
      ]),
    });
    svelteClient.flushSync();
    await flushUi();

    expect(target.textContent).toContain('Offline Systems Digest');
    expect(target.textContent).toContain('1 feeds · 5 unread stories.');
    expect(
      target.querySelector('[data-feed-category-section="Systems"]'),
    ).not.toBeNull();
    expect(
      target.querySelector('a[href="/?category=Systems"]')?.textContent,
    ).toBe('Systems');
  });

  it('renders per-card Retry crawls inside feedCard across category and flat sort views and triggers retryFailedCrawls', async () => {
    const target = mountFeedsPage([
      {
        id: 'feed-crawl-err',
        url: 'https://crawl.example/rss.xml',
        title: 'Crawl Failure Dispatch',
        category: 'Tech',
        enabled: 1,
        error_count: 0,
        crawl_failure_count: 2,
        last_crawl_error: 'Publisher rate limited requests (HTTP 429)',
        health_status: 'healthy',
        unread_count: 3,
        saved_count: 0,
        visible_count: 6,
      },
    ]);

    expect(target.textContent).toContain(
      '2 failed crawls · Publisher rate limited requests (HTTP 429)',
    );
    const retryBtn = findButtonByText(target, 'Retry crawls');
    expect(retryBtn.getAttribute('aria-label')).toBe(
      'Retry crawls for Crawl Failure Dispatch',
    );
    retryBtn.click();
    await flushUi();

    expect(mocks.retryFailedCrawls).toHaveBeenCalledWith({
      feedId: 'feed-crawl-err',
    });
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);

    // Switch to flat Errors sort and verify feedCard still renders Retry crawls
    findButtonByText(target, 'Errors').click();
    await flushUi();

    expect(findButtonByText(target, 'Retry crawls')).not.toBeNull();
  });

  it('renders Credentials unreadable, Password unreadable, and Cookie unreadable warning badges on /feeds cards without Saved badges', async () => {
    const target = mountFeedsPage([
      {
        id: 'feed-unreadable-card',
        url: 'https://private.example/rss.xml',
        title: 'Encrypted Newsletter',
        category: 'Private',
        enabled: 1,
        error_count: 0,
        poll_suspended_reason: 'credentials_unreadable',
        last_error:
          'Stored feed credentials cannot be decrypted with current APP_SECRET',
        health_status: 'suspended',
        unread_count: 2,
        saved_count: 0,
        visible_count: 2,
        has_auth_password: false,
        auth_password_unreadable: true,
        has_cookie_header: false,
        cookie_header_unreadable: true,
      } as TestFeed,
    ]);

    expect(target.textContent).toContain('Credentials unreadable');
    expect(target.textContent).toContain('Password unreadable');
    expect(target.textContent).toContain('Cookie unreadable');
    expect(target.textContent).not.toContain('Saved ••••••••');
  });

  it('omits the hidden saved-pages feed from the offline shelf rebuilt from cached articles', async () => {
    mocks.getCachedArticles.mockResolvedValue([
      {
        id: 'article-rss',
        feed_id: 'feed-rss',
        feed_url: 'https://cached.example/rss.xml',
        feed_title: 'Cached RSS Feed',
      },
      {
        id: 'article-saved-page',
        feed_id: 'feed-saved-pages',
        feed_url: 'internal://saved-pages',
        feed_title: 'Saved Pages',
        saved: 1,
      },
    ]);
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: {
        data: { feeds: [], userId: 'reader', offlineFallback: true },
      },
      context: new Map<string, unknown>([['openAddFeed', mocks.openAddFeed]]),
    });
    svelteClient.flushSync();
    await flushUi();

    expect(target.textContent).toContain('Cached RSS Feed');
    expect(target.querySelector('a[href*="feed-saved-pages"]')).toBeNull();
    expect(target.textContent).not.toContain('Saved Pages');
  });

  it('hydrates cached active and paused feeds when /feeds/__data.json returns offlineFallback: true while navigator.onLine is true', async () => {
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: true });
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: {
        data: {
          feeds: [],
          userId: 'reader',
          offlineFallback: true,
        },
      },
      context: new Map<string, unknown>([
        ['openAddFeed', mocks.openAddFeed],
        [
          SHELL_FEED_STATE_CONTEXT_KEY,
          {
            getFeeds: () => [
              {
                id: 'feed-active-1',
                url: 'https://active.example/rss.xml',
                title: 'Active Engineering Blog',
                category: 'Engineering',
                enabled: 1,
                unread_count: 3,
              },
              {
                id: 'feed-paused-1',
                url: 'https://paused.example/rss.xml',
                title: 'Paused Archive Feed',
                category: 'Archive',
                enabled: 0,
                unread_count: 2,
              },
            ],
            getFeedCategories: () => ['Archive', 'Engineering'],
            getSavedSearches: () => [],
            getUserId: () => 'reader',
            getTotalFeeds: () => 2,
            getPausedFeeds: () => 1,
          },
        ],
      ]),
    });
    svelteClient.flushSync();
    await flushUi();

    expect(target.textContent).toContain('Active Engineering Blog');
    expect(target.textContent).toContain('Paused Archive Feed');

    // Filter to Paused status pill -> preserves paused feed
    findButtonByText(target, 'Paused (1)').click();
    await flushUi();
    expect(target.textContent).toContain('Paused Archive Feed');
    expect(target.textContent).not.toContain('Active Engineering Blog');
  });

  it('surfaces 30d cadence/read/hidden metrics, undated fallback, quiet backoff, Dormant filter batch Pause, and Volume/Noise/null-first Oldest post sorts', async () => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    mocks.fetchWithCsrf.mockResolvedValue({
      ok: true,
      json: async () => ({ updated: 2 }),
    });

    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'f-high-vol',
          url: 'https://highvol.example/rss',
          title: 'High Volume Wire',
          category: 'News',
          enabled: 1,
          error_count: 0,
          health_status: 'healthy',
          unread_count: 8,
          visible_count: 40,
          total_items: 40,
          last_published_at: now - 1 * dayMs,
          last_activity_at: now - 1 * dayMs,
          last_activity_undated: false,
          posts_30d: 60,
          posts_per_week: 14,
          read_count_30d: 12,
          hidden_count_30d: 6,
          hidden_rate_30d: 10,
          quiet_backoff_multiplier: 1,
        },
        {
          id: 'f-noisy-undated',
          url: 'https://noisy.example/rss',
          title: 'Noisy Undated Feed',
          category: 'Tech',
          enabled: 1,
          error_count: 0,
          health_status: 'healthy',
          unread_count: 3,
          visible_count: 10,
          total_items: 10,
          last_published_at: null,
          last_activity_at: now - 5 * dayMs,
          last_activity_undated: true,
          posts_30d: 10,
          posts_per_week: 2.3,
          read_count_30d: 1,
          hidden_count_30d: 8,
          hidden_rate_30d: 80,
          quiet_backoff_multiplier: 2,
          effective_poll_interval_mins: 60,
        },
        {
          id: 'f-dormant-zero',
          url: 'https://zero.example/rss',
          title: 'Zero Item Dormant',
          category: 'Archive',
          enabled: 1,
          error_count: 0,
          health_status: 'dormant',
          is_dormant: true,
          unread_count: 0,
          visible_count: 0,
          total_items: 0,
          last_published_at: null,
          last_activity_at: null,
          last_activity_undated: false,
          posts_30d: 0,
          posts_per_week: 0,
          read_count_30d: 0,
          hidden_count_30d: 0,
          hidden_rate_30d: null as unknown as undefined,
          quiet_backoff_multiplier: 4,
          effective_poll_interval_mins: 120,
        },
        {
          id: 'f-dormant-old',
          url: 'https://old.example/rss',
          title: 'Ancient Essay Dormant',
          category: 'Essays',
          enabled: 1,
          error_count: 0,
          health_status: 'dormant',
          is_dormant: true,
          unread_count: 0,
          visible_count: 4,
          total_items: 4,
          last_published_at: now - 150 * dayMs,
          last_activity_at: now - 150 * dayMs,
          last_activity_undated: false,
          posts_30d: 0,
          posts_per_week: 0,
          read_count_30d: 0,
          hidden_count_30d: 0,
          quiet_backoff_multiplier: 2,
          effective_poll_interval_mins: 60,
        },
      ]),
    );
    await flushUi();

    // Verify 30d metrics, undated fallback, Dormant badge, and quiet-poll backoff badges render
    expect(target.textContent).toContain('30d: 14/wk · 12 read · 10% hidden');
    expect(target.textContent).toContain('30d: 2.3/wk · 1 read · 80% hidden');
    expect(target.textContent).toContain('(undated)');
    expect(target.textContent).toContain('2x quiet backoff');
    expect(target.textContent).toContain('4x quiet backoff');
    expect(target.textContent).toContain('Dormant (2)');

    const cardTitlesInOrder = () =>
      Array.from(target.querySelectorAll('h3')).map((el) =>
        el.textContent?.trim(),
      );

    // Null-first Oldest post sort: zero-item feed comes before 150d-old, 5d-old (undated), and 1d-old feeds
    findButtonByText(target, 'Oldest post').click();
    await flushUi();
    expect(cardTitlesInOrder()).toEqual([
      'Zero Item Dormant',
      'Ancient Essay Dormant',
      'Noisy Undated Feed',
      'High Volume Wire',
    ]);

    // Volume sort: descending posts_per_week
    findButtonByText(target, 'Volume').click();
    await flushUi();
    expect(cardTitlesInOrder().slice(0, 2)).toEqual([
      'High Volume Wire',
      'Noisy Undated Feed',
    ]);

    // Noise sort: descending hidden_rate_30d
    findButtonByText(target, 'Noise').click();
    await flushUi();
    expect(cardTitlesInOrder().slice(0, 2)).toEqual([
      'Noisy Undated Feed',
      'High Volume Wire',
    ]);

    // Dormant filter + 2-click Select shown -> Pause
    findButtonByText(target, 'Dormant (2)').click();
    await flushUi();
    expect(cardTitlesInOrder()).toEqual([
      'Ancient Essay Dormant',
      'Zero Item Dormant',
    ]);

    findButtonByText(target, 'Select shown').click();
    await flushUi();
    findButtonByText(target, 'Pause').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({ method: 'POST' }),
    );
    const batchCall = mocks.fetchWithCsrf.mock.calls.find(
      (call) => call[0] === '/api/feeds/batch',
    );
    const parsedBatch = JSON.parse(
      (batchCall?.[1] as { body?: string })?.body ?? '{}',
    ) as { action: string; feedIds: string[] };
    expect(parsedBatch.action).toBe('disable');
    expect([...parsedBatch.feedIds].sort()).toEqual([
      'f-dormant-old',
      'f-dormant-zero',
    ]);
  });

  it('preserves offline shell fallback rendering when optional 30-day cadence, noise, and backoff fields are absent', async () => {
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: false });
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: { data: { feeds: [] } },
      context: new Map<unknown, unknown>([
        ['openAddFeed', mocks.openAddFeed],
        [
          SHELL_FEED_STATE_CONTEXT_KEY,
          {
            getUserId: () => 'admin',
            getFeeds: () => [
              {
                id: 'offline-feed-1',
                title: 'Cached Offline Reader Feed',
                url: 'https://offline.example/rss.xml',
                icon_url: null,
                category: 'Offline',
                enabled: 1,
                unread_count: 3,
                error_count: 0,
                health_status: 'healthy',
              },
            ],
          },
        ],
      ]),
    });
    svelteClient.flushSync();
    await flushUi();

    const normalizedText = target.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(normalizedText).toContain('Cached Offline Reader Feed');
    expect(normalizedText).toContain('Last post: None');
    expect(normalizedText).not.toContain('30d:');
    expect(normalizedText).not.toContain('quiet backoff');
    expect(normalizedText).not.toContain('NaN');
    expect(normalizedText).not.toContain('undefined');

    // Offline fallback feeds without tracked_30d / read_rate_30d sort cleanly without NaN or errors
    findButtonByText(target, 'Unread').click();
    await flushUi();
    expect(target.textContent).toContain('Cached Offline Reader Feed');
    expect(target.textContent).not.toContain('NaN');

    findButtonByText(target, 'Lowest read rate').click();
    await flushUi();
    expect(target.textContent).toContain('Cached Offline Reader Feed');
    expect(target.textContent).not.toContain('NaN');
  });

  it('sorts feeds by Unread backlog and Lowest read rate with volume tiering, read percentage labels, and bulk actions', async () => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    mocks.fetchWithCsrf.mockResolvedValue({
      ok: true,
      json: async () => ({ updated: 2 }),
    });

    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'f-engaged',
          url: 'https://engaged.example/rss',
          title: 'Engaged Weekly',
          category: 'Tech',
          enabled: 1,
          error_count: 0,
          health_status: 'healthy',
          unread_count: 25,
          visible_count: 35,
          total_items: 35,
          last_activity_at: now - dayMs,
          posts_30d: 10,
          tracked_30d: 10,
          posts_per_week: 2.3,
          read_count_30d: 8,
          read_rate_30d: 80,
          hidden_count_30d: 0,
          hidden_rate_30d: 0,
        },
        {
          id: 'f-ignored-high',
          url: 'https://ignored-high.example/rss',
          title: 'Ignored High Backlog',
          category: 'News',
          enabled: 1,
          error_count: 0,
          health_status: 'healthy',
          unread_count: 15,
          visible_count: 20,
          total_items: 20,
          last_activity_at: now - dayMs,
          posts_30d: 20,
          tracked_30d: 10,
          posts_per_week: 4.7,
          read_count_30d: 2,
          read_rate_30d: 20,
          hidden_count_30d: 1,
          hidden_rate_30d: 10,
        },
        {
          id: 'f-ignored-tie-a',
          url: 'https://ignored-a.example/rss',
          title: 'Alpha Ignored Tie',
          category: 'News',
          enabled: 1,
          error_count: 0,
          health_status: 'healthy',
          unread_count: 5,
          visible_count: 12,
          total_items: 12,
          last_activity_at: now - dayMs,
          posts_30d: 12,
          tracked_30d: 10,
          posts_per_week: 2.8,
          read_count_30d: 2,
          read_rate_30d: 20,
          hidden_count_30d: 0,
          hidden_rate_30d: 0,
        },
        {
          id: 'f-ignored-tie-b',
          url: 'https://ignored-b.example/rss',
          title: 'Beta Ignored Fewer Tracked',
          category: 'News',
          enabled: 1,
          error_count: 0,
          health_status: 'healthy',
          unread_count: 5,
          visible_count: 8,
          total_items: 8,
          last_activity_at: now - dayMs,
          posts_30d: 5,
          tracked_30d: 5,
          posts_per_week: 1.2,
          read_count_30d: 1,
          read_rate_30d: 20,
          hidden_count_30d: 0,
          hidden_rate_30d: 0,
        },
        {
          id: 'f-low-vol',
          url: 'https://lowvol.example/rss',
          title: 'Low Volume Zero Read',
          category: 'Essays',
          enabled: 1,
          error_count: 0,
          health_status: 'healthy',
          unread_count: 2,
          visible_count: 2,
          total_items: 2,
          last_activity_at: now - 3 * dayMs,
          posts_30d: 2,
          tracked_30d: 2,
          posts_per_week: 0.5,
          read_count_30d: 0,
          read_rate_30d: 0,
          hidden_count_30d: 0,
          hidden_rate_30d: 0,
        },
        {
          id: 'f-quiet',
          url: 'https://quiet.example/rss',
          title: 'Quiet Monthly Blog',
          category: 'Archive',
          enabled: 1,
          error_count: 0,
          health_status: 'healthy',
          unread_count: 0,
          visible_count: 3,
          total_items: 3,
          last_activity_at: now - 45 * dayMs,
          posts_30d: 0,
          tracked_30d: 0,
          posts_per_week: 0,
          read_count_30d: 0,
          read_rate_30d: null,
          hidden_count_30d: 0,
          hidden_rate_30d: 0,
        },
      ]),
    );
    await flushUi();

    const normalizedText = target.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(normalizedText).toContain('30d: 2.3/wk · 8 read (80%) · 0% hidden');
    expect(normalizedText).toContain('30d: 4.7/wk · 2 read (20%) · 10% hidden');
    expect(normalizedText).toContain('30d: 0.5/wk · 0 read (0%) · 0% hidden');
    // Quiet feed with read_rate_30d: null omits percentage label
    expect(normalizedText).toContain('30d: 0/wk · 0 read · 0% hidden');
    expect(normalizedText).not.toContain('null%');
    expect(normalizedText).not.toContain('NaN');

    const cardTitlesInOrder = () =>
      Array.from(target.querySelectorAll('h3')).map((el) =>
        el.textContent?.trim(),
      );

    // Unread sort: unread_count desc -> posts_30d desc -> title asc
    findButtonByText(target, 'Unread').click();
    await flushUi();
    expect(cardTitlesInOrder()).toEqual([
      'Engaged Weekly',
      'Ignored High Backlog',
      'Alpha Ignored Tie',
      'Beta Ignored Fewer Tracked',
      'Low Volume Zero Read',
      'Quiet Monthly Blog',
    ]);

    // Lowest read rate sort:
    // Tier 0 (tracked_30d >= 3): read_rate_30d asc, unread_count desc, tracked_30d desc, title asc
    // Tier 1 (tracked_30d 1-2): Low Volume Zero Read (0% read, tracked_30d=2)
    // Tier 2 (tracked_30d === 0 or read_rate_30d == null): Quiet Monthly Blog
    findButtonByText(target, 'Lowest read rate').click();
    await flushUi();
    expect(cardTitlesInOrder()).toEqual([
      'Ignored High Backlog',
      'Alpha Ignored Tie',
      'Beta Ignored Fewer Tracked',
      'Engaged Weekly',
      'Low Volume Zero Read',
      'Quiet Monthly Blog',
    ]);

    // Existing bulk actions continue to work under the new sort modes
    toggleCheckbox(
      target.querySelector(
        'input[aria-label="Select Ignored High Backlog"]',
      ) as HTMLInputElement,
      true,
    );
    toggleCheckbox(
      target.querySelector(
        'input[aria-label="Select Alpha Ignored Tie"]',
      ) as HTMLInputElement,
      true,
    );
    await flushUi();

    findButtonByText(target, 'Pause').click();
    await flushUi();

    const batchCall = mocks.fetchWithCsrf.mock.calls.find(
      (call) => call[0] === '/api/feeds/batch',
    );
    const parsedBatch = JSON.parse(
      (batchCall?.[1] as { body?: string })?.body ?? '{}',
    ) as { action: string; feedIds: string[] };
    expect(parsedBatch.action).toBe('disable');
    expect([...parsedBatch.feedIds].sort()).toEqual([
      'f-ignored-high',
      'f-ignored-tie-a',
    ]);
  });

  it('previews affected saved searches in a confirmation dialog before ungrouping, restores focus on Escape/Cancel, and executes clear_category on Confirm', async () => {
    mocks.fetchWithCsrf = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        action: 'clear_category',
        updated: 2,
        category: '',
        feedIds: ['feed-1', 'feed-2'],
      }),
    });

    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: {
        data: {
          feeds: sampleFeeds(),
          savedSearches: [
            {
              id: 's-multi',
              name: 'Tech Rust',
              query: 'rust category:Tech',
              sort: 'relevance' as const,
              pinned: true,
            },
            {
              id: 's-pure',
              name: 'Pure Tech',
              query: 'category:Tech',
              sort: 'recent' as const,
              pinned: true,
            },
          ],
        },
      },
      context: new Map([['openAddFeed', mocks.openAddFeed]]),
    });
    svelteClient.flushSync();
    await flushUi();

    const ungroupBtn = target.querySelector(
      '[aria-label="Ungroup Tech"]',
    ) as HTMLButtonElement;
    expect(ungroupBtn).not.toBeNull();
    ungroupBtn.focus();
    ungroupBtn.click();
    await flushUi();

    // Batch API should not have been called yet
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    const dialog = target.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Confirm ungrouping Tech');
    expect(dialog?.textContent).toContain('"Tech Rust" → rust');
    expect(dialog?.textContent).toContain('"Pure Tech"');

    // Escape closes dialog and restores focus to Ungroup Tech button
    dispatchEscape();
    await flushUi();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(ungroupBtn);

    // Reopen and confirm ungroup
    ungroupBtn.click();
    await flushUi();
    const confirmBtn = findButtonByText(target, 'Confirm ungroup');
    confirmBtn.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'clear_category',
          category: 'Tech',
        }),
      }),
    );
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement?.id).toBe('feeds-heading');
  });

  it('keeps category Rename and Ungroup controls accessible across Errors, Oldest post, and Last sync sorts', async () => {
    mocks.fetchWithCsrf = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        action: 'rename_category',
        updated: 2,
        category: 'Systems',
        feedIds: ['feed-1', 'feed-2'],
      }),
    });

    const target = mountFeedsPage(sampleFeeds());

    for (const sortLabel of ['Errors', 'Oldest post', 'Last sync']) {
      findButtonByText(target, sortLabel).click();
      await flushUi();

      expect(
        target.querySelector('section[aria-label="Categories"]'),
      ).not.toBeNull();
      expect(target.querySelector('[aria-label="Rename Tech"]')).not.toBeNull();
      expect(
        target.querySelector('[aria-label="Ungroup Tech"]'),
      ).not.toBeNull();
    }

    // Rename Tech -> Systems directly while in Last sync sort
    const renameBtn = target.querySelector(
      '[aria-label="Rename Tech"]',
    ) as HTMLButtonElement;
    renameBtn.click();
    await flushUi();

    const renameInput = target.querySelector(
      'input[aria-label="Category name for Tech"]',
    ) as HTMLInputElement;
    expect(renameInput).not.toBeNull();
    renameInput.value = 'Systems';
    renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    findButtonByText(target, 'Save').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'rename_category',
          category: 'Tech',
          nextCategory: 'Systems',
        }),
      }),
    );
    expect(
      target.querySelector('[aria-label="Rename Systems"]'),
    ).not.toBeNull();
  });

  it('prevents Retry, Enable, and Pause bulk button conflicts across active, paused, error_limit, and config-suspended selections and renders OPML warnings', async () => {
    const target = mountFeedsPage([
      {
        id: 'feed-active',
        url: 'https://active.example/rss',
        title: 'Active Dispatch',
        category: 'Ops',
        enabled: 1,
        error_count: 0,
        unread_count: 1,
        visible_count: 1,
      },
      {
        id: 'feed-paused',
        url: 'https://paused.example/rss',
        title: 'Paused Dispatch',
        category: 'Ops',
        enabled: 0,
        error_count: 0,
        unread_count: 0,
        visible_count: 0,
      },
      {
        id: 'feed-err-limit',
        url: 'https://err.example/rss',
        title: 'Retryable Suspended Dispatch',
        category: 'Ops',
        enabled: 1,
        error_count: 5,
        poll_suspended_reason: 'error_limit',
        last_error: 'HTTP 503',
        unread_count: 0,
        visible_count: 1,
      },
      {
        id: 'feed-gone-410',
        url: 'https://gone.example/rss',
        title: 'Retired Dispatch',
        category: 'Ops',
        enabled: 1,
        error_count: 1,
        poll_suspended_reason: 'gone_410',
        last_error: 'HTTP 410 Gone',
        unread_count: 0,
        visible_count: 1,
      },
    ]);

    const checkboxFor = (label: string) =>
      target.querySelector(
        `input[type="checkbox"][aria-label="Select ${label}"]`,
      ) as HTMLInputElement;

    // 1. Retryable-suspended (error_limit): Retry + Pause enabled, Enable disabled (never conflicting)
    toggleCheckbox(checkboxFor('Retryable Suspended Dispatch'), true);
    await flushUi();
    const bulkRegion = () =>
      target.querySelector(
        '[role="region"][aria-label="Bulk feed actions"]',
      ) as HTMLElement;
    expect(
      findButtonByText(bulkRegion(), 'Retry').getAttribute('aria-disabled'),
    ).toBe('false');
    expect(
      findButtonByText(bulkRegion(), 'Enable').getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      findButtonByText(bulkRegion(), 'Pause').getAttribute('aria-disabled'),
    ).toBe('false');

    // 2. Config-suspended (gone_410): Retry disabled, Enable disabled, Pause enabled, settings recovery link shown
    toggleCheckbox(checkboxFor('Retryable Suspended Dispatch'), false);
    toggleCheckbox(checkboxFor('Retired Dispatch'), true);
    await flushUi();
    expect(
      findButtonByText(bulkRegion(), 'Retry').getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      findButtonByText(bulkRegion(), 'Enable').getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      findButtonByText(bulkRegion(), 'Pause').getAttribute('aria-disabled'),
    ).toBe('false');
    expect(
      bulkRegion().querySelector('a[href="/feeds/feed-gone-410?settings=1"]'),
    ).not.toBeNull();

    // 3. Paused: Enable enabled, Retry + Pause disabled
    toggleCheckbox(checkboxFor('Retired Dispatch'), false);
    toggleCheckbox(checkboxFor('Paused Dispatch'), true);
    await flushUi();
    expect(
      findButtonByText(bulkRegion(), 'Retry').getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      findButtonByText(bulkRegion(), 'Enable').getAttribute('aria-disabled'),
    ).toBe('false');
    expect(
      findButtonByText(bulkRegion(), 'Pause').getAttribute('aria-disabled'),
    ).toBe('true');

    // 4. OPML import renders stripped-selector warnings via shared OpmlImportSummary
    findButtonByText(target, 'Import OPML').click();
    await flushUi();
    const callOptions = mocks.importOpmlWithToasts.mock.calls.at(-1)?.[0] as {
      onResult?: (result: {
        imported: number;
        added: number;
        updated: number;
        unchanged: number;
        errors: string[];
        warnings?: string[];
      }) => void;
    };
    callOptions.onResult?.({
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 0,
      errors: [],
      warnings: [
        'Stripped invalid cssSelector on Active Dispatch: unsupported combinator',
      ],
    });
    await flushUi();
    expect(target.textContent).toContain(
      'Stripped invalid cssSelector on Active Dispatch: unsupported combinator',
    );
  });

  it('renders paused and suspended feeds offline from SHELL_FEED_STATE_CONTEXT_KEY with accurate statusCounts, lifecycle badges, and mobile Jump button', async () => {
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: false });
    const openQuickJump = vi.fn();
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: { data: { feeds: [], userId: 'offline-admin' } },
      context: new Map<unknown, unknown>([
        ['openAddFeed', mocks.openAddFeed],
        ['openQuickJump', openQuickJump],
        [
          SHELL_FEED_STATE_CONTEXT_KEY,
          {
            getFeeds: () => [
              {
                id: 'f-migrated',
                url: 'https://new.example/rss.xml',
                title: 'Migrated Feed',
                category: 'Tech',
                enabled: 1,
                redirected_from_url: 'https://old.example/rss.xml',
                error_count: 0,
                last_fetch_status: 'success',
                unread_count: 3,
                saved_count: 0,
                visible_count: 5,
              },
              {
                id: 'f-reauth',
                url: 'https://private.example/rss.xml',
                title: 'Suspended Auth Feed',
                category: 'Tech',
                enabled: 1,
                poll_suspended_reason: 'auth_redirect',
                error_count: 1,
                last_error: 'Cross-origin redirect requires authorization',
                unread_count: 1,
                saved_count: 0,
                visible_count: 2,
              },
              {
                id: 'f-errored',
                url: 'https://flaky.example/rss.xml',
                title: 'Flaky Active Feed',
                category: 'News',
                enabled: 1,
                error_count: 3,
                last_fetch_status: 'error',
                last_error: 'HTTP 502 Bad Gateway',
                unread_count: 0,
                saved_count: 0,
                visible_count: 1,
              },
              {
                id: 'f-retired',
                url: 'https://gone.example/rss.xml',
                title: 'Retired Feed',
                category: 'Archive',
                enabled: 1,
                poll_suspended_reason: 'gone_410',
                last_http_status: 410,
                error_count: 0,
                unread_count: 0,
                saved_count: 2,
                visible_count: 2,
              },
              {
                id: 'f-autopaused',
                url: 'https://dead.example/rss.xml',
                title: 'Auto Paused Feed',
                category: 'Archive',
                enabled: 1,
                poll_suspended_reason: 'error_threshold',
                error_count: 12,
                last_error: 'Repeated upstream timeouts',
                unread_count: 0,
                saved_count: 0,
                visible_count: 1,
              },
              {
                id: 'f-manual-paused',
                url: 'https://paused.example/rss.xml',
                title: 'Manually Paused Feed',
                category: 'Archive',
                enabled: 0,
                error_count: 0,
                unread_count: 0,
                saved_count: 1,
                visible_count: 1,
              },
            ],
            getFeedCategories: () => ['Tech', 'News', 'Archive'],
            getSavedSearches: () => [],
            getUserId: () => 'offline-admin',
            getTotalFeeds: () => 6,
            getPausedFeeds: () => 1,
          },
        ],
      ]),
    });
    svelteClient.flushSync();
    await flushUi();

    // Verify statusCounts: All (6), Active (2), Suspended (3), Paused (1), Errored (1)
    expect(findButtonByText(target, 'All (6)')).toBeDefined();
    expect(findButtonByText(target, 'Active (2)')).toBeDefined();
    expect(findButtonByText(target, 'Suspended (3)')).toBeDefined();
    expect(findButtonByText(target, 'Paused (1)')).toBeDefined();
    expect(findButtonByText(target, 'Errored (1)')).toBeDefined();

    // Verify lifecycle, suspension, paused, and redirect badges
    expect(target.textContent).toContain('Migrated from old.example');
    expect(target.textContent).toContain('Reauth needed');
    expect(target.textContent).toContain('Retired (410)');
    expect(target.textContent).toContain('Auto-paused');
    expect(target.textContent).toContain('Manually Paused Feed');

    // Verify mobile Jump button in StreamHeader invokes openQuickJump
    const jumpBtn = target.querySelector<HTMLButtonElement>(
      '[data-quick-jump-trigger]',
    );
    expect(jumpBtn).not.toBeNull();
    jumpBtn!.click();
    expect(openQuickJump).toHaveBeenCalledTimes(1);
  });
  it('displays per-outline OPML warnings inside OpmlImportSummary, imports remote OPML URLs inline, and supports inline + bulk Export OPML filters on /feeds', async () => {
    const target = mountFeedsPage([
      {
        id: 'feed-active-tech',
        url: 'https://tech.example/rss.xml',
        title: 'Tech Active',
        category: 'Tech',
        enabled: 1,
        error_count: 0,
        health_status: 'healthy',
        unread_count: 4,
        saved_count: 0,
        visible_count: 10,
      },
      {
        id: 'feed-paused-tech',
        url: 'https://paused.example/rss.xml',
        title: 'Tech Paused',
        category: 'Tech',
        enabled: 0,
        error_count: 0,
        health_status: 'disabled',
        unread_count: 0,
        saved_count: 0,
        visible_count: 2,
      },
      {
        id: 'feed-410-news',
        url: 'https://retired.example/rss.xml',
        title: 'Retired News',
        category: 'News',
        enabled: 1,
        poll_suspended_reason: 'gone_410',
        error_count: 1,
        health_status: 'suspended',
        unread_count: 1,
        saved_count: 0,
        visible_count: 3,
      } as TestFeed,
    ]);

    // 1. Inline remote OPML URL submission surfaces invalid fmmCssSelector warning via OpmlImportSummary.svelte
    const urlInput = document.getElementById(
      'feeds-remote-opml-url',
    ) as HTMLInputElement;
    expect(urlInput).not.toBeNull();
    urlInput.value = 'https://example.org/team-feeds.opml';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const importUrlBtn = findButtonByText(target, 'Import URL');
    expect(importUrlBtn.getAttribute('aria-disabled')).not.toBe('true');
    importUrlBtn.click();
    await flushUi();

    expect(mocks.importOpmlUrlWithToasts).toHaveBeenCalledTimes(1);
    expect(mocks.importOpmlUrlWithToasts.mock.calls[0]?.[0]).toBe(
      'https://example.org/team-feeds.opml',
    );
    const remoteCallOpts = mocks.importOpmlUrlWithToasts.mock.calls[0]?.[1] as {
      onStart?: () => void;
      onResult?: (res: {
        imported: number;
        added: number;
        updated: number;
        unchanged: number;
        errors: string[];
        warnings?: string[];
      }) => void;
    };
    remoteCallOpts.onStart?.();
    remoteCallOpts.onResult?.({
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 0,
      errors: [],
      warnings: [
        'Ignored invalid fmmCssSelector "div[" on https://tech.example/rss.xml; imported subscription without custom selector.',
      ],
    });
    await flushUi();

    expect(target.textContent).toContain('OPML import summary');
    expect(target.textContent).toContain(
      'Ignored invalid fmmCssSelector "div[" on https://tech.example/rss.xml',
    );
    findButtonByText(target, 'Dismiss').click();
    await flushUi();

    // 2. Inline Export OPML menu exposes Active only, All subscriptions, and category filters in <= 2 clicks
    const exportTrigger = document.getElementById(
      'feeds-export-opml-trigger',
    ) as HTMLButtonElement;
    expect(exportTrigger).not.toBeNull();
    expect(exportTrigger.getAttribute('aria-expanded')).toBe('false');
    exportTrigger.click();
    await flushUi();

    expect(exportTrigger.getAttribute('aria-expanded')).toBe('true');
    const exportMenu = document.getElementById('feeds-export-opml-menu');
    expect(exportMenu).not.toBeNull();
    const menuHrefs = Array.from(exportMenu!.querySelectorAll('a')).map((a) =>
      a.getAttribute('href'),
    );
    expect(menuHrefs).toContain('/api/opml/export?status=active');
    expect(menuHrefs).toContain('/api/opml/export?status=all');
    expect(menuHrefs).toContain('/api/opml/export?status=active&category=Tech');

    // Pressing Escape closes the menu and restores focus to Export OPML trigger
    dispatchEscape(exportMenu!);
    await flushUi();
    expect(document.getElementById('feeds-export-opml-menu')).toBeNull();
    expect(document.activeElement).toBe(exportTrigger);

    // 3. Selecting feeds exposes Export OPML in bulk selection actions with all selected statuses
    findButtonByText(target, 'Select shown').click();
    await flushUi();

    const bulkRegion = target.querySelector('[aria-label="Bulk feed actions"]');
    expect(bulkRegion).not.toBeNull();
    expect(bulkRegion?.textContent).toContain('Includes 2 inactive in export');
    const bulkExportLink = Array.from(bulkRegion!.querySelectorAll('a')).find(
      (a) => a.textContent?.trim() === 'Export OPML (3)',
    );
    expect(bulkExportLink).not.toBeUndefined();
    expect(bulkExportLink?.getAttribute('href')).toBe(
      '/api/opml/export?status=all&id=feed-active-tech&id=feed-paused-tech&id=feed-410-news',
    );

    // Selecting only an active feed hides the inactive notice and updates the count label
    findButtonByText(bulkRegion!, 'Clear').click();
    await flushUi();
    const activeCheckbox = target.querySelector(
      'input[type="checkbox"][aria-label="Select Tech Active"]',
    ) as HTMLInputElement | null;
    expect(activeCheckbox).not.toBeNull();
    toggleCheckbox(activeCheckbox!, true);
    await flushUi();

    const activeOnlyBulkRegion = target.querySelector(
      '[aria-label="Bulk feed actions"]',
    );
    expect(activeOnlyBulkRegion).not.toBeNull();
    expect(activeOnlyBulkRegion?.textContent).not.toContain(
      'inactive in export',
    );
    const activeOnlyExportLink = Array.from(
      activeOnlyBulkRegion!.querySelectorAll('a'),
    ).find((a) => a.textContent?.trim() === 'Export OPML (1)');
    expect(activeOnlyExportLink?.getAttribute('href')).toBe(
      '/api/opml/export?status=all&id=feed-active-tech',
    );
  });

  it('blocks batch and single-feed category mutations while offline and prevents concurrent batch actions while category save is pending', async () => {
    const target = mountFeedsPage([
      {
        id: 'feed-1',
        url: 'https://alpha.example/rss.xml',
        title: 'Alpha Feed',
        category: 'Tech',
        enabled: true,
        error_count: 0,
        unread_count: 2,
        visible_count: 2,
      },
    ]);
    await flushUi();

    const originalOnLine = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => false,
    });

    try {
      // 1. Offline single-feed category edit is blocked without network call and restores focus
      const editBtn = document.getElementById(
        'feed-edit-category-feed-1',
      ) as HTMLButtonElement;
      editBtn.click();
      await flushUi();

      const catInput = document.getElementById(
        'feed-category-input-feed-1',
      ) as HTMLInputElement;
      catInput.focus();
      catInput.value = 'Security';
      catInput.dispatchEvent(new Event('input', { bubbles: true }));
      await flushUi();

      catInput
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flushUi();

      expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
      expect(mocks.addToast).toHaveBeenCalledWith(
        'Cannot update category while offline. Reconnect and try again.',
        'error',
      );
      expect(document.activeElement).toBe(catInput);

      // Cancel inline edit so we can test offline batch action
      findButtonByText(catInput.closest('form')!, 'Cancel').click();
      await flushUi();

      // 2. Offline batch action is blocked without network call and preserves selection
      findButtonByText(target, 'Select shown').click();
      await flushUi();
      const bulkRegion = target.querySelector(
        '[aria-label="Bulk feed actions"]',
      ) as HTMLElement;
      const pauseBtn = findButtonByText(bulkRegion, 'Pause');
      pauseBtn.focus();
      pauseBtn.click();
      await flushUi();

      expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
      expect(mocks.addToast).toHaveBeenCalledWith(
        'Cannot update feeds while offline. Reconnect and try again.',
        'error',
      );
      expect(document.activeElement).toBe(pauseBtn);
    } finally {
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        get: () => originalOnLine,
      });
    }

    // 3. Concurrent batch action is blocked while a single-feed category save is in flight
    let resolvePatch!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve;
        }),
    );

    const editBtn = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    editBtn.click();
    await flushUi();
    const catInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    catInput.value = 'Engineering';
    catInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    catInput
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

    // Attempt batch Pause while savingCategory is true -> must be ignored
    const bulkRegion = target.querySelector(
      '[aria-label="Bulk feed actions"]',
    ) as HTMLElement;
    findButtonByText(bulkRegion, 'Pause').click();
    await flushUi();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

    resolvePatch({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });
    await flushUi();
  });

  it('renders inline Refresh, Pause/Resume, and Settings quick actions and pins the bulk actions bar', async () => {
    const feeds = sampleFeeds([
      {
        id: 'feed-active',
        url: 'https://lobste.rs/rss',
        title: 'Lobsters',
        category: 'Engineering',
        enabled: 1,
      },
      {
        id: 'feed-paused',
        url: 'https://jvns.ca/atom.xml',
        title: 'Julia Evans',
        category: 'Engineering',
        enabled: 0,
      },
      {
        id: 'feed-suspended',
        url: 'https://private.example.com/feed.xml',
        title: 'Private Feed',
        category: 'Engineering',
        enabled: 1,
        auth_password_unreadable: true,
      },
    ]);
    const target = mountFeedsPage(feeds);

    // Active feed card controls
    const activeRefresh = document.getElementById(
      'feed-refresh-feed-active',
    ) as HTMLButtonElement;
    const activeToggle = document.getElementById(
      'feed-toggle-enabled-feed-active',
    ) as HTMLButtonElement;
    const activeSettings = document.getElementById(
      'feed-settings-feed-active',
    ) as HTMLAnchorElement;

    expect(activeRefresh.textContent?.trim()).toBe('Refresh');
    expect(activeRefresh.getAttribute('aria-disabled')).toBe('false');
    expect(activeRefresh.getAttribute('aria-busy')).toBe('false');
    expect(activeRefresh.hasAttribute('aria-pressed')).toBe(false);

    expect(activeToggle.textContent?.trim()).toBe('Pause');
    expect(activeToggle.getAttribute('aria-disabled')).toBe('false');
    expect(activeToggle.hasAttribute('aria-pressed')).toBe(false);

    expect(activeSettings.textContent?.trim()).toBe('Settings');
    expect(activeSettings.getAttribute('href')).toBe(
      '/feeds/feed-active?settings=1',
    );

    // Paused feed disables Refresh and shows Resume
    const pausedRefresh = document.getElementById(
      'feed-refresh-feed-paused',
    ) as HTMLButtonElement;
    const pausedToggle = document.getElementById(
      'feed-toggle-enabled-feed-paused',
    ) as HTMLButtonElement;
    expect(pausedRefresh.getAttribute('aria-disabled')).toBe('true');
    expect(pausedToggle.textContent?.trim()).toBe('Resume');
    expect(pausedToggle.hasAttribute('aria-pressed')).toBe(false);

    pausedRefresh.click();
    await flushUi();
    expect(mocks.syncFeed).not.toHaveBeenCalled();

    // Config-suspended feed disables Refresh so users go through Settings
    const suspendedRefresh = document.getElementById(
      'feed-refresh-feed-suspended',
    ) as HTMLButtonElement;
    expect(suspendedRefresh.getAttribute('aria-disabled')).toBe('true');
    suspendedRefresh.click();
    await flushUi();
    expect(mocks.syncFeed).not.toHaveBeenCalled();

    // Selecting a feed reveals the sticky bulk actions bar
    const checkbox = target.querySelector(
      'input[aria-label="Select Lobsters"]',
    ) as HTMLInputElement;
    toggleCheckbox(checkbox, true);
    await flushUi();

    const bulkRegion = target.querySelector(
      '[aria-label="Bulk feed actions"]',
    ) as HTMLElement;
    expect(bulkRegion).not.toBeNull();
    expect(bulkRegion.className).toContain('sticky');
    expect(bulkRegion.className).toContain('top-3');
    expect(bulkRegion.className).toContain('z-20');
    expect(bulkRegion.className).toContain('shadow-lg');
    expect(bulkRegion.className).toContain('glass-card');
  });

  it('refreshes a single feed with busy state, data reload, and focus retention', async () => {
    mountFeedsPage();

    let resolveSync!: (value: string) => void;
    mocks.syncFeed.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSync = resolve;
        }),
    );

    const refreshBtn1 = document.getElementById(
      'feed-refresh-feed-1',
    ) as HTMLButtonElement;
    const refreshBtn2 = document.getElementById(
      'feed-refresh-feed-2',
    ) as HTMLButtonElement;

    refreshBtn1.focus();
    refreshBtn1.click();
    await flushUi();

    expect(mocks.syncFeed).toHaveBeenCalledTimes(1);
    expect(mocks.syncFeed).toHaveBeenCalledWith('feed-1');
    expect(refreshBtn1.getAttribute('aria-busy')).toBe('true');
    expect(refreshBtn1.getAttribute('aria-disabled')).toBe('true');
    expect(refreshBtn1.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Refreshing…',
    );
    expect(refreshBtn2.getAttribute('aria-disabled')).toBe('true');

    // Overlapping click on another feed's Refresh is ignored while busy
    refreshBtn2.click();
    await flushUi();
    expect(mocks.syncFeed).toHaveBeenCalledTimes(1);

    resolveSync('synced');
    await flushUi();

    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(refreshBtn1.getAttribute('aria-busy')).toBe('false');
    expect(refreshBtn1.getAttribute('aria-disabled')).toBe('false');
    expect(document.activeElement).toBe(refreshBtn1);
  });

  it('pauses and resumes individual feeds via PATCH, cancels syncs on pause, blocks concurrent mutations, and restores focus', async () => {
    const feeds = sampleFeeds([
      {
        id: 'feed-1',
        url: 'https://alpha.example.com/rss.xml',
        title: 'Alpha News',
        category: 'Tech',
        enabled: 1,
      },
      {
        id: 'feed-2',
        url: 'https://beta.example.com/feed.xml',
        title: 'Beta Dispatch',
        category: 'Tech',
        enabled: 0,
      },
    ]);
    mountFeedsPage(feeds);

    let resolvePause!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePause = resolve;
        }),
    );

    const pauseBtn = document.getElementById(
      'feed-toggle-enabled-feed-1',
    ) as HTMLButtonElement;
    const resumeBtn = document.getElementById(
      'feed-toggle-enabled-feed-2',
    ) as HTMLButtonElement;

    pauseBtn.focus();
    pauseBtn.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ enabled: false }),
      }),
    );
    expect(pauseBtn.getAttribute('aria-busy')).toBe('true');
    expect(pauseBtn.getAttribute('aria-disabled')).toBe('true');
    expect(resumeBtn.getAttribute('aria-disabled')).toBe('true');

    // Concurrent mutation while togglingFeedId is active is blocked
    resumeBtn.click();
    await flushUi();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

    resolvePause({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });
    await flushUi();

    expect(mocks.cancelFeedSync).toHaveBeenCalledWith(['feed-1']);
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'admin',
      ['feed-1'],
      { type: 'update', enabled: false },
      { resumed: false },
    );
    expect(mocks.addToast).toHaveBeenCalledWith('Paused Alpha News', 'success');
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(
      document.getElementById('feed-toggle-enabled-feed-1'),
    );

    // Resume the paused feed
    mocks.cancelFeedSync.mockClear();
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });

    const resumeTarget = document.getElementById(
      'feed-toggle-enabled-feed-2',
    ) as HTMLButtonElement;
    resumeTarget.focus();
    resumeTarget.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-2',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ enabled: true }),
      }),
    );
    expect(mocks.cancelFeedSync).not.toHaveBeenCalled();
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-2'],
      { type: 'update', enabled: true },
      { resumed: true },
    );
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Resumed Beta Dispatch',
      'success',
    );
    expect(document.activeElement).toBe(
      document.getElementById('feed-toggle-enabled-feed-2'),
    );
  });

  it('blocks per-feed Pause/Resume when offline and restores focus', async () => {
    mountFeedsPage();

    const originalOnLine = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => false,
    });

    try {
      const pauseBtn = document.getElementById(
        'feed-toggle-enabled-feed-1',
      ) as HTMLButtonElement;
      pauseBtn.focus();
      pauseBtn.click();
      await flushUi();

      expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
      expect(mocks.addToast).toHaveBeenCalledWith(
        'Cannot pause feed while offline. Reconnect and try again.',
        'error',
      );
      expect(document.activeElement).toBe(pauseBtn);
    } finally {
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        get: () => originalOnLine,
      });
    }
  });

  it('always opens FeedConfirmDialog for Ungroup with total and hidden feed counts, cancels cleanly, and restores focus', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'tech-1',
          url: 'https://tech1.example/rss',
          title: 'Daring Fireball',
          category: 'Tech',
          enabled: 0,
        },
        {
          id: 'tech-2',
          url: 'https://tech2.example/rss',
          title: 'Lobsters',
          category: 'Tech',
          enabled: 0,
        },
        {
          id: 'tech-3',
          url: 'https://tech3.example/rss',
          title: 'LWN',
          category: 'Tech',
          enabled: 1,
        },
        {
          id: 'tech-4',
          url: 'https://tech4.example/rss',
          title: 'Ars Technica',
          category: 'Tech',
          enabled: 1,
        },
      ]),
    );

    // Unfiltered: Ungroup still opens FeedConfirmDialog even with no saved searches
    const ungroupBtn = document.getElementById(
      'feed-group-ungroup-btn-Tech',
    ) as HTMLButtonElement;
    ungroupBtn.focus();
    ungroupBtn.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    const unfilteredDialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    expect(unfilteredDialog).not.toBeNull();
    expect(unfilteredDialog.textContent).toContain('Confirm ungrouping Tech');
    expect(unfilteredDialog.textContent).toContain(
      'Ungrouping Tech moves all 4 feeds in this category to Unsorted.',
    );

    // Cancel sends no request and restores focus to Ungroup button
    findButtonByText(unfilteredDialog, 'Cancel').click();
    await flushUi();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(ungroupBtn);

    // Filter to Paused (2 of 4 visible -> 2 hidden)
    findButtonByText(target, 'Paused (2)').click();
    await flushUi();

    const filteredUngroupBtn = document.getElementById(
      'feed-group-ungroup-btn-Tech',
    ) as HTMLButtonElement;
    filteredUngroupBtn.focus();
    filteredUngroupBtn.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    const filteredDialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    expect(filteredDialog).not.toBeNull();
    expect(filteredDialog.textContent).toContain(
      'Ungrouping Tech moves all 4 feeds in this category to Unsorted, including 2 feeds hidden by your current filter.',
    );

    findButtonByText(filteredDialog, 'Cancel').click();
    await flushUi();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(filteredUngroupBtn);
  });

  it('visually separates Select shown from Rename and warning-styled Ungroup across category and flat sorts when filtered', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'tech-1',
          url: 'https://tech1.example/rss',
          title: 'Paused Tech',
          category: 'Tech',
          enabled: 0,
        },
        {
          id: 'tech-2',
          url: 'https://tech2.example/rss',
          title: 'Active Tech',
          category: 'Tech',
          enabled: 1,
        },
      ]),
    );

    // Unfiltered category sort shows Select all
    const techSectionUnfiltered = target.querySelector(
      '[data-feed-category-section="Tech"]',
    ) as HTMLElement;
    expect(
      techSectionUnfiltered.querySelector('[aria-label="Select all in Tech"]'),
    ).not.toBeNull();
    const ungroupBtn = document.getElementById(
      'feed-group-ungroup-btn-Tech',
    ) as HTMLButtonElement;
    expect(ungroupBtn.className).toContain('preset-tonal-warning');
    expect(
      techSectionUnfiltered.querySelector('[data-category-action-divider]'),
    ).not.toBeNull();

    // Filter to Paused -> category header switches to Select shown / Deselect shown
    findButtonByText(target, 'Paused (1)').click();
    await flushUi();

    const techSectionFiltered = target.querySelector(
      '[data-feed-category-section="Tech"]',
    ) as HTMLElement;
    const selectShownCatBtn = techSectionFiltered.querySelector(
      '[aria-label="Select shown in Tech"]',
    ) as HTMLButtonElement;
    expect(selectShownCatBtn).not.toBeNull();
    expect(selectShownCatBtn.textContent?.trim()).toBe('Select shown');
    expect(
      techSectionFiltered.querySelector('[data-category-action-divider]'),
    ).not.toBeNull();

    // Selecting toggles label to Deselect shown
    selectShownCatBtn.click();
    await flushUi();
    expect(
      techSectionFiltered.querySelector(
        '[aria-label="Deselect shown in Tech"]',
      ),
    ).not.toBeNull();

    // Switch to flat sort (Errors) -> same separation and Select/Deselect shown label
    findButtonByText(target, 'Errors').click();
    await flushUi();

    const flatCategories = target.querySelector(
      'section[aria-label="Categories"]',
    ) as HTMLElement;
    expect(
      flatCategories.querySelector('[aria-label="Deselect shown in Tech"]'),
    ).not.toBeNull();
    expect(
      flatCategories.querySelector('[data-category-action-divider]'),
    ).not.toBeNull();
    const flatUngroupBtn = flatCategories.querySelector(
      '[aria-label="Ungroup Tech"]',
    ) as HTMLButtonElement;
    expect(flatUngroupBtn.className).toContain('preset-tonal-warning');
  });

  it('prunes hidden selections on query and statusFilter changes, resets batch delete confirmation, and notifies via info toast', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'feed-a',
          url: 'https://a.example/rss',
          title: 'Alpha Paused',
          category: 'Tech',
          enabled: 0,
        },
        {
          id: 'feed-b',
          url: 'https://b.example/rss',
          title: 'Beta Active',
          category: 'Tech',
          enabled: 1,
        },
        {
          id: 'feed-c',
          url: 'https://c.example/rss',
          title: 'Gamma Active',
          category: 'News',
          enabled: 1,
        },
      ]),
    );

    // Select all 3 feeds and open batch delete confirmation
    findButtonByText(target, 'Select shown').click();
    await flushUi();
    findButtonByText(target, 'Delete').click();
    await flushUi();
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();

    // Switch status filter to Paused -> drops 2 active feeds, resets delete dialog, shows info toast
    findButtonByText(target, 'Paused (1)').click();
    await flushUi();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Cleared 2 hidden selections',
      'info',
    );
    const bulkRegion = target.querySelector(
      '[aria-label="Bulk feed actions"]',
    ) as HTMLElement;
    expect(bulkRegion.textContent?.replace(/\s+/g, ' ')).toContain(
      '1 feed selected',
    );

    // Subsequent bulk action only sends visible selected feed ID
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ updated: 1 }),
    });
    findButtonByText(bulkRegion, 'Clear category').click();
    await flushUi();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          feedIds: ['feed-a'],
          action: 'set_category',
          category: '',
        }),
      }),
    );

    // Reset to All, select all 3 again, and narrow via search query
    findButtonByText(target, 'All (3)').click();
    await flushUi();
    findButtonByText(target, 'Select shown').click();
    await flushUi();

    const searchInput = target.querySelector(
      'input[placeholder="Search feeds"]',
    ) as HTMLInputElement;
    setInputValue(searchInput, 'Gamma');
    await flushUi();

    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Cleared 2 hidden selections',
      'info',
    );
    expect(
      target
        .querySelector('[aria-label="Bulk feed actions"]')
        ?.textContent?.replace(/\s+/g, ' '),
    ).toContain('1 feed selected');
  });

  it('disables Set category when batchCategory is empty and exposes a separate Clear category action guarded by categorized selections', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'feed-unsorted',
          url: 'https://unsorted.example/rss',
          title: 'Unsorted Feed',
          category: null,
          enabled: 1,
        },
        {
          id: 'feed-tech',
          url: 'https://tech.example/rss',
          title: 'Tech Feed',
          category: 'Tech',
          enabled: 1,
        },
      ]),
    );

    // Select only the uncategorized feed
    const unsortedCheckbox = target.querySelector(
      'input[aria-label="Select Unsorted Feed"]',
    ) as HTMLInputElement;
    toggleCheckbox(unsortedCheckbox, true);
    await flushUi();

    const bulkRegion = target.querySelector(
      '[aria-label="Bulk feed actions"]',
    ) as HTMLElement;
    const categoryInput = bulkRegion.querySelector(
      'input[aria-label="Category for selected feeds"]',
    ) as HTMLInputElement;
    expect(categoryInput.getAttribute('placeholder')).toBe('Category name');

    const setCategoryBtn = findButtonByText(bulkRegion, 'Set category');
    const clearCategoryBtn = findButtonByText(bulkRegion, 'Clear category');
    expect(setCategoryBtn.getAttribute('aria-disabled')).toBe('true');
    expect(clearCategoryBtn.getAttribute('aria-disabled')).toBe('true');

    // Clicking Set category, pressing Enter with empty/whitespace input, or clicking disabled Clear category makes no request
    setCategoryBtn.click();
    dispatchEnterSubmit(categoryInput);
    setInputValue(categoryInput, '   ');
    await flushUi();
    expect(setCategoryBtn.getAttribute('aria-disabled')).toBe('true');
    setCategoryBtn.click();
    dispatchEnterSubmit(categoryInput);
    clearCategoryBtn.click();
    await flushUi();
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    // Now also select the categorized feed -> Clear category becomes enabled
    const techCheckbox = target.querySelector(
      'input[aria-label="Select Tech Feed"]',
    ) as HTMLInputElement;
    toggleCheckbox(techCheckbox, true);
    await flushUi();

    expect(clearCategoryBtn.getAttribute('aria-disabled')).toBe('false');
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ updated: 2 }),
    });
    clearCategoryBtn.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          feedIds: ['feed-unsorted', 'feed-tech'],
          action: 'set_category',
          category: '',
        }),
      }),
    );
  });

  it('triggers global feed refresh via Refresh all button in header, guards double-clicks, and refreshes on success', async () => {
    let resolveSync!: (ok: boolean) => void;
    mocks.syncFeeds.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSync = resolve;
        }),
    );

    const target = mountFeedsPage();
    const refreshBtn = findButtonByText(target, 'Refresh all');
    refreshBtn.focus();
    refreshBtn.click();
    await flushUi();

    expect(mocks.syncFeeds).toHaveBeenCalledTimes(1);
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');

    // Second click while in flight is ignored
    refreshBtn.click();
    await flushUi();
    expect(mocks.syncFeeds).toHaveBeenCalledTimes(1);

    resolveSync(true);
    await flushUi();

    expect(refreshBtn.getAttribute('aria-disabled')).toBe('false');
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(refreshBtn);

    // Failed or offline syncFeeds returning false skips refreshAll
    mocks.syncFeeds.mockResolvedValueOnce(false);
    refreshBtn.click();
    await flushUi();
    expect(mocks.syncFeeds).toHaveBeenCalledTimes(2);
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
  });

  it('opens the Add feed modal once with initialSubscribeUrl and strips subscribe via replaceState', async () => {
    const replaceState = vi.fn();
    const originalLocation = window.location;
    const originalHistory = window.history;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: 'http://localhost/feeds?subscribe=https%3A%2F%2Fexample.com%2Ffeed.xml&filter=tech#top',
        pathname: '/feeds',
        search: '?subscribe=https%3A%2F%2Fexample.com%2Ffeed.xml&filter=tech',
        hash: '#top',
      },
    });
    Object.defineProperty(window, 'history', {
      configurable: true,
      value: {
        state: { idx: 1 },
        replaceState,
      },
    });

    try {
      const target = document.getElementById('app') as HTMLElement;
      mountedInstance = svelteClient.mount(FeedsPageComponent, {
        target,
        props: {
          data: {
            feeds: sampleFeeds(),
            initialSubscribeUrl: 'https://example.com/feed.xml',
          },
        },
        context: new Map([['openAddFeed', mocks.openAddFeed]]),
      });
      await flushUi();

      expect(mocks.openAddFeed).toHaveBeenCalledTimes(1);
      expect(mocks.openAddFeed).toHaveBeenCalledWith(
        'https://example.com/feed.xml',
      );
      expect(replaceState).toHaveBeenCalledTimes(1);
      expect(replaceState).toHaveBeenCalledWith(
        { idx: 1 },
        '',
        '/feeds?filter=tech#top',
      );

      // Manual Add feed click opens without an initial URL argument
      const addFeedBtn = findButtonByText(target, 'Add feed');
      addFeedBtn.click();
      await flushUi();
      expect(mocks.openAddFeed).toHaveBeenCalledTimes(2);
      expect(mocks.openAddFeed).toHaveBeenLastCalledWith();
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
      Object.defineProperty(window, 'history', {
        configurable: true,
        value: originalHistory,
      });
    }
  });

  it('does not auto-open the Add feed modal when initialSubscribeUrl is empty', async () => {
    const replaceState = vi.fn();
    const originalHistory = window.history;
    Object.defineProperty(window, 'history', {
      configurable: true,
      value: {
        state: null,
        replaceState,
      },
    });

    try {
      const target = document.getElementById('app') as HTMLElement;
      mountedInstance = svelteClient.mount(FeedsPageComponent, {
        target,
        props: {
          data: {
            feeds: sampleFeeds(),
            initialSubscribeUrl: '',
          },
        },
        context: new Map([['openAddFeed', mocks.openAddFeed]]),
      });
      await flushUi();

      expect(mocks.openAddFeed).not.toHaveBeenCalled();
      expect(replaceState).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'history', {
        configurable: true,
        value: originalHistory,
      });
    }
  });

  it('strips share_url, share_text, and share_title via replaceState while preserving other query params and hash', async () => {
    const replaceState = vi.fn();
    const originalLocation = window.location;
    const originalHistory = window.history;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: 'http://localhost/feeds?share_url=https%3A%2F%2Fexample.com%2Ffeed.xml&share_text=Read+this&share_title=Example&filter=tech#top',
        pathname: '/feeds',
        search:
          '?share_url=https%3A%2F%2Fexample.com%2Ffeed.xml&share_text=Read+this&share_title=Example&filter=tech',
        hash: '#top',
      },
    });
    Object.defineProperty(window, 'history', {
      configurable: true,
      value: {
        state: { idx: 2 },
        replaceState,
      },
    });

    try {
      const target = document.getElementById('app') as HTMLElement;
      mountedInstance = svelteClient.mount(FeedsPageComponent, {
        target,
        props: {
          data: {
            feeds: sampleFeeds(),
            initialSubscribeUrl: 'https://example.com/feed.xml',
          },
        },
        context: new Map([['openAddFeed', mocks.openAddFeed]]),
      });
      await flushUi();

      expect(mocks.openAddFeed).toHaveBeenCalledTimes(1);
      expect(mocks.openAddFeed).toHaveBeenCalledWith(
        'https://example.com/feed.xml',
      );
      expect(replaceState).toHaveBeenCalledTimes(1);
      expect(replaceState).toHaveBeenCalledWith(
        { idx: 2 },
        '',
        '/feeds?filter=tech#top',
      );
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
      Object.defineProperty(window, 'history', {
        configurable: true,
        value: originalHistory,
      });
    }
  });

  it('strips unconsumed share params on mount without opening the modal when plain text has no URL', async () => {
    const replaceState = vi.fn();
    const originalLocation = window.location;
    const originalHistory = window.history;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: 'http://localhost/feeds?share_text=Just+plain+text&share_title=Note&filter=tech#top',
        pathname: '/feeds',
        search: '?share_text=Just+plain+text&share_title=Note&filter=tech',
        hash: '#top',
      },
    });
    Object.defineProperty(window, 'history', {
      configurable: true,
      value: {
        state: { idx: 3 },
        replaceState,
      },
    });

    try {
      const target = document.getElementById('app') as HTMLElement;
      mountedInstance = svelteClient.mount(FeedsPageComponent, {
        target,
        props: {
          data: {
            feeds: sampleFeeds(),
            initialSubscribeUrl: '',
          },
        },
        context: new Map([['openAddFeed', mocks.openAddFeed]]),
      });
      await flushUi();

      expect(mocks.openAddFeed).not.toHaveBeenCalled();
      expect(replaceState).toHaveBeenCalledTimes(1);
      expect(replaceState).toHaveBeenCalledWith(
        { idx: 3 },
        '',
        '/feeds?filter=tech#top',
      );
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
      Object.defineProperty(window, 'history', {
        configurable: true,
        value: originalHistory,
      });
    }
  });

  it('keeps handoff query params and shows an inline offline notice when offlineFallback is true, stripping params only on dismiss', async () => {
    const replaceState = vi.fn();
    const reload = vi.fn();
    const originalLocation = window.location;
    const originalHistory = window.history;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: 'http://localhost/feeds?subscribe=https%3A%2F%2Fexample.com%2Ffeed.xml&filter=tech#top',
        pathname: '/feeds',
        search: '?subscribe=https%3A%2F%2Fexample.com%2Ffeed.xml&filter=tech',
        hash: '#top',
        reload,
      },
    });
    Object.defineProperty(window, 'history', {
      configurable: true,
      value: {
        state: { idx: 4 },
        replaceState,
      },
    });

    try {
      const target = document.getElementById('app') as HTMLElement;
      mountedInstance = svelteClient.mount(FeedsPageComponent, {
        target,
        props: {
          data: {
            feeds: [],
            offlineFallback: true,
            initialSubscribeUrl: 'https://example.com/feed.xml',
          },
        },
        context: new Map([['openAddFeed', mocks.openAddFeed]]),
      });
      await flushUi();

      expect(mocks.openAddFeed).not.toHaveBeenCalled();
      expect(replaceState).not.toHaveBeenCalled();

      const notice = target.querySelector('[data-feed-offline-handoff-notice]');
      expect(notice).not.toBeNull();
      expect(notice?.getAttribute('role')).toBe('status');
      expect(notice?.textContent).toContain(
        'Subscribing to a new feed requires a connection.',
      );
      expect(
        notice?.querySelector('[data-feed-offline-handoff-url]')?.textContent,
      ).toBe('https://example.com/feed.xml');

      const reloadBtn = findButtonByText(
        notice as HTMLElement,
        'Reload online',
      );
      reloadBtn.click();
      await flushUi();
      expect(reload).toHaveBeenCalledTimes(1);
      expect(replaceState).not.toHaveBeenCalled();

      const dismissBtn = findButtonByText(notice as HTMLElement, 'Dismiss');
      dismissBtn.click();
      await flushUi();

      expect(
        target.querySelector('[data-feed-offline-handoff-notice]'),
      ).toBeNull();
      expect(replaceState).toHaveBeenCalledTimes(1);
      expect(replaceState).toHaveBeenCalledWith(
        { idx: 4 },
        '',
        '/feeds?filter=tech#top',
      );
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
      Object.defineProperty(window, 'history', {
        configurable: true,
        value: originalHistory,
      });
    }
  });

  it('keeps handoff query params and shows the inline offline notice when navigator.onLine is false', async () => {
    const replaceState = vi.fn();
    const originalLocation = window.location;
    const originalHistory = window.history;
    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => false,
    });
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: 'http://localhost/feeds?share_url=https%3A%2F%2Fblog.example.org%2Frss&filter=tech',
        pathname: '/feeds',
        search: '?share_url=https%3A%2F%2Fblog.example.org%2Frss&filter=tech',
        hash: '',
        reload: vi.fn(),
      },
    });
    Object.defineProperty(window, 'history', {
      configurable: true,
      value: {
        state: { idx: 5 },
        replaceState,
      },
    });

    try {
      const target = document.getElementById('app') as HTMLElement;
      mountedInstance = svelteClient.mount(FeedsPageComponent, {
        target,
        props: {
          data: {
            feeds: sampleFeeds(),
            initialSubscribeUrl: 'https://blog.example.org/rss',
          },
        },
        context: new Map([['openAddFeed', mocks.openAddFeed]]),
      });
      await flushUi();

      expect(mocks.openAddFeed).not.toHaveBeenCalled();
      expect(replaceState).not.toHaveBeenCalled();
      const notice = target.querySelector('[data-feed-offline-handoff-notice]');
      expect(notice).not.toBeNull();
      expect(
        notice?.querySelector('[data-feed-offline-handoff-url]')?.textContent,
      ).toBe('https://blog.example.org/rss');
    } finally {
      if (originalOnLine) {
        Object.defineProperty(navigator, 'onLine', originalOnLine);
      } else {
        Object.defineProperty(navigator, 'onLine', {
          configurable: true,
          value: true,
        });
      }
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
      Object.defineProperty(window, 'history', {
        configurable: true,
        value: originalHistory,
      });
    }
  });

  it('renders the subscribe bookmarklet link and prevents direct clicks with an info toast', async () => {
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: 'https://feeds.example.com/feeds',
        origin: 'https://feeds.example.com',
        pathname: '/feeds',
        search: '',
        hash: '',
      },
    });

    try {
      const target = document.getElementById('app') as HTMLElement;
      mountedInstance = svelteClient.mount(FeedsPageComponent, {
        target,
        props: {
          data: {
            feeds: sampleFeeds(),
          },
        },
        context: new Map([['openAddFeed', mocks.openAddFeed]]),
      });
      await flushUi();

      const container = target.querySelector('[data-subscribe-bookmarklet]');
      expect(container).not.toBeNull();
      expect(container?.classList.contains('max-w-full')).toBe(true);
      expect(container?.classList.contains('flex-wrap')).toBe(true);

      const anchor = container?.querySelector('a') as HTMLAnchorElement | null;
      expect(anchor).not.toBeNull();
      expect(anchor?.getAttribute('href')).toBe(
        `javascript:void(window.open("https://feeds.example.com/feeds?subscribe="+encodeURIComponent(location.href),'_blank','noopener'))`,
      );
      expect(anchor?.getAttribute('draggable')).toBe('true');

      const clickEvent = new Event('click', {
        bubbles: true,
        cancelable: true,
      });
      anchor?.dispatchEvent(clickEvent);
      await flushUi();

      expect(clickEvent.defaultPrevented).toBe(true);
      expect(mocks.addToast).toHaveBeenCalledWith(
        expect.stringMatching(/drag/i),
        'info',
      );
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('hides the subscribe bookmarklet control when the current origin is not http(s)', async () => {
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: 'file:///feeds',
        origin: 'null',
        pathname: '/feeds',
        search: '',
        hash: '',
      },
    });

    try {
      const target = document.getElementById('app') as HTMLElement;
      mountedInstance = svelteClient.mount(FeedsPageComponent, {
        target,
        props: {
          data: {
            feeds: sampleFeeds(),
          },
        },
        context: new Map([['openAddFeed', mocks.openAddFeed]]),
      });
      await flushUi();

      expect(target.querySelector('[data-subscribe-bookmarklet]')).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('copies the subscribe bookmarklet using navigator.clipboard.writeText', async () => {
    const originalLocation = window.location;
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      'clipboard',
    );
    const writeText = vi.fn().mockResolvedValue(undefined);

    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: 'https://feeds.example.com/feeds',
        origin: 'https://feeds.example.com',
        pathname: '/feeds',
        search: '',
        hash: '',
      },
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      const target = document.getElementById('app') as HTMLElement;
      mountedInstance = svelteClient.mount(FeedsPageComponent, {
        target,
        props: {
          data: {
            feeds: sampleFeeds(),
          },
        },
        context: new Map([['openAddFeed', mocks.openAddFeed]]),
      });
      await flushUi();

      const copyBtn = findButtonByText(target, 'Copy bookmarklet');
      copyBtn.click();
      await flushUi();

      expect(writeText).toHaveBeenCalledWith(
        `javascript:void(window.open("https://feeds.example.com/feeds?subscribe="+encodeURIComponent(location.href),'_blank','noopener'))`,
      );
      expect(copyBtn.textContent?.trim()).toBe('Copied');
      expect(mocks.addToast).toHaveBeenCalledWith(
        expect.stringMatching(/copied/i),
        'success',
      );
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: undefined,
        });
      }
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('falls back to textarea and document.execCommand copy when navigator.clipboard fails', async () => {
    const originalLocation = window.location;
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      'clipboard',
    );
    const originalExecCommand = Object.getOwnPropertyDescriptor(
      document,
      'execCommand',
    );
    const writeText = vi
      .fn()
      .mockRejectedValue(new Error('Clipboard unavailable'));
    let copiedTextareaValue = '';
    const execCommand = vi.fn((command: string) => {
      if (command === 'copy') {
        const textarea = document.body.querySelector(
          'textarea[readonly]',
        ) as HTMLTextAreaElement | null;
        copiedTextareaValue = textarea?.value ?? '';
        return true;
      }
      return false;
    });

    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: 'http://localhost:5373/feeds',
        origin: 'http://localhost:5373',
        pathname: '/feeds',
        search: '',
        hash: '',
      },
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });

    try {
      const target = document.getElementById('app') as HTMLElement;
      mountedInstance = svelteClient.mount(FeedsPageComponent, {
        target,
        props: {
          data: {
            feeds: sampleFeeds(),
          },
        },
        context: new Map([['openAddFeed', mocks.openAddFeed]]),
      });
      await flushUi();

      const copyBtn = findButtonByText(target, 'Copy bookmarklet');
      copyBtn.click();
      await flushUi();

      const expectedHref = `javascript:void(window.open("http://localhost:5373/feeds?subscribe="+encodeURIComponent(location.href),'_blank','noopener'))`;
      expect(writeText).toHaveBeenCalledWith(expectedHref);
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(copiedTextareaValue).toBe(expectedHref);
      expect(document.body.querySelector('textarea[readonly]')).toBeNull();
      expect(copyBtn.textContent?.trim()).toBe('Copied');
      expect(mocks.addToast).toHaveBeenCalledWith(
        expect.stringMatching(/copied/i),
        'success',
      );
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: undefined,
        });
      }
      if (originalExecCommand) {
        Object.defineProperty(document, 'execCommand', originalExecCommand);
      } else {
        delete (document as unknown as Record<string, unknown>).execCommand;
      }
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('renders Snoozed until badge and supports quick snooze presets and unsnooze on feed cards', async () => {
    const patchCalls: Array<{ url: string; body: Record<string, unknown> }> =
      [];
    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body ?? '{}')) as Record<
            string,
            unknown
          >;
          patchCalls.push({ url, body });
          return new Response(
            JSON.stringify({
              feed: {
                id: url.split('/').pop(),
                snoozed_until:
                  typeof body.snoozed_until === 'number'
                    ? body.snoozed_until
                    : null,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 200 });
      },
    );

    const feeds = sampleFeeds().map((f, index) =>
      index === 1
        ? { ...f, snoozed_until: Date.now() + 3 * 24 * 60 * 60 * 1000 }
        : { ...f, snoozed_until: null },
    );

    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: {
        data: { feeds },
      },
      context: new Map([['openAddFeed', mocks.openAddFeed]]),
    });
    await flushUi();

    // Feed 2 (pre-snoozed) displays the Snoozed until badge and Unsnooze button
    const initialBadges = target.querySelectorAll('[data-snooze-badge]');
    expect(initialBadges).toHaveLength(1);
    expect(initialBadges[0].textContent).toContain('Snoozed until');

    const unsnoozeFeed2 = target.querySelector(
      `#feed-unsnooze-${feeds[1].id}`,
    ) as HTMLButtonElement | null;
    expect(unsnoozeFeed2).not.toBeNull();
    unsnoozeFeed2!.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(patchCalls).toHaveLength(1);
    });
    expect(patchCalls[0]).toEqual({
      url: `/api/feeds/${feeds[1].id}`,
      body: { snoozed_until: null },
    });
    expect(target.querySelectorAll('[data-snooze-badge]')).toHaveLength(0);

    // Feed 1 (not snoozed) opens quick snooze presets and snoozes for 1 day
    const snoozeFeed1 = target.querySelector(
      `#feed-snooze-${feeds[0].id}`,
    ) as HTMLButtonElement | null;
    expect(snoozeFeed1).not.toBeNull();
    snoozeFeed1!.click();
    await flushUi();

    const oneDayBtn = target.querySelector(
      `button[aria-label="Snooze ${feeds[0].title} for 1 day"]`,
    ) as HTMLButtonElement | null;
    expect(oneDayBtn).not.toBeNull();
    const beforeSnooze = Date.now();
    oneDayBtn!.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(patchCalls).toHaveLength(2);
    });
    expect(patchCalls[1].url).toBe(`/api/feeds/${feeds[0].id}`);
    expect(patchCalls[1].body.snoozed_until).toBeGreaterThanOrEqual(
      beforeSnooze + 24 * 60 * 60 * 1000 - 1000,
    );

    const updatedBadges = target.querySelectorAll('[data-snooze-badge]');
    expect(updatedBadges).toHaveLength(1);
    expect(updatedBadges[0].textContent).toContain('Snoozed until');
  });

  it('reconciles offline cache via syncOfflineFeedAction when snoozing and unsnoozing feeds', async () => {
    const snoozedUntilResponse = Date.now() + 24 * 60 * 60 * 1000;
    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body ?? '{}')) as Record<
            string,
            unknown
          >;
          return new Response(
            JSON.stringify({
              feed: {
                id: url.split('/').pop(),
                snoozed_until:
                  typeof body.snoozed_until === 'number'
                    ? snoozedUntilResponse
                    : null,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 200 });
      },
    );

    const feeds = sampleFeeds().map((f, index) =>
      index === 1
        ? {
            ...f,
            enabled: 1,
            snoozed_until: Date.now() + 3 * 24 * 60 * 60 * 1000,
          }
        : { ...f, enabled: 1, snoozed_until: null },
    );

    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: { data: { feeds } },
      context: new Map([['openAddFeed', mocks.openAddFeed]]),
    });
    await flushUi();

    const unsnoozeFeed2 = target.querySelector(
      `#feed-unsnooze-${feeds[1].id}`,
    ) as HTMLButtonElement | null;
    expect(unsnoozeFeed2).not.toBeNull();
    unsnoozeFeed2!.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(1);
    });
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      [feeds[1].id],
      {
        type: 'update',
        enabled: true,
        snoozedUntil: null,
      },
      { unsnoozed: true },
    );

    const snoozeFeed1 = target.querySelector(
      `#feed-snooze-${feeds[0].id}`,
    ) as HTMLButtonElement | null;
    expect(snoozeFeed1).not.toBeNull();
    snoozeFeed1!.click();
    await flushUi();

    const oneDayBtn = target.querySelector(
      `button[aria-label="Snooze ${feeds[0].title} for 1 day"]`,
    ) as HTMLButtonElement | null;
    expect(oneDayBtn).not.toBeNull();
    oneDayBtn!.click();
    await vi.waitFor(() => {
      svelteClient.flushSync();
      expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(2);
    });
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      [feeds[0].id],
      {
        type: 'update',
        enabled: true,
        snoozedUntil: snoozedUntilResponse,
      },
      { unsnoozed: false },
    );
  });

  it('blocks all four remote OPML actions while offline with focus preserved and recovers cleanly on HTTP 401', async () => {
    const sub = {
      id: 'opml-sub-1',
      url: 'https://lists.example.org/tech.opml',
      title: 'Tech Blogroll',
      enabled: true,
      last_synced_at: Date.now() - 3_600_000,
      last_error: null,
      added_count: 3,
      feed_count: 5,
    };
    const target = mountFeedsPage(sampleFeeds(), {
      opmlSubscriptions: [sub],
    });
    await flushUi();

    const urlInput = document.getElementById(
      'feeds-remote-opml-url',
    ) as HTMLInputElement;
    urlInput.value = 'https://lists.example.org/new.opml';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const followBtn = findButtonByText(target, 'Follow URL');
    const syncBtn = findButtonByText(target, 'Sync now');
    const pauseBtn = findButtonByText(target, 'Pause');
    const unfollowBtn = findButtonByText(target, 'Unfollow');

    // 1. Offline guards block all four actions before fetchWithCsrf and preserve focus
    const originalOnLine = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => false,
    });
    try {
      for (const [btn, expectedToast] of [
        [
          followBtn,
          'Cannot follow remote OPML lists while offline. Reconnect and try again.',
        ],
        [
          syncBtn,
          'Cannot sync OPML lists while offline. Reconnect and try again.',
        ],
        [
          pauseBtn,
          'Cannot update OPML lists while offline. Reconnect and try again.',
        ],
        [
          unfollowBtn,
          'Cannot unfollow OPML lists while offline. Reconnect and try again.',
        ],
      ] as const) {
        mocks.addToast.mockClear();
        btn.focus();
        btn.click();
        await flushUi();
        expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
        expect(mocks.addToast).toHaveBeenCalledWith(expectedToast, 'error');
        expect(document.activeElement).toBe(btn);
      }
    } finally {
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        get: () => originalOnLine,
      });
    }

    // 2. HTTP 401 on each of the four handlers shows actionable session-expired feedback without raw Unauthorized text
    for (const [btn, expectedMessage] of [
      [followBtn, 'Session expired — sign in to follow remote OPML URLs.'],
      [syncBtn, 'Session expired — sign in to sync OPML lists.'],
      [pauseBtn, 'Session expired — sign in to update OPML lists.'],
      [unfollowBtn, 'Session expired — sign in to unfollow OPML lists.'],
    ] as const) {
      mocks.addToast.mockClear();
      mocks.fetchWithCsrf.mockResolvedValueOnce(
        Response.json({ error: 'Unauthorized' }, { status: 401 }),
      );
      btn.click();
      await flushUi();
      expect(mocks.addToast).toHaveBeenCalledWith(expectedMessage, 'error');
      expect(mocks.addToast).not.toHaveBeenCalledWith('Unauthorized', 'error');
      expect(target.textContent).toContain('Session expired');
    }
  });
});
