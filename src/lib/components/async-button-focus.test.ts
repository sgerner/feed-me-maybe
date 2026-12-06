import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseHTML } from 'linkedom';
import { compile, preprocess } from 'svelte/compiler';
import { render } from 'svelte/server';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import FeedSubscriptionForm from './FeedSubscriptionForm.svelte';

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
  goto: ReturnType<typeof vi.fn>;
  invalidate: ReturnType<typeof vi.fn>;
  refreshAll: ReturnType<typeof vi.fn>;
  afterNavigate: ReturnType<typeof vi.fn>;
  syncFeed: ReturnType<typeof vi.fn>;
  syncFeeds: ReturnType<typeof vi.fn>;
  openOpmlImportPicker: ReturnType<typeof vi.fn>;
  reconcileOpmlOfflineCache: ReturnType<typeof vi.fn>;
  fetchWithCsrf: ReturnType<typeof vi.fn>;
  addToast: ReturnType<typeof vi.fn>;
  getCachedArticles: ReturnType<typeof vi.fn>;
  onRestorePaginationFocus: ReturnType<typeof vi.fn>;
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
let tempDir = '';
let svelteClient: typeof import('svelte');
let createReactiveProps: <T extends Record<string, unknown>>(value: T) => T;
let SpinnerButtonClient: Parameters<typeof import('svelte').mount>[0];
let PaginationControlClient: Parameters<typeof import('svelte').mount>[0];
let ToggleButtonClient: Parameters<typeof import('svelte').mount>[0];
let ModalHeaderClient: Parameters<typeof import('svelte').mount>[0];
let FeedSubscriptionFormClient: Parameters<typeof import('svelte').mount>[0];
let OnboardingPageClient: Parameters<typeof import('svelte').mount>[0];
let ArticleListClient: Parameters<typeof import('svelte').mount>[0];
let FeedDetailPageClient: Parameters<typeof import('svelte').mount>[0];
let LayoutClient: Parameters<typeof import('svelte').mount>[0];
let resetActiveElement: () => void = () => {};
let intersectionObservers: Array<{
  callback: MockIntersectionCallback;
  targets: Set<Element>;
}> = [];

