import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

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

vi.mock('#lib/offline/db', () => memory);
vi.mock('../../../lib/offline/db', () => memory);

import {
  cacheArticles,
  cacheHistoryArticles,
  cacheSavedArticles,
  getCachedArticles,
  getCachedHistoryArticles,
} from '#lib/offline/store.ts';
import type { OfflineArticle } from '#lib/offline/types.ts';
import { searchCachedArticles } from '#lib/search-query.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { recordInteraction } from '#lib/server/interactions.ts';
import { searchArticles } from '#lib/server/search.ts';
import { GET } from './+server';

describe('GET /api/offline/articles -> IndexedDB store -> searchCachedArticles parity (#211, #193)', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-offline-articles-api-');
  });

  beforeEach(() => {
    testDb.reset();
    memory.reset();
    testDb.db
      .prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
      )
      .run(Date.now());
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('rejects unauthenticated requests with 401', async () => {
    await expect(
      GET({
        locals: { sessionId: null },
      } as unknown as Parameters<typeof GET>[0]),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('hydrates unread, saved, and read history articles into IndexedDB and matches server search results offline', async () => {
    const db = testDb.db;
    const now = Date.UTC(2026, 6, 1, 12, 0, 0);

    insertTestFeed(db, {
      id: 'feed-eng',
      title: 'Distributed Systems Log',
      url: 'https://dist.example.com/feed.xml',
      category: 'systems',
      enabled: 1,
      now,
    });
    db.prepare('UPDATE feeds SET site_url = ? WHERE id = ?').run(
      'https://dist.example.com',
      'feed-eng',
    );
    insertTestFeed(db, {
      id: 'feed-paused',
      title: 'Paused Research Feed',
      url: 'https://paused.example.com/feed.xml',
      category: 'research',
      enabled: 0,
      now,
    });
    db.prepare('UPDATE feeds SET site_url = ? WHERE id = ?').run(
      'https://paused.example.com',
      'feed-paused',
    );

    insertTestArticle(db, {
      id: 'unread-raft',
      feedId: 'feed-eng',
      url: 'https://dist.example.com/raft-leases',
      title: 'Raft leader leases without clock drift',
      author: 'Diego Ongaro',
      summary: 'Bounding clock skew in consensus clusters.',
      content: '<p>Consensus clusters use Raft leader leases safely.</p>',
      categories: '["consensus","raft"]',
      publishedAt: now - 3_600_000,
      fetchedAt: now - 3_600_000,
      read: 0,
      saved: 0,
      heuristicScore: 88,
      combinedScore: 91,
      now,
    });

    insertTestArticle(db, {
      id: 'saved-paused-raft',
      feedId: 'feed-paused',
      url: 'https://paused.example.com/raft-proofs',
      title: 'TLA+ Raft safety proofs',
      author: 'Leslie Lamport',
      summary: 'Formalizing Raft invariants in TLA+.',
      content: '<p>Saved reference on a paused feed.</p>',
      categories: '["formal","raft"]',
      publishedAt: now - 86_400_000,
      fetchedAt: now - 86_400_000,
      read: 0,
      saved: 1,
      heuristicScore: 82,
      combinedScore: 85,
      now,
    });

    insertTestArticle(db, {
      id: 'history-auto-hidden-raft',
      feedId: 'feed-eng',
      url: 'https://dist.example.com/raft-snapshots',
      title: 'Streaming Raft snapshots over QUIC',
      author: 'Heidi Howard',
      summary: 'Opened in reader with hide_on_open enabled.',
      content: '<p>Zero-copy Raft snapshot streaming.</p>',
      categories: '["consensus","quic"]',
      publishedAt: now - 2 * 86_400_000,
      fetchedAt: now - 2 * 86_400_000,
      read: 0,
      saved: 0,
      heuristicScore: 79,
      combinedScore: 80,
      now: now - 5_000,
    });

    const openSpy = vi.spyOn(Date, 'now').mockReturnValue(now - 600);
    try {
      recordInteraction('history-auto-hidden-raft', 'open');
    } finally {
      openSpy.mockRestore();
    }

    const response = await GET({
      locals: { sessionId: 'sess-1' },
    } as unknown as Parameters<typeof GET>[0]);
    expect(response.status).toBe(200);

    const payload = (await response.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      historyArticles: OfflineArticle[];
    };
    expect(payload.articles.map((a) => a.id)).toEqual(['unread-raft']);
    expect(payload.savedArticles.map((a) => a.id)).toEqual([
      'saved-paused-raft',
    ]);
    expect(payload.historyArticles.map((a) => a.id)).toEqual([
      'history-auto-hidden-raft',
    ]);
    expect(Boolean(payload.historyArticles[0]?.hide_on_open)).toBe(true);

    await cacheArticles('reader', payload.articles);
    await cacheSavedArticles('reader', payload.savedArticles);
    await cacheHistoryArticles('reader', payload.historyArticles);

    const cachedHistory = await getCachedHistoryArticles('reader');
    expect(cachedHistory.map((a) => a.id)).toEqual([
      'history-auto-hidden-raft',
    ]);

    const cachedAll = await getCachedArticles('reader');
    expect(cachedAll).toHaveLength(3);

    const clockSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      for (const check of [
        { query: 'raft', sort: 'relevance' as const },
        { query: 'is:unread', sort: 'relevance' as const },
        { query: 'is:saved', sort: 'relevance' as const },
        { query: 'is:read', sort: 'recent' as const },
        {
          query: 'title:Raft author:Howard category:quic',
          sort: 'relevance' as const,
        },
      ]) {
        const onlineIds = searchArticles({
          query: check.query,
          sort: check.sort,
        }).articles.map((a) => a.id);
        const offlineIds = searchCachedArticles(cachedAll, {
          query: check.query,
          sort: check.sort,
          now,
        }).articles.map((a) => a.id);
        expect(offlineIds).toEqual(onlineIds);
      }
    } finally {
      clockSpy.mockRestore();
    }
  });
});
