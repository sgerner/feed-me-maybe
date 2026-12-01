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
  var __asyncButtonFocusMocks: TestMocks | undefined;
}

type MockIntersectionCallback = (
  entries: Array<{ isIntersecting: boolean; target: Element }>,
) => void;

const repoRoot = process.cwd();
let tempDir = '';
let svelteClient: typeof import('svelte');
let SpinnerButtonClient: Parameters<typeof import('svelte').mount>[0];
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

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-btn-focus-test-'));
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
        'export const openOpmlImportPicker = () => undefined;',
        'export const importOpmlWithToasts = () => undefined;',
        'export const fetchWithCsrf = (...args) => globalThis.__asyncButtonFocusMocks.fetchWithCsrf(...args);',
        'export const isUnauthorizedError = () => false;',
        'export const redirectToLoginOnUnauthorized = async () => undefined;',
        'export const addToast = (...args) => globalThis.__asyncButtonFocusMocks.addToast(...args);',
        'export const getToasts = () => [];',
        'export const pauseToast = () => undefined;',
        'export const removeToast = () => undefined;',
        'export const resumeToast = () => undefined;',
        'export const cacheArticles = async () => undefined;',
        'export const enqueueOfflineMutation = async () => undefined;',
        'export const getCachedArticles = (...args) => globalThis.__asyncButtonFocusMocks.getCachedArticles(...args);',
        'export const matchesOfflineVisibility = () => true;',
        'export const reconcileCachedFeed = async () => undefined;',
        'export const activateOfflineUser = async () => undefined;',
        'export const applyMutationToArticle = (article) => article;',
        'export const clearOfflinePrivateData = async () => undefined;',
        'export const getOfflineSyncStatus = async () => ({ state: "online", pendingCount: 0, needsSignIn: false });',
        'export const installOfflineSync = () => () => undefined;',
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

    SpinnerButtonClient = await loadClientComponent(
      'src/lib/components/SpinnerButton.svelte',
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
      fetchWithCsrf: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({}),
      }),
      addToast: vi.fn(),
      getCachedArticles: vi.fn().mockResolvedValue([]),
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
});
