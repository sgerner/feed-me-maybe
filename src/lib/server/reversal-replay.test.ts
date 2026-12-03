import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { POST as postArticleState } from '../../routes/api/article-state/+server';
import { POST as postArticleStateUndo } from '../../routes/api/article-state/undo/+server';
import { POST as postInteractions } from '../../routes/api/interactions/+server';
import { POST as postSettings } from '../../routes/api/settings/+server';
import {
  OFFLINE_PROTOCOL_HEADER,
  OFFLINE_PROTOCOL_VERSION,
} from '#lib/server/auth/csrf.ts';
import {
  applyMutationToArticle,
  matchesOfflineVisibility,
} from '#lib/offline/state.ts';
import type { OfflineArticle } from '#lib/offline/types.ts';

function jsonPost(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe('cross-entrypoint reversal and idempotent replay', () => {
  let testDb: TestDbHandle;
  const authLocals = { sessionId: 'test-session' };

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-reversal-replay-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  async function seedFeedAndArticles(
    feedId: string,
    articles: Array<{
      id: string;
      title: string;
      categories?: string[];
      topics?: string[];
      fetchedAt?: number;
    }>,
  ) {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(feedId, `https://example.com/${feedId}.xml`, feedId, now, now);

    for (const article of articles) {
      const ts = article.fetchedAt ?? now;
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, content, categories,
            heuristic_score, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 50, ?, ?, ?)`,
      ).run(
        article.id,
        feedId,
        `https://example.com/${article.id}`,
        article.title,
        article.title,
        article.title,
        JSON.stringify(article.categories ?? []),
        ts,
        ts,
        ts,
      );
      if (article.topics?.length) {
        db.prepare(
          `INSERT INTO article_ai_metadata
             (id, article_id, analysis_status, topics, entities, content_type, signals,
              ai_relevance_score, quality_score, novelty_score, processed_at, created_at)
           VALUES (?, ?, 'ready', ?, '[]', '', '[]', 0.8, 0.8, 0.8, ?, ?)`,
        ).run(
          `meta-${article.id}`,
          article.id,
          JSON.stringify(article.topics),
          ts,
          ts,
        );
      }
    }
    return db;
  }

  it('replays POST /api/article-state and POST /api/article-state/undo idempotently across boost, reject, and conflict states', async () => {
    const db = await seedFeedAndArticles('api-state-feed', [
      {
        id: 'boost-item',
        title: 'Distributed Consensus Deep Dive',
        categories: ['consensus'],
      },
      {
        id: 'conflict-item',
        title: 'Kernel Scheduling Notes',
        categories: ['kernel'],
      },
    ]);

    const firstBoostRes = await postArticleState({
      request: jsonPost('http://localhost/api/article-state', {
        articleId: 'boost-item',
        action: 'boost',
        idempotencyKey: 'idem-boost-1',
      }),
      locals: authLocals,
    } as never);
    expect(firstBoostRes.status).toBe(200);
    const firstBoost = (await firstBoostRes.json()) as {
      operationId: string;
      idempotencyKey: string;
      idempotent: boolean;
      changes: Array<{ after: { thumbsUp: boolean; boosted: boolean } }>;
    };
    expect(firstBoost.idempotent).toBe(false);
    expect(firstBoost.changes[0].after.thumbsUp).toBe(true);
    expect(firstBoost.changes[0].after.boosted).toBe(true);

    const rowAfterFirst = db
      .prepare(
        'SELECT thumbs_up, boosted, state_version FROM articles WHERE id = ?',
      )
      .get('boost-item') as {
      thumbs_up: number;
      boosted: number;
      state_version: number;
    };
    expect(rowAfterFirst).toEqual({
      thumbs_up: 1,
      boosted: 1,
      state_version: 1,
    });

    const prefAfterFirst = db
      .prepare(
        'SELECT evidence_count, strength, raw_mass FROM user_preference_memory WHERE label = ?',
      )
      .get('topic:consensus') as {
      evidence_count: number;
      strength: number;
      raw_mass: number;
    };
    expect(prefAfterFirst.evidence_count).toBe(1);

    // Duplicate replay via Idempotency-Key header returns idempotent: true without double-reinforcing
    const replayBoostRes = await postArticleState({
      request: jsonPost(
        'http://localhost/api/article-state',
        { articleId: 'boost-item', action: 'boost' },
        { 'idempotency-key': 'idem-boost-1' },
      ),
      locals: authLocals,
    } as never);
    expect(replayBoostRes.status).toBe(200);
    const replayBoost = (await replayBoostRes.json()) as {
      operationId: string;
      idempotent: boolean;
    };
    expect(replayBoost.idempotent).toBe(true);
    expect(replayBoost.operationId).toBe(firstBoost.operationId);

    // Reusing the same idempotencyKey for a different action is rejected with 409
    const mismatchedActionRes = await postArticleState({
      request: jsonPost('http://localhost/api/article-state', {
        articleId: 'boost-item',
        action: 'hide',
        idempotencyKey: 'idem-boost-1',
      }),
      locals: authLocals,
    } as never);
    expect(mismatchedActionRes.status).toBe(409);

    expect(
      db
        .prepare(
          'SELECT evidence_count FROM user_preference_memory WHERE label = ?',
        )
        .get('topic:consensus'),
    ).toEqual({ evidence_count: 1 });
    expect(
      db
        .prepare('SELECT state_version FROM articles WHERE id = ?')
        .get('boost-item'),
    ).toEqual({ state_version: 1 });

    // Undo by idempotencyKey reverses persisted boost + preference memory
    const undoRes = await postArticleStateUndo({
      request: jsonPost('http://localhost/api/article-state/undo', {
        idempotencyKey: 'idem-boost-1',
      }),
      locals: authLocals,
    } as never);
    expect(undoRes.status).toBe(200);
    const undoBody = (await undoRes.json()) as {
      alreadyUndone: boolean;
      restoredArticleIds: string[];
      conflicts: string[];
    };
    expect(undoBody.alreadyUndone).toBe(false);
    expect(undoBody.restoredArticleIds).toEqual(['boost-item']);
    expect(undoBody.conflicts).toEqual([]);
    expect(
      db
        .prepare(
          'SELECT thumbs_up, boosted, state_version FROM articles WHERE id = ?',
        )
        .get('boost-item'),
    ).toEqual({ thumbs_up: 0, boosted: 0, state_version: 2 });

    // Replaying the same undo by operationId is idempotent (alreadyUndone: true)
    const replayUndoRes = await postArticleStateUndo({
      request: jsonPost('http://localhost/api/article-state/undo', {
        operationId: firstBoost.operationId,
      }),
      locals: authLocals,
    } as never);
    expect(replayUndoRes.status).toBe(200);
    expect(await replayUndoRes.json()).toMatchObject({
      operationId: firstBoost.operationId,
      alreadyUndone: true,
      restoredArticleIds: [],
      conflicts: [],
    });
    expect(
      db
        .prepare('SELECT state_version FROM articles WHERE id = ?')
        .get('boost-item'),
    ).toEqual({ state_version: 2 });

    // Intermediate state mutation reports conflict on stale undo without clobbering newer state
    const hideRes = await postArticleState({
      request: jsonPost('http://localhost/api/article-state', {
        articleId: 'conflict-item',
        action: 'hide',
      }),
      locals: authLocals,
    } as never);
    const hideOp = (await hideRes.json()) as { operationId: string };
    await postArticleState({
      request: jsonPost('http://localhost/api/article-state', {
        articleId: 'conflict-item',
        action: 'save',
      }),
      locals: authLocals,
    } as never);
    const staleUndoRes = await postArticleStateUndo({
      request: jsonPost('http://localhost/api/article-state/undo', {
        operationId: hideOp.operationId,
      }),
      locals: authLocals,
    } as never);
    expect(staleUndoRes.status).toBe(200);
    expect(await staleUndoRes.json()).toMatchObject({
      alreadyUndone: false,
      restoredArticleIds: [],
      conflicts: ['conflict-item'],
    });
    expect(
      db
        .prepare('SELECT hidden, saved FROM articles WHERE id = ?')
        .get('conflict-item'),
    ).toEqual({ hidden: 1, saved: 1 });
  });

  it('preserves hide_on_open rollback (#126) and manual-hide provenance (#224) across interactions, article-state, and undo', async () => {
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { getArticleHideReason } =
      await import('#lib/server/preferences.ts');
    const db = await seedFeedAndArticles('open-hide-feed', [
      { id: 'open-only', title: 'Open Only Article' },
      { id: 'open-then-manual', title: 'Open Then Manual Hide Article' },
    ]);
    applySettingsMutation('hide_on_open', 'true');

    // 1. Open via POST /api/interactions triggers hide_on_open
    const openRes = await postInteractions({
      request: jsonPost('http://localhost/api/interactions', {
        articleId: 'open-only',
        type: 'open',
      }),
      locals: authLocals,
    } as never);
    expect(openRes.status).toBe(200);
    expect(await openRes.json()).toEqual({
      success: true,
      read: true,
      hidden: true,
    });
    expect(getArticleHideReason('open-only')).toBe('hide_on_open');

    // 2. Unread via POST /api/article-state rolls back both read and hide_on_open
    const unreadRes = await postArticleState({
      request: jsonPost('http://localhost/api/article-state', {
        articleId: 'open-only',
        action: 'unread',
      }),
      locals: authLocals,
    } as never);
    const unreadOp = (await unreadRes.json()) as { operationId: string };
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('open-only'),
    ).toEqual({ read: 0, hidden: 0 });
    expect(getArticleHideReason('open-only')).toBeNull();

    // 3. Undoing unread via POST /api/article-state/undo restores read=1, hidden=1, and hide_on_open provenance
    const undoUnreadRes = await postArticleStateUndo({
      request: jsonPost('http://localhost/api/article-state/undo', {
        operationId: unreadOp.operationId,
      }),
      locals: authLocals,
    } as never);
    expect(undoUnreadRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('open-only'),
    ).toEqual({ read: 1, hidden: 1 });
    expect(getArticleHideReason('open-only')).toBe('hide_on_open');

    // 4. Explicit hide after open-hide upgrades provenance to manual_hide; unread keeps hidden=1
    await postInteractions({
      request: jsonPost('http://localhost/api/interactions', {
        articleId: 'open-then-manual',
        type: 'open',
      }),
      locals: authLocals,
    } as never);
    const manualHideRes = await postArticleState({
      request: jsonPost('http://localhost/api/article-state', {
        articleId: 'open-then-manual',
        action: 'hide',
      }),
      locals: authLocals,
    } as never);
    const manualHideOp = (await manualHideRes.json()) as {
      operationId: string;
    };
    expect(getArticleHideReason('open-then-manual')).toBe('manual_hide');

    // Undoing the explicit hide falls back to the underlying hide_on_open state
    await postArticleStateUndo({
      request: jsonPost('http://localhost/api/article-state/undo', {
        operationId: manualHideOp.operationId,
      }),
      locals: authLocals,
    } as never);
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('open-then-manual'),
    ).toEqual({ read: 1, hidden: 1 });
    expect(getArticleHideReason('open-then-manual')).toBe('hide_on_open');
  });

  it('replays offline outbox mutations idempotently via POST /api/interactions and rejects stale queuedAt replays', async () => {
    const db = await seedFeedAndArticles('offline-replay-feed', [
      {
        id: 'offline-target',
        title: 'Offline Outbox Target',
        categories: ['offline-sync'],
      },
    ]);

    const offlineHeaders = {
      [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
      'x-offline-idempotency-key': 'outbox-mut-1',
    };

    const firstOfflineRes = await postInteractions({
      request: jsonPost(
        'http://localhost/api/interactions',
        {
          articleId: 'offline-target',
          type: 'boost',
          queuedAt: Date.now(),
        },
        offlineHeaders,
      ),
      locals: authLocals,
    } as never);
    expect(firstOfflineRes.status).toBe(200);
    const firstOffline = (await firstOfflineRes.json()) as {
      success: boolean;
      idempotent: boolean;
      operationId: string;
    };
    expect(firstOffline.success).toBe(true);
    expect(firstOffline.idempotent).toBe(false);

    // Duplicate outbox replay returns idempotent: true without incrementing state_version or evidence
    const secondOfflineRes = await postInteractions({
      request: jsonPost(
        'http://localhost/api/interactions',
        {
          articleId: 'offline-target',
          type: 'boost',
          queuedAt: Date.now(),
        },
        offlineHeaders,
      ),
      locals: authLocals,
    } as never);
    expect(secondOfflineRes.status).toBe(200);
    expect(await secondOfflineRes.json()).toMatchObject({
      success: true,
      idempotent: true,
      operationId: firstOffline.operationId,
    });
    expect(
      db
        .prepare(
          'SELECT thumbs_up, boosted, state_version FROM articles WHERE id = ?',
        )
        .get('offline-target'),
    ).toEqual({ thumbs_up: 1, boosted: 1, state_version: 1 });

    // Offline mutation can be reversed through POST /api/article-state/undo using offline:<key>
    const undoOfflineRes = await postArticleStateUndo({
      request: jsonPost('http://localhost/api/article-state/undo', {
        idempotencyKey: 'offline:outbox-mut-1',
      }),
      locals: authLocals,
    } as never);
    expect(undoOfflineRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT thumbs_up, boosted FROM articles WHERE id = ?')
        .get('offline-target'),
    ).toEqual({ thumbs_up: 0, boosted: 0 });

    // Newer online save updates server timestamp; an older queuedAt outbox hide is rejected with 409
    const staleQueuedAt = Date.now() - 10_000;
    await postInteractions({
      request: jsonPost('http://localhost/api/interactions', {
        articleId: 'offline-target',
        type: 'save',
      }),
      locals: authLocals,
    } as never);

    const staleOfflineRes = await postInteractions({
      request: jsonPost(
        'http://localhost/api/interactions',
        {
          articleId: 'offline-target',
          type: 'thumbs_down',
          queuedAt: staleQueuedAt,
        },
        {
          [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
          'x-offline-idempotency-key': 'outbox-stale-2',
        },
      ),
      locals: authLocals,
    } as never);
    expect(staleOfflineRes.status).toBe(409);
    expect(
      db
        .prepare(
          'SELECT saved, hidden, thumbs_down, rejected FROM articles WHERE id = ?',
        )
        .get('offline-target'),
    ).toEqual({ saved: 1, hidden: 0, thumbs_down: 0, rejected: 0 });
  });

  it('maintains bounded strength (#207), auto-hide exemptions (#147/#224), cohort refresh (#198/#139), and settings reversal/replay', async () => {
    const { applyArticleState, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { getArticleHideReason } =
      await import('#lib/server/preferences.ts');
    const { getRankingFeedbackRevision } =
      await import('#lib/server/ranking-freshness.ts');

    const db = await seedFeedAndArticles('cross-entrypoint-feed', [
      { id: 'pos-1', title: 'Rust Async 1', topics: ['rustasync'] },
      { id: 'pos-2', title: 'Rust Async 2', topics: ['rustasync'] },
      { id: 'pos-3', title: 'Rust Async 3', topics: ['rustasync'] },
      { id: 'pos-4', title: 'Rust Async 4', topics: ['rustasync'] },
      { id: 'pos-5', title: 'Rust Async 5', topics: ['rustasync'] },
      { id: 'pos-6', title: 'Rust Async 6', topics: ['rustasync'] },
      { id: 'pos-7', title: 'Rust Async 7', topics: ['rustasync'] },
    ]);
    await seedFeedAndArticles('gossip-train-feed', [
      {
        id: 'neg-1',
        title: 'Alpha',
        topics: ['gossipcolumn'],
        categories: ['tabloid'],
      },
      {
        id: 'neg-2',
        title: 'Bravo',
        topics: ['gossipcolumn'],
        categories: ['tabloid'],
      },
      {
        id: 'neg-3',
        title: 'Charlie',
        topics: ['gossipcolumn'],
        categories: ['tabloid'],
      },
    ]);
    await seedFeedAndArticles('gossip-sibling-feed', [
      {
        id: 'neg-auto-sibling',
        title: 'Echo',
        topics: ['gossipcolumn'],
        categories: ['tabloid'],
      },
      {
        id: 'neg-exempt-sibling',
        title: 'Foxtrot',
        topics: ['gossipcolumn'],
        categories: ['tabloid'],
      },
    ]);

    // 1. Bounded strength (#207): repeated boosts via mixed entry points cap strength <= 1 while raw_mass > 1
    for (const id of ['pos-1', 'pos-2', 'pos-3']) {
      recordInteraction(id, 'boost');
    }
    const lastBoostOps: string[] = [];
    for (const id of ['pos-4', 'pos-5', 'pos-6', 'pos-7']) {
      const res = applyArticleState({ articleIds: [id], action: 'boost' });
      lastBoostOps.push(res.operationId);
    }

    const saturatedPref = db
      .prepare(
        'SELECT strength, raw_mass, evidence_count FROM user_preference_memory WHERE label = ? AND polarity = ?',
      )
      .get('topic:rustasync', 'positive') as {
      strength: number;
      raw_mass: number;
      evidence_count: number;
    };
    expect(saturatedPref.evidence_count).toBe(7);
    expect(saturatedPref.strength).toBeLessThanOrEqual(1);
    expect(saturatedPref.raw_mass).toBeGreaterThan(1);

    // Reversing one boost via undoArticleState and one via online unthumbs_up subtracts exact raw_mass
    undoArticleState(lastBoostOps[3]);
    await postInteractions({
      request: jsonPost('http://localhost/api/interactions', {
        articleId: 'pos-6',
        type: 'unthumbs_up',
      }),
      locals: authLocals,
    } as never);

    const afterReversalPref = db
      .prepare(
        'SELECT strength, raw_mass, evidence_count FROM user_preference_memory WHERE label = ? AND polarity = ?',
      )
      .get('topic:rustasync', 'positive') as {
      strength: number;
      raw_mass: number;
      evidence_count: number;
    };
    expect(afterReversalPref.evidence_count).toBe(5);
    expect(afterReversalPref.raw_mass).toBeLessThan(saturatedPref.raw_mass);
    expect(afterReversalPref.strength).toBeLessThanOrEqual(1);
    expect(
      db
        .prepare('SELECT thumbs_up, boosted FROM articles WHERE id = ?')
        .get('pos-6'),
    ).toEqual({ thumbs_up: 0, boosted: 0 });

    // 2. Exemptions (#147/#224): user-unhidden sibling stays visible when rejections auto-hide non-exempt sibling
    applyArticleState({ articleIds: ['neg-exempt-sibling'], action: 'hide' });
    applyArticleState({
      articleIds: ['neg-exempt-sibling'],
      action: 'unhide',
    });

    const reject1 = applyArticleState({
      articleIds: ['neg-1'],
      action: 'reject',
    });
    const reject2 = applyArticleState({
      articleIds: ['neg-2'],
      action: 'reject',
    });
    const reject3 = applyArticleState({
      articleIds: ['neg-3'],
      action: 'reject',
    });
    expect(reject1.changes[0].after.rejected).toBe(true);
    expect(reject2.changes[0].after.rejected).toBe(true);
    expect(reject3.changes[0].after.rejected).toBe(true);

    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('neg-auto-sibling'),
    ).toEqual({ hidden: 1 });
    expect(getArticleHideReason('neg-auto-sibling')).toBe('preference_model');
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('neg-exempt-sibling'),
    ).toEqual({ hidden: 0 });

    // 3. Global delete_pref_* -> restore_pref_* reversal & replay via POST /api/settings
    const gossipPref = db
      .prepare(
        'SELECT id FROM user_preference_memory WHERE label = ? AND polarity = ?',
      )
      .get('topic:gossipcolumn', 'negative') as { id: string };
    const revBeforeDelete = getRankingFeedbackRevision();

    const deletePrefRes = await postSettings({
      request: jsonPost('http://localhost/api/settings', {
        key: `delete_pref_${gossipPref.id}`,
        value: 'true',
      }),
      locals: authLocals,
    } as never);
    expect(deletePrefRes.status).toBe(200);
    const deletePrefBody = (await deletePrefRes.json()) as {
      success: boolean;
    };
    expect(deletePrefBody.success).toBe(true);
    expect(getRankingFeedbackRevision()).toBeGreaterThan(revBeforeDelete);

    // Deleting the topic:gossipcolumn preference lifts neg-auto-sibling above the -18 auto-hide threshold and unhides it
    const unhiddenSibling = db
      .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
      .get('neg-auto-sibling') as { hidden: number; heuristic_score: number };
    expect(unhiddenSibling.hidden).toBe(0);
    expect(unhiddenSibling.heuristic_score).toBeLessThan(50);

    // Restoring via restore_pref_<original_id> re-hides neg-auto-sibling, updates its heuristic_score (< 50), and spares exempt sibling
    const restorePrefRes = await postSettings({
      request: jsonPost('http://localhost/api/settings', {
        key: `restore_pref_${gossipPref.id}`,
        value: 'true',
      }),
      locals: authLocals,
    } as never);
    expect(restorePrefRes.status).toBe(200);
    const restoredSibling = db
      .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
      .get('neg-auto-sibling') as { hidden: number; heuristic_score: number };
    expect(restoredSibling.hidden).toBe(1);
    expect(restoredSibling.heuristic_score).toBeLessThan(50);
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('neg-exempt-sibling'),
    ).toEqual({ hidden: 0 });

    // 4. Global reset_training -> restore_archived_training round-trip preserves explicit hide provenance
    applyArticleState({ articleIds: ['pos-1'], action: 'hide' });
    expect(getArticleHideReason('pos-1')).toBe('manual_hide');

    const resetRes = await postSettings({
      request: jsonPost('http://localhost/api/settings', {
        key: 'reset_training',
        value: 'true',
      }),
      locals: authLocals,
    } as never);
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as {
      success: boolean;
    };
    expect(resetBody.success).toBe(true);
    expect(getArticleHideReason('pos-1')).toBe('manual_hide');
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('neg-auto-sibling'),
    ).toEqual({ hidden: 0 });

    const restoreArchiveRes = await postSettings({
      request: jsonPost('http://localhost/api/settings', {
        key: 'restore_archived_training',
        value: 'true',
      }),
      locals: authLocals,
    } as never);
    expect(restoreArchiveRes.status).toBe(200);
    expect(getArticleHideReason('pos-1')).toBe('manual_hide');
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('neg-auto-sibling'),
    ).toEqual({ hidden: 1 });
  });

  it('maintains client offline optimistic state reversal parity across unread, boost, restore, and visibility filters', () => {
    const baseArticle: OfflineArticle = {
      id: 'client-1',
      feed_id: 'f1',
      feed_enabled: 1,
      title: 'Client Parity Article',
      url: 'https://example.com/client-1',
      read: true,
      saved: false,
      hidden: true,
      hide_reason: 'hide_on_open',
      thumbs_up: false,
      thumbs_down: false,
      rejected: false,
      cleared_at: null,
    };

    // Unread on hide_on_open clears both read and hidden (#126)
    const afterUnreadOpenHide = applyMutationToArticle(baseArticle, 'unread');
    expect(afterUnreadOpenHide.read).toBe(false);
    expect(afterUnreadOpenHide.hidden).toBe(false);
    expect(afterUnreadOpenHide.hide_reason).toBeNull();
    expect(matchesOfflineVisibility(afterUnreadOpenHide, 'visible')).toBe(true);

    // Unread on manual_hide keeps hidden=true
    const manualHidden = applyMutationToArticle(afterUnreadOpenHide, 'hide');
    expect(manualHidden.hide_reason).toBe('manual_hide');
    const unreadManualHide = applyMutationToArticle(
      { ...manualHidden, read: true },
      'unread',
    );
    expect(unreadManualHide.read).toBe(false);
    expect(unreadManualHide.hidden).toBe(true);
    expect(matchesOfflineVisibility(unreadManualHide, 'hidden')).toBe(true);

    // Reject -> restore and reject -> boost round-trips (#197/#157/#233)
    const rejected = applyMutationToArticle(afterUnreadOpenHide, 'thumbs_down');
    expect(rejected.hidden).toBe(true);
    expect(rejected.thumbs_down).toBe(true);
    expect(rejected.rejected).toBe(true);
    expect(rejected.hide_reason).toBe('rejected');
    expect(matchesOfflineVisibility(rejected, 'rejected')).toBe(true);

    const boostedFromRejected = applyMutationToArticle(rejected, 'boost');
    expect(boostedFromRejected.thumbs_up).toBe(true);
    expect(boostedFromRejected.thumbs_down).toBe(false);
    expect(boostedFromRejected.rejected).toBe(false);
    expect(boostedFromRejected.hidden).toBe(false);
    expect(boostedFromRejected.hide_reason).toBeNull();
    expect(matchesOfflineVisibility(boostedFromRejected, 'visible')).toBe(true);

    const unliked = applyMutationToArticle(boostedFromRejected, 'unthumbs_up');
    expect(unliked.thumbs_up).toBe(false);
  });
});
