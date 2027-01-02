import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const offlineStoreMocks = vi.hoisted(() => ({
  getCachedOfflineGlobalSettings: vi.fn<() => unknown>(() => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL(
      'http://localhost/articles/art-spot-1?from=%2Fsearch%3Fq%3DSvelteKit',
    ),
    data: {
      userId: 'admin',
      sessionId: 'test-session',
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
        keywordSpotlights: ['local-first', 'SQLite', 'SvelteKit'],
      } as Record<string, unknown>,
    },
  },
}));

vi.mock('$app/state', () => pageState);
vi.mock('$app/navigation', () => ({
  beforeNavigate: () => {},
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));
vi.mock('#lib/offline/store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/store.ts')>();
  return {
    ...actual,
    getCachedOfflineGlobalSettings:
      offlineStoreMocks.getCachedOfflineGlobalSettings,
  };
});

import Page from './+page.svelte';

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

describe('reader keyword spotlights coexistence', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    domEnv = setupDomTestEnv();
    offlineStoreMocks.getCachedOfflineGlobalSettings.mockReturnValue(undefined);
    pageState.page.url = new URL(
      'http://localhost/articles/art-spot-1?from=%2Fsearch%3Fq%3DSvelteKit',
    );
    pageState.page.data.globalSettings = {
      articleOpenMode: 'app',
      hideOnOpen: false,
      keywordSpotlights: ['local-first', 'SQLite', 'SvelteKit'],
    };
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('sessionStorage', createMemoryStorage());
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
    vi.unstubAllGlobals();
    domEnv.cleanup();
  });

  it('applies spotlight marks in reader title, author, and body without clobbering user passage highlights or search marks', async () => {
    mounted = mount(Page, {
      target: domEnv.container,
      props: {
        data: {
          article: {
            id: 'art-spot-1',
            feed_id: 'feed-1',
            feed_title: 'Local-First Weekly',
            url: 'https://example.com/local-first-sqlite',
            title: 'Building local-first apps with SvelteKit',
            author: 'Ada SQLite',
            summary: 'Summary text',
            content:
              '<p>Manual SQLite passage stays highlighted. Meanwhile SvelteKit and local-first work cleanly with SQLite.</p><p>Inline <code>SQLite</code> stays untouched.</p>',
            published_at: Date.now() - 60_000,
            fetched_at: Date.now() - 30_000,
            read: false,
            saved: false,
            hidden: false,
            body_origin: 'feed',
          },
          highlights: [
            {
              id: 'hl-1',
              articleId: 'art-spot-1',
              quoteText: 'Manual SQLite passage',
              prefixText: '',
              suffixText: ' stays highlighted.',
              note: '',
              bodyOrigin: 'feed',
              createdAt: Date.now() - 10_000,
              updatedAt: Date.now() - 10_000,
            },
          ],
          neighbors: { previous: null, next: null },
          relatedArticles: [],
          articleNote: null,
          userTags: [],
          tagSuggestions: [],
          aiSummary: null,
          aiConfigured: false,
          articleChanges: null,
          speechConfig: { enabled: false },
          globalSettings: pageState.page.data.globalSettings,
        } as never,
      },
    });

    flushSync();
    await tick();

    const reader = domEnv.container.querySelector('.reader-article')!;
    expect(reader).not.toBeNull();

    // User passage highlight exists and has no nested marks
    const passageMarks = Array.from(
      reader.querySelectorAll('mark.reader-highlight'),
    );
    expect(passageMarks.map((m) => m.textContent)).toEqual([
      'Manual SQLite passage',
    ]);
    expect(reader.querySelector('mark.reader-highlight mark')).toBeNull();

    // Search marks exist for SvelteKit (from /search?q=SvelteKit) and have no nested marks
    const searchMarks = Array.from(
      reader.querySelectorAll('mark[data-reader-highlight="true"]'),
    );
    expect(searchMarks.map((m) => m.textContent)).toEqual([
      'SvelteKit',
      'SvelteKit',
    ]);
    expect(
      reader.querySelector('mark[data-reader-highlight="true"] mark'),
    ).toBeNull();

    // Spotlight marks highlight remaining watched occurrences across author, title, and body
    const spotlightMarks = Array.from(
      reader.querySelectorAll('mark[data-keyword-spotlight="true"]'),
    );
    expect(spotlightMarks.map((m) => m.textContent)).toEqual([
      'SQLite',
      'local-first',
      'local-first',
      'SQLite',
    ]);

    // Zero nested marks and code stays untouched
    expect(reader.querySelector('mark mark')).toBeNull();
    expect(reader.querySelector('code mark')).toBeNull();
  });

  it('survives diff toggling when spotlights split top-level text nodes', async () => {
    mounted = mount(Page, {
      target: domEnv.container,
      props: {
        data: {
          article: {
            id: 'art-spot-2',
            feed_id: 'feed-1',
            feed_title: 'Local-First Weekly',
            url: 'https://example.com/top-level-text',
            title: 'SQLite ships today',
            summary: '',
            content: 'SQLite leads <em>and</em><br>ends with SQLite',
            published_at: Date.now() - 60_000,
            fetched_at: Date.now() - 30_000,
            read: false,
            saved: false,
            hidden: false,
            body_origin: 'feed',
            revision_count: 1,
            latest_revision: {
              id: 'rev-1',
              title: 'SQLite ships soon',
              summary: '',
              content: 'Old body',
              captured_at: Date.now() - 40_000,
            },
          },
          highlights: [],
          neighbors: { previous: null, next: null },
          relatedArticles: [],
          articleNote: null,
          userTags: [],
          tagSuggestions: [],
          aiSummary: null,
          aiConfigured: false,
          articleChanges: null,
          speechConfig: { enabled: false },
          globalSettings: pageState.page.data.globalSettings,
        } as never,
      },
    });
    flushSync();
    await tick();

    const body = () => domEnv.container.querySelector('.reader-article')!;
    const title = () => body().querySelector('h1')!.textContent?.trim();
    const marks = () =>
      body().querySelectorAll('mark[data-keyword-spotlight]').length;
    const count = (needle: string) =>
      body().textContent!.split(needle).length - 1;
    expect(marks()).toBe(3);

    const toggle = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-toggle-article-changes]',
    )!;
    toggle.click();
    flushSync();
    await tick();
    expect(title()).not.toContain('SQLite ships today');
    expect(count('ends with SQLite')).toBe(1); // diff only, no stale body

    toggle.click();
    flushSync();
    await tick();
    expect(title()).toBe('SQLite ships today');
    expect(count('ends with')).toBe(1);
    expect(marks()).toBe(3);
  });

  it('falls back to cached offline globalSettings when page globalSettings.keywordSpotlights is undefined, but respects explicit empty []', async () => {
    pageState.page.url = new URL('http://localhost/articles/art-spot-offline');
    pageState.page.data.globalSettings = {
      articleOpenMode: 'app',
      hideOnOpen: false,
    };
    offlineStoreMocks.getCachedOfflineGlobalSettings.mockReturnValue({
      articleOpenMode: 'app',
      hideOnOpen: false,
      markReadOnScroll: false,
      defaultArticleSort: 'ranked',
      defaultFeedFilter: 'all',
      keywordSpotlights: ['local-first', 'SQLite'],
    });

    mounted = mount(Page, {
      target: domEnv.container,
      props: {
        data: {
          article: {
            id: 'art-spot-offline',
            feed_id: 'feed-1',
            feed_title: 'Local-First Weekly',
            url: 'https://example.com/offline-reader',
            title: 'Offline local-first reader',
            summary: '',
            content: '<p>Cached SQLite article body.</p>',
            published_at: Date.now() - 60_000,
            fetched_at: Date.now() - 30_000,
            read: false,
            saved: false,
            hidden: false,
            body_origin: 'feed',
          },
          highlights: [],
          neighbors: { previous: null, next: null },
          relatedArticles: [],
          articleNote: null,
          userTags: [],
          tagSuggestions: [],
          aiSummary: null,
          aiConfigured: false,
          articleChanges: null,
          speechConfig: { enabled: false },
          globalSettings: pageState.page.data.globalSettings,
        } as never,
      },
    });
    flushSync();
    await tick();

    const reader = domEnv.container.querySelector('.reader-article')!;
    expect(
      Array.from(
        reader.querySelectorAll('mark[data-keyword-spotlight="true"]'),
      ).map((m) => m.textContent),
    ).toEqual(['local-first', 'SQLite']);

    await unmount(mounted);
    mounted = null;

    // Explicit empty [] must NOT fall back to stale cached terms.
    pageState.page.data.globalSettings = {
      articleOpenMode: 'app',
      hideOnOpen: false,
      keywordSpotlights: [],
    };
    mounted = mount(Page, {
      target: domEnv.container,
      props: {
        data: {
          article: {
            id: 'art-spot-cleared',
            feed_id: 'feed-1',
            feed_title: 'Local-First Weekly',
            url: 'https://example.com/offline-cleared',
            title: 'Offline local-first reader',
            summary: '',
            content: '<p>Cached SQLite article body.</p>',
            published_at: Date.now() - 60_000,
            fetched_at: Date.now() - 30_000,
            read: false,
            saved: false,
            hidden: false,
            body_origin: 'feed',
          },
          highlights: [],
          neighbors: { previous: null, next: null },
          relatedArticles: [],
          articleNote: null,
          userTags: [],
          tagSuggestions: [],
          aiSummary: null,
          aiConfigured: false,
          articleChanges: null,
          speechConfig: { enabled: false },
          globalSettings: pageState.page.data.globalSettings,
        } as never,
      },
    });
    flushSync();
    await tick();

    const clearedReader = domEnv.container.querySelector('.reader-article')!;
    expect(
      clearedReader.querySelectorAll('mark[data-keyword-spotlight="true"]'),
    ).toHaveLength(0);
  });
});
