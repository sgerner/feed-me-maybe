import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

describe('ranking recency boost for undated articles', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-ranking-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('gives zero recency boost when published_at is null so fresh dated stories outrank undated archives', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { queryGlobalArticleRanking } = await import('./ranking');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-a', 'https://a.example/rss', 'Feed A', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-b', 'https://b.example/rss', 'Feed B', now, now);

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 50, ?, ?, ?, ?)`,
    ).run(
      'undated-archive',
      'feed-a',
      'https://a.example/archive',
      'Undated Archive',
      null,
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 50, ?, ?, ?, ?)`,
    ).run(
      'fresh-dated',
      'feed-b',
      'https://b.example/fresh',
      'Fresh Dated',
      now - 60_000,
      now - 60_000,
      now,
      now,
    );

    const ranked = queryGlobalArticleRanking(
      db,
      'a.hidden = 0',
      [],
      10,
      0,
    ) as Array<{
      id: string;
    }>;
    expect(ranked.map((row) => row.id)).toEqual([
      'fresh-dated',
      'undated-archive',
    ]);

    const newest = queryGlobalArticleRanking(
      db,
      'a.hidden = 0',
      [],
      10,
      0,
      'newest',
    ) as Array<{ id: string }>;
    expect(newest.map((row) => row.id)).toEqual([
      'undated-archive',
      'fresh-dated',
    ]);

    const oldest = queryGlobalArticleRanking(
      db,
      'a.hidden = 0',
      [],
      10,
      0,
      'oldest',
    ) as Array<{ id: string }>;
    expect(oldest.map((row) => row.id)).toEqual([
      'fresh-dated',
      'undated-archive',
    ]);
  });

  it('keeps feed diversity ranking aligned across global lists, live ID batches, inbox loader, and offline snapshots', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      buildGlobalStreamFilter,
      queryGlobalArticleRanking,
      queryGlobalArticleRankingByIds,
    } = await import('./ranking');
    const { ARTICLE_SORT_OPTIONS, parseArticleSort } =
      await import('#lib/constants/article-sort.ts');
    const { load: loadInbox } = await import('../../routes/inbox/+page.server');
    const { GET: getOfflineArticles } =
      await import('../../routes/api/offline/articles/+server');

    expect(ARTICLE_SORT_OPTIONS.map((opt) => opt.value)).toEqual([
      'ranked',
      'newest',
      'oldest',
    ]);
    expect(parseArticleSort('latest')).toBe('newest');
    expect(parseArticleSort('oldest')).toBe('oldest');
    expect(parseArticleSort('unknown')).toBe('ranked');

    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run('feed-a', 'https://a.example/rss', 'Feed A', 'Tech', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run('feed-b', 'https://b.example/rss', 'Feed B', 'Tech', now, now);

    const seedUnread = (id: string, feedId: string, score: number) => {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, content, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        id,
        `Body for ${id}`,
        score,
        now - 1_000,
        now - 1_000,
        now,
        now,
      );
    };

    seedUnread('a-1', 'feed-a', 90);
    seedUnread('a-2', 'feed-a', 89);
    seedUnread('a-3', 'feed-a', 88);
    seedUnread('b-1', 'feed-b', 88);

    const expectedOrder = ['a-1', 'b-1', 'a-2', 'a-3'];
    const { whereClause, params } = buildGlobalStreamFilter({
      category: 'Tech',
      unreadOnly: true,
      snapshotAt: now,
    });

    const paged = queryGlobalArticleRanking(
      db,
      whereClause,
      params,
      10,
      0,
      'ranked',
    ) as Array<{ id: string }>;
    expect(paged.map((row) => row.id)).toEqual(expectedOrder);

    const byIds = queryGlobalArticleRankingByIds(
      db,
      whereClause,
      params,
      ['a-3', 'b-1', 'a-1', 'a-2'],
      'ranked',
    ) as Array<{ id: string }>;
    expect(byIds.map((row) => row.id)).toEqual(expectedOrder);

    const inboxData = (await loadInbox({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/inbox?category=Tech'),
    } as never)) as { articles: Array<{ id: string }> };
    expect(inboxData.articles.map((row) => row.id)).toEqual(expectedOrder);

    const offlineRes = await getOfflineArticles({
      locals: { sessionId: 'sess' },
    } as never);
    const offlineJson = (await offlineRes.json()) as {
      articles: Array<{ id: string; offline_rank_score: number }>;
    };
    expect(offlineJson.articles.map((row) => row.id)).toEqual(expectedOrder);
    expect(offlineJson.articles[0].offline_rank_score).toBeGreaterThan(
      offlineJson.articles[1].offline_rank_score,
    );
  });
});
