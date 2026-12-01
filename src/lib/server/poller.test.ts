import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

describe('poller scheduling and startup reclaim', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-poller-');
  });

  beforeEach(() => {
    vi.useFakeTimers();
    testDb.reset();
    testDb.db
      .prepare(
        "UPDATE app_settings SET value = '60' WHERE key = 'poll_interval_mins'",
      )
      .run();
  });

  afterEach(async () => {
    const { stopPolling } = await import('./poller');
    stopPolling();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('runs one-time startup reclaim when polling starts', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { startPolling } = await import('./poller');
    const { getJob } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('feed-boot', 'https://boot.example/rss', now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('boot-job', 'feed_fetch', 'processing', ?, 1, 4, ?, ?)`,
    ).run(JSON.stringify({ feedId: 'feed-boot' }), now - 100, now - 100);

    startPolling();

    expect(getJob('boot-job')?.status).toBe('queued');
  });

  it('preserves mid-cycle wakePoller requests when the active cycle finishes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { startPolling, wakePoller, scheduleNextPoll } =
      await import('./poller');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const db = getDb();
    const now = Date.now();

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const fetched: string[] = [];
    const ingest = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        fetched.push(feedId);
        if (feedId === 'feed-slow') {
          await firstGate;
        }
        return { success: true, articlesFound: 0, articlesNew: 0 };
      });

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, last_fetch_at, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)',
    ).run('feed-slow', 'https://slow.example/rss', null, now, now);

    startPolling();

    // Advance 1s to fire the initial poll cycle, which gets blocked in feed-slow
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetched).toEqual(['feed-slow']);

    // Mid-cycle: user adds a feed and calls wakePoller()
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, last_fetch_at, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)',
    ).run('feed-midcycle', 'https://midcycle.example/rss', null, now, now);
    wakePoller();

    // Also verify scheduleNextPoll() without delay doesn't overwrite the 1s wake timer
    scheduleNextPoll();

    // Finish the slow cycle
    releaseFirst();
    await vi.advanceTimersByTimeAsync(0);

    // The preserved 1s wakeup fires and processes feed-midcycle without waiting 60m!
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetched).toContain('feed-midcycle');
    ingest.mockRestore();
  });

  it('respects per-feed poll_interval_mins for next wakeup without resetting earlier timer', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { startPolling, scheduleNextPoll } = await import('./poller');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const db = getDb();
    const now = Date.now();

    const fetched: string[] = [];
    vi.spyOn(ingester, 'ingestFeed').mockImplementation(async ({ feedId }) => {
      fetched.push(feedId);
      db.prepare('UPDATE feeds SET last_fetch_at = ? WHERE id = ?').run(
        Date.now(),
        feedId,
      );
      return { success: true, articlesFound: 0, articlesNew: 0 };
    });

    // Global interval is 60m, but feed has 2m custom interval
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, poll_interval_mins, last_fetch_at, created_at, updated_at) VALUES (?, ?, 1, 2, ?, ?, ?)',
    ).run('feed-2m', 'https://two-min.example/rss', now, now, now);

    startPolling();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetched).toEqual([]);

    // Reschedule without args should keep ~2m wakeup, not 60m
    scheduleNextPoll();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(fetched).toEqual(['feed-2m']);
  });

  it('refills unread AI backlog in bounded 25-item waves across poll cycles and skips read unsaved items', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const processor = await import('#lib/server/ai/processor.ts');
    const { getNextQueuedJobAt } =
      await import('#lib/server/feed/job-queue.ts');
    const { reconcileResumedFeeds } =
      await import('#lib/server/feed/resume.ts');
    const { pollFeeds } = await import('./poller');
    const db = getDb();
    const now = Date.now();
    const prevSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';

    const processSpy = vi
      .spyOn(processor, 'processArticle')
      .mockImplementation(async (articleId: string) => {
        const activeCount = db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status IN ('queued', 'processing')",
          )
          .pluck()
          .get() as number;
        expect(activeCount).toBeLessThanOrEqual(25);
        db.prepare(
          `INSERT INTO article_ai_metadata (id, article_id, analysis_status, processed_at, created_at)
           VALUES (?, ?, 'ready', ?, ?)`,
        ).run(`meta-${articleId}`, articleId, now, now);
      });

    try {
      const creds = encrypt(JSON.stringify({ apiKey: 'test-ai-key' }));
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'poller-ai-cfg',
        'test-provider',
        'test-model',
        creds.encrypted,
        creds.nonce,
        now,
        now,
      );

      db.prepare(
        'INSERT INTO feeds (id, url, enabled, poll_interval_mins, last_fetch_at, created_at, updated_at) VALUES (?, ?, 1, 60, ?, ?, ?)',
      ).run('feed-waves', 'https://waves.example/rss', now, now, now);

      const ins = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-waves', ?, ?, 'Summary body', '<p>Summary body</p>', ?, ?, ?, ?, ?)`,
      );
      db.transaction(() => {
        // 50 unread stories + 10 read+saved stories = 60 eligible stories across 3 waves (25 + 25 + 10)
        for (let i = 0; i < 60; i += 1) {
          const isSavedArchive = i >= 50;
          ins.run(
            `elig-${i}`,
            `https://waves.example/e-${i}`,
            `Eligible ${i}`,
            isSavedArchive ? 1 : 0,
            isSavedArchive ? 1 : 0,
            now - i,
            now,
            now,
          );
        }
        // 20 read unsaved archive stories = must never be queued
        for (let i = 0; i < 20; i += 1) {
          ins.run(
            `read-arch-${i}`,
            `https://waves.example/r-${i}`,
            `Read Archive ${i}`,
            1,
            0,
            now - 100 - i,
            now,
            now,
          );
        }
      })();

      const resumed = reconcileResumedFeeds(['feed-waves'], {
        now,
        enqueueFetch: false,
      });
      expect(resumed.aiJobsQueued).toBe(25);

      for (let cycle = 0; cycle < 6; cycle += 1) {
        await pollFeeds(now + cycle * 1_000);
      }

      expect(processSpy).toHaveBeenCalledTimes(60);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM article_ai_metadata WHERE article_id LIKE 'read-arch-%'",
          )
          .pluck()
          .get(),
      ).toBe(0);
      // Once all 60 eligible items are enriched, no immediate AI jobs remain queued
      expect(getNextQueuedJobAt(now + 10_000)).toBe(now + 60 * 60_000);
    } finally {
      processSpy.mockRestore();
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });
});
