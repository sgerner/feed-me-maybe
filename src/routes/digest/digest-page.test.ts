import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, transformSync } from 'esbuild';
import { parseHTML } from 'linkedom';
import { compile, compileModule } from 'svelte/compiler';
import { render } from 'svelte/server';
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
import type { OfflineArticle } from '#lib/offline/index.ts';
import {
  SHORTCUT_SHELL_CONTEXT_KEY,
  type ShortcutKeyEvent,
  type ShortcutShellContext,
} from '#lib/utils/keyboard-shortcuts.ts';

interface ClientBundleModule {
  mount: (
    component: unknown,
    options: {
      target: Element;
      props?: Record<string, unknown>;
      context?: Map<unknown, unknown>;
    },
  ) => Record<string, unknown>;
  unmount: (component: Record<string, unknown>) => Promise<void> | void;
  flushSync: (fn?: () => void) => void;
  tick: () => Promise<void>;
  Page: unknown;
  cacheDigest: typeof import('#lib/offline/store.ts').cacheDigest;
  getCachedDigests: typeof import('#lib/offline/store.ts').getCachedDigests;
}

type MemoryOfflineDb = {
  stores: Map<string, Map<string, Record<string, unknown>>>;
  meta: Map<string, string | number>;
  reset: () => void;
};

type DigestTestBridge = {
  page: {
    url: URL;
    data: Record<string, unknown>;
  };
  goto: ReturnType<typeof vi.fn>;
  syncFeeds: ReturnType<typeof vi.fn>;
  addToast: ReturnType<typeof vi.fn>;
};

declare global {
  var __digestOfflineMemory: MemoryOfflineDb | undefined;
  var __digestTestBridge: DigestTestBridge | undefined;
}

const GLOBAL_DOM_KEYS = [
  'window',
  'document',
  'navigator',
  'sessionStorage',
  'localStorage',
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
  const stores = new Map<string, Map<string, Record<string, unknown>>>([
    ['meta', new Map()],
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

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(key) ? (data.get(key) ?? null) : null;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
  };
}

function hasExactVisibleLabelPrefix(
  ariaLabel: string,
  visibleText: string,
): boolean {
  const normAria = ariaLabel.replace(/\s+/g, ' ').trim().toLowerCase();
  const normVisible = visibleText.replace(/\s+/g, ' ').trim().toLowerCase();
  return normAria === normVisible || normAria.startsWith(normVisible);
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

function makeDigestArticle(
  id: string,
  feedId: string,
  feedTitle: string,
  title: string,
  rankScore: number,
  now = 1_760_000_000_000,
  overrides: Partial<DigestArticle> = {},
): DigestArticle {
  return {
    id,
    feed_id: feedId,
    feed_title: feedTitle,
    url: `https://example.com/${id}`,
    title,
    author: 'Staff Reporter',
    summary: `Summary excerpt for ${title}.`,
    published_at: now - 3_600_000,
    fetched_at: now - 3_600_000,
    read: 0,
    saved: 0,
    hidden: 0,
    rank_score: rankScore,
    ...overrides,
  };
}

function makeBriefingFixture(
  overrides: Partial<WeeklyDigestResult> = {},
): WeeklyDigestResult {
  const now = overrides.generatedAt ?? 1_760_000_000_000;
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
    unreadArticles: allArticles.filter((a) => !a.read).length,
    savedArticles: allArticles.filter((a) => Boolean(a.saved)).length,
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
    totalPages: Math.max(1, Math.ceil(allArticles.length / 60)),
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
      visibleUnread: allArticles.filter((a) => !a.read).length,
      read: allArticles.filter((a) => Boolean(a.read)).length,
      unread: allArticles.filter((a) => !a.read).length,
      saved: allArticles.filter((a) => Boolean(a.saved)).length,
      duplicateArticles: 1,
      deduplicatedArticles: Math.max(1, allArticles.length - 1),
    },
    history: [
      {
        generatedAt: now,
        windowDays,
        headline,
        totalArticles: allArticles.length,
        deduplicatedArticles: Math.max(1, allArticles.length - 1),
        signature: `sig-${windowDays}`,
      },
    ],
    deduplicatedArticles: Math.max(1, allArticles.length - 1),
    ...overrides,
    category: overrides.category ?? null,
    feedId: overrides.feedId ?? null,
    signature: overrides.signature ?? `sig-${windowDays}`,
    isHistorical: overrides.isHistorical ?? false,
  };
}

