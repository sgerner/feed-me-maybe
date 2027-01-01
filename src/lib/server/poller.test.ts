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

      await vi.advanceTimersByTimeAsync(5_000);

      const dispatched = dispatchFeedRefresh('feed-healthy-manual', {
        force: true,
      });
      expect(dispatched.job).not.toBeNull();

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

  it('executes newly enqueued crawl and AI jobs in the same poll cycle without backdated timestamps', async () => {
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { pollFeeds } = await import('./poller');
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const archiveMod = await import('#lib/server/archive.ts');
    const processorMod = await import('#lib/server/ai/processor.ts');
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

    const aiSpy = vi
      .spyOn(processorMod, 'processArticle')
      .mockImplementation(async (articleId: string) => {
        await vi.advanceTimersByTimeAsync(500);
        executionOrder.push(`ai_process:${articleId}`);
        db.prepare(
          `INSERT INTO article_ai_metadata (id, article_id, analysis_status, processed_at, created_at)
           VALUES (?, ?, 'ready', ?, ?)
           ON CONFLICT(article_id) DO UPDATE SET analysis_status = 'ready', processed_at = excluded.processed_at`,
        ).run(`ai-meta-${articleId}`, articleId, Date.now(), Date.now());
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
      ]);
      for (const job of jobs) {
        expect(job.completed_at).not.toBeNull();
        expect(job.completed_at!).toBeGreaterThanOrEqual(article.created_at);
      }
      expect(article.updated_at).toBeGreaterThan(article.created_at);
    } finally {
      fetchSpy.mockRestore();
      crawlSpy.mockRestore();
      aiSpy.mockRestore();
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
      await vi.advanceTimersByTimeAsync(1_000);
      expect(callCount).toBe(1);

      const inFlightRow = db
        .prepare(
          "SELECT id, started_at FROM jobs WHERE type = 'feed_fetch' AND status = 'processing'",
        )
        .get() as { id: string; started_at: number };
      expect(inFlightRow).toBeDefined();

      await vi.advanceTimersByTimeAsync(500);
      const followUp = dispatchFeedRefresh('feed-followup', { force: true });
      expect(followUp.queued).toBe(true);
      expect(followUp.job?.status).toBe('queued');

      expect(getNextQueuedJobAt(Date.now())).toBe(
        inFlightRow.started_at + FEED_FETCH_LEASE_MS,
      );

      setTimeoutSpy.mockClear();
      scheduleNextPoll();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(getJob(followUp.job!.id)?.status).toBe('queued');
      expect(callCount).toBe(1);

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
      await vi.advanceTimersByTimeAsync(1_000);
      expect(crawlsStarted).toBe(1);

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

      const wakePromise = pollFeeds();
      await vi.advanceTimersByTimeAsync(0);
      expect(crawlsStarted).toBe(1);

      const concurrentTitles = db
        .prepare('SELECT title FROM articles WHERE feed_id = ?')
        .pluck()
        .all('feed-concurrent-wake');
      expect(concurrentTitles).toEqual(['Immediate Concurrent Story']);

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

      const opmlResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
        <opml version="2.0">
          <body>
            <outline text="Imported Live Feed" xmlUrl="https://opml-live.example/feed.xml" />
          </body>
        </opml>`);
      expect(opmlResult).toMatchObject({ imported: 1, errors: [] });
      expect(wakeSpy).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(fetchedUrls).toContain('https://opml-live.example/feed.xml'),
      );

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

  it('coordinates startup attempt refund (#231), per-feed crawl fairness (#220), concurrent retry/resume wakeups, and feed cancellation (#256)', async () => {
    vi.useRealTimers();
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const ingester = await import('#lib/server/feed/ingester.ts');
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

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, error_count, last_fetch_status, created_at, updated_at)
       VALUES ('feed-reclaim-slow', 'https://reclaim-slow.example/rss', 'Reclaim Slow', 1, 1, 0, 'fetching', ?, ?),
              ('feed-fair-fast', 'https://fair-fast.example/rss', 'Fair Fast', 1, 1, 0, 'success', ?, ?),
              ('feed-resume-wake', 'https://resume-wake.example/rss', 'Resume Wake', 0, 1, 0, 'success', ?, ?),
              ('feed-retry-wake', 'https://retry-wake.example/rss', 'Retry Wake', 1, 0, 3, 'error', ?, ?),
              ('feed-cancel-mid', 'https://cancel-mid.example/rss', 'Cancel Mid', 1, 1, 0, 'success', ?, ?)`,
    ).run(now, now, now, now, now, now, now, now, now, now);

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-reclaim-1', 'feed-reclaim-slow', 'https://reclaim-slow.example/1', 'Reclaim 1', 'Teaser', '<p>Teaser</p>', ?, ?, ?),
              ('art-reclaim-2', 'feed-reclaim-slow', 'https://reclaim-slow.example/2', 'Reclaim 2', 'Teaser', '<p>Teaser</p>', ?, ?, ?),
              ('art-fair-fast', 'feed-fair-fast', 'https://fair-fast.example/1', 'Fair Fast 1', 'Teaser', '<p>Teaser</p>', ?, ?, ?),
              ('art-resume-1', 'feed-resume-wake', 'https://resume-wake.example/1', 'Resume 1', 'Teaser', '<p>Teaser</p>', ?, ?, ?),
              ('art-cancel-1', 'feed-cancel-mid', 'https://cancel-mid.example/1', 'Cancel 1', 'Teaser', '<p>Teaser</p>', ?, ?, ?)`,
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
    const activeSlowCrawls = { current: 0, peak: 0 };
    const crawledArticles: string[] = [];

    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => {
        crawledArticles.push(url);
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
                '<p>Teaser plus full publisher body after startup reclaim.</p>',
              imageUrl: undefined,
            };
          } finally {
            activeSlowCrawls.current -= 1;
          }
        }
        return {
          title: 'Fast Full Text',
          content: '<p>Teaser plus fast extracted publisher body.</p>',
          imageUrl: undefined,
        };
      });

    const fetchedFeeds: string[] = [];
    const ingestSpy = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        fetchedFeeds.push(feedId);
        return { success: true, articlesFound: 0, articlesNew: 0 };
      });

    let workerPromise: Promise<unknown> | null = null;
    try {
      workerPromise = runDueJobs({ maxJobs: 6 });

      await vi.waitFor(() => {
        expect(slowCrawlStarted).toBe(true);
        expect(getJob(fairFastCrawl.id)?.status).toBe('completed');
      });
      expect(activeSlowCrawls.peak).toBe(1);
      expect(getJob(reclaimCrawl2.id)?.status).toBe('processing');
      expect(getJob('reclaim-crawl-1')?.status).toBe('queued');

      db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
        'feed-cancel-mid',
      );
      expect(cancelQueuedArticleWorkForFeeds(['feed-cancel-mid'])).toBe(1);
      expect(getJob(cancelMidCrawl.id)).toBeNull();

      const resumeNow = Date.now();
      db.prepare(
        'UPDATE feeds SET enabled = 1, updated_at = ? WHERE id = ?',
      ).run(resumeNow, 'feed-resume-wake');
      const resumeSummary = reconcileResumedFeeds(['feed-resume-wake'], {
        now: resumeNow,
      });
      expect(resumeSummary.crawlJobsQueued).toBe(1);
      enqueueFeedFetch('feed-resume-wake', { now: resumeNow });
      enqueueFeedFetch('feed-retry-wake', {
        force: true,
        now: resumeNow,
      });
      wakePoller();

      await vi.waitFor(() => {
        expect(fetchedFeeds).toContain('feed-resume-wake');
        expect(fetchedFeeds).toContain('feed-retry-wake');
        expect(crawledArticles).toContain('https://resume-wake.example/1');
      });
      expect(crawledArticles).not.toContain('https://cancel-mid.example/1');

      releaseSlowCrawl();
      await workerPromise;

      expect(getJob('reclaim-crawl-1')).toMatchObject({
        status: 'completed',
        attempts: 2,
      });
      expect(getJob(reclaimCrawl2.id)?.status).toBe('completed');
      expect(activeSlowCrawls.peak).toBe(1);
    } finally {
      releaseSlowCrawl();
      await workerPromise?.catch(() => undefined);
      fetchPubSpy.mockRestore();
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
      expect(getNextQueuedJobAt(now + 10_000)).toBe(now + 60 * 60_000);
    } finally {
      processSpy.mockRestore();
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });

  it('handles concurrent mid-fetch pause-then-resume cancellation, manual retry resetAttempts, live wakeup, and bounded AI waves without clobbering resumed fetches', async () => {
    vi.useRealTimers();
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const processor = await import('#lib/server/ai/processor.ts');
    const { cancelActiveFetchLogsForFeeds } =
      await import('#lib/server/feed-management.ts');
    const {
      cancelQueuedArticleWorkForFeeds,
      enqueueFeedFetch,
      getJob,
      runDueJobs,
    } = await import('#lib/server/feed/job-queue.ts');
    const { reconcileResumedFeeds } =
      await import('#lib/server/feed/resume.ts');
    const { wakePoller } = await import('./poller');

    const db = getDb();
    const now = Date.now();
    const prevSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';

    const creds = encrypt(JSON.stringify({ apiKey: 'test-ai-key' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'race-ai-cfg',
      'test-provider',
      'test-model',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, error_count, last_fetch_status, created_at, updated_at)
       VALUES ('feed-race', 'https://race.example/rss', 'Race Feed', 1, 0, 'success', ?, ?),
              ('feed-backoff', 'https://backoff.example/rss', 'Backoff Feed', 1, 2, 'error', ?, ?)`,
    ).run(now, now, now, now);

    // Seed a queued backoff fetch on feed-backoff with attempts = 2 scheduled 10m in the future
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('backoff-job-1', 'feed_fetch', 'queued', '{"feedId":"feed-backoff"}', '{}', 2, 4, ?, ?)`,
    ).run(now + 600_000, now - 10_000);

    enqueueFeedFetch('feed-race', { force: true, now: now - 5 });

    let firstRaceCallEntered = false;
    let releaseFirstRaceCall!: () => void;
    const firstRaceGate = new Promise<void>((resolve) => {
      releaseFirstRaceCall = resolve;
    });
    let raceFetchCount = 0;
    let backoffFetched = false;

    const fetchFeedSpy = vi
      .spyOn(fetcher, 'fetchFeed')
      .mockImplementation(async (url) => {
        if (url.includes('race.example')) {
          raceFetchCount += 1;
          const callNum = raceFetchCount;
          if (callNum === 1) {
            firstRaceCallEntered = true;
            await firstRaceGate;
            return {
              success: true,
              title: 'Race Feed',
              items: [
                {
                  title: 'Stale Canceled Item',
                  url: 'https://race.example/stale-canceled',
                  guid: 'stale-canceled-guid',
                  summary: 'Should be discarded because call 1 was canceled',
                  content: '<p>Should be discarded</p>',
                  categories: [],
                },
              ],
            };
          }
          return {
            success: true,
            title: 'Race Feed',
            items: [
              {
                title: 'Fresh Resumed Item',
                url: 'https://race.example/fresh-resumed',
                guid: 'fresh-resumed-guid',
                summary: 'Committed after resume',
                content: '<p>Committed after resume</p>',
                categories: [],
              },
            ],
          };
        }
        backoffFetched = true;
        return {
          success: true,
          title: 'Backoff Feed',
          items: [],
        };
      });

    let aiProcessedCount = 0;
    const processSpy = vi
      .spyOn(processor, 'processArticle')
      .mockImplementation(async (articleId: string) => {
        const activeAi = db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status IN ('queued', 'processing')",
          )
          .pluck()
          .get() as number;
        expect(activeAi).toBeLessThanOrEqual(25);
        aiProcessedCount += 1;
        db.prepare(
          `INSERT INTO article_ai_metadata (id, article_id, analysis_status, processed_at, created_at)
           VALUES (?, ?, 'ready', ?, ?)
           ON CONFLICT(article_id) DO UPDATE SET analysis_status = 'ready', processed_at = excluded.processed_at`,
        ).run(`meta-${articleId}`, articleId, Date.now(), Date.now());
      });

    let workerPromise: Promise<unknown> | null = null;
    try {
      workerPromise = runDueJobs({ maxJobs: 40 });
      await vi.waitFor(() => {
        expect(firstRaceCallEntered).toBe(true);
      });

      // Pause feed-race mid-fetch -> cancels active fetch log
      const pauseNow = Date.now();
      db.prepare(
        'UPDATE feeds SET enabled = 0, updated_at = ? WHERE id = ?',
      ).run(pauseNow, 'feed-race');
      expect(cancelActiveFetchLogsForFeeds(['feed-race'], pauseNow)).toBe(1);
      cancelQueuedArticleWorkForFeeds(['feed-race']);

      // Seed 30 unread backlog stories on paused feed-race so resume caps immediate AI jobs at 25
      const insertArticle = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-race', ?, ?, 'Unread summary', '<p>Unread summary</p>', 0, 0, ?, ?, ?)`,
      );
      db.transaction(() => {
        for (let i = 0; i < 30; i += 1) {
          insertArticle.run(
            `race-art-${i}`,
            `https://race.example/a-${i}`,
            `Race Story ${i}`,
            pauseNow - i,
            pauseNow,
            pauseNow,
          );
        }
      })();

      // Immediately re-enable feed-race and trigger manual retry (resetAttempts: true) on feed-backoff
      const resumeNow = Date.now();
      db.prepare(
        'UPDATE feeds SET enabled = 1, updated_at = ? WHERE id = ?',
      ).run(resumeNow, 'feed-race');
      const resumeRes = reconcileResumedFeeds(['feed-race'], {
        now: resumeNow,
      });
      expect(resumeRes.aiJobsQueued).toBe(25);

      const retriedJob = enqueueFeedFetch('feed-backoff', {
        force: true,
        resetAttempts: true,
        now: resumeNow,
      });
      expect(getJob(retriedJob.id)).toMatchObject({
        status: 'queued',
        attempts: 0,
      });

      wakePoller();

      // Release the stale in-flight call 1 after feed-race has already been re-enabled
      releaseFirstRaceCall();
      await workerPromise;
      // Drain second AI wave
      await runDueJobs({ maxJobs: 40 });

      expect(backoffFetched).toBe(true);
      expect(raceFetchCount).toBe(2);
      // Stale call 1 must stay 'canceled' and never commit 'stale-canceled-guid'
      expect(
        db
          .prepare('SELECT COUNT(*) FROM articles WHERE guid = ?')
          .pluck()
          .get('stale-canceled-guid'),
      ).toBe(0);
      expect(
        db
          .prepare('SELECT COUNT(*) FROM articles WHERE guid = ?')
          .pluck()
          .get('fresh-resumed-guid'),
      ).toBe(1);
      const statuses = db
        .prepare(
          'SELECT status FROM feed_fetch_logs WHERE feed_id = ? ORDER BY created_at ASC, rowid ASC',
        )
        .pluck()
        .all('feed-race');
      expect(statuses).toEqual(['canceled', 'success']);
      expect(aiProcessedCount).toBe(31);
    } finally {
      releaseFirstRaceCall();
      await workerPromise?.catch(() => undefined);
      fetchFeedSpy.mockRestore();
      processSpy.mockRestore();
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

  it('suspends feeds with unreadable credentials across 15 poll cycles without hitting error_limit or sending outbound requests and resumes automatically once APP_SECRET matches', async () => {
    const originalSecret = process.env.APP_SECRET;
    const originalProxy = process.env.PROXY_BASE_URL;
    const secretA = 'poller-secret-alpha-at-least-thirty-two-bytes-long!';
    const secretB = 'poller-secret-bravo-at-least-thirty-two-bytes-long!';
    process.env.APP_SECRET = secretA;
    process.env.PROXY_BASE_URL = 'https://proxy.example.test';

    const { getDb } = await import('#lib/server/db/index.ts');
    const { protectFeedSecret, buildBasicAuthorizationHeader } =
      await import('#lib/server/feed-auth.ts');
    const { pollFeeds } = await import('./poller');
    const { dispatchAllFeedsRefresh } = await import('./feed-management');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const archiveMod = await import('#lib/server/archive.ts');
    const db = getDb();
    const baseNow = Date.now();

    const fetchSpy = vi
      .spyOn(fetcher, 'fetchFeed')
      .mockImplementation(async (url) => ({
        success: true,
        title: url.includes('manual') ? 'Manual Private' : 'Scheduled Private',
        items: [
          {
            guid: `recovered-${url}`,
            title: 'Recovered Authenticated Item',
            url: url.replace('/rss.xml', '/posts/1'),
            summary: 'Short RSS teaser.',
            content: '<p>Short RSS teaser.</p>',
            categories: [],
          },
        ],
      }));
    const crawlSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValue({
        title: 'Recovered Authenticated Item',
        content:
          '<p>Full authenticated publisher article body extracted once APP_SECRET was restored on the container.</p>',
        imageUrl: undefined,
      });

    try {
      const encPw = protectFeedSecret('member-pw');
      const encCookie = protectFeedSecret('member_session=abc123');

      db.prepare(
        `INSERT INTO feeds (
          id, url, title, enabled, use_proxy, fetch_full_text, poll_interval_mins,
          auth_username, auth_password, cookie_header, last_fetch_at, created_at, updated_at
        ) VALUES
          ('feed-sched-secret', 'https://scheduled-private.example/rss.xml', 'Scheduled Private', 1, 1, 1, 5, 'alice', ?, ?, NULL, ?, ?),
          ('feed-manual-secret', 'https://manual-private.example/rss.xml', 'Manual Private', 1, 1, 0, 5, 'alice', ?, ?, NULL, ?, ?)`,
      ).run(
        encPw,
        encCookie,
        baseNow,
        baseNow,
        encPw,
        encCookie,
        baseNow,
        baseNow,
      );

      // Simulate container restart with mismatched APP_SECRET and run 15 poll cycles (> 10 error_limit)
      process.env.APP_SECRET = secretB;
      for (let cycle = 0; cycle < 15; cycle++) {
        await pollFeeds(baseNow + cycle * 60 * 60_000);
      }

      // Zero outbound/proxy requests and both feeds suspended as credentials_unreadable with error_count = 0 (never error_limit)
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(crawlSpy).not.toHaveBeenCalled();
      const suspendedRows = db
        .prepare(
          'SELECT id, enabled, error_count, poll_suspended_reason, last_fetch_status FROM feeds ORDER BY id ASC',
        )
        .all();
      expect(suspendedRows).toEqual([
        {
          id: 'feed-manual-secret',
          enabled: 1,
          error_count: 0,
          poll_suspended_reason: 'credentials_unreadable',
          last_fetch_status: 'error',
        },
        {
          id: 'feed-sched-secret',
          enabled: 1,
          error_count: 0,
          poll_suspended_reason: 'credentials_unreadable',
          last_fetch_status: 'error',
        },
      ]);

      // Manual refresh under wrong APP_SECRET keeps feeds suspended and sends zero requests
      const blockedRefresh = dispatchAllFeedsRefresh({ force: true });
      expect(blockedRefresh.queued).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Restore matching APP_SECRET: manual refresh recovers feed-manual-secret, and scheduled pollFeeds recovers if suspended
      process.env.APP_SECRET = secretA;

      // Keep feed-sched-secret in credentials_unreadable with future last_fetch_at for manual test vs due scheduled poll test:
      // Test dispatchAllFeedsRefresh on feed-manual-secret first by disabling feed-sched-secret momentarily, then re-enabling for scheduled pollFeeds!
      db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
        'feed-sched-secret',
      );
      const manualRecovery = dispatchAllFeedsRefresh({ force: true });
      expect(manualRecovery.queued).toBe(1);
      await runDueJobs({ now: baseNow + 20 * 60 * 60_000, maxJobs: 10 });
      expect(
        db
          .prepare(
            'SELECT poll_suspended_reason, error_count, last_fetch_status FROM feeds WHERE id = ?',
          )
          .get('feed-manual-secret'),
      ).toEqual({
        poll_suspended_reason: null,
        error_count: 0,
        last_fetch_status: 'success',
      });

      // Re-enable feed-sched-secret (still poll_suspended_reason = 'credentials_unreadable') and run scheduled pollFeeds()
      db.prepare('UPDATE feeds SET enabled = 1 WHERE id = ?').run(
        'feed-sched-secret',
      );
      await pollFeeds(baseNow + 21 * 60 * 60_000);

      expect(
        db
          .prepare(
            'SELECT poll_suspended_reason, error_count, last_fetch_status FROM feeds WHERE id = ?',
          )
          .get('feed-sched-secret'),
      ).toEqual({
        poll_suspended_reason: null,
        error_count: 0,
        last_fetch_status: 'success',
      });

      // Verify decrypted headers were used and proxy was bypassed for private feed & crawl
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://scheduled-private.example/rss.xml',
        expect.objectContaining({
          proxyBaseUrl: undefined,
          authorization: buildBasicAuthorizationHeader('alice', 'member-pw'),
          cookie: 'member_session=abc123',
        }),
      );
      expect(crawlSpy).toHaveBeenCalledWith(
        'https://scheduled-private.example/posts/1',
        undefined,
        undefined,
        expect.objectContaining({
          authorization: buildBasicAuthorizationHeader('alice', 'member-pw'),
          cookie: 'member_session=abc123',
        }),
      );
    } finally {
      fetchSpy.mockRestore();
      crawlSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
      if (originalProxy === undefined) delete process.env.PROXY_BASE_URL;
      else process.env.PROXY_BASE_URL = originalProxy;
    }
  });

  it('persists last_history_prune_at and skips startup pruning on restarts within 24 hours', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds, stopPolling } = await import('./poller');
    const logging = await import('#lib/server/logging.ts');
    const db = getDb();
    const baseNow = 1_750_000_000_000;
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;

    const pruneSpy = vi.spyOn(logging, 'pruneOperationalHistory');
    try {
      await pollFeeds(baseNow);
      expect(pruneSpy).toHaveBeenCalledTimes(1);
      expect(pruneSpy).toHaveBeenLastCalledWith(baseNow);
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'last_history_prune_at'",
          )
          .pluck()
          .get(),
      ).toBe(String(baseNow));

      // Simulate server restart 2 hours later: cached schedule resets, DB skips startup prune
      stopPolling();
      await pollFeeds(baseNow + 2 * hourMs);
      expect(pruneSpy).toHaveBeenCalledTimes(1);

      // Still skipped just before 24 hours
      await pollFeeds(baseNow + dayMs - 1);
      expect(pruneSpy).toHaveBeenCalledTimes(1);

      // Runs again once 24 hours have elapsed and updates persisted timestamp
      await pollFeeds(baseNow + dayMs);
      expect(pruneSpy).toHaveBeenCalledTimes(2);
      expect(pruneSpy).toHaveBeenLastCalledWith(baseNow + dayMs);
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'last_history_prune_at'",
          )
          .pluck()
          .get(),
      ).toBe(String(baseNow + dayMs));
    } finally {
      pruneSpy.mockRestore();
    }
  });

  it('ignores future or invalid last_history_prune_at values so due pruning still runs', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds, stopPolling } = await import('./poller');
    const logging = await import('#lib/server/logging.ts');
    const db = getDb();
    const baseNow = 1_750_000_000_000;

    const pruneSpy = vi.spyOn(logging, 'pruneOperationalHistory');
    try {
      // Future timestamp (e.g. clock rolled back)
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('last_history_prune_at', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(String(baseNow + 60_000), baseNow);
      stopPolling();
      await pollFeeds(baseNow);
      expect(pruneSpy).toHaveBeenCalledTimes(1);
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'last_history_prune_at'",
          )
          .pluck()
          .get(),
      ).toBe(String(baseNow));

      // Invalid / corrupt value
      db.prepare(
        "UPDATE app_settings SET value = 'not-a-timestamp' WHERE key = 'last_history_prune_at'",
      ).run();
      stopPolling();
      await pollFeeds(baseNow + 1_000);
      expect(pruneSpy).toHaveBeenCalledTimes(2);
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'last_history_prune_at'",
          )
          .pluck()
          .get(),
      ).toBe(String(baseNow + 1_000));
    } finally {
      pruneSpy.mockRestore();
    }
  });

  it('advances in-memory prune schedule on error without persisting last_history_prune_at', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds, stopPolling } = await import('./poller');
    const logging = await import('#lib/server/logging.ts');
    const db = getDb();
    const baseNow = 1_750_000_000_000;
    const hourMs = 60 * 60 * 1000;

    const pruneSpy = vi
      .spyOn(logging, 'pruneOperationalHistory')
      .mockImplementationOnce(() => {
        throw new Error('simulated transient prune lock');
      });
    try {
      await pollFeeds(baseNow);
      expect(pruneSpy).toHaveBeenCalledTimes(1);
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'last_history_prune_at'",
          )
          .pluck()
          .get(),
      ).toBeUndefined();

      // Next poll in the same process does not tight-loop on transient failure
      await pollFeeds(baseNow + hourMs);
      expect(pruneSpy).toHaveBeenCalledTimes(1);

      // After restart, unpersisted timestamp allows pruning to retry and persist on success
      stopPolling();
      await pollFeeds(baseNow + 2 * hourMs);
      expect(pruneSpy).toHaveBeenCalledTimes(2);
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'last_history_prune_at'",
          )
          .pluck()
          .get(),
      ).toBe(String(baseNow + 2 * hourMs));
    } finally {
      pruneSpy.mockRestore();
    }
  });

  it('drains only in-flight jobs and skips mid-loop and exit backfills when stopPolling is called mid-batch', async () => {
    vi.useRealTimers();
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const { pollFeeds, startPolling, stopPolling } = await import('./poller');
    const db = getDb();
    const now = Date.now();

    const creds = encrypt(JSON.stringify({ apiKey: 'test-ai-key' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'drain-ai-cfg',
      'test-provider',
      'test-model',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );

    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, last_fetch_at, created_at, updated_at) VALUES (?, ?, ?, 1, 1, NULL, ?, ?)',
    );
    for (let i = 0; i < 6; i += 1) {
      insertFeed.run(
        `feed-drain-${i}`,
        `https://drain-${i}.example/rss`,
        `Drain Feed ${i}`,
        now,
        now,
      );
    }

    let releasePaused!: () => void;
    const pauseGate = new Promise<void>((resolve) => {
      releasePaused = resolve;
    });
    const startedFeeds: string[] = [];

    const ingestSpy = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        startedFeeds.push(feedId);
        if (startedFeeds.length <= 3) {
          await pauseGate;
        }
        return { success: true, articlesFound: 1, articlesNew: 1 };
      });

    try {
      startPolling();
      const cyclePromise = pollFeeds(now);

      await vi.waitFor(() => {
        expect(startedFeeds).toHaveLength(3);
      });

      // Seed backfill-eligible article after startup backfill so any post-stop
      // mid-loop or exit backfill would enqueue crawl/AI jobs or flush ranking.
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
         VALUES ('drain-backfill-art', 'feed-drain-0', 'https://drain-0.example/post-1', 'Drain Backfill', 'Teaser', '<p>Teaser</p>', 0, 0, ?, ?, ?)`,
      ).run(now, now, now);

      stopPolling();
      releasePaused();

      const cycle = await cyclePromise;
      expect(cycle.worker.processed).toBe(3);
      expect(cycle.worker.completed).toBe(3);
      expect(startedFeeds).toHaveLength(3);

      const feedJobCounts = db
        .prepare(
          "SELECT status, COUNT(*) as count FROM jobs WHERE type = 'feed_fetch' GROUP BY status ORDER BY status ASC",
        )
        .all() as Array<{ status: string; count: number }>;
      expect(feedJobCounts).toEqual([
        { status: 'completed', count: 3 },
        { status: 'queued', count: 3 },
      ]);

      const backfillJobCount = db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type IN ('article_crawl', 'ai_process')",
        )
        .pluck()
        .get();
      expect(backfillJobCount).toBe(0);
    } finally {
      releasePaused();
      ingestSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('ignores wakePoller and runDueJobs budget expansion after stopPolling while a poll cycle is draining', async () => {
    vi.useRealTimers();
    const { getDb } = await import('#lib/server/db/index.ts');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const { enqueueFeedFetch, runDueJobs, wakeActiveWorker } =
      await import('#lib/server/feed/job-queue.ts');
    const { pollFeeds, startPolling, stopPolling, wakePoller } =
      await import('./poller');
    const db = getDb();
    const now = Date.now();

    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, last_fetch_at, created_at, updated_at) VALUES (?, ?, ?, 1, NULL, ?, ?)',
    );
    for (let i = 0; i < 24; i += 1) {
      insertFeed.run(
        `feed-wake-drain-${i}`,
        `https://wake-drain-${i}.example/rss`,
        `Wake Drain ${i}`,
        now,
        now,
      );
    }

    let releasePaused!: () => void;
    const pauseGate = new Promise<void>((resolve) => {
      releasePaused = resolve;
    });
    const startedFeeds: string[] = [];

    const ingestSpy = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        startedFeeds.push(feedId);
        if (startedFeeds.length <= 3) {
          await pauseGate;
        }
        return { success: true, articlesFound: 0, articlesNew: 0 };
      });

    try {
      startPolling();
      const cyclePromise = pollFeeds(now);

      await vi.waitFor(() => {
        expect(startedFeeds).toHaveLength(3);
      });

      stopPolling();

      for (let i = 0; i < 4; i += 1) {
        const lateFeedId = `feed-wake-late-${i}`;
        insertFeed.run(
          lateFeedId,
          `https://wake-late-${i}.example/rss`,
          `Wake Late ${i}`,
          now,
          now,
        );
        enqueueFeedFetch(lateFeedId, { now });
      }

      wakePoller();
      expect(wakeActiveWorker({ maxJobs: 24 })).toBe(false);
      const duplicateRunPromise = runDueJobs({ maxJobs: 24 });

      releasePaused();
      const [cycle, duplicateResult] = await Promise.all([
        cyclePromise,
        duplicateRunPromise,
      ]);

      expect(cycle.worker.processed).toBe(3);
      expect(cycle.worker.completed).toBe(3);
      expect(duplicateResult).toEqual(cycle.worker);
      expect(startedFeeds).toHaveLength(3);

      const feedJobCounts = db
        .prepare(
          "SELECT status, COUNT(*) as count FROM jobs WHERE type = 'feed_fetch' GROUP BY status ORDER BY status ASC",
        )
        .all() as Array<{ status: string; count: number }>;
      expect(feedJobCounts).toEqual([
        { status: 'completed', count: 3 },
        { status: 'queued', count: 25 },
      ]);
    } finally {
      releasePaused();
      ingestSpy.mockRestore();
    }
  });

  it('invokes expireAgingUnreadArticles on the 24-hour maintenance cadence and continues polling if retention throws', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds, stopPolling } = await import('./poller');
    const articleState = await import('#lib/server/article-state.ts');
    const db = getDb();
    const baseNow = 1_760_000_000_000;
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;

    const expireSpy = vi
      .spyOn(articleState, 'expireAgingUnreadArticles')
      .mockImplementationOnce(() => {
        throw new Error('simulated unread retention failure');
      });

    try {
      stopPolling();
      // First cycle: retention throws, error is logged under poller.unread-retention,
      // last_history_prune_at is still persisted, and pollFeeds resolves cleanly.
      const firstResult = await pollFeeds(baseNow);
      expect(firstResult).toBeDefined();
      expect(expireSpy).toHaveBeenCalledTimes(1);
      expect(expireSpy).toHaveBeenLastCalledWith(baseNow);

      const errorRow = db
        .prepare(
          "SELECT source, message FROM app_error_logs WHERE source = 'poller.unread-retention' ORDER BY created_at DESC LIMIT 1",
        )
        .get() as { source: string; message: string } | undefined;
      expect(errorRow?.source).toBe('poller.unread-retention');
      expect(errorRow?.message).toContain('simulated unread retention failure');
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'last_history_prune_at'",
          )
          .pluck()
          .get(),
      ).toBe(String(baseNow));

      // Within 24 hours: skipped
      await pollFeeds(baseNow + 2 * hourMs);
      expect(expireSpy).toHaveBeenCalledTimes(1);

      // At 24 hours: runs again
      await pollFeeds(baseNow + dayMs);
      expect(expireSpy).toHaveBeenCalledTimes(2);
      expect(expireSpy).toHaveBeenLastCalledWith(baseNow + dayMs);
    } finally {
      expireSpy.mockRestore();
    }
  });

  it('triggers background OPML sync without global last_opml_sync_at gating, wakes poller on additions, and logs errors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const pollerMod = await import('./poller');
    const { pollFeeds, startPolling, stopPolling } = pollerMod;
    const jobQueue = await import('#lib/server/feed/job-queue.ts');
    const opmlSubs = await import('#lib/server/opml-subscriptions.ts');
    const db = getDb();
    const baseNow = 1_760_100_000_000;
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;

    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    };

    const wakeWorkerSpy = vi.spyOn(jobQueue, 'wakeActiveWorker');
    const syncDueSpy = vi
      .spyOn(opmlSubs, 'syncDueOpmlSubscriptions')
      .mockResolvedValueOnce({
        checked: 1,
        synced: 1,
        notModified: 0,
        failed: 0,
        added: 2,
      })
      .mockRejectedValueOnce(new Error('simulated opml runner crash'));

    try {
      stopPolling();
      startPolling();
      wakeWorkerSpy.mockClear();
      await pollFeeds(baseNow);
      await flushMicrotasks();

      expect(syncDueSpy).toHaveBeenCalledTimes(1);
      expect(syncDueSpy).toHaveBeenLastCalledWith(baseNow, {
        intervalMs: dayMs,
        signal: expect.any(AbortSignal),
        shouldContinue: expect.any(Function),
      });
      expect(wakeWorkerSpy).toHaveBeenCalledWith({ maxJobs: 24 });
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'last_opml_sync_at'",
          )
          .pluck()
          .get(),
      ).toBeUndefined();

      // Next poll cycle within 24 hours still triggers per-row due check (no global 24h gate)
      await pollFeeds(baseNow + 4 * hourMs);
      await flushMicrotasks();

      expect(syncDueSpy).toHaveBeenCalledTimes(2);
      expect(syncDueSpy).toHaveBeenLastCalledWith(baseNow + 4 * hourMs, {
        intervalMs: dayMs,
        signal: expect.any(AbortSignal),
        shouldContinue: expect.any(Function),
      });

      const errorRow = db
        .prepare(
          "SELECT source, message FROM app_error_logs WHERE source = 'poller.opml-sync' ORDER BY created_at DESC LIMIT 1",
        )
        .get() as { source: string; message: string } | undefined;
      expect(errorRow?.source).toBe('poller.opml-sync');
      expect(errorRow?.message).toContain('simulated opml runner crash');
    } finally {
      wakeWorkerSpy.mockRestore();
      syncDueSpy.mockRestore();
    }
  });

  it('enqueues and ingests healthy due feeds without waiting on a hanging OPML fetch and enforces single-flight OPML sync', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds, stopPolling } = await import('./poller');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const networkMod = await import('#lib/server/network.ts');
    const { createOpmlSubscription } =
      await import('#lib/server/opml-subscriptions.ts');
    const db = getDb();
    const baseNow = 1_760_200_000_000;

    const opmlUrl = 'https://slow-opml.example/blogroll.opml';
    const importedFeedUrl = 'https://from-slow-opml.example/rss.xml';
    await createOpmlSubscription({
      url: opmlUrl,
      syncNow: false,
      now: baseNow,
    });

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run(
      'feed-healthy',
      'https://healthy-feed.example/rss.xml',
      baseNow,
      baseNow,
    );

    let opmlFetchEnteredResolve!: () => void;
    const opmlFetchEntered = new Promise<void>((resolve) => {
      opmlFetchEnteredResolve = resolve;
    });
    let releaseOpmlFetch!: () => void;
    const opmlFetchGate = new Promise<void>((resolve) => {
      releaseOpmlFetch = resolve;
    });

    const ingestedFeeds: string[] = [];
    const ingestSpy = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        ingestedFeeds.push(feedId);
        db.prepare(
          `UPDATE feeds
           SET last_fetch_at = ?, last_fetch_status = 'ok', updated_at = ?
           WHERE id = ?`,
        ).run(baseNow, baseNow, feedId);
        return {
          success: true,
          articlesFound: 0,
          articlesNew: 0,
        };
      });

    const opmlXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><head><title>Slow Blogroll</title></head><body>
  <outline text="Imported Feed" type="rss" xmlUrl="${importedFeedUrl}" />
