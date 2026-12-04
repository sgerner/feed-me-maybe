import {
  afterAll,
  afterEach,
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
    async settleOutboxReplay(updated: unknown[], removedIds: string[]) {
      const store = stores.get('outbox')!;
      for (const id of removedIds) store.delete(id);
      for (const record of updated) store.set(keyFor('outbox', record), record);
    },
  };
});

vi.mock('./db', () => memory);

import { applyArticleState } from '#lib/server/article-state.ts';
import { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { POST as postInteraction } from '../../routes/api/interactions/+server';
import { GET as getOfflineSnapshot } from '../../routes/api/offline/articles/+server';
import { load as loadSavedPage } from '../../routes/saved/+page.server';
import {
  enqueueOfflineMutation,
  getOfflineMutations,
  replayOfflineMutations,
} from './outbox';
import {
  applyMutationToCachedArticle,
  cacheOfflineSnapshot,
  cacheSavedArticles,
  getCachedSavedArticles,
  reconcileArticlesWithOfflineState,
  refreshOfflineArticleBodies,
} from './store';
import type { OfflineArticle } from './types';

interface SqliteBackupSnapshot {
  feeds: Record<string, unknown>[];
  articles: Record<string, unknown>[];
  history: Record<string, unknown>[];
  interactions: Record<string, unknown>[];
}

function captureSqliteBackup(): SqliteBackupSnapshot {
  const db = getDb();
  return {
    feeds: db.prepare('SELECT * FROM feeds').all() as Record<string, unknown>[],
    articles: db.prepare('SELECT * FROM articles').all() as Record<
      string,
      unknown
    >[],
    history: db.prepare('SELECT * FROM article_state_history').all() as Record<
      string,
      unknown
    >[],
    interactions: db.prepare('SELECT * FROM user_interactions').all() as Record<
      string,
      unknown
    >[],
  };
}

function insertRows(table: string, rows: Record<string, unknown>[]): void {
  if (rows.length === 0) return;
  const db = getDb();
  const columns = Object.keys(rows[0]!);
  const placeholders = columns.map(() => '?').join(', ');
  const stmt = db.prepare(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`,
  );
  for (const row of rows) {
    stmt.run(...columns.map((col) => row[col]));
  }
}

function restoreSqliteBackup(backup: SqliteBackupSnapshot): void {
  const db = getDb();
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM user_interactions').run();
    db.prepare('DELETE FROM article_state_history').run();
    db.prepare('DELETE FROM articles').run();
    db.prepare('DELETE FROM feeds').run();
    insertRows('feeds', backup.feeds);
    insertRows('articles', backup.articles);
    insertRows('article_state_history', backup.history);
    insertRows('user_interactions', backup.interactions);
  });
  tx();
}

describe('full-stack SQLite backup rollback & post-restore client reconciliation', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-rollback-reconcile-');
  });

  beforeEach(() => {
    testDb.reset();
    memory.reset();
    vi.stubGlobal('navigator', { onLine: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('reconciles a real SQLite backup restore against queued offline bookmarks and a stale client snapshot across /api/interactions, /api/offline/articles, and /saved', async () => {
    const db = getDb();
    const t0 = 1_700_000_000_000;
    let currentClock = t0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentClock);

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, open_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-main',
      'https://feeds.invalid/main.xml',
      'Main Feed',
      'Engineering',
      1,
      'app',
      t0,
      t0,
    );

    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, url, title, summary, content, saved, read,
        published_at, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
    `);

    for (const [index, id] of [
      'bm-pre-kept',
      'bm-pre-unsaved',
      'bm-post-online',
      'art-pre-queued',
    ].entries()) {
      const ts = t0 + index * 100;
      insertArticle.run(
        id,
        'feed-main',
        `https://example.com/${id}`,
        `Title ${id}`,
        `Summary ${id}`,
        `<article><p>Full HTML body for ${id}</p></article>`,
        ts,
        ts,
        ts,
        ts,
      );
    }

    // Before backup: save bm-pre-kept (t0 + 1_000) and save then unsave bm-pre-unsaved (saved at t0 + 1_200, unsaved at t0 + 2_000)
    currentClock = t0 + 1_000;
    applyArticleState({
      articleIds: ['bm-pre-kept'],
      action: 'save',
    });
    currentClock = t0 + 1_200;
    applyArticleState({
      articleIds: ['bm-pre-unsaved'],
      action: 'save',
    });

    // Stale client A initially synced when bm-pre-unsaved was saved (at t0 + 1_200)
    currentClock = t0 + 1_300;
    const earlySnapRes = await getOfflineSnapshot({
      locals: { sessionId: 'sess-1' },
    } as never);
    const earlySnap = (await earlySnapRes.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      snapshotAt: number;
      serverStateAt: number;
    };
    await cacheOfflineSnapshot('admin', earlySnap);
    const stalePreUnsavedRecord = structuredClone(
      memory.stores.get('articles')!.get('admin\u0000bm-pre-unsaved'),
    );

    // Another session unsaves bm-pre-unsaved BEFORE the backup is captured at t0 + 2_000
    currentClock = t0 + 2_000;
    applyArticleState({
      articleIds: ['bm-pre-unsaved'],
      action: 'unsave',
    });

    // Capture the SQLite backup at watermark = t0 + 2_000
    const sqliteBackup = captureSqliteBackup();

    // Post-backup online activity (t0 + 5_000 .. t0 + 6_500):
    // 1) User bookmarks bm-post-online online
    currentClock = t0 + 5_000;
    applyArticleState({
      articleIds: ['bm-post-online'],
      action: 'save',
    });
    // 2) Feed polling ingests bm-post-ingested and art-post-queued, and user bookmarks bm-post-ingested online
    for (const [offset, id] of [
      [5_500, 'bm-post-ingested'],
      [5_600, 'art-post-queued'],
    ] as const) {
      const ts = t0 + offset;
      insertArticle.run(
        id,
        'feed-main',
        `https://example.com/${id}`,
        `Title ${id}`,
        `Summary ${id}`,
        `<article><p>Full HTML body for ${id}</p></article>`,
        ts,
        ts,
        ts,
        ts,
      );
    }
    currentClock = t0 + 6_000;
    applyArticleState({
      articleIds: ['bm-post-ingested'],
      action: 'save',
    });

    // Client hydrates the post-backup snapshot (watermark = t0 + 6_000; zero outbox items yet)
    currentClock = t0 + 6_100;
    const postBackupSnapRes = await getOfflineSnapshot({
      locals: { sessionId: 'sess-1' },
    } as never);
    const postBackupSnap = (await postBackupSnapRes.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      snapshotAt: number;
      serverStateAt: number;
    };
    expect(postBackupSnap.serverStateAt).toBe(t0 + 6_000);
    await cacheOfflineSnapshot('admin', postBackupSnap);

    // Re-inject the pre-backup stale cached record to verify stale pre-backup saves do NOT resurrect on rollback
    memory.stores
      .get('articles')!
      .set('admin\u0000bm-pre-unsaved', stalePreUnsavedRecord);

    // Client goes offline and queues bookmark changes:
    // - save art-pre-queued (exists in backup)
    // - save art-post-queued (missing in backup)
    // - unsave bm-pre-kept (was saved in backup)
    currentClock = t0 + 7_000;
    for (const item of [
      {
        articleId: 'art-pre-queued',
        type: 'save' as const,
        queuedAt: t0 + 7_000,
      },
      {
        articleId: 'art-post-queued',
        type: 'save' as const,
        queuedAt: t0 + 7_100,
      },
      {
        articleId: 'bm-pre-kept',
        type: 'unsave' as const,
        queuedAt: t0 + 7_200,
      },
    ]) {
      await enqueueOfflineMutation('admin', item);
      await applyMutationToCachedArticle('admin', item.articleId, item.type);
    }

    // Operator restores the SQLite backup from watermark = t0 + 2_000!
    restoreSqliteBackup(sqliteBackup);
    currentClock = t0 + 8_000;

    const routeFetch: typeof fetch = async (input, init) => {
      currentClock += 10;
      const url = String(input);
      if (url.startsWith('/api/offline/articles')) {
        return getOfflineSnapshot({
          locals: { sessionId: 'sess-1' },
        } as never);
      }
      if (url.startsWith('/api/interactions')) {
        return postInteraction({
          request: new Request('http://localhost/api/interactions', init),
          locals: { sessionId: 'sess-1' },
        } as never);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    // Case: Outbox replay runs FIRST against the restored server (before any snapshot fetch!)
    const firstReplay = await replayOfflineMutations('admin', {
      fetchImpl: routeFetch,
      now: currentClock,
    });
    expect(firstReplay.rollbackDetected).toBe(true);
    expect(firstReplay.synced).toBe(2); // art-pre-queued:save + bm-pre-kept:unsave

    // Immediate post-rollback snapshot refresh reconciles the stale client snapshot against the restored DB
    const refreshed = await refreshOfflineArticleBodies('admin', routeFetch);
    expect(refreshed).toBe(true);

    // Follow-up replay syncs re-queued bm-post-online while retaining 404 saves for missing post-backup articles
    currentClock += 50;
    const secondReplay = await replayOfflineMutations('admin', {
      fetchImpl: routeFetch,
      now: currentClock,
    });
    expect(secondReplay.synced).toBe(1); // bm-post-online:save
    expect(secondReplay.remaining).toBe(2); // art-post-queued + bm-post-ingested (404-deferred)

    // Verify SQLite state right after restore reconciliation (before feed re-ingestion)
    const savedRowsBeforePoll = (
      db
        .prepare('SELECT id FROM articles WHERE saved = 1 ORDER BY id')
        .all() as Array<{ id: string }>
    ).map((row) => row.id);
    expect(savedRowsBeforePoll).toEqual(['art-pre-queued', 'bm-post-online']);

    // Verify /saved SSR load + client reconciliation displays all 4 bookmarks (2 server + 2 retained local_only) and excludes unsaved ones
    currentClock += 50;
    const savedPageData = (await loadSavedPage({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof loadSavedPage>[0])) as {
      articles: OfflineArticle[];
      snapshotAt: number;
      serverStateAt: number;
    };
    await cacheSavedArticles('admin', savedPageData.articles, {
      snapshotAt: savedPageData.snapshotAt,
      serverStateAt: savedPageData.serverStateAt,
    });
    const reconciledSavedShelf = await reconcileArticlesWithOfflineState(
      'admin',
      savedPageData.articles,
      {
        savedOnly: true,
        includeRetainedSaved: true,
        isFullSavedSnapshot: true,
        snapshotAt: savedPageData.snapshotAt,
      },
    );
    expect(reconciledSavedShelf.map((item) => item.id).sort()).toEqual([
      'art-post-queued',
      'art-pre-queued',
      'bm-post-ingested',
      'bm-post-online',
    ]);
    expect(
      reconciledSavedShelf
        .filter((item) => item.local_only)
        .map((item) => item.id)
        .sort(),
    ).toEqual(['art-post-queued', 'bm-post-ingested']);
    for (const id of ['art-post-queued', 'bm-post-ingested']) {
      const cached = (await getCachedSavedArticles('admin')).find(
        (item) => item.id === id,
      );
      expect(cached?.content).toContain(`Full HTML body for ${id}`);
    }

    // Feed polling later re-ingests both post-backup articles with their deterministic IDs
    for (const [offset, id] of [
      [20_000, 'bm-post-ingested'],
      [20_100, 'art-post-queued'],
    ] as const) {
      const ts = t0 + offset;
      insertArticle.run(
        id,
        'feed-main',
        `https://example.com/${id}`,
        `Title ${id}`,
        `Summary ${id}`,
        `<article><p>Refetched HTML body for ${id}</p></article>`,
        ts,
        ts,
        ts,
        ts,
      );
    }

    currentClock = t0 + 21_000;
    await refreshOfflineArticleBodies('admin', routeFetch);
    const finalReplay = await replayOfflineMutations('admin', {
      fetchImpl: routeFetch,
      now: currentClock,
    });
    expect(finalReplay.synced).toBe(2);
    expect(await getOfflineMutations('admin')).toEqual([]);

    const finalSavedRows = (
      db
        .prepare('SELECT id FROM articles WHERE saved = 1 ORDER BY id')
        .all() as Array<{ id: string }>
    ).map((row) => row.id);
    expect(finalSavedRows).toEqual([
      'art-post-queued',
      'art-pre-queued',
      'bm-post-ingested',
      'bm-post-online',
    ]);
    nowSpy.mockRestore();
  });

  it('preserves 401-blocked queued offline bookmarks and post-backup snapshot bookmarks when snapshot refresh runs before re-authenticated replay after SQLite restore', async () => {
    const db = getDb();
    const t0 = 1_700_000_500_000;
    let currentClock = t0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentClock);

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, open_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-auth',
      'https://feeds.invalid/auth.xml',
      'Auth Feed',
      'Security',
      1,
      'app',
      t0,
      t0,
    );

    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, url, title, summary, content, saved, read,
        published_at, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
    `);

    for (const [index, id] of [
      'bm-pre-base',
      'bm-post-snapshot',
      'art-auth-queued',
    ].entries()) {
      const ts = t0 + index * 100;
      insertArticle.run(
        id,
        'feed-auth',
        `https://example.com/${id}`,
        `Title ${id}`,
        `Summary ${id}`,
        `<article><p>Cached body ${id}</p></article>`,
        ts,
        ts,
        ts,
        ts,
      );
    }

    currentClock = t0 + 1_000;
    applyArticleState({
      articleIds: ['bm-pre-base'],
      action: 'save',
    });

    // Capture SQLite backup at watermark = t0 + 1_000
    const sqliteBackup = captureSqliteBackup();

    // Post-backup online save hydrated into client snapshot
    currentClock = t0 + 4_000;
    applyArticleState({
      articleIds: ['bm-post-snapshot'],
      action: 'save',
    });
    currentClock = t0 + 4_100;
    const snapRes = await getOfflineSnapshot({
      locals: { sessionId: 'sess-1' },
    } as never);
    await cacheOfflineSnapshot(
      'admin',
      (await snapRes.json()) as {
        articles: OfflineArticle[];
        savedArticles: OfflineArticle[];
        snapshotAt: number;
        serverStateAt: number;
      },
    );

    // User queues an offline bookmark whose replay hits 401 when session expires
    currentClock = t0 + 4_500;
    await enqueueOfflineMutation('admin', {
      articleId: 'art-auth-queued',
      type: 'save',
      queuedAt: currentClock,
    });
    await applyMutationToCachedArticle('admin', 'art-auth-queued', 'save');

    let isSignedIn = false;
    const routeFetch: typeof fetch = async (input, init) => {
      currentClock += 10;
      const url = String(input);
      const locals = isSignedIn ? { sessionId: 'sess-restored' } : {};
      if (url.startsWith('/api/offline/articles')) {
        return getOfflineSnapshot({ locals } as never);
      }
      if (url.startsWith('/api/interactions')) {
        return postInteraction({
          request: new Request('http://localhost/api/interactions', init),
          locals,
        } as never);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const unauthorizedReplay = await replayOfflineMutations('admin', {
      fetchImpl: routeFetch,
      now: currentClock,
    });
    expect(unauthorizedReplay.needsSignIn).toBe(true);
    expect(unauthorizedReplay.blocked).toBe(1);

    // Restore SQLite backup (removing post-backup sessions & post-backup bm-post-snapshot save)
    restoreSqliteBackup(sqliteBackup);

    // User signs back in; pre-replay snapshot refresh runs FIRST against restored DB
    isSignedIn = true;
    currentClock = t0 + 6_000;
    await refreshOfflineArticleBodies('admin', routeFetch);

    // Re-authenticated replay wakes 401-blocked save AND replays re-queued bm-post-snapshot save
    currentClock += 50;
    const recoveredReplay = await replayOfflineMutations('admin', {
      fetchImpl: routeFetch,
      retryUnauthorized: true,
      now: currentClock,
    });
    expect(recoveredReplay.synced).toBe(2);
    expect(await getOfflineMutations('admin')).toEqual([]);

    const savedRows = (
      db
        .prepare('SELECT id FROM articles WHERE saved = 1 ORDER BY id')
        .all() as Array<{ id: string }>
    ).map((row) => row.id);
    expect(savedRows).toEqual([
      'art-auth-queued',
      'bm-post-snapshot',
      'bm-pre-base',
    ]);
    nowSpy.mockRestore();
  });
});
