import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';

describe('per-feed hide_globally flag', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-hide-globally-');
  });

  beforeEach(() => {
    testDb.reset();
    testDb.db
      .prepare("DELETE FROM app_settings WHERE key != 'admin_password_hash'")
      .run();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('adds feeds.hide_globally with default 0 on fresh and upgraded databases', async () => {
    const { initializeDatabase, runVersionedMigrations } =
      await import('#lib/server/db/migrate.ts');
    const db = testDb.db;
    const now = Date.now();

    // Idempotent startup and migration re-runs
    db.prepare('DELETE FROM schema_migrations WHERE version = 237').run();
    initializeDatabase();
    runVersionedMigrations();
    initializeDatabase();

    const cols = db.prepare('PRAGMA table_info(feeds)').all() as Array<{
      name: string;
      dflt_value: string | null;
      notnull: number;
    }>;
    const hideGloballyCol = cols.find((c) => c.name === 'hide_globally');
    expect(hideGloballyCol).toBeDefined();
    expect(hideGloballyCol?.notnull).toBe(1);
    expect(hideGloballyCol?.dflt_value).toBe('0');

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('f-default', 'https://default.example/rss', 'Default Feed', now, now);

    const row = db
      .prepare('SELECT hide_globally FROM feeds WHERE id = ?')
      .get('f-default') as { hide_globally: number };
    expect(row.hide_globally).toBe(0);
  });

  it('validates and persists hide_globally in PATCH /api/feeds/[id]', async () => {
    const { PATCH, GET } =
      await import('../../routes/api/feeds/[id]/+server.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'feed-patch-hg',
      title: 'Noisy Feed',
      url: 'https://noisy.example/rss',
      category: 'News',
      now,
    });

    const patch = (body: unknown) =>
      PATCH({
        params: { id: feedId },
        locals: { sessionId: 'sess-test' },
        request: new Request(`http://localhost/api/feeds/${feedId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      } as unknown as Parameters<typeof PATCH>[0]);

    for (const badValue of ['true', 1, null, {}]) {
      const badRes = await patch({ hide_globally: badValue });
      expect(badRes.status).toBe(400);
    }

    const hideRes = await patch({ hide_globally: true });
    expect(hideRes.status).toBe(200);
    const hideBody = (await hideRes.json()) as {
      feed: { hide_globally: number; enabled: number };
    };
    expect(hideBody.feed.hide_globally).toBe(1);
    expect(hideBody.feed.enabled).toBe(1);

    const getRes = await GET({
      params: { id: feedId },
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof GET>[0]);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      feed: { hide_globally: number };
    };
    expect(getBody.feed.hide_globally).toBe(1);

    const showRes = await patch({ hide_globally: false });
    expect(showRes.status).toBe(200);
    const showBody = (await showRes.json()) as {
      feed: { hide_globally: number };
    };
    expect(showBody.feed.hide_globally).toBe(0);
  });

  it('continues polling enabled feeds with hide_globally = 1', async () => {
    const { pollFeeds } = await import('./poller');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, hide_globally, last_fetch_at, created_at, updated_at) VALUES (?, ?, ?, 1, 1, NULL, ?, ?)',
    ).run(
      'feed-hidden-poll',
      'https://hidden-poll.example/rss',
      'Hidden Active Feed',
      now,
      now,
    );

    const fetched: string[] = [];
    const spy = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        fetched.push(feedId);
        db.prepare('UPDATE feeds SET last_fetch_at = ? WHERE id = ?').run(
          Date.now(),
          feedId,
        );
        return { success: true, articlesFound: 1, articlesNew: 1 };
      });

    try {
      await pollFeeds();
      expect(fetched).toContain('feed-hidden-poll');
    } finally {
      spy.mockRestore();
    }
  });

  it('omits hide_globally feeds from unscoped global stream, /api/articles, unread totals, neighbors, digests, and offline sync while preserving scoped views and search', async () => {
    const { GET: getArticlesApi } =
      await import('../../routes/api/articles/+server.ts');
    const { GET: getOfflineArticlesApi } =
      await import('../../routes/api/offline/articles/+server.ts');
    const { getUnreadCounts } = await import('./article-state');
    const { getWeeklyDigestArticles } = await import('./digest');
    const { resolveStreamNeighbors } = await import('./reader-neighbors');
    const { searchArticles } = await import('./search');
    const db = testDb.db;
    const now = Date.now();

    const visibleFeed = insertTestFeed(db, {
      id: 'feed-visible',
      title: 'Visible Feed',
      url: 'https://visible.example/rss',
      category: 'Tech',
      now,
    });
    const hiddenFeed = insertTestFeed(db, {
      id: 'feed-hidden',
      title: 'Hidden Reference Feed',
      url: 'https://hidden.example/rss',
      category: 'Tech',
      now,
    });
    db.prepare('UPDATE feeds SET hide_globally = 1 WHERE id = ?').run(
      hiddenFeed,
    );

    insertTestArticle(db, {
      id: 'art-vis-1',
      feedId: visibleFeed,
      title: 'Visible Story One',
      summary: 'Visible summary one with unique keyword zephyr',
      content: 'Visible content one with zephyr details',
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      heuristicScore: 90,
      combinedScore: 90,
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'art-hid-1',
      feedId: hiddenFeed,
      title: 'Hidden Global Reference Story',
      summary: 'Reference summary with unique keyword zephyr',
      content: 'Reference content with zephyr details',
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      heuristicScore: 80,
      combinedScore: 80,
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'art-vis-2',
      feedId: visibleFeed,
      title: 'Visible Story Two',
      summary: 'Visible summary two',
      content: 'Visible content two',
      publishedAt: now - 30_000,
      fetchedAt: now - 30_000,
      heuristicScore: 70,
      combinedScore: 70,
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'art-hid-read',
      feedId: hiddenFeed,
      title: 'Hidden Read Story',
      summary: 'Read story from hidden feed',
      content: 'Read content from hidden feed',
      publishedAt: now - 40_000,
      fetchedAt: now - 40_000,
      heuristicScore: 60,
      combinedScore: 60,
      read: 1,
      now,
    });

    // 1. Unscoped /api/articles excludes hidden-globally feed
    const unscopedRes = await getArticlesApi({
      url: new URL('http://localhost/api/articles?sort=newest'),
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof getArticlesApi>[0]);
    expect(unscopedRes.status).toBe(200);
    const unscopedBody = (await unscopedRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(unscopedBody.articles.map((a) => a.id)).toEqual([
      'art-vis-1',
      'art-vis-2',
    ]);

    // Unscoped /api/articles?id=... also excludes hidden-globally feed
    const unscopedIdsRes = await getArticlesApi({
      url: new URL(
        'http://localhost/api/articles?id=art-vis-1&id=art-hid-1&sort=newest',
      ),
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof getArticlesApi>[0]);
    const unscopedIdsBody = (await unscopedIdsRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(unscopedIdsBody.articles.map((a) => a.id)).toEqual(['art-vis-1']);

    // 2. Category-scoped /api/articles INCLUDES hidden-globally feed
    const categoryRes = await getArticlesApi({
      url: new URL('http://localhost/api/articles?category=Tech&sort=newest'),
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof getArticlesApi>[0]);
    const categoryBody = (await categoryRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(categoryBody.articles.map((a) => a.id)).toEqual([
      'art-vis-1',
      'art-hid-1',
      'art-vis-2',
      'art-hid-read',
    ]);

    // 3. Individual feed-scoped /api/articles INCLUDES hidden-globally feed
    const feedRes = await getArticlesApi({
      url: new URL(
        `http://localhost/api/articles?feedId=${hiddenFeed}&sort=newest`,
      ),
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof getArticlesApi>[0]);
    const feedBody = (await feedRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(feedBody.articles.map((a) => a.id)).toEqual([
      'art-hid-1',
      'art-hid-read',
    ]);

    // 4. getUnreadCounts excludes hidden-globally from global totals, keeps per-feed row
    const unread = getUnreadCounts();
    expect(unread.totalUnread).toBe(2);
    expect(unread.visibleUnread).toBe(2);
    expect(unread.feeds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ feedId: visibleFeed, unread: 2 }),
        expect.objectContaining({ feedId: hiddenFeed, unread: 1 }),
      ]),
    );

    // 5. Unscoped reader neighbors skip hidden-globally feed (newest & ranked)
    const unscopedNewestNeighbors = resolveStreamNeighbors(
      db,
      { id: 'art-vis-1', feed_id: visibleFeed },
      '/?sort=newest',
    ).neighbors;
    expect(unscopedNewestNeighbors.next).toBe('art-vis-2');

    const unscopedRankedNeighbors = resolveStreamNeighbors(
      db,
      { id: 'art-vis-1', feed_id: visibleFeed },
      '/?sort=ranked',
    ).neighbors;
    expect(unscopedRankedNeighbors.next).toBe('art-vis-2');

    // Opening a hidden-globally article from unscoped stream has no unscoped neighbors
    const hiddenTargetNeighbors = resolveStreamNeighbors(
      db,
      { id: 'art-hid-1', feed_id: hiddenFeed },
      '/?sort=newest',
    ).neighbors;
    expect(hiddenTargetNeighbors).toEqual({ previous: null, next: null });

    // Category-scoped reader neighbors INCLUDE hidden-globally feed
    const categoryNeighbors = resolveStreamNeighbors(
      db,
      { id: 'art-vis-1', feed_id: visibleFeed },
      '/?category=Tech&sort=newest',
    ).neighbors;
    expect(categoryNeighbors.next).toBe('art-hid-1');

    // 6. Unscoped digest excludes hidden-globally feed; category & feed digests include it
    const extractDigestIds = (
      digest: Awaited<ReturnType<typeof getWeeklyDigestArticles>>,
    ) => [
      ...(digest.topStories ?? []).map((item) => item.article.id),
      ...(digest.missedStories ?? []).map((item) => item.article.id),
    ];

    const unscopedDigest = await getWeeklyDigestArticles({
      now,
      forceRefresh: true,
      windowDays: 7,
    });
    const unscopedDigestIds = extractDigestIds(unscopedDigest);
    expect(unscopedDigestIds).not.toContain('art-hid-1');
    expect(unscopedDigestIds).toContain('art-vis-1');

    const categoryDigest = await getWeeklyDigestArticles({
      now,
      forceRefresh: true,
      windowDays: 7,
      category: 'Tech',
    });
    const categoryDigestIds = extractDigestIds(categoryDigest);
    expect(categoryDigestIds).toContain('art-hid-1');

    const feedDigest = await getWeeklyDigestArticles({
      now,
      forceRefresh: true,
      windowDays: 7,
      feedId: hiddenFeed,
    });
    const feedDigestIds = extractDigestIds(feedDigest);
    expect(feedDigestIds).toContain('art-hid-1');

    // 7. Offline unread sync excludes hidden-globally feed
    const offlineRes = await getOfflineArticlesApi({
      url: new URL('http://localhost/api/offline/articles'),
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof getOfflineArticlesApi>[0]);
    expect(offlineRes.status).toBe(200);
    const offlineBody = (await offlineRes.json()) as {
      articles: Array<{ id: string }>;
    };
    const offlineIds = offlineBody.articles.map((a) => a.id);
    expect(offlineIds).toContain('art-vis-1');
    expect(offlineIds).toContain('art-vis-2');
    expect(offlineIds).not.toContain('art-hid-1');

    // 8. Search still returns active articles from hidden-globally feeds
    const searchResult = searchArticles({ query: 'zephyr' });
    expect(searchResult.articles.map((a) => a.id)).toEqual(
      expect.arrayContaining(['art-vis-1', 'art-hid-1']),
    );
    expect(searchResult.articles.map((a) => a.id)).not.toContain('art-vis-2');
  });
});
