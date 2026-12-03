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
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  createEmptyDigest,
  type DigestArticle,
  type WeeklyDigestResult,
} from '#lib/digest-types.ts';

interface ClientBundleModule {
  mount: (
    component: unknown,
    options: { target: Element; props?: Record<string, unknown> },
  ) => Record<string, unknown>;
  unmount: (component: Record<string, unknown>) => Promise<void> | void;
  flushSync: (fn?: () => void) => void;
  Page: unknown;
}

type DigestPageTestMocks = {
  cacheDigest: ReturnType<typeof vi.fn>;
  cacheArticles: ReturnType<typeof vi.fn>;
  getCachedDigests: ReturnType<typeof vi.fn>;
  getCachedArticles: ReturnType<typeof vi.fn>;
  applyMutationToCachedArticle: ReturnType<typeof vi.fn>;
  enqueueOfflineMutation: ReturnType<typeof vi.fn>;
  syncFeeds: ReturnType<typeof vi.fn>;
  addToast: ReturnType<typeof vi.fn>;
  goto: ReturnType<typeof vi.fn>;
};

declare global {
  var __digestPageTestMocks: DigestPageTestMocks | undefined;
  var __digestPageTestUrl: URL | undefined;
}

const GLOBAL_DOM_KEYS = [
  'window',
  'document',
  'Element',
  'HTMLElement',
  'HTMLSelectElement',
  'HTMLOptionElement',
  'HTMLInputElement',
  'HTMLAnchorElement',
  'HTMLMediaElement',
  'SVGElement',
  'Node',
  'Text',
  'Comment',
  'DocumentFragment',
  'Event',
  'CustomEvent',
  'MutationObserver',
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
  let activeEl: Element | null = null;
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get() {
      if (
        activeEl &&
        activeEl.isConnected !== false &&
        activeEl.getAttribute('disabled') === null &&
        activeEl.getAttribute('hidden') === null
      ) {
        return activeEl;
      }
      return document.body;
    },
  });
  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };
  (
    window.HTMLElement.prototype as unknown as {
      focus?: (options?: FocusOptions) => void;
      blur?: () => void;
    }
  ).focus = function (this: Element) {
    if (
      this.isConnected === false ||
      this.getAttribute('disabled') !== null ||
      this.getAttribute('hidden') !== null
    ) {
      return;
    }
    setActiveElement(this);
  };
  (
    window.HTMLElement.prototype as unknown as {
      blur?: () => void;
    }
  ).blur = function (this: Element) {
    if (activeEl === this) setActiveElement(null);
  };
  const optionProto = (
    window as unknown as {
      HTMLOptionElement?: {
        prototype: {
          selected?: boolean;
          value?: string;
          getAttribute: (name: string) => string | null;
          setAttribute: (name: string, val: string) => void;
          removeAttribute: (name: string) => void;
          parentElement?: Element | null;
        };
      };
    }
  ).HTMLOptionElement?.prototype;
  if (optionProto) {
    Object.defineProperty(optionProto, 'selected', {
      configurable: true,
      get(this: NonNullable<typeof optionProto>) {
        return this.getAttribute('selected') !== null;
      },
      set(this: NonNullable<typeof optionProto>, flag: boolean) {
        const selectEl = this.parentElement;
        if (flag && selectEl?.tagName === 'SELECT') {
          for (const sibling of selectEl.querySelectorAll('option')) {
            if (sibling !== (this as unknown as Element)) {
              sibling.removeAttribute('selected');
            }
          }
        }
        if (flag) this.setAttribute('selected', '');
        else this.removeAttribute('selected');
      },
    });
  }

  const selectProto = (
    window as unknown as {
      HTMLSelectElement?: {
        prototype: {
          options?: HTMLOptionElement[];
          selectedOptions?: HTMLOptionElement[];
          selectedIndex?: number;
          value?: string;
          querySelector: (sel: string) => HTMLOptionElement | null;
          querySelectorAll: (sel: string) => Iterable<HTMLOptionElement>;
        };
      };
    }
  ).HTMLSelectElement?.prototype;
  if (selectProto) {
    const origSelectQuerySelector = selectProto.querySelector;
    const origSelectQuerySelectorAll = selectProto.querySelectorAll;
    selectProto.querySelector = function (
      this: NonNullable<typeof selectProto>,
      sel: string,
    ) {
      return origSelectQuerySelector.call(
        this,
        sel === ':checked' ? 'option[selected]' : sel,
      );
    };
    selectProto.querySelectorAll = function (
      this: NonNullable<typeof selectProto>,
      sel: string,
    ) {
      return origSelectQuerySelectorAll.call(
        this,
        sel === ':checked' ? 'option[selected]' : sel,
      );
    };
    Object.defineProperty(selectProto, 'options', {
      configurable: true,
      get(this: NonNullable<typeof selectProto>) {
        return [...this.querySelectorAll('option')];
      },
    });
    Object.defineProperty(selectProto, 'selectedOptions', {
      configurable: true,
      get(this: NonNullable<typeof selectProto>) {
        return [...this.querySelectorAll('option')].filter(
          (opt) => opt.getAttribute('selected') !== null,
        );
      },
    });
    Object.defineProperty(selectProto, 'selectedIndex', {
      configurable: true,
      get(this: NonNullable<typeof selectProto>) {
        const opts = [...this.querySelectorAll('option')];
        return opts.findIndex((opt) => opt.getAttribute('selected') !== null);
      },
      set(this: NonNullable<typeof selectProto>, index: number) {
        const opts = [...this.querySelectorAll('option')];
        opts.forEach((opt, idx) => {
          if (idx === index) opt.setAttribute('selected', '');
          else opt.removeAttribute('selected');
        });
      },
    });
    Object.defineProperty(selectProto, 'value', {
      configurable: true,
      get(this: NonNullable<typeof selectProto>) {
        const opts = [...this.querySelectorAll('option')];
        const selected = opts.find(
          (opt) => opt.getAttribute('selected') !== null,
        );
        return selected ? (selected.getAttribute('value') ?? '') : '';
      },
      set(this: NonNullable<typeof selectProto>, nextVal: string) {
        const target = String(nextVal);
        const opts = [...this.querySelectorAll('option')];
        let matched = false;
        for (const opt of opts) {
          if (!matched && (opt.getAttribute('value') ?? '') === target) {
            opt.setAttribute('selected', '');
            matched = true;
          } else {
            opt.removeAttribute('selected');
          }
        }
      },
    });
  }

  Object.assign(globalThis, {
    window,
    document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLSelectElement: (window as unknown as { HTMLSelectElement?: unknown })
      .HTMLSelectElement,
    HTMLOptionElement: (window as unknown as { HTMLOptionElement?: unknown })
      .HTMLOptionElement,
    HTMLInputElement: (window as unknown as { HTMLInputElement?: unknown })
      .HTMLInputElement,
    HTMLAnchorElement: (window as unknown as { HTMLAnchorElement?: unknown })
      .HTMLAnchorElement,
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
    MutationObserver:
      (window as unknown as { MutationObserver?: unknown }).MutationObserver ??
      class MutationObserver {
        observe() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      },
    getComputedStyle: computedStyleStub,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  });

  const target = document.getElementById('app') as unknown as HTMLElement;

  return {
    document: document as unknown as Document,
    Event: Event as unknown as typeof globalThis.Event,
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

function normalizedBodyText(doc: Document): string {
  return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function selectWindowOption(
  doc: Document,
  EventCtor: typeof globalThis.Event,
  optionLabel: string,
): void {
  const select = doc.querySelector('#briefing-window') as HTMLSelectElement;
  const options = Array.from(
    select.querySelectorAll('option'),
  ) as HTMLOptionElement[];
  for (const opt of options) {
    opt.selected = opt.textContent?.trim() === optionLabel;
  }
  select.dispatchEvent(new EventCtor('change', { bubbles: true }));
}

function getSelectedWindowLabel(doc: Document): string | undefined {
  const select = doc.querySelector('#briefing-window') as HTMLSelectElement;
  const options = Array.from(
    select?.querySelectorAll('option') ?? [],
  ) as HTMLOptionElement[];
  return options.find((opt) => opt.selected)?.textContent?.trim();
}

function buildArticles(count: number, prefix: string): DigestArticle[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-article-${index + 1}`,
    feed_id: 'feed-1',
    url: `https://example.com/${prefix}/${index + 1}`,
    title: `${prefix.toUpperCase()} Story ${index + 1}`,
    feed_title: 'Systems Weekly',
    published_at: 1_700_000_000_000 - index * 60_000,
    fetched_at: 1_700_000_000_000 - index * 60_000,
    read: 0,
    saved: 0,
    hidden: 0,
  }));
}

