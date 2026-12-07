import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { POST as postArticleState } from '../../routes/api/article-state/+server';
import { GET as getRecovery } from '../../routes/api/article-state/recovery/+server';
import { POST as postArticleStateUndo } from '../../routes/api/article-state/undo/+server';
import { GET as getArticlesApi } from '../../routes/api/articles/+server';
import { POST as postClearFeed } from '../../routes/api/feeds/[id]/clear/+server';
import { POST as postInteractions } from '../../routes/api/interactions/+server';
import { GET as getOfflineArticles } from '../../routes/api/offline/articles/+server';
import { POST as postSettings } from '../../routes/api/settings/+server';
import { load as loadReaderArticle } from '../../routes/articles/[id]/+page.server';
import { applyTriageActionToArticle } from '#lib/client/triage.ts';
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
    const { getArticleHideReason } = await import('#lib/server/preferences.ts');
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
    const { getArticleHideReason } = await import('#lib/server/preferences.ts');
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

    const boostedFromRejected = applyMutationToArticle(
      { ...rejected, boosted: false },
      'boost',
    );
    expect(boostedFromRejected.thumbs_up).toBe(true);
    expect(boostedFromRejected.boosted).toBe(true);
    expect(boostedFromRejected.thumbs_down).toBe(false);
    expect(boostedFromRejected.rejected).toBe(false);
    expect(boostedFromRejected.hidden).toBe(false);
    expect(boostedFromRejected.hide_reason).toBeNull();
    expect(matchesOfflineVisibility(boostedFromRejected, 'visible')).toBe(true);

    // Repeat thumbs_up on visible boosted article preserves boosted: true, while unthumbs_up clears it
    expect(
      applyMutationToArticle(boostedFromRejected, 'thumbs_up').boosted,
    ).toBe(true);
    const unliked = applyMutationToArticle(boostedFromRejected, 'unthumbs_up');
    expect(unliked.thumbs_up).toBe(false);
    expect(unliked.boosted).toBe(false);

    // Card triage helper maintains identical boosted transitions
    const triageBoosted = applyTriageActionToArticle(
      {
        hidden: true,
        thumbs_up: false,
        boosted: false,
        thumbs_down: true,
        rejected: true,
      },
      'boost',
    );
    expect(triageBoosted).toEqual({
      hidden: false,
      thumbs_up: true,
      boosted: true,
      thumbs_down: false,
      rejected: false,
    });
    expect(applyTriageActionToArticle(triageBoosted, 'thumbs_up').boosted).toBe(
      true,
    );
    expect(
      applyTriageActionToArticle(triageBoosted, 'unthumbs_up').boosted,
    ).toBe(false);
  });

  it('preserves provenance, hidden-open guards, and boosted state across SSR reader load, recovery API, and offline bootstrap API', async () => {
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const db = await seedFeedAndArticles('reader-recovery-feed', [
      { id: 'reader-open-1', title: 'SSR Reader Open Story' },
      { id: 'reader-manual-1', title: 'SSR Manual Hidden Story' },
      { id: 'reader-rejected-1', title: 'SSR Rejected Story' },
    ]);
    await seedFeedAndArticles('reader-cleared-feed', [
      { id: 'reader-cleared-1', title: 'SSR Cleared Story' },
    ]);
    applySettingsMutation('hide_on_open', 'true');

    // 1. SSR reader load on visible unread story records open + hide_on_open
    const loadedOpen = (await loadReaderArticle({
      params: { id: 'reader-open-1' },
      locals: authLocals,
      url: new URL('http://localhost/articles/reader-open-1'),
    } as never)) as {
      article: {
        read: number;
        hidden: number;
        explicitly_hidden: boolean;
        hide_reason: string | null;
        boosted: number;
      };
    };
    expect(loadedOpen.article).toMatchObject({
      read: 1,
      hidden: 1,
      explicitly_hidden: false,
      hide_reason: 'hide_on_open',
      boosted: 0,
    });

    // 2. Manual hide, reject, and clear_feed populate distinct provenance states
    await postArticleState({
      request: jsonPost('http://localhost/api/article-state', {
        articleId: 'reader-manual-1',
        action: 'hide',
      }),
      locals: authLocals,
    } as never);
    const rejectRes = await postArticleState({
      request: jsonPost('http://localhost/api/article-state', {
        articleId: 'reader-rejected-1',
        action: 'reject',
      }),
      locals: authLocals,
    } as never);
    const rejectOp = (await rejectRes.json()) as { operationId: string };
    const clearFeedRes = await postClearFeed({
      params: { id: 'reader-cleared-feed' },
      locals: authLocals,
    } as never);
    expect(clearFeedRes.status).toBe(200);
    expect(await clearFeedRes.json()).toMatchObject({
      success: true,
      cleared: 1,
    });

    // SSR reader load on already-hidden / rejected items does NOT mark them read via implicit open
    const loadedManual = (await loadReaderArticle({
      params: { id: 'reader-manual-1' },
      locals: authLocals,
      url: new URL('http://localhost/articles/reader-manual-1'),
    } as never)) as {
      article: {
        read: number;
        hidden: number;
        explicitly_hidden: boolean;
        hide_reason: string | null;
      };
    };
    expect(loadedManual.article).toMatchObject({
      read: 0,
      hidden: 1,
      explicitly_hidden: true,
      hide_reason: 'manual_hide',
    });

    const loadedRejected = (await loadReaderArticle({
      params: { id: 'reader-rejected-1' },
      locals: authLocals,
      url: new URL('http://localhost/articles/reader-rejected-1'),
    } as never)) as {
      article: {
        read: number;
        hidden: number;
        rejected: number;
        hide_reason: string | null;
      };
    };
    expect(loadedRejected.article).toMatchObject({
      read: 0,
      hidden: 1,
      rejected: 1,
      hide_reason: 'rejected',
    });

    // 3. GET /api/article-state/recovery partitions provenance accurately and excludes cleared items
    const queryRecoveryIds = async (params: string) => {
      const res = await getRecovery({
        locals: authLocals,
        url: new URL(`http://localhost/api/article-state/recovery?${params}`),
      } as never);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        articles: Array<{ id: string; hideReason: string | null }>;
      };
      return body.articles.map((a) => a.id);
    };

    expect(await queryRecoveryIds('reason=manual_hide')).toEqual([
      'reader-manual-1',
    ]);
    expect(await queryRecoveryIds('reason=rejected&kind=rejected')).toEqual([
      'reader-rejected-1',
    ]);
    expect(await queryRecoveryIds('reason=hide_on_open')).toEqual([
      'reader-open-1',
    ]);
    const actionableIds = await queryRecoveryIds('reason=actionable');
    expect(actionableIds).toContain('reader-manual-1');
    expect(actionableIds).toContain('reader-rejected-1');
    expect(actionableIds).not.toContain('reader-open-1');
    expect(await queryRecoveryIds('reason=all')).not.toContain(
      'reader-cleared-1',
    );
    expect(
      db
        .prepare(
          'SELECT hidden, cleared_at IS NOT NULL AS is_cleared FROM articles WHERE id = ?',
        )
        .get('reader-cleared-1'),
    ).toEqual({ hidden: 1, is_cleared: 1 });

    // Declarative { state: { hidden: false } } on POST /api/article-state restores manual hide and supports undo
    const declUnhideRes = await postArticleState({
      request: jsonPost('http://localhost/api/article-state', {
        articleId: 'reader-manual-1',
        state: { hidden: false },
      }),
      locals: authLocals,
    } as never);
    expect(declUnhideRes.status).toBe(200);
    const declUnhide = (await declUnhideRes.json()) as { operationId: string };
    expect(await queryRecoveryIds('reason=manual_hide')).toEqual([]);
    await postArticleStateUndo({
      request: jsonPost('http://localhost/api/article-state/undo', {
        operationId: declUnhide.operationId,
      }),
      locals: authLocals,
    } as never);
    expect(await queryRecoveryIds('reason=manual_hide')).toEqual([
      'reader-manual-1',
    ]);

    // 4. Boosting + saving the rejected item removes it from recovery, exposes boosted=1 in reader load & offline bootstrap, and cleanly reverses on undo
    await postArticleState({
      request: jsonPost('http://localhost/api/article-state', {
        articleId: 'reader-rejected-1',
        action: 'save',
      }),
      locals: authLocals,
    } as never);
    const boostRejectedRes = await postArticleState({
      request: jsonPost('http://localhost/api/article-state', {
        articleId: 'reader-rejected-1',
        action: 'boost',
        idempotencyKey: 'recovery-boost-1',
      }),
      locals: authLocals,
    } as never);
    const boostRejected = (await boostRejectedRes.json()) as {
      operationId: string;
    };
    expect(await queryRecoveryIds('kind=all')).not.toContain(
      'reader-rejected-1',
    );

    const offlineBootstrapRes = await getOfflineArticles({
      locals: authLocals,
    } as never);
    expect(offlineBootstrapRes.status).toBe(200);
    const offlineBootstrap = (await offlineBootstrapRes.json()) as {
      savedArticles: Array<{
        id: string;
        boosted: number;
        thumbs_up: number;
        hidden: number;
        hide_reason: string | null;
      }>;
    };
    expect(
      offlineBootstrap.savedArticles.find((a) => a.id === 'reader-rejected-1'),
    ).toMatchObject({
      id: 'reader-rejected-1',
      boosted: 1,
      thumbs_up: 1,
      hidden: 0,
      hide_reason: null,
    });

    const { getFeedArticles } = await import('#lib/server/feed/articles.ts');
    const { searchArticles } = await import('#lib/server/search.ts');

    const streamArticlesRes = await getArticlesApi({
      locals: authLocals,
      url: new URL('http://localhost/api/articles'),
    } as never);
    expect(streamArticlesRes.status).toBe(200);
    const streamPayload = (await streamArticlesRes.json()) as {
      articles: Array<Record<string, unknown>>;
    };
    expect(
      streamPayload.articles.find((a) => a.id === 'reader-rejected-1'),
    ).toMatchObject({
      id: 'reader-rejected-1',
      boosted: 1,
      thumbs_up: 1,
      thumbs_down: 0,
      rejected: 0,
    });

    const savedArticlesRes = await getArticlesApi({
      locals: authLocals,
      url: new URL('http://localhost/api/articles?saved=1'),
    } as never);
    expect(savedArticlesRes.status).toBe(200);
    const savedPayload = (await savedArticlesRes.json()) as {
      articles: Array<Record<string, unknown>>;
    };
    expect(
      savedPayload.articles.find((a) => a.id === 'reader-rejected-1'),
    ).toMatchObject({
      id: 'reader-rejected-1',
      boosted: 1,
      thumbs_up: 1,
      thumbs_down: 0,
      rejected: 0,
    });

    const feedResult = getFeedArticles({ feedId: 'reader-recovery-feed' });
    expect(
      feedResult.articles.find((a) => a.id === 'reader-rejected-1'),
    ).toMatchObject({
      id: 'reader-rejected-1',
      boosted: 1,
      thumbs_up: 1,
      thumbs_down: 0,
      rejected: 0,
    });

    const boostedSearch = searchArticles({ query: 'SSR Rejected Story' });
    expect(
      boostedSearch.articles.find((a) => a.id === 'reader-rejected-1'),
    ).toMatchObject({
      id: 'reader-rejected-1',
      boosted: 1,
      thumbsUp: 1,
      thumbsDown: 0,
      rejected: 0,
    });

    // Undo boost returns reader-rejected-1 back to rejected recovery state
    const undoBoostRes = await postArticleStateUndo({
      request: jsonPost('http://localhost/api/article-state/undo', {
        operationId: boostRejected.operationId,
      }),
      locals: authLocals,
    } as never);
    expect(undoBoostRes.status).toBe(200);
    expect(await queryRecoveryIds('reason=rejected&kind=rejected')).toEqual([
      'reader-rejected-1',
    ]);
    const revertedSearch = searchArticles({
      query: 'is:rejected SSR Rejected Story',
    });
    expect(
      revertedSearch.articles.find((a) => a.id === 'reader-rejected-1'),
    ).toMatchObject({
      id: 'reader-rejected-1',
      boosted: 0,
      thumbsUp: 0,
      rejected: 1,
      hidden: 1,
    });
    expect(
      db
        .prepare(
          'SELECT boosted, thumbs_up, rejected, hidden FROM articles WHERE id = ?',
        )
        .get('reader-rejected-1'),
    ).toEqual({ boosted: 0, thumbs_up: 0, rejected: 1, hidden: 1 });
    expect(rejectOp.operationId).toBeTruthy();
  });

  it('fences undo deltas at or before MAX(archived_at), avoids double-counting skipped reversals on restored rules, and supports fresh post-removal feedback', async () => {
    const { vi } = await import('vitest');
    const { applyArticleState, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const { getArticleHideReason } = await import('#lib/server/preferences.ts');
    const now = Date.now();

    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      const db = await seedFeedAndArticles('fence-feed', [
        {
          id: 'fence-neg-1',
          title: 'Alpha',
          topics: ['gossipcolumn'],
          categories: ['tabloid'],
          fetchedAt: now,
        },
        {
          id: 'fence-neg-2',
          title: 'Bravo',
          topics: ['gossipcolumn'],
          categories: ['tabloid'],
          fetchedAt: now,
        },
        {
          id: 'fence-neg-3',
          title: 'Charlie',
          topics: ['gossipcolumn'],
          categories: ['tabloid'],
          fetchedAt: now,
        },
        {
          id: 'fence-sibling',
          title: 'Echo',
          topics: ['gossipcolumn'],
          categories: ['tabloid'],
          fetchedAt: now,
        },
        {
          id: 'fence-fresh-1',
          title: 'Delta',
          topics: ['gossipcolumn'],
          categories: ['tabloid'],
          fetchedAt: now,
        },
      ]);

      // 1. Reject 3 articles -> creates negative topic:gossipcolumn rule and auto-hides fence-sibling
      applyArticleState({ articleIds: ['fence-neg-1'], action: 'reject' });
      applyArticleState({ articleIds: ['fence-neg-2'], action: 'reject' });
      applyArticleState({ articleIds: ['fence-neg-3'], action: 'reject' });

      expect(
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .get('fence-sibling'),
      ).toEqual({ hidden: 1 });
      expect(getArticleHideReason('fence-sibling')).toBe('preference_model');

      // Restore fence-neg-1 before deleting the preference (reverses 1 of 3 negative deltas)
      vi.setSystemTime(now + 1000);
      const restoreBeforeDelete = applyArticleState({
        articleIds: ['fence-neg-1'],
        action: 'restore',
      });

      const gossipPref = db
        .prepare(
          "SELECT id, evidence_count FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:gossipcolumn' AND polarity = 'negative'",
        )
        .get() as { id: string; evidence_count: number };
      expect(gossipPref.evidence_count).toBe(2);

      // Delete the topic:gossipcolumn rule in Memory settings
      vi.setSystemTime(now + 2000);
      const deleteRes = await postSettings({
        request: jsonPost('http://localhost/api/settings', {
          key: `delete_pref_${gossipPref.id}`,
          value: 'true',
        }),
        locals: authLocals,
      } as never);
      expect(deleteRes.status).toBe(200);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM user_preference_memory WHERE label = 'topic:gossipcolumn'",
          )
          .get(),
      ).toEqual({ count: 0 });
      expect(
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .get('fence-sibling'),
      ).toEqual({ hidden: 0 });

      // Undo restoreBeforeDelete -> fence-neg-1 returns to rejected, but deleted topic rule stays removed
      vi.setSystemTime(now + 3000);
      const undoPreDelete = undoArticleState(restoreBeforeDelete.operationId);
      expect(undoPreDelete.restoredArticleIds).toEqual(['fence-neg-1']);
      expect(
        db
          .prepare('SELECT rejected, hidden FROM articles WHERE id = ?')
          .get('fence-neg-1'),
      ).toEqual({ rejected: 1, hidden: 1 });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM user_preference_memory WHERE label = 'topic:gossipcolumn'",
          )
          .get(),
      ).toEqual({ count: 0 });
      expect(
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .get('fence-sibling'),
      ).toEqual({ hidden: 0 });

      // 2. While topic:gossipcolumn is archived (with evidence_count = 2 from fence-neg-2 & fence-neg-3),
      // restore fence-neg-2 -> reversal finds no active row (records reversed: false on topic:gossipcolumn delta).
      // Then restore_pref_* brings topic:gossipcolumn back (evidence_count = 2), and undoing fence-neg-2's
      // restore must NOT double-count fence-neg-2's delta to evidence_count = 3.
      vi.setSystemTime(now + 4000);
      const restoreWhileArchived = applyArticleState({
        articleIds: ['fence-neg-2'],
        action: 'restore',
      });

      vi.setSystemTime(now + 5000);
      const restorePrefRes = await postSettings({
        request: jsonPost('http://localhost/api/settings', {
          key: `restore_pref_${gossipPref.id}`,
          value: 'true',
        }),
        locals: authLocals,
      } as never);
      expect(restorePrefRes.status).toBe(200);

      const beforeUndoSkipped = db
        .prepare(
          'SELECT raw_mass, evidence_count FROM user_preference_memory WHERE id = ?',
        )
        .get(gossipPref.id) as { raw_mass: number; evidence_count: number };
      expect(beforeUndoSkipped.evidence_count).toBe(2);

      vi.setSystemTime(now + 6000);
      undoArticleState(restoreWhileArchived.operationId);
      expect(
        db
          .prepare('SELECT rejected, hidden FROM articles WHERE id = ?')
          .get('fence-neg-2'),
      ).toEqual({ rejected: 1, hidden: 1 });

      const afterUndoSkipped = db
        .prepare(
          'SELECT raw_mass, evidence_count FROM user_preference_memory WHERE id = ?',
        )
        .get(gossipPref.id) as { raw_mass: number; evidence_count: number };
      expect(afterUndoSkipped.evidence_count).toBe(2);
      expect(afterUndoSkipped.raw_mass).toBeCloseTo(
        beforeUndoSkipped.raw_mass,
        6,
      );

      // Restoring fence-neg-2 now that the rule is active decrements evidence_count cleanly from 2 -> 1
      vi.setSystemTime(now + 7000);
      applyArticleState({ articleIds: ['fence-neg-2'], action: 'restore' });
      expect(
        db
          .prepare(
            'SELECT evidence_count FROM user_preference_memory WHERE id = ?',
          )
          .get(gossipPref.id),
      ).toEqual({ evidence_count: 1 });

      // 3. Delete the preference again, then record fresh feedback after archived_at:
      // fresh feedback updates active learning normally and supports full reversal + undo.
      vi.setSystemTime(now + 8000);
      const secondDeleteRes = await postSettings({
        request: jsonPost('http://localhost/api/settings', {
          key: `delete_pref_${gossipPref.id}`,
          value: 'true',
        }),
        locals: authLocals,
      } as never);
      expect(secondDeleteRes.status).toBe(200);

      vi.setSystemTime(now + 9000);
      applyArticleState({ articleIds: ['fence-fresh-1'], action: 'boost' });
      const freshActive = db
        .prepare(
          "SELECT id, polarity, evidence_count, raw_mass FROM user_preference_memory WHERE label = 'topic:gossipcolumn'",
        )
        .all() as Array<{
        id: string;
        polarity: string;
        evidence_count: number;
        raw_mass: number;
      }>;
      expect(freshActive).toHaveLength(1);
      expect(freshActive[0]).toMatchObject({
        polarity: 'positive',
        evidence_count: 1,
      });

      vi.setSystemTime(now + 10_000);
      const unboostFresh = applyArticleState({
        articleIds: ['fence-fresh-1'],
        action: 'unthumbs_up',
      });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM user_preference_memory WHERE label = 'topic:gossipcolumn'",
          )
          .get(),
      ).toEqual({ count: 0 });

      vi.setSystemTime(now + 11_000);
      undoArticleState(unboostFresh.operationId);
      const restoredFresh = db
        .prepare(
          "SELECT polarity, evidence_count FROM user_preference_memory WHERE label = 'topic:gossipcolumn'",
        )
        .all();
      expect(restoredFresh).toEqual([
        {
          polarity: 'positive',
          evidence_count: 1,
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
