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

  it('preserves exact cached issue story IDs and order across changed visibility and later arrivals during offline sync', async () => {
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { getCachedArticles, getCachedDigests, refreshOfflineArticleBodies } =
      await import('#lib/offline/store.ts');
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();

    const feedAlpha = insertTestFeed(db, {
      id: 'feed-alpha',
      title: 'Alpha Feed',
      now,
    });
    const feedBeta = insertTestFeed(db, {
      id: 'feed-beta',
      title: 'Beta Feed',
      now,
    });

    insertTestArticle(db, {
      id: 'issue-1',
      feedId: feedAlpha,
      title: 'Original Lead Story',
      summary: 'Original lead summary.',
      content: '<p>Original lead body</p>',
      heuristicScore: 92,
      read: 0,
      saved: 0,
      publishedAt: now - 5_000,
      fetchedAt: now - 5_000,
      now,
    });
    insertTestArticle(db, {
      id: 'issue-2',
      feedId: feedAlpha,
      title: 'Original Second Story',
      summary: 'Original second summary.',
      content: '<p>Original second body</p>',
      heuristicScore: 84,
      read: 0,
      saved: 0,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      now,
    });
    insertTestArticle(db, {
      id: 'issue-3',
      feedId: feedBeta,
      title: 'Original Third Story',
      summary: 'Original third summary.',
      content: '<p>Original third body</p>',
      heuristicScore: 76,
      read: 0,
      saved: 0,
      publishedAt: now - 15_000,
      fetchedAt: now - 15_000,
      now,
    });

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
    ).run(now);
    const initialIssue = await getWeeklyDigestArticles({ now, windowDays: 7 });
    const expectedIds = initialIssue.allArticles.map((a) => a.id);
    expect(expectedIds).toEqual(['issue-1', 'issue-2', 'issue-3']);

    // Mutate visibility & scores of original members AND insert a higher-ranked later arrival in the same 7-day window:
    // - issue-1 becomes explicitly hidden + read + saved, with lower score than issue-3
    // - issue-2 gets thumbs_down = 1 + cleared_at set
    // - feed-beta is disabled (affecting issue-3)
    // - later-arrival-99 arrives inside the 7-day window with top score 99
    db.prepare(
      'UPDATE articles SET read = 1, saved = 1, hidden = 1, heuristic_score = 10, combined_score = 10 WHERE id = ?',
    ).run('issue-1');
    db.prepare(
      'UPDATE articles SET read = 1, thumbs_down = 1, cleared_at = ? WHERE id = ?',
    ).run(now + 1_000, 'issue-2');
    db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(feedBeta);
    insertTestArticle(db, {
      id: 'later-arrival-99',
      feedId: feedAlpha,
      title: 'Later Breaking Arrival',
      summary: 'Arrived after the cached issue was generated.',
      content: '<p>Later arrival body</p>',
      heuristicScore: 99,
      read: 0,
      saved: 0,
      publishedAt: now - 1_000,
      fetchedAt: now - 1_000,
      now: now + 2_000,
    });

    const res = await GET({ locals: { sessionId: 'sess' } } as never);
    expect(res.status).toBe(200);
    await refreshOfflineArticleBodies('reader', async () => res.clone());

    const cachedDigests = await getCachedDigests('reader');
    expect(cachedDigests).toHaveLength(1);
    const hydratedPayload = cachedDigests[0]!.payload as {
      totalArticles: number;
      allArticles: Array<{
        id: string;
        read: number;
        saved: number;
        hidden: number;
        thumbs_down?: number;
      }>;
    };

    // Exact saved issue membership and order are preserved (later-arrival-99 excluded, changed-visibility members retained in original order)
    expect(hydratedPayload.totalArticles).toBe(3);
    expect(hydratedPayload.allArticles.map((a) => a.id)).toEqual([
      'issue-1',
      'issue-2',
      'issue-3',
    ]);
    // Present triage state is overlaid onto original members
    expect(hydratedPayload.allArticles[0]).toMatchObject({
      id: 'issue-1',
      read: 1,
      saved: 1,
      hidden: 1,
    });
    expect(hydratedPayload.allArticles[1]).toMatchObject({
      id: 'issue-2',
      read: 1,
      thumbs_down: 1,
    });

    // Changed-visibility read/unsaved original member (issue-2) is still hydrated in offline articles for offline reader access
    const cachedArticles = await getCachedArticles('reader');
    expect(cachedArticles.some((a) => a.id === 'issue-2')).toBe(true);
  });
});
