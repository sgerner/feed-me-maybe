import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

  it('guards ranked single-feed delta queries with afterSnapshotAt when excludeIds is non-empty', async () => {
    const db = getDb();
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
      'pre-3',
      'feed-1',
      'guid-pre-3',
      'https://one.example.com/pre-3',
      'Pre Snapshot High-Ranked Story',
      'Summary pre 3',
      950,
      950,
      0,
      null,
      0,
      0,
      0,
      0,
      0,
      0,
      null,
      0.95,
      0.99,
    );
    insertArticle.run(
      'post-3',
      'feed-1',
      'guid-post-3',
      'https://one.example.com/post-3',
      'Post Snapshot Feed One Story Two',
      'Summary post 3',
      1_800,
      1_800,
      0,
      null,
      0,
      0,
      0,
      0,
      0,
      0,
      null,
      0.5,
      0.6,
    );

    const rankedRes = await callGet(
      '?feedId=feed-1&sort=ranked&afterSnapshotAt=1000&excludeIds=post-1&stateIds=pre-1,pre-3',
    );
    expect(rankedRes.status).toBe(200);
    const rankedBody = (await rankedRes.json()) as {
      articles: Array<{ id: string; fetched_at: number }>;
      nextCursor: string | null;
      articleStates: Array<{ id: string }>;
    };
    expect(rankedBody.articles.map((a) => a.id)).toEqual(['post-3']);
    expect(rankedBody.articles.every((a) => a.fetched_at > 1_000)).toBe(true);
    expect(rankedBody.nextCursor).toBeNull();
    expect(rankedBody.articleStates.map((s) => s.id).sort()).toEqual([
      'pre-1',
      'pre-3',
    ]);

    const allExcludedRes = await callGet(
      '?feedId=feed-1&sort=ranked&unread=1&afterSnapshotAt=1000&excludeIds=post-1,post-3',
    );
    expect(allExcludedRes.status).toBe(200);
    const allExcludedBody = (await allExcludedRes.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(allExcludedBody.articles).toEqual([]);
    expect(allExcludedBody.nextCursor).toBeNull();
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
});
