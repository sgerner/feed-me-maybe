import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { parseHTML } from 'linkedom';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import PaginationControl from '#lib/components/PaginationControl.svelte';
import {
  EMPTY_DIGEST_INCLUSION_COUNTS,
  type DigestArticle,
  type WeeklyDigestResult,
  type WeeklyDigestStory,
} from '#lib/digest-types.ts';

interface ClientBundleModule {
  mount: (
    component: unknown,
    options: { target: Element; props?: Record<string, unknown> },
  ) => Record<string, unknown>;
  unmount: (component: Record<string, unknown>) => Promise<void> | void;
  flushSync: (fn?: () => void) => void;
  tick: () => Promise<void>;
  Page: unknown;
  PaginationControl: unknown;
}

type DigestTestMocks = {
  page: {
    url: URL;
    data: Record<string, unknown>;
  };
  syncFeeds: ReturnType<typeof vi.fn>;
  cacheDigest: ReturnType<typeof vi.fn>;
  getCachedArticles: ReturnType<typeof vi.fn>;
  getCachedDigests: ReturnType<typeof vi.fn>;
  addToast: ReturnType<typeof vi.fn>;
};

declare global {
  var __digestTestMocks: DigestTestMocks | undefined;
}

const GLOBAL_DOM_KEYS = [
  'window',
  'document',
  'navigator',
  'Element',
  'HTMLElement',
  'HTMLButtonElement',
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
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

function makeDigestArticles(count: number): DigestArticle[] {
  const now = 1_760_000_000_000;
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1;
    const feedIndex = ((index % 3) + 1) as 1 | 2 | 3;
    return {
      id: `art-${n}`,
      feed_id: `feed-${feedIndex}`,
      url: `https://example.com/articles/${n}`,
      title: `Included Story ${n}`,
      feed_title:
        feedIndex === 1
          ? 'Systems Journal'
          : feedIndex === 2
            ? 'Kernel Weekly'
            : 'Compiler Notes',
      published_at: now - n * 60_000,
      fetched_at: now - n * 30_000,
      read: index % 2 === 0 ? 0 : 1,
      saved: index === 0 ? 1 : 0,
      hidden: 0,
    };
  });
}

