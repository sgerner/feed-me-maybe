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

      // Mutate visibility on an original member and insert a later-arriving backdated row
      db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run('unread-1');
      insertTestArticle(db, {
        id: 'backdated-arrival',
        feedId,
        title: 'Later Backdated Story',
        summary: 'Should not join already-cached issue',
        content: '<p>Later arrival</p>',
        heuristicScore: 99,
        read: 0,
        saved: 0,
        publishedAt: now - 500,
        fetchedAt: now + 5_000,
        now: now + 5_000,
      });

      const resAfterChanges = await GET({
        locals: { sessionId: 'sess' },
      } as never);
      const payloadAfterChanges = (await resAfterChanges.json()) as {
        articles: Array<{ id: string; hidden?: number }>;
        digests: Array<{
          id: string;
          payload: { allArticles: Array<{ id: string; hidden: number }> };
        }>;
      };
      const restoredDigest = payloadAfterChanges.digests.find(
        (d) => d.id === 'briefing-7',
      );
      expect(
        restoredDigest?.payload.allArticles.some((a) => a.id === 'unread-1'),
      ).toBe(true);
      expect(
        restoredDigest?.payload.allArticles.find((a) => a.id === 'unread-1')
          ?.hidden,
      ).toBe(1);
      expect(
        restoredDigest?.payload.allArticles.some(
          (a) => a.id === 'backdated-arrival',
        ),
      ).toBe(false);
      expect(
        payloadAfterChanges.articles.some((a) => a.id === 'unread-1'),
      ).toBe(true);
    } finally {
      aiSpy.mockRestore();
    }
  });
});
