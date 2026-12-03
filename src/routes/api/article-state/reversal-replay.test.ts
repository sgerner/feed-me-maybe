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

vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
}));

describe('cross-entry-point feedback consolidation, reversal, and replay', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-reversal-replay-');
  });

  beforeEach(() => {
    testDb.reset();
    const now = Date.now() - 10_000;
    const insertFeed = testDb.db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, open_mode, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    );
    insertFeed.run(
      'feed-systems',
      'https://systems.example.com/rss',
      'Systems Weekly',
      'app',
      now,
      now,
    );
    insertFeed.run(
      'feed-promo',
      'https://promo.example.com/rss',
      'Promo Deals',
      'app',
      now,
      now,
    );
  });

  afterAll(() => {
    testDb.cleanup();
  });

  function seedArticle(
    id: string,
    opts: {
      feedId?: string;
      title?: string;
      categories?: string;
      read?: number;
      saved?: number;
      hidden?: number;
    } = {},
  ): void {
    const now = Date.now() - 5_000;
    testDb.db
      .prepare(
        `INSERT INTO articles (
          id, feed_id, url, external_url, comments_url, title, author, summary, content,
          categories, read, saved, hidden, published_at, fetched_at,
          heuristic_score, combined_score, jev_score, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 50, 75, 0.8, ?, ?)`,
      )
      .run(
        id,
        opts.feedId ?? 'feed-systems',
        `https://example.com/${id}`,
        `https://publisher.example.com/${id}`,
        `https://news.ycombinator.com/item?id=${id}`,
        opts.title ?? `Distributed consensus ${id}`,
        'Leslie Lamport',
        'Formal verification of distributed consensus protocols.',
        '<p>Detailed analysis of state machine replication.</p>',
        opts.categories ?? '["distributed-systems","consensus"]',
        opts.read ?? 0,
        opts.saved ?? 0,
        opts.hidden ?? 0,
        now,
        now,
        now,
        now,
      );
  }

  it('replays idempotently and reverses persisted boost -> thumbs_up -> neutral across /api/article-state, /api/article-state/undo, and /api/interactions', async () => {
    seedArticle('art-boost-1');
    seedArticle('art-boost-sibling');

    const { POST: statePost } = await import('./+server');
    const { POST: undoPost } = await import('./undo/+server');
    const { POST: interactionsPost } = await import('../interactions/+server');
    const { GET: offlineArticlesGet } =
      await import('../offline/articles/+server');
    const { searchArticles } = await import('#lib/server/search.ts');
    const { queryGlobalArticleRanking } =
      await import('#lib/server/ranking.ts');

    const { OFFLINE_PROTOCOL_HEADER, OFFLINE_PROTOCOL_VERSION } =
      await import('#lib/server/auth/csrf.ts');

    const postJson = (
      handler: (event: never) => Response | Promise<Response>,
      url: string,
      body: Record<string, unknown>,
      extraHeaders: Record<string, string> = {},
    ) =>
      handler({
        request: new Request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...extraHeaders },
          body: JSON.stringify(body),
        }),
        locals: { sessionId: 'sess-test' },
      } as never);

    // 1. Like via /api/interactions offline protocol (with idempotent replay)
    const offlineHeaders = {
      [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
      'x-offline-idempotency-key': 'idem-like-1',
    };
    const likeRes1 = await postJson(
      interactionsPost,
      'http://localhost/api/interactions',
      {
        articleId: 'art-boost-1',
        type: 'thumbs_up',
      },
      offlineHeaders,
    );
    expect(likeRes1.status).toBe(200);
    const likeBody1 = (await likeRes1.json()) as {
      operationId: string;
      changes: Array<{ after: { thumbsUp: boolean; boosted?: boolean } }>;
    };
    expect(likeBody1.changes[0]?.after).toMatchObject({
      thumbsUp: true,
      boosted: false,
    });

    const likeReplay = await postJson(
      interactionsPost,
      'http://localhost/api/interactions',
      {
        articleId: 'art-boost-1',
        type: 'thumbs_up',
      },
      offlineHeaders,
    );
    const likeReplayBody = (await likeReplay.json()) as {
      idempotent: boolean;
      operationId: string;
    };
    expect(likeReplayBody).toMatchObject({
      idempotent: true,
      operationId: likeBody1.operationId,
    });

    const strengthAfterLike = testDb.db
      .prepare(
        "SELECT strength, raw_mass FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:distributed_systems'",
      )
      .get() as { strength: number; raw_mass: number };
    expect(strengthAfterLike.strength).toBeGreaterThan(0);
    expect(strengthAfterLike.strength).toBeLessThanOrEqual(1);

    // 2. Boost via /api/article-state (persisted boosted = 1 across projections)
    const boostRes = await postJson(
      statePost,
      'http://localhost/api/article-state',
      {
        articleId: 'art-boost-1',
        action: 'boost',
        idempotencyKey: 'idem-boost-1',
      },
    );
    expect(boostRes.status).toBe(200);
    const boostBody = (await boostRes.json()) as {
      operationId: string;
      changes: Array<{ after: { thumbsUp: boolean; boosted?: boolean } }>;
    };
    expect(boostBody.changes[0]?.after).toMatchObject({
      thumbsUp: true,
      boosted: true,
    });

    // Verify boosted = 1 is projected across ranking, search, and offline bundle
    const ranked = queryGlobalArticleRanking(
      testDb.db,
      'f.enabled = 1 AND a.hidden = 0',
      [],
      10,
    ) as Array<Record<string, unknown>>;
    expect(ranked.find((r) => r.id === 'art-boost-1')).toMatchObject({
      thumbs_up: 1,
      boosted: 1,
    });
    const searched = searchArticles({ query: 'Distributed consensus' });
    expect(searched.articles.find((r) => r.id === 'art-boost-1')).toMatchObject(
      {
        thumbsUp: 1,
        boosted: 1,
      },
    );
    const offlineBundleRes = await offlineArticlesGet({
      locals: { sessionId: 'sess-test' },
    } as never);
    const offlineBundle = (await offlineBundleRes.json()) as {
      articles: Array<Record<string, unknown>>;
    };
    expect(
      offlineBundle.articles.find((r) => r.id === 'art-boost-1'),
    ).toMatchObject({
      thumbs_up: 1,
      boosted: 1,
      external_url: 'https://publisher.example.com/art-boost-1',
      comments_url: 'https://news.ycombinator.com/item?id=art-boost-1',
    });

    const strengthAfterBoost = testDb.db
      .prepare(
        "SELECT strength, raw_mass FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:distributed_systems'",
      )
      .get() as { strength: number; raw_mass: number };
    expect(strengthAfterBoost.raw_mass).toBeGreaterThan(
      strengthAfterLike.raw_mass,
    );
    expect(strengthAfterBoost.strength).toBeLessThanOrEqual(1);

    // 3. Undo boost via /api/article-state/undo -> downgrades boosted to 0 while keeping thumbs_up = 1 and exact pre-boost memory
    const undoBoostRes = await postJson(
      undoPost,
      'http://localhost/api/article-state/undo',
      {
        operationId: boostBody.operationId,
        idempotencyKey: 'idem-undo-boost-1',
      },
    );
    expect(undoBoostRes.status).toBe(200);
    const afterUndoBoost = testDb.db
      .prepare('SELECT thumbs_up, boosted FROM articles WHERE id = ?')
      .get('art-boost-1');
    expect(afterUndoBoost).toEqual({ thumbs_up: 1, boosted: 0 });

    const strengthAfterUndoBoost = testDb.db
      .prepare(
        "SELECT strength, raw_mass FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:distributed_systems'",
      )
      .get() as { strength: number; raw_mass: number };
    expect(strengthAfterUndoBoost.raw_mass).toBeCloseTo(
      strengthAfterLike.raw_mass,
      6,
    );

    // Replay undo idempotently
    const undoBoostReplay = await postJson(
      undoPost,
      'http://localhost/api/article-state/undo',
      {
        operationId: boostBody.operationId,
        idempotencyKey: 'idem-undo-boost-1',
      },
    );
    expect(await undoBoostReplay.json()).toMatchObject({ alreadyUndone: true });

    // 4. Reverse remaining thumbs_up via unthumbs_up -> returns to neutral and deletes zero-evidence memory row
    const unlikeRes = await postJson(
      statePost,
      'http://localhost/api/article-state',
      {
        articleId: 'art-boost-1',
        action: 'unthumbs_up',
        idempotencyKey: 'idem-unlike-after-undo-boost',
      },
    );
    expect(unlikeRes.status).toBe(200);
    expect(
      testDb.db
        .prepare('SELECT thumbs_up, boosted FROM articles WHERE id = ?')
        .get('art-boost-1'),
    ).toEqual({ thumbs_up: 0, boosted: 0 });
    expect(
      testDb.db
        .prepare(
          "SELECT * FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:distributed_systems'",
        )
        .get(),
    ).toBeUndefined();
  });

  it('preserves orthogonal offline outbox domains while rejecting stale same-domain queuedAt mutations', async () => {
    seedArticle('art-offline-1');
    const { POST: interactionsPost } = await import('../interactions/+server');

    const { OFFLINE_PROTOCOL_HEADER, OFFLINE_PROTOCOL_VERSION } =
      await import('#lib/server/auth/csrf.ts');

    const postInteraction = (
      body: Record<string, unknown>,
      offlineKey?: string,
    ) =>
      interactionsPost({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(offlineKey
              ? {
                  [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
                  'x-offline-idempotency-key': offlineKey,
                }
              : {}),
          },
          body: JSON.stringify(body),
        }),
        locals: { sessionId: 'sess-offline' },
      } as never);

    const t0 = Date.now() - 2_000;
    // Online thumbs_up happens now (> t0)
    const onlineUp = await postInteraction({
      articleId: 'art-offline-1',
      type: 'thumbs_up',
    });
    expect(onlineUp.status).toBe(200);

    // Offline save queued earlier (t0) is in an orthogonal domain ('save' vs 'feedback'), so it succeeds!
    const offlineSave = await postInteraction(
      {
        articleId: 'art-offline-1',
        type: 'save',
        queuedAt: t0,
      },
      'offline-save-1',
    );
    expect(offlineSave.status).toBe(200);
    expect(
      testDb.db
        .prepare('SELECT saved, thumbs_up FROM articles WHERE id = ?')
        .get('art-offline-1'),
    ).toEqual({ saved: 1, thumbs_up: 1 });

    // Stale offline unthumbs_up queued at t0 conflicts with newer thumbs_up in the same feedback domain -> 409
    const staleOfflineUnup = await postInteraction(
      {
        articleId: 'art-offline-1',
        type: 'unthumbs_up',
        queuedAt: t0,
      },
      'offline-stale-unup-1',
    );
    expect(staleOfflineUnup.status).toBe(409);
    expect(
      testDb.db
        .prepare('SELECT saved, thumbs_up FROM articles WHERE id = ?')
        .get('art-offline-1'),
    ).toEqual({ saved: 1, thumbs_up: 1 });
  });

  it('reconciles reader hide_on_open rollback on unread (#126), recovery attribution (#224/#147), and training reset visibility-only hide preservation', async () => {
    seedArticle('art-open-hide', { title: 'Consensus paper alpha' });
    seedArticle('art-manual-hide', { title: 'Consensus paper beta' });
    seedArticle('art-promo-auto', {
      feedId: 'feed-promo',
      title: 'Flash sale giveaway promo codes',
      categories: '["giveaway-promo"]',
    });
    seedArticle('art-promo-seed-1', {
      feedId: 'feed-promo',
      title: 'Flash sale giveaway promo codes 1',
      categories: '["giveaway-promo"]',
    });
    seedArticle('art-promo-seed-2', {
      feedId: 'feed-promo',
      title: 'Flash sale giveaway promo codes 2',
      categories: '["giveaway-promo"]',
    });
    seedArticle('art-promo-seed-3', {
      feedId: 'feed-promo',
      title: 'Flash sale giveaway promo codes 3',
      categories: '["giveaway-promo"]',
    });

    const { load: readerLoad } =
      await import('../../articles/[id]/+page.server');
    const { POST: statePost } = await import('./+server');
    const { GET: recoveryGet } = await import('./recovery/+server');
    const { POST: settingsPost } = await import('../settings/+server');
    const { calculateHeuristicScore } =
      await import('#lib/server/preferences.ts');

    // Enable hide_read_articles and open art-open-hide in reader
    testDb.db
      .prepare(
        "INSERT INTO app_settings (key, value, updated_at) VALUES ('hide_read_articles', 'true', ?)",
      )
      .run(Date.now());

    const loaded = (await readerLoad({
      params: { id: 'art-open-hide' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-open-hide'),
    } as never)) as { article: Record<string, unknown> };
    expect(loaded.article).toMatchObject({
      id: 'art-open-hide',
      read: 1,
      hidden: 1,
      hide_reason: 'hide_on_open',
    });

    // Manual hide on art-manual-hide and 3 rejections on promo seeds to trigger auto-hide on art-promo-auto
    await statePost({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleId: 'art-manual-hide',
          action: 'hide',
          idempotencyKey: 'manual-hide-1',
        }),
      }),
      locals: { sessionId: 'sess-1' },
    } as never);

    for (const seedId of [
      'art-promo-seed-1',
      'art-promo-seed-2',
      'art-promo-seed-3',
    ]) {
      await statePost({
        request: new Request('http://localhost/api/article-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            articleId: seedId,
            action: 'reject',
            idempotencyKey: `reject-${seedId}`,
          }),
        }),
        locals: { sessionId: 'sess-1' },
      } as never);
    }

    expect(
      testDb.db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('art-promo-auto'),
    ).toEqual({ hidden: 1 });

    // Check /api/article-state/recovery?reason=all attribution across all 4 reasons
    const recoveryRes = await recoveryGet({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/article-state/recovery?reason=all'),
    } as never);
    const recoveryBody = (await recoveryRes.json()) as {
      counts: Record<string, number>;
      articles: Array<{ id: string; hideReason: string }>;
    };
    const byId = new Map(
      recoveryBody.articles.map((item) => [item.id, item.hideReason]),
    );
    expect(byId.get('art-open-hide')).toBe('hide_on_open');
    expect(byId.get('art-manual-hide')).toBe('manual_hide');
    expect(byId.get('art-promo-auto')).toBe('preference_model');
    expect(byId.get('art-promo-seed-1')).toBe('rejected');

    // Marking art-open-hide unread rolls back hide_on_open (#126), while marking art-manual-hide unread preserves manual_hide
    await statePost({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleIds: ['art-open-hide', 'art-manual-hide'],
          action: 'unread',
          idempotencyKey: 'unread-both-1',
        }),
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(
      testDb.db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('art-open-hide'),
    ).toEqual({ read: 0, hidden: 0 });
    expect(
      testDb.db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('art-manual-hide'),
    ).toEqual({ read: 0, hidden: 1 });

    // Re-open art-open-hide so we have both an active hide_on_open and an active manual_hide before reset_training
    await readerLoad({
      params: { id: 'art-open-hide' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-open-hide'),
    } as never);

    // Reset training via /api/settings:
    // - unhides preference_model auto-hidden article (art-promo-auto)
    // - preserves visibility-only hide markers for art-manual-hide and art-open-hide
    // - strips training penalty so manual_hide no longer contributes -10 to heuristic score
    const resetRes = await settingsPost({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'reset_training', value: 'true' }),
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(resetRes.status).toBe(200);

    expect(
      testDb.db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('art-promo-auto'),
    ).toEqual({ hidden: 0 });
    expect(
      testDb.db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('art-manual-hide'),
    ).toEqual({ hidden: 1 });
    expect(
      testDb.db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('art-open-hide'),
    ).toEqual({ hidden: 1 });

    // Preserved manual_hide after reset_training has training_reset_at metadata and zero -10 penalty!
    expect(calculateHeuristicScore('art-manual-hide')).toBe(50);

    // /recovery still attributes manual_hide and hide_on_open accurately after reset_training, and unread still rolls back hide_on_open!
    const recoveryAfterResetRes = await recoveryGet({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/article-state/recovery?reason=all'),
    } as never);
    const recoveryAfterReset = (await recoveryAfterResetRes.json()) as {
      articles: Array<{ id: string; hideReason: string }>;
    };
    const afterResetMap = new Map(
      recoveryAfterReset.articles.map((item) => [item.id, item.hideReason]),
    );
    expect(afterResetMap.get('art-manual-hide')).toBe('manual_hide');
    expect(afterResetMap.get('art-open-hide')).toBe('hide_on_open');

    await statePost({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleId: 'art-open-hide',
          action: 'unread',
          idempotencyKey: 'unread-after-reset-1',
        }),
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(
      testDb.db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('art-open-hide'),
    ).toEqual({ read: 0, hidden: 0 });

    // Restoring archived training re-applies negative auto-hide to art-promo-auto, unless art-promo-auto was explicitly restored (#224)
    const restoreArchiveRes = await settingsPost({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'restore_archived_training',
          value: 'true',
        }),
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(restoreArchiveRes.status).toBe(200);
    expect(
      testDb.db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('art-promo-auto'),
    ).toEqual({ hidden: 1 });

    // Explicitly restoring art-promo-auto exempts it from future preference_model auto-hides (#224)
    await statePost({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleId: 'art-promo-auto',
          action: 'restore',
          idempotencyKey: 'restore-promo-exempt-1',
        }),
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(
      testDb.db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('art-promo-auto'),
    ).toEqual({ hidden: 0 });
  });

  it('restores preference memory for legacy interactions lacking preference_deltas and keeps card/keyboard/reader boost parity', async () => {
    seedArticle('art-legacy-1');
    const { applyArticleState, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const {
      applyTriageActionToArticle,
      getCardTriageActions,
      resolveReaderInteraction,
    } = await import('#lib/client/triage.ts');

    // Simulate a pre-consolidation thumbs_up row without preference_deltas metadata
    testDb.db
      .prepare('UPDATE articles SET thumbs_up = 1 WHERE id = ?')
      .run('art-legacy-1');
    testDb.db
      .prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES ('legacy-up-1', 'art-legacy-1', 'thumbs_up', ?, '{}')`,
      )
      .run(Date.now() - 1_000);

    // Unliking stamps undone_at + undo_operation_id on legacy-up-1
    const unliked = applyArticleState({
      articleIds: ['art-legacy-1'],
      action: 'unthumbs_up',
      idempotencyKey: 'legacy-unlike-1',
    });

    // Undoing the unlike restores legacy-up-1 and replays preference memory via fallback
    undoArticleState({ operationId: unliked.operationId });
    const restoredMem = testDb.db
      .prepare(
        "SELECT strength, evidence_count FROM user_preference_memory WHERE type = 'topic' AND label = 'topic:distributed_systems'",
      )
      .get() as { strength: number; evidence_count: number } | undefined;
    expect(restoredMem).toBeDefined();
    expect(restoredMem!.evidence_count).toBe(1);
    expect(restoredMem!.strength).toBeGreaterThan(0);

    // Card, keyboard, and reader triage parity (#197/#157/#233)
    const afterBoostCard = applyTriageActionToArticle(
      {
        thumbs_up: false,
        boosted: false,
        hidden: true,
        thumbs_down: true,
        rejected: true,
      },
      'boost',
    );
    expect(afterBoostCard).toMatchObject({
      thumbs_up: true,
      boosted: true,
      hidden: false,
      thumbs_down: false,
      rejected: false,
    });
    expect(
      applyTriageActionToArticle(afterBoostCard, 'unthumbs_up'),
    ).toMatchObject({
      thumbs_up: false,
      boosted: false,
    });
    expect(
      getCardTriageActions(
        { hidden: true, thumbs_down: true, rejected: true },
        {},
      ),
    ).toEqual({
      canHide: false,
      canRestore: true,
      canDislike: false,
      canBoost: false,
      canLike: true,
      canSave: true,
    });
    expect(
      getCardTriageActions(
        { hidden: true, thumbs_down: true, rejected: true },
        { feedbackMode: 'boost' },
      ),
    ).toEqual({
      canHide: false,
      canRestore: false,
      canDislike: false,
      canBoost: true,
      canLike: false,
      canSave: true,
    });
    expect(
      getCardTriageActions(
        { hidden: false, thumbs_down: false, rejected: false },
        { savedOnly: true },
      ),
    ).toEqual({
      canHide: false,
      canRestore: false,
      canDislike: false,
      canBoost: false,
      canLike: true,
      canSave: true,
    });
    expect(
      resolveReaderInteraction(
        {
          liked: false,
          disliked: true,
          saved: false,
          hidden: true,
          explicitlyHidden: false,
          hideReason: 'rejected',
          read: true,
        },
        'thumbs_up',
      ).action,
    ).toBe('boost');
  });
});
