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
import {
  DEFAULT_OFFLINE_LIMITS,
  type OfflineArticle,
} from '#lib/offline/types.ts';

const memory = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>();
  const meta = new Map<string, string | number>();
  const keyFor = (_store: string, record: unknown) => {
    const value = record as { key?: string; id?: string };
    return value.key ?? value.id ?? '';
  };

  for (const name of ['articles', 'digests', 'outbox']) {
    stores.set(name, new Map());
  }

  return {
    stores,
    meta,
    reset() {
      for (const records of stores.values()) records.clear();
      meta.clear();
    },
    normalizeOfflineScope: (scope: string) => scope.trim(),
    scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
    async getAllRecords(name: string) {
      return [...(stores.get(name)?.values() ?? [])];
    },
    async getMetaValue(key: string) {
      return meta.get(key);
    },
    async getMetaValues(keys: readonly string[]) {
      return new Map(keys.map((key) => [key, meta.get(key)]));
    },
    async putMetaValue(key: string, value: string | number) {
      meta.set(key, value);
    },
    async putMetaValues(
      entries: ReadonlyArray<readonly [string, string | number]>,
    ) {
      for (const [key, value] of entries) meta.set(key, value);
    },
    async updateMetaValues<T>(
      readKeys: readonly string[],
      compute: (values: ReadonlyMap<string, string | number | undefined>) => {
        writes?: ReadonlyArray<readonly [string, string | number]>;
        result: T;
      },
    ) {
      const snapshot = new Map(readKeys.map((key) => [key, meta.get(key)]));
      const { writes, result } = compute(snapshot);
      if (writes) {
        for (const [key, value] of writes) meta.set(key, value);
      }
      return result;
    },
    async clearOfflineStores() {
      for (const records of stores.values()) records.clear();
      meta.clear();
    },
    async putRecords(name: string, records: unknown[]) {
      const store = stores.get(name)!;
      for (const record of records) store.set(keyFor(name, record), record);
    },
    async replaceRecords(name: string, records: unknown[], removed: string[]) {
      const store = stores.get(name)!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(name, record), record);
    },
    async commitOutboxBatch(
      records: unknown[],
      removed: string[],
      sequenceKey: string,
      nextSequence: number,
    ) {
      const store = stores.get('outbox')!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor('outbox', record), record);
      meta.set(sequenceKey, nextSequence);
    },
  };
});

vi.mock('#lib/offline/db.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/db.ts')>();
  return Object.assign(memory, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});
vi.mock('../../../lib/offline/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/db.ts')>();
  return Object.assign(memory, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});
import { GET, POST } from './+server';

