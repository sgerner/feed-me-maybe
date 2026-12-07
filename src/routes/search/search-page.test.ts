import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, transform } from 'esbuild';
import { parseHTML } from 'linkedom';
import { compile, compileModule, preprocess } from 'svelte/compiler';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';

interface ClientBundleModule {
  mount: (
    component: unknown,
    options: { target: Element; props?: Record<string, unknown> },
  ) => Record<string, unknown>;
  unmount: (component: Record<string, unknown>) => Promise<void> | void;
  flushSync: (fn?: () => void) => void;
  Page: unknown;
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

type SearchTestRuntime = {
  url: URL;
  pageData: Record<string, unknown>;
  goto: Mock<(...args: any[]) => any>;
  replaceState: Mock<(...args: any[]) => any>;
  invalidate: Mock<(...args: any[]) => any>;
  refreshAll: Mock<(...args: any[]) => any>;
};

declare global {
  var __searchPageTestRuntime: SearchTestRuntime | undefined;
}

const GLOBAL_DOM_KEYS = [
  'window',
  'document',
  'navigator',
  'location',
  'localStorage',
  'sessionStorage',
  'Element',
  'HTMLElement',
  'HTMLAnchorElement',
  'HTMLButtonElement',
  'HTMLDetailsElement',
  'HTMLDialogElement',
  'HTMLDivElement',
  'HTMLFormElement',
  'HTMLHeadingElement',
  'HTMLInputElement',
  'HTMLSelectElement',
  'HTMLMediaElement',
  'SVGElement',
  'Node',
  'Text',
  'Comment',
  'DocumentFragment',
  'Event',
  'CustomEvent',
  'KeyboardEvent',
  'MouseEvent',
  'MutationObserver',
  'IntersectionObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

function installLinkedomDom(initialUrl = 'http://localhost/search') {
  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_DOM_KEYS) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const parsed = parseHTML(
    '<!doctype html><html><head></head><body><main id="main-content" tabindex="-1"><div id="app"></div></main></body></html>',
  );
  const { window, document, Event, CustomEvent } = parsed;
  (document as unknown as { cookie?: string }).cookie ??= '';

  let activeEl: Element | null = document.body;

  const nodeProto = window.Node.prototype;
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
      configurable: true,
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
    });
  }

  // Simulate real browser focus behavior:
  // 1) Disconnected activeElement falls back to document.body.
  // 2) Setting native `disabled` on the focused element blurs focus to BODY (W3C Failure F55).
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get() {
      if (activeEl && !activeEl.isConnected) {
        activeEl = document.body;
      }
      return activeEl;
    },
  });

  const origSetAttribute = window.Element.prototype.setAttribute;
  window.Element.prototype.setAttribute = function (
    this: Element,
    name: string,
    value: string,
  ) {
    origSetAttribute.call(this, name, value);
    if (name.toLowerCase() === 'disabled' && activeEl === this) {
      activeEl = document.body;
    }
  };

  Object.defineProperty(window.HTMLElement.prototype, 'disabled', {
    configurable: true,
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
  });

  Object.defineProperty(window.HTMLElement.prototype, 'tabIndex', {
    configurable: true,
    get(this: HTMLElement) {
      const attr = this.getAttribute('tabindex');
      if (attr !== null) {
        const parsedTab = Number.parseInt(attr, 10);
        if (!Number.isNaN(parsedTab)) return parsedTab;
      }
      const tag = this.tagName?.toUpperCase();
      if (
        tag === 'BUTTON' ||
        tag === 'INPUT' ||
        tag === 'SELECT' ||
        tag === 'TEXTAREA' ||
        tag === 'SUMMARY' ||
        (tag === 'A' && this.hasAttribute('href'))
      ) {
        return 0;
      }
      return -1;
    },
    set(this: HTMLElement, value: number) {
      this.setAttribute('tabindex', String(value));
    },
  });

  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };

  window.HTMLElement.prototype.focus = function (this: HTMLElement) {
    if (this.hasAttribute('disabled') || !this.isConnected) return;
    if (activeEl === this) return;
    const prev = activeEl;
    setActiveElement(this);
    if (prev && prev !== document.body && prev.isConnected) {
      prev.dispatchEvent(new Event('blur', { bubbles: false }));
    }
    this.dispatchEvent(new Event('focus', { bubbles: false }));
  };

  window.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (activeEl === this) {
      activeEl = document.body;
      this.dispatchEvent(new Event('blur', { bubbles: false }));
    }
  };

  window.HTMLElement.prototype.click = function (this: HTMLElement) {
    if (this.hasAttribute('disabled') || !this.isConnected) return;
    const clickEvent = new Event('click', {
      bubbles: true,
      cancelable: true,
    });
    Object.assign(clickEvent, { button: 0 });
    const notCancelled = this.dispatchEvent(clickEvent);
    if (
      notCancelled &&
      this.tagName.toUpperCase() === 'BUTTON' &&
      (this.getAttribute('type') ?? 'submit').toLowerCase() === 'submit'
    ) {
      const form = this.closest('form');
      if (form) {
        const submitEvent = new Event('submit', {
          bubbles: true,
          cancelable: true,
        }) as Event & { submitter?: Element };
        submitEvent.submitter = this;
        form.dispatchEvent(submitEvent);
      }
    }
  };

  const selectionMap = new WeakMap<
    object,
    { start: number | null; end: number | null }
  >();
  const inputProto = (window.HTMLInputElement ?? window.HTMLElement)
    .prototype as HTMLInputElement;
  Object.defineProperty(inputProto, 'selectionStart', {
    configurable: true,
    get(this: HTMLInputElement) {
      const state = selectionMap.get(this);
      if (state && state.start !== null) return state.start;
      return String(this.value ?? '').length;
    },
    set(this: HTMLInputElement, value: number | null) {
      const prev = selectionMap.get(this) ?? { start: null, end: null };
      selectionMap.set(this, { start: value, end: prev.end ?? value });
    },
  });
  Object.defineProperty(inputProto, 'selectionEnd', {
    configurable: true,
    get(this: HTMLInputElement) {
      const state = selectionMap.get(this);
      if (state && state.end !== null) return state.end;
      return String(this.value ?? '').length;
    },
    set(this: HTMLInputElement, value: number | null) {
      const prev = selectionMap.get(this) ?? { start: null, end: null };
      selectionMap.set(this, { start: prev.start ?? value, end: value });
    },
  });
  inputProto.setSelectionRange = function (
    this: HTMLInputElement,
    start: number | null,
    end: number | null,
  ) {
    selectionMap.set(this, { start, end });
  };

  const selectProto = Object.getPrototypeOf(
    document.createElement('select'),
  ) as HTMLSelectElement;
  const selectValues = new WeakMap<object, string>();
  Object.defineProperty(selectProto, 'value', {
    configurable: true,
    get(this: HTMLSelectElement) {
      if (selectValues.has(this)) return selectValues.get(this)!;
      const firstOpt = this.querySelector('option');
      return firstOpt?.getAttribute('value') ?? '';
    },
    set(this: HTMLSelectElement, next: unknown) {
      selectValues.set(this, next == null ? '' : String(next));
    },
  });

  const eventTargetProto = Object.getPrototypeOf(window.Node.prototype) as {
    addEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => void;
    removeEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions,
    ) => void;
  };
  const origAdd = eventTargetProto.addEventListener;
  const origRemove = eventTargetProto.removeEventListener;
  const listenerMap = new WeakMap<
    EventListener,
    WeakMap<object, EventListener>
  >();

  eventTargetProto.addEventListener = function (
    this: object,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origAdd.call(this, type, listener, options);
    }
    let byTarget = listenerMap.get(listener);
    if (!byTarget) {
      byTarget = new WeakMap();
      listenerMap.set(listener, byTarget);
    }
    let wrapped = byTarget.get(this);
    if (!wrapped) {
      wrapped = (ev: Event) => listener.call(this, ev);
      byTarget.set(this, wrapped);
    }
    const capture =
      typeof options === 'object' ? Boolean(options?.capture) : options;
    return origAdd.call(this, type, wrapped, capture);
  };

  eventTargetProto.removeEventListener = function (
    this: object,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) {
    const wrapped =
      typeof listener === 'function'
        ? (listenerMap.get(listener)?.get(this) ?? listener)
        : listener;
    const capture =
      typeof options === 'object' ? Boolean(options?.capture) : options;
    return origRemove.call(this, type, wrapped, capture);
  };

  const computedStyleStub = (el?: Element) => {
    const isHidden =
      el instanceof window.HTMLElement &&
      (el.hasAttribute('hidden') ||
        (el.getAttribute('class') ?? '').split(/\s+/).includes('hidden'));
    return {
      display: isHidden ? 'none' : 'block',
      visibility: 'visible',
      opacity: '1',
      transform: 'none',
      getPropertyValue: () => '',
    };
  };
  (
    window as unknown as { getComputedStyle: typeof computedStyleStub }
  ).getComputedStyle = computedStyleStub;
  (
    window.Element.prototype as unknown as {
      animate?: () => {
        cancel: () => void;
        finish: () => void;
        onfinish: null;
        finished: Promise<void>;
      };
      scrollIntoView?: () => void;
    }
  ).animate ??= () => ({
    cancel() {},
    finish() {},
    onfinish: null,
    finished: Promise.resolve(),
  });
  (
    window.Element.prototype as unknown as { scrollIntoView?: () => void }
  ).scrollIntoView ??= () => {};

  const createStorage = () => {
    const store = new Map<string, string>();
    return {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    };
  };
  const localStorageStub = createStorage();
  const sessionStorageStub = createStorage();
  const locationUrl = new URL(initialUrl);
  (window as unknown as Record<string, unknown>).location = locationUrl;
  (window as unknown as Record<string, unknown>).localStorage =
    localStorageStub;
  (window as unknown as Record<string, unknown>).sessionStorage =
    sessionStorageStub;
  (window as unknown as Record<string, unknown>).matchMedia = () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });

  class MockIntersectionObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const globalsToInstall: Record<string, unknown> = {
    window,
    document,
    navigator: { userAgent: 'node', onLine: true },
    location: locationUrl,
    localStorage: localStorageStub,
    sessionStorage: sessionStorageStub,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLAnchorElement: window.HTMLAnchorElement ?? window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement ?? window.HTMLElement,
    HTMLDetailsElement: window.HTMLDetailsElement ?? window.HTMLElement,
    HTMLDialogElement: window.HTMLDialogElement ?? window.HTMLElement,
    HTMLDivElement: window.HTMLDivElement ?? window.HTMLElement,
    HTMLFormElement: window.HTMLFormElement ?? window.HTMLElement,
    HTMLHeadingElement: window.HTMLHeadingElement ?? window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement ?? window.HTMLElement,
    HTMLSelectElement: window.HTMLSelectElement ?? window.HTMLElement,
    HTMLMediaElement:
      (window as unknown as { HTMLMediaElement?: unknown }).HTMLMediaElement ??
      class HTMLMediaElement {},
    SVGElement: window.SVGElement,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Event,
    CustomEvent,
    KeyboardEvent: window.KeyboardEvent ?? Event,
    MouseEvent: window.MouseEvent ?? Event,
    MutationObserver: window.MutationObserver,
    IntersectionObserver: MockIntersectionObserver,
    getComputedStyle: computedStyleStub,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  };
  for (const [key, value] of Object.entries(globalsToInstall)) {
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  }

  const target = document.getElementById('app') as unknown as HTMLElement;

  return {
    document: document as unknown as Document,
    window: window as unknown as Window & typeof globalThis,
    Event: Event as unknown as typeof globalThis.Event,
    locationUrl,
    target,
    reset(nextUrl = 'http://localhost/search') {
      target.innerHTML = '';
      activeEl = document.body;
      localStorageStub.clear();
      sessionStorageStub.clear();
      locationUrl.href = nextUrl;
    },
    restore() {
      for (const key of GLOBAL_DOM_KEYS) {
        const desc = savedDescriptors.get(key);
        if (desc) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

function makeSearchArticle(overrides: {
  id: string;
  feedId: string;
  feedTitle: string;
  title?: string;
}) {
  return {
    id: overrides.id,
    feed_id: overrides.feedId,
    feed_title: overrides.feedTitle,
    title: overrides.title ?? `Story ${overrides.id}`,
    url: `https://example.com/${overrides.id}`,
    summary: `Summary for ${overrides.id}`,
    published_at: 1_700_000_000_000,
    read: false,
    saved: false,
    hidden: false,
  };
}

describe('/search +page.svelte combobox semantics and loading focus preservation', () => {
  let tempDir = '';
  let bundlePath = '';
  let sharedDom: ReturnType<typeof installLinkedomDom>;
  let clientBundle: ClientBundleModule;
  const cleanupFns: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'fmm-search-page-test-'));
    bundlePath = join(tempDir, 'search-page-bundle.mjs');
    const pagePath = resolve(process.cwd(), 'src/routes/search/+page.svelte');
    const wrapperSource = `
      import { mount, unmount, flushSync } from 'svelte';
      import Page from ${JSON.stringify(pagePath)};
      export { mount, unmount, flushSync, Page };
    `;

    const result = await build({
      stdin: {
        contents: wrapperSource,
        resolveDir: process.cwd(),
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      conditions: ['browser', 'svelte'],
      plugins: [
        {
          name: 'sveltekit-client-stubs',
          setup(builder) {
            builder.onResolve({ filter: /^\$app\// }, (args) => ({
              path: args.path,
              namespace: 'sveltekit-stub',
            }));
            builder.onLoad(
              { filter: /.*/, namespace: 'sveltekit-stub' },
              (args) => {
                if (args.path === '$app/navigation') {
                  return {
                    loader: 'js',
                    contents: `
                      export const beforeNavigate = () => {};
                      export const afterNavigate = () => {};
                      export const goto = (...args) => globalThis.__searchPageTestRuntime.goto(...args);
                      export const replaceState = (...args) => globalThis.__searchPageTestRuntime.replaceState(...args);
                      export const invalidate = (...args) => globalThis.__searchPageTestRuntime.invalidate(...args);
                      export const refreshAll = (...args) => globalThis.__searchPageTestRuntime.refreshAll(...args);
                    `,
                  };
                }
                if (args.path === '$app/state') {
                  return {
                    loader: 'js',
                    contents: `
                      export const page = {
                        get url() { return globalThis.__searchPageTestRuntime.url; },
                        get data() { return globalThis.__searchPageTestRuntime.pageData; },
                        state: {},
                      };
                      export const navigating = { to: null };
                    `,
                  };
                }
                return {
                  loader: 'js',
                  contents: `
                    export const browser = true;
                    export const dev = false;
                    export const building = false;
                  `,
                };
              },
            );
            builder.onLoad({ filter: /\.svelte\.(?:js|ts)$/ }, async (args) => {
              const source = readFileSync(args.path, 'utf8');
              const stripped = await transform(source, {
                loader: args.path.endsWith('.ts') ? 'ts' : 'js',
                format: 'esm',
              });
              const compiled = compileModule(stripped.code, {
                filename: args.path,
                generate: 'client',
              });
              return {
                contents: compiled.js.code,
                loader: 'js',
              };
            });
            builder.onLoad({ filter: /\.svelte$/ }, async (args) => {
              const source = readFileSync(args.path, 'utf8');
              const preprocessed = await preprocess(source, vitePreprocess(), {
                filename: args.path,
              });
              const compiled = compile(preprocessed.code, {
                filename: args.path,
                generate: 'client',
                css: 'injected',
              });
              return {
                contents: compiled.js.code,
                loader: 'js',
              };
            });
          },
        },
      ],
    });

    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8');
    sharedDom = installLinkedomDom();
    clientBundle = (await import(
      pathToFileURL(bundlePath).href
    )) as ClientBundleModule;
  });

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    sharedDom.reset();
    globalThis.__searchPageTestRuntime = undefined;
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    sharedDom?.restore();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function mountSearchPage(
    options: {
      initialUrl?: string;
      onSearchFetch?: (
        url: string,
        init?: RequestInit,
      ) => Promise<Response> | Response;
    } = {},
  ) {
    const initialUrl = options.initialUrl ?? 'http://localhost/search';
    const dom = sharedDom;
    dom.reset(initialUrl);

    const runtime: SearchTestRuntime = {
      url: dom.locationUrl,
      pageData: {
        userId: 'reader-1',
        feeds: [
          { id: 'feed-alpha', title: 'Alpha Tech', category: 'Tech' },
          { id: 'feed-beta', title: 'Beta Science', category: 'Science' },
        ],
        feedCategories: ['Science', 'Tech'],
        savedSearches: [],
      },
      goto: vi.fn(async (target: string) => {
        const resolved = new URL(target, 'http://localhost');
        dom.locationUrl.href = resolved.href;
        runtime.url = dom.locationUrl;
      }),
      replaceState: vi.fn((target: string) => {
        const resolved = new URL(target, 'http://localhost');
        dom.locationUrl.href = resolved.href;
        runtime.url = dom.locationUrl;
      }),
      invalidate: vi.fn(async () => {}),
      refreshAll: vi.fn(async () => {}),
    };
    globalThis.__searchPageTestRuntime = runtime;

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/search?') || url === '/api/search') {
          if (options.onSearchFetch) {
            return await options.onSearchFetch(url, init);
          }
          return Response.json({
            articles: [],
            total: 0,
            nextCursor: null,
            sort: 'relevance',
          });
        }
        if (url.startsWith('/api/searches')) {
          return Response.json({ searches: [] });
        }
        return Response.json({});
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const mod = clientBundle;

    const instance = mod.mount(mod.Page, {
      target: dom.target,
      props: { data: { savedSearches: [] } },
    });
    cleanupFns.push(() => mod.unmount(instance));
    mod.flushSync();

    const flushUi = async () => {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 0));
      }
      mod.flushSync();
    };

    await flushUi();

    const input = dom.document.getElementById(
      'search-query',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();

    function typeQuery(value: string) {
      input!.value = value;
      input!.setSelectionRange(value.length, value.length);
      input!.dispatchEvent(new dom.Event('input', { bubbles: true }));
      mod.flushSync();
    }

    function pressKey(key: string) {
      const event = Object.assign(
        new dom.Event('keydown', { bubbles: true, cancelable: true }),
        { key },
      );
      input!.dispatchEvent(event);
      mod.flushSync();
      return event;
    }

    return {
      dom,
      mod,
      runtime,
      fetchMock,
      flushUi,
      input: input!,
      typeQuery,
      pressKey,
    };
  }

  it('keeps non-option Operators label outside role="listbox", sets aria-haspopup="listbox", and assigns tabindex="-1" to every option', async () => {
    const { dom, input, mod } = await mountSearchPage();

    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
    expect(input.getAttribute('aria-haspopup')).toBe('listbox');
    expect(input.getAttribute('aria-controls')).toBe(
      'search-operator-suggestions',
    );
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.className).toContain('pr-36');

    const listbox = dom.document.getElementById('search-operator-suggestions');
    expect(listbox).not.toBeNull();
    expect(listbox!.getAttribute('role')).toBe('listbox');
    expect(listbox!.getAttribute('aria-label')).toBe(
      'Search operator suggestions',
    );
    expect(listbox!.className).toContain('flex');
    expect(listbox!.className).not.toContain('contents');
    expect(listbox!.children.length).toBe(0);

    // Focusing #search-query opens default operator suggestions.
    input.focus();
    mod.flushSync();

    expect(input.getAttribute('aria-expanded')).toBe('true');
    const wrapper = listbox!.parentElement as HTMLElement | null;
    expect(wrapper).not.toBeNull();
    expect(wrapper!.hasAttribute('hidden')).toBe(false);
    expect(wrapper!.textContent).toContain('Operators:');

    // Every direct child of role="listbox" must be role="option" (SC 1.3.1 / SC 4.1.2 / Failure F15).
    const children = Array.from(listbox!.children) as HTMLElement[];
    expect(children.length).toBeGreaterThan(0);
    for (const child of children) {
      expect(child.tagName.toUpperCase()).toBe('BUTTON');
      expect(child.getAttribute('role')).toBe('option');
      expect(child.getAttribute('tabindex')).toBe('-1');
      expect(child.tabIndex).toBe(-1);
      expect(child.textContent).not.toContain('Operators:');
    }
  });

  it('dismisses operator suggestions on Escape without losing input focus and reopens via typing for is:, feed:, category:, and after:', async () => {
    const { dom, input, mod, typeQuery, pressKey } = await mountSearchPage();

    input.focus();
    mod.flushSync();
    expect(dom.document.activeElement).toBe(input);
    expect(input.getAttribute('aria-expanded')).toBe('true');

    // Escape dismisses suggestions while keeping #search-query focused.
    const escEvent = pressKey('Escape');
    expect(escEvent.defaultPrevented).toBe(true);
    expect(dom.document.activeElement).toBe(input);
    expect(input.getAttribute('aria-expanded')).toBe('false');

    const listbox = dom.document.getElementById('search-operator-suggestions')!;
    expect(listbox.children.length).toBe(0);

    const expectedByPrefix: Array<{ prefix: string; expectedToken: string }> = [
      { prefix: 'is:', expectedToken: 'is:unread' },
      { prefix: 'feed:', expectedToken: 'Alpha Tech' },
      { prefix: 'category:', expectedToken: 'category:Tech' },
      { prefix: 'after:', expectedToken: 'after:7d' },
    ];

    for (const { prefix, expectedToken } of expectedByPrefix) {
      // Without blurring/refocusing, typing each operator prefix reopens the listbox.
      typeQuery(prefix);
      expect(dom.document.activeElement).toBe(input);
      expect(input.getAttribute('aria-expanded')).toBe('true');
      expect(listbox.children.length).toBeGreaterThan(0);
      expect(listbox.textContent).toContain(expectedToken);

      // Dismiss again with Escape to prove subsequent prefixes also reopen cleanly.
      pressKey('Escape');
      expect(dom.document.activeElement).toBe(input);
      expect(input.getAttribute('aria-expanded')).toBe('false');
      expect(listbox.children.length).toBe(0);
    }
  });

  it('reopens dismissed suggestions on ArrowDown/ArrowUp, input click, and applyScope, keeps incomplete operators open, and dismisses on complete selection or submit', async () => {
    const { dom, input, mod, typeQuery, pressKey, flushUi } =
      await mountSearchPage();

    input.focus();
    mod.flushSync();
    pressKey('Escape');
    expect(input.getAttribute('aria-expanded')).toBe('false');

    // ArrowDown reopens suggestions and sets aria-activedescendant to the first option.
    pressKey('ArrowDown');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'search-suggestion-0',
    );

    // Escape clears active descendant and collapses suggestions.
    pressKey('Escape');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);

    // ArrowUp reopens suggestions and highlights the last option.
    pressKey('ArrowUp');
    const listbox = dom.document.getElementById('search-operator-suggestions')!;
    const lastIdx = listbox.children.length - 1;
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      `search-suggestion-${lastIdx}`,
    );

    // Escape then clicking the input reopens suggestions.
    pressKey('Escape');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    input.click();
    mod.flushSync();
    expect(input.getAttribute('aria-expanded')).toBe('true');

    // Selecting an incomplete operator suggestion (`feed:`) keeps completions open.
    const feedOption = Array.from(listbox.children).find((el) =>
      el.textContent?.includes('feed:'),
    ) as HTMLButtonElement | undefined;
    expect(feedOption).toBeDefined();
    feedOption!.click();
    await flushUi();
    expect(input.value).toBe('feed:');
    expect(dom.document.activeElement).toBe(input);
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(listbox.textContent).toContain('Alpha Tech');

    // Selecting a complete feed suggestion dismisses the listbox and triggers search.
    const alphaOption = Array.from(listbox.children).find((el) =>
      el.textContent?.includes('Alpha Tech'),
    ) as HTMLButtonElement | undefined;
    expect(alphaOption).toBeDefined();
    alphaOption!.click();
    await flushUi();
    expect(input.getAttribute('aria-expanded')).toBe('false');

    // Type incomplete `is:`, dismiss via Escape while keeping input focused, then use Scope select (`applyScope('title')`).
    typeQuery('is:');
    pressKey('Escape');
    expect(dom.document.activeElement).toBe(input);
    expect(input.getAttribute('aria-expanded')).toBe('false');

    const scopeSelect = dom.document.getElementById(
      'search-scope-select',
    ) as HTMLSelectElement | null;
    expect(scopeSelect).not.toBeNull();
    scopeSelect!.value = 'title';
    scopeSelect!.dispatchEvent(new dom.Event('change', { bubbles: true }));
    await flushUi();
    expect(input.value).toBe('is: title:');
    expect(dom.document.activeElement).toBe(input);
    // Moving cursor back onto `is:` (index 3) without input/focus/click proves applyScope reset suggestionsDismissed = false.
    input.setSelectionRange(3, 3);
    input.dispatchEvent(
      Object.assign(new dom.Event('keyup', { bubbles: true }), {
        key: 'ArrowLeft',
      }),
    );
    mod.flushSync();
    expect(input.getAttribute('aria-expanded')).toBe('true');

    // Submitting the search form dismisses operator suggestions.
    const form = input.closest('form')!;
    form.dispatchEvent(
      new dom.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();
    expect(input.getAttribute('aria-expanded')).toBe('false');
  });

  it('preserves focus on the Search submit SpinnerButton throughout loading and completion', async () => {
    const searchDeferred = createDeferred<Response>();
    const { dom, mod, typeQuery, flushUi } = await mountSearchPage({
      onSearchFetch: () => searchDeferred.promise,
    });

    typeQuery('svelte');

    const submitButton = dom.document.getElementById(
      'search-submit-button',
    ) as HTMLButtonElement | null;
    expect(submitButton).not.toBeNull();

    submitButton!.focus();
    expect(dom.document.activeElement).toBe(submitButton);

    submitButton!.click();
    mod.flushSync();

    // During loading: aria-disabled + aria-busy instead of native disabled; focus never drops to BODY.
    expect(submitButton!.hasAttribute('disabled')).toBe(false);
    expect(submitButton!.getAttribute('aria-disabled')).toBe('true');
    expect(submitButton!.getAttribute('aria-busy')).toBe('true');
    expect(submitButton!.textContent).toContain('Searching…');
    expect(dom.document.activeElement).toBe(submitButton);

    searchDeferred.resolve(
      Response.json({
        articles: [
          makeSearchArticle({
            id: 'art-1',
            feedId: 'feed-alpha',
            feedTitle: 'Alpha Tech',
          }),
        ],
        total: 1,
        nextCursor: null,
        sort: 'relevance',
      }),
    );
    await flushUi();

    expect(submitButton!.getAttribute('aria-busy')).toBe('false');
    expect(submitButton!.getAttribute('aria-disabled')).toBe('false');
    expect(submitButton!.textContent).toContain('Search');
    expect(dom.document.activeElement).toBe(submitButton);
  });

  it('keeps Matching feeds mounted during loading and preserves/restores focus for both filter and exclude ToggleButtons', async () => {
    let pendingSearch: Deferred<Response> | null = null;
    const { dom, mod, typeQuery, flushUi } = await mountSearchPage({
      onSearchFetch: () => {
        if (pendingSearch) return pendingSearch.promise;
        return Response.json({
          articles: [
            makeSearchArticle({
              id: 'art-alpha',
              feedId: 'feed-alpha',
              feedTitle: 'Alpha Tech',
            }),
            makeSearchArticle({
              id: 'art-beta',
              feedId: 'feed-beta',
              feedTitle: 'Beta Science',
            }),
          ],
          total: 2,
          nextCursor: null,
          sort: 'relevance',
        });
      },
    });

    // Run initial search to populate Matching feeds.
    typeQuery('science');
    const submitButton = dom.document.getElementById(
      'search-submit-button',
    ) as HTMLButtonElement;
    submitButton.click();
    await flushUi();

    const matchingGroup = dom.document.querySelector(
      '[role="group"][aria-label="Matching feeds"]',
    );
    expect(matchingGroup).not.toBeNull();

    // 1. Filter ToggleButton (`#search-source-filter-feed-alpha`)
    const filterAlpha = dom.document.getElementById(
      'search-source-filter-feed-alpha',
    ) as HTMLButtonElement | null;
    expect(filterAlpha).not.toBeNull();
    filterAlpha!.focus();
    expect(dom.document.activeElement).toBe(filterAlpha);

    pendingSearch = createDeferred<Response>();
    filterAlpha!.click();
    mod.flushSync();

    // Group and button stay mounted during refresh with aria-busy/aria-disabled; focus stays on filterAlpha.
    expect(filterAlpha!.isConnected).toBe(true);
    expect(filterAlpha!.hasAttribute('disabled')).toBe(false);
    expect(filterAlpha!.getAttribute('aria-busy')).toBe('true');
    expect(filterAlpha!.getAttribute('aria-disabled')).toBe('true');
    expect(dom.document.activeElement).toBe(filterAlpha);

    pendingSearch.resolve(
      Response.json({
        articles: [
          makeSearchArticle({
            id: 'art-alpha',
            feedId: 'feed-alpha',
            feedTitle: 'Alpha Tech',
          }),
          makeSearchArticle({
            id: 'art-beta',
            feedId: 'feed-beta',
            feedTitle: 'Beta Science',
          }),
        ],
        total: 2,
        nextCursor: null,
        sort: 'relevance',
      }),
    );
    pendingSearch = null;
    await flushUi();

    const filterAlphaAfter = dom.document.getElementById(
      'search-source-filter-feed-alpha',
    ) as HTMLButtonElement;
    expect(filterAlphaAfter.getAttribute('aria-pressed')).toBe('true');
    expect(filterAlphaAfter.getAttribute('aria-busy')).toBe('false');
    expect(dom.document.activeElement).toBe(filterAlphaAfter);

    // 2. Exclude ToggleButton (`#search-source-exclude-feed-alpha`)
    const excludeAlpha = dom.document.getElementById(
      'search-source-exclude-feed-alpha',
    ) as HTMLButtonElement | null;
    expect(excludeAlpha).not.toBeNull();
    excludeAlpha!.focus();
    expect(dom.document.activeElement).toBe(excludeAlpha);

    pendingSearch = createDeferred<Response>();
    excludeAlpha!.click();
    mod.flushSync();

    // During loading, exclude button remains mounted and focused.
    expect(excludeAlpha!.isConnected).toBe(true);
    expect(excludeAlpha!.hasAttribute('disabled')).toBe(false);
    expect(excludeAlpha!.getAttribute('aria-busy')).toBe('true');
    expect(excludeAlpha!.getAttribute('aria-disabled')).toBe('true');
    expect(dom.document.activeElement).toBe(excludeAlpha);

    // Resolve with Alpha excluded so `#search-source-exclude-feed-alpha` unmounts;
    // createFocusGuard restores focus to the remaining feed pill (`#search-source-filter-feed-beta`).
    pendingSearch.resolve(
      Response.json({
        articles: [
          makeSearchArticle({
            id: 'art-beta',
            feedId: 'feed-beta',
            feedTitle: 'Beta Science',
          }),
        ],
        total: 1,
        nextCursor: null,
        sort: 'relevance',
      }),
    );
    pendingSearch = null;
    await flushUi();

    expect(
      dom.document.getElementById('search-source-exclude-feed-alpha'),
    ).toBeNull();
    const filterBeta = dom.document.getElementById(
      'search-source-filter-feed-beta',
    );
    expect(filterBeta).not.toBeNull();
    expect(dom.document.activeElement).toBe(filterBeta);
    expect(dom.document.activeElement).not.toBe(dom.document.body);
  });

  it('keeps error card mounted during Try again retry, preserves focus on repeated failure, and restores focus on recovery without stale retries stealing focus', async () => {
    let nextResponse: () => Promise<Response> | Response = () =>
      new Response(JSON.stringify({ error: 'Search backend unavailable.' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });

    const { dom, input, mod, typeQuery, flushUi } = await mountSearchPage({
      onSearchFetch: () => nextResponse(),
    });

    typeQuery('resilience');
    const submitButton = dom.document.getElementById(
      'search-submit-button',
    ) as HTMLButtonElement;
    submitButton.click();
    await flushUi();

    const retryButton = dom.document.getElementById(
      'search-retry-button',
    ) as HTMLButtonElement | null;
    expect(retryButton).not.toBeNull();
    expect(retryButton!.textContent).toContain('Try again');

    // 1. Retry while focused on #search-retry-button -> stays mounted with "Retrying…" and retains focus on repeated failure.
    retryButton!.focus();
    expect(dom.document.activeElement).toBe(retryButton);

    const retryFailDeferred = createDeferred<Response>();
    nextResponse = () => retryFailDeferred.promise;

    retryButton!.click();
    mod.flushSync();

    expect(retryButton!.isConnected).toBe(true);
    expect(retryButton!.hasAttribute('disabled')).toBe(false);
    expect(retryButton!.getAttribute('aria-busy')).toBe('true');
    expect(retryButton!.getAttribute('aria-disabled')).toBe('true');
    expect(retryButton!.textContent).toContain('Retrying…');
    expect(dom.document.querySelector('[role="alert"]')?.textContent).toContain(
      'Search backend unavailable.',
    );
    expect(dom.document.activeElement).toBe(retryButton);

    retryFailDeferred.resolve(
      new Response(JSON.stringify({ error: 'Still unavailable.' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushUi();

    expect(retryButton!.getAttribute('aria-busy')).toBe('false');
    expect(retryButton!.textContent).toContain('Try again');
    expect(dom.document.activeElement).toBe(retryButton);

    // 2. Superseded retry guard: start retry #1, then move focus to #search-query and start a newer search #2.
    const staleRetryDeferred = createDeferred<Response>();
    nextResponse = () => staleRetryDeferred.promise;
    retryButton!.click();
    mod.flushSync();

    // User moves focus to #search-query and triggers a newer search via scope/filter.
    const newerSearchDeferred = createDeferred<Response>();
    nextResponse = () => newerSearchDeferred.promise;
    input.focus();
    const unreadChip = Array.from(
      dom.document.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Article status"] button',
      ),
    ).find((btn) => btn.textContent?.trim() === 'Unread');
    expect(unreadChip).toBeDefined();
    unreadChip!.click();
    mod.flushSync();
    input.focus();
    expect(dom.document.activeElement).toBe(input);

    // Stale retry resolves first — must NOT steal focus from #search-query.
    staleRetryDeferred.resolve(
      new Response(JSON.stringify({ error: 'Stale error' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushUi();
    expect(dom.document.activeElement).toBe(input);

    // Newer search fails so we get back to the retry state cleanly.
    newerSearchDeferred.resolve(
      new Response(JSON.stringify({ error: 'Temporary outage.' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushUi();

    // 3. Successful retry restores focus from unmounted #search-retry-button to first article card anchor.
    const retryAfter = dom.document.getElementById(
      'search-retry-button',
    ) as HTMLButtonElement;
    retryAfter.focus();
    expect(dom.document.activeElement).toBe(retryAfter);

    const retrySuccessDeferred = createDeferred<Response>();
    nextResponse = () => retrySuccessDeferred.promise;
    retryAfter.click();
    mod.flushSync();
    expect(dom.document.activeElement).toBe(retryAfter);

    retrySuccessDeferred.resolve(
      Response.json({
        articles: [
          makeSearchArticle({
            id: 'art-recovered-1',
            feedId: 'feed-alpha',
            feedTitle: 'Alpha Tech',
            title: 'Recovered Search Result',
          }),
        ],
        total: 1,
        nextCursor: null,
        sort: 'relevance',
      }),
    );
    await flushUi();

    expect(dom.document.getElementById('search-retry-button')).toBeNull();
    expect(dom.document.activeElement).not.toBe(dom.document.body);
    const firstCard = dom.document.querySelector(
      '[data-article-id="art-recovered-1"]',
    );
    expect(firstCard).not.toBeNull();
    expect(firstCard!.contains(dom.document.activeElement)).toBe(true);
  });
});
