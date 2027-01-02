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

const { fetchFeedMock } = vi.hoisted(() => ({
  fetchFeedMock: vi.fn(),
}));

vi.mock('#lib/server/webhooks.ts', () => ({
  dispatchWebhookEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#lib/server/feed/fetcher.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/feed/fetcher.ts')>();
  return {
    ...actual,
    fetchFeed: fetchFeedMock,
  };
});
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

    // Newer server mutation in the matching domain blocks older offline replay with 409,
    // while independent state domains do not falsely block each other.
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

    // Cross-domain offline hide still succeeds after unsave, and subsequent unhide blocks stale hide
    applyArticleState({
      articleIds: ['state-a'],
      action: 'hide',
      idempotencyKey: 'offline:cross-group-hide',
      queuedAt: serverTime - 5000,
    });
    expect(getArticleState('state-a')?.hidden).toBe(true);
    const unhideTime = Date.now();
    applyArticleState({
      articleIds: ['state-a'],
      action: 'unhide',
    });
    expect(() =>
      applyArticleState({
        articleIds: ['state-a'],
        action: 'hide',
        idempotencyKey: 'offline:stale-hide',
        queuedAt: unhideTime - 5000,
      }),
    ).toThrow(ArticleStateError);
    expect(getArticleState('state-a')?.hidden).toBe(false);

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
      filter_rule: 0,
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
      filter_rule: 0,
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
      filter_rule: 0,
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
      filter_rule: 0,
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

  it('includes feed metadata when dispatching article.saved, article.read, and article.thumbs_up webhooks', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('./article-state');
    const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO webhooks (id, url, name, secret, events, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'wh-state-meta',
      'https://hooks.example.com/meta',
      'State Meta Hook',
      null,
      JSON.stringify([
        'article.saved',
        'article.read',
        'article.thumbs_up',
        'article.manual_save',
      ]),
      now,
      now,
    );
    vi.mocked(dispatchWebhookEvent).mockClear();

    applyArticleState({
      articleIds: ['state-a'],
      action: 'save',
      idempotencyKey: 'webhook-meta-save',
    });
    applyArticleState({
      articleIds: ['state-a'],
      action: 'read',
      idempotencyKey: 'webhook-meta-read',
    });
    applyArticleState({
      articleIds: ['state-a'],
      action: 'thumbs_up',
      idempotencyKey: 'webhook-meta-like',
    });

    const calls = vi.mocked(dispatchWebhookEvent).mock.calls.map((c) => c[0]);
    expect(calls.map((c) => c.type)).toEqual([
      'article.saved',
      'article.read',
      'article.thumbs_up',
    ]);
    for (const event of calls) {
      expect(event.payload.article).toMatchObject({
        id: 'state-a',
        title: 'State A',
        url: 'https://example.com/a',
        feed_title: 'State Feed',
        feed_url: 'https://example.com/state.xml',
      });
      expect(event.payload.feed).toMatchObject({
        id: 'feed-state',
        title: 'State Feed',
        url: 'https://example.com/state.xml',
      });
    }
  });

  it('replays offline save with HTTP 200 after hide_on_open open and preference_model auto-hide, and resolves clearFeedArticles and manual 409 conflict retries in one request', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState } =
      await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const { applyPreferenceModelToArticle } = await import('./preferences');
    const { clearFeedArticles } = await import('./feed-management');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');
    const { buildInteractionRequest, requeueBlockedMutations } =
      await import('#lib/offline/outbox.ts');
    const { mutationDedupeKey } = await import('#lib/offline/state.ts');
    const db = getDb();
    const baseNow = Date.now();
    const offlineQueuedAt = baseNow - 60_000;

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(baseNow);
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-clear-test',
      'https://example.com/clear-test.xml',
      'Clear Test Feed',
      baseNow,
      baseNow,
    );

    const insertArticle = db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, author, categories, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const [id, feedId] of [
      ['save-after-open', 'feed-state'],
      ['save-after-pref-hide', 'feed-state'],
      ['save-after-clear', 'feed-clear-test'],
      ['conflict-retry-art', 'feed-state'],
    ] as const) {
      insertArticle.run(
        id,
        feedId,
        `https://example.com/${id}`,
        `Story ${id}`,
        'Noisy Author',
        JSON.stringify(['spam_cat_a', 'spam_cat_b', 'spam_cat_c']),
        baseNow - 120_000,
        baseNow - 120_000,
        baseNow - 120_000,
      );
    }

    // 1. Open with hide_on_open=true sets read_at and hidden_at after offlineQueuedAt
    recordInteraction('save-after-open', 'open');
    expect(getArticleState('save-after-open')).toMatchObject({
      read: true,
      hidden: true,
      saved: false,
    });

    // 2. Preference model auto-hide sets hidden_at after offlineQueuedAt
    const insertPref = db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, type, label, polarity, strength, evidence_count, last_reinforced, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const [idx, [fType, label]] of [
      ['topic', 'topic:spam_cat_a'],
      ['topic', 'topic:spam_cat_b'],
      ['topic', 'topic:spam_cat_c'],
    ].entries()) {
      insertPref.run(
        `pref-neg-${idx}`,
        fType,
        label,
        'negative',
        1.0,
        5,
        baseNow,
        baseNow,
      );
    }
    applyPreferenceModelToArticle('save-after-pref-hide');
    expect(getArticleState('save-after-pref-hide')).toMatchObject({
      hidden: true,
      saved: false,
    });

    // Replay passive-hide offline save mutations through POST /api/interactions -> 200 OK
    for (const [idx, articleId] of [
      'save-after-open',
      'save-after-pref-hide',
    ].entries()) {
      const reqInit = buildInteractionRequest({
        id: `mut-save-${idx}`,
        idempotencyKey: `idem-save-${idx}`,
        scope: 'admin',
        articleId,
        type: 'save',
        dedupeKey: mutationDedupeKey(articleId, 'save'),
        sequence: idx + 1,
        queuedAt: offlineQueuedAt,
        attempts: 0,
        nextAttemptAt: offlineQueuedAt,
        state: 'pending',
      });
      const res = await postInteraction({
        request: new Request('http://localhost/api/interactions', reqInit),
        locals: { sessionId: 'sess' },
      } as never);
      expect(res.status).toBe(200);
      const savedRow = db
        .prepare('SELECT saved FROM articles WHERE id = ?')
        .get(articleId) as { saved: number };
      expect(savedRow.saved).toBe(1);
    }

    // 3. Explicit clearFeedArticles promotes stale save with HTTP 200 and resets cleared_at to null
    clearFeedArticles('feed-clear-test');
    const clearedRow = db
      .prepare('SELECT read, hidden, cleared_at FROM articles WHERE id = ?')
      .get('save-after-clear') as {
      read: number;
      hidden: number;
      cleared_at: number | null;
    };
    expect(clearedRow.read).toBe(1);
    expect(clearedRow.hidden).toBe(1);
    expect(clearedRow.cleared_at).not.toBeNull();

    const staleClearedSave = {
      id: 'mut-save-clear',
      idempotencyKey: 'idem-save-clear',
      scope: 'admin',
      articleId: 'save-after-clear',
      type: 'save' as const,
      dedupeKey: mutationDedupeKey('save-after-clear', 'save'),
      sequence: 3,
      queuedAt: offlineQueuedAt,
      attempts: 0,
      nextAttemptAt: offlineQueuedAt,
      state: 'pending' as const,
    };
    const clearedPromoteRes = await postInteraction({
      request: new Request(
        'http://localhost/api/interactions',
        buildInteractionRequest(staleClearedSave),
      ),
      locals: { sessionId: 'sess' },
    } as never);
    expect(clearedPromoteRes.status).toBe(200);
    expect(getArticleState('save-after-clear')).toMatchObject({
      saved: true,
      clearedAt: null,
    });

    // Genuine same-group conflict (server explicit save -> unsave newer than queuedAt) returns 409,
    // and clicking Retry refreshes queuedAt and resolves in a single request.
    applyArticleState({
      articleIds: ['conflict-retry-art'],
      action: 'save',
    });
    applyArticleState({
      articleIds: ['conflict-retry-art'],
      action: 'unsave',
    });

    const staleConflictSave = {
      id: 'mut-conflict-1',
      idempotencyKey: 'idem-conflict-1',
      scope: 'admin',
      articleId: 'conflict-retry-art',
      type: 'save' as const,
      dedupeKey: mutationDedupeKey('conflict-retry-art', 'save'),
      sequence: 10,
      queuedAt: offlineQueuedAt,
      attempts: 0,
      nextAttemptAt: offlineQueuedAt,
      state: 'pending' as const,
    };
    const firstConflictRes = await postInteraction({
      request: new Request(
        'http://localhost/api/interactions',
        buildInteractionRequest(staleConflictSave),
      ),
      locals: { sessionId: 'sess' },
    } as never);
    expect(firstConflictRes.status).toBe(409);

    const retryNow = Date.now() + 10;
    const [requeued] = requeueBlockedMutations(
      [
        {
          ...staleConflictSave,
          state: 'conflict',
          blockedStatus: 409,
          lastError: 'Article state changed more recently on the server',
        },
      ],
      retryNow,
    );
    expect(requeued.queuedAt).toBe(retryNow);
    expect(requeued.idempotencyKey).not.toBe(staleConflictSave.idempotencyKey);

    const retryRes = await postInteraction({
      request: new Request(
        'http://localhost/api/interactions',
        buildInteractionRequest(requeued),
      ),
      locals: { sessionId: 'sess' },
    } as never);
    expect(retryRes.status).toBe(200);
    expect(getArticleState('conflict-retry-art')?.saved).toBe(true);
  });

  it('exposes monotonic serverStateAt watermark and regenerates deterministic IDs for post-restore saves via ingestFeed', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const Database = (await import('better-sqlite3')).default;
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getServerStateWatermark } =
      await import('./article-state');
    const { generateArticleId, ingestFeed } = await import('./feed/ingester');
    const { GET: getOfflineSnapshot } =
      await import('../../routes/api/offline/articles/+server');
    const db = getDb();

    const initialWatermark = getServerStateWatermark();
    applyArticleState({ articleIds: ['state-a'], action: 'read' });
    const backupWatermark = getServerStateWatermark();
    expect(backupWatermark).toBeGreaterThanOrEqual(initialWatermark);
    expect(backupWatermark).toBeGreaterThan(0);

    // Take a disposable SQLite backup before post-backup saves and ingestions
    const backupPath = path.join(
      os.tmpdir(),
      `fmm-restore-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
    );
    try {
      await db.backup(backupPath);

      // Perform post-backup online save on pre-backup article + ingest post-backup articles
      await new Promise((resolve) => setTimeout(resolve, 5));
      applyArticleState({ articleIds: ['state-a'], action: 'save' });
      const expectedRegenId = generateArticleId(
        'feed-state',
        'https://example.com/post-regen',
        'Post Backup Regenerated',
        'guid-post-regen',
      );
      fetchFeedMock.mockResolvedValueOnce({
        success: true,
        title: 'State Feed',
        items: [
          {
            guid: 'guid-post-regen',
            title: 'Post Backup Regenerated',
            url: 'https://example.com/post-regen',
            content: '<p>Full post-backup HTML body 1</p>',
            categories: [],
          },
          {
            guid: 'guid-post-aged',
            title: 'Post Backup Aged Out',
            url: 'https://example.com/post-aged',
            content: '<p>Full post-backup HTML body 2</p>',
            categories: [],
          },
        ],
      });
      await ingestFeed({
        feedId: 'feed-state',
        force: true,
      });
      applyArticleState({ articleIds: [expectedRegenId], action: 'save' });

      const preRestoreRes = await getOfflineSnapshot({
        locals: { sessionId: 'sess' },
      } as never);
      const preRestoreSnapshot = (await preRestoreRes.json()) as {
        serverStateAt: number;
        savedArticles: Array<{ id: string }>;
      };
      expect(preRestoreSnapshot.serverStateAt).toBeGreaterThan(backupWatermark);
      expect(preRestoreSnapshot.savedArticles.map((a) => a.id)).toEqual(
        expect.arrayContaining(['state-a', expectedRegenId]),
      );

      // Simulate restoring the earlier SQLite snapshot into the test DB
      const backupDb = new Database(backupPath, { readonly: true });
      try {
        db.exec('PRAGMA foreign_keys = OFF');
        for (const table of [
          'article_state_history',
          'user_interactions',
          'articles',
          'feeds',
        ]) {
          db.exec(`DELETE FROM ${table}`);
          const rows = backupDb
            .prepare(`SELECT * FROM ${table}`)
            .all() as Array<Record<string, unknown>>;
          if (rows.length > 0) {
            const cols = Object.keys(rows[0]);
            const stmt = db.prepare(
              `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
            );
            for (const row of rows) {
              stmt.run(...cols.map((c) => row[c]));
            }
          }
        }
        db.exec('PRAGMA foreign_keys = ON');
      } finally {
        backupDb.close();
      }

      const postRestoreRes = await getOfflineSnapshot({
        locals: { sessionId: 'sess' },
      } as never);
      const postRestoreSnapshot = (await postRestoreRes.json()) as {
        serverStateAt: number;
        savedArticles: Array<{ id: string }>;
      };
      expect(postRestoreSnapshot.serverStateAt).toBe(backupWatermark);
      expect(postRestoreSnapshot.serverStateAt).toBeLessThan(
        preRestoreSnapshot.serverStateAt,
      );
      expect(postRestoreSnapshot.savedArticles).toEqual([]);

      // Subsequent feed poll re-ingests the non-aged-out post-backup item with the exact same ID
      fetchFeedMock.mockResolvedValueOnce({
        success: true,
        title: 'State Feed',
        items: [
          {
            guid: 'guid-post-regen',
            title: 'Post Backup Regenerated',
            url: 'https://example.com/post-regen',
            content: '<p>Short RSS summary</p>',
            categories: [],
          },
        ],
      });
      await ingestFeed({
        feedId: 'feed-state',
        force: true,
      });
      const regeneratedRow = db
        .prepare('SELECT id, saved FROM articles WHERE id = ?')
        .get(expectedRegenId) as { id: string; saved: number } | undefined;
      expect(regeneratedRow).toEqual({ id: expectedRegenId, saved: 0 });
    } finally {
      fs.rmSync(backupPath, { force: true });
    }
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
        (id, feed_id, url, title, author, categories, saved, saved_at, heuristic_score,
         fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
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
            'SELECT COUNT(*) AS c FROM articles WHERE read=1 AND heuristic_score > 0 AND id IN (SELECT value FROM json_each(?))',
          )
          .get(JSON.stringify(readIds)) as {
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

    // Paused-feed batch skips wakePoller
    vi.mocked(wakePoller).mockClear();
    const revBeforePaused = getRankingFeedbackRevision();
    applyArticleState({
      articleIds: pausedIds,
      action: 'read',
      idempotencyKey: 'paused-read-batch',
    });
    expect(getRankingFeedbackRevision()).toBe(revBeforePaused + 1);
    expect(wakePoller).not.toHaveBeenCalled();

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

  it('undoes unread and unsave triage actions without false conflicts after automatic preference_model hides while still rejecting manual hide conflicts', async () => {
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const { applyPreferenceModelToArticle } = await import('./preferences');
    const { getDb } = await import('./db');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('undo-autohide-feed', 'https://undo-autohide.example/rss', 'Undo AutoHide Feed', 1, ?, ?)`,
    ).run(now, now);

    for (let i = 0; i < 4; i += 1) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, categories, fetched_at, created_at, updated_at)
         VALUES (?, 'undo-autohide-feed', ?, ?, 'Clickbait token giveaway', '["scam_giveaway","crypto_promo"]', ?, ?, ?)`,
      ).run(
        `undo-neg-train-${i}`,
        `https://undo-autohide.example/train-${i}`,
        `Crypto Token Giveaway Spam ${i}`,
        now - i,
        now,
        now,
      );
      recordInteraction(`undo-neg-train-${i}`, 'thumbs_down');
    }

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, categories, read, read_at, saved, saved_at, hidden, state_version, fetched_at, created_at, updated_at)
       VALUES
        ('undo-unread-target', 'undo-autohide-feed', 'https://undo-autohide.example/unread', 'Crypto Token Giveaway Analysis', 'Clickbait token giveaway', '["scam_giveaway","crypto_promo"]', 1, ?, 0, NULL, 0, 2, ?, ?, ?),
        ('undo-unsave-target', 'undo-autohide-feed', 'https://undo-autohide.example/unsave', 'Crypto Token Giveaway Bookmark', 'Clickbait token giveaway', '["scam_giveaway","crypto_promo"]', 0, NULL, 1, ?, 0, 2, ?, ?, ?),
        ('undo-manual-conflict', 'undo-autohide-feed', 'https://undo-autohide.example/manual', 'Crypto Token Giveaway Manual', 'Clickbait token giveaway', '["scam_giveaway","crypto_promo"]', 1, ?, 0, NULL, 0, 2, ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now, now, now, now, now);

    const unreadMutation = applyArticleState({
      articleIds: ['undo-unread-target'],
      action: 'unread',
      idempotencyKey: 'undo-unread-before-autohide',
    });
    const versionAfterUnread =
      getArticleState('undo-unread-target')!.stateVersion;
    applyPreferenceModelToArticle('undo-unread-target');
    const stateAfterAutoHide = getArticleState('undo-unread-target')!;
    expect(stateAfterAutoHide.hidden).toBe(true);
    expect(stateAfterAutoHide.stateVersion).toBe(versionAfterUnread + 1);

    const undoneUnread = undoArticleState({
      operationId: unreadMutation.operationId,
    });
    expect(undoneUnread.conflicts).toEqual([]);
    expect(undoneUnread.restoredArticleIds).toEqual(['undo-unread-target']);
    expect(getArticleState('undo-unread-target')).toMatchObject({
      read: true,
      hidden: false,
      hiddenAt: null,
    });

    const unsaveMutation = applyArticleState({
      articleIds: ['undo-unsave-target'],
      action: 'unsave',
      idempotencyKey: 'undo-unsave-before-autohide',
    });
    applyPreferenceModelToArticle('undo-unsave-target');
    expect(getArticleState('undo-unsave-target')?.hidden).toBe(true);

    const undoneUnsave = undoArticleState({
      operationId: unsaveMutation.operationId,
    });
    expect(undoneUnsave.conflicts).toEqual([]);
    expect(undoneUnsave.restoredArticleIds).toEqual(['undo-unsave-target']);
    expect(getArticleState('undo-unsave-target')).toMatchObject({
      saved: true,
      hidden: false,
      hiddenAt: null,
    });

    const manualTargetUnread = applyArticleState({
      articleIds: ['undo-manual-conflict'],
      action: 'unread',
      idempotencyKey: 'undo-unread-before-manual-hide',
    });
    applyArticleState({
      articleIds: ['undo-manual-conflict'],
      action: 'hide',
      idempotencyKey: 'manual-hide-after-unread',
    });
    const manualConflictUndo = undoArticleState({
      operationId: manualTargetUnread.operationId,
    });
    expect(manualConflictUndo.restoredArticleIds).toEqual([]);
    expect(manualConflictUndo.conflicts).toEqual(['undo-manual-conflict']);
  });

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
      filter_rule: 0,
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
      filter_rule: 0,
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
      filter_rule: 0,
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
      'USING COVERING INDEX idx_articles_',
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
      filter_rule: 0,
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
          'convergent-undo-restore',
        )
      ).status,
    ).toBe(200);
    // Divergent restore after undoing an online restore (server back to hidden=1) still rejects with 409
    const hiddenBase = applyArticleState({
      articleIds: ['explicit-undo'],
      action: 'hide',
    });
    db.prepare(
      'UPDATE article_state_history SET created_at = ? WHERE operation_id = ?',
    ).run(staleQueuedAt - 1_000, hiddenBase.operationId);
    db.prepare(
      'UPDATE user_interactions SET timestamp = ? WHERE article_id = ?',
    ).run(staleQueuedAt - 1_000, 'explicit-undo');
    const onlineRestore = applyArticleState({
      articleIds: ['explicit-undo'],
      action: 'restore',
    });
    db.prepare(
      'UPDATE article_state_history SET created_at = ? WHERE operation_id = ?',
    ).run(staleQueuedAt - 500, onlineRestore.operationId);
    undoArticleState({ operationId: onlineRestore.operationId });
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

    // 4. Explicit clearFeedArticles rejects stale hide/unread with 409 while promoting save/read/open and allowing orthogonal thumbs_up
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
    insertArticle.run(
      'cleared-promote-save-article',
      'feed-clear-guard',
      'https://example.com/cleared-promote-save',
      'Cleared Promote Save',
      staleQueuedAt - 5_000,
      staleQueuedAt - 5_000,
      staleQueuedAt - 5_000,
    );
    clearFeedArticles('feed-clear-guard');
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
    expect(
      (
        await postStaleOffline(
          'cleared-promote-save-article',
          'save',
          'promote-cleared-save',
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
      updatePreferenceMemoryFromInteractions,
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
    updatePreferenceMemoryFromInteractions(
      Array.from({ length: 4 }, () => ({
        articleId: 'auto-hide-train',
        type: 'thumbs_down' as const,
      })),
    );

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
      const wasHidden = getArticleState(id)?.hidden;
      const res = await replayOffline(id, type, autoQueuedAt, `auto-${type}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { operationId: string };

      if (type === 'hide') {
        // Explicit offline hide over auto-hide preserves independent undo
        expect(hasExplicitHide(id)).toBe(true);
        const undone = undoArticleState({ operationId: body.operationId });
        expect(undone.restoredArticleIds).toEqual([id]);
        expect(getArticleState(id)?.hidden).toBe(wasHidden);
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

    // Undoing 3rd rejection drops evidence below 2.5 -> unhides sibling and refreshes score
    db.prepare(
      "UPDATE articles SET heuristic_score = 99 WHERE id = 'undo-sib'",
    ).run();
    undoArticleState({ operationId: thirdReject.operationId });
    const recoveredSibling = db
      .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
      .get('undo-sib') as { hidden: number; heuristic_score: number };
    expect(recoveredSibling.hidden).toBe(0);
    expect(recoveredSibling.heuristic_score).toBe(25);

    undoArticleState({ operationId: secondReject.operationId });
    undoArticleState({ operationId: firstReject.operationId });
    expect(
      db
        .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
        .get('undo-sib'),
    ).toEqual({ hidden: 0, heuristic_score: 50 });
  });

  it('completes local save and thumbs_up mutations with a credential warning when an enabled webhook has unreadable credentials', async () => {
    const originalSecret = process.env.APP_SECRET;
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState } =
      await import('./article-state');
    const { protectHeaders, UNREADABLE_HEADERS_ERROR } =
      await import('./webhook-credentials');
    const db = getDb();
    const now = Date.now();

    try {
      process.env.APP_SECRET = 'a'.repeat(32);
      const encryptedHeaders = protectHeaders({
        Authorization: `${'Tok'}${'en'} saved-key`,
      });
      db.prepare(
        `INSERT INTO webhooks
           (id, name, url, preset, secret, headers, events, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      ).run(
        'warn-hook',
        'Broken Credential Hook',
        'https://1.1.1.1/hook',
        'readwise',
        null,
        encryptedHeaders,
        JSON.stringify(['article.saved', 'article.thumbs_up']),
        now,
        now,
      );

      // Mismatch APP_SECRET so stored headers are unreadable
      process.env.APP_SECRET = 'b'.repeat(32);

      const savedMutation = applyArticleState({
        articleIds: ['state-a'],
        action: 'save',
      });
      expect(getArticleState('state-a')?.saved).toBe(true);
      expect(savedMutation.warning).toBe(UNREADABLE_HEADERS_ERROR);

      const likedMutation = applyArticleState({
        articleIds: ['state-b'],
        action: 'thumbs_up',
      });
      expect(getArticleState('state-b')?.thumbsUp).toBe(true);
      expect(likedMutation.warning).toBe(UNREADABLE_HEADERS_ERROR);

      // Restoring APP_SECRET clears the warning on subsequent saves
      process.env.APP_SECRET = 'a'.repeat(32);
      applyArticleState({ articleIds: ['state-a'], action: 'unsave' });
      const healthySave = applyArticleState({
        articleIds: ['state-a'],
        action: 'save',
      });
      expect(healthySave.warning).toBeUndefined();
    } finally {
      process.env.APP_SECRET = originalSecret;
    }
  });
  it('keeps hidden, state_version, preference weights, and undoArticleState unchanged when reopening already-read or restored stories in /articles/[id]', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, open_mode, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'feed-reopen-undo',
      'https://example.com/reopen-undo.xml',
      'Reopen Undo Feed',
      'reader',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles
         (id, feed_id, url, title, author, summary, content, body_origin, state_version, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-reopen-undo', ?, ?, ?, 'Summary', '<p>Full inline body.</p>', 'full', 0, ?, ?, ?)`,
    );
    insertArticle.run(
      'reopen-restored-1',
      'https://example.com/reopen-restored-1',
      'Restored Story Reopened',
      'Reopen Restored Author',
      now,
      now,
      now,
    );
    insertArticle.run(
      'reopen-triage-read-1',
      'https://example.com/reopen-triage-read-1',
      'Triage Read Story Reopened',
      'Reopen Triage Read Author',
      now,
      now,
      now,
    );

    // 1. Open unread story (auto-hides with hide_on_open=true), then restore it -> active Undo token on restoreOp
    recordInteraction('reopen-restored-1', 'open');
    const restoreOp = applyArticleState({
      articleIds: ['reopen-restored-1'],
      action: 'restore',
    });
    const restoredSnapshot = db
      .prepare('SELECT read, hidden, state_version FROM articles WHERE id = ?')
      .get('reopen-restored-1') as {
      read: number;
      hidden: number;
      state_version: number;
    };
    expect(restoredSnapshot).toMatchObject({ read: 1, hidden: 0 });
    const evidenceBeforeReopen = db
      .prepare(
        "SELECT polarity, strength, evidence_count FROM user_preference_memory WHERE label = 'author:reopen_restored_author'",
      )
      .all();

    // Reopen via /articles/[id] SSR load AND explicit idempotent applyArticleState('open') -> zero changes, Undo remains conflict-free
    let queryCount = 0;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      queryCount += 1;
      return origPrepare(sql);
    }) as typeof db.prepare);
    try {
      const loadedRestored = (await load({
        params: { id: 'reopen-restored-1' },
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/articles/reopen-restored-1'),
      } as never)) as {
        article: { read: number; hidden: number };
      };
      expect(loadedRestored.article).toMatchObject({
        read: restoredSnapshot.read,
        hidden: restoredSnapshot.hidden,
      });
      expect(queryCount).toBeLessThan(80);
    } finally {
      prepareSpy.mockRestore();
    }
    expect(
      db
        .prepare(
          'SELECT read, hidden, state_version FROM articles WHERE id = ?',
        )
        .get('reopen-restored-1'),
    ).toEqual(restoredSnapshot);

    const keyedNoOpOpen = applyArticleState({
      articleIds: ['reopen-restored-1'],
      action: 'open',
      idempotencyKey: 'open:reopen-restored-1:key-1',
      hideOnOpen: true,
    });
    expect(keyedNoOpOpen.changes[0]?.changed).toBe(false);
    expect(recordInteraction('reopen-restored-1', 'open')).toEqual({
      read: true,
      hidden: false,
    });

    expect(
      db
        .prepare(
          'SELECT read, hidden, state_version FROM articles WHERE id = ?',
        )
        .get('reopen-restored-1'),
    ).toEqual(restoredSnapshot);
    expect(
      db
        .prepare(
          "SELECT polarity, strength, evidence_count FROM user_preference_memory WHERE label = 'author:reopen_restored_author'",
        )
        .all(),
    ).toEqual(evidenceBeforeReopen);

    const undoRestore = undoArticleState({
      operationId: restoreOp.operationId,
    });
    expect(undoRestore).toMatchObject({
      restoredArticleIds: ['reopen-restored-1'],
      conflicts: [],
    });
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('reopen-restored-1'),
    ).toEqual({ read: 1, hidden: 1 });

    // 2. Mark unread story read via triage -> active Undo token on readOp -> visiting /articles/[id] leaves Undo conflict-free and does not double-learn
    const readOp = applyArticleState({
      articleIds: ['reopen-triage-read-1'],
      action: 'read',
    });
    const readSnapshot = db
      .prepare('SELECT read, hidden, state_version FROM articles WHERE id = ?')
      .get('reopen-triage-read-1') as {
      read: number;
      hidden: number;
      state_version: number;
    };
    const triageEvidenceBefore = db
      .prepare(
        "SELECT polarity, strength, evidence_count FROM user_preference_memory WHERE label = 'author:reopen_triage_read_author'",
      )
      .all();

    await load({
      params: { id: 'reopen-triage-read-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/reopen-triage-read-1'),
    } as never);

    expect(
      db
        .prepare(
          'SELECT read, hidden, state_version FROM articles WHERE id = ?',
        )
        .get('reopen-triage-read-1'),
    ).toEqual(readSnapshot);
    expect(
      db
        .prepare(
          "SELECT polarity, strength, evidence_count FROM user_preference_memory WHERE label = 'author:reopen_triage_read_author'",
        )
        .all(),
    ).toEqual(triageEvidenceBefore);

    const undoRead = undoArticleState({ operationId: readOp.operationId });
    expect(undoRead).toMatchObject({
      restoredArticleIds: ['reopen-triage-read-1'],
      conflicts: [],
    });
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('reopen-triage-read-1'),
    ).toEqual({ read: 0, hidden: 0 });
  });

  it('projects bounded plain-text summaries (preferring ready AI summaries), authors, externalUrl, and commentsUrl in listRecoveryArticles and reinforces positive preferences on boost with Undo', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      applyArticleState,
      getArticleState,
      listRecoveryArticles,
      undoArticleState,
    } = await import('./article-state');

    const db = getDb();
    const now = Date.parse('2026-07-01T12:00:00Z');

    db.prepare(
      `INSERT INTO feeds (id, url, title, site_url, category, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      'feed-enrich',
      'https://enrich.example/rss.xml',
      'Enriched Systems',
      'https://enrich.example',
      'Systems',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, external_url, comments_url, title, author, summary, categories,
         published_at, fetched_at, read, saved, hidden, hidden_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
    );
    const insertAiMeta = db.prepare(
      `INSERT INTO article_ai_metadata
        (id, article_id, summary, analysis_status, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );

    // 1. Ready AI summary overrides raw HTML summary and strips HTML/entities
    insertArticle.run(
      'enrich-ready-ai',
      'feed-enrich',
      'https://news.ycombinator.com/item?id=1001',
      'https://publisher.example/deep-dive',
      'https://news.ycombinator.com/item?id=1001',
      'Zero-copy kernel networking',
      'Van Jacobson',
      '<p>Fallback raw RSS summary that should be overridden.</p>',
      '["Networking","Kernel"]',
      now - 1_000,
      now - 1_000,
      now - 100,
      now,
      now,
    );
    insertInteraction.run('int-enrich-1', 'enrich-ready-ai', now - 100);
    insertAiMeta.run(
      'ai-enrich-1',
      'enrich-ready-ai',
      '<p>AI synthesized <strong>packet&nbsp;ring</strong> overview &amp; benchmarks.</p>',
      'ready',
      now,
    );

    // 2. Non-ready AI metadata falls back to articles.summary, strips <script>/<style>, and caps at 280 chars
    const longPlainSentence =
      'Distributed consensus throughput analysis '.repeat(12);
    insertArticle.run(
      'enrich-long-fallback',
      'feed-enrich',
      'https://enrich.example/long',
      null,
      null,
      'Long fallback summary article',
      'Barbara Liskov',
      `<script>window.bad="leak";</script><style>.x{display:none}</style><p>${longPlainSentence}</p>`,
      '["Consensus"]',
      now - 2_000,
      now - 2_000,
      now - 200,
      now,
      now,
    );
    insertInteraction.run('int-enrich-2', 'enrich-long-fallback', now - 200);
    insertAiMeta.run(
      'ai-enrich-2',
      'enrich-long-fallback',
      'Pending summary should not be used while pending',
      'pending',
      now,
    );

    const listed = listRecoveryArticles({
      reason: 'preference_model',
      feedId: 'feed-enrich',
      limit: 10,
    });
    expect(listed.articles.map((a) => a.id)).toEqual([
      'enrich-ready-ai',
      'enrich-long-fallback',
    ]);

    const first = listed.articles[0];
    expect(first).toMatchObject({
      id: 'enrich-ready-ai',
      author: 'Van Jacobson',
      externalUrl: 'https://publisher.example/deep-dive',
      commentsUrl: 'https://news.ycombinator.com/item?id=1001',
      summary: 'AI synthesized packet ring overview & benchmarks.',
    });

    const second = listed.articles[1];
    expect(second.author).toBe('Barbara Liskov');
    expect(second.externalUrl).toBeNull();
    expect(second.commentsUrl).toBeNull();
    expect(second.summary).not.toContain('leak');
    expect(second.summary).not.toContain('<');
    expect(Array.from(second.summary ?? '').length).toBeLessThanOrEqual(280);
    expect(second.summary?.endsWith('…')).toBe(true);

    // Boosting from recovery clears hidden, sets boosted + thumbsUp, and records positive preference weights
    const boostResult = applyArticleState({
      articleIds: ['enrich-ready-ai'],
      action: 'boost',
    });
    expect(boostResult.changes).toMatchObject([
      { articleId: 'enrich-ready-ai', changed: true },
    ]);
    expect(getArticleState('enrich-ready-ai')).toMatchObject({
      hidden: false,
      rejected: false,
      thumbsUp: true,
      boosted: true,
    });

    const positiveAuthorRow = db
      .prepare(
        "SELECT polarity, strength, evidence_count FROM user_preference_memory WHERE label = 'author:van_jacobson'",
      )
      .get() as
      | { polarity: string; strength: number; evidence_count: number }
      | undefined;
    expect(positiveAuthorRow).toBeDefined();
    expect(positiveAuthorRow?.polarity).toBe('positive');
    expect(positiveAuthorRow?.strength).toBeGreaterThan(0);

    // Undoing the boost restores the article to recovery and reverts preference weights
    const undoBoost = undoArticleState({
      operationId: boostResult.operationId,
    });
    expect(undoBoost).toMatchObject({
      restoredArticleIds: ['enrich-ready-ai'],
      conflicts: [],
    });
    expect(getArticleState('enrich-ready-ai')).toMatchObject({
      hidden: true,
      boosted: false,
      thumbsUp: false,
    });
    expect(
      listRecoveryArticles({
        reason: 'preference_model',
        feedId: 'feed-enrich',
        limit: 10,
      }).articles.map((a) => a.id),
    ).toContain('enrich-ready-ai');
  });

  it('uses SEARCH ... USING INDEX across all three watermark subqueries before and after ANALYZE and preserves exact numerical equivalence', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getServerStateWatermark } = await import('./article-state');
    const { clearFeedArticles } = await import('./feed-management');
    const db = getDb();

    db.exec(`
      DELETE FROM article_state_history;
      DELETE FROM user_interactions;
      DELETE FROM articles;
    `);
    expect(getServerStateWatermark()).toBe(0);

    let capturedWatermarkSql = '';
    const origPrepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('AS watermark')) {
        capturedWatermarkSql = sql;
      }
      return origPrepare(sql);
    }) as typeof db.prepare);
    try {
      getServerStateWatermark();
    } finally {
      spy.mockRestore();
    }
    expect(capturedWatermarkSql).toContain('AS watermark');

    const assertIndexedWatermarkPlan = () => {
      const planDetails = (
        db
          .prepare(`EXPLAIN QUERY PLAN ${capturedWatermarkSql}`)
          .all() as Array<{
          detail: string;
        }>
      ).map((row) => row.detail);

      expect(
        planDetails.some((detail) =>
          /SEARCH article_state_history USING (?:COVERING )?INDEX idx_article_state_history_watermark\b/.test(
            detail,
          ),
        ),
      ).toBe(true);
      expect(
        planDetails.some((detail) =>
          /SEARCH user_interactions USING (?:COVERING )?INDEX idx_user_interactions_manual_watermark\b/.test(
            detail,
          ),
        ),
      ).toBe(true);
      expect(
        planDetails.some((detail) =>
          /SEARCH articles USING (?:COVERING )?INDEX idx_articles_state_watermark\b/.test(
            detail,
          ),
        ),
      ).toBe(true);
      expect(
        planDetails.some((detail) => /^SCAN (?!CONSTANT ROW\b)/.test(detail)),
      ).toBe(false);
    };

    // Verify before ANALYZE on empty/seeded tables
    assertIndexedWatermarkPlan();

    const legacyWatermarkStmt = db.prepare(`SELECT MAX(
      COALESCE((
        SELECT MAX(MAX(COALESCE(created_at, 0), COALESCE(undone_at, 0)))
        FROM article_state_history
      ), 0),
      COALESCE((
        SELECT MAX(COALESCE(timestamp, 0))
        FROM user_interactions
        WHERE COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.auto'), 0) = 0
      ), 0),
      COALESCE((
        SELECT MAX(
          MAX(
            COALESCE(saved_at, 0),
            CASE WHEN saved = 1 THEN COALESCE(saved_at, created_at, fetched_at, 0) ELSE 0 END,
            COALESCE(rejected_at, 0),
            CASE WHEN cleared_at IS NULL THEN COALESCE(read_at, 0) ELSE 0 END
          )
        )
        FROM articles
      ), 0)
    ) AS watermark`);
    const readLegacyWatermark = () =>
      Math.max(
        0,
        Math.floor(
          Number(
            (
              legacyWatermarkStmt.get() as
                { watermark: number | null } | undefined
            )?.watermark || 0,
          ),
        ),
      );

    const t0 = 1_710_000_000_000;
    db.prepare(
      'INSERT OR IGNORE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'wm-feed-clear',
      'https://example.com/wm-clear.xml',
      'Clear Feed',
      t0,
      t0,
    );

    const insertArt = db.prepare(`
      INSERT INTO articles (
        id, feed_id, url, title, read, read_at, saved, saved_at,
        hidden, hidden_at, cleared_at, rejected, rejected_at,
        published_at, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // 1. Fresh unread articles do not advance watermark
    for (let i = 0; i < 40; i += 1) {
      insertArt.run(
        `wm-unread-${i}`,
        'wm-feed-clear',
        `https://example.com/wm-unread-${i}`,
        `Unread ${i}`,
        0,
        null,
        0,
        null,
        0,
        null,
        null,
        0,
        null,
        t0 + i,
        t0 + i,
        t0 + i,
        t0 + i,
      );
    }
    expect(getServerStateWatermark()).toBe(0);
    expect(getServerStateWatermark()).toBe(readLegacyWatermark());

    // 2. clearFeedArticles sets read=1, read_at=now, cleared_at=now; cleared rows do NOT advance watermark
    clearFeedArticles('wm-feed-clear');
    expect(getServerStateWatermark()).toBe(0);
    expect(getServerStateWatermark()).toBe(readLegacyWatermark());

    // 3. Uncleared read_at advances watermark
    insertArt.run(
      'wm-read',
      'feed-state',
      'https://example.com/wm-read',
      'Read Item',
      1,
      t0 + 1_000,
      0,
      null,
      0,
      null,
      null,
      0,
      null,
      t0,
      t0,
      t0,
      t0 + 500,
    );
    expect(getServerStateWatermark()).toBe(t0 + 1_000);
    expect(getServerStateWatermark()).toBe(readLegacyWatermark());

    // 4. saved = 1 with updated_at > saved_at ignores updated_at
    insertArt.run(
      'wm-saved-updated',
      'feed-state',
      'https://example.com/wm-saved-updated',
      'Saved Updated',
      0,
      null,
      1,
      t0 + 1_500,
      0,
      null,
      null,
      0,
      null,
      t0,
      t0,
      t0,
      t0 + 2_500,
    );
    expect(getServerStateWatermark()).toBe(t0 + 1_500);
    expect(getServerStateWatermark()).toBe(readLegacyWatermark());

    // 5. rejected_at advances watermark even if saved = 0
    insertArt.run(
      'wm-rejected',
      'feed-state',
      'https://example.com/wm-rejected',
      'Rejected Item',
      0,
      null,
      0,
      null,
      1,
      t0 + 3_000,
      null,
      1,
      t0 + 3_200,
      t0,
      t0,
      t0,
      t0 + 3_000,
    );
    expect(getServerStateWatermark()).toBe(t0 + 3_200);
    expect(getServerStateWatermark()).toBe(readLegacyWatermark());

    // 6. Auto user_interactions (boolean true and numeric 1) are ignored; manual / invalid-JSON interactions count
    const insertUi = db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    );
    insertUi.run(
      'wm-ui-auto-bool',
      'wm-read',
      'hide',
      t0 + 9_000,
      '{"auto":true,"reason":"hide_on_open"}',
    );
    insertUi.run(
      'wm-ui-auto-num',
      'wm-read',
      'hide',
      t0 + 9_500,
      '{"auto":1,"reason":"preference_model"}',
    );
    expect(getServerStateWatermark()).toBe(t0 + 3_200);
    expect(getServerStateWatermark()).toBe(readLegacyWatermark());

    insertUi.run(
      'wm-ui-manual-false',
      'wm-read',
      'save',
      t0 + 4_100,
      '{"auto":false}',
    );
    expect(getServerStateWatermark()).toBe(t0 + 4_100);
    expect(getServerStateWatermark()).toBe(readLegacyWatermark());

    insertUi.run('wm-ui-malformed', 'wm-read', 'read', t0 + 4_400, 'not-json');
    expect(getServerStateWatermark()).toBe(t0 + 4_400);
    expect(getServerStateWatermark()).toBe(readLegacyWatermark());

    // 7. article_state_history tracks MAX(created_at, undone_at)
    const insertHist = db.prepare(`
      INSERT INTO article_state_history (
        id, operation_id, idempotency_key, article_id, action, before_state, after_state, created_at, undone_at
      ) VALUES (?, ?, ?, ?, ?, '{}', '{}', ?, ?)
    `);
    insertHist.run(
      'wm-hist-1',
      'op-wm-1',
      'key-wm-1',
      'wm-read',
      'read',
      t0 + 5_000,
      null,
    );
    expect(getServerStateWatermark()).toBe(t0 + 5_000);
    expect(getServerStateWatermark()).toBe(readLegacyWatermark());

    db.prepare(
      'UPDATE article_state_history SET undone_at = ? WHERE id = ?',
    ).run(t0 + 6_200, 'wm-hist-1');
    expect(getServerStateWatermark()).toBe(t0 + 6_200);
    expect(getServerStateWatermark()).toBe(readLegacyWatermark());

    // 8. Verify EXPLAIN QUERY PLAN after ANALYZE still uses all three watermark indexes and preserves a feed_id index for feed queries
    db.exec('ANALYZE');
    assertIndexedWatermarkPlan();

    const feedLookupPlan = (
      db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT COUNT(*) FROM articles WHERE feed_id = ? AND COALESCE(saved, 0) = 1 AND COALESCE(hidden, 0) = 0',
        )
        .all('feed-state') as Array<{ detail: string }>
    ).map((row) => row.detail);
    expect(
      feedLookupPlan.some((detail) => detail.includes('idx_articles_feed_')),
    ).toBe(true);
    expect(
      feedLookupPlan.some((detail) =>
        detail.includes('idx_articles_state_watermark'),
      ),
    ).toBe(false);
  });

  it('returns atomic previousServerStateAt and serverStateAt from applyArticleState and replays without extra route watermark queries', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { OFFLINE_PROTOCOL_HEADER, OFFLINE_PROTOCOL_VERSION } =
      await import('#lib/server/auth/csrf.ts');
    const { applyArticleState, getServerStateWatermark } =
      await import('./article-state');
    const { POST: postArticleState } =
      await import('../../routes/api/article-state/+server');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');
    const db = getDb();

    let t = Date.now() + 50_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => t);
    const origPrepare = db.prepare.bind(db);
    let watermarkExecutions = 0;
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      if (!sql.includes('AS watermark')) return stmt;
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'get') {
            return (...args: unknown[]) => {
              watermarkExecutions += 1;
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    try {
      const baseline = getServerStateWatermark();
      watermarkExecutions = 0;

      // 1. Direct applyArticleState populates previousServerStateAt and serverStateAt atomically
      t += 1_000;
      const direct = applyArticleState({
        articleIds: ['state-a'],
        action: 'save',
        idempotencyKey: 'wm-direct-save',
      });
      expect(direct.previousServerStateAt).toBe(baseline);
      expect(direct.serverStateAt).toBe(t);
      expect(watermarkExecutions).toBe(2);

      // 2. Idempotent replay on existingMutation queries watermark ONCE
      watermarkExecutions = 0;
      t += 1_000;
      const directReplay = applyArticleState({
        articleIds: ['state-a'],
        action: 'save',
        idempotencyKey: 'wm-direct-save',
      });
      expect(directReplay.idempotent).toBe(true);
      expect(directReplay.previousServerStateAt).toBe(direct.serverStateAt);
      expect(directReplay.serverStateAt).toBe(direct.serverStateAt);
      expect(watermarkExecutions).toBe(1);

      // 3. POST /api/article-state reuses applyArticleState watermarks (2 in-tx queries, 0 external)
      watermarkExecutions = 0;
      t += 1_000;
      const apiRes = await postArticleState({
        request: new Request('http://localhost/api/article-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            articleIds: ['state-b'],
            action: 'read',
            idempotencyKey: 'wm-api-read',
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);
      expect(apiRes.status).toBe(200);
      const apiBody = (await apiRes.json()) as {
        previousServerStateAt: number;
        serverStateAt: number;
      };
      expect(apiBody.previousServerStateAt).toBe(direct.serverStateAt);
      expect(apiBody.serverStateAt).toBe(t);
      expect(watermarkExecutions).toBe(2);

      // Replay on POST /api/article-state runs 1 watermark query
      watermarkExecutions = 0;
      const apiReplayRes = await postArticleState({
        request: new Request('http://localhost/api/article-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            articleIds: ['state-b'],
            action: 'read',
            idempotencyKey: 'wm-api-read',
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);
      expect(apiReplayRes.status).toBe(200);
      expect(await apiReplayRes.json()).toMatchObject({
        idempotent: true,
        previousServerStateAt: apiBody.serverStateAt,
        serverStateAt: apiBody.serverStateAt,
      });
      expect(watermarkExecutions).toBe(1);

      // 4. POST /api/interactions (idempotent open + offline replay + alias replay) reuses applyArticleState watermarks
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'state-c',
        'feed-state',
        'https://example.com/c',
        'State C',
        baseline,
        baseline,
        baseline,
      );
      watermarkExecutions = 0;
      t += 1_000;
      const openRes = await postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'idempotency-key': 'shared-open-1',
          },
          body: JSON.stringify({
            articleId: 'state-c',
            type: 'open',
            hideOnOpen: false,
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);
      expect(openRes.status).toBe(200);
      const openBody = (await openRes.json()) as {
        previousServerStateAt: number;
        serverStateAt: number;
      };
      expect(openBody.previousServerStateAt).toBe(apiBody.serverStateAt);
      expect(openBody.serverStateAt).toBe(t);
      expect(watermarkExecutions).toBe(2);

      // Offline alias replay (`offline:shared-open-1` matching `open:shared-open-1`) runs 1 watermark query
      watermarkExecutions = 0;
      const offlineOpenReplay = await postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-offline-idempotency-key': 'shared-open-1',
            [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
          },
          body: JSON.stringify({
            articleId: 'state-c',
            type: 'open',
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);
      expect(offlineOpenReplay.status).toBe(200);
      expect(await offlineOpenReplay.json()).toMatchObject({
        idempotent: true,
        previousServerStateAt: openBody.serverStateAt,
        serverStateAt: openBody.serverStateAt,
      });
      expect(watermarkExecutions).toBe(1);

      // 5. Preserve error watermark responses on 404/409 in /api/article-state and caught errors in /api/interactions
      watermarkExecutions = 0;
      const notFoundStateRes = await postArticleState({
        request: new Request('http://localhost/api/article-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            articleIds: ['missing-article-xyz'],
            action: 'save',
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);
      expect(notFoundStateRes.status).toBe(404);
      expect(await notFoundStateRes.json()).toMatchObject({
        error: 'Article not found',
        serverStateAt: openBody.serverStateAt,
      });
      expect(watermarkExecutions).toBe(1);

      watermarkExecutions = 0;
      const conflictStateRes = await postArticleState({
        request: new Request('http://localhost/api/article-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            articleIds: ['state-a'],
            action: 'read',
            idempotencyKey: 'wm-direct-save',
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);
      expect(conflictStateRes.status).toBe(409);
      expect(await conflictStateRes.json()).toMatchObject({
        error: 'Idempotency key was already used for a different state action',
        serverStateAt: openBody.serverStateAt,
      });
      expect(watermarkExecutions).toBe(1);

      watermarkExecutions = 0;
      const badReqStateRes = await postArticleState({
        request: new Request('http://localhost/api/article-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            articleIds: [],
            action: 'save',
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);
      expect(badReqStateRes.status).toBe(400);
      expect(await badReqStateRes.json()).toEqual({
        error: 'At least one articleId is required',
      });
      expect(watermarkExecutions).toBe(0);

      watermarkExecutions = 0;
      const offlineNotFoundRes = await postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-offline-idempotency-key': 'missing-save-1',
            [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
          },
          body: JSON.stringify({
            articleId: 'missing-article-xyz',
            type: 'save',
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);
      expect(offlineNotFoundRes.status).toBe(404);
      expect(await offlineNotFoundRes.json()).toMatchObject({
        error: 'Article not found',
        serverStateAt: openBody.serverStateAt,
      });
      expect(watermarkExecutions).toBe(1);
    } finally {
      prepareSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('queries at most the mutated article snapshot row during single-article applyArticleState save and undoArticleState', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('#lib/server/ai/prompts.ts');
    const { readPersistedPromptSnapshotForRow, recordPromptSnapshot } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');

    const db = getDb();
    const now = Date.now();
    const creds = encrypt(JSON.stringify({ apiKey: 'sk-triage-scope' }));
    db.prepare(
      `INSERT OR REPLACE INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('cfg-triage-scope', 'openai', 'gpt-4o-mini', ?, ?, NULL, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', 'true', ?), ('ai_config_revision', '1', ?)`,
    ).run(now, now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-triage-scope',
      'https://triage-scope.example/rss.xml',
      'Triage Scope Feed',
      now,
      now,
    );

    for (let i = 0; i < 40; i += 1) {
      const artId = `triage-scope-art-${i}`;
      const body = `<p>Tracked ready story body ${i} for single-article triage scope test.</p>`;
      db.prepare(
        `INSERT OR REPLACE INTO articles
         (id, feed_id, guid, url, title, summary, content, body_origin, read, saved, hidden, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-triage-scope', ?, ?, ?, 'Summary', ?, 'full', 0, 0, 0, ?, ?, ?)`,
      ).run(
        artId,
        `triage-guid-${i}`,
        `https://triage-scope.example/posts/${i}`,
        `Triage Story ${i}`,
        body,
        now - 1_000,
        now - 1_000,
        now - 1_000,
      );
      db.prepare(
        `INSERT OR REPLACE INTO article_ai_metadata
         (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES (?, ?, 'Ready AI summary', 'ready', ?, ?)`,
      ).run(`triage-meta-${i}`, artId, now - 500, now - 1_000);
      recordPromptSnapshot(
        db,
        artId,
        {
          metadataId: `triage-meta-${i}`,
          createdAt: now - 1_000,
          revision: 1,
          promptInput: normalizeArticlePromptInput({
            title: `Triage Story ${i}`,
            author: '',
            categories: '[]',
            summary: 'Summary',
            content: body,
          }),
          rankingInput: normalizeArticleRankingInput({
            title: `Triage Story ${i}`,
            author: '',
            categories: '[]',
            summary: 'Summary',
            aiSummary: 'Ready AI summary',
            content: body,
          }),
          verifiedArticleUpdatedAt: now - 1_000,
        },
        now - 500,
      );
    }

    db.prepare(
      `INSERT OR REPLACE INTO articles
       (id, feed_id, guid, url, title, summary, content, body_origin, read, saved, hidden, fetched_at, created_at, updated_at)
       VALUES ('triage-untracked-art', 'feed-triage-scope', 'untracked-guid', 'https://triage-scope.example/untracked', 'Untracked Story', 'Summary', '<p>Untracked body</p>', 'full', 0, 0, 0, ?, ?, ?)`,
    ).run(now - 1_000, now - 1_000, now - 1_000);

    let snapshotRowsQueried = 0;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      const isSnapshotScan =
        sql.includes('JOIN article_ai_metadata am ON am.article_id = a.id') &&
        !sql.includes('LEFT JOIN article_ai_metadata') &&
        sql.includes('json_each');
      if (!isSnapshotScan) return stmt;
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const orig = Reflect.get(target, prop, receiver);
          if (prop === 'all' && typeof orig === 'function') {
            return (...args: unknown[]) => {
              const rows = orig.apply(target, args) as unknown[];
              snapshotRowsQueried += rows.length;
              return rows;
            };
          }
          return typeof orig === 'function' ? orig.bind(target) : orig;
        },
      });
    }) as typeof db.prepare);

    try {
      // 1. Saving a single tracked article queries at most that 1 article's snapshot row (not all 40)
      snapshotRowsQueried = 0;
      applyArticleState({
        articleIds: ['triage-scope-art-0'],
        action: 'save',
      });
      expect(snapshotRowsQueried).toBeLessThanOrEqual(1);

      // 2. Undoing a single-article hide queries at most that 1 article's snapshot row
      const hideOp = applyArticleState({
        articleIds: ['triage-scope-art-1'],
        action: 'hide',
      });
      snapshotRowsQueried = 0;
      undoArticleState({ operationId: hideOp.operationId });
      expect(snapshotRowsQueried).toBeLessThanOrEqual(1);

      // 3. Saving an untracked article queries 0 snapshot rows
      snapshotRowsQueried = 0;
      applyArticleState({
        articleIds: ['triage-untracked-art'],
        action: 'save',
      });
      expect(snapshotRowsQueried).toBe(0);
    } finally {
      prepareSpy.mockRestore();
    }

    // Sibling tracked snapshots remain intact (not pruned as missing from the scoped query)
    expect(
      readPersistedPromptSnapshotForRow(db, 'triage-scope-art-39', {
        metadataId: 'triage-meta-39',
        createdAt: now - 1_000,
      }),
    ).not.toBeNull();
  });

  it('keeps getServerStateWatermark() unchanged when feed polling or full-text crawling updates saved = 1 rows, persists state_lineage_id, and returns pre/post anchors on undo', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      applyArticleState,
      captureStateSnapshot,
      getServerStateWatermark,
      undoArticleState,
      verifyClientStateAnchor,
    } = await import('./article-state');
    const { commitFetchedFeedResult } = await import('./feed/ingester');
    const { updateArticleExtractedContent } =
      await import('./feed/article-crawl');

    const db = getDb();
    const t0 = 1_710_000_000_000;
    let currentClock = t0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentClock);

    try {
      const lineageRow = db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'state_lineage_id'",
        )
        .get() as { value: string } | undefined;
      expect(typeof lineageRow?.value).toBe('string');
      expect(lineageRow!.value.length).toBeGreaterThan(0);

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, open_mode, created_at, updated_at)
         VALUES ('feed-wm', 'https://feeds.invalid/wm.xml', 'Watermark Feed', 1, 'app', ?, ?)`,
      ).run(t0, t0);

      db.prepare(
        `INSERT INTO articles (
           id, feed_id, guid, url, title, summary, content, saved, saved_at,
           published_at, fetched_at, created_at, updated_at
         ) VALUES (?, 'feed-wm', 'guid-saved-wm', 'https://example.com/saved-wm', 'Saved Story', 'Short summary', '<p>Initial feed body</p>', 0, NULL, ?, ?, ?, ?)`,
      ).run('art-saved-wm', t0, t0, t0, t0);

      currentClock = t0 + 1_000;
      const saveRes = applyArticleState({
        articleIds: ['art-saved-wm'],
        action: 'save',
      });
      const postSaveSnap = captureStateSnapshot(db, t0 + 1_000);
      expect(postSaveSnap.stateLineageId).toBe(lineageRow!.value);
      expect(postSaveSnap.historyAnchor).toBe(saveRes.operationId);
      expect(verifyClientStateAnchor(saveRes.operationId, db)).toBe(true);
      expect(verifyClientStateAnchor('missing-post-backup-op', db)).toBe(false);
      expect(verifyClientStateAnchor(undefined, db)).toBeUndefined();

      const baselineWatermark = getServerStateWatermark();
      expect(baselineWatermark).toBe(t0 + 1_000);

      // Simulate a background startup feed poll updating categories/author/comments_url and bumping updated_at on saved = 1 row
      commitFetchedFeedResult({
        feedId: 'feed-wm',
        now: t0 + 50_000,
        fetchResult: {
          success: true,
          title: 'Watermark Feed',
          description: '',
          items: [
            {
              guid: 'guid-saved-wm',
              url: 'https://example.com/saved-wm',
              title: 'Saved Story',
              author: 'Updated Author',
              summary: 'Short summary',
              content: '<p>Initial feed body</p>',
              categories: ['Systems', 'SQLite'],
              commentsUrl: 'https://example.com/saved-wm#comments',
              publishedAt: new Date(t0),
            },
          ],
        },
      });

      const afterPollRow = db
        .prepare(
          'SELECT saved, saved_at, updated_at FROM articles WHERE id = ?',
        )
        .get('art-saved-wm') as {
        saved: number;
        saved_at: number;
        updated_at: number;
      };
      expect(afterPollRow.saved).toBe(1);
      expect(afterPollRow.saved_at).toBe(t0 + 1_000);
      expect(afterPollRow.updated_at).toBe(t0 + 50_000);
      expect(getServerStateWatermark()).toBe(baselineWatermark);

      // Simulate full-text extraction upgrading content and bumping updated_at on saved = 1 row
      const upgraded = updateArticleExtractedContent(
        'art-saved-wm',
        {
          content:
            '<article><p>Extracted full-text body from publisher page.</p></article>',
          now: t0 + 90_000,
        },
        db,
      );
      expect(upgraded).toBe(true);

      const afterCrawlRow = db
        .prepare('SELECT updated_at, body_origin FROM articles WHERE id = ?')
        .get('art-saved-wm') as { updated_at: number; body_origin: string };
      expect(afterCrawlRow.updated_at).toBe(t0 + 90_000);
      expect(afterCrawlRow.body_origin).toBe('crawled');
      expect(getServerStateWatermark()).toBe(baselineWatermark);

      // Undo returns pre-write and post-write watermarks, revisions, lineage, and anchors
      currentClock = t0 + 120_000;
      const undone = undoArticleState({
        operationId: saveRes.operationId,
        stateHistoryAnchor: saveRes.operationId,
      });
      expect(undone).toMatchObject({
        restoredArticleIds: ['art-saved-wm'],
        conflicts: [],
        previousServerStateAt: baselineWatermark,
        serverStateAt: t0 + 120_000,
        previousServerRevision: saveRes.serverRevision,
        stateLineageId: lineageRow!.value,
        previousStateHistoryAnchor: saveRes.operationId,
        stateAnchorPresent: true,
      });
      expect(undone.serverRevision).toBeGreaterThan(saveRes.serverRevision);
      expect(undone.stateHistoryAnchor).toBeTruthy();
      expect(undone.stateHistoryAnchor).not.toBe(saveRes.operationId);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('promotes cleared rows on pre-clear and retried open, read, and save into /history with user_interactions and accepts convergent offline save/unsave with HTTP 200', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { clearFeedArticles } =
      await import('#lib/server/feed-management.ts');
    const { buildHistoryVisibleWhereClause } =
      await import('#lib/server/history.ts');
    const { applyArticleState, getArticleState } =
      await import('./article-state');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');
    const { buildInteractionRequest, requeueBlockedMutations } =
      await import('#lib/offline/outbox.ts');
    const { mutationDedupeKey } = await import('#lib/offline/state.ts');

    const db = getDb();
    const t0 = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-clear-promo',
      'https://example.com/clear-promo.xml',
      'Clear Promotion Feed',
      t0 - 20_000,
      t0 - 20_000,
    );
    const insertArt = db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const id of [
      'pre-clear-open-visible',
      'pre-clear-open-hoo',
      'pre-clear-read',
      'pre-clear-save',
      'retry-clear-open',
      'retry-clear-read',
      'conv-save',
      'conv-unsave',
      'passive-open-hidden',
    ]) {
      insertArt.run(
        id,
        'feed-clear-promo',
        `https://example.com/${id}`,
        id,
        t0 - 20_000,
        t0 - 20_000,
        t0 - 20_000,
      );
    }

    const preClearQueuedAt = t0 - 10_000;
    clearFeedArticles('feed-clear-promo');

    // 1. Pre-clear offline open (hideOnOpen=false & hideOnOpen=true), read, and save promote with HTTP 200 and zero 409s
    for (const item of [
      {
        id: 'pre-clear-open-visible',
        type: 'open' as const,
        hideOnOpen: false,
      },
      { id: 'pre-clear-open-hoo', type: 'open' as const, hideOnOpen: true },
      { id: 'pre-clear-read', type: 'read' as const },
      { id: 'pre-clear-save', type: 'save' as const },
    ]) {
      const res = await postInteraction({
        request: new Request(
          'http://localhost/api/interactions',
          buildInteractionRequest({
            id: `mut-${item.id}`,
            idempotencyKey: `offline:${item.id}`,
            scope: 'admin',
            articleId: item.id,
            type: item.type,
            ...(item.hideOnOpen !== undefined
              ? { hideOnOpen: item.hideOnOpen }
              : {}),
            dedupeKey: mutationDedupeKey(item.id, item.type),
            sequence: 1,
            queuedAt: preClearQueuedAt,
            attempts: 0,
            nextAttemptAt: preClearQueuedAt,
            state: 'pending',
          }),
        ),
        locals: { sessionId: 'sess' },
      } as never);
      expect(res.status, `expected 200 for ${item.id}`).toBe(200);
    }

    expect(getArticleState('pre-clear-open-visible')).toMatchObject({
      read: true,
      hidden: false,
      clearedAt: null,
    });
    expect(getArticleState('pre-clear-open-hoo')).toMatchObject({
      read: true,
      hidden: true,
      clearedAt: null,
    });
    expect(getArticleState('pre-clear-read')).toMatchObject({
      read: true,
      hidden: false,
      clearedAt: null,
    });
    expect(getArticleState('pre-clear-save')).toMatchObject({
      saved: true,
      clearedAt: null,
    });

    // 2. Retried conflicted open and read on cleared rows reset cleared_at, record user_interactions, and show in /history
    const [retriedOpen, retriedRead] = requeueBlockedMutations(
      [
        {
          id: 'mut-retry-open',
          idempotencyKey: 'offline:retry-clear-open',
          scope: 'admin',
          articleId: 'retry-clear-open',
          type: 'open',
          hideOnOpen: true,
          dedupeKey: mutationDedupeKey('retry-clear-open', 'open'),
          sequence: 2,
          queuedAt: preClearQueuedAt,
          attempts: 1,
          nextAttemptAt: preClearQueuedAt,
          state: 'conflict',
          blockedStatus: 409,
        },
        {
          id: 'mut-retry-read',
          idempotencyKey: 'offline:retry-clear-read',
          scope: 'admin',
          articleId: 'retry-clear-read',
          type: 'read',
          dedupeKey: mutationDedupeKey('retry-clear-read', 'read'),
          sequence: 3,
          queuedAt: preClearQueuedAt,
          attempts: 1,
          nextAttemptAt: preClearQueuedAt,
          state: 'conflict',
          blockedStatus: 409,
        },
      ],
      t0 + 5_000,
    );

    for (const mut of [retriedOpen, retriedRead]) {
      const res = await postInteraction({
        request: new Request(
          'http://localhost/api/interactions',
          buildInteractionRequest(mut),
        ),
        locals: { sessionId: 'sess' },
      } as never);
      expect(res.status).toBe(200);
    }

    const historyIds = (
      db
        .prepare(
          `SELECT a.id FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.feed_id = 'feed-clear-promo'
             AND ${buildHistoryVisibleWhereClause('a')}
           ORDER BY a.id ASC`,
        )
        .all() as Array<{ id: string }>
    ).map((row) => row.id);
    expect(historyIds).toEqual([
      'pre-clear-open-hoo',
      'pre-clear-open-visible',
      'pre-clear-read',
      'retry-clear-open',
      'retry-clear-read',
    ]);

    for (const [articleId, expectedType] of [
      ['pre-clear-open-visible', 'open'],
      ['pre-clear-open-hoo', 'open'],
      ['pre-clear-read', 'read'],
      ['retry-clear-open', 'open'],
      ['retry-clear-read', 'read'],
    ] as const) {
      const count = db
        .prepare(
          'SELECT COUNT(*) AS c FROM user_interactions WHERE article_id = ? AND interaction_type = ?',
        )
        .get(articleId, expectedType) as { c: number };
      expect(count.c, `interaction ${expectedType} for ${articleId}`).toBe(1);
    }

    // 3. Convergent offline save & unsave (and passive open on explicitly hidden uncleared row) return HTTP 200
    // Clear cleared_at on conv-save, conv-unsave, passive-open-hidden first to make them uncleared
    applyArticleState({
      articleIds: ['conv-save', 'conv-unsave', 'passive-open-hidden'],
      action: 'restore',
    });
    applyArticleState({ articleIds: ['conv-save'], action: 'save' });
    applyArticleState({ articleIds: ['conv-unsave'], action: 'save' });
    applyArticleState({ articleIds: ['conv-unsave'], action: 'unsave' });
    applyArticleState({ articleIds: ['passive-open-hidden'], action: 'hide' });

    for (const item of [
      { id: 'conv-save', type: 'save' as const },
      { id: 'conv-unsave', type: 'unsave' as const },
      { id: 'passive-open-hidden', type: 'open' as const, hideOnOpen: false },
    ]) {
      const res = await postInteraction({
        request: new Request(
          'http://localhost/api/interactions',
          buildInteractionRequest({
            id: `mut-${item.id}`,
            idempotencyKey: `offline:${item.id}`,
            scope: 'admin',
            articleId: item.id,
            type: item.type,
            ...(item.hideOnOpen !== undefined
              ? { hideOnOpen: item.hideOnOpen }
              : {}),
            dedupeKey: mutationDedupeKey(item.id, item.type),
            sequence: 10,
            queuedAt: preClearQueuedAt,
            attempts: 0,
            nextAttemptAt: preClearQueuedAt,
            state: 'pending',
          }),
        ),
        locals: { sessionId: 'sess' },
      } as never);
      expect(res.status, `convergent 200 for ${item.id}`).toBe(200);
    }
    expect(getArticleState('conv-save')?.saved).toBe(true);
    expect(getArticleState('conv-unsave')?.saved).toBe(false);
    expect(getArticleState('passive-open-hidden')).toMatchObject({
      hidden: true,
    });
  });

  it('restores articles.cleared_at when undoing promotions on cleared articles so hide reason stays cleared and recovery excludes them', async () => {
    const {
      applyArticleState,
      getArticleState,
      listRecoveryArticles,
      undoArticleState,
    } = await import('#lib/server/article-state.ts');
    const { getArticleHideReason } = await import('#lib/server/preferences.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const t0 = Date.now() - 10_000;
    const clearedAt = t0 + 1_000;

    db.prepare(
      `INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-clear-undo', 'https://clear-undo.example/rss', 'Clear Undo Feed', 1, ?, ?)`,
    ).run(t0, t0);

    const insertCleared = db.prepare(
      `INSERT OR REPLACE INTO articles (
         id, feed_id, url, title, read, read_at, saved, saved_at,
         hidden, hidden_at, cleared_at, rejected, rejected_at,
         thumbs_up, boosted, thumbs_down, state_version,
         published_at, fetched_at, created_at, updated_at
       ) VALUES (?, 'feed-clear-undo', ?, ?, 1, ?, 0, NULL, 1, ?, ?, 0, NULL, 0, 0, 0, 2, ?, ?, ?, ?)`,
    );

    const cases: Array<{
      id: string;
      action:
        'open' | 'read' | 'save' | 'restore' | 'unhide' | 'boost' | 'reject';
      hideOnOpen?: boolean;
    }> = [
      { id: 'clear-undo-open-visible', action: 'open', hideOnOpen: false },
      { id: 'clear-undo-open-hoo', action: 'open', hideOnOpen: true },
      { id: 'clear-undo-read', action: 'read' },
      { id: 'clear-undo-save', action: 'save' },
      { id: 'clear-undo-restore', action: 'restore' },
      { id: 'clear-undo-unhide', action: 'unhide' },
      { id: 'clear-undo-boost', action: 'boost' },
      { id: 'clear-undo-reject', action: 'reject' },
    ];

    for (const item of cases) {
      insertCleared.run(
        item.id,
        `https://clear-undo.example/${item.id}`,
        `Story ${item.id}`,
        clearedAt,
        clearedAt,
        clearedAt,
        t0,
        t0,
        t0,
        clearedAt,
      );
      expect(getArticleHideReason(item.id, db)).toBe('cleared');

      const op = applyArticleState({
        articleIds: [item.id],
        action: item.action,
        ...(item.hideOnOpen !== undefined
          ? { hideOnOpen: item.hideOnOpen }
          : {}),
      });
      expect(getArticleState(item.id)?.clearedAt).toBeNull();

      undoArticleState(op.operationId);

      const restoredState = getArticleState(item.id);
      expect(restoredState, `restored state for ${item.action}`).toMatchObject({
        read: true,
        hidden: true,
        clearedAt,
      });
      expect(
        getArticleHideReason(item.id, db),
        `hide reason after undo of ${item.action}`,
      ).toBe('cleared');
    }

    const recovery = listRecoveryArticles({
      reason: 'all',
      feedId: 'feed-clear-undo',
      includeCounts: true,
    });
    expect(recovery.articles).toEqual([]);
    expect(recovery.reasonCounts).toMatchObject({
      all: 0,
      manual_hide: 0,
      rejected: 0,
      hide_on_open: 0,
      preference_model: 0,
    });

    // Edge case: auto-hide divergence restoring hidden=false must clear cleared_at to null
    insertCleared.run(
      'clear-undo-divergence',
      'https://clear-undo.example/divergence',
      'Story Divergence',
      clearedAt,
      clearedAt,
      clearedAt,
      t0,
      t0,
      t0,
      clearedAt,
    );
    const saveClearedOp = applyArticleState({
      articleIds: ['clear-undo-divergence'],
      action: 'save',
    });
    expect(getArticleState('clear-undo-divergence')).toMatchObject({
      saved: true,
      hidden: true,
      clearedAt: null,
    });

    // Simulate preference_model auto-hide retraction flipping current.hidden to 0 after the save operation
    const divergenceAt = Date.now() + 1_000;
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, 'hide', ?, ?)`,
    ).run(
      'auto-hide-retracted-divergence',
      'clear-undo-divergence',
      t0,
      JSON.stringify({
        auto: true,
        reason: 'preference_model',
        undone_at: divergenceAt,
      }),
    );
    db.prepare(
      'UPDATE articles SET hidden = 0, hidden_at = NULL, state_version = state_version + 1 WHERE id = ?',
    ).run('clear-undo-divergence');

    undoArticleState(saveClearedOp.operationId);
    expect(getArticleState('clear-undo-divergence')).toMatchObject({
      saved: false,
      hidden: false,
      hiddenAt: null,
      clearedAt: null,
    });
    expect(getArticleHideReason('clear-undo-divergence', db)).toBeNull();
  });

  it('generalizes offline:<key> aliasing across all actions, scopes batch replays to requested articleIds, and rejects stale queuedAt against newer edits', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getArticleState } = await import('./article-state');
    const { POST: postArticleState } =
      await import('../../routes/api/article-state/+server');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');
    const { OFFLINE_PROTOCOL_HEADER, OFFLINE_PROTOCOL_VERSION } =
      await import('#lib/server/auth/csrf.ts');
    const offlineHeaders = (key: string) => ({
      'Content-Type': 'application/json',
      [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
      'X-Offline-Idempotency-Key': key,
    });

    const db = getDb();
    const t0 = Date.now() - 60_000;
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-alias-gen',
      'https://example.com/alias-gen.xml',
      'Alias Gen Feed',
      t0,
      t0,
    );
    const insertArt = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, saved, hidden, thumbs_up, thumbs_down, rejected, published_at, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-alias-gen', ?, ?, 0, 0, ?, 0, 0, 0, ?, ?, ?, ?)`,
    );
    for (const id of [
      'alias-triage-save',
      'alias-single-restore',
      'alias-batch-hit-1',
      'alias-batch-hit-2',
      'alias-batch-miss-1',
      'alias-batch-miss-2',
      'alias-stale-409',
    ]) {
      insertArt.run(
        id,
        `https://example.com/${id}`,
        `Story ${id}`,
        id.includes('restore') || id.includes('batch') ? 1 : 0,
        t0,
        t0,
        t0,
        t0,
      );
    }

    // 1. Timed-out online triage save + single-article recovery restore deduplicate on offline:<key> replay
    const saveKey = 'alias-triage-save:req-1';
    const onlineSaveRes = await postArticleState({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': saveKey,
        },
        body: JSON.stringify({
          articleId: 'alias-triage-save',
          action: 'save',
          idempotencyKey: saveKey,
          queuedAt: t0 + 1_000,
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(onlineSaveRes.status).toBe(200);
    const onlineSaveBody = (await onlineSaveRes.json()) as {
      operationId: string;
    };

    const replaySaveRes = await postInteraction({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: offlineHeaders(saveKey),
        body: JSON.stringify({
          articleId: 'alias-triage-save',
          type: 'save',
          queuedAt: t0 + 1_000,
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(replaySaveRes.status).toBe(200);
    const replaySaveBody = (await replaySaveRes.json()) as {
      idempotent?: boolean;
      operationId: string;
    };
    expect(replaySaveBody.idempotent).toBe(true);
    expect(replaySaveBody.operationId).toBe(onlineSaveBody.operationId);

    const restoreKey = 'alias-single-restore:req-1';
    const onlineRestoreRes = await postArticleState({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': restoreKey,
        },
        body: JSON.stringify({
          articleIds: ['alias-single-restore'],
          action: 'restore',
          idempotencyKey: restoreKey,
          queuedAt: t0 + 1_500,
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(onlineRestoreRes.status).toBe(200);
    const onlineRestoreBody = (await onlineRestoreRes.json()) as {
      operationId: string;
    };

    const replayRestoreRes = await postInteraction({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: offlineHeaders(restoreKey),
        body: JSON.stringify({
          articleId: 'alias-single-restore',
          type: 'restore',
          queuedAt: t0 + 1_500,
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(replayRestoreRes.status).toBe(200);
    const replayRestoreBody = (await replayRestoreRes.json()) as {
      idempotent?: boolean;
      operationId: string;
    };
    expect(replayRestoreBody.idempotent).toBe(true);
    expect(replayRestoreBody.operationId).toBe(onlineRestoreBody.operationId);

    // 2. Multi-article recovery batch that succeeded on server deduplicates each article on replay
    const batchHitKey = 'recovery-restore-2:hit-batch';
    const batchHitOnline = await postArticleState({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': batchHitKey,
        },
        body: JSON.stringify({
          articleIds: ['alias-batch-hit-1', 'alias-batch-hit-2'],
          action: 'restore',
          idempotencyKey: batchHitKey,
          queuedAt: t0 + 2_000,
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(batchHitOnline.status).toBe(200);
    const batchHitBody = (await batchHitOnline.json()) as {
      operationId: string;
    };

    for (const articleId of ['alias-batch-hit-1', 'alias-batch-hit-2']) {
      const replayRes = await postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: offlineHeaders(batchHitKey),
          body: JSON.stringify({
            articleId,
            type: 'restore',
            queuedAt: t0 + 2_000,
          }),
        }),
        locals: { sessionId: 'sess' },
      } as never);
      expect(replayRes.status).toBe(200);
      const body = (await replayRes.json()) as {
        idempotent?: boolean;
        operationId: string;
        changes?: Array<{ articleId: string }>;
      };
      expect(body.idempotent).toBe(true);
      expect(body.operationId).toBe(batchHitBody.operationId);
      expect(body.changes?.map((c) => c.articleId)).toEqual([articleId]);
    }

    // 3. Multi-article recovery batch that NEVER reached server replays every article independently without false deduplication
    const batchMissKey = 'recovery-restore-2:miss-batch';
    const miss1Res = await postInteraction({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: offlineHeaders(batchMissKey),
        body: JSON.stringify({
          articleId: 'alias-batch-miss-1',
          type: 'restore',
          queuedAt: t0 + 3_000,
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(miss1Res.status).toBe(200);
    const miss1Body = (await miss1Res.json()) as { idempotent?: boolean };
    expect(miss1Body.idempotent).toBe(false);
    expect(getArticleState('alias-batch-miss-1')?.hidden).toBe(false);
    expect(getArticleState('alias-batch-miss-2')?.hidden).toBe(true);

    const miss2Res = await postInteraction({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: offlineHeaders(batchMissKey),
        body: JSON.stringify({
          articleId: 'alias-batch-miss-2',
          type: 'restore',
          queuedAt: t0 + 3_000,
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(miss2Res.status).toBe(200);
    const miss2Body = (await miss2Res.json()) as { idempotent?: boolean };
    expect(miss2Body.idempotent).toBe(false);
    expect(getArticleState('alias-batch-miss-2')?.hidden).toBe(false);

    // Replaying miss-2 again now deduplicates idempotently
    const miss2DupRes = await postInteraction({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: offlineHeaders(batchMissKey),
        body: JSON.stringify({
          articleId: 'alias-batch-miss-2',
          type: 'restore',
          queuedAt: t0 + 3_000,
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(miss2DupRes.status).toBe(200);
    expect(
      ((await miss2DupRes.json()) as { idempotent?: boolean }).idempotent,
    ).toBe(true);

    // 4. Stale pre-flight queuedAt is rejected with HTTP 409 when another device edited the article more recently
    const originalQueuedAt = Date.now() - 20_000;
    const newerDeviceRes = await postArticleState({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleId: 'alias-stale-409',
          action: 'hide',
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(newerDeviceRes.status).toBe(200);
    expect(getArticleState('alias-stale-409')?.hidden).toBe(true);

    const staleReplayRes = await postInteraction({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: offlineHeaders('alias-stale-409:timed-out-restore'),
        body: JSON.stringify({
          articleId: 'alias-stale-409',
          type: 'restore',
          queuedAt: originalQueuedAt,
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(staleReplayRes.status).toBe(409);
    expect(getArticleState('alias-stale-409')?.hidden).toBe(true);

    // Confirm history row counts stayed deduplicated for the batch-hit articles
    const batchHitHistoryCount = db
      .prepare(
        'SELECT COUNT(*) AS c FROM article_state_history WHERE article_id IN (?, ?)',
      )
      .get('alias-batch-hit-1', 'alias-batch-hit-2') as { c: number };
    expect(batchHitHistoryCount.c).toBe(2);
  });

  it('preserves cleared_at when undoing save on history-cleared and legacy unhidden cleared articles and preserves cleared hides on unread', async () => {
    const {
      applyArticleState,
      getArticleState,
      listRecoveryArticles,
      undoArticleState,
    } = await import('#lib/server/article-state.ts');
    const { clearFeedArticles } =
      await import('#lib/server/feed-management.ts');
    const { clearHistoryArticles, listHistoryArticles } =
      await import('#lib/server/history.ts');
    const { getArticleHideReason } = await import('#lib/server/preferences.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const t0 = Date.now() - 20_000;
    const feedId = 'feed-history-undo-unread';

    db.prepare(
      `INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES (?, 'https://history-undo-unread.example/rss', 'History Undo Unread Feed', 1, ?, ?)`,
    ).run(feedId, t0, t0);

    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles (
         id, feed_id, url, title, read, read_at, saved, saved_at,
         hidden, hidden_at, cleared_at, rejected, rejected_at,
         thumbs_up, boosted, thumbs_down, state_version,
         published_at, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, 0, 0, 0, 1, ?, ?, ?, ?)`,
    );

    // 1. Newly history-cleared article (via clearHistoryArticles -> hidden=1, cleared_at!=null)
    insertArticle.run(
      'hc-undo-save',
      feedId,
      'https://history-undo-unread.example/hc-undo-save',
      'History Cleared Undo Save',
      1,
      t0,
      0,
      null,
      null,
      0,
      null,
      t0,
      t0,
      t0,
      t0,
    );
    // 2. Newly history-cleared article that will be marked unread
    insertArticle.run(
      'hc-mark-unread',
      feedId,
      'https://history-undo-unread.example/hc-mark-unread',
      'History Cleared Mark Unread',
      1,
      t0,
      0,
      null,
      null,
      0,
      null,
      t0,
      t0,
      t0,
      t0,
    );
    expect(clearHistoryArticles({ feedId })).toEqual({
      cleared: 2,
      preservedSaved: 0,
    });

    // 3. Legacy unhidden cleared article (hidden=0, read=1, cleared_at!=null)
    const legacyClearedAt = t0 + 2_000;
    insertArticle.run(
      'hc-legacy-undo-save',
      feedId,
      'https://history-undo-unread.example/hc-legacy-undo-save',
      'Legacy Unhidden Cleared Undo Save',
      1,
      t0,
      0,
      null,
      legacyClearedAt,
      0,
      null,
      t0,
      t0,
      t0,
      legacyClearedAt,
    );

    // Save + undo on newly history-cleared article preserves cleared_at and hidden=1
    const newlyClearedBefore = getArticleState('hc-undo-save');
    expect(newlyClearedBefore?.hidden).toBe(true);
    expect(newlyClearedBefore?.clearedAt).not.toBeNull();
    const saveNewOp = applyArticleState({
      articleIds: ['hc-undo-save'],
      action: 'save',
    });
    expect(getArticleState('hc-undo-save')).toMatchObject({
      saved: true,
      clearedAt: null,
    });
    undoArticleState(saveNewOp.operationId);
    expect(getArticleState('hc-undo-save')).toMatchObject({
      saved: false,
      hidden: true,
      clearedAt: newlyClearedBefore?.clearedAt,
    });
    expect(getArticleHideReason('hc-undo-save', db)).toBe('cleared');

    // Save + undo on legacy unhidden cleared article preserves cleared_at so it stays out of /history
    const saveLegacyOp = applyArticleState({
      articleIds: ['hc-legacy-undo-save'],
      action: 'save',
    });
    expect(getArticleState('hc-legacy-undo-save')).toMatchObject({
      saved: true,
      clearedAt: null,
    });
    undoArticleState(saveLegacyOp.operationId);
    expect(getArticleState('hc-legacy-undo-save')).toMatchObject({
      saved: false,
      hidden: false,
      clearedAt: legacyClearedAt,
    });

    expect(listHistoryArticles({ feedId }).articles).toEqual([]);
    expect(
      listRecoveryArticles({ reason: 'all', feedId, includeCounts: true })
        .articles,
    ).toEqual([]);

    // Marking a history-cleared article unread keeps hidden=1 and cleared_at intact
    const historyClearedBeforeUnread = getArticleState('hc-mark-unread');
    expect(historyClearedBeforeUnread?.clearedAt).not.toBeNull();
    const unreadHistoryOp = applyArticleState({
      articleIds: ['hc-mark-unread'],
      action: 'unread',
    });
    expect(getArticleState('hc-mark-unread')).toMatchObject({
      read: false,
      readAt: null,
      hidden: true,
      clearedAt: historyClearedBeforeUnread?.clearedAt,
    });
    expect(getArticleHideReason('hc-mark-unread', db)).toBe('cleared');

    // Undoing unread restores read=true while keeping hidden=1 and cleared_at
    undoArticleState(unreadHistoryOp.operationId);
    expect(getArticleState('hc-mark-unread')).toMatchObject({
      read: true,
      hidden: true,
      clearedAt: historyClearedBeforeUnread?.clearedAt,
    });

    // Explicitly restoring a history-cleared article unhides it and clears cleared_at
    applyArticleState({
      articleIds: ['hc-mark-unread'],
      action: 'restore',
    });
    expect(getArticleState('hc-mark-unread')).toMatchObject({
      hidden: false,
      hiddenAt: null,
      clearedAt: null,
    });

    // Feed-cleared article marked unread also preserves hidden=1 and cleared_at
    insertArticle.run(
      'fc-mark-unread',
      feedId,
      'https://history-undo-unread.example/fc-mark-unread',
      'Feed Cleared Mark Unread',
      0,
      null,
      0,
      null,
      null,
      0,
      null,
      t0,
      t0,
      t0,
      t0,
    );
    expect(clearFeedArticles(feedId)).toEqual({
      cleared: 1,
      preservedSaved: 0,
    });
    const feedClearedBeforeUnread = getArticleState('fc-mark-unread');
    expect(feedClearedBeforeUnread).toMatchObject({
      read: true,
      hidden: true,
    });
    expect(feedClearedBeforeUnread?.clearedAt).not.toBeNull();

    applyArticleState({
      articleIds: ['fc-mark-unread'],
      action: 'unread',
    });
    expect(getArticleState('fc-mark-unread')).toMatchObject({
      read: false,
      readAt: null,
      hidden: true,
      clearedAt: feedClearedBeforeUnread?.clearedAt,
    });
    expect(getArticleHideReason('fc-mark-unread', db)).toBe('cleared');
  });

  it('skips ranking refresh and wakePoller when undoing markArticlesReadByScope, but refreshes when undoing feedback actions', async () => {
    const { applyArticleState, markArticlesReadByScope, undoArticleState } =
      await import('./article-state');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const { wakePoller } = await import('./poller');

    const db = testDb.db;
    db.prepare(
      `UPDATE articles
       SET author = 'Author A',
           categories = '["systems"]',
           heuristic_score = 0.5,
           combined_score = 0.74
       WHERE id IN ('state-a', 'state-b')`,
    ).run();

    // 1. Non-feedback scoped mark-read undo should not refresh ranking or wake poller
    vi.mocked(wakePoller).mockClear();
    const revBeforeScoped = getRankingFeedbackRevision();
    const scopedResult = markArticlesReadByScope({ feedId: 'feed-state' });
    expect(scopedResult.markedCount).toBe(2);
    expect(scopedResult.operationId).toBeTypeOf('string');
    if (!scopedResult.operationId) {
      throw new Error('Expected operationId from markArticlesReadByScope');
    }

    const undoneScoped = undoArticleState(scopedResult.operationId);
    expect(undoneScoped.restoredArticleIds).toHaveLength(2);
    expect(undoneScoped.conflicts).toEqual([]);
    expect(getRankingFeedbackRevision()).toBe(revBeforeScoped);
    expect(wakePoller).not.toHaveBeenCalled();
    expect(
      db
        .prepare(
          `SELECT read, combined_score
           FROM articles
           WHERE id = 'state-a'`,
        )
        .get(),
    ).toEqual({
      read: 0,
      combined_score: 0.74,
    });

    // 2. Feedback-bearing actions ('read', 'hide', 'save', 'reject', 'unread') still trigger ranking refresh on undo
    const feedbackActions = ['read', 'hide', 'save', 'reject'] as const;
    for (const action of feedbackActions) {
      const applyOp = applyArticleState({
        articleIds: ['state-a'],
        action,
      });
      vi.mocked(wakePoller).mockClear();
      const revBeforeUndo = getRankingFeedbackRevision();
      const undoOp = undoArticleState(applyOp.operationId);
      expect(undoOp.restoredArticleIds).toEqual(['state-a']);
      expect(undoOp.conflicts).toEqual([]);
      expect(getRankingFeedbackRevision()).toBe(revBeforeUndo + 1);
      expect(wakePoller).toHaveBeenCalledTimes(1);
    }

    // Seed read=1 via scoped mark-read so 'unread' is a state change with no prior user_interactions
    const readForUnread = markArticlesReadByScope({ feedId: 'feed-state' });
    expect(readForUnread.markedCount).toBe(2);
    const unreadOp = applyArticleState({
      articleIds: ['state-a'],
      action: 'unread',
    });
    vi.mocked(wakePoller).mockClear();
    const revBeforeUnreadUndo = getRankingFeedbackRevision();
    const undoUnreadOp = undoArticleState(unreadOp.operationId);
    expect(undoUnreadOp.restoredArticleIds).toEqual(['state-a']);
    expect(undoUnreadOp.conflicts).toEqual([]);
    expect(getRankingFeedbackRevision()).toBe(revBeforeUnreadUndo + 1);
    expect(wakePoller).toHaveBeenCalledTimes(1);
  });

  it('scopes clustered reject, hide, read, and undo feedback to feedbackArticleIds and validates input', async () => {
    const { POST: postArticleState } =
      await import('../../routes/api/article-state/+server');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const { getArticleHideReasonsMap } = await import('./preferences');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    // Seed 4 feeds with 1 clustered copy each + 1 unrelated unread article sharing topic/entity
    const feedIds = ['c-feed-1', 'c-feed-2', 'c-feed-3', 'c-feed-4'];
    const insertFeed = db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    );
    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, content, summary, categories,
         published_at, fetched_at, heuristic_score, combined_score,
         read, saved, hidden, thumbs_up, thumbs_down, rejected, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, '', '', '[]', ?, ?, 50, 0.72, 0, 0, 0, 0, 0, 0, ?, ?)`,
    );
    const insertAiMeta = db.prepare(
      `INSERT INTO article_ai_metadata (
         id, article_id, summary, topics, entities, analysis_status, processed_at, created_at
       ) VALUES (?, ?, '', ?, ?, 'ready', ?, ?)`,
    );
    for (let i = 0; i < feedIds.length; i += 1) {
      const fId = feedIds[i];
      insertFeed.run(
        fId,
        `https://${fId}.example/rss`,
        `Cluster Feed ${i + 1}`,
        now,
        now,
      );
      insertArticle.run(
        `cluster-${i + 1}`,
        fId,
        `guid-cluster-${i + 1}`,
        `https://${fId}.example/story`,
        'Chip Launch Story',
        now,
        now,
        now,
        now,
      );
      insertAiMeta.run(
        `meta-cluster-${i + 1}`,
        `cluster-${i + 1}`,
        '["AI Hardware"]',
        '["Acme Chips"]',
        now,
        now,
      );
    }
    insertArticle.run(
      'related-unread',
      'c-feed-2',
      'guid-related-unread',
      'https://c-feed-2.example/related',
      'Related AI Hardware Analysis',
      now,
      now,
      now,
      now,
    );
    insertAiMeta.run(
      'meta-related-unread',
      'related-unread',
      '["AI Hardware"]',
      '["Acme Chips"]',
      now,
      now,
    );

    const clusterIds = ['cluster-1', 'cluster-2', 'cluster-3', 'cluster-4'];

    // Validation: non-array or non-string feedbackArticleIds returns 400
    const badRes1 = await postArticleState({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          articleIds: clusterIds,
          action: 'hide',
          feedbackArticleIds: 'cluster-1',
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(badRes1.status).toBe(400);

    const badRes2 = await postArticleState({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          articleIds: clusterIds,
          action: 'hide',
          feedbackArticleIds: ['cluster-1', 42],
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(badRes2.status).toBe(400);

    // 1. Clustered reject via POST /api/article-state with feedbackArticleIds: ['cluster-1']
    const rejectRes = await postArticleState({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          articleIds: clusterIds,
          action: 'reject',
          feedbackArticleIds: ['cluster-1'],
        }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(rejectRes.status).toBe(200);
    const rejectJson = (await rejectRes.json()) as {
      operationId: string;
      changes: Array<{ articleId: string; changed: boolean }>;
    };
    expect(rejectJson.changes.map((c) => c.articleId)).toEqual(clusterIds);

    // All 4 articles are rejected and hidden in one operationId
    const rejectedRows = db
      .prepare(
        `SELECT id, rejected, thumbs_down, hidden FROM articles
         WHERE id IN ('cluster-1', 'cluster-2', 'cluster-3', 'cluster-4')
         ORDER BY id ASC`,
      )
      .all() as Array<{
      id: string;
      rejected: number;
      thumbs_down: number;
      hidden: number;
    }>;
    expect(rejectedRows).toEqual(
      clusterIds.map((id) => ({ id, rejected: 1, thumbs_down: 1, hidden: 1 })),
    );

    // Exactly 1 user_interactions row (for primary article only)
    const rejectInteractions = db
      .prepare(
        `SELECT article_id, interaction_type FROM user_interactions
         WHERE json_extract(metadata, '$.operation_id') = ?`,
      )
      .all(rejectJson.operationId) as Array<{
      article_id: string;
      interaction_type: string;
    }>;
    expect(rejectInteractions).toEqual([
      { article_id: 'cluster-1', interaction_type: 'thumbs_down' },
    ]);

    // Evidence count is 1 (not 4), and related unread article is NOT auto-hidden
    const topicPrefAfterReject = db
      .prepare(
        `SELECT evidence_count, raw_mass FROM user_preference_memory
         WHERE label = 'topic:ai_hardware'`,
      )
      .get() as { evidence_count: number; raw_mass: number };
    expect(topicPrefAfterReject.evidence_count).toBe(1);
    const relatedAfterReject = db
      .prepare('SELECT hidden FROM articles WHERE id = ?')
      .get('related-unread') as { hidden: number };
    expect(relatedAfterReject.hidden).toBe(0);

    // Propagated rejected copies still resolve as 'rejected'
    const rejectReasons = getArticleHideReasonsMap(clusterIds);
    for (const id of clusterIds) {
      expect(rejectReasons.get(id)).toBe('rejected');
    }

    // Undo restores all 4 articles and reverses the single primary preference delta
    const undoReject = undoArticleState(rejectJson.operationId);
    expect(undoReject.restoredArticleIds.sort()).toEqual(
      [...clusterIds].sort(),
    );
    const topicPrefAfterUndo = db
      .prepare(
        `SELECT evidence_count, raw_mass FROM user_preference_memory
         WHERE label = 'topic:ai_hardware'`,
      )
      .get() as { evidence_count: number; raw_mass: number } | undefined;
    expect(topicPrefAfterUndo?.evidence_count ?? 0).toBe(0);

    // 2. Clustered hide applies 1x negative raw_mass (0.06 vs 0.24) and resolves manual_hide for all 4
    const hideOp = applyArticleState({
      articleIds: clusterIds,
      action: 'hide',
      feedbackArticleIds: ['cluster-1'],
    });
    const hideInteractions = db
      .prepare(
        `SELECT article_id, interaction_type FROM user_interactions
         WHERE json_extract(metadata, '$.operation_id') = ?`,
      )
      .all(hideOp.operationId) as Array<{
      article_id: string;
      interaction_type: string;
    }>;
    expect(hideInteractions).toEqual([
      { article_id: 'cluster-1', interaction_type: 'hide' },
    ]);
    const topicPrefAfterHide = db
      .prepare(
        `SELECT evidence_count, raw_mass FROM user_preference_memory
         WHERE label = 'topic:ai_hardware'`,
      )
      .get() as { evidence_count: number; raw_mass: number };
    expect(topicPrefAfterHide.evidence_count).toBe(1);
    expect(topicPrefAfterHide.raw_mass).toBeCloseTo(0.06, 5);
    const hideReasons = getArticleHideReasonsMap(clusterIds);
    for (const id of clusterIds) {
      expect(hideReasons.get(id)).toBe('manual_hide');
    }
    undoArticleState(hideOp.operationId);

    // 3. Clustered read marks all 4 read and records positive feedback once for primary
    const readOp = applyArticleState({
      articleIds: clusterIds,
      action: 'read',
      feedbackArticleIds: ['cluster-1'],
    });
    const readInteractions = db
      .prepare(
        `SELECT article_id, interaction_type FROM user_interactions
         WHERE json_extract(metadata, '$.operation_id') = ?`,
      )
      .all(readOp.operationId) as Array<{
      article_id: string;
      interaction_type: string;
    }>;
    expect(readInteractions).toEqual([
      { article_id: 'cluster-1', interaction_type: 'read' },
    ]);
    undoArticleState(readOp.operationId);

    // 4. Empty feedbackArticleIds skips refreshRankingAfterFeedback while mutating state & history atomically
    const revBeforeEmpty = getRankingFeedbackRevision();
    const emptyFeedbackOp = applyArticleState({
      articleIds: ['cluster-2'],
      action: 'hide',
      feedbackArticleIds: [],
    });
    expect(emptyFeedbackOp.changes[0]?.after.hidden).toBe(true);
    expect(getRankingFeedbackRevision()).toBe(revBeforeEmpty);
    const emptyInteractions = db
      .prepare(
        `SELECT article_id FROM user_interactions
         WHERE json_extract(metadata, '$.operation_id') = ?`,
      )
      .all(emptyFeedbackOp.operationId);
    expect(emptyInteractions).toEqual([]);
    expect(getArticleHideReasonsMap(['cluster-2']).get('cluster-2')).toBe(
      'manual_hide',
    );
  });

  it('refreshes withdrawn cluster evidence even when no copy supplies new feedback', async () => {
    const { applyArticleState } = await import('./article-state');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const db = testDb.db;
    const now = Date.now();
    const insert = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, categories, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-state', ?, 'Shared chip launch', '["Technology"]', ?, ?, ?)`,
    );
    for (const id of ['voted', 'candidate', 'lead']) {
      insert.run(id, `https://example.com/${id}`, now, now, now);
    }
    const score = () =>
      (
        db
          .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
          .get('candidate') as {
          heuristic_score: number;
        }
      ).heuristic_score;

    applyArticleState({ articleIds: ['voted'], action: 'thumbs_up' });
    const boostedScore = score();
    const before = getRankingFeedbackRevision();
    applyArticleState({
      articleIds: ['voted'],
      action: 'reject',
      feedbackArticleIds: [],
    });
    expect(getRankingFeedbackRevision()).toBe(before + 1);
    expect(score()).toBeLessThan(boostedScore);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM user_interactions WHERE article_id = 'voted' AND interaction_type = 'thumbs_down'",
        )
        .get(),
    ).toEqual({ n: 0 });

    // A mixed batch already refreshes both withdrawn and newly learned features once.
    applyArticleState({ articleIds: ['voted'], action: 'restore' });
    applyArticleState({ articleIds: ['voted'], action: 'thumbs_up' });
    const mixedBefore = getRankingFeedbackRevision();
    applyArticleState({
      articleIds: ['voted', 'lead'],
      action: 'reject',
      feedbackArticleIds: ['lead'],
    });
    expect(getRankingFeedbackRevision()).toBe(mixedBefore + 1);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM user_interactions WHERE article_id = 'lead' AND interaction_type = 'thumbs_down'",
        )
        .get(),
    ).toEqual({ n: 1 });
    const mixedScore = score();
    const { updateHeuristicScores } = await import('./preferences');
    updateHeuristicScores(['candidate']);
    expect(score()).toBe(mixedScore);
  });

  it('skips preference feedback, score wipes, and undo refresh waves when skipFeedback is true on read batches', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const { wakePoller } = await import('./poller');

    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, author, categories, read, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-state', ?, ?, 'Author A', '["systems"]', 0, 55, 76, ?, ?, ?)`,
    ).run(
      'state-sibling',
      'https://example.com/state-sibling',
      'Sibling story',
      now,
      now,
      now,
    );
    db.prepare(
      `UPDATE articles
       SET author = 'Author A',
           categories = '["systems"]',
           heuristic_score = 50,
           combined_score = 74
       WHERE id IN ('state-a', 'state-b')`,
    ).run();

    vi.mocked(wakePoller).mockClear();
    const revBefore = getRankingFeedbackRevision();

    const batchOp = applyArticleState({
      articleIds: ['state-a', 'state-b'],
      action: 'read',
      skipFeedback: true,
    });

    expect(batchOp.changes.every((change) => change.changed)).toBe(true);
    expect(getRankingFeedbackRevision()).toBe(revBefore);
    expect(wakePoller).not.toHaveBeenCalled();
    expect(
      db.prepare('SELECT COUNT(*) AS c FROM user_interactions').get(),
    ).toEqual({ c: 0 });
    expect(
      db.prepare('SELECT COUNT(*) AS c FROM user_preference_memory').get(),
    ).toEqual({ c: 0 });
    expect(
      db
        .prepare(
          'SELECT COUNT(*) AS c FROM article_state_history WHERE operation_id = ?',
        )
        .get(batchOp.operationId),
    ).toEqual({ c: 2 });

    expect(
      db
        .prepare(
          `SELECT id, read, combined_score
           FROM articles
           WHERE id IN ('state-a', 'state-b', 'state-sibling')
           ORDER BY id`,
        )
        .all(),
    ).toEqual([
      { id: 'state-a', read: 1, combined_score: 74 },
      { id: 'state-b', read: 1, combined_score: 74 },
      { id: 'state-sibling', read: 0, combined_score: 76 },
    ]);

    vi.mocked(wakePoller).mockClear();
    const undone = undoArticleState(batchOp.operationId);
    expect(undone.restoredArticleIds.sort()).toEqual(['state-a', 'state-b']);
    expect(undone.conflicts).toEqual([]);
    expect(getRankingFeedbackRevision()).toBe(revBefore);
    expect(wakePoller).not.toHaveBeenCalled();
    expect(
      db
        .prepare(
          `SELECT id, read, combined_score
           FROM articles
           WHERE id IN ('state-a', 'state-b', 'state-sibling')
           ORDER BY id`,
        )
        .all(),
    ).toEqual([
      { id: 'state-a', read: 0, combined_score: 74 },
      { id: 'state-b', read: 0, combined_score: 74 },
      { id: 'state-sibling', read: 0, combined_score: 76 },
    ]);
  });

  it('validates skipFeedback as boolean on POST /api/article-state and only honors it for read actions', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: postArticleState } =
      await import('../../routes/api/article-state/+server');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');

    const db = getDb();
    db.prepare(
      `UPDATE articles
       SET heuristic_score = 50, combined_score = 72
       WHERE id IN ('state-a', 'state-b')`,
    ).run();

    const makeRequest = (body: Record<string, unknown>) =>
      new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    const badStringRes = await postArticleState({
      request: makeRequest({
        articleIds: ['state-a'],
        action: 'read',
        skipFeedback: 'true',
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(badStringRes.status).toBe(400);
    await expect(badStringRes.json()).resolves.toMatchObject({
      error: 'skipFeedback must be a boolean',
    });

    const badNumberRes = await postArticleState({
      request: makeRequest({
        articleIds: ['state-a'],
        action: 'hide',
        skipFeedback: 1,
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(badNumberRes.status).toBe(400);

    const revBeforeRead = getRankingFeedbackRevision();
    const okReadRes = await postArticleState({
      request: makeRequest({
        articleIds: ['state-a'],
        action: 'read',
        skipFeedback: true,
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(okReadRes.status).toBe(200);
    expect(getRankingFeedbackRevision()).toBe(revBeforeRead);
    expect(
      db
        .prepare('SELECT read, combined_score FROM articles WHERE id = ?')
        .get('state-a'),
    ).toEqual({ read: 1, combined_score: 72 });

    // Non-read actions ignore skipFeedback: true and still record feedback
    const okHideRes = await postArticleState({
      request: makeRequest({
        articleIds: ['state-b'],
        action: 'hide',
        skipFeedback: true,
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(okHideRes.status).toBe(200);
    expect(getRankingFeedbackRevision()).toBe(revBeforeRead + 1);
  });

  it('honors feedbackArticleIds for clustered online, offline replay, empty-feedback, and repeat open actions', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('./article-state');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const db = getDb();
    const now = Date.now();

    const insertFeed = db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    );
    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, content, summary, categories,
         published_at, fetched_at, heuristic_score, combined_score,
         read, saved, hidden, thumbs_up, thumbs_down, rejected, created_at, updated_at
       ) VALUES (?, ?, ?, ?, '', '', '[]', ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, ?, ?)`,
    );
    const insertAiMeta = db.prepare(
      `INSERT INTO article_ai_metadata (
         id, article_id, summary, topics, entities, analysis_status, processed_at, created_at
       ) VALUES (?, ?, '', ?, ?, 'ready', ?, ?)`,
    );

    const clusterSpec = [
      {
        id: 'open-c1',
        feedId: 'open-f1',
        topics: ['Quantum Chips', 'Primary Only Topic'],
        entities: ['Qubit Labs', 'Primary Only Entity'],
      },
      {
        id: 'open-c2',
        feedId: 'open-f2',
        topics: ['Quantum Chips', 'Sib2 Only Topic'],
        entities: ['Qubit Labs', 'Sib2 Only Entity'],
      },
      {
        id: 'open-c3',
        feedId: 'open-f3',
        topics: ['Quantum Chips', 'Sib3 Only Topic'],
        entities: ['Qubit Labs', 'Sib3 Only Entity'],
      },
      {
        id: 'open-c4',
        feedId: 'open-f4',
        topics: ['Quantum Chips', 'Sib4 Only Topic'],
        entities: ['Qubit Labs', 'Sib4 Only Entity'],
      },
    ];

    for (const item of clusterSpec) {
      insertFeed.run(
        item.feedId,
        `https://${item.feedId}.example/rss`,
        `Feed ${item.feedId}`,
        now,
        now,
      );
      insertArticle.run(
        item.id,
        item.feedId,
        `guid-${item.id}`,
        `https://${item.feedId}.example/story`,
        `Story ${item.id}`,
        now,
        now,
        0,
        0.72,
        now,
        now,
      );
      insertAiMeta.run(
        `meta-${item.id}`,
        item.id,
        JSON.stringify(item.topics),
        JSON.stringify(item.entities),
        now,
        now,
      );
    }

    // Unread article matching only sibling 2's unique topic/entity
    insertArticle.run(
      'unread-sib2-match',
      'open-f2',
      'guid-unread-sib2-match',
      'https://open-f2.example/sib2-match',
      'Sibling 2 Match',
      now,
      now,
      50,
      0.79,
      now,
      now,
    );
    insertAiMeta.run(
      'meta-unread-sib2-match',
      'unread-sib2-match',
      JSON.stringify(['Sib2 Only Topic']),
      JSON.stringify(['Sib2 Only Entity']),
      now,
      now,
    );

    const clusterIds = clusterSpec.map((item) => item.id);
    const revBeforeOnline = getRankingFeedbackRevision();

    // 1. Online clustered open with feedbackArticleIds: ['open-c1'] and hideOnOpen: true
    const onlineOp = applyArticleState({
      articleIds: clusterIds,
      action: 'open',
      feedbackArticleIds: ['open-c1'],
      hideOnOpen: true,
    });

    expect(getRankingFeedbackRevision()).toBe(revBeforeOnline + 1);

    // All 4 cluster articles transition to read and hidden, and siblings still get heuristic updates
    const clusterRows = db
      .prepare(
        `SELECT id, read, hidden, heuristic_score FROM articles
         WHERE id IN ('open-c1', 'open-c2', 'open-c3', 'open-c4')
         ORDER BY id ASC`,
      )
      .all() as Array<{
      id: string;
      read: number;
      hidden: number;
      heuristic_score: number;
    }>;
    expect(
      clusterRows.map(({ id, read, hidden }) => ({ id, read, hidden })),
    ).toEqual(clusterIds.map((id) => ({ id, read: 1, hidden: 1 })));
    for (const row of clusterRows) {
      expect(row.heuristic_score).toBeGreaterThan(0);
    }

    // Exactly 1 `open` interaction row (for open-c1), and auto-hide rows for all 4 siblings
    const openInteractions = db
      .prepare(
        `SELECT article_id FROM user_interactions
         WHERE json_extract(metadata, '$.operation_id') = ?
           AND interaction_type = 'open'`,
      )
      .all(onlineOp.operationId) as Array<{ article_id: string }>;
    expect(openInteractions).toEqual([{ article_id: 'open-c1' }]);

    const autoHideInteractions = db
      .prepare(
        `SELECT article_id,
                json_extract(metadata, '$.auto') AS auto_flag,
                json_extract(metadata, '$.reason') AS reason
         FROM user_interactions
         WHERE json_extract(metadata, '$.operation_id') = ?
           AND interaction_type = 'hide'
         ORDER BY article_id ASC`,
      )
      .all(onlineOp.operationId) as Array<{
      article_id: string;
      auto_flag: number;
      reason: string;
    }>;
    expect(autoHideInteractions).toEqual(
      clusterIds.map((id) => ({
        article_id: id,
        auto_flag: 1,
        reason: 'hide_on_open',
      })),
    );

    // Shared topic & entity receive 1x open positiveDelta (0.03 * 1.5 = 0.045, 0.03 * 1.2 = 0.036)
    const sharedTopicPref = db
      .prepare(
        `SELECT evidence_count, raw_mass FROM user_preference_memory
         WHERE label = 'topic:quantum_chips'`,
      )
      .get() as { evidence_count: number; raw_mass: number };
    expect(sharedTopicPref.evidence_count).toBe(1);
    expect(sharedTopicPref.raw_mass).toBeCloseTo(0.045, 5);

    const sharedEntityPref = db
      .prepare(
        `SELECT evidence_count, raw_mass FROM user_preference_memory
         WHERE label = 'entity:qubit_labs'`,
      )
      .get() as { evidence_count: number; raw_mass: number };
    expect(sharedEntityPref.evidence_count).toBe(1);
    expect(sharedEntityPref.raw_mass).toBeCloseTo(0.036, 5);

    const siblingOnlyPrefs = db
      .prepare(
        `SELECT label FROM user_preference_memory
         WHERE label IN (
           'topic:sib2_only_topic', 'entity:sib2_only_entity',
           'topic:sib3_only_topic', 'entity:sib3_only_entity',
           'topic:sib4_only_topic', 'entity:sib4_only_entity'
         )`,
      )
      .all();
    expect(siblingOnlyPrefs).toEqual([]);

    // Unrelated sibling-only matches retain their score.
    const sib2Match = db
      .prepare('SELECT combined_score FROM articles WHERE id = ?')
      .get('unread-sib2-match') as {
      combined_score: number | null;
    };
    expect(sib2Match).toEqual({ combined_score: 0.79 });

    // 2. Re-opening an already-read clustered article stays on repeatChangedIds with 0 new opens or rev bumps
    const revBeforeRepeat = getRankingFeedbackRevision();
    const repeatOp = applyArticleState({
      articleIds: clusterIds,
      action: 'open',
      feedbackArticleIds: ['open-c1'],
      hideOnOpen: false,
    });
    expect(getRankingFeedbackRevision()).toBe(revBeforeRepeat);
    expect(
      db
        .prepare(
          `SELECT article_id FROM user_interactions
           WHERE json_extract(metadata, '$.operation_id') = ?
             AND interaction_type = 'open'`,
        )
        .all(repeatOp.operationId),
    ).toEqual([]);

    // 3. Single unread sibling with feedbackArticleIds: [] marks read, updates heuristic score, 0 open rows, 0 rev bumps
    insertArticle.run(
      'empty-fb-sib',
      'open-f2',
      'guid-empty-fb-sib',
      'https://open-f2.example/empty-fb-sib',
      'Empty Feedback Sibling',
      now,
      now,
      0,
      0.74,
      now,
      now,
    );
    const revBeforeEmpty = getRankingFeedbackRevision();
    const emptyFbOp = applyArticleState({
      articleIds: ['empty-fb-sib'],
      action: 'open',
      feedbackArticleIds: [],
    });
    expect(getRankingFeedbackRevision()).toBe(revBeforeEmpty);
    const emptyFbRow = db
      .prepare('SELECT read, heuristic_score FROM articles WHERE id = ?')
      .get('empty-fb-sib') as {
      read: number;
      heuristic_score: number;
    };
    expect(emptyFbRow.read).toBe(1);
    expect(emptyFbRow.heuristic_score).toBeGreaterThan(0);
    expect(
      db
        .prepare(
          `SELECT article_id FROM user_interactions
           WHERE json_extract(metadata, '$.operation_id') = ?
             AND interaction_type = 'open'`,
        )
        .all(emptyFbOp.operationId),
    ).toEqual([]);

    // 4. Offline replay of 4 queued open mutations (primary omits feedbackArticleIds, siblings pass []) bumps revision once
    const offlineIds = ['off-c1', 'off-c2', 'off-c3', 'off-c4'];
    for (let i = 0; i < offlineIds.length; i += 1) {
      const id = offlineIds[i];
      const feedId = `open-f${i + 1}`;
      insertArticle.run(
        id,
        feedId,
        `guid-${id}`,
        `https://${feedId}.example/${id}`,
        `Offline Story ${i + 1}`,
        now,
        now,
        0,
        0.68,
        now,
        now,
      );
    }
    const revBeforeReplay = getRankingFeedbackRevision();
    applyArticleState({
      articleIds: ['off-c1'],
      action: 'open',
      idempotencyKey: 'offline:off-cluster-key',
    });
    for (const sibId of offlineIds.slice(1)) {
      applyArticleState({
        articleIds: [sibId],
        action: 'open',
        feedbackArticleIds: [],
        idempotencyKey: `offline:off-cluster-key:${sibId}`,
      });
    }
    expect(getRankingFeedbackRevision()).toBe(revBeforeReplay + 1);
    const replayedReads = db
      .prepare(
        `SELECT id, read FROM articles
         WHERE id IN ('off-c1', 'off-c2', 'off-c3', 'off-c4')
         ORDER BY id ASC`,
      )
      .all();
    expect(replayedReads).toEqual(offlineIds.map((id) => ({ id, read: 1 })));
    const replayedOpens = db
      .prepare(
        `SELECT article_id FROM user_interactions
         WHERE article_id IN ('off-c1', 'off-c2', 'off-c3', 'off-c4')
           AND interaction_type = 'open'`,
      )
      .all();
    expect(replayedOpens).toEqual([{ article_id: 'off-c1' }]);
  });

  it('expires aging unread articles respecting global default, per-feed overrides, opt-out 0, saved protection, fetched_at fallback, and zero preference feedback', async () => {
    const { expireAgingUnreadArticles, getServerStateRevision } =
      await import('./article-state');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const db = getDb();
    const dayMs = 86_400_000;
    const now = 1_760_000_000_000;

    // Clean baseline
    db.exec(`
      DELETE FROM article_ai_metadata;
      DELETE FROM article_state_history;
      DELETE FROM user_interactions;
      DELETE FROM articles;
      DELETE FROM feeds;
    `);

    const insertFeed = db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, auto_mark_read_days, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, ?)`,
    );
    // Inherits global default (NULL)
    insertFeed.run(
      'exp-global',
      'https://exp-global.example/rss',
      'Global Feed',
      null,
      now,
      now,
    );
    // Explicit per-feed override (3 days)
    insertFeed.run(
      'exp-noisy',
      'https://exp-noisy.example/rss',
      'Noisy Feed',
      3,
      now,
      now,
    );
    // Explicit per-feed opt-out (0 = Never)
    insertFeed.run(
      'exp-never',
      'https://exp-never.example/rss',
      'Newsletter Feed',
      0,
      now,
      now,
    );

    const insertArt = db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, published_at, fetched_at,
         read, saved, hidden, thumbs_down, rejected, cleared_at,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // 1) Global feed: 15 days old -> expires when global=14
    insertArt.run(
      'art-global-old',
      'exp-global',
      'g1',
      'https://exp-global.example/1',
      'Old Global',
      now - 15 * dayMs,
      now - 15 * dayMs,
      0,
      0,
      0,
      0,
      0,
      null,
      now - 15 * dayMs,
      now - 15 * dayMs,
    );
    // 2) Global feed: 5 days old -> stays unread when global=14
    insertArt.run(
      'art-global-fresh',
      'exp-global',
      'g2',
      'https://exp-global.example/2',
      'Fresh Global',
      now - 5 * dayMs,
      now - 5 * dayMs,
      0,
      0,
      0,
      0,
      0,
      null,
      now - 5 * dayMs,
      now - 5 * dayMs,
    );
    // 3) Global feed: saved=1 and 20 days old -> MUST NOT expire
    insertArt.run(
      'art-global-saved',
      'exp-global',
      'g3',
      'https://exp-global.example/3',
      'Saved Bookmark',
      now - 20 * dayMs,
      now - 20 * dayMs,
      0,
      1,
      0,
      0,
      0,
      null,
      now - 20 * dayMs,
      now - 20 * dayMs,
    );
    // 4) Global feed: published_at NULL, fetched_at 16 days old -> expires via fetched_at fallback
    insertArt.run(
      'art-global-fetched-fallback',
      'exp-global',
      'g4',
      'https://exp-global.example/4',
      'No Published Date',
      null,
      now - 16 * dayMs,
      0,
      0,
      0,
      0,
      0,
      null,
      now - 16 * dayMs,
      now - 16 * dayMs,
    );
    // 5) Noisy feed (override=3): 4 days old -> expires even when global=0
    insertArt.run(
      'art-noisy-old',
      'exp-noisy',
      'n1',
      'https://exp-noisy.example/1',
      'Old Noisy',
      now - 4 * dayMs,
      now - 4 * dayMs,
      0,
      0,
      0,
      0,
      0,
      null,
      now - 4 * dayMs,
      now - 4 * dayMs,
    );
    // 6) Noisy feed (override=3): 2 days old -> stays unread
    insertArt.run(
      'art-noisy-fresh',
      'exp-noisy',
      'n2',
      'https://exp-noisy.example/2',
      'Fresh Noisy',
      now - 2 * dayMs,
      now - 2 * dayMs,
      0,
      0,
      0,
      0,
      0,
      null,
      now - 2 * dayMs,
      now - 2 * dayMs,
    );
    // 7) Newsletter feed (override=0): 60 days old -> MUST NOT expire even when global=14
    insertArt.run(
      'art-never-old',
      'exp-never',
      'v1',
      'https://exp-never.example/1',
      'Old Newsletter',
      now - 60 * dayMs,
      now - 60 * dayMs,
      0,
      0,
      0,
      0,
      0,
      null,
      now - 60 * dayMs,
      now - 60 * dayMs,
    );
    // 8) Hidden / rejected / cleared articles -> untouched
    insertArt.run(
      'art-hidden-old',
      'exp-global',
      'g5',
      'https://exp-global.example/5',
      'Hidden Old',
      now - 20 * dayMs,
      now - 20 * dayMs,
      0,
      0,
      1,
      0,
      0,
      null,
      now - 20 * dayMs,
      now - 20 * dayMs,
    );

    // Pending AI metadata for art-noisy-old should be settled when expired
    db.prepare(
      `INSERT INTO article_ai_metadata (
         id, article_id, summary, topics, entities, analysis_status, created_at
       ) VALUES ('meta-noisy-old', 'art-noisy-old', '', '[]', '[]', 'pending', ?)`,
    ).run(now - 4 * dayMs);

    // Phase A: Global = 0 -> only noisy feed (override=3) expires art-noisy-old
    db.prepare(
      "UPDATE app_settings SET value = '0', updated_at = ? WHERE key = 'auto_mark_read_days'",
    ).run(now);
    const revBeforeA = getServerStateRevision(db);
    const feedbackRevBefore = getRankingFeedbackRevision();

    const resA = expireAgingUnreadArticles(now, db);
    expect(resA.expiredCount).toBe(1);
    expect(resA.affectedArticleIds).toEqual(['art-noisy-old']);
    expect(resA.serverRevision).toBe(revBeforeA + 1);
    expect(getServerStateRevision(db)).toBe(revBeforeA + 1);
    expect(getRankingFeedbackRevision()).toBe(feedbackRevBefore);

    // Pending AI metadata settled
    const settledMeta = db
      .prepare(
        "SELECT analysis_status FROM article_ai_metadata WHERE article_id = 'art-noisy-old'",
      )
      .get() as { analysis_status: string };
    expect(settledMeta.analysis_status).toBe('skipped');

    // Phase B: Global = 14 -> expires art-global-old and art-global-fetched-fallback, skips saved, fresh, hidden, and override=0
    db.prepare(
      "UPDATE app_settings SET value = '14', updated_at = ? WHERE key = 'auto_mark_read_days'",
    ).run(now);
    const revBeforeB = getServerStateRevision(db);
    const resB = expireAgingUnreadArticles(now, db);
    expect(resB.expiredCount).toBe(2);
    expect([...resB.affectedArticleIds].sort()).toEqual([
      'art-global-fetched-fallback',
      'art-global-old',
    ]);
    expect(resB.serverRevision).toBe(revBeforeB + 1);

    // Verify read flags
    const readStates = db
      .prepare('SELECT id, read, saved FROM articles ORDER BY id ASC')
      .all() as Array<{ id: string; read: number; saved: number }>;
    expect(readStates).toEqual([
      { id: 'art-global-fetched-fallback', read: 1, saved: 0 },
      { id: 'art-global-fresh', read: 0, saved: 0 },
      { id: 'art-global-old', read: 1, saved: 0 },
      { id: 'art-global-saved', read: 0, saved: 1 },
      { id: 'art-hidden-old', read: 0, saved: 0 },
      { id: 'art-never-old', read: 0, saved: 0 },
      { id: 'art-noisy-fresh', read: 0, saved: 0 },
      { id: 'art-noisy-old', read: 1, saved: 0 },
    ]);

    // Zero user_interactions rows written and ranking feedback revision unchanged
    const interactionCount = db
      .prepare('SELECT COUNT(*) FROM user_interactions')
      .pluck()
      .get();
    expect(interactionCount).toBe(0);
    expect(getRankingFeedbackRevision()).toBe(feedbackRevBefore);

    // History rows recorded for all 3 expired articles
    const historyArticleIds = db
      .prepare(
        "SELECT article_id FROM article_state_history WHERE action = 'read' ORDER BY article_id ASC",
      )
      .pluck()
      .all() as string[];
    expect(historyArticleIds).toEqual([
      'art-global-fetched-fallback',
      'art-global-old',
      'art-noisy-old',
    ]);

    // Phase C: Re-running immediately is a no-op and does not bump server_state_revision
    const revBeforeC = getServerStateRevision(db);
    const resC = expireAgingUnreadArticles(now, db);
    expect(resC.expiredCount).toBe(0);
    expect(resC.affectedArticleIds).toEqual([]);
    expect(resC.serverRevision).toBe(revBeforeC);
  });

  it('preserves active snoozes in expireAgingUnreadArticles and keeps snoozed_until in history for undo and markArticlesReadByScope', async () => {
    const {
      expireAgingUnreadArticles,
      markArticlesReadByScope,
      undoArticleState,
    } = await import('./article-state');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const dayMs = 86_400_000;
    const now = 1_760_000_000_000;

    db.exec(`
      DELETE FROM article_ai_metadata;
      DELETE FROM article_state_history;
      DELETE FROM user_interactions;
      DELETE FROM articles;
      DELETE FROM feeds;
    `);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, auto_mark_read_days, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, ?)`,
    ).run(
      'snooze-feed',
      'https://snooze-feed.example/rss',
      'Snooze Feed',
      7,
      now,
      now,
    );

    const insertArt = db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, published_at, fetched_at,
         read, saved, hidden, thumbs_down, rejected, cleared_at, snoozed_until,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, NULL, ?, ?, ?)`,
    );

    const activeSnoozeUntil = now + 2 * dayMs;
    const expiredSnoozeUntil = now - 60_000;
    const boundarySnoozeUntil = now;

    insertArt.run(
      'art-active-snooze',
      'snooze-feed',
      's1',
      'https://snooze-feed.example/1',
      'Active Snooze',
      now - 10 * dayMs,
      now - 10 * dayMs,
      activeSnoozeUntil,
      now - 10 * dayMs,
      now - 10 * dayMs,
    );
    insertArt.run(
      'art-expired-snooze',
      'snooze-feed',
      's2',
      'https://snooze-feed.example/2',
      'Expired Snooze',
      now - 10 * dayMs,
      now - 10 * dayMs,
      expiredSnoozeUntil,
      now - 10 * dayMs,
      now - 10 * dayMs,
    );
    insertArt.run(
      'art-boundary-snooze',
      'snooze-feed',
      's3',
      'https://snooze-feed.example/3',
      'Boundary Snooze',
      now - 10 * dayMs,
      now - 10 * dayMs,
      boundarySnoozeUntil,
      now - 10 * dayMs,
      now - 10 * dayMs,
    );

    // 1) expireAgingUnreadArticles skips actively snoozed articles and expires past/boundary snoozes
    const expireRes = expireAgingUnreadArticles(now, db);
    expect(expireRes.expiredCount).toBe(2);
    expect([...expireRes.affectedArticleIds].sort()).toEqual([
      'art-boundary-snooze',
      'art-expired-snooze',
    ]);

    const afterExpire = db
      .prepare('SELECT id, read, snoozed_until FROM articles ORDER BY id ASC')
      .all() as Array<{
      id: string;
      read: number;
      snoozed_until: number | null;
    }>;
    expect(afterExpire).toEqual([
      {
        id: 'art-active-snooze',
        read: 0,
        snoozed_until: activeSnoozeUntil,
      },
      {
        id: 'art-boundary-snooze',
        read: 1,
        snoozed_until: boundarySnoozeUntil,
      },
      {
        id: 'art-expired-snooze',
        read: 1,
        snoozed_until: expiredSnoozeUntil,
      },
    ]);

    // Verify history before_state/after_state preserve snoozedUntil
    const expireHistory = db
      .prepare(
        `SELECT operation_id, article_id, before_state, after_state
         FROM article_state_history
         WHERE action = 'read'
         ORDER BY article_id ASC`,
      )
      .all() as Array<{
      operation_id: string;
      article_id: string;
      before_state: string;
      after_state: string;
    }>;
    expect(expireHistory).toHaveLength(2);
    expect(
      (JSON.parse(expireHistory[0].before_state) as { snoozedUntil: number })
        .snoozedUntil,
    ).toBe(boundarySnoozeUntil);
    expect(
      (JSON.parse(expireHistory[0].after_state) as { snoozedUntil: number })
        .snoozedUntil,
    ).toBe(boundarySnoozeUntil);
    expect(
      (JSON.parse(expireHistory[1].before_state) as { snoozedUntil: number })
        .snoozedUntil,
    ).toBe(expiredSnoozeUntil);
    expect(
      (JSON.parse(expireHistory[1].after_state) as { snoozedUntil: number })
        .snoozedUntil,
    ).toBe(expiredSnoozeUntil);

    // 2) undoArticleState restores unread state and preserves snoozed_until
    const undoExpireRes = undoArticleState(expireHistory[0].operation_id);
    expect(undoExpireRes.alreadyUndone).toBe(false);
    expect([...undoExpireRes.restoredArticleIds].sort()).toEqual([
      'art-boundary-snooze',
      'art-expired-snooze',
    ]);
    const afterUndoExpire = db
      .prepare('SELECT id, read, snoozed_until FROM articles ORDER BY id ASC')
      .all() as Array<{
      id: string;
      read: number;
      snoozed_until: number | null;
    }>;
    expect(afterUndoExpire).toEqual([
      {
        id: 'art-active-snooze',
        read: 0,
        snoozed_until: activeSnoozeUntil,
      },
      {
        id: 'art-boundary-snooze',
        read: 0,
        snoozed_until: boundarySnoozeUntil,
      },
      {
        id: 'art-expired-snooze',
        read: 0,
        snoozed_until: expiredSnoozeUntil,
      },
    ]);

    // 3) markArticlesReadByScope excludes active snoozes and preserves expired snoozed_until in row & before_state
    const bulkRes = markArticlesReadByScope({
      feedId: 'snooze-feed',
      snapshotAt: now,
      now,
    });
    expect(bulkRes.markedCount).toBe(2);
    expect([...bulkRes.affectedArticleIds].sort()).toEqual([
      'art-boundary-snooze',
      'art-expired-snooze',
    ]);
    expect(bulkRes.operationId).not.toBeNull();

    const afterBulk = db
      .prepare('SELECT id, read, snoozed_until FROM articles ORDER BY id ASC')
      .all() as Array<{
      id: string;
      read: number;
      snoozed_until: number | null;
    }>;
    expect(afterBulk).toEqual([
      {
        id: 'art-active-snooze',
        read: 0,
        snoozed_until: activeSnoozeUntil,
      },
      {
        id: 'art-boundary-snooze',
        read: 1,
        snoozed_until: boundarySnoozeUntil,
      },
      {
        id: 'art-expired-snooze',
        read: 1,
        snoozed_until: expiredSnoozeUntil,
      },
    ]);

    const bulkHistory = db
      .prepare(
        `SELECT article_id, before_state, after_state
         FROM article_state_history
         WHERE operation_id = ?
         ORDER BY article_id ASC`,
      )
      .all(bulkRes.operationId) as Array<{
      article_id: string;
      before_state: string;
      after_state: string;
    }>;
    expect(bulkHistory).toHaveLength(2);
    expect(
      (JSON.parse(bulkHistory[0].before_state) as { snoozedUntil: number })
        .snoozedUntil,
    ).toBe(boundarySnoozeUntil);
    expect(
      (JSON.parse(bulkHistory[1].before_state) as { snoozedUntil: number })
        .snoozedUntil,
    ).toBe(expiredSnoozeUntil);

    const undoBulkRes = undoArticleState(bulkRes.operationId!);
    expect(undoBulkRes.alreadyUndone).toBe(false);
    expect([...undoBulkRes.restoredArticleIds].sort()).toEqual([
      'art-boundary-snooze',
      'art-expired-snooze',
    ]);
    const afterUndoBulk = db
      .prepare('SELECT id, read, snoozed_until FROM articles ORDER BY id ASC')
      .all() as Array<{
      id: string;
      read: number;
      snoozed_until: number | null;
    }>;
    expect(afterUndoBulk).toEqual([
      {
        id: 'art-active-snooze',
        read: 0,
        snoozed_until: activeSnoozeUntil,
      },
      {
        id: 'art-boundary-snooze',
        read: 0,
        snoozed_until: boundarySnoozeUntil,
      },
      {
        id: 'art-expired-snooze',
        read: 0,
        snoozed_until: expiredSnoozeUntil,
      },
    ]);
  });

  it('enforceFeedUnreadCap keeps newest N eligible unread items, exempts saved/snoozed/boosted, records history, and supports undo', async () => {
    const {
      enforceAllFeedUnreadCaps,
      enforceFeedUnreadCap,
      getServerStateRevision,
      undoArticleState,
    } = await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = 1_750_000_000_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, max_unread_items, created_at, updated_at)
       VALUES
         ('cap-feed', 'https://cap.example/rss', 'Capped Feed', 1, 2, ?, ?),
         ('unlimited-null', 'https://unlimited-null.example/rss', 'Unlimited Null', 1, NULL, ?, ?),
         ('unlimited-zero', 'https://unlimited-zero.example/rss', 'Unlimited Zero', 1, 0, ?, ?)`,
    ).run(now, now, now, now, now, now);

    const insertArt = db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, published_at, fetched_at,
        read, saved, snoozed_until, boosted, thumbs_up, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // 4 regular eligible unread articles (2 newest should stay unread; 2 oldest marked read)
    // Include tie on timestamp to verify id DESC ordering, and NULL published_at fallback to fetched_at
    insertArt.run(
      'art-newest-b',
      'cap-feed',
      'g1',
      'https://cap.example/1',
      'Newest B',
      now - 1_000,
      now - 1_000,
      0,
      0,
      null,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'art-newest-a',
      'cap-feed',
      'g2',
      'https://cap.example/2',
      'Newest A (same timestamp, lower id)',
      now - 1_000,
      now - 1_000,
      0,
      0,
      null,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'art-older-fallback',
      'cap-feed',
      'g3',
      'https://cap.example/3',
      'Older (null published_at -> uses fetched_at)',
      null,
      now - 2_000,
      0,
      0,
      null,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'art-oldest-expired-snooze',
      'cap-feed',
      'g4',
      'https://cap.example/4',
      'Oldest with expired snooze',
      now - 5_000,
      now - 5_000,
      0,
      0,
      now - 100,
      0,
      0,
      now,
      now,
    );

    // 4 exempt unread articles (older than everything else, must NOT count toward cap and must stay unread)
    insertArt.run(
      'art-exempt-saved',
      'cap-feed',
      'g5',
      'https://cap.example/5',
      'Saved',
      now - 10_000,
      now - 10_000,
      0,
      1,
      null,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'art-exempt-snoozed',
      'cap-feed',
      'g6',
      'https://cap.example/6',
      'Actively Snoozed',
      now - 10_000,
      now - 10_000,
      0,
      0,
      now + 60_000,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'art-exempt-boosted',
      'cap-feed',
      'g7',
      'https://cap.example/7',
      'Boosted',
      now - 10_000,
      now - 10_000,
      0,
      0,
      null,
      1,
      0,
      now,
      now,
    );
    insertArt.run(
      'art-exempt-thumbs-up',
      'cap-feed',
      'g8',
      'https://cap.example/8',
      'Thumbs Up',
      now - 10_000,
      now - 10_000,
      0,
      0,
      null,
      0,
      1,
      now,
      now,
    );

    // Unlimited feeds must not be touched
    insertArt.run(
      'art-null-1',
      'unlimited-null',
      'u1',
      'https://unlimited-null.example/1',
      'Null Feed 1',
      now - 10_000,
      now - 10_000,
      0,
      0,
      null,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'art-zero-1',
      'unlimited-zero',
      'u2',
      'https://unlimited-zero.example/1',
      'Zero Feed 1',
      now - 10_000,
      now - 10_000,
      0,
      0,
      null,
      0,
      0,
      now,
      now,
    );

    const revBeforeUnlimited = getServerStateRevision(db);
    expect(enforceFeedUnreadCap('unlimited-null', now, db)).toEqual({
      expiredCount: 0,
      affectedArticleIds: [],
      serverRevision: revBeforeUnlimited,
    });
    expect(enforceFeedUnreadCap('unlimited-zero', now, db)).toEqual({
      expiredCount: 0,
      affectedArticleIds: [],
      serverRevision: revBeforeUnlimited,
    });

    const capRes = enforceFeedUnreadCap('cap-feed', now, db);
    expect(capRes.expiredCount).toBe(2);
    expect([...capRes.affectedArticleIds].sort()).toEqual([
      'art-older-fallback',
      'art-oldest-expired-snooze',
    ]);
    expect(capRes.serverRevision).toBe(revBeforeUnlimited + 1);

    const readStates = db
      .prepare(
        "SELECT id, read FROM articles WHERE feed_id = 'cap-feed' ORDER BY id ASC",
      )
      .all() as Array<{ id: string; read: number }>;
    expect(readStates).toEqual([
      { id: 'art-exempt-boosted', read: 0 },
      { id: 'art-exempt-saved', read: 0 },
      { id: 'art-exempt-snoozed', read: 0 },
      { id: 'art-exempt-thumbs-up', read: 0 },
      { id: 'art-newest-a', read: 0 },
      { id: 'art-newest-b', read: 0 },
      { id: 'art-older-fallback', read: 1 },
      { id: 'art-oldest-expired-snooze', read: 1 },
    ]);

    // History entries exist and undo restores unread state
    const historyRows = db
      .prepare(
        `SELECT operation_id, idempotency_key, article_id, action
         FROM article_state_history
         WHERE idempotency_key LIKE 'unread-cap:%'
         ORDER BY article_id ASC`,
      )
      .all() as Array<{
      operation_id: string;
      idempotency_key: string;
      article_id: string;
      action: string;
    }>;
    expect(historyRows).toHaveLength(2);
    expect(historyRows.map((r) => r.article_id)).toEqual([
      'art-older-fallback',
      'art-oldest-expired-snooze',
    ]);

    const undoRes = undoArticleState(historyRows[0].operation_id);
    expect(undoRes.alreadyUndone).toBe(false);
    expect([...undoRes.restoredArticleIds].sort()).toEqual([
      'art-older-fallback',
      'art-oldest-expired-snooze',
    ]);

    // enforceAllFeedUnreadCaps re-enforces cap across all capped feeds without affecting unlimited feeds
    const sweepRes = enforceAllFeedUnreadCaps(now, db);
    expect(sweepRes.expiredCount).toBe(2);
    expect([...sweepRes.affectedArticleIds].sort()).toEqual([
      'art-older-fallback',
      'art-oldest-expired-snooze',
    ]);
    expect(
      db
        .prepare(
          "SELECT read FROM articles WHERE id IN ('art-null-1', 'art-zero-1')",
        )
        .all(),
    ).toEqual([{ read: 0 }, { read: 0 }]);
  });

  it('cancels queued ai_process and non-forced article_crawl jobs on unread-cap and auto_mark_read_days expiration while preserving forced/interactive crawls, exemptions, and undo', async () => {
    const {
      enforceFeedUnreadCap,
      expireAgingUnreadArticles,
      undoArticleState,
    } = await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = 1_760_000_000_000;
    const dayMs = 86_400_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, max_unread_items, auto_mark_read_days, created_at, updated_at)
       VALUES
         ('feed-cap-jobs', 'https://cap-jobs.example/rss', 'Cap Jobs Feed', 1, 1, 1, NULL, ?, ?),
         ('feed-age-jobs', 'https://age-jobs.example/rss', 'Age Jobs Feed', 1, 1, NULL, 7, ?, ?)`,
    ).run(now, now, now, now);

    const insertArt = db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, summary, content, published_at, fetched_at,
        read, saved, snoozed_until, boosted, thumbs_up, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'Short summary', '', ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
    );

    // Cap-1 feed: 1 newest kept, 3 older expired (testing non-forced, force, forceOverwrite, interactive), plus 4 exempt
    insertArt.run(
      'cap-keep',
      'feed-cap-jobs',
      'ck1',
      'https://cap-jobs.example/keep',
      'Keep',
      now - 1_000,
      now - 1_000,
      0,
      null,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'cap-exp-bg',
      'feed-cap-jobs',
      'ce1',
      'https://cap-jobs.example/exp-bg',
      'Expired BG',
      now - 10_000,
      now - 10_000,
      0,
      null,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'cap-exp-force',
      'feed-cap-jobs',
      'ce2',
      'https://cap-jobs.example/exp-force',
      'Expired Force',
      now - 20_000,
      now - 20_000,
      0,
      null,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'cap-exp-overwrite',
      'feed-cap-jobs',
      'ce3',
      'https://cap-jobs.example/exp-overwrite',
      'Expired ForceOverwrite',
      now - 30_000,
      now - 30_000,
      0,
      null,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'cap-exp-interactive',
      'feed-cap-jobs',
      'ce4',
      'https://cap-jobs.example/exp-interactive',
      'Expired Interactive',
      now - 40_000,
      now - 40_000,
      0,
      null,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'cap-exempt-saved',
      'feed-cap-jobs',
      'cx1',
      'https://cap-jobs.example/saved',
      'Saved',
      now - 50_000,
      now - 50_000,
      1,
      null,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'cap-exempt-snoozed',
      'feed-cap-jobs',
      'cx2',
      'https://cap-jobs.example/snoozed',
      'Snoozed',
      now - 50_000,
      now - 50_000,
      0,
      now + dayMs,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'cap-exempt-boosted',
      'feed-cap-jobs',
      'cx3',
      'https://cap-jobs.example/boosted',
      'Boosted',
      now - 50_000,
      now - 50_000,
      0,
      null,
      1,
      0,
      now,
      now,
    );
    insertArt.run(
      'cap-exempt-thumbs',
      'feed-cap-jobs',
      'cx4',
      'https://cap-jobs.example/thumbs',
      'Thumbs Up',
      now - 50_000,
      now - 50_000,
      0,
      null,
      0,
      1,
      now,
      now,
    );

    // Age-7-day feed: 1 old article to expire, 1 fresh article to keep
    insertArt.run(
      'age-old',
      'feed-age-jobs',
      'ao1',
      'https://age-jobs.example/old',
      'Old Article',
      now - 10 * dayMs,
      now - 10 * dayMs,
      0,
      null,
      0,
      0,
      now,
      now,
    );
    insertArt.run(
      'age-fresh',
      'feed-age-jobs',
      'af1',
      'https://age-jobs.example/fresh',
      'Fresh Article',
      now - 1 * dayMs,
      now - 1 * dayMs,
      0,
      null,
      0,
      0,
      now,
      now,
    );

    const insertJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
       VALUES (?, ?, 'queued', ?, 0, 3, ?, ?)`,
    );
    const insertPendingAi = db.prepare(
      `INSERT INTO article_ai_metadata (article_id, analysis_status, created_at)
       VALUES (?, 'pending', ?)`,
    );

    // Queue background crawl + AI jobs for cap-keep, cap-exp-bg, exempt articles, and age-old/age-fresh
    for (const artId of [
      'cap-keep',
      'cap-exp-bg',
      'cap-exempt-saved',
      'cap-exempt-snoozed',
      'cap-exempt-boosted',
      'cap-exempt-thumbs',
      'age-old',
      'age-fresh',
    ]) {
      const feedId = artId.startsWith('age-')
        ? 'feed-age-jobs'
        : 'feed-cap-jobs';
      insertJob.run(
        `crawl-${artId}`,
        'article_crawl',
        JSON.stringify({ articleId: artId, feedId }),
        now,
        now,
      );
      insertJob.run(
        `ai-${artId}`,
        'ai_process',
        JSON.stringify({ articleId: artId, feedId }),
        now,
        now,
      );
      insertPendingAi.run(artId, now);
    }

    // Queue forced/interactive crawl jobs on cap-expired articles that MUST be preserved
    insertJob.run(
      'crawl-cap-exp-force',
      'article_crawl',
      JSON.stringify({
        articleId: 'cap-exp-force',
        feedId: 'feed-cap-jobs',
        force: true,
      }),
      now,
      now,
    );
    insertJob.run(
      'crawl-cap-exp-overwrite',
      'article_crawl',
      JSON.stringify({
        articleId: 'cap-exp-overwrite',
        feedId: 'feed-cap-jobs',
        forceOverwrite: true,
      }),
      now,
      now,
    );
    insertJob.run(
      'crawl-cap-exp-interactive',
      'article_crawl',
      JSON.stringify({
        articleId: 'cap-exp-interactive',
        feedId: 'feed-cap-jobs',
        interactive: true,
      }),
      now,
      now,
    );
    // Also queue an AI job on cap-exp-force to verify ai_process is still cancelled
    insertJob.run(
      'ai-cap-exp-force',
      'ai_process',
      JSON.stringify({ articleId: 'cap-exp-force', feedId: 'feed-cap-jobs' }),
      now,
      now,
    );
    insertPendingAi.run('cap-exp-force', now);

    // 1. Enforce unread cap
    const capRes = enforceFeedUnreadCap('feed-cap-jobs', now, db);
    expect([...capRes.affectedArticleIds].sort()).toEqual([
      'cap-exp-bg',
      'cap-exp-force',
      'cap-exp-interactive',
      'cap-exp-overwrite',
    ]);

    const remainingCapJobs = db
      .prepare(
        `SELECT id FROM jobs
         WHERE json_extract(payload, '$.feedId') = 'feed-cap-jobs'
         ORDER BY id ASC`,
      )
      .all() as Array<{ id: string }>;
    expect(remainingCapJobs.map((j) => j.id)).toEqual([
      'ai-cap-exempt-boosted',
      'ai-cap-exempt-saved',
      'ai-cap-exempt-snoozed',
      'ai-cap-exempt-thumbs',
      'ai-cap-keep',
      'crawl-cap-exempt-boosted',
      'crawl-cap-exempt-saved',
      'crawl-cap-exempt-snoozed',
      'crawl-cap-exempt-thumbs',
      'crawl-cap-exp-force',
      'crawl-cap-exp-interactive',
      'crawl-cap-exp-overwrite',
      'crawl-cap-keep',
    ]);

    // Pending AI metadata for cap-expired articles settled to skipped; kept/exempt stayed pending
    const capAiMeta = db
      .prepare(
        `SELECT article_id, analysis_status FROM article_ai_metadata
         WHERE article_id IN ('cap-exp-bg', 'cap-exp-force', 'cap-keep', 'cap-exempt-saved')
         ORDER BY article_id ASC`,
      )
      .all();
    expect(capAiMeta).toEqual([
      { article_id: 'cap-exempt-saved', analysis_status: 'pending' },
      { article_id: 'cap-exp-bg', analysis_status: 'skipped' },
      { article_id: 'cap-exp-force', analysis_status: 'skipped' },
      { article_id: 'cap-keep', analysis_status: 'pending' },
    ]);

    // Undo restores unread state on cap-expired items
    const capHistory = db
      .prepare(
        `SELECT operation_id FROM article_state_history
         WHERE idempotency_key LIKE 'unread-cap:%' LIMIT 1`,
      )
      .get() as { operation_id: string };
    const undoRes = undoArticleState(capHistory.operation_id);
    expect(undoRes.alreadyUndone).toBe(false);
    expect([...undoRes.restoredArticleIds].sort()).toEqual([
      'cap-exp-bg',
      'cap-exp-force',
      'cap-exp-interactive',
      'cap-exp-overwrite',
    ]);

    // 2. Enforce auto_mark_read_days expiration
    const ageRes = expireAgingUnreadArticles(now, db);
    expect(ageRes.affectedArticleIds).toEqual(['age-old']);

    const remainingAgeJobs = db
      .prepare(
        `SELECT id FROM jobs
         WHERE json_extract(payload, '$.feedId') = 'feed-age-jobs'
         ORDER BY id ASC`,
      )
      .all() as Array<{ id: string }>;
    expect(remainingAgeJobs.map((j) => j.id)).toEqual([
      'ai-age-fresh',
      'crawl-age-fresh',
    ]);

    const ageAiMeta = db
      .prepare(
        `SELECT article_id, analysis_status FROM article_ai_metadata
         WHERE article_id IN ('age-old', 'age-fresh')
         ORDER BY article_id ASC`,
      )
      .all();
    expect(ageAiMeta).toEqual([
      { article_id: 'age-fresh', analysis_status: 'pending' },
      { article_id: 'age-old', analysis_status: 'skipped' },
    ]);
  });

  it('keeps user-requested AI jobs queued when the unread cap expires their article', async () => {
    const { enforceFeedUnreadCap } =
      await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = 1_760_000_000_000;
    db.prepare(
      `INSERT INTO feeds (id, url, title, max_unread_items, created_at, updated_at)
       VALUES ('feed-cap-manual', 'https://cap-manual.example/rss', 'Manual', 1, ?, ?)`,
    ).run(now, now);
    const insertArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-cap-manual', ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, created_at)
       VALUES (?, 'ai_process', 'queued', ?, ?)`,
    );
    for (const [index, id] of ['keep', 'manual', 'interactive'].entries()) {
      const at = now - index * 1_000;
      insertArticle.run(
        id,
        id,
        `https://cap-manual.example/${id}`,
        id,
        at,
        at,
        now,
        now,
      );
    }
    insertJob.run(
      'ai-manual',
      JSON.stringify({ articleId: 'manual', manual: true }),
      now,
    );
    insertJob.run(
      'ai-interactive',
      JSON.stringify({ articleId: 'interactive', interactive: true }),
      now,
    );

    expect(enforceFeedUnreadCap('feed-cap-manual', now, db).expiredCount).toBe(
      2,
    );
    expect(db.prepare('SELECT id FROM jobs ORDER BY id').all()).toEqual([
      { id: 'ai-interactive' },
      { id: 'ai-manual' },
    ]);
  });
});
