import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import type { OfflineMutation } from '#lib/offline/types.ts';

const offlineMemory = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>([
    ['articles', new Map()],
    ['digests', new Map()],
    ['outbox', new Map()],
  ]);
  const meta = new Map<string, string | number>();
  const keyFor = (record: unknown): string => {
    const value = record as { key?: string; id?: string };
    return value.key ?? value.id ?? '';
  };

  return {
    stores,
    meta,
    reset() {
      for (const store of stores.values()) store.clear();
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
      for (const store of stores.values()) store.clear();
      meta.clear();
    },
    async putRecords(name: string, records: unknown[]) {
      const store = stores.get(name)!;
      for (const record of records) store.set(keyFor(record), record);
    },
    async replaceRecords(
      name: string,
      records: unknown[],
      removed: string[] = [],
    ) {
      const store = stores.get(name)!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(record), record);
    },
    async settleOutboxReplay(updated: OfflineMutation[], removedIds: string[]) {
      const outbox = stores.get('outbox')!;
      for (const id of removedIds) outbox.delete(id);
      for (const item of updated) {
        if (outbox.has(item.id)) outbox.set(item.id, item);
      }
    },
  };
});

vi.mock('../../../lib/offline/db', () => offlineMemory);

import { POST as postArticleState } from './+server';
import { POST as postArticleStateUndo } from './undo/+server';
import { GET as getRecovery } from './recovery/+server';
import { POST as postInteractions } from '../interactions/+server';
import { POST as postSettings } from '../settings/+server';
import { load as loadReaderArticle } from '../../articles/[id]/+page.server';
import {
  buildInteractionRequest,
  enqueueOfflineMutation,
  getOfflineMutations,
  replayOfflineMutations,
} from '#lib/offline/outbox.ts';
import { cacheArticles, getCachedArticles } from '#lib/offline/store.ts';

