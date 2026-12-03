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

  it('preserves snapshot diversity ranks across pages when page-1 items are triaged, scores shift, or new articles arrive', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { decodeArticleCursor, encodeArticleCursor, queryGlobalArticlePage } =
      await import('./ranking');
    const db = getDb();
    const snapshotAt = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-a',
      'https://a.example/rss',
      'Feed A',
      snapshotAt - 10_000,
      snapshotAt - 10_000,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-b',
      'https://b.example/rss',
      'Feed B',
      snapshotAt - 10_000,
      snapshotAt - 10_000,
    );

    const insertStory = (
      id: string,
      feedId: string,
      heuristicScore: number,
      offsetMs: number,
    ) => {
      const ts = snapshotAt - offsetMs;
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, read, hidden, thumbs_down,
          heuristic_score, published_at, fetched_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        id,
        heuristicScore,
        ts,
        ts,
        ts,
        ts,
      );
    };

    // Diversified ranked order at snapshotAt: a-1 (rank 1), b-1 (rank 1), a-2 (rank 2), a-3 (rank 3)
    insertStory('a-1', 'feed-a', 100, 5_000);
    insertStory('a-2', 'feed-a', 99, 5_000);
    insertStory('a-3', 'feed-a', 98, 5_000);
    insertStory('b-1', 'feed-b', 98, 5_000);

    const page1 = queryGlobalArticlePage<{ id: string }>(db, {
      unreadOnly: true,
      limit: 2,
      sort: 'ranked',
      snapshotAt,
    });

    expect(page1.articles.map((row) => row.id)).toEqual(['a-1', 'b-1']);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    // Validate cursor decoding and sort-mismatch protection
    const decoded = decodeArticleCursor(page1.nextCursor!, 'ranked');
    expect(decoded.id).toBe('b-1');
    expect(() => decodeArticleCursor(page1.nextCursor!, 'newest')).toThrow(
      /does not match requested sort/i,
    );
    expect(() =>
      decodeArticleCursor('not-valid-base64-cursor', 'ranked'),
    ).toThrow();
    const roundTrip = encodeArticleCursor(decoded);
    expect(decodeArticleCursor(roundTrip, 'ranked')).toEqual(decoded);

    // Between page 1 and page 2:
    // 1) User reads & hides `a-1` (recorded after snapshotAt so snapshot diversity rank of `a-2` stays rank 2, not rank 1!)
    const postSnapshotTs = snapshotAt + 2_000;
    db.prepare(
      'UPDATE articles SET read = 1, read_at = ?, hidden = 1, hidden_at = ? WHERE id = ?',
    ).run(postSnapshotTs, postSnapshotTs, 'a-1');
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('int-read-a1', 'a-1', 'open', postSnapshotTs, '{}');
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('int-hide-a1', 'a-1', 'hide', postSnapshotTs, '{}');

    // 2) A brand-new high-scoring story arrives after snapshotAt
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, read, hidden, thumbs_down,
        heuristic_score, published_at, fetched_at, created_at, updated_at
      ) VALUES ('b-post-snapshot', 'feed-b', 'https://example.com/new', 'Post Snapshot', 0, 0, 0, 100, ?, ?, ?, ?)`,
    ).run(postSnapshotTs, postSnapshotTs, postSnapshotTs, postSnapshotTs);

    // Page 2 using page1.nextCursor returns exact remaining snapshot stories ['a-2', 'a-3'] with zero gaps or duplicates
    const page2 = queryGlobalArticlePage<{ id: string }>(db, {
      unreadOnly: true,
      limit: 2,
      sort: 'ranked',
      cursor: decoded,
    });

    expect(page2.articles.map((row) => row.id)).toEqual(['a-2', 'a-3']);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
  });
});
