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
      expect(opmlResult).toEqual({ imported: 1, errors: [] });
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
});
