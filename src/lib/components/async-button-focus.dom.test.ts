import fs from 'node:fs';
import path from 'node:path';
import type { parseHTML } from 'linkedom';
import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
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
import { createReactiveProps } from '#lib/test-utils/reactive-props.svelte.ts';
import LayoutClient from '../../routes/+layout.svelte';
import ArticleReaderPageClient from '../../routes/articles/[id]/+page.svelte';
import FeedDetailPageClient from '../../routes/feeds/[id]/+page.svelte';
import FeedsPageClient from '../../routes/feeds/+page.svelte';
import OnboardingPageClient from '../../routes/onboarding/+page.svelte';
import SettingsPageClient from '../../routes/settings/+page.svelte';
import AiSettingsPageClient from '../../routes/settings/ai/+page.svelte';
import MemoryPageClient from '../../routes/settings/memory/+page.svelte';
import StatusPageClient from '../../routes/settings/status/+page.svelte';
import ArticleListClient from './ArticleList.svelte';
import ArticleSortPillsClient from './ArticleSortPills.svelte';
import FeedSubscriptionFormClient from './FeedSubscriptionForm.svelte';
import ModalHeaderClient from './ModalHeader.svelte';
import PaginationControlClient from './PaginationControl.svelte';
import SpinnerButtonClient from './SpinnerButton.svelte';
import ToggleButtonClient from './ToggleButton.svelte';

vi.mock('#lib/utils/focus.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/utils/focus.ts')>();
  return {
    ...actual,
    restorePaginationFocus: (
      params: Parameters<typeof actual.restorePaginationFocus>[0],
    ) => {
      globalThis.__asyncButtonFocusMocks?.onRestorePaginationFocus?.(params);
      return actual.restorePaginationFocus(params);
    },
  };
});

vi.mock('svelte/transition', () => ({
  fade: () => ({ duration: 0 }),
  fly: () => ({ duration: 0 }),
}));

vi.mock('$app/forms', () => ({
  enhance: () => ({ destroy() {} }),
}));

vi.mock('$app/navigation', () => ({
  goto: (...args: unknown[]) =>
    globalThis.__asyncButtonFocusMocks?.goto(...args),
  invalidate: (...args: unknown[]) =>
    globalThis.__asyncButtonFocusMocks?.invalidate(...args),
  invalidateAll: (...args: unknown[]) =>
    globalThis.__asyncButtonFocusMocks?.invalidateAll(...args),
  refreshAll: (...args: unknown[]) =>
    globalThis.__asyncButtonFocusMocks?.refreshAll(...args),
  afterNavigate: (...args: unknown[]) =>
    globalThis.__asyncButtonFocusMocks?.afterNavigate(...args),
  beforeNavigate: () => undefined,
}));

vi.mock('$app/state', () => ({
  page: new Proxy(
    {},
    {
      get: (_t, prop: string) =>
        (
          globalThis.__asyncButtonFocusMocks?.page as
            Record<string, unknown> | undefined
        )?.[prop],
    },
  ),
  navigating: new Proxy(
    {},
    {
      get: (_t, prop: string) =>
        (
          globalThis.__asyncButtonFocusMocks?.navigating as
            Record<string, unknown> | undefined
        )?.[prop],
    },
  ),
}));

vi.mock('#lib/feeds.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/feeds.ts')>();
  return {
    ...actual,
    syncFeed: (...args: unknown[]) =>
      globalThis.__asyncButtonFocusMocks?.syncFeed(...args),
    syncFeeds: (...args: unknown[]) =>
      globalThis.__asyncButtonFocusMocks?.syncFeeds(...args),
    retryFailedCrawls: (...args: unknown[]) =>
      globalThis.__asyncButtonFocusMocks?.retryFailedCrawls(...args),
    cancelFeedSync: () => undefined,
    buildFeedFirstPageHref: (feedId: string) =>
      `/feeds/${encodeURIComponent(feedId)}`,
    formatClearFeedResultToast: () => ({
      message: 'Feed items cleared',
      type: 'success',
    }),
    formatSavedBookmarkDeleteWarning: () => '',
    getFeedSyncAnnouncement: () => 'Feed sync finished.',
    isErroredFeed: () => false,
    resolveFeedDisplayStatus: () => 'healthy',
    openOpmlImportPicker: (...args: unknown[]) =>
      globalThis.__asyncButtonFocusMocks?.openOpmlImportPicker(...args),
    importOpmlUrl: (...args: unknown[]) =>
      globalThis.__asyncButtonFocusMocks?.importOpmlUrl(...args),
    reconcileOpmlOfflineCache: (...args: unknown[]) =>
      globalThis.__asyncButtonFocusMocks?.reconcileOpmlOfflineCache(...args),
    importOpmlWithToasts: (...args: unknown[]) =>
      globalThis.__asyncButtonFocusMocks?.importOpmlWithToasts(...args),
    importOpmlUrlWithToasts: (...args: unknown[]) =>
      globalThis.__asyncButtonFocusMocks?.importOpmlUrlWithToasts(...args),
    buildOpmlExportHref: () => '/api/opml/export',
  };
});

