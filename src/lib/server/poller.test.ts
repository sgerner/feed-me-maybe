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
      // First pollFeeds starts the crawl batch and holds activeRun open on crawlGate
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
      expect(opmlResult).toMatchObject({ imported: 1, errors: [] });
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

  it('coordinates startup attempt refund (#231), per-feed crawl fairness (#220), concurrent retry/resume wakeups, and feed cancellation (#206)', async () => {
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

      // Feed B's fresh crawl completes while Feed A holds at most 1 active crawl slot
      // (fresh reclaimCrawl2 claims first ahead of attempts=1 reclaim-crawl-1)
      await vi.waitFor(() => {
        expect(slowCrawlStarted).toBe(true);
        expect(getJob(fairFastCrawl.id)?.status).toBe('completed');
      });
      expect(activeSlowCrawls.peak).toBe(1);
      expect(getJob(reclaimCrawl2.id)?.status).toBe('processing');
      expect(getJob('reclaim-crawl-1')?.status).toBe('queued');

      // Cancel feed-cancel-mid's queued work mid-batch (#206)
      db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
        'feed-cancel-mid',
      );
      expect(cancelQueuedArticleWorkForFeeds(['feed-cancel-mid'])).toBe(1);
      expect(getJob(cancelMidCrawl.id)).toBeNull();

      // Concurrently resume feed-resume-wake (#206) and force-retry feed-retry-wake, then wake worker (#220)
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

      // Both feed_fetch jobs and the resumed feed's crawl complete BEFORE slow Feed A finishes!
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

  it('handles concurrent wake, retry resetAttempts, mid-fetch cancellation (#117), and resumed-feed enrichment (#232/#246) while preserving per-feed fairness', async () => {
    vi.useRealTimers();
    const { getDb } = await import('#lib/server/db/index.ts');
    const archiveMod = await import('#lib/server/archive.ts');
    const fetcherMod = await import('#lib/server/feed/fetcher.ts');
    const { cancelActiveFetchLogsForFeeds } =
      await import('#lib/server/feed-management.ts');
    const {
      cancelQueuedArticleWorkForFeeds,
      enqueueArticleCrawl,
      enqueueFeedFetch,
      getJob,
      runDueJobs,
    } = await import('#lib/server/feed/job-queue.ts');
    const { reconcileResumedFeeds } =
      await import('#lib/server/feed/resume.ts');
    const { startPolling, stopPolling, wakePoller } = await import('./poller');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, error_count, last_error, last_fetch_at, last_fetch_status, created_at, updated_at)
       VALUES ('conc-slow-crawl', 'https://conc-slow.example/rss', 'Slow Crawl', 1, 1, 0, NULL, ?, 'success', ?, ?),
              ('conc-mid-cancel', 'https://conc-cancel.example/rss', 'Mid Cancel', 1, 1, 0, NULL, ?, 'success', ?, ?),
              ('conc-retry-err', 'https://conc-retry.example/rss', 'Retry Err', 1, 0, 3, 'HTTP 503', ?, 'error', ?, ?),
              ('conc-resume-a', 'https://conc-res-a.example/rss', 'Resume A', 0, 1, 0, NULL, ?, 'success', ?, ?),
              ('conc-resume-b', 'https://conc-res-b.example/rss', 'Resume B', 0, 1, 0, NULL, ?, 'success', ?, ?)`,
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
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('conc-slow-1', 'conc-slow-crawl', 'https://conc-slow.example/1', 'Slow 1', 'Teaser', '<p>Teaser</p>', ?, ?, ?),
              ('conc-slow-2', 'conc-slow-crawl', 'https://conc-slow.example/2', 'Slow 2', 'Teaser', '<p>Teaser</p>', ?, ?, ?),
              ('conc-res-a-1', 'conc-resume-a', 'https://conc-res-a.example/1', 'Res A 1', 'Teaser', '<p>Teaser</p>', ?, ?, ?),
              ('conc-res-b-1', 'conc-resume-b', 'https://conc-res-b.example/1', 'Res B 1', 'Teaser', '<p>Teaser</p>', ?, ?, ?)`,
    ).run(
      now - 40,
      now,
      now,
      now - 30,
      now,
      now,
      now - 20,
      now,
      now,
      now - 10,
      now,
      now,
    );

    enqueueArticleCrawl('conc-slow-1', { feedId: 'conc-slow-crawl', now });
    enqueueArticleCrawl('conc-slow-2', { feedId: 'conc-slow-crawl', now });
    enqueueFeedFetch('conc-mid-cancel', { force: true, now });
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('conc-retry-job', 'feed_fetch', 'queued', '{"feedId":"conc-retry-err"}', 3, 4, ?, ?)`,
    ).run(now + 120_000, now - 1_000);

    let slowCrawlInFlight = false;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let midFetchInFlight = false;
    let releaseMidFetch!: () => void;
    const midFetchGate = new Promise<void>((resolve) => {
      releaseMidFetch = resolve;
    });

    const slowActive = { current: 0, peak: 0 };
    const crawledUrls: string[] = [];
    const fetchedFeedUrls: string[] = [];

    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => {
        crawledUrls.push(url);
        if (url.includes('conc-slow.example')) {
          slowActive.current += 1;
          slowActive.peak = Math.max(slowActive.peak, slowActive.current);
          slowCrawlInFlight = true;
          try {
            await slowGate;
            return {
              title: 'Slow Extracted',
              content: '<p>Teaser plus slow extracted body.</p>',
              imageUrl: undefined,
            };
          } finally {
            slowActive.current -= 1;
          }
        }
        return {
          title: 'Fast Resumed Extracted',
          content: '<p>Teaser plus resumed extracted body.</p>',
          imageUrl: undefined,
        };
      });

    const fetchFeedSpy = vi
      .spyOn(fetcherMod, 'fetchFeed')
      .mockImplementation(async (url) => {
        fetchedFeedUrls.push(url);
        if (url.includes('conc-cancel.example')) {
          midFetchInFlight = true;
          await midFetchGate;
          return {
            success: true,
            items: [
              {
                guid: 'canceled-item-1',
                url: 'https://conc-cancel.example/1',
                title: 'Must Not Commit After Disable',
                categories: [],
              },
            ],
          };
        }
        return { success: true, items: [] };
      });

    try {
      startPolling();

      await vi.waitFor(
        () => {
          expect(slowCrawlInFlight).toBe(true);
          expect(midFetchInFlight).toBe(true);
        },
        { timeout: 5_000 },
      );
      expect(slowActive.peak).toBe(1);

      // 1. Mid-fetch cancellation (#117): disable conc-mid-cancel while fetchFeed is in flight
      const actionNow = Date.now();
      db.prepare(
        'UPDATE feeds SET enabled = 0, updated_at = ? WHERE id = ?',
      ).run(actionNow, 'conc-mid-cancel');
      cancelActiveFetchLogsForFeeds(['conc-mid-cancel'], actionNow, db);
      cancelQueuedArticleWorkForFeeds(['conc-mid-cancel'], db);
      releaseMidFetch();

      // 2. Concurrent retry (#117) + resume of two feeds (#232) + wakePoller (#125/#220) while slow crawl is still parked!
      db.prepare(
        `UPDATE feeds
         SET error_count = 0, last_error = NULL, last_fetch_status = 'never', updated_at = ?
         WHERE id = 'conc-retry-err'`,
      ).run(actionNow);
      const retriedJob = enqueueFeedFetch('conc-retry-err', {
        force: true,
        resetAttempts: true,
        now: actionNow,
      });
      expect(retriedJob.id).toBe('conc-retry-job');
      expect(retriedJob.attempts).toBe(0);

      db.prepare(
        `UPDATE feeds SET enabled = 1, updated_at = ?
         WHERE id IN ('conc-resume-a', 'conc-resume-b')`,
      ).run(actionNow);
      const resumed = reconcileResumedFeeds(
        ['conc-resume-a', 'conc-resume-b'],
        { now: actionNow, db },
      );
      expect(resumed.crawlJobsQueued).toBe(2);
      expect(resumed.fetchJobsQueued).toBe(2);

      wakePoller();

      // Retried feed AND both resumed feeds complete fetches + crawls BEFORE slow crawl releases!
      await vi.waitFor(
        () => {
          expect(getJob('conc-retry-job')?.status).toBe('completed');
          expect(crawledUrls).toContain('https://conc-res-a.example/1');
          expect(crawledUrls).toContain('https://conc-res-b.example/1');
          expect(fetchedFeedUrls).toContain('https://conc-retry.example/rss');
          expect(fetchedFeedUrls).toContain('https://conc-res-a.example/rss');
          expect(fetchedFeedUrls).toContain('https://conc-res-b.example/rss');
        },
        { timeout: 5_000 },
      );

      expect(
        db
          .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
          .pluck()
          .get('conc-mid-cancel'),
      ).toBe(0);
      expect(
        db
          .prepare('SELECT status FROM feed_fetch_logs WHERE feed_id = ?')
          .pluck()
          .get('conc-mid-cancel'),
      ).toBe('canceled');
      expect(slowActive.peak).toBe(1);

      releaseSlow();
      await vi.waitFor(
        () => {
          expect(
            db
              .prepare(
                "SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND status IN ('queued', 'processing')",
              )
              .pluck()
              .get(),
          ).toBe(0);
        },
        { timeout: 5_000 },
      );
      await runDueJobs({ maxJobs: 4 });
      expect(slowActive.peak).toBe(1);
    } finally {
      releaseMidFetch();
      releaseSlow();
      stopPolling();
      await new Promise((resolve) => setTimeout(resolve, 25));
      fetchPubSpy.mockRestore();
      fetchFeedSpy.mockRestore();
    }
  });
});