function createDomEnvironment() {
  const dom = parseHTML(
    '<!doctype html><html><head></head><body><main id="main-content" tabindex="-1"><div id="app"></div></main></body></html>',
  );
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
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    dom = createDomEnvironment();
    stubDomGlobals(dom);

    const svelteClientUrl = pathToFileURL(
      path.join(repoRoot, 'node_modules/svelte/src/index-client.js'),
    ).href;
    const svelteInternalClientUrl = pathToFileURL(
      path.join(repoRoot, 'node_modules/svelte/src/internal/client/index.js'),
    ).href;
    const svelteInitOpsUrl = pathToFileURL(
      path.join(
        repoRoot,
        'node_modules/svelte/src/internal/init-operations.js',
      ),
    ).href;
    const svelteDiscloseUrl = pathToFileURL(
      path.join(
        repoRoot,
        'node_modules/svelte/src/internal/disclose-version.js',
      ),
    ).href;
    const svelteReactivityUrl = pathToFileURL(
      path.join(repoRoot, 'node_modules/svelte/src/reactivity/index-client.js'),
    ).href;

    svelteClient = (await import(svelteClientUrl)) as typeof import('svelte');
    const svelteInternalClient = (await import(svelteInternalClientUrl)) as {
      proxy: <T extends Record<string, unknown>>(value: T) => T;
    };
    createReactiveProps = svelteInternalClient.proxy;

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-btn-focus-test-'));
    const realFocusUrl = pathToFileURL(
      path.join(repoRoot, 'src/lib/utils/focus.ts'),
    ).href;
    const focusBridgePath = path.join(tempDir, 'focus-bridge.mjs');
    fs.writeFileSync(
      focusBridgePath,
      [
        `import * as actualFocus from ${JSON.stringify(realFocusUrl)};`,
        `export * from ${JSON.stringify(realFocusUrl)};`,
        'export function restorePaginationFocus(params) {',
        '  globalThis.__asyncButtonFocusMocks?.onRestorePaginationFocus?.(params);',
        '  return actualFocus.restorePaginationFocus(params);',
        '}',
      ].join('\n'),
      'utf8',
    );
    const focusBridgeUrl = pathToFileURL(focusBridgePath).href;
    const stubsPath = path.join(tempDir, 'stubs.mjs');
    fs.writeFileSync(
      stubsPath,
      [
        'export const fade = () => ({ duration: 0 });',
        'export const fly = () => ({ duration: 0 });',
        'export const goto = (...args) => globalThis.__asyncButtonFocusMocks.goto(...args);',
        'export const invalidate = (...args) => globalThis.__asyncButtonFocusMocks.invalidate(...args);',
        'export const refreshAll = (...args) => globalThis.__asyncButtonFocusMocks.refreshAll(...args);',
        'export const afterNavigate = (...args) => globalThis.__asyncButtonFocusMocks.afterNavigate(...args);',
        'export const page = new Proxy({}, { get: (_t, prop) => globalThis.__asyncButtonFocusMocks.page[prop] });',
        'export const navigating = new Proxy({}, { get: (_t, prop) => globalThis.__asyncButtonFocusMocks.navigating[prop] });',
        'export const syncFeed = (...args) => globalThis.__asyncButtonFocusMocks.syncFeed(...args);',
        'export const syncFeeds = (...args) => globalThis.__asyncButtonFocusMocks.syncFeeds(...args);',
        'export const retryFailedCrawls = async () => ({ queuedCount: 0 });',
        'export const cancelFeedSync = () => undefined;',
        'export const buildFeedFirstPageHref = (feedId) => `/feeds/${encodeURIComponent(feedId)}`;',
        'export const formatClearFeedResultToast = () => ({ message: "Feed items cleared", type: "success" });',
        'export const formatSavedBookmarkDeleteWarning = () => "";',
        'export const getFeedSyncAnnouncement = () => "Feed sync finished.";',
        'export const isErroredFeed = () => false;',
        'export const resolveFeedDisplayStatus = () => "healthy";',
        'export const openOpmlImportPicker = (...args) => globalThis.__asyncButtonFocusMocks.openOpmlImportPicker(...args);',
        'export const reconcileOpmlOfflineCache = (...args) => globalThis.__asyncButtonFocusMocks.reconcileOpmlOfflineCache(...args);',
        'export const importOpmlWithToasts = () => undefined;',
        'export const fetchWithCsrf = (...args) => globalThis.__asyncButtonFocusMocks.fetchWithCsrf(...args);',
        'export const isUnauthorizedError = () => false;',
        'export const redirectToLoginOnUnauthorized = async () => undefined;',
        'export const isSignedInShellActive = (sessionId, pathname = "/") => Boolean(sessionId && pathname !== "/login" && !pathname.startsWith("/login/"));',
        'export const buildSignInHref = () => "/login";',
        'export const performLogout = async () => undefined;',
        'export const addToast = (...args) => globalThis.__asyncButtonFocusMocks.addToast(...args);',
        'export const getToasts = () => [];',
        'export const pauseToast = () => undefined;',
        'export const removeToast = () => undefined;',
        'export const resumeToast = () => undefined;',
        'export const cacheArticles = async () => undefined;',
        'export const cacheLayoutFeedSummary = async () => undefined;',
        'export const cancelScheduledOfflineArticleBodyRefresh = () => undefined;',
        'export const scheduleOfflineArticleBodyRefresh = () => undefined;',
        'export const enqueueOfflineMutation = async () => undefined;',
        'export const getCachedArticles = (...args) => globalThis.__asyncButtonFocusMocks.getCachedArticles(...args);',
        'export const getCachedLayoutFeedSummary = async () => null;',
        'export const hasSyntheticOfflineFallback = () => false;',
        'export const shouldIgnoreStaleOfflineFallback = () => false;',
        'export const isOfflineQueueDrained = (result) => (result?.remaining ?? 0) === 0;',
        'export const getCachedHistoryArticles = async () => [];',
        'export const matchesOfflineVisibility = () => true;',
        'export const reconcileArticlesWithOfflineState = async (_scope, articles) => articles;',
        'export const reconcileCachedFeed = async () => undefined;',
        'export const reconcileCachedFeeds = async () => undefined;',
        'export const reconcileCachedFeedUpdates = async () => undefined;',
        'export const syncOfflineFeedAction = async () => undefined;',
        'export const syncOfflineFeedUpdates = async () => undefined;',
        'export const activateOfflineUser = async () => undefined;',
        'export const applyMutationToArticle = (article) => article;',
        'export const clearOfflinePrivateData = async () => undefined;',
        'export const getOfflineSyncStatus = async () => ({ state: "online", pendingCount: 0, needsSignIn: false });',
        'export const installOfflineSync = () => () => undefined;',
        'export const retryBlockedOfflineMutations = async () => ({ remaining: 0, synced: 0, blocked: 0, conflicts: 0 });',
        'export const dismissBlockedOfflineMutations = async () => ({ dismissed: 0, remaining: 0 });',
        'export const registerAuthenticatedServiceWorker = () => () => undefined;',
        'export const OFFLINE_OUTBOX_CHANGE_EVENT = "feed-me-maybe:offline-outbox-change";',
        'export const OFFLINE_PRIVATE_DATA_CLEARED_EVENT = "feed-me-maybe:private-data-cleared";',
        'export const OFFLINE_ARTICLES_CHANGED_EVENT = "feed-me-maybe:offline-articles-changed";',
      ].join('\n'),
      'utf8',
    );
    const stubsUrl = pathToFileURL(stubsPath).href;

    const stubbedSpecifiers = new Set([
      'svelte/transition',
      '$app/navigation',
      '$app/state',
      '#lib/feeds.ts',
      '#lib/client/csrf.ts',
      '#lib/client/auth.ts',
      '#lib/client/pwa.ts',
      '#lib/stores/toast.svelte.ts',
      '#lib/offline/index.ts',
    ]);

    const compiledSvelteCache = new Map<string, string>();
    let fileCounter = 0;

    async function compileSvelteFile(absPath: string): Promise<string> {
      const existing = compiledSvelteCache.get(absPath);
      if (existing) return existing;

      const outPath = path.join(
        tempDir,
        `${++fileCounter}-${path.basename(absPath, '.svelte')}.mjs`,
      );
      const outUrl = pathToFileURL(outPath).href;
      compiledSvelteCache.set(absPath, outUrl);

      const rawSource = fs.readFileSync(absPath, 'utf8');
      const preprocessed = await preprocess(rawSource, vitePreprocess(), {
        filename: absPath,
      });
      const compiled = compile(preprocessed.code, {
        filename: absPath,
        generate: 'client',
      });

      let code = compiled.js.code
        .replace(/import\s+['"][^'"]+\.css['"];?/g, '')
        .replace(
          /from\s+['"]svelte\/internal\/init-operations['"]/g,
          `from ${JSON.stringify(svelteInitOpsUrl)}`,
        )
        .replace(
          /import\s+['"]svelte\/internal\/init-operations['"]/g,
          `import ${JSON.stringify(svelteInitOpsUrl)}`,
        )
        .replace(
          /import\s+['"]svelte\/internal\/disclose-version['"]/g,
          `import ${JSON.stringify(svelteDiscloseUrl)}`,
        )
        .replace(
          /from\s+['"]svelte\/internal\/client['"]/g,
          `from ${JSON.stringify(svelteInternalClientUrl)}`,
        )
        .replace(
          /from\s+['"]svelte['"]/g,
          `from ${JSON.stringify(svelteClientUrl)}`,
        )
        .replace(
          /from\s+['"]svelte\/reactivity['"]/g,
          `from ${JSON.stringify(svelteReactivityUrl)}`,
        );

      const importPattern = /from\s+['"]([^'"]+)['"]/g;
      const specifiers = new Set<string>();
      let match: RegExpExecArray | null;
      while ((match = importPattern.exec(code)) !== null) {
        specifiers.add(match[1]);
      }

      for (const spec of specifiers) {
        if (spec.startsWith('file://')) continue;
        if (stubbedSpecifiers.has(spec)) {
          code = code.replaceAll(
            `from '${spec}'`,
            `from ${JSON.stringify(stubsUrl)}`,
          );
          code = code.replaceAll(
            `from "${spec}"`,
            `from ${JSON.stringify(stubsUrl)}`,
          );
          continue;
        }

        if (spec === '#lib/utils/focus.ts') {
          code = code.replaceAll(
            `from '${spec}'`,
            `from ${JSON.stringify(focusBridgeUrl)}`,
          );
          code = code.replaceAll(
            `from "${spec}"`,
            `from ${JSON.stringify(focusBridgeUrl)}`,
          );
          continue;
        }

        let resolvedTarget: string | null = null;
        if (spec.startsWith('#lib/')) {
          resolvedTarget = path.join(
            repoRoot,
            'src/lib',
            spec.slice('#lib/'.length),
          );
        } else if (spec.startsWith('.')) {
          resolvedTarget = path.resolve(path.dirname(absPath), spec);
        }

        if (!resolvedTarget) continue;

        const targetUrl = resolvedTarget.endsWith('.svelte')
          ? await compileSvelteFile(resolvedTarget)
          : pathToFileURL(resolvedTarget).href;

        code = code.replaceAll(
          `from '${spec}'`,
          `from ${JSON.stringify(targetUrl)}`,
        );
        code = code.replaceAll(
          `from "${spec}"`,
          `from ${JSON.stringify(targetUrl)}`,
        );
      }

      fs.writeFileSync(outPath, code, 'utf8');
      return outUrl;
    }

    const loadClientComponent = async (relPath: string) => {
      const url = await compileSvelteFile(path.join(repoRoot, relPath));
      const mod = (await import(url)) as {
        default: Parameters<typeof import('svelte').mount>[0];
      };
      return mod.default;
    };

    SpinnerButtonClient = await loadClientComponent(
      'src/lib/components/SpinnerButton.svelte',
    );
    PaginationControlClient = await loadClientComponent(
      'src/lib/components/PaginationControl.svelte',
    );
    ToggleButtonClient = await loadClientComponent(
      'src/lib/components/ToggleButton.svelte',
    );
    ModalHeaderClient = await loadClientComponent(
      'src/lib/components/ModalHeader.svelte',
    );
    FeedSubscriptionFormClient = await loadClientComponent(
      'src/lib/components/FeedSubscriptionForm.svelte',
    );
    OnboardingPageClient = await loadClientComponent(
      'src/routes/onboarding/+page.svelte',
    );
    ArticleListClient = await loadClientComponent(
      'src/lib/components/ArticleList.svelte',
    );
    FeedDetailPageClient = await loadClientComponent(
      'src/routes/feeds/[id]/+page.svelte',
    );
    LayoutClient = await loadClientComponent('src/routes/+layout.svelte');
  });

  afterAll(() => {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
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
      refreshAll: vi.fn().mockResolvedValue(undefined),
      afterNavigate: vi.fn(),
      syncFeed: vi.fn().mockResolvedValue('completed'),
      syncFeeds: vi.fn().mockResolvedValue(true),
      openOpmlImportPicker: vi.fn(),
      reconcileOpmlOfflineCache: vi.fn().mockResolvedValue(undefined),
      fetchWithCsrf: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({}),
      }),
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
    Component: Parameters<typeof import('svelte').mount>[0],
    props: Record<string, unknown>,
    target: HTMLElement = document.getElementById('app') as HTMLElement,
  ) {
    const instance = svelteClient.mount(Component, { target, props });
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
      const { body: subBody } = render(FeedSubscriptionForm, {
        props: {
          submitLabel: 'Add feed',
          submittingLabel: 'Adding feed...',
        },
      });
      const { document: subDoc } = parseHTML(
        `<!doctype html><html><body>${subBody}</body></html>`,
      );
      const submitBtn = subDoc.querySelector('button[type="submit"]');
      expect(submitBtn).not.toBeNull();
      expect(submitBtn?.hasAttribute('disabled')).toBe(false);
      expect(submitBtn?.getAttribute('aria-disabled')).toBe('true');
      expect(submitBtn?.getAttribute('aria-busy')).toBe('false');
      expect(submitBtn?.className).toContain('btn');
      expect(submitBtn?.className).toContain('preset-filled-primary-500');
      expect(submitBtn?.className).toContain('min-h-11');
      expect(submitBtn?.className).toContain('w-full');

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
        expect(document.activeElement).toBe(retryBtn);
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
});
