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

vi.mock('#lib/server/webhooks.ts', () => ({
  dispatchWebhookEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#lib/server/poller.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/server/poller.ts')>();
  return {
    ...actual,
    wakePoller: vi.fn(actual.wakePoller),
  };
});

describe('article state foundation', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-article-state-');
  });

  beforeEach(() => {
    testDb.reset();
    const db = testDb.db;
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-state',
      'https://example.com/state.xml',
      'State Feed',
      now,
      now,
    );
    const insertArticle = db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    insertArticle.run(
      'state-a',
      'feed-state',
      'https://example.com/a',
      'State A',
      now,
      now,
      now,
    );
    insertArticle.run(
      'state-b',
      'feed-state',
      'https://example.com/b',
      'State B',
      now,
      now,
      now,
    );
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('applies explicit timestamps and replays idempotently', async () => {
    const { applyArticleState, getArticleState, getArticleStateHistory } =
      await import('./article-state');
    const first = applyArticleState({
      articleIds: ['state-a'],
      action: 'read',
      idempotencyKey: 'read-state-a-v1',
    });
    const replay = applyArticleState({
      articleIds: ['state-a'],
      action: 'read',
      idempotencyKey: 'read-state-a-v1',
    });
    const state = getArticleState('state-a');

    expect(first.idempotent).toBe(false);
    expect(replay.idempotent).toBe(true);
    expect(replay.operationId).toBe(first.operationId);
    expect(state?.read).toBe(true);
    expect(state?.readAt).toBeTypeOf('number');
    expect(getArticleStateHistory({ articleId: 'state-a' })).toHaveLength(1);
  });

  it('supports atomic bulk transitions and exact recovery', async () => {
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');
    const mutation = applyArticleState({
      articleIds: ['state-a', 'state-b'],
      action: 'hide',
      idempotencyKey: 'hide-batch-v1',
    });
    expect(mutation.changes).toHaveLength(2);
    expect(getArticleState('state-a')?.hidden).toBe(true);
    expect(getArticleState('state-b')?.hidden).toBe(true);

    const undone = undoArticleState({ operationId: mutation.operationId });
    expect(undone.restoredArticleIds.sort()).toEqual(['state-a', 'state-b']);
    expect(undone.conflicts).toEqual([]);
    expect(getArticleState('state-a')?.hidden).toBe(false);
    expect(getArticleState('state-b')?.hidden).toBe(false);
  });

  it('records explicit hide intent on an auto-hidden article and reverses it safely', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');
    const { hasExplicitHide, calculateHeuristicScore } =
      await import('./preferences');
    const db = getDb();
    db.prepare(
      "UPDATE articles SET hidden = 1, hidden_at = 100 WHERE id = 'state-a'",
    ).run();
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'automatic-hide',
      'state-a',
      'hide',
      100,
      '{"auto":true,"reason":"preference_model"}',
    );

    const scoreBeforeHide = calculateHeuristicScore('state-a');
    const firstHide = applyArticleState({
      articleIds: ['state-a'],
      action: 'hide',
      idempotencyKey: 'explicit-hide-after-auto-v1',
    });
    expect(firstHide.changes[0].changed).toBe(true);
    expect(getArticleState('state-a')?.hidden).toBe(true);
    expect(hasExplicitHide('state-a')).toBe(true);
    expect(
      (
        db
          .prepare("SELECT heuristic_score FROM articles WHERE id = 'state-a'")
          .get() as { heuristic_score: number }
      ).heuristic_score,
    ).toBeLessThanOrEqual(scoreBeforeHide - 10);

    const undone = undoArticleState({ operationId: firstHide.operationId });
    expect(undone.restoredArticleIds).toEqual(['state-a']);
    expect(getArticleState('state-a')?.hidden).toBe(true);
    expect(hasExplicitHide('state-a')).toBe(false);

    const hiddenAgain = applyArticleState({
      articleIds: ['state-a'],
      action: 'hide',
      idempotencyKey: 'explicit-hide-after-restore-v1',
    });
    expect(hiddenAgain.changes[0].changed).toBe(true);
    expect(hasExplicitHide('state-a')).toBe(true);
  });

  it('undoes a hide when a compatibility trigger fills an existing saved timestamp', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');
    const db = getDb();
    db.prepare("UPDATE articles SET saved = 1 WHERE id = 'state-a'").run();
    db.prepare(
      "UPDATE articles SET saved_at = NULL WHERE id = 'state-a'",
    ).run();
    const change = applyArticleState({
      articleIds: ['state-a'],
      action: 'hide',
    });

    expect(change.changes[0].after).toEqual(getArticleState('state-a'));
    expect(
      undoArticleState({ operationId: change.operationId }).restoredArticleIds,
    ).toEqual(['state-a']);
    expect(getArticleState('state-a')).toMatchObject({
      saved: true,
      hidden: false,
    });
  });

  it('does not overwrite a later state change during undo', async () => {
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');
    const first = applyArticleState({
      articleIds: ['state-a'],
      action: 'read',
      idempotencyKey: 'read-conflict-v1',
    });
    applyArticleState({
      articleIds: ['state-a'],
      action: 'unread',
      idempotencyKey: 'unread-conflict-v1',
    });

    const undone = undoArticleState({ operationId: first.operationId });
    expect(undone.restoredArticleIds).toEqual([]);
    expect(undone.conflicts).toEqual(['state-a']);
    expect(getArticleState('state-a')?.read).toBe(false);
  });

  it('retracts rejection preference deltas and tags the exact interaction on undo', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState, getArticleState } =
      await import('./article-state');
    const db = getDb();
    const mutation = applyArticleState({
      articleIds: ['state-a'],
      action: 'reject',
      idempotencyKey: 'reject-undo-v1',
    });
    expect(
      (
        db
          .prepare('SELECT COUNT(*) AS count FROM user_preference_memory')
          .get() as { count: number }
      ).count,
    ).toBeGreaterThan(0);

    const undone = undoArticleState({ operationId: mutation.operationId });
    const feedback = db
      .prepare(
        `SELECT interaction_type, metadata FROM user_interactions
         WHERE article_id = 'state-a' AND interaction_type = 'thumbs_down'`,
      )
      .get() as { interaction_type: string; metadata: string };
    const metadata = JSON.parse(feedback.metadata) as Record<string, unknown>;

    expect(undone.restoredArticleIds).toEqual(['state-a']);
    expect(getArticleState('state-a')).toMatchObject({
      thumbsDown: false,
      rejected: false,
      hidden: false,
    });
    expect(metadata).toMatchObject({
      operation_id: mutation.operationId,
    });
    expect(metadata.undone_at).toEqual(expect.any(Number));
    expect(typeof metadata.undo_operation_id).toBe('string');
    expect(metadata.undo_operation_id).not.toBe(mutation.operationId);
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM user_preference_memory').get(),
    ).toEqual({ count: 0 });
  });

  it('retracts an active rejection when an article is explicitly restored', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState } =
      await import('./article-state');
    const db = getDb();
    const rejection = applyArticleState({
      articleIds: ['state-a'],
      action: 'reject',
      idempotencyKey: 'reject-restore-v1',
    });

    const restore = applyArticleState({
      articleIds: ['state-a'],
      action: 'restore',
      idempotencyKey: 'restore-reject-v1',
    });
    const feedback = db
      .prepare(
        `SELECT metadata FROM user_interactions
         WHERE article_id = 'state-a' AND interaction_type = 'thumbs_down'`,
      )
      .get() as { metadata: string };
    const restoredEvent = db
      .prepare(
        `SELECT metadata FROM user_interactions
         WHERE article_id = 'state-a' AND interaction_type = 'restore'`,
      )
      .get() as { metadata: string };
    const feedbackMetadata = JSON.parse(feedback.metadata) as Record<
      string,
      unknown
    >;
    const restoredMetadata = JSON.parse(restoredEvent.metadata) as Record<
      string,
      unknown
    >;

    expect(restore.operationId).not.toBe(rejection.operationId);
    expect(getArticleState('state-a')).toMatchObject({
      thumbsDown: false,
      rejected: false,
      hidden: false,
    });
    expect(feedbackMetadata.undone_at).toEqual(expect.any(Number));
    expect(restoredMetadata.undo_of_operation_ids).toEqual([
      rejection.operationId,
    ]);
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM user_preference_memory').get(),
    ).toEqual({ count: 0 });
  });

  it('reports unread counts by feed and state', async () => {
    const { applyArticleState, getUnreadCounts } =
      await import('./article-state');
    applyArticleState({
      articleIds: ['state-a'],
      action: 'read',
      idempotencyKey: 'counts-read-v1',
    });
    applyArticleState({
      articleIds: ['state-b'],
      action: 'reject',
      idempotencyKey: 'counts-reject-v1',
    });
    const counts = getUnreadCounts();

    expect(counts.totalUnread).toBe(1);
    expect(counts.rejectedUnread).toBe(1);
    expect(counts.feeds).toEqual([
      expect.objectContaining({
        feedId: 'feed-state',
        unread: 1,
        visibleUnread: 0,
      }),
    ]);
  });

  it('excludes paused feeds from unread counts', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getUnreadCounts } = await import('./article-state');
    const db = getDb();
    const beforeUnread = getUnreadCounts();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('feed-paused', 'https://paused.example.com/rss', 'Paused', now, now);
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, read, saved, hidden, rejected, thumbs_down, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 1, 0, 0, 0, ?, ?, ?)',
    ).run(
      'paused-unread-1',
      'feed-paused',
      'https://paused.example.com/1',
      'Paused Unread',
      now,
      now,
      now,
    );

    const unread = getUnreadCounts();
    expect(unread.feeds.map((f) => f.feedId)).not.toContain('feed-paused');
    expect(unread.totalUnread).toBe(beforeUnread.totalUnread);
  });

  it('reverses save and read preference memory on unsave and unread without inflating scores', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState } =
      await import('./article-state');
    const db = getDb();
    db.prepare('UPDATE articles SET author = ? WHERE id = ?').run(
      'Save Author',
      'state-a',
    );

    applyArticleState({ articleIds: ['state-a'], action: 'save' });
    const afterFirstSave = db
      .prepare(
        "SELECT strength, evidence_count FROM user_preference_memory WHERE label = 'author:save_author'",
      )
      .get() as { strength: number; evidence_count: number };
    expect(afterFirstSave.evidence_count).toBe(1);

    applyArticleState({ articleIds: ['state-a'], action: 'unsave' });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM user_preference_memory WHERE label = 'author:save_author'",
        )
        .get(),
    ).toEqual({ c: 0 });
    expect(getArticleState('state-a')?.saved).toBe(false);

    applyArticleState({ articleIds: ['state-a'], action: 'save' });
    const afterSecondSave = db
      .prepare(
        "SELECT strength, evidence_count FROM user_preference_memory WHERE label = 'author:save_author'",
      )
      .get() as { strength: number; evidence_count: number };
    expect(afterSecondSave.evidence_count).toBe(1);
    expect(afterSecondSave.strength).toBeCloseTo(afterFirstSave.strength, 5);

    applyArticleState({ articleIds: ['state-a'], action: 'read' });
    expect(
      db
        .prepare(
          "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:save_author'",
        )
        .get(),
    ).toEqual({ evidence_count: 2 });

    applyArticleState({ articleIds: ['state-a'], action: 'unread' });
    const readRow = db
      .prepare(
        "SELECT metadata FROM user_interactions WHERE article_id = 'state-a' AND interaction_type = 'read'",
      )
      .get() as { metadata: string };
    expect(JSON.parse(readRow.metadata).undone_at).toEqual(expect.any(Number));
    expect(
      db
        .prepare(
          "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:save_author'",
        )
        .get(),
    ).toEqual({ evidence_count: 1 });
  });

  it('retracts superseded deltas on reaction switches, supports unthumbs_up, and dispatches thumbs_up webhook', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
    vi.mocked(dispatchWebhookEvent).mockClear();
    const { applyArticleState, getArticleState } =
      await import('./article-state');
    const db = getDb();
    db.prepare('UPDATE articles SET author = ? WHERE id = ?').run(
      'Reaction Author',
      'state-a',
    );
    const now = Date.now();
    db.prepare(
      'INSERT INTO webhooks (id, url, name, secret, events, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'wh-like',
      'https://hooks.example.com/like',
      'Like Hook',
      null,
      JSON.stringify(['article.thumbs_up']),
      now,
      now,
    );

    const liked = applyArticleState({
      articleIds: ['state-a'],
      action: 'thumbs_up',
    });
    expect(liked.changes[0]?.after.thumbsUp).toBe(true);
    expect(dispatchWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'article.thumbs_up' }),
    );
    expect(
      db
        .prepare(
          "SELECT polarity, evidence_count FROM user_preference_memory WHERE label = 'author:reaction_author'",
        )
        .all(),
    ).toEqual([{ polarity: 'positive', evidence_count: 1 }]);

    // Switching to reject retracts positive thumbs_up delta
    applyArticleState({ articleIds: ['state-a'], action: 'reject' });
    expect(
      db
        .prepare(
          "SELECT polarity, evidence_count FROM user_preference_memory WHERE label = 'author:reaction_author'",
        )
        .all(),
    ).toEqual([{ polarity: 'negative', evidence_count: 1 }]);

    // Switching to boost retracts negative reject delta and unhides
    applyArticleState({ articleIds: ['state-a'], action: 'boost' });
    expect(getArticleState('state-a')).toMatchObject({
      thumbsUp: true,
      thumbsDown: false,
      rejected: false,
      hidden: false,
    });
    expect(
      db
        .prepare(
          "SELECT polarity, evidence_count FROM user_preference_memory WHERE label = 'author:reaction_author'",
        )
        .all(),
    ).toEqual([{ polarity: 'positive', evidence_count: 1 }]);

    // Explicit unthumbs_up clears thumbs_up and retracts boost delta
    applyArticleState({ articleIds: ['state-a'], action: 'unthumbs_up' });
    expect(getArticleState('state-a')?.thumbsUp).toBe(false);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM user_preference_memory WHERE label = 'author:reaction_author'",
        )
        .get(),
    ).toEqual({ c: 0 });
  });

  it('does not bump state_version on no-op writes and restores visibility on unreject/unhide', async () => {
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');

    const saved = applyArticleState({
      articleIds: ['state-a'],
      action: 'save',
    });
    const versionAfterSave = getArticleState('state-a')!.stateVersion;

    const noopSave = applyArticleState({
      articleIds: ['state-a'],
      action: 'save',
    });
    expect(noopSave.changes[0]?.changed).toBe(false);
    expect(getArticleState('state-a')!.stateVersion).toBe(versionAfterSave);

    // Earlier undo still succeeds without conflict after no-op write
    const undone = undoArticleState({ operationId: saved.operationId });
    expect(undone.restoredArticleIds).toEqual(['state-a']);

    // unreject clears hidden, unhide clears rejected
    applyArticleState({ articleIds: ['state-a'], action: 'reject' });
    applyArticleState({ articleIds: ['state-a'], action: 'unreject' });
    expect(getArticleState('state-a')).toMatchObject({
      rejected: false,
      thumbsDown: false,
      hidden: false,
    });

    applyArticleState({ articleIds: ['state-a'], action: 'reject' });
    applyArticleState({ articleIds: ['state-a'], action: 'unhide' });
    expect(getArticleState('state-a')).toMatchObject({
      rejected: false,
      thumbsDown: false,
      hidden: false,
    });
  });

  it('guards stale offline replays with queuedAt and paginates recovery endpoints cleanly', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState, ArticleStateError } =
      await import('./article-state');
    const { GET: getStateRecovery } =
      await import('../../routes/api/article-state/recovery/+server');
    const db = getDb();

    // Multi-action offline batch succeeds in chronological order
    applyArticleState({
      articleIds: ['state-a'],
      action: 'save',
      idempotencyKey: 'offline:save-1',
      queuedAt: Date.now() - 2000,
    });
    applyArticleState({
      articleIds: ['state-a'],
      action: 'read',
      idempotencyKey: 'offline:read-1',
      queuedAt: Date.now() - 1000,
    });
    expect(getArticleState('state-a')).toMatchObject({
      saved: true,
      read: true,
    });

    // Newer server mutation in the same domain blocks older offline replay with 409
    const serverTime = Date.now();
    applyArticleState({
      articleIds: ['state-a'],
      action: 'unsave',
    });
    expect(() =>
      applyArticleState({
        articleIds: ['state-a'],
        action: 'save',
        idempotencyKey: 'offline:stale-save',
        queuedAt: serverTime - 5000,
      }),
    ).toThrow(ArticleStateError);
    expect(getArticleState('state-a')?.saved).toBe(false);

    // Recovery kind=all excludes visible items and honors cursor pagination
    const now = Date.now();
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'state-c',
      'feed-state',
      'https://example.com/c',
      'State C',
      now + 10,
      now + 10,
      now + 10,
    );
    applyArticleState({ articleIds: ['state-a'], action: 'hide' });
    applyArticleState({ articleIds: ['state-b'], action: 'reject' });
    // state-c remains visible

    const page1Res = await getStateRecovery({
      url: new URL(
        'http://localhost/api/article-state/recovery?kind=all&limit=1',
      ),
      locals: { sessionId: 'sess' },
    } as never);
    const page1 = (await page1Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(page1.articles).toHaveLength(1);
    expect(page1.nextCursor).toBeTruthy();

    const page2Res = await getStateRecovery({
      url: new URL(
        `http://localhost/api/article-state/recovery?kind=all&limit=1&cursor=${encodeURIComponent(page1.nextCursor!)}`,
      ),
      locals: { sessionId: 'sess' },
    } as never);
    const page2 = (await page2Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(page2.articles).toHaveLength(1);
    expect(
      new Set([...page1.articles, ...page2.articles].map((a) => a.id)),
    ).toEqual(new Set(['state-a', 'state-b']));
    expect(page2.nextCursor).toBeNull();

    const altRecoveryRes = await getStateRecovery({
      url: new URL(
        'http://localhost/api/article-state/recovery?kind=rejected&limit=10',
      ),
      locals: { sessionId: 'sess' },
    } as never);
    const altRecovery = (await altRecoveryRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(altRecovery.articles.map((a) => a.id)).toEqual(['state-b']);
  });

  it('surfaces preference_model, manual, and rejected items on page one while excluding 50+ hide_on_open reads and cleared items', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, listRecoveryArticles, undoArticleState } =
      await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const { clearFeedArticles } = await import('./feed-management');
    const { GET: getStateRecovery } =
      await import('../../routes/api/article-state/recovery/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-cleared-only',
      'https://example.com/cleared.xml',
      'Cleared Feed',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, hidden, hidden_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // Seed a preference_model false positive older than the hide_on_open flood
    insertArticle.run(
      'pref-false-positive',
      'feed-state',
      'https://example.com/pref-fp',
      'Preference Model False Positive',
      1,
      now - 100_000,
      now - 100_000,
      now - 100_000,
      now - 100_000,
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'i-pref-fp',
      'pref-false-positive',
      'hide',
      now - 100_000,
      '{"auto":true,"reason":"preference_model"}',
    );

    // Manual hide on state-a and reject on state-b
    applyArticleState({ articleIds: ['state-a'], action: 'hide' });
    applyArticleState({ articleIds: ['state-b'], action: 'reject' });

    // Cleared feed article must be excluded from recovery items, counts, and feed options
    insertArticle.run(
      'cleared-story',
      'feed-cleared-only',
      'https://example.com/cleared-story',
      'Cleared Story',
      0,
      null,
      now - 50_000,
      now - 50_000,
      now - 50_000,
    );
    clearFeedArticles('feed-cleared-only');

    // Flood with 55 recent hide_on_open reads
    for (let i = 0; i < 55; i += 1) {
      const id = `opened-${i.toString().padStart(2, '0')}`;
      insertArticle.run(
        id,
        'feed-state',
        `https://example.com/${id}`,
        `Opened Story ${i}`,
        0,
        null,
        now + i * 10,
        now + i * 10,
        now + i * 10,
      );
      recordInteraction(id, 'open');
    }

    const defaultRes = await getStateRecovery({
      url: new URL('http://localhost/api/article-state/recovery?limit=50'),
      locals: { sessionId: 'sess' },
    } as never);
    expect(defaultRes.status).toBe(200);
    const defaultPayload = (await defaultRes.json()) as ReturnType<
      typeof listRecoveryArticles
    >;

    expect(defaultPayload.articles.map((item) => item.id)).toEqual(
      expect.arrayContaining(['pref-false-positive', 'state-a', 'state-b']),
    );
    expect(defaultPayload.articles).toHaveLength(3);
    expect(defaultPayload.nextCursor).toBeNull();

    const byId = new Map(
      defaultPayload.articles.map((item) => [item.id, item.hideReason]),
    );
    expect(byId.get('pref-false-positive')).toBe('preference_model');
    expect(byId.get('state-a')).toBe('manual_hide');
    expect(byId.get('state-b')).toBe('rejected');

    expect(defaultPayload.reasonCounts).toEqual({
      actionable: 3,
      all: 58,
      preference_model: 1,
      manual_hide: 1,
      rejected: 1,
      hide_on_open: 55,
    });
    expect(defaultPayload.feeds.map((f) => f.id)).toEqual(['feed-state']);

    // Explicit hide over an earlier auto-hide classifies as manual_hide, and reverts on undo
    const explicitOverAuto = applyArticleState({
      articleIds: ['pref-false-positive'],
      action: 'hide',
    });
    const afterExplicit = listRecoveryArticles({ reason: 'actionable' });
    expect(
      afterExplicit.articles.find((a) => a.id === 'pref-false-positive')
        ?.hideReason,
    ).toBe('manual_hide');
    expect(afterExplicit.reasonCounts).toMatchObject({
      preference_model: 0,
      manual_hide: 2,
    });

    undoArticleState({ operationId: explicitOverAuto.operationId });
    const afterUndoExplicit = listRecoveryArticles({ reason: 'actionable' });
    expect(
      afterUndoExplicit.articles.find((a) => a.id === 'pref-false-positive')
        ?.hideReason,
    ).toBe('preference_model');

    // Same-millisecond explicit hide over auto-hide breaks ties by rowid DESC and reverts cleanly when undone
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'i-pref-same-ms-hide',
      'pref-false-positive',
      'hide',
      now - 100_000,
      '{}',
    );
    expect(
      listRecoveryArticles({ reason: 'actionable' }).articles.find(
        (a) => a.id === 'pref-false-positive',
      )?.hideReason,
    ).toBe('manual_hide');
    db.prepare('UPDATE user_interactions SET metadata = ? WHERE id = ?').run(
      JSON.stringify({ undone_at: now }),
      'i-pref-same-ms-hide',
    );
    expect(
      listRecoveryArticles({ reason: 'actionable' }).articles.find(
        (a) => a.id === 'pref-false-positive',
      )?.hideReason,
    ).toBe('preference_model');

    // Open-hidden filter paginates all 55 hide_on_open articles cleanly
    const openPage1 = listRecoveryArticles({
      reason: 'hide_on_open',
      limit: 50,
    });
    expect(openPage1.articles).toHaveLength(50);
    expect(
      openPage1.articles.every((item) => item.hideReason === 'hide_on_open'),
    ).toBe(true);
    expect(openPage1.nextCursor).toBeTruthy();

    // Direct callers omitting includeCounts still receive reasonCounts and feeds
    const openPage2 = listRecoveryArticles({
      reason: 'hide_on_open',
      limit: 50,
      cursor: openPage1.nextCursor!,
    });
    expect(openPage2.articles).toHaveLength(5);
    expect(openPage2.nextCursor).toBeNull();
    expect(openPage2.reasonCounts.hide_on_open).toBe(55);
    expect(openPage2.feeds.map((f) => f.id)).toEqual(['feed-state']);

    // Cursor requests with includeCounts=0 omit reasonCounts and feeds while returning identical page items
    const openPage2NoCountsRes = await getStateRecovery({
      url: new URL(
        `http://localhost/api/article-state/recovery?reason=hide_on_open&limit=50&includeCounts=0&cursor=${encodeURIComponent(openPage1.nextCursor!)}`,
      ),
      locals: { sessionId: 'sess' },
    } as never);
    expect(openPage2NoCountsRes.status).toBe(200);
    const openPage2NoCounts = (await openPage2NoCountsRes.json()) as Record<
      string,
      unknown
    > & {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(openPage2NoCounts.articles.map((a) => a.id)).toEqual(
      openPage2.articles.map((a) => a.id),
    );
    expect(openPage2NoCounts.nextCursor).toBeNull();
    expect('reasonCounts' in openPage2NoCounts).toBe(false);
    expect('feeds' in openPage2NoCounts).toBe(false);

    // Multi-page append requests with includeCounts=0 preserve exact cursor ordering and id DESC tie-breaking
    const tiedTimestamp = now - 500;
    for (const [id, reasonMeta] of [
      ['tie-rec-c', '{"auto":true,"reason":"preference_model"}'],
      ['tie-rec-b', '{"auto":true,"reason":"hide_on_open"}'],
      ['tie-rec-a', '{}'],
    ] as const) {
      db.prepare(
        `INSERT INTO articles
          (id, feed_id, url, title, hidden, hidden_at, rejected, thumbs_down, rejected_at,
           fetched_at, created_at, updated_at)
         VALUES (?, 'feed-state', ?, ?, 1, ?, 0, 0, NULL, ?, ?, ?)`,
      ).run(
        id,
        `https://example.com/${id}`,
        `Tie ${id}`,
        tiedTimestamp,
        tiedTimestamp,
        now,
        now,
      );
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(`i-${id}`, id, 'hide', tiedTimestamp, reasonMeta);
    }

    for (const reasonFilter of ['actionable', 'all', 'hide_on_open'] as const) {
      const withCountsIds: string[] = [];
      const withCountsCursors: Array<string | null> = [];
      let cursorWithCounts: string | undefined;
      do {
        const res = await getStateRecovery({
          url: new URL(
            `http://localhost/api/article-state/recovery?reason=${reasonFilter}&limit=2${cursorWithCounts ? `&cursor=${encodeURIComponent(cursorWithCounts)}` : ''}`,
          ),
          locals: { sessionId: 'sess' },
        } as never);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          articles: Array<{ id: string }>;
          nextCursor: string | null;
        };
        withCountsIds.push(...body.articles.map((a) => a.id));
        withCountsCursors.push(body.nextCursor);
        cursorWithCounts = body.nextCursor ?? undefined;
      } while (cursorWithCounts && withCountsCursors.length < 6);

      const appendIds: string[] = [];
      const appendCursors: Array<string | null> = [];
      let cursorAppend: string | undefined;
      let pageIndex = 0;
      do {
        const isAppend = pageIndex > 0;
        const res = await getStateRecovery({
          url: new URL(
            `http://localhost/api/article-state/recovery?reason=${reasonFilter}&limit=2${isAppend ? '&includeCounts=0' : ''}${cursorAppend ? `&cursor=${encodeURIComponent(cursorAppend)}` : ''}`,
          ),
          locals: { sessionId: 'sess' },
        } as never);
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown> & {
          articles: Array<{ id: string }>;
          nextCursor: string | null;
        };
        if (isAppend) {
          expect('reasonCounts' in body).toBe(false);
          expect('feeds' in body).toBe(false);
        }
        appendIds.push(...body.articles.map((a) => a.id));
        appendCursors.push(body.nextCursor);
        cursorAppend = body.nextCursor ?? undefined;
        pageIndex += 1;
      } while (cursorAppend && appendCursors.length < 6);

      expect(appendIds).toEqual(withCountsIds);
      expect(appendCursors).toEqual(withCountsCursors);
    }
  });

  it('filters recovery by paused feeds and normalized FTS5 search queries with cursor pagination', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { GET: getStateRecovery } =
      await import('../../routes/api/article-state/recovery/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-paused',
      'https://example.com/paused.xml',
      'Paused Science Journal',
      'astrophysics',
      0,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-empty',
      'https://example.com/empty.xml',
      'Empty Feed',
      'general',
      1,
      now,
      now,
    );

    const insertDetailed = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         hidden, hidden_at, rejected, thumbs_down, rejected_at,
         fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    insertDetailed.run(
      'rec-title',
      'feed-paused',
      'https://example.com/r1',
      'Supernova neutrino detection',
      'Dr. Vera Rubin',
      'Brief overview.',
      'Body text one.',
      '["cosmos"]',
      1,
      now - 1000,
      0,
      0,
      null,
      now - 1000,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'i-rec-title',
      'rec-title',
      'hide',
      now - 1000,
      '{"auto":true,"reason":"preference_model"}',
    );

    insertDetailed.run(
      'rec-author-content',
      'feed-paused',
      'https://example.com/r2',
      'Telescope calibration report',
      'Subrahmanyan Chandrasekhar',
      ' Summary mentions magnetosphere.',
      'Deep content discussing Node.js telemetry and neutrino bursts.',
      '["instrumentation"]',
      1,
      now - 2000,
      1,
      1,
      now - 2000,
      now - 2000,
      now,
      now,
    );

    insertDetailed.run(
      'rec-open',
      'feed-state',
      'https://example.com/r3',
      'Routine opened neutrino note',
      'Staff Writer',
      'Summary text.',
      'Content text.',
      '["daily"]',
      1,
      now - 3000,
      0,
      0,
      null,
      now - 3000,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'i-rec-open',
      'rec-open',
      'hide',
      now - 3000,
      '{"auto":true,"reason":"hide_on_open"}',
    );

    // Paused feed with recovery items appears in feeds list; empty feed does not
    const baseRes = await getStateRecovery({
      url: new URL('http://localhost/api/article-state/recovery'),
      locals: { sessionId: 'sess' },
    } as never);
    const basePayload = (await baseRes.json()) as {
      feeds: Array<{
        id: string;
        title: string;
        enabled: boolean;
        count: number;
      }>;
    };
    const pausedOption = basePayload.feeds.find((f) => f.id === 'feed-paused');
    expect(pausedOption).toEqual({
      id: 'feed-paused',
      title: 'Paused Science Journal',
      enabled: false,
      count: 2,
    });
    expect(
      basePayload.feeds.find((f) => f.id === 'feed-empty'),
    ).toBeUndefined();

    // Search across title/content with cursor pagination and reason=all
    const searchPage1Res = await getStateRecovery({
      url: new URL(
        'http://localhost/api/article-state/recovery?reason=all&q=neutrino&limit=1',
      ),
      locals: { sessionId: 'sess' },
    } as never);
    const searchPage1 = (await searchPage1Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
      reasonCounts: Record<string, number>;
    };
    expect(searchPage1.articles.map((a) => a.id)).toEqual(['rec-title']);
    expect(searchPage1.reasonCounts).toEqual({
      actionable: 2,
      all: 3,
      preference_model: 1,
      manual_hide: 0,
      rejected: 1,
      hide_on_open: 1,
    });
    expect(searchPage1.nextCursor).toBeTruthy();

    const searchPage2Res = await getStateRecovery({
      url: new URL(
        `http://localhost/api/article-state/recovery?reason=all&q=neutrino&limit=5&includeCounts=0&cursor=${encodeURIComponent(searchPage1.nextCursor!)}`,
      ),
      locals: { sessionId: 'sess' },
    } as never);
    const searchPage2 = (await searchPage2Res.json()) as Record<
      string,
      unknown
    > & {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
      reasonCounts?: unknown;
      feeds?: unknown;
    };
    expect(searchPage2.articles.map((a) => a.id)).toEqual([
      'rec-author-content',
      'rec-open',
    ]);
    expect(searchPage2.nextCursor).toBeNull();
    expect('reasonCounts' in searchPage2).toBe(false);
    expect('feeds' in searchPage2).toBe(false);

    // Search matches author, summary, feed_title, and category (with and without includeCounts=0)
    for (const [query, expectedIds] of [
      ['Chandrasekhar', ['rec-author-content']],
      ['magnetosphere', ['rec-author-content']],
      ['"Paused Science Journal"', ['rec-title', 'rec-author-content']],
      ['astrophysics', ['rec-title', 'rec-author-content']],
      ['instrumentation', ['rec-author-content']],
      ['Node.js -calibration', []],
      ['-calibration', ['rec-title']],
      ['???', []],
    ] as const) {
      const res = await getStateRecovery({
        url: new URL(
          `http://localhost/api/article-state/recovery?feedId=feed-paused&q=${encodeURIComponent(query)}`,
        ),
        locals: { sessionId: 'sess' },
      } as never);
      expect(res.status).toBe(200);
      const data = (await res.json()) as { articles: Array<{ id: string }> };
      expect(data.articles.map((a) => a.id)).toEqual(expectedIds);

      const noCountsRes = await getStateRecovery({
        url: new URL(
          `http://localhost/api/article-state/recovery?feedId=feed-paused&includeCounts=0&q=${encodeURIComponent(query)}`,
        ),
        locals: { sessionId: 'sess' },
      } as never);
      expect(noCountsRes.status).toBe(200);
      const noCountsData = (await noCountsRes.json()) as Record<
        string,
        unknown
      > & { articles: Array<{ id: string }> };
      expect(noCountsData.articles.map((a) => a.id)).toEqual(expectedIds);
      expect('reasonCounts' in noCountsData).toBe(false);
      expect('feeds' in noCountsData).toBe(false);
    }

    // Invalid reason or empty state list returns 400
    const badReason = await getStateRecovery({
      url: new URL('http://localhost/api/article-state/recovery?reason=bogus'),
      locals: { sessionId: 'sess' },
    } as never);
    expect(badReason.status).toBe(400);

    const emptyStateList = await getStateRecovery({
      url: new URL('http://localhost/api/article-state/recovery?q=is%3A,,,'),
      locals: { sessionId: 'sess' },
    } as never);
    expect(emptyStateList.status).toBe(400);
  });

  it('atomically restores 500 articles in one batch and reverts the entire batch on undo', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { listRecoveryArticles } = await import('./article-state');
    const { POST: postArticleState } =
      await import('../../routes/api/article-state/+server');
    const { POST: postUndoState } =
      await import('../../routes/api/article-state/undo/+server');
    const db = getDb();
    const now = Date.now();

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, hidden, hidden_at, rejected, thumbs_down, rejected_at,
         fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    );

    const batchIds: string[] = [];
    db.transaction(() => {
      for (let i = 0; i < 500; i += 1) {
        const id = `bulk-${i.toString().padStart(3, '0')}`;
        batchIds.push(id);
        const ts = now - i * 10;
        const bucket = i % 4;
        const isRejected = bucket === 2 ? 1 : 0;
        insertArticle.run(
          id,
          'feed-state',
          `https://example.com/${id}`,
          `Bulk Recovery ${i}`,
          1,
          ts,
          isRejected,
          isRejected,
          isRejected ? ts : null,
          ts,
          now,
          now,
        );
        if (bucket === 0) {
          insertInteraction.run(
            `i-${id}`,
            id,
            'hide',
            ts,
            '{"auto":true,"reason":"preference_model"}',
          );
        } else if (bucket === 1) {
          insertInteraction.run(`i-${id}`, id, 'hide', ts, '{}');
        } else if (bucket === 2) {
          insertInteraction.run(`i-${id}`, id, 'thumbs_down', ts, '{}');
        } else {
          insertInteraction.run(
            `i-${id}`,
            id,
            'hide',
            ts,
            '{"auto":true,"reason":"hide_on_open"}',
          );
        }
      }
    })();

    const beforeCounts = listRecoveryArticles({ reason: 'all' }).reasonCounts;
    expect(beforeCounts).toEqual({
      actionable: 375,
      all: 500,
      preference_model: 125,
      manual_hide: 125,
      rejected: 125,
      hide_on_open: 125,
    });

    // Rejects > 500 articles
    const tooManyRes = await postArticleState({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleIds: [...batchIds, 'extra-501'],
          action: 'restore',
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(tooManyRes.status).toBe(400);

    // Restores 500 articles atomically with a single revision bump and post-commit wakePoller
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const { wakePoller } = await import('#lib/server/poller.ts');
    vi.mocked(wakePoller).mockClear();
    const revBeforeRestore = getRankingFeedbackRevision();
    let restoreStatements = 0;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'get' || prop === 'all') {
            return (...args: unknown[]) => {
              restoreStatements += 1;
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    const restoreRes = await postArticleState({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleIds: batchIds,
          action: 'restore',
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    prepareSpy.mockRestore();

    expect(restoreRes.status).toBe(200);
    const restoreData = (await restoreRes.json()) as {
      operationId: string;
      changes: Array<{ changed: boolean }>;
    };
    expect(restoreData.changes).toHaveLength(500);
    expect(getRankingFeedbackRevision()).toBe(revBeforeRestore + 1);
    expect(wakePoller).toHaveBeenCalledTimes(1);
    expect(restoreStatements).toBeLessThan(80);
    expect(listRecoveryArticles({ reason: 'all' }).reasonCounts.all).toBe(0);

    // Single undo reverts all 500 articles, bumps revision once, and preserves their hideReasons
    vi.mocked(wakePoller).mockClear();
    const revBeforeUndo = getRankingFeedbackRevision();
    let undoStatements = 0;
    const undoPrepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'get' || prop === 'all') {
            return (...args: unknown[]) => {
              undoStatements += 1;
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    const undoRes = await postUndoState({
      request: new Request('http://localhost/api/article-state/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId: restoreData.operationId }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    undoPrepareSpy.mockRestore();

    expect(undoRes.status).toBe(200);
    const undoData = (await undoRes.json()) as {
      restoredArticleIds: string[];
      conflicts: string[];
    };
    expect(undoData.restoredArticleIds).toHaveLength(500);
    expect(undoData.conflicts).toEqual([]);
    expect(getRankingFeedbackRevision()).toBe(revBeforeUndo + 1);
    expect(wakePoller).toHaveBeenCalledTimes(1);
    expect(undoStatements).toBeLessThan(80);
    expect(listRecoveryArticles({ reason: 'all' }).reasonCounts).toEqual(
      beforeCounts,
    );
  });

  it('retracts preference_model rows on restore, unhide, unreject, and boost without synthesizing negative deltas on undo, and unhides siblings when rejections are undone', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');
    const db = getDb();
    const now = Date.now();

    for (const action of ['restore', 'unhide', 'unreject', 'boost'] as const) {
      const id = `auto-retract-${action}`;
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, author, hidden, hidden_at, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-state', ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(
        id,
        `https://example.com/${id}`,
        `Auto Retract ${action}`,
        `Author ${action}`,
        now - 1000,
        now,
        now,
        now,
      );
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        `i-${id}`,
        id,
        'hide',
        now - 1000,
        '{"auto":true,"reason":"preference_model"}',
      );

      const op = applyArticleState({
        articleIds: [id],
        action,
      });
      expect(getArticleState(id)?.hidden).toBe(false);

      const retractedRow = db
        .prepare('SELECT metadata FROM user_interactions WHERE id = ?')
        .get(`i-${id}`) as { metadata: string };
      const retractedMeta = JSON.parse(retractedRow.metadata) as Record<
        string,
        unknown
      >;
      expect(retractedMeta.auto).toBe(true);
      expect(retractedMeta.reason).toBe('preference_model');
      expect(retractedMeta.undone_at).toEqual(expect.any(Number));

      // Undoing restore/unhide/unreject/boost restores the auto-hide without synthesizing negative preference deltas
      const undone = undoArticleState({ operationId: op.operationId });
      expect(undone.restoredArticleIds).toEqual([id]);
      expect(getArticleState(id)?.hidden).toBe(true);

      const afterUndoRow = db
        .prepare('SELECT metadata FROM user_interactions WHERE id = ?')
        .get(`i-${id}`) as { metadata: string };
      const afterUndoMeta = JSON.parse(afterUndoRow.metadata) as Record<
        string,
        unknown
      >;
      expect(afterUndoMeta).toEqual({
        auto: true,
        reason: 'preference_model',
      });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM user_preference_memory WHERE polarity = 'negative' AND label = ?",
          )
          .get(`author:author_${action}`),
      ).toEqual({ count: 0 });
    }

    // Rejecting 3 matching articles auto-hides unread sibling; undoing 3rd rejection unhides sibling and updates heuristic_score
    for (const id of ['undo-rej-1', 'undo-rej-2', 'undo-rej-3', 'undo-sib']) {
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, categories, heuristic_score, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-state', ?, ?, 'Obituary notice.', '["Obituaries"]', 50, ?, ?, ?)`,
      ).run(
        id,
        `https://example.com/${id}`,
        `Obituary: Undo Sibling ${id}`,
        now,
        now,
        now,
      );
    }

    const firstReject = applyArticleState({
      articleIds: ['undo-rej-1'],
      action: 'reject',
    });
    const secondReject = applyArticleState({
      articleIds: ['undo-rej-2'],
      action: 'reject',
    });
    const thirdReject = applyArticleState({
      articleIds: ['undo-rej-3'],
      action: 'reject',
    });

    const hiddenSibling = db
      .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
      .get('undo-sib') as { hidden: number; heuristic_score: number };
    expect(hiddenSibling.hidden).toBe(1);
    expect(hiddenSibling.heuristic_score).toBe(25);

    // Add a 4th rejection, then undo it so sibling remains auto-hidden but refreshes its heuristic_score
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, categories, heuristic_score, fetched_at, created_at, updated_at)
       VALUES ('undo-rej-4', 'feed-state', 'https://example.com/undo-rej-4', 'Obituary: Undo Sibling 4', 'Obituary notice.', '["Obituaries"]', 50, ?, ?, ?)`,
    ).run(now, now, now);
    const fourthReject = applyArticleState({
      articleIds: ['undo-rej-4'],
      action: 'reject',
    });
    db.prepare(
      "UPDATE articles SET heuristic_score = 99 WHERE id = 'undo-sib'",
    ).run();
    undoArticleState({ operationId: fourthReject.operationId });
    const stillHiddenSibling = db
      .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
      .get('undo-sib') as { hidden: number; heuristic_score: number };
    expect(stillHiddenSibling.hidden).toBe(1);
    expect(stillHiddenSibling.heuristic_score).toBe(25);

    // Undoing 3rd rejection drops evidence below 2.5 -> unhides sibling, refreshes score, and queues refresh
    db.prepare(
      "UPDATE articles SET heuristic_score = 99 WHERE id = 'undo-sib'",
    ).run();
    undoArticleState({ operationId: thirdReject.operationId });
    const recoveredSibling = db
      .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
      .get('undo-sib') as { hidden: number; heuristic_score: number };
    expect(recoveredSibling.hidden).toBe(0);
    expect(recoveredSibling.heuristic_score).toBe(25);
    expect(
      db
        .prepare(
          "SELECT article_id FROM ranking_refresh_queue WHERE article_id = 'undo-sib'",
        )
        .get(),
    ).toEqual({ article_id: 'undo-sib' });

    undoArticleState({ operationId: secondReject.operationId });
    undoArticleState({ operationId: firstReject.operationId });
    expect(
      db
        .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
        .get('undo-sib'),
    ).toEqual({ hidden: 0, heuristic_score: 50 });
  });

  it('batches 500-item read and undo mutations, skips unmatched webhooks, and respects paused feeds and triggers', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
    const { wakePoller } = await import('#lib/server/poller.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run(
      'feed-paused-batch',
      'https://paused.example.com/batch.xml',
      'Paused Batch Feed',
      now,
      now,
    );

    // Seed an enabled webhook for a DIFFERENT event + a disabled webhook for article.read
    db.prepare(
      'INSERT INTO webhooks (id, url, name, secret, events, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'wh-saved-only',
      'https://hooks.example.com/saved',
      'Saved Only',
      null,
      JSON.stringify(['article.saved']),
      now,
      now,
    );
    db.prepare(
      'INSERT INTO webhooks (id, url, name, secret, events, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
    ).run(
      'wh-read-disabled',
      'https://hooks.example.com/read-disabled',
      'Read Disabled',
      null,
      JSON.stringify(['article.read']),
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, categories, saved, saved_at, jev_score,
         fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0.75, ?, ?, ?)`,
    );
    const readIds: string[] = [];
    const pausedIds: string[] = [];
    db.transaction(() => {
      for (let i = 0; i < 500; i += 1) {
        const id = `read-batch-${i.toString().padStart(3, '0')}`;
        readIds.push(id);
        insertArticle.run(
          id,
          'feed-state',
          `https://example.com/${id}`,
          `Systems Release ${i}`,
          `Author ${i % 10}`,
          '["systems"]',
          i < 5 ? 1 : 0,
          now - i,
          now,
          now,
        );
      }
      // Clear saved_at populated by insert/default so compatibility trigger fills it on state update
      db.prepare(
        "UPDATE articles SET saved_at = NULL WHERE id LIKE 'read-batch-00%' AND saved = 1",
      ).run();

      for (let i = 0; i < 10; i += 1) {
        const id = `paused-batch-${i}`;
        pausedIds.push(id);
        insertArticle.run(
          id,
          'feed-paused-batch',
          `https://paused.example.com/${id}`,
          `Paused Story ${i}`,
          'Paused Author',
          '["archive"]',
          0,
          now - i,
          now,
          now,
        );
      }
    })();

    vi.mocked(dispatchWebhookEvent).mockClear();
    vi.mocked(wakePoller).mockClear();
    const revStart = getRankingFeedbackRevision();

    const executedSql: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'get' || prop === 'all') {
            return (...args: unknown[]) => {
              executedSql.push(sql);
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    const readResult = applyArticleState({
      articleIds: readIds,
      action: 'read',
      idempotencyKey: 'bulk-read-500',
    });
    prepareSpy.mockRestore();

    expect(readResult.changes).toHaveLength(500);
    expect(readResult.changes.every((c) => c.changed)).toBe(true);
    expect(getRankingFeedbackRevision()).toBe(revStart + 1);
    expect(wakePoller).toHaveBeenCalledTimes(1);
    expect(dispatchWebhookEvent).not.toHaveBeenCalled();
    expect(
      executedSql.some((sql) => sql.includes('SELECT * FROM articles')),
    ).toBe(false);
    expect(executedSql.length).toBeLessThan(80);
    expect(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS c FROM ranking_refresh_queue WHERE article_id LIKE 'read-batch-%'",
          )
          .get() as {
          c: number;
        }
      ).c,
    ).toBe(500);
    expect(
      (
        db.prepare('SELECT COUNT(*) AS c FROM ranking_refresh_queue').get() as {
          c: number;
        }
      ).c,
    ).toBe(502);

    // Trigger-populated saved_at on legacy saved rows matches stored after_state
    expect(readResult.changes[0].after.savedAt).toBeTypeOf('number');
    expect(readResult.changes[0].after).toEqual(getArticleState(readIds[0]));

    // No-op repeat with a fresh idempotencyKey neither bumps revision nor wakes poller
    vi.mocked(wakePoller).mockClear();
    const revAfterRead = getRankingFeedbackRevision();
    const noopRead = applyArticleState({
      articleIds: readIds,
      action: 'read',
      idempotencyKey: 'bulk-read-500-noop',
    });
    expect(noopRead.changes.every((c) => !c.changed)).toBe(true);
    expect(getRankingFeedbackRevision()).toBe(revAfterRead);
    expect(wakePoller).not.toHaveBeenCalled();

    // Undo of no-op + undo of 500-item read reverts all 500 cleanly (including trigger-updated rows)
    undoArticleState({ operationId: noopRead.operationId });
    vi.mocked(wakePoller).mockClear();
    const revBeforeUndo = getRankingFeedbackRevision();
    const undoneRead = undoArticleState({
      operationId: readResult.operationId,
    });
    expect(undoneRead.restoredArticleIds).toHaveLength(500);
    expect(undoneRead.conflicts).toEqual([]);
    expect(getRankingFeedbackRevision()).toBe(revBeforeUndo + 1);
    expect(wakePoller).toHaveBeenCalledTimes(1);
    expect(getArticleState(readIds[0])?.read).toBe(false);

    // Paused-feed batch skips ranking_refresh_queue and wakePoller
    db.prepare('DELETE FROM ranking_refresh_queue').run();
    db.prepare(
      "UPDATE articles SET jev_score = 0.75 WHERE feed_id = 'feed-state'",
    ).run();
    vi.mocked(wakePoller).mockClear();
    const revBeforePaused = getRankingFeedbackRevision();
    applyArticleState({
      articleIds: pausedIds,
      action: 'read',
      idempotencyKey: 'paused-read-batch',
    });
    expect(getRankingFeedbackRevision()).toBe(revBeforePaused + 1);
    expect(wakePoller).not.toHaveBeenCalled();
    expect(
      db.prepare('SELECT COUNT(*) AS c FROM ranking_refresh_queue').get(),
    ).toEqual({ c: 0 });

    // Enabling the article.read webhook loads articles in a single batched SELECT * query
    db.prepare(
      "UPDATE webhooks SET enabled = 1 WHERE id = 'wh-read-disabled'",
    ).run();
    vi.mocked(dispatchWebhookEvent).mockClear();
    const webhookSql: string[] = [];
    const webhookPrepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'get' || prop === 'all') {
            return (...args: unknown[]) => {
              webhookSql.push(sql);
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    applyArticleState({
      articleIds: readIds,
      action: 'read',
      idempotencyKey: 'bulk-read-500-with-webhook',
    });
    webhookPrepareSpy.mockRestore();

    expect(
      webhookSql.filter((sql) => sql.includes('SELECT * FROM articles')),
    ).toHaveLength(1);
    expect(dispatchWebhookEvent).toHaveBeenCalledTimes(500);
    expect(vi.mocked(dispatchWebhookEvent).mock.calls[0]?.[0]).toMatchObject({
      type: 'article.read',
      payload: { article: expect.objectContaining({ id: readIds[0] }) },
    });
    expect(vi.mocked(dispatchWebhookEvent).mock.calls[499]?.[0]).toMatchObject({
      type: 'article.read',
      payload: { article: expect.objectContaining({ id: readIds[499] }) },
    });
  });

  it('retracts preference_model markers on restore and reactivates them on undo without adding preference evidence', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      applyArticleState,
      getArticleState,
      listRecoveryArticles,
      undoArticleState,
    } = await import('./article-state');
    const db = getDb();
    const now = Date.now();

    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare(
      `INSERT OR REPLACE INTO articles
         (id, feed_id, url, title, author, hidden, hidden_at, state_version, fetched_at, created_at, updated_at)
       VALUES ('pm-restore-art', 'feed-state', 'https://example.com/pm-restore', 'Auto Hidden Story', 'Model Author', 1, ?, 1, ?, ?, ?)`,
    ).run(now, now, now, now);
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'pm-marker-1',
      'pm-restore-art',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );

    const restored = applyArticleState({
      articleIds: ['pm-restore-art'],
      action: 'restore',
    });
    expect(getArticleState('pm-restore-art')?.hidden).toBe(false);
    const retractedMeta = JSON.parse(
      (
        db
          .prepare('SELECT metadata FROM user_interactions WHERE id = ?')
          .get('pm-marker-1') as { metadata: string }
      ).metadata,
    ) as Record<string, unknown>;
    expect(retractedMeta.undone_at).toEqual(expect.any(Number));

    const undone = undoArticleState({ operationId: restored.operationId });
    expect(undone.restoredArticleIds).toEqual(['pm-restore-art']);
    expect(getArticleState('pm-restore-art')?.hidden).toBe(true);
    const restoredMeta = JSON.parse(
      (
        db
          .prepare('SELECT metadata FROM user_interactions WHERE id = ?')
          .get('pm-marker-1') as { metadata: string }
      ).metadata,
    ) as Record<string, unknown>;
    expect(restoredMeta.undone_at).toBeUndefined();
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM user_preference_memory').get(),
    ).toEqual({ count: 0 });
    const recoveryItem = listRecoveryArticles({ reason: 'all' }).articles.find(
      (item) => item.id === 'pm-restore-art',
    );
    expect(recoveryItem?.hideReason).toBe('preference_model');
  });

  it('skips cleared items in ?showHidden=1 and reconcileAutoHiddenArticles, and preserves hide_on_open after preference deletion', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, listRecoveryArticles } =
      await import('./article-state');
    const { clearFeedArticles } = await import('./feed-management');
    const { getFeedArticles } = await import('./feed/articles');
    const { recordInteraction } = await import('./interactions');
    const { applySettingsMutation } = await import('./settings');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'clear-guard-feed',
      'https://example.com/cg.xml',
      'Clear Guard',
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'hoo-guard-feed',
      'https://example.com/hg.xml',
      'HOO Guard',
      now,
      now,
    );

    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-clear-guard',
      'author:guarded_author',
      'author',
      'negative',
      1.5,
      4,
      now,
      '',
      now,
    );

    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles
         (id, feed_id, url, title, author, hidden, hidden_at, read, saved, state_version, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Guarded Author', 1, ?, 0, 0, 1, ?, ?, ?)`,
    );
    insertArticle.run(
      'ah-cleared',
      'clear-guard-feed',
      'https://example.com/ah-cleared',
      'Cleared Auto Hidden',
      now,
      now,
      now,
      now,
    );
    insertArticle.run(
      'ah-opened',
      'hoo-guard-feed',
      'https://example.com/ah-opened',
      'Opened Auto Hidden',
      now,
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'pm-cleared',
      'ah-cleared',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'pm-opened',
      'ah-opened',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );

    try {
      // Scenario A: restore auto-hidden item -> clear feed -> delete_pref_*
      applyArticleState({ articleIds: ['ah-cleared'], action: 'restore' });
      expect(clearFeedArticles('clear-guard-feed').cleared).toBe(1);

      // Scenario B: restore auto-hidden item -> open with hide_on_open -> delete_pref_*
      applyArticleState({ articleIds: ['ah-opened'], action: 'restore' });
      db.prepare(
        'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
      ).run('hide_on_open', 'true', now);
      recordInteraction('ah-opened', 'open');

      // Delete preference rule
      expect(
        applySettingsMutation('delete_pref_pref-clear-guard', 'true').success,
      ).toBe(true);

      const hiddenStreamIds = getFeedArticles({
        feedId: 'clear-guard-feed',
        showHiddenContent: true,
      }).articles.map((a) => a.id);
      const visibleStreamIds = getFeedArticles({
        feedId: 'clear-guard-feed',
        showHiddenContent: false,
      }).articles.map((a) => a.id);
      expect(hiddenStreamIds).not.toContain('ah-cleared');
      expect(visibleStreamIds).not.toContain('ah-cleared');

      const clearedRow = db
        .prepare('SELECT hidden, cleared_at FROM articles WHERE id = ?')
        .get('ah-cleared') as { hidden: number; cleared_at: number | null };
      expect(clearedRow.hidden).toBe(1);
      expect(clearedRow.cleared_at).toEqual(expect.any(Number));

      const openedRow = db
        .prepare('SELECT hidden, read FROM articles WHERE id = ?')
        .get('ah-opened') as { hidden: number; read: number };
      expect(openedRow).toEqual({ hidden: 1, read: 1 });
      const recoveryOpened = listRecoveryArticles({
        reason: 'all',
      }).articles.find((item) => item.id === 'ah-opened');
      expect(recoveryOpened?.hideReason).toBe('hide_on_open');
    } finally {
      db.prepare("DELETE FROM app_settings WHERE key = 'hide_on_open'").run();
    }
  });

  it('unhides preference_model siblings when reversing rejections drops negative evidence to zero rules, and unhides rejected items on thumbs_up unless manually hidden', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');
    const { applyPreferenceModelToArticle } = await import('./preferences');
    const db = getDb();
    const now = Date.now();

    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('sibling-feed', 'https://example.com/sib.xml', 'Siblings', now, now);

    const insertSibling = db.prepare(
      `INSERT OR REPLACE INTO articles
         (id, feed_id, url, title, author, categories, hidden, rejected, thumbs_up, thumbs_down, state_version, fetched_at, created_at, updated_at)
       VALUES (?, 'sibling-feed', ?, ?, 'Repeated Critic', '["clickbait","gossip","rumors"]', 0, 0, 0, 0, 1, ?, ?, ?)`,
    );
    insertSibling.run(
      'sib-1',
      'https://example.com/sib-1',
      'Repeated Saga Alpha',
      now,
      now,
      now,
    );
    insertSibling.run(
      'sib-2',
      'https://example.com/sib-2',
      'Repeated Saga Beta',
      now,
      now,
      now,
    );
    insertSibling.run(
      'sib-3',
      'https://example.com/sib-3',
      'Repeated Saga Gamma',
      now,
      now,
      now,
    );
    insertSibling.run(
      'sib-auto',
      'https://example.com/sib-auto',
      'Repeated Saga Delta',
      now,
      now,
      now,
    );

    const r1 = applyArticleState({ articleIds: ['sib-1'], action: 'reject' });
    applyArticleState({ articleIds: ['sib-2'], action: 'reject' });
    applyArticleState({ articleIds: ['sib-3'], action: 'reject' });
    applyPreferenceModelToArticle('sib-auto');
    expect(getArticleState('sib-auto')?.hidden).toBe(true);

    // Reverse all three rejections via undo, unreject, and thumbs_up -> zero preference rules remain
    undoArticleState({ operationId: r1.operationId });
    applyArticleState({ articleIds: ['sib-2'], action: 'unreject' });
    applyArticleState({ articleIds: ['sib-3'], action: 'thumbs_up' });

    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_preference_memory WHERE polarity = 'negative'",
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(getArticleState('sib-auto')?.hidden).toBe(false);
    expect(getArticleState('sib-3')).toMatchObject({
      hidden: false,
      rejected: false,
      thumbsDown: false,
      thumbsUp: true,
    });

    // Explicitly hidden + rejected item stays hidden on thumbs_up while clearing rejection
    insertSibling.run(
      'sib-manual-reject',
      'https://example.com/sib-mr',
      'Manual Plus Reject',
      now,
      now,
      now,
    );
    applyArticleState({ articleIds: ['sib-manual-reject'], action: 'hide' });
    applyArticleState({ articleIds: ['sib-manual-reject'], action: 'reject' });
    applyArticleState({
      articleIds: ['sib-manual-reject'],
      action: 'thumbs_up',
    });
    expect(getArticleState('sib-manual-reject')).toMatchObject({
      hidden: true,
      rejected: false,
      thumbsDown: false,
      thumbsUp: true,
    });
  });

  it('reverses hide_on_open and retracts open preferences on unread, preserves other hides, and restores cleanly on undo', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const { clearFeedArticles } = await import('./feed-management');
    const { getArticleHideReason } = await import('./preferences');
    const { load: loadInbox } = await import('../../routes/inbox/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-clear-keep',
      'https://example.com/clear-keep.xml',
      'Clear Keep Feed',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, hidden, hidden_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertArticle.run(
      'open-unread-1',
      'feed-state',
      'https://example.com/open-unread-1',
      'Open Unread Story',
      'Open Unread Author',
      0,
      null,
      now,
      now,
      now,
    );
    insertArticle.run(
      'model-unread-1',
      'feed-state',
      'https://example.com/model-unread-1',
      'Obituary: Model Hidden Story',
      'Model Author',
      1,
      now,
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-model-unread-obit',
      'negative_filter:obituary',
      'negative_filter',
      'negative',
      1.0,
      2.0,
      4,
      now,
      '',
      now,
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'i-model-unread-1',
      'model-unread-1',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );
    insertArticle.run(
      'cleared-unread-1',
      'feed-clear-keep',
      'https://example.com/cleared-unread-1',
      'Cleared Story',
      'Cleared Author',
      0,
      null,
      now,
      now,
      now,
    );
    clearFeedArticles('feed-clear-keep');

    // Open unsaved story -> read = 1, hidden = 1, hide_reason = hide_on_open, +0.02 author delta
    recordInteraction('open-unread-1', 'open');
    expect(getArticleHideReason('open-unread-1')).toBe('hide_on_open');
    expect(getArticleState('open-unread-1')).toMatchObject({
      read: true,
      hidden: true,
    });
    expect(
      db
        .prepare(
          "SELECT strength, evidence_count FROM user_preference_memory WHERE label = 'author:open_unread_author' AND polarity = 'positive'",
        )
        .get(),
    ).toEqual({ strength: 0.02, evidence_count: 1 });

    // Thumbs up on open-hidden story records +0.24 (not +0.45 boost) and keeps hidden = true
    const likeOpenOp = applyArticleState({
      articleIds: ['open-unread-1'],
      action: 'thumbs_up',
    });
    expect(getArticleState('open-unread-1')).toMatchObject({
      hidden: true,
      thumbsUp: true,
    });
    expect(getArticleHideReason('open-unread-1')).toBe('hide_on_open');
    const afterLikeMem = db
      .prepare(
        "SELECT strength, evidence_count FROM user_preference_memory WHERE label = 'author:open_unread_author' AND polarity = 'positive'",
      )
      .get() as { strength: number; evidence_count: number };
    expect(afterLikeMem.strength).toBeCloseTo(0.176, 4);
    expect(afterLikeMem.evidence_count).toBe(2);

    undoArticleState({ operationId: likeOpenOp.operationId });

    // Explicit hide on open-hidden story records negative delta (-0.04 * 0.65 = -0.026), switches to manual_hide, and reverts to hide_on_open on undo
    const explicitHideOp = applyArticleState({
      articleIds: ['open-unread-1'],
      action: 'hide',
    });
    expect(getArticleHideReason('open-unread-1')).toBe('manual_hide');
    const afterHideMem = db
      .prepare(
        "SELECT strength, evidence_count FROM user_preference_memory WHERE label = 'author:open_unread_author' AND polarity = 'negative'",
      )
      .get() as { strength: number; evidence_count: number };
    expect(afterHideMem.strength).toBeCloseTo(0.026, 4);
    expect(afterHideMem.evidence_count).toBe(1);
    expect(
      undoArticleState({ operationId: explicitHideOp.operationId }).conflicts,
    ).toEqual([]);
    expect(getArticleHideReason('open-unread-1')).toBe('hide_on_open');

    // Marking unread after an explicit hide over hide_on_open preserves hidden = true (manual_hide)
    recordInteraction('state-a', 'open');
    applyArticleState({ articleIds: ['state-a'], action: 'hide' });
    applyArticleState({ articleIds: ['state-a'], action: 'unread' });
    expect(getArticleState('state-a')).toMatchObject({
      read: false,
      hidden: true,
    });
    expect(getArticleHideReason('state-a')).toBe('manual_hide');

    // Marking open-hidden story unread via applyArticleState clears read & hidden, retracts open delta, and returns it to /inbox
    const unreadOp = applyArticleState({
      articleIds: ['open-unread-1'],
      action: 'unread',
    });
    expect(getArticleState('open-unread-1')).toMatchObject({
      read: false,
      hidden: false,
    });
    expect(getArticleHideReason('open-unread-1')).toBeNull();
    expect(
      db
        .prepare(
          "SELECT label FROM user_preference_memory WHERE label = 'author:open_unread_author'",
        )
        .all(),
    ).toEqual([]);
    const inboxLoaded = (await loadInbox({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/inbox'),
    } as never)) as { articles: Array<{ id: string }> };
    expect(inboxLoaded.articles.map((a) => a.id)).toContain('open-unread-1');

    // Undoing unread restores read = true, hidden = true (hide_on_open), re-applies open delta, and creates NO negative hide delta
    const undoUnread = undoArticleState({ operationId: unreadOp.operationId });
    expect(undoUnread.restoredArticleIds).toEqual(['open-unread-1']);
    expect(getArticleState('open-unread-1')).toMatchObject({
      read: true,
      hidden: true,
    });
    expect(getArticleHideReason('open-unread-1')).toBe('hide_on_open');
    expect(
      db
        .prepare(
          "SELECT polarity, strength, evidence_count FROM user_preference_memory WHERE label = 'author:open_unread_author'",
        )
        .all(),
    ).toEqual([
      {
        polarity: 'positive',
        strength: expect.closeTo(0.02, 6),
        evidence_count: 1,
      },
    ]);

    // Marking model-hidden, rejected, and cleared items unread preserves their hidden state
    applyArticleState({ articleIds: ['model-unread-1'], action: 'read' });
    applyArticleState({ articleIds: ['model-unread-1'], action: 'unread' });
    expect(getArticleState('model-unread-1')).toMatchObject({
      read: false,
      hidden: true,
    });
    expect(getArticleHideReason('model-unread-1')).toBe('preference_model');

    applyArticleState({ articleIds: ['state-b'], action: 'read' });
    applyArticleState({ articleIds: ['state-b'], action: 'reject' });
    applyArticleState({ articleIds: ['state-b'], action: 'unread' });
    expect(getArticleState('state-b')).toMatchObject({
      read: false,
      hidden: true,
      rejected: true,
    });
    expect(getArticleHideReason('state-b')).toBe('rejected');

    applyArticleState({ articleIds: ['cleared-unread-1'], action: 'unread' });
    expect(getArticleState('cleared-unread-1')).toMatchObject({
      read: false,
      hidden: true,
    });
    expect(getArticleHideReason('cleared-unread-1')).toBe('cleared');

    // Batched unread across mixed hide provenances clears only hide_on_open and undoes cleanly
    applyArticleState({
      articleIds: ['model-unread-1', 'state-a', 'state-b', 'cleared-unread-1'],
      action: 'read',
    });
    const batchUnreadOp = applyArticleState({
      articleIds: [
        'open-unread-1',
        'model-unread-1',
        'state-a',
        'state-b',
        'cleared-unread-1',
      ],
      action: 'unread',
    });
    expect(getArticleState('open-unread-1')).toMatchObject({
      read: false,
      hidden: false,
    });
    expect(getArticleHideReason('open-unread-1')).toBeNull();
    expect(getArticleHideReason('model-unread-1')).toBe('preference_model');
    expect(getArticleHideReason('state-a')).toBe('manual_hide');
    expect(getArticleHideReason('state-b')).toBe('rejected');
    expect(getArticleHideReason('cleared-unread-1')).toBe('cleared');

    const batchUndo = undoArticleState({
      operationId: batchUnreadOp.operationId,
    });
    expect(batchUndo.conflicts).toEqual([]);
    expect(getArticleState('open-unread-1')).toMatchObject({
      read: true,
      hidden: true,
    });
    expect(getArticleHideReason('open-unread-1')).toBe('hide_on_open');
  });

  it('upgrades visible liked items to boost (online & offline), keeps boost on repeat thumbs_up, clears on unthumbs_up/reject, and restores thumbs_up on undo', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      applyArticleState,
      getArticleState,
      getArticleStateHistory,
      undoArticleState,
    } = await import('./article-state');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const { POST: postInteractions } =
      await import('../../routes/api/interactions/+server');
    const { OFFLINE_PROTOCOL_HEADER, OFFLINE_PROTOCOL_VERSION } =
      await import('#lib/server/auth/csrf.ts');
    const db = getDb();
    const now = Date.now();

    const insertAi = db.prepare(
      `INSERT INTO article_ai_metadata
        (article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, created_at)
       VALUES (?, 'Rust summary', '["rust"]', '[]', 'essay', 0.8, 0.8, 0.8, '[]', 'ready', ?)`,
    );
    insertAi.run('state-a', now);
    insertAi.run('state-b', now);
    db.prepare(
      "UPDATE articles SET jev_score = 0.85 WHERE id = 'state-b'",
    ).run();

    // Step 1: Like state-a (0.24 * 1.5 = 0.36 on topic:rust)
    const likeRes = applyArticleState({
      articleIds: ['state-a'],
      action: 'thumbs_up',
    });
    expect(likeRes.changes[0].after.thumbsUp).toBe(true);
    expect(likeRes.changes[0].after.boosted).toBe(false);
    const afterLikeTopic = db
      .prepare(
        "SELECT strength, evidence_count FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:rust' AND polarity = 'positive'",
      )
      .get() as { strength: number; evidence_count: number };
    expect(afterLikeTopic.strength).toBeCloseTo(0.36, 5);
    expect(afterLikeTopic.evidence_count).toBe(1);

    // Seed cohort peer jev_score and clear refresh queue before boost upgrade
    db.prepare(
      "UPDATE articles SET jev_score = 0.85 WHERE id = 'state-b'",
    ).run();
    db.prepare('DELETE FROM ranking_refresh_queue').run();
    const revBeforeBoost = getRankingFeedbackRevision();

    // Step 2: Upgrade visible liked item to boost via applyArticleState
    const boostRes = applyArticleState({
      articleIds: ['state-a'],
      action: 'boost',
    });
    expect(boostRes.changes[0].changed).toBe(true);
    expect(boostRes.changes[0].after.thumbsUp).toBe(true);
    expect(boostRes.changes[0].after.boosted).toBe(true);
    expect(getRankingFeedbackRevision()).toBe(revBeforeBoost + 1);
    expect(
      db.prepare('SELECT jev_score FROM articles WHERE id = ?').get('state-b'),
    ).toEqual({ jev_score: null });
    expect(
      (
        db.prepare('SELECT COUNT(*) AS c FROM ranking_refresh_queue').get() as {
          c: number;
        }
      ).c,
    ).toBeGreaterThan(0);

    const afterBoostTopic = db
      .prepare(
        "SELECT strength, evidence_count FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:rust' AND polarity = 'positive'",
      )
      .get() as { strength: number; evidence_count: number };
    expect(afterBoostTopic.strength).toBeCloseTo(0.675, 5);
    expect(afterBoostTopic.evidence_count).toBe(1);

    // Repeat thumbs_up on a visible boosted item keeps boosted: true as a no-op
    const repeatLike = applyArticleState({
      articleIds: ['state-a'],
      action: 'thumbs_up',
    });
    expect(repeatLike.changes[0].changed).toBe(false);
    expect(getArticleState('state-a')?.boosted).toBe(true);
    expect(
      (
        db
          .prepare(
            "SELECT strength FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:rust' AND polarity = 'positive'",
          )
          .get() as { strength: number }
      ).strength,
    ).toBeCloseTo(0.675, 5);

    // Step 3: Undo thumbs_up -> boost upgrade keeps thumbsUp true, clears boosted, and restores 0.36
    const undoBoost = undoArticleState({ operationId: boostRes.operationId });
    expect(undoBoost.restoredArticleIds).toEqual(['state-a']);
    expect(getArticleState('state-a')).toMatchObject({
      thumbsUp: true,
      boosted: false,
      hidden: false,
    });
    const afterUndoBoostTopic = db
      .prepare(
        "SELECT strength, evidence_count FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:rust' AND polarity = 'positive'",
      )
      .get() as { strength: number; evidence_count: number };
    expect(afterUndoBoostTopic.strength).toBeCloseTo(0.36, 5);
    expect(afterUndoBoostTopic.evidence_count).toBe(1);

    // Step 4: Offline replay of boost on visible liked item raises topic:rust to 0.675
    const offlineBoostRes = await postInteractions({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-offline-idempotency-key': 'offline-boost-upgrade',
          [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
        },
        body: JSON.stringify({
          articleId: 'state-a',
          type: 'boost',
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(offlineBoostRes.status).toBe(200);
    expect(getArticleState('state-a')?.boosted).toBe(true);
    expect(
      (
        db
          .prepare(
            "SELECT strength FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:rust' AND polarity = 'positive'",
          )
          .get() as { strength: number }
      ).strength,
    ).toBeCloseTo(0.675, 5);

    // Step 5: unthumbs_up clears boosted and retracts boost weight cleanly
    applyArticleState({ articleIds: ['state-a'], action: 'unthumbs_up' });
    expect(getArticleState('state-a')).toMatchObject({
      thumbsUp: false,
      boosted: false,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:rust' AND polarity = 'positive'",
        )
        .get(),
    ).toEqual({ c: 0 });

    // Step 6: reject also clears boosted and retracts boost weight
    applyArticleState({ articleIds: ['state-a'], action: 'boost' });
    expect(getArticleState('state-a')?.boosted).toBe(true);
    applyArticleState({ articleIds: ['state-a'], action: 'reject' });
    expect(getArticleState('state-a')).toMatchObject({
      thumbsUp: false,
      boosted: false,
      rejected: true,
      hidden: true,
    });

    // Step 7: Legacy article_state_history snapshots missing `boosted` default to false
    db.prepare(
      `INSERT INTO article_state_history
        (id, operation_id, idempotency_key, article_id, action, before_state, after_state, created_at)
       VALUES ('legacy-hist-1', 'legacy-op-1', 'legacy-idem-1', 'state-b', 'read', ?, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'state-b',
        read: false,
        readAt: null,
        saved: false,
        savedAt: null,
        hidden: false,
        hiddenAt: null,
        thumbsUp: true,
        thumbsDown: false,
        rejected: false,
        rejectedAt: null,
        stateVersion: 1,
        updatedAt: now,
      }),
      JSON.stringify({
        articleId: 'state-b',
        read: true,
        readAt: now,
        saved: false,
        savedAt: null,
        hidden: false,
        hiddenAt: null,
        thumbsUp: true,
        thumbsDown: false,
        rejected: false,
        rejectedAt: null,
        stateVersion: 2,
        updatedAt: now,
      }),
      now,
    );
    const legacyEntries = getArticleStateHistory({ articleId: 'state-b' });
    expect(legacyEntries[0]?.before.boosted).toBe(false);
    expect(legacyEntries[0]?.after.boosted).toBe(false);
  });

  it('records one manual hide when explicitly hiding after an automatic hide_on_open or preference_model hide and skips repeats', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, listRecoveryArticles } =
      await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const db = getDb();
    const now = Date.now();

    // Case A: hide_on_open automatic hide followed by explicit hide and duplicate hide
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      "UPDATE articles SET author = 'Auto Open Author' WHERE id = 'state-a'",
    ).run();

    recordInteraction('state-a', 'open');
    expect(
      listRecoveryArticles({ reason: 'hide_on_open' }).articles.map(
        (a) => a.id,
      ),
    ).toContain('state-a');

    const explicitAfterAutoOpen = applyArticleState({
      articleIds: ['state-a'],
      action: 'hide',
    });
    expect(explicitAfterAutoOpen.changes[0].changed).toBe(true);
    expect(
      listRecoveryArticles({ reason: 'manual_hide' }).articles.map((a) => a.id),
    ).toContain('state-a');

    const repeatHideA = applyArticleState({
      articleIds: ['state-a'],
      action: 'hide',
    });
    expect(repeatHideA.changes[0].changed).toBe(false);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM user_interactions WHERE article_id = 'state-a' AND interaction_type = 'hide' AND COALESCE(json_extract(metadata, '$.auto'), 0) != 1",
        )
        .get(),
    ).toEqual({ c: 1 });
    expect(
      db
        .prepare(
          "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:auto_open_author' AND polarity = 'negative'",
        )
        .get(),
    ).toEqual({ evidence_count: 1 });

    // Case B: preference_model automatic hide followed by explicit hide and duplicate hide
    db.prepare(
      "UPDATE articles SET hidden = 1, hidden_at = ?, author = 'Pref Model Author', state_version = state_version + 1 WHERE id = 'state-b'",
    ).run(now);
    db.prepare(
      "INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES ('auto-pref-hide', 'state-b', 'hide', ?, ?)",
    ).run(now, '{"auto":true,"reason":"preference_model"}');
    expect(
      listRecoveryArticles({ reason: 'preference_model' }).articles.map(
        (a) => a.id,
      ),
    ).toContain('state-b');

    const explicitAfterModel = applyArticleState({
      articleIds: ['state-b'],
      action: 'hide',
    });
    expect(explicitAfterModel.changes[0].changed).toBe(true);
    expect(
      listRecoveryArticles({ reason: 'manual_hide' }).articles.map((a) => a.id),
    ).toContain('state-b');

    const repeatHideB = applyArticleState({
      articleIds: ['state-b'],
      action: 'hide',
    });
    expect(repeatHideB.changes[0].changed).toBe(false);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM user_interactions WHERE article_id = 'state-b' AND interaction_type = 'hide' AND COALESCE(json_extract(metadata, '$.auto'), 0) != 1",
        )
        .get(),
    ).toEqual({ c: 1 });
    expect(
      db
        .prepare(
          "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:pref_model_author' AND polarity = 'negative'",
        )
        .get(),
    ).toEqual({ evidence_count: 1 });
  });

  it('restores age-decayed preference deltas on undo without stranding phantom weight or losing preferenceId and timestamps', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const db = getDb();
    const now = Date.now();
    const fortyFiveDaysMs = 45 * 24 * 60 * 60 * 1000;
    const oldTimestamp = now - fortyFiveDaysMs;

    const insertAi = db.prepare(
      `INSERT INTO article_ai_metadata
        (article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, created_at)
       VALUES (?, 'Aged summary', ?, '[]', 'essay', 0.8, 0.8, 0.8, '[]', 'ready', ?)`,
    );
    insertAi.run('state-a', '["compilers"]', oldTimestamp);
    insertAi.run('state-b', '["cryptospam"]', oldTimestamp);
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'state-baseline',
      'feed-state',
      'https://example.com/baseline',
      'Baseline Article',
      now,
      now,
      now,
    );
    insertAi.run('state-baseline', '["compilers"]', now);

    // Scenario A: 45-day-old save WITH an existing baseline row -> unsave -> undo -> unsave leaves exact baseline (no +0.21 stranded)
    applyArticleState({ articleIds: ['state-a'], action: 'save' });
    // Age state-a's save interaction to 45 days ago (strength 0.42 reinforced at oldTimestamp decays by 0.5x to 0.21 at now)
    const saveInteraction = db
      .prepare(
        "SELECT id, metadata FROM user_interactions WHERE article_id = 'state-a' AND interaction_type = 'save'",
      )
      .get() as { id: string; metadata: string };
    db.prepare('UPDATE user_interactions SET timestamp = ? WHERE id = ?').run(
      oldTimestamp,
      saveInteraction.id,
    );
    db.prepare(
      "UPDATE user_preference_memory SET strength = 0.42, created_at = ?, last_reinforced = ? WHERE type = 'topic' AND label = 'topic:compilers' AND polarity = 'positive'",
    ).run(oldTimestamp, oldTimestamp);

    // Add a fresh save on state-baseline (+0.42 -> decayed 0.21 + 0.42 = 0.63) so the row stays alive during unsave
    applyArticleState({ articleIds: ['state-baseline'], action: 'save' });
    const baselineStrength = (
      db
        .prepare(
          "SELECT strength FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:compilers' AND polarity = 'positive'",
        )
        .get() as { strength: number }
    ).strength;
    expect(baselineStrength).toBeCloseTo(0.63, 4);

    const firstUnsave = applyArticleState({
      articleIds: ['state-a'],
      action: 'unsave',
    });
    expect(
      (
        db
          .prepare(
            "SELECT strength FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:compilers' AND polarity = 'positive'",
          )
          .get() as { strength: number }
      ).strength,
    ).toBeCloseTo(0.42, 3);

    undoArticleState({ operationId: firstUnsave.operationId });
    expect(
      (
        db
          .prepare(
            "SELECT strength FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:compilers' AND polarity = 'positive'",
          )
          .get() as { strength: number }
      ).strength,
    ).toBeCloseTo(0.63, 3);
    // Original timestamp on user_interactions is preserved
    expect(
      (
        db
          .prepare('SELECT timestamp FROM user_interactions WHERE id = ?')
          .get(saveInteraction.id) as { timestamp: number }
      ).timestamp,
    ).toBe(oldTimestamp);

    // Second unsave subtracts the same decayed 0.21 without stranding +0.21
    applyArticleState({ articleIds: ['state-a'], action: 'unsave' });
    expect(
      (
        db
          .prepare(
            "SELECT strength, evidence_count FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:compilers' AND polarity = 'positive'",
          )
          .get() as { strength: number; evidence_count: number }
      ).strength,
    ).toBeCloseTo(0.42, 3);

    // Scenario B: 45-day-old standalone save where user_preference_memory row is deleted on unsave,
    // re-inserted on undo preserving preferenceId & original timestamp, and cleanly deleted on second unsave
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'state-solo-save',
      'feed-state',
      'https://example.com/solo-save',
      'Solo Save Article',
      now,
      now,
      now,
    );
    insertAi.run('state-solo-save', '["ocaml"]', oldTimestamp);
    applyArticleState({ articleIds: ['state-solo-save'], action: 'save' });
    const soloSaveInteraction = db
      .prepare(
        "SELECT id FROM user_interactions WHERE article_id = 'state-solo-save' AND interaction_type = 'save'",
      )
      .get() as { id: string };
    const soloSavePref = db
      .prepare(
        "SELECT id, strength FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:ocaml' AND polarity = 'positive'",
      )
      .get() as { id: string; strength: number };
    expect(soloSavePref.strength).toBeCloseTo(0.42, 5);
    db.prepare('UPDATE user_interactions SET timestamp = ? WHERE id = ?').run(
      oldTimestamp,
      soloSaveInteraction.id,
    );
    db.prepare(
      'UPDATE user_preference_memory SET strength = 0.42, created_at = ?, last_reinforced = ? WHERE id = ?',
    ).run(oldTimestamp, oldTimestamp, soloSavePref.id);

    const soloFirstUnsave = applyArticleState({
      articleIds: ['state-solo-save'],
      action: 'unsave',
    });
    expect(
      db
        .prepare('SELECT id FROM user_preference_memory WHERE id = ?')
        .get(soloSavePref.id),
    ).toBeUndefined();

    undoArticleState({ operationId: soloFirstUnsave.operationId });
    const restoredSoloPref = db
      .prepare(
        "SELECT id, strength, evidence_count FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:ocaml' AND polarity = 'positive'",
      )
      .get() as { id: string; strength: number; evidence_count: number };
    expect(restoredSoloPref.id).toBe(soloSavePref.id);
    expect(restoredSoloPref.strength).toBeCloseTo(0.21, 3);
    expect(restoredSoloPref.evidence_count).toBe(1);

    applyArticleState({ articleIds: ['state-solo-save'], action: 'unsave' });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:ocaml'",
        )
        .get(),
    ).toEqual({ c: 0 });

    // Scenario C: 45-day-old reject where user_preference_memory row is deleted on restore,
    // re-inserted on undo preserving preferenceId & original timestamp, and cleanly deleted on second restore (no +0.225 stranded)
    applyArticleState({ articleIds: ['state-b'], action: 'reject' });
    const rejectInteraction = db
      .prepare(
        "SELECT id FROM user_interactions WHERE article_id = 'state-b' AND interaction_type = 'thumbs_down'",
      )
      .get() as { id: string };
    const originalPrefRow = db
      .prepare(
        "SELECT id, strength FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:cryptospam' AND polarity = 'negative'",
      )
      .get() as { id: string; strength: number };
    expect(originalPrefRow.strength).toBeCloseTo(0.45, 5);

    db.prepare('UPDATE user_interactions SET timestamp = ? WHERE id = ?').run(
      oldTimestamp,
      rejectInteraction.id,
    );
    db.prepare(
      'UPDATE user_preference_memory SET strength = 0.45, created_at = ?, last_reinforced = ? WHERE id = ?',
    ).run(oldTimestamp, oldTimestamp, originalPrefRow.id);

    const firstRestore = applyArticleState({
      articleIds: ['state-b'],
      action: 'restore',
    });
    expect(
      db
        .prepare('SELECT id FROM user_preference_memory WHERE id = ?')
        .get(originalPrefRow.id),
    ).toBeUndefined();

    undoArticleState({ operationId: firstRestore.operationId });
    const restoredPrefRow = db
      .prepare(
        "SELECT id, strength, evidence_count FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:cryptospam' AND polarity = 'negative'",
      )
      .get() as { id: string; strength: number; evidence_count: number };
    expect(restoredPrefRow.id).toBe(originalPrefRow.id);
    expect(restoredPrefRow.strength).toBeCloseTo(0.225, 3);
    expect(restoredPrefRow.evidence_count).toBe(1);
    expect(
      (
        db
          .prepare('SELECT timestamp FROM user_interactions WHERE id = ?')
          .get(rejectInteraction.id) as { timestamp: number }
      ).timestamp,
    ).toBe(oldTimestamp);

    // Second restore matches by preserved preferenceId and leaves zero phantom weight
    applyArticleState({ articleIds: ['state-b'], action: 'restore' });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:cryptospam'",
        )
        .get(),
    ).toEqual({ c: 0 });
  });

  it('clears sibling jev_score on positive actions, reversals, state_change patches, and undo while preserving no-op revisions', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-vis', 'https://vis.example.com/rss', 'Vis', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, jev_score, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES
         ('zf-pos-a', 'feed-state', 'https://example.com/zf-a', 'Go 1.24', 0.8, 50, 71, ?, ?, ?),
         ('zf-pos-sib', 'feed-state', 'https://example.com/zf-sib', 'AI v2', 0.75, 50, 68, ?, ?, ?),
         ('zf-pos-vis', 'feed-vis', 'https://vis.example.com/zf-v', 'OS 19', 0.72, 50, 66, ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now - 90 * 86400000, now, now);

    const resetScores = () => {
      db.prepare(
        "UPDATE articles SET jev_score = 0.8, combined_score = 71 WHERE id IN ('zf-pos-a', 'zf-pos-sib', 'zf-pos-vis')",
      ).run();
    };
    const assertCohortCleared = () => {
      for (const id of ['zf-pos-a', 'zf-pos-sib', 'zf-pos-vis']) {
        expect(
          db
            .prepare(
              'SELECT jev_score, combined_score FROM articles WHERE id = ?',
            )
            .get(id),
        ).toEqual({ jev_score: null, combined_score: null });
      }
    };

    let expectedRev = getRankingFeedbackRevision();

    // Positive thumbs_up + repeated no-op thumbs_up + unthumbs_up
    const liked = applyArticleState({
      articleIds: ['zf-pos-a'],
      action: 'thumbs_up',
      visibleArticleIds: ['zf-pos-vis'],
      idempotencyKey: 'like-zf-1',
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertCohortCleared();

    // Replay same idempotencyKey and repeated identical action do not bump revision
    applyArticleState({
      articleIds: ['zf-pos-a'],
      action: 'thumbs_up',
      idempotencyKey: 'like-zf-1',
    });
    applyArticleState({
      articleIds: ['zf-pos-a'],
      action: 'thumbs_up',
      idempotencyKey: 'like-zf-noop',
    });
    expect(getRankingFeedbackRevision()).toBe(expectedRev);

    resetScores();
    applyArticleState({
      articleIds: ['zf-pos-a'],
      action: 'unthumbs_up',
      visibleArticleIds: ['zf-pos-vis'],
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertCohortCleared();
    expect(liked.operationId).toBeTruthy();

    // Boost + undoArticleState clears sibling and visible cohort
    resetScores();
    const boosted = applyArticleState({
      articleIds: ['zf-pos-a'],
      action: 'boost',
      visibleArticleIds: ['zf-pos-vis'],
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertCohortCleared();

    resetScores();
    undoArticleState({
      operationId: boosted.operationId,
      visibleArticleIds: ['zf-pos-vis'],
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertCohortCleared();

    // Repeating already-undone undo does not bump revision
    undoArticleState({ operationId: boosted.operationId });
    expect(getRankingFeedbackRevision()).toBe(expectedRev);

    // Save + state_change patch ({ saved: false }) + no-op state_change patch
    resetScores();
    applyArticleState({
      articleIds: ['zf-pos-a'],
      action: 'save',
      visibleArticleIds: ['zf-pos-vis'],
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertCohortCleared();

    resetScores();
    applyArticleState(
      ['zf-pos-a'],
      { saved: false },
      { visibleArticleIds: ['zf-pos-vis'] },
    );
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertCohortCleared();

    // Unchanged state_change patch is a no-op for revision
    applyArticleState(['zf-pos-a'], { saved: false });
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
  });

  it('restores visibility when liking a rejected item without an active hide, preserves active hides, and supports conflict-safe undo', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      applyArticleState,
      getArticleState,
      listRecoveryArticles,
      undoArticleState,
    } = await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);

    const insertExtra = db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, author, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertExtra.run(
      'state-manual-hide',
      'feed-state',
      'https://example.com/manual-hide',
      'Manual Hide Story',
      'Manual Author',
      now,
      now,
      now,
    );
    insertExtra.run(
      'state-model-hide',
      'feed-state',
      'https://example.com/model-hide',
      'Obituary: Model Hide Story',
      'Model Author',
      now,
      now,
      now,
    );
    insertExtra.run(
      'state-open-hide',
      'feed-state',
      'https://example.com/open-hide',
      'Open Hide Story',
      'Open Author',
      now,
      now,
      now,
    );
    db.prepare(
      "UPDATE articles SET author = 'Rejected Author' WHERE id = ?",
    ).run('state-a');

    // 1. Rejected item without active hide: thumbs_up restores hidden=false, removes from recovery, and reverses cleanly on undo
    applyArticleState({ articleIds: ['state-a'], action: 'reject' });
    expect(
      listRecoveryArticles({ reason: 'all' }).articles.find(
        (item) => item.id === 'state-a',
      )?.hideReason,
    ).toBe('rejected');

    const likeRejected = applyArticleState({
      articleIds: ['state-a'],
      action: 'thumbs_up',
    });
    expect(likeRejected.changes[0]?.after).toMatchObject({
      thumbsUp: true,
      thumbsDown: false,
      rejected: false,
      rejectedAt: null,
      hidden: false,
      hiddenAt: null,
    });
    expect(getArticleState('state-a')).toMatchObject({
      thumbsUp: true,
      thumbsDown: false,
      rejected: false,
      hidden: false,
      hiddenAt: null,
    });
    // Must not remain stranded as manual_hide in recovery
    expect(
      listRecoveryArticles({ reason: 'all' }).articles.map((a) => a.id),
    ).not.toContain('state-a');
    expect(
      listRecoveryArticles({ reason: 'all' }).reasonCounts.manual_hide,
    ).toBe(0);

    // Exact undo restores rejected + hidden state and negative preference deltas
    const undoneLike = undoArticleState({
      operationId: likeRejected.operationId,
    });
    expect(undoneLike.restoredArticleIds).toEqual(['state-a']);
    expect(undoneLike.conflicts).toEqual([]);
    expect(getArticleState('state-a')).toMatchObject({
      thumbsUp: false,
      thumbsDown: true,
      rejected: true,
      hidden: true,
    });
    expect(
      listRecoveryArticles({ reason: 'all' }).articles.find(
        (item) => item.id === 'state-a',
      )?.hideReason,
    ).toBe('rejected');

    // Conflict-safe undo: a subsequent mutation after thumbs_up blocks stale undo from overwriting newer state
    const likedAgain = applyArticleState({
      articleIds: ['state-a'],
      action: 'thumbs_up',
    });
    applyArticleState({ articleIds: ['state-a'], action: 'save' });
    const conflictedUndo = undoArticleState({
      operationId: likedAgain.operationId,
    });
    expect(conflictedUndo.restoredArticleIds).toEqual([]);
    expect(conflictedUndo.conflicts).toEqual(['state-a']);
    expect(getArticleState('state-a')).toMatchObject({
      saved: true,
      thumbsUp: true,
      hidden: false,
      rejected: false,
    });

    // 2. Retain hidden=1 when manual hide, preference_model, or hide_on_open row is active
    applyArticleState({ articleIds: ['state-manual-hide'], action: 'hide' });
    applyArticleState({ articleIds: ['state-manual-hide'], action: 'reject' });
    applyArticleState({
      articleIds: ['state-manual-hide'],
      action: 'thumbs_up',
    });
    expect(getArticleState('state-manual-hide')).toMatchObject({
      hidden: true,
      thumbsUp: true,
      rejected: false,
      thumbsDown: false,
    });

    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-state-model-hide-obit',
      'negative_filter:obituary',
      'negative_filter',
      'negative',
      1.0,
      2.0,
      4,
      now,
      '',
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-state-model-hide-obit-ct',
      'content_type:obituary',
      'content_type',
      'negative',
      1.0,
      2.0,
      4,
      now,
      '',
      now,
    );
    db.prepare(
      "UPDATE articles SET hidden = 1, hidden_at = ? WHERE id = 'state-model-hide'",
    ).run(now);
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'i-state-model-hide',
      'state-model-hide',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );
    applyArticleState({
      articleIds: ['state-model-hide'],
      action: 'thumbs_up',
    });
    expect(getArticleState('state-model-hide')).toMatchObject({
      hidden: true,
      thumbsUp: true,
    });

    recordInteraction('state-open-hide', 'open');
    applyArticleState({ articleIds: ['state-open-hide'], action: 'reject' });
    applyArticleState({ articleIds: ['state-open-hide'], action: 'thumbs_up' });
    expect(getArticleState('state-open-hide')).toMatchObject({
      hidden: true,
      thumbsUp: true,
      rejected: false,
      thumbsDown: false,
    });

    const reasonsById = new Map(
      listRecoveryArticles({ reason: 'all' }).articles.map((item) => [
        item.id,
        item.hideReason,
      ]),
    );
    expect(reasonsById.get('state-manual-hide')).toBe('manual_hide');
    expect(reasonsById.get('state-model-hide')).toBe('preference_model');
    expect(reasonsById.get('state-open-hide')).toBe('hide_on_open');

    // 3. If an auto-hidden article was boosted, then unliked, then rejected, thumbs_up clears hidden
    applyArticleState({ articleIds: ['state-model-hide'], action: 'boost' });
    applyArticleState({
      articleIds: ['state-model-hide'],
      action: 'unthumbs_up',
    });
    applyArticleState({ articleIds: ['state-model-hide'], action: 'reject' });
    applyArticleState({
      articleIds: ['state-model-hide'],
      action: 'thumbs_up',
    });
    expect(getArticleState('state-model-hide')).toMatchObject({
      hidden: false,
      thumbsUp: true,
      rejected: false,
      thumbsDown: false,
    });
  });

  it('scopes feed selector counts to active reason and search operators, keeps recovery constrained to hidden/rejected items, and paginates 65 preference_model restores cleanly', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, listRecoveryArticles } =
      await import('./article-state');
    const { GET: getStateRecovery } =
      await import('../../routes/api/article-state/recovery/+server');
    const { GET: getOfflineArticles } =
      await import('../../routes/api/offline/articles/+server');
    const db = getDb();
    const now = Date.now();

    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    );
    insertFeed.run(
      'feed-alpha',
      'https://alpha.example/rss.xml',
      'Alpha Tech',
      'Tech',
      now,
      now,
    );
    insertFeed.run(
      'feed-open-only',
      'https://open.example/rss.xml',
      'Open Only Feed',
      'Tech',
      now,
      now,
    );
    insertFeed.run(
      'feed-culture',
      'https://culture.example/rss.xml',
      'Culture Weekly',
      'Culture',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, categories, published_at, read, saved,
         hidden, hidden_at, rejected, thumbs_down, rejected_at,
         fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    );

    // Non-hidden unread and saved articles in Tech must NEVER leak into recovery search
    insertArticle.run(
      'visible-unread-tech',
      'feed-alpha',
      'https://alpha.example/visible-unread',
      'Visible Unread Tech Story',
      '["Tech"]',
      Date.parse('2026-06-01T00:00:00Z'),
      0,
      0,
      0,
      null,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArticle.run(
      'visible-saved-tech',
      'feed-alpha',
      'https://alpha.example/visible-saved',
      'Visible Saved Tech Story',
      '["Tech"]',
      Date.parse('2026-06-01T00:00:00Z'),
      0,
      1,
      0,
      null,
      0,
      0,
      null,
      now,
      now,
      now,
    );

    // 65 preference_model items in feed-alpha (Tech)
    db.transaction(() => {
      for (let i = 0; i < 65; i += 1) {
        const id = `alpha-pref-${i.toString().padStart(2, '0')}`;
        const ts = now - i * 100;
        insertArticle.run(
          id,
          'feed-alpha',
          `https://alpha.example/${id}`,
          `Alpha Compiler Note ${i}`,
          '["Systems"]',
          Date.parse('2026-05-15T00:00:00Z') - i * 1000,
          0,
          i === 0 ? 1 : 0,
          1,
          ts,
          0,
          0,
          null,
          ts,
          now,
          now,
        );
        insertInteraction.run(
          `i-${id}`,
          id,
          'hide',
          ts,
          '{"auto":true,"reason":"preference_model"}',
        );
      }
    })();

    // 3 hide_on_open items in feed-open-only (Tech)
    for (let i = 0; i < 3; i += 1) {
      const id = `open-only-${i}`;
      const ts = now - 10_000 - i * 100;
      insertArticle.run(
        id,
        'feed-open-only',
        `https://open.example/${id}`,
        `Opened Tech Brief ${i}`,
        '["Briefs"]',
        Date.parse('2026-04-10T00:00:00Z'),
        1,
        0,
        1,
        ts,
        0,
        0,
        null,
        ts,
        now,
        now,
      );
      insertInteraction.run(
        `i-${id}`,
        id,
        'hide',
        ts,
        '{"auto":true,"reason":"hide_on_open"}',
      );
    }

    // 2 manual_hide items in feed-culture (Culture)
    for (let i = 0; i < 2; i += 1) {
      const id = `culture-manual-${i}`;
      const ts = now - 20_000 - i * 100;
      insertArticle.run(
        id,
        'feed-culture',
        `https://culture.example/${id}`,
        `Culture Essay ${i}`,
        '["Essays"]',
        Date.parse('2026-03-01T00:00:00Z'),
        0,
        0,
        1,
        ts,
        0,
        0,
        null,
        ts,
        now,
        now,
      );
      insertInteraction.run(`i-${id}`, id, 'hide', ts, '{}');
    }

    // Feed counts match active reason: feed-open-only shows 0 under actionable and 3 under hide_on_open/all
    const actionableList = listRecoveryArticles({
      reason: 'actionable',
      limit: 50,
    });
    expect(actionableList.feeds).toEqual([
      { id: 'feed-alpha', title: 'Alpha Tech', enabled: true, count: 65 },
      { id: 'feed-culture', title: 'Culture Weekly', enabled: true, count: 2 },
      {
        id: 'feed-open-only',
        title: 'Open Only Feed',
        enabled: true,
        count: 0,
      },
    ]);

    const openOnlyUnderActionable = listRecoveryArticles({
      reason: 'actionable',
      feedId: 'feed-open-only',
    });
    expect(openOnlyUnderActionable.articles).toEqual([]);
    expect(openOnlyUnderActionable.reasonCounts).toEqual({
      actionable: 0,
      all: 3,
      preference_model: 0,
      manual_hide: 0,
      rejected: 0,
      hide_on_open: 3,
    });

    // Search operators: category:, feed:, from:, before:, after:, is:unread, is:saved
    const categoryTech = listRecoveryArticles({
      reason: 'actionable',
      q: 'category:Tech',
      limit: 50,
    });
    expect(categoryTech.reasonCounts).toEqual({
      actionable: 65,
      all: 68,
      preference_model: 65,
      manual_hide: 0,
      rejected: 0,
      hide_on_open: 3,
    });
    expect(categoryTech.feeds).toEqual([
      { id: 'feed-alpha', title: 'Alpha Tech', enabled: true, count: 65 },
      {
        id: 'feed-open-only',
        title: 'Open Only Feed',
        enabled: true,
        count: 0,
      },
    ]);

    const feedAlpha = listRecoveryArticles({
      reason: 'actionable',
      q: 'feed:Alpha',
      limit: 50,
    });
    expect(feedAlpha.reasonCounts.actionable).toBe(65);
    expect(feedAlpha.feeds).toEqual([
      { id: 'feed-alpha', title: 'Alpha Tech', enabled: true, count: 65 },
    ]);

    const savedHidden = listRecoveryArticles({
      reason: 'all',
      q: 'is:saved',
    });
    expect(savedHidden.articles.map((a) => a.id)).toEqual(['alpha-pref-00']);

    const unreadAfterMay = listRecoveryArticles({
      reason: 'all',
      q: 'is:unread after:2026-05-01',
      limit: 100,
    });
    expect(unreadAfterMay.articles).toHaveLength(65);
    expect(
      unreadAfterMay.articles.some((a) => a.id === 'visible-unread-tech'),
    ).toBe(false);

    const badOperator = await getStateRecovery({
      url: new URL('http://localhost/api/article-state/recovery?q=is%3Abogus'),
      locals: { sessionId: 'sess' },
    } as never);
    expect(badOperator.status).toBe(400);

    // Offline snapshot endpoint preserves hide_reason across savedArticles and recoveryArticles
    const offlineRes = await getOfflineArticles({
      locals: { sessionId: 'sess' },
    } as never);
    expect(offlineRes.status).toBe(200);
    const offlineJson = (await offlineRes.json()) as {
      savedArticles: Array<{ id: string; hide_reason: string | null }>;
      recoveryArticles: Array<{ id: string; hide_reason: string | null }>;
    };
    expect(
      offlineJson.savedArticles.find((a) => a.id === 'alpha-pref-00')
        ?.hide_reason,
    ).toBe('preference_model');
    expect(
      offlineJson.savedArticles.find((a) => a.id === 'visible-saved-tech')
        ?.hide_reason,
    ).toBeNull();
    expect(
      offlineJson.recoveryArticles.some(
        (a) => a.hide_reason === 'preference_model',
      ),
    ).toBe(true);

    // Restoring the first 50 of 65 preference_model items allows nextCursor to load the remaining 15
    const page1 = listRecoveryArticles({
      reason: 'preference_model',
      limit: 50,
    });
    expect(page1.articles).toHaveLength(50);
    expect(page1.nextCursor).toBeTruthy();

    applyArticleState({
      articleIds: page1.articles.map((a) => a.id),
      action: 'restore',
    });

    const refilledNoCountsRes = await getStateRecovery({
      url: new URL(
        `http://localhost/api/article-state/recovery?reason=preference_model&limit=50&includeCounts=0&cursor=${encodeURIComponent(page1.nextCursor!)}`,
      ),
      locals: { sessionId: 'sess' },
    } as never);
    expect(refilledNoCountsRes.status).toBe(200);
    const refilledNoCounts = (await refilledNoCountsRes.json()) as Record<
      string,
      unknown
    > & {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    const refilled = listRecoveryArticles({
      reason: 'preference_model',
      limit: 50,
      cursor: page1.nextCursor!,
    });
    expect(refilled.articles).toHaveLength(15);
    expect(refilled.nextCursor).toBeNull();
    expect(refilled.reasonCounts!.preference_model).toBe(15);
    expect(refilledNoCounts.articles.map((a) => a.id)).toEqual(
      refilled.articles.map((a) => a.id),
    );
    expect(refilledNoCounts.nextCursor).toBe(refilled.nextCursor);
    expect('reasonCounts' in refilledNoCounts).toBe(false);
    expect('feeds' in refilledNoCounts).toBe(false);

    // Operator + keyword search append pages with includeCounts=0 match includeCounts=1 cursor ordering
    const operatorWithCountsIds: string[] = [];
    const operatorWithCountsCursors: Array<string | null> = [];
    let operatorCursor: string | undefined;
    do {
      const page = listRecoveryArticles({
        reason: 'preference_model',
        q: 'category:Tech Compiler',
        limit: 4,
        cursor: operatorCursor,
      });
      operatorWithCountsIds.push(...page.articles.map((a) => a.id));
      operatorWithCountsCursors.push(page.nextCursor);
      operatorCursor = page.nextCursor ?? undefined;
    } while (operatorCursor);

    const operatorAppendIds: string[] = [];
    const operatorAppendCursors: Array<string | null> = [];
    let operatorAppendCursor: string | undefined;
    let operatorPageIdx = 0;
    do {
      const res = await getStateRecovery({
        url: new URL(
          `http://localhost/api/article-state/recovery?reason=preference_model&q=${encodeURIComponent('category:Tech Compiler')}&limit=4${operatorPageIdx > 0 ? '&includeCounts=0' : ''}${operatorAppendCursor ? `&cursor=${encodeURIComponent(operatorAppendCursor)}` : ''}`,
        ),
        locals: { sessionId: 'sess' },
      } as never);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown> & {
        articles: Array<{ id: string }>;
        nextCursor: string | null;
      };
      if (operatorPageIdx > 0) {
        expect('reasonCounts' in body).toBe(false);
        expect('feeds' in body).toBe(false);
      }
      operatorAppendIds.push(...body.articles.map((a) => a.id));
      operatorAppendCursors.push(body.nextCursor);
      operatorAppendCursor = body.nextCursor ?? undefined;
      operatorPageIdx += 1;
    } while (operatorAppendCursor);
    expect(operatorAppendIds).toEqual(operatorWithCountsIds);
    expect(operatorAppendCursors).toEqual(operatorWithCountsCursors);

    // Lightweight cursor pagination with includeCounts: false omits facet counts while returning identical page items
    const pageWithoutCounts = listRecoveryArticles({
      reason: 'preference_model',
      limit: 10,
      includeCounts: false,
    });
    expect(pageWithoutCounts.articles.map((a) => a.id)).toEqual(
      refilled.articles.slice(0, 10).map((a) => a.id),
    );
    expect(pageWithoutCounts.nextCursor).toBeTruthy();
    expect(pageWithoutCounts.reasonCounts).toBeUndefined();
    expect(pageWithoutCounts.feeds).toBeUndefined();

    // Zero-count reason short-circuits cleanly while still returning scoped facets
    const zeroRejectedInOpenFeed = listRecoveryArticles({
      reason: 'rejected',
      feedId: 'feed-open-only',
    });
    expect(zeroRejectedInOpenFeed.articles).toEqual([]);
    expect(zeroRejectedInOpenFeed.nextCursor).toBeNull();
    expect(zeroRejectedInOpenFeed.reasonCounts).toEqual({
      actionable: 0,
      all: 3,
      preference_model: 0,
      manual_hide: 0,
      rejected: 0,
      hide_on_open: 3,
    });

    // Verify SQLite EXPLAIN QUERY PLAN uses MATERIALIZE classified_query and the v16 partial B-tree indexes
    const origPrepare = db.prepare.bind(db);
    const queryPlans: Array<{ kind: string; details: string[] }> = [];
    const eqpSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const trimmed = sql.trim();
      const stmt = origPrepare(sql);
      if (
        !trimmed.startsWith('EXPLAIN') &&
        (trimmed.includes('classified_query') ||
          trimmed.includes('LIMIT -1 OFFSET 0'))
      ) {
        const eqpStmt = origPrepare(`EXPLAIN QUERY PLAN ${sql}`);
        const kind = trimmed.includes('classified_query') ? 'facets' : 'rows';
        return new Proxy(stmt, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (prop === 'all' || prop === 'get') {
              return (...args: unknown[]) => {
                const details = (
                  eqpStmt.all(...args) as Array<{ detail: string }>
                ).map((entry) => entry.detail);
                queryPlans.push({ kind, details });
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

    try {
      listRecoveryArticles({ reason: 'actionable', limit: 5 });
      listRecoveryArticles({
        reason: 'actionable',
        limit: 5,
        cursor: pageWithoutCounts.nextCursor!,
        includeCounts: false,
      });
      listRecoveryArticles({
        reason: 'actionable',
        feedId: 'feed-alpha',
        limit: 5,
        cursor: pageWithoutCounts.nextCursor!,
        includeCounts: false,
      });
    } finally {
      eqpSpy.mockRestore();
    }

    const facetPlan = queryPlans.find((entry) => entry.kind === 'facets');
    expect(facetPlan?.details.join('\n')).toContain(
      'MATERIALIZE classified_query',
    );
    expect(facetPlan?.details.join('\n')).toContain(
      'idx_articles_recovery_uncleared_order',
    );
    expect(facetPlan?.details.join('\n')).toContain(
      'idx_user_interactions_visibility_manual',
    );
    expect(facetPlan?.details.join('\n')).toContain(
      'idx_user_interactions_visibility_active',
    );

    const rowPlans = queryPlans.filter((entry) => entry.kind === 'rows');
    expect(rowPlans).toHaveLength(3);
    // Global cursor page range-seeks idx_articles_recovery_uncleared_order (<expr><?) with co-routine streaming and no full ORDER BY temp sort
    expect(rowPlans[1].details.join('\n')).toContain('CO-ROUTINE');
    expect(rowPlans[1].details.join('\n')).toContain(
      'SEARCH a USING INDEX idx_articles_recovery_uncleared_order (<expr><?)',
    );
    expect(rowPlans[1].details.join('\n')).not.toContain(
      'USE TEMP B-TREE FOR ORDER BY',
    );
    // Feed-scoped cursor page range-seeks idx_articles_feed_recovery_uncleared_order (feed_id=? AND <expr><?) with no full ORDER BY temp sort
    expect(rowPlans[2].details.join('\n')).toContain('CO-ROUTINE');
    expect(rowPlans[2].details.join('\n')).toContain(
      'SEARCH a USING INDEX idx_articles_feed_recovery_uncleared_order (feed_id=? AND <expr><?)',
    );
    expect(rowPlans[2].details.join('\n')).not.toContain(
      'USE TEMP B-TREE FOR ORDER BY',
    );
  });

  it('maintains 100% query parity across listRecoveryArticles, projectOfflineRecovery, and #163/#211 searchCachedArticles while preserving v16 partial indexes and 500-item bulk restore Undo', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, listRecoveryArticles, undoArticleState } =
      await import('./article-state');
    const { GET: getOfflineArticles } =
      await import('../../routes/api/offline/articles/+server');
    const { projectOfflineRecovery } = await import('#lib/client/recovery.ts');
    const { searchCachedArticles } = await import('#lib/search-query.ts');

    const db = getDb();
    const now = Date.parse('2026-06-15T12:00:00Z');

    // Verify v16 partial recovery & visibility indexes are present on articles and user_interactions
    const indexRows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('articles', 'user_interactions')",
      )
      .all() as Array<{ name: string }>;
    const indexNames = indexRows.map((row) => row.name);
    expect(indexNames).toContain('idx_articles_recovery_uncleared_order');
    expect(indexNames).toContain('idx_articles_feed_recovery_uncleared_order');
    expect(indexNames).toContain('idx_user_interactions_visibility_manual');
    expect(indexNames).toContain('idx_user_interactions_visibility_active');

    // Verify EXPLAIN QUERY PLAN uses v16 uncleared partial recovery indexes across all reason filters with zero temp B-tree sort
    const stateChangedExpr =
      'COALESCE(a.hidden_at, a.rejected_at, a.fetched_at)';
    const indexPred = '(a.hidden = 1 OR a.rejected = 1 OR a.thumbs_down = 1)';
    const planCases: Array<{
      label: string;
      where: string;
      params: Array<string | number>;
      expectedIndex: string;
    }> = [
      {
        label: 'actionable',
        where: `a.cleared_at IS NULL AND ${indexPred}`,
        params: [],
        expectedIndex: 'idx_articles_recovery_uncleared_order',
      },
      {
        label: 'preference_model',
        where: `a.cleared_at IS NULL AND ${indexPred} AND (a.hidden = 1 AND COALESCE(a.rejected, 0) = 0 AND COALESCE(a.thumbs_down, 0) = 0)`,
        params: [],
        expectedIndex: 'idx_articles_recovery_uncleared_order',
      },
      {
        label: 'rejected',
        where: `a.cleared_at IS NULL AND ${indexPred} AND (a.rejected = 1 OR a.thumbs_down = 1)`,
        params: [],
        expectedIndex: 'idx_articles_recovery_uncleared_order',
      },
      {
        label: 'feed_scoped_rejected',
        where: `a.cleared_at IS NULL AND ${indexPred} AND (a.rejected = 1 OR a.thumbs_down = 1) AND a.feed_id = ?`,
        params: ['feed-sys'],
        expectedIndex: 'idx_articles_feed_recovery_uncleared_order',
      },
      {
        label: 'cursor_seek',
        where: `a.cleared_at IS NULL AND ${indexPred} AND ${stateChangedExpr} <= ? AND (${stateChangedExpr} < ? OR a.id < ?)`,
        params: [now, now, 'rec-50'],
        expectedIndex: 'idx_articles_recovery_uncleared_order',
      },
    ];

    for (const planCase of planCases) {
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id FROM (
             SELECT a.id, ${stateChangedExpr} AS state_changed_at
             FROM articles a
             JOIN feeds f ON f.id = a.feed_id
             WHERE ${planCase.where}
             ORDER BY ${stateChangedExpr} DESC, a.id DESC
             LIMIT -1 OFFSET 0
           )
           LIMIT 51`,
        )
        .all(...planCase.params) as Array<{ detail: string }>;
      const details = plan.map((step) => step.detail).join(' | ');
      expect(details, planCase.label).toContain(planCase.expectedIndex);
      expect(details, planCase.label).not.toContain('USE TEMP B-TREE');
    }

    // Seed diverse corpus for side-by-side search parity across SQLite FTS5, offline recovery, and #163/#211 searchCachedArticles
    const insertFeed = db.prepare(
      `INSERT INTO feeds (id, url, title, site_url, category, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertFeed.run(
      'feed-sys',
      'https://systems.example/feed.xml',
      'Systems Café',
      'https://systems.example',
      'Distributed Systems',
      1,
      now,
      now,
    );
    insertFeed.run(
      'feed-paused-ml',
      'https://ml.example/rss.xml',
      'Paused ML Digest',
      'https://ml.example',
      'Machine Learning',
      0,
      now,
      now,
    );
    insertFeed.run(
      'feed-untitled',
      'https://untitled.example/atom.xml',
      '',
      'https://untitled.example',
      null,
      1,
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, hidden_at,
         rejected, thumbs_down, rejected_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    );

    // 1. Auto-hidden unread article with HTML entities, <script> noise, and diacritics
    insertArticle.run(
      'par-1',
      'feed-sys',
      'https://systems.example/1',
      'Naïve Raft &amp; Paxos latency',
      'Leslie Lamport',
      '<script>window.secret = "ghosttoken";</script><p>Résumé of <strong>zero&mdash;copy</strong> consensus.</p>',
      '<p>Detailed quorum analysis.</p>',
      '["Consensus","Storage"]',
      Date.parse('2026-05-20T00:00:00Z'),
      Date.parse('2026-05-20T01:00:00Z'),
      0,
      0,
      1,
      now - 100,
      0,
      0,
      null,
      now,
      now,
    );
    insertInteraction.run(
      'int-par-1',
      'par-1',
      'hide',
      now - 100,
      '{"auto":true,"reason":"preference_model"}',
    );

    // 2. Paused-feed saved manual-hidden article
    insertArticle.run(
      'par-2',
      'feed-paused-ml',
      'https://ml.example/2',
      'Transformer quantization benchmark',
      'Ada Lovelace',
      '<style>.ad{content:"ghosttoken"}</style><p>FP8 inference kernels.</p>',
      '<p>GPU memory bandwidth notes.</p>',
      '["GPUs","Inference"]',
      Date.parse('2026-04-05T00:00:00Z'),
      Date.parse('2026-04-05T02:00:00Z'),
      0,
      1,
      1,
      now - 200,
      0,
      0,
      null,
      now,
      now,
    );
    insertInteraction.run('int-par-2', 'par-2', 'hide', now - 200, '{}');

    // 3. Standalone rejected (rejected=1, thumbs_down=0, hidden=0) read article on untitled feed
    insertArticle.run(
      'par-3',
      'feed-untitled',
      'https://untitled.example/3',
      'Cryptographic hash constructions',
      'Satoshi',
      '<p>Merkle tree proofs &amp; benchmarks.</p>',
      null,
      '["Security"]',
      Date.parse('2026-06-01T00:00:00Z'),
      Date.parse('2026-06-01T00:00:00Z'),
      1,
      0,
      0,
      null,
      1,
      0,
      now - 300,
      now,
      now,
    );

    // 4. Hidden-on-open read article
    insertArticle.run(
      'par-4',
      'feed-sys',
      'https://systems.example/4',
      'Daily systems changelog',
      'Ops Team',
      '<p>Routine maintenance notes.</p>',
      null,
      '["Changelog"]',
      Date.parse('2026-03-10T00:00:00Z'),
      Date.parse('2026-03-10T00:00:00Z'),
      1,
      0,
      1,
      now - 400,
      0,
      0,
      null,
      now,
      now,
    );
    insertInteraction.run(
      'int-par-4',
      'par-4',
      'hide',
      now - 400,
      '{"auto":true,"reason":"hide_on_open"}',
    );

    // 5. Visible unread article (must NEVER appear in recovery, even for broad queries)
    insertArticle.run(
      'par-visible',
      'feed-sys',
      'https://systems.example/visible',
      'Visible Raft Paxos story',
      'Leslie Lamport',
      '<p>Visible summary</p>',
      null,
      '["Consensus"]',
      Date.parse('2026-06-10T00:00:00Z'),
      Date.parse('2026-06-10T00:00:00Z'),
      0,
      0,
      0,
      null,
      0,
      0,
      null,
      now,
      now,
    );

    const offlineRes = await getOfflineArticles({
      locals: { sessionId: 'sess-parity' },
    } as never);
    const snapshot = (await offlineRes.json()) as {
      articles: import('#lib/offline/types.ts').OfflineArticle[];
      savedArticles: import('#lib/offline/types.ts').OfflineArticle[];
      recoveryArticles: import('#lib/offline/types.ts').OfflineArticle[];
    };
    const cachedCorpus = [
      ...snapshot.savedArticles,
      ...snapshot.recoveryArticles,
      ...snapshot.articles,
    ];

    // Also test layout feedMetadata fallback when feed_category/feed_title/feed_url are stripped from cached records
    const strippedFeedCorpus = cachedCorpus.map((item) => ({
      ...item,
      feed_title: undefined,
      feed_category: undefined,
      feed_url: undefined,
      feed_site_url: undefined,
    }));

    const layoutFeedMetadata = [
      {
        id: 'feed-sys',
        title: 'Systems Café',
        category: 'Distributed Systems',
        url: 'https://systems.example/feed.xml',
        site_url: 'https://systems.example',
        enabled: true,
      },
      {
        id: 'feed-paused-ml',
        title: 'Paused ML Digest',
        category: 'Machine Learning',
        url: 'https://ml.example/rss.xml',
        site_url: 'https://ml.example',
        enabled: false,
      },
      {
        id: 'feed-untitled',
        title: '',
        category: null,
        url: 'https://untitled.example/atom.xml',
        site_url: 'https://untitled.example',
        enabled: true,
      },
    ];

    const parityQueries = [
      'naive "zero copy"',
      'cafe',
      'ghosttoken',
      '(quorum OR quantization) -changelog',
      'NOT maintenance',
      'category:"Distributed Systems"',
      'category:"Machine Learning"',
      'category:Security',
      '-category:Changelog',
      'feed:"Systems Café"',
      '-feed:"Paused ML Digest"',
      'from:https://ml.example',
      'from:https://untitled.example/atom.xml',
      'domain:systems.example',
      '-domain:ml.example',
      'title:quantization',
      'author:Lamport',
      'content:quorum',
      'url:/2',
      '-url:/4',
      'Unknown',
      'feed:unknown',
      'before:2026-05-01',
      'after:2026-05-01',
      'after:2026-04-01 before:2026-06-01',
      'is:unread',
      'is:read',
      '-is:unread',
      'is:saved',
      'is:hidden',
      'is:rejected',
      'is:unread,rejected',
    ];

    const recoveryOnlyCached = cachedCorpus.filter(
      (item) =>
        item.cleared_at == null &&
        Boolean(item.hidden || item.rejected || item.thumbs_down),
    );

    for (const q of parityQueries) {
      const online = listRecoveryArticles({
        reason: 'all',
        q,
        limit: 50,
      });
      const offlineFull = projectOfflineRecovery(
        cachedCorpus,
        { reason: 'all', feedId: '', appliedQuery: q },
        [],
        layoutFeedMetadata,
      );
      const offlineFallbackMeta = projectOfflineRecovery(
        strippedFeedCorpus,
        { reason: 'all', feedId: '', appliedQuery: q },
        [],
        layoutFeedMetadata,
      );
      const sharedEvaluator = searchCachedArticles(recoveryOnlyCached, {
        query: q,
        sort: 'recent',
        feeds: layoutFeedMetadata,
        constrainToVisibleStream: false,
      });

      const onlineIds = online.articles.map((item) => item.id);
      expect(
        offlineFull.articles.map((item) => item.id),
        `offlineFull parity for q=${q}`,
      ).toEqual(onlineIds);
      expect(
        offlineFallbackMeta.articles.map((item) => item.id),
        `feedMetadata fallback parity for q=${q}`,
      ).toEqual(onlineIds);
      expect(
        new Set(sharedEvaluator.articles.map((item) => String(item.id))),
        `#163/#211 searchCachedArticles set parity for q=${q}`,
      ).toEqual(new Set(onlineIds));
      expect(online.reasonCounts, `reasonCounts parity for q=${q}`).toEqual(
        offlineFull.reasonCounts,
      );
    }

    // Unsupported is: token throws 400 error in SQLite and reports identical errorMessage offline
    expect(() =>
      listRecoveryArticles({ reason: 'all', q: 'is:starred' }),
    ).toThrow('Unsupported is:starred filter');
    const offlineInvalid = projectOfflineRecovery(cachedCorpus, {
      reason: 'all',
      feedId: '',
      appliedQuery: 'is:starred',
    });
    expect(offlineInvalid.articles).toEqual([]);
    expect(offlineInvalid.errorMessage).toBe('Unsupported is:starred filter');

    // Punctuation-only query returns empty results on both online and offline recovery without error
    expect(listRecoveryArticles({ reason: 'all', q: '???' }).articles).toEqual(
      [],
    );
    const punctOffline = projectOfflineRecovery(cachedCorpus, {
      reason: 'all',
      feedId: '',
      appliedQuery: '???',
    });
    expect(punctOffline.articles).toEqual([]);
    expect(punctOffline.errorMessage).toBeUndefined();

    // 500-article server bulk restore + Undo preserves exact hide_reason classification across all 4 reasons
    const bulkIds: string[] = [];
    db.transaction(() => {
      for (let i = 1; i <= 500; i += 1) {
        const id = `bulk-500-${String(i).padStart(3, '0')}`;
        bulkIds.push(id);
        const ts = now - 50_000 - i * 10;
        const mod = i % 4;
        const isRejected = mod === 2;
        insertArticle.run(
          id,
          'feed-sys',
          `https://systems.example/${id}`,
          `Bulk Item ${id}`,
          'Bulk Author',
          '<p>Bulk summary</p>',
          null,
          '["Consensus"]',
          ts,
          ts,
          mod === 3 ? 1 : 0,
          0,
          isRejected ? 0 : 1,
          isRejected ? null : ts,
          isRejected ? 1 : 0,
          0,
          isRejected ? ts : null,
          now,
          now,
        );
        if (mod === 0) {
          insertInteraction.run(
            `int-${id}`,
            id,
            'hide',
            ts,
            '{"auto":true,"reason":"preference_model"}',
          );
        } else if (mod === 1) {
          insertInteraction.run(`int-${id}`, id, 'hide', ts, '{}');
        } else if (mod === 3) {
          insertInteraction.run(
            `int-${id}`,
            id,
            'hide',
            ts,
            '{"auto":true,"reason":"hide_on_open"}',
          );
        }
      }
    })();

    const beforeBulk = listRecoveryArticles({ reason: 'all', limit: 1 });
    expect(beforeBulk.reasonCounts).toEqual({
      actionable: 378, // 3 seeded + 375 bulk actionable
      all: 504, // 4 seeded + 500 bulk
      preference_model: 126, // 1 seeded + 125 bulk
      manual_hide: 126, // 1 seeded + 125 bulk
      rejected: 126, // 1 seeded + 125 bulk
      hide_on_open: 126, // 1 seeded + 125 bulk
    });

    const bulkRestoreResult = applyArticleState({
      articleIds: bulkIds,
      action: 'restore',
    });
    expect(bulkRestoreResult.changes).toHaveLength(500);
    expect(bulkRestoreResult.changes.every((c) => c.changed)).toBe(true);
    expect(
      listRecoveryArticles({ reason: 'all', limit: 1 }).reasonCounts?.all,
    ).toBe(4);

    const bulkUndoResult = undoArticleState(bulkRestoreResult.operationId);
    expect(bulkUndoResult.restoredArticleIds).toHaveLength(500);
    expect(bulkUndoResult.conflicts).toEqual([]);
    expect(
      listRecoveryArticles({ reason: 'all', limit: 1 }).reasonCounts,
    ).toEqual(beforeBulk.reasonCounts);
  });

  it('replays offline save, read, hide, and restore with HTTP 200 after SSR opens and preference_model auto-hides', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState } =
      await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const { applyPreferenceModelToArticle } = await import('./preferences');
    const { OFFLINE_PROTOCOL_HEADER, OFFLINE_PROTOCOL_VERSION } =
      await import('#lib/server/auth/csrf.ts');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');
    const db = getDb();
    const baseTime = Date.now();
    const queuedAt = baseTime - 60_000;

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const postOffline = (
      articleId: string,
      type: 'save' | 'read' | 'hide' | 'restore',
      idempotencyKey: string,
      at = queuedAt,
    ) =>
      postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-offline-idempotency-key': idempotencyKey,
            [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
          },
          body: JSON.stringify({
            articleId,
            type,
            queuedAt: at,
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);

    // 1. SSR open (both normal and hide_on_open, plus trigger backfill) does not block save/read/hide/restore
    for (const hideOnOpen of ['false', 'true'] as const) {
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', ?, ?)",
      ).run(hideOnOpen, baseTime);

      for (const action of ['save', 'read', 'hide', 'restore'] as const) {
        const id = `open-${hideOnOpen}-${action}`;
        insertArticle.run(
          id,
          'feed-state',
          `https://example.com/${id}`,
          `Open ${hideOnOpen} ${action}`,
          'Regular Author',
          queuedAt - 1_000,
          queuedAt - 1_000,
          queuedAt - 1_000,
        );
        if (action === 'save') {
          // Verify SQLite compatibility trigger backfill during open also does not cause a false 409
          db.prepare(
            'UPDATE articles SET saved = 1, saved_at = NULL WHERE id = ?',
          ).run(id);
          db.prepare('UPDATE articles SET saved_at = NULL WHERE id = ?').run(
            id,
          );
        }

        // SSR open occurs after queuedAt
        recordInteraction(id, 'open');

        const res = await postOffline(id, action, `key-${id}`);
        expect(res.status).toBe(200);
      }

      expect(getArticleState(`open-${hideOnOpen}-save`)?.saved).toBe(true);
      expect(getArticleState(`open-${hideOnOpen}-read`)?.read).toBe(true);
      expect(getArticleState(`open-${hideOnOpen}-hide`)?.hidden).toBe(true);
      expect(getArticleState(`open-${hideOnOpen}-restore`)?.hidden).toBe(false);
    }

    // 2. preference_model auto-hide occurring after queuedAt does not block save/read/hide/restore
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-noisy',
      'https://noisy.example.com/feed.xml',
      'Noisy Feed',
      'marketing',
      baseTime,
      baseTime,
    );
    const insertCategorized = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, categories, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 0; i < 5; i += 1) {
      const seedId = `noisy-seed-${i}`;
      insertCategorized.run(
        seedId,
        'feed-noisy',
        `https://noisy.example.com/${seedId}`,
        `Sponsored Clickbait Roundup Webinar ${i}`,
        'Noisy Auto Author',
        '["clickbait","sponsored","webinar"]',
        queuedAt - 5_000,
        queuedAt - 5_000,
        queuedAt - 5_000,
      );
      applyArticleState({ articleIds: [seedId], action: 'reject' });
    }

    for (const action of ['save', 'read', 'hide', 'restore'] as const) {
      const id = `auto-hide-${action}`;
      insertCategorized.run(
        id,
        'feed-noisy',
        `https://noisy.example.com/${id}`,
        `Sponsored Clickbait Roundup Webinar ${action}`,
        'Noisy Auto Author',
        '["clickbait","sponsored","webinar"]',
        queuedAt - 1_000,
        queuedAt - 1_000,
        queuedAt - 1_000,
      );

      // Automatic preference_model hide runs after queuedAt
      applyPreferenceModelToArticle(id);
      expect(getArticleState(id)?.hidden).toBe(true);

      const res = await postOffline(id, action, `key-${id}`);
      expect(res.status).toBe(200);
    }

    expect(getArticleState('auto-hide-save')?.saved).toBe(true);
    expect(getArticleState('auto-hide-read')?.read).toBe(true);
    expect(getArticleState('auto-hide-hide')?.hidden).toBe(true);
    expect(getArticleState('auto-hide-restore')?.hidden).toBe(false);
  });

  it('rejects offline actions with HTTP 409 when an explicit online mutation occurred after queuedAt', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const { clearFeedArticles } = await import('./feed-management');
    const { OFFLINE_PROTOCOL_HEADER, OFFLINE_PROTOCOL_VERSION } =
      await import('#lib/server/auth/csrf.ts');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');
    const db = getDb();
    const now = Date.now();
    const staleQueuedAt = now - 30_000;

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    const postStaleOffline = (articleId: string, type: string, key: string) =>
      postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-offline-idempotency-key': key,
            [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
          },
          body: JSON.stringify({
            articleId,
            type,
            queuedAt: staleQueuedAt,
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);

    // 1. Explicit applyArticleState online mutation in same domain rejects with 409, orthogonal domain succeeds with 200
    applyArticleState({ articleIds: ['state-a'], action: 'read' });
    expect(
      (await postStaleOffline('state-a', 'unread', 'conflict-state-a')).status,
    ).toBe(409);
    expect(
      (await postStaleOffline('state-a', 'save', 'orthogonal-state-a')).status,
    ).toBe(200);

    // 2. Explicit online undoArticleState mutation rejects same-domain hide/restore with 409
    insertArticle.run(
      'explicit-undo',
      'feed-state',
      'https://example.com/explicit-undo',
      'Explicit Undo',
      staleQueuedAt - 5_000,
      staleQueuedAt - 5_000,
      staleQueuedAt - 5_000,
    );
    const initial = applyArticleState({
      articleIds: ['explicit-undo'],
      action: 'hide',
      queuedAt: staleQueuedAt - 1_000,
    });
    // Backdate initial history before staleQueuedAt so only undo is newer
    db.prepare(
      'UPDATE article_state_history SET created_at = ? WHERE operation_id = ?',
    ).run(staleQueuedAt - 1_000, initial.operationId);
    db.prepare(
      'UPDATE user_interactions SET timestamp = ? WHERE article_id = ?',
    ).run(staleQueuedAt - 1_000, 'explicit-undo');
    undoArticleState({ operationId: initial.operationId });
    expect(
      (await postStaleOffline('explicit-undo', 'hide', 'conflict-undo-hide'))
        .status,
    ).toBe(409);
    expect(
      (
        await postStaleOffline(
          'explicit-undo',
          'restore',
          'conflict-undo-restore',
        )
      ).status,
    ).toBe(409);

    // 3. Explicit recordInteraction (non-open, non-auto) online mutation rejects same-domain feedback with 409
    recordInteraction('state-b', 'thumbs_up');
    expect(
      (await postStaleOffline('state-b', 'thumbs_down', 'conflict-state-b'))
        .status,
    ).toBe(409);

    // 4. Explicit clearFeedArticles online mutation rejects save/hide/read domains with 409 while allowing orthogonal thumbs_up
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-clear-guard',
      'https://example.com/clear-guard.xml',
      'Clear Guard',
      now,
      now,
    );
    insertArticle.run(
      'cleared-guard-article',
      'feed-clear-guard',
      'https://example.com/cleared-guard',
      'Cleared Guard',
      staleQueuedAt - 5_000,
      staleQueuedAt - 5_000,
      staleQueuedAt - 5_000,
    );
    clearFeedArticles('feed-clear-guard');
    expect(
      (
        await postStaleOffline(
          'cleared-guard-article',
          'save',
          'conflict-cleared-save',
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await postStaleOffline(
          'cleared-guard-article',
          'hide',
          'conflict-cleared-hide',
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await postStaleOffline(
          'cleared-guard-article',
          'unread',
          'conflict-cleared-unread',
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await postStaleOffline(
          'cleared-guard-article',
          'thumbs_up',
          'orthogonal-cleared-thumbs-up',
        )
      ).status,
    ).toBe(200);
  });

  it('replays offline feedback with HTTP 200 after applyPreferenceModelToArticle, open, and orthogonal updates while keeping same-domain HTTP 409 guards and independent undo', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getArticleState, undoArticleState } =
      await import('./article-state');
    const {
      applyPreferenceModelToArticle,
      hasExplicitHide,
      updatePreferenceMemoryFromInteraction,
    } = await import('./preferences');
    const { recordInteraction } = await import('./interactions');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');
    const { OFFLINE_PROTOCOL_HEADER, OFFLINE_PROTOCOL_VERSION } =
      await import('#lib/server/auth/csrf.ts');

    const db = getDb();
    const offlineActions = [
      'save',
      'thumbs_up',
      'boost',
      'thumbs_down',
      'hide',
      'restore',
    ] as const;

    const replayOffline = (
      articleId: string,
      type: string,
      queuedAt: number,
      keySuffix: string,
    ) =>
      postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-offline-idempotency-key': `key-${keySuffix}`,
            'x-offline-queued-at': String(queuedAt),
            [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
          },
          body: JSON.stringify({ articleId, type, queuedAt }),
        }),
        locals: { sessionId: 'sess' },
      } as never);

    const seedNow = Date.now();
    const insertTestArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, categories, author, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-state', ?, ?, 'Obituary remembrance article', '["Obituaries"]', ?, ?, ?, ?)`,
    );

    // Train preference memory so applyPreferenceModelToArticle auto-hides matching articles
    // even after earlier positive offline replays (save, thumbs_up, boost) run reconciliation
    insertTestArticle.run(
      'auto-hide-train',
      'https://example.com/auto-hide-train',
      'Obituary: Notable Figure Dies',
      'Disliked Author',
      seedNow,
      seedNow,
      seedNow,
    );
    for (let i = 0; i < 6; i += 1) {
      updatePreferenceMemoryFromInteraction('auto-hide-train', 'thumbs_down');
    }

    // 1. Offline replays succeed (HTTP 200) after applyPreferenceModelToArticle auto-hide
    const autoQueuedAt = Date.now() - 10_000;
    for (const type of offlineActions) {
      const id = `auto-hide-${type}`;
      insertTestArticle.run(
        id,
        `https://example.com/${id}`,
        `Obituary: Auto Hide ${type}`,
        'Disliked Author',
        seedNow,
        seedNow,
        seedNow,
      );
      applyPreferenceModelToArticle(id);
      expect(getArticleState(id)?.hidden).toBe(true);
      expect(hasExplicitHide(id)).toBe(false);
    }

    for (const type of offlineActions) {
      const id = `auto-hide-${type}`;
      const res = await replayOffline(id, type, autoQueuedAt, `auto-${type}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { operationId: string };

      if (type === 'hide') {
        // Explicit offline hide over auto-hide preserves independent undo
        expect(hasExplicitHide(id)).toBe(true);
        const undone = undoArticleState({ operationId: body.operationId });
        expect(undone.restoredArticleIds).toEqual([id]);
        expect(getArticleState(id)?.hidden).toBe(true);
        expect(hasExplicitHide(id)).toBe(false);
      }
    }
    expect(getArticleState('auto-hide-save')?.saved).toBe(true);
    expect(getArticleState('auto-hide-thumbs_up')?.thumbsUp).toBe(true);
    expect(getArticleState('auto-hide-boost')).toMatchObject({
      thumbsUp: true,
      hidden: false,
    });
    expect(getArticleState('auto-hide-thumbs_down')).toMatchObject({
      thumbsDown: true,
      rejected: true,
      hidden: true,
    });
    expect(getArticleState('auto-hide-restore')?.hidden).toBe(false);

    // Verify user_preference_memory has not yet learned from Open Author
    const learnedSave = db
      .prepare(
        "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:open_author'",
      )
      .get();
    expect(learnedSave).toBeUndefined();

    // 2. Offline replays succeed (HTTP 200) after open (with hide_on_open enabled and disabled)
    for (const hideOnOpen of ['false', 'true'] as const) {
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', ?, ?)",
      ).run(hideOnOpen, Date.now());

      for (const type of [...offlineActions, 'unread', 'read'] as const) {
        const id = `open-${hideOnOpen}-${type}`;
        const queuedAt = Date.now() - 10_000;
        insertTestArticle.run(
          id,
          `https://example.com/${id}`,
          `Open ${hideOnOpen} ${type}`,
          'Open Author',
          seedNow,
          seedNow,
          seedNow,
        );
        recordInteraction(id, 'open');
        const res = await replayOffline(
          id,
          type,
          queuedAt,
          `open-${hideOnOpen}-${type}`,
        );
        expect(res.status).toBe(200);
      }
    }
    const openAuthorPref = db
      .prepare(
        "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:open_author'",
      )
      .get() as { evidence_count: number } | undefined;
    expect(openAuthorPref?.evidence_count).toBeGreaterThan(0);

    // 3. Offline replays succeed (HTTP 200) after orthogonal explicit server updates and unrelated column updates
    const orthogonalCases: Array<{
      id: string;
      serverSetup: (id: string) => void;
      offlineType: (typeof offlineActions)[number];
    }> = [
      {
        id: 'orth-read-save',
        serverSetup: (id) => recordInteraction(id, 'read'),
        offlineType: 'save',
      },
      {
        id: 'orth-save-thumbs_up',
        serverSetup: (id) => recordInteraction(id, 'save'),
        offlineType: 'thumbs_up',
      },
      {
        id: 'orth-save-boost',
        serverSetup: (id) => recordInteraction(id, 'save'),
        offlineType: 'boost',
      },
      {
        id: 'orth-read-thumbs_down',
        serverSetup: (id) => recordInteraction(id, 'read'),
        offlineType: 'thumbs_down',
      },
      {
        id: 'orth-save-hide',
        serverSetup: (id) => {
          recordInteraction(id, 'save');
          recordInteraction(id, 'unsave');
        },
        offlineType: 'hide',
      },
      {
        id: 'orth-thumbs_up-restore',
        serverSetup: (id) => {
          applyPreferenceModelToArticle(id);
          recordInteraction(id, 'thumbs_up');
          db.prepare(
            'UPDATE articles SET heuristic_score = 88, updated_at = ? WHERE id = ?',
          ).run(Date.now() + 5_000, id);
        },
        offlineType: 'restore',
      },
    ];

    for (const testCase of orthogonalCases) {
      const queuedAt = Date.now() - 10_000;
      insertTestArticle.run(
        testCase.id,
        `https://example.com/${testCase.id}`,
        testCase.id,
        'Disliked Author',
        seedNow,
        seedNow,
        seedNow,
      );
      testCase.serverSetup(testCase.id);
      const res = await replayOffline(
        testCase.id,
        testCase.offlineType,
        queuedAt,
        testCase.id,
      );
      expect(res.status).toBe(200);
    }

    // 4. Same-domain explicit server mutations still reject stale offline replays with HTTP 409
    const conflictCases: Array<{
      id: string;
      serverAction: () => void;
      offlineType: string;
    }> = [
      {
        id: 'conf-save',
        serverAction: () => recordInteraction('conf-save', 'unsave'),
        offlineType: 'save',
      },
      {
        id: 'conf-read',
        serverAction: () => recordInteraction('conf-read', 'read'),
        offlineType: 'unread',
      },
      {
        id: 'conf-hide-restore',
        serverAction: () => recordInteraction('conf-hide-restore', 'hide'),
        offlineType: 'restore',
      },
      {
        id: 'conf-like-dislike',
        serverAction: () => recordInteraction('conf-like-dislike', 'thumbs_up'),
        offlineType: 'thumbs_down',
      },
      {
        id: 'conf-dislike-like',
        serverAction: () =>
          recordInteraction('conf-dislike-like', 'thumbs_down'),
        offlineType: 'thumbs_up',
      },
      {
        id: 'conf-hide-boost',
        serverAction: () => recordInteraction('conf-hide-boost', 'hide'),
        offlineType: 'boost',
      },
    ];

    for (const conflictCase of conflictCases) {
      const queuedAt = Date.now() - 10_000;
      insertTestArticle.run(
        conflictCase.id,
        `https://example.com/${conflictCase.id}`,
        conflictCase.id,
        'Conflict Author',
        seedNow,
        seedNow,
        seedNow,
      );
      if (conflictCase.id === 'conf-save') {
        db.prepare('UPDATE articles SET saved = 1 WHERE id = ?').run(
          conflictCase.id,
        );
      }
      conflictCase.serverAction();
      const res = await replayOffline(
        conflictCase.id,
        conflictCase.offlineType,
        queuedAt,
        conflictCase.id,
      );
      expect(res.status).toBe(409);
    }
  }, 15_000);
  it('clears pure hide_on_open hides on unread and state_change read:false, supports undo without negative preference deltas, and preserves manual/model/rejected hides', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      applyArticleState,
      getArticleState,
      listRecoveryArticles,
      undoArticleState,
    } = await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);
    db.prepare(
      "UPDATE articles SET author = 'Ada Reader' WHERE id = 'state-a'",
    ).run();

    // Open state-a so it is marked read=1 and hidden=1 via hide_on_open
    recordInteraction('state-a', 'open');
    expect(getArticleState('state-a')).toMatchObject({
      read: true,
      hidden: true,
    });
    // Default recovery view ('actionable') continues to exclude pure hide_on_open items
    expect(
      listRecoveryArticles({ reason: 'actionable' }).articles.map((a) => a.id),
    ).not.toContain('state-a');

    // Marking unread clears pure hide_on_open in a single action
    const unreadMutation = applyArticleState({
      articleIds: ['state-a'],
      action: 'unread',
    });
    expect(unreadMutation.changes[0]?.after).toMatchObject({
      read: false,
      hidden: false,
    });
    expect(getArticleState('state-a')).toMatchObject({
      read: false,
      hidden: false,
    });

    // Undoing that unread restores read=true, hidden=true and pure hide_on_open reason without negative preference memory
    const undone = undoArticleState({
      operationId: unreadMutation.operationId,
    });
    expect(undone.restoredArticleIds).toEqual(['state-a']);
    expect(getArticleState('state-a')).toMatchObject({
      read: true,
      hidden: true,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_preference_memory WHERE polarity = 'negative'",
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(
      listRecoveryArticles({ reason: 'hide_on_open' }).articles.map(
        (a) => a.id,
      ),
    ).toContain('state-a');

    // Quoted NOT inside negated phrase in listRecoveryArticles stays valid FTS
    expect(() =>
      listRecoveryArticles({ reason: 'hide_on_open', q: '-"do NOT merge"' }),
    ).not.toThrow();

    // state_change { read: false } also clears pure hide_on_open
    const stateChangeUnread = applyArticleState(['state-a'], { read: false });
    expect(stateChangeUnread.changes[0]?.after).toMatchObject({
      read: false,
      hidden: false,
    });

    // Opened-then-manually-hidden story preserves hidden = true on unread
    recordInteraction('state-b', 'open');
    applyArticleState({ articleIds: ['state-b'], action: 'hide' });
    const manualUnread = applyArticleState({
      articleIds: ['state-b'],
      action: 'unread',
    });
    expect(manualUnread.changes[0]?.after).toMatchObject({
      read: false,
      hidden: true,
    });
  });
});
