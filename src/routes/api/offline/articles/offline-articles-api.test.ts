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
import { DEFAULT_OFFLINE_LIMITS } from '#lib/offline/types.ts';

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
    async putMetaValue(key: string, value: string | number) {
      meta.set(key, value);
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
  };
});

vi.mock('#lib/offline/db.ts', () => memory);
vi.mock('../../../lib/offline/db', () => memory);

describe('GET /api/offline/articles', () => {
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

  it('rejects unauthenticated requests with 401', async () => {
    const { GET } = await import('./+server');
    await expect(
      GET({ locals: { sessionId: null } } as never),
    ).rejects.toMatchObject({ status: 401 });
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

  it('preserves exact cached briefing articleIds and order across changed visibility and later backdated arrivals', async () => {
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();

    try {
      const feedId = insertTestFeed(db, {
        id: 'membership-feed',
        title: 'Membership Feed',
        now,
      });

      insertTestArticle(db, {
        id: 'art-order-1',
        feedId,
        title: 'Lead briefing story',
        summary: 'First story summary.',
        heuristicScore: 90,
        read: 0,
        saved: 0,
        publishedAt: now - 2 * 3_600_000,
        fetchedAt: now - 2 * 3_600_000,
        now,
      });
      insertTestArticle(db, {
        id: 'art-order-2',
        feedId,
        title: 'Second briefing story',
        summary: 'Second story summary.',
        heuristicScore: 80,
        read: 0,
        saved: 0,
        publishedAt: now - 3 * 3_600_000,
        fetchedAt: now - 3 * 3_600_000,
        now,
      });
      insertTestArticle(db, {
        id: 'art-order-3',
        feedId,
        title: 'Third briefing story',
        summary: 'Third story summary.',
        heuristicScore: 70,
        read: 0,
        saved: 0,
        publishedAt: now - 4 * 3_600_000,
        fetchedAt: now - 4 * 3_600_000,
        now,
      });

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now);
      const generated = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(generated.allArticles.map((a) => a.id)).toEqual([
        'art-order-1',
        'art-order-2',
        'art-order-3',
      ]);

      // Mutate visibility/triage after generation:
      // 1) art-order-1 is marked read, saved, and thumbs_up
      // 2) art-order-2 is hidden and disliked (would be excluded from a fresh query!)
      // 3) art-backdated-arrival arrives later with a backdated published_at inside the 7d window and higher score
      db.prepare(
        'UPDATE articles SET read = 1, saved = 1, thumbs_up = 1 WHERE id = ?',
      ).run('art-order-1');
      db.prepare(
        'UPDATE articles SET hidden = 1, thumbs_down = 1 WHERE id = ?',
      ).run('art-order-2');
      insertTestArticle(db, {
        id: 'art-backdated-arrival',
        feedId,
        title: 'Backdated arrival story',
        summary: 'Arrived after cache was generated.',
        heuristicScore: 99,
        read: 0,
        saved: 0,
        publishedAt: now - 3_600_000,
        fetchedAt: now + 10_000,
        now: now + 10_000,
      });

      aiSpy.mockClear();
      const res = await GET({ locals: { sessionId: 'sess' } } as never);
      expect(res.status).toBe(200);
      expect(aiSpy).not.toHaveBeenCalled();

      const body = (await res.json()) as {
        digests: Array<{
          id: string;
          payload: {
            totalArticles: number;
            allArticles: Array<{
              id: string;
              read: number;
              saved: number;
              hidden: number;
              thumbs_up?: number;
              thumbs_down?: number;
            }>;
          };
        }>;
      };
      const hydrated = body.digests.find((d) => d.id === 'briefing-7');
      expect(hydrated).toBeDefined();
      expect(hydrated?.payload.totalArticles).toBe(3);
      expect(hydrated?.payload.allArticles.map((a) => a.id)).toEqual([
        'art-order-1',
        'art-order-2',
        'art-order-3',
      ]);
      expect(hydrated?.payload.allArticles[0]).toMatchObject({
        id: 'art-order-1',
        read: 1,
        saved: 1,
        thumbs_up: 1,
      });
      expect(hydrated?.payload.allArticles[1]).toMatchObject({
        id: 'art-order-2',
        hidden: 1,
        thumbs_down: 1,
      });
    } finally {
      aiSpy.mockRestore();
    }
  });

  it('prefers ready AI summaries over stub RSS summaries across offline article pools', async () => {
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'ai-summary-feed',
      title: 'AI Summary Feed',
      now,
    });

    insertTestArticle(db, {
      id: 'art-ai-read-briefing',
      feedId,
      title: 'Read Briefing Story With AI Summary',
      summary: '<p>Read thread</p>',
      content: '',
      heuristicScore: 92,
      read: 1,
      saved: 0,
      publishedAt: now - 2 * 3_600_000,
      fetchedAt: now - 2 * 3_600_000,
      now,
    });
    insertTestArticle(db, {
      id: 'art-ai-saved',
      feedId,
      title: 'Saved Story With AI Summary',
      summary: '<p>Comments</p>',
      content: '',
      heuristicScore: 88,
      read: 1,
      saved: 1,
      publishedAt: now - 3 * 3_600_000,
      fetchedAt: now - 3 * 3_600_000,
      now,
    });
    insertTestArticle(db, {
      id: 'art-ai-unread',
      feedId,
      title: 'Unread Story With AI Summary',
      summary: '<p>Comments</p>',
      content: '',
      heuristicScore: 85,
      read: 0,
      saved: 0,
      publishedAt: now - 4 * 3_600_000,
      fetchedAt: now - 4 * 3_600_000,
      now,
    });
    insertTestArticle(db, {
      id: 'art-ai-recovery',
      feedId,
      title: 'Recovery Story With AI Summary',
      summary: '<p>Comments</p>',
      content: '',
      heuristicScore: 60,
      read: 0,
      saved: 0,
      hidden: 1,
      publishedAt: now - 5 * 3_600_000,
      fetchedAt: now - 5 * 3_600_000,
      now,
    });

    const insertAiMeta = db.prepare(
      `INSERT INTO article_ai_metadata (
        id, article_id, summary, topics, quality_score, analysis_status, processed_at, created_at
      ) VALUES (?, ?, ?, '["systems"]', 90, ?, ?, ?)`,
    );
    insertAiMeta.run(
      'meta-read-briefing',
      'art-ai-read-briefing',
      'Clean synthesized AI summary for read briefing story.',
      'ready',
      now,
      now,
    );
    insertAiMeta.run(
      'meta-saved',
      'art-ai-saved',
      'Clean synthesized AI summary for saved story.',
      'ready',
      now,
      now,
    );
    insertAiMeta.run(
      'meta-recovery',
      'art-ai-recovery',
      'Clean synthesized AI summary for recovery story.',
      'ready',
      now,
      now,
    );
    // Non-ready metadata should NOT shadow the RSS summary
    insertAiMeta.run(
      'meta-unread-err',
      'art-ai-unread',
      'Stale failed draft that must be ignored.',
      'error',
      now,
      now,
    );

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
    ).run(now);
    await getWeeklyDigestArticles({ now, windowDays: 7 });

    const res = await GET({ locals: { sessionId: 'sess' } } as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      articles: Array<{ id: string; summary?: string | null }>;
      savedArticles: Array<{ id: string; summary?: string | null }>;
      recoveryArticles: Array<{
        id: string;
        summary?: string | null;
        hide_reason?: string | null;
      }>;
    };

    expect(
      body.articles.find((a) => a.id === 'art-ai-read-briefing')?.summary,
    ).toBe('Clean synthesized AI summary for read briefing story.');
    expect(
      body.savedArticles.find((a) => a.id === 'art-ai-saved')?.summary,
    ).toBe('Clean synthesized AI summary for saved story.');
    expect(
      body.recoveryArticles.find((a) => a.id === 'art-ai-recovery'),
    ).toMatchObject({
      id: 'art-ai-recovery',
      summary: 'Clean synthesized AI summary for recovery story.',
      hide_reason: 'manual_hide',
    });
    expect(body.articles.find((a) => a.id === 'art-ai-unread')?.summary).toBe(
      '<p>Comments</p>',
    );
  });
});