function makeDigestFixture(articleCount = 130): WeeklyDigestResult {
  const now = 1_760_000_000_000;
  const allArticles = makeDigestArticles(articleCount);
  const topStory: WeeklyDigestStory = {
    article: allArticles[0],
    reason: 'Covered across multiple engineering sources.',
    status: 'new',
    sourceCount: 3,
    relatedArticleIds: ['art-1', 'art-4', 'art-7'],
  };
  const secondStory: WeeklyDigestStory = {
    article: allArticles[1],
    reason: 'Deep dive on scheduler latency.',
    status: 'ongoing',
    sourceCount: 1,
    relatedArticleIds: ['art-2', 'art-5'],
  };

  const countForFeed = (feedId: string) =>
    allArticles.filter((article) => article.feed_id === feedId).length;

  return {
    headline: 'Systems & Runtime Briefing',
    summary: 'Key updates across systems, kernels, and compilers.',
    takeaways: ['Scheduler tail latency improved across benchmarks.'],
    themes: [
      {
        name: 'Runtime Performance',
        summary: ' improvements in memory and scheduling.',
        articles: allArticles.slice(0, 2),
      },
    ],
    topStories: [topStory],
    missedStories: [secondStory],
    activeFeeds: [
      {
        feedId: 'feed-1',
        title: 'Systems Journal',
        count: countForFeed('feed-1'),
      },
      {
        feedId: 'feed-2',
        title: 'Kernel Weekly',
        count: countForFeed('feed-2'),
      },
      {
        feedId: 'feed-3',
        title: 'Compiler Notes',
        count: countForFeed('feed-3'),
      },
    ],
    allArticles,
    totalArticles: allArticles.length,
    totalFeeds: 3,
    unreadArticles: Math.ceil(allArticles.length / 2),
    savedArticles: 1,
    windowStart: now - 7 * 86_400_000,
    windowEnd: now,
    generatedAt: now,
    cacheHit: false,
    aiEnabled: false,
    aiGenerated: false,
    synthesisStatus: 'heuristic',
    windowDays: 7,
    totalPages: Math.max(1, Math.ceil(allArticles.length / 60)),
    limit: 60,
    briefing: {
      headline: 'Systems & Runtime Briefing',
      summary: 'Key updates across systems, kernels, and compilers.',
      topSignal: [topStory],
      worthYourTime: [secondStory],
      whatChanged: [],
      uncertainty: [],
    },
    inclusionCounts: {
      ...EMPTY_DIGEST_INCLUSION_COUNTS,
      windowArticles: allArticles.length,
      eligibleArticles: allArticles.length,
      visibleUnread: Math.ceil(allArticles.length / 2),
      read: Math.floor(allArticles.length / 2),
      unread: Math.ceil(allArticles.length / 2),
      saved: 1,
      duplicateArticles: 2,
      deduplicatedArticles: Math.max(0, allArticles.length - 2),
    },
    history: [],
    deduplicatedArticles: Math.max(0, allArticles.length - 2),
  };
}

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
  const focusCalls: Array<{ element: Element; options?: FocusOptions }> = [];
  const scrollCalls: Array<{
    element: Element;
    options?: ScrollIntoViewOptions | boolean;
  }> = [];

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

  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get() {
      if (!activeEl || !activeEl.isConnected) {
        return document.body;
      }
      const maybeDisabled =
        (activeEl as unknown as { disabled?: boolean }).disabled === true ||
        activeEl.hasAttribute?.('disabled');
      if (maybeDisabled) {
        return document.body;
      }
      return activeEl;
    },
  });

  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };

  window.HTMLElement.prototype.focus = function (
    this: HTMLElement,
    options?: FocusOptions,
  ) {
    const isDisabled =
      (this as unknown as { disabled?: boolean }).disabled === true ||
      this.hasAttribute('disabled');
    if (isDisabled || !this.isConnected) return;
    setActiveElement(this);
    focusCalls.push({ element: this, options });
  };

  window.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (activeEl === this) {
      setActiveElement(document.body);
    }
  };

  if (window.HTMLSelectElement) {
    const selectProto = window.HTMLSelectElement.prototype;
    const selectValueDesc = Object.getOwnPropertyDescriptor(
      selectProto,
      'value',
    );
    if (!selectValueDesc?.set) {
      Object.defineProperty(selectProto, 'value', {
        configurable: true,
        get(this: HTMLSelectElement) {
          const selected =
            this.querySelector('option[selected]') ??
            this.querySelector('option');
          return selected?.getAttribute('value') ?? selected?.textContent ?? '';
        },
        set(this: HTMLSelectElement, nextValue: unknown) {
          const str = String(nextValue ?? '');
          for (const opt of Array.from(this.querySelectorAll('option'))) {
            const optVal = opt.getAttribute('value') ?? opt.textContent ?? '';
            if (optVal === str) {
              opt.setAttribute('selected', '');
            } else {
              opt.removeAttribute('selected');
            }
          }
        },
      });
    }
  }

  (
    window.Element.prototype as unknown as {
      scrollIntoView?: (options?: ScrollIntoViewOptions | boolean) => void;
      animate?: () => {
        cancel: () => void;
        finish: () => void;
        onfinish: null;
        finished: Promise<void>;
      };
    }
  ).scrollIntoView = function (
    this: Element,
    options?: ScrollIntoViewOptions | boolean,
  ) {
    scrollCalls.push({ element: this, options });
  };

  (
    window.Element.prototype as unknown as {
      animate?: () => {
        cancel: () => void;
        finish: () => void;
        onfinish: null;
        finished: Promise<void>;
      };
    }
  ).animate ??= () => ({
    cancel() {},
    finish() {},
    onfinish: null,
    finished: Promise.resolve(),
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

  const computedStyleStub = () => ({
    getPropertyValue: () => '',
    opacity: '1',
    transform: 'none',
  });
  (
    window as unknown as { getComputedStyle: typeof computedStyleStub }
  ).getComputedStyle = computedStyleStub;

  const globalsToStub: Record<string, unknown> = {
    window,
    document,
    navigator: window.navigator ?? { userAgent: 'node', onLine: true },
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement ?? window.HTMLElement,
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
    getComputedStyle: computedStyleStub,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  };

  for (const [key, value] of Object.entries(globalsToStub)) {
    vi.stubGlobal(key, value);
  }

  const target = document.getElementById('app') as unknown as HTMLElement;

  return {
    document: document as unknown as Document,
    Event: Event as unknown as typeof globalThis.Event,
    target,
    focusCalls,
    scrollCalls,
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

describe('PaginationControl summary prop', () => {
  it('omits summary paragraph when empty and renders story counts with aria-disabled focus support when provided', () => {
    const withoutSummary = render(PaginationControl, {
      props: {
        label: 'Load more',
        onActivate: () => undefined,
      },
    });
    expect(withoutSummary.body).not.toContain('<p');
    expect(withoutSummary.body).toContain('aria-disabled="false"');

    const withSummary = render(PaginationControl, {
      props: {
        summary: 'Showing 60 of 130 stories',
        label: 'Show 60 more',
        disabled: true,
        onActivate: () => undefined,
      },
    });
    expect(withSummary.body).toContain('Showing 60 of 130 stories');
    expect(withSummary.body).toContain('Show 60 more');
    expect(withSummary.body).toContain('aria-disabled="true"');
    expect(withSummary.body).not.toContain(' disabled');
  });
});

describe('/digest focus management across filters, pagination, and refresh', () => {
  let tempDir = '';
  let bundlePath = '';
  const cleanupFns: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'fmm-digest-page-test-'));
    bundlePath = join(tempDir, 'digest-page-bundle.mjs');
    const pagePath = resolve(process.cwd(), 'src/routes/digest/+page.svelte');
    const paginationPath = resolve(
      process.cwd(),
      'src/lib/components/PaginationControl.svelte',
    );
    const wrapperSource = `
      import { mount, unmount, flushSync, tick } from 'svelte';
      import Page from ${JSON.stringify(pagePath)};
      import PaginationControl from ${JSON.stringify(paginationPath)};
      export { mount, unmount, flushSync, tick, Page, PaginationControl };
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
          name: 'digest-test-mocks',
          setup(builder) {
            builder.onResolve({ filter: /^\$app\/state$/ }, () => ({
              path: '$app/state',
              namespace: 'digest-mock',
            }));
            builder.onResolve({ filter: /^#lib\/feeds\.ts$/ }, () => ({
              path: '#lib/feeds.ts',
              namespace: 'digest-mock',
            }));
            builder.onResolve({ filter: /^#lib\/offline\/index\.ts$/ }, () => ({
              path: '#lib/offline/index.ts',
              namespace: 'digest-mock',
            }));
            builder.onResolve(
              { filter: /^#lib\/stores\/toast\.svelte\.ts$/ },
              () => ({
                path: '#lib/stores/toast.svelte.ts',
                namespace: 'digest-mock',
              }),
            );
            builder.onLoad(
              { filter: /.*/, namespace: 'digest-mock' },
              (args) => {
                if (args.path === '$app/state') {
                  return {
                    contents:
                      'export const page = globalThis.__digestTestMocks.page;',
                    loader: 'js',
                  };
                }
                if (args.path === '#lib/feeds.ts') {
                  return {
                    contents:
                      'export const syncFeeds = (...args) => globalThis.__digestTestMocks.syncFeeds(...args);',
                    loader: 'js',
                  };
                }
                if (args.path === '#lib/offline/index.ts') {
                  return {
                    contents: [
                      'export const cacheDigest = (...args) => globalThis.__digestTestMocks.cacheDigest(...args);',
                      'export const getCachedArticles = (...args) => globalThis.__digestTestMocks.getCachedArticles(...args);',
                      'export const getCachedDigests = (...args) => globalThis.__digestTestMocks.getCachedDigests(...args);',
                    ].join('\n'),
                    loader: 'js',
                  };
                }
                return {
                  contents:
                    'export const addToast = (...args) => globalThis.__digestTestMocks.addToast(...args);',
                  loader: 'js',
                };
              },
            );
          },
        },
        {
          name: 'svelte-client-compiler',
          setup(builder) {
            builder.onLoad({ filter: /\.svelte$/ }, (args) => {
              const source = readFileSync(args.path, 'utf8');
              const compiled = compile(source, {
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

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    globalThis.__digestTestMocks = undefined;
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function mountDigestPage(
    options: {
      fetchImpl?: typeof fetch;
      digest?: WeeklyDigestResult;
    } = {},
  ) {
    const dom = installLinkedomDom();
    cleanupFns.push(() => dom.restore());

    const defaultDigest = options.digest ?? makeDigestFixture(130);
    const fetchMock = vi.fn<typeof fetch>(
      options.fetchImpl ?? (async () => Response.json(defaultDigest)),
    );
    vi.stubGlobal('fetch', fetchMock);

    globalThis.__digestTestMocks = {
      page: {
        url: new URL('http://localhost/digest'),
        data: { userId: 'admin' },
      },
      syncFeeds: vi.fn().mockResolvedValue(undefined),
      cacheDigest: vi.fn().mockResolvedValue(undefined),
      getCachedArticles: vi.fn().mockResolvedValue([]),
      getCachedDigests: vi.fn().mockResolvedValue([]),
      addToast: vi.fn(),
    };

    const mod = (await import(
      `${pathToFileURL(bundlePath).href}?t=${Date.now()}-${Math.random()}`
    )) as ClientBundleModule;

    const instance = mod.mount(mod.Page, { target: dom.target });
    cleanupFns.push(() => mod.unmount(instance));

    async function flushUi() {
      mod.flushSync();
      for (let i = 0; i < 6; i++) {
        await mod.tick();
        await Promise.resolve();
      }
      mod.flushSync();
    }

    await flushUi();

    function activateButton(button: HTMLButtonElement) {
      button.focus();
      button.click();
    }

    function findButtonByText(label: string): HTMLButtonElement {
      const match = Array.from(dom.target.querySelectorAll('button')).find(
        (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === label,
      );
      if (!match) {
        throw new Error(`Button "${label}" not found`);
      }
      return match as HTMLButtonElement;
    }

    function findButtonByAriaLabel(ariaLabel: string): HTMLButtonElement {
      const match = Array.from(dom.target.querySelectorAll('button')).find(
        (btn) => btn.getAttribute('aria-label') === ariaLabel,
      );
      if (!match) {
        throw new Error(`Button with aria-label="${ariaLabel}" not found`);
      }
      return match as HTMLButtonElement;
    }

    return {
      ...dom,
      mod,
      fetchMock,
      flushUi,
      activateButton,
      findButtonByText,
      findButtonByAriaLabel,
    };
  }

  it('moves focus to <h2 id="all-included" tabindex="-1"> with preventScroll across story source, cluster, related, and sidebar source buttons', async () => {
    const {
      document,
      focusCalls,
      scrollCalls,
      flushUi,
      activateButton,
      findButtonByAriaLabel,
    } = await mountDigestPage();

    const heading = document.getElementById('all-included') as HTMLElement;
    expect(heading).not.toBeNull();
    expect(heading.getAttribute('tabindex')).toBe('-1');

    // 1. Story source button
    focusCalls.length = 0;
    scrollCalls.length = 0;
    const storySourceBtn = findButtonByAriaLabel(
      'Filter included stories by source Systems Journal',
    );
    activateButton(storySourceBtn);
    await flushUi();

    expect(document.activeElement).toBe(heading);
    expect(scrollCalls).toContainEqual({
      element: heading,
      options: { behavior: 'smooth', block: 'start' },
    });
    expect(focusCalls.at(-1)).toEqual({
      element: heading,
      options: { preventScroll: true },
    });

    // 2. Story clustered sources pill ("3 sources")
    focusCalls.length = 0;
    scrollCalls.length = 0;
    const clusterSourcesBtn = findButtonByAriaLabel(
      'Show 3 clustered sources for Included Story 1',
    );
    activateButton(clusterSourcesBtn);
    await flushUi();

    expect(document.activeElement).toBe(heading);
    expect(scrollCalls.at(-1)).toEqual({
      element: heading,
      options: { behavior: 'smooth', block: 'start' },
    });
    expect(focusCalls.at(-1)).toEqual({
      element: heading,
      options: { preventScroll: true },
    });

    // 3. Story related button ("+1 related")
    focusCalls.length = 0;
    scrollCalls.length = 0;
    const relatedBtn = findButtonByAriaLabel(
      'Show 2 related stories for Included Story 2',
    );
    activateButton(relatedBtn);
    await flushUi();

    expect(document.activeElement).toBe(heading);
    expect(focusCalls.at(-1)).toEqual({
      element: heading,
      options: { preventScroll: true },
    });

    // 4. Sidebar Sources feed button
    focusCalls.length = 0;
    scrollCalls.length = 0;
    const sidebarSourceBtn = Array.from(
      document.querySelectorAll('aside button'),
    ).find((btn) =>
      btn
        .getAttribute('aria-label')
        ?.startsWith('Filter included stories by source Kernel Weekly'),
    ) as HTMLButtonElement | undefined;
    expect(sidebarSourceBtn).toBeDefined();
    activateButton(sidebarSourceBtn!);
    await flushUi();

    expect(document.activeElement).toBe(heading);
    expect(scrollCalls.at(-1)).toEqual({
      element: heading,
      options: { behavior: 'smooth', block: 'start' },
    });
    expect(focusCalls.at(-1)).toEqual({
      element: heading,
      options: { preventScroll: true },
    });
  });

  it('restores focus to Clear filter or #all-included-search on chip removal, and keeps focus on Browse {N} when clicking Hide list', async () => {
    const {
      document,
      Event,
      flushUi,
      activateButton,
      findButtonByText,
      findButtonByAriaLabel,
    } = await mountDigestPage();

    const searchInput = document.getElementById(
      'all-included-search',
    ) as HTMLInputElement;
    expect(searchInput).not.toBeNull();

    // Activate source filter AND enter a text query so Clear filter stays mounted when source chip is removed
    const storySourceBtn = findButtonByAriaLabel(
      'Filter included stories by source Systems Journal',
    );
    activateButton(storySourceBtn);
    await flushUi();

    searchInput.value = 'Story';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const removeSourceChip = findButtonByAriaLabel(
      'Remove source filter Systems Journal',
    );
    activateButton(removeSourceChip);
    await flushUi();

    const clearFilterBtn = findButtonByText('Clear filter');
    expect(document.activeElement).toBe(clearFilterBtn);

    // Activating Clear filter unmounts the chip bar and restores focus to #all-included-search
    activateButton(clearFilterBtn);
    await flushUi();

    expect(document.activeElement).toBe(searchInput);

    // Removing the sole active source chip unmounts the chip bar and restores focus directly to #all-included-search
    activateButton(storySourceBtn);
    await flushUi();
    const soleSourceChip = findButtonByAriaLabel(
      'Remove source filter Systems Journal',
    );
    activateButton(soleSourceChip);
    await flushUi();
    expect(document.activeElement).toBe(searchInput);

    // Activating Hide list calls clearIncludedFilters without a chip trigger so focus stays on Browse {N}
    activateButton(storySourceBtn);
    await flushUi();
    const hideListBtn = findButtonByText('Hide list');
    activateButton(hideListBtn);
    await flushUi();

    const browseBtn = findButtonByText('Browse 130');
    expect(browseBtn).toBe(hideListBtn);
    expect(document.activeElement).toBe(browseBtn);
  });

  it('uses PaginationControl and focuses the first newly revealed story link on intermediate and final pages', async () => {
    const { document, target, flushUi, activateButton, findButtonByText } =
      await mountDigestPage({ digest: makeDigestFixture(130) });

    // Open All included list
    const browseBtn = findButtonByText('Browse 130');
    activateButton(browseBtn);
    await flushUi();

    expect(target.textContent).toContain('Showing 60 of 130 stories');
    const show60MoreBtn = findButtonByText('Show 60 more');
    expect(show60MoreBtn.getAttribute('aria-disabled')).toBe('false');
    expect(
      document.getElementById('digest-included-title-art-60'),
    ).not.toBeNull();
    expect(document.getElementById('digest-included-title-art-61')).toBeNull();

    // Intermediate pagination (60 -> 120 of 130): focuses #digest-included-title-art-61
    activateButton(show60MoreBtn);
    await flushUi();

    expect(target.textContent).toContain('Showing 120 of 130 stories');
    const firstPage2Link = document.getElementById(
      'digest-included-title-art-61',
    );
    expect(firstPage2Link).not.toBeNull();
    expect(document.activeElement).toBe(firstPage2Link);

    // Final pagination (120 -> 130 of 130): unmounts PaginationControl and focuses #digest-included-title-art-121
    const show10MoreBtn = findButtonByText('Show 10 more');
    activateButton(show10MoreBtn);
    await flushUi();

    expect(target.textContent).not.toContain('Showing 120 of 130 stories');
    expect(
      Array.from(target.querySelectorAll('button')).some((btn) =>
        btn.textContent?.includes('Show '),
      ),
    ).toBe(false);
    const firstPage3Link = document.getElementById(
      'digest-included-title-art-121',
    );
    expect(firstPage3Link).not.toBeNull();
    expect(document.activeElement).toBe(firstPage3Link);
  });

  it('keeps focus on Refresh via aria-disabled, blocks duplicate clicks, respects user tab-away, and restores focus across Refresh/Retry view swaps', async () => {
    let pendingResolve: ((res: Response) => void) | null = null;
    let pendingReject: ((err: Error) => void) | null = null;
    let callCount = 0;

    const {
      document,
      fetchMock,
      flushUi,
      activateButton,
      findButtonByText,
      findButtonByAriaLabel,
    } = await mountDigestPage({
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          return Response.json(makeDigestFixture(20));
        }
        return new Promise<Response>((resolvePromise, rejectPromise) => {
          pendingResolve = resolvePromise;
          pendingReject = rejectPromise;
        });
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 1. Refresh stays focused with aria-disabled="true" and ignores duplicate clicks
    const refreshBtn = findButtonByAriaLabel('Refresh briefing');
    activateButton(refreshBtn);
    await flushUi();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refreshBtn.hasAttribute('disabled')).toBe(false);
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(refreshBtn);

    // Duplicate activation while refreshing must not trigger another fetch
    refreshBtn.click();
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    pendingResolve!(Response.json(makeDigestFixture(20)));
    await flushUi();

    expect(refreshBtn.getAttribute('aria-disabled')).toBe('false');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('false');
    expect(document.activeElement).toBe(refreshBtn);

    // 2. User moves focus to #briefing-window during in-flight refresh -> focus is NOT stolen back
    activateButton(refreshBtn);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const windowSelect = document.getElementById(
      'briefing-window',
    ) as HTMLSelectElement;
    windowSelect.focus();
    expect(document.activeElement).toBe(windowSelect);

    pendingResolve!(Response.json(makeDigestFixture(20)));
    await flushUi();
    expect(document.activeElement).toBe(windowSelect);

    // 3. Refresh failure swaps header out for error card and restores focus to Retry
    activateButton(refreshBtn);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(4);

    pendingReject!(new Error('Upstream briefing timeout'));
    await flushUi();

    const retryBtn = findButtonByText('Retry');
    expect(document.activeElement).toBe(retryBtn);

    // 4. Clicking Retry moves interim focus to Refresh, restores to Retry if it fails again, and lands on Refresh when it succeeds
    activateButton(retryBtn);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(5);

    const interimRefreshBtn = findButtonByAriaLabel('Refresh briefing');
    expect(document.activeElement).toBe(interimRefreshBtn);

    pendingReject!(new Error('Still unavailable'));
    await flushUi();

    const retryBtnAgain = findButtonByText('Retry');
    expect(document.activeElement).toBe(retryBtnAgain);

    activateButton(retryBtnAgain);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(6);

    pendingResolve!(Response.json(makeDigestFixture(20)));
    await flushUi();

    const recoveredRefreshBtn = findButtonByAriaLabel('Refresh briefing');
    expect(document.activeElement).toBe(recoveredRefreshBtn);
    expect(recoveredRefreshBtn.getAttribute('aria-disabled')).toBe('false');
  });
});
