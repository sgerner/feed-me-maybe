import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import type { OfflineArticle } from '#lib/offline/types.ts';

describe('offline article and saved server projections', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-offline-projection-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('projects feed_category in /api/offline/articles, ranking queries, and /saved load with positive snapshotAt', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { queryGlobalArticleRanking } =
      await import('#lib/server/ranking.ts');
    const { GET: getArticles } = await import('../../articles/+server');
    const { GET } = await import('./+server');
    const { load: loadSaved } = await import('../../../saved/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'f-tech',
      'https://example.com/tech.xml',
      'Tech Feed',
      'Tech',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'f-science',
      'https://example.com/science.xml',
      'Science Feed',
      'Science',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, saved, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 0, 80, ?, ?, ?, ?)`,
    ).run(
      'unread-tech',
      'f-tech',
      'https://example.com/tech/1',
      'Unread Tech',
      now - 1000,
      now - 1000,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, saved, saved_at, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, ?, 70, ?, ?, ?, ?)`,
    ).run(
      'saved-science',
      'f-science',
      'https://example.com/science/1',
      'Saved Science',
      now,
      now - 2000,
      now - 2000,
      now,
      now,
    );

    const snapshotRes = await GET({
      locals: { sessionId: 'sess-1' },
    } as never);
    const snapshot = (await snapshotRes.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
    };
    expect(snapshot.articles).toMatchObject([
      { id: 'unread-tech', feed_category: 'Tech' },
    ]);
    expect(snapshot.savedArticles).toMatchObject([
      { id: 'saved-science', feed_category: 'Science' },
    ]);

    const ranked = queryGlobalArticleRanking(
      db,
      'a.hidden = 0',
      [],
      10,
      0,
    ) as OfflineArticle[];
    expect(
      ranked.map((row) => ({ id: row.id, feed_category: row.feed_category })),
    ).toEqual([
      { id: 'unread-tech', feed_category: 'Tech' },
      { id: 'saved-science', feed_category: 'Science' },
    ]);

    const savedPage = (await loadSaved({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as never)) as {
      articles: OfflineArticle[];
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      snapshotAt: number;
    };
    expect(savedPage.snapshotAt).toBeGreaterThan(0);
    expect(savedPage.page).toBe(1);
    expect(savedPage.totalPages).toBe(1);
    expect(savedPage.totalArticles).toBe(1);
    expect(savedPage.initialHasMore).toBe(false);
    expect(savedPage.articles).toMatchObject([
      { id: 'saved-science', feed_id: 'f-science', feed_category: 'Science' },
    ]);

    const savedApiPageRes = await getArticles({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        `http://localhost/api/articles?saved=1&page=1&limit=25&snapshotAt=${savedPage.snapshotAt}`,
      ),
    } as never);
    const savedApiPage = (await savedApiPageRes.json()) as {
      articles: OfflineArticle[];
    };
    expect(savedApiPage.articles).toMatchObject([
      { id: 'saved-science', feed_id: 'f-science', feed_category: 'Science' },
    ]);

    const savedApiByIdRes = await getArticles({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/articles?saved=1&id=saved-science'),
    } as never);
    const savedApiById = (await savedApiByIdRes.json()) as {
      articles: OfflineArticle[];
    };
    expect(savedApiById.articles).toMatchObject([
      { id: 'saved-science', feed_id: 'f-science', feed_category: 'Science' },
    ]);

    db.prepare('UPDATE articles SET saved = 0 WHERE id = ?').run(
      'saved-science',
    );
    const emptySavedPage = (await loadSaved({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as never)) as {
      articles: OfflineArticle[];
      snapshotAt: number;
    };
    expect(emptySavedPage.snapshotAt).toBeGreaterThan(0);
    expect(emptySavedPage.articles).toEqual([]);
  });

  it('preserves feed_category and cached bookmarks across paginated /saved pages and synthetic fallback loads', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { GET: getArticles } = await import('../../articles/+server');
    const { load: loadSaved } = await import('../../../saved/+page.server');
    const db = getDb();
    const baseTime = Date.now() - 60_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'f-tech',
      'https://example.com/tech.xml',
      'Tech Feed',
      'Tech',
      baseTime,
      baseTime,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
    ).run(
      'f-design',
      'https://example.com/design.xml',
      'Design Feed',
      'Design',
      baseTime,
      baseTime,
    );

    const insertSaved = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, saved, saved_at, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?)`,
    );
    for (let i = 1; i <= 30; i += 1) {
      const id = `bm-${String(i).padStart(2, '0')}`;
      const savedAt = baseTime + i * 1_000;
      insertSaved.run(
        id,
        i % 2 === 0 ? 'f-tech' : 'f-design',
        `https://example.com/bm/${id}`,
        `Bookmark ${i}`,
        savedAt,
        baseTime,
        baseTime,
        baseTime,
        savedAt,
      );
    }

    const page1 = (await loadSaved({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as never)) as {
      articles: OfflineArticle[];
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      snapshotAt: number;
    };
    expect(page1.page).toBe(1);
    expect(page1.totalPages).toBe(2);
    expect(page1.totalArticles).toBe(30);
    expect(page1.initialHasMore).toBe(true);
    expect(page1.articles).toHaveLength(25);
    expect(page1.articles[0]).toMatchObject({
      id: 'bm-30',
      feed_id: 'f-tech',
      feed_category: 'Tech',
    });
    expect(page1.articles[1]).toMatchObject({
      id: 'bm-29',
      feed_id: 'f-design',
      feed_category: 'Design',
    });

    const page2Url = new URL('http://localhost/api/articles');
    page2Url.searchParams.set('saved', '1');
    page2Url.searchParams.set('page', '2');
    page2Url.searchParams.set('offset', '25');
    page2Url.searchParams.set('limit', '25');
    page2Url.searchParams.set('snapshotAt', String(page1.snapshotAt));
    page2Url.searchParams.set(
      'excludeIds',
      page1.articles.map((a) => a.id).join(','),
    );
    const page2Res = await getArticles({
      locals: { sessionId: 'sess-1' },
      url: page2Url,
    } as never);
    const page2 = (await page2Res.json()) as {
      articles: OfflineArticle[];
    };
    expect(page2.articles).toHaveLength(5);
    expect(
      page2.articles.map((a) => ({ id: a.id, category: a.feed_category })),
    ).toEqual([
      { id: 'bm-05', category: 'Design' },
      { id: 'bm-04', category: 'Tech' },
      { id: 'bm-03', category: 'Design' },
      { id: 'bm-02', category: 'Tech' },
      { id: 'bm-01', category: 'Design' },
    ]);
  });
});
