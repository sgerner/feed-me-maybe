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

let testDb: TestDbHandle;

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi.fn().mockResolvedValue([{ address: '8.8.8.8', family: 4 }]),
  },
}));
vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
  scheduleReadingDepthRefresh: vi.fn(),
}));

describe('ranking freshness after explicit feedback', () => {
  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-ranking-freshness-');
  });

  beforeEach(() => {
    vi.restoreAllMocks();

    testDb.reset();
    const db = testDb.db;
    db.prepare(
      "DELETE FROM app_settings WHERE key IN ('ranking_feedback_revision', 'ai_enabled')",
    ).run();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('fresh-feed', 'https://example.com/fresh.xml', 'Fresh', now, now);
  });

  afterAll(() => {
    vi.restoreAllMocks();
    testDb.cleanup();
  });

  async function article(
    id: string,
    options: { title?: string; score?: number | null; ageDays?: number } = {},
  ) {
    const { getDb } = await import('#lib/server/db/index.ts');
    const now = Date.now();
    getDb()
      .prepare(
        `INSERT INTO articles
      (id, feed_id, url, title, heuristic_score, combined_score, fetched_at, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, 71, ?, ?, ?)`,
      )
      .run(
        id,
        'fresh-feed',
        `https://example.com/${id}`,
        options.title ?? 'Fresh compiler release',
        options.score === undefined ? 50 : options.score,
        now - (options.ageDays ?? 0) * 86400000,
        now,
        now,
      );
  }

  it.each(['thumbs_up', 'thumbs_down', 'boost'] as const)(
    'refreshes visible, unscored, and matching scores after %s',
    async (type) => {
      await article('feedback');
      await article('visible', { title: 'Unrelated obituary', ageDays: 100 });
      await article('matching');
      await article('unscored', { score: null });
      await article('old', { ageDays: 100 });
      const { recordInteraction } = await import('./interactions');
      const { getDb } = await import('#lib/server/db/index.ts');
      recordInteraction('feedback', type, {
        visibleArticleIds: ['visible', 'visible', 'unknown'],
      });
      const db = getDb();
      const rows = db
        .prepare('SELECT id, heuristic_score, combined_score FROM articles')
        .all() as Array<{
        id: string;

        heuristic_score: number;
        combined_score: number | null;
      }>;
      for (const id of ['feedback', 'visible', 'matching', 'unscored']) {
        const row = rows.find((entry) => entry.id === id)!;

        expect(row.combined_score).toBeNull();
      }
      expect(rows.find((entry) => entry.id === 'old')!.combined_score).toBe(71);

      expect(
        rows.find((entry) => entry.id === 'matching')!.heuristic_score,
      ).not.toBe(50);
    },
  );

  it('bounds and deduplicates visibility context even for direct service callers', async () => {
    await article('feedback');
    const visible = Array.from(
      { length: 40 },
      (_, index) => `visible-${index}`,
    );
    for (const id of visible) await article(id, { ageDays: 100 });
    const { recordInteraction } = await import('./interactions');
    const { getDb } = await import('#lib/server/db/index.ts');
    recordInteraction('feedback', 'thumbs_up', {
      visibleArticleIds: [visible[0], ...visible],
    });
    const rows = getDb()
      .prepare(
        'SELECT id AS article_id FROM articles WHERE combined_score IS NULL',
      )
      .all() as Array<{ article_id: string }>;
    expect(rows).toHaveLength(31);
    expect(rows.some((row) => row.article_id === 'visible-30')).toBe(false);
  });

  it.each([
    ['open', 'open'],
    ['hide', 'hide'],
    ['save', 'save'],
    ['reject', 'thumbs_down'],
  ] as const)(
    'logs the scores that ranked an article before %s changes them',
    async (action, interactionType) => {
      await article('scored');
      await article('unscored', { score: null });
      const { applyArticleState } = await import('./article-state');
      const { getDb } = await import('#lib/server/db/index.ts');
      const db = getDb();

      applyArticleState({ articleIds: ['scored', 'unscored'], action });

      const logged = db
        .prepare(
          `SELECT article_id, metadata ->> '$.ranking_scores' AS scores
           FROM user_interactions
           WHERE interaction_type = ?
             AND COALESCE(metadata ->> '$.auto', 0) = 0
           ORDER BY article_id`,
        )
        .all(interactionType) as Array<{ article_id: string; scores: string }>;
      expect(
        logged.map((row) => [row.article_id, JSON.parse(row.scores)]),
      ).toEqual([
        ['scored', { heuristic: 50, combined: 71 }],
        ['unscored', { heuristic: null, combined: 71 }],
      ]);
    },
  );

  it('learns offline rejection once across idempotent replay', async () => {
    await article('offline');
    const { applyArticleState } = await import('./article-state');
    const { getDb } = await import('#lib/server/db/index.ts');
    const input = {
      articleIds: ['offline'],
      action: 'reject' as const,
      idempotencyKey: 'offline-freshness',
    };
    const first = applyArticleState(input);
    const evidence = getDb()
      .prepare('SELECT SUM(evidence_count) AS n FROM user_preference_memory')
      .get() as { n: number };
    expect(evidence.n).toBeGreaterThan(0);
    const replay = applyArticleState(input);
    expect(first.idempotent).toBe(false);
    expect(replay.idempotent).toBe(true);
    expect(
      getDb()
        .prepare('SELECT SUM(evidence_count) AS n FROM user_preference_memory')
        .get(),
    ).toEqual(evidence);
    expect(
      getDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM user_interactions WHERE interaction_type = 'thumbs_down'",
        )
        .get(),
    ).toEqual({ n: 1 });
  });

  it('refreshes every directly changed article in bulk feedback', async () => {
    const ids = Array.from({ length: 65 }, (_, index) => `bulk-${index}`);
    for (const id of ids) await article(id);
    const { applyArticleState } = await import('./article-state');
    const { getDb } = await import('#lib/server/db/index.ts');
    applyArticleState({
      articleIds: ids,
      action: 'reject',
      idempotencyKey: 'bulk-freshness',
    });
    const rows = getDb()
      .prepare('SELECT heuristic_score, combined_score FROM articles')
      .all() as Array<{
      heuristic_score: number;
      combined_score: number | null;
    }>;
    expect(rows).toHaveLength(65);
    for (const row of rows) {
      expect(row.combined_score).toBeNull();
      expect(row.heuristic_score).toBeLessThan(50);
    }
  });

  it('routes save and hide through cohort invalidation and forwards visibleArticleIds from state POST', async () => {
    await article('cohort-source');
    await article('cohort-sibling');
    await article('cohort-visible', {
      title: 'Unrelated obituary',
      ageDays: 100,
    });
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST } = await import('../../routes/api/article-state/+server');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');

    const beforeRev = getRankingFeedbackRevision();
    const res = await POST({
      request: new Request('http://localhost/api/article-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'save',
          articleId: 'cohort-source',
          visibleArticleIds: ['cohort-visible'],
          idempotencyKey: 'save-cohort-1',
        }),
      }),
      locals: { sessionId: 'test-sess' },
    } as never);
    expect(res.status).toBe(200);
    expect(getRankingFeedbackRevision()).toBe(beforeRev + 1);
    const db = getDb();
    expect(
      db
        .prepare('SELECT combined_score FROM articles WHERE id = ?')
        .get('cohort-sibling'),
    ).toEqual({ combined_score: null });
    expect(
      db
        .prepare('SELECT combined_score FROM articles WHERE id = ?')
        .get('cohort-visible'),
    ).toEqual({ combined_score: null });

    const { applyArticleState } = await import('./article-state');
    db.prepare('UPDATE articles SET combined_score = 80 WHERE id = ?').run(
      'cohort-sibling',
    );
    applyArticleState({
      articleIds: ['cohort-source'],
      action: 'hide',
      idempotencyKey: 'hide-cohort-1',
    });
    expect(
      db
        .prepare('SELECT combined_score FROM articles WHERE id = ?')
        .get('cohort-sibling'),
    ).toEqual({ combined_score: null });
  });

  it('excludes paused feeds from feedback refresh targets, and preserves older saved heuristics on global mutation', async () => {
    await article('enabled-art');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('paused-feed', 'https://paused.example.com/rss', 'Paused', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, categories, heuristic_score, saved, fetched_at, created_at, updated_at)
       VALUES ('paused-art', 'paused-feed', 'https://paused.example.com/1', 'Science story', '["Science"]', 50, 0, ?, ?, ?)`,
    ).run(now, now, now);
    const enabledFeedId = (
      db
        .prepare('SELECT feed_id FROM articles WHERE id = ?')
        .get('enabled-art') as { feed_id: string }
    ).feed_id;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, categories, heuristic_score, saved, fetched_at, created_at, updated_at)
       VALUES ('old-saved-art', ?, 'https://example.com/old-saved', 'Science bookmark', '["Science"]', 50, 1, ?, ?, ?)`,
    ).run(enabledFeedId, now - 90 * 24 * 60 * 60 * 1000, now, now);
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-sci',
      'topic:science',
      'topic',
      'positive',
      0.9,
      5,
      now,
      '',
      now,
    );

    const {
      refreshRankingAfterFeedback,

      refreshRankingAfterGlobalProfileMutation,
    } = await import('./ranking-freshness');

    const fb = refreshRankingAfterFeedback({
      articleIds: ['enabled-art'],
      type: 'thumbs_up',
      visibleArticleIds: ['paused-art'],
    });
    expect(fb.enabledArticleIds).not.toContain('paused-art');

    expect(fb.revision).toBeGreaterThan(0);

    const { refreshRankingAfterReversal, getRankingFeedbackRevision } =
      await import('./ranking-freshness');
    const { wakePoller } = await import('#lib/server/poller.ts');
    vi.mocked(wakePoller).mockClear();
    refreshRankingAfterReversal({
      articleIds: ['paused-art'],
      changedFeatureKeys: [],
      includeFeedSiblings: false,
    });
    expect(wakePoller).not.toHaveBeenCalled();

    // Empty or nonexistent inputs skip revision updates and wakePoller
    const revBeforeEmpty = getRankingFeedbackRevision();
    expect(
      refreshRankingAfterReversal({
        articleIds: ['nonexistent-article'],
        changedFeatureKeys: [],
      }),
    ).toEqual({
      revision: revBeforeEmpty,
      refreshedArticleIds: [],
      enabledArticleIds: [],
    });
    expect(
      refreshRankingAfterFeedback({
        articleIds: ['nonexistent-article'],
        type: 'read',
      }),
    ).toEqual({
      revision: revBeforeEmpty,
      refreshedArticleIds: [],
      enabledArticleIds: [],
    });
    expect(getRankingFeedbackRevision()).toBe(revBeforeEmpty);
    expect(wakePoller).not.toHaveBeenCalled();

    refreshRankingAfterGlobalProfileMutation();

    const savedRow = db
      .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
      .get('old-saved-art') as { heuristic_score: number };
    expect(savedRow.heuristic_score).toBeGreaterThan(60);
  });

  it('refreshes sibling cohort heuristic scores on undo, restore, and unreject', async () => {
    await article('rev-source');
    await article('rev-sibling');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    const rejected = applyArticleState({
      articleIds: ['rev-source'],
      action: 'reject',
      idempotencyKey: 'cohort-reject-1',
    });
    const siblingAfterReject = (
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .get('rev-sibling') as { heuristic_score: number }
    ).heuristic_score;
    expect(siblingAfterReject).toBeLessThan(50);

    undoArticleState({ operationId: rejected.operationId });
    expect(
      (
        db
          .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
          .get('rev-sibling') as { heuristic_score: number }
      ).heuristic_score,
    ).toBe(50);

    applyArticleState({
      articleIds: ['rev-source'],
      action: 'reject',
      idempotencyKey: 'cohort-reject-2',
    });
    applyArticleState({
      articleIds: ['rev-source'],
      action: 'restore',
      idempotencyKey: 'cohort-restore-2',
    });
    expect(
      (
        db
          .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
          .get('rev-sibling') as { heuristic_score: number }
      ).heuristic_score,
    ).toBe(50);

    applyArticleState({
      articleIds: ['rev-source'],
      action: 'reject',
      idempotencyKey: 'cohort-reject-3',
    });
    applyArticleState({
      articleIds: ['rev-source'],
      action: 'unreject',
      idempotencyKey: 'cohort-unreject-3',
    });
    expect(
      (
        db
          .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
          .get('rev-sibling') as { heuristic_score: number }
      ).heuristic_score,
    ).toBe(50);
  });

  it.each([
    ['save', 'Go 1.24'],
    ['thumbs_up', 'Go 1.24'],
    ['boost', '月 🌙'],
    ['reject', 'Go 1.24'],
    ['thumbs_down', '月 🌙'],
    ['hide', 'Go 1.24'],
  ] as const)(
    'bumps revision, clears cohort scores, and excludes paused feeds on zero-feature %s (%s)',
    async (action, title) => {
      const { getDb } = await import('#lib/server/db/index.ts');
      const { applyArticleState } = await import('./article-state');
      const { recordInteraction } = await import('./interactions');
      const { getRankingFeedbackRevision } =
        await import('./ranking-freshness');
      const db = getDb();
      const now = Date.now();

      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run('other-feed', 'https://other.example.com/rss', 'Other', now, now);
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
      ).run('paused-zf', 'https://paused.example.com/rss', 'Paused', now, now);

      await article('zf-target', { title, score: 0.85 });
      await article('zf-sibling', { title: 'AI v2', score: 0.75 });
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES ('zf-visible', 'other-feed', 'https://other.example.com/v', '99%', 50, 69, ?, ?, ?)`,
      ).run(now - 90 * 86400000, now, now);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES ('zf-paused', 'paused-zf', 'https://paused.example.com/p', 'Go 1.24', 50, 65, ?, ?, ?)`,
      ).run(now, now, now);

      const beforeRev = getRankingFeedbackRevision();
      if (action === 'thumbs_down') {
        recordInteraction('zf-target', 'thumbs_down', {
          visibleArticleIds: ['zf-visible', 'zf-paused'],
        });
      } else {
        applyArticleState({
          articleIds: ['zf-target'],
          action,
          visibleArticleIds: ['zf-visible', 'zf-paused'],
        });
      }

      expect(getRankingFeedbackRevision()).toBe(beforeRev + 1);
      expect(
        db.prepare('SELECT COUNT(*) AS n FROM user_preference_memory').get(),
      ).toEqual({ n: 0 });

      for (const id of ['zf-target', 'zf-sibling', 'zf-visible']) {
        expect(
          db
            .prepare('SELECT combined_score FROM articles WHERE id = ?')
            .get(id),
        ).toEqual({ combined_score: null });
      }
      expect(
        db
          .prepare('SELECT combined_score FROM articles WHERE id = ?')
          .get('zf-paused'),
      ).toEqual({ combined_score: 65 });
    },
  );

  it('increments revision and refreshes visible cohorts while preserving siblings on zero-feature read, unread, and first open', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('vis-feed', 'https://vis.example.com/rss', 'Vis Feed', now, now);

    await article('rss-item', { title: 'Go 1.24', score: 0.8 });
    await article('rss-sibling', { title: 'AI v2', score: 0.75 });
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('rss-visible', 'vis-feed', 'https://vis.example.com/1', 'OS 19', 50, 69, ?, ?, ?)`,
    ).run(now - 90 * 86400000, now, now);

    // 1. State API read -> unread -> undo on zero-feature RSS item refreshes interacted + visible, preserving sibling
    const rev0 = getRankingFeedbackRevision();
    applyArticleState({
      articleIds: ['rss-item'],
      action: 'read',
      visibleArticleIds: ['rss-visible'],
    });
    expect(getRankingFeedbackRevision()).toBe(rev0 + 1);
    for (const id of ['rss-item', 'rss-visible']) {
      expect(
        db.prepare('SELECT combined_score FROM articles WHERE id = ?').get(id),
      ).toEqual({ combined_score: null });
    }
    expect(
      db
        .prepare('SELECT combined_score FROM articles WHERE id = ?')
        .get('rss-sibling'),
    ).toEqual({ combined_score: 71 });

    // Repopulate combined_score before unread transition
    db.prepare('UPDATE articles SET combined_score = 72').run();

    const unreadOp = applyArticleState({
      articleIds: ['rss-item'],
      action: 'unread',
      visibleArticleIds: ['rss-visible'],
    });
    expect(getRankingFeedbackRevision()).toBe(rev0 + 2);
    for (const id of ['rss-item', 'rss-visible']) {
      expect(
        db.prepare('SELECT combined_score FROM articles WHERE id = ?').get(id),
      ).toEqual({ combined_score: null });
    }
    expect(
      db
        .prepare('SELECT combined_score FROM articles WHERE id = ?')
        .get('rss-sibling'),
    ).toEqual({ combined_score: 72 });

    // Undo of unread also preserves same-feed sibling
    db.prepare('UPDATE articles SET combined_score = 74').run();
    undoArticleState({
      operationId: unreadOp.operationId,
      visibleArticleIds: ['rss-visible'],
    });
    expect(getRankingFeedbackRevision()).toBe(rev0 + 3);
    expect(
      db
        .prepare('SELECT combined_score FROM articles WHERE id = ?')
        .get('rss-sibling'),
    ).toEqual({ combined_score: 74 });
    applyArticleState({ articleIds: ['rss-item'], action: 'unread' });

    // 2. First open via recordInteraction refreshes interacted + visible cohort; repeat open does not bump revision
    const revBeforeOpen = getRankingFeedbackRevision();
    db.prepare('UPDATE articles SET combined_score = 70').run();
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'false', ?)",
    ).run(Date.now());
    recordInteraction('rss-item', 'open', {
      visibleArticleIds: ['rss-visible'],
    });
    expect(getRankingFeedbackRevision()).toBe(revBeforeOpen + 1);
    for (const id of ['rss-item', 'rss-visible']) {
      expect(
        db.prepare('SELECT combined_score FROM articles WHERE id = ?').get(id),
      ).toEqual({ combined_score: null });
    }
    expect(
      db
        .prepare('SELECT combined_score FROM articles WHERE id = ?')
        .get('rss-sibling'),
    ).toEqual({ combined_score: 70 });

    db.prepare('UPDATE articles SET combined_score = 70').run();
    recordInteraction('rss-item', 'open', {
      visibleArticleIds: ['rss-visible'],
    });
    expect(getRankingFeedbackRevision()).toBe(revBeforeOpen + 1);
    expect(
      db
        .prepare('SELECT combined_score FROM articles WHERE id = ?')
        .get('rss-sibling'),
    ).toEqual({ combined_score: 70 });
  });

  it('auto-hides unread scored and unscored siblings on repeated rejections, skips read/saved, and reconciles on positive votes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('other-feed', 'https://example.com/other.xml', 'Other', now, now);

    const insertObit = (
      id: string,
      opts: {
        feedId?: string;
        score?: number | null;
        read?: number;
        saved?: number;
        fetchedOffsetMs?: number;
      } = {},
    ) => {
      const ts = now - (opts.fetchedOffsetMs ?? 0);
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, categories, read, saved, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'In memoriam obituary tribute.', '["Obituaries"]', ?, ?, ?, NULL, ?, ?, ?)`,
      ).run(
        id,
        opts.feedId ?? 'fresh-feed',
        `https://example.com/${id}`,
        `Obituary: Tribute ${id}`,
        opts.read ?? 0,
        opts.saved ?? 0,
        opts.score === undefined ? 50 : opts.score,
        ts,
        now,
        now,
      );
    };

    insertObit('rej-1', { fetchedOffsetMs: 50_000 });
    insertObit('rej-2', { fetchedOffsetMs: 49_000 });
    insertObit('rej-3', { fetchedOffsetMs: 48_000 });
    insertObit('sib-scored', { fetchedOffsetMs: 40_000, score: 0.8 });
    insertObit('sib-unscored-cross-feed', {
      feedId: 'other-feed',
      fetchedOffsetMs: 45_000,
      score: null,
    });
    insertObit('sib-read', { fetchedOffsetMs: 39_000, read: 1, score: null });
    insertObit('sib-saved', { fetchedOffsetMs: 38_000, saved: 1, score: 0.8 });
    insertObit('sib-pos-vote', { fetchedOffsetMs: 37_000, score: 0.8 });

    // Seed 25 newer unrelated unscored articles so sib-unscored-cross-feed falls outside RECENT_UNSCORED_LIMIT (20)
    for (let i = 0; i < 25; i += 1) {
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, categories, heuristic_score, fetched_at, created_at, updated_at)
         VALUES (?, 'fresh-feed', ?, ?, 'Weather update.', '["Weather"]', 50, ?, ?, ?)`,
      ).run(
        `unrelated-unscored-${i}`,
        `https://example.com/unrelated-${i}`,
        `Sunny forecast ${i}`,
        now - i * 100,
        now,
        now,
      );
    }

    applyArticleState({ articleIds: ['rej-1'], action: 'reject' });
    applyArticleState({ articleIds: ['rej-2'], action: 'reject' });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('sib-unscored-cross-feed'),
    ).toEqual({ hidden: 0 });

    // Third rejection crosses threshold (-18 adjustment and >= 2.5 negative evidence)
    applyArticleState({ articleIds: ['rej-3'], action: 'reject' });

    expect(
      db.prepare('SELECT hidden FROM articles WHERE id = ?').get('sib-scored'),
    ).toEqual({ hidden: 1 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('sib-unscored-cross-feed'),
    ).toEqual({ hidden: 1 });
    expect(
      db.prepare('SELECT hidden FROM articles WHERE id = ?').get('sib-read'),
    ).toEqual({ hidden: 0 });
    expect(
      db.prepare('SELECT hidden FROM articles WHERE id = ?').get('sib-saved'),
    ).toEqual({ hidden: 0 });

    // Counterbalancing positive boosts unhide recovering siblings, update heuristic_score, without duplicate WITH recovered(...) score writes
    const preparedDuringRecovery: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      preparedDuringRecovery.push(sql);
      return origPrepare(sql);
    }) as typeof db.prepare);
    try {
      recordInteraction('sib-pos-vote', 'boost');
      insertObit('sib-pos-vote-2', { fetchedOffsetMs: 36_000, score: 0.8 });
      recordInteraction('sib-pos-vote-2', 'boost');
    } finally {
      prepareSpy.mockRestore();
    }
    expect(
      preparedDuringRecovery.some((sql) =>
        sql.includes('WITH recovered(id, heuristic_score, combined_score)'),
      ),
    ).toBe(false);

    const recoveredScored = db
      .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
      .get('sib-scored') as { hidden: number; heuristic_score: number };
    const recoveredUnscored = db
      .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
      .get('sib-unscored-cross-feed') as {
      hidden: number;
      heuristic_score: number;
    };
    expect(recoveredScored.hidden).toBe(0);
    expect(recoveredUnscored.hidden).toBe(0);
    expect(recoveredScored.heuristic_score).toBeGreaterThan(32);
    expect(recoveredUnscored.heuristic_score).toBeGreaterThan(32);
  });

  it('batches 500 reversal refreshes into one revision bump, identifies only enabled feeds, and honors wakePoller option', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getRankingFeedbackRevision, refreshRankingAfterReversal } =
      await import('./ranking-freshness');
    const { wakePoller } = await import('#lib/server/poller.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run(
      'paused-bulk-feed',
      'https://paused.example.com/bulk.xml',
      'Paused Bulk',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, read, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 50, 79, ?, ?, ?)`,
    );
    const enabledIds: string[] = [];
    const pausedIds: string[] = [];
    db.transaction(() => {
      for (let i = 0; i < 450; i += 1) {
        const id = `prof-en-${i.toString().padStart(3, '0')}`;
        enabledIds.push(id);
        insertArticle.run(
          id,
          'fresh-feed',
          `https://example.com/${id}`,
          `Compiler Profile ${i}`,
          now - i,
          now,
          now,
        );
      }
      for (let i = 0; i < 50; i += 1) {
        const id = `prof-pa-${i.toString().padStart(3, '0')}`;
        pausedIds.push(id);
        insertArticle.run(
          id,
          'paused-bulk-feed',
          `https://paused.example.com/${id}`,
          `Paused Profile ${i}`,
          now - i,
          now,
          now,
        );
      }
    })();

    vi.mocked(wakePoller).mockClear();
    const beforeRev = getRankingFeedbackRevision();
    const result = refreshRankingAfterReversal({
      articleIds: [...enabledIds, ...pausedIds],
      changedFeatureKeys: [],
      includeFeedSiblings: false,
    });

    expect(result.revision).toBe(beforeRev + 1);
    expect(getRankingFeedbackRevision()).toBe(beforeRev + 1);
    expect(result.refreshedArticleIds).toHaveLength(500);
    expect(result.enabledArticleIds).toHaveLength(450);
    expect(wakePoller).toHaveBeenCalledTimes(1);

    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM articles WHERE id LIKE 'prof-en-%' AND combined_score IS NULL AND heuristic_score = 52",
        )
        .get(),
    ).toEqual({ c: 450 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM articles WHERE id LIKE 'prof-pa-%' AND heuristic_score = 52",
        )
        .get(),
    ).toEqual({ c: 50 });

    // Deferred wakePoller option leaves waking to outer transaction caller
    vi.mocked(wakePoller).mockClear();
    const deferred = refreshRankingAfterReversal({
      articleIds: enabledIds.slice(0, 5),
      changedFeatureKeys: [],
      includeFeedSiblings: false,
      wakePoller: false,
    });
    expect(deferred.revision).toBe(result.revision + 1);
    expect(deferred.enabledArticleIds).toHaveLength(5);
    expect(wakePoller).not.toHaveBeenCalled();
  });

  it('excludes unscored candidates with active crawl or AI jobs in getFeedbackTargets and releases when AI is disabled', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { refreshRankingAfterFeedback } = await import('./ranking-freshness');
    const db = getDb();
    const now = Date.now();
    const prevSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';

    try {
      const creds = encrypt(JSON.stringify({ apiKey: 'test-ai-key' }));
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'rf-ai-cfg',
        'test-provider',
        'test-model',
        creds.encrypted,
        creds.nonce,
        now,
        now,
      );

      await article('feedback-seed');
      await article('unscored-ready', { score: null });
      await article('unscored-crawl-active', { score: null });
      await article('unscored-ai-queued', { score: null });
      await article('unscored-ai-processing', { score: null });

      const insJob = db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
         VALUES (?, ?, ?, ?, 0, 3, ?, ?)`,
      );
      insJob.run(
        'job-crawl-active',
        'article_crawl',
        'queued',
        JSON.stringify({ articleId: 'unscored-crawl-active' }),
        null,
        now,
      );
      insJob.run(
        'job-ai-queued',
        'ai_process',
        'queued',
        JSON.stringify({ articleId: 'unscored-ai-queued' }),
        null,
        now,
      );
      insJob.run(
        'job-ai-proc',
        'ai_process',
        'processing',
        JSON.stringify({ articleId: 'unscored-ai-processing' }),
        now,
        now,
      );

      const queuedIds = refreshRankingAfterFeedback({
        articleIds: ['feedback-seed'],
        type: 'thumbs_up',
      }).refreshedArticleIds;

      expect(queuedIds).toContain('unscored-ready');
      expect(queuedIds).not.toContain('unscored-crawl-active');
      expect(queuedIds).not.toContain('unscored-ai-queued');
      expect(queuedIds).not.toContain('unscored-ai-processing');

      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', 'false', ?)
         ON CONFLICT(key) DO UPDATE SET value = 'false', updated_at = excluded.updated_at`,
      ).run(now + 1);

      const releasedIds = refreshRankingAfterFeedback({
        articleIds: ['feedback-seed'],
        type: 'boost',
      }).refreshedArticleIds;

      expect(releasedIds).toContain('unscored-ai-queued');
      expect(releasedIds).toContain('unscored-ai-processing');
      expect(releasedIds).not.toContain('unscored-crawl-active');
    } finally {
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });

  it('executes global profile refresh in a single articles pass without correlated subqueries', async () => {
    await article('global-single-pass');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { refreshRankingAfterGlobalProfileMutation } =
      await import('./ranking-freshness');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at)
       VALUES ('pref-global-sp', 'topic:science', 'topic', 'positive', 0.8, 3, ?, '', ?)`,
    ).run(now, now);

    const updatePlans: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      if (/UPDATE\s+articles\b/i.test(sql)) {
        const planRows = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(
          ...(sql.includes('json_each(?)') ? ['{}'] : []),
        ) as Array<{ detail: string }>;
        updatePlans.push(...planRows.map((row) => row.detail));
      }
      return origPrepare(sql);
    }) as typeof db.prepare);

    db.exec(`
      CREATE TEMP TABLE _global_writes (writes INTEGER NOT NULL);
      INSERT INTO _global_writes VALUES (0);
      CREATE TEMP TRIGGER _count_global_writes AFTER UPDATE ON main.articles
      BEGIN
        UPDATE _global_writes SET writes = writes + 1;
      END;
    `);

    const totalArticles = (
      db.prepare('SELECT COUNT(*) AS count FROM articles').get() as {
        count: number;
      }
    ).count;

    try {
      refreshRankingAfterGlobalProfileMutation();
    } finally {
      prepareSpy.mockRestore();
      db.exec('DROP TRIGGER IF EXISTS temp._count_global_writes;');
    }

    const writes = (
      db.prepare('SELECT writes FROM _global_writes').get() as {
        writes: number;
      }
    ).writes;
    db.exec('DROP TABLE IF EXISTS temp._global_writes;');

    expect(writes).toBe(totalArticles);
    expect(
      updatePlans.filter((detail) =>
        /CORRELATED SCALAR SUBQUERY/i.test(detail),
      ),
    ).toHaveLength(0);
  });

  it('retries enrichment on fresh article edits or model changes after a terminal ready refresh failure, holds across queued retries, and recovers metadata ', async () => {
    const prevSecret = process.env.APP_SECRET;
    process.env.APP_SECRET =
      'test-secret-key-for-current-refresh-settlement-32b';

    try {
      const { getDb } = await import('#lib/server/db/index.ts');
      const { encrypt } = await import('./ai/crypto');
      const { processArticle } = await import('./ai/processor');
      const { applyArticleState } = await import('./article-state');
      const { commitFetchedFeedResult } = await import('./feed/ingester');
      const {
        enqueueAiProcess,

        refillAiBackfillWave,
        runDueJobs,
      } = await import('./feed/job-queue');

      const { GET: getAiConfig, POST: postAiConfig } =
        await import('../../routes/api/ai/config/+server');

      const db = getDb();
      const now = Date.now();
      const encrypted = encrypt(
        JSON.stringify({ apiKey: 'sk-current-refresh-gate-key' }),
      );

      db.prepare(
        `INSERT INTO provider_configs
         (id, provider_id, api_key_encrypted, api_key_nonce, model_id, custom_base_url, enabled, created_at, updated_at)
         VALUES ('cfg-refresh-gate', 'custom', ?, ?, 'gpt-4o-mini', 'https://custom-llm.example/v1', 1, ?, ?)`,
      ).run(encrypted.encrypted, encrypted.nonce, now - 20_000, now - 20_000);
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', 'true', ?)
         ON CONFLICT(key) DO UPDATE SET value = 'true', updated_at = excluded.updated_at`,
      ).run(now - 20_000);

      // --- Part 1: Fresh article edit after a terminal ready refresh failure ---
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, read, saved, hidden, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES ('art-ready-edit', 'fresh-feed', 'guid-ready-edit', 'https://example.com/ready-edit', 'Compiler Optimization Report', 'Initial compiler summary.', '<p>Initial compiler optimization body v1 with detailed benchmark analysis.</p>', 0, 0, 0, 50, NULL, ?, ?, ?)`,
      ).run(now - 15_000, now - 15_000, now - 15_000);

      let aiMode:
        | 'initial'
        | 'fail_permanent'
        | 'fail_transient_once'
        | 'recover_edit'
        | 'fail_truncation_model_a'
        | 'recover_model_b' = 'initial';
      let transientAttemptsRemaining = 0;

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/chat/completions')) {
          const buildValidAnalysis = (summaryText: string) =>
            JSON.stringify({
              summary: summaryText,
              topics: ['compilers'],
              entities: ['LLVM'],
              contentType: 'analysis',
              relevanceScore: 0.9,
              noveltyScore: 0.85,
              qualityScore: 0.92,
              likelyUserInterest: 'high',
              signals: ['technical_depth'],
              explanation: 'Detailed technical benchmark analysis.',
            });
          if (aiMode === 'initial') {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    finish_reason: 'stop',
                    message: {
                      content: buildValidAnalysis('Initial AI summary v1'),
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (aiMode === 'fail_permanent') {
            return new Response(
              JSON.stringify({
                error: { message: 'HTTP 422 schema validation failure on v2' },
              }),
              { status: 422, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (aiMode === 'fail_truncation_model_a') {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    finish_reason: 'length',
                    message: {
                      content: '{"summary":"Truncated mid-JSON',
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (transientAttemptsRemaining > 0) {
            transientAttemptsRemaining -= 1;
            return new Response(
              JSON.stringify({
                error: { message: 'HTTP 503 temporary upstream overload' },
              }),
              { status: 503, headers: { 'Content-Type': 'application/json' } },
            );
          }
          const recoveredSummary =
            aiMode === 'recover_edit'
              ? 'Recovered AI summary v3 after fresh edit'
              : 'Recovered AI summary under gpt-4.1';
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: buildValidAnalysis(recoveredSummary),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        throw new Error('Unexpected request');
      });

      // Step 1a: Initial enrichment succeeds -> status='ready', snapshot recorded
      await processArticle('art-ready-edit');
      expect(
        db
          .prepare(
            "SELECT analysis_status, summary, analysis_error, processed_at IS NOT NULL AS settled FROM article_ai_metadata WHERE article_id = 'art-ready-edit'",
          )
          .get(),
      ).toEqual({
        analysis_status: 'ready',
        summary: 'Initial AI summary v1',
        analysis_error: '',
        settled: 1,
      });

      // Step 1b: First content upgrade triggers a refresh that fails terminally
      aiMode = 'fail_permanent';
      commitFetchedFeedResult({
        feedId: 'fresh-feed',
        now: now - 10_000,
        fetchResult: {
          success: true,
          items: [
            {
              guid: 'guid-ready-edit',
              url: 'https://example.com/ready-edit',
              title: 'Compiler Optimization Report',
              categories: [],
              summary: 'Expanded compiler summary v2.',
              content:
                '<p>Expanded compiler optimization body v2 with new register allocation benchmarks that trigger a refresh.</p>',
              bodyOrigin: 'full',
            },
          ],
        },
      });
      await runDueJobs({
        now: now - 9_000,
        maxJobs: 5,
        types: ['ai_process'],
      });

      // Current v2 refresh settled terminally: last-good summary preserved
      const failedV2Meta = db
        .prepare(
          "SELECT analysis_status, summary, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-ready-edit'",
        )
        .get() as {
        analysis_status: string;
        summary: string;
        analysis_error: string;
        processed_at: number | null;
      };
      expect(failedV2Meta.analysis_status).toBe('ready');
      expect(failedV2Meta.summary).toBe('Initial AI summary v1');
      expect(failedV2Meta.processed_at).toBeNull();
      expect(failedV2Meta.analysis_error).toContain('422');

      // Non-content state change (save/unsave bumping updated_at) preserves terminal settlement
      applyArticleState({
        articleIds: ['art-ready-edit'],
        action: 'save',
        idempotencyKey: 'save-settled-ready-v2',
      });

      expect(refillAiBackfillWave({ now: now - 8_000 })).toBe(0);

      // Step 1c: Clearing analysis_error alone immediately un-settles terminal failure despite historical failed job
      db.prepare(
        "UPDATE article_ai_metadata SET analysis_error = '' WHERE article_id = 'art-ready-edit'",
      ).run();

      // Restore analysis_error to also prove prompt divergence alone un-settles terminal failure BEFORE analysis_error is cleared!
      db.prepare(
        "UPDATE article_ai_metadata SET analysis_error = ? WHERE article_id = 'art-ready-edit'",
      ).run(failedV2Meta.analysis_error);

      // Step 1d: Fresh article edit (v3) BEFORE analysis_error is cleared or any new job is queued
      db.prepare(
        `UPDATE articles
         SET content = '<p>Freshly edited compiler report v3 adding SIMD vectorization results and corrected latency tables.</p>',

             combined_score = NULL,
             updated_at = ?
         WHERE id = 'art-ready-edit'`,
      ).run(now - 5_000);

      // Historical v2 failed job in jobs must NOT classify the v3 article input as terminal!

      // Backfill immediately queues the v3 refresh (bypassing v2's failure cooldown) and clears analysis_error
      aiMode = 'recover_edit';
      transientAttemptsRemaining = 1;
      expect(refillAiBackfillWave({ now: now - 4_500 })).toBe(1);
      expect(
        db
          .prepare(
            "SELECT analysis_error FROM article_ai_metadata WHERE article_id = 'art-ready-edit'",
          )
          .pluck()
          .get(),
      ).toBe('');

      // First attempt hits transient 503 -> job stays queued for retry

      await runDueJobs({
        now: now - 4_000,
        maxJobs: 5,
        types: ['ai_process'],
      });
      const retryingJob = db
        .prepare(
          "SELECT status, attempts, scheduled_at FROM jobs WHERE type = 'ai_process' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'art-ready-edit'",
        )
        .get() as { status: string; attempts: number; scheduled_at: number };
      expect(retryingJob.status).toBe('queued');
      expect(retryingJob.attempts).toBe(1);

      await runDueJobs({
        now: retryingJob.scheduled_at + 100,
        maxJobs: 5,
        types: ['ai_process'],
      });
      expect(
        db
          .prepare(
            "SELECT analysis_status, summary, analysis_error, processed_at IS NOT NULL AS settled FROM article_ai_metadata WHERE article_id = 'art-ready-edit'",
          )
          .get(),
      ).toEqual({
        analysis_status: 'ready',
        summary: 'Recovered AI summary v3 after fresh edit',
        analysis_error: '',
        settled: 1,
      });

      expect(
        db
          .prepare(
            'SELECT summary FROM article_ai_metadata WHERE article_id = ?',
          )
          .pluck()
          .get('art-ready-edit'),
      ).toContain('Recovered AI summary v3 after fresh edit');

      // --- Part 2: Model change after a terminal ready refresh failure (including truncation) ---
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, read, saved, hidden, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES ('art-ready-model', 'fresh-feed', 'guid-ready-model', 'https://example.com/ready-model', 'Distributed Consensus Deep Dive', 'Initial consensus summary.', '<p>Initial consensus body v1 analyzed cleanly by gpt-4o-mini.</p>', 0, 0, 0, 50, NULL, ?, ?, ?)`,
      ).run(now, now, now);

      aiMode = 'initial';
      transientAttemptsRemaining = 0;
      await processArticle('art-ready-model');

      // Upgrade body and fail terminally with truncation under Model A (gpt-4o-mini)
      aiMode = 'fail_truncation_model_a';
      db.prepare(
        `UPDATE articles
         SET content = '<p>Substantially longer consensus proof body v2 that truncates under gpt-4o-mini output limits.</p>',

             updated_at = ?
         WHERE id = 'art-ready-model'`,
      ).run(now + 1_000);
      db.prepare(
        "UPDATE article_ai_metadata SET processed_at = NULL, analysis_error = '' WHERE article_id = 'art-ready-model'",
      ).run();
      enqueueAiProcess('art-ready-model', {
        feedId: 'fresh-feed',
        now: now + 1_000,
      });
      await runDueJobs({
        now: now + 2_000,
        maxJobs: 5,
        types: ['ai_process'],
      });

      // Under Model A, terminal truncation settles the refresh

      expect(refillAiBackfillWave({ now: now + 2_500 })).toBe(0);
      const statusBeforeModelSwitch = (await (
        await getAiConfig({ locals: { sessionId: 'test-sess' } } as never)
      ).json()) as {
        analysisCounts: { ready: number; pending: number; failed: number };
      };
      expect(statusBeforeModelSwitch.analysisCounts.failed).toBe(1);

      // Directly switch active model scope in DB BEFORE clearing analysis_error or queueing jobs:
      // historical Model A failed job must no longer classify Model B's refresh as terminal!
      db.prepare(
        "UPDATE provider_configs SET model_id = 'gpt-4.1-mini', updated_at = ? WHERE id = 'cfg-refresh-gate'",
      ).run(now + 3_000);

      // Now switch to gpt-4.1 via POST /api/ai/config, exercise queued retry, and recover metadata
      aiMode = 'recover_model_b';
      transientAttemptsRemaining = 1;
      const saveModelRes = await postAiConfig({
        locals: { sessionId: 'test-sess' },
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'custom',
            modelId: 'gpt-4.1',
            customBaseUrl: 'https://custom-llm.example/v1',
            config: { apiKey: 'sk-current-refresh-gate-key' },
          }),
        }),
      } as never);
      expect(saveModelRes.status).toBe(200);

      // Queued refresh under gpt-4.1 retries after transient retry

      await runDueJobs({
        now: Date.now() + 5_000,
        maxJobs: 5,
        types: ['ai_process'],
      });
      const modelRetryJob = db
        .prepare(
          "SELECT status, attempts, scheduled_at FROM jobs WHERE type = 'ai_process' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'art-ready-model'",
        )
        .get() as { status: string; attempts: number; scheduled_at: number };
      expect(modelRetryJob.status).toBe('queued');
      expect(modelRetryJob.attempts).toBe(1);

      // Second attempt under gpt-4.1 succeeds -> metadata updates

      await runDueJobs({
        now: modelRetryJob.scheduled_at + 100,
        maxJobs: 10,
        types: ['ai_process'],
      });
      expect(
        db
          .prepare(
            "SELECT analysis_status, summary, model_id, analysis_error, processed_at IS NOT NULL AS settled FROM article_ai_metadata WHERE article_id = 'art-ready-model'",
          )
          .get(),
      ).toEqual({
        analysis_status: 'ready',
        summary: 'Recovered AI summary under gpt-4.1',
        model_id: 'gpt-4.1',
        analysis_error: '',
        settled: 1,
      });

      expect(
        db
          .prepare(
            'SELECT summary FROM article_ai_metadata WHERE article_id = ?',
          )
          .pluck()
          .get('art-ready-model'),
      ).toContain('Recovered AI summary under gpt-4.1');

      const statusAfterRecovery = (await (
        await getAiConfig({ locals: { sessionId: 'test-sess' } } as never)
      ).json()) as {
        analysisCounts: { ready: number; pending: number; failed: number };
      };
      expect(statusAfterRecovery.analysisCounts.failed).toBe(0);
      expect(statusAfterRecovery.analysisCounts.ready).toBeGreaterThanOrEqual(
        2,
      );
    } finally {
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });

  it('captures pre-call request identity so in-flight article edits, model switches, and identity-unavailable failures never terminally settle replacement refreshes', async () => {
    const prevSecret = process.env.APP_SECRET;
    process.env.APP_SECRET =
      'in-flight-request-identity-regression-secret-0123456789';
    try {
      const { getDb } = await import('#lib/server/db/index.ts');
      const { encrypt } = await import('./ai/crypto');
      const { hashPromptEquivalenceInput } = await import('./ai/prompts');
      const { processArticle } = await import('./ai/processor');
      const { commitFetchedFeedResult } = await import('./feed/ingester');
      const {
        sqlAiFailedJobMatchesCurrentRefresh,
        sqlArticleReadyRefreshTerminallyFailed,
        sqlHasPermanentTruncationFailure,
      } = await import('./feed/enrichment-sql');
      const {
        enqueueAiProcess,

        getProviderCooldown,

        recoverAbandonedJobs,
        refillAiBackfillWave,
        runDueJobs,
      } = await import('./feed/job-queue');

      const { GET: getAiConfig, POST: postAiConfig } =
        await import('../../routes/api/ai/config/+server');

      const db = getDb();
      const now = Date.now();
      const encrypted = encrypt(
        JSON.stringify({ apiKey: 'sk-inflight-request-identity-key' }),
      );

      db.prepare(
        `INSERT INTO provider_configs
         (id, provider_id, api_key_encrypted, api_key_nonce, model_id, custom_base_url, enabled, created_at, updated_at)
         VALUES ('cfg-inflight-gate', 'custom', ?, ?, 'gpt-4o-mini', 'https://custom-llm.example/v1', 1, ?, ?)`,
      ).run(encrypted.encrypted, encrypted.nonce, now - 30_000, now - 30_000);
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', 'true', ?)
         ON CONFLICT(key) DO UPDATE SET value = 'true', updated_at = excluded.updated_at`,
      ).run(now - 30_000);

      const createBarrier = <T>() => {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((res) => {
          resolve = res;
        });
        return { promise, resolve };
      };

      const buildChatCompletionResponse = (summaryText: string) =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    summary: summaryText,
                    topics: ['storage'],
                    entities: ['SQLite'],
                    contentType: 'analysis',
                    relevanceScore: 0.91,
                    noveltyScore: 0.87,
                    qualityScore: 0.93,
                    likelyUserInterest: 'high',
                    signals: ['technical_depth'],
                    explanation: 'Deterministic storage benchmark.',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );

      let nextAiHandler: (bodyText: string) => Promise<Response> = async () =>
        buildChatCompletionResponse('Initial AI summary v1');

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const bodyText = typeof init?.body === 'string' ? init.body : '';
        if (url.includes('/chat/completions')) {
          return nextAiHandler(bodyText);
        }
        throw new Error('Unexpected request');
      });

      const insertFutureAiSentinel = () => {
        db.prepare(
          `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
           VALUES ('job-ai-idle-sentinel', 'ai_process', 'queued', '{"articleId":"sentinel-hold"}', 0, 3, ?, ?)`,
        ).run(now + 3_600_000, now);
      };
      const removeFutureAiSentinel = () => {
        db.prepare("DELETE FROM jobs WHERE id = 'job-ai-idle-sentinel'").run();
      };

      // --- Scenario 1: In-flight article edit (v2 -> v3) followed by terminal truncation failure ---
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, read, saved, hidden, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES ('art-inflight-edit', 'fresh-feed', 'guid-inflight-edit', 'https://example.com/inflight-edit', 'B-Tree Page Split Analysis', 'Initial B-tree summary v1.', '<p>Initial B-tree page split benchmark body v1.</p>', 0, 0, 0, 50, NULL, ?, ?, ?)`,
      ).run(now - 25_000, now - 25_000, now - 25_000);

      await processArticle('art-inflight-edit');

      const v2Content =
        '<p>Expanded B-tree benchmark v2 with overflow page latency measurements that trigger a ready refresh.</p>';
      const v3Content =
        '<p>Corrected B-tree benchmark v3 with WAL checkpoint contention tables arriving while v2 is in flight.</p>';
      commitFetchedFeedResult({
        feedId: 'fresh-feed',
        now: now - 20_000,
        fetchResult: {
          success: true,
          items: [
            {
              guid: 'guid-inflight-edit',
              url: 'https://example.com/inflight-edit',
              title: 'B-Tree Page Split Analysis',
              categories: [],
              summary: 'Expanded B-tree summary v2.',
              content: v2Content,
              bodyOrigin: 'full',
            },
          ],
        },
      });
      const v2PromptHash = hashPromptEquivalenceInput(
        db
          .prepare(
            "SELECT title, author, categories, summary, content FROM articles WHERE id = 'art-inflight-edit'",
          )
          .get() as {
          title: string;
          author: string | null;
          categories: string | null;
          summary: string | null;
          content: string | null;
        },
      );

      insertFutureAiSentinel();
      const editRequestStarted = createBarrier<string>();
      const editReleaseResponse = createBarrier<Response>();
      nextAiHandler = async (reqBody) => {
        editRequestStarted.resolve(reqBody);
        return editReleaseResponse.promise;
      };

      const editWorkerPromise = runDueJobs({
        now: now - 19_000,
        maxJobs: 1,
        types: ['ai_process'],
      });
      const sentV2Body = await editRequestStarted.promise;
      expect(sentV2Body).toContain('overflow page latency measurements');

      // Mutate article to v3 while the v2 provider call is in flight
      commitFetchedFeedResult({
        feedId: 'fresh-feed',
        now: now - 18_500,
        fetchResult: {
          success: true,
          items: [
            {
              guid: 'guid-inflight-edit',
              url: 'https://example.com/inflight-edit',
              title: 'B-Tree Page Split Analysis',
              categories: [],
              summary: 'Corrected B-tree summary v3.',
              content: v3Content,
              bodyOrigin: 'full',
            },
          ],
        },
      });

      const v3PromptHash = hashPromptEquivalenceInput(
        db
          .prepare(
            "SELECT title, author, categories, summary, content FROM articles WHERE id = 'art-inflight-edit'",
          )
          .get() as {
          title: string;
          author: string | null;
          categories: string | null;
          summary: string | null;
          content: string | null;
        },
      );
      expect(v3PromptHash).not.toBe(v2PromptHash);

      // Fail the in-flight v2 request terminally with truncation
      editReleaseResponse.resolve(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'length',
                message: { content: '{"summary":"Truncated v2 output' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await editWorkerPromise;

      const failedEditJob = db
        .prepare(
          "SELECT status, result FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-inflight-edit'",
        )
        .get() as { status: string; result: string };
      expect(failedEditJob.status).toBe('failed');
      const failedEditResult = JSON.parse(failedEditJob.result) as Record<
        string,
        unknown
      >;
      expect(failedEditResult).toMatchObject({
        requestIdentity: true,
        promptHash: v2PromptHash,
        modelScope: 'custom\ngpt-4o-mini\nhttps://custom-llm.example/v1',
        permanent: true,
        truncation: true,
      });

      const metaAfterInflightEditFail = db
        .prepare(
          "SELECT analysis_status, summary, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-inflight-edit'",
        )
        .get() as {
        analysis_status: string;
        summary: string;
        analysis_error: string;
        processed_at: number | null;
      };
      expect(metaAfterInflightEditFail).toEqual({
        analysis_status: 'ready',
        summary: 'Initial AI summary v1',
        analysis_error: '',
        processed_at: null,
      });
      expect(
        db
          .prepare(
            `SELECT ${sqlArticleReadyRefreshTerminallyFailed('a', 'am', '+a.id')} AS settled,
                    ${sqlHasPermanentTruncationFailure('a', 'am')} AS truncated
             FROM articles a
             JOIN article_ai_metadata am ON am.article_id = a.id
             WHERE a.id = 'art-inflight-edit'`,
          )
          .get(),
      ).toEqual({ settled: 0, truncated: 0 });

      removeFutureAiSentinel();
      const statusAfterInflightEditFail = (await (
        await getAiConfig({ locals: { sessionId: 'test-sess' } } as never)
      ).json()) as {
        analysisCounts: { failed: number };
        aiJobCounts: { failed: number };
        recentFailures: unknown[];
      };
      expect(statusAfterInflightEditFail.analysisCounts.failed).toBe(0);
      expect(statusAfterInflightEditFail.aiJobCounts.failed).toBe(0);
      expect(statusAfterInflightEditFail.recentFailures).toHaveLength(0);

      // Automatic backfill queues v3, retries after a transient 503, then recovers metadata
      expect(refillAiBackfillWave({ now: now - 17_500 })).toBe(1);
      let editRetryRemaining = 1;
      nextAiHandler = async () => {
        if (editRetryRemaining > 0) {
          editRetryRemaining -= 1;
          return new Response(
            JSON.stringify({ error: { message: 'HTTP 503 transient retry' } }),
            { status: 503, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return buildChatCompletionResponse(
          'Recovered AI summary v3 after in-flight edit',
        );
      };
      await runDueJobs({
        now: now - 17_000,
        maxJobs: 5,
        types: ['ai_process'],
      });
      const queuedEditRetry = db
        .prepare(
          "SELECT status, attempts, scheduled_at FROM jobs WHERE type = 'ai_process' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'art-inflight-edit'",
        )
        .get() as { status: string; attempts: number; scheduled_at: number };
      expect(queuedEditRetry.status).toBe('queued');
      expect(queuedEditRetry.attempts).toBe(1);

      await runDueJobs({
        now: queuedEditRetry.scheduled_at + 100,
        maxJobs: 5,
        types: ['ai_process'],
      });
      expect(
        db
          .prepare(
            "SELECT analysis_status, summary, analysis_error, processed_at IS NOT NULL AS settled FROM article_ai_metadata WHERE article_id = 'art-inflight-edit'",
          )
          .get(),
      ).toEqual({
        analysis_status: 'ready',
        summary: 'Recovered AI summary v3 after in-flight edit',
        analysis_error: '',
        settled: 1,
      });

      expect(
        db
          .prepare(
            'SELECT summary FROM article_ai_metadata WHERE article_id = ?',
          )
          .pluck()
          .get('art-inflight-edit'),
      ).toContain('Recovered AI summary v3 after in-flight edit');

      // --- Scenario 2: In-flight model switch (gpt-4o-mini -> gpt-4.1) followed by terminal HTTP 400 ---
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, read, saved, hidden, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES ('art-inflight-model', 'fresh-feed', 'guid-inflight-model', 'https://example.com/inflight-model', 'Raft Lease Read Optimization', 'Initial Raft summary.', '<p>Initial Raft lease read analysis v1.</p>', 0, 0, 0, 50, NULL, ?, ?, ?)`,
      ).run(now - 10_000, now - 10_000, now - 10_000);
      nextAiHandler = async () =>
        buildChatCompletionResponse('Initial Raft summary under gpt-4o-mini');
      await processArticle('art-inflight-model');

      db.prepare(
        `UPDATE articles
         SET content = '<p>Expanded Raft linearizability proof v2 requiring model refresh.</p>',

             updated_at = ?
         WHERE id = 'art-inflight-model'`,
      ).run(now - 9_000);
      db.prepare(
        "UPDATE article_ai_metadata SET processed_at = NULL, analysis_error = '' WHERE article_id = 'art-inflight-model'",
      ).run();
      enqueueAiProcess('art-inflight-model', {
        feedId: 'fresh-feed',
        now: now - 9_000,
      });

      insertFutureAiSentinel();

      const modelRequestStarted = createBarrier<string>();
      const modelReleaseResponse = createBarrier<Response>();
      nextAiHandler = async (reqBody) => {
        modelRequestStarted.resolve(reqBody);
        return modelReleaseResponse.promise;
      };

      const modelWorkerPromise = runDueJobs({
        now: now - 8_500,
        maxJobs: 1,
        types: ['ai_process'],
      });
      const sentModelABody = await modelRequestStarted.promise;
      expect(sentModelABody).toContain('"model":"gpt-4o-mini"');

      // Switch active model to gpt-4.1 while gpt-4o-mini request is in flight
      db.prepare(
        "UPDATE provider_configs SET model_id = 'gpt-4.1', updated_at = ? WHERE id = 'cfg-inflight-gate'",
      ).run(now - 8_200);

      // Fail in-flight gpt-4o-mini request with terminal HTTP 400
      modelReleaseResponse.resolve(
        new Response(
          JSON.stringify({
            error: { message: 'HTTP 400 unsupported schema on gpt-4o-mini' },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await modelWorkerPromise;

      const failedModelJob = db
        .prepare(
          "SELECT status, result FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-inflight-model'",
        )
        .get() as { status: string; result: string };
      expect(failedModelJob.status).toBe('failed');
      expect(JSON.parse(failedModelJob.result)).toMatchObject({
        requestIdentity: true,
        modelScope: 'custom\ngpt-4o-mini\nhttps://custom-llm.example/v1',
        permanent: true,
      });
      expect(getProviderCooldown('ai_process')).toBe(0);
      expect(
        db
          .prepare(
            "SELECT analysis_status, summary, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-inflight-model'",
          )
          .get(),
      ).toEqual({
        analysis_status: 'ready',
        summary: 'Initial Raft summary under gpt-4o-mini',
        analysis_error: '',
        processed_at: null,
      });

      removeFutureAiSentinel();
      const statusAfterInflightModelFail = (await (
        await getAiConfig({ locals: { sessionId: 'test-sess' } } as never)
      ).json()) as {
        analysisCounts: { failed: number };
        aiJobCounts: { failed: number };
        recentFailures: unknown[];
      };
      expect(statusAfterInflightModelFail.analysisCounts.failed).toBe(0);
      expect(statusAfterInflightModelFail.aiJobCounts.failed).toBe(0);
      expect(statusAfterInflightModelFail.recentFailures).toHaveLength(0);

      // Replacement refresh runs under gpt-4.1, holds across retry, and updates metadata
      expect(refillAiBackfillWave({ now: now - 7_500 })).toBe(1);
      let modelRetryRemaining = 1;
      nextAiHandler = async () => {
        if (modelRetryRemaining > 0) {
          modelRetryRemaining -= 1;
          return new Response(
            JSON.stringify({ error: { message: 'HTTP 503 transient retry' } }),
            { status: 503, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return buildChatCompletionResponse(
          'Recovered Raft summary under gpt-4.1',
        );
      };
      await runDueJobs({
        now: now - 7_000,
        maxJobs: 5,
        types: ['ai_process'],
      });
      const queuedModelRetry = db
        .prepare(
          "SELECT status, attempts, scheduled_at FROM jobs WHERE type = 'ai_process' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'art-inflight-model'",
        )
        .get() as { status: string; attempts: number; scheduled_at: number };
      expect(queuedModelRetry.status).toBe('queued');
      expect(queuedModelRetry.attempts).toBe(1);

      await runDueJobs({
        now: queuedModelRetry.scheduled_at + 100,
        maxJobs: 5,
        types: ['ai_process'],
      });
      expect(
        db
          .prepare(
            "SELECT analysis_status, summary, model_id, analysis_error, processed_at IS NOT NULL AS settled FROM article_ai_metadata WHERE article_id = 'art-inflight-model'",
          )
          .get(),
      ).toEqual({
        analysis_status: 'ready',
        summary: 'Recovered Raft summary under gpt-4.1',
        model_id: 'gpt-4.1',
        analysis_error: '',
        settled: 1,
      });

      expect(
        db
          .prepare(
            'SELECT summary FROM article_ai_metadata WHERE article_id = ?',
          )
          .pluck()
          .get('art-inflight-model'),
      ).toContain('Recovered Raft summary under gpt-4.1');

      // --- Scenario 3: In-flight POST /api/ai/config model switch followed by terminal HTTP 400 ---
      const postSwitchStart = queuedModelRetry.scheduled_at + 30_000;
      db.prepare(
        `UPDATE articles
         SET content = '<p>Third Raft quorum proof v3 tested across POST /api/ai/config in-flight switch.</p>',

             updated_at = ?
         WHERE id = 'art-inflight-model'`,
      ).run(postSwitchStart);
      db.prepare(
        "UPDATE article_ai_metadata SET processed_at = NULL, analysis_error = '' WHERE article_id = 'art-inflight-model'",
      ).run();
      enqueueAiProcess('art-inflight-model', {
        feedId: 'fresh-feed',
        now: postSwitchStart,
      });

      const apiSwitchStarted = createBarrier<string>();
      const apiSwitchRelease = createBarrier<Response>();
      nextAiHandler = async (reqBody) => {
        apiSwitchStarted.resolve(reqBody);
        return apiSwitchRelease.promise;
      };
      const apiSwitchWorker = runDueJobs({
        now: postSwitchStart + 500,
        maxJobs: 1,
        types: ['ai_process'],
      });
      await apiSwitchStarted.promise;

      const saveRes = await postAiConfig({
        locals: { sessionId: 'test-sess' },
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'custom',
            modelId: 'gpt-4.1-mini',
            customBaseUrl: 'https://custom-llm.example/v1',
            config: { apiKey: 'sk-inflight-request-identity-key' },
          }),
        }),
      } as never);
      expect(saveRes.status).toBe(200);

      apiSwitchRelease.resolve(
        new Response(
          JSON.stringify({ error: { message: 'HTTP 400 old model failure' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await apiSwitchWorker;

      expect(getProviderCooldown('ai_process')).toBe(0);
      expect(
        db
          .prepare(
            "SELECT status, attempts FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-inflight-model' ORDER BY rowid DESC LIMIT 1",
          )
          .get(),
      ).toEqual({ status: 'queued', attempts: 0 });

      nextAiHandler = async () =>
        buildChatCompletionResponse(
          'Recovered Raft summary under gpt-4.1-mini',
        );

      await runDueJobs({
        now: Date.now() + 60_000,
        maxJobs: 5,
        types: ['ai_process'],
      });
      expect(
        db
          .prepare(
            "SELECT model_id, summary, analysis_error, processed_at IS NOT NULL AS settled FROM article_ai_metadata WHERE article_id = 'art-inflight-model'",
          )
          .get(),
      ).toEqual({
        model_id: 'gpt-4.1-mini',
        summary: 'Recovered Raft summary under gpt-4.1-mini',
        analysis_error: '',
        settled: 1,
      });

      // --- Scenario 4: Failure settlement when request identity is unavailable (lease expiry on 3rd attempt) ---
      const expiryBase = Date.now() + 120_000;
      db.prepare(
        `UPDATE articles
         SET content = '<p>Fourth B-tree revision v4 entering lease-expired attempt.</p>',

             updated_at = ?
         WHERE id = 'art-inflight-edit'`,
      ).run(expiryBase);
      db.prepare(
        "UPDATE article_ai_metadata SET processed_at = NULL, analysis_error = '' WHERE article_id = 'art-inflight-edit'",
      ).run();
      db.prepare(
        "DELETE FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-inflight-edit'",
      ).run();
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
         VALUES ('job-expired-ready-refresh', 'ai_process', 'processing', '{"articleId":"art-inflight-edit","feedId":"fresh-feed"}', 3, 3, ?, ?)`,
      ).run(expiryBase, expiryBase);

      // Edit to v5 before the abandoned 3-of-3 job is recovered so updated_at < completed_at
      db.prepare(
        `UPDATE articles
         SET content = '<p>Fifth B-tree revision v5 edited before lease recovery settles the lost worker.</p>',
             updated_at = ?
         WHERE id = 'art-inflight-edit'`,
      ).run(expiryBase + 10_000);

      recoverAbandonedJobs(expiryBase + 600_000);

      const expiredJob = db
        .prepare(
          "SELECT status, result FROM jobs WHERE id = 'job-expired-ready-refresh'",
        )
        .get() as { status: string; result: string };
      expect(expiredJob.status).toBe('failed');
      const expiredResult = JSON.parse(expiredJob.result) as Record<
        string,
        unknown
      >;
      expect(expiredResult.identityUnavailable).toBe(true);
      expect(expiredResult.promptHash).toBeUndefined();
      expect(expiredResult.modelScope).toBeUndefined();

      expect(
        db
          .prepare(
            "SELECT analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-inflight-edit'",
          )
          .get(),
      ).toEqual({ analysis_error: '', processed_at: null });
      expect(
        db
          .prepare(
            `SELECT ${sqlAiFailedJobMatchesCurrentRefresh('j', 'a', '+a.id')} AS matches
             FROM jobs j
             JOIN articles a ON a.id = 'art-inflight-edit'
             WHERE j.id = 'job-expired-ready-refresh'`,
          )
          .get(),
      ).toEqual({ matches: 0 });

      const statusAfterExpired = (await (
        await getAiConfig({ locals: { sessionId: 'test-sess' } } as never)
      ).json()) as {
        analysisCounts: { failed: number };
        aiJobCounts: { failed: number };
      };
      expect(statusAfterExpired.analysisCounts.failed).toBe(0);
      expect(statusAfterExpired.aiJobCounts.failed).toBe(0);

      nextAiHandler = async () =>
        buildChatCompletionResponse(
          'Recovered B-tree summary v5 after lease expiry',
        );
      expect(refillAiBackfillWave({ now: expiryBase + 601_000 })).toBe(1);
      await runDueJobs({
        now: expiryBase + 602_000,
        maxJobs: 5,
        types: ['ai_process'],
      });
      expect(
        db
          .prepare(
            "SELECT summary, analysis_error, processed_at IS NOT NULL AS settled FROM article_ai_metadata WHERE article_id = 'art-inflight-edit'",
          )
          .get(),
      ).toEqual({
        summary: 'Recovered B-tree summary v5 after lease expiry',
        analysis_error: '',
        settled: 1,
      });
    } finally {
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });

  it('persists requestIdentity before LLM calls so lease-expired ai_process jobs settle accurately for unchanged articles, re-run on in-flight edits, and enforce cooldown + aiBackfillRecovery cap + config visibility for pre-identity expirations', async () => {
    const prevSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-secret-key-for-persisted-identity-32chars!!';
    try {
      const { getDb } = await import('./db');
      const { encrypt } = await import('./ai/crypto');
      const { processArticle } = await import('./ai/processor');
      const {
        enqueueAiBackfill,

        recoverAbandonedJobs,
        refillAiBackfillWave,
        runDueJobs,
      } = await import('./feed/job-queue');
      const { sqlAiFailedJobMatchesCurrentRefresh } =
        await import('./feed/enrichment-sql');
      const { GET: getAiConfig } =
        await import('../../routes/api/ai/config/+server');

      const db = getDb();
      const baseNow = Date.now();
      const encrypted = encrypt(
        JSON.stringify({ apiKey: 'sk-persisted-identity-test-key' }),
      );

      db.prepare(
        `INSERT INTO provider_configs
         (id, provider_id, api_key_encrypted, api_key_nonce, model_id, custom_base_url, enabled, created_at, updated_at)
         VALUES ('cfg-persist-id', 'custom', ?, ?, 'gpt-4o-mini', 'https://custom-llm.example/v1', 1, ?, ?)`,
      ).run(
        encrypted.encrypted,
        encrypted.nonce,
        baseNow - 60_000,
        baseNow - 60_000,
      );
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', 'true', ?)
         ON CONFLICT(key) DO UPDATE SET value = 'true', updated_at = excluded.updated_at`,
      ).run(baseNow - 60_000);

      const createBarrier = <T>() => {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((res) => {
          resolve = res;
        });
        return { promise, resolve };
      };

      const buildChatCompletionResponse = (summaryText: string) =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    summary: summaryText,
                    topics: ['databases'],
                    entities: ['SQLite'],
                    contentType: 'analysis',
                    relevanceScore: 0.9,
                    noveltyScore: 0.85,
                    qualityScore: 0.92,
                    likelyUserInterest: 'high',
                    signals: ['technical_depth'],
                    explanation: 'Deterministic test analysis.',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );

      let nextAiHandler: () => Promise<Response> = async () =>
        buildChatCompletionResponse('Initial ready summary v1');

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/chat/completions')) {
          return nextAiHandler();
        }
        return new Response(
          JSON.stringify({ answers: { would_open: { noul: 0.91 } } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      // --- AC1: Unchanged ready article expires on final attempt AFTER persisting requestIdentity ---
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, read, saved, hidden, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES ('art-unchanged-expiry', 'fresh-feed', 'guid-unchanged-expiry', 'https://example.com/unchanged-expiry', 'Unchanged Expiry Article', 'Summary', '<p>Initial body v1 for unchanged expiry.</p>', 0, 0, 0, 70, 75, ?, ?, ?)`,
      ).run(baseNow - 50_000, baseNow - 50_000, baseNow - 50_000);
      await processArticle('art-unchanged-expiry');

      // Update content to v2 and mark ready row stale (refresh needed)
      db.prepare(
        `UPDATE articles
         SET content = '<p>Updated body v2 entering hung final attempt.</p>',
             updated_at = ?
         WHERE id = 'art-unchanged-expiry'`,
      ).run(baseNow - 10_000);
      db.prepare(
        "UPDATE article_ai_metadata SET processed_at = NULL, analysis_error = '' WHERE article_id = 'art-unchanged-expiry'",
      ).run();
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('job-unchanged-final', 'ai_process', 'queued', '{"articleId":"art-unchanged-expiry","feedId":"fresh-feed"}', 2, 3, ?, ?)`,
      ).run(baseNow, baseNow);

      const enteredLlm1 = createBarrier<void>();
      let rejectLlm1!: (reason: Error) => void;
      const releaseLlm1 = new Promise<Response>((_, reject) => {
        rejectLlm1 = reject;
      });
      nextAiHandler = async () => {
        enteredLlm1.resolve();
        return releaseLlm1;
      };

      const runPromise1 = runDueJobs({
        now: baseNow,
        maxJobs: 1,
        types: ['ai_process'],
      });
      await enteredLlm1.promise;

      // Verify requestIdentity and secretFingerprint were persisted onto the processing row before LLM returned
      const inFlightRow1 = db
        .prepare(
          "SELECT status, result FROM jobs WHERE id = 'job-unchanged-final'",
        )
        .get() as { status: string; result: string | null };
      expect(inFlightRow1.status).toBe('processing');
      const inFlightResult1 = JSON.parse(inFlightRow1.result ?? '{}') as Record<
        string,
        unknown
      >;
      expect(inFlightResult1.requestIdentity).toBe(true);
      expect(typeof inFlightResult1.promptHash).toBe('string');
      expect((inFlightResult1.promptHash as string).length).toBeGreaterThan(0);
      expect(typeof inFlightResult1.modelScope).toBe('string');
      expect(typeof inFlightResult1.secretFingerprint).toBe('string');

      // Expire lease on the unchanged article
      recoverAbandonedJobs(baseNow + 600_000);

      const settledJob1 = db
        .prepare(
          "SELECT status, result FROM jobs WHERE id = 'job-unchanged-final'",
        )
        .get() as { status: string; result: string };
      expect(settledJob1.status).toBe('failed');
      const settledResult1 = JSON.parse(settledJob1.result) as Record<
        string,
        unknown
      >;
      expect(settledResult1.requestIdentity).toBe(true);
      expect(settledResult1.identityUnavailable).toBeUndefined();
      expect(settledResult1.promptHash).toBe(inFlightResult1.promptHash);

      const metaAfter1 = db
        .prepare(
          "SELECT analysis_status, processed_at, analysis_error FROM article_ai_metadata WHERE article_id = 'art-unchanged-expiry'",
        )
        .get() as {
        analysis_status: string;
        processed_at: number | null;
        analysis_error: string;
      };
      expect(metaAfter1.analysis_status).toBe('ready');
      expect(metaAfter1.processed_at).toBeNull();
      expect(metaAfter1.analysis_error).toContain(
        'Recovered abandoned ai_process',
      );

      const configAfter1 = (await (
        await getAiConfig({ locals: { sessionId: 'test-sess' } } as never)
      ).json()) as {
        analysisCounts: { failed: number };
        aiJobCounts: { failed: number };
        recentFailures: Array<{ article_id: string; analysis_error: string }>;
      };
      expect(configAfter1.analysisCounts.failed).toBe(1);
      expect(configAfter1.aiJobCounts.failed).toBe(1);
      expect(
        configAfter1.recentFailures.some(
          (f) => f.article_id === 'art-unchanged-expiry',
        ),
      ).toBe(true);
      expect(
        enqueueAiBackfill({
          now: baseNow + 601_000,
          includeFailed: false,
          onlyWhenIdle: true,
        }),
      ).toBe(0);

      // Abort hung LLM call so runPromise1 finishes cleanly
      rejectLlm1(new Error('Request aborted after worker lease expiry'));
      await runPromise1;

      // Clean up AC1 article so counts stay isolated for AC2
      db.prepare(
        "DELETE FROM jobs WHERE json_extract(payload, '$.articleId') = 'art-unchanged-expiry'",
      ).run();
      db.prepare(
        "DELETE FROM article_ai_metadata WHERE article_id = 'art-unchanged-expiry'",
      ).run();
      db.prepare(
        "DELETE FROM articles WHERE id = 'art-unchanged-expiry'",
      ).run();

      // --- AC2: In-flight article edit before final-attempt lease expiry triggers a fresh job ---
      const editBase = baseNow + 700_000;
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, read, saved, hidden, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES ('art-edit-inflight-persist', 'fresh-feed', 'guid-edit-inflight', 'https://example.com/edit-inflight', 'Inflight Edit Persist', 'Summary', '<p>Original v1 content.</p>', 0, 0, 0, 70, 75, ?, ?, ?)`,
      ).run(editBase - 50_000, editBase - 50_000, editBase - 50_000);
      nextAiHandler = async () =>
        buildChatCompletionResponse('Initial summary v1');
      await processArticle('art-edit-inflight-persist');

      db.prepare(
        `UPDATE articles
         SET content = '<p>Revision v2 entering hung final attempt.</p>',
             updated_at = ?
         WHERE id = 'art-edit-inflight-persist'`,
      ).run(editBase - 10_000);
      db.prepare(
        "UPDATE article_ai_metadata SET processed_at = NULL, analysis_error = '' WHERE article_id = 'art-edit-inflight-persist'",
      ).run();
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('job-edit-inflight-final', 'ai_process', 'queued', '{"articleId":"art-edit-inflight-persist","feedId":"fresh-feed"}', 2, 3, ?, ?)`,
      ).run(editBase, editBase);

      const enteredLlm2 = createBarrier<void>();
      let rejectLlm2!: (reason: Error) => void;
      const releaseLlm2 = new Promise<Response>((_, reject) => {
        rejectLlm2 = reject;
      });
      nextAiHandler = async () => {
        enteredLlm2.resolve();
        return releaseLlm2;
      };

      const runPromise2 = runDueJobs({
        now: editBase,
        maxJobs: 1,
        types: ['ai_process'],
      });
      await enteredLlm2.promise;

      // Edit article to v3 while hung in-flight
      db.prepare(
        `UPDATE articles
         SET content = '<p>Revision v3 edited while final attempt was hung.</p>',
             updated_at = ?
         WHERE id = 'art-edit-inflight-persist'`,
      ).run(editBase + 5_000);

      recoverAbandonedJobs(editBase + 600_000);

      const settledJob2 = db
        .prepare(
          "SELECT status, result FROM jobs WHERE id = 'job-edit-inflight-final'",
        )
        .get() as { status: string; result: string };
      expect(settledJob2.status).toBe('failed');
      const settledResult2 = JSON.parse(settledJob2.result) as Record<
        string,
        unknown
      >;
      expect(settledResult2.requestIdentity).toBe(true);
      expect(
        db
          .prepare(
            `SELECT ${sqlAiFailedJobMatchesCurrentRefresh('j', 'a', '+a.id')} AS matches
             FROM jobs j
             JOIN articles a ON a.id = 'art-edit-inflight-persist'
             WHERE j.id = 'job-edit-inflight-final'`,
          )
          .get(),
      ).toEqual({ matches: 0 });

      expect(
        enqueueAiBackfill({
          now: editBase + 601_000,
          includeFailed: false,
          onlyWhenIdle: true,
        }),
      ).toBe(1);

      rejectLlm2(new Error('Request aborted after worker lease expiry'));
      await runPromise2;

      // Clean up AC2 article
      db.prepare(
        "DELETE FROM jobs WHERE json_extract(payload, '$.articleId') = 'art-edit-inflight-persist'",
      ).run();
      db.prepare(
        "DELETE FROM article_ai_metadata WHERE article_id = 'art-edit-inflight-persist'",
      ).run();
      db.prepare(
        "DELETE FROM articles WHERE id = 'art-edit-inflight-persist'",
      ).run();

      // --- AC3: Pre-identity expiry honors 1-hour cooldown, aiBackfillRecovery cap, and surfaces in GET /api/ai/config ---
      const preIdBase = editBase + 1_400_000;
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, read, saved, hidden, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES ('art-pre-identity-expiry', 'fresh-feed', 'guid-pre-id', 'https://example.com/pre-id', 'Pre-Identity Expiry Article', 'Summary', '<p>Initial body v1.</p>', 0, 0, 0, 70, 75, ?, ?, ?)`,
      ).run(preIdBase - 50_000, preIdBase - 50_000, preIdBase - 50_000);
      nextAiHandler = async () =>
        buildChatCompletionResponse('Initial pre-id summary');
      await processArticle('art-pre-identity-expiry');

      db.prepare(
        `UPDATE articles
         SET content = '<p>Updated body v2 before pre-identity crash.</p>',
             updated_at = ?
         WHERE id = 'art-pre-identity-expiry'`,
      ).run(preIdBase - 10_000);
      db.prepare(
        "UPDATE article_ai_metadata SET processed_at = NULL, analysis_error = '' WHERE article_id = 'art-pre-identity-expiry'",
      ).run();
      // Final-attempt processing job with NO persisted requestIdentity (simulates crash before LLM call)
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
         VALUES ('job-pre-id-final', 'ai_process', 'processing', '{"articleId":"art-pre-identity-expiry","feedId":"fresh-feed"}', 3, 3, ?, ?)`,
      ).run(preIdBase, preIdBase);

      recoverAbandonedJobs(preIdBase + 600_000);

      const preIdJob = db
        .prepare(
          "SELECT status, result FROM jobs WHERE id = 'job-pre-id-final'",
        )
        .get() as { status: string; result: string };
      expect(preIdJob.status).toBe('failed');
      const preIdResult = JSON.parse(preIdJob.result) as Record<
        string,
        unknown
      >;
      expect(preIdResult.identityUnavailable).toBe(true);

      // GET /api/ai/config surfaces active identityUnavailable failure
      const configAfterPreId = (await (
        await getAiConfig({ locals: { sessionId: 'test-sess' } } as never)
      ).json()) as {
        analysisCounts: { failed: number };
        aiJobCounts: { failed: number };
        recentFailures: Array<{ article_id: string }>;
      };
      expect(configAfterPreId.analysisCounts.failed).toBe(1);
      expect(configAfterPreId.aiJobCounts.failed).toBe(1);
      expect(
        configAfterPreId.recentFailures.some(
          (f) => f.article_id === 'art-pre-identity-expiry',
        ),
      ).toBe(true);

      // Within 1-hour cooldown: backfill does NOT re-queue
      expect(
        refillAiBackfillWave({ now: preIdBase + 600_000 + 30 * 60_000 }),
      ).toBe(0);

      // After 1-hour cooldown: backfill queues 1 recovery job marked aiBackfillRecovery: true
      const afterCooldown = preIdBase + 600_000 + 61 * 60_000;
      expect(refillAiBackfillWave({ now: afterCooldown })).toBe(1);
      const recoveryJob = db
        .prepare(
          `SELECT id, payload FROM jobs
           WHERE type = 'ai_process' AND status = 'queued'
             AND json_extract(payload, '$.articleId') = 'art-pre-identity-expiry'`,
        )
        .get() as { id: string; payload: string };
      expect(JSON.parse(recoveryJob.payload)).toMatchObject({
        articleId: 'art-pre-identity-expiry',
        aiBackfillRecovery: true,
      });

      // Simulate recovery job also expiring before persisting requestIdentity
      db.prepare(
        `UPDATE jobs
         SET status = 'processing', attempts = 3, started_at = ?
         WHERE id = ?`,
      ).run(afterCooldown + 1_000, recoveryJob.id);
      recoverAbandonedJobs(afterCooldown + 601_000);

      // Even 2 hours later, aiBackfillRecovery cap prevents another retry
      expect(
        refillAiBackfillWave({
          now: afterCooldown + 601_000 + 2 * 60 * 60_000,
        }),
      ).toBe(0);

      // --- Non-exhausted requeue strips persisted requestIdentity so next attempt starts clean ---
      const requeueBase = afterCooldown + 601_000 + 3 * 60 * 60_000;
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, started_at, created_at)
         VALUES ('job-requeue-strip', 'ai_process', 'processing', '{"articleId":"art-pre-identity-expiry","feedId":"fresh-feed"}', '{"requestIdentity":true,"promptHash":"stale-hash","modelScope":"custom\\ngpt-4o-mini\\nhttps://custom-llm.example/v1","configRevision":1,"secretFingerprint":"fp-1"}', 1, 3, ?, ?)`,
      ).run(requeueBase, requeueBase);
      recoverAbandonedJobs(requeueBase + 600_000);
      const requeuedRow = db
        .prepare(
          "SELECT status, result FROM jobs WHERE id = 'job-requeue-strip'",
        )
        .get() as { status: string; result: string };
      expect(requeuedRow.status).toBe('queued');
      const requeuedResult = JSON.parse(requeuedRow.result) as Record<
        string,
        unknown
      >;
      expect(requeuedResult.requestIdentity).toBeUndefined();
      expect(requeuedResult.promptHash).toBeUndefined();
      expect(requeuedResult.secretFingerprint).toBe('fp-1');
    } finally {
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });

  it('retains 31-day-old terminally failed ready-refresh jobs during pruneOperationalHistory and preserves analysis_error in markTrackedReadyRowsWithChangedPromptsStale even when failed jobs are missing', async () => {
    const prevSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-secret-key-for-prune-retention-32chars!!';
    try {
      const { getDb } = await import('./db');
      const { encrypt } = await import('./ai/crypto');
      const { processArticle } = await import('./ai/processor');
      const { markTrackedReadyRowsWithChangedPromptsStale } =
        await import('./ai/prompt-snapshots');
      const { enqueueAiBackfill } = await import('./feed/job-queue');
      const { pruneOperationalHistory } = await import('./logging');
      const { GET: getAiConfig } =
        await import('../../routes/api/ai/config/+server');

      const db = getDb();
      const DAY_MS = 24 * 60 * 60 * 1000;
      const t0 = Date.now() - 40 * DAY_MS;
      const encrypted = encrypt(
        JSON.stringify({ apiKey: 'sk-prune-retention-test-key' }),
      );

      db.prepare(
        `INSERT INTO provider_configs
         (id, provider_id, api_key_encrypted, api_key_nonce, model_id, custom_base_url, enabled, created_at, updated_at)
         VALUES ('cfg-prune-ret', 'custom', ?, ?, 'gpt-4o-mini', 'https://custom-llm.example/v1', 1, ?, ?)`,
      ).run(encrypted.encrypted, encrypted.nonce, t0, t0);
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', 'true', ?)
         ON CONFLICT(key) DO UPDATE SET value = 'true', updated_at = excluded.updated_at`,
      ).run(t0);

      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    summary: 'Good v1 summary before refresh failure',
                    topics: ['systems'],
                    entities: ['SQLite'],
                    contentType: 'analysis',
                    relevanceScore: 0.88,
                    noveltyScore: 0.82,
                    qualityScore: 0.9,
                    likelyUserInterest: 'high',
                    signals: ['technical_depth'],
                    explanation: 'Baseline summary.',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      // Active unread article with ready metadata
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, read, saved, hidden, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES ('art-prune-active-ready', 'fresh-feed', 'guid-prune-active', 'https://example.com/prune-active', 'Prune Active Ready', 'Summary', '<p>Original v1 text for pruning test.</p>', 0, 0, 0, 70, 78, ?, ?, ?)`,
      ).run(t0, t0, t0);
      await processArticle('art-prune-active-ready');

      // Read+unsaved article (inactive) should still have its 31-day-old failed job pruned
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, read, saved, hidden, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES ('art-prune-read-inactive', 'fresh-feed', 'guid-prune-read', 'https://example.com/prune-read', 'Prune Read Inactive', 'Summary', '<p>Read article body.</p>', 1, 0, 0, 70, 78, ?, ?, ?)`,
      ).run(t0, t0, t0);
      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
         VALUES ('meta-prune-read', 'art-prune-read-inactive', 'Old summary', 'ready', 'Old refresh error', NULL, ?)`,
      ).run(t0);

      // Update active article to v2 and record terminal refresh failure 31 days ago
      const failedAt = Date.now() - 31 * DAY_MS;
      db.prepare(
        `UPDATE articles
         SET content = '<p>Updated v2 text whose refresh failed 31 days ago.</p>',
             updated_at = ?
         WHERE id = 'art-prune-active-ready'`,
      ).run(failedAt - 1_000);
      db.prepare(
        `UPDATE article_ai_metadata
         SET processed_at = NULL, analysis_error = 'HTTP 503 provider outage'
         WHERE article_id = 'art-prune-active-ready'`,
      ).run();

      const livePromptHash = db
        .prepare(
          `SELECT article_prompt_hash(title, author, categories, summary, content) AS h
           FROM articles WHERE id = 'art-prune-active-ready'`,
        )
        .get() as { h: string };
      const failedResultJson = JSON.stringify({
        requestIdentity: true,
        promptHash: livePromptHash.h,
        modelScope: 'custom\ngpt-4o-mini\nhttps://custom-llm.example/v1',
        configRevision: 0,
      });

      // Insert an older duplicate failed job + the latest failed job (both 31+ days old)
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, created_at, completed_at)
         VALUES
           ('job-prune-older-dup', 'ai_process', 'failed', '{"articleId":"art-prune-active-ready","feedId":"fresh-feed"}', ?, 'Earlier error', 3, 3, ?, ?),
           ('job-prune-latest-keep', 'ai_process', 'failed', '{"articleId":"art-prune-active-ready","feedId":"fresh-feed"}', ?, 'HTTP 503 provider outage', 3, 3, ?, ?),
           ('job-prune-inactive-drop', 'ai_process', 'failed', '{"articleId":"art-prune-read-inactive","feedId":"fresh-feed"}', ?, 'Old refresh error', 3, 3, ?, ?)`,
      ).run(
        failedResultJson,
        failedAt - 10_000,
        failedAt - 10_000,
        failedResultJson,
        failedAt,
        failedAt,
        failedResultJson,
        failedAt,
        failedAt,
      );

      const pruneNow = Date.now();
      pruneOperationalHistory(pruneNow);

      // Latest failed job for active ready article is retained; older duplicate & read-inactive job are pruned
      expect(
        db
          .prepare(
            "SELECT id FROM jobs WHERE id IN ('job-prune-older-dup', 'job-prune-latest-keep', 'job-prune-inactive-drop') ORDER BY id",
          )
          .all(),
      ).toEqual([{ id: 'job-prune-latest-keep' }]);

      // markTrackedReadyRowsWithChangedPromptsStale preserves analysis_error, config reports failure, backfill does not retry
      expect(
        markTrackedReadyRowsWithChangedPromptsStale(db, pruneNow + 1_000, [
          'art-prune-active-ready',
        ]),
      ).toBe(0);
      expect(
        db
          .prepare(
            "SELECT analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-prune-active-ready'",
          )
          .get(),
      ).toEqual({
        analysis_error: 'HTTP 503 provider outage',
        processed_at: null,
      });

      expect(
        enqueueAiBackfill({
          now: pruneNow + 2_000,
          includeFailed: false,
          onlyWhenIdle: true,
        }),
      ).toBe(0);

      const configAfterPrune = (await (
        await getAiConfig({ locals: { sessionId: 'test-sess' } } as never)
      ).json()) as {
        analysisCounts: { failed: number };
        aiJobCounts: { failed: number };
        recentFailures: Array<{ article_id: string }>;
      };
      expect(configAfterPrune.analysisCounts.failed).toBeGreaterThanOrEqual(1);
      expect(configAfterPrune.aiJobCounts.failed).toBe(1);
      expect(
        configAfterPrune.recentFailures.some(
          (f) => f.article_id === 'art-prune-active-ready',
        ),
      ).toBe(true);

      // --- Requirement 6: Even if the failed job row is missing, analysis_error is preserved until updated_at advances or a new crawl upgrade occurs ---
      db.prepare("DELETE FROM jobs WHERE id = 'job-prune-latest-keep'").run();
      expect(
        markTrackedReadyRowsWithChangedPromptsStale(db, pruneNow + 3_000, [
          'art-prune-active-ready',
        ]),
      ).toBe(0);
      expect(
        db
          .prepare(
            "SELECT analysis_error FROM article_ai_metadata WHERE article_id = 'art-prune-active-ready'",
          )
          .get(),
      ).toEqual({ analysis_error: 'HTTP 503 provider outage' });

      // Still preserved on repeated scans when unchanged
      expect(
        markTrackedReadyRowsWithChangedPromptsStale(db, pruneNow + 4_000, [
          'art-prune-active-ready',
        ]),
      ).toBe(0);

      // Once articles.updated_at advances after the failure, analysis_error IS cleared so refresh can proceed
      db.prepare(
        `UPDATE articles
         SET content = '<p>Brand new v3 publisher update after failure.</p>',
             updated_at = ?
         WHERE id = 'art-prune-active-ready'`,
      ).run(pruneNow + 5_000);
      expect(
        markTrackedReadyRowsWithChangedPromptsStale(db, pruneNow + 6_000, [
          'art-prune-active-ready',
        ]),
      ).toBe(1);
      expect(
        db
          .prepare(
            "SELECT analysis_error FROM article_ai_metadata WHERE article_id = 'art-prune-active-ready'",
          )
          .get(),
      ).toEqual({ analysis_error: '' });
    } finally {
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });

  it('resolves manual AI model scopes under ai_enabled = false for cooldowns, ready-row errors, pending lease recovery, and APP_SECRET cooldown self-healing', async () => {
    const prevSecret = process.env.APP_SECRET;
    process.env.APP_SECRET =
      'manual-scope-test-secret-0123456789abcdef0123456789abcdef';
    try {
      const { getDb } = await import('#lib/server/db/index.ts');
      const { encrypt } = await import('#lib/server/ai/crypto.ts');
      const {
        AI_PROCESS_JOB_TYPE,
        getProviderCooldown,
        recoverAbandonedJobs,
        runDueJobs,
        setProviderCooldown,
      } = await import('#lib/server/feed/job-queue.ts');
      const {
        getManualAiModelScope,
        isAiProcessingConfigured,
        isManualAiConfigured,
      } = await import('#lib/server/ai/runtime.ts');
      const { serializePromptSnapshotModelScope } =
        await import('#lib/server/ai/prompt-snapshots.ts');
      const { hashPromptEquivalenceInput } =
        await import('#lib/server/ai/prompts.ts');

      const db = getDb();
      const now = Date.now();

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('manual-feed', 'https://manual-scope.example/rss', 'Manual Scope Feed', 1, ?, ?)`,
      ).run(now, now);

      const enc = encrypt(
        JSON.stringify({ OPENAI_API_KEY: 'sk-manual-scope-secret-key' }),
      );
      db.prepare(
        `INSERT INTO provider_configs
         (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
         VALUES ('prov-manual', 'custom', 'gpt-4o-mini', ?, ?, 'https://manual-llm.example/v1', 1, ?, ?)`,
      ).run(enc.encrypted, enc.nonce, now, now);

      // Background AI is OFF; manual AI is still configured.
      db.prepare(
        `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', 'false', ?)`,
      ).run(now);
      expect(isAiProcessingConfigured(db)).toBe(false);
      expect(isManualAiConfigured(db)).toBe(true);

      const manualScopeKey = serializePromptSnapshotModelScope(
        getManualAiModelScope(db),
      );
      expect(manualScopeKey).toContain('gpt-4o-mini');

      // Insert articles for manual retry scenarios
      const insertArticle = db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at)
         VALUES (?, 'manual-feed', ?, ?, ?, 'Summary', ?, 0, 0, 0, ?, ?, ?)`,
      );
      insertArticle.run(
        'art-manual-429-a',
        'guid-manual-429-a',
        'https://manual-scope.example/429-a',
        'Manual 429 Article A',
        '<p>Manual retry body A with enough text for AI analysis.</p>',
        now,
        now,
        now,
      );
      insertArticle.run(
        'art-manual-429-b',
        'guid-manual-429-b',
        'https://manual-scope.example/429-b',
        'Manual 429 Article B',
        '<p>Manual retry body B with enough text for AI analysis.</p>',
        now,
        now,
        now,
      );
      insertArticle.run(
        'art-manual-401-ready',
        'guid-manual-401-ready',
        'https://manual-scope.example/401-ready',
        'Manual 401 Ready Article',
        '<p>Updated stale ready body for manual 401 test.</p>',
        now,
        now,
        now,
      );
      db.prepare(
        `INSERT INTO article_ai_metadata
         (id, article_id, provider_id, model_id, summary, analysis_status, analysis_error, processed_at, created_at)
         VALUES ('meta-manual-401-ready', 'art-manual-401-ready', 'custom', 'gpt-4o-mini', 'Prior ready summary', 'ready', '', NULL, ?)`,
      ).run(now - 5_000);

      // 1. HTTP 429 on manual retry under ai_enabled = 'false' sets cooldown and pauses second queued manual job
      let providerCalls = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        providerCalls += 1;
        return new Response(
          JSON.stringify({ error: { message: 'Rate limit exceeded' } }),
          {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': '120',
            },
          },
        );
      });

      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('job-manual-429-a', 'ai_process', 'queued', '{"articleId":"art-manual-429-a","feedId":"manual-feed","manual":true}', 0, 3, ?, ?),
                ('job-manual-429-b', 'ai_process', 'queued', '{"articleId":"art-manual-429-b","feedId":"manual-feed","manual":true}', 0, 3, ?, ?)`,
      ).run(now, now, now + 1, now + 1);

      // Establish the cooldown before allowing another concurrent slot to claim.
      await runDueJobs({ now: now + 10, maxJobs: 1, types: ['ai_process'] });
      await runDueJobs({ now: now + 11, maxJobs: 5, types: ['ai_process'] });
      expect(providerCalls).toBe(1);
      const cooldownAfter429 = getProviderCooldown(
        AI_PROCESS_JOB_TYPE,
        db,
        now + 10,
      );
      expect(cooldownAfter429).toBeGreaterThan(now + 10);
      expect(
        db
          .prepare("SELECT status FROM jobs WHERE id = 'job-manual-429-b'")
          .get(),
      ).toEqual({ status: 'queued' });

      // 2. HTTP 401 terminal failure on stale ready row sets cooldown, preserves ready fields, and stores redacted analysis_error
      db.prepare(
        "DELETE FROM jobs WHERE id IN ('job-manual-429-a', 'job-manual-429-b')",
      ).run();
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
      ).run();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        return new Response(
          JSON.stringify({
            error: {
              message:
                'Unauthorized for key sk-manual-scope-secret-key on provider',
            },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      });

      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('job-manual-401-ready', 'ai_process', 'queued', '{"articleId":"art-manual-401-ready","feedId":"manual-feed","manual":true}', 2, 3, ?, ?)`,
      ).run(now + 5_000, now + 5_000);

      await runDueJobs({
        now: now + 5_010,
        maxJobs: 1,
        types: ['ai_process'],
      });
      expect(
        getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now + 5_010),
      ).toBeGreaterThan(now + 5_010);

      const readyMetaAfter401 = db
        .prepare(
          "SELECT summary, model_id, analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-manual-401-ready'",
        )
        .get() as {
        summary: string;
        model_id: string;
        analysis_status: string;
        analysis_error: string;
        processed_at: number | null;
      };
      expect(readyMetaAfter401.summary).toBe('Prior ready summary');
      expect(readyMetaAfter401.model_id).toBe('gpt-4o-mini');
      expect(readyMetaAfter401.analysis_status).toBe('ready');
      expect(readyMetaAfter401.processed_at).toBeNull();
      expect(readyMetaAfter401.analysis_error).toContain('401');
      expect(readyMetaAfter401.analysis_error).not.toContain(
        'sk-manual-scope-secret-key',
      );

      // 3. Lease expiry on a pending article after persisting requestIdentity under ai_enabled = 'false' transitions metadata to 'failed'
      insertArticle.run(
        'art-manual-pending-lease',
        'guid-manual-pending-lease',
        'https://manual-scope.example/pending-lease',
        'Manual Pending Lease Article',
        '<p>Pending manual article whose worker expires after persisting requestIdentity.</p>',
        now,
        now,
        now,
      );
      db.prepare(
        `INSERT INTO article_ai_metadata
         (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
         VALUES ('meta-manual-pending-lease', 'art-manual-pending-lease', '', 'pending', '', NULL, ?)`,
      ).run(now);
      const pendingPromptHash = hashPromptEquivalenceInput(
        db
          .prepare(
            "SELECT title, author, categories, summary, content FROM articles WHERE id = 'art-manual-pending-lease'",
          )
          .get() as {
          title: string;
          author: string | null;
          categories: string | null;
          summary: string | null;
          content: string | null;
        },
      );
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, started_at, created_at)
         VALUES ('job-manual-pending-lease', 'ai_process', 'processing', '{"articleId":"art-manual-pending-lease","feedId":"manual-feed","manual":true}', ?, 3, 3, ?, ?)`,
      ).run(
        JSON.stringify({
          requestIdentity: true,
          promptHash: pendingPromptHash,
          modelScope: manualScopeKey,
          configRevision: 1,
        }),
        now,
        now,
      );

      recoverAbandonedJobs(now + 600_000);
      const pendingAfterLease = db
        .prepare(
          "SELECT analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-manual-pending-lease'",
        )
        .get() as {
        analysis_status: string;
        analysis_error: string;
        processed_at: number | null;
      };
      expect(pendingAfterLease.analysis_status).toBe('failed');
      expect(pendingAfterLease.analysis_error).not.toBe('');
      expect(pendingAfterLease.processed_at).not.toBeNull();

      // 4. Rotating APP_SECRET while ai_enabled = 'false' clears stale cooldown when isManualAiConfigured(db) is true
      // Switch active provider to a loopback config (which stays usable after APP_SECRET rotation)
      db.prepare(
        `UPDATE provider_configs
         SET custom_base_url = 'http://127.0.0.1:11434/v1',
             api_key_encrypted = NULL,
             api_key_nonce = NULL
         WHERE id = 'prov-manual'`,
      ).run();
      setProviderCooldown(AI_PROCESS_JOB_TYPE, now + 120_000, now);
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now + 1_000)).toBe(
        now + 120_000,
      );

      // Rotate APP_SECRET
      process.env.APP_SECRET =
        'rotated-manual-secret-fedcba9876543210fedcba9876543210';
      expect(isAiProcessingConfigured(db)).toBe(false);
      expect(isManualAiConfigured(db)).toBe(true);
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now + 2_000)).toBe(0);
    } finally {
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });

  it('settles active identityUnavailable failures cleanly, stops backfill re-enqueues, and preserves idx_jobs_article_lookup after ANALYZE', async () => {
    const prevSecret = process.env.APP_SECRET;
    process.env.APP_SECRET =
      'identity-unavail-secret-0123456789abcdef0123456789abcdef';
    try {
      const { getDb } = await import('#lib/server/db/index.ts');
      const { encrypt } = await import('#lib/server/ai/crypto.ts');
      const {
        enqueueAiBackfill,
        enqueueAiForEligibleArticles,

        queueFallbackScoringAfterTerminalCrawl,
        recoverAbandonedJobs,
      } = await import('#lib/server/feed/job-queue.ts');
      const {
        sqlArticleAiWaveHeld,
        sqlArticlePendingAiEnrichment,
        sqlArticleReadyRefreshTerminallyFailed,
      } = await import('#lib/server/feed/enrichment-sql.ts');
      const {
        markTrackedReadyRowsWithChangedPromptsStale,
        recordPromptSnapshot,
      } = await import('#lib/server/ai/prompt-snapshots.ts');
      const { normalizeArticlePromptInput } =
        await import('#lib/server/ai/prompts.ts');

      const db = getDb();
      const now = Date.now();

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('idunavail-feed', 'https://idunavail.example/rss', 'Identity Unavailable Feed', 1, ?, ?)`,
      ).run(now, now);

      const enc = encrypt(
        JSON.stringify({ OPENAI_API_KEY: 'sk-idunavail-test-key' }),
      );
      db.prepare(
        `INSERT INTO provider_configs
         (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
         VALUES ('prov-idunavail', 'custom', 'gpt-4o-mini', ?, ?, 'https://idunavail-llm.example/v1', 1, ?, ?)`,
      ).run(enc.encrypted, enc.nonce, now, now);
      db.prepare(
        `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', 'true', ?)`,
      ).run(now);

      // 1. Stale ready article hitting terminal identityUnavailable failure
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at)
         VALUES ('art-idunavail-ready', 'idunavail-feed', 'guid-idunavail-ready', 'https://idunavail.example/ready', 'Stale Ready Identity Unavailable', 'Summary', '<p>Updated body content before pre-identity terminal failure.</p>', 0, 0, 0, ?, ?, ?)`,
      ).run(now - 20_000, now - 20_000, now - 10_000);
      db.prepare(
        `INSERT INTO article_ai_metadata
         (id, article_id, provider_id, model_id, summary, analysis_status, analysis_error, processed_at, created_at)
         VALUES ('meta-idunavail-ready', 'art-idunavail-ready', 'custom', 'gpt-4o-mini', 'Preserved ready summary', 'ready', '', NULL, ?)`,
      ).run(now - 30_000);
      recordPromptSnapshot(
        db,
        'art-idunavail-ready',
        {
          metadataId: 'meta-idunavail-ready',
          createdAt: now - 30_000,
          revision: 1,
          promptInput: normalizeArticlePromptInput({
            title: 'Stale Ready Identity Unavailable',
            author: null,
            categories: null,
            summary: 'Old summary',
            content: '<p>Old body content before update.</p>',
          }),
          rankingInput: {
            title: 'Stale Ready Identity Unavailable',
            author: '',
            categories: '',
            summary: 'Preserved ready summary',
            contentExcerpt: 'Old body content before update.',
          },
          modelScope: {
            providerId: 'custom',
            modelId: 'gpt-4o-mini',
            customBaseUrl: 'https://idunavail-llm.example/v1',
          },
          verifiedArticleUpdatedAt: now - 30_000,
        },
        now - 30_000,
      );
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
         VALUES ('job-idunavail-ready-final', 'ai_process', 'processing', '{"articleId":"art-idunavail-ready","feedId":"idunavail-feed"}', 3, 3, ?, ?)`,
      ).run(now, now);

      recoverAbandonedJobs(now + 600_000);

      const readyMeta = db
        .prepare(
          "SELECT summary, model_id, analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-idunavail-ready'",
        )
        .get() as {
        summary: string;
        model_id: string;
        analysis_status: string;
        analysis_error: string;
        processed_at: number | null;
      };
      expect(readyMeta.summary).toBe('Preserved ready summary');
      expect(readyMeta.model_id).toBe('gpt-4o-mini');
      expect(readyMeta.analysis_status).toBe('ready');
      expect(readyMeta.processed_at).toBeNull();
      expect(readyMeta.analysis_error).not.toBe('');

      // Watermark recorded so markTrackedReadyRowsWithChangedPromptsStale does not wipe analysis_error
      expect(
        markTrackedReadyRowsWithChangedPromptsStale(db, now + 601_000, [
          'art-idunavail-ready',
        ]),
      ).toBe(0);
      expect(
        db
          .prepare(
            "SELECT analysis_error FROM article_ai_metadata WHERE article_id = 'art-idunavail-ready'",
          )
          .get(),
      ).toEqual({ analysis_error: readyMeta.analysis_error });

      // SQL predicates for AI eligibility
      const readyPredicateRow = db
        .prepare(
          `SELECT ${sqlArticleReadyRefreshTerminallyFailed('a', 'am', '+a.id')} AS terminally_failed,
                  ${sqlArticlePendingAiEnrichment('a')} AS pending_ai,
                  ${sqlArticleAiWaveHeld('a')} AS wave_held
           FROM articles a
           JOIN article_ai_metadata am ON am.article_id = a.id
           WHERE a.id = 'art-idunavail-ready'`,
        )
        .get() as {
        terminally_failed: number;
        pending_ai: number;
        wave_held: number;
      };
      expect(readyPredicateRow).toEqual({
        terminally_failed: 1,
        pending_ai: 0,
        wave_held: 0,
      });

      // Neither enqueueAiBackfill({ includeFailed: false }) nor enqueueAiForEligibleArticles re-enqueues it
      expect(
        enqueueAiBackfill({
          now: now + 602_000,
          includeFailed: false,
          onlyWhenIdle: false,
        }),
      ).toBe(0);
      expect(
        enqueueAiForEligibleArticles(['art-idunavail-ready'], {
          now: now + 602_000,
        }),
      ).toBe(0);

      // 2. No-metadata article with active identityUnavailable failure
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at)
         VALUES ('art-idunavail-nometa', 'idunavail-feed', 'guid-idunavail-nometa', 'https://idunavail.example/nometa', 'No-Meta Identity Unavailable', 'Summary', '<p>No metadata article hitting identityUnavailable terminal failure.</p>', 0, 0, 0, ?, ?, ?)`,
      ).run(now - 20_000, now - 20_000, now - 10_000);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
         VALUES ('job-idunavail-nometa-final', 'ai_process', 'processing', '{"articleId":"art-idunavail-nometa","feedId":"idunavail-feed"}', 3, 3, ?, ?)`,
      ).run(now, now);

      recoverAbandonedJobs(now + 600_000);

      // Add an active wave sentinel so sqlArticleAiWaveHeld exercises the no-metadata branch
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('job-wave-sentinel-idunavail', 'ai_process', 'queued', '{"articleId":"other-wave-article"}', 0, 3, ?, ?)`,
      ).run(now + 3_600_000, now);

      const noMetaPredicateRow = db
        .prepare(
          `SELECT ${sqlArticlePendingAiEnrichment('a')} AS pending_ai,
                  ${sqlArticleAiWaveHeld('a')} AS wave_held
           FROM articles a
           WHERE a.id = 'art-idunavail-nometa'`,
        )
        .get() as { pending_ai: number; wave_held: number };
      expect(noMetaPredicateRow).toEqual({ pending_ai: 0, wave_held: 0 });

      // Settled-AI check in queueFallbackScoringAfterTerminalCrawl does not re-enqueue ai_process
      queueFallbackScoringAfterTerminalCrawl('art-idunavail-nometa', {
        now: now + 603_000,
      });
      const activeAiForNoMeta = db
        .prepare(
          `SELECT COUNT(*) AS count FROM jobs
           WHERE type = 'ai_process' AND status IN ('queued', 'processing')
             AND json_extract(payload, '$.articleId') = 'art-idunavail-nometa'`,
        )
        .get() as { count: number };
      expect(activeAiForNoMeta.count).toBe(0);

      // 3. Populate tables, run ANALYZE, and verify EXPLAIN QUERY PLAN uses idx_jobs_article_lookup without SCAN jobs
      const insertNoiseArticle = db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at)
         VALUES (?, 'idunavail-feed', ?, ?, ?, 'Summary', '<p>Body text for query plan stats.</p>', 0, 0, 0, ?, ?, ?)`,
      );
      const insertNoiseJob = db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
         VALUES (?, 'ai_process', 'failed', ?, '{"identityUnavailable":true}', 3, 3, ?, ?)`,
      );
      for (let i = 0; i < 40; i += 1) {
        const artId = `art-eqp-noise-${i}`;
        insertNoiseArticle.run(
          artId,
          `guid-eqp-${i}`,
          `https://idunavail.example/eqp-${i}`,
          `EQP Noise ${i}`,
          now - i * 1000,
          now - i * 1000,
          now - i * 1000,
        );
        insertNoiseJob.run(
          `job-eqp-noise-${i}`,
          JSON.stringify({ articleId: artId, feedId: 'idunavail-feed' }),
          now - i * 1000,
          now - i * 1000,
        );
      }

      db.exec('ANALYZE');

      const assertUsesJobsIndex = (sql: string, params: unknown[] = []) => {
        const planRows = db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...params) as Array<{ detail: string }>;
        const details = planRows.map((row) => row.detail);
        expect(details.some((d) => /SCAN jobs\b/i.test(d))).toBe(false);
        expect(details.some((d) => d.includes('idx_jobs_article_lookup'))).toBe(
          true,
        );
      };

      assertUsesJobsIndex(
        `SELECT a.id FROM articles a
         JOIN article_ai_metadata am ON am.article_id = a.id
         WHERE ${sqlArticleReadyRefreshTerminallyFailed('a', 'am', '+a.id')}`,
      );
      assertUsesJobsIndex(
        `SELECT a.id FROM articles a
         WHERE ${sqlArticlePendingAiEnrichment('a')}`,
      );
      assertUsesJobsIndex(
        `SELECT a.id FROM articles a
         WHERE ${sqlArticleAiWaveHeld('a')}`,
      );

      // Capture real SQL from enqueueAiBackfill({ includeFailed: false }), enqueueAiForEligibleArticles, and getFeedbackTargets
      const origPrepare = db.prepare.bind(db);
      const capturedPlans: Array<{ label: string; details: string[] }> = [];
      let currentLabel = '';
      const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
        sql: string,
      ) => {
        const stmt = origPrepare(sql);
        if (
          currentLabel &&
          /^\s*(?:WITH|SELECT)\b/i.test(sql) &&
          sql.includes('jobs')
        ) {
          const origAll = stmt.all.bind(stmt);
          const origGet = stmt.get.bind(stmt);
          stmt.all = ((...args: unknown[]) => {
            const rows = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(
              ...args,
            ) as Array<{ detail: string }>;
            capturedPlans.push({
              label: currentLabel,
              details: rows.map((r) => r.detail),
            });
            return origAll(...args);
          }) as typeof stmt.all;
          stmt.get = ((...args: unknown[]) => {
            const rows = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(
              ...args,
            ) as Array<{ detail: string }>;
            capturedPlans.push({
              label: currentLabel,
              details: rows.map((r) => r.detail),
            });
            return origGet(...args);
          }) as typeof stmt.get;
        }
        return stmt;
      }) as typeof db.prepare);

      try {
        currentLabel = 'enqueueAiBackfill';
        enqueueAiBackfill({
          now: now + 605_000,
          includeFailed: false,
          onlyWhenIdle: false,
        });
        currentLabel = 'enqueueAiForEligibleArticles';
        enqueueAiForEligibleArticles(['art-idunavail-ready'], {
          now: now + 605_000,
        });

        currentLabel = 'queueFallbackScoringAfterTerminalCrawl';
        queueFallbackScoringAfterTerminalCrawl('art-idunavail-nometa', {
          now: now + 605_000,
        });
      } finally {
        prepareSpy.mockRestore();
      }

      expect(capturedPlans.length).toBeGreaterThanOrEqual(4);
      for (const plan of capturedPlans) {
        expect(
          plan.details.some((d) => /SCAN jobs\b/i.test(d)),
          `${plan.label} should not SCAN jobs:\n${plan.details.join('\n')}`,
        ).toBe(false);
      }
      expect(
        capturedPlans.some((plan) =>
          plan.details.some((d) => d.includes('idx_jobs_article_lookup')),
        ),
      ).toBe(true);
    } finally {
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });

  it('uses idx_articles_unread_visible_fetched in getFeedbackTargets without scanning articles or outer temp B-tree sort', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { refreshRankingAfterFeedback } = await import('./ranking-freshness');
    const db = getDb();
    const now = Date.now();

    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, url, title, read, hidden, rejected, thumbs_down,
        cleared_at, heuristic_score, combined_score,
        fetched_at, created_at, updated_at
      ) VALUES (?, 'fresh-feed', ?, ?, ?, ?, ?, ?, ?, 50, ?, ?, ?, ?)
    `);

    db.transaction(() => {
      // Seed historical read/hidden/rejected/cleared rows to ensure planner prefers partial index
      for (let i = 0; i < 600; i += 1) {
        const ts = now - (i + 1) * 60_000;
        const isUnreadVisible = i % 10 === 0;
        insertArticle.run(
          `plan-art-${String(i).padStart(4, '0')}`,
          `https://example.com/plan-${i}`,
          `Compiler release note ${i}`,
          isUnreadVisible ? 0 : 1,
          !isUnreadVisible && i % 3 === 0 ? 1 : 0,
          !isUnreadVisible && i % 7 === 0 ? 1 : 0,
          !isUnreadVisible && i % 11 === 0 ? 1 : 0,
          !isUnreadVisible && i % 2 === 0 ? ts + 10 : null,

          i % 4 === 0 ? null : 68,
          ts,
          ts,
          ts,
        );
      }
    })();

    db.exec('ANALYZE');

    const recentCutoff = now - 60 * 24 * 60 * 60 * 1000;
    const affectedPlanRows: Array<{ parent: number; detail: string }> = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      if (
        /SELECT\s+a\.id,\s*a\.feed_id\s+FROM\s+articles\s+a/i.test(sql) &&
        /ORDER BY a\.fetched_at DESC,\s*a\.id DESC/i.test(sql)
      ) {
        const plan = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(
          recentCutoff,
          0,
          300,
        ) as Array<{ parent: number; detail: string }>;
        affectedPlanRows.push(...plan);
      }
      return origPrepare(sql);
    }) as typeof db.prepare);

    let result: ReturnType<typeof refreshRankingAfterFeedback>;
    try {
      result = refreshRankingAfterFeedback({
        articleIds: ['plan-art-0000'],
        type: 'thumbs_up',
        wakePoller: false,
      });
    } finally {
      prepareSpy.mockRestore();
    }

    expect(result.refreshedArticleIds).toContain('plan-art-0000');
    expect(result.refreshedArticleIds).toContain('plan-art-0010');
    expect(result.refreshedArticleIds).not.toContain('plan-art-0001');
    expect(affectedPlanRows.length).toBeGreaterThan(0);

    const topLevelDetails = affectedPlanRows
      .filter((row) => row.parent === 0)
      .map((row) => row.detail);
    expect(
      topLevelDetails.some((detail) =>
        /SEARCH a USING INDEX idx_articles_unread_visible_fetched \(fetched_at>\?\)/i.test(
          detail,
        ),
      ),
    ).toBe(true);
    expect(topLevelDetails.some((detail) => /\bSCAN a\b/i.test(detail))).toBe(
      false,
    );
    expect(
      topLevelDetails.some((detail) =>
        /USE TEMP B-TREE FOR ORDER BY/i.test(detail),
      ),
    ).toBe(false);
  });

  it('uses idx_user_interactions_manual_watermark in getLatestRankingFeedbackTimestamp and preserves exact watermark semantics', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getLatestRankingFeedbackTimestamp } =
      await import('./ranking-freshness');
    const db = getDb();
    const baseTime = 1_720_000_000_000;

    await article('wm-art');

    const insertInteraction = db.prepare(`
      INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
      VALUES (?, 'wm-art', ?, ?, ?)
    `);
    db.transaction(() => {
      for (let i = 0; i < 500; i += 1) {
        insertInteraction.run(
          `wm-ui-${i}`,
          i % 2 === 0 ? 'read' : 'open',
          baseTime + i * 10,
          i % 3 === 0 ? '{"auto":true}' : '{"operation_id":"op"}',
        );
      }
      // Latest rows: an auto interaction (must be ignored) and a non-feedback type (must be ignored)
      insertInteraction.run(
        'wm-ui-manual-latest',
        'save',
        baseTime + 10_000,
        '{"operation_id":"manual"}',
      );
      insertInteraction.run(
        'wm-ui-auto-newer',
        'hide',
        baseTime + 20_000,
        '{"auto":true,"reason":"hide_on_open"}',
      );
      insertInteraction.run(
        'wm-ui-auto-int-newer',
        'hide',
        baseTime + 25_000,
        '{"auto":1}',
      );
      insertInteraction.run(
        'wm-ui-non-feedback-newer',
        'reading_checkpoint',
        baseTime + 30_000,
        '{"ratio":0.5}',
      );
    })();

    db.exec('ANALYZE');

    const watermarkPlans: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      if (/AS latest_feedback_at FROM/i.test(sql)) {
        const plan = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(
          'ranking_feedback_revision',
        ) as Array<{ detail: string }>;
        watermarkPlans.push(...plan.map((row) => row.detail));
      }
      return origPrepare(sql);
    }) as typeof db.prepare);

    let latestTs: number | null;
    try {
      latestTs = getLatestRankingFeedbackTimestamp(db);
    } finally {
      prepareSpy.mockRestore();
    }

    expect(latestTs).toBe(baseTime + 10_000);
    expect(
      watermarkPlans.some((detail) =>
        /SCAN user_interactions USING INDEX idx_user_interactions_manual_watermark/i.test(
          detail,
        ),
      ),
    ).toBe(true);
    expect(
      watermarkPlans.some((detail) =>
        /idx_user_interactions_type_article/i.test(detail),
      ),
    ).toBe(false);

    // Malformed JSON and NULL metadata are treated as non-auto (manual)
    insertInteraction.run(
      'wm-ui-invalid-json',
      'thumbs_up',
      baseTime + 40_000,
      'not-valid-json',
    );
    expect(getLatestRankingFeedbackTimestamp(db)).toBe(baseTime + 40_000);

    insertInteraction.run('wm-ui-null-meta', 'boost', baseTime + 50_000, null);
    expect(getLatestRankingFeedbackTimestamp(db)).toBe(baseTime + 50_000);

    // Other branches (app_settings, user_preference_memory, user_preference_memory_archive) still win when newer
    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at)
       VALUES ('wm-pref', 'topic:systems', 'topic', 'positive', 0.8, 2, ?, '', ?)`,
    ).run(baseTime + 60_000, baseTime);
    expect(getLatestRankingFeedbackTimestamp(db)).toBe(baseTime + 60_000);

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ranking_feedback_revision', '3', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(baseTime + 70_000);
    expect(getLatestRankingFeedbackTimestamp(db)).toBe(baseTime + 70_000);
  });

  it('recomputes personalized heuristic scores for older non-saved articles beyond 300 rows and 60 days on preference deletion and restoration', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('./settings');
    const db = getDb();
    const now = Date.now();
    const dayMs = 86_400_000;

    // Seed 405 recent filler articles (> 300 active window cap and > 400 SQLite IN chunk size)
    // plus older non-saved articles beyond 300 rows and beyond 60 days, plus an explicitly hidden older article.
    const insertArticle = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, categories, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, 'fresh-feed', ?, ?, '', ?, 50, 71, ?, ?, ?)`,
    );
    db.transaction(() => {
      for (let i = 0; i < 405; i++) {
        const id = `recent-filler-${String(i).padStart(3, '0')}`;
        insertArticle.run(
          id,
          `https://example.com/${id}`,
          `General news item ${i}`,
          '[]',
          now - i * 1_000,
          now,
          now,
        );
      }
      // Beyond 300 recent rows (within 60 days, but older than the top 300)
      insertArticle.run(
        'beyond-300-nonsaved',
        'https://example.com/beyond-300-nonsaved',
        'Rust compiler internals deep dive',
        '["Rust"]',
        now - 10 * dayMs,
        now,
        now,
      );
      // Beyond 60 days and non-saved
      insertArticle.run(
        'beyond-60d-nonsaved',
        'https://example.com/beyond-60d-nonsaved',
        'Rust compiler benchmarks and WebAssembly notes',
        '["Rust"]',
        now - 90 * dayMs,
        now,
        now,
      );
      // Beyond 60 days, non-saved, explicitly hidden by user
      insertArticle.run(
        'beyond-60d-explicit-hide',
        'https://example.com/beyond-60d-explicit-hide',
        'Rust compiler migration guide',
        '["Rust"]',
        now - 95 * dayMs,
        now,
        now,
      );
    })();

    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('hide-old-explicit', 'beyond-60d-explicit-hide', 'hide', ?, '{}')`,
    ).run(now - 5 * dayMs);

    // Seed two active positive preferences: 'topic:rust' (matches our older articles) and 'topic:quantum' (to be deleted first)
    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at)
       VALUES
         ('pref-rust', 'topic:rust', 'topic', 'positive', 0.9, 0.9, 5, ?, '', ?),
         ('pref-quantum', 'topic:quantum', 'topic', 'positive', 0.8, 0.8, 4, ?, '', ?)`,
    ).run(now, now, now, now);

    const getHeuristicScore = (id: string): number =>
      (
        db
          .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
          .get(id) as { heuristic_score: number }
      ).heuristic_score;

    // 1. Delete one preference while another active preference ('pref-rust') remains.
    // Older non-saved articles matching 'rust' must receive updated personalized heuristic scores (> 50),

    const deleteQuantum = applySettingsMutation(
      'delete_pref_pref-quantum',
      'true',
    );
    expect(deleteQuantum.success).toBe(true);

    const scoreBeyond300AfterDelete = getHeuristicScore('beyond-300-nonsaved');
    const scoreBeyond60dAfterDelete = getHeuristicScore('beyond-60d-nonsaved');
    const scoreHiddenAfterDelete = getHeuristicScore(
      'beyond-60d-explicit-hide',
    );

    expect(scoreBeyond300AfterDelete).toBeGreaterThan(50);
    expect(scoreBeyond60dAfterDelete).toBeGreaterThan(50);
    // Explicitly hidden article still receives both the -10 hide penalty and the positive preference adjustment
    expect(scoreHiddenAfterDelete).toBeCloseTo(
      scoreBeyond300AfterDelete - 10,
      5,
    );

    // 2. Delete the last remaining active preference ('pref-rust').
    // With hasPreferences = false, all articles reset to the SQL base formula (with explicit hide penalty).
    const deleteRust = applySettingsMutation('delete_pref_pref-rust', 'true');
    expect(deleteRust.success).toBe(true);

    expect(getHeuristicScore('beyond-300-nonsaved')).toBe(50);
    expect(getHeuristicScore('beyond-60d-nonsaved')).toBe(50);
    expect(getHeuristicScore('beyond-60d-explicit-hide')).toBe(40);

    // 3. Restore 'pref-rust' from archive via applySettingsMutation.
    // Older non-saved articles must regain their personalized heuristic scores while the queue stays bounded.
    const restoreRust = applySettingsMutation('restore_pref_pref-rust', 'true');
    expect(restoreRust.success).toBe(true);

    expect(getHeuristicScore('beyond-300-nonsaved')).toBeGreaterThan(50);
    expect(getHeuristicScore('beyond-60d-nonsaved')).toBeGreaterThan(50);
    expect(getHeuristicScore('beyond-60d-explicit-hide')).toBeCloseTo(
      getHeuristicScore('beyond-300-nonsaved') - 10,
      5,
    );
  });
});
