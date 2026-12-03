import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, transformSync } from 'esbuild';
import { parseHTML } from 'linkedom';
import { compile, compileModule, preprocess } from 'svelte/compiler';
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
import PaginationControl from '#lib/components/PaginationControl.svelte';
import {
  EMPTY_DIGEST_INCLUSION_COUNTS,
  type DigestArticle,
  type WeeklyDigestResult,
  type WeeklyDigestStory,
} from '#lib/digest-types.ts';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';

interface ClientBundleModule {
  mount: (
    component: unknown,
    options: { target: Element; props?: Record<string, unknown> },
  ) => Record<string, unknown>;
  unmount: (component: Record<string, unknown>) => Promise<void> | void;
  flushSync: (fn?: () => void) => void;
  tick: () => Promise<void>;
  Page: unknown;
  cacheDigest: (
    scope: string,
    digest: { id: string; generatedAt?: number | null; payload: unknown },
  ) => Promise<void>;
  getCachedDigests: (scope: string, limit?: number) => Promise<unknown[]>;
}

interface MemoryOfflineDb {
  stores: Map<string, Map<string, unknown>>;
  meta: Map<string, string | number>;
  reset: () => void;
}

type DigestPageTestMocks = {
  page: {
    url: URL;
    data: Record<string, unknown>;
  };
  goto: ReturnType<typeof vi.fn>;
  afterNavigate: ReturnType<typeof vi.fn>;
  invalidate: ReturnType<typeof vi.fn>;
  syncFeeds: ReturnType<typeof vi.fn>;
  addToast: ReturnType<typeof vi.fn>;
};

