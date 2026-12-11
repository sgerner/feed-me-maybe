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
import RecoveryPageComponent from './+page.svelte';

vi.mock('$app/navigation', () => ({
  beforeNavigate: (cb: (nav: { to?: { url: URL } | null }) => void) => {
    globalThis.__recoveryPageTestMocks?.beforeNavigateCallbacks?.push(cb);
  },
  goto: (...args: unknown[]) =>
    globalThis.__recoveryPageTestMocks?.goto(...args),
  invalidate: (...args: unknown[]) =>
    globalThis.__recoveryPageTestMocks?.invalidate(...args),
  refreshAll: (...args: unknown[]) =>
    globalThis.__recoveryPageTestMocks?.refreshAll(...args),
}));

vi.mock('$app/state', () => ({
  page: {
    get url() {
      return globalThis.__recoveryPageTestMocks!.page.url;
    },
    get data() {
      return globalThis.__recoveryPageTestMocks!.page.data;
    },
  },
}));

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: (...args: unknown[]) =>
    globalThis.__recoveryPageTestMocks?.addToast(...args),
}));

vi.mock('#lib/client/auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/client/auth.ts')>();
  return {
    ...actual,
    redirectToLoginOnUnauthorized: (...args: unknown[]) =>
      globalThis.__recoveryPageTestMocks?.redirectToLoginOnUnauthorized(
        ...args,
      ),
  };
});

vi.mock('#lib/client/csrf.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/client/csrf.ts')>();
  return {
    ...actual,
    fetchWithCsrf: (
      input: RequestInfo | URL,
      init?: Parameters<typeof actual.fetchWithCsrf>[1],
      fetchImpl?: typeof fetch,
    ) => {
      if (fetchImpl) {
        return actual.fetchWithCsrf(input, init, fetchImpl);
      }
      return globalThis.__recoveryPageTestMocks?.fetchWithCsrf(
        String(input),
        init,
      );
    },
  };
});

vi.mock('#lib/client/watermark-sync.ts', () => ({
  getStoredStateAnchorHeader: async () => ({}),
  hasMutationWatermarkPayload: () => false,
  extractMutationWatermarkMetadata: () => ({}),
  recordMutationWatermarkAndRefreshIfRolledBack: async () => {},
}));

vi.mock('#lib/utils/focus.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/utils/focus.ts')>();
  return {
    ...actual,
    focusElement: (...args: Parameters<typeof actual.focusElement>) =>
      globalThis.__recoveryPageTestMocks?.focusElement
        ? globalThis.__recoveryPageTestMocks.focusElement(...args)
        : actual.focusElement(...args),
  };
});

const memory = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>();
  const meta = new Map<string, string | number>();
  const keyFor = (record: unknown) => {
    const value = record as { key?: string; id?: string };
    return value.key ?? value.id ?? '';
  };

  for (const name of ['articles', 'digests', 'outbox']) {
    stores.set(name, new Map());
  }

  return {
    stores,
    meta,
    reset() {
      for (const records of stores.values()) records.clear();
      meta.clear();
    },
    normalizeOfflineScope: (scope: string) => scope.trim(),
    scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
    async getAllRecords(name: string) {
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
      for (const records of stores.values()) records.clear();
      meta.clear();
    },
    async putRecords(name: string, records: unknown[]) {
      const store = stores.get(name)!;
      for (const record of records) store.set(keyFor(record), record);
    },
    async putRecord(name: string, record: unknown) {
      stores.get(name)!.set(keyFor(record), record);
    },
    async deleteRecord(name: string, key: string) {
      stores.get(name)!.delete(key);
    },
    async replaceRecords(name: string, records: unknown[], removed: string[]) {
      const store = stores.get(name)!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(record), record);
    },
    async commitOutboxBatch(
      records: unknown[],
      removed: string[],
      sequenceKey: string,
      nextSequence: number,
    ) {
      const store = stores.get('outbox')!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(record), record);
      meta.set(sequenceKey, nextSequence);
    },
    async settleOutboxReplay(
      updated: Array<{ id: string }>,
      removedIds: string[],
    ) {
      const store = stores.get('outbox')!;
      for (const id of removedIds) store.delete(id);
      for (const mutation of updated) {
        if (store.has(mutation.id)) store.set(mutation.id, mutation);
      }
    },
  };
});

vi.mock('#lib/offline/db.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/db.ts')>();
  return Object.assign(memory, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});

import {
  activateOfflineUser,
  applyMutationsToCachedArticles,
  cacheArticles,
  enqueueOfflineMutations,
  getCachedArticles,
  installOfflineSync,
  reconcileArticlesWithOfflineState,
  resolveOfflineHideReason,
} from '#lib/offline/index.ts';
import type { OfflineMutation } from '#lib/offline/types.ts';
import { cacheOfflineSnapshot } from '#lib/offline/store.ts';
import * as recoveryClient from '#lib/client/recovery.ts';
import * as focusUtils from '#lib/utils/focus.ts';
import * as readerQueue from '#lib/reader-queue.ts';
import * as articleLinks from '#lib/utils/article-links.ts';
import * as keyboardShortcuts from '#lib/utils/keyboard-shortcuts.ts';
import { clearSessionExpired, markSessionExpired } from '#lib/client/auth.ts';
import {
  OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
  OFFLINE_SYNC_RECONCILED_EVENT,
} from '#lib/client/triage.ts';
import { OFFLINE_OUTBOX_CHANGED_EVENT } from '#lib/offline/outbox.ts';
import { getServerStateWatermark } from '#lib/offline/index.ts';

type ToastAction = {
  label: string;
  run: () => void | Promise<void>;
};

type ToastCall = {
  message: string;
  type?: string;
  durationMs?: number;
  action?: ToastAction;
};

type RecoveryPageMocks = {
  fetchWithCsrf: ReturnType<
    typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>
  >;
  addToast: Mock<(...args: any[]) => any>;
  goto: Mock<(...args: any[]) => any>;
  invalidate: Mock<(...args: any[]) => any>;
  refreshAll: Mock<(...args: any[]) => any>;
  beforeNavigateCallbacks?: Array<(nav: { to?: { url: URL } | null }) => void>;
  redirectToLoginOnUnauthorized: Mock<(...args: any[]) => any>;
  page: {
    url: URL;
    data: {
      userId: string;
      feeds: Array<{
        id: string;
        title: string;
        category: string;
        enabled: boolean;
      }>;
      offlineFallback?: boolean;
    };
  };
  offline: {
    applyMutationsToCachedArticles: typeof applyMutationsToCachedArticles;
    cacheArticles: typeof cacheArticles;
    enqueueOfflineMutations: typeof enqueueOfflineMutations;
    getCachedArticles: typeof getCachedArticles;
    reconcileArticlesWithOfflineState: typeof reconcileArticlesWithOfflineState;
    resolveOfflineHideReason: typeof resolveOfflineHideReason;
  };
  recoveryClient: typeof recoveryClient;
  focusUtils: typeof focusUtils;
  focusElement?: typeof focusUtils.focusElement;
  readerQueue: typeof readerQueue;
  articleLinks: typeof articleLinks;
  keyboardShortcuts: typeof keyboardShortcuts;
};

declare global {
  var __recoveryPageTestMocks: RecoveryPageMocks | undefined;
}

const svelteClient = { flushSync, mount, unmount, tick };

function createDomEnvironment() {
  const dom = parseHTML(
    '<!doctype html><html><head></head><body><div id="app"></div></body></html>',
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

  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };

  dom.HTMLElement.prototype.focus = function (this: HTMLElement) {
    const isDisabled =
      (this as unknown as { disabled?: boolean }).disabled === true ||
      this.hasAttribute('disabled');
    if (isDisabled || !this.isConnected) return;
    setActiveElement(this);
  };

  dom.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (activeEl === this) {
      setActiveElement(dom.document.body);
    }
  };

  const selectProto = Object.getPrototypeOf(
    dom.document.createElement('select'),
  ) as object;
  const selectValues = new WeakMap<object, string>();
  Object.defineProperty(selectProto, 'value', {
    get(this: HTMLSelectElement) {
      if (selectValues.has(this)) return selectValues.get(this)!;
      const firstOpt = this.querySelector('option');
      return firstOpt?.getAttribute('value') ?? '';
    },
    set(this: HTMLSelectElement, next: unknown) {
      const str = next == null ? '' : String(next);
      selectValues.set(this, str);
    },
    configurable: true,
  });

  const optionProto = Object.getPrototypeOf(
    dom.document.createElement('option'),
  ) as object;
  if (!Object.getOwnPropertyDescriptor(optionProto, 'value')?.set) {
    Object.defineProperty(optionProto, 'value', {
      get(this: HTMLOptionElement) {
        return this.getAttribute('value') ?? this.textContent ?? '';
      },
      set(this: HTMLOptionElement, next: unknown) {
        this.setAttribute('value', next == null ? '' : String(next));
      },
      configurable: true,
    });
  }

  const toggleCheckbox = (el: HTMLElement) => {
    const input = el as unknown as HTMLInputElement;
    input.checked = !input.checked;
    input.dispatchEvent(
      new dom.Event('change', { bubbles: true, cancelable: true }),
    );
  };

  dom.HTMLElement.prototype.click = function (this: HTMLElement) {
    const isDisabled =
      (this as unknown as { disabled?: boolean }).disabled === true ||
      this.hasAttribute('disabled');
    if (isDisabled || !this.isConnected) return;

    if (
      this.tagName.toUpperCase() === 'INPUT' &&
      (this.getAttribute('type') ?? '').toLowerCase() === 'checkbox'
    ) {
      toggleCheckbox(this);
    }

    const clickEvent = new dom.Event('click', {
      bubbles: true,
      cancelable: true,
    }) as MouseEvent;
    Object.assign(clickEvent, { button: 0 });
    this.dispatchEvent(clickEvent);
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

  return dom;
}

const sessionStorageMap = new Map<string, string>();
const stubSessionStorage: Storage = {
  get length() {
    return sessionStorageMap.size;
  },
  clear() {
    sessionStorageMap.clear();
  },
  getItem(key: string) {
    return sessionStorageMap.has(key) ? sessionStorageMap.get(key)! : null;
  },
  key(index: number) {
    return Array.from(sessionStorageMap.keys())[index] ?? null;
  },
  removeItem(key: string) {
    sessionStorageMap.delete(key);
  },
  setItem(key: string, value: string) {
    sessionStorageMap.set(key, String(value));
  },
};

function stubDomGlobals(dom: ReturnType<typeof parseHTML>) {
  class StubMediaElement {}
  sessionStorageMap.clear();
  Object.assign(dom.window, { sessionStorage: stubSessionStorage });
  const globalsToStub: Record<string, unknown> = {
    window: dom.window,
    document: dom.document,
    sessionStorage: stubSessionStorage,
    navigator: { userAgent: 'node', onLine: true },
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      globalThis.__recoveryPageTestMocks!.fetchWithCsrf(String(input), init),
    HTMLElement: dom.HTMLElement,
    HTMLButtonElement: dom.HTMLButtonElement ?? dom.HTMLElement,
    HTMLHeadingElement: dom.HTMLHeadingElement ?? dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement ?? dom.HTMLElement,
    HTMLMediaElement:
      (dom as unknown as { HTMLMediaElement?: unknown }).HTMLMediaElement ??
      StubMediaElement,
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
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  };

  for (const [key, value] of Object.entries(globalsToStub)) {
    vi.stubGlobal(key, value);
  }
}

function makeRecoveryArticle(
  index: number,
  now = 1_700_000_000_000,
): recoveryClient.RecoveryArticle {
  const id = `rec-${String(index).padStart(3, '0')}`;
  const isPref = index % 2 === 0;
  return {
    id,
    feedId: 'feed-alpha',
    feedTitle: 'Alpha Tech',
    title: `Recovery Story ${index}`,
    url: `https://alpha.example.com/${id}`,
    read: false,
    saved: false,
    hidden: true,
    rejected: false,
    thumbsUp: false,
    thumbsDown: false,
    hideReason: isPref ? 'preference_model' : 'manual_hide',
    stateChangedAt: now - index * 100,
  };
}

async function flushUi() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  svelteClient.flushSync?.();
}