function makeLargeDigestFixture(articleCount = 130): WeeklyDigestResult {
  const now = 1_760_000_000_000;
  const allArticles: DigestArticle[] = Array.from(
    { length: articleCount },
    (_, index) => {
      const n = index + 1;
      const feedIndex = ((index % 3) + 1) as 1 | 2 | 3;
      const feedTitle =
        feedIndex === 1
          ? 'Systems Journal'
          : feedIndex === 2
            ? 'Kernel Weekly'
            : 'Compiler Notes';
      return makeDigestArticle(
        `art-${n}`,
        `feed-${feedIndex}`,
        feedTitle,
        `Included Story ${n}`,
        200 - n,
        now,
        {
          read: index % 2 === 0 ? 0 : 1,
          saved: index === 0 ? 1 : 0,
        },
      );
    },
  );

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

  return makeBriefingFixture({
    headline: 'Systems & Runtime Briefing',
    summary: 'Key updates across systems, kernels, and compilers.',
    allArticles,
    totalArticles: allArticles.length,
    totalFeeds: 3,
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
    briefing: {
      headline: 'Systems & Runtime Briefing',
      summary: 'Key updates across systems, kernels, and compilers.',
      topSignal: [topStory],
      worthYourTime: [secondStory],
      whatChanged: [],
      uncertainty: [],
    },
  });
}

