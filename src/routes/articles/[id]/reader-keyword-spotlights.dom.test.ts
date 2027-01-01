import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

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
      },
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
});
