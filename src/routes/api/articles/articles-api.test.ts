import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { encodeArticleCursor } from '#lib/server/ranking.ts';
import { GET } from './+server.ts';

describe('GET /api/articles delta reconciliation and stateIds sync', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-articles-api-');
  });

  beforeEach(() => {
    testDb.reset();
    const db = getDb();
    db.prepare(
      `
      INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at)
      VALUES
        ('feed-1', 'https://one.example.com/rss.xml', 'Feed One', 'Tech', 1, 1000, 1000),
        ('feed-2', 'https://two.example.com/rss.xml', 'Feed Two', 'News', 1, 1000, 1000)
    `,
    ).run();

    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, guid, url, title, summary,
        published_at, fetched_at,
        read, read_at, saved, hidden, thumbs_up, boosted, thumbs_down, rejected, cleared_at,
        heuristic_score, combined_score, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1000, 1000)
    `);

    insertArticle.run(
      'pre-1',
      'feed-1',
      'guid-pre-1',
      'https://one.example.com/pre-1',
      'Pre Snapshot Read Story',
      'Summary pre 1',
      1_000,
      1_000,
      1,
      1_400,
      1,
      0,
      1,
      0,
      0,
      0,
      null,
      0.5,
      0.7,
    );
    insertArticle.run(
      'pre-2',
      'feed-1',
      'guid-pre-2',
      'https://one.example.com/pre-2',
      'Pre Snapshot Cleared Story',
      'Summary pre 2',
      900,
      900,
      0,
      null,
      0,
      0,
      0,
      0,
      0,
      0,
      1_450,
      0.4,
      0.4,
    );
    insertArticle.run(
      'post-1',
      'feed-1',
      'guid-post-1',
      'https://one.example.com/post-1',
      'Post Snapshot Feed One Story',
      'Summary post 1',
      1_600,
      1_600,
      0,
      null,
      0,
      0,
      0,
      0,
      0,
      0,
      null,
      0.6,
      0.8,
    );
    insertArticle.run(
      'post-2',
      'feed-2',
      'guid-post-2',
      'https://two.example.com/post-2',
      'Post Snapshot Feed Two Story',
      'Summary post 2',
      1_700,
      1_700,
      0,
      null,
      1,
      0,
      0,
      0,
      0,
      0,
      null,
      0.7,
      0.9,
    );
    db.prepare(
      'UPDATE articles SET saved_at = 1700, updated_at = 1700 WHERE id = ?',
    ).run('post-2');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  function callGet(query: string) {
    const url = new URL(`http://localhost/api/articles${query}`);
    return GET({
      locals: { sessionId: 'session-1', userId: 'admin' },
      url,
    } as unknown as Parameters<typeof GET>[0]);
  }

  it.each(['', '&feedId=feed-1'])(
    'uses the live freshness boundary for requested IDs even with an older page snapshot %s',
    async (scope) => {
      const at = Date.now() - 3_600_000;
      const db = getDb();
      const set = db.prepare(
        "UPDATE articles SET feed_id='feed-1', published_at=?, combined_score=? WHERE id=?",
      );
      set.run(at - 86_400_000, 70, 'post-1');
      set.run(at - 60_000, 68, 'post-2');
      const query = '?sort=ranked&unread=1&snapshotAt=' + at + scope;
      const requested = '&id=post-2&id=post-1';
      const ids = async (params: string) => {
        const page = await (await callGet(params)).json();
        return page.articles.map((a: { id: string }) => a.id);
      };
      const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
      try {
        expect(await ids(query)).toEqual(['post-1', 'post-2']);
        expect(await ids(query + requested)).toEqual(['post-1', 'post-2']);
        db.prepare("UPDATE articles SET fetched_at=? WHERE id='post-2'").run(
          at + 1,
        );
        clock.mockReturnValue(at + 3_600_000);
        expect(await ids(query)).toEqual(['post-1']);
        expect(await ids(query + requested)).toEqual(['post-2', 'post-1']);
        db.prepare("UPDATE articles SET snoozed_until=? WHERE id='post-1'").run(
          at + 7_200_000,
        );
        expect(await ids(query + requested)).toEqual(['post-2']);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(['excludeIds=post-1', 'offset=1'])(
    'keeps the ranked feed cutoff with %s',
    async (paging) => {
      const response = await callGet(
        `?feedId=feed-1&sort=ranked&afterSnapshotAt=1000&${paging}`,
      );
      expect(await response.json()).toMatchObject({
        articles: [],
        totalArticles: 1,
      });
    },
  );

  it('omits stories cleared after the first ranked feed page', async () => {
    const query = '?feedId=feed-1&sort=ranked&limit=1';
    const first = await (await callGet(query)).json();
    expect(first.nextCursor).toBeTruthy();
    getDb()
      .prepare('UPDATE articles SET cleared_at = ? WHERE id != ?')
      .run(Date.now(), first.articles[0].id);
    const next = await callGet(
      `${query}&cursor=${encodeURIComponent(first.nextCursor)}`,
    );
    expect(await next.json()).toMatchObject({ articles: [], nextCursor: null });
  });

  it('fetches post-watermark global articles with excludeIds and returns synced stateIds without reordering', async () => {
    const res = await callGet(
      '?afterSnapshotAt=1000&excludeIds=post-1&stateIds=pre-1,pre-2',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
      articleStates: Array<Record<string, unknown>>;
    };

    expect(body.articles.map((a) => a.id)).toEqual(['post-2']);
    expect(body.nextCursor).toBeNull();
    expect(body.articleStates).toHaveLength(2);

    const stateById = new Map(body.articleStates.map((s) => [s.id, s]));
    expect(stateById.get('pre-1')).toMatchObject({
      id: 'pre-1',
      read: 1,
      read_at: 1_400,
      saved: 1,
      hidden: 0,
      thumbs_up: 1,
    });
    expect(stateById.get('pre-2')).toMatchObject({
      id: 'pre-2',
      hidden: 1,
      hide_reason: 'cleared',
    });
  });

  it('supports afterSnapshotAt + stateIds on feed-scoped and saved-scoped streams', async () => {
    const feedRes = await callGet(
      '?feedId=feed-1&unread=1&sort=newest&afterSnapshotAt=1000&stateIds=pre-1',
    );
    expect(feedRes.status).toBe(200);
    const feedBody = (await feedRes.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
      articleStates: Array<{ id: string; read: number }>;
    };
    expect(feedBody.articles.map((a) => a.id)).toEqual(['post-1']);
    expect(feedBody.nextCursor).toBeNull();
    expect(feedBody.articleStates).toEqual([
      expect.objectContaining({ id: 'pre-1', read: 1 }),
    ]);

    const savedRes = await callGet(
      '?saved=1&afterSnapshotAt=1000&stateIds=pre-1',
    );
    expect(savedRes.status).toBe(200);
    const savedBody = (await savedRes.json()) as {
      articles: Array<{ id: string }>;
      articleStates: Array<{ id: string; saved: number }>;
    };
    expect(savedBody.articles.map((a) => a.id)).toEqual(['post-2']);
    expect(savedBody.articleStates).toEqual([
      expect.objectContaining({ id: 'pre-1', saved: 1 }),
    ]);
  });

  it('supports stateOnly=1 and rejects malformed afterSnapshotAt or cursor combinations', async () => {
    const stateOnlyRes = await callGet('?stateOnly=1&stateIds=pre-1');
    expect(stateOnlyRes.status).toBe(200);
    const stateOnlyBody = (await stateOnlyRes.json()) as {
      articles: unknown[];
      articleStates: Array<{ id: string }>;
    };
    expect(stateOnlyBody.articles).toEqual([]);
    expect(stateOnlyBody.articleStates.map((s) => s.id)).toEqual(['pre-1']);

    const badWatermark = await callGet('?afterSnapshotAt=not-a-timestamp');
    expect(badWatermark.status).toBe(400);

    const cursor = encodeArticleCursor({
      sort: 'ranked',
      snapshotAt: 1_000,
      scope: 'live',
      revision: 1,
      score: 0.5,
      timestamp: 1_000,
      id: 'pre-1',
    });
    const combined = await callGet(
      `?cursor=${encodeURIComponent(cursor)}&afterSnapshotAt=1000`,
    );
    expect(combined.status).toBe(400);
  });

  it('supports history=1 filters, oldest sort cursor pagination, and rejects invalid bounds', async () => {
    const db = getDb();
    db.prepare(
      `
      INSERT INTO articles (
        id, feed_id, guid, url, title, summary,
        published_at, fetched_at,
        read, read_at, saved, hidden, thumbs_up, boosted, thumbs_down, rejected, cleared_at,
        heuristic_score, combined_score, created_at, updated_at
      )
      VALUES
        ('hist-1', 'feed-1', 'guid-hist-1', 'https://one.example.com/h1', 'History 1', 'S1', 1000, 1000, 1, 2000, 0, 0, 0, 0, 0, 0, NULL, 0.5, 0.5, 1000, 2000),
        ('hist-2', 'feed-2', 'guid-hist-2', 'https://two.example.com/h2', 'History 2', 'S2', 1000, 1000, 1, 3000, 0, 0, 0, 0, 0, 0, NULL, 0.5, 0.5, 1000, 3000),
        ('hist-3', 'feed-1', 'guid-hist-3', 'https://one.example.com/h3', 'History 3', 'S3', 1000, 1000, 1, 4000, 0, 0, 0, 0, 0, 0, NULL, 0.5, 0.5, 1000, 4000)
    `,
    ).run();

    // Filter by category and date range
    const filteredRes = await callGet(
      '?history=1&category=Tech&readAfter=1500&readBefore=4500',
    );
    expect(filteredRes.status).toBe(200);
    const filteredBody = (await filteredRes.json()) as {
      articles: Array<{ id: string }>;
      totalArticles: number;
    };
    expect(filteredBody.totalArticles).toBe(2);
    expect(filteredBody.articles.map((a) => a.id)).toEqual([
      'hist-3',
      'hist-1',
    ]);

    // Oldest-first cursor pagination
    const page1Res = await callGet(
      '?history=1&sort=oldest&limit=2&snapshotAt=5000',
    );
    expect(page1Res.status).toBe(200);
    const page1Body = (await page1Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
      snapshotAt: number;
      snapshotRevision: number;
    };
    expect(page1Body.articles.map((a) => a.id)).toEqual(['pre-1', 'hist-1']);
    expect(page1Body.nextCursor).toBeTruthy();

    const page2Res = await callGet(
      `?history=1&sort=oldest&limit=2&cursor=${encodeURIComponent(page1Body.nextCursor!)}&snapshotAt=${page1Body.snapshotAt}&snapshotRevision=${page1Body.snapshotRevision}`,
    );
    expect(page2Res.status).toBe(200);
    const page2Body = (await page2Res.json()) as {
      articles: Array<{ id: string }>;
      hasMore: boolean;
    };
    expect(page2Body.articles.map((a) => a.id)).toEqual(['hist-2', 'hist-3']);
    expect(page2Body.hasMore).toBe(false);

    // Invalid bounds & stream combinations return 400
    expect((await callGet('?history=1&readAfter=abc')).status).toBe(400);
    expect((await callGet('?history=1&readBefore=abc')).status).toBe(400);
    expect(
      (await callGet('?history=1&readAfter=4000&readBefore=2000')).status,
    ).toBe(400);
    expect((await callGet('?saved=1&history=1')).status).toBe(400);
    expect(
      (
        await callGet(
          `?history=1&sort=ranked&cursor=${encodeURIComponent(page1Body.nextCursor!)}`,
        )
      ).status,
    ).toBe(400);
  });

  it('clusters global GET /api/articles responses, leaves feedId queries unclustered, and decrements unread counts across affected feeds when all cluster members are marked read', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { initializeDatabase } = await import('#lib/server/db/migrate.ts');
    const { GET } = await import('./+server');
    const { POST: postArticleState } = await import('../article-state/+server');

    initializeDatabase();
    const db = getDb();
    db.exec('DELETE FROM articles; DELETE FROM feeds;');
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES
         ('cluster-blog', 'https://blog.example/rss', 'Source Blog', 1, ?, ?),
         ('cluster-hn', 'https://hn.example/rss', 'Hacker News', 1, ?, ?)`,
    ).run(now, now, now, now);

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, external_url, comments_url, title,
        published_at, fetched_at, read, saved, hidden, thumbs_down, rejected,
        heuristic_score, combined_score, created_at, updated_at
      ) VALUES
        ('c-blog-1', 'cluster-blog', 'c-blog-1', 'https://blog.example/deep-dive', '', '', 'Deep Dive', ?, ?, 0, 0, 0, 0, 0, 90, 90, ?, ?),
        ('c-hn-1', 'cluster-hn', 'c-hn-1', 'https://news.ycombinator.com/item?id=42', 'https://blog.example/deep-dive?utm_source=hn', 'https://news.ycombinator.com/item?id=42', 'Deep Dive (HN)', ?, ?, 0, 0, 0, 0, 0, 75, 75, ?, ?),
        ('c-hn-2', 'cluster-hn', 'c-hn-2', 'https://news.ycombinator.com/item?id=43', 'https://other.example/solo', 'https://news.ycombinator.com/item?id=43', 'Solo HN Story', ?, ?, 0, 0, 0, 0, 0, 60, 60, ?, ?)`,
    ).run(
      now - 2_000,
      now - 2_000,
      now,
      now,
      now - 1_000,
      now - 1_000,
      now,
      now,
      now - 3_000,
      now - 3_000,
      now,
      now,
    );

    const globalRes = await GET({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/api/articles?sort=ranked&limit=10'),
    } as never);
    expect(globalRes.status).toBe(200);
    const globalBody = (await globalRes.json()) as {
      articles: Array<{
        id: string;
        clusterMembers?: Array<{
          id: string;
          feedId: string;
          feedTitle: string;
          commentsUrl: string | null;
          read: boolean;
        }>;
      }>;
    };
    expect(globalBody.articles.map((a) => a.id)).toEqual([
      'c-blog-1',
      'c-hn-2',
    ]);
    expect(globalBody.articles[0]?.clusterMembers).toEqual([
      expect.objectContaining({
        id: 'c-hn-1',
        feedId: 'cluster-hn',
        feedTitle: 'Hacker News',
        commentsUrl: 'https://news.ycombinator.com/item?id=42',
        read: false,
      }),
    ]);
    expect(globalBody.articles[1]?.clusterMembers).toBeUndefined();

    // Single-feed query stays unclustered.
    const feedRes = await GET({
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/api/articles?feedId=cluster-hn&sort=newest&limit=10',
      ),
    } as never);
    expect(feedRes.status).toBe(200);
    const feedBody = (await feedRes.json()) as {
      articles: Array<{ id: string; clusterMembers?: unknown }>;
    };
    expect(feedBody.articles.map((a) => a.id)).toEqual(['c-hn-1', 'c-hn-2']);
    expect(feedBody.articles[0]?.clusterMembers).toBeUndefined();

    // Marking all cluster members read updates both feeds' unread counts accurately.
    const markRes = await postArticleState({
      locals: { sessionId: 'sess' },
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          articleIds: ['c-blog-1', 'c-hn-1'],
          action: 'read',
        }),
      }),
    } as never);
    expect(markRes.status).toBe(200);

    const unreadByFeed = db
      .prepare(
        `SELECT feed_id, COUNT(*) AS unread_count
         FROM articles
         WHERE read = 0 AND hidden = 0
         GROUP BY feed_id`,
      )
      .all() as Array<{ feed_id: string; unread_count: number }>;
    expect(unreadByFeed).toEqual([{ feed_id: 'cluster-hn', unread_count: 1 }]);
  });

  it('preserves distinct case-sensitive path and query URLs in ranked and chronological GET /api/articles responses and isolates triage actions', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { initializeDatabase } = await import('#lib/server/db/migrate.ts');
    const { GET } = await import('./+server');
    const { POST: postArticleState } = await import('../article-state/+server');

    initializeDatabase();
    const db = getDb();
    db.exec('DELETE FROM articles; DELETE FROM feeds;');
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES
         ('iso-feed-a', 'https://iso-a.example/rss', 'Iso Feed A', 1, ?, ?),
         ('iso-feed-b', 'https://iso-b.example/rss', 'Iso Feed B', 1, ?, ?)`,
    ).run(now, now, now, now);

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, external_url, comments_url, title,
        published_at, fetched_at, read, saved, hidden, thumbs_down, rejected,
        heuristic_score, combined_score, created_at, updated_at
      ) VALUES
        ('iso-path-upper', 'iso-feed-a', 'iso-path-upper', 'https://short.example/AbC', '', '', 'Path Upper', ?, ?, 0, 0, 0, 0, 0, 95, 95, ?, ?),
        ('iso-path-lower', 'iso-feed-b', 'iso-path-lower', 'https://short.example/abc', '', '', 'Path Lower', ?, ?, 0, 0, 0, 0, 0, 90, 90, ?, ?),
        ('iso-query-upper', 'iso-feed-a', 'iso-query-upper', 'https://news.ycombinator.com/item?id=3001', 'https://video.example/watch?v=AbCdEf', '', 'Video Upper', ?, ?, 0, 0, 0, 0, 0, 85, 85, ?, ?),
        ('iso-query-lower', 'iso-feed-b', 'iso-query-lower', 'https://lobste.rs/s/vid3002', 'https://video.example/watch?v=abcdef', '', 'Video Lower', ?, ?, 0, 0, 0, 0, 0, 80, 80, ?, ?)`,
    ).run(
      now - 1_000,
      now - 1_000,
      now,
      now,
      now - 2_000,
      now - 2_000,
      now,
      now,
      now - 3_000,
      now - 3_000,
      now,
      now,
      now - 4_000,
      now - 4_000,
      now,
      now,
    );

    type ApiArticle = {
      id: string;
      clusterMembers?: Array<{ id: string }>;
    };

    for (const sort of ['ranked', 'newest', 'oldest'] as const) {
      const res = await GET({
        locals: { sessionId: 'sess' },
        url: new URL(`http://localhost/api/articles?sort=${sort}&limit=10`),
      } as never);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { articles: ApiArticle[] };
      expect(body.articles.map((a) => a.id).sort()).toEqual([
        'iso-path-lower',
        'iso-path-upper',
        'iso-query-lower',
        'iso-query-upper',
      ]);
      for (const article of body.articles) {
        expect(article.clusterMembers).toBeUndefined();
      }
    }

    // Triage isolation: triaging iso-path-upper (using API-returned cluster IDs)
    // must NOT affect iso-path-lower, and triaging iso-query-upper must NOT affect iso-query-lower.
    const rankedRes = await GET({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/api/articles?sort=ranked&limit=10'),
    } as never);
    const rankedBody = (await rankedRes.json()) as { articles: ApiArticle[] };
    const pathUpper = rankedBody.articles.find(
      (a) => a.id === 'iso-path-upper',
    )!;
    const queryUpper = rankedBody.articles.find(
      (a) => a.id === 'iso-query-upper',
    )!;

    const readRes = await postArticleState({
      locals: { sessionId: 'sess' },
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          articleIds: [
            pathUpper.id,
            ...(pathUpper.clusterMembers?.map((m) => m.id) ?? []),
          ],
          action: 'read',
        }),
      }),
    } as never);
    expect(readRes.status).toBe(200);

    const hideRes = await postArticleState({
      locals: { sessionId: 'sess' },
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          articleIds: [
            queryUpper.id,
            ...(queryUpper.clusterMembers?.map((m) => m.id) ?? []),
          ],
          action: 'hide',
        }),
      }),
    } as never);
    expect(hideRes.status).toBe(200);

    const states = db
      .prepare(`SELECT id, read, hidden FROM articles ORDER BY id`)
      .all() as Array<{ id: string; read: number; hidden: number }>;
    expect(states).toEqual([
      { id: 'iso-path-lower', read: 0, hidden: 0 },
      { id: 'iso-path-upper', read: 1, hidden: 0 },
      { id: 'iso-query-lower', read: 0, hidden: 0 },
      { id: 'iso-query-upper', read: 0, hidden: 1 },
    ]);
  });
});
