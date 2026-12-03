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

  it('persists sort modes and preserves relevance on non-empty filter-only and negation-only queries while rejecting unsupported tokens', () => {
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

    const savedRelevance = createSavedSearch({
      name: 'Saved Ranked',
      query: 'is:saved',
      sort: 'relevance',
      pinned: true,
    });
    expect(savedRelevance.sort).toBe('relevance');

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

    // Validation errors on invalid sort, name, query, unsupported is: tokens, description, or missing IDs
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
    const commaState = createSavedSearch({
      name: 'Comma State Saved',
      query: 'is:unread,saved',
      sort: 'relevance',
      pinned: false,
    });
    expect(commaState.sort).toBe('relevance');
    expect(commaState.unreadCount).toBe(3);
    expect(commaState.totalCount).toBe(4);

    for (const badQuery of [
      'quantum before:not-a-date',
      'is:starred',
      'is:unread,starred',
      '-is:saved',
      'NOT is:rejected',
    ]) {
      expect(() =>
        createSavedSearch({
          name: 'Bad Operator',
          query: badQuery,
        }),
      ).toThrow(
        expect.objectContaining({
          status: 400,
          field: 'query',
        }),
      );
    }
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

  it('computes accurate unread and read-only pinned badges across paused feeds, hidden/rejected items, and repeated filters', () => {
    const standard = createSavedSearch({
      name: 'Quantum Watch',
      query: 'quantum',
      pinned: true,
    });
    expect(standard.unreadCount).toBe(1);
    expect(standard.totalCount).toBe(3);

    // is:saved counts unread non-rejected bookmarks across active, hidden, and paused feeds (3 of 4 saved)
    const savedBookmarks = createSavedSearch({
      name: 'Saved Quantum',
      query: 'quantum is:saved',
      pinned: true,
    });
    expect(savedBookmarks.totalCount).toBe(4);
    expect(savedBookmarks.unreadCount).toBe(3);

    const filterSaved = createSavedSearch({
      name: 'All Saved',
      query: 'is:saved',
      pinned: true,
    });
    expect(filterSaved.totalCount).toBe(4);
    expect(filterSaved.unreadCount).toBe(3);

    // Repeated state filters honor last-recognized-state-wins across counts and pinned badges
    const repeatedUnreadThenSaved = createSavedSearch({
      name: 'Repeated Unread Then Saved',
      query: 'quantum is:unread is:saved',
      pinned: true,
    });
    expect(repeatedUnreadThenSaved.totalCount).toBe(4);
    expect(repeatedUnreadThenSaved.unreadCount).toBe(3);

    const repeatedSavedThenUnread = createSavedSearch({
      name: 'Repeated Saved Then Unread',
      query: 'quantum is:saved is:unread',
      pinned: true,
    });
    expect(repeatedSavedThenUnread.totalCount).toBe(2);
    expect(repeatedSavedThenUnread.unreadCount).toBe(1);

    // Read-only saved search reports matched read totalCount and 0 unreadCount in both list and pinned queries
    const readOnlyArchive = createSavedSearch({
      name: 'Read Archive',
      query: 'is:unread is:read',
      sort: 'recent',
      pinned: true,
    });
    expect(readOnlyArchive.totalCount).toBe(1);
    expect(readOnlyArchive.unreadCount).toBe(0);
    expect(
      listPinnedSavedSearches().find((s) => s.id === readOnlyArchive.id),
    ).toMatchObject({
      totalCount: 1,
      unreadCount: 0,
    });

    // Explicitly targeting a paused feed includes its unread non-hidden non-rejected items
    const explicitPausedFeed = createSavedSearch({
      name: 'Paused Lab',
      query: 'quantum feed:"Paused Lab Notes"',
      pinned: true,
    });
    expect(explicitPausedFeed.totalCount).toBe(1);
    expect(explicitPausedFeed.unreadCount).toBe(1);

    // Explicitly targeting hidden items counts unread hidden items (not rejected or paused)
    const explicitHidden = createSavedSearch({
      name: 'Hidden Quantum',
      query: 'quantum is:hidden',
      pinned: true,
    });
    expect(explicitHidden.totalCount).toBe(1);
    expect(explicitHidden.unreadCount).toBe(1);

    // Explicitly targeting rejected items counts unread rejected items from enabled feeds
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

    // Sidebar pinned searches compute totalCount only for read-only badges and skip unused totalCount otherwise
    expect(pinnedSaved).toHaveLength(pinnedCount);
    for (const entry of pinnedSaved) {
      const single = countSearchMatches(entry.query);
      expect(entry.unreadCount).toBe(single.unreadCount);
      if (isReadOnlySearchQuery(entry.query)) {
        expect(entry.totalCount).toBe(single.totalCount);
      } else {
        expect(entry.totalCount).toBe(0);
      }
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

  it('evaluates field, domain, source, and rolling relative date queries dynamically on schema v17', () => {
    const db = getDb();
    const now = Date.now();

    const maxMigration = db
      .prepare('SELECT MAX(version) AS version FROM schema_migrations')
      .get() as { version: number };
    expect(maxMigration.version).toBe(17);

    insertTestFeed(db, {
      id: 'feed-noise',
      url: 'https://noise.example.org/rss',
      title: 'Noise Wire',
      category: 'gossip',
      enabled: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'art-old-quantum',
      feedId: 'feed-science',
      url: 'https://archive.example.com/old-quantum',
      title: 'Quantum archive from last month',
      author: 'Old Chronicler',
      summary: 'Archival quantum summary.',
      content: 'Archival quantum content.',
      publishedAt: now - 14 * 86_400_000,
      fetchedAt: now - 14 * 86_400_000,
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'art-noise-quantum',
      feedId: 'feed-noise',
      url: 'https://spam.noise.example.org/quantum',
      title: 'Quantum hype',
      author: 'Spam Bot',
      summary: 'Quantum summary.',
      content: 'Quantum content.',
      publishedAt: now - 500,
      fetchedAt: now - 500,
      read: 0,
      now,
    });

    const rollingSaved = createSavedSearch({
      name: 'Recent Clean Quantum',
      query:
        'title:quantum -feed:"Noise Wire" -domain:archive.example.com date:P1W/',
      pinned: true,
    });
    expect(rollingSaved.unreadCount).toBe(1);
    expect(rollingSaved.totalCount).toBe(3);

    db.prepare('UPDATE articles SET published_at = ? WHERE id = ?').run(
      now - 3_600_000,
      'art-old-quantum',
    );
    expect(listPinnedSavedSearches()[0]?.unreadCount).toBe(1);

    db.prepare('UPDATE articles SET url = ? WHERE id = ?').run(
      'https://example.com/fresh-quantum',
      'art-old-quantum',
    );
    expect(listPinnedSavedSearches()[0]?.unreadCount).toBe(2);
    expect(listSavedSearches()[0]?.totalCount).toBe(4);
  });

  it('allows unpinning and renaming legacy saved searches with invalid stored queries while coercing sort to recent', () => {
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO saved_searches (id, name, query, description, sort, pinned, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'relevance', 1, ?, ?),
              (?, ?, ?, ?, 'relevance', 1, ?, ?)`,
    ).run(
      'legacy-invalid-date',
      'Legacy Bad Date',
      'quantum before:not-a-valid-date',
      'Imported legacy rule',
      now,
      now,
      'legacy-unsupported-flag',
      'Legacy Flag',
      'is:starred',
      '',
      now,
      now,
    );

    const pinnedBefore = listPinnedSavedSearches();
    expect(pinnedBefore).toEqual([
      expect.objectContaining({
        id: 'legacy-invalid-date',
        query: 'quantum before:not-a-valid-date',
        sort: 'recent',
        pinned: true,
        unreadCount: 0,
        totalCount: 0,
      }),
      expect.objectContaining({
        id: 'legacy-unsupported-flag',
        query: 'is:starred',
        sort: 'recent',
        pinned: true,
        unreadCount: 0,
        totalCount: 0,
      }),
    ]);

    const unpinned = updateSavedSearch('legacy-invalid-date', {
      pinned: false,
    });
    expect(unpinned).toMatchObject({
      id: 'legacy-invalid-date',
      name: 'Legacy Bad Date',
      query: 'quantum before:not-a-valid-date',
      sort: 'recent',
      pinned: false,
      unreadCount: 0,
      totalCount: 0,
    });

    const renamed = updateSavedSearch('legacy-unsupported-flag', {
      name: 'Archived Starred Rule',
      description: 'Kept for reference',
      sort: 'relevance',
    });
    expect(renamed).toMatchObject({
      id: 'legacy-unsupported-flag',
      name: 'Archived Starred Rule',
      query: 'is:starred',
      description: 'Kept for reference',
      sort: 'recent',
      pinned: true,
    });

    expect(() =>
      updateSavedSearch('legacy-invalid-date', {
        query: 'quantum before:still-invalid',
      }),
    ).toThrow(SavedSearchError);
  });
});
