import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';

describe('reading history query, routes, and offline snapshot', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-history-');
  });

  beforeEach(() => {
    testDb.reset();
    testDb.db
      .prepare("DELETE FROM app_settings WHERE key != 'admin_password_hash'")
      .run();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('orders visible read stories by COALESCE(read_at, updated_at, fetched_at) DESC, id DESC and includes pure hide_on_open stories', async () => {
    const { listHistoryArticles } = await import('./history');
    const { recordInteraction } = await import('./interactions');
    const { applyArticleState } = await import('./article-state');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    const activeFeed = insertTestFeed(db, {
      id: 'feed-active',
      title: 'Active Feed',
      now,
    });
    const pausedFeed = insertTestFeed(db, {
      id: 'feed-paused',
      title: 'Paused Feed',
      enabled: 0,
      now,
    });

    // 1. Unread story (must be excluded)
    insertTestArticle(db, {
      id: 'art-unread',
      feedId: activeFeed,
      title: 'Unread Story',
      publishedAt: now - 1_000,
      fetchedAt: now - 1_000,
      read: 0,
      now,
    });

    // 2. Opened story auto-hidden via hide_on_open (must be included)
    insertTestArticle(db, {
      id: 'art-opened-auto-hidden',
      feedId: activeFeed,
      title: 'Opened Auto Hidden Story',
      publishedAt: now - 50_000,
      fetchedAt: now - 50_000,
      read: 0,
      now,
    });
    recordInteraction('art-opened-auto-hidden', 'open');
    db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
      now - 2_000,
      'art-opened-auto-hidden',
    );

    // 3. Marked read with m (hidden = 0, must be included)
    insertTestArticle(db, {
      id: 'art-marked-read',
      feedId: pausedFeed,
      title: 'Marked Read From Paused Feed',
      publishedAt: now - 5_000,
      fetchedAt: now - 5_000,
      read: 1,
      hidden: 0,
      now: now - 10_000,
    });
    db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
      now - 4_000,
      'art-marked-read',
    );

    // 4. Legacy read story without read_at falls back to updated_at, then fetched_at
    insertTestArticle(db, {
      id: 'art-legacy-read',
      feedId: activeFeed,
      title: 'Legacy Read Without read_at',
      publishedAt: now - 60_000,
      fetchedAt: now - 60_000,
      read: 1,
      hidden: 0,
      now: now - 6_000,
    });
    db.prepare(
      'UPDATE articles SET read_at = NULL, updated_at = ? WHERE id = ?',
    ).run(now - 6_000, 'art-legacy-read');

    // 5. Saved and read bookmark (must be included)
    insertTestArticle(db, {
      id: 'art-saved-read',
      feedId: activeFeed,
      title: 'Saved Read Story',
      publishedAt: now - 30_000,
      fetchedAt: now - 30_000,
      read: 1,
      saved: 1,
      hidden: 0,
      now,
    });
    db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
      now - 1_000,
      'art-saved-read',
    );
    applyArticleState({
      articleIds: ['art-saved-read'],
      action: 'boost',
    });

    // 6. Opened (hide_on_open) AND subsequently manually hidden (must be excluded)
    insertTestArticle(db, {
      id: 'art-opened-then-manual-hide',
      feedId: activeFeed,
      title: 'Opened Then Manually Hidden',
      fetchedAt: now - 20_000,
      read: 0,
      now,
    });
    recordInteraction('art-opened-then-manual-hide', 'open');
    applyArticleState({
      articleIds: ['art-opened-then-manual-hide'],
      action: 'hide',
    });

    // 7. Preference-model auto-hidden read story (must be excluded)
    insertTestArticle(db, {
      id: 'art-model-hidden',
      feedId: activeFeed,
      title: 'Model Hidden Story',
      fetchedAt: now - 15_000,
      read: 1,
      hidden: 1,
      now,
    });
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-model-hide',
      'art-model-hidden',
      'hide',
      now - 1_500,
      '{"auto":true,"reason":"preference_model"}',
    );

    // 8. Bare hidden = 1 read row without interaction metadata (must be excluded)
    insertTestArticle(db, {
      id: 'art-bare-hidden',
      feedId: activeFeed,
      title: 'Bare Hidden Read Story',
      fetchedAt: now - 12_000,
      read: 1,
      hidden: 1,
      now,
    });

    // 9. Rejected / thumbs_down story (must be excluded even if opened)
    insertTestArticle(db, {
      id: 'art-rejected-open',
      feedId: activeFeed,
      title: 'Opened Then Rejected',
      fetchedAt: now - 11_000,
      read: 0,
      now,
    });
    recordInteraction('art-rejected-open', 'open');
    applyArticleState({
      articleIds: ['art-rejected-open'],
      action: 'reject',
    });

    // 10. Cleared story (must be excluded)
    insertTestArticle(db, {
      id: 'art-cleared',
      feedId: activeFeed,
      title: 'Cleared Feed Story',
      fetchedAt: now - 9_000,
      read: 1,
      hidden: 0,
      now,
    });
    db.prepare('UPDATE articles SET cleared_at = ? WHERE id = ?').run(
      now,
      'art-cleared',
    );

    const history = listHistoryArticles({ page: 1, limit: 25 });
    expect(history.totalArticles).toBe(4);
    expect(history.articles.map((a) => a.id)).toEqual([
      'art-saved-read',
      'art-opened-auto-hidden',
      'art-marked-read',
      'art-legacy-read',
    ]);
    expect(
      history.articles.find((a) => a.id === 'art-saved-read'),
    ).toMatchObject({
      read: true,
      saved: true,
      thumbs_up: true,
      boosted: true,
      hidden: false,
      hide_on_open: false,
    });
    expect(
      history.articles.find((a) => a.id === 'art-opened-auto-hidden'),
    ).toMatchObject({
      read: true,
      hidden: true,
      boosted: false,
      hide_on_open: true,
    });
    expect(
      history.articles.find((a) => a.id === 'art-marked-read'),
    ).toMatchObject({
      read: true,
      hidden: false,
      hide_on_open: false,
    });

    // Verify pagination, excludeIds, and snapshotAt
    const page1 = listHistoryArticles({ page: 1, limit: 2 });
    const page2 = listHistoryArticles({ page: 2, limit: 2 });
    expect(page1.totalPages).toBe(2);
    expect(page1.hasMore).toBe(true);
    expect(page2.hasMore).toBe(false);
    expect(page1.articles.map((a) => a.id)).toEqual([
      'art-saved-read',
      'art-opened-auto-hidden',
    ]);
    expect(page2.articles.map((a) => a.id)).toEqual([
      'art-marked-read',
      'art-legacy-read',
    ]);

    const snapshotFiltered = listHistoryArticles({
      snapshotAt: now - 3_000,
      excludeIds: ['art-marked-read'],
    });
    expect(snapshotFiltered.totalArticles).toBe(2);
    expect(snapshotFiltered.articles.map((a) => a.id)).toEqual([
      'art-legacy-read',
    ]);
  });

  it('uses idx_articles_read_order for descending read-time pagination without a temp B-tree sort', async () => {
    const { buildHistoryVisibleWhereClause, readOrderExpression } =
      await import('./history');
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, { id: 'feed-plan', now });
    for (let i = 0; i < 10; i++) {
      insertTestArticle(db, {
        id: `plan-${i}`,
        feedId,
        read: 1,
        fetchedAt: now - i * 1000,
        now,
      });
    }

    const planRows = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT a.id, f.title
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE ${buildHistoryVisibleWhereClause('a')}
         ORDER BY ${readOrderExpression('a')} DESC, a.id DESC
         LIMIT 25 OFFSET 0`,
      )
      .all() as Array<{ id: number; parent: number; detail: string }>;

    const outerDetails = planRows
      .filter((row) => row.parent === 0)
      .map((row) => row.detail)
      .join(' | ');
    expect(outerDetails).toContain('idx_articles_read_order');
    expect(outerDetails).not.toContain('USE TEMP B-TREE FOR ORDER BY');
  });

  it('serves /history page load, /api/articles?history=1, and caps /api/offline/articles historyArticles at 50', async () => {
    const { load: loadHistoryPage } =
      await import('../../routes/history/+page.server');
    const { GET: getArticlesApi } =
      await import('../../routes/api/articles/+server');
    const { GET: getOfflineSnapshot } =
      await import('../../routes/api/offline/articles/+server');
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, { id: 'feed-routes', now });

    for (let i = 0; i < 60; i++) {
      const id = `hist-${String(i).padStart(2, '0')}`;
      insertTestArticle(db, {
        id,
        feedId,
        title: `History Story ${i}`,
        fetchedAt: now - (60 - i) * 1000,
        read: 1,
        hidden: 0,
        now,
      });
      db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
        now - (60 - i) * 1000,
        id,
      );
    }

    // Auth enforcement on /history
    await expect(
      loadHistoryPage({
        locals: {},
        url: new URL('http://localhost/history'),
      } as never),
    ).rejects.toMatchObject({ status: 401 });

    // Authenticated /history server load
    const pageData = (await loadHistoryPage({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/history?page=1'),
    } as never)) as {
      articles: Array<{ id: string }>;
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      snapshotAt: number;
    };
    expect(pageData.totalArticles).toBe(60);
    expect(pageData.totalPages).toBe(3);
    expect(pageData.initialHasMore).toBe(true);
    expect(pageData.articles).toHaveLength(25);
    expect(pageData.articles[0]?.id).toBe('hist-59');

    const lastPageData = (await loadHistoryPage({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/history?page=3'),
    } as never)) as {
      articles: Array<{ id: string }>;
      page: number;
      initialHasMore: boolean;
    };
    expect(lastPageData.page).toBe(3);
    expect(lastPageData.initialHasMore).toBe(false);
    expect(lastPageData.articles).toHaveLength(10);

    // /api/articles?history=1 pagination
    const apiRes = await getArticlesApi({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/api/articles?history=1&page=2&limit=25'),
    } as never);
    const apiData = (await apiRes.json()) as {
      articles: Array<{ id: string }>;
      page: number;
      totalPages: number;
      totalArticles: number;
      hasMore: boolean;
    };
    expect(apiData.page).toBe(2);
    expect(apiData.totalArticles).toBe(60);
    expect(apiData.hasMore).toBe(true);
    expect(apiData.articles).toHaveLength(25);
    expect(apiData.articles[0]?.id).toBe('hist-34');

    // Snapshot-bounded pagination after marking two page-1 items unread + adding a post-snapshot read item
    insertTestArticle(db, {
      id: 'hist-after-snapshot',
      feedId,
      title: 'Read After Snapshot',
      fetchedAt: pageData.snapshotAt + 5_000,
      read: 1,
      saved: 1,
      hidden: 0,
      now: pageData.snapshotAt + 5_000,
    });
    db.prepare(
      'UPDATE articles SET read_at = ?, saved_at = ? WHERE id = ?',
    ).run(
      pageData.snapshotAt + 5_000,
      pageData.snapshotAt + 5_000,
      'hist-after-snapshot',
    );
    db.prepare(
      'UPDATE articles SET read = 0, read_at = NULL WHERE id IN (?, ?)',
    ).run('hist-58', 'hist-45');

    const remainingPage1Ids = pageData.articles
      .map((a) => a.id)
      .filter((id) => id !== 'hist-58' && id !== 'hist-45');
    const gaplessUrl = new URL('http://localhost/api/articles');
    gaplessUrl.searchParams.set('history', '1');
    gaplessUrl.searchParams.set('page', '2');
    gaplessUrl.searchParams.set('offset', '23');
    gaplessUrl.searchParams.set('limit', '25');
    gaplessUrl.searchParams.set('snapshotAt', String(pageData.snapshotAt));
    gaplessUrl.searchParams.set('excludeIds', remainingPage1Ids.join(','));

    const gaplessRes = await getArticlesApi({
      locals: { sessionId: 'sess' },
      url: gaplessUrl,
    } as never);
    const gaplessData = (await gaplessRes.json()) as {
      articles: Array<{ id: string }>;
      hasMore: boolean;
    };
    expect(gaplessData.articles).toHaveLength(25);
    expect(gaplessData.hasMore).toBe(true);
    // Item 26 ('hist-34') is not skipped after 2 unread removals, and post-snapshot read is excluded
    expect(gaplessData.articles[0]?.id).toBe('hist-34');
    expect(gaplessData.articles[24]?.id).toBe('hist-10');
    expect(
      gaplessData.articles.some((a) => a.id === 'hist-after-snapshot'),
    ).toBe(false);

    // /api/articles?history=1&id=... rehydrates visible history items and omits unread items
    const byIdRes = await getArticlesApi({
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/api/articles?history=1&id=hist-59&id=hist-58&id=hist-after-snapshot',
      ),
    } as never);
    const byIdData = (await byIdRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(byIdData.articles.map((a) => a.id)).toEqual([
      'hist-after-snapshot',
      'hist-59',
    ]);

    // /api/articles?saved=1 continues to work independently alongside history=1
    const savedRes = await getArticlesApi({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/api/articles?saved=1&page=1&limit=25'),
    } as never);
    const savedData = (await savedRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(savedData.articles.map((a) => a.id)).toEqual([
      'hist-after-snapshot',
    ]);

    // Bounded /api/offline/articles historyArticles snapshot (50 max)
    const snapshotRes = await getOfflineSnapshot({
      locals: { sessionId: 'sess' },
    } as never);
    const snapshotData = (await snapshotRes.json()) as {
      historyArticles: Array<{ id: string }>;
    };
    expect(snapshotData.historyArticles).toHaveLength(50);
    expect(snapshotData.historyArticles[0]?.id).toBe('hist-after-snapshot');
    expect(snapshotData.historyArticles[1]?.id).toBe('hist-59');
  });

  it('keeps history keyset cursor pagination index-backed pre/post-ANALYZE and isolates same-ms post-snapshot reads with Undo support', async () => {
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const {
      buildHistoryVisibleWhereClause,
      listHistoryArticles,
      readOrderExpression,
    } = await import('./history');
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, { id: 'feed-hist-cursor', now });

    for (let i = 1; i <= 5; i += 1) {
      const id = `hc-${i}`;
      const ts = now - i * 1_000;
      insertTestArticle(db, {
        id,
        feedId,
        read: i <= 4 ? 1 : 0,
        hidden: 0,
        publishedAt: ts,
        fetchedAt: ts,
        now: ts,
      });
      if (i <= 4) {
        db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(ts, id);
      }
    }

    const page1 = listHistoryArticles({ limit: 2 });
    expect(page1.articles.map((a) => a.id)).toEqual(['hc-1', 'hc-2']);
    expect(page1.nextCursor).toBeTruthy();

    // Post-snapshot read with exact same timestamp as `hc-2` (`now - 2_000`) and lexicographically smaller id (`a-hc-same-ms < hc-2`)
    insertTestArticle(db, {
      id: 'a-hc-same-ms',
      feedId,
      read: 0,
      hidden: 0,
      publishedAt: now - 2_000,
      fetchedAt: now - 2_000,
      now: now - 2_000,
    });
    const postRead = applyArticleState({
      articleIds: ['a-hc-same-ms'],
      action: 'read',
      queuedAt: now - 2_000,
      idempotencyKey: 'same-ms-hist-read',
    });

    // Watermark exclusion prevents `a-hc-same-ms` from leaking into Page 2 despite matching `(ts, id) < (hc-2.ts, 'hc-2')`!
    const page2 = listHistoryArticles({
      cursor: page1.nextCursor!,
      snapshotRevision: page1.snapshotRevision,
      limit: 5,
    });
    expect(page2.articles.map((a) => a.id)).toEqual(['hc-3', 'hc-4']);

    // Mark `hc-3` unread then Undo -> `hc-3` reappears on Page 2 while `a-hc-same-ms` stays excluded
    const unreadHc3 = applyArticleState({
      articleIds: ['hc-3'],
      action: 'unread',
    });
    expect(
      listHistoryArticles({
        cursor: page1.nextCursor!,
        limit: 5,
      }).articles.map((a) => a.id),
    ).toEqual(['hc-4']);

    undoArticleState(unreadHc3.operationId);
    undoArticleState(postRead.operationId);
    expect(
      listHistoryArticles({
        cursor: page1.nextCursor!,
        limit: 5,
      }).articles.map((a) => a.id),
    ).toEqual(['hc-3', 'hc-4']);

    // Keyset cursor EXPLAIN QUERY PLAN pre- and post-ANALYZE uses idx_articles_read_order without temp B-tree
    const checkKeysetPlan = () => {
      const planRows = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT a.id, f.title
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE ${buildHistoryVisibleWhereClause('a')}
             AND ${readOrderExpression('a')} <= ?
             AND (${readOrderExpression('a')}, a.id) < (?, ?)
           ORDER BY ${readOrderExpression('a')} DESC, a.id DESC
           LIMIT 25 OFFSET 0`,
        )
        .all(now - 2_000, now - 2_000, 'hc-2') as Array<{
        parent: number;
        detail: string;
      }>;
      const outer = planRows
        .filter((row) => row.parent === 0)
        .map((row) => row.detail)
        .join(' | ');
      expect(outer).toContain('SEARCH');
      expect(outer).toContain('idx_articles_read_order');
      expect(outer).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    };

    checkKeysetPlan();
    db.exec('ANALYZE');
    checkKeysetPlan();
  });

  it('does not register app:reader-counts in /history +page.server load while preserving layout count dependency', async () => {
    const { load: loadHistoryPage } =
      await import('../../routes/history/+page.server');
    const { load: loadLayout } = await import('../../routes/+layout.server');

    const historyDeps: string[] = [];
    const historyResult = (await loadHistoryPage({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/history'),
      depends: (dep: string) => {
        historyDeps.push(dep);
      },
    } as unknown as Parameters<typeof loadHistoryPage>[0])) as {
      articles: unknown[];
      page: number;
      totalArticles: number;
    };

    expect(historyDeps).not.toContain('app:reader-counts');
    expect(historyDeps).toEqual([]);
    expect(historyResult.page).toBe(1);
    expect(historyResult.totalArticles).toBe(0);
    expect(historyResult.articles).toEqual([]);

    const layoutDeps: string[] = [];
    await loadLayout({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/history'),
      depends: (dep: string) => {
        layoutDeps.push(dep);
      },
    } as unknown as Parameters<typeof loadLayout>[0]);
    expect(layoutDeps).toContain('app:reader-counts');
  });

  it('filters history by feedId, category, and read date bounds, and supports oldest-first cursor pagination', async () => {
    const { listHistoryArticles } = await import('./history');
    const { load: loadHistoryPage } =
      await import('../../routes/history/+page.server');
    const db = testDb.db;
    const base = Date.UTC(2026, 10, 15, 12, 0, 0);

    const feedTech = insertTestFeed(db, {
      id: 'feed-tech',
      title: 'The Verge',
      category: 'Tech',
      now: base,
    });
    const feedDesign = insertTestFeed(db, {
      id: 'feed-design',
      title: 'CSS-Tricks',
      category: 'Design',
      now: base,
    });

    const seedRead = (
      id: string,
      feedId: string,
      readAt: number,
      saved = 0,
    ) => {
      insertTestArticle(db, {
        id,
        feedId,
        title: `Story ${id}`,
        fetchedAt: readAt - 1_000,
        read: 1,
        saved,
        hidden: 0,
        now: readAt,
      });
      db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
        readAt,
        id,
      );
    };

    seedRead('h-1', feedTech, base - 10 * 86_400_000);
    seedRead('h-2', feedDesign, base - 3 * 86_400_000, 1);
    seedRead('h-3', feedTech, base - 2 * 86_400_000);
    seedRead('h-4', feedDesign, base - 1_000);

    // Feed filter
    const byFeed = listHistoryArticles({ feedId: feedTech });
    expect(byFeed.totalArticles).toBe(2);
    expect(byFeed.articles.map((a) => a.id)).toEqual(['h-3', 'h-1']);

    // Category filter (case-insensitive / trimmed)
    const byCategory = listHistoryArticles({ category: '  design  ' });
    expect(byCategory.totalArticles).toBe(2);
    expect(byCategory.articles.map((a) => a.id)).toEqual(['h-4', 'h-2']);

    // Date bounds filter
    const byRange = listHistoryArticles({
      readAfter: base - 4 * 86_400_000,
      readBefore: base - 86_400_000,
    });
    expect(byRange.totalArticles).toBe(2);
    expect(byRange.articles.map((a) => a.id)).toEqual(['h-3', 'h-2']);

    // Oldest-first ordering & cursor pagination
    const oldestPage1 = listHistoryArticles({
      limit: 2,
      sort: 'oldest',
      snapshotAt: base,
    });
    expect(oldestPage1.totalArticles).toBe(4);
    expect(oldestPage1.hasMore).toBe(true);
    expect(oldestPage1.nextCursor).toBeTruthy();
    expect(oldestPage1.articles.map((a) => a.id)).toEqual(['h-1', 'h-2']);

    const oldestPage2 = listHistoryArticles({
      limit: 2,
      sort: 'oldest',
      cursor: oldestPage1.nextCursor!,
      snapshotAt: oldestPage1.snapshotAt,
      snapshotRevision: oldestPage1.snapshotRevision,
    });
    expect(oldestPage2.hasMore).toBe(false);
    expect(oldestPage2.articles.map((a) => a.id)).toEqual(['h-3', 'h-4']);

    // Mismatched sort with oldest cursor must throw
    expect(() =>
      listHistoryArticles({
        limit: 2,
        sort: 'newest',
        cursor: oldestPage1.nextCursor!,
      }),
    ).toThrow(/sort/i);

    // Inverted readAfter > readBefore must throw
    expect(() =>
      listHistoryArticles({
        readAfter: base,
        readBefore: base - 1_000,
      }),
    ).toThrow(/readAfter/i);

    // +page.server.ts forwards feedId, category, custom range, and sort=oldest
    const pageData = (await loadHistoryPage({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/history?category=Design&range=custom&from=2026-11-10&to=2026-11-16&sort=oldest',
      ),
    } as unknown as Parameters<typeof loadHistoryPage>[0])) as {
      articles: Array<{ id: string }>;
      category: string;
      range: string;
      from: string;
      to: string;
      sort: string;
    };
    expect(pageData.category).toBe('Design');
    expect(pageData.range).toBe('custom');
    expect(pageData.from).toBe('2026-11-10');
    expect(pageData.to).toBe('2026-11-16');
    expect(pageData.sort).toBe('oldest');
    expect(pageData.articles.map((a) => a.id)).toEqual(['h-2', 'h-4']);

    // Inverted custom range returns zero articles instead of all-time history
    const invertedPageData = (await loadHistoryPage({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/history?range=custom&from=2026-05-10&to=2026-05-01',
      ),
    } as unknown as Parameters<typeof loadHistoryPage>[0])) as {
      articles: Array<{ id: string }>;
      totalArticles: number;
      initialHasMore: boolean;
      invalidCustomRange: boolean;
      incompleteCustomRange: boolean;
    };
    expect(invertedPageData.articles).toEqual([]);
    expect(invertedPageData.totalArticles).toBe(0);
    expect(invertedPageData.initialHasMore).toBe(false);
    expect(invertedPageData.invalidCustomRange).toBe(true);
    expect(invertedPageData.incompleteCustomRange).toBe(false);

    // Blank custom range reports incompleteCustomRange
    const blankCustomPageData = (await loadHistoryPage({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/history?range=custom'),
    } as unknown as Parameters<typeof loadHistoryPage>[0])) as {
      invalidCustomRange: boolean;
      incompleteCustomRange: boolean;
    };
    expect(blankCustomPageData.invalidCustomRange).toBe(false);
    expect(blankCustomPageData.incompleteCustomRange).toBe(true);
  });

  it('clears reading history in a transaction while preserving saved stories, unread counts, and row deduplication', async () => {
    const { clearHistoryArticles, listHistoryArticles } =
      await import('./history');
    const { getServerStateRevision } = await import('./state-revision');
    const db = testDb.db;
    const now = Date.now();

    const feedA = insertTestFeed(db, {
      id: 'feed-a',
      title: 'Feed A',
      category: 'Tech',
      now,
    });
    const feedB = insertTestFeed(db, {
      id: 'feed-b',
      title: 'Feed B',
      category: 'News',
      now,
    });

    insertTestArticle(db, {
      id: 'a-read-unsaved',
      feedId: feedA,
      title: 'Read Unsaved A',
      read: 1,
      saved: 0,
      hidden: 0,
      now: now - 5_000,
    });
    insertTestArticle(db, {
      id: 'a-read-saved',
      feedId: feedA,
      title: 'Read Saved A',
      read: 1,
      saved: 1,
      hidden: 0,
      now: now - 4_000,
    });
    insertTestArticle(db, {
      id: 'a-unread',
      feedId: feedA,
      title: 'Unread A',
      read: 0,
      saved: 0,
      hidden: 0,
      now: now - 3_000,
    });
    insertTestArticle(db, {
      id: 'b-read-unsaved',
      feedId: feedB,
      title: 'Read Unsaved B',
      read: 1,
      saved: 0,
      hidden: 0,
      now: now - 2_000,
    });
    db.prepare('UPDATE articles SET read_at = updated_at WHERE read = 1').run();

    const revBefore = getServerStateRevision(db);
    const versionBefore = (
      db
        .prepare('SELECT state_version FROM articles WHERE id = ?')
        .get('a-read-unsaved') as { state_version: number }
    ).state_version;

    // Scoped clear for feedA only
    const scopedResult = clearHistoryArticles({ feedId: feedA });
    expect(scopedResult).toEqual({ cleared: 1, preservedSaved: 1 });
    expect(getServerStateRevision(db)).toBeGreaterThan(revBefore);

    // Row is not deleted and read remains 1, cleared_at is set, state_version incremented
    const clearedRow = db
      .prepare(
        'SELECT read, saved, cleared_at, state_version FROM articles WHERE id = ?',
      )
      .get('a-read-unsaved') as {
      read: number;
      saved: number;
      cleared_at: number | null;
      state_version: number;
    };
    expect(clearedRow.read).toBe(1);
    expect(clearedRow.saved).toBe(0);
    expect(clearedRow.cleared_at).not.toBeNull();
    expect(clearedRow.state_version).toBe(versionBefore + 1);

    // Unread story untouched
    const unreadRow = db
      .prepare('SELECT read, cleared_at FROM articles WHERE id = ?')
      .get('a-unread') as { read: number; cleared_at: number | null };
    expect(unreadRow).toEqual({ read: 0, cleared_at: null });

    // Saved story preserved in history and feedB untouched
    expect(listHistoryArticles().articles.map((a) => a.id)).toEqual([
      'b-read-unsaved',
      'a-read-saved',
    ]);

    // Unscoped clear removes remaining unsaved read stories and keeps saved
    const fullResult = clearHistoryArticles();
    expect(fullResult).toEqual({ cleared: 1, preservedSaved: 1 });
    expect(listHistoryArticles().articles.map((a) => a.id)).toEqual([
      'a-read-saved',
    ]);
  });

  it('unifies clearHistoryArticles with hidden=1, hidden_at, cleared hide reason, and recovery exclusion while preserving saved and unread rows', async () => {
    const { clearHistoryArticles, listHistoryArticles } =
      await import('./history');
    const { listRecoveryArticles } = await import('./article-state');
    const { getArticleHideReason } = await import('./preferences');
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, {
      id: 'feed-clear-hidden-invariant',
      title: 'Invariant Feed',
      now,
    });

    insertTestArticle(db, {
      id: 'hist-clear-visible-read',
      feedId,
      title: 'Visible Read Story',
      read: 1,
      saved: 0,
      hidden: 0,
      now: now - 5_000,
    });
    insertTestArticle(db, {
      id: 'hist-clear-hide-on-open',
      feedId,
      title: 'Hide On Open Story',
      read: 1,
      saved: 0,
      hidden: 1,
      now: now - 4_000,
    });
    const existingHiddenAt = now - 4_000;
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      existingHiddenAt,
      'hist-clear-hide-on-open',
    );
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, 'hide', ?, ?)`,
    ).run(
      'ui-hoo-clear-invariant',
      'hist-clear-hide-on-open',
      existingHiddenAt,
      JSON.stringify({ auto: true, reason: 'hide_on_open' }),
    );
    insertTestArticle(db, {
      id: 'hist-clear-saved-read',
      feedId,
      title: 'Saved Read Story',
      read: 1,
      saved: 1,
      hidden: 0,
      now: now - 3_000,
    });
    insertTestArticle(db, {
      id: 'hist-clear-unread',
      feedId,
      title: 'Unread Story',
      read: 0,
      saved: 0,
      hidden: 0,
      now: now - 2_000,
    });
    db.prepare('UPDATE articles SET read_at = updated_at WHERE read = 1').run();

    const clearResult = clearHistoryArticles({ feedId });
    expect(clearResult).toEqual({ cleared: 2, preservedSaved: 1 });

    const visibleCleared = db
      .prepare(
        'SELECT read, saved, hidden, hidden_at, cleared_at FROM articles WHERE id = ?',
      )
      .get('hist-clear-visible-read') as {
      read: number;
      saved: number;
      hidden: number;
      hidden_at: number | null;
      cleared_at: number | null;
    };
    expect(visibleCleared.read).toBe(1);
    expect(visibleCleared.saved).toBe(0);
    expect(visibleCleared.hidden).toBe(1);
    expect(visibleCleared.hidden_at).not.toBeNull();
    expect(visibleCleared.cleared_at).not.toBeNull();

    const hooCleared = db
      .prepare(
        'SELECT read, hidden, hidden_at, cleared_at FROM articles WHERE id = ?',
      )
      .get('hist-clear-hide-on-open') as {
      read: number;
      hidden: number;
      hidden_at: number | null;
      cleared_at: number | null;
    };
    expect(hooCleared.read).toBe(1);
    expect(hooCleared.hidden).toBe(1);
    expect(hooCleared.hidden_at).toBe(existingHiddenAt);
    expect(hooCleared.cleared_at).not.toBeNull();

    const savedRow = db
      .prepare(
        'SELECT read, saved, hidden, hidden_at, cleared_at FROM articles WHERE id = ?',
      )
      .get('hist-clear-saved-read') as {
      read: number;
      saved: number;
      hidden: number;
      hidden_at: number | null;
      cleared_at: number | null;
    };
    expect(savedRow).toEqual({
      read: 1,
      saved: 1,
      hidden: 0,
      hidden_at: null,
      cleared_at: null,
    });

    const unreadRow = db
      .prepare(
        'SELECT read, hidden, hidden_at, cleared_at FROM articles WHERE id = ?',
      )
      .get('hist-clear-unread') as {
      read: number;
      hidden: number;
      hidden_at: number | null;
      cleared_at: number | null;
    };
    expect(unreadRow).toEqual({
      read: 0,
      hidden: 0,
      hidden_at: null,
      cleared_at: null,
    });

    expect(getArticleHideReason('hist-clear-visible-read', db)).toBe('cleared');
    expect(getArticleHideReason('hist-clear-hide-on-open', db)).toBe('cleared');
    expect(listHistoryArticles({ feedId }).articles.map((a) => a.id)).toEqual([
      'hist-clear-saved-read',
    ]);

    const recovery = listRecoveryArticles({
      reason: 'all',
      feedId,
      includeCounts: true,
    });
    expect(recovery.articles).toEqual([]);
    expect(recovery.reasonCounts?.all).toBe(0);
  });
});
