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

    const openPage2 = listRecoveryArticles({
      reason: 'hide_on_open',
      limit: 50,
      cursor: openPage1.nextCursor!,
    });
    expect(openPage2.articles).toHaveLength(5);
    expect(openPage2.nextCursor).toBeNull();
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
        `http://localhost/api/article-state/recovery?reason=all&q=neutrino&limit=5&cursor=${encodeURIComponent(searchPage1.nextCursor!)}`,
      ),
      locals: { sessionId: 'sess' },
    } as never);
    const searchPage2 = (await searchPage2Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(searchPage2.articles.map((a) => a.id)).toEqual([
      'rec-author-content',
      'rec-open',
    ]);
    expect(searchPage2.nextCursor).toBeNull();

    // Search matches author, summary, feed_title, and category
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
    }

    // Invalid reason returns 400
    const badReason = await getStateRecovery({
      url: new URL('http://localhost/api/article-state/recovery?reason=bogus'),
      locals: { sessionId: 'sess' },
    } as never);
    expect(badReason.status).toBe(400);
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
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pm-model-filter',
      'negative_filter:obituary',
      'negative_filter',
      'negative',
      1.0,
      4.0,
      4,
      now,
      '',
      now,
    );
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pm-model-content',
      'content_type:obituary',
      'content_type',
      'negative',
      1.0,
      4.0,
      4,
      now,
      '',
      now,
    );
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pm-model-author',
      'author:model author',
      'author',
      'negative',
      1.0,
      4.0,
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
    ).toBe(500);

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

  it('clears sibling and visible jev_score across positive actions, reversals, patches, and undo while keeping no-op revisions idle', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-vis', 'https://vis.example.com/rss', 'Visible Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, jev_score, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('vis-item', 'feed-vis', 'https://vis.example.com/1', 'Go 1.24', 0.81, 50, 74, ?, ?, ?)`,
    ).run(now - 90 * 86400000, now, now);

    const resetScores = () => {
      db.prepare('DELETE FROM ranking_refresh_queue').run();
      db.prepare(
        "UPDATE articles SET jev_score = 0.88, combined_score = 76 WHERE id IN ('state-a', 'state-b', 'vis-item')",
      ).run();
    };

    // 1. Positive action (save) clears state-a, sibling state-b, and visible vis-item
    resetScores();
    const r0 = getRankingFeedbackRevision();
    const saved = applyArticleState({
      articleIds: ['state-a'],
      action: 'save',
      visibleArticleIds: ['vis-item'],
    });
    expect(getRankingFeedbackRevision()).toBe(r0 + 1);
    for (const id of ['state-a', 'state-b', 'vis-item']) {
      expect(
        db
          .prepare(
            'SELECT jev_score, combined_score FROM articles WHERE id = ?',
          )
          .get(id),
      ).toEqual({ jev_score: null, combined_score: null });
    }

    // No-op repeat does not advance revision
    const rAfterSave = getRankingFeedbackRevision();
    applyArticleState({ articleIds: ['state-a'], action: 'save' });
    expect(getRankingFeedbackRevision()).toBe(rAfterSave);

    // 2. Reversal (unsave) clears cohort and advances revision
    resetScores();
    applyArticleState({
      articleIds: ['state-a'],
      action: 'unsave',
      visibleArticleIds: ['vis-item'],
    });
    expect(getRankingFeedbackRevision()).toBe(rAfterSave + 1);
    expect(
      db.prepare('SELECT jev_score FROM articles WHERE id = ?').get('state-b'),
    ).toEqual({ jev_score: null });

    // 3. Explicit state_change patch (saved: false) refreshes cohort, while implicit read patch refreshes only target
    applyArticleState({ articleIds: ['state-a'], action: 'save' });
    applyArticleState({ articleIds: ['state-a'], action: 'read' });
    resetScores();
    const rBeforeReadPatch = getRankingFeedbackRevision();
    const readPatched = applyArticleState(
      ['state-a'],
      { read: false },
      { visibleArticleIds: ['vis-item'] },
    );
    expect(getRankingFeedbackRevision()).toBe(rBeforeReadPatch + 1);
    expect(
      db.prepare('SELECT jev_score FROM articles WHERE id = ?').get('state-a'),
    ).toEqual({ jev_score: null });
    expect(
      db.prepare('SELECT jev_score FROM articles WHERE id = ?').get('state-b'),
    ).toEqual({ jev_score: 0.88 });
    expect(
      db.prepare('SELECT jev_score FROM articles WHERE id = ?').get('vis-item'),
    ).toEqual({ jev_score: 0.88 });

    resetScores();
    const rBeforeUndoReadPatch = getRankingFeedbackRevision();
    undoArticleState({
      operationId: readPatched.operationId,
      visibleArticleIds: ['vis-item'],
    });
    expect(getRankingFeedbackRevision()).toBe(rBeforeUndoReadPatch + 1);
    expect(
      db.prepare('SELECT jev_score FROM articles WHERE id = ?').get('state-b'),
    ).toEqual({ jev_score: 0.88 });

    resetScores();
    const rBeforePatch = getRankingFeedbackRevision();
    const patched = applyArticleState(
      ['state-a'],
      { saved: false },
      { visibleArticleIds: ['vis-item'] },
    );
    expect(getRankingFeedbackRevision()).toBe(rBeforePatch + 1);
    expect(
      db.prepare('SELECT jev_score FROM articles WHERE id = ?').get('vis-item'),
    ).toEqual({ jev_score: null });

    // 4. undoArticleState of explicit preference change clears cohort and advances revision
    resetScores();
    const rBeforeUndo = getRankingFeedbackRevision();
    undoArticleState({
      operationId: patched.operationId,
      visibleArticleIds: ['vis-item'],
    });
    expect(getRankingFeedbackRevision()).toBe(rBeforeUndo + 1);
    expect(
      db.prepare('SELECT jev_score FROM articles WHERE id = ?').get('state-b'),
    ).toEqual({ jev_score: null });
    expect(saved.operationId).toBeTruthy();
  });

  it('retracts preference_model auto-hide on restore/unhide/unreject/boost, avoids negative deltas on undo, and unhides siblings when undoing rejections', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, listRecoveryArticles, undoArticleState } =
      await import('./article-state');
    const db = getDb();
    const now = Date.now();

    const insertObit = (id: string) => {
      db.prepare(
        `INSERT INTO articles
          (id, feed_id, url, title, summary, author, categories, hidden, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-state', ?, ?, 'Obituary notice.', 'Obit Writer', '["Obituaries"]', 0, ?, ?, ?)`,
      ).run(id, `https://example.com/${id}`, `Obituary: ${id}`, now, now, now);
    };

    insertObit('obit-1');
    insertObit('obit-2');
    insertObit('obit-3');
    insertObit('obit-sibling');

    applyArticleState({ articleIds: ['obit-1'], action: 'reject' });
    applyArticleState({ articleIds: ['obit-2'], action: 'reject' });
    const thirdReject = applyArticleState({
      articleIds: ['obit-3'],
      action: 'reject',
    });

    // obit-sibling was auto-hidden by preference_model once negative evidence >= 2.5 (3 rejections)
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('obit-sibling'),
    ).toEqual({ hidden: 1 });
    expect(
      listRecoveryArticles({ reason: 'preference_model' }).articles.map(
        (a) => a.id,
      ),
    ).toContain('obit-sibling');

    // Undoing the third rejection drops negative evidence to 2 (< 2.5) and auto-unhides obit-sibling
    undoArticleState({ operationId: thirdReject.operationId });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('obit-sibling'),
    ).toEqual({ hidden: 0 });

    // Re-reject obit-3 so obit-sibling is auto-hidden again, then explicitly restore obit-sibling
    applyArticleState({ articleIds: ['obit-3'], action: 'reject' });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('obit-sibling'),
    ).toEqual({ hidden: 1 });

    const beforeNeg = db
      .prepare(
        "SELECT raw_mass, evidence_count FROM user_preference_memory WHERE label = 'negative_filter:obituary' AND polarity = 'negative'",
      )
      .get() as { raw_mass: number; evidence_count: number };

    const restoredOp = applyArticleState({
      articleIds: ['obit-sibling'],
      action: 'restore',
    });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('obit-sibling'),
    ).toEqual({ hidden: 0 });

    // Undoing restore re-enables the preference_model auto-hide row without adding extra negative preference mass
    undoArticleState({ operationId: restoredOp.operationId });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('obit-sibling'),
    ).toEqual({ hidden: 1 });
    expect(
      listRecoveryArticles({ reason: 'preference_model' }).articles.map(
        (a) => a.id,
      ),
    ).toContain('obit-sibling');
    const afterNeg = db
      .prepare(
        "SELECT raw_mass, evidence_count FROM user_preference_memory WHERE label = 'negative_filter:obituary' AND polarity = 'negative'",
      )
      .get() as { raw_mass: number; evidence_count: number };
    expect(afterNeg.evidence_count).toBe(beforeNeg.evidence_count);
    expect(afterNeg.raw_mass).toBeCloseTo(beforeNeg.raw_mass, 5);
  });

  it('rolls back hide_on_open on single and batched unread while preserving manual_hide, preference_model, and rejected items', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    for (const id of ['u-open', 'u-manual', 'u-model', 'u-rejected']) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, author, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-state', ?, ?, 'Batch Unread Author', ?, ?, ?)`,
      ).run(
        id,
        `https://example.com/${id}`,
        `Unread Story ${id}`,
        now,
        now,
        now,
      );
    }

    // u-open: opened under hide_on_open=true -> read=1, hidden=1 (hide_on_open)
    recordInteraction('u-open', 'open');
    expect(getArticleState('u-open')).toMatchObject({
      read: true,
      hidden: true,
    });

    // u-manual: explicitly hidden and read
    applyArticleState({ articleIds: ['u-manual'], action: 'read' });
    applyArticleState({ articleIds: ['u-manual'], action: 'hide' });

    // u-rejected: read + rejected
    applyArticleState({ articleIds: ['u-rejected'], action: 'read' });
    applyArticleState({ articleIds: ['u-rejected'], action: 'reject' });

    // u-model: read + preference_model hidden (seeded after sibling setup with distinct author)
    db.prepare(
      "UPDATE articles SET author = 'Model Filtered Author' WHERE id = 'u-model'",
    ).run();
    applyArticleState({ articleIds: ['u-model'], action: 'read' });
    db.prepare(
      "UPDATE articles SET hidden = 1, hidden_at = ? WHERE id = 'u-model'",
    ).run(now);
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'i-u-model',
      'u-model',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );

    const unreadOp = applyArticleState({
      articleIds: ['u-open', 'u-manual', 'u-model', 'u-rejected'],
      action: 'unread',
    });

    expect(getArticleState('u-open')).toMatchObject({
      read: false,
      hidden: false,
    });
    expect(getArticleState('u-manual')).toMatchObject({
      read: false,
      hidden: true,
    });
    expect(getArticleState('u-model')).toMatchObject({
      read: false,
      hidden: true,
    });
    expect(getArticleState('u-rejected')).toMatchObject({
      read: false,
      hidden: true,
      rejected: true,
    });

    // Undoing unread restores u-open's read=true, hidden=true and its open learning
    undoArticleState({ operationId: unreadOp.operationId });
    expect(getArticleState('u-open')).toMatchObject({
      read: true,
      hidden: true,
    });
  });

  it('persists boost upgrades from thumbs_up, keeps boosted on repeat thumbs_up, restores age-decayed preferences on undo, and handles legacy history', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');
    const db = getDb();
    const now = Date.now();
    const fortyFiveDaysMs = 45 * 24 * 60 * 60 * 1000;

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, author, fetched_at, created_at, updated_at)
       VALUES ('boost-up', 'feed-state', 'https://example.com/boost-up', 'Compiler Design Guide', 'Grace Hopper', ?, ?, ?)`,
    ).run(now, now, now);

    // Initial thumbs_up sets thumbsUp=true, boosted=false (delta 0.24 * 0.65 = 0.156)
    applyArticleState({ articleIds: ['boost-up'], action: 'thumbs_up' });
    expect(getArticleState('boost-up')).toMatchObject({
      thumbsUp: true,
      boosted: false,
    });
    const afterLike = db
      .prepare(
        "SELECT raw_mass, evidence_count FROM user_preference_memory WHERE label = 'author:grace_hopper' AND polarity = 'positive'",
      )
      .get() as { raw_mass: number; evidence_count: number };
    expect(afterLike.evidence_count).toBe(1);
    expect(afterLike.raw_mass).toBeCloseTo(0.24 * 0.65, 5);

    // Aging the initial thumbs_up by 45 days (1 half-life = 0.5x) before upgrading to boost
    const agedTs = now - fortyFiveDaysMs;
    db.prepare(
      "UPDATE user_preference_memory SET last_reinforced = ? WHERE label = 'author:grace_hopper'",
    ).run(agedTs);
    db.prepare(
      "UPDATE user_interactions SET timestamp = ? WHERE article_id = 'boost-up' AND interaction_type = 'thumbs_up'",
    ).run(agedTs);

    // Upgrading thumbs_up -> boost reverses the decayed thumbs_up delta and applies full boost (0.45 * 0.65 = 0.2925)
    const boostOp = applyArticleState({
      articleIds: ['boost-up'],
      action: 'boost',
    });
    expect(boostOp.changes[0].changed).toBe(true);
    expect(getArticleState('boost-up')).toMatchObject({
      thumbsUp: true,
      boosted: true,
    });
    const afterBoost = db
      .prepare(
        "SELECT raw_mass, evidence_count FROM user_preference_memory WHERE label = 'author:grace_hopper' AND polarity = 'positive'",
      )
      .get() as { raw_mass: number; evidence_count: number };
    expect(afterBoost.evidence_count).toBe(1);
    expect(afterBoost.raw_mass).toBeCloseTo(0.45 * 0.65, 5);

    // Repeat thumbs_up on an already-boosted article is a no-op and preserves boosted=true
    const repeatLike = applyArticleState({
      articleIds: ['boost-up'],
      action: 'thumbs_up',
    });
    expect(repeatLike.changes[0].changed).toBe(false);
    expect(getArticleState('boost-up')).toMatchObject({
      thumbsUp: true,
      boosted: true,
    });

    // Undoing boost restores thumbsUp=true, boosted=false AND restores the 45-day decayed thumbs_up contribution (0.5 * 0.156 = 0.078)
    undoArticleState({ operationId: boostOp.operationId });
    expect(getArticleState('boost-up')).toMatchObject({
      thumbsUp: true,
      boosted: false,
    });
    const afterUndoBoost = db
      .prepare(
        "SELECT raw_mass, evidence_count FROM user_preference_memory WHERE label = 'author:grace_hopper' AND polarity = 'positive'",
      )
      .get() as { raw_mass: number; evidence_count: number };
    expect(afterUndoBoost.evidence_count).toBe(1);
    expect(afterUndoBoost.raw_mass).toBeCloseTo(0.5 * 0.24 * 0.65, 4);

    // Legacy pre-migration-15 article_state_history rows without boosted default cleanly to boosted=false on undo
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, saved, state_version, fetched_at, created_at, updated_at)
       VALUES ('legacy-hist', 'feed-state', 'https://example.com/legacy-hist', 'Legacy History Item', 1, 1, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_state_history
         (id, operation_id, idempotency_key, article_id, action, before_state, after_state, created_at)
       VALUES ('lh-1', 'legacy-op-1', 'legacy-ik-1', 'legacy-hist', 'save', ?, ?, ?)`,
    ).run(
      JSON.stringify({
        read: false,
        readAt: null,
        saved: false,
        savedAt: null,
        hidden: false,
        hiddenAt: null,
        thumbsUp: false,
        thumbsDown: false,
        rejected: false,
        rejectedAt: null,
        stateVersion: 0,
      }),
      JSON.stringify({
        read: false,
        readAt: null,
        saved: true,
        savedAt: null,
        hidden: false,
        hiddenAt: null,
        thumbsUp: false,
        thumbsDown: false,
        rejected: false,
        rejectedAt: null,
        stateVersion: 1,
      }),
      now,
    );
    const legacyUndo = undoArticleState({ operationId: 'legacy-op-1' });
    expect(legacyUndo.restoredArticleIds).toEqual(['legacy-hist']);
    expect(getArticleState('legacy-hist')).toMatchObject({
      saved: false,
      boosted: false,
    });
  });

  it('maintains consistent state, provenance, and preference mass across reversal and replay on all entry points', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getArticleState } = await import('./article-state');
    const { getArticleHideReason } = await import('./preferences');
    const { POST: postArticleState } =
      await import('../../routes/api/article-state/+server');
    const { POST: postUndoState } =
      await import('../../routes/api/article-state/undo/+server');
    const { OFFLINE_PROTOCOL_HEADER, OFFLINE_PROTOCOL_VERSION } =
      await import('#lib/server/auth/csrf.ts');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');
    const { POST: postSettings } =
      await import('../../routes/api/settings/+server');
    const { load: loadReaderArticle } =
      await import('../../routes/articles/[id]/+page.server');

    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, author, categories, state_version, fetched_at, created_at, updated_at)
       VALUES ('ep-article', 'feed-state', 'https://example.com/ep-article', 'Distributed Consensus Walkthrough', 'Barbara Liskov', '["distributed_systems"]', 0, ?, ?, ?)`,
    ).run(now, now, now);

    const readAuthorPref = (polarity: 'positive' | 'negative') =>
      db
        .prepare(
          'SELECT strength, raw_mass, evidence_count FROM user_preference_memory WHERE label = ? AND polarity = ?',
        )
        .get('author:barbara_liskov', polarity) as
        | { strength: number; raw_mass: number; evidence_count: number }
        | undefined;

    // 1. Reader SSR load (/articles/[id]) records open + hide_on_open, exposes hide_reason='hide_on_open'
    const loaded1 = (await loadReaderArticle({
      params: { id: 'ep-article' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/ep-article'),
    } as never)) as {
      article: {
        read: number;
        hidden: number;
        hide_reason: string | null;
        explicitly_hidden: boolean;
      };
    };
    expect(loaded1.article).toMatchObject({
      read: 1,
      hidden: 1,
      hide_reason: 'hide_on_open',
      explicitly_hidden: false,
    });
    expect(readAuthorPref('positive')?.evidence_count).toBe(1);

    // 2. POST /api/interactions online 'unread' rolls back hide_on_open + open learning
    const unreadRes = await postInteraction({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ articleId: 'ep-article', type: 'unread' }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(unreadRes.status).toBe(200);
    expect(getArticleState('ep-article')).toMatchObject({
      read: false,
      hidden: false,
    });
    expect(getArticleHideReason('ep-article')).toBeNull();
    expect(readAuthorPref('positive')?.evidence_count ?? 0).toBe(0);

    // 3. Re-opening via POST /api/interactions 'open' re-applies open learning once
    const reopenRes = await postInteraction({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ articleId: 'ep-article', type: 'open' }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(await reopenRes.json()).toEqual({
      success: true,
      read: true,
      hidden: true,
    });
    expect(readAuthorPref('positive')?.evidence_count).toBe(1);

    // 4. Offline outbox replay via POST /api/interactions with x-offline-idempotency-key + x-offline-protocol: v1
    const queuedAt = Date.now() + 50;
    const makeOfflineReq = (key: string, type: string, ts: number) =>
      postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-offline-idempotency-key': key,
            [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
            'x-offline-queued-at': String(ts),
          },
          body: JSON.stringify({
            articleId: 'ep-article',
            type,
            queuedAt: ts,
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);

    const offlineBoost1 = await makeOfflineReq(
      'mut-boost-1',
      'boost',
      queuedAt,
    );
    expect(offlineBoost1.status).toBe(200);
    const boostBody1 = (await offlineBoost1.json()) as {
      idempotent: boolean;
      operationId: string;
    };
    expect(boostBody1.idempotent).toBe(false);
    expect(getArticleState('ep-article')).toMatchObject({
      thumbsUp: true,
      boosted: true,
      hidden: false,
    });
    const massAfterBoost = readAuthorPref('positive')!;
    expect(massAfterBoost.evidence_count).toBe(2); // open + boost

    // Duplicate offline replay with same x-offline-idempotency-key is strictly idempotent
    const offlineBoostReplay = await makeOfflineReq(
      'mut-boost-1',
      'boost',
      queuedAt,
    );
    expect(offlineBoostReplay.status).toBe(200);
    expect((await offlineBoostReplay.json()).idempotent).toBe(true);
    expect(readAuthorPref('positive')?.raw_mass).toBeCloseTo(
      massAfterBoost.raw_mass,
      6,
    );

    // Undo offline mutation via POST /api/article-state/undo using idempotencyKey ('offline:mut-boost-1')
    const undoByKeyRes = await postUndoState({
      request: new Request('http://localhost/api/article-state/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: 'offline:mut-boost-1' }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(undoByKeyRes.status).toBe(200);
    expect(getArticleState('ep-article')).toMatchObject({
      thumbsUp: false,
      boosted: false,
      hidden: true,
    });
    expect(readAuthorPref('positive')?.evidence_count).toBe(1); // back to open only

    // Stale same-domain offline mutation queued BEFORE latest server mutation returns 409 conflict,
    // while orthogonal domain ('save') succeeds and can be undone cleanly
    const staleOfflineRes = await makeOfflineReq(
      'mut-stale-1',
      'thumbs_down',
      1000,
    );
    expect(staleOfflineRes.status).toBe(409);
    const orthOfflineSaveRes = await makeOfflineReq(
      'mut-orth-save-1',
      'save',
      1000,
    );
    expect(orthOfflineSaveRes.status).toBe(200);
    const undoOrthSaveRes = await postUndoState({
      request: new Request('http://localhost/api/article-state/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: 'offline:mut-orth-save-1' }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(undoOrthSaveRes.status).toBe(200);

    // Declarative POST /api/article-state { state: { boosted: true/false } } + idempotent replay
    const declBoostRes = await postArticleState({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'idempotency-key': 'decl-boost-1',
        },
        body: JSON.stringify({
          articleId: 'ep-article',
          state: { boosted: true },
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(declBoostRes.status).toBe(200);
    expect(getArticleState('ep-article')).toMatchObject({
      thumbsUp: true,
      boosted: true,
      hidden: false,
    });
    const declUnboostRes = await postArticleState({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleId: 'ep-article',
          state: { boosted: false },
          idempotencyKey: 'decl-unboost-1',
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(declUnboostRes.status).toBe(200);
    expect(getArticleState('ep-article')).toMatchObject({
      thumbsUp: false,
      boosted: false,
    });

    // 5. POST /api/article-state idempotent replay + undo by operationId + duplicate undo replay
    const stateRejectReq = () =>
      postArticleState({
        request: new Request('http://localhost/api/article-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            articleId: 'ep-article',
            action: 'reject',
            idempotencyKey: 'online-reject-1',
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);

    const rej1 = await stateRejectReq();
    const rej1Json = (await rej1.json()) as {
      operationId: string;
      idempotent: boolean;
    };
    expect(rej1Json.idempotent).toBe(false);
    const rejReplay = await stateRejectReq();
    expect(
      ((await rejReplay.json()) as { idempotent: boolean }).idempotent,
    ).toBe(true);
    expect(readAuthorPref('negative')?.evidence_count).toBe(1);

    // Restore via POST /api/article-state clears rejection and retracts negative delta
    const restoreRes = await postArticleState({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleId: 'ep-article',
          action: 'restore',
          idempotencyKey: 'online-restore-1',
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    const restoreJson = (await restoreRes.json()) as { operationId: string };
    expect(getArticleState('ep-article')).toMatchObject({
      hidden: false,
      rejected: false,
      thumbsDown: false,
    });
    expect(readAuthorPref('negative')?.evidence_count ?? 0).toBe(0);

    // Undo restore by operationId restores rejected state AND negative delta; second undo is alreadyUndone=true
    const undoRestore1 = await postUndoState({
      request: new Request('http://localhost/api/article-state/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId: restoreJson.operationId }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(
      ((await undoRestore1.json()) as { alreadyUndone: boolean }).alreadyUndone,
    ).toBe(false);
    expect(getArticleState('ep-article')).toMatchObject({
      hidden: true,
      rejected: true,
      thumbsDown: true,
    });
    expect(readAuthorPref('negative')?.evidence_count).toBe(1);

    const undoRestoreReplay = await postUndoState({
      request: new Request('http://localhost/api/article-state/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId: restoreJson.operationId }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(
      ((await undoRestoreReplay.json()) as { alreadyUndone: boolean })
        .alreadyUndone,
    ).toBe(true);
    expect(readAuthorPref('negative')?.evidence_count).toBe(1);

    // 6. Settings /settings/memory delete_pref_* -> restore_pref_* and reset_training -> restore_archived_training
    const negRow = db
      .prepare(
        "SELECT id FROM user_preference_memory WHERE label = 'author:barbara_liskov' AND polarity = 'negative'",
      )
      .get() as { id: string };
    const delPrefRes = await postSettings({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: `delete_pref_${negRow.id}`,
          value: 'true',
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(delPrefRes.status).toBe(200);
    expect(readAuthorPref('negative')).toBeUndefined();

    const restorePrefRes = await postSettings({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: `restore_pref_${negRow.id}`,
          value: 'true',
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(restorePrefRes.status).toBe(200);
    expect(readAuthorPref('negative')?.evidence_count).toBe(1);

    const resetRes = await postSettings({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'reset_training', value: 'true' }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(resetRes.status).toBe(200);
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM user_preference_memory').get(),
    ).toEqual({ n: 0 });

    const restoreAllRes = await postSettings({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'restore_archived_training',
          value: 'true',
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(restoreAllRes.status).toBe(200);
    expect(readAuthorPref('negative')?.evidence_count).toBe(1);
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
      expect(getArticleState(id)?.hidden).toBe(true);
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
});
