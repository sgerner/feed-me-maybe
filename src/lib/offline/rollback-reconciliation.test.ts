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
    async settleOutboxReplay(updated: unknown[], removedIds: string[]) {
      const store = stores.get('outbox')!;
      for (const id of removedIds) store.delete(id);
      for (const record of updated) store.set(keyFor('outbox', record), record);
    },
  };
});

vi.mock('./db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db')>();
  return Object.assign(memory, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});
vi.mock('$app/navigation', () => ({
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
}));

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { submitArticleOpenIntent } from '#lib/client/open-article.ts';
import { executeArticleTriage } from '#lib/client/triage.ts';
import {
  extractMutationWatermarkMetadata,
  getStoredStateAnchorHeader,
  recordMutationWatermarkAndRefreshIfRolledBack,
} from '#lib/client/watermark-sync.ts';
import {
  applyArticleState,
  getServerStateWatermark,
} from '#lib/server/article-state.ts';
import { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { updateArticleExtractedContent } from '#lib/server/feed/article-crawl.ts';
import { commitFetchedFeedResult } from '#lib/server/feed/ingester.ts';
import {
  ensureStateLineageId,
  getServerStateRevision,
} from '#lib/server/state-revision.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { POST as postArticleState } from '../../routes/api/article-state/+server';
import { POST as postArticleStateUndo } from '../../routes/api/article-state/undo/+server';
import { POST as postInteraction } from '../../routes/api/interactions/+server';
import { GET as getOfflineSnapshot } from '../../routes/api/offline/articles/+server';
import { load as loadArticleReaderPage } from '../../routes/articles/[id]/+page.server';
import { load as loadSavedPage } from '../../routes/saved/+page.server';
import { clearOnlineSaves, recordSettledOnlineSave } from './online-saves';
import {
  enqueueOfflineMutation,
  getOfflineMutations,
  replayOfflineMutations,
} from './outbox';
import {
  applyMutationToCachedArticle,
  cacheOfflineSnapshot,
  cacheSavedArticles,
  clearOfflinePrivateData,
  getCachedSavedArticles,
  getServerStateAnchor,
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

interface FullSqliteBackupSnapshot extends SqliteBackupSnapshot {
  settings: Record<string, unknown>[];
}

function captureFullSqliteBackup(): FullSqliteBackupSnapshot {
  const db = getDb();
  ensureStateLineageId(db);
  return {
    ...captureSqliteBackup(),
    settings: db.prepare('SELECT * FROM app_settings').all() as Record<
      string,
      unknown
    >[],
  };
}

function restoreFullSqliteBackup(backup: FullSqliteBackupSnapshot): void {
  const db = getDb();
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM user_interactions').run();
    db.prepare('DELETE FROM article_state_history').run();
    db.prepare('DELETE FROM articles').run();
    db.prepare('DELETE FROM feeds').run();
    db.prepare('DELETE FROM app_settings').run();
    insertRows('app_settings', backup.settings);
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

  beforeEach(async () => {
    testDb.reset();
    await clearOfflinePrivateData();
    clearOnlineSaves();
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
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

  it('detects SQLite backup rollback via missing history anchor even after startup polling, full-text crawl, and multi-browser writes advance both watermark and revision', async () => {
    const db = getDb();
    const t0 = 1_700_200_000_000;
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
        id, feed_id, url, title, summary, content, body_origin, saved, read,
        published_at, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'crawled', 0, 0, ?, ?, ?, ?)
    `);

    for (const id of [
      'bm-pre-saved',
      'art-saved-post-backup',
      'art-other-b1',
      'art-other-b2',
      'art-other-b3',
    ]) {
      insertArticle.run(
        id,
        'feed-main',
        `https://feeds.invalid/${id}`,
        `Title ${id}`,
        `Summary ${id}`,
        `<p>Body for ${id}</p>`,
        t0,
        t0,
        t0,
        t0,
      );
    }

    currentClock = t0 + 1_000;
    applyArticleState({ articleIds: ['bm-pre-saved'], action: 'save' });
    const preBackupLineage = ensureStateLineageId(db);
    const fullBackup = captureFullSqliteBackup();

    // Post-backup: Client A saves a pre-backup article AND a newly ingested post-backup article
    currentClock = t0 + 4_000;
    insertArticle.run(
      'art-post-only',
      'feed-main',
      'https://feeds.invalid/art-post-only',
      'Title art-post-only',
      'Summary art-post-only',
      '<p>Post-backup offline reader HTML</p>',
      currentClock,
      currentClock,
      currentClock,
      currentClock,
    );
    applyArticleState({
      articleIds: ['art-saved-post-backup'],
      action: 'save',
    });
    currentClock = t0 + 5_000;
    applyArticleState({ articleIds: ['art-post-only'], action: 'save' });

    const routeFetch: typeof fetch = async (input, init) => {
      currentClock += 10;
      const req =
        input instanceof Request
          ? input
          : new Request(new URL(String(input), 'http://localhost'), init);
      const url = new URL(req.url);
      if (url.pathname === '/api/offline/articles') {
        return getOfflineSnapshot({
          request: req,
          url,
          locals: { sessionId: 'sess-a' },
        } as never);
      }
      if (url.pathname === '/api/interactions') {
        return postInteraction({
          request: req,
          locals: { sessionId: 'sess-a' },
        } as never);
      }
      throw new Error(`Unexpected URL: ${url.pathname}`);
    };

    // Hydrate Client A with post-backup snapshot (records watermark, lineage, revision, and anchor)
    await refreshOfflineArticleBodies('admin', routeFetch);
    const clientAnchorBeforeRestore = await getServerStateAnchor('admin');
    const clientWatermarkBeforeRestore = memory.meta.get(
      'server-state-at:admin',
    ) as number;
    const clientRevisionBeforeRestore = memory.meta.get(
      'server-state-revision:admin',
    ) as number;
    expect(clientAnchorBeforeRestore).toBeTruthy();

    // Restore full SQLite backup (preserving state_lineage_id, rolling back state_revision & post-backup saves)
    restoreFullSqliteBackup(fullBackup);
    expect(ensureStateLineageId(db)).toBe(preBackupLineage);
    const watermarkRightAfterRestore = getServerStateWatermark();

    // Startup background feed poll & full-text extraction touch `bm-pre-saved.updated_at`
    currentClock = t0 + 12_000;
    commitFetchedFeedResult({
      feedId: 'feed-main',
      now: currentClock,
      fetchResult: {
        success: true,
        title: 'Main Feed',
        description: '',
        items: [
          {
            guid: 'https://feeds.invalid/bm-pre-saved',
            url: 'https://feeds.invalid/bm-pre-saved',
            title: 'Title bm-pre-saved',
            author: 'Refreshed Author',
            summary: 'Refreshed summary on startup poll',
            content: '<p>Body for bm-pre-saved</p>',
            categories: ['Systems'],
            publishedAt: new Date(t0),
          },
        ],
      },
    });
    currentClock = t0 + 13_000;
    updateArticleExtractedContent(
      'bm-pre-saved',
      {
        content: `<article><p>${'Upgraded full text after restore. '.repeat(25)}</p></article>`,
        now: currentClock,
      },
      db,
    );
    expect(getServerStateWatermark()).toBe(watermarkRightAfterRestore);

    // Another browser (Client B) mutates SQLite after restore, advancing BOTH serverStateAt AND serverRevision
    // strictly past Client A's pre-restore values within the SAME state_lineage_id!
    currentClock = t0 + 20_000;
    applyArticleState({ articleIds: ['art-other-b1'], action: 'read' });
    currentClock = t0 + 21_000;
    applyArticleState({ articleIds: ['art-other-b2'], action: 'save' });
    currentClock = t0 + 22_000;
    applyArticleState({ articleIds: ['art-other-b3'], action: 'thumbs_up' });

    expect(ensureStateLineageId(db)).toBe(preBackupLineage);
    expect(getServerStateWatermark()).toBeGreaterThan(
      clientWatermarkBeforeRestore,
    );
    expect(getServerStateRevision(db)).toBeGreaterThan(
      clientRevisionBeforeRestore,
    );

    // Client A refreshes offline snapshot; X-Offline-State-Anchor reveals missing anchor (`stateAnchorPresent: false`)
    currentClock = t0 + 25_000;
    await refreshOfflineArticleBodies('admin', routeFetch);

    const requeued = await getOfflineMutations('admin');
    expect(requeued.map((m) => `${m.articleId}:${m.type}`).sort()).toEqual([
      'art-post-only:save',
      'art-saved-post-backup:save',
    ]);

    const replayOutcome = await replayOfflineMutations('admin', {
      fetchImpl: routeFetch,
      now: currentClock + 50,
    });
    expect(replayOutcome).toMatchObject({
      synced: 1,
      remaining: 1,
      rollbackDetected: true,
    });

    const savedInSqlite = (
      db
        .prepare('SELECT id FROM articles WHERE saved = 1 ORDER BY id')
        .all() as Array<{ id: string }>
    ).map((r) => r.id);
    expect(savedInSqlite).toEqual([
      'art-other-b2',
      'art-saved-post-backup',
      'bm-pre-saved',
    ]);

    const cachedSaved = await getCachedSavedArticles('admin');
    const postOnlyCached = cachedSaved.find((a) => a.id === 'art-post-only');
    expect(postOnlyCached).toMatchObject({
      id: 'art-post-only',
      saved: true,
      local_only: true,
      content: '<p>Post-backup offline reader HTML</p>',
    });

    nowSpy.mockRestore();
  });

  it('detects backup rollback across all 5 client mutation paths executed right after SQLite restore', async () => {
    const db = getDb();
    const t0 = 1_700_400_000_000;
    let currentClock = t0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentClock);
    vi.stubGlobal('document', { cookie: 'feed-me-maybe-csrf=csrf-token-1' });

    const routeFetch: typeof fetch = async (input, init) => {
      currentClock += 10;
      const req =
        input instanceof Request
          ? input
          : new Request(new URL(String(input), 'http://localhost'), init);
      const url = new URL(req.url);
      const locals = { sessionId: 'sess-mut' };
      if (url.pathname === '/api/offline/articles') {
        return getOfflineSnapshot({ request: req, url, locals } as never);
      }
      if (url.pathname === '/api/interactions') {
        return postInteraction({ request: req, locals } as never);
      }
      if (url.pathname === '/api/article-state') {
        return postArticleState({ request: req, locals } as never);
      }
      if (url.pathname === '/api/article-state/undo') {
        return postArticleStateUndo({ request: req, locals } as never);
      }
      throw new Error(`Unexpected URL: ${url.pathname}`);
    };
    vi.stubGlobal('fetch', routeFetch);

    async function setupScenario(advanceMultiBrowserAfterRestore = false) {
      testDb.reset();
      await clearOfflinePrivateData();
      clearOnlineSaves();
      for (const toast of [...getToasts()]) {
        removeToast(toast.id);
      }
      memory.reset();

      currentClock = t0;
      db.prepare(
        'INSERT INTO feeds (id, url, title, category, enabled, open_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'feed-mut',
        'https://feeds.invalid/mut.xml',
        'Mutation Feed',
        'Tech',
        1,
        'app',
        t0,
        t0,
      );

      const insertArt = db.prepare(`
        INSERT INTO articles (
          id, feed_id, url, title, summary, content, body_origin, saved, read, hidden,
          published_at, fetched_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'crawled', 0, 0, ?, ?, ?, ?, ?)
      `);
      for (const id of [
        'bm-pre',
        'art-post-save',
        'art-target',
        'art-hidden',
        'art-b1',
        'art-b2',
        'art-b3',
      ]) {
        insertArt.run(
          id,
          'feed-mut',
          `https://feeds.invalid/${id}`,
          `Title ${id}`,
          `Summary ${id}`,
          `<p>Full crawled content for ${id}</p>`,
          id === 'art-hidden' ? 1 : 0,
          t0,
          t0,
          t0,
          t0,
        );
      }

      currentClock = t0 + 1_000;
      applyArticleState({ articleIds: ['bm-pre'], action: 'save' });
      const preBackupTriage = applyArticleState({
        articleIds: ['art-hidden'],
        action: 'hide',
      });
      const backup = captureFullSqliteBackup();

      // Post-backup save in Client A + offline snapshot hydration
      currentClock = t0 + 5_000;
      applyArticleState({ articleIds: ['art-post-save'], action: 'save' });
      await refreshOfflineArticleBodies('admin', routeFetch);
      expect(await getOfflineMutations('admin')).toEqual([]);

      // Restore SQLite backup so `art-post-save` reverts to `saved = 0` on server
      restoreFullSqliteBackup(backup);

      if (advanceMultiBrowserAfterRestore) {
        currentClock = t0 + 15_000;
        applyArticleState({ articleIds: ['art-b1'], action: 'read' });
        currentClock = t0 + 16_000;
        applyArticleState({ articleIds: ['art-b2'], action: 'save' });
        currentClock = t0 + 17_000;
        applyArticleState({ articleIds: ['art-b3'], action: 'thumbs_up' });
      } else {
        currentClock = t0 + 15_000;
      }

      return { preBackupOperationId: preBackupTriage.operationId };
    }

    // Path 1a & 1b: SSR reader open (`src/routes/articles/[id]/+page.server.ts` + `watermark-sync.ts`)
    // Tested both with regressed watermark AND after multi-browser writes (where unverified SSR anchor triggers snapshot check)
    for (const multiBrowser of [false, true]) {
      await setupScenario(multiBrowser);
      const ssrData = (await loadArticleReaderPage({
        params: { id: 'art-target' },
        locals: { sessionId: 'sess-mut' },
        url: new URL('http://localhost/articles/art-target'),
        isDataRequest: false,
        request: new Request('http://localhost/articles/art-target'),
      } as never)) as Record<string, unknown>;

      await recordMutationWatermarkAndRefreshIfRolledBack(
        'admin',
        ssrData.previousServerStateAt as number,
        ssrData.serverStateAt as number,
        extractMutationWatermarkMetadata(ssrData),
      );
      expect(
        (await getOfflineMutations('admin')).map(
          (m) => `${m.articleId}:${m.type}`,
        ),
      ).toEqual(['art-post-save:save']);
      const replaySsr = await replayOfflineMutations('admin', {
        fetchImpl: routeFetch,
        now: currentClock + 20,
      });
      expect(replaySsr.synced).toBe(1);
      expect(
        (
          db
            .prepare('SELECT saved FROM articles WHERE id = ?')
            .get('art-post-save') as { saved: number }
        ).saved,
      ).toBe(1);
    }

    // Path 2: Client reader open (`submitArticleOpenIntent` -> `POST /api/interactions`)
    await setupScenario(true);
    await submitArticleOpenIntent({
      scope: 'admin',
      article: {
        id: 'art-target',
        url: 'https://feeds.invalid/art-target',
        title: 'Title art-target',
      },
      hideOnOpen: false,
      fetchImpl: routeFetch,
      isOnline: true,
    });
    expect(
      (await getOfflineMutations('admin')).map(
        (m) => `${m.articleId}:${m.type}`,
      ),
    ).toEqual(['art-post-save:save']);
    expect(
      (
        await replayOfflineMutations('admin', {
          fetchImpl: routeFetch,
          now: currentClock + 20,
        })
      ).synced,
    ).toBe(1);

    // Path 3: Triage Undo (`executeArticleTriage` + Undo toast callback -> `POST /api/article-state/undo`)
    // Execute triage before restore, restore backup (+ multi-browser writes), then click Undo!
    testDb.reset();
    await clearOfflinePrivateData();
    clearOnlineSaves();
    for (const toast of [...getToasts()]) removeToast(toast.id);
    memory.reset();
    currentClock = t0;
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, open_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-undo',
      'https://feeds.invalid/undo.xml',
      'Undo Feed',
      'Tech',
      1,
      'app',
      t0,
      t0,
    );
    for (const id of [
      'bm-pre',
      'art-post-save',
      'art-undo-target',
      'art-b1',
      'art-b2',
    ]) {
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, summary, content, body_origin, saved, read, hidden,
          published_at, fetched_at, created_at, updated_at
        ) VALUES (?, 'feed-undo', ?, ?, '', '<p>Body</p>', 'crawled', 0, 0, 0, ?, ?, ?, ?)`,
      ).run(id, `https://feeds.invalid/${id}`, `Title ${id}`, t0, t0, t0, t0);
    }
    currentClock = t0 + 1_000;
    applyArticleState({ articleIds: ['bm-pre'], action: 'save' });
    await executeArticleTriage({
      scope: 'admin',
      articleId: 'art-undo-target',
      action: 'read',
      onUndo: () => undefined,
    });
    const undoToast = getToasts().find((t) => t.action?.label === 'Undo');
    expect(undoToast?.action).toBeDefined();
    const undoBackup = captureFullSqliteBackup();

    currentClock = t0 + 5_000;
    applyArticleState({ articleIds: ['art-post-save'], action: 'save' });
    await refreshOfflineArticleBodies('admin', routeFetch);

    restoreFullSqliteBackup(undoBackup);
    currentClock = t0 + 15_000;
    applyArticleState({ articleIds: ['art-b1'], action: 'save' });
    currentClock = t0 + 16_000;
    applyArticleState({ articleIds: ['art-b2'], action: 'thumbs_up' });

    await undoToast!.action!.run();
    expect(
      (await getOfflineMutations('admin')).map(
        (m) => `${m.articleId}:${m.type}`,
      ),
    ).toEqual(['art-post-save:save']);
    expect(
      (
        await replayOfflineMutations('admin', {
          fetchImpl: routeFetch,
          now: currentClock + 20,
        })
      ).synced,
    ).toBe(1);

    // Path 4: `/recovery` restore & undo (`POST /api/article-state` + `POST /api/article-state/undo`)
    const { preBackupOperationId } = await setupScenario(true);
    const restoreHeaders = await getStoredStateAnchorHeader('admin');
    const restoreRes = await routeFetch('/api/article-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...restoreHeaders },
      body: JSON.stringify({ articleIds: ['art-hidden'], action: 'restore' }),
    });
    const restoreJson = (await restoreRes.json()) as Record<string, unknown>;
    await recordMutationWatermarkAndRefreshIfRolledBack(
      'admin',
      restoreJson.previousServerStateAt as number,
      restoreJson.serverStateAt as number,
      extractMutationWatermarkMetadata(restoreJson),
    );
    expect(
      (await getOfflineMutations('admin')).map(
        (m) => `${m.articleId}:${m.type}`,
      ),
    ).toEqual(['art-post-save:save']);

    // Also verify `/recovery` undo right after another backup restore
    await replayOfflineMutations('admin', {
      fetchImpl: routeFetch,
      now: currentClock + 20,
    });
    const secondBackup = captureFullSqliteBackup();
    currentClock += 5_000;
    db.prepare('UPDATE articles SET saved = 0 WHERE id = ?').run(
      'art-post-save',
    );
    applyArticleState({ articleIds: ['art-post-save'], action: 'save' });
    await refreshOfflineArticleBodies('admin', routeFetch);
    restoreFullSqliteBackup(secondBackup);
    db.prepare('UPDATE articles SET saved = 0 WHERE id = ?').run(
      'art-post-save',
    );

    const undoHeaders = await getStoredStateAnchorHeader('admin');
    const recUndoRes = await routeFetch('/api/article-state/undo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...undoHeaders },
      body: JSON.stringify({ operationId: preBackupOperationId }),
    });
    const recUndoJson = (await recUndoRes.json()) as Record<string, unknown>;
    await recordMutationWatermarkAndRefreshIfRolledBack(
      'admin',
      recUndoJson.previousServerStateAt as number,
      recUndoJson.serverStateAt as number,
      extractMutationWatermarkMetadata(recUndoJson),
    );
    expect(
      (await getOfflineMutations('admin')).map(
        (m) => `${m.articleId}:${m.type}`,
      ),
    ).toEqual(['art-post-save:save']);

    // Path 5: `static/offline.js` fallback replay on reconnect without a Service Worker controller
    await setupScenario(true);
    const offlineHtml = readFileSync(
      resolve(process.cwd(), 'static/offline.html'),
      'utf8',
    );
    const offlineScript = readFileSync(
      resolve(process.cwd(), 'static/offline.js'),
      'utf8',
    );
    const {
      document: fallbackDoc,
      Element,
      HTMLElement,
      HTMLAnchorElement,
      HTMLInputElement,
      Node,
      DOMParser,
    } = parseHTML(offlineHtml);
    Object.defineProperty(fallbackDoc, 'cookie', {
      configurable: true,
      get: () => 'feed-me-maybe-csrf=csrf-token-1',
    });
    Object.defineProperty(fallbackDoc, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });

    const idbStores: Record<string, Map<string, Record<string, unknown>>> = {
      meta: new Map(
        [...memory.meta.entries()].map(([key, value]) => [key, { key, value }]),
      ),
      articles: new Map(
        [...(memory.stores.get('articles')?.entries() ?? [])].map(([k, v]) => [
          k,
          structuredClone(v) as Record<string, unknown>,
        ]),
      ),
      digests: new Map(),
      outbox: new Map(),
    };
    // Queue an offline `read` mutation in fallback IndexedDB before reconnecting
    idbStores.outbox.set('offline-mut-fallback-read', {
      id: 'offline-mut-fallback-read',
      idempotencyKey: 'idem-fallback-read-1',
      scope: 'admin',
      articleId: 'art-target',
      type: 'read',
      dedupeKey: 'art-target:read',
      sequence: 1,
      queuedAt: currentClock,
      attempts: 0,
      nextAttemptAt: 0,
      state: 'pending',
    });

    const keyPaths: Record<string, string> = {
      meta: 'key',
      articles: 'key',
      digests: 'key',
      outbox: 'id',
    };
    const makeIdbReq = <T>(compute: () => T, track: () => () => void) => {
      const done = track();
      let handler: (() => void) | undefined;
      const result = compute();
      const req = {
        result,
        get onsuccess() {
          return handler;
        },
        set onsuccess(fn: (() => void) | undefined) {
          handler = fn;
          if (typeof fn === 'function') {
            queueMicrotask(() => {
              fn();
              done();
            });
          } else {
            done();
          }
        },
      };
      queueMicrotask(() => {
        if (!handler) done();
      });
      return req;
    };
    const fakeIndexedDB = {
      open: () => {
        const req: Record<string, unknown> = {
          result: {
            objectStoreNames: { contains: () => true },
            transaction: () => {
              let pending = 0;
              let finished = false;
              const tx: Record<string, unknown> = {};
              const maybeComplete = () => {
                if (finished || pending > 0) return;
                finished = true;
                queueMicrotask(() => {
                  if (typeof tx.oncomplete === 'function') tx.oncomplete();
                });
              };
              const track = () => {
                pending += 1;
                let released = false;
                return () => {
                  if (released) return;
                  released = true;
                  pending -= 1;
                  maybeComplete();
                };
              };
              tx.objectStore = (name: string) => {
                const s = idbStores[name]!;
                const kp = keyPaths[name]!;
                return {
                  get: (k: string) => makeIdbReq(() => s.get(k), track),
                  getAll: () => makeIdbReq(() => Array.from(s.values()), track),
                  put: (val: Record<string, unknown>) => {
                    s.set(String(val[kp]), val);
                    return makeIdbReq(() => val[kp], track);
                  },
                  delete: (k: string) => {
                    s.delete(k);
                    return makeIdbReq(() => undefined, track);
                  },
                };
              };
              queueMicrotask(maybeComplete);
              return tx;
            },
          },
        };
        queueMicrotask(() => {
          if (typeof req.onsuccess === 'function') req.onsuccess();
        });
        return req;
      },
    };

    const windowListeners = new Map<string, Array<() => void>>();
    const fakeLocation = {
      pathname: '/saved',
      search: '',
      hash: '',
      origin: 'http://localhost',
      reload: () => undefined,
    };
    const fakeWindow = {
      location: fakeLocation,
      addEventListener: (type: string, cb: () => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(cb);
        windowListeners.set(type, list);
      },
    };
    const fakeNavigator = { onLine: false };
    const SafeURL = class extends URL {
      constructor(input: string | URL, base?: string | URL) {
        super(input, base ?? 'http://localhost');
      }
    };
    const runOfflineScript = new Function(
      'window',
      'document',
      'location',
      'navigator',
      'indexedDB',
      'Element',
      'HTMLElement',
      'HTMLAnchorElement',
      'HTMLInputElement',
      'Node',
      'DOMParser',
      'URL',
      'URLSearchParams',
      'fetch',
      'AbortSignal',
      offlineScript,
    );
    runOfflineScript(
      fakeWindow,
      fallbackDoc,
      fakeLocation,
      fakeNavigator,
      fakeIndexedDB,
      Element,
      HTMLElement,
      HTMLAnchorElement,
      HTMLInputElement,
      Node,
      DOMParser,
      SafeURL,
      URLSearchParams,
      routeFetch,
      AbortSignal,
    );
    await new Promise((r) => setTimeout(r, 25));

    // Reconnect without a Service Worker controller: `static/offline.js` replays `art-target:read`,
    // detects `stateAnchorPresent: false` despite multi-browser writes, reconciles `art-post-save:save`,
    // and replays it back to SQLite!
    fakeNavigator.onLine = true;
    for (const cb of windowListeners.get('online') ?? []) cb();
    await new Promise((r) => setTimeout(r, 60));

    expect(idbStores.outbox.size).toBe(0);
    expect(
      (
        db
          .prepare('SELECT saved FROM articles WHERE id = ?')
          .get('art-post-save') as { saved: number }
      ).saved,
    ).toBe(1);

    nowSpy.mockRestore();
  });

  it('reconciles paginated /saved Page 1 with 26+ server bookmarks past the 60s online-save window without duplicating Page 2 items', async () => {
    const db = getDb();
    const t0 = 1_700_600_000_000;
    let currentClock = t0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentClock);

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, open_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-saved',
      'https://feeds.invalid/saved.xml',
      'Saved Feed',
      'Reading',
      1,
      'app',
      t0,
      t0,
    );

    const insertArt = db.prepare(`
      INSERT INTO articles (
        id, feed_id, url, title, summary, content, body_origin, saved, read,
        published_at, fetched_at, created_at, updated_at
      ) VALUES (?, 'feed-saved', ?, ?, ?, ?, 'crawled', 0, 0, ?, ?, ?, ?)
    `);

    // 28 pre-backup saved bookmarks (`bm-pre-01` oldest -> `bm-pre-28` newest; Page 1 shows 28..04, Page 2 shows 03..01)
    for (let i = 1; i <= 28; i += 1) {
      const id = `bm-pre-${String(i).padStart(2, '0')}`;
      const ts = t0 + i * 100;
      currentClock = ts;
      insertArt.run(
        id,
        `https://feeds.invalid/${id}`,
        `Pre Bookmark ${id}`,
        `Summary ${id}`,
        `<p>Body ${id}</p>`,
        ts,
        ts,
        ts,
        ts,
      );
      applyArticleState({ articleIds: [id], action: 'save' });
    }

    // Pre-backup unsaved article that will be saved AFTER the backup
    insertArt.run(
      'art-pre-saved-post',
      'https://feeds.invalid/art-pre-saved-post',
      'Saved After Backup (Pre Article)',
      'Summary pre-saved-post',
      '<p>Pre article body</p>',
      t0 + 50,
      t0 + 50,
      t0 + 50,
      t0 + 50,
    );

    const fullBackup = captureFullSqliteBackup();

    // Post-backup: save `art-pre-saved-post` AND newly ingested `art-post-saved`, plus settle online-saves
    currentClock = t0 + 10_000;
    const savePreOutcome = applyArticleState({
      articleIds: ['art-pre-saved-post'],
      action: 'save',
    });
    recordSettledOnlineSave(
      'admin',
      'art-pre-saved-post',
      savePreOutcome.serverRevision,
    );

    currentClock = t0 + 11_000;
    insertArt.run(
      'art-post-saved',
      'https://feeds.invalid/art-post-saved',
      'Saved After Backup (Post Article)',
      'Summary post-saved',
      '<p>Post-backup full HTML body</p>',
      currentClock,
      currentClock,
      currentClock,
      currentClock,
    );
    const savePostOutcome = applyArticleState({
      articleIds: ['art-post-saved'],
      action: 'save',
    });
    recordSettledOnlineSave(
      'admin',
      'art-post-saved',
      savePostOutcome.serverRevision,
    );

    // Hydrate Client A's offline snapshot (all 30 bookmarks cached in IndexedDB)
    const snapRes = await getOfflineSnapshot({
      request: new Request('http://localhost/api/offline/articles'),
      url: new URL('http://localhost/api/offline/articles'),
      locals: { sessionId: 'sess-saved' },
    } as never);
    await cacheOfflineSnapshot(
      'admin',
      (await snapRes.json()) as Parameters<typeof cacheOfflineSnapshot>[1],
    );

    // Restore SQLite backup (28 server bookmarks remain; `art-pre-saved-post` is unsaved; `art-post-saved` is gone)
    restoreFullSqliteBackup(fullBackup);

    // Advance clock by 65,000 ms — strictly past `SETTLED_SAVE_RETENTION_MS = 60_000` in `online-saves.ts`!
    currentClock += 65_000;

    const anchorHeader = await getStoredStateAnchorHeader('admin');
    const savedPage1 = (await loadSavedPage({
      locals: { sessionId: 'sess-saved' },
      url: new URL('http://localhost/saved?page=1'),
      request: new Request('http://localhost/saved?page=1', {
        headers: anchorHeader,
      }),
      depends: () => undefined,
    } as never)) as {
      articles: OfflineArticle[];
      page: number;
      totalArticles: number;
      totalPages: number;
      initialHasMore: boolean;
      snapshotAt: number;
      snapshotRevision: number;
      serverStateAt: number;
      stateLineageId: string;
      stateHistoryAnchor: string | null;
      stateAnchorPresent?: boolean;
      savedArticleIds?: string[];
    };

    expect(savedPage1.totalArticles).toBe(28);
    expect(savedPage1.totalPages).toBe(2);
    expect(savedPage1.articles).toHaveLength(25);
    expect(savedPage1.savedArticleIds).toHaveLength(28);
    expect(savedPage1.stateAnchorPresent).toBe(false);

    // Mirror `/saved/+page.svelte` hydration & projection sequence
    await cacheSavedArticles('admin', savedPage1.articles, {
      snapshotAt: savedPage1.snapshotAt,
      snapshotRevision: savedPage1.snapshotRevision,
      serverStateAt: savedPage1.serverStateAt,
      stateLineageId: savedPage1.stateLineageId,
      stateHistoryAnchor: savedPage1.stateHistoryAnchor,
      stateAnchorPresent: savedPage1.stateAnchorPresent,
      savedArticleIds: savedPage1.savedArticleIds,
      page: savedPage1.page,
      totalPages: savedPage1.totalPages,
      totalArticles: savedPage1.totalArticles,
      hasMore: savedPage1.initialHasMore,
    });

    const projectedPage1 = await reconcileArticlesWithOfflineState(
      'admin',
      savedPage1.articles,
      {
        savedOnly: true,
        includeRetainedSaved: true,
        isFullSavedSnapshot: true,
        savedArticleIds: savedPage1.savedArticleIds,
        snapshotRevision: savedPage1.snapshotRevision,
        snapshotAt: savedPage1.snapshotAt,
      },
    );

    // Both post-backup saves are immediately queued in outbox AND retained on Page 1 past 60s
    const queuedMutations = await getOfflineMutations('admin');
    expect(
      queuedMutations.map((m) => `${m.articleId}:${m.type}`).sort(),
    ).toEqual(['art-post-saved:save', 'art-pre-saved-post:save']);

    const projectedIds = projectedPage1.map((a) => a.id);
    expect(projectedIds).toContain('art-pre-saved-post');
    expect(projectedIds).toContain('art-post-saved');
    // Page 2 server bookmarks (`bm-pre-01`..`bm-pre-03`) are NOT duplicated onto Page 1 as `local_only`!
    expect(projectedIds).not.toContain('bm-pre-01');
    expect(projectedIds).not.toContain('bm-pre-02');
    expect(projectedIds).not.toContain('bm-pre-03');
    expect(projectedPage1).toHaveLength(27);

    // Replay outbox: `art-pre-saved-post` restores to `saved = 1` in SQLite; `art-post-saved` stays protected locally
    const replayRes = await replayOfflineMutations('admin', {
      fetchImpl: async (input, init) =>
        postInteraction({
          request: new Request(
            new URL(String(input), 'http://localhost'),
            init,
          ),
          locals: { sessionId: 'sess-saved' },
        } as never),
      now: currentClock + 50,
    });
    expect(replayRes).toMatchObject({
      synced: 1,
      remaining: 1,
      rollbackDetected: true,
    });
    expect(
      (
        db
          .prepare('SELECT saved FROM articles WHERE id = ?')
          .get('art-pre-saved-post') as { saved: number }
      ).saved,
    ).toBe(1);
    const cachedPost = (await getCachedSavedArticles('admin')).find(
      (a) => a.id === 'art-post-saved',
    );
    expect(cachedPost).toMatchObject({
      id: 'art-post-saved',
      saved: true,
      local_only: true,
      content: '<p>Post-backup full HTML body</p>',
    });

    nowSpy.mockRestore();
  });

  it('runs static/offline.js rollback recovery alongside an HTTP 409 conflict while preserving conflict reporting, and skips recovery on HTTP 401/403 auth blocks', async () => {
    const offlineHtml = readFileSync(
      resolve(process.cwd(), 'static/offline.html'),
      'utf8',
    );
    const offlineScript = readFileSync(
      resolve(process.cwd(), 'static/offline.js'),
      'utf8',
    );

    const runFallbackScenario = async (otherStatus: 409 | 401 | 403) => {
      const {
        document: fallbackDoc,
        Element,
        HTMLElement,
        HTMLAnchorElement,
        HTMLInputElement,
        Node,
        DOMParser,
      } = parseHTML(offlineHtml);
      Object.defineProperty(fallbackDoc, 'cookie', {
        configurable: true,
        get: () => 'feed-me-maybe-csrf=csrf-token-1',
      });
      Object.defineProperty(fallbackDoc, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });

      const idbStores: Record<string, Map<string, Record<string, unknown>>> = {
        meta: new Map([
          ['active-scope', { key: 'active-scope', value: 'admin' }],
          [
            'server-state-watermark:admin',
            { key: 'server-state-watermark:admin', value: 2_000 },
          ],
        ]),
        articles: new Map([
          [
            'admin:art-post-backup-bookmark',
            {
              key: 'admin:art-post-backup-bookmark',
              scope: 'admin',
              id: 'art-post-backup-bookmark',
              url: 'https://example.com/art-post-backup-bookmark',
              title: 'Post-backup Bookmark',
              saved: true,
              saved_at: 2_000,
              syncedServerStateAt: 2_000,
              cacheVersion: 'v1',
              cachedAt: 2_000,
              updatedAt: 2_000,
            },
          ],
        ]),
        digests: new Map(),
        outbox: new Map([
          [
            'mut-404-save',
            {
              id: 'mut-404-save',
              idempotencyKey: 'idem-404-save',
              scope: 'admin',
              articleId: 'art-missing-404',
              type: 'save',
              dedupeKey: 'art-missing-404:save',
              sequence: 1,
              queuedAt: 2_000,
              attempts: 0,
              nextAttemptAt: 0,
              state: 'pending',
            },
          ],
          [
            'mut-other-status',
            {
              id: 'mut-other-status',
              idempotencyKey: 'idem-other-status',
              scope: 'admin',
              articleId: 'art-other-status',
              type: 'hide',
              dedupeKey: 'art-other-status:hide',
              sequence: 2,
              queuedAt: 2_001,
              attempts: 0,
              nextAttemptAt: 0,
              state: 'pending',
            },
          ],
        ]),
      };

      const keyPaths: Record<string, string> = {
        meta: 'key',
        articles: 'key',
        digests: 'key',
        outbox: 'id',
      };
      const makeIdbReq = <T>(compute: () => T, track: () => () => void) => {
        const done = track();
        let handler: (() => void) | undefined;
        const result = compute();
        const req = {
          result,
          get onsuccess() {
            return handler;
          },
          set onsuccess(fn: (() => void) | undefined) {
            handler = fn;
            if (typeof fn === 'function') {
              queueMicrotask(() => {
                fn();
                done();
              });
            } else {
              done();
            }
          },
        };
        queueMicrotask(() => {
          if (!handler) done();
        });
        return req;
      };
      const fakeIndexedDB = {
        open: () => {
          const req: Record<string, unknown> = {
            result: {
              objectStoreNames: { contains: () => true },
              transaction: () => {
                let pending = 0;
                let finished = false;
                const tx: Record<string, unknown> = {};
                const maybeComplete = () => {
                  if (finished || pending > 0) return;
                  finished = true;
                  queueMicrotask(() => {
                    if (typeof tx.oncomplete === 'function') tx.oncomplete();
                  });
                };
                const track = () => {
                  pending += 1;
                  let released = false;
                  return () => {
                    if (released) return;
                    released = true;
                    pending -= 1;
                    maybeComplete();
                  };
                };
                tx.objectStore = (name: string) => {
                  const s = idbStores[name]!;
                  const kp = keyPaths[name]!;
                  return {
                    get: (k: string) => makeIdbReq(() => s.get(k), track),
                    getAll: () =>
                      makeIdbReq(() => Array.from(s.values()), track),
                    put: (val: Record<string, unknown>) => {
                      s.set(String(val[kp]), val);
                      return makeIdbReq(() => val[kp], track);
                    },
                    delete: (k: string) => {
                      s.delete(k);
                      return makeIdbReq(() => undefined, track);
                    },
                  };
                };
                queueMicrotask(maybeComplete);
                return tx;
              },
            },
          };
          queueMicrotask(() => {
            if (typeof req.onsuccess === 'function') req.onsuccess();
          });
          return req;
        },
      };

      let offlineArticlesFetches = 0;
      const replayedRecoverySaves: string[] = [];
      const mockFetch = async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        const url = String(input);
        if (url === '/api/offline/articles') {
          offlineArticlesFetches += 1;
          return Response.json({
            articles: [],
            savedArticles: [],
            savedArticleIds: [],
            serverStateAt: 1_000,
          });
        }
        if (url === '/api/interactions') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            articleId?: string;
            type?: string;
          };
          if (body.articleId === 'art-missing-404') {
            return Response.json({ error: 'Not found' }, { status: 404 });
          }
          if (body.articleId === 'art-other-status') {
            return Response.json(
              {
                error:
                  otherStatus === 409
                    ? 'Article state version conflict'
                    : 'Unauthorized',
              },
              { status: otherStatus },
            );
          }
          if (
            body.articleId === 'art-post-backup-bookmark' &&
            body.type === 'save'
          ) {
            replayedRecoverySaves.push(body.articleId);
            return Response.json({ ok: true, serverStateAt: 2_500 });
          }
        }
        return Response.json({ ok: true });
      };

      const windowListeners = new Map<string, Array<() => void>>();
      const fakeLocation = {
        pathname: '/saved',
        search: '',
        hash: '',
        origin: 'http://localhost',
        reload: () => undefined,
      };
      const fakeWindow = {
        location: fakeLocation,
        addEventListener: (type: string, cb: () => void) => {
          const list = windowListeners.get(type) ?? [];
          list.push(cb);
          windowListeners.set(type, list);
        },
      };
      const fakeNavigator = { onLine: false };
      const SafeURL = class extends URL {
        constructor(input: string | URL, base?: string | URL) {
          super(input, base ?? 'http://localhost');
        }
      };
      const runOfflineScript = new Function(
        'window',
        'document',
        'location',
        'navigator',
        'indexedDB',
        'Element',
        'HTMLElement',
        'HTMLAnchorElement',
        'HTMLInputElement',
        'Node',
        'DOMParser',
        'URL',
        'URLSearchParams',
        'fetch',
        'AbortSignal',
        offlineScript,
      );
      runOfflineScript(
        fakeWindow,
        fallbackDoc,
        fakeLocation,
        fakeNavigator,
        fakeIndexedDB,
        Element,
        HTMLElement,
        HTMLAnchorElement,
        HTMLInputElement,
        Node,
        DOMParser,
        SafeURL,
        URLSearchParams,
        mockFetch,
        AbortSignal,
      );
      await new Promise((r) => setTimeout(r, 25));

      fakeNavigator.onLine = true;
      for (const cb of windowListeners.get('online') ?? []) cb();
      await new Promise((r) => setTimeout(r, 60));

      return {
        offlineArticlesFetches,
        replayedRecoverySaves,
        outbox: Array.from(idbStores.outbox.values()),
        statusText: fallbackDoc.getElementById('status')?.textContent ?? '',
      };
    };

    // 1. 404 save rollback + HTTP 409 conflict: fetches /api/offline/articles, replays post-backup save, and preserves conflict reporting
    const conflictOutcome = await runFallbackScenario(409);
    expect(conflictOutcome.offlineArticlesFetches).toBe(1);
    expect(conflictOutcome.replayedRecoverySaves).toEqual([
      'art-post-backup-bookmark',
    ]);
    expect(
      conflictOutcome.outbox.find((item) => item.id === 'mut-other-status'),
    ).toMatchObject({
      state: 'conflict',
      blockedStatus: 409,
    });
    expect(conflictOutcome.statusText).toContain(
      'Some offline actions need attention. Reload online to review.',
    );

    // 2. 404 save rollback + HTTP 401 auth block: skips /api/offline/articles until sign-in
    const auth401Outcome = await runFallbackScenario(401);
    expect(auth401Outcome.offlineArticlesFetches).toBe(0);
    expect(auth401Outcome.replayedRecoverySaves).toEqual([]);
    expect(auth401Outcome.statusText).toContain('Session expired');

    // 3. 404 save rollback + HTTP 403 auth block: skips /api/offline/articles
    const auth403Outcome = await runFallbackScenario(403);
    expect(auth403Outcome.offlineArticlesFetches).toBe(0);
    expect(auth403Outcome.replayedRecoverySaves).toEqual([]);
    expect(auth403Outcome.statusText).toContain(
      'Some offline actions need attention. Reload online to review.',
    );
  });
});
