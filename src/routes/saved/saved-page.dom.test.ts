import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import type { OfflineArticle } from '#lib/offline/index.ts';
import { SESSION_FEED_TOKEN_STORAGE_KEY } from '#lib/syndication.ts';

const memory = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>();
  const meta = new Map<string, string | number>();
  const keyFor = (_store: string, record: unknown) => {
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
      for (const record of records) store.set(keyFor(name, record), record);
    },
    async replaceRecords(name: string, records: unknown[], removed: string[]) {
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
      for (const record of records) store.set(keyFor('outbox', record), record);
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
vi.mock('#lib/offline/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/db.ts')>();
  return Object.assign(memory, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});

import {
  clearSessionExpired,
  isSessionExpired,
  subscribeSessionAuth,
} from '#lib/client/session-auth.ts';
import {
  activateOfflineUser,
  cacheArticles,
  clearOnlineSaves,
  enqueueOfflineMutation,
  getCachedArticles,
  OFFLINE_ARTICLES_CHANGED_EVENT,
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
  SAVED_FEED_TOKEN_CALLOUT_DISMISSED_STORAGE_KEY,
} from '#lib/offline/index.ts';
import SavedPage from './+page.svelte';

class MemoryStorage implements Storage {
  private entries = new Map<string, string>();

  get length(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  getItem(key: string): string | null {
    return this.entries.has(key) ? this.entries.get(key)! : null;
  }

  key(index: number): string | null {
    return [...this.entries.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.entries.delete(key);
  }

  setItem(key: string, value: string): void {
    this.entries.set(key, String(value));
  }
}

function makeSavedArticle(
  id: string,
  overrides: Partial<OfflineArticle> = {},
): OfflineArticle {
  return {
    id,
    feed_id: 'feed-1',
    feed_title: 'Systems Weekly',
    url: `https://example.com/${id}`,
    title: `Article ${id}`,
    summary: `Summary for ${id}`,
    saved: true,
    saved_at: 1_710_000_000_000,
    read: false,
    hidden: false,
    published_at: 1_710_000_000_000,
    fetched_at: 1_710_000_000_000,
    updated_at: 1_710_000_000_000,
    ...overrides,
  };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await tick();
    await Promise.resolve();
  }
}

describe('/saved page callout dismissal, header feed actions, and offline in-progress reconciliation', () => {
  let env: DomTestEnv;
  let localStorageMock: MemoryStorage;
  let sessionStorageMock: MemoryStorage;
  let mounted: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    env = setupDomTestEnv();
    memory.reset();
    clearOnlineSaves();
    navMocks.goto.mockReset();
    csrfMocks.fetchWithCsrf.mockReset();
    localStorageMock = new MemoryStorage();
    sessionStorageMock = new MemoryStorage();
    vi.stubGlobal('localStorage', localStorageMock);
    vi.stubGlobal('sessionStorage', sessionStorageMock);
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Object.defineProperty(env.window, 'localStorage', {
      value: localStorageMock,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(env.window, 'sessionStorage', {
      value: sessionStorageMock,
      configurable: true,
      writable: true,
    });
    pageState.page.url = new URL('http://localhost/saved');
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    env.cleanup();
  });

  it('persists feed token callout dismissal across remounts, uses neutral tonal styling, and resets on private data clear', async () => {
    const baseData = {
      articles: [makeSavedArticle('a-1')],
      page: 1,
      totalPages: 1,
      totalArticles: 1,
      initialHasMore: false,
      nextCursor: null,
      unreadOnly: false,
      inProgressOnly: false,
      sort: 'newest' as const,
      snapshotAt: 1_710_000_000_000,
    };

    mounted = mount(SavedPage, {
      target: env.container,
      props: { data: baseData },
    });
    flushSync();
    await flushMicrotasks();

    const callout = env.container.querySelector(
      '[data-saved-feed-token-callout]',
    );
    expect(callout).not.toBeNull();
    expect(callout?.className).toContain('fmm-callout');
    expect(callout?.className).not.toContain('border-l-warning-400');

    const builderLink = callout?.querySelector('a');
    expect(builderLink?.textContent?.trim()).toBe('Open Feed URL Builder');
    expect(builderLink?.className).toContain('preset-tonal');
    expect(builderLink?.className).not.toContain('preset-filled-primary-500');

    const dismissButton = callout?.querySelector('button');
    expect(dismissButton?.textContent?.trim()).toBe('Dismiss');
    dismissButton?.click();
    flushSync();
    await flushMicrotasks();

    expect(
      env.container.querySelector('[data-saved-feed-token-callout]'),
    ).toBeNull();
    expect(
      localStorageMock.getItem(SAVED_FEED_TOKEN_CALLOUT_DISMISSED_STORAGE_KEY),
    ).toBe('1');

    // Simulate reload / navigation by unmounting and remounting
    await unmount(mounted);
    mounted = null;
    env.container.innerHTML = '';

    mounted = mount(SavedPage, {
      target: env.container,
      props: { data: baseData },
    });
    flushSync();
    await flushMicrotasks();

    expect(
      env.container.querySelector('[data-saved-feed-token-callout]'),
    ).toBeNull();

    // Private data clear resets the stored dismissal key and cached feed token
    sessionStorageMock.setItem(
      SESSION_FEED_TOKEN_STORAGE_KEY,
      'fmm_secret_token_123456',
    );
    env.window.dispatchEvent(
      new env.window.Event(OFFLINE_PRIVATE_DATA_CLEARED_EVENT),
    );
    flushSync();
    await flushMicrotasks();

    expect(
      localStorageMock.getItem(SAVED_FEED_TOKEN_CALLOUT_DISMISSED_STORAGE_KEY),
    ).toBeNull();
    expect(
      env.container.querySelector('[data-saved-feed-token-callout]'),
    ).not.toBeNull();
  });

  it('guards against restricted localStorage errors without throwing', async () => {
    const throwingStorage: Storage = {
      length: 0,
      clear() {
        throw new Error('storage disabled');
      },
      getItem() {
        throw new Error('storage disabled');
      },
      key() {
        throw new Error('storage disabled');
      },
      removeItem() {
        throw new Error('storage disabled');
      },
      setItem() {
        throw new Error('storage disabled');
      },
    };
    vi.stubGlobal('localStorage', throwingStorage);
    Object.defineProperty(env.window, 'localStorage', {
      value: throwingStorage,
      configurable: true,
      writable: true,
    });

    mounted = mount(SavedPage, {
      target: env.container,
      props: {
        data: {
          articles: [],
          page: 1,
          totalPages: 1,
          totalArticles: 0,
          initialHasMore: false,
          nextCursor: null,
          snapshotAt: 1_710_000_000_000,
        },
      },
    });
    flushSync();
    await flushMicrotasks();

    const dismissButton = env.container.querySelector(
      '[data-saved-feed-token-callout] button',
    ) as HTMLButtonElement | null;
    expect(dismissButton).not.toBeNull();
    expect(() => {
      dismissButton?.click();
      flushSync();
    }).not.toThrow();
    expect(
      env.container.querySelector('[data-saved-feed-token-callout]'),
    ).toBeNull();

    expect(() => {
      env.window.dispatchEvent(
        new env.window.Event(OFFLINE_PRIVATE_DATA_CLEARED_EVENT),
      );
      flushSync();
    }).not.toThrow();
    expect(
      env.container.querySelector('[data-saved-feed-token-callout]'),
    ).not.toBeNull();
  });

  it('hides Copy feed URL, relabels Get feed URL to All saved feed URL, and scopes callout copy on /saved?inProgress=1', async () => {
    sessionStorageMock.setItem(
      SESSION_FEED_TOKEN_STORAGE_KEY,
      'fmm_valid_token_987654',
    );
    pageState.page.url = new URL('http://localhost/saved?inProgress=1');

    mounted = mount(SavedPage, {
      target: env.container,
      props: {
        data: {
          articles: [],
          page: 1,
          totalPages: 1,
          totalArticles: 0,
          initialHasMore: false,
          nextCursor: null,
          unreadOnly: false,
          inProgressOnly: true,
          sort: 'newest',
          snapshotAt: 1_710_000_000_000,
        },
      },
    });
    flushSync();
    await flushMicrotasks();

    expect(env.container.querySelector('[data-copy-saved-feed]')).toBeNull();
    expect(
      env.container
        .querySelector('[data-get-saved-feed-url]')
        ?.textContent?.trim(),
    ).toBe('All saved feed URL');
    expect(
      env.container
        .querySelector('[data-get-saved-feed-url]')
        ?.getAttribute('href'),
    ).toBe('/settings/tokens?stream=saved&format=rss');

    // Without cached token on /saved?inProgress=1, callout clarifies RSS exports all saved articles
    await unmount(mounted);
    mounted = null;
    env.container.innerHTML = '';
    sessionStorageMock.clear();

    mounted = mount(SavedPage, {
      target: env.container,
      props: {
        data: {
          articles: [],
          page: 1,
          totalPages: 1,
          totalArticles: 0,
          initialHasMore: false,
          nextCursor: null,
          unreadOnly: false,
          inProgressOnly: true,
          sort: 'newest',
          snapshotAt: 1_710_000_000_000,
        },
      },
    });
    flushSync();
    await flushMicrotasks();

    const calloutText =
      env.container.querySelector('[data-saved-feed-token-callout] p')
        ?.textContent ?? '';
    expect(calloutText).toContain('all saved articles');
    expect(calloutText).toContain('In progress');

    // On /saved (all) with a cached token, Copy feed URL renders and header link says Get feed URL
    await unmount(mounted);
    mounted = null;
    env.container.innerHTML = '';
    sessionStorageMock.setItem(
      SESSION_FEED_TOKEN_STORAGE_KEY,
      'fmm_valid_token_987654',
    );
    pageState.page.url = new URL('http://localhost/saved');

    mounted = mount(SavedPage, {
      target: env.container,
      props: {
        data: {
          articles: [],
          page: 1,
          totalPages: 1,
          totalArticles: 0,
          initialHasMore: false,
          nextCursor: null,
          unreadOnly: false,
          inProgressOnly: false,
          sort: 'newest',
          snapshotAt: 1_710_000_000_000,
        },
      },
    });
    flushSync();
    await flushMicrotasks();

    expect(
      env.container.querySelector('[data-copy-saved-feed]'),
    ).not.toBeNull();
    expect(
      env.container
        .querySelector('[data-get-saved-feed-url]')
        ?.textContent?.trim(),
    ).toBe('Get feed URL');
  });

  it('preserves active tag filter in saved feed URL, builder link, and callout text on /saved?tag=read-later', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    pageState.page.url = new URL('http://localhost/saved?tag=read-later');
    mounted = mount(SavedPage, {
      target: env.container,
      props: {
        data: {
          articles: [],
          page: 1,
          totalPages: 1,
          totalArticles: 0,
          initialHasMore: false,
          nextCursor: null,
          unreadOnly: false,
          inProgressOnly: false,
          activeTag: 'read-later',
          savedTags: [
            { tag: 'read-later', normalizedTag: 'read-later', count: 2 },
          ],
          sort: 'newest',
          snapshotAt: 1_710_000_000_000,
        },
      },
    });
    flushSync();
    await flushMicrotasks();

    expect(
      env.container
        .querySelector('[data-get-saved-feed-url]')
        ?.getAttribute('href'),
    ).toBe('/settings/tokens?stream=saved&format=rss&tag=read-later');
    const calloutText =
      env.container.querySelector('[data-saved-feed-token-callout] p')
        ?.textContent ?? '';
    expect(calloutText).toContain('#read-later');

    await unmount(mounted);
    mounted = null;
    env.container.innerHTML = '';
    sessionStorageMock.setItem(
      SESSION_FEED_TOKEN_STORAGE_KEY,
      'fmm_valid_token_987654',
    );
    pageState.page.url = new URL('http://localhost/saved?tag=read-later');

    mounted = mount(SavedPage, {
      target: env.container,
      props: {
        data: {
          articles: [],
          page: 1,
          totalPages: 1,
          totalArticles: 0,
          initialHasMore: false,
          nextCursor: null,
          unreadOnly: false,
          inProgressOnly: false,
          activeTag: 'read-later',
          savedTags: [
            { tag: 'read-later', normalizedTag: 'read-later', count: 2 },
          ],
          sort: 'newest',
          snapshotAt: 1_710_000_000_000,
        },
      },
    });
    flushSync();
    await flushMicrotasks();

    const copyBtn = env.container.querySelector(
      '[data-copy-saved-feed]',
    ) as HTMLButtonElement | null;
    expect(copyBtn).not.toBeNull();
    copyBtn?.click();
    await flushMicrotasks();
    expect(writeText).toHaveBeenCalledWith(
      'http://localhost/syndication/saved.rss?tag=read-later&token=fmm_valid_token_987654',
    );
  });

  it('reconciles and displays a saved article with a queued offline reading_checkpoint on /saved?inProgress=1 before sync completes', async () => {
    await activateOfflineUser('reader');
    const serverInProgress = makeSavedArticle('srv-1', {
      title: 'Server Synced In Progress',
      reading_progress_ratio: 0.42,
      reading_checkpoint_heading_id: 'sync-sec',
      reading_checkpoint_heading_text: 'Reconciling local checkpoints',
      reading_checkpoint_updated_at: 1_710_000_001_000,
    });
    const offlineCheckpointed = makeSavedArticle('offline-1', {
      title: 'Local-First Checkpoints in Browser Storage',
      saved: true,
    });

    await cacheArticles('reader', [serverInProgress, offlineCheckpointed]);
    await enqueueOfflineMutation('reader', {
      articleId: 'offline-1',
      type: 'reading_checkpoint',
      checkpoint: {
        ratio: 0.28,
        headingId: 'queued-offline',
        headingText: 'Queued offline',
        updatedAt: 1_710_000_005_000,
      },
    });

    pageState.page.url = new URL('http://localhost/saved?inProgress=1');
    mounted = mount(SavedPage, {
      target: env.container,
      props: {
        data: {
          articles: [serverInProgress],
          page: 1,
          totalPages: 1,
          totalArticles: 1,
          initialHasMore: false,
          nextCursor: null,
          unreadOnly: false,
          inProgressOnly: true,
          sort: 'newest',
          snapshotAt: 1_710_000_002_000,
        },
      },
    });
    flushSync();
    await flushMicrotasks(15);

    expect(env.container.textContent).toContain('Server Synced In Progress');
    expect(env.container.textContent).toContain(
      'Local-First Checkpoints in Browser Storage',
    );
  });

  it('retains pending unread offline saves on page 1 of /saved?unread=1 while excluding read cached saves', async () => {
    await activateOfflineUser('reader');
    const serverUnread = makeSavedArticle('srv-unread-1', {
      title: 'Server Unread Bookmark',
      read: false,
      saved: true,
    });
    const offlinePendingUnread = makeSavedArticle('offline-unread-1', {
      title: 'Queued Offline Unread Bookmark',
      read: false,
      saved: false,
    });
    const offlineCachedRead = makeSavedArticle('offline-read-1', {
      title: 'Cached Read Bookmark',
      read: true,
      saved: true,
      local_only: true,
    });

    await cacheArticles('reader', [
      serverUnread,
      offlinePendingUnread,
      offlineCachedRead,
    ]);
    await enqueueOfflineMutation('reader', {
      articleId: 'offline-unread-1',
      type: 'save',
    });

    pageState.page.url = new URL('http://localhost/saved?unread=1');
    mounted = mount(SavedPage, {
      target: env.container,
      props: {
        data: {
          articles: [serverUnread],
          page: 1,
          totalPages: 1,
          totalArticles: 1,
          initialHasMore: false,
          nextCursor: null,
          unreadOnly: true,
          inProgressOnly: false,
          sort: 'newest',
          snapshotAt: 1_710_000_002_000,
        },
      },
    });
    flushSync();
    await flushMicrotasks(15);

    expect(env.container.textContent).toContain('Server Unread Bookmark');
    expect(env.container.textContent).toContain(
      'Queued Offline Unread Bookmark',
    );
    expect(env.container.textContent).not.toContain('Cached Read Bookmark');
  });

  it('removes a finished article from /saved?inProgress=1 immediately on live offline checkpoint update', async () => {
    await activateOfflineUser('reader');
    const inProgressArticle = makeSavedArticle('in-progress-live-1', {
      title: 'Article Finishing Live',
      read: false,
      saved: true,
      reading_progress_ratio: 0.45,
      reading_checkpoint_heading_id: 'sec-1',
      reading_checkpoint_heading_text: 'Section 1',
      reading_checkpoint_updated_at: 1_710_000_001_000,
    });

    await cacheArticles('reader', [inProgressArticle]);
    pageState.page.url = new URL('http://localhost/saved?inProgress=1');
    mounted = mount(SavedPage, {
      target: env.container,
      props: {
        data: {
          articles: [inProgressArticle],
          page: 1,
          totalPages: 1,
          totalArticles: 1,
          initialHasMore: false,
          nextCursor: null,
          unreadOnly: false,
          inProgressOnly: true,
          sort: 'newest',
          snapshotAt: 1_710_000_002_000,
        },
      },
    });
    flushSync();
    await flushMicrotasks(15);

    expect(env.container.textContent).toContain('Article Finishing Live');

    env.window.dispatchEvent(
      new env.window.CustomEvent('feed-me-maybe:offline-article-updated', {
        detail: {
          ...inProgressArticle,
          read: true,
          reading_progress_ratio: 0.98,
          reading_checkpoint_heading_id: null,
          reading_checkpoint_heading_text: null,
          reading_checkpoint_updated_at: 1_710_000_009_000,
        },
      }),
    );
    flushSync();
    await flushMicrotasks(10);

    expect(env.container.textContent).not.toContain('Article Finishing Live');
    expect(env.container.textContent).toContain(
      'No in-progress saved articles',
    );
  });
});