describe('cross-entry-point reversal and replay integration', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-reversal-replay-');
  });

  beforeEach(async () => {
    offlineMemory.reset();
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    db.exec(`
      DELETE FROM article_state_history;
      DELETE FROM user_interactions;
      DELETE FROM user_preference_memory_archive;
      DELETE FROM user_preference_memory;
      DELETE FROM articles;
      DELETE FROM feeds;
      DELETE FROM app_settings WHERE key = 'hide_on_open';
    `);
  });

  afterAll(() => {
    testDb.cleanup();
  });

  async function jsonPost(
    handler: (event: never) => Response | Promise<Response>,
    url: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) {
    const res = await handler({
      request: new Request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
      locals: { sessionId: 'session-test' },
    } as never);
    return {
      status: res.status,
      data: (await res.json()) as Record<string, unknown>,
    };
  }

  it('reverses, replays idempotently, and guards conflicts across /api/article-state, /undo, and /recovery', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getArticleState } = await import('#lib/server/article-state.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-main', 'https://example.com/main.xml', 'Main Feed', now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, categories, jev_score, heuristic_score, combined_score,
         fetched_at, created_at, updated_at)
       VALUES (?, 'feed-main', ?, ?, ?, ?, 0.85, 72, 81, ?, ?, ?)`,
    );
    insertArticle.run(
      'ep-boost',
      'https://example.com/ep-boost',
      'Boost Upgrade Story',
      'Ada Lovelace',
      '["compilers"]',
      now,
      now,
      now,
    );
    insertArticle.run(
      'ep-visible-peer',
      'https://example.com/ep-visible',
      'Visible Cohort Peer',
      'Grace Hopper',
      '["systems"]',
      now,
      now,
      now,
    );
    insertArticle.run(
      'ep-rejected',
      'https://example.com/ep-rejected',
      'Rejected Then Liked',
      'Barbara Liskov',
      '["distributed"]',
      now,
      now,
      now,
    );

    // 1. Idempotent POST /api/article-state thumbs_up -> boost upgrade -> undo -> repeat undo -> unthumbs_up
    const likeFirst = await jsonPost(
      postArticleState,
      'http://localhost/api/article-state',
      {
        articleId: 'ep-boost',
        action: 'thumbs_up',
        visibleArticleIds: ['ep-visible-peer'],
      },
      { 'idempotency-key': 'idem-like-1' },
    );
    expect(likeFirst.status).toBe(200);
    // Visible peer score invalidated by explicit feedback cohort refresh (#198)
    expect(
      db
        .prepare('SELECT combined_score FROM articles WHERE id = ?')
        .get('ep-visible-peer'),
    ).toEqual({ combined_score: null });

    const versionAfterLike = getArticleState('ep-boost')?.stateVersion;
    const likeReplay = await jsonPost(
      postArticleState,
      'http://localhost/api/article-state',
      {
        articleId: 'ep-boost',
        action: 'thumbs_up',
        idempotencyKey: 'idem-like-1',
      },
    );
    expect(likeReplay.data.idempotent).toBe(true);
    expect(getArticleState('ep-boost')?.stateVersion).toBe(versionAfterLike);

    // Upgrade thumbs_up (0.24 * 0.65 = 0.156) to boost (0.45 * 0.65 = 0.2925 raw_mass, boosted = true) (#233/#207)
    const boostUpgrade = await jsonPost(
      postArticleState,
      'http://localhost/api/article-state',
      { articleId: 'ep-boost', action: 'boost' },
    );
    expect(getArticleState('ep-boost')).toMatchObject({
      thumbsUp: true,
      boosted: true,
      hidden: false,
    });
    const boostedAuthorMem = db
      .prepare(
        "SELECT strength, raw_mass, evidence_count FROM user_preference_memory WHERE label = 'author:ada_lovelace' AND polarity = 'positive'",
      )
      .get() as { strength: number; raw_mass: number; evidence_count: number };
    expect(boostedAuthorMem.raw_mass).toBeCloseTo(0.45 * 0.65, 5);
    expect(boostedAuthorMem.strength).toBeLessThanOrEqual(1);
    expect(boostedAuthorMem.evidence_count).toBe(1);

    // Undo boost upgrade -> restores thumbsUp: true, boosted: false, raw_mass = 0.24 * 0.65 = 0.156
    const undoBoost = await jsonPost(
      postArticleStateUndo,
      'http://localhost/api/article-state/undo',
      {
        operationId: boostUpgrade.data.operationId,
        visibleArticleIds: ['ep-visible-peer'],
      },
    );
    expect(undoBoost.status).toBe(200);
    expect(undoBoost.data).toMatchObject({
      restoredArticleIds: ['ep-boost'],
      conflicts: [],
    });
    expect(getArticleState('ep-boost')).toMatchObject({
      thumbsUp: true,
      boosted: false,
    });
    const afterUndoBoostMem = db
      .prepare(
        "SELECT raw_mass, evidence_count FROM user_preference_memory WHERE label = 'author:ada_lovelace' AND polarity = 'positive'",
      )
      .get() as { raw_mass: number; evidence_count: number };
    expect(afterUndoBoostMem.raw_mass).toBeCloseTo(0.24 * 0.65, 5);
    expect(afterUndoBoostMem.evidence_count).toBe(1);

    // Repeat undo is idempotent and does not double-retract
    const repeatUndoBoost = await jsonPost(
      postArticleStateUndo,
      'http://localhost/api/article-state/undo',
      { operationId: boostUpgrade.data.operationId },
    );
    expect(repeatUndoBoost.data).toMatchObject({
      alreadyUndone: true,
      restoredArticleIds: [],
    });
    const afterRepeatMem = db
      .prepare(
        "SELECT raw_mass FROM user_preference_memory WHERE label = 'author:ada_lovelace' AND polarity = 'positive'",
      )
      .get() as { raw_mass: number };
    expect(afterRepeatMem.raw_mass).toBeCloseTo(0.24 * 0.65, 5);

    // Re-boost and then unthumbs_up -> retracts full 0.45 boosted mass to zero
    await jsonPost(postArticleState, 'http://localhost/api/article-state', {
      articleId: 'ep-boost',
      action: 'boost',
    });
    await jsonPost(postArticleState, 'http://localhost/api/article-state', {
      articleId: 'ep-boost',
      action: 'unthumbs_up',
    });
    expect(getArticleState('ep-boost')).toMatchObject({
      thumbsUp: false,
      boosted: false,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM user_preference_memory WHERE label = 'author:ada_lovelace'",
        )
        .get(),
    ).toEqual({ c: 0 });

    // 2. Reject -> thumbs_up restores visibility (#157), undo restores rejected recovery reason, stale undo conflicts
    await jsonPost(postArticleState, 'http://localhost/api/article-state', {
      articleId: 'ep-rejected',
      action: 'reject',
    });
    const likeRejected = await jsonPost(
      postArticleState,
      'http://localhost/api/article-state',
      { articleId: 'ep-rejected', action: 'thumbs_up' },
    );
    expect(getArticleState('ep-rejected')).toMatchObject({
      hidden: false,
      rejected: false,
      thumbsDown: false,
      thumbsUp: true,
    });

    const recAfterLike = await getRecovery({
      locals: { sessionId: 'session-test' },
      url: new URL('http://localhost/api/article-state/recovery?reason=all'),
    } as never);
    const recJson1 = (await recAfterLike.json()) as {
      articles: Array<{ id: string; hideReason: string }>;
    };
    expect(recJson1.articles.map((item) => item.id)).not.toContain(
      'ep-rejected',
    );

    await jsonPost(
      postArticleStateUndo,
      'http://localhost/api/article-state/undo',
      { operationId: likeRejected.data.operationId },
    );
    const recAfterUndo = await getRecovery({
      locals: { sessionId: 'session-test' },
      url: new URL('http://localhost/api/article-state/recovery?reason=all'),
    } as never);
    const recJson2 = (await recAfterUndo.json()) as {
      articles: Array<{ id: string; hideReason: string }>;
    };
    expect(
      recJson2.articles.find((item) => item.id === 'ep-rejected')?.hideReason,
    ).toBe('rejected');

    // Conflict safety: restore then save blocks stale undo of restore
    const restoreOp = await jsonPost(
      postArticleState,
      'http://localhost/api/article-state',
      { articleId: 'ep-rejected', action: 'restore' },
    );
    await jsonPost(postArticleState, 'http://localhost/api/article-state', {
      articleId: 'ep-rejected',
      action: 'save',
    });
    const conflictUndo = await jsonPost(
      postArticleStateUndo,
      'http://localhost/api/article-state/undo',
      { operationId: restoreOp.data.operationId },
    );
    expect(conflictUndo.data).toMatchObject({
      restoredArticleIds: [],
      conflicts: ['ep-rejected'],
    });
    expect(getArticleState('ep-rejected')).toMatchObject({
      saved: true,
      hidden: false,
      rejected: false,
    });
  });

  it('reverses hide_on_open and guards hidden opens across reader load, /api/interactions, and /api/article-state', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getArticleHideReason } = await import('#lib/server/preferences.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-reader',
      'https://example.com/reader.xml',
      'Reader Feed',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, content, read, hidden, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-reader', ?, ?, ?, '<p>Body</p>', 0, 0, ?, ?, ?)`,
    ).run(
      'reader-story',
      'https://example.com/reader-story',
      'Reader Story',
      'Donald Knuth',
      now,
      now,
      now,
    );

    // 1. Reader load marks unread story read + hidden (hide_on_open) and adds +0.02 open preference
    const loaded = (await loadReaderArticle({
      params: { id: 'reader-story' },
      locals: { sessionId: 'session-test' },
      url: new URL('http://localhost/articles/reader-story'),
    } as never)) as { article: Record<string, unknown> };
    expect(loaded.article).toMatchObject({
      read: 1,
      hidden: 1,
      explicitly_hidden: false,
      hide_reason: 'hide_on_open',
    });
    expect(
      db
        .prepare(
          "SELECT raw_mass FROM user_preference_memory WHERE label = 'author:donald_knuth' AND polarity = 'positive'",
        )
        .get(),
    ).toEqual({ raw_mass: 0.02 });

    // 2. Reversing via online POST /api/interactions (unread) rolls back hide_on_open and open delta (#126)
    const unreadViaInteractions = await jsonPost(
      postInteractions,
      'http://localhost/api/interactions',
      { articleId: 'reader-story', type: 'unread' },
    );
    expect(unreadViaInteractions.status).toBe(200);
    expect(getArticleHideReason('reader-story')).toBeNull();
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('reader-story'),
    ).toEqual({ read: 0, hidden: 0 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM user_preference_memory WHERE label = 'author:donald_knuth'",
        )
        .get(),
    ).toEqual({ c: 0 });

    // 3. Re-open via POST /api/interactions -> reverse via POST /api/article-state -> undo restores hide_on_open
    const reopened = await jsonPost(
      postInteractions,
      'http://localhost/api/interactions',
      { articleId: 'reader-story', type: 'open' },
    );
    expect(reopened.data).toEqual({ success: true, read: true, hidden: true });

    const unreadOp = await jsonPost(
      postArticleState,
      'http://localhost/api/article-state',
      { articleId: 'reader-story', action: 'unread' },
    );
    expect(getArticleHideReason('reader-story')).toBeNull();

    await jsonPost(
      postArticleStateUndo,
      'http://localhost/api/article-state/undo',
      { operationId: unreadOp.data.operationId },
    );
    expect(getArticleHideReason('reader-story')).toBe('hide_on_open');
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('reader-story'),
    ).toEqual({ read: 1, hidden: 1 });

    // 4. Online POST /api/interactions repeated thumbs_up / boost / unthumbs_up stays idempotent (#233)
    await jsonPost(postInteractions, 'http://localhost/api/interactions', {
      articleId: 'reader-story',
      type: 'thumbs_up',
    });
    await jsonPost(postInteractions, 'http://localhost/api/interactions', {
      articleId: 'reader-story',
      type: 'thumbs_up',
    });
    const afterDoubleLike = db
      .prepare(
        "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:donald_knuth' AND polarity = 'positive'",
      )
      .get() as { evidence_count: number };
    expect(afterDoubleLike.evidence_count).toBe(2); // 1 open + 1 thumbs_up

    // 5. Reader load on a rejected article skips open side effects (#157)
    await jsonPost(postInteractions, 'http://localhost/api/interactions', {
      articleId: 'reader-story',
      type: 'unread',
    });
    await jsonPost(postArticleState, 'http://localhost/api/article-state', {
      articleId: 'reader-story',
      action: 'unthumbs_up',
    });
    await jsonPost(postArticleState, 'http://localhost/api/article-state', {
      articleId: 'reader-story',
      action: 'reject',
    });
    const rejectedLoad = (await loadReaderArticle({
      params: { id: 'reader-story' },
      locals: { sessionId: 'session-test' },
      url: new URL('http://localhost/articles/reader-story'),
    } as never)) as { article: Record<string, unknown> };
    expect(rejectedLoad.article).toMatchObject({
      read: 0,
      hidden: 1,
      rejected: 1,
      hide_reason: 'rejected',
    });
  });

  it('coalesces, replays idempotently, guards stale timestamps, and supports undo across the offline outbox', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getArticleState } = await import('#lib/server/article-state.ts');
    const { getArticleHideReason } = await import('#lib/server/preferences.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-offline',
      'https://example.com/offline.xml',
      'Offline Feed',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, jev_score, heuristic_score, combined_score,
         fetched_at, created_at, updated_at)
       VALUES (?, 'feed-offline', ?, ?, ?, 0.8, 70, 79, ?, ?, ?)`,
    );
    insertArticle.run(
      'off-coalesce',
      'https://example.com/off-coalesce',
      'Offline Coalesce Story',
      'Leslie Lamport',
      now,
      now,
      now,
    );
    insertArticle.run(
      'off-open-unread',
      'https://example.com/off-open-unread',
      'Offline Open Unread Story',
      'Robin Milner',
      now,
      now,
      now,
    );
    insertArticle.run(
      'off-visible',
      'https://example.com/off-visible',
      'Offline Visible Peer',
      'John McCarthy',
      now,
      now,
      now,
    );

    // Open off-open-unread online first so it has hide_on_open on both server and IndexedDB cache
    await jsonPost(postInteractions, 'http://localhost/api/interactions', {
      articleId: 'off-open-unread',
      type: 'open',
    });
    expect(getArticleHideReason('off-open-unread')).toBe('hide_on_open');

    await cacheArticles('reader-scope', [
      {
        id: 'off-coalesce',
        url: 'https://example.com/off-coalesce',
        title: 'Offline Coalesce Story',
        read: false,
        hidden: false,
        saved: false,
        thumbs_up: false,
        boosted: false,
        thumbs_down: false,
      },
      {
        id: 'off-open-unread',
        url: 'https://example.com/off-open-unread',
        title: 'Offline Open Unread Story',
        read: true,
        hidden: true,
        saved: true,
        hide_reason: 'hide_on_open',
      },
    ]);

    // Queue offline reversals:
    // - off-coalesce: thumbs_down -> restore (coalesces in :hide group) and thumbs_up -> boost (coalesces in :thumbs_up group)
    // - off-open-unread: unread (clears hide_on_open locally and on server replay)
    const baseTs = Date.now() + 50;
    await enqueueOfflineMutation('reader-scope', {
      articleId: 'off-coalesce',
      type: 'thumbs_down',
      queuedAt: baseTs + 1,
    });
    await enqueueOfflineMutation('reader-scope', {
      articleId: 'off-coalesce',
      type: 'restore',
      queuedAt: baseTs + 2,
    });
    await enqueueOfflineMutation('reader-scope', {
      articleId: 'off-coalesce',
      type: 'thumbs_up',
      queuedAt: baseTs + 3,
    });
    const boostMutation = await enqueueOfflineMutation('reader-scope', {
      articleId: 'off-coalesce',
      type: 'boost',
      queuedAt: baseTs + 4,
      visibleArticleIds: ['off-visible'],
    });
    await enqueueOfflineMutation('reader-scope', {
      articleId: 'off-open-unread',
      type: 'unread',
      queuedAt: baseTs + 5,
    });

    const pending = await getOfflineMutations('reader-scope');
    expect(pending.map((m) => `${m.articleId}:${m.type}`)).toEqual([
      'off-coalesce:restore',
      'off-coalesce:boost',
      'off-open-unread:unread',
    ]);

    // Verify optimistic IndexedDB cache already reflects boosted=true and cleared hide_on_open
    const cachedBeforeReplay = await getCachedArticles('reader-scope');
    expect(
      cachedBeforeReplay.find((item) => item.id === 'off-coalesce'),
    ).toMatchObject({
      hidden: false,
      thumbs_up: true,
      boosted: true,
      thumbs_down: false,
    });
    expect(
      cachedBeforeReplay.find((item) => item.id === 'off-open-unread'),
    ).toMatchObject({
      read: false,
      hidden: false,
      hide_reason: null,
    });

    // Replay outbox against the real POST /api/interactions endpoint
    const routeFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string'
          ? `http://localhost${input}`
          : input.toString();
      return postInteractions({
        request: new Request(url, init),
        locals: { sessionId: 'session-test' },
      } as never);
    };

    const replayResult = await replayOfflineMutations('reader-scope', {
      fetchImpl: routeFetch,
      now: baseTs + 100,
    });
    expect(replayResult).toMatchObject({
      state: 'idle',
      synced: 3,
      remaining: 0,
      conflicts: 0,
    });

    expect(getArticleState('off-coalesce')).toMatchObject({
      thumbsUp: true,
      boosted: true,
      hidden: false,
      rejected: false,
    });
    expect(getArticleState('off-open-unread')).toMatchObject({
      read: false,
      hidden: false,
    });
    expect(getArticleHideReason('off-open-unread')).toBeNull();
    // Visible cohort peer invalidated during offline boost replay (#198)
    expect(
      db
        .prepare('SELECT combined_score FROM articles WHERE id = ?')
        .get('off-visible'),
    ).toEqual({ combined_score: null });

    // Re-delivering the exact boost offline request (dropped response retry) deduplicates cleanly
    const versionBeforeRetry = getArticleState('off-coalesce')?.stateVersion;
    const duplicateInit = buildInteractionRequest(boostMutation);
    const duplicateRes = await postInteractions({
      request: new Request('http://localhost/api/interactions', duplicateInit),
      locals: { sessionId: 'session-test' },
    } as never);
    expect(await duplicateRes.json()).toMatchObject({
      success: true,
      idempotent: true,
    });
    expect(getArticleState('off-coalesce')?.stateVersion).toBe(
      versionBeforeRetry,
    );
    const lamportMem = db
      .prepare(
        "SELECT raw_mass, evidence_count FROM user_preference_memory WHERE label = 'author:leslie_lamport' AND polarity = 'positive'",
      )
      .get() as { raw_mass: number; evidence_count: number };
    expect(lamportMem.raw_mass).toBeCloseTo(0.45 * 0.65, 5);
    expect(lamportMem.evidence_count).toBe(1);

    // Undo the synced offline boost via POST /api/article-state/undo using offline:<idempotencyKey>
    const undoOfflineBoost = await jsonPost(
      postArticleStateUndo,
      'http://localhost/api/article-state/undo',
      { idempotencyKey: `offline:${boostMutation.idempotencyKey}` },
    );
    expect(undoOfflineBoost.data).toMatchObject({
      restoredArticleIds: ['off-coalesce'],
      conflicts: [],
    });
    expect(getArticleState('off-coalesce')).toMatchObject({
      thumbsUp: false,
      boosted: false,
    });

    // Stale offline mutation with queuedAt older than latest server state is rejected with 409 without clobbering state
    const latestUpdatedAt = (
      db
        .prepare('SELECT updated_at FROM articles WHERE id = ?')
        .get('off-coalesce') as { updated_at: number }
    ).updated_at;
    const staleRes = await jsonPost(
      postInteractions,
      'http://localhost/api/interactions',
      {
        articleId: 'off-coalesce',
        type: 'thumbs_down',
        queuedAt: latestUpdatedAt - 5_000,
      },
      {
        'x-offline-idempotency-key': 'stale-key-1',
        'x-offline-protocol': 'v1',
      },
    );
    expect(staleRes.status).toBe(409);
    expect(staleRes.data).toMatchObject({
      error: 'Article state changed more recently on the server',
    });
    expect(getArticleState('off-coalesce')).toMatchObject({
      hidden: false,
      rejected: false,
    });
  });

  it('preserves exemptions, provenance markers, and bounded raw_mass across /api/settings delete/restore and reset_training', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      applyPreferenceModelToArticle,
      calculateHeuristicScore,
      calculateHeuristicScoresForArticles,
      hasExplicitHide,
    } = await import('#lib/server/preferences.ts');
    const { getArticleState } = await import('#lib/server/article-state.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-settings',
      'https://example.com/settings.xml',
      'Settings Feed',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, categories, jev_score, heuristic_score, combined_score,
         fetched_at, created_at, updated_at)
       VALUES (?, 'feed-settings', ?, ?, 'Noisy Pundit', '["hype","drama"]', 0.75, 65, 73, ?, ?, ?)`,
    );
    for (const id of [
      'neg-seed-1',
      'neg-seed-2',
      'neg-seed-3',
      'neg-seed-4',
      'neg-seed-5',
      'neg-seed-6',
      'auto-exempt',
      'auto-reconciled',
    ]) {
      insertArticle.run(
        id,
        `https://example.com/${id}`,
        `Story ${id}`,
        now,
        now,
        now,
      );
    }
    const insertUnrelatedArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, categories, jev_score, heuristic_score, combined_score,
         fetched_at, created_at, updated_at)
       VALUES (?, 'feed-settings', ?, ?, 'Quiet Researcher', '["databases"]', 0.75, 65, 73, ?, ?, ?)`,
    );
    for (const id of ['open-hidden-keep', 'manual-hidden-keep']) {
      insertUnrelatedArticle.run(
        id,
        `https://example.com/${id}`,
        `Unrelated ${id}`,
        now,
        now,
        now,
      );
    }

    // Build negative preference rule via 6 rejections so raw_mass = 1.17 > 1 while strength stays clamped at 1 (#207)
    for (const id of [
      'neg-seed-1',
      'neg-seed-2',
      'neg-seed-3',
      'neg-seed-4',
      'neg-seed-5',
      'neg-seed-6',
    ]) {
      await jsonPost(postArticleState, 'http://localhost/api/article-state', {
        articleId: id,
        action: 'reject',
      });
    }
    applyPreferenceModelToArticle('auto-exempt');
    applyPreferenceModelToArticle('auto-reconciled');
    expect(getArticleState('auto-exempt')?.hidden).toBe(true);
    expect(getArticleState('auto-reconciled')?.hidden).toBe(true);

    // Restore auto-exempt -> grants durable exemption from re-auto-hiding (#147)
    await jsonPost(postArticleState, 'http://localhost/api/article-state', {
      articleId: 'auto-exempt',
      action: 'restore',
    });
    expect(getArticleState('auto-exempt')?.hidden).toBe(false);

    // Also create one hide_on_open item and one manual_hide item
    await jsonPost(postInteractions, 'http://localhost/api/interactions', {
      articleId: 'open-hidden-keep',
      type: 'open',
    });
    await jsonPost(postArticleState, 'http://localhost/api/article-state', {
      articleId: 'manual-hidden-keep',
      action: 'hide',
    });

    const authorPref = db
      .prepare(
        "SELECT id, strength, raw_mass FROM user_preference_memory WHERE label = 'author:noisy_pundit' AND polarity = 'negative'",
      )
      .get() as { id: string; strength: number; raw_mass: number };
    expect(authorPref.raw_mass).toBeCloseTo(6 * 0.3 * 0.65, 4);
    expect(authorPref.raw_mass).toBeGreaterThan(1);
    expect(authorPref.strength).toBe(1);

    // Delete all negative preferences via POST /api/settings -> auto-reconciled unhides, auto-exempt stays unhidden, open/manual stay hidden
    const negRows = db
      .prepare(
        "SELECT id FROM user_preference_memory WHERE polarity = 'negative'",
      )
      .all() as Array<{ id: string }>;
    for (const row of negRows) {
      const delRes = await jsonPost(
        postSettings,
        'http://localhost/api/settings',
        { key: `delete_pref_${row.id}`, value: 'true' },
      );
      expect(delRes.status).toBe(200);
    }
    expect(getArticleState('auto-reconciled')?.hidden).toBe(false);
    expect(getArticleState('auto-exempt')?.hidden).toBe(false);
    expect(getArticleState('open-hidden-keep')?.hidden).toBe(true);
    expect(getArticleState('manual-hidden-keep')?.hidden).toBe(true);

    // Restore archived preference via POST /api/settings -> preserves raw_mass > 1 & bounded strength === 1, and auto-exempt remains exempt (#147/#207)
    const restorePrefRes = await jsonPost(
      postSettings,
      'http://localhost/api/settings',
      { key: `restore_pref_${authorPref.id}`, value: 'true' },
    );
    expect(restorePrefRes.status).toBe(200);
    const restoredAuthor = db
      .prepare(
        "SELECT strength, raw_mass FROM user_preference_memory WHERE label = 'author:noisy_pundit' AND polarity = 'negative'",
      )
      .get() as { strength: number; raw_mass: number };
    expect(restoredAuthor.raw_mass).toBeCloseTo(authorPref.raw_mass, 5);
    expect(restoredAuthor.strength).toBe(1);
    expect(getArticleState('auto-exempt')?.hidden).toBe(false);

    // Restore remaining archived rules so auto-reconciled re-hides under preference_model, then run reset_training (#224)
    for (const row of negRows) {
      if (row.id !== authorPref.id) {
        await jsonPost(postSettings, 'http://localhost/api/settings', {
          key: `restore_pref_${row.id}`,
          value: 'true',
        });
      }
    }
    applyPreferenceModelToArticle('auto-reconciled');
    expect(getArticleState('auto-reconciled')?.hidden).toBe(true);
    expect(getArticleState('auto-exempt')?.hidden).toBe(false);

    const resetRes = await jsonPost(
      postSettings,
      'http://localhost/api/settings',
      { key: 'reset_training', value: 'true' },
    );
    expect(resetRes.status).toBe(200);
    expect(
      db.prepare('SELECT COUNT(*) AS c FROM user_preference_memory').get(),
    ).toEqual({ c: 0 });
    // preference_model hidden articles reconcile back to visible on reset_training, while visibility-only hides stay hidden
    expect(getArticleState('auto-reconciled')?.hidden).toBe(false);
    expect(getArticleState('open-hidden-keep')?.hidden).toBe(true);
    expect(getArticleState('manual-hidden-keep')?.hidden).toBe(true);

    // Recovery reasons remain intact via training_reset_at provenance markers (#224)
    const recRes = await getRecovery({
      locals: { sessionId: 'session-test' },
      url: new URL('http://localhost/api/article-state/recovery?reason=all'),
    } as never);
    const recAfterReset = (await recRes.json()) as {
      articles: Array<{ id: string; hideReason: string }>;
    };
    const reasonsById = new Map(
      recAfterReset.articles.map((item) => [item.id, item.hideReason]),
    );
    expect(reasonsById.has('auto-reconciled')).toBe(false);
    expect(reasonsById.get('open-hidden-keep')).toBe('hide_on_open');
    expect(reasonsById.get('manual-hidden-keep')).toBe('manual_hide');
    expect(reasonsById.get('neg-seed-1')).toBe('rejected');

    // Visibility-only reset markers retain explicit-hide provenance without re-applying -10 heuristic penalties
    expect(hasExplicitHide('manual-hidden-keep')).toBe(true);
    expect(calculateHeuristicScore('manual-hidden-keep')).toBe(50);
    expect(
      calculateHeuristicScoresForArticles(['manual-hidden-keep']).get(
        'manual-hidden-keep',
      ),
    ).toBe(50);
    const restoreNoisyOnly = await jsonPost(
      postSettings,
      'http://localhost/api/settings',
      { key: `restore_pref_${authorPref.id}`, value: 'true' },
    );
    expect(restoreNoisyOnly.status).toBe(200);
    expect(
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .get('manual-hidden-keep'),
    ).toEqual({ heuristic_score: 50 });

    // Restore archived training via POST /api/settings -> restores preference memory, re-hides auto-reconciled, keeps auto-exempt visible!
    const restoreTrainingRes = await jsonPost(
      postSettings,
      'http://localhost/api/settings',
      { key: 'restore_archived_training', value: 'true' },
    );
    expect(restoreTrainingRes.status).toBe(200);
    expect(
      (
        db
          .prepare('SELECT COUNT(*) AS c FROM user_preference_memory')
          .get() as { c: number }
      ).c,
    ).toBeGreaterThan(0);
    expect(getArticleState('auto-reconciled')?.hidden).toBe(true);
    expect(getArticleState('auto-exempt')?.hidden).toBe(false);
  });

  it('reverses declarative HTTP state payloads, state_change patches, and enforces domain-scoped offline replay conflict boundaries', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState } =
      await import('#lib/server/article-state.ts');
    const { getArticleHideReason } = await import('#lib/server/preferences.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-patch',
      'https://example.com/patch.xml',
      'Patch Feed',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, categories, jev_score, heuristic_score, combined_score,
         fetched_at, created_at, updated_at)
       VALUES (?, 'feed-patch', ?, ?, 'Edsger Dijkstra', '["algorithms"]', 0.82, 74, 80, ?, ?, ?)`,
    ).run(
      'patch-story',
      'https://example.com/patch-story',
      'Patch Reversal Story',
      now,
      now,
      now,
    );

    // 1. Open article (sets read=1, hidden=1 via hide_on_open), then reverse via direct state_change patch { read: false }
    await jsonPost(postInteractions, 'http://localhost/api/interactions', {
      articleId: 'patch-story',
      type: 'open',
    });
    expect(getArticleHideReason('patch-story')).toBe('hide_on_open');

    const unreadPatch = applyArticleState(['patch-story'], { read: false });
    expect(getArticleState('patch-story')).toMatchObject({
      read: false,
      hidden: false,
    });
    expect(getArticleHideReason('patch-story')).toBeNull();

    // Undo state_change { read: false } via HTTP /api/article-state/undo restores hide_on_open and open delta
    await jsonPost(
      postArticleStateUndo,
      'http://localhost/api/article-state/undo',
      { operationId: unreadPatch.operationId },
    );
    expect(getArticleState('patch-story')).toMatchObject({
      read: true,
      hidden: true,
    });
    expect(getArticleHideReason('patch-story')).toBe('hide_on_open');

    // 2. Declarative HTTP { state: { read: false } } also rolls back hide_on_open, and { state: { thumbsUp: false } } clears boost
    const httpStateUnread = await jsonPost(
      postArticleState,
      'http://localhost/api/article-state',
      {
        articleId: 'patch-story',
        state: { read: false },
      },
    );
    expect(httpStateUnread.status).toBe(200);
    expect(getArticleState('patch-story')).toMatchObject({
      read: false,
      hidden: false,
    });

    await jsonPost(postArticleState, 'http://localhost/api/article-state', {
      articleId: 'patch-story',
      action: 'boost',
    });
    expect(getArticleState('patch-story')).toMatchObject({
      thumbsUp: true,
      boosted: true,
    });

    const clearLikeState = await jsonPost(
      postArticleState,
      'http://localhost/api/article-state',
      {
        articleId: 'patch-story',
        state: { thumbsUp: false },
      },
    );
    expect(clearLikeState.status).toBe(200);
    expect(getArticleState('patch-story')).toMatchObject({
      thumbsUp: false,
      boosted: false,
    });

    await jsonPost(
      postArticleStateUndo,
      'http://localhost/api/article-state/undo',
      { operationId: clearLikeState.data.operationId },
    );
    expect(getArticleState('patch-story')).toMatchObject({
      thumbsUp: true,
      boosted: true,
    });

    // 3. Domain-scoped offline conflict check (#171): online save does NOT 409-block a slightly older offline unthumbs_up,
    // whereas an online feedback change DOES 409-block a stale offline boost!
    const beforeSaveTs = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await jsonPost(postArticleState, 'http://localhost/api/article-state', {
      articleId: 'patch-story',
      state: { saved: true },
    });

    const crossDomainOffline = await jsonPost(
      postInteractions,
      'http://localhost/api/interactions',
      {
        articleId: 'patch-story',
        type: 'unthumbs_up',
        queuedAt: beforeSaveTs,
      },
      {
        'x-offline-idempotency-key': 'domain-cross-ok',
        'x-offline-protocol': 'v1',
      },
    );
    expect(crossDomainOffline.status).toBe(200);
    expect(getArticleState('patch-story')).toMatchObject({
      saved: true,
      thumbsUp: false,
      boosted: false,
    });

    const staleSameDomain = await jsonPost(
      postInteractions,
      'http://localhost/api/interactions',
      {
        articleId: 'patch-story',
        type: 'boost',
        queuedAt: beforeSaveTs - 1_000,
      },
      {
        'x-offline-idempotency-key': 'domain-same-stale',
        'x-offline-protocol': 'v1',
      },
    );
    expect(staleSameDomain.status).toBe(409);
  });
});
