import { flushSync, mount, tick, unmount } from 'svelte';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  EMPTY_DIGEST_INCLUSION_COUNTS,
  type DigestArticle,
  type WeeklyDigestResult,
} from '#lib/digest-types.ts';
import { getOfflineMutations } from '#lib/offline/outbox.ts';
import {
  cacheArticles,
  cacheDigest,
  getCachedArticles,
  getCachedDigests,
  persistOfflineGlobalSettings,
} from '#lib/offline/store.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { clearSessionExpired, markSessionExpired } from '#lib/client/auth.ts';
import {
  OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
  OFFLINE_SYNC_RECONCILED_EVENT,
} from '#lib/client/triage.ts';
import {
  SHORTCUT_SHELL_CONTEXT_KEY,
  type ShortcutKeyEvent,
  type ShortcutViewRegistration,
} from '#lib/utils/keyboard-shortcuts.ts';
import { SHELL_FEED_STATE_CONTEXT_KEY } from '#lib/utils/sidebar-state.ts';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';
import Page from './+page.svelte';

vi.mock('$app/state', () => ({
  page: {
    get url() {
      return globalThis.__digestPageBridge!.page.url;
    },
    get data() {
      return globalThis.__digestPageBridge!.page.data;
    },
  },
}));

vi.mock('$app/navigation', () => ({
  goto: async (href: string | URL, opts?: { shallow?: boolean }) => {
    const str = String(href);
    const bridge = globalThis.__digestPageBridge!;
    bridge.gotoCalls.push(str);
    if (bridge.gotoHandler) {
      await bridge.gotoHandler(str, opts);
      return;
    }
    const nextUrl = new URL(str, 'http://localhost');
    if (opts && opts.shallow) {
      bridge.page.shallow = { url: nextUrl };
    } else {
      bridge.page.shallow = null;
      bridge.page.url = nextUrl;
    }
  },
  invalidate: async () => {},
  refreshAll: async () => {},
  beforeNavigate: (cb: (nav: { to?: { url: URL } | null }) => void) => {
    globalThis.__digestPageBridge?.beforeNavigateCallbacks.push(cb);
  },
}));

vi.mock('#lib/feeds.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/feeds.ts')>();
  return {
    ...actual,
    syncFeeds: (...args: unknown[]) =>
      globalThis.__digestPageBridge!.syncFeeds(...args),
  };
});

vi.mock('#lib/offline/db.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/db.ts')>();
  const getBridge = () => globalThis.__digestOfflineMemory!;
  const keyFor = (record: Record<string, unknown> | null | undefined) =>
    String(record?.key ?? record?.id ?? '');
  return {
    ...actual,
    OFFLINE_STORE_NAMES: ['meta', 'articles', 'digests', 'outbox'],
    openOfflineDatabase: async () => null,
    normalizeOfflineScope: (scope: string) => String(scope || '').trim(),
    scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
    getAllRecords: async (name: string) => [
      ...(getBridge().stores.get(name)?.values() ?? []),
    ],
    getMetaValue: async (key: string) => getBridge().meta.get(key),
    getMetaValues: async (keys: readonly string[]) =>
      new Map(keys.map((key) => [key, getBridge().meta.get(key)])),
    putMetaValue: async (key: string, value: string | number) => {
      getBridge().meta.set(key, value);
    },
    putMetaValues: async (
      entries: ReadonlyArray<readonly [string, string | number]>,
    ) => {
      for (const [key, value] of entries) getBridge().meta.set(key, value);
    },
    updateMetaValues: async <T>(
      readKeys: readonly string[],
      compute: (values: ReadonlyMap<string, string | number | undefined>) => {
        writes?: ReadonlyArray<readonly [string, string | number]>;
        result: T;
      },
    ) => {
      const bridgeMeta = getBridge().meta;
      const snapshot = new Map(
        readKeys.map((key) => [key, bridgeMeta.get(key)]),
      );
      const { writes, result } = compute(snapshot);
      if (writes) {
        for (const [key, value] of writes) bridgeMeta.set(key, value);
      }
      return result;
    },
    clearOfflineStores: async () => {
      getBridge().reset();
    },
    putRecords: async (
      name: string,
      records: Array<Record<string, unknown>>,
    ) => {
      const map = getBridge().stores.get(name);
      if (!map) return;
      for (const record of records) map.set(keyFor(record), record);
    },
    replaceRecords: async (
      name: string,
      records: Array<Record<string, unknown>>,
      removed: string[],
    ) => {
      const map = getBridge().stores.get(name);
      if (!map) return;
      for (const key of removed) map.delete(key);
      for (const record of records) map.set(keyFor(record), record);
    },
    commitOutboxBatch: async (
      records: Array<Record<string, unknown>>,
      removed: string[],
      sequenceKey: string,
      nextSequence: number,
    ) => {
      const bridge = getBridge();
      if (bridge.outboxWriteError) {
        throw bridge.outboxWriteError;
      }
      const map = bridge.stores.get('outbox');
      if (map) {
        for (const key of removed) map.delete(key);
        for (const record of records) map.set(keyFor(record), record);
      }
      bridge.meta.set(sequenceKey, nextSequence);
    },
    settleOutboxReplay: async (
      updated: Array<Record<string, unknown> & { id: string }>,
      removedIds: string[],
    ) => {
      const map = getBridge().stores.get('outbox');
      if (!map) return;
      for (const id of removedIds) map.delete(id);
      for (const mutation of updated) {
        if (map.has(mutation.id)) map.set(mutation.id, mutation);
      }
    },
  };
});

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
  SHORTCUT_SHELL_CONTEXT_KEY: unknown;
  SHELL_FEED_STATE_CONTEXT_KEY: unknown;
  cacheArticles: (scope: string, articles: unknown[]) => Promise<void>;
  cacheDigest: (
    scope: string,
    digest: { id: string; generatedAt?: number | null; payload: unknown },
  ) => Promise<void>;
  getCachedDigests: (scope: string, limit?: number) => Promise<unknown[]>;
  getOfflineMutations: (
    scope: string,
  ) => Promise<
    Array<{ articleId: string; type: string; hideOnOpen?: boolean }>
  >;
  persistOfflineGlobalSettings: (
    scope: string,
    settings: { articleOpenMode?: 'app' | 'tab'; hideOnOpen?: boolean },
  ) => Promise<void>;
  getToasts: () => Array<{
    id: number;
    message: string;
    type: string;
    action?: { label: string; run: () => void | Promise<void> };
  }>;
}

interface MemoryOfflineDb {
  stores: Map<string, Map<string, unknown>>;
  meta: Map<string, string | number>;
  outboxWriteError: Error | null;
  reset: () => void;
}

interface DigestPageBridge {
  page: {
    url: URL;
    shallow: { url: URL } | null;
    data: Record<string, unknown>;
  };
  syncFeeds: Mock<(...args: any[]) => any>;
  gotoCalls: string[];
  gotoHandler?: (href: string, opts?: { shallow?: boolean }) => Promise<void>;
  beforeNavigateCallbacks: Array<(nav: { to?: { url: URL } | null }) => void>;
}

declare global {
  var __digestOfflineMemory: MemoryOfflineDb | undefined;
  var __digestPageBridge: DigestPageBridge | undefined;
}

