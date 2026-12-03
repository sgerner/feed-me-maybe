import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { applyArticleState } from '#lib/server/article-state.ts';
import { initializeDatabase } from '#lib/server/db/migrate.ts';
import { getDb } from '#lib/server/db/index.ts';
import { isReadOnlySearchQuery } from '#lib/search-query.ts';
import {
  createSavedSearch,
  deleteSavedSearch,
  listPinnedSavedSearches,
  listSavedSearches,
  SavedSearchError,
  updateSavedSearch,
} from './saved-searches';
import * as searchModule from './search';
import {
  buildBatchCountQuery,
  countSearchMatches,
  parseSearchQuery,
} from './search';
import { load as loadLayout } from '../../routes/+layout.server';
import { load as loadSearchPage } from '../../routes/search/+page.server';

describe('saved searches service, counts, and migration', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-saved-searches-');
  });

  beforeEach(() => {
    testDb.reset();
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-science',
      url: 'https://example.com/science.xml',
      title: 'Science Daily',
      category: 'science',
      enabled: 1,
      now,
    });
    insertTestFeed(db, {
      id: 'feed-paused',
      url: 'https://example.com/paused.xml',
      title: 'Paused Lab Notes',
      category: 'science',
      enabled: 0,
      now,
    });

    insertTestArticle(db, {
      id: 'art-unread',
      feedId: 'feed-science',
      url: 'https://example.com/quantum-1',
      title: 'Quantum computing milestone',
      summary: 'Unread science story about quantum hardware.',
      content: 'Detailed quantum processor benchmark.',
      publishedAt: now - 1_000,
      fetchedAt: now - 1_000,
      read: 0,
      saved: 1,
      hidden: 0,
      thumbsDown: 0,
      rejected: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'art-read',
      feedId: 'feed-science',
      url: 'https://example.com/quantum-2',
      title: 'Quantum theory retrospective',
      summary: 'Already read quantum article.',
      content: 'Historical overview of quantum mechanics.',
      publishedAt: now - 2_000,
      fetchedAt: now - 2_000,
      read: 1,
      saved: 0,
      hidden: 0,
      thumbsDown: 0,
      rejected: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'art-hidden',
      feedId: 'feed-science',
      url: 'https://example.com/quantum-hidden',
      title: 'Hidden quantum rumor',
      summary: 'Unread but hidden quantum post.',
      content: 'Speculative quantum rumor.',
      publishedAt: now - 3_000,
      fetchedAt: now - 3_000,
      read: 0,
      saved: 1,
      hidden: 1,
      thumbsDown: 0,
      rejected: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'art-rejected',
      feedId: 'feed-science',
      url: 'https://example.com/quantum-rejected',
      title: 'Rejected quantum clickbait',
      summary: 'Unread rejected quantum story.',
      content: 'Low-quality quantum hype.',
      publishedAt: now - 4_000,
      fetchedAt: now - 4_000,
      read: 0,
      saved: 1,
      hidden: 0,
      thumbsDown: 1,
      rejected: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'art-paused',
      feedId: 'feed-paused',
      url: 'https://example.com/quantum-paused',
      title: 'Paused feed quantum note',
      summary: 'Unread quantum note from a paused feed.',
      content: 'Paused quantum experiment log.',
      publishedAt: now - 5_000,
      fetchedAt: now - 5_000,
      read: 0,
      saved: 1,
      hidden: 0,
      thumbsDown: 0,
      rejected: 0,
      now,
    });
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('persists sort modes and preserves relevance on non-empty filter-only and negation-only queries', () => {
    const newestText = createSavedSearch({
      name: 'Quantum Newest',
      query: 'quantum',
      sort: 'recent',
      pinned: true,
    });
    expect(newestText.sort).toBe('recent');

    const defaultRelevance = createSavedSearch({
      name: 'Quantum Relevance',
      query: 'quantum',
      pinned: false,
    });
    expect(defaultRelevance.sort).toBe('relevance');

    const filterOnly = createSavedSearch({
      name: 'Science Unread',
      query: 'category:science is:unread',
      sort: 'relevance',
      pinned: true,
    });
    expect(filterOnly.sort).toBe('relevance');

    const negationOnly = createSavedSearch({
      name: 'No Clickbait',
      query: '-clickbait',
      sort: 'relevance',
      pinned: false,
    });
    expect(negationOnly.sort).toBe('relevance');

    // Updating a relevance search to a filter-only query without passing sort preserves relevance
    const updatedToFilter = updateSavedSearch(defaultRelevance.id, {
      query: 'is:unread category:science',
    });
    expect(updatedToFilter.sort).toBe('relevance');

    // Explicit sort=recent on filter-only search is also preserved
    const updatedToRecent = updateSavedSearch(defaultRelevance.id, {
      sort: 'recent',
    });
    expect(updatedToRecent.sort).toBe('recent');

    // Validation errors on invalid sort, name, query, description, or non-field IDs
    expect(() =>
      createSavedSearch({
        name: 'Bad Sort',
        query: 'quantum',
        sort: 'oldest' as never,
      }),
    ).toThrow(SavedSearchError);
    expect(() =>
      createSavedSearch({
        name: 'Bad Sort',
        query: 'quantum',
        sort: 'oldest' as never,
      }),
    ).toThrow(
      expect.objectContaining({
        status: 400,
        field: 'sort',
      }),
    );
    expect(() =>
      createSavedSearch({
        name: 'Empty Query',
        query: '   ',
      }),
    ).toThrow(SavedSearchError);
    expect(() =>
      createSavedSearch({
        name: 'Empty Query',
        query: '   ',
      }),
    ).toThrow(
      expect.objectContaining({
        status: 400,
        field: 'query',
      }),
    );
    expect(() =>
      createSavedSearch({
        name: '   ',
        query: 'quantum',
      }),
    ).toThrow(
      expect.objectContaining({
        status: 400,
        field: 'name',
      }),
    );
    expect(() =>
      createSavedSearch({
        name: 'Bad Operator',
        query: 'quantum before:not-a-date',
      }),
    ).toThrow(
      expect.objectContaining({
        status: 400,
        field: 'query',
      }),
    );
    expect(() =>
      createSavedSearch({
        name: 'Too Long Description',
        query: 'quantum',
        description: 'x'.repeat(501),
      }),
    ).toThrow(
      expect.objectContaining({
        status: 400,
        field: 'description',
      }),
    );
    expect(() => updateSavedSearch('missing-id', { name: 'Missing' })).toThrow(
      expect.objectContaining({
        status: 404,
        field: undefined,
      }),
    );
  });

  it('excludes paused feeds, hidden articles, and rejected articles from unread badges unless explicitly targeted', () => {
    // Standard topic search: art-unread + art-read + art-rejected (hidden=0) are visible in search,
    // while unread badge excludes art-read (read=1), art-hidden (hidden=1), art-rejected (rejected=1), and art-paused (enabled=0).
    const standard = createSavedSearch({
      name: 'Quantum Watch',
      query: 'quantum',
      pinned: true,
    });
    expect(standard.unreadCount).toBe(1);
    expect(standard.totalCount).toBe(3);

    // is:saved includes hidden/paused/rejected bookmarks in totalCount (4 saved items),
    // and includes unread non-rejected bookmarks across active, hidden, and paused feeds (3 unread).
    const savedBookmarks = createSavedSearch({
      name: 'Saved Quantum',
      query: 'quantum is:saved',
      pinned: true,
    });
    expect(savedBookmarks.totalCount).toBe(4);
    expect(savedBookmarks.unreadCount).toBe(3);

    const readOnlyArchive = createSavedSearch({
      name: 'Read Archive',
      query: 'is:read',
      sort: 'recent',
      pinned: true,
    });
    expect(readOnlyArchive.totalCount).toBe(1);
    expect(readOnlyArchive.unreadCount).toBe(0);

    // Explicitly targeting a paused feed includes its unread non-hidden non-rejected items.
    const explicitPausedFeed = createSavedSearch({
      name: 'Paused Lab',
      query: 'quantum feed:"Paused Lab Notes"',
      pinned: true,
    });
    expect(explicitPausedFeed.totalCount).toBe(1);
    expect(explicitPausedFeed.unreadCount).toBe(1);

    // Explicitly targeting hidden items counts unread hidden items (not rejected or paused).
    const explicitHidden = createSavedSearch({
      name: 'Hidden Quantum',
      query: 'quantum is:hidden',
      pinned: true,
    });
    expect(explicitHidden.totalCount).toBe(1);
    expect(explicitHidden.unreadCount).toBe(1);

    // Explicitly targeting rejected items counts unread rejected items from enabled feeds.
    const explicitRejected = createSavedSearch({
      name: 'Rejected Quantum',
      query: 'quantum is:rejected',
      pinned: true,
    });
    expect(explicitRejected.totalCount).toBe(1);
    expect(explicitRejected.unreadCount).toBe(1);
  });

  it('updates sidebar pinned searches and unread counts after triage and unpinning', async () => {
    const pinned = createSavedSearch({
      name: 'Quantum Monitor',
      query: 'quantum',
      sort: 'recent',
      pinned: true,
    });
    const unpinned = createSavedSearch({
      name: 'Archive Query',
      query: 'retrospective',
      pinned: false,
    });

    const depends = vi.fn();
    const initialLayout = (await loadLayout({
      locals: { sessionId: 'session-1' },
      depends,
    } as never)) as {
      pinnedSearches: Array<{
        id: string;
        name: string;
        sort: string;
        unreadCount: number;
      }>;
    };

    expect(depends).toHaveBeenCalledWith('app:reader-counts');
    expect(initialLayout.pinnedSearches).toHaveLength(1);
    expect(initialLayout.pinnedSearches[0]).toMatchObject({
      id: pinned.id,
      name: 'Quantum Monitor',
      sort: 'recent',
      unreadCount: 1,
    });

    // Triage art-unread -> read; unreadCount drops to 0
    applyArticleState({
      articleIds: ['art-unread'],
      action: 'read',
      idempotencyKey: 'triage-read-1',
    });

    const afterRead = listPinnedSavedSearches();
    expect(afterRead[0]?.unreadCount).toBe(0);

    // Unpin removes from sidebar list while keeping in /search list
    updateSavedSearch(pinned.id, { pinned: false });
    expect(listPinnedSavedSearches()).toHaveLength(0);
    expect(listSavedSearches().map((item) => item.id)).toEqual(
      expect.arrayContaining([pinned.id, unpinned.id]),
    );

    expect(deleteSavedSearch(unpinned.id)).toBe(true);
  });

  it('applies migration v12 idempotently and backfills legacy saved_searches rows', () => {
    const db = getDb();
    const now = Date.now();

    // Simulate legacy rows prior to migration 12 with filter-only, invalid, and empty sort values
    db.prepare(
      `INSERT INTO saved_searches (id, name, query, description, sort, pinned, created_at, updated_at)
       VALUES (?, ?, ?, '', 'relevance', 1, ?, ?),
              (?, ?, ?, '', 'invalid_mode', 1, ?, ?),
              (?, ?, ?, '', 'relevance', 0, ?, ?)`,
    ).run(
      'legacy-filter',
      'Legacy Filter',
      'category:science is:unread',
      now,
      now,
      'legacy-text',
      'Legacy Text',
      'quantum',
      now,
      now,
      'legacy-empty',
      'Legacy Empty',
      '   ',
      now,
      now,
    );
    db.prepare('DELETE FROM schema_migrations WHERE version = 12').run();

    initializeDatabase();
    initializeDatabase();

    const migrated = db
      .prepare('SELECT id, sort FROM saved_searches ORDER BY id ASC')
      .all() as Array<{ id: string; sort: string }>;
    expect(migrated).toEqual([
      { id: 'legacy-empty', sort: 'recent' },
      { id: 'legacy-filter', sort: 'relevance' },
      { id: 'legacy-text', sort: 'relevance' },
    ]);
  });

  it('matches per-query countSearchMatches across negations, filters, and states in <= 2 SQLite statements', () => {
    const db = getDb();

    // Empty saved_searches executes 1 SQLite statement
    const emptyPrepareSpy = vi.spyOn(db, 'prepare');
    expect(listPinnedSavedSearches()).toEqual([]);
    expect(emptyPrepareSpy).toHaveBeenCalledTimes(1);
    emptyPrepareSpy.mockRestore();

    const queries = [
      { name: 'Standard Quantum', query: 'quantum', pinned: true },
      { name: 'Positive Minus Hype', query: 'quantum -hype', pinned: true },
      { name: 'Standalone Negation A', query: '-rumor -hype', pinned: true },
      {
        name: 'Standalone Negation Shared',
        query: '-rumor -hype category:science',
        pinned: true,
      },
      { name: 'Saved Quantum', query: 'quantum is:saved', pinned: true },
      { name: 'Hidden Quantum', query: 'quantum is:hidden', pinned: false },
      { name: 'Rejected Quantum', query: 'quantum is:rejected', pinned: false },
      { name: 'Read Quantum', query: 'quantum is:read', pinned: true },
      {
        name: 'Paused Feed Explicit',
        query: 'quantum feed:"Paused Lab Notes"',
        pinned: true,
      },
      {
        name: 'Recent Date Filter',
        query: 'category:science after:2020-01-01',
        pinned: false,
      },
    ];

    for (const item of queries) {
      createSavedSearch(item);
    }

    const prepareSpy = vi.spyOn(db, 'prepare');
    const parseSpy = vi.spyOn(searchModule, 'parseSearchQuery');
    const allSaved = listSavedSearches();
    expect(prepareSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(parseSpy).toHaveBeenCalledTimes(queries.length);
    prepareSpy.mockClear();
    parseSpy.mockClear();

    const pinnedCount = queries.filter((q) => q.pinned).length;
    const pinnedSaved = listPinnedSavedSearches();
    expect(prepareSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(parseSpy).toHaveBeenCalledTimes(pinnedCount);
    prepareSpy.mockRestore();
    parseSpy.mockRestore();

    expect(allSaved).toHaveLength(queries.length);
    for (const entry of allSaved) {
      const single = countSearchMatches(entry.query);
      expect({
        query: entry.query,
        unreadCount: entry.unreadCount,
        totalCount: entry.totalCount,
      }).toEqual({
        query: entry.query,
        unreadCount: single.unreadCount,
        totalCount: single.totalCount,
      });
    }

    // Sidebar pinned searches skip unused totalCount on non-read queries while populating totalCount for is:read badges
    expect(pinnedSaved).toHaveLength(queries.filter((q) => q.pinned).length);
    for (const entry of pinnedSaved) {
      const single = countSearchMatches(entry.query);
      expect(entry.unreadCount).toBe(single.unreadCount);
      expect(entry.totalCount).toBe(
        isReadOnlySearchQuery(entry.query) ? single.totalCount : 0,
      );
    }
  });

  it('uses covering indexes and materializes negated FTS5 rowids once in EXPLAIN QUERY PLAN', () => {
    const db = getDb();
    const parsedBatch = [
      parseSearchQuery('quantum'),
      parseSearchQuery('-clickbait -rumor'),
      parseSearchQuery('-clickbait -rumor category:science'),
    ];

    const builtUnread = buildBatchCountQuery(parsedBatch, {
      includeTotal: false,
    });
    const planRows = db
      .prepare(`EXPLAIN QUERY PLAN ${builtUnread.sql}`)
      .all(...builtUnread.params) as Array<{ detail: string }>;
    const details = planRows.map((row) => row.detail);

    expect(
      details.some((detail) =>
        detail.includes('COVERING INDEX idx_articles_search_counts'),
      ),
    ).toBe(true);
    expect(
      details.filter((detail) => detail.startsWith('MATERIALIZE fts_neg_')),
    ).toHaveLength(1);

    const pinnedListPlan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id, name, query, description, sort, pinned, created_at, updated_at
         FROM saved_searches
         WHERE pinned = 1
         ORDER BY lower(name) ASC, updated_at DESC`,
      )
      .all() as Array<{ detail: string }>;
    expect(
      pinnedListPlan.some((row) =>
        row.detail.includes('COVERING INDEX idx_saved_searches_pinned_order'),
      ),
    ).toBe(true);
  });

  it('shares per-request savedSearches on event.locals across +layout.server.ts and /search/+page.server.ts', async () => {
    const pinned = createSavedSearch({
      name: 'Pinned Quantum',
      query: 'quantum',
      pinned: true,
    });
    const unpinned = createSavedSearch({
      name: 'Unpinned Science',
      query: 'category:science',
      pinned: false,
    });

    const db = getDb();
    const prepareSpy = vi.spyOn(db, 'prepare');
    const sharedLocals: App.Locals = { sessionId: 'session-shared' };
    const layoutDepends = vi.fn();
    const pageDepends = vi.fn();

    const layoutData = (await loadLayout({
      locals: sharedLocals,
      depends: layoutDepends,
      url: new URL('http://localhost/search?q=quantum'),
    } as never)) as { pinnedSearches: Array<{ id: string }> };

    const callsAfterLayout = prepareSpy.mock.calls.length;

    const pageData = (await loadSearchPage({
      locals: sharedLocals,
      depends: pageDepends,
    } as never)) as {
      savedSearches: Array<{
        id: string;
        unreadCount: number;
        totalCount: number;
      }>;
    };

    // +page.server.ts reuses event.locals.savedSearches with zero extra DB queries
    expect(prepareSpy.mock.calls.length).toBe(callsAfterLayout);
    prepareSpy.mockRestore();

    expect(layoutDepends).toHaveBeenCalledWith('app:reader-counts');
    expect(pageDepends).toHaveBeenCalledWith('app:reader-counts');
    expect(layoutData.pinnedSearches.map((item) => item.id)).toEqual([
      pinned.id,
    ]);
    expect(pageData.savedSearches.map((item) => item.id)).toEqual([
      pinned.id,
      unpinned.id,
    ]);
    expect(pageData.savedSearches[0]?.totalCount).toBe(3);
  });
});
