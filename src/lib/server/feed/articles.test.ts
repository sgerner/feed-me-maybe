import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

describe('feed article queries', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-articles-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('returns only preference-model auto-hidden articles in hidden mode', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getFeedArticles } = await import('./articles');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-1', 'https://example.com/rss', 'Example', now, now);

    const seedArticle = (
      id: string,
      hidden: number,
      publishedOffset: number,
      interactionMetadata: string | null,
    ) => {
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, hidden, published_at, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-1',
        `https://example.com/${id}`,
        id,
        hidden,
        now - publishedOffset,
        now - publishedOffset,
        now,
        now,
      );
      if (interactionMetadata) {
        db.prepare(
          'INSERT OR REPLACE INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
        ).run(
          `i-${id}`,
          id,
          'hide',
          now - publishedOffset,
          interactionMetadata,
        );
      }
    };

    seedArticle(
      'auto-model',
      1,
      1000,
      '{"auto":true,"reason":"preference_model"}',
    );
    seedArticle('auto-open', 1, 2000, '{"auto":true}');
    seedArticle('explicit-hide', 1, 3000, '{}');
    seedArticle('feed-clear', 1, 4000, null);
    seedArticle('visible', 0, 500, null);

    const result = getFeedArticles({
      feedId: 'feed-1',
      showHiddenContent: true,
    });

    expect(result.hiddenContentLimit).toBe(30);
    expect(result.totalArticles).toBe(1);
    expect(result.totalPages).toBe(1);
    expect(result.articles.map((article) => article.id)).toEqual([
      'auto-model',
    ]);
  });

  it('limits hidden content to the 30 most recent model-hidden articles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getFeedArticles } = await import('./articles');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-2', 'https://example.com/rss-2', 'Example 2', now, now);

    for (let i = 0; i < 31; i += 1) {
      const id = `model-${i.toString().padStart(2, '0')}`;
      const publishedAt = now - i * 1000;
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, hidden, published_at, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-2',
        `https://example.com/${id}`,
        id,
        1,
        publishedAt,
        publishedAt,
        now,
        now,
      );
      db.prepare(
        'INSERT OR REPLACE INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        `i-${id}`,
        id,
        'hide',
        publishedAt,
        '{"auto":true,"reason":"preference_model"}',
      );
    }

    const result = getFeedArticles({
      feedId: 'feed-2',
      showHiddenContent: true,
    });

    expect(result.articles).toHaveLength(30);
    expect(result.articles[0]?.id).toBe('model-00');
    expect(result.articles[29]?.id).toBe('model-29');
    expect(result.totalArticles).toBe(31);
  });

  it('falls back to heuristic scores when AI has not produced a score', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getFeedArticles } = await import('./articles');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-fallback',
      'https://example.com/fallback',
      'Fallback',
      now,
      now,
    );

    db.prepare(
      `INSERT OR REPLACE INTO articles
       (id, feed_id, url, title, hidden, heuristic_score, combined_score,
        published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'heuristic-first',
      'feed-fallback',
      'https://example.com/heuristic-first',
      'Heuristic first',
      47,
      0,
      now,
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT OR REPLACE INTO articles
       (id, feed_id, url, title, hidden, heuristic_score, combined_score,
        published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ai-lower',
      'feed-fallback',
      'https://example.com/ai-lower',
      'AI lower',
      20,
      40,
      now,
      now,
      now,
      now,
    );

    const result = getFeedArticles({ feedId: 'feed-fallback' });
    expect(result.articles.map((article) => article.id)).toEqual([
      'heuristic-first',
      'ai-lower',
    ]);
  });

  it('diversifies the cross-feed ranking after the top story', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { queryGlobalArticleRanking } =
      await import('#lib/server/ranking.ts');
    const db = getDb();
    const now = Date.now();

    for (const [id, title] of [
      ['feed-a', 'Feed A'],
      ['feed-b', 'Feed B'],
    ]) {
      db.prepare(
        'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run(id, `https://example.com/${id}`, title, now, now);
    }

    const insertArticle = (
      id: string,
      feedId: string,
      heuristicScore: number,
    ) => {
      db.prepare(
        `INSERT OR REPLACE INTO articles
         (id, feed_id, url, title, hidden, heuristic_score, combined_score,
          published_at, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, NULL, ?, ?, ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        id,
        heuristicScore,
        now,
        now,
        now,
        now,
      );
    };

    insertArticle('a-1', 'feed-a', 100);
    insertArticle('a-2', 'feed-a', 99);
    insertArticle('a-3', 'feed-a', 98);
    insertArticle('b-1', 'feed-b', 98);

    const rows = queryGlobalArticleRanking(db, 'a.hidden = 0', [], 4) as Array<{
      id: string;
    }>;

    expect(rows.map((row) => row.id)).toEqual(['a-1', 'b-1', 'a-2', 'a-3']);

    for (let index = 0; index < 6; index += 1) {
      const id = `read-a-${index}`;
      insertArticle(id, 'feed-a', 100);
      db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run(id);
    }
    const mixed = queryGlobalArticleRanking(
      db,
      'a.hidden = 0',
      [],
      10,
    ) as Array<{
      id: string;
      read: number;
    }>;
    expect(mixed).toHaveLength(10);
    expect(mixed.filter((row) => row.read === 0).map((row) => row.id)).toEqual([
      'a-1',
      'b-1',
      'a-2',
      'a-3',
    ]);
  });

  it('keeps preference_model auto-hidden articles in showHidden=1 after undone explicit hides', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getFeedArticles } = await import('./articles');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-undone-hide', 'https://example.com/uh', 'Undone', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, hidden, published_at, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)',
    ).run(
      'auto-after-undo',
      'feed-undone-hide',
      'https://example.com/auto-after-undo',
      'Auto after undo',
      now,
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'auto-hide-1',
      'auto-after-undo',
      'hide',
      now - 1000,
      '{"auto":true,"reason":"preference_model"}',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'undone-explicit-hide',
      'auto-after-undo',
      'hide',
      now,
      JSON.stringify({ operation_id: 'op-1', undone_at: now + 100 }),
    );

    const result = getFeedArticles({
      feedId: 'feed-undone-hide',
      showHiddenContent: true,
    });
    expect(result.articles.map((a) => a.id)).toEqual(['auto-after-undo']);
  });

  it('supports unread filtering, chronological sort, excludeIds, and honors feedId with unread=1 in GET /api/articles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { GET } = await import('../../../routes/api/articles/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-one', 'https://example.com/1', 'Feed One', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-two', 'https://example.com/2', 'Feed Two', now, now);

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES ('f1-old-unread', 'feed-one', 'https://example.com/1/a', 'Old Unread', 0, 90, ?, ?, ?, ?),
              ('f1-new-unread', 'feed-one', 'https://example.com/1/b', 'New Unread', 0, 40, ?, ?, ?, ?),
              ('f1-read', 'feed-one', 'https://example.com/1/c', 'Read Story', 1, 95, ?, ?, ?, ?),
              ('f2-unread', 'feed-two', 'https://example.com/2/a', 'Other Feed Unread', 0, 99, ?, ?, ?, ?)`,
    ).run(
      now - 10_000,
      now - 10_000,
      now,
      now,
      now - 1_000,
      now - 1_000,
      now,
      now,
      now - 500,
      now - 500,
      now,
      now,
      now - 100,
      now - 100,
      now,
      now,
    );

    // GET /api/articles?feedId=feed-one&unread=1&sort=newest does not leak feed-two
    const feedUnreadNewestRes = await GET({
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/api/articles?feedId=feed-one&unread=1&sort=newest',
      ),
    } as never);
    const feedUnreadNewest = (await feedUnreadNewestRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(feedUnreadNewest.articles.map((a) => a.id)).toEqual([
      'f1-new-unread',
      'f1-old-unread',
    ]);

    // GET /api/articles?feedId=feed-one&unread=1&sort=oldest
    const feedUnreadOldestRes = await GET({
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/api/articles?feedId=feed-one&unread=1&sort=oldest',
      ),
    } as never);
    const feedUnreadOldest = (await feedUnreadOldestRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(feedUnreadOldest.articles.map((a) => a.id)).toEqual([
      'f1-old-unread',
      'f1-new-unread',
    ]);

    // GET /api/articles supports limit up to 200 and excludeIds pagination stability
    const excludedRes = await GET({
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/api/articles?unread=1&sort=newest&limit=100&excludeIds=f2-unread,f1-new-unread',
      ),
    } as never);
    const excluded = (await excludedRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(excluded.articles.map((a) => a.id)).toEqual(['f1-old-unread']);
  });

  it('projects external_url and comments_url in feed queries and GET /api/articles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getFeedArticles } = await import('./articles');
    const { GET } = await import('../../../routes/api/articles/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-links',
      'https://www.reddit.com/r/rust/.rss',
      'r/rust',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles
       (id, feed_id, url, external_url, comments_url, title, read, hidden, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
    ).run(
      'art-linkpost',
      'feed-links',
      'https://www.reddit.com/r/rust/comments/xyz/async_traits',
      'https://blog.rust-lang.org/async-traits',
      'https://www.reddit.com/r/rust/comments/xyz/async_traits/',
      'Async Traits',
      now,
      now,
      now,
      now,
    );

    const feedResult = getFeedArticles({ feedId: 'feed-links' });
    expect(feedResult.articles[0]).toMatchObject({
      id: 'art-linkpost',
      url: 'https://www.reddit.com/r/rust/comments/xyz/async_traits',
      external_url: 'https://blog.rust-lang.org/async-traits',
      comments_url: 'https://www.reddit.com/r/rust/comments/xyz/async_traits/',
    });

    const apiRes = await GET({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/api/articles?sort=newest'),
    } as never);
    const apiBody = (await apiRes.json()) as {
      articles: Array<{
        id: string;
        external_url: string | null;
        comments_url: string | null;
      }>;
    };
    expect(apiBody.articles[0]).toMatchObject({
      id: 'art-linkpost',
      external_url: 'https://blog.rust-lang.org/async-traits',
      comments_url: 'https://www.reddit.com/r/rust/comments/xyz/async_traits/',
    });
  });

  it('paginates GET /api/articles via opaque nextCursor across ranked/newest/oldest/feed streams without drift when page-1 items change', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { GET } = await import('../../../routes/api/articles/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run('cur-a', 'https://example.com/cur-a', 'Cur A', 'Tech', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run('cur-b', 'https://example.com/cur-b', 'Cur B', 'Tech', now, now);

    const seed = (id: string, feedId: string, score: number, ageMs: number) => {
      const ts = now - ageMs;
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, read, hidden, thumbs_down, heuristic_score,
          published_at, fetched_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?)`,
      ).run(id, feedId, `https://example.com/${id}`, id, score, ts, ts, ts, ts);
    };

    seed('ca-1', 'cur-a', 100, 1_000);
    seed('ca-2', 'cur-a', 99, 2_000);
    seed('cb-1', 'cur-b', 98, 3_000);
    seed('ca-3', 'cur-a', 90, 4_000);

    // Reject malformed cursor and unsupported showHidden+cursor with 400 Response
    const badCursorRes = await GET({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/api/articles?cursor=invalid'),
    } as never);
    expect(badCursorRes.status).toBe(400);

    const p1Res = await GET({
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/api/articles?unread=1&category=Tech&sort=ranked&limit=2',
      ),
    } as never);
    const p1 = (await p1Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(p1.articles.map((a) => a.id)).toEqual(['ca-1', 'cb-1']);
    expect(p1.nextCursor).toBeTruthy();

    const showHiddenCursorRes = await GET({
      locals: { sessionId: 'sess' },
      url: new URL(
        `http://localhost/api/articles?feedId=cur-a&showHidden=1&cursor=${encodeURIComponent(p1.nextCursor!)}`,
      ),
    } as never);
    expect(showHiddenCursorRes.status).toBe(400);

    // Triage ca-1 after snapshotAt before fetching page 2
    const afterSnap = Date.now() + 5_000;
    db.prepare('UPDATE articles SET read = 1, hidden = 1 WHERE id = ?').run(
      'ca-1',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('u-open-ca1', 'ca-1', 'open', afterSnap, '{}');
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('u-hide-ca1', 'ca-1', 'hide', afterSnap, '{}');

    const p2Res = await GET({
      locals: { sessionId: 'sess' },
      url: new URL(
        `http://localhost/api/articles?unread=1&category=Tech&sort=ranked&limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`,
      ),
    } as never);
    const p2 = (await p2Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(p2.articles.map((a) => a.id)).toEqual(['ca-2', 'ca-3']);
    expect(p2.nextCursor).toBeNull();
  });
});
