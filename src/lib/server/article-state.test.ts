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

  it('replays offline and failed-tab open actions idempotently with hide_on_open metadata, +0.03 positive preference delta, saved protection, and later overrides', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState, listRecoveryArticles } =
      await import('./article-state');
    const { POST: postInteractions } =
      await import('../../routes/api/interactions/+server');
    const { OFFLINE_PROTOCOL_HEADER, OFFLINE_PROTOCOL_VERSION } =
      await import('#lib/server/auth/csrf.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'UPDATE articles SET author = ?, categories = ? WHERE id = ?',
    ).run('Open Replay Author', '["systems"]', 'state-a');
    db.prepare(
      'UPDATE articles SET saved = 1, saved_at = ?, author = ? WHERE id = ?',
    ).run(now - 5_000, 'Saved Author', 'state-b');

    const queuedAt = now - 2_000;
    const replayHeaders = {
      'Content-Type': 'application/json',
      'x-offline-idempotency-key': 'tab-open-state-a',
      [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
    };

    // First replay through POST /api/interactions persists read = 1 and hidden = 1
    const firstRes = await postInteractions({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: replayHeaders,
        body: JSON.stringify({
          articleId: 'state-a',
          type: 'open',
          queuedAt,
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(firstRes.status).toBe(200);
    expect(getArticleState('state-a')).toMatchObject({
      read: true,
      hidden: true,
      saved: false,
    });

    // Duplicate replay with same idempotency key is a no-op and does not double-count deltas
    const duplicateRes = await postInteractions({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: replayHeaders,
        body: JSON.stringify({
          articleId: 'state-a',
          type: 'open',
          queuedAt,
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(duplicateRes.status).toBe(200);
    const duplicateJson = (await duplicateRes.json()) as {
      idempotent: boolean;
    };
    expect(duplicateJson.idempotent).toBe(true);

    // Records exact '{"auto":true,"reason":"hide_on_open"}' metadata and classifies as hide_on_open
    const hideInteractions = db
      .prepare(
        "SELECT metadata FROM user_interactions WHERE article_id = 'state-a' AND interaction_type = 'hide'",
      )
      .all() as Array<{ metadata: string }>;
    expect(hideInteractions).toEqual([
      { metadata: '{"auto":true,"reason":"hide_on_open"}' },
    ]);
    expect(listRecoveryArticles({ reason: 'all' }).reasonCounts).toMatchObject({
      actionable: 0,
      manual_hide: 0,
      hide_on_open: 1,
    });

    // Applies +0.03 positive open delta (0.03 * 1.1 = 0.033 for topic) on first open and zero negative hide deltas
    const prefRows = db
      .prepare(
        "SELECT label, polarity, strength, evidence_count FROM user_preference_memory WHERE label = 'topic:systems'",
      )
      .all() as Array<{
      label: string;
      polarity: string;
      strength: number;
      evidence_count: number;
    }>;
    expect(prefRows).toHaveLength(1);
    expect(prefRows[0]).toMatchObject({
      polarity: 'positive',
      evidence_count: 1,
    });
    expect(prefRows[0].strength).toBeCloseTo(0.03 * 1.1, 5);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_preference_memory WHERE polarity = 'negative'",
        )
        .get(),
    ).toEqual({ count: 0 });

    // Saved items (saved = 1) are protected from auto-hiding even when hide_on_open = 'true'
    applyArticleState({
      articleIds: ['state-b'],
      action: 'open',
      idempotencyKey: 'offline:open-saved-b',
      queuedAt: now - 1_500,
    });
    expect(getArticleState('state-b')).toMatchObject({
      read: true,
      saved: true,
      hidden: false,
    });

    // Later queued restore and unread actions override earlier queued open cleanly
    applyArticleState({
      articleIds: ['state-a'],
      action: 'restore',
      idempotencyKey: 'offline:restore-after-open-a',
      queuedAt: now - 1_000,
    });
    expect(getArticleState('state-a')).toMatchObject({
      read: true,
      hidden: false,
    });

    applyArticleState({
      articleIds: ['state-b'],
      action: 'unread',
      idempotencyKey: 'offline:unread-after-open-b',
      queuedAt: now - 900,
    });
    expect(getArticleState('state-b')).toMatchObject({
      read: false,
      saved: true,
      hidden: false,
    });

    // With hide_on_open = 'false', open marks read = 1 and keeps hidden = 0
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'false', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'state-open-visible',
      'feed-state',
      'https://example.com/open-visible',
      'Open Visible',
      now,
      now,
      now,
    );
    applyArticleState({
      articleIds: ['state-open-visible'],
      action: 'open',
      idempotencyKey: 'offline:open-unhidden',
      queuedAt: now - 500,
    });
    expect(getArticleState('state-open-visible')).toMatchObject({
      read: true,
      hidden: false,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_interactions WHERE article_id = 'state-open-visible' AND interaction_type = 'hide'",
        )
        .get(),
    ).toEqual({ count: 0 });

    // Online open via POST /api/interactions with Idempotency-Key deduplicates and skips +0.03 on already-hidden items
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, author, categories, hidden, hidden_at, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)',
    ).run(
      'state-hidden-inspect',
      'feed-state',
      'https://example.com/hidden-inspect',
      'Hidden Inspect',
      'Filtered Noise Author',
      '["filtered-noise"]',
      now - 400,
      now,
      now,
      now,
    );
    const onlineOpenRes1 = await postInteractions({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'online-open-hidden-1',
        },
        body: JSON.stringify({
          articleId: 'state-hidden-inspect',
          type: 'open',
          idempotencyKey: 'online-open-hidden-1',
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(onlineOpenRes1.status).toBe(200);
    const onlineOpenRes2 = await postInteractions({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'online-open-hidden-1',
        },
        body: JSON.stringify({
          articleId: 'state-hidden-inspect',
          type: 'open',
          idempotencyKey: 'online-open-hidden-1',
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(
      ((await onlineOpenRes2.json()) as { idempotent: boolean }).idempotent,
    ).toBe(true);
    expect(getArticleState('state-hidden-inspect')).toMatchObject({
      read: true,
      hidden: true,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_preference_memory WHERE label = 'topic:filtered-noise'",
        )
        .get(),
    ).toEqual({ count: 0 });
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
    const { clearFeedArticles } = await import('./feed-management');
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
    for (let i = 0; i < 4; i += 1) {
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

    // 4. Same-domain explicit server mutations and feed clears reject stale offline replays (including open) with HTTP 409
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

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-clear-domain',
      'https://example.com/clear-domain.xml',
      'Clear Domain',
      seedNow,
      seedNow,
    );
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'cleared-domain-item',
      'feed-clear-domain',
      'https://example.com/cleared-domain-item',
      'Cleared Domain Item',
      seedNow - 5_000,
      seedNow - 5_000,
      seedNow - 5_000,
    );
    clearFeedArticles('feed-clear-domain');
    expect(
      (
        await replayOffline(
          'cleared-domain-item',
          'open',
          seedNow - 5_000,
          'cleared-open',
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await replayOffline(
          'cleared-domain-item',
          'thumbs_up',
          seedNow - 5_000,
          'cleared-like',
        )
      ).status,
    ).toBe(200);
  }, 15_000);

  it('reconciles a reconnect with a conflicting bookmark and changed hide-on-open settings across replay, retry, and discard', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState, listRecoveryArticles } =
      await import('./article-state');
    const { POST: postInteractions } =
      await import('../../routes/api/interactions/+server');
    const {
      buildInteractionRequest,
      coalesceMutations,
      requeueBlockedMutations,
      replayMutationBatch,
    } = await import('#lib/offline/outbox.ts');
    const { mutationDedupeKey } = await import('#lib/offline/state.ts');
    type OfflineMutation = import('#lib/offline/types.ts').OfflineMutation;

    const db = getDb();
    const baseTime = Date.now();
    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, categories, saved, saved_at, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-state', ?, ?, ?, '["systems"]', ?, ?, ?, ?, ?)`,
    );

    insertArticle.run(
      'bm-server-saved',
      'https://example.com/bm-server-saved',
      'Conflicting Server Bookmark',
      'Bookmark Author A',
      1,
      baseTime - 20_000,
      baseTime - 20_000,
      baseTime - 20_000,
      baseTime - 20_000,
    );
    insertArticle.run(
      'bm-server-unsaved',
      'https://example.com/bm-server-unsaved',
      'Conflicting Unsaved Bookmark',
      'Bookmark Author B',
      1,
      baseTime - 20_000,
      baseTime - 20_000,
      baseTime - 20_000,
      baseTime - 20_000,
    );
    insertArticle.run(
      'open-captured-hide',
      'https://example.com/open-captured-hide',
      'Captured Open Intent',
      'Bookmark Author C',
      0,
      null,
      baseTime - 20_000,
      baseTime - 20_000,
      baseTime - 20_000,
    );

    const offlineQueuedAt = baseTime - 10_000;
    let outbox: OfflineMutation[] = coalesceMutations([
      {
        id: 'm-1-unsave',
        idempotencyKey: 'idem-1-unsave',
        scope: 'reader',
        articleId: 'bm-server-saved',
        type: 'unsave',
        dedupeKey: mutationDedupeKey('bm-server-saved', 'unsave'),
        sequence: 1,
        queuedAt: offlineQueuedAt,
        attempts: 0,
        nextAttemptAt: offlineQueuedAt,
        state: 'pending',
      },
      {
        id: 'm-2-open-a',
        idempotencyKey: 'idem-2-open-a',
        scope: 'reader',
        articleId: 'bm-server-saved',
        type: 'open',
        dedupeKey: mutationDedupeKey('bm-server-saved', 'open'),
        sequence: 2,
        queuedAt: offlineQueuedAt + 10,
        attempts: 0,
        nextAttemptAt: offlineQueuedAt + 10,
        state: 'pending',
        hideOnOpen: true,
      },
      {
        id: 'm-3-save-b',
        idempotencyKey: 'idem-3-save-b',
        scope: 'reader',
        articleId: 'bm-server-unsaved',
        type: 'save',
        dedupeKey: mutationDedupeKey('bm-server-unsaved', 'save'),
        sequence: 3,
        queuedAt: offlineQueuedAt + 20,
        attempts: 0,
        nextAttemptAt: offlineQueuedAt + 20,
        state: 'pending',
      },
      {
        id: 'm-4-open-b',
        idempotencyKey: 'idem-4-open-b',
        scope: 'reader',
        articleId: 'bm-server-unsaved',
        type: 'open',
        dedupeKey: mutationDedupeKey('bm-server-unsaved', 'open'),
        sequence: 4,
        queuedAt: offlineQueuedAt + 30,
        attempts: 0,
        nextAttemptAt: offlineQueuedAt + 30,
        state: 'pending',
        hideOnOpen: false,
      },
      {
        id: 'm-5-open-c',
        idempotencyKey: 'idem-5-open-c',
        scope: 'reader',
        articleId: 'open-captured-hide',
        type: 'open',
        dedupeKey: mutationDedupeKey('open-captured-hide', 'open'),
        sequence: 5,
        queuedAt: offlineQueuedAt + 40,
        attempts: 0,
        nextAttemptAt: offlineQueuedAt + 40,
        state: 'pending',
        hideOnOpen: true,
      },
    ]);

    applyArticleState({ articleIds: ['bm-server-saved'], action: 'unsave' });
    applyArticleState({ articleIds: ['bm-server-saved'], action: 'save' });
    applyArticleState({ articleIds: ['bm-server-unsaved'], action: 'unsave' });
    applyArticleState({ articleIds: ['open-captured-hide'], action: 'read' });
    applyArticleState({ articleIds: ['open-captured-hide'], action: 'unread' });

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(Date.now());

    const sendToServer = async (mutation: OfflineMutation) => {
      const reqInit = buildInteractionRequest(mutation);
      const res = await postInteractions({
        request: new Request('http://localhost/api/interactions', reqInit),
        locals: { sessionId: 'sess' },
      } as never);
      return {
        ok: res.ok,
        status: res.status,
        error: res.ok ? undefined : await res.text(),
      };
    };

    const firstBatch = await replayMutationBatch(outbox, sendToServer, {
      now: Date.now(),
    });
    expect(firstBatch).toMatchObject({
      synced: 2,
      conflicts: 3,
      blocked: 0,
      retried: 0,
    });
    outbox = firstBatch.updated;

    expect(getArticleState('bm-server-saved')).toMatchObject({
      saved: true,
      read: true,
      hidden: false,
    });
    expect(getArticleState('bm-server-unsaved')).toMatchObject({
      saved: false,
      read: true,
      hidden: false,
    });
    expect(getArticleState('open-captured-hide')).toMatchObject({
      saved: false,
      read: false,
      hidden: false,
    });

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'false', ?)",
    ).run(Date.now());
    outbox = outbox.filter((item) => item.id !== 'm-1-unsave');

    const retryTime = Date.now() + 5_000;
    const requeued = requeueBlockedMutations(outbox, retryTime);
    const requeuedSave = requeued.find((item) => item.id === 'm-3-save-b');
    const requeuedOpen = requeued.find((item) => item.id === 'm-5-open-c');
    expect(requeuedSave?.idempotencyKey).not.toBe('idem-3-save-b');
    expect(requeuedOpen?.idempotencyKey).toBe('idem-5-open-c');
    expect(requeuedOpen?.hideOnOpen).toBe(true);

    const retryBatch = await replayMutationBatch(requeued, sendToServer, {
      now: retryTime,
    });
    expect(retryBatch).toMatchObject({
      synced: 2,
      conflicts: 0,
      blocked: 0,
      updated: [],
    });

    expect(getArticleState('bm-server-saved')).toMatchObject({
      saved: true,
      read: true,
      hidden: false,
    });
    expect(getArticleState('bm-server-unsaved')).toMatchObject({
      saved: true,
      read: true,
      hidden: false,
    });
    expect(getArticleState('open-captured-hide')).toMatchObject({
      saved: false,
      read: true,
      hidden: true,
    });
    expect(listRecoveryArticles({ reason: 'all' }).reasonCounts).toMatchObject({
      actionable: 0,
      hide_on_open: 1,
    });

    // Duplicate replay of the retried conflicted open uses the preserved idempotencyKey and keeps open evidence at 1
    const duplicateOpenRes = await postInteractions({
      request: new Request(
        'http://localhost/api/interactions',
        buildInteractionRequest(requeuedOpen!),
      ),
      locals: { sessionId: 'sess' },
    } as never);
    expect(duplicateOpenRes.status).toBe(200);
    expect(await duplicateOpenRes.json()).toMatchObject({ idempotent: true });
    expect(
      db
        .prepare(
          "SELECT polarity, evidence_count FROM user_preference_memory WHERE label = 'author:bookmark_author_c'",
        )
        .all(),
    ).toEqual([{ polarity: 'positive', evidence_count: 1 }]);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_interactions WHERE article_id = 'open-captured-hide' AND interaction_type = 'open'",
        )
        .get(),
    ).toEqual({ count: 1 });
  });

  it('preserves stable idempotency evidence and webhooks across online-to-outbox fallback, duplicate retries, and missing-item 404 recovery', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getArticleState } = await import('./article-state');
    const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
    const { POST: postInteractions } =
      await import('../../routes/api/interactions/+server');
    const { submitArticleOpenIntent } =
      await import('#lib/client/open-article.ts');
    const {
      buildInteractionRequest,
      requeueBlockedMutations,
      replayMutationBatch,
    } = await import('#lib/offline/outbox.ts');
    const { mutationDedupeKey } = await import('#lib/offline/state.ts');
    type OfflineMutation = import('#lib/offline/types.ts').OfflineMutation;

    const db = getDb();
    const now = Date.now();
    vi.mocked(dispatchWebhookEvent).mockClear();

    db.prepare(
      'INSERT INTO webhooks (id, url, name, secret, events, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'wh-all-events',
      'https://hooks.example.com/all',
      'All Hook',
      null,
      JSON.stringify(['article.read', 'article.saved', 'article.thumbs_up']),
      now,
      now,
    );
    db.prepare(
      'UPDATE articles SET author = ?, categories = ? WHERE id = ?',
    ).run('Idempotent Author', '["distributed"]', 'state-a');

    const queuedFallback: OfflineMutation[] = [];
    const fallbackResult = await submitArticleOpenIntent({
      scope: 'reader',
      article: {
        id: 'state-a',
        url: 'https://example.com/a',
        title: 'State A',
        read: false,
        saved: false,
        hidden: false,
      },
      hideOnOpen: true,
      idempotencyKey: 'state-a:shared-open-uuid',
      queuedAt: now - 1_000,
      isOnline: true,
      fetchImpl: async (_input, init) => {
        const res = await postInteractions({
          request: new Request('http://localhost/api/interactions', init),
          locals: { sessionId: 'sess' },
        } as never);
        expect(res.status).toBe(200);
        throw new TypeError('Network connection lost after server commit');
      },
      enqueueMutation: async (_scope, input) => {
        const record: OfflineMutation = {
          id: 'mut-fallback-open',
          idempotencyKey: input.idempotencyKey!,
          scope: 'reader',
          articleId: input.articleId,
          type: input.type,
          dedupeKey: mutationDedupeKey(input.articleId, input.type),
          sequence: 1,
          queuedAt: input.queuedAt ?? now - 1_000,
          attempts: 0,
          nextAttemptAt: 0,
          state: 'pending',
          hideOnOpen: input.hideOnOpen,
        };
        queuedFallback.push(record);
        return record;
      },
    });

    expect(fallbackResult).toEqual({
      mode: 'queued',
      idempotencyKey: 'state-a:shared-open-uuid',
    });
    expect(dispatchWebhookEvent).toHaveBeenCalledTimes(1);
    expect(dispatchWebhookEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'article.read' }),
    );

    const replayReq = buildInteractionRequest(queuedFallback[0]!);
    const replayRes = await postInteractions({
      request: new Request('http://localhost/api/interactions', replayReq),
      locals: { sessionId: 'sess' },
    } as never);
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toMatchObject({ idempotent: true });

    expect(dispatchWebhookEvent).toHaveBeenCalledTimes(1);
    expect(
      db
        .prepare(
          "SELECT polarity, evidence_count FROM user_preference_memory WHERE label = 'author:idempotent_author'",
        )
        .all(),
    ).toEqual([{ polarity: 'positive', evidence_count: 1 }]);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_interactions WHERE article_id = 'state-a' AND interaction_type = 'open'",
        )
        .get(),
    ).toEqual({ count: 1 });

    const missingOpen: OfflineMutation = {
      id: 'mut-missing-404',
      idempotencyKey: 'missing-story:idem-404',
      scope: 'reader',
      articleId: 'missing-story',
      type: 'open',
      dedupeKey: mutationDedupeKey('missing-story', 'open'),
      sequence: 2,
      queuedAt: now - 500,
      attempts: 0,
      nextAttemptAt: 0,
      state: 'pending',
      hideOnOpen: true,
    };

    const sendOffline = async (mutation: OfflineMutation) => {
      const req = buildInteractionRequest(mutation);
      const res = await postInteractions({
        request: new Request('http://localhost/api/interactions', req),
        locals: { sessionId: 'sess' },
      } as never);
      return {
        ok: res.ok,
        status: res.status,
        error: res.ok ? undefined : await res.text(),
      };
    };

    const blocked404 = await replayMutationBatch([missingOpen], sendOffline, {
      now,
    });
    expect(blocked404.blocked).toBe(1);
    expect(blocked404.updated[0]).toMatchObject({
      state: 'blocked',
      blockedStatus: 404,
    });
    expect(dispatchWebhookEvent).toHaveBeenCalledTimes(1);

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'false', ?)",
    ).run(now + 100);
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, categories, fetched_at, created_at, updated_at)
       VALUES ('missing-story', 'feed-state', 'https://example.com/missing', 'Arrived Story', 'Idempotent Author', '["distributed"]', ?, ?, ?)`,
    ).run(now, now, now);

    const requeuedMissing = requeueBlockedMutations(
      blocked404.updated,
      now + 200,
    );
    const retriedMissing = await replayMutationBatch(
      requeuedMissing,
      sendOffline,
      { now: now + 200 },
    );
    expect(retriedMissing).toMatchObject({
      synced: 1,
      blocked: 0,
      updated: [],
    });
    expect(getArticleState('missing-story')).toMatchObject({
      read: true,
      hidden: true,
    });
    expect(dispatchWebhookEvent).toHaveBeenCalledTimes(2);
    expect(
      db
        .prepare(
          "SELECT polarity, evidence_count FROM user_preference_memory WHERE label = 'author:idempotent_author'",
        )
        .all(),
    ).toEqual([{ polarity: 'positive', evidence_count: 2 }]);

    // 3. Rejects non-boolean hideOnOpen payloads with HTTP 400 in both /api/interactions and /api/article-state
    const { POST: postArticleState } =
      await import('../../routes/api/article-state/+server');
    for (const invalidHideOnOpen of ['true', 1, null, {}]) {
      const badInteractionRes = await postInteractions({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            articleId: 'state-a',
            type: 'open',
            hideOnOpen: invalidHideOnOpen,
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);
      expect(badInteractionRes.status).toBe(400);

      const badStateRes = await postArticleState({
        request: new Request('http://localhost/api/article-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            articleId: 'state-a',
            action: 'open',
            hideOnOpen: invalidHideOnOpen,
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);
      expect(badStateRes.status).toBe(400);
    }
  });
});
