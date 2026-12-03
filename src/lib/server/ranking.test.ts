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

  it('preserves prolific-feed diversity ranks, unread snapshot stability, timestamp ties, and HTTP 400 cursor validation across GET /api/articles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const {
      ArticleCursorError,
      decodeArticleCursor,
      encodeArticleCursor,
      queryGlobalArticlePage,
    } = await import('./ranking');
    const { GET: getArticlesApi } =
      await import('../../routes/api/articles/+server');

    const db = getDb();
    const snapshotAt = Math.floor(Date.now() / 1000) * 1000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?), (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'prolific-feed',
      'https://prolific.example/rss',
      'Prolific Feed',
      'Systems',
      snapshotAt,
      snapshotAt,
      'peer-feed',
      'https://peer.example/rss',
      'Peer Feed',
      'Systems',
      snapshotAt,
      snapshotAt,
    );

    // Insert 10 stories on prolific-feed (diversity penalty caps at rank 7+) and 3 on peer-feed
    for (let i = 1; i <= 10; i += 1) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, read, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, 'prolific-feed', ?, ?, 0, ?, ?, ?, ?, ?)`,
      ).run(
        `pro-${i.toString().padStart(2, '0')}`,
        `https://prolific.example/${i}`,
        `Prolific ${i}`,
        95 - i,
        snapshotAt - i * 1_000,
        snapshotAt - i * 1_000,
        snapshotAt,
        snapshotAt,
      );
    }
    for (const [idx, score] of [
      [1, 88],
      [2, 81],
      [3, 74],
    ] as const) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, read, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, 'peer-feed', ?, ?, 0, ?, ?, ?, ?, ?)`,
      ).run(
        `peer-${idx}`,
        `https://peer.example/${idx}`,
        `Peer ${idx}`,
        score,
        snapshotAt - 5_000,
        snapshotAt - 5_000,
        snapshotAt,
        snapshotAt,
      );
    }

    const fullSnapshotOrder = queryGlobalArticlePage<{ id: string }>(db, {
      category: 'Systems',
      unreadOnly: true,
      sort: 'ranked',
      snapshotAt,
      limit: 50,
    }).articles.map((row) => row.id);
    expect(fullSnapshotOrder).toHaveLength(13);

    // Page through with limit=4 while marking page-1 items read mid-session (`read_at >= snapshotAt`)
    const collectedIds: string[] = [];
    let cursor: string | null = null;
    let pageCount = 0;
    do {
      const url = new URL('http://localhost/api/articles');
      url.searchParams.set('category', 'Systems');
      url.searchParams.set('unread', '1');
      url.searchParams.set('sort', 'ranked');
      url.searchParams.set('limit', '4');
      url.searchParams.set('snapshotAt', String(snapshotAt));
      if (cursor) url.searchParams.set('cursor', cursor);

      const res = await getArticlesApi({
        locals: { sessionId: 'sess' },
        url,
      } as never);
      expect(res.status).toBe(200);
      const payload = (await res.json()) as {
        articles: Array<{ id: string }>;
        nextCursor: string | null;
      };
      collectedIds.push(...payload.articles.map((row) => row.id));
      cursor = payload.nextCursor;
      if (pageCount === 0) {
        // Mark the first two prolific-feed items read after snapshotAt; remaining pages must keep exact diversity order
        recordInteraction(payload.articles[0].id, 'open');
        recordInteraction(payload.articles[1].id, 'open');
      }
      pageCount += 1;
    } while (cursor);

    expect(collectedIds).toEqual(fullSnapshotOrder);

    // Chronological tie-breaking on identical timestamps across cursor pages
    const tieTs = snapshotAt - 20_000;
    for (const id of ['tie-a', 'tie-b', 'tie-c']) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, read, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, 'peer-feed', ?, ?, 0, 50, ?, ?, ?, ?)`,
      ).run(
        id,
        `https://peer.example/${id}`,
        id,
        tieTs,
        tieTs,
        snapshotAt,
        snapshotAt,
      );
    }

    const newestFull = queryGlobalArticlePage<{ id: string }>(db, {
      sort: 'newest',
      snapshotAt,
      limit: 50,
    }).articles.map((row) => row.id);
    const newestPaged: string[] = [];
    let newestCursor: string | undefined;
    for (;;) {
      const pageRes = queryGlobalArticlePage<{ id: string }>(db, {
        sort: 'newest',
        snapshotAt,
        cursor: newestCursor,
        limit: 5,
      });
      newestPaged.push(...pageRes.articles.map((row) => row.id));
      if (!pageRes.nextCursor) break;
      newestCursor = pageRes.nextCursor;
    }
    expect(newestPaged).toEqual(newestFull);

    // Cursor validation errors return 400
    const validRankedCursor = encodeArticleCursor({
      sort: 'ranked',
      snapshotAt,
      score: 80,
      timestamp: snapshotAt,
      id: 'pro-01',
    });
    expect(decodeArticleCursor(validRankedCursor, 'ranked')).toMatchObject({
      sort: 'ranked',
      snapshotAt,
      id: 'pro-01',
    });
    expect(() => decodeArticleCursor(validRankedCursor, 'newest')).toThrow(
      ArticleCursorError,
    );

    for (const badUrl of [
      'http://localhost/api/articles?cursor=not-valid-json!!!',
      `http://localhost/api/articles?sort=newest&cursor=${validRankedCursor}`,
      `http://localhost/api/articles?sort=invalid&cursor=${validRankedCursor}`,
      `http://localhost/api/articles?sort=ranked&snapshotAt=${snapshotAt + 1000}&cursor=${validRankedCursor}`,
    ]) {
      const badRes = await getArticlesApi({
        locals: { sessionId: 'sess' },
        url: new URL(badUrl),
      } as never);
      expect(badRes.status).toBe(400);
    }
  });
});
