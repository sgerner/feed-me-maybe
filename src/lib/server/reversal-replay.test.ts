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
      // restore fence-neg-2 -> marks fence-neg-2 undone with archived_preference_deltas intact.
      // Then restore_pref_* discounts the reversed fence-neg-2 interaction (evidence_count = 1),
      // and undoing fence-neg-2's restore restores its delta once (evidence_count = 2, not 3).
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
      expect(beforeUndoSkipped.evidence_count).toBe(1);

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
      expect(afterUndoSkipped.raw_mass).toBeGreaterThan(
        beforeUndoSkipped.raw_mass,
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

  it('fences learnable interactions across reset_training, reverses pre-reset rejections and manual hides after restore_archived_training, and discounts reversals made during reset', async () => {
    const { vi } = await import('vitest');
    const { applyArticleState, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { getFeedArticles } = await import('#lib/server/feed/articles.ts');
    const { load: loadHome } = await import('../../routes/+page.server');
    const { load: loadInbox } = await import('../../routes/inbox/+page.server');
    const { load: loadMemory } =
      await import('../../routes/settings/memory/+page.server');
    const now = Date.now();

    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      const manualHideIds = Array.from(
        { length: 15 },
        (_, idx) => `rf-hide-${idx + 1}`,
      );
      const db = await seedFeedAndArticles('reset-fence-feed', [
        {
          id: 'rf-rej-1',
          title: 'Slop 1',
          topics: ['blockchainslop'],
          categories: ['slopcat'],
          fetchedAt: now,
        },
        {
          id: 'rf-rej-2',
          title: 'Slop 2',
          topics: ['blockchainslop'],
          categories: ['slopcat'],
          fetchedAt: now,
        },
        {
          id: 'rf-rej-3',
          title: 'Slop 3',
          topics: ['blockchainslop'],
          categories: ['slopcat'],
          fetchedAt: now,
        },
        {
          id: 'rf-sibling',
          title: 'Slop Unread Sibling',
          topics: ['blockchainslop'],
          categories: ['slopcat'],
          fetchedAt: now,
        },
        ...manualHideIds.map((id, idx) => ({
          id,
          title: `Clickbait ${idx + 1}`,
          topics: ['clickbaitslop'],
          categories: ['baitcat'],
          fetchedAt: now,
        })),
        {
          id: 'rf-hide-sibling',
          title: 'Clickbait Unread Sibling',
          topics: ['clickbaitslop'],
          categories: ['baitcat'],
          fetchedAt: now,
        },
      ]);
      db.prepare(
        "UPDATE articles SET author = 'Clickbait Author' WHERE id LIKE 'rf-hide-%'",
      ).run();
      db.prepare(
        `UPDATE article_ai_metadata SET entities = '["ClickbaitCorp"]' WHERE article_id LIKE 'rf-hide-%'`,
      ).run();

      // 1A. Reject 3 stories & manually hide 15 stories -> auto-hides both unread siblings
      applyArticleState({ articleIds: ['rf-rej-1'], action: 'reject' });
      applyArticleState({ articleIds: ['rf-rej-2'], action: 'reject' });
      const rej3Op = applyArticleState({
        articleIds: ['rf-rej-3'],
        action: 'reject',
      });
      applyArticleState({
        articleIds: manualHideIds.slice(0, 14),
        action: 'hide',
      });
      const lastHideOp = applyArticleState({
        articleIds: [manualHideIds[14]!],
        action: 'hide',
      });

      expect(
        db
          .prepare(
            'SELECT id, hidden FROM articles WHERE id IN (?, ?) ORDER BY id',
          )
          .all('rf-sibling', 'rf-hide-sibling'),
      ).toEqual([
        { id: 'rf-hide-sibling', hidden: 1 },
        { id: 'rf-sibling', hidden: 1 },
      ]);

      // Reset training: retains active learnable rows, stamps $.training_reset_at, moves $.preference_deltas -> $.archived_preference_deltas
      vi.setSystemTime(now + 1000);
      expect(applySettingsMutation('reset_training', 'true').success).toBe(
        true,
      );

      const expectedRetainedIds = [
        'rf-rej-1',
        'rf-rej-2',
        'rf-rej-3',
        ...manualHideIds,
      ];
      const retainedRows = db
        .prepare(
          `SELECT article_id, interaction_type, metadata
           FROM user_interactions
           WHERE article_id IN (${expectedRetainedIds.map(() => '?').join(', ')})
           ORDER BY article_id`,
        )
        .all(...expectedRetainedIds) as Array<{
        article_id: string;
        interaction_type: string;
        metadata: string;
      }>;
      expect(retainedRows).toHaveLength(18);
      for (const row of retainedRows) {
        const meta = JSON.parse(row.metadata) as Record<string, unknown>;
        expect(meta.training_reset_at).toBe(now + 1000);
        expect(meta.preference_deltas).toBeUndefined();
        expect(Array.isArray(meta.archived_preference_deltas)).toBe(true);
        expect(
          (meta.archived_preference_deltas as unknown[]).length,
        ).toBeGreaterThan(0);
      }

      // Jev reader profile filter & hasTrainingHistory ignore reset interactions
      const unresetInteractions = db
        .prepare(
          `SELECT COUNT(*) AS c FROM user_interactions
           WHERE COALESCE(json_extract(metadata, '$.training_reset_at'), 0) = 0`,
        )
        .get() as { c: number };
      expect(unresetInteractions.c).toBe(0);
      const memAfterReset = (await loadMemory({
        locals: authLocals,
      } as never)) as { hasTrainingHistory: boolean };
      expect(memAfterReset.hasTrainingHistory).toBe(false);

      // Restore archived training -> unfences $.archived_preference_deltas back into $.preference_deltas and re-auto-hides siblings
      vi.setSystemTime(now + 2000);
      expect(
        applySettingsMutation('restore_archived_training', 'true').success,
      ).toBe(true);
      expect(
        db
          .prepare(
            'SELECT id, hidden FROM articles WHERE id IN (?, ?) ORDER BY id',
          )
          .all('rf-sibling', 'rf-hide-sibling'),
      ).toEqual([
        { id: 'rf-hide-sibling', hidden: 1 },
        { id: 'rf-sibling', hidden: 1 },
      ]);

      // Reverse all pre-reset rejections (via restore, unreject, and undoArticleState) -> removes negative rule & unhides rf-sibling
      vi.setSystemTime(now + 3000);
      applyArticleState({ articleIds: ['rf-rej-1'], action: 'restore' });
      applyArticleState({ articleIds: ['rf-rej-2'], action: 'unreject' });
      undoArticleState(rej3Op.operationId);

      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM user_preference_memory WHERE label = 'topic:blockchainslop'",
          )
          .get(),
      ).toEqual({ count: 0 });
      expect(
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .get('rf-sibling'),
      ).toEqual({ hidden: 0 });

      // Reverse all pre-reset manual hides (via unhide, restore, and undoArticleState) -> removes negative rule & unhides rf-hide-sibling
      vi.setSystemTime(now + 4000);
      applyArticleState({
        articleIds: manualHideIds.slice(0, 7),
        action: 'unhide',
      });
      applyArticleState({
        articleIds: manualHideIds.slice(7, 14),
        action: 'restore',
      });
      undoArticleState(lastHideOp.operationId);

      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM user_preference_memory WHERE label = 'topic:clickbaitslop'",
          )
          .get(),
      ).toEqual({ count: 0 });
      expect(
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .get('rf-hide-sibling'),
      ).toEqual({ hidden: 0 });

      // Both siblings surface in /, /inbox, and /feeds/[id]
      const homeData = (await loadHome({
        locals: authLocals,
        url: new URL('http://localhost/'),
      } as never)) as { articles: Array<{ id: string }> };
      const inboxData = (await loadInbox({
        locals: authLocals,
        url: new URL('http://localhost/inbox'),
      } as never)) as { articles: Array<{ id: string }> };
      const feedData = getFeedArticles({ feedId: 'reset-fence-feed' });
      for (const streamIds of [
        homeData.articles.map((a) => a.id),
        inboxData.articles.map((a) => a.id),
        feedData.articles.map((a) => a.id),
      ]) {
        expect(streamIds).toContain('rf-sibling');
        expect(streamIds).toContain('rf-hide-sibling');
      }

      // 1B. Reversing pre-reset rejections DURING reset discounts restored weights (partial & full)
      vi.setSystemTime(now + 5000);
      applyArticleState({ articleIds: ['rf-rej-1'], action: 'reject' });
      applyArticleState({ articleIds: ['rf-rej-2'], action: 'reject' });
      const secondResetRej3 = applyArticleState({
        articleIds: ['rf-rej-3'],
        action: 'reject',
      });
      const fullMassBeforeReset = (
        db
          .prepare(
            "SELECT raw_mass, evidence_count FROM user_preference_memory WHERE label = 'topic:blockchainslop' AND polarity = 'negative'",
          )
          .get() as { raw_mass: number; evidence_count: number }
      ).raw_mass;

      vi.setSystemTime(now + 6000);
      expect(applySettingsMutation('reset_training', 'true').success).toBe(
        true,
      );

      // Reverse 1 of 3 during reset (stamps $.undone_at on reset-fenced row)
      vi.setSystemTime(now + 7000);
      undoArticleState(secondResetRej3.operationId);
      const undoneResetRow = db
        .prepare(
          "SELECT metadata FROM user_interactions WHERE article_id = 'rf-rej-3' AND interaction_type = 'thumbs_down' ORDER BY rowid DESC LIMIT 1",
        )
        .get() as { metadata: string };
      expect(JSON.parse(undoneResetRow.metadata)).toMatchObject({
        training_reset_at: now + 6000,
        undone_at: now + 7000,
      });

      vi.setSystemTime(now + 8000);
      expect(
        applySettingsMutation('restore_archived_training', 'true').success,
      ).toBe(true);
      const discountedRule = db
        .prepare(
          "SELECT raw_mass, evidence_count FROM user_preference_memory WHERE label = 'topic:blockchainslop' AND polarity = 'negative'",
        )
        .get() as { raw_mass: number; evidence_count: number };
      expect(discountedRule.evidence_count).toBe(2);
      expect(discountedRule.raw_mass).toBeLessThan(fullMassBeforeReset);

      // Now reset again, reverse remaining 2 rejections during reset, and restore_archived_training -> 0 rows & sibling visible
      vi.setSystemTime(now + 9000);
      expect(applySettingsMutation('reset_training', 'true').success).toBe(
        true,
      );
      vi.setSystemTime(now + 10_000);
      applyArticleState({
        articleIds: ['rf-rej-1', 'rf-rej-2'],
        action: 'restore',
      });
      vi.setSystemTime(now + 11_000);
      expect(
        applySettingsMutation('restore_archived_training', 'true').success,
      ).toBe(true);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM user_preference_memory WHERE label = 'topic:blockchainslop'",
          )
          .get(),
      ).toEqual({ count: 0 });
      expect(
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .get('rf-sibling'),
      ).toEqual({ hidden: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps user_deleted rules absent on Undo, preserves original mixed-polarity mass and evidence on restore_pref_*, and merges into existing (type, label, polarity) rows', async () => {
    const { vi } = await import('vitest');
    const { applyArticleState, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const now = Date.now();

    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      const db = await seedFeedAndArticles('delete-merge-feed', [
        {
          id: 'dm-neg-1',
          title: 'Vapor 1',
          topics: ['vaporware'],
          fetchedAt: now,
        },
        {
          id: 'dm-neg-2',
          title: 'Vapor 2',
          topics: ['vaporware'],
          fetchedAt: now,
        },
        {
          id: 'dm-pos-1',
          title: 'Vapor Pos',
          topics: ['vaporware'],
          fetchedAt: now,
        },
        {
          id: 'dm-post-neg',
          title: 'Vapor Post',
          topics: ['vaporware'],
          fetchedAt: now,
        },
      ]);

      applyArticleState({
        articleIds: ['dm-neg-1', 'dm-neg-2'],
        action: 'reject',
      });
      applyArticleState({ articleIds: ['dm-pos-1'], action: 'thumbs_up' });

      const originalRows = db
        .prepare(
          "SELECT id, polarity, raw_mass, evidence_count FROM user_preference_memory WHERE label = 'topic:vaporware' ORDER BY polarity ASC",
        )
        .all() as Array<{
        id: string;
        polarity: 'negative' | 'positive';
        raw_mass: number;
        evidence_count: number;
      }>;
      expect(originalRows).toHaveLength(2);
      const origNeg = originalRows.find((r) => r.polarity === 'negative')!;
      const origPos = originalRows.find((r) => r.polarity === 'positive')!;

      // Delete rule via delete_pref_<id> -> fences deltas into archived_preference_deltas
      vi.setSystemTime(now + 1000);
      expect(
        applySettingsMutation(`delete_pref_${origNeg.id}`, 'true').success,
      ).toBe(true);
      const fencedInteractions = db
        .prepare(
          "SELECT metadata FROM user_interactions WHERE article_id IN ('dm-neg-1', 'dm-neg-2', 'dm-pos-1')",
        )
        .all() as Array<{ metadata: string }>;
      for (const row of fencedInteractions) {
        const meta = JSON.parse(row.metadata) as Record<string, unknown>;
        expect(Array.isArray(meta.archived_preference_deltas)).toBe(true);
        const activeTopics = (
          (meta.preference_deltas as Array<{ label?: string }> | undefined) ??
          []
        ).filter((d) => d.label === 'topic:vaporware');
        expect(activeTopics).toHaveLength(0);
      }

      // Restore dm-neg-1, then click Undo -> deleted rule stays absent from user_preference_memory
      vi.setSystemTime(now + 2000);
      const restoreOp = applyArticleState({
        articleIds: ['dm-neg-1'],
        action: 'restore',
      });
      vi.setSystemTime(now + 3000);
      undoArticleState(restoreOp.operationId);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM user_preference_memory WHERE label = 'topic:vaporware'",
          )
          .get(),
      ).toEqual({ count: 0 });

      // Restoring via restore_pref_<id> yields one row per polarity with original raw_mass and evidence_count
      vi.setSystemTime(now + 4000);
      expect(
        applySettingsMutation(`restore_pref_${origNeg.id}`, 'true').success,
      ).toBe(true);
      const restoredRows = db
        .prepare(
          "SELECT id, polarity, raw_mass, evidence_count FROM user_preference_memory WHERE label = 'topic:vaporware' ORDER BY polarity ASC",
        )
        .all() as typeof originalRows;
      expect(restoredRows).toEqual([
        {
          id: origNeg.id,
          polarity: 'negative',
          raw_mass: origNeg.raw_mass,
          evidence_count: origNeg.evidence_count,
        },
        {
          id: origPos.id,
          polarity: 'positive',
          raw_mass: origPos.raw_mass,
          evidence_count: origPos.evidence_count,
        },
      ]);

      // Delete again, create a new active negative row via post-delete feedback, then restore_pref_*:
      // merges into existing (type, label, polarity) row without minting duplicate UUIDs
      vi.setSystemTime(now + 5000);
      expect(
        applySettingsMutation(`delete_pref_${origNeg.id}`, 'true').success,
      ).toBe(true);
      vi.setSystemTime(now + 6000);
      applyArticleState({ articleIds: ['dm-post-neg'], action: 'reject' });
      const postNegRow = db
        .prepare(
          "SELECT id, raw_mass, evidence_count FROM user_preference_memory WHERE label = 'topic:vaporware' AND polarity = 'negative'",
        )
        .get() as { id: string; raw_mass: number; evidence_count: number };

      vi.setSystemTime(now + 7000);
      expect(
        applySettingsMutation(`restore_pref_${origNeg.id}`, 'true').success,
      ).toBe(true);
      const mergedRows = db
        .prepare(
          "SELECT id, polarity, raw_mass, evidence_count FROM user_preference_memory WHERE label = 'topic:vaporware' ORDER BY polarity ASC",
        )
        .all() as typeof originalRows;
      expect(mergedRows).toHaveLength(2);
      const mergedNeg = mergedRows.find((r) => r.polarity === 'negative')!;
      expect(mergedNeg.id).toBe(postNegRow.id);
      expect(mergedNeg.evidence_count).toBe(origNeg.evidence_count + 1);
      expect(mergedNeg.raw_mass).toBeGreaterThan(postNegRow.raw_mass);

      // Reversing all 3 negative interactions reduces merged negative evidence_count cleanly to 0
      vi.setSystemTime(now + 8000);
      applyArticleState({
        articleIds: ['dm-neg-1', 'dm-neg-2', 'dm-post-neg'],
        action: 'restore',
      });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM user_preference_memory WHERE label = 'topic:vaporware' AND polarity = 'negative'",
          )
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('scopes hide_on_open to operation_id, clears open-hide markers on Undo (leaving active hides empty), and reconciles unread open-hidden stories across all streams', async () => {
    const { vi } = await import('vitest');
    const { applyArticleState, listRecoveryArticles, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { getActivelyHiddenArticleIds } =
      await import('#lib/server/preferences.ts');
    const { getFeedArticles } = await import('#lib/server/feed/articles.ts');
    const { load: loadHome } = await import('../../routes/+page.server');
    const { load: loadInbox } = await import('../../routes/inbox/+page.server');
    const now = Date.now();

    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      const db = await seedFeedAndArticles('open-undo-feed', [
        {
          id: 'ou-target',
          title: 'Accidental Open Target',
          topics: ['spambait'],
          categories: ['spamcat'],
          fetchedAt: now,
        },
        {
          id: 'ou-legacy-target',
          title: 'Legacy Unscoped Open Target',
          topics: ['spambait'],
          categories: ['spamcat'],
          fetchedAt: now,
        },
        {
          id: 'ou-stranded-unread',
          title: 'Pre-Stranded Unread Target',
          topics: ['spambait'],
          categories: ['spamcat'],
          fetchedAt: now,
        },
        {
          id: 'ou-neg-1',
          title: 'Spam 1',
          topics: ['spambait'],
          categories: ['spamcat'],
          fetchedAt: now,
        },
        {
          id: 'ou-neg-2',
          title: 'Spam 2',
          topics: ['spambait'],
          categories: ['spamcat'],
          fetchedAt: now,
        },
        {
          id: 'ou-neg-3',
          title: 'Spam 3',
          topics: ['spambait'],
          categories: ['spamcat'],
          fetchedAt: now,
        },
      ]);

      applySettingsMutation('hide_on_open', 'true');

      // 1. Open unread story -> stamps operation_id and idempotency_key on hide_on_open row
      const openOp = applyArticleState({
        articleIds: ['ou-target'],
        action: 'open',
        idempotencyKey: 'idem-open-ou-target',
      });
      const openHideRow = db
        .prepare(
          "SELECT metadata FROM user_interactions WHERE article_id = 'ou-target' AND interaction_type = 'hide'",
        )
        .get() as { metadata: string };
      expect(JSON.parse(openHideRow.metadata)).toMatchObject({
        operation_id: openOp.operationId,
        idempotency_key: 'idem-open-ou-target',
        auto: true,
        reason: 'hide_on_open',
      });
      expect(getActivelyHiddenArticleIds(['ou-target']).has('ou-target')).toBe(
        true,
      );

      // Undoing open clears read=0, hidden=0, marks hide_on_open undone, and clears active hide state
      vi.setSystemTime(now + 1000);
      undoArticleState(openOp.operationId);
      expect(
        db
          .prepare('SELECT read, hidden FROM articles WHERE id = ?')
          .get('ou-target'),
      ).toEqual({ read: 0, hidden: 0 });
      expect(getActivelyHiddenArticleIds(['ou-target']).has('ou-target')).toBe(
        false,
      );

      // 2. Also verify legacy unscoped hide_on_open row is marked undone when undo restores read=0
      vi.setSystemTime(now + 1500);
      const legacyOpenOp = applyArticleState({
        articleIds: ['ou-legacy-target'],
        action: 'open',
      });
      db.prepare(
        `UPDATE user_interactions
         SET metadata = '{"auto":true,"reason":"hide_on_open"}'
         WHERE article_id = 'ou-legacy-target' AND interaction_type = 'hide'`,
      ).run();
      vi.setSystemTime(now + 2000);
      undoArticleState(legacyOpenOp.operationId);
      expect(
        getActivelyHiddenArticleIds(['ou-legacy-target']).has(
          'ou-legacy-target',
        ),
      ).toBe(false);

      // Seed a pre-existing stranded hide_on_open row on unread ou-stranded-unread
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES ('stranded-ho-1', 'ou-stranded-unread', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
      ).run(now + 2100);

      // 3. Auto-hide all three unread stories via negative preference rule
      vi.setSystemTime(now + 3000);
      applyArticleState({
        articleIds: ['ou-neg-1', 'ou-neg-2', 'ou-neg-3'],
        action: 'reject',
      });
      expect(
        db
          .prepare(
            'SELECT id, read, hidden FROM articles WHERE id IN (?, ?, ?) ORDER BY id',
          )
          .all('ou-target', 'ou-legacy-target', 'ou-stranded-unread'),
      ).toEqual([
        { id: 'ou-legacy-target', read: 0, hidden: 1 },
        { id: 'ou-stranded-unread', read: 0, hidden: 1 },
        { id: 'ou-target', read: 0, hidden: 1 },
      ]);

      // While auto-hidden, all three unread stories surface in /feeds/[id]?showHidden=1 and default /recovery ('actionable')
      const feedWithHidden = getFeedArticles({
        feedId: 'open-undo-feed',
        showHiddenContent: true,
      });
      const showHiddenIds = feedWithHidden.articles.map((a) => a.id);
      expect(showHiddenIds).toContain('ou-target');
      expect(showHiddenIds).toContain('ou-legacy-target');
      expect(showHiddenIds).toContain('ou-stranded-unread');

      const actionableRecoveryIds = listRecoveryArticles({
        reason: 'actionable',
      }).articles.map((a) => a.id);
      expect(actionableRecoveryIds).toContain('ou-target');
      expect(actionableRecoveryIds).toContain('ou-legacy-target');
      expect(actionableRecoveryIds).toContain('ou-stranded-unread');

      // 4. Deleting the negative rule restores hidden=0 and surfaces all three in /, /inbox, and /feeds/[id]
      const spamPref = db
        .prepare(
          "SELECT id FROM user_preference_memory WHERE label = 'topic:spambait' AND polarity = 'negative'",
        )
        .get() as { id: string };
      vi.setSystemTime(now + 4000);
      expect(
        applySettingsMutation(`delete_pref_${spamPref.id}`, 'true').success,
      ).toBe(true);

      const restoredIds = [
        'ou-target',
        'ou-legacy-target',
        'ou-stranded-unread',
      ];
      const activeHiddenAfterDelete = getActivelyHiddenArticleIds(restoredIds);
      for (const id of restoredIds) {
        expect(
          db.prepare('SELECT read, hidden FROM articles WHERE id = ?').get(id),
        ).toEqual({ read: 0, hidden: 0 });
        expect(activeHiddenAfterDelete.has(id)).toBe(false);
      }

      const homeAfterDelete = (await loadHome({
        locals: authLocals,
        url: new URL('http://localhost/'),
      } as never)) as { articles: Array<{ id: string }> };
      const inboxAfterDelete = (await loadInbox({
        locals: authLocals,
        url: new URL('http://localhost/inbox'),
      } as never)) as { articles: Array<{ id: string }> };
      const feedAfterDelete = getFeedArticles({ feedId: 'open-undo-feed' });

      for (const streamIds of [
        homeAfterDelete.articles.map((a) => a.id),
        inboxAfterDelete.articles.map((a) => a.id),
        feedAfterDelete.articles.map((a) => a.id),
      ]) {
        expect(streamIds).toContain('ou-target');
        expect(streamIds).toContain('ou-legacy-target');
        expect(streamIds).toContain('ou-stranded-unread');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears training_reset_at on delta-bearing and delta-free rows during restore_archived_training, restoring Jev source profiles and explicit hide penalties while keeping undone rows excluded', async () => {
    const { vi } = await import('vitest');
    const { applyArticleState, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { getExplicitlyHiddenArticleIds, hasExplicitHide } =
      await import('#lib/server/preferences.ts');
    const { processJevArticle } = await import('#lib/server/ai/jev.ts');
    const now = Date.now();
    const originalJevKey = process.env.JEV_API_KEY;
    const originalJevUrl = process.env.JEV_API_URL;

    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      process.env.JEV_API_KEY = 'test-jev-key';
      process.env.JEV_API_URL = 'https://8.8.8.8/v1/decide';

      const db = await seedFeedAndArticles('preferred-source-feed', [
        {
          id: 'tr-pos-delta',
          title: 'Systems Rust Deep Dive',
          topics: ['rustlang'],
          fetchedAt: now,
        },
        {
          id: 'tr-open-only',
          title: 'Plain Opened Story',
          fetchedAt: now,
        },
        {
          id: 'tr-save-only',
          title: 'Plain Saved Story',
          fetchedAt: now,
        },
        {
          id: 'tr-undone-pos',
          title: 'Undone Positive Story',
          topics: ['rustlang'],
          fetchedAt: now,
        },
      ]);
      await seedFeedAndArticles('avoided-source-feed', [
        {
          id: 'tr-neg-delta',
          title: 'Crypto Hype Pitch',
          topics: ['cryptohype'],
          fetchedAt: now,
        },
        {
          id: 'tr-manual-hide-delta',
          title: 'Hidden With Topics',
          topics: ['cryptohype'],
          fetchedAt: now,
        },
        {
          id: 'tr-manual-hide-free',
          title: 'Hidden Without Deltas',
          fetchedAt: now,
        },
      ]);
      await seedFeedAndArticles('candidate-source-feed', [
        {
          id: 'tr-candidate',
          title: 'Candidate Story For Jev',
          fetchedAt: now,
        },
      ]);

      // Delta-bearing positive and negative interactions
      applyArticleState({
        articleIds: ['tr-pos-delta'],
        action: 'thumbs_up',
      });
      const undonePosOp = applyArticleState({
        articleIds: ['tr-undone-pos'],
        action: 'thumbs_up',
      });
      applyArticleState({
        articleIds: ['tr-neg-delta'],
        action: 'reject',
      });
      applyArticleState({
        articleIds: ['tr-manual-hide-delta'],
        action: 'hide',
      });

      // Delta-free retained interactions: open, read, save, reading_checkpoint, delta-free manual hide
      applyArticleState({
        articleIds: ['tr-open-only'],
        action: 'open',
      });
      applyArticleState({
        articleIds: ['tr-save-only'],
        action: 'save',
      });
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES (?, ?, 'read', ?, '{}')`,
      ).run('tr-read-row', 'tr-open-only', now + 10);
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES (?, ?, 'reading_checkpoint', ?, '{"progress":0.5}')`,
      ).run('tr-checkpoint-row', 'tr-save-only', now + 20);
      db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run(
        'tr-manual-hide-free',
      );
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES (?, ?, 'hide', ?, '{}')`,
      ).run('tr-hide-free-row', 'tr-manual-hide-free', now + 30);

      // Reset training -> stamps training_reset_at on all retained rows
      vi.setSystemTime(now + 1000);
      expect(applySettingsMutation('reset_training', 'true').success).toBe(
        true,
      );

      // Undo one pre-reset positive interaction during reset
      vi.setSystemTime(now + 1500);
      undoArticleState(undonePosOp.operationId);

      // Confirm training_reset_at is stamped and explicit hides + Jev source profiles are excluded while reset
      const stampedBeforeRestore = db
        .prepare(
          `SELECT COUNT(*) AS c FROM user_interactions
           WHERE COALESCE(json_extract(metadata, '$.training_reset_at'), 0) != 0`,
        )
        .get() as { c: number };
      expect(stampedBeforeRestore.c).toBeGreaterThanOrEqual(8);
      expect(
        getExplicitlyHiddenArticleIds(
          ['tr-manual-hide-delta', 'tr-manual-hide-free'],
          db,
          { excludeTrainingReset: true },
        ).size,
      ).toBe(0);
      expect(
        hasExplicitHide('tr-manual-hide-free', db, {
          excludeTrainingReset: true,
        }),
      ).toBe(false);
      expect(
        (
          db
            .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
            .get('tr-manual-hide-free') as { heuristic_score: number }
        ).heuristic_score,
      ).toBe(50);

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(() =>
          Promise.resolve(
            new Response(
              JSON.stringify({ answers: { would_open: { noul: 0.75 } } }),
              { status: 200 },
            ),
          ),
        );

      await processJevArticle('tr-candidate');
      const resetPayload = JSON.parse(
        String(fetchSpy.mock.calls[0]?.[1]?.body ?? '{}'),
      ) as {
        state: {
          reader_profile: {
            preferred_sources?: Array<{ source: string; interactions: number }>;
            avoided_sources?: Array<{ source: string; interactions: number }>;
          };
        };
      };
      expect(resetPayload.state.reader_profile.preferred_sources ?? []).toEqual(
        [],
      );
      expect(resetPayload.state.reader_profile.avoided_sources ?? []).toEqual(
        [],
      );

      // Restore archived training -> clears training_reset_at on BOTH delta-bearing and delta-free rows
      vi.setSystemTime(now + 2000);
      expect(
        applySettingsMutation('restore_archived_training', 'true').success,
      ).toBe(true);

      const stampedAfterRestore = db
        .prepare(
          `SELECT COUNT(*) AS c FROM user_interactions
           WHERE COALESCE(json_extract(metadata, '$.training_reset_at'), 0) != 0`,
        )
        .get() as { c: number };
      expect(stampedAfterRestore.c).toBe(0);

      // Delta-free rows specifically lost training_reset_at
      for (const rowId of [
        'tr-read-row',
        'tr-checkpoint-row',
        'tr-hide-free-row',
      ]) {
        const row = db
          .prepare('SELECT metadata FROM user_interactions WHERE id = ?')
          .get(rowId) as { metadata: string };
        const meta = JSON.parse(row.metadata) as Record<string, unknown>;
        expect(meta.training_reset_at).toBeUndefined();
      }

      // Undone row lost training_reset_at but still retains undone_at
      const undoneRow = db
        .prepare(
          "SELECT metadata FROM user_interactions WHERE article_id = 'tr-undone-pos' AND interaction_type = 'thumbs_up'",
        )
        .get() as { metadata: string };
      const undoneMeta = JSON.parse(undoneRow.metadata) as Record<
        string,
        unknown
      >;
      expect(undoneMeta.training_reset_at).toBeUndefined();
      expect(undoneMeta.undone_at).toBe(now + 1500);

      // Explicit hide queries and refreshed heuristic_score recover pre-reset hide penalties
      expect(
        getExplicitlyHiddenArticleIds(
          ['tr-manual-hide-delta', 'tr-manual-hide-free'],
          db,
          { excludeTrainingReset: true },
        ),
      ).toEqual(new Set(['tr-manual-hide-delta', 'tr-manual-hide-free']));
      expect(
        hasExplicitHide('tr-manual-hide-free', db, {
          excludeTrainingReset: true,
        }),
      ).toBe(true);
      expect(
        (
          db
            .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
            .get('tr-manual-hide-free') as { heuristic_score: number }
        ).heuristic_score,
      ).toBe(40);

      // Jev reader profile recovers preferred_sources (excluding undone tr-undone-pos) and avoided_sources
      await processJevArticle('tr-candidate');
      const restoredPayload = JSON.parse(
        String(fetchSpy.mock.calls[1]?.[1]?.body ?? '{}'),
      ) as {
        state: {
          reader_profile: {
            preferred_sources?: Array<{ source: string; interactions: number }>;
            avoided_sources?: Array<{ source: string; interactions: number }>;
          };
        };
      };
      // tr-pos-delta (thumbs_up), tr-open-only (open/read), tr-save-only (save) = 3 distinct articles; tr-undone-pos excluded
      expect(restoredPayload.state.reader_profile.preferred_sources).toEqual([
        { source: 'preferred-source-feed', interactions: 3 },
      ]);
      // tr-neg-delta (thumbs_down), tr-manual-hide-delta (hide), tr-manual-hide-free (hide) = 3 distinct articles
      expect(restoredPayload.state.reader_profile.avoided_sources).toEqual([
        { source: 'avoided-source-feed', interactions: 3 },
      ]);

      // No-op restore_archived_training with zero archive rows returns success: false and leaves stamped rows untouched
      db.prepare(
        `UPDATE user_interactions SET metadata = '{"training_reset_at":12345}' WHERE id = 'tr-read-row'`,
      ).run();
      expect(
        applySettingsMutation('restore_archived_training', 'true').success,
      ).toBe(false);
      const untouchedRow = db
        .prepare('SELECT metadata FROM user_interactions WHERE id = ?')
        .get('tr-read-row') as { metadata: string };
      expect(JSON.parse(untouchedRow.metadata)).toEqual({
        training_reset_at: 12345,
      });
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      if (originalJevKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = originalJevKey;
      if (originalJevUrl === undefined) delete process.env.JEV_API_URL;
      else process.env.JEV_API_URL = originalJevUrl;
    }
  });

  it('clears training_reset_at on partial restore_pref_* only when no archived_preference_deltas remain and keeps undone rows excluded', async () => {
    const { vi } = await import('vitest');
    const { applyArticleState, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { calculateHeuristicScore, hasExplicitHide } =
      await import('#lib/server/preferences.ts');
    const now = Date.now();

    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      const db = await seedFeedAndArticles('partial-restore-feed', [
        {
          id: 'pr-two-topics',
          title: 'Multi Topic Hidden Story',
          topics: ['alphatopic', 'betatopic'],
          fetchedAt: now,
        },
        {
          id: 'pr-undone-hide',
          title: 'Undone Single Topic Hidden Story',
          topics: ['alphatopic'],
          fetchedAt: now,
        },
        {
          id: 'pr-delta-free',
          title: 'Delta Free Open Story',
          fetchedAt: now,
        },
      ]);

      applyArticleState({
        articleIds: ['pr-two-topics'],
        action: 'hide',
      });
      const undoneHideOp = applyArticleState({
        articleIds: ['pr-undone-hide'],
        action: 'hide',
      });
      applyArticleState({
        articleIds: ['pr-delta-free'],
        action: 'open',
      });

      const alphaPref = db
        .prepare(
          "SELECT id FROM user_preference_memory WHERE label = 'topic:alphatopic' LIMIT 1",
        )
        .get() as { id: string };
      const allArchivedPrefIdsForUndone = (
        JSON.parse(
          (
            db
              .prepare(
                "SELECT metadata FROM user_interactions WHERE article_id = 'pr-undone-hide' AND interaction_type = 'hide'",
              )
              .get() as { metadata: string }
          ).metadata,
        ) as { preference_deltas: Array<{ preferenceId: string }> }
      ).preference_deltas.map((d) => d.preferenceId);
      const allArchivedPrefIdsForTwoTopics = (
        JSON.parse(
          (
            db
              .prepare(
                "SELECT metadata FROM user_interactions WHERE article_id = 'pr-two-topics' AND interaction_type = 'hide'",
              )
              .get() as { metadata: string }
          ).metadata,
        ) as { preference_deltas: Array<{ preferenceId: string }> }
      ).preference_deltas.map((d) => d.preferenceId);
      const remainingForTwoTopics = allArchivedPrefIdsForTwoTopics.filter(
        (id) => !allArchivedPrefIdsForUndone.includes(id),
      );
      expect(remainingForTwoTopics.length).toBeGreaterThan(0);

      // Reset training
      vi.setSystemTime(now + 1000);
      expect(applySettingsMutation('reset_training', 'true').success).toBe(
        true,
      );

      // Undo pr-undone-hide during reset
      vi.setSystemTime(now + 1500);
      undoArticleState(undoneHideOp.operationId);

      // Partial restore of all preferences from pr-undone-hide (including alphatopic):
      // - pr-two-topics still has betatopic (and any unique deltas) in archived_preference_deltas -> keeps training_reset_at
      // - pr-undone-hide has all its archived_preference_deltas drained -> clears training_reset_at, keeps undone_at, stays excluded
      // - pr-delta-free has no archived_preference_deltas -> keeps training_reset_at
      vi.setSystemTime(now + 2000);
      expect(
        applySettingsMutation(`restore_pref_${alphaPref.id}`, 'true').success,
      ).toBe(true);
      for (const prefId of allArchivedPrefIdsForUndone) {
        if (prefId === alphaPref.id) continue;
        applySettingsMutation(`restore_pref_${prefId}`, 'true');
      }

      const twoTopicsAfterPartial = JSON.parse(
        (
          db
            .prepare(
              "SELECT metadata FROM user_interactions WHERE article_id = 'pr-two-topics' AND interaction_type = 'hide'",
            )
            .get() as { metadata: string }
        ).metadata,
      ) as Record<string, unknown>;
      expect(twoTopicsAfterPartial.training_reset_at).toBe(now + 1000);
      expect(
        Array.isArray(twoTopicsAfterPartial.archived_preference_deltas),
      ).toBe(true);
      expect(
        hasExplicitHide('pr-two-topics', db, { excludeTrainingReset: true }),
      ).toBe(false);

      const undoneAfterPartial = JSON.parse(
        (
          db
            .prepare(
              "SELECT metadata FROM user_interactions WHERE article_id = 'pr-undone-hide' AND interaction_type = 'hide'",
            )
            .get() as { metadata: string }
        ).metadata,
      ) as Record<string, unknown>;
      expect(undoneAfterPartial.training_reset_at).toBeUndefined();
      expect(undoneAfterPartial.archived_preference_deltas).toBeUndefined();
      expect(undoneAfterPartial.undone_at).toBe(now + 1500);
      expect(
        hasExplicitHide('pr-undone-hide', db, { excludeTrainingReset: true }),
      ).toBe(false);

      const deltaFreeAfterPartial = JSON.parse(
        (
          db
            .prepare(
              "SELECT metadata FROM user_interactions WHERE article_id = 'pr-delta-free' AND interaction_type = 'open'",
            )
            .get() as { metadata: string }
        ).metadata,
      ) as Record<string, unknown>;
      expect(deltaFreeAfterPartial.training_reset_at).toBe(now + 1000);

      // Restoring the remaining preferences on pr-two-topics drains its last archived delta -> clears training_reset_at and restores hide penalty
      vi.setSystemTime(now + 3000);
      for (const prefId of remainingForTwoTopics) {
        applySettingsMutation(`restore_pref_${prefId}`, 'true');
      }

      const twoTopicsAfterFull = JSON.parse(
        (
          db
            .prepare(
              "SELECT metadata FROM user_interactions WHERE article_id = 'pr-two-topics' AND interaction_type = 'hide'",
            )
            .get() as { metadata: string }
        ).metadata,
      ) as Record<string, unknown>;
      expect(twoTopicsAfterFull.training_reset_at).toBeUndefined();
      expect(twoTopicsAfterFull.archived_preference_deltas).toBeUndefined();
      expect(
        hasExplicitHide('pr-two-topics', db, { excludeTrainingReset: true }),
      ).toBe(true);
      const expectedTwoTopicsScore = calculateHeuristicScore('pr-two-topics', {
        db,
        now: now + 3000,
      });
      expect(expectedTwoTopicsScore).toBeLessThan(40);
      expect(
        (
          db
            .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
            .get('pr-two-topics') as { heuristic_score: number }
        ).heuristic_score,
      ).toBe(expectedTwoTopicsScore);

      // Delta-free retained row remains stamped after restore_pref_*
      const deltaFreeAfterFull = JSON.parse(
        (
          db
            .prepare(
              "SELECT metadata FROM user_interactions WHERE article_id = 'pr-delta-free' AND interaction_type = 'open'",
            )
            .get() as { metadata: string }
        ).metadata,
      ) as Record<string, unknown>;
      expect(deltaFreeAfterFull.training_reset_at).toBe(now + 1000);
    } finally {
      vi.useRealTimers();
    }
  });
});