describe('/api/offline/articles', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-offline-articles-');
  });

  beforeEach(() => {
    memory.reset();
    testDb.reset();
    testDb.db
      .prepare("DELETE FROM app_settings WHERE key != 'admin_password_hash'")
      .run();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('includes categories, feed_category, feed_enabled, rejected, and authoritative hide_on_open metadata in offline snapshots', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    db.prepare(
      'INSERT INTO feeds (id, url, site_url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-1',
      'https://example.com/rss.xml',
      'https://example.com',
      'Example Engineering',
      'Systems',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, author, summary, content, categories,
        published_at, fetched_at, created_at, updated_at, read, saved, hidden, rejected, thumbs_down
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'unread-1',
      'feed-1',
      'guid-unread-1',
      'https://example.com/unread-1',
      'Unread Systems Article',
      'Ada',
      'Short summary',
      '<p>Body</p>',
      '["distributed","consensus"]',
      now - 1000,
      now,
      now,
      now,
      0,
      0,
      0,
      0,
      0,
    );

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, author, summary, content, categories,
        published_at, fetched_at, created_at, updated_at, read, saved, hidden, rejected, thumbs_down
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'saved-rejected-1',
      'feed-1',
      'guid-saved-1',
      'https://example.com/saved-1',
      'Saved Bookmark With Metadata',
      'Grace',
      'Saved summary',
      '<p>Saved body</p>',
      '["compilers"]',
      now - 2000,
      now,
      now,
      now,
      1,
      1,
      1,
      1,
      0,
    );

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, author, summary, content, categories,
        published_at, fetched_at, created_at, updated_at, read, saved, hidden, rejected, thumbs_down
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'saved-hide-on-open-1',
      'feed-1',
      'guid-saved-hoo-1',
      'https://example.com/saved-hoo-1',
      'Saved Auto-Hidden Read Story',
      'Barbara',
      'Opened while saved',
      '<p>Saved opened body</p>',
      '["systems"]',
      now - 3000,
      now,
      now,
      now,
      0,
      0,
      0,
      0,
      0,
    );
    recordInteraction('saved-hide-on-open-1', 'open');
    applyArticleState({
      articleIds: ['saved-hide-on-open-1'],
      action: 'save',
    });

    const response = await GET({
      locals: { sessionId: 'sess-1' },
    } as unknown as Parameters<typeof GET>[0]);

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      articles: Array<Record<string, unknown>>;
      savedArticles: Array<Record<string, unknown>>;
      historyArticles: Array<Record<string, unknown>>;
    };

    expect(payload.articles).toHaveLength(1);
    expect(payload.articles[0]).toMatchObject({
      id: 'unread-1',
      categories: '["distributed","consensus"]',
      feed_category: 'Systems',
      rejected: 0,
      hide_on_open: 0,
    });

    expect(payload.savedArticles).toHaveLength(2);
    expect(
      payload.savedArticles.find((item) => item.id === 'saved-rejected-1'),
    ).toMatchObject({
      id: 'saved-rejected-1',
      categories: '["compilers"]',
      feed_category: 'Systems',
      rejected: 1,
      hide_on_open: 0,
    });
    expect(
      payload.savedArticles.find((item) => item.id === 'saved-hide-on-open-1'),
    ).toMatchObject({
      id: 'saved-hide-on-open-1',
      read: 1,
      saved: 1,
      hidden: 1,
      hide_on_open: 1,
    });
    expect(payload.historyArticles.map((item) => item.id)).toEqual([
      'saved-hide-on-open-1',
    ]);
  });

  it('projects feed_category in /api/offline/articles, ranking queries, and /saved load with positive snapshotAt', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { queryGlobalArticlePage } = await import('#lib/server/ranking.ts');
    const { GET: getArticles } = await import('../../articles/+server');
    const { GET } = await import('./+server');
    const { load: loadSaved } = await import('../../../saved/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'f-tech',
      'https://example.com/tech.xml',
      'Tech Feed',
      'Tech',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'f-science',
      'https://example.com/science.xml',
      'Science Feed',
      'Science',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, saved, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 0, 80, ?, ?, ?, ?)`,
    ).run(
      'unread-tech',
      'f-tech',
      'https://example.com/tech/1',
      'Unread Tech',
      now - 1000,
      now - 1000,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, saved, saved_at, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, ?, 70, ?, ?, ?, ?)`,
    ).run(
      'saved-science',
      'f-science',
      'https://example.com/science/1',
      'Saved Science',
      now,
      now - 2000,
      now - 2000,
      now,
      now,
    );

    const snapshotRes = await GET({
      locals: { sessionId: 'sess-1' },
    } as never);
    const snapshot = (await snapshotRes.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
    };
    expect(snapshot.articles).toMatchObject([
      { id: 'unread-tech', feed_category: 'Tech' },
    ]);
    expect(snapshot.savedArticles).toMatchObject([
      { id: 'saved-science', feed_category: 'Science' },
    ]);

    const { articles: ranked } = queryGlobalArticlePage<{
      id: string;
      feed_category?: string | null;
    }>(db, {
      snapshotAt: now,
      limit: 10,
    });
    expect(
      ranked.map((row) => ({ id: row.id, feed_category: row.feed_category })),
    ).toEqual([
      { id: 'unread-tech', feed_category: 'Tech' },
      { id: 'saved-science', feed_category: 'Science' },
    ]);

    const savedPage = (await loadSaved({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as never)) as {
      articles: OfflineArticle[];
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      snapshotAt: number;
    };
    expect(savedPage.snapshotAt).toBeGreaterThan(0);
    expect(savedPage.page).toBe(1);
    expect(savedPage.totalPages).toBe(1);
    expect(savedPage.totalArticles).toBe(1);
    expect(savedPage.initialHasMore).toBe(false);
    expect(savedPage.articles).toMatchObject([
      { id: 'saved-science', feed_id: 'f-science', feed_category: 'Science' },
    ]);

    const savedApiPageRes = await getArticles({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        `http://localhost/api/articles?saved=1&page=1&limit=25&snapshotAt=${savedPage.snapshotAt}`,
      ),
    } as never);
    const savedApiPage = (await savedApiPageRes.json()) as {
      articles: OfflineArticle[];
    };
    expect(savedApiPage.articles).toMatchObject([
      { id: 'saved-science', feed_id: 'f-science', feed_category: 'Science' },
    ]);

    const savedApiByIdRes = await getArticles({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/articles?saved=1&id=saved-science'),
    } as never);
    const savedApiById = (await savedApiByIdRes.json()) as {
      articles: OfflineArticle[];
    };
    expect(savedApiById.articles).toMatchObject([
      { id: 'saved-science', feed_id: 'f-science', feed_category: 'Science' },
    ]);

    db.prepare('UPDATE articles SET saved = 0 WHERE id = ?').run(
      'saved-science',
    );
    const emptySavedPage = (await loadSaved({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as never)) as {
      articles: OfflineArticle[];
      snapshotAt: number;
    };
    expect(emptySavedPage.snapshotAt).toBeGreaterThan(0);
    expect(emptySavedPage.articles).toEqual([]);
  });

  it('preserves feed_category and cached bookmarks across paginated /saved pages and synthetic fallback loads', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { GET: getArticles } = await import('../../articles/+server');
    const { load: loadSaved } = await import('../../../saved/+page.server');
    const db = getDb();
    const baseTime = Date.now() - 60_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'f-tech',
      'https://example.com/tech.xml',
      'Tech Feed',
      'Tech',
      baseTime,
      baseTime,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
    ).run(
      'f-design',
      'https://example.com/design.xml',
      'Design Feed',
      'Design',
      baseTime,
      baseTime,
    );

    const insertSaved = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, saved, saved_at, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?)`,
    );
    for (let i = 1; i <= 30; i += 1) {
      const id = `bm-${String(i).padStart(2, '0')}`;
      const savedAt = baseTime + i * 1_000;
      insertSaved.run(
        id,
        i % 2 === 0 ? 'f-tech' : 'f-design',
        `https://example.com/bm/${id}`,
        `Bookmark ${i}`,
        savedAt,
        baseTime,
        baseTime,
        baseTime,
        savedAt,
      );
    }

    const page1 = (await loadSaved({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as never)) as {
      articles: OfflineArticle[];
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      snapshotAt: number;
    };
    expect(page1.page).toBe(1);
    expect(page1.totalPages).toBe(2);
    expect(page1.totalArticles).toBe(30);
    expect(page1.initialHasMore).toBe(true);
    expect(page1.articles).toHaveLength(25);
    expect(page1.articles[0]).toMatchObject({
      id: 'bm-30',
      feed_id: 'f-tech',
      feed_category: 'Tech',
    });
    expect(page1.articles[1]).toMatchObject({
      id: 'bm-29',
      feed_id: 'f-design',
      feed_category: 'Design',
    });

    const page2Url = new URL('http://localhost/api/articles');
    page2Url.searchParams.set('saved', '1');
    page2Url.searchParams.set('page', '2');
    page2Url.searchParams.set('offset', '25');
    page2Url.searchParams.set('limit', '25');
    page2Url.searchParams.set('snapshotAt', String(page1.snapshotAt));
    page2Url.searchParams.set(
      'excludeIds',
      page1.articles.map((a) => a.id).join(','),
    );
    const page2Res = await getArticles({
      locals: { sessionId: 'sess-1' },
      url: page2Url,
    } as never);
    const page2 = (await page2Res.json()) as {
      articles: OfflineArticle[];
    };
    expect(page2.articles).toHaveLength(5);
    expect(
      page2.articles.map((a) => ({ id: a.id, category: a.feed_category })),
    ).toEqual([
      { id: 'bm-05', category: 'Design' },
      { id: 'bm-04', category: 'Tech' },
      { id: 'bm-03', category: 'Design' },
      { id: 'bm-02', category: 'Tech' },
      { id: 'bm-01', category: 'Design' },
    ]);
  });

  it('rejects unauthenticated requests with 401', async () => {
    const { GET, POST } = await import('./+server');
    await expect(
      GET({ locals: { sessionId: null } } as never),
    ).rejects.toMatchObject({ status: 401 });
    await expect(GET({ locals: {} } as never)).rejects.toMatchObject({
      status: 401,
    });
    await expect(
      POST({
        locals: {},
        request: new Request('http://localhost/api/offline/articles', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: ['x'] }),
        }),
      } as never),
    ).rejects.toMatchObject({
      status: 401,
    });
  });

  it('hydrates cached digests and bounded read-unsaved briefing stories after restore without calling AI', async () => {
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { getCachedArticles, getCachedDigests, refreshOfflineArticleBodies } =
      await import('#lib/offline/store.ts');
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();

    try {
      const feedId = insertTestFeed(db, {
        id: 'restore-feed',
        title: 'Restored Feed',
        now,
      });

      // Read-unsaved story featured in the briefing with oversized >30,000-char body
      insertTestArticle(db, {
        id: 'briefing-read-oversized',
        feedId,
        title: 'Read Briefing Story',
        summary: 'Stored summary for offline reading.',
        content: 'x'.repeat(30_500),
        heuristicScore: 95,
        read: 1,
        saved: 0,
        publishedAt: now - 3_600_000,
        fetchedAt: now - 3_600_000,
        now,
      });
      db.prepare('UPDATE articles SET author = ? WHERE id = ?').run(
        'Ada Lovelace',
        'briefing-read-oversized',
      );

      // Seed 155 unread articles to verify total `articles` stays capped at DEFAULT_OFFLINE_LIMITS.articles (150)
      for (let i = 1; i <= 155; i += 1) {
        insertTestArticle(db, {
          id: `unread-${i}`,
          feedId,
          title: `Unread Story ${i}`,
          summary: `Unread summary ${i}`,
          content: `<p>Body ${i}</p>`,
          heuristicScore: 50,
          read: 0,
          saved: 0,
          publishedAt: now - i * 1_000,
          fetchedAt: now - i * 1_000,
          now,
        });
      }

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now);
      await getWeeklyDigestArticles({ now, windowDays: 7 });

      // Simulate restored DB with AI enabled; offline sync must NOT call AI
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now);
      aiSpy.mockClear();

      const res = await GET({ locals: { sessionId: 'sess' } } as never);
      expect(res.status).toBe(200);
      expect(aiSpy).not.toHaveBeenCalled();

      const payload = (await res.clone().json()) as {
        articles: Array<{
          id: string;
          author?: string | null;
          summary?: string | null;
          content?: string | null;
        }>;
        savedArticles: unknown[];
        digests: Array<{ id: string }>;
      };

      expect(payload.articles.length).toBeLessThanOrEqual(
        DEFAULT_OFFLINE_LIMITS.articles,
      );
      expect(payload.digests.map((d) => d.id)).toContain('briefing-7');

      const readBriefingItem = payload.articles.find(
        (item) => item.id === 'briefing-read-oversized',
      );
      expect(readBriefingItem).toMatchObject({
        id: 'briefing-read-oversized',
        author: 'Ada Lovelace',
        summary: 'Stored summary for offline reading.',
        content: null,
      });

      const ok = await refreshOfflineArticleBodies('reader', async () =>
        res.clone(),
      );
      expect(ok).toBe(true);
      expect(aiSpy).not.toHaveBeenCalled();

      const cachedDigests = await getCachedDigests('reader');
      expect(cachedDigests.map((d) => d.id)).toEqual(['briefing-7']);

      const cachedArticles = await getCachedArticles('reader');
      expect(
        cachedArticles.find((a) => a.id === 'briefing-read-oversized'),
      ).toMatchObject({
        id: 'briefing-read-oversized',
        author: 'Ada Lovelace',
        summary: 'Stored summary for offline reading.',
      });
    } finally {
      aiSpy.mockRestore();
    }
  });

  it('preserves cached issue story IDs and order during offline hydration after visibility/score changes and later arrivals, matching #217 snapshot hydration', async () => {
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const { getWeeklyDigestArticles, projectDigestResponse } =
      await import('#lib/server/digest.ts');
    const { getCachedArticles, getCachedDigests, refreshOfflineArticleBodies } =
      await import('#lib/offline/store.ts');
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();

    try {
      const primaryFeed = insertTestFeed(db, {
        id: 'snap-primary',
        title: 'Primary Feed',
        now,
      });
      const pausedLaterFeed = insertTestFeed(db, {
        id: 'snap-paused-later',
        title: 'Paused Later Feed',
        now,
      });

      const nouns = [
        'reactor',
        'compiler',
        'satellite',
        'turbine',
        'ledger',
        'harbor',
        'corridor',
        'foundry',
        'beacon',
        'archive',
      ];
      const verbs = [
        'launches',
        'audits',
        'revises',
        'benchmarks',
        'expands',
        'stabilizes',
        'migrates',
      ];

      // Seed 65 distinct stories (> 60 bounded limit) in descending score order at generation time
      for (let idx = 1; idx <= 65; idx += 1) {
        const id =
          idx === 1
            ? 'orig-lead'
            : idx === 2
              ? 'orig-second-paused-feed'
              : idx === 3
                ? 'orig-third-aged'
                : idx === 4
                  ? 'orig-fourth-cleared-rejected'
                  : `orig-${String(idx).padStart(2, '0')}`;
        const feedId = idx === 2 ? pausedLaterFeed : primaryFeed;
        const noun = nouns[(idx - 1) % nouns.length];
        const verb = verbs[Math.floor((idx - 1) / nouns.length) % verbs.length];
        const publishedAt = now - idx * 3_600_000;
        const score = 100 - idx;
        insertTestArticle(db, {
          id,
          feedId,
          title: `Distinct ${noun} ${verb} report ${idx}`,
          summary: `Summary for ${id} at generation time.`,
          heuristicScore: score,
          publishedAt,
          fetchedAt: publishedAt,
          now,
        });
      }

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now);
      const generatedIssue = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
      });
      const generatedIds = generatedIssue.allArticles.map((a) => a.id);
      expect(generatedIds).toHaveLength(65);
      expect(generatedIds.slice(0, 4)).toEqual([
        'orig-lead',
        'orig-second-paused-feed',
        'orig-third-aged',
        'orig-fourth-cleared-rejected',
      ]);
      const expectedTopSignalIds = generatedIssue.briefing.topSignal.map(
        (s) => s.article.id,
      );
      const expectedWorthIds = generatedIssue.briefing.worthYourTime.map(
        (s) => s.article.id,
      );
      const expectedChangedIds = generatedIssue.briefing.whatChanged.map(
        (s) => s.article.id,
      );

      // Mutate visibility & scores on original stories AND insert newer higher-ranked arrivals without regenerating the cached issue:
      // - orig-lead: explicitly hidden + read + saved, AND heuristic_score dropped to 1 (filtered out on read until unhidden!)
      // - pausedLaterFeed: disabled (enabled = 0) and orig-second-paused-feed boosted to score 999 (filtered out while feed is paused!)
      // - orig-third-aged: published_at pushed to 20 days ago + thumbs_down + score dropped to 2 (filtered out while disliked!)
      // - orig-fourth-cleared-rejected: rejected = 1 + cleared_at set + thumbs_up = 1 (filtered out!)
      // - orig-05: aged to 20 days ago + read + saved + pure hide_on_open + score dropped to 1 (stays eligible at index 0 in snapshot order!)
      // - late-arrival-unprompted: inserted with score 999 inside the live 7-day window (never admitted into snapshot!)
      db.prepare(
        'UPDATE articles SET read = 1, saved = 1, hidden = 1, heuristic_score = 1, combined_score = 1 WHERE id = ?',
      ).run('orig-lead');
      db.prepare(
        "INSERT INTO user_interactions (id, article_id, interaction_type, timestamp) VALUES ('ui-hide', 'orig-lead', 'hide', ?), ('ui-down', 'orig-third-aged', 'thumbs_down', ?)",
      ).run(now + 1_000, now + 1_000);
      db.prepare(
        'UPDATE articles SET published_at = ?, fetched_at = ?, read = 1, saved = 1, hidden = 1, heuristic_score = 1, combined_score = 1 WHERE id = ?',
      ).run(now - 20 * 86_400_000, now - 20 * 86_400_000, 'orig-05');
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES ('ui-open-05', 'orig-05', 'hide', ?, '{"auto":1,"reason":"hide_on_open"}')`,
      ).run(now + 1_100);
      db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
        pausedLaterFeed,
      );
      db.prepare(
        'UPDATE articles SET heuristic_score = 999, combined_score = 999 WHERE id = ?',
      ).run('orig-second-paused-feed');
      db.prepare(
        'UPDATE articles SET published_at = ?, fetched_at = ?, thumbs_down = 1, heuristic_score = 2, combined_score = 2 WHERE id = ?',
      ).run(now - 20 * 86_400_000, now - 20 * 86_400_000, 'orig-third-aged');
      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, created_at)
         VALUES ('am-third', 'orig-third-aged', 'Ready AI recovery summary.', 'ready', ?)`,
      ).run(now + 1_200);
      db.prepare(
        'UPDATE articles SET rejected = 1, cleared_at = ?, thumbs_up = 1 WHERE id = ?',
      ).run(now + 1_500, 'orig-fourth-cleared-rejected');
      insertTestArticle(db, {
        id: 'late-arrival-unprompted',
        feedId: primaryFeed,
        title: 'Unprompted Later Arrival',
        summary: 'Arrived after the cached issue was generated.',
        heuristicScore: 999,
        publishedAt: now - 60_000,
        fetchedAt: now - 60_000,
        now: now + 2_000,
      });

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now + 2_000);
      aiSpy.mockClear();

      const res = await GET({ locals: { sessionId: 'sess' } } as never);
      expect(res.status).toBe(200);
      expect(aiSpy).not.toHaveBeenCalled();

      const serverBody = (await res.clone().json()) as {
        recoveryArticles: Array<{
          id: string;
          summary?: string | null;
          hide_reason?: string | null;
          state_changed_at?: number | null;
        }>;
        digests: Array<{
          id: string;
          payload: {
            signature: string;
            totalArticles: number;
            briefing: {
              topSignal: Array<{ article: { id: string } }>;
              worthYourTime: Array<{ article: { id: string } }>;
              whatChanged: Array<{ article: { id: string } }>;
            };
            allArticles: Array<{ id: string }>;
          };
        }>;
      };
      expect(
        serverBody.recoveryArticles.find((a) => a.id === 'orig-third-aged'),
      ).toMatchObject({
        id: 'orig-third-aged',
        summary: 'Ready AI recovery summary.',
        hide_reason: 'rejected',
      });
      const serverHydrated = serverBody.digests.find(
        (d) => d.id === 'briefing-7',
      )!.payload;

      const excludedSnapshotIds = new Set([
        'orig-lead',
        'orig-second-paused-feed',
        'orig-third-aged',
        'orig-fourth-cleared-rejected',
      ]);
      const eligibleGeneratedIds = generatedIds.filter(
        (id) => !excludedSnapshotIds.has(id),
      );
      expect(eligibleGeneratedIds).toHaveLength(61);
      const filteredTopSignalIds = expectedTopSignalIds.filter(
        (id) => !excludedSnapshotIds.has(id),
      );
      const filteredWorthIds = expectedWorthIds.filter(
        (id) => !excludedSnapshotIds.has(id),
      );
      const filteredChangedIds = expectedChangedIds.filter(
        (id) => !excludedSnapshotIds.has(id),
      );

      // Verify shared #217 ?signature= snapshot hydration filters ineligible stories while keeping snapshot order,
      // while GET /api/offline/articles pre-bounds allArticles to the retained offline slice (first 60 + referenced IDs)
      const historicalSnapshot = projectDigestResponse(
        await getWeeklyDigestArticles({
          now: now + 3_000,
          signature: generatedIssue.signature,
        }),
      );
      expect(aiSpy).not.toHaveBeenCalled();
      expect(serverHydrated.totalArticles).toBe(61);
      expect(serverHydrated.allArticles.map((a) => a.id)).toEqual(
        eligibleGeneratedIds.slice(0, 60),
      );
      expect(historicalSnapshot.allArticles.map((a) => a.id)).toEqual(
        eligibleGeneratedIds,
      );
      expect(
        serverHydrated.briefing.topSignal.map((s) => s.article.id),
      ).toEqual(filteredTopSignalIds);
      expect(
        historicalSnapshot.briefing.topSignal.map((s) => s.article.id),
      ).toEqual(filteredTopSignalIds);
      expect(
        serverHydrated.briefing.worthYourTime.map((s) => s.article.id),
      ).toEqual(filteredWorthIds);
      expect(
        historicalSnapshot.briefing.worthYourTime.map((s) => s.article.id),
      ).toEqual(filteredWorthIds);
      expect(
        serverHydrated.briefing.whatChanged.map((s) => s.article.id),
      ).toEqual(filteredChangedIds);
      expect(
        historicalSnapshot.briefing.whatChanged.map((s) => s.article.id),
      ).toEqual(filteredChangedIds);

      const ok = await refreshOfflineArticleBodies('reader', async () =>
        res.clone(),
      );
      expect(ok).toBe(true);

      const [hydratedDigest] = await getCachedDigests('reader');
      const payload = hydratedDigest.payload as {
        signature: string;
        totalArticles: number;
        briefing: {
          topSignal: Array<{ article: { id: string } }>;
          worthYourTime: Array<{ article: { id: string } }>;
          whatChanged: Array<{ article: { id: string } }>;
        };
        allArticles: Array<{
          id: string;
          read: number;
          saved: number;
          hidden: number;
          thumbs_up?: number;
          thumbs_down?: number;
        }>;
      };

      expect(payload.signature).toBe(generatedIssue.signature);
      expect(payload.totalArticles).toBe(61);
      // Bounded IndexedDB cache retains the first 60 eligible generatedIds in generation order (excluding paused/cleared/disliked/manual-hidden and never inserting late-arrival-unprompted!)
      expect(payload.allArticles.map((a) => a.id)).toEqual(
        eligibleGeneratedIds.slice(0, 60),
      );
      expect(payload.briefing.topSignal.map((s) => s.article.id)).toEqual(
        filteredTopSignalIds,
      );
      expect(payload.briefing.worthYourTime.map((s) => s.article.id)).toEqual(
        filteredWorthIds,
      );
      expect(payload.briefing.whatChanged.map((s) => s.article.id)).toEqual(
        filteredChangedIds,
      );
      expect(payload.allArticles[0]).toMatchObject({
        id: 'orig-05',
        read: 1,
        saved: 1,
        hidden: 1,
      });
      for (const excludedId of excludedSnapshotIds) {
        expect(payload.allArticles.map((a) => a.id)).not.toContain(excludedId);
      }

      const cachedAfterHydration = await getCachedArticles('reader');
      expect(
        cachedAfterHydration.find((a) => a.id === 'orig-third-aged'),
      ).toMatchObject({
        id: 'orig-third-aged',
        summary: 'Ready AI recovery summary.',
        thumbs_down: true,
        hide_reason: 'rejected',
      });

      // Regenerate a newer live 7d issue (including late-arrival-unprompted and excluding hidden/paused/aged stories),
      // then run offline restore again: both the live 7d slot AND the superseded #154 historical snapshot (generatedIssue.signature)
      // must be hydrated offline without AI calls, preserving generatedIssue's exact saved-story membership and order!
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now + 4_000);
      const newerLiveIssue = await getWeeklyDigestArticles({
        now: now + 4_000,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(newerLiveIssue.signature).not.toBe(generatedIssue.signature);
      expect(newerLiveIssue.allArticles[0]?.id).toBe('late-arrival-unprompted');

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now + 5_000);
      aiSpy.mockClear();

      const secondRes = await GET({ locals: { sessionId: 'sess' } } as never);
      expect(secondRes.status).toBe(200);
      expect(aiSpy).not.toHaveBeenCalled();

      memory.reset();
      const secondOk = await refreshOfflineArticleBodies('reader', async () =>
        secondRes.clone(),
      );
      expect(secondOk).toBe(true);
      expect(aiSpy).not.toHaveBeenCalled();

      const { selectCachedBriefing } = await import('#lib/client/digest.ts');
      const restoredDigests = await getCachedDigests('reader');
      const liveOffline = selectCachedBriefing(restoredDigests, { days: 7 });
      expect(
        (liveOffline?.payload as { signature?: string; isHistorical?: boolean })
          ?.signature,
      ).toBe(newerLiveIssue.signature);
      expect(
        (liveOffline?.payload as { isHistorical?: boolean })?.isHistorical,
      ).toBe(false);

      const snapshotOffline = selectCachedBriefing(restoredDigests, {
        days: 7,
        signature: generatedIssue.signature,
      });
      expect(snapshotOffline).toBeDefined();
      const snapshotPayload = snapshotOffline!.payload as {
        signature: string;
        isHistorical: boolean;
        allArticles: Array<{ id: string; read: number; saved: number }>;
      };
      expect(snapshotPayload.signature).toBe(generatedIssue.signature);
      expect(snapshotPayload.isHistorical).toBe(true);
      expect(snapshotPayload.allArticles.map((a) => a.id)).toEqual(
        eligibleGeneratedIds.slice(0, 60),
      );
      expect(snapshotPayload.allArticles[0]).toMatchObject({
        id: 'orig-05',
        read: 1,
        saved: 1,
      });

      // Restoring orig-lead and re-enabling pausedLaterFeed recovers them in exact original snapshot order
      db.prepare('UPDATE articles SET hidden = 0 WHERE id = ?').run(
        'orig-lead',
      );
      db.prepare('UPDATE feeds SET enabled = 1 WHERE id = ?').run(
        pausedLaterFeed,
      );
      const recoveredSnapshot = await getWeeklyDigestArticles({
        now: now + 6_000,
        signature: generatedIssue.signature,
      });
      expect(
        recoveredSnapshot.allArticles.slice(0, 3).map((a) => a.id),
      ).toEqual(['orig-lead', 'orig-second-paused-feed', 'orig-05']);
    } finally {
      aiSpy.mockRestore();
    }
  });

  it('hydrates a bounded 100-item recovery slice with full hide_reason and rejected fidelity across recoveryArticles and savedArticles', async () => {
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();

    const insertFeed = db.prepare(
      `INSERT INTO feeds (id, url, title, site_url, category, open_mode, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'reader', ?, ?, ?)`,
    );
    insertFeed.run(
      'feed-active',
      'https://active.example/rss.xml',
      'Active Systems',
      'https://active.example',
      'Systems',
      1,
      now,
      now,
    );
    insertFeed.run(
      'feed-paused',
      'https://paused.example/rss.xml',
      'Paused Digest',
      'https://paused.example',
      'Digest',
      0,
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, categories, published_at, fetched_at,
         read, saved, saved_at, hidden, hidden_at,
         rejected, thumbs_down, rejected_at, cleared_at,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    );

    // Saved items: visible, preference_model hidden, legacy thumbs_down=1/rejected=0, standalone rejected=1/thumbs_down=0, and hide_on_open
    insertArticle.run(
      'saved-visible',
      'feed-active',
      'https://active.example/saved-visible',
      'Saved Visible Story',
      '["Systems"]',
      now - 500,
      now - 500,
      0,
      1,
      now - 100,
      0,
      null,
      0,
      0,
      null,
      null,
      now,
      now,
    );
    insertArticle.run(
      'saved-pref-hidden',
      'feed-active',
      'https://active.example/saved-pref',
      'Saved Auto-Hidden Story',
      '["Systems"]',
      now - 600,
      now - 600,
      0,
      1,
      now - 200,
      1,
      now - 250,
      0,
      0,
      null,
      null,
      now,
      now,
    );
    insertInteraction.run(
      'int-saved-pref',
      'saved-pref-hidden',
      'hide',
      now - 250,
      '{"auto":true,"reason":"preference_model"}',
    );

    insertArticle.run(
      'saved-legacy-thumbs-down',
      'feed-active',
      'https://active.example/saved-legacy-td',
      'Saved Legacy Thumbs Down',
      '["Systems"]',
      now - 700,
      now - 700,
      1,
      1,
      now - 300,
      1,
      now - 350,
      0,
      1,
      now - 350,
      null,
      now,
      now,
    );

    insertArticle.run(
      'saved-standalone-rejected',
      'feed-paused',
      'https://paused.example/saved-rejected',
      'Saved Standalone Rejected',
      '["Digest"]',
      now - 800,
      now - 800,
      0,
      1,
      now - 400,
      0,
      null,
      1,
      0,
      now - 450,
      null,
      now,
      now,
    );

    // Cleared hidden item must be excluded from recoveryArticles
    insertArticle.run(
      'cleared-hidden',
      'feed-active',
      'https://active.example/cleared-hidden',
      'Cleared Hidden Story',
      '["Systems"]',
      now - 900,
      now - 900,
      0,
      0,
      null,
      1,
      now - 10,
      0,
      0,
      null,
      now - 5,
      now,
      now,
    );

    // Seed 60 newer hide_on_open items + 80 older actionable items (total 140 non-saved recovery items)
    // Actionable items must take priority in the 100-item bounded slice so hide_on_open reads do not crowd them out.
    db.transaction(() => {
      for (let i = 0; i < 60; i += 1) {
        const id = `open-${String(i).padStart(2, '0')}`;
        const ts = now - 1_000 - i * 10;
        insertArticle.run(
          id,
          'feed-active',
          `https://active.example/${id}`,
          `Opened Story ${i}`,
          '["Systems"]',
          ts,
          ts,
          1,
          0,
          null,
          1,
          ts,
          0,
          0,
          null,
          null,
          now,
          now,
        );
        insertInteraction.run(
          `int-${id}`,
          id,
          'hide',
          ts,
          '{"auto":true,"reason":"hide_on_open"}',
        );
      }

      for (let i = 0; i < 80; i += 1) {
        const id = `act-${String(i).padStart(2, '0')}`;
        const ts = now - 10_000 - i * 10;
        const feedId = i % 2 === 0 ? 'feed-active' : 'feed-paused';
        if (i % 4 === 0) {
          // preference_model
          insertArticle.run(
            id,
            feedId,
            `https://active.example/${id}`,
            `Auto Hidden ${i}`,
            '["Systems"]',
            ts,
            ts,
            0,
            0,
            null,
            1,
            ts,
            0,
            0,
            null,
            null,
            now,
            now,
          );
          insertInteraction.run(
            `int-${id}`,
            id,
            'hide',
            ts,
            '{"auto":true,"reason":"preference_model"}',
          );
        } else if (i % 4 === 1) {
          // manual_hide
          insertArticle.run(
            id,
            feedId,
            `https://active.example/${id}`,
            `Manual Hidden ${i}`,
            '["Systems"]',
            ts,
            ts,
            0,
            0,
            null,
            1,
            ts,
            0,
            0,
            null,
            null,
            now,
            now,
          );
          insertInteraction.run(`int-${id}`, id, 'hide', ts, '{}');
        } else if (i % 4 === 2) {
          // standalone rejected = 1, thumbs_down = 0
          insertArticle.run(
            id,
            feedId,
            `https://active.example/${id}`,
            `Standalone Rejected ${i}`,
            '["Systems"]',
            ts,
            ts,
            0,
            0,
            null,
            0,
            null,
            1,
            0,
            ts,
            null,
            now,
            now,
          );
        } else {
          // legacy thumbs_down = 1, rejected = 0
          insertArticle.run(
            id,
            feedId,
            `https://active.example/${id}`,
            `Legacy Thumbs Down ${i}`,
            '["Systems"]',
            ts,
            ts,
            0,
            0,
            null,
            1,
            ts,
            0,
            1,
            ts,
            null,
            now,
            now,
          );
        }
      }
    })();

    const response = await GET({ locals: { sessionId: 'sess-1' } } as never);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(
      'private, no-store, max-age=0',
    );

    const payload = (await response.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      recoveryArticles: OfflineArticle[];
    };

    // Bounded at 100 items: all 80 actionable items + 20 newest hide_on_open items, excluding cleared and saved items
    expect(payload.recoveryArticles).toHaveLength(100);
    expect(
      payload.recoveryArticles.some((item) => item.id === 'cleared-hidden'),
    ).toBe(false);
    expect(payload.recoveryArticles.some((item) => Boolean(item.saved))).toBe(
      false,
    );

    const byReason = payload.recoveryArticles.reduce<Record<string, number>>(
      (acc, item) => {
        const key = String(item.hide_reason);
        acc[key] = (acc[key] || 0) + 1;
        return acc;
      },
      {},
    );
    expect(byReason).toEqual({
      preference_model: 20,
      manual_hide: 20,
      rejected: 40,
      hide_on_open: 20,
    });

    // Both standalone rejected=1/thumbs_down=0 and legacy thumbs_down=1/rejected=0 normalize rejected=1 and hide_reason='rejected'
    const standaloneRec = payload.recoveryArticles.find(
      (item) => item.id === 'act-02',
    );
    expect(standaloneRec).toMatchObject({
      rejected: 1,
      thumbs_down: 0,
      hide_reason: 'rejected',
      state_changed_at: now - 10_020,
    });
    const legacyRec = payload.recoveryArticles.find(
      (item) => item.id === 'act-03',
    );
    expect(legacyRec).toMatchObject({
      rejected: 1,
      thumbs_down: 1,
      hide_reason: 'rejected',
      state_changed_at: now - 10_030,
    });

    // Saved articles preserve exact hide_reason + state_changed_at when hidden/rejected and null when visible
    expect(
      payload.savedArticles.find((item) => item.id === 'saved-visible'),
    ).toMatchObject({
      rejected: 0,
      hide_reason: null,
      state_changed_at: null,
    });
    expect(
      payload.savedArticles.find((item) => item.id === 'saved-pref-hidden'),
    ).toMatchObject({
      rejected: 0,
      hide_reason: 'preference_model',
      state_changed_at: now - 250,
    });
    expect(
      payload.savedArticles.find(
        (item) => item.id === 'saved-legacy-thumbs-down',
      ),
    ).toMatchObject({
      rejected: 1,
      thumbs_down: 1,
      hide_reason: 'rejected',
      state_changed_at: now - 350,
    });
    expect(
      payload.savedArticles.find(
        (item) => item.id === 'saved-standalone-rejected',
      ),
    ).toMatchObject({
      rejected: 1,
      thumbs_down: 0,
      hide_reason: 'rejected',
      state_changed_at: now - 450,
      feed_enabled: 0,
      feed_category: 'Digest',
    });
  });

  it('shares exact hide-reason classification with GET /api/article-state/recovery (including same-ms rowid tie-breaking) and supports paging + restoring beyond the 100-item cached slice', async () => {
    const { GET: getOfflineSnapshot } = await import('./+server');
    const { GET: getLiveRecovery } =
      await import('../../article-state/recovery/+server');
    const { applyArticleState, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, category, open_mode, enabled, created_at, updated_at)
       VALUES ('feed-parity', 'https://parity.example/rss.xml', 'Parity Feed', 'Tech', 'reader', 1, ?, ?)`,
    ).run(now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, content, published_at, fetched_at,
         read, saved, hidden, hidden_at, rejected, rejected_at, thumbs_down, created_at, updated_at
       ) VALUES (?, 'feed-parity', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    );

    db.transaction(() => {
      // Same-millisecond tie-break: first auto-hidden by preference_model, then unhidden and manually re-hidden in same ms
      insertArticle.run(
        'tie-manual-after-pref',
        'guid-tie-1',
        'https://parity.example/tie-1',
        'Same-ms Manual Wins',
        '<p>Body</p>',
        now - 500,
        now - 500,
        0,
        1,
        now - 100,
        0,
        null,
        0,
        now,
        now,
      );
      insertInteraction.run(
        'ui-tie-1a',
        'tie-manual-after-pref',
        'hide',
        now - 100,
        JSON.stringify({ auto: true, reason: 'preference_model' }),
      );
      insertInteraction.run(
        'ui-tie-1b',
        'tie-manual-after-pref',
        'restore',
        now - 100,
        null,
      );
      insertInteraction.run(
        'ui-tie-1c',
        'tie-manual-after-pref',
        'hide',
        now - 100,
        JSON.stringify({ source: 'manual' }),
      );

      // Seed 129 more recovery items (total 130 > 100 cached slice) spanning all 4 hide reasons
      for (let i = 1; i <= 129; i += 1) {
        const id = `slice-${String(i).padStart(3, '0')}`;
        const ts = now - 1_000 - i * 10;
        const mod = i % 4;
        const isRejected = mod === 2;
        insertArticle.run(
          id,
          `guid-${id}`,
          `https://parity.example/${id}`,
          `Parity Item ${id}`,
          '<p>Body</p>',
          ts,
          ts,
          mod === 3 ? 1 : 0,
          isRejected ? 0 : 1,
          isRejected ? null : ts,
          isRejected ? 1 : 0,
          isRejected ? ts : null,
          0,
          now,
          now,
        );
        if (mod === 0) {
          insertInteraction.run(
            `ui-${id}`,
            id,
            'hide',
            ts,
            JSON.stringify({ auto: true, reason: 'preference_model' }),
          );
        } else if (mod === 3) {
          insertInteraction.run(`ui-${id}`, id, 'hide', ts, null);
        }
      }
    })();

    const offlineRes = await getOfflineSnapshot({
      locals: { sessionId: 'sess-1' },
    } as never);
    const offlineJson = (await offlineRes.json()) as {
      recoveryArticles: OfflineArticle[];
    };
    expect(offlineJson.recoveryArticles).toHaveLength(100);

    // Page through all 130 items on GET /api/article-state/recovery (page 1 with counts, pages 2 & 3 with includeCounts=0)
    const liveAll: Array<{ id: string; hideReason: string }> = [];
    let cursor: string | null = null;
    let pageNum = 0;
    do {
      pageNum += 1;
      const qs = new URLSearchParams({
        limit: '50',
        reason: 'all',
        ...(cursor ? { cursor, includeCounts: '0' } : {}),
      });
      const res = await getLiveRecovery({
        locals: { sessionId: 'sess-1' },
        url: new URL(`http://localhost/api/article-state/recovery?${qs}`),
      } as never);
      const body = (await res.json()) as {
        articles: Array<{ id: string; hideReason: string }>;
        nextCursor: string | null;
        reasonCounts?: unknown;
      };
      if (pageNum > 1) {
        expect(body.reasonCounts).toBeUndefined();
      } else {
        expect(body.reasonCounts).toBeDefined();
      }
      liveAll.push(...body.articles);
      cursor = body.nextCursor;
    } while (cursor);

    expect(pageNum).toBe(3);
    expect(liveAll).toHaveLength(130);

    const liveReasonById = new Map(
      liveAll.map((item) => [item.id, item.hideReason]),
    );
    expect(liveReasonById.get('tie-manual-after-pref')).toBe('manual_hide');

    // Every single item in the 100-item offline recovery slice has the exact same hide_reason as the live recovery API
    for (const cached of offlineJson.recoveryArticles) {
      expect(cached.hide_reason, `hide_reason parity for ${cached.id}`).toBe(
        liveReasonById.get(cached.id),
      );
    }

    // Restore beyond-slice items from Page 3 (slice-120, slice-122) and verify Undo restores their exact hide_reason
    const offlineIds = new Set(offlineJson.recoveryArticles.map((a) => a.id));
    expect(offlineIds.has('slice-120')).toBe(false);
    expect(offlineIds.has('slice-122')).toBe(false);

    const op = applyArticleState({
      articleIds: ['slice-120', 'slice-122'],
      action: 'restore',
    });
    expect(op.changes.every((c) => c.changed)).toBe(true);

    const undo = undoArticleState(op.operationId);
    expect([...undo.restoredArticleIds].sort()).toEqual([
      'slice-120',
      'slice-122',
    ]);

    const verifyPage3 = await getLiveRecovery({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/api/article-state/recovery?limit=50&reason=all&q=120+OR+122',
      ),
    } as never);
    const verifyBody = (await verifyPage3.json()) as {
      articles: Array<{ id: string; hideReason: string }>;
    };
    expect(
      verifyBody.articles.find((a) => a.id === 'slice-120')?.hideReason,
    ).toBe('preference_model');
    expect(
      verifyBody.articles.find((a) => a.id === 'slice-122')?.hideReason,
    ).toBe('rejected');
  });

  it('streams large offline snapshots (1,700+ rows including 1,200 hide_on_open reads) using v16 partial recovery indexes without a temp B-tree sort', async () => {
    const { vi } = await import('vitest');
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, category, open_mode, enabled, created_at, updated_at)
       VALUES ('feed-large', 'https://large.example/rss.xml', 'Large Feed', 'Systems', 'reader', 1, ?, ?)`,
    ).run(now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, content, published_at, fetched_at,
         read, saved, saved_at, hidden, hidden_at, rejected, rejected_at, thumbs_down,
         heuristic_score, created_at, updated_at
       ) VALUES (?, 'feed-large', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    );

    const mediumBody = `<p>${'Offline body paragraph. '.repeat(80)}</p>`;
    const oversizedBody = `<p>${'X'.repeat(32_000)}</p>`;

    db.transaction(() => {
      // 260 unread visible rows (> 150 limit)
      for (let i = 1; i <= 260; i += 1) {
        const id = `lg-u-${String(i).padStart(4, '0')}`;
        const ts = now - i * 10;
        insertArticle.run(
          id,
          `guid-${id}`,
          `https://large.example/${id}`,
          `Unread ${i}`,
          i === 1 ? oversizedBody : mediumBody,
          ts,
          ts,
          0,
          0,
          null,
          0,
          null,
          0,
          null,
          0,
          100 - (i % 50),
          now,
          now,
        );
      }

      // 140 saved rows (> 100 limit)
      for (let i = 1; i <= 140; i += 1) {
        const id = `lg-s-${String(i).padStart(4, '0')}`;
        const ts = now - i * 10;
        insertArticle.run(
          id,
          `guid-${id}`,
          `https://large.example/${id}`,
          `Saved ${i}`,
          mediumBody,
          ts,
          ts,
          0,
          1,
          ts,
          0,
          null,
          0,
          null,
          0,
          50,
          now,
          now,
        );
      }

      // 1,200 newer hide_on_open rows that must NOT force a temp B-tree sort or crowd out actionable recovery rows
      for (let i = 1; i <= 1200; i += 1) {
        const id = `lg-open-${String(i).padStart(4, '0')}`;
        const ts = now - 500 - i;
        insertArticle.run(
          id,
          `guid-${id}`,
          `https://large.example/${id}`,
          `Opened ${i}`,
          mediumBody,
          ts,
          ts,
          1,
          0,
          null,
          1,
          ts,
          0,
          null,
          0,
          50,
          now,
          now,
        );
        insertInteraction.run(
          `ui-${id}`,
          id,
          'hide',
          ts,
          '{"auto":true,"reason":"hide_on_open"}',
        );
      }

      // 160 older actionable recovery rows (> 100 limit)
      for (let i = 1; i <= 160; i += 1) {
        const id = `lg-act-${String(i).padStart(4, '0')}`;
        const ts = now - 50_000 - i * 10;
        const isRejected = i % 3 === 0;
        insertArticle.run(
          id,
          `guid-${id}`,
          `https://large.example/${id}`,
          `Actionable ${i}`,
          mediumBody,
          ts,
          ts,
          0,
          0,
          null,
          isRejected ? 0 : 1,
          isRejected ? null : ts,
          isRejected ? 1 : 0,
          isRejected ? ts : null,
          0,
          50,
          now,
          now,
        );
        if (!isRejected) {
          insertInteraction.run(
            `ui-${id}`,
            id,
            'hide',
            ts,
            i % 2 === 0 ? '{"auto":true,"reason":"preference_model"}' : '{}',
          );
        }
      }
    })();

    const origPrepare = db.prepare.bind(db);
    const recoveryEqpDetails: string[] = [];
    const eqpSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      if (sql.includes('WITH top_recovery AS')) {
        const eqpStmt = origPrepare(`EXPLAIN QUERY PLAN ${sql}`);
        return new Proxy(stmt, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (prop === 'all') {
              return (...args: unknown[]) => {
                const plan = eqpStmt.all(...args) as Array<{ detail: string }>;
                recoveryEqpDetails.push(...plan.map((p) => p.detail));
                return (val as (...a: unknown[]) => unknown).apply(
                  target,
                  args,
                );
              };
            }
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
      }
      return stmt;
    }) as typeof db.prepare);

    let res: Response;
    try {
      res = await GET({ locals: { sessionId: 'sess-large' } } as never);
    } finally {
      eqpSpy.mockRestore();
    }

    expect(res.status).toBe(200);
    const planText = recoveryEqpDetails.join('\n');
    expect(planText).toContain('idx_articles_recovery_uncleared_order');
    expect(planText).toContain('idx_user_interactions_visibility_manual');
    expect(planText).toContain('idx_user_interactions_visibility_active');
    expect(planText).toContain('CO-ROUTINE');
    expect(planText).not.toContain('USE TEMP B-TREE FOR ORDER BY');

    const body = (await res.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      recoveryArticles: OfflineArticle[];
    };
    expect(body.articles).toHaveLength(150);
    expect(body.savedArticles).toHaveLength(100);
    expect(body.recoveryArticles).toHaveLength(100);
    // All 100 recovery slots are filled by the newest 100 actionable rows (lg-act-0001..lg-act-0100), not hide_on_open
    expect(
      body.recoveryArticles.every((a) => a.hide_reason !== 'hide_on_open'),
    ).toBe(true);
    expect(body.recoveryArticles[0]?.id).toBe('lg-act-0001');
    expect(body.recoveryArticles[99]?.id).toBe('lg-act-0100');
    // Oversized >30KB body is omitted cleanly while normal bodies are included
    expect(body.articles.find((a) => a.id === 'lg-u-0001')?.content).toBeNull();
  });
  it('returns body_origin on GET and reconciles targeted article bodies + crawl_status on POST (#160)', async () => {
    const { GET, POST } = await import('./+server');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-offline-sync',
      'https://offline-sync.example/rss',
      'Offline Sync Feed',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin, image_url,
         read, saved, fetched_at, created_at, updated_at
       ) VALUES
         ('art-upgraded-while-disconnected', 'feed-offline-sync', 'https://offline-sync.example/1', 'Upgraded Story', 'Teaser', '<p>Full crawled article body completed during SSE drop.</p>', 'crawled', 'https://offline-sync.example/hero.jpg', 0, 0, ?, ?, ?),
         ('art-still-pending', 'feed-offline-sync', 'https://offline-sync.example/2', 'Pending Story', 'Teaser', '<p>Teaser</p>', 'summary', '', 0, 0, ?, ?, ?),
         ('art-terminal-failed', 'feed-offline-sync', 'https://offline-sync.example/3', 'Failed Story', 'Teaser', '<p>Teaser</p>', 'summary', '', 1, 1, ?, ?, ?)`,
    ).run(now, now, now, now - 1, now - 1, now - 1, now - 2, now - 2, now - 2);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
       VALUES
         ('j-done', 'article_crawl', 'completed', ?, '{"upgraded":true}', ?, ?),
         ('j-pending', 'article_crawl', 'processing', ?, '{}', NULL, ?),
         ('j-failed', 'article_crawl', 'failed', ?, '{"retryable":false}', ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-upgraded-while-disconnected',
        feedId: 'feed-offline-sync',
      }),
      now,
      now,
      JSON.stringify({
        articleId: 'art-still-pending',
        feedId: 'feed-offline-sync',
      }),
      now,
      JSON.stringify({
        articleId: 'art-terminal-failed',
        feedId: 'feed-offline-sync',
      }),
      now,
      now,
    );

    const getRes = await GET({
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof GET>[0]);
    expect(getRes.status).toBe(200);
    const snapshot = (await getRes.json()) as {
      articles: Array<{ id: string; body_origin: string }>;
      savedArticles: Array<{ id: string; body_origin: string }>;
    };
    expect(
      snapshot.articles.find(
        (item) => item.id === 'art-upgraded-while-disconnected',
      )?.body_origin,
    ).toBe('crawled');
    expect(snapshot.savedArticles[0]?.body_origin).toBe('summary');

    const postRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ids: [
            'art-upgraded-while-disconnected',
            'art-still-pending',
            'art-terminal-failed',
            'art-upgraded-while-disconnected',
          ],
        }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(postRes.status).toBe(200);
    const reconciled = (await postRes.json()) as {
      articles: Array<{
        id: string;
        content: string;
        body_origin: string;
        image_url: string;
        crawl_status: string;
      }>;
    };
    const byId = Object.fromEntries(
      reconciled.articles.map((row) => [row.id, row]),
    );
    expect(Object.keys(byId)).toHaveLength(3);
    expect(byId['art-upgraded-while-disconnected']).toMatchObject({
      body_origin: 'crawled',
      content: '<p>Full crawled article body completed during SSE drop.</p>',
      image_url: 'https://offline-sync.example/hero.jpg',
      crawl_status: 'idle',
    });
    expect(byId['art-still-pending']).toMatchObject({
      body_origin: 'summary',
      crawl_status: 'pending',
    });
    expect(byId['art-terminal-failed']).toMatchObject({
      body_origin: 'summary',
      crawl_status: 'failed',
    });
  });

  it('shares identical crawled body, primary external base URL, and feed_site_url normalization with /articles/[id] and bounds SSE crawl payloads (#160)', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const archiveMod = await import('#lib/server/archive.ts');
    const realtimeMod = await import('#lib/server/realtime.ts');
    const { crawlAndSaveArticleFullText } =
      await import('#lib/server/feed/article-crawl.ts');
    const { load: loadOnlineArticle } =
      await import('../../../articles/[id]/+page.server');
    const { resolveArticlePrimaryExternalUrl } =
      await import('#lib/utils/article-links.ts');
    const { renderContent } = await import('#lib/utils/format.ts');
    const { vi } = await import('vitest');

    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, site_url, enabled, fetch_full_text, created_at, updated_at)
       VALUES
         ('feed-unsafe-site', 'https://aggregator.example/rss', 'Aggregator', 'https://user:secret@aggregator.example/site', 1, 1, ?, ?),
         ('feed-valid-site', 'https://publisher.example/rss', 'Publisher', 'https://publisher.example/blog', 1, 1, ?, ?)`,
    ).run(now, now, now, now);

    const longSummaryWithCutEntity = `${'A'.repeat(2997)}&amp;tail`;
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, external_url, comments_url, title, summary, content, body_origin,
         read, saved, fetched_at, created_at, updated_at
       ) VALUES
         ('art-parity', 'feed-unsafe-site', 'https://aggregator.example/item?id=42', 'https://publisher.example/posts/deep-dive/', 'https://aggregator.example/item?id=42', 'Parity Story', ?, '<p>Short teaser</p>', 'summary', 0, 1, ?, ?, ?),
         ('art-huge-sse', 'feed-valid-site', 'https://publisher.example/posts/huge', NULL, NULL, 'Huge Story', 'Teaser', '<p>Teaser</p>', 'summary', 0, 0, ?, ?, ?),
         ('art-skip-sse', 'feed-valid-site', 'https://publisher.example/posts/saved', NULL, NULL, 'Saved Story', 'Teaser', '<p>Existing saved body</p>', 'full', 0, 1, ?, ?, ?)`,
    ).run(
      longSummaryWithCutEntity,
      now,
      now,
      now,
      now - 1,
      now - 1,
      now - 1,
      now - 2,
      now - 2,
      now - 2,
    );

    const crawledPublisherHtml = [
      '<section><h2 id="intro">Introduction</h2>',
      `<p>${'Detailed analysis prose. '.repeat(150)}</p>`,
      '<p>Generics like <code>Vec&lt;T&gt;</code> and <a href="../guide">relative guide</a> plus <a href="https://www.publisher.example/posts/deep-dive/?utm_source=rss#fn1">[1]</a>.</p>',
      '<p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="./diagram.png" alt="Diagram" /></p>',
      '<dialog open><p>Open callout preserved</p></dialog>',
      '<ol><li id="fn1">Footnote details</li></ol></section>',
    ].join('');

    const fetchSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValueOnce({
        title: 'Parity Story',
        content: crawledPublisherHtml,
        imageUrl: 'https://publisher.example/posts/deep-dive/hero.jpg',
      })
      .mockResolvedValueOnce({
        title: 'Huge Story',
        content: `<p>${'Long crawled prose '.repeat(15_000)}</p>`,
      });
    const broadcastSpy = vi.spyOn(realtimeMod, 'broadcast');

    try {
      // Force crawl on saved parity story (simulating background crawl before save or explicit refresh)
      db.prepare('UPDATE articles SET saved = 0 WHERE id = ?').run(
        'art-parity',
      );
      const parityOutcome = await crawlAndSaveArticleFullText('art-parity', {
        now,
      });
      expect(parityOutcome.status).toBe('upgraded');
      db.prepare('UPDATE articles SET saved = 1 WHERE id = ?').run(
        'art-parity',
      );

      const onlineData = (await loadOnlineArticle({
        params: { id: 'art-parity' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-parity?mode=app'),
      } as never)) as {
        article: {
          url: string;
          external_url: string | null;
          content: string;
          summary: string;
          body_origin: string;
          feed_site_url: string;
        };
      };

      const getRes = await GET({
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof GET>[0]);
      const getJson = (await getRes.json()) as {
        savedArticles: Array<{
          id: string;
          url: string;
          external_url: string | null;
          content: string;
          summary: string;
          body_origin: string;
          feed_site_url: string;
        }>;
      };
      const offlineSaved = getJson.savedArticles.find(
        (row) => row.id === 'art-parity',
      )!;

      const { POST } = await import('./+server');
      const postRes = await POST({
        locals: { sessionId: 'sess-1' },
        request: new Request('http://localhost/api/offline/articles', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: ['art-parity'] }),
        }),
      } as Parameters<typeof POST>[0]);
      const postJson = (await postRes.json()) as {
        articles: Array<typeof offlineSaved>;
      };
      const offlineTargeted = postJson.articles[0]!;

      // Credentialed feed_site_url is stripped identically across online and offline routes
      expect(onlineData.article.feed_site_url).toBe('');
      expect(offlineSaved.feed_site_url).toBe(onlineData.article.feed_site_url);
      expect(offlineTargeted.feed_site_url).toBe(
        onlineData.article.feed_site_url,
      );

      // Truncated 3000-char summary strips dangling cut HTML entity cleanly
      expect(offlineSaved.summary).toBe('A'.repeat(2997));
      expect(offlineTargeted.summary).toBe('A'.repeat(2997));

      // Identical crawled content, body_origin, and rendered HTML normalization
      expect(offlineSaved.body_origin).toBe('crawled');
      expect(offlineSaved.content).toBe(onlineData.article.content);
      expect(offlineTargeted.content).toBe(onlineData.article.content);

      const onlineRendered = renderContent(
        onlineData.article.content,
        resolveArticlePrimaryExternalUrl(onlineData.article) ||
          onlineData.article.url,
      );
      const offlineRendered = renderContent(
        offlineSaved.content,
        resolveArticlePrimaryExternalUrl(offlineSaved) || offlineSaved.url,
      );
      expect(offlineRendered).toBe(onlineRendered);
      expect(offlineRendered).toContain('Vec&lt;T&gt;');
      expect(offlineRendered).toContain(
        'href="https://publisher.example/posts/guide"',
      );
      expect(offlineRendered).toContain('href="#user-content-fn1"');
      expect(offlineRendered).toContain(
        'src="https://publisher.example/posts/deep-dive/diagram.png"',
      );
      expect(offlineRendered).toContain('Open callout preserved');

      // Oversized >250KB crawled body omits inline SSE content while broadcasting upgraded metadata
      broadcastSpy.mockClear();
      const hugeOutcome = await crawlAndSaveArticleFullText('art-huge-sse', {
        now,
      });
      expect(hugeOutcome.status).toBe('upgraded');
      expect(broadcastSpy).toHaveBeenCalledWith('article_updated', {
        articleId: 'art-huge-sse',
        feedId: 'feed-valid-site',
        status: 'upgraded',
        upgraded: true,
        bodyOrigin: 'crawled',
        readingTimeMinutes: 200,
      });

      // Skipped crawl broadcasts terminal unchanged event so open pending readers settle to idle
      broadcastSpy.mockClear();
      const skippedOutcome = await crawlAndSaveArticleFullText('art-skip-sse', {
        now,
      });
      expect(skippedOutcome.status).toBe('skipped');
      expect(broadcastSpy).toHaveBeenCalledWith('article_updated', {
        articleId: 'art-skip-sse',
        feedId: 'feed-valid-site',
        status: 'unchanged',
        upgraded: false,
      });
    } finally {
      fetchSpy.mockRestore();
      broadcastSpy.mockRestore();
    }
  });

  it('sends zero discarded allArticles rows in GET /api/offline/articles while preserving full-window digest stats across storeOfflineSnapshot', async () => {
    const { getWeeklyDigestArticles, WEEKLY_DIGEST_LIMIT } =
      await import('#lib/server/digest.ts');
    const { getCachedDigests, refreshOfflineArticleBodies } =
      await import('#lib/offline/store.ts');
    const db = testDb.db;
    const now = Date.UTC(2026, 11, 4, 12, 0, 0);

    for (let f = 1; f <= 5; f += 1) {
      insertTestFeed(db, {
        id: `feed-bound-${f}`,
        url: `https://feed-bound-${f}.example.com/rss`,
        title: `Bound Feed ${f}`,
        category: f <= 3 ? 'Engineering' : 'Science',
        enabled: 1,
        now,
      });
    }

    const prefixes = [
      'asteroid',
      'barometer',
      'capacitor',
      'diffraction',
      'electrolyte',
      'ferromagnet',
      'gyroscope',
      'hologram',
      'interferometer',
      'junction',
    ];
    const suffixes = [
      'analysis',
      'benchmark',
      'calibration',
      'diagnostics',
      'experiment',
      'fieldwork',
      'geometry',
      'harmonics',
      'instrumentation',
      'kinematics',
    ];

    for (let i = 1; i <= 95; i += 1) {
      const id = `bnd-${String(i).padStart(3, '0')}`;
      const feedId = `feed-bound-${((i - 1) % 5) + 1}`;
      const isClusterTailSibling = i === 88;
      const score = 98 - i * 0.5;
      const publishedAt = now - i * 30_000;
      insertTestArticle(db, {
        id,
        feedId,
        guid: `guid-${id}`,
        url: isClusterTailSibling
          ? 'https://feed-bound-1.example.com/item-001?utm_medium=rss'
          : `https://${feedId}.example.com/item-${String(i).padStart(3, '0')}`,
        title: isClusterTailSibling
          ? 'Syndicated mirror of item 1'
          : `${prefixes[(i - 1) % prefixes.length]} ${suffixes[Math.floor((i - 1) / prefixes.length) % suffixes.length]} report ${i}`,
        summary: `Summary note for ${id}`,
        content: `<article><p>${'Offline body text. '.repeat(220)}</p></article>`,
        read: i % 5 === 0 ? 1 : 0,
        saved: i % 15 === 0 ? 1 : 0,
        hidden: 0,
        heuristicScore: score,
        combinedScore: score,
        publishedAt,
        fetchedAt: publishedAt,
        now,
      });
    }

    const onlineDigest = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      forceRefresh: true,
    });
    expect(onlineDigest.totalArticles).toBe(95);
    expect(onlineDigest.deduplicatedArticles).toBe(94);

    // Also generate a second historical snapshot by adding one top story and refreshing
    insertTestArticle(db, {
      id: 'bnd-000',
      feedId: 'feed-bound-1',
      guid: 'guid-bnd-000',
      url: 'https://feed-bound-1.example.com/item-000',
      title: 'Breaking orbital interferometer milestone 0',
      summary: 'Lead story zero.',
      content: '<p>Lead body</p>',
      read: 0,
      saved: 1,
      hidden: 0,
      heuristicScore: 99.5,
      combinedScore: 99.5,
      publishedAt: now + 1_000,
      fetchedAt: now + 1_000,
      now: now + 1_000,
    });
    await getWeeklyDigestArticles({
      now: now + 2_000,
      windowDays: 7,
      forceRefresh: true,
    });

    const res = await GET({
      locals: { sessionId: 'sess-bound' },
    } as Parameters<typeof GET>[0]);
    expect(res.status).toBe(200);
    const snapshot = (await res.clone().json()) as {
      digests?: Array<{ id: string; payload: unknown }>;
    };
    expect(snapshot.digests).toBeDefined();
    expect(snapshot.digests!.length).toBeGreaterThanOrEqual(2);

    const wireById = new Map(
      snapshot.digests!.map((d) => [
        d.id,
        d.payload as {
          totalArticles: number;
          totalFeeds: number;
          unreadArticles: number;
          savedArticles: number;
          deduplicatedArticles: number;
          activeFeeds: Array<{ feedId: string; title: string; count: number }>;
          inclusionCounts: Record<string, number>;
          allArticles: Array<{ id: string }>;
        },
      ]),
    );

    const liveWire = wireById.get('briefing-7')!;
    expect(liveWire.totalArticles).toBe(96);
    expect(liveWire.totalFeeds).toBe(5);
    expect(liveWire.deduplicatedArticles).toBe(95);
    expect(
      liveWire.activeFeeds.reduce((sum, feed) => sum + feed.count, 0),
    ).toBe(96);
    expect(liveWire.inclusionCounts.windowArticles).toBe(96);
    expect(liveWire.inclusionCounts.deduplicatedArticles).toBe(95);
    // Top 60 + bnd-088 (cluster sibling of bnd-001) = 61 (< 96!)
    expect(liveWire.allArticles.length).toBeLessThan(70);
    expect(liveWire.allArticles.length).toBeGreaterThanOrEqual(
      WEEKLY_DIGEST_LIMIT,
    );
    expect(liveWire.allArticles.some((a) => a.id === 'bnd-088')).toBe(true);

    const synced = await refreshOfflineArticleBodies('reader', async () =>
      res.clone(),
    );
    expect(synced).toBe(true);
    const storedDigests = await getCachedDigests('reader', 8);
    expect(storedDigests.length).toBe(snapshot.digests!.length);

    // Every single allArticles row sent over GET /api/offline/articles MUST be retained by boundOfflineDigestPayload (zero discarded rows!)
    for (const stored of storedDigests) {
      const sent = wireById.get(stored.id)!;
      expect(sent).toBeDefined();
      const storedPayload = stored.payload as {
        totalArticles: number;
        totalFeeds: number;
        unreadArticles: number;
        savedArticles: number;
        deduplicatedArticles: number;
        inclusionCounts: Record<string, number>;
        allArticles: Array<{ id: string }>;
      };
      expect(storedPayload.allArticles.map((a) => a.id)).toEqual(
        sent.allArticles.map((a) => a.id),
      );
      expect(storedPayload.totalArticles).toBe(sent.totalArticles);
      expect(storedPayload.totalFeeds).toBe(sent.totalFeeds);
      expect(storedPayload.unreadArticles).toBe(sent.unreadArticles);
      expect(storedPayload.savedArticles).toBe(sent.savedArticles);
      expect(storedPayload.deduplicatedArticles).toBe(
        sent.deduplicatedArticles,
      );
      expect(storedPayload.inclusionCounts).toEqual(sent.inclusionCounts);
    }
  });

  it('excludes manual and preference_model hidden read briefing candidates from briefingReadArticles and retains all 150 unread slots', async () => {
    const { GET } = await import('./+server');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { DEFAULT_OFFLINE_LIMITS } = await import('#lib/offline/types.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
    ).run(now);

    const feedId = insertTestFeed(db, {
      id: 'feed-quota',
      title: 'Quota Feed',
      now,
    });

    // Seed 25 stories that start eligible so they enter the cached briefing snapshot
    for (let idx = 1; idx <= 25; idx += 1) {
      insertTestArticle(db, {
        id: `briefing-hidden-read-${idx}`,
        feedId,
        title: `Distinct Briefing Candidate ${idx} Alpha`,
        summary: `Summary ${idx}`,
        heuristicScore: 95 - (idx % 20),
        publishedAt: now - idx * 60_000,
        fetchedAt: now - idx * 60_000,
        now,
      });
    }

    await getWeeklyDigestArticles({ now, windowDays: 7, forceRefresh: true });

    // Transition all 25 briefing stories to read + non-open hides (manual hide, preference_model auto-hide, bare hidden=1)
    const updateHiddenRead = db.prepare(
      'UPDATE articles SET read = 1, hidden = 1, saved = 0 WHERE id = ?',
    );
    const insertUi = db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    );
    for (let idx = 1; idx <= 25; idx += 1) {
      const id = `briefing-hidden-read-${idx}`;
      updateHiddenRead.run(id);
      if (idx <= 10) {
        insertUi.run(`ui-man-${idx}`, id, 'hide', now + idx, '{}');
      } else if (idx <= 20) {
        insertUi.run(
          `ui-model-${idx}`,
          id,
          'hide',
          now + idx,
          '{"auto":1,"reason":"preference_model"}',
        );
      }
    }

    // Seed 155 visible unread stories after the briefing was cached
    for (let idx = 1; idx <= 155; idx += 1) {
      insertTestArticle(db, {
        id: `fresh-unread-${idx}`,
        feedId,
        title: `Fresh Unread Story ${idx}`,
        summary: `Unread summary ${idx}`,
        heuristicScore: 80 - (idx % 30),
        publishedAt: now - 3_600_000 - idx * 1_000,
        fetchedAt: now - 3_600_000 - idx * 1_000,
        now: now + 500,
      });
    }

    const res = await GET({ locals: { sessionId: 'sess' } } as never);
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      articles: Array<{ id: string; read?: number | boolean }>;
    };

    expect(payload.articles).toHaveLength(DEFAULT_OFFLINE_LIMITS.articles);
    expect(
      payload.articles.some((item) =>
        item.id.startsWith('briefing-hidden-read-'),
      ),
    ).toBe(false);
    expect(
      payload.articles.filter((item) => item.id.startsWith('fresh-unread-')),
    ).toHaveLength(150);
  });

  it('returns read_at, saved_at, boosted, hide_on_open, and state_changed_at from POST /api/offline/articles', async () => {
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { POST } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, {
      id: 'feed-targeted-post',
      title: 'Targeted POST Feed',
    });

    insertTestArticle(db, {
      id: 'targeted-boost-saved',
      feedId,
      title: 'Boosted & Saved',
      now,
    });
    insertTestArticle(db, {
      id: 'targeted-open-hidden',
      feedId,
      title: 'Opened & Auto-Hidden',
      now,
    });

    applyArticleState({
      articleIds: ['targeted-boost-saved'],
      action: 'save',
    });
    applyArticleState({
      articleIds: ['targeted-boost-saved'],
      action: 'boost',
    });
    applyArticleState({
      articleIds: ['targeted-boost-saved'],
      action: 'read',
    });
    applyArticleState({
      articleIds: ['targeted-open-hidden'],
      action: 'open',
      hideOnOpen: true,
    });

    const res = await POST({
      locals: { sessionId: 'sess-targeted' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['targeted-boost-saved', 'targeted-open-hidden'],
        }),
      }),
    } as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      articles: Array<Record<string, unknown>>;
    };
    const byId = new Map(body.articles.map((row) => [String(row.id), row]));

    const boostedSaved = byId.get('targeted-boost-saved');
    expect(boostedSaved).toBeDefined();
    expect(boostedSaved?.saved).toBe(1);
    expect(typeof boostedSaved?.saved_at).toBe('number');
    expect(typeof boostedSaved?.read_at).toBe('number');
    expect(boostedSaved?.boosted).toBe(1);
    expect(boostedSaved?.hide_on_open).toBe(0);
    expect(boostedSaved?.state_changed_at).toBeNull();

    const openedHidden = byId.get('targeted-open-hidden');
    expect(openedHidden).toBeDefined();
    expect(typeof openedHidden?.read_at).toBe('number');
    expect(openedHidden?.saved_at).toBeNull();
    expect(openedHidden?.boosted).toBe(0);
    expect(openedHidden?.hide_on_open).toBe(1);
    expect(typeof openedHidden?.state_changed_at).toBe('number');
    expect(Number.isFinite(boostedSaved?.offline_rank_score)).toBe(true);
    expect(Number.isFinite(openedHidden?.offline_rank_score)).toBe(true);
  });

  it('reserves offline slots for unique stories and scores every saved or targeted copy at its leader', async () => {
    const { db } = testDb;
    const now = Date.now();
    const a = insertTestFeed(db),
      b = insertTestFeed(db),
      c = insertTestFeed(db);
    const story = 'https://example.org/group?edition=morning';
    for (const [id, feedId, score, saved, externalUrl] of [
      ['lead', a, 90, false, story],
      ['alternate', b, 89, false, story + '&utm_source=rss'],
      ['bookmark', c, 87, true, story + '#comments'],
      ['independent', b, 85, false, ''],
      ['another', c, 84, false, ''],
    ] as const)
      insertTestArticle(db, {
        id,
        feedId,
        now,
        heuristicScore: score,
        externalUrl,
        saved,
      });
    const limits = DEFAULT_OFFLINE_LIMITS as { articles: number };
    const snapshot = async (limit: number) => {
      const prev = limits.articles;
      try {
        limits.articles = limit;
        const response = await GET({ locals: { sessionId: 'test' } } as never);
        return (await response.json()) as {
          articles: OfflineArticle[];
          savedArticles: OfflineArticle[];
        };
      } finally {
        limits.articles = prev;
      }
    };
    // A visible bookmark already covers the shared story. When only two
    // unread slots are available, reserve them for the other two stories.
    const tight = await snapshot(2);
    expect(tight.articles.map((a) => a.id)).toEqual(['independent', 'another']);
    expect(tight.savedArticles.map((a) => a.id)).toEqual(['bookmark']);
    const limited = await snapshot(3);
    expect(limited.articles.map((a) => a.id)).toEqual([
      'lead',
      'independent',
      'another',
    ]);
    const full = await snapshot(10);
    expect(full.articles.map((a) => a.id)).toEqual([
      'lead',
      'independent',
      'another',
      'alternate',
    ]);
    const [lead, independent, another, alternate] = full.articles;
    const [bookmark] = full.savedArticles;
    for (const copy of [lead, bookmark, alternate])
      expect(copy.offline_story_leader_id).toBe('lead');
    expect(independent.offline_story_leader_id).toBe('independent');
    expect((await snapshot(0)).savedArticles[0].offline_story_leader_id).toBe(
      'lead',
    );
    expect(lead.offline_story_key).toBeTruthy();
    expect(lead.offline_story_key).not.toContain('example.org');
    expect(alternate.offline_story_key).toBe(lead.offline_story_key);
    expect(bookmark.offline_story_key).toBe(lead.offline_story_key);
    expect(independent.offline_story_key).not.toBe(lead.offline_story_key);
    for (const item of [independent, another])
      expect(item.offline_rank_score).toBe(item.offline_base_rank_score);
    for (const copy of [alternate, bookmark]) {
      expect(copy.offline_rank_score).toBe(lead.offline_rank_score);
      expect(copy.offline_base_rank_score).toBeLessThan(
        lead.offline_base_rank_score!,
      );
    }
    expect((await snapshot(0)).savedArticles[0].offline_rank_score).toBeCloseTo(
      lead.offline_rank_score!,
      5,
    );
    const response = await POST({
      locals: { sessionId: 'test' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['alternate', 'independent', 'bookmark'] }),
      }),
    } as never);
    const { articles } = (await response.json()) as {
      articles: OfflineArticle[];
    };
    expect(articles).toHaveLength(3);
    for (const item of [alternate, independent, bookmark]) {
      const targeted = articles.find((a) => a.id === item.id)!;
      expect(targeted.offline_story_key).toBe(item.offline_story_key);
      expect(targeted.offline_story_leader_id).toBe(
        item.offline_story_leader_id,
      );
      expect(targeted.offline_rank_score).toBeCloseTo(
        item.offline_rank_score!,
        5,
      );
      expect(targeted.offline_base_rank_score).toBeCloseTo(
        item.offline_base_rank_score!,
        5,
      );
    }
  });

  it('represents an uncached saved leader once through its strongest available copy', async () => {
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db);
    const story = 'https://example.org/lead';
    insertTestArticle(db, {
      id: 'uncached',
      feedId,
      now: now - 20000,
      externalUrl: story,
      heuristicScore: 99,
      saved: true,
    });
    for (let i = 0; i < DEFAULT_OFFLINE_LIMITS.savedArticles; i++)
      insertTestArticle(db, {
        id: 'retained-' + i,
        feedId,
        now,
        saved: true,
        read: true,
      });
    const others = insertTestFeed(db);
    for (const [id, score] of [
      ['available', 80],
      ['spare', 70],
      ['distinct', 60],
      ['another', 50],
    ] as const)
      insertTestArticle(db, {
        id,
        feedId: others,
        now,
        externalUrl: score >= 70 ? story : '',
        heuristicScore: score,
      });
    const limits = DEFAULT_OFFLINE_LIMITS as { articles: number };
    const previous = limits.articles;
    try {
      limits.articles = 2;
      const response = await GET({ locals: { sessionId: 'test' } } as never);
      const body = await response.json();
      expect(body.savedArticles.map((a: OfflineArticle) => a.id)).not.toContain(
        'uncached',
      );
      expect(body.articles.map((a: OfflineArticle) => a.id)).toEqual([
        'available',
        'distinct',
      ]);
      expect(body.articles[0].offline_story_leader_id).toBe('uncached');
    } finally {
      limits.articles = previous;
    }
  });

  it('computes diversified offline_rank_score for saved unread articles and finite rankingScoreExpression on all GET and POST payloads', async () => {
    const { GET, POST } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();
    const oldPublished = now - 10 * 24 * 60 * 60 * 1000;

    const prolificFeedId = insertTestFeed(db, {
      id: 'feed-prolific',
      title: 'Prolific Feed',
      enabled: true,
    });
    const disabledFeedId = insertTestFeed(db, {
      id: 'feed-disabled-saved',
      title: 'Paused Feed',
      enabled: false,
    });

    const insertScored = (params: {
      id: string;
      feedId: string;
      title: string;
      score: number;
      read?: number;
      saved?: number;
      savedAt?: number | null;
      readAt?: number | null;
      hidden?: number;
      hiddenAt?: number | null;
    }) => {
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, guid, url, title, summary, content,
          published_at, fetched_at, created_at, updated_at,
          read, read_at, saved, saved_at, hidden, hidden_at,
          heuristic_score, combined_score
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        params.id,
        params.feedId,
        `guid-${params.id}`,
        `https://example.com/${params.id}`,
        params.title,
        'Summary',
        '<p>Body</p>',
        oldPublished,
        oldPublished,
        now,
        now,
        params.read ?? 0,
        params.readAt ?? null,
        params.saved ?? 0,
        params.savedAt ?? null,
        params.hidden ?? 0,
        params.hiddenAt ?? null,
        params.score,
        params.score,
      );
    };

    // Prolific feed: top unsaved unread (90, feed_rank=1), saved unread (80, feed_rank=2, -2.5 penalty),
    // second unsaved unread (70, feed_rank=3, -5.0 penalty)
    insertScored({
      id: 'unsaved-rank-1',
      feedId: prolificFeedId,
      title: 'Unsaved Rank 1',
      score: 90,
    });
    insertScored({
      id: 'saved-unread-rank-2',
      feedId: prolificFeedId,
      title: 'Saved Unread Rank 2',
      score: 80,
      saved: 1,
      savedAt: now - 1000,
    });
    insertScored({
      id: 'unsaved-rank-3',
      feedId: prolificFeedId,
      title: 'Unsaved Rank 3',
      score: 70,
    });
    // Saved read article: should use non-diversified rankingScoreExpression
    insertScored({
      id: 'saved-read',
      feedId: prolificFeedId,
      title: 'Saved Read',
      score: 85,
      read: 1,
      readAt: now - 2000,
      saved: 1,
      savedAt: now - 2000,
    });
    // Saved unread from disabled feed: excluded from unread stream, gets rankingScoreExpression
    insertScored({
      id: 'saved-disabled-feed',
      feedId: disabledFeedId,
      title: 'Saved Disabled Feed',
      score: 60,
      saved: 1,
      savedAt: now - 3000,
    });
    // Unsaved read history item
    insertScored({
      id: 'history-item',
      feedId: prolificFeedId,
      title: 'History Item',
      score: 55,
      read: 1,
      readAt: now - 500,
    });
    // Unsaved hidden recovery item
    insertScored({
      id: 'recovery-item',
      feedId: prolificFeedId,
      title: 'Recovery Item',
      score: 40,
      hidden: 1,
      hiddenAt: now - 500,
    });

    const getRes = await GET({
      locals: { sessionId: 'sess-rank-score' },
    } as unknown as Parameters<typeof GET>[0]);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      historyArticles: OfflineArticle[];
      recoveryArticles: OfflineArticle[];
    };

    const allGetRows = [
      ...getBody.articles,
      ...getBody.savedArticles,
      ...getBody.historyArticles,
      ...getBody.recoveryArticles,
    ];
    expect(allGetRows.length).toBeGreaterThanOrEqual(7);
    for (const row of allGetRows) {
      expect(typeof row.offline_rank_score).toBe('number');
      expect(Number.isFinite(row.offline_rank_score)).toBe(true);
      expect(typeof row.offline_base_rank_score).toBe('number');
      expect(Number.isFinite(row.offline_base_rank_score)).toBe(true);
    }

    // Saved unread must not be duplicated into payload.articles
    expect(getBody.articles.map((a) => a.id)).toEqual([
      'unsaved-rank-1',
      'unsaved-rank-3',
    ]);

    const unsaved1 = getBody.articles.find((a) => a.id === 'unsaved-rank-1')!;
    const savedUnread2 = getBody.savedArticles.find(
      (a) => a.id === 'saved-unread-rank-2',
    )!;
    const unsaved3 = getBody.articles.find((a) => a.id === 'unsaved-rank-3')!;
    const savedRead = getBody.savedArticles.find((a) => a.id === 'saved-read')!;
    const savedDisabled = getBody.savedArticles.find(
      (a) => a.id === 'saved-disabled-feed',
    )!;

    // Diversified penalty spacing: rank 1 -> 0, rank 2 -> -2.5, rank 3 -> -5.0
    // Score diffs: (90 - 0) - (80 - 2.5) = 12.5, (80 - 2.5) - (70 - 5.0) = 12.5
    expect(
      (unsaved1.offline_rank_score as number) -
        (savedUnread2.offline_rank_score as number),
    ).toBeCloseTo(12.5, 5);
    expect(
      (savedUnread2.offline_rank_score as number) -
        (unsaved3.offline_rank_score as number),
    ).toBeCloseTo(12.5, 5);

    // Base rank scores omit feed diversity penalties: 90 - 80 = 10.0, 80 - 70 = 10.0
    expect(
      (unsaved1.offline_base_rank_score as number) -
        (savedUnread2.offline_base_rank_score as number),
    ).toBeCloseTo(10.0, 5);
    expect(
      (savedUnread2.offline_base_rank_score as number) -
        (unsaved3.offline_base_rank_score as number),
    ).toBeCloseTo(10.0, 5);
    expect(savedUnread2.offline_base_rank_score as number).toBeCloseTo(
      (savedUnread2.offline_rank_score as number) + 2.5,
      5,
    );
    expect(unsaved3.offline_base_rank_score as number).toBeCloseTo(
      (unsaved3.offline_rank_score as number) + 5.0,
      5,
    );

    // Saved read (85, no diversity penalty) vs unsaved1 (90, rank 1 => no diversity penalty): diff = 5.0
    expect(
      (unsaved1.offline_rank_score as number) -
        (savedRead.offline_rank_score as number),
    ).toBeCloseTo(5.0, 5);
    expect(
      (unsaved1.offline_base_rank_score as number) -
        (savedRead.offline_base_rank_score as number),
    ).toBeCloseTo(5.0, 5);
    // Saved disabled feed (60, no diversity penalty) vs unsaved1 (90, no penalty): diff = 30.0
    expect(
      (unsaved1.offline_rank_score as number) -
        (savedDisabled.offline_rank_score as number),
    ).toBeCloseTo(30.0, 5);

    // POST targeted refresh for rank-2 saved unread and rank-3 unsaved unread preserves feed diversity
    const postRes = await POST({
      locals: { sessionId: 'sess-rank-score' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: [
            'unsaved-rank-1',
            'saved-unread-rank-2',
            'unsaved-rank-3',
            'saved-read',
            'saved-disabled-feed',
          ],
        }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { articles: OfflineArticle[] };
    expect(postBody.articles).toHaveLength(5);
    for (const row of postBody.articles) {
      expect(typeof row.offline_rank_score).toBe('number');
      expect(Number.isFinite(row.offline_rank_score)).toBe(true);
      expect(typeof row.offline_base_rank_score).toBe('number');
      expect(Number.isFinite(row.offline_base_rank_score)).toBe(true);
    }
    const postById = new Map(postBody.articles.map((a) => [a.id, a]));
    expect(
      (postById.get('unsaved-rank-1')!.offline_rank_score as number) -
        (postById.get('saved-read')!.offline_rank_score as number),
    ).toBeCloseTo(5.0, 5);
    expect(
      (postById.get('unsaved-rank-1')!.offline_rank_score as number) -
        (postById.get('saved-unread-rank-2')!.offline_rank_score as number),
    ).toBeCloseTo(12.5, 5);
    expect(
      (postById.get('saved-unread-rank-2')!.offline_rank_score as number) -
        (postById.get('unsaved-rank-3')!.offline_rank_score as number),
    ).toBeCloseTo(12.5, 5);
    expect(
      (postById.get('saved-unread-rank-2')!.offline_base_rank_score as number) -
        (postById.get('saved-unread-rank-2')!.offline_rank_score as number),
    ).toBeCloseTo(2.5, 5);
    expect(
      (postById.get('unsaved-rank-3')!.offline_base_rank_score as number) -
        (postById.get('unsaved-rank-3')!.offline_rank_score as number),
    ).toBeCloseTo(5.0, 5);

    // Unread saved and read saved with equal base scores get identical offline_base_rank_score
    insertScored({
      id: 'saved-unread-equal',
      feedId: prolificFeedId,
      title: 'Saved Unread Equal Base',
      score: 65,
      read: 0,
      saved: 1,
    });
    insertScored({
      id: 'saved-read-equal',
      feedId: prolificFeedId,
      title: 'Saved Read Equal Base',
      score: 65,
      read: 1,
      saved: 1,
    });
    const equalRes = await GET({
      locals: { sessionId: 'sess-rank-score' },
    } as unknown as Parameters<typeof GET>[0]);
    const equalBody = (await equalRes.json()) as {
      savedArticles: OfflineArticle[];
    };
    const eqUnread = equalBody.savedArticles.find(
      (a) => a.id === 'saved-unread-equal',
    )!;
    const eqRead = equalBody.savedArticles.find(
      (a) => a.id === 'saved-read-equal',
    )!;
    expect(eqUnread.offline_base_rank_score).toBeCloseTo(
      eqRead.offline_base_rank_score as number,
      5,
    );
    expect(eqUnread.offline_rank_score as number).toBeLessThan(
      eqUnread.offline_base_rank_score as number,
    );
    expect(eqRead.offline_rank_score).toBeCloseTo(
      eqRead.offline_base_rank_score as number,
      5,
    );
  });

  it('resolves matched_features in GET and POST only for preference_model auto-hidden rows', async () => {
    const { POST } = await import('./+server');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-attr',
      url: 'https://attr.example/rss.xml',
      title: 'Attribution Feed',
    });

    db.prepare(
      `INSERT INTO user_preference_memory (
        id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'pref-crypto',
      'topic',
      'topic:crypto',
      'negative',
      2.4,
      2.4,
      4,
      now,
      now,
    );

    const persistedMatched = [
      {
        id: 'pref-crypto',
        type: 'topic',
        label: 'topic:crypto',
        contribution: -1.65,
      },
    ];

    insertTestArticle(db, {
      id: 'attr-auto-recovery',
      feedId: 'feed-attr',
      title: 'Auto-Hidden Recovery Story',
      hidden: 1,
      now: now - 100,
    });
    insertTestArticle(db, {
      id: 'attr-auto-saved',
      feedId: 'feed-attr',
      title: 'Auto-Hidden Saved Story',
      saved: 1,
      hidden: 1,
      now: now - 90,
    });
    insertTestArticle(db, {
      id: 'attr-manual',
      feedId: 'feed-attr',
      title: 'Manually Hidden Story',
      hidden: 1,
      now: now - 80,
    });
    insertTestArticle(db, {
      id: 'attr-rejected',
      feedId: 'feed-attr',
      title: 'Rejected Story',
      hidden: 1,
      rejected: 1,
      thumbsDown: 1,
      now: now - 70,
    });
    insertTestArticle(db, {
      id: 'attr-visible',
      feedId: 'feed-attr',
      title: 'Visible Story',
      hidden: 0,
    });

    const insertTopics = db.prepare(
      `INSERT INTO article_ai_metadata (article_id, analysis_status, topics, created_at)
       VALUES (?, 'ready', ?, ?)`,
    );
    for (const articleId of [
      'attr-auto-recovery',
      'attr-auto-saved',
      'attr-rejected',
    ]) {
      insertTopics.run(articleId, JSON.stringify(['crypto']), now);
    }

    const insertInteraction = db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    );
    insertInteraction.run(
      'ui-attr-auto-recovery',
      'attr-auto-recovery',
      'hide',
      now - 100,
      JSON.stringify({
        auto: true,
        reason: 'preference_model',
        matchedFeatures: persistedMatched,
      }),
    );
    insertInteraction.run(
      'ui-attr-auto-saved',
      'attr-auto-saved',
      'hide',
      now - 90,
      JSON.stringify({
        auto: true,
        reason: 'preference_model',
        matchedFeatures: persistedMatched,
      }),
    );
    insertInteraction.run(
      'ui-attr-manual',
      'attr-manual',
      'hide',
      now - 80,
      JSON.stringify({
        auto: false,
        reason: 'manual_hide',
      }),
    );
    insertInteraction.run(
      'ui-attr-rejected',
      'attr-rejected',
      'hide',
      now - 70,
      JSON.stringify({
        auto: true,
        reason: 'preference_model',
        matchedFeatures: persistedMatched,
      }),
    );

    const getRes = await GET({
      locals: { sessionId: 'sess-attr-get' },
      request: new Request('http://localhost/api/offline/articles'),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      recoveryArticles: OfflineArticle[];
    };

    const recoveryAuto = getBody.recoveryArticles.find(
      (a) => a.id === 'attr-auto-recovery',
    );
    expect(recoveryAuto?.hide_reason).toBe('preference_model');
    expect(recoveryAuto?.matched_features).toEqual([
      {
        id: 'pref-crypto',
        type: 'topic',
        label: 'topic:crypto',
        contribution: expect.any(Number),
        active: true,
      },
    ]);

    const savedAuto = getBody.savedArticles.find(
      (a) => a.id === 'attr-auto-saved',
    );
    expect(savedAuto?.hide_reason).toBe('preference_model');
    expect(savedAuto?.matched_features).toEqual([
      {
        id: 'pref-crypto',
        type: 'topic',
        label: 'topic:crypto',
        contribution: expect.any(Number),
        active: true,
      },
    ]);

    const recoveryManual = getBody.recoveryArticles.find(
      (a) => a.id === 'attr-manual',
    );
    expect(recoveryManual?.hide_reason).toBe('manual_hide');
    expect(recoveryManual?.matched_features).toBeUndefined();

    const recoveryRejected = getBody.recoveryArticles.find(
      (a) => a.id === 'attr-rejected',
    );
    expect(recoveryRejected?.hide_reason).toBe('rejected');
    expect(recoveryRejected?.matched_features).toBeUndefined();

    const visibleArticle = getBody.articles.find(
      (a) => a.id === 'attr-visible',
    );
    expect(visibleArticle?.matched_features).toBeUndefined();

    const postRes = await POST({
      locals: { sessionId: 'sess-attr-post' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: [
            'attr-auto-recovery',
            'attr-manual',
            'attr-rejected',
            'attr-visible',
          ],
        }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { articles: OfflineArticle[] };
    const postById = new Map(postBody.articles.map((a) => [a.id, a]));

    expect(postById.get('attr-auto-recovery')?.matched_features).toEqual([
      {
        id: 'pref-crypto',
        type: 'topic',
        label: 'topic:crypto',
        contribution: expect.any(Number),
        active: true,
      },
    ]);
    expect(postById.get('attr-manual')?.matched_features).toBeUndefined();
    expect(postById.get('attr-rejected')?.matched_features).toBeUndefined();
    expect(postById.get('attr-visible')?.matched_features).toBeUndefined();
  });

  it('resolves filter_rule_match, filter_rule_type, and filter_rule_scope in GET and POST only for active filter_rule rows', async () => {
    const { POST } = await import('./+server');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-filter-attr',
      url: 'https://filter-attr.example/rss.xml',
      title: 'Filter Attribution Feed',
    });

    insertTestArticle(db, {
      id: 'filter-recovery',
      feedId: 'feed-filter-attr',
      title: 'Filter-Hidden Recovery Story',
      hidden: 1,
      now: now - 100,
    });
    insertTestArticle(db, {
      id: 'filter-saved',
      feedId: 'feed-filter-attr',
      title: 'Filter-Hidden Saved Story',
      saved: 1,
      hidden: 1,
      now: now - 90,
    });
    insertTestArticle(db, {
      id: 'filter-empty-rule',
      feedId: 'feed-filter-attr',
      title: 'Filter-Hidden Empty Rule Story',
      hidden: 1,
      now: now - 85,
    });
    insertTestArticle(db, {
      id: 'filter-manual',
      feedId: 'feed-filter-attr',
      title: 'Manually Hidden Story',
      hidden: 1,
      now: now - 80,
    });
    insertTestArticle(db, {
      id: 'filter-rejected',
      feedId: 'feed-filter-attr',
      title: 'Rejected Story',
      hidden: 1,
      rejected: 1,
      thumbsDown: 1,
      now: now - 70,
    });
    insertTestArticle(db, {
      id: 'filter-visible',
      feedId: 'feed-filter-attr',
      title: 'Visible Story',
      hidden: 0,
    });

    const insertInteraction = db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    );
    // Older active rule, superseded by newer active rule
    insertInteraction.run(
      'ui-filter-recovery-old',
      'filter-recovery',
      'hide',
      now - 200,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        matched_rule: 'old-rule',
        rule_type: 'keep',
        rule_scope: 'global',
      }),
    );
    // Latest active rule
    insertInteraction.run(
      'ui-filter-recovery-active',
      'filter-recovery',
      'hide',
      now - 100,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        matched_rule: '  sponsored  ',
        rule_type: 'block',
        rule_scope: 'feed',
      }),
    );
    // Even newer but undone rule should be ignored
    insertInteraction.run(
      'ui-filter-recovery-undone',
      'filter-recovery',
      'hide',
      now - 50,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        matched_rule: 'undone-rule',
        rule_type: 'keep',
        rule_scope: 'global',
        undone_at: now - 40,
      }),
    );
    insertInteraction.run(
      'ui-filter-saved',
      'filter-saved',
      'hide',
      now - 90,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        matched_rule: 'must-have',
        rule_type: 'keep',
        rule_scope: 'global',
      }),
    );
    // Empty matched_rule should omit type and scope as well
    insertInteraction.run(
      'ui-filter-empty-rule',
      'filter-empty-rule',
      'hide',
      now - 85,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        matched_rule: '   ',
        rule_type: 'block',
        rule_scope: 'global',
      }),
    );
    insertInteraction.run(
      'ui-filter-manual',
      'filter-manual',
      'hide',
      now - 80,
      JSON.stringify({
        auto: false,
        reason: 'manual_hide',
      }),
    );
    insertInteraction.run(
      'ui-filter-rejected',
      'filter-rejected',
      'hide',
      now - 70,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        matched_rule: 'stale-rule',
        rule_type: 'block',
        rule_scope: 'global',
      }),
    );

    const getRes = await GET({
      locals: { sessionId: 'sess-filter-attr-get' },
      request: new Request('http://localhost/api/offline/articles'),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      recoveryArticles: OfflineArticle[];
    };

    const recoveryFilter = getBody.recoveryArticles.find(
      (a) => a.id === 'filter-recovery',
    );
    expect(recoveryFilter?.hide_reason).toBe('filter_rule');
    expect(recoveryFilter?.filter_rule_match).toBe('sponsored');
    expect(recoveryFilter?.filter_rule_type).toBe('block');
    expect(recoveryFilter?.filter_rule_scope).toBe('feed');

    const savedFilter = getBody.savedArticles.find(
      (a) => a.id === 'filter-saved',
    );
    expect(savedFilter?.hide_reason).toBe('filter_rule');
    expect(savedFilter?.filter_rule_match).toBe('must-have');
    expect(savedFilter?.filter_rule_type).toBe('keep');
    expect(savedFilter?.filter_rule_scope).toBe('global');

    const recoveryEmptyRule = getBody.recoveryArticles.find(
      (a) => a.id === 'filter-empty-rule',
    );
    expect(recoveryEmptyRule?.hide_reason).toBe('filter_rule');
    expect(recoveryEmptyRule?.filter_rule_match).toBeUndefined();
    expect(recoveryEmptyRule?.filter_rule_type).toBeUndefined();
    expect(recoveryEmptyRule?.filter_rule_scope).toBeUndefined();

    const recoveryManual = getBody.recoveryArticles.find(
      (a) => a.id === 'filter-manual',
    );
    expect(recoveryManual?.hide_reason).toBe('manual_hide');
    expect(recoveryManual?.filter_rule_match).toBeUndefined();
    expect(recoveryManual?.filter_rule_type).toBeUndefined();
    expect(recoveryManual?.filter_rule_scope).toBeUndefined();

    const recoveryRejected = getBody.recoveryArticles.find(
      (a) => a.id === 'filter-rejected',
    );
    expect(recoveryRejected?.hide_reason).toBe('rejected');
    expect(recoveryRejected?.filter_rule_match).toBeUndefined();
    expect(recoveryRejected?.filter_rule_type).toBeUndefined();
    expect(recoveryRejected?.filter_rule_scope).toBeUndefined();

    const visibleArticle = getBody.articles.find(
      (a) => a.id === 'filter-visible',
    );
    expect(visibleArticle?.filter_rule_match).toBeUndefined();

    const postRes = await POST({
      locals: { sessionId: 'sess-filter-attr-post' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: [
            'filter-recovery',
            'filter-saved',
            'filter-empty-rule',
            'filter-manual',
            'filter-rejected',
            'filter-visible',
          ],
        }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { articles: OfflineArticle[] };
    const postById = new Map(postBody.articles.map((a) => [a.id, a]));

    expect(postById.get('filter-recovery')?.filter_rule_match).toBe(
      'sponsored',
    );
    expect(postById.get('filter-recovery')?.filter_rule_type).toBe('block');
    expect(postById.get('filter-recovery')?.filter_rule_scope).toBe('feed');
    expect(postById.get('filter-saved')?.filter_rule_match).toBe('must-have');
    expect(postById.get('filter-saved')?.filter_rule_type).toBe('keep');
    expect(postById.get('filter-saved')?.filter_rule_scope).toBe('global');
    expect(
      postById.get('filter-empty-rule')?.filter_rule_match,
    ).toBeUndefined();
    expect(postById.get('filter-empty-rule')?.filter_rule_type).toBeUndefined();
    expect(
      postById.get('filter-empty-rule')?.filter_rule_scope,
    ).toBeUndefined();
    expect(postById.get('filter-manual')?.filter_rule_match).toBeUndefined();
    expect(postById.get('filter-rejected')?.filter_rule_match).toBeUndefined();
    expect(postById.get('filter-visible')?.filter_rule_match).toBeUndefined();
  });

  it('evaluates unreadDiversityCte at most once across unreadLimit > 0, unreadLimit = 0, and zero saved unread cases while preserving diversified scores', async () => {
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();
    const oldPublished = now - 10 * 24 * 60 * 60 * 1000;

    const prolificFeedId = insertTestFeed(db, {
      id: 'feed-cte-prolific',
      title: 'CTE Prolific Feed',
      enabled: true,
    });
    const otherFeedId = insertTestFeed(db, {
      id: 'feed-cte-other',
      title: 'CTE Other Feed',
      enabled: true,
    });
    const disabledFeedId = insertTestFeed(db, {
      id: 'feed-cte-disabled',
      title: 'CTE Disabled Feed',
      enabled: false,
    });

    const insertScored = (params: {
      id: string;
      feedId: string;
      score: number;
      publishedAt?: number;
      read?: number;
      saved?: number;
      savedAt?: number | null;
      hidden?: number;
      rejected?: number;
      thumbsDown?: number;
      clearedAt?: number | null;
    }) => {
      const ts = params.publishedAt ?? oldPublished;
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, guid, url, title, summary, content,
          published_at, fetched_at, created_at, updated_at,
          read, saved, saved_at, hidden, rejected, thumbs_down, cleared_at,
          heuristic_score, combined_score
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        params.id,
        params.feedId,
        `guid-${params.id}`,
        `https://example.com/${params.id}`,
        `Title ${params.id}`,
        'Summary',
        '<p>Body</p>',
        ts,
        ts,
        now,
        now,
        params.read ?? 0,
        params.saved ?? 0,
        params.savedAt ?? null,
        params.hidden ?? 0,
        params.rejected ?? 0,
        params.thumbsDown ?? 0,
        params.clearedAt ?? null,
        params.score,
        params.score,
      );
    };

    const runInstrumentedGet = async () => {
      const origPrepare = db.prepare.bind(db);
      const cteSqls: string[] = [];
      const ctePlans: string[] = [];
      const savedPlans: string[] = [];

      const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
        sql: string,
      ) => {
        const stmt = origPrepare(sql);
        const isCteQuery = sql.includes('ranked_article_ids AS');
        const isSavedQuery =
          sql.includes('WHERE a.saved = 1') && sql.includes('LIMIT ?');
        if (!isCteQuery && !isSavedQuery) {
          return stmt;
        }
        const eqpStmt = origPrepare(`EXPLAIN QUERY PLAN ${sql}`);
        return new Proxy(stmt, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (prop === 'all') {
              return (...args: unknown[]) => {
                const plan = (
                  eqpStmt.all(...args) as Array<{ detail: string }>
                ).map((p) => p.detail);
                if (isCteQuery) {
                  cteSqls.push(sql);
                  ctePlans.push(...plan);
                }
                if (isSavedQuery) {
                  savedPlans.push(...plan);
                }
                return (val as (...a: unknown[]) => unknown).apply(
                  target,
                  args,
                );
              };
            }
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
      }) as typeof db.prepare);

      try {
        const res = await GET({
          locals: { sessionId: 'sess-cte-dedupe' },
        } as unknown as Parameters<typeof GET>[0]);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          articles: OfflineArticle[];
          savedArticles: OfflineArticle[];
        };
        return { body, cteSqls, ctePlans, savedPlans };
      } finally {
        prepareSpy.mockRestore();
      }
    };

    // Seed prolific feed:
    //   unsaved-1 (90, feed_rank=1 -> -0.0)
    //   saved-unread-2 (80, feed_rank=2 -> -2.5)
    //   unsaved-3 (70, feed_rank=3 -> -5.0)
    // Plus another enabled feed:
    //   other-unsaved-1 (78, feed_rank=1 -> -0.0) -> ranks between unsaved-1 (90) and unsaved-3 (65)
    // Plus ineligible saved articles (must keep fallback rankingScoreExpression, no diversity penalty):
    //   saved-read (85), saved-disabled (60), saved-hidden (62), saved-rejected (64), saved-cleared (66)
    insertScored({ id: 'unsaved-1', feedId: prolificFeedId, score: 90 });
    insertScored({
      id: 'saved-unread-2',
      feedId: prolificFeedId,
      score: 80,
      saved: 1,
      savedAt: now - 1000,
    });
    insertScored({ id: 'unsaved-3', feedId: prolificFeedId, score: 70 });
    insertScored({ id: 'other-unsaved-1', feedId: otherFeedId, score: 78 });
    insertScored({
      id: 'saved-read',
      feedId: prolificFeedId,
      score: 85,
      read: 1,
      saved: 1,
      savedAt: now - 2000,
    });
    insertScored({
      id: 'saved-disabled',
      feedId: disabledFeedId,
      score: 60,
      saved: 1,
      savedAt: now - 3000,
    });
    insertScored({
      id: 'saved-hidden',
      feedId: prolificFeedId,
      score: 62,
      saved: 1,
      savedAt: now - 4000,
      hidden: 1,
    });
    insertScored({
      id: 'saved-rejected',
      feedId: prolificFeedId,
      score: 64,
      saved: 1,
      savedAt: now - 5000,
      rejected: 1,
    });
    insertScored({
      id: 'saved-cleared',
      feedId: prolificFeedId,
      score: 66,
      saved: 1,
      savedAt: now - 6000,
      clearedAt: now - 100,
    });

    // Case 1: unreadLimit > 0 and eligibleSavedUnreadIds is non-empty
    const case1 = await runInstrumentedGet();
    expect(case1.cteSqls).toHaveLength(1);
    expect(
      case1.ctePlans.filter((d) =>
        d.includes('MATERIALIZE ranked_article_ids'),
      ),
    ).toHaveLength(1);
    expect(case1.savedPlans.join('\n')).toContain('idx_articles_saved_order');
    expect(case1.savedPlans.join('\n')).not.toContain('ranked_article_ids');

    // Exact unread ordering: unsaved-1 (90) > other-unsaved-1 (78) > unsaved-3 (70 - 5 = 65)
    expect(case1.body.articles.map((a) => a.id)).toEqual([
      'unsaved-1',
      'other-unsaved-1',
      'unsaved-3',
    ]);
    const c1ById = new Map(
      [...case1.body.articles, ...case1.body.savedArticles].map((a) => [
        a.id,
        a.offline_rank_score as number,
      ]),
    );
    expect(
      c1ById.get('unsaved-1')! - c1ById.get('saved-unread-2')!,
    ).toBeCloseTo(12.5, 5);
    expect(
      c1ById.get('saved-unread-2')! - c1ById.get('unsaved-3')!,
    ).toBeCloseTo(12.5, 5);
    expect(
      c1ById.get('unsaved-1')! - c1ById.get('other-unsaved-1')!,
    ).toBeCloseTo(12.0, 5);
    expect(c1ById.get('unsaved-1')! - c1ById.get('saved-read')!).toBeCloseTo(
      5.0,
      5,
    );
    expect(
      c1ById.get('unsaved-1')! - c1ById.get('saved-disabled')!,
    ).toBeCloseTo(30.0, 5);
    expect(c1ById.get('unsaved-1')! - c1ById.get('saved-hidden')!).toBeCloseTo(
      28.0,
      5,
    );
    expect(
      c1ById.get('unsaved-1')! - c1ById.get('saved-rejected')!,
    ).toBeCloseTo(26.0, 5);
    expect(c1ById.get('unsaved-1')! - c1ById.get('saved-cleared')!).toBeCloseTo(
      24.0,
      5,
    );

    // Case 2: unreadLimit === 0 and eligibleSavedUnreadIds is non-empty
    const originalArticleLimit = DEFAULT_OFFLINE_LIMITS.articles;
    (DEFAULT_OFFLINE_LIMITS as { articles: number }).articles = 0;
    try {
      const case2 = await runInstrumentedGet();
      expect(case2.cteSqls).toHaveLength(1);
      const targetedPlan = case2.ctePlans.join('\n');
      expect(targetedPlan).toContain('idx_articles_canonical_url');
      expect(targetedPlan).toContain('idx_articles_feed_visible_rank');
      expect(case2.body.articles).toEqual([]);
      const c2Saved = new Map(
        case2.body.savedArticles.map((a) => [
          a.id,
          a.offline_rank_score as number,
        ]),
      );
      // saved-unread-2 still gets -2.5 penalty relative to saved-read (85 vs 77.5 => diff 7.5)
      expect(
        c2Saved.get('saved-read')! - c2Saved.get('saved-unread-2')!,
      ).toBeCloseTo(7.5, 5);
      expect(
        c2Saved.get('saved-read')! - c2Saved.get('saved-disabled')!,
      ).toBeCloseTo(25.0, 5);
    } finally {
      (DEFAULT_OFFLINE_LIMITS as { articles: number }).articles =
        originalArticleLimit;
    }

    // Mark the only eligible saved unread article as read so eligibleSavedUnreadIds is empty
    db.prepare(
      `UPDATE articles SET read = 1 WHERE id = 'saved-unread-2'`,
    ).run();

    // Case 3: unreadLimit > 0 and eligibleSavedUnreadIds is empty
    const case3 = await runInstrumentedGet();
    expect(case3.cteSqls).toHaveLength(1);
    // Now unsaved-3 moves from feed_rank=3 (-5.0) to feed_rank=2 (-2.5 => 67.5)
    expect(case3.body.articles.map((a) => a.id)).toEqual([
      'unsaved-1',
      'other-unsaved-1',
      'unsaved-3',
    ]);
    const c3ById = new Map(
      [...case3.body.articles, ...case3.body.savedArticles].map((a) => [
        a.id,
        a.offline_rank_score as number,
      ]),
    );
    expect(c3ById.get('unsaved-1')! - c3ById.get('unsaved-3')!).toBeCloseTo(
      22.5,
      5,
    );
    expect(c3ById.get('unsaved-1')! - c3ById.get('saved-read')!).toBeCloseTo(
      5.0,
      5,
    );

    // Case 4: unreadLimit === 0 and eligibleSavedUnreadIds is empty -> skip CTE completely
    (DEFAULT_OFFLINE_LIMITS as { articles: number }).articles = 0;
    try {
      const case4 = await runInstrumentedGet();
      expect(case4.cteSqls).toHaveLength(0);
      expect(case4.body.articles).toEqual([]);
      expect(case4.body.savedArticles.length).toBeGreaterThanOrEqual(5);
      for (const row of case4.body.savedArticles) {
        expect(Number.isFinite(row.offline_rank_score)).toBe(true);
      }
    } finally {
      (DEFAULT_OFFLINE_LIMITS as { articles: number }).articles =
        originalArticleLimit;
    }
  });

  it('bypasses HTTP 304 on simulated server rollback when X-Offline-State-Anchor is missing from server history', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    insertTestFeed(db, {
      id: 'rollback-etag-feed',
      url: 'https://rollback.example/rss.xml',
      title: 'Rollback Feed',
    });
    insertTestArticle(db, {
      id: 'rollback-etag-art',
      feedId: 'rollback-etag-feed',
      url: 'https://rollback.example/1',
      title: 'Rollback Article',
      content: '<p>Body</p>',
      fetchedAt: now,
    });

    const initialRes = await GET({
      locals: { sessionId: 'sess-rollback-etag' },
      request: new Request('http://localhost/api/offline/articles'),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(initialRes.status).toBe(200);
    const etag = initialRes.headers.get('etag')!;
    expect(etag).toBeTruthy();

    // Client sends matching ETag + an anchor that no longer exists after a DB rollback.
    const rollbackRes = await GET({
      locals: { sessionId: 'sess-rollback-etag' },
      request: new Request('http://localhost/api/offline/articles', {
        headers: {
          'If-None-Match': etag,
          'X-Offline-State-Anchor': 'missing-anchor-after-restore',
        },
      }),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);

    expect(rollbackRes.status).toBe(200);
    expect(rollbackRes.headers.get('etag')).toBe(etag);
    const body = (await rollbackRes.json()) as {
      stateAnchorPresent?: boolean;
      articles: OfflineArticle[];
    };
    expect(body.stateAnchorPresent).toBe(false);
    expect(body.articles.map((a) => a.id)).toEqual(['rollback-etag-art']);
  });

  it('persists per-scope ETag in refreshOfflineArticleBodies, handles HTTP 304 without IndexedDB writes, and invalidates on failed writes or sign-out', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      activateOfflineUser,
      clearOfflinePrivateData,
      getCachedArticles,
      refreshOfflineArticleBodies,
    } = await import('#lib/offline/store.ts');
    const db = getDb();
    const now = 1_800_000_000_000;

    insertTestFeed(db, {
      id: 'client-etag-feed',
      url: 'https://client-etag.example/rss.xml',
      title: 'Client ETag Feed',
    });
    insertTestArticle(db, {
      id: 'client-etag-art-1',
      feedId: 'client-etag-feed',
      url: 'https://client-etag.example/1',
      title: 'Client ETag Article 1',
      content: '<p>Cached body</p>',
      fetchedAt: now,
    });

    await activateOfflineUser('etag-user');

    const sentHeaders: Array<Record<string, string>> = [];
    const statuses: number[] = [];
    const apiFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      sentHeaders.push(Object.fromEntries(headers.entries()));
      const req = new Request(
        typeof input === 'string' ? `http://localhost${input}` : String(input),
        {
          method: init?.method ?? 'GET',
          headers,
          body: init?.body,
        },
      );
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const res = await GET({
          locals: { sessionId: 'sess-client-etag' },
          request: req,
          url: new URL(req.url),
        } as never);
        statuses.push(res.status);
        return res;
      } finally {
        clock.mockRestore();
      }
    };

    // 1. Cold cache: no If-None-Match sent -> 200 -> ETag stored
    expect(await refreshOfflineArticleBodies('etag-user', apiFetch)).toBe(true);
    expect(statuses).toEqual([200]);
    expect(sentHeaders[0]['if-none-match']).toBeUndefined();
    const storedEtag = memory.meta.get('snapshot-etag:etag-user');
    expect(typeof storedEtag).toBe('string');
    expect(String(storedEtag)).toMatch(/^W\/"[0-9a-f]{64}"$/);
    expect((await getCachedArticles('etag-user')).map((a) => a.id)).toEqual([
      'client-etag-art-1',
    ]);

    // 2. Warm unchanged cache: sends If-None-Match -> 304 -> no article/digest IndexedDB writes
    const putRecordsSpy = vi.spyOn(memory, 'putRecords');
    const replaceRecordsSpy = vi.spyOn(memory, 'replaceRecords');
    expect(await refreshOfflineArticleBodies('etag-user', apiFetch)).toBe(true);
    expect(statuses).toEqual([200, 304]);
    expect(sentHeaders[1]['if-none-match']).toBe(storedEtag);
    expect(putRecordsSpy).not.toHaveBeenCalled();
    expect(replaceRecordsSpy).not.toHaveBeenCalled();
    putRecordsSpy.mockRestore();
    replaceRecordsSpy.mockRestore();

    // 3. Zero cached articles in IndexedDB (cold cache with stale ETag in meta):
    // clears stored ETag and fetches full HTTP 200 without If-None-Match.
    memory.stores.get('articles')!.clear();
    expect(await refreshOfflineArticleBodies('etag-user', apiFetch)).toBe(true);
    expect(statuses).toEqual([200, 304, 200]);
    expect(sentHeaders[2]['if-none-match']).toBeUndefined();
    expect(memory.meta.get('snapshot-etag:etag-user')).toBe(storedEtag);

    // Rejecting the article transaction must invalidate the previous validator.
    db.prepare('UPDATE articles SET title = ? WHERE id = ?').run(
      'Updated title',
      'client-etag-art-1',
    );
    const failedWrite = vi
      .spyOn(memory, 'replaceRecords')
      .mockRejectedValueOnce(new Error('article write failed'));
    try {
      await expect(
        refreshOfflineArticleBodies('etag-user', apiFetch),
      ).rejects.toThrow('article write failed');
      expect(memory.meta.get('snapshot-etag:etag-user')).toBe('');
    } finally {
      failedWrite.mockRestore();
    }
    expect(await refreshOfflineArticleBodies('etag-user', apiFetch)).toBe(true);
    expect(sentHeaders[4]['if-none-match']).toBeUndefined();
    expect((await getCachedArticles('etag-user'))[0].title).toBe(
      'Updated title',
    );

    // Overlapping refreshes run in turn, so the second one reuses the ETag
    // stored by the first instead of downloading the snapshot again.
    db.prepare('UPDATE articles SET title = ? WHERE id = ?').run(
      'Overlapping title',
      'client-etag-art-1',
    );
    const before = statuses.length;
    await Promise.all([
      refreshOfflineArticleBodies('etag-user', apiFetch),
      refreshOfflineArticleBodies('etag-user', apiFetch),
    ]);
    expect(statuses.slice(before)).toEqual([200, 304]);
    statuses.length = before;
    sentHeaders.length = before;

    // Sign-out during an in-flight 304 must discard the response and validator.
    const signedOut = await refreshOfflineArticleBodies(
      'etag-user',
      async (input, init) => {
        const response = await apiFetch(input, init);
        await clearOfflinePrivateData();
        return response;
      },
    );
    expect(signedOut).toBe(false);
    expect(memory.meta.get('snapshot-etag:etag-user')).toBeUndefined();
    await activateOfflineUser('etag-user');
    expect(await refreshOfflineArticleBodies('etag-user', apiFetch)).toBe(true);
    expect(statuses).toEqual([200, 304, 200, 200, 200, 304, 200]);
    expect(sentHeaders[6]['if-none-match']).toBeUndefined();
  });

  it('keeps the ETag while only time-decayed values move, until the next day', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const DAY_MS = 86_400_000;
    const t0 = 20_000 * DAY_MS + 3_600_000;
    insertTestFeed(db, {
      id: 'decay-feed',
      url: 'https://decay.example/rss.xml',
      title: 'Decay Feed',
    });
    insertTestArticle(db, {
      id: 'decay-art',
      feedId: 'decay-feed',
      url: 'https://decay.example/1',
      title: 'Decay Article',
      publishedAt: t0 - 10 * DAY_MS,
      fetchedAt: t0 - 10 * DAY_MS,
    });
    const clock = vi.spyOn(Date, 'now');
    const get = async (now: number, etag?: string) => {
      clock.mockReturnValue(now);
      return await GET({
        locals: { sessionId: 'sess-decay' },
        request: new Request('http://localhost/api/offline/articles', {
          headers: etag ? { 'If-None-Match': etag } : {},
        }),
        url: new URL('http://localhost/api/offline/articles'),
      } as never);
    };
    try {
      const first = await get(t0);
      const etag = first.headers.get('etag')!;
      expect((await get(t0 + 3_600_000, etag)).status).toBe(304);
      expect((await get(t0 + DAY_MS, etag)).status).toBe(200);

      db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run('decay-art');
      expect((await get(t0 + 3_600_000, etag)).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });

  it('changes the ETag for every kind of change to what the snapshot contains', async () => {
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const db = testDb.db;
    const DAY_MS = 86_400_000;
    let now = 20_000 * DAY_MS + 3_600_000;
    const feedId = insertTestFeed(db, {
      id: 'kind-feed',
      url: 'https://kind.example/rss.xml',
      title: 'Kind Feed',
      now,
    });
    for (const id of ['kind-a', 'kind-b']) {
      insertTestArticle(db, {
        id,
        feedId,
        url: `https://kind.example/${id}`,
        title: `Story ${id}`,
        content: '<p>Body</p>',
        publishedAt: now - 2 * DAY_MS,
        fetchedAt: now - 2 * DAY_MS,
        now,
      });
    }
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const get = (etag: string) =>
      GET({
        locals: { sessionId: 'sess-kinds' },
        request: new Request('http://localhost/api/offline/articles', {
          headers: { 'If-None-Match': etag },
        }),
        url: new URL('http://localhost/api/offline/articles'),
      } as never);
    try {
      let etag = (await get('none')).headers.get('etag')!;
      const statusAfter = async (change: () => unknown) => {
        await change();
        const res = await get(etag);
        etag = res.headers.get('etag')!;
        // The new tag must be stable, or the next step would prove nothing.
        expect((await get(etag)).status).toBe(304);
        return res.status;
      };
      const sql = (statement: string) => () => db.prepare(statement).run();
      const article = (set: string) =>
        sql(`UPDATE articles SET ${set} WHERE id = 'kind-a'`);
      const feed = (set: string) =>
        sql(`UPDATE feeds SET ${set} WHERE id = 'kind-feed'`);

      const changes: Array<[string, () => unknown]> = [
        ['read', article('read = 1, read_at = 1')],
        ['unread', article('read = 0, read_at = NULL')],
        ['save', article('saved = 1, saved_at = 1')],
        ['unsave', article('saved = 0, saved_at = NULL')],
        ['hide', article('hidden = 1, hidden_at = 1')],
        ['unhide', article('hidden = 0, hidden_at = NULL')],
        ['thumbs up', article('thumbs_up = 1')],
        ['reading progress', article('reading_progress_ratio = 0.5')],
        [
          'tag',
          sql(`INSERT INTO article_tags (article_id, tag, normalized_tag, created_at)
               VALUES ('kind-a', 'Later', 'later', 1)`),
        ],
        ['untag', sql('DELETE FROM article_tags')],
        ['ranking', article('combined_score = 90')],
        ['content', article("content = '<p>Full text</p>'")],
        ['feed title', feed("title = 'Renamed'")],
        ['feed category', feed("category = 'News'")],
        ['feed open mode', feed("open_mode = 'original'")],
        ['feed paused', feed('enabled = 0')],
        ['feed resumed', feed('enabled = 1')],
        ['feed hidden globally', feed('hide_globally = 1')],
        ['feed shown globally', feed('hide_globally = 0')],
        ['feed snoozed', feed(`snoozed_until = ${now + 60_000}`)],
        ['snooze expiry, no writes', () => (now += 120_000)],
        [
          'new article',
          () =>
            insertTestArticle(db, {
              id: 'kind-new',
              feedId,
              url: 'https://kind.example/new',
              title: 'Arrived later',
              publishedAt: now,
              fetchedAt: now,
              now,
            }),
        ],
        [
          'digest',
          () =>
            getWeeklyDigestArticles({ now, windowDays: 7, forceRefresh: true }),
        ],
        ['day rollover, no writes', () => (now += DAY_MS)],
      ];
      const statuses: Array<[string, number]> = [];
      for (const [kind, change] of changes) {
        statuses.push([kind, await statusAfter(change)]);
      }
      expect(statuses).toEqual(changes.map(([kind]) => [kind, 200]));

      // Highlights are not part of the snapshot, so there is nothing to resend.
      expect(
        await statusAfter(
          sql(`INSERT INTO article_highlights (id, article_id, quote_text, created_at, updated_at)
               VALUES ('kind-mark', 'kind-a', 'Body', 1, 1)`),
        ),
      ).toBe(304);
    } finally {
      clock.mockRestore();
    }
  });

  it('refreshes a saved score at a freshness step even when the snapshot order stays the same', async () => {
    const db = testDb.db;
    const start = Date.UTC(2026, 8, 7, 8);
    const hour = 3_600_000;
    const feedId = insertTestFeed(db);
    insertTestArticle(db, {
      id: 'clock-saved',
      feedId,
      saved: true,
      heuristicScore: 50,
      now: start - 23 * hour,
    });
    let now = start;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const read = (etag?: string) =>
      GET({
        locals: { sessionId: 'test' },
        request: new Request('http://localhost/api/offline/articles', {
          headers: etag ? { 'If-None-Match': etag } : {},
        }),
      } as never);
    try {
      const first = await read();
      const etag = first.headers.get('etag')!;
      const score = (await first.json()).savedArticles[0].offline_rank_score;
      now += 30000;
      expect((await read(etag)).status).toBe(304);
      now += 2 * hour;
      const updated = await read(etag);
      expect(updated.status).toBe(200);
      expect(
        (await updated.json()).savedArticles[0].offline_rank_score,
      ).toBeLessThan(score - 3);
      expect((await read(updated.headers.get('etag')!)).status).toBe(304);
    } finally {
      clock.mockRestore();
    }
  });

  it('invalidates ETag and serves HTTP 200 on a fixed database when the clock advances across a ranking recency boundary', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const HOUR_MS = 3_600_000;
    const t0 = 1_800_000_000_000;

    insertTestFeed(db, {
      id: 'clock-feed-a',
      url: 'https://clock-a.example/rss.xml',
      title: 'Clock Feed A',
    });
    insertTestFeed(db, {
      id: 'clock-feed-b',
      url: 'https://clock-b.example/rss.xml',
      title: 'Clock Feed B',
    });

    // At t0:
    // - fresh-art is 23h old (+8 recency boost) with score 50 -> ~58
    // - steady-art is 40h old (+4 recency boost) with score 52 -> ~56
    // Ordering at t0: ['fresh-art', 'steady-art']
    //
    // At t0 + 2h (ZERO DB writes):
    // - fresh-art is 25h old (crosses 24h boundary -> +4 boost) -> ~54
    // - steady-art is 42h old (still +4 boost) -> ~56
    // Ordering at t0 + 2h: ['steady-art', 'fresh-art']
    insertTestArticle(db, {
      id: 'fresh-art',
      feedId: 'clock-feed-a',
      url: 'https://clock-a.example/1',
      title: 'Fresh Article Crossing 24h Boundary',
      content: '<p>Fresh body</p>',
      publishedAt: t0 - 23 * HOUR_MS,
      fetchedAt: t0 - 23 * HOUR_MS,
      heuristicScore: 50,
    });
    insertTestArticle(db, {
      id: 'steady-art',
      feedId: 'clock-feed-b',
      url: 'https://clock-b.example/1',
      title: 'Steady Article Staying in 72h Bucket',
      content: '<p>Steady body</p>',
      publishedAt: t0 - 40 * HOUR_MS,
      fetchedAt: t0 - 40 * HOUR_MS,
      heuristicScore: 52,
    });

    let currentNow = t0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentNow);
    try {
      // 1. Initial GET at t0 -> 200 with ['fresh-art', 'steady-art']
      const res1 = await GET({
        locals: { sessionId: 'sess-clock-boundary' },
        request: new Request('http://localhost/api/offline/articles'),
        url: new URL('http://localhost/api/offline/articles'),
      } as never);
      expect(res1.status).toBe(200);
      const etag1 = res1.headers.get('etag');
      expect(etag1).toMatch(/^W\/"[0-9a-f]{64}"$/);
      const body1 = (await res1.json()) as { articles: OfflineArticle[] };
      expect(body1.articles.map((a) => a.id)).toEqual([
        'fresh-art',
        'steady-art',
      ]);

      // 2. Same clock and database -> 304
      currentNow = t0;
      const res2 = await GET({
        locals: { sessionId: 'sess-clock-boundary' },
        request: new Request('http://localhost/api/offline/articles', {
          headers: { 'If-None-Match': etag1!.replace(/^W\//, '') },
        }),
        url: new URL('http://localhost/api/offline/articles'),
      } as never);
      expect(res2.status).toBe(304);
      expect(await res2.text()).toBe('');
      expect(res2.headers.get('etag')).toBe(etag1);

      // 3. Clock advance across 24h ranking boundary (+2h, ZERO DB writes) -> 200 with swapped order & new ETag
      currentNow = t0 + 2 * HOUR_MS;
      const res3 = await GET({
        locals: { sessionId: 'sess-clock-boundary' },
        request: new Request('http://localhost/api/offline/articles', {
          headers: { 'If-None-Match': etag1! },
        }),
        url: new URL('http://localhost/api/offline/articles'),
      } as never);
      expect(res3.status).toBe(200);
      const etag2 = res3.headers.get('etag');
      expect(etag2).toMatch(/^W\/"[0-9a-f]{64}"$/);
      expect(etag2).not.toBe(etag1);
      const body3 = (await res3.json()) as { articles: OfflineArticle[] };
      expect(body3.articles.map((a) => a.id)).toEqual([
        'steady-art',
        'fresh-art',
      ]);

      // 4. Subsequent request with updated ETag at t0 + 2h -> 304
      currentNow = t0 + 2 * HOUR_MS;
      const res4 = await GET({
        locals: { sessionId: 'sess-clock-boundary' },
        request: new Request('http://localhost/api/offline/articles', {
          headers: { 'If-None-Match': etag2! },
        }),
        url: new URL('http://localhost/api/offline/articles'),
      } as never);
      expect(res4.status).toBe(304);
      expect(res4.headers.get('etag')).toBe(etag2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('returns reading checkpoints and ready AI summary fallback on POST /api/offline/articles and preserves them when caching SSE upgrades', async () => {
    const { POST } = await import('./+server');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { activateOfflineUser, cacheArticles, getCachedArticleById } =
      await import('#lib/offline/store.ts');
    const db = getDb();
    const now = Date.now();

    insertTestFeed(db, {
      id: 'post-parity-feed',
      url: 'https://post-parity.example/rss.xml',
      title: 'Post Parity Feed',
    });

    insertTestArticle(db, {
      id: 'post-ready-ai',
      feedId: 'post-parity-feed',
      url: 'https://post-parity.example/ready-ai',
      title: 'Ready AI Summary Article',
      summary: 'Raw RSS summary that should not win.',
      content: '<p>Full crawled article body.</p>',
      saved: 1,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
    });
    db.prepare(
      `UPDATE articles
          SET body_origin = 'crawled',
              reading_progress_ratio = 0.42,
              reading_checkpoint_heading_id = 'architecture',
              reading_checkpoint_heading_text = 'Architecture',
              reading_checkpoint_updated_at = ?
        WHERE id = 'post-ready-ai'`,
    ).run(now - 2_000);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, created_at)
       VALUES ('am-post-ready', 'post-ready-ai', '  Ready AI summary from metadata.  ', 'ready', ?)`,
    ).run(now - 1_000);

    insertTestArticle(db, {
      id: 'post-whitespace-ai',
      feedId: 'post-parity-feed',
      url: 'https://post-parity.example/whitespace-ai',
      title: 'Whitespace AI Summary Article',
      summary: 'Raw fallback for whitespace AI summary.',
      content: '<p>Body</p>',
      publishedAt: now - 9_000,
      fetchedAt: now - 9_000,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, created_at)
       VALUES ('am-post-ws', 'post-whitespace-ai', '     ', 'ready', ?)`,
    ).run(now - 1_000);

    insertTestArticle(db, {
      id: 'post-pending-ai',
      feedId: 'post-parity-feed',
      url: 'https://post-parity.example/pending-ai',
      title: 'Pending AI Summary Article',
      summary: 'Raw fallback for non-ready AI summary.',
      content: '<p>Body</p>',
      publishedAt: now - 8_000,
      fetchedAt: now - 8_000,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, created_at)
       VALUES ('am-post-pending', 'post-pending-ai', 'Should be ignored while pending.', 'pending', ?)`,
    ).run(now - 1_000);

    insertTestArticle(db, {
      id: 'post-no-ai',
      feedId: 'post-parity-feed',
      url: 'https://post-parity.example/no-ai',
      title: 'No AI Metadata Article',
      summary: 'Raw fallback without metadata row.',
      content: '<p>Body</p>',
      publishedAt: now - 7_000,
      fetchedAt: now - 7_000,
    });

    const postRes = await POST({
      locals: { sessionId: 'sess-post-parity' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: [
            'post-ready-ai',
            'post-whitespace-ai',
            'post-pending-ai',
            'post-no-ai',
          ],
        }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as {
      articles: OfflineArticle[];
    };
    const byId = new Map(postBody.articles.map((row) => [row.id, row]));

    expect(byId.get('post-ready-ai')).toMatchObject({
      summary: 'Ready AI summary from metadata.',
      reading_progress_ratio: 0.42,
      reading_checkpoint_heading_id: 'architecture',
      reading_checkpoint_heading_text: 'Architecture',
      reading_checkpoint_updated_at: now - 2_000,
    });
    expect(byId.get('post-whitespace-ai')).toMatchObject({
      summary: 'Raw fallback for whitespace AI summary.',
      reading_progress_ratio: null,
      reading_checkpoint_heading_id: null,
      reading_checkpoint_heading_text: null,
      reading_checkpoint_updated_at: null,
    });
    expect(byId.get('post-pending-ai')).toMatchObject({
      summary: 'Raw fallback for non-ready AI summary.',
      reading_progress_ratio: null,
      reading_checkpoint_heading_id: null,
      reading_checkpoint_heading_text: null,
      reading_checkpoint_updated_at: null,
    });
    expect(byId.get('post-no-ai')).toMatchObject({
      summary: 'Raw fallback without metadata row.',
      reading_progress_ratio: null,
      reading_checkpoint_heading_id: null,
      reading_checkpoint_heading_text: null,
      reading_checkpoint_updated_at: null,
    });

    // Simulate SSE reconcileCachedReaderArticle caching the POST response over a previously cached article
    await activateOfflineUser('sse-user');
    await cacheArticles('sse-user', [
      {
        id: 'post-ready-ai',
        feed_id: 'post-parity-feed',
        url: 'https://post-parity.example/ready-ai',
        title: 'Ready AI Summary Article',
        summary: 'Ready AI summary from metadata.',
        content: '<p>Short feed excerpt.</p>',
        body_origin: 'feed',
        saved: true,
        reading_progress_ratio: 0.2,
        reading_checkpoint_heading_id: 'intro',
        reading_checkpoint_heading_text: 'Intro',
        reading_checkpoint_updated_at: now - 4_000,
      },
    ]);
    await cacheArticles('sse-user', [byId.get('post-ready-ai')!]);

    const cached = await getCachedArticleById('sse-user', 'post-ready-ai');
    expect(cached).toMatchObject({
      summary: 'Ready AI summary from metadata.',
      content: '<p>Full crawled article body.</p>',
      body_origin: 'crawled',
      reading_progress_ratio: 0.42,
      reading_checkpoint_heading_id: 'architecture',
      reading_checkpoint_heading_text: 'Architecture',
      reading_checkpoint_updated_at: now - 2_000,
    });
  });

  it('returns normalized language and feed_language on both GET and POST offline article payloads', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { GET, POST } = await import('./+server.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, language, created_at, updated_at)
       VALUES ('feed-off-lang', 'https://offline-lang.example/feed.xml', 'RTL Feed', 'ar-eg', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, language, saved, saved_at, fetched_at, created_at, updated_at)
       VALUES ('art-off-lang-1', 'feed-off-lang', 'https://offline-lang.example/1', 'Arabic Story', 'Summary', '<p>Body</p>', 'he-il', 1, ?, ?, ?, ?)`,
    ).run(now, now, now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, language, saved, saved_at, fetched_at, created_at, updated_at)
       VALUES ('art-off-lang-2', 'feed-off-lang', 'https://offline-lang.example/2', 'Invalid Lang Story', 'Summary', '<p>Body</p>', 'und', 0, NULL, ?, ?, ?)`,
    ).run(now - 1000, now - 1000, now - 1000);

    const getRes = await GET({
      locals: { sessionId: 'sess-off-lang' },
      request: new Request('http://localhost/api/offline/articles'),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      articles: OfflineArticle[];
      savedArticles?: OfflineArticle[];
    };
    const combinedGet = [
      ...(getBody.articles ?? []),
      ...(getBody.savedArticles ?? []),
    ];
    const art1 = combinedGet.find((a) => a.id === 'art-off-lang-1');
    const art2 = combinedGet.find((a) => a.id === 'art-off-lang-2');
    expect(art1?.language).toBe('he-IL');
    expect(art1?.feed_language).toBe('ar-EG');
    expect(art2?.language).toBeNull();
    expect(art2?.feed_language).toBe('ar-EG');

    const postRes = await POST({
      locals: { sessionId: 'sess-off-lang' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['art-off-lang-1', 'art-off-lang-2'] }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { articles: OfflineArticle[] };
    const postArt1 = postBody.articles.find((a) => a.id === 'art-off-lang-1');
    const postArt2 = postBody.articles.find((a) => a.id === 'art-off-lang-2');
    expect(postArt1?.language).toBe('he-IL');
    expect(postArt1?.feed_language).toBe('ar-EG');
    expect(postArt2?.language).toBeNull();
    expect(postArt2?.feed_language).toBe('ar-EG');
  });

  it('returns enclosure_url, enclosure_type, enclosure_kind, and enclosure_length on both GET and POST', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { GET, POST } = await import('./+server.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, created_at, updated_at)
       VALUES ('feed-off-enc', 'https://podcast.example/feed.xml', 'Podcast Feed', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content,
         enclosure_url, enclosure_type, enclosure_kind, enclosure_length, enclosure_duration_seconds,
         saved, saved_at, fetched_at, created_at, updated_at
       )
       VALUES (
         'art-off-enc-audio', 'feed-off-enc', 'https://podcast.example/ep1', 'Episode 1', '', '',
         'https://cdn.podcast.example/ep1.mp3', 'audio/mpeg', 'audio', 15728640, 2520,
         1, ?, ?, ?, ?
       )`,
    ).run(now, now, now, now);
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content,
         enclosure_url, enclosure_type, enclosure_kind, enclosure_length, enclosure_duration_seconds,
         saved, saved_at, fetched_at, created_at, updated_at
       )
       VALUES (
         'art-off-enc-video', 'feed-off-enc', 'https://podcast.example/ep2', 'Episode 2', 'Video notes', '<p>Video notes</p>',
         'https://cdn.podcast.example/ep2.mp4', 'video/mp4', 'video', 41943040, 4320,
         0, NULL, ?, ?, ?
       )`,
    ).run(now - 1000, now - 1000, now - 1000);

    const getRes = await GET({
      locals: { sessionId: 'sess-off-enc' },
      request: new Request('http://localhost/api/offline/articles'),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      articles: OfflineArticle[];
      savedArticles?: OfflineArticle[];
    };
    const combinedGet = [
      ...(getBody.articles ?? []),
      ...(getBody.savedArticles ?? []),
    ];
    expect(combinedGet.find((a) => a.id === 'art-off-enc-audio')).toMatchObject(
      {
        enclosure_url: 'https://cdn.podcast.example/ep1.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_length: 15728640,
        enclosure_duration_seconds: 2520,
      },
    );
    expect(combinedGet.find((a) => a.id === 'art-off-enc-video')).toMatchObject(
      {
        enclosure_url: 'https://cdn.podcast.example/ep2.mp4',
        enclosure_type: 'video/mp4',
        enclosure_kind: 'video',
        enclosure_length: 41943040,
        enclosure_duration_seconds: 4320,
      },
    );

    const postRes = await POST({
      locals: { sessionId: 'sess-off-enc' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['art-off-enc-audio', 'art-off-enc-video'],
        }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { articles: OfflineArticle[] };
    expect(
      postBody.articles.find((a) => a.id === 'art-off-enc-audio'),
    ).toMatchObject({
      enclosure_url: 'https://cdn.podcast.example/ep1.mp3',
      enclosure_type: 'audio/mpeg',
      enclosure_kind: 'audio',
      enclosure_length: 15728640,
      enclosure_duration_seconds: 2520,
    });
    expect(
      postBody.articles.find((a) => a.id === 'art-off-enc-video'),
    ).toMatchObject({
      enclosure_url: 'https://cdn.podcast.example/ep2.mp4',
      enclosure_type: 'video/mp4',
      enclosure_kind: 'video',
      enclosure_length: 41943040,
      enclosure_duration_seconds: 4320,
    });
  });

  it('includes feed_hide_globally in GET and POST /api/offline/articles and excludes globally hidden feeds from eligibleSavedUnreadRows', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST } = await import('./+server.ts');
    const db = getDb();
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-global-visible',
      url: 'https://visible.example/rss.xml',
      title: 'Visible Feed',
      category: 'Tech',
      enabled: 1,
    });
    insertTestFeed(db, {
      id: 'feed-global-hidden',
      url: 'https://hidden-globally.example/rss.xml',
      title: 'Hidden Globally Feed',
      category: 'Tech',
      enabled: 1,
    });
    db.prepare('UPDATE feeds SET hide_globally = 1 WHERE id = ?').run(
      'feed-global-hidden',
    );

    insertTestArticle(db, {
      id: 'art-visible-unread',
      feedId: 'feed-global-visible',
      url: 'https://visible.example/1',
      title: 'Visible Unread',
      fetchedAt: now - 1_000,
      publishedAt: now - 1_000,
      combinedScore: 80,
    });
    insertTestArticle(db, {
      id: 'art-hidden-globally-unread',
      feedId: 'feed-global-hidden',
      url: 'https://hidden-globally.example/1',
      title: 'Hidden Globally Unread',
      fetchedAt: now - 2_000,
      publishedAt: now - 2_000,
      combinedScore: 95,
    });
    insertTestArticle(db, {
      id: 'art-hidden-globally-saved-unread',
      feedId: 'feed-global-hidden',
      url: 'https://hidden-globally.example/2',
      title: 'Hidden Globally Saved Unread',
      fetchedAt: now - 3_000,
      publishedAt: now - 3_000,
      saved: 1,
      combinedScore: 90,
    });

    const getRes = await GET({
      locals: { sessionId: 'sess-hide-globally' },
      request: new Request('http://localhost/api/offline/articles'),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
    };

    expect(getBody.articles.map((a) => a.id)).toEqual(['art-visible-unread']);
    expect(getBody.articles[0]?.feed_hide_globally).toBe(0);

    const savedHidden = getBody.savedArticles.find(
      (a) => a.id === 'art-hidden-globally-saved-unread',
    );
    expect(savedHidden).toBeDefined();
    expect(savedHidden?.feed_hide_globally).toBe(1);

    // When unreadLimit === 0 and the only saved unread row belongs to a globally hidden feed,
    // eligibleSavedUnreadRows must omit it so the unread diversity CTE is skipped completely.
    const originalLimit = DEFAULT_OFFLINE_LIMITS.articles;
    (DEFAULT_OFFLINE_LIMITS as { articles: number }).articles = 0;
    const cteSqls: string[] = [];
    const origPrepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (sql.includes('ranked_article_ids')) cteSqls.push(sql);
      return origPrepare(sql);
    }) as typeof db.prepare;
    try {
      const zeroLimitRes = await GET({
        locals: { sessionId: 'sess-hide-globally' },
        request: new Request('http://localhost/api/offline/articles'),
        url: new URL('http://localhost/api/offline/articles'),
      } as never);
      expect(zeroLimitRes.status).toBe(200);
      expect(cteSqls).toHaveLength(0);
    } finally {
      db.prepare = origPrepare;
      (DEFAULT_OFFLINE_LIMITS as { articles: number }).articles = originalLimit;
    }

    const postRes = await POST({
      locals: { sessionId: 'sess-hide-globally' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: [
            'art-visible-unread',
            'art-hidden-globally-unread',
            'art-hidden-globally-saved-unread',
          ],
        }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { articles: OfflineArticle[] };
    expect(
      postBody.articles.find((a) => a.id === 'art-visible-unread')
        ?.feed_hide_globally,
    ).toBe(0);
    expect(
      postBody.articles.find((a) => a.id === 'art-hidden-globally-unread')
        ?.feed_hide_globally,
    ).toBe(1);
    expect(
      postBody.articles.find((a) => a.id === 'art-hidden-globally-saved-unread')
        ?.feed_hide_globally,
    ).toBe(1);
  });

  it('projects feed_snoozed_until on POST /api/offline/articles targeted hydration', async () => {
    const { POST } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();
    const snoozedUntil = now + 24 * 60 * 60 * 1000;

    const snoozedFeedId = insertTestFeed(db, {
      id: 'feed-post-snoozed',
      title: 'Snoozed Feed',
      enabled: true,
    });
    db.prepare('UPDATE feeds SET snoozed_until = ? WHERE id = ?').run(
      snoozedUntil,
      snoozedFeedId,
    );
    const activeFeedId = insertTestFeed(db, {
      id: 'feed-post-active',
      title: 'Active Feed',
      enabled: true,
    });

    insertTestArticle(db, {
      id: 'art-post-snoozed',
      feedId: snoozedFeedId,
      title: 'Snoozed Story',
      url: 'https://example.com/post-snoozed',
    });
    insertTestArticle(db, {
      id: 'art-post-active',
      feedId: activeFeedId,
      title: 'Active Story',
      url: 'https://example.com/post-active',
    });

    const postRes = await POST({
      locals: { sessionId: 'sess-post-snooze' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['art-post-snoozed', 'art-post-active'],
        }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { articles: OfflineArticle[] };
    expect(
      postBody.articles.find((a) => a.id === 'art-post-snoozed')
        ?.feed_snoozed_until,
    ).toBe(snoozedUntil);
    expect(
      postBody.articles.find((a) => a.id === 'art-post-active')
        ?.feed_snoozed_until,
    ).toBeNull();
  });

  it('excludes active articles.snoozed_until from GET unread/briefing queries and projects snoozed_until on GET and POST', async () => {
    const { GET, POST } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();
    const futureSnooze = now + 24 * 60 * 60 * 1000;
    const pastSnooze = now - 60_000;

    const feedId = insertTestFeed(db, {
      id: 'feed-art-snooze-api',
      title: 'Article Snooze Feed',
      enabled: true,
    });

    insertTestArticle(db, {
      id: 'art-snooze-future-unread',
      feedId,
      title: 'Future Snoozed Unread',
      url: 'https://example.com/art-snooze-future-unread',
      read: 0,
      saved: 0,
    });
    insertTestArticle(db, {
      id: 'art-snooze-expired-unread',
      feedId,
      title: 'Expired Snoozed Unread',
      url: 'https://example.com/art-snooze-expired-unread',
      read: 0,
      saved: 0,
    });
    insertTestArticle(db, {
      id: 'art-snooze-future-saved',
      feedId,
      title: 'Future Snoozed Saved',
      url: 'https://example.com/art-snooze-future-saved',
      read: 0,
      saved: 1,
    });
    insertTestArticle(db, {
      id: 'art-snooze-active',
      feedId,
      title: 'Active Unread',
      url: 'https://example.com/art-snooze-active',
      read: 0,
      saved: 0,
    });

    db.prepare('UPDATE articles SET snoozed_until = ? WHERE id IN (?, ?)').run(
      futureSnooze,
      'art-snooze-future-unread',
      'art-snooze-future-saved',
    );
    db.prepare('UPDATE articles SET snoozed_until = ? WHERE id = ?').run(
      pastSnooze,
      'art-snooze-expired-unread',
    );

    const getRes = await GET({
      locals: { sessionId: 'sess-art-snooze-get' },
      request: new Request('http://localhost/api/offline/articles'),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
    };
    const getIds = getBody.articles.map((a) => a.id);
    expect(getIds).not.toContain('art-snooze-future-unread');
    expect(getIds).not.toContain('art-snooze-future-saved');
    expect(getIds).toContain('art-snooze-expired-unread');
    expect(getIds).toContain('art-snooze-active');
    expect(
      getBody.savedArticles.find((a) => a.id === 'art-snooze-future-saved')
        ?.snoozed_until,
    ).toBe(futureSnooze);
    expect(
      getBody.articles.find((a) => a.id === 'art-snooze-expired-unread')
        ?.snoozed_until,
    ).toBe(pastSnooze);
    expect(
      getBody.articles.find((a) => a.id === 'art-snooze-active')?.snoozed_until,
    ).toBeNull();

    const postRes = await POST({
      locals: { sessionId: 'sess-art-snooze-post' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['art-snooze-future-unread', 'art-snooze-active'],
        }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { articles: OfflineArticle[] };
    expect(
      postBody.articles.find((a) => a.id === 'art-snooze-future-unread')
        ?.snoozed_until,
    ).toBe(futureSnooze);
    expect(
      postBody.articles.find((a) => a.id === 'art-snooze-active')
        ?.snoozed_until,
    ).toBeNull();
  });

  it('attaches ordered user_tags across GET and POST /api/offline/articles and invalidates ETag on tag edits', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { addArticleTag, removeArticleTag, replaceArticleTags } =
      await import('#lib/server/article-tags.ts');
    const { POST } = await import('./+server');
    const db = getDb();
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-tags-offline',
      url: 'https://tags-offline.example/rss.xml',
      title: 'Tagged Feed',
      category: 'Systems',
    });

    insertTestArticle(db, {
      id: 'art-tags-unread',
      feedId: 'feed-tags-offline',
      url: 'https://tags-offline.example/unread',
      title: 'Unread Tagged',
      fetchedAt: now - 1_000,
      publishedAt: now - 1_000,
    });
    insertTestArticle(db, {
      id: 'art-tags-saved',
      feedId: 'feed-tags-offline',
      url: 'https://tags-offline.example/saved',
      title: 'Saved Tagged',
      saved: 1,
      fetchedAt: now - 2_000,
      publishedAt: now - 2_000,
    });
    insertTestArticle(db, {
      id: 'art-tags-history',
      feedId: 'feed-tags-offline',
      url: 'https://tags-offline.example/history',
      title: 'History Tagged',
      read: 1,
      fetchedAt: now - 3_000,
      publishedAt: now - 3_000,
    });
    insertTestArticle(db, {
      id: 'art-tags-recovery',
      feedId: 'feed-tags-offline',
      url: 'https://tags-offline.example/recovery',
      title: 'Recovery Tagged',
      hidden: 1,
      fetchedAt: now - 4_000,
      publishedAt: now - 4_000,
    });
    insertTestArticle(db, {
      id: 'art-tags-empty',
      feedId: 'feed-tags-offline',
      url: 'https://tags-offline.example/empty',
      title: 'Saved Untagged',
      saved: 1,
      fetchedAt: now - 5_000,
      publishedAt: now - 5_000,
    });

    replaceArticleTags(
      'art-tags-unread',
      ['systems', 'rust'],
      db,
      now - 10_000,
    );
    replaceArticleTags(
      'art-tags-saved',
      ['deep-dive', 'architecture'],
      db,
      now - 9_000,
    );
    replaceArticleTags('art-tags-history', ['archive'], db, now - 8_000);
    replaceArticleTags('art-tags-recovery', ['revisit'], db, now - 7_000);

    const firstGetRes = await GET({
      locals: { sessionId: 'sess-tags' },
      request: new Request('http://localhost/api/offline/articles'),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(firstGetRes.status).toBe(200);
    const firstEtag = firstGetRes.headers.get('ETag');
    expect(firstEtag).toBeTruthy();

    const firstBody = (await firstGetRes.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      historyArticles: OfflineArticle[];
      recoveryArticles: OfflineArticle[];
    };

    expect(
      firstBody.articles.find((a) => a.id === 'art-tags-unread')?.user_tags,
    ).toEqual(['systems', 'rust']);
    expect(
      firstBody.savedArticles.find((a) => a.id === 'art-tags-saved')?.user_tags,
    ).toEqual(['deep-dive', 'architecture']);
    expect(
      firstBody.savedArticles.find((a) => a.id === 'art-tags-empty')?.user_tags,
    ).toEqual([]);
    expect(
      firstBody.historyArticles.find((a) => a.id === 'art-tags-history')
        ?.user_tags,
    ).toEqual(['archive']);
    expect(
      firstBody.recoveryArticles.find((a) => a.id === 'art-tags-recovery')
        ?.user_tags,
    ).toEqual(['revisit']);

    // Conditional request with matching ETag returns 304 before any tag edit.
    const notModifiedRes = await GET({
      locals: { sessionId: 'sess-tags' },
      request: new Request('http://localhost/api/offline/articles', {
        headers: { 'If-None-Match': firstEtag! },
      }),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(notModifiedRes.status).toBe(304);

    // Editing tags invalidates the ETag and returns updated user_tags.
    addArticleTag('art-tags-saved', 'offline', db, now);
    const afterAddRes = await GET({
      locals: { sessionId: 'sess-tags' },
      request: new Request('http://localhost/api/offline/articles', {
        headers: { 'If-None-Match': firstEtag! },
      }),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(afterAddRes.status).toBe(200);
    const secondEtag = afterAddRes.headers.get('ETag');
    expect(secondEtag).toBeTruthy();
    expect(secondEtag).not.toBe(firstEtag);
    const afterAddBody = (await afterAddRes.json()) as {
      savedArticles: OfflineArticle[];
    };
    expect(
      afterAddBody.savedArticles.find((a) => a.id === 'art-tags-saved')
        ?.user_tags,
    ).toEqual(['deep-dive', 'architecture', 'offline']);

    // Removing a tag also changes the ETag.
    removeArticleTag('art-tags-saved', 'deep-dive', db);
    const afterRemoveRes = await GET({
      locals: { sessionId: 'sess-tags' },
      request: new Request('http://localhost/api/offline/articles', {
        headers: { 'If-None-Match': secondEtag! },
      }),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(afterRemoveRes.status).toBe(200);
    expect(afterRemoveRes.headers.get('ETag')).not.toBe(secondEtag);

    // POST /api/offline/articles returns user_tags for all requested IDs.
    const postRes = await POST({
      locals: { sessionId: 'sess-tags' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: [
            'art-tags-unread',
            'art-tags-saved',
            'art-tags-history',
            'art-tags-recovery',
            'art-tags-empty',
          ],
        }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { articles: OfflineArticle[] };
    expect(
      postBody.articles.find((a) => a.id === 'art-tags-unread')?.user_tags,
    ).toEqual(['systems', 'rust']);
    expect(
      postBody.articles.find((a) => a.id === 'art-tags-saved')?.user_tags,
    ).toEqual(['architecture', 'offline']);
    expect(
      postBody.articles.find((a) => a.id === 'art-tags-history')?.user_tags,
    ).toEqual(['archive']);
    expect(
      postBody.articles.find((a) => a.id === 'art-tags-recovery')?.user_tags,
    ).toEqual(['revisit']);
    expect(
      postBody.articles.find((a) => a.id === 'art-tags-empty')?.user_tags,
    ).toEqual([]);
  });

  it('includes note and note_updated_at in GET and POST offline snapshots and invalidates ETag when a note changes', async () => {
    const db = testDb.db;
    const feedId = insertTestFeed(db, {
      id: 'feed-notes',
      title: 'Notes Feed',
      url: 'https://notes.example.com/feed.xml',
    });
    insertTestArticle(db, {
      id: 'art-note-saved',
      feedId,
      title: 'Saved With Note',
      url: 'https://notes.example.com/1',
      saved: true,
      read: false,
      content: '<p>Saved article body</p>',
    });
    insertTestArticle(db, {
      id: 'art-note-unread',
      feedId,
      title: 'Unread Without Note',
      url: 'https://notes.example.com/2',
      saved: false,
      read: false,
      content: '<p>Unread article body</p>',
    });

    db.prepare(
      `UPDATE articles SET note = ?, note_updated_at = ? WHERE id = ?`,
    ).run('First saved takeaway', '2026-05-10T12:00:00.000Z', 'art-note-saved');

    const firstGet = await GET({
      locals: { sessionId: 'sess-notes' },
      request: new Request('http://localhost/api/offline/articles'),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(firstGet.status).toBe(200);
    const firstEtag = firstGet.headers.get('ETag');
    expect(firstEtag).toBeTruthy();

    const firstBody = (await firstGet.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
    };
    const savedRow = firstBody.savedArticles.find(
      (a) => a.id === 'art-note-saved',
    );
    expect(savedRow?.note).toBe('First saved takeaway');
    expect(savedRow?.note_updated_at).toBe('2026-05-10T12:00:00.000Z');
    const unreadRow = firstBody.articles.find(
      (a) => a.id === 'art-note-unread',
    );
    expect(unreadRow?.note).toBe('');
    expect(unreadRow?.note_updated_at).toBeNull();

    // Unchanged note returns 304 for matching ETag.
    const notModified = await GET({
      locals: { sessionId: 'sess-notes' },
      request: new Request('http://localhost/api/offline/articles', {
        headers: { 'If-None-Match': firstEtag! },
      }),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(notModified.status).toBe(304);

    // Editing the note invalidates the ETag and returns the updated fields.
    db.prepare(
      `UPDATE articles SET note = ?, note_updated_at = ? WHERE id = ?`,
    ).run(
      'Updated takeaway after edit',
      '2026-05-10T13:30:00.000Z',
      'art-note-saved',
    );
    const secondGet = await GET({
      locals: { sessionId: 'sess-notes' },
      request: new Request('http://localhost/api/offline/articles', {
        headers: { 'If-None-Match': firstEtag! },
      }),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(secondGet.status).toBe(200);
    const secondEtag = secondGet.headers.get('ETag');
    expect(secondEtag).toBeTruthy();
    expect(secondEtag).not.toBe(firstEtag);
    const secondBody = (await secondGet.json()) as {
      savedArticles: OfflineArticle[];
    };
    expect(
      secondBody.savedArticles.find((a) => a.id === 'art-note-saved'),
    ).toMatchObject({
      note: 'Updated takeaway after edit',
      note_updated_at: '2026-05-10T13:30:00.000Z',
    });

    // POST /api/offline/articles also returns note and note_updated_at.
    const postRes = await POST({
      locals: { sessionId: 'sess-notes' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['art-note-saved', 'art-note-unread'] }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { articles: OfflineArticle[] };
    expect(
      postBody.articles.find((a) => a.id === 'art-note-saved'),
    ).toMatchObject({
      note: 'Updated takeaway after edit',
      note_updated_at: '2026-05-10T13:30:00.000Z',
    });
    expect(
      postBody.articles.find((a) => a.id === 'art-note-unread')?.note,
    ).toBe('');
  });

  it('projects feed_default_sort in GET and POST and invalidates ETag when feeds.default_sort changes', async () => {
    const { GET, POST } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();
    const feedOldest = insertTestFeed(db, {
      id: 'feed-sort-oldest',
      title: 'Oldest Feed',
      defaultSort: 'oldest',
    });
    const feedDefault = insertTestFeed(db, {
      id: 'feed-sort-default',
      title: 'Default Sort Feed',
    });

    insertTestArticle(db, {
      id: 'art-sort-oldest',
      feedId: feedOldest,
      title: 'Oldest Feed Article',
      now,
    });
    insertTestArticle(db, {
      id: 'art-sort-default',
      feedId: feedDefault,
      title: 'Default Feed Article',
      now: now + 10,
    });

    const firstGet = await GET({
      locals: { sessionId: 'sess-feed-sort' },
      request: new Request('http://localhost/api/offline/articles'),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(firstGet.status).toBe(200);
    const firstEtag = firstGet.headers.get('ETag');
    expect(firstEtag).toBeTruthy();
    const firstBody = (await firstGet.json()) as {
      articles: OfflineArticle[];
    };
    expect(
      firstBody.articles.find((a) => a.id === 'art-sort-oldest')
        ?.feed_default_sort,
    ).toBe('oldest');
    expect(
      firstBody.articles.find((a) => a.id === 'art-sort-default')
        ?.feed_default_sort,
    ).toBeNull();

    // Unchanged ETag returns 304.
    const notModified = await GET({
      locals: { sessionId: 'sess-feed-sort' },
      request: new Request('http://localhost/api/offline/articles', {
        headers: { 'If-None-Match': firstEtag! },
      }),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(notModified.status).toBe(304);

    // Updating feeds.default_sort invalidates the ETag and returns the updated value.
    db.prepare('UPDATE feeds SET default_sort = ? WHERE id = ?').run(
      'newest',
      feedOldest,
    );
    const secondGet = await GET({
      locals: { sessionId: 'sess-feed-sort' },
      request: new Request('http://localhost/api/offline/articles', {
        headers: { 'If-None-Match': firstEtag! },
      }),
      url: new URL('http://localhost/api/offline/articles'),
    } as never);
    expect(secondGet.status).toBe(200);
    const secondEtag = secondGet.headers.get('ETag');
    expect(secondEtag).toBeTruthy();
    expect(secondEtag).not.toBe(firstEtag);
    const secondBody = (await secondGet.json()) as {
      articles: OfflineArticle[];
    };
    expect(
      secondBody.articles.find((a) => a.id === 'art-sort-oldest')
        ?.feed_default_sort,
    ).toBe('newest');

    // POST /api/offline/articles also projects feed_default_sort.
    const postRes = await POST({
      locals: { sessionId: 'sess-feed-sort' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['art-sort-oldest', 'art-sort-default'] }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { articles: OfflineArticle[] };
    expect(
      postBody.articles.find((a) => a.id === 'art-sort-oldest')
        ?.feed_default_sort,
    ).toBe('newest');
    expect(
      postBody.articles.find((a) => a.id === 'art-sort-default')
        ?.feed_default_sort,
    ).toBeNull();
  });
});