describe('/saved +page.svelte feed token notice focus handoff', () => {
  let env: DomTestEnv;
  let mainEl: HTMLElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    memory.reset();
    clearOnlineSaves();
    clearSessionExpired();
    env = setupDomTestEnv();
    Object.defineProperty(env.window, 'location', {
      value: new URL('http://localhost/saved'),
      configurable: true,
    });
    pageState.page.url = new URL('http://localhost/saved');
    mainEl = env.document.createElement('main');
    mainEl.id = 'main-content';
    env.container.appendChild(mainEl);
    vi.stubGlobal('localStorage', new MemoryStorage());
    vi.stubGlobal('sessionStorage', new MemoryStorage());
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
    clearSessionExpired();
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

  it('submits the Save URL form with loading, success, duplicate, error states, caches offline, and calls refreshAll', async () => {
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
          snapshotAt: 1_727_000_030_000,
          snapshotRevision: 1,
          serverStateAt: 1_727_000_030_000,
          offlineFallback: false,
        },
      },
    });
    flushSync();

    const form = env.container.querySelector(
      '[data-save-url-form]',
    ) as HTMLFormElement;
    const input = env.container.querySelector(
      '[data-save-url-input]',
    ) as HTMLInputElement;
    const submitBtn = env.container.querySelector(
      '[data-save-url-submit]',
    ) as HTMLButtonElement;
    expect(form).toBeTruthy();
    expect(input).toBeTruthy();
    expect(submitBtn.disabled).toBe(true);

    // 1. Success state: caches article offline and triggers refreshAll
    const savedArticle = makeSavedArticle('saved-web-1', {
      title: 'Standalone Guide',
      url: 'https://example.com/guide',
      content: '<p>Full extracted guide body.</p>',
      feed_title: 'Saved Pages',
      feed_url: 'internal://saved-pages',
    });
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ article: savedArticle, alreadyExisted: false }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    input.value = 'https://example.com/guide';
    input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    flushSync();
    expect(submitBtn.disabled).toBe(false);

    form.dispatchEvent(
      new env.window.Event('submit', { bubbles: true, cancelable: true }),
    );
    flushSync();

    await vi.waitFor(() => {
      const feedback = env.container.querySelector(
        '[data-save-url-feedback="success"]',
      );
      expect(feedback?.textContent).toContain('Saved web page.');
      const openLink = env.container.querySelector(
        '[data-save-url-open-link]',
      ) as HTMLAnchorElement;
      expect(openLink?.getAttribute('href')).toBe('/articles/saved-web-1');
    });
    expect(input.value).toBe('');
    expect(navMocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/articles/save-url',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ url: 'https://example.com/guide' }),
      }),
    );
    // Article was persisted to offline IndexedDB store.
    await vi.waitFor(() => {
      const cached = Array.from(memory.stores.get('articles')?.values() ?? []);
      expect(
        cached.some((entry) => (entry as { id?: string }).id === 'saved-web-1'),
      ).toBe(true);
    });

    // 2. Duplicate state
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ article: savedArticle, alreadyExisted: true }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    input.value = 'https://example.com/guide';
    input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    flushSync();
    form.dispatchEvent(
      new env.window.Event('submit', { bubbles: true, cancelable: true }),
    );
    flushSync();

    await vi.waitFor(() => {
      const feedback = env.container.querySelector(
        '[data-save-url-feedback="duplicate"]',
      );
      expect(feedback?.textContent).toContain('Already in your library');
    });
    expect(navMocks.refreshAll).toHaveBeenCalledTimes(2);

    // 3. Error state preserves input and shows alert
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: 'Private IP addresses are blocked' }),
        {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );
    input.value = 'http://127.0.0.1/secret';
    input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    flushSync();
    form.dispatchEvent(
      new env.window.Event('submit', { bubbles: true, cancelable: true }),
    );
    flushSync();

    await vi.waitFor(() => {
      const feedback = env.container.querySelector(
        '[data-save-url-feedback="error"]',
      );
      expect(feedback?.getAttribute('role')).toBe('alert');
      expect(feedback?.textContent).toContain(
        'Private IP addresses are blocked',
      );
    });
    expect(input.value).toBe('http://127.0.0.1/secret');
    expect(navMocks.refreshAll).toHaveBeenCalledTimes(2);
  });

  it('retains a newly saved web page in offline cache even if the initial mount snapshot finishes caching afterwards', async () => {
    const originalGetMetaValue = memory.getMetaValue;
    let releaseAnchorRead!: () => void;
    const anchorGate = new Promise<void>((resolve) => {
      releaseAnchorRead = resolve;
    });
    let gatedOnce = false;
    memory.getMetaValue = async (key: string) => {
      if (!gatedOnce && key.startsWith('server-state-anchor:')) {
        gatedOnce = true;
        await anchorGate;
      }
      return originalGetMetaValue(key);
    };

    try {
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
            snapshotAt: 1_727_000_030_000,
            snapshotRevision: 1,
            serverStateAt: 1_727_000_030_000,
            offlineFallback: false,
          },
        },
      });
      flushSync();

      const form = env.container.querySelector(
        '[data-save-url-form]',
      ) as HTMLFormElement;
      const input = env.container.querySelector(
        '[data-save-url-input]',
      ) as HTMLInputElement;

      const savedArticle = makeSavedArticle('saved-web-race-1', {
        title: 'Race-Proof Guide',
        url: 'https://example.com/race-guide',
        content: '<p>Extracted body.</p>',
        feed_title: 'Saved Pages',
        feed_url: 'internal://saved-pages',
      });
      csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            article: savedArticle,
            alreadyExisted: false,
            serverRevision: 2,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      input.value = 'https://example.com/race-guide';
      input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
      flushSync();
      form.dispatchEvent(
        new env.window.Event('submit', { bubbles: true, cancelable: true }),
      );
      flushSync();

      // Wait until handleSaveUrlSubmit finishes and queues cacheArticles,
      // then release the initial mount effect so cacheSavedArticles([]) runs after it.
      await vi.waitFor(() => {
        expect(
          env.container.querySelector('[data-save-url-feedback="success"]'),
        ).toBeTruthy();
      });
      releaseAnchorRead();
      await flushMicrotasks(12);

      const cached = Array.from(memory.stores.get('articles')?.values() ?? []);
      expect(
        cached.some(
          (entry) => (entry as { id?: string }).id === 'saved-web-race-1',
        ),
      ).toBe(true);
    } finally {
      releaseAnchorRead();
      memory.getMetaValue = originalGetMetaValue;
    }
  });

  it('updates cached saved_at and keeps a re-saved article at the top of offline Saved even when refreshAll fails', async () => {
    await activateOfflineUser('reader');
    const olderSaved = makeSavedArticle('saved-older-1', {
      title: 'Older Saved Essay',
      url: 'https://example.com/older-essay',
      saved_at: 1_710_000_001_000,
      published_at: 1_710_000_001_000,
      body_origin: 'full',
      feed_hide_globally: 0,
      reading_time_minutes: 5,
    });
    const newerSaved = makeSavedArticle('saved-newer-1', {
      title: 'Newer Saved Essay',
      url: 'https://example.com/newer-essay',
      saved_at: 1_710_000_010_000,
      published_at: 1_710_000_010_000,
    });
    await cacheArticles('reader', [olderSaved, newerSaved]);

    const beforeOrder = await getCachedArticles('reader', { savedOnly: true });
    expect(beforeOrder.map((article) => article.id)).toEqual([
      'saved-newer-1',
      'saved-older-1',
    ]);

    const originalGetMetaValue = memory.getMetaValue;
    let releaseAnchorRead!: () => void;
    const anchorGate = new Promise<void>((resolve) => {
      releaseAnchorRead = resolve;
    });
    let gatedOnce = false;
    memory.getMetaValue = async (key: string) => {
      if (!gatedOnce && key.startsWith('server-state-anchor:')) {
        gatedOnce = true;
        await anchorGate;
      }
      return originalGetMetaValue(key);
    };

    try {
      mounted = mount(SavedPage, {
        target: mainEl,
        props: {
          data: {
            articles: [newerSaved, olderSaved],
            page: 1,
            totalPages: 1,
            totalArticles: 2,
            initialHasMore: false,
            nextCursor: null,
            snapshotAt: 1_710_000_020_000,
            snapshotRevision: 1,
            serverStateAt: 1_710_000_020_000,
            offlineFallback: false,
          },
        },
      });
      flushSync();

      const form = env.container.querySelector(
        '[data-save-url-form]',
      ) as HTMLFormElement;
      const input = env.container.querySelector(
        '[data-save-url-input]',
      ) as HTMLInputElement;

      const promotedSavedAt = 1_710_000_099_000;
      csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            article: {
              ...olderSaved,
              saved_at: promotedSavedAt,
            },
            alreadyExisted: true,
            serverRevision: 2,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      navMocks.refreshAll.mockRejectedValueOnce(new Error('offline'));

      input.value = olderSaved.url;
      input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
      flushSync();
      form.dispatchEvent(
        new env.window.Event('submit', { bubbles: true, cancelable: true }),
      );
      flushSync();

      await vi.waitFor(() => {
        const feedback = env.container.querySelector(
          '[data-save-url-feedback="duplicate"]',
        );
        expect(feedback?.textContent).toContain('moved to the top of Saved');
      });
      releaseAnchorRead();
      await vi.waitFor(() => {
        expect(navMocks.refreshAll).toHaveBeenCalledTimes(1);
      });
      await flushMicrotasks(12);

      const afterOrder = await getCachedArticles('reader', { savedOnly: true });
      expect(afterOrder.map((article) => article.id)).toEqual([
        'saved-older-1',
        'saved-newer-1',
      ]);
      expect(afterOrder[0]?.saved_at).toBe(promotedSavedAt);
      expect(afterOrder[0]?.body_origin).toBe('full');
      expect(afterOrder[0]?.reading_time_minutes).toBe(5);
    } finally {
      releaseAnchorRead();
      memory.getMetaValue = originalGetMetaValue;
    }
  });

  it('triggers markSessionExpired with an actionable message on HTTP 401 and clears expiry on a subsequent 2xx save', async () => {
    const authTransitions: boolean[] = [];
    const unsubscribe = subscribeSessionAuth((expired) => {
      authTransitions.push(expired);
    });

    try {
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
            snapshotAt: 1_727_000_030_000,
            snapshotRevision: 1,
            serverStateAt: 1_727_000_030_000,
            offlineFallback: false,
          },
        },
      });
      flushSync();

      const form = env.container.querySelector(
        '[data-save-url-form]',
      ) as HTMLFormElement;
      const input = env.container.querySelector(
        '[data-save-url-input]',
      ) as HTMLInputElement;

      csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      input.value = 'https://example.com/needs-auth';
      input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
      flushSync();
      form.dispatchEvent(
        new env.window.Event('submit', { bubbles: true, cancelable: true }),
      );
      flushSync();

      await vi.waitFor(() => {
        const feedback = env.container.querySelector(
          '[data-save-url-feedback="error"]',
        );
        expect(feedback?.getAttribute('role')).toBe('alert');
        expect(feedback?.textContent).toMatch(/session expired/i);
        expect(feedback?.textContent).toMatch(/sign in/i);
        expect(feedback?.textContent?.trim()).not.toBe('Unauthorized');
      });
      expect(isSessionExpired()).toBe(true);
      expect(authTransitions).toEqual([true]);
      expect(input.value).toBe('https://example.com/needs-auth');
      expect(navMocks.refreshAll).not.toHaveBeenCalled();

      const recoveredArticle = makeSavedArticle('saved-after-reauth', {
        title: 'Recovered Article',
        url: 'https://example.com/needs-auth',
        saved_at: 1_727_000_120_000,
        body_origin: 'crawled',
        feed_hide_globally: 1,
        reading_time_minutes: 3,
      });
      csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            article: recoveredArticle,
            alreadyExisted: false,
            serverRevision: 2,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      form.dispatchEvent(
        new env.window.Event('submit', { bubbles: true, cancelable: true }),
      );
      flushSync();

      await vi.waitFor(() => {
        expect(
          env.container.querySelector('[data-save-url-feedback="success"]'),
        ).toBeTruthy();
      });
      expect(isSessionExpired()).toBe(false);
      expect(authTransitions).toEqual([true, false]);
    } finally {
      unsubscribe();
    }
  });

  it('persists tag edits on /saved to IndexedDB and liveServerSnapshot so OFFLINE_ARTICLES_CHANGED_EVENT does not revert them', async () => {
    await activateOfflineUser('reader');
    const savedArticle = makeSavedArticle('saved-tag-sync-1', {
      title: 'Tagged Saved Story',
      user_tags: ['initial'],
      saved_at: 1_727_000_200_000,
    });
    await cacheArticles('reader', [savedArticle]);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.startsWith('/api/tags')) {
          return new Response(
            JSON.stringify({
              tags: [
                { tag: 'initial', normalizedTag: 'initial', count: 1 },
                {
                  tag: 'offline-ready',
                  normalizedTag: 'offline-ready',
                  count: 1,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    try {
      mounted = mount(SavedPage, {
        target: mainEl,
        props: {
          data: {
            articles: [savedArticle],
            page: 1,
            totalPages: 1,
            totalArticles: 1,
            initialHasMore: false,
            nextCursor: null,
            snapshotAt: 1_727_000_200_000,
            snapshotRevision: 1,
            serverStateAt: 1_727_000_200_000,
            offlineFallback: false,
            savedTags: [{ tag: 'initial', normalizedTag: 'initial', count: 1 }],
            allTags: [{ tag: 'initial', normalizedTag: 'initial', count: 1 }],
          },
        },
      });
      flushSync();
      await flushMicrotasks(8);

      const addTrigger = env.container.querySelector<HTMLButtonElement>(
        '[data-article-tag-add-trigger]',
      );
      expect(addTrigger).toBeTruthy();
      addTrigger!.click();
      flushSync();
      await tick();

      const tagInput = env.container.querySelector<HTMLInputElement>(
        '[data-article-tag-input]',
      );
      expect(tagInput).toBeTruthy();
      tagInput!.value = 'offline-ready';
      tagInput!.dispatchEvent(new env.window.Event('input', { bubbles: true }));
      flushSync();

      csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
        new Response(JSON.stringify({ tags: ['initial', 'offline-ready'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const submitBtn = env.container.querySelector<HTMLButtonElement>(
        '[data-article-tag-submit]',
      );
      expect(submitBtn).toBeTruthy();
      submitBtn!.click();
      flushSync();

      await vi.waitFor(async () => {
        const cached = await getCachedArticles('reader', { savedOnly: true });
        expect(
          cached.find((item) => item.id === 'saved-tag-sync-1')?.user_tags,
        ).toEqual(['initial', 'offline-ready']);
      });

      // Trigger offline reconciliation — edited tags must remain intact.
      env.window.dispatchEvent(
        new env.window.CustomEvent(OFFLINE_ARTICLES_CHANGED_EVENT),
      );
      await flushMicrotasks(10);
      flushSync();

      expect(
        env.container.querySelector('[data-article-tag-pill="offline-ready"]'),
      ).toBeTruthy();
      const cachedAfterReconcile = await getCachedArticles('reader', {
        savedOnly: true,
      });
      expect(
        cachedAfterReconcile.find((item) => item.id === 'saved-tag-sync-1')
          ?.user_tags,
      ).toEqual(['initial', 'offline-ready']);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('filters cached saved articles by user_tags on offline /saved?tag=<tag>', async () => {
    await activateOfflineUser('reader');
    await cacheArticles('reader', [
      makeSavedArticle('saved-rust-1', {
        title: 'Rust Systems Guide',
        user_tags: ['Rust', 'systems'],
        saved_at: 1_727_000_300_000,
      }),
      makeSavedArticle('saved-other-1', {
        title: 'Cooking Notes',
        user_tags: ['recipes'],
        saved_at: 1_727_000_290_000,
      }),
    ]);

    pageState.page.url = new URL('http://localhost/saved?tag=rust');
    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: false,
    });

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
          snapshotAt: 0,
          offlineFallback: true,
          tag: 'rust',
        },
      },
    });
    flushSync();

    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Rust Systems Guide');
    });
    expect(env.container.textContent).not.toContain('Cooking Notes');
    expect(env.container.textContent).not.toContain(
      'No saved articles tagged #rust',
    );
  });

  it('renders an enabled Export menu with Markdown, JSON, and Netscape HTML download links when online with saved articles', async () => {
    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    const article = makeSavedArticle('saved-export-ui-1', {
      title: 'Exportable Article',
    });

    mounted = mount(SavedPage, {
      target: mainEl,
      props: {
        data: {
          articles: [article],
          savedArticleIds: [article.id],
          page: 1,
          totalPages: 1,
          totalArticles: 1,
          initialHasMore: false,
          nextCursor: null,
          snapshotAt: Date.now(),
        },
      },
    });
    flushSync();

    const menu = env.container.querySelector<HTMLDetailsElement>(
      '[data-saved-export-menu]',
    );
    expect(menu).toBeTruthy();

    const mdLink = env.container.querySelector<HTMLAnchorElement>(
      '[data-saved-export-link="markdown"]',
    );
    const jsonLink = env.container.querySelector<HTMLAnchorElement>(
      '[data-saved-export-link="json"]',
    );
    const htmlLink = env.container.querySelector<HTMLAnchorElement>(
      '[data-saved-export-link="html"]',
    );

    expect(mdLink?.getAttribute('href')).toBe(
      '/api/saved/export?format=markdown',
    );
    expect(mdLink?.getAttribute('download')).toBe('saved-articles.md');
    expect(jsonLink?.getAttribute('href')).toBe(
      '/api/saved/export?format=json',
    );
    expect(jsonLink?.getAttribute('download')).toBe('saved-articles.json');
    expect(htmlLink?.getAttribute('href')).toBe(
      '/api/saved/export?format=html',
    );
    expect(htmlLink?.getAttribute('download')).toBe('saved-articles.html');
  });

  it.each([
    [true, true],
    [false, false],
  ])(
    'enables Export for a zero-match filter only when the library has items (%s)',
    (hasSavedArticles, enabled) => {
      Object.defineProperty(globalThis.navigator, 'onLine', {
        configurable: true,
        value: true,
      });

      mounted = mount(SavedPage, {
        target: mainEl,
        props: {
          data: {
            articles: [],
            savedArticleIds: [],
            page: 1,
            totalPages: 1,
            totalArticles: 0,
            initialHasMore: false,
            nextCursor: null,
            activeTag: 'rust',
            hasSavedArticles,
            snapshotAt: Date.now(),
          },
        },
      });
      flushSync();

      expect(
        Boolean(env.container.querySelector('[data-saved-export-menu]')),
      ).toBe(enabled);
    },
  );

  it('disables the Export control when the saved library is empty or when offline', async () => {
    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: true,
    });

    mounted = mount(SavedPage, {
      target: mainEl,
      props: {
        data: {
          articles: [],
          savedArticleIds: [],
          page: 1,
          totalPages: 1,
          totalArticles: 0,
          initialHasMore: false,
          nextCursor: null,
          snapshotAt: Date.now(),
        },
      },
    });
    flushSync();

    expect(env.container.querySelector('[data-saved-export-menu]')).toBeNull();
    const disabledEmpty = env.container.querySelector(
      '[data-saved-export-trigger]',
    );
    expect(disabledEmpty?.getAttribute('aria-disabled')).toBe('true');

    await unmount(mounted);
    mounted = null;

    const article = makeSavedArticle('saved-export-offline-1', {
      title: 'Cached Offline Saved Item',
    });
    mounted = mount(SavedPage, {
      target: mainEl,
      props: {
        data: {
          articles: [article],
          savedArticleIds: [article.id],
          page: 1,
          totalPages: 1,
          totalArticles: 1,
          initialHasMore: false,
          nextCursor: null,
          snapshotAt: Date.now(),
        },
      },
    });
    flushSync();

    expect(
      env.container.querySelector('[data-saved-export-menu]'),
    ).toBeTruthy();

    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    env.window.dispatchEvent(new env.window.Event('offline'));
    flushSync();

    expect(env.container.querySelector('[data-saved-export-menu]')).toBeNull();
    expect(
      env.container
        .querySelector('[data-saved-export-trigger]')
        ?.getAttribute('aria-disabled'),
    ).toBe('true');

    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    env.window.dispatchEvent(new env.window.Event('online'));
    flushSync();

    expect(
      env.container.querySelector('[data-saved-export-menu]'),
    ).toBeTruthy();
  });

  it('opens the bulk import modal from StreamHeader actions, uploads a file, displays summary counts, and refreshes /saved', async () => {
    const mainEl = env.document.createElement('main');
    mainEl.id = 'main-content';
    env.container.appendChild(mainEl);

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          format: 'csv',
          totalParsed: 4,
          imported: 2,
          alreadySaved: 1,
          skipped: 1,
          queuedCrawls: 2,
          skippedItems: [
            {
              url: 'http://127.0.0.1/private',
              reason: 'Private or local network URL blocked',
            },
          ],
          serverRevision: 7,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    mounted = mount(SavedPage, {
      target: mainEl,
      props: {
        data: {
          articles: [],
          savedArticleIds: [],
          page: 1,
          totalPages: 1,
          totalArticles: 0,
          initialHasMore: false,
          nextCursor: null,
          snapshotAt: Date.now(),
        },
      },
    });
    flushSync();

    const importTrigger = env.container.querySelector(
      '[data-saved-import-trigger]',
    ) as HTMLButtonElement | null;
    expect(importTrigger).toBeTruthy();
    expect(importTrigger?.closest('[data-stream-sort-row]')).toBeNull();

    importTrigger?.click();
    flushSync();

    const modal = env.container.querySelector('[data-saved-import-modal]');
    expect(modal).toBeTruthy();

    const fileInput = env.container.querySelector(
      '[data-saved-import-file-input]',
    ) as HTMLInputElement | null;
    expect(fileInput).toBeTruthy();

    const mockFile = new File(
      ['url,title\nhttps://example.com/a,Example A\n'],
      'pocket.csv',
      { type: 'text/csv' },
    );
    Object.defineProperty(fileInput!, 'files', {
      configurable: true,
      value: [mockFile],
    });
    fileInput!.dispatchEvent(new env.window.Event('change', { bubbles: true }));
    flushSync();

    const form = env.container.querySelector(
      '[data-saved-import-form]',
    ) as HTMLFormElement | null;
    form!.dispatchEvent(
      new env.window.Event('submit', { bubbles: true, cancelable: true }),
    );
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/saved/import',
      expect.objectContaining({
        method: 'POST',
      }),
    );
    expect(
      env.container.querySelector('[data-saved-import-count="imported"]')
        ?.textContent,
    ).toContain('2 imported');
    expect(
      env.container.querySelector('[data-saved-import-count="already-saved"]')
        ?.textContent,
    ).toContain('1 already saved');
    expect(
      env.container.querySelector('[data-saved-import-count="skipped"]')
        ?.textContent,
    ).toContain('1 skipped');
    expect(
      env.container
        .querySelector('[data-saved-import-queued]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toContain('Queued 2 articles');
    expect(
      env.container.querySelector('[data-saved-import-skipped-list]')
        ?.textContent,
    ).toContain('Private or local network URL blocked');
    expect(navMocks.refreshAll).toHaveBeenCalled();

    const closeBtn = env.container.querySelector(
      '[data-saved-import-close]',
    ) as HTMLButtonElement | null;
    closeBtn?.click();
    flushSync();
    expect(env.container.querySelector('[data-saved-import-modal]')).toBeNull();
  });

  it('renders Pick for me disclosure menu outside .stream-sort-row, forwards active filters, handles zero matches, and supports offline fallback', async () => {
    pageState.page.url = new URL('http://localhost/saved?unread=1&tag=systems');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/articles/random')) {
          if (url.includes('maxMinutes=5')) {
            return new Response(
              JSON.stringify({ article: null, totalMatching: 0 }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          }
          return new Response(
            JSON.stringify({
              article: { id: 'picked-saved-15' },
              totalMatching: 1,
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        return new Response(JSON.stringify({ tags: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    try {
      mounted = mount(SavedPage, {
        target: mainEl,
        props: {
          data: {
            articles: [],
            savedArticleIds: [],
            page: 1,
            totalPages: 1,
            totalArticles: 0,
            initialHasMore: false,
            nextCursor: null,
            unreadOnly: true,
            activeTag: 'systems',
            snapshotAt: Date.now(),
          },
        },
      });
      flushSync();

      const pickMenu = env.container.querySelector(
        '[data-saved-pick-menu]',
      ) as HTMLDetailsElement | null;
      const pickTrigger = env.container.querySelector(
        '[data-saved-pick-trigger]',
      ) as HTMLElement | null;
      expect(pickMenu).toBeTruthy();
      expect(pickTrigger?.textContent).toContain('Pick for me');
      expect(pickMenu?.closest('[data-stream-sort-row]')).toBeNull();

      // Click Medium read (<= 15 min) — forwards unread=1 and tag=systems
      const mediumBtn = env.container.querySelector(
        '[data-saved-pick-option="medium-15"]',
      ) as HTMLButtonElement | null;
      expect(mediumBtn).toBeTruthy();
      mediumBtn!.click();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();

      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/articles/random?scope=saved&maxMinutes=15&tag=systems&unread=1',
        expect.objectContaining({
          signal: expect.any(AbortSignal),
        }),
      );
      expect(navMocks.goto).toHaveBeenCalledWith('/articles/picked-saved-15');

      // Click Quick read (<= 5 min) — shows inline accessible status message on zero matches
      navMocks.goto.mockClear();
      const quickBtn = env.container.querySelector(
        '[data-saved-pick-option="quick-5"]',
      ) as HTMLButtonElement | null;
      quickBtn!.click();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();

      expect(navMocks.goto).not.toHaveBeenCalled();
      const feedback = env.container.querySelector(
        '[data-saved-pick-feedback="empty"]',
      );
      expect(feedback?.parentElement?.getAttribute('role')).toBe('status');
      expect(feedback?.textContent).toContain(
        'No saved articles of 5 min or less match the active filters.',
      );
      // The menu hands focus back to its trigger instead of dropping it.
      expect(env.document.activeElement).toBe(pickTrigger);

      // Dismissing picker feedback restores focus to [data-saved-pick-trigger]
      const dismissBtn = env.container.querySelector(
        '[data-saved-pick-dismiss]',
      ) as HTMLButtonElement | null;
      expect(dismissBtn).toBeTruthy();
      dismissBtn!.focus();
      expect(env.document.activeElement).toBe(dismissBtn);
      dismissBtn!.click();
      flushSync();
      expect(
        env.container.querySelector('[data-saved-pick-feedback]'),
      ).toBeNull();
      expect(env.document.activeElement).toBe(pickTrigger);

      // A pick that resolves after the reader moved on does not hijack them
      const savedUrl = pageState.page.url;
      mediumBtn!.click();
      pageState.page.url = new URL('http://localhost/history');
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();
      expect(navMocks.goto).not.toHaveBeenCalled();
      pageState.page.url = savedUrl;

      // Offline fallback samples cached OfflineArticle rows
      await cacheArticles('reader', [
        makeSavedArticle('cached-short-sys', {
          title: 'Cached Short Systems',
          saved: true,
          read: false,
          hidden: false,
          rejected: false,
          thumbs_down: false,
          reading_time_minutes: 4,
          user_tags: ['systems'],
        }),
      ]);
      Object.defineProperty(env.window.navigator, 'onLine', {
        configurable: true,
        value: false,
      });
      env.window.dispatchEvent(new env.window.Event('offline'));
      flushSync();

      quickBtn!.click();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();

      expect(navMocks.goto).toHaveBeenCalledWith('/articles/cached-short-sys');

      // Online 503 and TimeoutError also fall back to cached articles
      Object.defineProperty(env.window.navigator, 'onLine', {
        configurable: true,
        value: true,
      });
      env.window.dispatchEvent(new env.window.Event('online'));
      flushSync();

      navMocks.goto.mockClear();
      fetchSpy.mockImplementationOnce(async () => {
        return new Response('Service Unavailable', { status: 503 });
      });
      quickBtn!.click();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();
      expect(navMocks.goto).toHaveBeenCalledWith('/articles/cached-short-sys');

      navMocks.goto.mockClear();
      fetchSpy.mockImplementationOnce(async () => {
        throw new DOMException('Request timed out', 'TimeoutError');
      });
      quickBtn!.click();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();
      expect(navMocks.goto).toHaveBeenCalledWith('/articles/cached-short-sys');
    } finally {
      fetchSpy.mockRestore();
      pageState.page.url = new URL('http://localhost/saved');
      Object.defineProperty(env.window.navigator, 'onLine', {
        configurable: true,
        value: true,
      });
    }
  });
});
