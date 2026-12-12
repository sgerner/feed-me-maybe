import fs from 'node:fs';
import path from 'node:path';
import * as devalue from 'devalue';
import { parseHTML } from 'linkedom';
import { flushSync, mount, tick, unmount } from 'svelte';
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
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import HomeHostComponent from '../../routes/+page.svelte';
import InboxHostComponent from '../../routes/inbox/+page.svelte';
import SavedHostComponent from '../../routes/saved/+page.svelte';

const harness = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>();
  const meta = new Map<string, string | number>();
  const routes: Array<{
    match: (ctx: { request: Request; url: URL }) => boolean;
    handler: unknown;
    method?: string;
  }> = [];
  const swListeners = new Map<string, Array<(event: unknown) => void>>();
  let failOutboxReads = false;
  let failClearStores = false;
  let delayGetAllArticles: (() => Promise<void>) | null = null;

  for (const name of ['articles', 'digests', 'outbox']) {
    stores.set(name, new Map());
  }

  const keyFor = (_store: string, record: unknown) => {
    const value = record as { key?: string; id?: string };
    return value.key ?? value.id ?? '';
  };

  const navMocks = {
    goto: vi.fn(async () => undefined),
    invalidate: vi.fn(async () => undefined),
    refreshAll: vi.fn(async () => undefined),
  };

  const toastMocks = {
    toasts: [] as Array<{ id: string; message: string; type: string }>,
    addToast: vi.fn((message: string, type = 'info') => {
      const id = `toast-${toastMocks.toasts.length + 1}`;
      toastMocks.toasts.push({ id, message, type });
      return id;
    }),
    getToasts: vi.fn(() => toastMocks.toasts),
    removeToast: vi.fn((id: string) => {
      toastMocks.toasts = toastMocks.toasts.filter((item) => item.id !== id);
    }),
    pauseToast: vi.fn(),
    resumeToast: vi.fn(),
  };

  const selfGlobal = Object.assign(globalThis, {
    __WB_MANIFEST: [],
    location: new URL('https://reader.example.com/saved'),
    clients: {
      matchAll: vi.fn(async () => []),
    },
    addEventListener: vi.fn(
      (type: string, listener: (event: unknown) => void) => {
        const group = swListeners.get(type) ?? [];
        group.push(listener);
        swListeners.set(type, group);
      },
    ),
  });
  Object.defineProperty(globalThis, 'self', {
    value: selfGlobal,
    configurable: true,
    writable: true,
  });

  return {
    stores,
    meta,
    routes,
    swListeners,
    navMocks,
    toastMocks,
    setFailOutboxReads(value: boolean) {
      failOutboxReads = value;
    },
    setFailClearStores(value: boolean) {
      failClearStores = value;
    },
    setDelayGetAllArticles(fn: (() => Promise<void>) | null) {
      delayGetAllArticles = fn;
    },
    reset() {
      for (const records of stores.values()) records.clear();
      meta.clear();
      failOutboxReads = false;
      failClearStores = false;
      delayGetAllArticles = null;
      navMocks.goto.mockClear();
      navMocks.invalidate.mockClear();
      navMocks.refreshAll.mockClear();
      toastMocks.toasts = [];
      toastMocks.addToast.mockClear();
      toastMocks.getToasts.mockClear();
      toastMocks.removeToast.mockClear();
    },
    dbMock: {
      normalizeOfflineScope: (scope: string) => scope.trim(),
      scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
      async getAllRecords(name: string) {
        if (name === 'outbox' && failOutboxReads) {
          throw new Error('IndexedDB outbox read failed');
        }
        if (name === 'articles' && delayGetAllArticles) {
          await delayGetAllArticles();
        }
        return [...(stores.get(name)?.values() ?? [])];
      },
      async getMetaValue(key: string) {
        return meta.get(key);
      },
      async getMetaValues(keys: readonly string[]) {
        return new Map(keys.map((key) => [key, meta.get(key)]));
      },
      async putMetaValue(key: string, value: string | number) {
        meta.set(key, value);
      },
      async putMetaValues(
        entries: ReadonlyArray<readonly [string, string | number]>,
      ) {
        for (const [key, value] of entries) meta.set(key, value);
      },
      async updateMetaValues<T>(
        readKeys: readonly string[],
        compute: (values: ReadonlyMap<string, string | number | undefined>) => {
          writes?: ReadonlyArray<readonly [string, string | number]>;
          result: T;
        },
      ) {
        const snapshot = new Map(readKeys.map((key) => [key, meta.get(key)]));
        const { writes, result } = compute(snapshot);
        if (writes) {
          for (const [key, value] of writes) meta.set(key, value);
        }
        return result;
      },
      async clearOfflineStores() {
        if (failClearStores) {
          throw new Error('IndexedDB clear transaction aborted');
        }
        for (const records of stores.values()) records.clear();
        meta.clear();
      },
      async putRecords(name: string, records: unknown[]) {
        const store = stores.get(name)!;
        for (const record of records) store.set(keyFor(name, record), record);
      },
      async replaceRecords(
        name: string,
        records: unknown[],
        removed: string[],
      ) {
        const store = stores.get(name)!;
        for (const key of removed) store.delete(key);
        for (const record of records) store.set(keyFor(name, record), record);
      },
      async commitOutboxBatch(
        records: unknown[],
        removed: string[],
        sequenceKey: string,
        nextSequence: number,
      ) {
        const store = stores.get('outbox')!;
        for (const key of removed) store.delete(key);
        for (const record of records)
          store.set(keyFor('outbox', record), record);
        meta.set(sequenceKey, nextSequence);
      },
      async settleOutboxReplay(updated: unknown[], removedIds: string[]) {
        const store = stores.get('outbox')!;
        for (const id of removedIds) store.delete(id);
        for (const record of updated)
          store.set(keyFor('outbox', record), record);
      },
    },
  };
});

vi.mock('./db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db')>();
  return Object.assign(harness.dbMock, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});
vi.mock('$app/navigation', () => harness.navMocks);
vi.mock('#lib/stores/toast.svelte.ts', () => harness.toastMocks);
vi.mock('@vite-pwa/workbox-swkit/core', () => ({
  clientsClaim: vi.fn(),
  setCacheNameDetails: vi.fn(),
}));
vi.mock('@vite-pwa/workbox-swkit/cacheable-response', () => ({
  CacheableResponsePlugin: class {},
}));
vi.mock('@vite-pwa/workbox-swkit/expiration', () => ({
  ExpirationPlugin: class {},
}));
vi.mock('@vite-pwa/workbox-swkit/precaching', () => ({
  cleanupOutdatedCaches: vi.fn(),
  getCacheKeyForURL: vi.fn(() => null),
  matchPrecache: vi.fn(async () => new Response('offline shell')),
  precacheAndRoute: vi.fn(),
}));
vi.mock('@vite-pwa/workbox-swkit/strategies', () => ({
  CacheFirst: class {
    options: Record<string, unknown>;
    constructor(options: Record<string, unknown>) {
      this.options = options;
    }
  },
}));
vi.mock('@vite-pwa/workbox-swkit/routing', () => ({
  registerRoute: vi.fn(
    (
      match: (ctx: { request: Request; url: URL }) => boolean,
      handler: unknown,
      method?: string,
    ) => {
      harness.routes.push({ match, handler, method });
    },
  ),
}));

import * as authModule from '#lib/client/auth.ts';
import * as offlineIndexModule from '#lib/offline/index.ts';
import type * as offlineTypesModule from '#lib/offline/types.ts';

type BuildOfflineSvelteKitDataResponse = (
  url: URL,
  options?: {
    scope?: string;
    layoutSummary?: offlineTypesModule.CachedLayoutFeedSummary | null;
  },
) => Response | null;

const swModulePath: string = '../../sw';
const { buildOfflineSvelteKitDataResponse } = (await import(swModulePath)) as {
  buildOfflineSvelteKitDataResponse: BuildOfflineSvelteKitDataResponse;
};

declare global {
  var __fallbackRaceBridge: Record<string, unknown> | undefined;
}

class MemoryStorage implements Storage {
  private map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

function createDomEnvironment() {
  const dom = parseHTML(
    '<!doctype html><html><head></head><body><main><div id="app"></div></main></body></html>',
  );
  let activeEl: Element | null = dom.document.body;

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
      return activeEl;
    },
    configurable: true,
  });

  const setActiveElement = (element: Element | null) => {
    activeEl = element;
  };

  dom.HTMLElement.prototype.focus = function (this: HTMLElement) {
    if (!this.isConnected || this.hasAttribute('disabled')) return;
    setActiveElement(this);
  };
  dom.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (activeEl === this) setActiveElement(dom.document.body);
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

  return dom;
}

const repoRoot = process.cwd();

const pageDataBox = createReactiveBox<Record<string, unknown>>({
  sessionId: 'live-session',
  userId: 'admin',
  feeds: [],
  totalFeeds: 1,
  pausedFeeds: 0,
  feedCategories: ['Tech', 'News'],
});
const pageUrlBox = createReactiveBox<URL>(
  new URL('https://reader.example.com/saved'),
);

const appStateClient = {
  page: {
    get data() {
      return pageDataBox.current;
    },
    get url() {
      return pageUrlBox.current;
    },
  },
  setPageState(next: { data?: Record<string, unknown>; url?: string | URL }) {
    if (next.data !== undefined) pageDataBox.current = next.data;
    if (next.url !== undefined) {
      pageUrlBox.current =
        next.url instanceof URL ? next.url : new URL(String(next.url));
    }
  },
};

vi.mock('svelte/transition', () => ({
  fade: () => ({ duration: 0 }),
  fly: () => ({ duration: 0 }),
}));

vi.mock('$app/state', () => ({
  page: {
    get data() {
      return pageDataBox.current;
    },
    get url() {
      return pageUrlBox.current;
    },
  },
}));