function buildDigestFixture(options: {
  windowDays: number;
  headline: string;
  articleCount: number;
  generatedAt?: number;
}): WeeklyDigestResult {
  const generatedAt = options.generatedAt ?? 1_700_000_000_000;
  const allArticles = buildArticles(
    options.articleCount,
    `w${options.windowDays}`,
  );
  return {
    ...createEmptyDigest(generatedAt),
    headline: options.headline,
    summary: `${options.headline} summary.`,
    windowDays: options.windowDays,
    generatedAt,
    totalArticles: allArticles.length,
    totalFeeds: 1,
    unreadArticles: allArticles.length,
    aiEnabled: true,
    aiGenerated: true,
    synthesisStatus: 'ai',
    activeFeeds: [
      { feedId: 'feed-1', title: 'Systems Weekly', count: allArticles.length },
    ],
    allArticles,
    deduplicatedArticles: allArticles.length,
    inclusionCounts: {
      windowArticles: allArticles.length,
      eligibleArticles: allArticles.length,
      excludedArticles: 0,
      excludedThumbsDown: 0,
      excludedRejected: 0,
      excludedHiddenUnread: 0,
      visibleUnread: allArticles.length,
      hiddenRead: 0,
      read: 0,
      unread: allArticles.length,
      saved: 0,
      duplicateArticles: 0,
      deduplicatedArticles: allArticles.length,
    },
    briefing: {
      headline: options.headline,
      summary: `${options.headline} summary.`,
      topSignal: allArticles[0]
        ? [
            {
              article: allArticles[0],
              reason: 'Lead story.',
              status: 'new',
              sourceCount: 1,
              relatedArticleIds: [allArticles[0].id],
            },
          ]
        : [],
      worthYourTime: [],
      whatChanged: [],
      uncertainty: [],
    },
  };
}

