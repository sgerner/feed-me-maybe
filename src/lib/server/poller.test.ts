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

  it('enqueues due feeds and claims idle fetch slots immediately when pollFeeds runs during a slow crawl', async () => {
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

      // While the slow crawl is still running, feed-due-midcrawl becomes due (5m elapsed)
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

  it('arms scheduled poll timers via onPark while a slow crawl is running and avoids 1s timer spinning on queued sibling crawls', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const jobQueueMod = await import('#lib/server/feed/job-queue.ts');
    const pollerMod = await import('./poller');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, poll_interval_mins, last_fetch_at, created_at, updated_at) VALUES (?, ?, ?, 1, 1, 60, ?, ?, ?), (?, ?, ?, 1, 0, 1, ?, ?, ?)',
    ).run(
      'feed-parked-crawl',
      'https://parked-crawl.example/rss',
      'Parked Crawl',
      now,
      now,
      now,
      'feed-scheduled-1m',
      'https://scheduled-1m.example/rss',
      'Scheduled 1m',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('parked-crawl-art-1', 'feed-parked-crawl', 'https://parked-crawl.example/1', 'Parked Crawl 1', 'Teaser', '<p>Teaser</p>', ?, ?, ?),
              ('parked-crawl-art-2', 'feed-parked-crawl', 'https://parked-crawl.example/2', 'Parked Crawl 2', 'Teaser', '<p>Teaser</p>', ?, ?, ?)`,
    ).run(now - 10, now, now, now - 5, now, now);
    jobQueueMod.enqueueArticleCrawl('parked-crawl-art-1', {
      feedId: 'feed-parked-crawl',
      now: now - 10,
    });
    // Second queued crawl on the same feed is blocked behind parked-crawl-art-1 and must NOT cause 1s timer spinning
    jobQueueMod.enqueueArticleCrawl('parked-crawl-art-2', {
      feedId: 'feed-parked-crawl',
      now: now - 5,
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
        return {
          title: 'Parked Extracted',
          content: '<p>Teaser plus full extracted publisher body.</p>',
          imageUrl: undefined,
        };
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
    const recoverSpy = vi.spyOn(jobQueueMod, 'recoverAbandonedJobs');

    try {
      pollerMod.startPolling();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(crawlStarted).toBe(true);
      expect(fetched).toEqual([]);
      const baselineRecoverCalls = recoverSpy.mock.calls.length;
      expect(baselineRecoverCalls).toBeGreaterThanOrEqual(1);

      // Advancing 30s while the slow crawl + sibling queued crawl exist must NOT spin pollFeeds every 1s
      await vi.advanceTimersByTimeAsync(30_000);
      expect(recoverSpy).toHaveBeenCalledTimes(baselineRecoverCalls);

      // Completing the remaining 30s of the 1m interval fires the scheduled poll while the slow crawl is STILL running!
      await vi.advanceTimersByTimeAsync(30_000);
      expect(recoverSpy.mock.calls.length).toBeGreaterThan(
        baselineRecoverCalls,
      );
      expect(fetched).toEqual(['feed-scheduled-1m']);
    } finally {
      releaseCrawl();
      await vi.advanceTimersByTimeAsync(0);
      recoverSpy.mockRestore();
      fetchPubSpy.mockRestore();
      ingestSpy.mockRestore();
    }
  });

  it('wakes active worker immediately while a slow crawl is running across importOpml, batch enable, dispatchFeedRefresh, and feedback scoring', async () => {
    vi.useRealTimers();
    const archiveMod = await import('#lib/server/archive.ts');
    const jevMod = await import('#lib/server/ai/jev.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { dispatchFeedRefresh } =
      await import('#lib/server/feed-management.ts');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const { enqueueArticleCrawl, enqueueJevProcess, getJob } =
      await import('#lib/server/feed/job-queue.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { importOpml } = await import('./opml');
    const { POST: batchPost } =
      await import('../../routes/api/feeds/batch/+server');
    const pollerMod = await import('./poller');
    const db = getDb();
    const now = Date.now();
    const prevJev = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'test-jev-slow-crawl-wake';

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, last_fetch_at, created_at, updated_at)
       VALUES ('feed-active-crawl', 'https://active-crawl.example/rss', 'Active Crawl Feed', 1, 1, ?, ?, ?),
              ('feed-paused-batch', 'https://paused-batch.example/rss', 'Paused Batch Feed', 0, 1, ?, ?, ?),
              ('feed-manual-refresh', 'https://manual-refresh.example/rss', 'Manual Refresh Feed', 1, 0, ?, ?, ?),
              ('feed-feedback-live', 'https://feedback-live.example/rss', 'Feedback Live Feed', 1, 0, ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now, now, now, now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, jev_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Readable teaser summary', '<p>Readable teaser summary</p>', ?, ?, ?, ?)`,
    );
    insertArticle.run(
      'active-crawl-art',
      'feed-active-crawl',
      'https://active-crawl.example/1',
      'Stalled Crawl',
      0.5,
      now,
      now,
      now,
    );
    insertArticle.run(
      'paused-batch-art',
      'feed-paused-batch',
      'https://paused-batch.example/1',
      'Paused Batch Story',
      0.5,
      now - 10,
      now,
      now,
    );

    // Seed 4 initial Jev jobs so the worker exhausts its initial 4-job Jev per-run cap before waking
    for (let i = 1; i <= 4; i += 1) {
      insertArticle.run(
        `initial-jev-${i}`,
        'feed-feedback-live',
        `https://feedback-live.example/init-${i}`,
        `Initial Jev ${i}`,
        null,
        now - 100 + i,
        now,
        now,
      );
      enqueueJevProcess(`initial-jev-${i}`, {
        feedId: 'feed-feedback-live',
        now: now - 100 + i,
      });
    }
    insertArticle.run(
      'feedback-source',
      'feed-feedback-live',
      'https://feedback-live.example/source',
      'Feedback Source',
      0.6,
      now - 2,
      now,
      now,
    );
    insertArticle.run(
      'feedback-target',
      'feed-manual-refresh',
      'https://manual-refresh.example/target',
      'Feedback Target',
      0.6,
      now - 1,
      now,
      now,
    );

    const stalledCrawl = enqueueArticleCrawl('active-crawl-art', {
      feedId: 'feed-active-crawl',
      now,
    })!;

    let crawlStarted = false;
    let releaseCrawl!: () => void;
    const crawlGate = new Promise<void>((resolve) => {
      releaseCrawl = resolve;
    });
    const crawledUrls: string[] = [];
    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => {
        crawledUrls.push(url);
        if (url.includes('active-crawl.example')) {
          crawlStarted = true;
          await crawlGate;
          return {
            title: 'Stalled Crawl Extracted',
            content:
              '<p>Readable teaser summary plus full extracted publisher body on active feed.</p>',
            imageUrl: undefined,
          };
        }
        return {
          title: 'Resumed Full Text',
          content:
            '<p>Readable teaser summary plus full extracted publisher body on resumed feed.</p>',
          imageUrl: undefined,
        };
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

    const jevScoredIds: string[] = [];
    const jevSpy = vi
      .spyOn(jevMod, 'processJevArticle')
      .mockImplementation(async (articleId) => {
        jevScoredIds.push(articleId);
        db.prepare(
          'UPDATE articles SET jev_score = 0.91, jev_processed_at = ? WHERE id = ?',
        ).run(Date.now(), articleId);
      });
    const wakeSpy = vi.spyOn(pollerMod, 'wakePoller');

    try {
      const workerPromise = pollerMod.pollFeeds();
      await vi.waitFor(() => {
        expect(crawlStarted).toBe(true);
        expect(jevScoredIds).toHaveLength(4);
      });
      expect(getJob(stalledCrawl.id)?.status).toBe('processing');

      // 1. importOpml during slow crawl wakes worker immediately and fetches imported feed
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

      // 2. Batch enable during slow crawl wakes worker immediately and runs both feed_fetch and resumed crawl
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
      await vi.waitFor(() => {
        expect(fetchedUrls).toContain('https://paused-batch.example/rss');
        expect(crawledUrls).toContain('https://paused-batch.example/1');
      });

      // 3. Manual dispatchFeedRefresh(force: true) during slow crawl claims targeted feed_fetch immediately
      const manualRefresh = dispatchFeedRefresh('feed-manual-refresh', {
        force: true,
      });
      expect(manualRefresh.job?.id).toBeTruthy();
      await vi.waitFor(() => {
        expect(fetchedUrls).toContain('https://manual-refresh.example/rss');
        expect(getJob(manualRefresh.job!.id)?.status).toBe('completed');
      });

      // 4. Explicit feedback during slow crawl wakes worker, expands Jev wave budget, and scores refreshed cohort immediately
      recordInteraction('feedback-source', 'thumbs_up', {
        visibleArticleIds: ['feedback-target'],
      });
      // Advance not_before so the queued refresh row is immediately flushable without waiting on the slow crawl
      db.prepare('UPDATE ranking_refresh_queue SET not_before = 0').run();
      pollerMod.wakePoller();
      await vi.waitFor(() => expect(jevScoredIds).toContain('feedback-target'));

      // Slow crawl is STILL processing until we release it!
      expect(getJob(stalledCrawl.id)?.status).toBe('processing');

      releaseCrawl();
      await workerPromise;
      expect(getJob(stalledCrawl.id)?.status).toBe('completed');
    } finally {
      releaseCrawl();
      if (prevJev === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = prevJev;
      wakeSpy.mockRestore();
      jevSpy.mockRestore();
      fetchPubSpy.mockRestore();
      ingestSpy.mockRestore();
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
