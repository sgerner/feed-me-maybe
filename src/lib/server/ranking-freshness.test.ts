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
const originalJevKey = process.env.JEV_API_KEY;
const originalTypesafeKey = process.env.TYPESAFE_API_KEY;
const originalSubqKey = process.env.SUBQ_API_KEY;

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi.fn().mockResolvedValue([{ address: '8.8.8.8', family: 4 }]),
  },
}));
vi.mock('#lib/server/poller.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/server/poller.ts')>();
  return {
    ...actual,
    wakePoller: vi.fn(actual.wakePoller),
  };
});

describe('ranking freshness after explicit feedback', () => {
  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-ranking-freshness-');
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.JEV_API_KEY = 'test-jev-key';
    process.env.TYPESAFE_API_KEY = '';
    process.env.SUBQ_API_KEY = '';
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
    if (originalJevKey === undefined) delete process.env.JEV_API_KEY;
    else process.env.JEV_API_KEY = originalJevKey;
    if (originalTypesafeKey === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = originalTypesafeKey;
    if (originalSubqKey === undefined) delete process.env.SUBQ_API_KEY;
    else process.env.SUBQ_API_KEY = originalSubqKey;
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
      (id, feed_id, url, title, jev_score, heuristic_score, combined_score, fetched_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 50, 71, ?, ?, ?)`,
      )
      .run(
        id,
        'fresh-feed',
        `https://example.com/${id}`,
        options.title ?? 'Fresh compiler release',
        options.score === undefined ? 0.8 : options.score,
        now - (options.ageDays ?? 0) * 86400000,
        now,
        now,
      );
  }

  it.each(['thumbs_up', 'thumbs_down', 'boost'] as const)(
    'invalidates visible, unscored, and matching scores after %s',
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
        .prepare(
          'SELECT id, jev_score, heuristic_score, combined_score FROM articles',
        )
        .all() as Array<{
        id: string;
        jev_score: number | null;
        heuristic_score: number;
        combined_score: number | null;
      }>;
      for (const id of ['feedback', 'visible', 'matching', 'unscored']) {
        const row = rows.find((entry) => entry.id === id)!;
        expect(row.jev_score).toBeNull();
        expect(row.combined_score).toBeNull();
      }
      expect(rows.find((entry) => entry.id === 'old')!.jev_score).toBe(0.8);
      const queued = db
        .prepare('SELECT article_id FROM ranking_refresh_queue')
        .all() as Array<{ article_id: string }>;
      expect(new Set(queued.map((row) => row.article_id))).toEqual(
        new Set(['feedback', 'visible', 'matching', 'unscored']),
      );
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
      .prepare('SELECT article_id FROM ranking_refresh_queue')
      .all() as Array<{ article_id: string }>;
    expect(rows).toHaveLength(31);
    expect(rows.some((row) => row.article_id === 'visible-30')).toBe(false);
  });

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

  it('retains requests when Jev capacity is full', async () => {
    await article('feedback');
    const { enqueueJevProcess, DEFAULT_JEV_QUEUE_CAPACITY } =
      await import('./feed/job-queue');
    for (let index = 0; index < DEFAULT_JEV_QUEUE_CAPACITY; index++) {
      await article(`busy-${index}`, { ageDays: 100 });
      enqueueJevProcess(`busy-${index}`);
    }
    const { recordInteraction } = await import('./interactions');
    const { flushRankingRefreshQueue } = await import('./ranking-freshness');
    const { getDb } = await import('#lib/server/db/index.ts');
    recordInteraction('feedback', 'boost');
    await flushRankingRefreshQueue();
    expect(
      getDb()
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('feedback'),
    ).toBeTruthy();
    getDb().prepare('DELETE FROM jobs').run();
    await flushRankingRefreshQueue();
    expect(
      getDb()
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('feedback'),
    ).toBeUndefined();
    expect(
      getDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM jobs WHERE json_extract(payload, '$.articleId') = 'feedback'",
        )
        .get(),
    ).toEqual({ n: 1 });
  });

  it('drains local refresh work when the ranking provider key is missing', async () => {
    await article('missing-key-refresh');
    process.env.JEV_API_KEY = '';
    process.env.TYPESAFE_API_KEY = '';
    const { getDb } = await import('#lib/server/db/index.ts');
    const { markArticleForRankingRefresh, flushRankingRefreshQueue } =
      await import('./ranking-freshness');
    const { getNextQueuedJobAt } = await import('./feed/job-queue');
    const now = Date.now();

    markArticleForRankingRefresh('missing-key-refresh', 1, now);

    expect(getNextQueuedJobAt()).toBeLessThanOrEqual(Date.now());
    await flushRankingRefreshQueue(now + 1);
    expect(
      getDb()
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('missing-key-refresh'),
    ).toBeUndefined();
  });

  it('removes orphaned refresh rows before selecting due work', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.exec('PRAGMA foreign_keys = OFF');
    db.prepare(
      'INSERT INTO ranking_refresh_queue (article_id, requested_revision, heuristic_revision, not_before, created_at) VALUES (?, ?, NULL, ?, ?)',
    ).run('deleted-article', 1, now, now);
    db.exec('PRAGMA foreign_keys = ON');

    const { flushRankingRefreshQueue } = await import('./ranking-freshness');
    await flushRankingRefreshQueue(now);

    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('deleted-article'),
    ).toBeUndefined();
  });

  it('defers repeated scoring during the persisted cooldown without losing feedback', async () => {
    await article('cooldown');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { flushRankingRefreshQueue, RANKING_REFRESH_RATE_LIMIT_MS } =
      await import('./ranking-freshness');
    const { getNextQueuedJobAt } = await import('./feed/job-queue');
    const lastScoredAt = Date.now();
    getDb()
      .prepare('UPDATE articles SET ranking_refreshed_at = ? WHERE id = ?')
      .run(lastScoredAt, 'cooldown');
    recordInteraction('cooldown', 'thumbs_up');
    recordInteraction('cooldown', 'boost');
    await flushRankingRefreshQueue(lastScoredAt + 1);
    expect(
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM jobs WHERE type = 'jev_process'")
        .get(),
    ).toEqual({ n: 0 });
    const marker = getDb()
      .prepare(
        'SELECT requested_revision, not_before FROM ranking_refresh_queue WHERE article_id = ?',
      )
      .get('cooldown') as { requested_revision: number; not_before: number };
    expect(marker.requested_revision).toBe(2);
    expect(marker.not_before).toBe(
      lastScoredAt + RANKING_REFRESH_RATE_LIMIT_MS,
    );
    expect(getNextQueuedJobAt()).toBe(marker.not_before);
    await flushRankingRefreshQueue(marker.not_before);
    expect(
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM jobs WHERE type = 'jev_process'")
        .get(),
    ).toEqual({ n: 1 });
  });

  it('activates a fresh Jev result and persists its cooldown timestamp', async () => {
    await article('fresh-result', { score: null });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ answers: { would_open: { noul: 0.9 } } }), {
        status: 200,
      }),
    );
    const { processJevArticle } = await import('./ai/jev');
    const { getDb } = await import('#lib/server/db/index.ts');
    const before = Date.now();
    expect(await processJevArticle('fresh-result')).toEqual({
      model: 'jev-latest',
    });
    const row = getDb()
      .prepare(
        'SELECT jev_score, combined_score, ranking_refreshed_at FROM articles WHERE id = ?',
      )
      .get('fresh-result') as {
      jev_score: number;
      combined_score: number;
      ranking_refreshed_at: number;
    };
    expect(row.jev_score).toBe(0.9);
    expect(row.combined_score).toBe(78);
    expect(row.ranking_refreshed_at).toBeGreaterThanOrEqual(before);
  });

  it('satisfies a pending refresh when another current-profile score completes', async () => {
    await article('already-fresh');
    const { recordInteraction } = await import('./interactions');
    const { processJevArticle } = await import('./ai/jev');
    const { flushRankingRefreshQueue } = await import('./ranking-freshness');
    const { getDb } = await import('#lib/server/db/index.ts');
    recordInteraction('already-fresh', 'thumbs_up');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ answers: { would_open: { noul: 0.9 } } }), {
        status: 200,
      }),
    );
    await processJevArticle('already-fresh');
    expect(
      getDb()
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('already-fresh'),
    ).toBeUndefined();
    await flushRankingRefreshQueue();
    expect(
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM jobs WHERE type = 'jev_process'")
        .get(),
    ).toEqual({ n: 0 });
  });

  it('skips a queued successor after the processing job stores a fresh score', async () => {
    await article('successor-fresh');
    const { enqueueJevProcess, runDueJobs } = await import('./feed/job-queue');
    const { recordInteraction } = await import('./interactions');
    const { flushRankingRefreshQueue } = await import('./ranking-freshness');
    const { processJevArticle } = await import('./ai/jev');
    const { getDb } = await import('#lib/server/db/index.ts');
    const now = Date.now();
    const first = enqueueJevProcess('successor-fresh', { now })!;
    getDb()
      .prepare(
        "UPDATE jobs SET status = 'processing', started_at = ? WHERE id = ?",
      )
      .run(now, first.id);

    recordInteraction('successor-fresh', 'thumbs_up');
    await flushRankingRefreshQueue();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ answers: { would_open: { noul: 0.9 } } }), {
        status: 200,
      }),
    );
    await processJevArticle('successor-fresh');

    const fetchSpy = vi.mocked(globalThis.fetch);
    await runDueJobs({ now: Date.now() + 1, maxJobs: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const jobs = getDb()
      .prepare(
        "SELECT status, result FROM jobs WHERE type = 'jev_process' AND id != ?",
      )
      .all(first.id) as Array<{ status: string; result: string }>;
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe('completed');
    expect(JSON.parse(jobs[0].result)).toMatchObject({ skipped: true });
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
      .prepare(
        'SELECT jev_score, heuristic_score, combined_score FROM articles',
      )
      .all() as Array<{
      jev_score: number | null;
      heuristic_score: number;
      combined_score: number | null;
    }>;
    expect(rows).toHaveLength(65);
    for (const row of rows) {
      expect(row.jev_score).toBeNull();
      expect(row.combined_score).toBeNull();
      expect(row.heuristic_score).toBeLessThan(50);
    }
  });

  it('skips queued feedback scoring that a current-profile result already satisfied', async () => {
    await article('satisfied-job', { score: null });
    const { enqueueJevProcess, runDueJobs } = await import('./feed/job-queue');
    const { processJevArticle } = await import('./ai/jev');
    enqueueJevProcess('satisfied-job', { feedback: true });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify({ answers: { would_open: { noul: 0.9 } } }),
          { status: 200 },
        ),
      );
    await processJevArticle('satisfied-job');
    const result = await runDueJobs({ maxJobs: 1 });
    expect(result.completed).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['read', 'open', 'save', 'hide'] as const)(
    'guards an in-flight profile snapshot after %s',
    async (type) => {
      await article('implicit-race');
      let resolveFetch!: (response: Response) => void;
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      );
      const { processJevArticle } = await import('./ai/jev');
      const { recordInteraction } = await import('./interactions');
      const { getDb } = await import('#lib/server/db/index.ts');
      const pending = processJevArticle('implicit-race');
      await vi.waitFor(() => expect(resolveFetch).toBeTypeOf('function'));
      recordInteraction('implicit-race', type);
      resolveFetch(
        new Response(
          JSON.stringify({ answers: { would_open: { noul: 0.99 } } }),
          { status: 200 },
        ),
      );
      expect(await pending).toBeUndefined();
      expect(
        getDb()
          .prepare('SELECT jev_score FROM articles WHERE id = ?')
          .get('implicit-race'),
      ).toEqual({ jev_score: null });
      expect(
        getDb()
          .prepare(
            'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
          )
          .get('implicit-race'),
      ).toBeTruthy();
    },
  );

  it('defers ordinary queued Jev work behind a feedback cooldown', async () => {
    await article('ordinary-cooldown');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { enqueueJevProcess, runDueJobs } = await import('./feed/job-queue');
    const { recordInteraction } = await import('./interactions');
    const now = Date.now();
    getDb()
      .prepare('UPDATE articles SET ranking_refreshed_at = ? WHERE id = ?')
      .run(now, 'ordinary-cooldown');
    enqueueJevProcess('ordinary-cooldown');
    recordInteraction('ordinary-cooldown', 'thumbs_up');
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const result = await runDueJobs({ maxJobs: 1 });
    expect(result.processed).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      getDb()
        .prepare(
          "SELECT status FROM jobs WHERE json_extract(payload, '$.articleId') = ?",
        )
        .get('ordinary-cooldown'),
    ).toEqual({ status: 'queued' });
  });

  it('coalesces feedback during processing into one successor', async () => {
    await article('processing');
    const { enqueueJevProcess } = await import('./feed/job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const first = enqueueJevProcess('processing')!;
    getDb()
      .prepare(
        "UPDATE jobs SET status = 'processing', started_at = ? WHERE id = ?",
      )
      .run(Date.now(), first.id);
    const successor = enqueueJevProcess('processing', { feedback: true });
    const repeated = enqueueJevProcess('processing', { feedback: true });
    expect(successor!.id).not.toBe(first.id);
    expect(repeated!.id).toBe(successor!.id);
    expect(
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM jobs WHERE type = 'jev_process'")
        .get(),
    ).toEqual({ n: 2 });
  });

  it.each([false, true])(
    'rejects an in-flight stale Jev response (error=%s)',
    async (fail) => {
      await article('racing');
      let resolveFetch!: (value: Response) => void;
      let rejectFetch!: (error: Error) => void;
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        () =>
          new Promise<Response>((resolve, reject) => {
            resolveFetch = resolve;
            rejectFetch = reject;
          }),
      );
      const { processJevArticle } = await import('./ai/jev');
      const { recordInteraction } = await import('./interactions');
      const { getDb } = await import('#lib/server/db/index.ts');
      const pending = processJevArticle('racing');
      await vi.waitFor(() => expect(resolveFetch).toBeTypeOf('function'));
      recordInteraction('racing', 'thumbs_up');
      if (fail) rejectFetch(new Error('old request failed'));
      else
        resolveFetch(
          new Response(
            JSON.stringify({ answers: { would_open: { noul: 0.99 } } }),
            { status: 200 },
          ),
        );
      expect(await pending).toBeUndefined();
      const row = getDb()
        .prepare('SELECT jev_score, jev_error FROM articles WHERE id = ?')
        .get('racing');
      expect(row).toEqual({ jev_score: null, jev_error: '' });
      expect(
        getDb()
          .prepare(
            'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
          )
          .get('racing'),
      ).toBeTruthy();
    },
  );

  it('reconciles null heuristic_revision at revision 0 and skips hidden feedback targets', async () => {
    await article('rev-zero');
    await article('hidden-unscored', { score: null });
    const { getDb } = await import('#lib/server/db/index.ts');
    const { flushRankingRefreshQueue, refreshRankingAfterFeedback } =
      await import('./ranking-freshness');
    const db = getDb();
    const now = Date.now();

    db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run(
      'hidden-unscored',
    );
    db.prepare(
      `INSERT INTO ranking_refresh_queue (article_id, requested_revision, heuristic_revision, not_before, created_at)
       VALUES ('rev-zero', 0, NULL, ?, ?)`,
    ).run(now - 1000, now - 1000);

    const queued = await flushRankingRefreshQueue(now, 4);
    expect(queued).toBe(1);
    expect(
      db.prepare('SELECT COUNT(*) AS c FROM ranking_refresh_queue').get() as {
        c: number;
      },
    ).toEqual({ c: 0 });

    const feedbackResult = refreshRankingAfterFeedback({
      articleIds: ['rev-zero'],
      type: 'thumbs_up',
    });
    expect(feedbackResult.refreshedArticleIds).not.toContain('hidden-unscored');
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
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('cohort-sibling'),
    ).toEqual({ jev_score: null });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('cohort-visible'),
    ).toEqual({ jev_score: null });

    const { applyArticleState } = await import('./article-state');
    db.prepare('UPDATE articles SET jev_score = 0.8 WHERE id = ?').run(
      'cohort-sibling',
    );
    applyArticleState({
      articleIds: ['cohort-source'],
      action: 'hide',
      idempotencyKey: 'hide-cohort-1',
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('cohort-sibling'),
    ).toEqual({ jev_score: null });
  });

  it('excludes paused feeds from feedback refresh targets, queue flushing, and preserves older saved heuristics on global mutation', async () => {
    await article('enabled-art');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('paused-feed', 'https://paused.example.com/rss', 'Paused', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, categories, jev_score, heuristic_score, saved, fetched_at, created_at, updated_at)
       VALUES ('paused-art', 'paused-feed', 'https://paused.example.com/1', 'Science story', '["Science"]', 0.8, 50, 0, ?, ?, ?)`,
    ).run(now, now, now);
    const enabledFeedId = (
      db
        .prepare('SELECT feed_id FROM articles WHERE id = ?')
        .get('enabled-art') as { feed_id: string }
    ).feed_id;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, categories, jev_score, heuristic_score, saved, fetched_at, created_at, updated_at)
       VALUES ('old-saved-art', ?, 'https://example.com/old-saved', 'Science bookmark', '["Science"]', 0.8, 50, 1, ?, ?, ?)`,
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
      flushRankingRefreshQueue,
      refreshRankingAfterGlobalProfileMutation,
    } = await import('./ranking-freshness');

    const fb = refreshRankingAfterFeedback({
      articleIds: ['enabled-art'],
      type: 'thumbs_up',
      visibleArticleIds: ['paused-art'],
    });
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('paused-art'),
    ).toBeUndefined();
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('paused-art'),
    ).toEqual({ jev_score: 0.8 });

    // Even if a paused row were in ranking_refresh_queue, flush deletes it without queueing Jev
    db.prepare(
      'INSERT INTO ranking_refresh_queue (article_id, requested_revision, heuristic_revision, not_before, created_at) VALUES (?, 1, 1, ?, ?)',
    ).run('paused-art', now - 1000, now - 1000);
    await flushRankingRefreshQueue(now);
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('paused-art'),
    ).toBeUndefined();
    expect(fb.revision).toBeGreaterThan(0);

    const {
      refreshRankingAfterProfileMutation,
      refreshRankingAfterProfileMutations,
      getRankingFeedbackRevision,
    } = await import('./ranking-freshness');
    const { wakePoller } = await import('#lib/server/poller.ts');
    vi.mocked(wakePoller).mockClear();
    refreshRankingAfterProfileMutation('paused-art');
    expect(wakePoller).not.toHaveBeenCalled();
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('paused-art'),
    ).toBeUndefined();

    // Empty or nonexistent inputs skip revision updates and wakePoller
    const revBeforeEmpty = getRankingFeedbackRevision();
    expect(
      refreshRankingAfterProfileMutations(['nonexistent-article']),
    ).toEqual({
      revision: revBeforeEmpty,
      refreshedArticleIds: [],
      enabledArticleIds: [],
    });
    expect(getRankingFeedbackRevision()).toBe(revBeforeEmpty);
    expect(wakePoller).not.toHaveBeenCalled();

    // Global profile mutation excludes paused feeds from refresh queue and retains older bookmark heuristic adjustments
    refreshRankingAfterGlobalProfileMutation();
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('paused-art'),
    ).toBeUndefined();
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

  it('batches 500 profile mutations into one revision bump, queues only enabled feeds, and honors wakePoller option', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getRankingFeedbackRevision, refreshRankingAfterProfileMutations } =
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
        (id, feed_id, url, title, read, jev_score, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 0.85, 50, 79, ?, ?, ?)`,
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
    const result = refreshRankingAfterProfileMutations([
      ...enabledIds,
      ...pausedIds,
    ]);

    expect(result.revision).toBe(beforeRev + 1);
    expect(getRankingFeedbackRevision()).toBe(beforeRev + 1);
    expect(result.refreshedArticleIds).toHaveLength(500);
    expect(result.enabledArticleIds).toHaveLength(450);
    expect(wakePoller).toHaveBeenCalledTimes(1);

    const queuedRows = db
      .prepare(
        'SELECT article_id, requested_revision, heuristic_revision FROM ranking_refresh_queue',
      )
      .all() as Array<{
      article_id: string;
      requested_revision: number;
      heuristic_revision: number | null;
    }>;
    expect(queuedRows).toHaveLength(450);
    expect(
      queuedRows.every(
        (row) =>
          row.requested_revision === result.revision &&
          row.heuristic_revision === result.revision &&
          row.article_id.startsWith('prof-en-'),
      ),
    ).toBe(true);

    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM articles WHERE id LIKE 'prof-en-%' AND jev_score IS NULL AND combined_score IS NULL AND heuristic_score = 52",
        )
        .get(),
    ).toEqual({ c: 450 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM articles WHERE id LIKE 'prof-pa-%' AND jev_score = 0.85 AND heuristic_score = 52",
        )
        .get(),
    ).toEqual({ c: 50 });

    // Deferred wakePoller option leaves waking to outer transaction caller
    vi.mocked(wakePoller).mockClear();
    const deferred = refreshRankingAfterProfileMutations(
      enabledIds.slice(0, 5),
      {
        wakePoller: false,
      },
    );
    expect(deferred.revision).toBe(result.revision + 1);
    expect(deferred.enabledArticleIds).toHaveLength(5);
    expect(wakePoller).not.toHaveBeenCalled();
  });

  it('gates flushRankingRefreshQueue on unsettled crawls and active AI waves while interleaving due refreshes across feeds', async () => {
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    const { encrypt } = await import('./ai/crypto');
    const { getDb } = await import('#lib/server/db/index.ts');
    const jevMod = await import('./ai/jev');
    const { flushRankingRefreshQueue } = await import('./ranking-freshness');
    const db = getDb();
    const now = Date.now();

    const isJevSpy = vi
      .spyOn(jevMod, 'isRankingProviderConfigured')
      .mockReturnValue(true);

    try {
      const creds = encrypt(JSON.stringify({ apiKey: 'sk-rf-test' }));
      db.prepare(
        `INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
         VALUES ('rf-ai-cfg', 'test-provider', 'test-model', ?, ?, 1, ?, ?)`,
      ).run(creds.encrypted, creds.nonce, now, now);
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
         VALUES ('rf-feed-a', 'https://rf-a.example/rss', 'RF A', 1, 1, ?, ?),
                ('rf-feed-b', 'https://rf-b.example/rss', 'RF B', 1, 0, ?, ?)`,
      ).run(now, now, now, now);

      const insArt = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'Summary text for refresh queue test.', '<p>Summary text for refresh queue test.</p>', 0, 0, ?, ?, ?)`,
      );
      const insQueue = db.prepare(
        `INSERT INTO ranking_refresh_queue (article_id, requested_revision, not_before, created_at)
         VALUES (?, 1, ?, ?)`,
      );
      const insAiDone = db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, analysis_status, processed_at, created_at)
         VALUES (?, ?, 'ready', ?, ?)`,
      );

      // Feed A: 1 crawl-blocked item, 1 AI-wave-blocked item, and 4 ready items
      insArt.run(
        'rf-a-crawl-blocked',
        'rf-feed-a',
        'https://rf-a.example/cb',
        'Crawl Blocked',
        now,
        now,
        now,
      );
      insQueue.run('rf-a-crawl-blocked', now - 100, now - 100);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
         VALUES ('rf-crawl-q', 'article_crawl', 'queued', ?, 0, 2, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'rf-a-crawl-blocked',
          feedId: 'rf-feed-a',
        }),
        now,
      );

      insArt.run(
        'rf-a-ai-blocked',
        'rf-feed-a',
        'https://rf-a.example/ab',
        'AI Blocked',
        now,
        now,
        now,
      );
      // Long enough content so crawl isn't considered needed, but AI job is queued (creating active AI wave)
      db.prepare('UPDATE articles SET content = ? WHERE id = ?').run(
        `<p>${'Full publisher paragraph text '.repeat(35)}</p>`,
        'rf-a-ai-blocked',
      );
      insQueue.run('rf-a-ai-blocked', now - 90, now - 90);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
         VALUES ('rf-ai-q', 'ai_process', 'queued', ?, 0, 3, ?)`,
      ).run(
        JSON.stringify({ articleId: 'rf-a-ai-blocked', feedId: 'rf-feed-a' }),
        now,
      );

      for (let i = 0; i < 4; i += 1) {
        const id = `rf-a-ready-${i}`;
        insArt.run(
          id,
          'rf-feed-a',
          `https://rf-a.example/r/${i}`,
          `Ready A ${i}`,
          now - i,
          now,
          now,
        );
        db.prepare('UPDATE articles SET content = ? WHERE id = ?').run(
          `<p>${'Full publisher paragraph text '.repeat(35)}</p>`,
          id,
        );
        insAiDone.run(`meta-${id}`, id, now, now);
        insQueue.run(id, now - 80 + i, now - 80 + i);
      }

      // Feed B: 3 ready items with completed AI metadata
      for (let i = 0; i < 3; i += 1) {
        const id = `rf-b-ready-${i}`;
        insArt.run(
          id,
          'rf-feed-b',
          `https://rf-b.example/r/${i}`,
          `Ready B ${i}`,
          now - i,
          now,
          now,
        );
        insAiDone.run(`meta-${id}`, id, now, now);
        insQueue.run(id, now - 50 + i, now - 50 + i);
      }

      const flushed = await flushRankingRefreshQueue(now, 4);
      expect(flushed).toBe(4);

      // Crawl-blocked and AI-blocked items remained in ranking_refresh_queue
      const remainingBlocked = db
        .prepare(
          "SELECT article_id FROM ranking_refresh_queue WHERE article_id IN ('rf-a-crawl-blocked', 'rf-a-ai-blocked') ORDER BY article_id ASC",
        )
        .pluck()
        .all();
      expect(remainingBlocked).toEqual([
        'rf-a-ai-blocked',
        'rf-a-crawl-blocked',
      ]);

      // Flushed jev_process jobs interleaved Feed A and Feed B via ROW_NUMBER() OVER (PARTITION BY a.feed_id ...)
      const flushedFeeds = db
        .prepare(
          "SELECT json_extract(payload, '$.feedId') FROM jobs WHERE type = 'jev_process' ORDER BY created_at ASC, rowid ASC",
        )
        .pluck()
        .all();
      expect(flushedFeeds).toEqual([
        'rf-feed-a',
        'rf-feed-b',
        'rf-feed-a',
        'rf-feed-b',
      ]);
    } finally {
      isJevSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('excludes unscored candidates with active crawl or AI jobs in getFeedbackTargets and releases when AI is disabled', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { recordInteraction } = await import('./interactions');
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

      recordInteraction('feedback-seed', 'thumbs_up');

      const queuedIds = db
        .prepare('SELECT article_id FROM ranking_refresh_queue')
        .pluck()
        .all() as string[];
      expect(queuedIds).toContain('unscored-ready');
      expect(queuedIds).not.toContain('unscored-crawl-active');
      expect(queuedIds).not.toContain('unscored-ai-queued');
      expect(queuedIds).not.toContain('unscored-ai-processing');

      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', 'false', ?)
         ON CONFLICT(key) DO UPDATE SET value = 'false', updated_at = excluded.updated_at`,
      ).run(now + 1);

      recordInteraction('feedback-seed', 'boost');
      const releasedIds = db
        .prepare('SELECT article_id FROM ranking_refresh_queue')
        .pluck()
        .all() as string[];
      expect(releasedIds).toContain('unscored-ai-queued');
      expect(releasedIds).toContain('unscored-ai-processing');
      expect(releasedIds).not.toContain('unscored-crawl-active');
    } finally {
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });

  it('retains ranking_refresh_queue requests while AI enrichment is active and dispatches one jev_process call after AI finishes, skips, fails, or disables', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { flushRankingRefreshQueue, markArticleForRankingRefresh } =
      await import('./ranking-freshness');
    const db = getDb();
    const now = Date.now();
    const prevSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';

    try {
      const creds = encrypt(JSON.stringify({ apiKey: 'test-ai-key' }));
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'rf-flush-ai-cfg',
        'test-provider',
        'test-model',
        creds.encrypted,
        creds.nonce,
        now,
        now,
      );

      for (const id of [
        'rf-ai-ready',
        'rf-ai-failed',
        'rf-ai-skipped',
        'rf-ai-disabled',
      ]) {
        await article(id, { score: null });
        markArticleForRankingRefresh(id);
        db.prepare(
          `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
           VALUES (?, 'ai_process', 'queued', ?, 0, 3, ?)`,
        ).run(`job-${id}`, JSON.stringify({ articleId: id }), now);
      }

      expect(await flushRankingRefreshQueue(now + 20_000, 8)).toBe(0);
      expect(
        db.prepare('SELECT COUNT(*) FROM ranking_refresh_queue').pluck().get(),
      ).toBe(4);
      expect(
        db
          .prepare("SELECT COUNT(*) FROM jobs WHERE type = 'jev_process'")
          .pluck()
          .get(),
      ).toBe(0);

      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, analysis_status, processed_at, created_at)
         VALUES ('m-ready', 'rf-ai-ready', 'ready', ?, ?)`,
      ).run(now + 1, now + 1);
      markArticleForRankingRefresh('rf-ai-ready');
      db.prepare(
        "UPDATE jobs SET status = 'completed' WHERE id = 'job-rf-ai-ready'",
      ).run();

      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
         VALUES ('m-failed', 'rf-ai-failed', 'failed', 'Boom', ?, ?)`,
      ).run(now + 1, now + 1);
      db.prepare(
        "UPDATE jobs SET status = 'failed' WHERE id = 'job-rf-ai-failed'",
      ).run();

      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
         VALUES ('m-skipped', 'rf-ai-skipped', 'skipped', 'Empty text', ?, ?)`,
      ).run(now + 1, now + 1);
      db.prepare(
        "UPDATE jobs SET status = 'completed' WHERE id = 'job-rf-ai-skipped'",
      ).run();

      expect(await flushRankingRefreshQueue(now + 20_000, 8)).toBe(3);
      const dispatchedFirstThree = db
        .prepare(
          "SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'jev_process' ORDER BY json_extract(payload, '$.articleId')",
        )
        .pluck()
        .all() as string[];
      expect(dispatchedFirstThree).toEqual([
        'rf-ai-failed',
        'rf-ai-ready',
        'rf-ai-skipped',
      ]);
      expect(
        db
          .prepare('SELECT article_id FROM ranking_refresh_queue')
          .pluck()
          .all(),
      ).toEqual(['rf-ai-disabled']);

      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', 'false', ?)
         ON CONFLICT(key) DO UPDATE SET value = 'false', updated_at = excluded.updated_at`,
      ).run(now + 2);
      expect(await flushRankingRefreshQueue(now + 20_000, 8)).toBe(1);
      expect(
        db.prepare('SELECT COUNT(*) FROM ranking_refresh_queue').pluck().get(),
      ).toBe(0);
    } finally {
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });
});
