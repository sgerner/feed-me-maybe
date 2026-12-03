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
      // - orig-lead: explicitly hidden + read + saved, AND heuristic_score dropped to 1 (below orig-65!)
      // - pausedLaterFeed: disabled (enabled = 0) and orig-second-paused-feed boosted to score 999 (would jump ahead of orig-lead if re-sorted!)
      // - orig-third-aged: published_at pushed to 20 days ago + thumbs_down + score dropped to 2
      // - orig-fourth-cleared-rejected: rejected = 1 + cleared_at set + thumbs_up = 1
      // - late-arrival-unprompted: inserted with score 999 inside the live 7-day window
      db.prepare(
        'UPDATE articles SET read = 1, saved = 1, hidden = 1, heuristic_score = 1, combined_score = 1 WHERE id = ?',
      ).run('orig-lead');
      db.prepare(
        "INSERT INTO user_interactions (id, article_id, interaction_type, timestamp) VALUES ('ui-hide', 'orig-lead', 'hide', ?), ('ui-down', 'orig-third-aged', 'thumbs_down', ?)",
      ).run(now + 1_000, now + 1_000);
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

      // Verify shared #217 ?signature= snapshot hydration produces the exact same membership and order
      const historicalSnapshot = projectDigestResponse(
        await getWeeklyDigestArticles({
          now: now + 3_000,
          signature: generatedIssue.signature,
        }),
      );
      expect(aiSpy).not.toHaveBeenCalled();
      expect(serverHydrated.allArticles.map((a) => a.id)).toEqual(generatedIds);
      expect(historicalSnapshot.allArticles.map((a) => a.id)).toEqual(
        generatedIds,
      );
      expect(
        serverHydrated.briefing.topSignal.map((s) => s.article.id),
      ).toEqual(expectedTopSignalIds);
      expect(
        historicalSnapshot.briefing.topSignal.map((s) => s.article.id),
      ).toEqual(expectedTopSignalIds);
      expect(
        serverHydrated.briefing.worthYourTime.map((s) => s.article.id),
      ).toEqual(expectedWorthIds);
      expect(
        historicalSnapshot.briefing.worthYourTime.map((s) => s.article.id),
      ).toEqual(expectedWorthIds);
      expect(
        serverHydrated.briefing.whatChanged.map((s) => s.article.id),
      ).toEqual(expectedChangedIds);
      expect(
        historicalSnapshot.briefing.whatChanged.map((s) => s.article.id),
      ).toEqual(expectedChangedIds);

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
      expect(payload.totalArticles).toBe(65);
      // Bounded IndexedDB cache retains the exact first 60 generatedIds in generation order (never dropping orig-lead/orig-third-aged or inserting late-arrival-unprompted!)
      expect(payload.allArticles.map((a) => a.id)).toEqual(
        generatedIds.slice(0, 60),
      );
      expect(payload.briefing.topSignal.map((s) => s.article.id)).toEqual(
        expectedTopSignalIds,
      );
      expect(payload.briefing.worthYourTime.map((s) => s.article.id)).toEqual(
        expectedWorthIds,
      );
      expect(payload.briefing.whatChanged.map((s) => s.article.id)).toEqual(
        expectedChangedIds,
      );
      expect(payload.allArticles[0]).toMatchObject({
        id: 'orig-lead',
        read: 1,
        saved: 1,
        hidden: 1,
      });
      expect(payload.allArticles[1]?.id).toBe('orig-second-paused-feed');
      expect(payload.allArticles[2]).toMatchObject({
        id: 'orig-third-aged',
        thumbs_down: 1,
      });
      expect(payload.allArticles[3]).toMatchObject({
        id: 'orig-fourth-cleared-rejected',
        thumbs_up: 1,
      });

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
        generatedIds.slice(0, 60),
      );
      expect(snapshotPayload.allArticles[0]).toMatchObject({
        id: 'orig-lead',
        read: 1,
        saved: 1,
      });
    } finally {
      aiSpy.mockRestore();
    }
  });
});
