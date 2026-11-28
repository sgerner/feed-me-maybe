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
    } as never)) as {
      articles: OfflineArticle[];
      snapshotAt: number;
    };
    expect(savedPage.snapshotAt).toBeGreaterThan(0);
    expect(savedPage.articles).toMatchObject([
      { id: 'saved-science', feed_category: 'Science' },
    ]);

    db.prepare('UPDATE articles SET saved = 0 WHERE id = ?').run(
      'saved-science',
    );
    const emptySavedPage = (await loadSaved({
      locals: { sessionId: 'sess-1' },
    } as never)) as {
      articles: OfflineArticle[];
      snapshotAt: number;
    };
    expect(emptySavedPage.snapshotAt).toBeGreaterThan(0);
    expect(emptySavedPage.articles).toEqual([]);
  });
});
