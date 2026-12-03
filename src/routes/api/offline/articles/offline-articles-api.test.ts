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

      // Read-unsaved story featured in the briefing with oversized >30,000-char body and ready AI summary overriding stub RSS summary
      insertTestArticle(db, {
        id: 'briefing-read-oversized',
        feedId,
        title: 'Read Briefing Story',
        summary: '<p>Comments</p>',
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
      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES ('meta-briefing-read', 'briefing-read-oversized', 'Stored summary for offline reading.', 'ready', ?, ?)`,
      ).run(now, now);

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

  it('preserves exact cached briefing articleIds and order across changed visibility, inverted scores, and later backdated arrivals through IndexedDB hydration', async () => {
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { getCachedDigests, refreshOfflineArticleBodies } =
      await import('#lib/offline/store.ts');
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();

    try {
      const feedId = insertTestFeed(db, {
        id: 'membership-feed',
        title: 'Membership Feed',
        now,
      });

      const expectedGeneratedOrder: string[] = [];
      for (let i = 1; i <= 65; i += 1) {
        const id = `art-order-${i}`;
        expectedGeneratedOrder.push(id);
        insertTestArticle(db, {
          id,
          feedId,
          title: `Topic${i} alpha${i * 97} omega${i * 31}`,
          summary: `Story ${i} summary.`,
          heuristicScore: 100 - i,
          read: 0,
          saved: 0,
          publishedAt: now - (i + 1) * 3_600_000,
          fetchedAt: now - (i + 1) * 3_600_000,
          now,
        });
      }

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now);
      const generated = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(generated.allArticles.map((a) => a.id)).toEqual(
        expectedGeneratedOrder,
      );

      // Mutate visibility, triage, and scores after generation:
      // 1) art-order-1 is marked read, saved, and thumbs_up
      // 2) art-order-2 is hidden, disliked, rejected, and cleared (would be excluded from a fresh query!)
      // 3) art-order-65 (outside top 60 at generation time) jumps to score 999 while art-order-3 jumps above art-order-1 —
      //    both HTTP offline hydration and IndexedDB snapshot bounding must preserve generation-time order and top-60 slice!
      // 4) art-backdated-arrival arrives later with a backdated published_at inside the 7d window and higher score
      db.prepare(
        'UPDATE articles SET read = 1, saved = 1, thumbs_up = 1 WHERE id = ?',
      ).run('art-order-1');
      db.prepare(
        'UPDATE articles SET hidden = 1, thumbs_down = 1, rejected = 1, cleared_at = ? WHERE id = ?',
      ).run(now + 5_000, 'art-order-2');
      db.prepare(
        'UPDATE articles SET heuristic_score = 995, combined_score = 995 WHERE id = ?',
      ).run('art-order-3');
      db.prepare(
        'UPDATE articles SET heuristic_score = 999, combined_score = 999 WHERE id = ?',
      ).run('art-order-65');
      insertTestArticle(db, {
        id: 'art-backdated-arrival',
        feedId,
        title: 'Backdated arrival story',
        summary: 'Arrived after cache was generated.',
        heuristicScore: 1000,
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

      const body = (await res.clone().json()) as {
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
      expect(hydrated?.payload.totalArticles).toBe(65);
      expect(hydrated?.payload.allArticles.map((a) => a.id)).toEqual(
        expectedGeneratedOrder,
      );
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

      // Hydrate into IndexedDB via refreshOfflineArticleBodies and verify top-60 saved order & triage overlay remain intact!
      const synced = await refreshOfflineArticleBodies('reader', async () =>
        res.clone(),
      );
      expect(synced).toBe(true);
      const [idbCached] = await getCachedDigests('reader');
      const idbPayload = idbCached.payload as {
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
      expect(idbPayload.totalArticles).toBe(65);
      expect(idbPayload.allArticles.slice(0, 60).map((a) => a.id)).toEqual(
        expectedGeneratedOrder.slice(0, 60),
      );
      expect(
        idbPayload.allArticles.some((a) => a.id === 'art-backdated-arrival'),
      ).toBe(false);
      expect(idbPayload.allArticles.some((a) => a.id === 'art-order-65')).toBe(
        false,
      );
      expect(idbPayload.allArticles[0]).toMatchObject({
        id: 'art-order-1',
        read: 1,
        saved: 1,
        thumbs_up: 1,
      });
      expect(idbPayload.allArticles[1]).toMatchObject({
        id: 'art-order-2',
        hidden: 1,
        thumbs_down: 1,
      });

      // Matches #217 ?signature= snapshot reopening membership & order contract
      const reopened = await getWeeklyDigestArticles({
        now: now + 20_000,
        signature: generated.signature,
      });
      expect(aiSpy).not.toHaveBeenCalled();
      expect(reopened.allArticles.map((a) => a.id)).toEqual(
        expectedGeneratedOrder,
      );
    } finally {
      aiSpy.mockRestore();
    }
  });
});