const GLOBAL_DOM_KEYS = [
  'window',
  'document',
  'navigator',
  'localStorage',
  'sessionStorage',
  'Element',
  'HTMLElement',
  'HTMLButtonElement',
  'HTMLHeadingElement',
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
  'KeyboardEvent',
  'MouseEvent',
  'MutationObserver',
  'matchMedia',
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
  const db: MemoryOfflineDb = {
    stores,
    meta,
    outboxWriteError: null,
    reset() {
      for (const map of stores.values()) map.clear();
      meta.clear();
      db.outboxWriteError = null;
    },
  };
  return db;
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function installLinkedomDom() {
  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_DOM_KEYS) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const window = globalThis.window;
  const document = globalThis.document;
  const Event = globalThis.Event;
  const CustomEvent = globalThis.CustomEvent;
  document.head.innerHTML = '';
  document.body.innerHTML =
    '<main id="main-content"><div id="app"></div></main>';
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();

  const focusState: { current: Element | null } = { current: document.body };
  const focusCalls: Array<{ element: Element; options?: FocusOptions }> = [];
  const scrollCalls: Array<{
    element: Element;
    options?: ScrollIntoViewOptions | boolean;
  }> = [];
  const scrollToCalls: Array<{
    target: Element | Window;
    options?: ScrollToOptions;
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
      const activeEl = focusState.current;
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

  window.HTMLElement.prototype.focus = function (
    this: HTMLElement,
    options?: FocusOptions,
  ) {
    const isDisabled =
      (this as unknown as { disabled?: boolean }).disabled === true ||
      this.hasAttribute('disabled');
    if (isDisabled || !this.isConnected) return;
    focusState.current = this;
    focusCalls.push({ element: this, options });
  };

  window.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (focusState.current === this) {
      focusState.current = document.body;
    }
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
      scrollIntoView?: (options?: ScrollIntoViewOptions | boolean) => void;
    }
  ).animate ??= () => ({
    cancel() {},
    finish() {},
    onfinish: null,
    finished: Promise.resolve(),
  });
  (
    window.Element.prototype as unknown as {
      scrollIntoView?: (options?: ScrollIntoViewOptions | boolean) => void;
      scrollTo?: (options?: ScrollToOptions) => void;
      getClientRects?: () => DOMRectList;
    }
  ).scrollIntoView = function (
    this: Element,
    options?: ScrollIntoViewOptions | boolean,
  ) {
    scrollCalls.push({ element: this, options });
  };
  (
    window.Element.prototype as unknown as {
      scrollTo?: (options?: ScrollToOptions) => void;
    }
  ).scrollTo = function (this: Element, options?: ScrollToOptions) {
    scrollToCalls.push({ target: this, options });
  };
  (
    window as unknown as {
      scrollTo?: (options?: ScrollToOptions) => void;
    }
  ).scrollTo = function (options?: ScrollToOptions) {
    scrollToCalls.push({ target: window as unknown as Window, options });
  };
  Object.defineProperty(window.HTMLElement.prototype, 'open', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('open');
    },
    set(this: HTMLElement, flag: boolean) {
      if (flag) this.setAttribute('open', '');
      else this.removeAttribute('open');
    },
  });

  (
    window.Element.prototype as unknown as {
      getClientRects?: () => DOMRectList;
    }
  ).getClientRects = function getClientRects(this: Element) {
    if (!this.isConnected) return [] as unknown as DOMRectList;
    if (this.closest('[hidden]')) return [] as unknown as DOMRectList;
    const enclosingSummary = this.closest('summary');
    let ancestor: Element | null = this.parentElement;
    while (ancestor) {
      const isDetailsOpen =
        (ancestor as unknown as { open?: boolean }).open === true ||
        ancestor.hasAttribute('open');
      if (
        ancestor.tagName === 'DETAILS' &&
        !isDetailsOpen &&
        enclosingSummary?.parentElement !== ancestor
      ) {
        return [] as unknown as DOMRectList;
      }
      ancestor = ancestor.parentElement;
    }
    return [
      { top: 0, left: 0, right: 320, bottom: 80, width: 320, height: 80 },
    ] as unknown as DOMRectList;
  };
  const windowOpenSpy = vi.fn();
  Object.assign(window as unknown as Record<string, unknown>, {
    open: windowOpenSpy,
    localStorage,
    sessionStorage,
  });

  const domGlobals: Record<string, unknown> = {
    window,
    document,
    navigator: window.navigator ?? { userAgent: 'node', onLine: true },
    localStorage,
    sessionStorage,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement ?? window.HTMLElement,
    HTMLHeadingElement: window.HTMLHeadingElement ?? window.HTMLElement,
    HTMLSelectElement: window.HTMLSelectElement ?? window.HTMLElement,
    HTMLOptionElement: window.HTMLOptionElement ?? window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement ?? window.HTMLElement,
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
    matchMedia: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }),
    getComputedStyle: computedStyleStub,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  };
  for (const [key, value] of Object.entries(domGlobals)) {
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  }

  const target = document.getElementById('app') as unknown as HTMLElement;

  return {
    window: window as unknown as Window & typeof globalThis,
    document: document as unknown as Document,
    Event: Event as unknown as typeof globalThis.Event,
    localStorage,
    sessionStorage,
    target,
    focusCalls,
    scrollCalls,
    scrollToCalls,
    windowOpenSpy,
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

const WORD_OR_NUMBER_CHAR = /[\p{L}\p{N}]/u;

function assertAllVisibleLabelsMatchAccessibleNames(root: ParentNode) {
  for (const el of root.querySelectorAll('button, a, summary')) {
    const ariaLabel = el.getAttribute('aria-label');
    if (!ariaLabel) continue;
    const clone = el.cloneNode(true) as HTMLElement;
    for (const hidden of clone.querySelectorAll('[aria-hidden="true"]')) {
      if (!WORD_OR_NUMBER_CHAR.test(hidden.textContent ?? '')) {
        hidden.remove();
      }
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
  now = 1_700_000_000_000,
): DigestArticle {
  return {
    id,
    feed_id: feedId,
    feed_title: feedTitle,
    url: `https://example.com/${id}`,
    title,
    author: 'Staff',
    summary: `Summary for ${title}.`,
    published_at: now - 3_600_000,
    fetched_at: now - 3_600_000,
    read: 0,
    saved: 0,
    hidden: 0,
    rank_score: rankScore,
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
    category: overrides.category ?? null,
    feedId: overrides.feedId ?? null,
    signature: overrides.signature ?? `sig-${windowDays}`,
    isHistorical: overrides.isHistorical ?? false,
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
      visibleUnread: allArticles.length,
      unread: allArticles.length,
      duplicateArticles: 1,
      deduplicatedArticles: Math.max(1, allArticles.length - 1),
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
    deduplicatedArticles: Math.max(1, allArticles.length - 1),
    ...overrides,
  };
}

function makeLargePaginationFixture(count = 130): WeeklyDigestResult {
  const now = 1_760_000_000_000;
  const allArticles: DigestArticle[] = Array.from(
    { length: count },
    (_, idx) => {
      const n = idx + 1;
      const feedIdx = ((idx % 3) + 1) as 1 | 2 | 3;
      const feedTitle =
        feedIdx === 1
          ? 'Systems Journal'
          : feedIdx === 2
            ? 'Kernel Weekly'
            : 'Compiler Notes';
      return makeDigestArticle(
        `art-${n}`,
        `feed-${feedIdx}`,
        feedTitle,
        `Included Story ${n}`,
        200 - idx,
        now - n * 30_000,
      );
    },
  );
  const countFor = (fid: string) =>
    allArticles.filter((a) => a.feed_id === fid).length;
  return makeBriefingFixture({
    generatedAt: now,
    windowDays: 7,
    headline: 'Systems & Runtime Briefing',
    allArticles,
    totalArticles: count,
    activeFeeds: [
      { feedId: 'feed-1', title: 'Systems Journal', count: countFor('feed-1') },
      { feedId: 'feed-2', title: 'Kernel Weekly', count: countFor('feed-2') },
      { feedId: 'feed-3', title: 'Compiler Notes', count: countFor('feed-3') },
    ],
    topStories: [
      {
        article: allArticles[0],
        reason: 'Covered across multiple engineering sources.',
        status: 'new',
        sourceCount: 3,
        relatedArticleIds: ['art-1', 'art-4', 'art-7'],
      },
    ],
    missedStories: [
      {
        article: allArticles[1],
        reason: 'Deep dive on scheduler latency.',
        status: 'ongoing',
        sourceCount: 1,
        relatedArticleIds: ['art-2', 'art-5'],
      },
    ],
    briefing: {
      headline: 'Systems & Runtime Briefing',
      summary: 'Key updates across systems, kernels, and compilers.',
      topSignal: [
        {
          article: allArticles[0],
          reason: 'Covered across multiple engineering sources.',
          status: 'new',
          sourceCount: 3,
          relatedArticleIds: ['art-1', 'art-4', 'art-7'],
        },
      ],
      worthYourTime: [
        {
          article: allArticles[1],
          reason: 'Deep dive on scheduler latency.',
          status: 'ongoing',
          sourceCount: 1,
          relatedArticleIds: ['art-2', 'art-5'],
        },
      ],
      whatChanged: [],
      uncertainty: [],
    },
  });
}

describe('Calm Daily Briefing consolidated client controls, snapshots, offline bounds, and focus', () => {
  const memoryOfflineDb = createMemoryOfflineDb();
  const cleanupFns: Array<() => Promise<void> | void> = [];

  const mod: ClientBundleModule = {
    mount: mount as unknown as ClientBundleModule['mount'],
    unmount: unmount as unknown as ClientBundleModule['unmount'],
    flushSync,
    tick,
    Page,
    SHORTCUT_SHELL_CONTEXT_KEY,
    SHELL_FEED_STATE_CONTEXT_KEY,
    cacheArticles:
      cacheArticles as unknown as ClientBundleModule['cacheArticles'],
    cacheDigest: cacheDigest as unknown as ClientBundleModule['cacheDigest'],
    getCachedDigests:
      getCachedDigests as unknown as ClientBundleModule['getCachedDigests'],
    getOfflineMutations:
      getOfflineMutations as unknown as ClientBundleModule['getOfflineMutations'],
    persistOfflineGlobalSettings:
      persistOfflineGlobalSettings as unknown as ClientBundleModule['persistOfflineGlobalSettings'],
    getToasts: getToasts as unknown as ClientBundleModule['getToasts'],
  };

  beforeEach(() => {
    memoryOfflineDb.reset();
    globalThis.__digestOfflineMemory = memoryOfflineDb;
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
  });

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    globalThis.__digestOfflineMemory = undefined;
    globalThis.__digestPageBridge = undefined;
    vi.unstubAllGlobals();
  });

  async function mountDigestPage(
    fetchHandler: (url: URL, init?: RequestInit) => Promise<Response>,
    options: {
      initialUrl?: string;
      pageData?: Record<string, unknown>;
      ssrData?: Record<string, unknown>;
      buildContext?: (mod: ClientBundleModule) => Map<unknown, unknown>;
      gotoHandler?: (
        href: string,
        opts?: { shallow?: boolean },
      ) => Promise<void>;
      initialSessionStorage?: Record<string, string>;
    } = {},
  ) {
    const dom = installLinkedomDom();
    if (options.initialSessionStorage) {
      for (const [k, v] of Object.entries(options.initialSessionStorage)) {
        dom.sessionStorage.setItem(k, v);
      }
    }
    cleanupFns.push(() => dom.restore());

    const bridge: DigestPageBridge = {
      page: {
        url: new URL(options.initialUrl ?? 'http://localhost/digest'),
        shallow: null,
        data: {
          userId: 'reader',
          feedCategories: ['Work', 'News'],
          feeds: [
            { id: 'feed-alpha', title: 'Alpha Systems', category: 'Work' },
            { id: 'feed-beta', title: 'Beta Policy', category: 'News' },
          ],
          ...options.pageData,
        },
      },
      syncFeeds: vi.fn().mockResolvedValue(undefined),
      gotoCalls: [],
      gotoHandler: options.gotoHandler,
      beforeNavigateCallbacks: [],
    };
    globalThis.__digestPageBridge = bridge;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = new URL(String(input), 'http://localhost');
      return fetchHandler(parsed, init);
    });
    vi.stubGlobal('fetch', fetchMock);

    let registeredViewHandler: ShortcutViewRegistration | null = null;
    const context = new Map<unknown, unknown>([
      [
        mod.SHORTCUT_SHELL_CONTEXT_KEY,
        {
          registerViewHandler(handler: ShortcutViewRegistration) {
            registeredViewHandler = handler;
            return () => {
              if (registeredViewHandler === handler) {
                registeredViewHandler = null;
              }
            };
          },
          focusMainContent: () => false,
        },
      ],
      ...(options.buildContext
        ? Array.from(options.buildContext(mod).entries())
        : []),
    ]);

    const instance = mod.mount(mod.Page, {
      target: dom.target,
      props: options.ssrData ? { data: options.ssrData } : {},
      context,
    });
    let unmounted = false;
    const unmountPage = async () => {
      if (unmounted) return;
      unmounted = true;
      await mod.unmount(instance);
    };
    cleanupFns.push(unmountPage);
    mod.flushSync();

    async function flushUi() {
      mod.flushSync();
      for (let i = 0; i < 6; i += 1) {
        await mod.tick();
        await Promise.resolve();
      }
      await new Promise((r) => setTimeout(r, 15));
      mod.flushSync();
    }

    function activateButton(button: HTMLButtonElement) {
      button.focus();
      button.dispatchEvent(new dom.Event('click', { bubbles: true }));
    }

    function findButtonByText(label: string): HTMLButtonElement {
      const match = Array.from(dom.target.querySelectorAll('button')).find(
        (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === label,
      );
      if (!match) throw new Error(`Button "${label}" not found`);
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

    function triggerShortcut(
      key: string,
      overrides: Partial<ShortcutKeyEvent> = {},
    ): boolean {
      let defaultPrevented = false;
      const event: ShortcutKeyEvent = {
        key,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        isComposing: false,
        repeat: false,
        target: dom.document.activeElement,
        get defaultPrevented() {
          return defaultPrevented;
        },
        preventDefault() {
          defaultPrevented = true;
        },
        ...overrides,
      };
      return Boolean(registeredViewHandler?.onShortcut?.(event));
    }

    function pressShortcut(key: string): {
      handled: boolean;
      defaultPrevented: boolean;
    } {
      if (!registeredViewHandler?.onShortcut) {
        throw new Error('No shortcut handler registered on /digest');
      }
      let prevented = false;
      const handled = Boolean(
        registeredViewHandler.onShortcut({
          key,
          shiftKey: false,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          isComposing: false,
          repeat: false,
          target: dom.document.activeElement,
          defaultPrevented: false,
          preventDefault() {
            prevented = true;
          },
        }),
      );
      return { handled, defaultPrevented: prevented };
    }

    return {
      ...dom,
      mod,
      bridge,
      fetchMock,
      unmountPage,
      flushUi,
      activateButton,
      findButtonByText,
      findButtonByAriaLabel,
      triggerShortcut,
      pressShortcut,
    };
  }

  it('displays "Past 7 days" immediately on mount, opens historical snapshots, prunes zero-story history, and renders explicit Snapshot unavailable without live fallback', async () => {
    let resolveInitial!: (res: Response) => void;
    const requestedUrls: string[] = [];

    const { target, mod, Event, flushUi, activateButton, findButtonByText } =
      await mountDigestPage((url) => {
        requestedUrls.push(url.search);
        const sig = url.searchParams.get('signature');
        if (sig === 'sig-expired') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                code: 'SNAPSHOT_UNAVAILABLE',
                error: 'This saved briefing snapshot is no longer available.',
              }),
              {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
              },
            ),
          );
        }
        const days = Number(url.searchParams.get('days') || '7');
        if (requestedUrls.length === 1) {
          return new Promise<Response>((res) => {
            resolveInitial = res;
          });
        }
        return Promise.resolve(
          Response.json(
            makeBriefingFixture({
              windowDays: days,
              signature: sig || `sig-${days}`,
              isHistorical: Boolean(sig),
              headline: sig
                ? `Saved ${days}-day snapshot`
                : `Live ${days}-day briefing`,
            }),
          ),
        );
      });

    const select = target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect(select.value).toBe('7');
    expect(select.options[select.selectedIndex]?.textContent?.trim()).toBe(
      'Past 7 days',
    );

    resolveInitial(
      Response.json(
        makeBriefingFixture({
          windowDays: 7,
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
            {
              generatedAt: 1_699_970_000_000,
              windowDays: 14,
              headline: 'Evicted older snapshot',
              totalArticles: 4,
              deduplicatedArticles: 4,
              signature: 'sig-expired',
            },
          ],
        }),
      ),
    );
    await flushUi();

    assertAllVisibleLabelsMatchAccessibleNames(target);
    const historyButtons = [
      ...target.querySelectorAll('button[data-history-window]'),
    ];
    expect(
      historyButtons.map((btn) => btn.getAttribute('data-history-window')),
    ).toEqual(['7', '5', '14']);
    expect(target.textContent).not.toContain('Empty 1d run');

    // Clicking the custom 5-day history entry opens the saved snapshot (?days=5&signature=sig-5)
    const fiveDayHistoryBtn = target.querySelector(
      'button[data-history-window="5"]',
    ) as HTMLButtonElement;
    fiveDayHistoryBtn.dispatchEvent(new Event('click', { bubbles: true }));
    await flushUi();

    expect(requestedUrls).toEqual(['?days=7', '?days=5&signature=sig-5']);
    expect(select.value).toBe('5');
    expect(select.options[select.selectedIndex]?.textContent?.trim()).toBe(
      'Past 5 days',
    );
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Saved 5-day snapshot',
    );

    // Clicking an evicted snapshot (404 SNAPSHOT_UNAVAILABLE) renders Snapshot unavailable and does NOT fall through to live generation
    const expiredHistoryBtn = target.querySelector(
      'button[data-history-window="14"]',
    ) as HTMLButtonElement;
    if (expiredHistoryBtn) {
      expiredHistoryBtn.dispatchEvent(new Event('click', { bubbles: true }));
      await flushUi();
      expect(target.textContent).toContain('Snapshot unavailable');
      const returnBtn = findButtonByText('Return to live briefing');
      activateButton(returnBtn);
      await flushUi();
      expect(target.querySelector('h1')?.textContent?.trim()).toBe(
        'Live 14-day briefing',
      );
    }

    // Also verify SSR snapshotUnavailable initial state renders zero /api/digest fetches until user clicks Return to live briefing
    const ssrFetches: string[] = [];
    const ssrCtx = await mountDigestPage(
      async (url) => {
        ssrFetches.push(url.search);
        return Response.json(
          makeBriefingFixture({
            windowDays: 7,
            category: 'Work',
            headline: 'Live Work Briefing',
          }),
        );
      },
      {
        initialUrl:
          'http://localhost/digest?category=Work&signature=gone-sig-42',
        ssrData: {
          snapshotUnavailable: true,
          requestedSignature: 'gone-sig-42',
          windowDays: 7,
          category: 'Work',
          feedId: null,
        },
      },
    );
    await ssrCtx.flushUi();
    expect(ssrFetches).toEqual([]);
    expect(
      ssrCtx.target.querySelector('[data-snapshot-unavailable]'),
    ).not.toBeNull();
    expect(ssrCtx.target.textContent).toContain(
      'Saved briefing snapshot unavailable',
    );
    ssrCtx.activateButton(ssrCtx.findButtonByText('Return to live briefing'));
    await ssrCtx.flushUi();
    expect(ssrFetches).toEqual(['?days=7&category=Work']);
    expect(ssrCtx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Live Work Briefing',
    );
    expect(ssrCtx.document.activeElement).toBe(
      ssrCtx.findButtonByAriaLabel('Refresh briefing'),
    );
    await mod.tick();
  });

  it('syncs #briefing-window, renders cross-window offline banner, retains tail cluster siblings, reconciles offline counts, and selects newer heuristic caches', async () => {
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

    const { target, Event, flushUi } = await mountDigestPage(async (url) => {
      if (isOffline) {
        throw new TypeError('Failed to fetch');
      }
      const days = Number(url.searchParams.get('days') || '7');
      if (days === 7) {
        return Response.json(currentSevenDayPayload);
      }
      return Response.json(makeBriefingFixture({ windowDays: days }));
    });
    await flushUi();

    expect(onlineSevenDay.allArticles).toHaveLength(75);
    expect(onlineSevenDay.activeFeeds).toHaveLength(3);
    expect(target.querySelector('[data-offline-banner]')).toBeNull();

    // Go offline and request uncached 30-day window -> falls back to cached 7-day window in same scope
    isOffline = true;
    const select = target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    select.value = '30';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    expect(select.value).toBe('7');
    expect(select.options[select.selectedIndex]?.textContent?.trim()).toBe(
      'Past 7 days',
    );
    const offlineBanner = target.querySelector('[data-offline-banner]');
    expect(offlineBanner).not.toBeNull();
    expect(offlineBanner?.textContent).toContain('Past 30 days');
    expect(offlineBanner?.textContent).toContain('Past 7 days');

    const browseBtn = [
      ...target.querySelectorAll(
        'section[aria-labelledby="all-included"] button',
      ),
    ].find((btn) => btn.textContent?.includes('Browse')) as HTMLButtonElement;
    expect(browseBtn?.textContent?.trim()).toBe('Browse 61');
    expect(target.textContent).not.toContain('Tail Only Weekly');

    const clusterButtons = target.querySelectorAll(
      'article button[data-cluster-filter]',
    );
    expect(clusterButtons).toHaveLength(1);
    (clusterButtons[0] as HTMLButtonElement).dispatchEvent(
      new Event('click', { bubbles: true }),
    );
    await flushUi();

    const includedSection = target.querySelector(
      'section[aria-labelledby="all-included"]',
    )!;
    expect(includedSection.textContent).toContain('Story 1 headline');
    expect(includedSection.textContent).toContain('Story 70 headline');
    assertAllVisibleLabelsMatchAccessibleNames(target);

    // Reconnect, disable AI, load fresh deterministic 7d briefing, then go offline again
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

    const refreshBtn = target.querySelector(
      'button[aria-label="Refresh briefing"]',
    ) as HTMLButtonElement;
    refreshBtn.dispatchEvent(new Event('click', { bubbles: true }));
    await flushUi();
    expect(target.querySelector('[data-offline-banner]')).toBeNull();
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Fresh Deterministic 7d',
    );

    isOffline = true;
    refreshBtn.dispatchEvent(new Event('click', { bubbles: true }));
    await flushUi();

    expect(target.querySelector('[data-offline-banner]')).not.toBeNull();
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Fresh Deterministic 7d',
    );
  });

  it('renders one cluster button per card, preserves active filters on Hide list, restores chip dismissal focus, and clears stale filters on window change', async () => {
    const sevenDay = makeBriefingFixture({ windowDays: 7 });
    const onlyGamma = makeDigestArticle(
      'art-gamma-only',
      'feed-gamma',
      'Gamma Research',
      'Fresh day-one compiler note',
      91,
    );
    const oneDay = makeBriefingFixture({
      windowDays: 1,
      allArticles: [onlyGamma],
      activeFeeds: [
        { feedId: 'feed-gamma', title: 'Gamma Research', count: 1 },
      ],
      topStories: [
        {
          article: onlyGamma,
          reason: 'Today only.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-gamma-only'],
        },
      ],
      briefing: {
        headline: 'One Day Briefing',
        summary: 'Single feed window.',
        topSignal: [
          {
            article: onlyGamma,
            reason: 'Today only.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-gamma-only'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

    const { document, target, Event, flushUi, activateButton } =
      await mountDigestPage(async (url) => {
        const days = Number(url.searchParams.get('days') || '7');
        return Response.json(days === 1 ? oneDay : sevenDay);
      });
    await flushUi();

    const firstCard = target.querySelector(
      'section[aria-labelledby="start-here"] article',
    )!;
    expect(firstCard.querySelectorAll('[data-cluster-filter]')).toHaveLength(1);
    expect(firstCard.textContent).toContain('2 sources');
    expect(firstCard.textContent).not.toContain('+1 related');

    const clusterBtn = firstCard.querySelector(
      '[data-cluster-filter]',
    ) as HTMLButtonElement;
    activateButton(clusterBtn);
    await flushUi();

    const heading = document.getElementById('all-included') as HTMLElement;
    expect(document.activeElement).toBe(heading);

    const searchInput = target.querySelector(
      '#all-included-search',
    ) as HTMLInputElement;
    searchInput.value = 'Beta';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    assertAllVisibleLabelsMatchAccessibleNames(target);
    expect(target.querySelector('[data-filter-chip="cluster"]')).not.toBeNull();
    expect(target.querySelector('[data-filter-chip="query"]')).not.toBeNull();

    const includedSection = target.querySelector(
      'section[aria-labelledby="all-included"]',
    )!;
    expect(includedSection.querySelectorAll('article')).toHaveLength(1);

    // Hide list collapses list while keeping focus on Browse {N} AND preserving active filters
    const toggleListBtn = [...includedSection.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Hide list',
    ) as HTMLButtonElement;
    activateButton(toggleListBtn);
    await flushUi();

    expect(includedSection.querySelectorAll('article')).toHaveLength(0);
    expect(target.querySelector('[data-filter-chip="cluster"]')).not.toBeNull();
    expect(target.querySelector('[data-filter-chip="query"]')).not.toBeNull();
    expect(document.activeElement).toBe(toggleListBtn);

    activateButton(toggleListBtn);
    await flushUi();
    expect(includedSection.querySelectorAll('article')).toHaveLength(1);

    // Dismiss Filter: chip -> focus moves to Clear all while Cluster: chip remains active
    const queryChip = target.querySelector(
      '[data-filter-chip="query"]',
    ) as HTMLButtonElement;
    activateButton(queryChip);
    await flushUi();

    const clearAllBtn = target.querySelector(
      '[data-clear-all-filters]',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(clearAllBtn);
    expect(target.querySelector('[data-filter-chip="query"]')).toBeNull();
    expect(target.querySelector('[data-filter-chip="cluster"]')).not.toBeNull();

    // Dismiss remaining Cluster: chip -> chip bar unmounts and focus moves to #all-included-search
    const clusterChip = target.querySelector(
      '[data-filter-chip="cluster"]',
    ) as HTMLButtonElement;
    activateButton(clusterChip);
    await flushUi();
    expect(target.querySelector('[data-filter-chip="cluster"]')).toBeNull();
    expect(document.activeElement).toBe(searchInput);

    // Activate Alpha Systems source filter, then switch to 1d window where Alpha has 0 stories -> clears stale source filter
    const alphaSourceBtn = target.querySelector(
      'button[aria-label^="Alpha Systems, filter included stories"]',
    ) as HTMLButtonElement;
    activateButton(alphaSourceBtn);
    await flushUi();
    expect(target.querySelector('[data-filter-chip="source"]')).not.toBeNull();

    const select = target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    select.focus();
    select.value = '1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    expect(select.value).toBe('1');
    expect(document.activeElement).toBe(select);
    expect(target.querySelector('[data-filter-chip="source"]')).toBeNull();
    expect(includedSection.querySelectorAll('article')).toHaveLength(1);
  });

  it('moves focus across filter jumps, focuses newly revealed story links on pagination, and preserves Refresh/Cancel/Retry focus', async () => {
    let pendingResolve: ((res: Response) => void) | null = null;
    let pendingReject: ((err: Error) => void) | null = null;
    let callCount = 0;

    const {
      document,
      target,
      focusCalls,
      scrollCalls,
      fetchMock,
      unmountPage,
      flushUi,
      activateButton,
      findButtonByText,
      findButtonByAriaLabel,
    } = await mountDigestPage(async (_url, _init) => {
      callCount += 1;
      if (callCount === 1) {
        return Response.json(makeLargePaginationFixture(130));
      }
      return new Promise<Response>((resolvePromise, rejectPromise) => {
        pendingResolve = resolvePromise;
        pendingReject = rejectPromise;
      });
    });
    await flushUi();

    const heading = document.getElementById('all-included') as HTMLElement;
    expect(heading.getAttribute('tabindex')).toBe('-1');

    // 1. Story source button jumps focus to <h2 id="all-included" tabindex="-1"> with preventScroll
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

    // Clear source filter and test PaginationControl focus restoration across intermediate & final pages
    activateButton(
      target.querySelector('[data-clear-all-filters]') as HTMLButtonElement,
    );
    await flushUi();

    expect(target.textContent).toContain('Showing 60 of 130 stories');
    const show60MoreBtn = findButtonByText('Show 60 more');
    activateButton(show60MoreBtn);
    await flushUi();

    expect(target.textContent).toContain('Showing 120 of 130 stories');
    expect(document.activeElement).toBe(
      document.getElementById('digest-included-title-art-61'),
    );

    const show10MoreBtn = findButtonByText('Show 10 more');
    activateButton(show10MoreBtn);
    await flushUi();
    expect(document.activeElement).toBe(
      document.getElementById('digest-included-title-art-121'),
    );

    // 2. Refresh swaps in-place to an active Cancel button, aborts on click while preserving loaded briefing, and respects user tab-away
    const refreshBtn = findButtonByAriaLabel('Refresh briefing');
    activateButton(refreshBtn);
    await flushUi();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondFetchInit = fetchMock.mock.calls[1]?.[1] as
      RequestInit | undefined;
    expect(refreshBtn.hasAttribute('disabled')).toBe(false);
    expect(refreshBtn.hasAttribute('aria-disabled')).toBe(false);
    expect(refreshBtn.getAttribute('aria-label')).toBe('Cancel briefing');
    expect(refreshBtn.textContent?.replace(/\s+/g, ' ').trim()).toBe('Cancel');
    expect(document.activeElement).toBe(refreshBtn);
    assertAllVisibleLabelsMatchAccessibleNames(target);

    // Clicking Cancel aborts the active fetch, clears busy state, preserves the loaded 130-story briefing, and restores focus to Refresh
    activateButton(refreshBtn);
    await flushUi();
    expect(secondFetchInit?.signal?.aborted).toBe(true);
    expect(refreshBtn.getAttribute('aria-label')).toBe('Refresh briefing');
    expect(target.querySelector('[aria-busy="true"]')).toBeNull();
    expect(target.textContent?.replace(/\s+/g, ' ')).toContain(
      '130 eligible stories',
    );
    expect(target.textContent).toContain('Included Story 130');
    expect(document.activeElement).toBe(refreshBtn);

    // Starting a new refresh and letting it resolve keeps focus on Refresh briefing
    activateButton(refreshBtn);
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(refreshBtn.getAttribute('aria-label')).toBe('Cancel briefing');
    pendingResolve!(Response.json(makeLargePaginationFixture(20)));
    await flushUi();
    expect(refreshBtn.getAttribute('aria-label')).toBe('Refresh briefing');
    expect(document.activeElement).toBe(refreshBtn);

    // Tab away during in-flight refresh -> focus is NOT stolen back
    activateButton(refreshBtn);
    await flushUi();
    const windowSelect = document.getElementById(
      'briefing-window',
    ) as HTMLSelectElement;
    windowSelect.focus();
    pendingResolve!(Response.json(makeLargePaginationFixture(20)));
    await flushUi();
    expect(document.activeElement).toBe(windowSelect);

    // 3. Refresh error when no offline cache exists -> swaps to error card and focuses Retry, then recovers to Refresh
    memoryOfflineDb.reset();
    activateButton(refreshBtn);
    await flushUi();
    pendingReject!(new Error('Upstream briefing timeout'));
    await flushUi();

    const retryBtn = findButtonByText('Retry');
    expect(document.activeElement).toBe(retryBtn);

    activateButton(retryBtn);
    await flushUi();
    pendingResolve!(Response.json(makeLargePaginationFixture(20)));
    await flushUi();

    const recoveredRefreshBtn = findButtonByAriaLabel('Refresh briefing');
    expect(document.activeElement).toBe(recoveredRefreshBtn);

    await unmountPage();
  });

  it('preserves saved-story membership and order across SSR signature hydration, history switches, and offline restore', async () => {
    memoryOfflineDb.reset();
    const now = 1_760_000_000_000;
    // Build 65 snapshot stories where saved generation order intentionally disagrees with current rank_score:
    // snap-1 has rank_score 1 (demoted after generation), snap-2 has rank_score 999 (boosted after generation),
    // and snap-61..snap-65 have higher rank_score (500+) than snap-3..snap-60 so any client score re-sort would corrupt both membership and order!
    const snapshotArticles: DigestArticle[] = Array.from(
      { length: 65 },
      (_, idx) => {
        const n = idx + 1;
        const driftedRankScore =
          n === 1 ? 1 : n === 2 ? 999 : n > 60 ? 500 + n : 200 - n;
        return makeDigestArticle(
          `snap-${n}`,
          'feed-alpha',
          'Alpha Systems',
          `Saved Snapshot Story ${n}`,
          driftedRankScore,
          now - n * 60_000,
        );
      },
    );
    const savedSnapshot = makeBriefingFixture({
      generatedAt: now - 86_400_000,
      windowDays: 7,
      signature: 'sig-saved-65',
      isHistorical: true,
      headline: 'Saved 65-Story Snapshot',
      totalArticles: 65,
      allArticles: snapshotArticles,
      themes: [
        {
          name: 'Alpha Coverage',
          summary: '2 articles centered on Alpha Coverage.',
          articles: [snapshotArticles[0], snapshotArticles[1]],
        },
      ],
      topStories: [
        {
          article: snapshotArticles[0],
          reason: 'Original lead story.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['snap-1'],
        },
      ],
      missedStories: [
        {
          article: snapshotArticles[2],
          reason: 'Original third story.',
          status: 'ongoing',
          sourceCount: 1,
          relatedArticleIds: ['snap-3'],
        },
      ],
      briefing: {
        headline: 'Saved 65-Story Snapshot',
        summary: 'Saved historical summary.',
        topSignal: [
          {
            article: snapshotArticles[0],
            reason: 'Original lead story.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['snap-1'],
          },
        ],
        worthYourTime: [
          {
            article: snapshotArticles[2],
            reason: 'Original third story.',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['snap-3'],
          },
        ],
        whatChanged: [],
        uncertainty: [],
      },
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Systems', count: 65 },
      ],
      history: [
        {
          generatedAt: now,
          windowDays: 7,
          headline: 'Live 7-Day Briefing',
          totalArticles: 3,
          deduplicatedArticles: 2,
          signature: 'sig-live-7',
        },
        {
          generatedAt: now - 86_400_000,
          windowDays: 7,
          headline: 'Saved 65-Story Snapshot',
          totalArticles: 65,
          deduplicatedArticles: 65,
          signature: 'sig-saved-65',
        },
      ],
    });
    const liveSevenDay = makeBriefingFixture({
      generatedAt: now,
      windowDays: 7,
      signature: 'sig-live-7',
      isHistorical: false,
      headline: 'Live 7-Day Briefing',
      history: savedSnapshot.history,
    });

    let isOffline = false;
    const fetchedSearches: string[] = [];

    const ctx = await mountDigestPage(
      async (url) => {
        fetchedSearches.push(url.search);
        if (isOffline) {
          throw new TypeError('Failed to fetch');
        }
        const sig = url.searchParams.get('signature');
        if (sig === 'sig-saved-65') {
          return Response.json(savedSnapshot);
        }
        return Response.json(liveSevenDay);
      },
      {
        initialUrl:
          'http://localhost/digest?days=7&signature=sig-saved-65&refresh=1',
        ssrData: savedSnapshot,
      },
    );
    await ctx.flushUi();

    // SSR ?signature= with &refresh=1 must NOT trigger a redundant client fetch on mount
    expect(fetchedSearches).toEqual([]);
    expect(ctx.target.querySelector('[data-snapshot-banner]')).not.toBeNull();
    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Saved 65-Story Snapshot',
    );

    // Return to live briefing while online -> caches live 7d without overwriting sig-saved-65
    ctx.activateButton(ctx.findButtonByText('Return to live briefing'));
    await ctx.flushUi();
    expect(fetchedSearches).toEqual(['?days=7']);
    expect(ctx.target.querySelector('[data-snapshot-banner]')).toBeNull();
    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Live 7-Day Briefing',
    );

    // Go offline and click Saved 65-Story Snapshot in Briefing history -> restores exact 1..60 order and membership!
    isOffline = true;
    const savedHistoryBtn = ctx.target.querySelector(
      'button[data-history-signature="sig-saved-65"]',
    ) as HTMLButtonElement;
    expect(savedHistoryBtn).not.toBeNull();
    ctx.activateButton(savedHistoryBtn);
    await ctx.flushUi();

    expect(ctx.target.querySelector('[data-offline-banner]')).not.toBeNull();
    expect(ctx.target.querySelector('[data-snapshot-banner]')).not.toBeNull();
    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Saved 65-Story Snapshot',
    );

    const browseBtn = [
      ...ctx.target.querySelectorAll(
        'section[aria-labelledby="all-included"] button',
      ),
    ].find((btn) => btn.textContent?.includes('Browse')) as HTMLButtonElement;
    expect(browseBtn?.textContent?.trim()).toBe('Browse 60');
    ctx.activateButton(browseBtn);
    await ctx.flushUi();

    const renderedIncludedIds = [
      ...ctx.target.querySelectorAll(
        'section[aria-labelledby="all-included"] article[data-article-id]',
      ),
    ].map((el) => el.getAttribute('data-article-id'));
    expect(renderedIncludedIds).toEqual(
      Array.from({ length: 60 }, (_, idx) => `snap-${idx + 1}`),
    );

    // Clicking the latest history item (sig-live-7, cached with isHistorical: false) while offline still renders [data-snapshot-banner],
    // and Return to live briefing restores the live cached 7d briefing without [data-snapshot-banner]!
    const latestHistoryBtn = ctx.target.querySelector(
      'button[data-history-signature="sig-live-7"]',
    ) as HTMLButtonElement;
    ctx.activateButton(latestHistoryBtn);
    await ctx.flushUi();
    expect(ctx.target.querySelector('[data-snapshot-banner]')).not.toBeNull();

    ctx.activateButton(ctx.findButtonByText('Return to live briefing'));
    await ctx.flushUi();
    expect(ctx.target.querySelector('[data-snapshot-banner]')).toBeNull();
    expect(ctx.target.querySelector('[data-offline-banner]')).not.toBeNull();
    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Live 7-Day Briefing',
    );

    await ctx.unmountPage();
  });

  it('filters stories from the cached global briefing when selecting a category or feed offline and resets via All feeds', async () => {
    memoryOfflineDb.reset();
    const now = 1_760_000_000_000;
    const engStory1 = {
      ...makeDigestArticle(
        'eng-1',
        'feed-eng-1',
        'Systems Journal',
        'Zero-copy SQLite WAL snapshots under load',
        96,
        now,
      ),
      feed_category: 'Engineering',
    };
    const engStory2 = {
      ...makeDigestArticle(
        'eng-2',
        'feed-eng-2',
        'Compiler Weekly',
        'Incremental Cranelift codegen pass',
        91,
        now - 3_600_000,
      ),
      feed_category: 'Engineering',
    };
    const policyStory = {
      ...makeDigestArticle(
        'pol-1',
        'feed-policy',
        'Grid Policy Dispatch',
        'Interconnection queue reform finalized',
        89,
        now - 7_200_000,
      ),
      feed_category: 'Policy',
    };

    const globalSevenDay = makeBriefingFixture({
      generatedAt: now,
      windowDays: 7,
      headline: 'Global Weekly Synthesis',
      allArticles: [engStory1, engStory2, policyStory],
      totalArticles: 3,
      totalFeeds: 3,
      activeFeeds: [
        { feedId: 'feed-eng-1', title: 'Systems Journal', count: 1 },
        { feedId: 'feed-eng-2', title: 'Compiler Weekly', count: 1 },
        { feedId: 'feed-policy', title: 'Grid Policy Dispatch', count: 1 },
      ],
      topStories: [
        {
          article: engStory1,
          reason: 'Top systems throughput analysis.',
          status: 'new',
          sourceCount: 2,
          relatedArticleIds: ['eng-1', 'pol-1'],
        },
      ],
      missedStories: [
        {
          article: policyStory,
          reason: 'Key regulatory update.',
          status: 'ongoing',
          sourceCount: 1,
          relatedArticleIds: ['pol-1'],
        },
      ],
      briefing: {
        headline: 'Global Weekly Synthesis',
        summary: 'Engineering and policy highlights across three feeds.',
        topSignal: [
          {
            article: engStory1,
            reason: 'Top systems throughput analysis.',
            status: 'new',
            sourceCount: 2,
            relatedArticleIds: ['eng-1', 'pol-1'],
          },
          {
            article: policyStory,
            reason: 'Key regulatory update.',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['pol-1'],
          },
        ],
        worthYourTime: [
          {
            article: engStory2,
            reason: 'Compiler architecture deep dive.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['eng-2'],
          },
        ],
        whatChanged: [],
        uncertainty: [],
      },
    });

    let isOffline = false;
    const ctx = await mountDigestPage(
      async () => {
        if (isOffline) {
          throw new TypeError('Failed to fetch');
        }
        return Response.json(globalSevenDay);
      },
      {
        pageData: {
          userId: 'reader',
          feedCategories: ['Engineering', 'Policy'],
          feeds: [
            {
              id: 'feed-eng-1',
              title: 'Systems Journal',
              category: 'Engineering',
            },
            {
              id: 'feed-eng-2',
              title: 'Compiler Weekly',
              category: 'Engineering',
            },
            {
              id: 'feed-policy',
              title: 'Grid Policy Dispatch',
              category: 'Policy',
            },
          ],
        },
      },
    );
    await ctx.flushUi();

    expect(ctx.target.querySelector('[data-offline-banner]')).toBeNull();
    expect(ctx.target.textContent).toContain(
      'Zero-copy SQLite WAL snapshots under load',
    );
    expect(ctx.target.textContent).toContain(
      'Interconnection queue reform finalized',
    );

    // Go offline and select Category: Engineering in #briefing-scope (no dedicated category cache exists)
    isOffline = true;
    const scopeSelect = ctx.target.querySelector(
      '#briefing-scope',
    ) as HTMLSelectElement;
    scopeSelect.value = 'category:Engineering';
    scopeSelect.dispatchEvent(
      new ctx.target.ownerDocument.defaultView!.Event('change', {
        bubbles: true,
      }),
    );
    await ctx.flushUi();

    const offlineBanner = ctx.target.querySelector(
      '[data-offline-banner]',
    ) as HTMLElement;
    expect(offlineBanner).not.toBeNull();
    const bannerText =
      offlineBanner.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    expect(bannerText).toContain('Scoped offline cache');
    expect(bannerText).toContain(
      'Offline mode: showing 2 Engineering stories filtered from your cached Past 7 days briefing.',
    );
    const pageText = ctx.target.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    expect(pageText).toContain('Category: Engineering');
    expect(pageText).toContain('2 stories cached offline');
    expect(ctx.target.textContent).toContain(
      'Zero-copy SQLite WAL snapshots under load',
    );
    expect(ctx.target.textContent).toContain(
      'Incremental Cranelift codegen pass',
    );
    expect(ctx.target.textContent).not.toContain(
      'Interconnection queue reform finalized',
    );

    // Verify every visible button, link, and summary label matches accessible name (WCAG 2.5.3)
    assertAllVisibleLabelsMatchAccessibleNames(ctx.target);

    // Select Feed: Grid Policy Dispatch while offline -> filters to that feed's story
    scopeSelect.value = 'feed:feed-policy';
    scopeSelect.dispatchEvent(
      new ctx.target.ownerDocument.defaultView!.Event('change', {
        bubbles: true,
      }),
    );
    await ctx.flushUi();

    expect(
      ctx.target.querySelector('[data-offline-banner]')?.textContent,
    ).toContain('Scoped offline cache');
    expect(ctx.target.textContent).toContain(
      'Interconnection queue reform finalized',
    );
    expect(ctx.target.textContent).not.toContain(
      'Zero-copy SQLite WAL snapshots under load',
    );

    // Click inline All feeds reset button inside Scoped offline cache banner -> restores global cached briefing
    const bannerResetBtn = ctx.target.querySelector(
      '[data-offline-banner] button',
    ) as HTMLButtonElement;
    expect(bannerResetBtn?.textContent?.trim()).toBe('All feeds');
    ctx.activateButton(bannerResetBtn);
    await ctx.flushUi();

    expect(
      ctx.target.querySelector('[data-offline-banner]')?.textContent,
    ).toContain('Offline cache');
    expect(
      ctx.target.querySelector('[data-offline-banner]')?.textContent,
    ).not.toContain('Scoped offline cache');
    expect(ctx.target.textContent).toContain(
      'Zero-copy SQLite WAL snapshots under load',
    );
    expect(ctx.target.textContent).toContain(
      'Interconnection queue reform finalized',
    );

    await ctx.unmountPage();
  });

  it('restores snapshot focus across empty-window unmounts, populated windows, shifted history keys, reduced motion, tab-away, and superseded fetches', async () => {
    const now = 1_760_000_000_000;
    const savedHistoryEntry = {
      generatedAt: now - 86_400_000,
      windowDays: 7,
      headline: 'Saved Yesterday Briefing',
      totalArticles: 3,
      deduplicatedArticles: 2,
      signature: 'sig-yesterday',
    };
    const emptyLive = makeBriefingFixture({
      generatedAt: now,
      windowDays: 1,
      signature: 'sig-empty-1',
      isHistorical: false,
      synthesisStatus: 'empty',
      headline: 'Quiet Past Day',
      totalArticles: 0,
      allArticles: [],
      themes: [],
      topStories: [],
      missedStories: [],
      activeFeeds: [],
      briefing: {
        headline: 'Quiet Past Day',
        summary: 'Nothing arrived yet.',
        topSignal: [],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      history: [savedHistoryEntry],
    });
    const populatedSnapshot = makeBriefingFixture({
      generatedAt: now - 86_400_000,
      windowDays: 7,
      signature: 'sig-yesterday',
      isHistorical: true,
      headline: 'Saved Yesterday Briefing',
      history: [
        {
          generatedAt: now,
          windowDays: 7,
          headline: 'Live Seven Day Briefing',
          totalArticles: 3,
          deduplicatedArticles: 2,
          signature: 'sig-live-7',
        },
        savedHistoryEntry,
      ],
    });
    const shiftedHistorySnapshot = makeBriefingFixture({
      generatedAt: now - 86_400_000,
      windowDays: 7,
      signature: 'sig-yesterday',
      isHistorical: true,
      headline: 'Saved Yesterday Briefing',
      history: [
        {
          generatedAt: now + 60_000,
          windowDays: 3,
          headline: 'Newer Three Day Briefing',
          totalArticles: 4,
          deduplicatedArticles: 3,
          signature: 'sig-newest-3',
        },
        {
          generatedAt: now,
          windowDays: 7,
          headline: 'Live Seven Day Briefing',
          totalArticles: 3,
          deduplicatedArticles: 2,
          signature: 'sig-live-7',
        },
        savedHistoryEntry,
      ],
    });
    const nonHistoricalSnapshotFallback = makeBriefingFixture({
      generatedAt: now,
      windowDays: 7,
      signature: 'sig-live-7',
      isHistorical: false,
      headline: 'Live Seven Day Briefing',
      history: shiftedHistorySnapshot.history,
    });

    let deferredSnapshotResolve: ((res: Response) => void) | null = null;
    let nextSnapshotMode:
      'populated' | 'shifted' | 'non-historical' | 'deferred' = 'populated';

    const ctx = await mountDigestPage(
      async (url) => {
        const sig = url.searchParams.get('signature');
        const days = Number(url.searchParams.get('days') || '1');
        if (!sig) {
          return Response.json(
            days === 1
              ? emptyLive
              : makeBriefingFixture({
                  generatedAt: now,
                  windowDays: days,
                  signature: `sig-live-${days}`,
                  isHistorical: false,
                  headline: `Live ${days}d Briefing`,
                  history: populatedSnapshot.history,
                }),
          );
        }
        if (nextSnapshotMode === 'deferred') {
          return new Promise<Response>((res) => {
            deferredSnapshotResolve = res;
          });
        }
        if (nextSnapshotMode === 'shifted') {
          return Response.json(shiftedHistorySnapshot);
        }
        if (nextSnapshotMode === 'non-historical') {
          return Response.json(nonHistoricalSnapshotFallback);
        }
        return Response.json(populatedSnapshot);
      },
      { initialUrl: 'http://localhost/digest?days=1' },
    );
    await ctx.flushUi();

    const digestHeading = ctx.document.getElementById(
      'digest-heading',
    ) as HTMLElement;
    expect(digestHeading).not.toBeNull();
    expect(digestHeading.getAttribute('tabindex')).toBe('-1');

    // 1. Empty-window Briefing history aside unmounts when opening populated snapshot -> focuses Return to live briefing with preventScroll
    expect(
      ctx.target.querySelector('aside[aria-label="Briefing history"]'),
    ).not.toBeNull();
    ctx.focusCalls.length = 0;
    ctx.scrollToCalls.length = 0;
    const emptyWindowHistoryBtn = ctx.target.querySelector(
      'button[data-history-signature="sig-yesterday"]',
    ) as HTMLButtonElement;
    ctx.activateButton(emptyWindowHistoryBtn);
    await ctx.flushUi();

    expect(
      ctx.target.querySelector('aside[aria-label="Briefing history"]'),
    ).toBeNull();
    const returnBtn = ctx.findButtonByText('Return to live briefing');
    expect(ctx.document.activeElement).toBe(returnBtn);
    expect(ctx.focusCalls.at(-1)).toEqual({
      element: returnBtn,
      options: { preventScroll: true },
    });
    expect(ctx.scrollToCalls).toContainEqual({
      target: ctx.document.getElementById('main-content')!,
      options: { top: 0, behavior: 'smooth' },
    });

    // Return to live 7-day populated briefing
    ctx.activateButton(returnBtn);
    await ctx.flushUi();
    expect(ctx.target.querySelector('[data-snapshot-banner]')).toBeNull();

    // 2. Populated-window + shifted-index history keys + prefers-reduced-motion: reduce
    (ctx.window as unknown as { matchMedia?: unknown }).matchMedia = (
      query: string,
    ) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      addEventListener() {},
      removeEventListener() {},
    });

    const olderBtnBeforeShift = ctx.target.querySelector(
      'button[data-history-signature="sig-yesterday"]',
    ) as HTMLButtonElement;
    const liveBtnBeforeShift = ctx.target.querySelector(
      'button[data-history-signature="sig-live-7"]',
    ) as HTMLButtonElement;
    expect(olderBtnBeforeShift).not.toBeNull();
    expect(liveBtnBeforeShift).not.toBeNull();

    nextSnapshotMode = 'shifted';
    ctx.focusCalls.length = 0;
    ctx.scrollToCalls.length = 0;
    ctx.activateButton(olderBtnBeforeShift);
    await ctx.flushUi();

    // Signature keying keeps exact button instances connected even when prepended history shifts indices
    expect(
      ctx.target.querySelector(
        'button[data-history-signature="sig-yesterday"]',
      ),
    ).toBe(olderBtnBeforeShift);
    expect(
      ctx.target.querySelector('button[data-history-signature="sig-live-7"]'),
    ).toBe(liveBtnBeforeShift);
    expect(olderBtnBeforeShift.isConnected).toBe(true);

    const shiftedReturnBtn = ctx.findButtonByText('Return to live briefing');
    expect(ctx.document.activeElement).toBe(shiftedReturnBtn);
    expect(ctx.focusCalls.at(-1)).toEqual({
      element: shiftedReturnBtn,
      options: { preventScroll: true },
    });
    expect(ctx.scrollToCalls).toContainEqual({
      target: ctx.document.getElementById('main-content')!,
      options: { top: 0, behavior: 'auto' },
    });

    // 3. Fallback to #digest-heading when snapshot payload omits [data-snapshot-banner] (isHistorical: false)
    nextSnapshotMode = 'non-historical';
    ctx.focusCalls.length = 0;
    ctx.activateButton(liveBtnBeforeShift);
    await ctx.flushUi();
    expect(ctx.target.querySelector('[data-snapshot-banner]')).toBeNull();
    expect(ctx.document.activeElement).toBe(digestHeading);
    expect(ctx.focusCalls.at(-1)).toEqual({
      element: digestHeading,
      options: { preventScroll: true },
    });

    // 4. Tab-away preservation while loadDigest is in flight
    nextSnapshotMode = 'deferred';
    ctx.activateButton(olderBtnBeforeShift);
    const scopeSelect = ctx.document.getElementById(
      'briefing-scope',
    ) as HTMLSelectElement;
    scopeSelect.focus();
    expect(ctx.document.activeElement).toBe(scopeSelect);
    deferredSnapshotResolve!(Response.json(populatedSnapshot));
    await ctx.flushUi();
    expect(ctx.document.activeElement).toBe(scopeSelect);

    // 5. Stale superseded snapshot request skips scroll and focus updates
    nextSnapshotMode = 'deferred';
    ctx.activateButton(olderBtnBeforeShift);
    const staleResolve = deferredSnapshotResolve!;
    const windowSelect = ctx.document.getElementById(
      'briefing-window',
    ) as HTMLSelectElement;
    windowSelect.focus();
    windowSelect.value = '14';
    windowSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
    await ctx.flushUi();
    expect(ctx.document.activeElement).toBe(windowSelect);

    ctx.focusCalls.length = 0;
    ctx.scrollToCalls.length = 0;
    staleResolve(Response.json(populatedSnapshot));
    await ctx.flushUi();
    expect(ctx.scrollToCalls).toEqual([]);
    expect(ctx.focusCalls).toEqual([]);
    expect(ctx.document.activeElement).toBe(windowSelect);

    await ctx.unmountPage();
  });

  it('hands off final-story triage focus across Hide, Dislike, h, and x with #all-included, #digest-heading, Refresh fallbacks, closed <details>, and error rollback', async () => {
    const now = 1_760_000_000_000;
    const makeSingleRecommendedWithIncludedFixture = (leadId: string) => {
      const lead = makeDigestArticle(
        leadId,
        'feed-alpha',
        'Alpha Systems',
        `Lead Story ${leadId}`,
        95,
        now,
      );
      const collapsedOnly = makeDigestArticle(
        `${leadId}-collapsed`,
        'feed-beta',
        'Beta Policy',
        `Collapsed Story ${leadId}`,
        70,
        now - 60_000,
      );
      return makeBriefingFixture({
        generatedAt: now,
        windowDays: 7,
        signature: `sig-${leadId}`,
        totalArticles: 2,
        allArticles: [lead, collapsedOnly],
        themes: [
          {
            name: 'Systems',
            summary: 'Duplicate lead card across sections.',
            articles: [lead],
          },
        ],
        topStories: [
          {
            article: lead,
            reason: 'Primary signal.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: [lead.id],
          },
        ],
        missedStories: [],
        briefing: {
          headline: `Briefing ${leadId}`,
          summary: 'Summary.',
          topSignal: [
            {
              article: lead,
              reason: 'Primary signal.',
              status: 'new',
              sourceCount: 1,
              relatedArticleIds: [lead.id],
            },
          ],
          worthYourTime: [],
          whatChanged: [],
          uncertainty: [],
        },
      });
    };

    const makeSoleStoryFixture = (
      id: string,
      includeClosedThemeExtra = false,
    ) => {
      const sole = makeDigestArticle(
        id,
        'feed-alpha',
        'Alpha Systems',
        `Sole Story ${id}`,
        95,
        now,
      );
      const closedExtra = makeDigestArticle(
        `${id}-closed-theme`,
        'feed-beta',
        'Beta Policy',
        `Closed Theme Story ${id}`,
        80,
        now - 30_000,
      );
      const allArticles = includeClosedThemeExtra
        ? [sole, closedExtra]
        : [sole];
      return makeBriefingFixture({
        generatedAt: now,
        windowDays: 7,
        signature: `sig-sole-${id}`,
        totalArticles: allArticles.length,
        allArticles,
        themes: includeClosedThemeExtra
          ? [
              {
                name: 'Closed Theme',
                summary: 'Hidden when <details> closes.',
                articles: [closedExtra],
              },
            ]
          : [],
        topStories: [
          {
            article: sole,
            reason: 'Only visible story.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: [sole.id],
          },
        ],
        missedStories: [],
        briefing: {
          headline: `Sole Briefing ${id}`,
          summary: 'Single story window.',
          topSignal: [
            {
              article: sole,
              reason: 'Only visible story.',
              status: 'new',
              sourceCount: 1,
              relatedArticleIds: [sole.id],
            },
          ],
          worthYourTime: [],
          whatChanged: [],
          uncertainty: [],
        },
      });
    };

    let currentDigestPayload = makeBriefingFixture({ windowDays: 7 });
    let shouldFailTriage = false;
    let deferredTriageReject: ((err: Error) => void) | null = null;

    const ctx = await mountDigestPage(async (url) => {
      if (url.pathname === '/api/article-state') {
        if (deferredTriageReject !== null) {
          return new Promise<Response>((_res, rej) => {
            deferredTriageReject = rej;
          });
        }
        if (shouldFailTriage) {
          return new Response(JSON.stringify({ error: 'Validation failure' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return Response.json({
          operationId: 'op-ok',
          changes: [
            {
              changed: true,
              after: {
                read: false,
                saved: false,
                hidden: true,
                thumbsUp: false,
                thumbsDown: false,
              },
            },
          ],
        });
      }
      return Response.json(currentDigestPayload);
    });
    await ctx.flushUi();

    // 1. Prioritizes activeEl containment over stale focusedCardKey on non-final card removal
    const firstPrimaryLink = ctx.target.querySelector(
      '[data-digest-card="recommended:art-1"] [data-digest-primary-link]',
    ) as HTMLAnchorElement;
    firstPrimaryLink.focus();
    firstPrimaryLink.dispatchEvent(new ctx.Event('focusin', { bubbles: true }));
    await ctx.flushUi();

    // Focus Hide on second recommended card (art-3) WITHOUT dispatching focusin so focusedCardKey stays recommended:art-1
    const secondCardHideBtn = ctx.target.querySelector(
      '[data-digest-card="recommended:art-3"] button[aria-label^="Hide "]',
    ) as HTMLButtonElement;
    secondCardHideBtn.focus();
    secondCardHideBtn.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    await ctx.flushUi();

    expect(ctx.document.activeElement).not.toBe(ctx.document.body);
    expect(
      ctx.document.activeElement?.hasAttribute('data-digest-primary-link'),
    ).toBe(true);

    async function loadFixture(nextPayload: WeeklyDigestResult) {
      currentDigestPayload = nextPayload;
      const refreshBtn = ctx.findButtonByAriaLabel('Refresh briefing');
      ctx.activateButton(refreshBtn);
      await ctx.flushUi();
    }

    // 2. Collapsed All included fallback (digest.totalArticles > 0) across Hide, Dislike, h, and x (including duplicate section cards)
    for (const triggerMode of ['Hide', 'Dislike', 'h', 'x'] as const) {
      await loadFixture(
        makeSingleRecommendedWithIncludedFixture(`inc-${triggerMode}`),
      );
      ctx.focusCalls.length = 0;
      ctx.scrollCalls.length = 0;

      if (triggerMode === 'Hide') {
        const themeHideBtn = ctx.target.querySelector(
          `[data-digest-card="theme:0:inc-${triggerMode}"] button[aria-label^="Hide "]`,
        ) as HTMLButtonElement;
        ctx.activateButton(themeHideBtn);
      } else if (triggerMode === 'Dislike') {
        const recDislikeBtn = ctx.target.querySelector(
          `[data-digest-card="recommended:inc-${triggerMode}"] button[aria-label^="Dislike and hide "]`,
        ) as HTMLButtonElement;
        ctx.activateButton(recDislikeBtn);
      } else {
        const primaryLink = ctx.target.querySelector(
          `[data-digest-card="recommended:inc-${triggerMode}"] [data-digest-primary-link]`,
        ) as HTMLAnchorElement;
        primaryLink.focus();
        expect(ctx.triggerShortcut(triggerMode)).toBe(true);
      }
      await ctx.flushUi();

      const allIncludedHeading = ctx.document.getElementById(
        'all-included',
      ) as HTMLElement;
      expect(allIncludedHeading).not.toBeNull();
      expect(ctx.document.activeElement).toBe(allIncludedHeading);
      expect(ctx.scrollCalls).toContainEqual({
        element: allIncludedHeading,
        options: { behavior: 'smooth', block: 'start' },
      });
      expect(ctx.focusCalls.at(-1)).toEqual({
        element: allIncludedHeading,
        options: { preventScroll: true },
      });
    }

    // 3. Closed <details> returns empty getClientRects() for hidden content (while keeping <summary> visible) -> falls back to #all-included
    await loadFixture(makeSoleStoryFixture('closed-details', true));
    const relatedThemesDetails = ctx.target.querySelector(
      'aside[aria-label="Themes and source coverage"] details',
    ) as HTMLElement;
    relatedThemesDetails.removeAttribute('open');
    Object.defineProperty(relatedThemesDetails, 'open', {
      configurable: true,
      get: () => false,
      set: () => {},
    });
    const closedSummary = relatedThemesDetails.querySelector(
      'summary',
    ) as HTMLElement;
    const closedCard = ctx.target.querySelector(
      '[data-digest-card="theme:0:closed-details-closed-theme"]',
    ) as HTMLElement;
    expect(closedSummary.getClientRects()).toHaveLength(1);
    expect(closedCard.getClientRects()).toHaveLength(0);

    const soleHideWithClosedTheme = ctx.target.querySelector(
      '[data-digest-card="recommended:closed-details"] button[aria-label^="Hide "]',
    ) as HTMLButtonElement;
    ctx.activateButton(soleHideWithClosedTheme);
    await ctx.flushUi();
    expect(ctx.document.activeElement).toBe(
      ctx.document.getElementById('all-included'),
    );

    // 4. Empty-briefing fallback (digest.totalArticles === 0) across Hide, Dislike, h, and x -> scrolls to top and focuses #digest-heading
    for (const triggerMode of ['Hide', 'Dislike', 'h', 'x'] as const) {
      await loadFixture(makeSoleStoryFixture(`empty-${triggerMode}`));
      ctx.focusCalls.length = 0;
      ctx.scrollToCalls.length = 0;

      if (triggerMode === 'Hide') {
        const btn = ctx.findButtonByAriaLabel(
          `Hide Sole Story empty-${triggerMode}`,
        );
        ctx.activateButton(btn);
      } else if (triggerMode === 'Dislike') {
        const btn = ctx.findButtonByAriaLabel(
          `Dislike and hide Sole Story empty-${triggerMode}`,
        );
        ctx.activateButton(btn);
      } else {
        const link = ctx.target.querySelector(
          `[data-digest-card="recommended:empty-${triggerMode}"] [data-digest-primary-link]`,
        ) as HTMLAnchorElement;
        link.focus();
        expect(ctx.triggerShortcut(triggerMode)).toBe(true);
      }
      await ctx.flushUi();

      const digestHeading = ctx.document.getElementById(
        'digest-heading',
      ) as HTMLElement;
      expect(ctx.document.getElementById('all-included')).toBeNull();
      expect(ctx.document.activeElement).toBe(digestHeading);
      expect(ctx.focusCalls.at(-1)).toEqual({
        element: digestHeading,
        options: { preventScroll: true },
      });
      expect(ctx.scrollToCalls).toContainEqual({
        target: ctx.document.getElementById('main-content')!,
        options: { top: 0, behavior: 'smooth' },
      });
    }

    // 5. Falls back to Refresh briefing when #digest-heading is hidden
    await loadFixture(makeSoleStoryFixture('refresh-fallback'));
    const headingEl = ctx.document.getElementById(
      'digest-heading',
    ) as HTMLElement;
    headingEl.setAttribute('hidden', '');
    ctx.activateButton(
      ctx.findButtonByAriaLabel('Hide Sole Story refresh-fallback'),
    );
    await ctx.flushUi();
    expect(ctx.document.activeElement).toBe(
      ctx.findButtonByAriaLabel('Refresh briefing'),
    );
    headingEl.removeAttribute('hidden');

    // 6. Error rollback restores previousDigest and refocuses restored card [data-digest-primary-link], while respecting tab-away
    await loadFixture(makeSoleStoryFixture('rollback-err'));
    shouldFailTriage = true;
    ctx.focusCalls.length = 0;
    ctx.activateButton(
      ctx.findButtonByAriaLabel('Hide Sole Story rollback-err'),
    );
    await ctx.flushUi();

    const restoredLink = ctx.target.querySelector(
      '[data-digest-card="recommended:rollback-err"] [data-digest-primary-link]',
    ) as HTMLAnchorElement;
    expect(restoredLink).not.toBeNull();
    expect(ctx.document.activeElement).toBe(restoredLink);
    expect(ctx.focusCalls.at(-1)).toEqual({
      element: restoredLink,
      options: { preventScroll: true },
    });

    // Tab away during in-flight triage failure -> keeps user focus on #briefing-scope
    shouldFailTriage = false;
    deferredTriageReject = () => undefined;
    ctx.activateButton(
      ctx.findButtonByAriaLabel('Dislike and hide Sole Story rollback-err'),
    );
    await ctx.flushUi();
    const scopeSelect = ctx.document.getElementById(
      'briefing-scope',
    ) as HTMLSelectElement;
    scopeSelect.focus();
    const rejectFn = deferredTriageReject as (err: Error) => void;
    deferredTriageReject = null;
    rejectFn(new Error('Network failure'));
    await ctx.flushUi();
    expect(ctx.document.activeElement).toBe(scopeSelect);

    await ctx.unmountPage();
  });

  it('renders LoadingState and active Cancel button during Retry after initial error and Return to live briefing from snapshotUnavailable without flashing Quiet window or zero stories', async () => {
    memoryOfflineDb.reset();

    let pendingResolve: ((res: Response) => void) | null = null;
    let pendingSignal: AbortSignal | undefined;
    let mode: 'fail-immediately' | 'hold' = 'fail-immediately';

    const errorCtx = await mountDigestPage(async (_url, init) => {
      pendingSignal = init?.signal ?? undefined;
      if (mode === 'fail-immediately') {
        return new Response('Upstream synthesis error', { status: 502 });
      }
      return await new Promise<Response>((resolve, reject) => {
        pendingResolve = resolve;
        init?.signal?.addEventListener(
          'abort',
          () => {
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      });
    });

    const normalizedText = (root: Element) =>
      (root.textContent ?? '').replace(/\s+/g, ' ');

    await errorCtx.flushUi();
    expect(normalizedText(errorCtx.target)).toContain('Briefing unavailable');
    expect(normalizedText(errorCtx.target)).toContain('Past 7 days');
    expect(normalizedText(errorCtx.target)).not.toContain('Quiet window');
    expect(normalizedText(errorCtx.target)).not.toContain('0 eligible');

    // Retry from initial failure -> shows LoadingState + active Cancel button, never Quiet window or 0 stories
    mode = 'hold';
    const retryBtn = errorCtx.findButtonByText('Retry');
    errorCtx.activateButton(retryBtn);
    await errorCtx.flushUi();

    const loadingRegion = errorCtx.target.querySelector(
      '[role="status"][aria-busy="true"]',
    );
    expect(loadingRegion).not.toBeNull();
    expect(loadingRegion?.textContent).toContain('Loading briefing');
    const cancelBtn = errorCtx.findButtonByAriaLabel('Cancel briefing');
    expect(cancelBtn.hasAttribute('disabled')).toBe(false);
    expect(document.activeElement).toBe(cancelBtn);
    expect(normalizedText(errorCtx.target)).toContain('Past 7 days');
    expect(normalizedText(errorCtx.target)).not.toContain('Quiet window');
    expect(normalizedText(errorCtx.target)).not.toContain(
      'Nothing needs your attention yet',
    );
    expect(normalizedText(errorCtx.target)).not.toContain('0 eligible');
    assertAllVisibleLabelsMatchAccessibleNames(errorCtx.target);

    // Cancel before any briefing has resolved -> aborts request, clears busy state, focuses Retry without showing Quiet window
    const retrySignal = pendingSignal;
    errorCtx.activateButton(cancelBtn);
    await errorCtx.flushUi();
    expect(retrySignal?.aborted).toBe(true);
    expect(errorCtx.target.querySelector('[aria-busy="true"]')).toBeNull();
    expect(normalizedText(errorCtx.target)).toContain(
      'Briefing request canceled.',
    );
    expect(normalizedText(errorCtx.target)).not.toContain('Quiet window');
    expect(normalizedText(errorCtx.target)).not.toContain('0 eligible');
    const retryAfterCancel = errorCtx.findButtonByText('Retry');
    expect(document.activeElement).toBe(retryAfterCancel);

    // Retry again and let synthesis finish -> resolves cleanly
    errorCtx.activateButton(retryAfterCancel);
    await errorCtx.flushUi();
    expect(
      errorCtx.target.querySelector('[role="status"][aria-busy="true"]'),
    ).not.toBeNull();
    pendingResolve!(
      Response.json(
        makeBriefingFixture({ headline: 'Recovered Live Briefing' }),
      ),
    );
    await errorCtx.flushUi();
    expect(errorCtx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Recovered Live Briefing',
    );
    expect(normalizedText(errorCtx.target)).toContain('3 eligible stories');

    // Mid-flight window switch canceled -> preserves previously loaded 7d briefing and selector state
    const windowSelect = errorCtx.document.getElementById(
      'briefing-window',
    ) as HTMLSelectElement;
    windowSelect.value = '30';
    windowSelect.dispatchEvent(new errorCtx.Event('change', { bubbles: true }));
    await errorCtx.flushUi();

    const windowSwitchSignal = pendingSignal;
    const cancelSwitchBtn = errorCtx.findButtonByAriaLabel('Cancel briefing');
    errorCtx.activateButton(cancelSwitchBtn);
    await errorCtx.flushUi();

    expect(windowSwitchSignal?.aborted).toBe(true);
    expect(errorCtx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Recovered Live Briefing',
    );
    expect(windowSelect.value).toBe('7');
    expect(document.activeElement).toBe(
      errorCtx.findButtonByAriaLabel('Refresh briefing'),
    );

    await errorCtx.unmountPage();

    // SSR snapshotUnavailable -> Return to live briefing shows LoadingState + Cancel button, never Quiet window or 0 stories
    const snapCtx = await mountDigestPage(
      async (_url, init) => {
        pendingSignal = init?.signal ?? undefined;
        return await new Promise<Response>((resolve, reject) => {
          pendingResolve = resolve;
          init?.signal?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
      },
      {
        initialUrl: 'http://localhost/digest?days=7&signature=sig-expired',
        ssrData: {
          snapshotUnavailable: true,
          requestedSignature: 'sig-expired',
          windowDays: 7,
        },
      },
    );
    await snapCtx.flushUi();

    expect(
      snapCtx.target.querySelector('[data-snapshot-unavailable]'),
    ).not.toBeNull();
    expect(normalizedText(snapCtx.target)).toContain('Past 7 days');
    expect(normalizedText(snapCtx.target)).not.toContain('Quiet window');
    expect(normalizedText(snapCtx.target)).not.toContain('0 eligible');

    const returnBtn = snapCtx.findButtonByText('Return to live briefing');
    snapCtx.activateButton(returnBtn);
    await snapCtx.flushUi();

    expect(
      snapCtx.target.querySelector('[role="status"][aria-busy="true"]'),
    ).not.toBeNull();
    const liveCancelBtn = snapCtx.findButtonByAriaLabel('Cancel briefing');
    expect(document.activeElement).toBe(liveCancelBtn);
    expect(normalizedText(snapCtx.target)).not.toContain('Quiet window');
    expect(normalizedText(snapCtx.target)).not.toContain(
      'Nothing needs your attention yet',
    );
    expect(normalizedText(snapCtx.target)).not.toContain('0 eligible');

    pendingResolve!(
      Response.json(
        makeBriefingFixture({ headline: 'Live Briefing After Snapshot' }),
      ),
    );
    await snapCtx.flushUi();
    expect(snapCtx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Live Briefing After Snapshot',
    );
    expect(document.activeElement).toBe(
      snapCtx.findButtonByAriaLabel('Refresh briefing'),
    );

    await snapCtx.unmountPage();
  });

  it('routes aggregator Open source, inline Discuss links, tab open-mode clicks, and shortcuts o, v, b, and c while recording open interactions and keeping hidden-read stories visible', async () => {
    memoryOfflineDb.reset();

    const now = 1_760_000_000_000;
    const hnArticle: DigestArticle = {
      ...makeDigestArticle(
        'art-hn',
        'feed-hn',
        'Hacker News',
        'Zero-Copy Async IO in Rust',
        98,
        now,
      ),
      url: 'https://news.ycombinator.com/item?id=424242',
      external_url: 'https://publisher.example.org/zero-copy-io',
      comments_url: 'https://news.ycombinator.com/item?id=424242',
      feed_open_mode: 'tab',
    };
    const lobstersArticle: DigestArticle = {
      ...makeDigestArticle(
        'art-lobsters',
        'feed-lobsters',
        'Lobsters',
        'Deterministic Simulation Testing Notes',
        91,
        now,
      ),
      url: 'https://lobste.rs/s/sim777',
      external_url: 'https://engineering.example.org/sim-testing',
      comments_url: 'https://lobste.rs/s/sim777',
      feed_open_mode: 'app',
    };
    const directArticle: DigestArticle = {
      ...makeDigestArticle(
        'art-direct',
        'feed-blog',
        'Kernel Notes',
        'Scheduler Wakeup Latency Analysis',
        86,
        now,
      ),
      url: 'https://kernel.example.org/wakeup-latency',
      external_url: null,
      comments_url: null,
      feed_open_mode: 'iframe',
    };

    const fixture = makeBriefingFixture({
      generatedAt: now,
      allArticles: [hnArticle, lobstersArticle, directArticle],
      totalArticles: 3,
      themes: [
        {
          name: 'Systems IO',
          summary: '2 articles centered on Systems IO.',
          articles: [hnArticle, lobstersArticle],
        },
      ],
      topStories: [
        {
          article: hnArticle,
          reason: 'Publisher benchmark linked from aggregator.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-hn'],
        },
      ],
      missedStories: [
        {
          article: lobstersArticle,
          reason: 'Testing write-up with active thread.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-lobsters'],
        },
        {
          article: directArticle,
          reason: 'Direct kernel engineering post.',
          status: 'ongoing',
          sourceCount: 1,
          relatedArticleIds: ['art-direct'],
        },
      ],
      briefing: {
        headline: 'Aggregator & Reader Routing Briefing',
        summary: 'Publisher links and discussion threads.',
        topSignal: [
          {
            article: hnArticle,
            reason: 'Publisher benchmark linked from aggregator.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-hn'],
          },
        ],
        worthYourTime: [
          {
            article: lobstersArticle,
            reason: 'Testing write-up with active thread.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-lobsters'],
          },
          {
            article: directArticle,
            reason: 'Direct kernel engineering post.',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-direct'],
          },
        ],
        whatChanged: [],
        uncertainty: [],
      },
    });

    const interactionPayloads: Array<Record<string, unknown>> = [];
    const ctx = await mountDigestPage(
      async (url, init) => {
        if (url.pathname === '/api/interactions') {
          const parsed = JSON.parse(String(init?.body || '{}')) as Record<
            string,
            unknown
          >;
          interactionPayloads.push(parsed);
          return Response.json({
            ok: true,
            hidden: Boolean(parsed.hideOnOpen),
          });
        }
        return Response.json(fixture);
      },
      {
        pageData: {
          globalSettings: {
            articleOpenMode: 'app',
            hideOnOpen: true,
          },
        },
      },
    );
    await ctx.flushUi();

    // Expand All included so all three card surfaces (Recommended, Related themes, All included) are mounted
    ctx.activateButton(ctx.findButtonByText('Browse 3'));
    await ctx.flushUi();
    assertAllVisibleLabelsMatchAccessibleNames(ctx.target);

    // Track synthetic background-tab clicks dispatched on temporary <a> elements appended to document.body
    const backgroundTabClicks: Array<{
      href: string;
      ctrlKey: boolean;
      metaKey: boolean;
    }> = [];
    const onBodyClick = (ev: Event) => {
      const anchor = ev.target as HTMLAnchorElement | null;
      if (
        anchor?.tagName === 'A' &&
        !ctx.target.contains(anchor) &&
        anchor.getAttribute('target') === '_blank'
      ) {
        const mouseEv = ev as MouseEvent;
        backgroundTabClicks.push({
          href: anchor.getAttribute('href') || anchor.href,
          ctrlKey: Boolean(mouseEv.ctrlKey),
          metaKey: Boolean(mouseEv.metaKey),
        });
      }
    };
    ctx.document.body.addEventListener('click', onBodyClick);

    // 1. Open source anchors across Recommended reading, Related themes, and All included bind to external_url
    for (const selector of [
      'article[data-digest-card="recommended:art-hn"] a[data-digest-source-link]',
      'article[data-digest-card="theme:0:art-hn"] a[data-digest-source-link]',
      'article[data-digest-card="included:art-hn"] a[data-digest-source-link]',
    ]) {
      const sourceAnchor = ctx.target.querySelector(
        selector,
      ) as HTMLAnchorElement | null;
      expect(sourceAnchor?.getAttribute('href')).toBe(
        'https://publisher.example.org/zero-copy-io',
      );
      expect(sourceAnchor?.getAttribute('rel')).toBe('noopener noreferrer');
    }

    // 2. Inline Discuss links render when resolveArticleDiscussionUrl returns a distinct URL, and omit when none exists
    for (const selector of [
      'article[data-digest-card="recommended:art-hn"] a[data-digest-discussion-link]',
      'article[data-digest-card="theme:0:art-hn"] a[data-digest-discussion-link]',
      'article[data-digest-card="included:art-hn"] a[data-digest-discussion-link]',
    ]) {
      const discussAnchor = ctx.target.querySelector(
        selector,
      ) as HTMLAnchorElement | null;
      expect(discussAnchor?.getAttribute('href')).toBe(
        'https://news.ycombinator.com/item?id=424242',
      );
    }
    expect(
      ctx.target.querySelector(
        'article[data-digest-card="recommended:art-direct"] a[data-digest-discussion-link]',
      ),
    ).toBeNull();

    // 3. Pressing 'o' on a tab-mode feed opens external_url in a new tab, records 'open', updates Read/Unread/hiddenRead, and keeps card visible
    const hnPrimary = ctx.target.querySelector(
      'article[data-digest-card="recommended:art-hn"] a[data-digest-primary-link]',
    ) as HTMLAnchorElement;
    expect(hnPrimary.getAttribute('href')).toBe(
      'https://publisher.example.org/zero-copy-io',
    );
    hnPrimary.focus();

    expect(ctx.pressShortcut('c')).toEqual({
      handled: true,
      defaultPrevented: true,
    });
    expect(ctx.windowOpenSpy).toHaveBeenLastCalledWith(
      'https://news.ycombinator.com/item?id=424242',
      '_blank',
      'noopener,noreferrer',
    );
    expect(interactionPayloads).toHaveLength(0);

    expect(ctx.pressShortcut('o')).toEqual({
      handled: true,
      defaultPrevented: true,
    });
    await ctx.flushUi();

    expect(ctx.windowOpenSpy).toHaveBeenLastCalledWith(
      'https://publisher.example.org/zero-copy-io',
      '_blank',
      'noopener,noreferrer',
    );
    expect(interactionPayloads).toHaveLength(1);
    expect(interactionPayloads[0]).toMatchObject({
      articleId: 'art-hn',
      type: 'open',
      hideOnOpen: true,
    });
    expect(ctx.target.textContent).toContain('1 hidden read included');
    expect(
      ctx.target.querySelector('article[data-digest-card="recommended:art-hn"]')
        ?.textContent,
    ).toContain('Hidden read');
    expect(
      ctx.target.querySelector('article[data-digest-card="included:art-hn"]')
        ?.textContent,
    ).toContain('hidden read');

    // 4. Clicking Open source on lobsters aggregator story opens external_url and records 'open'
    const lobstersSource = ctx.target.querySelector(
      'article[data-digest-card="recommended:art-lobsters"] a[data-digest-source-link]',
    ) as HTMLAnchorElement;
    lobstersSource.dispatchEvent(new ctx.Event('click', { bubbles: true }));
    await ctx.flushUi();

    expect(ctx.windowOpenSpy).toHaveBeenLastCalledWith(
      'https://engineering.example.org/sim-testing',
      '_blank',
      'noopener,noreferrer',
    );
    expect(interactionPayloads).toHaveLength(2);
    expect(interactionPayloads[1]).toMatchObject({
      articleId: 'art-lobsters',
      type: 'open',
      hideOnOpen: true,
    });
    expect(ctx.target.textContent).toContain('2 hidden read included');

    // 5. Pressing 'o' on iframe-mode feed navigates to /articles/[id] without hardcoded mode=app; 'c' ignores when no discussion URL; 'b' opens background tab & marks read; 'v' opens external tab
    const directPrimary = ctx.target.querySelector(
      'article[data-digest-card="recommended:art-direct"] a[data-digest-primary-link]',
    ) as HTMLAnchorElement;
    expect(directPrimary.getAttribute('href')).toBe(
      '/articles/art-direct?from=%2Fdigest',
    );
    directPrimary.focus();

    expect(ctx.pressShortcut('c')).toEqual({
      handled: false,
      defaultPrevented: false,
    });

    expect(ctx.pressShortcut('o')).toEqual({
      handled: true,
      defaultPrevented: true,
    });
    await ctx.flushUi();
    expect(ctx.sessionStorage.getItem('feed-me-maybe:reader-queue')).toContain(
      '"art-direct"',
    );
    expect(ctx.bridge.gotoCalls).toContain(
      '/articles/art-direct?from=%2Fdigest&queued=1',
    );
    expect(ctx.bridge.gotoCalls.some((href) => href.includes('mode='))).toBe(
      false,
    );

    expect(ctx.pressShortcut('b')).toEqual({
      handled: true,
      defaultPrevented: true,
    });
    await ctx.flushUi();
    expect(backgroundTabClicks).toHaveLength(1);
    expect(backgroundTabClicks[0]?.href).toBe(
      'https://kernel.example.org/wakeup-latency',
    );
    expect(interactionPayloads).toHaveLength(3);
    expect(interactionPayloads[2]).toMatchObject({
      articleId: 'art-direct',
      type: 'open',
      hideOnOpen: true,
    });
    expect(ctx.target.textContent).toContain('3 hidden read included');

    // Pressing 'v' on lobsters story opens publisher external_url in foreground tab
    const lobstersPrimary = ctx.target.querySelector(
      'article[data-digest-card="recommended:art-lobsters"] a[data-digest-primary-link]',
    ) as HTMLAnchorElement;
    lobstersPrimary.focus();
    expect(ctx.pressShortcut('v')).toEqual({
      handled: true,
      defaultPrevented: true,
    });
    await ctx.flushUi();
    expect(ctx.windowOpenSpy).toHaveBeenLastCalledWith(
      'https://engineering.example.org/sim-testing',
      '_blank',
      'noopener,noreferrer',
    );

    ctx.document.body.removeEventListener('click', onBodyClick);
    await ctx.unmountPage();
  });

  it('skips live clustering on /digest?signature=... SSR loads when snapshots store clusters while keeping all included stories searchable and filterable online', async () => {
    const { createTestDb } = await import('#lib/server/db/test-db.ts');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { load: loadDigestSsr } = await import('./+page.server');

    const testDb = createTestDb('feed-me-maybe-digest-ssr-clusters-');
    try {
      const db = testDb.db;
      const now = Date.UTC(2026, 11, 5, 12, 0, 0);
      db.prepare(
        'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'ssr-feed-a',
        'https://ssr-a.example.com/rss',
        'Alpha Systems',
        'Tech',
        now,
        now,
      );
      db.prepare(
        'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'ssr-feed-b',
        'https://ssr-b.example.com/rss',
        'Beta Research',
        'Tech',
        now,
        now,
      );

      const nouns = [
        'acoustic',
        'ballistic',
        'cryogenic',
        'dielectric',
        'ephemeris',
        'photonic',
        'geodesic',
        'hydraulic',
      ];
      const topics = [
        'aperture',
        'busbar',
        'cathode',
        'dosimeter',
        'encoder',
        'flywheel',
        'gimbal',
        'heatsink',
        'inductor',
      ];
      const insertArt = db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, published_at, fetched_at,
            heuristic_score, combined_score, categories, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '["tech"]', ?, ?)`,
      );
      for (let i = 1; i <= 68; i += 1) {
        const id = `ssr-art-${String(i).padStart(2, '0')}`;
        const feedId = i % 2 === 1 ? 'ssr-feed-a' : 'ssr-feed-b';
        const ts = now - i * 60_000;
        const score = 96 - i * 0.5;
        insertArt.run(
          id,
          feedId,
          `https://${feedId}.example.com/${id}`,
          `${nouns[(i - 1) % nouns.length]} ${topics[Math.floor((i - 1) / nouns.length) % topics.length]} bulletin ${i}`,
          `Detailed summary for ${id}.`,
          ts,
          ts,
          score,
          score,
          now,
          now,
        );
      }

      const initial = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
        forceRefresh: true,
      });

      // Persist a custom cluster grouping ssr-art-01 with deep-tail ssr-art-68 (unrelated title/URL)
      // in calm_daily_briefing_history to prove loadDigestSsr reuses stored clusters without deduplicateDigestArticles!
      const histRow = db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'calm_daily_briefing_history'",
        )
        .get() as { value: string };
      const hist = JSON.parse(histRow.value) as Array<{
        signature: string;
        deduplicatedArticles: number;
        clusters?: Array<{
          id: string;
          representativeId: string;
          articleIds: string[];
          feedIds: string[];
        }>;
      }>;
      const customClusters = [
        ...(hist[0]!.clusters ?? []),
        {
          id: 'ssr-art-01',
          representativeId: 'ssr-art-01',
          articleIds: ['ssr-art-01', 'ssr-art-68'],
          feedIds: ['ssr-feed-a', 'ssr-feed-b'],
        },
      ];
      hist[0]!.clusters = customClusters;
      hist[0]!.deduplicatedArticles = 67;
      db.prepare(
        "UPDATE app_settings SET value = ? WHERE key = 'calm_daily_briefing_history'",
      ).run(JSON.stringify(hist));

      const ssrLoaded = (await loadDigestSsr({
        locals: { sessionId: 'sess-ssr' },
        url: new URL(
          `http://localhost/digest?days=7&signature=${encodeURIComponent(initial.signature)}`,
        ),
      } as never)) as WeeklyDigestResult;

      expect(ssrLoaded.isHistorical).toBe(true);
      // Online view retains all 68 stories (unbounded) so search, source filter, and cluster filter find tail stories!
      expect(ssrLoaded.allArticles).toHaveLength(68);
      expect(ssrLoaded.deduplicatedArticles).toBe(67);
      expect(ssrLoaded.briefing.topSignal[0]?.article.id).toBe('ssr-art-01');
      expect(ssrLoaded.briefing.topSignal[0]?.relatedArticleIds).toEqual([
        'ssr-art-01',
        'ssr-art-68',
      ]);

      const ctx = await mountDigestPage(async () => Response.json(ssrLoaded), {
        initialUrl: `http://localhost/digest?days=7&signature=${encodeURIComponent(initial.signature)}`,
        ssrData: ssrLoaded as unknown as Record<string, unknown>,
      });
      await ctx.flushUi();

      // Default showAll is false, Browse button shows full 68 count, and local search finds tail item #68!
      const browseBtn = [
        ...ctx.target.querySelectorAll(
          'section[aria-labelledby="all-included"] button',
        ),
      ].find((btn) => btn.textContent?.includes('Browse')) as HTMLButtonElement;
      expect(browseBtn?.textContent?.trim()).toBe('Browse 68');
      ctx.activateButton(browseBtn);
      await ctx.flushUi();

      const searchInput = ctx.target.querySelector(
        '#all-included-search',
      ) as HTMLInputElement;
      expect(searchInput).not.toBeNull();
      searchInput.value = 'bulletin 68';
      searchInput.dispatchEvent(new ctx.Event('input', { bubbles: true }));
      await ctx.flushUi();

      const matchedIds = [
        ...ctx.target.querySelectorAll(
          'section[aria-labelledby="all-included"] article[data-article-id]',
        ),
      ].map((el) => el.getAttribute('data-article-id'));
      expect(matchedIds).toEqual(['ssr-art-68']);

      await ctx.unmountPage();
    } finally {
      testDb.cleanup();
    }
  });

  it('populates #briefing-scope from SHELL_FEED_STATE_CONTEXT_KEY offline, queues open mutations in outbox, and keeps hidden stories excluded on reload', async () => {
    const openCachedArticle = vi.fn(async () => undefined);
    const offlineFixture = makeBriefingFixture({
      generatedAt: 1_760_100_000_000,
      windowDays: 7,
      headline: 'Offline Reconciled Briefing',
    });

    const ctx = await mountDigestPage(
      async () => {
        throw new TypeError('Failed to fetch');
      },
      {
        pageData: {
          userId: 'offline-reader',
          offlineFallback: true,
          feeds: [],
          feedCategories: [],
        },
        buildContext: (mod) =>
          new Map<unknown, unknown>([
            ['openCachedArticle', openCachedArticle],
            [
              mod.SHELL_FEED_STATE_CONTEXT_KEY,
              {
                getFeeds: () => [
                  {
                    id: 'feed-alpha',
                    title: 'Alpha Systems',
                    category: 'Work',
                    unread_count: 2,
                    enabled: 1,
                  },
                  {
                    id: 'feed-beta',
                    title: 'Beta Policy',
                    category: 'Tech',
                    unread_count: 1,
                    enabled: 1,
                  },
                  {
                    id: 'feed-paused',
                    title: 'Paused Archive',
                    category: 'Archive',
                    unread_count: 4,
                    enabled: 0,
                  },
                ],
                getFeedCategories: () => ['Work', 'Tech', 'Archive'],
                getSavedSearches: () => [],
                getUserId: () => 'offline-reader',
                getTotalFeeds: () => 3,
                getPausedFeeds: () => 1,
              },
            ],
          ]),
      },
    );

    vi.stubGlobal('navigator', { onLine: false });
    await ctx.mod.persistOfflineGlobalSettings('offline-reader', {
      articleOpenMode: 'app',
      hideOnOpen: false,
    });
    await ctx.mod.cacheArticles(
      'offline-reader',
      offlineFixture.allArticles.map((article) => ({
        ...article,
        content: `<p>Offline body for ${article.id}</p>`,
        read: false,
        saved: false,
        hidden: false,
      })),
    );
    await ctx.mod.cacheDigest('offline-reader', {
      id: 'briefing-all-7',
      generatedAt: offlineFixture.generatedAt,
      payload: offlineFixture,
    });

    // Retry while offline to load the cached briefing
    ctx.activateButton(ctx.findButtonByText('Retry'));
    await ctx.flushUi();

    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Offline Reconciled Briefing',
    );

    // 1. #briefing-scope lists categories and active feeds from SHELL_FEED_STATE_CONTEXT_KEY while excluding paused feeds from feed options
    const scopeSelect = ctx.target.querySelector(
      '#briefing-scope',
    ) as HTMLSelectElement;
    const scopeOptionValues = Array.from(
      scopeSelect.querySelectorAll('option'),
    ).map((opt) => opt.getAttribute('value'));
    expect(scopeOptionValues).toContain('category:Work');
    expect(scopeOptionValues).toContain('category:Tech');
    expect(scopeOptionValues).toContain('feed:feed-alpha');
    expect(scopeOptionValues).toContain('feed:feed-beta');
    expect(scopeOptionValues).not.toContain('feed:feed-paused');

    // 2. Opening a story link offline opens the offline modal AND queues an 'open' mutation in outbox
    const art1Link = ctx.target.querySelector(
      'a[href*="/articles/art-1"]',
    ) as HTMLAnchorElement;
    expect(art1Link).not.toBeNull();
    const clickEvt = new ctx.Event('click', {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(clickEvt, 'button', { value: 0 });
    art1Link.dispatchEvent(clickEvt);
    await ctx.flushUi();

    expect(openCachedArticle).toHaveBeenCalledTimes(1);
    const mutationsAfterOpen =
      await ctx.mod.getOfflineMutations('offline-reader');
    expect(mutationsAfterOpen).toContainEqual(
      expect.objectContaining({
        articleId: 'art-1',
        type: 'open',
        hideOnOpen: false,
      }),
    );

    // Close modal if open, then hide art-3 ("Worth your time" story) and save art-1 offline
    const closeModalBtn = Array.from(
      ctx.target.querySelectorAll('button'),
    ).find((btn) => btn.getAttribute('aria-label') === 'Close');
    if (closeModalBtn) {
      ctx.activateButton(closeModalBtn as HTMLButtonElement);
      await ctx.flushUi();
    }

    const art3HideBtn = Array.from(ctx.target.querySelectorAll('button')).find(
      (btn) =>
        btn.getAttribute('aria-label')?.includes('Hide') &&
        btn
          .closest('article')
          ?.textContent?.includes(offlineFixture.allArticles[2]!.title),
    ) as HTMLButtonElement;
    expect(art3HideBtn).toBeDefined();
    ctx.activateButton(art3HideBtn);
    await ctx.flushUi();

    await ctx.unmountPage();

    // 3. Remount /digest offline -> hidden story art-3 stays excluded across worthYourTime and allArticles, while art-1 read state stays synced
    const remounted = await mountDigestPage(
      async () => {
        throw new TypeError('Failed to fetch');
      },
      {
        pageData: {
          userId: 'offline-reader',
          offlineFallback: true,
          feeds: [],
          feedCategories: [],
        },
      },
    );
    vi.stubGlobal('navigator', { onLine: false });
    await remounted.flushUi();

    expect(remounted.target.textContent).not.toContain(
      offlineFixture.allArticles[2]!.title,
    );
    expect(remounted.target.textContent).toContain(
      offlineFixture.allArticles[0]!.title,
    );

    await remounted.unmountPage();
  });

  it('honors feed_open_mode and external_url across primary click, modified click, auxclick, Open source, disliked guard, and offline outbox fallback', async () => {
    const now = 1_700_000_000_000;
    const artTab: DigestArticle = {
      ...makeDigestArticle(
        'art-tab',
        'feed-alpha',
        'Alpha Systems',
        'Tab-First Story',
        95,
        now,
      ),
      url: 'https://aggregator.example/item/1',
      external_url: 'https://publisher.example/story-1',
      feed_open_mode: 'tab',
    };
    const artAppOverride: DigestArticle = {
      ...makeDigestArticle(
        'art-app-override',
        'feed-beta',
        'Beta Policy',
        'App-Override Story',
        90,
        now - 1_000,
      ),
      url: 'https://aggregator.example/item/2',
      external_url: 'https://publisher.example/story-2',
      feed_open_mode: 'app',
    };
    const artDisliked: DigestArticle = {
      ...makeDigestArticle(
        'art-disliked',
        'feed-alpha',
        'Alpha Systems',
        'Rejected Story',
        85,
        now - 2_000,
      ),
      url: 'https://aggregator.example/item/3',
      external_url: 'https://publisher.example/story-3',
      feed_open_mode: 'tab',
      thumbs_down: 1,
    };

    const briefingFixture = makeBriefingFixture({
      generatedAt: now,
      windowDays: 7,
      allArticles: [artTab, artAppOverride, artDisliked],
      themes: [],
      missedStories: [],
      topStories: [
        {
          article: artTab,
          reason: 'Primary tab story.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-tab'],
        },
        {
          article: artAppOverride,
          reason: 'Explicit app override.',
          status: 'ongoing',
          sourceCount: 1,
          relatedArticleIds: ['art-app-override'],
        },
        {
          article: artDisliked,
          reason: 'Disliked story.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-disliked'],
        },
      ],
      briefing: {
        headline: 'Open Mode Briefing',
        summary: 'Checks external opens.',
        topSignal: [
          {
            article: artTab,
            reason: 'Primary tab story.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-tab'],
          },
          {
            article: artAppOverride,
            reason: 'Explicit app override.',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-app-override'],
          },
          {
            article: artDisliked,
            reason: 'Disliked story.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-disliked'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

    const openApiCalls: Array<{ id: string; hideOnOpen: unknown }> = [];
    let failOpenNetwork = false;

    const ctx = await mountDigestPage(
      async (url, init) => {
        if (url.pathname === '/api/interactions') {
          if (failOpenNetwork) {
            throw new TypeError('Failed to fetch');
          }
          const parsedBody = init?.body
            ? (JSON.parse(String(init.body)) as {
                articleId: string;
                type: string;
                hideOnOpen?: boolean;
              })
            : null;
          if (parsedBody?.type === 'open') {
            openApiCalls.push({
              id: parsedBody.articleId,
              hideOnOpen: parsedBody.hideOnOpen,
            });
          }
          return Response.json({ ok: true, hidden: parsedBody?.hideOnOpen });
        }
        return Response.json(briefingFixture);
      },
      {
        pageData: {
          globalSettings: {
            articleOpenMode: 'tab',
            hideOnOpen: true,
          },
        },
      },
    );
    await ctx.flushUi();

    const windowOpenSpy = ctx.windowOpenSpy;

    const tabCard = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-tab"]',
    ) as HTMLElement;
    const appCard = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-app-override"]',
    ) as HTMLElement;
    const dislikedCard = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-disliked"]',
    ) as HTMLElement;

    const tabPrimaryLink = tabCard.querySelector(
      '[data-digest-primary-link]',
    ) as HTMLAnchorElement;
    const appPrimaryLink = appCard.querySelector(
      '[data-digest-primary-link]',
    ) as HTMLAnchorElement;
    const appOpenSourceLink = [...appCard.querySelectorAll('a')].find((a) =>
      a.textContent?.includes('Open source'),
    ) as HTMLAnchorElement;
    const dislikedPrimaryLink = dislikedCard.querySelector(
      '[data-digest-primary-link]',
    ) as HTMLAnchorElement;

    // Primary href honors feed_open_mode ('tab' vs explicit 'app' overriding global 'tab') and prefers external_url
    expect(tabPrimaryLink.getAttribute('href')).toBe(
      'https://publisher.example/story-1',
    );
    expect(appPrimaryLink.getAttribute('href')).toMatch(
      /^\/articles\/art-app-override\?/,
    );
    expect(appOpenSourceLink.getAttribute('href')).toBe(
      'https://publisher.example/story-2',
    );

    // Primary click on tab-mode card opens external_url in new tab and records open intent
    const clickEv = Object.assign(
      new ctx.Event('click', { bubbles: true, cancelable: true }),
      {
        button: 0,
        altKey: false,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
      },
    );
    tabPrimaryLink.dispatchEvent(clickEv);
    await ctx.flushUi();

    expect(clickEv.defaultPrevented).toBe(true);
    expect(windowOpenSpy).toHaveBeenCalledWith(
      'https://publisher.example/story-1',
      '_blank',
      'noopener,noreferrer',
    );
    expect(ctx.bridge.gotoCalls).toEqual([]);
    expect(openApiCalls).toEqual([{ id: 'art-tab', hideOnOpen: true }]);

    // Modified click (metaKey) and middle-click (auxclick button 1) on tab-mode card record open without window.open
    windowOpenSpy.mockClear();
    const metaClickEv = Object.assign(
      new ctx.Event('click', { bubbles: true, cancelable: true }),
      {
        button: 0,
        altKey: false,
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
      },
    );
    tabPrimaryLink.dispatchEvent(metaClickEv);
    await ctx.flushUi();
    expect(windowOpenSpy).not.toHaveBeenCalled();
    expect(openApiCalls).toHaveLength(2);

    const auxClickEv = Object.assign(
      new ctx.Event('auxclick', { bubbles: true, cancelable: true }),
      { button: 1, altKey: false },
    );
    tabPrimaryLink.dispatchEvent(auxClickEv);
    await ctx.flushUi();
    expect(openApiCalls).toHaveLength(3);

    // Open source link click & auxclick on app-mode card still record external open
    appOpenSourceLink.dispatchEvent(
      Object.assign(
        new ctx.Event('click', { bubbles: true, cancelable: true }),
        {
          button: 0,
          altKey: false,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
        },
      ),
    );
    appOpenSourceLink.dispatchEvent(
      Object.assign(
        new ctx.Event('auxclick', { bubbles: true, cancelable: true }),
        { button: 1, altKey: false },
      ),
    );
    await ctx.flushUi();
    expect(openApiCalls.slice(3)).toEqual([
      { id: 'art-app-override', hideOnOpen: true },
      { id: 'art-app-override', hideOnOpen: true },
    ]);

    // Keyboard 'o' on app-override card navigates in-app; keyboard 'v' forces external tab open with external_url
    appPrimaryLink.focus();
    expect(ctx.pressShortcut('o')).toEqual({
      handled: true,
      defaultPrevented: true,
    });
    await ctx.flushUi();
    expect(
      ctx.bridge.gotoCalls.some((href) =>
        href.startsWith('/articles/art-app-override?'),
      ),
    ).toBe(true);

    appPrimaryLink.focus();
    windowOpenSpy.mockClear();
    expect(ctx.pressShortcut('v')).toEqual({
      handled: true,
      defaultPrevented: true,
    });
    await ctx.flushUi();
    expect(windowOpenSpy).toHaveBeenCalledWith(
      'https://publisher.example/story-2',
      '_blank',
      'noopener,noreferrer',
    );
    expect(openApiCalls.at(-1)).toEqual({
      id: 'art-app-override',
      hideOnOpen: true,
    });

    // Disliked story skips recording open intent via shouldRecordArticleOpen
    const openCountBeforeDisliked = openApiCalls.length;
    dislikedPrimaryLink.focus();
    windowOpenSpy.mockClear();
    expect(ctx.pressShortcut('o')).toEqual({
      handled: true,
      defaultPrevented: true,
    });
    await ctx.flushUi();
    expect(windowOpenSpy).toHaveBeenCalledWith(
      'https://publisher.example/story-3',
      '_blank',
      'noopener,noreferrer',
    );
    expect(openApiCalls).toHaveLength(openCountBeforeDisliked);

    // Offline / network-failure external open queues outbox 'open' mutation and updates cached digest read/hidden flags
    failOpenNetwork = true;
    tabPrimaryLink.focus();
    ctx.pressShortcut('v');
    await ctx.flushUi();
    const outboxRecords = [
      ...(memoryOfflineDb.stores.get('outbox')?.values() ?? []),
    ] as Array<{ articleId: string; type: string; hideOnOpen?: boolean }>;
    expect(outboxRecords).toContainEqual(
      expect.objectContaining({
        articleId: 'art-tab',
        type: 'open',
        hideOnOpen: true,
      }),
    );

    await ctx.unmountPage();
  });

  it('prunes hidden and disliked stories from cached IndexedDB digests, syncs triage flags, and restores cached briefing on Undo', async () => {
    const now = 1_700_000_000_000;
    const artOne = makeDigestArticle(
      'art-one',
      'feed-alpha',
      'Alpha Systems',
      'First Briefing Story',
      94,
      now,
    );
    const artTwo = makeDigestArticle(
      'art-two',
      'feed-beta',
      'Beta Policy',
      'Second Briefing Story',
      89,
      now - 1_000,
    );

    const twoStoryBriefing = makeBriefingFixture({
      generatedAt: now,
      windowDays: 7,
      headline: 'Two-Story Cached Briefing',
      allArticles: [artOne, artTwo],
      themes: [],
      missedStories: [],
      topStories: [
        {
          article: artOne,
          reason: 'Lead story.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-one'],
        },
        {
          article: artTwo,
          reason: 'Runner-up story.',
          status: 'ongoing',
          sourceCount: 1,
          relatedArticleIds: ['art-two'],
        },
      ],
      briefing: {
        headline: 'Two-Story Cached Briefing',
        summary: 'Tests offline digest pruning and undo.',
        topSignal: [
          {
            article: artOne,
            reason: 'Lead story.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-one'],
          },
          {
            article: artTwo,
            reason: 'Runner-up story.',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-two'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

    const operations = new Map<string, string>();
    let opCounter = 0;
    let isOffline = false;

    const ctx = await mountDigestPage(async (url, init) => {
      if (isOffline) {
        throw new TypeError('Failed to fetch');
      }
      if (url.pathname === '/api/article-state') {
        const parsed = JSON.parse(String(init?.body || '{}')) as {
          articleId: string;
          action: string;
        };
        const operationId = `op-${++opCounter}`;
        operations.set(operationId, parsed.articleId);
        return Response.json({
          operationId,
          changes: [{ changed: true }],
        });
      }
      if (url.pathname === '/api/article-state/undo') {
        const parsed = JSON.parse(String(init?.body || '{}')) as {
          operationId: string;
        };
        const restoredId = operations.get(parsed.operationId);
        return Response.json({
          restoredArticleIds: restoredId ? [restoredId] : [],
        });
      }
      return Response.json(twoStoryBriefing);
    });
    await ctx.flushUi();

    let cachedDigests = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: { allArticles: Array<{ id: string; saved?: number }> };
    }>;
    expect(
      cachedDigests
        .find((d) => d.id === 'briefing-7')
        ?.payload.allArticles.map((a) => a.id),
    ).toEqual(['art-one', 'art-two']);

    // Save art-two -> syncs saved flag into cached briefing-7
    const cardTwo = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-two"]',
    ) as HTMLElement;
    cardTwo.querySelector<HTMLElement>('[data-digest-primary-link]')?.focus();
    ctx.pressShortcut('s');
    await ctx.flushUi();

    cachedDigests = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: { allArticles: Array<{ id: string; saved?: number }> };
    }>;
    expect(
      cachedDigests
        .find((d) => d.id === 'briefing-7')
        ?.payload.allArticles.find((a) => a.id === 'art-two')?.saved,
    ).toBe(1);

    // Hide art-one -> prunes art-one from cached briefing-7
    const cardOne = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-one"]',
    ) as HTMLElement;
    cardOne.querySelector<HTMLElement>('[data-digest-primary-link]')?.focus();
    ctx.pressShortcut('h');
    await ctx.flushUi();

    cachedDigests = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: { allArticles: Array<{ id: string; saved?: number }> };
    }>;
    expect(
      cachedDigests
        .find((d) => d.id === 'briefing-7')
        ?.payload.allArticles.map((a) => a.id),
    ).toEqual(['art-two']);

    // Dislike art-two (final story) -> leaves no stories in cached briefing-7
    const remainingCardTwo = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-two"]',
    ) as HTMLElement;
    remainingCardTwo
      .querySelector<HTMLElement>('[data-digest-primary-link]')
      ?.focus();
    ctx.pressShortcut('x');
    await ctx.flushUi();

    cachedDigests = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: { allArticles: Array<{ id: string; saved?: number }> };
    }>;
    expect(
      cachedDigests.find((d) => d.id === 'briefing-7')?.payload.allArticles ??
        [],
    ).toEqual([]);

    // Clicking Undo restores both UI state and cached briefing-7 via cacheDigest
    const undoToast = [...ctx.mod.getToasts()]
      .reverse()
      .find((t) => t.action?.label === 'Undo');
    expect(undoToast).toBeDefined();
    await undoToast!.action!.run();
    await ctx.flushUi();

    cachedDigests = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: { allArticles: Array<{ id: string; saved?: number }> };
    }>;
    expect(
      cachedDigests
        .find((d) => d.id === 'briefing-7')
        ?.payload.allArticles.map((a) => a.id),
    ).toEqual(['art-two']);

    // Reloading /digest while offline renders the restored cached briefing
    isOffline = true;
    ctx.activateButton(ctx.findButtonByText('Refresh'));
    await ctx.flushUi();
    expect(ctx.target.querySelector('[data-offline-banner]')).not.toBeNull();
    expect(
      ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-two"]',
      ),
    ).not.toBeNull();

    await ctx.unmountPage();
  });

  it('retains the active authoritative AI briefing on forced refresh fallback with a warning toast and never writes fallback payloads to IndexedDB cacheDigest', async () => {
    memoryOfflineDb.reset();

    const now = 1_765_000_000_000;
    const aiStory = makeDigestArticle(
      'art-ai-keep',
      'feed-alpha',
      'Alpha Systems',
      'Preserved AI Lead Story',
      97,
      now,
    );
    const fallbackStory = makeDigestArticle(
      'art-fb-drop',
      'feed-beta',
      'Beta Policy',
      'Transient Fallback Replacement Story',
      84,
      now + 5_000,
    );

    const authoritativeAiBriefing = makeBriefingFixture({
      generatedAt: now,
      windowDays: 7,
      signature: 'sig-ai-authoritative',
      synthesisStatus: 'ai',
      aiEnabled: true,
      aiGenerated: true,
      headline: 'Authoritative AI Synthesis Headline',
      summary: 'Grounded synthesis that must stay on screen.',
      allArticles: [aiStory],
      topStories: [
        {
          article: aiStory,
          reason: 'Synthesized AI lead reason.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-ai-keep'],
        },
      ],
      missedStories: [],
      themes: [],
      briefing: {
        headline: 'Authoritative AI Synthesis Headline',
        summary: 'Grounded synthesis that must stay on screen.',
        topSignal: [
          {
            article: aiStory,
            reason: 'Synthesized AI lead reason.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-ai-keep'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

    const transientFallbackBriefing = makeBriefingFixture({
      generatedAt: now + 5_000,
      windowDays: 7,
      signature: 'sig-fallback-transient',
      synthesisStatus: 'fallback',
      aiEnabled: true,
      aiGenerated: false,
      headline: 'A calm look at your reading',
      summary: 'Heuristic fallback during provider 503.',
      allArticles: [fallbackStory],
      topStories: [
        {
          article: fallbackStory,
          reason: 'Heuristic fallback reason.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-fb-drop'],
        },
      ],
      missedStories: [],
      themes: [],
      briefing: {
        headline: 'A calm look at your reading',
        summary: 'Heuristic fallback during provider 503.',
        topSignal: [
          {
            article: fallbackStory,
            reason: 'Heuristic fallback reason.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-fb-drop'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

    const cold3dFallbackBriefing = makeBriefingFixture({
      ...transientFallbackBriefing,
      windowDays: 3,
      signature: 'sig-fallback-3d',
    });

    const ctx = await mountDigestPage(async (url) => {
      const days = Number(url.searchParams.get('days') || '7');
      if (days === 3) {
        return Response.json(cold3dFallbackBriefing);
      }
      if (url.searchParams.get('refresh') === '1') {
        return Response.json(transientFallbackBriefing);
      }
      return Response.json(authoritativeAiBriefing);
    });
    await ctx.flushUi();

    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Authoritative AI Synthesis Headline',
    );
    expect(
      ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-ai-keep"]',
      ),
    ).not.toBeNull();

    // Authoritative initial AI load populated briefing-7 in IndexedDB
    let cached = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: { headline?: string; synthesisStatus?: string };
    }>;
    expect(cached.find((d) => d.id === 'briefing-7')?.payload.headline).toBe(
      'Authoritative AI Synthesis Headline',
    );

    // Clicking Refresh when upstream returns synthesisStatus: 'fallback' keeps the AI briefing on screen, emits a warning toast, and leaves IndexedDB untouched
    const refreshBtn = ctx.findButtonByAriaLabel('Refresh briefing');
    ctx.activateButton(refreshBtn);
    await ctx.flushUi();

    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Authoritative AI Synthesis Headline',
    );
    expect(ctx.target.textContent?.replace(/\s+/g, ' ')).toContain(
      'Grounded synthesis that must stay on screen.',
    );
    expect(
      ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-ai-keep"]',
      ),
    ).not.toBeNull();
    expect(
      ctx.target.querySelector('article[data-article-id="art-fb-drop"]'),
    ).toBeNull();

    const warningToast = [...ctx.mod.getToasts()]
      .reverse()
      .find((t) => t.type === 'warning');
    expect(warningToast).toBeDefined();
    expect(warningToast?.message).toContain('AI synthesis unavailable');

    cached = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: { headline?: string; synthesisStatus?: string };
    }>;
    expect(cached.find((d) => d.id === 'briefing-7')?.payload.headline).toBe(
      'Authoritative AI Synthesis Headline',
    );

    // Switching to a cold 3d window that returns synthesisStatus: 'fallback' renders fallback for that window (no active 3d AI briefing) AND skips writing briefing-3 into IndexedDB
    const windowSelect = ctx.target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    windowSelect.value = '3';
    windowSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
    await ctx.flushUi();

    expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
      'A calm look at your reading',
    );
    cached = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: { headline?: string; synthesisStatus?: string };
    }>;
    expect(cached.find((d) => d.id === 'briefing-3')).toBeUndefined();
    expect(cached.find((d) => d.id === 'briefing-7')?.payload.headline).toBe(
      'Authoritative AI Synthesis Headline',
    );

    await ctx.unmountPage();
  });

  it('persists only the real online triage mutation to IndexedDB, rolls back failed saves using previousSnapshot, and uses previousSnapshot for offline undo fallback', async () => {
    const now = 1_700_000_000_000;
    const dislikedStory = makeDigestArticle(
      'art-dislike',
      'feed-alpha',
      'Alpha Systems',
      'Story to Dislike',
      96,
      now,
    );
    const hiddenStory = makeDigestArticle(
      'art-hide',
      'feed-beta',
      'Beta Policy',
      'Story to Hide',
      94,
      now - 1_000,
    );
    const savedStory: DigestArticle = {
      ...makeDigestArticle(
        'art-unsave',
        'feed-gamma',
        'Gamma Research',
        'Story to Unsave',
        92,
        now - 2_000,
      ),
      saved: 1,
    };
    const readStory = makeDigestArticle(
      'art-read',
      'feed-delta',
      'Delta Labs',
      'Story to Toggle Read',
      90,
      now - 3_000,
    );
    const likedStory: DigestArticle = {
      ...makeDigestArticle(
        'art-unlike',
        'feed-epsilon',
        'Epsilon Press',
        'Story to Unlike',
        88,
        now - 4_000,
      ),
      thumbs_up: 1,
    };
    const failedSaveStory = makeDigestArticle(
      'art-fail-save',
      'feed-zeta',
      'Zeta News',
      'Story Whose Save Fails',
      86,
      now - 5_000,
    );
    const offlineUndoStory: DigestArticle = {
      ...makeDigestArticle(
        'art-offline-undo',
        'feed-eta',
        'Eta Review',
        'Liked Story Disliked Then Undone Offline',
        84,
        now - 6_000,
      ),
      thumbs_up: 1,
    };

    const allStories = [
      dislikedStory,
      hiddenStory,
      savedStory,
      readStory,
      likedStory,
      failedSaveStory,
      offlineUndoStory,
    ];

    const toCachedSeed = (article: DigestArticle) => ({
      id: article.id,
      feed_id: article.feed_id,
      feed_title: article.feed_title,
      feed_category: article.feed_category,
      title: article.title,
      url: article.url,
      author: article.author,
      summary: article.summary,
      published_at: article.published_at,
      fetched_at: article.fetched_at,
      read: Boolean(article.read),
      saved: Boolean(article.saved),
      hidden: Boolean(article.hidden),
      hide_reason: null,
      thumbs_up: Boolean(article.thumbs_up),
      thumbs_down: Boolean(article.thumbs_down),
      rejected: Boolean(article.thumbs_down),
      rank_score: article.rank_score,
    });

    await cacheArticles('reader', allStories.map(toCachedSeed));

    const triageBriefing = makeBriefingFixture({
      generatedAt: now,
      windowDays: 7,
      headline: 'Online Triage Cache Accuracy Briefing',
      allArticles: allStories,
      themes: [],
      missedStories: [],
      topStories: allStories.map((article) => ({
        article,
        reason: `Reason for ${article.id}.`,
        status: 'new',
        sourceCount: 1,
        relatedArticleIds: [article.id],
      })),
      briefing: {
        headline: 'Online Triage Cache Accuracy Briefing',
        summary: 'Verifies IndexedDB cache state across triage actions.',
        topSignal: allStories.map((article) => ({
          article,
          reason: `Reason for ${article.id}.`,
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: [article.id],
        })),
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

    let opCounter = 0;
    const ctx = await mountDigestPage(async (url, init) => {
      if (url.pathname === '/api/article-state') {
        const parsed = JSON.parse(String(init?.body || '{}')) as {
          articleId: string;
          action: string;
        };
        if (parsed.articleId === 'art-fail-save' && parsed.action === 'save') {
          return Response.json({ error: 'Save rejected' }, { status: 400 });
        }
        return Response.json({
          operationId: `op-${++opCounter}`,
          changes: [{ changed: true }],
        });
      }
      return Response.json(triageBriefing);
    });
    await ctx.flushUi();

    const focusStoryAndPress = async (articleId: string, key: string) => {
      const card = ctx.target.querySelector(
        `section[aria-labelledby="start-here"] article[data-article-id="${articleId}"]`,
      ) as HTMLElement | null;
      expect(card).not.toBeNull();
      card!.querySelector<HTMLElement>('[data-digest-primary-link]')?.focus();
      ctx.pressShortcut(key);
      await ctx.flushUi();
    };

    const getCachedArticle = async (articleId: string) => {
      const cachedArticles = await getCachedArticles('reader');
      return cachedArticles.find((article) => article.id === articleId);
    };

    // 1. thumbs_down must persist rejection & hide flags and NOT overwrite with thumbs_up
    await focusStoryAndPress('art-dislike', 'x');
    const cachedDisliked = await getCachedArticle('art-dislike');
    expect(cachedDisliked).toMatchObject({
      id: 'art-dislike',
      thumbs_down: true,
      rejected: true,
      hidden: true,
      hide_reason: 'rejected',
      thumbs_up: false,
    });

    // 2. hide must persist manual_hide and NOT overwrite with thumbs_up
    await focusStoryAndPress('art-hide', 'h');
    const cachedHidden = await getCachedArticle('art-hide');
    expect(cachedHidden).toMatchObject({
      id: 'art-hide',
      hidden: true,
      hide_reason: 'manual_hide',
      thumbs_up: false,
    });

    // 3. unsave must clear saved and NOT overwrite with thumbs_up
    await focusStoryAndPress('art-unsave', 's');
    const cachedUnsaved = await getCachedArticle('art-unsave');
    expect(cachedUnsaved).toMatchObject({
      id: 'art-unsave',
      saved: false,
      thumbs_up: false,
    });

    // 4. read then unread must toggle read flag without setting thumbs_up
    await focusStoryAndPress('art-read', 'm');
    expect(await getCachedArticle('art-read')).toMatchObject({
      id: 'art-read',
      read: true,
      thumbs_up: false,
    });
    await focusStoryAndPress('art-read', 'm');
    expect(await getCachedArticle('art-read')).toMatchObject({
      id: 'art-read',
      read: false,
      thumbs_up: false,
    });

    // 5. unthumbs_up must clear thumbs_up and NOT overwrite it back to true
    await focusStoryAndPress('art-unlike', 'l');
    expect(await getCachedArticle('art-unlike')).toMatchObject({
      id: 'art-unlike',
      thumbs_up: false,
    });

    // 6. Failed online save must roll back optimistic saved: true using previousSnapshot.saved (false)
    await focusStoryAndPress('art-fail-save', 's');
    expect(await getCachedArticle('art-fail-save')).toMatchObject({
      id: 'art-fail-save',
      saved: false,
      thumbs_up: false,
    });

    // 7. Offline undo fallback after online thumbs_down on a previously liked story
    //    must use previousSnapshot to enqueue compensating 'thumbs_up' with pre-mutation snapshot
    await focusStoryAndPress('art-offline-undo', 'x');
    expect(await getCachedArticle('art-offline-undo')).toMatchObject({
      id: 'art-offline-undo',
      thumbs_down: true,
      rejected: true,
      hidden: true,
      thumbs_up: false,
    });

    const undoToast = [...ctx.mod.getToasts()]
      .reverse()
      .find((t) => t.action?.label === 'Undo');
    expect(undoToast).toBeDefined();

    vi.stubGlobal('navigator', { onLine: false });
    await undoToast!.action!.run();
    await ctx.flushUi();

    const outbox = await getOfflineMutations('reader');
    const undoMutation = outbox.find(
      (entry) => entry.articleId === 'art-offline-undo',
    );
    expect(undoMutation).toBeDefined();
    expect(undoMutation?.type).toBe('thumbs_up');
    expect(await getCachedArticle('art-offline-undo')).toMatchObject({
      id: 'art-offline-undo',
      thumbs_up: true,
      thumbs_down: false,
      rejected: false,
      hidden: false,
    });

    await ctx.unmountPage();
  });

  it('resets #main-content scroll before goto and falls back to openOfflineArticleModal (or error toast) on silent-drop goto rejections for both click and keyboard opens', async () => {
    const fixture = makeBriefingFixture();
    const openCachedArticle = vi.fn().mockResolvedValue(undefined);
    let observedScrollDuringGoto: { top: number; left: number } | null = null;
    let shouldRejectGoto = false;

    const ctx = await mountDigestPage(async () => Response.json(fixture), {
      buildContext: () =>
        new Map<unknown, unknown>([['openCachedArticle', openCachedArticle]]),
      gotoHandler: async (href, opts) => {
        if (opts?.shallow) return;
        const main = ctx.document.getElementById('main-content') as HTMLElement;
        observedScrollDuringGoto = {
          top: main.scrollTop,
          left: main.scrollLeft,
        };
        for (const cb of ctx.bridge.beforeNavigateCallbacks) {
          cb({ to: { url: new URL(href, 'http://localhost') } });
        }
        if (shouldRejectGoto) {
          throw new Error('Failed to fetch /articles/art-1/__data.json');
        }
      },
    });
    await ctx.flushUi();

    const mainEl = ctx.document.getElementById('main-content') as HTMLElement;
    const storyCard = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-1"]',
    ) as HTMLElement;
    const storyLink = storyCard.querySelector(
      'a[href^="/articles/art-1"]',
    ) as HTMLAnchorElement;
    expect(storyLink).not.toBeNull();

    // 1) Successful navigation resets #main-content scrollTop/scrollLeft to 0 before goto while preserving scrollTop in the session snapshot
    mainEl.scrollTop = 340;
    mainEl.scrollLeft = 12;
    storyLink.dispatchEvent(
      new ctx.Event('click', { bubbles: true, cancelable: true }),
    );
    await ctx.flushUi();

    expect(observedScrollDuringGoto).toEqual({ top: 0, left: 0 });
    expect(openCachedArticle).not.toHaveBeenCalled();
    const savedRaw = ctx.sessionStorage.getItem(
      'feed-me-maybe:digest-snapshot:7|||',
    );
    expect(savedRaw).not.toBeNull();
    const savedSnap = JSON.parse(savedRaw!) as {
      scrollTop: number;
      awaitingReaderReturn: boolean;
    };
    expect(savedSnap.scrollTop).toBe(340);
    expect(savedSnap.awaitingReaderReturn).toBe(true);

    // 2) Silent drop: goto rejects on click -> restores scrollTop/scrollLeft and opens cached modal
    shouldRejectGoto = true;
    mainEl.scrollTop = 275;
    mainEl.scrollLeft = 8;
    storyLink.dispatchEvent(
      new ctx.Event('click', { bubbles: true, cancelable: true }),
    );
    await ctx.flushUi();

    expect(mainEl.scrollTop).toBe(275);
    expect(mainEl.scrollLeft).toBe(8);
    expect(openCachedArticle).toHaveBeenCalledTimes(1);
    expect(openCachedArticle.mock.calls[0]?.[0]).toMatchObject({
      id: 'art-1',
    });

    // 3) Silent drop: goto rejects on keyboard 'o' -> restores scrollTop/scrollLeft and opens cached modal
    openCachedArticle.mockClear();
    mainEl.scrollTop = 415;
    mainEl.scrollLeft = 6;
    storyCard.focus();
    storyCard.dispatchEvent(new ctx.Event('focusin', { bubbles: true }));
    await ctx.flushUi();
    expect(ctx.triggerShortcut('o')).toBe(true);
    await ctx.flushUi();

    expect(mainEl.scrollTop).toBe(415);
    expect(mainEl.scrollLeft).toBe(6);
    expect(openCachedArticle).toHaveBeenCalledTimes(1);
    expect(openCachedArticle.mock.calls[0]?.[0]).toMatchObject({
      id: 'art-1',
    });

    await ctx.unmountPage();

    // 4) Silent drop without openCachedArticle context -> restores scroll offsets and shows error toast
    const noModalCtx = await mountDigestPage(
      async () => Response.json(fixture),
      {
        gotoHandler: async (_href, opts) => {
          if (opts?.shallow) return;
          throw new Error('Network dropped');
        },
      },
    );
    await noModalCtx.flushUi();

    const noModalMain = noModalCtx.document.getElementById(
      'main-content',
    ) as HTMLElement;
    noModalMain.scrollTop = 190;
    noModalMain.scrollLeft = 4;
    const link = noModalCtx.target.querySelector(
      'section[aria-labelledby="start-here"] a[href^="/articles/art-1"]',
    ) as HTMLAnchorElement;
    link.dispatchEvent(
      new noModalCtx.Event('click', { bubbles: true, cancelable: true }),
    );
    await noModalCtx.flushUi();

    expect(noModalMain.scrollTop).toBe(190);
    expect(noModalMain.scrollLeft).toBe(4);
    expect(
      noModalCtx.mod
        .getToasts()
        .some(
          (t) =>
            t.type === 'error' &&
            t.message.includes('Could not open article offline'),
        ),
    ).toBe(true);

    await noModalCtx.unmountPage();
  });

  it('restores Briefing scroll offset, filters, and pagination on reader return without refetching /api/digest, reconciles offline mutations, and ignores mismatched snapshots', async () => {
    const largeFixture = makeLargePaginationFixture(130);
    let digestFetches = 0;

    const ctx1 = await mountDigestPage(
      async (url) => {
        if (url.pathname === '/api/digest') digestFetches += 1;
        return Response.json(largeFixture);
      },
      {
        gotoHandler: async (href, opts) => {
          if (opts?.shallow) return;
          for (const cb of ctx1.bridge.beforeNavigateCallbacks) {
            cb({ to: { url: new URL(href, 'http://localhost') } });
          }
        },
      },
    );
    await ctx1.flushUi();
    expect(digestFetches).toBe(1);

    // Expand All included, set search query, and paginate to 2 pages (120 items)
    const showAllBtn = Array.from(ctx1.target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Browse 130'),
    ) as HTMLButtonElement;
    expect(showAllBtn).toBeDefined();
    ctx1.activateButton(showAllBtn);
    await ctx1.flushUi();

    const searchInput = ctx1.target.querySelector(
      '#all-included-search',
    ) as HTMLInputElement;
    expect(searchInput).not.toBeNull();
    searchInput.value = 'Included Story';
    searchInput.dispatchEvent(new ctx1.Event('input', { bubbles: true }));
    await ctx1.flushUi();

    // Expand to 2 pages under the active search query so includedPagination.key matches
    const showMoreAfterQuery = Array.from(
      ctx1.target.querySelectorAll('button'),
    ).find((btn) =>
      btn.textContent?.includes('Show 60 more'),
    ) as HTMLButtonElement;
    expect(showMoreAfterQuery).toBeDefined();
    ctx1.activateButton(showMoreAfterQuery);
    await ctx1.flushUi();

    const countBeforeNav = ctx1.target.querySelectorAll(
      'section[aria-labelledby="all-included"] article[data-article-id]',
    ).length;
    expect(countBeforeNav).toBe(120);

    const main1 = ctx1.document.getElementById('main-content') as HTMLElement;
    main1.scrollTop = 510;

    // Navigate to reader -> saves snapshot with awaitingReaderReturn: true
    const articleLink = ctx1.target.querySelector(
      'section[aria-labelledby="all-included"] a[href^="/articles/art-1"]',
    ) as HTMLAnchorElement;
    articleLink.dispatchEvent(
      new ctx1.Event('click', { bubbles: true, cancelable: true }),
    );
    await ctx1.flushUi();

    const snapshotKey = 'feed-me-maybe:digest-snapshot:7|||';
    const rawSnapshot = ctx1.sessionStorage.getItem(snapshotKey);
    expect(rawSnapshot).not.toBeNull();
    const parsedSnapshot = JSON.parse(rawSnapshot!) as {
      scope: string;
      queryKey: string;
      scrollTop: number;
      showAll: boolean;
      allQuery: string;
      awaitingReaderReturn: boolean;
      includedPagination: { key: string; pages: number };
    };
    expect(parsedSnapshot.scope).toBe('reader');
    expect(parsedSnapshot.queryKey).toBe('7|||');
    expect(parsedSnapshot.scrollTop).toBe(510);
    expect(parsedSnapshot.showAll).toBe(true);
    expect(parsedSnapshot.allQuery).toBe('Included Story');
    expect(parsedSnapshot.includedPagination.pages).toBe(2);
    expect(parsedSnapshot.awaitingReaderReturn).toBe(true);

    // Enqueue an offline article update while away in reader (e.g. art-1 saved)
    await ctx1.mod.cacheArticles('reader', [
      {
        ...largeFixture.allArticles[0],
        saved: true,
        read: true,
      },
    ]);

    await ctx1.unmountPage();

    // Return to /digest with the saved snapshot -> restores without calling /api/digest
    digestFetches = 0;
    const ctx2 = await mountDigestPage(
      async (url) => {
        if (url.pathname === '/api/digest') digestFetches += 1;
        return Response.json(largeFixture);
      },
      {
        initialSessionStorage: { [snapshotKey]: rawSnapshot! },
      },
    );
    await ctx2.flushUi();

    expect(digestFetches).toBe(0);
    const main2 = ctx2.document.getElementById('main-content') as HTMLElement;
    expect(main2.scrollTop).toBe(510);
    expect(
      (ctx2.target.querySelector('#all-included-search') as HTMLInputElement)
        ?.value,
    ).toBe('Included Story');
    expect(
      ctx2.target.querySelectorAll(
        'section[aria-labelledby="all-included"] article[data-article-id]',
      ).length,
    ).toBe(120);

    // Background offline reconciliation updated art-1 to saved
    const art1SaveBtn = ctx2.target.querySelector(
      'section[aria-labelledby="all-included"] article[data-article-id="art-1"] button[aria-pressed]',
    );
    expect(art1SaveBtn?.getAttribute('aria-pressed')).toBe('true');

    // Stored snapshot now has awaitingReaderReturn: false so a non-reader reload fetches fresh
    const postReturnSnap = JSON.parse(
      ctx2.sessionStorage.getItem(snapshotKey)!,
    ) as { awaitingReaderReturn: boolean };
    expect(postReturnSnap.awaitingReaderReturn).toBe(false);

    await ctx2.unmountPage();

    // Mismatched scope ignores snapshot and fetches /api/digest
    digestFetches = 0;
    const wrongScopeCtx = await mountDigestPage(
      async (url) => {
        if (url.pathname === '/api/digest') digestFetches += 1;
        return Response.json(largeFixture);
      },
      {
        pageData: { userId: 'different-user' },
        initialSessionStorage: { [snapshotKey]: rawSnapshot! },
      },
    );
    await wrongScopeCtx.flushUi();
    expect(digestFetches).toBe(1);
    await wrongScopeCtx.unmountPage();

    // Mismatched query key (?days=3) ignores snapshot and fetches /api/digest
    digestFetches = 0;
    const wrongQueryCtx = await mountDigestPage(
      async (url) => {
        if (url.pathname === '/api/digest') digestFetches += 1;
        return Response.json(makeBriefingFixture({ windowDays: 3 }));
      },
      {
        initialUrl: 'http://localhost/digest?days=3',
        initialSessionStorage: { [snapshotKey]: rawSnapshot! },
      },
    );
    await wrongQueryCtx.flushUi();
    expect(digestFetches).toBe(1);
    await wrongQueryCtx.unmountPage();

    // Also verify activeFeedId and activeClusterFilter restoration from snapshot
    const clusterSnapshot = JSON.stringify({
      ...parsedSnapshot,
      allQuery: '',
      activeFeedId: 'feed-1',
      activeFeedTitle: 'Systems Journal',
      activeClusterFilter: {
        title: 'Grid Storage',
        articleIds: ['art-1', 'art-2'],
      },
      includedPagination: { key: '', pages: 1 },
      awaitingReaderReturn: true,
    });
    digestFetches = 0;
    const filterCtx = await mountDigestPage(
      async (url) => {
        if (url.pathname === '/api/digest') digestFetches += 1;
        return Response.json(largeFixture);
      },
      {
        initialSessionStorage: { [snapshotKey]: clusterSnapshot },
      },
    );
    await filterCtx.flushUi();
    expect(digestFetches).toBe(0);
    expect(filterCtx.target.textContent).toContain('Cluster: Grid Storage');
    expect(filterCtx.target.textContent).toContain('Systems Journal');
    await filterCtx.unmountPage();
  });

  it('prunes empty themes, updates source counts and totalFeeds, and clears activeFeedId when hiding the final story of a feed and theme', async () => {
    const betaStory = makeDigestArticle(
      'art-beta',
      'feed-beta',
      'Beta Policy',
      'Beta Policy Roundup',
      90,
    );
    const alphaStory = makeDigestArticle(
      'art-alpha',
      'feed-alpha',
      'Alpha Systems',
      'Alpha Grid Expansion',
      85,
    );
    const fixture = makeBriefingFixture({
      totalArticles: 2,
      totalFeeds: 2,
      unreadArticles: 2,
      savedArticles: 0,
      deduplicatedArticles: 2,
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 },
        { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      ],
      allArticles: [betaStory, alphaStory],
      themes: [
        {
          name: 'Policy Briefs',
          summary: 'Regulatory filings',
          articles: [betaStory],
        },
        {
          name: 'Grid Storage',
          summary: 'Battery deployments',
          articles: [alphaStory],
        },
      ],
      topStories: [
        {
          article: betaStory,
          reason: 'Policy update',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-beta'],
        },
      ],
      briefing: {
        headline: 'Daily Briefing',
        summary: 'Two sources today',
        topSignal: [
          {
            article: betaStory,
            reason: 'Policy update',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-beta'],
          },
          {
            article: alphaStory,
            reason: 'Grid expansion',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-alpha'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 2,
        eligibleArticles: 2,
        read: 0,
        unread: 2,
        visibleUnread: 2,
        saved: 0,
        deduplicatedArticles: 2,
      },
    });

    const ctx = await mountDigestPage(async (url, init) => {
      if (url.pathname === '/api/digest') return Response.json(fixture);
      if (
        url.pathname === '/api/articles/art-beta/action' &&
        init?.method === 'POST'
      ) {
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    });
    await ctx.flushUi();

    // Select Beta Policy source filter first
    const betaSourceBtn = Array.from(
      ctx.target.querySelectorAll<HTMLButtonElement>('aside button'),
    ).find((btn) => btn.textContent?.includes('Beta Policy'));
    expect(betaSourceBtn).toBeDefined();
    ctx.activateButton(betaSourceBtn!);
    await ctx.flushUi();
    expect(betaSourceBtn?.getAttribute('aria-pressed')).toBe('true');

    // Verify initial Related themes (2) and Sources (2)
    expect(ctx.target.textContent).toContain('Related themes');
    expect(ctx.target.textContent).toContain('(2)');
    expect(ctx.target.textContent).toContain('Policy Briefs');

    // Hide Beta Policy's only story
    const betaCard = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-beta"]',
    ) as HTMLElement;
    const hideBtn = Array.from(
      betaCard.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('hide'),
    );
    expect(hideBtn).toBeDefined();
    ctx.activateButton(hideBtn!);
    await ctx.flushUi();

    // Policy Briefs theme is pruned and Related themes header shows (1)
    expect(ctx.target.textContent).not.toContain('Policy Briefs');
    expect(ctx.target.textContent).toContain('Grid Storage');
    const summaries = Array.from(
      ctx.target.querySelectorAll('aside summary'),
    ).map((el) => el.textContent?.replace(/\s+/g, ' ').trim() ?? '');
    expect(summaries).toContain('Related themes (1)');
    expect(summaries).toContain('Sources (1)');

    // Beta Policy disappears from Sources and activeFeedId filter cleared cleanly (no empty-filter message)
    const asideText = ctx.target.querySelector('aside')?.textContent ?? '';
    expect(asideText).not.toContain('Beta Policy');
    expect(ctx.target.textContent).not.toContain(
      'No included stories match that filter.',
    );
    expect(ctx.target.textContent).toContain('Alpha Grid Expansion');

    await ctx.unmountPage();
  });

  it('updates summary tiles by exact deltas on a bounded cached offline briefing without dropping to partial-list counts', async () => {
    const storyA = makeDigestArticle(
      'art-a',
      'feed-alpha',
      'Alpha Systems',
      'Bounded Story A',
      90,
    );
    const storyB: DigestArticle = {
      ...makeDigestArticle(
        'art-b',
        'feed-gamma',
        'Gamma Research',
        'Bounded Story B',
        85,
      ),
      read: 1,
    };

    const boundedFixture = makeBriefingFixture({
      totalArticles: 18,
      totalFeeds: 3,
      unreadArticles: 12,
      savedArticles: 2,
      deduplicatedArticles: 15,
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Systems', count: 10 },
        { feedId: 'feed-gamma', title: 'Gamma Research', count: 7 },
        { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      ],
      allArticles: [storyA, storyB],
      briefing: {
        headline: 'Bounded Offline Briefing',
        summary: 'Cached subset of 18 stories',
        topSignal: [
          {
            article: storyA,
            reason: 'Top signal A',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-a'],
          },
          {
            article: storyB,
            reason: 'Top signal B',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-b'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 20,
        eligibleArticles: 18,
        read: 6,
        unread: 12,
        visibleUnread: 12,
        saved: 2,
        deduplicatedArticles: 15,
        duplicateArticles: 3,
      },
    });

    const ctx = await mountDigestPage(
      async () => new Response(null, { status: 503 }),
    );
    vi.stubGlobal('navigator', { onLine: false });
    await ctx.mod.cacheDigest('reader', {
      id: 'briefing-7',
      generatedAt: boundedFixture.generatedAt,
      payload: boundedFixture as unknown as Record<string, unknown>,
    });
    ctx.activateButton(ctx.findButtonByText('Retry'));
    await ctx.flushUi();

    const readTileValue = (label: string): string => {
      const labels = Array.from(ctx.target.querySelectorAll('div'));
      const tileLabel = labels.find((el) => el.textContent?.trim() === label);
      return tileLabel?.nextElementSibling?.textContent?.trim() ?? '';
    };

    expect(readTileValue('Eligible')).toBe('18');
    expect(readTileValue('Read')).toBe('6');
    expect(readTileValue('Unread')).toBe('12');
    expect(readTileValue('Grouped')).toBe('15');

    // Mark storyA read while offline -> Read: 7, Unread: 11 (NOT 2/0 from partial list)
    const cardA = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-a"]',
    ) as HTMLElement;
    const readBtn = Array.from(
      cardA.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('read'),
    );
    expect(readBtn).toBeDefined();
    ctx.activateButton(readBtn!);
    await ctx.flushUi();

    expect(readTileValue('Eligible')).toBe('18');
    expect(readTileValue('Read')).toBe('7');
    expect(readTileValue('Unread')).toBe('11');
    expect(readTileValue('Grouped')).toBe('15');

    // Hide storyB (which is read) -> Eligible: 17, Read: 6, Unread: 11, Grouped: 14
    const cardB = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-b"]',
    ) as HTMLElement;
    const hideBtn = Array.from(
      cardB.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('hide'),
    );
    expect(hideBtn).toBeDefined();
    ctx.activateButton(hideBtn!);
    await ctx.flushUi();

    expect(readTileValue('Eligible')).toBe('17');
    expect(readTileValue('Read')).toBe('6');
    expect(readTileValue('Unread')).toBe('11');
    expect(readTileValue('Grouped')).toBe('14');

    await ctx.unmountPage();
  });

  it('restores only the earlier undone story, its theme, and its source count while preserving a later story triage action in UI and cache', async () => {
    const storyA = makeDigestArticle(
      'art-a',
      'feed-beta',
      'Beta Policy',
      'Beta Policy Roundup',
      90,
    );
    const storyB = makeDigestArticle(
      'art-b',
      'feed-alpha',
      'Alpha Systems',
      'Regional Grid Storage',
      85,
    );
    const fixture = makeBriefingFixture({
      totalArticles: 2,
      totalFeeds: 2,
      unreadArticles: 2,
      savedArticles: 0,
      deduplicatedArticles: 2,
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 },
        { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      ],
      allArticles: [storyA, storyB],
      themes: [
        {
          name: 'Policy Briefs',
          summary: 'Regulatory filings',
          articles: [storyA],
        },
        {
          name: 'Grid Storage',
          summary: 'Battery deployments',
          articles: [storyB],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: 'Daily Briefing',
        summary: 'Concurrent undo test',
        topSignal: [
          {
            article: storyA,
            reason: 'Policy update',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-a'],
          },
          {
            article: storyB,
            reason: 'Grid storage update',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-b'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 2,
        eligibleArticles: 2,
        read: 0,
        unread: 2,
        visibleUnread: 2,
        saved: 0,
        deduplicatedArticles: 2,
      },
    });

    let opCounter = 0;
    const operations = new Map<string, string>();
    const ctx = await mountDigestPage(async (url, init) => {
      if (url.pathname === '/api/digest') return Response.json(fixture);
      if (url.pathname === '/api/article-state') {
        const parsed = JSON.parse(String(init?.body || '{}')) as {
          articleId: string;
          action: string;
        };
        const operationId = `op-${++opCounter}`;
        operations.set(operationId, parsed.articleId);
        return Response.json({
          operationId,
          changes: [{ changed: true }],
        });
      }
      if (url.pathname === '/api/article-state/undo') {
        const parsed = JSON.parse(String(init?.body || '{}')) as {
          operationId: string;
        };
        const restoredId = operations.get(parsed.operationId);
        return Response.json({
          restoredArticleIds: restoredId ? [restoredId] : [],
        });
      }
      return Response.json({ ok: true });
    });
    await ctx.flushUi();

    // 1. Hide story A (prunes Policy Briefs and Beta Policy)
    const cardA = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-a"]',
    ) as HTMLElement;
    const hideBtnA = Array.from(
      cardA.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('hide'),
    );
    ctx.activateButton(hideBtnA!);
    await ctx.flushUi();

    const firstUndoToast = ctx.mod
      .getToasts()
      .find((t) => t.action?.label === 'Undo');
    expect(firstUndoToast).toBeDefined();

    // 2. Save story B while first Undo toast is still visible
    const cardB = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-b"]',
    ) as HTMLElement;
    const saveBtnB = Array.from(
      cardB.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('save'),
    );
    ctx.activateButton(saveBtnB!);
    await ctx.flushUi();

    expect(saveBtnB?.getAttribute('aria-pressed')).toBe('true');

    // 3. Click Undo on story A's earlier toast
    await firstUndoToast!.action!.run();
    await ctx.flushUi();

    // Story A, Policy Briefs theme, and Beta Policy source are restored
    expect(
      ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-a"]',
      ),
    ).not.toBeNull();
    expect(ctx.target.textContent).toContain('Policy Briefs');
    expect(ctx.target.textContent).toContain('Beta Policy');

    // Story B retains its newer Saved state in the DOM
    const cardBAfter = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-b"]',
    ) as HTMLElement;
    const saveBtnBAfter = Array.from(
      cardBAfter.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('save'),
    );
    expect(saveBtnBAfter?.getAttribute('aria-pressed')).toBe('true');

    // Cached digest preserves BOTH restored story A and saved story B
    const cachedDigests = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: {
        allArticles: Array<{ id: string; saved?: number }>;
        totalFeeds?: number;
        themes?: Array<{ name: string }>;
      };
    }>;
    const cached = cachedDigests.find((d) => d.id === 'briefing-7')?.payload;
    expect(cached?.allArticles.map((a) => a.id)).toEqual(['art-a', 'art-b']);
    expect(cached?.allArticles.find((a) => a.id === 'art-b')?.saved).toBe(1);
    expect(cached?.totalFeeds).toBe(2);
    expect(cached?.themes?.map((t) => t.name)).toEqual([
      'Policy Briefs',
      'Grid Storage',
    ]);

    await ctx.unmountPage();
  });

  it('skips DOM splicing and target cache overwrite on Undo after switching briefings while still restoring offline article state', async () => {
    const storyA = makeDigestArticle(
      'art-a',
      'feed-beta',
      'Beta Policy',
      'Beta Policy Roundup',
      90,
    );
    const storyB = makeDigestArticle(
      'art-b',
      'feed-alpha',
      'Alpha Systems',
      'Regional Grid Storage',
      85,
    );
    const storyC = makeDigestArticle(
      'art-c',
      'feed-gamma',
      'Gamma Climate',
      'Two-Week Ocean Currents',
      80,
    );

    const briefing7 = makeBriefingFixture({
      windowDays: 7,
      signature: 'sig-7d',
      generatedAt: 1_700_600_000_000,
      totalArticles: 2,
      totalFeeds: 2,
      unreadArticles: 2,
      savedArticles: 0,
      deduplicatedArticles: 2,
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 },
        { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      ],
      allArticles: [storyA, storyB],
      themes: [
        {
          name: 'Policy Briefs',
          summary: 'Regulatory filings',
          articles: [storyA],
        },
        {
          name: 'Grid Storage',
          summary: 'Battery deployments',
          articles: [storyB],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: '7-Day Briefing',
        summary: 'Weekly summary',
        topSignal: [
          {
            article: storyA,
            reason: 'Policy update',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-a'],
          },
          {
            article: storyB,
            reason: 'Grid storage update',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-b'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 2,
        eligibleArticles: 2,
        read: 0,
        unread: 2,
        visibleUnread: 2,
        saved: 0,
        deduplicatedArticles: 2,
      },
    });

    const briefing14 = makeBriefingFixture({
      windowDays: 14,
      signature: 'sig-14d',
      generatedAt: 1_700_600_005_000,
      totalArticles: 1,
      totalFeeds: 1,
      unreadArticles: 1,
      savedArticles: 0,
      deduplicatedArticles: 1,
      activeFeeds: [{ feedId: 'feed-gamma', title: 'Gamma Climate', count: 1 }],
      allArticles: [storyC],
      themes: [
        {
          name: 'Ocean Systems',
          summary: 'Current measurements',
          articles: [storyC],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: '14-Day Briefing',
        summary: 'Two-week summary',
        topSignal: [
          {
            article: storyC,
            reason: 'Ocean update',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-c'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 1,
        eligibleArticles: 1,
        read: 0,
        unread: 1,
        visibleUnread: 1,
        saved: 0,
        deduplicatedArticles: 1,
      },
    });

    let undoRequests = 0;
    const ctx = await mountDigestPage(async (url, init) => {
      if (url.pathname === '/api/digest') {
        const days = url.searchParams.get('days');
        return Response.json(days === '14' ? briefing14 : briefing7);
      }
      if (url.pathname === '/api/article-state') {
        return Response.json({
          operationId: 'op-hide-a',
          changes: [{ changed: true }],
        });
      }
      if (url.pathname === '/api/article-state/undo') {
        undoRequests += 1;
        const parsed = JSON.parse(String(init?.body || '{}')) as {
          operationId?: string;
        };
        expect(parsed.operationId).toBe('op-hide-a');
        return Response.json({ restoredArticleIds: ['art-a'] });
      }
      return Response.json({ ok: true });
    });
    await ctx.flushUi();

    // 1. Hide story A in the 7-day briefing
    const cardA = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-a"]',
    ) as HTMLElement;
    const hideBtnA = Array.from(
      cardA.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('hide'),
    );
    ctx.activateButton(hideBtnA!);
    await ctx.flushUi();

    const undoToast = ctx.mod
      .getToasts()
      .find((t) => t.action?.label === 'Undo');
    expect(undoToast).toBeDefined();

    // 2. Switch in-place to the 14-day briefing while the Undo toast is open
    const windowSelect = ctx.target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    windowSelect.value = '14';
    windowSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
    await ctx.flushUi();

    expect(
      ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-c"]',
      ),
    ).not.toBeNull();
    expect(
      ctx.target.querySelector('article[data-article-id="art-a"]'),
    ).toBeNull();

    // 3. Click Undo from the earlier 7-day briefing toast
    await undoToast!.action!.run();
    await ctx.flushUi();

    expect(undoRequests).toBe(1);

    // 14-day briefing DOM remains completely uncorrupted
    expect(
      ctx.target.querySelector('article[data-article-id="art-a"]'),
    ).toBeNull();
    expect(
      ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-c"]',
      ),
    ).not.toBeNull();
    expect(ctx.target.textContent).not.toContain('Policy Briefs');
    expect(ctx.target.textContent).not.toContain('Beta Policy Roundup');
    expect(ctx.target.textContent).toContain('Sources (1)');

    // IndexedDB cache for briefing-14 remains clean (only art-c)
    const cachedDigests = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: {
        allArticles: Array<{ id: string }>;
        totalArticles?: number;
        totalFeeds?: number;
        themes?: Array<{ name: string }>;
      };
    }>;
    const cached14 = cachedDigests.find((d) => d.id === 'briefing-14')?.payload;
    expect(cached14?.allArticles.map((a) => a.id)).toEqual(['art-c']);
    expect(cached14?.totalArticles).toBe(1);
    expect(cached14?.totalFeeds).toBe(1);
    expect(cached14?.themes?.map((t) => t.name)).toEqual(['Ocean Systems']);

    // Offline article state for art-a was still restored by onUndo
    const cachedArticles = (await getCachedArticles('reader')) as Array<{
      id: string;
      hidden?: boolean;
    }>;
    const restoredOfflineA = cachedArticles.find((a) => a.id === 'art-a');
    expect(restoredOfflineA?.hidden).toBe(false);

    await ctx.unmountPage();
  });

  it('skips rollback splicing when an in-flight triage request fails after switching briefings', async () => {
    const storyA = makeDigestArticle(
      'art-a',
      'feed-beta',
      'Beta Policy',
      'Beta Policy Roundup',
      90,
    );
    const storyB = makeDigestArticle(
      'art-b',
      'feed-alpha',
      'Alpha Systems',
      'Regional Grid Storage',
      85,
    );
    const storyC = makeDigestArticle(
      'art-c',
      'feed-gamma',
      'Gamma Climate',
      'Two-Week Ocean Currents',
      80,
    );

    const briefing7 = makeBriefingFixture({
      windowDays: 7,
      signature: 'sig-7d',
      generatedAt: 1_700_600_000_000,
      totalArticles: 2,
      totalFeeds: 2,
      unreadArticles: 2,
      savedArticles: 0,
      deduplicatedArticles: 2,
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 },
        { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      ],
      allArticles: [storyA, storyB],
      themes: [
        {
          name: 'Policy Briefs',
          summary: 'Regulatory filings',
          articles: [storyA],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: '7-Day Briefing',
        summary: 'Weekly summary',
        topSignal: [
          {
            article: storyA,
            reason: 'Policy update',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-a'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 2,
        eligibleArticles: 2,
        read: 0,
        unread: 2,
        visibleUnread: 2,
        saved: 0,
        deduplicatedArticles: 2,
      },
    });

    const briefing14 = makeBriefingFixture({
      windowDays: 14,
      signature: 'sig-14d',
      generatedAt: 1_700_600_005_000,
      totalArticles: 1,
      totalFeeds: 1,
      unreadArticles: 1,
      savedArticles: 0,
      deduplicatedArticles: 1,
      activeFeeds: [{ feedId: 'feed-gamma', title: 'Gamma Climate', count: 1 }],
      allArticles: [storyC],
      themes: [
        {
          name: 'Ocean Systems',
          summary: 'Current measurements',
          articles: [storyC],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: '14-Day Briefing',
        summary: 'Two-week summary',
        topSignal: [
          {
            article: storyC,
            reason: 'Ocean update',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-c'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 1,
        eligibleArticles: 1,
        read: 0,
        unread: 1,
        visibleUnread: 1,
        saved: 0,
        deduplicatedArticles: 1,
      },
    });

    let failArticleState: ((res: Response) => void) | null = null;
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    try {
      const ctx = await mountDigestPage(async (url) => {
        if (url.pathname === '/api/digest') {
          const days = url.searchParams.get('days');
          return Response.json(days === '14' ? briefing14 : briefing7);
        }
        if (url.pathname === '/api/article-state') {
          return await new Promise<Response>((resolve) => {
            failArticleState = resolve;
          });
        }
        return Response.json({ ok: true });
      });
      await ctx.flushUi();

      // 1. Trigger Hide on story A (request remains in-flight)
      const cardA = ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-a"]',
      ) as HTMLElement;
      const hideBtnA = Array.from(
        cardA.querySelectorAll<HTMLButtonElement>('button'),
      ).find((btn) =>
        (btn.getAttribute('aria-label') || btn.textContent || '')
          .toLowerCase()
          .includes('hide'),
      );
      ctx.activateButton(hideBtnA!);
      await ctx.flushUi();

      expect(failArticleState).not.toBeNull();

      // 2. Switch to 14-day briefing before the triage request settles
      const windowSelect = ctx.target.querySelector(
        '#briefing-window',
      ) as HTMLSelectElement;
      windowSelect.value = '14';
      windowSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
      await ctx.flushUi();

      expect(
        ctx.target.querySelector('article[data-article-id="art-c"]'),
      ).not.toBeNull();

      // 3. Fail the in-flight triage request
      failArticleState!(
        Response.json({ error: 'Database unavailable' }, { status: 500 }),
      );
      await ctx.flushUi();

      // 14-day briefing DOM and IndexedDB cache remain uncorrupted
      expect(
        ctx.target.querySelector('article[data-article-id="art-a"]'),
      ).toBeNull();
      expect(
        ctx.target.querySelector(
          'section[aria-labelledby="start-here"] article[data-article-id="art-c"]',
        ),
      ).not.toBeNull();
      expect(ctx.target.textContent).not.toContain('Policy Briefs');
      expect(ctx.target.textContent).not.toContain('Beta Policy Roundup');
      expect(ctx.target.textContent).toContain('Sources (1)');

      const cachedDigests = (await ctx.mod.getCachedDigests(
        'reader',
      )) as Array<{
        id: string;
        payload: {
          allArticles: Array<{ id: string }>;
          totalArticles?: number;
        };
      }>;
      const cached14 = cachedDigests.find(
        (d) => d.id === 'briefing-14',
      )?.payload;
      expect(cached14?.allArticles.map((a) => a.id)).toEqual(['art-c']);
      expect(cached14?.totalArticles).toBe(1);

      await ctx.unmountPage();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('restores the hidden article in place if the reader switches briefings and returns to the exact same briefing before clicking Undo', async () => {
    const storyA = makeDigestArticle(
      'art-a',
      'feed-beta',
      'Beta Policy',
      'Beta Policy Roundup',
      90,
    );
    const storyB = makeDigestArticle(
      'art-b',
      'feed-alpha',
      'Alpha Systems',
      'Regional Grid Storage',
      85,
    );
    const storyC = makeDigestArticle(
      'art-c',
      'feed-gamma',
      'Gamma Climate',
      'Two-Week Ocean Currents',
      80,
    );

    const briefing7Initial = makeBriefingFixture({
      windowDays: 7,
      signature: 'sig-7d',
      generatedAt: 1_700_600_000_000,
      totalArticles: 2,
      totalFeeds: 2,
      unreadArticles: 2,
      savedArticles: 0,
      deduplicatedArticles: 2,
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 },
        { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      ],
      allArticles: [storyA, storyB],
      themes: [
        {
          name: 'Policy Briefs',
          summary: 'Regulatory filings',
          articles: [storyA],
        },
        {
          name: 'Grid Storage',
          summary: 'Battery deployments',
          articles: [storyB],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: '7-Day Briefing',
        summary: 'Weekly summary',
        topSignal: [
          {
            article: storyA,
            reason: 'Policy update',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-a'],
          },
          {
            article: storyB,
            reason: 'Grid storage update',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-b'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 2,
        eligibleArticles: 2,
        read: 0,
        unread: 2,
        visibleUnread: 2,
        saved: 0,
        deduplicatedArticles: 2,
      },
    });

    const briefing7AfterHide = makeBriefingFixture({
      windowDays: 7,
      signature: 'sig-7d',
      generatedAt: 1_700_600_000_000,
      totalArticles: 1,
      totalFeeds: 1,
      unreadArticles: 1,
      savedArticles: 0,
      deduplicatedArticles: 1,
      activeFeeds: [{ feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 }],
      allArticles: [storyB],
      themes: [
        {
          name: 'Grid Storage',
          summary: 'Battery deployments',
          articles: [storyB],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: '7-Day Briefing',
        summary: 'Weekly summary',
        topSignal: [
          {
            article: storyB,
            reason: 'Grid storage update',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-b'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 2,
        eligibleArticles: 1,
        read: 0,
        unread: 1,
        visibleUnread: 1,
        saved: 0,
        deduplicatedArticles: 1,
      },
    });

    const briefing14 = makeBriefingFixture({
      windowDays: 14,
      signature: 'sig-14d',
      generatedAt: 1_700_600_005_000,
      totalArticles: 1,
      totalFeeds: 1,
      unreadArticles: 1,
      savedArticles: 0,
      deduplicatedArticles: 1,
      activeFeeds: [{ feedId: 'feed-gamma', title: 'Gamma Climate', count: 1 }],
      allArticles: [storyC],
      themes: [
        {
          name: 'Ocean Systems',
          summary: 'Current measurements',
          articles: [storyC],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: '14-Day Briefing',
        summary: 'Two-week summary',
        topSignal: [
          {
            article: storyC,
            reason: 'Ocean update',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-c'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 1,
        eligibleArticles: 1,
        read: 0,
        unread: 1,
        visibleUnread: 1,
        saved: 0,
        deduplicatedArticles: 1,
      },
    });

    let hiddenOnServer = false;
    const ctx = await mountDigestPage(async (url) => {
      if (url.pathname === '/api/digest') {
        const days = url.searchParams.get('days');
        if (days === '14') return Response.json(briefing14);
        return Response.json(
          hiddenOnServer ? briefing7AfterHide : briefing7Initial,
        );
      }
      if (url.pathname === '/api/article-state') {
        hiddenOnServer = true;
        return Response.json({
          operationId: 'op-hide-a',
          changes: [{ changed: true }],
        });
      }
      if (url.pathname === '/api/article-state/undo') {
        hiddenOnServer = false;
        return Response.json({ restoredArticleIds: ['art-a'] });
      }
      return Response.json({ ok: true });
    });
    await ctx.flushUi();

    // 1. Hide story A in 7-day briefing
    const cardA = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-a"]',
    ) as HTMLElement;
    const hideBtnA = Array.from(
      cardA.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('hide'),
    );
    ctx.activateButton(hideBtnA!);
    await ctx.flushUi();

    const undoToast = ctx.mod
      .getToasts()
      .find((t) => t.action?.label === 'Undo');
    expect(undoToast).toBeDefined();

    // 2. Switch to 14-day briefing, then back to the exact same 7-day briefing
    const windowSelect = ctx.target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    windowSelect.value = '14';
    windowSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
    await ctx.flushUi();

    windowSelect.value = '7';
    windowSelect.dispatchEvent(new ctx.Event('change', { bubbles: true }));
    await ctx.flushUi();

    expect(
      ctx.target.querySelector('article[data-article-id="art-a"]'),
    ).toBeNull();

    // 3. Click Undo -> restores story A in place because identity matches
    await undoToast!.action!.run();
    await ctx.flushUi();

    expect(
      ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-a"]',
      ),
    ).not.toBeNull();
    expect(ctx.target.textContent).toContain('Policy Briefs');

    const cachedDigests = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: {
        allArticles: Array<{ id: string }>;
        totalArticles?: number;
      };
    }>;
    const cached7 = cachedDigests.find((d) => d.id === 'briefing-7')?.payload;
    expect(cached7?.allArticles.map((a) => a.id)).toEqual(['art-a', 'art-b']);
    expect(cached7?.totalArticles).toBe(2);

    await ctx.unmountPage();
  });

  it('skips DOM splicing and target cache overwrite on Undo after refreshing the same window to a new briefing identity', async () => {
    const storyA = makeDigestArticle(
      'art-a',
      'feed-beta',
      'Beta Policy',
      'Beta Policy Roundup',
      90,
    );
    const storyB = makeDigestArticle(
      'art-b',
      'feed-alpha',
      'Alpha Systems',
      'Regional Grid Storage',
      85,
    );
    const storyFresh = makeDigestArticle(
      'art-fresh',
      'feed-delta',
      'Delta Hardware',
      'Refreshed 7-Day Hardware Lead',
      95,
    );

    const briefing7Initial = makeBriefingFixture({
      windowDays: 7,
      signature: 'sig-7d-v1',
      generatedAt: 1_700_600_000_000,
      totalArticles: 2,
      totalFeeds: 2,
      unreadArticles: 2,
      savedArticles: 0,
      deduplicatedArticles: 2,
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 },
        { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      ],
      allArticles: [storyA, storyB],
      themes: [
        {
          name: 'Policy Briefs',
          summary: 'Regulatory filings',
          articles: [storyA],
        },
        {
          name: 'Grid Storage',
          summary: 'Battery deployments',
          articles: [storyB],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: '7-Day Briefing v1',
        summary: 'Initial weekly summary',
        topSignal: [
          {
            article: storyA,
            reason: 'Policy update',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-a'],
          },
          {
            article: storyB,
            reason: 'Grid storage update',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-b'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 2,
        eligibleArticles: 2,
        read: 0,
        unread: 2,
        visibleUnread: 2,
        saved: 0,
        deduplicatedArticles: 2,
      },
    });

    const briefing7Refreshed = makeBriefingFixture({
      windowDays: 7,
      signature: 'sig-7d-v2',
      generatedAt: 1_700_600_120_000,
      totalArticles: 1,
      totalFeeds: 1,
      unreadArticles: 1,
      savedArticles: 0,
      deduplicatedArticles: 1,
      activeFeeds: [
        { feedId: 'feed-delta', title: 'Delta Hardware', count: 1 },
      ],
      allArticles: [storyFresh],
      themes: [
        {
          name: 'Hardware Dispatch',
          summary: 'Fresh silicon notes',
          articles: [storyFresh],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: '7-Day Briefing v2',
        summary: 'Refreshed weekly summary',
        topSignal: [
          {
            article: storyFresh,
            reason: 'Hardware breakthrough',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-fresh'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 1,
        eligibleArticles: 1,
        read: 0,
        unread: 1,
        visibleUnread: 1,
        saved: 0,
        deduplicatedArticles: 1,
      },
    });

    let undoRequests = 0;
    const ctx = await mountDigestPage(async (url) => {
      if (url.pathname === '/api/digest') {
        const isRefresh = url.searchParams.get('refresh') === '1';
        return Response.json(isRefresh ? briefing7Refreshed : briefing7Initial);
      }
      if (url.pathname === '/api/article-state') {
        return Response.json({
          operationId: 'op-hide-a-v1',
          changes: [{ changed: true }],
        });
      }
      if (url.pathname === '/api/article-state/undo') {
        undoRequests += 1;
        return Response.json({ restoredArticleIds: ['art-a'] });
      }
      return Response.json({ ok: true });
    });
    await ctx.flushUi();

    // 1. Hide story A in the initial 7-day briefing (sig-7d-v1)
    const cardA = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-a"]',
    ) as HTMLElement;
    const hideBtnA = Array.from(
      cardA.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('hide'),
    );
    ctx.activateButton(hideBtnA!);
    await ctx.flushUi();

    const undoToast = ctx.mod
      .getToasts()
      .find((t) => t.action?.label === 'Undo');
    expect(undoToast).toBeDefined();

    // 2. Refresh the same 7-day window (same query key) to a new briefing identity (sig-7d-v2)
    const refreshBtn = ctx.findButtonByAriaLabel('Refresh briefing');
    ctx.activateButton(refreshBtn);
    await ctx.flushUi();

    expect(
      ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-fresh"]',
      ),
    ).not.toBeNull();
    expect(
      ctx.target.querySelector('article[data-article-id="art-a"]'),
    ).toBeNull();

    // 3. Click Undo from the earlier v1 toast -> identity mismatch guards DOM & cache
    await undoToast!.action!.run();
    await ctx.flushUi();

    expect(undoRequests).toBe(1);
    expect(
      ctx.target.querySelector('article[data-article-id="art-a"]'),
    ).toBeNull();
    expect(
      ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-fresh"]',
      ),
    ).not.toBeNull();
    expect(ctx.target.textContent).not.toContain('Policy Briefs');
    expect(ctx.target.textContent).not.toContain('Beta Policy Roundup');
    expect(ctx.target.textContent).toContain('Sources (1)');

    // IndexedDB cache for briefing-7 retains only the refreshed v2 briefing
    const cachedDigests = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: {
        allArticles: Array<{ id: string }>;
        totalArticles?: number;
        themes?: Array<{ name: string }>;
      };
    }>;
    const cached7 = cachedDigests.find((d) => d.id === 'briefing-7')?.payload;
    expect(cached7?.allArticles.map((a) => a.id)).toEqual(['art-fresh']);
    expect(cached7?.totalArticles).toBe(1);
    expect(cached7?.themes?.map((t) => t.name)).toEqual(['Hardware Dispatch']);

    // Offline article state for art-a was still restored by onUndo
    const cachedArticles = (await getCachedArticles('reader')) as Array<{
      id: string;
      hidden?: boolean;
    }>;
    const restoredOfflineA = cachedArticles.find((a) => a.id === 'art-a');
    expect(restoredOfflineA?.hidden).toBe(false);

    await ctx.unmountPage();
  });

  it('skips failure rollback and focus restoration when an in-flight triage request fails after switching scopes', async () => {
    const storyGlobal: DigestArticle = {
      ...makeDigestArticle(
        'art-global-1',
        'feed-policy',
        'Grid Policy Dispatch',
        'Global Policy Story',
        90,
      ),
      feed_category: 'Policy',
    };
    const storyGlobal2: DigestArticle = {
      ...makeDigestArticle(
        'art-global-2',
        'feed-policy',
        'Grid Policy Dispatch',
        'Second Policy Story',
        85,
      ),
      feed_category: 'Policy',
    };
    const storyEng: DigestArticle = {
      ...makeDigestArticle(
        'art-eng-1',
        'feed-eng-1',
        'Systems Journal',
        'Engineering Scoped Story',
        93,
      ),
      feed_category: 'Engineering',
    };

    const globalFixture = makeBriefingFixture({
      windowDays: 7,
      totalArticles: 2,
      totalFeeds: 1,
      unreadArticles: 2,
      savedArticles: 0,
      deduplicatedArticles: 2,
      activeFeeds: [
        { feedId: 'feed-policy', title: 'Grid Policy Dispatch', count: 2 },
      ],
      allArticles: [storyGlobal, storyGlobal2],
      themes: [
        {
          name: 'Policy Theme',
          summary: 'Policy updates',
          articles: [storyGlobal, storyGlobal2],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: 'Global Briefing',
        summary: 'All feeds',
        topSignal: [
          {
            article: storyGlobal,
            reason: 'Policy lead',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-global-1'],
          },
          {
            article: storyGlobal2,
            reason: 'Policy follow-up',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-global-2'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 2,
        eligibleArticles: 2,
        read: 0,
        unread: 2,
        visibleUnread: 2,
        saved: 0,
        deduplicatedArticles: 2,
      },
    });

    const engFixture = makeBriefingFixture({
      windowDays: 7,
      category: 'Engineering',
      totalArticles: 1,
      totalFeeds: 1,
      unreadArticles: 1,
      savedArticles: 0,
      deduplicatedArticles: 1,
      activeFeeds: [
        { feedId: 'feed-eng-1', title: 'Systems Journal', count: 1 },
      ],
      allArticles: [storyEng],
      themes: [
        {
          name: 'Engineering Theme',
          summary: 'Systems notes',
          articles: [storyEng],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: 'Engineering Briefing',
        summary: 'Engineering scope',
        topSignal: [
          {
            article: storyEng,
            reason: 'Systems lead',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-eng-1'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 1,
        eligibleArticles: 1,
        read: 0,
        unread: 1,
        visibleUnread: 1,
        saved: 0,
        deduplicatedArticles: 1,
      },
    });

    let resolveArticleState!: (res: Response) => void;
    const pendingArticleState = new Promise<Response>((resolve) => {
      resolveArticleState = resolve;
    });
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    try {
      const ctx = await mountDigestPage(
        async (url) => {
          if (url.pathname === '/api/digest') {
            return Response.json(
              url.searchParams.get('category') === 'Engineering'
                ? engFixture
                : globalFixture,
            );
          }
          if (url.pathname === '/api/article-state') {
            return pendingArticleState;
          }
          return Response.json({ ok: true });
        },
        {
          pageData: {
            userId: 'reader',
            feedCategories: ['Engineering', 'Policy'],
            feeds: [
              {
                id: 'feed-eng-1',
                title: 'Systems Journal',
                category: 'Engineering',
              },
              {
                id: 'feed-policy',
                title: 'Grid Policy Dispatch',
                category: 'Policy',
              },
            ],
          },
        },
      );
      await ctx.flushUi();

      // Focus storyGlobal's card and start hiding it (request remains in-flight)
      const cardGlobal = ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-global-1"]',
      ) as HTMLElement;
      const primaryGlobalLink = cardGlobal.querySelector(
        '[data-digest-primary-link]',
      ) as HTMLElement;
      primaryGlobalLink.focus();

      const hideBtnGlobal = Array.from(
        cardGlobal.querySelectorAll<HTMLButtonElement>('button'),
      ).find((btn) =>
        (btn.getAttribute('aria-label') || btn.textContent || '')
          .toLowerCase()
          .includes('hide'),
      );
      expect(hideBtnGlobal).toBeDefined();
      ctx.activateButton(hideBtnGlobal!);
      await ctx.flushUi();

      // Switch scope to Category: Engineering while the hide request is still in-flight
      const scopeSelect = ctx.target.querySelector(
        '#briefing-scope',
      ) as HTMLSelectElement;
      scopeSelect.value = 'category:Engineering';
      scopeSelect.dispatchEvent(
        new ctx.target.ownerDocument.defaultView!.Event('change', {
          bubbles: true,
        }),
      );
      await ctx.flushUi();

      const engLink = ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-eng-1"] [data-digest-primary-link]',
      ) as HTMLElement;
      expect(engLink).not.toBeNull();
      engLink.focus();
      expect(ctx.target.ownerDocument.activeElement).toBe(engLink);

      // Fail the in-flight triage request from the previous view with a non-transient error
      resolveArticleState(new Response(null, { status: 400 }));
      await ctx.flushUi();

      // Engineering view must NOT contain the rolled-back global story and must retain focus
      expect(ctx.target.textContent).toContain('Engineering Scoped Story');
      expect(ctx.target.textContent).not.toContain('Global Policy Story');
      expect(ctx.target.ownerDocument.activeElement).toBe(engLink);
      expect(
        ctx.mod.getToasts().some((t) => t.message === 'Action failed'),
      ).toBe(true);

      await ctx.unmountPage();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('skips writing a scoped cache record on offline triage and undo inside a scoped offline fallback and keeps the banner visible across offline reloads', async () => {
    const engStory1: DigestArticle = {
      ...makeDigestArticle(
        'art-eng-1',
        'feed-eng-1',
        'Systems Journal',
        'Zero-copy SQLite WAL snapshots under load',
        94,
      ),
      feed_category: 'Engineering',
      read: 0,
    };
    const engStory2: DigestArticle = {
      ...makeDigestArticle(
        'art-eng-2',
        'feed-eng-2',
        'Compiler Weekly',
        'Incremental Cranelift codegen pass',
        88,
      ),
      feed_category: 'Engineering',
      read: 0,
    };
    const policyStory: DigestArticle = {
      ...makeDigestArticle(
        'art-policy-1',
        'feed-policy',
        'Grid Policy Dispatch',
        'Interconnection queue reform finalized',
        91,
      ),
      feed_category: 'Policy',
      read: 0,
    };

    const globalSevenDay = makeBriefingFixture({
      windowDays: 7,
      totalArticles: 3,
      totalFeeds: 3,
      unreadArticles: 3,
      savedArticles: 0,
      deduplicatedArticles: 3,
      activeFeeds: [
        { feedId: 'feed-eng-1', title: 'Systems Journal', count: 1 },
        { feedId: 'feed-eng-2', title: 'Compiler Weekly', count: 1 },
        { feedId: 'feed-policy', title: 'Grid Policy Dispatch', count: 1 },
      ],
      allArticles: [engStory1, engStory2, policyStory],
      themes: [
        {
          name: 'Engineering Systems',
          summary: 'Storage and compilers',
          articles: [engStory1, engStory2],
        },
        {
          name: 'Grid Policy',
          summary: 'Interconnection rules',
          articles: [policyStory],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: 'Global Weekly Briefing',
        summary: 'All feeds cached',
        topSignal: [
          {
            article: engStory1,
            reason: 'WAL snapshots',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-eng-1'],
          },
          {
            article: engStory2,
            reason: 'Cranelift pass',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-eng-2'],
          },
          {
            article: policyStory,
            reason: 'Grid reform',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-policy-1'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 3,
        eligibleArticles: 3,
        read: 0,
        unread: 3,
        visibleUnread: 3,
        saved: 0,
        deduplicatedArticles: 3,
      },
    });

    let isOffline = false;
    const ctx = await mountDigestPage(
      async () => {
        if (isOffline) {
          throw new TypeError('Failed to fetch');
        }
        return Response.json(globalSevenDay);
      },
      {
        pageData: {
          userId: 'reader',
          feedCategories: ['Engineering', 'Policy'],
          feeds: [
            {
              id: 'feed-eng-1',
              title: 'Systems Journal',
              category: 'Engineering',
            },
            {
              id: 'feed-eng-2',
              title: 'Compiler Weekly',
              category: 'Engineering',
            },
            {
              id: 'feed-policy',
              title: 'Grid Policy Dispatch',
              category: 'Policy',
            },
          ],
        },
      },
    );
    await ctx.flushUi();

    // Go offline and switch to uncached Category: Engineering -> Scoped offline cache fallback
    isOffline = true;
    vi.stubGlobal('navigator', { onLine: false });
    const scopeSelect = ctx.target.querySelector(
      '#briefing-scope',
    ) as HTMLSelectElement;
    scopeSelect.value = 'category:Engineering';
    scopeSelect.dispatchEvent(
      new ctx.target.ownerDocument.defaultView!.Event('change', {
        bubbles: true,
      }),
    );
    await ctx.flushUi();

    expect(
      ctx.target.querySelector('[data-offline-banner]')?.textContent,
    ).toContain('Scoped offline cache');
    expect(
      ctx.target
        .querySelector('[data-offline-banner] button')
        ?.textContent?.trim(),
    ).toBe('All feeds');

    // Mark engStory1 as read offline inside the scoped fallback
    const cardEng1 = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-eng-1"]',
    ) as HTMLElement;
    const readBtnEng1 = Array.from(
      cardEng1.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('read'),
    );
    expect(readBtnEng1).toBeDefined();
    ctx.activateButton(readBtnEng1!);
    await ctx.flushUi();

    // Hide engStory2 offline -> verify offline undo also skips writing a scoped cache record
    const cardEng2 = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-eng-2"]',
    ) as HTMLElement;
    const hideBtnEng2 = Array.from(
      cardEng2.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('hide'),
    );
    expect(hideBtnEng2).toBeDefined();
    ctx.activateButton(hideBtnEng2!);
    await ctx.flushUi();

    const offlineUndoToast = ctx.mod
      .getToasts()
      .find((t) => t.action?.label === 'Undo');
    if (offlineUndoToast?.action) {
      await offlineUndoToast.action.run();
      await ctx.flushUi();
    }

    // No synthetic scoped cache record should exist in IndexedDB
    const cachedDigests = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: {
        allArticles: Array<{ id: string; read?: number }>;
      };
    }>;
    expect(
      cachedDigests.find((d) => d.id === 'briefing-cat-Engineering-7'),
    ).toBeUndefined();

    // Global cached briefing must still be reconciled with engStory1's read state
    const cachedGlobal = cachedDigests.find(
      (d) => d.id === 'briefing-7',
    )?.payload;
    expect(
      cachedGlobal?.allArticles.find((a) => a.id === 'art-eng-1')?.read,
    ).toBe(1);

    // Banner and reset button remain visible
    expect(
      ctx.target.querySelector('[data-offline-banner]')?.textContent,
    ).toContain('Scoped offline cache');
    expect(
      ctx.target
        .querySelector('[data-offline-banner] button')
        ?.textContent?.trim(),
    ).toBe('All feeds');

    // Re-enter Category: Engineering while still offline (simulates offline reload)
    const bannerResetBtn = ctx.target.querySelector(
      '[data-offline-banner] button',
    ) as HTMLButtonElement;
    ctx.activateButton(bannerResetBtn);
    await ctx.flushUi();

    scopeSelect.value = 'category:Engineering';
    scopeSelect.dispatchEvent(
      new ctx.target.ownerDocument.defaultView!.Event('change', {
        bubbles: true,
      }),
    );
    await ctx.flushUi();

    // Still uses scoped offline fallback banner + reset button and reflects reconciled read state
    expect(
      ctx.target.querySelector('[data-offline-banner]')?.textContent,
    ).toContain('Scoped offline cache');
    expect(
      ctx.target
        .querySelector('[data-offline-banner] button')
        ?.textContent?.trim(),
    ).toBe('All feeds');
    const reloadedCardEng1 = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-eng-1"]',
    ) as HTMLElement;
    const reloadedReadBtn = Array.from(
      reloadedCardEng1.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('read'),
    );
    expect(reloadedReadBtn?.getAttribute('aria-pressed')).toBe('true');

    await ctx.unmountPage();
  });

  it('matches visible label prefixes on Sources panel buttons for singular, plural, and whitespace-padded titles and keeps names stable when toggled', async () => {
    const now = 1_700_000_000_000;
    const pluralA = makeDigestArticle(
      'src-plural-1',
      'feed-systems',
      'Systems Engineering Weekly',
      'Kernel Queue Tuning',
      0.95,
      now,
    );
    const pluralB = makeDigestArticle(
      'src-plural-2',
      'feed-systems',
      'Systems Engineering Weekly',
      'Storage Engine Compaction',
      0.91,
      now - 60_000,
    );
    const singular = makeDigestArticle(
      'src-singular-1',
      'feed-solo',
      'Solo Dispatch',
      'Single Story Briefing',
      0.88,
      now - 120_000,
    );
    const paddedA = makeDigestArticle(
      'src-padded-1',
      'feed-padded',
      '  Extra   Spaces Daily  ',
      'Padded Feed Story One',
      0.84,
      now - 180_000,
    );
    const paddedB = makeDigestArticle(
      'src-padded-2',
      'feed-padded',
      '  Extra   Spaces Daily  ',
      'Padded Feed Story Two',
      0.8,
      now - 240_000,
    );

    const fixture = makeBriefingFixture({
      generatedAt: now,
      totalArticles: 5,
      totalFeeds: 3,
      activeFeeds: [
        {
          feedId: 'feed-systems',
          title: 'Systems Engineering Weekly',
          count: 2,
        },
        {
          feedId: 'feed-padded',
          title: '  Extra   Spaces Daily  ',
          count: 2,
        },
        {
          feedId: 'feed-solo',
          title: 'Solo Dispatch',
          count: 1,
        },
      ],
      allArticles: [pluralA, pluralB, singular, paddedA, paddedB],
    });

    const ctx = await mountDigestPage(async (url) => {
      if (url.pathname === '/api/digest') return Response.json(fixture);
      return Response.json({ ok: true });
    });
    await ctx.flushUi();

    assertAllVisibleLabelsMatchAccessibleNames(ctx.target);

    const pluralBtn = ctx.findButtonByAriaLabel(
      'Systems Engineering Weekly 2 stories, filter included stories by source',
    );
    const singularBtn = ctx.findButtonByAriaLabel(
      'Solo Dispatch 1 story, filter included stories by source',
    );
    const paddedBtn = ctx.findButtonByAriaLabel(
      'Extra Spaces Daily 2 stories, filter included stories by source',
    );

    const expectedCases = [
      {
        button: pluralBtn,
        visibleText: 'Systems Engineering Weekly 2',
        ariaLabel:
          'Systems Engineering Weekly 2 stories, filter included stories by source',
      },
      {
        button: singularBtn,
        visibleText: 'Solo Dispatch 1',
        ariaLabel: 'Solo Dispatch 1 story, filter included stories by source',
      },
      {
        button: paddedBtn,
        visibleText: 'Extra Spaces Daily 2',
        ariaLabel:
          'Extra Spaces Daily 2 stories, filter included stories by source',
      },
    ];

    for (const { button, visibleText, ariaLabel } of expectedCases) {
      expect(button.textContent?.replace(/\s+/g, ' ').trim()).toBe(visibleText);
      expect(button.getAttribute('aria-label')).toBe(ariaLabel);
      expect(hasExactVisibleLabelPrefix(ariaLabel, visibleText)).toBe(true);
      expect(button.getAttribute('aria-pressed')).toBe('false');
    }

    // Toggling aria-pressed preserves accessible name and visible text
    ctx.activateButton(pluralBtn);
    await ctx.flushUi();
    expect(pluralBtn.getAttribute('aria-pressed')).toBe('true');
    expect(pluralBtn.getAttribute('aria-label')).toBe(
      'Systems Engineering Weekly 2 stories, filter included stories by source',
    );
    expect(pluralBtn.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Systems Engineering Weekly 2',
    );
    assertAllVisibleLabelsMatchAccessibleNames(ctx.target);

    // Toggling a singular source button also keeps its name stable
    ctx.activateButton(singularBtn);
    await ctx.flushUi();
    expect(pluralBtn.getAttribute('aria-pressed')).toBe('false');
    expect(singularBtn.getAttribute('aria-pressed')).toBe('true');
    expect(singularBtn.getAttribute('aria-label')).toBe(
      'Solo Dispatch 1 story, filter included stories by source',
    );
    expect(singularBtn.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Solo Dispatch 1',
    );
    assertAllVisibleLabelsMatchAccessibleNames(ctx.target);

    // Clearing filters resets aria-pressed without changing the label
    ctx.activateButton(
      ctx.target.querySelector('[data-clear-all-filters]') as HTMLButtonElement,
    );
    await ctx.flushUi();
    expect(singularBtn.getAttribute('aria-pressed')).toBe('false');
    expect(singularBtn.getAttribute('aria-label')).toBe(
      'Solo Dispatch 1 story, filter included stories by source',
    );
    assertAllVisibleLabelsMatchAccessibleNames(ctx.target);

    await ctx.unmountPage();
  });

  it('ignores in-memory undo and cacheDigest writes after switching windows while reconciling IndexedDB', async () => {
    const storyA = makeDigestArticle(
      'art-7d-a',
      'feed-beta',
      'Beta Policy',
      'Seven-Day Policy Brief',
      90,
    );
    const storyB = makeDigestArticle(
      'art-7d-b',
      'feed-alpha',
      'Alpha Systems',
      'Seven-Day Grid Update',
      85,
    );
    const story1d = makeDigestArticle(
      'art-1d-c',
      'feed-gamma',
      'Gamma Research',
      'One-Day Quantum Breakthrough',
      92,
    );

    const sevenDayFixture = makeBriefingFixture({
      windowDays: 7,
      totalArticles: 2,
      totalFeeds: 2,
      unreadArticles: 2,
      savedArticles: 0,
      deduplicatedArticles: 2,
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 },
        { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      ],
      allArticles: [storyA, storyB],
      themes: [
        {
          name: 'Policy Briefs',
          summary: 'Regulatory filings',
          articles: [storyA],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: 'Past 7 Days Briefing',
        summary: 'Weekly summary',
        topSignal: [
          {
            article: storyA,
            reason: 'Policy update',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-7d-a'],
          },
          {
            article: storyB,
            reason: 'Grid update',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-7d-b'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 2,
        eligibleArticles: 2,
        read: 0,
        unread: 2,
        visibleUnread: 2,
        saved: 0,
        deduplicatedArticles: 2,
      },
    });

    const oneDayFixture = makeBriefingFixture({
      windowDays: 1,
      totalArticles: 1,
      totalFeeds: 1,
      unreadArticles: 1,
      savedArticles: 0,
      deduplicatedArticles: 1,
      activeFeeds: [
        { feedId: 'feed-gamma', title: 'Gamma Research', count: 1 },
      ],
      allArticles: [story1d],
      themes: [
        {
          name: 'Quantum Research',
          summary: 'Lab milestones',
          articles: [story1d],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: 'Past 24 Hours Briefing',
        summary: 'Daily summary',
        topSignal: [
          {
            article: story1d,
            reason: 'Quantum milestone',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-1d-c'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 1,
        eligibleArticles: 1,
        read: 0,
        unread: 1,
        visibleUnread: 1,
        saved: 0,
        deduplicatedArticles: 1,
      },
    });

    const ctx = await mountDigestPage(async (url) => {
      if (url.pathname === '/api/digest') {
        const days = Number(url.searchParams.get('days') || '7');
        return Response.json(days === 1 ? oneDayFixture : sevenDayFixture);
      }
      if (url.pathname === '/api/article-state') {
        return Response.json({
          operationId: 'op-cross-window',
          changes: [{ changed: true }],
        });
      }
      if (url.pathname === '/api/article-state/undo') {
        return Response.json({ restoredArticleIds: ['art-7d-a'] });
      }
      return Response.json({ ok: true });
    });
    await ctx.flushUi();

    // Hide storyA on Past 7 days -> generates an Undo toast
    const cardA = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-7d-a"]',
    ) as HTMLElement;
    const hideBtnA = Array.from(
      cardA.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('hide'),
    );
    expect(hideBtnA).toBeDefined();
    ctx.activateButton(hideBtnA!);
    await ctx.flushUi();

    const undoToast = ctx.mod
      .getToasts()
      .find((t) => t.action?.label === 'Undo');
    expect(undoToast).toBeDefined();

    // Switch window to Past 24 hours before clicking Undo
    const windowSelect = ctx.target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    windowSelect.value = '1';
    windowSelect.dispatchEvent(
      new ctx.target.ownerDocument.defaultView!.Event('change', {
        bubbles: true,
      }),
    );
    await ctx.flushUi();

    expect(ctx.target.textContent).toContain('One-Day Quantum Breakthrough');
    expect(ctx.target.textContent).not.toContain('Seven-Day Policy Brief');

    // Trigger Undo from the earlier Past 7 days toast
    await undoToast!.action!.run();
    await ctx.flushUi();

    // Active Past 24 hours view must remain intact (no spliced 7d story or theme)
    expect(ctx.target.textContent).toContain('One-Day Quantum Breakthrough');
    expect(ctx.target.textContent).not.toContain('Seven-Day Policy Brief');
    expect(ctx.target.textContent).not.toContain('Policy Briefs');

    // IndexedDB cache for Past 24 hours must remain unpolluted
    const cachedDigests = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: {
        allArticles: Array<{ id: string }>;
        themes?: Array<{ name: string }>;
      };
    }>;
    const cached1d = cachedDigests.find((d) => d.id === 'briefing-1')?.payload;
    expect(cached1d?.allArticles.map((a) => a.id)).toEqual(['art-1d-c']);
    expect(cached1d?.themes?.map((t) => t.name)).toEqual(['Quantum Research']);

    // Reverted article snapshot must still be written to IndexedDB articles store
    const cachedArticles = await getCachedArticles('reader');
    const revertedArt = cachedArticles.find((a) => a.id === 'art-7d-a');
    expect(revertedArt).toBeDefined();
    expect(revertedArt?.hidden).toBe(false);

    await ctx.unmountPage();
  });

  it('skips failure rollback and focus restoration when an in-flight triage request fails after switching scopes', async () => {
    const storyGlobal: DigestArticle = {
      ...makeDigestArticle(
        'art-global-1',
        'feed-policy',
        'Grid Policy Dispatch',
        'Global Policy Story',
        90,
      ),
      feed_category: 'Policy',
    };
    const storyGlobal2: DigestArticle = {
      ...makeDigestArticle(
        'art-global-2',
        'feed-policy',
        'Grid Policy Dispatch',
        'Second Policy Story',
        85,
      ),
      feed_category: 'Policy',
    };
    const storyEng: DigestArticle = {
      ...makeDigestArticle(
        'art-eng-1',
        'feed-eng-1',
        'Systems Journal',
        'Engineering Scoped Story',
        93,
      ),
      feed_category: 'Engineering',
    };

    const globalFixture = makeBriefingFixture({
      windowDays: 7,
      totalArticles: 2,
      totalFeeds: 1,
      unreadArticles: 2,
      savedArticles: 0,
      deduplicatedArticles: 2,
      activeFeeds: [
        { feedId: 'feed-policy', title: 'Grid Policy Dispatch', count: 2 },
      ],
      allArticles: [storyGlobal, storyGlobal2],
      themes: [
        {
          name: 'Policy Theme',
          summary: 'Policy updates',
          articles: [storyGlobal, storyGlobal2],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: 'Global Briefing',
        summary: 'All feeds',
        topSignal: [
          {
            article: storyGlobal,
            reason: 'Policy lead',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-global-1'],
          },
          {
            article: storyGlobal2,
            reason: 'Policy follow-up',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-global-2'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 2,
        eligibleArticles: 2,
        read: 0,
        unread: 2,
        visibleUnread: 2,
        saved: 0,
        deduplicatedArticles: 2,
      },
    });

    const engFixture = makeBriefingFixture({
      windowDays: 7,
      category: 'Engineering',
      totalArticles: 1,
      totalFeeds: 1,
      unreadArticles: 1,
      savedArticles: 0,
      deduplicatedArticles: 1,
      activeFeeds: [
        { feedId: 'feed-eng-1', title: 'Systems Journal', count: 1 },
      ],
      allArticles: [storyEng],
      themes: [
        {
          name: 'Engineering Theme',
          summary: 'Systems notes',
          articles: [storyEng],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: 'Engineering Briefing',
        summary: 'Engineering scope',
        topSignal: [
          {
            article: storyEng,
            reason: 'Systems lead',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-eng-1'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 1,
        eligibleArticles: 1,
        read: 0,
        unread: 1,
        visibleUnread: 1,
        saved: 0,
        deduplicatedArticles: 1,
      },
    });

    let resolveArticleState!: (res: Response) => void;
    const pendingArticleState = new Promise<Response>((resolve) => {
      resolveArticleState = resolve;
    });

    const ctx = await mountDigestPage(
      async (url) => {
        if (url.pathname === '/api/digest') {
          return Response.json(
            url.searchParams.get('category') === 'Engineering'
              ? engFixture
              : globalFixture,
          );
        }
        if (url.pathname === '/api/article-state') {
          return pendingArticleState;
        }
        return Response.json({ ok: true });
      },
      {
        pageData: {
          userId: 'reader',
          feedCategories: ['Engineering', 'Policy'],
          feeds: [
            {
              id: 'feed-eng-1',
              title: 'Systems Journal',
              category: 'Engineering',
            },
            {
              id: 'feed-policy',
              title: 'Grid Policy Dispatch',
              category: 'Policy',
            },
          ],
        },
      },
    );
    await ctx.flushUi();

    // Focus storyGlobal's card and start hiding it (request remains in-flight)
    const cardGlobal = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-global-1"]',
    ) as HTMLElement;
    const primaryGlobalLink = cardGlobal.querySelector(
      '[data-digest-primary-link]',
    ) as HTMLElement;
    primaryGlobalLink.focus();

    const hideBtnGlobal = Array.from(
      cardGlobal.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('hide'),
    );
    expect(hideBtnGlobal).toBeDefined();
    ctx.activateButton(hideBtnGlobal!);
    await ctx.flushUi();

    // Switch scope to Category: Engineering while the hide request is still in-flight
    const scopeSelect = ctx.target.querySelector(
      '#briefing-scope',
    ) as HTMLSelectElement;
    scopeSelect.value = 'category:Engineering';
    scopeSelect.dispatchEvent(
      new ctx.target.ownerDocument.defaultView!.Event('change', {
        bubbles: true,
      }),
    );
    await ctx.flushUi();

    const engLink = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-eng-1"] [data-digest-primary-link]',
    ) as HTMLElement;
    expect(engLink).not.toBeNull();
    engLink.focus();
    expect(ctx.target.ownerDocument.activeElement).toBe(engLink);

    // Fail the in-flight triage request from the previous view with a non-transient error
    resolveArticleState(new Response(null, { status: 400 }));
    await ctx.flushUi();

    // Engineering view must NOT contain the rolled-back global story and must retain focus
    expect(ctx.target.textContent).toContain('Engineering Scoped Story');
    expect(ctx.target.textContent).not.toContain('Global Policy Story');
    expect(ctx.target.ownerDocument.activeElement).toBe(engLink);
    expect(ctx.mod.getToasts().some((t) => t.message === 'Action failed')).toBe(
      true,
    );

    await ctx.unmountPage();
  });

  it('skips writing a scoped cache record on offline triage and undo inside a scoped offline fallback and keeps the banner visible across offline reloads', async () => {
    const engStory1: DigestArticle = {
      ...makeDigestArticle(
        'art-eng-1',
        'feed-eng-1',
        'Systems Journal',
        'Zero-copy SQLite WAL snapshots under load',
        94,
      ),
      feed_category: 'Engineering',
      read: 0,
    };
    const engStory2: DigestArticle = {
      ...makeDigestArticle(
        'art-eng-2',
        'feed-eng-2',
        'Compiler Weekly',
        'Incremental Cranelift codegen pass',
        88,
      ),
      feed_category: 'Engineering',
      read: 0,
    };
    const policyStory: DigestArticle = {
      ...makeDigestArticle(
        'art-policy-1',
        'feed-policy',
        'Grid Policy Dispatch',
        'Interconnection queue reform finalized',
        91,
      ),
      feed_category: 'Policy',
      read: 0,
    };

    const globalSevenDay = makeBriefingFixture({
      windowDays: 7,
      totalArticles: 3,
      totalFeeds: 3,
      unreadArticles: 3,
      savedArticles: 0,
      deduplicatedArticles: 3,
      activeFeeds: [
        { feedId: 'feed-eng-1', title: 'Systems Journal', count: 1 },
        { feedId: 'feed-eng-2', title: 'Compiler Weekly', count: 1 },
        { feedId: 'feed-policy', title: 'Grid Policy Dispatch', count: 1 },
      ],
      allArticles: [engStory1, engStory2, policyStory],
      themes: [
        {
          name: 'Engineering Systems',
          summary: 'Storage and compilers',
          articles: [engStory1, engStory2],
        },
        {
          name: 'Grid Policy',
          summary: 'Interconnection rules',
          articles: [policyStory],
        },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: 'Global Weekly Briefing',
        summary: 'All feeds cached',
        topSignal: [
          {
            article: engStory1,
            reason: 'WAL snapshots',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-eng-1'],
          },
          {
            article: engStory2,
            reason: 'Cranelift pass',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-eng-2'],
          },
          {
            article: policyStory,
            reason: 'Grid reform',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-policy-1'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 3,
        eligibleArticles: 3,
        read: 0,
        unread: 3,
        visibleUnread: 3,
        saved: 0,
        deduplicatedArticles: 3,
      },
    });

    let isOffline = false;
    const ctx = await mountDigestPage(
      async () => {
        if (isOffline) {
          throw new TypeError('Failed to fetch');
        }
        return Response.json(globalSevenDay);
      },
      {
        pageData: {
          userId: 'reader',
          feedCategories: ['Engineering', 'Policy'],
          feeds: [
            {
              id: 'feed-eng-1',
              title: 'Systems Journal',
              category: 'Engineering',
            },
            {
              id: 'feed-eng-2',
              title: 'Compiler Weekly',
              category: 'Engineering',
            },
            {
              id: 'feed-policy',
              title: 'Grid Policy Dispatch',
              category: 'Policy',
            },
          ],
        },
      },
    );
    await ctx.flushUi();

    // Go offline and switch to uncached Category: Engineering -> Scoped offline cache fallback
    isOffline = true;
    vi.stubGlobal('navigator', { onLine: false });
    const scopeSelect = ctx.target.querySelector(
      '#briefing-scope',
    ) as HTMLSelectElement;
    scopeSelect.value = 'category:Engineering';
    scopeSelect.dispatchEvent(
      new ctx.target.ownerDocument.defaultView!.Event('change', {
        bubbles: true,
      }),
    );
    await ctx.flushUi();

    expect(
      ctx.target.querySelector('[data-offline-banner]')?.textContent,
    ).toContain('Scoped offline cache');
    expect(
      ctx.target
        .querySelector('[data-offline-banner] button')
        ?.textContent?.trim(),
    ).toBe('All feeds');

    // Mark engStory1 as read offline inside the scoped fallback
    const cardEng1 = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-eng-1"]',
    ) as HTMLElement;
    const readBtnEng1 = Array.from(
      cardEng1.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('read'),
    );
    expect(readBtnEng1).toBeDefined();
    ctx.activateButton(readBtnEng1!);
    await ctx.flushUi();

    // Hide engStory2 offline -> verify offline undo also skips writing a scoped cache record
    const cardEng2 = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-eng-2"]',
    ) as HTMLElement;
    const hideBtnEng2 = Array.from(
      cardEng2.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('hide'),
    );
    expect(hideBtnEng2).toBeDefined();
    ctx.activateButton(hideBtnEng2!);
    await ctx.flushUi();

    const offlineUndoToast = ctx.mod
      .getToasts()
      .find((t) => t.action?.label === 'Undo');
    if (offlineUndoToast?.action) {
      await offlineUndoToast.action.run();
      await ctx.flushUi();
    }

    // No synthetic scoped cache record should exist in IndexedDB
    const cachedDigests = (await ctx.mod.getCachedDigests('reader')) as Array<{
      id: string;
      payload: {
        allArticles: Array<{ id: string; read?: number }>;
      };
    }>;
    expect(
      cachedDigests.find((d) => d.id === 'briefing-cat-Engineering-7'),
    ).toBeUndefined();

    // Global cached briefing must still be reconciled with engStory1's read state
    const cachedGlobal = cachedDigests.find(
      (d) => d.id === 'briefing-7',
    )?.payload;
    expect(
      cachedGlobal?.allArticles.find((a) => a.id === 'art-eng-1')?.read,
    ).toBe(1);

    // Banner and reset button remain visible
    expect(
      ctx.target.querySelector('[data-offline-banner]')?.textContent,
    ).toContain('Scoped offline cache');
    expect(
      ctx.target
        .querySelector('[data-offline-banner] button')
        ?.textContent?.trim(),
    ).toBe('All feeds');

    // Re-enter Category: Engineering while still offline (simulates offline reload)
    const bannerResetBtn = ctx.target.querySelector(
      '[data-offline-banner] button',
    ) as HTMLButtonElement;
    ctx.activateButton(bannerResetBtn);
    await ctx.flushUi();

    scopeSelect.value = 'category:Engineering';
    scopeSelect.dispatchEvent(
      new ctx.target.ownerDocument.defaultView!.Event('change', {
        bubbles: true,
      }),
    );
    await ctx.flushUi();

    // Still uses scoped offline fallback banner + reset button and reflects reconciled read state
    expect(
      ctx.target.querySelector('[data-offline-banner]')?.textContent,
    ).toContain('Scoped offline cache');
    expect(
      ctx.target
        .querySelector('[data-offline-banner] button')
        ?.textContent?.trim(),
    ).toBe('All feeds');
    const reloadedCardEng1 = ctx.target.querySelector(
      'section[aria-labelledby="start-here"] article[data-article-id="art-eng-1"]',
    ) as HTMLElement;
    const reloadedReadBtn = Array.from(
      reloadedCardEng1.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || btn.textContent || '')
        .toLowerCase()
        .includes('read'),
    );
    expect(reloadedReadBtn?.getAttribute('aria-pressed')).toBe('true');

    await ctx.unmountPage();
  });

  it('rolls back optimistic external open state and shows OFFLINE_STORAGE_FULL_TOAST_MESSAGE when outbox persistence hits QuotaExceededError', async () => {
    const now = 1_700_000_000_000;
    const targetStory = {
      ...makeDigestArticle(
        'art-quota-open',
        'feed-alpha',
        'Alpha Systems',
        'Quota Open Briefing Story',
        95,
        now,
      ),
      feed_open_mode: 'tab' as const,
      external_url: 'https://publisher.example/quota-open',
    };
    const otherStory = {
      ...makeDigestArticle(
        'art-quota-other',
        'feed-beta',
        'Beta Policy',
        'Other Briefing Story',
        88,
        now - 1_000,
      ),
      feed_open_mode: 'tab' as const,
      external_url: 'https://publisher.example/quota-other',
    };

    const briefing = makeBriefingFixture({
      generatedAt: now,
      windowDays: 7,
      headline: 'Quota Open Rollback Briefing',
      allArticles: [targetStory, otherStory],
      themes: [
        {
          name: 'Systems',
          summary: 'Systems summary.',
          articles: [targetStory, otherStory],
        },
      ],
      missedStories: [],
      topStories: [],
      briefing: {
        headline: 'Quota Open Rollback Briefing',
        summary: 'Quota open rollback test.',
        topSignal: [
          {
            article: targetStory,
            reason: 'Lead story.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-quota-open'],
          },
          {
            article: otherStory,
            reason: 'Second story.',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-quota-other'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
        windowArticles: 2,
        eligibleArticles: 2,
        read: 0,
        unread: 2,
        visibleUnread: 2,
        saved: 0,
        deduplicatedArticles: 2,
      },
    });

    const fetchMock = vi.fn(async (url: URL, init?: RequestInit) => {
      if (url.pathname === '/api/digest') {
        return Response.json(briefing);
      }
      if (url.pathname === '/api/interactions' && init?.method === 'POST') {
        throw new TypeError('Failed to fetch');
      }
      return Response.json({ ok: true });
    });

    const ctx = await mountDigestPage(fetchMock, {
      pageData: {
        globalSettings: {
          articleOpenMode: 'tab',
          hideOnOpen: true,
        },
      },
    });
    await ctx.flushUi();

    try {
      const targetCard = ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-quota-open"]',
      ) as HTMLElement;
      expect(targetCard).not.toBeNull();
      const findReadToggle = (card: HTMLElement) =>
        Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(
          (btn) =>
            (btn.getAttribute('aria-label') || btn.textContent || '')
              .toLowerCase()
              .includes('read'),
        ) ?? null;

      const readToggleBefore = findReadToggle(targetCard);
      expect(readToggleBefore).not.toBeNull();
      expect(readToggleBefore?.getAttribute('aria-pressed')).toBe('false');
      expect(ctx.target.textContent).toContain('Read 0');
      expect(ctx.target.textContent).toContain('Unread 2');
      expect(ctx.target.textContent).toContain('0 hidden read included');

      memoryOfflineDb.outboxWriteError = new DOMException(
        'Quota exceeded',
        'QuotaExceededError',
      );

      const primaryLink = targetCard.querySelector(
        '[data-digest-primary-link]',
      ) as HTMLAnchorElement;
      expect(primaryLink).not.toBeNull();
      primaryLink.focus();
      ctx.pressShortcut('v');

      await vi.waitFor(() => {
        expect(
          ctx.mod
            .getToasts()
            .some(
              (t) =>
                t.type === 'error' &&
                t.message === OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
            ),
        ).toBe(true);
      });
      await ctx.flushUi();

      // Optimistic read, hiddenRead, and unread count were rolled back
      const targetCardAfter = ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-quota-open"]',
      ) as HTMLElement;
      const readToggleAfter = findReadToggle(targetCardAfter);
      expect(readToggleAfter).not.toBeNull();
      expect(readToggleAfter?.getAttribute('aria-pressed')).toBe('false');
      expect(ctx.target.textContent).toContain('Read 0');
      expect(ctx.target.textContent).toContain('Unread 2');
      expect(ctx.target.textContent).toContain('0 hidden read included');
    } finally {
      await ctx.unmountPage();
    }
  });

  it('recovers live briefing on window online from cross-window cached fallback without refresh=1, enables scroll snapshot persistence, and routes article click and Enter to /articles/[id]', async () => {
    const now = 1_765_000_000_000;
    const cachedSevenDay = makeBriefingFixture({
      windowDays: 7,
      generatedAt: now - 3_600_000,
      headline: 'Cached 7d Fallback Briefing',
    });
    const liveFourteenDay = makeBriefingFixture({
      windowDays: 14,
      generatedAt: now,
      headline: 'Recovered Live 14d Briefing',
    });

    await mod.cacheDigest('reader', {
      id: 'briefing-7',
      generatedAt: cachedSevenDay.generatedAt,
      payload: cachedSevenDay,
    });

    let serverReachable = false;
    const digestRequests: URL[] = [];
    const openCachedArticle = vi.fn().mockResolvedValue(undefined);

    const ctx = await mountDigestPage(
      async (url) => {
        if (url.pathname === '/api/digest') {
          digestRequests.push(new URL(url.href));
          if (!serverReachable) {
            throw new TypeError('Failed to fetch');
          }
          return Response.json(liveFourteenDay);
        }
        return Response.json({ ok: true });
      },
      {
        initialUrl: 'http://localhost/digest?days=14',
        buildContext: () => new Map([['openCachedArticle', openCachedArticle]]),
      },
    );
    vi.stubGlobal('navigator', { onLine: false });
    ctx.window.dispatchEvent(new ctx.Event('offline'));
    await ctx.flushUi();

    try {
      const offlineBanner = ctx.target.querySelector(
        '[data-offline-banner]',
      ) as HTMLElement;
      expect(offlineBanner).not.toBeNull();
      expect(offlineBanner.textContent).toContain('Cross-window fallback');
      expect(offlineBanner.textContent).toContain('Past 14 days');
      expect(offlineBanner.textContent).toContain('Past 7 days');
      expect(offlineBanner.textContent).not.toContain(
        'Refresh to load the live briefing.',
      );
      expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
        'Cached 7d Fallback Briefing',
      );

      // While in cached fallback, clicking an article uses the offline modal
      const offlineLink = ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-1"] [data-digest-primary-link]',
      ) as HTMLAnchorElement;
      expect(offlineLink).not.toBeNull();
      offlineLink.dispatchEvent(
        new ctx.window.MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await ctx.flushUi();
      expect(openCachedArticle).toHaveBeenCalledTimes(1);
      expect(
        ctx.bridge.gotoCalls.some((href) => href.startsWith('/articles/')),
      ).toBe(false);

      // Reconnect: browser comes online and dispatches window online event
      serverReachable = true;
      vi.stubGlobal('navigator', { onLine: true });
      ctx.window.dispatchEvent(new ctx.Event('online'));
      await ctx.flushUi();

      expect(digestRequests).toHaveLength(2);
      expect(digestRequests[1].searchParams.get('days')).toBe('14');
      expect(digestRequests[1].searchParams.get('refresh')).toBeNull();
      expect(ctx.target.querySelector('[data-offline-banner]')).toBeNull();
      expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
        'Recovered Live 14d Briefing',
      );

      // Scroll snapshot persistence is re-enabled after live recovery
      const mainEl = ctx.document.querySelector('#main-content') as HTMLElement;
      mainEl.scrollTop = 240;
      mainEl.dispatchEvent(new ctx.Event('scroll'));
      ctx.window.dispatchEvent(new ctx.Event('pagehide'));
      await ctx.flushUi();
      const rawSnapshot = ctx.sessionStorage.getItem(
        'feed-me-maybe:digest-snapshot:14|||',
      );
      expect(rawSnapshot).not.toBeNull();
      expect(JSON.parse(rawSnapshot!).scrollTop).toBe(240);

      // After live recovery, clicking an article navigates to /articles/[id]
      const mutationsBefore = await ctx.mod.getOfflineMutations('reader');
      const liveLink = ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-1"] [data-digest-primary-link]',
      ) as HTMLAnchorElement;
      expect(liveLink).not.toBeNull();
      liveLink.dispatchEvent(
        new ctx.window.MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await ctx.flushUi();
      expect(openCachedArticle).toHaveBeenCalledTimes(1);
      expect(
        ctx.bridge.gotoCalls.some((href) => href.startsWith('/articles/art-1')),
      ).toBe(true);

      // Keyboard open ('o') on a focused card also navigates to /articles/[id]
      const gotoCountBeforeKeyboard = ctx.bridge.gotoCalls.length;
      const liveCard = ctx.target.querySelector(
        'section[aria-labelledby="start-here"] article[data-article-id="art-1"]',
      ) as HTMLElement;
      liveCard.focus();
      liveCard.dispatchEvent(new ctx.Event('focusin', { bubbles: true }));
      await ctx.flushUi();
      expect(ctx.triggerShortcut('o')).toBe(true);
      await ctx.flushUi();
      expect(openCachedArticle).toHaveBeenCalledTimes(1);
      expect(ctx.bridge.gotoCalls.length).toBeGreaterThan(
        gotoCountBeforeKeyboard,
      );
      expect(
        ctx.bridge.gotoCalls[ctx.bridge.gotoCalls.length - 1]?.startsWith(
          '/articles/art-1',
        ),
      ).toBe(true);
      const mutationsAfter = await ctx.mod.getOfflineMutations('reader');
      expect(mutationsAfter.filter((m) => m.type === 'open').length).toBe(
        mutationsBefore.filter((m) => m.type === 'open').length,
      );
    } finally {
      await ctx.unmountPage();
    }
  });

  it('reconciles live briefing on matching OFFLINE_SYNC_RECONCILED_EVENT, ignores mismatched scope, coalesces duplicate silent reconnect refreshes, and cleans up listeners on unmount', async () => {
    const now = 1_765_100_000_000;
    const cachedSevenDay = makeBriefingFixture({
      windowDays: 7,
      generatedAt: now - 3_600_000,
      headline: 'Cached Briefing Before Sync',
    });
    const liveSevenDay = makeBriefingFixture({
      windowDays: 7,
      generatedAt: now,
      headline: 'Live Briefing After Sync',
    });

    await mod.cacheDigest('reader', {
      id: 'briefing-7',
      generatedAt: cachedSevenDay.generatedAt,
      payload: cachedSevenDay,
    });

    let mode: 'fail' | 'deferred' | 'live' = 'fail';
    const deferred: { resolve: ((res: Response) => void) | null } = {
      resolve: null,
    };
    const digestRequests: URL[] = [];

    const ctx = await mountDigestPage(async (url) => {
      if (url.pathname === '/api/digest') {
        digestRequests.push(new URL(url.href));
        if (mode === 'fail') {
          return new Response('Service Unavailable', { status: 503 });
        }
        if (mode === 'deferred') {
          return await new Promise<Response>((resolve) => {
            deferred.resolve = resolve;
          });
        }
        return Response.json(liveSevenDay);
      }
      return Response.json({ ok: true });
    });
    await ctx.flushUi();

    try {
      expect(digestRequests).toHaveLength(1);
      expect(ctx.target.querySelector('[data-offline-banner]')).not.toBeNull();

      // Mismatched scope is ignored
      ctx.window.dispatchEvent(
        new ctx.window.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
          detail: { scope: 'other-user' },
        }),
      );
      await ctx.flushUi();
      expect(digestRequests).toHaveLength(1);

      // Duplicate silent reconnect events (online + matching OFFLINE_SYNC_RECONCILED_EVENT) coalesce
      mode = 'deferred';
      ctx.window.dispatchEvent(new ctx.Event('online'));
      ctx.window.dispatchEvent(
        new ctx.window.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
          detail: { scope: 'reader' },
        }),
      );
      await ctx.flushUi();
      expect(digestRequests).toHaveLength(2);
      expect(digestRequests[1].searchParams.get('refresh')).toBeNull();

      // Resolve in-flight refresh -> clears banner and renders live briefing
      deferred.resolve?.(Response.json(liveSevenDay));
      await ctx.flushUi();
      expect(ctx.target.querySelector('[data-offline-banner]')).toBeNull();
      expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
        'Live Briefing After Sync',
      );

      // Unmount cleans up both online and OFFLINE_SYNC_RECONCILED_EVENT listeners
      await ctx.unmountPage();
      mode = 'live';
      ctx.window.dispatchEvent(new ctx.Event('online'));
      ctx.window.dispatchEvent(
        new ctx.window.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
          detail: { scope: 'reader' },
        }),
      );
      await ctx.flushUi();
      expect(digestRequests).toHaveLength(2);
    } finally {
      await ctx.unmountPage();
    }
  });

  it('recovers automatically from an offline error card on online/reconciled events and skips background reloads when session is expired', async () => {
    const liveBriefing = makeBriefingFixture({
      windowDays: 7,
      headline: 'Recovered From Error Card',
    });

    let mode: 'offline-error' | 'live' | 'unauthorized' = 'offline-error';
    const digestRequests: URL[] = [];

    const ctx = await mountDigestPage(async (url) => {
      if (url.pathname === '/api/digest') {
        digestRequests.push(new URL(url.href));
        if (mode === 'offline-error') {
          throw new TypeError('Failed to fetch');
        }
        if (mode === 'unauthorized') {
          return Response.json({ error: 'Unauthorized' }, { status: 401 });
        }
        return Response.json(liveBriefing);
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('navigator', { onLine: false });
    ctx.window.dispatchEvent(new ctx.Event('offline'));
    await ctx.flushUi();

    try {
      expect(digestRequests).toHaveLength(1);
      expect(ctx.target.textContent).toContain('Briefing unavailable');

      // When global session is expired, online and OFFLINE_SYNC_RECONCILED_EVENT do not fetch
      markSessionExpired();
      vi.stubGlobal('navigator', { onLine: true });
      mode = 'live';
      ctx.window.dispatchEvent(new ctx.Event('online'));
      ctx.window.dispatchEvent(
        new ctx.window.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
          detail: { scope: 'reader' },
        }),
      );
      await ctx.flushUi();
      expect(digestRequests).toHaveLength(1);

      // Clear session expiration -> online recovers from error card without refresh=1
      clearSessionExpired();
      ctx.window.dispatchEvent(new ctx.Event('online'));
      await ctx.flushUi();
      expect(digestRequests).toHaveLength(2);
      expect(digestRequests[1].searchParams.get('refresh')).toBeNull();
      expect(ctx.target.textContent).not.toContain('Briefing unavailable');
      expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
        'Recovered From Error Card',
      );

      // Trigger 401 -> local sessionExpired state blocks background online reload
      mode = 'unauthorized';
      const headerRefreshBtn = ctx.findButtonByAriaLabel('Refresh briefing');
      ctx.activateButton(headerRefreshBtn);
      await ctx.flushUi();
      expect(digestRequests).toHaveLength(3);
      expect(ctx.target.textContent).toContain('Session expired');

      mode = 'live';
      ctx.window.dispatchEvent(new ctx.Event('online'));
      ctx.window.dispatchEvent(
        new ctx.window.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
          detail: { scope: 'reader' },
        }),
      );
      await ctx.flushUi();
      expect(digestRequests).toHaveLength(3);
    } finally {
      clearSessionExpired();
      await ctx.unmountPage();
    }
  });

  it('provides manual non-forced reload in [data-offline-banner] alongside All feeds with online banner text and safe focus restoration', async () => {
    const now = 1_765_200_000_000;
    const engStory = makeDigestArticle(
      'art-work-1',
      'feed-alpha',
      'Alpha Systems',
      'Distributed consensus benchmark results',
      95,
      now,
    );
    const newsStory = makeDigestArticle(
      'art-news-1',
      'feed-beta',
      'Beta Policy',
      'Grid interconnection tariff update',
      85,
      now,
    );
    const globalBriefing = makeBriefingFixture({
      windowDays: 7,
      generatedAt: now - 3_600_000,
      headline: 'Cached Global Briefing',
      allArticles: [engStory, newsStory],
      briefing: {
        headline: 'Cached Global Briefing',
        summary: 'Cached summary.',
        topSignal: [
          {
            article: engStory,
            reason: 'Work lead.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-work-1'],
          },
          {
            article: newsStory,
            reason: 'News lead.',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-news-1'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });
    const liveWorkBriefing = makeBriefingFixture({
      windowDays: 7,
      generatedAt: now,
      category: 'Work',
      headline: 'Live Work Briefing',
      allArticles: [engStory],
      briefing: {
        headline: 'Live Work Briefing',
        summary: 'Fresh scoped briefing.',
        topSignal: [
          {
            article: engStory,
            reason: 'Work lead.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-work-1'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

    await mod.cacheDigest('reader', {
      id: 'briefing-7',
      generatedAt: globalBriefing.generatedAt,
      payload: globalBriefing,
    });

    let serverFails = true;
    const digestRequests: URL[] = [];

    const ctx = await mountDigestPage(
      async (url) => {
        if (url.pathname === '/api/digest') {
          digestRequests.push(new URL(url.href));
          if (serverFails) {
            return new Response('Service Unavailable', { status: 503 });
          }
          return Response.json(liveWorkBriefing);
        }
        return Response.json({ ok: true });
      },
      {
        initialUrl: 'http://localhost/digest?category=Work',
      },
    );
    await ctx.flushUi();

    try {
      const banner = ctx.target.querySelector(
        '[data-offline-banner]',
      ) as HTMLElement;
      expect(banner).not.toBeNull();
      expect(banner.textContent).toContain('Scoped offline cache');
      expect(banner.textContent).toContain(
        'Refresh to load the live briefing.',
      );

      // Preserves All feeds button and adds #digest-offline-refresh-button
      const bannerButtons = Array.from(
        banner.querySelectorAll<HTMLButtonElement>('button'),
      );
      expect(bannerButtons[0]?.textContent?.trim()).toBe('All feeds');
      const offlineRefreshBtn = banner.querySelector(
        '#digest-offline-refresh-button[data-offline-refresh]',
      ) as HTMLButtonElement;
      expect(offlineRefreshBtn).not.toBeNull();
      expect(offlineRefreshBtn.textContent?.trim()).toBe(
        'Refresh live briefing',
      );
      assertAllVisibleLabelsMatchAccessibleNames(ctx.target);

      // Click manual reload while server still fails -> no refresh=1, focus stays on #digest-offline-refresh-button
      ctx.activateButton(offlineRefreshBtn);
      await ctx.flushUi();
      expect(digestRequests).toHaveLength(2);
      expect(digestRequests[1].searchParams.get('category')).toBe('Work');
      expect(digestRequests[1].searchParams.get('refresh')).toBeNull();
      expect(ctx.target.querySelector('[data-offline-banner]')).not.toBeNull();
      expect(ctx.document.activeElement).toBe(
        ctx.target.querySelector('#digest-offline-refresh-button'),
      );

      // Now server recovers -> click manual reload -> banner unmounts and focus moves to header Refresh button
      serverFails = false;
      const offlineRefreshBtnAfter = ctx.target.querySelector(
        '#digest-offline-refresh-button',
      ) as HTMLButtonElement;
      ctx.activateButton(offlineRefreshBtnAfter);
      await ctx.flushUi();
      expect(digestRequests).toHaveLength(3);
      expect(digestRequests[2].searchParams.get('category')).toBe('Work');
      expect(digestRequests[2].searchParams.get('refresh')).toBeNull();
      expect(ctx.target.querySelector('[data-offline-banner]')).toBeNull();
      expect(ctx.target.querySelector('h1')?.textContent?.trim()).toBe(
        'Live Work Briefing',
      );
      expect(ctx.document.activeElement).toBe(
        ctx.findButtonByAriaLabel('Refresh briefing'),
      );
    } finally {
      await ctx.unmountPage();
    }
  });
});
