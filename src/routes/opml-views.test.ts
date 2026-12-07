import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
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
  type Mock,
} from 'vitest';
import type { OpmlImportResult } from '#lib/feeds.ts';

type OpmlViewsMocks = {
  refreshAll: Mock<(...args: any[]) => any>;
  goto: Mock<(...args: any[]) => any>;
  fetchWithCsrf: Mock<(...args: any[]) => any>;
  importOpmlWithToasts: Mock<(...args: any[]) => any>;
  importOpmlUrlWithToasts: Mock<(...args: any[]) => any>;
  openOpmlImportPicker: Mock<(...args: any[]) => any>;
  importOpmlUrl: Mock<(...args: any[]) => any>;
  reconcileOpmlOfflineCache: Mock<(...args: any[]) => any>;
  pageData: Record<string, unknown>;
};

declare global {
  var __opmlViewsTestMocks: OpmlViewsMocks | undefined;
}

interface ViewsBundleModule {
  mount: (
    component: unknown,
    options: { target: Element; props?: Record<string, unknown> },
  ) => Record<string, unknown>;
  unmount: (component: Record<string, unknown>) => Promise<void> | void;
  flushSync: (fn?: () => void) => void;
  tick: () => Promise<void>;
  SettingsPage: unknown;
  OnboardingPage: unknown;
}

