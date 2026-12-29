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
import {
  createSavedSearch,
  deleteSavedSearch,
  listPinnedSavedSearches,
  listSavedSearches,
  SavedSearchError,
  updateSavedSearch,
} from './saved-searches';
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

    // Explicit sort=oldest is accepted and persisted
    const oldestSearch = createSavedSearch({
      name: 'Oldest Quantum',
      query: 'quantum',
      sort: 'oldest',
    });
    expect(oldestSearch.sort).toBe('oldest');

    // Validation errors on invalid sort, name, query, description, or non-field IDs
    expect(() =>
      createSavedSearch({
        name: 'Bad Sort',
        query: 'quantum',
        sort: 'invalid' as never,
      }),
    ).toThrow(SavedSearchError);
    expect(() =>
      createSavedSearch({
        name: 'Bad Sort',
        query: 'quantum',
        sort: 'invalid' as never,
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

    // is:saved includes unread non-rejected bookmarks across active, hidden, and paused feeds,
    // while still excluding rejected items (art-unread + art-hidden + art-paused = 3 unread out of 4 saved).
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

  it('evaluates field, domain, source, and rolling relative date queries dynamically on schema v19 without extra saved-search schema changes', () => {
    const db = getDb();
    const now = Date.now();

    const maxMigration = db
      .prepare(
        "SELECT version FROM schema_migrations WHERE name = 'articles_read_order_index'",
      )
      .get() as { version: number };
    expect(maxMigration.version).toBe(19);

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
    // Matches art-unread (unread), art-read (read), art-rejected (rejected, hidden=0) within last 7 days
    expect(rollingSaved.query).toBe(
      'title:quantum -feed:"Noise Wire" -domain:archive.example.com date:P1W/',
    );
    expect(rollingSaved.unreadCount).toBe(1);
    expect(rollingSaved.totalCount).toBe(3);

    // Move art-old-quantum into the rolling 7-day window without changing domain -> still excluded by -domain:
    db.prepare('UPDATE articles SET published_at = ? WHERE id = ?').run(
      now - 3_600_000,
      'art-old-quantum',
    );
    expect(listPinnedSavedSearches()[0]?.unreadCount).toBe(1);

    // Update URL to main science domain -> dynamically enters rolling saved search unread badge
    db.prepare('UPDATE articles SET url = ? WHERE id = ?').run(
      'https://example.com/fresh-quantum',
      'art-old-quantum',
    );
    const refreshedPinned = listPinnedSavedSearches()[0];
    expect(refreshedPinned?.unreadCount).toBe(2);
    expect(refreshedPinned?.totalCount).toBe(0);
    const refreshedFull = listSavedSearches()[0];
    expect(refreshedFull?.unreadCount).toBe(2);
    expect(refreshedFull?.totalCount).toBe(4);
  });

  it('batches saved-search counts in <= 2 statements using covering indexes, shares request locals, and enforces parser parity on pinned badges and legacy rows', async () => {
    const db = getDb();
    const now = Date.now();

    createSavedSearch({
      name: 'Unread Science',
      query: 'category:science is:read is:unread',
      pinned: true,
    });
    createSavedSearch({
      name: 'Read Science',
      query: 'quantum is:unread is:read',
      pinned: true,
    });
    createSavedSearch({
      name: 'Saved Override',
      query: 'quantum is:unread,saved',
      pinned: true,
    });
    createSavedSearch({
      name: 'Negated Clickbait',
      query: '-hype',
      pinned: true,
    });
    createSavedSearch({
      name: 'Another Negated Clickbait',
      query: '-hype category:science',
      pinned: false,
    });

    // Reject unsupported is: tokens on create
    for (const invalid of [
      'quantum is:starred',
      'quantum is:unread,starred',
      'quantum -is:saved',
    ]) {
      expect(() =>
        createSavedSearch({
          name: 'Invalid State',
          query: invalid,
          pinned: true,
        }),
      ).toThrow(SavedSearchError);
    }

    let preparedSql: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      preparedSql.push(sql);
      return origPrepare(sql);
    }) as typeof db.prepare);

    try {
      const allSaved = listSavedSearches();
      expect(preparedSql.length).toBeLessThanOrEqual(2);
      expect(allSaved).toHaveLength(5);
      expect(preparedSql.some((sql) => sql.includes('FROM articles a'))).toBe(
        true,
      );

      preparedSql = [];
      const readOnlyPinned = allSaved.find((s) => s.name === 'Read Science')!;
      const pinnedWithReadOnly = listPinnedSavedSearches();
      expect(preparedSql.length).toBeLessThanOrEqual(2);

      // `quantum is:unread is:read` has effective state `read`: totalCount=1, unreadCount=0
      expect(
        pinnedWithReadOnly.find((s) => s.id === readOnlyPinned.id),
      ).toMatchObject({
        unreadCount: 0,
        totalCount: 1,
      });
      // `category:science is:read is:unread` has effective state `unread`: unreadCount=1
      expect(
        pinnedWithReadOnly.find((s) => s.name === 'Unread Science')
          ?.unreadCount,
      ).toBe(1);
      // `quantum is:unread,saved` has effective state `saved`: unreadCount=3 (active + hidden + paused)
      expect(
        pinnedWithReadOnly.find((s) => s.name === 'Saved Override')
          ?.unreadCount,
      ).toBe(3);

      prepareSpy.mockRestore();
      updateSavedSearch(readOnlyPinned.id, { pinned: false });

      preparedSql = [];
      const unreadSpy = vi.spyOn(db, 'prepare').mockImplementation(((
        sql: string,
      ) => {
        preparedSql.push(sql);
        return origPrepare(sql);
      }) as typeof db.prepare);
      try {
        const pinnedUnreadOnly = listPinnedSavedSearches();
        expect(preparedSql.length).toBeLessThanOrEqual(2);
        expect(pinnedUnreadOnly).toHaveLength(3);

        const selectPinnedSql = preparedSql[0]!;
        const pinnedPlan = origPrepare(`EXPLAIN QUERY PLAN ${selectPinnedSql}`)
          .all()
          .map((r) => String((r as { detail: string }).detail))
          .join('\n');
        expect(pinnedPlan).toContain('idx_saved_searches_pinned_order');

        unreadSpy.mockRestore();
        const secondNeg = allSaved.find(
          (s) => s.name === 'Another Negated Clickbait',
        )!;
        updateSavedSearch(secondNeg.id, { pinned: true });

        const capturedPlans: Array<{ sql: string; params: unknown[] }> = [];
        const paramSpy = vi.spyOn(db, 'prepare').mockImplementation(((
          sql: string,
        ) => {
          const stmt = origPrepare(sql);
          const origGet = stmt.get.bind(stmt);
          stmt.get = ((...params: unknown[]) => {
            if (sql.includes('FROM articles a')) {
              capturedPlans.push({ sql, params });
            }
            return origGet(...params);
          }) as typeof stmt.get;
          return stmt;
        }) as typeof db.prepare);
        try {
          listPinnedSavedSearches();
          expect(capturedPlans).toHaveLength(1);
          const { sql, params } = capturedPlans[0]!;
          const batchPlan = origPrepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...params)
            .map((r) => String((r as { detail: string }).detail))
            .join('\n');
          expect(batchPlan).toContain(
            'COVERING INDEX idx_articles_search_counts',
          );
          expect(batchPlan.match(/MATERIALIZE fts_neg_/g)?.length ?? 0).toBe(1);
        } finally {
          paramSpy.mockRestore();
        }
      } finally {
        unreadSpy.mockRestore();
      }
    } finally {
      prepareSpy.mockRestore();
    }

    // Verify per-request locals sharing between +layout.server.ts and /search/+page.server.ts
    let layoutAndPageQueries = 0;
    const countSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      if (
        sql.includes('FROM saved_searches') ||
        sql.includes('FROM articles a')
      ) {
        layoutAndPageQueries++;
      }
      return origPrepare(sql);
    }) as typeof db.prepare);
    try {
      const sharedLocals: Record<string, unknown> = {
        sessionId: 'sess-shared',
      };
      const depends = vi.fn();
      const pageData = (await loadSearchPage({
        locals: sharedLocals,
        depends,
      } as never)) as { savedSearches: unknown[] };
      const layoutData = (await loadLayout({
        locals: sharedLocals,
        depends,
      } as never)) as { pinnedSearches: unknown[] };
      expect(pageData.savedSearches.length).toBeGreaterThan(0);
      expect(layoutData.pinnedSearches.length).toBeGreaterThan(0);
      expect(layoutAndPageQueries).toBe(2);
    } finally {
      countSpy.mockRestore();
    }

    // Legacy invalid saved-search row allows metadata-only updates without throwing while blocking invalid query edits
    db.prepare(
      `INSERT INTO saved_searches (id, name, query, description, sort, pinned, created_at, updated_at)
       VALUES (?, ?, ?, '', 'relevance', 1, ?, ?)`,
    ).run('legacy-invalid-op', 'Old Broken', 'quantum is:starred', now, now);

    const renamedLegacy = updateSavedSearch('legacy-invalid-op', {
      name: 'Old Broken Unpinned',
      pinned: false,
    });
    expect(renamedLegacy).toMatchObject({
      id: 'legacy-invalid-op',
      name: 'Old Broken Unpinned',
      pinned: false,
      sort: 'recent',
      totalCount: 0,
      unreadCount: 0,
    });
    expect(() =>
      updateSavedSearch('legacy-invalid-op', { query: 'quantum is:starred' }),
    ).toThrow(SavedSearchError);
  });

  it('accepts and counts saved searches using has:, -has:, and minutes: operators', () => {
    const db = testDb.db;
    const now = Date.now();
    db.prepare(
      `UPDATE articles
       SET enclosure_kind = 'audio',
           comments_url = 'https://news.ycombinator.com/item?id=42',
           note = 'Follow up on qubit error rates',
           reading_time_minutes = 6
       WHERE id = 'art-unread'`,
    ).run();
    db.prepare(
      `UPDATE articles
       SET enclosure_kind = 'video',
           reading_time_minutes = 25
       WHERE id = 'art-read'`,
    ).run();
    db.prepare(
      `INSERT INTO article_highlights
        (id, article_id, quote_text, prefix_text, suffix_text, note, body_origin, created_at, updated_at)
       VALUES (?, ?, ?, '', '', '', 'full', ?, ?)`,
    ).run('hl-saved-1', 'art-unread', 'Fault-tolerant milestone', now, now);

    const quickUnread = createSavedSearch({
      name: 'Quick Unread',
      query: 'is:unread minutes:<=10',
      pinned: true,
    });
    expect(quickUnread.unreadCount).toBe(1);
    expect(quickUnread.totalCount).toBe(1);

    const podcasts = createSavedSearch({
      name: 'Podcasts with Notes',
      query: 'has:audio has:notes has:highlights -has:video',
    });
    expect(podcasts.unreadCount).toBe(1);
    expect(podcasts.totalCount).toBe(1);

    expect(() =>
      createSavedSearch({
        name: 'Invalid Has',
        query: 'has:podcast',
      }),
    ).toThrow(
      expect.objectContaining({
        status: 400,
        field: 'query',
      }),
    );

    expect(() =>
      createSavedSearch({
        name: 'Invalid Minutes',
        query: '-minutes:10',
      }),
    ).toThrow(
      expect.objectContaining({
        status: 400,
        field: 'query',
      }),
    );
  });
});