vi.mock('#lib/client/triage.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/client/triage.ts')>();
  return {
    ...actual,
    executeArticleTriage: async (params: {
      articleId: string;
      action: string;
    }) => {
      const res = await fetch(`/api/articles/${params.articleId}/interact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: params.action }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const payload = (await res.json()) as { after?: unknown };
      return { mode: 'online', after: payload?.after };
    },
  };
});

vi.mock('#lib/client/csrf.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/client/csrf.ts')>();
  return {
    ...actual,
    fetchWithCsrf: (...args: unknown[]) =>
      globalThis.__asyncButtonFocusMocks?.fetchWithCsrf(...args),
  };
});

vi.mock('#lib/client/auth.ts', () => ({
  isUnauthorizedError: () => false,
  redirectToLoginOnUnauthorized: async () => undefined,
  isSignedInShellActive: (
    sessionId: unknown,
    pathname = '/',
    setupComplete = true,
    isOfflineFallback = false,
  ) =>
    Boolean(
      (sessionId || isOfflineFallback) &&
      setupComplete !== false &&
      pathname !== '/login' &&
      !pathname.startsWith('/login/') &&
      pathname !== '/onboarding' &&
      !pathname.startsWith('/onboarding/'),
    ),
  buildSignInHref: () => '/login',
  SESSION_AUTH_CHANGE_EVENT: 'feed-me-maybe:session-auth-change',
  isSessionExpired: () => false,
  markSessionExpired: () => false,
  clearSessionExpired: () => false,
  subscribeSessionAuth: () => () => undefined,
  performLogout: (...args: unknown[]) =>
    globalThis.__asyncButtonFocusMocks?.performLogout(...args) ??
    Promise.resolve(undefined),
}));

vi.mock('#lib/client/pwa.ts', () => ({
  isServiceWorkerRegistrationAllowed: () => false,
  registerAuthenticatedServiceWorker: () => () => undefined,
}));

vi.mock('#lib/stores/theme.svelte.ts', () => ({
  COLOR_MODES: ['system', 'light', 'dark'],
  THEMES: [
    {
      name: 'cerberus',
      label: 'Cerberus',
      lightThemeColor: '#f8f8fa',
      themeColor: '#121212',
    },
  ],
  themeStore: {
    current: 'cerberus',
    mode: 'system',
    resolvedMode: 'dark',
    set() {},
    setMode() {},
    toggleMode() {},
    init() {},
  },
}));

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: (...args: unknown[]) =>
    globalThis.__asyncButtonFocusMocks?.addToast(...args),
  getToasts: () => [],
  pauseToast: () => undefined,
  removeToast: () => undefined,
  resumeToast: () => undefined,
}));

vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    cacheArticles: async () => undefined,
    cacheLayoutFeedSummary: async () => undefined,
    cancelScheduledOfflineArticleBodyRefresh: () => undefined,
    scheduleOfflineArticleBodyRefresh: () => undefined,
    enqueueOfflineMutation: async () => undefined,
    getCachedArticles: (...args: unknown[]) =>
      globalThis.__asyncButtonFocusMocks?.getCachedArticles(...args),
    getCachedLayoutFeedSummary: async () => null,
    hasSyntheticOfflineFallback: () => false,
    shouldIgnoreStaleOfflineFallback: () => false,
    isOfflineQueueDrained: (result?: { remaining?: number }) =>
      (result?.remaining ?? 0) === 0,
    getCachedHistoryArticles: async () => [],
    matchesOfflineVisibility: () => true,
    reconcileArticlesWithOfflineState: async (
      _scope: unknown,
      articles: unknown,
    ) => articles,
    reconcileCachedFeed: async () => undefined,
    reconcileCachedFeeds: async () => undefined,
    reconcileCachedFeedUpdates: async () => undefined,
    syncOfflineFeedAction: async () => undefined,
    syncOfflineFeedUpdates: async () => undefined,
    activateOfflineUser: async () => undefined,
    applyMutationToArticle: (article: unknown) => article,
    clearOfflinePrivateData: async () => undefined,
    getOfflineSyncStatus: async () => ({
      state: 'online',
      pendingCount: 0,
      needsSignIn: false,
    }),
    installOfflineSync: () => () => undefined,
    replayOfflineMutations: async () => ({
      state: 'idle',
      synced: 0,
      failed: 0,
      conflicts: 0,
      remaining: 0,
    }),
    retryBlockedOfflineMutations: async () => ({
      remaining: 0,
      synced: 0,
      blocked: 0,
      conflicts: 0,
    }),
    dismissBlockedOfflineMutations: async () => ({
      dismissed: 0,
      remaining: 0,
    }),
    OFFLINE_OUTBOX_CHANGE_EVENT: 'feed-me-maybe:offline-outbox-change',
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT: 'feed-me-maybe:private-data-cleared',
    OFFLINE_ARTICLES_CHANGED_EVENT: 'feed-me-maybe:offline-articles-changed',
  };
});

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type TestMocks = {
  goto: Mock<(...args: any[]) => any>;
  invalidate: Mock<(...args: any[]) => any>;
  invalidateAll: Mock<(...args: any[]) => any>;
  refreshAll: Mock<(...args: any[]) => any>;
  afterNavigate: Mock<(...args: any[]) => any>;
  syncFeed: Mock<(...args: any[]) => any>;
  syncFeeds: Mock<(...args: any[]) => any>;
  retryFailedCrawls: Mock<(...args: any[]) => any>;
  importOpmlWithToasts: Mock<(...args: any[]) => any>;
  importOpmlUrlWithToasts: Mock<(...args: any[]) => any>;
  openOpmlImportPicker: Mock<(...args: any[]) => any>;
  importOpmlUrl: Mock<(...args: any[]) => any>;
  reconcileOpmlOfflineCache: Mock<(...args: any[]) => any>;
  fetchWithCsrf: Mock<(...args: any[]) => any>;
  performLogout: Mock<(...args: any[]) => any>;
  addToast: Mock<(...args: any[]) => any>;
  getCachedArticles: Mock<(...args: any[]) => any>;
  onRestorePaginationFocus: Mock<(...args: any[]) => any>;
  page: {
    url: URL;
    data: Record<string, unknown>;
  };
  navigating: {
    to: null | { url: URL };
  };
};

declare global {
  var __asyncButtonFocusMocks: TestMocks | undefined;
}

type MockIntersectionCallback = (
  entries: Array<{ isIntersecting: boolean; target: Element }>,
) => void;

const repoRoot = process.cwd();
const svelteClient = { createRawSnippet, mount, unmount, flushSync, tick };
let resetActiveElement: () => void = () => {};
let intersectionObservers: Array<{
  callback: MockIntersectionCallback;
  targets: Set<Element>;
}> = [];

function createDomEnvironment() {
  const dom = globalThis.window as unknown as ReturnType<typeof parseHTML>;
  dom.document.head.innerHTML = '';
  dom.document.body.innerHTML =
    '<main id="main-content" tabindex="-1"><div id="app"></div></main>';
  let activeEl: Element | null = dom.document.body;

  resetActiveElement = () => {
    activeEl = dom.document.body;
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
      if (activeEl && !activeEl.isConnected) {
        activeEl = dom.document.body;
      }
      return activeEl;
    },
    configurable: true,
  });

  // Simulate native browser behavior (W3C Failure F55): setting native `disabled`
  // on the currently focused element immediately blurs focus to BODY.
  const origSetAttribute = dom.Element.prototype.setAttribute;
  dom.Element.prototype.setAttribute = function (
    this: Element,
    name: string,
    value: string,
  ) {
    origSetAttribute.call(this, name, value);
    if (name.toLowerCase() === 'disabled' && activeEl === this) {
      activeEl = dom.document.body;
    }
  };
  Object.defineProperty(dom.HTMLElement.prototype, 'disabled', {
    get(this: HTMLElement) {
      return this.hasAttribute('disabled');
    },
    set(this: HTMLElement, value: boolean) {
      if (value) {
        this.setAttribute('disabled', '');
      } else {
        this.removeAttribute('disabled');
      }
    },
    configurable: true,
  });

  Object.defineProperty(dom.HTMLElement.prototype, 'contentEditable', {
    get(this: HTMLElement) {
      return this.getAttribute('contenteditable') ?? 'inherit';
    },
    configurable: true,
  });

  if (dom.window.HTMLSelectElement?.prototype) {
    Object.defineProperty(dom.window.HTMLSelectElement.prototype, 'value', {
      configurable: true,
      get(this: HTMLSelectElement) {
        const options = Array.from(this.querySelectorAll('option'));
        const selectedOpt = options.find(
          (opt) =>
            (opt as HTMLOptionElement).selected || opt.hasAttribute('selected'),
        );
        if (selectedOpt) {
          return (
            (selectedOpt as HTMLOptionElement & { __value?: string }).__value ??
            selectedOpt.getAttribute('value') ??
            selectedOpt.textContent ??
            ''
          );
        }
        return this.getAttribute('value') ?? '';
      },
      set(this: HTMLSelectElement, next: string) {
        const normalized = String(next ?? '');
        this.setAttribute('value', normalized);
        for (const opt of Array.from(this.querySelectorAll('option'))) {
          const val =
            (opt as HTMLOptionElement & { __value?: string }).__value ??
            opt.getAttribute('value') ??
            '';
          const isMatch = val === normalized;
          (opt as HTMLOptionElement).selected = isMatch;
          if (isMatch) {
            opt.setAttribute('selected', '');
          } else {
            opt.removeAttribute('selected');
          }
        }
      },
    });
  }

  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };

  dom.HTMLElement.prototype.focus = function (this: HTMLElement) {
    if (this.hasAttribute('disabled') || !this.isConnected) return;
    setActiveElement(this);
  };

  dom.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (activeEl === this) {
      setActiveElement(dom.document.body);
    }
  };

  dom.HTMLElement.prototype.click = function (this: HTMLElement) {
    if (this.hasAttribute('disabled')) return;
    const clickEvent = new dom.Event('click', {
      bubbles: true,
      cancelable: true,
    });
    const notCancelled = this.dispatchEvent(clickEvent);
    if (
      notCancelled &&
      this.tagName.toUpperCase() === 'BUTTON' &&
      (this.getAttribute('type') ?? 'submit').toLowerCase() === 'submit'
    ) {
      const form = this.closest('form');
      if (form) {
        const submitEvent = new dom.Event('submit', {
          bubbles: true,
          cancelable: true,
        }) as Event & { submitter?: Element };
        submitEvent.submitter = this;
        form.dispatchEvent(submitEvent);
      }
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

  (dom.window as unknown as Record<string, unknown>).matchMedia = () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  (dom.window as unknown as Record<string, unknown>).requestAnimationFrame = (
    cb: FrameRequestCallback,
  ) => setTimeout(() => cb(Date.now()), 0);
  (dom.window as unknown as Record<string, unknown>).cancelAnimationFrame = (
    id: ReturnType<typeof setTimeout>,
  ) => clearTimeout(id);

  return dom;
}

function stubDomGlobals(
  dom: ReturnType<typeof parseHTML>,
  fetchImpl?: typeof fetch,
) {
  class MockIntersectionObserver {
    private record: {
      callback: MockIntersectionCallback;
      targets: Set<Element>;
    };

    constructor(callback: MockIntersectionCallback) {
      this.record = { callback, targets: new Set() };
      intersectionObservers.push(this.record);
    }

    observe(target: Element) {
      this.record.targets.add(target);
    }

    unobserve(target: Element) {
      this.record.targets.delete(target);
    }

    disconnect() {
      this.record.targets.clear();
    }
  }

  const storageMap = new Map<string, string>();
  const storageStub = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storageMap.set(key, String(value));
    },
    removeItem: (key: string) => {
      storageMap.delete(key);
    },
    clear: () => {
      storageMap.clear();
    },
  };

  (dom.window as unknown as Record<string, unknown>).location = new URL(
    'http://localhost/',
  );
  (dom.window as unknown as Record<string, unknown>).localStorage = storageStub;
  (dom.window as unknown as Record<string, unknown>).sessionStorage =
    storageStub;
  Object.defineProperty(dom.document, 'referrer', {
    value: '',
    configurable: true,
  });

  const globalsToStub: Record<string, unknown> = {
    window: dom.window,
    document: dom.document,
    navigator: { userAgent: 'node', onLine: true },
    sessionStorage: storageStub,
    localStorage: storageStub,
    HTMLElement: dom.HTMLElement,
    HTMLAnchorElement: dom.HTMLAnchorElement ?? dom.HTMLElement,
    HTMLButtonElement: dom.HTMLButtonElement ?? dom.HTMLElement,
    HTMLDetailsElement: dom.HTMLDetailsElement ?? dom.HTMLElement,
    HTMLDialogElement: dom.HTMLDialogElement ?? dom.HTMLElement,
    HTMLDivElement: dom.HTMLDivElement ?? dom.HTMLElement,
    HTMLFormElement: dom.HTMLFormElement ?? dom.HTMLElement,
    HTMLHeadingElement: dom.HTMLHeadingElement ?? dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement ?? dom.HTMLElement,
    HTMLMediaElement:
      (dom as unknown as { HTMLMediaElement?: unknown }).HTMLMediaElement ??
      class StubMediaElement {},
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
    IntersectionObserver: MockIntersectionObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  };
  if (fetchImpl) {
    globalsToStub.fetch = fetchImpl;
  }

  for (const [key, value] of Object.entries(globalsToStub)) {
    vi.stubGlobal(key, value);
  }
}

describe('Unified async buttons on aria-disabled and PaginationControl', () => {
  let dom: ReturnType<typeof parseHTML>;
  const mountedInstances: Array<Record<string, unknown>> = [];
  let mocks: TestMocks;
  let fetchMock: Mock<(...args: any[]) => any>;

  beforeAll(() => {
    dom = createDomEnvironment();
    stubDomGlobals(dom);
  });

  afterAll(() => {
    globalThis.__asyncButtonFocusMocks = undefined;
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    intersectionObservers = [];
    fetchMock = vi.fn();
    stubDomGlobals(dom, fetchMock as unknown as typeof fetch);
    dom.document.head.innerHTML = '';
    dom.document.body.innerHTML =
      '<main id="main-content" tabindex="-1"><div id="app"></div></main>';
    resetActiveElement();

    mocks = {
      goto: vi.fn().mockImplementation(async () => {
        // Simulate SvelteKit default goto focus reset to BODY
        (document.activeElement as HTMLElement | null)?.blur?.();
      }),
      invalidate: vi.fn().mockResolvedValue(undefined),
      invalidateAll: vi.fn().mockResolvedValue(undefined),
      refreshAll: vi.fn().mockResolvedValue(undefined),
      afterNavigate: vi.fn(),
      syncFeed: vi.fn().mockResolvedValue('completed'),
      syncFeeds: vi.fn().mockResolvedValue(true),
      retryFailedCrawls: vi.fn().mockResolvedValue({ queuedCount: 1 }),
      importOpmlWithToasts: vi.fn(),
      importOpmlUrlWithToasts: vi.fn().mockResolvedValue(undefined),
      openOpmlImportPicker: vi.fn(),
      importOpmlUrl: vi.fn().mockResolvedValue(undefined),
      reconcileOpmlOfflineCache: vi.fn().mockResolvedValue(undefined),
      fetchWithCsrf: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({}),
      }),
      performLogout: vi.fn().mockResolvedValue(true),
      addToast: vi.fn(),
      getCachedArticles: vi.fn().mockResolvedValue([]),
      onRestorePaginationFocus: vi.fn(),
      page: {
        url: new URL('http://localhost/'),
        data: {
          userId: 'admin',
          sessionId: 'test-session',
          totalFeeds: 1,
          pausedFeeds: 0,
          feeds: [],
          globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
        },
      },
      navigating: {
        to: null,
      },
    };
    globalThis.__asyncButtonFocusMocks = mocks;
  });

  afterEach(async () => {
    stubDomGlobals(dom, fetchMock as unknown as typeof fetch);
    while (mountedInstances.length > 0) {
      const instance = mountedInstances.pop();
      if (instance) {
        await svelteClient.unmount(instance);
      }
    }
    vi.unstubAllGlobals();
  });

  async function flushUi() {
    svelteClient.flushSync();
    for (let i = 0; i < 6; i++) {
      await svelteClient.tick();
      await Promise.resolve();
    }
    svelteClient.flushSync();
  }

  function mountComponent(
    Component: any,
    props: Record<string, unknown>,
    target: HTMLElement = document.getElementById('app') as HTMLElement,
    context?: Map<unknown, unknown>,
  ) {
    const instance = svelteClient.mount(Component, {
      target,
      props,
      ...(context ? { context } : {}),
    });
    mountedInstances.push(instance);
    svelteClient.flushSync();
    return target;
  }

  function findButtonByText(root: ParentNode, text: string): HTMLButtonElement {
    const buttons = Array.from(root.querySelectorAll('button'));
    const match = buttons.find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === text,
    );
    if (!match) {
      throw new Error(`Button "${text}" not found`);
    }
    return match as HTMLButtonElement;
  }

  describe('SpinnerButton and app.css aria-disabled contract', () => {
    it('keeps default primary button classes for existing form callers and omits native disabled', () => {
      const target = mountComponent(OnboardingPageClient, {});
      const onboardingSubmit = target.querySelector('button[type="submit"]');
      expect(onboardingSubmit).not.toBeNull();
      expect(onboardingSubmit?.hasAttribute('disabled')).toBe(false);
      expect(onboardingSubmit?.getAttribute('aria-disabled')).toBe('true');
      expect(onboardingSubmit?.className).toContain(
        'preset-filled-primary-500',
      );
    });

    it('retains focus while busy, blocks clicks and form submits while aria-disabled="true", and renders custom classes and icon snippet', async () => {
      const onClick = vi.fn();
      const onSubmit = vi.fn((event: Event) => {
        if (event.defaultPrevented) return;
        event.preventDefault();
      });

      const form = document.createElement('form');
      const host = document.getElementById('app') as HTMLElement;
      host.appendChild(form);

      let busyState = false;
      const iconSnippet = svelteClient.createRawSnippet(() => ({
        render: () => '<svg data-test-icon="sync" aria-hidden="true"></svg>',
      }));

      const WrapperState = () => {
        mountComponent(
          SpinnerButtonClient,
          {
            get busy() {
              return busyState;
            },
            type: 'submit',
            baseClass: 'nav-item custom-sync-btn',
            iconClass: 'icon-slot',
            labelClass: 'label-slot',
            label: 'Sync now',
            busyLabel: 'Syncing...',
            icon: iconSnippet,
            onclick: onClick,
          },
          form,
        );
      };
      WrapperState();
      form.addEventListener('submit', onSubmit);

      const btn = form.querySelector('button') as HTMLButtonElement;
      expect(btn.className).toBe('nav-item custom-sync-btn');
      expect(btn.querySelector('[data-test-icon="sync"]')).not.toBeNull();
      expect(btn.getAttribute('aria-disabled')).toBe('false');
      expect(btn.getAttribute('aria-busy')).toBe('false');
      expect(btn.hasAttribute('disabled')).toBe(false);

      btn.focus();
      expect(document.activeElement).toBe(btn);

      // First activation succeeds
      btn.click();
      expect(onClick).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledTimes(1);

      // Enter busy state: focus must NOT drop to BODY, and clicks/submits must be blocked
      busyState = true;
      form.removeEventListener('submit', onSubmit);
      await svelteClient.unmount(mountedInstances.pop()!);
      form.innerHTML = '';
      mountComponent(
        SpinnerButtonClient,
        {
          busy: true,
          type: 'submit',
          baseClass: 'nav-item custom-sync-btn',
          iconClass: 'icon-slot',
          labelClass: 'label-slot',
          label: 'Sync now',
          busyLabel: 'Syncing...',
          icon: iconSnippet,
          onclick: onClick,
        },
        form,
      );
      form.addEventListener('submit', onSubmit);

      const busyBtn = form.querySelector('button') as HTMLButtonElement;
      busyBtn.focus();
      expect(document.activeElement).toBe(busyBtn);
      expect(busyBtn.hasAttribute('disabled')).toBe(false);
      expect(busyBtn.getAttribute('aria-disabled')).toBe('true');
      expect(busyBtn.getAttribute('aria-busy')).toBe('true');
      expect(busyBtn.textContent?.trim()).toBe('Syncing...');
      expect(busyBtn.querySelector('[data-test-icon="sync"]')).toBeNull();
      expect(busyBtn.querySelector('svg.animate-spin')).not.toBeNull();

      busyBtn.click();
      expect(onClick).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(busyBtn);

      // Direct form submit event is also blocked while submit SpinnerButton is aria-disabled="true"
      const directSubmit = new Event('submit', {
        bubbles: true,
        cancelable: true,
      });
      form.dispatchEvent(directSubmit);
      expect(directSubmit.defaultPrevented).toBe(true);
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('styles [aria-disabled="true"] in src/app.css while preserving --fmm-focus-ring on :focus-visible', () => {
      const css = fs.readFileSync(path.join(repoRoot, 'src/app.css'), 'utf8');
      expect(css).toContain("[aria-disabled='true']");
      expect(css).toContain('cursor: not-allowed;');
      expect(css).toContain('outline: 2px solid var(--fmm-focus-ring);');
      expect(css).toContain(".nav-item:hover:not([aria-disabled='true'])");
      expect(css).toContain(".nav-item:active:not([aria-disabled='true'])");
    });
  });

  describe('ArticleList pagination retry focus management', () => {
    function makeArticle(id: string, title = `Article ${id}`) {
      return {
        id,
        url: `https://example.com/${id}`,
        title,
        feed_title: 'Systems Daily',
        read: false,
        saved: false,
      };
    }

    function setupScrollNearBottom() {
      const main = document.getElementById('main-content') as HTMLElement & {
        scrollTop?: number;
        clientHeight?: number;
        scrollHeight?: number;
      };
      Object.defineProperty(main, 'scrollTop', {
        value: 800,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(main, 'clientHeight', {
        value: 600,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(main, 'scrollHeight', {
        value: 1200,
        writable: true,
        configurable: true,
      });
      return main;
    }

    function triggerSentinelIntersect(root: ParentNode) {
      for (const obs of intersectionObservers) {
        for (const target of obs.targets) {
          if (
            root.contains(target) &&
            !target.hasAttribute('data-article-id')
          ) {
            obs.callback([{ isIntersecting: true, target }]);
          }
        }
      }
    }

    it('keeps focus on Retry while aria-busy="true" and moves focus to the first newly appended .article-card-link on recovery', async () => {
      setupScrollNearBottom();
      // 1st fetch (automatic IntersectionObserver): fails with HTTP 500
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Upstream failure' }),
      });

      const target = mountComponent(ArticleListClient, {
        articles: [makeArticle('a1', 'First Story')],
        totalPages: 2,
        showInfiniteScroll: true,
      });
      await flushUi();

      const firstCardLink = target.querySelector(
        '#article-a1 .article-card-link',
      ) as HTMLAnchorElement;
      firstCardLink.focus();
      expect(document.activeElement).toBe(firstCardLink);

      // Trigger automatic infinite scroll failure -> must NOT steal focus from firstCardLink
      triggerSentinelIntersect(target);
      await flushUi();
      expect(document.activeElement).toBe(firstCardLink);

      // PaginationControl renders Retry outside sibling role="alert" and role="status"
      const alertEl = target.querySelector('[role="alert"]');
      expect(alertEl?.textContent?.trim()).toBe(
        'Could not load more articles.',
      );
      const retryBtn = findButtonByText(target, 'Retry');
      expect(alertEl?.contains(retryBtn)).toBe(false);
      const statusRegions = Array.from(
        target.querySelectorAll('[role="status"]'),
      );
      expect(statusRegions.some((region) => region.contains(retryBtn))).toBe(
        false,
      );

      // Prepare deferred 2nd fetch (manual retry succeeds with new articles)
      const retryDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      fetchMock.mockReturnValueOnce(retryDeferred.promise);

      retryBtn.focus();
      expect(document.activeElement).toBe(retryBtn);

      retryBtn.click();
      await flushUi();

      // During in-flight retry: button stays mounted & focused with aria-busy="true" & aria-disabled="true"
      expect(retryBtn.isConnected).toBe(true);
      expect(document.activeElement).toBe(retryBtn);
      expect(retryBtn.getAttribute('aria-busy')).toBe('true');
      expect(retryBtn.getAttribute('aria-disabled')).toBe('true');

      // Duplicate clicks while busy are blocked
      retryBtn.click();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Resolve retry with newly appended stories
      retryDeferred.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          articles: [
            makeArticle('a2', 'Second Story'),
            makeArticle('a3', 'Third Story'),
          ],
        }),
      });
      await flushUi();

      const firstNewLink = target.querySelector(
        '#article-a2 .article-card-link',
      ) as HTMLAnchorElement;
      expect(firstNewLink).not.toBeNull();
      expect(document.activeElement).toBe(firstNewLink);
    });

    it('keeps focus on Retry and renders role="alert" outside the button when retry fails again', async () => {
      setupScrollNearBottom();
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({}),
      });

      const target = mountComponent(ArticleListClient, {
        articles: [makeArticle('a1', 'First Story')],
        totalPages: 2,
        showInfiniteScroll: true,
      });
      await flushUi();

      triggerSentinelIntersect(target);
      await flushUi();

      const retryBtn = findButtonByText(target, 'Retry');
      retryBtn.focus();
      expect(document.activeElement).toBe(retryBtn);

      const secondFailure = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      fetchMock.mockReturnValueOnce(secondFailure.promise);

      retryBtn.click();
      await flushUi();
      expect(document.activeElement).toBe(retryBtn);
      expect(retryBtn.getAttribute('aria-busy')).toBe('true');

      secondFailure.resolve({
        ok: false,
        status: 503,
        json: async () => ({}),
      });
      await flushUi();

      expect(retryBtn.isConnected).toBe(true);
      expect(document.activeElement).toBe(retryBtn);
      expect(retryBtn.getAttribute('aria-busy')).toBe('false');
      expect(retryBtn.getAttribute('aria-disabled')).toBe('false');
      expect(retryBtn.textContent?.trim()).toBe('Retry');
      const alertEl = target.querySelector('[role="alert"]');
      expect(alertEl?.textContent?.trim()).toBe(
        'Could not load more articles.',
      );
      expect(alertEl?.contains(retryBtn)).toBe(false);
    });

    it('focuses the last .article-card-link (or #main-content when empty) when retry returns zero new stories and sets hasMore = false', async () => {
      setupScrollNearBottom();
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({}),
      });

      const target = mountComponent(ArticleListClient, {
        articles: [
          makeArticle('a1', 'First Story'),
          makeArticle('a2', 'Last Existing Story'),
        ],
        totalPages: 2,
        showInfiniteScroll: true,
      });
      await flushUi();

      triggerSentinelIntersect(target);
      await flushUi();

      const retryBtn = findButtonByText(target, 'Retry');
      retryBtn.focus();

      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ articles: [] }),
      });

      retryBtn.click();
      await flushUi();

      const lastCardLink = target.querySelector(
        '#article-a2 .article-card-link',
      ) as HTMLAnchorElement;
      expect(document.activeElement).toBe(lastCardLink);
      expect(target.textContent).toContain('No more articles to show.');

      // Also verify #main-content fallback when articles list is empty
      await svelteClient.unmount(mountedInstances.pop()!);
      target.innerHTML = '';
      intersectionObservers = [];
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({}),
      });

      mountComponent(ArticleListClient, {
        articles: [],
        totalPages: 2,
        showInfiniteScroll: true,
      });
      await flushUi();
      triggerSentinelIntersect(target);
      await flushUi();

      const emptyRetryBtn = findButtonByText(target, 'Retry');
      emptyRetryBtn.focus();
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ articles: [] }),
      });
      emptyRetryBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(
        document.getElementById('main-content'),
      );
    });

    it('does not steal focus during automatic IntersectionObserver pagination', async () => {
      setupScrollNearBottom();
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          articles: [makeArticle('a2', 'Auto Appended Story')],
        }),
      });

      const target = mountComponent(ArticleListClient, {
        articles: [makeArticle('a1', 'First Story')],
        totalPages: 2,
        showInfiniteScroll: true,
      });
      await flushUi();

      const firstCardLink = target.querySelector(
        '#article-a1 .article-card-link',
      ) as HTMLAnchorElement;
      firstCardLink.focus();

      triggerSentinelIntersect(target);
      await flushUi();

      expect(
        target.querySelector('#article-a2 .article-card-link'),
      ).not.toBeNull();
      expect(document.activeElement).toBe(firstCardLink);
    });

    it('recovers from rejected loadMore retries, respects allowOfflineFallback, and resets busy state before restorePaginationFocus', async () => {
      setupScrollNearBottom();
      const abortErr = new DOMException(
        'The operation was aborted.',
        'AbortError',
      );
      fetchMock.mockRejectedValueOnce(abortErr);

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const target = mountComponent(ArticleListClient, {
          articles: [makeArticle('a1', 'First Story')],
          totalPages: 2,
          showInfiniteScroll: true,
        });
        await flushUi();

        const firstCardLink = target.querySelector(
          '#article-a1 .article-card-link',
        ) as HTMLAnchorElement;
        firstCardLink.focus();

        // Automatic sentinel rejection logs error, checks offline cache, and skips restorePaginationFocus
        triggerSentinelIntersect(target);
        await flushUi();

        expect(errorSpy).toHaveBeenCalledWith(abortErr);
        expect(mocks.getCachedArticles).toHaveBeenCalledTimes(1);
        expect(mocks.onRestorePaginationFocus).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(firstCardLink);

        // Manual retry rejection with allowOfflineFallback=true:
        // verifies exact order: console.error -> getCachedArticles -> reset busy/retrying + tick DOM -> restorePaginationFocus
        errorSpy.mockClear();
        mocks.getCachedArticles.mockClear();
        mocks.onRestorePaginationFocus.mockClear();

        const callOrder: string[] = [];
        const networkErr = new TypeError('Failed to fetch');
        errorSpy.mockImplementation((...args: unknown[]) => {
          if (args[0] === networkErr) {
            callOrder.push('console.error');
          }
        });
        mocks.getCachedArticles.mockImplementationOnce(async () => {
          callOrder.push('getCachedArticles');
          return [makeArticle('cached-2', 'Cached Fallback Story')];
        });

        const retryBtn = findButtonByText(target, 'Retry');
        retryBtn.focus();
        expect(document.activeElement).toBe(retryBtn);

        mocks.onRestorePaginationFocus.mockImplementationOnce(
          (params: { failed?: boolean; lastItemId?: string | null }) => {
            callOrder.push('restorePaginationFocus');
            expect(params.failed).toBe(true);
            expect(params.lastItemId).toBe('cached-2');
            // Busy state must already be cleared and DOM flushed via tick() before restorePaginationFocus runs
            expect(retryBtn.getAttribute('aria-busy')).toBe('false');
            expect(retryBtn.getAttribute('aria-disabled')).toBe('false');
            expect(
              target.querySelector('#article-cached-2 .article-card-link'),
            ).not.toBeNull();
          },
        );

        const rejectedRetry = createDeferred<never>();
        fetchMock.mockReturnValueOnce(rejectedRetry.promise);

        retryBtn.click();
        await flushUi();
        expect(retryBtn.getAttribute('aria-busy')).toBe('true');

        rejectedRetry.reject(networkErr);
        await flushUi();

        expect(callOrder).toEqual([
          'console.error',
          'getCachedArticles',
          'restorePaginationFocus',
        ]);
        // Appending cached cards while focus is inside the sentinel region
        // lets the article-list focus-restore effect land on a card link, so
        // only require that focus stays inside the list rather than the body.
        expect(document.activeElement).not.toBe(document.body);
        expect(target.contains(document.activeElement)).toBe(true);
        expect(
          target.querySelector('#article-cached-2 .article-card-link'),
        ).not.toBeNull();
        expect(
          target.querySelector('[role="alert"]')?.textContent?.trim(),
        ).toBe('Could not load more articles.');

        // When allowOfflineFallback=false (e.g. /search), rejected retries skip getCachedArticles
        await svelteClient.unmount(mountedInstances.pop()!);
        target.innerHTML = '';
        intersectionObservers = [];
        errorSpy.mockClear();
        mocks.getCachedArticles.mockClear();
        mocks.onRestorePaginationFocus.mockClear();

        fetchMock.mockResolvedValueOnce({
          ok: false,
          status: 500,
          json: async () => ({}),
        });
        mountComponent(ArticleListClient, {
          articles: [makeArticle('s1', 'Search Story')],
          totalPages: 2,
          showInfiniteScroll: true,
          allowOfflineFallback: false,
        });
        await flushUi();
        triggerSentinelIntersect(target);
        await flushUi();
        expect(mocks.getCachedArticles).not.toHaveBeenCalled();

        const noFallbackOrder: string[] = [];
        const searchNetworkErr = new TypeError('Search offline');
        errorSpy.mockImplementation((...args: unknown[]) => {
          if (args[0] === searchNetworkErr) {
            noFallbackOrder.push('console.error');
          }
        });
        mocks.onRestorePaginationFocus.mockImplementationOnce(
          (params: { failed?: boolean }) => {
            noFallbackOrder.push('restorePaginationFocus');
            expect(params.failed).toBe(true);
            expect(noFallbackRetryBtn.getAttribute('aria-busy')).toBe('false');
          },
        );

        const noFallbackRetryBtn = findButtonByText(target, 'Retry');
        noFallbackRetryBtn.focus();
        fetchMock.mockRejectedValueOnce(searchNetworkErr);
        noFallbackRetryBtn.click();
        await flushUi();

        expect(mocks.getCachedArticles).not.toHaveBeenCalled();
        expect(noFallbackOrder).toEqual([
          'console.error',
          'restorePaginationFocus',
        ]);
        expect(document.activeElement).toBe(noFallbackRetryBtn);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('skips stale state updates and restorePaginationFocus when buildPaginationKey() changes during rejected fetch or offline cache hydration', async () => {
      setupScrollNearBottom();
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        // 1. Route changes while rejected loadMore fetch is in flight
        fetchMock.mockResolvedValueOnce({
          ok: false,
          status: 500,
          json: async () => ({}),
        });

        const reactiveProps = createReactiveProps({
          articles: [makeArticle('a1', 'Feed One Story')],
          feedId: 'feed-1' as string | null,
          loadMoreSearchParams: { category: 'systems' } as Record<
            string,
            string
          >,
          totalPages: 2,
          showInfiniteScroll: true,
        });

        const target = mountComponent(ArticleListClient, reactiveProps);
        await flushUi();

        triggerSentinelIntersect(target);
        await flushUi();

        const retryBtn = findButtonByText(target, 'Retry');
        retryBtn.focus();

        errorSpy.mockClear();
        mocks.getCachedArticles.mockClear();
        mocks.onRestorePaginationFocus.mockClear();

        const inFlightFailure = createDeferred<never>();
        fetchMock.mockReturnValueOnce(inFlightFailure.promise);
        retryBtn.click();
        await flushUi();
        expect(retryBtn.getAttribute('aria-busy')).toBe('true');

        // Navigate to a different feed before the in-flight request rejects
        reactiveProps.feedId = 'feed-2';
        reactiveProps.loadMoreSearchParams = { category: 'ai' };
        reactiveProps.articles = [makeArticle('b1', 'Feed Two Story')];
        svelteClient.flushSync();

        const feedTwoLink = target.querySelector(
          '#article-b1 .article-card-link',
        ) as HTMLAnchorElement;
        feedTwoLink.focus();

        inFlightFailure.reject(new TypeError('Stale feed-1 failure'));
        await flushUi();

        expect(errorSpy).not.toHaveBeenCalled();
        expect(mocks.getCachedArticles).not.toHaveBeenCalled();
        expect(mocks.onRestorePaginationFocus).not.toHaveBeenCalled();
        expect(target.querySelector('[role="alert"]')).toBeNull();
        expect(document.activeElement).toBe(feedTwoLink);

        // 2. Route changes while appendCachedFallbackArticles() awaits IndexedDB
        fetchMock.mockResolvedValueOnce({
          ok: false,
          status: 500,
          json: async () => ({}),
        });
        triggerSentinelIntersect(target);
        await flushUi();

        const feedTwoRetryBtn = findButtonByText(target, 'Retry');
        feedTwoRetryBtn.focus();

        errorSpy.mockClear();
        mocks.getCachedArticles.mockClear();
        mocks.onRestorePaginationFocus.mockClear();

        const cacheDeferred =
          createDeferred<ReturnType<typeof makeArticle>[]>();
        mocks.getCachedArticles.mockReturnValueOnce(cacheDeferred.promise);
        fetchMock.mockRejectedValueOnce(new TypeError('Offline during feed-2'));

        feedTwoRetryBtn.click();
        await Promise.resolve();
        await svelteClient.tick();
        expect(mocks.getCachedArticles).toHaveBeenCalledTimes(1);

        // Change route (updating buildPaginationKey()) while IndexedDB cache read is still pending
        reactiveProps.feedId = null;
        reactiveProps.loadMoreSearchParams = { category: 'security' };
        reactiveProps.articles = [makeArticle('c1', 'Security Stream Story')];
        svelteClient.flushSync();

        const securityCardLink = target.querySelector(
          '#article-c1 .article-card-link',
        ) as HTMLAnchorElement;
        securityCardLink.focus();

        cacheDeferred.resolve([
          makeArticle('stale-cached', 'Stale Cached Feed Two Story'),
        ]);
        await flushUi();

        expect(target.querySelector('#article-stale-cached')).toBeNull();
        expect(target.querySelector('#article-c1')).not.toBeNull();
        expect(target.querySelector('[role="alert"]')).toBeNull();
        expect(mocks.onRestorePaginationFocus).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(securityCardLink);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe('/feeds/[id] Refresh feed and +layout Sync now focus retention', () => {
    it('keeps focus on Refresh feed during sync, blocks duplicate requests, and restores focus after goto when page > 1', async () => {
      mocks.page.url = new URL('http://localhost/feeds/f1?page=2');
      const syncDeferred = createDeferred<'completed'>();
      mocks.syncFeed.mockReturnValueOnce(syncDeferred.promise);

      const target = mountComponent(FeedDetailPageClient, {
        data: {
          articles: [],
          feed: {
            id: 'f1',
            title: 'Systems Feed',
            url: 'https://example.com/rss',
            enabled: true,
            error_count: 0,
          },
          feedId: 'f1',
          page: 2,
          totalPages: 3,
        },
      });
      await flushUi();

      const refreshBtn = findButtonByText(target, 'Refresh feed');
      expect(refreshBtn.hasAttribute('disabled')).toBe(false);
      refreshBtn.focus();
      expect(document.activeElement).toBe(refreshBtn);

      refreshBtn.click();
      await flushUi();

      // Focus remains on Refresh feed while busy; duplicate click is blocked
      expect(document.activeElement).toBe(refreshBtn);
      expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
      expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
      expect(refreshBtn.textContent?.trim()).toBe('Refreshing…');

      refreshBtn.click();
      expect(mocks.syncFeed).toHaveBeenCalledTimes(1);

      // Complete sync -> goto('/feeds/f1') blurs activeElement to BODY -> focusGuard restores Refresh feed
      syncDeferred.resolve('completed');
      await flushUi();

      expect(mocks.goto).toHaveBeenCalledWith('/feeds/f1', {
        replace: false,
        reset: false,
      });
      expect(document.activeElement).toBe(refreshBtn);
      expect(refreshBtn.getAttribute('aria-busy')).toBe('false');
      expect(refreshBtn.getAttribute('aria-disabled')).toBe('false');
      expect(refreshBtn.textContent?.trim()).toBe('Refresh feed');

      // Non-trigger 1: PullToRefresh gesture when Refresh feed lacks focus must NOT steal focus
      const settingsBtn = target.querySelector(
        'button[aria-label="Settings"]',
      ) as HTMLButtonElement;
      settingsBtn.focus();
      expect(document.activeElement).toBe(settingsBtn);

      mocks.goto.mockImplementationOnce(async () => undefined);
      mocks.syncFeed.mockResolvedValueOnce('completed');
      const pullWrapper = target.querySelector(
        '[role="presentation"][style*="overscroll-behavior-y"]',
      ) as HTMLElement;
      const dispatchTouch = (type: string, screenY: number) => {
        const evt = new Event(type, {
          bubbles: true,
          cancelable: true,
        }) as Event & {
          changedTouches?: Array<{ screenY: number }>;
        };
        evt.changedTouches = [{ screenY }];
        pullWrapper.dispatchEvent(evt);
      };
      dispatchTouch('touchstart', 0);
      dispatchTouch('touchmove', 200);
      dispatchTouch('touchend', 200);
      await flushUi();

      expect(mocks.syncFeed).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(settingsBtn);

      // Non-trigger 2: Tabbing away from Refresh feed while syncFeed is polling must NOT yank focus back
      const tabAwayDeferred = createDeferred<'completed'>();
      mocks.syncFeed.mockReturnValueOnce(tabAwayDeferred.promise);
      mocks.goto.mockImplementationOnce(async () => undefined);

      refreshBtn.focus();
      refreshBtn.click();
      await flushUi();
      expect(document.activeElement).toBe(refreshBtn);

      settingsBtn.focus();
      expect(document.activeElement).toBe(settingsBtn);

      tabAwayDeferred.resolve('completed');
      await flushUi();
      expect(document.activeElement).toBe(settingsBtn);
    });

    it('keeps focus on Sync now in #app-sidebar during handleManualSync and never steals focus on global shortcut r', async () => {
      const syncDeferred = createDeferred<boolean>();
      mocks.syncFeeds.mockReturnValueOnce(syncDeferred.promise);

      const childrenSnippet = svelteClient.createRawSnippet(() => ({
        render: () =>
          '<div><button type="button" id="reader-control">Reader Control</button></div>',
      }));

      const target = mountComponent(LayoutClient, {
        data: {
          sessionId: 'test-session',
          userId: 'admin',
          feeds: [],
          pinnedSearches: [],
          totalFeeds: 1,
          pausedFeeds: 0,
        },
        children: childrenSnippet,
      });
      await flushUi();

      const sidebar = target.querySelector('#app-sidebar') as HTMLElement;
      const syncBtn = findButtonByText(sidebar, 'Sync now');
      expect(syncBtn.hasAttribute('disabled')).toBe(false);
      syncBtn.focus();
      expect(document.activeElement).toBe(syncBtn);

      syncBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(syncBtn);
      expect(syncBtn.getAttribute('aria-busy')).toBe('true');
      expect(syncBtn.getAttribute('aria-disabled')).toBe('true');
      expect(syncBtn.textContent?.trim()).toBe('Syncing...');

      // Duplicate clicks blocked
      syncBtn.click();
      expect(mocks.syncFeeds).toHaveBeenCalledTimes(1);

      syncDeferred.resolve(true);
      await flushUi();

      expect(document.activeElement).toBe(syncBtn);
      expect(syncBtn.getAttribute('aria-busy')).toBe('false');
      expect(syncBtn.getAttribute('aria-disabled')).toBe('false');
      expect(syncBtn.textContent?.trim()).toBe('Sync now');

      // Non-trigger: pressing shortcut 'r' while focused on an unrelated button must NOT move focus to Sync now
      const readerControl = target.querySelector(
        '#reader-control',
      ) as HTMLButtonElement;
      readerControl.focus();
      expect(document.activeElement).toBe(readerControl);

      const secondSyncDeferred = createDeferred<boolean>();
      mocks.syncFeeds.mockReturnValueOnce(secondSyncDeferred.promise);

      const rKeyEvent = new Event('keydown', {
        bubbles: true,
        cancelable: true,
      }) as KeyboardEvent;
      Object.assign(rKeyEvent, {
        key: 'R',
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: true,
        isComposing: false,
        repeat: false,
      });
      readerControl.dispatchEvent(rKeyEvent);
      await flushUi();

      expect(mocks.syncFeeds).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(readerControl);

      secondSyncDeferred.resolve(true);
      await flushUi();
      expect(document.activeElement).toBe(readerControl);
    });
  });

  function pressKey(
    target: HTMLElement,
    key: string,
    options: {
      ctrlKey?: boolean;
      altKey?: boolean;
      metaKey?: boolean;
      shiftKey?: boolean;
      isComposing?: boolean;
    } = {},
  ) {
    const keydownEvent = new Event('keydown', {
      bubbles: true,
      cancelable: true,
    }) as KeyboardEvent;
    Object.assign(keydownEvent, {
      key,
      ctrlKey: options.ctrlKey ?? false,
      altKey: options.altKey ?? false,
      metaKey: options.metaKey ?? false,
      shiftKey: options.shiftKey ?? false,
      isComposing: options.isComposing ?? false,
      repeat: false,
    });
    const notCancelled = target.dispatchEvent(keydownEvent);

    // Mirror browser native activation when Enter or Space is pressed on an
    // active <button> or <input type="checkbox"> and keydown is not cancelled.
    const tag = target.tagName.toUpperCase();
    const isCheckbox =
      tag === 'INPUT' &&
      (target as HTMLInputElement).getAttribute('type') === 'checkbox';
    if (
      notCancelled &&
      !keydownEvent.defaultPrevented &&
      !options.ctrlKey &&
      !options.altKey &&
      !options.metaKey &&
      !options.isComposing &&
      ((tag === 'BUTTON' && (key === 'Enter' || key === ' ')) ||
        (isCheckbox && (key === ' ' || key === 'Enter')))
    ) {
      target.click();
    }

    return keydownEvent;
  }

  function setInputValue(input: HTMLInputElement, value: string) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  describe('Pointer and keyboard activation guards on focusable shared aria-disabled controls', () => {
    it('guards pointer click, Enter, and Space while keeping SpinnerButton, PaginationControl, ToggleButton, and ModalHeader focusable and Tab/Escape unblocked', async () => {
      const target = document.getElementById('app') as HTMLElement;

      // 1. SpinnerButton
      const onSpinnerClick = vi.fn();
      const spinnerProps = {
        busy: true,
        label: 'Save',
        busyLabel: 'Saving...',
      };
      // Use direct props object with reactive rerender via sub-containers
      const spinnerHost = document.createElement('div');
      const paginationHost = document.createElement('div');
      const toggleHost = document.createElement('div');
      const modalHeaderHost = document.createElement('div');
      target.append(spinnerHost, paginationHost, toggleHost, modalHeaderHost);

      mountComponent(
        SpinnerButtonClient,
        {
          busy: spinnerProps.busy,
          label: spinnerProps.label,
          busyLabel: spinnerProps.busyLabel,
          onclick: onSpinnerClick,
        },
        spinnerHost,
      );

      const onPaginate = vi.fn();
      mountComponent(
        PaginationControlClient,
        {
          label: 'Load more',
          busyLabel: 'Loading…',
          summary: 'Showing 25 of 60 stories',
          busy: true,
          onActivate: onPaginate,
        },
        paginationHost,
      );

      const onToggle = vi.fn();
      mountComponent(
        ToggleButtonClient,
        {
          pressed: false,
          label: 'Pin',
          accessibleLabel: 'Pin saved search Systems',
          busy: true,
          onclick: onToggle,
        },
        toggleHost,
      );

      const onCloseModal = vi.fn();
      mountComponent(
        ModalHeaderClient,
        {
          id: 'test-modal-title',
          title: 'Add New Feed',
          closeDisabled: true,
          onClose: onCloseModal,
        },
        modalHeaderHost,
      );
      await flushUi();

      expect(paginationHost.textContent).toContain('Showing 25 of 60 stories');

      const controls = [
        spinnerHost.querySelector('button') as HTMLButtonElement,
        paginationHost.querySelector('button') as HTMLButtonElement,
        toggleHost.querySelector('button') as HTMLButtonElement,
        modalHeaderHost.querySelector('button') as HTMLButtonElement,
      ];

      for (const btn of controls) {
        expect(btn.hasAttribute('disabled')).toBe(false);
        expect(btn.getAttribute('aria-disabled')).toBe('true');

        btn.focus();
        expect(document.activeElement).toBe(btn);

        // Pointer activation blocked while focused
        btn.click();
        expect(document.activeElement).toBe(btn);

        // Keyboard Enter and Space activations blocked while focused
        const enterEvt = pressKey(btn, 'Enter');
        expect(enterEvt.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(btn);

        const spaceEvt = pressKey(btn, ' ');
        expect(spaceEvt.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(btn);

        // Tab and Escape must NEVER be swallowed by aria-disabled guards
        const tabEvt = pressKey(btn, 'Tab');
        expect(tabEvt.defaultPrevented).toBe(false);

        const escEvt = pressKey(btn, 'Escape');
        expect(escEvt.defaultPrevented).toBe(false);
      }

      expect(onSpinnerClick).not.toHaveBeenCalled();
      expect(onPaginate).not.toHaveBeenCalled();
      expect(onToggle).not.toHaveBeenCalled();
      expect(onCloseModal).not.toHaveBeenCalled();

      // Verify active controls respond to keyboard Enter & Space normally
      const activeToggleHost = document.createElement('div');
      target.appendChild(activeToggleHost);
      const onActiveToggle = vi.fn();
      mountComponent(
        ToggleButtonClient,
        {
          pressed: true,
          label: 'Pin',
          accessibleLabel: 'Pin saved search Rust',
          busy: false,
          onclick: onActiveToggle,
        },
        activeToggleHost,
      );
      await flushUi();

      const activeToggleBtn = activeToggleHost.querySelector(
        'button',
      ) as HTMLButtonElement;
      activeToggleBtn.focus();
      const activeEnter = pressKey(activeToggleBtn, 'Enter');
      expect(activeEnter.defaultPrevented).toBe(false);
      expect(onActiveToggle).toHaveBeenCalledTimes(1);
    });
  });

  describe('/saved (savedOnly) pagination coordination with PaginationControl', () => {
    it('keeps Retry focusable and guarded against duplicate pointer/keyboard activations on /saved and focuses the first appended saved story', async () => {
      mocks.page.url = new URL('http://localhost/saved');
      const scrollMain = document.getElementById('main-content') as HTMLElement;
      Object.defineProperty(scrollMain, 'scrollTop', {
        value: 800,
        configurable: true,
      });
      Object.defineProperty(scrollMain, 'clientHeight', {
        value: 600,
        configurable: true,
      });
      Object.defineProperty(scrollMain, 'scrollHeight', {
        value: 1500,
        configurable: true,
      });

      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({}),
      });

      const target = mountComponent(ArticleListClient, {
        articles: [
          {
            id: 'bm-1',
            url: 'https://example.com/bm-1',
            title: 'Saved Story One',
            saved: true,
          },
        ],
        totalPages: 2,
        savedOnly: true,
        showInfiniteScroll: true,
        loadMoreSearchParams: { saved: '1', snapshotAt: '1700000000000' },
      });
      await flushUi();

      for (const obs of intersectionObservers) {
        for (const el of obs.targets) {
          obs.callback([{ isIntersecting: true, target: el }]);
        }
      }
      await flushUi();

      const retryBtn = findButtonByText(target, 'Retry');
      retryBtn.focus();
      expect(document.activeElement).toBe(retryBtn);

      const retryDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      fetchMock.mockReturnValueOnce(retryDeferred.promise);

      // Activate Retry with keyboard Enter
      pressKey(retryBtn, 'Enter');
      await flushUi();

      expect(document.activeElement).toBe(retryBtn);
      expect(retryBtn.getAttribute('aria-busy')).toBe('true');
      expect(retryBtn.getAttribute('aria-disabled')).toBe('true');

      // Duplicate pointer and keyboard presses while busy are blocked
      retryBtn.click();
      const blockedEnter = pressKey(retryBtn, 'Enter');
      const blockedSpace = pressKey(retryBtn, ' ');
      expect(blockedEnter.defaultPrevented).toBe(true);
      expect(blockedSpace.defaultPrevented).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      retryDeferred.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          articles: [
            {
              id: 'bm-2',
              url: 'https://example.com/bm-2',
              title: 'Saved Story Two',
              saved: true,
            },
          ],
        }),
      });
      await flushUi();

      const appendedSavedLink = target.querySelector(
        '#article-bm-2 .article-card-link',
      ) as HTMLAnchorElement;
      expect(appendedSavedLink).not.toBeNull();
      expect(document.activeElement).toBe(appendedSavedLink);
    });
  });

  describe('Add New Feed modal lifecycle and post-create refresh callback failure', () => {
    const sampleCandidate = {
      url: 'https://blog.example.com/feed.xml',
      title: 'Example Engineering Blog',
      description: 'Systems articles.',
      siteUrl: 'https://blog.example.com',
      format: 'rss',
      type: 'rss',
      alreadySubscribed: false,
      totalItems: 10,
      latestPostAt: Date.now() - 86_400_000,
      recentPostCount30d: 4,
      postsPerWeek: 0.9,
      hasPublishDates: true,
      isDormant: false,
      sampleItems: [],
    };

    function mountLayoutWithOpener(
      options: { unmountOpenerOnRefresh?: boolean } = {},
    ) {
      let removeOpenerOnRefresh = false;
      const childrenSnippet = svelteClient.createRawSnippet(() => ({
        render: () =>
          '<div><button type="button" id="open-add-feed-cta">Add a feed</button></div>',
      }));

      const target = mountComponent(LayoutClient, {
        data: {
          sessionId: 'test-session',
          userId: 'admin',
          feeds: [],
          pinnedSearches: [],
          totalFeeds: 0,
          pausedFeeds: 0,
        },
        children: childrenSnippet,
      });

      const openerBtn = target.querySelector(
        '#open-add-feed-cta',
      ) as HTMLButtonElement;
      // Wire opener button to open the Add New Feed modal via global '+' shortcut while focused on opener
      openerBtn.addEventListener('click', () => {
        openerBtn.focus();
        const addShortcut = new Event('keydown', {
          bubbles: true,
          cancelable: true,
        }) as KeyboardEvent;
        Object.assign(addShortcut, {
          key: '+',
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          shiftKey: true,
          isComposing: false,
          repeat: false,
        });
        openerBtn.dispatchEvent(addShortcut);
      });

      if (options.unmountOpenerOnRefresh) {
        removeOpenerOnRefresh = true;
      }

      return {
        target,
        openerBtn,
        maybeUnmountOpener: () => {
          if (removeOpenerOnRefresh && openerBtn.isConnected) {
            openerBtn.remove();
          }
        },
      };
    }

    it('blocks modal dismissal and duplicate pointer/keyboard submissions while busy and keeps controls focusable', async () => {
      const { target, openerBtn } = mountLayoutWithOpener();
      await flushUi();

      openerBtn.focus();
      openerBtn.click();
      await flushUi();

      const dialog = target.querySelector('[role="dialog"]') as HTMLElement;
      expect(dialog).not.toBeNull();

      const urlInput = dialog.querySelector(
        '#modal-feed-url',
      ) as HTMLInputElement;
      urlInput.focus();
      setInputValue(urlInput, 'https://blog.example.com');
      await flushUi();

      const previewDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(previewDeferred.promise);

      const submitBtn = dialog.querySelector(
        'button[type="submit"]',
      ) as HTMLButtonElement;
      submitBtn.focus();
      pressKey(submitBtn, 'Enter');
      await flushUi();

      // Focus stays on submit button while preview request is in flight
      expect(document.activeElement).toBe(submitBtn);
      expect(submitBtn.getAttribute('aria-busy')).toBe('true');
      expect(submitBtn.getAttribute('aria-disabled')).toBe('true');
      expect(urlInput.hasAttribute('disabled')).toBe(false);
      expect(urlInput.readOnly).toBe(true);
      expect(urlInput.getAttribute('aria-disabled')).toBe('true');

      // Duplicate pointer and keyboard activations are blocked
      submitBtn.click();
      expect(pressKey(submitBtn, 'Enter').defaultPrevented).toBe(true);
      expect(pressKey(submitBtn, ' ').defaultPrevented).toBe(true);
      expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

      // Modal Close button, Cancel button, Escape key, and backdrop click are all guarded while busy
      const closeBtn = dialog.querySelector(
        'button[aria-label="Close"]',
      ) as HTMLButtonElement;
      const cancelBtn = findButtonByText(dialog, 'Cancel');
      expect(closeBtn.getAttribute('aria-disabled')).toBe('true');
      expect(cancelBtn.getAttribute('aria-disabled')).toBe('true');

      closeBtn.focus();
      expect(document.activeElement).toBe(closeBtn);
      closeBtn.click();
      expect(pressKey(closeBtn, 'Enter').defaultPrevented).toBe(true);
      expect(target.querySelector('[role="dialog"]')).not.toBeNull();

      cancelBtn.focus();
      expect(document.activeElement).toBe(cancelBtn);
      cancelBtn.click();
      expect(pressKey(cancelBtn, ' ').defaultPrevented).toBe(true);
      expect(target.querySelector('[role="dialog"]')).not.toBeNull();

      pressKey(dialog, 'Escape');
      const backdrop = dialog.parentElement as HTMLElement;
      backdrop.dispatchEvent(
        new Event('click', { bubbles: true, cancelable: true }),
      );
      await flushUi();
      expect(target.querySelector('[role="dialog"]')).not.toBeNull();

      // Resolve preview with 400 validation error -> focuses #modal-feed-url with aria-invalid="true"
      previewDeferred.resolve({
        ok: false,
        status: 400,
        json: async () => ({ error: 'Invalid feed URL', field: 'url' }),
      });
      await flushUi();

      expect(document.activeElement).toBe(urlInput);
      expect(urlInput.getAttribute('aria-invalid')).toBe('true');
      expect(dialog.querySelector('#modal-feed-error')?.textContent).toContain(
        'Invalid feed URL',
      );
    });

    it('keeps a created subscription successful, closes the modal, and restores keyboard focus when post-create refreshAll() fails', async () => {
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      const { target, openerBtn } = mountLayoutWithOpener();
      await flushUi();

      openerBtn.focus();
      openerBtn.click();
      await flushUi();

      const dialog = target.querySelector('[role="dialog"]') as HTMLElement;
      const urlInput = dialog.querySelector(
        '#modal-feed-url',
      ) as HTMLInputElement;
      urlInput.focus();
      setInputValue(urlInput, 'https://blog.example.com');
      await flushUi();

      // Step 1: Preview succeeds
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          requestedUrl: 'https://blog.example.com',
          candidates: [sampleCandidate],
        }),
      });

      const submitBtn = dialog.querySelector(
        'button[type="submit"]',
      ) as HTMLButtonElement;
      submitBtn.focus();
      submitBtn.click();
      await flushUi();

      // Single-stream subscribable preview focuses Add Feed button
      expect(document.activeElement).toBe(submitBtn);
      expect(submitBtn.textContent?.trim()).toBe('Add Feed');

      // Step 2: POST /api/feeds succeeds (201), but post-create refreshAll() REJECTS!
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          feed: {
            id: 'feed-new-1',
            title: 'Example Engineering Blog',
            url: sampleCandidate.url,
          },
        }),
      });
      mocks.refreshAll.mockRejectedValueOnce(
        new Error('Transient post-create refresh failure'),
      );

      pressKey(submitBtn, 'Enter');
      await flushUi();

      // Subscription MUST stay successful: success toast fired, modal closed, no error alert, and focus restored to opener!
      expect(mocks.addToast).toHaveBeenCalledWith(
        'Feed added successfully',
        'success',
      );
      expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
      expect(target.querySelector('[role="dialog"]')).toBeNull();
      expect(target.querySelector('#modal-feed-error')).toBeNull();
      expect(document.activeElement).toBe(openerBtn);

      // Also verify fallback to #main-content when opener disconnected AND refreshAll() rejects!
      openerBtn.focus();
      openerBtn.click();
      await flushUi();

      const secondDialog = target.querySelector(
        '[role="dialog"]',
      ) as HTMLElement;
      const secondUrlInput = secondDialog.querySelector(
        '#modal-feed-url',
      ) as HTMLInputElement;
      secondUrlInput.focus();
      setInputValue(secondUrlInput, 'https://blog.example.com');
      await flushUi();

      mocks.fetchWithCsrf
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            requestedUrl: 'https://blog.example.com',
            candidates: [sampleCandidate],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 201,
          json: async () => ({
            feed: {
              id: 'feed-new-2',
              title: 'Example Engineering Blog',
              url: sampleCandidate.url,
            },
          }),
        });

      const secondSubmit = secondDialog.querySelector(
        'button[type="submit"]',
      ) as HTMLButtonElement;
      secondSubmit.click();
      await flushUi();

      mocks.refreshAll.mockImplementationOnce(async () => {
        openerBtn.remove();
        throw new Error('Refresh failed after unmounting empty-state opener');
      });

      secondSubmit.click();
      await flushUi();

      expect(target.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(
        target.querySelector('#main-content'),
      );
      consoleErrorSpy.mockRestore();
    });

    it('keeps a created subscription successful, keeps modal open, and focuses #modal-feed-url when addAnother is checked and post-create refreshAll() fails', async () => {
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      const { target, openerBtn } = mountLayoutWithOpener();
      await flushUi();

      openerBtn.focus();
      openerBtn.click();
      await flushUi();

      const dialog = target.querySelector('[role="dialog"]') as HTMLElement;
      const urlInput = dialog.querySelector(
        '#modal-feed-url',
      ) as HTMLInputElement;
      const addAnotherCheckbox = dialog.querySelector(
        '#modal-feed-add-another',
      ) as HTMLInputElement;

      addAnotherCheckbox.checked = true;
      addAnotherCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
      urlInput.focus();
      setInputValue(urlInput, 'https://blog.example.com');
      await flushUi();

      mocks.fetchWithCsrf
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            requestedUrl: 'https://blog.example.com',
            candidates: [sampleCandidate],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 201,
          json: async () => ({
            feed: {
              id: 'feed-new-3',
              title: 'Example Engineering Blog',
              url: sampleCandidate.url,
            },
          }),
        });
      mocks.refreshAll.mockRejectedValueOnce(
        new Error('Sidebar refresh failed'),
      );

      const submitBtn = dialog.querySelector(
        'button[type="submit"]',
      ) as HTMLButtonElement;
      submitBtn.focus();
      submitBtn.click();
      await flushUi();

      submitBtn.click();
      await flushUi();

      // Subscription stays successful: no #modal-feed-error, session count incremented, modal stays open, and #modal-feed-url has focus!
      expect(mocks.addToast).toHaveBeenCalledWith(
        'Feed added successfully',
        'success',
      );
      expect(target.querySelector('[role="dialog"]')).toBe(dialog);
      expect(dialog.querySelector('#modal-feed-error')).toBeNull();
      expect(dialog.textContent).toContain('Added 1 feed in this session.');
      expect(findButtonByText(dialog, 'Done')).not.toBeNull();

      const nextUrlInput = dialog.querySelector(
        '#modal-feed-url',
      ) as HTMLInputElement;
      expect(nextUrlInput).not.toBeNull();
      expect(nextUrlInput.value).toBe('');
      expect(document.activeElement).toBe(nextUrlInput);

      // Dismissing the persistent modal via Done after the post-create refresh failure closes cleanly and restores focus to opener
      const doneBtn = findButtonByText(dialog, 'Done');
      doneBtn.focus();
      doneBtn.click();
      await flushUi();
      expect(target.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(openerBtn);

      // Also verify FeedSubscriptionForm with onCancel when onSuccess rejects without unmounting the form
      const persistentModalHost = document.createElement('div');
      target.appendChild(persistentModalHost);
      const persistentOnCancel = vi.fn();
      const rejectingModalOnSuccess = vi
        .fn()
        .mockRejectedValueOnce(new Error('Modal refresh callback failed'));
      mountComponent(
        FeedSubscriptionFormClient,
        {
          idPrefix: 'persistent-modal-feed',
          initialPreviewUrl: 'https://blog.example.com',
          initialPreviewCandidates: [sampleCandidate],
          onCancel: persistentOnCancel,
          onSuccess: rejectingModalOnSuccess,
        },
        persistentModalHost,
      );
      await flushUi();

      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          feed: { id: 'feed-persistent-1', title: 'Example Engineering Blog' },
        }),
      });
      const persistentSubmit = persistentModalHost.querySelector(
        'button[type="submit"]',
      ) as HTMLButtonElement;
      persistentSubmit.focus();
      persistentSubmit.click();
      await flushUi();

      expect(rejectingModalOnSuccess).toHaveBeenCalledOnce();
      expect(
        persistentModalHost.querySelector('#persistent-modal-feed-error'),
      ).toBeNull();
      expect(document.activeElement).toBe(
        persistentModalHost.querySelector('#persistent-modal-feed-url'),
      );

      // Also verify standalone FeedSubscriptionForm directly when onSuccess rejects
      const standaloneHost = document.createElement('div');
      target.appendChild(standaloneHost);
      const failingOnSuccess = vi
        .fn()
        .mockRejectedValueOnce(new Error('Refresh callback boom'));
      mountComponent(
        FeedSubscriptionFormClient,
        {
          idPrefix: 'standalone-feed',
          initialPreviewUrl: 'https://blog.example.com',
          initialPreviewCandidates: [sampleCandidate],
          onSuccess: failingOnSuccess,
        },
        standaloneHost,
      );
      await flushUi();

      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          feed: { id: 'feed-standalone-1', title: 'Example Engineering Blog' },
        }),
      });

      const standaloneSubmit = standaloneHost.querySelector(
        'button[type="submit"]',
      ) as HTMLButtonElement;
      standaloneSubmit.focus();
      standaloneSubmit.click();
      await flushUi();

      expect(failingOnSuccess).toHaveBeenCalledOnce();
      expect(standaloneHost.querySelector('#standalone-feed-error')).toBeNull();
      expect(document.activeElement).toBe(
        standaloneHost.querySelector('#standalone-feed-url'),
      );

      // Also verify preview where all candidates are already subscribed surfaces alert and focuses #standalone-feed-change-url
      const standaloneUrl = standaloneHost.querySelector(
        '#standalone-feed-url',
      ) as HTMLInputElement;
      setInputValue(standaloneUrl, 'https://blog.example.com');
      await flushUi();

      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          requestedUrl: 'https://blog.example.com',
          candidates: [{ ...sampleCandidate, alreadySubscribed: true }],
        }),
      });

      const nextStandaloneSubmit = standaloneHost.querySelector(
        '#standalone-feed-submit',
      ) as HTMLButtonElement;
      nextStandaloneSubmit.focus();
      nextStandaloneSubmit.click();
      await flushUi();

      expect(
        standaloneHost.querySelector('#standalone-feed-error')?.textContent,
      ).toContain('You already follow this feed.');
      expect(document.activeElement).toBe(
        standaloneHost.querySelector('#standalone-feed-change-url'),
      );
      consoleErrorSpy.mockRestore();
    });
  });

  describe('Onboarding and per-feed settings focusable async controls', () => {
    it('guards onboarding Step 1 and Step 2 controls while busy and hands off keyboard focus cleanly across steps and errors', async () => {
      mocks.page.url = new URL('http://localhost/onboarding');
      mocks.page.data = {
        ...mocks.page.data,
        feeds: [
          { id: 'f1', title: 'Existing Feed', url: 'https://ex.com/rss' },
        ],
        feedCategories: ['Tech'],
      };

      const target = mountComponent(OnboardingPageClient, {});
      await flushUi();

      const urlInput = target.querySelector(
        '#onboarding-feed-url',
      ) as HTMLInputElement;
      const importBtn = findButtonByText(target, 'Import OPML');
      const continueBtn = findButtonByText(target, 'Continue (1)');
      expect(importBtn.hasAttribute('disabled')).toBe(false);
      expect(continueBtn.hasAttribute('disabled')).toBe(false);

      // Start preview so Step 1 becomes busy -> Import OPML and Continue (1) stay focusable with aria-disabled="true"
      urlInput.focus();
      setInputValue(urlInput, 'https://example.org/rss');
      await flushUi();

      const previewDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(previewDeferred.promise);

      const addFeedSubmit = target.querySelector(
        'button[type="submit"]',
      ) as HTMLButtonElement;
      addFeedSubmit.click();
      await flushUi();

      expect(importBtn.getAttribute('aria-disabled')).toBe('true');
      expect(continueBtn.getAttribute('aria-disabled')).toBe('true');
      continueBtn.focus();
      expect(document.activeElement).toBe(continueBtn);
      continueBtn.click();
      expect(pressKey(continueBtn, 'Enter').defaultPrevented).toBe(true);
      expect(target.textContent).toContain('Step 1 of 2');

      previewDeferred.resolve({
        ok: false,
        status: 422,
        json: async () => ({ error: 'Unreadable feed', field: 'url' }),
      });
      await flushUi();

      // Advance to Step 2 -> focuses Start reading
      continueBtn.focus();
      pressKey(continueBtn, 'Enter');
      await flushUi();

      expect(target.textContent).toContain('Step 2 of 2');
      const startReadingBtn = findButtonByText(target, 'Start reading');
      expect(document.activeElement).toBe(startReadingBtn);

      // Step 2 setup failure retains focus on Start reading and guards Back / Configure AI while in flight
      const setupDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(setupDeferred.promise);

      startReadingBtn.click();
      await flushUi();

      const backBtn = findButtonByText(target, 'Back');
      const configAiBtn = findButtonByText(target, 'Configure AI');
      expect(document.activeElement).toBe(startReadingBtn);
      expect(startReadingBtn.getAttribute('aria-busy')).toBe('true');
      expect(backBtn.getAttribute('aria-disabled')).toBe('true');
      expect(configAiBtn.getAttribute('aria-disabled')).toBe('true');

      expect(pressKey(backBtn, 'Enter').defaultPrevented).toBe(true);
      expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(2);

      setupDeferred.resolve({
        ok: false,
        status: 500,
        json: async () => ({}),
      });
      await flushUi();

      expect(document.activeElement).toBe(startReadingBtn);
      expect(target.querySelector('#setup-error')?.textContent).toContain(
        'Could not finish setup.',
      );

      // Back returns to Step 1 and focuses #onboarding-feed-url
      backBtn.focus();
      pressKey(backBtn, 'Enter');
      await flushUi();

      expect(target.textContent).toContain('Step 1 of 2');
      expect(document.activeElement).toBe(
        target.querySelector('#onboarding-feed-url'),
      );

      // OPML import with unchanged > 0 stays on Step 1, renders structured summary, and keeps focus on Import OPML
      const stepOneImportBtn = findButtonByText(target, 'Import OPML');
      stepOneImportBtn.focus();
      stepOneImportBtn.click();
      await flushUi();
      const opmlOpts = mocks.openOpmlImportPicker.mock.calls.at(-1)?.[0] as {
        onStart?: () => void;
        onSuccess?: (res: Record<string, unknown>) => Promise<void>;
      };
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          feeds: [
            { id: 'f1', title: 'Existing Feed', url: 'https://ex.com/rss' },
          ],
        }),
      });
      opmlOpts.onStart?.();
      await opmlOpts.onSuccess?.({
        imported: 0,
        added: 0,
        updated: 0,
        unchanged: 1,
        errors: [],
      });
      await flushUi();
      expect(target.textContent).toContain('Step 1 of 2');
      expect(target.textContent).toContain('1 unchanged');
      expect(document.activeElement).toBe(stepOneImportBtn);

      // OPML import with added + updated > 0 reconciles offline cache, advances to Step 2 with structured summary, and hands off focus to Start reading
      stepOneImportBtn.click();
      await flushUi();
      const secondOpmlOpts = mocks.openOpmlImportPicker.mock.calls.at(
        -1,
      )?.[0] as {
        onStart?: () => void;
        onSuccess?: (res: Record<string, unknown>) => Promise<void>;
      };
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          feeds: [
            { id: 'f1', title: 'Existing Feed', url: 'https://ex.com/rss' },
            { id: 'f2', title: 'Imported Feed', url: 'https://imp.com/rss' },
          ],
        }),
      });
      const opmlSuccessResult = {
        imported: 1,
        added: 1,
        updated: 0,
        unchanged: 1,
        errors: [],
      };
      secondOpmlOpts.onStart?.();
      await secondOpmlOpts.onSuccess?.(opmlSuccessResult);
      await flushUi();

      expect(mocks.reconcileOpmlOfflineCache).toHaveBeenCalledWith(
        'admin',
        opmlSuccessResult,
      );
      expect(target.textContent).toContain('Step 2 of 2');
      expect(target.textContent).toContain('1 added');
      expect(document.activeElement).toBe(
        findButtonByText(target, 'Start reading'),
      );
    });

    it('keeps Save Changes focused in /feeds/[id] settings across 400 field errors and post-save refresh failures', async () => {
      mocks.page.url = new URL('http://localhost/feeds/f1');
      const target = mountComponent(FeedDetailPageClient, {
        data: {
          articles: [],
          feed: {
            id: 'f1',
            title: 'Systems Feed',
            url: 'https://example.com/rss',
            enabled: true,
            error_count: 0,
          },
          feedId: 'f1',
          page: 1,
          totalPages: 1,
          proxyAvailable: true,
        },
      });
      await flushUi();

      const settingsBtn = target.querySelector(
        'button[aria-label="Settings"]',
      ) as HTMLButtonElement;
      settingsBtn.click();
      await flushUi();

      // No empty role="alert" rendered before errors occur
      expect(target.querySelector('#feed-settings-error')).toBeNull();

      const saveBtn = findButtonByText(target, 'Save Changes');
      const selectEl = target.querySelector('select') as HTMLSelectElement;
      saveBtn.focus();

      const patchDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(patchDeferred.promise);

      pressKey(saveBtn, 'Enter');
      await flushUi();

      // Save Changes stays focused with aria-busy="true", select & inputs are guarded
      expect(document.activeElement).toBe(saveBtn);
      expect(saveBtn.getAttribute('aria-busy')).toBe('true');
      expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
      expect(pressKey(saveBtn, 'Enter').defaultPrevented).toBe(true);
      expect(pressKey(selectEl, 'ArrowDown').defaultPrevented).toBe(true);
      expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

      // 400 error on css_selector wires aria-invalid and aria-describedby while keeping focus on Save Changes
      patchDeferred.resolve({
        ok: false,
        status: 400,
        json: async () => ({
          error: 'Invalid CSS selector syntax',
          field: 'css_selector',
        }),
      });
      await flushUi();

      expect(document.activeElement).toBe(saveBtn);
      expect(
        target.querySelector('#feed-settings-error')?.textContent,
      ).toContain('Invalid CSS selector syntax');
      const cssInput = target.querySelector(
        'input.font-mono',
      ) as HTMLInputElement;
      expect(cssInput.getAttribute('aria-invalid')).toBe('true');
      expect(cssInput.getAttribute('aria-describedby')).toContain(
        'feed-settings-error',
      );

      // 200 save succeeds and stays successful even if post-save refreshAll() rejects
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          feed: {
            id: 'f1',
            title: 'Systems Feed',
            url: 'https://example.com/rss',
            enabled: true,
            error_count: 0,
          },
        }),
      });
      mocks.refreshAll.mockRejectedValueOnce(new Error('Refresh failed'));

      saveBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(saveBtn);
      expect(target.querySelector('#feed-settings-error')).toBeNull();
      expect(target.textContent).toContain('Settings saved!');
    });
  });

  describe('/settings/status retry focus retention and fallbacks', () => {
    it('retains focus across failing feed Retry, suspended feed Retry, and Retry failed crawls in flight, on HTTP 500, and when rows unmount on HTTP 200', async () => {
      const state = createReactiveProps({
        data: {
          failingFeeds: [
            {
              id: 'fail-1',
              title: 'Failing Feed Alpha',
              last_error: 'HTTP 502 Bad Gateway',
              error_count: 3,
              last_http_status: 502,
            },
            {
              id: 'fail-2',
              title: 'Failing Feed Beta',
              last_error: 'Timeout',
              error_count: 2,
              last_http_status: 504,
            },
          ],
          suspendedFeeds: [
            {
              id: 'susp-1',
              title: 'Suspended Feed Gamma',
              last_error: 'HTTP 410 Gone',
              error_count: 5,
              poll_suspended_reason: 'gone',
              last_http_status: 410,
            },
          ],
          crawl: {
            counts: { queued: 0, processing: 0, completed: 10, failed: 2 },
            retryableFailedCount: 2,
            recentFailures: [],
          },
        },
      });

      const target = mountComponent(StatusPageClient, state);
      await flushUi();

      // 1. Failing feed Retry: in-flight focus, concurrent sibling independence, HTTP 500 retention, HTTP 200 unmount fallback
      const failBtn1 = target.querySelector(
        'button[aria-label="Retry Failing Feed Alpha"]',
      ) as HTMLButtonElement;
      const failBtn2 = target.querySelector(
        'button[aria-label="Retry Failing Feed Beta"]',
      ) as HTMLButtonElement;
      expect(failBtn1.hasAttribute('disabled')).toBe(false);
      failBtn1.focus();

      const syncFail500 = createDeferred<string>();
      mocks.syncFeed.mockReturnValueOnce(syncFail500.promise);

      pressKey(failBtn1, 'Enter');
      await flushUi();

      expect(document.activeElement).toBe(failBtn1);
      expect(failBtn1.getAttribute('aria-busy')).toBe('true');
      expect(failBtn1.getAttribute('aria-disabled')).toBe('true');
      expect(failBtn2.getAttribute('aria-disabled')).toBe('false');
      expect(failBtn2.hasAttribute('disabled')).toBe(false);

      // Duplicate activations on self are blocked while sibling remains interactive
      failBtn1.click();
      expect(pressKey(failBtn1, 'Enter').defaultPrevented).toBe(true);
      expect(mocks.syncFeed).toHaveBeenCalledTimes(1);

      // Simulate HTTP 500 error path (syncFeed returns 'failed', row stays mounted)
      syncFail500.resolve('failed');
      await flushUi();
      expect(document.activeElement).toBe(failBtn1);
      expect(failBtn1.getAttribute('aria-busy')).toBe('false');
      expect(failBtn1.getAttribute('aria-disabled')).toBe('false');

      // Simulate HTTP 200 transition where feed moves from failingFeeds to suspendedFeeds -> focuses #status-feed-link-fail-1
      mocks.syncFeed.mockResolvedValueOnce('completed');
      mocks.refreshAll.mockImplementationOnce(async () => {
        state.data.failingFeeds = state.data.failingFeeds.filter(
          (f) => f.id !== 'fail-1',
        );
        state.data.suspendedFeeds = [
          {
            id: 'fail-1',
            title: 'Failing Feed Alpha',
            last_error: 'HTTP 410 Gone',
            error_count: 4,
            poll_suspended_reason: 'gone_410',
            last_http_status: 410,
          },
          ...state.data.suspendedFeeds,
        ];
      });
      failBtn1.click();
      await flushUi();
      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'status-feed-link-fail-1',
      );

      // Simulate HTTP 200 recovery where Failing Feed Beta disappears completely -> falls back to #main-content
      failBtn2.focus();
      mocks.syncFeed.mockResolvedValueOnce('completed');
      mocks.refreshAll.mockImplementationOnce(async () => {
        state.data.failingFeeds = state.data.failingFeeds.filter(
          (f) => f.id !== 'fail-2',
        );
      });
      failBtn2.click();
      await flushUi();
      expect(document.activeElement).toBe(
        document.getElementById('main-content'),
      );

      // 2. Suspended feed Retry: in-flight focus, HTTP 500 retention, HTTP 200 retention + unmount fallback
      const suspBtn = target.querySelector(
        'button[aria-label="Retry Suspended Feed Gamma"]',
      ) as HTMLButtonElement;
      suspBtn.focus();

      const syncSuspDeferred = createDeferred<string>();
      mocks.syncFeed.mockReturnValueOnce(syncSuspDeferred.promise);

      pressKey(suspBtn, ' ');
      await flushUi();

      expect(document.activeElement).toBe(suspBtn);
      expect(suspBtn.getAttribute('aria-busy')).toBe('true');
      expect(suspBtn.getAttribute('aria-disabled')).toBe('true');

      // Simulate HTTP 500 (rejects) -> retains focus on Retry button
      syncSuspDeferred.reject(new Error('HTTP 500 Internal Server Error'));
      await flushUi();
      expect(document.activeElement).toBe(suspBtn);
      expect(suspBtn.getAttribute('aria-busy')).toBe('false');

      // Simulate HTTP 200 where row stays mounted -> retains focus on Retry button
      mocks.syncFeed.mockResolvedValueOnce('completed');
      suspBtn.click();
      await flushUi();
      expect(document.activeElement).toBe(suspBtn);

      // 3. Full-Text Crawling Retry failed crawls: in-flight, HTTP 500, and HTTP 200 when retryableFailedCount drops to 0
      const retryCrawlsBtn = findButtonByText(
        target,
        'Retry failed crawls (2)',
      );
      retryCrawlsBtn.focus();

      const crawl500 = createDeferred<{ queuedCount: number } | null>();
      mocks.retryFailedCrawls.mockReturnValueOnce(crawl500.promise);

      pressKey(retryCrawlsBtn, 'Enter');
      await flushUi();

      expect(document.activeElement).toBe(retryCrawlsBtn);
      expect(retryCrawlsBtn.getAttribute('aria-busy')).toBe('true');
      expect(retryCrawlsBtn.getAttribute('aria-disabled')).toBe('true');
      expect(pressKey(retryCrawlsBtn, 'Enter').defaultPrevented).toBe(true);
      expect(mocks.retryFailedCrawls).toHaveBeenCalledTimes(1);

      // HTTP 500 (returns null) -> keeps focus on Retry failed crawls (2)
      crawl500.resolve(null);
      await flushUi();
      expect(document.activeElement).toBe(retryCrawlsBtn);
      expect(retryCrawlsBtn.getAttribute('aria-disabled')).toBe('false');

      // HTTP 200 -> retryableFailedCount drops to 0, button stays mounted with aria-disabled="true" and retains focus
      mocks.retryFailedCrawls.mockResolvedValueOnce({ queuedCount: 2 });
      mocks.refreshAll.mockImplementationOnce(async () => {
        state.data.crawl.retryableFailedCount = 0;
      });

      retryCrawlsBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(retryCrawlsBtn);
      expect(retryCrawlsBtn.hasAttribute('disabled')).toBe(false);
      expect(retryCrawlsBtn.getAttribute('aria-disabled')).toBe('true');
      expect(retryCrawlsBtn.textContent?.trim()).toBe('Retry failed crawls');
    });
  });

  describe('/feeds per-card Retry crawls focus retention and fallback', () => {
    it('retains focus on per-card Retry crawls in flight and on HTTP 500, and falls back to #feed-card-link-{id} when unmounted', async () => {
      const state = createReactiveProps({
        data: {
          feeds: [
            {
              id: 'feed-crawl-1',
              title: 'Crawl Feed One',
              url: 'https://example.com/1.xml',
              site_url: 'https://example.com',
              category: 'Tech',
              enabled: true,
              error_count: 0,
              crawl_failure_count: 3,
              article_count: 12,
              unread_count: 4,
            },
            {
              id: 'feed-crawl-2',
              title: 'Crawl Feed Two',
              url: 'https://example.com/2.xml',
              site_url: 'https://example.com',
              category: 'Tech',
              enabled: true,
              error_count: 0,
              crawl_failure_count: 1,
              article_count: 8,
              unread_count: 2,
            },
          ],
          categories: ['Tech'],
          proxyAvailable: false,
        },
      });

      const target = mountComponent(
        FeedsPageClient,
        state,
        document.getElementById('app') as HTMLElement,
        new Map([['openAddFeed', () => undefined]]),
      );
      await flushUi();

      const retryBtns = Array.from(target.querySelectorAll('button')).filter(
        (btn) => btn.textContent?.trim() === 'Retry crawls',
      ) as HTMLButtonElement[];
      expect(retryBtns).toHaveLength(2);
      const [retryBtn1, retryBtn2] = retryBtns;

      retryBtn1.focus();
      expect(document.activeElement).toBe(retryBtn1);

      const crawlDeferred = createDeferred<{ queuedCount: number } | null>();
      mocks.retryFailedCrawls.mockReturnValueOnce(crawlDeferred.promise);

      pressKey(retryBtn1, 'Enter');
      await flushUi();

      // Both self and sibling card Retry crawls use aria-disabled without native disabled
      expect(document.activeElement).toBe(retryBtn1);
      expect(retryBtn1.hasAttribute('disabled')).toBe(false);
      expect(retryBtn1.getAttribute('aria-busy')).toBe('true');
      expect(retryBtn1.getAttribute('aria-disabled')).toBe('true');
      expect(retryBtn2.hasAttribute('disabled')).toBe(false);
      expect(retryBtn2.getAttribute('aria-disabled')).toBe('true');

      // Duplicate pointer and keyboard activations on self and sibling are blocked
      retryBtn1.click();
      expect(pressKey(retryBtn1, 'Enter').defaultPrevented).toBe(true);
      retryBtn2.click();
      expect(pressKey(retryBtn2, ' ').defaultPrevented).toBe(true);
      expect(mocks.retryFailedCrawls).toHaveBeenCalledTimes(1);

      // HTTP 500 (null) -> retains focus on Retry crawls button
      crawlDeferred.resolve(null);
      await flushUi();
      expect(document.activeElement).toBe(retryBtn1);
      expect(retryBtn1.getAttribute('aria-busy')).toBe('false');
      expect(retryBtn1.getAttribute('aria-disabled')).toBe('false');

      // HTTP 200 where crawl_failure_count drops to 0 -> button unmounts, focus lands on #feed-card-link-feed-crawl-1
      mocks.retryFailedCrawls.mockResolvedValueOnce({ queuedCount: 3 });
      mocks.refreshAll.mockImplementationOnce(async () => {
        state.data.feeds = state.data.feeds.map((f) =>
          f.id === 'feed-crawl-1' ? { ...f, crawl_failure_count: 0 } : f,
        );
      });

      retryBtn1.click();
      await flushUi();

      const cardLink1 = target.querySelector(
        '#feed-card-link-feed-crawl-1',
      ) as HTMLAnchorElement;
      expect(cardLink1).not.toBeNull();
      expect(retryBtn1.isConnected).toBe(false);
      expect(document.activeElement).toBe(cardLink1);
    });
  });

  describe('/settings ranking provider confirmation and OPML import focus', () => {
    it('supports Escape dismissal when idle, keeps Confirm switch mounted and focused in flight, and restores #save-ranking-provider-trigger across HTTP 200 and HTTP 500', async () => {
      const target = mountComponent(SettingsPageClient, {
        data: {
          userId: 'admin',
          rankingProvider: 'jev',
          rankingProviderConfigured: { jev: true, subq: true },
          articleOpenMode: 'app',
          hideOnOpen: false,
        },
        form: null,
      });
      await flushUi();

      const saveTrigger = target.querySelector(
        '#save-ranking-provider-trigger',
      ) as HTMLButtonElement;
      expect(saveTrigger.hasAttribute('disabled')).toBe(false);
      expect(saveTrigger.getAttribute('aria-disabled')).toBe('true');

      // Guarded while unchanged
      saveTrigger.focus();
      saveTrigger.click();
      expect(pressKey(saveTrigger, 'Enter').defaultPrevented).toBe(true);
      expect(
        target.querySelector('[aria-label="Confirm ranking provider switch"]'),
      ).toBeNull();

      // Switch provider select to subq
      const providerSelect = target.querySelector(
        'select[aria-describedby="ranking-provider-status"]',
      ) as HTMLSelectElement;
      providerSelect.value = 'subq';
      providerSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await flushUi();

      expect(saveTrigger.getAttribute('aria-disabled')).toBe('false');
      saveTrigger.focus();
      pressKey(saveTrigger, 'Enter');
      await flushUi();

      // Inline confirmation opens with initial focus on #confirm-ranking-provider-switch
      const confirmGroup = target.querySelector(
        '[aria-label="Confirm ranking provider switch"]',
      ) as HTMLElement;
      const confirmBtn = target.querySelector(
        '#confirm-ranking-provider-switch',
      ) as HTMLButtonElement;
      expect(confirmGroup).not.toBeNull();
      expect(document.activeElement).toBe(confirmBtn);

      // Escape when idle closes confirmation and restores focus to #save-ranking-provider-trigger
      const escIdle = pressKey(confirmBtn, 'Escape');
      await flushUi();
      expect(escIdle.defaultPrevented).toBe(true);
      expect(
        target.querySelector('[aria-label="Confirm ranking provider switch"]'),
      ).toBeNull();
      expect(document.activeElement).toBe(saveTrigger);

      // Re-open confirmation and test HTTP 500 in-flight + settlement
      saveTrigger.click();
      await flushUi();
      const confirmBtn500 = target.querySelector(
        '#confirm-ranking-provider-switch',
      ) as HTMLButtonElement;
      const cancelBtn500 = findButtonByText(
        target.querySelector(
          '[aria-label="Confirm ranking provider switch"]',
        ) as HTMLElement,
        'Cancel',
      );
      expect(document.activeElement).toBe(confirmBtn500);

      const save500 = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(save500.promise);

      pressKey(confirmBtn500, 'Enter');
      await flushUi();

      // Confirmation stays mounted and Confirm switch stays focused with aria-disabled="true" & aria-busy="true"
      expect(
        target.querySelector('[aria-label="Confirm ranking provider switch"]'),
      ).not.toBeNull();
      expect(document.activeElement).toBe(confirmBtn500);
      expect(confirmBtn500.hasAttribute('disabled')).toBe(false);
      expect(confirmBtn500.getAttribute('aria-disabled')).toBe('true');
      expect(confirmBtn500.getAttribute('aria-busy')).toBe('true');
      expect(cancelBtn500.getAttribute('aria-disabled')).toBe('true');

      // Escape, Cancel, and duplicate Enter/Space are blocked while savingRankingProvider is true
      pressKey(confirmBtn500, 'Escape');
      cancelBtn500.click();
      expect(pressKey(confirmBtn500, 'Enter').defaultPrevented).toBe(true);
      await flushUi();
      expect(
        target.querySelector('[aria-label="Confirm ranking provider switch"]'),
      ).not.toBeNull();
      expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

      // Settle HTTP 500 -> confirmation closes and focus lands on #save-ranking-provider-trigger (still enabled to retry)
      save500.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Internal Server Error' }),
      });
      await flushUi();

      expect(
        target.querySelector('[aria-label="Confirm ranking provider switch"]'),
      ).toBeNull();
      expect(document.activeElement).toBe(saveTrigger);
      expect(saveTrigger.getAttribute('aria-disabled')).toBe('false');

      // Re-open and settle HTTP 200 -> focus lands on #save-ranking-provider-trigger (now aria-disabled="true", not native disabled)
      saveTrigger.click();
      await flushUi();
      const confirmBtn200 = target.querySelector(
        '#confirm-ranking-provider-switch',
      ) as HTMLButtonElement;
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          provider: 'subq',
          configured: true,
        }),
      });
      confirmBtn200.click();
      await flushUi();

      expect(document.activeElement).toBe(saveTrigger);
      expect(saveTrigger.hasAttribute('disabled')).toBe(false);
      expect(saveTrigger.getAttribute('aria-disabled')).toBe('true');
    });

    it('keeps Import OPML focusable with aria-disabled while importing', async () => {
      let setBusyFn: ((busy: boolean) => void) | undefined;
      mocks.importOpmlWithToasts.mockImplementationOnce(
        (opts: { setBusy: (b: boolean) => void }) => {
          setBusyFn = opts.setBusy;
          opts.setBusy(true);
        },
      );

      const target = mountComponent(SettingsPageClient, {
        data: {
          userId: 'admin',
          rankingProvider: 'jev',
          rankingProviderConfigured: { jev: true, subq: false },
          articleOpenMode: 'app',
          hideOnOpen: false,
        },
        form: null,
      });
      await flushUi();

      const importBtn = findButtonByText(target, 'Import OPML');
      importBtn.focus();
      pressKey(importBtn, 'Enter');
      await flushUi();

      expect(document.activeElement).toBe(importBtn);
      expect(importBtn.hasAttribute('disabled')).toBe(false);
      expect(importBtn.getAttribute('aria-disabled')).toBe('true');
      expect(importBtn.getAttribute('aria-busy')).toBe('true');
      expect(pressKey(importBtn, 'Enter').defaultPrevented).toBe(true);
      expect(mocks.importOpmlWithToasts).toHaveBeenCalledTimes(1);

      setBusyFn?.(false);
      await flushUi();
      expect(document.activeElement).toBe(importBtn);
      expect(importBtn.getAttribute('aria-disabled')).toBe('false');
    });
  });

  describe('/settings/ai registry retry, async actions, and clear confirmation focus', () => {
    const sampleProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        requiredEnvVars: [],
        models: [
          {
            id: 'gpt-4o-mini',
            name: 'GPT-4o mini',
            contextWindow: 128000,
            reasoning: false,
            toolCall: true,
            inputPrice: 0.15,
            outputPrice: 0.6,
          },
        ],
      },
    ];

    it('keeps [role="alert"] and Retry mounted in flight during manual registry retry, announces status politely, and focuses #ai-model-search on recovery', async () => {
      // Initial load fails on /api/ai/providers so [role="alert"] renders
      fetchMock.mockImplementation(async (url: string) => {
        if (String(url).includes('/api/ai/providers')) {
          return {
            ok: false,
            status: 503,
            json: async () => ({ error: 'Registry unavailable' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            aiEnabled: true,
            aiConfigured: false,
            configs: [],
          }),
        };
      });

      const target = mountComponent(AiSettingsPageClient, {});
      await flushUi();

      const alertBox = target.querySelector('[role="alert"]') as HTMLElement;
      expect(alertBox).not.toBeNull();
      const retryBtn = findButtonByText(alertBox, 'Retry');
      retryBtn.focus();
      expect(document.activeElement).toBe(retryBtn);

      // Manual retry 1: fails with HTTP 500 while keeping [role="alert"] mounted and Retry focused
      const retry500Providers = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      fetchMock.mockImplementation((url: string) => {
        if (String(url).includes('/api/ai/providers')) {
          return retry500Providers.promise;
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            aiEnabled: true,
            aiConfigured: false,
            configs: [],
          }),
        });
      });

      pressKey(retryBtn, 'Enter');
      await flushUi();

      expect(target.querySelector('[role="alert"]')).toBe(alertBox);
      expect(document.activeElement).toBe(retryBtn);
      expect(retryBtn.hasAttribute('disabled')).toBe(false);
      expect(retryBtn.getAttribute('aria-disabled')).toBe('true');
      expect(retryBtn.getAttribute('aria-busy')).toBe('true');
      expect(retryBtn.textContent?.trim()).toBe('Retry');
      expect(target.textContent).not.toContain(
        'Fetching global model registry...',
      );
      expect(target.querySelector('[role="status"]')?.textContent).toContain(
        'Retrying model registry…',
      );

      // Duplicate activation blocked
      expect(pressKey(retryBtn, 'Enter').defaultPrevented).toBe(true);

      retry500Providers.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Still down' }),
      });
      await flushUi();

      expect(document.activeElement).toBe(retryBtn);
      expect(retryBtn.getAttribute('aria-busy')).toBe('false');
      expect(retryBtn.getAttribute('aria-disabled')).toBe('false');

      // Manual retry 2: succeeds with HTTP 200 -> [role="alert"] unmounts, [role="status"] announces, and #ai-model-search receives focus
      fetchMock.mockImplementation(async (url: string) => {
        if (String(url).includes('/api/ai/providers')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ providers: sampleProviders }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            aiEnabled: true,
            aiConfigured: false,
            configs: [],
          }),
        };
      });

      retryBtn.click();
      await flushUi();

      expect(target.querySelector('[role="alert"]')).toBeNull();
      expect(target.querySelector('[role="status"]')?.textContent).toContain(
        'Model registry loaded.',
      );
      const searchInput = target.querySelector(
        '#ai-model-search',
      ) as HTMLInputElement;
      expect(searchInput).not.toBeNull();
      expect(document.activeElement).toBe(searchInput);
    });

    it('preserves focus across AI toggle, Retry failed or skipped analyses, Save Configuration, unsaved clear, and Confirm clear (including Escape dismissal)', async () => {
      let configPayload: Record<string, unknown> = {
        aiEnabled: true,
        aiConfigured: true,
        analysisCounts: { pending: 0, ready: 5, failed: 2, skipped: 1 },
        aiJobCounts: { queued: 0, processing: 0, failed: 0 },
        recentFailures: [],
        configs: [
          {
            id: 'cfg-1',
            provider_id: 'openai',
            model_id: 'gpt-4o-mini',
            enabled: 1,
            has_api_key: true,
            model_available: true,
          },
        ],
      };

      fetchMock.mockImplementation(async (url: string) => {
        if (String(url).includes('/api/ai/providers')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ providers: sampleProviders }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => configPayload,
        };
      });

      const target = mountComponent(AiSettingsPageClient, {});
      await flushUi();

      // 1. Enable background AI processing checkbox
      const aiToggle = target.querySelector(
        'input[type="checkbox"]',
      ) as HTMLInputElement;
      aiToggle.focus();
      const toggleDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(toggleDeferred.promise);

      aiToggle.checked = false;
      aiToggle.dispatchEvent(new Event('change', { bubbles: true }));
      await flushUi();

      expect(document.activeElement).toBe(aiToggle);
      expect(aiToggle.hasAttribute('disabled')).toBe(false);
      expect(aiToggle.getAttribute('aria-disabled')).toBe('true');
      expect(pressKey(aiToggle, ' ').defaultPrevented).toBe(true);

      // HTTP 500 reverts toggle while keeping focus
      toggleDeferred.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Toggle failed' }),
      });
      await flushUi();
      expect(document.activeElement).toBe(aiToggle);
      expect(aiToggle.getAttribute('aria-disabled')).toBe('false');

      // HTTP 200 keeps focus on checkbox
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true }),
      });
      aiToggle.checked = false;
      aiToggle.dispatchEvent(new Event('change', { bubbles: true }));
      await flushUi();
      expect(document.activeElement).toBe(aiToggle);

      // Restore aiEnabled = true for retry test
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true }),
      });
      aiToggle.checked = true;
      aiToggle.dispatchEvent(new Event('change', { bubbles: true }));
      await flushUi();

      // 2. Retry failed or skipped analyses: in-flight, HTTP 500, and HTTP 200 when counts become 0
      const retryAnalysesBtn = findButtonByText(
        target,
        'Retry failed or skipped analyses',
      );
      retryAnalysesBtn.focus();

      const retryAnalyses500 = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(retryAnalyses500.promise);

      pressKey(retryAnalysesBtn, 'Enter');
      await flushUi();

      expect(document.activeElement).toBe(retryAnalysesBtn);
      expect(retryAnalysesBtn.hasAttribute('disabled')).toBe(false);
      expect(retryAnalysesBtn.getAttribute('aria-disabled')).toBe('true');
      expect(retryAnalysesBtn.getAttribute('aria-busy')).toBe('true');
      expect(pressKey(retryAnalysesBtn, 'Enter').defaultPrevented).toBe(true);

      retryAnalyses500.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Queue failed' }),
      });
      await flushUi();
      expect(document.activeElement).toBe(retryAnalysesBtn);
      expect(retryAnalysesBtn.getAttribute('aria-disabled')).toBe('false');

      // HTTP 200 where counts become 0 -> button stays focused with aria-disabled="true"
      configPayload = {
        ...configPayload,
        analysisCounts: { pending: 3, ready: 5, failed: 0, skipped: 0 },
      };
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ queued: 3 }),
      });
      retryAnalysesBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(retryAnalysesBtn);
      expect(retryAnalysesBtn.hasAttribute('disabled')).toBe(false);
      expect(retryAnalysesBtn.getAttribute('aria-disabled')).toBe('true');

      // 3. Save Configuration: in-flight, HTTP 500, and HTTP 200
      const saveBtn = findButtonByText(target, 'Save Configuration');
      saveBtn.focus();

      const saveDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(saveDeferred.promise);

      pressKey(saveBtn, 'Enter');
      await flushUi();

      expect(document.activeElement).toBe(saveBtn);
      expect(saveBtn.hasAttribute('disabled')).toBe(false);
      expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
      expect(saveBtn.getAttribute('aria-busy')).toBe('true');
      expect(pressKey(saveBtn, ' ').defaultPrevented).toBe(true);

      saveDeferred.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Save failed' }),
      });
      await flushUi();
      expect(document.activeElement).toBe(saveBtn);
      expect(saveBtn.getAttribute('aria-disabled')).toBe('false');

      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true }),
      });
      saveBtn.click();
      await flushUi();
      expect(document.activeElement).toBe(saveBtn);

      // 4. Inline confirmation: Confirm clearing saved AI configuration (Escape when idle + in-flight retention + #ai-model-search after clear)
      const clearIconBtn = target.querySelector(
        'button[aria-label="Clear saved model configuration"]',
      ) as HTMLButtonElement;
      clearIconBtn.focus();
      pressKey(clearIconBtn, 'Enter');
      await flushUi();

      const confirmClearRegion = target.querySelector(
        '[aria-label="Confirm clearing saved AI configuration"]',
      ) as HTMLElement;
      expect(confirmClearRegion).not.toBeNull();
      const confirmClearBtn = findButtonByText(
        confirmClearRegion,
        'Confirm clear',
      );
      expect(document.activeElement).toBe(confirmClearBtn);

      // Escape when idle closes confirmation and restores focus to Clear saved model configuration button
      const escClear = pressKey(confirmClearBtn, 'Escape');
      await flushUi();
      expect(escClear.defaultPrevented).toBe(true);
      expect(
        target.querySelector(
          '[aria-label="Confirm clearing saved AI configuration"]',
        ),
      ).toBeNull();
      expect(document.activeElement).toBe(clearIconBtn);

      // Re-open and confirm clear -> stays mounted and focused in flight, then focuses #ai-model-search
      clearIconBtn.click();
      await flushUi();
      const activeClearRegion = target.querySelector(
        '[aria-label="Confirm clearing saved AI configuration"]',
      ) as HTMLElement;
      const activeConfirmClearBtn = findButtonByText(
        activeClearRegion,
        'Confirm clear',
      );
      const cancelClearBtn = findButtonByText(activeClearRegion, 'Cancel');

      const clearDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(clearDeferred.promise);
      configPayload = {
        aiEnabled: true,
        aiConfigured: false,
        analysisCounts: { pending: 0, ready: 5, failed: 0, skipped: 0 },
        aiJobCounts: { queued: 0, processing: 0, failed: 0 },
        recentFailures: [],
        configs: [],
      };

      pressKey(activeConfirmClearBtn, 'Enter');
      await flushUi();

      expect(
        target.querySelector(
          '[aria-label="Confirm clearing saved AI configuration"]',
        ),
      ).not.toBeNull();
      expect(document.activeElement).toBe(activeConfirmClearBtn);
      expect(activeConfirmClearBtn.hasAttribute('disabled')).toBe(false);
      expect(activeConfirmClearBtn.getAttribute('aria-disabled')).toBe('true');
      expect(activeConfirmClearBtn.getAttribute('aria-busy')).toBe('true');
      expect(cancelClearBtn.getAttribute('aria-disabled')).toBe('true');

      // Escape and Cancel are blocked while saving is true
      pressKey(activeConfirmClearBtn, 'Escape');
      cancelClearBtn.click();
      await flushUi();
      expect(
        target.querySelector(
          '[aria-label="Confirm clearing saved AI configuration"]',
        ),
      ).not.toBeNull();

      clearDeferred.resolve({
        ok: true,
        status: 200,
        json: async () => ({ success: true }),
      });
      await flushUi();

      const searchInput = target.querySelector(
        '#ai-model-search',
      ) as HTMLInputElement;
      expect(
        target.querySelector(
          '[aria-label="Confirm clearing saved AI configuration"]',
        ),
      ).toBeNull();
      expect(document.activeElement).toBe(searchInput);

      // 5. Unsaved model clear (no saved config) -> immediately clears and focuses #ai-model-search
      setInputValue(searchInput, 'gpt');
      await flushUi();
      const firstOption = target.querySelector(
        '#ai-model-option-0',
      ) as HTMLButtonElement;
      firstOption.click();
      await flushUi();

      const unsavedClearBtn = target.querySelector(
        'button[aria-label="Clear saved model configuration"]',
      ) as HTMLButtonElement;
      unsavedClearBtn.focus();
      unsavedClearBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(searchInput);

      // 6. Unavailable saved model banner Clear saved configuration trigger: Escape dismissal + Confirm clear -> #ai-model-search
      configPayload = {
        aiEnabled: true,
        aiConfigured: true,
        analysisCounts: { pending: 0, ready: 0, failed: 0, skipped: 0 },
        aiJobCounts: { queued: 0, processing: 0, failed: 0 },
        recentFailures: [],
        configs: [
          {
            id: 'cfg-unavail',
            provider_id: 'retired-provider',
            model_id: 'retired-gpt-model',
            enabled: 1,
            has_api_key: true,
            model_available: false,
          },
        ],
      };
      // Trigger reload via manual retry path is idle; remount in clean container to verify unavailable banner trigger
      const unavailHost = document.createElement('div');
      target.appendChild(unavailHost);
      mountComponent(AiSettingsPageClient, {}, unavailHost);
      await flushUi();

      const clearSavedBannerBtn = findButtonByText(
        unavailHost,
        'Clear saved configuration',
      );
      clearSavedBannerBtn.focus();
      pressKey(clearSavedBannerBtn, 'Enter');
      await flushUi();

      const bannerConfirmRegion = unavailHost.querySelector(
        '[aria-label="Confirm clearing saved AI configuration"]',
      ) as HTMLElement;
      const bannerConfirmBtn = findButtonByText(
        bannerConfirmRegion,
        'Confirm clear',
      );
      expect(document.activeElement).toBe(bannerConfirmBtn);

      pressKey(bannerConfirmBtn, 'Escape');
      await flushUi();
      expect(document.activeElement).toBe(clearSavedBannerBtn);
    });
  });

  describe('/settings/memory inline confirmations, restore actions, and Show more list expansion', () => {
    it('supports Escape dismissal, in-flight aria-disabled focus retention, and fallback restoration across delete, reset, restore, restore all, and Show more buttons', async () => {
      const makePhrases = (count: number) =>
        Array.from({ length: count }, (_, idx) => ({
          id: `phrase-${idx + 1}`,
          polarity: 'positive' as const,
          type: 'phrase',
          label: `systems phrase ${idx + 1}`,
          strength: 0.7,
          evidence_count: 3,
        }));

      const makeArchived = (count: number) =>
        Array.from({ length: count }, (_, idx) => ({
          id: `arch-${idx + 1}`,
          polarity: 'negative' as 'positive' | 'negative',
          type: 'topic',
          label: `archived topic ${idx + 1}`,
          strength: 0.5,
          evidence_count: 2,
          archive_reason: 'user_deleted' as const,
        }));

      const state = createReactiveProps({
        data: {
          preferences: [
            {
              id: 'topic-1',
              polarity: 'positive' as const,
              type: 'topic',
              label: 'distributed systems',
              strength: 0.9,
              evidence_count: 5,
            },
            {
              id: 'topic-2',
              polarity: 'positive' as const,
              type: 'topic',
              label: 'compilers',
              strength: 0.8,
              evidence_count: 4,
            },
            ...makePhrases(38),
          ],
          archivedPreferences: makeArchived(38),
        },
      });

      const target = mountComponent(MemoryPageClient, state);
      await flushUi();

      // 1. Delete preference inline confirmation: initial focus, Escape dismissal when idle, in-flight guard, HTTP 500, and HTTP 200 next-item focus
      const deleteTopic1Btn = target.querySelector(
        '#delete-pref-topic-1',
      ) as HTMLButtonElement;
      deleteTopic1Btn.focus();
      pressKey(deleteTopic1Btn, 'Enter');
      await flushUi();

      const confirmDelete1Btn = target.querySelector(
        '#confirm-delete-pref-topic-1',
      ) as HTMLButtonElement;
      expect(confirmDelete1Btn).not.toBeNull();
      expect(document.activeElement).toBe(confirmDelete1Btn);

      // Escape when idle closes confirmation and restores focus to #delete-pref-topic-1
      const escDelete = pressKey(confirmDelete1Btn, 'Escape');
      await flushUi();
      expect(escDelete.defaultPrevented).toBe(true);
      expect(target.querySelector('#confirm-delete-pref-topic-1')).toBeNull();
      const restoredDeleteTopic1Btn = target.querySelector(
        '#delete-pref-topic-1',
      ) as HTMLButtonElement;
      expect(restoredDeleteTopic1Btn).not.toBeNull();
      expect(document.activeElement).toBe(restoredDeleteTopic1Btn);

      // Re-open and test in-flight + HTTP 500 + HTTP 200
      restoredDeleteTopic1Btn.click();
      await flushUi();
      const activeConfirmDel = target.querySelector(
        '#confirm-delete-pref-topic-1',
      ) as HTMLButtonElement;
      const deleteDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(deleteDeferred.promise);

      pressKey(activeConfirmDel, 'Enter');
      await flushUi();

      expect(document.activeElement).toBe(activeConfirmDel);
      expect(activeConfirmDel.hasAttribute('disabled')).toBe(false);
      expect(activeConfirmDel.getAttribute('aria-disabled')).toBe('true');
      expect(activeConfirmDel.getAttribute('aria-busy')).toBe('true');

      // Escape and duplicate Enter are blocked while pending
      pressKey(activeConfirmDel, 'Escape');
      expect(pressKey(activeConfirmDel, 'Enter').defaultPrevented).toBe(true);
      await flushUi();
      expect(
        target.querySelector('#confirm-delete-pref-topic-1'),
      ).not.toBeNull();

      // HTTP 500 -> retains focus on activeConfirmDel (confirmation stays open or button stays focused)
      deleteDeferred.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Delete failed' }),
      });
      await flushUi();
      expect(document.activeElement).toBe(activeConfirmDel);
      expect(activeConfirmDel.getAttribute('aria-disabled')).toBe('false');

      // HTTP 200 -> deletes topic-1 and focuses #delete-pref-topic-2
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true }),
      });
      mocks.invalidateAll.mockImplementationOnce(async () => {
        const removed = state.data.preferences.find((p) => p.id === 'topic-1');
        state.data.preferences = state.data.preferences.filter(
          (p) => p.id !== 'topic-1',
        );
        if (removed) {
          state.data.archivedPreferences = [
            {
              ...removed,
              archive_reason: 'user_deleted' as const,
            },
            ...state.data.archivedPreferences,
          ];
        }
      });
      activeConfirmDel.click();
      await flushUi();

      const deleteTopic2Btn = target.querySelector(
        '#delete-pref-topic-2',
      ) as HTMLButtonElement;
      expect(document.activeElement).toBe(deleteTopic2Btn);

      // 2. Show more title phrases: focuses delete-pref-{firstNewId} on both intermediate batch and final batch when button unmounts
      const expandPhrasesToggle = findButtonByText(
        target,
        'Show 38 title phrases',
      );
      expandPhrasesToggle.click();
      await flushUi();

      const showMorePhrasesBtn = findButtonByText(
        target,
        'Show more title phrases (26 remaining)',
      );
      showMorePhrasesBtn.focus();
      pressKey(showMorePhrasesBtn, 'Enter');
      await flushUi();

      // Intermediate batch (12 -> 36): button stays mounted and focus moves to #delete-pref-phrase-13
      expect(showMorePhrasesBtn.isConnected).toBe(true);
      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'delete-pref-phrase-13',
      );

      // Final batch (36 -> 38): button unmounts and focus moves to #delete-pref-phrase-37
      showMorePhrasesBtn.focus();
      pressKey(showMorePhrasesBtn, 'Enter');
      await flushUi();

      expect(showMorePhrasesBtn.isConnected).toBe(false);
      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'delete-pref-phrase-37',
      );

      // 3. Show more archived preferences (now 39 items after archiving topic-1): focuses restore-pref-{firstNewId} on both intermediate and final batches
      const showMoreArchivedBtn = findButtonByText(
        target,
        'Show more archived preferences (27 remaining)',
      );
      showMoreArchivedBtn.focus();
      pressKey(showMoreArchivedBtn, 'Enter');
      await flushUi();

      expect(showMoreArchivedBtn.isConnected).toBe(true);
      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'restore-pref-arch-12',
      );

      showMoreArchivedBtn.focus();
      pressKey(showMoreArchivedBtn, 'Enter');
      await flushUi();

      expect(showMoreArchivedBtn.isConnected).toBe(false);
      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'restore-pref-arch-36',
      );

      // 4. Restore single archived preference: in-flight focus retention + HTTP 500 + HTTP 200 next item focus
      const restoreArch1Btn = target.querySelector(
        '#restore-pref-arch-1',
      ) as HTMLButtonElement;
      restoreArch1Btn.focus();

      const restoreDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(restoreDeferred.promise);

      pressKey(restoreArch1Btn, 'Enter');
      await flushUi();

      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'restore-pref-arch-1',
      );
      expect(restoreArch1Btn.hasAttribute('disabled')).toBe(false);
      expect(restoreArch1Btn.getAttribute('aria-disabled')).toBe('true');
      expect(restoreArch1Btn.getAttribute('aria-busy')).toBe('true');
      expect(pressKey(restoreArch1Btn, 'Enter').defaultPrevented).toBe(true);

      // HTTP 500 keeps focus on #restore-pref-arch-1
      restoreDeferred.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Restore failed' }),
      });
      await flushUi();
      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'restore-pref-arch-1',
      );

      // HTTP 200 removes arch-1 and focuses #restore-pref-arch-2
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ restored: true }),
      });
      mocks.invalidateAll.mockImplementationOnce(async () => {
        state.data.archivedPreferences = state.data.archivedPreferences.filter(
          (p) => p.id !== 'arch-1',
        );
      });
      restoreArch1Btn.click();
      await flushUi();

      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'restore-pref-arch-2',
      );

      // 5. Restore all archived preferences: in-flight focus retention + HTTP 200 fallback to #memory-preferences-heading
      const restoreAllBtn = target.querySelector(
        '#restore-all-archived-prefs',
      ) as HTMLButtonElement;
      restoreAllBtn.focus();

      const restoreAllDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(restoreAllDeferred.promise);

      pressKey(restoreAllBtn, 'Enter');
      await flushUi();

      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'restore-all-archived-prefs',
      );
      expect(restoreAllBtn.hasAttribute('disabled')).toBe(false);
      expect(restoreAllBtn.getAttribute('aria-disabled')).toBe('true');
      expect(restoreAllBtn.getAttribute('aria-busy')).toBe('true');

      // HTTP 500 keeps focus on #restore-all-archived-prefs
      restoreAllDeferred.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Restore all failed' }),
      });
      await flushUi();
      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'restore-all-archived-prefs',
      );

      // HTTP 200 restores all and focuses #memory-preferences-heading
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ restoredCount: 38 }),
      });
      mocks.invalidateAll.mockImplementationOnce(async () => {
        state.data.archivedPreferences = [];
      });
      restoreAllBtn.click();
      await flushUi();

      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'memory-preferences-heading',
      );

      // 6. Reset all training inline confirmation: initial focus, Escape dismissal when idle, in-flight guard, and HTTP 200 fallback to #memory-preferences-heading
      const resetTrigger = target.querySelector(
        '#reset-training-trigger',
      ) as HTMLButtonElement;
      resetTrigger.focus();
      pressKey(resetTrigger, 'Enter');
      await flushUi();

      const confirmResetBtn = target.querySelector(
        '#confirm-reset-training',
      ) as HTMLButtonElement;
      expect(confirmResetBtn).not.toBeNull();
      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'confirm-reset-training',
      );

      // Escape when idle closes confirmation and restores focus to #reset-training-trigger
      const escReset = pressKey(confirmResetBtn, 'Escape');
      await flushUi();
      expect(escReset.defaultPrevented).toBe(true);
      expect(target.querySelector('#confirm-reset-training')).toBeNull();
      const restoredResetTrigger = target.querySelector(
        '#reset-training-trigger',
      ) as HTMLButtonElement;
      expect(restoredResetTrigger).not.toBeNull();
      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'reset-training-trigger',
      );

      // Re-open and confirm reset
      restoredResetTrigger.click();
      await flushUi();
      const activeConfirmReset = target.querySelector(
        '#confirm-reset-training',
      ) as HTMLButtonElement;

      const resetDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(resetDeferred.promise);

      pressKey(activeConfirmReset, 'Enter');
      await flushUi();

      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'confirm-reset-training',
      );
      expect(activeConfirmReset.hasAttribute('disabled')).toBe(false);
      expect(activeConfirmReset.getAttribute('aria-disabled')).toBe('true');
      expect(activeConfirmReset.getAttribute('aria-busy')).toBe('true');

      // Escape is blocked while pending
      pressKey(activeConfirmReset, 'Escape');
      await flushUi();
      expect(target.querySelector('#confirm-reset-training')).not.toBeNull();

      // HTTP 500 keeps focus on #confirm-reset-training
      resetDeferred.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Reset failed' }),
      });
      await flushUi();
      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'confirm-reset-training',
      );

      // HTTP 200 resets all and focuses #memory-preferences-heading
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true }),
      });
      mocks.invalidateAll.mockImplementationOnce(async () => {
        state.data.preferences = [];
      });
      activeConfirmReset.click();
      await flushUi();

      expect(target.querySelector('#confirm-reset-training')).toBeNull();
      expect((document.activeElement as HTMLElement | null)?.id).toBe(
        'memory-preferences-heading',
      );
    });
  });

  describe('ArticleList in-place triage aria-disabled focus retention', () => {
    function makeArticle(id: string, overrides: Record<string, unknown> = {}) {
      return {
        id,
        url: `https://example.com/${id}`,
        title: `Story ${id}`,
        feed_title: 'Systems Daily',
        read: true,
        saved: false,
        hidden: false,
        thumbs_up: false,
        thumbs_down: false,
        boosted: false,
        ...overrides,
      };
    }

    it('keeps Keep & boost focusable with aria-disabled/aria-busy in flight, blocks duplicate activations, and retains focus after finally', async () => {
      const target = mountComponent(ArticleListClient, {
        articles: [makeArticle('b1', { title: 'Boostable Story' })],
        feedbackMode: 'boost',
        keepHiddenCards: true,
        showInfiniteScroll: false,
      });
      await flushUi();

      const boostBtn = target.querySelector(
        'button[aria-label="Keep & boost Boostable Story"]',
      ) as HTMLButtonElement | null;
      expect(boostBtn).not.toBeNull();
      boostBtn!.focus();
      expect(document.activeElement).toBe(boostBtn);

      const deferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      fetchMock.mockReturnValueOnce(deferred.promise);

      boostBtn!.click();
      await flushUi();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(boostBtn!.hasAttribute('disabled')).toBe(false);
      expect(boostBtn!.getAttribute('aria-disabled')).toBe('true');
      expect(boostBtn!.getAttribute('aria-busy')).toBe('true');
      expect(document.activeElement).toBe(boostBtn);

      // Duplicate pointer, Enter, and Space activations are blocked while pending
      boostBtn!.click();
      const enterEvent = pressKey(boostBtn!, 'Enter');
      const spaceEvent = pressKey(boostBtn!, ' ');
      await flushUi();
      expect(enterEvent.defaultPrevented).toBe(true);
      expect(spaceEvent.defaultPrevented).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      deferred.resolve(
        new Response(
          JSON.stringify({
            after: {
              read: true,
              saved: false,
              hidden: false,
              thumbsUp: true,
              thumbsDown: false,
              boosted: true,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      await flushUi();

      expect(boostBtn!.getAttribute('aria-disabled')).toBe('false');
      expect(boostBtn!.getAttribute('aria-busy')).toBe('false');
      expect(document.activeElement).toBe(boostBtn);
    });

    it('moves focus across Hide <-> Restore in-place swaps on History cards, blocks duplicates, and restores on rollback', async () => {
      const target = mountComponent(ArticleListClient, {
        articles: [
          makeArticle('h1', { title: 'History Story', hidden: false }),
        ],
        historyOnly: true,
        keepHiddenCards: true,
        matchesArticleFilter: () => true,
        showInfiniteScroll: false,
      });
      await flushUi();

      const hideBtn = target.querySelector(
        'button[aria-label="Hide History Story"]',
      ) as HTMLButtonElement | null;
      expect(hideBtn).not.toBeNull();
      hideBtn!.focus();
      expect(document.activeElement).toBe(hideBtn);

      const hideDeferred = createDeferred<Response>();
      fetchMock.mockReturnValueOnce(hideDeferred.promise);

      hideBtn!.click();
      await flushUi();

      // Hide swapped in place to Restore; focus moved to Restore (never document.body)
      const restoreBtn = target.querySelector(
        'button[aria-label="Restore History Story"]',
      ) as HTMLButtonElement | null;
      expect(restoreBtn).not.toBeNull();
      expect(document.activeElement).toBe(restoreBtn);
      expect(restoreBtn!.hasAttribute('disabled')).toBe(false);
      expect(restoreBtn!.getAttribute('aria-disabled')).toBe('true');
      expect(restoreBtn!.getAttribute('aria-busy')).toBe('true');

      // Duplicate click/Enter/Space blocked while pending
      restoreBtn!.click();
      expect(pressKey(restoreBtn!, 'Enter').defaultPrevented).toBe(true);
      expect(pressKey(restoreBtn!, ' ').defaultPrevented).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      hideDeferred.resolve(
        new Response(
          JSON.stringify({
            after: {
              read: true,
              saved: false,
              hidden: true,
              thumbsUp: false,
              thumbsDown: false,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      await flushUi();

      expect(document.activeElement).toBe(restoreBtn);
      expect(restoreBtn!.getAttribute('aria-disabled')).toBe('false');
      expect(restoreBtn!.getAttribute('aria-busy')).toBe('false');

      // Now activate Restore and fail with HTTP 500 -> rolls back to Restore with focus preserved
      const restoreDeferred = createDeferred<Response>();
      fetchMock.mockReturnValueOnce(restoreDeferred.promise);

      restoreBtn!.click();
      await flushUi();

      const swappedHideBtn = target.querySelector(
        'button[aria-label="Hide History Story"]',
      ) as HTMLButtonElement | null;
      expect(swappedHideBtn).not.toBeNull();
      expect(document.activeElement).toBe(swappedHideBtn);
      expect(swappedHideBtn!.getAttribute('aria-disabled')).toBe('true');

      restoreDeferred.resolve(
        new Response(JSON.stringify({ error: 'Server error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      await flushUi();

      const rolledBackRestoreBtn = target.querySelector(
        'button[aria-label="Restore History Story"]',
      ) as HTMLButtonElement | null;
      expect(rolledBackRestoreBtn).not.toBeNull();
      expect(document.activeElement).toBe(rolledBackRestoreBtn);
      expect(rolledBackRestoreBtn!.getAttribute('aria-disabled')).toBe('false');
    });

    it('keeps Dislike and hide focusable with aria-disabled in flight and retains focus on card when card stays mounted', async () => {
      const target = mountComponent(ArticleListClient, {
        articles: [
          makeArticle('d1', { title: 'Dislikeable Story', hidden: false }),
        ],
        historyOnly: true,
        keepHiddenCards: true,
        matchesArticleFilter: () => true,
        showInfiniteScroll: false,
      });
      await flushUi();

      const dislikeBtn = target.querySelector(
        'button[aria-label="Dislike and hide Dislikeable Story"]',
      ) as HTMLButtonElement | null;
      expect(dislikeBtn).not.toBeNull();
      dislikeBtn!.focus();
      expect(document.activeElement).toBe(dislikeBtn);

      const dislikeDeferred = createDeferred<Response>();
      fetchMock.mockReturnValueOnce(dislikeDeferred.promise);

      dislikeBtn!.click();
      await flushUi();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(document.activeElement).not.toBe(document.body);
      expect(
        target.querySelector('#article-d1')?.contains(document.activeElement),
      ).toBe(true);
      if (dislikeBtn!.isConnected) {
        expect(dislikeBtn!.hasAttribute('disabled')).toBe(false);
        expect(dislikeBtn!.getAttribute('aria-disabled')).toBe('true');
        expect(dislikeBtn!.getAttribute('aria-busy')).toBe('true');
        dislikeBtn!.click();
        expect(pressKey(dislikeBtn!, 'Enter').defaultPrevented).toBe(true);
        expect(pressKey(dislikeBtn!, ' ').defaultPrevented).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }

      dislikeDeferred.resolve(
        new Response(
          JSON.stringify({
            after: {
              read: true,
              saved: false,
              hidden: true,
              thumbsUp: false,
              thumbsDown: true,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await flushUi();
      await flushUi();

      expect(document.activeElement).not.toBe(document.body);
      expect(
        target.querySelector('#article-d1')?.contains(document.activeElement),
      ).toBe(true);
    });
  });

  describe('Targeted focus-safe states and origin fixes across /feeds, /feeds/[id], /onboarding, and /settings', () => {
    it('restores focus to #feeds-export-opml-trigger when activating export links in #feeds-export-opml-menu', async () => {
      const state = createReactiveProps({
        data: {
          userId: 'admin',
          feeds: [
            {
              id: 'feed-1',
              title: 'Alpha Feed',
              url: 'https://alpha.example/rss',
              category: 'Tech',
              enabled: true,
              error_count: 0,
              unread_count: 3,
              visible_count: 5,
            },
            {
              id: 'feed-2',
              title: 'Beta Feed',
              url: 'https://beta.example/rss',
              category: '',
              enabled: true,
              error_count: 0,
              unread_count: 1,
              visible_count: 2,
            },
          ],
          categories: ['Tech'],
          proxyAvailable: false,
        },
      });

      const target = mountComponent(
        FeedsPageClient,
        state,
        document.getElementById('app') as HTMLElement,
        new Map([['openAddFeed', () => undefined]]),
      );
      await flushUi();

      const trigger = target.querySelector(
        '#feeds-export-opml-trigger',
      ) as HTMLButtonElement;
      expect(trigger).not.toBeNull();

      // Open menu and activate "Active only"
      trigger.focus();
      trigger.click();
      await flushUi();

      const menu = target.querySelector(
        '#feeds-export-opml-menu',
      ) as HTMLElement;
      expect(menu).not.toBeNull();
      const activeLink = Array.from(menu.querySelectorAll('a')).find((a) =>
        a.textContent?.includes('Active only'),
      ) as HTMLAnchorElement;
      expect(activeLink).not.toBeNull();
      activeLink.focus();
      expect(document.activeElement).toBe(activeLink);

      activeLink.click();
      await flushUi();

      expect(target.querySelector('#feeds-export-opml-menu')).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // Re-open menu and activate a category folder link ("Tech")
      trigger.click();
      await flushUi();
      const catLink = Array.from(
        target.querySelectorAll('#feeds-export-opml-menu a'),
      ).find((a) => a.textContent?.includes('Tech')) as HTMLAnchorElement;
      expect(catLink).not.toBeNull();
      catLink.focus();
      catLink.click();
      await flushUi();

      expect(target.querySelector('#feeds-export-opml-menu')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });

    it('keeps focus visible on /feeds bulk, inline category, group rename/ungroup, and remote OPML controls during async requests', async () => {
      const state = createReactiveProps({
        data: {
          userId: 'admin',
          feeds: [
            {
              id: 'feed-1',
              title: 'Alpha Feed',
              url: 'https://alpha.example/rss',
              category: 'Tech',
              enabled: true,
              error_count: 0,
              unread_count: 3,
              visible_count: 5,
            },
          ],
          categories: ['Tech'],
          proxyAvailable: false,
        },
      });

      const target = mountComponent(
        FeedsPageClient,
        state,
        document.getElementById('app') as HTMLElement,
        new Map([['openAddFeed', () => undefined]]),
      );
      await flushUi();

      // 1. Bulk actions bar: Retry stays focused during batchPending; Export OPML stays focusable without tabindex=-1; bulk category input uses readonly + aria-disabled
      const selectCheckbox = target.querySelector(
        'input[type="checkbox"][aria-label="Select Alpha Feed"]',
      ) as HTMLInputElement;
      selectCheckbox.checked = true;
      selectCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
      await flushUi();

      const bulkRegion = target.querySelector(
        '[role="region"][aria-label="Bulk feed actions"]',
      ) as HTMLElement;
      expect(bulkRegion).not.toBeNull();

      const retryBtn = findButtonByText(bulkRegion, 'Retry');
      const exportBulkLink = Array.from(bulkRegion.querySelectorAll('a')).find(
        (a) => a.textContent?.trim().startsWith('Export OPML'),
      ) as HTMLAnchorElement;
      const bulkCategoryInput = bulkRegion.querySelector(
        'input[aria-label="Category for selected feeds"]',
      ) as HTMLInputElement;

      const batchDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(batchDeferred.promise);

      retryBtn.focus();
      retryBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(retryBtn);
      expect(retryBtn.hasAttribute('disabled')).toBe(false);
      expect(retryBtn.getAttribute('aria-disabled')).toBe('true');
      expect(retryBtn.getAttribute('aria-busy')).toBe('true');

      expect(exportBulkLink.getAttribute('aria-disabled')).toBe('true');
      expect(exportBulkLink.getAttribute('tabindex')).toBeNull();
      const blockedExportClick = new Event('click', {
        bubbles: true,
        cancelable: true,
      });
      exportBulkLink.dispatchEvent(blockedExportClick);
      expect(blockedExportClick.defaultPrevented).toBe(true);
      const blockedExportEnter = pressKey(exportBulkLink, 'Enter');
      expect(blockedExportEnter.defaultPrevented).toBe(true);

      expect(bulkCategoryInput.hasAttribute('disabled')).toBe(false);
      expect(bulkCategoryInput.readOnly).toBe(true);
      expect(bulkCategoryInput.getAttribute('aria-disabled')).toBe('true');
      const blockedBulkInputEnter = pressKey(bulkCategoryInput, 'Enter');
      expect(blockedBulkInputEnter.defaultPrevented).toBe(true);

      batchDeferred.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Retry failed' }),
      });
      await flushUi();
      expect(document.activeElement).toBe(retryBtn);

      // Clear selection to avoid cluttering subsequent checks
      findButtonByText(bulkRegion, 'Clear').click();
      await flushUi();

      // 2. Inline category edit keeps input focused with readonly + aria-disabled during save
      const editCatBtn = target.querySelector(
        '#feed-edit-category-feed-1',
      ) as HTMLButtonElement;
      editCatBtn.click();
      await flushUi();

      const catInput = target.querySelector(
        '#feed-category-input-feed-1',
      ) as HTMLInputElement;
      catInput.value = 'Systems';
      catInput.dispatchEvent(new Event('input', { bubbles: true }));
      catInput.focus();

      const catDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(catDeferred.promise);

      catInput
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flushUi();

      expect(document.activeElement).toBe(catInput);
      expect(catInput.hasAttribute('disabled')).toBe(false);
      expect(catInput.readOnly).toBe(true);
      expect(catInput.getAttribute('aria-disabled')).toBe('true');
      expect(pressKey(catInput, 'Enter').defaultPrevented).toBe(true);

      catDeferred.resolve({
        ok: false,
        status: 400,
        json: async () => ({ error: 'Invalid category' }),
      });
      await flushUi();
      expect(document.activeElement).toBe(catInput);
      findButtonByText(catInput.closest('form')!, 'Cancel').click();
      await flushUi();

      // 3. Group rename keeps input focused with readonly + aria-disabled during save
      const renameGroupBtn = target.querySelector(
        '#feed-group-rename-btn-Tech',
      ) as HTMLButtonElement;
      renameGroupBtn.click();
      await flushUi();

      const renameInput = target.querySelector(
        '#feed-group-rename-input-Tech',
      ) as HTMLInputElement;
      renameInput.value = 'Engineering';
      renameInput.dispatchEvent(new Event('input', { bubbles: true }));
      renameInput.focus();

      const renameDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<unknown>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(renameDeferred.promise);

      renameInput
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flushUi();

      expect(document.activeElement).toBe(renameInput);
      expect(renameInput.hasAttribute('disabled')).toBe(false);
      expect(renameInput.readOnly).toBe(true);
      expect(renameInput.getAttribute('aria-disabled')).toBe('true');
      expect(pressKey(renameInput, 'Enter').defaultPrevented).toBe(true);

      renameDeferred.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Rename failed' }),
      });
      await flushUi();
      expect(document.activeElement).toBe(renameInput);

      // 4. Remote OPML URL input stays focused with readonly + aria-disabled during import
      const remoteInput = target.querySelector(
        '#feeds-remote-opml-url',
      ) as HTMLInputElement;
      remoteInput.value = 'https://example.com/feeds.opml';
      remoteInput.dispatchEvent(new Event('input', { bubbles: true }));
      remoteInput.focus();

      const opmlDeferred = createDeferred<void>();
      mocks.importOpmlUrlWithToasts.mockImplementationOnce(
        async (
          _url: string,
          options?: { setBusy?: (busy: boolean) => void },
        ) => {
          options?.setBusy?.(true);
          await opmlDeferred.promise;
          options?.setBusy?.(false);
        },
      );

      remoteInput
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flushUi();

      expect(document.activeElement).toBe(remoteInput);
      expect(remoteInput.hasAttribute('disabled')).toBe(false);
      expect(remoteInput.readOnly).toBe(true);
      expect(remoteInput.getAttribute('aria-disabled')).toBe('true');
      expect(pressKey(remoteInput, 'Enter').defaultPrevented).toBe(true);

      opmlDeferred.resolve();
      await flushUi();
      expect(document.activeElement).toBe(remoteInput);
      expect(remoteInput.readOnly).toBe(false);
    });

    it('keeps Retry now focused during /feeds/[id] suspension sync and moves focus to Refresh feed when recovery unmounts the banner', async () => {
      mocks.page.url = new URL('http://localhost/feeds/f-susp');
      const state = createReactiveProps({
        data: {
          articles: [],
          feed: {
            id: 'f-susp',
            title: 'Suspended Feed',
            url: 'https://example.com/rss',
            enabled: true,
            error_count: 5,
            poll_suspended_reason: 'error_limit',
            poll_suspended_at: Date.now() - 60_000,
            last_error: 'HTTP 503',
          },
          feedId: 'f-susp',
          page: 1,
          totalPages: 1,
          proxyAvailable: false,
        },
      });

      const target = mountComponent(FeedDetailPageClient, state);
      await flushUi();

      const retryNowBtn = findButtonByText(target, 'Retry now');
      const refreshBtn = findButtonByText(target, 'Refresh feed');
      expect(retryNowBtn).not.toBeNull();
      expect(refreshBtn).not.toBeNull();

      retryNowBtn.focus();
      expect(document.activeElement).toBe(retryNowBtn);

      const syncDeferred = createDeferred<'completed'>();
      mocks.syncFeed.mockReturnValueOnce(syncDeferred.promise);
      mocks.refreshAll.mockImplementationOnce(async () => {
        state.data.feed = {
          ...state.data.feed,
          error_count: 0,
          poll_suspended_reason: null as unknown as string,
          poll_suspended_at: null as unknown as number,
          last_error: null as unknown as string,
        };
      });

      retryNowBtn.click();
      await flushUi();

      // Focus stays on Retry now while syncing
      expect(document.activeElement).toBe(retryNowBtn);
      expect(retryNowBtn.hasAttribute('disabled')).toBe(false);
      expect(retryNowBtn.getAttribute('aria-disabled')).toBe('true');
      expect(retryNowBtn.getAttribute('aria-busy')).toBe('true');

      syncDeferred.resolve('completed');
      await flushUi();

      // Recovery unmounts the suspension banner and moves focus to Refresh feed
      expect(retryNowBtn.isConnected).toBe(false);
      expect(document.activeElement).toBe(refreshBtn);
    });

    it('keeps remote OPML URL input focus-safe on /onboarding during import', async () => {
      const onboardingTarget = mountComponent(OnboardingPageClient, {});
      await flushUi();

      const importFromUrlBtn = findButtonByText(
        onboardingTarget,
        'Import from URL',
      );
      expect(importFromUrlBtn).not.toBeNull();
      importFromUrlBtn.click();
      await flushUi();

      const onboardingInput = onboardingTarget.querySelector(
        '#onboarding-remote-opml-url',
      ) as HTMLInputElement;
      expect(onboardingInput).not.toBeNull();
      expect(document.activeElement).toBe(onboardingInput);
      onboardingInput.value = 'https://example.com/onboarding.opml';
      onboardingInput.dispatchEvent(new Event('input', { bubbles: true }));
      onboardingInput.focus();

      const onboardingDeferred = createDeferred<void>();
      mocks.importOpmlUrl.mockImplementationOnce(
        async (
          _url: string,
          options?: { setBusy?: (busy: boolean) => void },
        ) => {
          options?.setBusy?.(true);
          await onboardingDeferred.promise;
          options?.setBusy?.(false);
        },
      );

      onboardingInput
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flushUi();

      expect(document.activeElement).toBe(onboardingInput);
      expect(onboardingInput.hasAttribute('disabled')).toBe(false);
      expect(onboardingInput.readOnly).toBe(true);
      expect(onboardingInput.getAttribute('aria-disabled')).toBe('true');
      expect(pressKey(onboardingInput, 'Enter').defaultPrevented).toBe(true);

      onboardingDeferred.resolve();
      await flushUi();
      expect(document.activeElement).toBe(onboardingInput);
    });

    it('keeps remote OPML URL input and Import URL submit button focus-safe on /settings (including clean URL clearing)', async () => {
      const settingsTarget = mountComponent(SettingsPageClient, {
        data: {
          userId: 'admin',
          rankingProvider: 'jev',
          rankingProviderConfigured: { jev: true, subq: false },
          globalSettings: {
            articleOpenMode: 'app',
            hideOnOpen: false,
            defaultArticleSort: 'newest',
            defaultFeedFilter: 'all',
          },
        },
      });
      await flushUi();

      const settingsImportOpmlBtn = findButtonByText(
        settingsTarget,
        'Import OPML',
      );
      const settingsInput = settingsTarget.querySelector(
        '#settings-remote-opml-url',
      ) as HTMLInputElement;
      const settingsForm = settingsInput.closest('form') as HTMLFormElement;
      const settingsSubmit = findButtonByText(settingsForm, 'Import URL');

      // Initially empty URL -> submit button uses aria-disabled (not native disabled)
      expect(settingsSubmit.hasAttribute('disabled')).toBe(false);
      expect(settingsSubmit.getAttribute('aria-disabled')).toBe('true');

      settingsInput.value = 'https://example.com/settings.opml';
      settingsInput.dispatchEvent(new Event('input', { bubbles: true }));
      await flushUi();
      expect(settingsSubmit.getAttribute('aria-disabled')).toBe('false');

      let capturedFallbackFocus: unknown;
      const settingsDeferred = createDeferred<void>();
      mocks.importOpmlUrlWithToasts.mockImplementationOnce(
        async (
          _url: string,
          options?: {
            setBusy?: (busy: boolean) => void;
            onResult?: (result: {
              imported: number;
              added: number;
              updated: number;
              unchanged: number;
              errors: string[];
            }) => void;
            fallbackFocus?: unknown;
          },
        ) => {
          capturedFallbackFocus = options?.fallbackFocus;
          options?.setBusy?.(true);
          await settingsDeferred.promise;
          options?.onResult?.({
            imported: 1,
            added: 1,
            updated: 0,
            unchanged: 0,
            errors: [],
          });
          options?.setBusy?.(false);
        },
      );

      settingsSubmit.focus();
      settingsSubmit.click();
      await flushUi();

      expect(document.activeElement).toBe(settingsSubmit);
      expect(settingsSubmit.hasAttribute('disabled')).toBe(false);
      expect(settingsSubmit.getAttribute('aria-disabled')).toBe('true');
      expect(settingsSubmit.getAttribute('aria-busy')).toBe('true');
      expect(settingsInput.hasAttribute('disabled')).toBe(false);
      expect(settingsInput.readOnly).toBe(true);
      expect(settingsInput.getAttribute('aria-disabled')).toBe('true');

      // Verify fallbackFocus resolves to the settings import button
      expect(Array.isArray(capturedFallbackFocus)).toBe(true);
      const fallbackResolvers = capturedFallbackFocus as Array<
        () => HTMLElement | null
      >;
      expect(fallbackResolvers[0]?.()).toBe(settingsImportOpmlBtn);

      // Clean success clears remoteOpmlUrl without dropping focus to BODY
      settingsDeferred.resolve();
      await flushUi();
      expect(settingsInput.value).toBe('');
      expect(settingsSubmit.hasAttribute('disabled')).toBe(false);
      expect(settingsSubmit.getAttribute('aria-disabled')).toBe('true');
      expect(document.activeElement).toBe(settingsSubmit);
      expect(document.activeElement).not.toBe(document.body);
    });
  });

  describe('SpinnerButton and createFocusGuard across Resume, Save as default, Reader summarize, and Log out', () => {
    it('keeps FeedSubscriptionForm Resume focused during PATCH, hands off to Open feed on success, and retains focus on error', async () => {
      const pausedCandidate = {
        url: 'https://paused.example.com/feed.xml',
        title: 'Paused Tech Feed',
        siteUrl: 'https://paused.example.com',
        description: 'A paused feed',
        type: 'rss' as const,
        format: 'rss' as const,
        totalItems: 12,
        postsLast30Days: 4,
        latestPostAt: Date.now() - 86_400_000,
        isDormant: false,
        alreadySubscribed: true,
        feedId: 'feed-paused-1',
        enabled: false,
        pollSuspendedReason: null,
      };

      const target = mountComponent(FeedSubscriptionFormClient, {
        idPrefix: 'resume-focus-test',
        initialPreviewUrl: 'https://paused.example.com',
        initialPreviewCandidates: [pausedCandidate],
      });
      await flushUi();

      const resumeBtn = findButtonByText(target, 'Resume');
      const openFeedLink = target.querySelector(
        'a[href="/feeds/feed-paused-1"]',
      ) as HTMLAnchorElement;
      expect(openFeedLink).not.toBeNull();
      expect(resumeBtn.hasAttribute('disabled')).toBe(false);
      expect(resumeBtn.getAttribute('aria-disabled')).toBe('false');

      resumeBtn.focus();
      expect(document.activeElement).toBe(resumeBtn);

      // Failure path: keeps focus on Resume while busy and after error
      const failDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<Record<string, unknown>>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(failDeferred.promise);

      resumeBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(resumeBtn);
      expect(document.activeElement).not.toBe(document.body);
      expect(resumeBtn.hasAttribute('disabled')).toBe(false);
      expect(resumeBtn.getAttribute('aria-disabled')).toBe('true');
      expect(resumeBtn.getAttribute('aria-busy')).toBe('true');
      expect(resumeBtn.textContent?.trim()).toBe('Resuming…');

      // Duplicate clicks blocked while busy
      resumeBtn.click();
      expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

      failDeferred.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Failed to resume' }),
      });
      await flushUi();

      expect(resumeBtn.isConnected).toBe(true);
      expect(document.activeElement).toBe(resumeBtn);
      expect(resumeBtn.getAttribute('aria-busy')).toBe('false');
      expect(resumeBtn.getAttribute('aria-disabled')).toBe('false');

      // Success path: unmounts Resume when canResume turns false and hands off focus to Open feed
      const successDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<Record<string, unknown>>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(successDeferred.promise);

      resumeBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(resumeBtn);
      expect(resumeBtn.getAttribute('aria-disabled')).toBe('true');
      expect(resumeBtn.getAttribute('aria-busy')).toBe('true');

      successDeferred.resolve({
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      });
      await flushUi();

      expect(resumeBtn.isConnected).toBe(false);
      expect(document.activeElement).toBe(openFeedLink);
      expect(document.activeElement).not.toBe(document.body);
    });

    it('keeps ArticleSortPills Save as default focused during POST, moves focus to active sort pill on success, and retains focus on error', async () => {
      const target = mountComponent(ArticleSortPillsClient, {
        sort: 'newest',
        defaultSort: 'ranked',
        enableSaveDefault: true,
      });
      await flushUi();

      const saveBtn = target.querySelector(
        '[data-save-stream-default]',
      ) as HTMLButtonElement;
      const activeSortPill = target.querySelector(
        'button[aria-pressed="true"]',
      ) as HTMLButtonElement;
      expect(saveBtn).not.toBeNull();
      expect(activeSortPill).not.toBeNull();
      expect(saveBtn.hasAttribute('disabled')).toBe(false);
      expect(saveBtn.getAttribute('aria-disabled')).toBe('false');

      saveBtn.focus();
      expect(document.activeElement).toBe(saveBtn);

      // Failure path: focus stays on Save as default
      const failDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<Record<string, unknown>>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(failDeferred.promise);

      saveBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(saveBtn);
      expect(document.activeElement).not.toBe(document.body);
      expect(saveBtn.hasAttribute('disabled')).toBe(false);
      expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
      expect(saveBtn.getAttribute('aria-busy')).toBe('true');
      expect(saveBtn.textContent?.trim()).toBe('Saving…');

      // Duplicate clicks blocked while busy
      saveBtn.click();
      expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

      failDeferred.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Save failed' }),
      });
      await flushUi();

      expect(saveBtn.isConnected).toBe(true);
      expect(document.activeElement).toBe(saveBtn);
      expect(saveBtn.getAttribute('aria-busy')).toBe('false');
      expect(saveBtn.getAttribute('aria-disabled')).toBe('false');

      // Success path: unmounts Save as default and moves focus to active sort pill
      const successDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<Record<string, unknown>>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(successDeferred.promise);

      saveBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(saveBtn);
      expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
      expect(saveBtn.getAttribute('aria-busy')).toBe('true');

      successDeferred.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          defaultArticleSort: 'newest',
          defaultFeedFilter: 'all',
        }),
      });
      await flushUi();

      expect(saveBtn.isConnected).toBe(false);
      expect(document.activeElement).toBe(activeSortPill);
      expect(document.activeElement).not.toBe(document.body);
    });

    it('preserves focus during per-feed onSaveDefault save and hands off focus to active sort pill on success', async () => {
      const saveDeferred = createDeferred<{
        ok: boolean;
        defaultSort?: 'oldest';
      }>();
      const onSaveDefault = vi.fn().mockReturnValueOnce(saveDeferred.promise);

      const target = mountComponent(ArticleSortPillsClient, {
        sort: 'oldest',
        defaultSort: 'ranked',
        enableSaveDefault: true,
        onSaveDefault,
      });
      await flushUi();

      const saveBtn = target.querySelector(
        '[data-save-stream-default]',
      ) as HTMLButtonElement;
      const activeSortPill = target.querySelector(
        'button[aria-pressed="true"]',
      ) as HTMLButtonElement;
      expect(saveBtn).not.toBeNull();
      expect(activeSortPill).not.toBeNull();

      saveBtn.focus();
      expect(document.activeElement).toBe(saveBtn);

      saveBtn.click();
      await flushUi();

      expect(onSaveDefault).toHaveBeenCalledWith('oldest');
      expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(saveBtn);
      expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
      expect(saveBtn.getAttribute('aria-busy')).toBe('true');

      saveDeferred.resolve({ ok: true, defaultSort: 'oldest' });
      await flushUi();

      expect(saveBtn.isConnected).toBe(false);
      expect(document.activeElement).toBe(activeSortPill);
      expect(document.activeElement).not.toBe(document.body);
    });

    it('moves interim focus to summarizeArticleButtonEl when activating Retry or Regenerate in the article reader', async () => {
      mocks.page.url = new URL('http://localhost/articles/art-focus-1');
      const target = mountComponent(ArticleReaderPageClient, {
        data: {
          article: {
            id: 'art-focus-1',
            feed_id: 'feed-1',
            feed_title: 'Test Feed',
            title: 'Focus Guard Reader Article',
            url: 'https://example.com/article-1',
            author: 'Author',
            published_at: Date.now() - 3600_000,
            summary: '<p>Short feed summary paragraph.</p>',
            content: null,
            ai_summary: 'Initial summary based on short excerpt.',
            read: false,
            saved: false,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
            rejected: false,
            crawl_status: 'idle',
            full_text_fetched_at: null,
            archive_url: null,
            archive_content: null,
            archive_title: null,
          },
          canSummarize: true,
          hasFullText: false,
          mode: 'app',
          proxyAvailable: false,
          globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
          userId: 'admin',
          sessionId: 'test-session',
        },
      });
      await flushUi();

      const summarizeBtn = target.querySelector(
        '[data-summarize-article]',
      ) as HTMLButtonElement;
      expect(summarizeBtn).not.toBeNull();

      // 1. Trigger a summarize error so [data-retry-summarize] mounts
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ error: 'Temporary AI outage', retryable: true }),
      });

      summarizeBtn.focus();
      summarizeBtn.click();
      await flushUi();

      const retryBtn = target.querySelector(
        '[data-retry-summarize]',
      ) as HTMLButtonElement;
      expect(retryBtn).not.toBeNull();

      retryBtn.focus();
      expect(document.activeElement).toBe(retryBtn);

      const retryDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<Record<string, unknown>>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(retryDeferred.promise);

      retryBtn.click();
      await flushUi();

      // Retry unmounted immediately, and interim focus moved to summarizeArticleButtonEl (never body)
      expect(retryBtn.isConnected).toBe(false);
      expect(document.activeElement).toBe(summarizeBtn);
      expect(document.activeElement).not.toBe(document.body);
      expect(summarizeBtn.getAttribute('aria-disabled')).toBe('true');
      expect(summarizeBtn.getAttribute('aria-busy')).toBe('true');

      retryDeferred.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          ai_summary: 'Fresh summary after retry.',
        }),
      });
      await flushUi();

      expect(document.activeElement).toBe(summarizeBtn);
      expect(summarizeBtn.getAttribute('aria-busy')).toBe('false');

      // 2. Upgrade body via Fetch full text so [data-regenerate-summary] mounts
      const fetchFullTextBtn = findButtonByText(target, 'Fetch full text');
      mocks.fetchWithCsrf.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          content: '<p>Full upgraded body content from publisher.</p>',
          ai_summary: null,
        }),
      });

      fetchFullTextBtn.click();
      await flushUi();

      const regenerateBtn = target.querySelector(
        '[data-regenerate-summary]',
      ) as HTMLButtonElement;
      expect(regenerateBtn).not.toBeNull();

      regenerateBtn.focus();
      expect(document.activeElement).toBe(regenerateBtn);

      const regenDeferred = createDeferred<{
        ok: boolean;
        status: number;
        json: () => Promise<Record<string, unknown>>;
      }>();
      mocks.fetchWithCsrf.mockReturnValueOnce(regenDeferred.promise);

      regenerateBtn.click();
      await flushUi();

      // Regenerate unmounted immediately, and interim focus moved to summarizeArticleButtonEl (never body)
      expect(regenerateBtn.isConnected).toBe(false);
      expect(document.activeElement).toBe(summarizeBtn);
      expect(document.activeElement).not.toBe(document.body);
      expect(summarizeBtn.getAttribute('aria-disabled')).toBe('true');
      expect(summarizeBtn.getAttribute('aria-busy')).toBe('true');

      regenDeferred.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          ai_summary: 'Regenerated full-body summary.',
        }),
      });
      await flushUi();

      expect(document.activeElement).toBe(summarizeBtn);
      expect(summarizeBtn.getAttribute('aria-busy')).toBe('false');
    });

    it('keeps sidebar Log out focused with aria-disabled and aria-busy during performLogout and retains focus on abort or error', async () => {
      const childrenSnippet = svelteClient.createRawSnippet(() => ({
        render: () => '<div><p>Main content</p></div>',
      }));

      const target = mountComponent(LayoutClient, {
        data: {
          sessionId: 'test-session',
          userId: 'admin',
          feeds: [],
          pinnedSearches: [],
          totalFeeds: 1,
          pausedFeeds: 0,
        },
        children: childrenSnippet,
      });
      await flushUi();

      const sidebar = target.querySelector('#app-sidebar') as HTMLElement;
      const moreToggle = findButtonByText(sidebar, 'More');
      moreToggle.click();
      await flushUi();

      const logoutBtn = findButtonByText(sidebar, 'Log out');
      expect(logoutBtn.hasAttribute('disabled')).toBe(false);
      expect(logoutBtn.getAttribute('aria-disabled')).toBe('false');

      logoutBtn.focus();
      expect(document.activeElement).toBe(logoutBtn);

      // Abort path
      const abortDeferred = createDeferred<boolean>();
      mocks.performLogout.mockImplementationOnce(
        async (opts?: { onAborted?: () => void }) => {
          const result = await abortDeferred.promise;
          opts?.onAborted?.();
          return result;
        },
      );

      logoutBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(logoutBtn);
      expect(document.activeElement).not.toBe(document.body);
      expect(logoutBtn.hasAttribute('disabled')).toBe(false);
      expect(logoutBtn.getAttribute('aria-disabled')).toBe('true');
      expect(logoutBtn.getAttribute('aria-busy')).toBe('true');
      expect(logoutBtn.textContent?.trim()).toBe('Logging out...');

      // Duplicate click and keyboard activation blocked while busy
      logoutBtn.click();
      expect(pressKey(logoutBtn, 'Enter').defaultPrevented).toBe(true);
      expect(pressKey(logoutBtn, ' ').defaultPrevented).toBe(true);
      expect(mocks.performLogout).toHaveBeenCalledTimes(1);

      abortDeferred.resolve(false);
      await flushUi();

      expect(document.activeElement).toBe(logoutBtn);
      expect(document.activeElement).not.toBe(document.body);
      expect(logoutBtn.getAttribute('aria-busy')).toBe('false');
      expect(logoutBtn.getAttribute('aria-disabled')).toBe('false');
      expect(logoutBtn.textContent?.trim()).toBe('Log out');

      // Error path: rejecting performLogout still retains focus on Log out
      const errorDeferred = createDeferred<boolean>();
      mocks.performLogout.mockReturnValueOnce(errorDeferred.promise);

      logoutBtn.click();
      await flushUi();

      expect(document.activeElement).toBe(logoutBtn);
      expect(logoutBtn.getAttribute('aria-busy')).toBe('true');

      errorDeferred.reject(new Error('Network error'));
      await flushUi();

      expect(document.activeElement).toBe(logoutBtn);
      expect(document.activeElement).not.toBe(document.body);
      expect(logoutBtn.getAttribute('aria-busy')).toBe('false');
      expect(logoutBtn.getAttribute('aria-disabled')).toBe('false');
    });
  });
});
