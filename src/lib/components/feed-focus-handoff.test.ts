import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseHTML } from 'linkedom';
import { compile, preprocess } from 'svelte/compiler';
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
import type { FeedPreviewCandidate } from '#lib/feed-preview.ts';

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
  fetchWithCsrf: ReturnType<typeof vi.fn>;
  addToast: ReturnType<typeof vi.fn>;
  getCachedArticles: ReturnType<typeof vi.fn>;
  page: {
    url: URL;
    data: Record<string, unknown>;
  };
  navigating: {
    to: null | { url: URL };
  };
};

declare global {
  var __feedFocusHandoffMocks: TestMocks | undefined;
}

const repoRoot = process.cwd();
let tempDir = '';
let svelteClient: typeof import('svelte');
let FeedSubscriptionFormClient: Parameters<typeof import('svelte').mount>[0];
let LayoutClient: Parameters<typeof import('svelte').mount>[0];
let OnboardingPageClient: Parameters<typeof import('svelte').mount>[0];
let FeedDetailPageClient: Parameters<typeof import('svelte').mount>[0];
let resetActiveElement: () => void = () => {};

function makeCandidate(
  url: string,
  title: string,
  alreadySubscribed = false,
): FeedPreviewCandidate {
  const now = Date.now();
  return {
    url,
    title,
    description: `Articles from ${title}`,
    siteUrl: 'https://example.org',
    format: 'rss',
    type: 'rss',
    alreadySubscribed,
    totalItems: 5,
    latestPostAt: now - 3_600_000,
    recentPostCount30d: 5,
    postsPerWeek: 1.2,
    hasPublishDates: true,
    isDormant: false,
    sampleItems: [
      {
        title: `Headline from ${title}`,
        url: `${url}#1`,
        publishedAt: now - 3_600_000,
      },
    ],
  };
}

