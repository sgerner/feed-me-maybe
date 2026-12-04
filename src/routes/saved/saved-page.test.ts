import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { GET } from '../api/articles/+server';
import { load } from './+page.server';

describe('/saved load and GET /api/articles?saved=1 pagination', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-saved-page-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('rejects unauthenticated requests and returns an sw-compatible empty envelope when signed in', async () => {
    await expect(
      load({
        locals: {},
        url: new URL('http://localhost/saved'),
      } as unknown as Parameters<typeof load>[0]),
    ).rejects.toMatchObject({ status: 401 });

    const empty = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: unknown[];
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      snapshotAt: number;
      serverStateAt: number;
    };

    expect(empty.articles).toEqual([]);
    expect(empty.page).toBe(1);
    expect(empty.totalPages).toBe(1);
    expect(empty.totalArticles).toBe(0);
    expect(empty.initialHasMore).toBe(false);
    expect(empty.snapshotAt).toBeGreaterThan(0);
    expect(empty.serverStateAt).toBe(0);
  });

  it('caps /saved loads at 25 items, preserves paused/hidden/disliked bookmarks, and omits content', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const baseTime = Date.now() - 60_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, open_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-active',
      'https://example.com/active.xml',
      'Active Feed',
      'Systems',
      1,
      'app',
      baseTime,
      baseTime,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, open_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-paused',
      'https://example.com/paused.xml',
      'Paused Feed',
      0,
      'tab',
      baseTime,
      baseTime,
    );

    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, url, title, summary, content, saved, saved_at,
        read, hidden, thumbs_down, published_at, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // 30 saved bookmarks (1..30 where saved-30 is newest) plus 2 unsaved items
    for (let i = 1; i <= 30; i += 1) {
      const id = `saved-${String(i).padStart(2, '0')}`;
      const isPaused = i === 30;
      const isHidden = i === 29;
      const isDisliked = i === 28;
      const savedAt = baseTime + i * 1_000;
      insertArticle.run(
        id,
        isPaused ? 'feed-paused' : 'feed-active',
        `https://example.com/articles/${id}`,
        `Bookmark ${i}`,
        `Summary ${i}`,
        `<p>Full body ${i}</p>`,
        1,
        savedAt,
        i % 2,
        isHidden ? 1 : 0,
        isDisliked ? 1 : 0,
        baseTime,
        baseTime,
        baseTime,
        savedAt,
      );
    }

    insertArticle.run(
      'unsaved-1',
      'feed-active',
      'https://example.com/articles/unsaved-1',
      'Unsaved Article',
      'Unsaved summary',
      '<p>Unsaved body</p>',
      0,
      null,
      0,
      0,
      0,
      baseTime,
      baseTime + 50_000,
      baseTime,
      baseTime + 50_000,
    );

    const pageOne = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: Array<Record<string, unknown>>;
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      snapshotAt: number;
    };

    expect(pageOne.page).toBe(1);
    expect(pageOne.totalArticles).toBe(30);
    expect(pageOne.totalPages).toBe(2);
    expect(pageOne.initialHasMore).toBe(true);
    expect(pageOne.articles).toHaveLength(25);
    expect(pageOne.articles.slice(0, 3).map((a) => a.id)).toEqual([
      'saved-30',
      'saved-29',
      'saved-28',
    ]);
    expect(pageOne.articles[24]?.id).toBe('saved-06');
    expect(pageOne.articles[1]?.feed_category).toBe('Systems');
    expect('content' in pageOne.articles[0]).toBe(false);

    const pageTwo = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved?page=2'),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: Array<{ id: string }>;
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
    };

    expect(pageTwo.page).toBe(2);
    expect(pageTwo.totalArticles).toBe(30);
    expect(pageTwo.totalPages).toBe(2);
    expect(pageTwo.initialHasMore).toBe(false);
    expect(pageTwo.articles.map((a) => a.id)).toEqual([
      'saved-05',
      'saved-04',
      'saved-03',
      'saved-02',
      'saved-01',
    ]);

    // Verify SQLite uses the partial saved-order index
    const planRows = db
      .prepare(
        `
        EXPLAIN QUERY PLAN
        SELECT a.id
        FROM articles a JOIN feeds f ON f.id = a.feed_id
        WHERE a.saved = 1 AND COALESCE(a.saved_at, a.updated_at, a.fetched_at) <= ?
        ORDER BY COALESCE(a.saved_at, a.updated_at, a.fetched_at) DESC, a.id DESC
        LIMIT 26 OFFSET 0
      `,
      )
      .all(pageOne.snapshotAt) as Array<{ detail: string }>;
    expect(
      planRows.some((row) => row.detail.includes('idx_articles_saved_order')),
    ).toBe(true);
  });

  it('paginates GET /api/articles?saved=1 with snapshotAt and excludeIds without gaps or duplicates after unsave', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const snapshotAt = Date.now() - 10_000;
    const baseTime = snapshotAt - 60_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-active',
      'https://example.com/active.xml',
      'Active',
      1,
      baseTime,
      baseTime,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-paused',
      'https://example.com/paused.xml',
      'Paused',
      0,
      baseTime,
      baseTime,
    );

    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, url, title, summary, content, saved, saved_at,
        hidden, thumbs_down, published_at, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (let i = 1; i <= 30; i += 1) {
      const id = `bm-${String(i).padStart(2, '0')}`;
      const savedAt = baseTime + i * 1_000;
      insertArticle.run(
        id,
        i % 3 === 0 ? 'feed-paused' : 'feed-active',
        `https://example.com/bm/${id}`,
        `Saved ${i}`,
        `Summary ${i}`,
        `<p>Content ${i}</p>`,
        1,
        savedAt,
        i === 27 ? 1 : 0,
        i === 26 ? 1 : 0,
        baseTime,
        baseTime,
        baseTime,
        savedAt,
      );
    }

    // Old article fetched BEFORE snapshotAt, but bookmarked AFTER snapshotAt:
    // must be excluded from snapshot-bounded pages so page 2 does not shift.
    insertArticle.run(
      'bm-after-snapshot',
      'feed-active',
      'https://example.com/bm/after',
      'Saved After Snapshot',
      'Summary after',
      '<p>Body after</p>',
      1,
      snapshotAt + 5_000,
      0,
      0,
      baseTime,
      baseTime,
      baseTime,
      snapshotAt + 5_000,
    );

    // First page via API
    const page1Res = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        `http://localhost/api/articles?saved=1&page=1&limit=25&snapshotAt=${snapshotAt}`,
      ),
    } as never);
    const page1 = (await page1Res.json()) as {
      articles: Array<Record<string, unknown>>;
    };
    expect(page1.articles).toHaveLength(25);
    expect(page1.articles[0]?.id).toBe('bm-30');
    expect(page1.articles[24]?.id).toBe('bm-06');
    expect(page1.articles.some((a) => a.id === 'bm-after-snapshot')).toBe(
      false,
    );
    expect('content' in page1.articles[0]).toBe(false);

    // Simulate user unsaving two items ('bm-29' and 'bm-15') from page 1 before scrolling
    db.prepare(
      'UPDATE articles SET saved = 0, saved_at = NULL WHERE id IN (?, ?)',
    ).run('bm-29', 'bm-15');

    const remainingPage1Ids = page1.articles
      .map((a) => String(a.id))
      .filter((id) => id !== 'bm-29' && id !== 'bm-15');
    expect(remainingPage1Ids).toHaveLength(23);

    // ArticleList / reader-queue requests page 2 with offset = 25 - 2 = 23 and excludeIds = remainingPage1Ids
    const page2Url = new URL('http://localhost/api/articles');
    page2Url.searchParams.set('saved', '1');
    page2Url.searchParams.set('page', '2');
    page2Url.searchParams.set('offset', '23');
    page2Url.searchParams.set('limit', '25');
    page2Url.searchParams.set('snapshotAt', String(snapshotAt));
    page2Url.searchParams.set('excludeIds', remainingPage1Ids.join(','));

    const page2Res = await GET({
      locals: { sessionId: 'sess-1' },
      url: page2Url,
    } as never);
    const page2 = (await page2Res.json()) as {
      articles: Array<{ id: string }>;
    };

    // Must return exact remaining 5 items bm-05..bm-01 with no skipped bm-05 and no duplicates
    expect(page2.articles.map((a) => a.id)).toEqual([
      'bm-05',
      'bm-04',
      'bm-03',
      'bm-02',
      'bm-01',
    ]);

    // Verify rejected + feed_id parity across /saved page load, paginated /api/articles?saved=1, and id lookup
    db.prepare('UPDATE articles SET rejected = 1 WHERE id IN (?, ?)').run(
      'bm-30',
      'bm-05',
    );
    const savedInitial = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: Array<Record<string, unknown>>;
    };
    expect(savedInitial.articles.find((a) => a.id === 'bm-30')).toMatchObject({
      id: 'bm-30',
      feed_id: 'feed-paused',
      rejected: 1,
    });

    const savedPage2AfterRejectRes = await GET({
      locals: { sessionId: 'sess-1' },
      url: page2Url,
    } as never);
    const savedPage2AfterReject = (await savedPage2AfterRejectRes.json()) as {
      articles: Array<Record<string, unknown>>;
    };
    expect(savedPage2AfterReject.articles[0]).toMatchObject({
      id: 'bm-05',
      feed_id: 'feed-active',
      rejected: 1,
    });

    const savedByIdRes = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/articles?saved=1&id=bm-05'),
    } as never);
    const savedById = (await savedByIdRes.json()) as {
      articles: Array<Record<string, unknown>>;
    };
    expect(savedById.articles).toEqual([
      expect.objectContaining({
        id: 'bm-05',
        feed_id: 'feed-active',
        rejected: 1,
      }),
    ]);
  });

  it('tracks serverStateAt across paginated /saved loads and detects watermark regression after SQLite restore', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const baseTime = Date.now() - 120_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-1',
      'https://example.com/feed.xml',
      'Feed',
      1,
      baseTime,
      baseTime,
    );

    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, url, title, summary, content, saved, saved_at,
        published_at, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (let i = 1; i <= 26; i += 1) {
      const id = `pre-${String(i).padStart(2, '0')}`;
      const savedAt = baseTime + i * 1_000;
      insertArticle.run(
        id,
        'feed-1',
        `https://example.com/${id}`,
        `Pre ${i}`,
        `Summary ${i}`,
        `<p>Body ${i}</p>`,
        1,
        savedAt,
        baseTime,
        baseTime,
        baseTime,
        savedAt,
      );
    }

    const preRestoreLoad = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: Array<{ id: string }>;
      totalArticles: number;
      initialHasMore: boolean;
      serverStateAt: number;
    };
    expect(preRestoreLoad.totalArticles).toBe(26);
    expect(preRestoreLoad.initialHasMore).toBe(true);
    expect(preRestoreLoad.articles).toHaveLength(25);
    expect(preRestoreLoad.serverStateAt).toBe(baseTime + 26_000);

    // Post-backup bookmark advances serverStateAt
    const postSavedAt = baseTime + 50_000;
    insertArticle.run(
      'post-01',
      'feed-1',
      'https://example.com/post-01',
      'Post 1',
      'Summary post',
      '<p>Post body</p>',
      1,
      postSavedAt,
      baseTime,
      baseTime,
      baseTime,
      postSavedAt,
    );

    const advancedLoad = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof load>[0])) as {
      totalArticles: number;
      serverStateAt: number;
    };
    expect(advancedLoad.totalArticles).toBe(27);
    expect(advancedLoad.serverStateAt).toBe(postSavedAt);

    // Simulate restoring earlier SQLite backup without post-01
    db.prepare('DELETE FROM articles WHERE id = ?').run('post-01');

    const restoredLoad = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof load>[0])) as {
      totalArticles: number;
      initialHasMore: boolean;
      serverStateAt: number;
    };
    expect(restoredLoad.totalArticles).toBe(26);
    expect(restoredLoad.initialHasMore).toBe(true);
    expect(restoredLoad.serverStateAt).toBeLessThan(advancedLoad.serverStateAt);
    expect(restoredLoad.serverStateAt).toBe(preRestoreLoad.serverStateAt);
  });

  it('projects external_url and comments_url across /saved load and GET /api/articles?saved=1', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now() - 5_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, open_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-hn',
      'https://news.ycombinator.com/rss',
      'Hacker News',
      1,
      'tab',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, external_url, comments_url, title, summary, content,
        saved, saved_at, published_at, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'saved-linkpost',
      'feed-hn',
      'https://publisher.example/post',
      'https://publisher.example/post',
      'https://news.ycombinator.com/item?id=99999',
      'Aggregator Linkpost',
      'Summary',
      '<p>Body</p>',
      1,
      now,
      now,
      now,
      now,
      now,
    );

    const loaded = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: Array<Record<string, unknown>>;
      snapshotAt: number;
    };

    expect(loaded.articles).toHaveLength(1);
    expect(loaded.articles[0]).toMatchObject({
      id: 'saved-linkpost',
      feed_id: 'feed-hn',
      external_url: 'https://publisher.example/post',
      comments_url: 'https://news.ycombinator.com/item?id=99999',
    });
    expect('content' in loaded.articles[0]!).toBe(false);

    const apiPageRes = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        `http://localhost/api/articles?saved=1&page=1&limit=25&snapshotAt=${loaded.snapshotAt}`,
      ),
    } as never);
    const apiPage = (await apiPageRes.json()) as {
      articles: Array<Record<string, unknown>>;
    };
    expect(apiPage.articles[0]).toMatchObject({
      id: 'saved-linkpost',
      external_url: 'https://publisher.example/post',
      comments_url: 'https://news.ycombinator.com/item?id=99999',
    });

    const apiByIdRes = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/articles?saved=1&id=saved-linkpost'),
    } as never);
    const apiById = (await apiByIdRes.json()) as {
      articles: Array<Record<string, unknown>>;
    };
    expect(apiById.articles[0]).toMatchObject({
      id: 'saved-linkpost',
      external_url: 'https://publisher.example/post',
      comments_url: 'https://news.ycombinator.com/item?id=99999',
    });
  });
});
