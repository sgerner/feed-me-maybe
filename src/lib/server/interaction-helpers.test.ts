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

const webhookMocks = vi.hoisted(() => ({
  dispatchWebhookEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('#lib/server/webhooks.ts', () => ({
  dispatchWebhookEvent: webhookMocks.dispatchWebhookEvent,
}));
vi.mock('#lib/server/poller.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/server/poller.ts')>();
  return {
    ...actual,
    wakePoller: vi.fn(actual.wakePoller),
  };
});

const DAY_MS = 24 * 60 * 60 * 1000;

describe('shared interaction, hide-provenance, and score helpers', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-interaction-helpers-');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    testDb.reset();
    const db = testDb.db;
    const now = 1_700_000_000_000;
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-main', 'https://example.com/feed.xml', 'Main Feed', now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, author, categories, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertArticle.run(
      'art-1',
      'feed-main',
      'https://example.com/1',
      'Distributed SQLite Consensus Deep Dive',
      'Ada Lovelace',
      JSON.stringify(['databases', 'systems']),
      'Practical guide to consensus',
      'Detailed analysis of SQLite replication and storage engines.',
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-2',
      'feed-main',
      'https://example.com/2',
      'Distributed SQLite Followup Notes',
      'Ada Lovelace',
      JSON.stringify(['databases', 'systems']),
      'Followup notes',
      'More details on SQLite storage engines.',
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-3',
      'feed-main',
      'https://example.com/3',
      'Celebrity Gossip Roundup',
      'Tabloid Writer',
      JSON.stringify(['gossip', 'tabloid']),
      'Rumor mill',
      'Unrelated celebrity gossip content.',
      now,
      now,
      now,
    );
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('preserves transaction boundaries on failure and isolates explicit db handles', async () => {
    const { applyArticleState, getArticleState, getArticleStateHistory } =
      await import('./article-state');
    const {
      applyPreferenceModelToArticle,
      reconcileAutoHiddenArticles,
      updateHeuristicScore,
    } = await import('./preferences');
    const { refreshCombinedScore } = await import('./scoring');
    const { dispatchArticleWebhooks } = await import('./interaction-helpers');

    const db = testDb.db;

    // Force an error inside the transaction when user_interactions is written
    db.exec(`
      CREATE TEMP TRIGGER fail_interaction_insert
      BEFORE INSERT ON user_interactions
      WHEN NEW.article_id = 'art-1' AND NEW.interaction_type = 'thumbs_up'
      BEGIN
        SELECT RAISE(ABORT, 'simulated mid-transaction failure');
      END;
    `);

    expect(() =>
      applyArticleState({
        articleIds: ['art-1'],
        action: 'thumbs_up',
        idempotencyKey: 'tx-rollback-test',
        now: 1_700_000_010_000,
      }),
    ).toThrow(/simulated mid-transaction failure/);

    db.exec('DROP TRIGGER fail_interaction_insert;');

    // Verify full atomic rollback across articles, history, preference memory,interactions, and webhooks
    expect(getArticleState('art-1')?.thumbsUp).toBe(false);
    expect(getArticleStateHistory({ articleId: 'art-1' })).toHaveLength(0);
    const prefCount = db
      .prepare('SELECT COUNT(*) AS count FROM user_preference_memory')
      .get() as { count: number };
    expect(prefCount.count).toBe(0);
    const uiCount = db
      .prepare(
        "SELECT COUNT(*) AS count FROM user_interactions WHERE article_id = 'art-1'",
      )
      .get() as { count: number };
    expect(uiCount.count).toBe(0);
    expect(webhookMocks.dispatchWebhookEvent).not.toHaveBeenCalled();

    // Verify recordInteraction (.immediate() transaction) also rolls back atomically on failure
    const { recordInteraction } = await import('./interactions');
    db.exec(`
      CREATE TEMP TRIGGER fail_pref_insert
      BEFORE INSERT ON user_preference_memory
      BEGIN
        SELECT RAISE(ABORT, 'simulated recordInteraction failure');
      END;
    `);
    expect(() =>
      recordInteraction('art-2', 'boost', { now: 1_700_000_015_000 }),
    ).toThrow(/simulated recordInteraction failure/);
    db.exec('DROP TRIGGER fail_pref_insert;');
    expect(getArticleState('art-2')?.thumbsUp).toBe(false);
    expect(webhookMocks.dispatchWebhookEvent).not.toHaveBeenCalled();

    // Verify nested transaction reuse: calling applyArticleState inside an outer transaction joins cleanly
    db.transaction(() => {
      applyArticleState({
        articleIds: ['art-1'],
        action: 'save',
        idempotencyKey: 'nested-save-op',
        now: 1_700_000_020_000,
      });
    })();
    expect(getArticleState('art-1')?.saved).toBe(true);

    // Verify standalone explicit `db` isolation: operations targeting a separate SQLite handle
    // must not leak reads or writes into the primary singleton DB
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { default: BetterSqlite3 } = await import('better-sqlite3');
    const { registerDbFunctions } = await import('#lib/server/db/index.ts');
    const { removeDbFiles } = await import('#lib/server/db/test-db.ts');
    const { updatePreferenceMemoryFromInteractions } =
      await import('./preferences');

    const secDir = mkdtempSync(join(tmpdir(), 'feed-me-maybe-sec-isolated-'));
    const secPath = join(secDir, 'secondary.db');
    await db.backup(secPath);
    const secondaryDb = new BetterSqlite3(secPath);
    registerDbFunctions(secondaryDb);
    try {
      const secNow = 1_700_000_050_000;
      secondaryDb.exec(
        'DELETE FROM articles; DELETE FROM feeds; DELETE FROM user_preference_memory; DELETE FROM user_interactions;',
      );
      secondaryDb
        .prepare(
          'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
        )
        .run('sec-feed', 'https://sec.example/rss', 'Sec Feed', secNow, secNow);
      const insertSecArticle = secondaryDb.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, author, categories, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const id of ['train-1', 'train-2', 'train-3', 'sec-art']) {
        insertSecArticle.run(
          id,
          'sec-feed',
          `https://sec.example/${id}`,
          'Obituary Podcast Review Spam',
          'Noisy Author',
          JSON.stringify(['spam', 'clickbait']),
          secNow,
          secNow,
          secNow,
        );
      }
      updatePreferenceMemoryFromInteractions(
        [
          { articleId: 'train-1', type: 'thumbs_down' },
          { articleId: 'train-2', type: 'thumbs_down' },
          { articleId: 'train-3', type: 'thumbs_down' },
        ],
        { db: secondaryDb, now: secNow },
      );

      applyPreferenceModelToArticle('sec-art', {
        db: secondaryDb,
        now: secNow,
      });
      const secRowHidden = secondaryDb
        .prepare(
          'SELECT hidden, heuristic_score, combined_score FROM articles WHERE id = ?',
        )
        .get('sec-art') as {
        hidden: number;
        heuristic_score: number;
        combined_score: number;
      };
      expect(secRowHidden.hidden).toBe(1);

      // Clear negative preferences on secondary DB and reconcile auto-hidden articles on secondary DB
      secondaryDb.prepare('DELETE FROM user_preference_memory').run();
      const recovered = reconcileAutoHiddenArticles({
        db: secondaryDb,
        now: secNow + 1_000,
      });
      expect(recovered).toBe(1);
      updateHeuristicScore('sec-art', { db: secondaryDb, now: secNow + 2_000 });
      refreshCombinedScore('sec-art', secondaryDb);
      dispatchArticleWebhooks(
        ['sec-art'],
        'article.saved',
        secNow + 2_000,
        secondaryDb,
      );

      // Primary DB never saw 'sec-art' or secondary preference rows
      const leaked = db
        .prepare('SELECT id FROM articles WHERE id = ?')
        .get('sec-art');
      expect(leaked).toBeUndefined();
      const primaryNegPrefs = db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_preference_memory WHERE polarity = 'negative'",
        )
        .get() as { count: number };
      expect(primaryNegPrefs.count).toBe(0);
    } finally {
      secondaryDb.close();
      removeDbFiles(secPath);
      rmSync(secDir, { recursive: true, force: true });
    }
  });

  it('preserves hide provenance classifications and hits SQLite partial visibility indexes', async () => {
    const { applyArticleState, listRecoveryArticles } =
      await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const { getFeedArticles } = await import('./feed/articles');
    const {
      applyPreferenceModelToArticle,
      getExplicitlyHiddenArticleIds,
      hasExplicitHide,
      reconcileAutoHiddenArticles,
    } = await import('./preferences');
    const {
      buildActiveModelAutoHidePredicateSql,
      buildActiveNonModelHidePredicateSql,
      buildLatestHideInteractionSubquery,
      RECOVERY_HIDE_DECISION_ACTIONS,
    } = await import('./interaction-helpers');

    const db = testDb.db;
    const now = 1_700_000_100_000;

    // Add a 4th article so we can test all 4 provenance buckets simultaneously:
    // art-1: manual_hide
    // art-2: hide_on_open
    // art-3: preference_model auto-hide
    // art-4: rejected (thumbs_down)
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, author, categories, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'art-4',
      'feed-main',
      'https://example.com/4',
      'Rejected Item',
      'Other Author',
      JSON.stringify(['other']),
      now,
      now,
      now,
    );

    // 1. Manual hide on art-1
    applyArticleState({
      articleIds: ['art-1'],
      action: 'hide',
      idempotencyKey: 'prov-manual-hide',
      now,
    });

    // 2. hide_on_open auto-hide on art-2
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    recordInteraction('art-2', 'open', { now: now + 100 });

    // 3. preference_model auto-hide on art-3
    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at)
       VALUES ('neg-1', 'author:tabloid_writer', 'author', 'negative', 2.8, 4, ?, '', ?),
              ('neg-2', 'topic:gossip', 'topic', 'negative', 2.8, 4, ?, '', ?),
              ('neg-3', 'topic:tabloid', 'topic', 'negative', 2.8, 4, ?, '', ?)`,
    ).run(now, now, now, now, now, now);
    applyPreferenceModelToArticle('art-3', { now: now + 200 });

    // 4. Reject on art-4
    applyArticleState({
      articleIds: ['art-4'],
      action: 'reject',
      idempotencyKey: 'prov-reject',
      now: now + 300,
    });

    expect(hasExplicitHide('art-1')).toBe(true);
    expect(hasExplicitHide('art-2')).toBe(false);
    expect(hasExplicitHide('art-3')).toBe(false);
    expect([
      ...getExplicitlyHiddenArticleIds(['art-1', 'art-2', 'art-3', 'art-4']),
    ]).toEqual(['art-1']);

    const recovery = listRecoveryArticles({ reason: 'all', limit: 20 });
    const byId = new Map(
      recovery.articles.map((item) => [item.id, item.hideReason]),
    );
    expect(byId.get('art-1')).toBe('manual_hide');
    expect(byId.get('art-2')).toBe('hide_on_open');
    expect(byId.get('art-3')).toBe('preference_model');
    expect(byId.get('art-4')).toBe('rejected');
    expect(recovery.reasonCounts).toEqual({
      actionable: 3,
      all: 4,
      preference_model: 1,
      manual_hide: 1,
      rejected: 1,
      hide_on_open: 1,
    });

    // Verify feed stream showHiddenContent surfaces ONLY pure preference_model auto-hides (art-3),
    // keeping manual_hide (art-1), hide_on_open (art-2), and rejected (art-4) hidden
    const visibleDefault = getFeedArticles({
      feedId: 'feed-main',
      showHiddenContent: false,
    });
    expect(visibleDefault.articles.map((a) => a.id)).toEqual([]);

    const visibleWithAutoHidden = getFeedArticles({
      feedId: 'feed-main',
      showHiddenContent: true,
    });
    expect(visibleWithAutoHidden.articles.map((a) => a.id)).toEqual(['art-3']);

    // Verify SQLite EXPLAIN QUERY PLAN uses partial visibility and composite indexes for shared helper SQL
    const activeModelPlan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT 1 FROM user_interactions ui
           WHERE ui.article_id = ? AND ${buildActiveModelAutoHidePredicateSql('ui')}`,
        )
        .all('art-3') as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join('\n');
    expect(activeModelPlan).toContain('idx_user_interactions_type_article');

    const activeVisibilityPlan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN ${buildLatestHideInteractionSubquery({
            articleIdExpr: '?',
            actions: RECOVERY_HIDE_DECISION_ACTIONS,
            manualHideFilter: 'any',
            selectExpr: buildActiveNonModelHidePredicateSql(),
          })}`,
        )
        .all('art-1') as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join('\n');
    expect(activeVisibilityPlan).toContain(
      'idx_user_interactions_visibility_active',
    );
    expect(activeVisibilityPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');

    const manualSubqueryPlan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN ${buildLatestHideInteractionSubquery({
            articleIdExpr: '?',
            actions: RECOVERY_HIDE_DECISION_ACTIONS,
          })}`,
        )
        .all('art-1') as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join('\n');
    expect(manualSubqueryPlan).toContain(
      'idx_user_interactions_visibility_manual',
    );
    expect(manualSubqueryPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');

    // Removing negative preferences reconciles ONLY preference_model auto-hide (art-3), leaving hide_on_open (art-2) & manual_hide (art-1)
    db.prepare(
      "DELETE FROM user_preference_memory WHERE id IN ('neg-1', 'neg-2', 'neg-3')",
    ).run();
    const unhiddenCount = reconcileAutoHiddenArticles({ now: now + 500 });
    expect(unhiddenCount).toBe(1);
    const remainingHidden = (
      db
        .prepare('SELECT id FROM articles WHERE hidden = 1 ORDER BY id ASC')
        .all() as Array<{ id: string }>
    ).map((r) => r.id);
    expect(remainingHidden).toEqual(['art-1', 'art-2', 'art-4']);
  });

  it('propagates deterministic timestamps and age-decayed preference math across reversal and undo', async () => {
    const { applyArticleState, getArticleState, undoArticleState } =
      await import('./article-state');

    const db = testDb.db;
    const t0 = 1_700_000_000_000;
    const tReinforce = t0 + 10 * DAY_MS;
    const tUndoAfterHalfLife = t0 + 45 * DAY_MS;

    // Like art-1 at t0, then like sibling art-2 (sharing author 'author:ada lovelace') at t0 + 10d
    const op1 = applyArticleState({
      articleIds: ['art-1'],
      action: 'thumbs_up',
      idempotencyKey: 'like-art-1-t0',
      now: t0,
    });
    applyArticleState({
      articleIds: ['art-2'],
      action: 'thumbs_up',
      idempotencyKey: 'like-art-2-t10',
      now: tReinforce,
    });

    const beforeUndoPref = db
      .prepare(
        "SELECT strength, evidence_count, last_reinforced FROM user_preference_memory WHERE type = 'author' AND label = 'author:ada_lovelace' AND polarity = 'positive'",
      )
      .get() as {
      strength: number;
      evidence_count: number;
      last_reinforced: number;
    };
    expect(beforeUndoPref.evidence_count).toBe(2);
    expect(beforeUndoPref.last_reinforced).toBe(tReinforce);

    // Undo op1 at t0 + 45 days (exact 45-day half-life of op1's delta)
    const undoRes = undoArticleState({
      operationId: op1.operationId,
      now: tUndoAfterHalfLife,
    });
    expect(undoRes.restoredArticleIds).toEqual(['art-1']);
    expect(getArticleState('art-1')?.thumbsUp).toBe(false);

    const afterUndoPref = db
      .prepare(
        "SELECT strength, evidence_count, last_reinforced FROM user_preference_memory WHERE type = 'author' AND label = 'author:ada_lovelace' AND polarity = 'positive'",
      )
      .get() as {
      strength: number;
      evidence_count: number;
      last_reinforced: number;
    };
    // Evidence count decrements from 2 -> 1 (art-2's reinforcement remains intact!)
    expect(afterUndoPref.evidence_count).toBe(1);
    expect(afterUndoPref.last_reinforced).toBe(tUndoAfterHalfLife);
    expect(afterUndoPref.strength).toBeGreaterThan(0);
    expect(afterUndoPref.strength).toBeLessThan(beforeUndoPref.strength);

    // Verify exact undone_at metadata timestamp on op1's interaction row
    const undoneInteraction = db
      .prepare(
        "SELECT timestamp, json_extract(metadata, '$.undone_at') AS undone_at FROM user_interactions WHERE article_id = 'art-1' AND interaction_type = 'thumbs_up'",
      )
      .get() as { timestamp: number; undone_at: number };
    expect(undoneInteraction.timestamp).toBe(t0);
    expect(undoneInteraction.undone_at).toBe(tUndoAfterHalfLife);
  });

  it('verifies online and offline entry points, domain conflict rules, and boost/reversal replay', async () => {
    const { POST: postArticleState } =
      await import('../../routes/api/article-state/+server');
    const { POST: postArticleStateUndo } =
      await import('../../routes/api/article-state/undo/+server');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');
    const { OFFLINE_PROTOCOL_HEADER, OFFLINE_PROTOCOL_VERSION } =
      await import('#lib/server/auth/csrf.ts');
    const { getArticleState } = await import('./article-state');
    const { toOfflineMutationType, toStateAction } =
      await import('#lib/client/triage.ts');

    const db = testDb.db;
    const baseNow = Date.now();

    const callOnlineState = async (body: Record<string, unknown>) =>
      postArticleState({
        request: new Request('http://localhost/api/article-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        locals: { sessionId: 'sess-test' },
      } as never);

    const callOnlineUndo = async (body: Record<string, unknown>) =>
      postArticleStateUndo({
        request: new Request('http://localhost/api/article-state/undo', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        locals: { sessionId: 'sess-test' },
      } as never);

    const callOfflineInteraction = async (
      body: Record<string, unknown>,
      idempotencyKey: string,
    ) =>
      postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-offline-idempotency-key': idempotencyKey,
            [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
          },
          body: JSON.stringify(body),
        }),
        locals: { sessionId: 'sess-test' },
      } as never);

    // 1. Online boost/reversal lifecycle via client triage mapping -> /api/article-state -> /api/article-state/undo:
    // thumbs_down ('reject') -> boost -> unthumbs_up -> undo unthumbs_up
    const rejectRes = await callOnlineState({
      articleId: 'art-1',
      action: toStateAction('thumbs_down'),
      idempotencyKey: 'online-reject-1',
    });
    expect(rejectRes.status).toBe(200);
    expect(getArticleState('art-1')).toMatchObject({
      hidden: true,
      rejected: true,
      thumbsDown: true,
      thumbsUp: false,
    });

    // Boost supersedes reject/thumbs_down, clears hidden & rejected, sets thumbsUp = true, and reverses negative preference
    const boostRes = await callOnlineState({
      articleId: 'art-1',
      action: toStateAction('boost'),
      idempotencyKey: 'online-boost-1',
    });
    expect(boostRes.status).toBe(200);
    const boostJson = (await boostRes.json()) as {
      operationId: string;
      idempotent: boolean;
    };
    expect(boostJson.idempotent).toBe(false);
    expect(getArticleState('art-1')).toMatchObject({
      hidden: false,
      rejected: false,
      thumbsDown: false,
      thumbsUp: true,
    });

    // Negative preference rows from the superseded reject were cleanly deleted
    const activeNegativePrefs = db
      .prepare(
        "SELECT COUNT(*) AS count FROM user_preference_memory WHERE polarity = 'negative' AND label = 'author:ada_lovelace'",
      )
      .get() as { count: number };
    expect(activeNegativePrefs.count).toBe(0);

    const positiveBeforeReplay = db
      .prepare(
        "SELECT strength, evidence_count FROM user_preference_memory WHERE polarity = 'positive' AND label = 'author:ada_lovelace'",
      )
      .get() as { strength: number; evidence_count: number };
    expect(positiveBeforeReplay.evidence_count).toBe(1);

    // Replaying the same online boost idempotencyKey is a no-op and never multiplies preference evidence or webhooks
    const webhooksAfterBoost =
      webhookMocks.dispatchWebhookEvent.mock.calls.length;
    const boostReplayRes = await callOnlineState({
      articleId: 'art-1',
      action: toStateAction('boost'),
      idempotencyKey: 'online-boost-1',
    });
    const boostReplayJson = (await boostReplayRes.json()) as {
      idempotent: boolean;
    };
    expect(boostReplayJson.idempotent).toBe(true);
    const positiveAfterReplay = db
      .prepare(
        "SELECT strength, evidence_count FROM user_preference_memory WHERE polarity = 'positive' AND label = 'author:ada_lovelace'",
      )
      .get() as { strength: number; evidence_count: number };
    expect(positiveAfterReplay).toEqual(positiveBeforeReplay);
    expect(webhookMocks.dispatchWebhookEvent).toHaveBeenCalledTimes(
      webhooksAfterBoost,
    );

    // unthumbs_up retracts boost's positive delta without re-hiding the article
    const unthumbsRes = await callOnlineState({
      articleId: 'art-1',
      action: toStateAction('unthumbs_up'),
      idempotencyKey: 'online-unthumbs-1',
    });
    const unthumbsJson = (await unthumbsRes.json()) as { operationId: string };
    expect(getArticleState('art-1')).toMatchObject({
      hidden: false,
      rejected: false,
      thumbsUp: false,
    });
    const positiveAfterUnthumbs = db
      .prepare(
        "SELECT COUNT(*) AS count FROM user_preference_memory WHERE polarity = 'positive' AND label = 'author:ada_lovelace'",
      )
      .get() as { count: number };
    expect(positiveAfterUnthumbs.count).toBe(0);

    // Undo of unthumbs_up restores thumbsUp = true (and replaying undo is idempotent)
    const undoUnthumbsRes = await callOnlineUndo({
      operationId: unthumbsJson.operationId,
    });
    expect(undoUnthumbsRes.status).toBe(200);
    expect(getArticleState('art-1')?.thumbsUp).toBe(true);
    const undoUnthumbsReplay = await callOnlineUndo({
      operationId: unthumbsJson.operationId,
    });
    expect(undoUnthumbsReplay.status).toBe(200);
    expect(await undoUnthumbsReplay.json()).toMatchObject({
      alreadyUndone: true,
      restoredArticleIds: [],
      conflicts: [],
    });

    // 2. Offline entry point (/api/interactions with offline protocol headers):
    // Verify idempotent boost replay, orthogonal domain acceptance (200), and stale same-domain conflict (409)
    const offlineBoostRes = await callOfflineInteraction(
      {
        articleId: 'art-2',
        type: toOfflineMutationType('boost'),
        queuedAt: baseNow + 1_000,
      },
      'offline-boost-art-2',
    );
    expect(offlineBoostRes.status).toBe(200);
    expect(getArticleState('art-2')?.thumbsUp).toBe(true);

    // Offline replay with same idempotency key returns idempotent: true without duplicating boost preference deltas
    const offlineBoostReplay = await callOfflineInteraction(
      {
        articleId: 'art-2',
        type: toOfflineMutationType('boost'),
        queuedAt: baseNow + 1_000,
      },
      'offline-boost-art-2',
    );
    expect(offlineBoostReplay.status).toBe(200);
    expect(
      ((await offlineBoostReplay.json()) as { idempotent: boolean }).idempotent,
    ).toBe(true);

    // Stale offline thumbs_down queued BEFORE the boost (same feedback domain) is rejected with HTTP 409
    const staleFeedbackConflict = await callOfflineInteraction(
      {
        articleId: 'art-2',
        type: toOfflineMutationType('thumbs_down'),
        queuedAt: baseNow - 30_000,
      },
      'offline-stale-thumbs-down-art-2',
    );
    expect(staleFeedbackConflict.status).toBe(409);
    expect(getArticleState('art-2')?.thumbsUp).toBe(true);
    expect(getArticleState('art-2')?.hidden).toBe(false);

    // Offline save queued BEFORE the boost (orthogonal saved domain) succeeds with HTTP 200
    const orthogonalSaveRes = await callOfflineInteraction(
      {
        articleId: 'art-2',
        type: toOfflineMutationType('save'),
        queuedAt: baseNow - 30_000,
      },
      'offline-orthogonal-save-art-2',
    );
    expect(orthogonalSaveRes.status).toBe(200);
    expect(getArticleState('art-2')).toMatchObject({
      saved: true,
      thumbsUp: true,
      hidden: false,
    });

    // 3. Online /api/interactions entry point (without x-offline-idempotency-key -> recordInteraction):
    // Verify hide -> boost (synthetic unhide at timestamp - 1 + negative retraction) -> unthumbs_up
    const callOnlineInteraction = async (body: Record<string, unknown>) =>
      postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        locals: { sessionId: 'sess-test' },
      } as never);

    expect(
      (await callOnlineInteraction({ articleId: 'art-3', type: 'hide' }))
        .status,
    ).toBe(200);
    expect(getArticleState('art-3')?.hidden).toBe(true);

    expect(
      (await callOnlineInteraction({ articleId: 'art-3', type: 'boost' }))
        .status,
    ).toBe(200);
    expect(getArticleState('art-3')).toMatchObject({
      hidden: false,
      thumbsUp: true,
      rejected: false,
    });

    expect(
      (await callOnlineInteraction({ articleId: 'art-3', type: 'unthumbs_up' }))
        .status,
    ).toBe(200);
    expect(getArticleState('art-3')).toMatchObject({
      hidden: false,
      thumbsUp: false,
    });
  });

  it('maintains combined score parity across scoring.ts, preferences.ts, ranking-freshness.ts, and feed/resume.ts', async () => {
    const { refreshCombinedScore, computeCombinedScoreFromRow } =
      await import('./scoring');
    const { updateHeuristicScore } = await import('./preferences');
    const { refreshRankingAfterGlobalProfileMutation } =
      await import('./ranking-freshness');
    const { reconcileResumedFeeds } = await import('./feed/resume');

    const db = testDb.db;
    const now = 1_700_000_500_000;

    // Configure art-1 with Jev score, art-2 with legacy AI metadata (no Jev score), and art-3 with heuristic only
    db.prepare('UPDATE articles SET jev_score = 84 WHERE id = ?').run('art-1');
    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, analysis_status, ai_relevance_score, quality_score, novelty_score, topics, entities, signals, processed_at, created_at)
       VALUES ('ai-meta-2', 'art-2', 'ready', 0.8, 0.7, 0.6, '["databases"]', '[]', '[]', ?, ?)`,
    ).run(now, now);

    updateHeuristicScore('art-1', { now });
    updateHeuristicScore('art-2', { now });
    updateHeuristicScore('art-3', { now });

    const directScores = (
      db
        .prepare(
          'SELECT id, heuristic_score, combined_score, jev_score FROM articles ORDER BY id ASC',
        )
        .all() as Array<{
        id: string;
        heuristic_score: number;
        combined_score: number;
        jev_score: number | null;
      }>
    ).map((row) => ({ ...row }));

    expect(directScores[0].combined_score).toBe(
      computeCombinedScoreFromRow(directScores[0].heuristic_score, {
        jev_score: 84,
        has_ai_analysis: 0,
        ai_relevance_score: 0.8,
        quality_score: 0.7,
        novelty_score: 0.6,
      }),
    );
    expect(directScores[1].combined_score).toBe(
      computeCombinedScoreFromRow(directScores[1].heuristic_score, {
        jev_score: null,
        has_ai_analysis: 1,
        ai_relevance_score: 0.8,
        quality_score: 0.7,
        novelty_score: 0.6,
      }),
    );

    // Refresh via global profile mutation SQL formula and verify legacy AI & heuristic combined_score parity
    // (Note: global profile mutation intentionally resets jev_score on enabled feeds so Jev re-evaluates)
    refreshRankingAfterGlobalProfileMutation();
    const afterGlobalScores = new Map(
      (
        db
          .prepare('SELECT id, heuristic_score, combined_score FROM articles')
          .all() as Array<{
          id: string;
          heuristic_score: number;
          combined_score: number;
        }>
      ).map((r) => [r.id, r]),
    );
    expect(afterGlobalScores.get('art-2')?.combined_score).toBe(
      directScores[1].combined_score,
    );
    expect(afterGlobalScores.get('art-3')?.combined_score).toBe(
      directScores[2].combined_score,
    );

    // Verify feed resume SQL combined_score formula matches refreshCombinedScore on legacy AI & heuristic rows
    db.prepare('UPDATE articles SET combined_score = 0 WHERE id IN (?, ?)').run(
      'art-2',
      'art-3',
    );
    reconcileResumedFeeds(['feed-main'], { now });
    const afterResumeArt2 = db
      .prepare('SELECT combined_score FROM articles WHERE id = ?')
      .get('art-2') as { combined_score: number };
    const afterResumeArt3 = db
      .prepare('SELECT combined_score FROM articles WHERE id = ?')
      .get('art-3') as { combined_score: number };

    refreshCombinedScore('art-2');
    refreshCombinedScore('art-3');
    const canonicalArt2 = db
      .prepare('SELECT combined_score FROM articles WHERE id = ?')
      .get('art-2') as { combined_score: number };
    const canonicalArt3 = db
      .prepare('SELECT combined_score FROM articles WHERE id = ?')
      .get('art-3') as { combined_score: number };

    expect(afterResumeArt2.combined_score).toBe(canonicalArt2.combined_score);
    expect(afterResumeArt3.combined_score).toBe(canonicalArt3.combined_score);
  });
});
