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

    const registeredDeps: string[] = [];
    const empty = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
      depends: (dep: string) => {
        registeredDeps.push(dep);
      },
    } as unknown as Parameters<typeof load>[0])) as {
      articles: unknown[];
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      nextCursor: string | null;
      snapshotAt: number;
      serverStateAt: number;
    };

    expect(registeredDeps).not.toContain('app:reader-counts');
    expect(registeredDeps).toEqual([]);
    expect(empty.articles).toEqual([]);
    expect(empty.page).toBe(1);
    expect(empty.totalPages).toBe(1);
    expect(empty.totalArticles).toBe(0);
    expect(empty.initialHasMore).toBe(false);
    expect(empty.nextCursor).toBeNull();
    expect(empty.snapshotAt).toBeGreaterThan(0);
    expect(empty.serverStateAt).toBe(0);
    expect(
      (empty as unknown as { snapshotRevision: number }).snapshotRevision,
    ).toBe(0);

    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('rev-feed', 'https://example.com/rev.xml', 'Rev Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, saved, published_at, fetched_at, created_at, updated_at)
       VALUES ('rev-1', 'rev-feed', 'https://example.com/rev-1', 'Rev 1', 0, ?, ?, ?, ?)`,
    ).run(now, now, now, now);

    const savedMutation = applyArticleState({
      articleIds: ['rev-1'],
      action: 'save',
    });
    expect(savedMutation.serverRevision).toBeGreaterThan(0);

    const afterSaveLoad = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof load>[0])) as {
      snapshotRevision: number;
    };
    expect(afterSaveLoad.snapshotRevision).toBe(savedMutation.serverRevision);

    const undone = undoArticleState(savedMutation.operationId);
    expect(undone.serverRevision).toBeGreaterThan(savedMutation.serverRevision);
    const afterUndoLoad = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof load>[0])) as {
      snapshotRevision: number;
    };
    expect(afterUndoLoad.snapshotRevision).toBe(undone.serverRevision);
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

  it('paginates /saved and GET /api/articles?saved=1 via nextCursor without skips after unsave and uses idx_articles_saved_order', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const baseTime = Date.now() - 60_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-saved',
      'https://example.com/saved.xml',
      'Saved Feed',
      1,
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
      const id = `cur-${String(i).padStart(2, '0')}`;
      const savedAt =
        i >= 5 && i <= 7 ? baseTime + 6_000 : baseTime + i * 1_000;
      insertArticle.run(
        id,
        'feed-saved',
        `https://example.com/cur/${id}`,
        `Saved ${i}`,
        `Summary ${i}`,
        `<p>Content ${i}</p>`,
        1,
        savedAt,
        0,
        0,
        baseTime,
        baseTime,
        baseTime,
        savedAt,
      );
    }

    const pageOne = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: Array<Record<string, unknown>>;
      initialHasMore: boolean;
      nextCursor: string | null;
      snapshotAt: number;
    };

    expect(pageOne.initialHasMore).toBe(true);
    expect(typeof pageOne.nextCursor).toBe('string');
    expect(pageOne.articles).toHaveLength(25);
    expect(pageOne.articles[24]?.id).toBe('cur-06');
    expect('_cursor_ts' in pageOne.articles[0]!).toBe(false);

    db.prepare(
      'UPDATE articles SET saved = 0, saved_at = NULL WHERE id IN (?, ?)',
    ).run('cur-30', 'cur-12');
    insertArticle.run(
      'cur-after-snapshot',
      'feed-saved',
      'https://example.com/cur/after',
      'After Snapshot',
      'Summary',
      '<p>Content</p>',
      1,
      pageOne.snapshotAt + 5_000,
      0,
      0,
      baseTime,
      baseTime,
      baseTime,
      pageOne.snapshotAt + 5_000,
    );

    const page2Url = new URL('http://localhost/api/articles');
    page2Url.searchParams.set('saved', '1');
    page2Url.searchParams.set('limit', '25');
    page2Url.searchParams.set('snapshotAt', String(pageOne.snapshotAt));
    page2Url.searchParams.set('cursor', pageOne.nextCursor!);

    const page2Res = await GET({
      locals: { sessionId: 'sess-1' },
      url: page2Url,
    } as never);
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as {
      articles: Array<Record<string, unknown>>;
      nextCursor: string | null;
    };

    expect(page2.articles.map((a) => a.id)).toEqual([
      'cur-05',
      'cur-04',
      'cur-03',
      'cur-02',
      'cur-01',
    ]);
    expect(page2.nextCursor).toBeNull();
    expect('_cursor_ts' in page2.articles[0]!).toBe(false);

    const badSortUrl = new URL(page2Url);
    badSortUrl.searchParams.set('sort', 'ranked');
    const badSortRes = await GET({
      locals: { sessionId: 'sess-1' },
      url: badSortUrl,
    } as never);
    expect(badSortRes.status).toBe(400);

    const cursorPlanRows = db
      .prepare(
        `
        EXPLAIN QUERY PLAN
        SELECT a.id
        FROM articles a JOIN feeds f ON f.id = a.feed_id
        WHERE a.saved = 1
          AND COALESCE(a.saved_at, a.updated_at, a.fetched_at) <= ?
          AND (COALESCE(a.saved_at, a.updated_at, a.fetched_at), a.id) < (?, ?)
        ORDER BY COALESCE(a.saved_at, a.updated_at, a.fetched_at) DESC, a.id DESC
        LIMIT 26 OFFSET 0
      `,
      )
      .all(pageOne.snapshotAt, baseTime + 6_000, 'cur-06') as Array<{
      detail: string;
    }>;
    expect(
      cursorPlanRows.some((row) =>
        row.detail.includes('idx_articles_saved_order'),
      ),
    ).toBe(true);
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

  it('returns full savedArticleIds on page 1 across 26+ bookmarks, omits it on page > 1, and verifies X-Offline-State-Anchor', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const db = getDb();
    const baseTime = Date.now() - 60_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-ids',
      'https://example.com/ids.xml',
      'IDs Feed',
      baseTime,
      baseTime,
    );

    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, url, title, summary, content, saved, saved_at,
        published_at, fetched_at, created_at, updated_at
      ) VALUES (?, 'feed-ids', ?, ?, 'Summary', '<p>Body</p>', 0, NULL, ?, ?, ?, ?)
    `);

    const expectedIdsDesc: string[] = [];
    let currentClock = baseTime;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentClock);
    try {
      for (let i = 1; i <= 28; i += 1) {
        const id = `full-bm-${String(i).padStart(2, '0')}`;
        insertArticle.run(
          id,
          `https://example.com/${id}`,
          `Full ${i}`,
          baseTime,
          baseTime,
          baseTime,
          baseTime,
        );
        currentClock = baseTime + i * 1_000;
        applyArticleState({
          articleIds: [id],
          action: 'save',
        });
        expectedIdsDesc.unshift(id);
      }
    } finally {
      nowSpy.mockRestore();
    }

    const latestOp = (
      db
        .prepare(
          'SELECT operation_id FROM article_state_history ORDER BY rowid DESC LIMIT 1',
        )
        .get() as { operation_id: string }
    ).operation_id;

    const page1WithValidAnchor = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
      request: new Request('http://localhost/saved', {
        headers: { 'X-Offline-State-Anchor': latestOp },
      }),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: Array<{ id: string }>;
      savedArticleIds?: string[];
      stateLineageId?: string;
      stateHistoryAnchor?: string | null;
      stateAnchorPresent?: boolean;
    };

    expect(page1WithValidAnchor.articles).toHaveLength(25);
    expect(page1WithValidAnchor.savedArticleIds).toEqual(expectedIdsDesc);
    expect(typeof page1WithValidAnchor.stateLineageId).toBe('string');
    expect(page1WithValidAnchor.stateHistoryAnchor).toBe(latestOp);
    expect(page1WithValidAnchor.stateAnchorPresent).toBe(true);

    const page1WithMissingAnchor = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
      request: new Request('http://localhost/saved', {
        headers: { 'X-Offline-State-Anchor': 'missing-post-backup-anchor' },
      }),
    } as unknown as Parameters<typeof load>[0])) as {
      stateAnchorPresent?: boolean;
    };
    expect(page1WithMissingAnchor.stateAnchorPresent).toBe(false);

    const page2 = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved?page=2'),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: Array<{ id: string }>;
      savedArticleIds?: string[];
    };
    expect(page2.articles).toHaveLength(3);
    expect(page2.savedArticleIds).toBeUndefined();
  });

  it.each(['SSR', 'API'])(
    'retains ranked saved order across score changes from %s',
    async (start) => {
      const { getDb } = await import('#lib/server/db/index.ts');
      const db = getDb();
      const now = Date.now() - 1000;
      db.exec(`
      INSERT INTO feeds (id,url,title,enabled,created_at,updated_at) VALUES ('f','https://example.com','Feed',1,1,1);
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<28)
      INSERT INTO articles (id,feed_id,url,title,saved,saved_at,combined_score,published_at,fetched_at,created_at,updated_at)
      SELECT 's'||n,'f','https://example.com/'||n,'Story',1,${now},100-n,${now},${now},${now},${now} FROM seq;
    `);
      const locals = { sessionId: 'sess-1' };
      const page = async (cursor?: string) => {
        const url = new URL(
          'http://localhost/api/articles?saved=1&sort=ranked',
        );
        url.searchParams.set('limit', cursor ? '1' : '25');
        if (cursor) url.searchParams.set('cursor', cursor);
        return (await GET({ locals, url } as never)).json();
      };
      const first =
        start === 'SSR'
          ? await load({
              locals,
              url: new URL('http://localhost/saved?sort=ranked'),
            } as never)
          : await page();
      expect(first.articles).toHaveLength(25);
      db.prepare(
        `INSERT INTO article_score_history (article_id,before_score,after_score,base_watermark,reason,created_at)
      SELECT id,combined_score,CASE id WHEN 's26' THEN 100 WHEN 's27' THEN 1 ELSE 50 END,0,'background',?
      FROM articles WHERE id IN ('s26','s27','s1')`,
      ).run(now + 1000);
      db.exec(
        "UPDATE articles SET combined_score=(SELECT after_score FROM article_score_history WHERE article_id=articles.id) WHERE id IN ('s26','s27','s1')",
      );
      let cursor = first.nextCursor;
      for (const id of ['s26', 's27', 's28']) {
        expect(cursor).toBeTruthy();
        const next = await page(cursor);
        expect(next.articles).toMatchObject([{ id }]);
        cursor = next.nextCursor;
      }
      expect(cursor).toBeNull();
    },
  );

  it('supports unread=1 and ranked, newest, and oldest keyset cursors on /saved and GET /api/articles?saved=1 without HTTP 400 errors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const baseTime = Date.now() - 300_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-saved-filter',
      'https://example.com/saved-filter.xml',
      'Saved Filter Feed',
      1,
      baseTime,
      baseTime,
    );

    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, url, title, summary, content, saved, saved_at, read,
        heuristic_score, combined_score, published_at, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (let i = 1; i <= 32; i += 1) {
      const id = `sf-${String(i).padStart(2, '0')}`;
      const savedAt = baseTime + i * 1_000;
      const read = i <= 4 ? 1 : 0; // 28 unread saved items (sf-05 .. sf-32), 4 read saved items (sf-01 .. sf-04)
      const score = ((i * 7) % 29) + 10;
      insertArticle.run(
        id,
        'feed-saved-filter',
        `https://example.com/sf/${id}`,
        `Saved Filter ${i}`,
        `Summary ${i}`,
        `<p>Content ${i}</p>`,
        savedAt,
        read,
        score,
        score,
        baseTime,
        baseTime,
        baseTime,
        savedAt,
      );
    }

    // 1. /saved?unread=1 (default sort = newest)
    const unreadNewestPage1 = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved?unread=1'),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: Array<{ id: string; read: number }>;
      totalArticles: number;
      initialHasMore: boolean;
      nextCursor: string | null;
      unreadOnly: boolean;
      sort: string;
      snapshotAt: number;
    };

    expect(unreadNewestPage1.unreadOnly).toBe(true);
    expect(unreadNewestPage1.sort).toBe('newest');
    expect(unreadNewestPage1.totalArticles).toBe(28);
    expect(unreadNewestPage1.initialHasMore).toBe(true);
    expect(unreadNewestPage1.articles).toHaveLength(25);
    expect(unreadNewestPage1.articles.every((a) => a.read === 0)).toBe(true);
    expect(unreadNewestPage1.articles[0]?.id).toBe('sf-32');
    expect(unreadNewestPage1.articles[24]?.id).toBe('sf-08');

    const unreadNewestPage2Res = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        `http://localhost/api/articles?saved=1&unread=1&limit=25&snapshotAt=${unreadNewestPage1.snapshotAt}&cursor=${encodeURIComponent(unreadNewestPage1.nextCursor!)}`,
      ),
    } as never);
    expect(unreadNewestPage2Res.status).toBe(200);
    const unreadNewestPage2 = (await unreadNewestPage2Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(unreadNewestPage2.articles.map((a) => a.id)).toEqual([
      'sf-07',
      'sf-06',
      'sf-05',
    ]);
    expect(unreadNewestPage2.nextCursor).toBeNull();

    // 2. /saved?unread=1&sort=oldest
    const unreadOldestPage1 = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved?unread=1&sort=oldest'),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
      sort: string;
      snapshotAt: number;
    };
    expect(unreadOldestPage1.sort).toBe('oldest');
    expect(unreadOldestPage1.articles[0]?.id).toBe('sf-05');
    expect(unreadOldestPage1.articles[24]?.id).toBe('sf-29');

    const unreadOldestPage2Res = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        `http://localhost/api/articles?saved=1&unread=1&sort=oldest&limit=25&snapshotAt=${unreadOldestPage1.snapshotAt}&cursor=${encodeURIComponent(unreadOldestPage1.nextCursor!)}`,
      ),
    } as never);
    expect(unreadOldestPage2Res.status).toBe(200);
    const unreadOldestPage2 = (await unreadOldestPage2Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(unreadOldestPage2.articles.map((a) => a.id)).toEqual([
      'sf-30',
      'sf-31',
      'sf-32',
    ]);
    expect(unreadOldestPage2.nextCursor).toBeNull();

    // 3. /saved?unread=1&sort=ranked
    const unreadRankedPage1 = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved?unread=1&sort=ranked'),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
      sort: string;
      snapshotAt: number;
    };
    expect(unreadRankedPage1.sort).toBe('ranked');
    expect(unreadRankedPage1.articles).toHaveLength(25);
    expect(typeof unreadRankedPage1.nextCursor).toBe('string');

    const unreadRankedPage2Res = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        `http://localhost/api/articles?saved=1&unread=1&sort=ranked&limit=25&snapshotAt=${unreadRankedPage1.snapshotAt}&cursor=${encodeURIComponent(unreadRankedPage1.nextCursor!)}`,
      ),
    } as never);
    expect(unreadRankedPage2Res.status).toBe(200);
    const unreadRankedPage2 = (await unreadRankedPage2Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(unreadRankedPage2.articles).toHaveLength(3);
    expect(unreadRankedPage2.nextCursor).toBeNull();

    const combinedRankedIds = [
      ...unreadRankedPage1.articles.map((a) => a.id),
      ...unreadRankedPage2.articles.map((a) => a.id),
    ];
    expect(new Set(combinedRankedIds).size).toBe(28);
    expect(combinedRankedIds.some((id) => id <= 'sf-04')).toBe(false);

    // 4. Verify SQLite uses idx_articles_saved_order without temp B-tree on unread=1
    const planRows = db
      .prepare(
        `
        EXPLAIN QUERY PLAN
        SELECT a.id
        FROM articles a CROSS JOIN feeds f ON f.id = a.feed_id
        WHERE a.saved = 1 AND +a.read = 0
        ORDER BY COALESCE(a.saved_at, a.updated_at, a.fetched_at) ASC, a.id ASC
        LIMIT 26 OFFSET 0
      `,
      )
      .all() as Array<{ detail: string }>;
    const planDetails = planRows.map((row) => row.detail).join(' | ');
    expect(planDetails).toContain('idx_articles_saved_order');
    expect(planDetails).not.toContain('USE TEMP B-TREE FOR ORDER BY');
  });

  it('filters /saved?inProgress=1 and GET /api/articles?saved=1&inProgress=1 to 5%-94% saved articles with checkpoint columns', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const baseTime = Date.now() - 100_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-prog',
      'https://example.com/prog.xml',
      'Progress Feed',
      baseTime,
      baseTime,
    );

    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, url, title, saved, saved_at, read,
        reading_progress_ratio, reading_checkpoint_heading_id, reading_checkpoint_heading_text, reading_checkpoint_updated_at,
        published_at, fetched_at, created_at, updated_at
      ) VALUES (?, 'feed-prog', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // 1. Unstarted (null)
    insertArticle.run(
      'p-null',
      'https://example.com/p-null',
      'Unstarted',
      1,
      baseTime + 1_000,
      0,
      null,
      null,
      null,
      null,
      baseTime,
      baseTime,
      baseTime,
      baseTime + 1_000,
    );
    // 2. Below threshold (0.04)
    insertArticle.run(
      'p-low',
      'https://example.com/p-low',
      'Barely Started',
      1,
      baseTime + 2_000,
      0,
      0.04,
      'intro',
      'Intro',
      baseTime + 2_100,
      baseTime,
      baseTime,
      baseTime,
      baseTime + 2_000,
    );
    // 3. Completed (0.95)
    insertArticle.run(
      'p-done',
      'https://example.com/p-done',
      'Finished',
      1,
      baseTime + 3_000,
      1,
      0.95,
      'conclusion',
      'Conclusion',
      baseTime + 3_100,
      baseTime,
      baseTime,
      baseTime,
      baseTime + 3_000,
    );
    // 4. Unsaved in-progress (must not appear on /saved)
    insertArticle.run(
      'p-unsaved',
      'https://example.com/p-unsaved',
      'Unsaved Mid',
      0,
      null,
      0,
      0.5,
      'middle',
      'Middle',
      baseTime + 4_100,
      baseTime,
      baseTime,
      baseTime,
      baseTime + 4_000,
    );
    // 5. 27 saved in-progress articles (0.05..0.94) to verify pagination
    for (let i = 1; i <= 27; i += 1) {
      const id = `ip-${String(i).padStart(2, '0')}`;
      const savedAt = baseTime + 10_000 + i * 1_000;
      const ratio = i === 1 ? 0.05 : i === 27 ? 0.94 : 0.42;
      insertArticle.run(
        id,
        `https://example.com/${id}`,
        `In Progress ${i}`,
        1,
        savedAt,
        0,
        ratio,
        `sec-${i}`,
        `Section ${i}`,
        savedAt + 500,
        baseTime,
        baseTime,
        baseTime,
        savedAt,
      );
    }

    const page1 = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved?inProgress=1'),
    } as unknown as Parameters<typeof load>[0])) as {
      articles: Array<Record<string, unknown>>;
      inProgressOnly: boolean;
      unreadOnly: boolean;
      totalArticles: number;
      nextCursor: string | null;
      snapshotAt: number;
    };

    expect(page1.inProgressOnly).toBe(true);
    expect(page1.unreadOnly).toBe(false);
    expect(page1.totalArticles).toBe(27);
    expect(page1.articles).toHaveLength(25);
    expect(page1.articles[0]).toMatchObject({
      id: 'ip-27',
      reading_progress_ratio: 0.94,
      reading_checkpoint_heading_id: 'sec-27',
      reading_checkpoint_heading_text: 'Section 27',
    });
    expect(page1.nextCursor).toBeTruthy();

    const page2Res = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        `http://localhost/api/articles?saved=1&inProgress=1&limit=25&snapshotAt=${page1.snapshotAt}&cursor=${encodeURIComponent(page1.nextCursor!)}`,
      ),
    } as never);
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as {
      articles: Array<Record<string, unknown>>;
      nextCursor: string | null;
    };
    expect(page2.articles.map((a) => a.id)).toEqual(['ip-02', 'ip-01']);
    expect(page2.articles[1]).toMatchObject({
      id: 'ip-01',
      reading_progress_ratio: 0.05,
      reading_checkpoint_heading_text: 'Section 1',
    });
    expect(page2.nextCursor).toBeNull();

    // Verify SQLite uses idx_articles_saved_in_progress_order
    const planRows = db
      .prepare(
        `
        EXPLAIN QUERY PLAN
        SELECT a.id
        FROM articles a CROSS JOIN feeds f ON f.id = a.feed_id
        WHERE a.saved = 1 AND a.reading_progress_ratio >= 0.05 AND a.reading_progress_ratio < 0.95
        ORDER BY COALESCE(a.saved_at, a.updated_at, a.fetched_at) DESC, a.id DESC
        LIMIT 26 OFFSET 0
      `,
      )
      .all() as Array<{ detail: string }>;
    const planDetails = planRows.map((row) => row.detail).join(' | ');
    expect(planDetails).toContain('idx_articles_saved_in_progress_order');
  });

  it('reports whether the library has saved articles when a filter matches none', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const loadUnread = async () =>
      (await load({
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/saved?unread=1'),
      } as unknown as Parameters<typeof load>[0])) as {
        totalArticles: number;
        hasSavedArticles: boolean;
      };

    expect(await loadUnread()).toMatchObject({
      totalArticles: 0,
      hasSavedArticles: false,
    });

    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('has-feed', 'https://example.com/has.xml', 'Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, saved, read, fetched_at, created_at, updated_at)
       VALUES ('has-1', 'has-feed', 'https://example.com/has-1', 'Read', 1, 1, ?, ?, ?)`,
    ).run(now, now, now);

    expect(await loadUnread()).toMatchObject({
      totalArticles: 0,
      hasSavedArticles: true,
    });
  });
});