vi.mock('$app/navigation', () => ({
  goto: (url: string | URL, opts?: Record<string, unknown>) =>
    (harness.navMocks.goto as (...args: unknown[]) => unknown)(url, opts),
  invalidate: (resource?: unknown) =>
    (harness.navMocks.invalidate as (...args: unknown[]) => unknown)(resource),
  refreshAll: () =>
    (harness.navMocks.refreshAll as (...args: unknown[]) => unknown)(),
}));

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  get toasts() {
    return harness.toastMocks.toasts;
  },
  addToast: (...args: Parameters<typeof harness.toastMocks.addToast>) =>
    harness.toastMocks.addToast(...args),
  getToasts: () => harness.toastMocks.getToasts(),
  removeToast: (...args: Parameters<typeof harness.toastMocks.removeToast>) =>
    harness.toastMocks.removeToast(...args),
  pauseToast: () => harness.toastMocks.pauseToast(),
  resumeToast: () => harness.toastMocks.resumeToast(),
}));

vi.mock('#lib/feeds.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/feeds.ts')>();
  return {
    ...actual,
    syncFeeds: vi.fn(async () => true),
  };
});

type HostHandle<T> = Record<string, unknown> & {
  setData: (next: T) => void;
};

const svelteClient = {
  mount<T>(
    component: any,
    options: {
      target: Element;
      props?: { initialData?: T };
      context?: Map<unknown, unknown>;
    },
  ): HostHandle<T> {
    const dataBox = createReactiveBox(options.props?.initialData as T);
    const instance = mount(component, {
      target: options.target,
      props: {
        get data() {
          return dataBox.current;
        },
      } as any,
      context: options.context,
    });
    return Object.assign(instance, {
      setData(next: T) {
        dataBox.current = next;
      },
    }) as HostHandle<T>;
  },
  unmount,
  flushSync,
  tick,
};

