import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STREAM_DENSITY_STORAGE_KEY } from '#lib/stream-density.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const navMocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const offlineMocks = vi.hoisted(() => ({
  applyMutationToCachedArticle: vi.fn(async () => undefined),
  applyMutationsToCachedArticles: vi.fn(async () => undefined),
  cacheArticles: vi.fn(async () => undefined),
  clearSupersededOfflineMutations: vi.fn(async () => undefined),
  enqueueOfflineMutation: vi.fn(async () => ({})),
  getCachedArticleById: vi.fn(async () => null),
  getCachedArticles: vi.fn(async () => []),
  getCachedHistoryArticles: vi.fn(async () => []),
  getCachedOfflineGlobalSettings: vi.fn(() => undefined),
  hasSyntheticOfflineFallback: vi.fn(() => false),
  matchesOfflineVisibility: vi.fn(() => true),
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT: 'feed-me-maybe:private-data-cleared',
  reconcileArticlesWithOfflineState: vi.fn(
    async (_scope: string, items: Record<string, unknown>[]) => items,
  ),
  reconcileMutedArticlesInCache: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/'),
    data: {
      sessionId: 'sess-1',
      userId: 'admin',
      feeds: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
        markReadOnScroll: false,
        keywordSpotlights: ['local-first', 'SQLite', 'SvelteKit'],
      },
    } as Record<string, unknown>,
  },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/offline/index.ts', () => offlineMocks);

import ArticleList from './ArticleList.svelte';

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

describe('ArticleList global keyword spotlights', () => {
  let domEnv: DomTestEnv;
  let storage: Storage;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    domEnv = setupDomTestEnv();
    storage = createStorageMock();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', createStorageMock());
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    pageState.page.url = new URL('http://localhost/');
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).keywordSpotlights = ['local-first', 'SQLite', 'SvelteKit'];
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    vi.unstubAllGlobals();
    domEnv.cleanup();
  });

  it('highlights watched words and multi-word phrases in standard stream card titles and summaries while preserving /search highlights', async () => {
    storage.setItem(STREAM_DENSITY_STORAGE_KEY, 'comfortable');

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: [
          {
            id: 'normal-1',
            url: 'https://example.com/local-first',
            title: 'Building local-first web apps with SQLite',
            summary:
              '<p>How local-first architecture and SvelteKit work together offline.</p>',
            feed_title: 'Local-First Weekly',
            read: false,
            saved: false,
            hidden: false,
          },
          {
            id: 'search-1',
            url: 'https://example.com/search-hit',
            title: 'Building local-first web apps with SQLite',
            title_highlight:
              'Building local-first web apps with <mark>SQLite</mark>',
            summary: '<p>How local-first and SvelteKit work together.</p>',
            summary_highlight:
              'How local-first and <mark>SvelteKit</mark> work together.',
            feed_title: 'Local-First Weekly',
            read: false,
            saved: false,
            hidden: false,
          },
        ],
      },
    });
    flushSync();
    await tick();

    const normalCard = domEnv.container.querySelector('#article-normal-1')!;
    const normalTitleMarks = Array.from(
      normalCard.querySelectorAll(
        '.article-card-title mark[data-keyword-spotlight="true"]',
      ),
    ).map((el) => el.textContent);
    expect(normalTitleMarks).toEqual(['local-first', 'SQLite']);

    const normalSummaryMarks = Array.from(
      normalCard.querySelectorAll(
        '.article-card-summary mark[data-keyword-spotlight="true"]',
      ),
    ).map((el) => el.textContent);
    expect(normalSummaryMarks).toEqual(['local-first', 'SvelteKit']);

    const searchCard = domEnv.container.querySelector('#article-search-1')!;
    expect(
      searchCard.querySelectorAll(
        '.article-card-title mark[data-keyword-spotlight="true"]',
      ),
    ).toHaveLength(0);
    expect(
      Array.from(searchCard.querySelectorAll('.article-card-title mark')).map(
        (el) => el.textContent,
      ),
    ).toEqual(['SQLite']);

    expect(
      searchCard.querySelectorAll(
        '.article-card-summary mark[data-keyword-spotlight="true"]',
      ),
    ).toHaveLength(0);
    expect(
      Array.from(searchCard.querySelectorAll('.article-card-summary mark')).map(
        (el) => el.textContent,
      ),
    ).toEqual(['SvelteKit']);
  });

  it('highlights watched terms in compact stream card titles when search highlights are not present', async () => {
    storage.setItem(STREAM_DENSITY_STORAGE_KEY, 'compact');

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: [
          {
            id: 'compact-1',
            url: 'https://example.com/compact-story',
            title: 'What is new in SvelteKit and local-first storage',
            summary: '<p>Compact view hides summary.</p>',
            feed_title: 'Svelte Blog',
            read: false,
            saved: false,
            hidden: false,
          },
        ],
      },
    });
    flushSync();
    await tick();

    const compactCard = domEnv.container.querySelector('#article-compact-1')!;
    const compactTitleMarks = Array.from(
      compactCard.querySelectorAll(
        '.article-card-title mark[data-keyword-spotlight="true"]',
      ),
    ).map((el) => el.textContent);
    expect(compactTitleMarks).toEqual(['SvelteKit', 'local-first']);
  });

  it('falls back to cached offline globalSettings when page globalSettings.keywordSpotlights is undefined, but respects explicit empty []', async () => {
    storage.setItem(STREAM_DENSITY_STORAGE_KEY, 'comfortable');
    offlineMocks.getCachedOfflineGlobalSettings.mockReturnValue({
      articleOpenMode: 'app',
      hideOnOpen: false,
      markReadOnScroll: false,
      defaultArticleSort: 'ranked',
      defaultFeedFilter: 'all',
      keywordSpotlights: ['local-first', 'SQLite'],
    } as never);
    delete (pageState.page.data.globalSettings as Record<string, unknown>)
      .keywordSpotlights;

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: [
          {
            id: 'offline-fallback-1',
            url: 'https://example.com/offline-fallback',
            title: 'Offline local-first SQLite sync',
            summary: '<p>Using SQLite offline.</p>',
            feed_title: 'Local-First Weekly',
            read: false,
            saved: false,
            hidden: false,
          },
        ],
      },
    });
    flushSync();
    await tick();

    const card = domEnv.container.querySelector('#article-offline-fallback-1')!;
    expect(
      Array.from(
        card.querySelectorAll(
          '.article-card-title mark[data-keyword-spotlight="true"]',
        ),
      ).map((el) => el.textContent),
    ).toEqual(['local-first', 'SQLite']);

    await unmount(mounted);
    mounted = null;

    // Explicit empty [] must NOT fall back to stale cached terms.
    (
      pageState.page.data.globalSettings as Record<string, unknown>
    ).keywordSpotlights = [];
    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: [
          {
            id: 'offline-cleared-1',
            url: 'https://example.com/offline-cleared',
            title: 'Offline local-first SQLite sync',
            summary: '<p>Using SQLite offline.</p>',
            feed_title: 'Local-First Weekly',
            read: false,
            saved: false,
            hidden: false,
          },
        ],
      },
    });
    flushSync();
    await tick();

    const clearedCard = domEnv.container.querySelector(
      '#article-offline-cleared-1',
    )!;
    expect(
      clearedCard.querySelectorAll('mark[data-keyword-spotlight="true"]'),
    ).toHaveLength(0);
    offlineMocks.getCachedOfflineGlobalSettings.mockReturnValue(undefined);
  });
});
