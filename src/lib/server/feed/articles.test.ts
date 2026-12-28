import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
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

    expect(result.hiddenContentLimit).toBeNull();
    expect(result.totalArticles).toBe(1);
    expect(result.totalPages).toBe(1);
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeNull();
    expect(result.articles.map((article) => article.id)).toEqual([
      'auto-model',
    ]);
  });

  it('paginates hidden content past 30 model-hidden articles via cursor', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getFeedArticles } = await import('./articles');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-2', 'https://example.com/rss-2', 'Example 2', now, now);

    for (let i = 0; i < 45; i += 1) {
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

    const page1 = getFeedArticles({
      feedId: 'feed-2',
      showHiddenContent: true,
      sort: 'newest',
    });

    expect(page1.hiddenContentLimit).toBeNull();
    expect(page1.totalArticles).toBe(45);
    expect(page1.totalPages).toBe(2);
    expect(page1.articles).toHaveLength(25);
    expect(page1.articles[0]?.id).toBe('model-00');
    expect(page1.articles[24]?.id).toBe('model-24');
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = getFeedArticles({
      feedId: 'feed-2',
      showHiddenContent: true,
      sort: 'newest',
      cursor: page1.nextCursor!,
      snapshotAt: page1.snapshotAt,
      snapshotRevision: page1.snapshotRevision,
    });

    expect(page2.articles).toHaveLength(20);
    expect(page2.articles[0]?.id).toBe('model-25');
    expect(page2.articles[19]?.id).toBe('model-44');
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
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
    const { queryGlobalArticlePage } = await import('#lib/server/ranking.ts');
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

    const { articles: rows } = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: now,
      limit: 4,
    });

    expect(rows.map((row) => row.id)).toEqual(['a-1', 'b-1', 'a-2', 'a-3']);

    for (let index = 0; index < 6; index += 1) {
      const id = `read-a-${index}`;
      insertArticle(id, 'feed-a', 100);
      db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run(id);
    }
    const { articles: mixed } = queryGlobalArticlePage<{
      id: string;
      read: number;
    }>(db, {
      snapshotAt: now,
      limit: 10,
    });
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

    // thumbs_down = 1 articles are excluded from getFeedArticles and GET /api/articles?feedId=...
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, thumbs_down, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES ('f1-thumbs-down', 'feed-one', 'https://example.com/1/td', 'Rejected Story', 0, 1, 99, ?, ?, ?, ?)`,
    ).run(now - 50, now - 50, now, now);

    const pagedFeedIds: string[] = [];
    let nextCursor: string | null = null;
    do {
      const pageUrl = new URL(
        `http://localhost/api/articles?feedId=feed-one&sort=ranked&limit=1&snapshotAt=${now}`,
      );
      if (nextCursor) pageUrl.searchParams.set('cursor', nextCursor);
      const res = await GET({
        locals: { sessionId: 'sess' },
        url: pageUrl,
      } as never);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        articles: Array<{ id: string }>;
        nextCursor: string | null;
      };
      pagedFeedIds.push(...body.articles.map((a) => a.id));
      nextCursor = body.nextCursor;
    } while (nextCursor);

    expect(pagedFeedIds).toEqual(['f1-read', 'f1-old-unread', 'f1-new-unread']);
    expect(pagedFeedIds).not.toContain('f1-thumbs-down');
  });

  it('matches /?page=2 prolific feed_rank 6..10 via Page 1 cursor, supports single-feed cursors, and returns 400 on invalid cursors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { GET } = await import('../../../routes/api/articles/+server');
    const { load: homeLoad } = await import('../../../routes/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('prolific-api', 'https://prolific.example/rss', 'Prolific', now, now);
    for (let f = 1; f <= 25; f += 1) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        `other-${f}`,
        `https://other-${f}.example/rss`,
        `Other ${f}`,
        now,
        now,
      );
    }

    for (let i = 1; i <= 10; i += 1) {
      const ts = now - i * 1000;
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, 'prolific-api', ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `p-${i}`,
        `https://prolific.example/${i}`,
        `Prolific ${i}`,
        101 - i,
        ts,
        ts,
        now,
        now,
      );
    }
    for (let f = 1; f <= 25; f += 1) {
      const score = f <= 20 ? 85 : 80;
      const ts = now - (20 + f) * 1000;
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `o-${f}`,
        `other-${f}`,
        `https://other-${f}.example/story`,
        `Other ${f}`,
        score,
        ts,
        ts,
        now,
        now,
      );
    }

    const ssrPage2 = (await homeLoad({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/?page=2'),
    } as never)) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };

    const page1Res = await GET({
      locals: { sessionId: 'sess' },
      url: new URL(`http://localhost/api/articles?limit=25&snapshotAt=${now}`),
    } as never);
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(page1.articles).toHaveLength(25);
    expect(page1.nextCursor).toBeTruthy();

    const page2Res = await GET({
      locals: { sessionId: 'sess' },
      url: new URL(
        `http://localhost/api/articles?limit=25&cursor=${encodeURIComponent(page1.nextCursor!)}`,
      ),
    } as never);
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };

    expect(page2.articles.map((a) => a.id)).toEqual([
      'p-6',
      'o-21',
      'o-22',
      'o-23',
      'o-24',
      'o-25',
      'p-7',
      'p-8',
      'p-9',
      'p-10',
    ]);
    expect(page2.articles.map((a) => a.id)).toEqual(
      ssrPage2.articles.map((a) => a.id),
    );
    expect(page2.nextCursor).toBeNull();

    for (const sort of ['ranked', 'newest', 'oldest'] as const) {
      const seenFeedIds: string[] = [];
      let cursor: string | null = null;
      do {
        const params = new URLSearchParams({
          feedId: 'prolific-api',
          limit: '4',
          sort,
        });
        if (cursor) params.set('cursor', cursor);
        else params.set('snapshotAt', String(now));
        const res = await GET({
          locals: { sessionId: 'sess' },
          url: new URL(`http://localhost/api/articles?${params.toString()}`),
        } as never);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          articles: Array<{ id: string }>;
          nextCursor: string | null;
        };
        seenFeedIds.push(...body.articles.map((a) => a.id));
        cursor = body.nextCursor;
      } while (cursor);

      const expected = Array.from({ length: 10 }, (_, idx) => `p-${idx + 1}`);
      expect(seenFeedIds).toEqual(
        sort === 'oldest' ? [...expected].reverse() : expected,
      );
    }

    for (const badQuery of [
      'cursor=!!!malformed!!!',
      'cursor=',
      `sort=newest&cursor=${encodeURIComponent(page1.nextCursor!)}`,
      `sort=invalid&cursor=${encodeURIComponent(page1.nextCursor!)}`,
      `snapshotAt=${now + 1}&cursor=${encodeURIComponent(page1.nextCursor!)}`,
    ]) {
      const badRes = await GET({
        locals: { sessionId: 'sess' },
        url: new URL(`http://localhost/api/articles?${badQuery}`),
      } as never);
      expect(badRes.status).toBe(400);
    }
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

  it('preserves single-feed ranked continuation completeness across triage, cohort combined_score clearing, open, and background scoring while bypassing history when unchanged', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const networkModule = await import('#lib/server/network.ts');
    const { scoreArticleWithJev } = await import('#lib/server/ai/jev.ts');
    const { getFeedArticles } = await import('./articles');
    const { GET } = await import('../../../routes/api/articles/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
       VALUES ('ranking_provider', 'jev', ?)`,
    ).run(now);

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-ranked-wm',
      'https://feed-wm.example/rss.xml',
      'Feed Ranked Watermark',
      'Systems',
      now,
      now,
    );

    for (let i = 1; i <= 7; i += 1) {
      const id = `fwm-${i}`;
      const ts = now - i * 5_000;
      const heuristic = 82 - i * 4;
      const combined = i <= 5 ? 90 - i * 4 : null;
      db.prepare(
        `INSERT INTO articles (
           id, feed_id, url, title, author, summary, content,
           heuristic_score, jev_score, combined_score,
           read, saved, hidden, published_at, fetched_at, created_at, updated_at
         ) VALUES (?, 'feed-ranked-wm', ?, ?, 'Feed Author', 'Summary', '<p>Body</p>', ?, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
      ).run(
        id,
        `https://feed-wm.example/${id}`,
        `Feed Story ${i}`,
        heuristic,
        combined != null ? 0.85 : null,
        combined,
        ts,
        ts,
        ts,
        ts,
      );
      if (i !== 3) {
        db.prepare(
          `INSERT INTO article_ai_metadata (
             id, article_id, summary, topics, entities, analysis_status, processed_at, created_at
           ) VALUES (?, ?, 'Summary', '["storage","sqlite"]', '["wal"]', 'ready', ?, ?)`,
        ).run(`fwm-meta-${i}`, id, ts, ts);
      }
    }

    const expectedOrder = getFeedArticles({
      feedId: 'feed-ranked-wm',
      sort: 'ranked',
      unreadOnly: true,
      limit: 20,
      snapshotAt: now,
    }).articles.map((a) => a.id);
    expect(expectedOrder).toEqual([
      'fwm-1',
      'fwm-2',
      'fwm-3',
      'fwm-4',
      'fwm-5',
      'fwm-6',
      'fwm-7',
    ]);

    const page1 = getFeedArticles({
      feedId: 'feed-ranked-wm',
      sort: 'ranked',
      unreadOnly: true,
      limit: 2,
      snapshotAt: now,
    });
    expect(page1.articles.map((a) => a.id)).toEqual(['fwm-1', 'fwm-2']);
    expect(page1.nextCursor).toBeTruthy();

    // Fast path check before any score mutation: continuation SQL has zero `article_score_history` lookups.
    const unmutatedSql: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const spyBefore = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      if (sql.includes('WITH scored AS')) unmutatedSql.push(sql);
      return origPrepare(sql);
    }) as typeof db.prepare);
    try {
      const previewPage2 = getFeedArticles({
        feedId: 'feed-ranked-wm',
        sort: 'ranked',
        unreadOnly: true,
        limit: 2,
        cursor: page1.nextCursor!,
      });
      expect(previewPage2.articles.map((a) => a.id)).toEqual([
        'fwm-3',
        'fwm-4',
      ]);
    } finally {
      spyBefore.mockRestore();
    }
    expect(unmutatedSql).toHaveLength(1);
    expect(unmutatedSql[0]).not.toContain('article_score_history');

    // Now mutate scores via open, boost, reject, cohort `combined_score` invalidation, and background Jev scoring.
    const prevJevKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'jev-feed-test-key';
    const fetchSpy = vi
      .spyOn(networkModule, 'fetchSafe')
      .mockImplementation(async () => ({
        finalUrl: 'https://api.typesafe.ai/v1/ask',
        permanentRedirect: false,
        response: new Response(
          JSON.stringify({
            model: 'jev-v1',
            answers: { would_open: { noul: 0.99 } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      }));
    try {
      applyArticleState({ articleIds: ['fwm-1'], action: 'open' });
      applyArticleState({ articleIds: ['fwm-1'], action: 'boost' });
      applyArticleState({ articleIds: ['fwm-2'], action: 'reject' });
      await scoreArticleWithJev('fwm-7');
    } finally {
      fetchSpy.mockRestore();
      if (prevJevKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = prevJevKey;
    }

    // Confirm cohort `combined_score` was cleared on `fwm-3` and background Jev promoted `fwm-7` above Page 1's cursor.
    expect(
      db
        .prepare("SELECT combined_score FROM articles WHERE id = 'fwm-3'")
        .pluck()
        .get(),
    ).toBeNull();
    expect(
      db
        .prepare("SELECT combined_score FROM articles WHERE id = 'fwm-7'")
        .pluck()
        .get() as number,
    ).toBeGreaterThanOrEqual(80);

    const seen = page1.articles.map((a) => a.id);
    let cursor = page1.nextCursor;
    while (cursor) {
      const res = await GET({
        locals: { sessionId: 'sess' },
        url: new URL(
          `http://localhost/api/articles?feedId=feed-ranked-wm&unread=1&sort=ranked&limit=2&cursor=${encodeURIComponent(cursor)}`,
        ),
      } as never);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        articles: Array<{ id: string }>;
        nextCursor: string | null;
      };
      seen.push(...body.articles.map((a) => a.id));
      cursor = body.nextCursor;
    }

    expect(seen).toEqual(expectedOrder);
  });

  it('excludes actively snoozed articles, includes expired snoozes, and resurfaces at snapshotAt in live and hidden feed queries', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getFeedArticles } = await import('./articles');
    const db = getDb();
    const now = Date.now();
    const expiredTs = now - 60_000;
    const soonTs = now + 3_600_000;
    const laterTs = now + 7_200_000;

    // Paused, globally hidden, and feed-level snoozed feed should still render its direct per-feed stream.
    db.prepare(
      `INSERT OR REPLACE INTO feeds
       (id, url, title, enabled, hide_globally, snoozed_until, created_at, updated_at)
       VALUES (?, ?, ?, 0, 1, ?, ?, ?)`,
    ).run(
      'feed-snooze',
      'https://example.com/snooze.xml',
      'Snooze Feed',
      laterTs,
      now,
      now,
    );

    const insertArticle = (opts: {
      id: string;
      hidden: number;
      snoozedUntil: number | null;
      score: number;
      offsetMs: number;
      autoHidden?: boolean;
    }) => {
      const ts = now - opts.offsetMs;
      db.prepare(
        `INSERT OR REPLACE INTO articles
         (id, feed_id, url, title, hidden, snoozed_until, heuristic_score, combined_score,
          published_at, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        opts.id,
        'feed-snooze',
        `https://example.com/${opts.id}`,
        opts.id,
        opts.hidden,
        opts.snoozedUntil,
        opts.score,
        opts.score,
        ts,
        ts,
        now,
        now,
      );
      if (opts.autoHidden) {
        db.prepare(
          `INSERT OR REPLACE INTO user_interactions
           (id, article_id, interaction_type, timestamp, metadata)
           VALUES (?, ?, 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
        ).run(`i-${opts.id}`, opts.id, ts);
      }
    };

    insertArticle({
      id: 'live-unsnoozed',
      hidden: 0,
      snoozedUntil: null,
      score: 90,
      offsetMs: 1_000,
    });
    insertArticle({
      id: 'live-expired',
      hidden: 0,
      snoozedUntil: expiredTs,
      score: 80,
      offsetMs: 2_000,
    });
    insertArticle({
      id: 'live-snoozed-soon',
      hidden: 0,
      snoozedUntil: soonTs,
      score: 95,
      offsetMs: 500,
    });
    insertArticle({
      id: 'live-snoozed-later',
      hidden: 0,
      snoozedUntil: laterTs,
      score: 85,
      offsetMs: 1_500,
    });

    insertArticle({
      id: 'hidden-unsnoozed',
      hidden: 1,
      snoozedUntil: null,
      score: 70,
      offsetMs: 3_000,
      autoHidden: true,
    });
    insertArticle({
      id: 'hidden-expired',
      hidden: 1,
      snoozedUntil: expiredTs,
      score: 60,
      offsetMs: 4_000,
      autoHidden: true,
    });
    insertArticle({
      id: 'hidden-snoozed-soon',
      hidden: 1,
      snoozedUntil: soonTs,
      score: 99,
      offsetMs: 2_500,
      autoHidden: true,
    });

    // Live ranked query at `now` excludes active snoozes and includes expired snoozes.
    const liveRanked = getFeedArticles({
      feedId: 'feed-snooze',
      sort: 'ranked',
      snapshotAt: now,
    });
    expect(liveRanked.totalArticles).toBe(2);
    expect(liveRanked.articles.map((a) => a.id)).toEqual([
      'live-unsnoozed',
      'live-expired',
    ]);

    // Live chronological query at `now` matches live ranked visibility.
    const liveNewest = getFeedArticles({
      feedId: 'feed-snooze',
      sort: 'newest',
      snapshotAt: now,
    });
    expect(liveNewest.totalArticles).toBe(2);
    expect(liveNewest.articles.map((a) => a.id)).toEqual([
      'live-unsnoozed',
      'live-expired',
    ]);

    // Ranked cursor pagination (useSnapshotRetention path) also excludes active snoozes.
    const rankedPage1 = getFeedArticles({
      feedId: 'feed-snooze',
      sort: 'ranked',
      limit: 1,
      snapshotAt: now,
    });
    expect(rankedPage1.articles.map((a) => a.id)).toEqual(['live-unsnoozed']);
    expect(rankedPage1.nextCursor).toBeTruthy();

    const rankedPage2 = getFeedArticles({
      feedId: 'feed-snooze',
      sort: 'ranked',
      limit: 5,
      cursor: rankedPage1.nextCursor!,
      snapshotAt: rankedPage1.snapshotAt,
      snapshotRevision: rankedPage1.snapshotRevision,
    });
    expect(rankedPage2.articles.map((a) => a.id)).toEqual(['live-expired']);

    // showHiddenContent mode at `now` excludes actively snoozed auto-hidden articles.
    const hiddenNow = getFeedArticles({
      feedId: 'feed-snooze',
      showHiddenContent: true,
      sort: 'ranked',
      snapshotAt: now,
    });
    expect(hiddenNow.totalArticles).toBe(2);
    expect(hiddenNow.articles.map((a) => a.id)).toEqual([
      'hidden-unsnoozed',
      'hidden-expired',
    ]);

    // Automatic resurfacing: once snapshotAt reaches soonTs, soon-snoozed articles reappear while later ones stay hidden.
    const liveResurfaced = getFeedArticles({
      feedId: 'feed-snooze',
      sort: 'ranked',
      snapshotAt: soonTs,
    });
    expect(liveResurfaced.totalArticles).toBe(3);
    expect(liveResurfaced.articles.map((a) => a.id)).toEqual([
      'live-snoozed-soon',
      'live-unsnoozed',
      'live-expired',
    ]);

    const hiddenResurfaced = getFeedArticles({
      feedId: 'feed-snooze',
      showHiddenContent: true,
      sort: 'newest',
      snapshotAt: soonTs,
    });
    expect(hiddenResurfaced.totalArticles).toBe(3);
    expect(hiddenResurfaced.articles.map((a) => a.id)).toEqual([
      'hidden-snoozed-soon',
      'hidden-unsnoozed',
      'hidden-expired',
    ]);
  });
});