function installLinkedomDom() {
  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_DOM_KEYS) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const parsed = parseHTML(
    '<!doctype html><html><head></head><body><div id="main-content"><div id="app"></div></div></body></html>',
  );
  const { window, document, Event, CustomEvent } = parsed;

  let activeEl: Element | null = document.body;
  let onlineState = true;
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

  Object.defineProperty(document, 'cookie', {
    value: 'feed-me-maybe-csrf=csrf-test-token',
    writable: true,
    configurable: true,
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

  // Ensure click events expose button === 0 for left-click navigation checks
  const origClick = window.HTMLElement.prototype.click;
  window.HTMLElement.prototype.click = function (this: HTMLElement) {
    const isDisabled =
      (this as unknown as { disabled?: boolean }).disabled === true ||
      this.hasAttribute('disabled');
    if (isDisabled) return;
    if (typeof origClick === 'function') {
      const ev = new Event('click', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'button', { value: 0, configurable: true });
      this.dispatchEvent(ev);
      return;
    }
    const ev = new Event('click', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'button', { value: 0, configurable: true });
    this.dispatchEvent(ev);
  };

  const optionProto = window.HTMLOptionElement?.prototype as
    | {
        selected?: boolean;
        value?: string;
        getAttribute: (name: string) => string | null;
        setAttribute: (name: string, val: string) => void;
        removeAttribute: (name: string) => void;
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

  const selectProto = window.HTMLSelectElement?.prototype as unknown as
    | {
        options?: HTMLOptionElement[];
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
      getClientRects?: () => Array<Record<string, number>>;
      scrollIntoView?: (options?: ScrollIntoViewOptions | boolean) => void;
      scrollTo?: () => void;
      animate?: () => {
        cancel: () => void;
        finish: () => void;
        onfinish: null;
        finished: Promise<void>;
      };
    }
  ).getClientRects = function (this: Element) {
    if (this.hasAttribute('hidden')) return [];
    return [
      {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 120,
        bottom: 36,
        width: 120,
        height: 36,
      },
    ];
  };

  (
    window.Element.prototype as unknown as {
      scrollIntoView?: (options?: ScrollIntoViewOptions | boolean) => void;
    }
  ).scrollIntoView = function (
    this: Element,
    options?: ScrollIntoViewOptions | boolean,
  ) {
    scrollCalls.push({ element: this, options });
  };

  (
    window.Element.prototype as unknown as { scrollTo?: () => void }
  ).scrollTo ??= () => {};
  (window as unknown as { scrollTo?: () => void }).scrollTo ??= () => {};
  (
    window as unknown as {
      history?: { replaceState: (s: unknown, t: string, url?: string) => void };
    }
  ).history = {
    replaceState(_state: unknown, _title: string, url?: string) {
      if (url && globalThis.__digestTestBridge) {
        globalThis.__digestTestBridge.page.url = new URL(
          url,
          'http://localhost',
        );
      }
    },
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

  const navigatorStub = {
    userAgent: 'node',
    get onLine() {
      return onlineState;
    },
  };

  const sessionStorageStub = createMemoryStorage();
  const localStorageStub = createMemoryStorage();

  const globalsToStub: Record<string, unknown> = {
    window,
    document,
    navigator: navigatorStub,
    sessionStorage: sessionStorageStub,
    localStorage: localStorageStub,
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
    setOnline(flag: boolean) {
      onlineState = flag;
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

describe('/digest briefing series integration', () => {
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
          name: 'digest-page-stubs',
          setup(builder) {
            builder.onResolve({ filter: /^\$app\/state$/ }, () => ({
              path: '$app/state',
              namespace: 'digest-stub',
            }));
            builder.onResolve({ filter: /^\$app\/navigation$/ }, () => ({
              path: '$app/navigation',
              namespace: 'digest-stub',
            }));
            builder.onResolve({ filter: /^#lib\/feeds\.ts$/ }, () => ({
              path: '#lib/feeds.ts',
              namespace: 'digest-stub',
            }));
            builder.onResolve(
              { filter: /^#lib\/stores\/toast\.svelte\.ts$/ },
              () => ({
                path: '#lib/stores/toast.svelte.ts',
                namespace: 'digest-stub',
              }),
            );
            builder.onLoad(
              { filter: /.*/, namespace: 'digest-stub' },
              (args) => {
                if (args.path === '$app/state') {
                  return {
                    contents: `
                      export const page = {
                        get url() { return globalThis.__digestTestBridge.page.url; },
                        get data() { return globalThis.__digestTestBridge.page.data; },
                      };
                    `,
                    loader: 'js',
                  };
                }
                if (args.path === '$app/navigation') {
                  return {
                    contents: [
                      'export const goto = (...args) => globalThis.__digestTestBridge.goto(...args);',
                      'export const invalidate = async () => {};',
                    ].join('\n'),
                    loader: 'js',
                  };
                }
                if (args.path === '#lib/feeds.ts') {
                  return {
                    contents:
                      'export const syncFeeds = (...args) => globalThis.__digestTestBridge.syncFeeds(...args);',
                    loader: 'js',
                  };
                }
                return {
                  contents:
                    'export const addToast = (...args) => globalThis.__digestTestBridge.addToast(...args);',
                  loader: 'js',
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
            builder.onLoad({ filter: /\.svelte$/ }, (args) => {
              const source = readFileSync(args.path, 'utf8');
              const compiled = compile(source, {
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
    globalThis.__digestOfflineMemory = undefined;
    globalThis.__digestTestBridge = undefined;
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function mountDigestPage(
    options: {
      url?: string;
      pageData?: Record<string, unknown>;
      propsData?: Record<string, unknown>;
      fetchImpl?: (
        url: URL,
        init?: RequestInit,
      ) => Promise<Response> | Response;
    } = {},
  ) {
    const dom = installLinkedomDom();
    cleanupFns.push(() => dom.restore());

    const bridge: DigestTestBridge = {
      page: {
        url: new URL(options.url ?? 'http://localhost/digest'),
        data: {
          userId: 'reader',
          csrfToken: 'csrf-test-token',
          feedCategories: ['Systems', 'Policy'],
          feeds: [
            { id: 'feed-alpha', title: 'Alpha Systems', category: 'Systems' },
            { id: 'feed-beta', title: 'Beta Policy', category: 'Policy' },
            { id: 'feed-gamma', title: 'Gamma Research', category: 'Systems' },
          ],
          ...options.pageData,
        },
      },
      goto: vi.fn(async (target: string | URL) => {
        bridge.page.url = new URL(String(target), 'http://localhost');
      }),
      syncFeeds: vi.fn().mockResolvedValue(undefined),
      addToast: vi.fn(),
    };
    globalThis.__digestTestBridge = bridge;

    const openCachedArticle = vi.fn(async (_article: OfflineArticle) => {});
    let registeredShortcutHandler:
      ((event: ShortcutKeyEvent) => boolean | void) | null = null;
    const shortcutShell: ShortcutShellContext = {
      registerViewHandler(registration) {
        const fn = registration.onShortcut ?? null;
        registeredShortcutHandler = fn;
        return () => {
          if (registeredShortcutHandler === fn) {
            registeredShortcutHandler = null;
          }
        };
      },
      focusMainContent: vi.fn(),
    };

    const defaultDigest = makeBriefingFixture();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const parsed = new URL(String(input), 'http://localhost');
      if (options.fetchImpl) {
        return options.fetchImpl(parsed, init);
      }
      return Response.json(defaultDigest);
    });
    vi.stubGlobal('fetch', fetchMock);

    const mod = (await import(
      `${pathToFileURL(bundlePath).href}?t=${Date.now()}-${Math.random()}`
    )) as ClientBundleModule;

    const instance = mod.mount(mod.Page, {
      target: dom.target,
      props: options.propsData ? { data: options.propsData } : undefined,
      context: new Map<unknown, unknown>([
        ['openCachedArticle', openCachedArticle],
        [SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell],
      ]),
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
      await new Promise((r) => setTimeout(r, 15));
      mod.flushSync();
    }

    mod.flushSync();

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
      bridge,
      fetchMock,
      openCachedArticle,
      triggerShortcut(key: string) {
        if (!registeredShortcutHandler) return false;
        return Boolean(
          registeredShortcutHandler({
            key,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            repeat: false,
            defaultPrevented: false,
            target: dom.document.activeElement,
            preventDefault() {},
          }),
        );
      },
      unmountPage,
      flushUi,
      activateButton,
      findButtonByText,
      findButtonByAriaLabel,
    };
  }

  it('displays "Past 7 days" immediately on mount, supports category/feed scopes, custom history snapshots, and explicit 404 SNAPSHOT_NOT_FOUND without cross-window fallback', async () => {
    let resolveInitial!: (res: Response) => void;
    const requestedPaths: string[] = [];

    // Pre-seed a 7d offline cache to verify an unknown/expired ?signature= 404 NEVER falls back to an unrelated cached briefing!
    const {
      target,
      mod,
      Event,
      flushUi,
      activateButton,
      findButtonByText,
      findButtonByAriaLabel,
    } = await mountDigestPage({
      fetchImpl: (url) => {
        requestedPaths.push(`${url.pathname}${url.search}`);
        if (requestedPaths.length === 1) {
          return new Promise<Response>((res) => {
            resolveInitial = res;
          });
        }
        const sig = url.searchParams.get('signature');
        const days = Number(url.searchParams.get('days') || '7');
        const category = url.searchParams.get('category');
        if (sig === 'sig-expired') {
          return Promise.resolve(
            Response.json(
              {
                error: 'Saved briefing snapshot is no longer available.',
                code: 'SNAPSHOT_NOT_FOUND',
              },
              { status: 404 },
            ),
          );
        }
        if (sig === 'sig-5') {
          return Promise.resolve(
            Response.json(
              makeBriefingFixture({
                windowDays: 5,
                headline: 'Saved 5-day snapshot',
                signature: 'sig-5',
                isHistorical: true,
              }),
            ),
          );
        }
        if (category === 'Systems') {
          return Promise.resolve(
            Response.json(
              makeBriefingFixture({
                windowDays: days,
                category: 'Systems',
                headline: 'Systems Scoped Briefing',
              }),
            ),
          );
        }
        return Promise.resolve(
          Response.json(
            makeBriefingFixture({
              windowDays: days,
              headline: `Live ${days}-day briefing`,
            }),
          ),
        );
      },
    });

    // Immediately on mount (before /api/digest resolves), #briefing-window shows "Past 7 days"
    const windowSelect = target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    expect(windowSelect).not.toBeNull();
    expect(windowSelect.value).toBe('7');
    expect(
      windowSelect.options[windowSelect.selectedIndex]?.textContent?.trim(),
    ).toBe('Past 7 days');

    resolveInitial(
      Response.json(
        makeBriefingFixture({
          windowDays: 7,
          history: [
            {
              generatedAt: 1_760_000_000_000,
              windowDays: 7,
              headline: 'Briefing for 7d',
              totalArticles: 3,
              deduplicatedArticles: 2,
              signature: 'sig-7',
            },
            {
              generatedAt: 1_759_990_000_000,
              windowDays: 1,
              headline: 'Empty 1d run',
              totalArticles: 0,
              deduplicatedArticles: 0,
              signature: 'sig-0',
            },
            {
              generatedAt: 1_759_980_000_000,
              windowDays: 5,
              headline: 'Saved 5-day snapshot',
              totalArticles: 9,
              deduplicatedArticles: 7,
              signature: 'sig-5',
            },
            {
              generatedAt: 1_759_970_000_000,
              windowDays: 14,
              headline: 'Expired 14-day snapshot',
              totalArticles: 6,
              deduplicatedArticles: 5,
              signature: 'sig-expired',
            },
          ],
        }),
      ),
    );
    await flushUi();

    assertAllVisibleLabelsMatchAccessibleNames(target);

    // Zero-story history entry is omitted
    const historyBtns = [
      ...target.querySelectorAll('button[data-history-window]'),
    ];
    expect(
      historyBtns.map((btn) => btn.getAttribute('data-history-window')),
    ).toEqual(['7', '5', '14']);
    expect(target.textContent).not.toContain('Empty 1d run');

    // Reopen historical 5d snapshot via ?days=5&signature=sig-5 -> injects "Past 5 days" and renders Saved snapshot banner
    const fiveDayBtn = target.querySelector(
      'button[data-history-signature="sig-5"]',
    ) as HTMLButtonElement;
    activateButton(fiveDayBtn);
    await flushUi();

    expect(requestedPaths.at(-1)).toBe('/api/digest?days=5&signature=sig-5');
    expect(windowSelect.value).toBe('5');
    expect(
      windowSelect.options[windowSelect.selectedIndex]?.textContent?.trim(),
    ).toBe('Past 5 days');
    expect(target.textContent).toContain('Saved snapshot');
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Saved 5-day snapshot',
    );

    // Attempt to open an expired historical signature -> renders [data-snapshot-unavailable] (NOT offline cache fallback!)
    await mod.cacheDigest('reader', {
      id: 'briefing-14',
      generatedAt: 1_760_000_000_000,
      payload: makeBriefingFixture({
        windowDays: 14,
        headline: 'Cached 14d should not mask expired snapshot',
      }) as unknown as import('#lib/offline/index.ts').OfflineJsonValue,
    });

    // Return to live first so history sidebar is visible, then click expired 14d snapshot
    const returnLiveFromHistorical = findButtonByText(
      'Return to live briefing',
    );
    activateButton(returnLiveFromHistorical);
    await flushUi();
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Live 5-day briefing',
    );

    // Re-seed expired history item on live digest via direct SSR unavailable mount check + client 404 check:
    // Let's also verify scope selection ("category:Systems") and "All feeds" reset!
    const scopeSelect = target.querySelector(
      '#briefing-scope',
    ) as HTMLSelectElement;
    scopeSelect.value = 'category:Systems';
    scopeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    expect(requestedPaths.at(-1)).toBe('/api/digest?days=5&category=Systems');
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Systems Scoped Briefing',
    );

    const resetScopeBtn = findButtonByAriaLabel(
      'All feeds — reset briefing scope',
    );
    activateButton(resetScopeBtn);
    await flushUi();
    expect(requestedPaths.at(-1)).toBe('/api/digest?days=5');
    expect(scopeSelect.value).toBe('');

    // Now test unknown/expired ?signature= returning 404 SNAPSHOT_NOT_FOUND
    const expiredCtx = await mountDigestPage({
      url: 'http://localhost/digest?days=14&signature=sig-expired',
      fetchImpl: async () =>
        Response.json(
          {
            error: 'Saved briefing snapshot is no longer available.',
            code: 'SNAPSHOT_NOT_FOUND',
          },
          { status: 404 },
        ),
    });
    await expiredCtx.flushUi();

    expect(
      expiredCtx.target.querySelector('[data-snapshot-unavailable]'),
    ).not.toBeNull();
    expect(expiredCtx.target.textContent).toContain(
      'Saved snapshot unavailable',
    );
    expect(expiredCtx.target.textContent).not.toContain(
      'Cached 14d should not mask expired snapshot',
    );
    expect(expiredCtx.target.querySelector('[data-offline-banner]')).toBeNull();
  });

  it('coalesces same-window refreshes, aborts stale-window and unmounted flights, caches bounded offline payloads with tail cluster siblings, and opens offline reader with projected summary', async () => {
    const now = 1_760_000_000_000;
    // 75 stories where art-70 (outside top 60!) is a clustered sibling of art-1, and feed-tail-empty has 0 retained stories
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
        { summary: `Projected offline summary for Story ${idx}` },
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
    let staleSevenRefreshSignal: AbortSignal | undefined;
    let unmountSignal: AbortSignal | undefined;
    let resolveStaleSevenRefresh: ((res: Response) => void) | null = null;
    let holdRequests = false;

    const ctx = await mountDigestPage({
      fetchImpl: (url, init) => {
        if (isOffline) {
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        if (holdRequests) {
          unmountSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {});
        }
        const days = Number(url.searchParams.get('days') || '7');
        const isRefresh = url.searchParams.get('refresh') === '1';
        if (days === 7 && isRefresh && resolveStaleSevenRefresh === null) {
          staleSevenRefreshSignal = init?.signal ?? undefined;
          return new Promise<Response>((res) => {
            resolveStaleSevenRefresh = res;
          });
        }
        if (days === 7) {
          return Promise.resolve(Response.json(currentSevenDayPayload));
        }
        return Promise.resolve(
          Response.json(
            makeBriefingFixture({
              windowDays: days,
              headline: `Online ${days}d briefing`,
            }),
          ),
        );
      },
    });
    await ctx.flushUi();

    // Online payload was not mutated by bounded cacheDigest
    expect(onlineSevenDay.allArticles).toHaveLength(75);
    expect(onlineSevenDay.activeFeeds).toHaveLength(3);

    // Start an in-flight 7d refresh, then immediately switch window to 14d -> aborts stale 7d request!
    const refreshBtn = ctx.findButtonByAriaLabel('Refresh briefing');
    ctx.activateButton(refreshBtn);
    ctx.mod.flushSync();
    expect(staleSevenRefreshSignal?.aborted).toBe(false);

    const windowSelect = ctx.target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    windowSelect.value = '14';
    windowSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
    ctx.mod.flushSync();
    expect(staleSevenRefreshSignal?.aborted).toBe(true);

    // Even if stale 7d resolves late, selected window stays 14d
    resolveStaleSevenRefresh!(
      Response.json(
        makeBriefingFixture({
          windowDays: 7,
          headline: 'Stale 7d must be ignored',
        }),
      ),
    );
    await ctx.flushUi();
    expect(windowSelect.value).toBe('14');
    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Online 14d briefing',
    );

    // Clear 14d from offline DB so only 7d is cached, then go offline and request uncached 30d window
    memoryOfflineDb.stores.get('digests')?.delete('reader\u0000briefing-14');
    isOffline = true;
    ctx.setOnline(false);

    windowSelect.value = '30';
    windowSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
    await ctx.flushUi();

    // #briefing-window syncs back to "Past 7 days" and renders cross-window offline banner
    expect(windowSelect.value).toBe('7');
    const offlineBanner = ctx.target.querySelector('[data-offline-banner]');
    expect(offlineBanner).not.toBeNull();
    expect(offlineBanner?.textContent).toContain('Past 30 days');
    expect(offlineBanner?.textContent).toContain('Past 7 days');

    // Bounded offline stories = 60 top-ranked + 1 tail cluster sibling (art-70) = 61; 0-story feed hidden
    expect(ctx.findButtonByText('Browse 61')).toBeDefined();
    expect(ctx.target.textContent).not.toContain('Tail Only Weekly');
    expect(
      ctx.target.querySelector(
        'button[aria-label="Alpha Systems, filter included stories by source (60 stories)"]',
      ),
    ).not.toBeNull();
    expect(
      ctx.target.querySelector(
        'button[aria-label="Beta Policy, filter included stories by source (1 story)"]',
      ),
    ).not.toBeNull();

    // Clicking the recommended story link while offline opens the cached reader modal with projected summary!
    const primaryLink = ctx.target.querySelector(
      '[data-digest-primary-link]',
    ) as HTMLAnchorElement;
    primaryLink.click();
    await ctx.flushUi();
    expect(ctx.openCachedArticle).toHaveBeenCalledTimes(1);
    expect(ctx.openCachedArticle).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'art-1',
        summary: 'Projected offline summary for Story 1',
      }),
    );

    // Reconnect, load newer intentional heuristic 7d briefing, go offline -> selects newer heuristic briefing
    isOffline = false;
    ctx.setOnline(true);
    resolveStaleSevenRefresh = () => {}; // bypass first-refresh hook
    currentSevenDayPayload = makeBriefingFixture({
      windowDays: 7,
      generatedAt: now + 60_000,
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
    ctx.activateButton(ctx.findButtonByAriaLabel('Refresh briefing'));
    await ctx.flushUi();
    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Fresh Deterministic 7d',
    );

    isOffline = true;
    ctx.setOnline(false);
    ctx.activateButton(ctx.findButtonByAriaLabel('Refresh briefing'));
    await ctx.flushUi();
    expect(ctx.target.querySelector('[data-offline-banner]')).not.toBeNull();
    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Fresh Deterministic 7d',
    );

    // Verify unmount aborts active request immediately
    isOffline = false;
    ctx.setOnline(true);
    holdRequests = true;
    ctx.activateButton(ctx.findButtonByAriaLabel('Refresh briefing'));
    ctx.mod.flushSync();
    expect(unmountSignal?.aborted).toBe(false);
    await ctx.unmountPage();
    expect(unmountSignal?.aborted).toBe(true);
  });

  it('supports inline triage (Save, Read, Hide) with Undo restoration and single-key shortcuts', async () => {
    const triageCalls: Array<{
      url: string;
      csrf: string | null;
      body: Record<string, unknown>;
    }> = [];

    const ctx = await mountDigestPage({
      fetchImpl: async (url, init) => {
        if (url.pathname === '/api/article-state') {
          const headers = new Headers(init?.headers);
          const body = JSON.parse(String(init?.body || '{}')) as Record<
            string,
            unknown
          >;
          triageCalls.push({
            url: url.pathname,
            csrf: headers.get('x-csrf-token'),
            body,
          });
          return Response.json({
            operationId: `op-${triageCalls.length}`,
            changes: [{ changed: true }],
          });
        }
        if (url.pathname === '/api/article-state/undo') {
          const headers = new Headers(init?.headers);
          const body = JSON.parse(String(init?.body || '{}')) as Record<
            string,
            unknown
          >;
          triageCalls.push({
            url: url.pathname,
            csrf: headers.get('x-csrf-token'),
            body,
          });
          return Response.json({
            restoredArticleIds: ['art-1'],
          });
        }
        return Response.json(makeBriefingFixture());
      },
    });
    await ctx.flushUi();

    // Save button toggles aria-pressed optimistically and sends CSRF-protected POST
    const saveBtn = ctx.findButtonByAriaLabel(
      'Save Regional grid storage expands capacity',
    );
    expect(saveBtn.getAttribute('aria-pressed')).toBe('false');
    ctx.activateButton(saveBtn);
    await ctx.flushUi();

    expect(saveBtn.getAttribute('aria-pressed')).toBe('true');
    expect(triageCalls.at(-1)).toEqual({
      url: '/api/article-state',
      csrf: 'csrf-test-token',
      body: expect.objectContaining({ articleId: 'art-1', action: 'save' }),
    });

    // Keyboard shortcuts: 'j' advances from focused art-1 card to art-3, 'k' returns to art-1, 'm' marks art-1 read
    expect(ctx.triggerShortcut('j')).toBe(true);
    await ctx.flushUi();
    expect(ctx.document.activeElement?.textContent?.trim()).toBe(
      'Compiler verification pass reduces latency',
    );
    expect(ctx.triggerShortcut('k')).toBe(true);
    await ctx.flushUi();
    expect(ctx.document.activeElement?.textContent?.trim()).toBe(
      'Regional grid storage expands capacity',
    );
    expect(ctx.triggerShortcut('m')).toBe(true);
    await ctx.flushUi();
    expect(triageCalls.at(-1)).toEqual({
      url: '/api/article-state',
      csrf: 'csrf-test-token',
      body: { articleId: 'art-1', action: 'read' },
    });

    const hideBtn = ctx.findButtonByAriaLabel(
      'Hide Regional grid storage expands capacity',
    );
    ctx.activateButton(hideBtn);
    await ctx.flushUi();

    expect(ctx.target.querySelector('[data-article-id="art-1"]')).toBeNull();
    expect(ctx.bridge.addToast).toHaveBeenCalledWith(
      'Hidden',
      'success',
      3000,
      expect.objectContaining({ label: 'Undo' }),
    );

    // Invoking Undo restores the hidden story card in the briefing
    const undoAction = ctx.bridge.addToast.mock.calls.at(-1)?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();
    await ctx.flushUi();
    expect(triageCalls.at(-1)).toEqual({
      url: '/api/article-state/undo',
      csrf: 'csrf-test-token',
      body: { operationId: 'op-3' },
    });
    expect(
      ctx.target.querySelector('[data-article-id="art-1"]'),
    ).not.toBeNull();
  });

  it('moves focus to <h2 id="all-included" tabindex="-1"> across story source, cluster, related, and sidebar source buttons, and manages chip/Hide list/window-switch filters', async () => {
    const largeSevenDay = makeLargeDigestFixture(130);
    const onlyCompilerOneDay = makeBriefingFixture({
      windowDays: 1,
      allArticles: [
        makeDigestArticle(
          'art-day1',
          'feed-3',
          'Compiler Notes',
          'Fresh day-one compiler note',
          95,
        ),
      ],
      activeFeeds: [{ feedId: 'feed-3', title: 'Compiler Notes', count: 1 }],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: 'One Day Briefing',
        summary: 'Single feed window.',
        topSignal: [],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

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
      fetchImpl: async (url) => {
        const days = Number(url.searchParams.get('days') || '7');
        return Response.json(days === 1 ? onlyCompilerOneDay : largeSevenDay);
      },
    });
    await flushUi();

    assertAllVisibleLabelsMatchAccessibleNames(target);

    const heading = document.getElementById('all-included') as HTMLElement;
    expect(heading).not.toBeNull();
    expect(heading.getAttribute('tabindex')).toBe('-1');

    // Multi-source story card renders a single [data-cluster-filter] pill
    const cards = target.querySelectorAll(
      'section[aria-labelledby="start-here"] article',
    );
    expect(cards[0]?.querySelectorAll('[data-cluster-filter]')).toHaveLength(1);

    // 1. Story source button -> scrolls & focuses <h2 id="all-included"> with preventScroll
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

    // 3. Story single-source related pill ("2 related")
    focusCalls.length = 0;
    const relatedBtn = findButtonByAriaLabel(
      '2 related, show 2 clustered stories for Included Story 2',
    );
    activateButton(relatedBtn);
    await flushUi();
    expect(document.activeElement).toBe(heading);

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

    // 5. Hide list collapses list while preserving active Source + Query filters AND keeping focus on Browse {N}
    const searchInput = document.getElementById(
      'all-included-search',
    ) as HTMLInputElement;
    searchInput.value = 'Story';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const hideListBtn = findButtonByText('Hide list');
    activateButton(hideListBtn);
    await flushUi();

    const browseBtn = findButtonByText('Browse 130');
    expect(browseBtn).toBe(hideListBtn);
    expect(document.activeElement).toBe(browseBtn);
    expect(target.querySelector('[data-filter-chip="source"]')).not.toBeNull();
    expect(target.querySelector('[data-filter-chip="query"]')).not.toBeNull();

    // Re-expand list, then remove Source chip -> moves focus to Clear all while Query chip remains!
    activateButton(browseBtn);
    await flushUi();

    const sourceChip = target.querySelector(
      '[data-filter-chip="source"]',
    ) as HTMLButtonElement;
    activateButton(sourceChip);
    await flushUi();

    const clearAllBtn = target.querySelector(
      '[data-clear-all-filters]',
    ) as HTMLButtonElement;
    expect(clearAllBtn).not.toBeNull();
    expect(document.activeElement).toBe(clearAllBtn);

    // Activating Clear all unmounts the chip bar and restores focus to #all-included-search
    activateButton(clearAllBtn);
    await flushUi();
    expect(document.activeElement).toBe(searchInput);

    // Removing the sole active chip also restores focus directly to #all-included-search
    activateButton(storySourceBtn);
    await flushUi();
    const soleChip = target.querySelector(
      '[data-filter-chip="source"]',
    ) as HTMLButtonElement;
    activateButton(soleChip);
    await flushUi();
    expect(document.activeElement).toBe(searchInput);

    // Switching windows clears incompatible source filter (Systems Journal has 0 stories in 1d window)
    activateButton(storySourceBtn);
    await flushUi();
    expect(target.querySelector('[data-filter-chip="source"]')).not.toBeNull();

    const windowSelect = target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    windowSelect.value = '1';
    windowSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();
    expect(target.querySelector('[data-filter-chip="source"]')).toBeNull();
  });

  it('uses PaginationControl to focus newly revealed story links and preserves focus across Refresh, tab-away, and Retry swaps', async () => {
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
          return Response.json(makeLargeDigestFixture(130));
        }
        return new Promise<Response>((resolvePromise, rejectPromise) => {
          pendingResolve = resolvePromise;
          pendingReject = rejectPromise;
        });
      },
    });
    await flushUi();

    // 1. Pagination focus (60 -> 120 -> 130)
    activateButton(findButtonByText('Browse 130'));
    await flushUi();

    expect(target.textContent).toContain('Showing 60 of 130 stories');
    activateButton(findButtonByText('Show 60 more'));
    await flushUi();

    expect(target.textContent).toContain('Showing 120 of 130 stories');
    expect(document.activeElement).toBe(
      document.getElementById('digest-included-title-art-61'),
    );

    activateButton(findButtonByText('Show 10 more'));
    await flushUi();

    expect(
      Array.from(target.querySelectorAll('button')).some((btn) =>
        btn.textContent?.includes('Show '),
      ),
    ).toBe(false);
    expect(document.activeElement).toBe(
      document.getElementById('digest-included-title-art-121'),
    );

    // 2. Refresh keeps focus via aria-disabled="true" and blocks duplicate clicks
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

    pendingResolve!(Response.json(makeLargeDigestFixture(130)));
    await flushUi();

    expect(refreshBtn.getAttribute('aria-disabled')).toBe('false');
    expect(document.activeElement).toBe(refreshBtn);

    // 3. User tabs away to #briefing-window during refresh -> focus is NOT stolen back
    activateButton(refreshBtn);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const windowSelect = document.getElementById(
      'briefing-window',
    ) as HTMLSelectElement;
    windowSelect.focus();
    expect(document.activeElement).toBe(windowSelect);

    pendingResolve!(Response.json(makeLargeDigestFixture(130)));
    await flushUi();
    expect(document.activeElement).toBe(windowSelect);

    // 4. Clear offline cache so a refresh failure swaps header out for error card -> restores focus to Retry, then back to Refresh on recovery
    memoryOfflineDb.reset();
    activateButton(refreshBtn);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(4);

    pendingReject!(new Error('Upstream briefing timeout'));
    await flushUi();

    const retryBtn = findButtonByText('Retry');
    expect(document.activeElement).toBe(retryBtn);

    activateButton(retryBtn);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(document.activeElement).toBe(
      findButtonByAriaLabel('Refresh briefing'),
    );

    pendingReject!(new Error('Still unavailable'));
    await flushUi();

    const retryBtnAgain = findButtonByText('Retry');
    expect(document.activeElement).toBe(retryBtnAgain);

    activateButton(retryBtnAgain);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(6);

    pendingResolve!(Response.json(makeLargeDigestFixture(130)));
    await flushUi();

    const recoveredRefreshBtn = findButtonByAriaLabel('Refresh briefing');
    expect(document.activeElement).toBe(recoveredRefreshBtn);
    expect(recoveredRefreshBtn.getAttribute('aria-disabled')).toBe('false');
  });
});