const GLOBAL_DOM_KEYS = [
  'window',
  'document',
  'Element',
  'HTMLElement',
  'HTMLMediaElement',
  'SVGElement',
  'Node',
  'Text',
  'Comment',
  'DocumentFragment',
  'Event',
  'CustomEvent',
  'MutationObserver',
  'localStorage',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

function installLinkedomDom() {
  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_DOM_KEYS) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const parsed = parseHTML(
    '<!doctype html><html><head></head><body><div id="app"></div></body></html>',
  );
  const { window, document, Event, CustomEvent } = parsed;
  let activeEl: Element | null = document.body;

  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get() {
      return activeEl;
    },
  });

  const setActiveEl = (el: Element | null) => {
    activeEl = el;
  };

  window.HTMLElement.prototype.focus = function (this: HTMLElement) {
    if (!this.isConnected || this.hasAttribute('disabled')) return;
    setActiveEl(this);
  };

  if (window.HTMLSelectElement?.prototype) {
    Object.defineProperty(window.HTMLSelectElement.prototype, 'value', {
      configurable: true,
      get(this: HTMLSelectElement) {
        return this.getAttribute('value') ?? '';
      },
      set(this: HTMLSelectElement, next: string) {
        this.setAttribute('value', String(next ?? ''));
      },
    });
  }

  Object.defineProperty(window.Node.prototype, 'firstChild', {
    configurable: true,
    get(this: { childNodes?: unknown[] } | null) {
      return this?.childNodes?.[0] ?? null;
    },
  });
  Object.defineProperty(window.Node.prototype, 'nextSibling', {
    configurable: true,
    get(this: { parentNode?: { childNodes: unknown[] } | null } | null) {
      const parent = this?.parentNode;
      if (!parent) return null;
      const siblings = parent.childNodes;
      const index = siblings.indexOf(this);
      return index >= 0 ? (siblings[index + 1] ?? null) : null;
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

  const storage = new Map<string, string>();
  const localStorageStub = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, String(value));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  };

  const computedStyleStub = () => ({
    getPropertyValue: () => '',
    opacity: '1',
    transform: 'none',
  });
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

  Object.assign(globalThis, {
    window,
    document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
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
    MutationObserver: parsed.MutationObserver,
    localStorage: localStorageStub,
    getComputedStyle: computedStyleStub,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  });

  const target = document.getElementById('app') as unknown as HTMLElement;

  return {
    document: document as unknown as Document,
    target,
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

describe('OPML structured summary and full error disclosure across /settings and /onboarding', () => {
  let tempDir = '';
  let bundlePath = '';
  let bundleMod: ViewsBundleModule | null = null;
  let mocks: OpmlViewsMocks;
  const cleanupFns: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'fmm-opml-views-test-'));
    bundlePath = join(tempDir, 'opml-views-bundle.mjs');
    const settingsPath = resolve(
      process.cwd(),
      'src/routes/settings/+page.svelte',
    );
    const onboardingPath = resolve(
      process.cwd(),
      'src/routes/onboarding/+page.svelte',
    );

    const wrapperSource = `
      import { mount, unmount, flushSync, tick } from 'svelte';
      import SettingsPage from ${JSON.stringify(settingsPath)};
      import OnboardingPage from ${JSON.stringify(onboardingPath)};
      export { mount, unmount, flushSync, tick, SettingsPage, OnboardingPage };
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
          name: 'sveltekit-and-feeds-stubs',
          setup(builder) {
            builder.onResolve(
              {
                filter:
                  /^(\$app\/(navigation|forms|state)|#lib\/feeds\.ts|#lib\/client\/csrf\.ts|#lib\/stores\/(toast|theme)\.svelte\.ts|#lib\/components\/ThemeChooser\.svelte)$/,
              },
              (args) => ({
                path: args.path,
                namespace: 'opml-test-stub',
              }),
            );
            builder.onLoad(
              { filter: /.*/, namespace: 'opml-test-stub' },
              (args) => {
                if (args.path === '$app/navigation') {
                  return {
                    contents: `
                      export const refreshAll = (...a) => globalThis.__opmlViewsTestMocks.refreshAll(...a);
                      export const goto = (...a) => globalThis.__opmlViewsTestMocks.goto(...a);
                    `,
                    loader: 'js',
                  };
                }
                if (args.path === '$app/forms') {
                  return {
                    contents: `export const enhance = () => ({ destroy() {} });`,
                    loader: 'js',
                  };
                }
                if (args.path === '$app/state') {
                  return {
                    contents: `
                      export const page = {
                        get data() {
                          return globalThis.__opmlViewsTestMocks.pageData;
                        }
                      };
                    `,
                    loader: 'js',
                  };
                }
                if (args.path === '#lib/client/csrf.ts') {
                  return {
                    contents: `export const FEED_DISCOVERY_TIMEOUT_MS = 30000; export const fetchWithCsrf = (...a) => globalThis.__opmlViewsTestMocks.fetchWithCsrf(...a);`,
                    loader: 'js',
                  };
                }
                if (args.path === '#lib/stores/toast.svelte.ts') {
                  return {
                    contents: `export const addToast = () => {};`,
                    loader: 'js',
                  };
                }
                if (args.path === '#lib/stores/theme.svelte.ts') {
                  return {
                    contents: `
                      export const THEMES = [
                        { name: 'cerberus', label: 'Cerberus', themeColor: '#121212' },
                        { name: 'modern', label: 'Modern', themeColor: '#292e6e' },
                        { name: 'catppuccin', label: 'Catppuccin', themeColor: '#1e1e2e' },
                        { name: 'rose', label: 'Rose', themeColor: '#252228' },
                        { name: 'pine', label: 'Pine', themeColor: '#1d2218' },
                        { name: 'seafoam', label: 'Seafoam', themeColor: '#1f4052' },
                      ];
                      export const themeStore = { current: 'cerberus', set() {} };
                    `,
                    loader: 'js',
                  };
                }
                if (args.path === '#lib/feeds.ts') {
                  return {
                    contents: `
                      export const importOpmlWithToasts = (...a) => globalThis.__opmlViewsTestMocks.importOpmlWithToasts(...a);
                      export const importOpmlUrlWithToasts = (...a) => globalThis.__opmlViewsTestMocks.importOpmlUrlWithToasts(...a);
                      export const openOpmlImportPicker = (...a) => globalThis.__opmlViewsTestMocks.openOpmlImportPicker(...a);
                      export const importOpmlUrl = (...a) => globalThis.__opmlViewsTestMocks.importOpmlUrl(...a);
                      export const reconcileOpmlOfflineCache = (...a) => globalThis.__opmlViewsTestMocks.reconcileOpmlOfflineCache(...a);
                    `,
                    loader: 'js',
                  };
                }
                return {
                  contents: `export default function ThemeChooserStub() {}`,
                  loader: 'js',
                };
              },
            );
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
                contents: compiled.js.code.replaceAll('<!>', '<!---->'),
                loader: 'js',
              };
            });
          },
        },
      ],
    });

    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8');
  });

  beforeEach(() => {
    mocks = {
      refreshAll: vi.fn().mockResolvedValue(undefined),
      goto: vi.fn().mockResolvedValue(undefined),
      fetchWithCsrf: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true }),
      }),
      importOpmlWithToasts: vi.fn(),
      importOpmlUrlWithToasts: vi.fn().mockResolvedValue(undefined),
      openOpmlImportPicker: vi.fn(),
      importOpmlUrl: vi.fn().mockResolvedValue(undefined),
      reconcileOpmlOfflineCache: vi.fn().mockResolvedValue(undefined),
      pageData: { feedCategories: ['Tech'], userId: 'admin' },
    };
    globalThis.__opmlViewsTestMocks = mocks;
  });

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    globalThis.__opmlViewsTestMocks = undefined;
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function ensureBundleLoaded(): Promise<ViewsBundleModule> {
    if (!bundleMod) {
      bundleMod = (await import(
        pathToFileURL(bundlePath).href
      )) as ViewsBundleModule;
    }
    return bundleMod;
  }

  async function flushUi(mod: ViewsBundleModule) {
    mod.flushSync();
    for (let i = 0; i < 4; i++) {
      await mod.tick();
      await Promise.resolve();
    }
    mod.flushSync();
  }

  it('shows structured counts, untruncated error disclosure, and offline refresh wiring on /settings', async () => {
    const dom = installLinkedomDom();
    cleanupFns.push(() => dom.restore());
    const mod = await ensureBundleLoaded();

    const instance = mod.mount(mod.SettingsPage, {
      target: dom.target,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 30,
          articleOpenMode: 'app',
          hideOnOpen: false,
          rankingProvider: 'jev',
          rankingProviderConfigured: { jev: true, subq: false },
        },
        form: null,
      },
    });
    cleanupFns.push(() => mod.unmount(instance));
    await flushUi(mod);

    const importBtn = Array.from(dom.target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import OPML',
    );
    expect(importBtn).toBeDefined();
    importBtn!.click();
    await flushUi(mod);

    expect(mocks.importOpmlWithToasts).toHaveBeenCalledTimes(1);
    const opts = mocks.importOpmlWithToasts.mock.calls[0]?.[0] as {
      userScope?: string;
      onStart?: () => void;
      onResult?: (res: OpmlImportResult) => void;
      onError?: (msg: string) => void;
      onInspectErrors?: () => Promise<void>;
      onImported?: (res: OpmlImportResult) => Promise<void>;
    };
    expect(opts.userScope).toBe('admin');

    const errors = [
      'Error importing https://err-1.example/rss: Feed URL must use http or https',
      'Error importing http://10.0.0.1/rss: Blocked private IP',
      'Error importing https://err-3.example/rss: Malformed URL',
    ];
    const summaryResult: OpmlImportResult = {
      imported: 4,
      added: 3,
      updated: 1,
      unchanged: 2,
      errors,
    };
    opts.onStart?.();
    opts.onResult?.(summaryResult);
    await opts.onImported?.(summaryResult);
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    await flushUi(mod);

    expect(dom.target.textContent).toContain('3 added');
    expect(dom.target.textContent).toContain('1 updated');
    expect(dom.target.textContent).toContain('2 unchanged');
    expect(dom.target.textContent).toContain('3 failed');

    const opmlSection = dom.target.querySelector(
      'section[aria-labelledby="opml-heading"]',
    );
    const errorDetails = opmlSection?.querySelector(
      'details',
    ) as HTMLDetailsElement | null;
    expect(errorDetails).not.toBeNull();
    expect(errorDetails?.textContent).toContain(
      '3 failed subscriptions — view error details',
    );
    expect(
      Array.from(errorDetails!.querySelectorAll('li')).map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual(errors);

    await opts.onInspectErrors?.();
    await flushUi(mod);
    expect(
      Boolean(errorDetails?.open || errorDetails?.hasAttribute('open')),
    ).toBe(true);
    expect(dom.document.activeElement).toBe(
      errorDetails?.querySelector('summary'),
    );

    // Refresh failure does not reject or clear the OPML summary card on /settings
    mocks.refreshAll.mockRejectedValueOnce(new Error('Refresh failed'));
    await expect(opts.onImported?.(summaryResult)).resolves.toBeUndefined();
    await flushUi(mod);
    expect(dom.target.textContent).toContain('3 added');

    // Dismissing the OPML summary card restores focus to Import OPML on /settings
    const dismissBtn = Array.from(opmlSection!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Dismiss',
    ) as HTMLButtonElement | undefined;
    expect(dismissBtn).toBeDefined();
    dismissBtn!.focus();
    dismissBtn!.click();
    await flushUi(mod);
    expect(opmlSection?.querySelector('details')).toBeNull();
    expect(dom.document.activeElement).toBe(importBtn);
  });

  it('shows validation errors, partial import structured counts, untruncated error disclosure, and offline cache sync on /onboarding', async () => {
    const dom = installLinkedomDom();
    cleanupFns.push(() => dom.restore());
    const mod = await ensureBundleLoaded();

    const instance = mod.mount(mod.OnboardingPage, {
      target: dom.target,
    });
    cleanupFns.push(() => mod.unmount(instance));
    await flushUi(mod);

    const findImportButton = () =>
      Array.from(dom.target.querySelectorAll('button')).find(
        (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import OPML',
      );

    // 1. Invalid upload surfaces actionable HTTP 400 error on Step 1 instead of empty info state
    findImportButton()!.click();
    await flushUi(mod);
    const firstCall = mocks.openOpmlImportPicker.mock.calls[0]?.[0] as {
      onStart?: () => void;
      onHttpError?: (msg?: string) => void;
      onSuccess?: (res: OpmlImportResult) => Promise<void>;
    };
    firstCall.onStart?.();
    firstCall.onHttpError?.(
      'This file is an HTML web page, not an OPML subscription list. Export an .opml file from your feed reader, or paste the site URL into Add feed.',
    );
    await flushUi(mod);
    expect(dom.target.textContent).toContain('Step 1 of 2');
    expect(
      dom.target.querySelector('#opml-error')?.textContent?.trim(),
    ).toContain('HTML web page, not an OPML subscription list');

    // 2. Partial import with added + updated + unchanged + multiple errors reconciles offline cache, advances to Step 2, and renders every error in a disclosure panel
    findImportButton()!.click();
    await flushUi(mod);
    const secondCall = mocks.openOpmlImportPicker.mock.calls[1]?.[0] as {
      onStart?: () => void;
      onSuccess?: (res: OpmlImportResult) => Promise<void>;
    };
    const partialResult: OpmlImportResult = {
      imported: 3,
      added: 2,
      updated: 1,
      unchanged: 5,
      errors: [
        'Error importing ftp://legacy.example/feed: Feed URL must use http or https',
        'Error importing http://192.168.1.10/rss: Blocked private address',
      ],
      updatedFeeds: [
        {
          id: 'updated-1',
          enabled: true,
          title: 'Updated Feed',
          openMode: 'app',
        },
      ],
    };
    secondCall.onStart?.();
    await secondCall.onSuccess?.(partialResult);
    await flushUi(mod);

    expect(mocks.reconcileOpmlOfflineCache).toHaveBeenCalledWith(
      'admin',
      partialResult,
    );
    expect(dom.target.textContent).toContain('Step 2 of 2');
    expect(dom.target.textContent).toContain('2 added');
    expect(dom.target.textContent).toContain('1 updated');
    expect(dom.target.textContent).toContain('5 unchanged');
    expect(dom.target.textContent).toContain('2 failed');

    const detailsEl = dom.target.querySelector('details');
    expect(detailsEl).not.toBeNull();
    expect(detailsEl?.textContent).toContain(
      '2 failed subscriptions — view error details',
    );
    expect(
      Array.from(detailsEl!.querySelectorAll('li')).map((li) =>
        li.textContent?.trim(),
      ),
    ).toEqual(partialResult.errors);
  });

  it('reconciles multi-feed onboarding subscriptions with a full-backup OPML import across Step 1 and Step 2', async () => {
    const dom = installLinkedomDom();
    cleanupFns.push(() => dom.restore());
    const mod = await ensureBundleLoaded();

    // Seed two feeds added during multi-feed onboarding (or server load) before OPML backup import
    mocks.pageData = {
      userId: 'admin',
      feedCategories: ['Engineering', 'News'],
      feeds: [
        {
          id: 'feed-alpha',
          title: 'Alpha Engineering',
          url: 'https://alpha.example/rss',
          category: 'Engineering',
        },
        {
          id: 'feed-beta',
          title: 'Beta Daily',
          url: 'https://beta.example/atom.xml',
          category: 'News',
        },
      ],
    };

    // Stub GET /api/feeds to return post-backup server state:
    // - feed-alpha was top-level in full FMM backup -> category cleared to '' (Unsorted) & title updated
    // - feed-beta stayed in News (unchanged)
    // - feed-gamma was added in Ops
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        feeds: [
          {
            id: 'feed-alpha',
            title: 'Alpha Restored Top-Level',
            url: 'https://alpha.example/rss',
            category: '',
          },
          {
            id: 'feed-beta',
            title: 'Beta Daily',
            url: 'https://beta.example/atom.xml',
            category: 'News',
          },
          {
            id: 'feed-gamma',
            title: 'Gamma Ops',
            url: 'https://gamma.example/feed.xml',
            category: 'Ops',
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const instance = mod.mount(mod.OnboardingPage, {
      target: dom.target,
    });
    cleanupFns.push(() => mod.unmount(instance));
    await flushUi(mod);

    // Step 1 initially shows the 2 multi-feed onboarding subscriptions and Continue (2)
    expect(dom.target.textContent).toContain('Added feeds (2)');
    expect(dom.target.textContent).toContain('Alpha Engineering');
    expect(dom.target.textContent).toContain('Engineering');
    expect(dom.target.textContent).toContain('Continue (2)');

    const importBtn = Array.from(dom.target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import OPML',
    );
    expect(importBtn).toBeDefined();
    importBtn!.click();
    await flushUi(mod);

    const pickerOpts = mocks.openOpmlImportPicker.mock.calls[0]?.[0] as {
      onStart?: () => void;
      onSuccess?: (res: OpmlImportResult) => Promise<void>;
    };
    const backupResult: OpmlImportResult = {
      imported: 2,
      added: 1,
      updated: 1,
      unchanged: 1,
      errors: [],
      updatedFeeds: [
        {
          id: 'feed-alpha',
          enabled: true,
          title: 'Alpha Restored Top-Level',
          openMode: null,
        },
      ],
    };

    pickerOpts.onStart?.();
    await pickerOpts.onSuccess?.(backupResult);
    await flushUi(mod);

    expect(mocks.reconcileOpmlOfflineCache).toHaveBeenCalledWith(
      'admin',
      backupResult,
    );
    expect(fetchMock).toHaveBeenCalledWith('/api/feeds');

    // Step 2 shows total 3 feeds + structured OPML summary
    const normalizedStep2Text =
      dom.target.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(normalizedStep2Text).toContain('Step 2 of 2');
    expect(normalizedStep2Text).toContain('3 feeds added so far.');
    expect(normalizedStep2Text).toContain('1 added');
    expect(normalizedStep2Text).toContain('1 updated');
    expect(normalizedStep2Text).toContain('1 unchanged');
    expect(normalizedStep2Text).toContain('0 failed');

    // Navigating Back to Step 1 reflects merged list with Alpha's cleared category removed and Gamma added
    const backBtn = Array.from(dom.target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Back',
    );
    expect(backBtn).toBeDefined();
    backBtn!.click();
    await flushUi(mod);

    expect(dom.target.textContent).toContain('Step 1 of 2');
    expect(dom.target.textContent).toContain('Added feeds (3)');
    expect(dom.target.textContent).toContain('Continue (3)');
    const addedSection = dom.target.querySelector(
      'section[aria-labelledby="onboarding-added-feeds-heading"]',
    );
    const addedHeading = addedSection?.querySelector(
      'h2#onboarding-added-feeds-heading',
    );
    const addedList = addedSection?.querySelector('ul');
    expect(addedHeading?.textContent?.trim()).toBe('Added feeds (3)');
    expect(addedList?.getAttribute('tabindex')).toBe('0');
    expect(addedList?.getAttribute('aria-labelledby')).toBe(
      'onboarding-added-feeds-heading',
    );
    expect(addedSection?.textContent).toContain('Alpha Restored Top-Level');
    expect(addedSection?.textContent).not.toContain('Engineering');
    expect(addedSection?.textContent).toContain('Beta Daily');
    expect(addedSection?.textContent).toContain('News');
    expect(addedSection?.textContent).toContain('Gamma Ops');
    expect(addedSection?.textContent).toContain('Ops');

    // Verify refresh failure resilience: if GET /api/feeds rejects on a subsequent partial OPML import, existing addedFeeds remain intact while summary + error disclosure update
    fetchMock.mockRejectedValueOnce(new Error('Network offline'));
    const importBtnAgain = Array.from(
      dom.target.querySelectorAll('button'),
    ).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import OPML',
    );
    importBtnAgain!.click();
    await flushUi(mod);

    const secondPickerOpts = mocks.openOpmlImportPicker.mock.calls[1]?.[0] as {
      onStart?: () => void;
      onSuccess?: (res: OpmlImportResult) => Promise<void>;
    };
    const partialOnOfflineRefresh: OpmlImportResult = {
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 3,
      errors: [
        'Error importing https://example.com/private.xml: URLs with embedded credentials are not supported',
      ],
    };
    secondPickerOpts.onStart?.();
    await secondPickerOpts.onSuccess?.(partialOnOfflineRefresh);
    await flushUi(mod);

    const step2AfterRefreshError =
      dom.target.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(step2AfterRefreshError).toContain('Step 2 of 2');
    expect(step2AfterRefreshError).toContain('3 feeds added so far.');
    expect(step2AfterRefreshError).toContain('1 added');
    expect(step2AfterRefreshError).toContain('3 unchanged');
    expect(step2AfterRefreshError).toContain('1 failed');
    expect(dom.target.querySelector('details')?.textContent).toContain(
      'URLs with embedded credentials are not supported',
    );

    // Navigating Back and running a no-op (unchanged > 0) OPML import refreshes server feeds on Step 1 without auto-advancing
    const backBtnAgain = Array.from(dom.target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Back',
    );
    backBtnAgain!.click();
    await flushUi(mod);

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feeds: [
          {
            id: 'feed-alpha',
            title: 'Alpha Restored Top-Level',
            url: 'https://alpha.example/rss',
            category: '',
          },
          {
            id: 'feed-beta',
            title: 'Beta Daily',
            url: 'https://beta.example/atom.xml',
            category: 'News',
          },
          {
            id: 'feed-gamma',
            title: 'Gamma Ops',
            url: 'https://gamma.example/feed.xml',
            category: 'Ops',
          },
          {
            id: 'feed-delta',
            title: 'Delta Synced',
            url: 'https://delta.example/rss',
            category: 'Infra',
          },
        ],
      }),
    });

    const importBtnThird = Array.from(
      dom.target.querySelectorAll('button'),
    ).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import OPML',
    );
    importBtnThird!.click();
    await flushUi(mod);
    const thirdPickerOpts = mocks.openOpmlImportPicker.mock.calls[2]?.[0] as {
      onStart?: () => void;
      onSuccess?: (res: OpmlImportResult) => Promise<void>;
    };
    thirdPickerOpts.onStart?.();
    await thirdPickerOpts.onSuccess?.({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 4,
      errors: [],
    });
    await flushUi(mod);
    expect(dom.target.textContent).toContain('Step 1 of 2');
    expect(dom.target.textContent).toContain('Added feeds (4)');
    expect(dom.target.textContent).toContain('Continue (4)');

    // Inline remote OPML URL form on /onboarding submits trimmed URL via importOpmlUrl
    const onboardingUrlInput = dom.document.getElementById(
      'onboarding-remote-opml-url',
    ) as HTMLInputElement | null;
    expect(onboardingUrlInput).not.toBeNull();
    onboardingUrlInput!.value = 'https://remote.example/onboarding.opml';
    onboardingUrlInput!.dispatchEvent(
      new dom.document.defaultView!.Event('input', { bubbles: true }),
    );
    await flushUi(mod);

    const onboardingForm = onboardingUrlInput!.closest('form');
    expect(onboardingForm).not.toBeNull();
    onboardingForm!.dispatchEvent(
      new dom.document.defaultView!.Event('submit', {
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushUi(mod);
    expect(mocks.importOpmlUrl).toHaveBeenCalledWith(
      'https://remote.example/onboarding.opml',
      expect.any(Object),
    );
  });

  it('submits inline remote OPML URLs from /settings Data and privacy section', async () => {
    const dom = installLinkedomDom();
    cleanupFns.push(() => dom.restore());

    const mod = (await import(
      pathToFileURL(bundlePath).href
    )) as ViewsBundleModule;
    bundleMod = mod;
    const instance = mod.mount(mod.SettingsPage, {
      target: dom.target,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 30,
          articleOpenMode: 'inline',
          hideOnOpen: false,
          rankingProvider: 'jev',
          rankingProviderConfigured: { jev: true, subq: false },
        },
        form: null,
      },
    });
    cleanupFns.push(() => mod.unmount(instance));
    await mod.tick();
    mod.flushSync();

    const settingsUrlInput = dom.document.getElementById(
      'settings-remote-opml-url',
    ) as HTMLInputElement | null;
    expect(settingsUrlInput).not.toBeNull();
    settingsUrlInput!.value = 'https://remote.example/settings-feeds.opml';
    settingsUrlInput!.dispatchEvent(
      new dom.document.defaultView!.Event('input', { bubbles: true }),
    );
    await mod.tick();
    mod.flushSync();

    const settingsForm = settingsUrlInput!.closest('form');
    expect(settingsForm).not.toBeNull();
    settingsForm!.dispatchEvent(
      new dom.document.defaultView!.Event('submit', {
        bubbles: true,
        cancelable: true,
      }),
    );
    await mod.tick();
    mod.flushSync();

    expect(mocks.importOpmlUrlWithToasts).toHaveBeenCalledWith(
      'https://remote.example/settings-feeds.opml',
      expect.objectContaining({ userScope: 'admin' }),
    );
  });
});
