import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import type { OfflineArticle } from '#lib/offline/index.ts';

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
    async putMetaValue(key: string, value: string | number) {
      meta.set(key, value);
    },
    async clearOfflineStores() {
      for (const records of stores.values()) records.clear();
      meta.clear();
    },
    async putRecords(name: string, records: unknown[]) {
      const store = stores.get(name)!;
      for (const record of records) store.set(keyFor(record), record);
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
    async settleOutboxReplay() {},
  };
});

const navMocks = vi.hoisted(() => ({
  beforeNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/saved'),
    data: {
      sessionId: 'sess-1',
      userId: 'reader',
      feeds: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
      },
    } as Record<string, unknown>,
  },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/offline/db.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/db.ts')>();
  return Object.assign(memory, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});

import SavedPage from './+page.svelte';

function createStorageMock(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('/saved +page.svelte feed token notice focus handoff', () => {
  let env: DomTestEnv;
  let mainEl: HTMLElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    memory.reset();
    env = setupDomTestEnv();
    Object.defineProperty(env.window, 'location', {
      value: new URL('http://localhost/saved'),
      configurable: true,
    });
    pageState.page.url = new URL('http://localhost/saved');
    mainEl = env.document.createElement('main');
    mainEl.id = 'main-content';
    env.container.appendChild(mainEl);
    vi.stubGlobal('localStorage', createStorageMock());
    vi.stubGlobal('sessionStorage', createStorageMock());
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    env.cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('moves focus to the first saved article card link when dismissing the feed token notice', async () => {
    const firstArticle: OfflineArticle = {
      id: 'saved-focus-1',
      url: 'https://example.com/saved-focus-1',
      title: 'First Saved Story',
      feed_id: 'feed-1',
      feed_title: 'Feed One',
      feed_enabled: true,
      read: false,
      saved: true,
      thumbs_up: false,
      hidden: false,
    };

    mounted = mount(SavedPage, {
      target: mainEl,
      props: {
        data: {
          articles: [firstArticle],
          page: 1,
          totalPages: 1,
          totalArticles: 1,
          initialHasMore: false,
          nextCursor: null,
          snapshotAt: 1_727_000_020_000,
          snapshotRevision: 1,
          serverStateAt: 1_727_000_020_000,
          offlineFallback: false,
        },
      },
    });
    flushSync();

    const callout = env.container.querySelector(
      '[data-saved-feed-token-callout]',
    ) as HTMLElement;
    expect(callout).toBeTruthy();
    const dismissBtn = Array.from(callout.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    ) as HTMLButtonElement;
    expect(dismissBtn).toBeTruthy();

    const firstCardAnchor = env.container.querySelector(
      '#article-saved-focus-1 .article-card-link',
    ) as HTMLAnchorElement;
    expect(firstCardAnchor).toBeTruthy();

    dismissBtn.focus();
    dismissBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(
        env.container.querySelector('[data-saved-feed-token-callout]'),
      ).toBeNull();
      expect(env.document.activeElement).toBe(firstCardAnchor);
    });
  });

  it('moves focus to the All filter button when dismissing the feed token notice on an empty saved list', async () => {
    mounted = mount(SavedPage, {
      target: mainEl,
      props: {
        data: {
          articles: [],
          page: 1,
          totalPages: 1,
          totalArticles: 0,
          initialHasMore: false,
          nextCursor: null,
          snapshotAt: 1_727_000_020_000,
          snapshotRevision: 1,
          serverStateAt: 1_727_000_020_000,
          offlineFallback: false,
        },
      },
    });
    flushSync();

    const callout = env.container.querySelector(
      '[data-saved-feed-token-callout]',
    ) as HTMLElement;
    expect(callout).toBeTruthy();
    const dismissBtn = Array.from(callout.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    ) as HTMLButtonElement;
    expect(dismissBtn).toBeTruthy();

    const allFilterBtn = Array.from(
      env.container.querySelectorAll(
        '[aria-label="Filter saved articles"] button',
      ),
    ).find((btn) => btn.textContent?.trim() === 'All') as HTMLButtonElement;
    expect(allFilterBtn).toBeTruthy();

    dismissBtn.focus();
    dismissBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(
        env.container.querySelector('[data-saved-feed-token-callout]'),
      ).toBeNull();
      expect(env.document.activeElement).toBe(allFilterBtn);
    });
  });
});