</body></opml>`;

    const fetchSafeSpy = vi
      .spyOn(networkMod, 'fetchSafe')
      .mockImplementation(async (url) => {
        if (String(url) === opmlUrl) {
          opmlFetchEnteredResolve();
          await opmlFetchGate;
          return {
            response: new Response(opmlXml, {
              status: 200,
              headers: { 'Content-Type': 'text/x-opml' },
            }),
            finalUrl: opmlUrl,
            permanentRedirect: false,
          };
        }
        throw new Error(`Unexpected fetchSafe URL: ${String(url)}`);
      });

    try {
      stopPolling();

      // pollFeeds enqueues due feed_fetch synchronously and completes healthy feed ingestion
      // while the remote OPML fetch is still hanging.
      const pollPromise = pollFeeds(baseNow);
      const queuedImmediately = db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status IN ('queued', 'processing')",
        )
        .pluck()
        .get() as number;
      expect(queuedImmediately).toBeGreaterThanOrEqual(1);

      const firstCycle = await pollPromise;
      await opmlFetchEntered;

      expect(firstCycle.due).toBe(1);
      expect(ingestedFeeds).toEqual(['feed-healthy']);
      expect(fetchSafeSpy).toHaveBeenCalledTimes(1);

      // A second pollFeeds while the OPML sync is in flight must not launch a duplicate pass.
      await pollFeeds(baseNow + 60_000);
      expect(fetchSafeSpy).toHaveBeenCalledTimes(1);

      // Release the hanging OPML fetch and confirm the background sync completes and imports its feed.
      releaseOpmlFetch();
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
      expect(
        db.prepare('SELECT id FROM feeds WHERE url = ?').get(importedFeedUrl),
      ).toBeDefined();
    } finally {
      releaseOpmlFetch();
      ingestSpy.mockRestore();
      fetchSafeSpy.mockRestore();
    }
  });

  it('syncs syncNow:false subscriptions on the next poll cycle and syncs post-startup subscriptions at 24h instead of 48h', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds, stopPolling } = await import('./poller');
    const networkMod = await import('#lib/server/network.ts');
    const { createOpmlSubscription } =
      await import('#lib/server/opml-subscriptions.ts');
    const db = getDb();
    const baseNow = 1_760_300_000_000;
    const minMs = 60 * 1000;
    const dayMs = 24 * 60 * minMs;

    const postStartupUrl = 'https://post-startup-opml.example/blogroll.opml';
    const deferredUrl = 'https://sync-now-false-opml.example/blogroll.opml';
    const xmlFor = (feedUrl: string, title: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><head><title>${title}</title></head><body>
  <outline text="${title}" type="rss" xmlUrl="${feedUrl}" />
</body></opml>`;

    const fetchedUrls: string[] = [];
    const fetchSafeSpy = vi
      .spyOn(networkMod, 'fetchSafe')
      .mockImplementation(async (url) => {
        const href = String(url);
        fetchedUrls.push(href);
        if (href === postStartupUrl) {
          return {
            response: new Response(
              xmlFor(
                'https://post-startup-feed.example/rss.xml',
                'Post Startup',
              ),
              { status: 200, headers: { 'Content-Type': 'text/x-opml' } },
            ),
            finalUrl: postStartupUrl,
            permanentRedirect: false,
          };
        }
        return {
          response: new Response(
            xmlFor('https://deferred-feed.example/rss.xml', 'Deferred'),
            { status: 200, headers: { 'Content-Type': 'text/x-opml' } },
          ),
          finalUrl: deferredUrl,
          permanentRedirect: false,
        };
      });

    const flushMicrotasks = async () => {
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
    };

    try {
      stopPolling();

      // Startup poll with no OPML subscriptions yet
      await pollFeeds(baseNow);
      await flushMicrotasks();
      expect(fetchedUrls).toEqual([]);

      // 5 minutes after startup, add one synced subscription and one syncNow: false subscription
      const addedAt = baseNow + 5 * minMs;
      await createOpmlSubscription({
        url: postStartupUrl,
        syncNow: true,
        now: addedAt,
      });
      await createOpmlSubscription({
        url: deferredUrl,
        syncNow: false,
        now: addedAt,
      });
      expect(fetchedUrls).toEqual([postStartupUrl]);

      // Next poll cycle 5 minutes later: syncNow:false syncs immediately, postStartup is not yet due
      await pollFeeds(baseNow + 10 * minMs);
      await flushMicrotasks();
      expect(fetchedUrls).toEqual([postStartupUrl, deferredUrl]);

      // At 24h after startup (only 23h55m after addedAt): neither is due yet
      await pollFeeds(baseNow + dayMs);
      await flushMicrotasks();
      expect(fetchedUrls).toEqual([postStartupUrl, deferredUrl]);

      // At 24h after postStartup was created/synced: postStartup syncs on time (not delayed to 48h)
      await pollFeeds(addedAt + dayMs);
      await flushMicrotasks();
      expect(fetchedUrls).toEqual([
        postStartupUrl,
        deferredUrl,
        postStartupUrl,
      ]);

      const postStartupRow = db
        .prepare('SELECT last_synced_at FROM opml_subscriptions WHERE url = ?')
        .get(postStartupUrl) as { last_synced_at: number | null } | undefined;
      expect(postStartupRow?.last_synced_at).toBe(addedAt + dayMs);
    } finally {
      fetchSafeSpy.mockRestore();
    }
  });

  it('applies per-row cooldown on failing OPML subscriptions and detaches in-flight OPML sync cleanly on stopPolling', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds, stopPolling } = await import('./poller');
    const networkMod = await import('#lib/server/network.ts');
    const opmlSubs = await import('#lib/server/opml-subscriptions.ts');
    const db = getDb();
    const baseNow = 1_760_400_000_000;
    const minMs = 60 * 1000;
    const hourMs = 60 * minMs;

    const flakyUrl = 'https://flaky-opml.example/blogroll.opml';
    const { subscription } = await opmlSubs.createOpmlSubscription({
      url: flakyUrl,
      syncNow: false,
      now: baseNow,
    });

    let shouldFail = true;
    const fetchSafeSpy = vi
      .spyOn(networkMod, 'fetchSafe')
      .mockImplementation(async () => {
        if (shouldFail) {
          return {
            response: new Response('Service Unavailable', { status: 503 }),
            finalUrl: flakyUrl,
            permanentRedirect: false,
          };
        }
        return {
          response: new Response(
            `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><head><title>Recovered</title></head><body>
  <outline text="Recovered Feed" type="rss" xmlUrl="https://recovered-feed.example/rss.xml" />
</body></opml>`,
            { status: 200, headers: { 'Content-Type': 'text/x-opml' } },
          ),
          finalUrl: flakyUrl,
          permanentRedirect: false,
        };
      });

    const flushMicrotasks = async () => {
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
    };

    try {
      stopPolling();

      // First poll fails and records last_error + updated_at
      await pollFeeds(baseNow);
      await flushMicrotasks();
      expect(fetchSafeSpy).toHaveBeenCalledTimes(1);
      const afterFail = opmlSubs.getOpmlSubscriptionById(subscription.id);
      expect(afterFail?.last_error).toContain('HTTP 503');
      expect(afterFail?.last_synced_at).toBeNull();

      // Within the 1-hour cooldown: skipped on subsequent poll cycles
      await pollFeeds(baseNow + 30 * minMs);
      await flushMicrotasks();
      expect(fetchSafeSpy).toHaveBeenCalledTimes(1);

      // Once cooldown elapses: retried and succeeds
      shouldFail = false;
      await pollFeeds(baseNow + hourMs);
      await flushMicrotasks();
      expect(fetchSafeSpy).toHaveBeenCalledTimes(2);
      const afterRecover = opmlSubs.getOpmlSubscriptionById(subscription.id);
      expect(afterRecover?.last_error).toBe('');
      expect(afterRecover?.last_synced_at).toBe(baseNow + hourMs);

      // Verify stopPolling detaches an in-flight background OPML sync without unhandled rejections
      let rejectDeferred!: (err: Error) => void;
      const deferred = new Promise<
        Awaited<ReturnType<typeof opmlSubs.syncDueOpmlSubscriptions>>
      >((_resolve, reject) => {
        rejectDeferred = reject;
      });
      const syncSpy = vi
        .spyOn(opmlSubs, 'syncDueOpmlSubscriptions')
        .mockReturnValueOnce(deferred);
      try {
        await pollFeeds(baseNow + 2 * hourMs);
        stopPolling();
        rejectDeferred(new Error('late rejection after stopPolling'));
        await flushMicrotasks();
        const lateErrors = db
          .prepare(
            "SELECT COUNT(*) FROM app_error_logs WHERE source = 'poller.opml-sync'",
          )
          .pluck()
          .get() as number;
        expect(lateErrors).toBe(0);
      } finally {
        syncSpy.mockRestore();
      }
    } finally {
      fetchSafeSpy.mockRestore();
    }
  });

  it('aborts in-flight background OPML fetches on stopPolling, skips post-fetch writes, and prevents overlapping syncs on restart', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds, stopPolling } = await import('./poller');
    const networkMod = await import('#lib/server/network.ts');
    const opmlMod = await import('#lib/server/opml.ts');
    const opmlSubs = await import('#lib/server/opml-subscriptions.ts');
    const db = getDb();
    const baseNow = 1_760_500_000_000;

    const opmlUrl = 'https://abort-test.example/blogroll.opml';
    const importedFeedUrl = 'https://abort-imported.example/rss.xml';
    const opmlXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><head><title>Abort Test</title></head><body>
  <outline text="Abort Feed" type="rss" xmlUrl="${importedFeedUrl}" />
