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

describe('per-feed timed snooze (snoozed_until)', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-snooze-');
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

  it('adds nullable feeds.snoozed_until via migration 245 on fresh and upgraded databases', async () => {
    const { initializeDatabase, runVersionedMigrations } =
      await import('#lib/server/db/migrate.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare('DELETE FROM schema_migrations WHERE version = 245').run();
    initializeDatabase();
    runVersionedMigrations();
    initializeDatabase();

    const cols = db.prepare('PRAGMA table_info(feeds)').all() as Array<{
      name: string;
      type: string;
      dflt_value: string | null;
      notnull: number;
    }>;
    const snoozedCol = cols.find((c) => c.name === 'snoozed_until');
    expect(snoozedCol).toBeDefined();
    expect(snoozedCol?.notnull).toBe(0);
    expect(snoozedCol?.dflt_value).toBeNull();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('f-default', 'https://default.example/rss', 'Default Feed', now, now);

    const row = db
      .prepare('SELECT snoozed_until FROM feeds WHERE id = ?')
      .get('f-default') as { snoozed_until: number | null };
    expect(row.snoozed_until).toBeNull();
  });

  it('validates and persists snoozed_until in PATCH /api/feeds/[id] while keeping hide_globally independent', async () => {
    const { PATCH, GET } =
      await import('../../routes/api/feeds/[id]/+server.ts');
    const { GET: listFeeds } =
      await import('../../routes/api/feeds/+server.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'feed-patch-snooze',
      title: 'Burst Feed',
      url: 'https://burst.example/rss',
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

    // Invalid or past values must be rejected with HTTP 400
    for (const badValue of [
      'tomorrow',
      true,
      false,
      {},
      [],
      0,
      -1000,
      now - 60_000,
      now + 123.45,
      Number.MAX_SAFE_INTEGER,
    ]) {
      const badRes = await patch({ snoozed_until: badValue });
      expect(badRes.status).toBe(400);
    }

    // Set both hide_globally and snoozed_until
    const futureTs = Date.now() + 7 * 24 * 60 * 60 * 1000;
    const snoozeRes = await patch({
      hide_globally: true,
      snoozed_until: futureTs,
    });
    expect(snoozeRes.status).toBe(200);
    const snoozeBody = (await snoozeRes.json()) as {
      feed: {
        snoozed_until: number | null;
        hide_globally: number;
        enabled: number;
      };
    };
    expect(snoozeBody.feed.snoozed_until).toBe(futureTs);
    expect(snoozeBody.feed.hide_globally).toBe(1);
    expect(snoozeBody.feed.enabled).toBe(1);

    // GET /api/feeds/[id] and GET /api/feeds expose snoozed_until
    const getRes = await GET({
      params: { id: feedId },
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof GET>[0]);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      feed: { snoozed_until: number | null };
    };
    expect(getBody.feed.snoozed_until).toBe(futureTs);

    const listRes = await listFeeds({
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof listFeeds>[0]);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      feeds: Array<{ id: string; snoozed_until: number | null }>;
    };
    expect(listBody.feeds.find((f) => f.id === feedId)?.snoozed_until).toBe(
      futureTs,
    );

    // Unsnoozing clears snoozed_until without clearing hide_globally
    const unsnoozeRes = await patch({ snoozed_until: null });
    expect(unsnoozeRes.status).toBe(200);
    const unsnoozeBody = (await unsnoozeRes.json()) as {
      feed: { snoozed_until: number | null; hide_globally: number };
    };
    expect(unsnoozeBody.feed.snoozed_until).toBeNull();
    expect(unsnoozeBody.feed.hide_globally).toBe(1);
  });

  it('continues polling enabled feeds while snoozed', async () => {
    const { pollFeeds } = await import('./poller');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const db = testDb.db;
    const now = Date.now();
    const futureTs = now + 24 * 60 * 60 * 1000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, snoozed_until, last_fetch_at, created_at, updated_at) VALUES (?, ?, ?, 1, ?, NULL, ?, ?)',
    ).run(
      'feed-snoozed-poll',
      'https://snoozed-poll.example/rss',
      'Snoozed Active Feed',
      futureTs,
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
      expect(fetched).toContain('feed-snoozed-poll');
    } finally {
      spy.mockRestore();
    }
  });

  it('hides actively snoozed feeds from global views/totals, preserves scoped views, and resumes automatically on expiration', async () => {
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
    const futureTs = now + 24 * 60 * 60 * 1000;

    const visibleFeed = insertTestFeed(db, {
      id: 'feed-visible',
      title: 'Visible Feed',
      url: 'https://visible.example/rss',
      category: 'Tech',
      now,
    });
    const snoozedFeed = insertTestFeed(db, {
      id: 'feed-snoozed',
      title: 'Snoozed Burst Feed',
      url: 'https://snoozed.example/rss',
      category: 'Tech',
      now,
    });
    db.prepare('UPDATE feeds SET snoozed_until = ? WHERE id = ?').run(
      futureTs,
      snoozedFeed,
    );

    insertTestArticle(db, {
      id: 'art-vis-1',
      feedId: visibleFeed,
      title: 'Visible Story One',
      summary: 'Visible summary one with unique keyword solstice',
      content: 'Visible content one with solstice details',
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      heuristicScore: 90,
      combinedScore: 90,
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'art-snz-1',
      feedId: snoozedFeed,
      title: 'Snoozed Burst Story',
      summary: 'Snoozed summary with unique keyword solstice',
      content: 'Snoozed content with solstice details',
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

    // 1. Unscoped /api/articles excludes actively snoozed feed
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

    // 2. Category-scoped and direct feed-scoped /api/articles still include snoozed feed
    const categoryRes = await getArticlesApi({
      url: new URL('http://localhost/api/articles?category=Tech&sort=newest'),
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof getArticlesApi>[0]);
    const categoryBody = (await categoryRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(categoryBody.articles.map((a) => a.id)).toEqual([
      'art-vis-1',
      'art-snz-1',
      'art-vis-2',
    ]);

    const feedRes = await getArticlesApi({
      url: new URL(
        `http://localhost/api/articles?feedId=${snoozedFeed}&sort=newest`,
      ),
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof getArticlesApi>[0]);
    const feedBody = (await feedRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(feedBody.articles.map((a) => a.id)).toEqual(['art-snz-1']);

    // 3. getUnreadCounts excludes snoozed feed from global totals, keeps per-feed count
    const unread = getUnreadCounts();
    expect(unread.totalUnread).toBe(2);
    expect(unread.visibleUnread).toBe(2);
    expect(unread.feeds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ feedId: visibleFeed, unread: 2 }),
        expect.objectContaining({ feedId: snoozedFeed, unread: 1 }),
      ]),
    );

    // 4. Unscoped reader neighbors skip snoozed feed; category neighbors include it
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'art-vis-1', feed_id: visibleFeed },
        '/?sort=newest',
      ).neighbors.next,
    ).toBe('art-vis-2');
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'art-vis-1', feed_id: visibleFeed },
        '/?sort=ranked',
      ).neighbors.next,
    ).toBe('art-vis-2');
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'art-snz-1', feed_id: snoozedFeed },
        '/?sort=newest',
      ).neighbors,
    ).toEqual({ previous: null, next: null });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'art-vis-1', feed_id: visibleFeed },
        '/?category=Tech&sort=newest',
      ).neighbors.next,
    ).toBe('art-snz-1');

    // 5. Unscoped digest excludes snoozed feed; category/feed digests include it
    const extractDigestIds = (
      digest: Awaited<ReturnType<typeof getWeeklyDigestArticles>>,
    ) => [
      ...(digest.topStories ?? []).map((item) => item.article.id),
      ...(digest.missedStories ?? []).map((item) => item.article.id),
    ];

    const unscopedDigestIds = extractDigestIds(
      await getWeeklyDigestArticles({
        now,
        forceRefresh: true,
        windowDays: 7,
      }),
    );
    expect(unscopedDigestIds).not.toContain('art-snz-1');
    expect(unscopedDigestIds).toContain('art-vis-1');

    const categoryDigestIds = extractDigestIds(
      await getWeeklyDigestArticles({
        now,
        forceRefresh: true,
        windowDays: 7,
        category: 'Tech',
      }),
    );
    expect(categoryDigestIds).toContain('art-snz-1');

    // 6. Offline unread sync excludes actively snoozed feed
    const offlineRes = await getOfflineArticlesApi({
      url: new URL('http://localhost/api/offline/articles'),
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof getOfflineArticlesApi>[0]);
    const offlineBody = (await offlineRes.json()) as {
      articles: Array<{ id: string }>;
    };
    const offlineIds = offlineBody.articles.map((a) => a.id);
    expect(offlineIds).toContain('art-vis-1');
    expect(offlineIds).toContain('art-vis-2');
    expect(offlineIds).not.toContain('art-snz-1');

    // 7. Search still returns active articles from snoozed feeds
    const searchResult = searchArticles({ query: 'solstice' });
    expect(searchResult.articles.map((a) => a.id)).toEqual(
      expect.arrayContaining(['art-vis-1', 'art-snz-1']),
    );

    // 8. Automatic expiration: once snoozed_until <= now, feed resumes immediately without any background job
    db.prepare('UPDATE feeds SET snoozed_until = ? WHERE id = ?').run(
      now - 1_000,
      snoozedFeed,
    );

    const resumedArticlesRes = await getArticlesApi({
      url: new URL('http://localhost/api/articles?sort=newest'),
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof getArticlesApi>[0]);
    const resumedArticlesBody = (await resumedArticlesRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(resumedArticlesBody.articles.map((a) => a.id)).toEqual([
      'art-vis-1',
      'art-snz-1',
      'art-vis-2',
    ]);

    const resumedUnread = getUnreadCounts();
    expect(resumedUnread.totalUnread).toBe(3);
    expect(resumedUnread.visibleUnread).toBe(3);

    expect(
      resolveStreamNeighbors(
        db,
        { id: 'art-vis-1', feed_id: visibleFeed },
        '/?sort=newest',
      ).neighbors.next,
    ).toBe('art-snz-1');

    const resumedDigestIds = extractDigestIds(
      await getWeeklyDigestArticles({
        now,
        forceRefresh: true,
        windowDays: 7,
      }),
    );
    expect(resumedDigestIds).toContain('art-snz-1');

    const resumedOfflineRes = await getOfflineArticlesApi({
      url: new URL('http://localhost/api/offline/articles'),
      locals: { sessionId: 'sess-test' },
    } as unknown as Parameters<typeof getOfflineArticlesApi>[0]);
    const resumedOfflineBody = (await resumedOfflineRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(resumedOfflineBody.articles.map((a) => a.id)).toContain('art-snz-1');
  });

  it('includes active snoozed feeds in OPML active export and omits ephemeral snoozed_until attributes', async () => {
    const { exportOpml } = await import('./opml');
    const db = testDb.db;
    const now = Date.now();
    const futureTs = now + 7 * 24 * 60 * 60 * 1000;

    const feedId = insertTestFeed(db, {
      id: 'feed-opml-snoozed',
      title: 'Snoozed Export Feed',
      url: 'https://snoozed-export.example/rss',
      category: 'Tech',
      now,
    });
    db.prepare('UPDATE feeds SET snoozed_until = ? WHERE id = ?').run(
      futureTs,
      feedId,
    );

    const opml = exportOpml({ status: 'active' });
    expect(opml).toContain('https://snoozed-export.example/rss');
    expect(opml).not.toContain('snoozed_until');
    expect(opml).not.toContain('fmmSnoozedUntil');
  });
});
