import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { replaceArticleTags } from '#lib/server/article-tags.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import {
  HighlightError,
  listAllHighlights,
  listHighlightFilterOptions,
} from '#lib/server/highlights.ts';

function insertHighlightRow(
  handle: TestDbHandle,
  row: {
    id: string;
    articleId: string;
    quoteText: string;
    note?: string;
    createdAt: number;
  },
): void {
  handle.db
    .prepare(
      `INSERT INTO article_highlights (
         id, article_id, quote_text, prefix_text, suffix_text, note,
         body_origin, created_at, updated_at
       ) VALUES (?, ?, ?, '', '', ?, 'feed', ?, ?)`,
    )
    .run(
      row.id,
      row.articleId,
      row.quoteText,
      row.note ?? '',
      row.createdAt,
      row.createdAt,
    );
}

describe('listAllHighlights and listHighlightFilterOptions', () => {
  let handle: TestDbHandle;
  let feedA: string;
  let feedB: string;
  let articleA1: string;
  let articleA2: string;
  let articleB1: string;

  beforeAll(() => {
    handle = createTestDb('feed-highlights-list-');
  });

  afterAll(() => {
    handle.cleanup();
  });

  beforeEach(() => {
    handle.reset();
    feedA = insertTestFeed(handle.db, {
      id: 'feed-a',
      title: 'Systems Weekly',
      url: 'https://systems.example/rss',
    });
    feedB = insertTestFeed(handle.db, {
      id: 'feed-b',
      title: 'Design Notes',
      url: 'https://design.example/rss',
    });

    articleA1 = insertTestArticle(handle.db, {
      id: 'art-a1',
      feedId: feedA,
      title: 'SQLite Indexing Deep Dive',
      url: 'https://systems.example/sqlite-indexing',
    });
    articleA2 = insertTestArticle(handle.db, {
      id: 'art-a2',
      feedId: feedA,
      title: '100% Practical Caching',
      url: 'https://systems.example/caching',
    });
    articleB1 = insertTestArticle(handle.db, {
      id: 'art-b1',
      feedId: feedB,
      title: 'Typography for Longform',
      url: 'https://design.example/typography',
    });

    replaceArticleTags(articleA1, ['SQLite', 'Performance'], handle.db);
    replaceArticleTags(articleB1, ['Design', 'Performance'], handle.db);

    insertHighlightRow(handle, {
      id: 'hl-1',
      articleId: articleA1,
      quoteText: 'Covering indexes avoid extra table lookups.',
      note: 'Check query plans with EXPLAIN QUERY PLAN.',
      createdAt: 1000,
    });
    insertHighlightRow(handle, {
      id: 'hl-2',
      articleId: articleB1,
      quoteText: 'Measure line length in characters, not pixels.',
      note: 'Great typography tip for reader mode.',
      createdAt: 2000,
    });
    insertHighlightRow(handle, {
      id: 'hl-3',
      articleId: articleA2,
      quoteText: 'Cache invalidation is 100% harder than expected.',
      note: 'Watch out for stale_keys.',
      createdAt: 2000,
    });
    insertHighlightRow(handle, {
      id: 'hl-4',
      articleId: articleA1,
      quoteText: 'Composite indexes follow leftmost prefix rules.',
      note: '',
      createdAt: 3000,
    });
  });

  it('orders highlights across articles by created_at DESC, id DESC with article and feed metadata', () => {
    const result = listAllHighlights({}, handle.db);

    expect(result.total).toBe(4);
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeNull();
    expect(result.highlights.map((h) => h.id)).toEqual([
      'hl-4',
      'hl-3',
      'hl-2',
      'hl-1',
    ]);
    expect(result.highlights[0]).toMatchObject({
      id: 'hl-4',
      articleId: articleA1,
      articleTitle: 'SQLite Indexing Deep Dive',
      articleUrl: 'https://systems.example/sqlite-indexing',
      feedId: feedA,
      feedTitle: 'Systems Weekly',
      articleTags: ['SQLite', 'Performance'],
    });
  });

  it('filters by keyword across quote_text, note, and article title and escapes LIKE wildcards', () => {
    // Matches quote_text
    expect(
      listAllHighlights({ q: 'leftmost prefix' }, handle.db).highlights.map(
        (h) => h.id,
      ),
    ).toEqual(['hl-4']);

    // Matches note (case-insensitive)
    expect(
      listAllHighlights({ q: 'explain query plan' }, handle.db).highlights.map(
        (h) => h.id,
      ),
    ).toEqual(['hl-1']);

    // Matches article title
    expect(
      listAllHighlights({ q: 'Typography' }, handle.db).highlights.map(
        (h) => h.id,
      ),
    ).toEqual(['hl-2']);

    // Literal '%' and '_' must not act as wildcards
    expect(
      listAllHighlights({ q: '100%' }, handle.db).highlights.map((h) => h.id),
    ).toEqual(['hl-3']);
    expect(
      listAllHighlights({ q: 'stale_keys' }, handle.db).highlights.map(
        (h) => h.id,
      ),
    ).toEqual(['hl-3']);
    expect(
      listAllHighlights({ q: 'staleXkeys' }, handle.db).highlights,
    ).toEqual([]);
  });

  it('filters by feedId and normalized tag without duplicating multi-tag articles', () => {
    const byFeed = listAllHighlights({ feedId: feedA }, handle.db);
    expect(byFeed.total).toBe(3);
    expect(byFeed.highlights.map((h) => h.id)).toEqual([
      'hl-4',
      'hl-3',
      'hl-1',
    ]);

    const byTag = listAllHighlights({ tag: '  PERFORMANCE ' }, handle.db);
    expect(byTag.total).toBe(3);
    expect(byTag.highlights.map((h) => h.id)).toEqual(['hl-4', 'hl-2', 'hl-1']);

    const combined = listAllHighlights(
      { feedId: feedA, tag: 'sqlite', q: 'lookup' },
      handle.db,
    );
    expect(combined.total).toBe(1);
    expect(combined.highlights.map((h) => h.id)).toEqual(['hl-1']);
  });

  it('paginates deterministically with cursor and rejects malformed cursors', () => {
    const page1 = listAllHighlights({ limit: 2 }, handle.db);
    expect(page1.total).toBe(4);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.highlights.map((h) => h.id)).toEqual(['hl-4', 'hl-3']);

    const page2 = listAllHighlights(
      { limit: 2, cursor: page1.nextCursor ?? undefined },
      handle.db,
    );
    expect(page2.total).toBe(4);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
    expect(page2.highlights.map((h) => h.id)).toEqual(['hl-2', 'hl-1']);

    expect(() =>
      listAllHighlights({ cursor: 'not-a-valid-cursor' }, handle.db),
    ).toThrow(HighlightError);
  });

  it('lists distinct feed and tag filter options with accurate highlight counts', () => {
    const options = listHighlightFilterOptions(handle.db);
    expect(options.feeds).toEqual([
      { id: feedB, title: 'Design Notes', count: 1 },
      { id: feedA, title: 'Systems Weekly', count: 3 },
    ]);
    expect(options.tags).toEqual([
      { tag: 'Performance', normalizedTag: 'performance', count: 3 },
      { tag: 'SQLite', normalizedTag: 'sqlite', count: 2 },
      { tag: 'Design', normalizedTag: 'design', count: 1 },
    ]);
  });
});