describe('/digest page pagination, window tracking, refresh coalescing, and offline fallback', () => {
  let tempDir = '';
  let bundlePath = '';
  const cleanupFns: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'fmm-digest-page-test-'));
    bundlePath = join(tempDir, 'digest-page-bundle.mjs');
    const pagePath = resolve(process.cwd(), 'src/routes/digest/+page.svelte');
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
          name: 'digest-page-mocks',
          setup(builder) {
            builder.onResolve({ filter: /^\$app\/state$/ }, () => ({
              path: 'virtual:app-state',
              namespace: 'digest-test-mocks',
            }));
            builder.onResolve({ filter: /^\$app\/navigation$/ }, () => ({
              path: 'virtual:app-navigation',
              namespace: 'digest-test-mocks',
            }));
            builder.onResolve(
              {
                filter:
                  /^#lib\/(?:offline\/index\.ts|feeds\.ts|stores\/toast\.svelte\.ts)$/,
              },
              (args) => ({
                path: args.path,
                namespace: 'digest-test-mocks',
              }),
            );
            builder.onLoad(
              { filter: /.*/, namespace: 'digest-test-mocks' },
              (args) => {
                if (args.path === 'virtual:app-state') {
                  return {
                    contents: `
                      export const page = {
                        data: { userId: 'user-digest-test' },
                        get url() {
                          return globalThis.__digestPageTestUrl ?? new URL('http://localhost/digest');
                        },
                      };
                    `,
                    loader: 'ts',
                  };
                }
                if (args.path === 'virtual:app-navigation') {
                  return {
                    contents: `
                      export const goto = (...args) =>
                        globalThis.__digestPageTestMocks.goto(...args);
                      export const afterNavigate = () => {};
                      export const invalidate = async () => {};
                    `,
                    loader: 'ts',
                  };
                }
                if (args.path === '#lib/offline/index.ts') {
                  return {
                    contents: `
                      export const cacheDigest = (...args) =>
                        globalThis.__digestPageTestMocks.cacheDigest(...args);
                      export const cacheArticles = (...args) =>
                        globalThis.__digestPageTestMocks.cacheArticles(...args);
                      export const getCachedDigests = (...args) =>
                        globalThis.__digestPageTestMocks.getCachedDigests(...args);
                      export const getCachedArticles = (...args) =>
                        globalThis.__digestPageTestMocks.getCachedArticles(...args);
                      export const applyMutationToCachedArticle = (...args) =>
                        globalThis.__digestPageTestMocks.applyMutationToCachedArticle(...args);
                      export const enqueueOfflineMutation = (...args) =>
                        globalThis.__digestPageTestMocks.enqueueOfflineMutation(...args);
                    `,
                    loader: 'ts',
                  };
                }
                if (args.path === '#lib/feeds.ts') {
                  return {
                    contents: `
                      export const syncFeeds = (...args) =>
                        globalThis.__digestPageTestMocks.syncFeeds(...args);
                    `,
                    loader: 'ts',
                  };
                }
                return {
                  contents: `
                    export const addToast = (...args) =>
                      globalThis.__digestPageTestMocks.addToast(...args);
                  `,
                  loader: 'ts',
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
                contents: compiled.js.code,
                loader: 'js',
              };
            });
          },
        },
      ],
    });

    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8');
  });

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    globalThis.__digestPageTestMocks = undefined;
    globalThis.__digestPageTestUrl = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function mountDigestPage(
    fetchImpl: (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>,
    mockOverrides: Partial<DigestPageTestMocks> = {},
    mountOptions: { url?: string; props?: Record<string, unknown> } = {},
  ) {
    const dom = installLinkedomDom();
    cleanupFns.push(() => dom.restore());
    globalThis.__digestPageTestUrl = new URL(
      mountOptions.url ?? 'http://localhost/digest',
    );

    const mocks: DigestPageTestMocks = {
      cacheDigest: vi.fn(async () => undefined),
      cacheArticles: vi.fn(async () => undefined),
      getCachedDigests: vi.fn(async () => []),
      getCachedArticles: vi.fn(async () => []),
      applyMutationToCachedArticle: vi.fn(async () => undefined),
      enqueueOfflineMutation: vi.fn(async () => undefined),
      syncFeeds: vi.fn(async () => undefined),
      addToast: vi.fn(),
      goto: vi.fn(async () => undefined),
      ...mockOverrides,
    };
    globalThis.__digestPageTestMocks = mocks;

    const fetchMock = vi.fn(fetchImpl);
    vi.stubGlobal('fetch', fetchMock);

    const mod = (await import(
      `${pathToFileURL(bundlePath).href}?t=${Date.now()}-${Math.random()}`
    )) as ClientBundleModule;

    const instance = mod.mount(mod.Page, {
      target: dom.target,
      ...(mountOptions.props ? { props: mountOptions.props } : {}),
    });
    let unmounted = false;
    const unmountPage = async () => {
      if (unmounted) return;
      unmounted = true;
      await mod.unmount(instance);
    };
    cleanupFns.push(unmountPage);
    mod.flushSync();

    return {
      ...dom,
      mod,
      instance,
      unmountPage,
      mocks,
      fetchMock,
    };
  }

  it('paginates included stories, preserves same-window refresh flights, resets pagination on refresh, and caches updated briefings', async () => {
    let refreshResolvers: Array<(res: Response) => void> = [];
    const refreshSignals: AbortSignal[] = [];

    const initialDigest = buildDigestFixture({
      windowDays: 7,
      headline: 'Initial 7-day briefing',
      articleCount: 75,
      generatedAt: 1_700_000_001_000,
    });
    const refreshedDigest = buildDigestFixture({
      windowDays: 7,
      headline: 'Refreshed 7-day briefing',
      articleCount: 75,
      generatedAt: 1_700_000_002_000,
    });

    const ctx = await mountDigestPage((input, init) => {
      const url = String(input);
      if (url.includes('refresh=1')) {
        if (init?.signal) refreshSignals.push(init.signal);
        return new Promise<Response>((resolve) => {
          refreshResolvers.push(resolve);
        });
      }
      return Promise.resolve(Response.json(initialDigest));
    });

    await vi.waitFor(() => {
      expect(ctx.document.querySelector('h1')?.textContent?.trim()).toBe(
        'Initial 7-day briefing',
      );
    });

    expect(ctx.mocks.cacheDigest).toHaveBeenCalledTimes(1);
    expect(ctx.mocks.cacheDigest).toHaveBeenLastCalledWith(
      'user-digest-test',
      expect.objectContaining({
        id: 'briefing-7',
        generatedAt: 1_700_000_001_000,
      }),
    );

    const browseButton = Array.from(
      ctx.document.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.includes('Browse 75'));
    expect(browseButton).toBeDefined();
    browseButton?.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();

    expect(normalizedBodyText(ctx.document)).toContain(
      'Showing 60 of 75 stories',
    );
    const showMoreButton = Array.from(
      ctx.document.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.includes('Show 15 more'));
    expect(showMoreButton).toBeDefined();
    showMoreButton?.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();

    // All 75 included stories are now visible on page 2
    expect(normalizedBodyText(ctx.document)).not.toContain(
      'Showing 60 of 75 stories',
    );
    expect(normalizedBodyText(ctx.document)).toContain('W7 Story 75');

    // Clicking Refresh sets aria-disabled="true" (without native disabled) and blocks duplicate clicks while in-flight
    const refreshButton = ctx.document.querySelector(
      'button[aria-label="Refresh briefing"]',
    ) as HTMLButtonElement;
    expect(refreshButton).not.toBeNull();
    refreshButton.focus();
    refreshButton.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();
    expect(refreshButton.getAttribute('aria-disabled')).toBe('true');
    expect(refreshButton.hasAttribute('disabled')).toBe(false);
    expect(ctx.document.activeElement).toBe(refreshButton);
    refreshButton.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();

    expect(refreshSignals).toHaveLength(1);
    expect(refreshSignals[0].aborted).toBe(false);

    for (const resolveRefresh of refreshResolvers) {
      resolveRefresh(Response.json(refreshedDigest));
    }
    refreshResolvers = [];

    await vi.waitFor(() => {
      expect(ctx.document.querySelector('h1')?.textContent?.trim()).toBe(
        'Refreshed 7-day briefing',
      );
    });
    ctx.mod.flushSync();
    expect(ctx.document.activeElement).toBe(refreshButton);

    // Included pagination resets back to page 1 (60 stories) and new briefing is cached
    expect(normalizedBodyText(ctx.document)).toContain(
      'Showing 60 of 75 stories',
    );
    expect(ctx.mocks.cacheDigest).toHaveBeenCalledWith(
      'user-digest-test',
      expect.objectContaining({
        id: 'briefing-7',
        generatedAt: 1_700_000_002_000,
      }),
    );
  });

  it('aborts stale-window requests, ignores stale responses or other-window fallbacks, and restores matching-window offline caches on retry', async () => {
    const initialSevenDay = buildDigestFixture({
      windowDays: 7,
      headline: 'Seven-day live briefing',
      articleCount: 65,
      generatedAt: 1_700_000_010_000,
    });
    const staleSevenDayRefresh = buildDigestFixture({
      windowDays: 7,
      headline: 'Stale seven-day refresh that must be ignored',
      articleCount: 65,
      generatedAt: 1_700_000_020_000,
    });
    const cachedSevenDayEntry = {
      id: 'briefing-7-1700000010000',
      generatedAt: 1_700_000_010_000,
      payload: initialSevenDay,
    };

    let staleRefreshSignal: AbortSignal | undefined;
    let unmountRefreshSignal: AbortSignal | undefined;
    let resolveStaleSevenRefresh!: (res: Response) => void;
    let rejectFirstThirtyLoad!: (err: Error) => void;
    let thirtyAttempt = 0;

    const getCachedDigests = vi.fn(async () => [cachedSevenDayEntry]);

    const ctx = await mountDigestPage(
      (input, init) => {
        const url = String(input);
        if (url.includes('days=7') && url.includes('refresh=1')) {
          staleRefreshSignal = init?.signal ?? undefined;
          return new Promise<Response>((resolve) => {
            resolveStaleSevenRefresh = resolve;
          });
        }
        if (url.includes('days=30')) {
          thirtyAttempt += 1;
          if (thirtyAttempt === 1) {
            return new Promise<Response>((_resolve, reject) => {
              rejectFirstThirtyLoad = reject;
            });
          }
          if (thirtyAttempt === 2) {
            // Mismatched-window response (7d payload returned for a 30d request) must not change selectedDays
            return Promise.resolve(Response.json(staleSevenDayRefresh));
          }
          if (thirtyAttempt === 3) {
            return Promise.reject(new Error('Offline during 30-day retry'));
          }
          unmountRefreshSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(Response.json(initialSevenDay));
      },
      { getCachedDigests },
    );

    await vi.waitFor(() => {
      expect(ctx.document.querySelector('h1')?.textContent?.trim()).toBe(
        'Seven-day live briefing',
      );
    });

    // Expand included stories pagination to page 2 on the 7-day window
    const browseSevenButton = Array.from(
      ctx.document.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.includes('Browse 65'));
    browseSevenButton?.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();
    const showMoreSevenButton = Array.from(
      ctx.document.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.includes('Show 5 more'));
    showMoreSevenButton?.dispatchEvent(
      new ctx.Event('click', { bubbles: true }),
    );
    ctx.mod.flushSync();
    expect(normalizedBodyText(ctx.document)).toContain('W7 Story 65');

    // Start an in-flight 7-day refresh, then immediately switch window to 30 days
    const refreshButton = ctx.document.querySelector(
      'button[aria-label="Refresh briefing"]',
    ) as HTMLButtonElement;
    refreshButton.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();
    expect(staleRefreshSignal?.aborted).toBe(false);

    selectWindowOption(ctx.document, ctx.Event, 'Past 30 days');
    ctx.mod.flushSync();
    expect(ctx.mocks.goto).toHaveBeenCalledWith('/digest?days=30', {
      replace: true,
      reset: false,
      shallow: true,
    });

    // Switching windows aborts the stale 7-day request immediately
    expect(staleRefreshSignal?.aborted).toBe(true);

    // Even if the stale 7-day fetch resolves anyway, it must NOT overwrite selectedDays or headline
    resolveStaleSevenRefresh(Response.json(staleSevenDayRefresh));
    await Promise.resolve();
    await Promise.resolve();
    ctx.mod.flushSync();

    expect(getSelectedWindowLabel(ctx.document)).toBe('Past 30 days');
    expect(normalizedBodyText(ctx.document)).not.toContain(
      'Stale seven-day refresh that must be ignored',
    );

    // Now fail the 30-day fetch when NO offline cache is available yet:
    // must keep selectedDays at 30 and show Briefing unavailable
    getCachedDigests.mockResolvedValueOnce([]);
    rejectFirstThirtyLoad(new Error('Network offline for 30-day window'));

    await vi.waitFor(() => {
      expect(normalizedBodyText(ctx.document)).toContain(
        'Briefing unavailable',
      );
    });
    ctx.mod.flushSync();

    expect(getSelectedWindowLabel(ctx.document)).toBe('Past 30 days');
    expect(ctx.document.querySelector('[role="alert"]')?.textContent).toBe(
      'Network offline for 30-day window',
    );

    // Attempt 2: even if a response resolves with windowDays=7 on a 30-day retry, selectedDays stays 30
    const firstRetryButton = Array.from(
      ctx.document.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.trim() === 'Retry');
    firstRetryButton?.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    await vi.waitFor(() => {
      expect(ctx.document.querySelector('[role="alert"]')?.textContent).toBe(
        'Failed to load the briefing for the selected window.',
      );
    });
    ctx.mod.flushSync();
    expect(getSelectedWindowLabel(ctx.document)).toBe('Past 30 days');

    // Seed a matching 30-day legacy cached briefing (missing inclusionCounts) and click Retry
    const legacyThirtyDayPayload = {
      ...buildDigestFixture({
        windowDays: 30,
        headline: 'Recovered 30-day offline briefing',
        articleCount: 65,
        generatedAt: 1_700_000_030_000,
      }),
      briefing: undefined,
      inclusionCounts: undefined,
    };
    getCachedDigests.mockResolvedValueOnce([
      cachedSevenDayEntry,
      {
        id: 'briefing-30-1700000030000',
        generatedAt: 1_700_000_030_000,
        payload: legacyThirtyDayPayload as unknown as WeeklyDigestResult,
      },
    ]);

    const retryButton = Array.from(
      ctx.document.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.trim() === 'Retry');
    expect(retryButton).toBeDefined();
    retryButton?.dispatchEvent(new ctx.Event('click', { bubbles: true }));

    await vi.waitFor(() => {
      expect(ctx.document.querySelector('h1')?.textContent?.trim()).toBe(
        'Recovered 30-day offline briefing',
      );
    });
    ctx.mod.flushSync();

    expect(getSelectedWindowLabel(ctx.document)).toBe('Past 30 days');
    // Included-story pagination was reset to page 1 (60 of 65 stories) across window switch + offline fallback
    expect(normalizedBodyText(ctx.document)).toContain(
      'Showing 60 of 65 stories',
    );
    expect(normalizedBodyText(ctx.document)).not.toContain('W30 Story 65');

    // Start an in-flight 30-day refresh and verify unmounting /digest aborts it immediately
    const postRecoveryRefreshButton = ctx.document.querySelector(
      'button[aria-label="Refresh briefing"]',
    ) as HTMLButtonElement;
    postRecoveryRefreshButton.dispatchEvent(
      new ctx.Event('click', { bubbles: true }),
    );
    ctx.mod.flushSync();
    expect(unmountRefreshSignal?.aborted).toBe(false);

    await ctx.unmountPage();
    expect(unmountRefreshSignal?.aborted).toBe(true);
  });

  it('renders an explicit unavailable state for unknown or expired ?signature= without falling through to live generation until Return to live briefing is clicked', async () => {
    const liveDigest = buildDigestFixture({
      windowDays: 7,
      headline: 'Live 7-day briefing',
      articleCount: 5,
      generatedAt: 1_700_000_050_000,
    });

    const ctx = await mountDigestPage(
      async (input) => {
        const url = String(input);
        if (url.includes('signature=')) {
          return new Response(
            JSON.stringify({
              error: 'Saved briefing snapshot is no longer available.',
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify(liveDigest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      {},
      {
        url: 'http://localhost/digest?signature=expired-sig-99',
        props: {
          data: {
            snapshotUnavailable: true,
            unavailableSignature: 'expired-sig-99',
            unavailableError: 'Saved briefing snapshot is no longer available.',
          },
        },
      },
    );

    await vi.waitFor(() => {
      expect(ctx.document.querySelector('[role="alert"]')?.textContent).toBe(
        'Saved briefing snapshot is no longer available.',
      );
    });
    expect(ctx.fetchMock).not.toHaveBeenCalled();

    const returnBtn = Array.from(ctx.document.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Return to live briefing',
    );
    expect(returnBtn).toBeDefined();
    returnBtn?.dispatchEvent(new ctx.Event('click', { bubbles: true }));

    await vi.waitFor(() => {
      expect(ctx.document.querySelector('h1')?.textContent?.trim()).toBe(
        'Live 7-day briefing',
      );
    });
    expect(ctx.fetchMock).toHaveBeenCalledTimes(1);
    expect(String(ctx.fetchMock.mock.calls[0]?.[0])).toBe('/api/digest?days=7');
  });

  it('preselects Past 7 days on initial mount, shows cross-window offline provenance banner, reconciles bounded source counts and single cluster pills, preserves filters on Hide list, and revalidates filters across windows', async () => {
    let resolveInitialFetch!: (res: Response) => void;
    const sevenDayBounded = {
      ...buildDigestFixture({
        windowDays: 7,
        headline: 'Bounded 7-day offline briefing',
        articleCount: 4,
        generatedAt: 1_700_000_100_000,
      }),
      totalArticles: 90,
      totalFeeds: 3,
      activeFeeds: [
        { feedId: 'feed-1', title: 'Systems Weekly', count: 60 },
        { feedId: 'feed-2', title: 'Kernel Dispatch', count: 29 },
        { feedId: 'feed-empty', title: 'Dropped Tail Feed', count: 1 },
      ],
      allArticles: [
        {
          id: 'lead-1',
          feed_id: 'feed-1',
          feed_title: 'Systems Weekly',
          url: 'https://example.com/lead-1',
          title: 'Clustered Lead Story',
          published_at: 1_700_000_100_000,
          fetched_at: 1_700_000_100_000,
          read: 0,
          saved: 0,
          hidden: 0,
        },
        {
          id: 'tail-sibling-88',
          feed_id: 'feed-2',
          feed_title: 'Kernel Dispatch',
          url: 'https://example.com/tail-88',
          title: 'Retained Tail Cluster Sibling',
          published_at: 1_700_000_090_000,
          fetched_at: 1_700_000_090_000,
          read: 0,
          saved: 0,
          hidden: 0,
        },
      ],
      briefing: {
        headline: 'Bounded 7-day offline briefing',
        summary: 'Bounded offline summary.',
        topSignal: [
          {
            article: {
              id: 'lead-1',
              feed_id: 'feed-1',
              feed_title: 'Systems Weekly',
              url: 'https://example.com/lead-1',
              title: 'Clustered Lead Story',
              published_at: 1_700_000_100_000,
              fetched_at: 1_700_000_100_000,
              read: 0,
              saved: 0,
              hidden: 0,
            },
            reason: 'Covered across two feeds.',
            status: 'ongoing' as const,
            sourceCount: 2,
            relatedArticleIds: ['lead-1', 'tail-sibling-88'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      history: [
        {
          generatedAt: 1_700_000_050_000,
          windowDays: 1,
          totalArticles: 0,
          headline: 'Empty 1-day run that must stay hidden',
          aiGenerated: false,
          signature: 'sig-empty',
        },
        {
          generatedAt: 1_700_000_060_000,
          windowDays: 14,
          totalArticles: 12,
          headline: 'Saved 14-day snapshot',
          aiGenerated: true,
          signature: 'sig-14',
        },
      ],
    };

    const fourteenDayLive = buildDigestFixture({
      windowDays: 14,
      headline: 'Live 14-day briefing',
      articleCount: 3,
      generatedAt: 1_700_000_200_000,
    });

    const getCachedDigests = vi.fn(async () => [
      {
        id: 'briefing-7',
        generatedAt: 1_700_000_100_000,
        payload: sevenDayBounded,
      },
    ]);

    const ctx = await mountDigestPage(
      (input) => {
        const url = String(input);
        if (url.includes('days=30')) {
          return Promise.reject(new Error('Offline on 30d'));
        }
        if (url.includes('days=14')) {
          return Promise.resolve(Response.json(fourteenDayLive));
        }
        return new Promise<Response>((resolve) => {
          resolveInitialFetch = resolve;
        });
      },
      { getCachedDigests },
    );

    // #briefing-window is mounted immediately during initial loading with selectedIndex === 2 ("Past 7 days")
    const initialSelect = ctx.document.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    expect(initialSelect).not.toBeNull();
    expect(initialSelect.selectedIndex).toBe(2);
    expect(getSelectedWindowLabel(ctx.document)).toBe('Past 7 days');

    resolveInitialFetch(Response.json(sevenDayBounded));
    await vi.waitFor(() => {
      expect(ctx.document.querySelector('h1')?.textContent?.trim()).toBe(
        'Bounded 7-day offline briefing',
      );
    });
    ctx.mod.flushSync();

    // 0-story history entry is hidden while valid 14-day snapshot is rendered
    expect(normalizedBodyText(ctx.document)).not.toContain(
      'Empty 1-day run that must stay hidden',
    );
    expect(normalizedBodyText(ctx.document)).toContain('Saved 14-day snapshot');

    // Requesting 30-day window while offline falls back to cached 7-day window with explicit provenance banner
    selectWindowOption(ctx.document, ctx.Event, 'Past 30 days');
    await vi.waitFor(() => {
      expect(
        ctx.document.querySelector('[data-offline-banner]'),
      ).not.toBeNull();
    });
    ctx.mod.flushSync();

    const bannerText =
      ctx.document
        .querySelector('[data-offline-banner]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim() ?? '';
    expect(bannerText).toContain('Past 30 days');
    expect(bannerText).toContain('Past 7 days');
    expect(getSelectedWindowLabel(ctx.document)).toBe('Past 7 days');

    // Bounded Sources panel omits 0-story feed-empty and reconciles counts to retained allArticles (2 feeds, 1 each)
    expect(normalizedBodyText(ctx.document)).not.toContain('Dropped Tail Feed');
    expect(normalizedBodyText(ctx.document)).toContain('Browse 2');

    // Story card renders exactly 1 [data-cluster-filter] pill and clicking it reveals retained tail cluster sibling
    const clusterPills = ctx.document.querySelectorAll('[data-cluster-filter]');
    expect(clusterPills).toHaveLength(1);
    clusterPills[0]?.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();
    expect(normalizedBodyText(ctx.document)).toContain(
      'Retained Tail Cluster Sibling',
    );

    // Filter by Kernel Dispatch source and type a search query, then click Hide list -> filters remain active
    const kernelSourceBtn = Array.from(
      ctx.document.querySelectorAll('button'),
    ).find((btn) =>
      btn.getAttribute('aria-label')?.startsWith('Kernel Dispatch (1 stories'),
    );
    expect(kernelSourceBtn).toBeDefined();
    kernelSourceBtn?.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    const searchInput = ctx.document.querySelector(
      '#all-included-search',
    ) as HTMLInputElement;
    searchInput.value = 'Sibling';
    searchInput.dispatchEvent(new ctx.Event('input', { bubbles: true }));
    ctx.mod.flushSync();

    expect(
      ctx.document.querySelector('[data-filter-chip="source"]'),
    ).not.toBeNull();
    expect(
      ctx.document.querySelector('[data-filter-chip="query"]'),
    ).not.toBeNull();

    const hideListBtn = Array.from(
      ctx.document.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.trim() === 'Hide list');
    expect(hideListBtn).toBeDefined();
    hideListBtn?.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();

    // Chips remain mounted after Hide list so user can dismiss query chip individually or reopen list
    const queryChip = ctx.document.querySelector('[data-filter-chip="query"]');
    expect(queryChip).not.toBeNull();
    queryChip?.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();
    expect(ctx.document.querySelector('[data-filter-chip="query"]')).toBeNull();
    expect(
      ctx.document.querySelector('[data-filter-chip="source"]'),
    ).not.toBeNull();

    // Switching to live 14-day window (which only has feed-1, not feed-2) revalidates and clears stale feed-2 filter
    selectWindowOption(ctx.document, ctx.Event, 'Past 14 days');
    await vi.waitFor(() => {
      expect(ctx.document.querySelector('h1')?.textContent?.trim()).toBe(
        'Live 14-day briefing',
      );
    });
    ctx.mod.flushSync();
    expect(
      ctx.document.querySelector('[data-filter-chip="source"]'),
    ).toBeNull();
    expect(ctx.document.querySelector('[data-offline-banner]')).toBeNull();
  });

  it('preserves and restores keyboard focus across filter jumps, chip dismissals, Hide list, intermediate/final pagination, user tab-away, and Refresh/Retry error recovery', async () => {
    const baseFixture = buildDigestFixture({
      windowDays: 7,
      headline: 'Focus Restoration Briefing',
      articleCount: 135,
      generatedAt: 1_700_000_300_000,
    });
    baseFixture.briefing.topSignal = [
      {
        article: baseFixture.allArticles[0]!,
        reason: 'Clustered lead story.',
        status: 'ongoing',
        sourceCount: 2,
        relatedArticleIds: [
          baseFixture.allArticles[0]!.id,
          baseFixture.allArticles[1]!.id,
        ],
      },
    ];

    let refreshCount = 0;
    let resolveTabAwayRefresh!: (res: Response) => void;
    let rejectFailingRefresh!: (err: Error) => void;
    let rejectFailingRetry!: (err: Error) => void;
    let resolveRecoveringRetry!: (res: Response) => void;

    const ctx = await mountDigestPage((input) => {
      const url = String(input);
      if (url.includes('refresh=1')) {
        refreshCount += 1;
        if (refreshCount === 1) {
          return new Promise<Response>((resolve) => {
            resolveTabAwayRefresh = resolve;
          });
        }
        if (refreshCount === 2) {
          return new Promise<Response>((_resolve, reject) => {
            rejectFailingRefresh = reject;
          });
        }
        if (refreshCount === 3) {
          return new Promise<Response>((_resolve, reject) => {
            rejectFailingRetry = reject;
          });
        }
        return new Promise<Response>((resolve) => {
          resolveRecoveringRetry = resolve;
        });
      }
      return Promise.resolve(Response.json(baseFixture));
    });

    await vi.waitFor(() => {
      expect(ctx.document.querySelector('h1')?.textContent?.trim()).toBe(
        'Focus Restoration Briefing',
      );
    });
    ctx.mod.flushSync();

    // 1. Source filter button and cluster pill jump focus to <h2 id="all-included" tabindex="-1">
    const clusterPill = ctx.document.querySelector(
      '[data-cluster-filter]',
    ) as HTMLButtonElement;
    expect(clusterPill).not.toBeNull();
    clusterPill.focus();
    clusterPill.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    await vi.waitFor(() => {
      expect(ctx.document.activeElement?.id).toBe('all-included');
    });

    const sourceButton = Array.from(
      ctx.document.querySelectorAll('button'),
    ).find((btn) =>
      btn
        .getAttribute('aria-label')
        ?.startsWith('Systems Weekly (135 stories, filter included list)'),
    ) as HTMLButtonElement;
    expect(sourceButton).toBeDefined();
    sourceButton.focus();
    sourceButton.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    await vi.waitFor(() => {
      expect(ctx.document.activeElement?.id).toBe('all-included');
    });

    // 2. Dismissing one of two chips focuses Clear all; dismissing last filter focuses #all-included-search; Hide list keeps focus on toggle
    const searchInput = ctx.document.querySelector(
      '#all-included-search',
    ) as HTMLInputElement;
    searchInput.value = 'Story';
    searchInput.dispatchEvent(new ctx.Event('input', { bubbles: true }));
    ctx.mod.flushSync();

    const queryChip = ctx.document.querySelector(
      '[data-filter-chip="query"]',
    ) as HTMLButtonElement;
    queryChip.focus();
    queryChip.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    await vi.waitFor(() => {
      expect(
        ctx.document.activeElement?.hasAttribute('data-clear-all-filters'),
      ).toBe(true);
    });

    const clearAllBtn = ctx.document.querySelector(
      '[data-clear-all-filters]',
    ) as HTMLButtonElement;
    clearAllBtn.focus();
    clearAllBtn.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    await vi.waitFor(() => {
      expect(ctx.document.activeElement?.id).toBe('all-included-search');
    });

    const hideListBtn = Array.from(
      ctx.document.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.trim() === 'Hide list') as
      HTMLButtonElement | undefined;
    expect(hideListBtn).toBeDefined();
    hideListBtn!.focus();
    hideListBtn!.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();
    expect(ctx.document.activeElement).toBe(hideListBtn);
    expect(hideListBtn!.textContent?.trim()).toBe('Browse 135');

    // Reopen list and test PaginationControl intermediate (page 2 -> item 61) and final (page 3 -> item 121) focus restoration
    hideListBtn!.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();

    const firstShowMoreBtn = Array.from(
      ctx.document.querySelectorAll('button'),
    ).find((btn) =>
      btn.textContent?.includes('Show 60 more'),
    ) as HTMLButtonElement;
    expect(firstShowMoreBtn).toBeDefined();
    firstShowMoreBtn.focus();
    firstShowMoreBtn.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    await vi.waitFor(() => {
      expect(ctx.document.activeElement?.id).toBe(
        'digest-included-title-w7-article-61',
      );
    });

    const finalShowMoreBtn = Array.from(
      ctx.document.querySelectorAll('button'),
    ).find((btn) =>
      btn.textContent?.includes('Show 15 more'),
    ) as HTMLButtonElement;
    expect(finalShowMoreBtn).toBeDefined();
    finalShowMoreBtn.focus();
    finalShowMoreBtn.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    await vi.waitFor(() => {
      expect(ctx.document.activeElement?.id).toBe(
        'digest-included-title-w7-article-121',
      );
    });

    // 3. User tabbing away during an in-flight Refresh must NOT have focus stolen back on completion
    const refreshButton = ctx.document.querySelector(
      'button[aria-label="Refresh briefing"]',
    ) as HTMLButtonElement;
    const windowSelect = ctx.document.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    refreshButton.focus();
    refreshButton.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();
    expect(ctx.document.activeElement).toBe(refreshButton);

    windowSelect.focus();
    expect(ctx.document.activeElement).toBe(windowSelect);
    resolveTabAwayRefresh(Response.json(baseFixture));
    await vi.waitFor(() => {
      expect(refreshButton.getAttribute('aria-disabled')).toBe('false');
    });
    expect(ctx.document.activeElement).toBe(windowSelect);

    // 4. Refresh failure moves focus to Retry; failing Retry keeps focus on Retry; recovering Retry restores focus to Refresh
    refreshButton.focus();
    refreshButton.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();
    rejectFailingRefresh(new Error('Simulated network failure'));
    await vi.waitFor(() => {
      expect(ctx.document.activeElement?.textContent?.trim()).toBe('Retry');
    });

    const retryBtn1 = ctx.document.activeElement as HTMLButtonElement;
    retryBtn1.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();
    expect(ctx.document.activeElement).toBe(refreshButton);

    rejectFailingRetry(new Error('Still offline'));
    await vi.waitFor(() => {
      expect(ctx.document.activeElement?.textContent?.trim()).toBe('Retry');
    });

    const retryBtn2 = ctx.document.activeElement as HTMLButtonElement;
    retryBtn2.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    ctx.mod.flushSync();
    resolveRecoveringRetry(
      Response.json({
        ...baseFixture,
        headline: 'Recovered Briefing Focus',
        briefing: {
          ...baseFixture.briefing,
          headline: 'Recovered Briefing Focus',
        },
      }),
    );
    await vi.waitFor(() => {
      expect(ctx.document.querySelector('h1')?.textContent?.trim()).toBe(
        'Recovered Briefing Focus',
      );
    });
    await vi.waitFor(() => {
      expect(ctx.document.activeElement).toBe(refreshButton);
    });
  });
});