</body></opml>`;

    const { subscription } = await opmlSubs.createOpmlSubscription({
      url: opmlUrl,
      syncNow: false,
      now: baseNow,
    });

    const flushMicrotasks = async () => {
      for (let i = 0; i < 15; i += 1) {
        await Promise.resolve();
      }
    };

    const importSpy = vi.spyOn(opmlMod, 'importOpml');

    // Part 1: Abort rejects an in-flight fetch immediately without writing last_error or feeds
    let firstSignal: AbortSignal | undefined;
    let firstFetchEntered!: () => void;
    const firstFetchEnteredPromise = new Promise<void>((resolve) => {
      firstFetchEntered = resolve;
    });
    const abortRejectSpy = vi
      .spyOn(networkMod, 'fetchSafe')
      .mockImplementation((_url, init) => {
        firstSignal = init?.signal ?? undefined;
        firstFetchEntered();
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            reject(
              firstSignal?.reason ??
                new DOMException('The operation was aborted.', 'AbortError'),
            );
          };
          if (firstSignal?.aborted) {
            onAbort();
            return;
          }
          firstSignal?.addEventListener('abort', onAbort, { once: true });
        });
      });

    try {
      stopPolling();
      await pollFeeds(baseNow);
      await firstFetchEnteredPromise;

      expect(firstSignal).toBeDefined();
      expect(firstSignal?.aborted).toBe(false);

      stopPolling();
      expect(firstSignal?.aborted).toBe(true);

      await flushMicrotasks();

      expect(importSpy).not.toHaveBeenCalled();
      expect(
        db.prepare('SELECT id FROM feeds WHERE url = ?').get(importedFeedUrl),
      ).toBeUndefined();
      const afterAbort = opmlSubs.getOpmlSubscriptionById(subscription.id);
      expect(afterAbort?.last_synced_at).toBeNull();
      expect(afterAbort?.last_error).toBe('');
      const errorCount = db
        .prepare(
          "SELECT COUNT(*) FROM app_error_logs WHERE source = 'poller.opml-sync'",
        )
        .pluck()
        .get() as number;
      expect(errorCount).toBe(0);
    } finally {
      abortRejectSpy.mockRestore();
    }

    // Part 2: Post-fetch resolution race skips writes AND restart does not overlap until settled
    let callCount = 0;
    let secondSignal: AbortSignal | undefined;
    let secondFetchEntered!: () => void;
    const secondFetchEnteredPromise = new Promise<void>((resolve) => {
      secondFetchEntered = resolve;
    });
    let releaseSecondFetch!: () => void;
    const secondFetchGate = new Promise<void>((resolve) => {
      releaseSecondFetch = resolve;
    });

    const raceSpy = vi
      .spyOn(networkMod, 'fetchSafe')
      .mockImplementation(async (_url, init) => {
        callCount += 1;
        if (callCount === 1) {
          secondSignal = init?.signal ?? undefined;
          secondFetchEntered();
          await secondFetchGate;
        }
        return {
          response: new Response(opmlXml, {
            status: 200,
            headers: { 'Content-Type': 'text/x-opml' },
          }),
          finalUrl: opmlUrl,
          permanentRedirect: false,
        };
      });

    try {
      await pollFeeds(baseNow + 60_000);
      await secondFetchEnteredPromise;
      expect(callCount).toBe(1);
      expect(secondSignal?.aborted).toBe(false);

      // Stop polling while the fetch is still settling
      stopPolling();
      expect(secondSignal?.aborted).toBe(true);

      // Restarting/polling before the aborted sync settles must not launch an overlapping pass
      await pollFeeds(baseNow + 120_000);
      expect(callCount).toBe(1);

      // Even if the in-flight fetch resolves after stopPolling(), post-fetch writes must be skipped
      releaseSecondFetch();
      await flushMicrotasks();

      expect(importSpy).not.toHaveBeenCalled();
      expect(
        db.prepare('SELECT id FROM feeds WHERE url = ?').get(importedFeedUrl),
      ).toBeUndefined();
      const afterRace = opmlSubs.getOpmlSubscriptionById(subscription.id);
      expect(afterRace?.last_synced_at).toBeNull();
      expect(afterRace?.last_error).toBe('');

      // Once settled, a subsequent poll cycle runs normally and imports the feed
      await pollFeeds(baseNow + 180_000);
      await flushMicrotasks();

      expect(callCount).toBe(2);
      expect(importSpy).toHaveBeenCalledTimes(1);
      expect(
        db.prepare('SELECT id FROM feeds WHERE url = ?').get(importedFeedUrl),
      ).toBeDefined();
      const afterRestart = opmlSubs.getOpmlSubscriptionById(subscription.id);
      expect(afterRestart?.last_synced_at).toBe(baseNow + 180_000);
      expect(afterRestart?.last_error).toBe('');
    } finally {
      releaseSecondFetch();
      raceSpy.mockRestore();
      importSpy.mockRestore();
    }
  });

  it('enforces per-feed max_unread_items during the 24-hour maintenance pass', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pollFeeds } = await import('./poller');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, poll_interval_mins, max_unread_items, last_fetch_at, created_at, updated_at)
       VALUES ('feed-poller-cap', 'https://poller-cap.example/rss', 'Poller Cap', 1, 60, 2, ?, ?, ?)`,
    ).run(now, now, now);

    const insertArt = db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, read, created_at, updated_at)
       VALUES (?, 'feed-poller-cap', ?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    for (let i = 1; i <= 5; i++) {
      insertArt.run(
        `poller-cap-art-${i}`,
        `poller-cap-guid-${i}`,
        `https://poller-cap.example/${i}`,
        `Article ${i}`,
        now - (6 - i) * 1_000,
        now - (6 - i) * 1_000,
        now,
        now,
      );
    }

    await pollFeeds(now);

    const rows = db
      .prepare(
        "SELECT id, read FROM articles WHERE feed_id = 'feed-poller-cap' ORDER BY id ASC",
      )
      .all();
    expect(rows).toEqual([
      { id: 'poller-cap-art-1', read: 1 },
      { id: 'poller-cap-art-2', read: 1 },
      { id: 'poller-cap-art-3', read: 1 },
      { id: 'poller-cap-art-4', read: 0 },
      { id: 'poller-cap-art-5', read: 0 },
    ]);
  });
});