describe('#142/#149/#249/#146 stale-fallback race, reconnect, and logout integration', () => {
  let dom: ReturnType<typeof parseHTML>;
  let localStorageMock: MemoryStorage;
  let sessionStorageMock: MemoryStorage;
  let navigatorMock: {
    onLine: boolean;
    serviceWorker: {
      controller: { postMessage: Mock<(...args: any[]) => any> };
      addEventListener: Mock<(...args: any[]) => any>;
      removeEventListener: Mock<(...args: any[]) => any>;
      ready: Promise<unknown>;
    };
  };
  let swMessages: Array<{ type?: string; scope?: string; data: unknown }>;
  const mounted: Array<Record<string, unknown>> = [];

  function installDomGlobals() {
    localStorageMock = new MemoryStorage();
    sessionStorageMock = new MemoryStorage();
    swMessages = [];
    navigatorMock = {
      onLine: true,
      serviceWorker: {
        controller: {
          postMessage: vi.fn((data: unknown) => {
            swMessages.push({
              type: (data as { type?: string })?.type,
              scope: (data as { scope?: string })?.scope,
              data,
            });
          }),
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        ready: Promise.resolve({
          active: { postMessage: vi.fn() },
        }),
      },
    };

    class StubIntersectionObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    class StubMediaElement {}

    Object.defineProperties(dom.window, {
      location: {
        value: new URL('https://reader.example.com/saved'),
        configurable: true,
        writable: true,
      },
      localStorage: {
        value: localStorageMock,
        configurable: true,
        writable: true,
      },
      sessionStorage: {
        value: sessionStorageMock,
        configurable: true,
        writable: true,
      },
      navigator: {
        value: navigatorMock,
        configurable: true,
        writable: true,
      },
      matchMedia: {
        value: () => ({
          matches: false,
          addEventListener() {},
          removeEventListener() {},
        }),
        configurable: true,
        writable: true,
      },
      requestAnimationFrame: {
        value: (cb: FrameRequestCallback) =>
          setTimeout(() => cb(Date.now()), 0),
        configurable: true,
        writable: true,
      },
      cancelAnimationFrame: {
        value: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
        configurable: true,
        writable: true,
      },
    });

    Object.defineProperty(dom.document, 'visibilityState', {
      value: 'visible',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(dom.document, 'cookie', {
      value: 'feed-me-maybe-csrf=csrf-token-v1',
      configurable: true,
      writable: true,
    });

    const globalsToStub: Record<string, unknown> = {
      window: dom.window,
      document: dom.document,
      navigator: navigatorMock,
      localStorage: localStorageMock,
      sessionStorage: sessionStorageMock,
      IntersectionObserver: StubIntersectionObserver,
      HTMLElement: dom.HTMLElement,
      HTMLButtonElement: dom.HTMLButtonElement ?? dom.HTMLElement,
      HTMLHeadingElement: dom.HTMLHeadingElement ?? dom.HTMLElement,
      HTMLInputElement: dom.HTMLInputElement ?? dom.HTMLElement,
      HTMLDetailsElement: dom.HTMLElement,
      HTMLMediaElement: StubMediaElement,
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
      requestAnimationFrame: dom.window.requestAnimationFrame,
      cancelAnimationFrame: dom.window.cancelAnimationFrame,
    };

    for (const [key, value] of Object.entries(globalsToStub)) {
      vi.stubGlobal(key, value);
    }

    const origDispatch = dom.window.dispatchEvent.bind(dom.window);
    vi.stubGlobal('dispatchEvent', origDispatch);
  }

  beforeAll(() => {
    dom = createDomEnvironment();
    installDomGlobals();
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    harness.reset();
    installDomGlobals();
    const root = dom.document.getElementById('app');
    if (root) root.innerHTML = '';
    appStateClient.setPageState({
      data: {
        sessionId: 'live-session',
        userId: 'admin',
        feeds: [
          {
            id: 'feed-tech',
            title: 'Tech Feed',
            category: 'Tech',
            unread_count: 2,
          },
          {
            id: 'feed-news',
            title: 'News Feed',
            category: 'News',
            unread_count: 1,
          },
        ],
        totalFeeds: 2,
        pausedFeeds: 0,
        feedCategories: ['News', 'Tech'],
      },
      url: 'https://reader.example.com/saved',
    });
    svelteClient.flushSync();
  });

  afterEach(async () => {
    for (const instance of mounted.splice(0)) {
      await svelteClient.unmount(instance);
    }
    vi.unstubAllGlobals();
  });

  async function settleUi(): Promise<void> {
    svelteClient.flushSync();
    await new Promise((resolve) => setTimeout(resolve, 15));
    svelteClient.flushSync();
  }

  async function decodeSyntheticFallback(url: string, scope = 'admin') {
    const layoutSummary =
      await offlineIndexModule.getCachedLayoutFeedSummary(scope);
    const response = buildOfflineSvelteKitDataResponse(new URL(url), {
      scope,
      layoutSummary,
    });
    expect(response).not.toBeNull();
    const json = (await response!.json()) as {
      nodes: Array<{ type: string; data?: unknown[] } | null>;
    };
    const layoutData =
      json.nodes[0]?.type === 'data' && json.nodes[0].data
        ? (devalue.unflatten(json.nodes[0].data) as Record<string, unknown>)
        : null;
    const pageData =
      json.nodes[1]?.type === 'data' && json.nodes[1].data
        ? (devalue.unflatten(json.nodes[1].data) as Record<string, unknown>)
        : null;
    return { layoutData, pageData };
  }

  function renderedArticleIds(): string[] {
    return Array.from(
      dom.document.querySelectorAll<HTMLElement>('[data-article-id]'),
    )
      .map((node) => node.getAttribute('data-article-id') || '')
      .filter(Boolean);
  }

  it('keeps the live /saved snapshot and protected offline bookmarks (including 401 auth-blocked saves) when an older synthetic fallback response settles after live hydration', async () => {
    await offlineIndexModule.cacheArticles('admin', [
      {
        id: 'protected-bookmark-1',
        url: 'https://example.com/protected-bookmark-1',
        title: 'Protected Offline Bookmark',
        feed_id: 'feed-tech',
        feed_title: 'Tech Feed',
        saved: false,
        published_at: 1_700_000_009_000,
      },
      {
        id: 'auth-blocked-bookmark-2',
        url: 'https://example.com/auth-blocked-bookmark-2',
        title: 'Auth Blocked Bookmark',
        feed_id: 'feed-news',
        feed_title: 'News Feed',
        saved: false,
        published_at: 1_700_000_009_200,
      },
    ]);
    await offlineIndexModule.enqueueOfflineMutation('admin', {
      articleId: 'protected-bookmark-1',
      type: 'save',
      queuedAt: 1_700_000_009_500,
    });
    await offlineIndexModule.enqueueOfflineMutation('admin', {
      articleId: 'auth-blocked-bookmark-2',
      type: 'save',
      queuedAt: 1_700_000_009_600,
      blockedStatus: 401,
      lastError: 'Session expired',
    });

    const target = dom.document.getElementById('app')!;
    const initialLiveSaved = {
      articles: [
        {
          id: 'server-saved-1',
          url: 'https://example.com/server-saved-1',
          title: 'Server Saved Story',
          feed_id: 'feed-tech',
          feed_title: 'Tech Feed',
          saved: true,
          published_at: 1_700_000_008_000,
        },
      ],
      page: 1,
      totalPages: 1,
      totalArticles: 1,
      initialHasMore: false,
      snapshotAt: 1_700_000_010_000,
    };

    const host = svelteClient.mount(SavedHostComponent, {
      target,
      props: { initialData: initialLiveSaved },
    }) as HostHandle<Record<string, unknown>>;
    mounted.push(host);
    await settleUi();

    expect(renderedArticleIds()).toEqual(
      expect.arrayContaining([
        'protected-bookmark-1',
        'auth-blocked-bookmark-2',
        'server-saved-1',
      ]),
    );
    expect(dom.document.body.textContent).toContain('3 saved articles');

    // Now an older synthetic fallback response from the service worker settles late
    const staleFallback = await decodeSyntheticFallback(
      'https://reader.example.com/saved/__data.json?x-sveltekit-invalidated=11',
    );
    expect(staleFallback.pageData).toMatchObject({
      offlineFallback: true,
      snapshotAt: 0,
      articles: [],
    });

    appStateClient.setPageState({
      data: staleFallback.layoutData!,
      url: 'https://reader.example.com/saved',
    });
    host.setData(staleFallback.pageData!);
    await settleUi();

    // Live snapshot AND both protected bookmarks must remain rendered with accurate count
    expect(renderedArticleIds()).toEqual(
      expect.arrayContaining([
        'protected-bookmark-1',
        'auth-blocked-bookmark-2',
        'server-saved-1',
      ]),
    );
    expect(dom.document.body.textContent).toContain('3 saved articles');

    const cachedSaved =
      await offlineIndexModule.getCachedSavedArticles('admin');
    expect(cachedSaved.map((item) => item.id)).toEqual(
      expect.arrayContaining([
        'protected-bookmark-1',
        'auth-blocked-bookmark-2',
        'server-saved-1',
      ]),
    );
  });

  it('retains recovered IndexedDB entries across stale synthetic fallback responses on /saved, /inbox, and / while still honoring offline category transitions and cancelling slow fallback reads on live arrival', async () => {
    const target = dom.document.getElementById('app')!;

    // 1. Mount /saved in page-only synthetic fallback (x-sveltekit-invalidated=01) while navigator.onLine === true and layoutData is live, then hydrate IndexedDB live via cacheOfflineSnapshot + protected bookmark
    navigatorMock.onLine = true;
    const initialFallback = await decodeSyntheticFallback(
      'https://reader.example.com/saved/__data.json?x-sveltekit-invalidated=01',
    );
    expect(initialFallback.layoutData).toBeNull();
    appStateClient.setPageState({
      data: {
        sessionId: 'live-session',
        userId: 'admin',
        feeds: [
          {
            id: 'feed-tech',
            title: 'Tech Feed',
            category: 'Tech',
            unread_count: 2,
          },
          {
            id: 'feed-news',
            title: 'News Feed',
            category: 'News',
            unread_count: 1,
          },
        ],
        totalFeeds: 2,
        pausedFeeds: 0,
        feedCategories: ['News', 'Tech'],
      },
      url: 'https://reader.example.com/saved',
    });

    const savedHost = svelteClient.mount(SavedHostComponent, {
      target,
      props: { initialData: initialFallback.pageData! },
    }) as HostHandle<Record<string, unknown>>;
    mounted.push(savedHost);
    await settleUi();
    expect(renderedArticleIds()).toEqual([]);

    // Live IndexedDB hydration arrives (e.g. background snapshot + protected save)
    await offlineIndexModule.cacheOfflineSnapshot('admin', {
      snapshotAt: 1_700_000_020_000,
      articles: [
        {
          id: 'hydrated-tech-unread',
          url: 'https://example.com/tech-unread',
          title: 'Hydrated Tech Unread',
          feed_id: 'feed-tech',
          feed_category: 'Tech',
          read: false,
          saved: false,
          offline_rank_score: 20,
        },
        {
          id: 'hydrated-news-unread',
          url: 'https://example.com/news-unread',
          title: 'Hydrated News Unread',
          feed_id: 'feed-news',
          feed_category: 'News',
          read: false,
          saved: false,
          offline_rank_score: 15,
        },
      ],
      savedArticles: [
        {
          id: 'hydrated-saved-1',
          url: 'https://example.com/hydrated-saved-1',
          title: 'Hydrated Saved Story',
          feed_id: 'feed-tech',
          saved: true,
        },
      ],
    });
    await offlineIndexModule.cacheArticles('admin', [
      {
        id: 'protected-offline-save',
        url: 'https://example.com/protected-offline-save',
        title: 'Protected Offline Save',
        feed_id: 'feed-news',
        saved: false,
      },
    ]);
    await offlineIndexModule.enqueueOfflineMutation('admin', {
      articleId: 'protected-offline-save',
      type: 'save',
      queuedAt: 1_700_000_021_000,
    });
    await settleUi();

    expect(renderedArticleIds()).toEqual(
      expect.arrayContaining(['hydrated-saved-1', 'protected-offline-save']),
    );
    expect(dom.document.body.textContent).toContain('2 saved articles');

    // Older synthetic fallback response settles late with a fresh empty array
    const lateSavedFallback = await decodeSyntheticFallback(
      'https://reader.example.com/saved/__data.json?x-sveltekit-invalidated=11',
    );
    savedHost.setData(lateSavedFallback.pageData!);
    await settleUi();

    expect(renderedArticleIds()).toEqual(
      expect.arrayContaining(['hydrated-saved-1', 'protected-offline-save']),
    );
    expect(dom.document.body.textContent).toContain('2 saved articles');

    await svelteClient.unmount(savedHost);
    mounted.pop();
    target.innerHTML = '';

    // 2. /inbox: retains recovered Tech entries when stale same-view fallback settles, and updates when user switches category to News
    const techInboxFallback = await decodeSyntheticFallback(
      'https://reader.example.com/inbox/__data.json?category=Tech&x-sveltekit-invalidated=11',
    );
    appStateClient.setPageState({
      data: techInboxFallback.layoutData!,
      url: 'https://reader.example.com/inbox?category=Tech',
    });
    const inboxHost = svelteClient.mount(InboxHostComponent, {
      target,
      props: { initialData: techInboxFallback.pageData! },
    }) as HostHandle<Record<string, unknown>>;
    mounted.push(inboxHost);
    await settleUi();

    expect(renderedArticleIds()).toEqual(['hydrated-tech-unread']);
    expect(dom.document.body.textContent).toContain('1 unread story.');

    // Same-view stale fallback arrives on /inbox?category=Tech -> must keep recovered entry
    const staleTechFallback = await decodeSyntheticFallback(
      'https://reader.example.com/inbox/__data.json?category=Tech&x-sveltekit-invalidated=11',
    );
    inboxHost.setData(staleTechFallback.pageData!);
    await settleUi();
    expect(renderedArticleIds()).toEqual(['hydrated-tech-unread']);

    // Intentional offline category transition (/inbox?category=News) -> hydrates News shelf
    navigatorMock.onLine = false;
    const newsInboxFallback = await decodeSyntheticFallback(
      'https://reader.example.com/inbox/__data.json?category=News&x-sveltekit-invalidated=11',
    );
    appStateClient.setPageState({
      data: newsInboxFallback.layoutData!,
      url: 'https://reader.example.com/inbox?category=News',
    });
    inboxHost.setData(newsInboxFallback.pageData!);
    await settleUi();
    expect(renderedArticleIds()).toEqual(['hydrated-news-unread']);

    // Out-of-order synthetic fallback from the earlier Tech category settles late while viewing News -> must be ignored!
    const outOfOrderTechFallback = await decodeSyntheticFallback(
      'https://reader.example.com/inbox/__data.json?category=Tech&x-sveltekit-invalidated=01',
    );
    inboxHost.setData(outOfOrderTechFallback.pageData!);
    await settleUi();
    expect(renderedArticleIds()).toEqual(['hydrated-news-unread']);

    await svelteClient.unmount(inboxHost);
    mounted.pop();
    target.innerHTML = '';

    // 3. Home (/): slow IndexedDB fallback read started before a live snapshot arrives must not overwrite the live snapshot
    let releaseIdbRead!: () => void;
    harness.setDelayGetAllArticles(
      () =>
        new Promise<void>((resolve) => {
          releaseIdbRead = resolve;
        }),
    );

    const homeFallback = await decodeSyntheticFallback(
      'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
    );
    appStateClient.setPageState({
      data: homeFallback.layoutData!,
      url: 'https://reader.example.com/',
    });
    const homeHost = svelteClient.mount(HomeHostComponent, {
      target,
      props: { initialData: homeFallback.pageData! },
    }) as HostHandle<Record<string, unknown>>;
    mounted.push(homeHost);
    svelteClient.flushSync();

    // Live response arrives BEFORE slow IndexedDB fallback read finishes
    navigatorMock.onLine = true;
    appStateClient.setPageState({
      data: {
        sessionId: 'live-session',
        userId: 'admin',
        feeds: [],
        totalFeeds: 2,
        pausedFeeds: 0,
        feedCategories: ['News', 'Tech'],
      },
      url: 'https://reader.example.com/',
    });
    homeHost.setData({
      category: '',
      sort: 'ranked',
      articles: [
        {
          id: 'fresh-live-home-1',
          url: 'https://example.com/fresh-live-home-1',
          title: 'Fresh Live Home Story',
        },
      ],
      initialHasMore: false,
      page: 1,
      snapshotAt: 1_700_000_099_000,
    });
    svelteClient.flushSync();

    // Now let the slow fallback IndexedDB read settle AND deliver a late synthetic fallback
    harness.setDelayGetAllArticles(null);
    releaseIdbRead();
    await settleUi();

    const lateHomeFallback = await decodeSyntheticFallback(
      'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
    );
    homeHost.setData(lateHomeFallback.pageData!);
    await settleUi();

    expect(renderedArticleIds()).toEqual(['fresh-live-home-1']);
  });

  it('enforces #149/#146 strict FIFO auth-blocked barrier on reconnect, recovers after re-authentication and CSRF rotation, and preserves recovered/live /saved bookmarks against late synthetic fallbacks', async () => {
    await offlineIndexModule.cacheArticles('admin', [
      {
        id: 'fifo-1-save',
        url: 'https://example.com/fifo-1-save',
        title: 'First Queued Bookmark',
        feed_id: 'feed-tech',
        saved: false,
      },
      {
        id: 'fifo-25-save',
        url: 'https://example.com/fifo-25-save',
        title: 'Bookmark Behind 401 Barrier',
        feed_id: 'feed-news',
        saved: false,
      },
    ]);
    await offlineIndexModule.enqueueOfflineMutation('admin', {
      articleId: 'fifo-1-save',
      type: 'save',
      queuedAt: 1_000,
    });
    await offlineIndexModule.enqueueOfflineMutation('admin', {
      articleId: 'fifo-2-read',
      type: 'read',
      queuedAt: 2_000,
    });
    await offlineIndexModule.enqueueOfflineMutation('admin', {
      articleId: 'fifo-25-save',
      type: 'save',
      queuedAt: 2_500,
    });
    await offlineIndexModule.enqueueOfflineMutation('admin', {
      articleId: 'fifo-3-like',
      type: 'thumbs_up',
      queuedAt: 3_000,
    });

    // Mount /saved in synthetic fallback before reconnect so we verify protected bookmark retention across 403 CSRF rotation, 401 barrier, reauth drain, and post-reconnect stale fallback
    const target = dom.document.getElementById('app')!;
    const reconnectSavedFallback = await decodeSyntheticFallback(
      'https://reader.example.com/saved/__data.json?x-sveltekit-invalidated=01',
    );
    const savedHost = svelteClient.mount(SavedHostComponent, {
      target,
      props: { initialData: reconnectSavedFallback.pageData! },
    }) as HostHandle<Record<string, unknown>>;
    mounted.push(savedHost);
    await settleUi();
    expect(renderedArticleIds()).toEqual(
      expect.arrayContaining(['fifo-1-save', 'fifo-25-save']),
    );

    let authValid = false;
    let rotateCsrfOnFirstSave = true;
    const seenCsrfTokensOnSave: Array<string | null> = [];
    const interactionOrder: string[] = [];
    let offlineSnapshotFetches = 0;

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/api/offline/articles')) {
        offlineSnapshotFetches += 1;
        return Response.json({
          snapshotAt: 1_700_000_300_000,
          articles: [
            {
              id: 'reconnected-unread-1',
              url: 'https://example.com/reconnected-unread-1',
              title: 'Reconnected Unread Story',
              read: false,
            },
          ],
          savedArticles: [
            {
              id: 'fifo-1-save',
              url: 'https://example.com/fifo-1-save',
              title: 'First Queued Bookmark',
              saved: true,
            },
            {
              id: 'fifo-25-save',
              url: 'https://example.com/fifo-25-save',
              title: 'Bookmark Behind 401 Barrier',
              saved: true,
            },
          ],
        });
      }
      if (url === '/api/interactions') {
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body || '{}')) as {
          articleId: string;
          type: string;
        };
        if (body.articleId === 'fifo-1-save') {
          seenCsrfTokensOnSave.push(headers.get('x-csrf-token'));
          if (rotateCsrfOnFirstSave) {
            rotateCsrfOnFirstSave = false;
            dom.document.cookie = 'feed-me-maybe-csrf=csrf-token-v2';
            return new Response('Invalid CSRF token', { status: 403 });
          }
        }
        interactionOrder.push(`${body.articleId}:${body.type}`);
        if (!authValid && body.articleId === 'fifo-2-read') {
          return new Response(JSON.stringify({ error: 'Session expired' }), {
            status: 401,
          });
        }
        return Response.json({ success: true });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    const replayResults: offlineTypesModule.OfflineReplayResult[] = [];
    const stopFirstSync = offlineIndexModule.installOfflineSync('admin', {
      fetchImpl: fetchMock,
      onReplay: (result) => {
        replayResults.push(result);
        if (offlineIndexModule.isOfflineQueueDrained(result)) {
          void harness.navMocks.refreshAll();
        }
      },
    });

    await vi.waitFor(() => expect(replayResults.length).toBe(1));
    stopFirstSync();
    await settleUi();

    // fifo-1-save rotated CSRF 403 -> 200 inside installOfflineSync, fifo-2-read hit 401 -> fifo-25-save & fifo-3-like MUST NOT be sent past the 401 barrier!
    expect(seenCsrfTokensOnSave).toEqual(['csrf-token-v1', 'csrf-token-v2']);
    expect(interactionOrder).toEqual(['fifo-1-save:save', 'fifo-2-read:read']);
    expect(replayResults[0]).toMatchObject({
      state: 'blocked',
      synced: 1,
      blocked: 1,
      remaining: 3,
    });
    expect(offlineIndexModule.isOfflineQueueDrained(replayResults[0])).toBe(
      false,
    );
    expect(offlineSnapshotFetches).toBe(0);
    expect(harness.navMocks.refreshAll).not.toHaveBeenCalled();
    expect(renderedArticleIds()).toContain('fifo-25-save');
    expect(
      await offlineIndexModule.getOfflineSyncStatus('admin'),
    ).toMatchObject({
      state: 'blocked',
      needsSignIn: true,
      pendingCount: 2,
    });

    // Even if an earlier pending mutation is queued while an item is 401-blocked, the entire queue stays paused
    await offlineIndexModule.enqueueOfflineMutation('admin', {
      articleId: 'fifo-4-unread',
      type: 'unread',
      queuedAt: 4_000,
    });
    const prematureReplay = await offlineIndexModule.replayOfflineMutations(
      'admin',
      {
        fetchImpl: fetchMock,
        retryUnauthorized: false,
      },
    );
    expect(prematureReplay).toMatchObject({
      state: 'blocked',
      needsSignIn: true,
      blocked: 1,
      synced: 0,
      remaining: 4,
      nextAttemptAt: null,
    });
    expect(interactionOrder).toEqual(['fifo-1-save:save', 'fifo-2-read:read']);

    // Re-authenticate: installOfflineSync resumes 401-blocked item, replays fifo-2-read, fifo-25-save, fifo-3-like, and fifo-4-unread in strict FIFO order, refreshes snapshot, and triggers refreshAll()
    authValid = true;
    const stopReauthedSync = offlineIndexModule.installOfflineSync('admin', {
      fetchImpl: fetchMock,
      onReplay: (result) => {
        replayResults.push(result);
        if (offlineIndexModule.isOfflineQueueDrained(result)) {
          void harness.navMocks.refreshAll();
        }
      },
    });

    await vi.waitFor(() =>
      expect(replayResults.at(-1)).toMatchObject({
        state: 'idle',
        needsSignIn: false,
        synced: 4,
        blocked: 0,
        remaining: 0,
      }),
    );
    await vi.waitFor(() => expect(offlineSnapshotFetches).toBe(1));
    expect(interactionOrder).toEqual([
      'fifo-1-save:save',
      'fifo-2-read:read',
      'fifo-2-read:read',
      'fifo-25-save:save',
      'fifo-3-like:thumbs_up',
      'fifo-4-unread:unread',
    ]);
    expect(harness.navMocks.refreshAll).toHaveBeenCalledTimes(1);
    stopReauthedSync();
    await settleUi();

    expect(renderedArticleIds()).toEqual(
      expect.arrayContaining(['fifo-1-save', 'fifo-25-save']),
    );

    // Deliver a late synthetic /saved fallback after reconnect snapshot hydration -> recovered bookmarks remain intact!
    const latePostReconnectFallback = await decodeSyntheticFallback(
      'https://reader.example.com/saved/__data.json?x-sveltekit-invalidated=01',
    );
    savedHost.setData(latePostReconnectFallback.pageData!);
    await settleUi();
    expect(renderedArticleIds()).toEqual(
      expect.arrayContaining(['fifo-1-save', 'fifo-25-save']),
    );
  });

  it('covers #146/#249 logout safety: blocks offline logout, warns on failed outbox read, isolates private caches vs immutable chunks, rejects pre-logout in-flight refreshes, and exits shell on post-200 cleanup error', async () => {
    await offlineIndexModule.cacheOfflineSnapshot('admin', {
      snapshotAt: 1_700_000_400_000,
      articles: [
        {
          id: 'private-unread-1',
          url: 'https://example.com/private-unread-1',
          title: 'Private Unread',
        },
      ],
      savedArticles: [
        {
          id: 'private-saved-1',
          url: 'https://example.com/private-saved-1',
          title: 'Private Saved',
          saved: true,
        },
      ],
      digests: [
        {
          id: 'digest-1',
          payload: {
            headline: 'Private Digest',
            totalArticles: 1,
            aiGenerated: true,
            synthesisStatus: 'ai',
          },
        },
      ],
    });
    await offlineIndexModule.cacheLayoutFeedSummary('admin', {
      totalFeeds: 2,
      pausedFeeds: 0,
      feedCategories: ['Tech'],
    });

    // Mount /saved so we also verify DOM clearing and scroll-storage suppression on logout
    const target = dom.document.getElementById('app')!;
    const savedHost = svelteClient.mount(SavedHostComponent, {
      target,
      props: {
        initialData: {
          articles: [
            {
              id: 'private-saved-1',
              url: 'https://example.com/private-saved-1',
              title: 'Private Saved',
              saved: true,
            },
          ],
          page: 1,
          totalPages: 1,
          totalArticles: 1,
          initialHasMore: false,
          snapshotAt: 1_700_000_400_000,
        },
      },
    }) as HostHandle<Record<string, unknown>>;
    mounted.push(savedHost);
    await settleUi();
    expect(renderedArticleIds()).toEqual(['private-saved-1']);

    localStorageMock.setItem('feed-me-maybe:reading-progress', '{"p":1}');
    localStorageMock.setItem('theme', 'noir');
    localStorageMock.setItem('feed-me-maybe:reader-scale', 'lg');
    sessionStorageMock.setItem('feed-me-maybe:reader-queue', '{"ids":["1"]}');
    sessionStorageMock.setItem(
      'feed-me-maybe:article-list-scroll:/saved',
      '{"scrollTop":240,"page":1}',
    );

    const existingCaches = new Set([
      'feed-me-maybe-article-images-v1',
      'feed-me-maybe-immutable-chunks-v1',
    ]);
    vi.stubGlobal('caches', {
      keys: vi.fn(async () => [...existingCaches]),
      delete: vi.fn(async (name: string) => existingCaches.delete(name)),
    });

    // 1. Offline logout is blocked so queued/cached state is never lost, and login shell helper isolates /login
    expect(authModule.isSignedInShellActive('live-session', '/saved')).toBe(
      true,
    );
    expect(authModule.isSignedInShellActive('live-session', '/login')).toBe(
      false,
    );
    expect(authModule.isSignedInShellActive(undefined, '/saved')).toBe(false);

    navigatorMock.onLine = false;
    const exitShell = vi.fn();
    const onAborted = vi.fn();
    const offlineLogoutResult = await authModule.performLogout({
      scope: 'admin',
      onAborted,
      exitShell,
    });
    expect(offlineLogoutResult).toBe(false);
    expect(onAborted).toHaveBeenCalledTimes(1);
    expect(exitShell).not.toHaveBeenCalled();
    expect(
      (await offlineIndexModule.getCachedSavedArticles('admin')).map(
        (a) => a.id,
      ),
    ).toEqual(['private-saved-1']);

    // 2. Online logout when IndexedDB outbox read fails MUST still warn (unsyncedCount === null) instead of assuming 0 unsynced actions
    navigatorMock.onLine = true;
    harness.setFailOutboxReads(true);
    const confirmOnReadError = vi.fn(() => false);
    const readFailedLogout = await authModule.performLogout({
      scope: 'admin',
      onAborted,
      confirmUnsynced: confirmOnReadError,
      exitShell,
    });
    expect(readFailedLogout).toBe(false);
    expect(confirmOnReadError).toHaveBeenCalledWith(null);
    expect(onAborted).toHaveBeenCalledTimes(2);
    expect(exitShell).not.toHaveBeenCalled();
    harness.setFailOutboxReads(false);

    // 3. Server 500 on /api/logout aborts without clearing private data and calls onAborted to re-arm sync
    const failedServerLogout = await authModule.performLogout({
      scope: 'admin',
      onAborted,
      exitShell,
      fetchImpl: async () => new Response('Server Error', { status: 500 }),
    });
    expect(failedServerLogout).toBe(false);
    expect(onAborted).toHaveBeenCalledTimes(3);
    expect(
      (await offlineIndexModule.getCachedSavedArticles('admin')).map(
        (a) => a.id,
      ),
    ).toEqual(['private-saved-1']);

    // 4. Start an in-flight /api/offline/articles refresh BEFORE successful logout
    let resolveInFlightRefresh!: (res: Response) => void;
    const inFlightRefreshPromise =
      offlineIndexModule.refreshOfflineArticleBodies(
        'admin',
        () =>
          new Promise<Response>((resolve) => {
            resolveInFlightRefresh = resolve;
          }),
      );

    // Successful logout (including rotated CSRF 403 -> 200 retry)
    let logoutCalls = 0;
    const onServerLoggedOut = vi.fn();
    const logoutFetch = vi.fn<typeof fetch>(async (_input, init) => {
      logoutCalls += 1;
      const headers = new Headers(init?.headers);
      if (logoutCalls === 1) {
        expect(headers.get('x-csrf-token')).toBe('csrf-token-v1');
        dom.document.cookie = 'feed-me-maybe-csrf=csrf-token-rotated';
        return new Response('CSRF rotated', { status: 403 });
      }
      expect(headers.get('x-csrf-token')).toBe('csrf-token-rotated');
      return Response.json({ success: true });
    });

    const completedLogout = await authModule.performLogout({
      scope: 'admin',
      onServerLoggedOut,
      exitShell,
      fetchImpl: logoutFetch,
    });
    await settleUi();

    expect(completedLogout).toBe(true);
    expect(logoutCalls).toBe(2);
    expect(onServerLoggedOut).toHaveBeenCalledTimes(1);
    expect(exitShell).toHaveBeenCalledTimes(1);
    expect(renderedArticleIds()).toEqual([]);

    savedHost.setData({
      articles: [
        {
          id: 'private-saved-1',
          url: 'https://example.com/private-saved-1',
          title: 'Late Private Saved',
          saved: true,
        },
      ],
      page: 1,
      totalPages: 1,
      totalArticles: 1,
      initialHasMore: false,
      snapshotAt: 1_700_000_500_000,
    });
    await settleUi();
    expect(renderedArticleIds()).toEqual([]);

    // Private IndexedDB, private Web Storage, and private image cache cleared; UI prefs and #249 immutable chunk cache preserved!
    expect(await offlineIndexModule.getCachedArticles('admin')).toEqual([]);
    expect(await offlineIndexModule.getCachedDigests('admin')).toEqual([]);
    expect(harness.meta.get('active-scope')).toBe('');
    expect(
      localStorageMock.getItem('feed-me-maybe:reading-progress'),
    ).toBeNull();
    expect(localStorageMock.getItem('theme')).toBe('noir');
    expect(localStorageMock.getItem('feed-me-maybe:reader-scale')).toBe('lg');
    expect(sessionStorageMock.getItem('feed-me-maybe:reader-queue')).toBeNull();
    expect(
      sessionStorageMock.getItem('feed-me-maybe:article-list-scroll:/saved'),
    ).toBeNull();
    expect([...existingCaches]).toEqual(['feed-me-maybe-immutable-chunks-v1']);
    expect(swMessages).toContainEqual(
      expect.objectContaining({ type: 'FEED_ME_MAYBE_CLEAR_PRIVATE_DATA' }),
    );

    // Pre-logout in-flight /api/offline/articles settles AFTER logout -> must be discarded!
    resolveInFlightRefresh(
      Response.json({
        snapshotAt: 1_700_000_500_000,
        articles: [
          {
            id: 'zombie-post-logout',
            url: 'https://example.com/zombie',
            title: 'Zombie Post Logout',
          },
        ],
        savedArticles: [],
      }),
    );
    expect(await inFlightRefreshPromise).toBe(false);
    expect(await offlineIndexModule.getCachedArticles('admin')).toEqual([]);
    expect(harness.meta.get('active-scope')).toBe('');

    // Delayed async callbacks invoked AFTER sign-out completes must also be fenced by active-scope === ''
    await offlineIndexModule.cacheOfflineSnapshot('admin', {
      snapshotAt: 1_700_000_600_000,
      articles: [
        {
          id: 'delayed-post-logout-article',
          url: 'https://example.com/delayed',
          title: 'Delayed Post Logout',
        },
      ],
      savedArticles: [],
    });
    await offlineIndexModule.enqueueOfflineMutation('admin', {
      articleId: 'delayed-post-logout-article',
      type: 'save',
    });
    expect(await offlineIndexModule.getCachedArticles('admin')).toEqual([]);
    expect(await offlineIndexModule.getOfflineMutations('admin')).toEqual([]);
    expect(harness.meta.get('active-scope')).toBe('');

    // 5. Even if IndexedDB clearOfflineStores AND caches.keys() throw AFTER server 200 logout, fallback private cache + Web Storage cleanup still runs, SW message listener deletes private caches while preserving #249 immutable chunks, and performLogout exits the authenticated shell
    existingCaches.add('feed-me-maybe-article-images-v1');
    vi.stubGlobal('caches', {
      keys: vi.fn(async () => {
        throw new Error('Cache keys unavailable');
      }),
      delete: vi.fn(async (name: string) => existingCaches.delete(name)),
    });
    localStorageMock.setItem('feed-me-maybe:reading-progress', '{"p":2}');
    harness.meta.set('active-scope', 'admin');
    harness.setFailClearStores(true);
    const exitAfterCleanupError = vi.fn();
    const cleanupErrorLogout = await authModule.performLogout({
      scope: 'admin',
      exitShell: exitAfterCleanupError,
      fetchImpl: async () => Response.json({ success: true }),
    });
    expect(cleanupErrorLogout).toBe(true);
    expect(harness.meta.get('active-scope')).toBe('');
    expect(
      localStorageMock.getItem('feed-me-maybe:reading-progress'),
    ).toBeNull();
    expect([...existingCaches]).toEqual(['feed-me-maybe-immutable-chunks-v1']);
    expect(exitAfterCleanupError).toHaveBeenCalledTimes(1);
    expect(harness.toastMocks.addToast).toHaveBeenCalledWith(
      'Signed out, though some local offline data could not be cleared.',
      'warning',
    );

    // Also verify the service worker FEED_ME_MAYBE_CLEAR_PRIVATE_DATA message handler directly when caches.keys() rejects
    existingCaches.add('feed-me-maybe-article-images-v1');
    const swMessageListeners = harness.swListeners.get('message') ?? [];
    expect(swMessageListeners.length).toBeGreaterThan(0);
    const waitPromises: Promise<unknown>[] = [];
    for (const listener of swMessageListeners) {
      listener({
        data: { type: 'FEED_ME_MAYBE_CLEAR_PRIVATE_DATA' },
        waitUntil: (promise: Promise<unknown>) => {
          waitPromises.push(promise);
        },
      });
    }
    await Promise.all(waitPromises);
    expect([...existingCaches]).toEqual(['feed-me-maybe-immutable-chunks-v1']);
  });

  it('waits on withOutboxLock when clicking Unsave in static/offline.js during a failing HTTP 503 Save replay and never resurrects save', async () => {
    const offlineHtml = fs.readFileSync(
      path.join(repoRoot, 'static/offline.html'),
      'utf8',
    );
    const offlineScript = fs.readFileSync(
      path.join(repoRoot, 'static/offline.js'),
      'utf8',
    );

    async function bootStaticOffline(options: {
      pathname?: string;
      onLine: boolean;
      withLocks: boolean;
      articles: Array<Record<string, unknown>>;
      initialOutbox?: Array<Record<string, unknown>>;
      fetchImpl: typeof fetch;
    }) {
      const parsed = parseHTML(offlineHtml);
      const {
        document: offlineDoc,
        Event: OfflineEvent,
        Element: OfflineElement,
        HTMLElement: OfflineHTMLElement,
        HTMLAnchorElement: OfflineHTMLAnchorElement,
        HTMLInputElement: OfflineHTMLInputElement,
        Node: OfflineNode,
      } = parsed;

      class DomParserShim {
        parseFromString(markup: string) {
          return parseHTML(`<!doctype html><html><body>${markup}</body></html>`)
            .document;
        }
      }

      const metaStore = new Map<string, Record<string, unknown>>([
        ['active-scope', { key: 'active-scope', value: 'admin' }],
      ]);
      const articleStore = new Map<string, Record<string, unknown>>();
      for (const raw of options.articles) {
        const id = String(raw.id);
        const record = {
          key: `admin\u0000${id}`,
          scope: 'admin',
          cacheVersion: 'v1',
          cachedAt: 1_000,
          updatedAt: 1_000,
          url: `https://example.com/${id}`,
          title: `Title ${id}`,
          summary: `Summary ${id}`,
          content: `<p>Content ${id}</p>`,
          read: false,
          saved: false,
          hidden: false,
          thumbs_down: false,
          ...raw,
        };
        articleStore.set(record.key, record);
      }
      const outboxStore = new Map<string, Record<string, unknown>>();
      for (const raw of options.initialOutbox ?? []) {
        outboxStore.set(String(raw.id), raw);
      }
      const stores: Record<string, Map<string, Record<string, unknown>>> = {
        meta: metaStore,
        articles: articleStore,
        digests: new Map(),
        outbox: outboxStore,
      };
      const keyPaths: Record<string, string> = {
        meta: 'key',
        articles: 'key',
        digests: 'key',
        outbox: 'id',
      };

      function makeIdbRequest<T>(
        computeResult: () => T,
        trackPending: () => () => void,
      ) {
        const done = trackPending();
        let onsuccessHandler: (() => void) | undefined;
        const result = computeResult();
        const req = {
          result,
          get onsuccess() {
            return onsuccessHandler;
          },
          set onsuccess(fn: (() => void) | undefined) {
            onsuccessHandler = fn;
            if (typeof fn === 'function') {
              queueMicrotask(() => {
                fn();
                done();
              });
            } else {
              done();
            }
          },
        };
        queueMicrotask(() => {
          if (!onsuccessHandler) done();
        });
        return req;
      }

      const fakeIndexedDB = {
        open: () => {
          const req: Record<string, unknown> = {
            result: {
              objectStoreNames: { contains: () => true },
              transaction: () => {
                let pending = 0;
                let finished = false;
                const tx: Record<string, unknown> = {};
                const maybeComplete = () => {
                  if (finished || pending > 0) return;
                  finished = true;
                  queueMicrotask(() => {
                    if (typeof tx.oncomplete === 'function') tx.oncomplete();
                  });
                };
                const trackPending = () => {
                  pending += 1;
                  let released = false;
                  return () => {
                    if (released) return;
                    released = true;
                    pending -= 1;
                    maybeComplete();
                  };
                };
                tx.objectStore = (name: string) => {
                  const store = stores[name]!;
                  const keyPath = keyPaths[name]!;
                  return {
                    get: (key: string) =>
                      makeIdbRequest(() => store.get(key), trackPending),
                    getAll: () =>
                      makeIdbRequest(
                        () => Array.from(store.values()),
                        trackPending,
                      ),
                    put: (value: Record<string, unknown>) => {
                      store.set(String(value[keyPath]), value);
                      return makeIdbRequest(() => value[keyPath], trackPending);
                    },
                    delete: (key: string) => {
                      store.delete(key);
                      return makeIdbRequest(() => undefined, trackPending);
                    },
                  };
                };
                queueMicrotask(maybeComplete);
                return tx;
              },
            },
          };
          queueMicrotask(() => {
            if (typeof req.onsuccess === 'function') req.onsuccess();
          });
          return req;
        },
      };

      const lockEvents: string[] = [];
      const lockTailByName = new Map<string, Promise<void>>();
      let activeLockDepth = 0;
      const fakeLocks = {
        request: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
          const prior = lockTailByName.get(name) ?? Promise.resolve();
          if (activeLockDepth > 0) {
            lockEvents.push(`wait:${name}`);
          }
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          const nextTail = prior.then(() => gate);
          lockTailByName.set(name, nextTail);
          await prior;
          activeLockDepth += 1;
          lockEvents.push(`acquire:${name}`);
          try {
            return await fn();
          } finally {
            activeLockDepth -= 1;
            lockEvents.push(`release:${name}`);
            release();
            if (lockTailByName.get(name) === nextTail) {
              lockTailByName.delete(name);
            }
          }
        },
      };

      const listeners = new Map<string, Array<() => void>>();
      const fakeNavigator: Record<string, unknown> & { onLine: boolean } = {
        onLine: options.onLine,
        ...(options.withLocks ? { locks: fakeLocks } : {}),
      };
      const baseOrigin = 'https://reader.example.com';
      const fakeLocation = {
        pathname: options.pathname ?? '/',
        search: '',
        hash: '',
        origin: baseOrigin,
        reload: () => undefined,
      };
      const SafeURL = class extends URL {
        constructor(input: string | URL, base?: string | URL) {
          super(input, base ?? baseOrigin);
        }
      };
      const fakeWindow = {
        location: fakeLocation,
        addEventListener: (type: string, cb: () => void) => {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string) {
          for (const cb of listeners.get(type) ?? []) cb();
        },
      };

      const runScript = new Function(
        'window',
        'document',
        'location',
        'navigator',
        'indexedDB',
        'Element',
        'HTMLElement',
        'HTMLAnchorElement',
        'HTMLInputElement',
        'Node',
        'DOMParser',
        'URL',
        'URLSearchParams',
        'fetch',
        'AbortSignal',
        offlineScript,
      );

      runScript(
        fakeWindow,
        offlineDoc,
        fakeLocation,
        fakeNavigator,
        fakeIndexedDB,
        OfflineElement,
        OfflineHTMLElement,
        OfflineHTMLAnchorElement,
        OfflineHTMLInputElement,
        OfflineNode,
        DomParserShim,
        SafeURL,
        URLSearchParams,
        options.fetchImpl,
        AbortSignal,
      );

      const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
      await flush();

      return {
        document: offlineDoc,
        OfflineEvent,
        outboxStore,
        articleStore,
        lockEvents,
        flush,
        setOnline(online: boolean) {
          fakeNavigator.onLine = online;
          fakeWindow.dispatch(online ? 'online' : 'offline');
        },
      };
    }

    // 1. Web Lock serialization: clicking Unsave while Save replay is in-flight failing with HTTP 503
    const seenTypes: string[] = [];
    let releaseSave503!: (res: Response) => void;
    let saveInFlightResolve!: () => void;
    const saveInFlight = new Promise<void>((resolve) => {
      saveInFlightResolve = resolve;
    });

    const env = await bootStaticOffline({
      onLine: true,
      withLocks: true,
      articles: [{ id: 'race-save-1', saved: false }],
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          articleId: string;
          type: string;
        };
        seenTypes.push(`${body.articleId}:${body.type}`);
        if (body.type === 'save') {
          saveInFlightResolve();
          return new Promise<Response>((resolve) => {
            releaseSave503 = resolve;
          });
        }
        return Response.json({ ok: true }, { status: 200 });
      },
    });

    // Click Save -> queues save under lock, releases lock, then enters replayOutboxDirectly under lock
    const saveButton = env.document.querySelector(
      'article[data-article-id="race-save-1"] button[data-action="save"]',
    ) as HTMLButtonElement;
    expect(saveButton?.textContent).toBe('Save');
    saveButton.dispatchEvent(new env.OfflineEvent('click', { bubbles: true }));
    await saveInFlight;
    await new Promise((resolve) => setTimeout(resolve, 10));

    // While Save's HTTP 503 replay holds feed-me-maybe-outbox:admin, re-rendered button now reads "Unsave" -> user clicks Unsave
    const unsaveButton = env.document.querySelector(
      'article[data-article-id="race-save-1"] button[data-action="save"]',
    ) as HTMLButtonElement;
    expect(unsaveButton?.textContent).toBe('Unsave');
    unsaveButton.dispatchEvent(
      new env.OfflineEvent('click', { bubbles: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Unsave's queueOfflineAction is waiting on withOutboxLock while Save replay holds the lock
    expect(env.lockEvents).toContain('wait:feed-me-maybe-outbox:admin');
    expect([...env.outboxStore.values()].map((item) => item.type)).toEqual([
      'save',
    ]);

    // Release the failing HTTP 503 response for Save
    releaseSave503(new Response('Service Unavailable', { status: 503 }));
    await env.flush();
    await env.flush();

    // Save never resurrected: Unsave ran after Save's 503 writeback settled, superseded Save, released lock, and replayed Unsave 200!
    expect([...env.outboxStore.values()]).toEqual([]);
    expect(seenTypes).toEqual(['race-save-1:save', 'race-save-1:unsave']);
    expect(env.articleStore.get('admin\u0000race-save-1')?.saved).toBe(false);

    // 2. Defense-in-depth existence guard: even without navigator.locks, deleting an outbox item mid-503 never resurrects it
    let releaseGuard503!: (res: Response) => void;
    let guardInFlightResolve!: () => void;
    const guardInFlight = new Promise<void>((resolve) => {
      guardInFlightResolve = resolve;
    });
    const noLocksEnv = await bootStaticOffline({
      onLine: true,
      withLocks: false,
      articles: [{ id: 'guard-save-1', saved: false }],
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { type: string };
        if (body.type === 'save') {
          guardInFlightResolve();
          return new Promise<Response>((resolve) => {
            releaseGuard503 = resolve;
          });
        }
        return Response.json({ ok: true }, { status: 200 });
      },
    });
    // Seed a save item and trigger online replay, then simulate cross-tab/SW superseding delete mid-flight
    noLocksEnv.outboxStore.set('midflight-save-id', {
      id: 'midflight-save-id',
      idempotencyKey: 'midflight-save-key',
      scope: 'admin',
      articleId: 'guard-save-1',
      type: 'save',
      dedupeKey: 'guard-save-1:save',
      sequence: 1,
      queuedAt: 1_000,
      retryCount: 0,
      nextAttemptAt: 0,
      state: 'pending',
    });
    noLocksEnv.setOnline(true);
    await guardInFlight;
    noLocksEnv.outboxStore.delete('midflight-save-id');
    releaseGuard503(new Response('Service Unavailable', { status: 503 }));
    await noLocksEnv.flush();
    expect([...noLocksEnv.outboxStore.values()]).toEqual([]);

    // 3. Offline multi-domain compaction parity in static/offline.js across pre-queued app mutations and fallback actions
    const recoveryEnv = await bootStaticOffline({
      pathname: '/recovery',
      onLine: false,
      withLocks: true,
      articles: [
        {
          id: 'off-rejected-restore',
          hidden: true,
          rejected: true,
          thumbs_down: true,
          thumbs_up: false,
        },
        {
          id: 'off-open-restore',
          read: true,
          hidden: true,
          hide_on_open: true,
          hide_reason: 'manual_hide',
        },
      ],
      initialOutbox: [
        {
          id: 'pre-thumbs-down',
          idempotencyKey: 'pre-td-key',
          scope: 'admin',
          articleId: 'off-rejected-restore',
          type: 'thumbs_down',
          dedupeKey: 'off-rejected-restore:hide',
          sequence: 1,
          queuedAt: 1_000,
          retryCount: 0,
          nextAttemptAt: 0,
          state: 'pending',
        },
        {
          id: 'pre-open',
          idempotencyKey: 'pre-open-key',
          scope: 'admin',
          articleId: 'off-open-restore',
          type: 'open',
          dedupeKey: 'off-open-restore:open',
          hideOnOpen: true,
          sequence: 2,
          queuedAt: 1_010,
          retryCount: 0,
          nextAttemptAt: 0,
          state: 'pending',
        },
      ],
      fetchImpl: async () => new Response(null, { status: 503 }),
    });

    // Click Restore on [thumbs_down] -> rewrites to [unthumbs_up, restore]
    const restoreRejectedBtn = recoveryEnv.document.querySelector(
      'article[data-article-id="off-rejected-restore"] button[data-action="hide"]',
    ) as HTMLButtonElement;
    expect(restoreRejectedBtn?.textContent).toBe('Restore');
    restoreRejectedBtn.dispatchEvent(
      new recoveryEnv.OfflineEvent('click', { bubbles: true }),
    );
    await recoveryEnv.flush();

    // Click Restore on [open(hideOnOpen: true)] -> rewrites open to hideOnOpen=false and keeps [open, restore]
    const restoreOpenBtn = recoveryEnv.document.querySelector(
      'article[data-article-id="off-open-restore"] button[data-action="hide"]',
    ) as HTMLButtonElement;
    expect(restoreOpenBtn?.textContent).toBe('Restore');
    restoreOpenBtn.dispatchEvent(
      new recoveryEnv.OfflineEvent('click', { bubbles: true }),
    );
    await recoveryEnv.flush();

    const recoverySummary = [...recoveryEnv.outboxStore.values()]
      .sort((a, b) => Number(a.sequence) - Number(b.sequence))
      .map((item) => ({
        pair: `${item.articleId}:${item.type}`,
        hideOnOpen: item.hideOnOpen,
      }));
    expect(recoverySummary).toEqual([
      { pair: 'off-rejected-restore:unthumbs_up', hideOnOpen: undefined },
      { pair: 'off-open-restore:open', hideOnOpen: false },
      { pair: 'off-rejected-restore:restore', hideOnOpen: undefined },
      { pair: 'off-open-restore:restore', hideOnOpen: undefined },
    ]);

    // Verify [unread, read] and [boost, hide] stay in sequence in static/offline.js
    const libraryEnv = await bootStaticOffline({
      pathname: '/',
      onLine: false,
      withLocks: true,
      articles: [
        {
          id: 'off-unread-read',
          read: true,
          hidden: false,
        },
        {
          id: 'off-boost-hide',
          read: true,
          hidden: false,
          thumbs_up: true,
          boosted: true,
        },
      ],
      initialOutbox: [
        {
          id: 'pre-boost',
          idempotencyKey: 'pre-boost-key',
          scope: 'admin',
          articleId: 'off-boost-hide',
          type: 'boost',
          dedupeKey: 'off-boost-hide:thumbs_up',
          sequence: 1,
          queuedAt: 1_000,
          retryCount: 0,
          nextAttemptAt: 0,
          state: 'pending',
        },
      ],
      fetchImpl: async () => new Response(null, { status: 503 }),
    });

    // Click Mark unread -> then click Mark read -> keeps [unread, read] in sequence
    const markUnreadBtn = libraryEnv.document.querySelector(
      'article[data-article-id="off-unread-read"] button[data-action="read"]',
    ) as HTMLButtonElement;
    expect(markUnreadBtn?.textContent).toBe('Mark unread');
    markUnreadBtn.dispatchEvent(
      new libraryEnv.OfflineEvent('click', { bubbles: true }),
    );
    await libraryEnv.flush();

    const markReadBtn = libraryEnv.document.querySelector(
      'article[data-article-id="off-unread-read"] button[data-action="read"]',
    ) as HTMLButtonElement;
    expect(markReadBtn?.textContent).toBe('Mark read');
    markReadBtn.dispatchEvent(
      new libraryEnv.OfflineEvent('click', { bubbles: true }),
    );
    await libraryEnv.flush();

    const hideBoostedBtn = libraryEnv.document.querySelector(
      'article[data-article-id="off-boost-hide"] button[data-action="hide"]',
    ) as HTMLButtonElement;
    expect(hideBoostedBtn?.textContent).toBe('Hide');
    hideBoostedBtn.dispatchEvent(
      new libraryEnv.OfflineEvent('click', { bubbles: true }),
    );
    await libraryEnv.flush();

    expect(
      [...libraryEnv.outboxStore.values()]
        .sort((a, b) => Number(a.sequence) - Number(b.sequence))
        .map((item) => `${item.articleId}:${item.type}`),
    ).toEqual([
      'off-boost-hide:boost',
      'off-unread-read:unread',
      'off-unread-read:read',
      'off-boost-hide:hide',
    ]);
  });

  it('closes activeDatabase on onversionchange/onclose, times out blocked openDatabase, and releases withOutboxLock on tx.onabort and synchronous InvalidStateError in static/offline.js', async () => {
    const offlineHtml = fs.readFileSync(
      path.join(repoRoot, 'static/offline.html'),
      'utf8',
    );
    const offlineScript = fs.readFileSync(
      path.join(repoRoot, 'static/offline.js'),
      'utf8',
    );

    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    try {
      const bootResilienceEnv = async (options?: {
        blockInitialOpen?: boolean;
        onLine?: boolean;
        abortNextWriteTx?: boolean;
        throwInvalidStateOnNextWriteTx?: boolean;
      }) => {
        const parsed = parseHTML(offlineHtml);
        const {
          document: offlineDoc,
          Event: OfflineEvent,
          Element: OfflineElement,
          HTMLElement: OfflineHTMLElement,
          HTMLAnchorElement: OfflineHTMLAnchorElement,
          HTMLInputElement: OfflineHTMLInputElement,
          Node: OfflineNode,
        } = parsed;

        class DomParserShim {
          parseFromString(markup: string) {
            return parseHTML(
              `<!doctype html><html><body>${markup}</body></html>`,
            ).document;
          }
        }

        const metaStore = new Map<string, Record<string, unknown>>([
          ['active-scope', { key: 'active-scope', value: 'admin' }],
        ]);
        const articleStore = new Map<string, Record<string, unknown>>([
          [
            'admin\u0000resilience-1',
            {
              key: 'admin\u0000resilience-1',
              id: 'resilience-1',
              scope: 'admin',
              cacheVersion: 'v1',
              cachedAt: 1_000,
              updatedAt: 1_000,
              url: 'https://example.com/resilience-1',
              title: 'Resilience Story',
              summary: 'Summary',
              content: '<p>Body</p>',
              read: false,
              saved: false,
              hidden: false,
              thumbs_down: false,
            },
          ],
        ]);
        const outboxStore = new Map<string, Record<string, unknown>>();
        const stores: Record<string, Map<string, Record<string, unknown>>> = {
          meta: metaStore,
          articles: articleStore,
          digests: new Map(),
          outbox: outboxStore,
        };
        const keyPaths: Record<string, string> = {
          meta: 'key',
          articles: 'key',
          digests: 'key',
          outbox: 'id',
        };

        let abortNextWriteTx = Boolean(options?.abortNextWriteTx);
        let throwInvalidStateOnNextWriteTx = Boolean(
          options?.throwInvalidStateOnNextWriteTx,
        );

        const openedDatabases: Array<{
          objectStoreNames: { contains: () => boolean };
          onversionchange: (() => void) | null;
          onclose: (() => void) | null;
          close: Mock;
          transaction: (
            storeNames: string | string[],
            mode?: string,
          ) => Record<string, unknown>;
        }> = [];
        const openRequests: Array<Record<string, unknown>> = [];

        function makeIdbRequest<T>(
          computeResult: () => T,
          trackPending: () => () => void,
        ) {
          const done = trackPending();
          let onsuccessHandler: (() => void) | undefined;
          const result = computeResult();
          const req = {
            result,
            get onsuccess() {
              return onsuccessHandler;
            },
            set onsuccess(fn: (() => void) | undefined) {
              onsuccessHandler = fn;
              if (typeof fn === 'function') {
                queueMicrotask(() => {
                  fn();
                  done();
                });
              } else {
                done();
              }
            },
          };
          queueMicrotask(() => {
            if (!onsuccessHandler) done();
          });
          return req;
        }

        const createDbHandle = () => {
          const db = {
            objectStoreNames: { contains: () => true },
            onversionchange: null as (() => void) | null,
            onclose: null as (() => void) | null,
            close: vi.fn(),
            transaction: (
              _storeNames: string | string[],
              mode = 'readonly',
            ) => {
              if (mode === 'readwrite' && throwInvalidStateOnNextWriteTx) {
                throwInvalidStateOnNextWriteTx = false;
                const err = new Error('Connection is closing');
                err.name = 'InvalidStateError';
                throw err;
              }
              if (mode === 'readwrite' && abortNextWriteTx) {
                abortNextWriteTx = false;
                const tx: Record<string, unknown> = {
                  error: new Error('Transaction aborted by browser'),
                  oncomplete: null,
                  onerror: null,
                  onabort: null,
                  objectStore: () => ({
                    get: () => ({ result: undefined, onsuccess: null }),
                    getAll: () => ({ result: [], onsuccess: null }),
                    put: () => ({ result: undefined, onsuccess: null }),
                    delete: () => ({ result: undefined, onsuccess: null }),
                  }),
                };
                queueMicrotask(() => {
                  (tx.onabort as (() => void) | null)?.();
                });
                return tx;
              }

              let pending = 0;
              let finished = false;
              const tx: Record<string, unknown> = {};
              const maybeComplete = () => {
                if (finished || pending > 0) return;
                finished = true;
                queueMicrotask(() => {
                  if (typeof tx.oncomplete === 'function') tx.oncomplete();
                });
              };
              const trackPending = () => {
                pending += 1;
                let released = false;
                return () => {
                  if (released) return;
                  released = true;
                  pending -= 1;
                  maybeComplete();
                };
              };
              tx.objectStore = (name: string) => {
                const store = stores[name]!;
                const keyPath = keyPaths[name]!;
                return {
                  get: (key: string) =>
                    makeIdbRequest(() => store.get(key), trackPending),
                  getAll: () =>
                    makeIdbRequest(
                      () => Array.from(store.values()),
                      trackPending,
                    ),
                  put: (value: Record<string, unknown>) => {
                    store.set(String(value[keyPath]), value);
                    return makeIdbRequest(() => value[keyPath], trackPending);
                  },
                  delete: (key: string) => {
                    store.delete(key);
                    return makeIdbRequest(() => undefined, trackPending);
                  },
                };
              };
              queueMicrotask(maybeComplete);
              return tx;
            },
          };
          openedDatabases.push(db);
          return db;
        };

        const fakeIndexedDB = {
          open: vi.fn(() => {
            const db = createDbHandle();
            const req: Record<string, unknown> = {
              result: db,
              onupgradeneeded: null,
              onsuccess: null,
              onerror: null,
              onblocked: null,
            };
            openRequests.push(req);
            if (options?.blockInitialOpen && openRequests.length === 1) {
              queueMicrotask(() => {
                (req.onblocked as (() => void) | null)?.();
              });
            } else {
              queueMicrotask(() => {
                (req.onsuccess as (() => void) | null)?.();
              });
            }
            return req;
          }),
        };

        const lockEvents: string[] = [];
        const lockTailByName = new Map<string, Promise<void>>();
        const fakeLocks = {
          request: async <T>(
            name: string,
            fn: () => Promise<T>,
          ): Promise<T> => {
            const prior = lockTailByName.get(name) ?? Promise.resolve();
            let release!: () => void;
            const gate = new Promise<void>((resolve) => {
              release = resolve;
            });
            const nextTail = prior.then(() => gate);
            lockTailByName.set(name, nextTail);
            await prior;
            lockEvents.push(`acquire:${name}`);
            try {
              return await fn();
            } finally {
              lockEvents.push(`release:${name}`);
              release();
              if (lockTailByName.get(name) === nextTail) {
                lockTailByName.delete(name);
              }
            }
          },
        };

        const listeners = new Map<string, Array<() => void>>();
        const fakeNavigator: Record<string, unknown> & { onLine: boolean } = {
          onLine: options?.onLine ?? false,
          locks: fakeLocks,
        };
        const baseOrigin = 'https://reader.example.com';
        const fakeLocation = {
          pathname: '/',
          search: '',
          hash: '',
          origin: baseOrigin,
          reload: () => undefined,
        };
        const SafeURL = class extends URL {
          constructor(input: string | URL, base?: string | URL) {
            super(input, base ?? baseOrigin);
          }
        };
        const fakeWindow = {
          location: fakeLocation,
          addEventListener: (type: string, cb: () => void) => {
            const list = listeners.get(type) ?? [];
            list.push(cb);
            listeners.set(type, list);
          },
          dispatch(type: string) {
            for (const cb of listeners.get(type) ?? []) cb();
          },
        };

        const runScript = new Function(
          'window',
          'document',
          'location',
          'navigator',
          'indexedDB',
          'Element',
          'HTMLElement',
          'HTMLAnchorElement',
          'HTMLInputElement',
          'Node',
          'DOMParser',
          'URL',
          'URLSearchParams',
          'fetch',
          'AbortSignal',
          offlineScript,
        );

        runScript(
          fakeWindow,
          offlineDoc,
          fakeLocation,
          fakeNavigator,
          fakeIndexedDB,
          OfflineElement,
          OfflineHTMLElement,
          OfflineHTMLAnchorElement,
          OfflineHTMLInputElement,
          OfflineNode,
          DomParserShim,
          SafeURL,
          URLSearchParams,
          async () => Response.json({ ok: true }, { status: 200 }),
          AbortSignal,
        );

        const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
        if (!options?.blockInitialOpen) {
          await flush();
        }

        return {
          document: offlineDoc,
          OfflineEvent,
          outboxStore,
          lockEvents,
          openedDatabases,
          openRequests,
          openSpy: fakeIndexedDB.open,
          flush,
          setOnline(online: boolean) {
            fakeNavigator.onLine = online;
            fakeWindow.dispatch(online ? 'online' : 'offline');
          },
        };
      };

      // 1. onversionchange and onclose close/clear activeDatabase so reconnect reopens a fresh handle
      const lifecycleEnv = await bootResilienceEnv({ onLine: false });
      expect(lifecycleEnv.openSpy).toHaveBeenCalledTimes(1);
      const firstDb = lifecycleEnv.openedDatabases[0]!;
      expect(typeof firstDb.onversionchange).toBe('function');
      expect(typeof firstDb.onclose).toBe('function');

      firstDb.onversionchange?.();
      expect(firstDb.close).toHaveBeenCalledOnce();

      lifecycleEnv.setOnline(true);
      await lifecycleEnv.flush();
      expect(lifecycleEnv.openSpy).toHaveBeenCalledTimes(2);

      const secondDb = lifecycleEnv.openedDatabases[1]!;
      secondDb.onclose?.();
      lifecycleEnv.setOnline(true);
      await lifecycleEnv.flush();
      expect(lifecycleEnv.openSpy).toHaveBeenCalledTimes(3);

      // 2. tx.onabort inside withOutboxLock settles the lock and allows subsequent actions to proceed
      const abortEnv = await bootResilienceEnv({
        onLine: false,
        abortNextWriteTx: true,
      });
      const abortSaveBtn = abortEnv.document.querySelector(
        'article[data-article-id="resilience-1"] button[data-action="save"]',
      ) as HTMLButtonElement;
      abortSaveBtn.dispatchEvent(
        new abortEnv.OfflineEvent('click', { bubbles: true }),
      );
      await abortEnv.flush();

      expect(abortEnv.lockEvents).toEqual([
        'acquire:feed-me-maybe-outbox:admin',
        'release:feed-me-maybe-outbox:admin',
      ]);
      expect(abortEnv.outboxStore.size).toBe(0);

      // Clicking Save again succeeds cleanly because the Web Lock was released
      abortSaveBtn.dispatchEvent(
        new abortEnv.OfflineEvent('click', { bubbles: true }),
      );
      await abortEnv.flush();
      expect(abortEnv.lockEvents).toEqual([
        'acquire:feed-me-maybe-outbox:admin',
        'release:feed-me-maybe-outbox:admin',
        'acquire:feed-me-maybe-outbox:admin',
        'release:feed-me-maybe-outbox:admin',
      ]);
      expect(abortEnv.outboxStore.size).toBe(1);

      // 3. Synchronous InvalidStateError from database.transaction(...) inside withOutboxLock releases the lock and resets activeDatabase
      const invalidStateEnv = await bootResilienceEnv({
        onLine: false,
        throwInvalidStateOnNextWriteTx: true,
      });
      const invalidSaveBtn = invalidStateEnv.document.querySelector(
        'article[data-article-id="resilience-1"] button[data-action="save"]',
      ) as HTMLButtonElement;
      invalidSaveBtn.dispatchEvent(
        new invalidStateEnv.OfflineEvent('click', { bubbles: true }),
      );
      await invalidStateEnv.flush();

      expect(invalidStateEnv.lockEvents).toEqual([
        'acquire:feed-me-maybe-outbox:admin',
        'release:feed-me-maybe-outbox:admin',
      ]);
      expect(invalidStateEnv.openedDatabases[0]?.close).toHaveBeenCalledOnce();

      // Reconnecting opens a fresh database handle because activeDatabase was cleared
      invalidStateEnv.setOnline(true);
      await invalidStateEnv.flush();
      expect(invalidStateEnv.openSpy).toHaveBeenCalledTimes(2);

      // 4. request.onblocked times out cleanly instead of hanging forever, and late onsuccess closes the orphaned handle
      vi.useFakeTimers();
      try {
        const blockedEnv = await bootResilienceEnv({
          blockInitialOpen: true,
          onLine: false,
        });
        await vi.advanceTimersByTimeAsync(5_000);
        const statusEl = blockedEnv.document.getElementById('status');
        expect(statusEl?.textContent).toMatch(
          /offline library could not be opened/i,
        );

        // Late onsuccess after timeout must close the orphaned handle immediately
        const blockedReq = blockedEnv.openRequests[0]!;
        (blockedReq.onsuccess as (() => void) | null)?.();
        expect(blockedEnv.openedDatabases[0]?.close).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