function createDomEnvironment() {
  const dom = parseHTML(
    '<!doctype html><html><head></head><body><div id="app"></div></body></html>',
  );
  const focusState: { active: Element | null } = { active: dom.document.body };

  resetActiveElement = () => {
    focusState.active = dom.document.body;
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
      if (focusState.active && !focusState.active.isConnected) {
        focusState.active = dom.document.body;
      }
      return focusState.active;
    },
    configurable: true,
  });

  // Simulate W3C Failure F55: setting native `disabled` on activeElement blurs to BODY.
  const origSetAttribute = dom.Element.prototype.setAttribute;
  dom.Element.prototype.setAttribute = function (
    this: Element,
    name: string,
    value: string,
  ) {
    origSetAttribute.call(this, name, value);
    if (name.toLowerCase() === 'disabled' && focusState.active === this) {
      focusState.active = dom.document.body;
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

  dom.HTMLElement.prototype.focus = function (this: HTMLElement) {
    if (this.hasAttribute('disabled') || !this.isConnected) return;
    focusState.active = this;
  };

  dom.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (focusState.active === this) {
      focusState.active = dom.document.body;
    }
  };

  dom.HTMLElement.prototype.click = function (this: HTMLElement) {
    if (this.hasAttribute('disabled')) return;
    const isCheckbox =
      this.tagName.toUpperCase() === 'INPUT' &&
      (this.getAttribute('type') ?? '').toLowerCase() === 'checkbox';
    const prevChecked = isCheckbox ? (this as HTMLInputElement).checked : false;
    if (isCheckbox) {
      (this as HTMLInputElement).checked = !prevChecked;
    }
    const clickEvent = new dom.Event('click', {
      bubbles: true,
      cancelable: true,
    });
    const notCancelled = this.dispatchEvent(clickEvent);
    if (!notCancelled && isCheckbox) {
      (this as HTMLInputElement).checked = prevChecked;
      return;
    }
    if (isCheckbox) {
      this.dispatchEvent(new dom.Event('change', { bubbles: true }));
      return;
    }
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
  class StubIntersectionObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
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
    IntersectionObserver: StubIntersectionObserver,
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

describe('Reconciled feed focus handoffs and persistent modal lifecycle', () => {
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

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-focus-handoff-'));
    const stubsPath = path.join(tempDir, 'stubs.mjs');
    fs.writeFileSync(
      stubsPath,
      [
        'export const fade = () => ({ duration: 0 });',
        'export const fly = () => ({ duration: 0 });',
        'export const goto = (...args) => globalThis.__feedFocusHandoffMocks.goto(...args);',
        'export const invalidate = (...args) => globalThis.__feedFocusHandoffMocks.invalidate(...args);',
        'export const refreshAll = (...args) => globalThis.__feedFocusHandoffMocks.refreshAll(...args);',
        'export const afterNavigate = (...args) => globalThis.__feedFocusHandoffMocks.afterNavigate(...args);',
        'export const page = new Proxy({}, { get: (_t, prop) => globalThis.__feedFocusHandoffMocks.page[prop] });',
        'export const navigating = new Proxy({}, { get: (_t, prop) => globalThis.__feedFocusHandoffMocks.navigating[prop] });',
        'export const syncFeed = (...args) => globalThis.__feedFocusHandoffMocks.syncFeed(...args);',
        'export const syncFeeds = (...args) => globalThis.__feedFocusHandoffMocks.syncFeeds(...args);',
        'export const openOpmlImportPicker = () => undefined;',
        'export const importOpmlWithToasts = () => undefined;',
        'export const reconcileOpmlOfflineCache = async () => undefined;',
        'export const DEFAULT_CSRF_FETCH_TIMEOUT_MS = 15000;',
        'export const FEED_DISCOVERY_TIMEOUT_MS = 30000;',
        'export const fetchWithCsrf = (...args) => globalThis.__feedFocusHandoffMocks.fetchWithCsrf(...args);',
        'export const isUnauthorizedError = () => false;',
        'export const redirectToLoginOnUnauthorized = async () => undefined;',
        'export const addToast = (...args) => globalThis.__feedFocusHandoffMocks.addToast(...args);',
        'export const getToasts = () => [];',
        'export const pauseToast = () => undefined;',
        'export const removeToast = () => undefined;',
        'export const resumeToast = () => undefined;',
        'export const cacheArticles = async () => undefined;',
        'export const enqueueOfflineMutation = async () => undefined;',
        'export const getCachedArticles = (...args) => globalThis.__feedFocusHandoffMocks.getCachedArticles(...args);',
        'export const matchesOfflineVisibility = () => true;',
        'export const reconcileCachedFeed = async () => undefined;',
        'export const activateOfflineUser = async () => undefined;',
        'export const applyMutationToArticle = (article) => article;',
        'export const clearOfflinePrivateData = async () => undefined;',
        'export const dismissBlockedOfflineMutations = async () => ({ dismissed: 0, remaining: 0 });',
        'export const getOfflineSyncStatus = async () => ({ state: "online", pendingCount: 0, needsSignIn: false });',
        'export const installOfflineSync = () => () => undefined;',
        'export const OFFLINE_OUTBOX_CHANGE_EVENT = "feed-me-maybe:offline-outbox-change";',
        'export const retryBlockedOfflineMutations = async () => ({ remaining: 0, synced: 0, blocked: 0, conflicts: 0 });',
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

    FeedSubscriptionFormClient = await loadClientComponent(
      'src/lib/components/FeedSubscriptionForm.svelte',
    );
    LayoutClient = await loadClientComponent('src/routes/+layout.svelte');
    OnboardingPageClient = await loadClientComponent(
      'src/routes/onboarding/+page.svelte',
    );
    FeedDetailPageClient = await loadClientComponent(
      'src/routes/feeds/[id]/+page.svelte',
    );
  });

  afterAll(() => {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    globalThis.__feedFocusHandoffMocks = undefined;
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    fetchMock = vi.fn();
    stubDomGlobals(dom, fetchMock as unknown as typeof fetch);
    dom.document.head.innerHTML = '';
    dom.document.body.innerHTML = '<div id="app"></div>';
    resetActiveElement();

    mocks = {
      goto: vi.fn().mockResolvedValue(undefined),
      invalidate: vi.fn().mockResolvedValue(undefined),
      refreshAll: vi.fn().mockResolvedValue(undefined),
      afterNavigate: vi.fn(),
      syncFeed: vi.fn().mockResolvedValue('completed'),
      syncFeeds: vi.fn().mockResolvedValue(true),
      fetchWithCsrf: vi.fn(),
      addToast: vi.fn(),
      getCachedArticles: vi.fn().mockResolvedValue([]),
      page: {
        url: new URL('http://localhost/'),
        data: {
          userId: 'admin',
          sessionId: 'test-session',
          totalFeeds: 0,
          pausedFeeds: 0,
          feeds: [],
          feedCategories: [],
          globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
        },
      },
      navigating: {
        to: null,
      },
    };
    globalThis.__feedFocusHandoffMocks = mocks;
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

  function setInputValue(input: HTMLInputElement, value: string) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    svelteClient.flushSync();
  }

  it('hands focus across preview errors, multi-stream checkboxes, all-subscribed conflicts, and respects FocusGuard when user moves focus away', async () => {
    const outsideBtn = document.createElement('button');
    outsideBtn.id = 'outside-control';
    outsideBtn.textContent = 'Outside';
    document.body.appendChild(outsideBtn);

    const target = mountComponent(FeedSubscriptionFormClient, {
      idPrefix: 'modal-feed',
      allowAddAnother: true,
    });

    const urlInput = target.querySelector(
      '#modal-feed-url',
    ) as HTMLInputElement;
    urlInput.focus();
    setInputValue(urlInput, 'http://127.0.0.1/private.xml');

    // 1. 400 preview error restores focus to #modal-feed-url with aria-invalid + alert
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({
        error: 'Only public http/https feed URLs are supported',
        field: 'url',
      }),
    });

    const submitBtn = target.querySelector(
      '#modal-feed-submit',
    ) as HTMLButtonElement;
    submitBtn.focus();
    submitBtn.click();
    await flushUi();

    expect(document.activeElement).toBe(urlInput);
    expect(urlInput.getAttribute('aria-invalid')).toBe('true');
    expect(urlInput.getAttribute('aria-describedby')).toContain(
      'modal-feed-error',
    );
    expect(target.querySelector('#modal-feed-error')?.textContent).toContain(
      'Only public http/https feed URLs are supported',
    );

    // 2. Multi-stream preview disables alreadySubscribed stream and focuses first unsubscribed checkbox
    setInputValue(urlInput, 'https://example.org');
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        requestedUrl: 'https://example.org',
        candidates: [
          makeCandidate('https://example.org/rss.xml', 'Main Feed', true),
          makeCandidate(
            'https://example.org/comments.atom',
            'Comments Feed',
            false,
          ),
        ],
      }),
    });

    urlInput.focus();
    submitBtn.click();
    await flushUi();

    const subCheckbox = target.querySelector(
      '#modal-feed-candidate-0',
    ) as HTMLInputElement;
    const unsubCheckbox = target.querySelector(
      '#modal-feed-candidate-1',
    ) as HTMLInputElement;
    expect(subCheckbox.disabled).toBe(true);
    expect(unsubCheckbox.disabled).toBe(false);
    expect(unsubCheckbox.checked).toBe(true);
    expect(document.activeElement).toBe(unsubCheckbox);

    // 3. Change URL restores focus to #modal-feed-url
    const changeUrlBtn = target.querySelector(
      '#modal-feed-change-url',
    ) as HTMLButtonElement;
    changeUrlBtn.focus();
    changeUrlBtn.click();
    await flushUi();

    const restoredUrlInput = target.querySelector(
      '#modal-feed-url',
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(restoredUrlInput);

    // 4. All-subscribed preview announces conflict and focuses Change URL
    setInputValue(restoredUrlInput, 'https://example.org/subscribed');
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        requestedUrl: 'https://example.org/subscribed',
        candidates: [
          makeCandidate('https://example.org/rss.xml', 'Main Feed', true),
        ],
      }),
    });

    restoredUrlInput.focus();
    (target.querySelector('#modal-feed-submit') as HTMLButtonElement).click();
    await flushUi();

    expect(document.activeElement).toBe(
      target.querySelector('#modal-feed-change-url'),
    );
    expect(target.querySelector('#modal-feed-error')?.textContent).toContain(
      'You already follow this feed.',
    );

    // 5. Moving focus outside form mid-request does NOT steal focus back
    (
      target.querySelector('#modal-feed-change-url') as HTMLButtonElement
    ).click();
    await flushUi();

    const nextUrlInput = target.querySelector(
      '#modal-feed-url',
    ) as HTMLInputElement;
    setInputValue(nextUrlInput, 'https://slow.example.org/rss.xml');
    const previewDeferred = createDeferred<{
      ok: boolean;
      status: number;
      json: () => Promise<unknown>;
    }>();
    mocks.fetchWithCsrf.mockReturnValueOnce(previewDeferred.promise);

    nextUrlInput.focus();
    (target.querySelector('#modal-feed-submit') as HTMLButtonElement).click();
    await flushUi();

    outsideBtn.focus();
    expect(document.activeElement).toBe(outsideBtn);

    previewDeferred.resolve({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          makeCandidate('https://slow.example.org/rss.xml', 'Slow Feed', false),
        ],
      }),
    });
    await flushUi();

    expect(document.activeElement).toBe(outsideBtn);
    outsideBtn.remove();
  });

  it('preserves persistent addAnother modal lifecycle and keeps subscriptions successful when post-create refreshAll() fails', async () => {
    let showEmptyState = true;
    const childrenSnippet = svelteClient.createRawSnippet(() => ({
      render: () =>
        '<div id="route-slot"><button type="button" id="empty-add-feed">Add feed</button></div>',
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
    await flushUi();

    const sidebarAddBtn = target.querySelector(
      '#app-sidebar button[aria-label="Add feed"]',
    ) as HTMLButtonElement;
    sidebarAddBtn.focus();
    sidebarAddBtn.click();
    await flushUi();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await flushUi();

    expect(target.querySelector('[role="dialog"]')).not.toBeNull();

    // Check "Add another feed after subscribing"
    const addAnotherCheckbox = target.querySelector(
      '#modal-feed-add-another',
    ) as HTMLInputElement;
    addAnotherCheckbox.click();
    await flushUi();
    expect(addAnotherCheckbox.checked).toBe(true);

    // Preview feed 1
    const urlInput1 = target.querySelector(
      '#modal-feed-url',
    ) as HTMLInputElement;
    urlInput1.focus();
    setInputValue(urlInput1, 'https://batch-one.example.org/rss.xml');
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          makeCandidate(
            'https://batch-one.example.org/rss.xml',
            'Batch One',
            false,
          ),
        ],
      }),
    });
    (target.querySelector('#modal-feed-submit') as HTMLButtonElement).click();
    await flushUi();

    expect(document.activeElement).toBe(
      target.querySelector('#modal-feed-submit'),
    );

    // Confirm feed 1 while refreshAll() REJECTS: subscription must stay successful,
    // modal must stay open with Done button, no false error alert, and focus returns to #modal-feed-url!
    mocks.refreshAll.mockRejectedValueOnce(
      new Error('Transient refresh error'),
    );
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        feed: { id: 'f-batch-1', title: 'Batch One' },
      }),
    });

    (target.querySelector('#modal-feed-submit') as HTMLButtonElement).click();
    await flushUi();

    expect(target.querySelector('[role="dialog"]')).not.toBeNull();
    expect(target.querySelector('#modal-feed-error')).toBeNull();
    expect(target.textContent).toContain('Added 1 feed in this session.');
    expect(
      target.querySelector('#modal-feed-cancel')?.textContent?.trim(),
    ).toBe('Done');
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Feed added successfully',
      'success',
    );
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Feed added, but failed to refresh the view.',
      'warning',
    );
    expect(
      target.querySelector('#modal-feed-post-save-status')?.textContent?.trim(),
    ).toBe('Feed added, but failed to refresh the view.');
    expect(document.activeElement).toBe(
      target.querySelector('#modal-feed-url'),
    );

    // Uncheck addAnother and confirm feed 2 while refreshAll() REJECTS again:
    // modal must STILL close cleanly, keep success toast, and restore focus to sidebarAddBtn!
    addAnotherCheckbox.click();
    await flushUi();
    expect(addAnotherCheckbox.checked).toBe(false);

    const urlInput2 = target.querySelector(
      '#modal-feed-url',
    ) as HTMLInputElement;
    urlInput2.focus();
    setInputValue(urlInput2, 'https://batch-two.example.org/rss.xml');
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          makeCandidate(
            'https://batch-two.example.org/rss.xml',
            'Batch Two',
            false,
          ),
        ],
      }),
    });
    (target.querySelector('#modal-feed-submit') as HTMLButtonElement).click();
    await flushUi();

    mocks.refreshAll.mockRejectedValueOnce(new Error('Second refresh failure'));
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        feed: { id: 'f-batch-2', title: 'Batch Two' },
      }),
    });

    (target.querySelector('#modal-feed-submit') as HTMLButtonElement).click();
    await flushUi();

    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(sidebarAddBtn);
    expect(mocks.addToast).toHaveBeenCalledTimes(4);

    // Open modal from an opener that unmounts during refreshAll() -> falls back to #main-content
    const ephemeralOpener = target.querySelector(
      '#empty-add-feed',
    ) as HTMLButtonElement;
    ephemeralOpener.focus();
    // Re-open via sidebar handler while activeElement is ephemeralOpener
    sidebarAddBtn.click();
    await flushUi();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await flushUi();

    const urlInput3 = target.querySelector(
      '#modal-feed-url',
    ) as HTMLInputElement;
    urlInput3.focus();
    setInputValue(urlInput3, 'https://stream-first.example.org/rss.xml');
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          makeCandidate(
            'https://stream-first.example.org/rss.xml',
            'Stream First',
            false,
          ),
        ],
      }),
    });
    (target.querySelector('#modal-feed-submit') as HTMLButtonElement).click();
    await flushUi();

    mocks.refreshAll.mockImplementationOnce(async () => {
      if (showEmptyState) {
        showEmptyState = false;
        ephemeralOpener.remove();
      }
    });
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        feed: { id: 'f-stream-1', title: 'Stream First' },
      }),
    });

    (target.querySelector('#modal-feed-submit') as HTMLButtonElement).click();
    await flushUi();

    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(ephemeralOpener.isConnected).toBe(false);
    expect(document.activeElement).toBe(
      document.getElementById('main-content'),
    );

    // Persistent addAnother session opened from an ephemeral opener that unmounts mid-session,
    // then dismissed via Done -> falls back cleanly to #main-content
    const secondEphemeralOpener = document.createElement('button');
    secondEphemeralOpener.id = 'empty-inbox-add-feed';
    secondEphemeralOpener.textContent = 'Add feed';
    target.querySelector('#route-slot')?.appendChild(secondEphemeralOpener);
    secondEphemeralOpener.focus();

    sidebarAddBtn.click();
    await flushUi();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await flushUi();

    const persistentCheckbox = target.querySelector(
      '#modal-feed-add-another',
    ) as HTMLInputElement;
    persistentCheckbox.click();
    await flushUi();

    const urlInput4 = target.querySelector(
      '#modal-feed-url',
    ) as HTMLInputElement;
    urlInput4.focus();
    setInputValue(urlInput4, 'https://persistent-done.example.org/rss.xml');
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          makeCandidate(
            'https://persistent-done.example.org/rss.xml',
            'Persistent Done',
            false,
          ),
        ],
      }),
    });
    (target.querySelector('#modal-feed-submit') as HTMLButtonElement).click();
    await flushUi();

    mocks.refreshAll.mockImplementationOnce(async () => {
      secondEphemeralOpener.remove();
    });
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        feed: { id: 'f-persistent-done', title: 'Persistent Done' },
      }),
    });
    (target.querySelector('#modal-feed-submit') as HTMLButtonElement).click();
    await flushUi();

    expect(target.querySelector('[role="dialog"]')).not.toBeNull();
    expect(secondEphemeralOpener.isConnected).toBe(false);
    expect(document.activeElement).toBe(
      target.querySelector('#modal-feed-url'),
    );

    const doneButton = target.querySelector(
      '#modal-feed-cancel',
    ) as HTMLButtonElement;
    expect(doneButton.textContent?.trim()).toBe('Done');
    doneButton.focus();
    doneButton.click();
    await flushUi();

    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(
      document.getElementById('main-content'),
    );
  });

  it('hands focus across onboarding Step 1 continuous subscription, Continue (1) -> Step 2, and Back -> Step 1', async () => {
    mocks.page.url = new URL('http://localhost/onboarding');
    const target = mountComponent(OnboardingPageClient, {});
    await flushUi();

    const urlInput = target.querySelector(
      '#onboarding-feed-url',
    ) as HTMLInputElement;
    urlInput.focus();
    setInputValue(urlInput, 'https://onb.example.org/rss.xml');

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          makeCandidate('https://onb.example.org/rss.xml', 'Onb Feed', false),
        ],
      }),
    });
    (
      target.querySelector('#onboarding-feed-submit') as HTMLButtonElement
    ).click();
    await flushUi();

    expect(document.activeElement).toBe(
      target.querySelector('#onboarding-feed-submit'),
    );

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        feed: {
          id: 'f-onb-1',
          url: 'https://onb.example.org/rss.xml',
          title: 'Onb Feed',
        },
      }),
    });
    (
      target.querySelector('#onboarding-feed-submit') as HTMLButtonElement
    ).click();
    await flushUi();

    // Remains on Step 1 with Added feeds (1) and returns focus to #onboarding-feed-url
    expect(target.textContent).toContain('Added feeds (1)');
    expect(document.activeElement).toBe(
      target.querySelector('#onboarding-feed-url'),
    );

    const continueBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Continue (1)',
    ) as HTMLButtonElement;
    expect(continueBtn).toBeDefined();
    continueBtn.focus();
    continueBtn.click();
    await flushUi();

    const startReadingBtn = target.querySelector(
      '#onboarding-start-reading',
    ) as HTMLButtonElement;
    expect(startReadingBtn).not.toBeNull();
    expect(document.activeElement).toBe(startReadingBtn);

    const backBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Back',
    ) as HTMLButtonElement;
    backBtn.focus();
    backBtn.click();
    await flushUi();

    expect(document.activeElement).toBe(
      target.querySelector('#onboarding-feed-url'),
    );
  });

  it('retains focus on Save Changes in /feeds/[id] across 400 validation errors and post-save refreshAll() failures', async () => {
    mocks.page.url = new URL('http://localhost/feeds/f1');
    const target = mountComponent(FeedDetailPageClient, {
      data: {
        articles: [],
        feed: {
          id: 'f1',
          title: 'Systems Feed',
          url: 'https://example.org/rss.xml',
          enabled: true,
          error_count: 0,
        },
        feedId: 'f1',
        page: 1,
        totalPages: 1,
      },
    });
    await flushUi();

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    const saveBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save Changes',
    ) as HTMLButtonElement;
    saveBtn.focus();

    // 400 css_selector validation error
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({
        error: 'Invalid CSS selector',
        field: 'css_selector',
      }),
    });
    saveBtn.click();
    await flushUi();

    expect(document.activeElement).toBe(saveBtn);
    expect(target.querySelector('#feed-settings-error')?.textContent).toContain(
      'Invalid CSS selector',
    );
    const cssInput = target.querySelector(
      'input[placeholder*="article .post-body"]',
    ) as HTMLInputElement;
    expect(cssInput.getAttribute('aria-invalid')).toBe('true');

    // 200 save where refreshAll() rejects -> keeps Settings saved! without error and retains focus
    mocks.refreshAll.mockRejectedValueOnce(new Error('Refresh failed'));
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'f1',
          title: 'Systems Feed',
          url: 'https://example.org/rss.xml',
          enabled: true,
          css_selector: 'article .post-body',
        },
      }),
    });
    saveBtn.click();
    await flushUi();

    expect(document.activeElement).toBe(saveBtn);
    expect(target.querySelector('#feed-settings-error')).toBeNull();
    expect(target.querySelector('#feed-settings-saved')?.textContent).toContain(
      'Settings saved!',
    );
  });
});
