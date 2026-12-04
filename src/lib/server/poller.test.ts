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

  it('advances last_fetch_at on failed polls so poll cycles back off instead of looping at zero delay', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds } = await import('./poller');
    const { getNextQueuedJobAt } =
      await import('#lib/server/feed/job-queue.ts');
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const db = getDb();
    const now = Date.now();
    const staleAt = now - 72 * 60 * 60 * 1000;

    const fetchSpy = vi.spyOn(fetcher, 'fetchFeed').mockResolvedValue({
      success: false,
      items: [],
      error: 'Not Found',
      httpStatus: 404,
      permanentFailure: true,
    });

    db.prepare(
      `INSERT INTO feeds (id, url, enabled, poll_interval_mins, last_fetch_status, last_fetch_at, created_at, updated_at)
       VALUES ('feed-404', 'https://missing.example/rss', 1, 15, 'success', ?, ?, ?)`,
    ).run(staleAt, staleAt, staleAt);

    try {
      const firstCycle = await pollFeeds(now);
      expect(firstCycle.due).toBe(1);
      expect(firstCycle.worker.failed).toBe(1);

      const nextDue = getNextQueuedJobAt(now);
      expect(nextDue).toBeGreaterThanOrEqual(now + 30 * 60_000);

      // Immediate follow-up poll cycle must not re-enqueue the failed feed
      const secondCycle = await pollFeeds(now + 1_000);
      expect(secondCycle.due).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('claims a mid-cycle manual refresh on an idle slot while a slow background poll is running', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds } = await import('./poller');
    const { dispatchFeedRefresh } = await import('./feed-management');
    const { getJob } = await import('#lib/server/feed/job-queue.ts');
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, last_fetch_at, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?), (?, ?, 1, ?, ?, ?)',
    ).run(
      'feed-slow-bg',
      'https://slow-bg.example/rss',
      null,
      now,
      now,
      'feed-healthy-manual',
      'https://healthy.example/rss',
      now,
      now,
      now,
    );

    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const fetchSpy = vi
      .spyOn(fetcher, 'fetchFeed')
      .mockImplementation(async (url) => {
        if (url.includes('slow-bg.example')) {
          await slowGate;
          return {
            success: true,
            title: 'Slow Feed',
            items: [],
          };
        }
        return {
          success: true,
          title: 'Healthy Feed',
          items: [
            {
              guid: 'healthy-item-1',
              title: 'Fresh Manual Item',
              url: 'https://healthy.example/post-1',
              summary: 'Immediate manual refresh summary.',
              content: '<p>Immediate manual refresh content.</p>',
              categories: [],
            },
          ],
        };
      });

    try {
      const cyclePromise = pollFeeds();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Advance wall clock 5s while slow background fetch remains in-flight
      await vi.advanceTimersByTimeAsync(5_000);

      const dispatched = dispatchFeedRefresh('feed-healthy-manual', {
        force: true,
      });
      expect(dispatched.job).not.toBeNull();

      // Without releasing feed-slow-bg, the manual refresh claims an open slot and finishes
      await vi.advanceTimersByTimeAsync(0);
      expect(getJob(dispatched.job!.id)?.status).toBe('completed');

      const manualArticles = db
        .prepare('SELECT title FROM articles WHERE feed_id = ?')
        .all('feed-healthy-manual');
      expect(manualArticles).toEqual([{ title: 'Fresh Manual Item' }]);

      releaseSlow();
      await vi.advanceTimersByTimeAsync(0);
      await cyclePromise;
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('executes newly enqueued crawl, AI, and ranking jobs in the same poll cycle without backdated timestamps', async () => {
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { pollFeeds } = await import('./poller');
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const archiveMod = await import('#lib/server/archive.ts');
    const processorMod = await import('#lib/server/ai/processor.ts');
    const jevMod = await import('#lib/server/ai/jev.ts');
    const db = getDb();
    const now = Date.now();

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
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, last_fetch_at, created_at, updated_at) VALUES (?, ?, ?, 1, 1, NULL, ?, ?)',
    ).run(
      'feed-pipeline',
      'https://pipeline.example/rss',
      'Pipeline',
      now,
      now,
    );

    const executionOrder: string[] = [];
    const fetchSpy = vi
      .spyOn(fetcher, 'fetchFeed')
      .mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
        executionOrder.push('feed_fetch');
        return {
          success: true,
          title: 'Pipeline',
          items: [
            {
              guid: 'pipe-1',
              title: 'Pipeline Article',
              url: 'https://pipeline.example/articles/1',
              summary: 'Short RSS teaser text for pipeline article.',
              content: '<p>Short RSS teaser text for pipeline article.</p>',
              categories: [],
            },
          ],
        };
      });

    const crawlSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(1_500);
        executionOrder.push('article_crawl');
        return {
          title: 'Pipeline Article',
          content:
            '<p>Full publisher article text extracted after network crawl with detailed technical analysis and benchmarks.</p>',
          imageUrl: undefined,
        };
      });

    const isJevConfiguredSpy = vi
      .spyOn(jevMod, 'isRankingProviderConfigured')
      .mockReturnValue(true);

    const aiSpy = vi
      .spyOn(processorMod, 'processArticle')
      .mockImplementation(async (articleId: string) => {
        await vi.advanceTimersByTimeAsync(500);
        executionOrder.push(`ai_process:${articleId}`);
        const doneAt = Date.now();
        db.prepare(
          `INSERT INTO article_ai_metadata (id, article_id, analysis_status, processed_at, created_at)
           VALUES (?, ?, 'ready', ?, ?)
           ON CONFLICT(article_id) DO UPDATE SET analysis_status = 'ready', processed_at = excluded.processed_at`,
        ).run(`pipe-meta-${articleId}`, articleId, doneAt, doneAt);
      });

    const jevSpy = vi
      .spyOn(jevMod, 'processJevArticle')
      .mockImplementation(async (articleId: string) => {
        await vi.advanceTimersByTimeAsync(500);
        executionOrder.push(`jev_process:${articleId}`);
        db.prepare('UPDATE articles SET jev_score = 0.85 WHERE id = ?').run(
          articleId,
        );
        return { model: 'systemone' };
      });

    try {
      const cycle = await pollFeeds();
      expect(cycle.due).toBe(1);

      const article = db
        .prepare(
          'SELECT id, content, created_at, updated_at FROM articles WHERE feed_id = ?',
        )
        .get('feed-pipeline') as {
        id: string;
        content: string;
        created_at: number;
        updated_at: number;
      };
      expect(article).toBeDefined();
      expect(article.content).toContain(
        'Full publisher article text extracted',
      );
      expect(executionOrder).toEqual([
        'feed_fetch',
        'article_crawl',
        `ai_process:${article.id}`,
        `jev_process:${article.id}`,
      ]);

      const jobs = db
        .prepare(
          'SELECT type, status, completed_at FROM jobs ORDER BY created_at ASC',
        )
        .all() as Array<{
        type: string;
        status: string;
        completed_at: number | null;
      }>;
      expect(jobs.map((j) => `${j.type}:${j.status}`)).toEqual([
        'feed_fetch:completed',
        'article_crawl:completed',
        'ai_process:completed',
        'jev_process:completed',
      ]);
      for (const job of jobs) {
        expect(job.completed_at).not.toBeNull();
        expect(job.completed_at!).toBeGreaterThanOrEqual(article.created_at);
      }
      expect(article.updated_at).toBeGreaterThan(article.created_at);
    } finally {
      fetchSpy.mockRestore();
      crawlSpy.mockRestore();
      isJevConfiguredSpy.mockRestore();
      aiSpy.mockRestore();
      jevSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('avoids 1000 ms timer spins on blocked follow-up refreshes and completes the follow-up after the active fetch finishes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { startPolling, scheduleNextPoll } = await import('./poller');
    const pollerMod = await import('./poller');
    const { dispatchFeedRefresh } = await import('./feed-management');
    const { FEED_FETCH_LEASE_MS, getJob, getNextQueuedJobAt } =
      await import('#lib/server/feed/job-queue.ts');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const db = getDb();
    const startNow = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, last_fetch_at, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)',
    ).run(
      'feed-followup',
      'https://followup.example/rss',
      null,
      startNow,
      startNow,
    );

    let callCount = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const ingestSpy = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        callCount += 1;
        const currentCall = callCount;
        if (feedId === 'feed-followup' && currentCall === 1) {
          await firstGate;
        }
        db.prepare('UPDATE feeds SET last_fetch_at = ? WHERE id = ?').run(
          Date.now(),
          feedId,
        );
        return { success: true, articlesFound: 0, articlesNew: 0 };
      });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    try {
      startPolling();
      // Fire initial 1s startup poll, which claims feed-followup and blocks on firstGate
      await vi.advanceTimersByTimeAsync(1_000);
      expect(callCount).toBe(1);

      const inFlightRow = db
        .prepare(
          "SELECT id, started_at FROM jobs WHERE type = 'feed_fetch' AND status = 'processing'",
        )
        .get() as { id: string; started_at: number };
      expect(inFlightRow).toBeDefined();

      // User triggers a forced refresh while the earlier fetch is still running
      await vi.advanceTimersByTimeAsync(500);
      const followUp = dispatchFeedRefresh('feed-followup', { force: true });
      expect(followUp.queued).toBe(true);
      expect(followUp.job?.status).toBe('queued');

      // Next wakeup is lease expiry, not the past scheduled_at of the blocked follow-up
      expect(getNextQueuedJobAt(Date.now())).toBe(
        inFlightRow.started_at + FEED_FETCH_LEASE_MS,
      );

      setTimeoutSpy.mockClear();
      scheduleNextPoll();
      // Advancing 15 seconds while blocked must NOT spin 1000 ms timers
      await vi.advanceTimersByTimeAsync(15_000);
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(getJob(followUp.job!.id)?.status).toBe('queued');
      expect(callCount).toBe(1);

      // Once the active fetch finishes, the follow-up refresh runs and completes promptly
      releaseFirst();
      await vi.advanceTimersByTimeAsync(0);
      expect(callCount).toBe(2);
      expect(getJob(followUp.job!.id)?.status).toBe('completed');
      expect(pollerMod).toBeDefined();
    } finally {
      setTimeoutSpy.mockRestore();
      ingestSpy.mockRestore();
    }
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

  it('enqueues due feeds and claims idle fetch slots immediately when pollFeeds or scheduled timers run during an active crawl batch', async () => {
    vi.useRealTimers();
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const { enqueueArticleCrawl } =
      await import('#lib/server/feed/job-queue.ts');
    const { pollFeeds } = await import('./poller');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, poll_interval_mins, last_fetch_at, created_at, updated_at) VALUES (?, ?, ?, 1, 1, 60, ?, ?, ?), (?, ?, ?, 1, 0, 5, ?, ?, ?)',
    ).run(
      'feed-crawl-holder',
      'https://crawl-holder.example/rss',
      'Crawl Holder',
      now,
      now,
      now,
      'feed-due-midcrawl',
      'https://due-midcrawl.example/rss',
      'Due Mid Crawl',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('crawl-holder-art', 'feed-crawl-holder', 'https://crawl-holder.example/1', 'Slow Crawl', 'Teaser', '<p>Teaser</p>', ?, ?, ?)`,
    ).run(now, now, now);
    enqueueArticleCrawl('crawl-holder-art', {
      feedId: 'feed-crawl-holder',
      now,
    });

    let crawlStarted = false;
    let releaseCrawl!: () => void;
    const crawlGate = new Promise<void>((resolve) => {
      releaseCrawl = resolve;
    });
    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async () => {
        crawlStarted = true;
        await crawlGate;
        return null;
      });

    const fetchedFeeds: string[] = [];
    const ingestSpy = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        fetchedFeeds.push(feedId);
        db.prepare('UPDATE feeds SET last_fetch_at = ? WHERE id = ?').run(
          Date.now(),
          feedId,
        );
        return { success: true, articlesFound: 0, articlesNew: 0 };
      });

    try {
      const firstCycle = pollFeeds(now);
      await vi.waitFor(() => expect(crawlStarted).toBe(true));
      expect(fetchedFeeds).toEqual([]);

      // While crawl is still active, feed-due-midcrawl becomes due (5m elapsed)
      const secondCycle = pollFeeds(now + 6 * 60_000);
      await vi.waitFor(() =>
        expect(fetchedFeeds).toEqual(['feed-due-midcrawl']),
      );

      releaseCrawl();
      const [res1, res2] = await Promise.all([firstCycle, secondCycle]);
      expect(res1.due).toBe(0);
      expect(res2.due).toBe(1);
    } finally {
      releaseCrawl();
      fetchPubSpy.mockRestore();
      ingestSpy.mockRestore();
    }
  });

  it('arms scheduled poll timers while a crawl batch is parked so due feeds start without waiting on crawls', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const { enqueueArticleCrawl } =
      await import('#lib/server/feed/job-queue.ts');
    const { startPolling } = await import('./poller');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, poll_interval_mins, last_fetch_at, created_at, updated_at) VALUES (?, ?, ?, 1, 1, 60, ?, ?, ?), (?, ?, ?, 1, 0, 2, ?, ?, ?)',
    ).run(
      'feed-parked-crawl',
      'https://parked-crawl.example/rss',
      'Parked Crawl',
      now,
      now,
      now,
      'feed-scheduled-2m',
      'https://scheduled-2m.example/rss',
      'Scheduled 2m',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('parked-crawl-art', 'feed-parked-crawl', 'https://parked-crawl.example/1', 'Parked Crawl', 'Teaser', '<p>Teaser</p>', ?, ?, ?)`,
    ).run(now, now, now);
    enqueueArticleCrawl('parked-crawl-art', {
      feedId: 'feed-parked-crawl',
      now,
    });

    let crawlStarted = false;
    let releaseCrawl!: () => void;
    const crawlGate = new Promise<void>((resolve) => {
      releaseCrawl = resolve;
    });
    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async () => {
        crawlStarted = true;
        await crawlGate;
        return null;
      });

    const fetched: string[] = [];
    const ingestSpy = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        fetched.push(feedId);
        db.prepare('UPDATE feeds SET last_fetch_at = ? WHERE id = ?').run(
          Date.now(),
          feedId,
        );
        return { success: true, articlesFound: 0, articlesNew: 0 };
      });

    try {
      startPolling();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(crawlStarted).toBe(true);
      expect(fetched).toEqual([]);

      // Crawl is STILL running; advancing 2 minutes must trigger scheduled poll for feed-scheduled-2m!
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(fetched).toEqual(['feed-scheduled-2m']);
    } finally {
      releaseCrawl();
      await vi.advanceTimersByTimeAsync(0);
      fetchPubSpy.mockRestore();
      ingestSpy.mockRestore();
    }
  });

  it('wakes active crawl worker immediately when importOpml or batch enable calls wakePoller (live clock)', async () => {
    vi.useRealTimers();
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const { enqueueArticleCrawl, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { importOpml } = await import('./opml');
    const { POST: batchPost } =
      await import('../../routes/api/feeds/batch/+server');
    const pollerMod = await import('./poller');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?), (?, ?, ?, 0, 0, ?, ?)',
    ).run(
      'feed-active-crawl',
      'https://active-crawl.example/rss',
      'Active Crawl Feed',
      now,
      now,
      'feed-paused-batch',
      'https://paused-batch.example/rss',
      'Paused Batch Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('active-crawl-art', 'feed-active-crawl', 'https://active-crawl.example/1', 'Stalled Crawl', 'Teaser', '<p>Teaser</p>', ?, ?, ?)`,
    ).run(now, now, now);
    enqueueArticleCrawl('active-crawl-art', {
      feedId: 'feed-active-crawl',
      now,
    });

    let crawlStarted = false;
    let releaseCrawl!: () => void;
    const crawlGate = new Promise<void>((resolve) => {
      releaseCrawl = resolve;
    });
    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async () => {
        crawlStarted = true;
        await crawlGate;
        return null;
      });

    const fetchedUrls: string[] = [];
    const ingestSpy = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        const row = db
          .prepare('SELECT url FROM feeds WHERE id = ?')
          .get(feedId) as { url: string } | undefined;
        if (row) fetchedUrls.push(row.url);
        return { success: true, articlesFound: 0, articlesNew: 0 };
      });
    const wakeSpy = vi.spyOn(pollerMod, 'wakePoller');

    try {
      const workerPromise = runDueJobs({ maxJobs: 4 });
      await vi.waitFor(() => expect(crawlStarted).toBe(true));

      // 1. importOpml during active crawl batch wakes worker immediately and starts feed_fetch
      const opmlResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
        <opml version="2.0">
          <body>
            <outline text="Imported Live Feed" xmlUrl="https://opml-live.example/feed.xml" />
          </body>
        </opml>`);
      expect(opmlResult).toEqual({
        imported: 1,
        added: 1,
        updated: 0,
        unchanged: 0,
        errors: [],
        updatedFeeds: [],
      });
      expect(wakeSpy).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(fetchedUrls).toContain('https://opml-live.example/feed.xml'),
      );

      // 2. Batch enable during active crawl batch wakes worker immediately and starts feed_fetch
      const batchRes = await batchPost({
        request: new Request('http://localhost/api/feeds/batch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'enable',
            feedIds: ['feed-paused-batch'],
          }),
        }),
        locals: { sessionId: 'sess-batch' },
      } as Parameters<typeof batchPost>[0]);
      expect(batchRes.status).toBe(200);
      expect(wakeSpy).toHaveBeenCalledTimes(2);
      await vi.waitFor(() =>
        expect(fetchedUrls).toContain('https://paused-batch.example/rss'),
      );

      releaseCrawl();
      await workerPromise;
    } finally {
      releaseCrawl();
      wakeSpy.mockRestore();
      fetchPubSpy.mockRestore();
      ingestSpy.mockRestore();
    }
  });

  it('coordinates startup attempt refund (#231), per-feed crawl fairness (#220), concurrent retry/resetAttempts, mid-fetch cancellation (#117), and resumed-feed enrichment convergence (#232/#133/#246)', async () => {
    vi.useRealTimers();
    const prevSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    const archiveMod = await import('#lib/server/archive.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const processorMod = await import('#lib/server/ai/processor.ts');
    const jevMod = await import('#lib/server/ai/jev.ts');
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { reconcileResumedFeeds } =
      await import('#lib/server/feed/resume.ts');
    const {
      cancelQueuedArticleWorkForFeeds,
      enqueueArticleCrawl,
      enqueueFeedFetch,
      getJob,
      reclaimInterruptedProcessingJobs,
      runDueJobs,
    } = await import('#lib/server/feed/job-queue.ts');
    const { wakePoller } = await import('./poller');
    const db = getDb();
    const now = Date.now();
    const priorSyncAt = now - 60_000;

    const creds = encrypt(JSON.stringify({ apiKey: 'test-ai-key' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'coord-ai-cfg',
      'test-provider',
      'test-model',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, error_count, last_fetch_status, last_fetch_at, created_at, updated_at)
       VALUES ('feed-reclaim-slow', 'https://reclaim-slow.example/rss', 'Reclaim Slow', 1, 1, 0, 'fetching', ?, ?, ?),
              ('feed-fair-fast', 'https://fair-fast.example/rss', 'Fair Fast', 1, 1, 0, 'success', ?, ?, ?),
              ('feed-resume-wake', 'https://resume-wake.example/rss', 'Resume Wake', 0, 1, 0, 'success', ?, ?, ?),
              ('feed-retry-wake', 'https://retry-wake.example/rss', 'Retry Wake', 1, 0, 3, 'error', ?, ?, ?),
              ('feed-cancel-mid', 'https://cancel-mid.example/rss', 'Cancel Mid', 1, 1, 0, 'success', ?, ?, ?)`,
    ).run(
      priorSyncAt,
      now,
      now,
      priorSyncAt,
      now,
      now,
      priorSyncAt,
      now,
      now,
      priorSyncAt,
      now,
      now,
      priorSyncAt,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
       VALUES ('art-reclaim-1', 'feed-reclaim-slow', 'https://reclaim-slow.example/1', 'Reclaim 1', 'Short teaser', '<p>Short teaser</p>', 0, 0, ?, ?, ?),
              ('art-reclaim-2', 'feed-reclaim-slow', 'https://reclaim-slow.example/2', 'Reclaim 2', 'Short teaser', '<p>Short teaser</p>', 0, 0, ?, ?, ?),
              ('art-fair-fast', 'feed-fair-fast', 'https://fair-fast.example/1', 'Fair Fast 1', 'Short teaser', '<p>Short teaser</p>', 0, 0, ?, ?, ?),
              ('art-resume-1', 'feed-resume-wake', 'https://resume-wake.example/1', 'Resume 1', 'Short teaser', '<p>Short teaser</p>', 0, 0, ?, ?, ?),
              ('art-cancel-1', 'feed-cancel-mid', 'https://cancel-mid.example/1', 'Cancel 1', 'Short teaser', '<p>Short teaser</p>', 0, 0, ?, ?, ?)`,
    ).run(
      now - 40,
      now - 40,
      now - 40,
      now - 30,
      now - 30,
      now - 30,
      now - 20,
      now - 20,
      now - 20,
      now - 15,
      now - 15,
      now - 15,
      now - 10,
      now - 10,
      now - 10,
    );

    // Interrupted 2/2 crawl on feed-reclaim-slow + uncommitted fetching log (#231)
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
       VALUES ('log-reclaim-inflight', 'feed-reclaim-slow', 'fetching', ?, ?)`,
    ).run(now - 50, now - 50);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('reclaim-crawl-1', 'article_crawl', 'processing', ?, 2, 2, NULL, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-reclaim-1',
        feedId: 'feed-reclaim-slow',
      }),
      now - 50,
    );
    // Seed a backoff-delayed queued retry job on feed-retry-wake (attempts = 2)
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('retry-backoff-job', 'feed_fetch', 'queued', ?, 2, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-retry-wake' }),
      now + 120_000,
      now - 25,
    );

    const reclaimCrawl2 = enqueueArticleCrawl('art-reclaim-2', {
      feedId: 'feed-reclaim-slow',
      now: now - 30,
    })!;
    const fairFastCrawl = enqueueArticleCrawl('art-fair-fast', {
      feedId: 'feed-fair-fast',
      now: now - 20,
    })!;
    const cancelMidCrawl = enqueueArticleCrawl('art-cancel-1', {
      feedId: 'feed-cancel-mid',
      now: now + 60_000,
    })!;
    enqueueFeedFetch('feed-cancel-mid', { force: true, now: now - 10 });

    // Startup recovery refunds attempt 2/2 -> 1/2 and cleans uncommitted fetch log
    const reclaimed = reclaimInterruptedProcessingJobs(now);
    expect(reclaimed).toEqual({
      jobsRequeued: 1,
      jobsFailed: 0,
      fetchLogsRecovered: 1,
    });
    expect(getJob('reclaim-crawl-1')).toMatchObject({
      status: 'queued',
      attempts: 1,
    });

    let slowCrawlStarted = false;
    let slowReleased = false;
    let releaseSlowCrawl!: () => void;
    const slowCrawlGate = new Promise<void>((resolve) => {
      releaseSlowCrawl = () => {
        slowReleased = true;
        resolve();
      };
    });
    let cancelFetchStarted = false;
    let releaseCancelFetch!: () => void;
    const cancelFetchGate = new Promise<void>((resolve) => {
      releaseCancelFetch = resolve;
    });
    const activeSlowCrawls = { current: 0, peak: 0 };
    const stageEvents: string[] = [];

    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => {
        stageEvents.push(`crawl:${url}`);
        if (url.includes('reclaim-slow.example')) {
          activeSlowCrawls.current += 1;
          activeSlowCrawls.peak = Math.max(
            activeSlowCrawls.peak,
            activeSlowCrawls.current,
          );
          slowCrawlStarted = true;
          try {
            if (!slowReleased) {
              await slowCrawlGate;
            }
            return {
              title: 'Reclaimed Full Text',
              content:
                '<p>Short teaser plus full publisher body after startup reclaim.</p>',
              imageUrl: undefined,
            };
          } finally {
            activeSlowCrawls.current -= 1;
          }
        }
        return {
          title: 'Fast Full Text',
          content:
            '<p>Short teaser plus fast extracted publisher body for AI and SystemOne convergence.</p>',
          imageUrl: undefined,
        };
      });

    const fetchedUrls: string[] = [];
    const fetchFeedSpy = vi
      .spyOn(fetcher, 'fetchFeed')
      .mockImplementation(async (url) => {
        fetchedUrls.push(url);
        if (url.includes('cancel-mid.example')) {
          cancelFetchStarted = true;
          await cancelFetchGate;
          return {
            success: true,
            title: 'Cancel Mid',
            items: [
              {
                guid: 'discard-mid-1',
                url: 'https://cancel-mid.example/discarded',
                title: 'Should Be Discarded On Mid-Fetch Pause',
                categories: [],
              },
            ],
          };
        }
        return {
          success: true,
          title: 'Fetched OK',
          items: [],
        };
      });

    const isJevConfiguredSpy = vi
      .spyOn(jevMod, 'isRankingProviderConfigured')
      .mockReturnValue(true);
    const aiSpy = vi
      .spyOn(processorMod, 'processArticle')
      .mockImplementation(async (articleId: string) => {
        stageEvents.push(`ai:${articleId}`);
        const ts = Date.now();
        db.prepare(
          `INSERT INTO article_ai_metadata (id, article_id, analysis_status, processed_at, created_at)
           VALUES (?, ?, 'ready', ?, ?)
           ON CONFLICT(article_id) DO UPDATE SET analysis_status = 'ready', processed_at = excluded.processed_at`,
        ).run(`coord-meta-${articleId}`, articleId, ts, ts);
      });
    const jevSpy = vi
      .spyOn(jevMod, 'processJevArticle')
      .mockImplementation(async (articleId: string) => {
        stageEvents.push(`jev:${articleId}`);
        const meta = db
          .prepare(
            'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
          )
          .get(articleId) as { analysis_status: string } | undefined;
        expect(meta?.analysis_status).toBe('ready');
        db.prepare('UPDATE articles SET jev_score = 0.89 WHERE id = ?').run(
          articleId,
        );
        return { model: 'systemone' };
      });

    let workerPromise: Promise<unknown> | null = null;
    try {
      workerPromise = runDueJobs({ maxJobs: 10 });

      // Wait for Feed A's slow crawl + Feed C's mid-flight fetch + Feed B's crawl to start/finish
      await vi.waitFor(() => {
        expect(slowCrawlStarted).toBe(true);
        expect(cancelFetchStarted).toBe(true);
        expect(getJob(fairFastCrawl.id)?.status).toBe('completed');
      });
      expect(activeSlowCrawls.peak).toBe(1);
      expect(getJob(reclaimCrawl2.id)?.status).toBe('processing');
      expect(getJob('reclaim-crawl-1')?.status).toBe('queued');

      // Pause feed-cancel-mid while its feed_fetch is in flight (#117) and cancel queued article work
      db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
        'feed-cancel-mid',
      );
      expect(cancelQueuedArticleWorkForFeeds(['feed-cancel-mid'])).toBe(1);
      expect(getJob(cancelMidCrawl.id)).toBeNull();
      releaseCancelFetch();

      // Concurrently resume feed-resume-wake (#232/#246) and force-retry feed-retry-wake with resetAttempts (#117), then wake worker (#220)
      const resumeNow = Date.now();
      db.prepare(
        'UPDATE feeds SET enabled = 1, updated_at = ? WHERE id = ?',
      ).run(resumeNow, 'feed-resume-wake');
      const resumeSummary = reconcileResumedFeeds(['feed-resume-wake'], {
        now: resumeNow,
      });
      expect(resumeSummary.crawlJobsQueued).toBe(1);
      expect(resumeSummary.aiJobsQueued).toBe(1);

      db.prepare(
        "UPDATE feeds SET error_count = 0, last_error = NULL, last_fetch_status = 'never' WHERE id = 'feed-retry-wake'",
      ).run();
      const retriedJob = enqueueFeedFetch('feed-retry-wake', {
        force: true,
        resetAttempts: true,
        now: resumeNow,
      });
      expect(retriedJob.id).toBe('retry-backoff-job');
      expect(retriedJob.attempts).toBe(0);
      wakePoller();

      // Resumed feed's fetch + crawl + AI + Jev AND retried feed's fetch all complete BEFORE slow Feed A finishes!
      await vi.waitFor(() => {
        expect(fetchedUrls).toContain('https://resume-wake.example/rss');
        expect(fetchedUrls).toContain('https://retry-wake.example/rss');
        expect(stageEvents).toContain('crawl:https://resume-wake.example/1');
        expect(stageEvents).toContain('ai:art-resume-1');
        expect(stageEvents).toContain('jev:art-resume-1');
      });

      // Verify strict crawl -> AI -> Jev order for resumed story
      expect(
        stageEvents.indexOf('crawl:https://resume-wake.example/1'),
      ).toBeLessThan(stageEvents.indexOf('ai:art-resume-1'));
      expect(stageEvents.indexOf('ai:art-resume-1')).toBeLessThan(
        stageEvents.indexOf('jev:art-resume-1'),
      );

      // Verify mid-fetch paused feed logged 'canceled', discarded items, and preserved prior last_fetch_status/last_fetch_at
      await vi.waitFor(() => {
        expect(
          db
            .prepare(
              'SELECT status FROM feed_fetch_logs WHERE feed_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
            )
            .pluck()
            .get('feed-cancel-mid'),
        ).toBe('canceled');
      });
      expect(
        db
          .prepare(
            'SELECT last_fetch_status, last_fetch_at FROM feeds WHERE id = ?',
          )
          .get('feed-cancel-mid'),
      ).toEqual({
        last_fetch_status: 'success',
        last_fetch_at: priorSyncAt,
      });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM articles WHERE feed_id = 'feed-cancel-mid' AND guid = 'discard-mid-1'",
          )
          .pluck()
          .get(),
      ).toBe(0);
      expect(stageEvents).not.toContain('crawl:https://cancel-mid.example/1');

      releaseSlowCrawl();
      await workerPromise;

      expect(getJob('reclaim-crawl-1')).toMatchObject({
        status: 'completed',
        attempts: 2,
      });
      expect(getJob(reclaimCrawl2.id)?.status).toBe('completed');
      expect(getJob('retry-backoff-job')).toMatchObject({
        status: 'completed',
        attempts: 1,
      });
      expect(activeSlowCrawls.peak).toBe(1);
    } finally {
      releaseCancelFetch();
      releaseSlowCrawl();
      await workerPromise?.catch(() => undefined);
      fetchPubSpy.mockRestore();
      fetchFeedSpy.mockRestore();
      isJevConfiguredSpy.mockRestore();
      aiSpy.mockRestore();
      jevSpy.mockRestore();
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });

  it('excludes feeds with non-empty poll_suspended_reason from background polling', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds } = await import('./poller');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const db = getDb();
    const now = Date.now();

    const fetched: string[] = [];
    const spy = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        fetched.push(feedId);
        return { success: true, articlesFound: 0, articlesNew: 0 };
      });

    db.prepare(
      `INSERT INTO feeds (id, url, enabled, poll_suspended_reason, last_fetch_at, created_at, updated_at)
       VALUES ('active-due', 'https://active.example/rss', 1, NULL, NULL, ?, ?),
              ('susp-410', 'https://gone.example/rss', 1, 'gone_410', NULL, ?, ?),
              ('susp-err', 'https://err.example/rss', 1, 'error_limit', NULL, ?, ?),
              ('susp-dup', 'https://dup.example/rss', 1, 'duplicate_redirect', NULL, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now);

    try {
      const stats = await pollFeeds();
      expect(stats.checked).toBe(1);
      expect(stats.due).toBe(1);
      expect(fetched).toEqual(['active-due']);
    } finally {
      spy.mockRestore();
    }
  });
});
