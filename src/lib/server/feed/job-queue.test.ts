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

const jevMocks = vi.hoisted(() => ({
  isJevConfigured: vi.fn(() => false),
  isRankingProviderConfigured: vi.fn(() => true),
  processJevArticle: vi.fn(async () => undefined),
}));
const aiMocks = vi.hoisted(() => ({
  processArticle: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock('#lib/server/ai/jev.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#lib/server/ai/jev.ts')>()),
  ...jevMocks,
}));
vi.mock('#lib/server/ai/processor.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#lib/server/ai/processor.ts')>()),
  ...aiMocks,
}));

describe('feed job queue', () => {
  let testDb: TestDbHandle;
  const originalAppSecret = process.env.APP_SECRET;

  beforeAll(() => {
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    testDb = createTestDb('feed-me-maybe-job-queue-');
  });

  beforeEach(async () => {
    testDb.reset();
    const db = testDb.db;
    db.prepare(
      "DELETE FROM app_settings WHERE key LIKE 'provider_cooldown_%' OR key IN ('ai_enabled', 'ai_config_revision')",
    ).run();
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const creds = encrypt(JSON.stringify({ apiKey: 'test-ai-key' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'test-ai-cfg',
      'test-provider',
      'test-model',
      creds.encrypted,
      creds.nonce,
      Date.now(),
      Date.now(),
    );
    jevMocks.isRankingProviderConfigured.mockReturnValue(true);
    jevMocks.processJevArticle.mockReset().mockResolvedValue(undefined);
    aiMocks.processArticle.mockReset().mockResolvedValue(undefined);
  });

  afterAll(() => {
    testDb.cleanup();
    if (originalAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = originalAppSecret;
  });

  it('calculates capped exponential retry delays', async () => {
    const { getRetryDelayMs } = await import('./job-queue');
    expect(getRetryDelayMs(1, { baseMs: 1_000, maxMs: 5_000 })).toBe(1_000);
    expect(getRetryDelayMs(2, { baseMs: 1_000, maxMs: 5_000 })).toBe(2_000);
    expect(getRetryDelayMs(3, { baseMs: 1_000, maxMs: 5_000 })).toBe(4_000);
    expect(getRetryDelayMs(4, { baseMs: 1_000, maxMs: 5_000 })).toBe(5_000);
  });

  it('deduplicates active feed jobs and wakes queued retries', async () => {
    const { enqueueFeedFetch } = await import('./job-queue');
    const first = enqueueFeedFetch('feed-1', { now: 10_000 });
    const second = enqueueFeedFetch('feed-1', { now: 20_000 });

    expect(second.id).toBe(first.id);
    expect(second.status).toBe('queued');

    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    db.prepare(
      'UPDATE jobs SET scheduled_at = ?, error_message = ? WHERE id = ?',
    ).run(90_000, 'temporary error', first.id);
    const woken = enqueueFeedFetch('feed-1', { force: true, now: 30_000 });
    const row = db
      .prepare(
        'SELECT scheduled_at, error_message, payload FROM jobs WHERE id = ?',
      )
      .get(first.id) as {
      scheduled_at: number;
      error_message: string;
      payload: string;
    };

    expect(woken.id).toBe(first.id);
    expect(row.scheduled_at).toBe(30_000);
    expect(row.error_message).toBe('');
    expect(JSON.parse(row.payload).force).toBe(true);
  });

  it('leaves queued AI work paused until background processing is re-enabled', async () => {
    const { enqueueAiProcess, getNextQueuedJobAt, getJob, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const job = enqueueAiProcess('paused-ai-article', { now })!;
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', 'false', ?)
       ON CONFLICT(key) DO UPDATE SET value = 'false', updated_at = excluded.updated_at`,
    ).run(now);

    expect(getNextQueuedJobAt()).toBeNull();
    expect(await runDueJobs({ now, maxJobs: 1 })).toMatchObject({
      processed: 0,
      completed: 0,
    });
    expect(getJob(job.id)).toMatchObject({
      status: 'queued',
      attempts: 0,
    });
    expect(aiMocks.processArticle).not.toHaveBeenCalled();

    db.prepare(
      `UPDATE app_settings SET value = 'true', updated_at = ? WHERE key = 'ai_enabled'`,
    ).run(now + 1);
    expect(await runDueJobs({ now: now + 1, maxJobs: 1 })).toMatchObject({
      processed: 1,
      completed: 1,
    });
    expect(aiMocks.processArticle).toHaveBeenCalledWith('paused-ai-article', {
      isFinalAttempt: false,
      isManual: expect.any(Function),
      signal: expect.any(AbortSignal),
    });
  });

  it('runs a bounded set of feed fetches concurrently', async () => {
    const { enqueueFeedFetch, runDueJobs } = await import('./job-queue');
    const ingester = await import('./ingester');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ingest = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async () => {
        await gate;
        return { success: true, articlesFound: 0, articlesNew: 0 };
      });
    for (const id of ['one', 'two', 'three', 'four']) enqueueFeedFetch(id);
    const result = runDueJobs({ maxJobs: 4 });
    try {
      await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(3));
    } finally {
      release();
      await result;
      ingest.mockRestore();
    }
    expect(await result).toMatchObject({ processed: 4, completed: 4 });
  });

  it('claims the requested feed job ahead of older unrelated work', async () => {
    const { enqueueFeedFetch, getJob, runDueJobs } =
      await import('./job-queue');
    const ingester = await import('./ingester');
    const ingest = vi.spyOn(ingester, 'ingestFeed').mockResolvedValue({
      success: true,
      articlesFound: 0,
      articlesNew: 0,
    });
    try {
      enqueueFeedFetch('older-unrelated', { now: 10_000 });
      const requested = enqueueFeedFetch('requested-feed', { now: 20_000 });

      await runDueJobs({ now: 30_000, maxJobs: 1, jobId: requested.id });

      expect(ingest).toHaveBeenCalledTimes(1);
      expect(ingest).toHaveBeenCalledWith(
        expect.objectContaining({ feedId: 'requested-feed' }),
      );
      expect(getJob(requested.id)?.status).toBe('completed');
      expect(getJob(enqueueFeedFetch('older-unrelated').id)?.status).toBe(
        'queued',
      );
    } finally {
      ingest.mockRestore();
    }
  });

  it('starts a refresh while an active one-job batch is waiting on scoring', async () => {
    const { enqueueAiProcess, enqueueFeedFetch, runDueJobs } =
      await import('./job-queue');
    const ingester = await import('./ingester');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    aiMocks.processArticle.mockImplementation(() => gate);
    const ingest = vi.spyOn(ingester, 'ingestFeed').mockResolvedValue({
      success: true,
      articlesFound: 0,
      articlesNew: 0,
    });
    enqueueAiProcess('pending-article');
    const batch = runDueJobs({ maxJobs: 1 });
    try {
      await vi.waitFor(() =>
        expect(aiMocks.processArticle).toHaveBeenCalledTimes(1),
      );
      enqueueFeedFetch('critical-refresh');
      expect(runDueJobs({ maxJobs: 1 })).toBe(batch);
      await vi.waitFor(() =>
        expect(ingest).toHaveBeenCalledWith(
          expect.objectContaining({ feedId: 'critical-refresh' }),
        ),
      );
    } finally {
      release();
      await batch;
      ingest.mockRestore();
    }
    expect(await batch).toMatchObject({ processed: 2, completed: 2 });
  });

  it('keeps an upstream retry deadline and stops permanent feed failures', async () => {
    const { enqueueFeedFetch, runDueJobs, getJob } =
      await import('./job-queue');
    const ingester = await import('./ingester');
    const retryAt = Date.now() + 120_000;
    const ingest = vi
      .spyOn(ingester, 'ingestFeed')
      .mockResolvedValueOnce({
        success: false,
        articlesFound: 0,
        articlesNew: 0,
        error: 'Rate limited',
        retryAt,
      })
      .mockResolvedValueOnce({
        success: false,
        articlesFound: 0,
        articlesNew: 0,
        error: 'Gone',
        permanentFailure: true,
      });
    try {
      const limited = enqueueFeedFetch('limited');
      expect((await runDueJobs({ maxJobs: 1 })).retried).toBe(1);
      expect(enqueueFeedFetch('limited').scheduledAt).toBe(retryAt);
      expect(enqueueFeedFetch('limited', { force: true }).scheduledAt).toBe(
        retryAt,
      );
      expect(getJob(limited.id)?.status).toBe('queued');

      const removed = enqueueFeedFetch('removed');
      expect((await runDueJobs({ maxJobs: 1 })).failed).toBe(1);
      expect(getJob(removed.id)).toMatchObject({
        status: 'failed',
        attempts: 1,
      });
    } finally {
      ingest.mockRestore();
    }
  });

  it.each([401, 429] as const)(
    'pauses the affected scoring lane after HTTP %s',
    async (status) => {
      const {
        enqueueAiProcess,
        runDueJobs,
        getJob,
        getNextQueuedJobAt,
        MAX_CONCURRENT_AI_PROCESS,
      } = await import('./job-queue');
      const { ProviderHttpError } =
        await import('#lib/server/ai/provider-error.ts');
      const retryAt = Date.now() + 120_000;
      const providerError = new Error('Wrapped request failure', {
        cause: new ProviderHttpError(
          'Provider rejected request',
          status,
          retryAt,
        ),
      });
      for (let i = 0; i < MAX_CONCURRENT_AI_PROCESS; i += 1) {
        aiMocks.processArticle.mockRejectedValueOnce(providerError);
      }
      const queuedJobs = Array.from(
        { length: MAX_CONCURRENT_AI_PROCESS + 1 },
        (_, i) => enqueueAiProcess(`lane-pause-${status}-${i}`)!,
      );
      const first = queuedJobs[0];
      const overflow = queuedJobs[MAX_CONCURRENT_AI_PROCESS];
      await runDueJobs({ maxJobs: MAX_CONCURRENT_AI_PROCESS + 2 });

      expect(aiMocks.processArticle).toHaveBeenCalledTimes(
        MAX_CONCURRENT_AI_PROCESS,
      );
      expect(getJob(first.id)).toMatchObject({
        status: status === 401 ? 'failed' : 'queued',
        attempts: 1,
      });
      expect(getJob(overflow.id)).toMatchObject({
        status: 'queued',
        attempts: 0,
      });
      expect(getNextQueuedJobAt()).toBe(retryAt);
      expect((await runDueJobs({ maxJobs: 4 })).processed).toBe(0);
    },
  );

  it('recovers abandoned processing jobs and fetch logs', async () => {
    const { FEED_FETCH_LEASE_MS, getRetryDelayMs, recoverAbandonedJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 10_000_000;
    const startedAt = now - FEED_FETCH_LEASE_MS - 1;

    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-recover', 'https://example.com/feed', now, now);
    db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'job-recover',
      'feed_fetch',
      'processing',
      JSON.stringify({ feedId: 'feed-recover' }),
      1,
      4,
      startedAt,
      startedAt,
    );
    db.prepare(
      'INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run('log-recover', 'feed-recover', 'fetching', startedAt, startedAt);

    const result = recoverAbandonedJobs(now);
    const job = db
      .prepare(
        'SELECT status, scheduled_at, started_at, error_message FROM jobs WHERE id = ?',
      )
      .get('job-recover') as {
      status: string;
      scheduled_at: number;
      started_at: number | null;
      error_message: string;
    };
    const log = db
      .prepare(
        'SELECT status, completed_at, error_message FROM feed_fetch_logs WHERE id = ?',
      )
      .get('log-recover') as {
      status: string;
      completed_at: number;
      error_message: string;
    };
    const feed = db
      .prepare(
        'SELECT error_count, last_fetch_status, last_error FROM feeds WHERE id = ?',
      )
      .get('feed-recover') as {
      error_count: number;
      last_fetch_status: string;
      last_error: string;
    };

    expect(result.jobsRequeued).toBe(1);
    expect(result.jobsFailed).toBe(0);
    expect(result.fetchLogsRecovered).toBe(1);
    expect(job.status).toBe('queued');
    expect(job.scheduled_at).toBe(now + getRetryDelayMs(1));
    expect(job.started_at).toBeNull();
    expect(job.error_message).toContain('lease expired');
    expect(log.status).toBe('error');
    expect(log.completed_at).toBe(now);
    expect(log.error_message).toContain('lease expired');
    expect(feed.error_count).toBe(1);
    expect(feed.last_fetch_status).toBe('error');
  });

  it('retries failed jobs and eventually marks them failed', async () => {
    const { runDueJobs } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'job-unsupported',
      'unsupported',
      'queued',
      '{}',
      0,
      2,
      now - 1,
      now - 1,
    );

    const first = await runDueJobs({ now, maxJobs: 1 });
    const retried = db
      .prepare(
        'SELECT status, attempts, scheduled_at, error_message FROM jobs WHERE id = ?',
      )
      .get('job-unsupported') as {
      status: string;
      attempts: number;
      scheduled_at: number;
      error_message: string;
    };
    expect(first.retried).toBe(1);
    expect(retried.status).toBe('queued');
    expect(retried.attempts).toBe(1);
    expect(retried.scheduled_at).toBeGreaterThan(now);
    expect(retried.error_message).toContain('Unsupported job type');

    db.prepare('UPDATE jobs SET scheduled_at = ? WHERE id = ?').run(
      Date.now() - 1,
      'job-unsupported',
    );
    const second = await runDueJobs({ maxJobs: 1 });
    const failed = db
      .prepare('SELECT status, attempts, completed_at FROM jobs WHERE id = ?')
      .get('job-unsupported') as {
      status: string;
      attempts: number;
      completed_at: number | null;
    };
    expect(second.failed).toBe(1);
    expect(failed.status).toBe('failed');
    expect(failed.attempts).toBe(2);
    expect(failed.completed_at).not.toBeNull();
  });

  it('backfills missing scores except failed, active, or completed backfill jobs', async () => {
    const { enqueueJevBackfill, JEV_PROCESS_JOB_TYPE } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 50_000;

    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-jev-backfill', 'https://example.com/jev', now, now);

    const article = db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, jev_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    article.run(
      'jev-new-1',
      'feed-jev-backfill',
      'https://example.com/1',
      'One',
      null,
      now,
      now,
      now,
    );
    article.run(
      'jev-terminal',
      'feed-jev-backfill',
      'https://example.com/2',
      'Two',
      null,
      now + 1,
      now + 1,
      now + 1,
    );
    article.run(
      'jev-completed',
      'feed-jev-backfill',
      'https://example.com/3',
      'Three',
      null,
      now + 2,
      now + 2,
      now + 2,
    );
    article.run(
      'jev-scored',
      'feed-jev-backfill',
      'https://example.com/4',
      'Four',
      72,
      now + 3,
      now + 3,
      now + 3,
    );
    article.run(
      'jev-new-2',
      'feed-jev-backfill',
      'https://example.com/5',
      'Five',
      null,
      now + 4,
      now + 4,
      now + 4,
    );
    article.run(
      'jev-completed-backfill',
      'feed-jev-backfill',
      'https://example.com/6',
      'Six',
      null,
      now + 5,
      now + 5,
      now + 5,
    );
    article.run(
      'jev-active',
      'feed-jev-backfill',
      'https://example.com/7',
      'Seven',
      null,
      now + 6,
      now + 6,
      now + 6,
    );

    const insertPriorJob = db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at) VALUES (?, ?, ?, ?, 1, 4, ?)',
    );
    insertPriorJob.run(
      'job-jev-terminal',
      JEV_PROCESS_JOB_TYPE,
      'failed',
      JSON.stringify({ articleId: 'jev-terminal' }),
      now,
    );
    insertPriorJob.run(
      'job-jev-completed',
      JEV_PROCESS_JOB_TYPE,
      'completed',
      JSON.stringify({ articleId: 'jev-completed' }),
      now,
    );
    insertPriorJob.run(
      'job-jev-completed-backfill',
      JEV_PROCESS_JOB_TYPE,
      'completed',
      JSON.stringify({ articleId: 'jev-completed-backfill', backfill: true }),
      now,
    );
    insertPriorJob.run(
      'job-jev-active',
      JEV_PROCESS_JOB_TYPE,
      'processing',
      JSON.stringify({ articleId: 'jev-active' }),
      now,
    );

    const queued = enqueueJevBackfill({ now, limit: 10 });
    const jobs = db
      .prepare(
        "SELECT json_extract(payload, '$.articleId') AS article_id FROM jobs WHERE type = ? AND status = 'queued' ORDER BY created_at, id",
      )
      .all(JEV_PROCESS_JOB_TYPE) as Array<{ article_id: string }>;

    expect(queued).toBe(3);
    expect(jobs.map(({ article_id }) => article_id).sort()).toEqual([
      'jev-completed',
      'jev-new-1',
      'jev-new-2',
    ]);
  });

  it('waits for active enrichment and skips archived articles during backfill', async () => {
    const {
      AI_PROCESS_JOB_TYPE,
      enqueueJevBackfill,
      enqueueJevProcess,
      JEV_PROCESS_JOB_TYPE,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 55_000;

    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-ai-backfill', 'https://example.com/ai-backfill', now, now);

    const article = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, hidden, rejected, jev_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    );
    for (const [id, hidden, rejected] of [
      ['ai-queued', 0, 0],
      ['ai-processing', 0, 0],
      ['ai-failed', 0, 0],
      ['hidden-archive', 1, 0],
      ['rejected-archive', 0, 1],
      ['visible-article', 0, 0],
    ] as const) {
      article.run(
        id,
        'feed-ai-backfill',
        `https://example.com/${id}`,
        id,
        hidden,
        rejected,
        now,
        now,
        now,
      );
    }

    const insertJob = db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at) VALUES (?, ?, ?, ?, 0, 4, ?)',
    );
    insertJob.run(
      'ai-queued-job',
      AI_PROCESS_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'ai-queued' }),
      now,
    );
    insertJob.run(
      'ai-processing-job',
      AI_PROCESS_JOB_TYPE,
      'processing',
      JSON.stringify({ articleId: 'ai-processing' }),
      now,
    );
    insertJob.run(
      'ai-failed-job',
      AI_PROCESS_JOB_TYPE,
      'failed',
      JSON.stringify({ articleId: 'ai-failed' }),
      now,
    );

    expect(enqueueJevProcess('hidden-archive', { now })).toBeNull();
    expect(enqueueJevProcess('rejected-archive', { now })).toBeNull();
    expect(enqueueJevBackfill({ now, limit: 10 })).toBe(2);
    const queuedIds = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId') AS article_id
         FROM jobs WHERE type = ? AND status = 'queued'
         ORDER BY article_id`,
      )
      .all(JEV_PROCESS_JOB_TYPE) as Array<{ article_id: string }>;
    expect(queuedIds.map((row) => row.article_id)).toEqual([
      'ai-failed',
      'visible-article',
    ]);
  });

  it('backfills active AI articles while AI processing is disabled', async () => {
    const { AI_PROCESS_JOB_TYPE, enqueueJevBackfill, JEV_PROCESS_JOB_TYPE } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 60_000;

    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-ai-paused', 'https://example.com/ai-paused', now, now);
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'ai-paused-article',
      'feed-ai-paused',
      'https://example.com/ai-paused/article',
      'Paused enrichment',
      now,
      now,
      now,
    );
    db.prepare(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(now);
    db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at) VALUES (?, ?, ?, ?, 0, 4, ?)',
    ).run(
      'ai-paused-job',
      AI_PROCESS_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'ai-paused-article' }),
      now,
    );

    expect(enqueueJevBackfill({ now })).toBe(1);
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = ? AND json_extract(payload, '$.articleId') = ?",
        )
        .get(JEV_PROCESS_JOB_TYPE, 'ai-paused-article'),
    ).toEqual({ status: 'queued' });
  });

  it('allows one cooled down recovery for a failed Jev backfill', async () => {
    const { enqueueJevBackfill, JEV_PROCESS_JOB_TYPE } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 10_000_000;
    const cooldown = 60 * 60 * 1000;

    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-jev-recovery', 'https://example.com/jev-recovery', now, now);
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'jev-recovery-article',
      'feed-jev-recovery',
      'https://example.com/jev-recovery/article',
      'Failed enrichment',
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at, completed_at) VALUES (?, ?, ?, ?, 4, 4, ?, ?)',
    ).run(
      'jev-original-failure',
      JEV_PROCESS_JOB_TYPE,
      'failed',
      JSON.stringify({ articleId: 'jev-recovery-article', backfill: true }),
      now - cooldown - 1,
      now - cooldown - 1,
    );

    expect(enqueueJevBackfill({ now })).toBe(1);
    const recovery = db
      .prepare(
        "SELECT id, payload FROM jobs WHERE type = ? AND status = 'queued' AND json_extract(payload, '$.articleId') = ?",
      )
      .get(JEV_PROCESS_JOB_TYPE, 'jev-recovery-article') as {
      id: string;
      payload: string;
    };
    expect(JSON.parse(recovery.payload)).toMatchObject({
      articleId: 'jev-recovery-article',
      backfill: true,
      backfillRecovery: true,
    });

    db.prepare(
      "UPDATE jobs SET status = 'failed', completed_at = ? WHERE id = ?",
    ).run(now, recovery.id);
    expect(enqueueJevBackfill({ now: now + cooldown + 1 })).toBe(0);
  });

  it('bounds Jev backfill to four active jobs and deduplicates repeated runs', async () => {
    const { enqueueJevBackfill, JEV_PROCESS_JOB_TYPE } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 70_000;

    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-jev-bound', 'https://example.com/bound', now, now);
    const article = db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (let index = 1; index <= 6; index += 1) {
      article.run(
        `jev-bound-${index}`,
        'feed-jev-bound',
        `https://example.com/bound/${index}`,
        `Article ${index}`,
        now + index,
        now + index,
        now + index,
      );
    }

    expect(enqueueJevBackfill({ now })).toBe(4);
    expect(enqueueJevBackfill({ now: now + 1 })).toBe(0);

    const jobs = db
      .prepare(
        "SELECT json_extract(payload, '$.articleId') AS id FROM jobs WHERE type = ? ORDER BY id",
      )
      .all(JEV_PROCESS_JOB_TYPE);
    expect(jobs).toEqual([
      { id: 'jev-bound-3' },
      { id: 'jev-bound-4' },
      { id: 'jev-bound-5' },
      { id: 'jev-bound-6' },
    ]);
  });

  it('recovers expired Jev leases and fails jobs that exhausted their attempts', async () => {
    const { getRetryDelayMs, JEV_PROCESS_LEASE_MS, recoverAbandonedJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 20_000_000;
    const startedAt = now - JEV_PROCESS_LEASE_MS - 1;
    const insert = db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insert.run(
      'jev-recoverable',
      'jev_process',
      'processing',
      JSON.stringify({ articleId: 'article-recoverable' }),
      1,
      4,
      startedAt,
      startedAt,
    );
    insert.run(
      'jev-exhausted',
      'jev_process',
      'processing',
      JSON.stringify({ articleId: 'article-exhausted' }),
      4,
      4,
      startedAt,
      startedAt,
    );

    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-jev-recovery', 'https://example.com/recovery', now, now);
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'article-exhausted',
      'feed-jev-recovery',
      'https://example.com/recovery/exhausted',
      'Exhausted article',
      now,
      now,
      now,
    );

    const recovered = recoverAbandonedJobs(now);
    const jobs = db
      .prepare(
        'SELECT id, status, scheduled_at, started_at, completed_at FROM jobs WHERE id IN (?, ?) ORDER BY id',
      )
      .all('jev-exhausted', 'jev-recoverable') as Array<{
      id: string;
      status: string;
      scheduled_at: number | null;
      started_at: number | null;
      completed_at: number | null;
    }>;

    expect(recovered.jobsRequeued).toBe(1);
    expect(recovered.jobsFailed).toBe(1);
    expect(jobs).toEqual([
      {
        id: 'jev-exhausted',
        status: 'failed',
        scheduled_at: null,
        started_at: null,
        completed_at: now,
      },
      {
        id: 'jev-recoverable',
        status: 'queued',
        scheduled_at: now + getRetryDelayMs(1),
        started_at: null,
        completed_at: null,
      },
    ]);

    const { enqueueJevBackfill } = await import('./job-queue');
    expect(enqueueJevBackfill({ now: now + 1 })).toBe(0);
    const jevJobs = db
      .prepare("SELECT COUNT(*) AS count FROM jobs WHERE type = 'jev_process'")
      .get() as { count: number };
    expect(jevJobs.count).toBe(2);
  });

  it('retries Jev failures and stops after the configured attempt limit', async () => {
    const { runDueJobs } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-jev-retry', 'https://example.com/retry', now, now);
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'article-retry',
      'feed-jev-retry',
      'https://example.com/retry/article',
      'Retry article',
      now,
      now,
      now,
    );
    jevMocks.processJevArticle.mockRejectedValue(new Error('Jev unavailable'));
    db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'jev-retry',
      'jev_process',
      'queued',
      JSON.stringify({ articleId: 'article-retry' }),
      0,
      2,
      now - 1,
      now - 1,
    );

    const first = await runDueJobs({ now, maxJobs: 1 });
    let job = db
      .prepare('SELECT status, attempts, error_message FROM jobs WHERE id = ?')
      .get('jev-retry') as {
      status: string;
      attempts: number;
      error_message: string;
    };
    expect(first.retried).toBe(1);
    expect(job.status).toBe('queued');
    expect(job.attempts).toBe(1);
    expect(job.error_message).toBe('Jev unavailable');

    db.prepare('UPDATE jobs SET scheduled_at = ? WHERE id = ?').run(
      Date.now() - 1,
      'jev-retry',
    );
    const second = await runDueJobs({ maxJobs: 1 });
    job = db
      .prepare('SELECT status, attempts, error_message FROM jobs WHERE id = ?')
      .get('jev-retry') as {
      status: string;
      attempts: number;
      error_message: string;
    };
    expect(second.failed).toBe(1);
    expect(job.status).toBe('failed');
    expect(job.attempts).toBe(2);
    expect(job.error_message).toBe('Jev unavailable');
  });

  it('keeps a Jev retry schedule and allows an explicit refresh for scored articles', async () => {
    const { enqueueJevBackfill, enqueueJevProcess, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-jev-refresh', 'https://example.com/refresh', now, now);
    const insertArticle = db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, jev_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertArticle.run(
      'article-pending-retry',
      'feed-jev-refresh',
      'https://example.com/refresh/retry',
      'Pending retry',
      null,
      now,
      now,
      now,
    );
    insertArticle.run(
      'article-scored-refresh',
      'feed-jev-refresh',
      'https://example.com/refresh/scored',
      'Scored refresh',
      83,
      now + 1,
      now + 1,
      now + 1,
    );

    const retryAt = now + 60_000;
    db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at, error_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'jev-future-retry',
      'jev_process',
      'queued',
      JSON.stringify({ articleId: 'article-pending-retry' }),
      1,
      4,
      retryAt,
      now,
      'temporary Jev failure',
    );

    expect(enqueueJevBackfill({ now: now + 1 })).toBe(0);
    const retry = db
      .prepare('SELECT scheduled_at, error_message FROM jobs WHERE id = ?')
      .get('jev-future-retry') as {
      scheduled_at: number;
      error_message: string;
    };
    expect(retry.scheduled_at).toBe(retryAt);
    expect(retry.error_message).toBe('temporary Jev failure');

    const refresh = enqueueJevProcess('article-scored-refresh', {
      now: now - 1,
    });
    expect(refresh).not.toBeNull();
    const result = await runDueJobs({ now, maxJobs: 1 });
    expect(result.completed).toBe(1);
    expect(jevMocks.processJevArticle).toHaveBeenCalledWith(
      'article-scored-refresh',
    );
  });

  it('leaves Jev jobs queued while Jev is unconfigured and hides them from scheduling', async () => {
    const { enqueueJevBackfill, getNextQueuedJobAt, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    jevMocks.isRankingProviderConfigured.mockReturnValue(false);
    db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at) VALUES (?, ?, ?, ?, 0, 4, ?, ?)',
    ).run(
      'jev-unconfigured',
      'jev_process',
      'queued',
      JSON.stringify({ articleId: 'article-unconfigured' }),
      now - 1,
      now - 1,
    );

    expect(enqueueJevBackfill({ now })).toBe(0);
    expect(getNextQueuedJobAt()).toBeNull();
    const result = await runDueJobs({ now, maxJobs: 1 });
    const job = db
      .prepare('SELECT status, attempts FROM jobs WHERE id = ?')
      .get('jev-unconfigured') as { status: string; attempts: number };

    expect(result.processed).toBe(0);
    expect(job).toEqual({ status: 'queued', attempts: 0 });
    expect(jevMocks.processJevArticle).not.toHaveBeenCalled();
  });

  it('prioritizes non-Jev work and caps Jev executions per worker run', async () => {
    const { AI_PROCESS_JOB_TYPE, JEV_PROCESS_JOB_TYPE, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-jev-fair', 'https://example.com/fair', now, now);
    const insertArticle = db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const insert = db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at) VALUES (?, ?, ?, ?, 0, 4, ?, ?)',
    );
    for (let index = 1; index <= 8; index += 1) {
      insertArticle.run(
        `jev-fair-article-${index}`,
        'feed-jev-fair',
        `https://example.com/fair/${index}`,
        `Jev article ${index}`,
        now + index,
        now + index,
        now + index,
      );
      insert.run(
        `jev-fair-${index}`,
        JEV_PROCESS_JOB_TYPE,
        'queued',
        JSON.stringify({ articleId: `jev-fair-article-${index}` }),
        now - 10,
        now - 100 + index,
      );
    }
    insertArticle.run(
      'ai-fair-article',
      'feed-jev-fair',
      'https://example.com/fair/ai',
      'AI article',
      now + 9,
      now + 9,
      now + 9,
    );
    insert.run(
      'ai-fair-1',
      AI_PROCESS_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'ai-fair-article' }),
      now - 10,
      now,
    );

    const result = await runDueJobs({ now, maxJobs: 5 });
    const jevCompleted = db
      .prepare(
        "SELECT COUNT(*) AS count FROM jobs WHERE type = ? AND status = 'completed'",
      )
      .get(JEV_PROCESS_JOB_TYPE) as { count: number };
    const ai = db
      .prepare('SELECT status FROM jobs WHERE id = ?')
      .get('ai-fair-1') as { status: string };

    expect(result.completed).toBe(5);
    expect(ai.status).toBe('completed');
    expect(jevCompleted.count).toBeLessThanOrEqual(4);
    expect(jevCompleted.count).toBeGreaterThan(0);
  });

  it('counts failed Jev attempts against the per-run execution cap', async () => {
    const { JEV_PROCESS_JOB_TYPE, runDueJobs } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-jev-fail-cap', 'https://example.com/fail-cap', now, now);
    const insertArticle = db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const insertJob = db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at) VALUES (?, ?, ?, ?, 0, 4, ?, ?)',
    );
    for (let index = 1; index <= 8; index += 1) {
      const articleId = `jev-fail-cap-${index}`;
      insertArticle.run(
        articleId,
        'feed-jev-fail-cap',
        `https://example.com/fail-cap/${index}`,
        `Failing Jev article ${index}`,
        now + index,
        now + index,
        now + index,
      );
      insertJob.run(
        `job-${articleId}`,
        JEV_PROCESS_JOB_TYPE,
        'queued',
        JSON.stringify({ articleId }),
        now - 1,
        now - 100 + index,
      );
    }
    jevMocks.processJevArticle.mockRejectedValue(
      new Error('provider unavailable'),
    );

    const result = await runDueJobs({ now, maxJobs: 24 });
    const jobs = db
      .prepare('SELECT status, attempts FROM jobs WHERE type = ? ORDER BY id')
      .all(JEV_PROCESS_JOB_TYPE) as Array<{
      status: string;
      attempts: number;
    }>;

    expect(result.processed).toBe(4);
    expect(result.retried).toBe(4);
    expect(jevMocks.processJevArticle).toHaveBeenCalledTimes(4);
    expect(jobs.filter(({ attempts }) => attempts === 1)).toHaveLength(4);
    expect(jobs.filter(({ attempts }) => attempts === 0)).toHaveLength(4);
  });

  it('preserves retry backoff on feedback wakeups, skips unconfigured AI, and enforces permanent truncations', async () => {
    const {
      enqueueAiProcess,
      enqueueJevProcess,
      getJob,
      getNextQueuedJobAt,
      runDueJobs,
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
    } = await import('./job-queue');
    const { AiTruncationError } = await import('#lib/server/ai/client.ts');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const backoffAt = now + 90_000;

    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-backoff', 'https://example.com/backoff', now, now);
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'backoff-article',
      'feed-backoff',
      'https://example.com/backoff/1',
      'Backoff article',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('jev-backoff', ?, 'queued', ?, 1, 4, ?, ?)`,
    ).run(
      JEV_PROCESS_JOB_TYPE,
      JSON.stringify({ articleId: 'backoff-article' }),
      backoffAt,
      now - 1000,
    );

    const woken = enqueueJevProcess('backoff-article', { feedback: true, now });
    expect(woken?.scheduledAt).toBe(backoffAt);

    const retryAt = now + 45_000;
    jevMocks.processJevArticle.mockRejectedValueOnce(
      new ProviderHttpError('Too many requests', 429, retryAt),
    );
    db.prepare('UPDATE jobs SET scheduled_at = ? WHERE id = ?').run(
      now - 1,
      'jev-backoff',
    );
    await runDueJobs({ now, maxJobs: 1 });
    expect(getJob('jev-backoff')?.result).toEqual({ retryAt });

    db.prepare('DELETE FROM provider_configs').run();
    const unconfiguredAi = enqueueAiProcess('unconfigured-ai', { now })!;
    expect(getNextQueuedJobAt()).toBeGreaterThanOrEqual(
      Math.max(now + 60_000, retryAt),
    );
    expect(getNextQueuedJobAt()).toBeLessThanOrEqual(Date.now() + 60_000);
    await runDueJobs({ now, maxJobs: 1 });
    expect(getJob(unconfiguredAi.id)?.status).toBe('queued');
    expect(aiMocks.processArticle).not.toHaveBeenCalled();

    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const creds = encrypt(JSON.stringify({ apiKey: 'test-ai-key' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'restored-ai',
      'test-provider',
      'test-model',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );
    aiMocks.processArticle.mockRejectedValueOnce(
      new AiTruncationError('Truncated completion'),
    );
    await runDueJobs({ now, maxJobs: 1 });
    expect(getJob(unconfiguredAi.id)).toMatchObject({
      status: 'failed',
      attempts: 1,
    });
    expect(AI_PROCESS_JOB_TYPE).toBe('ai_process');
  });

  it('prevents poller spins at Jev capacity and prunes sessions and non-backfill ranking jobs', async () => {
    const {
      DEFAULT_JEV_QUEUE_CAPACITY,
      enqueueJevProcess,
      getNextQueuedJobAt,
      JEV_PROCESS_JOB_TYPE,
    } = await import('./job-queue');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const old = now - 31 * 24 * 60 * 60 * 1000;

    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-cap', 'https://example.com/cap', now, now);
    for (let i = 0; i <= DEFAULT_JEV_QUEUE_CAPACITY; i += 1) {
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        `cap-${i}`,
        'feed-cap',
        `https://example.com/cap/${i}`,
        `Cap ${i}`,
        now,
        now,
        now,
      );
      if (i < DEFAULT_JEV_QUEUE_CAPACITY) {
        const j = enqueueJevProcess(`cap-${i}`, { now })!;
        db.prepare('UPDATE jobs SET scheduled_at = ? WHERE id = ?').run(
          now + 60_000,
          j.id,
        );
      }
    }
    db.prepare(
      `INSERT INTO ranking_refresh_queue (article_id, requested_revision, heuristic_revision, not_before, created_at)
       VALUES (?, 1, 1, ?, ?)`,
    ).run(`cap-${DEFAULT_JEV_QUEUE_CAPACITY}`, now - 5_000, now - 5_000);

    // Must wait on future Jev job instead of spinning immediately on full capacity.
    expect(getNextQueuedJobAt()).toBe(now + 60_000);

    db.prepare(
      'INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    ).run('expired-sess', 'admin', old, now - 1);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, completed_at, created_at)
       VALUES ('old-feedback-jev', ?, 'completed', ?, 1, 4, ?, ?),
              ('old-backfill-tombstone', ?, 'completed', ?, 1, 4, ?, ?)`,
    ).run(
      JEV_PROCESS_JOB_TYPE,
      JSON.stringify({ articleId: 'cap-0', feedback: true }),
      old,
      old,
      JEV_PROCESS_JOB_TYPE,
      JSON.stringify({ articleId: 'cap-0', backfill: true }),
      old,
      old,
    );

    pruneOperationalHistory(now);

    expect(
      db.prepare('SELECT id FROM sessions WHERE id = ?').get('expired-sess'),
    ).toBeUndefined();
    expect(
      db.prepare('SELECT id FROM jobs WHERE id = ?').get('old-feedback-jev'),
    ).toBeUndefined();
    expect(
      db
        .prepare('SELECT id FROM jobs WHERE id = ?')
        .get('old-backfill-tombstone'),
    ).toBeDefined();
  });

  it('skips paused feeds when enqueueing or executing AI and Jev jobs', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      enqueueAiProcess,
      enqueueAiBackfill,
      enqueueJevProcess,
      enqueueJevBackfill,
      runDueJobs,
      getJob,
    } = await import('./job-queue');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run(
      'feed-paused-jq',
      'https://paused-jq.example.com/rss',
      'Paused',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('paused-jq-art', 'feed-paused-jq', 'https://paused-jq.example.com/1', 'Paused Art', 'Summary text long enough', 'Detailed body content long enough for AI analysis.', ?, ?, ?)`,
    ).run(now, now, now);

    expect(enqueueAiProcess('paused-jq-art', { now })).toBeNull();
    expect(enqueueJevProcess('paused-jq-art', { now })).toBeNull();
    expect(enqueueJevBackfill({ now })).toBe(0);
    expect(enqueueAiBackfill({ now })).toBe(0);

    // Cleared articles in an enabled feed are also skipped
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-cleared-jq',
      'https://cleared-jq.example.com/rss',
      'Cleared Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, cleared_at, fetched_at, created_at, updated_at)
       VALUES ('cleared-jq-art', 'feed-cleared-jq', 'https://cleared-jq.example.com/1', 'Cleared Art', 'Summary text', 'Body text', ?, ?, ?, ?)`,
    ).run(now, now, now, now);
    expect(enqueueAiProcess('cleared-jq-art', { now })).toBeNull();
    expect(enqueueJevProcess('cleared-jq-art', { now })).toBeNull();

    // Pre-existing queued jobs for paused feed or cleared article are skipped cleanly at execution
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('prequeued-paused-ai', 'ai_process', 'queued', ?, 0, 3, ?, ?),
              ('prequeued-cleared-ai', 'ai_process', 'queued', ?, 0, 3, ?, ?)`,
    ).run(
      JSON.stringify({ articleId: 'paused-jq-art' }),
      now,
      now,
      JSON.stringify({ articleId: 'cleared-jq-art' }),
      now,
      now,
    );
    await runDueJobs({ now: now + 1, maxJobs: 5 });
    expect(aiMocks.processArticle).not.toHaveBeenCalledWith('paused-jq-art');
    expect(aiMocks.processArticle).not.toHaveBeenCalledWith('cleared-jq-art');
    expect(getJob('prequeued-paused-ai')?.status).toBe('completed');
    expect(getJob('prequeued-cleared-ai')?.status).toBe('completed');
  });

  it('evicts unclaimable targetedFeedJobIds so deferred or processing feed jobs never block AI or Jev jobs', async () => {
    const { enqueueAiProcess, enqueueFeedFetch, getJob, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const deferred = enqueueFeedFetch('feed-deferred-target', { now });
    db.prepare('UPDATE jobs SET scheduled_at = ? WHERE id = ?').run(
      now + 120_000,
      deferred.id,
    );
    const aiJob = enqueueAiProcess('ai-behind-deferred', { now })!;

    const result = await runDueJobs({
      now,
      maxJobs: 2,
      jobId: deferred.id,
    });
    expect(result.completed).toBe(1);
    expect(getJob(deferred.id)?.status).toBe('queued');
    expect(getJob(aiJob.id)?.status).toBe('completed');
    expect(aiMocks.processArticle).toHaveBeenCalledWith('ai-behind-deferred', {
      isFinalAttempt: false,
      isManual: expect.any(Function),
      signal: expect.any(AbortSignal),
    });
  });

  it('separates feed budget from AI/Jev budget and prioritizes fresh feed fetches over retries', async () => {
    const {
      enqueueAiProcess,
      enqueueFeedFetch,
      FEED_FETCH_JOB_TYPE,
      getJob,
      runDueJobs,
    } = await import('./job-queue');
    const ingester = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_000_000;

    const fetchedOrder: string[] = [];
    const ingest = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        fetchedOrder.push(feedId);
        return { success: true, articlesFound: 0, articlesNew: 0 };
      });

    try {
      for (let i = 1; i <= 5; i += 1) {
        enqueueAiProcess(`ai-starve-${i}`, { now: now - 500 + i });
      }
      // Older retry job (attempts = 1) vs newer fresh job (attempts = 0)
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('retry-feed', ?, 'queued', ?, 1, 4, ?, ?)`,
      ).run(
        FEED_FETCH_JOB_TYPE,
        JSON.stringify({ feedId: 'feed-retry' }),
        now - 10_000,
        now - 10_000,
      );
      const fresh = enqueueFeedFetch('feed-fresh', { now });

      // Budget = 2 allows 2 feed jobs AND 2 scoring jobs without AI starving feeds.
      await runDueJobs({ now, maxJobs: 2 });

      expect(fetchedOrder).toEqual(['feed-fresh', 'feed-retry']);
      expect(getJob(fresh.id)?.status).toBe('completed');
      expect(getJob('retry-feed')?.status).toBe('completed');
      expect(aiMocks.processArticle).toHaveBeenCalledTimes(2);
    } finally {
      ingest.mockRestore();
    }
  });

  it('completes feed_fetch jobs for disabled feeds without ingesting', async () => {
    const { enqueueFeedFetch, getJob, runDueJobs } =
      await import('./job-queue');
    const ingester = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_100_000;

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)',
    ).run('feed-disabled-fetch', 'https://disabled.example/rss', now, now);

    const ingest = vi.spyOn(ingester, 'ingestFeed').mockResolvedValue({
      success: true,
      articlesFound: 0,
      articlesNew: 0,
    });
    try {
      const job = enqueueFeedFetch('feed-disabled-fetch', { now });
      await runDueJobs({ now, maxJobs: 1 });
      expect(ingest).not.toHaveBeenCalled();
      expect(getJob(job.id)?.status).toBe('completed');
      expect(getJob(job.id)?.result).toMatchObject({ skipped: true });
    } finally {
      ingest.mockRestore();
    }
  });

  it('reclaims interrupted processing jobs immediately on startup without waiting for lease expiry', async () => {
    const { reclaimInterruptedProcessingJobs, getJob } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 5_000_000;

    db.prepare(
      "INSERT INTO feeds (id, url, last_fetch_status, created_at, updated_at) VALUES (?, ?, 'fetching', ?, ?)",
    ).run('feed-startup', 'https://startup.example/rss', now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('startup-feed', 'feed_fetch', 'processing', ?, 1, 4, ?, ?),
              ('startup-ai', 'ai_process', 'processing', ?, 1, 3, ?, ?),
              ('startup-exhausted', 'jev_process', 'processing', ?, 4, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-startup' }),
      now - 500,
      now - 500,
      JSON.stringify({ articleId: 'art-startup' }),
      now - 500,
      now - 500,
      JSON.stringify({ articleId: 'art-exhausted' }),
      now - 500,
      now - 500,
    );
    db.prepare(
      "INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at) VALUES ('startup-log', 'feed-startup', 'fetching', ?, ?)",
    ).run(now - 500, now - 500);

    const recovered = reclaimInterruptedProcessingJobs(now);
    expect(recovered).toEqual({
      jobsRequeued: 3,
      jobsFailed: 0,
      fetchLogsRecovered: 1,
    });
    expect(getJob('startup-feed')).toMatchObject({
      status: 'queued',
      attempts: 0,
      scheduledAt: now,
      startedAt: null,
    });
    expect(getJob('startup-ai')).toMatchObject({
      status: 'queued',
      attempts: 0,
      scheduledAt: now,
      startedAt: null,
    });
    expect(getJob('startup-exhausted')).toMatchObject({
      status: 'queued',
      attempts: 3,
      scheduledAt: now,
      startedAt: null,
    });
    const log = db
      .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
      .get('startup-log');
    expect(log).toBeUndefined();
    const feed = db
      .prepare('SELECT error_count, last_fetch_status FROM feeds WHERE id = ?')
      .get('feed-startup') as {
      error_count: number;
      last_fetch_status: string;
    };
    expect(feed.error_count).toBe(0);
    expect(feed.last_fetch_status).toBe('never');
  });

  it('does not copy 30-day-old errors in recoverAbandonedJobs and records missing/exhausted crash errors', async () => {
    const { FEED_FETCH_LEASE_MS, recoverAbandonedJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 50_000_000;
    const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
    const oneDayAgo = now - 24 * 60 * 60 * 1000;
    const jobStart = now - FEED_FETCH_LEASE_MS - 1_000;

    db.prepare(
      "INSERT INTO feeds (id, url, last_fetch_status, error_count, last_error, created_at, updated_at) VALUES (?, ?, 'success', 0, '', ?, ?)",
    ).run('feed-old-err', 'https://olderr.example/rss', thirtyDaysAgo, now);

    db.prepare(
      "INSERT INTO feed_fetch_logs (id, feed_id, status, error_message, started_at, completed_at, created_at) VALUES ('old-err', 'feed-old-err', 'error', '30-day-old TLS failure', ?, ?, ?), ('recent-ok', 'feed-old-err', 'success', NULL, ?, ?, ?)",
    ).run(
      thirtyDaysAgo,
      thirtyDaysAgo + 100,
      thirtyDaysAgo,
      oneDayAgo,
      oneDayAgo + 100,
      oneDayAgo,
    );

    // Crashed before writing a fetch log row
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('crashed-no-log', 'feed_fetch', 'processing', ?, 1, 4, ?, ?)`,
    ).run(JSON.stringify({ feedId: 'feed-old-err' }), jobStart, jobStart);

    recoverAbandonedJobs(now);

    const feed = db
      .prepare(
        'SELECT error_count, last_fetch_status, last_error FROM feeds WHERE id = ?',
      )
      .get('feed-old-err') as {
      error_count: number;
      last_fetch_status: string;
      last_error: string;
    };
    expect(feed.error_count).toBe(1);
    expect(feed.last_fetch_status).toBe('error');
    expect(feed.last_error).not.toContain('30-day-old TLS failure');
    expect(feed.last_error).toContain('lease expired');
  });

  it('includes per-feed poll intervals and processing lease expirations in getNextQueuedJobAt', async () => {
    const { FEED_FETCH_LEASE_MS, getNextQueuedJobAt } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 60_000_000;

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, poll_interval_mins, last_fetch_at, created_at, updated_at) VALUES (?, ?, 1, 3, ?, ?, ?)',
    ).run('feed-custom-poll', 'https://custompoll.example/rss', now, now, now);

    expect(getNextQueuedJobAt(now)).toBe(now + 3 * 60_000);

    const startedAt = now + 1_000;
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('lease-check', 'feed_fetch', 'processing', ?, 1, 4, ?, ?)`,
    ).run(JSON.stringify({ feedId: 'feed-other' }), startedAt, startedAt);

    // Custom poll (3m) is earlier than lease (10m)
    expect(getNextQueuedJobAt(now)).toBe(now + 3 * 60_000);

    // When feed poll is 30m, 10m processing lease expiry is earlier
    db.prepare('UPDATE feeds SET poll_interval_mins = 30 WHERE id = ?').run(
      'feed-custom-poll',
    );
    expect(getNextQueuedJobAt(now)).toBe(startedAt + FEED_FETCH_LEASE_MS);
  });

  it('queues a successor job when force: true arrives during an in-flight processing fetch', async () => {
    const { enqueueFeedFetch, getJob, runDueJobs } =
      await import('./job-queue');
    const ingester = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 70_000_000;

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('in-flight', 'feed_fetch', 'processing', ?, 1, 4, ?, ?)`,
    ).run(JSON.stringify({ feedId: 'feed-inflight' }), now, now);

    // Non-forced poll deduplicates onto the processing job
    expect(enqueueFeedFetch('feed-inflight', { now: now + 100 }).id).toBe(
      'in-flight',
    );

    // Forced refresh / URL edit creates a queued successor
    const successor = enqueueFeedFetch('feed-inflight', {
      force: true,
      now: now + 200,
    });
    expect(successor.id).not.toBe('in-flight');
    expect(successor.status).toBe('queued');

    // A second forced call deduplicates onto the queued successor
    const secondForce = enqueueFeedFetch('feed-inflight', {
      force: true,
      now: now + 300,
    });
    expect(secondForce.id).toBe(successor.id);

    // While 'in-flight' is still processing, runDueJobs must NOT claim the successor
    const ingest = vi.spyOn(ingester, 'ingestFeed').mockResolvedValue({
      success: true,
      articlesFound: 0,
      articlesNew: 0,
    });
    try {
      await runDueJobs({ now: now + 400, maxJobs: 2 });
      expect(ingest).not.toHaveBeenCalled();
      expect(getJob(successor.id)?.status).toBe('queued');

      // Once 'in-flight' finishes, the successor runs cleanly
      db.prepare(
        "UPDATE jobs SET status = 'completed', started_at = NULL, completed_at = ? WHERE id = 'in-flight'",
      ).run(now + 500);
      await runDueJobs({ now: now + 600, maxJobs: 2 });
      expect(ingest).toHaveBeenCalledTimes(1);
      expect(getJob(successor.id)?.status).toBe('completed');
    } finally {
      ingest.mockRestore();
    }
  });

  it('finishes article_crawl before AI and ranking, upgrades only when extracted plain text is longer, and updates FTS5 + offline snapshots', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { buildSafeDecisionInput } =
      await import('#lib/server/ai/decision-input.ts');
    const { stripHtml } = await import('#lib/server/normalization.ts');
    const { GET: offlineGet } =
      await import('../../../routes/api/offline/articles/+server');
    const {
      enqueueAiProcess,
      enqueueArticleCrawl,
      enqueueJevProcess,
      getJob,
      runDueJobs,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 80_000_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?)',
    ).run(
      'feed-crawl-order',
      'https://crawl-order.example/rss',
      'Crawl Order Feed',
      '.article-main',
      now,
      now,
    );

    const teaser = 'Brief summary sentence from feed.';
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'art-crawl-full',
      'feed-crawl-order',
      'https://crawl-order.example/p1',
      'Deep Dive Systems Post',
      teaser,
      `<p>${teaser}</p>`,
      now,
      now,
      now,
      'art-crawl-shorter',
      'feed-crawl-order',
      'https://crawl-order.example/p2',
      'Already Longer Summary Post',
      'This stored feed summary already has much more text than the tiny paywall snippet returned by the publisher page.',
      '<p>This stored feed summary already has much more text than the tiny paywall snippet returned by the publisher page.</p>',
      now - 1,
      now - 1,
      now - 1,
    );

    const events: string[] = [];
    let aiSeenContent = '';
    let jevSeenExcerpt = '';

    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url, _proxy, cssSelector) => {
        events.push(`crawl:${url}:${cssSelector || ''}`);
        if (url.endsWith('/p1')) {
          return {
            title: 'Deep Dive Systems Post',
            content: `<p>${teaser} Uniquepublisherkeyword architecture walkthrough with detailed benchmarks and implementation notes across distributed storage nodes.</p>`,
            imageUrl: 'https://crawl-order.example/hero.png',
          };
        }
        return {
          title: 'Already Longer Summary Post',
          content: '<p>Tiny stub.</p>',
          imageUrl: undefined,
        };
      });

    aiMocks.processArticle.mockImplementation(async (articleId?: string) => {
      events.push(`ai:${articleId}`);
      if (articleId === 'art-crawl-full') {
        const row = db
          .prepare('SELECT summary, content, title FROM articles WHERE id = ?')
          .get(articleId) as {
          summary: string;
          content: string;
          title: string;
        };
        aiSeenContent = row.content;
        const safeInput = buildSafeDecisionInput({
          reader_profile: {},
          candidate: {
            title: row.title,
            summary: row.summary,
            content_excerpt: stripHtml(row.content),
          },
        });
        jevSeenExcerpt = String(safeInput.candidate.content_excerpt || '');
      }
    });
    jevMocks.processJevArticle.mockImplementation(
      async (articleId?: string) => {
        events.push(`jev:${articleId}`);
      },
    );

    try {
      const aiJob = enqueueAiProcess('art-crawl-full', {
        feedId: 'feed-crawl-order',
        now,
      })!;
      const jevJob = enqueueJevProcess('art-crawl-full', {
        feedId: 'feed-crawl-order',
        now,
      })!;
      const crawlJob1 = enqueueArticleCrawl('art-crawl-full', {
        feedId: 'feed-crawl-order',
        now: now + 10,
      })!;
      const crawlJob2 = enqueueArticleCrawl('art-crawl-shorter', {
        feedId: 'feed-crawl-order',
        now: now + 20,
      })!;

      await runDueJobs({ now: now + 50, maxJobs: 4 });

      expect(getJob(crawlJob1.id)?.status).toBe('completed');
      expect(getJob(crawlJob2.id)?.status).toBe('completed');
      expect(getJob(aiJob.id)?.status).toBe('completed');
      // Queued pre-crawl Jev row was deleted on crawl upgrade and replaced by post-AI Jev work
      expect(getJob(jevJob.id)).toBeNull();
      const postAiJev = db
        .prepare(
          `SELECT status FROM jobs
           WHERE type = 'jev_process'
             AND json_extract(payload, '$.articleId') = 'art-crawl-full'`,
        )
        .get() as { status: string } | undefined;
      expect(postAiJev?.status).toBe('completed');

      // Crawl for art-crawl-full finished strictly before AI, and AI finished strictly before Jev
      const crawlIdx = events.indexOf(
        'crawl:https://crawl-order.example/p1:.article-main',
      );
      const aiIdx = events.indexOf('ai:art-crawl-full');
      const jevIdx = events.indexOf('jev:art-crawl-full');
      expect(crawlIdx).toBeGreaterThanOrEqual(0);
      expect(aiIdx).toBeGreaterThan(crawlIdx);
      expect(jevIdx).toBeGreaterThan(aiIdx);

      // AI received upgraded content, and buildSafeDecisionInput stripped the duplicate teaser sentence
      expect(aiSeenContent).toContain('Uniquepublisherkeyword');
      expect(jevSeenExcerpt).toContain('Uniquepublisherkeyword');
      expect(jevSeenExcerpt).not.toContain(teaser);

      // Shorter extracted text did NOT overwrite stored content
      const untouched = db
        .prepare('SELECT content FROM articles WHERE id = ?')
        .pluck()
        .get('art-crawl-shorter') as string;
      expect(untouched).toContain('much more text than the tiny paywall');

      // FTS5 article_search automatically indexed the newly crawled body text
      const ftsHit = db
        .prepare(
          "SELECT article_id FROM article_search WHERE article_search MATCH 'Uniquepublisherkeyword'",
        )
        .all();
      expect(ftsHit).toEqual([{ article_id: 'art-crawl-full' }]);

      // Offline snapshot endpoint serves the crawled body text
      const offlineRes = await offlineGet({
        locals: { sessionId: 'sess-offline' },
      } as Parameters<typeof offlineGet>[0]);
      const offlineData = (await offlineRes.json()) as {
        articles: Array<{ id: string; content: string | null }>;
      };
      const offlineArt = offlineData.articles.find(
        (item) => item.id === 'art-crawl-full',
      );
      expect(offlineArt?.content).toContain('Uniquepublisherkeyword');
    } finally {
      fetchPubSpy.mockRestore();
    }
  });

  it('keeps feed teaser, avoids feed error increments, releases AI/ranking on failed crawl, and prunes finished crawls after 30 days', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const {
      enqueueAiProcess,
      enqueueArticleCrawl,
      enqueueJevProcess,
      getJob,
      runDueJobs,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 90_000_000;

    db.prepare(
      "INSERT INTO feeds (id, url, title, enabled, fetch_full_text, error_count, last_error, last_fetch_status, created_at, updated_at) VALUES (?, ?, ?, 1, 1, 0, '', 'success', ?, ?)",
    ).run(
      'feed-crawl-fail',
      'https://crawl-fail.example/rss',
      'Fail Crawl Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'art-crawl-fail',
      'feed-crawl-fail',
      'https://crawl-fail.example/blocked',
      'Blocked Publisher Post',
      'Preserved RSS teaser text.',
      '<p>Preserved RSS teaser text.</p>',
      now,
      now,
      now,
    );

    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValue(null);

    try {
      const crawlJob = enqueueArticleCrawl('art-crawl-fail', {
        feedId: 'feed-crawl-fail',
        now,
      })!;
      const aiJob = enqueueAiProcess('art-crawl-fail', {
        feedId: 'feed-crawl-fail',
        now,
      })!;
      const jevJob = enqueueJevProcess('art-crawl-fail', {
        feedId: 'feed-crawl-fail',
        now,
      })!;

      await runDueJobs({ now: now + 10, maxJobs: 4 });

      expect(getJob(crawlJob.id)?.status).toBe('failed');
      expect(getJob(aiJob.id)?.status).toBe('completed');
      expect(getJob(jevJob.id)?.status).toBe('completed');
      expect(aiMocks.processArticle).toHaveBeenCalledWith('art-crawl-fail', {
        isFinalAttempt: false,
        isManual: expect.any(Function),
        signal: expect.any(AbortSignal),
      });
      expect(jevMocks.processJevArticle).toHaveBeenCalledWith('art-crawl-fail');

      // Preserves feed teaser and does NOT increment feed error_count
      expect(
        db
          .prepare('SELECT content, summary FROM articles WHERE id = ?')
          .get('art-crawl-fail'),
      ).toEqual({
        content: '<p>Preserved RSS teaser text.</p>',
        summary: 'Preserved RSS teaser text.',
      });
      expect(
        db
          .prepare(
            'SELECT error_count, last_error, last_fetch_status FROM feeds WHERE id = ?',
          )
          .get('feed-crawl-fail'),
      ).toEqual({
        error_count: 0,
        last_error: '',
        last_fetch_status: 'success',
      });

      // Retains failed crawl tombstone while unread past 30 days, then prunes once unsaved article becomes read
      const thirtyOneDaysMs = 31 * 24 * 60 * 60 * 1000;
      pruneOperationalHistory(now + 10 + 1_000);
      expect(getJob(crawlJob.id)).not.toBeNull();

      pruneOperationalHistory(now + 10 + thirtyOneDaysMs);
      expect(getJob(crawlJob.id)).not.toBeNull();

      db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run(
        'art-crawl-fail',
      );
      pruneOperationalHistory(now + 10 + thirtyOneDaysMs);
      expect(getJob(crawlJob.id)).toBeNull();
    } finally {
      fetchPubSpy.mockRestore();
    }
  });

  it('permits ai_process queueing, backfill, and execution only for hide_on_open articles lacking ready AI metadata', async () => {
    const { enqueueAiBackfill, enqueueAiProcess, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-hide-open-q', 'https://example.com/hoq.xml', 'HOQ Feed', 1, ?, ?)`,
    ).run(now, now);

    // 1. Unanalyzed hide_on_open article with pending metadata -> eligible for enqueue & backfill
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, content, read, hidden, fetched_at, created_at, updated_at)
       VALUES ('hoq-pending', 'feed-hide-open-q', 'https://example.com/hoq-1', 'HOQ Pending', 'Full content', 1, 1, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, created_at)
       VALUES ('meta-hoq-1', 'hoq-pending', 'pending', ?)`,
    ).run(now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('hoq-open-1', 'hoq-pending', 'open', ?, '{}'),
         ('hoq-hide-1', 'hoq-pending', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run(now, now);

    // 2. hide_on_open article that already has ready metadata -> skipped by enqueue & backfill
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, content, read, hidden, fetched_at, created_at, updated_at)
       VALUES ('hoq-ready', 'feed-hide-open-q', 'https://example.com/hoq-2', 'HOQ Ready', 'Full content', 1, 1, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-hoq-2', 'hoq-ready', 'Ready summary', 'ready', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('hoq-open-2', 'hoq-ready', 'open', ?, '{}'),
         ('hoq-hide-2', 'hoq-ready', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run(now, now);

    // 3. An older hide_on_open article without metadata is eligible for its first analysis.
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, content, read, hidden, saved, fetched_at, created_at, updated_at)
       VALUES ('hoq-historic-unsaved', 'feed-hide-open-q', 'https://example.com/hoq-3', 'HOQ Historic', 'Full content', 1, 1, 0, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('hoq-open-3', 'hoq-historic-unsaved', 'open', ?, '{}'),
         ('hoq-hide-3', 'hoq-historic-unsaved', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run(now, now);

    expect(enqueueAiProcess('hoq-ready')).toBeNull();
    expect(enqueueAiProcess('hoq-ready', { interactive: true })).toBeNull();
    expect(enqueueAiProcess('hoq-historic-unsaved')).toBeNull();
    expect(enqueueAiBackfill({ limit: 10 })).toBe(0);
    expect(
      db
        .prepare(
          "SELECT analysis_status FROM article_ai_metadata WHERE article_id = 'hoq-pending'",
        )
        .pluck()
        .get(),
    ).toBe('skipped');

    expect(
      enqueueAiProcess('hoq-historic-unsaved', { interactive: true }),
    ).not.toBeNull();

    aiMocks.processArticle.mockClear();
    aiMocks.processArticle.mockResolvedValue(undefined);

    const runResult = await runDueJobs({ maxJobs: 5 });
    expect(runResult.completed).toBeGreaterThanOrEqual(1);
    expect(aiMocks.processArticle).not.toHaveBeenCalledWith('hoq-pending');
    expect(aiMocks.processArticle).not.toHaveBeenCalledWith('hoq-ready');
    expect(aiMocks.processArticle).toHaveBeenCalledWith(
      'hoq-historic-unsaved',
      {
        interactive: true,
        isFinalAttempt: false,
        isManual: expect.any(Function),
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('allows forceOverwrite crawls to replace 2,682-char noisy Readability HTML with shorter clean selector output, skips saved=1 articles, and caps backfill at 25 with concurrency preserved', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const {
      enqueueFeedCrawlBackfill,
      getJob,
      MAX_CONCURRENT_ARTICLE_CRAWLS,
      runDueJobs,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 95_000_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, remove_selector, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?)',
    ).run(
      'feed-force-backfill',
      'https://force-backfill.example/rss',
      'Force Backfill Feed',
      'article .clean-body',
      '.related-clutter, .promo-banner',
      now,
      now,
    );

    const noisyText = 'X'.repeat(2682);
    const noisyHtml = `<p>${noisyText}</p>`;
    expect(noisyText).toHaveLength(2682);

    // Insert 28 unread visible unsaved articles + 1 saved article + 1 read article + 1 hidden article
    const insertArticle = db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, read, saved, hidden, published_at, fetched_at, created_at, updated_at
      ) VALUES (?, 'feed-force-backfill', ?, ?, 'Short summary', ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 1; i <= 28; i++) {
      const ts = now - i * 1000;
      insertArticle.run(
        `art-bf-${i}`,
        `https://force-backfill.example/post-${i}`,
        `Post ${i}`,
        noisyHtml,
        0,
        0,
        0,
        ts,
        ts,
        ts,
        ts,
      );
    }
    insertArticle.run(
      'art-bf-saved',
      'https://force-backfill.example/saved',
      'Saved Post',
      noisyHtml,
      0,
      1,
      0,
      now + 5000,
      now + 5000,
      now + 5000,
      now + 5000,
    );
    insertArticle.run(
      'art-bf-read',
      'https://force-backfill.example/read',
      'Read Post',
      noisyHtml,
      1,
      0,
      0,
      now + 4000,
      now + 4000,
      now + 4000,
      now + 4000,
    );
    insertArticle.run(
      'art-bf-hidden',
      'https://force-backfill.example/hidden',
      'Hidden Post',
      noisyHtml,
      0,
      0,
      1,
      now + 3000,
      now + 3000,
      now + 3000,
      now + 3000,
    );

    // Seed prior completed/failed crawl history within 30-day window to ensure forceOverwrite ignores terminal history
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, completed_at, created_at)
       VALUES ('hist-completed-1', 'article_crawl', 'completed', ?, 1, 2, ?, ?),
              ('hist-failed-2', 'article_crawl', 'failed', ?, 2, 2, ?, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-bf-1', feedId: 'feed-force-backfill' }),
      now - 60_000,
      now - 60_000,
      JSON.stringify({ articleId: 'art-bf-2', feedId: 'feed-force-backfill' }),
      now - 60_000,
      now - 60_000,
    );

    let activeCrawls = 0;
    let peakCrawls = 0;
    const seenRemoveSelectors = new Set<string>();

    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url, _proxy, _css, removeSelector) => {
        activeCrawls += 1;
        peakCrawls = Math.max(peakCrawls, activeCrawls);
        const removeStr =
          typeof removeSelector === 'string'
            ? removeSelector
            : removeSelector?.removeSelector;
        if (removeStr) seenRemoveSelectors.add(removeStr);
        await new Promise((resolve) => setTimeout(resolve, 5));
        activeCrawls -= 1;
        return {
          title: 'Clean Post',
          content: `<p>Clean concise selector text for ${url}.</p>`,
          imageUrl: undefined,
        };
      });

    try {
      const queuedCount = enqueueFeedCrawlBackfill('feed-force-backfill', {
        now,
      });
      expect(queuedCount).toBe(25);

      const queuedRows = db
        .prepare(
          "SELECT id, payload FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
        )
        .all() as Array<{ id: string; payload: string }>;
      expect(queuedRows).toHaveLength(25);

      const queuedArticleIds = queuedRows.map(
        (r) => (JSON.parse(r.payload) as { articleId: string }).articleId,
      );
      expect(queuedArticleIds).not.toContain('art-bf-saved');
      expect(queuedArticleIds).not.toContain('art-bf-read');
      expect(queuedArticleIds).not.toContain('art-bf-hidden');
      expect(queuedArticleIds).toContain('art-bf-1');
      expect(queuedArticleIds).toContain('art-bf-2');
      expect(queuedArticleIds).not.toContain('art-bf-26');

      await runDueJobs({ now: now + 10, maxJobs: 30 });

      expect(peakCrawls).toBeLessThanOrEqual(MAX_CONCURRENT_ARTICLE_CRAWLS);
      expect(seenRemoveSelectors).toEqual(
        new Set(['.related-clutter, .promo-banner']),
      );

      for (const row of queuedRows) {
        expect(getJob(row.id)?.status).toBe('completed');
      }

      // 2,682-char noisy Readability HTML was overwritten with shorter clean selector output
      const cleanedArt1 = db
        .prepare('SELECT content FROM articles WHERE id = ?')
        .pluck()
        .get('art-bf-1') as string;
      expect(cleanedArt1).toBe(
        '<p>Clean concise selector text for https://force-backfill.example/post-1.</p>',
      );

      // Saved article was never overwritten
      const savedContent = db
        .prepare('SELECT content FROM articles WHERE id = ?')
        .pluck()
        .get('art-bf-saved') as string;
      expect(savedContent).toBe(noisyHtml);
    } finally {
      fetchPubSpy.mockRestore();
    }
  });

  it('skips non-forced feed_fetch jobs on suspended feeds, omits them from getNextQueuedJobAt, and probes forced refreshes live', async () => {
    const { enqueueFeedFetch, getJob, getNextQueuedJobAt, runDueJobs } =
      await import('./job-queue');
    const fetcher = await import('./fetcher');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, enabled, error_count, poll_suspended_reason, last_http_status, last_fetch_status, last_error, created_at, updated_at)
       VALUES ('jq-susp', 'https://jq-susp.example/rss', 1, 1, 'gone_410', 410, 'error', 'HTTP error 410 (Gone)', ?, ?)`,
    ).run(now, now);

    const fetchSpy = vi.spyOn(fetcher, 'fetchFeed');
    try {
      // Non-forced queued job on suspended feed does not wake scheduler and skips live network fetch
      const nonForced = enqueueFeedFetch('jq-susp', { force: false, now });
      expect(getNextQueuedJobAt()).toBeNull();
      await runDueJobs({ now: now + 10, maxJobs: 2, jobId: nonForced.id });
      expect(getJob(nonForced.id)?.status).toBe('completed');
      expect(fetchSpy).not.toHaveBeenCalled();

      // Forced queued job IS visible to getNextQueuedJobAt and probes live, clearing suspension on 200
      fetchSpy.mockResolvedValueOnce({
        success: true,
        httpStatus: 200,
        subscriptionUrl: 'https://jq-susp.example/rss',
        title: 'Revived Blog',
        items: [
          {
            guid: 'revived-1',
            url: 'https://jq-susp.example/back',
            title: 'We Are Back',
            categories: [],
          },
        ],
      });
      const forced = enqueueFeedFetch('jq-susp', {
        force: true,
        now: now + 50,
      });
      expect(getNextQueuedJobAt()).toBe(now + 50);
      await runDueJobs({ now: now + 60, maxJobs: 2 });
      expect(getJob(forced.id)?.status).toBe('completed');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(
        db
          .prepare(
            'SELECT poll_suspended_reason, error_count, last_http_status, last_fetch_status FROM feeds WHERE id = ?',
          )
          .get('jq-susp'),
      ).toEqual({
        poll_suspended_reason: null,
        error_count: 0,
        last_http_status: 200,
        last_fetch_status: 'success',
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('caps AI provider cooldowns and AI/ranking job schedules at MAX_RETRY_DELAY_MS', async () => {
    const {
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
      MAX_RETRY_DELAY_MS,
      enqueueAiProcess,
      getJob,
      getNextQueuedJobAt,
      getProviderCooldown,
      reclaimInterruptedProcessingJobs,
      recoverAbandonedJobs,
      runDueJobs,
      setProviderCooldown,
    } = await import('./job-queue');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_795_375_669_000;
    const year2083 = 3_590_751_278_000;

    // 1. setProviderCooldown clamps new and existing oversized app_settings rows
    setProviderCooldown(AI_PROCESS_JOB_TYPE, year2083, now);
    expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now)).toBe(
      now + MAX_RETRY_DELAY_MS,
    );

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('provider_cooldown_jev_process', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(String(year2083), now);
    setProviderCooldown(JEV_PROCESS_JOB_TYPE, now + 60_000, now);
    expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, now)).toBe(
      now + MAX_RETRY_DELAY_MS,
    );

    // 2. getProviderCooldown self-heals stale multi-year rows on read so they expire after 1 hour
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('provider_cooldown_ai_process', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(String(year2083), now);
    expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now)).toBe(
      now + MAX_RETRY_DELAY_MS,
    );
    expect(
      getProviderCooldown(
        AI_PROCESS_JOB_TYPE,
        db,
        now + MAX_RETRY_DELAY_MS + 1,
      ),
    ).toBeLessThanOrEqual(now + MAX_RETRY_DELAY_MS);

    // Reset cooldowns to test runDueJobs / failOrRetryJob 1-hour cap
    db.prepare(
      "DELETE FROM app_settings WHERE key LIKE 'provider_cooldown_%'",
    ).run();

    // 3. runDueJobs caps AI provider rejection retryAt, scheduled_at, and jobs.result.retryAt at 1 hour
    aiMocks.processArticle
      .mockRejectedValueOnce(
        new ProviderHttpError('Rate limited until 2083', 429, year2083),
      )
      .mockResolvedValueOnce(undefined);

    const aiJob = enqueueAiProcess('capped-ai-article', { now })!;
    expect(await runDueJobs({ now, maxJobs: 2 })).toMatchObject({
      processed: 1,
      retried: 1,
    });
    expect(getJob(aiJob.id)).toMatchObject({
      status: 'queued',
      scheduledAt: now + MAX_RETRY_DELAY_MS,
      result: { retryAt: now + MAX_RETRY_DELAY_MS },
    });
    expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now)).toBe(
      now + MAX_RETRY_DELAY_MS,
    );
    expect(getNextQueuedJobAt(now)).toBe(now + MAX_RETRY_DELAY_MS);

    // Resumes right after the 1-hour cap expires
    expect(
      await runDueJobs({ now: now + MAX_RETRY_DELAY_MS + 1, maxJobs: 2 }),
    ).toMatchObject({
      processed: 1,
      completed: 1,
    });
    expect(getJob(aiJob.id)?.status).toBe('completed');

    // 4. Stale multi-year AI/Jev jobs self-heal on enqueueAiProcess, startup reclaim, and lease recovery
    const staleQueuedAi = enqueueAiProcess('stale-queued-ai', { now })!;
    db.prepare('UPDATE jobs SET scheduled_at = ?, result = ? WHERE id = ?').run(
      year2083,
      JSON.stringify({ retryAt: year2083 }),
      staleQueuedAi.id,
    );
    const healedQueuedAi = enqueueAiProcess('stale-queued-ai', {
      now: now + 5_000,
    })!;
    expect(healedQueuedAi).toMatchObject({
      scheduledAt: now + 5_000 + MAX_RETRY_DELAY_MS,
      result: { retryAt: now + 5_000 + MAX_RETRY_DELAY_MS },
    });

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, started_at, created_at)
       VALUES ('proc-ai-oversized-startup', 'ai_process', 'processing', ?, ?, 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({ articleId: 'proc-ai-startup' }),
      JSON.stringify({ retryAt: year2083 }),
      now,
      now,
    );
    expect(reclaimInterruptedProcessingJobs(now + 1_000)).toMatchObject({
      jobsRequeued: 1,
    });
    expect(getJob('proc-ai-oversized-startup')).toMatchObject({
      status: 'queued',
      attempts: 0,
      scheduledAt: now + 1_000 + MAX_RETRY_DELAY_MS,
      result: { retryAt: now + 1_000 + MAX_RETRY_DELAY_MS },
    });

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, started_at, created_at)
       VALUES ('proc-jev-oversized-lease', 'jev_process', 'processing', ?, ?, 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ articleId: 'proc-jev-lease' }),
      JSON.stringify({ retryAt: year2083 }),
      now,
      now,
    );
    expect(recoverAbandonedJobs(now + 60 * 60_000)).toMatchObject({
      jobsRequeued: 1,
    });
    expect(getJob('proc-jev-oversized-lease')).toMatchObject({
      status: 'queued',
      attempts: 1,
      scheduledAt: now + 60 * 60_000 + MAX_RETRY_DELAY_MS,
      result: { retryAt: now + 60 * 60_000 + MAX_RETRY_DELAY_MS },
    });
  });

  it('preserves a publisher deadline longer than an hour across restart, reclaim, lease recovery, resume, and manual retry', async () => {
    const {
      enqueueArticleCrawl,
      enqueueFeedFetch,
      getJob,
      getNextQueuedJobAt,
      isClaimableFeedFetchJob,
      reclaimInterruptedProcessingJobs,
      recoverAbandonedJobs,
      runDueJobs,
    } = await import('./job-queue');
    const { reconcileResumedFeeds } = await import('./resume');
    const { getDb } = await import('#lib/server/db/index.ts');
    const ingester = await import('./ingester');
    const articleCrawlModule =
      await import('#lib/server/feed/article-crawl.ts');
    const db = getDb();
    jevMocks.isRankingProviderConfigured.mockReturnValue(false);

    const now = 1_795_375_669_000;
    const sixHoursMs = 6 * 60 * 60_000;
    const publisherDeadline = now + sixHoursMs;
    const restartNow = now + 2 * 60 * 60_000; // 2 hours later (past 1h AI cap, 4h before publisher deadline)

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-6h-deadline',
      'https://publisher.example/rss.xml',
      'Six Hour Deadline Feed',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-6h-inflight',
      'https://publisher.example/inflight.xml',
      'Six Hour Inflight Feed',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, content, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'crawl-6h-queued',
      'feed-6h-deadline',
      'https://publisher.example/crawl-6h-queued',
      'Story crawl-6h-queued',
      'Short teaser',
      now,
      now,
      now,
    );

    const ingestSpy = vi
      .spyOn(ingester, 'ingestFeed')
      .mockResolvedValueOnce({
        success: false,
        articlesFound: 0,
        articlesNew: 0,
        error: 'HTTP 429 Retry-After 21600',
        retryAt: publisherDeadline,
      })
      .mockResolvedValue({
        success: true,
        articlesFound: 1,
        articlesNew: 1,
      });
    const crawlSpy = vi
      .spyOn(articleCrawlModule, 'crawlAndSaveArticleFullText')
      .mockResolvedValueOnce({
        status: 'failed',
        upgraded: false,
        error: 'HTTP 429 Retry-After 21600',
        retryable: true,
        retryAt: publisherDeadline,
      } as unknown as Awaited<
        ReturnType<typeof articleCrawlModule.crawlAndSaveArticleFullText>
      >)
      .mockResolvedValueOnce({
        status: 'upgraded',
        upgraded: true,
        content: '<p>Full extracted publisher body after 6-hour deadline.</p>',
        imageUrl: '',
        extractedLength: 52,
        previousLength: 12,
      })
      .mockResolvedValueOnce({
        status: 'upgraded',
        upgraded: true,
        content: '<p>Full extracted publisher body after 6-hour deadline.</p>',
        imageUrl: '',
        extractedLength: 52,
        previousLength: 12,
      });

    try {
      // 1. Schedule feed_fetch and article_crawl with a 6-hour publisher Retry-After deadline
      const feedJob = enqueueFeedFetch('feed-6h-deadline', { now });
      const crawlJob = enqueueArticleCrawl('crawl-6h-queued', {
        feedId: 'feed-6h-deadline',
        now,
      })!;
      db.prepare('UPDATE jobs SET max_attempts = 3 WHERE id = ?').run(
        crawlJob.id,
      );

      expect(await runDueJobs({ now, maxJobs: 4 })).toMatchObject({
        processed: 2,
        retried: 2,
      });
      expect(getJob(feedJob.id)).toMatchObject({
        status: 'queued',
        scheduledAt: publisherDeadline,
        result: { retryAt: publisherDeadline },
      });
      expect(getJob(crawlJob.id)).toMatchObject({
        status: 'queued',
        scheduledAt: publisherDeadline,
        result: { retryAt: publisherDeadline },
      });

      // 2. Simulate in-flight processing feed_fetch (with queued successor) and article_crawl interrupted by restart
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, started_at, created_at)
         VALUES ('proc-feed-6h', 'feed_fetch', 'processing', ?, ?, 2, 4, ?, ?)`,
      ).run(
        JSON.stringify({ feedId: 'feed-6h-inflight' }),
        JSON.stringify({ retryAt: publisherDeadline }),
        now + 10_000,
        now + 10_000,
      );
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('succ-feed-6h', 'feed_fetch', 'queued', ?, '{}', 0, 4, ?, ?)`,
      ).run(
        JSON.stringify({ feedId: 'feed-6h-inflight', force: true }),
        now + 20_000,
        now + 20_000,
      );
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, content, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'crawl-6h-inflight',
        'feed-6h-deadline',
        'https://publisher.example/crawl-6h-inflight',
        'Story crawl-6h-inflight',
        'Short teaser',
        now + 10_000,
        now + 10_000,
        now + 10_000,
      );
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, started_at, created_at)
         VALUES ('proc-crawl-6h', 'article_crawl', 'processing', ?, ?, 1, 3, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'crawl-6h-inflight',
          feedId: 'feed-6h-deadline',
        }),
        JSON.stringify({ retryAt: publisherDeadline }),
        now + 10_000,
        now + 10_000,
      );

      // 3. Restart 2 hours later: startup reclaim, scheduler wakeup query, resume, lease recovery, and manual retries
      expect(reclaimInterruptedProcessingJobs(restartNow)).toMatchObject({
        jobsRequeued: 2,
      });
      expect(getJob('succ-feed-6h')).toMatchObject({
        status: 'queued',
        scheduledAt: publisherDeadline,
        result: { retryAt: publisherDeadline },
      });
      expect(getJob('proc-crawl-6h')).toMatchObject({
        status: 'queued',
        attempts: 0,
        scheduledAt: publisherDeadline,
        result: { retryAt: publisherDeadline },
      });
      // Persisted queued feed/crawl rows were not rewritten to restartNow + 1h
      expect(getJob(feedJob.id)).toMatchObject({
        status: 'queued',
        scheduledAt: publisherDeadline,
        result: { retryAt: publisherDeadline },
      });
      expect(getJob(crawlJob.id)).toMatchObject({
        status: 'queued',
        scheduledAt: publisherDeadline,
        result: { retryAt: publisherDeadline },
      });

      expect(getNextQueuedJobAt(restartNow)).toBe(publisherDeadline);
      expect(isClaimableFeedFetchJob(feedJob.id, restartNow)).toBe(false);

      // Lease recovery on an abandoned processing feed/crawl job also preserves >1h publisher deadline
      db.prepare(
        "UPDATE jobs SET status = 'processing', attempts = 1, started_at = ? WHERE id = 'proc-crawl-6h'",
      ).run(restartNow);
      expect(recoverAbandonedJobs(restartNow + 15 * 60_000)).toMatchObject({
        jobsRequeued: 1,
      });
      expect(getJob('proc-crawl-6h')).toMatchObject({
        status: 'queued',
        attempts: 1,
        scheduledAt: publisherDeadline,
        result: { retryAt: publisherDeadline },
      });

      // Feed resume reconciliation preserves >1h publisher deadline
      reconcileResumedFeeds(['feed-6h-deadline', 'feed-6h-inflight'], {
        now: restartNow + 20 * 60_000,
      });
      expect(getJob(feedJob.id)).toMatchObject({
        status: 'queued',
        scheduledAt: publisherDeadline,
        result: { retryAt: publisherDeadline },
      });

      // Manual feed retry and manual crawl retry before the 6-hour deadline preserve publisher retryAt
      const manualFeed = enqueueFeedFetch('feed-6h-deadline', {
        force: true,
        now: restartNow + 30 * 60_000,
      });
      expect(manualFeed).toMatchObject({
        id: feedJob.id,
        status: 'queued',
        scheduledAt: publisherDeadline,
        payload: expect.objectContaining({ force: true }),
        result: { retryAt: publisherDeadline },
      });

      const manualCrawl = enqueueArticleCrawl('crawl-6h-queued', {
        feedId: 'feed-6h-deadline',
        force: true,
        now: restartNow + 30 * 60_000,
      })!;
      expect(manualCrawl).toMatchObject({
        id: crawlJob.id,
        status: 'queued',
        scheduledAt: publisherDeadline,
        payload: expect.objectContaining({ force: true }),
        result: { retryAt: publisherDeadline },
      });

      // Worker run before the 6-hour publisher deadline does not claim any of the rate-limited jobs
      expect(
        await runDueJobs({ now: restartNow + 30 * 60_000, maxJobs: 8 }),
      ).toMatchObject({
        processed: 0,
      });

      // 4. Once the 6-hour publisher deadline arrives, all feed and crawl jobs (plus downstream AI jobs) complete
      expect(isClaimableFeedFetchJob(feedJob.id, publisherDeadline)).toBe(true);
      const dueRun = await runDueJobs({ now: publisherDeadline, maxJobs: 8 });
      expect(dueRun.retried).toBe(0);
      expect(dueRun.failed).toBe(0);
      expect(dueRun.completed).toBeGreaterThanOrEqual(4);
      expect(getJob(feedJob.id)?.status).toBe('completed');
      expect(getJob('succ-feed-6h')?.status).toBe('completed');
      expect(getJob(crawlJob.id)?.status).toBe('completed');
      expect(getJob('proc-crawl-6h')?.status).toBe('completed');
    } finally {
      crawlSpy.mockRestore();
      ingestSpy.mockRestore();
    }
  });

  it('sets provider_cooldown_ai_process on HTTP 200 { error: { code: 429 } } and blocks due ai_process claims until expiry', async () => {
    const {
      enqueueAiProcess,
      getJob,
      getProviderCooldown,
      runDueJobs,
      AI_PROCESS_JOB_TYPE,
      MAX_CONCURRENT_AI_PROCESS,
    } = await import('./job-queue');
    const actualProcessor = await vi.importActual<
      typeof import('#lib/server/ai/processor.ts')
    >('#lib/server/ai/processor.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const db = getDb();
    const now = Date.now();

    jevMocks.isRankingProviderConfigured.mockReturnValue(false);
    aiMocks.processArticle.mockImplementation((async (articleId?: string) => {
      await actualProcessor.processArticle(articleId ?? '');
    }) as () => Promise<void>);

    const creds = encrypt(JSON.stringify({ apiKey: 'or-secret-key-429' }));
    db.prepare('DELETE FROM provider_configs').run();
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'or-cfg',
      'openrouter',
      'qwen/qwen3-32b',
      'https://1.1.1.1/v1',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-or', 'https://example.com/or.xml', 'OR Feed', now, now);
    const articleIds = Array.from(
      { length: MAX_CONCURRENT_AI_PROCESS + 1 },
      (_, i) => `or-art-${i + 1}`,
    );
    for (const id of articleIds) {
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, content, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-or',
        `https://example.com/${id}`,
        `Story ${id}`,
        'Full readable article content for AI enrichment.',
        now,
        now,
        now,
      );
    }

    let completionCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('models.dev')) {
          return Response.json({
            openrouter: {
              name: 'OpenRouter',
              npm: '@openrouter/ai-sdk-provider',
              api: 'https://openrouter.ai/api/v1',
              env: ['OPENROUTER_API_KEY'],
              models: {
                'qwen/qwen3-32b': {
                  name: 'Qwen3 32B',
                  reasoning: true,
                  limit: { context: 32768 },
                  modalities: { input: ['text'], output: ['text'] },
                },
              },
            },
          });
        }
        completionCalls += 1;
        if (completionCalls <= MAX_CONCURRENT_AI_PROCESS) {
          return Response.json({ error: { code: 429 } });
        }
        return Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content:
                  '<think>Analyze {draft}</think>\n```json\n{"summary":"Clean enriched summary.","topics":["ai"],"entities":[],"contentType":"news","relevanceScore":0.8,"noveltyScore":0.6,"qualityScore":0.85,"likelyUserInterest":"high","signals":["specific_details"],"explanation":"Useful context."}\n```',
              },
            },
          ],
        });
      }),
    );

    try {
      const queuedJobs = articleIds.map((id) =>
        enqueueAiProcess(id, { feedId: 'feed-or', now })!,
      );
      const first = queuedJobs[0];
      const overflow = queuedJobs[MAX_CONCURRENT_AI_PROCESS];

      await runDueJobs({ now, maxJobs: MAX_CONCURRENT_AI_PROCESS + 2 });

      expect(completionCalls).toBe(MAX_CONCURRENT_AI_PROCESS);
      const cooldown = getProviderCooldown(AI_PROCESS_JOB_TYPE, db);
      expect(cooldown).toBeGreaterThanOrEqual(now + 60_000);
      expect(getJob(first.id)).toMatchObject({
        status: 'queued',
        attempts: 1,
      });
      expect(getJob(overflow.id)).toMatchObject({
        status: 'queued',
        attempts: 0,
      });

      const duringCooldown = await runDueJobs({
        now: now + 30_000,
        maxJobs: MAX_CONCURRENT_AI_PROCESS + 2,
      });
      expect(duringCooldown.processed).toBe(0);
      expect(completionCalls).toBe(MAX_CONCURRENT_AI_PROCESS);

      const afterCooldown = await runDueJobs({
        now: cooldown + 1_000,
        maxJobs: MAX_CONCURRENT_AI_PROCESS + 2,
      });
      expect(afterCooldown.completed).toBe(articleIds.length);
      for (const job of queuedJobs) {
        expect(getJob(job.id)?.status).toBe('completed');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('fails HTTP 200 401/402/403, message.refusal, content_filter, and unclosed <think> truncations on attempt 1 while keeping non-cooldown lane open for refusals', async () => {
    const {
      AI_BILLING_COOLDOWN_MS,
      enqueueAiProcess,
      getJob,
      getProviderCooldown,
      runDueJobs,
      AI_PROCESS_JOB_TYPE,
    } = await import('./job-queue');
    const actualProcessor = await vi.importActual<
      typeof import('#lib/server/ai/processor.ts')
    >('#lib/server/ai/processor.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const db = getDb();
    const now = Date.now();

    jevMocks.isRankingProviderConfigured.mockReturnValue(false);
    aiMocks.processArticle.mockImplementation((async (articleId?: string) => {
      await actualProcessor.processArticle(articleId ?? '');
    }) as () => Promise<void>);

    const creds = encrypt(JSON.stringify({ apiKey: 'perm-secret-key' }));
    db.prepare('DELETE FROM provider_configs').run();
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'perm-cfg',
      'openrouter',
      'qwen/qwen3-32b',
      'https://1.1.1.1/v1',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-perm', 'https://example.com/perm.xml', 'Perm Feed', now, now);

    const seedArticle = (id: string) => {
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, content, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-perm',
        `https://example.com/${id}`,
        `Story ${id}`,
        `Distinct readable article content for ${id} to avoid URL/body cache reuse across test cases when running AI enrichment.`,
        now,
        now,
        now,
      );
    };

    const responses: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('models.dev')) {
          return Response.json({
            openrouter: {
              name: 'OpenRouter',
              npm: '@openrouter/ai-sdk-provider',
              api: 'https://openrouter.ai/api/v1',
              env: ['OPENROUTER_API_KEY'],
              models: {
                'qwen/qwen3-32b': {
                  name: 'Qwen3 32B',
                  reasoning: true,
                  limit: { context: 32768 },
                  modalities: { input: ['text'], output: ['text'] },
                },
              },
            },
          });
        }
        return Response.json(responses.shift() ?? {});
      }),
    );

    try {
      // Single-article safety refusals, content_filter, and unclosed <think> length truncations
      // fail in 1 attempt WITHOUT setting global provider_cooldown_ai_process so subsequent articles succeed.
      for (const id of [
        'art-refusal',
        'art-filter',
        'art-think-len',
        'art-healthy',
      ]) {
        seedArticle(id);
      }
      responses.push(
        {
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: null,
                refusal: 'Safety refusal mentioning perm-secret-key',
              },
            },
          ],
        },
        {
          choices: [
            {
              finish_reason: 'content_filter',
              message: { content: 'partial' },
            },
          ],
        },
        {
          choices: [
            {
              finish_reason: 'length',
              message: { content: '<think>Unclosed reasoning trace' },
            },
          ],
        },
        {
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  summary: 'Healthy article enriched right after refusals.',
                  topics: ['tech'],
                  entities: [],
                  contentType: 'news',
                  relevanceScore: 0.75,
                  noveltyScore: 0.5,
                  qualityScore: 0.8,
                  likelyUserInterest: 'medium',
                  signals: ['specific_details'],
                  explanation: 'Succeeded without global cooldown.',
                }),
              },
            },
          ],
        },
      );

      const jRefusal = enqueueAiProcess('art-refusal', {
        feedId: 'feed-perm',
        now,
      })!;
      const jFilter = enqueueAiProcess('art-filter', {
        feedId: 'feed-perm',
        now: now + 1,
      })!;
      const jThinkLen = enqueueAiProcess('art-think-len', {
        feedId: 'feed-perm',
        now: now + 2,
      })!;
      const jHealthy = enqueueAiProcess('art-healthy', {
        feedId: 'feed-perm',
        now: now + 3,
      })!;

      await runDueJobs({ now: now + 10, maxJobs: 6 });

      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db)).toBe(0);
      expect(getJob(jRefusal.id)).toMatchObject({
        status: 'failed',
        attempts: 1,
      });
      expect(getJob(jRefusal.id)?.errorMessage).not.toContain(
        'perm-secret-key',
      );
      expect(getJob(jRefusal.id)?.errorMessage).toContain('[REDACTED]');
      expect(getJob(jFilter.id)).toMatchObject({
        status: 'failed',
        attempts: 1,
      });
      expect(getJob(jThinkLen.id)).toMatchObject({
        status: 'failed',
        attempts: 1,
      });
      expect(getJob(jHealthy.id)).toMatchObject({
        status: 'completed',
        attempts: 1,
      });

      // HTTP 200 401, 402, 403 inline errors fail on attempt 1 instead of retrying 3 times.
      for (const status of [401, 402, 403] as const) {
        db.prepare(
          "DELETE FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
        ).run();
        const artId = `art-http200-${status}`;
        seedArticle(artId);
        responses.push({
          error: {
            code: status,
            message: `Inline ${status} error with perm-secret-key`,
          },
        });
        const job = enqueueAiProcess(artId, { feedId: 'feed-perm', now })!;
        await runDueJobs({ now: now + 20, maxJobs: 3 });
        expect(getJob(job.id)).toMatchObject({
          status: 'failed',
          attempts: 1,
        });
        // An empty balance backs off for an hour; other rejections probe again after a minute.
        expect(
          getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now + 20) - (now + 20),
        ).toBe(status === 402 ? AI_BILLING_COOLDOWN_MS : 60_000);
        expect(getJob(job.id)?.errorMessage).not.toContain('perm-secret-key');
        expect(getJob(job.id)?.errorMessage).toContain('[REDACTED]');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reuses active forced processing fetches while allowing supersedeProcessing successors', async () => {
    const { enqueueFeedFetch, getJob } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 95_000_000;

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('forced-inflight', 'feed_fetch', 'processing', ?, 1, 4, ?, ?)`,
    ).run(JSON.stringify({ feedId: 'feed-forced', force: true }), now, now);

    // Repeated forced refresh reuses the active forced processing job
    const reused = enqueueFeedFetch('feed-forced', {
      force: true,
      now: now + 100,
    });
    expect(reused.id).toBe('forced-inflight');
    expect(reused.status).toBe('processing');

    // URL edit passes supersedeProcessing: true, creating a queued successor
    const superseding = enqueueFeedFetch('feed-forced', {
      force: true,
      supersedeProcessing: true,
      now: now + 200,
    });
    expect(superseding.id).not.toBe('forced-inflight');
    expect(superseding.status).toBe('queued');
    expect(getJob(superseding.id)?.payload).toMatchObject({
      feedId: 'feed-forced',
      force: true,
      supersedeProcessing: true,
    });
  });

  it('coalesces 429 Retry-After, 503 retries (4 attempts, error_count = 1), permanent errors, and leaves supersedeProcessing untouched', async () => {
    const { enqueueFeedFetch, getJob, getRetryDelayMs, runDueJobs } =
      await import('./job-queue');
    const fetcher = await import('./fetcher');
    const { getEffectivePollIntervalMins } =
      await import('#lib/server/feed-management.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 100_000_000;

    // 1. 429 Retry-After coalescing: queued forced successor honors 600s Retry-After instead of running at 0ms
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('feed-429', 'https://rate.example/rss', now, now);

    let release429!: () => void;
    const gate429 = new Promise<void>((resolve) => {
      release429 = resolve;
    });
    const retryAt429 = now + 600_000;
    const fetchSpy = vi.spyOn(fetcher, 'fetchFeed');
    fetchSpy.mockImplementationOnce(async () => {
      await gate429;
      return {
        success: false,
        items: [],
        httpStatus: 429,
        error: 'HTTP 429 Too Many Requests',
        retryAt: retryAt429,
      };
    });

    try {
      const poll429 = enqueueFeedFetch('feed-429', { now });
      const run429 = runDueJobs({ now, maxJobs: 4 });
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

      // Manual forced refresh arrives while unforced poll is in-flight
      const manual429 = enqueueFeedFetch('feed-429', {
        force: true,
        now: now + 50,
      });
      expect(manual429.id).not.toBe(poll429.id);
      expect(manual429.status).toBe('queued');

      release429();
      const res429 = await run429;
      expect(res429.retried).toBe(1);
      // Must NOT immediately execute manual429 at 0 ms!
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      expect(getJob(poll429.id)?.status).toBe('completed');
      expect(getJob(manual429.id)).toMatchObject({
        status: 'queued',
        attempts: 1,
        scheduledAt: retryAt429,
        errorMessage: 'HTTP 429 Too Many Requests',
        payload: { feedId: 'feed-429', force: true },
        result: { retryAt: retryAt429 },
      });

      // Another forced refresh still honors the merged Retry-After floor
      expect(
        enqueueFeedFetch('feed-429', { force: true, now: now + 1_000 })
          .scheduledAt,
      ).toBe(retryAt429);

      // 2. 503 coalescing: runs 4 total attempts (not 8) and increments error_count once (2x backoff, not 4x)
      fetchSpy.mockReset();
      db.prepare(
        'INSERT INTO feeds (id, url, enabled, poll_interval_mins, error_count, created_at, updated_at) VALUES (?, ?, 1, 15, 0, ?, ?)',
      ).run('feed-503', 'https://unavailable.example/rss', now, now);

      let release503!: () => void;
      const gate503 = new Promise<void>((resolve) => {
        release503 = resolve;
      });
      let firstCall = true;
      fetchSpy.mockImplementation(async () => {
        if (firstCall) {
          firstCall = false;
          await gate503;
        }
        return {
          success: false,
          items: [],
          httpStatus: 503,
          error: 'HTTP 503 Service Unavailable',
        };
      });

      let cursor = now + 10_000;
      const poll503 = enqueueFeedFetch('feed-503', { now: cursor });
      const run503First = runDueJobs({ now: cursor, maxJobs: 4 });
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

      const manual503 = enqueueFeedFetch('feed-503', {
        force: true,
        now: cursor + 25,
      });
      expect(manual503.id).not.toBe(poll503.id);

      release503();
      await run503First;

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(getJob(poll503.id)?.status).toBe('completed');
      expect(getJob(manual503.id)).toMatchObject({
        status: 'queued',
        attempts: 1,
        scheduledAt: cursor + getRetryDelayMs(1),
      });

      for (const attempt of [1, 2, 3]) {
        cursor += getRetryDelayMs(attempt) + 1;
        await runDueJobs({ now: cursor, maxJobs: 4 });
      }

      expect(fetchSpy).toHaveBeenCalledTimes(4);
      expect(getJob(manual503.id)).toMatchObject({
        status: 'failed',
        attempts: 4,
      });
      const feed503Row = db
        .prepare('SELECT error_count FROM feeds WHERE id = ?')
        .get('feed-503') as { error_count: number };
      expect(feed503Row.error_count).toBe(1);
      expect(
        getEffectivePollIntervalMins(15, 0, 15, feed503Row.error_count),
      ).toBe(30);

      // 3. Permanent failure fails unforced queued duplicate immediately while keeping forced follow-up queued
      fetchSpy.mockReset();
      db.prepare(
        'INSERT INTO feeds (id, url, enabled, error_count, created_at, updated_at) VALUES (?, ?, 1, 0, ?, ?)',
      ).run('feed-410', 'https://gone.example/rss', now, now);

      let release410!: () => void;
      const gate410 = new Promise<void>((resolve) => {
        release410 = resolve;
      });
      fetchSpy
        .mockImplementationOnce(async () => {
          await gate410;
          return {
            success: false,
            items: [],
            httpStatus: 410,
            permanentFailure: true,
            error: 'HTTP 410 Gone',
          };
        })
        .mockResolvedValueOnce({
          success: true,
          httpStatus: 200,
          subscriptionUrl: 'https://gone.example/rss',
          title: 'Restored Feed',
          items: [],
        });

      const poll410 = enqueueFeedFetch('feed-410', { now });
      const run410 = runDueJobs({ now, maxJobs: 4 });
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      const manual410 = enqueueFeedFetch('feed-410', {
        force: true,
        now: now + 10,
      });
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('poll-410-unforced-dup', 'feed_fetch', 'queued', ?, '{}', '', 0, 4, ?, ?)`,
      ).run(JSON.stringify({ feedId: 'feed-410' }), now + 15, now + 15);
      release410();
      await run410;

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(getJob(poll410.id)).toMatchObject({
        status: 'failed',
        attempts: 1,
      });
      expect(getJob('poll-410-unforced-dup')).toBeNull();
      expect(getJob(manual410.id)).toMatchObject({
        status: 'queued',
        attempts: 0,
        errorMessage: '',
      });

      await runDueJobs({ now: now + 20, maxJobs: 2 });
      expect(getJob(manual410.id)?.status).toBe('completed');
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // 4. supersedeProcessing successor is left untouched when old processing job fails
      const ingester = await import('./ingester');
      let releaseSupersede!: () => void;
      const gateSupersede = new Promise<void>((resolve) => {
        releaseSupersede = resolve;
      });
      const ingestSpy = vi
        .spyOn(ingester, 'ingestFeed')
        .mockImplementationOnce(async () => {
          await gateSupersede;
          return {
            success: false,
            articlesFound: 0,
            articlesNew: 0,
            error: 'Old host 429',
            retryAt: now + 600_000,
          };
        })
        .mockResolvedValueOnce({
          success: true,
          articlesFound: 1,
          articlesNew: 1,
        });

      try {
        db.prepare(
          'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
        ).run('feed-supersede', 'https://new-host.example/rss', now, now);

        const oldJob = enqueueFeedFetch('feed-supersede', {
          force: true,
          now,
        });
        const runSupersede = runDueJobs({ now, maxJobs: 1 });
        await vi.waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));

        const supersedingJob = enqueueFeedFetch('feed-supersede', {
          force: true,
          supersedeProcessing: true,
          now: now + 20,
        });

        releaseSupersede();
        await runSupersede;

        expect(getJob(oldJob.id)?.status).toBe('completed');
        expect(getJob(supersedingJob.id)).toMatchObject({
          status: 'queued',
          attempts: 0,
          scheduledAt: now + 20,
          errorMessage: '',
        });

        await runDueJobs({ now: now + 30, maxJobs: 1 });
        expect(getJob(supersedingJob.id)?.status).toBe('completed');
        expect(ingestSpy).toHaveBeenCalledTimes(2);
      } finally {
        ingestSpy.mockRestore();
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('coalesces processing and queued feed_fetch rows on startup reclaim and lease expiry while preserving force: true', async () => {
    const {
      FEED_FETCH_LEASE_MS,
      getJob,
      getRetryDelayMs,
      reclaimInterruptedProcessingJobs,
      recoverAbandonedJobs,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 110_000_000;

    // Startup reclaim coalescing
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('feed-reclaim-coal', 'https://reclaim.example/rss', now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('reclaim-proc', 'feed_fetch', 'processing', ?, 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-reclaim-coal' }),
      now - 500,
      now - 500,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('reclaim-queued', 'feed_fetch', 'queued', ?, 0, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-reclaim-coal', force: true }),
      now - 200,
      now - 200,
    );

    const reclaimed = reclaimInterruptedProcessingJobs(now);
    expect(reclaimed.jobsRequeued).toBe(1);
    expect(getJob('reclaim-proc')?.status).toBe('completed');
    expect(getJob('reclaim-queued')).toMatchObject({
      status: 'queued',
      attempts: 0,
      scheduledAt: now,
      payload: { feedId: 'feed-reclaim-coal', force: true },
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE status = 'queued' AND json_extract(payload, '$.feedId') = 'feed-reclaim-coal'",
        )
        .pluck()
        .get(),
    ).toBe(1);

    // Lease expiry coalescing (including when processing row had force: true)
    const expiredStart = now - FEED_FETCH_LEASE_MS - 100;
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('feed-lease-coal', 'https://lease.example/rss', now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('lease-proc', 'feed_fetch', 'processing', ?, 2, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-lease-coal', force: true }),
      expiredStart,
      expiredStart,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('lease-queued', 'feed_fetch', 'queued', ?, 0, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-lease-coal' }),
      expiredStart + 1_000,
      expiredStart + 1_000,
    );

    const recovered = recoverAbandonedJobs(now);
    expect(recovered.jobsRequeued).toBe(1);
    expect(getJob('lease-proc')?.status).toBe('completed');
    expect(getJob('lease-queued')).toMatchObject({
      status: 'queued',
      attempts: 2,
      scheduledAt: now + getRetryDelayMs(2),
      payload: { feedId: 'feed-lease-coal', force: true },
    });
  });

  it('ranks processing then queued jobs by created_at ASC ahead of terminal jobs in getLatestFeedFetchJob', async () => {
    const { getLatestFeedFetchJob } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 120_000_000;

    const insert = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES (?, 'feed_fetch', ?, ?, 1, 4, ?)`,
    );
    const payload = JSON.stringify({ feedId: 'feed-order' });
    insert.run('job-proc-older', 'processing', payload, now - 3_000);
    insert.run('job-queued-older', 'queued', payload, now - 2_000);
    insert.run('job-queued-newer', 'queued', payload, now - 1_000);
    insert.run('job-completed-newest', 'completed', payload, now);

    expect(getLatestFeedFetchJob('feed-order')?.id).toBe('job-proc-older');

    db.prepare("UPDATE jobs SET status = 'completed' WHERE id = ?").run(
      'job-proc-older',
    );
    expect(getLatestFeedFetchJob('feed-order')?.id).toBe('job-queued-older');

    db.prepare("UPDATE jobs SET status = 'completed' WHERE id IN (?, ?)").run(
      'job-queued-older',
      'job-queued-newer',
    );
    expect(getLatestFeedFetchJob('feed-order')?.id).toBe(
      'job-completed-newest',
    );
  });

  it('retries transient publisher crawl errors (429 Retry-After, 503, timeout, DNS) without touching feed health and fails permanent errors immediately', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { enqueueArticleCrawl, getJob, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 100_000_000;

    db.prepare(
      "INSERT INTO feeds (id, url, title, enabled, fetch_full_text, error_count, last_error, last_fetch_status, created_at, updated_at) VALUES (?, ?, ?, 1, 1, 0, '', 'success', ?, ?)",
    ).run(
      'feed-crawl-retry',
      'https://crawl-retry.example/rss',
      'Retry Crawl Feed',
      now,
      now,
    );

    const insertArt = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-crawl-retry', ?, ?, 'Stub', '<p>Stub</p>', 'summary', ?, ?, ?)`,
    );
    insertArt.run(
      'art-retry-429',
      'https://crawl-retry.example/429',
      '429 Story',
      now,
      now,
      now,
    );
    insertArt.run(
      'art-perm-404',
      'https://crawl-retry.example/404',
      '404 Story',
      now - 1,
      now - 1,
      now - 1,
    );

    const retryDeadline = now + 90_000;
    let calls429 = 0;
    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => {
        if (url.endsWith('/429')) {
          calls429 += 1;
          if (calls429 === 1) {
            return {
              title: '',
              content: '',
              retryable: true,
              httpStatus: 429,
              retryAt: retryDeadline,
              error: 'HTTP error 429',
            };
          }
          if (calls429 === 2) {
            return {
              title: '',
              content: '',
              retryable: true,
              httpStatus: 503,
              error: 'HTTP error 503',
            };
          }
          return {
            title: '429 Story',
            content:
              '<p>Recovered full article body after transient 429 and 503 retries.</p>',
          };
        }
        return null; // Permanent 404/410/SSRF failure
      });

    try {
      const job429 = enqueueArticleCrawl('art-retry-429', {
        feedId: 'feed-crawl-retry',
        now,
      })!;
      const job404 = enqueueArticleCrawl('art-perm-404', {
        feedId: 'feed-crawl-retry',
        now,
      })!;

      await runDueJobs({ now: now + 10, maxJobs: 4 });

      // Permanent failure failed immediately on attempt 1
      expect(getJob(job404.id)).toMatchObject({
        status: 'failed',
        attempts: 1,
      });

      // Transient 429 rescheduled honoring Retry-After deadline
      const afterFirst = getJob(job429.id)!;
      expect(afterFirst.status).toBe('queued');
      expect(afterFirst.attempts).toBe(1);
      expect(afterFirst.scheduledAt).toBe(retryDeadline);

      // Second attempt fails with 503 and reschedules with exponential backoff
      await runDueJobs({ now: retryDeadline, maxJobs: 4 });
      const afterSecond = getJob(job429.id)!;
      expect(afterSecond.status).toBe('queued');
      expect(afterSecond.attempts).toBe(2);
      expect(afterSecond.scheduledAt).toBeGreaterThan(retryDeadline);

      // Third attempt succeeds and upgrades body_origin to crawled
      await runDueJobs({ now: afterSecond.scheduledAt! + 1, maxJobs: 4 });
      expect(getJob(job429.id)?.status).toBe('completed');
      expect(
        db
          .prepare('SELECT body_origin, content FROM articles WHERE id = ?')
          .get('art-retry-429'),
      ).toEqual({
        body_origin: 'crawled',
        content:
          '<p>Recovered full article body after transient 429 and 503 retries.</p>',
      });

      // Feed health counters never changed across transient or permanent crawls
      expect(
        db
          .prepare(
            'SELECT error_count, last_error, last_fetch_status FROM feeds WHERE id = ?',
          )
          .get('feed-crawl-retry'),
      ).toEqual({
        error_count: 0,
        last_error: '',
        last_fetch_status: 'success',
      });
    } finally {
      fetchPubSpy.mockRestore();
    }
  });

  it('queues fallback AI/Jev scoring and preserves AI-before-Jev ordering across upgraded, unchanged, skipped, and failed crawls', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { enqueueArticleCrawl, runDueJobs } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 110_000_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-terminal-outcomes',
      'https://outcomes.example/rss',
      'Outcomes Feed',
      now,
      now,
    );

    const insertArt = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, saved, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-terminal-outcomes', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertArt.run(
      'out-upgraded',
      'https://outcomes.example/upgraded',
      'Upgraded Stub',
      'Short teaser one.',
      '<p>Short teaser one.</p>',
      'summary',
      0,
      now,
      now,
      now,
    );
    insertArt.run(
      'out-unchanged',
      'https://outcomes.example/unchanged',
      'Unchanged Stub',
      'Existing summary is longer than publisher snippet.',
      '<p>Existing summary is longer than publisher snippet.</p>',
      'summary',
      0,
      now - 1,
      now - 1,
      now - 1,
    );
    insertArt.run(
      'out-skipped',
      'https://outcomes.example/skipped',
      'Saved Body Skipped',
      'Saved summary.',
      '<p>Saved body text protected from overwrite.</p>',
      'full',
      1,
      now - 2,
      now - 2,
      now - 2,
    );
    insertArt.run(
      'out-failed',
      'https://outcomes.example/failed',
      'Failed Stub',
      '',
      '',
      'summary',
      0,
      now - 3,
      now - 3,
      now - 3,
    );

    const orderByArticle = new Map<string, string[]>();
    const recordEvent = (articleId: string, step: string) => {
      const list = orderByArticle.get(articleId) ?? [];
      list.push(step);
      orderByArticle.set(articleId, list);
    };

    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => {
        if (url.endsWith('/upgraded')) {
          recordEvent('out-upgraded', 'crawl');
          return {
            title: 'Upgraded Stub',
            content:
              '<p>Short teaser one. Expanded full article prose from publisher page.</p>',
          };
        }
        if (url.endsWith('/unchanged')) {
          recordEvent('out-unchanged', 'crawl');
          return { title: 'Unchanged Stub', content: '<p>Tiny.</p>' };
        }
        recordEvent('out-failed', 'crawl');
        return null;
      });

    aiMocks.processArticle.mockImplementation(async (articleId?: string) => {
      if (!articleId) return;
      recordEvent(articleId, 'ai');
      db.prepare(
        `INSERT INTO article_ai_metadata (article_id, analysis_status, processed_at, created_at)
         VALUES (?, 'completed', ?, ?)
         ON CONFLICT(article_id) DO UPDATE SET analysis_status = 'completed', processed_at = excluded.processed_at`,
      ).run(articleId, now, now);
    });
    jevMocks.processJevArticle.mockImplementation(
      async (articleId?: string) => {
        if (!articleId) return;
        recordEvent(articleId, 'jev');
        db.prepare(
          'UPDATE articles SET jev_score = 4.2, jev_processed_at = ? WHERE id = ?',
        ).run(now, articleId);
      },
    );

    try {
      // Queue deferred crawls WITHOUT pre-queuing Jev (simulating ingestFeed deferral);
      // for out-skipped, insert a queued crawl before saved=1 was set.
      enqueueArticleCrawl('out-upgraded', {
        feedId: 'feed-terminal-outcomes',
        now,
      });
      enqueueArticleCrawl('out-unchanged', {
        feedId: 'feed-terminal-outcomes',
        now,
      });
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('crawl-saved-skip', 'article_crawl', 'queued', ?, 0, 3, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'out-skipped',
          feedId: 'feed-terminal-outcomes',
          cssSelector: '',
          useProxy: false,
        }),
        now,
        now,
      );
      enqueueArticleCrawl('out-failed', {
        feedId: 'feed-terminal-outcomes',
        now,
      });

      await runDueJobs({ now: now + 20, maxJobs: 12 });

      // Every article received a Jev score after its terminal crawl outcome
      const scores = db
        .prepare(
          'SELECT id, jev_score FROM articles WHERE feed_id = ? ORDER BY id ASC',
        )
        .all('feed-terminal-outcomes') as Array<{
        id: string;
        jev_score: number | null;
      }>;
      expect(scores).toEqual([
        { id: 'out-failed', jev_score: 4.2 },
        { id: 'out-skipped', jev_score: 4.2 },
        { id: 'out-unchanged', jev_score: 4.2 },
        { id: 'out-upgraded', jev_score: 4.2 },
      ]);

      // Articles with analyzable text ran strictly crawl -> ai -> jev; title-only failed stub ran crawl -> jev
      expect(orderByArticle.get('out-upgraded')).toEqual([
        'crawl',
        'ai',
        'jev',
      ]);
      expect(orderByArticle.get('out-unchanged')).toEqual([
        'crawl',
        'ai',
        'jev',
      ]);
      expect(orderByArticle.get('out-skipped')).toEqual(['ai', 'jev']);
      expect(orderByArticle.get('out-failed')).toEqual(['crawl', 'jev']);
    } finally {
      fetchPubSpy.mockRestore();
    }
  });

  it('deduplicates active work, reuses outer transactions, and caps Jev capacity in batch enqueue helpers', async () => {
    const {
      enqueueArticleCrawlBatch,
      enqueueAiProcessBatch,
      enqueueJevProcessBatch,
      DEFAULT_JEV_QUEUE_CAPACITY,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 130_000_000;

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?)',
    ).run('feed-batch-jq', 'https://example.com/jq.xml', now, now);

    const articleIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const id = `jq-batch-${i}`;
      articleIds.push(id);
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, hidden, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-batch-jq',
        `https://example.com/${id}`,
        `Story ${i}`,
        i === 7 ? 1 : 0,
        now,
        now,
        now,
      );
    }

    const counts = db.transaction(() => ({
      crawlFirst: enqueueArticleCrawlBatch(articleIds, {
        feedId: 'feed-batch-jq',
        now,
      }),
      crawlDup: enqueueArticleCrawlBatch(articleIds, {
        feedId: 'feed-batch-jq',
        now,
      }),
      aiFirst: enqueueAiProcessBatch(articleIds, {
        feedId: 'feed-batch-jq',
        now,
      }),
      aiDup: enqueueAiProcessBatch(articleIds, {
        feedId: 'feed-batch-jq',
        now,
      }),
    }))();

    expect(counts).toEqual({
      crawlFirst: 7,
      crawlDup: 0,
      aiFirst: 7,
      aiDup: 0,
    });

    const { enqueueAiRetryBatch } = await import('./job-queue');
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('ui-jq-batch-7-open', 'jq-batch-7', 'open', ?, '{}'),
              ('ui-jq-batch-7-hide', 'jq-batch-7', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run(now, now);
    // jq-batch-0..6 already have active crawl + ai jobs; jq-batch-7 is hidden unsaved hide_on_open with no active crawl
    const retriedIds = enqueueAiRetryBatch(
      articleIds.map((articleId) => ({
        articleId,
        feedId: 'feed-batch-jq',
        interactive: true,
      })),
      { now, limit: 25, db },
    );
    expect(retriedIds).toEqual(['jq-batch-7']);
    expect(
      db
        .prepare(
          "SELECT json_extract(payload, '$.interactive') FROM jobs WHERE type = 'ai_process' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'jq-batch-7'",
        )
        .pluck()
        .get(),
    ).toBe(1);

    const jevFirst = enqueueJevProcessBatch(articleIds, {
      feedId: 'feed-batch-jq',
      now,
    });
    const jevAtCap = enqueueJevProcessBatch(articleIds, {
      feedId: 'feed-batch-jq',
      now,
    });
    expect(jevFirst).toBe(DEFAULT_JEV_QUEUE_CAPACITY);
    expect(jevAtCap).toBe(0);

    const jevArticles = db
      .prepare(
        "SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'jev_process' ORDER BY created_at ASC, rowid ASC",
      )
      .pluck()
      .all();
    expect(jevArticles).toEqual(
      articleIds.slice(0, DEFAULT_JEV_QUEUE_CAPACITY),
    );
  });

  it('refunds startup claim attempts for final-attempt jobs, preserves attempts === 1 failure counting, and keeps full-text crawls working after restarts', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const fetcher = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const {
      cancelQueuedCrawlWorkForFeeds,
      getJob,
      reclaimInterruptedProcessingJobs,
      runDueJobs,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT INTO feeds (id, url, enabled, fetch_full_text, error_count, last_fetch_status, created_at, updated_at) VALUES (?, ?, 1, 1, 0, 'success', ?, ?), (?, ?, 1, 0, 0, 'success', ?, ?)",
    ).run(
      'feed-final-reclaim',
      'https://final-reclaim.example/rss',
      now,
      now,
      'feed-first-attempt',
      'https://first-attempt.example/rss',
      now,
      now,
    );

    const teaser = 'Short RSS summary before publisher crawl.';
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'art-final-crawl',
      'feed-final-reclaim',
      'guid-final-1',
      'https://final-reclaim.example/post-1',
      'Interrupted Final Crawl',
      teaser,
      `<p>${teaser}</p>`,
      now,
      now,
      now,
      'art-repoll-crawl',
      'feed-final-reclaim',
      'guid-final-2',
      'https://final-reclaim.example/post-2',
      'Interrupted Then Repolled Crawl',
      teaser,
      `<p>${teaser}</p>`,
      now - 1,
      now - 1,
      now - 1,
    );

    // Interrupted 2/2 article_crawl, 4/4 feed_fetch, and 1/4 first-attempt feed_fetch
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('crawl-2of2', 'article_crawl', 'processing', ?, 2, 2, ?, ?),
              ('crawl-repoll-2of2', 'article_crawl', 'processing', ?, 2, 2, ?, ?),
              ('feed-4of4', 'feed_fetch', 'processing', ?, 4, 4, ?, ?),
              ('feed-1of4', 'feed_fetch', 'processing', ?, 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-final-crawl',
        feedId: 'feed-final-reclaim',
      }),
      now - 100,
      now - 100,
      JSON.stringify({
        articleId: 'art-repoll-crawl',
        feedId: 'feed-final-reclaim',
      }),
      now - 100,
      now - 100,
      JSON.stringify({ feedId: 'feed-final-reclaim' }),
      now - 100,
      now - 100,
      JSON.stringify({ feedId: 'feed-first-attempt' }),
      now - 100,
      now - 100,
    );

    const reclaimed = reclaimInterruptedProcessingJobs(now);
    expect(reclaimed).toEqual({
      jobsRequeued: 4,
      jobsFailed: 0,
      fetchLogsRecovered: 0,
    });
    expect(getJob('crawl-2of2')).toMatchObject({
      status: 'queued',
      attempts: 1,
      maxAttempts: 2,
      scheduledAt: now,
      startedAt: null,
    });
    expect(getJob('crawl-repoll-2of2')).toMatchObject({
      status: 'queued',
      attempts: 1,
      maxAttempts: 2,
      scheduledAt: now,
    });
    expect(getJob('feed-4of4')).toMatchObject({
      status: 'queued',
      attempts: 3,
      maxAttempts: 4,
      scheduledAt: now,
    });
    expect(getJob('feed-1of4')).toMatchObject({
      status: 'queued',
      attempts: 0,
      maxAttempts: 4,
      scheduledAt: now,
    });

    // If queued crawl work for crawl-repoll-2of2 is cancelled (no failed tombstone!),
    // subsequent polls in ingester.ts still enqueue full-text crawls.
    db.prepare("DELETE FROM jobs WHERE id = 'crawl-repoll-2of2'").run();

    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValue({
        title: 'Full Publisher Body',
        content: `<p>${teaser} Complete full-text body recovered after container restart.</p>`,
        imageUrl: undefined,
      });
    const fetchFeedSpy = vi
      .spyOn(fetcher, 'fetchFeed')
      .mockImplementation(async (url) => {
        if (url.includes('first-attempt')) {
          return {
            success: false,
            items: [],
            httpStatus: 503,
            error: 'HTTP 503 Service Unavailable',
          };
        }
        return {
          success: true,
          items: [
            {
              guid: 'guid-final-2',
              url: 'https://final-reclaim.example/post-2',
              title: 'Interrupted Then Repolled Crawl',
              summary: teaser,
              content: `<p>${teaser}</p>`,
              categories: [],
            },
          ],
        };
      });

    try {
      await runDueJobs({ now: Date.now() + 1_000, maxJobs: 8 });

      // Reclaimed 2/2 crawl completed and upgraded article text
      expect(getJob('crawl-2of2')).toMatchObject({
        status: 'completed',
        attempts: 2,
      });
      expect(
        db
          .prepare('SELECT content FROM articles WHERE id = ?')
          .pluck()
          .get('art-final-crawl'),
      ).toContain('Complete full-text body recovered');

      // Reclaimed 4/4 feed_fetch ran and re-enqueued crawl for art-repoll-crawl via ingester.ts:L850-L869
      expect(getJob('feed-4of4')).toMatchObject({
        status: 'completed',
        attempts: 4,
      });
      const repollCrawl = db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-repoll-crawl'",
        )
        .get() as { status: string } | undefined;
      expect(repollCrawl?.status).toBe('completed');

      // Reclaimed 1/4 feed_fetch ran with attempts === 1 and incremented error_count once
      expect(getJob('feed-1of4')).toMatchObject({
        status: 'queued',
        attempts: 1,
      });
      const firstAttemptFeed = db
        .prepare('SELECT error_count FROM feeds WHERE id = ?')
        .get('feed-first-attempt') as { error_count: number };
      expect(firstAttemptFeed.error_count).toBe(1);

      // Verify cancelQueuedCrawlWorkForFeeds + subsequent ingestFeed also enqueues crawl when interrupted crawl was reclaimed
      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES ('art-toggle-crawl', 'feed-final-reclaim', 'guid-final-3', 'https://final-reclaim.example/post-3', 'Toggle Crawl', ?, ?, ?, ?, ?)`,
      ).run(teaser, `<p>${teaser}</p>`, now, now, now);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
         VALUES ('crawl-toggle-2of2', 'article_crawl', 'processing', ?, 2, 2, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'art-toggle-crawl',
          feedId: 'feed-final-reclaim',
        }),
        now,
        now,
      );
      reclaimInterruptedProcessingJobs(now + 20);
      expect(cancelQueuedCrawlWorkForFeeds(['feed-final-reclaim'])).toBe(1);
      fetchFeedSpy.mockResolvedValueOnce({
        success: true,
        items: [
          {
            guid: 'guid-final-3',
            url: 'https://final-reclaim.example/post-3',
            title: 'Toggle Crawl',
            summary: teaser,
            content: `<p>${teaser}</p>`,
            categories: [],
          },
        ],
      });
      await ingestFeed({ feedId: 'feed-final-reclaim', force: true });
      const reEnqueued = db
        .prepare(
          "SELECT status, attempts FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-toggle-crawl'",
        )
        .get() as { status: string; attempts: number } | undefined;
      expect(reEnqueued).toEqual({ status: 'queued', attempts: 0 });
    } finally {
      fetchPubSpy.mockRestore();
      fetchFeedSpy.mockRestore();
    }
  });

  it('deletes active fetch logs on startup reclaim, restores prior last_fetch_status, honors retryAt, and records zero restart 24h errors', async () => {
    const { getFeedHealth } = await import('#lib/server/feed-management.ts');
    const { getJob, reclaimInterruptedProcessingJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 140_000_000;

    db.prepare(
      `INSERT INTO feeds (id, url, enabled, error_count, last_fetch_status, last_fetch_at, last_error, created_at, updated_at)
       VALUES ('feed-healthy-restart', 'https://healthy.example/rss', 1, 0, 'fetching', ?, '', ?, ?),
              ('feed-err-restart', 'https://err.example/rss', 1, 1, 'fetching', ?, 'HTTP 502', ?, ?),
              ('feed-never-restart', 'https://never.example/rss', 1, 0, 'fetching', ?, '', ?, ?),
              ('feed-supersede-restart', 'https://new-url.example/rss', 1, 0, 'never', NULL, '', ?, ?)`,
    ).run(
      now - 1_000,
      now - 10_000,
      now - 100,
      now - 1_000,
      now - 10_000,
      now - 100,
      now - 100,
      now - 10_000,
      now - 100,
      now - 10_000,
      now - 50,
    );

    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, error_message, started_at, completed_at, created_at)
       VALUES ('log-healthy-prev', 'feed-healthy-restart', 'success', '', ?, ?, ?),
              ('log-healthy-inflight', 'feed-healthy-restart', 'fetching', '', ?, NULL, ?),
              ('log-err-prev', 'feed-err-restart', 'error', 'HTTP 502', ?, ?, ?),
              ('log-err-inflight', 'feed-err-restart', 'fetching', '', ?, NULL, ?),
              ('log-never-pending', 'feed-never-restart', 'pending', '', NULL, NULL, ?),
              ('log-supersede-old-err', 'feed-supersede-restart', 'error', 'Old host error', ?, ?, ?),
              ('log-supersede-inflight', 'feed-supersede-restart', 'fetching', '', ?, NULL, ?)`,
    ).run(
      now - 5_000,
      now - 4_900,
      now - 5_000,
      now - 100,
      now - 100,
      now - 5_000,
      now - 4_900,
      now - 5_000,
      now - 100,
      now - 100,
      now - 100,
      now - 5_000,
      now - 4_900,
      now - 5_000,
      now - 100,
      now - 100,
    );

    const retryDeadline = now + 180_000;
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, started_at, created_at)
       VALUES ('job-healthy-restart', 'feed_fetch', 'processing', ?, '{}', 1, 4, ?, ?, ?),
              ('job-err-restart', 'feed_fetch', 'processing', ?, ?, 2, 4, ?, ?, ?),
              ('job-supersede-old', 'feed_fetch', 'processing', ?, '{}', 1, 4, ?, ?, ?),
              ('job-supersede-new', 'feed_fetch', 'queued', ?, '{}', 0, 4, ?, NULL, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-healthy-restart' }),
      now - 100,
      now - 100,
      now - 100,
      JSON.stringify({ feedId: 'feed-err-restart' }),
      JSON.stringify({ retryAt: retryDeadline }),
      now - 100,
      now - 100,
      now - 100,
      JSON.stringify({ feedId: 'feed-supersede-restart' }),
      now - 100,
      now - 100,
      now - 100,
      JSON.stringify({
        feedId: 'feed-supersede-restart',
        force: true,
        supersedeProcessing: true,
      }),
      now - 50,
      now - 50,
    );

    const recovered = reclaimInterruptedProcessingJobs(now);
    expect(recovered).toEqual({
      jobsRequeued: 3,
      jobsFailed: 0,
      fetchLogsRecovered: 4,
    });

    // All pending/fetching logs deleted; completed logs preserved
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM feed_fetch_logs WHERE status IN ('pending', 'fetching')",
        )
        .pluck()
        .get(),
    ).toBe(0);

    const statuses = db
      .prepare(
        'SELECT id, last_fetch_status, error_count FROM feeds WHERE id IN (?, ?, ?, ?) ORDER BY id',
      )
      .all(
        'feed-err-restart',
        'feed-healthy-restart',
        'feed-never-restart',
        'feed-supersede-restart',
      );
    expect(statuses).toEqual([
      { id: 'feed-err-restart', last_fetch_status: 'error', error_count: 1 },
      {
        id: 'feed-healthy-restart',
        last_fetch_status: 'success',
        error_count: 0,
      },
      { id: 'feed-never-restart', last_fetch_status: 'never', error_count: 0 },
      {
        id: 'feed-supersede-restart',
        last_fetch_status: 'never',
        error_count: 0,
      },
    ]);

    // Zero restart-induced 24h errors in feed-management health checks
    const healthyHealth = getFeedHealth('feed-healthy-restart', now);
    expect(healthyHealth).toMatchObject({
      lastFetchStatus: 'success',
      errorCount: 0,
      recentErrorCount: 0,
    });
    const errHealth = getFeedHealth('feed-err-restart', now);
    expect(errHealth).toMatchObject({
      lastFetchStatus: 'error',
      errorCount: 1,
      recentErrorCount: 1,
    });
    const neverHealth = getFeedHealth('feed-never-restart', now);
    expect(neverHealth).toMatchObject({
      lastFetchStatus: 'never',
      errorCount: 0,
      recentErrorCount: 0,
    });

    // Honors stored retryAt on startup while keeping immediate now scheduling otherwise
    expect(getJob('job-healthy-restart')?.scheduledAt).toBe(now);
    expect(getJob('job-err-restart')).toMatchObject({
      status: 'queued',
      attempts: 1,
      scheduledAt: retryDeadline,
      result: { retryAt: retryDeadline },
    });
    expect(getJob('job-supersede-old')?.status).toBe('completed');
    expect(getJob('job-supersede-new')).toMatchObject({
      status: 'queued',
      attempts: 0,
      scheduledAt: now - 50,
    });
  });

  it('applies exponential backoff and preserves retryAt on expired leases and recovers null started_at rows across all job types', async () => {
    const {
      AI_PROCESS_LEASE_MS,
      ARTICLE_CRAWL_LEASE_MS,
      FEED_FETCH_LEASE_MS,
      JEV_PROCESS_LEASE_MS,
      getJob,
      getNextQueuedJobAt,
      getRetryDelayMs,
      isClaimableFeedFetchJob,
      reclaimInterruptedProcessingJobs,
      recoverAbandonedJobs,
      runDueJobs,
    } = await import('./job-queue');
    const ingester = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const baseAt = 150_000_000;

    // Lookup index (14), Reddit comments_url (15), recovery visibility indexes (16), article_body_origin_provenance (17), visible_chronological_article_indexes (22), ai_cache_lookup_and_status_indexes (23), feed_redirect_and_poll_suspension_lifecycle (222), webhook_delivery_and_job_covering_indexes (223), and operational_history_retention_indexes (229) coexist.
    expect(
      db
        .prepare(
          'SELECT version FROM schema_migrations WHERE version IN (14, 15, 16, 17, 22, 23, 156, 222, 223, 229) ORDER BY version',
        )
        .pluck()
        .all(),
    ).toEqual([14, 15, 16, 17, 22, 23, 156, 222, 223, 229]);

    // Startup reclaim also recovers null started_at processing rows immediately
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('startup-null-crawl', 'article_crawl', 'processing', ?, 2, 2, NULL, ?)`,
    ).run(JSON.stringify({ articleId: 'art-startup-null' }), baseAt);
    expect(reclaimInterruptedProcessingJobs(baseAt + 50)).toEqual({
      jobsRequeued: 1,
      jobsFailed: 0,
      fetchLogsRecovered: 0,
    });
    expect(getJob('startup-null-crawl')).toMatchObject({
      status: 'queued',
      attempts: 1,
      scheduledAt: baseAt + 50,
    });
    db.prepare("DELETE FROM jobs WHERE id = 'startup-null-crawl'").run();

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?), (?, ?, 1, 0, ?, ?), (?, ?, 1, 0, ?, ?), (?, ?, 1, 0, ?, ?)',
    ).run(
      'feed-null-lease',
      'https://null-lease.example/rss',
      baseAt,
      baseAt,
      'feed-coal-retryat',
      'https://coal-retryat.example/rss',
      baseAt,
      baseAt,
      'feed-direct-long-retryat',
      'https://direct-long.example/rss',
      baseAt,
      baseAt,
      'feed-direct-short-retryat',
      'https://direct-short.example/rss',
      baseAt,
      baseAt,
    );
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'art-null-lease',
      'feed-null-lease',
      'https://null-lease.example/post',
      'Null Lease Post',
      'Summary text.',
      '<p>Summary text.</p>',
      baseAt,
      baseAt,
      baseAt,
    );

    const directRetryAt = baseAt + FEED_FETCH_LEASE_MS + 600_000;
    const coalescedRetryAt = baseAt + FEED_FETCH_LEASE_MS + 900_000;

    // Insert null started_at processing rows across all 4 job types + crawl-gated AI job
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, started_at, created_at)
       VALUES ('null-feed', 'feed_fetch', 'processing', ?, ?, 2, 4, NULL, NULL, ?),
              ('null-crawl', 'article_crawl', 'processing', ?, '{}', 1, 2, NULL, NULL, ?),
              ('blocked-ai-q', 'ai_process', 'queued', ?, '{}', 0, 3, ?, NULL, ?),
              ('null-ai', 'ai_process', 'processing', ?, '{}', 2, 3, NULL, NULL, ?),
              ('null-jev', 'jev_process', 'processing', ?, '{}', 3, 4, NULL, NULL, ?),
              ('coal-proc-retryat', 'feed_fetch', 'processing', ?, ?, 1, 4, NULL, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-null-lease' }),
      JSON.stringify({ retryAt: directRetryAt }),
      baseAt,
      JSON.stringify({
        articleId: 'art-null-lease',
        feedId: 'feed-null-lease',
      }),
      baseAt,
      JSON.stringify({
        articleId: 'art-null-lease',
        feedId: 'feed-null-lease',
      }),
      baseAt,
      baseAt + 10,
      JSON.stringify({ articleId: 'art-other-ai' }),
      baseAt,
      JSON.stringify({ articleId: 'art-other-jev' }),
      baseAt,
      JSON.stringify({ feedId: 'feed-coal-retryat' }),
      JSON.stringify({ retryAt: coalescedRetryAt }),
      baseAt,
      baseAt,
    );

    // getNextQueuedJobAt evaluates COALESCE(started_at, created_at) and wakes at earliest lease (2m crawl)
    expect(getNextQueuedJobAt(baseAt + 1_000)).toBe(
      baseAt + ARTICLE_CRAWL_LEASE_MS,
    );

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, started_at, created_at)
       VALUES ('blocked-feed-q', 'feed_fetch', 'queued', ?, '{}', 0, 4, ?, NULL, ?),
              ('coal-q-retryat', 'feed_fetch', 'queued', ?, '{}', 0, 4, ?, NULL, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-null-lease' }),
      baseAt,
      baseAt + 10,
      JSON.stringify({ feedId: 'feed-coal-retryat', force: true }),
      baseAt + 100,
      baseAt + 100,
    );

    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
       VALUES ('null-fetch-log', 'feed-null-lease', 'fetching', NULL, ?)`,
    ).run(baseAt);

    // While null-feed is processing, blocked-feed-q is not claimable
    expect(isClaimableFeedFetchJob('blocked-feed-q', baseAt + 1_000)).toBe(
      false,
    );

    // At 2m: null-crawl expires with 30s backoff; 5m and 10m leases remain active
    const atCrawlExpiry = baseAt + ARTICLE_CRAWL_LEASE_MS;
    expect(recoverAbandonedJobs(atCrawlExpiry)).toEqual({
      jobsRequeued: 1,
      jobsFailed: 0,
      fetchLogsRecovered: 0,
    });
    expect(getJob('null-crawl')).toMatchObject({
      status: 'queued',
      attempts: 1,
      scheduledAt: atCrawlExpiry + getRetryDelayMs(1),
    });
    expect(getJob('null-ai')?.status).toBe('processing');
    expect(getJob('null-jev')?.status).toBe('processing');
    expect(getJob('null-feed')?.status).toBe('processing');

    // At 5m: null-ai (attempts=2 -> 60s) and null-jev (attempts=3 -> 120s) expire
    const atScoringExpiry =
      baseAt + Math.max(AI_PROCESS_LEASE_MS, JEV_PROCESS_LEASE_MS);
    expect(recoverAbandonedJobs(atScoringExpiry)).toEqual({
      jobsRequeued: 2,
      jobsFailed: 0,
      fetchLogsRecovered: 0,
    });
    expect(getJob('null-ai')).toMatchObject({
      status: 'queued',
      attempts: 2,
      scheduledAt: atScoringExpiry + getRetryDelayMs(2),
    });
    expect(getJob('null-jev')).toMatchObject({
      status: 'queued',
      attempts: 3,
      scheduledAt: atScoringExpiry + getRetryDelayMs(3),
    });

    // At 10m: null-feed (coalesced into blocked-feed-q), coal-proc-retryat, direct retryAt jobs, and null-fetch-log expire
    const atFeedExpiry = baseAt + FEED_FETCH_LEASE_MS;
    const shortRetryAt = atFeedExpiry + 5_000;
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, started_at, created_at)
       VALUES ('direct-long-retryat', 'feed_fetch', 'processing', ?, ?, 2, 4, NULL, ?),
              ('direct-short-retryat', 'feed_fetch', 'processing', ?, ?, 2, 4, NULL, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-direct-long-retryat' }),
      JSON.stringify({ retryAt: directRetryAt }),
      baseAt,
      JSON.stringify({ feedId: 'feed-direct-short-retryat' }),
      JSON.stringify({ retryAt: shortRetryAt }),
      baseAt,
    );

    expect(recoverAbandonedJobs(atFeedExpiry)).toEqual({
      jobsRequeued: 4,
      jobsFailed: 0,
      fetchLogsRecovered: 1,
    });
    expect(getJob('direct-long-retryat')).toMatchObject({
      status: 'queued',
      attempts: 2,
      scheduledAt: directRetryAt,
      result: { retryAt: directRetryAt },
    });
    expect(getJob('direct-short-retryat')).toMatchObject({
      status: 'queued',
      attempts: 2,
      scheduledAt: atFeedExpiry + getRetryDelayMs(2),
      result: { retryAt: shortRetryAt },
    });
    expect(getJob('null-feed')?.status).toBe('completed');
    expect(getJob('blocked-feed-q')).toMatchObject({
      status: 'queued',
      attempts: 2,
      scheduledAt: Math.max(atFeedExpiry + getRetryDelayMs(2), directRetryAt),
      result: { retryAt: directRetryAt },
    });
    expect(getJob('coal-q-retryat')).toMatchObject({
      status: 'queued',
      attempts: 1,
      scheduledAt: coalescedRetryAt,
      payload: { feedId: 'feed-coal-retryat', force: true },
      result: { retryAt: coalescedRetryAt },
    });
    expect(
      db
        .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
        .pluck()
        .get('null-fetch-log'),
    ).toBe('error');

    // Lease expiry also leaves supersedeProcessing URL updates untouched without incrementing error_count
    db.prepare(
      "INSERT INTO feeds (id, url, enabled, error_count, last_fetch_status, created_at, updated_at) VALUES ('feed-supersede-lease', 'https://updated-url.example/rss', 1, 0, 'never', ?, ?)",
    ).run(baseAt, baseAt + 100);
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
       VALUES ('supersede-lease-log', 'feed-supersede-lease', 'fetching', NULL, ?)`,
    ).run(baseAt);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, started_at, created_at)
       VALUES ('supersede-lease-old', 'feed_fetch', 'processing', ?, 1, 4, NULL, NULL, ?),
              ('supersede-lease-new', 'feed_fetch', 'queued', ?, 0, 4, ?, NULL, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-supersede-lease' }),
      baseAt,
      JSON.stringify({
        feedId: 'feed-supersede-lease',
        force: true,
        supersedeProcessing: true,
      }),
      baseAt + 100,
      baseAt + 100,
    );
    expect(recoverAbandonedJobs(atFeedExpiry)).toEqual({
      jobsRequeued: 1,
      jobsFailed: 0,
      fetchLogsRecovered: 1,
    });
    expect(getJob('supersede-lease-old')?.status).toBe('completed');
    expect(getJob('supersede-lease-new')).toMatchObject({
      status: 'queued',
      attempts: 0,
      scheduledAt: baseAt + 100,
    });
    expect(
      db
        .prepare(
          'SELECT last_fetch_status, error_count FROM feeds WHERE id = ?',
        )
        .get('feed-supersede-lease'),
    ).toEqual({ last_fetch_status: 'never', error_count: 0 });

    // Once retryAt has elapsed, blocked-feed-q is claimable and runs cleanly
    expect(isClaimableFeedFetchJob('blocked-feed-q', directRetryAt)).toBe(true);
    const ingestSpy = vi.spyOn(ingester, 'ingestFeed').mockResolvedValue({
      success: true,
      articlesFound: 0,
      articlesNew: 0,
    });
    try {
      await runDueJobs({
        now: directRetryAt,
        maxJobs: 1,
        jobId: 'blocked-feed-q',
      });
      expect(getJob('blocked-feed-q')?.status).toBe('completed');
    } finally {
      ingestSpy.mockRestore();
    }
  });

  it('cancels and deletes feed jobs via $.feedId and $.articleId while preserving unrelated rows', async () => {
    const {
      AI_PROCESS_JOB_TYPE,
      ARTICLE_CRAWL_JOB_TYPE,
      cancelQueuedArticleWorkForFeeds,
      cancelQueuedCrawlWorkForFeeds,
      deleteJobsForFeeds,
      FEED_FETCH_JOB_TYPE,
      getJob,
      JEV_PROCESS_JOB_TYPE,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 130_000_000;

    expect(deleteJobsForFeeds([], db)).toBe(0);
    expect(cancelQueuedCrawlWorkForFeeds([], db)).toBe(0);
    expect(cancelQueuedArticleWorkForFeeds([], db)).toBe(0);

    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?)',
    );
    insertFeed.run('feed-cancel-a', 'https://cancel-a.example/rss', now, now);
    insertFeed.run('feed-cancel-b', 'https://cancel-b.example/rss', now, now);
    insertFeed.run('feed-keep', 'https://keep.example/rss', now, now);

    const insertArticle = db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    insertArticle.run(
      'art-cancel-a1',
      'feed-cancel-a',
      'https://cancel-a.example/1',
      'Cancel A1',
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-cancel-a2',
      'feed-cancel-a',
      'https://cancel-a.example/2',
      'Cancel A2',
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-cancel-b1',
      'feed-cancel-b',
      'https://cancel-b.example/1',
      'Cancel B1',
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-keep-1',
      'feed-keep',
      'https://keep.example/1',
      'Keep 1',
      now,
      now,
      now,
    );

    const insertJob = db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at) VALUES (?, ?, ?, ?, 0, 3, ?)',
    );
    // Crawl cancellation targets queued article_crawl jobs via $.feedId or $.articleId only
    insertJob.run(
      'crawl-queued-by-feed',
      ARTICLE_CRAWL_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'orphan-crawl', feedId: 'feed-cancel-a' }),
      now,
    );
    insertJob.run(
      'crawl-queued-by-article',
      ARTICLE_CRAWL_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'art-cancel-a1' }),
      now,
    );
    insertJob.run(
      'crawl-processing-a',
      ARTICLE_CRAWL_JOB_TYPE,
      'processing',
      JSON.stringify({ articleId: 'art-cancel-a2', feedId: 'feed-cancel-a' }),
      now,
    );
    insertJob.run(
      'crawl-queued-keep',
      ARTICLE_CRAWL_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'art-keep-1' }),
      now,
    );
    insertJob.run(
      'ai-queued-by-article',
      AI_PROCESS_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'art-cancel-a1' }),
      now,
    );
    insertJob.run(
      'ai-queued-by-feed',
      AI_PROCESS_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'art-cancel-b1', feedId: 'feed-cancel-b' }),
      now,
    );
    insertJob.run(
      'ai-processing-b',
      AI_PROCESS_JOB_TYPE,
      'processing',
      JSON.stringify({ articleId: 'art-cancel-b1' }),
      now,
    );
    insertJob.run(
      'jev-queued-by-article',
      JEV_PROCESS_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'art-cancel-b1' }),
      now,
    );
    insertJob.run(
      'feed-fetch-queued-a',
      FEED_FETCH_JOB_TYPE,
      'queued',
      JSON.stringify({ feedId: 'feed-cancel-a' }),
      now,
    );
    insertJob.run(
      'feed-fetch-completed-b',
      FEED_FETCH_JOB_TYPE,
      'completed',
      JSON.stringify({ feedId: 'feed-cancel-b' }),
      now,
    );
    insertJob.run(
      'ai-queued-keep',
      AI_PROCESS_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'art-keep-1', feedId: 'feed-keep' }),
      now,
    );
    insertJob.run(
      'malformed-payload-job',
      ARTICLE_CRAWL_JOB_TYPE,
      'queued',
      '{not-json',
      now,
    );

    // 1. cancelQueuedCrawlWorkForFeeds removes only queued article_crawl jobs for feed-cancel-a
    expect(cancelQueuedCrawlWorkForFeeds(['feed-cancel-a'], db)).toBe(2);
    expect(getJob('crawl-queued-by-feed')).toBeNull();
    expect(getJob('crawl-queued-by-article')).toBeNull();
    expect(getJob('crawl-processing-a')?.status).toBe('processing');
    expect(getJob('ai-queued-by-article')?.status).toBe('queued');
    expect(getJob('crawl-queued-keep')?.status).toBe('queued');

    // Re-add one queued crawl job on feed-cancel-b to verify cancelQueuedArticleWorkForFeeds
    insertJob.run(
      'crawl-queued-b',
      ARTICLE_CRAWL_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'art-cancel-b1' }),
      now,
    );

    const insertMeta = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertMeta.run(
      'meta-a1',
      'art-cancel-a1',
      'failed',
      'timeout',
      now - 10,
      now,
    );
    insertMeta.run(
      'meta-a2',
      'art-cancel-a2',
      'failed',
      'no queued ai job',
      now - 10,
      now,
    );
    insertMeta.run('meta-b1', 'art-cancel-b1', 'completed', '', now - 10, now);
    insertMeta.run(
      'meta-keep',
      'art-keep-1',
      'failed',
      'keep error',
      now - 10,
      now,
    );

    const insertRefresh = db.prepare(
      `INSERT INTO ranking_refresh_queue (article_id, requested_revision, heuristic_revision, not_before, created_at)
       VALUES (?, 1, 1, ?, ?)`,
    );
    insertRefresh.run('art-cancel-a1', now, now);
    insertRefresh.run('art-cancel-b1', now, now);
    insertRefresh.run('art-keep-1', now, now);

    // 2. cancelQueuedArticleWorkForFeeds settles pending/failed AI metadata with queued AI jobs as skipped,
    // deletes queued crawl/AI/Jev jobs, and clears ranking_refresh_queue rows
    expect(
      cancelQueuedArticleWorkForFeeds(['feed-cancel-a', 'feed-cancel-b'], db),
    ).toBe(6); // 4 queued article jobs + 2 ranking_refresh_queue rows

    expect(getJob('ai-queued-by-article')).toBeNull();
    expect(getJob('ai-queued-by-feed')).toBeNull();
    expect(getJob('jev-queued-by-article')).toBeNull();
    expect(getJob('crawl-queued-b')).toBeNull();
    expect(getJob('ai-processing-b')?.status).toBe('processing');
    expect(getJob('feed-fetch-queued-a')?.status).toBe('queued');
    expect(getJob('feed-fetch-completed-b')?.status).toBe('completed');
    expect(getJob('ai-queued-keep')?.status).toBe('queued');

    expect(
      db
        .prepare(
          'SELECT article_id, analysis_status, analysis_error, processed_at FROM article_ai_metadata ORDER BY article_id',
        )
        .all(),
    ).toEqual([
      {
        article_id: 'art-cancel-a1',
        analysis_status: 'skipped',
        analysis_error: '',
        processed_at: now - 10,
      },
      {
        article_id: 'art-cancel-a2',
        analysis_status: 'failed',
        analysis_error: 'no queued ai job',
        processed_at: now - 10,
      },
      {
        article_id: 'art-cancel-b1',
        analysis_status: 'completed',
        analysis_error: '',
        processed_at: now - 10,
      },
      {
        article_id: 'art-keep-1',
        analysis_status: 'failed',
        analysis_error: 'keep error',
        processed_at: now - 10,
      },
    ]);
    expect(
      db.prepare('SELECT article_id FROM ranking_refresh_queue').all(),
    ).toEqual([{ article_id: 'art-keep-1' }]);

    // 3. deleteJobsForFeeds deletes all remaining jobs (queued, processing, completed) for those feeds
    expect(deleteJobsForFeeds(['feed-cancel-a', 'feed-cancel-b'], db)).toBe(4);
    expect(getJob('crawl-processing-a')).toBeNull();
    expect(getJob('ai-processing-b')).toBeNull();
    expect(getJob('feed-fetch-queued-a')).toBeNull();
    expect(getJob('feed-fetch-completed-b')).toBeNull();
    expect(getJob('crawl-queued-keep')?.status).toBe('queued');
    expect(getJob('ai-queued-keep')?.status).toBe('queued');
    expect(getJob('malformed-payload-job')?.status).toBe('queued');
  });

  it('handles 16,383-feed json_each(?) batches without hitting SQLite bind parameter limits', async () => {
    const {
      AI_PROCESS_JOB_TYPE,
      ARTICLE_CRAWL_JOB_TYPE,
      cancelQueuedArticleWorkForFeeds,
      cancelQueuedCrawlWorkForFeeds,
      deleteJobsForFeeds,
      FEED_FETCH_JOB_TYPE,
      getJob,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 140_000_000;

    // 1 + 2 * 16_383 = 32_767 exceeds SQLite's default SQLITE_MAX_VARIABLE_NUMBER (32,766)
    const largeFeedBatch = Array.from(
      { length: 16_383 },
      (_, index) => `bulk-feed-${index}`,
    );
    const matchedByFeedId = largeFeedBatch[0];
    const matchedByArticleId = largeFeedBatch[16_382];

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?), (?, ?, 1, ?, ?)',
    ).run(
      matchedByFeedId,
      'https://bulk-0.example/rss',
      now,
      now,
      matchedByArticleId,
      'https://bulk-last.example/rss',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'bulk-art-last',
      matchedByArticleId,
      'https://bulk-last.example/1',
      'Bulk Last',
      now,
      now,
      now,
    );

    const insertJob = db.prepare(
      'INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at) VALUES (?, ?, ?, ?, 0, 3, ?)',
    );
    insertJob.run(
      'bulk-crawl-feed',
      ARTICLE_CRAWL_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'missing-art', feedId: matchedByFeedId }),
      now,
    );
    insertJob.run(
      'bulk-crawl-article',
      ARTICLE_CRAWL_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'bulk-art-last' }),
      now,
    );
    insertJob.run(
      'bulk-ai-article',
      AI_PROCESS_JOB_TYPE,
      'queued',
      JSON.stringify({ articleId: 'bulk-art-last' }),
      now,
    );
    insertJob.run(
      'bulk-feed-processing',
      FEED_FETCH_JOB_TYPE,
      'processing',
      JSON.stringify({ feedId: matchedByFeedId }),
      now,
    );

    expect(cancelQueuedCrawlWorkForFeeds(largeFeedBatch, db)).toBe(2);
    expect(getJob('bulk-crawl-feed')).toBeNull();
    expect(getJob('bulk-crawl-article')).toBeNull();

    expect(cancelQueuedArticleWorkForFeeds(largeFeedBatch, db)).toBe(1);
    expect(getJob('bulk-ai-article')).toBeNull();
    expect(getJob('bulk-feed-processing')?.status).toBe('processing');

    expect(deleteJobsForFeeds(largeFeedBatch, db)).toBe(1);
    expect(getJob('bulk-feed-processing')).toBeNull();
  });

  it('preserves retryAt floors, supersedeProcessing, exhausted duplicate failures, and uncoalesced results during recovery', async () => {
    const {
      FEED_FETCH_LEASE_MS,
      getJob,
      getRetryDelayMs,
      recoverAbandonedJobs,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 150_000_000;
    const expiredStart = now - FEED_FETCH_LEASE_MS - 1_000;
    const futureRetryAt = now + 300_000;

    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    );
    for (const id of [
      'rec-retry-floor',
      'rec-supersede',
      'rec-exhausted',
      'rec-uncoalesced',
    ]) {
      insertFeed.run(id, `https://${id}.example/rss`, now, now);
    }

    const insertJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, started_at, created_at)
       VALUES (?, 'feed_fetch', ?, ?, ?, ?, 4, ?, ?, ?)`,
    );

    // 1. Coalesced recovery merges processing jobResult.retryAt with backoff floor
    insertJob.run(
      'rec-retry-proc',
      'processing',
      JSON.stringify({ feedId: 'rec-retry-floor' }),
      JSON.stringify({ retryAt: futureRetryAt }),
      1,
      null,
      expiredStart,
      expiredStart,
    );
    insertJob.run(
      'rec-retry-queued',
      'queued',
      JSON.stringify({ feedId: 'rec-retry-floor', force: true }),
      '{}',
      0,
      now - 500,
      null,
      expiredStart + 100,
    );

    // 2. Superseding successor completes processing + non-superseding duplicate
    insertJob.run(
      'rec-sup-proc',
      'processing',
      JSON.stringify({ feedId: 'rec-supersede' }),
      '{}',
      1,
      null,
      expiredStart,
      expiredStart,
    );
    insertJob.run(
      'rec-sup-dup',
      'queued',
      JSON.stringify({ feedId: 'rec-supersede', force: true }),
      '{}',
      0,
      now - 400,
      null,
      expiredStart + 100,
    );
    insertJob.run(
      'rec-sup-winner',
      'queued',
      JSON.stringify({
        feedId: 'rec-supersede',
        force: true,
        supersedeProcessing: true,
      }),
      '{}',
      0,
      now - 200,
      null,
      expiredStart + 200,
    );

    // 3. Exhausted processing job fails unforced queued duplicate while keeping forced follow-up queued
    insertJob.run(
      'rec-exh-proc',
      'processing',
      JSON.stringify({ feedId: 'rec-exhausted' }),
      '{}',
      4,
      null,
      expiredStart,
      expiredStart,
    );
    insertJob.run(
      'rec-exh-dup',
      'queued',
      JSON.stringify({ feedId: 'rec-exhausted' }),
      '{}',
      0,
      now - 100,
      null,
      expiredStart + 100,
    );
    insertJob.run(
      'rec-exh-forced',
      'queued',
      JSON.stringify({ feedId: 'rec-exhausted', force: true }),
      '{}',
      0,
      now - 50,
      null,
      expiredStart + 150,
    );

    // 4. Uncoalesced recovery requeues with exponential backoff and leaves `result` untouched
    insertJob.run(
      'rec-uncoal-proc',
      'processing',
      JSON.stringify({ feedId: 'rec-uncoalesced' }),
      JSON.stringify({ preservedMarker: 'keep-me' }),
      1,
      null,
      expiredStart,
      expiredStart,
    );

    const recovered = recoverAbandonedJobs(now);
    expect(recovered).toMatchObject({
      jobsRequeued: 3,
      jobsFailed: 1,
    });

    expect(getJob('rec-retry-proc')).toMatchObject({
      status: 'completed',
      result: { coalescedInto: 'rec-retry-queued', retryAt: futureRetryAt },
    });
    expect(getJob('rec-retry-queued')).toMatchObject({
      status: 'queued',
      attempts: 1,
      scheduledAt: futureRetryAt,
      result: { retryAt: futureRetryAt },
    });

    expect(getJob('rec-sup-proc')).toMatchObject({
      status: 'completed',
      result: { supersededBy: 'rec-sup-winner' },
    });
    expect(getJob('rec-sup-dup')).toMatchObject({
      status: 'completed',
      result: { supersededBy: 'rec-sup-winner' },
    });
    expect(getJob('rec-sup-winner')?.status).toBe('queued');

    expect(getJob('rec-exh-proc')?.status).toBe('failed');
    expect(getJob('rec-exh-dup')).toMatchObject({
      status: 'failed',
      attempts: 4,
    });
    expect(getJob('rec-exh-forced')).toMatchObject({
      status: 'queued',
      attempts: 0,
      errorMessage: '',
    });

    expect(getJob('rec-uncoal-proc')).toMatchObject({
      status: 'queued',
      scheduledAt: now + getRetryDelayMs(1),
      result: { preservedMarker: 'keep-me' },
    });
  });

  it('caps slow Feed A to 1 active crawl slot and completes Feed B crawls, AI, and Jev scoring in batch 1 (live clock)', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const {
      ARTICLE_CRAWL_JOB_TYPE,
      claimNextJob,
      enqueueAiProcess,
      enqueueArticleCrawl,
      enqueueJevProcess,
      getJob,
      runDueJobs,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const planRows = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT 1 FROM jobs active_crawl
         WHERE active_crawl.type = ?
           AND active_crawl.status IN ('queued', 'processing')
           AND active_crawl.status = 'processing'
           AND CASE WHEN json_valid(active_crawl.payload) = 1
                    THEN json_extract(active_crawl.payload, '$.feedId') END = ?`,
      )
      .all(ARTICLE_CRAWL_JOB_TYPE, 'feed-slow-a') as Array<{ detail: string }>;
    expect(
      planRows.some((row) =>
        row.detail.includes('idx_jobs_active_feed_lookup'),
      ),
    ).toBe(true);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?), (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-slow-a',
      'https://slow-a.example/rss',
      'Slow Feed A',
      now,
      now,
      'feed-healthy-b',
      'https://healthy-b.example/rss',
      'Healthy Feed B',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const slowCrawlIds: string[] = [];
    for (let i = 1; i <= 30; i += 1) {
      const id = `slow-a-art-${i}`;
      const ts = now - 200 + i;
      insertArticle.run(
        id,
        'feed-slow-a',
        `https://slow-a.example/posts/${i}`,
        `Slow Article ${i}`,
        'Short feed teaser text for AI.',
        '<p>Short feed teaser text for AI.</p>',
        ts,
        ts,
        ts,
      );
      const crawl = enqueueArticleCrawl(id, {
        feedId: 'feed-slow-a',
        now: ts,
      });
      if (crawl) slowCrawlIds.push(crawl.id);
      enqueueAiProcess(id, { feedId: 'feed-slow-a', now: ts });
      enqueueJevProcess(id, { feedId: 'feed-slow-a', now: ts });
    }

    const healthyJobs: Array<{
      articleId: string;
      crawlId: string;
      aiId: string;
      jevId: string;
    }> = [];
    for (let i = 1; i <= 2; i += 1) {
      const id = `healthy-b-art-${i}`;
      const ts = now - 50 + i;
      insertArticle.run(
        id,
        'feed-healthy-b',
        `https://healthy-b.example/posts/${i}`,
        `Healthy Article ${i}`,
        'Responsive feed summary sentence.',
        '<p>Responsive feed summary sentence.</p>',
        ts,
        ts,
        ts,
      );
      const crawl = enqueueArticleCrawl(id, {
        feedId: 'feed-healthy-b',
        now: ts,
      })!;
      const ai = enqueueAiProcess(id, { feedId: 'feed-healthy-b', now: ts })!;
      const jev = enqueueJevProcess(id, { feedId: 'feed-healthy-b', now: ts })!;
      healthyJobs.push({
        articleId: id,
        crawlId: crawl.id,
        aiId: ai.id,
        jevId: jev.id,
      });
    }

    const directClaim1 = claimNextJob(now + 10, {
      allowFeed: false,
      allowCrawl: true,
      allowScoring: false,
    });
    const directClaim2 = claimNextJob(now + 10, {
      allowFeed: false,
      allowCrawl: true,
      allowScoring: false,
    });
    const directClaim3 = claimNextJob(now + 10, {
      allowFeed: false,
      allowCrawl: true,
      allowScoring: false,
    });
    expect((directClaim1?.payload as { feedId?: string }).feedId).toBe(
      'feed-slow-a',
    );
    expect((directClaim2?.payload as { feedId?: string }).feedId).toBe(
      'feed-healthy-b',
    );
    expect(directClaim3).toBeNull();

    db.prepare(
      "UPDATE jobs SET status = 'queued', attempts = 0, started_at = NULL WHERE id IN (?, ?)",
    ).run(directClaim1!.id, directClaim2!.id);

    let releaseSlowFeed!: () => void;
    const slowFeedGate = new Promise<void>((resolve) => {
      releaseSlowFeed = resolve;
    });
    let slowFeedReleased = false;
    const activeByFeed = new Map<string, number>();
    const peakActiveByFeed = new Map<string, number>();

    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => {
        const feedKey = url.includes('slow-a.example')
          ? 'feed-slow-a'
          : 'feed-healthy-b';
        const nextActive = (activeByFeed.get(feedKey) ?? 0) + 1;
        activeByFeed.set(feedKey, nextActive);
        peakActiveByFeed.set(
          feedKey,
          Math.max(peakActiveByFeed.get(feedKey) ?? 0, nextActive),
        );
        try {
          if (feedKey === 'feed-slow-a') {
            if (!slowFeedReleased) {
              await slowFeedGate;
            }
            return null;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {
            title: 'Healthy Full Text',
            content:
              '<p>Responsive feed summary sentence. Full extracted publisher article body with detailed technical analysis and benchmarks.</p>',
            imageUrl: undefined,
          };
        } finally {
          activeByFeed.set(feedKey, (activeByFeed.get(feedKey) ?? 1) - 1);
        }
      });

    aiMocks.processArticle.mockImplementation(async (articleId?: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (articleId) {
        db.prepare(
          `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
           VALUES (?, ?, 'AI summary', 'ready', ?, ?)
           ON CONFLICT(article_id) DO UPDATE SET analysis_status = 'ready', processed_at = excluded.processed_at`,
        ).run(`ai-meta-${articleId}`, articleId, Date.now(), Date.now());
      }
    });
    jevMocks.processJevArticle.mockImplementation(
      async (articleId?: string) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (articleId) {
          db.prepare('UPDATE articles SET jev_score = 88 WHERE id = ?').run(
            articleId,
          );
        }
      },
    );

    try {
      const batchPromise = runDueJobs({ maxJobs: 24 });

      await vi.waitFor(
        () => {
          for (const item of healthyJobs) {
            expect(getJob(item.crawlId)?.status).toBe('completed');
            expect(getJob(item.aiId)?.status).toBe('completed');
            expect(
              db
                .prepare('SELECT jev_score FROM articles WHERE id = ?')
                .pluck()
                .get(item.articleId),
            ).toBe(88);
          }
        },
        { timeout: 3_000 },
      );

      const slowProcessingCount = db
        .prepare(
          `SELECT COUNT(*) AS count FROM jobs
           WHERE type = ? AND status = 'processing'
             AND json_extract(payload, '$.feedId') = 'feed-slow-a'`,
        )
        .pluck()
        .get(ARTICLE_CRAWL_JOB_TYPE) as number;
      expect(slowProcessingCount).toBe(1);
      expect(peakActiveByFeed.get('feed-slow-a')).toBe(1);

      slowFeedReleased = true;
      releaseSlowFeed();
      await batchPromise;

      expect(peakActiveByFeed.get('feed-slow-a')).toBe(1);
      expect(peakActiveByFeed.get('feed-healthy-b')).toBe(1);
      expect(slowCrawlIds.length).toBe(30);
    } finally {
      slowFeedReleased = true;
      releaseSlowFeed();
      fetchPubSpy.mockRestore();
    }
  });

  it('claims crawls round-robin across feeds, caps per-feed crawls when contended, and drains a lone feed across waves', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { enqueueArticleCrawl, getJob, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    for (const feedId of ['feed-rr-a', 'feed-rr-b', 'feed-rr-c', 'feed-rr-d']) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
      ).run(feedId, `https://${feedId}.example/rss`, feedId, now, now);
    }

    const insertArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Teaser', '<p>Teaser</p>', ?, ?, ?)`,
    );

    for (let i = 1; i <= 6; i += 1) {
      const ts = now - 500 + i;
      insertArticle.run(
        `rr-a-${i}`,
        'feed-rr-a',
        `https://feed-rr-a.example/${i}`,
        `A ${i}`,
        ts,
        ts,
        ts,
      );
      enqueueArticleCrawl(`rr-a-${i}`, { feedId: 'feed-rr-a', now: ts });
    }
    for (const [idx, feedId] of (
      ['feed-rr-b', 'feed-rr-c', 'feed-rr-d'] as const
    ).entries()) {
      const ts = now - 100 + idx + 1;
      const artId = `${feedId}-1`;
      insertArticle.run(
        artId,
        feedId,
        `https://${feedId}.example/1`,
        artId,
        ts,
        ts,
        ts,
      );
      enqueueArticleCrawl(artId, { feedId, now: ts });
    }

    const crawledFeeds: string[] = [];
    let fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => {
        const host = new URL(url).hostname.split('.')[0];
        crawledFeeds.push(host);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return {
          title: 'Extracted',
          content:
            '<p>Teaser plus full extracted article content from publisher.</p>',
          imageUrl: undefined,
        };
      });

    try {
      await runDueJobs({ maxJobs: 4 });
      expect(new Set(crawledFeeds)).toEqual(
        new Set(['feed-rr-a', 'feed-rr-b', 'feed-rr-c', 'feed-rr-d']),
      );

      crawledFeeds.length = 0;
      await runDueJobs({ maxJobs: 5 });
      expect(crawledFeeds).toEqual([
        'feed-rr-a',
        'feed-rr-a',
        'feed-rr-a',
        'feed-rr-a',
        'feed-rr-a',
      ]);
    } finally {
      fetchPubSpy.mockRestore();
    }

    const capNow = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?), (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-fast-cap',
      'https://fast-cap.example/rss',
      'Fast',
      capNow,
      capNow,
      'feed-slow-cap',
      'https://slow-cap.example/rss',
      'Slow',
      capNow,
      capNow,
    );
    const fastCrawlIds: string[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const ts = capNow - 200 + i;
      insertArticle.run(
        `fast-cap-${i}`,
        'feed-fast-cap',
        `https://fast-cap.example/${i}`,
        `Fast ${i}`,
        ts,
        ts,
        ts,
      );
      fastCrawlIds.push(
        enqueueArticleCrawl(`fast-cap-${i}`, {
          feedId: 'feed-fast-cap',
          now: ts,
        })!.id,
      );
    }
    const slowCapJobs: string[] = [];
    for (let i = 1; i <= 2; i += 1) {
      const ts = capNow - 100 + i;
      insertArticle.run(
        `slow-cap-${i}`,
        'feed-slow-cap',
        `https://slow-cap.example/${i}`,
        `Slow ${i}`,
        ts,
        ts,
        ts,
      );
      slowCapJobs.push(
        enqueueArticleCrawl(`slow-cap-${i}`, {
          feedId: 'feed-slow-cap',
          now: ts,
        })!.id,
      );
    }

    fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => {
        const delayMs = url.includes('fast-cap.example') ? 2 : 35;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return {
          title: 'Extracted',
          content: '<p>Teaser plus full extracted publisher body text.</p>',
          imageUrl: undefined,
        };
      });

    try {
      await runDueJobs({ maxJobs: 4 });
      expect(getJob(slowCapJobs[0])?.status).toBe('completed');
      expect(getJob(slowCapJobs[1])?.status).toBe('completed');
      const fastCompleted = fastCrawlIds.filter(
        (id) => getJob(id)?.status === 'completed',
      );
      expect(fastCompleted).toHaveLength(2);
    } finally {
      fetchPubSpy.mockRestore();
    }
  });

  it('interleaves Jev backfill, AI backfill, and article scoring across feeds', async () => {
    const {
      AI_PROCESS_JOB_TYPE,
      DEFAULT_JEV_JOBS_PER_RUN,
      enqueueAiBackfill,
      enqueueAiProcess,
      enqueueJevBackfill,
      JEV_PROCESS_JOB_TYPE,
      runDueJobs,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    expect(DEFAULT_JEV_JOBS_PER_RUN).toBe(4);

    for (const feedId of ['feed-score-a', 'feed-score-b', 'feed-score-c']) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(feedId, `https://${feedId}.example/rss`, feedId, now, now);
    }

    const insertArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, jev_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Readable summary text', '<p>Readable body text</p>', NULL, ?, ?, ?)`,
    );

    for (let i = 1; i <= 8; i += 1) {
      const ts = now + 100 + i;
      insertArticle.run(
        `score-a-${i}`,
        'feed-score-a',
        `https://feed-score-a.example/${i}`,
        `Score A ${i}`,
        ts,
        ts,
        ts,
      );
    }
    for (const [idx, feedId] of (
      ['feed-score-b', 'feed-score-c'] as const
    ).entries()) {
      for (let i = 1; i <= 2; i += 1) {
        const ts = now + idx * 10 + i;
        const artId = `${feedId}-${i}`;
        insertArticle.run(
          artId,
          feedId,
          `https://${feedId}.example/${i}`,
          artId,
          ts,
          ts,
          ts,
        );
      }
    }

    // With AI enabled, seed ready metadata on feed-score-a/b/c for step 1 so Jev backfill isn't held behind pending AI
    const insReadyMeta = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, processed_at, created_at)
       VALUES (?, ?, 'ready', ?, ?)`,
    );
    for (let i = 1; i <= 8; i += 1) {
      insReadyMeta.run(`rm-a-${i}`, `score-a-${i}`, now, now);
    }
    for (const feedId of ['feed-score-b', 'feed-score-c'] as const) {
      for (let i = 1; i <= 2; i += 1) {
        insReadyMeta.run(`rm-${feedId}-${i}`, `${feedId}-${i}`, now, now);
      }
    }

    expect(enqueueJevBackfill({ now })).toBe(4);
    const jevBackfillFeeds = db
      .prepare(
        `SELECT json_extract(payload, '$.feedId') AS feed_id
         FROM jobs WHERE type = ? AND status = 'queued'`,
      )
      .all(JEV_PROCESS_JOB_TYPE) as Array<{ feed_id: string }>;
    expect(new Set(jevBackfillFeeds.map((r) => r.feed_id))).toEqual(
      new Set(['feed-score-a', 'feed-score-b', 'feed-score-c']),
    );
    expect(
      jevBackfillFeeds.filter((r) => r.feed_id === 'feed-score-a'),
    ).toHaveLength(2);

    db.prepare('DELETE FROM jobs').run();
    db.prepare('DELETE FROM article_ai_metadata').run();
    expect(enqueueAiBackfill({ now, limit: 3 })).toBe(3);
    const aiBackfillFeeds = db
      .prepare(
        `SELECT json_extract(payload, '$.feedId') AS feed_id
         FROM jobs WHERE type = ? AND status = 'queued'`,
      )
      .all(AI_PROCESS_JOB_TYPE) as Array<{ feed_id: string }>;
    expect(new Set(aiBackfillFeeds.map((r) => r.feed_id))).toEqual(
      new Set(['feed-score-a', 'feed-score-b', 'feed-score-c']),
    );

    db.prepare('DELETE FROM jobs').run();
    for (let i = 1; i <= 8; i += 1) {
      enqueueAiProcess(`score-a-${i}`, {
        feedId: 'feed-score-a',
        now: now - 50 + i,
      });
    }
    enqueueAiProcess('feed-score-b-1', { feedId: 'feed-score-b', now });
    enqueueAiProcess('feed-score-c-1', {
      feedId: 'feed-score-c',
      now: now + 1,
    });
    // Mark feed-score-b-2 and feed-score-c-2 AI-ready so Jev backfill can score them alongside AI executions
    insReadyMeta.run('rm-b-2', 'feed-score-b-2', now, now);
    insReadyMeta.run('rm-c-2', 'feed-score-c-2', now, now);

    const aiScoredArticles: string[] = [];
    const jevScoredArticles: string[] = [];
    aiMocks.processArticle.mockImplementation(async (articleId?: string) => {
      if (articleId) aiScoredArticles.push(articleId);
    });
    jevMocks.processJevArticle.mockImplementation(
      async (articleId?: string) => {
        if (articleId) jevScoredArticles.push(articleId);
      },
    );

    await runDueJobs({ now: now + 200, maxJobs: 6 });
    expect(aiScoredArticles.slice(0, 3)).toEqual([
      'score-a-1',
      'feed-score-b-1',
      'feed-score-c-1',
    ]);
    expect(jevScoredArticles).toContain('feed-score-b-2');
    expect(jevScoredArticles).toContain('feed-score-c-2');
  });

  it('defers jev_process behind active ai_process in worker claims and schedule queries until AI finishes or is disabled', async () => {
    const {
      enqueueAiProcess,
      enqueueJevProcess,
      getJob,
      getNextQueuedJobAt,
      runDueJobs,
    } = await import('./job-queue');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 130_000_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-ai-hold', 'https://ai-hold.example/rss', 'AI Hold', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-ai-hold', 'feed-ai-hold', 'https://ai-hold.example/1', 'Held Story', 'Summary text', '<p>Summary text</p>', ?, ?, ?)`,
    ).run(now, now, now);

    const events: string[] = [];
    aiMocks.processArticle.mockImplementation(async (articleId?: string) => {
      events.push(`ai:${articleId}`);
      if (articleId) {
        db.prepare(
          `INSERT INTO article_ai_metadata (id, article_id, analysis_status, processed_at, created_at)
           VALUES (?, ?, 'ready', ?, ?)
           ON CONFLICT(article_id) DO UPDATE SET analysis_status = 'ready'`,
        ).run(`m-${articleId}`, articleId, now, now);
      }
    });
    jevMocks.processJevArticle.mockImplementation(
      async (articleId?: string) => {
        events.push(`jev:${articleId}`);
        if (articleId) {
          db.prepare('UPDATE articles SET jev_score = 0.8 WHERE id = ?').run(
            articleId,
          );
        }
      },
    );

    const aiJob = enqueueAiProcess('art-ai-hold', {
      feedId: 'feed-ai-hold',
      now,
    })!;
    const jevJob = enqueueJevProcess('art-ai-hold', {
      feedId: 'feed-ai-hold',
      feedback: true,
      now,
    })!;

    await runDueJobs({ now: now + 10, maxJobs: 4 });
    expect(getJob(aiJob.id)?.status).toBe('completed');
    expect(getJob(jevJob.id)?.status).toBe('completed');
    expect(events).toEqual(['ai:art-ai-hold', 'jev:art-ai-hold']);

    events.length = 0;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-ai-release', 'feed-ai-hold', 'https://ai-hold.example/2', 'Release Story', 'Summary text', '<p>Summary text</p>', ?, ?, ?)`,
    ).run(now + 20, now + 20, now + 20);
    const retryAt = now + 120_000;
    aiMocks.processArticle.mockRejectedValueOnce(
      new ProviderHttpError('Rate limited', 429, retryAt),
    );
    const aiRetry = enqueueAiProcess('art-ai-release', {
      feedId: 'feed-ai-hold',
      now: now + 20,
    })!;
    const jevHeld = enqueueJevProcess('art-ai-release', {
      feedId: 'feed-ai-hold',
      feedback: true,
      now: now + 20,
    })!;

    await runDueJobs({ now: now + 30, maxJobs: 4 });
    expect(getJob(aiRetry.id)?.status).toBe('queued');
    expect(getJob(jevHeld.id)?.status).toBe('queued');
    expect(jevMocks.processJevArticle).toHaveBeenCalledTimes(1);
    expect(getNextQueuedJobAt(now + 30)).toBe(retryAt);

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', 'false', ?)
       ON CONFLICT(key) DO UPDATE SET value = 'false', updated_at = excluded.updated_at`,
    ).run(now + 40);
    expect(getNextQueuedJobAt(now + 40)).toBe(now + 20);
    await runDueJobs({ now: now + 40, maxJobs: 2 });
    expect(getJob(jevHeld.id)?.status).toBe('completed');
    expect(events).toEqual(['jev:art-ai-release']);
  });

  it('uses idx_jobs_active_article_lookup for active crawl and AI guard subqueries', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    const guardQueries = [
      `EXPLAIN QUERY PLAN
       SELECT a.id FROM articles a
       WHERE NOT EXISTS (
         SELECT 1 FROM jobs ai
         WHERE ai.type = 'ai_process'
           AND ai.status IN ('queued', 'processing')
           AND CASE WHEN json_valid(ai.payload) = 1
                    THEN json_extract(ai.payload, '$.articleId') END = +a.id
       )`,
      `EXPLAIN QUERY PLAN
       SELECT q.article_id FROM ranking_refresh_queue q
       WHERE NOT EXISTS (
         SELECT 1 FROM jobs crawl
         WHERE crawl.type = 'article_crawl'
           AND crawl.status IN ('queued', 'processing')
           AND CASE WHEN json_valid(crawl.payload) = 1
                    THEN json_extract(crawl.payload, '$.articleId') END = +q.article_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM jobs ai
         WHERE ai.type = 'ai_process'
           AND ai.status IN ('queued', 'processing')
           AND CASE WHEN json_valid(ai.payload) = 1
                    THEN json_extract(ai.payload, '$.articleId') END = +q.article_id
       )`,
      `EXPLAIN QUERY PLAN
       SELECT id FROM jobs
       WHERE status = 'queued'
         AND NOT EXISTS (
           SELECT 1 FROM jobs active_ai
           WHERE active_ai.type = 'ai_process'
             AND active_ai.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(active_ai.payload) = 1
                      THEN json_extract(active_ai.payload, '$.articleId') END =
                 CASE WHEN json_valid(jobs.payload) = 1
                      THEN json_extract(jobs.payload, '$.articleId') END
         )`,
    ];

    for (const sql of guardQueries) {
      const planRows = db.prepare(sql).all() as Array<{ detail: string }>;
      const planText = planRows.map((row) => row.detail).join('\n');
      expect(planText).toMatch(/idx_jobs_(?:active_)?article_lookup/);
    }
  });

  it('preserves ranking refresh holds across startup AI attempt refunds and releases pending AI holds on terminal lease expiry', async () => {
    const {
      AI_PROCESS_LEASE_MS,
      getJob,
      reclaimInterruptedProcessingJobs,
      recoverAbandonedJobs,
      refillAiBackfillWave,
      runDueJobs,
    } = await import('./job-queue');
    const { markArticleForRankingRefresh } =
      await import('#lib/server/ranking-freshness.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const baseAt = 160_000_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-lease-ai-guard',
      'https://lease-ai-guard.example/rss',
      'Lease AI Guard',
      baseAt,
      baseAt,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
       VALUES ('art-restart-ai', 'feed-lease-ai-guard', 'https://lease-ai-guard.example/1', 'Restart AI Story', 'Summary 1', '<p>Summary 1</p>', 0, 0, ?, ?, ?),
              ('art-expired-ai', 'feed-lease-ai-guard', 'https://lease-ai-guard.example/2', 'Expired AI Story', 'Summary 2', '<p>Summary 2</p>', 0, 0, ?, ?, ?)`,
    ).run(baseAt, baseAt, baseAt, baseAt + 1, baseAt + 1, baseAt + 1);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, created_at)
       VALUES ('meta-restart-ai', 'art-restart-ai', 'pending', ?),
              ('meta-expired-ai', 'art-expired-ai', 'pending', ?)`,
    ).run(baseAt, baseAt + 1);

    markArticleForRankingRefresh('art-restart-ai', undefined, baseAt);
    markArticleForRankingRefresh('art-expired-ai', undefined, baseAt + 1);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('ai-restart-3of3', 'ai_process', 'processing', ?, 3, 3, NULL, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-restart-ai',
        feedId: 'feed-lease-ai-guard',
      }),
      baseAt,
    );

    expect(reclaimInterruptedProcessingJobs(baseAt + 50)).toEqual({
      jobsRequeued: 1,
      jobsFailed: 0,
      fetchLogsRecovered: 0,
    });
    expect(getJob('ai-restart-3of3')).toMatchObject({
      status: 'queued',
      attempts: 2,
      scheduledAt: baseAt + 50,
    });
    expect(refillAiBackfillWave({ now: baseAt + 50 })).toBe(0);

    const events: string[] = [];
    aiMocks.processArticle.mockImplementation(async (articleId?: string) => {
      events.push(`ai:${articleId}`);
      if (articleId) {
        db.prepare(
          "UPDATE article_ai_metadata SET analysis_status = 'ready', processed_at = ? WHERE article_id = ?",
        ).run(baseAt + 60, articleId);
      }
    });
    jevMocks.processJevArticle.mockImplementation(
      async (articleId?: string) => {
        events.push(`jev:${articleId}`);
        if (articleId) {
          db.prepare('UPDATE articles SET jev_score = 0.85 WHERE id = ?').run(
            articleId,
          );
        }
      },
    );

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('ai-expired-3of3', 'ai_process', 'processing', ?, 3, 3, NULL, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-expired-ai',
        feedId: 'feed-lease-ai-guard',
      }),
      baseAt,
    );

    const atAiExpiry = baseAt + AI_PROCESS_LEASE_MS;
    expect(recoverAbandonedJobs(atAiExpiry)).toEqual({
      jobsRequeued: 0,
      jobsFailed: 1,
      fetchLogsRecovered: 0,
    });
    expect(getJob('ai-expired-3of3')?.status).toBe('failed');
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .pluck()
        .get('art-expired-ai'),
    ).toBe('failed');

    await runDueJobs({ now: atAiExpiry + 10, maxJobs: 6 });
    expect(getJob('ai-restart-3of3')?.status).toBe('completed');
    expect(events).toContain('ai:art-restart-ai');
    expect(events).toContain('jev:art-restart-ai');
    expect(events).toContain('jev:art-expired-ai');
    expect(events.indexOf('ai:art-restart-ai')).toBeLessThan(
      events.indexOf('jev:art-restart-ai'),
    );
    expect(events).not.toContain('ai:art-expired-ai');
    expect(refillAiBackfillWave({ now: atAiExpiry + 20 })).toBe(0);
  });

  it('preserves publisher Retry-After on interactive reader opens (#159/#215) and drains >25 unread stubs durably across batches and restarts (#161)', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const {
      enqueueArticleCrawl,
      enqueueUnreadStubCrawlsForFeed,
      getJob,
      retryFailedArticleCrawls,
      runDueJobs,
    } = await import('./job-queue');
    const db = testDb.db;
    const baseNow = 1_900_000_000_000;
    const publisherRetryAt = baseNow + 15 * 60 * 1000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-retry-after',
      'https://retry-after.example/rss',
      'Retry After Feed',
      baseNow,
      baseNow,
    );
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin, read, fetched_at, created_at, updated_at
       ) VALUES ('art-429', 'feed-retry-after', 'https://retry-after.example/429', 'Rate Limited Story', 'Teaser', '<p>Teaser</p>', 'summary', 0, ?, ?, ?)`,
    ).run(baseNow, baseNow, baseNow);

    // Queued retry job after publisher 429 with Retry-After
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('crawl-429-q', 'article_crawl', 'queued', ?, ?, 'Publisher returned HTTP 429', 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-429',
        feedId: 'feed-retry-after',
        cssSelector: '',
        useProxy: false,
      }),
      JSON.stringify({
        retryable: true,
        httpStatus: 429,
        retryAt: publisherRetryAt,
      }),
      publisherRetryAt,
      baseNow,
    );

    // Reader opens article interactively before Retry-After elapses -> marks interactive: true WITHOUT shortening scheduled_at or wiping attempts!
    const reopened = enqueueArticleCrawl('art-429', {
      feedId: 'feed-retry-after',
      now: baseNow + 5_000,
      interactive: true,
    });
    expect(reopened?.id).toBe('crawl-429-q');
    expect(getJob('crawl-429-q')).toMatchObject({
      status: 'queued',
      attempts: 1,
      scheduledAt: publisherRetryAt,
      payload: expect.objectContaining({ interactive: true }),
      result: expect.objectContaining({ retryAt: publisherRetryAt }),
    });

    // Global manual retry also respects publisher Retry-After floor on settled failed jobs
    db.prepare(
      `UPDATE jobs
       SET status = 'failed', completed_at = ?, scheduled_at = NULL
       WHERE id = 'crawl-429-q'`,
    ).run(baseNow + 6_000);
    expect(retryFailedArticleCrawls({ now: baseNow + 10_000 })).toBe(1);
    expect(getJob('crawl-429-q')?.scheduledAt).toBeGreaterThanOrEqual(
      publisherRetryAt,
    );

    // #161 Durable backfill across >25 unread stubs (34 stubs: initial 25 + remaining 9 drained automatically on next runDueJobs / restart)
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-durable-backfill',
      'https://durable-backfill.example/rss',
      'Durable Backfill Feed',
      baseNow,
      baseNow,
    );
    const insertStub = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin, read, fetched_at, created_at, updated_at
       ) VALUES (?, 'feed-durable-backfill', ?, ?, 'Stub teaser', '<p>Stub teaser</p>', 'summary', 0, ?, ?, ?)`,
    );
    for (let i = 1; i <= 34; i += 1) {
      const ts = baseNow - i * 100;
      insertStub.run(
        `durable-stub-${i}`,
        `https://durable-backfill.example/post-${i}`,
        `Durable Stub ${i}`,
        ts,
        ts,
        ts,
      );
    }

    // Initial settings-enable queues the first bounded batch of 25
    expect(
      enqueueUnreadStubCrawlsForFeed('feed-durable-backfill', { now: baseNow }),
    ).toBe(25);

    const crawlSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url: string) => {
        if (url.endsWith('/post-1')) {
          // Unchanged stub -> settles as completed non-upgraded marker that must NOT re-crawl!
          return { title: 'Unchanged', content: '<p>Stub</p>' };
        }
        return {
          title: 'Expanded Story',
          content: `<p>Expanded full article body for ${url} with detailed paragraphs exceeding minimum threshold.</p>`,
        };
      });

    try {
      // Drain across bounded batches (simulating worker cycles + restart)
      await runDueJobs({ now: baseNow + 60_000, maxJobs: 20 });
      await runDueJobs({ now: baseNow + 120_000, maxJobs: 20 });
      await runDueJobs({ now: baseNow + 180_000, maxJobs: 20 });

      const upgradedCount = db
        .prepare(
          `SELECT COUNT(*) FROM articles
           WHERE feed_id = 'feed-durable-backfill' AND body_origin = 'crawled'`,
        )
        .pluck()
        .get() as number;
      expect(upgradedCount).toBe(33);

      // post-1 stayed 'summary' with a settled marker and was NOT re-queued on another cycle
      await runDueJobs({ now: baseNow + 240_000, maxJobs: 10 });
      expect(crawlSpy).toHaveBeenCalledTimes(34);

      // Simulate legacy pre-provenance payloads (missing $.cssSelector / $.useProxy) on all 34 settled jobs,
      // plus one >30d pruned crawled article (no job row) that must NOT re-crawl when css_selector is added.
      db.prepare(
        `UPDATE jobs
         SET payload = json_object('articleId', json_extract(payload, '$.articleId'), 'feedId', 'feed-durable-backfill')
         WHERE type = 'article_crawl' AND json_extract(payload, '$.feedId') = 'feed-durable-backfill'`,
      ).run();
      db.prepare(
        `INSERT INTO articles (
           id, feed_id, url, title, summary, content, body_origin, read, fetched_at, created_at, updated_at
         ) VALUES (
           'durable-pruned-crawled', 'feed-durable-backfill', 'https://durable-backfill.example/pruned-old',
           'Pruned 40d Crawled', 'Teaser', '<p>40-day-old crawled body with pruned job row.</p>', 'crawled', 0, ?, ?, ?
         )`,
      ).run(
        baseNow - 40 * 86_400_000,
        baseNow - 40 * 86_400_000,
        baseNow - 40 * 86_400_000,
      );

      const { stampLegacyCrawlJobSettingsForFeed } =
        await import('./job-queue');
      stampLegacyCrawlJobSettingsForFeed('feed-durable-backfill', {
        cssSelector: '',
        useProxy: false,
      });
      db.prepare(
        `UPDATE feeds SET css_selector = 'article.v2-body' WHERE id = 'feed-durable-backfill'`,
      ).run();

      // Changing css_selector queues bounded first batch of 25 across crawled + stub articles (with force=true),
      // and runDueJobs durably drains the remaining 9 across batches reusing settled rows (still 34 job rows total)
      // while leaving the >30d pruned crawled article untouched!
      crawlSpy.mockClear();
      crawlSpy.mockImplementation(async (url: string) => ({
        title: 'Selector V2 Story',
        content: `<p>Clean selector-v2 prose extracted for ${url} replacing older Readability chrome cleanly.</p>`,
        selectorMatched: true,
      }));

      expect(
        enqueueUnreadStubCrawlsForFeed('feed-durable-backfill', {
          now: baseNow + 300_000,
          clearTombstones: true,
          reextractCrawledWithSelector: true,
        }),
      ).toBe(25);

      await runDueJobs({ now: baseNow + 360_000, maxJobs: 20 });
      await runDueJobs({ now: baseNow + 420_000, maxJobs: 20 });
      await runDueJobs({ now: baseNow + 480_000, maxJobs: 20 });

      expect(crawlSpy).toHaveBeenCalledTimes(34);
      expect(
        db
          .prepare(
            `SELECT COUNT(*) FROM jobs
             WHERE type = 'article_crawl' AND json_extract(payload, '$.feedId') = 'feed-durable-backfill'`,
          )
          .pluck()
          .get(),
      ).toBe(34);
      expect(
        db
          .prepare(
            `SELECT content FROM articles WHERE id = 'durable-pruned-crawled'`,
          )
          .pluck()
          .get(),
      ).toBe('<p>40-day-old crawled body with pruned job row.</p>');
    } finally {
      crawlSpy.mockRestore();
    }
  });

  it('resets queued ai_process retry backoffs and clears provider cooldown when advanceAiConfigRevision runs', async () => {
    const { advanceAiConfigRevision, getAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { createAiClient, resetAiCapabilityFallbackCache } =
      await import('#lib/server/ai/client.ts');
    const { enqueueAiProcess, getJob, getNextQueuedJobAt } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 500_000;

    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (_url: unknown, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        observedBodies.push(parsed);
        if ('response_format' in parsed && observedBodies.length === 1) {
          return new Response(
            JSON.stringify({
              error: { message: "Unsupported parameter: 'response_format'" },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
        });
      });

    try {
      const client = createAiClient({
        baseUrl: 'https://1.1.1.1/v1',
        apiKey: 'secret',
        model: 'config-reset-model',
        providerId: 'custom',
      });
      await client.completeChat('Sys', 'Prime cache', 64, { jsonMode: true });
      expect(observedBodies).toHaveLength(2);
      expect(observedBodies[0]).toHaveProperty('response_format');
      expect(observedBodies[1]).not.toHaveProperty('response_format');

      // Cached fallback omits response_format before config revision advances
      await client.completeChat('Sys', 'Use cache', 64, { jsonMode: true });
      expect(observedBodies).toHaveLength(3);
      expect(observedBodies[2]).not.toHaveProperty('response_format');

      const job = enqueueAiProcess('backoff-art', { now })!;
      db.prepare(
        'UPDATE jobs SET attempts = 2, scheduled_at = ?, error_message = ? WHERE id = ?',
      ).run(now + 120_000, 'Prior provider rate limit', job.id);
      db.prepare(
        "INSERT INTO app_settings (key, value, updated_at) VALUES ('provider_cooldown_ai_process', ?, ?)",
      ).run(String(now + 120_000), now);

      expect(getNextQueuedJobAt()).toBe(now + 120_000);
      expect(getAiConfigRevision(db)).toBe(0);

      const nextRev = advanceAiConfigRevision(now + 50, db);
      expect(nextRev).toBe(1);
      expect(getAiConfigRevision(db)).toBe(1);
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
          )
          .get(),
      ).toBeUndefined();
      expect(getJob(job.id)).toMatchObject({
        status: 'queued',
        attempts: 0,
        scheduledAt: now + 50,
        errorMessage: '',
      });
      expect(getNextQueuedJobAt()).toBe(now + 50);

      // Capability fallback cache was cleared after advanceAiConfigRevision committed
      await client.completeChat('Sys', 'After reset', 64, { jsonMode: true });
      expect(observedBodies).toHaveLength(4);
      expect(observedBodies[3]).toHaveProperty('response_format');
    } finally {
      fetchSpy.mockRestore();
      resetAiCapabilityFallbackCache();
    }
  });

  it('ignores stale 401/429 errors and immediately requeues interrupted ai_process jobs when ai_config_revision advances mid-flight', async () => {
    const { advanceAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const { enqueueAiProcess, getJob, getNextQueuedJobAt, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    // 1. Stale 401/429 error from older revision neither sets cooldown nor fails job; requeues immediately
    const errJob = enqueueAiProcess('stale-429-art', { now })!;
    aiMocks.processArticle.mockImplementationOnce(async () => {
      advanceAiConfigRevision(now + 10, db);
      throw new Error('Stale provider failure', {
        cause: new ProviderHttpError(
          'Rate limited by old provider',
          429,
          now + 300_000,
        ),
      });
    });

    const firstBatch = await runDueJobs({ now, maxJobs: 1 });
    expect(firstBatch).toMatchObject({
      processed: 1,
      retried: 1,
      failed: 0,
    });
    expect(
      db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
        )
        .get(),
    ).toBeUndefined();
    expect(getJob(errJob.id)).toMatchObject({
      status: 'queued',
      attempts: 0,
      errorMessage: '',
    });
    expect(getNextQueuedJobAt()).toBeLessThanOrEqual(Date.now() + 1_000);

    // Next tick runs cleanly under the new provider revision and completes
    aiMocks.processArticle.mockResolvedValueOnce(undefined);
    const secondBatch = await runDueJobs({ now: Date.now() + 20, maxJobs: 1 });
    expect(secondBatch).toMatchObject({ processed: 1, completed: 1 });
    expect(getJob(errJob.id)?.status).toBe('completed');

    // 2. Stale 200 OK completion from older revision requeues job instead of marking completed
    const okJob = enqueueAiProcess('stale-200-art', { now: Date.now() })!;
    aiMocks.processArticle.mockImplementationOnce(async () => {
      advanceAiConfigRevision(Date.now() + 10, db);
    });

    const thirdBatch = await runDueJobs({ now: Date.now(), maxJobs: 1 });
    expect(thirdBatch).toMatchObject({
      processed: 1,
      completed: 0,
      retried: 1,
    });
    expect(getJob(okJob.id)).toMatchObject({
      status: 'queued',
      attempts: 0,
    });

    aiMocks.processArticle.mockResolvedValueOnce(undefined);
    const fourthBatch = await runDueJobs({ now: Date.now() + 20, maxJobs: 1 });
    expect(fourthBatch).toMatchObject({ processed: 1, completed: 1 });
    expect(getJob(okJob.id)?.status).toBe('completed');
  });

  it('preserves startup attempt refunds and expired-lease backoff schedules across batch article job helpers', async () => {
    const originalJevApiKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'test-jev-batch-lease-key';
    try {
      const {
        AI_PROCESS_LEASE_MS,
        ARTICLE_CRAWL_LEASE_MS,
        JEV_PROCESS_LEASE_MS,
        enqueueAiProcessBatch,
        enqueueArticleCrawlBatch,
        enqueueJevProcessBatch,
        getJob,
        getRetryDelayMs,
        reclaimInterruptedProcessingJobs,
        recoverAbandonedJobs,
      } = await import('./job-queue');
      const { getDb } = await import('#lib/server/db/index.ts');
      const db = getDb();
      const baseAt = 250_000_000;

      db.prepare(
        'INSERT INTO feeds (id, url, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?)',
      ).run('feed-b', 'https://batch-lease.example/rss', baseAt, baseAt);

      const insertArticle = db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const id of [
        'art-batch-crawl',
        'art-batch-crawl-new',
        'art-batch-ai',
        'art-batch-ai-new',
        'art-batch-jev',
        'art-batch-jev-new',
      ]) {
        insertArticle.run(
          id,
          'feed-b',
          `https://batch-lease.example/${id}`,
          `Title ${id}`,
          baseAt,
          baseAt,
          baseAt,
        );
      }

      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, started_at, created_at)
         VALUES ('batch-startup-crawl', 'article_crawl', 'processing', ?, '{}', 2, 2, NULL, ?, ?),
                ('batch-lease-ai', 'ai_process', 'processing', ?, '{}', 2, 3, NULL, ?, ?),
                ('batch-lease-jev', 'jev_process', 'processing', ?, ?, 1, 3, NULL, ?, ?)`,
      ).run(
        JSON.stringify({ articleId: 'art-batch-crawl', feedId: 'feed-b' }),
        baseAt,
        baseAt,
        JSON.stringify({ articleId: 'art-batch-ai', feedId: 'feed-b' }),
        baseAt,
        baseAt,
        JSON.stringify({ articleId: 'art-batch-jev', feedId: 'feed-b' }),
        JSON.stringify({ retryAt: baseAt + JEV_PROCESS_LEASE_MS + 180_000 }),
        baseAt,
        baseAt,
      );

      // Startup reclaim refunds attempts so batch-startup-crawl remains queued with attempts=1
      expect(reclaimInterruptedProcessingJobs(baseAt + 100)).toEqual({
        jobsRequeued: 3,
        jobsFailed: 0,
        fetchLogsRecovered: 0,
      });
      expect(getJob('batch-startup-crawl')).toMatchObject({
        status: 'queued',
        attempts: 1,
        scheduledAt: baseAt + 100,
      });

      // Simulate worker re-claiming ai and jev jobs, then expiring their leases
      db.prepare(
        `UPDATE jobs
         SET status = 'processing', attempts = attempts + 1, started_at = ?
         WHERE id IN ('batch-lease-ai', 'batch-lease-jev')`,
      ).run(baseAt + 200);

      const atExpiry =
        baseAt +
        200 +
        Math.max(
          ARTICLE_CRAWL_LEASE_MS,
          AI_PROCESS_LEASE_MS,
          JEV_PROCESS_LEASE_MS,
        );
      expect(recoverAbandonedJobs(atExpiry)).toEqual({
        jobsRequeued: 2,
        jobsFailed: 0,
        fetchLogsRecovered: 0,
      });

      const expectedAiScheduled = atExpiry + getRetryDelayMs(2);
      const expectedJevRetryAt = baseAt + JEV_PROCESS_LEASE_MS + 180_000;
      expect(getJob('batch-lease-ai')).toMatchObject({
        status: 'queued',
        attempts: 2,
        scheduledAt: expectedAiScheduled,
      });
      expect(getJob('batch-lease-jev')).toMatchObject({
        status: 'queued',
        attempts: 1,
        scheduledAt: expectedJevRetryAt,
      });

      // Subsequent batch enqueue calls reuse active queued rows without resetting attempts, backoff scheduledAt, or retryAt
      const crawlInserted = enqueueArticleCrawlBatch(
        ['art-batch-crawl', 'art-batch-crawl-new'],
        { feedId: 'feed-b', now: atExpiry, db },
      );
      const aiInserted = enqueueAiProcessBatch(
        ['art-batch-ai', 'art-batch-ai-new'],
        { feedId: 'feed-b', now: atExpiry, db },
      );
      const jevInserted = enqueueJevProcessBatch(
        ['art-batch-jev', 'art-batch-jev-new'],
        { feedId: 'feed-b', now: atExpiry, db },
      );

      expect(crawlInserted).toBe(1);
      expect(aiInserted).toBe(1);
      expect(jevInserted).toBe(1);

      expect(getJob('batch-startup-crawl')).toMatchObject({
        status: 'queued',
        attempts: 1,
        scheduledAt: baseAt + 100,
      });
      expect(getJob('batch-lease-ai')).toMatchObject({
        status: 'queued',
        attempts: 2,
        scheduledAt: expectedAiScheduled,
      });
      expect(getJob('batch-lease-jev')).toMatchObject({
        status: 'queued',
        attempts: 1,
        scheduledAt: expectedJevRetryAt,
        result: { retryAt: expectedJevRetryAt },
      });
    } finally {
      if (originalJevApiKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = originalJevApiKey;
    }
  });

  it('re-enqueues invalidated backfill items when prior backfills predate recent feedback while preserving backfillRecovery tombstones', async () => {
    const {
      enqueueJevBackfill,
      getJob,
      reclaimInterruptedProcessingJobs,
      runDueJobs,
      JEV_PROCESS_JOB_TYPE,
    } = await import('./job-queue');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const t0 = Date.now() - 60_000;
    const now = Date.now();

    db.prepare(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?) ON CONFLICT(key) DO UPDATE SET value = 'false', updated_at = excluded.updated_at",
    ).run(now);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-bf-fb',
      'https://bf-fb.example/rss',
      'Backfill Feedback',
      t0,
      t0,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, categories, jev_score, fetched_at, created_at, updated_at)
       VALUES
        ('bf-fb-source', 'feed-bf-fb', 'https://bf-fb.example/src', 'Feedback Source', '["rust"]', 0.8, ?, ?, ?),
        ('bf-predates-fb', 'feed-bf-fb', 'https://bf-fb.example/1', 'Invalidated Overflow', '["rust"]', NULL, ?, ?, ?),
        ('bf-recovery-tombstone', 'feed-bf-fb', 'https://bf-fb.example/2', 'Permanent Failure', '["rust"]', NULL, ?, ?, ?)`,
    ).run(t0, t0, t0, now - 100, t0, t0, now - 200, t0, t0);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES
        ('done-pre-fb', ?, 'completed', ?, '{"processed":true,"feedbackRevision":0,"feedbackTimestamp":0}', 1, 4, ?, ?),
        ('failed-rec-tomb', ?, 'failed', ?, '{}', 4, 4, ?, ?)`,
    ).run(
      JEV_PROCESS_JOB_TYPE,
      JSON.stringify({
        articleId: 'bf-predates-fb',
        feedId: 'feed-bf-fb',
        backfill: true,
      }),
      t0,
      t0,
      JEV_PROCESS_JOB_TYPE,
      JSON.stringify({
        articleId: 'bf-recovery-tombstone',
        feedId: 'feed-bf-fb',
        backfill: true,
        backfillRecovery: true,
      }),
      t0 - 25 * 60 * 60 * 1_000,
      t0 - 25 * 60 * 60 * 1_000,
    );

    // Record newer feedback after t0, then remove the cohort refresh row to simulate overflow item
    recordInteraction('bf-fb-source', 'thumbs_up');
    db.prepare('DELETE FROM ranking_refresh_queue').run();
    db.prepare(
      "UPDATE articles SET jev_score = 0.8 WHERE id = 'bf-fb-source'",
    ).run();

    expect(enqueueJevBackfill({ now: now + 5_000, limit: 10 })).toBe(1);
    const queuedRows = db
      .prepare(
        "SELECT id, payload FROM jobs WHERE type = 'jev_process' AND status = 'queued'",
      )
      .all() as Array<{ id: string; payload: string }>;
    const queuedPayloads = queuedRows.map(
      (r) => JSON.parse(r.payload) as { articleId: string },
    );
    expect(queuedPayloads).toEqual([
      expect.objectContaining({ articleId: 'bf-predates-fb', backfill: true }),
    ]);

    // Simulate an interrupted final-attempt claim across restart (#231 + #232 interaction):
    // startup reclaim refunds the attempt instead of failing the backfill job, and once runDueJobs
    // completes it with post-feedback state, enqueueJevBackfill does not loop again.
    const backfillJobId = queuedRows[0]!.id;
    db.prepare(
      "UPDATE jobs SET status = 'processing', attempts = 4, max_attempts = 4, started_at = ? WHERE id = ?",
    ).run(now + 5_500, backfillJobId);
    expect(reclaimInterruptedProcessingJobs(now + 5_800)).toMatchObject({
      jobsRequeued: 1,
      jobsFailed: 0,
    });
    expect(getJob(backfillJobId)).toMatchObject({
      status: 'queued',
      attempts: 3,
      maxAttempts: 4,
    });

    await runDueJobs({ now: now + 6_000, maxJobs: 4 });
    expect(getJob(backfillJobId)).toMatchObject({
      status: 'completed',
      attempts: 4,
    });
    expect(enqueueJevBackfill({ now: now + 7_000, limit: 10 })).toBe(0);
  });

  it('sets error_count = 1 and applies 30m backoff when exhausting retries after startup reclaim or recovery reset, and deletes non-Retry-After queued feed_fetch rows on pause', async () => {
    const {
      cancelQueuedFeedFetchJobsForFeeds,
      FEED_FETCH_JOB_TYPE,
      getJob,
      reclaimInterruptedProcessingJobs,
      runDueJobs,
    } = await import('./job-queue');
    const { getFeedHealth } = await import('#lib/server/feed-management.ts');
    const fetcher = await import('./fetcher');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    let now = 95_000_000;

    db.prepare(
      "INSERT INTO feeds (id, url, title, enabled, poll_interval_mins, error_count, last_fetch_status, created_at, updated_at) VALUES (?, ?, ?, 1, 15, 0, 'fetching', ?, ?)",
    ).run(
      'feed-reclaim-exhaust',
      'https://reclaim-exhaust.example/rss',
      'Reclaim Exhaust Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('reclaim-exhaust-job', ?, 'processing', ?, 1, 4, ?, ?)`,
    ).run(
      FEED_FETCH_JOB_TYPE,
      JSON.stringify({ feedId: 'feed-reclaim-exhaust' }),
      now - 500,
      now - 500,
    );

    const fetchSpy = vi.spyOn(fetcher, 'fetchFeed').mockResolvedValue({
      success: false,
      items: [],
      error: 'HTTP error 502',
      httpStatus: 502,
    });

    try {
      reclaimInterruptedProcessingJobs(now);
      expect(getJob('reclaim-exhaust-job')?.attempts).toBe(0);

      for (let attempt = 1; attempt <= 4; attempt += 1) {
        now += 60 * 60_000;
        await runDueJobs({ now, maxJobs: 1 });
      }

      expect(fetchSpy).toHaveBeenCalledTimes(4);
      expect(getJob('reclaim-exhaust-job')).toMatchObject({
        status: 'failed',
        attempts: 4,
      });

      const health = getFeedHealth('feed-reclaim-exhaust', now);
      expect(health).toMatchObject({
        status: 'error',
        errorCount: 1,
        effectivePollIntervalMins: 30,
        lastError: 'HTTP error 502',
      });

      // Reused retry job starting at attempts = 2 while error_count = 0 still counts 1 failure across remaining attempts
      db.prepare(
        "UPDATE feeds SET error_count = 0, last_error = NULL, last_fetch_status = 'never' WHERE id = ?",
      ).run('feed-reclaim-exhaust');
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('reused-retry-job', ?, 'queued', ?, 1, 4, ?, ?)`,
      ).run(
        FEED_FETCH_JOB_TYPE,
        JSON.stringify({ feedId: 'feed-reclaim-exhaust' }),
        now,
        now,
      );

      for (let step = 0; step < 3; step += 1) {
        now += 60 * 60_000;
        await runDueJobs({ now, maxJobs: 1 });
      }

      expect(getJob('reused-retry-job')).toMatchObject({
        status: 'failed',
        attempts: 4,
      });
      expect(getFeedHealth('feed-reclaim-exhaust', now)).toMatchObject({
        status: 'error',
        errorCount: 1,
        effectivePollIntervalMins: 30,
      });

      // Pausing deletes ordinary queued feed_fetch rows while preserving future Retry-After locks
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('queued-fetch-pause', ?, 'queued', ?, '{}', 1, 4, ?, ?),
                ('queued-fetch-429-lock', ?, 'queued', ?, ?, 1, 4, ?, ?)`,
      ).run(
        FEED_FETCH_JOB_TYPE,
        JSON.stringify({ feedId: 'feed-reclaim-exhaust' }),
        now + 30_000,
        now,
        FEED_FETCH_JOB_TYPE,
        JSON.stringify({ feedId: 'feed-reclaim-exhaust-429' }),
        JSON.stringify({ retryAt: now + 3_600_000 }),
        now + 3_600_000,
        now,
      );
      expect(
        cancelQueuedFeedFetchJobsForFeeds(
          ['feed-reclaim-exhaust', 'feed-reclaim-exhaust-429'],
          now,
          db,
        ),
      ).toBe(1);
      expect(getJob('queued-fetch-pause')).toBeNull();
      expect(getJob('queued-fetch-429-lock')?.status).toBe('queued');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('discards late results and errors after lease expiry, wakes pre-queued follow-ups, and preserves bounded waves and Retry-After rules on the combined queue', async () => {
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const { cancelActiveFetchLogsForFeeds } =
      await import('#lib/server/feed-management.ts');
    const fetcher = await import('./fetcher');
    const { reconcileResumedFeeds } = await import('./resume');
    const {
      AI_PROCESS_JOB_TYPE,
      AI_PROCESS_LEASE_MS,
      ARTICLE_CRAWL_LEASE_MS,
      DEFAULT_AI_QUEUE_CAPACITY,
      FEED_FETCH_LEASE_MS,
      JEV_PROCESS_JOB_TYPE,
      MAX_RETRY_DELAY_MS,
      cancelQueuedArticleWorkForFeeds,
      cancelQueuedFeedFetchJobsForFeeds,
      enqueueAiProcess,
      enqueueArticleCrawl,
      enqueueFeedFetch,
      enqueueJevProcess,
      getJob,
      getNextQueuedJobAt,
      getProviderCooldown,
      hasBlockingArticleCrawlJob,
      normalizeCrawlSettings,
      reclaimInterruptedProcessingJobs,
      recoverAbandonedJobs,
      runDueJobs,
      setProviderCooldown,
      settleArticleCrawlJob,
      wakeActiveWorker,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const t0 = 400_000_000;
    const cleanupGates: Array<() => void> = [];
    const activeRunsToDrain: Array<Promise<unknown>> = [];
    const fetchSpy = vi.spyOn(fetcher, 'fetchFeed');

    try {
      // Keep AI/Jev idle during feed-fetch lease scenarios so we can inspect exact queued wave counts
      jevMocks.isRankingProviderConfigured.mockReturnValue(false);
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', 'false', ?)
         ON CONFLICT(key) DO UPDATE SET value = 'false', updated_at = excluded.updated_at`,
      ).run(t0);

      // Scenario A: Pre-queued superseding follow-up wakes immediately when an in-flight feed_fetch lease expires,
      // discards Attempt 1's late result, and populates #246's bounded AI backfill wave (capped at DEFAULT_AI_QUEUE_CAPACITY = 25).
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
         VALUES ('feed-combined-supersede', 'https://combined-supersede.example/rss', 'Combined Supersede', 1, 0, ?, ?)`,
      ).run(t0, t0);

      let markSup1Entered!: () => void;
      const sup1Entered = new Promise<void>((resolve) => {
        markSup1Entered = resolve;
      });
      let releaseSup1!: () => void;
      const sup1Gate = new Promise<void>((resolve) => {
        releaseSup1 = resolve;
      });
      let markSup2Entered!: () => void;
      const sup2Entered = new Promise<void>((resolve) => {
        markSup2Entered = resolve;
      });
      let releaseSup2!: () => void;
      const sup2Gate = new Promise<void>((resolve) => {
        releaseSup2 = resolve;
      });
      cleanupGates.push(
        () => releaseSup1?.(),
        () => releaseSup2?.(),
      );

      const freshWaveItems = Array.from({ length: 30 }, (_, idx) => ({
        guid: `fresh-wave-${idx + 1}`,
        url: `https://combined-supersede.example/post-${idx + 1}`,
        title: `Fresh Wave Post ${idx + 1}`,
        summary: 'Summary body',
        content: '<p>Full inline content body</p>',
        categories: [],
      }));

      fetchSpy
        .mockReset()
        .mockImplementationOnce(async () => {
          markSup1Entered();
          await sup1Gate;
          return {
            success: true,
            etag: '"v1-stale-superseded"',
            items: [
              {
                guid: 'stale-superseded-1',
                url: 'https://combined-supersede.example/stale-1',
                title: 'Stale Superseded Post',
                categories: [],
              },
            ],
          };
        })
        .mockImplementationOnce(async () => {
          markSup2Entered();
          await sup2Gate;
          return {
            success: true,
            etag: '"v2-fresh-wave"',
            items: freshWaveItems,
          };
        });

      const supInitial = enqueueFeedFetch('feed-combined-supersede', {
        now: t0,
      });
      const supWorker = runDueJobs({ now: t0, maxJobs: 1 });
      activeRunsToDrain.push(supWorker);
      await sup1Entered;

      // Queue a superseding follow-up while Attempt 1 is stuck in processing
      const supFollowUp = enqueueFeedFetch('feed-combined-supersede', {
        force: true,
        supersedeProcessing: true,
        resetAttempts: true,
        now: t0 + 1_000,
      });
      expect(supFollowUp.id).not.toBe(supInitial.id);
      expect(supFollowUp.status).toBe('queued');

      // Advance past Attempt 1's lease via wakeActiveWorker -> Attempt 1 is superseded and followUp claims immediately in the same worker!
      const tSupExpired = t0 + FEED_FETCH_LEASE_MS + 1_000;
      expect(wakeActiveWorker({ now: tSupExpired, maxJobs: 1 })).toBe(true);
      await sup2Entered;

      expect(getJob(supInitial.id)).toMatchObject({
        status: 'completed',
        result: { supersededBy: supFollowUp.id },
      });
      expect(getJob(supFollowUp.id)).toMatchObject({
        status: 'processing',
        attempts: 1,
        startedAt: tSupExpired,
      });

      // Stale Attempt 1 resolves late while supFollowUp is processing -> stale items & ETag are discarded
      releaseSup1();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(
        db
          .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
          .pluck()
          .get('feed-combined-supersede'),
      ).toBe(0);
      expect(getJob(supFollowUp.id)?.status).toBe('processing');

      // Re-enable AI setting just before releasing supFollowUp (while keeping maxJobs: 0 on scoring via mock gate)
      // Actually keep ai_enabled = 'false' until supWorker settles, then verify reconcileResumedFeeds / refillAiBackfillWave bounds to 25!
      releaseSup2();
      const supResult = await supWorker;
      expect(supResult.failed).toBe(0);
      expect(supResult.recovered.jobsRequeued).toBe(1);
      expect(getJob(supFollowUp.id)).toMatchObject({
        status: 'completed',
        attempts: 1,
      });
      expect(
        db
          .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
          .pluck()
          .get('feed-combined-supersede'),
      ).toBe(30);
      expect(
        db
          .prepare(
            'SELECT etag, last_fetch_status, error_count FROM feeds WHERE id = ?',
          )
          .get('feed-combined-supersede'),
      ).toEqual({
        etag: '"v2-fresh-wave"',
        last_fetch_status: 'success',
        error_count: 0,
      });

      // Enable AI and run reconcileResumedFeeds -> queues bounded wave of DEFAULT_AI_QUEUE_CAPACITY (25) out of 30 articles
      db.prepare(
        `UPDATE app_settings SET value = 'true', updated_at = ? WHERE key = 'ai_enabled'`,
      ).run(tSupExpired + 100);
      const resumedWave = reconcileResumedFeeds(['feed-combined-supersede'], {
        now: tSupExpired + 100,
      });
      expect(resumedWave.aiJobsQueued).toBe(DEFAULT_AI_QUEUE_CAPACITY);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
          )
          .pluck()
          .get(),
      ).toBe(DEFAULT_AI_QUEUE_CAPACITY);

      // Clear Scenario A queued backlog before Scenario B
      db.prepare("DELETE FROM jobs WHERE status = 'queued'").run();
      db.prepare(
        `UPDATE app_settings SET value = 'false', updated_at = ? WHERE key = 'ai_enabled'`,
      ).run(tSupExpired + 200);

      // Scenario B: Same-ID re-claimed feed_fetch lease survives late completion from expired Attempt 1
      const tB = tSupExpired + 10_000;
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
         VALUES ('feed-combined-same-id', 'https://combined-same.example/rss', 'Combined Same ID', 1, 0, ?, ?)`,
      ).run(tB, tB);

      let markSame1Entered!: () => void;
      const same1Entered = new Promise<void>((resolve) => {
        markSame1Entered = resolve;
      });
      let releaseSame1!: () => void;
      const same1Gate = new Promise<void>((resolve) => {
        releaseSame1 = resolve;
      });
      let markSame2Entered!: () => void;
      const same2Entered = new Promise<void>((resolve) => {
        markSame2Entered = resolve;
      });
      let releaseSame2!: () => void;
      const same2Gate = new Promise<void>((resolve) => {
        releaseSame2 = resolve;
      });
      cleanupGates.push(
        () => releaseSame1?.(),
        () => releaseSame2?.(),
      );

      fetchSpy
        .mockReset()
        .mockImplementationOnce(async () => {
          markSame1Entered();
          await same1Gate;
          return {
            success: true,
            etag: '"v1-stale-same"',
            items: [
              {
                guid: 'stale-same-1',
                url: 'https://combined-same.example/stale-1',
                title: 'Stale Loser Item',
                categories: [],
              },
            ],
          };
        })
        .mockImplementationOnce(async () => {
          markSame2Entered();
          await same2Gate;
          return {
            success: true,
            etag: '"v2-fresh-same"',
            items: [
              {
                guid: 'fresh-same-1',
                url: 'https://combined-same.example/fresh-1',
                title: 'Fresh Winner Item',
                categories: [],
              },
            ],
          };
        });

      const sameFeedJob = enqueueFeedFetch('feed-combined-same-id', {
        now: tB,
      });
      const sameFeedRun = runDueJobs({ now: tB, maxJobs: 1 });
      activeRunsToDrain.push(sameFeedRun);
      await same1Entered;

      const tBExpired = tB + FEED_FETCH_LEASE_MS + 1_000;
      await new Promise<void>((resolve) => {
        void runDueJobs({ now: tBExpired, maxJobs: 2, onPark: resolve });
      });
      expect(getJob(sameFeedJob.id)).toMatchObject({
        status: 'queued',
        attempts: 1,
        scheduledAt: tBExpired + 30_000,
      });

      const wokenSame = enqueueFeedFetch('feed-combined-same-id', {
        force: true,
        now: tBExpired + 500,
      });
      expect(wokenSame.id).toBe(sameFeedJob.id);
      const sameFeedRun2 = runDueJobs({ now: tBExpired + 500, maxJobs: 2 });
      activeRunsToDrain.push(sameFeedRun2);
      await same2Entered;
      expect(getJob(sameFeedJob.id)).toMatchObject({
        status: 'processing',
        attempts: 2,
        startedAt: tBExpired + 500,
      });

      // Late completion of Attempt 1 (startedAt = tB) is ignored while Attempt 2 owns the lease
      releaseSame1();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(getJob(sameFeedJob.id)).toMatchObject({
        status: 'processing',
        attempts: 2,
        startedAt: tBExpired + 500,
      });
      expect(
        db
          .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
          .pluck()
          .get('feed-combined-same-id'),
      ).toBe(0);

      releaseSame2();
      await sameFeedRun;
      await sameFeedRun2;
      expect(getJob(sameFeedJob.id)).toMatchObject({
        status: 'completed',
        attempts: 2,
      });
      expect(
        db
          .prepare('SELECT url FROM articles WHERE feed_id = ?')
          .pluck()
          .all('feed-combined-same-id'),
      ).toEqual(['https://combined-same.example/fresh-1']);
      expect(
        db
          .prepare(
            'SELECT status FROM feed_fetch_logs WHERE feed_id = ? ORDER BY created_at ASC, rowid ASC',
          )
          .pluck()
          .all('feed-combined-same-id'),
      ).toEqual(['error', 'success']);

      // Scenario C: Same-ID re-claimed ai_process lease survives both late completion and late ProviderHttpError(429)
      // without poisoning provider_cooldown_ai_process
      const tC = tBExpired + 20_000;
      db.prepare(
        `UPDATE app_settings SET value = 'true', updated_at = ? WHERE key = 'ai_enabled'`,
      ).run(tC);
      db.prepare(
        `INSERT OR REPLACE INTO article_ai_metadata (article_id, analysis_status, processed_at, created_at)
         SELECT id, 'ready', ?, ? FROM articles`,
      ).run(tC, tC);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, jev_score, fetched_at, created_at, updated_at)
         VALUES
          ('art-late-ok', 'feed-combined-same-id', 'https://combined-same.example/ai-ok', 'AI Late OK', 'Summary', '<p>Body</p>', 0.5, ?, ?, ?),
          ('art-late-429', 'feed-combined-same-id', 'https://combined-same.example/ai-429', 'AI Late 429', 'Summary', '<p>Body</p>', 0.5, ?, ?, ?)`,
      ).run(tC, tC, tC, tC, tC, tC);
      db.prepare(
        `INSERT OR REPLACE INTO article_ai_metadata (article_id, analysis_status, processed_at, created_at)
         VALUES ('art-late-ok', 'ready', ?, ?), ('art-late-429', 'ready', ?, ?)`,
      ).run(tC, tC, tC, tC);

      let aiClock = tC;
      for (const [articleId, rejectLateWith429] of [
        ['art-late-ok', false],
        ['art-late-429', true],
      ] as const) {
        let markAi1Entered!: () => void;
        const ai1Entered = new Promise<void>((resolve) => {
          markAi1Entered = resolve;
        });
        let settleAi1!: () => void;
        let ai1Settled = false;
        const ai1Gate = new Promise<void>((resolve, reject) => {
          settleAi1 = () => {
            if (ai1Settled) return;
            ai1Settled = true;
            if (rejectLateWith429) {
              reject(
                new ProviderHttpError(
                  'Late stale 429',
                  429,
                  aiClock + 7 * 24 * 60 * 60 * 1_000,
                ),
              );
            } else {
              resolve();
            }
          };
        });
        let markAi2Entered!: () => void;
        const ai2Entered = new Promise<void>((resolve) => {
          markAi2Entered = resolve;
        });
        let releaseAi2!: () => void;
        const ai2Gate = new Promise<void>((resolve) => {
          releaseAi2 = resolve;
        });
        cleanupGates.push(() => {
          ai1Settled = true;
          releaseAi2?.();
        });

        aiMocks.processArticle
          .mockReset()
          .mockImplementationOnce(async () => {
            markAi1Entered();
            await ai1Gate;
          })
          .mockImplementationOnce(async () => {
            markAi2Entered();
            await ai2Gate;
          });

        const sameAiJob = enqueueAiProcess(articleId, {
          feedId: 'feed-combined-same-id',
          now: aiClock,
        })!;
        const aiRunPromise = runDueJobs({ now: aiClock, maxJobs: 1 });
        activeRunsToDrain.push(aiRunPromise);
        await ai1Entered;

        const tAiExpired = aiClock + AI_PROCESS_LEASE_MS + 1_000;
        await new Promise<void>((resolve) => {
          void runDueJobs({ now: tAiExpired, maxJobs: 2, onPark: resolve });
        });
        expect(getJob(sameAiJob.id)).toMatchObject({
          status: 'queued',
          attempts: 1,
        });

        const tAiAttempt2 = tAiExpired + 60_000;
        const aiRun2Promise = runDueJobs({ now: tAiAttempt2, maxJobs: 2 });
        activeRunsToDrain.push(aiRun2Promise);
        await ai2Entered;
        expect(getJob(sameAiJob.id)).toMatchObject({
          status: 'processing',
          attempts: 2,
          startedAt: tAiAttempt2,
        });

        // Stale Attempt 1 resolves or rejects with 429 while Attempt 2 owns the lease
        settleAi1();
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(getJob(sameAiJob.id)).toMatchObject({
          status: 'processing',
          attempts: 2,
          startedAt: tAiAttempt2,
        });
        expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, tAiAttempt2)).toBe(
          0,
        );

        releaseAi2();
        const aiRun1 = await aiRunPromise;
        const aiRun2 = await aiRun2Promise;
        expect(aiRun1.processed + aiRun2.processed).toBe(2);
        expect(aiRun1.completed + aiRun2.completed).toBe(1);
        expect(aiRun1.failed + aiRun2.failed).toBe(0);
        expect(getJob(sameAiJob.id)).toMatchObject({
          status: 'completed',
          attempts: 2,
        });
        aiClock = tAiAttempt2 + 10_000;
      }

      // Scenario D: Keep #196's uncapped multi-day publisher Retry-After (48h) and 1h AI/ranking cooldown cap
      jevMocks.isRankingProviderConfigured.mockReturnValue(true);
      const tD = aiClock + 50_000;
      const sevenDaysLater = tD + 7 * 24 * 60 * 60 * 1_000;
      const fortyEightHoursLater = tD + 48 * 60 * 60 * 1_000;

      db.prepare('DELETE FROM jobs').run();
      db.prepare('UPDATE feeds SET enabled = 0').run();
      db.prepare(
        "DELETE FROM app_settings WHERE key LIKE 'provider_cooldown_%'",
      ).run();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
         VALUES ('feed-retry-rules', 'https://retry-rules.example/rss', 'Retry Rules Feed', 1, 1, ?, ?)`,
      ).run(tD, tD);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES
          ('art-ai-cap', 'feed-retry-rules', 'https://retry-rules.example/ai', 'AI 7d', 'Summary', '<p>Full inline body longer than summary text</p>', ?, ?, ?),
          ('art-jev-cap', 'feed-retry-rules', 'https://retry-rules.example/jev', 'Jev 7d', 'Summary', '<p>Full inline body longer than summary text</p>', ?, ?, ?),
          ('art-crawl-48h', 'feed-retry-rules', 'https://retry-rules.example/crawl', 'Crawl 48h', 'Summary', '<p>Summary</p>', ?, ?, ?)`,
      ).run(tD, tD, tD, tD, tD, tD, tD, tD, tD);
      db.prepare(
        `INSERT OR REPLACE INTO article_ai_metadata (article_id, analysis_status, processed_at, created_at)
         VALUES ('art-ai-cap', 'ready', ?, ?), ('art-jev-cap', 'ready', ?, ?), ('art-crawl-48h', 'ready', ?, ?)`,
      ).run(tD, tD, tD, tD, tD, tD);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, completed_at, created_at)
         VALUES
          ('done-crawl-ai-cap', 'article_crawl', 'completed', ?, 1, 2, ?, ?),
          ('done-crawl-jev-cap', 'article_crawl', 'completed', ?, 1, 2, ?, ?),
          ('done-crawl-48h-seed', 'article_crawl', 'completed', ?, 1, 2, ?, ?)`,
      ).run(
        JSON.stringify({ articleId: 'art-ai-cap', feedId: 'feed-retry-rules' }),
        tD,
        tD,
        JSON.stringify({
          articleId: 'art-jev-cap',
          feedId: 'feed-retry-rules',
        }),
        tD,
        tD,
        JSON.stringify({
          articleId: 'art-crawl-48h',
          feedId: 'feed-retry-rules',
        }),
        tD,
        tD,
      );
      db.prepare('UPDATE articles SET jev_score = 0.5').run();

      aiMocks.processArticle
        .mockReset()
        .mockRejectedValueOnce(
          new ProviderHttpError('AI 429', 429, sevenDaysLater),
        );
      jevMocks.processJevArticle
        .mockReset()
        .mockRejectedValueOnce(
          new ProviderHttpError('Jev 429', 429, sevenDaysLater),
        );
      const aiCapJob = enqueueAiProcess('art-ai-cap', {
        feedId: 'feed-retry-rules',
        now: tD,
      })!;
      const jevCapJob = enqueueJevProcess('art-jev-cap', {
        feedId: 'feed-retry-rules',
        now: tD,
      })!;

      await runDueJobs({ now: tD, maxJobs: 4 });
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, tD)).toBe(
        tD + MAX_RETRY_DELAY_MS,
      );
      expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, tD)).toBe(
        tD + MAX_RETRY_DELAY_MS,
      );
      expect(getJob(aiCapJob.id)).toMatchObject({
        status: 'queued',
        scheduledAt: tD + MAX_RETRY_DELAY_MS,
        result: { retryAt: tD + MAX_RETRY_DELAY_MS },
      });
      expect(getJob(jevCapJob.id)).toMatchObject({
        status: 'queued',
        scheduledAt: tD + MAX_RETRY_DELAY_MS,
        result: { retryAt: tD + MAX_RETRY_DELAY_MS },
      });
      setProviderCooldown(JEV_PROCESS_JOB_TYPE, sevenDaysLater, tD);
      expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, tD)).toBe(
        tD + MAX_RETRY_DELAY_MS,
      );

      // Uncapped 48h publisher Retry-After on feed_fetch and article_crawl
      db.prepare(
        "DELETE FROM jobs WHERE status = 'queued' OR id = 'done-crawl-48h-seed'",
      ).run();
      db.prepare(
        "DELETE FROM app_settings WHERE key LIKE 'provider_cooldown_%'",
      ).run();
      // Keep polled feeds with last_fetch_at out of getNextQueuedJobAt's earliest calculation
      db.prepare('UPDATE feeds SET last_fetch_at = NULL').run();

      const feed48h = enqueueFeedFetch('feed-retry-rules', { now: tD });
      db.prepare(
        'UPDATE jobs SET attempts = 1, scheduled_at = ?, result = ? WHERE id = ?',
      ).run(
        fortyEightHoursLater,
        JSON.stringify({ retryAt: fortyEightHoursLater }),
        feed48h.id,
      );
      const crawl48h = enqueueArticleCrawl('art-crawl-48h', {
        feedId: 'feed-retry-rules',
        now: tD,
      })!;
      db.prepare(
        'UPDATE jobs SET attempts = 1, scheduled_at = ?, result = ? WHERE id = ?',
      ).run(
        fortyEightHoursLater,
        JSON.stringify({ retryAt: fortyEightHoursLater }),
        crawl48h.id,
      );

      expect(getNextQueuedJobAt(tD)).toBe(fortyEightHoursLater);
      expect(
        enqueueFeedFetch('feed-retry-rules', { force: true, now: tD + 1_000 })
          .scheduledAt,
      ).toBe(fortyEightHoursLater);

      db.prepare(
        "UPDATE jobs SET status = 'processing', started_at = ? WHERE id IN (?, ?)",
      ).run(tD + 2_000, feed48h.id, crawl48h.id);
      reclaimInterruptedProcessingJobs(tD + 3_000);
      expect(getJob(feed48h.id)?.scheduledAt).toBe(fortyEightHoursLater);
      expect(getJob(crawl48h.id)?.scheduledAt).toBe(fortyEightHoursLater);

      db.prepare(
        "UPDATE jobs SET status = 'processing', attempts = 1, started_at = ? WHERE id IN (?, ?)",
      ).run(tD + 4_000, feed48h.id, crawl48h.id);
      recoverAbandonedJobs(
        tD +
          4_000 +
          Math.max(FEED_FETCH_LEASE_MS, ARTICLE_CRAWL_LEASE_MS) +
          1_000,
      );
      expect(getJob(feed48h.id)?.scheduledAt).toBe(fortyEightHoursLater);
      expect(getJob(crawl48h.id)?.scheduledAt).toBe(fortyEightHoursLater);

      reconcileResumedFeeds(['feed-retry-rules'], { now: tD + 10_000 });
      expect(getJob(feed48h.id)).toMatchObject({
        attempts: 0,
        scheduledAt: fortyEightHoursLater,
      });

      // Live worker execution of article_crawl returning 48h Retry-After also preserves 48h schedule uncapped
      const articleCrawlModule =
        await import('#lib/server/feed/article-crawl.ts');
      const crawlSpy = vi
        .spyOn(articleCrawlModule, 'crawlAndSaveArticleFullText')
        .mockResolvedValueOnce({
          status: 'failed',
          upgraded: false,
          error: 'HTTP 429 Retry-After 172800',
          retryable: true,
          retryAt: fortyEightHoursLater,
        } as unknown as Awaited<
          ReturnType<typeof articleCrawlModule.crawlAndSaveArticleFullText>
        >);
      try {
        db.prepare('DELETE FROM jobs WHERE id = ?').run(crawl48h.id);
        const liveCrawl = enqueueArticleCrawl('art-crawl-48h', {
          feedId: 'feed-retry-rules',
          force: true,
          now: tD + 12_000,
        })!;
        await runDueJobs({ now: tD + 12_000, maxJobs: 2 });
        expect(getJob(liveCrawl.id)).toMatchObject({
          status: 'queued',
          attempts: 1,
          scheduledAt: fortyEightHoursLater,
          result: { retryAt: fortyEightHoursLater },
        });
      } finally {
        crawlSpy.mockRestore();
      }

      // Uncapped 48h publisher Retry-After is also preserved in app-mode article extraction cooldown
      db.prepare("DELETE FROM jobs WHERE type = 'article_crawl'").run();
      settleArticleCrawlJob('art-crawl-48h', 'failed', {
        feedId: 'feed-retry-rules',
        retryable: true,
        httpStatus: 429,
        retryAt: fortyEightHoursLater,
        recordIfMissing: true,
        now: tD + 12_000,
      });
      const retryRulesCrawlSettings = normalizeCrawlSettings({});
      expect(
        hasBlockingArticleCrawlJob(
          'art-crawl-48h',
          retryRulesCrawlSettings,
          db,
          tD + 24 * 3_600_000,
        ),
      ).toBe(true);
      expect(
        hasBlockingArticleCrawlJob(
          'art-crawl-48h',
          retryRulesCrawlSettings,
          db,
          fortyEightHoursLater + 1,
        ),
      ).toBe(false);

      // Scenario E: Stale pre-pause feed_fetch lease expiring across pause + reconcileResumedFeeds resume
      // discards its late result without overwriting resumed feed state or bounded AI wave
      jevMocks.isRankingProviderConfigured.mockReturnValue(false);
      db.prepare('DELETE FROM jobs').run();
      db.prepare('UPDATE feeds SET enabled = 0').run();
      db.prepare(
        `UPDATE app_settings SET value = 'false', updated_at = ? WHERE key = 'ai_enabled'`,
      ).run(tD + 20_000);

      const tE = tD + 30_000;
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
         VALUES ('feed-pause-resume-lease', 'https://pause-resume-lease.example/rss', 'Pause Resume Lease', 1, 0, ?, ?)`,
      ).run(tE, tE);

      let markPause1Entered!: () => void;
      const pause1Entered = new Promise<void>((resolve) => {
        markPause1Entered = resolve;
      });
      let releasePause1!: () => void;
      const pause1Gate = new Promise<void>((resolve) => {
        releasePause1 = resolve;
      });
      let markPause2Entered!: () => void;
      const pause2Entered = new Promise<void>((resolve) => {
        markPause2Entered = resolve;
      });
      let releasePause2!: () => void;
      const pause2Gate = new Promise<void>((resolve) => {
        releasePause2 = resolve;
      });
      cleanupGates.push(
        () => releasePause1?.(),
        () => releasePause2?.(),
      );

      const resumedWaveItems = Array.from({ length: 28 }, (_, idx) => ({
        guid: `resumed-wave-${idx + 1}`,
        url: `https://pause-resume-lease.example/post-${idx + 1}`,
        title: `Resumed Post ${idx + 1}`,
        summary: 'Summary body',
        content: '<p>Full inline content body</p>',
        categories: [],
      }));

      fetchSpy
        .mockReset()
        .mockImplementationOnce(async () => {
          markPause1Entered();
          await pause1Gate;
          return {
            success: true,
            etag: '"v1-stale-pre-pause"',
            items: [
              {
                guid: 'stale-pre-pause-1',
                url: 'https://pause-resume-lease.example/stale-1',
                title: 'Stale Pre-Pause Post',
                categories: [],
              },
            ],
          };
        })
        .mockImplementationOnce(async () => {
          markPause2Entered();
          await pause2Gate;
          return {
            success: true,
            etag: '"v2-post-resume"',
            items: resumedWaveItems,
          };
        });

      const pauseLeaseJob = enqueueFeedFetch('feed-pause-resume-lease', {
        now: tE,
      });
      const pauseWorker = runDueJobs({ now: tE, maxJobs: 1 });
      activeRunsToDrain.push(pauseWorker);
      await pause1Entered;

      // Pause feed while Attempt 1 is in flight -> active fetch log is canceled
      const tEPause = tE + 1_000;
      db.prepare(
        'UPDATE feeds SET enabled = 0, updated_at = ? WHERE id = ?',
      ).run(tEPause, 'feed-pause-resume-lease');
      expect(
        cancelActiveFetchLogsForFeeds(['feed-pause-resume-lease'], tEPause, db),
      ).toBe(1);
      cancelQueuedFeedFetchJobsForFeeds(
        ['feed-pause-resume-lease'],
        tEPause,
        db,
      );
      cancelQueuedArticleWorkForFeeds(['feed-pause-resume-lease'], db);

      // Lease expires while paused, then feed is re-enabled and reconciled via reconcileResumedFeeds
      const tEExpired = tE + FEED_FETCH_LEASE_MS + 2_000;
      recoverAbandonedJobs(tEExpired);
      const tEResume = tEExpired + 500;
      db.prepare(
        'UPDATE feeds SET enabled = 1, updated_at = ? WHERE id = ?',
      ).run(tEResume, 'feed-pause-resume-lease');
      const resumedLease = reconcileResumedFeeds(['feed-pause-resume-lease'], {
        now: tEResume,
      });
      expect(resumedLease.fetchJobsQueued).toBe(1);
      expect(getJob(pauseLeaseJob.id)).toMatchObject({
        status: 'queued',
        attempts: 0,
        scheduledAt: tEResume,
      });

      const pauseWorker2 = runDueJobs({ now: tEResume, maxJobs: 2 });
      activeRunsToDrain.push(pauseWorker2);
      await pause2Entered;
      expect(getJob(pauseLeaseJob.id)).toMatchObject({
        status: 'processing',
        attempts: 1,
        startedAt: tEResume,
      });

      // Stale pre-pause Attempt 1 resolves late while post-resume Attempt 2 owns the lease -> discarded
      releasePause1();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(
        db
          .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
          .pluck()
          .get('feed-pause-resume-lease'),
      ).toBe(0);
      expect(getJob(pauseLeaseJob.id)).toMatchObject({
        status: 'processing',
        attempts: 1,
        startedAt: tEResume,
      });

      releasePause2();
      await pauseWorker;
      await pauseWorker2;
      expect(getJob(pauseLeaseJob.id)).toMatchObject({
        status: 'completed',
        attempts: 1,
      });
      expect(
        db
          .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
          .pluck()
          .get('feed-pause-resume-lease'),
      ).toBe(28);
      expect(
        db
          .prepare(
            'SELECT etag, last_fetch_status, error_count FROM feeds WHERE id = ?',
          )
          .get('feed-pause-resume-lease'),
      ).toEqual({
        etag: '"v2-post-resume"',
        last_fetch_status: 'success',
        error_count: 0,
      });

      db.prepare(
        `UPDATE app_settings SET value = 'true', updated_at = ? WHERE key = 'ai_enabled'`,
      ).run(tEResume + 100);
      expect(
        reconcileResumedFeeds(['feed-pause-resume-lease'], {
          now: tEResume + 100,
        }).aiJobsQueued,
      ).toBe(DEFAULT_AI_QUEUE_CAPACITY);
    } finally {
      for (const fn of cleanupGates) fn();
      await Promise.allSettled(activeRunsToDrain);
      fetchSpy.mockRestore();
    }
  });

  it('replaces bloated bodies on forced crawl, preserves backoff on reader open, and separates automatic cooldown/tombstone suppression from manual retry (#170)', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const {
      ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
      DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
      enqueueArticleCrawl,
      enqueueArticleCrawlBackfill,
      enqueueArticleCrawlBatch,
      enqueueUnreadStubCrawlsForFeed,
      getJob,
      retryFailedArticleCrawls,
      retryFailedArticleCrawlsForFeed,
      runDueJobs,
    } = await import('./job-queue');
    const { load: loadArticlePage } =
      await import('../../../routes/articles/[id]/+page.server');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at)
       VALUES ('feed-retry-170', 'https://retry170.example/rss', 'Retry 170 Feed', 1, 1, '.clean-entry', ?, ?)`,
    ).run(now, now);

    // 1. Forced crawl recovers from transient 503 with Retry-After, preserves both Retry-After and exponential backoff
    // across automatic reader opens, and replaces a bloated Readability body with shorter clean selector text.
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, fetched_at, created_at, updated_at)
       VALUES (
         'art-force-170', 'feed-retry-170', 'https://retry170.example/force-shorter',
         'Force Shorter', 'Brief stub.',
         '<p>Bloated Readability article body containing newsletter signup forms, related links, and sidebar noise that inflates character count.</p>',
         'crawled', 0, ?, ?, ?
       )`,
    ).run(now, now, now);

    const retryAtFloor = now + 45_000;
    const crawlSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockRejectedValueOnce(
        new archiveMod.PublisherFetchError('Publisher overloaded (HTTP 503)', {
          retryable: true,
          httpStatus: 503,
          retryAt: retryAtFloor,
        }),
      )
      .mockRejectedValueOnce(
        new archiveMod.PublisherFetchError(
          'Publisher still overloaded without Retry-After (HTTP 503)',
          {
            retryable: true,
            httpStatus: 503,
          },
        ),
      )
      .mockResolvedValueOnce({
        title: 'Force Shorter',
        content: '<p>Clean concise selector text.</p>',
        selectorMatched: true,
      });

    try {
      const forcedJob = enqueueArticleCrawl('art-force-170', {
        feedId: 'feed-retry-170',
        force: true,
        now,
      });
      expect(forcedJob?.maxAttempts).toBe(DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS);

      // Attempt 1 fails with Retry-After = now + 45s
      await runDueJobs({ now, maxJobs: 5 });
      const afterAttempt1 = getJob(forcedJob!.id);
      expect(afterAttempt1?.status).toBe('queued');
      expect(afterAttempt1?.attempts).toBe(1);
      expect(afterAttempt1?.scheduledAt).toBeGreaterThanOrEqual(retryAtFloor);

      // Opening the article in app mode during Retry-After must NOT reset scheduledAt or attempts
      await loadArticlePage({
        params: { id: 'art-force-170' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-force-170?mode=app'),
      } as never);
      expect(getJob(forcedJob!.id)?.scheduledAt).toBe(
        afterAttempt1?.scheduledAt,
      );
      expect(getJob(forcedJob!.id)?.attempts).toBe(1);
      expect(crawlSpy).toHaveBeenCalledTimes(1);

      // Attempt 2 runs after Retry-After and fails WITHOUT Retry-After -> exponential backoff (> retryAtFloor)
      const attempt2At = afterAttempt1!.scheduledAt!;
      await runDueJobs({ now: attempt2At, maxJobs: 5 });
      const afterAttempt2 = getJob(forcedJob!.id);
      expect(afterAttempt2?.status).toBe('queued');
      expect(afterAttempt2?.attempts).toBe(2);
      expect(afterAttempt2?.scheduledAt).toBeGreaterThan(attempt2At);

      // Reset read=0 so reader open invokes enqueueArticleCrawl(..., { interactive: true }) against an exponential-backoff retry
      db.prepare(
        `UPDATE articles SET read = 0 WHERE id = 'art-force-170'`,
      ).run();
      await loadArticlePage({
        params: { id: 'art-force-170' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-force-170?mode=app'),
      } as never);
      expect(getJob(forcedJob!.id)?.scheduledAt).toBe(
        afterAttempt2?.scheduledAt,
      );
      expect(getJob(forcedJob!.id)?.attempts).toBe(2);
      expect(crawlSpy).toHaveBeenCalledTimes(2);

      // Attempt 3 succeeds and replaces longer bloated prose with shorter clean selector text
      await runDueJobs({ now: afterAttempt2!.scheduledAt!, maxJobs: 5 });
      expect(getJob(forcedJob!.id)?.status).toBe('completed');
      expect(
        db
          .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
          .get('art-force-170'),
      ).toEqual({
        content: '<p>Clean concise selector text.</p>',
        body_origin: 'crawled',
      });

      // 2. Manual versus automatic retry across transient cooldown, permanent 404 tombstone, SSRF block, and superseded failure
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, fetched_at, created_at, updated_at)
         VALUES
           ('art-exhaust-503', 'feed-retry-170', 'https://retry170.example/exhaust-503', 'Exhaust 503', 'Stub', '<p>Stub</p>', 'summary', 0, ?, ?, ?),
           ('art-perm-404-q', 'feed-retry-170', 'https://retry170.example/perm-404', 'Perm 404', 'Stub', '<p>Stub</p>', 'summary', 0, ?, ?, ?),
           ('art-ssrf-block', 'feed-retry-170', 'http://127.0.0.1/private', 'SSRF Block', 'Stub', '<p>Stub</p>', 'summary', 0, ?, ?, ?),
           ('art-superseded-ok', 'feed-retry-170', 'https://retry170.example/superseded', 'Superseded', 'Stub', '<p>Stub</p>', 'summary', 0, ?, ?, ?)`,
      ).run(now, now, now, now, now, now, now, now, now, now, now, now);

      crawlSpy.mockClear();
      crawlSpy.mockImplementation(async (url: string) => {
        if (url.endsWith('/exhaust-503')) {
          throw new archiveMod.PublisherFetchError('HTTP 503', {
            retryable: true,
            httpStatus: 503,
          });
        }
        if (url.endsWith('/perm-404')) {
          return null;
        }
        throw new archiveMod.PublisherFetchError('Blocked private address', {
          retryable: false,
          ssrfBlocked: true,
        });
      });

      enqueueArticleCrawlBatch(
        ['art-exhaust-503', 'art-perm-404-q', 'art-ssrf-block'],
        { feedId: 'feed-retry-170', now },
      );

      // Perm 404 and SSRF settle immediately on attempt 1 (max_attempts = 1); transient 503 exhausts 3 attempts
      let cursor = now + 10_000;
      for (let step = 0; step < 4; step += 1) {
        await runDueJobs({ now: cursor, maxJobs: 10 });
        cursor += 15 * 60_000;
      }

      const settledAt = cursor;
      db.prepare(
        `UPDATE jobs SET completed_at = ?
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.articleId') IN ('art-exhaust-503', 'art-perm-404-q', 'art-ssrf-block')`,
      ).run(settledAt);
      // Stamp explicit 5m transient cooldown matching settledAt on art-exhaust-503
      const futureRetryFloor = settledAt + 90_000;
      db.prepare(
        `UPDATE jobs
         SET result = ?
         WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-exhaust-503'`,
      ).run(
        JSON.stringify({
          status: 'failed',
          upgraded: false,
          retryable: true,
          httpStatus: 503,
          retryAt: futureRetryFloor,
          cooldownUntil: settledAt + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
        }),
      );

      // Also insert a superseded failed job + newer completed job for art-superseded-ok
      const matchingPayload = JSON.stringify({
        articleId: 'art-superseded-ok',
        feedId: 'feed-retry-170',
        cssSelector: '.clean-entry',
        useProxy: false,
      });
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
         VALUES
           ('j-super-old-fail', 'article_crawl', 'failed', ?, '{"retryable":true,"httpStatus":503}', 'HTTP 503', 3, 3, ?, ?),
           ('j-super-new-ok', 'article_crawl', 'completed', ?, '{"status":"unchanged","upgraded":false}', '', 1, 3, ?, ?)`,
      ).run(
        matchingPayload,
        settledAt - 10_000,
        settledAt - 10_000,
        matchingPayload,
        settledAt,
        settledAt,
      );

      // Automatic paths during the 5m cooldown window skip ALL four articles
      const insideCooldown = settledAt + 60_000;
      expect(
        enqueueArticleCrawlBatch(
          [
            'art-exhaust-503',
            'art-perm-404-q',
            'art-ssrf-block',
            'art-superseded-ok',
          ],
          { feedId: 'feed-retry-170', now: insideCooldown },
        ),
      ).toBe(0);
      expect(
        enqueueUnreadStubCrawlsForFeed('feed-retry-170', {
          now: insideCooldown,
        }),
      ).toBe(0);
      expect(enqueueArticleCrawlBackfill({ now: insideCooldown })).toBe(0);

      // Even AFTER 5m cooldown expires, permanent 404 and SSRF remain suppressed on automatic paths under unchanged settings
      const afterCooldown =
        settledAt + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS + 5_000;
      expect(
        enqueueArticleCrawlBatch(['art-perm-404-q', 'art-ssrf-block'], {
          feedId: 'feed-retry-170',
          now: afterCooldown,
        }),
      ).toBe(0);

      // Default manual retryFailedArticleCrawls (includePermanent: false) inside cooldown retries ONLY transient art-exhaust-503
      // (ignoring superseded art-superseded-ok, permanent 404, and SSRF) AND preserves Retry-After floor!
      expect(
        retryFailedArticleCrawls({
          feedId: 'feed-retry-170',
          now: settledAt + 10_000,
        }),
      ).toBe(1);
      const retriedTransient = db
        .prepare(
          `SELECT status, scheduled_at FROM jobs
           WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-exhaust-503'`,
        )
        .get() as { status: string; scheduled_at: number };
      expect(retriedTransient.status).toBe('queued');
      expect(retriedTransient.scheduled_at).toBe(futureRetryFloor);
      expect(
        db.prepare(`SELECT status FROM jobs WHERE id = 'j-super-new-ok'`).get(),
      ).toEqual({ status: 'completed' });

      // Per-feed manual retryFailedArticleCrawlsForFeed (includePermanent: true) retries permanent 404 too, while still blocking SSRF!
      expect(
        retryFailedArticleCrawlsForFeed('feed-retry-170', {
          now: settledAt + 10_000,
        }),
      ).toBe(1);
      expect(
        db
          .prepare(
            `SELECT status FROM jobs
             WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-perm-404-q'`,
          )
          .get(),
      ).toEqual({ status: 'queued' });
      expect(
        db
          .prepare(
            `SELECT status FROM jobs
             WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-ssrf-block'`,
          )
          .get(),
      ).toEqual({ status: 'failed' });
    } finally {
      crawlSpy.mockRestore();
    }
  });

  it('returns processing lease expiry from getNextQueuedJobAt when a queued successor is blocked behind an active feed fetch', async () => {
    const { enqueueFeedFetch, FEED_FETCH_LEASE_MS, getNextQueuedJobAt } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 125_000_000;

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, poll_interval_mins, last_fetch_at, created_at, updated_at) VALUES (?, ?, 1, 60, ?, ?, ?)',
    ).run(
      'feed-blocked-wake',
      'https://blockedwake.example/rss',
      now - 120_000,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('active-fetch', 'feed_fetch', 'processing', ?, 1, 4, ?, ?)`,
    ).run(JSON.stringify({ feedId: 'feed-blocked-wake' }), now, now);

    const successor = enqueueFeedFetch('feed-blocked-wake', {
      force: true,
      now: now + 200,
    });
    expect(successor.status).toBe('queued');

    // At now + 5_000, successor.scheduledAt (now + 200) is in the past, but it is
    // blocked by active-fetch, so wakeup must be active-fetch's lease expiry.
    expect(getNextQueuedJobAt(now + 5_000)).toBe(now + FEED_FETCH_LEASE_MS);

    // Also applies when a supersedeProcessing successor is blocked behind a forced processing fetch.
    db.prepare("UPDATE jobs SET payload = ? WHERE id = 'active-fetch'").run(
      JSON.stringify({ feedId: 'feed-blocked-wake', force: true }),
    );
    const superseding = enqueueFeedFetch('feed-blocked-wake', {
      force: true,
      supersedeProcessing: true,
      now: now + 300,
    });
    expect(superseding.status).toBe('queued');
    expect(getNextQueuedJobAt(now + 5_000)).toBe(now + FEED_FETCH_LEASE_MS);

    // Coordinates with COALESCE(started_at, created_at) lease guard when started_at is null.
    db.prepare(
      "UPDATE jobs SET started_at = NULL, created_at = ? WHERE id = 'active-fetch'",
    ).run(now + 100);
    expect(getNextQueuedJobAt(now + 5_000)).toBe(
      now + 100 + FEED_FETCH_LEASE_MS,
    );
  });

  it('advances worker timestamps across slow fetches, unpins stale explicit worker clocks on live wakeups, records post-execution completions and retry delays, and runs queued follow-ups on freed slots', async () => {
    vi.useFakeTimers();
    const syntheticStart = 130_000_000;
    vi.setSystemTime(syntheticStart);
    const fetcher = await import('./fetcher');
    const archiveMod = await import('#lib/server/archive.ts');
    const { enqueueFeedFetch, getJob, getRetryDelayMs, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?), (?, ?, ?, 1, 0, ?, ?), (?, ?, ?, 1, 0, ?, ?)',
    ).run(
      'feed-clock-advance',
      'https://clock-advance.example/rss',
      'Clock Advance Feed',
      syntheticStart,
      syntheticStart,
      'feed-transient-fail',
      'https://transient-fail.example/rss',
      'Transient Fail Feed',
      syntheticStart,
      syntheticStart,
      'feed-live-wakeup',
      'https://live-wakeup.example/rss',
      'Live Wakeup Feed',
      syntheticStart,
      syntheticStart,
    );

    let clockFeedCalls = 0;
    const fetchSpy = vi
      .spyOn(fetcher, 'fetchFeed')
      .mockImplementation(async (url) => {
        if (url.includes('transient-fail.example')) {
          await vi.advanceTimersByTimeAsync(4_000);
          return {
            success: false,
            items: [],
            error: 'Upstream 503 timeout',
            httpStatus: 503,
          };
        }
        if (url.includes('live-wakeup.example')) {
          return {
            success: true,
            title: 'Live Wakeup Feed',
            items: [],
          };
        }
        clockFeedCalls += 1;
        if (clockFeedCalls === 1) {
          // Queue a forced follow-up while the 1-job-per-feed slot is busy and batch budget is capped
          enqueueFeedFetch('feed-clock-advance', {
            force: true,
            now: syntheticStart + 1_000,
          });
          await vi.advanceTimersByTimeAsync(3_000);
          return {
            success: true,
            title: 'Clock Advance Feed',
            items: [
              {
                guid: 'clock-item-1',
                title: 'Clock Item 1',
                url: 'https://clock-advance.example/p1',
                summary: 'Initial short teaser summary.',
                content: '<p>Initial short teaser summary.</p>',
                categories: [],
              },
            ],
          };
        }
        await vi.advanceTimersByTimeAsync(1_000);
        return {
          success: true,
          title: 'Clock Advance Feed',
          items: [],
        };
      });

    const crawlSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
        return {
          title: 'Clock Item 1',
          content:
            '<p>Expanded full-text publisher body committed with post-fetch worker clock timestamp.</p>',
          imageUrl: undefined,
        };
      });

    try {
      const firstFetch = enqueueFeedFetch('feed-clock-advance', {
        now: syntheticStart,
      });
      const failingFetch = enqueueFeedFetch('feed-transient-fail', {
        now: syntheticStart,
      });

      const workerResult = await runDueJobs({
        maxJobs: 2,
      });

      // Both initial feeds + reserved follow-up feed + crawl + AI + Jev all processed
      expect(clockFeedCalls).toBe(2);
      expect(workerResult.retried).toBe(1);

      const article = db
        .prepare(
          'SELECT id, created_at, updated_at FROM articles WHERE feed_id = ?',
        )
        .get('feed-clock-advance') as {
        id: string;
        created_at: number;
        updated_at: number;
      };
      // Article created_at reflects the +3000ms post-fetch worker clock, not static start
      expect(article.created_at).toBeGreaterThanOrEqual(syntheticStart + 3_000);
      expect(article.created_at).toBeLessThan(syntheticStart + 60_000);
      // Crawl updated_at reflects additional +2000ms crawl network fetch
      expect(article.updated_at).toBeGreaterThanOrEqual(
        article.created_at + 2_000,
      );

      const completedFirst = getJob(firstFetch.id)!;
      expect(completedFirst.status).toBe('completed');
      expect(completedFirst.completedAt!).toBeGreaterThanOrEqual(
        article.created_at,
      );

      // Follow-up forced refresh queued mid-fetch also completed in the same run
      const followUpRow = db
        .prepare(
          "SELECT status, completed_at FROM jobs WHERE type = 'feed_fetch' AND id != ? AND json_extract(payload, '$.feedId') = 'feed-clock-advance'",
        )
        .get(firstFetch.id) as { status: string; completed_at: number };
      expect(followUpRow.status).toBe('completed');
      expect(followUpRow.completed_at).toBeGreaterThanOrEqual(
        completedFirst.completedAt!,
      );

      // Transiently failed job schedules backoff relative to post-execution failure time (+4000ms), not syntheticStart
      const retriedJob = getJob(failingFetch.id)!;
      expect(retriedJob.status).toBe('queued');
      expect(retriedJob.scheduledAt!).toBeGreaterThanOrEqual(
        syntheticStart + 4_000 + getRetryDelayMs(1),
      );

      // Verify a worker started with an explicit stale options.now unpins when woken by a live runDueJobs call
      let releaseStale!: () => void;
      const staleGate = new Promise<void>((resolve) => {
        releaseStale = resolve;
      });
      fetchSpy.mockImplementationOnce(async () => {
        await staleGate;
        return { success: true, title: 'Clock Advance Feed', items: [] };
      });
      const staleStart = Date.now() - 10_000;
      enqueueFeedFetch('feed-clock-advance', { force: true, now: staleStart });
      const staleRun = runDueJobs({ now: staleStart, maxJobs: 1 });
      await vi.advanceTimersByTimeAsync(0);

      const liveTarget = enqueueFeedFetch('feed-live-wakeup', {
        force: true,
        now: Date.now(),
      });
      void runDueJobs({ maxJobs: 1, jobId: liveTarget.id });
      await vi.advanceTimersByTimeAsync(0);
      expect(getJob(liveTarget.id)?.status).toBe('completed');

      releaseStale();
      await vi.advanceTimersByTimeAsync(0);
      await staleRun;
    } finally {
      fetchSpy.mockRestore();
      crawlSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('caps AI and ranking provider cooldowns at 1 hour while preserving multi-hour publisher Retry-After deadlines up to 24 hours', async () => {
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const { reconcileResumedFeeds } = await import('./resume');
    const {
      AI_PROCESS_JOB_TYPE,
      ARTICLE_CRAWL_LEASE_MS,
      FEED_FETCH_LEASE_MS,
      JEV_PROCESS_JOB_TYPE,
      MAX_RETRY_DELAY_MS,
      enqueueAiProcess,
      enqueueArticleCrawl,
      enqueueFeedFetch,
      enqueueJevProcess,
      getJob,
      getNextQueuedJobAt,
      getProviderCooldown,
      hasBlockingArticleCrawlJob,
      normalizeCrawlSettings,
      reclaimInterruptedProcessingJobs,
      recoverAbandonedJobs,
      runDueJobs,
      setProviderCooldown,
      settleArticleCrawlJob,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 300_000_000;
    const sevenDaysLater = now + 7 * 24 * 60 * 60 * 1_000;
    const sixHoursLater = now + 6 * 60 * 60 * 1_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-cooldown-cap', 'https://cooldown.example/rss', 'Cooldown Feed', 1, 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES
        ('art-ai-7d', 'feed-cooldown-cap', 'https://cooldown.example/ai', 'AI 7d 429', 'Summary', '<p>Body</p>', ?, ?, ?),
        ('art-jev-7d', 'feed-cooldown-cap', 'https://cooldown.example/jev', 'Jev 7d 429', 'Summary', '<p>Body</p>', ?, ?, ?),
        ('art-crawl-6h', 'feed-cooldown-cap', 'https://cooldown.example/crawl', 'Crawl 6h 429', 'Summary', '<p>Summary</p>', ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now, now);
    // Mark crawl completed for AI/Jev articles so they are not crawl-gated
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, completed_at, created_at)
       VALUES
        ('done-crawl-ai', 'article_crawl', 'completed', ?, 1, 2, ?, ?),
        ('done-crawl-jev', 'article_crawl', 'completed', ?, 1, 2, ?, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-ai-7d', feedId: 'feed-cooldown-cap' }),
      now,
      now,
      JSON.stringify({ articleId: 'art-jev-7d', feedId: 'feed-cooldown-cap' }),
      now,
      now,
    );

    // 1. Upstream 7-day Retry-After on AI and Jev 429s clamps both provider cooldown and job scheduled_at to 1h
    aiMocks.processArticle.mockRejectedValueOnce(
      new ProviderHttpError('Upstream 429', 429, sevenDaysLater),
    );
    jevMocks.processJevArticle.mockRejectedValueOnce(
      new ProviderHttpError('Ranking 429', 429, sevenDaysLater),
    );
    const aiJob = enqueueAiProcess('art-ai-7d', {
      feedId: 'feed-cooldown-cap',
      now,
    })!;
    const jevJob = enqueueJevProcess('art-jev-7d', {
      feedId: 'feed-cooldown-cap',
      now,
    })!;

    await runDueJobs({ now, maxJobs: 4 });
    expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now)).toBe(
      now + MAX_RETRY_DELAY_MS,
    );
    expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, now)).toBe(
      now + MAX_RETRY_DELAY_MS,
    );
    expect(getJob(aiJob.id)).toMatchObject({
      status: 'queued',
      scheduledAt: now + MAX_RETRY_DELAY_MS,
      result: { retryAt: now + MAX_RETRY_DELAY_MS },
    });
    expect(getJob(jevJob.id)).toMatchObject({
      status: 'queued',
      scheduledAt: now + MAX_RETRY_DELAY_MS,
      result: { retryAt: now + MAX_RETRY_DELAY_MS },
    });

    // Direct oversized app_settings & queued AI/Jev schedules self-heal to 1h
    db.prepare(
      "UPDATE app_settings SET value = ? WHERE key = 'provider_cooldown_ai_process'",
    ).run(String(sevenDaysLater));
    db.prepare('UPDATE jobs SET scheduled_at = ? WHERE id IN (?, ?)').run(
      sevenDaysLater,
      aiJob.id,
      jevJob.id,
    );
    setProviderCooldown(JEV_PROCESS_JOB_TYPE, sevenDaysLater, now);
    expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now)).toBe(
      now + MAX_RETRY_DELAY_MS,
    );
    expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, now)).toBe(
      now + MAX_RETRY_DELAY_MS,
    );

    // 2. Publisher 6-hour Retry-After (> 1h MAX_RETRY_DELAY_MS, <= 24h MAX_RETRY_AFTER_MS) is preserved!
    db.prepare('DELETE FROM jobs').run();
    db.prepare(
      "DELETE FROM app_settings WHERE key LIKE 'provider_cooldown_%'",
    ).run();

    const feedJob = enqueueFeedFetch('feed-cooldown-cap', { now });
    db.prepare(
      'UPDATE jobs SET attempts = 1, scheduled_at = ?, result = ? WHERE id = ?',
    ).run(
      sixHoursLater,
      JSON.stringify({ retryAt: sixHoursLater }),
      feedJob.id,
    );

    const crawlJob = enqueueArticleCrawl('art-crawl-6h', {
      feedId: 'feed-cooldown-cap',
      now,
    })!;
    db.prepare(
      'UPDATE jobs SET attempts = 1, scheduled_at = ?, result = ? WHERE id = ?',
    ).run(
      sixHoursLater,
      JSON.stringify({ retryAt: sixHoursLater }),
      crawlJob.id,
    );

    // getNextQueuedJobAt (clampQueuedJobSchedules) and manual force refresh both preserve 6h publisher Retry-After
    expect(getNextQueuedJobAt(now)).toBe(sixHoursLater);
    const manualWake = enqueueFeedFetch('feed-cooldown-cap', {
      force: true,
      now: now + 1_000,
    });
    expect(manualWake.scheduledAt).toBe(sixHoursLater);

    // Startup reclaim preserves 6h publisher Retry-After on both feed_fetch and article_crawl
    db.prepare(
      "UPDATE jobs SET status = 'processing', started_at = ? WHERE id IN (?, ?)",
    ).run(now + 2_000, feedJob.id, crawlJob.id);
    reclaimInterruptedProcessingJobs(now + 3_000);
    expect(getJob(feedJob.id)?.scheduledAt).toBe(sixHoursLater);
    expect(getJob(crawlJob.id)?.scheduledAt).toBe(sixHoursLater);

    // Lease-expiry recovery preserves 6h publisher Retry-After on both feed_fetch and article_crawl
    db.prepare(
      "UPDATE jobs SET status = 'processing', attempts = 1, started_at = ? WHERE id IN (?, ?)",
    ).run(now + 4_000, feedJob.id, crawlJob.id);
    recoverAbandonedJobs(
      now +
        4_000 +
        Math.max(FEED_FETCH_LEASE_MS, ARTICLE_CRAWL_LEASE_MS) +
        1_000,
    );
    expect(getJob(feedJob.id)?.scheduledAt).toBe(sixHoursLater);
    expect(getJob(crawlJob.id)?.scheduledAt).toBe(sixHoursLater);

    // Synchronous feed resume reconciliation resets attempts = 0 while still honoring 6h publisher Retry-After
    reconcileResumedFeeds(['feed-cooldown-cap'], { now: now + 10_000 });
    expect(getJob(feedJob.id)).toMatchObject({
      attempts: 0,
      scheduledAt: sixHoursLater,
    });

    // Publisher article_crawl 6h Retry-After is also preserved in app-mode extraction cooldown
    db.prepare('DELETE FROM jobs WHERE id = ?').run(crawlJob.id);
    settleArticleCrawlJob('art-crawl-6h', 'failed', {
      feedId: 'feed-cooldown-cap',
      retryable: true,
      httpStatus: 429,
      retryAt: sixHoursLater,
      recordIfMissing: true,
      now,
    });
    const cooldownCrawlSettings = normalizeCrawlSettings({});
    expect(
      hasBlockingArticleCrawlJob(
        'art-crawl-6h',
        cooldownCrawlSettings,
        db,
        now + 2 * 3_600_000,
      ),
    ).toBe(true);
    expect(
      hasBlockingArticleCrawlJob(
        'art-crawl-6h',
        cooldownCrawlSettings,
        db,
        sixHoursLater + 1,
      ),
    ).toBe(false);
  });

  it('evaluates SQL readiness predicates consistently and hands unchanged crawls to Jev when AI is already settled', async () => {
    const { canEnqueueRankingRefreshJevJob } = await import('./job-queue');
    const {
      sqlArticleAiUnsettled,
      sqlArticleAiWaveHeld,
      sqlArticleCrawlUnsettled,
    } = await import('./enrichment-sql');
    const archiveMod = await import('#lib/server/archive.ts');
    const { crawlAndSaveArticleFullText } = await import('./article-crawl');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const creds = encrypt(JSON.stringify({ apiKey: 'sk-sql-helper-test' }));

    db.prepare(
      `INSERT INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
       VALUES ('sql-helper-cfg', 'openai', 'gpt-4o-mini', ?, ?, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('sql-feed', 'https://sql-helper.example/rss', 'SQL Helper Feed', 1, 1, ?, ?)`,
    ).run(now, now);

    const longBody = `<p>${'Detailed full publisher body text. '.repeat(25)}</p>`;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, jev_score, fetched_at, created_at, updated_at)
       VALUES
        ('sql-needs-crawl', 'sql-feed', 'https://sql-helper.example/1', 'Needs Crawl', 'Short teaser', '<p>Short teaser</p>', 0, 0, NULL, ?, ?, ?),
        ('sql-wave2-ai', 'sql-feed', 'https://sql-helper.example/2', 'Wave 2 AI', 'Short teaser', ?, 0, 0, NULL, ?, ?, ?),
        ('sql-settled-ai', 'sql-feed', 'https://sql-helper.example/3', 'Settled AI', 'Short teaser', ?, 0, 0, NULL, ?, ?, ?)`,
    ).run(
      now,
      now,
      now,
      longBody,
      now - 1,
      now,
      now,
      longBody,
      now - 2,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, processed_at, created_at)
       VALUES ('meta-sql-settled', 'sql-settled-ai', 'ready', ?, ?)`,
    ).run(now, now);

    const checkRow = db.prepare(
      `SELECT
         ${sqlArticleCrawlUnsettled('a', 'f')} AS crawl_unsettled,
         ${sqlArticleAiUnsettled('a')} AS ai_unsettled,
         ${sqlArticleAiWaveHeld('a')} AS ai_wave_held
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ?`,
    );

    expect(checkRow.get('sql-needs-crawl')).toEqual({
      crawl_unsettled: 1,
      ai_unsettled: 1,
      ai_wave_held: 0,
    });
    expect(checkRow.get('sql-wave2-ai')).toEqual({
      crawl_unsettled: 0,
      ai_unsettled: 1,
      ai_wave_held: 0,
    });

    // Adding an active ai_process wave holds sql-wave2-ai via sqlArticleAiWaveHeld
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('active-ai-wave', 'ai_process', 'queued', '{"articleId":"other-art"}', 0, 3, ?)`,
    ).run(now);
    expect(checkRow.get('sql-wave2-ai')).toEqual({
      crawl_unsettled: 0,
      ai_unsettled: 1,
      ai_wave_held: 1,
    });
    expect(checkRow.get('sql-settled-ai')).toEqual({
      crawl_unsettled: 0,
      ai_unsettled: 0,
      ai_wave_held: 0,
    });
    expect(
      canEnqueueRankingRefreshJevJob('sql-settled-ai', 'sql-feed', db),
    ).toBe(true);

    // Unchanged crawl on an article whose AI metadata is already settled still hands off to jev_process
    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValueOnce({
        title: 'Settled AI',
        content: '<p>Shorter than stored full body</p>',
        imageUrl: undefined,
      });
    try {
      const outcome = await crawlAndSaveArticleFullText('sql-settled-ai', {
        now: now + 100,
      });
      expect(outcome.status).toBe('unchanged');
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE type = 'jev_process' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'sql-settled-ai'",
          )
          .pluck()
          .get(),
      ).toBe(1);
    } finally {
      fetchPubSpy.mockRestore();
    }
  });

  it('short-circuits deleted feed_fetch processing leases without logging Feed not found while still failing genuine missing feeds', async () => {
    const { deleteJobsForFeeds, enqueueFeedFetch, getJob, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-del-race',
      'https://del-race.example/rss',
      'Del Race',
      now,
      now,
    );

    // 1. Simulate DELETE removing the processing lease and feed row right after claim
    const claimed = enqueueFeedFetch('feed-del-race', { force: true, now });
    const errorsBefore = Number(
      db.prepare('SELECT COUNT(*) FROM app_error_logs').pluck().get() || 0,
    );
    const prepareOrig = db.prepare.bind(db);
    let intercepted = false;
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      if (
        !intercepted &&
        sql.includes(
          'SELECT enabled, error_count, poll_suspended_reason FROM feeds WHERE id = ?',
        )
      ) {
        intercepted = true;
        deleteJobsForFeeds(['feed-del-race'], db);
        prepareOrig('DELETE FROM feeds WHERE id = ?').run('feed-del-race');
      }
      return prepareOrig(sql);
    }) as typeof db.prepare);

    try {
      const raceRes = await runDueJobs({ now: now + 10, maxJobs: 2 });
      expect(raceRes).toMatchObject({
        processed: 1,
        completed: 0,
        retried: 0,
        failed: 0,
      });
      expect(getJob(claimed.id)).toBeNull();
      expect(
        Number(
          db.prepare('SELECT COUNT(*) FROM app_error_logs').pluck().get() || 0,
        ),
      ).toBe(errorsBefore);
    } finally {
      prepareSpy.mockRestore();
    }

    // 2. Genuine missing feed whose lease is still active fails permanently with 'Feed not found'
    const missingJob = enqueueFeedFetch('genuinely-missing-feed', {
      force: true,
      now: now + 50,
    });
    const missingRes = await runDueJobs({ now: now + 60, maxJobs: 2 });
    expect(missingRes).toMatchObject({
      processed: 1,
      failed: 1,
    });
    expect(getJob(missingJob.id)).toMatchObject({
      status: 'failed',
      attempts: 1,
      errorMessage: 'Feed not found',
    });
  });

  it('uses partial indexes in enqueueArticleCrawlBackfill EXPLAIN QUERY PLAN, takes zero IMMEDIATE locks on empty backfills, gates worker backfill on dirty state, and preserves crawl retry scheduling', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { pollFeeds } = await import('#lib/server/poller.ts');
    const {
      AI_PROCESS_LEASE_MS,
      ARTICLE_CRAWL_LEASE_MS,
      enqueueAiProcess,
      enqueueArticleCrawlBackfill,
      enqueueJevProcess,
      getJob,
      runDueJobs,
      wakeActiveWorker,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 500_000_000;

    // Seed 6 feeds (2 full-text enabled, 4 non-full-text enabled) and 240 articles
    // so both unanalyzed and ANALYZE'd SQLite planners have realistic table/index cardinalities.
    const insertFeed = db.prepare(
      `INSERT INTO feeds (
         id, url, title, enabled, fetch_full_text, css_selector,
         poll_interval_mins, last_fetch_at, created_at, updated_at
       ) VALUES (?, ?, ?, 1, ?, ?, 60, ?, ?, ?)`,
    );
    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, rejected, thumbs_down, jev_score,
         published_at, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0.5, ?, ?, ?, ?)`,
    );
    const insertSettledMeta = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, summary, processed_at, created_at)
       VALUES (?, ?, 'ready', 'Settled summary', ?, ?)`,
    );

    const longBody = `<p>${'Complete extracted article paragraph text. '.repeat(20)}</p>`;
    db.transaction(() => {
      for (let f = 0; f < 6; f += 1) {
        const isFullText = f < 2 ? 1 : 0;
        const selector = f === 1 ? '.entry-content' : '';
        insertFeed.run(
          `ft-plan-feed-${f}`,
          `https://plan-${f}.example/rss`,
          `Plan Feed ${f}`,
          isFullText,
          selector,
          now,
          now,
          now,
        );
        for (let i = 0; i < 40; i += 1) {
          const artId = `ft-plan-art-${f}-${i}`;
          const ts = now - (f * 100 + i) * 1_000;
          // In full-text feeds, mark historical items read (unsaved) or saved with full content;
          // in non-full-text feeds, keep many unread stubs to ensure unread partial index filters by feed_id.
          const isRead = isFullText ? 1 : i < 20 ? 0 : 1;
          const isSaved = isFullText && i === 0 ? 1 : 0;
          const body = isSaved ? longBody : '<p>Short stub</p>';
          const origin = isSaved ? 'crawled' : 'summary';
          insertArticle.run(
            artId,
            `ft-plan-feed-${f}`,
            `https://plan-${f}.example/items/${i}`,
            `Item ${f}-${i}`,
            'Short stub',
            body,
            origin,
            isRead,
            isSaved,
            0,
            ts,
            ts,
            now,
            now,
          );
          insertSettledMeta.run(`meta-${artId}`, artId, now, now);
        }
      }
    })();

    const assertNoFullArticlesScan = (details: string[]) => {
      expect(
        details.some((detail) => detail.includes('idx_articles_search_counts')),
      ).toBe(true);
      expect(
        details.some((detail) =>
          detail.includes('idx_articles_saved_published'),
        ),
      ).toBe(true);
      for (const detail of details) {
        expect(detail).not.toMatch(/^SCAN a$/);
        expect(detail).not.toContain('idx_articles_feed_id');
        expect(detail).not.toContain('idx_articles_visible_order');
        expect(detail).not.toContain('idx_articles_feed_visible_order');
        expect(detail).not.toContain('idx_articles_visible_rank');
        expect(detail).not.toContain('idx_articles_feed_visible_rank');
      }
    };

    const origPrepare = db.prepare.bind(db);
    const origTransaction = db.transaction.bind(db);
    let immediateLocks = 0;
    let backfillImmediateLocks = 0;
    let candidateQueries = 0;
    const candidatePlans: string[][] = [];
    const recheckPlans: string[][] = [];
    let beforeImmediateHook: (() => void) | null = null;

    const txSpy = vi.spyOn(db, 'transaction').mockImplementation(((
      fn: (...args: unknown[]) => unknown,
    ) => {
      const wrapped = origTransaction(fn);
      const isBackfillTx = fn
        .toString()
        .includes('evaluateCrawlBackfillCandidate');
      const wrapper = ((...args: unknown[]) =>
        wrapped(...args)) as typeof wrapped;
      wrapper.deferred = ((...args: unknown[]) =>
        wrapped.deferred(...args)) as typeof wrapped.deferred;
      wrapper.immediate = ((...args: unknown[]) => {
        if (beforeImmediateHook) {
          const hook = beforeImmediateHook;
          beforeImmediateHook = null;
          hook();
        }
        immediateLocks += 1;
        if (isBackfillTx) {
          backfillImmediateLocks += 1;
        }
        return wrapped.immediate(...args);
      }) as typeof wrapped.immediate;
      wrapper.exclusive = ((...args: unknown[]) =>
        wrapped.exclusive(...args)) as typeof wrapped.exclusive;
      return wrapper;
    }) as typeof db.transaction);

    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const trimmed = sql.trim();
      const stmt = origPrepare(sql);
      if (
        !trimmed.startsWith('EXPLAIN') &&
        trimmed.includes('PARTITION BY u.feed_id') &&
        trimmed.includes('UNION ALL')
      ) {
        const eqpStmt = origPrepare(`EXPLAIN QUERY PLAN ${sql}`);
        return new Proxy(stmt, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (prop === 'all') {
              return (...args: unknown[]) => {
                candidateQueries += 1;
                const details = (
                  eqpStmt.all(...args) as Array<{ detail: string }>
                ).map((entry) => entry.detail);
                candidatePlans.push(details);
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
      if (
        !trimmed.startsWith('EXPLAIN') &&
        trimmed.includes('WHERE a.id = ?') &&
        trimmed.includes('AND f.fetch_full_text = 1')
      ) {
        const eqpStmt = origPrepare(`EXPLAIN QUERY PLAN ${sql}`);
        return new Proxy(stmt, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (prop === 'get') {
              return (...args: unknown[]) => {
                const details = (
                  eqpStmt.all(...args) as Array<{ detail: string }>
                ).map((entry) => entry.detail);
                recheckPlans.push(details);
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

    const crawlSpy = vi.spyOn(archiveMod, 'fetchPublisherArticle');

    try {
      // 1. Empty backfill before and after ANALYZE uses partial indexes and takes ZERO IMMEDIATE locks.
      immediateLocks = 0;
      candidateQueries = 0;
      candidatePlans.length = 0;
      expect(enqueueArticleCrawlBackfill({ now })).toBe(0);
      expect(immediateLocks).toBe(0);
      expect(candidateQueries).toBe(1);
      assertNoFullArticlesScan(candidatePlans[0]);

      db.exec('ANALYZE');
      immediateLocks = 0;
      candidateQueries = 0;
      candidatePlans.length = 0;
      expect(enqueueArticleCrawlBackfill({ now })).toBe(0);
      expect(immediateLocks).toBe(0);
      expect(candidateQueries).toBe(1);
      assertNoFullArticlesScan(candidatePlans[0]);

      // Background poll cycle with no due feeds checks crawl backfill only once at worker startup
      // and takes zero crawl-backfill IMMEDIATE locks.
      await pollFeeds(now + 500);
      candidateQueries = 0;
      backfillImmediateLocks = 0;
      const idlePoll = await pollFeeds(now + 1_000);
      expect(idlePoll.due).toBe(0);
      expect(candidateQueries).toBe(1);
      expect(backfillImmediateLocks).toBe(0);

      // Untyped worker run executing multiple AI jobs while activeCrawls === 0 does NOT re-run
      // enqueueArticleCrawlBackfill on loop passes or at exit when crawl backfill is clean.
      insertArticle.run(
        'ai-only-1',
        'ft-plan-feed-2',
        'https://plan-2.example/ai-1',
        'AI Only 1',
        'Stub 1',
        longBody,
        'full',
        0,
        0,
        0,
        now,
        now,
        now,
        now,
      );
      insertArticle.run(
        'ai-only-2',
        'ft-plan-feed-2',
        'https://plan-2.example/ai-2',
        'AI Only 2',
        'Stub 2',
        longBody,
        'full',
        0,
        0,
        0,
        now - 500,
        now - 500,
        now,
        now,
      );
      enqueueAiProcess('ai-only-1', { feedId: 'ft-plan-feed-2', now });
      enqueueAiProcess('ai-only-2', { feedId: 'ft-plan-feed-2', now });
      aiMocks.processArticle.mockImplementation(async (...args: unknown[]) => {
        const articleId = String(args[0] ?? '');
        origPrepare(
          `INSERT INTO article_ai_metadata (id, article_id, analysis_status, summary, processed_at, created_at)
           VALUES (?, ?, 'ready', 'Processed', ?, ?)
           ON CONFLICT(article_id) DO UPDATE SET analysis_status = 'ready', processed_at = excluded.processed_at`,
        ).run(`meta-${articleId}`, articleId, now + 2_000, now + 2_000);
      });

      candidateQueries = 0;
      backfillImmediateLocks = 0;
      await runDueJobs({ now: now + 2_000, maxJobs: 4 });
      expect(candidateQueries).toBe(1);
      expect(backfillImmediateLocks).toBe(0);

      // 2. Concurrent hide/read race before IMMEDIATE lock is skipped by primary-key recheck,
      // while eligible unread and saved empty-body stubs still queue interleaved across feeds.
      insertArticle.run(
        'race-hidden-0',
        'ft-plan-feed-0',
        'https://plan-0.example/race-hidden',
        'Race Hidden',
        'Stub',
        '<p>Stub</p>',
        'summary',
        0,
        0,
        0,
        now + 5_000,
        now + 5_000,
        now,
        now,
      );
      insertArticle.run(
        'race-read-1',
        'ft-plan-feed-1',
        'https://plan-1.example/race-read',
        'Race Read',
        'Stub',
        '<p>Stub</p>',
        'summary',
        0,
        0,
        0,
        now + 4_900,
        now + 4_900,
        now,
        now,
      );
      insertArticle.run(
        'keep-unread-0',
        'ft-plan-feed-0',
        'https://plan-0.example/keep-unread',
        'Keep Unread 0',
        'Stub',
        '<p>Stub</p>',
        'summary',
        0,
        0,
        0,
        now + 4_800,
        now + 4_800,
        now,
        now,
      );
      insertArticle.run(
        'keep-saved-empty-1',
        'ft-plan-feed-1',
        'https://plan-1.example/keep-saved',
        'Keep Saved Empty 1',
        'Stub',
        '',
        'empty',
        1,
        1,
        0,
        now + 4_700,
        now + 4_700,
        now,
        now,
      );
      // Hidden saved empty-body stub is queued on the saved branch, while a hidden saved non-empty snapshot remains protected.
      insertArticle.run(
        'hidden-saved-empty-1',
        'ft-plan-feed-1',
        'https://plan-1.example/hidden-saved',
        'Hidden Saved Empty',
        'Stub',
        '',
        'empty',
        1,
        1,
        1,
        now + 4_800,
        now + 4_800,
        now,
        now,
      );
      insertArticle.run(
        'hidden-saved-snap-1',
        'ft-plan-feed-1',
        'https://plan-1.example/hidden-saved-snap',
        'Hidden Saved Snapshot',
        'Stub',
        longBody,
        'full',
        1,
        1,
        1,
        now + 4_980,
        now + 4_980,
        now,
        now,
      );

      recheckPlans.length = 0;
      immediateLocks = 0;
      beforeImmediateHook = () => {
        origPrepare(
          `UPDATE articles SET hidden = 1 WHERE id = 'race-hidden-0'`,
        ).run();
        origPrepare(
          `UPDATE articles SET read = 1 WHERE id = 'race-read-1'`,
        ).run();
      };

      expect(enqueueArticleCrawlBackfill({ now: now + 6_000 })).toBe(3);
      expect(immediateLocks).toBe(1);
      expect(recheckPlans.length).toBeGreaterThanOrEqual(5);
      for (const plan of recheckPlans) {
        expect(
          plan.some((detail) =>
            detail.includes('SEARCH a USING INDEX sqlite_autoindex_articles_1'),
          ),
        ).toBe(true);
      }

      const queuedCrawlArticles = (
        origPrepare(
          `SELECT json_extract(payload, '$.articleId') AS article_id
           FROM jobs
           WHERE type = 'article_crawl' AND status = 'queued'
           ORDER BY rowid ASC`,
        ).all() as Array<{ article_id: string }>
      ).map((row) => row.article_id);
      expect(queuedCrawlArticles).toEqual([
        'keep-unread-0',
        'hidden-saved-empty-1',
        'keep-saved-empty-1',
      ]);

      // 3. Crawl retries preserve Retry-After scheduling, and settled crawl reuse on css_selector
      // updates keeps upstream retryAt floors.
      const retryAtDeadline = now + 90_000;
      crawlSpy
        .mockRejectedValueOnce(
          new archiveMod.PublisherFetchError('HTTP 429 rate limited', {
            retryable: true,
            httpStatus: 429,
            retryAt: retryAtDeadline,
          }),
        )
        .mockResolvedValueOnce({
          title: 'Hidden Saved Empty',
          content: '<p>Hidden saved extracted content body.</p>',
          selectorMatched: true,
        })
        .mockResolvedValueOnce({
          title: 'Keep Saved Empty 1',
          content: '<p>Saved extracted content body.</p>',
          selectorMatched: true,
        });

      await runDueJobs({ now: now + 7_000, maxJobs: 4 });
      const retryRow = origPrepare(
        `SELECT id, status, attempts, scheduled_at
         FROM jobs
         WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'keep-unread-0'`,
      ).get() as {
        id: string;
        status: string;
        attempts: number;
        scheduled_at: number;
      };
      expect(retryRow).toMatchObject({
        status: 'queued',
        attempts: 1,
        scheduled_at: retryAtDeadline,
      });

      // An untyped worker run before retryAtDeadline leaves the retry untouched.
      await runDueJobs({ now: now + 20_000, maxJobs: 4 });
      expect(getJob(retryRow.id)?.scheduledAt).toBe(retryAtDeadline);

      // Settled failed crawl with retryAt floor preserves retryAt when feed css_selector changes.
      const selectorRetryFloor = now + 180_000;
      insertArticle.run(
        'selector-reuse-0',
        'ft-plan-feed-0',
        'https://plan-0.example/selector-reuse',
        'Selector Reuse',
        'Short summary',
        longBody,
        'full',
        0,
        0,
        0,
        now + 8_000,
        now + 8_000,
        now,
        now,
      );
      origPrepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
         VALUES ('settled-floor-job', 'article_crawl', 'failed', ?, ?, 'HTTP 429', 3, 3, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'selector-reuse-0',
          feedId: 'ft-plan-feed-0',
          cssSelector: '',
          useProxy: false,
        }),
        JSON.stringify({
          retryable: true,
          httpStatus: 429,
          retryAt: selectorRetryFloor,
        }),
        now + 8_000,
        now + 8_000,
      );
      origPrepare(
        `UPDATE feeds SET css_selector = '.main-prose' WHERE id = 'ft-plan-feed-0'`,
      ).run();

      expect(enqueueArticleCrawlBackfill({ now: now + 25_000 })).toBe(1);
      expect(getJob('settled-floor-job')).toMatchObject({
        status: 'queued',
        attempts: 0,
        scheduledAt: selectorRetryFloor,
        payload: {
          articleId: 'selector-reuse-0',
          feedId: 'ft-plan-feed-0',
          cssSelector: '.main-prose',
          useProxy: false,
          force: true,
        },
        result: { retryAt: selectorRetryFloor },
      });

      // 4. wakeActiveWorker (widening restricted types) and mid-run lease expiry mark crawlBackfillDirty.
      origPrepare(
        `UPDATE articles SET read = 1 WHERE id IN ('keep-unread-0', 'selector-reuse-0')`,
      ).run();
      origPrepare(`DELETE FROM jobs WHERE status = 'queued'`).run();
      let releaseAiGate!: () => void;
      const aiGate = new Promise<void>((resolve) => {
        releaseAiGate = resolve;
      });
      insertArticle.run(
        'ai-park-item',
        'ft-plan-feed-2',
        'https://plan-2.example/ai-park',
        'AI Park',
        'Stub',
        longBody,
        'full',
        0,
        0,
        0,
        now + 30_000,
        now + 30_000,
        now,
        now,
      );
      enqueueAiProcess('ai-park-item', {
        feedId: 'ft-plan-feed-2',
        now: now + 30_000,
      });
      aiMocks.processArticle.mockImplementationOnce(async () => {
        await aiGate;
        origPrepare(
          `INSERT INTO article_ai_metadata (id, article_id, analysis_status, summary, processed_at, created_at)
           VALUES ('meta-ai-park', 'ai-park-item', 'ready', 'Done', ?, ?)`,
        ).run(now + 31_000, now + 31_000);
      });
      crawlSpy.mockResolvedValue({
        title: 'Woken Crawl Item',
        content: longBody,
        selectorMatched: true,
      });

      const parkedWorker = runDueJobs({
        now: now + 30_000,
        maxJobs: 2,
        types: ['ai_process'],
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      insertArticle.run(
        'woken-crawl-item',
        'ft-plan-feed-1',
        'https://plan-1.example/woken-crawl',
        'Woken Crawl Item',
        'Stub',
        '<p>Stub</p>',
        'summary',
        0,
        0,
        0,
        now + 30_500,
        now + 30_500,
        now,
        now,
      );
      expect(wakeActiveWorker({ now: now + 31_000, maxJobs: 4 })).toBe(true);
      releaseAiGate();
      await parkedWorker;

      expect(
        origPrepare(
          `SELECT body_origin FROM articles WHERE id = 'woken-crawl-item'`,
        ).get(),
      ).toEqual({ body_origin: 'crawled' });

      // Mid-run expired AI lease (with an external abandoned crawl lease) marks crawlBackfillDirty
      // even when woken by another completing task rather than wakeActiveWorker.
      vi.useFakeTimers();
      try {
        const leaseBase = now + 40_000;
        vi.setSystemTime(leaseBase);

        let releaseHungAi!: () => void;
        const hungAiGate = new Promise<void>((resolve) => {
          releaseHungAi = resolve;
        });
        let releaseJevGate!: () => void;
        const jevGate = new Promise<void>((resolve) => {
          releaseJevGate = resolve;
        });

        insertArticle.run(
          'lease-hung-ai',
          'ft-plan-feed-2',
          'https://plan-2.example/lease-hung-ai',
          'Lease Hung AI',
          'Stub',
          longBody,
          'full',
          0,
          0,
          0,
          leaseBase,
          leaseBase,
          now,
          now,
        );
        enqueueAiProcess('lease-hung-ai', {
          feedId: 'ft-plan-feed-2',
          now: leaseBase,
        });

        insertArticle.run(
          'lease-tick-jev',
          'ft-plan-feed-2',
          'https://plan-2.example/lease-tick-jev',
          'Lease Tick Jev',
          'Stub',
          longBody,
          'full',
          0,
          0,
          0,
          leaseBase - 100,
          leaseBase - 100,
          now,
          now,
        );
        insertSettledMeta.run(
          'meta-lease-tick-jev',
          'lease-tick-jev',
          leaseBase,
          leaseBase,
        );
        origPrepare(
          `UPDATE articles SET jev_score = NULL WHERE id = 'lease-tick-jev'`,
        ).run();
        enqueueJevProcess('lease-tick-jev', {
          feedId: 'ft-plan-feed-2',
          now: leaseBase,
        });

        jevMocks.processJevArticle.mockImplementationOnce(async () => {
          await jevGate;
          origPrepare(
            `UPDATE articles SET jev_score = 0.8 WHERE id = 'lease-tick-jev'`,
          ).run();
        });

        aiMocks.processArticle
          .mockImplementationOnce(async () => {
            await hungAiGate;
          })
          .mockImplementation(async (...args: unknown[]) => {
            const articleId = String(args[0] ?? '');
            origPrepare(
              `INSERT INTO article_ai_metadata (id, article_id, analysis_status, summary, processed_at, created_at)
               VALUES (?, ?, 'ready', 'Recovered AI', ?, ?)
               ON CONFLICT(article_id) DO UPDATE SET analysis_status = 'ready', processed_at = excluded.processed_at`,
            ).run(`meta-${articleId}`, articleId, Date.now(), Date.now());
          });

        crawlSpy.mockResolvedValue({
          title: 'Recovered Crawl',
          content: longBody,
          selectorMatched: true,
        });

        // Run with live (unpinned) worker clock so advancing system time triggers anyLeaseExpired
        // when the Jev task finishes, without calling wakeActiveWorker.
        const leaseRun = runDueJobs({ maxJobs: 4 });
        await vi.advanceTimersByTimeAsync(0);

        insertArticle.run(
          'lease-refill-crawl',
          'ft-plan-feed-1',
          'https://plan-1.example/lease-refill',
          'Lease Refill Crawl',
          'Stub',
          '<p>Stub</p>',
          'summary',
          0,
          0,
          0,
          leaseBase + 1_000,
          leaseBase + 1_000,
          now,
          now,
        );

        vi.setSystemTime(
          leaseBase +
            Math.max(AI_PROCESS_LEASE_MS, ARTICLE_CRAWL_LEASE_MS) +
            1_000,
        );
        releaseJevGate();
        await vi.advanceTimersByTimeAsync(50);

        expect(
          origPrepare(
            `SELECT body_origin FROM articles WHERE id = 'lease-refill-crawl'`,
          ).get(),
        ).toEqual({ body_origin: 'crawled' });

        await vi.advanceTimersByTimeAsync(0);
        await leaseRun;
        releaseHungAi();
      } finally {
        vi.useRealTimers();
      }
    } finally {
      crawlSpy.mockRestore();
      prepareSpy.mockRestore();
      txSpy.mockRestore();
      db.exec('DELETE FROM sqlite_stat1; ANALYZE sqlite_master;');
    }
  });

  it('retries failed jev_process jobs and unscored jev_error articles on enabled visible feeds via retryFailedJevJobs and POST /api/feeds/jev-retry', async () => {
    const { getJob, retryFailedJevJobs } = await import('./job-queue');
    const { POST: jevRetryPost } =
      await import('../../../routes/api/feeds/jev-retry/+server');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES
         ('feed-jev-retry-on', 'https://jev-on.example/rss', 'JEV On Feed', 1, ?, ?),
         ('feed-jev-retry-off', 'https://jev-off.example/rss', 'JEV Off Feed', 0, ?, ?)`,
    ).run(now, now, now, now);

    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, hidden, jev_score, rejected, jev_error, jev_processed_at, fetched_at, created_at, updated_at)
       VALUES
         ('art-jev-failed-job', 'feed-jev-retry-on', 'https://jev-on.example/1', 'Failed Job Story', 0, NULL, 0, 'Provider HTTP 502', ?, ?, ?, ?),
         ('art-jev-orphan-err', 'feed-jev-retry-on', 'https://jev-on.example/2', 'Orphan Error Story', 0, NULL, 0, 'Rate limited', ?, ?, ?, ?),
         ('art-jev-hidden', 'feed-jev-retry-on', 'https://jev-on.example/3', 'Hidden Error Story', 1, NULL, 0, 'Provider HTTP 502', ?, ?, ?, ?),
         ('art-jev-rejected', 'feed-jev-retry-on', 'https://jev-on.example/4', 'Rejected Story', 0, NULL, 1, 'Rejected', ?, ?, ?, ?),
         ('art-jev-disabled', 'feed-jev-retry-off', 'https://jev-off.example/5', 'Paused Feed Story', 0, NULL, 0, 'Provider HTTP 502', ?, ?, ?, ?),
         ('art-jev-queued', 'feed-jev-retry-on', 'https://jev-on.example/6', 'Already Queued Story', 0, NULL, 0, 'Transient', ?, ?, ?, ?)`,
    ).run(
      now - 2_000,
      now,
      now,
      now,
      now - 500,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
    );

    const insertJob = db.prepare(
      `INSERT INTO jobs
         (id, type, status, payload, attempts, max_attempts, error_message, completed_at, created_at)
       VALUES (?, 'jev_process', ?, ?, ?, 3, ?, ?, ?)`,
    );
    insertJob.run(
      'jev-job-failed-visible',
      'failed',
      JSON.stringify({
        articleId: 'art-jev-failed-job',
        feedId: 'feed-jev-retry-on',
      }),
      3,
      'Provider HTTP 502',
      now - 1_000,
      now - 5_000,
    );
    insertJob.run(
      'jev-job-failed-hidden',
      'failed',
      JSON.stringify({
        articleId: 'art-jev-hidden',
        feedId: 'feed-jev-retry-on',
      }),
      3,
      'Provider HTTP 502',
      now - 1_000,
      now - 5_000,
    );
    insertJob.run(
      'jev-job-active-queued',
      'queued',
      JSON.stringify({
        articleId: 'art-jev-queued',
        feedId: 'feed-jev-retry-on',
      }),
      0,
      '',
      null,
      now - 500,
    );

    const failedJob = { id: 'jev-job-failed-visible' };
    const hiddenJob = { id: 'jev-job-failed-hidden' };
    const activeJob = { id: 'jev-job-active-queued' };

    // 1. Auth and body validation on POST /api/feeds/jev-retry
    const unauthRes = await jevRetryPost({
      locals: {},
      request: new Request('http://localhost/api/feeds/jev-retry', {
        method: 'POST',
      }),
    } as never);
    expect(unauthRes.status).toBe(401);

    for (const invalidBody of ['null', '[]', 'not-json', '{"limit":0}']) {
      const badRes = await jevRetryPost({
        locals: { sessionId: 'sess-jev' },
        request: new Request('http://localhost/api/feeds/jev-retry', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: invalidBody,
        }),
      } as never);
      expect(badRes.status).toBe(400);
    }

    // 2. Direct retryFailedJevJobs with limit=1 requeues the newest eligible failure first (art-jev-orphan-err at now - 500)
    expect(retryFailedJevJobs({ limit: 1, now })).toBe(1);
    expect(getJob(failedJob.id)?.status).toBe('failed');

    // Next call via POST /api/feeds/jev-retry requeues art-jev-failed-job in place while skipping hidden, rejected, disabled, and already-queued rows
    const okRes = await jevRetryPost({
      locals: { sessionId: 'sess-jev' },
      request: new Request('http://localhost/api/feeds/jev-retry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 20 }),
      }),
    } as never);
    expect(okRes.status).toBe(200);
    const okPayload = (await okRes.json()) as {
      success: boolean;
      retried: number;
      queuedCount: number;
    };
    expect(okPayload).toMatchObject({
      success: true,
      retried: 1,
      queuedCount: 1,
    });

    expect(getJob(failedJob.id)).toMatchObject({
      status: 'queued',
      attempts: 0,
      errorMessage: '',
    });

    const clearedArticles = db
      .prepare(
        `SELECT id, jev_error
         FROM articles
         WHERE id IN ('art-jev-failed-job', 'art-jev-orphan-err')
         ORDER BY id ASC`,
      )
      .all();
    expect(clearedArticles).toEqual([
      { id: 'art-jev-failed-job', jev_error: '' },
      { id: 'art-jev-orphan-err', jev_error: '' },
    ]);

    // Hidden, rejected, disabled-feed, and already-queued articles were untouched
    expect(getJob(hiddenJob.id)?.status).toBe('failed');
    expect(getJob(activeJob.id)?.status).toBe('queued');
    const untouchedErrors = db
      .prepare(
        `SELECT id, jev_error
         FROM articles
         WHERE id IN ('art-jev-hidden', 'art-jev-rejected', 'art-jev-disabled')
         ORDER BY id ASC`,
      )
      .all();
    expect(untouchedErrors).toEqual([
      { id: 'art-jev-disabled', jev_error: 'Provider HTTP 502' },
      { id: 'art-jev-hidden', jev_error: 'Provider HTTP 502' },
      { id: 'art-jev-rejected', jev_error: 'Rejected' },
    ]);
  });

  it('blocks retryFailedJevJobs and returns HTTP 409 from POST /api/feeds/jev-retry when the active ranking provider is unconfigured', async () => {
    jevMocks.isRankingProviderConfigured.mockReturnValue(false);
    const { getJob, retryFailedJevJobs } = await import('./job-queue');
    const { POST: jevRetryPost } =
      await import('../../../routes/api/feeds/jev-retry/+server');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-jev-unconfigured', 'https://unconfigured.example/rss', 'Unconfigured Feed', 1, ?, ?)`,
    ).run(now, now);

    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, hidden, jev_score, rejected, jev_error, jev_processed_at, fetched_at, created_at, updated_at)
       VALUES
         ('art-jev-unconfigured', 'feed-jev-unconfigured', 'https://unconfigured.example/1', 'Unconfigured Story', 0, NULL, 0, 'Provider HTTP 502', ?, ?, ?, ?)`,
    ).run(now - 1_000, now, now, now);

    db.prepare(
      `INSERT INTO jobs
         (id, type, status, payload, attempts, max_attempts, error_message, completed_at, created_at)
       VALUES ('jev-job-unconfigured', 'jev_process', 'failed', ?, 3, 3, 'Provider HTTP 502', ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-jev-unconfigured',
        feedId: 'feed-jev-unconfigured',
      }),
      now - 1_000,
      now - 5_000,
    );

    expect(retryFailedJevJobs({ limit: 10, now })).toBe(0);
    expect(getJob('jev-job-unconfigured')).toMatchObject({
      status: 'failed',
      attempts: 3,
      errorMessage: 'Provider HTTP 502',
    });

    const response = await jevRetryPost({
      locals: { sessionId: 'sess-jev' },
      request: new Request('http://localhost/api/feeds/jev-retry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 10 }),
      }),
    } as never);
    expect(response.status).toBe(409);
    const payload = (await response.json()) as { error?: string };
    expect(payload.error).toContain('ranking provider');

    expect(getJob('jev-job-unconfigured')).toMatchObject({
      status: 'failed',
      attempts: 3,
      errorMessage: 'Provider HTTP 502',
    });
    const articleRow = db
      .prepare('SELECT jev_error FROM articles WHERE id = ?')
      .get('art-jev-unconfigured') as { jev_error: string } | undefined;
    expect(articleRow?.jev_error).toBe('Provider HTTP 502');
  });

  it('deduplicates multi-attempt lease recovery errors, settles hung and Retry-After 10th-error polls terminally, and preserves retryAt floors for forced retries', async () => {
    const {
      enqueueFeedFetch,
      FEED_FETCH_LEASE_MS,
      getJob,
      getRetryDelayMs,
      reclaimInterruptedProcessingJobs,
      recoverAbandonedJobs,
      runDueJobs,
    } = await import('./job-queue');
    const fetcher = await import('./fetcher');
    const { load: loadStatusPage } =
      await import('../../../routes/settings/status/+page.server');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    let clock = 200_000_000;

    // 1. Expiring all 4 attempt leases of one feed_fetch job increases feeds.error_count by 1 instead of 4
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, error_count, created_at, updated_at)
       VALUES ('feed-4-leases', 'https://four-leases.example/rss', 'Four Leases', 1, 0, ?, ?)`,
    ).run(clock, clock);
    const fourLeaseJob = enqueueFeedFetch('feed-4-leases', { now: clock });

    for (let attempt = 1; attempt <= 4; attempt++) {
      db.prepare(
        `UPDATE jobs
         SET status = 'processing',
             attempts = ?,
             started_at = ?,
             scheduled_at = ?
         WHERE id = ?`,
      ).run(attempt, clock, clock, fourLeaseJob.id);
      db.prepare(
        `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
         VALUES (?, 'feed-4-leases', 'fetching', ?, ?)`,
      ).run(`lease-log-${attempt}`, clock, clock);
      clock += FEED_FETCH_LEASE_MS + 1_000;
      const rec = recoverAbandonedJobs(clock);
      expect(rec).toEqual({
        jobsRequeued: attempt < 4 ? 1 : 0,
        jobsFailed: attempt === 4 ? 1 : 0,
        fetchLogsRecovered: 1,
      });
      clock += getRetryDelayMs(attempt) + 1_000;
    }

    expect(getJob(fourLeaseJob.id)?.status).toBe('failed');
    expect(
      db
        .prepare(
          'SELECT error_count, poll_suspended_reason FROM feeds WHERE id = ?',
        )
        .get('feed-4-leases'),
    ).toEqual({
      error_count: 1,
      poll_suspended_reason: null,
    });

    // Zero error_count on attempt > 1 (after concurrent reset), orphaned logs, and startup ignoreLease invariants
    db.prepare('UPDATE feeds SET error_count = 0 WHERE id = ?').run(
      'feed-4-leases',
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, started_at, created_at)
       VALUES ('zero-reset-attempt2', 'feed_fetch', 'processing', ?, '{}', '', 2, 4, ?, ?, ?)`,
    ).run(JSON.stringify({ feedId: 'feed-4-leases' }), clock, clock, clock);
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
       VALUES ('zero-reset-log', 'feed-4-leases', 'fetching', ?, ?)`,
    ).run(clock, clock);
    clock += FEED_FETCH_LEASE_MS + 1_000;
    recoverAbandonedJobs(clock);
    expect(
      db
        .prepare('SELECT error_count FROM feeds WHERE id = ?')
        .pluck()
        .get('feed-4-leases'),
    ).toBe(1);

    // Orphaned stale log without processing job increments error_count
    db.prepare("DELETE FROM jobs WHERE id = 'zero-reset-attempt2'").run();
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
       VALUES ('orphan-log-1', 'feed-4-leases', 'fetching', ?, ?)`,
    ).run(clock, clock);
    clock += FEED_FETCH_LEASE_MS + 1_000;
    recoverAbandonedJobs(clock);
    expect(
      db
        .prepare('SELECT error_count FROM feeds WHERE id = ?')
        .pluck()
        .get('feed-4-leases'),
    ).toBe(2);

    // reclaimInterruptedProcessingJobs (ignoreLease: true) never increments error_count even at max attempts
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, started_at, created_at)
       VALUES ('startup-reclaim-max', 'feed_fetch', 'processing', ?, '{}', '', 5, 4, ?, ?, ?)`,
    ).run(JSON.stringify({ feedId: 'feed-4-leases' }), clock, clock, clock);
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
       VALUES ('startup-reclaim-log', 'feed-4-leases', 'fetching', ?, ?)`,
    ).run(clock, clock);
    reclaimInterruptedProcessingJobs(clock + 100);
    expect(
      db
        .prepare('SELECT error_count FROM feeds WHERE id = ?')
        .pluck()
        .get('feed-4-leases'),
    ).toBe(2);

    // Superseding URL edit during attempt 4/4 at error_count = 9 supersedes cleanly without incrementing error_count or setting error_limit
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, error_count, created_at, updated_at)
       VALUES ('feed-sup-9', 'https://new-url.example/rss', 'Supersede 9', 1, 9, ?, ?)`,
    ).run(clock, clock);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, started_at, created_at)
       VALUES ('sup-9-proc', 'feed_fetch', 'processing', ?, '{}', '', 4, 4, ?, ?, ?),
              ('sup-9-next', 'feed_fetch', 'queued', ?, '{}', '', 0, 4, ?, NULL, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-sup-9' }),
      clock,
      clock,
      clock,
      JSON.stringify({
        feedId: 'feed-sup-9',
        force: true,
        supersedeProcessing: true,
      }),
      clock + 50,
      clock + 50,
    );
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
       VALUES ('sup-9-log', 'feed-sup-9', 'fetching', ?, ?)`,
    ).run(clock, clock);
    clock += FEED_FETCH_LEASE_MS + 1_000;
    expect(recoverAbandonedJobs(clock)).toMatchObject({
      jobsRequeued: 1,
      jobsFailed: 0,
    });
    expect(
      db
        .prepare(
          'SELECT error_count, poll_suspended_reason FROM feeds WHERE id = ?',
        )
        .get('feed-sup-9'),
    ).toEqual({
      error_count: 9,
      poll_suspended_reason: null,
    });
    expect(getJob('sup-9-proc')?.status).toBe('completed');
    expect(getJob('sup-9-next')?.status).toBe('queued');
    db.prepare("DELETE FROM jobs WHERE id = 'sup-9-next'").run();

    // 2. Hung unforced polls set poll_suspended_reason = 'error_limit' on the 10th poll and leave zero queued jobs
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, error_count, created_at, updated_at)
       VALUES ('feed-hung-10', 'https://hung-ten.example/rss', 'Hung Ten', 1, 0, ?, ?)`,
    ).run(clock, clock);
    for (let pollNum = 1; pollNum <= 10; pollNum++) {
      const pollJob = enqueueFeedFetch('feed-hung-10', { now: clock });
      // On the 10th poll, expire on attempt 1! It must suspend AND fail terminally without requeuing attempts 2..4.
      const maxAttemptToExpire = pollNum === 10 ? 1 : 4;
      for (let attempt = 1; attempt <= maxAttemptToExpire; attempt++) {
        db.prepare(
          `UPDATE jobs
           SET status = 'processing',
               attempts = ?,
               started_at = ?,
               scheduled_at = ?
           WHERE id = ?`,
        ).run(attempt, clock, clock, pollJob.id);
        db.prepare(
          `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
           VALUES (?, 'feed-hung-10', 'fetching', ?, ?)`,
        ).run(`hung-${pollNum}-${attempt}`, clock, clock);
        if (pollNum === 10) {
          db.prepare(
            `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
             VALUES ('hung-10-unforced-dup', 'feed_fetch', 'queued', ?, '{}', '', 0, 4, ?, ?)`,
          ).run(
            JSON.stringify({ feedId: 'feed-hung-10' }),
            clock + 100,
            clock + 100,
          );
        }
        clock += FEED_FETCH_LEASE_MS + 1_000;
        recoverAbandonedJobs(clock);
        clock += getRetryDelayMs(attempt) + 1_000;
      }
      expect(getJob(pollJob.id)?.status).toBe('failed');
    }

    expect(
      db
        .prepare(
          'SELECT error_count, poll_suspended_reason FROM feeds WHERE id = ?',
        )
        .get('feed-hung-10'),
    ).toEqual({
      error_count: 10,
      poll_suspended_reason: 'error_limit',
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE status IN ('queued', 'processing') AND json_extract(payload, '$.feedId') = 'feed-hung-10'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // 3. 10th-error HTTP 429 and 503 with Retry-After fail unforced poll terminally, keep /settings/status jobCount at 0, and enforce retryAt floor on forced retry
    db.prepare(
      "DELETE FROM jobs WHERE status IN ('queued', 'processing')",
    ).run();
    const fetchSpy = vi.spyOn(fetcher, 'fetchFeed');
    try {
      const now = Date.now();
      const retry429At = now + 180_000;
      const retry503At = now + 240_000;
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, error_count, created_at, updated_at)
         VALUES ('feed-10th-429', 'https://ten-429.example/rss', 'Ten 429', 1, 9, ?, ?),
                ('feed-10th-503', 'https://ten-503.example/rss', 'Ten 503', 1, 9, ?, ?),
                ('feed-followup-429', 'https://followup-429.example/rss', 'Followup 429', 1, 9, ?, ?)`,
      ).run(now, now, now, now, now, now);

      fetchSpy
        .mockResolvedValueOnce({
          success: false,
          items: [],
          httpStatus: 429,
          retryAt: retry429At,
          error: 'HTTP 429 Too Many Requests',
        })
        .mockResolvedValueOnce({
          success: false,
          items: [],
          httpStatus: 503,
          retryAt: retry503At,
          error: 'HTTP 503 Service Unavailable',
        });

      const poll429 = enqueueFeedFetch('feed-10th-429', { now });
      const poll503 = enqueueFeedFetch('feed-10th-503', { now });
      await runDueJobs({ now, maxJobs: 4 });

      expect(getJob(poll429.id)).toMatchObject({
        status: 'failed',
        attempts: 1,
        result: { retryAt: retry429At },
      });
      expect(getJob(poll503.id)).toMatchObject({
        status: 'failed',
        attempts: 1,
        result: { retryAt: retry503At },
      });
      expect(
        db
          .prepare(
            'SELECT error_count, poll_suspended_reason FROM feeds WHERE id = ?',
          )
          .get('feed-10th-429'),
      ).toEqual({ error_count: 10, poll_suspended_reason: 'error_limit' });
      expect(
        db
          .prepare(
            'SELECT error_count, poll_suspended_reason FROM feeds WHERE id = ?',
          )
          .get('feed-10th-503'),
      ).toEqual({ error_count: 10, poll_suspended_reason: 'error_limit' });

      const statusData = (await loadStatusPage({
        locals: { sessionId: 'session-status-check' },
      } as never)) as { jobCount: number };
      expect(statusData.jobCount).toBe(0);

      // Forced retry after 10th-error Retry-After schedules at the preserved retryAt deadline
      const forcedRetry429 = enqueueFeedFetch('feed-10th-429', {
        force: true,
        resetAttempts: true,
        now: now + 5_000,
      });
      expect(forcedRetry429).toMatchObject({
        status: 'queued',
        attempts: 0,
        scheduledAt: retry429At,
        result: { retryAt: retry429At },
      });

      const forcedRetry503 = enqueueFeedFetch('feed-10th-503', {
        force: true,
        resetAttempts: true,
        now: now + 5_000,
      });
      expect(forcedRetry503).toMatchObject({
        status: 'queued',
        attempts: 0,
        scheduledAt: retry503At,
        result: { retryAt: retry503At },
      });

      // Superseding URL change clears the failed retryAt floor and schedules immediately
      const superseded503 = enqueueFeedFetch('feed-10th-503', {
        force: true,
        supersedeProcessing: true,
        now: now + 6_000,
      });
      expect(superseded503).toMatchObject({
        status: 'queued',
        attempts: 0,
        scheduledAt: now + 6_000,
      });

      // Forced follow-up queued behind an in-flight 10th-error 429 poll stays queued at attempts = 0 with merged retryAt floor
      let releaseFollowUp429!: () => void;
      const gateFollowUp429 = new Promise<void>((resolve) => {
        releaseFollowUp429 = resolve;
      });
      const followUpDeadline = now + 300_000;
      fetchSpy.mockImplementationOnce(async () => {
        await gateFollowUp429;
        return {
          success: false,
          items: [],
          httpStatus: 429,
          retryAt: followUpDeadline,
          error: 'HTTP 429 Too Many Requests',
        };
      });
      const inFlightPoll = enqueueFeedFetch('feed-followup-429', {
        now: now + 7_000,
      });
      const worker = runDueJobs({
        now: now + 7_000,
        maxJobs: 1,
        jobId: inFlightPoll.id,
      });
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
      const queuedFollowUp = enqueueFeedFetch('feed-followup-429', {
        force: true,
        now: now + 8_000,
      });
      releaseFollowUp429();
      await worker;

      expect(getJob(inFlightPoll.id)).toMatchObject({
        status: 'failed',
        attempts: 1,
        result: { retryAt: followUpDeadline },
      });
      expect(getJob(queuedFollowUp.id)).toMatchObject({
        status: 'queued',
        attempts: 0,
        scheduledAt: followUpDeadline,
        result: { retryAt: followUpDeadline },
      });

      // Unforced future-scheduled queued poll on a suspended feed is swept by claimNextJob
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('susp-future-unforced', 'feed_fetch', 'queued', ?, '{}', '', 1, 4, ?, ?)`,
      ).run(
        JSON.stringify({ feedId: 'feed-10th-429' }),
        now + 600_000,
        now + 8_000,
      );
      await runDueJobs({ now: now + 9_000, maxJobs: 2 });
      expect(getJob('susp-future-unforced')).toMatchObject({
        status: 'completed',
        result: { skipped: true, reason: 'poll_suspended' },
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('reads 0 snapshot HTML bytes across a 40-feed 304 poll and non-upgraded crawls while triggering AI backfill on crawl upgrades and prompt mutations', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('#lib/server/ai/prompts.ts');
    const { recordPromptSnapshot, resetInMemoryPromptSnapshots } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    const fetcherMod = await import('./fetcher');
    const crawlMod = await import('./article-crawl');
    const { pollFeeds } = await import('#lib/server/poller.ts');
    const { enqueueArticleCrawl, refillAiBackfillWave, runDueJobs } =
      await import('./job-queue');

    const db = getDb();
    const now = Date.now();
    const creds = encrypt(JSON.stringify({ apiKey: 'sk-test-304-gate' }));
    db.prepare(
      `INSERT INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('cfg-304-gate', 'openai', 'gpt-4o-mini', ?, ?, NULL, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', 'true', ?), ('ai_config_revision', '1', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(now, now);

    for (let f = 0; f < 40; f += 1) {
      db.prepare(
        `INSERT INTO feeds
         (id, title, url, enabled, poll_interval_mins, etag, last_fetch_at, last_fetch_status, created_at, updated_at)
         VALUES (?, ?, ?, 1, 15, '"etag-v1"', ?, 'success', ?, ?)`,
      ).run(
        `poll304-feed-${f}`,
        `Feed ${f}`,
        `https://poll304.example/feed-${f}.xml`,
        now - 20 * 60_000,
        now - 60_000,
        now - 60_000,
      );
      const artId = `poll304-art-${f}`;
      const ts = now - 50_000;
      const body = `<p>Tracked ready article body for feed ${f}.</p>`;
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, body_origin, read, saved, hidden, jev_score, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'Teaser', ?, 'full', 0, 0, 0, 0.8, ?, ?, ?)`,
      ).run(
        artId,
        `poll304-feed-${f}`,
        `guid-${f}`,
        `https://poll304.example/item-${f}`,
        `Headline ${f}`,
        body,
        ts,
        ts,
        ts,
      );
      db.prepare(
        `INSERT INTO article_ai_metadata
         (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES (?, ?, ?, 'ready', ?, ?)`,
      ).run(`meta-304-${f}`, artId, `AI Summary ${f}`, ts + 100, ts);
      recordPromptSnapshot(
        db,
        artId,
        {
          metadataId: `meta-304-${f}`,
          createdAt: ts,
          revision: 1,
          promptInput: normalizeArticlePromptInput({
            title: `Headline ${f}`,
            author: '',
            categories: '[]',
            summary: 'Teaser',
            content: body,
          }),
          rankingInput: normalizeArticleRankingInput({
            title: `Headline ${f}`,
            author: '',
            categories: '[]',
            summary: 'Teaser',
            aiSummary: `AI Summary ${f}`,
            content: body,
          }),
          modelScope: {
            providerId: 'openai',
            modelId: 'gpt-4o-mini',
            customBaseUrl: '',
          },
          verifiedArticleUpdatedAt: ts,
        },
        ts + 100,
      );
    }

    // Verify post-restart hydration once before steady-state 40-feed 304 poll
    resetInMemoryPromptSnapshots();
    expect(refillAiBackfillWave({ now: now - 1_000 })).toBe(0);

    const fetchFeedSpy = vi.spyOn(fetcherMod, 'fetchFeed').mockResolvedValue({
      success: true,
      notModified: true,
      httpStatus: 304,
      etag: '"etag-v1"',
      items: [],
    });
    const crawlSpy = vi
      .spyOn(crawlMod, 'crawlAndSaveArticleFullText')
      .mockResolvedValueOnce({
        status: 'completed',
        upgraded: false,
      } as never)
      .mockResolvedValueOnce({
        status: 'completed',
        upgraded: true,
      } as never);

    let snapshotHtmlBytesRead = 0;
    let settledSnapshotScanCalls = 0;
    let pollEntryDone = false;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      const isPhase1Scan =
        sql.includes('JOIN article_ai_metadata am ON am.article_id = a.id') &&
        !sql.includes('LEFT JOIN article_ai_metadata') &&
        sql.includes('json_each');
      const isPhase2Html =
        sql.includes('a.summary') &&
        sql.includes('a.content') &&
        sql.includes('json_each') &&
        !sql.includes('ROW_NUMBER()');
      if (!isPhase1Scan && !isPhase2Html) return stmt;
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const orig = Reflect.get(target, prop, receiver);
          if (prop === 'all' && typeof orig === 'function') {
            return (...args: unknown[]) => {
              if (isPhase1Scan) {
                if (pollEntryDone) settledSnapshotScanCalls += 1;
                pollEntryDone = true;
              }
              const rows = orig.apply(target, args) as Array<
                Record<string, unknown>
              >;
              if (isPhase2Html) {
                for (const row of rows) {
                  snapshotHtmlBytesRead +=
                    Buffer.byteLength(String(row.summary ?? ''), 'utf8') +
                    Buffer.byteLength(String(row.content ?? ''), 'utf8');
                }
              }
              return rows;
            };
          }
          return typeof orig === 'function' ? orig.bind(target) : orig;
        },
      });
    }) as typeof db.prepare);

    try {
      const pollRes = await pollFeeds(now);
      expect(pollRes.due).toBe(40);
      expect(pollRes.worker.completed).toBe(40);
      expect(snapshotHtmlBytesRead).toBe(0);
      expect(settledSnapshotScanCalls).toBe(0);

      // Non-upgraded crawl job also settles without triggering a snapshot scan
      settledSnapshotScanCalls = 0;
      enqueueArticleCrawl('poll304-art-0', {
        feedId: 'poll304-feed-0',
        force: true,
        now: now + 1_000,
      });
      await runDueJobs({
        now: now + 1_000,
        maxJobs: 4,
        types: ['article_crawl'],
      });
      expect(settledSnapshotScanCalls).toBe(0);

      // Upgraded crawl job mutates article body -> worker triggers AI backfill and runs ai_process
      settledSnapshotScanCalls = 0;
      origPrepare(
        "UPDATE articles SET content = '<p>Newly upgraded full article body from publisher.</p>', updated_at = ? WHERE id = 'poll304-art-1'",
      ).run(now + 2_000);
      enqueueArticleCrawl('poll304-art-1', {
        feedId: 'poll304-feed-1',
        force: true,
        now: now + 2_000,
      });
      await runDueJobs({
        now: now + 2_000,
        maxJobs: 1,
        types: ['article_crawl', 'ai_process'],
      });
      expect(settledSnapshotScanCalls).toBeGreaterThanOrEqual(1);
      expect(
        origPrepare(
          "SELECT status FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'poll304-art-1'",
        )
          .pluck()
          .get(),
      ).toBe('completed');
    } finally {
      prepareSpy.mockRestore();
      crawlSpy.mockRestore();
      fetchFeedSpy.mockRestore();
    }
  });

  it('queues up to 25 unread unsaved items in enqueueFeedCrawlBackfill without per-article savepoints or N+1 jobs queries, reusing settled jobs', async () => {
    const { enqueueFeedCrawlBackfill } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, fetch_full_text, css_selector, remove_selector, created_at, updated_at
      ) VALUES ('feed-bf-batch', 'https://bf-batch.example/rss', 'Batch Backfill', 1, 1, 'article', '.promo', ?, ?)`,
    ).run(now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, created_at, updated_at
      ) VALUES (?, 'feed-bf-batch', ?, ?, 'Short', '<p>Body</p>', 'crawled', 0, ?, 0, ?, ?, ?, ?)`,
    );
    for (let i = 0; i < 35; i++) {
      const saved = i < 3 ? 1 : 0;
      const ts = now - i * 1000;
      insertArticle.run(
        `bf-art-${i}`,
        `https://bf-batch.example/p/${i}`,
        `Post ${i}`,
        saved,
        ts,
        ts,
        ts,
        ts,
      );
    }

    const insertJob = db.prepare(
      `INSERT INTO jobs (
        id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at
      ) VALUES (?, 'article_crawl', ?, ?, ?, '', ?, 2, ?, ?, ?)`,
    );
    // Existing queued job on bf-art-3 (first unsaved unread item) that lacks forceOverwrite
    insertJob.run(
      'bf-job-queued',
      'queued',
      JSON.stringify({ articleId: 'bf-art-3', feedId: 'feed-bf-batch' }),
      JSON.stringify({ retryAt: now + 60_000 }),
      1,
      now + 60_000,
      null,
      now - 500,
    );
    // Settled completed job + duplicate failed row on bf-art-4
    insertJob.run(
      'bf-job-settled-latest',
      'completed',
      JSON.stringify({ articleId: 'bf-art-4', feedId: 'feed-bf-batch' }),
      JSON.stringify({ upgraded: true }),
      1,
      now - 2000,
      now - 1000,
      now - 2000,
    );
    insertJob.run(
      'bf-job-settled-dup',
      'failed',
      JSON.stringify({ articleId: 'bf-art-4', feedId: 'feed-bf-batch' }),
      JSON.stringify({ retryable: true }),
      2,
      now - 4000,
      now - 3000,
      now - 4000,
    );

    let queryExecutions = 0;
    let transactionInvocations = 0;
    const origPrepare = db.prepare.bind(db);
    const origTransaction = db.transaction.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (
            typeof val === 'function' &&
            (prop === 'run' || prop === 'get' || prop === 'all')
          ) {
            return (...args: unknown[]) => {
              queryExecutions += 1;
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);
    const txSpy = vi.spyOn(db, 'transaction').mockImplementation(((
      fn: (...args: unknown[]) => unknown,
    ) => {
      const wrapped = origTransaction(fn);
      const proxyFn = (...args: unknown[]) => {
        transactionInvocations += 1;
        return wrapped(...args);
      };
      Object.assign(proxyFn, {
        default: (...args: unknown[]) => {
          transactionInvocations += 1;
          return wrapped.default(...args);
        },
        deferred: (...args: unknown[]) => {
          transactionInvocations += 1;
          return wrapped.deferred(...args);
        },
        immediate: (...args: unknown[]) => {
          transactionInvocations += 1;
          return wrapped.immediate(...args);
        },
        exclusive: (...args: unknown[]) => {
          transactionInvocations += 1;
          return wrapped.exclusive(...args);
        },
      });
      return proxyFn as ReturnType<typeof db.transaction>;
    }) as typeof db.transaction);

    let queued: number;
    try {
      queued = enqueueFeedCrawlBackfill('feed-bf-batch', { now });
    } finally {
      prepareSpy.mockRestore();
      txSpy.mockRestore();
    }

    expect(queued).toBe(25);
    expect(transactionInvocations).toBe(1);
    expect(queryExecutions).toBeLessThanOrEqual(8);

    const jobRows = db
      .prepare(
        `SELECT id, status, payload, result, attempts, scheduled_at
         FROM jobs
         WHERE type = 'article_crawl'
         ORDER BY id ASC`,
      )
      .all() as Array<{
      id: string;
      status: string;
      payload: string;
      result: string;
      attempts: number;
      scheduled_at: number;
    }>;
    expect(jobRows).toHaveLength(25);
    expect(jobRows.every((r) => r.status === 'queued')).toBe(true);
    expect(
      jobRows.every((r) => JSON.parse(r.payload).forceOverwrite === true),
    ).toBe(true);
    // Duplicate settled row was pruned and primary settled row was reused in-place
    expect(jobRows.some((r) => r.id === 'bf-job-settled-latest')).toBe(true);
    expect(jobRows.some((r) => r.id === 'bf-job-settled-dup')).toBe(false);
    // Existing queued row was upgraded to forceOverwrite and its retry backoff cleared
    const upgradedQueued = jobRows.find((r) => r.id === 'bf-job-queued');
    expect(upgradedQueued).toMatchObject({
      status: 'queued',
      attempts: 0,
      result: '{}',
      scheduled_at: now,
    });
    // Saved articles (bf-art-0..2) were never queued
    const queuedArticleIds = new Set(
      jobRows.map((r) => JSON.parse(r.payload).articleId as string),
    );
    expect(queuedArticleIds.has('bf-art-0')).toBe(false);
    expect(queuedArticleIds.has('bf-art-1')).toBe(false);
    expect(queuedArticleIds.has('bf-art-2')).toBe(false);
    expect(queuedArticleIds.has('bf-art-3')).toBe(true);
    expect(queuedArticleIds.has('bf-art-27')).toBe(true);
    expect(queuedArticleIds.has('bf-art-28')).toBe(false);
  });

  it('seeks indexed feed and article lookups after ANALYZE with zero SCAN feeds or full idx_jobs_article_lookup (type=?) scans', async () => {
    const {
      cancelQueuedArticleWorkForFeeds,
      cancelQueuedCrawlWorkForFeeds,
      cancelQueuedFeedFetchJobsForFeeds,
      clearFailedArticleCrawlTombstonesForFeed,
      clearFailedArticleCrawlTombstonesForFeeds,
      enqueueFeedCrawlBackfill,
      enqueueFeedFetchBatch,
      enqueueFeedsCrawlBackfill,
      enqueueUnreadStubCrawlsForFeed,
      enqueueUnreadStubCrawlsForFeeds,
      stampLegacyCrawlJobSettingsForFeed,
      stampLegacyCrawlJobSettingsForFeeds,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.transaction(() => {
      const insFeed = db.prepare(
        `INSERT INTO feeds (
          id, url, title, enabled, use_proxy, fetch_full_text, css_selector, remove_selector, created_at, updated_at
        ) VALUES (?, ?, ?, 1, 0, 1, '.entry', '', ?, ?)`,
      );
      const insArt = db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'Stub', '<p>Stub</p>', 'summary', ?, 0, 0, ?, ?, ?, ?)`,
      );
      const insJob = db.prepare(
        `INSERT INTO jobs (
          id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at
        ) VALUES (?, ?, ?, ?, '{}', '', 0, 2, ?, ?, ?)`,
      );
      for (let f = 0; f < 60; f++) {
        const feedId = `eqp-feed-${f}`;
        insFeed.run(
          feedId,
          `https://eqp-${f}.example/rss`,
          `EQP ${f}`,
          now,
          now,
        );
        for (let a = 0; a < 30; a++) {
          const artId = `eqp-art-${f}-${a}`;
          const ts = now - a * 1000;
          insArt.run(
            artId,
            feedId,
            `https://eqp-${f}.example/${a}`,
            `T ${a}`,
            a < 10 ? 0 : 1,
            ts,
            ts,
            ts,
            ts,
          );
          insJob.run(
            `eqp-job-${f}-${a}`,
            'article_crawl',
            a % 3 === 0 ? 'failed' : 'completed',
            JSON.stringify({ articleId: artId, feedId }),
            ts,
            ts,
            ts,
          );
        }
      }
    })();

    db.exec('ANALYZE');

    const capturedPlans: Array<{ sql: string; details: string[] }> = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      const trimmed = sql.trim();
      const canExplain = /^(SELECT|UPDATE|DELETE)\b/i.test(trimmed);
      const recordPlan = (args: unknown[]) => {
        if (!canExplain) return;
        const planRows = origPrepare(`EXPLAIN QUERY PLAN ${trimmed}`).all(
          ...args,
        ) as Array<{ detail: string }>;
        capturedPlans.push({
          sql: trimmed,
          details: planRows.map((r) => r.detail),
        });
      };
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (
            typeof val === 'function' &&
            (prop === 'run' || prop === 'get' || prop === 'all')
          ) {
            return (...args: unknown[]) => {
              recordPlan(args);
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    try {
      stampLegacyCrawlJobSettingsForFeed(
        'eqp-feed-0',
        { cssSelector: '', useProxy: 0 },
        db,
      );
      stampLegacyCrawlJobSettingsForFeeds(
        [
          {
            feedId: 'eqp-feed-1',
            previousSettings: { cssSelector: '', useProxy: 0 },
          },
          {
            feedId: 'eqp-feed-2',
            previousSettings: { cssSelector: '', useProxy: 0 },
          },
        ],
        db,
      );
      clearFailedArticleCrawlTombstonesForFeed('eqp-feed-0', { now, db });
      clearFailedArticleCrawlTombstonesForFeeds(['eqp-feed-1', 'eqp-feed-2'], {
        now,
        db,
      });
      enqueueUnreadStubCrawlsForFeed('eqp-feed-0', {
        now,
        clearTombstones: true,
        reextractCrawledWithSelector: true,
        db,
      });
      enqueueUnreadStubCrawlsForFeeds(
        [
          {
            feedId: 'eqp-feed-1',
            clearTombstones: true,
            reextractCrawledWithSelector: true,
          },
          {
            feedId: 'eqp-feed-2',
            clearTombstones: true,
            reextractCrawledWithSelector: false,
          },
        ],
        { now, db },
      );
      enqueueFeedCrawlBackfill('eqp-feed-3', { now, db });
      enqueueFeedsCrawlBackfill(['eqp-feed-4', 'eqp-feed-5'], { now, db });
      enqueueFeedFetchBatch(['eqp-feed-0', 'eqp-feed-1'], {
        force: true,
        now,
        db,
      });
      cancelQueuedCrawlWorkForFeeds(['eqp-feed-1', 'eqp-feed-2'], db);
      cancelQueuedFeedFetchJobsForFeeds(['eqp-feed-0', 'eqp-feed-1'], now, db);
      cancelQueuedArticleWorkForFeeds(['eqp-feed-4', 'eqp-feed-5'], db);
    } finally {
      prepareSpy.mockRestore();
    }

    expect(capturedPlans.length).toBeGreaterThan(10);
    for (const plan of capturedPlans) {
      for (const detail of plan.details) {
        expect(detail, `Unexpected SCAN feeds in:\n${plan.sql}`).not.toMatch(
          /\bSCAN (?:feeds|f)\b/,
        );
        expect(detail, `Unexpected SCAN jobs in:\n${plan.sql}`).not.toMatch(
          /\bSCAN (?:jobs|j|j1|j2)\b/,
        );
        expect(
          detail,
          `Unexpected unselective idx_jobs_article_lookup (type=?) scan in:\n${plan.sql}`,
        ).not.toContain('idx_jobs_article_lookup (type=?)');
      }
    }
    expect(
      capturedPlans.some((p) =>
        p.details.some((d) => d.includes('idx_articles_feed_visible_order')),
      ),
    ).toBe(true);
  });

  it('normalizes removeSelector, rejects unstamped forceOverwrite wildcards, and stamps removeSelector + force: true across queue helpers', async () => {
    const {
      doesCrawlPayloadMatchSettings,
      enqueueArticleCrawl,
      enqueueArticleCrawlBatch,
      enqueueUnreadStubCrawlsForFeed,
      normalizeCrawlSettings,
      retryFailedArticleCrawls,
      settleArticleCrawlJob,
      stampLegacyCrawlJobSettingsForFeed,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const settings = normalizeCrawlSettings({
      cssSelector: ' article.entry ',
      removeSelector: ' .sponsor, aside.promo ',
      useProxy: 1,
    });
    expect(settings).toEqual({
      cssSelector: 'article.entry',
      removeSelector: '.sponsor, aside.promo',
      urlRewriteRules: '',
      useProxy: true,
      authFingerprint: '',
    });

    // Unstamped forceOverwrite payloads no longer act as wildcards
    expect(
      doesCrawlPayloadMatchSettings(
        { articleId: 'a1', forceOverwrite: true },
        settings,
      ),
    ).toBe(false);
    expect(
      doesCrawlPayloadMatchSettings(
        {
          articleId: 'a1',
          forceOverwrite: true,
          cssSelector: 'article.entry',
          removeSelector: '.sponsor, aside.promo',
          useProxy: true,
        },
        settings,
      ),
    ).toBe(true);
    expect(
      doesCrawlPayloadMatchSettings(
        {
          articleId: 'a1',
          cssSelector: 'article.entry',
          removeSelector: '.sponsor',
          useProxy: true,
        },
        settings,
      ),
    ).toBe(false);

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, fetch_full_text, css_selector, remove_selector, use_proxy, created_at, updated_at
      ) VALUES ('feed-jq-rm', 'https://jq-rm.example/rss', 'JQ Remove Feed', 1, 1, '', ' .sponsor-unit ', 1, ?, ?)`,
    ).run(now, now);

    const fullHtml = `<article><p>${'Complete RSS article prose paragraph for queue helper verification. '.repeat(8)}</p></article>`;
    const insertArticle = db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, body_origin, read, saved, fetched_at, created_at, updated_at
      ) VALUES (?, 'feed-jq-rm', ?, ?, 'Short summary.', ?, 'full', 0, 0, ?, ?, ?)`,
    );
    insertArticle.run(
      'art-jq-force-ow',
      'https://jq-rm.example/1',
      'Force Overwrite Item',
      fullHtml,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-jq-stub',
      'https://jq-rm.example/2',
      'Unread Stub Helper Item',
      fullHtml,
      now - 1_000,
      now - 1_000,
      now - 1_000,
    );
    insertArticle.run(
      'art-jq-batch',
      'https://jq-rm.example/3',
      'Batch Helper Item',
      fullHtml,
      now - 2_000,
      now - 2_000,
      now - 2_000,
    );
    insertArticle.run(
      'art-jq-retry',
      'https://jq-rm.example/4',
      'Retry Helper Item',
      fullHtml,
      now - 3_000,
      now - 3_000,
      now - 3_000,
    );

    // 1. enqueueArticleCrawl with forceOverwrite stamps all three settings
    const owJob = enqueueArticleCrawl('art-jq-force-ow', {
      forceOverwrite: true,
      now,
    });
    expect(owJob?.payload).toEqual({
      articleId: 'art-jq-force-ow',
      feedId: 'feed-jq-rm',
      cssSelector: '',
      removeSelector: '.sponsor-unit',
      urlRewriteRules: '',
      useProxy: true,
      forceOverwrite: true,
    });

    // 2. settleArticleCrawlJob stamps cssSelector, removeSelector, and useProxy on queued and newly recorded settled rows
    settleArticleCrawlJob('art-jq-force-ow', 'completed', {
      feedId: 'feed-jq-rm',
      result: { status: 'upgraded', upgraded: true },
      now: now + 5,
    });
    const settled = db
      .prepare(
        "SELECT status, payload FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-jq-force-ow'",
      )
      .get() as { status: string; payload: string };
    expect(settled.status).toBe('completed');
    expect(JSON.parse(settled.payload)).toEqual({
      articleId: 'art-jq-force-ow',
      feedId: 'feed-jq-rm',
      cssSelector: '',
      removeSelector: '.sponsor-unit',
      urlRewriteRules: '',
      useProxy: true,
      forceOverwrite: true,
    });

    settleArticleCrawlJob('art-jq-stub', 'completed', {
      feedId: 'feed-jq-rm',
      recordIfMissing: true,
      result: { status: 'upgraded', upgraded: true },
      now: now + 6,
    });
    const settledFresh = db
      .prepare(
        "SELECT status, payload FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-jq-stub'",
      )
      .get() as { status: string; payload: string };
    expect(JSON.parse(settledFresh.payload)).toEqual({
      articleId: 'art-jq-stub',
      feedId: 'feed-jq-rm',
      cssSelector: '',
      removeSelector: '.sponsor-unit',
      urlRewriteRules: '',
      useProxy: true,
    });

    // 3. enqueueArticleCrawlBatch queues full-HTML items with removeSelector + force: true
    db.prepare("DELETE FROM jobs WHERE type = 'article_crawl'").run();
    const batchQueued = enqueueArticleCrawlBatch(['art-jq-batch'], {
      feedId: 'feed-jq-rm',
      now,
    });
    expect(batchQueued).toBe(1);
    const batchPayload = db
      .prepare(
        "SELECT payload FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-jq-batch'",
      )
      .pluck()
      .get() as string;
    expect(JSON.parse(batchPayload)).toEqual({
      articleId: 'art-jq-batch',
      feedId: 'feed-jq-rm',
      cssSelector: '',
      removeSelector: '.sponsor-unit',
      urlRewriteRules: '',
      useProxy: true,
      force: true,
    });

    // 4. retryFailedArticleCrawls stamps removeSelector + force: true on full-HTML items
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES ('job-jq-failed', 'article_crawl', 'failed', ?, '{"retryable":true,"permanent":false}', 'HTTP 503', 3, 3, ?, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-jq-retry', feedId: 'feed-jq-rm' }),
      now - 5_000,
      now - 5_000,
    );
    const retried = retryFailedArticleCrawls({ feedId: 'feed-jq-rm', now });
    expect(retried).toBe(1);
    const retriedPayload = db
      .prepare("SELECT payload FROM jobs WHERE id = 'job-jq-failed'")
      .pluck()
      .get() as string;
    expect(JSON.parse(retriedPayload)).toEqual({
      articleId: 'art-jq-retry',
      feedId: 'feed-jq-rm',
      cssSelector: '',
      removeSelector: '.sponsor-unit',
      urlRewriteRules: '',
      useProxy: true,
      force: true,
    });

    // 5. enqueueUnreadStubCrawlsForFeed stamps removeSelector + force: true on full-HTML items, and stampLegacyCrawlJobSettingsForFeed backfills missing $.removeSelector
    db.prepare("DELETE FROM jobs WHERE type = 'article_crawl'").run();
    const stubQueued = enqueueUnreadStubCrawlsForFeed('feed-jq-rm', { now });
    expect(stubQueued).toBe(4);
    const stubSample = db
      .prepare(
        "SELECT payload FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-jq-stub'",
      )
      .pluck()
      .get() as string;
    expect(JSON.parse(stubSample)).toEqual({
      articleId: 'art-jq-stub',
      feedId: 'feed-jq-rm',
      cssSelector: '',
      removeSelector: '.sponsor-unit',
      urlRewriteRules: '',
      useProxy: true,
      force: true,
    });

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES ('job-jq-legacy', 'article_crawl', 'completed', '{"articleId":"art-jq-force-ow","feedId":"feed-jq-rm"}', '{"upgraded":true}', 1, 3, ?, ?)`,
    ).run(now, now);
    const stampedCount = stampLegacyCrawlJobSettingsForFeed(
      'feed-jq-rm',
      {
        cssSelector: '.legacy-body',
        removeSelector: '.legacy-ad',
        useProxy: false,
      },
      db,
    );
    expect(stampedCount).toBe(1);
    expect(
      JSON.parse(
        db
          .prepare("SELECT payload FROM jobs WHERE id = 'job-jq-legacy'")
          .pluck()
          .get() as string,
      ),
    ).toEqual({
      articleId: 'art-jq-force-ow',
      feedId: 'feed-jq-rm',
      cssSelector: '.legacy-body',
      removeSelector: '.legacy-ad',
      urlRewriteRules: '',
      useProxy: false,
    });
  });

  it('unifies removeSelector across crawl readiness SQL, backfills, retries, legacy stamping, and evaluates deferred preferences on terminal crawls', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { sqlArticleCrawlUnsettled, sqlArticleNeedsEligibleCrawl } =
      await import('./enrichment-sql');
    const {
      doesCrawlPayloadMatchSettings,
      enqueueArticleCrawlBackfill,
      enqueueUnreadStubCrawlsForFeed,
      normalizeCrawlSettings,
      retryFailedArticleCrawls,
      runDueJobs,
      stampLegacyCrawlJobSettingsForFeed,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const originalJevApiKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'test-jev-key';

    const config = encrypt(JSON.stringify({ apiKey: 'fixture-key' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, enabled, api_key_encrypted, api_key_nonce, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)',
    ).run(
      'provider-rm-queue',
      'test-provider',
      'test-model',
      config.encrypted,
      config.nonce,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, remove_selector, created_at, updated_at)
       VALUES
         ('feed-train-q', 'https://train-q.example/rss', 'Train Q', 1, 0, '', '', ?, ?),
         ('feed-rm-q', 'https://rm-q.example/rss', 'Remove Selector Queue Feed', 1, 1, '', ' .ad-slot, .obit-banner ', ?, ?)`,
    ).run(now, now, now, now);

    for (let i = 1; i <= 4; i += 1) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, categories, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-train-q', ?, ?, 'Obituary notice', '<p>In memoriam notice.</p>', '[]', ?, ?, ?)`,
      ).run(
        `q-obit-${i}`,
        `https://train-q.example/obit-${i}`,
        `In Memoriam Notice ${i}`,
        now - i * 1000,
        now,
        now,
      );
      recordInteraction(`q-obit-${i}`, 'thumbs_down');
    }
    db.prepare('DELETE FROM jobs').run();
    db.prepare('DELETE FROM ranking_refresh_queue').run();

    // Unit checks on normalizeCrawlSettings and doesCrawlPayloadMatchSettings
    const normalized = normalizeCrawlSettings({
      cssSelector: '  ',
      removeSelector: ' .ad-slot, .obit-banner ',
      useProxy: false,
    });
    expect(normalized).toEqual({
      cssSelector: '',
      removeSelector: '.ad-slot, .obit-banner',
      urlRewriteRules: '',
      useProxy: false,
      authFingerprint: '',
    });
    expect(
      doesCrawlPayloadMatchSettings(
        { articleId: 'x', cssSelector: '', useProxy: false },
        normalized,
      ),
    ).toBe(false);
    expect(
      doesCrawlPayloadMatchSettings(
        {
          articleId: 'x',
          cssSelector: '',
          removeSelector: '.ad-slot, .obit-banner',
          useProxy: false,
        },
        normalized,
      ),
    ).toBe(true);

    const pollutedRssBody = `<article><p>${'Detailed compiler optimization report with register allocation benchmarks. '.repeat(8)}</p><aside class="obit-banner">In Memoriam: sponsored memorial notice.</aside></article>`;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, fetched_at, created_at, updated_at)
       VALUES
         ('rm-upgrade-ok', 'feed-rm-q', 'https://rm-q.example/upgrade', 'Compiler Register Allocation', 'Short summary.', ?, 'full', 0, 0, 0, ?, ?, ?),
         ('rm-crawl-fail', 'feed-rm-q', 'https://rm-q.example/fail', 'Linker Throughput Notes', 'Short summary.', ?, 'full', 0, 0, 0, ?, ?, ?),
         ('rm-saved-snap', 'feed-rm-q', 'https://rm-q.example/saved', 'Saved Snapshot Story', 'Short summary.', '<p>Protected saved snapshot content.</p>', 'full', 0, 1, 0, ?, ?, ?)`,
    ).run(
      pollutedRssBody,
      now - 10,
      now,
      now,
      pollutedRssBody,
      now - 20,
      now,
      now,
      now - 30,
      now,
      now,
    );

    const checkNeedsCrawl = db.prepare(
      `SELECT CASE WHEN ${sqlArticleNeedsEligibleCrawl('a', 'f')} THEN 1 ELSE 0 END AS needs_crawl,
                CASE WHEN ${sqlArticleCrawlUnsettled('a', 'f')} THEN 1 ELSE 0 END AS unsettled
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE a.id = ?`,
    );
    expect(checkNeedsCrawl.get('rm-upgrade-ok')).toEqual({
      needs_crawl: 1,
      unsettled: 1,
    });
    expect(checkNeedsCrawl.get('rm-saved-snap')).toEqual({
      needs_crawl: 0,
      unsettled: 0,
    });

    // enqueueArticleCrawlBackfill picks up 'full' items on remove_selector feeds with force=true and skips saved snapshots
    expect(enqueueArticleCrawlBackfill({ now, limit: 10 })).toBe(2);
    const backfilledPayloads = db
      .prepare(
        `SELECT payload FROM jobs WHERE type = 'article_crawl' AND status = 'queued' ORDER BY json_extract(payload, '$.articleId') ASC`,
      )
      .pluck()
      .all()
      .map((raw) => JSON.parse(String(raw)));
    expect(backfilledPayloads).toEqual([
      {
        articleId: 'rm-crawl-fail',
        feedId: 'feed-rm-q',
        cssSelector: '',
        removeSelector: '.ad-slot, .obit-banner',
        urlRewriteRules: '',
        useProxy: false,
        force: true,
      },
      {
        articleId: 'rm-upgrade-ok',
        feedId: 'feed-rm-q',
        cssSelector: '',
        removeSelector: '.ad-slot, .obit-banner',
        urlRewriteRules: '',
        useProxy: false,
        force: true,
      },
    ]);

    const crawlSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url: string, _proxy, _css, removeSelector) => {
        expect(removeSelector).toBe('.ad-slot, .obit-banner');
        if (url.endsWith('/fail')) {
          throw new Error('Publisher HTTP 503');
        }
        return {
          title: 'Compiler Register Allocation',
          content: `<p>${'Cleaned publisher body without any sponsor memorial banner at all. '.repeat(8)}</p>`,
        };
      });

    try {
      // Force single attempt on rm-crawl-fail so it terminally fails on first runDueJobs pass
      db.prepare(
        `UPDATE jobs SET max_attempts = 1 WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'rm-crawl-fail'`,
      ).run();

      await runDueJobs({ now: now + 5_000, maxJobs: 10 });

      // 1. Upgraded article stripped the sponsor banner -> stays visible (hidden=0) and queues AI!
      const upgradedRow = db
        .prepare(
          'SELECT hidden, body_origin, content FROM articles WHERE id = ?',
        )
        .get('rm-upgrade-ok') as {
        hidden: number;
        body_origin: string;
        content: string;
      };
      expect(upgradedRow.hidden).toBe(0);
      expect(upgradedRow.body_origin).toBe('crawled');
      expect(upgradedRow.content).not.toContain('In Memoriam');
      expect(checkNeedsCrawl.get('rm-upgrade-ok')).toEqual({
        needs_crawl: 0,
        unsettled: 0,
      });

      // 2. Failed crawl evaluated deferred preferences on fallback body -> auto-hidden, with zero fallback AI or Jev jobs!
      const failedRow = db
        .prepare('SELECT hidden, body_origin FROM articles WHERE id = ?')
        .get('rm-crawl-fail') as { hidden: number; body_origin: string };
      expect(failedRow).toEqual({ hidden: 1, body_origin: 'full' });
      expect(
        db
          .prepare(
            `SELECT COUNT(*) FROM jobs
             WHERE type IN ('ai_process', 'jev_process')
               AND json_extract(payload, '$.articleId') = 'rm-crawl-fail'`,
          )
          .pluck()
          .get(),
      ).toBe(0);

      // Unhide rm-crawl-fail manually and verify retryFailedArticleCrawls re-queues with removeSelector + force=true
      db.prepare('UPDATE articles SET hidden = 0 WHERE id = ?').run(
        'rm-crawl-fail',
      );
      db.prepare(
        `UPDATE jobs SET result = '{"retryable":true}' WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'rm-crawl-fail'`,
      ).run();
      expect(
        retryFailedArticleCrawls({ feedId: 'feed-rm-q', now: now + 10_000 }),
      ).toBe(1);
      const retriedPayload = JSON.parse(
        String(
          db
            .prepare(
              `SELECT payload FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'rm-crawl-fail'`,
            )
            .pluck()
            .get(),
        ),
      );
      expect(retriedPayload).toEqual({
        articleId: 'rm-crawl-fail',
        feedId: 'feed-rm-q',
        cssSelector: '',
        removeSelector: '.ad-slot, .obit-banner',
        urlRewriteRules: '',
        useProxy: false,
        force: true,
      });

      // Verify stampLegacyCrawlJobSettingsForFeed + enqueueUnreadStubCrawlsForFeed re-extracts when remove_selector changes
      db.prepare(
        `UPDATE jobs
         SET payload = json_object('articleId', 'rm-upgrade-ok', 'feedId', 'feed-rm-q')
         WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'rm-upgrade-ok'`,
      ).run();
      expect(
        stampLegacyCrawlJobSettingsForFeed('feed-rm-q', {
          cssSelector: '',
          removeSelector: '.ad-slot, .obit-banner',
          useProxy: false,
        }),
      ).toBe(1);
      db.prepare(
        `UPDATE feeds SET remove_selector = '.ad-slot, .obit-banner, .promo' WHERE id = 'feed-rm-q'`,
      ).run();
      expect(
        enqueueUnreadStubCrawlsForFeed('feed-rm-q', {
          now: now + 15_000,
          clearTombstones: true,
          reextractCrawledWithSelector: true,
        }),
      ).toBe(2);
    } finally {
      crawlSpy.mockRestore();
      if (originalJevApiKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = originalJevApiKey;
    }
  });

  it('retains failed article_crawl tombstones in clearFailedArticleCrawlTombstonesForFeed and clearFailedArticleCrawlTombstonesForFeeds when stored secrets are unreadable', async () => {
    const {
      clearFailedArticleCrawlTombstonesForFeed,
      clearFailedArticleCrawlTombstonesForFeeds,
    } = await import('./job-queue');
    const { protectFeedSecret } = await import('#lib/server/feed-auth.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const originalAppSecret = process.env.APP_SECRET;
    const secretA = 'c'.repeat(40);
    const secretB = 'd'.repeat(40);

    try {
      process.env.APP_SECRET = secretA;
      const encPw = protectFeedSecret(['tomb', 'pw'].join('-'));
      const encCookie = protectFeedSecret(['tomb_sid', '1'].join('='));

      db.prepare(
        `INSERT INTO feeds (
          id, url, title, enabled, fetch_full_text, auth_username, auth_password, cookie_header, created_at, updated_at
        ) VALUES
          ('tomb-unreadable-pw', 'https://tomb-pw.example/rss', 'Tomb PW', 1, 1, 'user', ?, '', ?, ?),
          ('tomb-unreadable-cookie', 'https://tomb-cookie.example/rss', 'Tomb Cookie', 1, 1, '', '', ?, ?, ?),
          ('tomb-readable', 'https://tomb-ok.example/rss', 'Tomb OK', 1, 1, '', '', '', ?, ?)`,
      ).run(encPw, now, now, encCookie, now, now, now, now);

      const insArticle = db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, summary, content, body_origin, read, saved, fetched_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'Item', 'Stub', '<p>Stub</p>', 'summary', 0, 0, ?, ?, ?)`,
      );
      insArticle.run(
        'art-tomb-pw',
        'tomb-unreadable-pw',
        'https://tomb-pw.example/1',
        now,
        now,
        now,
      );
      insArticle.run(
        'art-tomb-cookie',
        'tomb-unreadable-cookie',
        'https://tomb-cookie.example/1',
        now,
        now,
        now,
      );
      insArticle.run(
        'art-tomb-ok',
        'tomb-readable',
        'https://tomb-ok.example/1',
        now,
        now,
        now,
      );

      const insTombstone = db.prepare(
        `INSERT INTO jobs (
          id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at
        ) VALUES (?, 'article_crawl', 'failed', ?, '{"retryable":true}', 'HTTP 401', 2, 2, ?, ?, ?)`,
      );
      insTombstone.run(
        'job-tomb-pw',
        JSON.stringify({
          articleId: 'art-tomb-pw',
          feedId: 'tomb-unreadable-pw',
          useProxy: false,
        }),
        now - 1000,
        now - 1000,
        now - 1000,
      );
      insTombstone.run(
        'job-tomb-cookie',
        JSON.stringify({
          articleId: 'art-tomb-cookie',
          feedId: 'tomb-unreadable-cookie',
          useProxy: false,
        }),
        now - 1000,
        now - 1000,
        now - 1000,
      );
      insTombstone.run(
        'job-tomb-ok',
        JSON.stringify({
          articleId: 'art-tomb-ok',
          feedId: 'tomb-readable',
          useProxy: false,
        }),
        now - 1000,
        now - 1000,
        now - 1000,
      );

      process.env.APP_SECRET = secretB;

      expect(
        clearFailedArticleCrawlTombstonesForFeed('tomb-unreadable-pw', {
          now,
          force: true,
          db,
        }),
      ).toBe(0);
      expect(
        clearFailedArticleCrawlTombstonesForFeeds(
          ['tomb-unreadable-pw', 'tomb-unreadable-cookie', 'tomb-readable'],
          { now, force: true, db },
        ),
      ).toBe(1);

      const remainingIds = (
        db
          .prepare(
            `SELECT id FROM jobs
             WHERE id IN ('job-tomb-pw', 'job-tomb-cookie', 'job-tomb-ok')
             ORDER BY id ASC`,
          )
          .all() as Array<{ id: string }>
      ).map((row) => row.id);
      expect(remainingIds).toEqual(['job-tomb-cookie', 'job-tomb-pw']);
    } finally {
      if (originalAppSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalAppSecret;
    }
  });

  it('retains crawl and AI tombstones across 35-day pruneOperationalHistory, unblocks hidden saved stubs, preserves selector re-crawls and 60-day ranking readiness, and uses idx_jobs_prunable_completed', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { flushRankingRefreshQueue, markArticleForRankingRefresh } =
      await import('#lib/server/ranking-freshness.ts');
    const { POST: postAiConfig } =
      await import('../../../routes/api/ai/config/+server');
    const {
      sqlArticleCrawlUnsettled,
      sqlArticleNeedsEligibleCrawl,
      sqlArticlePendingAiEnrichment,
      sqlHasPermanentTruncationFailure,
    } = await import('./enrichment-sql');
    const { enqueueArticleCrawlBackfill, refillAiBackfillWave, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const dayMs = 24 * 60 * 60 * 1000;
    const baseNow = Date.now();
    const fortyFiveDaysAgo = baseNow - 45 * dayMs;
    const thirtyFiveDaysAgo = baseNow - 35 * dayMs;
    db.prepare('DELETE FROM provider_configs').run();
    jevMocks.isRankingProviderConfigured.mockReturnValue(false);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, remove_selector, use_proxy, created_at, updated_at)
       VALUES
         ('feed-tombstones', 'https://tombstones.example/rss', 'Tombstone Feed', 1, 1, '', '', 0, ?, ?),
         ('feed-selector-test', 'https://selector.example/rss', 'Selector Feed', 1, 1, '', '', 0, ?, ?)`,
    ).run(
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
    );

    // 1. Hidden saved stub bookmark (auto-hidden on open) crawls without deadlock,
    //    settles 404 failure tombstone, survives 35-day pruning, and enriches via refillAiBackfillWave.
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, fetched_at, created_at, updated_at
       ) VALUES (
         'art-hidden-saved-stub', 'feed-tombstones', 'https://tombstones.example/hidden-stub',
         'Hidden Saved Stub', 'Short saved link teaser.', '', 'empty',
         1, 1, 1, ?, ?, ?
       )`,
    ).run(thirtyFiveDaysAgo, thirtyFiveDaysAgo, thirtyFiveDaysAgo);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('hide-saved-stub', 'art-hidden-saved-stub', 'hide', ?, '{"auto":true}')`,
    ).run(thirtyFiveDaysAgo);

    // 2. Stale ready AI row that hit AiTruncationError (analysis_status stays 'ready', processed_at IS NULL)
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, fetched_at, created_at, updated_at
       ) VALUES (
         'art-stale-ready-trunc', 'feed-tombstones', 'https://tombstones.example/stale-trunc',
         'Long Upgraded Essay', 'Initial summary', '<p>Full crawled essay text exceeding model output token cap.</p>', 'crawled',
         0, 0, 0, ?, ?, ?
       )`,
    ).run(thirtyFiveDaysAgo, thirtyFiveDaysAgo, thirtyFiveDaysAgo);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-stale-ready', 'art-stale-ready-trunc', 'Preserved teaser summary', 'ready', '', NULL, ?)`,
    ).run(thirtyFiveDaysAgo - 5_000);

    // 3. Failed ai_process row with $.aiBackfillRecovery = 1
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, fetched_at, created_at, updated_at
       ) VALUES (
         'art-ai-recovery-capped', 'feed-tombstones', 'https://tombstones.example/ai-capped',
         'Capped AI Failure', 'Summary for capped AI retry.', '<p>Full RSS body text for capped AI retry.</p>', 'full',
         0, 0, 0, ?, ?, ?
       )`,
    ).run(thirtyFiveDaysAgo, thirtyFiveDaysAgo, thirtyFiveDaysAgo);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-ai-capped', 'art-ai-recovery-capped', 'failed', 'Upstream HTTP 500', ?, ?)`,
    ).run(thirtyFiveDaysAgo, thirtyFiveDaysAgo);

    // 4. Active unread and saved articles without article_ai_metadata (terminal non-skipped ai_process rows)
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, fetched_at, created_at, updated_at
       ) VALUES
         ('art-untracked-ai-done', 'feed-tombstones', 'https://tombstones.example/untracked-done',
          'Untracked AI Completed', 'Summary A', '<p>Full body A.</p>', 'full', 0, 0, 0, ?, ?, ?),
         ('art-untracked-ai-fail-saved', 'feed-tombstones', 'https://tombstones.example/untracked-fail',
          'Untracked Saved AI Failed', 'Summary B', '<p>Full body B.</p>', 'full', 1, 1, 0, ?, ?, ?)`,
    ).run(
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
    );

    // 5. 45-day-old unread failed 404 stub (within 60-day ranking window) + 45-day-old unread crawled story
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, fetched_at, created_at, updated_at
       ) VALUES
         ('art-45d-404-stub', 'feed-tombstones', 'https://tombstones.example/404-stub',
          '45d 404 Link Post', 'Short teaser for 404 post.', '<p>Short teaser for 404 post.</p>', 'summary',
          0, 0, 0, ?, ?, ?),
         ('art-45d-crawled', 'feed-selector-test', 'https://selector.example/45d-crawled',
          '45d Crawled Story', 'Teaser', '<p>Extracted Readability prose before selector edit.</p>', 'crawled',
          0, 0, 0, ?, ?, ?)`,
    ).run(
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES
         ('meta-45d-404', 'art-45d-404-stub', 'Ready summary', 'ready', ?, ?),
         ('meta-45d-crawled', 'art-45d-crawled', 'Ready summary', 'ready', ?, ?)`,
    ).run(
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
    );

    const crawlSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockRejectedValueOnce(
        new archiveMod.PublisherFetchError('HTTP 404 Not Found', {
          retryable: false,
          httpStatus: 404,
        }),
      );

    try {
      // Hidden saved stub is initially crawl-unsettled and crawled by enqueueArticleCrawlBackfill despite hidden = 1
      const readCrawlUnsettled = (articleId: string) =>
        db
          .prepare(
            `SELECT CASE WHEN ${sqlArticleCrawlUnsettled('a', 'f')} THEN 1 ELSE 0 END
             FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE a.id = ?`,
          )
          .pluck()
          .get(articleId) as number;

      expect(readCrawlUnsettled('art-hidden-saved-stub')).toBe(1);
      expect(
        enqueueArticleCrawlBackfill({ now: thirtyFiveDaysAgo, limit: 10 }),
      ).toBe(2); // art-hidden-saved-stub + art-45d-404-stub

      crawlSpy.mockRejectedValueOnce(
        new archiveMod.PublisherFetchError('HTTP 404 Not Found', {
          retryable: false,
          httpStatus: 404,
        }),
      );
      // Settle the initial 35-day-old crawls before enabling AI/ranking so post-prune backfill wave is tested cleanly
      await runDueJobs({ now: thirtyFiveDaysAgo + 100, maxJobs: 4 });
      const encKey = encrypt(
        JSON.stringify({ apiKey: 'sk-test-tombstone-key' }),
      );
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, enabled, api_key_encrypted, api_key_nonce, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)',
      ).run(
        'prov-tombstones',
        'openai',
        'gpt-4o-mini',
        'http://127.0.0.1:11434/v1',
        encKey.encrypted,
        encKey.nonce,
        thirtyFiveDaysAgo,
        thirtyFiveDaysAgo,
      );
      jevMocks.isRankingProviderConfigured.mockReturnValue(true);

      expect(readCrawlUnsettled('art-hidden-saved-stub')).toBe(0);
      expect(readCrawlUnsettled('art-45d-404-stub')).toBe(0);

      // Seed historical (>30d) Crawl & AI tombstones, PLUS older superseded duplicates and skipped rows
      const insJob = db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 3, ?, ?)`,
      );
      // Older duplicate + newer skipped crawl on art-hidden-saved-stub (newest non-skipped failed 404 crawl must win)
      insJob.run(
        'crawl-hidden-older-dup',
        'article_crawl',
        'failed',
        JSON.stringify({
          articleId: 'art-hidden-saved-stub',
          feedId: 'feed-tombstones',
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
        }),
        JSON.stringify({ permanent: true, httpStatus: 404 }),
        'Older 404',
        thirtyFiveDaysAgo - 1_000,
        thirtyFiveDaysAgo - 1_000,
      );
      insJob.run(
        'crawl-hidden-newer-skipped',
        'article_crawl',
        'completed',
        JSON.stringify({
          articleId: 'art-hidden-saved-stub',
          feedId: 'feed-tombstones',
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
        }),
        JSON.stringify({
          status: 'skipped',
          upgraded: false,
          reason: 'feed_inactive',
        }),
        '',
        thirtyFiveDaysAgo + 500,
        thirtyFiveDaysAgo + 500,
      );

      // Crawls for art-stale-ready-trunc and art-45d-crawled (with older superseded crawl on art-45d-crawled)
      insJob.run(
        'crawl-stale-ready-ok',
        'article_crawl',
        'completed',
        JSON.stringify({
          articleId: 'art-stale-ready-trunc',
          feedId: 'feed-tombstones',
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
        }),
        JSON.stringify({ status: 'upgraded', upgraded: true }),
        '',
        thirtyFiveDaysAgo - 2_000,
        thirtyFiveDaysAgo - 2_000,
      );
      insJob.run(
        'crawl-45d-older',
        'article_crawl',
        'completed',
        JSON.stringify({
          articleId: 'art-45d-crawled',
          feedId: 'feed-selector-test',
          cssSelector: '.old',
          removeSelector: '',
          useProxy: false,
        }),
        JSON.stringify({ status: 'upgraded', upgraded: true }),
        '',
        fortyFiveDaysAgo - 2_000,
        fortyFiveDaysAgo - 2_000,
      );
      insJob.run(
        'crawl-45d-newest',
        'article_crawl',
        'completed',
        JSON.stringify({
          articleId: 'art-45d-crawled',
          feedId: 'feed-selector-test',
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
        }),
        JSON.stringify({ status: 'upgraded', upgraded: true }),
        '',
        fortyFiveDaysAgo,
        fortyFiveDaysAgo,
      );

      // Stale ready truncation tombstones (older + newest)
      insJob.run(
        'ai-trunc-older',
        'ai_process',
        'failed',
        JSON.stringify({
          articleId: 'art-stale-ready-trunc',
          feedId: 'feed-tombstones',
        }),
        JSON.stringify({ permanent: true, truncation: true }),
        'AI output truncated (older)',
        thirtyFiveDaysAgo - 1_000,
        thirtyFiveDaysAgo - 1_000,
      );
      insJob.run(
        'ai-trunc-newest',
        'ai_process',
        'failed',
        JSON.stringify({
          articleId: 'art-stale-ready-trunc',
          feedId: 'feed-tombstones',
        }),
        JSON.stringify({ permanent: true, truncation: true }),
        'AI output truncated at max_tokens',
        thirtyFiveDaysAgo,
        thirtyFiveDaysAgo,
      );

      // Capped aiBackfillRecovery tombstones (older transient + newest aiBackfillRecovery=true)
      insJob.run(
        'ai-capped-older',
        'ai_process',
        'failed',
        JSON.stringify({
          articleId: 'art-ai-recovery-capped',
          feedId: 'feed-tombstones',
        }),
        '{}',
        'HTTP 500 initial',
        thirtyFiveDaysAgo - 2_000,
        thirtyFiveDaysAgo - 2_000,
      );
      insJob.run(
        'ai-capped-newest',
        'ai_process',
        'failed',
        JSON.stringify({
          articleId: 'art-ai-recovery-capped',
          feedId: 'feed-tombstones',
          aiBackfillRecovery: true,
        }),
        '{}',
        'HTTP 500 recovery exhausted',
        thirtyFiveDaysAgo,
        thirtyFiveDaysAgo,
      );

      // Untracked AI terminal tombstones (older + newest non-skipped + newer skipped)
      insJob.run(
        'ai-untracked-done-older',
        'ai_process',
        'failed',
        JSON.stringify({
          articleId: 'art-untracked-ai-done',
          feedId: 'feed-tombstones',
        }),
        '{}',
        'Earlier failure',
        thirtyFiveDaysAgo - 1_000,
        thirtyFiveDaysAgo - 1_000,
      );
      insJob.run(
        'ai-untracked-done-newest',
        'ai_process',
        'completed',
        JSON.stringify({
          articleId: 'art-untracked-ai-done',
          feedId: 'feed-tombstones',
        }),
        JSON.stringify({ skipped: false }),
        '',
        thirtyFiveDaysAgo,
        thirtyFiveDaysAgo,
      );
      insJob.run(
        'ai-untracked-done-skipped',
        'ai_process',
        'completed',
        JSON.stringify({
          articleId: 'art-untracked-ai-done',
          feedId: 'feed-tombstones',
        }),
        JSON.stringify({ skipped: true }),
        '',
        thirtyFiveDaysAgo + 500,
        thirtyFiveDaysAgo + 500,
      );
      insJob.run(
        'ai-untracked-fail-saved-newest',
        'ai_process',
        'failed',
        JSON.stringify({
          articleId: 'art-untracked-ai-fail-saved',
          feedId: 'feed-tombstones',
          aiBackfillRecovery: true,
        }),
        '{}',
        'Saved untracked failure',
        thirtyFiveDaysAgo,
        thirtyFiveDaysAgo,
      );

      // Capture EXPLAIN QUERY PLAN for DELETE FROM jobs during 35-day pruneOperationalHistory
      const origPrepare = db.prepare.bind(db);
      const deleteJobPlans: string[][] = [];
      let capturedDeleteJobsSql = '';
      const prepSpy = vi.spyOn(db, 'prepare').mockImplementation(((
        sql: string,
      ) => {
        if (
          !sql.trim().startsWith('EXPLAIN') &&
          sql.includes('DELETE FROM jobs') &&
          sql.includes('completed_at < ?')
        ) {
          capturedDeleteJobsSql = sql;
          const details = (
            origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(
              baseNow - 30 * dayMs,
            ) as Array<{ detail: string }>
          ).map((r) => r.detail);
          deleteJobPlans.push(details);
        }
        return origPrepare(sql);
      }) as typeof db.prepare);

      pruneOperationalHistory(baseNow);
      prepSpy.mockRestore();

      expect(capturedDeleteJobsSql).not.toBe('');
      expect(deleteJobPlans[0]).toBeDefined();
      expect(
        deleteJobPlans[0].some((d) =>
          d.includes('idx_jobs_prunable_completed'),
        ),
      ).toBe(true);
      const insertRecentFetchJob = db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
         VALUES (?, 'feed_fetch', 'completed', '{"feedId":"feed-tombstones"}', '{}', ?, ?)`,
      );
      for (let i = 0; i < 60; i++) {
        insertRecentFetchJob.run(
          `recent-fetch-stat-${i}`,
          baseNow - dayMs + i,
          baseNow - dayMs + i,
        );
      }
      db.exec('ANALYZE');
      const postAnalyzeDetails = (
        db
          .prepare(`EXPLAIN QUERY PLAN ${capturedDeleteJobsSql}`)
          .all(baseNow - 30 * dayMs) as Array<{ detail: string }>
      ).map((r) => r.detail);
      expect(
        postAnalyzeDetails.some((d) =>
          d.includes('idx_jobs_prunable_completed'),
        ),
      ).toBe(true);
      db.prepare("DELETE FROM jobs WHERE id LIKE 'recent-fetch-stat-%'").run();

      // At most 1 crawl tombstone and 1 AI tombstone per article; older duplicates and skipped rows pruned
      const crawlCounts = db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') AS article_id, COUNT(*) AS cnt
           FROM jobs WHERE type = 'article_crawl'
           GROUP BY article_id ORDER BY article_id`,
        )
        .all() as Array<{ article_id: string; cnt: number }>;
      expect(crawlCounts).toEqual([
        { article_id: 'art-45d-404-stub', cnt: 1 },
        { article_id: 'art-45d-crawled', cnt: 1 },
        { article_id: 'art-hidden-saved-stub', cnt: 1 },
        { article_id: 'art-stale-ready-trunc', cnt: 1 },
      ]);
      expect(
        db
          .prepare(
            "SELECT id FROM jobs WHERE type = 'ai_process' ORDER BY id ASC",
          )
          .pluck()
          .all(),
      ).toEqual([
        'ai-capped-newest',
        'ai-trunc-newest',
        'ai-untracked-done-newest',
        'ai-untracked-fail-saved-newest',
      ]);

      // Acceptance criterion 1: sqlArticleCrawlUnsettled stays 0 for hidden saved stub, 0 repeat crawls,
      // and refillAiBackfillWave queues pending AI work ONLY for art-hidden-saved-stub!
      expect(readCrawlUnsettled('art-hidden-saved-stub')).toBe(0);
      expect(readCrawlUnsettled('art-45d-404-stub')).toBe(0);
      expect(enqueueArticleCrawlBackfill({ now: baseNow, limit: 10 })).toBe(0);

      // Acceptance criterion 2: sqlHasPermanentTruncationFailure stays 1 on stale ready row
      const hasPermTrunc = db
        .prepare(
          `SELECT CASE WHEN ${sqlHasPermanentTruncationFailure('a', 'am')} THEN 1 ELSE 0 END
           FROM articles a LEFT JOIN article_ai_metadata am ON am.article_id = a.id
           WHERE a.id = 'art-stale-ready-trunc'`,
        )
        .pluck()
        .get() as number;
      expect(hasPermTrunc).toBe(1);

      // Untracked completed/failed articles stay settled in sqlArticlePendingAiEnrichment
      const readPendingAi = (articleId: string) =>
        db
          .prepare(
            `SELECT CASE WHEN ${sqlArticlePendingAiEnrichment('a')} THEN 1 ELSE 0 END
             FROM articles a WHERE a.id = ?`,
          )
          .pluck()
          .get(articleId) as number;
      expect(readPendingAi('art-untracked-ai-done')).toBe(0);
      expect(readPendingAi('art-untracked-ai-fail-saved')).toBe(0);

      // refillAiBackfillWave queues ONLY art-hidden-saved-stub (0 repeat jobs for trunc, capped recovery, or untracked)
      expect(refillAiBackfillWave({ now: baseNow })).toBe(1);
      const queuedAiForSavedStub = db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'ai_process' AND status = 'queued'`,
        )
        .pluck()
        .all();
      expect(queuedAiForSavedStub).toEqual(['art-hidden-saved-stub']);

      aiMocks.processArticle.mockImplementationOnce(async () => {
        db.prepare(
          `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
           VALUES ('meta-hidden-saved', 'art-hidden-saved-stub', 'Enriched saved stub summary', 'ready', ?, ?)`,
        ).run(baseNow + 10, baseNow + 10);
      });
      await runDueJobs({ now: baseNow + 10, maxJobs: 4 });
      expect(refillAiBackfillWave({ now: baseNow + 20 })).toBe(0);

      // Acceptance criterion 4: 45-day-old unread failed stub stays settled in ranking-freshness,
      // and feeds.css_selector edit re-crawls 45-day-old crawled article.
      markArticleForRankingRefresh('art-45d-404-stub', 1, baseNow + 30);
      expect(await flushRankingRefreshQueue(baseNow + 30)).toBe(1);
      expect(
        db
          .prepare(
            `SELECT COUNT(*) FROM jobs WHERE type = 'jev_process' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'art-45d-404-stub'`,
          )
          .pluck()
          .get(),
      ).toBe(1);

      db.prepare(
        `UPDATE feeds SET css_selector = '.article-prose' WHERE id = 'feed-selector-test'`,
      ).run();
      const crawledNeedsRecrawl = db
        .prepare(
          `SELECT CASE WHEN ${sqlArticleNeedsEligibleCrawl('a', 'f')} THEN 1 ELSE 0 END
           FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE a.id = 'art-45d-crawled'`,
        )
        .pluck()
        .get() as number;
      expect(crawledNeedsRecrawl).toBe(1);
      expect(
        enqueueArticleCrawlBackfill({ now: baseNow + 40, limit: 10 }),
      ).toBe(1);
      expect(
        db
          .prepare(
            `SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'article_crawl' AND status = 'queued'`,
          )
          .pluck()
          .all(),
      ).toEqual(['art-45d-crawled']);
      // Settle the selector re-crawl in the past so we can verify read/cleared tombstone deletion
      db.prepare(
        `UPDATE jobs SET status = 'completed', result = '{"status":"upgraded","upgraded":true}', completed_at = ?, created_at = ?
         WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-45d-crawled'`,
      ).run(thirtyFiveDaysAgo, thirtyFiveDaysAgo);

      // Constraint 4: Unsaved tombstones are deleted once the article becomes read or cleared and passes 30 days
      db.prepare(
        `UPDATE articles SET read = 1 WHERE id IN ('art-45d-404-stub', 'art-untracked-ai-done')`,
      ).run();
      db.prepare(
        `UPDATE articles SET cleared_at = ? WHERE id IN ('art-45d-crawled', 'art-stale-ready-trunc')`,
      ).run(thirtyFiveDaysAgo);

      pruneOperationalHistory(baseNow);

      expect(
        db
          .prepare(
            `SELECT type || ':' || json_extract(payload, '$.articleId') FROM jobs
             WHERE type IN ('article_crawl', 'ai_process')
               AND completed_at < ?
             ORDER BY type, json_extract(payload, '$.articleId')`,
          )
          .pluck()
          .all(baseNow - 30 * dayMs),
      ).toEqual([
        'ai_process:art-ai-recovery-capped', // unread -> retained
        'ai_process:art-untracked-ai-fail-saved', // saved = 1, cleared_at IS NULL -> retained
        'article_crawl:art-hidden-saved-stub', // saved = 1, cleared_at IS NULL -> retained
      ]);

      // Acceptance criterion 3: POST /api/ai/config retryFailed unblocks $.aiBackfillRecovery = 1 row
      const retryReq = new Request('http://localhost/api/ai/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          retryFailed: true,
        }),
      });
      const retryRes = await postAiConfig({
        request: retryReq,
        locals: { sessionId: 'sess-tombstone' },
      } as never);
      expect(retryRes.status).toBe(200);
      const retriedAiIds = db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'ai_process' AND status = 'queued' ORDER BY json_extract(payload, '$.articleId')`,
        )
        .pluck()
        .all();
      expect(retriedAiIds).toEqual([
        'art-ai-recovery-capped',
        'art-untracked-ai-fail-saved',
      ]);

      // Once art-ai-recovery-capped's retry settles or if an unsaved article becomes read, >30d tombstones prune cleanly
      db.prepare(
        `UPDATE jobs SET status = 'failed', completed_at = ?, created_at = ?
         WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-ai-recovery-capped'`,
      ).run(thirtyFiveDaysAgo, thirtyFiveDaysAgo);
      db.prepare(
        `UPDATE articles SET read = 1 WHERE id = 'art-ai-recovery-capped'`,
      ).run();
      pruneOperationalHistory(baseNow);
      expect(
        db
          .prepare(
            `SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-ai-recovery-capped'`,
          )
          .pluck()
          .get(),
      ).toBe(0);
    } finally {
      crawlSpy.mockRestore();
      jevMocks.isRankingProviderConfigured.mockReturnValue(true);
    }
  });

  it('runs 25 LLM calls only on unread items when enabling AI with 60 historical read archives and 25 unread items', async () => {
    const { refillAiBackfillWave, runDueJobs } = await import('./job-queue');
    const actualProcessor = await vi.importActual<
      typeof import('#lib/server/ai/processor.ts')
    >('#lib/server/ai/processor.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const db = getDb();
    const now = 1_800_000_000_000;
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;

    jevMocks.isRankingProviderConfigured.mockReturnValue(false);
    aiMocks.processArticle.mockImplementation((async (
      articleId?: string,
      opts?: { interactive?: boolean },
    ) => {
      await actualProcessor.processArticle(articleId ?? '', opts);
    }) as () => Promise<void>);

    const creds = encrypt(JSON.stringify({ apiKey: 'sk-archive-wave-key' }));
    db.prepare('DELETE FROM provider_configs').run();
    db.prepare(
      `INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
       VALUES ('cfg-arch-wave', 'openrouter', 'qwen/qwen3-32b', 'https://1.1.1.1/v1', ?, ?, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-hist-a', 'https://example.com/hist-a.xml', 'Hist A', 1, ?, ?),
              ('feed-hist-b', 'https://example.com/hist-b.xml', 'Hist B', 1, ?, ?)`,
    ).run(now, now, now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, published_at, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const insertCrawlJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES (?, 'article_crawl', 'completed', ?, ?, 1, 2, ?, ?)`,
    );

    db.transaction(() => {
      // 30 unbookmarked hide_on_open read archives
      for (let i = 0; i < 30; i += 1) {
        const id = `hist-hoo-${String(i).padStart(2, '0')}`;
        const feedId = i % 2 === 0 ? 'feed-hist-a' : 'feed-hist-b';
        const ts = now - thirtyDaysMs + i * 1_000;
        insertArticle.run(
          id,
          feedId,
          `https://example.com/${id}`,
          `Historical HOO ${i}`,
          'Archive summary',
          `<p>Historical hide-on-open article body ${i}.</p>`,
          'crawled',
          1,
          1,
          ts,
          ts,
          ts,
          ts,
        );
        insertInteraction.run(`open-${id}`, id, 'open', ts, '{}');
        insertInteraction.run(
          `hide-${id}`,
          id,
          'hide',
          ts,
          '{"auto":true,"reason":"hide_on_open"}',
        );
        insertCrawlJob.run(
          `crawl-${id}`,
          JSON.stringify({ articleId: id, feedId }),
          JSON.stringify({ upgraded: true, source: 'app_open' }),
          ts,
          ts,
        );
      }

      // 30 unbookmarked crawled visible read archives (including recent timestamps)
      for (let i = 0; i < 30; i += 1) {
        const id = `hist-read-${String(i).padStart(2, '0')}`;
        const feedId = i % 2 === 0 ? 'feed-hist-a' : 'feed-hist-b';
        const ts =
          i < 15 ? now - thirtyDaysMs + i * 1_000 : now - (i + 1) * 500;
        insertArticle.run(
          id,
          feedId,
          `https://example.com/${id}`,
          `Historical Read ${i}`,
          'Archive summary',
          `<p>Historical crawled read article body ${i}.</p>`,
          'crawled',
          1,
          0,
          ts,
          ts,
          ts,
          ts,
        );
        insertCrawlJob.run(
          `crawl-${id}`,
          JSON.stringify({ articleId: id, feedId }),
          JSON.stringify({ upgraded: true, source: 'app_open' }),
          ts,
          ts,
        );
      }

      // 25 unread visible articles
      for (let i = 0; i < 25; i += 1) {
        const id = `fresh-unread-${String(i).padStart(2, '0')}`;
        const feedId = i % 2 === 0 ? 'feed-hist-a' : 'feed-hist-b';
        const ts = now - 60_000 - i * 1_000;
        insertArticle.run(
          id,
          feedId,
          `https://example.com/${id}`,
          `Fresh Unread ${i}`,
          'Unread teaser',
          `<p>Fresh unread essay content number ${i} for AI enrichment.</p>`,
          'full',
          0,
          0,
          ts,
          ts,
          ts,
          ts,
        );
      }
    })();

    const llmPromptTitles: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('models.dev')) {
          return Response.json({
            openrouter: {
              name: 'OpenRouter',
              npm: '@openrouter/ai-sdk-provider',
              api: 'https://openrouter.ai/api/v1',
              env: ['OPENROUTER_API_KEY'],
              models: {
                'qwen/qwen3-32b': {
                  name: 'Qwen3 32B',
                  limit: { context: 32768 },
                  modalities: { input: ['text'], output: ['text'] },
                },
              },
            },
          });
        }
        const bodyObj = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const userMsg =
          bodyObj.messages?.find((m) => m.role === 'user')?.content ?? '';
        llmPromptTitles.push(userMsg);
        return Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  summary: 'Concise unread summary.',
                  topics: ['tech'],
                  entities: [],
                  contentType: 'news',
                  relevanceScore: 0.85,
                  noveltyScore: 0.75,
                  qualityScore: 0.8,
                  likelyUserInterest: 'high',
                  signals: ['specific_details'],
                  explanation: 'Direct unread analysis.',
                }),
              },
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 40,
            total_tokens: 140,
          },
        });
      }),
    );

    try {
      const wave1Queued = refillAiBackfillWave({ now });
      expect(wave1Queued).toBe(25);
      await runDueJobs({ now: now + 10, maxJobs: 40 });
      const wave2Queued = refillAiBackfillWave({ now: now + 20 });
      expect(wave2Queued).toBe(0);

      expect(llmPromptTitles).toHaveLength(25);
      for (const prompt of llmPromptTitles) {
        expect(prompt).toContain('Fresh Unread ');
        expect(prompt).not.toContain('Historical HOO ');
        expect(prompt).not.toContain('Historical Read ');
      }

      const readyIds = db
        .prepare(
          "SELECT article_id FROM article_ai_metadata WHERE analysis_status = 'ready' ORDER BY article_id",
        )
        .pluck()
        .all() as string[];
      expect(readyIds).toHaveLength(25);
      expect(readyIds.every((id) => id.startsWith('fresh-unread-'))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ranks all 25 unread and saved items ahead of recent stale post-upgrade read refreshes across feeds in Wave 1 and excludes stale read upgrades older than 7 days', async () => {
    const { enqueueAiBackfill } = await import('./job-queue');
    const { RECENT_AI_STALE_UPGRADE_WINDOW_MS } =
      await import('./enrichment-sql');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_810_000_000_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-tier-1', 'https://example.com/t1.xml', 'Tier 1', 1, ?, ?),
              ('feed-tier-2', 'https://example.com/t2.xml', 'Tier 2', 1, ?, ?),
              ('feed-tier-3', 'https://example.com/t3.xml', 'Tier 3', 1, ?, ?)`,
    ).run(now, now, now, now, now, now);

    const feeds = ['feed-tier-1', 'feed-tier-2', 'feed-tier-3'];
    const insArt = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'Summary', '<p>Readable body text</p>', ?, ?, ?, ?, ?, ?)`,
    );
    const insMeta = db.prepare(
      `INSERT INTO article_ai_metadata (
         id, article_id, summary, analysis_status, processed_at, created_at
       ) VALUES (?, ?, 'Prior summary', 'ready', NULL, ?)`,
    );
    const insCrawl = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES (?, 'article_crawl', 'completed', ?, ?, 1, 2, ?, ?)`,
    );

    db.transaction(() => {
      // 8 recent stale post-upgrade read items with NEWER fetched_at than all unread/saved items
      for (let i = 0; i < 8; i += 1) {
        const id = `recent-stale-read-${i}`;
        const feedId = feeds[i % feeds.length];
        const ts = now - i * 100;
        const isHoo = i % 2 === 1;
        insArt.run(
          id,
          feedId,
          `https://example.com/${id}`,
          `Recent Stale ${i}`,
          1,
          0,
          isHoo ? 1 : 0,
          ts,
          ts,
          ts,
        );
        insMeta.run(`meta-${id}`, id, ts);
        insCrawl.run(
          `crawl-${id}`,
          JSON.stringify({ articleId: id, feedId }),
          JSON.stringify({
            upgraded: true,
            source: isHoo ? 'app_open' : 'manual',
          }),
          ts,
          ts,
        );
        if (isHoo) {
          db.prepare(
            `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
             VALUES (?, ?, 'open', ?, '{}'),
                    (?, ?, 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
          ).run(`open-${id}`, id, ts, `hide-${id}`, id, ts);
        }
      }

      // 4 stale post-upgrade read items older than 7 days -> must be excluded
      const expiredTs = now - RECENT_AI_STALE_UPGRADE_WINDOW_MS - 60_000;
      for (let i = 0; i < 4; i += 1) {
        const id = `expired-stale-read-${i}`;
        const feedId = feeds[i % feeds.length];
        insArt.run(
          id,
          feedId,
          `https://example.com/${id}`,
          `Expired Stale ${i}`,
          1,
          0,
          0,
          expiredTs,
          expiredTs,
          expiredTs,
        );
        insMeta.run(`meta-${id}`, id, expiredTs);
        insCrawl.run(
          `crawl-${id}`,
          JSON.stringify({ articleId: id, feedId }),
          JSON.stringify({ upgraded: true, source: 'manual' }),
          expiredTs,
          expiredTs,
        );
      }

      // 20 fresh unread items + 5 saved read bookmarks with OLDER fetched_at than recent-stale-read-*
      for (let i = 0; i < 20; i += 1) {
        const id = `tier0-unread-${String(i).padStart(2, '0')}`;
        const feedId = feeds[i % feeds.length];
        const ts = now - 120_000 - i * 1_000;
        insArt.run(
          id,
          feedId,
          `https://example.com/${id}`,
          `Unread ${i}`,
          0,
          0,
          0,
          ts,
          ts,
          ts,
        );
      }
      for (let i = 0; i < 5; i += 1) {
        const id = `tier0-saved-${String(i).padStart(2, '0')}`;
        const feedId = feeds[i % feeds.length];
        const ts = now - 240_000 - i * 1_000;
        insArt.run(
          id,
          feedId,
          `https://example.com/${id}`,
          `Saved ${i}`,
          1,
          1,
          0,
          ts,
          ts,
          ts,
        );
      }
    })();

    // Wave 1 (limit 25): queues all 25 unread + saved items ahead of any read refreshes
    expect(enqueueAiBackfill({ now, limit: 25 })).toBe(25);
    const wave1Payloads = (
      db
        .prepare(
          "SELECT payload FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
        )
        .pluck()
        .all() as string[]
    ).map((raw) => JSON.parse(raw) as { articleId: string });
    const wave1Ids = wave1Payloads.map((p) => p.articleId);
    expect(wave1Ids).toHaveLength(25);
    expect(
      wave1Ids.every(
        (id) => id.startsWith('tier0-unread-') || id.startsWith('tier0-saved-'),
      ),
    ).toBe(true);

    // Settle Wave 1 jobs as completed ready rows, then run Wave 2
    db.transaction(() => {
      db.prepare(
        "UPDATE jobs SET status = 'completed', completed_at = ? WHERE type = 'ai_process' AND status = 'queued'",
      ).run(now + 10);
      for (const id of wave1Ids) {
        db.prepare(
          `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
           VALUES (?, ?, 'Done', 'ready', ?, ?)`,
        ).run(`done-${id}`, id, now + 10, now + 10);
      }
    })();

    // Wave 2 queues only the 8 recent stale read upgrades and excludes the 4 >7d stale read upgrades
    expect(enqueueAiBackfill({ now: now + 20, limit: 25 })).toBe(8);
    const wave2Payloads = (
      db
        .prepare(
          "SELECT payload FROM jobs WHERE type = 'ai_process' AND status = 'queued' ORDER BY json_extract(payload, '$.articleId')",
        )
        .pluck()
        .all() as string[]
    ).map(
      (raw) => JSON.parse(raw) as { articleId: string; interactive?: boolean },
    );
    expect(wave2Payloads.map((p) => p.articleId)).toEqual(
      Array.from({ length: 8 }, (_, i) => `recent-stale-read-${i}`),
    );
    for (const payload of wave2Payloads) {
      const idx = Number(payload.articleId.split('-').pop());
      if (idx % 2 === 1) {
        expect(payload.interactive).toBe(true);
      } else {
        expect(payload.interactive).toBeUndefined();
      }
    }
  });

  it('refillAiBackfillWave queues all 20 readable unread items in one wave despite 100 skipped image stubs and settles textless pending stubs once', async () => {
    const { refillAiBackfillWave } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_820_000_000_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-mixed-photo', 'https://example.com/photos.xml', 'Photo & Essay Feed', 1, ?, ?)`,
    ).run(now, now);

    const insArt = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at
       ) VALUES (?, 'feed-mixed-photo', ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`,
    );
    const insMeta = db.prepare(
      `INSERT INTO article_ai_metadata (
         id, article_id, summary, analysis_status, processed_at, created_at
       ) VALUES (?, ?, '', ?, ?, ?)`,
    );

    db.transaction(() => {
      // 100 newer skipped image-only stubs
      for (let i = 0; i < 100; i += 1) {
        const id = `img-skipped-${String(i).padStart(3, '0')}`;
        const ts = now - i * 100;
        insArt.run(
          id,
          `https://example.com/${id}`,
          `Photo ${i}`,
          '',
          `<figure><img src="https://cdn.example.com/${id}.jpg" alt="" /></figure>`,
          ts,
          ts,
          ts,
        );
        insMeta.run(`meta-${id}`, id, 'skipped', ts, ts);
      }

      // 10 newer textless stale 'ready' image stubs -> must also be filtered in SQL
      for (let i = 0; i < 10; i += 1) {
        const id = `img-ready-stale-${String(i).padStart(2, '0')}`;
        const ts = now - 20_000 - i * 100;
        insArt.run(
          id,
          `https://example.com/${id}`,
          `Photo Ready ${i}`,
          '   ',
          `<div><img src="https://cdn.example.com/${id}.png" /></div>`,
          ts,
          ts,
          ts,
        );
        insMeta.run(`meta-${id}`, id, 'ready', null, ts);
      }

      // 12 newer textless 'pending' stubs -> must be admitted once and settled to 'skipped'
      for (let i = 0; i < 12; i += 1) {
        const id = `img-pending-${String(i).padStart(2, '0')}`;
        const ts = now - 30_000 - i * 100;
        insArt.run(
          id,
          `https://example.com/${id}`,
          `Photo Pending ${i}`,
          '',
          `<p><img src="https://cdn.example.com/${id}.webp" /></p>`,
          ts,
          ts,
          ts,
        );
        insMeta.run(`meta-${id}`, id, 'pending', null, ts);
      }

      // 20 older readable unread essays behind all 122 image stubs
      for (let i = 0; i < 20; i += 1) {
        const id = `readable-essay-${String(i).padStart(2, '0')}`;
        const ts = now - 500_000 - i * 1_000;
        insArt.run(
          id,
          `https://example.com/${id}`,
          `Essay ${i}`,
          'Longform essay',
          `<article><p>Readable longform essay body ${i} discussing architecture.</p></article>`,
          ts,
          ts,
          ts,
        );
      }
    })();

    const queued = refillAiBackfillWave({ now });
    expect(queued).toBe(20);

    const queuedIds = (
      db
        .prepare(
          "SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'ai_process' AND status = 'queued' ORDER BY json_extract(payload, '$.articleId')",
        )
        .pluck()
        .all() as string[]
    ).sort();
    expect(queuedIds).toEqual(
      Array.from(
        { length: 20 },
        (_, i) => `readable-essay-${String(i).padStart(2, '0')}`,
      ),
    );

    // All 12 textless 'pending' stubs were settled to 'skipped'
    const pendingStubRemaining = db
      .prepare(
        "SELECT COUNT(*) FROM article_ai_metadata WHERE article_id LIKE 'img-pending-%' AND analysis_status != 'skipped'",
      )
      .pluck()
      .get() as number;
    expect(pendingStubRemaining).toBe(0);
  });

  it('avoids idx_articles_search_counts planner trap, evaluates strip_html only after cheap predicates pass, and keeps enrichment-sql.ts free of runtime imports', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { refillAiBackfillWave } = await import('./job-queue');
    const { stripHtml } = await import('#lib/server/normalization.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_830_000_000_000;

    // 1. enrichment-sql.ts must have zero runtime imports
    const enrichmentSqlSource = await fs.readFile(
      path.resolve(process.cwd(), 'src/lib/server/feed/enrichment-sql.ts'),
      'utf8',
    );
    const nonCommentLines = enrichmentSqlSource
      .split('\n')
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.length > 0 &&
          !line.startsWith('//') &&
          !line.startsWith('/*') &&
          !line.startsWith('*'),
      );
    const runtimeImportLines = nonCommentLines.filter(
      (line) =>
        (line.startsWith('import ') && !line.startsWith('import type ')) ||
        line.includes('require('),
    );
    expect(runtimeImportLines).toEqual([]);

    // 2. Seed ineligible rows that must short-circuit BEFORE strip_html + 2 eligible unread rows
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-guard-on', 'https://example.com/gon.xml', 'Guard On', 1, ?, ?),
              ('feed-guard-off', 'https://example.com/goff.xml', 'Guard Off', 0, ?, ?)`,
    ).run(now, now, now, now);

    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, read, saved, hidden, rejected, thumbs_down, cleared_at, fetched_at, created_at, updated_at
       ) VALUES
         ('guard-paused', 'feed-guard-off', 'https://example.com/gp', 'Paused', 'MARKER_PAUSED', '<p>MARKER_PAUSED</p>', 0, 0, 0, 0, 0, NULL, ?, ?, ?),
         ('guard-cleared', 'feed-guard-on', 'https://example.com/gc', 'Cleared', 'MARKER_CLEARED', '<p>MARKER_CLEARED</p>', 0, 0, 0, 0, 0, ?, ?, ?, ?),
         ('guard-disliked', 'feed-guard-on', 'https://example.com/gd', 'Disliked', 'MARKER_DISLIKED', '<p>MARKER_DISLIKED</p>', 0, 0, 0, 0, 1, NULL, ?, ?, ?),
         ('guard-rejected', 'feed-guard-on', 'https://example.com/gr', 'Rejected', 'MARKER_REJECTED', '<p>MARKER_REJECTED</p>', 0, 0, 0, 1, 0, NULL, ?, ?, ?),
         ('guard-hist-read', 'feed-guard-on', 'https://example.com/ghr', 'Hist Read', 'MARKER_HIST_READ', '<p>MARKER_HIST_READ</p>', 1, 0, 0, 0, 0, NULL, ?, ?, ?),
         ('guard-settled-ready', 'feed-guard-on', 'https://example.com/gsr', 'Settled Ready', 'MARKER_SETTLED_READY', '<p>MARKER_SETTLED_READY</p>', 0, 0, 0, 0, 0, NULL, ?, ?, ?),
         ('guard-unread-ok', 'feed-guard-on', 'https://example.com/gok', 'Unread OK', 'MARKER_UNREAD_OK', '<p>MARKER_UNREAD_OK</p>', 0, 0, 0, 0, 0, NULL, ?, ?, ?)`,
    ).run(
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-gsr', 'guard-settled-ready', 'Already ready', 'ready', ?, ?)`,
    ).run(now, now);

    const seenStripInputs: string[] = [];
    let capturedCandidateSql = '';
    let capturedCandidateArgs: unknown[] = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      if (sql.includes('priority_tier') && sql.includes('feed_rank')) {
        capturedCandidateSql = sql;
        const origAll = stmt.all.bind(stmt);
        stmt.all = ((...args: unknown[]) => {
          capturedCandidateArgs = args;
          return origAll(...args);
        }) as typeof stmt.all;
      }
      return stmt;
    }) as typeof db.prepare);

    db.function('strip_html', { deterministic: true }, (html: unknown) => {
      const text = typeof html === 'string' ? html : '';
      seenStripInputs.push(text);
      return stripHtml(text);
    });

    try {
      expect(refillAiBackfillWave({ now })).toBe(1);

      // SQL no longer invokes strip_html; JS hasArticleAnalysisText filters candidates outside the write lock.
      expect(seenStripInputs).toEqual([]);
      expect(
        db
          .prepare(
            `SELECT json_extract(payload, '$.articleId') AS article_id
             FROM jobs WHERE type = 'ai_process' AND status = 'queued'`,
          )
          .all(),
      ).toEqual([{ article_id: 'guard-unread-ok' }]);

      expect(capturedCandidateSql.length).toBeGreaterThan(0);
      db.exec('ANALYZE');
      const planRows = origPrepare(
        `EXPLAIN QUERY PLAN ${capturedCandidateSql}`,
      ).all(...capturedCandidateArgs) as Array<{ detail: string }>;
      const planDetails = planRows.map((r) => r.detail).join('\n');
      expect(planDetails).not.toContain('idx_articles_search_counts');
      expect(planDetails).toContain('idx_articles_ai_unread_backfill');
    } finally {
      prepareSpy.mockRestore();
      db.function('strip_html', { deterministic: true }, (html: unknown) =>
        typeof html === 'string' ? stripHtml(html) : '',
      );
    }
  });

  it('enforces failed and processing Retry-After floors and floor invalidation in enqueueFeedFetchBatch with indexed query plans', async () => {
    const { enqueueFeedFetchBatch } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const prefix = 'batch-retry-floor-';

    const insFeed = db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    );
    const insJob = db.prepare(
      `INSERT INTO jobs (
         id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at
       ) VALUES (?, 'feed_fetch', ?, ?, ?, ?, ?, 3, ?, ?, ?)`,
    );

    const feedIds = [
      `${prefix}fresh-failed`,
      `${prefix}fresh-ignored`,
      `${prefix}fresh-clean`,
      `${prefix}queued-forced`,
      `${prefix}queued-unforced`,
      `${prefix}processing-followup`,
      `${prefix}processing-expired`,
      `${prefix}supersede`,
    ];
    for (const id of feedIds) {
      insFeed.run(id, `https://${id}.example/rss`, id, now, now);
    }

    const failedFloorFresh = now + 180_000;
    const failedFloorQueuedForced = now + 240_000;
    const queuedExistingFloor = now + 120_000;
    const failedFloorQueuedUnforced = now + 300_000;
    const failedFloorProc = now + 200_000;
    const processingFloor = now + 360_000;
    const failedFloorSupersede = now + 420_000;

    // 1. Fresh insert with unexpired failed retryAt (plus lower failed retryAt)
    insJob.run(
      `${prefix}job-failed-fresh-lo`,
      'failed',
      JSON.stringify({ feedId: `${prefix}fresh-failed` }),
      JSON.stringify({ retryAt: now + 60_000 }),
      'HTTP 429',
      1,
      now - 20_000,
      now - 10_000,
      now - 30_000,
    );
    insJob.run(
      `${prefix}job-failed-fresh-hi`,
      'failed',
      JSON.stringify({ feedId: `${prefix}fresh-failed` }),
      JSON.stringify({ retryAt: failedFloorFresh }),
      'HTTP 429',
      1,
      now - 10_000,
      now - 5_000,
      now - 20_000,
    );

    // 2. Fresh insert with failed rows that MUST be ignored (permanent, superseded, expired)
    insJob.run(
      `${prefix}job-failed-permanent`,
      'failed',
      JSON.stringify({ feedId: `${prefix}fresh-ignored` }),
      JSON.stringify({ permanent: 1, retryAt: now + 900_000 }),
      'HTTP 410',
      1,
      now - 10_000,
      now - 5_000,
      now - 20_000,
    );
    insJob.run(
      `${prefix}job-failed-superseded`,
      'failed',
      JSON.stringify({ feedId: `${prefix}fresh-ignored` }),
      JSON.stringify({ reason: 'superseded', retryAt: now + 900_000 }),
      'HTTP 429',
      1,
      now - 10_000,
      now - 5_000,
      now - 20_000,
    );
    insJob.run(
      `${prefix}job-failed-expired`,
      'failed',
      JSON.stringify({ feedId: `${prefix}fresh-ignored` }),
      JSON.stringify({ retryAt: now }),
      'HTTP 429',
      1,
      now - 10_000,
      now - 5_000,
      now - 20_000,
    );

    // 3. Existing queued job updated by forced batch enqueue (merges queued retryAt & failed floor)
    insJob.run(
      `${prefix}job-failed-qf`,
      'failed',
      JSON.stringify({ feedId: `${prefix}queued-forced` }),
      JSON.stringify({ retryAt: failedFloorQueuedForced }),
      'HTTP 429',
      1,
      now - 10_000,
      now - 5_000,
      now - 20_000,
    );
    insJob.run(
      `${prefix}job-queued-qf`,
      'queued',
      JSON.stringify({ feedId: `${prefix}queued-forced` }),
      JSON.stringify({ retryAt: queuedExistingFloor }),
      'prior error',
      2,
      queuedExistingFloor,
      null,
      now - 10_000,
    );

    // 4. Existing queued job touched by unforced batch enqueue (raises schedule to failed floor, preserves attempts/error)
    insJob.run(
      `${prefix}job-failed-qu`,
      'failed',
      JSON.stringify({ feedId: `${prefix}queued-unforced` }),
      JSON.stringify({ retryAt: failedFloorQueuedUnforced }),
      'HTTP 429',
      1,
      now - 10_000,
      now - 5_000,
      now - 20_000,
    );
    insJob.run(
      `${prefix}job-queued-qu`,
      'queued',
      JSON.stringify({ feedId: `${prefix}queued-unforced` }),
      '{}',
      'keep-this-error',
      2,
      now + 10_000,
      null,
      now - 10_000,
    );

    // 5. Follow-up insert behind unforced processing job with unexpired retryAt > failed floor
    insJob.run(
      `${prefix}job-failed-proc`,
      'failed',
      JSON.stringify({ feedId: `${prefix}processing-followup` }),
      JSON.stringify({ retryAt: failedFloorProc }),
      'HTTP 429',
      1,
      now - 10_000,
      now - 5_000,
      now - 20_000,
    );
    insJob.run(
      `${prefix}job-proc-active`,
      'processing',
      JSON.stringify({ feedId: `${prefix}processing-followup` }),
      JSON.stringify({ retryAt: processingFloor }),
      '',
      1,
      now - 5_000,
      null,
      now - 10_000,
    );

    // 6. Follow-up insert behind processing job with EXPIRED retryAt (should schedule at now with {})
    insJob.run(
      `${prefix}job-proc-expired`,
      'processing',
      JSON.stringify({ feedId: `${prefix}processing-expired` }),
      JSON.stringify({ retryAt: now - 1_000 }),
      '',
      1,
      now - 5_000,
      null,
      now - 10_000,
    );

    // 7. Supersede target with failed floor + queued floor + processing floor
    insJob.run(
      `${prefix}job-failed-sup`,
      'failed',
      JSON.stringify({ feedId: `${prefix}supersede` }),
      JSON.stringify({ retryAt: failedFloorSupersede }),
      'HTTP 429',
      1,
      now - 10_000,
      now - 5_000,
      now - 20_000,
    );
    insJob.run(
      `${prefix}job-queued-sup`,
      'queued',
      JSON.stringify({ feedId: `${prefix}supersede` }),
      JSON.stringify({ retryAt: failedFloorSupersede }),
      'HTTP 429',
      2,
      failedFloorSupersede,
      null,
      now - 5_000,
    );

    // Run unforced batch on queued-unforced + fresh-failed + fresh-ignored + fresh-clean
    enqueueFeedFetchBatch(
      [
        `${prefix}fresh-failed`,
        `${prefix}fresh-ignored`,
        `${prefix}fresh-clean`,
        `${prefix}queued-unforced`,
      ],
      { now, db },
    );

    // Run forced batch on queued-forced + processing-followup + processing-expired
    enqueueFeedFetchBatch(
      [
        `${prefix}queued-forced`,
        `${prefix}processing-followup`,
        `${prefix}processing-expired`,
      ],
      { force: true, resetAttempts: true, now, db },
    );

    const readQueuedForFeed = (feedId: string) =>
      db
        .prepare(
          `SELECT id, attempts, error_message, scheduled_at, payload, result
           FROM jobs
           WHERE type = 'feed_fetch'
             AND status = 'queued'
             AND json_extract(payload, '$.feedId') = ?`,
        )
        .get(feedId) as
        | {
            id: string;
            attempts: number;
            error_message: string;
            scheduled_at: number | null;
            payload: string;
            result: string;
          }
        | undefined;

    // Assert fresh-failed preserved failedFloorFresh
    const freshFailed = readQueuedForFeed(`${prefix}fresh-failed`);
    expect(freshFailed?.scheduled_at).toBe(failedFloorFresh);
    expect(JSON.parse(freshFailed?.result ?? '{}')).toEqual({
      retryAt: failedFloorFresh,
    });

    // Assert fresh-ignored & fresh-clean scheduled at now with '{}'
    const freshIgnored = readQueuedForFeed(`${prefix}fresh-ignored`);
    expect(freshIgnored?.scheduled_at).toBe(now);
    expect(freshIgnored?.result).toBe('{}');

    const freshClean = readQueuedForFeed(`${prefix}fresh-clean`);
    expect(freshClean?.scheduled_at).toBe(now);
    expect(freshClean?.result).toBe('{}');

    // Assert queued-unforced raised scheduled_at & set result.retryAt while preserving attempts & error_message
    const queuedUnforced = readQueuedForFeed(`${prefix}queued-unforced`);
    expect(queuedUnforced?.id).toBe(`${prefix}job-queued-qu`);
    expect(queuedUnforced?.scheduled_at).toBe(failedFloorQueuedUnforced);
    expect(JSON.parse(queuedUnforced?.result ?? '{}')).toEqual({
      retryAt: failedFloorQueuedUnforced,
    });
    expect(queuedUnforced?.attempts).toBe(2);
    expect(queuedUnforced?.error_message).toBe('keep-this-error');

    // Assert queued-forced merged queued retryAt and higher failed floor, reset attempts & cleared error
    const queuedForced = readQueuedForFeed(`${prefix}queued-forced`);
    expect(queuedForced?.id).toBe(`${prefix}job-queued-qf`);
    expect(queuedForced?.scheduled_at).toBe(failedFloorQueuedForced);
    expect(JSON.parse(queuedForced?.result ?? '{}')).toEqual({
      retryAt: failedFloorQueuedForced,
    });
    expect(queuedForced?.attempts).toBe(0);
    expect(queuedForced?.error_message).toBe('');
    expect(JSON.parse(queuedForced?.payload ?? '{}')).toMatchObject({
      feedId: `${prefix}queued-forced`,
      force: true,
    });

    // Assert processing-followup merged failed and processing retryAt floors
    const procFollowUp = readQueuedForFeed(`${prefix}processing-followup`);
    expect(procFollowUp?.scheduled_at).toBe(processingFloor);
    expect(JSON.parse(procFollowUp?.result ?? '{}')).toEqual({
      retryAt: processingFloor,
    });
    expect(JSON.parse(procFollowUp?.payload ?? '{}')).toMatchObject({
      feedId: `${prefix}processing-followup`,
      force: true,
    });

    // Assert processing-expired ignored expired processing retryAt
    const procExpired = readQueuedForFeed(`${prefix}processing-expired`);
    expect(procExpired?.scheduled_at).toBe(now);
    expect(procExpired?.result).toBe('{}');

    // Now test supersedeProcessing: true invalidates failed floor and clears queued floor
    enqueueFeedFetchBatch([`${prefix}supersede`], {
      force: true,
      supersedeProcessing: true,
      now,
      db,
    });

    const supersededFailed = db
      .prepare('SELECT result FROM jobs WHERE id = ?')
      .get(`${prefix}job-failed-sup`) as { result: string };
    expect(JSON.parse(supersededFailed.result)).toMatchObject({
      reason: 'superseded',
      retryAt: failedFloorSupersede,
    });

    const supersededQueued = readQueuedForFeed(`${prefix}supersede`);
    expect(supersededQueued?.scheduled_at).toBe(now);
    expect(JSON.parse(supersededQueued?.result ?? '{}')).toEqual({});
    expect(supersededQueued?.attempts).toBe(0);
    expect(JSON.parse(supersededQueued?.payload ?? '{}')).toMatchObject({
      feedId: `${prefix}supersede`,
      force: true,
      supersedeProcessing: true,
    });

    // Verify EXPLAIN QUERY PLAN after ANALYZE on a populated jobs table for both non-superseding and superseding paths
    db.transaction(() => {
      for (let i = 0; i < 200; i++) {
        insJob.run(
          `${prefix}filler-${i}`,
          i % 2 === 0 ? 'completed' : 'failed',
          JSON.stringify({ feedId: `${prefix}filler-feed-${i % 40}` }),
          '{}',
          '',
          1,
          now - 60_000,
          now - 30_000,
          now - 90_000,
        );
      }
    })();
    db.exec('ANALYZE');
    const capturedPlans: Array<{ sql: string; details: string[] }> = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      const trimmed = sql.trim();
      const canExplain = /^(SELECT|UPDATE|DELETE)\b/i.test(trimmed);
      const recordPlan = (args: unknown[]) => {
        if (!canExplain) return;
        const planRows = origPrepare(`EXPLAIN QUERY PLAN ${trimmed}`).all(
          ...args,
        ) as Array<{ detail: string }>;
        capturedPlans.push({
          sql: trimmed,
          details: planRows.map((r) => r.detail),
        });
      };
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (
            typeof val === 'function' &&
            (prop === 'run' || prop === 'get' || prop === 'all')
          ) {
            return (...args: unknown[]) => {
              recordPlan(args);
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    try {
      enqueueFeedFetchBatch([`${prefix}fresh-failed`, `${prefix}fresh-clean`], {
        force: true,
        now,
        db,
      });
      enqueueFeedFetchBatch([`${prefix}supersede`], {
        force: true,
        supersedeProcessing: true,
        now,
        db,
      });
    } finally {
      prepareSpy.mockRestore();
    }

    expect(capturedPlans.length).toBeGreaterThanOrEqual(4);
    for (const plan of capturedPlans) {
      for (const detail of plan.details) {
        expect(detail, `Unexpected SCAN jobs in:\n${plan.sql}`).not.toMatch(
          /\bSCAN (?:jobs|j)\b/,
        );
      }
    }
    expect(
      capturedPlans.some(
        (p) =>
          p.sql.includes("j.status = 'failed'") &&
          p.details.some((d) => d.includes('idx_jobs_feed_latest')),
      ),
    ).toBe(true);
    expect(
      capturedPlans.some(
        (p) =>
          p.sql.includes('UPDATE jobs') &&
          p.sql.includes("'superseded'") &&
          p.details.some((d) => d.includes('idx_jobs_feed_latest')),
      ),
    ).toBe(true);
  });

  it('detaches a hung ai_process job past its lease so runDueJobs, pollFeeds, webhook runDueJobs, poller rescheduling, and late rejections stay healthy', async () => {
    const {
      AI_PROCESS_LEASE_MS,
      WEBHOOK_DELIVER_JOB_TYPE,
      enqueueAiProcess,
      getJob,
      runDueJobs,
      setFeedFetchSettledHandler,
    } = await import('./job-queue');
    const { pollFeeds, startPolling, stopPolling } =
      await import('#lib/server/poller.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    vi.useFakeTimers();
    const baseNow = Date.UTC(2026, 5, 1, 12, 0, 0);
    vi.setSystemTime(baseNow);

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    let rejectHungAi!: (reason?: unknown) => void;
    const hungAiPromise = new Promise<void>((_resolve, reject) => {
      rejectHungAi = reject;
    });

    const settledCalls: number[] = [];

    try {
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, last_fetch_at, created_at, updated_at)
         VALUES ('feed-hung-recovery', 'https://hung-recovery.example/rss', 'Hung Recovery Feed', 1, ?, ?, ?)`,
      ).run(baseNow, baseNow, baseNow);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, published_at, fetched_at, created_at, updated_at)
         VALUES ('art-hung-ai', 'feed-hung-recovery', 'https://hung-recovery.example/a1', 'Hung AI Article', 'Long enough body text for AI processing.', '<p>Long enough body text for AI processing.</p>', 'feed', ?, ?, ?, ?)`,
      ).run(baseNow, baseNow, baseNow, baseNow);

      const hungJob = enqueueAiProcess('art-hung-ai', {
        feedId: 'feed-hung-recovery',
        now: baseNow,
      })!;
      expect(hungJob).toBeTruthy();

      aiMocks.processArticle
        .mockImplementationOnce(async () => {
          await hungAiPromise;
        })
        .mockResolvedValue(undefined);

      // Start polling before launching the hung job so startup reclaim does not
      // prematurely reclaim the in-flight attempt before AI_PROCESS_LEASE_MS.
      startPolling();

      const initialRun = runDueJobs({ maxJobs: 4 });
      await vi.advanceTimersByTimeAsync(0);

      // Trigger multiple overlapping pollFeeds calls plus a webhook runDueJobs call
      // while the hung AI job is still wedged.
      const poll1 = pollFeeds();
      const poll2 = pollFeeds();
      const webhookRun = runDueJobs({
        maxJobs: 4,
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });

      // Advance past AI_PROCESS_LEASE_MS without resolving hungAiPromise.
      await vi.advanceTimersByTimeAsync(AI_PROCESS_LEASE_MS + 1_000);

      const [initialResult, poll1Result, poll2Result, webhookResult] =
        await Promise.all([initialRun, poll1, poll2, webhookRun]);

      expect(initialResult).toBeDefined();
      expect(poll1Result.worker).toBeDefined();
      expect(poll2Result.worker).toBeDefined();
      expect(webhookResult).toBeDefined();
      expect(getJob(hungJob.id)?.status).toBe('queued');

      // Verify activePollCycles returned to zero and setFeedFetchSettledHandler resumes rescheduling:
      // calling pollFeeds again should settle cleanly and trigger the settled handler.
      setFeedFetchSettledHandler(() => {
        settledCalls.push(Date.now());
      });
      await runDueJobs({ maxJobs: 2 });
      expect(settledCalls.length).toBeGreaterThanOrEqual(1);

      // Also verify poller's own setFeedFetchSettledHandler reschedules after recovery.
      stopPolling();
      startPolling();
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      // Reject the detached hung promise AFTER runDueJobs has already resolved.
      rejectHungAi(new Error('late detached timeout'));
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();

      expect(unhandledRejections).toEqual([]);

      // Subsequent runDueJobs calls succeed and can process the requeued AI job once due.
      const recoveredRow = getJob(hungJob.id);
      expect(recoveredRow?.status).toBe('queued');
      const retryDueAt = (recoveredRow?.scheduledAt ?? Date.now()) + 1_000;
      vi.setSystemTime(retryDueAt);
      const followUpRun = await runDueJobs({ maxJobs: 4 });
      expect(followUpRun.completed).toBeGreaterThanOrEqual(1);
      expect(getJob(hungJob.id)?.status).toBe('completed');
    } finally {
      stopPolling();
      setFeedFetchSettledHandler(null);
      process.off('unhandledRejection', onUnhandledRejection);
      vi.useRealTimers();
    }
  });

  it('wakes a parked worker via the lease timer for a single hung job without an external wakeActiveWorker call', async () => {
    const { AI_PROCESS_LEASE_MS, enqueueAiProcess, getJob, runDueJobs } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    vi.useFakeTimers();
    const baseNow = Date.UTC(2026, 5, 2, 12, 0, 0);
    vi.setSystemTime(baseNow);

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    let rejectHung!: (reason?: unknown) => void;
    const hungPromise = new Promise<void>((_resolve, reject) => {
      rejectHung = reject;
    });

    try {
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('feed-single-hung', 'https://single-hung.example/rss', 'Single Hung Feed', 1, ?, ?)`,
      ).run(baseNow, baseNow);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, published_at, fetched_at, created_at, updated_at)
         VALUES ('art-single-hung', 'feed-single-hung', 'https://single-hung.example/a1', 'Single Hung Article', 'Body text for single hung AI job.', '<p>Body text for single hung AI job.</p>', 'feed', ?, ?, ?, ?)`,
      ).run(baseNow, baseNow, baseNow, baseNow);

      const job = enqueueAiProcess('art-single-hung', {
        feedId: 'feed-single-hung',
        now: baseNow,
      })!;

      aiMocks.processArticle.mockImplementationOnce(async () => {
        await hungPromise;
      });

      const runPromise = runDueJobs({ maxJobs: 4 });
      await vi.advanceTimersByTimeAsync(0);

      // No other active tasks and no external wakeActiveWorker call; advancing past
      // AI_PROCESS_LEASE_MS must trigger the parked lease timer, recover the job, detach
      // the promise, and exit runDueJobs cleanly.
      await vi.advanceTimersByTimeAsync(AI_PROCESS_LEASE_MS + 100);
      const result = await runPromise;

      expect(result.recovered.jobsRequeued).toBe(1);
      expect(getJob(job.id)?.status).toBe('queued');

      rejectHung(new Error('late rejection after single-job lease recovery'));
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      vi.useRealTimers();
    }
  });

  it('extends jevBudget on wakeActiveWorker so a 5th queued jev_process job completes after DEFAULT_JEV_JOBS_PER_RUN', async () => {
    const {
      DEFAULT_JEV_JOBS_PER_RUN,
      enqueueAiProcess,
      enqueueJevProcess,
      getJob,
      runDueJobs,
      wakeActiveWorker,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-jev-budget', 'https://jev-budget.example/rss', 'Jev Budget Feed', 1, ?, ?)`,
    ).run(now, now);

    // Insert 1 AI article (already Jev-scored) to keep the worker active while 5 Jev jobs run.
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, jev_score, published_at, fetched_at, created_at, updated_at)
       VALUES ('art-jev-holder', 'feed-jev-budget', 'https://jev-budget.example/holder', 'Holder', 'Holder body text', '<p>Holder body text</p>', 'feed', 0.5, ?, ?, ?, ?)`,
    ).run(now, now, now, now);

    const jevJobIds: string[] = [];
    for (let i = 1; i <= DEFAULT_JEV_JOBS_PER_RUN + 1; i++) {
      const articleId = `art-jev-budget-${i}`;
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, jev_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-jev-budget', ?, ?, 'Jev article body', '<p>Jev article body</p>', 'feed', NULL, ?, ?, ?, ?)`,
      ).run(
        articleId,
        `https://jev-budget.example/a${i}`,
        `Jev Article ${i}`,
        now - i * 1_000,
        now,
        now,
        now,
      );
      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES (?, ?, 'Ready for Jev', 'ready', ?, ?)`,
      ).run(`meta-jev-budget-${i}`, articleId, now, now);
      if (i <= DEFAULT_JEV_JOBS_PER_RUN) {
        const jevJob = enqueueJevProcess(articleId, {
          feedId: 'feed-jev-budget',
          now,
        })!;
        jevJobIds.push(jevJob.id);
      }
    }

    enqueueAiProcess('art-jev-holder', {
      feedId: 'feed-jev-budget',
      now,
    });

    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    aiMocks.processArticle.mockImplementationOnce(async () => {
      await holderGate;
    });

    const processedJevArticles: string[] = [];
    let wokeOnce = false;
    let fifthJobId = '';
    jevMocks.processJevArticle.mockImplementation(
      async (...args: unknown[]) => {
        const articleId = String(args[0] ?? '');
        processedJevArticles.push(articleId);
        db.prepare('UPDATE articles SET jev_score = 0.75 WHERE id = ?').run(
          articleId,
        );
        if (processedJevArticles.length === DEFAULT_JEV_JOBS_PER_RUN) {
          setTimeout(() => {
            if (wokeOnce) return;
            wokeOnce = true;
            const fifthJob = enqueueJevProcess(
              `art-jev-budget-${DEFAULT_JEV_JOBS_PER_RUN + 1}`,
              { feedId: 'feed-jev-budget', now },
            )!;
            fifthJobId = fifthJob.id;
            // Before waking, the 5th job must remain queued because jevBudget (4) is exhausted.
            expect(getJob(fifthJobId)?.status).toBe('queued');
            expect(wakeActiveWorker({ maxJobs: 16 })).toBe(true);
          }, 10);
        } else if (
          processedJevArticles.length ===
          DEFAULT_JEV_JOBS_PER_RUN + 1
        ) {
          releaseHolder();
        }
      },
    );

    const runPromise = runDueJobs({
      now,
      maxJobs: 16,
    });

    await runPromise;

    expect(wokeOnce).toBe(true);
    expect(fifthJobId).toBeTruthy();
    expect(processedJevArticles).toHaveLength(DEFAULT_JEV_JOBS_PER_RUN + 1);
    for (const jobId of [...jevJobIds, fifthJobId]) {
      expect(getJob(jobId)?.status).toBe('completed');
    }
  });

  it('filters ineligible read unsaved articles in enqueueAiRetryBatch while preserving interactive: true for interactive read retries', async () => {
    const { enqueueAiRetryBatch } = await import('./job-queue');
    const { RECENT_AI_STALE_UPGRADE_WINDOW_MS } =
      await import('./enrichment-sql');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const staleOldTs = now - RECENT_AI_STALE_UPGRADE_WINDOW_MS - 60_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-retry-read', 'https://retry-read.example/rss', 'Retry Read Feed', 1, ?, ?)`,
    ).run(now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, hidden, published_at, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-retry-read', ?, ?, 'Summary', '<p>Body text</p>', ?, ?, 0, ?, ?, ?, ?)`,
    );
    const insertMeta = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    // 1. Read unsaved failed without interactive -> ineligible.
    insertArticle.run(
      'art-jq-read-ineligible',
      'https://retry-read.example/1',
      'Read Ineligible',
      1,
      0,
      now,
      now,
      now,
      now,
    );
    insertMeta.run(
      'meta-jq-read-ineligible',
      'art-jq-read-ineligible',
      '',
      'failed',
      'HTTP 503',
      now,
      now,
    );

    // 2. Read unsaved stale >7-day ready without interactive -> ineligible.
    insertArticle.run(
      'art-jq-read-stale-ready',
      'https://retry-read.example/2',
      'Read Stale Ready',
      1,
      0,
      staleOldTs,
      staleOldTs,
      staleOldTs,
      staleOldTs,
    );
    insertMeta.run(
      'meta-jq-read-stale-ready',
      'art-jq-read-stale-ready',
      'Ready summary',
      'ready',
      '',
      null,
      staleOldTs,
    );

    // 3. Read unsaved with interactive: true -> eligible and preserves interactive: true.
    insertArticle.run(
      'art-jq-read-interactive',
      'https://retry-read.example/3',
      'Read Interactive',
      1,
      0,
      now,
      now,
      now,
      now,
    );
    insertMeta.run(
      'meta-jq-read-interactive',
      'art-jq-read-interactive',
      '',
      'failed',
      'HTTP 503',
      now,
      now,
    );

    // 4. Read saved -> eligible without interactive: true.
    insertArticle.run(
      'art-jq-read-saved',
      'https://retry-read.example/4',
      'Read Saved',
      1,
      1,
      now,
      now,
      now,
      now,
    );

    // 5. Unread unsaved -> eligible without interactive: true.
    insertArticle.run(
      'art-jq-unread',
      'https://retry-read.example/5',
      'Unread',
      0,
      0,
      now,
      now,
      now,
      now,
    );

    const queuedIds = enqueueAiRetryBatch(
      [
        {
          articleId: 'art-jq-read-ineligible',
          feedId: 'feed-retry-read',
          manual: true,
        },
        {
          articleId: 'art-jq-read-stale-ready',
          feedId: 'feed-retry-read',
          manual: true,
        },
        {
          articleId: 'art-jq-read-interactive',
          feedId: 'feed-retry-read',
          interactive: true,
          manual: true,
        },
        {
          articleId: 'art-jq-read-saved',
          feedId: 'feed-retry-read',
          interactive: true,
          manual: true,
        },
        {
          articleId: 'art-jq-unread',
          feedId: 'feed-retry-read',
          interactive: true,
          manual: true,
        },
        {
          articleId: 'art-jq-synthetic-unseeded',
          feedId: 'feed-retry-read',
          interactive: true,
        },
      ],
      { now, limit: 25, db },
    );

    expect(queuedIds).toEqual([
      'art-jq-read-interactive',
      'art-jq-read-saved',
      'art-jq-unread',
      'art-jq-synthetic-unseeded',
    ]);

    const payloadByArticleId = new Map(
      (
        db
          .prepare(
            "SELECT payload FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
          )
          .all() as Array<{ payload: string }>
      ).map((row) => {
        const parsed = JSON.parse(row.payload) as {
          articleId: string;
          interactive?: boolean;
        };
        return [parsed.articleId, parsed] as const;
      }),
    );

    expect(payloadByArticleId.get('art-jq-read-interactive')?.interactive).toBe(
      true,
    );
    expect(
      payloadByArticleId.get('art-jq-read-saved')?.interactive,
    ).toBeUndefined();
    expect(
      payloadByArticleId.get('art-jq-unread')?.interactive,
    ).toBeUndefined();
    expect(
      payloadByArticleId.get('art-jq-synthetic-unseeded')?.interactive,
    ).toBe(true);
  });

  it('guards queueFallbackScoringAfterTerminalCrawl against terminally failed ready refreshes and permanent truncation failures', async () => {
    const { queueFallbackScoringAfterTerminalCrawl } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { hashPromptEquivalenceInput } =
      await import('#lib/server/ai/prompts.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, title, url, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-fallback-guards',
      'Fallback Guards Feed',
      'https://fallback-guards.example/rss',
      now,
      now,
    );

    // 1. Ready row with terminal refresh failure (processed_at NULL, non-empty analysis_error,
    //    matching failed ai_process job).
    const termTitle = 'Terminally Failed Ready Refresh';
    const termSummary = 'Readable summary for terminal refresh failure.';
    const termContent = '<p>Readable body for terminal refresh failure.</p>';
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, published_at, fetched_at, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'art-ready-term-fail',
      'feed-fallback-guards',
      'guid-ready-term-fail',
      termTitle,
      'https://fallback-guards.example/term-fail',
      termSummary,
      termContent,
      now,
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, provider_id, model_id, custom_base_url, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-ready-term-fail', 'art-ready-term-fail', 'Existing ready summary', 'test-provider', 'test-model', '', 'ready', 'HTTP 400 invalid request', NULL, ?)`,
    ).run(now);
    const termPromptHash = hashPromptEquivalenceInput({
      title: termTitle,
      author: null,
      categories: null,
      summary: termSummary,
      content: termContent,
    });
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES ('ai-fail-term-ready', 'ai_process', 'failed', ?, ?, 'HTTP 400 invalid request', 3, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-ready-term-fail',
        feedId: 'feed-fallback-guards',
      }),
      JSON.stringify({
        requestIdentity: true,
        promptHash: termPromptHash,
        modelScope: 'test-provider\ntest-model\n',
      }),
      now,
      now,
    );

    queueFallbackScoringAfterTerminalCrawl('art-ready-term-fail', {
      now: now + 100,
    });

    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM jobs
           WHERE type = 'ai_process' AND status IN ('queued', 'processing')
             AND json_extract(payload, '$.articleId') = 'art-ready-term-fail'`,
        )
        .get(),
    ).toEqual({ cnt: 0 });
    expect(
      db
        .prepare(
          "SELECT analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-ready-term-fail'",
        )
        .get(),
    ).toEqual({
      analysis_error: 'HTTP 400 invalid request',
      processed_at: null,
    });

    // 2. Ready row with permanent truncation failure (even without a failed ai_process job).
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, published_at, fetched_at, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'art-ready-trunc-fail',
      'feed-fallback-guards',
      'guid-ready-trunc-fail',
      'Permanent Truncation Ready Refresh',
      'https://fallback-guards.example/trunc-fail',
      'Readable summary for truncation failure.',
      '<p>Readable body for truncation failure.</p>',
      now,
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, provider_id, model_id, custom_base_url, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-ready-trunc-fail', 'art-ready-trunc-fail', 'Existing ready summary', 'test-provider', 'test-model', '', 'ready', 'Response truncated at output limit', NULL, ?)`,
    ).run(now);

    queueFallbackScoringAfterTerminalCrawl('art-ready-trunc-fail', {
      now: now + 200,
    });

    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM jobs
           WHERE type = 'ai_process' AND status IN ('queued', 'processing')
             AND json_extract(payload, '$.articleId') = 'art-ready-trunc-fail'`,
        )
        .get(),
    ).toEqual({ cnt: 0 });
    expect(
      db
        .prepare(
          "SELECT analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-ready-trunc-fail'",
        )
        .get(),
    ).toEqual({
      analysis_error: 'Response truncated at output limit',
      processed_at: null,
    });
  });

  it('scans past explicitly hidden saved rows and unchanged-prompt ready rows in enqueueAiBackfill({ limit: 1 })', async () => {
    const { enqueueAiBackfill } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordPromptSnapshot } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('#lib/server/ai/prompts.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, title, url, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-skip-scan',
      'Skip Scan Feed',
      'https://skip-scan.example/rss',
      now,
      now,
    );

    // Scenario A: 5 explicitly hidden saved rows ahead of 1 eligible unread article
    // (queryLimit = limit * 4 = 4, so pass 1 is 100% JS-skipped).
    for (let i = 0; i < 5; i += 1) {
      const id = `art-explicit-hide-saved-${i}`;
      const ts = now - i * 1_000;
      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, 1, ?, ?, ?, ?)`,
      ).run(
        id,
        'feed-skip-scan',
        `guid-${id}`,
        `Hidden Saved ${i}`,
        `https://skip-scan.example/${id}`,
        'Readable summary.',
        '<p>Readable body for hidden saved article.</p>',
        ts,
        ts,
        ts,
        ts,
      );
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES (?, ?, 'hide', ?, '{}')`,
      ).run(`int-hide-${i}`, id, ts);
    }

    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
    ).run(
      'art-eligible-behind-hidden',
      'feed-skip-scan',
      'guid-eligible-behind-hidden',
      'Eligible Unread Behind Hidden Saved',
      'https://skip-scan.example/eligible-behind-hidden',
      'Readable unread summary.',
      '<p>Readable unread body.</p>',
      now - 10_000,
      now - 10_000,
      now - 10_000,
      now - 10_000,
    );

    expect(
      enqueueAiBackfill({
        now: now + 1_000,
        limit: 1,
        includeFailed: false,
      }),
    ).toBe(1);
    expect(
      db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') AS article_id
           FROM jobs WHERE type = 'ai_process' AND status = 'queued'`,
        )
        .all(),
    ).toEqual([{ article_id: 'art-eligible-behind-hidden' }]);

    // Clean up for Scenario B: 5 unchanged-prompt ready rows with newer upgraded crawl
    // ahead of 1 eligible unread article.
    db.prepare("DELETE FROM jobs WHERE type = 'ai_process'").run();
    db.prepare('DELETE FROM user_interactions').run();
    db.prepare('DELETE FROM article_ai_metadata').run();
    db.prepare('DELETE FROM articles').run();

    for (let i = 0; i < 5; i += 1) {
      const id = `art-unchanged-ready-${i}`;
      const ts = now - i * 1_000;
      const title = `Unchanged Ready ${i}`;
      const summary = 'Readable summary.';
      const content = '<p>Unchanged readable body content.</p>';
      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
      ).run(
        id,
        'feed-skip-scan',
        `guid-${id}`,
        title,
        `https://skip-scan.example/${id}`,
        summary,
        content,
        ts,
        ts,
        ts,
        ts,
      );
      const metaId = `meta-${id}`;
      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, provider_id, model_id, custom_base_url, analysis_status, analysis_error, processed_at, created_at)
         VALUES (?, ?, 'Existing summary', 'test-provider', 'test-model', '', 'ready', '', ?, ?)`,
      ).run(metaId, id, ts, ts);
      recordPromptSnapshot(
        db,
        id,
        {
          metadataId: metaId,
          createdAt: ts,
          revision: 0,
          promptInput: normalizeArticlePromptInput({
            title,
            author: null,
            publishedAge: 'today',
            categories: [],
            summary,
            content,
          }),
          rankingInput: normalizeArticleRankingInput({
            title,
            author: null,
            categories: [],
            summary,
            aiSummary: 'Existing summary',
            content,
          }),
          modelScope: {
            providerId: 'test-provider',
            modelId: 'test-model',
            customBaseUrl: '',
          },
          verifiedArticleUpdatedAt: ts,
        },
        ts,
      );
      // Upgraded crawl after processed_at causes SQL to select the ready row,
      // while JS hasMatchingPersistedPromptSnapshot skips it.
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
         VALUES (?, 'article_crawl', 'completed', ?, ?, 1, 3, ?, ?)`,
      ).run(
        `crawl-unchanged-${i}`,
        JSON.stringify({ articleId: id, feedId: 'feed-skip-scan' }),
        JSON.stringify({ upgraded: true }),
        ts + 500,
        ts + 400,
      );
    }

    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
    ).run(
      'art-eligible-behind-ready',
      'feed-skip-scan',
      'guid-eligible-behind-ready',
      'Eligible Unread Behind Unchanged Ready',
      'https://skip-scan.example/eligible-behind-ready',
      'Readable unread summary.',
      '<p>Readable unread body.</p>',
      now - 10_000,
      now - 10_000,
      now - 10_000,
      now - 10_000,
    );

    expect(
      enqueueAiBackfill({
        now: now + 2_000,
        limit: 1,
        includeFailed: false,
      }),
    ).toBe(1);
    expect(
      db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') AS article_id
           FROM jobs WHERE type = 'ai_process' AND status = 'queued'`,
        )
        .all(),
    ).toEqual([{ article_id: 'art-eligible-behind-ready' }]);
  });

  it('anchors last_fetch_at monotonically during runtime lease recovery so getNextQueuedJobAt and pollFeeds honor error backoff while preserving startup reclaim and superseded refreshes', async () => {
    const {
      enqueueFeedFetch,
      FEED_FETCH_LEASE_MS,
      getJob,
      getNextQueuedJobAt,
      getRetryDelayMs,
      reclaimInterruptedProcessingJobs,
      recoverAbandonedJobs,
    } = await import('./job-queue');
    const { getEffectivePollIntervalMins } =
      await import('#lib/server/feed-management.ts');
    const { pollFeeds } = await import('#lib/server/poller.ts');
    const fetcher = await import('./fetcher');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    const fetchSpy = vi.spyOn(fetcher, 'fetchFeed');
    try {
      let clock = 500_000_000;

      // 1. Exhausted 4-attempt lease expiry with a stale last_fetch_at anchors
      // last_fetch_at to the recovery timestamp and delays the next poll by error backoff.
      const staleLastFetchAt = clock - 3 * 60 * 60_000;
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, poll_interval_mins, error_count, last_fetch_status, last_fetch_at, created_at, updated_at)
         VALUES ('feed-stale-4-leases', 'https://stale-leases.example/rss', 'Stale Leases', 1, 15, 0, 'success', ?, ?, ?)`,
      ).run(staleLastFetchAt, staleLastFetchAt, staleLastFetchAt);

      const staleJob = enqueueFeedFetch('feed-stale-4-leases', { now: clock });
      let staleFinalRecoveryAt = 0;
      for (let attempt = 1; attempt <= 4; attempt++) {
        db.prepare(
          `UPDATE jobs
           SET status = 'processing',
               attempts = ?,
               started_at = ?,
               scheduled_at = ?
           WHERE id = ?`,
        ).run(attempt, clock, clock, staleJob.id);
        db.prepare(
          `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
           VALUES (?, 'feed-stale-4-leases', 'fetching', ?, ?)`,
        ).run(`stale-lease-log-${attempt}`, clock, clock);
        clock += FEED_FETCH_LEASE_MS + 1_000;
        staleFinalRecoveryAt = clock;
        recoverAbandonedJobs(clock);
        if (attempt < 4) {
          clock += getRetryDelayMs(attempt) + 1_000;
        }
      }

      expect(getJob(staleJob.id)?.status).toBe('failed');
      expect(
        db
          .prepare(
            'SELECT last_fetch_status, last_fetch_at, error_count, poll_suspended_reason FROM feeds WHERE id = ?',
          )
          .get('feed-stale-4-leases'),
      ).toEqual({
        last_fetch_status: 'error',
        last_fetch_at: staleFinalRecoveryAt,
        error_count: 1,
        poll_suspended_reason: null,
      });

      const expectedStaleBackoffMs =
        getEffectivePollIntervalMins(15, 0, undefined, 1, 'error') * 60_000;
      expect(expectedStaleBackoffMs).toBe(30 * 60_000);
      expect(getNextQueuedJobAt(staleFinalRecoveryAt + 1_000)).toBe(
        staleFinalRecoveryAt + expectedStaleBackoffMs,
      );

      const stalePollBeforeBackoff = await pollFeeds(
        staleFinalRecoveryAt + 60_000,
      );
      expect(stalePollBeforeBackoff.due).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Disable the first feed so getNextQueuedJobAt isolates subsequent scenarios
      db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
        'feed-stale-4-leases',
      );

      // 2. Never-fetched feed (last_fetch_at = NULL) across exhausted 4-attempt lease expiry
      // and the exhausted-with-existing-error-log branch both anchor last_fetch_at.
      clock += 60_000;
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, poll_interval_mins, error_count, last_fetch_at, created_at, updated_at)
         VALUES ('feed-null-4-leases', 'https://null-leases.example/rss', 'Null Leases', 1, 15, 0, NULL, ?, ?)`,
      ).run(clock, clock);

      const nullJob = enqueueFeedFetch('feed-null-4-leases', { now: clock });
      let nullFinalRecoveryAt = 0;
      for (let attempt = 1; attempt <= 4; attempt++) {
        db.prepare(
          `UPDATE jobs
           SET status = 'processing',
               attempts = ?,
               started_at = ?,
               scheduled_at = ?
           WHERE id = ?`,
        ).run(attempt, clock, clock, nullJob.id);
        db.prepare(
          `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
           VALUES (?, 'feed-null-4-leases', 'fetching', ?, ?)`,
        ).run(`null-lease-log-${attempt}`, clock, clock);
        clock += FEED_FETCH_LEASE_MS + 1_000;
        nullFinalRecoveryAt = clock;
        recoverAbandonedJobs(clock);
        if (attempt < 4) {
          clock += getRetryDelayMs(attempt) + 1_000;
        }
      }

      expect(getJob(nullJob.id)?.status).toBe('failed');
      expect(
        db
          .prepare(
            'SELECT last_fetch_status, last_fetch_at, error_count FROM feeds WHERE id = ?',
          )
          .get('feed-null-4-leases'),
      ).toEqual({
        last_fetch_status: 'error',
        last_fetch_at: nullFinalRecoveryAt,
        error_count: 1,
      });
      expect(getNextQueuedJobAt(nullFinalRecoveryAt + 1_000)).toBe(
        nullFinalRecoveryAt + expectedStaleBackoffMs,
      );
      expect((await pollFeeds(nullFinalRecoveryAt + 60_000)).due).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
        'feed-null-4-leases',
      );

      // 2b. Exhausted job with an already-recorded error fetch log (!recoveredLog && !missingErrorRow && exhausted)
      clock += 60_000;
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, poll_interval_mins, error_count, last_fetch_at, created_at, updated_at)
         VALUES ('feed-exhausted-existing-err', 'https://exhausted-err.example/rss', 'Exhausted Err', 1, 15, 0, NULL, ?, ?)`,
      ).run(clock, clock);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, started_at, created_at)
         VALUES ('job-exhausted-existing-err', 'feed_fetch', 'processing', ?, '{}', '', 4, 4, ?, ?, ?)`,
      ).run(
        JSON.stringify({ feedId: 'feed-exhausted-existing-err' }),
        clock,
        clock,
        clock,
      );
      db.prepare(
        `INSERT INTO feed_fetch_logs (id, feed_id, status, error_message, started_at, completed_at, created_at)
         VALUES ('log-exhausted-existing-err', 'feed-exhausted-existing-err', 'error', 'Upstream 503', ?, ?, ?)`,
      ).run(clock, clock + 1_000, clock + 1_000);
      clock += FEED_FETCH_LEASE_MS + 1_000;
      const exhaustedErrRecoveryAt = clock;
      recoverAbandonedJobs(exhaustedErrRecoveryAt);
      expect(
        db
          .prepare(
            'SELECT last_fetch_status, last_fetch_at, error_count FROM feeds WHERE id = ?',
          )
          .get('feed-exhausted-existing-err'),
      ).toEqual({
        last_fetch_status: 'error',
        last_fetch_at: exhaustedErrRecoveryAt,
        error_count: 1,
      });
      expect(getNextQueuedJobAt(exhaustedErrRecoveryAt + 1_000)).toBe(
        exhaustedErrRecoveryAt + expectedStaleBackoffMs,
      );
      expect((await pollFeeds(exhaustedErrRecoveryAt + 60_000)).due).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
        'feed-exhausted-existing-err',
      );

      // 3. Orphaned 'fetching' log without a processing job anchors last_fetch_at
      // during pollFeeds' recovery step so the feed is not immediately re-enqueued.
      clock += 60_000;
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, poll_interval_mins, error_count, last_fetch_at, created_at, updated_at)
         VALUES ('feed-orphan-fetching', 'https://orphan-fetching.example/rss', 'Orphan Fetching', 1, 15, 0, NULL, ?, ?)`,
      ).run(clock, clock);
      db.prepare(
        `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
         VALUES ('orphan-fetching-log', 'feed-orphan-fetching', 'fetching', ?, ?)`,
      ).run(clock, clock);
      clock += FEED_FETCH_LEASE_MS + 1_000;
      const orphanRecoveryAt = clock;

      const orphanPollRes = await pollFeeds(orphanRecoveryAt);
      expect(orphanPollRes.due).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(
        db
          .prepare(
            'SELECT last_fetch_status, last_fetch_at, error_count FROM feeds WHERE id = ?',
          )
          .get('feed-orphan-fetching'),
      ).toEqual({
        last_fetch_status: 'error',
        last_fetch_at: orphanRecoveryAt,
        error_count: 1,
      });
      expect(getNextQueuedJobAt(orphanRecoveryAt + 1_000)).toBe(
        orphanRecoveryAt + expectedStaleBackoffMs,
      );
      db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
        'feed-orphan-fetching',
      );

      // 4. Clock skew: monotonic MAX(COALESCE(last_fetch_at, 0), ?) never moves last_fetch_at backward.
      clock += 60_000;
      const futureLastFetchAt = clock + FEED_FETCH_LEASE_MS + 120_000;
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, poll_interval_mins, error_count, last_fetch_at, created_at, updated_at)
         VALUES ('feed-clock-skew', 'https://clock-skew.example/rss', 'Clock Skew', 1, 15, 0, ?, ?, ?)`,
      ).run(futureLastFetchAt, clock, clock);
      db.prepare(
        `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
         VALUES ('skew-orphan-log', 'feed-clock-skew', 'fetching', ?, ?)`,
      ).run(clock, clock);
      clock += FEED_FETCH_LEASE_MS + 1_000;
      recoverAbandonedJobs(clock);
      expect(
        db
          .prepare('SELECT last_fetch_at FROM feeds WHERE id = ?')
          .pluck()
          .get('feed-clock-skew'),
      ).toBe(futureLastFetchAt);
      db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
        'feed-clock-skew',
      );

      // 5. Startup reclaim (ignoreLease: true) and superseded refreshes preserve last_fetch_at untouched.
      clock += 60_000;
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, poll_interval_mins, error_count, last_fetch_status, last_fetch_at, created_at, updated_at)
         VALUES ('feed-startup-reclaim', 'https://startup-reclaim.example/rss', 'Startup Reclaim', 1, 15, 0, 'fetching', NULL, ?, ?),
                ('feed-superseded-null', 'https://superseded-null.example/rss', 'Superseded Null', 1, 15, 0, 'fetching', NULL, ?, ?)`,
      ).run(clock, clock, clock, clock);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, started_at, created_at)
         VALUES ('startup-null-proc', 'feed_fetch', 'processing', ?, '{}', '', 1, 4, ?, ?, ?),
                ('sup-null-proc', 'feed_fetch', 'processing', ?, '{}', '', 4, 4, ?, ?, ?),
                ('sup-null-next', 'feed_fetch', 'queued', ?, '{}', '', 0, 4, ?, NULL, ?)`,
      ).run(
        JSON.stringify({ feedId: 'feed-startup-reclaim' }),
        clock,
        clock,
        clock,
        JSON.stringify({ feedId: 'feed-superseded-null' }),
        clock,
        clock,
        clock,
        JSON.stringify({
          feedId: 'feed-superseded-null',
          force: true,
          supersedeProcessing: true,
        }),
        clock + 50,
        clock + 50,
      );
      db.prepare(
        `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
         VALUES ('startup-null-log', 'feed-startup-reclaim', 'fetching', ?, ?),
                ('sup-null-log', 'feed-superseded-null', 'fetching', ?, ?)`,
      ).run(clock, clock, clock, clock);

      reclaimInterruptedProcessingJobs(clock + 100);
      expect(
        db
          .prepare('SELECT last_fetch_at FROM feeds WHERE id = ?')
          .pluck()
          .get('feed-startup-reclaim'),
      ).toBeNull();

      // Re-arm superseded processing job to test runtime recoverAbandonedJobs on supersededFeeds
      db.prepare(
        `UPDATE jobs SET status = 'processing', started_at = ? WHERE id = 'sup-null-proc'`,
      ).run(clock);
      db.prepare(
        `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
         VALUES ('sup-null-log-2', 'feed-superseded-null', 'fetching', ?, ?)`,
      ).run(clock, clock);
      clock += FEED_FETCH_LEASE_MS + 1_000;
      recoverAbandonedJobs(clock);
      expect(
        db
          .prepare('SELECT last_fetch_at FROM feeds WHERE id = ?')
          .pluck()
          .get('feed-superseded-null'),
      ).toBeNull();
      db.prepare(
        "DELETE FROM jobs WHERE id IN ('startup-null-proc', 'sup-null-next')",
      ).run();
      db.prepare(
        "UPDATE feeds SET enabled = 0 WHERE id IN ('feed-startup-reclaim', 'feed-superseded-null')",
      ).run();

      // 6. Hitting error_count = 10 during lease recovery still suspends unforced polling
      // with poll_suspended_reason = 'error_limit' while recording last_fetch_at.
      clock += 60_000;
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, poll_interval_mins, error_count, last_fetch_at, created_at, updated_at)
         VALUES ('feed-10th-lease-ts', 'https://ten-lease-ts.example/rss', 'Ten Lease TS', 1, 15, 9, NULL, ?, ?)`,
      ).run(clock, clock);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, started_at, created_at)
         VALUES ('job-10th-lease-ts', 'feed_fetch', 'processing', ?, '{}', '', 1, 4, ?, ?, ?)`,
      ).run(
        JSON.stringify({ feedId: 'feed-10th-lease-ts' }),
        clock,
        clock,
        clock,
      );
      db.prepare(
        `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
         VALUES ('log-10th-lease-ts', 'feed-10th-lease-ts', 'fetching', ?, ?)`,
      ).run(clock, clock);
      clock += FEED_FETCH_LEASE_MS + 1_000;
      const tenthRecoveryAt = clock;
      recoverAbandonedJobs(tenthRecoveryAt);
      expect(
        db
          .prepare(
            'SELECT last_fetch_status, last_fetch_at, error_count, poll_suspended_reason FROM feeds WHERE id = ?',
          )
          .get('feed-10th-lease-ts'),
      ).toEqual({
        last_fetch_status: 'error',
        last_fetch_at: tenthRecoveryAt,
        error_count: 10,
        poll_suspended_reason: 'error_limit',
      });
      expect((await pollFeeds(tenthRecoveryAt + 24 * 60 * 60_000)).due).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('re-enqueues skipped crawls in place after pausing and resuming 16 full-text feeds across stub, batch, and backfill entrypoints without starving older healthy feeds', async () => {
    const {
      enqueueArticleCrawlBackfill,
      enqueueArticleCrawlBatch,
      enqueueUnreadStubCrawlsForFeed,
      runDueJobs,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const insFeed = db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
    );
    const insArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '', 'summary', 0, 0, 0, ?, ?, ?, ?)`,
    );
    const insCrawlJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
       VALUES (?, 'article_crawl', 'queued', ?, '{}', '', 0, 3, ?, ?)`,
    );

    // Seed 16 paused full-text feeds with queued crawl jobs
    for (let i = 0; i < 16; i += 1) {
      const feedId = `feed-paused-skip-${i}`;
      const articleId = `art-paused-skip-${i}`;
      const jobId = `crawl-paused-skip-${i}`;
      const ts = now - (16 - i) * 1_000;
      insFeed.run(feedId, `https://${feedId}.example/rss`, feedId, 0, ts, ts);
      insArticle.run(
        articleId,
        feedId,
        `guid-${articleId}`,
        `Paused Article ${i}`,
        `https://${feedId}.example/a/${i}`,
        `Summary ${i}`,
        ts,
        ts,
        ts,
        ts,
      );
      insCrawlJob.run(
        jobId,
        JSON.stringify({
          articleId,
          feedId,
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
        }),
        now - 100,
        ts,
      );
    }

    // Drain queued crawls while feeds are paused -> all 16 persist status='completed', result.status='skipped'
    await runDueJobs({ now, maxJobs: 25 });

    const skippedRows = db
      .prepare(
        `SELECT id, status, result, attempts FROM jobs
         WHERE id LIKE 'crawl-paused-skip-%' ORDER BY id ASC`,
      )
      .all() as Array<{
      id: string;
      status: string;
      result: string;
      attempts: number;
    }>;
    expect(skippedRows).toHaveLength(16);
    for (const row of skippedRows) {
      expect(row.status).toBe('completed');
      expect(row.attempts).toBe(1);
      expect(JSON.parse(row.result)).toMatchObject({
        status: 'skipped',
        upgraded: false,
        reason: 'feed_inactive',
      });
    }

    // Resume all 16 feeds
    db.prepare(
      "UPDATE feeds SET enabled = 1, updated_at = ? WHERE id LIKE 'feed-paused-skip-%'",
    ).run(now + 500);

    // 1. enqueueUnreadStubCrawlsForFeed re-enqueues feed 0 in place
    expect(
      enqueueUnreadStubCrawlsForFeed('feed-paused-skip-0', {
        now: now + 1_000,
      }),
    ).toBe(1);
    const stubRequeued = db
      .prepare(
        `SELECT id, status, result, attempts FROM jobs
         WHERE json_extract(payload, '$.articleId') = 'art-paused-skip-0'`,
      )
      .all() as Array<{
      id: string;
      status: string;
      result: string;
      attempts: number;
    }>;
    expect(stubRequeued).toEqual([
      {
        id: 'crawl-paused-skip-0',
        status: 'queued',
        result: '{}',
        attempts: 0,
      },
    ]);

    // 2. enqueueArticleCrawlBatch re-enqueues feed 1 in place
    expect(
      enqueueArticleCrawlBatch(['art-paused-skip-1'], { now: now + 1_000 }),
    ).toBe(1);
    const batchRequeued = db
      .prepare(
        `SELECT id, status, result, attempts FROM jobs
         WHERE json_extract(payload, '$.articleId') = 'art-paused-skip-1'`,
      )
      .all() as Array<{
      id: string;
      status: string;
      result: string;
      attempts: number;
    }>;
    expect(batchRequeued).toEqual([
      {
        id: 'crawl-paused-skip-1',
        status: 'queued',
        result: '{}',
        attempts: 0,
      },
    ]);

    // Reset feeds 0 and 1 back to skipped so all 16 newer skipped rows compete
    // against an older eligible healthy feed in enqueueArticleCrawlBackfill.
    db.prepare(
      `UPDATE jobs
       SET status = 'completed',
           result = ?,
           attempts = 1,
           completed_at = ?
       WHERE id IN ('crawl-paused-skip-0', 'crawl-paused-skip-1')`,
    ).run(
      JSON.stringify({
        status: 'skipped',
        upgraded: false,
        reason: 'feed_inactive',
      }),
      now,
    );

    const olderTs = now - 60_000;
    insFeed.run(
      'feed-healthy-older',
      'https://feed-healthy-older.example/rss',
      'Healthy Older Feed',
      1,
      olderTs,
      olderTs,
    );
    insArticle.run(
      'art-healthy-older',
      'feed-healthy-older',
      'guid-healthy-older',
      'Older Healthy Article',
      'https://feed-healthy-older.example/a/older',
      'Older healthy summary',
      olderTs,
      olderTs,
      olderTs,
      olderTs,
    );

    // 3. enqueueArticleCrawlBackfill drains all 16 skipped rows (reusing them in place)
    // across queue-capacity waves and reaches the older healthy feed without starvation.
    expect(enqueueArticleCrawlBackfill({ now: now + 2_000, limit: 8 })).toBe(8);
    const wave1QueuedIds = db
      .prepare(
        `SELECT id FROM jobs
         WHERE id LIKE 'crawl-paused-skip-%' AND status = 'queued'`,
      )
      .pluck()
      .all() as string[];
    expect(wave1QueuedIds).toHaveLength(8);
    for (const id of wave1QueuedIds) {
      const row = db
        .prepare('SELECT status, result, attempts FROM jobs WHERE id = ?')
        .get(id) as { status: string; result: string; attempts: number };
      expect(row).toEqual({ status: 'queued', result: '{}', attempts: 0 });
    }
    // Settle wave 1 crawls so queue capacity opens for wave 2
    db.prepare(
      `UPDATE jobs
       SET status = 'completed',
           result = '{"status":"upgraded","upgraded":true}',
           attempts = 1,
           completed_at = ?
       WHERE id IN (SELECT value FROM json_each(?))`,
    ).run(now + 2_050, JSON.stringify(wave1QueuedIds));

    expect(enqueueArticleCrawlBackfill({ now: now + 2_100, limit: 8 })).toBe(8);
    const wave2QueuedIds = db
      .prepare(
        `SELECT id FROM jobs
         WHERE id LIKE 'crawl-paused-skip-%' AND status = 'queued'`,
      )
      .pluck()
      .all() as string[];
    expect(wave2QueuedIds).toHaveLength(8);
    for (const id of wave2QueuedIds) {
      const row = db
        .prepare('SELECT status, result, attempts FROM jobs WHERE id = ?')
        .get(id) as { status: string; result: string; attempts: number };
      expect(row).toEqual({ status: 'queued', result: '{}', attempts: 0 });
    }
    // Settle wave 2 crawls so queue capacity opens for the older healthy feed
    db.prepare(
      `UPDATE jobs
       SET status = 'completed',
           result = '{"status":"upgraded","upgraded":true}',
           attempts = 1,
           completed_at = ?
       WHERE id IN (SELECT value FROM json_each(?))`,
    ).run(now + 2_150, JSON.stringify(wave2QueuedIds));

    expect(enqueueArticleCrawlBackfill({ now: now + 2_200, limit: 8 })).toBe(1);

    expect(new Set([...wave1QueuedIds, ...wave2QueuedIds]).size).toBe(16);
    const totalPausedCrawlRows = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM jobs
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.articleId') LIKE 'art-paused-skip-%'`,
      )
      .get() as { cnt: number };
    expect(totalPausedCrawlRows.cnt).toBe(16);

    const healthyQueued = db
      .prepare(
        `SELECT status, result, attempts FROM jobs
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.articleId') = 'art-healthy-older'`,
      )
      .all();
    expect(healthyQueued).toEqual([
      { status: 'queued', result: '{}', attempts: 0 },
    ]);
  });

  it('unblocks queued ai_process and jev_process jobs after unhiding a skipped-crawl article and settling its re-enqueued crawl', async () => {
    const {
      claimNextJob,
      enqueueAiProcess,
      enqueueArticleCrawlBackfill,
      enqueueJevProcess,
      getNextQueuedJobAt,
      runDueJobs,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    jevMocks.isJevConfigured.mockReturnValue(true);

    try {
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
         VALUES ('feed-unhide', 'https://unhide.example/rss', 'Unhide Feed', 1, 1, ?, ?)`,
      ).run(now - 5_000, now - 5_000);
      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
         VALUES ('art-unhide', 'feed-unhide', 'guid-unhide', 'Hidden Article', 'https://unhide.example/a/1', 'Short summary', '', 'summary', 0, 0, 1, ?, ?, ?, ?)`,
      ).run(now - 5_000, now - 5_000, now - 5_000, now - 5_000);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('crawl-unhide', 'article_crawl', 'queued', ?, '{}', '', 0, 3, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'art-unhide',
          feedId: 'feed-unhide',
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
        }),
        now - 1_000,
        now - 1_000,
      );

      // Run while article is hidden -> crawl settles as skipped (article_hidden)
      await runDueJobs({ now, maxJobs: 10 });
      const skippedRow = db
        .prepare('SELECT status, result, attempts FROM jobs WHERE id = ?')
        .get('crawl-unhide') as {
        status: string;
        result: string;
        attempts: number;
      };
      expect(skippedRow.status).toBe('completed');
      expect(skippedRow.attempts).toBe(1);
      expect(JSON.parse(skippedRow.result)).toMatchObject({
        status: 'skipped',
        reason: 'article_hidden',
      });

      // Unhide article and queue AI + Jev jobs
      db.prepare(
        "UPDATE articles SET hidden = 0, updated_at = ? WHERE id = 'art-unhide'",
      ).run(now + 500);
      const aiJob = enqueueAiProcess('art-unhide', { now: now + 600 });
      const jevJob = enqueueJevProcess('art-unhide', { now: now + 600 });
      expect(aiJob).not.toBeNull();
      expect(jevJob).not.toBeNull();

      // While crawl is still needed (skipped does not block SQL eligibility), AI and Jev wait for crawl
      expect(getNextQueuedJobAt()).toBeNull();
      expect(claimNextJob(now + 1_000)).toBeNull();

      // Backfill re-enqueues the skipped crawl in place
      expect(enqueueArticleCrawlBackfill({ now: now + 1_000, limit: 10 })).toBe(
        1,
      );
      const requeuedRow = db
        .prepare('SELECT id, status, result, attempts FROM jobs WHERE id = ?')
        .get('crawl-unhide') as {
        id: string;
        status: string;
        result: string;
        attempts: number;
      };
      expect(requeuedRow).toEqual({
        id: 'crawl-unhide',
        status: 'queued',
        result: '{}',
        attempts: 0,
      });

      // Settle the re-enqueued crawl as upgraded with full body text
      db.prepare(
        `UPDATE articles
         SET content = '<p>Full extracted publisher body text for AI and Jev.</p>',
             body_origin = 'crawled',
             updated_at = ?
         WHERE id = 'art-unhide'`,
      ).run(now + 1_500);
      db.prepare(
        `UPDATE jobs
         SET status = 'completed',
             result = ?,
             attempts = 1,
             completed_at = ?
         WHERE id = 'crawl-unhide'`,
      ).run(
        JSON.stringify({ status: 'upgraded', upgraded: true }),
        now + 1_500,
      );

      // AI job is now scheduled and claimable
      expect(getNextQueuedJobAt()).not.toBeNull();
      const claimedAi = claimNextJob(now + 2_000);
      expect(claimedAi?.type).toBe('ai_process');
      expect(claimedAi?.id).toBe(aiJob?.id);

      // Complete AI job -> Jev job is now scheduled and claimable
      db.prepare(
        `UPDATE jobs SET status = 'completed', result = '{}', completed_at = ? WHERE id = ?`,
      ).run(now + 2_500, aiJob!.id);

      expect(getNextQueuedJobAt()).not.toBeNull();
      const claimedJev = claimNextJob(now + 3_000);
      expect(claimedJev?.type).toBe('jev_process');
      expect(claimedJev?.id).toBe(jevJob?.id);
    } finally {
      jevMocks.isJevConfigured.mockReturnValue(false);
    }
  });

  it('preserves older permanent 404 failures, active transient cooldowns, non-skipped completed crawls, and saved-body exclusions behind newer skipped crawls', async () => {
    const {
      enqueueArticleCrawlBackfill,
      enqueueArticleCrawlBatch,
      enqueueUnreadStubCrawlsForFeed,
      hasBlockingArticleCrawlJob,
    } = await import('./job-queue');
    const { sqlArticleNeedsEligibleCrawl } = await import('./enrichment-sql');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const settings = {
      cssSelector: '',
      removeSelector: '',
      urlRewriteRules: '',
      useProxy: false,
      authFingerprint: '',
    };

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-preserve', 'https://preserve.example/rss', 'Preserve Feed', 1, 1, ?, ?)`,
    ).run(now - 20_000, now - 20_000);

    const insArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
       VALUES (?, 'feed-preserve', ?, ?, ?, 'Stub summary', ?, 'summary', 0, ?, 0, ?, ?, ?, ?)`,
    );
    const insJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at)
       VALUES (?, 'article_crawl', ?, ?, ?, ?, 1, 3, ?, ?, ?)`,
    );

    const basePayload = (articleId: string) =>
      JSON.stringify({
        articleId,
        feedId: 'feed-preserve',
        cssSelector: '',
        removeSelector: '',
        useProxy: false,
      });

    // 1. Older permanent 404 + newer skipped crawl
    insArticle.run(
      'art-older-404',
      'guid-older-404',
      'Older 404',
      'https://preserve.example/404',
      '',
      0,
      now - 10_000,
      now - 10_000,
      now - 10_000,
      now - 10_000,
    );
    insJob.run(
      'crawl-404-old',
      'failed',
      basePayload('art-older-404'),
      JSON.stringify({ permanent: true, httpStatus: 404 }),
      'HTTP 404',
      now - 8_000,
      now - 8_000,
      now - 8_000,
    );
    insJob.run(
      'crawl-404-newer-skipped',
      'completed',
      basePayload('art-older-404'),
      JSON.stringify({
        status: 'skipped',
        upgraded: false,
        reason: 'feed_inactive',
      }),
      '',
      now - 2_000,
      now - 2_000,
      now - 2_000,
    );

    // 2. Older transient failure with active cooldown + newer skipped crawl
    insArticle.run(
      'art-older-transient',
      'guid-older-transient',
      'Older Transient',
      'https://preserve.example/503',
      '',
      0,
      now - 10_000,
      now - 10_000,
      now - 10_000,
      now - 10_000,
    );
    insJob.run(
      'crawl-transient-old',
      'failed',
      basePayload('art-older-transient'),
      JSON.stringify({
        retryable: true,
        permanent: false,
        cooldownUntil: now + 60_000,
      }),
      'HTTP 503',
      now - 8_000,
      now - 8_000,
      now - 8_000,
    );
    insJob.run(
      'crawl-transient-newer-skipped',
      'completed',
      basePayload('art-older-transient'),
      JSON.stringify({
        status: 'skipped',
        upgraded: false,
        reason: 'feed_inactive',
      }),
      '',
      now - 2_000,
      now - 2_000,
      now - 2_000,
    );

    // 3. Non-skipped completed crawls ('upgraded' and 'unchanged')
    for (const statusName of ['upgraded', 'unchanged'] as const) {
      const artId = `art-completed-${statusName}`;
      insArticle.run(
        artId,
        `guid-${artId}`,
        `Completed ${statusName}`,
        `https://preserve.example/${statusName}`,
        '',
        0,
        now - 10_000,
        now - 10_000,
        now - 10_000,
        now - 10_000,
      );
      insJob.run(
        `crawl-${statusName}`,
        'completed',
        basePayload(artId),
        JSON.stringify({
          status: statusName,
          upgraded: statusName === 'upgraded',
        }),
        '',
        now - 5_000,
        now - 5_000,
        now - 5_000,
      );
    }

    // 4. Saved article with non-empty full body text and a skipped crawl
    insArticle.run(
      'art-saved-body',
      'guid-saved-body',
      'Saved With Body',
      'https://preserve.example/saved',
      '<p>Already saved full text</p>',
      1,
      now - 10_000,
      now - 10_000,
      now - 10_000,
      now - 10_000,
    );
    db.prepare(`UPDATE articles SET body_origin = 'full' WHERE id = ?`).run(
      'art-saved-body',
    );
    insJob.run(
      'crawl-saved-skipped',
      'completed',
      basePayload('art-saved-body'),
      JSON.stringify({
        status: 'skipped',
        upgraded: false,
        reason: 'article_saved',
      }),
      '',
      now - 2_000,
      now - 2_000,
      now - 2_000,
    );

    // Older permanent 404 remains blocked despite newer skipped row
    expect(hasBlockingArticleCrawlJob('art-older-404', settings, db, now)).toBe(
      true,
    );
    const needsCrawlDefault = db
      .prepare(
        `SELECT CASE WHEN ${sqlArticleNeedsEligibleCrawl('a', 'f')} THEN 1 ELSE 0 END AS eligible
         FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE a.id = ?`,
      )
      .get('art-older-404') as { eligible: number };
    expect(needsCrawlDefault.eligible).toBe(0);

    const needsCrawlOptions = db
      .prepare(
        `SELECT CASE WHEN ${sqlArticleNeedsEligibleCrawl('a', 'f', {
          requireArticleUrl: false,
          authFingerprintExpr: '?',
          transientFailureNowExpr: '?',
        })} THEN 1 ELSE 0 END AS eligible
         FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE a.id = ?`,
      )
      .get(now, '', 'art-older-404') as { eligible: number };
    expect(needsCrawlOptions.eligible).toBe(0);

    // Active transient cooldown remains blocked until cooldown expires
    expect(
      hasBlockingArticleCrawlJob('art-older-transient', settings, db, now),
    ).toBe(true);
    expect(
      hasBlockingArticleCrawlJob(
        'art-older-transient',
        settings,
        db,
        now + 61_000,
      ),
    ).toBe(false);

    // Non-skipped completed statuses ('upgraded' and 'unchanged') remain blocking
    expect(
      hasBlockingArticleCrawlJob('art-completed-upgraded', settings, db, now),
    ).toBe(true);
    expect(
      hasBlockingArticleCrawlJob('art-completed-unchanged', settings, db, now),
    ).toBe(true);

    // None of the blocked or saved-body articles re-enqueue at `now`
    expect(enqueueUnreadStubCrawlsForFeed('feed-preserve', { now })).toBe(0);
    expect(
      enqueueArticleCrawlBatch(
        [
          'art-older-404',
          'art-older-transient',
          'art-completed-upgraded',
          'art-completed-unchanged',
        ],
        { now },
      ),
    ).toBe(0);
    expect(enqueueArticleCrawlBackfill({ now, limit: 10 })).toBe(0);

    // Once transient cooldown expires, ONLY art-older-transient becomes eligible (not art-older-404 or saved)
    expect(
      enqueueUnreadStubCrawlsForFeed('feed-preserve', { now: now + 61_000 }),
    ).toBe(1);
    const queuedAfterCooldown = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId') AS article_id
         FROM jobs WHERE type = 'article_crawl' AND status = 'queued'`,
      )
      .all();
    expect(queuedAfterCooldown).toEqual([
      { article_id: 'art-older-transient' },
    ]);

    // A saved summary-only article with teaser text remains eligible in SQL and batch queueing
    insArticle.run(
      'art-saved-summary',
      'guid-saved-summary',
      'Saved Summary Only',
      'https://preserve.example/saved-summary',
      '<p>Stub summary</p>',
      1,
      now - 10_000,
      now - 10_000,
      now - 10_000,
      now - 10_000,
    );
    const savedSummaryEligibleDefault = db
      .prepare(
        `SELECT CASE WHEN ${sqlArticleNeedsEligibleCrawl('a', 'f')} THEN 1 ELSE 0 END AS eligible
         FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE a.id = ?`,
      )
      .get('art-saved-summary') as { eligible: number };
    expect(savedSummaryEligibleDefault.eligible).toBe(1);
    const savedSummaryEligibleOptions = db
      .prepare(
        `SELECT CASE WHEN ${sqlArticleNeedsEligibleCrawl('a', 'f', {
          requireArticleUrl: false,
          authFingerprintExpr: '?',
          transientFailureNowExpr: '?',
        })} THEN 1 ELSE 0 END AS eligible
         FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE a.id = ?`,
      )
      .get(now, '', 'art-saved-summary') as { eligible: number };
    expect(savedSummaryEligibleOptions.eligible).toBe(1);
    expect(enqueueArticleCrawlBatch(['art-saved-summary'], { now })).toBe(1);
  });

  it('retains idx_jobs_article_lookup without table scans in ANALYZEd EXPLAIN QUERY PLAN for enqueueUnreadStubCrawlsForFeeds and enqueueArticleCrawlBackfill', async () => {
    const { enqueueArticleCrawlBackfill, enqueueUnreadStubCrawlsForFeeds } =
      await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const insFeed = db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, ?)`,
    );
    const insArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'Summary text', '', 'summary', 0, 0, 0, ?, ?, ?, ?)`,
    );
    const insJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at)
       VALUES (?, 'article_crawl', ?, ?, ?, '', 1, 3, ?, ?, ?)`,
    );

    // Populate enough rows so ANALYZE produces realistic sqlite_stat1 cardinality
    for (let f = 0; f < 4; f += 1) {
      const feedId = `feed-eqp-${f}`;
      insFeed.run(
        feedId,
        `https://${feedId}.example/rss`,
        feedId,
        now - 100_000,
        now - 100_000,
      );
      for (let a = 0; a < 20; a += 1) {
        const artId = `art-eqp-${f}-${a}`;
        const ts = now - (f * 20 + a) * 1_000;
        insArticle.run(
          artId,
          feedId,
          `guid-${artId}`,
          `Article ${f}-${a}`,
          `https://${feedId}.example/${a}`,
          ts,
          ts,
          ts,
          ts,
        );
        const status = a % 3 === 0 ? 'failed' : 'completed';
        const result =
          a % 3 === 0
            ? JSON.stringify({ permanent: true, httpStatus: 404 })
            : a % 3 === 1
              ? JSON.stringify({
                  status: 'skipped',
                  upgraded: false,
                  reason: 'feed_inactive',
                })
              : JSON.stringify({ status: 'upgraded', upgraded: true });
        insJob.run(
          `crawl-eqp-${f}-${a}`,
          status,
          JSON.stringify({
            articleId: artId,
            feedId,
            cssSelector: '',
            removeSelector: '',
            useProxy: false,
          }),
          result,
          ts,
          ts,
          ts,
        );
      }
    }

    db.exec('ANALYZE');

    const origPrepare = db.prepare.bind(db);
    const capturedStubPlans: string[][] = [];
    const capturedBackfillPlans: string[][] = [];

    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const trimmed = sql.trim();
      const stmt = origPrepare(sql);
      if (!trimmed.startsWith('EXPLAIN') && trimmed.includes('crawl_latest')) {
        const isBackfill =
          trimmed.includes('PARTITION BY u.feed_id') ||
          trimmed.includes('WHERE a.id = ?');
        const eqpStmt = origPrepare(`EXPLAIN QUERY PLAN ${sql}`);
        return new Proxy(stmt, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (prop === 'all' || prop === 'get') {
              return (...args: unknown[]) => {
                const details = (
                  eqpStmt.all(...args) as Array<{ detail: string }>
                ).map((r) => r.detail);
                if (isBackfill) {
                  capturedBackfillPlans.push(details);
                } else {
                  capturedStubPlans.push(details);
                }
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
      // Capture single-feed and multi-feed enqueueUnreadStubCrawlsForFeeds plans
      enqueueUnreadStubCrawlsForFeeds([{ feedId: 'feed-eqp-0', limit: 2 }], {
        now: now + 1_000,
      });
      enqueueUnreadStubCrawlsForFeeds(
        [
          { feedId: 'feed-eqp-1', limit: 2 },
          { feedId: 'feed-eqp-2', limit: 2 },
        ],
        { now: now + 1_100 },
      );

      // Capture enqueueArticleCrawlBackfill candidate + recheck plans
      enqueueArticleCrawlBackfill({ now: now + 1_200, limit: 4 });
    } finally {
      prepareSpy.mockRestore();
    }

    expect(capturedStubPlans.length).toBeGreaterThanOrEqual(2);
    expect(capturedBackfillPlans.length).toBeGreaterThanOrEqual(2);

    for (const plan of [...capturedStubPlans, ...capturedBackfillPlans]) {
      const joined = plan.join('\n');
      expect(joined).toContain(
        'SEARCH crawl_latest USING INDEX idx_jobs_article_lookup',
      );
      expect(joined).not.toMatch(
        /\bSCAN\s+(?:jobs|crawl_latest|crawl_done|articles|a|a2)(?!\s+USING\s+(?:COVERING\s+)?INDEX)\b/,
      );
    }
  });

  it('excludes 50 settled stubs in SQL before LIMIT so older eligible unread articles are not starved (single-feed)', async () => {
    const { enqueueUnreadStubCrawlsForFeed } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-starve-single', 'https://starve-single.example/rss', 'Starve Single', 1, 1, ?, ?)`,
    ).run(now - 200_000, now - 200_000);

    const insArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
       VALUES (?, 'feed-starve-single', ?, ?, ?, 'Short summary', '', 'summary', 0, 0, 0, ?, ?, ?, ?)`,
    );
    const insJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at)
       VALUES (?, 'article_crawl', ?, ?, ?, '', 1, 3, ?, ?, ?)`,
    );

    // 50 newer unread stubs already settled (mix of completed and permanent failure)
    for (let i = 0; i < 50; i += 1) {
      const artId = `art-single-settled-${i}`;
      const ts = now - (i + 1) * 1_000;
      insArticle.run(
        artId,
        `guid-${artId}`,
        `Settled ${i}`,
        `https://starve-single.example/${i}`,
        ts,
        ts,
        ts,
        ts,
      );
      const isPermFail = i % 2 === 0;
      insJob.run(
        `job-single-settled-${i}`,
        isPermFail ? 'failed' : 'completed',
        JSON.stringify({
          articleId: artId,
          feedId: 'feed-starve-single',
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
        }),
        isPermFail
          ? JSON.stringify({ permanent: true, httpStatus: 404 })
          : JSON.stringify({ status: 'unchanged', upgraded: false }),
        ts,
        ts,
        ts,
      );
    }

    // 1 older eligible unread stub behind the 50 settled stubs (limit=25 => candidateLimit=50)
    const olderTs = now - 100_000;
    insArticle.run(
      'art-single-older-eligible',
      'guid-single-older-eligible',
      'Older Eligible',
      'https://starve-single.example/older',
      olderTs,
      olderTs,
      olderTs,
      olderTs,
    );

    expect(
      enqueueUnreadStubCrawlsForFeed('feed-starve-single', {
        now,
        limit: 25,
      }),
    ).toBe(1);

    const queued = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId') AS article_id
         FROM jobs WHERE type = 'article_crawl' AND status = 'queued'`,
      )
      .all();
    expect(queued).toEqual([{ article_id: 'art-single-older-eligible' }]);
  });

  it('excludes active cooldown-blocked failures in SQL before LIMIT and requeues them once cooldown expires', async () => {
    const {
      ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
      enqueueUnreadStubCrawlsForFeed,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-starve-cooldown', 'https://starve-cooldown.example/rss', 'Starve Cooldown', 1, 1, ?, ?)`,
    ).run(now - 200_000, now - 200_000);

    const insArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
       VALUES (?, 'feed-starve-cooldown', ?, ?, ?, 'Short summary', '', 'summary', 0, 0, 0, ?, ?, ?, ?)`,
    );
    const insJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at)
       VALUES (?, 'article_crawl', 'failed', ?, ?, 'HTTP 503', 3, 3, ?, ?, ?)`,
    );

    // 50 newer unread stubs blocked by active transient cooldowns (explicit cooldownUntil and fallback completed_at + transientCooldownMs)
    for (let i = 0; i < 50; i += 1) {
      const artId = `art-cooldown-${i}`;
      const ts = now - (i + 1) * 1_000;
      insArticle.run(
        artId,
        `guid-${artId}`,
        `Cooldown ${i}`,
        `https://starve-cooldown.example/${i}`,
        ts,
        ts,
        ts,
        ts,
      );
      const result =
        i % 2 === 0
          ? JSON.stringify({
              retryable: true,
              httpStatus: 503,
              cooldownUntil: now + 60_000,
            })
          : JSON.stringify({
              retryable: true,
              httpStatus: 503,
            });
      insJob.run(
        `job-cooldown-${i}`,
        JSON.stringify({
          articleId: artId,
          feedId: 'feed-starve-cooldown',
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
        }),
        result,
        now - 10_000,
        now - 10_000,
        now - 10_000,
      );
    }

    // 1 older eligible unread stub behind the 50 cooldown-blocked stubs
    const olderTs = now - 100_000;
    insArticle.run(
      'art-cooldown-older-eligible',
      'guid-cooldown-older-eligible',
      'Older Eligible',
      'https://starve-cooldown.example/older',
      olderTs,
      olderTs,
      olderTs,
      olderTs,
    );

    expect(
      enqueueUnreadStubCrawlsForFeed('feed-starve-cooldown', {
        now,
        limit: 25,
      }),
    ).toBe(1);

    const queuedAtNow = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId') AS article_id
         FROM jobs WHERE type = 'article_crawl' AND status = 'queued'`,
      )
      .all();
    expect(queuedAtNow).toEqual([
      { article_id: 'art-cooldown-older-eligible' },
    ]);

    // After both explicit cooldownUntil (+60s) and fallback transientCooldownMs expire, transient failures requeue
    const afterCooldown = now + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS + 61_000;
    expect(
      enqueueUnreadStubCrawlsForFeed('feed-starve-cooldown', {
        now: afterCooldown,
        limit: 5,
      }),
    ).toBe(5);
  });

  it('excludes settled and cooldown-blocked stubs in multi-feed enqueueUnreadStubCrawlsForFeeds batches', async () => {
    const { enqueueUnreadStubCrawlsForFeeds } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const insFeed = db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, ?)`,
    );
    const insArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'Short summary', '', 'summary', 0, 0, 0, ?, ?, ?, ?)`,
    );
    const insJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at)
       VALUES (?, 'article_crawl', ?, ?, ?, '', 1, 3, ?, ?, ?)`,
    );

    const feedIds = ['feed-multi-starve-a', 'feed-multi-starve-b'];
    for (const feedId of feedIds) {
      insFeed.run(
        feedId,
        `https://${feedId}.example/rss`,
        feedId,
        now - 200_000,
        now - 200_000,
      );

      for (let i = 0; i < 50; i += 1) {
        const artId = `${feedId}-settled-${i}`;
        const ts = now - (i + 1) * 1_000;
        insArticle.run(
          artId,
          feedId,
          `guid-${artId}`,
          `Settled ${i}`,
          `https://${feedId}.example/${i}`,
          ts,
          ts,
          ts,
          ts,
        );
        const isCooldown = i % 2 === 0;
        insJob.run(
          `job-${artId}`,
          isCooldown ? 'failed' : 'completed',
          JSON.stringify({
            articleId: artId,
            feedId,
            cssSelector: '',
            removeSelector: '',
            useProxy: false,
          }),
          isCooldown
            ? JSON.stringify({
                retryable: true,
                httpStatus: 503,
                cooldownUntil: now + 60_000,
              })
            : JSON.stringify({ status: 'upgraded', upgraded: true }),
          ts,
          ts,
          ts,
        );
      }

      const olderTs = now - 100_000;
      insArticle.run(
        `${feedId}-older-eligible`,
        feedId,
        `guid-${feedId}-older-eligible`,
        'Older Eligible',
        `https://${feedId}.example/older`,
        olderTs,
        olderTs,
        olderTs,
        olderTs,
      );
    }

    const totalQueued = enqueueUnreadStubCrawlsForFeeds(
      feedIds.map((feedId) => ({ feedId, limit: 25 })),
      { now },
    );
    expect(totalQueued).toBe(2);

    const queued = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId') AS article_id
         FROM jobs WHERE type = 'article_crawl' AND status = 'queued'
         ORDER BY article_id ASC`,
      )
      .all();
    expect(queued).toEqual([
      { article_id: 'feed-multi-starve-a-older-eligible' },
      { article_id: 'feed-multi-starve-b-older-eligible' },
    ]);
  });

  it('excludes already-authenticated settled stubs during credential recovery with reextractUnauthenticatedCrawls: true', async () => {
    const { enqueueUnreadStubCrawlsForFeed } = await import('./job-queue');
    const { buildStoredFeedCrawlAuthFingerprint } =
      await import('#lib/server/feed-auth.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const cookieHeader = 'session=recovered-valid-token';
    const currentAuthFingerprint = buildStoredFeedCrawlAuthFingerprint({
      cookie_header: cookieHeader,
    });
    expect(currentAuthFingerprint).not.toBe('');

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, cookie_header, created_at, updated_at)
       VALUES ('feed-cred-recovery', 'https://cred-recovery.example/rss', 'Cred Recovery', 1, 1, ?, ?, ?)`,
    ).run(cookieHeader, now - 200_000, now - 200_000);

    const insArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
       VALUES (?, 'feed-cred-recovery', ?, ?, ?, 'Short summary', ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
    );
    const insJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at)
       VALUES (?, 'article_crawl', 'completed', ?, ?, '', 1, 3, ?, ?, ?)`,
    );

    // 50 newer articles already crawled with the CURRENT authFingerprint
    for (let i = 0; i < 50; i += 1) {
      const artId = `art-cred-settled-${i}`;
      const ts = now - (i + 1) * 1_000;
      insArticle.run(
        artId,
        `guid-${artId}`,
        `Authed ${i}`,
        `https://cred-recovery.example/${i}`,
        '<p>Full authenticated body</p>',
        'crawled',
        ts,
        ts,
        ts,
        ts,
      );
      insJob.run(
        `job-cred-settled-${i}`,
        JSON.stringify({
          articleId: artId,
          feedId: 'feed-cred-recovery',
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
          authFingerprint: currentAuthFingerprint,
        }),
        JSON.stringify({ status: 'upgraded', upgraded: true }),
        ts,
        ts,
        ts,
      );
    }

    // 1 older article previously crawled UNAUTHENTICATED (empty authFingerprint) behind the 50 settled articles
    const olderTs = now - 100_000;
    insArticle.run(
      'art-cred-older-unauthed',
      'guid-cred-older-unauthed',
      'Older Unauthed',
      'https://cred-recovery.example/older-unauthed',
      '<p>Paywall teaser</p>',
      'crawled',
      olderTs,
      olderTs,
      olderTs,
      olderTs,
    );
    insJob.run(
      'job-cred-older-unauthed',
      JSON.stringify({
        articleId: 'art-cred-older-unauthed',
        feedId: 'feed-cred-recovery',
        cssSelector: '',
        removeSelector: '',
        useProxy: false,
      }),
      JSON.stringify({ status: 'upgraded', upgraded: true }),
      olderTs,
      olderTs,
      olderTs,
    );

    expect(
      enqueueUnreadStubCrawlsForFeed('feed-cred-recovery', {
        now,
        limit: 25,
        reextractUnauthenticatedCrawls: true,
      }),
    ).toBe(1);

    const queued = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId') AS article_id,
                json_extract(payload, '$.authFingerprint') AS auth_fingerprint
         FROM jobs WHERE type = 'article_crawl' AND status = 'queued'`,
      )
      .all();
    expect(queued).toEqual([
      {
        article_id: 'art-cred-older-unauthed',
        auth_fingerprint: currentAuthFingerprint,
      },
    ]);
  });

  it('runs up to MAX_CONCURRENT_AI_PROCESS ai_process and MAX_CONCURRENT_JEV_PROCESS jev_process jobs concurrently', async () => {
    const {
      enqueueAiProcess,
      enqueueJevProcess,
      runDueJobs,
      JEV_PROCESS_JOB_TYPE,
      MAX_CONCURRENT_AI_PROCESS,
      MAX_CONCURRENT_JEV_PROCESS,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    expect(MAX_CONCURRENT_AI_PROCESS).toBe(3);
    expect(MAX_CONCURRENT_JEV_PROCESS).toBe(2);

    // 1. Verify bounded concurrent ai_process execution (peak === 3)
    jevMocks.isRankingProviderConfigured.mockReturnValue(false);
    let inFlightAi = 0;
    let peakAi = 0;
    const aiGates: Array<() => void> = [];
    let releaseInitialAiWave!: () => void;
    const initialAiWaveReady = new Promise<void>((resolve) => {
      releaseInitialAiWave = resolve;
    });

    aiMocks.processArticle.mockImplementation((async () => {
      inFlightAi += 1;
      peakAi = Math.max(peakAi, inFlightAi);
      if (aiGates.length < MAX_CONCURRENT_AI_PROCESS) {
        await new Promise<void>((resolve) => {
          aiGates.push(resolve);
          if (aiGates.length === MAX_CONCURRENT_AI_PROCESS) {
            releaseInitialAiWave();
          }
        });
      }
      inFlightAi -= 1;
    }) as () => Promise<void>);

    for (let i = 1; i <= 5; i += 1) {
      enqueueAiProcess(`conc-ai-${i}`);
    }

    const aiRunPromise = runDueJobs({ maxJobs: 10 });
    await initialAiWaveReady;
    expect(inFlightAi).toBe(MAX_CONCURRENT_AI_PROCESS);
    for (const release of aiGates) release();
    const aiResult = await aiRunPromise;

    expect(aiResult.completed).toBe(5);
    expect(peakAi).toBe(MAX_CONCURRENT_AI_PROCESS);

    // 2. Verify bounded concurrent jev_process execution (peak === 2)
    jevMocks.isRankingProviderConfigured.mockReturnValue(true);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-conc-jev',
      'https://conc-jev.example/rss',
      'Conc Jev',
      now,
      now,
    );
    for (let i = 1; i <= 4; i += 1) {
      const id = `conc-jev-${i}`;
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, content, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-conc-jev',
        `https://conc-jev.example/${id}`,
        `Story ${id}`,
        'Readable content.',
        now,
        now,
        now,
      );
      expect(enqueueJevProcess(id, { now: now + i })).not.toBeNull();
    }

    let inFlightJev = 0;
    let peakJev = 0;
    const jevGates: Array<() => void> = [];
    let releaseInitialJevWave!: () => void;
    const initialJevWaveReady = new Promise<void>((resolve) => {
      releaseInitialJevWave = resolve;
    });

    jevMocks.processJevArticle.mockImplementation((async () => {
      inFlightJev += 1;
      peakJev = Math.max(peakJev, inFlightJev);
      if (jevGates.length < MAX_CONCURRENT_JEV_PROCESS) {
        await new Promise<void>((resolve) => {
          jevGates.push(resolve);
          if (jevGates.length === MAX_CONCURRENT_JEV_PROCESS) {
            releaseInitialJevWave();
          }
        });
      }
      inFlightJev -= 1;
    }) as () => Promise<undefined>);

    const jevRunPromise = runDueJobs({
      types: [JEV_PROCESS_JOB_TYPE],
      now: now + 100,
      maxJobs: 10,
    });
    await initialJevWaveReady;
    expect(inFlightJev).toBe(MAX_CONCURRENT_JEV_PROCESS);
    for (const release of jevGates) release();
    const jevResult = await jevRunPromise;

    expect(jevResult.completed).toBe(4);
    expect(peakJev).toBe(MAX_CONCURRENT_JEV_PROCESS);
  });

  it('prioritizes interactive and manual ai_process jobs ahead of queued background jobs on open slots', async () => {
    const {
      enqueueAiProcess,
      runDueJobs,
      wakeActiveWorker,
      AI_PROCESS_JOB_TYPE,
      MAX_CONCURRENT_AI_PROCESS,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 30_000_000;

    jevMocks.isRankingProviderConfigured.mockReturnValue(false);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-prio', 'https://prio.example/rss', 'Priority Feed', now, now);

    const startedOrder: string[] = [];
    const gates = new Map<string, () => void>();
    const waiters = new Map<string, () => void>();

    function waitForStart(articleId: string): Promise<void> {
      if (startedOrder.includes(articleId)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        waiters.set(articleId, resolve);
      });
    }

    aiMocks.processArticle.mockImplementation((async (articleId?: string) => {
      const id = articleId ?? '';
      startedOrder.push(id);
      waiters.get(id)?.();
      waiters.delete(id);
      await new Promise<void>((resolve) => {
        gates.set(id, resolve);
      });
    }) as () => Promise<void>);

    // Fill all 3 concurrent AI slots with background jobs and leave 2 background jobs queued on the same feed.
    for (let i = 1; i <= MAX_CONCURRENT_AI_PROCESS + 2; i += 1) {
      enqueueAiProcess(`bg-${i}`, { feedId: 'feed-prio', now: now + i });
    }

    const runPromise = runDueJobs({ now: now + 100, maxJobs: 10 });
    await Promise.all([
      waitForStart('bg-1'),
      waitForStart('bg-2'),
      waitForStart('bg-3'),
    ]);

    // Enqueue interactive and manual jobs on the SAME feed after the queued background jobs.
    enqueueAiProcess('interactive-1', {
      feedId: 'feed-prio',
      now: now + 50,
      interactive: true,
    });
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES (?, ?, 'queued', ?, 0, 3, ?)`,
    ).run(
      'manual-job-1',
      AI_PROCESS_JOB_TYPE,
      JSON.stringify({
        articleId: 'manual-1',
        feedId: 'feed-prio',
        manual: true,
      }),
      now + 51,
    );
    wakeActiveWorker();

    // Free two slots while bg-1 remains stalled; interactive-1 and manual-1 must claim them ahead of bg-4 and bg-5.
    gates.get('bg-2')?.();
    gates.get('bg-3')?.();
    await Promise.all([
      waitForStart('interactive-1'),
      waitForStart('manual-1'),
    ]);

    expect(startedOrder.slice(0, 5)).toEqual([
      'bg-1',
      'bg-2',
      'bg-3',
      'interactive-1',
      'manual-1',
    ]);
    // bg-1 is still stalled while interactive-1 and manual-1 already started.
    expect(startedOrder).not.toContain('bg-4');

    // Release remaining jobs so runDueJobs completes cleanly.
    gates.get('interactive-1')?.();
    gates.get('manual-1')?.();
    await Promise.all([waitForStart('bg-4'), waitForStart('bg-5')]);
    gates.get('bg-4')?.();
    gates.get('bg-5')?.();
    gates.get('bg-1')?.();

    const result = await runPromise;
    expect(result.completed).toBe(MAX_CONCURRENT_AI_PROCESS + 4);
  });

  it('prevents concurrent same-article ai_process or jev_process execution and defers jev_process behind active ai_process', async () => {
    const {
      enqueueAiProcess,
      enqueueJevProcess,
      getJob,
      runDueJobs,
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 40_000_000;

    // 1. Two queued ai_process jobs for the same article never run concurrently,
    // while a distinct article can run concurrently in another slot.
    jevMocks.isRankingProviderConfigured.mockReturnValue(false);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES (?, ?, 'queued', ?, 0, 3, ?)`,
    ).run(
      'dup-ai-1',
      AI_PROCESS_JOB_TYPE,
      JSON.stringify({ articleId: 'same-ai-art' }),
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES (?, ?, 'queued', ?, 0, 3, ?)`,
    ).run(
      'dup-ai-2',
      AI_PROCESS_JOB_TYPE,
      JSON.stringify({ articleId: 'same-ai-art' }),
      now + 1,
    );
    enqueueAiProcess('other-ai-art', { now: now + 2 });

    const activeAiByArticle = new Map<string, number>();
    let maxSameArticleAi = 0;
    let peakTotalAi = 0;
    let totalActiveAi = 0;
    let releaseFirstSameAi!: () => void;
    let firstSameAiBlocked = false;
    let bothDistinctActive!: () => void;
    const distinctReady = new Promise<void>((resolve) => {
      bothDistinctActive = resolve;
    });

    aiMocks.processArticle.mockImplementation((async (articleId?: string) => {
      const id = articleId ?? '';
      totalActiveAi += 1;
      peakTotalAi = Math.max(peakTotalAi, totalActiveAi);
      const nextCount = (activeAiByArticle.get(id) ?? 0) + 1;
      activeAiByArticle.set(id, nextCount);
      maxSameArticleAi = Math.max(maxSameArticleAi, nextCount);
      if (id === 'same-ai-art' && !firstSameAiBlocked) {
        firstSameAiBlocked = true;
        await new Promise<void>((resolve) => {
          releaseFirstSameAi = resolve;
        });
      } else if (id === 'other-ai-art') {
        bothDistinctActive();
      }
      activeAiByArticle.set(id, (activeAiByArticle.get(id) ?? 1) - 1);
      totalActiveAi -= 1;
    }) as () => Promise<void>);

    const aiDupRun = runDueJobs({ now: now + 10, maxJobs: 10 });
    await distinctReady;
    // Wait a tick to ensure dup-ai-2 is not claimed while dup-ai-1 is still active.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(maxSameArticleAi).toBe(1);
    releaseFirstSameAi();
    const aiDupRes = await aiDupRun;
    expect(aiDupRes.completed).toBe(3);
    expect(maxSameArticleAi).toBe(1);
    expect(peakTotalAi).toBe(2);

    // 2. Two queued jev_process jobs for the same article never run concurrently,
    // and jev_process never runs concurrently with an active ai_process for the same article.
    jevMocks.isRankingProviderConfigured.mockReturnValue(true);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-overlap', 'https://overlap.example/rss', 'Overlap', now, now);
    for (const id of ['same-jev-art', 'overlap-art']) {
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, content, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-overlap',
        `https://overlap.example/${id}`,
        `Story ${id}`,
        'Readable content.',
        now,
        now,
        now,
      );
    }
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES (?, ?, 'queued', ?, 0, 4, ?)`,
    ).run(
      'dup-jev-1',
      JEV_PROCESS_JOB_TYPE,
      JSON.stringify({ articleId: 'same-jev-art', feedId: 'feed-overlap' }),
      now + 20,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES (?, ?, 'queued', ?, 0, 4, ?)`,
    ).run(
      'dup-jev-2',
      JEV_PROCESS_JOB_TYPE,
      JSON.stringify({ articleId: 'same-jev-art', feedId: 'feed-overlap' }),
      now + 21,
    );
    const overlapAiJob = enqueueAiProcess('overlap-art', {
      feedId: 'feed-overlap',
      now: now + 22,
    })!;
    const overlapJevJob = enqueueJevProcess('overlap-art', {
      feedId: 'feed-overlap',
      now: now + 23,
    })!;
    expect(overlapJevJob).not.toBeNull();

    const activeJevByArticle = new Map<string, number>();
    let maxSameArticleJev = 0;
    let overlapAiActive = false;
    let overlapJevRanWhileAiActive = false;
    let releaseOverlapAi!: () => void;
    let overlapAiStarted!: () => void;
    const overlapAiReady = new Promise<void>((resolve) => {
      overlapAiStarted = resolve;
    });
    let releaseFirstSameJev!: () => void;
    let firstSameJevBlocked = false;
    let firstSameJevStarted!: () => void;
    const firstSameJevReady = new Promise<void>((resolve) => {
      firstSameJevStarted = resolve;
    });

    aiMocks.processArticle.mockImplementation((async (articleId?: string) => {
      if (articleId === 'overlap-art') {
        overlapAiActive = true;
        overlapAiStarted();
        await new Promise<void>((resolve) => {
          releaseOverlapAi = resolve;
        });
        overlapAiActive = false;
      }
    }) as () => Promise<void>);

    jevMocks.processJevArticle.mockImplementation((async (
      articleId?: string,
    ) => {
      const id = articleId ?? '';
      if (id === 'overlap-art' && overlapAiActive) {
        overlapJevRanWhileAiActive = true;
      }
      const nextCount = (activeJevByArticle.get(id) ?? 0) + 1;
      activeJevByArticle.set(id, nextCount);
      maxSameArticleJev = Math.max(maxSameArticleJev, nextCount);
      if (id === 'same-jev-art' && !firstSameJevBlocked) {
        firstSameJevBlocked = true;
        firstSameJevStarted();
        await new Promise<void>((resolve) => {
          releaseFirstSameJev = resolve;
        });
      }
      activeJevByArticle.set(id, (activeJevByArticle.get(id) ?? 1) - 1);
    }) as () => Promise<undefined>);

    const overlapRun = runDueJobs({ now: now + 30, maxJobs: 10 });
    await Promise.all([overlapAiReady, firstSameJevReady]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(maxSameArticleJev).toBe(1);
    expect(overlapJevRanWhileAiActive).toBe(false);
    releaseOverlapAi();
    releaseFirstSameJev();
    const overlapRes = await overlapRun;
    expect(overlapRes.completed).toBeGreaterThanOrEqual(4);
    expect(getJob('dup-jev-1')?.status).toBe('completed');
    expect(getJob('dup-jev-2')?.status).toBe('completed');
    expect(getJob(overlapAiJob.id)?.status).toBe('completed');
    expect(getJob(overlapJevJob.id)?.status).toBe('completed');
    expect(maxSameArticleJev).toBe(1);
    expect(overlapJevRanWhileAiActive).toBe(false);
  });

  it('decrements activeAiCount and activeJevCount accurately on mid-run lease recovery without underflow', async () => {
    const {
      enqueueAiProcess,
      enqueueJevProcess,
      runDueJobs,
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
      AI_PROCESS_LEASE_MS,
      JEV_PROCESS_LEASE_MS,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    let currentNow = 50_000_000;
    const dateNowSpy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => currentNow);

    try {
      // 1. Mid-run lease recovery for ai_process with multiple slots active
      jevMocks.isRankingProviderConfigured.mockReturnValue(false);
      const aiGates = new Map<string, () => void>();
      const aiWaiters = new Map<string, () => void>();
      const aiStarted: string[] = [];

      function waitForAi(id: string): Promise<void> {
        if (aiStarted.includes(id)) return Promise.resolve();
        return new Promise<void>((resolve) => {
          aiWaiters.set(id, resolve);
        });
      }

      aiMocks.processArticle.mockImplementation((async (articleId?: string) => {
        const id = articleId ?? '';
        aiStarted.push(id);
        aiWaiters.get(id)?.();
        aiWaiters.delete(id);
        if (id === 'ai-after') return;
        await new Promise<void>((resolve) => {
          aiGates.set(id, resolve);
        });
      }) as () => Promise<void>);

      enqueueAiProcess('ai-hung', { now: currentNow });
      enqueueAiProcess('ai-ok-1', { now: currentNow + 1 });
      enqueueAiProcess('ai-ok-2', { now: currentNow + 2 });
      enqueueAiProcess('ai-after', { now: currentNow + 3 });

      currentNow += 10;
      const aiRun = runDueJobs({
        types: [AI_PROCESS_JOB_TYPE],
        maxJobs: 10,
      });
      await Promise.all([
        waitForAi('ai-hung'),
        waitForAi('ai-ok-1'),
        waitForAi('ai-ok-2'),
      ]);

      // Expire leases and finish ai-ok-1 so the loop triggers mid-run lease recovery.
      currentNow += AI_PROCESS_LEASE_MS + 1_000;
      aiGates.get('ai-ok-1')?.();
      await waitForAi('ai-after');
      aiGates.get('ai-ok-2')?.();
      const aiRes = await aiRun;
      // Late settlement of the recovered hung task must not throw or underflow.
      aiGates.get('ai-hung')?.();

      expect(aiRes.recovered.jobsRequeued).toBeGreaterThanOrEqual(1);
      expect(aiStarted).toContain('ai-after');

      // 2. Mid-run lease recovery for jev_process with multiple slots active
      aiMocks.processArticle.mockReset().mockResolvedValue(undefined);
      jevMocks.isRankingProviderConfigured.mockReturnValue(true);
      currentNow = 60_000_000;
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-lease-jev',
        'https://lease-jev.example/rss',
        'Lease Jev',
        currentNow,
        currentNow,
      );
      for (const id of ['jev-hung', 'jev-ok', 'jev-after']) {
        db.prepare(
          'INSERT INTO articles (id, feed_id, url, title, content, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          id,
          'feed-lease-jev',
          `https://lease-jev.example/${id}`,
          `Story ${id}`,
          'Readable content.',
          currentNow,
          currentNow,
          currentNow,
        );
      }

      const jevGates = new Map<string, () => void>();
      const jevWaiters = new Map<string, () => void>();
      const jevStarted: string[] = [];

      function waitForJev(id: string): Promise<void> {
        if (jevStarted.includes(id)) return Promise.resolve();
        return new Promise<void>((resolve) => {
          jevWaiters.set(id, resolve);
        });
      }

      jevMocks.processJevArticle.mockImplementation((async (
        articleId?: string,
      ) => {
        const id = articleId ?? '';
        jevStarted.push(id);
        jevWaiters.get(id)?.();
        jevWaiters.delete(id);
        if (id === 'jev-after') return;
        await new Promise<void>((resolve) => {
          jevGates.set(id, resolve);
        });
      }) as () => Promise<undefined>);

      expect(enqueueJevProcess('jev-hung', { now: currentNow })).not.toBeNull();
      expect(
        enqueueJevProcess('jev-ok', { now: currentNow + 1 }),
      ).not.toBeNull();
      expect(
        enqueueJevProcess('jev-after', { now: currentNow + 2 }),
      ).not.toBeNull();

      currentNow += 10;
      const jevRun = runDueJobs({
        types: [JEV_PROCESS_JOB_TYPE],
        maxJobs: 10,
      });
      await Promise.all([waitForJev('jev-hung'), waitForJev('jev-ok')]);

      currentNow += JEV_PROCESS_LEASE_MS + 1_000;
      jevGates.get('jev-ok')?.();
      await waitForJev('jev-after');
      const jevRes = await jevRun;
      jevGates.get('jev-hung')?.();

      expect(jevRes.recovered.jobsRequeued).toBeGreaterThanOrEqual(1);
      expect(jevStarted).toContain('jev-after');
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('blocks subsequent claims after HTTP 429 cooldown while letting already in-flight concurrent jobs finish', async () => {
    const {
      enqueueAiProcess,
      enqueueJevProcess,
      getJob,
      getProviderCooldown,
      runDueJobs,
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
      MAX_CONCURRENT_AI_PROCESS,
      MAX_CONCURRENT_JEV_PROCESS,
    } = await import('./job-queue');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 70_000_000;
    const retryAt = now + 90_000;

    // 1. AI lane: 3 in-flight, slot 1 gets 429, slots 2 & 3 finish normally, jobs 4 & 5 stay queued.
    jevMocks.isRankingProviderConfigured.mockReturnValue(false);
    const aiResolvers: Array<() => void> = [];
    let aiWaveReady!: () => void;
    const allAiInFlight = new Promise<void>((resolve) => {
      aiWaveReady = resolve;
    });
    let aiCalls = 0;

    aiMocks.processArticle.mockImplementation((async (articleId?: string) => {
      aiCalls += 1;
      await new Promise<void>((resolve) => {
        aiResolvers.push(resolve);
        if (aiResolvers.length === MAX_CONCURRENT_AI_PROCESS) aiWaveReady();
      });
      if (articleId === 'ai-429-1') {
        throw new ProviderHttpError('Too many requests', 429, retryAt);
      }
    }) as () => Promise<void>);

    const aiJobs = Array.from(
      { length: MAX_CONCURRENT_AI_PROCESS + 2 },
      (_, i) => enqueueAiProcess(`ai-429-${i + 1}`, { now: now + i })!,
    );
    const aiRun = runDueJobs({ now: now + 10, maxJobs: 10 });
    await allAiInFlight;
    // Settle slot 1 with 429 first so cooldown is persisted before slots 2 & 3 release.
    aiResolvers[0]();
    await new Promise((resolve) => setTimeout(resolve, 10));
    aiResolvers[1]();
    aiResolvers[2]();
    await aiRun;

    expect(aiCalls).toBe(MAX_CONCURRENT_AI_PROCESS);
    expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now + 10)).toBe(
      retryAt,
    );
    expect(getJob(aiJobs[0].id)).toMatchObject({
      status: 'queued',
      attempts: 1,
    });
    expect(getJob(aiJobs[1].id)?.status).toBe('completed');
    expect(getJob(aiJobs[2].id)?.status).toBe('completed');
    expect(getJob(aiJobs[3].id)).toMatchObject({
      status: 'queued',
      attempts: 0,
    });
    expect(getJob(aiJobs[4].id)).toMatchObject({
      status: 'queued',
      attempts: 0,
    });

    // 2. Jev lane: 2 in-flight, slot 1 gets 429, slot 2 finishes normally, jobs 3 & 4 stay queued.
    jevMocks.isRankingProviderConfigured.mockReturnValue(true);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-429-jev', 'https://429-jev.example/rss', '429 Jev', now, now);
    const jevJobs = Array.from(
      { length: MAX_CONCURRENT_JEV_PROCESS + 2 },
      (_, i) => {
        const id = `jev-429-${i + 1}`;
        db.prepare(
          'INSERT INTO articles (id, feed_id, url, title, content, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          id,
          'feed-429-jev',
          `https://429-jev.example/${id}`,
          `Story ${id}`,
          'Readable content.',
          now,
          now,
          now,
        );
        return enqueueJevProcess(id, { now: now + i })!;
      },
    );

    const jevResolvers: Array<() => void> = [];
    let jevWaveReady!: () => void;
    const allJevInFlight = new Promise<void>((resolve) => {
      jevWaveReady = resolve;
    });
    let jevCalls = 0;

    jevMocks.processJevArticle.mockImplementation((async (
      articleId?: string,
    ) => {
      jevCalls += 1;
      await new Promise<void>((resolve) => {
        jevResolvers.push(resolve);
        if (jevResolvers.length === MAX_CONCURRENT_JEV_PROCESS) jevWaveReady();
      });
      if (articleId === 'jev-429-1') {
        throw new ProviderHttpError('Ranking rate limited', 429, retryAt);
      }
    }) as () => Promise<undefined>);

    const jevRun = runDueJobs({
      types: [JEV_PROCESS_JOB_TYPE],
      now: now + 10,
      maxJobs: 10,
    });
    await allJevInFlight;
    jevResolvers[0]();
    await new Promise((resolve) => setTimeout(resolve, 10));
    jevResolvers[1]();
    await jevRun;

    expect(jevCalls).toBe(MAX_CONCURRENT_JEV_PROCESS);
    expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, now + 10)).toBe(
      retryAt,
    );
    expect(getJob(jevJobs[0].id)).toMatchObject({
      status: 'queued',
      attempts: 1,
    });
    expect(getJob(jevJobs[1].id)?.status).toBe('completed');
    expect(getJob(jevJobs[2].id)).toMatchObject({
      status: 'queued',
      attempts: 0,
    });
    expect(getJob(jevJobs[3].id)).toMatchObject({
      status: 'queued',
      attempts: 0,
    });
  });

  it('benchmark: drains 25-article AI wave, unblocks interactive open behind a stalled job, and halves 4-article Jev batch time', async () => {
    const {
      enqueueAiProcess,
      enqueueJevProcess,
      runDueJobs,
      wakeActiveWorker,
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
      MAX_CONCURRENT_AI_PROCESS,
      MAX_CONCURRENT_JEV_PROCESS,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    // Deterministic 100:1 scaled async simulation:
    // 2s simulated = 20ms, 20s simulated = 200ms (serial 25-article wave = 680ms, concurrent-3 ~ 240ms).
    const scaleMs = 10; // 1 simulated second = 10ms
    const nowMs = () => Number(process.hrtime.bigint() / 1_000_000n);

    // 1. 25-article AI backfill wave (24 x 2s + 1 x 20s tail)
    jevMocks.isRankingProviderConfigured.mockReturnValue(false);
    let aiInFlight = 0;
    let peakAi = 0;
    aiMocks.processArticle.mockImplementation((async (articleId?: string) => {
      aiInFlight += 1;
      peakAi = Math.max(peakAi, aiInFlight);
      const delayMs = articleId === 'bench-ai-1' ? 20 * scaleMs : 2 * scaleMs;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      aiInFlight -= 1;
    }) as () => Promise<void>);

    for (let i = 1; i <= 25; i += 1) {
      enqueueAiProcess(`bench-ai-${i}`);
    }
    const aiStart = nowMs();
    const aiWaveRes = await runDueJobs({
      types: [AI_PROCESS_JOB_TYPE],
      maxJobs: 30,
    });
    const aiElapsedMs = nowMs() - aiStart;

    expect(aiWaveRes.completed).toBe(25);
    expect(peakAi).toBe(MAX_CONCURRENT_AI_PROCESS);
    // Serial would take (20 + 24*2) * 10ms = 680ms; concurrent-3 finishes well below 500ms.
    expect(aiElapsedMs).toBeLessThan(500);

    // 2. Interactive article open behind one stalled 30s background AI job starts immediately
    let releaseStalled!: () => void;
    let stalledStarted!: () => void;
    const stalledReady = new Promise<void>((resolve) => {
      stalledStarted = resolve;
    });
    let interactiveStartedBeforeStalledFinished = false;
    let stalledFinished = false;

    aiMocks.processArticle.mockImplementation((async (articleId?: string) => {
      if (articleId === 'bench-stalled-bg') {
        stalledStarted();
        await new Promise<void>((resolve) => {
          releaseStalled = resolve;
        });
        stalledFinished = true;
        return;
      }
      if (articleId === 'bench-interactive-open') {
        interactiveStartedBeforeStalledFinished = !stalledFinished;
        releaseStalled();
      }
    }) as () => Promise<void>);

    enqueueAiProcess('bench-stalled-bg');
    const interactiveRun = runDueJobs({
      types: [AI_PROCESS_JOB_TYPE],
      maxJobs: 5,
    });
    await stalledReady;
    enqueueAiProcess('bench-interactive-open', { interactive: true });
    wakeActiveWorker();
    const interactiveRes = await interactiveRun;

    expect(interactiveRes.completed).toBe(2);
    expect(interactiveStartedBeforeStalledFinished).toBe(true);

    // 3. 4-article Jev ranking batch (4 x 2s)
    jevMocks.isRankingProviderConfigured.mockReturnValue(true);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-bench-jev',
      'https://bench-jev.example/rss',
      'Bench Jev',
      now,
      now,
    );
    for (let i = 1; i <= 4; i += 1) {
      const id = `bench-jev-${i}`;
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, content, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-bench-jev',
        `https://bench-jev.example/${id}`,
        `Story ${id}`,
        'Readable content.',
        now,
        now,
        now,
      );
      expect(enqueueJevProcess(id, { now: now + i })).not.toBeNull();
    }

    let jevInFlight = 0;
    let peakJev = 0;
    jevMocks.processJevArticle.mockImplementation((async () => {
      jevInFlight += 1;
      peakJev = Math.max(peakJev, jevInFlight);
      await new Promise((resolve) => setTimeout(resolve, 2 * scaleMs));
      jevInFlight -= 1;
    }) as () => Promise<undefined>);

    const jevStart = nowMs();
    const jevRes = await runDueJobs({
      types: [JEV_PROCESS_JOB_TYPE],
      now: now + 100,
      maxJobs: 10,
    });
    const jevElapsedMs = nowMs() - jevStart;

    expect(jevRes.completed).toBe(4);
    expect(peakJev).toBe(MAX_CONCURRENT_JEV_PROCESS);
    // Serial would take 4 * 20ms = 80ms; concurrent-2 takes ~40ms (generous CI margin < 120ms while peakJev === 2 enforces parallelism).
    expect(jevElapsedMs).toBeLessThan(120);
  });

  it('moves AI and Jev backfill candidate scans outside IMMEDIATE locks, uses partial indexes, revalidates concurrent mutations, and clears cooldown on secret rotation with zero candidates', async () => {
    const { enqueueAiBackfill, enqueueJevBackfill, refillAiBackfillWave } =
      await import('./job-queue');
    const { AI_SECRET_KEY_FINGERPRINT_SETTING, getAiSecretKeyFingerprint } =
      await import('#lib/server/ai/credentials.ts');
    const { clearPersistedPromptSnapshots } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    clearPersistedPromptSnapshots(db);
    const now = 950_000_000;
    const prevJevApiKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'test-jev-lock-key';

    db.prepare(
      `INSERT INTO provider_configs (
         id, provider_id, model_id, api_key_encrypted, api_key_nonce,
         custom_base_url, enabled, created_at, updated_at
       ) VALUES ('lock-ai-prov', 'openai', 'gpt-4o-mini', '', '', 'http://127.0.0.1:11434/v1', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', 'true', ?), ('ranking_provider', 'jev', ?)`,
    ).run(now, now);

    // Pre-seed current secret fingerprint so steady-state idle calls need 0 writes.
    const currentFp = getAiSecretKeyFingerprint();
    if (currentFp) {
      db.prepare(
        `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
         VALUES (?, ?, ?)`,
      ).run(AI_SECRET_KEY_FINGERPRINT_SETTING, currentFp, now);
    }

    const insertFeed = db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES (?, ?, ?, 1, 0, ?, ?)`,
    );
    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, rejected, thumbs_down, jev_score,
         published_at, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'full', ?, ?, 0, 0, 0, ?, ?, ?, ?, ?)`,
    );
    const insertReadyMeta = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES (?, ?, 'Ready summary', 'ready', ?, ?)`,
    );

    db.transaction(() => {
      for (let f = 0; f < 3; f += 1) {
        insertFeed.run(
          `lock-feed-${f}`,
          `https://lock-${f}.example/rss.xml`,
          `Lock Feed ${f}`,
          now,
          now,
        );
        for (let i = 0; i < 30; i += 1) {
          const id = `lock-hist-${f}-${i}`;
          const ts = now - (i + 10) * 1_000 - f;
          insertArticle.run(
            id,
            `lock-feed-${f}`,
            `https://lock-${f}.example/hist/${i}`,
            `Historical ${f}-${i}`,
            'Historical summary',
            '<p>Historical body text.</p>',
            1,
            0,
            0.7,
            ts,
            ts,
            now,
            now,
          );
          insertReadyMeta.run(`meta-${id}`, id, now - 5_000, now - 5_000);
        }
      }
    })();

    const origTx = db.transaction.bind(db);
    const origPrepare = db.prepare.bind(db);
    let immediateLocks = 0;
    let inImmediate = false;
    let candidateScanInsideImmediate = false;
    let beforeImmediateHook: (() => void) | null = null;
    const aiPlans: string[][] = [];
    const jevPlans: string[][] = [];

    const txSpy = vi.spyOn(db, 'transaction').mockImplementation(((
      fn: (...args: unknown[]) => unknown,
    ) => {
      const wrapped = origTx(fn);
      const wrapper = ((...args: unknown[]) =>
        wrapped(...args)) as typeof wrapped;
      wrapper.deferred = wrapped.deferred.bind(wrapped);
      wrapper.exclusive = wrapped.exclusive.bind(wrapped);
      wrapper.immediate = ((...args: unknown[]) => {
        if (beforeImmediateHook) {
          const hook = beforeImmediateHook;
          beforeImmediateHook = null;
          hook();
        }
        immediateLocks += 1;
        inImmediate = true;
        try {
          return wrapped.immediate(...args);
        } finally {
          inImmediate = false;
        }
      }) as typeof wrapped.immediate;
      return wrapper;
    }) as typeof db.transaction);

    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const trimmed = sql.trim();
      const stmt = origPrepare(sql);
      const isAiCandidateQuery =
        !trimmed.startsWith('EXPLAIN') &&
        trimmed.includes('priority_tier') &&
        trimmed.includes('UNION ALL');
      const isJevCandidateQuery =
        !trimmed.startsWith('EXPLAIN') &&
        trimmed.includes('active_jev_counts') &&
        trimmed.includes('feed_rank');
      if (isAiCandidateQuery || isJevCandidateQuery) {
        const eqpStmt = origPrepare(`EXPLAIN QUERY PLAN ${sql}`);
        return new Proxy(stmt, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (prop === 'all') {
              return (...args: unknown[]) => {
                if (inImmediate) {
                  candidateScanInsideImmediate = true;
                }
                const details = (
                  eqpStmt.all(...args) as Array<{ detail: string }>
                ).map((entry) => entry.detail);
                if (isAiCandidateQuery) aiPlans.push(details);
                if (isJevCandidateQuery) jevPlans.push(details);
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
      // 1. Idle AI and Jev backfills take ZERO IMMEDIATE locks and use partial indexes (before & after ANALYZE).
      for (const phase of ['pre-analyze', 'post-analyze'] as const) {
        if (phase === 'post-analyze') db.exec('ANALYZE');
        immediateLocks = 0;
        aiPlans.length = 0;
        jevPlans.length = 0;
        expect(refillAiBackfillWave({ now })).toBe(0);
        expect(enqueueJevBackfill({ now })).toBe(0);
        expect(immediateLocks).toBe(0);
        expect(candidateScanInsideImmediate).toBe(false);
        expect(aiPlans.length).toBe(1);
        expect(
          aiPlans[0].some((d) => d.includes('idx_articles_ai_unread_backfill')),
        ).toBe(true);
        expect(aiPlans[0].some((d) => /^SCAN a$/.test(d))).toBe(false);
        expect(jevPlans.length).toBe(1);
        expect(
          jevPlans[0].some((d) => d.includes('idx_articles_jev_feed_backfill')),
        ).toBe(true);
        expect(
          jevPlans[0].some((d) => d.includes('MATERIALIZE active_jev_counts')),
        ).toBe(true);
        expect(jevPlans[0].some((d) => /^SCAN a$/.test(d))).toBe(false);
      }

      // 2. Secret fingerprint change with ZERO candidates still clears stale cooldown and persists new fingerprint.
      db.prepare(
        `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
         VALUES (?, 'stale-secret-fp', ?),
                ('provider_cooldown_ai_process', ?, ?),
                ('provider_cooldown_ai_process_secret_fingerprint', 'stale-secret-fp', ?)`,
      ).run(
        AI_SECRET_KEY_FINGERPRINT_SETTING,
        now,
        String(now + 60_000),
        now,
        now,
      );
      immediateLocks = 0;
      expect(enqueueAiBackfill({ now, limit: 10 })).toBe(0);
      expect(immediateLocks).toBe(1);
      expect(
        db
          .prepare(
            "SELECT key FROM app_settings WHERE key IN ('provider_cooldown_ai_process', 'provider_cooldown_ai_process_secret_fingerprint')",
          )
          .all(),
      ).toEqual([]);
      expect(
        db
          .prepare('SELECT value FROM app_settings WHERE key = ?')
          .get(AI_SECRET_KEY_FINGERPRINT_SETTING),
      ).toEqual({ value: currentFp });

      // 3. Active AI backfill runs candidate scan outside IMMEDIATE and skips concurrently read row on point revalidation.
      insertArticle.run(
        'lock-ai-f0-newest',
        'lock-feed-0',
        'https://lock-0.example/ai-1',
        'AI F0 Newest',
        'Readable AI summary 1',
        '<p>Readable AI content 1.</p>',
        0,
        0,
        0.5,
        now,
        now,
        now,
        now,
      );
      insertArticle.run(
        'lock-ai-f1-newest',
        'lock-feed-1',
        'https://lock-1.example/ai-2',
        'AI F1 Newest',
        'Readable AI summary 2',
        '<p>Readable AI content 2.</p>',
        0,
        0,
        0.5,
        now - 100,
        now - 100,
        now,
        now,
      );
      insertArticle.run(
        'lock-ai-f0-second',
        'lock-feed-0',
        'https://lock-0.example/ai-3',
        'AI F0 Second',
        'Readable AI summary 3',
        '<p>Readable AI content 3.</p>',
        0,
        0,
        0.5,
        now - 200,
        now - 200,
        now,
        now,
      );

      immediateLocks = 0;
      candidateScanInsideImmediate = false;
      beforeImmediateHook = () => {
        // Simulate concurrent user marking the top candidate read between read and write phases.
        db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run(
          'lock-ai-f0-newest',
        );
      };
      expect(enqueueAiBackfill({ now, limit: 2 })).toBe(2);
      expect(immediateLocks).toBe(1);
      expect(candidateScanInsideImmediate).toBe(false);
      expect(
        db
          .prepare(
            `SELECT json_extract(payload, '$.articleId') AS article_id
             FROM jobs WHERE type = 'ai_process' AND status = 'queued'
             ORDER BY rowid ASC`,
          )
          .all(),
      ).toEqual([
        { article_id: 'lock-ai-f1-newest' },
        { article_id: 'lock-ai-f0-second' },
      ]);

      // 4. Active Jev backfill runs candidate scan outside IMMEDIATE, preserves feed interleaving,
      //    and skips a concurrently scored row during point revalidation.
      db.exec(`DELETE FROM jobs WHERE type = 'ai_process'`);
      insertArticle.run(
        'lock-jev-f0-newest',
        'lock-feed-0',
        'https://lock-0.example/jev-1',
        'Jev F0 Newest',
        'Summary',
        '<p>Body</p>',
        0,
        0,
        null,
        now,
        now,
        now,
        now,
      );
      insertArticle.run(
        'lock-jev-f1-newest',
        'lock-feed-1',
        'https://lock-1.example/jev-2',
        'Jev F1 Newest',
        'Summary',
        '<p>Body</p>',
        0,
        0,
        null,
        now - 100,
        now - 100,
        now,
        now,
      );
      insertArticle.run(
        'lock-jev-f2-newest',
        'lock-feed-2',
        'https://lock-2.example/jev-3',
        'Jev F2 Newest',
        'Summary',
        '<p>Body</p>',
        0,
        0,
        null,
        now - 200,
        now - 200,
        now,
        now,
      );
      insertReadyMeta.run('meta-jev-1', 'lock-jev-f0-newest', now, now);
      insertReadyMeta.run('meta-jev-2', 'lock-jev-f1-newest', now, now);
      insertReadyMeta.run('meta-jev-3', 'lock-jev-f2-newest', now, now);

      immediateLocks = 0;
      candidateScanInsideImmediate = false;
      beforeImmediateHook = () => {
        // Simulate concurrent worker scoring the top Jev candidate before IMMEDIATE starts.
        db.prepare('UPDATE articles SET jev_score = 0.91 WHERE id = ?').run(
          'lock-jev-f0-newest',
        );
      };
      expect(enqueueJevBackfill({ now, limit: 2 })).toBe(2);
      expect(immediateLocks).toBe(1);
      expect(candidateScanInsideImmediate).toBe(false);
      expect(
        db
          .prepare(
            `SELECT json_extract(payload, '$.articleId') AS article_id
             FROM jobs WHERE type = 'jev_process' AND status = 'queued'
             ORDER BY rowid ASC`,
          )
          .all(),
      ).toEqual([
        { article_id: 'lock-jev-f1-newest' },
        { article_id: 'lock-jev-f2-newest' },
      ]);
    } finally {
      txSpy.mockRestore();
      prepareSpy.mockRestore();
      if (prevJevApiKey === undefined) {
        delete process.env.JEV_API_KEY;
      } else {
        process.env.JEV_API_KEY = prevJevApiKey;
      }
    }
  });

  it('forwards coordinator flightSignal to processArticle and aborts it when the worker lease expires', async () => {
    const {
      AI_PROCESS_LEASE_MS,
      enqueueAiProcess,
      getJob,
      runDueJobs,
      wakeActiveWorker,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    vi.useFakeTimers();
    const baseNow = Date.UTC(2026, 6, 1, 12, 0, 0);
    vi.setSystemTime(baseNow);

    let capturedSignal: AbortSignal | undefined;
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releaseAttempt!: () => void;
    const attemptGate = new Promise<void>((resolve) => {
      releaseAttempt = resolve;
    });

    try {
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, last_fetch_at, created_at, updated_at)
         VALUES ('feed-lease-abort', 'https://lease-abort.example/rss', 'Lease Abort Feed', 1, ?, ?, ?)`,
      ).run(baseNow, baseNow, baseNow);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, published_at, fetched_at, created_at, updated_at)
         VALUES ('art-lease-abort', 'feed-lease-abort', 'https://lease-abort.example/a1', 'Lease Abort Article', 'Readable summary text.', '<p>Readable body text.</p>', 'feed', ?, ?, ?, ?)`,
      ).run(baseNow, baseNow, baseNow, baseNow);

      const job = enqueueAiProcess('art-lease-abort', {
        feedId: 'feed-lease-abort',
        now: baseNow,
      })!;
      expect(job).toBeTruthy();

      aiMocks.processArticle.mockImplementationOnce(
        async (_articleId?: string, options?: { signal?: AbortSignal }) => {
          capturedSignal = options?.signal;
          markEntered();
          await attemptGate;
        },
      );

      const workerPromise = runDueJobs({
        now: baseNow,
        maxJobs: 1,
        types: ['ai_process'],
      });

      await entered;
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal?.aborted).toBe(false);

      // Advance past the AI lease timeout and wake the active worker so mid-flight
      // lease recovery reclaims the expired job and aborts its leaseController.
      const afterLease = baseNow + AI_PROCESS_LEASE_MS + 1_000;
      vi.setSystemTime(afterLease);
      wakeActiveWorker({ now: afterLease, maxJobs: 1, types: ['ai_process'] });
      await vi.advanceTimersByTimeAsync(0);

      expect(capturedSignal?.aborted).toBe(true);
      expect(getJob(job.id)?.status).toBe('queued');

      releaseAttempt();
      await workerPromise;
    } finally {
      releaseAttempt();
      vi.useRealTimers();
    }
  });

  it('isolates cross-revision flights so a new-revision worker job waits without keeping the stale flight alive and settles cleanly on the new revision', async () => {
    const { enqueueAiProcess, getJob, runDueJobs } =
      await import('./job-queue');
    const { isAbortError, runCoordinatedAiArticle } =
      await import('#lib/server/ai/flight-coordinator.ts');
    const { advanceAiConfigRevision, getAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, last_fetch_at, created_at, updated_at)
       VALUES ('feed-rev-iso', 'https://rev-iso.example/rss', 'Rev Iso Feed', 1, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, published_at, fetched_at, created_at, updated_at)
       VALUES ('art-rev-iso', 'feed-rev-iso', 'https://rev-iso.example/a1', 'Rev Iso Article', 'Readable summary text.', '<p>Readable body text.</p>', 'feed', ?, ?, ?, ?)`,
    ).run(now, now, now, now);

    const rev1 = getAiConfigRevision(db);
    let rev1FlightSignal: AbortSignal | undefined;
    let markRev1Entered!: () => void;
    const rev1Entered = new Promise<void>((resolve) => {
      markRev1Entered = resolve;
    });
    let releaseRev1!: () => void;
    const rev1Gate = new Promise<void>((resolve) => {
      releaseRev1 = resolve;
    });

    const rev1CallerController = new AbortController();
    const rev1FlightPromise = runCoordinatedAiArticle({
      articleId: 'art-rev-iso',
      force: false,
      revision: rev1,
      kind: 'manual',
      signal: rev1CallerController.signal,
      run: async ({ signal }) => {
        rev1FlightSignal = signal;
        markRev1Entered();
        await rev1Gate;
        return {
          telemetry: undefined,
          entered: true,
          committed: false,
          startedRevision: rev1,
        };
      },
    });
    void rev1FlightPromise.catch(() => undefined);

    await rev1Entered;
    expect(rev1FlightSignal?.aborted).toBe(false);

    // Advance AI config revision to rev2 before the worker job claims & runs.
    const rev2 = advanceAiConfigRevision(now + 10, db);
    expect(rev2).toBeGreaterThan(rev1);

    let rev2Signal: AbortSignal | undefined;
    aiMocks.processArticle.mockImplementationOnce(
      async (_articleId?: string, options?: { signal?: AbortSignal }) => {
        rev2Signal = options?.signal;
      },
    );

    const job = enqueueAiProcess('art-rev-iso', {
      feedId: 'feed-rev-iso',
      now: now + 20,
    })!;
    expect(job).toBeTruthy();

    const workerPromise = runDueJobs({
      now: now + 20,
      maxJobs: 1,
      types: ['ai_process'],
    });

    // Give the worker time to enter runCoordinatedAiArticle and wait on rev1.
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(aiMocks.processArticle).not.toHaveBeenCalled();

    // Also verify a waiter whose signal aborts while waiting on a mismatched-revision
    // flight rejects immediately and never starts a new flight.
    const abortedWaiterController = new AbortController();
    const abortedWaiterRun = vi.fn(async () => ({
      telemetry: undefined,
      entered: true,
      committed: true,
      startedRevision: rev2 + 1,
    }));
    const abortedWaiterPromise = runCoordinatedAiArticle({
      articleId: 'art-rev-iso',
      force: false,
      revision: rev2 + 1,
      kind: 'worker',
      signal: abortedWaiterController.signal,
      run: abortedWaiterRun,
    });
    abortedWaiterController.abort();
    await expect(abortedWaiterPromise).rejects.toSatisfy(isAbortError);
    expect(abortedWaiterRun).not.toHaveBeenCalled();

    // Disconnecting the original rev1 caller must immediately abort rev1FlightSignal
    // because the waiting rev2 worker did not increment workerLeases.
    rev1CallerController.abort();
    await expect(rev1FlightPromise).rejects.toSatisfy(isAbortError);
    expect(rev1FlightSignal?.aborted).toBe(true);

    // Once rev1 settles, the rev2 worker runs a fresh flight and completes cleanly.
    releaseRev1();
    const result = await workerPromise;

    expect(aiMocks.processArticle).toHaveBeenCalledTimes(1);
    expect(rev2Signal).toBeInstanceOf(AbortSignal);
    expect(rev2Signal?.aborted).toBe(false);
    expect(result.completed).toBe(1);
    expect(getJob(job.id)).toMatchObject({
      status: 'completed',
      attempts: 1,
    });
  });

  it('caps provider_cooldown_ai_digest at MAX_RETRY_DELAY_MS without blocking ai_process backfill, scheduling, or claiming', async () => {
    const {
      AI_DIGEST_COOLDOWN_TYPE,
      AI_PROCESS_JOB_TYPE,
      MAX_RETRY_DELAY_MS,
      claimNextJob,
      enqueueAiBackfill,
      getNextQueuedJobAt,
      getProviderCooldown,
      setProviderCooldown,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_795_400_000_000;
    const year2083 = 3_590_751_278_000;

    // 1. setProviderCooldown and getProviderCooldown enforce MAX_RETRY_DELAY_MS on AI_DIGEST_COOLDOWN_TYPE
    setProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, year2083, now);
    expect(getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, now)).toBe(
      now + MAX_RETRY_DELAY_MS,
    );

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('provider_cooldown_ai_digest', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(String(year2083), now);
    expect(getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, now)).toBe(
      now + MAX_RETRY_DELAY_MS,
    );

    // 2. Active 15-minute digest cooldown does not block enqueueAiBackfill, getNextQueuedJobAt, or claimNextJob for ai_process
    db.prepare(
      "DELETE FROM app_settings WHERE key LIKE 'provider_cooldown_%'",
    ).run();
    setProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, now + 15 * 60 * 1000, now);
    expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now)).toBe(0);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('digest-iso-feed', 'https://digest-iso.example/rss', 'Digest Iso Feed', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, read, published_at, fetched_at, created_at, updated_at)
       VALUES ('digest-iso-art', 'digest-iso-feed', 'https://digest-iso.example/1', 'Iso Article', 'Summary', '<p>Long enough body content for background AI enrichment.</p>', 0, ?, ?, ?, ?)`,
    ).run(now - 1_000, now - 1_000, now, now);

    expect(enqueueAiBackfill({ now, limit: 5 })).toBe(1);
    expect(getNextQueuedJobAt(now)).toBe(now);

    const claimed = claimNextJob(now, {
      allowFeed: false,
      allowCrawl: false,
      allowJev: false,
      allowWebhook: false,
      allowAi: true,
    });
    expect(claimed).not.toBeNull();
    expect(claimed?.type).toBe(AI_PROCESS_JOB_TYPE);
    expect(claimed?.payload).toMatchObject({ articleId: 'digest-iso-art' });
  });

  it('does not enqueue jev_process on permanent ai_process failure when article already has a jev_score', async () => {
    const { JEV_PROCESS_JOB_TYPE, enqueueAiProcess, getJob, runDueJobs } =
      await import('./job-queue');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_795_500_000_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('failed-ai-scored-feed', 'https://failed-ai-scored.example/rss', 'Failed AI Scored Feed', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, read, jev_score, published_at, fetched_at, created_at, updated_at)
       VALUES
         ('failed-ai-scored-pos', 'failed-ai-scored-feed', 'https://failed-ai-scored.example/1', 'Scored Article', 'Summary', '<p>Body content for AI enrichment.</p>', 0, 0.72, ?, ?, ?, ?),
         ('failed-ai-scored-zero', 'failed-ai-scored-feed', 'https://failed-ai-scored.example/2', 'Zero Score Article', 'Summary', '<p>Body content for AI enrichment.</p>', 0, 0, ?, ?, ?, ?)`,
    ).run(
      now - 1_000,
      now - 1_000,
      now,
      now,
      now - 1_000,
      now - 1_000,
      now,
      now,
    );

    const posJob = enqueueAiProcess('failed-ai-scored-pos', {
      feedId: 'failed-ai-scored-feed',
      now,
    })!;
    const zeroJob = enqueueAiProcess('failed-ai-scored-zero', {
      feedId: 'failed-ai-scored-feed',
      now,
    })!;

    aiMocks.processArticle.mockRejectedValue(
      new ProviderHttpError('Bad request', 400),
    );

    await runDueJobs({ now, maxJobs: 10 });

    expect(getJob(posJob.id)?.status).toBe('failed');
    expect(getJob(zeroJob.id)?.status).toBe('failed');

    const jevJobs = db
      .prepare('SELECT id, payload, status FROM jobs WHERE type = ?')
      .all(JEV_PROCESS_JOB_TYPE) as Array<{
      id: string;
      payload: string;
      status: string;
    }>;
    expect(jevJobs).toHaveLength(0);
    expect(jevMocks.processJevArticle).not.toHaveBeenCalled();
  });

  it('enqueues jev_process on permanent ai_process failure for unscored articles unless a ranking refresh is pending', async () => {
    const {
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
      enqueueAiProcess,
      getJob,
      runDueJobs,
    } = await import('./job-queue');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_795_510_000_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('failed-ai-unscored-feed', 'https://failed-ai-unscored.example/rss', 'Failed AI Unscored Feed', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, read, jev_score, published_at, fetched_at, created_at, updated_at)
       VALUES
         ('failed-ai-unscored-art', 'failed-ai-unscored-feed', 'https://failed-ai-unscored.example/1', 'Unscored Article', 'Summary', '<p>Body content for AI enrichment.</p>', 0, NULL, ?, ?, ?, ?),
         ('failed-ai-pending-refresh-art', 'failed-ai-unscored-feed', 'https://failed-ai-unscored.example/2', 'Pending Refresh Article', 'Summary', '<p>Body content for AI enrichment.</p>', 0, NULL, ?, ?, ?, ?)`,
    ).run(
      now - 1_000,
      now - 1_000,
      now,
      now,
      now - 1_000,
      now - 1_000,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO ranking_refresh_queue (article_id, requested_revision, heuristic_revision, not_before, created_at)
       VALUES ('failed-ai-pending-refresh-art', 1, 1, ?, ?)`,
    ).run(now + 60_000, now);

    const unscoredJob = enqueueAiProcess('failed-ai-unscored-art', {
      feedId: 'failed-ai-unscored-feed',
      now,
    })!;
    const pendingRefreshJob = enqueueAiProcess(
      'failed-ai-pending-refresh-art',
      {
        feedId: 'failed-ai-unscored-feed',
        now,
      },
    )!;

    aiMocks.processArticle.mockRejectedValue(
      new ProviderHttpError('Bad request', 400),
    );

    await runDueJobs({ now, maxJobs: 2, types: [AI_PROCESS_JOB_TYPE] });

    expect(getJob(unscoredJob.id)?.status).toBe('failed');
    expect(getJob(pendingRefreshJob.id)?.status).toBe('failed');

    const jevJobs = db
      .prepare('SELECT payload, status FROM jobs WHERE type = ?')
      .all(JEV_PROCESS_JOB_TYPE) as Array<{ payload: string; status: string }>;
    expect(jevJobs).toHaveLength(1);
    expect(jevJobs[0]?.status).toBe('queued');
    expect(JSON.parse(jevJobs[0]!.payload)).toMatchObject({
      articleId: 'failed-ai-unscored-art',
      feedId: 'failed-ai-unscored-feed',
    });
  });

  it('skips read unsaved articles in crawl, AI, and Jev batch enqueue helpers while keeping saved articles and forced crawls eligible', async () => {
    const {
      enqueueAiProcessBatch,
      enqueueArticleCrawlBatch,
      enqueueJevBackfill,
      enqueueJevProcess,
      enqueueJevProcessBatch,
      ARTICLE_CRAWL_JOB_TYPE,
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_900_000_000_000;

    jevMocks.isRankingProviderConfigured.mockReturnValue(true);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('read-gate-feed', 'https://read-gate.example/rss', 'Read Gate Feed', 1, 1, ?, ?)`,
    ).run(now, now);

    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, read, saved, hidden, published_at, fetched_at, created_at, updated_at)
       VALUES
         ('read-unsaved-art', 'read-gate-feed', 'https://read-gate.example/1', 'Read Unsaved', 'Teaser', '<p>Short.</p>', 1, 0, 0, ?, ?, ?, ?),
         ('read-saved-art', 'read-gate-feed', 'https://read-gate.example/2', 'Read Saved', 'Teaser', '', 1, 1, 0, ?, ?, ?, ?),
         ('unread-art', 'read-gate-feed', 'https://read-gate.example/3', 'Unread', 'Teaser', '<p>Short.</p>', 0, 0, 0, ?, ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now, now, now, now, now);

    const ids = ['read-unsaved-art', 'read-saved-art', 'unread-art'];

    expect(
      enqueueArticleCrawlBatch(ids, { feedId: 'read-gate-feed', now }),
    ).toBe(2);
    expect(enqueueAiProcessBatch(ids, { feedId: 'read-gate-feed', now })).toBe(
      2,
    );
    expect(enqueueJevProcessBatch(ids, { feedId: 'read-gate-feed', now })).toBe(
      2,
    );
    expect(
      enqueueJevProcess('read-unsaved-art', { feedId: 'read-gate-feed', now }),
    ).toBeNull();

    const queuedIdsByType = (type: string) =>
      db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') AS article_id
           FROM jobs
           WHERE type = ? AND status = 'queued'
           ORDER BY article_id ASC`,
        )
        .pluck()
        .all(type) as string[];

    expect(queuedIdsByType(ARTICLE_CRAWL_JOB_TYPE)).toEqual([
      'read-saved-art',
      'unread-art',
    ]);
    expect(queuedIdsByType(AI_PROCESS_JOB_TYPE)).toEqual([
      'read-saved-art',
      'unread-art',
    ]);
    expect(queuedIdsByType(JEV_PROCESS_JOB_TYPE)).toEqual([
      'read-saved-art',
      'unread-art',
    ]);

    // Jev backfill also skips read unsaved articles once their crawl/AI work is settled
    db.prepare('DELETE FROM jobs').run();
    db.prepare('UPDATE feeds SET fetch_full_text = 0 WHERE id = ?').run(
      'read-gate-feed',
    );
    expect(enqueueJevBackfill({ now: now + 5, limit: 10 })).toBe(2);
    expect(queuedIdsByType(JEV_PROCESS_JOB_TYPE)).toEqual([
      'read-saved-art',
      'unread-art',
    ]);
    db.prepare('UPDATE feeds SET fetch_full_text = 1 WHERE id = ?').run(
      'read-gate-feed',
    );

    // Forced recrawl still allows read unsaved articles
    expect(
      enqueueArticleCrawlBatch(['read-unsaved-art'], {
        feedId: 'read-gate-feed',
        force: true,
        now: now + 10,
      }),
    ).toBe(1);
    expect(queuedIdsByType(ARTICLE_CRAWL_JOB_TYPE)).toContain(
      'read-unsaved-art',
    );
  });

  it('activates provider cooldown on HTTP 503 ProviderHttpError for ai_process jobs and stops repeating lookups in a single tick', async () => {
    const {
      AI_PROCESS_JOB_TYPE,
      enqueueAiProcess,
      getProviderCooldown,
      runDueJobs,
    } = await import('./job-queue');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-503-outage', 'https://example.com/503.xml', 'Outage Feed', 1, ?, ?)`,
    ).run(now, now);

    for (let i = 0; i < 6; i++) {
      const articleId = `art-503-${i}`;
      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, published_at, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-503-outage', ?, ?, ?, 'Readable article summary text', '<p>Readable body text</p>', ?, ?, ?, ?)`,
      ).run(
        articleId,
        `guid-${i}`,
        `https://example.com/${articleId}`,
        `Outage Article ${i}`,
        now - i * 1000,
        now,
        now,
        now,
      );
      enqueueAiProcess(articleId, { feedId: 'feed-503-outage', now });
    }

    aiMocks.processArticle.mockRejectedValue(
      new Error('AI analysis failed: catalog unreachable', {
        cause: new ProviderHttpError(
          'AI provider catalog (models.dev) is temporarily unreachable.',
          503,
          undefined,
          { activateCooldown: true },
        ),
      }),
    );

    const runResult = await runDueJobs({ maxJobs: 6, now });
    // First concurrent wave (up to MAX_CONCURRENT_AI_PROCESS = 3) runs before cooldown blocks the remaining 3 queued jobs
    expect(runResult.processed).toBeLessThan(6);
    expect(runResult.retried).toBe(runResult.processed);
    expect(aiMocks.processArticle).toHaveBeenCalledTimes(runResult.processed);
    expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now)).toBeGreaterThan(
      now,
    );

    // Subsequent tick during cooldown processes 0 jobs
    const duringCooldown = await runDueJobs({ maxJobs: 6, now: now + 1_000 });
    expect(duringCooldown.processed).toBe(0);
    expect(aiMocks.processArticle).toHaveBeenCalledTimes(runResult.processed);

    const skippedCount = db
      .prepare(
        "SELECT COUNT(*) AS count FROM article_ai_metadata WHERE analysis_status = 'skipped'",
      )
      .get() as { count: number };
    expect(skippedCount.count).toBe(0);
  });
});