describe('/recovery +page.svelte restores beyond the 100-item cached slice', () => {
  let dom: ReturnType<typeof parseHTML>;
  let mountedInstance: Record<string, unknown> | null = null;
  let mocks: RecoveryPageMocks;
  let toastCalls: ToastCall[];

  beforeAll(() => {
    dom = createDomEnvironment();
    stubDomGlobals(dom);
  });

  beforeEach(() => {
    memory.reset();
    sessionStorageMap.clear();
    stubDomGlobals(dom);
    const target = dom.document.getElementById('app')!;
    target.innerHTML = '';
    toastCalls = [];

    mocks = {
      fetchWithCsrf: vi.fn(),
      addToast: vi.fn(
        (
          message: string,
          type?: string,
          durationMs?: number,
          action?: ToastAction,
        ) => {
          toastCalls.push({ message, type, durationMs, action });
        },
      ),
      goto: vi.fn(async () => undefined),
      invalidate: vi.fn(async () => undefined),
      refreshAll: vi.fn(async () => undefined),
      redirectToLoginOnUnauthorized: vi.fn(() => false),
      page: {
        url: new URL('http://localhost/recovery'),
        data: {
          userId: 'reader',
          feeds: [
            {
              id: 'feed-alpha',
              title: 'Alpha Tech',
              category: 'Systems',
              enabled: true,
            },
          ],
        },
      },
      offline: {
        applyMutationsToCachedArticles,
        cacheArticles,
        enqueueOfflineMutations,
        getCachedArticles,
        reconcileArticlesWithOfflineState,
        resolveOfflineHideReason,
      },
      recoveryClient,
      focusUtils,
      readerQueue,
      articleLinks,
      keyboardShortcuts,
    };
    globalThis.__recoveryPageTestMocks = mocks;
  });

  afterEach(async () => {
    if (mountedInstance) {
      await svelteClient.unmount(mountedInstance);
      mountedInstance = null;
    }
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('pages beyond the 100-item cached slice with includeCounts=0 and supports single, cross-boundary batch, and Undo restores across all 3 pages', async () => {
    const allItems = Array.from({ length: 120 }, (_, i) =>
      makeRecoveryArticle(i),
    );
    // Seed offline snapshot with 150 unread feed items + 100 cached recovery items (rec-000..rec-099)
    await cacheOfflineSnapshot('reader', {
      articles: Array.from({ length: 150 }, (_, i) => ({
        id: `feed-${String(i).padStart(3, '0')}`,
        url: `https://alpha.example.com/feed-${i}`,
        title: `Unread Feed ${i}`,
        content: `<p>Feed body ${i}</p>`,
        read: false,
        saved: false,
        hidden: false,
        offline_rank_score: 500 - i,
      })),
      savedArticles: [],
      recoveryArticles: allItems.slice(0, 100).map((item) => ({
        ...recoveryClient.toOfflineCacheArticle(item),
        content: `<p>Cached recovery body ${item.id}</p>`,
      })),
    });

    const restoredIds = new Set<string>();
    let lastOperationIds: string[] = [];

    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url.startsWith('/api/article-state/recovery')) {
          const parsed = new URL(url, 'http://localhost');
          const cursor = parsed.searchParams.get('cursor');
          const includeCounts =
            parsed.searchParams.get('includeCounts') !== '0';
          const active = allItems.filter((item) => !restoredIds.has(item.id));
          let startIdx = 0;
          if (cursor === 'cur-page-1') {
            startIdx = active.findIndex((item) => item.id >= 'rec-050');
          } else if (cursor === 'cur-page-2') {
            startIdx = active.findIndex((item) => item.id >= 'rec-100');
          }
          const slice =
            startIdx === -1 ? [] : active.slice(startIdx, startIdx + 50);
          const nextCursor =
            !cursor && active.length > 50
              ? 'cur-page-1'
              : cursor === 'cur-page-1' && active.length > startIdx + 50
                ? 'cur-page-2'
                : null;
          return Response.json({
            articles: slice,
            nextCursor,
            ...(includeCounts
              ? {
                  reasonCounts: {
                    actionable: active.length,
                    all: active.length,
                    preference_model: active.filter(
                      (a) => a.hideReason === 'preference_model',
                    ).length,
                    manual_hide: active.filter(
                      (a) => a.hideReason === 'manual_hide',
                    ).length,
                    rejected: 0,
                    hide_on_open: 0,
                  },
                  feeds: [
                    {
                      id: 'feed-alpha',
                      title: 'Alpha Tech',
                      enabled: true,
                      count: active.length,
                    },
                  ],
                }
              : {}),
          });
        }
        if (url === '/api/article-state' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as {
            articleIds: string[];
            action: string;
          };
          lastOperationIds = body.articleIds;
          for (const id of body.articleIds) restoredIds.add(id);
          return Response.json({
            operationId: `op-${body.articleIds.join(',')}`,
            changes: body.articleIds.map((articleId) => ({
              articleId,
              changed: true,
            })),
          });
        }
        if (url === '/api/article-state/undo' && init?.method === 'POST') {
          for (const id of lastOperationIds) restoredIds.delete(id);
          return Response.json({
            restoredArticleIds: lastOperationIds,
            conflicts: [],
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const target = dom.document.getElementById('app')!;
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    expect(target.querySelectorAll('article')).toHaveLength(50);

    // Click Load more twice to append page 2 (51..100) and page 3 (101..120, beyond the 100-item cached slice)
    const findLoadMoreButton = () =>
      Array.from(target.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('Load more'),
      ) as HTMLButtonElement | undefined;

    findLoadMoreButton()!.click();
    await flushUi();
    expect(target.querySelectorAll('article')).toHaveLength(100);

    findLoadMoreButton()!.click();
    await flushUi();
    expect(target.querySelectorAll('article')).toHaveLength(120);
    expect(findLoadMoreButton()).toBeUndefined();

    // Verify append requests sent includeCounts=0
    const recoveryFetchUrls = mocks.fetchWithCsrf.mock.calls
      .map((call) => String(call[0]))
      .filter((u) => u.startsWith('/api/article-state/recovery'));
    expect(recoveryFetchUrls[1]).toContain('includeCounts=0');
    expect(recoveryFetchUrls[2]).toContain('includeCounts=0');

    // Offline cache quota remains capped at 100 recovery + 150 unread feed items
    const cachedAfterPaging = await getCachedArticles('reader');
    expect(cachedAfterPaging).toHaveLength(250);
    expect(cachedAfterPaging.some((a) => a.id === 'rec-105')).toBe(false);

    // Single restore on page-3 item rec-105 (beyond the 100-item cached slice)
    const singleRestoreBtn = target.querySelector(
      '#restore-rec-105',
    ) as HTMLButtonElement;
    expect(singleRestoreBtn).not.toBeNull();
    singleRestoreBtn.click();
    await flushUi();

    expect(restoredIds.has('rec-105')).toBe(true);
    expect(target.querySelectorAll('article')).toHaveLength(119);
    expect(target.querySelector('#restore-rec-105')).toBeNull();

    // Clicking Undo restores rec-105 AND preserves all 3 loaded pages (120 items, not truncated to 50)
    const singleUndoAction = toastCalls.at(-1)?.action;
    expect(singleUndoAction?.label).toBe('Undo');
    await singleUndoAction!.run();
    await flushUi();

    expect(target.querySelectorAll('article')).toHaveLength(120);
    expect(target.querySelector('#restore-rec-105')).not.toBeNull();

    // Cross-boundary batch selection: cached rec-001 (page 1) + beyond-slice rec-110 & rec-111 (page 3)
    for (const id of ['rec-001', 'rec-110', 'rec-111']) {
      const checkbox = target.querySelector(
        `#select-${id}`,
      ) as HTMLInputElement;
      checkbox.click();
    }
    await flushUi();

    // Sticky mobile batch bar & native Svelte 5 indeterminate checkbox
    const selectAllCheckbox = target.querySelector(
      '#select-all-recovery',
    ) as HTMLInputElement;
    expect(selectAllCheckbox.indeterminate).toBe(true);
    const stickyBar = selectAllCheckbox.closest('div.sticky') as HTMLElement;
    expect(stickyBar?.getAttribute('class')).toContain('-top-3');
    expect(stickyBar?.getAttribute('class')).toContain('z-20');

    const batchRestoreBtn = target.querySelector(
      '#batch-restore-button',
    ) as HTMLButtonElement;
    expect(batchRestoreBtn.textContent).toContain('Restore selected (3)');
    batchRestoreBtn.click();
    await flushUi();

    expect(lastOperationIds).toEqual(['rec-001', 'rec-110', 'rec-111']);
    expect(target.querySelectorAll('article')).toHaveLength(117);

    // Cached rec-001 was updated in IndexedDB without inserting bodyless stubs for rec-110/rec-111
    const cachedAfterBatch = await getCachedArticles('reader');
    expect(cachedAfterBatch.find((a) => a.id === 'rec-001')).toMatchObject({
      hidden: false,
      hide_reason: null,
      content: '<p>Cached recovery body rec-001</p>',
    });
    expect(cachedAfterBatch.some((a) => a.id === 'rec-110')).toBe(false);
    expect(
      cachedAfterBatch.filter((a) => a.id.startsWith('feed-')),
    ).toHaveLength(150);

    // Undo batch restore brings back all 3 items across page 1 and page 3
    await toastCalls.at(-1)!.action!.run();
    await flushUi();
    expect(target.querySelectorAll('article')).toHaveLength(120);
    expect(target.querySelector('#restore-rec-001')).not.toBeNull();
    expect(target.querySelector('#restore-rec-110')).not.toBeNull();
    expect(target.querySelector('#restore-rec-111')).not.toBeNull();
  });

  it('vacates cached recovery slots on Page-1 batch restore so auto-refill and subsequent paging rotate beyond-slice items into the 100-item recovery quota', async () => {
    const allItems = Array.from({ length: 120 }, (_, i) =>
      makeRecoveryArticle(i),
    );
    await cacheOfflineSnapshot('reader', {
      articles: Array.from({ length: 150 }, (_, i) => ({
        id: `feed-${String(i).padStart(3, '0')}`,
        url: `https://alpha.example.com/feed-${i}`,
        title: `Unread Feed ${i}`,
        content: `<p>Feed body ${i}</p>`,
        read: false,
        saved: false,
        hidden: false,
        offline_rank_score: 500 - i,
      })),
      savedArticles: [],
      recoveryArticles: allItems.slice(0, 100).map((item) => ({
        ...recoveryClient.toOfflineCacheArticle(item),
        content: `<p>Cached recovery body ${item.id}</p>`,
      })),
    });

    const restoredIds = new Set<string>();
    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url.startsWith('/api/article-state/recovery')) {
          const parsed = new URL(url, 'http://localhost');
          const cursor = parsed.searchParams.get('cursor');
          const active = allItems.filter((item) => !restoredIds.has(item.id));
          if (!cursor) {
            return Response.json({
              articles: active.slice(0, 50),
              nextCursor: 'cur-after-page-1',
              reasonCounts: {
                actionable: active.length,
                all: active.length,
                preference_model: 60,
                manual_hide: 60,
                rejected: 0,
                hide_on_open: 0,
              },
              feeds: [
                {
                  id: 'feed-alpha',
                  title: 'Alpha Tech',
                  enabled: true,
                  count: active.length,
                },
              ],
            });
          }
          if (cursor === 'cur-after-page-1') {
            const start = active.findIndex((a) => a.id >= 'rec-050');
            return Response.json({
              articles: active.slice(start, start + 50),
              nextCursor: 'cur-after-page-2',
            });
          }
          const start = active.findIndex((a) => a.id >= 'rec-100');
          return Response.json({
            articles: active.slice(start, start + 50),
            nextCursor: null,
          });
        }
        if (url === '/api/article-state' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as {
            articleIds: string[];
          };
          for (const id of body.articleIds) restoredIds.add(id);
          return Response.json({
            operationId: 'op-page-1',
            changes: body.articleIds.map((articleId) => ({
              articleId,
              changed: true,
            })),
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const target = dom.document.getElementById('app')!;
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    // Select all 50 loaded items on Page 1 and restore them; auto-refill loads Page 2 (rec-050..rec-099)
    (target.querySelector('#select-all-recovery') as HTMLInputElement).click();
    await flushUi();
    (
      target.querySelector('#batch-restore-button') as HTMLButtonElement
    ).click();
    await flushUi();

    expect(target.querySelectorAll('article')).toHaveLength(50);
    expect(target.querySelector('#restore-rec-050')).not.toBeNull();

    // Click Load more to fetch Page 3 (rec-100..rec-119); because Page-1 slots were vacated, all 20 rotate into IndexedDB!
    const loadMoreBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Load more'),
    ) as HTMLButtonElement;
    loadMoreBtn.click();
    await flushUi();

    expect(target.querySelectorAll('article')).toHaveLength(70);
    const cached = await getCachedArticles('reader');
    const cachedRecovery = cached.filter((a) => a.hidden);
    expect(
      cached.filter((a) => a.id.startsWith('feed-') && !a.hidden),
    ).toHaveLength(150);
    expect(cachedRecovery).toHaveLength(70);
    expect(cachedRecovery.some((a) => a.id === 'rec-100')).toBe(true);
    expect(cachedRecovery.some((a) => a.id === 'rec-119')).toBe(true);
  });

  it('queues batched restores into the offline outbox when network drops after paging beyond the 100-item cached slice', async () => {
    const allItems = Array.from({ length: 115 }, (_, i) =>
      makeRecoveryArticle(i),
    );
    await cacheOfflineSnapshot('reader', {
      articles: [],
      savedArticles: [],
      recoveryArticles: allItems.slice(0, 100).map((item) => ({
        ...recoveryClient.toOfflineCacheArticle(item),
        content: `<p>Cached recovery body ${item.id}</p>`,
      })),
    });

    let networkOnline = true;
    mocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      if (!networkOnline) {
        throw new TypeError('Failed to fetch');
      }
      if (url.startsWith('/api/article-state/recovery')) {
        const parsed = new URL(url, 'http://localhost');
        const cursor = parsed.searchParams.get('cursor');
        if (!cursor) {
          return Response.json({
            articles: allItems.slice(0, 50),
            nextCursor: 'cur-1',
            reasonCounts: {
              actionable: 115,
              all: 115,
              preference_model: 58,
              manual_hide: 57,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: 115,
              },
            ],
          });
        }
        if (cursor === 'cur-1') {
          return Response.json({
            articles: allItems.slice(50, 100),
            nextCursor: 'cur-2',
          });
        }
        return Response.json({
          articles: allItems.slice(100, 115),
          nextCursor: null,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const target = dom.document.getElementById('app')!;
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    const clickLoadMore = () =>
      (
        Array.from(target.querySelectorAll('button')).find((btn) =>
          btn.textContent?.includes('Load more'),
        ) as HTMLButtonElement
      ).click();

    clickLoadMore();
    await flushUi();
    clickLoadMore();
    await flushUi();
    expect(target.querySelectorAll('article')).toHaveLength(115);

    // Go offline while viewing page 3, select 1 cached item + 2 beyond-slice items, and batch restore
    networkOnline = false;
    for (const id of ['rec-002', 'rec-108', 'rec-114']) {
      (target.querySelector(`#select-${id}`) as HTMLInputElement).click();
    }
    await flushUi();

    const commitOutboxSpy = vi.spyOn(memory, 'commitOutboxBatch');
    const batchRestoreBtn = target.querySelector(
      '#batch-restore-button',
    ) as HTMLButtonElement;
    expect(batchRestoreBtn.textContent).toContain('Restore selected (3)');
    batchRestoreBtn.click();
    await flushUi();

    // Outbox wrote all 3 mutations in a single atomic commitOutboxBatch call
    expect(commitOutboxSpy).toHaveBeenCalledTimes(1);
    expect(commitOutboxSpy.mock.calls[0][0]).toHaveLength(3);
    commitOutboxSpy.mockRestore();

    const queued = (await memory.getAllRecords('outbox')) as OfflineMutation[];
    expect(queued.map((m) => `${m.articleId}:${m.type}`)).toEqual([
      'rec-002:restore',
      'rec-108:restore',
      'rec-114:restore',
    ]);
    expect(target.querySelectorAll('article')).toHaveLength(112);
    expect(toastCalls.at(-1)?.message).toBe(
      '3 restores queued — will sync when you’re online',
    );

    // Cached rec-002 updated locally; beyond-slice rec-108/rec-114 not inserted as bodyless stubs
    const cached = await getCachedArticles('reader');
    expect(cached.find((a) => a.id === 'rec-002')?.hidden).toBe(false);
    expect(cached.some((a) => a.id === 'rec-108')).toBe(false);
  });

  it('supports 120-item multi-page Select-all bulk restore online (with full Undo) and offline (single batched outbox write)', async () => {
    const allItems = Array.from({ length: 120 }, (_, i) =>
      makeRecoveryArticle(i),
    );
    await cacheOfflineSnapshot('reader', {
      articles: [],
      savedArticles: [],
      recoveryArticles: allItems.slice(0, 100).map((item) => ({
        ...recoveryClient.toOfflineCacheArticle(item),
        content: `<p>Cached recovery body ${item.id}</p>`,
      })),
    });

    let networkOnline = true;
    const restoredIds = new Set<string>();
    let lastBatchIds: string[] = [];

    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (!networkOnline) {
          throw new TypeError('Failed to fetch');
        }
        if (url.startsWith('/api/article-state/recovery')) {
          const parsed = new URL(url, 'http://localhost');
          const cursor = parsed.searchParams.get('cursor');
          const active = allItems.filter((item) => !restoredIds.has(item.id));
          if (!cursor) {
            return Response.json({
              articles: active.slice(0, 50),
              nextCursor: active.length > 50 ? 'cur-bulk-1' : null,
              reasonCounts: {
                actionable: active.length,
                all: active.length,
                preference_model: active.filter(
                  (a) => a.hideReason === 'preference_model',
                ).length,
                manual_hide: active.filter(
                  (a) => a.hideReason === 'manual_hide',
                ).length,
                rejected: 0,
                hide_on_open: 0,
              },
              feeds: [
                {
                  id: 'feed-alpha',
                  title: 'Alpha Tech',
                  enabled: true,
                  count: active.length,
                },
              ],
            });
          }
          if (cursor === 'cur-bulk-1') {
            return Response.json({
              articles: active.slice(50, 100),
              nextCursor: active.length > 100 ? 'cur-bulk-2' : null,
            });
          }
          return Response.json({
            articles: active.slice(100, 150),
            nextCursor: null,
          });
        }
        if (url === '/api/article-state' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as {
            articleIds: string[];
          };
          lastBatchIds = body.articleIds;
          for (const id of body.articleIds) restoredIds.add(id);
          return Response.json({
            operationId: 'op-bulk-120',
            changes: body.articleIds.map((articleId) => ({
              articleId,
              changed: true,
            })),
          });
        }
        if (url === '/api/article-state/undo' && init?.method === 'POST') {
          for (const id of lastBatchIds) restoredIds.delete(id);
          return Response.json({
            restoredArticleIds: lastBatchIds,
            conflicts: [],
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const target = dom.document.getElementById('app')!;
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    const clickLoadMore = () =>
      (
        Array.from(target.querySelectorAll('button')).find((btn) =>
          btn.textContent?.includes('Load more'),
        ) as HTMLButtonElement
      ).click();

    clickLoadMore();
    await flushUi();
    clickLoadMore();
    await flushUi();
    expect(target.querySelectorAll('article')).toHaveLength(120);

    // 1. Online Select-all bulk restore of all 120 loaded items across 3 pages
    (target.querySelector('#select-all-recovery') as HTMLInputElement).click();
    await flushUi();

    const batchBtn = target.querySelector(
      '#batch-restore-button',
    ) as HTMLButtonElement;
    expect(batchBtn.textContent).toContain('Restore selected (120)');
    batchBtn.click();
    await flushUi();

    expect(lastBatchIds).toHaveLength(120);
    expect(target.querySelectorAll('article')).toHaveLength(0);

    // Undo restores all 120 items and their exact hide_reason into IndexedDB
    await toastCalls.at(-1)!.action!.run();
    await flushUi();
    expect(target.querySelectorAll('article')).toHaveLength(120);

    // 2. Offline Select-all bulk restore of all 120 loaded items writes 1 outbox batch
    networkOnline = false;
    (target.querySelector('#select-all-recovery') as HTMLInputElement).click();
    await flushUi();

    const commitOutboxSpy = vi.spyOn(memory, 'commitOutboxBatch');
    try {
      (
        target.querySelector('#batch-restore-button') as HTMLButtonElement
      ).click();
      await flushUi();

      expect(commitOutboxSpy).toHaveBeenCalledTimes(1);
      expect(commitOutboxSpy.mock.calls[0][0]).toHaveLength(120);
    } finally {
      commitOutboxSpy.mockRestore();
    }

    expect(target.querySelectorAll('article')).toHaveLength(0);
    expect(toastCalls.at(-1)?.message).toBe(
      '120 restores queued — will sync when you’re online',
    );
  });

  it('renders author, clamped summary, safe Open source link, Keep & boost, pending-filtered batch counts, and refreshes reader queue on Undo', async () => {
    const items: recoveryClient.RecoveryArticle[] = [
      {
        id: 'rec-auto-1',
        feedId: 'feed-alpha',
        feedTitle: 'Alpha Tech',
        title: 'Auto-hidden Systems Gem',
        url: 'https://news.ycombinator.com/item?id=9001',
        externalUrl: 'https://publisher.example.com/systems-gem',
        commentsUrl: 'https://news.ycombinator.com/item?id=9001',
        author: 'Leslie Lamport',
        summary: 'Concise plain-text summary of consensus protocols.',
        read: false,
        saved: false,
        hidden: true,
        rejected: false,
        thumbsUp: false,
        thumbsDown: false,
        hideReason: 'preference_model',
        stateChangedAt: 1_700_000_000_000,
      },
      {
        id: 'rec-manual-2',
        feedId: 'feed-alpha',
        feedTitle: 'Alpha Tech',
        title: 'Manual HiddenUnsafe Link Item',
        url: 'javascript:alert(1)',
        externalUrl: 'javascript:alert(2)',
        author: 'Ada Lovelace',
        summary: 'Manual hidden item with unsafe external scheme.',
        read: false,
        saved: false,
        hidden: true,
        rejected: false,
        thumbsUp: false,
        thumbsDown: false,
        hideReason: 'manual_hide',
        stateChangedAt: 1_699_999_900_000,
      },
      {
        id: 'rec-auto-3',
        feedId: 'feed-alpha',
        feedTitle: 'Alpha Tech',
        title: 'Second Auto-hidden Story',
        url: 'https://alpha.example.com/auto-3',
        author: 'Barbara Liskov',
        summary: 'Replication state machine guarantees.',
        read: false,
        saved: false,
        hidden: true,
        rejected: false,
        thumbsUp: false,
        thumbsDown: false,
        hideReason: 'preference_model',
        stateChangedAt: 1_699_999_800_000,
      },
    ];

    const activeIds = new Set(items.map((item) => item.id));
    const postedActions: Array<{ articleIds: string[]; action: string }> = [];
    let resolveInFlightSingleRestore = null as (() => void) | null;

    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url.startsWith('/api/article-state/recovery')) {
          const active = items.filter((item) => activeIds.has(item.id));
          return Response.json({
            articles: active,
            nextCursor: 'cur-next-page',
            reasonCounts: {
              actionable: active.length,
              all: active.length,
              preference_model: active.filter(
                (a) => a.hideReason === 'preference_model',
              ).length,
              manual_hide: active.filter((a) => a.hideReason === 'manual_hide')
                .length,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: active.length,
              },
            ],
          });
        }
        if (url === '/api/article-state' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as {
            articleIds: string[];
            action: string;
          };
          postedActions.push(body);
          if (
            body.articleIds.length === 1 &&
            body.articleIds[0] === 'rec-manual-2'
          ) {
            await new Promise<void>((resolve) => {
              resolveInFlightSingleRestore = resolve;
            });
          }
          for (const id of body.articleIds) activeIds.delete(id);
          return Response.json({
            operationId: `op-${body.action}-${body.articleIds.join(',')}`,
            changes: body.articleIds.map((articleId) => ({
              articleId,
              changed: true,
            })),
          });
        }
        if (url === '/api/article-state/undo' && init?.method === 'POST') {
          const last = postedActions.at(-1)!;
          for (const id of last.articleIds) activeIds.add(id);
          return Response.json({
            restoredArticleIds: last.articleIds,
            conflicts: [],
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const target = dom.document.getElementById('app')!;
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    // Verify enriched card metadata on auto-hidden vs manual-hidden cards
    const cards = Array.from(target.querySelectorAll('article'));
    expect(cards).toHaveLength(3);
    expect(cards[0].textContent).toContain('Leslie Lamport');
    const summaryEl = cards[0].querySelector('p.line-clamp-2');
    expect(summaryEl?.textContent?.trim()).toBe(
      'Concise plain-text summary of consensus protocols.',
    );
    const openSourceLink = cards[0].querySelector(
      'a[target="_blank"]',
    ) as HTMLAnchorElement | null;
    expect(openSourceLink?.getAttribute('href')).toBe(
      'https://publisher.example.com/systems-gem',
    );
    expect(openSourceLink?.textContent).toContain('Open source');
    expect(target.querySelector('#boost-rec-auto-1')).not.toBeNull();

    // Unsafe javascript: scheme never renders an Open source link, and manual_hide omits inline Keep & boost
    expect(cards[1].querySelector('a[target="_blank"]')).toBeNull();
    expect(target.querySelector('#boost-rec-manual-2')).toBeNull();

    // Click Keep & boost on rec-auto-1 -> posts action: 'boost' and updates reader queue; Undo refreshes both snapshot and reader queue
    (target.querySelector('#boost-rec-auto-1') as HTMLButtonElement).click();
    await flushUi();

    expect(postedActions.at(-1)).toEqual(
      expect.objectContaining({
        articleIds: ['rec-auto-1'],
        action: 'boost',
        idempotencyKey: expect.any(String),
        queuedAt: expect.any(Number),
      }),
    );
    expect(target.querySelector('#boost-rec-auto-1')).toBeNull();
    expect(toastCalls.at(-1)?.message).toBe('Article restored and boosted');

    const queueAfterBoost = JSON.parse(
      stubSessionStorage.getItem(readerQueue.READER_QUEUE_STORAGE_KEY) ?? '{}',
    ) as { ids?: string[] };
    expect(queueAfterBoost.ids).toEqual(['rec-manual-2', 'rec-auto-3']);

    // Run Undo on boost -> both writeRecoverySnapshot and writeRecoveryReaderQueue in sessionStorage include rec-auto-1 again
    await toastCalls.at(-1)!.action!.run();
    await flushUi();

    const snapshotAfterUndo = JSON.parse(
      stubSessionStorage.getItem('feed-me-maybe:recovery-snapshot:/recovery') ??
        '{}',
    ) as { articles?: Array<{ id: string }> };
    const queueAfterUndo = JSON.parse(
      stubSessionStorage.getItem(readerQueue.READER_QUEUE_STORAGE_KEY) ?? '{}',
    ) as { ids?: string[] };
    expect(snapshotAfterUndo.articles?.map((a) => a.id)).toEqual([
      'rec-auto-1',
      'rec-manual-2',
      'rec-auto-3',
    ]);
    expect(queueAfterUndo.ids).toEqual([
      'rec-auto-1',
      'rec-manual-2',
      'rec-auto-3',
    ]);

    // Select all 3 items, start an in-flight single restore on rec-manual-2, and verify pending-filtered count (2) on #batch-restore-button & #batch-boost-button
    (target.querySelector('#select-all-recovery') as HTMLInputElement).click();
    await flushUi();
    expect(
      (target.querySelector('#batch-restore-button') as HTMLButtonElement)
        .textContent,
    ).toContain('Restore selected (3)');
    expect(
      (target.querySelector('#batch-boost-button') as HTMLButtonElement)
        .textContent,
    ).toContain('Keep & boost (3)');

    (
      target.querySelector('#restore-rec-manual-2') as HTMLButtonElement
    ).click();
    await flushUi();

    expect(
      (target.querySelector('#batch-restore-button') as HTMLButtonElement)
        .textContent,
    ).toContain('Restore selected (2)');
    expect(
      (target.querySelector('#batch-boost-button') as HTMLButtonElement)
        .textContent,
    ).toContain('Keep & boost (2)');

    resolveInFlightSingleRestore?.();
    await flushUi();

    // Batch Keep & boost offline queues 'boost' mutations in outbox
    mocks.fetchWithCsrf.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    (target.querySelector('#batch-boost-button') as HTMLButtonElement).click();
    await flushUi();

    const queued = (await memory.getAllRecords('outbox')) as OfflineMutation[];
    expect(queued.map((m) => `${m.articleId}:${m.type}`)).toEqual([
      'rec-auto-1:boost',
      'rec-auto-3:boost',
    ]);
  });

  it('supports keyboard shortcuts j, k, Space, o, v, r, and l while honoring canTriggerSingleKeyShortcut for search inputs and modals', async () => {
    const items: recoveryClient.RecoveryArticle[] = [
      {
        id: 'rec-key-1',
        feedId: 'feed-alpha',
        feedTitle: 'Alpha Tech',
        title: 'Keyboard Story One',
        url: 'https://alpha.example.com/key-1',
        externalUrl: 'https://publisher.example.com/key-1',
        author: 'Author One',
        summary: 'First summary',
        read: false,
        saved: false,
        hidden: true,
        rejected: false,
        thumbsUp: false,
        thumbsDown: false,
        hideReason: 'preference_model',
        stateChangedAt: 1_700_000_000_000,
      },
      {
        id: 'rec-key-2',
        feedId: 'feed-alpha',
        feedTitle: 'Alpha Tech',
        title: 'Keyboard Story Two',
        url: 'https://alpha.example.com/key-2',
        externalUrl: 'https://publisher.example.com/key-2',
        author: 'Author Two',
        summary: 'Second summary',
        read: false,
        saved: false,
        hidden: true,
        rejected: false,
        thumbsUp: false,
        thumbsDown: false,
        hideReason: 'preference_model',
        stateChangedAt: 1_699_999_000_000,
      },
      {
        id: 'rec-key-3',
        feedId: 'feed-alpha',
        feedTitle: 'Alpha Tech',
        title: 'Keyboard Story Three',
        url: 'https://alpha.example.com/key-3',
        author: 'Author Three',
        summary: 'Third summary',
        read: false,
        saved: false,
        hidden: true,
        rejected: false,
        thumbsUp: false,
        thumbsDown: false,
        hideReason: 'manual_hide',
        stateChangedAt: 1_699_998_000_000,
      },
    ];

    const postedActions: Array<{ articleIds: string[]; action: string }> = [];
    const activeIds = new Set(items.map((item) => item.id));

    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url.startsWith('/api/article-state/recovery')) {
          const active = items.filter((item) => activeIds.has(item.id));
          return Response.json({
            articles: active,
            nextCursor: null,
            reasonCounts: {
              actionable: active.length,
              all: active.length,
              preference_model: 2,
              manual_hide: 1,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: active.length,
              },
            ],
          });
        }
        if (url === '/api/article-state' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as {
            articleIds: string[];
            action: string;
          };
          postedActions.push(body);
          for (const id of body.articleIds) activeIds.delete(id);
          return Response.json({
            operationId: `op-${body.action}`,
            changes: body.articleIds.map((articleId) => ({
              articleId,
              changed: true,
            })),
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const openSpy = vi.fn();
    (dom.window as unknown as { open: typeof openSpy }).open = openSpy;

    let modalOpen = false;
    const dispatcher = keyboardShortcuts.createShortcutDispatcher({
      chordRoutes: {},
      onChordNavigate: vi.fn(),
      isModalOpen: () => modalOpen,
      doc: dom.document as unknown as Parameters<
        typeof keyboardShortcuts.createShortcutDispatcher
      >[0]['doc'],
    });

    const shortcutShell: keyboardShortcuts.ShortcutShellContext = {
      registerViewHandler: (handler) => dispatcher.registerViewHandler(handler),
      focusMainContent: vi.fn(),
    };

    const target = dom.document.getElementById('app')!;
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map<unknown, unknown>([
        ['refreshFeedSidebar', vi.fn()],
        [keyboardShortcuts.SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell],
      ]),
    }) as Record<string, unknown>;
    await flushUi();

    const pressKey = (key: string, eventTarget?: Element | null) => {
      let prevented = false;
      const handled = dispatcher.handleKeydown({
        key,
        target: eventTarget ?? dom.document.activeElement,
        defaultPrevented: false,
        preventDefault() {
          prevented = true;
        },
      });
      return { handled, prevented };
    };

    // Guardrail 1: typing inside #recovery-search never triggers triage keys
    const searchInputEl = target.querySelector(
      '#recovery-search',
    ) as HTMLInputElement;
    searchInputEl.focus();
    expect(pressKey('j', searchInputEl).handled).toBe(false);
    expect(pressKey('r', searchInputEl).handled).toBe(false);
    expect(pressKey('l', searchInputEl).handled).toBe(false);
    searchInputEl.blur();

    // Guardrail 2: open modal blocks single-key shortcuts
    modalOpen = true;
    expect(pressKey('j').handled).toBe(false);
    modalOpen = false;

    // j focuses first row, j again advances to second row, k returns to first row
    expect(pressKey('j').handled).toBe(true);
    await flushUi();
    expect(dom.document.activeElement?.id).toBe('recovery-title-rec-key-1');

    expect(pressKey('j').handled).toBe(true);
    await flushUi();
    expect(dom.document.activeElement?.id).toBe('recovery-title-rec-key-2');

    expect(pressKey('k').handled).toBe(true);
    await flushUi();
    expect(dom.document.activeElement?.id).toBe('recovery-title-rec-key-1');

    // Space toggles batch selection on the focused row
    expect(pressKey(' ').handled).toBe(true);
    await flushUi();
    expect(
      (target.querySelector('#select-rec-key-1') as HTMLInputElement).checked,
    ).toBe(true);

    // o opens the reader page for the focused row
    expect(pressKey('o').handled).toBe(true);
    await flushUi();
    expect(mocks.goto).toHaveBeenCalledWith(
      expect.stringContaining('/articles/rec-key-1'),
    );

    // v opens the safe publisher URL in a new tab
    expect(pressKey('v').handled).toBe(true);
    expect(openSpy).toHaveBeenCalledWith(
      'https://publisher.example.com/key-1',
      '_blank',
      'noopener,noreferrer',
    );

    // l boosts the focused row (rec-key-1) and advances focus to rec-key-2
    expect(pressKey('l').handled).toBe(true);
    await flushUi();
    expect(postedActions.at(-1)).toEqual(
      expect.objectContaining({
        articleIds: ['rec-key-1'],
        action: 'boost',
        idempotencyKey: expect.any(String),
        queuedAt: expect.any(Number),
      }),
    );
    expect(dom.document.activeElement?.id).toBe('recovery-title-rec-key-2');

    // r restores the focused row (rec-key-2)
    expect(pressKey('r').handled).toBe(true);
    await flushUi();
    expect(postedActions.at(-1)).toEqual(
      expect.objectContaining({
        articleIds: ['rec-key-2'],
        action: 'restore',
        idempotencyKey: expect.any(String),
        queuedAt: expect.any(Number),
      }),
    );
  });

  it('synchronizes /recovery?kind=hidden across active filter pills, offline feed counts, live offline events, and Reset filters empty states', async () => {
    mocks.page.url = new URL('http://localhost/recovery?kind=hidden');

    await cacheOfflineSnapshot('reader', {
      articles: [],
      savedArticles: [],
      recoveryArticles: [
        {
          id: 'hid-pref-1',
          url: 'https://alpha.example.com/hid-1',
          title: 'Hidden Auto Story',
          feed_id: 'feed-alpha',
          feed_title: 'Alpha Tech',
          hidden: true,
          rejected: false,
          thumbs_down: false,
          hide_reason: 'preference_model',
          state_changed_at: 5_000,
        },
        {
          id: 'unhidden-rejected-2',
          url: 'https://alpha.example.com/rej-2',
          title: 'Standalone Rejected Story',
          feed_id: 'feed-alpha',
          feed_title: 'Alpha Tech',
          hidden: false,
          rejected: true,
          thumbs_down: false,
          hide_reason: 'rejected',
          state_changed_at: 6_000,
        },
      ],
    });

    // Offline fallback on /recovery?kind=hidden
    mocks.fetchWithCsrf.mockRejectedValue(new TypeError('Failed to fetch'));

    const target = dom.document.getElementById('app')!;
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    // Hidden only pill is active while All reason chip remains unpressed
    const hiddenOnlyChip = target.querySelector(
      '[data-kind-filter="hidden"]',
    ) as HTMLButtonElement | null;
    expect(hiddenOnlyChip).not.toBeNull();
    expect(hiddenOnlyChip?.getAttribute('aria-pressed')).toBe('true');
    expect(hiddenOnlyChip?.textContent).toContain('Hidden only');

    const allChip = target.querySelector(
      '[data-reason-filter="all"]',
    ) as HTMLButtonElement | null;
    expect(allChip?.getAttribute('aria-pressed')).toBe('false');
    const actionableChip = target.querySelector(
      '[data-reason-filter="actionable"]',
    ) as HTMLButtonElement | null;
    expect(actionableChip?.getAttribute('aria-pressed')).toBe('false');

    // Only hidden rows render (unhidden rejected row excluded), and feed option count is scoped to 1 hidden row
    const renderedIds = Array.from(
      target.querySelectorAll('article a[id^="recovery-title-"]'),
    ).map((el) => el.id);
    expect(renderedIds).toEqual(['recovery-title-hid-pref-1']);

    const feedSelect = target.querySelector(
      '#recovery-feed-filter',
    ) as HTMLSelectElement;
    const alphaOption = Array.from(feedSelect.querySelectorAll('option')).find(
      (opt) => opt.getAttribute('value') === 'feed-alpha',
    );
    expect(alphaOption?.textContent).toContain('Alpha Tech (1)');

    // Restoring the single hidden item offline transitions to the empty state with Reset filters available
    (target.querySelector('#restore-hid-pref-1') as HTMLButtonElement).click();
    await flushUi();

    expect(target.querySelectorAll('article')).toHaveLength(0);
    const resetFiltersBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Reset filters',
    );
    expect(resetFiltersBtn).toBeDefined();

    // Also verify online mode ignores offline:article-updated for unhidden rejected items when selectedKind === 'hidden'
    await svelteClient.unmount(mountedInstance);
    mountedInstance = null;
    mocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/article-state/recovery')) {
        expect(url).toContain('kind=hidden');
        return Response.json({
          articles: [],
          nextCursor: null,
          reasonCounts: {
            actionable: 1,
            all: 1,
            preference_model: 0,
            manual_hide: 0,
            rejected: 1,
            hide_on_open: 0,
          },
          feeds: [],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    dom.window.dispatchEvent(
      new dom.CustomEvent('feed-me-maybe:offline-article-updated', {
        detail: {
          id: 'unhidden-rejected-live',
          url: 'https://alpha.example.com/rej-live',
          title: 'Unhidden Rejected Live Event',
          feed_id: 'feed-alpha',
          feed_title: 'Alpha Tech',
          hidden: false,
          rejected: true,
          thumbs_down: false,
          hide_reason: 'rejected',
        },
      }),
    );
    await flushUi();
    expect(target.querySelectorAll('article')).toHaveLength(0);
  });

  it('restores awaitingReaderReturn recovery snapshots while offline with queued mutation reconciliation and preserves snapshots across failed loads until explicit filter changes', async () => {
    const mainEl = dom.document.createElement('main');
    mainEl.id = 'main-content';
    Object.defineProperty(mainEl, 'scrollTop', {
      value: 0,
      writable: true,
      configurable: true,
    });
    const target = dom.document.getElementById('app')!;
    dom.document.body.insertBefore(mainEl, target);

    try {
      const items = [
        makeRecoveryArticle(0),
        makeRecoveryArticle(1),
        makeRecoveryArticle(2),
      ];
      await activateOfflineUser('reader');
      await cacheOfflineSnapshot('reader', {
        articles: [],
        recoveryArticles: [
          recoveryClient.toOfflineCacheArticle(items[0]),
          recoveryClient.toOfflineCacheArticle(items[1]),
          recoveryClient.toOfflineCacheArticle(items[2]),
        ],
        digests: [],
      });
      // Queue an offline restore (hidden: false) on rec-001 while rec-000 is dismissed in reader queue
      await enqueueOfflineMutations('reader', [
        {
          articleId: 'rec-001',
          type: 'restore',
        },
      ]);

      sessionStorage.setItem(
        readerQueue.READER_QUEUE_STORAGE_KEY,
        readerQueue.serializeReaderQueue({
          source: '/recovery',
          ids: ['rec-000', 'rec-001', 'rec-002'],
          dismissedIds: ['rec-000'],
          scope: 'reader',
        })!,
      );
      sessionStorage.setItem(
        'feed-me-maybe:recovery-snapshot:/recovery',
        JSON.stringify({
          scope: 'reader',
          articles: items,
          reasonCounts: {
            actionable: 3,
            all: 3,
            manual_hide: 1,
            rejected: 0,
            preference_model: 2,
            hide_on_open: 0,
          },
          feeds: [],
          nextCursor: 'cur-page-3',
          scrollTop: 940,
          awaitingReaderReturn: true,
        }),
      );

      vi.stubGlobal('navigator', { userAgent: 'node', onLine: false });

      mountedInstance = svelteClient.mount(RecoveryPageComponent, {
        target,
        context: new Map([['refreshFeedSidebar', vi.fn()]]),
      }) as Record<string, unknown>;
      await flushUi();

      // rec-000 (dismissed) and rec-001 (queued offline restore hidden=false) are pruned; rec-002 + nextCursor + scrollTop preserved!
      const renderedArticles = Array.from(target.querySelectorAll('article'));
      expect(renderedArticles).toHaveLength(1);
      expect(renderedArticles[0].textContent).toContain('Recovery Story 2');
      expect(
        Array.from(target.querySelectorAll('button')).some((btn) =>
          btn.textContent?.includes('Load more'),
        ),
      ).toBe(true);
      expect(mainEl.scrollTop).toBe(940);

      await svelteClient.unmount(mountedInstance);
      mountedInstance = null;
      target.innerHTML = '';

      // Non-reader failed/offline initial load must NOT clear stored recovery snapshot
      sessionStorage.setItem(
        'feed-me-maybe:recovery-snapshot:/recovery',
        JSON.stringify({
          articles: [items[2]],
          counts: {
            all: 1,
            manual_hide: 0,
            thumbs_down: 0,
            preference_model: 1,
          },
          nextCursor: 'cur-keep',
          scrollTop: 420,
          awaitingReaderReturn: false,
          savedAt: Date.now(),
        }),
      );
      mocks.fetchWithCsrf.mockRejectedValue(new Error('Offline network error'));

      mountedInstance = svelteClient.mount(RecoveryPageComponent, {
        target,
        context: new Map([['refreshFeedSidebar', vi.fn()]]),
      }) as Record<string, unknown>;
      await flushUi();

      expect(
        sessionStorage.getItem('feed-me-maybe:recovery-snapshot:/recovery'),
      ).not.toBeNull();

      // Explicit filter change DOES clear the stored snapshot
      const manualTab = Array.from(target.querySelectorAll('button')).find(
        (btn) => btn.textContent?.includes('Manual'),
      ) as HTMLButtonElement;
      expect(manualTab).toBeTruthy();
      manualTab.click();
      await flushUi();

      expect(
        sessionStorage.getItem('feed-me-maybe:recovery-snapshot:/recovery'),
      ).toBeNull();
    } finally {
      mainEl.remove();
    }
  });

  it('queues all 500 batch restores in outbox during HTTP 401 and HTTP 503 and replays all 500 cleanly via installOfflineSync', async () => {
    const allItems = Array.from({ length: 500 }, (_, i) =>
      makeRecoveryArticle(i),
    );
    Object.defineProperty(dom.document, 'visibilityState', {
      value: 'visible',
      configurable: true,
    });

    for (const status of [401, 503] as const) {
      memory.reset();
      await activateOfflineUser('reader');
      toastCalls.length = 0;
      mocks.redirectToLoginOnUnauthorized.mockClear();

      mocks.fetchWithCsrf.mockImplementation(
        async (url: string, init?: RequestInit) => {
          if (url.startsWith('/api/article-state/recovery')) {
            return Response.json({
              articles: allItems,
              nextCursor: null,
              reasonCounts: {
                actionable: 500,
                all: 500,
                preference_model: 334,
                manual_hide: 166,
                rejected: 0,
                hide_on_open: 0,
              },
              feeds: [
                {
                  id: 'feed-alpha',
                  title: 'Alpha Tech',
                  enabled: true,
                  count: 500,
                },
              ],
            });
          }
          if (url === '/api/article-state' && init?.method === 'POST') {
            return new Response(
              JSON.stringify({
                error: status === 401 ? 'Unauthorized' : 'Service unavailable',
              }),
              {
                status,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          }
          throw new Error(`Unexpected fetch: ${url}`);
        },
      );

      const target = dom.document.getElementById('app')!;
      target.innerHTML = '';
      mountedInstance = svelteClient.mount(RecoveryPageComponent, {
        target,
        context: new Map([['refreshFeedSidebar', vi.fn()]]),
      }) as Record<string, unknown>;
      await flushUi();

      expect(target.querySelectorAll('article')).toHaveLength(500);

      (
        target.querySelector('#select-all-recovery') as HTMLInputElement
      ).click();
      await flushUi();
      expect(
        (target.querySelector('#batch-restore-button') as HTMLButtonElement)
          .textContent,
      ).toContain('Restore selected (500)');

      (
        target.querySelector('#batch-restore-button') as HTMLButtonElement
      ).click();
      await flushUi();

      const queued = (await memory.getAllRecords(
        'outbox',
      )) as OfflineMutation[];
      expect(queued).toHaveLength(500);
      expect(queued.every((m) => m.type === 'restore')).toBe(true);
      expect(new Set(queued.map((m) => m.articleId)).size).toBe(500);

      if (status === 401) {
        expect(
          queued.every((m) => m.state === 'blocked' && m.blockedStatus === 401),
        ).toBe(true);
        expect(mocks.redirectToLoginOnUnauthorized).toHaveBeenCalledTimes(1);
      } else {
        expect(
          queued.every(
            (m) => m.state === 'pending' && m.blockedStatus === undefined,
          ),
        ).toBe(true);
        expect(toastCalls.at(-1)?.message).toBe(
          '500 restores queued — will sync when you’re online',
        );
      }

      // Replay all 500 queued restore mutations cleanly via installOfflineSync
      const replayedArticleIds: string[] = [];
      let totalSynced = 0;
      const syncFetch: typeof fetch = async (input, init) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.pathname
              : input.url;
        if (url.endsWith('/api/interactions') && init?.method === 'POST') {
          const payload = JSON.parse(String(init.body)) as {
            articleId: string;
            type: string;
          };
          expect(payload.type).toBe('restore');
          replayedArticleIds.push(payload.articleId);
          return Response.json({
            ok: true,
            applied: true,
            after: {
              read: false,
              saved: false,
              hidden: false,
              thumbsUp: false,
              boosted: false,
              thumbsDown: false,
              rejected: false,
            },
          });
        }
        if (url.includes('/api/offline/snapshot')) {
          return Response.json({
            articles: [],
            savedArticles: [],
            recoveryArticles: [],
            digests: [],
          });
        }
        throw new Error(`Unexpected sync fetch: ${url}`);
      };

      const stopSync = installOfflineSync('reader', {
        fetchImpl: syncFetch,
        onReplay: (res) => {
          totalSynced += res.synced;
        },
      });
      try {
        await vi.waitFor(async () => {
          const remaining = (await memory.getAllRecords(
            'outbox',
          )) as OfflineMutation[];
          expect(remaining).toHaveLength(0);
        });
      } finally {
        stopSync();
      }

      expect(totalSynced).toBe(500);
      expect(new Set(replayedArticleIds).size).toBe(500);

      await svelteClient.unmount(mountedInstance);
      mountedInstance = null;
    }
  });

  it('queues compensating mutations on recovery Undo during HTTP 503 and HTTP 401 and renders cached recovery items on HTTP 5xx loads without wiping state on HTTP 401', async () => {
    const initialItems: recoveryClient.RecoveryArticle[] = [
      {
        id: 'rec-rej-1',
        feedId: 'feed-alpha',
        feedTitle: 'Alpha Tech',
        title: 'Rejected Story One',
        url: 'https://alpha.example.com/rej-1',
        read: false,
        saved: false,
        hidden: true,
        rejected: true,
        thumbsUp: false,
        thumbsDown: true,
        hideReason: 'rejected',
        stateChangedAt: 1_700_000_010_000,
      },
      {
        id: 'rec-auto-2',
        feedId: 'feed-alpha',
        feedTitle: 'Alpha Tech',
        title: 'Auto Hidden Story Two',
        url: 'https://alpha.example.com/auto-2',
        read: false,
        saved: false,
        hidden: true,
        rejected: false,
        thumbsUp: false,
        thumbsDown: false,
        hideReason: 'preference_model',
        stateChangedAt: 1_700_000_009_000,
      },
      {
        id: 'rec-man-3',
        feedId: 'feed-alpha',
        feedTitle: 'Alpha Tech',
        title: 'Manual Hidden Story Three',
        url: 'https://alpha.example.com/man-3',
        read: false,
        saved: false,
        hidden: true,
        rejected: false,
        thumbsUp: false,
        thumbsDown: false,
        hideReason: 'manual_hide',
        stateChangedAt: 1_700_000_008_000,
      },
    ];

    await activateOfflineUser('reader');
    await cacheOfflineSnapshot('reader', {
      articles: [],
      savedArticles: [],
      recoveryArticles: initialItems.map((item) =>
        recoveryClient.toOfflineCacheArticle(item),
      ),
      digests: [],
    });

    let recoveryGetStatus = 200;
    let undoPostStatus = 503;

    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url.startsWith('/api/article-state/recovery')) {
          if (recoveryGetStatus !== 200) {
            return new Response(
              JSON.stringify({ error: `Status ${recoveryGetStatus}` }),
              {
                status: recoveryGetStatus,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          }
          return Response.json({
            articles: initialItems,
            nextCursor: null,
            reasonCounts: {
              actionable: 2,
              all: 3,
              preference_model: 1,
              manual_hide: 1,
              rejected: 1,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: 3,
              },
            ],
          });
        }
        if (url === '/api/article-state' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as {
            articleIds: string[];
            action: string;
          };
          return Response.json({
            operationId: `op-${body.action}-${body.articleIds.join(',')}`,
            changes: body.articleIds.map((articleId) => ({
              articleId,
              changed: true,
            })),
          });
        }
        if (url === '/api/article-state/undo' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({ error: `Undo failed ${undoPostStatus}` }),
            {
              status: undoPostStatus,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const target = dom.document.getElementById('app')!;
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    // Switch to All filter so rejected + auto + manual are all visible
    (
      target.querySelector('[data-reason-filter="all"]') as HTMLButtonElement
    ).click();
    await flushUi();
    expect(target.querySelectorAll('article')).toHaveLength(3);

    // 1. Boost rec-auto-2 online, then click Undo during HTTP 503 -> queues ['unthumbs_up', 'hide'] and re-inserts card
    (target.querySelector('#boost-rec-auto-2') as HTMLButtonElement).click();
    await flushUi();
    expect(target.querySelector('#boost-rec-auto-2')).toBeNull();

    undoPostStatus = 503;
    await toastCalls.at(-1)!.action!.run();
    await flushUi();

    expect(target.querySelector('#restore-rec-auto-2')).not.toBeNull();
    expect(target.querySelector('#recovery-title-rec-auto-2')).not.toBeNull();
    expect(toastCalls.at(-1)?.message).toBe(
      'Undo queued — will sync when you’re online',
    );
    let queued = (await memory.getAllRecords('outbox')) as OfflineMutation[];
    expect(queued.map((m) => `${m.articleId}:${m.type}`)).toEqual([
      'rec-auto-2:unthumbs_up',
      'rec-auto-2:hide',
    ]);

    // 2. Restore rejected rec-rej-1 online, then click Undo during HTTP 401 -> queues blocked 'thumbs_down' and redirects
    (target.querySelector('#restore-rec-rej-1') as HTMLButtonElement).click();
    await flushUi();
    expect(target.querySelector('#restore-rec-rej-1')).toBeNull();

    undoPostStatus = 401;
    await toastCalls.at(-1)!.action!.run();
    await flushUi();

    queued = (await memory.getAllRecords('outbox')) as OfflineMutation[];
    const rejUndo = queued.find((m) => m.articleId === 'rec-rej-1');
    expect(rejUndo).toMatchObject({
      articleId: 'rec-rej-1',
      type: 'thumbs_down',
      state: 'blocked',
      blockedStatus: 401,
    });
    expect(mocks.redirectToLoginOnUnauthorized).toHaveBeenCalledTimes(1);

    // 3. Remount /recovery during HTTP 503 server restart -> renders cached recovery items instead of empty articles=[]
    await svelteClient.unmount(mountedInstance);
    mountedInstance = null;
    target.innerHTML = '';
    memory.reset();
    await activateOfflineUser('reader');
    await cacheOfflineSnapshot('reader', {
      articles: [],
      savedArticles: [],
      recoveryArticles: initialItems.map((item) =>
        recoveryClient.toOfflineCacheArticle(item),
      ),
      digests: [],
    });
    mocks.redirectToLoginOnUnauthorized.mockClear();
    recoveryGetStatus = 503;

    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    // All 3 cached items (rejected, preference_model, manual_hide) render during HTTP 503 server restart
    expect(target.querySelectorAll('article')).toHaveLength(3);
    expect(target.querySelector('p[role="status"]')?.textContent).toContain(
      'Showing 3 cached',
    );

    // 4. Reloading via filter chip when server returns HTTP 401 -> redirects cleanly without wiping rendered or cached recovery state
    recoveryGetStatus = 401;
    (
      target.querySelector(
        '[data-reason-filter="manual_hide"]',
      ) as HTMLButtonElement
    ).click();
    await flushUi();

    expect(mocks.redirectToLoginOnUnauthorized).toHaveBeenCalledTimes(1);
    expect(target.querySelectorAll('article')).toHaveLength(3);
    const cachedAfter401 = await getCachedArticles('reader');
    expect(cachedAfter401.filter((a) => a.hidden || a.rejected)).toHaveLength(
      3,
    );
  });

  it('restores focus to the Actionable chip when clearing the Hidden only filter chip', async () => {
    mocks.page.url = new URL('http://localhost/recovery?kind=hidden');
    const item = makeRecoveryArticle(1);
    let resolveReload: ((res: Response) => void) | null = null;
    let getCount = 0;

    mocks.fetchWithCsrf.mockImplementation(async (input: string) => {
      if (input.startsWith('/api/article-state/recovery')) {
        getCount += 1;
        if (getCount === 1) {
          return new Response(
            JSON.stringify({
              articles: [item],
              nextCursor: null,
              reasonCounts: {
                actionable: 1,
                all: 1,
                preference_model: 0,
                manual_hide: 1,
                rejected: 0,
                hide_on_open: 0,
              },
              feeds: [
                {
                  id: 'feed-alpha',
                  title: 'Alpha Tech',
                  enabled: true,
                  count: 1,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return await new Promise<Response>((resolve) => {
          resolveReload = resolve;
        });
      }
      throw new Error(`Unexpected fetch: ${input}`);
    });

    const target = dom.document.getElementById('app')!;
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    const hiddenChip = target.querySelector(
      '[data-kind-filter="hidden"]',
    ) as HTMLButtonElement | null;
    expect(hiddenChip).not.toBeNull();
    hiddenChip!.focus();
    expect(dom.document.activeElement).toBe(hiddenChip);

    hiddenChip!.click();
    await flushUi();

    // While loading, focus moved to interim target (never document.body)
    expect(dom.document.activeElement).not.toBe(dom.document.body);
    expect(target.querySelector('[data-kind-filter="hidden"]')).toBeNull();

    resolveReload!(
      new Response(
        JSON.stringify({
          articles: [item],
          nextCursor: null,
          reasonCounts: {
            actionable: 1,
            all: 1,
            preference_model: 0,
            manual_hide: 1,
            rejected: 0,
            hide_on_open: 0,
          },
          feeds: [
            { id: 'feed-alpha', title: 'Alpha Tech', enabled: true, count: 1 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await flushUi();

    const actionableChip = target.querySelector(
      '[data-reason-filter="actionable"]',
    ) as HTMLButtonElement | null;
    expect(actionableChip).not.toBeNull();
    expect(dom.document.activeElement).toBe(actionableChip);
  });

  it('retains focus on SpinnerButton Try again across repeated failure and focuses first article anchor on recovery', async () => {
    const item = makeRecoveryArticle(1);
    let attempt = 0;
    let resolvePending: ((res: Response) => void) | null = null;

    mocks.fetchWithCsrf.mockImplementation(async (input: string) => {
      if (input.startsWith('/api/article-state/recovery')) {
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ error: 'Recovery down' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return await new Promise<Response>((resolve) => {
          resolvePending = resolve;
        });
      }
      throw new Error(`Unexpected fetch: ${input}`);
    });

    const target = dom.document.getElementById('app')!;
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    const retryBtn = target.querySelector(
      '#recovery-retry-button',
    ) as HTMLButtonElement | null;
    expect(retryBtn).not.toBeNull();
    retryBtn!.focus();
    expect(dom.document.activeElement).toBe(retryBtn);

    // First retry -> stays in error card with busy SpinnerButton and fails again
    retryBtn!.click();
    await flushUi();

    expect(dom.document.activeElement).toBe(retryBtn);
    expect(retryBtn!.hasAttribute('disabled')).toBe(false);
    expect(retryBtn!.getAttribute('aria-disabled')).toBe('true');
    expect(retryBtn!.getAttribute('aria-busy')).toBe('true');

    resolvePending!(
      new Response(JSON.stringify({ error: 'Still failing' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushUi();

    expect(dom.document.activeElement).toBe(retryBtn);
    expect(retryBtn!.getAttribute('aria-disabled')).toBe('false');
    expect(retryBtn!.getAttribute('aria-busy')).toBe('false');

    // Second retry -> succeeds and restores focus to first article title anchor
    retryBtn!.click();
    await flushUi();
    expect(dom.document.activeElement).toBe(retryBtn);

    resolvePending!(
      new Response(
        JSON.stringify({
          articles: [item],
          nextCursor: null,
          reasonCounts: {
            actionable: 1,
            all: 1,
            preference_model: 0,
            manual_hide: 1,
            rejected: 0,
            hide_on_open: 0,
          },
          feeds: [
            { id: 'feed-alpha', title: 'Alpha Tech', enabled: true, count: 1 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await flushUi();

    const firstAnchor = dom.document.getElementById(
      `recovery-title-${item.id}`,
    );
    expect(firstAnchor).not.toBeNull();
    expect(dom.document.activeElement).toBe(firstAnchor);
  });

  it('keeps row selection checkbox focusable with aria-disabled during r/l shortcuts, blocks toggles while pending, and retains focus on failure', async () => {
    const item = makeRecoveryArticle(1);
    let resolveMutation: ((res: Response) => void) | null = null;

    mocks.fetchWithCsrf.mockImplementation(async (input: string) => {
      if (input.startsWith('/api/article-state/recovery')) {
        return new Response(
          JSON.stringify({
            articles: [item],
            nextCursor: null,
            reasonCounts: {
              actionable: 1,
              all: 1,
              preference_model: 0,
              manual_hide: 1,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: 1,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (input === '/api/article-state') {
        return await new Promise<Response>((resolve) => {
          resolveMutation = resolve;
        });
      }
      throw new Error(`Unexpected fetch: ${input}`);
    });

    const dispatcher = keyboardShortcuts.createShortcutDispatcher({
      chordRoutes: {},
      onChordNavigate: vi.fn(),
      isModalOpen: () => false,
      doc: dom.document as unknown as Parameters<
        typeof keyboardShortcuts.createShortcutDispatcher
      >[0]['doc'],
    });
    const shortcutShell: keyboardShortcuts.ShortcutShellContext = {
      registerViewHandler: (handler) => dispatcher.registerViewHandler(handler),
      focusMainContent: vi.fn(),
    };

    const target = dom.document.getElementById('app')!;
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map<unknown, unknown>([
        ['refreshFeedSidebar', vi.fn()],
        [keyboardShortcuts.SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell],
      ]),
    }) as Record<string, unknown>;
    await flushUi();

    const checkbox = dom.document.getElementById(
      `select-${item.id}`,
    ) as HTMLInputElement | null;
    expect(checkbox).not.toBeNull();
    checkbox!.focus();
    checkbox!.dispatchEvent(
      new dom.Event('focusin', { bubbles: true, cancelable: false }),
    );
    await flushUi();
    expect(dom.document.activeElement).toBe(checkbox);

    // Press 'r' while focused on row checkbox
    const rEvent = new (dom.KeyboardEvent ?? dom.Event)('keydown', {
      bubbles: true,
      cancelable: true,
    }) as KeyboardEvent;
    Object.defineProperty(rEvent, 'key', { value: 'r' });
    checkbox!.dispatchEvent(rEvent);
    await flushUi();

    expect(checkbox!.hasAttribute('disabled')).toBe(false);
    expect(checkbox!.getAttribute('aria-disabled')).toBe('true');
    expect(dom.document.activeElement).toBe(checkbox);

    // Attempting to toggle checkbox via click or Space while pending is blocked
    checkbox!.click();
    const spaceEvent = new (dom.KeyboardEvent ?? dom.Event)('keydown', {
      bubbles: true,
      cancelable: true,
    }) as KeyboardEvent;
    Object.defineProperty(spaceEvent, 'key', { value: ' ' });
    checkbox!.dispatchEvent(spaceEvent);
    await flushUi();
    expect(spaceEvent.defaultPrevented).toBe(true);
    expect(checkbox!.checked).toBe(false);

    // Request fails with HTTP 400 -> focus stays on checkbox
    resolveMutation!(
      new Response(JSON.stringify({ error: 'Restore rejected' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushUi();

    expect(checkbox!.getAttribute('aria-disabled')).toBe('false');
    expect(dom.document.activeElement).toBe(checkbox);

    // Press 'l' (boost) while focused on row checkbox -> same aria-disabled retention on failure
    const lEvent = new (dom.KeyboardEvent ?? dom.Event)('keydown', {
      bubbles: true,
      cancelable: true,
    }) as KeyboardEvent;
    Object.defineProperty(lEvent, 'key', { value: 'l' });
    checkbox!.dispatchEvent(lEvent);
    await flushUi();

    expect(checkbox!.hasAttribute('disabled')).toBe(false);
    expect(checkbox!.getAttribute('aria-disabled')).toBe('true');
    expect(dom.document.activeElement).toBe(checkbox);

    resolveMutation!(
      new Response(JSON.stringify({ error: 'Boost rejected' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushUi();

    expect(checkbox!.getAttribute('aria-disabled')).toBe('false');
    expect(dom.document.activeElement).toBe(checkbox);
  });

  it('restores focus to the next recovery card link or empty-state region when archiving a preference removes cards, and blocks offline archive clicks', async () => {
    let remainingArticles = [
      {
        ...makeRecoveryArticle(2),
        matchedFeatures: [
          {
            id: 'pref-crypto',
            type: 'topic',
            label: 'topic:crypto',
            contribution: -1.5,
            active: true,
          },
        ],
      },
      {
        ...makeRecoveryArticle(4),
        matchedFeatures: [
          {
            id: 'pref-sponsored',
            type: 'phrase',
            label: 'phrase:sponsored',
            contribution: -1.1,
            active: true,
          },
        ],
      },
    ];

    let archiveCalls = 0;
    mocks.fetchWithCsrf.mockImplementation(async (input: string) => {
      if (input.startsWith('/api/article-state/recovery')) {
        return new Response(
          JSON.stringify({
            articles: remainingArticles,
            nextCursor: null,
            reasonCounts: {
              actionable: remainingArticles.length,
              all: remainingArticles.length,
              preference_model: remainingArticles.length,
              manual_hide: 0,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: remainingArticles.length,
              },
            ],
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }
      if (input === '/api/settings') {
        archiveCalls += 1;
        remainingArticles = remainingArticles.slice(1);
        return new Response(
          JSON.stringify({ success: true, restoredCount: 1 }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }
      return new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const target = dom.document.getElementById('app')!;
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    // 1. Offline click on Archive fires zero /api/settings requests and shows offline toast
    const prevOnLine = globalThis.navigator.onLine;
    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    const firstArchiveBtn = dom.document.querySelector<HTMLButtonElement>(
      '[data-pref-id="pref-crypto"] button',
    );
    expect(firstArchiveBtn).not.toBeNull();
    firstArchiveBtn!.focus();
    firstArchiveBtn!.click();
    await flushUi();

    expect(archiveCalls).toBe(0);
    expect(mocks.addToast).toHaveBeenCalledWith(
      expect.stringContaining('offline'),
      'info',
    );

    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: prevOnLine,
    });
    mocks.addToast.mockClear();

    // 2. Online archive removes card 1 via loadRecovery({ silent: true }) -> focus moves to card 2 title link
    firstArchiveBtn!.focus();
    firstArchiveBtn!.click();
    await flushUi();

    expect(archiveCalls).toBe(1);
    const secondCardTitle = dom.document.getElementById(
      'recovery-title-rec-004',
    );
    expect(secondCardTitle).not.toBeNull();
    expect(dom.document.activeElement).toBe(secondCardTitle);
    expect(dom.document.activeElement).not.toBe(dom.document.body);

    // 3. Online archive removes the last remaining card -> focus moves to empty-state region (never body)
    const secondArchiveBtn = dom.document.querySelector<HTMLButtonElement>(
      '[data-pref-id="pref-sponsored"] button',
    );
    expect(secondArchiveBtn).not.toBeNull();
    secondArchiveBtn!.focus();
    secondArchiveBtn!.click();
    await flushUi();

    expect(archiveCalls).toBe(2);
    const emptyState = dom.document.querySelector(
      '[data-recovery-empty-state]',
    );
    expect(emptyState).not.toBeNull();
    expect(dom.document.activeElement).not.toBe(dom.document.body);
    expect(
      emptyState === dom.document.activeElement ||
        emptyState!.contains(dom.document.activeElement),
    ).toBe(true);
  });

  it('resets #main-content scroll before goto while preserving snapshot scrollTop, and falls back to openCachedArticle or error toast on silent-drop goto rejections', async () => {
    const item = makeRecoveryArticle(1);
    const beforeNavigateCallbacks: Array<
      (nav: { to?: { url: URL } | null }) => void
    > = [];
    mocks.beforeNavigateCallbacks = beforeNavigateCallbacks;

    mocks.fetchWithCsrf.mockImplementation(async (input: string) => {
      if (input.startsWith('/api/article-state/recovery')) {
        return new Response(
          JSON.stringify({
            articles: [item],
            nextCursor: null,
            reasonCounts: {
              actionable: 1,
              all: 1,
              preference_model: 0,
              manual_hide: 1,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: 1,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${input}`);
    });

    dom.document.body.innerHTML =
      '<main id="main-content"><div id="app"></div></main>';
    const mainEl = dom.document.getElementById('main-content') as HTMLElement;
    const target = dom.document.getElementById('app')!;
    const openCachedArticle = vi.fn().mockResolvedValue(undefined);

    let observedScrollDuringGoto: { top: number; left: number } | null = null;
    let shouldRejectGoto = false;
    mocks.goto.mockImplementation(async (href: string) => {
      observedScrollDuringGoto = {
        top: mainEl.scrollTop,
        left: mainEl.scrollLeft,
      };
      for (const cb of beforeNavigateCallbacks) {
        cb({ to: { url: new URL(href, 'http://localhost') } });
      }
      if (shouldRejectGoto) {
        throw new Error('Failed to fetch /articles/rec-1/__data.json');
      }
    });

    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map<unknown, unknown>([
        ['refreshFeedSidebar', vi.fn()],
        ['openCachedArticle', openCachedArticle],
      ]),
    }) as Record<string, unknown>;
    await flushUi();

    const articleLink = target.querySelector(
      `a[href^="/articles/${item.id}"]`,
    ) as HTMLAnchorElement;
    expect(articleLink).not.toBeNull();

    const dispatchPrimaryClick = (el: HTMLElement) => {
      const clickEvent = new dom.Event('click', {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(clickEvent, 'button', { value: 0 });
      el.dispatchEvent(clickEvent);
    };

    // 1) Successful navigation resets #main-content scrollTop/scrollLeft to 0 before goto while preserving snapshot scrollTop
    mainEl.scrollTop = 360;
    mainEl.scrollLeft = 10;
    dispatchPrimaryClick(articleLink);
    await flushUi();

    expect(observedScrollDuringGoto).toEqual({ top: 0, left: 0 });
    expect(openCachedArticle).not.toHaveBeenCalled();
    const savedSnap = JSON.parse(
      sessionStorage.getItem('feed-me-maybe:recovery-snapshot:/recovery')!,
    ) as { scrollTop: number; awaitingReaderReturn: boolean };
    expect(savedSnap.scrollTop).toBe(360);
    expect(savedSnap.awaitingReaderReturn).toBe(true);

    // 2) Silent drop: goto rejects -> restores scroll offsets and opens cached article modal
    shouldRejectGoto = true;
    mainEl.scrollTop = 290;
    mainEl.scrollLeft = 14;
    dispatchPrimaryClick(articleLink);
    await flushUi();

    expect(mainEl.scrollTop).toBe(290);
    expect(mainEl.scrollLeft).toBe(14);
    expect(openCachedArticle).toHaveBeenCalledTimes(1);
    expect(openCachedArticle.mock.calls[0]?.[0]).toMatchObject({
      id: item.id,
    });

    await svelteClient.unmount(mountedInstance);
    mountedInstance = null;

    // 3) Silent drop without openCachedArticle -> restores scroll offsets and shows error toast
    beforeNavigateCallbacks.length = 0;
    target.innerHTML = '';
    mountedInstance = svelteClient.mount(RecoveryPageComponent, {
      target,
      context: new Map<unknown, unknown>([['refreshFeedSidebar', vi.fn()]]),
    }) as Record<string, unknown>;
    await flushUi();

    mainEl.scrollTop = 215;
    mainEl.scrollLeft = 5;
    const linkNoModal = target.querySelector(
      `a[href^="/articles/${item.id}"]`,
    ) as HTMLAnchorElement;
    dispatchPrimaryClick(linkNoModal);
    await flushUi();

    expect(mainEl.scrollTop).toBe(215);
    expect(mainEl.scrollLeft).toBe(5);
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Could not open article offline',
      'error',
    );
  });

  it('preserves pre-flight idempotencyKey and queuedAt on timeout fallback and clears superseded outbox entries on online restore, boost, and Undo', async () => {
    const recoveryItems = [
      {
        ...makeRecoveryArticle(1),
        id: 'rec-life-1',
        hidden: true,
        hideReason: 'preference_model' as const,
      },
      {
        ...makeRecoveryArticle(2),
        id: 'rec-life-2',
        hidden: true,
        hideReason: 'manual_hide' as const,
      },
      {
        ...makeRecoveryArticle(3),
        id: 'rec-life-3',
        hidden: true,
        hideReason: 'preference_model' as const,
      },
    ];

    let now = 1_700_000_500_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const outboxEvents: Array<{ scope?: string }> = [];
    const onOutboxChanged = (event: Event) => {
      outboxEvents.push((event as CustomEvent<{ scope?: string }>).detail);
    };
    dom.window.addEventListener(
      'feed-me-maybe:outbox-changed',
      onOutboxChanged,
    );

    const postedBodies: Array<{
      articleIds?: string[];
      action?: string;
      idempotencyKey?: string;
      queuedAt?: number;
    }> = [];

    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url === '/api/article-state') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            articleIds?: string[];
            action?: string;
            idempotencyKey?: string;
            queuedAt?: number;
          };
          postedBodies.push(body);
          if (body.articleIds?.includes('rec-life-1')) {
            now += 15_000;
            throw new DOMException('Request timed out', 'TimeoutError');
          }
          return Response.json({
            operationId: `op-${body.action}-${body.articleIds?.join(',')}`,
            changes: (body.articleIds ?? []).map((articleId) => ({
              articleId,
              changed: true,
            })),
          });
        }
        if (url === '/api/article-state/undo') {
          return Response.json({
            restoredArticleIds: ['rec-life-3'],
            conflicts: [],
          });
        }
        return Response.json({
          articles: recoveryItems,
          nextCursor: null,
          reasonCounts: {
            actionable: recoveryItems.length,
            all: recoveryItems.length,
            preference_model: 1,
            manual_hide: 1,
            rejected: 1,
            hide_on_open: 0,
          },
          feeds: [
            {
              id: 'feed-alpha',
              title: 'Alpha Tech',
              enabled: true,
              count: recoveryItems.length,
            },
          ],
        });
      },
    );

    let component: ReturnType<typeof mount> | null = null;
    try {
      const target = dom.document.createElement('div');
      dom.document.body.appendChild(target);
      component = mount(RecoveryPageComponent, { target });
      await flushUi();

      // 1. Timed-out boost preserves pre-flight idempotencyKey and queuedAt in outbox
      const boostBtn = target.querySelector(
        '#boost-rec-life-1',
      ) as HTMLButtonElement | null;
      expect(boostBtn).not.toBeNull();
      boostBtn!.click();
      await flushUi();

      expect(postedBodies[0]).toMatchObject({
        articleIds: ['rec-life-1'],
        action: 'boost',
        queuedAt: 1_700_000_500_000,
      });
      const queuedAfterTimeout = (await memory.getAllRecords(
        'outbox',
      )) as OfflineMutation[];
      expect(queuedAfterTimeout).toHaveLength(1);
      expect(queuedAfterTimeout[0]).toMatchObject({
        articleId: 'rec-life-1',
        type: 'boost',
        idempotencyKey: postedBodies[0]?.idempotencyKey,
        queuedAt: 1_700_000_500_000,
      });

      // 2. Pre-existing superseded outbox entry for rec-life-2 is cleared on online restore
      await enqueueOfflineMutations('reader', [
        {
          articleId: 'rec-life-2',
          type: 'hide',
          queuedAt: now - 1_000,
        },
        {
          articleId: 'rec-life-3',
          type: 'thumbs_down',
          queuedAt: now - 1_000,
        },
      ]);
      outboxEvents.length = 0;

      const restoreBtn2 = target.querySelector(
        '#restore-rec-life-2',
      ) as HTMLButtonElement | null;
      expect(restoreBtn2).not.toBeNull();
      restoreBtn2!.click();
      await flushUi();

      let pending = (await memory.getAllRecords('outbox')) as OfflineMutation[];
      expect(pending.some((item) => item.articleId === 'rec-life-2')).toBe(
        false,
      );
      expect(outboxEvents.length).toBeGreaterThanOrEqual(1);

      // 3. Online boost on rec-life-3 clears superseded thumbs_down, then online Undo clears a stale restore entry
      outboxEvents.length = 0;
      const boostBtn3 = target.querySelector(
        '#boost-rec-life-3',
      ) as HTMLButtonElement | null;
      expect(boostBtn3).not.toBeNull();
      boostBtn3!.click();
      await flushUi();

      pending = (await memory.getAllRecords('outbox')) as OfflineMutation[];
      expect(pending.some((item) => item.articleId === 'rec-life-3')).toBe(
        false,
      );
      expect(outboxEvents.length).toBeGreaterThanOrEqual(1);

      // Enqueue a stale restore for rec-life-3 before clicking Undo on the boost
      await enqueueOfflineMutations('reader', [
        {
          articleId: 'rec-life-3',
          type: 'restore',
          queuedAt: now,
        },
      ]);
      outboxEvents.length = 0;
      const undoAction = toastCalls.at(-1)?.action;
      expect(undoAction?.label).toBe('Undo');
      await undoAction!.run();
      await flushUi();

      pending = (await memory.getAllRecords('outbox')) as OfflineMutation[];
      expect(pending.some((item) => item.articleId === 'rec-life-3')).toBe(
        false,
      );
      expect(outboxEvents.length).toBeGreaterThanOrEqual(1);
    } finally {
      if (component) {
        await unmount(component);
      }
      dom.window.removeEventListener(
        'feed-me-maybe:outbox-changed',
        onOutboxChanged,
      );
      dateNowSpy.mockRestore();
    }
  });

  it('renders [data-offline-banner] with offline vs online-fallback copy, refreshes automatically on online while preserving filters, and re-enables live actions', async () => {
    const now = 1_700_000_000_000;
    const matchedFeatures = [
      {
        id: 'pref-crypto',
        type: 'topic' as const,
        label: 'topic:crypto',
        contribution: -1.5,
        active: true,
      },
    ];
    const cachedArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(1, now),
      id: 'rec-offline-1',
      title: 'Zero-Knowledge Identity Proofs',
      hideReason: 'preference_model',
      matchedFeatures,
    };
    const liveArticle2: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(2, now - 1_000),
      id: 'rec-offline-2',
      title: 'Zero-Knowledge Enterprise Audit',
      hideReason: 'preference_model',
      matchedFeatures,
    };

    await cacheArticles('reader', [
      recoveryClient.toOfflineCacheArticle(cachedArticle, [
        { id: 'feed-alpha', title: 'Alpha Tech', enabled: true },
      ]),
    ]);

    mocks.page.url = new URL(
      'http://localhost/recovery?reason=preference_model&feedId=feed-alpha&q=Zero-Knowledge',
    );
    (navigator as { onLine: boolean }).onLine = false;

    const requestedUrls: string[] = [];
    const postedStateBodies: Array<{ articleIds?: string[]; action?: string }> =
      [];
    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        requestedUrls.push(url);
        if (url.startsWith('/api/article-state/recovery')) {
          return new Response(
            JSON.stringify({
              articles: [cachedArticle, liveArticle2],
              nextCursor: 'cursor-page-2',
              reasonCounts: {
                actionable: 2,
                all: 2,
                preference_model: 2,
                manual_hide: 0,
                rejected: 0,
                hide_on_open: 0,
              },
              feeds: [
                {
                  id: 'feed-alpha',
                  title: 'Alpha Tech',
                  enabled: true,
                  count: 2,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url === '/api/article-state') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            articleIds?: string[];
            action?: string;
          };
          postedStateBodies.push(body);
          return new Response(
            JSON.stringify({
              ok: true,
              operationId: `op-${body.action}-${postedStateBodies.length}`,
              updated: body.articleIds?.length ?? 0,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      },
    );

    const openCachedArticle = vi.fn(async () => undefined);
    const target = dom.document.getElementById('app')!;
    mountedInstance = mount(RecoveryPageComponent, {
      target,
      context: new Map([['openCachedArticle', openCachedArticle]]),
    });
    await flushUi();

    // 1. Offline banner renders with Offline cache badge, offline copy, and Refresh live list button
    const banner = target.querySelector('[data-offline-banner]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('Offline cache');
    expect(banner?.textContent).toContain('You’re offline.');
    const refreshBtn = target.querySelector(
      '[data-offline-refresh]',
    ) as HTMLButtonElement | null;
    expect(refreshBtn).not.toBeNull();
    expect(refreshBtn?.textContent).toContain('Refresh live list');

    // While offline, clicking title opens cached reader instead of navigating via goto
    const offlineTitleLink = target.querySelector(
      '#recovery-title-rec-offline-1',
    ) as HTMLAnchorElement | null;
    expect(offlineTitleLink).not.toBeNull();
    offlineTitleLink!.click();
    await flushUi();
    expect(openCachedArticle).toHaveBeenCalledTimes(1);
    expect(mocks.goto).not.toHaveBeenCalled();

    // 2. Going online fires automatic silent refresh preserving active filters
    (navigator as { onLine: boolean }).onLine = true;
    dom.window.dispatchEvent(new dom.Event('online'));
    await flushUi();

    expect(
      requestedUrls.some((u) => u.startsWith('/api/article-state/recovery')),
    ).toBe(true);
    const recoveryReqUrl = new URL(
      requestedUrls.find((u) => u.startsWith('/api/article-state/recovery'))!,
      'http://localhost',
    );
    expect(recoveryReqUrl.searchParams.get('reason')).toBe('preference_model');
    expect(recoveryReqUrl.searchParams.get('feedId')).toBe('feed-alpha');
    expect(recoveryReqUrl.searchParams.get('q')).toBe('Zero-Knowledge');

    // Banner is removed and live region announced the live load
    expect(target.querySelector('[data-offline-banner]')).toBeNull();
    expect(target.querySelector('p[role="status"]')?.textContent).toContain(
      '2 auto-hidden recovery articles',
    );

    // 3. AutoHideAttribution Archive button is now enabled
    const archiveBtnLive = target.querySelector(
      '[data-attribution-chip] button',
    ) as HTMLButtonElement | null;
    expect(archiveBtnLive?.getAttribute('aria-disabled')).toBe('false');

    // 4. Clicking article title navigates to /articles/[id] instead of openCachedArticle
    openCachedArticle.mockClear();
    const titleLink = target.querySelector(
      '#recovery-title-rec-offline-1',
    ) as HTMLAnchorElement | null;
    expect(titleLink).not.toBeNull();
    titleLink!.click();
    await flushUi();
    expect(mocks.goto).toHaveBeenCalledWith(
      expect.stringContaining('/articles/rec-offline-1'),
    );
    expect(openCachedArticle).not.toHaveBeenCalled();

    // 5. Restore and Keep & boost execute live API calls with Undo toasts instead of queuing offline
    const boostBtn = target.querySelector(
      '#boost-rec-offline-1',
    ) as HTMLButtonElement | null;
    expect(boostBtn).not.toBeNull();
    boostBtn!.click();
    await flushUi();

    expect(postedStateBodies).toContainEqual({
      articleIds: ['rec-offline-1'],
      action: 'boost',
      idempotencyKey: expect.any(String),
      queuedAt: expect.any(Number),
    });
    expect(toastCalls.at(-1)?.action?.label).toBe('Undo');

    const restoreBtn = target.querySelector(
      '#restore-rec-offline-2',
    ) as HTMLButtonElement | null;
    expect(restoreBtn).not.toBeNull();
    restoreBtn!.click();
    await flushUi();

    expect(postedStateBodies).toContainEqual({
      articleIds: ['rec-offline-2'],
      action: 'restore',
      idempotencyKey: expect.any(String),
      queuedAt: expect.any(Number),
    });
    expect(toastCalls.at(-1)?.action?.label).toBe('Undo');
    expect((await memory.getAllRecords('outbox')).length).toBe(0);
  });

  it('bypasses stale synthetic pageStore.data.offlineFallback on manual Refresh live list click and calls refreshAll()', async () => {
    const now = 1_700_000_000_000;
    const cachedArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(10, now),
      id: 'rec-synth-1',
      title: 'Cached Synthetic Story',
    };
    const liveArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(11, now),
      id: 'rec-synth-live',
      title: 'Fresh Live Recovery Story',
    };

    await cacheArticles('reader', [
      recoveryClient.toOfflineCacheArticle(cachedArticle, [
        { id: 'feed-alpha', title: 'Alpha Tech', enabled: true },
      ]),
    ]);

    // Boot online but with service worker synthetic envelope flag set
    (navigator as { onLine: boolean }).onLine = true;
    mocks.page.data.offlineFallback = true;

    let liveFetchCount = 0;
    mocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/article-state/recovery')) {
        liveFetchCount += 1;
        return new Response(
          JSON.stringify({
            articles: [liveArticle],
            nextCursor: null,
            reasonCounts: {
              actionable: 1,
              all: 1,
              preference_model: 1,
              manual_hide: 0,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: 1,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const target = dom.document.getElementById('app')!;
    mountedInstance = mount(RecoveryPageComponent, { target });
    await flushUi();

    // Initial boot respected synthetic envelope without calling live API
    expect(liveFetchCount).toBe(0);
    const banner = target.querySelector('[data-offline-banner]');
    expect(banner).not.toBeNull();
    // Online-fallback copy (distinct from offline copy)
    expect(banner?.textContent).not.toContain('You’re offline.');
    expect(banner?.textContent).toContain('resume once refreshed');

    // Click Refresh live list -> bypasses synthetic flag, fetches live data, clears banner, calls refreshAll()
    const refreshBtn = target.querySelector(
      '[data-offline-refresh]',
    ) as HTMLButtonElement | null;
    expect(refreshBtn).not.toBeNull();
    refreshBtn!.click();
    await flushUi();

    expect(liveFetchCount).toBe(1);
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(target.querySelector('[data-offline-banner]')).toBeNull();
    expect(target.textContent).toContain('Fresh Live Recovery Story');
  });

  it('refreshes on offline-sync-reconciled for matching scope, keeps offlineFallback on transient 503, respects session expiry, and cleans up listeners on unmount', async () => {
    const now = 1_700_000_000_000;
    const cachedArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(20, now),
      id: 'rec-reconcile-1',
      title: 'Transient Fallback Story',
    };
    const liveArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(21, now),
      id: 'rec-reconcile-live',
      title: 'Reconciled Live Story',
    };

    await cacheArticles('reader', [
      recoveryClient.toOfflineCacheArticle(cachedArticle, [
        { id: 'feed-alpha', title: 'Alpha Tech', enabled: true },
      ]),
    ]);

    (navigator as { onLine: boolean }).onLine = true;
    let shouldFail = true;
    let recoveryFetches = 0;
    mocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/article-state/recovery')) {
        recoveryFetches += 1;
        if (shouldFail) {
          return new Response(JSON.stringify({ error: 'Upstream busy' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            articles: [liveArticle],
            nextCursor: null,
            reasonCounts: {
              actionable: 1,
              all: 1,
              preference_model: 1,
              manual_hide: 0,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: 1,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const target = dom.document.getElementById('app')!;
    mountedInstance = mount(RecoveryPageComponent, { target });
    await flushUi();

    // Transient 503 enters offline fallback with online-fallback banner copy
    expect(recoveryFetches).toBe(1);
    expect(target.querySelector('[data-offline-banner]')).not.toBeNull();
    expect(
      target.querySelector('[data-offline-banner]')?.textContent,
    ).toContain('resume once refreshed');

    // Offline event updates banner copy to offline state
    (navigator as { onLine: boolean }).onLine = false;
    dom.window.dispatchEvent(new dom.Event('offline'));
    await flushUi();
    expect(
      target.querySelector('[data-offline-banner]')?.textContent,
    ).toContain('You’re offline.');

    // Back online while server still returns 503 -> keeps offlineFallback and banner
    (navigator as { onLine: boolean }).onLine = true;
    dom.window.dispatchEvent(new dom.Event('online'));
    await flushUi();
    expect(recoveryFetches).toBe(2);
    expect(target.querySelector('[data-offline-banner]')).not.toBeNull();

    // Respects session expiration guard: no fetch when session is expired
    markSessionExpired();
    shouldFail = false;
    dom.window.dispatchEvent(
      new dom.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
        detail: { scope: 'reader' },
      }),
    );
    await flushUi();
    expect(recoveryFetches).toBe(2);
    clearSessionExpired();

    // Ignores mismatched scope
    dom.window.dispatchEvent(
      new dom.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
        detail: { scope: 'other-user' },
      }),
    );
    await flushUi();
    expect(recoveryFetches).toBe(2);

    // Matching scope triggers live refresh and clears banner
    dom.window.dispatchEvent(
      new dom.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
        detail: { scope: 'reader' },
      }),
    );
    await flushUi();
    expect(recoveryFetches).toBe(3);
    expect(target.querySelector('[data-offline-banner]')).toBeNull();
    expect(target.textContent).toContain('Reconciled Live Story');

    // Unmount cleans up listeners (subsequent events trigger no fetches)
    await unmount(mountedInstance);
    mountedInstance = null;
    dom.window.dispatchEvent(new dom.Event('online'));
    dom.window.dispatchEvent(
      new dom.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
        detail: { scope: 'reader' },
      }),
    );
    await flushUi();
    expect(recoveryFetches).toBe(3);
  });

  it('emits outbox-changed on offline recovery restore/boost, invalidates reader counts on offline undo, surfaces boost warnings with fallback watermark, and shows storage-full toast on QuotaExceededError', async () => {
    const items = [
      makeRecoveryArticle(0),
      makeRecoveryArticle(1),
      makeRecoveryArticle(2),
    ];
    let undoStatus = 503;
    const boostCreatedAt = 1_700_500_000_000;

    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url.startsWith('/api/article-state/recovery')) {
          return Response.json({
            articles: items,
            nextCursor: null,
            reasonCounts: {
              actionable: 2,
              all: 3,
              preference_model: 1,
              manual_hide: 1,
              rejected: 1,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: 3,
              },
            ],
          });
        }
        if (url === '/api/article-state' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as {
            articleIds: string[];
            action: 'restore' | 'boost';
          };
          return Response.json({
            operationId: `op-${body.action}-${body.articleIds[0]}`,
            ...(body.action === 'boost'
              ? { warning: '  Preference model update delayed  ' }
              : {}),
            changes: body.articleIds.map((articleId) => ({
              articleId,
              changed: true,
              createdAt: boostCreatedAt,
            })),
          });
        }
        if (url === '/api/article-state/undo' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({ error: 'Service unavailable' }),
            {
              status: undoStatus,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const outboxEvents: Array<{ scope?: string }> = [];
    const onOutboxChanged = (event: Event) => {
      outboxEvents.push(
        ((event as CustomEvent<{ scope?: string }>).detail ?? {}) as {
          scope?: string;
        },
      );
    };
    dom.window.addEventListener(OFFLINE_OUTBOX_CHANGED_EVENT, onOutboxChanged);

    try {
      const target = dom.document.getElementById('app')!;
      mountedInstance = mount(RecoveryPageComponent, {
        target,
        context: new Map([['refreshFeedSidebar', vi.fn()]]),
      }) as Record<string, unknown>;
      await flushUi();

      // 1. Online boost surfaces trimmed result.warning and advances fallback watermark
      (
        target.querySelector(`#boost-${items[0].id}`) as HTMLButtonElement
      ).click();
      await flushUi();

      expect(
        toastCalls.some(
          (call) =>
            call.message === 'Preference model update delayed' &&
            call.type === 'warning',
        ),
      ).toBe(true);
      expect(await getServerStateWatermark('reader')).toBe(boostCreatedAt);

      // 2. Offline undo invalidates reader counts and emits outbox-changed
      const undoToast = [...toastCalls]
        .reverse()
        .find((call) => call.action?.label === 'Undo');
      expect(undoToast?.action).toBeDefined();
      mocks.invalidate.mockClear();
      outboxEvents.length = 0;
      undoStatus = 503;

      await undoToast!.action!.run();
      await flushUi();

      expect(mocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
      expect(outboxEvents).toEqual([{ scope: 'reader' }]);

      // 3. Offline restore emits feed-me-maybe:outbox-changed after queuing
      (navigator as { onLine: boolean }).onLine = false;
      outboxEvents.length = 0;
      (
        target.querySelector(`#restore-${items[1].id}`) as HTMLButtonElement
      ).click();
      await flushUi();
      expect(outboxEvents).toEqual([{ scope: 'reader' }]);

      // 4. QuotaExceededError on offline recovery mutation shows storage-full toast
      const quotaSpy = vi
        .spyOn(memory, 'commitOutboxBatch')
        .mockRejectedValue(
          new DOMException('Quota exceeded', 'QuotaExceededError'),
        );
      toastCalls.length = 0;
      (
        target.querySelector(`#restore-${items[0].id}`) as HTMLButtonElement
      ).click();
      await flushUi();

      expect(toastCalls.at(-1)).toMatchObject({
        message: OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
        type: 'error',
      });

      // 5. QuotaExceededError on offline recovery undo shows storage-full toast
      toastCalls.length = 0;
      await undoToast!.action!.run();
      await flushUi();

      expect(toastCalls.at(-1)).toMatchObject({
        message: OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
        type: 'error',
      });
      quotaSpy.mockRestore();
    } finally {
      (navigator as { onLine: boolean }).onLine = true;
      dom.window.removeEventListener(
        OFFLINE_OUTBOX_CHANGED_EVENT,
        onOutboxChanged,
      );
    }
  });

  it('keeps offline-restored article absent from DOM and sessionStorage across pre-replay reconnect and refreshes on post-replay OFFLINE_SYNC_RECONCILED_EVENT', async () => {
    const now = 1_700_000_000_000;
    const restoredArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(30, now),
      id: 'rec-off-restore-1',
      title: 'Offline Restored Story',
      hideReason: 'preference_model',
    };
    const remainingArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(31, now - 1000),
      id: 'rec-off-restore-2',
      title: 'Still Hidden Story',
      hideReason: 'preference_model',
    };
    const postSyncArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(32, now - 2000),
      id: 'rec-off-restore-3',
      title: 'Authoritative Post-Sync Story',
      hideReason: 'manual_hide',
    };

    await cacheArticles('reader', [
      recoveryClient.toOfflineCacheArticle(restoredArticle, [
        { id: 'feed-alpha', title: 'Alpha Tech', enabled: true },
      ]),
      recoveryClient.toOfflineCacheArticle(remainingArticle, [
        { id: 'feed-alpha', title: 'Alpha Tech', enabled: true },
      ]),
    ]);

    (navigator as { onLine: boolean }).onLine = false;
    let replayed = false;
    let recoveryFetches = 0;
    mocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/article-state/recovery')) {
        recoveryFetches += 1;
        if (!replayed) {
          // Pre-replay server payload still includes the offline-restored article
          return new Response(
            JSON.stringify({
              articles: [restoredArticle, remainingArticle],
              nextCursor: null,
              reasonCounts: {
                actionable: 2,
                all: 2,
                preference_model: 2,
                manual_hide: 0,
                rejected: 0,
                hide_on_open: 0,
              },
              feeds: [
                {
                  id: 'feed-alpha',
                  title: 'Alpha Tech',
                  enabled: true,
                  count: 2,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            articles: [remainingArticle, postSyncArticle],
            nextCursor: null,
            reasonCounts: {
              actionable: 2,
              all: 2,
              preference_model: 1,
              manual_hide: 1,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: 2,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const target = dom.document.getElementById('app')!;
    mountedInstance = mount(RecoveryPageComponent, { target });
    await flushUi();

    expect(recoveryFetches).toBe(0);
    expect(target.querySelector('[data-offline-banner]')).not.toBeNull();
    expect(target.textContent).toContain('Offline Restored Story');
    expect(target.textContent).toContain('Still Hidden Story');

    // Restore article offline -> queues pending restore mutation
    const restoreBtn = target.querySelector(
      '#restore-rec-off-restore-1',
    ) as HTMLButtonElement | null;
    expect(restoreBtn).not.toBeNull();
    restoreBtn!.click();
    await flushUi();

    expect(target.textContent).not.toContain('Offline Restored Story');
    expect(target.textContent).toContain('Still Hidden Story');

    // Reconnect with pre-replay server response
    (navigator as { onLine: boolean }).onLine = true;
    dom.window.dispatchEvent(new dom.Event('online'));
    await flushUi();

    expect(recoveryFetches).toBe(1);
    expect(target.querySelector('[data-offline-banner]')).toBeNull();
    expect(target.textContent).not.toContain('Offline Restored Story');
    expect(target.textContent).toContain('Still Hidden Story');
    expect(
      target.querySelector('[data-reason-filter="actionable"]')?.textContent,
    ).toContain('1');

    const preReplaySnapshotRaw = sessionStorage.getItem(
      'feed-me-maybe:recovery-snapshot:/recovery',
    );
    expect(preReplaySnapshotRaw).not.toBeNull();
    const preReplaySnapshot = JSON.parse(preReplaySnapshotRaw!);
    expect(preReplaySnapshot.articles.map((a: { id: string }) => a.id)).toEqual(
      ['rec-off-restore-2'],
    );
    expect(preReplaySnapshot.reasonCounts.actionable).toBe(1);
    expect(preReplaySnapshot.reasonCounts.preference_model).toBe(1);

    // Outbox replay completes and layout dispatches OFFLINE_SYNC_RECONCILED_EVENT while offlineFallback is false
    memory.stores.get('outbox')!.clear();
    replayed = true;
    dom.window.dispatchEvent(
      new dom.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
        detail: { scope: 'reader' },
      }),
    );
    await flushUi();

    expect(recoveryFetches).toBe(2);
    expect(target.textContent).not.toContain('Offline Restored Story');
    expect(target.textContent).toContain('Still Hidden Story');
    expect(target.textContent).toContain('Authoritative Post-Sync Story');
    expect(
      target.querySelector('[data-reason-filter="actionable"]')?.textContent,
    ).toContain('2');

    const postReplaySnapshot = JSON.parse(
      sessionStorage.getItem('feed-me-maybe:recovery-snapshot:/recovery')!,
    );
    expect(
      postReplaySnapshot.articles.map((a: { id: string }) => a.id),
    ).toEqual(['rec-off-restore-2', 'rec-off-restore-3']);
    expect(postReplaySnapshot.reasonCounts.actionable).toBe(2);
    expect(postReplaySnapshot.reasonCounts.manual_hide).toBe(1);
  });

  it('keeps offline Keep & Boost article absent from DOM and sessionStorage across pre-replay reconnect and post-replay OFFLINE_SYNC_RECONCILED_EVENT', async () => {
    const now = 1_700_000_000_000;
    const boostedArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(40, now),
      id: 'rec-off-boost-1',
      title: 'Offline Boosted Story',
      hideReason: 'preference_model',
    };
    const remainingArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(41, now - 1000),
      id: 'rec-off-boost-2',
      title: 'Remaining Hidden Story',
      hideReason: 'manual_hide',
    };

    await cacheArticles('reader', [
      recoveryClient.toOfflineCacheArticle(boostedArticle, [
        { id: 'feed-alpha', title: 'Alpha Tech', enabled: true },
      ]),
      recoveryClient.toOfflineCacheArticle(remainingArticle, [
        { id: 'feed-alpha', title: 'Alpha Tech', enabled: true },
      ]),
    ]);

    (navigator as { onLine: boolean }).onLine = false;
    let replayed = false;
    let recoveryFetches = 0;
    mocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/article-state/recovery')) {
        recoveryFetches += 1;
        return new Response(
          JSON.stringify({
            articles: replayed
              ? [remainingArticle]
              : [boostedArticle, remainingArticle],
            nextCursor: null,
            reasonCounts: replayed
              ? {
                  actionable: 1,
                  all: 1,
                  preference_model: 0,
                  manual_hide: 1,
                  rejected: 0,
                  hide_on_open: 0,
                }
              : {
                  actionable: 2,
                  all: 2,
                  preference_model: 1,
                  manual_hide: 1,
                  rejected: 0,
                  hide_on_open: 0,
                },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: replayed ? 1 : 2,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const target = dom.document.getElementById('app')!;
    mountedInstance = mount(RecoveryPageComponent, { target });
    await flushUi();

    const boostBtn = target.querySelector(
      '#boost-rec-off-boost-1',
    ) as HTMLButtonElement | null;
    expect(boostBtn).not.toBeNull();
    boostBtn!.click();
    await flushUi();

    expect(target.textContent).not.toContain('Offline Boosted Story');

    // Reconnect while server still returns pre-replay payload
    (navigator as { onLine: boolean }).onLine = true;
    dom.window.dispatchEvent(new dom.Event('online'));
    await flushUi();

    expect(recoveryFetches).toBe(1);
    expect(target.querySelector('[data-offline-banner]')).toBeNull();
    expect(target.textContent).not.toContain('Offline Boosted Story');
    expect(target.textContent).toContain('Remaining Hidden Story');

    const preReplaySnapshot = JSON.parse(
      sessionStorage.getItem('feed-me-maybe:recovery-snapshot:/recovery')!,
    );
    expect(preReplaySnapshot.articles.map((a: { id: string }) => a.id)).toEqual(
      ['rec-off-boost-2'],
    );
    expect(preReplaySnapshot.reasonCounts.actionable).toBe(1);
    expect(preReplaySnapshot.reasonCounts.preference_model).toBe(0);

    // Post-replay OFFLINE_SYNC_RECONCILED_EVENT refreshes with offlineFallback === false
    memory.stores.get('outbox')!.clear();
    replayed = true;
    dom.window.dispatchEvent(
      new dom.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
        detail: { scope: 'reader' },
      }),
    );
    await flushUi();

    expect(recoveryFetches).toBe(2);
    expect(target.textContent).not.toContain('Offline Boosted Story');
    expect(target.textContent).toContain('Remaining Hidden Story');
    const postReplaySnapshot = JSON.parse(
      sessionStorage.getItem('feed-me-maybe:recovery-snapshot:/recovery')!,
    );
    expect(
      postReplaySnapshot.articles.map((a: { id: string }) => a.id),
    ).toEqual(['rec-off-boost-2']);
    expect(postReplaySnapshot.reasonCounts.actionable).toBe(1);
  });

  it('filters pending restore and 401-blocked boost outbox entries on live loadRecovery and decrements reasonCounts', async () => {
    const now = 1_700_000_000_000;
    const pendingRestoreArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(50, now),
      id: 'rec-pending-restore',
      title: 'Pending Restore Story',
      hideReason: 'manual_hide',
    };
    const blockedBoostArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(51, now - 1000),
      id: 'rec-blocked-boost',
      title: 'Blocked 401 Boost Story',
      hideReason: 'preference_model',
    };
    const untouchedArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(52, now - 2000),
      id: 'rec-untouched',
      title: 'Untouched Hidden Story',
      hideReason: 'preference_model',
    };

    await enqueueOfflineMutations('reader', [
      {
        articleId: 'rec-pending-restore',
        type: 'restore',
        queuedAt: now,
      },
      {
        articleId: 'rec-blocked-boost',
        type: 'boost',
        queuedAt: now + 1,
        blockedStatus: 401,
      },
    ]);

    (navigator as { onLine: boolean }).onLine = true;
    mocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/article-state/recovery')) {
        return new Response(
          JSON.stringify({
            articles: [
              pendingRestoreArticle,
              blockedBoostArticle,
              untouchedArticle,
            ],
            nextCursor: null,
            reasonCounts: {
              actionable: 3,
              all: 3,
              preference_model: 2,
              manual_hide: 1,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: 3,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const target = dom.document.getElementById('app')!;
    mountedInstance = mount(RecoveryPageComponent, { target });
    await flushUi();

    expect(target.textContent).not.toContain('Pending Restore Story');
    expect(target.textContent).not.toContain('Blocked 401 Boost Story');
    expect(target.textContent).toContain('Untouched Hidden Story');
    expect(
      target.querySelector('[data-reason-filter="actionable"]')?.textContent,
    ).toContain('1');
    expect(
      target.querySelector('[data-reason-filter="preference_model"]')
        ?.textContent,
    ).toContain('1');
    expect(
      target.querySelector('[data-reason-filter="manual_hide"]')?.textContent,
    ).toContain('0');
    expect(
      target.querySelector('[data-reason-filter="all"]')?.textContent,
    ).toContain('1');
  });

  it('refreshes live recovery on OFFLINE_SYNC_RECONCILED_EVENT when offlineFallback is false while preserving scope, offline, and session-expiration guards', async () => {
    const now = 1_700_000_000_000;
    const initialArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(60, now),
      id: 'rec-live-sync-1',
      title: 'Initial Live Story',
    };
    const refreshedArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(61, now + 1000),
      id: 'rec-live-sync-2',
      title: 'Post-Sync Refreshed Story',
    };

    (navigator as { onLine: boolean }).onLine = true;
    let recoveryFetches = 0;
    mocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/article-state/recovery')) {
        recoveryFetches += 1;
        const item = recoveryFetches === 1 ? initialArticle : refreshedArticle;
        return new Response(
          JSON.stringify({
            articles: [item],
            nextCursor: null,
            reasonCounts: {
              actionable: 1,
              all: 1,
              preference_model: 1,
              manual_hide: 0,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: 1,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const target = dom.document.getElementById('app')!;
    mountedInstance = mount(RecoveryPageComponent, { target });
    await flushUi();

    expect(recoveryFetches).toBe(1);
    expect(target.querySelector('[data-offline-banner]')).toBeNull();
    expect(target.textContent).toContain('Initial Live Story');

    // Mismatched scope is ignored
    dom.window.dispatchEvent(
      new dom.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
        detail: { scope: 'other-user' },
      }),
    );
    await flushUi();
    expect(recoveryFetches).toBe(1);

    // Offline browser is ignored
    (navigator as { onLine: boolean }).onLine = false;
    dom.window.dispatchEvent(
      new dom.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
        detail: { scope: 'reader' },
      }),
    );
    await flushUi();
    expect(recoveryFetches).toBe(1);
    (navigator as { onLine: boolean }).onLine = true;

    // Expired session is ignored
    markSessionExpired();
    dom.window.dispatchEvent(
      new dom.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
        detail: { scope: 'reader' },
      }),
    );
    await flushUi();
    expect(recoveryFetches).toBe(1);
    clearSessionExpired();

    // Matching scope online and authorized triggers silent live refresh even with offlineFallback === false
    dom.window.dispatchEvent(
      new dom.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
        detail: { scope: 'reader' },
      }),
    );
    await flushUi();
    expect(recoveryFetches).toBe(2);
    expect(target.textContent).toContain('Post-Sync Refreshed Story');
    expect(target.textContent).not.toContain('Initial Live Story');
  });

  it('drops stale loadRecovery responses after awaiting reconciliation and falls back safely when IndexedDB throws', async () => {
    const now = 1_700_000_000_000;
    const staleArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(70, now),
      id: 'rec-stale-1',
      title: 'Stale Actionable Story',
      hideReason: 'preference_model',
    };
    const newerArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(71, now - 1000),
      id: 'rec-newer-manual',
      title: 'Newer Manual Story',
      hideReason: 'manual_hide',
    };

    (navigator as { onLine: boolean }).onLine = true;
    mocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/article-state/recovery')) {
        const isManual = url.includes('reason=manual_hide');
        return new Response(
          JSON.stringify({
            articles: [isManual ? newerArticle : staleArticle],
            nextCursor: null,
            reasonCounts: {
              actionable: 2,
              all: 2,
              preference_model: 1,
              manual_hide: 1,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: 2,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    // Pause the first outbox read during reconciliation to simulate a slow IDB read
    const originalGetAllRecords = memory.getAllRecords;
    const reconcileGate: { release: (() => void) | null } = { release: null };
    const firstReconcileStarted = new Promise<void>((resolve) => {
      let pausedOnce = false;
      memory.getAllRecords = async (name: string) => {
        if (name === 'outbox' && !pausedOnce) {
          pausedOnce = true;
          resolve();
          await new Promise<void>((release) => {
            reconcileGate.release = release;
          });
        }
        return originalGetAllRecords(name);
      };
    });

    try {
      const target = dom.document.getElementById('app')!;
      mountedInstance = mount(RecoveryPageComponent, { target });
      await firstReconcileStarted;

      // Switch filter while the first request is awaiting reconcileArticlesWithOfflineState
      const manualBtn = target.querySelector(
        '[data-reason-filter="manual_hide"]',
      ) as HTMLButtonElement | null;
      expect(manualBtn).not.toBeNull();
      manualBtn!.click();
      await flushUi();

      expect(target.textContent).toContain('Newer Manual Story');

      // Now release the stale request's reconciliation -> sequence check must drop it
      reconcileGate.release?.();
      await flushUi();
      expect(target.textContent).toContain('Newer Manual Story');
      expect(target.textContent).not.toContain('Stale Actionable Story');

      // IndexedDB unavailable during reconciliation -> safely falls back to fetched server articles
      memory.getAllRecords = async () => {
        throw new Error('IndexedDB unavailable');
      };
      const actionableBtn = target.querySelector(
        '[data-reason-filter="actionable"]',
      ) as HTMLButtonElement | null;
      expect(actionableBtn).not.toBeNull();
      actionableBtn!.click();
      await flushUi();

      expect(target.textContent).toContain('Stale Actionable Story');
      expect(target.querySelector('[data-offline-banner]')).toBeNull();
    } finally {
      reconcileGate.release?.();
      memory.getAllRecords = originalGetAllRecords;
    }
  });

  it('uses shallow goto with page state on reason, feed, search query, and reset filter changes', async () => {
    const mocks = globalThis.__recoveryPageTestMocks!;
    mocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/article-state/recovery')) {
        return new Response(
          JSON.stringify({
            articles: [],
            nextCursor: null,
            reasonCounts: {
              actionable: 1,
              all: 1,
              preference_model: 1,
              manual_hide: 0,
              rejected: 0,
              hide_on_open: 0,
              cleared: 0,
            },
            feeds: [{ id: 'feed-alpha', title: 'Alpha Feed', count: 1 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const target = dom.document.getElementById('app')!;
    mountedInstance = mount(RecoveryPageComponent, { target });
    await flushUi();
    mocks.goto.mockClear();

    // 1. Reason filter change
    const manualHideBtn = target.querySelector<HTMLButtonElement>(
      '[data-reason-filter="manual_hide"]',
    );
    expect(manualHideBtn).not.toBeNull();
    manualHideBtn!.click();
    await flushUi();

    expect(mocks.goto).toHaveBeenLastCalledWith(
      '/recovery?reason=manual_hide',
      {
        state: undefined,
        shallow: true,
        replace: true,
        reset: false,
      },
    );

    // 2. Feed filter change
    const feedSelect = target.querySelector<HTMLSelectElement>(
      '#recovery-feed-filter',
    );
    expect(feedSelect).not.toBeNull();
    Object.defineProperty(feedSelect!, 'value', {
      value: 'feed-alpha',
      writable: true,
      configurable: true,
    });
    feedSelect!.dispatchEvent(new dom.Event('change', { bubbles: true }));
    await flushUi();

    expect(mocks.goto).toHaveBeenLastCalledWith(
      '/recovery?reason=manual_hide&feedId=feed-alpha',
      {
        state: undefined,
        shallow: true,
        replace: true,
        reset: false,
      },
    );

    // 3. Search query change
    const searchEl = target.querySelector<HTMLInputElement>('#recovery-search');
    expect(searchEl).not.toBeNull();
    searchEl!.value = 'quantum';
    searchEl!.dispatchEvent(new dom.Event('input', { bubbles: true }));
    searchEl!
      .closest('form')!
      .dispatchEvent(
        new dom.Event('submit', { bubbles: true, cancelable: true }),
      );
    await flushUi();

    expect(mocks.goto).toHaveBeenLastCalledWith(
      '/recovery?reason=manual_hide&feedId=feed-alpha&q=quantum',
      {
        state: undefined,
        shallow: true,
        replace: true,
        reset: false,
      },
    );

    // 4. Reset all filters
    const resetBtn = Array.from(target.querySelectorAll('button')).find((btn) =>
      /reset filters/i.test(btn.textContent ?? ''),
    );
    expect(resetBtn).toBeDefined();
    mocks.page.url = new URL(
      'http://localhost/recovery?reason=manual_hide&feedId=feed-alpha&q=quantum',
    );
    resetBtn!.click();
    await flushUi();

    expect(mocks.goto).toHaveBeenLastCalledWith('/recovery', {
      state: undefined,
      shallow: true,
      replace: true,
      reset: false,
    });
  });

  it('hands off focus from #recovery-offline-refresh-button on silent online and OFFLINE_SYNC_RECONCILED_EVENT refreshes without stealing focus from #recovery-search', async () => {
    const now = Date.now();
    const cachedArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(30, now),
      id: 'rec-focus-cached',
      title: 'Cached Focus Story',
    };
    const liveArticle: recoveryClient.RecoveryArticle = {
      ...makeRecoveryArticle(31, now),
      id: 'rec-focus-live',
      title: 'Live Focus Story',
    };

    await cacheArticles('reader', [
      recoveryClient.toOfflineCacheArticle(cachedArticle, [
        { id: 'feed-alpha', title: 'Alpha Tech', enabled: true },
      ]),
    ]);

    let shouldFail = true;
    mocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/article-state/recovery')) {
        if (shouldFail) {
          return new Response(JSON.stringify({ error: 'Offline' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            articles: [liveArticle],
            nextCursor: null,
            reasonCounts: {
              actionable: 1,
              all: 1,
              preference_model: 1,
              manual_hide: 0,
              rejected: 0,
              hide_on_open: 0,
            },
            feeds: [
              {
                id: 'feed-alpha',
                title: 'Alpha Tech',
                enabled: true,
                count: 1,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const target = dom.document.getElementById('app')!;

    // Case 1: online while focused on #recovery-offline-refresh-button moves focus to first live article title
    (navigator as { onLine: boolean }).onLine = false;
    mountedInstance = mount(RecoveryPageComponent, { target });
    await flushUi();

    const refreshBtn1 = target.querySelector(
      '#recovery-offline-refresh-button',
    ) as HTMLButtonElement | null;
    expect(refreshBtn1).not.toBeNull();
    refreshBtn1!.focus();
    expect(dom.document.activeElement).toBe(refreshBtn1);

    shouldFail = false;
    (navigator as { onLine: boolean }).onLine = true;
    dom.window.dispatchEvent(new dom.Event('online'));
    await flushUi();

    expect(target.querySelector('[data-offline-banner]')).toBeNull();
    const liveTitleLink1 = target.querySelector(
      '#recovery-title-rec-focus-live',
    ) as HTMLAnchorElement | null;
    expect(liveTitleLink1).not.toBeNull();
    expect(dom.document.activeElement).toBe(liveTitleLink1);

    await unmount(mountedInstance);
    mountedInstance = null;

    // Case 2: OFFLINE_SYNC_RECONCILED_EVENT while focused on #recovery-offline-refresh-button moves focus to first live article title
    shouldFail = true;
    (navigator as { onLine: boolean }).onLine = true;
    mountedInstance = mount(RecoveryPageComponent, { target });
    await flushUi();

    const refreshBtn2 = target.querySelector(
      '#recovery-offline-refresh-button',
    ) as HTMLButtonElement | null;
    expect(refreshBtn2).not.toBeNull();
    refreshBtn2!.focus();
    expect(dom.document.activeElement).toBe(refreshBtn2);

    shouldFail = false;
    dom.window.dispatchEvent(
      new dom.CustomEvent(OFFLINE_SYNC_RECONCILED_EVENT, {
        detail: { scope: 'reader' },
      }),
    );
    await flushUi();

    expect(target.querySelector('[data-offline-banner]')).toBeNull();
    const liveTitleLink2 = target.querySelector(
      '#recovery-title-rec-focus-live',
    ) as HTMLAnchorElement | null;
    expect(liveTitleLink2).not.toBeNull();
    expect(dom.document.activeElement).toBe(liveTitleLink2);

    await unmount(mountedInstance);
    mountedInstance = null;

    // Case 3: online while focused on #recovery-search keeps focus on #recovery-search
    shouldFail = true;
    (navigator as { onLine: boolean }).onLine = false;
    mountedInstance = mount(RecoveryPageComponent, { target });
    await flushUi();

    expect(target.querySelector('[data-offline-banner]')).not.toBeNull();
    const searchInput = target.querySelector(
      '#recovery-search',
    ) as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();
    searchInput!.focus();
    expect(dom.document.activeElement).toBe(searchInput);

    shouldFail = false;
    (navigator as { onLine: boolean }).onLine = true;
    dom.window.dispatchEvent(new dom.Event('online'));
    await flushUi();

    expect(target.querySelector('[data-offline-banner]')).toBeNull();
    expect(dom.document.activeElement).toBe(searchInput);
  });
});