declare global {
  var __digestPageTestMocks: DigestPageTestMocks | undefined;
  var __digestOfflineMemory: MemoryOfflineDb | undefined;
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
  'HTMLOptionElement',
  'HTMLAnchorElement',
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

function createMemoryOfflineDb(): MemoryOfflineDb {
  const stores = new Map<string, Map<string, unknown>>([
    ['articles', new Map()],
    ['digests', new Map()],
    ['outbox', new Map()],
  ]);
  const meta = new Map<string, string | number>();
  return {
    stores,
    meta,
    reset() {
      for (const map of stores.values()) map.clear();
      meta.clear();
    },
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
      get(this: Node | null | undefined) {
        if (this == null) return null;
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

  Object.defineProperty(document, 'cookie', {
    configurable: true,
    writable: true,
    value: 'fmm_csrf=test-csrf-token',
  });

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

  const optionProto = window.HTMLOptionElement?.prototype as
    | {
        selected?: boolean;
        value?: string;
        getAttribute: (name: string) => string | null;
        setAttribute: (name: string, val: string) => void;
        removeAttribute: (name: string) => void;
        closest?: (sel: string) => Element | null;
        parentElement?: Element | null;
      }
    | undefined;
  if (optionProto) {
    Object.defineProperty(optionProto, 'selected', {
      configurable: true,
      get(this: typeof optionProto) {
        return this.getAttribute('selected') !== null;
      },
      set(this: typeof optionProto, flag: boolean) {
        const selectEl =
          this.closest?.('select') ??
          (this.parentElement?.tagName === 'SELECT'
            ? this.parentElement
            : this.parentElement?.parentElement);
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

  const selectProto = window.HTMLSelectElement?.prototype as unknown as
    | {
        options?: HTMLOptionElement[];
        selectedOptions?: HTMLOptionElement[];
        selectedIndex?: number;
        value?: string;
        querySelector: (sel: string) => HTMLOptionElement | null;
        querySelectorAll: (sel: string) => Iterable<HTMLOptionElement>;
      }
    | undefined;
  if (selectProto) {
    const origSelectQuerySelector = selectProto.querySelector;
    const origSelectQuerySelectorAll = selectProto.querySelectorAll;
    selectProto.querySelector = function (
      this: typeof selectProto,
      sel: string,
    ) {
      return origSelectQuerySelector.call(
        this,
        sel === ':checked' ? 'option[selected]' : sel,
      );
    };
    selectProto.querySelectorAll = function (
      this: typeof selectProto,
      sel: string,
    ) {
      return origSelectQuerySelectorAll.call(
        this,
        sel === ':checked' ? 'option[selected]' : sel,
      );
    };
    Object.defineProperty(selectProto, 'options', {
      configurable: true,
      get(this: typeof selectProto) {
        return [...this.querySelectorAll('option')];
      },
    });
    Object.defineProperty(selectProto, 'selectedOptions', {
      configurable: true,
      get(this: typeof selectProto) {
        return [...this.querySelectorAll('option')].filter(
          (opt) => opt.getAttribute('selected') !== null,
        );
      },
    });
    Object.defineProperty(selectProto, 'selectedIndex', {
      configurable: true,
      get(this: typeof selectProto) {
        const opts = [...this.querySelectorAll('option')];
        return opts.findIndex((opt) => opt.getAttribute('selected') !== null);
      },
      set(this: typeof selectProto, index: number) {
        const opts = [...this.querySelectorAll('option')];
        opts.forEach((opt, idx) => {
          if (idx === index) opt.setAttribute('selected', '');
          else opt.removeAttribute('selected');
        });
      },
    });
    Object.defineProperty(selectProto, 'value', {
      configurable: true,
      get(this: typeof selectProto) {
        const opts = [...this.querySelectorAll('option')];
        const selected = opts.find(
          (opt) => opt.getAttribute('selected') !== null,
        );
        return selected ? (selected.getAttribute('value') ?? '') : '';
      },
      set(this: typeof selectProto, nextVal: string) {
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
    HTMLOptionElement: window.HTMLOptionElement ?? window.HTMLElement,
    HTMLAnchorElement: window.HTMLAnchorElement ?? window.HTMLElement,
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

function assertAllVisibleLabelsMatchAccessibleNames(root: ParentNode) {
  for (const el of root.querySelectorAll('button, a, summary')) {
    const ariaLabel = el.getAttribute('aria-label');
    if (!ariaLabel) continue;
    const clone = el.cloneNode(true) as HTMLElement;
    for (const hidden of clone.querySelectorAll('[aria-hidden="true"]')) {
      hidden.remove();
    }
    const visibleText = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!visibleText) continue;
    expect(
      hasExactVisibleLabelPrefix(ariaLabel, visibleText),
      `Expected aria-label "${ariaLabel}" to start with exact visible text "${visibleText}"`,
    ).toBe(true);
  }
}

function normalizedBodyText(doc: Document): string {
  return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function makeDigestArticle(
  id: string,
  feedId: string,
  feedTitle: string,
  title: string,
  rankScore: number,
  now = 1_760_000_000_000,
): DigestArticle {
  return {
    id,
    feed_id: feedId,
    feed_title: feedTitle,
    url: `https://example.com/${id}`,
    title,
    published_at: now - 3_600_000,
    fetched_at: now - 3_600_000,
    read: 0,
    saved: 0,
    hidden: 0,
    rank_score: rankScore,
  };
}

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
      rank_score: Math.max(1, 200 - n),
    };
  });
}

function makeDigestFixture(
  articleCount = 130,
  overrides: Partial<WeeklyDigestResult> = {},
): WeeklyDigestResult {
  const now = overrides.generatedAt ?? 1_760_000_000_000;
  const windowDays = overrides.windowDays ?? 7;
  const allArticles = overrides.allArticles ?? makeDigestArticles(articleCount);
  const topStory: WeeklyDigestStory = {
    article: allArticles[0],
    reason: 'Covered across multiple engineering sources.',
    status: 'new',
    sourceCount: 3,
    relatedArticleIds: ['art-1', 'art-4', 'art-7'].filter((id) =>
      allArticles.some((item) => item.id === id),
    ),
  };
  const secondStory: WeeklyDigestStory | null = allArticles[1]
    ? {
        article: allArticles[1],
        reason: 'Deep dive on scheduler latency.',
        status: 'ongoing',
        sourceCount: 1,
        relatedArticleIds: ['art-2', 'art-5'].filter((id) =>
          allArticles.some((item) => item.id === id),
        ),
      }
    : null;

  const countForFeed = (feedId: string) =>
    allArticles.filter((article) => article.feed_id === feedId).length;
  const headline = overrides.headline ?? 'Systems & Runtime Briefing';
  const summary =
    overrides.summary ?? 'Key updates across systems, kernels, and compilers.';

  return {
    headline,
    summary,
    takeaways: ['Scheduler tail latency improved across benchmarks.'],
    themes: allArticles[0]
      ? [
          {
            name: 'Runtime Performance',
            summary: 'Improvements in memory and scheduling.',
            articles: allArticles.slice(0, 2),
          },
        ]
      : [],
    topStories: allArticles[0] ? [topStory] : [],
    missedStories: secondStory ? [secondStory] : [],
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
    ].filter((feed) => feed.count > 0),
    allArticles,
    totalArticles: overrides.totalArticles ?? allArticles.length,
    totalFeeds: overrides.totalFeeds ?? 3,
    unreadArticles: Math.ceil(allArticles.length / 2),
    savedArticles: 1,
    windowStart: now - windowDays * 86_400_000,
    windowEnd: now,
    generatedAt: now,
    cacheHit: false,
    aiEnabled: true,
    aiGenerated: true,
    synthesisStatus: 'ai',
    windowDays,
    totalPages: Math.max(1, Math.ceil(allArticles.length / 60)),
    limit: 60,
    briefing: {
      headline,
      summary,
      topSignal: allArticles[0] ? [topStory] : [],
      worthYourTime: secondStory ? [secondStory] : [],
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
    ...overrides,
  };
}

function makeBriefingFixture(
  overrides: Partial<WeeklyDigestResult> = {},
): WeeklyDigestResult {
  const now = overrides.generatedAt ?? 1_700_000_000_000;
  const windowDays = overrides.windowDays ?? 7;
  const a1 = makeDigestArticle(
    'art-1',
    'feed-alpha',
    'Alpha Systems',
    'Regional grid storage expands capacity',
    96,
    now,
  );
  const a2 = makeDigestArticle(
    'art-2',
    'feed-beta',
    'Beta Policy',
    'Regional grid storage expands capacity across states',
    88,
    now,
  );
  const a3 = makeDigestArticle(
    'art-3',
    'feed-gamma',
    'Gamma Research',
    'Compiler verification pass reduces latency',
    82,
    now,
  );
  const allArticles = overrides.allArticles ?? [a1, a2, a3];
  const headline = overrides.headline ?? `Briefing for ${windowDays}d`;
  const summary = overrides.summary ?? 'Calm synthesis across your feeds.';
  return {
    totalArticles: overrides.totalArticles ?? allArticles.length,
    totalFeeds: overrides.totalFeeds ?? 3,
    unreadArticles: allArticles.length,
    savedArticles: 0,
    windowStart: now - windowDays * 86_400_000,
    windowEnd: now,
    generatedAt: now,
    cacheHit: false,
    aiEnabled: true,
    aiGenerated: true,
    synthesisStatus: 'ai',
    windowDays,
    headline,
    summary,
    takeaways: ['Grid storage deployment accelerated across two feeds.'],
    themes: [
      {
        name: 'Grid Storage',
        summary: '2 articles centered on Grid Storage.',
        articles: [a1, a2],
      },
    ],
    topStories: [
      {
        article: a1,
        reason: 'Covered by two independent feeds.',
        status: 'ongoing',
        sourceCount: 2,
        relatedArticleIds: ['art-1', 'art-2'],
      },
    ],
    missedStories: [
      {
        article: a3,
        reason: 'Unread technical deep dive.',
        status: 'new',
        sourceCount: 1,
        relatedArticleIds: ['art-3'],
      },
    ],
    activeFeeds: [
      { feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 },
      { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      { feedId: 'feed-gamma', title: 'Gamma Research', count: 1 },
    ],
    allArticles,
    totalPages: 1,
    limit: 60,
    briefing: {
      headline,
      summary,
      topSignal: [
        {
          article: a1,
          reason: 'Covered by two independent feeds.',
          status: 'ongoing',
          sourceCount: 2,
          relatedArticleIds: ['art-1', 'art-2'],
        },
      ],
      worthYourTime: [
        {
          article: a3,
          reason: 'Unread technical deep dive.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-3'],
        },
      ],
      whatChanged: [],
      uncertainty: [],
    },
    inclusionCounts: {
      ...EMPTY_DIGEST_INCLUSION_COUNTS,
      windowArticles: allArticles.length,
      eligibleArticles: allArticles.length,
      visibleUnread: allArticles.length,
      unread: allArticles.length,
      duplicateArticles: 1,
      deduplicatedArticles: 2,
    },
    history: [
      {
        generatedAt: now,
        windowDays,
        headline: `Briefing for ${windowDays}d`,
        totalArticles: allArticles.length,
        deduplicatedArticles: 2,
        signature: `sig-${windowDays}`,
      },
    ],
    deduplicatedArticles: 2,
    ...overrides,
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

describe('/digest briefing series controls, cancellation, offline coherence, scoped history, and focus restoration', () => {
  let tempDir = '';
  let bundlePath = '';
  const memoryOfflineDb = createMemoryOfflineDb();
  const cleanupFns: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'fmm-digest-page-test-'));
    bundlePath = join(tempDir, 'digest-page-bundle.mjs');
    const pagePath = resolve(process.cwd(), 'src/routes/digest/+page.svelte');
    const offlineStorePath = resolve(process.cwd(), 'src/lib/offline/store.ts');
    const offlineDbPath = resolve(process.cwd(), 'src/lib/offline/db.ts');

    const wrapperSource = `
      import { mount, unmount, flushSync, tick } from 'svelte';
      import Page from ${JSON.stringify(pagePath)};
      import { cacheDigest, getCachedDigests } from ${JSON.stringify(offlineStorePath)};
      export { mount, unmount, flushSync, tick, Page, cacheDigest, getCachedDigests };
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
              path: '$app/state',
              namespace: 'digest-test-mocks',
            }));
            builder.onResolve({ filter: /^\$app\/navigation$/ }, () => ({
              path: '$app/navigation',
              namespace: 'digest-test-mocks',
            }));
            builder.onResolve(
              { filter: /^#lib\/(?:feeds\.ts|stores\/toast\.svelte\.ts)$/ },
              (args) => ({
                path: args.path,
                namespace: 'digest-test-mocks',
              }),
            );
            builder.onLoad(
              { filter: /.*/, namespace: 'digest-test-mocks' },
              (args) => {
                if (args.path === '$app/state') {
                  return {
                    contents: `
                      export const page = globalThis.__digestPageTestMocks.page;
                    `,
                    loader: 'ts',
                  };
                }
                if (args.path === '$app/navigation') {
                  return {
                    contents: `
                      export const goto = (...args) =>
                        globalThis.__digestPageTestMocks.goto(...args);
                      export const afterNavigate = (...args) =>
                        globalThis.__digestPageTestMocks.afterNavigate(...args);
                      export const invalidate = (...args) =>
                        globalThis.__digestPageTestMocks.invalidate(...args);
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
            builder.onLoad(
              {
                filter: new RegExp(
                  `^${offlineDbPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
                ),
              },
              () => ({
                contents: `
                  const getBridge = () => globalThis.__digestOfflineMemory;
                  const keyFor = (record) => record?.key ?? record?.id ?? '';
                  export const OFFLINE_STORE_NAMES = ['meta', 'articles', 'digests', 'outbox'];
                  export const openOfflineDatabase = async () => null;
                  export const normalizeOfflineScope = (scope) => String(scope || '').trim();
                  export const scopedKey = (scope, id) => \`\${scope}\\u0000\${id}\`;
                  export async function getAllRecords(name) {
                    return [...(getBridge().stores.get(name)?.values() ?? [])];
                  }
                  export async function getMetaValue(key) {
                    return getBridge().meta.get(key);
                  }
                  export async function putMetaValue(key, value) {
                    getBridge().meta.set(key, value);
                  }
                  export async function clearOfflineStores() {
                    getBridge().reset();
                  }
                  export async function putRecords(name, records) {
                    const map = getBridge().stores.get(name);
                    for (const record of records) map.set(keyFor(record), record);
                  }
                  export async function replaceRecords(name, records, removed) {
                    const map = getBridge().stores.get(name);
                    for (const key of removed) map.delete(key);
                    for (const record of records) map.set(keyFor(record), record);
                  }
                  export async function settleOutboxReplay(updated, removedIds) {
                    const map = getBridge().stores.get('outbox');
                    for (const id of removedIds) map.delete(id);
                    for (const mutation of updated) {
                      if (map.has(mutation.id)) map.set(mutation.id, mutation);
                    }
                  }
                `,
                loader: 'js',
              }),
            );
            builder.onLoad({ filter: /\.svelte\.(js|ts)$/ }, (args) => {
              const source = readFileSync(args.path, 'utf8');
              const stripped = args.path.endsWith('.ts')
                ? transformSync(source, { loader: 'ts', format: 'esm' }).code
                : source;
              const compiled = compileModule(stripped, {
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
  });

  beforeEach(() => {
    memoryOfflineDb.reset();
    globalThis.__digestOfflineMemory = memoryOfflineDb;
  });

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    globalThis.__digestPageTestMocks = undefined;
    globalThis.__digestOfflineMemory = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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
      initialUrl?: string;
      pageData?: Record<string, unknown>;
      propsData?: Record<string, unknown>;
      awaitInitialLoad?: boolean;
    } = {},
  ) {
    const dom = installLinkedomDom();
    cleanupFns.push(() => dom.restore());

    const defaultDigest = options.digest ?? makeDigestFixture(130);
    const fetchMock = vi.fn<typeof fetch>(
      options.fetchImpl ?? (async () => Response.json(defaultDigest)),
    );
    vi.stubGlobal('fetch', fetchMock);

    const pageUrl = new URL(options.initialUrl ?? 'http://localhost/digest');
    const mocks: DigestPageTestMocks = {
      page: {
        url: pageUrl,
        data: {
          userId: 'user-digest-test',
          feedCategories: ['Work', 'Research'],
          feeds: [
            { id: 'feed-1', title: 'Systems Journal', category: 'Work' },
            { id: 'feed-2', title: 'Kernel Weekly', category: 'Research' },
          ],
          ...options.pageData,
        },
      },
      goto: vi.fn(async (targetHref: string) => {
        const updated = new URL(targetHref, 'http://localhost');
        mocks.page.url.pathname = updated.pathname;
        mocks.page.url.search = updated.search;
      }),
      afterNavigate: vi.fn(),
      invalidate: vi.fn(async () => undefined),
      syncFeeds: vi.fn(async () => undefined),
      addToast: vi.fn(),
    };
    globalThis.__digestPageTestMocks = mocks;

    const mod = (await import(
      `${pathToFileURL(bundlePath).href}?t=${Date.now()}-${Math.random()}`
    )) as ClientBundleModule;

    const instance = mod.mount(mod.Page, {
      target: dom.target,
      props: options.propsData ? { data: options.propsData } : undefined,
    });
    let unmounted = false;
    const unmountPage = async () => {
      if (unmounted) return;
      unmounted = true;
      await mod.unmount(instance);
    };
    cleanupFns.push(unmountPage);

    async function flushUi() {
      mod.flushSync();
      for (let i = 0; i < 6; i++) {
        await mod.tick();
        await Promise.resolve();
      }
      mod.flushSync();
    }

    if (options.awaitInitialLoad !== false) {
      await flushUi();
    } else {
      mod.flushSync();
    }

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
      mocks,
      fetchMock,
      unmountPage,
      flushUi,
      activateButton,
      findButtonByText,
      findButtonByAriaLabel,
    };
  }

  it('displays "Past 7 days" immediately on mount, supports custom windows, scoped briefing & history snapshots, and handles signatureUnavailable SSR', async () => {
    let resolveInitial!: (res: Response) => void;
    const requestedUrls: string[] = [];

    const ctx = await mountDigestPage({
      awaitInitialLoad: false,
      fetchImpl: async (input) => {
        const parsed = new URL(String(input), 'http://localhost');
        requestedUrls.push(parsed.search);
        const days = Number(parsed.searchParams.get('days') || '7');
        const category = parsed.searchParams.get('category');
        const signature = parsed.searchParams.get('signature');
        if (requestedUrls.length === 1) {
          return new Promise<Response>((res) => {
            resolveInitial = res;
          });
        }
        return Response.json(
          makeBriefingFixture({
            windowDays: days,
            category: category ?? null,
            signature: signature ?? `sig-${days}`,
            isHistorical: Boolean(signature),
            headline: signature
              ? `Archived ${days}-day snapshot`
              : category
                ? `Scoped ${category} briefing`
                : `Custom ${days}-day briefing`,
          }),
        );
      },
    });

    // Immediately on mount (before /api/digest resolves), #briefing-window shows "Past 7 days"
    const windowSelect = ctx.target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    expect(windowSelect).not.toBeNull();
    expect(windowSelect.selectedIndex).toBe(2);
    expect(windowSelect.value).toBe('7');
    expect(
      windowSelect.options[windowSelect.selectedIndex]?.textContent?.trim(),
    ).toBe('Past 7 days');

    resolveInitial(
      Response.json(
        makeBriefingFixture({
          windowDays: 7,
          signature: 'sig-7',
          history: [
            {
              generatedAt: 1_700_000_000_000,
              windowDays: 7,
              headline: 'Briefing for 7d',
              totalArticles: 3,
              deduplicatedArticles: 2,
              signature: 'sig-7',
            },
            {
              generatedAt: 1_699_990_000_000,
              windowDays: 1,
              headline: 'Empty 1d run',
              totalArticles: 0,
              deduplicatedArticles: 0,
              signature: 'sig-0',
            },
            {
              generatedAt: 1_699_980_000_000,
              windowDays: 5,
              headline: 'Custom five-day digest',
              totalArticles: 9,
              deduplicatedArticles: 7,
              signature: 'sig-5',
            },
          ],
        }),
      ),
    );
    await ctx.flushUi();

    assertAllVisibleLabelsMatchAccessibleNames(ctx.target);

    // Zero-story history entry is excluded while non-empty entries render as interactive buttons
    const historyButtons = [
      ...ctx.target.querySelectorAll('button[data-history-window]'),
    ];
    expect(
      historyButtons.map((btn) => btn.getAttribute('data-history-window')),
    ).toEqual(['7', '5']);
    expect(ctx.target.textContent).not.toContain('Empty 1d run');

    // Clicking the 5-day history entry opens the saved snapshot (?days=5&signature=sig-5) and injects "Past 5 days"
    const fiveDayHistoryBtn = ctx.target.querySelector(
      'button[data-history-window="5"]',
    ) as HTMLButtonElement;
    ctx.activateButton(fiveDayHistoryBtn);
    await ctx.flushUi();

    expect(requestedUrls).toEqual(['?days=7', '?days=5&signature=sig-5']);
    expect(ctx.mocks.goto).toHaveBeenCalledWith(
      '/digest?days=5&signature=sig-5',
      expect.objectContaining({
        replace: true,
        shallow: true,
        reset: false,
      }),
    );
    expect(windowSelect.value).toBe('5');
    expect(
      windowSelect.options[windowSelect.selectedIndex]?.textContent?.trim(),
    ).toBe('Past 5 days');
    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Archived 5-day snapshot',
    );
    expect(ctx.target.textContent).toContain('Saved snapshot');

    // Clicking "Return to live briefing" clears signature and loads live 5-day briefing
    const returnLiveBtn = ctx.findButtonByText('Return to live briefing');
    ctx.activateButton(returnLiveBtn);
    await ctx.flushUi();
    expect(requestedUrls.at(-1)).toBe('?days=5');
    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Custom 5-day briefing',
    );

    // Selecting category scope ("Work") updates URL and renders "All feeds — reset briefing scope"
    const scopeSelect = ctx.target.querySelector(
      '#briefing-scope',
    ) as HTMLSelectElement;
    scopeSelect.value = 'category:Work';
    scopeSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
    await ctx.flushUi();

    expect(requestedUrls.at(-1)).toBe('?days=5&category=Work');
    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Scoped Work briefing',
    );
    const resetScopeBtn = ctx.findButtonByAriaLabel(
      'All feeds — reset briefing scope',
    );
    assertAllVisibleLabelsMatchAccessibleNames(ctx.target);
    ctx.activateButton(resetScopeBtn);
    await ctx.flushUi();
    expect(requestedUrls.at(-1)).toBe('?days=5');

    await ctx.unmountPage();

    // Mounting with SSR signatureUnavailable renders the unavailable alert without calling /api/digest
    const unavailableCtx = await mountDigestPage({
      initialUrl: 'http://localhost/digest?days=7&signature=expired-sig',
      propsData: {
        signatureUnavailable: true,
        requestedSignature: 'expired-sig',
        windowDays: 7,
      },
    });
    expect(unavailableCtx.fetchMock).not.toHaveBeenCalled();
    expect(
      unavailableCtx.document.querySelector('[role="alert"]')?.textContent,
    ).toBe('Saved briefing snapshot is no longer available.');
    expect(
      unavailableCtx.findButtonByText('Return to live briefing'),
    ).toBeDefined();
  });

  it('syncs #briefing-window, renders cross-window offline banner, retains tail cluster siblings, reconciles offline counts, selects newer heuristic caches, and blocks cross-scope cache leaks', async () => {
    const now = 1_700_000_000_000;
    const manyArticles: DigestArticle[] = Array.from({ length: 75 }, (_, i) => {
      const idx = i + 1;
      const feedId =
        idx === 70 ? 'feed-beta' : idx > 60 ? 'feed-tail-empty' : 'feed-alpha';
      const feedTitle =
        feedId === 'feed-alpha'
          ? 'Alpha Systems'
          : feedId === 'feed-beta'
            ? 'Beta Policy'
            : 'Tail Only Weekly';
      return makeDigestArticle(
        `art-${idx}`,
        feedId,
        feedTitle,
        `Story ${idx} headline`,
        100 - idx,
        now,
      );
    });

    const onlineSevenDay = makeBriefingFixture({
      windowDays: 7,
      generatedAt: now,
      totalArticles: 75,
      totalFeeds: 3,
      allArticles: manyArticles,
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Systems', count: 60 },
        { feedId: 'feed-tail-empty', title: 'Tail Only Weekly', count: 14 },
        { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      ],
      topStories: [
        {
          article: manyArticles[0],
          reason: 'Clustered across Alpha and Beta.',
          status: 'ongoing',
          sourceCount: 2,
          relatedArticleIds: ['art-1', 'art-70'],
        },
      ],
      briefing: {
        headline: 'AI Seven Day Briefing',
        summary: 'Online AI synthesis.',
        topSignal: [
          {
            article: manyArticles[0],
            reason: 'Clustered across Alpha and Beta.',
            status: 'ongoing',
            sourceCount: 2,
            relatedArticleIds: ['art-1', 'art-70'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

    let isOffline = false;
    let currentSevenDayPayload = onlineSevenDay;

    const ctx = await mountDigestPage({
      fetchImpl: async (input) => {
        if (isOffline) {
          throw new TypeError('Failed to fetch');
        }
        const parsed = new URL(String(input), 'http://localhost');
        const days = Number(parsed.searchParams.get('days') || '7');
        if (days === 7) {
          return Response.json(currentSevenDayPayload);
        }
        return Response.json(makeBriefingFixture({ windowDays: days }));
      },
    });

    // Online payload was not mutated by bounded offline cacheDigest compaction
    expect(onlineSevenDay.allArticles).toHaveLength(75);
    expect(onlineSevenDay.activeFeeds).toHaveLength(3);
    expect(ctx.target.querySelector('[data-offline-banner]')).toBeNull();

    // Go offline and request uncached global 30-day window -> cross-window fallback to cached global 7-day window
    isOffline = true;
    const windowSelect = ctx.target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    windowSelect.value = '30';
    windowSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
    await ctx.flushUi();

    expect(windowSelect.value).toBe('7');
    expect(
      windowSelect.options[windowSelect.selectedIndex]?.textContent?.trim(),
    ).toBe('Past 7 days');
    const offlineBanner = ctx.target.querySelector('[data-offline-banner]');
    expect(offlineBanner).not.toBeNull();
    expect(offlineBanner?.textContent).toContain('Past 30 days');
    expect(offlineBanner?.textContent).toContain('Past 7 days');

    // Retained offline stories = 60 top-ranked + 1 tail cluster sibling (art-70) = 61
    expect(ctx.findButtonByText('Browse 61')).toBeDefined();
    expect(ctx.target.textContent).not.toContain('Tail Only Weekly');
    expect(
      ctx.findButtonByAriaLabel(
        'Alpha Systems, filter included stories by source (60 stories)',
      ),
    ).toBeDefined();
    expect(
      ctx.findButtonByAriaLabel(
        'Beta Policy, filter included stories by source (1 story)',
      ),
    ).toBeDefined();

    // Clicking the cluster button offline reveals both art-1 and tail sibling art-70
    const clusterButtons = ctx.target.querySelectorAll(
      'article button[data-cluster-filter]',
    );
    expect(clusterButtons).toHaveLength(1);
    ctx.activateButton(clusterButtons[0] as HTMLButtonElement);
    await ctx.flushUi();

    const includedSection = ctx.target.querySelector(
      'section[aria-labelledby="all-included"]',
    )!;
    expect(includedSection.textContent).toContain('Story 1 headline');
    expect(includedSection.textContent).toContain('Story 70 headline');
    assertAllVisibleLabelsMatchAccessibleNames(ctx.target);

    // Requesting an uncached category scope while offline must NOT leak the global 7-day cache
    const scopeSelect = ctx.target.querySelector(
      '#briefing-scope',
    ) as HTMLSelectElement;
    scopeSelect.value = 'category:Work';
    scopeSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
    await ctx.flushUi();
    expect(normalizedBodyText(ctx.document)).toContain('Briefing unavailable');
    expect(ctx.target.querySelector('[data-offline-banner]')).toBeNull();

    // Reconnect, reset scope to All feeds, load a newer intentional heuristic 7d briefing, then go offline again
    isOffline = false;
    currentSevenDayPayload = makeBriefingFixture({
      windowDays: 7,
      generatedAt: now + 50_000,
      aiEnabled: false,
      aiGenerated: false,
      synthesisStatus: 'heuristic',
      headline: 'Fresh Deterministic 7d',
      briefing: {
        headline: 'Fresh Deterministic 7d',
        summary: 'Deterministic summary after disabling AI.',
        topSignal: onlineSevenDay.briefing.topSignal,
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });
    const resetScopeBtn = ctx.findButtonByAriaLabel(
      'All feeds — reset briefing scope',
    );
    ctx.activateButton(resetScopeBtn);
    await ctx.flushUi();
    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Fresh Deterministic 7d',
    );

    isOffline = true;
    const refreshBtn = ctx.findButtonByAriaLabel('Refresh briefing');
    ctx.activateButton(refreshBtn);
    await ctx.flushUi();
    expect(ctx.target.querySelector('[data-offline-banner]')).not.toBeNull();
    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Fresh Deterministic 7d',
    );
  });

  it('aborts stale-window requests, ignores stale or mismatched-window responses, hydrates legacy offline payloads, and aborts active requests on unmount', async () => {
    const initialSevenDay = makeDigestFixture(65, {
      windowDays: 7,
      headline: 'Seven-day live briefing',
      generatedAt: 1_760_000_010_000,
    });
    const staleSevenDayRefresh = makeDigestFixture(65, {
      windowDays: 7,
      headline: 'Stale seven-day refresh that must be ignored',
      generatedAt: 1_760_000_020_000,
    });

    let staleRefreshSignal: AbortSignal | undefined;
    let unmountRefreshSignal: AbortSignal | undefined;
    let resolveStaleSevenRefresh!: (res: Response) => void;
    let thirtyAttempt = 0;

    const ctx = await mountDigestPage({
      fetchImpl: async (input, init) => {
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
            // Mismatched-window response (7d payload returned for a 30d request) skips offline fallback and keeps selectedDays=30
            return Response.json(staleSevenDayRefresh);
          }
          if (thirtyAttempt === 2) {
            return Promise.reject(new Error('Offline during 30-day retry'));
          }
          unmountRefreshSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {});
        }
        return Response.json(initialSevenDay);
      },
    });

    expect(ctx.document.querySelector('h1')?.textContent?.trim()).toBe(
      'Seven-day live briefing',
    );

    // Expand included stories pagination to page 2 on the 7-day window
    ctx.activateButton(ctx.findButtonByText('Browse 65'));
    await ctx.flushUi();
    ctx.activateButton(ctx.findButtonByText('Show 5 more'));
    await ctx.flushUi();
    expect(normalizedBodyText(ctx.document)).toContain('Included Story 65');

    // Start an in-flight 7-day refresh, then immediately switch window to 30 days
    const refreshButton = ctx.findButtonByAriaLabel('Refresh briefing');
    ctx.activateButton(refreshButton);
    await ctx.flushUi();
    expect(staleRefreshSignal?.aborted).toBe(false);

    const windowSelect = ctx.target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    windowSelect.value = '30';
    windowSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
    ctx.mod.flushSync();

    // Switching windows aborts the stale 7-day request immediately
    expect(staleRefreshSignal?.aborted).toBe(true);

    // Resolving the aborted 7-day refresh must NOT overwrite selectedDays or headline
    resolveStaleSevenRefresh(Response.json(staleSevenDayRefresh));
    await ctx.flushUi();

    expect(windowSelect.value).toBe('30');
    expect(normalizedBodyText(ctx.document)).not.toContain(
      'Stale seven-day refresh that must be ignored',
    );
    expect(ctx.document.querySelector('[role="alert"]')?.textContent).toBe(
      'Failed to load the briefing for the selected window.',
    );

    // Seed a matching 30-day legacy cached briefing (missing briefing & inclusionCounts) and click Retry
    const legacyThirtyDayPayload = {
      ...makeDigestFixture(65, {
        windowDays: 30,
        headline: 'Recovered 30-day offline briefing',
        generatedAt: 1_760_000_030_000,
      }),
      briefing: undefined,
      inclusionCounts: undefined,
    };
    await ctx.mod.cacheDigest('user-digest-test', {
      id: 'briefing-30',
      generatedAt: 1_760_000_030_000,
      payload: legacyThirtyDayPayload,
    });

    ctx.activateButton(ctx.findButtonByText('Retry'));
    await ctx.flushUi();

    expect(ctx.document.querySelector('h1')?.textContent?.trim()).toBe(
      'Recovered 30-day offline briefing',
    );
    expect(windowSelect.value).toBe('30');
    expect(ctx.findButtonByText('Hide list')).toBeDefined();

    // Start an in-flight 30-day refresh and verify unmounting /digest aborts it immediately
    const postRecoveryRefreshButton =
      ctx.findButtonByAriaLabel('Refresh briefing');
    ctx.activateButton(postRecoveryRefreshButton);
    await ctx.flushUi();
    expect(unmountRefreshSignal?.aborted).toBe(false);

    await ctx.unmountPage();
    expect(unmountRefreshSignal?.aborted).toBe(true);
  });

  it('moves focus to <h2 id="all-included" tabindex="-1"> with preventScroll, restores focus on chip/Clear all dismissal, preserves filters on Hide list, and clears incompatible filters on window change', async () => {
    const onlyGamma = makeDigestArticle(
      'art-gamma-only',
      'feed-gamma',
      'Gamma Research',
      'Fresh day-one compiler note',
      91,
    );
    const oneDayDigest = makeDigestFixture(1, {
      windowDays: 1,
      allArticles: [onlyGamma],
      activeFeeds: [
        { feedId: 'feed-gamma', title: 'Gamma Research', count: 1 },
      ],
    });
    const sevenDayDigest = makeDigestFixture(130);

    const {
      document,
      target,
      Event,
      focusCalls,
      scrollCalls,
      flushUi,
      activateButton,
      findButtonByText,
      findButtonByAriaLabel,
    } = await mountDigestPage({
      fetchImpl: async (input) => {
        const parsed = new URL(String(input), 'http://localhost');
        const days = Number(parsed.searchParams.get('days') || '7');
        return Response.json(days === 1 ? oneDayDigest : sevenDayDigest);
      },
    });

    const heading = document.getElementById('all-included') as HTMLElement;
    expect(heading).not.toBeNull();
    expect(heading.getAttribute('tabindex')).toBe('-1');

    // 1. Story source button moves focus to #all-included with preventScroll
    focusCalls.length = 0;
    scrollCalls.length = 0;
    const storySourceBtn = findButtonByAriaLabel(
      'Systems Journal, filter included stories by source',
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
      '3 sources, show 3 clustered stories for Included Story 1',
    );
    activateButton(clusterSourcesBtn);
    await flushUi();

    expect(document.activeElement).toBe(heading);
    expect(focusCalls.at(-1)).toEqual({
      element: heading,
      options: { preventScroll: true },
    });

    // 3. Story related pill ("+1 related")
    focusCalls.length = 0;
    const relatedBtn = findButtonByAriaLabel(
      '+1 related, show 2 clustered stories for Included Story 2',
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
    const sidebarSourceBtn = Array.from(
      document.querySelectorAll('aside button'),
    ).find((btn) =>
      btn
        .getAttribute('aria-label')
        ?.startsWith('Kernel Weekly, filter included stories by source'),
    ) as HTMLButtonElement | undefined;
    expect(sidebarSourceBtn).toBeDefined();
    activateButton(sidebarSourceBtn!);
    await flushUi();

    expect(document.activeElement).toBe(heading);
    expect(focusCalls.at(-1)).toEqual({
      element: heading,
      options: { preventScroll: true },
    });

    // 5. Chip removal & Clear all focus restoration
    const searchInput = document.getElementById(
      'all-included-search',
    ) as HTMLInputElement;
    searchInput.value = 'Story';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const removeSourceChip = target.querySelector(
      '[data-filter-chip="source"]',
    ) as HTMLButtonElement;
    activateButton(removeSourceChip);
    await flushUi();

    const clearAllBtn = findButtonByText('Clear all');
    expect(document.activeElement).toBe(clearAllBtn);

    activateButton(clearAllBtn);
    await flushUi();
    expect(document.activeElement).toBe(searchInput);

    // Removing the sole active source chip restores focus directly to #all-included-search
    activateButton(storySourceBtn);
    await flushUi();
    const soleSourceChip = target.querySelector(
      '[data-filter-chip="source"]',
    ) as HTMLButtonElement;
    activateButton(soleSourceChip);
    await flushUi();
    expect(document.activeElement).toBe(searchInput);

    // 6. Hide list preserves active filters while keeping focus on Browse 130
    activateButton(storySourceBtn);
    await flushUi();
    expect(target.querySelector('[data-filter-chip="source"]')).not.toBeNull();
    const hideListBtn = findButtonByText('Hide list');
    activateButton(hideListBtn);
    await flushUi();

    const browseBtn = findButtonByText('Browse 130');
    expect(browseBtn).toBe(hideListBtn);
    expect(document.activeElement).toBe(browseBtn);
    expect(target.querySelector('[data-filter-chip="source"]')).not.toBeNull();

    // 7. Switching to 1-day window where Systems Journal has 0 stories clears incompatible source filter
    const windowSelect = target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    windowSelect.value = '1';
    windowSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    expect(windowSelect.value).toBe('1');
    expect(target.querySelector('[data-filter-chip="source"]')).toBeNull();
  });

  it('uses PaginationControl and focuses the first newly revealed story link on intermediate and final pages', async () => {
    const { document, target, flushUi, activateButton, findButtonByText } =
      await mountDigestPage({ digest: makeDigestFixture(130) });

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

  it('keeps focus on Refresh via aria-disabled, blocks duplicate clicks, resets pagination on refresh, respects user tab-away, and restores focus across Refresh/Retry view swaps', async () => {
    let pendingResolve: ((res: Response) => void) | null = null;
    let pendingReject: ((err: Error) => void) | null = null;
    let callCount = 0;

    const {
      document,
      target,
      fetchMock,
      flushUi,
      activateButton,
      findButtonByText,
      findButtonByAriaLabel,
    } = await mountDigestPage({
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          return Response.json(makeDigestFixture(75));
        }
        return new Promise<Response>((resolvePromise, rejectPromise) => {
          pendingResolve = resolvePromise;
          pendingReject = rejectPromise;
        });
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Expand pagination to page 2 before refreshing
    activateButton(findButtonByText('Browse 75'));
    await flushUi();
    activateButton(findButtonByText('Show 15 more'));
    await flushUi();
    expect(target.textContent).toContain('Included Story 75');

    // 1. Refresh stays focused with aria-disabled="true" and ignores duplicate clicks
    const refreshBtn = findButtonByAriaLabel('Refresh briefing');
    activateButton(refreshBtn);
    await flushUi();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refreshBtn.hasAttribute('disabled')).toBe(false);
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(refreshBtn);

    refreshBtn.click();
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    pendingResolve!(Response.json(makeDigestFixture(75)));
    await flushUi();

    expect(refreshBtn.getAttribute('aria-disabled')).toBe('false');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('false');
    expect(document.activeElement).toBe(refreshBtn);
    // Pagination reset back to page 1 (60 of 75 stories)
    expect(target.textContent).toContain('Showing 60 of 75 stories');

    // 2. User moves focus to #briefing-window during in-flight refresh -> focus is NOT stolen back
    activateButton(refreshBtn);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const windowSelect = document.getElementById(
      'briefing-window',
    ) as HTMLSelectElement;
    windowSelect.focus();
    expect(document.activeElement).toBe(windowSelect);

    pendingResolve!(Response.json(makeDigestFixture(75)));
    await flushUi();
    expect(document.activeElement).toBe(windowSelect);

    // 3a. Refresh failure with cached briefing falls back to cached briefing and keeps focus on Refresh
    activateButton(refreshBtn);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(4);

    pendingReject!(new Error('Transient network failure'));
    await flushUi();

    expect(target.querySelector('[data-offline-banner]')).not.toBeNull();
    expect(document.activeElement).toBe(refreshBtn);

    // 3b. Refresh failure with no cached briefing swaps out content for error card and restores focus to Retry
    memoryOfflineDb.reset();
    activateButton(refreshBtn);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(5);

    pendingReject!(new Error('Upstream briefing timeout'));
    await flushUi();

    const retryBtn = findButtonByText('Retry');
    expect(document.activeElement).toBe(retryBtn);

    // 4. Clicking Retry moves interim focus to Refresh, restores to Retry if it fails again, and lands on Refresh when it succeeds
    activateButton(retryBtn);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(6);

    const interimRefreshBtn = findButtonByAriaLabel('Refresh briefing');
    expect(document.activeElement).toBe(interimRefreshBtn);

    pendingReject!(new Error('Still unavailable'));
    await flushUi();

    const retryBtnAgain = findButtonByText('Retry');
    expect(document.activeElement).toBe(retryBtnAgain);

    activateButton(retryBtnAgain);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(7);

    pendingResolve!(Response.json(makeDigestFixture(75)));
    await flushUi();

    const recoveredRefreshBtn = findButtonByAriaLabel('Refresh briefing');
    expect(document.activeElement).toBe(recoveredRefreshBtn);
    expect(recoveredRefreshBtn.getAttribute('aria-disabled')).toBe('false');
  });

  it('restores focus across scope reset, historical/expired snapshot return, and triage card removal', async () => {
    const twoStoryFixture = makeBriefingFixture({
      windowDays: 7,
      signature: 'sig-live-7',
      themes: [],
      history: [
        {
          generatedAt: 1_700_000_000_000,
          windowDays: 7,
          headline: 'Live 7d briefing',
          totalArticles: 3,
          deduplicatedArticles: 2,
          signature: 'sig-live-7',
        },
        {
          generatedAt: 1_699_900_000_000,
          windowDays: 7,
          headline: 'Pruned snapshot',
          totalArticles: 2,
          deduplicatedArticles: 2,
          signature: 'sig-expired',
        },
      ],
    });

    const ctx = await mountDigestPage({
      fetchImpl: async (input) => {
        const urlStr = String(input);
        if (urlStr.startsWith('/api/article-state')) {
          return Response.json({
            operationId: 'op-hide',
            changes: [{ changed: true }],
          });
        }
        const parsed = new URL(urlStr, 'http://localhost');
        const sig = parsed.searchParams.get('signature');
        const category = parsed.searchParams.get('category');
        if (sig === 'sig-expired') {
          return Response.json(
            {
              error: 'Saved briefing snapshot is no longer available.',
              code: 'SNAPSHOT_NOT_FOUND',
            },
            { status: 404 },
          );
        }
        return Response.json({
          ...twoStoryFixture,
          category: category ?? null,
        });
      },
    });

    // 1. Scope selection retains focus on #briefing-scope; "All feeds" reset restores focus to #briefing-scope
    const scopeSelect = ctx.document.getElementById(
      'briefing-scope',
    ) as HTMLSelectElement;
    scopeSelect.focus();
    scopeSelect.value = 'category:Work';
    scopeSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
    await ctx.flushUi();
    expect(ctx.document.activeElement).toBe(scopeSelect);

    const resetScopeBtn = ctx.findButtonByAriaLabel(
      'All feeds — reset briefing scope',
    );
    ctx.activateButton(resetScopeBtn);
    await ctx.flushUi();
    expect(ctx.document.activeElement).toBe(scopeSelect);

    // 2. Clicking an expired snapshot focuses "Return to live briefing"; returning focuses Refresh
    const expiredHistoryBtn = Array.from(
      ctx.target.querySelectorAll('button[data-history-window]'),
    ).find((btn) =>
      btn.textContent?.includes('Pruned snapshot'),
    ) as HTMLButtonElement;
    expect(expiredHistoryBtn).toBeDefined();
    ctx.activateButton(expiredHistoryBtn);
    await ctx.flushUi();

    const returnLiveBtn = ctx.findButtonByText('Return to live briefing');
    expect(ctx.document.activeElement).toBe(returnLiveBtn);

    ctx.activateButton(returnLiveBtn);
    await ctx.flushUi();
    const refreshBtn = ctx.findButtonByAriaLabel('Refresh briefing');
    expect(ctx.document.activeElement).toBe(refreshBtn);

    // 3. Hiding a focused card focuses the next visible card's primary link, and hiding the final card falls back to Refresh
    const firstCard = ctx.target.querySelector(
      '[data-digest-card="recommended:art-1"]',
    ) as HTMLElement;
    const hideFirstBtn = firstCard.querySelector(
      'button[aria-label^="Hide "]',
    ) as HTMLButtonElement;
    ctx.activateButton(hideFirstBtn);
    await ctx.flushUi();

    const secondPrimaryLink = ctx.target.querySelector(
      '[data-digest-card="recommended:art-3"] [data-digest-primary-link]',
    ) as HTMLAnchorElement;
    expect(secondPrimaryLink).not.toBeNull();
    expect(ctx.document.activeElement).toBe(secondPrimaryLink);

    const secondCard = ctx.target.querySelector(
      '[data-digest-card="recommended:art-3"]',
    ) as HTMLElement;
    const hideSecondBtn = secondCard.querySelector(
      'button[aria-label^="Hide "]',
    ) as HTMLButtonElement;
    ctx.activateButton(hideSecondBtn);
    await ctx.flushUi();

    expect(ctx.document.activeElement).toBe(refreshBtn);
  });
});
