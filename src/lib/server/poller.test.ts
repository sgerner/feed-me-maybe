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
      });

    const jevSpy = vi
      .spyOn(jevMod, 'processJevArticle')
      .mockImplementation(async (articleId: string) => {
        await vi.advanceTimersByTimeAsync(500);
        executionOrder.push(`jev_process:${articleId}`);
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

  it('wakes the active worker non-blockingly so newly due feeds fetch immediately while another feed drains full-text crawls', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds, startPolling } = await import('./poller');
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const archiveMod = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, last_fetch_at, created_at, updated_at) VALUES (?, ?, ?, 1, 1, NULL, ?, ?)',
    ).run(
      'feed-crawl-burst',
      'https://crawl-burst.example/rss',
      'Crawl Burst',
      now,
      now,
    );

    let releaseCrawls!: () => void;
    const crawlGate = new Promise<void>((resolve) => {
      releaseCrawls = resolve;
    });
    let crawlsStarted = 0;

    const fetchSpy = vi
      .spyOn(fetcher, 'fetchFeed')
      .mockImplementation(async (url) => {
        if (url.includes('crawl-burst.example')) {
          return {
            success: true,
            title: 'Crawl Burst',
            items: Array.from({ length: 6 }, (_, i) => ({
              guid: `burst-item-${i}`,
              title: `Burst Story ${i}`,
              url: `https://crawl-burst.example/posts/${i}`,
              summary: 'Short teaser summary.',
              content: '<p>Short teaser summary.</p>',
              categories: [],
            })),
          };
        }
        return {
          success: true,
          title: 'Concurrent Newly Enabled Feed',
          items: [
            {
              guid: 'concurrent-item-1',
              title: 'Immediate Concurrent Story',
              url: 'https://concurrent-wake.example/posts/1',
              summary: 'Fetched without waiting on crawl burst.',
              content: '<p>Fetched without waiting on crawl burst.</p>',
              categories: [],
            },
          ],
        };
      });

    const crawlSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async () => {
        crawlsStarted += 1;
        await crawlGate;
        return {
          title: 'Expanded Burst Story',
          content:
            '<p>Expanded full-text publisher content completed after concurrent feed fetch.</p>',
          imageUrl: undefined,
        };
      });

    try {
      startPolling();
      // Initial 1s poll ingests feed-crawl-burst and starts 1 processing crawl for that feed
      await vi.advanceTimersByTimeAsync(1_000);
      expect(crawlsStarted).toBe(1);

      // While feed-crawl-burst's worker batch is blocked inside article_crawl, add a new due feed and call pollFeeds()
      await vi.advanceTimersByTimeAsync(2_000);
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, last_fetch_at, created_at, updated_at) VALUES (?, ?, ?, 1, 0, NULL, ?, ?)',
      ).run(
        'feed-concurrent-wake',
        'https://concurrent-wake.example/rss',
        'Concurrent Wake',
        Date.now(),
        Date.now(),
      );

      // Non-blocking pollFeeds() enqueues feed-concurrent-wake and wakes the active worker immediately!
      const wakePromise = pollFeeds();
      await vi.advanceTimersByTimeAsync(0);
      expect(crawlsStarted).toBe(1);

      const concurrentTitles = db
        .prepare('SELECT title FROM articles WHERE feed_id = ?')
        .pluck()
        .all('feed-concurrent-wake');
      expect(concurrentTitles).toEqual(['Immediate Concurrent Story']);

      // Release blocked crawls and let the worker drain cleanly
      releaseCrawls();
      await vi.advanceTimersByTimeAsync(0);
      const wakeResult = await wakePromise;
      expect(wakeResult.due).toBe(1);
      expect(wakeResult.enqueued).toHaveLength(1);

      const remainingCrawls = db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND status IN ('queued', 'processing')",
        )
        .pluck()
        .get();
      expect(remainingCrawls).toBe(0);
    } finally {
      fetchSpy.mockRestore();
      crawlSpy.mockRestore();
    }
  });
});
