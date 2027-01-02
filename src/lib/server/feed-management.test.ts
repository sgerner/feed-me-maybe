import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

describe('feed management', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-feed-mgmt-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('clears feed articles without deleting learned preferences', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { clearFeedArticles } = await import('./feed-management');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-clear', 'https://example.com/rss', 'Clear Feed', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'article-clear',
      'feed-clear',
      'https://example.com/a',
      'Article',
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, saved, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'article-clear-saved',
      'feed-clear',
      'https://example.com/saved',
      'Saved article',
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('interaction-clear', 'article-clear', 'hide', now, '{}');
    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-clear',
      'topic:obituary',
      'topic',
      'negative',
      0.8,
      3,
      now,
      '',
      now,
    );

    const result = clearFeedArticles('feed-clear');
    const articles = db
      .prepare(
        'SELECT COUNT(*) as c FROM articles WHERE feed_id = ? AND hidden = 0',
      )
      .get('feed-clear') as {
      c: number;
    };
    const totalArticles = db
      .prepare('SELECT COUNT(*) as c FROM articles WHERE feed_id = ?')
      .get('feed-clear') as {
      c: number;
    };
    const interactions = db
      .prepare(
        'SELECT COUNT(*) as c FROM user_interactions WHERE article_id = ?',
      )
      .get('article-clear') as {
      c: number;
    };
    const pref = db
      .prepare('SELECT COUNT(*) as c FROM user_preference_memory WHERE id = ?')
      .get('pref-clear') as {
      c: number;
    };

    expect(result).toEqual({ cleared: 1, preservedSaved: 1 });
    expect(articles.c).toBe(1); // Saved article remains visible
    expect(totalArticles.c).toBe(2); // Articles remain in DB
    const cleared = db
      .prepare('SELECT hidden, read, cleared_at FROM articles WHERE id = ?')
      .get('article-clear') as {
      hidden: number;
      read: number;
      cleared_at: number | null;
    };
    expect(cleared.hidden).toBe(1);
    expect(cleared.read).toBe(1);
    expect(cleared.cleared_at).toBeTruthy();
    const recovery = await import('./article-state');
    expect(
      recovery
        .listRecoveryArticles({ feedId: 'feed-clear' })
        .articles.map((article) => article.id),
    ).not.toContain('article-clear');
    expect(recovery.getUnreadCounts().totalUnread).toBe(1); // Only saved unread article remains
    expect(interactions.c).toBe(1); // Interactions preserved
    expect(pref.c).toBe(1);
  });

  it('normalizes feed URLs without changing trailing slashes or query strings', async () => {
    const { normalizeFeedInputUrl, normalizeFeedUrl } =
      await import('./feed-management');
    const { validatePublicUrl } = await import('./network');

    expect(
      normalizeFeedUrl('HTTPS://EXAMPLE.COM:443/rss/?b=2&a=1#tracking'),
    ).toBe('https://example.com/rss/?b=2&a=1');
    expect(normalizeFeedUrl('https://example.com/feed/?rss')).toBe(
      'https://example.com/feed/?rss',
    );
    expect(
      normalizeFeedUrl(
        validatePublicUrl(normalizeFeedInputUrl('example.com/feed.xml')).href,
      ),
    ).toBe('https://example.com/feed.xml');
    expect(
      normalizeFeedUrl(
        validatePublicUrl(normalizeFeedInputUrl('r/sveltejs')).href,
      ),
    ).toBe('https://www.reddit.com/r/sveltejs');
    expect(
      normalizeFeedUrl(
        validatePublicUrl(normalizeFeedInputUrl('/u/sgerner')).href,
      ),
    ).toBe('https://www.reddit.com/u/sgerner');

    for (const unsafe of [
      'ftp://example.com/rss.xml',
      'javascript:alert(1)',
      'localhost:5173/rss',
      '10.0.0.1/rss',
    ]) {
      expect(() => validatePublicUrl(normalizeFeedInputUrl(unsafe))).toThrow();
    }
  });

  it('calculates adaptive polling intervals', async () => {
    const { getEffectivePollIntervalMins } = await import('./feed-management');

    expect(getEffectivePollIntervalMins(null, 0, 15)).toBe(15);
    expect(getEffectivePollIntervalMins(5, 11, 15)).toBe(10);
    expect(getEffectivePollIntervalMins(5, 51, 15)).toBe(20);
    expect(getEffectivePollIntervalMins(null, 0, 15, 2)).toBe(60);
    expect(getEffectivePollIntervalMins(null, 0, 15, 0, 'error')).toBe(30);
  });

  it('refuses dispatchFeedRefresh on paused feeds without queueing feed_fetch jobs', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { dispatchFeedRefresh } = await import('./feed-management');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run(
      'feed-paused-dispatch',
      'https://example.com/paused-dispatch',
      'Paused',
      now,
      now,
    );

    const res = dispatchFeedRefresh('feed-paused-dispatch', { force: true });
    expect(res).toMatchObject({
      success: false,
      queued: false,
      skipped: true,
      reason: 'feed_disabled',
      job: null,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND json_extract(payload, '$.feedId') = ?",
        )
        .pluck()
        .get('feed-paused-dispatch'),
    ).toBe(0);
  });

  it('reports healthy, stale, and error feed states with next due time', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getFeedHealth } = await import('./feed-management');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `
        INSERT OR REPLACE INTO feeds (
          id, url, enabled, poll_interval_mins, fetch_count_since_change,
          error_count, last_fetch_status, last_fetch_at, last_error,
          created_at, updated_at
        ) VALUES (?, ?, 1, ?, 0, 0, 'success', ?, '', ?, ?)
      `,
    ).run(
      'feed-health',
      'https://example.com/health',
      15,
      now - 5 * 60_000,
      now,
      now,
    );

    const healthy = getFeedHealth('feed-health', now);
    expect(healthy?.status).toBe('healthy');
    expect(healthy?.stale).toBe(false);
    expect(healthy?.ageMins).toBe(5);
    expect(healthy?.nextDueAt).toBe(now + 10 * 60_000);

    db.prepare('UPDATE feeds SET last_fetch_at = ? WHERE id = ?').run(
      now - 31 * 60_000,
      'feed-health',
    );
    const stale = getFeedHealth('feed-health', now);
    expect(stale?.status).toBe('stale');
    expect(stale?.stale).toBe(true);

    db.prepare(
      "UPDATE feeds SET last_fetch_status = 'error', error_count = 2, last_error = ? WHERE id = ?",
    ).run('HTTP error 503', 'feed-health');
    const errorState = getFeedHealth('feed-health', now);
    expect(errorState?.status).toBe('error');
    expect(errorState?.errorCount).toBe(2);
    expect(errorState?.lastError).toBe('HTTP error 503');
  });

  it('ranks error and overdue staleness ahead of queued jobs and preserves 72h freshness across failed polls', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { enqueueFeedFetch } = await import('#lib/server/feed/job-queue.ts');
    const { getAllFeedHealth, getFeedHealth } =
      await import('./feed-management');
    const { load: loadFeedsPage } =
      await import('../../routes/feeds/+page.server');
    const db = getDb();
    const now = Date.now();
    const seventyTwoHoursAgo = now - 72 * 60 * 60 * 1000;

    db.prepare(
      `
        INSERT OR REPLACE INTO feeds (
          id, url, title, enabled, poll_interval_mins, fetch_count_since_change,
          error_count, last_fetch_status, last_fetch_at, last_error,
          created_at, updated_at
        ) VALUES (?, ?, ?, 1, 15, 0, 1, 'error', ?, 'Upstream 502', ?, ?)
      `,
    ).run(
      'feed-backoff-err',
      'https://example.com/backoff-err.xml',
      'Backoff Errored Feed',
      now,
      seventyTwoHoursAgo,
      now,
    );
    db.prepare(
      `
        INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
        VALUES ('log-ok-72h', 'feed-backoff-err', 'success', ?, ?, ?),
               ('log-err-now', 'feed-backoff-err', 'error', ?, ?, ?)
      `,
    ).run(
      seventyTwoHoursAgo - 500,
      seventyTwoHoursAgo,
      seventyTwoHoursAgo - 500,
      now - 200,
      now,
      now - 200,
    );
    enqueueFeedFetch('feed-backoff-err', { now });

    db.prepare(
      `
        INSERT OR REPLACE INTO feeds (
          id, url, title, enabled, poll_interval_mins, fetch_count_since_change,
          error_count, last_fetch_status, last_fetch_at, last_error,
          created_at, updated_at
        ) VALUES (?, ?, ?, 1, 15, 0, 0, 'success', ?, '', ?, ?)
      `,
    ).run(
      'feed-overdue-queued',
      'https://example.com/overdue.xml',
      'Overdue Queued Feed',
      seventyTwoHoursAgo,
      seventyTwoHoursAgo,
      now,
    );
    db.prepare(
      `
        INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
        VALUES ('log-overdue-ok', 'feed-overdue-queued', 'success', ?, ?, ?)
      `,
    ).run(
      seventyTwoHoursAgo - 500,
      seventyTwoHoursAgo,
      seventyTwoHoursAgo - 500,
    );
    enqueueFeedFetch('feed-overdue-queued', { now });

    db.prepare(
      `
        INSERT OR REPLACE INTO feeds (
          id, url, title, enabled, poll_interval_mins, fetch_count_since_change,
          error_count, last_fetch_status, last_fetch_at, last_error,
          created_at, updated_at
        ) VALUES (?, ?, ?, 1, 15, 0, 0, 'never', NULL, '', ?, ?)
      `,
    ).run(
      'feed-never-queued',
      'https://example.com/never-queued.xml',
      'Never Synced Queued Feed',
      now,
      now,
    );
    enqueueFeedFetch('feed-never-queued', { now });

    db.prepare(
      `
        INSERT OR REPLACE INTO feeds (
          id, url, title, enabled, poll_interval_mins, fetch_count_since_change,
          error_count, last_fetch_status, last_fetch_at, last_error,
          created_at, updated_at
        ) VALUES (?, ?, ?, 1, 15, 0, 0, 'success', ?, '', ?, ?)
      `,
    ).run(
      'feed-fresh-queued',
      'https://example.com/fresh-queued.xml',
      'Fresh Queued Feed',
      now - 2 * 60_000,
      now,
      now,
    );
    enqueueFeedFetch('feed-fresh-queued', { force: true, now });

    const errHealth = getFeedHealth('feed-backoff-err', now);
    expect(errHealth).toMatchObject({
      status: 'error',
      stale: true,
      ageMs: 72 * 60 * 60 * 1000,
      ageMins: 72 * 60,
      lastSuccessAt: seventyTwoHoursAgo,
      lastFetchAt: now,
    });
    expect(errHealth?.activeJob?.status).toBe('queued');

    const overdueHealth = getFeedHealth('feed-overdue-queued', now);
    expect(overdueHealth?.status).toBe('stale');
    expect(overdueHealth?.stale).toBe(true);

    const neverQueuedHealth = getFeedHealth('feed-never-queued', now);
    expect(neverQueuedHealth?.status).toBe('queued');
    expect(neverQueuedHealth?.lastSuccessAt).toBeNull();

    const freshQueuedHealth = getFeedHealth('feed-fresh-queued', now);
    expect(freshQueuedHealth?.status).toBe('queued');
    expect(freshQueuedHealth?.stale).toBe(false);

    const byId = new Map(
      getAllFeedHealth(now).map((entry) => [entry.feedId, entry]),
    );
    expect(byId.get('feed-backoff-err')?.status).toBe('error');
    expect(byId.get('feed-overdue-queued')?.status).toBe('stale');
    expect(byId.get('feed-never-queued')?.status).toBe('queued');
    expect(byId.get('feed-fresh-queued')?.status).toBe('queued');

    const pageData = (await loadFeedsPage({
      locals: { sessionId: 'sess-1' },
    } as never)) as {
      feeds: Array<{
        id: string;
        last_success_at: number | null;
        health_status: string;
        health_stale: boolean;
      }>;
    };
    const card = pageData.feeds.find((f) => f.id === 'feed-backoff-err');
    expect(card).toMatchObject({
      last_success_at: seventyTwoHoursAgo,
      health_status: 'error',
      health_stale: true,
    });
  });

  it('aggregates active article_crawl failures and pending counts separately from RSS feed_fetch errors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getAllFeedHealth, getFeedHealth } =
      await import('./feed-management');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT OR REPLACE INTO feeds (
         id, url, enabled, fetch_full_text, poll_interval_mins,
         error_count, last_fetch_status, last_fetch_at, last_error, created_at, updated_at
       ) VALUES (?, ?, 1, 1, 15, 0, 'success', ?, '', ?, ?)`,
    ).run(
      'feed-crawl-health',
      'https://example.com/crawl-health',
      now - 2 * 60_000,
      now,
      now,
    );

    const insertArt = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, cleared_at, fetched_at, created_at, updated_at
       ) VALUES (?, 'feed-crawl-health', ?, ?, 'Stub', '<p>Stub</p>', 'summary', ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertArt.run(
      'ch-unread-fail',
      'https://example.com/ch-1',
      'Unread Fail',
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'ch-saved-fail',
      'https://example.com/ch-2',
      'Saved Hidden Fail',
      1,
      1,
      1,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'ch-recovered',
      'https://example.com/ch-3',
      'Recovered Unchanged',
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'ch-queued',
      'https://example.com/ch-4',
      'Queued Crawl',
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'ch-cleared-fail',
      'https://example.com/ch-5',
      'Cleared Fail',
      0,
      0,
      0,
      now,
      now,
      now,
      now,
    );

    const insertJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES (?, 'article_crawl', ?, ?, ?, 1, 3, ?, ?)`,
    );
    insertJob.run(
      'job-ch-1',
      'failed',
      JSON.stringify({ articleId: 'ch-unread-fail' }),
      'Publisher HTTP 503',
      now - 5_000,
      now - 10_000,
    );
    insertJob.run(
      'job-ch-2',
      'failed',
      JSON.stringify({ articleId: 'ch-saved-fail' }),
      'Publisher HTTP 429',
      now - 1_000,
      now - 8_000,
    );
    insertJob.run(
      'job-ch-3-old',
      'failed',
      JSON.stringify({ articleId: 'ch-recovered' }),
      'Old transient error',
      now - 20_000,
      now - 25_000,
    );
    insertJob.run(
      'job-ch-3-new',
      'completed',
      JSON.stringify({ articleId: 'ch-recovered' }),
      '',
      now - 500,
      now - 500,
    );
    insertJob.run(
      'job-ch-4',
      'queued',
      JSON.stringify({ articleId: 'ch-queued' }),
      '',
      null,
      now,
    );
    insertJob.run(
      'job-ch-5',
      'failed',
      JSON.stringify({ articleId: 'ch-cleared-fail' }),
      'Cleared error',
      now,
      now,
    );

    const single = getFeedHealth('feed-crawl-health', now);
    expect(single?.status).toBe('healthy');
    expect(single?.errorCount).toBe(0);
    expect(single?.crawlFailureCount).toBe(2);
    expect(single?.crawlPendingCount).toBe(1);
    expect(single?.lastCrawlError).toBe('Publisher HTTP 429');

    const list = getAllFeedHealth(now);
    expect(list.find((h) => h.feedId === 'feed-crawl-health')).toMatchObject({
      status: 'healthy',
      crawlFailureCount: 2,
      crawlPendingCount: 1,
      lastCrawlError: 'Publisher HTTP 429',
    });

    // Disabling fetch_full_text suppresses per-feed crawl health counts
    db.prepare(
      `UPDATE feeds SET fetch_full_text = 0 WHERE id = 'feed-crawl-health'`,
    ).run();
    expect(getFeedHealth('feed-crawl-health', now)).toMatchObject({
      crawlFailureCount: 0,
      crawlPendingCount: 0,
      lastCrawlError: '',
    });
  });

  it('aligns getFeedHealth, getAllFeedHealth, and dispatchFeedCrawlRetry on retry-body eligibility', async () => {
    const { vi } = await import('vitest');
    const { getDb } = await import('#lib/server/db/index.ts');
    const jobQueue = await import('#lib/server/feed/job-queue.ts');
    const poller = await import('#lib/server/poller.ts');
    const { dispatchFeedCrawlRetry, getAllFeedHealth, getFeedHealth } =
      await import('./feed-management');

    const runDueJobsSpy = vi.spyOn(jobQueue, 'runDueJobs').mockResolvedValue({
      processed: 0,
      completed: 0,
      retried: 0,
      failed: 0,
      recovered: {
        jobsRequeued: 0,
        jobsFailed: 0,
        fetchLogsRecovered: 0,
      },
    });
    const scheduleNextPollSpy = vi
      .spyOn(poller, 'scheduleNextPoll')
      .mockImplementation(() => {});
    const wakePollerSpy = vi
      .spyOn(poller, 'wakePoller')
      .mockImplementation(() => {});

    try {
      const db = getDb();
      const now = Date.now();

      const insertFeed = db.prepare(
        `INSERT OR REPLACE INTO feeds (
           id, url, enabled, fetch_full_text, css_selector, remove_selector,
           poll_interval_mins, error_count, last_fetch_status, last_fetch_at,
           last_error, created_at, updated_at
         ) VALUES (?, ?, 1, 1, ?, ?, 15, 0, 'success', ?, '', ?, ?)`,
      );
      insertFeed.run(
        'feed-rb-unretryable',
        'https://example.com/rb-unretryable',
        '',
        '',
        now - 2 * 60_000,
        now,
        now,
      );
      insertFeed.run(
        'feed-rb-selector',
        'https://example.com/rb-selector',
        'article.main',
        '',
        now - 2 * 60_000,
        now,
        now,
      );
      insertFeed.run(
        'feed-rb-remove-selector',
        'https://example.com/rb-remove-selector',
        '',
        '.ads',
        now - 2 * 60_000,
        now,
        now,
      );
      insertFeed.run(
        'feed-rb-force',
        'https://example.com/rb-force',
        '',
        '',
        now - 2 * 60_000,
        now,
        now,
      );
      insertFeed.run(
        'feed-rb-mixed',
        'https://example.com/rb-mixed',
        '',
        '',
        now - 2 * 60_000,
        now,
        now,
      );

      const insertArticle = db.prepare(
        `INSERT INTO articles (
           id, feed_id, url, title, summary, content, body_origin,
           read, saved, hidden, cleared_at, fetched_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'Stub', ?, ?, 0, 0, 0, NULL, ?, ?, ?)`,
      );
      const insertJob = db.prepare(
        `INSERT INTO jobs (id, type, status, payload, error_message, attempts, max_attempts, completed_at, created_at)
         VALUES (?, 'article_crawl', ?, ?, ?, 1, 3, ?, ?)`,
      );

      // 1. Unretryable failed crawls on non-empty full and crawled bodies (no selectors),
      //    plus an active queued crawl on a full article that must still count as pending.
      insertArticle.run(
        'rb-full-fail',
        'feed-rb-unretryable',
        'https://example.com/rb-full-fail',
        'Full Fail',
        '<p>Already full article content.</p>',
        'full',
        now,
        now,
        now,
      );
      insertArticle.run(
        'rb-crawled-fail',
        'feed-rb-unretryable',
        'https://example.com/rb-crawled-fail',
        'Crawled Fail',
        '<p>Already crawled content.</p>',
        'crawled',
        now,
        now,
        now,
      );
      insertArticle.run(
        'rb-full-queued',
        'feed-rb-unretryable',
        'https://example.com/rb-full-queued',
        'Full Queued',
        '<p>Full body with queued crawl.</p>',
        'full',
        now,
        now,
        now,
      );
      insertJob.run(
        'job-rb-full-fail',
        'failed',
        JSON.stringify({ articleId: 'rb-full-fail' }),
        'Unretryable full error',
        now - 1_000,
        now - 2_000,
      );
      insertJob.run(
        'job-rb-crawled-fail',
        'failed',
        JSON.stringify({ articleId: 'rb-crawled-fail' }),
        'Unretryable crawled error',
        now - 500,
        now - 1_500,
      );
      insertJob.run(
        'job-rb-full-queued',
        'queued',
        JSON.stringify({ articleId: 'rb-full-queued' }),
        '',
        null,
        now,
      );

      // 2. Feed with css_selector: non-empty full is retryable, crawled is not.
      insertArticle.run(
        'rb-sel-full',
        'feed-rb-selector',
        'https://example.com/rb-sel-full',
        'Selector Full',
        '<p>Full content before selector extraction.</p>',
        'full',
        now,
        now,
        now,
      );
      insertArticle.run(
        'rb-sel-crawled',
        'feed-rb-selector',
        'https://example.com/rb-sel-crawled',
        'Selector Crawled',
        '<p>Already crawled with selector.</p>',
        'crawled',
        now,
        now,
        now,
      );
      insertJob.run(
        'job-rb-sel-full',
        'failed',
        JSON.stringify({ articleId: 'rb-sel-full' }),
        'Selector retryable error',
        now - 2_000,
        now - 3_000,
      );
      insertJob.run(
        'job-rb-sel-crawled',
        'failed',
        JSON.stringify({ articleId: 'rb-sel-crawled' }),
        'Selector crawled newer error',
        now - 1_000,
        now - 2_000,
      );

      // 3. Feed with remove_selector: non-empty full is retryable.
      insertArticle.run(
        'rb-rmsel-full',
        'feed-rb-remove-selector',
        'https://example.com/rb-rmsel-full',
        'Remove Selector Full',
        '<p>Full content with ads.</p>',
        'full',
        now,
        now,
        now,
      );
      insertJob.run(
        'job-rb-rmsel-full',
        'failed',
        JSON.stringify({ articleId: 'rb-rmsel-full' }),
        'Remove selector retryable error',
        now - 1_000,
        now - 2_000,
      );

      // 4. Forced failed crawls on full and crawled articles remain counted and retryable.
      insertArticle.run(
        'rb-force-full',
        'feed-rb-force',
        'https://example.com/rb-force-full',
        'Force Full',
        '<p>Full content forced.</p>',
        'full',
        now,
        now,
        now,
      );
      insertArticle.run(
        'rb-force-crawled',
        'feed-rb-force',
        'https://example.com/rb-force-crawled',
        'Force Crawled',
        '<p>Crawled content forced.</p>',
        'crawled',
        now,
        now,
        now,
      );
      insertJob.run(
        'job-rb-force-full',
        'failed',
        JSON.stringify({ articleId: 'rb-force-full', force: true }),
        'Forced full error',
        now - 2_000,
        now - 3_000,
      );
      insertJob.run(
        'job-rb-force-crawled',
        'failed',
        JSON.stringify({
          articleId: 'rb-force-crawled',
          forceOverwrite: true,
        }),
        'Forced crawled error',
        now - 1_000,
        now - 2_000,
      );

      // 5. Mixed feed: newer unretryable full failure, older retryable empty-full and summary failures.
      insertArticle.run(
        'rb-mixed-unretryable',
        'feed-rb-mixed',
        'https://example.com/rb-mixed-unretryable',
        'Mixed Unretryable',
        '<p>Non-empty full body.</p>',
        'full',
        now,
        now,
        now,
      );
      insertArticle.run(
        'rb-mixed-empty-full',
        'feed-rb-mixed',
        'https://example.com/rb-mixed-empty-full',
        'Mixed Empty Full',
        '<p>   </p>',
        'full',
        now,
        now,
        now,
      );
      insertArticle.run(
        'rb-mixed-summary',
        'feed-rb-mixed',
        'https://example.com/rb-mixed-summary',
        'Mixed Summary',
        '<p>Short summary</p>',
        'summary',
        now,
        now,
        now,
      );
      insertJob.run(
        'job-rb-mixed-unretryable',
        'failed',
        JSON.stringify({ articleId: 'rb-mixed-unretryable' }),
        'Newer unretryable error',
        now - 500,
        now - 1_000,
      );
      insertJob.run(
        'job-rb-mixed-empty-full',
        'failed',
        JSON.stringify({ articleId: 'rb-mixed-empty-full' }),
        'Older retryable empty-full error',
        now - 2_000,
        now - 3_000,
      );
      insertJob.run(
        'job-rb-mixed-summary',
        'failed',
        JSON.stringify({ articleId: 'rb-mixed-summary' }),
        'Oldest retryable summary error',
        now - 4_000,
        now - 5_000,
      );

      const expectedByFeed: Record<
        string,
        {
          crawlFailureCount: number;
          crawlPendingCount: number;
          lastCrawlError: string;
        }
      > = {
        'feed-rb-unretryable': {
          crawlFailureCount: 0,
          crawlPendingCount: 1,
          lastCrawlError: '',
        },
        'feed-rb-selector': {
          crawlFailureCount: 1,
          crawlPendingCount: 0,
          lastCrawlError: 'Selector retryable error',
        },
        'feed-rb-remove-selector': {
          crawlFailureCount: 1,
          crawlPendingCount: 0,
          lastCrawlError: 'Remove selector retryable error',
        },
        'feed-rb-force': {
          crawlFailureCount: 2,
          crawlPendingCount: 0,
          lastCrawlError: 'Forced crawled error',
        },
        'feed-rb-mixed': {
          crawlFailureCount: 2,
          crawlPendingCount: 0,
          lastCrawlError: 'Older retryable empty-full error',
        },
      };

      const allHealth = getAllFeedHealth(now);
      for (const [feedId, expected] of Object.entries(expectedByFeed)) {
        expect(getFeedHealth(feedId, now)).toMatchObject(expected);
        expect(allHealth.find((h) => h.feedId === feedId)).toMatchObject(
          expected,
        );
      }

      for (const [feedId, expected] of Object.entries(expectedByFeed)) {
        const retryResult = dispatchFeedCrawlRetry(feedId);
        expect(retryResult.retriedCrawls).toBe(expected.crawlFailureCount);
        expect(retryResult.queued).toBe(expected.crawlFailureCount > 0);
        expect(retryResult.health).toMatchObject({
          crawlFailureCount: 0,
          crawlPendingCount:
            expected.crawlPendingCount + expected.crawlFailureCount,
          lastCrawlError: '',
        });
      }
    } finally {
      runDueJobsSpy.mockRestore();
      scheduleNextPollSpy.mockRestore();
      wakePollerSpy.mockRestore();
    }
  });

  it('normalizes multi-feed discovery candidates while preserving descriptive link titles and formats', async () => {
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const { vi } = await import('vitest');
    const spy = vi.spyOn(fetcher, 'fetchFeed').mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://EXAMPLE.com:443/posts.xml#top',
      title: 'Example Site',
      format: 'rss',
      items: [],
      discoveredFeeds: [
        {
          url: 'https://EXAMPLE.com:443/posts.xml#top',
          linkTitle: 'RSS',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: {
            success: true,
            subscriptionUrl: 'https://EXAMPLE.com:443/posts.xml#top',
            title: 'Example Site',
            format: 'rss',
            items: [],
          },
        },
        {
          url: 'https://example.com/comments.atom',
          linkTitle: 'Comments Feed',
          mimeType: 'application/atom+xml',
          format: 'atom',
          fetchResult: {
            success: true,
            subscriptionUrl: 'https://example.com/comments.atom',
            title: 'Example Site',
            format: 'atom',
            items: [],
          },
        },
      ],
    });

    try {
      const { discoverAndValidateFeedSource } =
        await import('./feed-management');
      const discovered = await discoverAndValidateFeedSource({
        url: 'https://example.com',
      });
      expect(discovered.ok).toBe(true);
      if (discovered.ok) {
        expect(discovered.candidates).toHaveLength(2);
        expect(discovered.candidates[0]).toMatchObject({
          url: 'https://example.com/posts.xml',
          title: 'Example Site',
          format: 'rss',
          type: 'rss',
          hasStreamTitle: false,
        });
        expect(discovered.candidates[1]).toMatchObject({
          url: 'https://example.com/comments.atom',
          title: 'Comments Feed',
          format: 'atom',
          type: 'atom',
          hasStreamTitle: true,
        });
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('reports suspended health state and excludes suspended feeds from dispatchAllFeedsRefresh', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getFeedHealth, dispatchAllFeedsRefresh } =
      await import('./feed-management');
    const ingester = await import('#lib/server/feed/ingester.ts');
    const { vi } = await import('vitest');
    const db = getDb();
    const now = Date.now();

    const ingestedFeedIds: string[] = [];
    const ingestSpy = vi
      .spyOn(ingester, 'ingestFeed')
      .mockImplementation(async ({ feedId }) => {
        ingestedFeedIds.push(feedId);
        return { success: true, articlesFound: 0, articlesNew: 0 };
      });

    try {
      db.prepare("DELETE FROM jobs WHERE type = 'feed_fetch'").run();
      db.prepare(
        `INSERT OR REPLACE INTO feeds (
          id, url, enabled, poll_interval_mins, error_count,
          poll_suspended_reason, last_http_status, last_fetch_status, last_fetch_at,
          last_error, created_at, updated_at
        ) VALUES
          ('mgmt-active', 'https://mgmt-active.example/rss', 1, 15, 0, NULL, 200, 'success', ?, '', ?, ?),
          ('mgmt-susp-410', 'https://mgmt-410.example/rss', 1, 15, 1, 'gone_410', 410, 'error', ?, 'HTTP 410', ?, ?),
          ('mgmt-susp-err', 'https://mgmt-err.example/rss', 1, 15, 10, 'error_limit', 502, 'error', ?, 'HTTP 502', ?, ?)`,
      ).run(
        now - 120 * 60_000,
        now,
        now,
        now - 120 * 60_000,
        now,
        now,
        now - 120 * 60_000,
        now,
        now,
      );

      const suspHealth = getFeedHealth('mgmt-susp-410', now);
      expect(suspHealth).toMatchObject({
        status: 'suspended',
        stale: false,
        nextDueAt: null,
        pollSuspendedReason: 'gone_410',
        lastHttpStatus: 410,
      });

      const dispatched = dispatchAllFeedsRefresh({ force: true });
      const dispatchedFeedIds = dispatched.jobs.map(
        (j) => (j.payload as { feedId: string }).feedId,
      );
      expect(dispatchedFeedIds).toContain('mgmt-active');
      expect(dispatchedFeedIds).not.toContain('mgmt-susp-410');
      expect(dispatchedFeedIds).not.toContain('mgmt-susp-err');

      await vi.waitFor(() => {
        expect(ingestedFeedIds).toContain('mgmt-active');
      });
      expect(ingestedFeedIds).not.toContain('mgmt-susp-410');
      expect(ingestedFeedIds).not.toContain('mgmt-susp-err');
    } finally {
      ingestSpy.mockRestore();
    }
  });

  it('returns an empty object from parseRedditSourceMetadata for JSON "null" and non-string originalUrl values', async () => {
    const { parseRedditSourceMetadata } = await import('./feed-management');

    expect(parseRedditSourceMetadata('null')).toEqual({});
    expect(parseRedditSourceMetadata(null)).toEqual({});
    expect(parseRedditSourceMetadata(undefined)).toEqual({});
    expect(parseRedditSourceMetadata('')).toEqual({});
    expect(parseRedditSourceMetadata('[]')).toEqual({});
    expect(parseRedditSourceMetadata('{"originalUrl":123}')).toEqual({});
    expect(parseRedditSourceMetadata('{invalid')).toEqual({});
    expect(
      parseRedditSourceMetadata(
        '{"originalUrl":"https://old.reddit.com/r/sveltejs"}',
      ),
    ).toEqual({ originalUrl: 'https://old.reddit.com/r/sveltejs' });
  });

  it('fetches directly without HTML autodiscovery when discover is false and retries via proxy with a fresh attempt deadline', async () => {
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const { vi } = await import('vitest');
    const calls: Array<{
      url: string;
      discover?: boolean;
      proxyBaseUrl?: string;
      fallbackProxyBaseUrl?: string;
      abortedAtStart: boolean;
    }> = [];

    const spy = vi
      .spyOn(fetcher, 'fetchFeed')
      .mockImplementationOnce(async (url, opts) => {
        calls.push({
          url,
          discover: opts?.discover,
          proxyBaseUrl: opts?.proxyBaseUrl,
          fallbackProxyBaseUrl: opts?.fallbackProxyBaseUrl,
          abortedAtStart: Boolean(opts?.deadline?.aborted),
        });
        return {
          success: false,
          items: [],
          httpStatus: 403,
          error: 'Direct fetch blocked',
        };
      })
      .mockImplementationOnce(async (url, opts) => {
        calls.push({
          url,
          discover: opts?.discover,
          proxyBaseUrl: opts?.proxyBaseUrl,
          fallbackProxyBaseUrl: opts?.fallbackProxyBaseUrl,
          abortedAtStart: Boolean(opts?.deadline?.aborted),
        });
        return {
          success: true,
          subscriptionUrl: 'https://dual.example.com/feed',
          title: 'Direct JSON Stream',
          format: 'json',
          items: [],
        };
      });

    try {
      const { discoverAndValidateFeedSource } =
        await import('./feed-management');
      const discovered = await discoverAndValidateFeedSource({
        url: 'https://dual.example.com/feed',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
        discover: false,
      });

      expect(discovered.ok).toBe(true);
      if (discovered.ok) {
        expect(discovered).toMatchObject({
          normalizedUrl: 'https://dual.example.com/feed',
          format: 'json',
          useProxy: true,
          autoEnabledProxy: true,
          defaultTitle: 'Direct JSON Stream',
        });
      }
      expect(calls).toEqual([
        {
          url: 'https://dual.example.com/feed',
          discover: false,
          proxyBaseUrl: undefined,
          fallbackProxyBaseUrl: undefined,
          abortedAtStart: false,
        },
        {
          url: 'https://dual.example.com/feed',
          discover: false,
          proxyBaseUrl: 'https://proxy.example.workers.dev',
          fallbackProxyBaseUrl: undefined,
          abortedAtStart: false,
        },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('restores last_fetch_status to never instead of fabricating success when canceling a retried failed-only feed', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { cancelActiveFetchLogsForFeeds, getFeedHealth } =
      await import('./feed-management');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `
        INSERT OR REPLACE INTO feeds (
          id, url, title, enabled, poll_interval_mins,
          error_count, last_fetch_status, last_fetch_at, last_error,
          created_at, updated_at
        ) VALUES (?, ?, ?, 1, 15, 0, 'fetching', ?, NULL, ?, ?)
      `,
    ).run(
      'feed-retried-err-only',
      'https://example.com/retried-err-only.xml',
      'Retried Error Only Feed',
      now - 60_000,
      now - 120_000,
      now,
    );
    db.prepare(
      `
        INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
        VALUES ('log-err-1', 'feed-retried-err-only', 'error', ?, ?, ?),
               ('log-active-retry', 'feed-retried-err-only', 'fetching', ?, NULL, ?)
      `,
    ).run(now - 65_000, now - 60_000, now - 65_000, now - 1_000, now - 1_000);

    expect(
      cancelActiveFetchLogsForFeeds(['feed-retried-err-only'], now, db),
    ).toBe(1);
    const row = db
      .prepare('SELECT last_fetch_status FROM feeds WHERE id = ?')
      .get('feed-retried-err-only') as { last_fetch_status: string };
    expect(row.last_fetch_status).toBe('never');
    expect(getFeedHealth('feed-retried-err-only', now)).toMatchObject({
      status: 'never',
      lastSuccessAt: null,
    });
  });

  it('skips external proxy fallback when Authorization or Cookie headers exist while allowing proxy with User-Agent only', async () => {
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const { vi } = await import('vitest');
    const spy = vi
      .spyOn(fetcher, 'fetchFeed')
      .mockResolvedValue({ success: false, items: [], error: 'HTTP 401' });

    try {
      const { discoverAndValidateFeedSource } =
        await import('./feed-management');
      const basicHeader = `Basic ${Buffer.from(['user', 'pass'].join(':')).toString('base64')}`;

      // Sensitive Authorization header skips proxy fallback (only 1 direct call)
      const withAuth = await discoverAndValidateFeedSource({
        url: 'https://members.example.com/feed.xml',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
        authorization: basicHeader,
        userAgent: 'CustomUA/1.0',
      });
      expect(withAuth.ok).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenLastCalledWith(
        'https://members.example.com/feed.xml',
        expect.objectContaining({
          proxyBaseUrl: undefined,
          authorization: basicHeader,
          userAgent: 'CustomUA/1.0',
        }),
      );

      // Cross-origin permanent redirect failing 401 after stripping credentials prompts explicit reauthorization
      spy.mockResolvedValueOnce({
        success: false,
        items: [],
        httpStatus: 401,
        permanentRedirect: true,
        subscriptionUrl: 'https://new-origin.example.org/private.xml',
        error: 'HTTP error 401',
      });
      const redirectedAuthFailure = await discoverAndValidateFeedSource({
        url: 'https://members.example.com/feed.xml',
        authorization: basicHeader,
      });
      expect(redirectedAuthFailure).toMatchObject({
        ok: false,
        error:
          'Feed permanently redirects to a new origin (https://new-origin.example.org/private.xml); enter that URL directly to authorize credentials for the new origin.',
      });

      spy.mockClear();

      // Sensitive Cookie header skips proxy fallback (only 1 direct call)
      await discoverAndValidateFeedSource({
        url: 'https://members.example.com/feed.xml',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
        cookie: 'sid=abc',
      });
      expect(spy).toHaveBeenCalledTimes(1);

      spy.mockClear();

      // User-Agent alone still falls back to proxy on direct failure (2 calls)
      await discoverAndValidateFeedSource({
        url: 'https://members.example.com/feed.xml',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
        userAgent: 'CustomUA/1.0',
      });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenLastCalledWith(
        'https://members.example.com/feed.xml',
        expect.objectContaining({
          proxyBaseUrl: 'https://proxy.example.workers.dev',
          userAgent: 'CustomUA/1.0',
        }),
      );
    } finally {
      spy.mockRestore();
    }

    // End-to-end with real fetchFeed:
    // 1. Cross-origin 301 -> 302 /login (HTML with no feed links) reports reauthorization naming the 301 target URL
    // 2. Homepage with credentials advertising a cross-origin 403 feed reports reauthorization naming the candidate URL
    // 3. Homepage with credentials advertising a cross-origin feed blocked directly (502) falls back to proxy WITHOUT credentials
    const dnsMod = await import('node:dns/promises');
    const dnsSpy = vi
      .spyOn(dnsMod.default, 'lookup')
      .mockImplementation(
        async () => [{ address: '93.184.216.34', family: 4 }] as never,
      );
    const observedRequests: Array<{
      url: string;
      cookie: string | null;
      authorization: string | null;
    }> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const reqUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const headers = new Headers(init?.headers);
        observedRequests.push({
          url: reqUrl,
          cookie: headers.get('cookie'),
          authorization: headers.get('authorization'),
        });
        if (reqUrl === 'https://legacy-member.example/feed.xml') {
          return new Response(null, {
            status: 301,
            headers: { location: 'https://new-member.example/feed.xml' },
          });
        }
        if (reqUrl === 'https://new-member.example/feed.xml') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://new-member.example/login' },
          });
        }
        if (reqUrl === 'https://new-member.example/login') {
          return new Response(
            '<!doctype html><html><body>Login</body></html>',
            {
              status: 200,
              headers: { 'content-type': 'text/html' },
            },
          );
        }
        if (reqUrl === 'https://portal.example/home') {
          return new Response(
            '<!doctype html><html><head><link rel="alternate" type="application/rss+xml" href="https://private-cdn.example/member.xml" /></head><body>Home</body></html>',
            { status: 200, headers: { 'content-type': 'text/html' } },
          );
        }
        if (reqUrl === 'https://private-cdn.example/member.xml') {
          return new Response('Forbidden', { status: 403 });
        }
        if (reqUrl === 'https://portal-proxy.example/home') {
          return new Response(
            '<!doctype html><html><head><link rel="alternate" type="application/rss+xml" href="https://public-cdn.example/feed.xml" /></head><body>Home</body></html>',
            { status: 200, headers: { 'content-type': 'text/html' } },
          );
        }
        if (reqUrl === 'https://public-cdn.example/feed.xml') {
          return new Response('Bot protection', { status: 403 });
        }
        if (reqUrl.startsWith('https://proxy.example.workers.dev/')) {
          if (
            reqUrl.includes(
              encodeURIComponent('https://private-cdn.example/member.xml'),
            )
          ) {
            return new Response('Forbidden', { status: 403 });
          }
          return new Response(
            '<?xml version="1.0"?><rss version="2.0"><channel><title>Proxied Public Feed</title><item><guid>p1</guid><title>Post</title><link>https://public-cdn.example/p1</link></item></channel></rss>',
            { status: 200, headers: { 'content-type': 'application/rss+xml' } },
          );
        }
        return new Response('Not found', { status: 404 });
      },
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const { discoverAndValidateFeedSource } =
        await import('./feed-management');

      const loginBounceDiscovery = await discoverAndValidateFeedSource({
        url: 'https://legacy-member.example/feed.xml',
        cookie: 'member_sid=active-token',
      });
      expect(loginBounceDiscovery).toMatchObject({
        ok: false,
        error:
          'Feed permanently redirects to a new origin (https://new-member.example/feed.xml); enter that URL directly to authorize credentials for the new origin.',
      });

      observedRequests.length = 0;
      const candidate403Discovery = await discoverAndValidateFeedSource({
        url: 'https://portal.example/home',
        cookie: 'member_sid=active-token',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
      });
      expect(candidate403Discovery).toMatchObject({
        ok: false,
        error:
          'Advertised feed requires reauthorization on a new origin (https://private-cdn.example/member.xml); enter that URL directly to authorize credentials for the new origin.',
      });
      // Proxy fallback was attempted for the cross-origin candidate with zero credentials
      expect(
        observedRequests.some(
          (req) =>
            req.url.startsWith('https://proxy.example.workers.dev/') &&
            req.cookie === null &&
            req.authorization === null,
        ),
      ).toBe(true);
      expect(
        observedRequests.some(
          (req) =>
            req.url.startsWith('https://proxy.example.workers.dev/') &&
            (req.cookie !== null || req.authorization !== null),
        ),
      ).toBe(false);

      observedRequests.length = 0;
      const candidateProxySuccess = await discoverAndValidateFeedSource({
        url: 'https://portal-proxy.example/home',
        cookie: 'member_sid=active-token',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
      });
      expect(candidateProxySuccess).toMatchObject({
        ok: true,
        normalizedUrl: 'https://public-cdn.example/feed.xml',
        useProxy: true,
        autoEnabledProxy: true,
      });
      expect(
        observedRequests.some(
          (req) =>
            req.url.startsWith('https://proxy.example.workers.dev/') &&
            req.cookie === null &&
            req.authorization === null,
        ),
      ).toBe(true);
    } finally {
      dnsSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('clears only unread unsaved unhidden stories while keeping already-read stories in history and read search', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { clearFeedArticles } = await import('./feed-management');
    const { recordInteraction } = await import('./interactions');
    const { listHistoryArticles } = await import('./history');
    const { searchArticles } = await import('./search');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-clear-retain-reads',
      'https://example.com/clear-retain-reads.xml',
      'Noisy Clear Feed',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles
         (id, feed_id, url, title, summary, content, read, read_at, saved, hidden, state_version, published_at, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-clear-retain-reads', ?, ?, 'Summary', '<p>Body</p>', ?, ?, ?, 0, 1, ?, ?, ?, ?)`,
    );

    insertArticle.run(
      'clear-unread-1',
      'https://example.com/clear-unread-1',
      'Unread Backlog One',
      0,
      null,
      0,
      now - 4_000,
      now - 4_000,
      now - 4_000,
      now - 4_000,
    );
    insertArticle.run(
      'clear-saved-unread',
      'https://example.com/clear-saved-unread',
      'Saved Unread Bookmark',
      0,
      null,
      1,
      now - 3_000,
      now - 3_000,
      now - 3_000,
      now - 3_000,
    );
    insertArticle.run(
      'clear-unhidden-read',
      'https://example.com/clear-unhidden-read',
      'Previously Read Unhidden Story',
      1,
      now - 2_000,
      0,
      now - 2_000,
      now - 2_000,
      now - 2_000,
      now - 2_000,
    );
    insertArticle.run(
      'clear-open-hidden-read',
      'https://example.com/clear-open-hidden-read',
      'Previously Opened Auto-Hidden Story',
      0,
      null,
      0,
      now - 1_000,
      now - 1_000,
      now - 1_000,
      now - 1_000,
    );

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    recordInteraction('clear-open-hidden-read', 'open');

    const unhiddenReadBefore = db
      .prepare(
        'SELECT read, hidden, cleared_at, state_version FROM articles WHERE id = ?',
      )
      .get('clear-unhidden-read') as {
      read: number;
      hidden: number;
      cleared_at: number | null;
      state_version: number;
    };

    const result = clearFeedArticles('feed-clear-retain-reads');
    expect(result).toEqual({ cleared: 1, preservedSaved: 1 });

    // Unhidden read story is untouched (no cleared_at, hidden stays 0, state_version unchanged)
    expect(
      db
        .prepare(
          'SELECT read, hidden, cleared_at, state_version FROM articles WHERE id = ?',
        )
        .get('clear-unhidden-read'),
    ).toEqual(unhiddenReadBefore);

    const historyIds = listHistoryArticles({ limit: 50 }).articles.map(
      (a) => a.id,
    );
    expect(historyIds).toContain('clear-unhidden-read');
    expect(historyIds).toContain('clear-open-hidden-read');
    expect(historyIds).not.toContain('clear-unread-1');

    const readSearchIds = searchArticles({
      query: 'feed:feed-clear-retain-reads is:read',
    }).articles.map((a) => a.id);
    expect(readSearchIds).toEqual([
      'clear-open-hidden-read',
      'clear-unhidden-read',
    ]);

    const hiddenSearchIds = searchArticles({
      query: 'feed:feed-clear-retain-reads is:hidden',
    }).articles.map((a) => a.id);
    expect(hiddenSearchIds).toEqual(['clear-open-hidden-read']);
  });

  it('clears unread auto-hidden, manually hidden, and rejected rows, bumps state_revision without advancing watermark, cancels queued work, and prevents resurrection', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { clearFeedArticles } = await import('./feed-management');
    const { getServerStateRevision } = await import('./state-revision');
    const { getServerStateWatermark } = await import('./article-state');
    const { reconcileAutoHiddenArticlesWithDetails } =
      await import('./preferences');
    const db = getDb();
    const now = Date.now();
    const feedId = 'feed-clear-unified-scope';

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      feedId,
      'https://example.com/clear-unified-scope.xml',
      'Unified Clear Feed',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles
         (id, feed_id, url, title, summary, content, read, read_at, saved, hidden, hidden_at, rejected, rejected_at, thumbs_down, state_version, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Summary', '<p>Body</p>', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    );

    insertArticle.run(
      'u-unread',
      feedId,
      'https://example.com/u-unread',
      'Unread Visible',
      0,
      null,
      0,
      0,
      null,
      0,
      null,
      0,
      now - 6_000,
      now - 6_000,
      now - 6_000,
      now - 6_000,
    );
    insertArticle.run(
      'u-autohidden',
      feedId,
      'https://example.com/u-autohidden',
      'Unread Auto Hidden',
      0,
      null,
      0,
      1,
      now - 5_000,
      0,
      null,
      0,
      now - 5_000,
      now - 5_000,
      now - 5_000,
      now - 5_000,
    );
    insertArticle.run(
      'u-manual-hidden',
      feedId,
      'https://example.com/u-manual-hidden',
      'Unread Manual Hidden',
      0,
      null,
      0,
      1,
      now - 4_500,
      0,
      null,
      0,
      now - 4_500,
      now - 4_500,
      now - 4_500,
      now - 4_500,
    );
    insertArticle.run(
      'u-rejected',
      feedId,
      'https://example.com/u-rejected',
      'Unread Rejected',
      0,
      null,
      0,
      1,
      now - 4_000,
      1,
      now - 4_000,
      1,
      now - 4_000,
      now - 4_000,
      now - 4_000,
      now - 4_000,
    );
    insertArticle.run(
      'u-read',
      feedId,
      'https://example.com/u-read',
      'Already Read',
      1,
      now - 3_000,
      0,
      0,
      null,
      0,
      null,
      0,
      now - 3_000,
      now - 3_000,
      now - 3_000,
      now - 3_000,
    );
    insertArticle.run(
      'u-saved',
      feedId,
      'https://example.com/u-saved',
      'Saved Bookmark',
      0,
      null,
      1,
      0,
      null,
      0,
      null,
      0,
      now - 2_000,
      now - 2_000,
      now - 2_000,
      now - 2_000,
    );

    // Record preference_model auto-hide interaction for u-autohidden
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, metadata, timestamp)
       VALUES (?, ?, 'hide', ?, ?)`,
    ).run(
      'ui-autohidden-pref',
      'u-autohidden',
      JSON.stringify({ auto: true, reason: 'preference_model' }),
      now - 5_000,
    );

    // Queue pending jobs, ranking refresh, and pending AI metadata for cleared hidden items
    const insertJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES (?, ?, 'queued', ?, 0, 3, ?)`,
    );
    insertJob.run(
      'job-crawl-autohidden',
      'article_crawl',
      JSON.stringify({ articleId: 'u-autohidden' }),
      now,
    );
    insertJob.run(
      'job-ai-autohidden',
      'ai_process',
      JSON.stringify({ articleId: 'u-autohidden' }),
      now,
    );
    insertJob.run(
      'job-crawl-manual',
      'article_crawl',
      JSON.stringify({ articleId: 'u-manual-hidden' }),
      now,
    );
    db.prepare(
      `INSERT OR REPLACE INTO article_ai_metadata (id, article_id, analysis_status, created_at)
       VALUES ('ai-meta-autohidden', 'u-autohidden', 'pending', ?), ('ai-meta-manual', 'u-manual-hidden', 'pending', ?)`,
    ).run(now, now);

    const revisionBefore = getServerStateRevision(db);
    const watermarkBefore = getServerStateWatermark();

    const result = clearFeedArticles(feedId);
    expect(result).toEqual({ cleared: 4, preservedSaved: 1 });
    expect(getServerStateRevision(db)).toBe(revisionBefore + 1);
    expect(getServerStateWatermark()).toBe(watermarkBefore);

    const rows = db
      .prepare(
        `SELECT id, read, hidden, hidden_at, saved, cleared_at, state_version
         FROM articles WHERE feed_id = ? ORDER BY id ASC`,
      )
      .all(feedId) as Array<{
      id: string;
      read: number;
      hidden: number;
      hidden_at: number | null;
      saved: number;
      cleared_at: number | null;
      state_version: number;
    }>;
    const byId = new Map(rows.map((r) => [r.id, r]));

    for (const clearedId of [
      'u-unread',
      'u-autohidden',
      'u-manual-hidden',
      'u-rejected',
    ]) {
      const row = byId.get(clearedId)!;
      expect(row.cleared_at).not.toBeNull();
      expect(row.hidden).toBe(1);
      expect(row.read).toBe(1);
      expect(row.state_version).toBe(2);
    }
    // Existing hidden_at is preserved on previously hidden items
    expect(byId.get('u-manual-hidden')!.hidden_at).toBe(now - 4_500);

    // Read and saved rows remain untouched
    expect(byId.get('u-read')!.cleared_at).toBeNull();
    expect(byId.get('u-read')!.hidden).toBe(0);
    expect(byId.get('u-read')!.state_version).toBe(1);
    expect(byId.get('u-saved')!.cleared_at).toBeNull();
    expect(byId.get('u-saved')!.hidden).toBe(0);
    expect(byId.get('u-saved')!.read).toBe(0);
    expect(byId.get('u-saved')!.state_version).toBe(1);

    // Queued work for cleared hidden items was canceled/skipped
    expect(
      db
        .prepare(
          `SELECT COUNT(*) FROM jobs
           WHERE id IN ('job-crawl-autohidden', 'job-ai-autohidden', 'job-crawl-manual')`,
        )
        .pluck()
        .get(),
    ).toBe(0);
    expect(
      db
        .prepare(
          `SELECT analysis_status FROM article_ai_metadata
           WHERE article_id IN ('u-autohidden', 'u-manual-hidden')
           ORDER BY article_id ASC`,
        )
        .pluck()
        .all(),
    ).toEqual(['skipped', 'skipped']);

    // Reconciling auto-hidden items (e.g. after preference delete / training reset) must not unhide cleared items
    const reconciled = reconcileAutoHiddenArticlesWithDetails({
      feedIds: [feedId],
      allowUnhide: true,
      db,
    });
    expect(reconciled.unhiddenArticleIds).toEqual([]);
    expect(
      db
        .prepare('SELECT hidden, cleared_at FROM articles WHERE id = ?')
        .get('u-autohidden'),
    ).toMatchObject({ hidden: 1 });
  });

  it('classifies 30-day empty and 90-day inactive feeds as dormant, reports quiet-poll backoff multipliers, and returns up to 15 redacted fetch logs', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { protectFeedSecret } = await import('#lib/server/feed-auth.ts');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { getFeedHealth, getRecentFeedFetchLogs } =
      await import('./feed-management');
    const db = getDb();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    // 1. Zero items after 31 days -> dormant; zero items at 10 days -> healthy
    db.prepare(
      `INSERT OR REPLACE INTO feeds (
         id, url, title, enabled, poll_interval_mins, fetch_count_since_change,
         error_count, last_fetch_status, last_fetch_at, created_at, updated_at
       ) VALUES
         ('dormant-empty-31d', 'https://empty31.example/rss', 'Empty 31d', 1, 15, 15, 0, 'success', ?, ?, ?),
         ('fresh-empty-10d', 'https://empty10.example/rss', 'Empty 10d', 1, 15, 0, 0, 'success', ?, ?, ?),
         ('dormant-inactive-95d', 'https://inactive95.example/rss', 'Inactive 95d', 1, 15, 55, 0, 'success', ?, ?, ?),
         ('undated-active-5d', 'https://undated5.example/rss', 'Undated 5d', 1, 15, 0, 0, 'success', ?, ?, ?)`,
    ).run(
      now - 5 * 60_000,
      now - 31 * dayMs,
      now,
      now - 5 * 60_000,
      now - 10 * dayMs,
      now,
      now - 5 * 60_000,
      now - 120 * dayMs,
      now,
      now - 5 * 60_000,
      now - 120 * dayMs,
      now,
    );

    db.prepare(
      `INSERT OR REPLACE INTO articles (
         id, feed_id, guid, url, title, published_at, fetched_at, created_at, updated_at
       ) VALUES
         ('art-95d', 'dormant-inactive-95d', 'g-95d', 'https://inactive95.example/1', 'Old Post', ?, ?, ?, ?),
         ('art-undated-5d', 'undated-active-5d', 'g-5d', 'https://undated5.example/1', 'Undated Post', NULL, ?, ?, ?)`,
    ).run(
      now - 95 * dayMs,
      now - 95 * dayMs,
      now - 95 * dayMs,
      now - 95 * dayMs,
      now - 5 * dayMs,
      now - 5 * dayMs,
      now - 5 * dayMs,
    );

    expect(getFeedHealth('dormant-empty-31d', now)).toMatchObject({
      status: 'dormant',
      dormant: true,
      basePollIntervalMins: 15,
      effectivePollIntervalMins: 30,
      quietBackoffMultiplier: 2,
      totalItemCount: 0,
      lastActivityAt: null,
    });
    expect(getFeedHealth('fresh-empty-10d', now)).toMatchObject({
      status: 'healthy',
      dormant: false,
      quietBackoffMultiplier: 1,
    });
    expect(getFeedHealth('dormant-inactive-95d', now)).toMatchObject({
      status: 'dormant',
      dormant: true,
      basePollIntervalMins: 15,
      effectivePollIntervalMins: 60,
      quietBackoffMultiplier: 4,
      totalItemCount: 1,
      lastActivityAt: now - 95 * dayMs,
    });
    expect(getFeedHealth('undated-active-5d', now)).toMatchObject({
      status: 'healthy',
      dormant: false,
      totalItemCount: 1,
      lastActivityAt: now - 5 * dayMs,
    });

    // 2. Stored feed secrets + sensitive headers redacted across 18 logs (capped at 15) + 30d retention
    const encryptedPass = protectFeedSecret('MyStoredFeedPass99!');
    const encryptedCookie = protectFeedSecret('member_sid=MyCookieSecret88');
    db.prepare(
      `INSERT OR REPLACE INTO feeds (
         id, url, title, enabled, auth_username, auth_password, cookie_header,
         error_count, last_fetch_status, last_fetch_at, last_error, created_at, updated_at
       ) VALUES (?, ?, ?, 1, 'member', ?, ?, 1, 'error', ?, ?, ?, ?)`,
    ).run(
      'feed-secret-logs',
      'https://vault.example/rss.xml',
      'Vault Feed',
      encryptedPass,
      encryptedCookie,
      now - 60_000,
      'Upstream failed with Cookie: member_sid=MyCookieSecret88 and pass MyStoredFeedPass99!',
      now,
      now,
    );

    // Insert 1 old (>30d) error log, 1 old (>30d) latest-success log, and 17 recent logs (total 19 before prune -> 18 after prune -> 15 returned)
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, articles_found, articles_new, error_message, started_at, completed_at, created_at)
       VALUES
         ('log-old-err', 'feed-secret-logs', 'error', 0, 0, '40d old error', ?, ?, ?),
         ('log-old-ok', 'feed-secret-logs', 'success', 4, 2, NULL, ?, ?, ?)`,
    ).run(
      now - 40 * dayMs,
      now - 40 * dayMs,
      now - 40 * dayMs,
      now - 35 * dayMs,
      now - 35 * dayMs,
      now - 35 * dayMs,
    );
    for (let i = 1; i <= 17; i += 1) {
      const ts = now - (20 - i) * 60_000;
      const errMsg =
        i === 17
          ? '401 at https://member:MyStoredFeedPass99!@vault.example/rss.xml (Cookie: member_sid=MyCookieSecret88) Authorization: Bearer live_tok_999'
          : '';
      db.prepare(
        `INSERT INTO feed_fetch_logs (id, feed_id, status, articles_found, articles_new, error_message, started_at, completed_at, created_at)
         VALUES (?, 'feed-secret-logs', ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `log-recent-${i}`,
        i === 17 ? 'error' : 'success',
        5,
        i % 3,
        errMsg || null,
        ts - 500,
        ts,
        ts,
      );
    }

    pruneOperationalHistory(now);
    // Old (>30d) non-newest error log pruned, recent logs retained
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM feed_fetch_logs WHERE id = 'log-old-err'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    const logs = getRecentFeedFetchLogs('feed-secret-logs', 15);
    expect(logs).toHaveLength(15);
    expect(logs[0]?.id).toBe('log-recent-17');
    expect(logs[14]?.id).toBe('log-recent-3');
    expect(logs[0]?.errorMessage).not.toContain('MyStoredFeedPass99!');
    expect(logs[0]?.errorMessage).not.toContain('MyCookieSecret88');
    expect(logs[0]?.errorMessage).not.toContain('live_tok_999');
    expect(logs[0]?.errorMessage).toContain('Cookie: [REDACTED]');
    expect(logs[0]?.errorMessage).toContain('Authorization: Bearer [REDACTED]');

    const secretHealth = getFeedHealth('feed-secret-logs', now);
    expect(secretHealth?.lastError).not.toContain('MyStoredFeedPass99!');
    expect(secretHealth?.lastError).not.toContain('MyCookieSecret88');
  });
  it('discovers GitHub repo/profile streams, YouTube channel/playlist streams, and Mastodon profile/hashtag feeds with streamLabels and scoped credentials', async () => {
    const dns = await import('node:dns/promises');
    const { vi } = await import('vitest');
    const dnsSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockImplementation((async () => [
        { address: '93.184.216.34', family: 4 },
      ]) as never);

    const seenAuthHeaders = new Map<string, string | null>();
    const originalFetch = globalThis.fetch;

    const atomDoc = (title: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>${title}</title><entry><id>${title}-1</id><title>${title} Entry</title><link href="https://example.com/1"/></entry></feed>`;
    const rssDoc = (title: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${title}</title><item><title>${title} Item</title><link>https://example.com/1</link></item></channel></rss>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const target = String(input);
        seenAuthHeaders.set(
          target,
          new Headers(init?.headers).get('authorization'),
        );

        if (target === 'https://github.com/miniflux/v2/releases.atom') {
          return new Response(atomDoc('Release notes from v2'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (target === 'https://github.com/miniflux/v2/commits.atom') {
          return new Response(atomDoc('Recent Commits to v2:main'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (target === 'https://github.com/miniflux/v2/tags.atom') {
          return new Response(atomDoc('Tags from v2'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (target === 'https://github.com/torvalds.atom') {
          return new Response(atomDoc('torvalds’s Activity'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (target === 'https://www.youtube.com/@TED') {
          return new Response(
            '<!doctype html><html><head><link rel="canonical" href="https://www.youtube.com/channel/UCAuUUnT6oDeKwE6v1NGQxug"><meta itemprop="channelId" content="UCAuUUnT6oDeKwE6v1NGQxug"></head></html>',
            { headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        if (
          target ===
          'https://www.youtube.com/feeds/videos.xml?playlist_id=UULFAuUUnT6oDeKwE6v1NGQxug'
        ) {
          return new Response(atomDoc('TED'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (
          target ===
          'https://www.youtube.com/feeds/videos.xml?channel_id=UCAuUUnT6oDeKwE6v1NGQxug'
        ) {
          return new Response(atomDoc('TED'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (
          target ===
          'https://www.youtube.com/feeds/videos.xml?playlist_id=UUSHAuUUnT6oDeKwE6v1NGQxug'
        ) {
          return new Response(atomDoc('TED'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (
          target ===
          'https://www.youtube.com/feeds/videos.xml?playlist_id=UULVAuUUnT6oDeKwE6v1NGQxug'
        ) {
          return new Response(atomDoc('TED'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (
          target ===
          'https://www.youtube.com/feeds/videos.xml?playlist_id=PL1234567890ABCDEF'
        ) {
          return new Response(atomDoc('Conference Talks Playlist'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (target === 'https://mastodon.social/@Gargron.rss') {
          return new Response(
            rssDoc('Eugen Rochko (@Gargron@mastodon.social)'),
            {
              headers: { 'content-type': 'application/rss+xml' },
            },
          );
        }
        if (target === 'https://mastodon.social/tags/opensource.rss') {
          return new Response(rssDoc('#opensource | Mastodon'), {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://bsky.app/profile/bsky.app/rss') {
          return new Response(rssDoc('@bsky.app - Bluesky'), {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://bsky.app/profile/alice.bsky.social/rss') {
          return new Response(rssDoc('@alice.bsky.social - Bluesky'), {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        return new Response('Not Found', { status: 404 });
      }),
    );

    try {
      const { discoverAndValidateFeedSource } =
        await import('./feed-management');

      // 1. GitHub repository returns Releases, Commits, and Tags streams
      const ghRepo = await discoverAndValidateFeedSource({
        url: 'https://github.com/miniflux/v2',
      });
      expect(ghRepo.ok).toBe(true);
      if (ghRepo.ok) {
        expect(
          ghRepo.candidates.map((c) => ({
            url: c.url,
            streamLabel: c.streamLabel,
          })),
        ).toEqual([
          {
            url: 'https://github.com/miniflux/v2/releases.atom',
            streamLabel: 'Releases',
          },
          {
            url: 'https://github.com/miniflux/v2/commits.atom',
            streamLabel: 'Commits',
          },
          {
            url: 'https://github.com/miniflux/v2/tags.atom',
            streamLabel: 'Tags',
          },
        ]);
      }

      // 2. GitHub user profile resolves <user>.atom directly without hitting HTML 410
      const ghProfile = await discoverAndValidateFeedSource({
        url: 'https://github.com/torvalds',
      });
      expect(ghProfile.ok).toBe(true);
      if (ghProfile.ok) {
        expect(ghProfile.normalizedUrl).toBe(
          'https://github.com/torvalds.atom',
        );
        expect(ghProfile.candidates[0]?.streamLabel).toBe('User activity');
      }

      // 3. YouTube @handle extracts channel ID and offers Videos (no Shorts), All uploads, Shorts, and Live streams
      const ytChannel = await discoverAndValidateFeedSource({
        url: 'https://www.youtube.com/@TED',
      });
      expect(ytChannel.ok).toBe(true);
      if (ytChannel.ok) {
        expect(
          ytChannel.candidates.map((c) => ({
            url: c.url,
            title: c.title,
            streamLabel: c.streamLabel,
          })),
        ).toEqual([
          {
            url: 'https://www.youtube.com/feeds/videos.xml?playlist_id=UULFAuUUnT6oDeKwE6v1NGQxug',
            title: 'TED — Videos (no Shorts)',
            streamLabel: 'Videos (no Shorts)',
          },
          {
            url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCAuUUnT6oDeKwE6v1NGQxug',
            title: 'TED — All uploads',
            streamLabel: 'All uploads',
          },
          {
            url: 'https://www.youtube.com/feeds/videos.xml?playlist_id=UUSHAuUUnT6oDeKwE6v1NGQxug',
            title: 'TED — Shorts',
            streamLabel: 'Shorts',
          },
          {
            url: 'https://www.youtube.com/feeds/videos.xml?playlist_id=UULVAuUUnT6oDeKwE6v1NGQxug',
            title: 'TED — Live streams',
            streamLabel: 'Live streams',
          },
        ]);
      }

      // 4. YouTube short link playlist resolves www.youtube.com playlist XML without forwarding cross-origin Authorization header
      const ytPlaylist = await discoverAndValidateFeedSource({
        url: 'https://youtu.be/dQw4w9WgXcQ?list=PL1234567890ABCDEF',
        authorization: 'Basic c2VjcmV0OnRva2Vu',
      });
      expect(ytPlaylist.ok).toBe(true);
      if (ytPlaylist.ok) {
        expect(ytPlaylist.normalizedUrl).toBe(
          'https://www.youtube.com/feeds/videos.xml?playlist_id=PL1234567890ABCDEF',
        );
        expect(ytPlaylist.candidates[0]?.streamLabel).toBe('Playlist');
      }
      expect(
        seenAuthHeaders.get(
          'https://www.youtube.com/feeds/videos.xml?playlist_id=PL1234567890ABCDEF',
        ),
      ).toBeNull();

      // 5. Mastodon profile (/users/Gargron) and hashtag (/tags/opensource) resolve .rss feeds
      const mastoUser = await discoverAndValidateFeedSource({
        url: 'https://mastodon.social/users/Gargron',
      });
      expect(mastoUser.ok).toBe(true);
      if (mastoUser.ok) {
        expect(mastoUser.normalizedUrl).toBe(
          'https://mastodon.social/@Gargron.rss',
        );
      }

      const mastoTag = await discoverAndValidateFeedSource({
        url: 'https://mastodon.social/tags/opensource',
      });
      expect(mastoTag.ok).toBe(true);
      if (mastoTag.ok) {
        expect(mastoTag.normalizedUrl).toBe(
          'https://mastodon.social/tags/opensource.rss',
        );
      }

      // 6. Bluesky post URL synthesizes /profile/<actor>/rss and direct /rss skips duplicate platform probe
      const bskyPost = await discoverAndValidateFeedSource({
        url: 'https://bsky.app/profile/bsky.app/post/3kh5rjl6bgu2i',
      });
      expect(bskyPost.ok).toBe(true);
      if (bskyPost.ok) {
        expect(bskyPost.normalizedUrl).toBe(
          'https://bsky.app/profile/bsky.app/rss',
        );
        expect(bskyPost.candidates[0]?.streamLabel).toBe('Profile');
      }

      const fetchSpy = vi.mocked(globalThis.fetch);
      const callsBeforeDirectBsky = fetchSpy.mock.calls.length;
      const bskyDirect = await discoverAndValidateFeedSource({
        url: 'https://bsky.app/profile/alice.bsky.social/rss',
        discoverFallbackIcon: false,
      });
      expect(bskyDirect.ok).toBe(true);
      if (bskyDirect.ok) {
        expect(bskyDirect.normalizedUrl).toBe(
          'https://bsky.app/profile/alice.bsky.social/rss',
        );
        expect(bskyDirect.candidates[0]?.streamLabel).toBe('Profile');
      }
      expect(fetchSpy.mock.calls.length - callsBeforeDirectBsky).toBe(1);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      dnsSpy.mockRestore();
    }
  });

  it('never queues the saved-pages feed on refresh all, even if enabled', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { dispatchAllFeedsRefresh } = await import('./feed-management');
    const db = getDb();
    const now = Date.now();

    db.prepare('DELETE FROM feeds').run();
    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, enabled, created_at, updated_at)
       VALUES ('feed-saved-pages', 'internal://saved-pages', 'Saved Pages', 'saved_pages', 1, ?, ?)`,
    ).run(now, now);

    expect(dispatchAllFeedsRefresh({ force: true }).jobs).toEqual([]);
  });

  it('exempts webhook feeds from polling staleness while evaluating dormancy and preserving status precedence', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getAllFeedHealth, getFeedHealth } =
      await import('./feed-management');
    const db = getDb();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    db.prepare('DELETE FROM jobs').run();
    db.prepare('DELETE FROM feed_fetch_logs').run();
    db.prepare('DELETE FROM articles').run();
    db.prepare('DELETE FROM feeds').run();

    db.prepare(
      `INSERT INTO feeds (
         id, url, title, source_type, enabled, poll_interval_mins,
         fetch_count_since_change, error_count, poll_suspended_reason,
         last_fetch_status, last_fetch_at, last_error, created_at, updated_at
       ) VALUES
         ('wh-new', 'internal://webhook/wh-new', 'WH New', 'webhook', 1, NULL, 0, 0, NULL, 'never', NULL, '', ?, ?),
         ('wh-recent', 'internal://webhook/wh-recent', 'WH Recent', 'webhook', 1, NULL, 0, 0, NULL, 'success', ?, '', ?, ?),
         ('wh-31m', 'internal://webhook/wh-31m', 'WH 31m', 'webhook', 1, NULL, 25, 0, NULL, 'success', ?, '', ?, ?),
         ('wh-empty-31d', 'internal://webhook/wh-empty-31d', 'WH Empty 31d', 'webhook', 1, NULL, 0, 0, NULL, 'never', NULL, '', ?, ?),
         ('wh-inactive-95d', 'internal://webhook/wh-inactive-95d', 'WH Inactive 95d', 'webhook', 1, NULL, 55, 0, NULL, 'success', ?, '', ?, ?),
         ('wh-disabled', 'internal://webhook/wh-disabled', 'WH Disabled', 'webhook', 0, NULL, 0, 0, NULL, 'success', ?, '', ?, ?),
         ('wh-suspended', 'internal://webhook/wh-suspended', 'WH Suspended', 'webhook', 1, NULL, 0, 0, 'manual_pause', 'success', ?, '', ?, ?),
         ('wh-error', 'internal://webhook/wh-error', 'WH Error', 'webhook', 1, NULL, 0, 2, NULL, 'error', ?, 'Ingest failure', ?, ?),
         ('wh-url-prefix', 'internal://webhook/wh-url-prefix', 'WH Prefix Only', 'rss', 1, NULL, 20, 0, NULL, 'success', ?, '', ?, ?)`,
    ).run(
      now - 5 * 60_000,
      now,
      now - 5 * 60_000,
      now - dayMs,
      now,
      now - 31 * 60_000,
      now - 2 * dayMs,
      now,
      now - 31 * dayMs,
      now,
      now - 95 * dayMs,
      now - 120 * dayMs,
      now,
      now - 95 * dayMs,
      now - 120 * dayMs,
      now,
      now - 31 * 60_000,
      now - dayMs,
      now,
      now - 31 * 60_000,
      now - dayMs,
      now,
      now - 31 * 60_000,
      now - dayMs,
      now,
    );

    db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, published_at, fetched_at, created_at, updated_at
       ) VALUES
         ('wh-art-recent', 'wh-recent', 'g-recent', 'https://example.com/recent', 'Recent', ?, ?, ?, ?),
         ('wh-art-31m', 'wh-31m', 'g-31m', 'https://example.com/31m', '31m', ?, ?, ?, ?),
         ('wh-art-95d', 'wh-inactive-95d', 'g-95d', 'https://example.com/95d', 'Old', ?, ?, ?, ?),
         ('wh-art-disabled', 'wh-disabled', 'g-dis', 'https://example.com/dis', 'Disabled Old', ?, ?, ?, ?),
         ('wh-art-prefix', 'wh-url-prefix', 'g-prefix', 'https://example.com/prefix', 'Prefix', ?, ?, ?, ?)`,
    ).run(
      now - 5 * 60_000,
      now - 5 * 60_000,
      now - 5 * 60_000,
      now - 5 * 60_000,
      now - 31 * 60_000,
      now - 31 * 60_000,
      now - 31 * 60_000,
      now - 31 * 60_000,
      now - 95 * dayMs,
      now - 95 * dayMs,
      now - 95 * dayMs,
      now - 95 * dayMs,
      now - 95 * dayMs,
      now - 95 * dayMs,
      now - 95 * dayMs,
      now - 95 * dayMs,
      now - 31 * 60_000,
      now - 31 * 60_000,
      now - 31 * 60_000,
      now - 31 * 60_000,
    );

    const expectedByFeed: Record<string, Record<string, unknown>> = {
      'wh-new': {
        status: 'never',
        stale: false,
        dormant: false,
        quietBackoffMultiplier: 1,
        nextDueAt: null,
      },
      'wh-recent': {
        status: 'healthy',
        stale: false,
        dormant: false,
        quietBackoffMultiplier: 1,
        nextDueAt: null,
      },
      'wh-31m': {
        status: 'healthy',
        stale: false,
        dormant: false,
        quietBackoffMultiplier: 1,
        nextDueAt: null,
        ageMins: 31,
      },
      'wh-empty-31d': {
        status: 'dormant',
        stale: false,
        dormant: true,
        quietBackoffMultiplier: 1,
        nextDueAt: null,
        totalItemCount: 0,
      },
      'wh-inactive-95d': {
        status: 'dormant',
        stale: false,
        dormant: true,
        quietBackoffMultiplier: 1,
        nextDueAt: null,
        totalItemCount: 1,
        lastActivityAt: now - 95 * dayMs,
      },
      'wh-disabled': {
        status: 'disabled',
        stale: false,
        dormant: false,
        quietBackoffMultiplier: 1,
        nextDueAt: null,
      },
      'wh-suspended': {
        status: 'suspended',
        stale: false,
        dormant: false,
        quietBackoffMultiplier: 1,
        nextDueAt: null,
      },
      'wh-error': {
        status: 'error',
        stale: false,
        dormant: false,
        quietBackoffMultiplier: 1,
        nextDueAt: null,
        errorCount: 2,
      },
      'wh-url-prefix': {
        status: 'healthy',
        stale: false,
        dormant: false,
        quietBackoffMultiplier: 1,
        nextDueAt: null,
      },
    };

    const allById = new Map(
      getAllFeedHealth(now).map((entry) => [entry.feedId, entry]),
    );
    for (const [feedId, expected] of Object.entries(expectedByFeed)) {
      expect(getFeedHealth(feedId, now)).toMatchObject(expected);
      expect(allById.get(feedId)).toMatchObject(expected);
    }

    // Active fetch log and queued job precedence remain intact on webhook feeds
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
       VALUES ('wh-active-fetch', 'wh-31m', 'fetching', ?, ?)`,
    ).run(now - 1000, now - 1000);
    expect(getFeedHealth('wh-31m', now)).toMatchObject({
      status: 'fetching',
      stale: false,
      nextDueAt: null,
    });
    expect(
      getAllFeedHealth(now).find((entry) => entry.feedId === 'wh-31m'),
    ).toMatchObject({
      status: 'fetching',
      stale: false,
      nextDueAt: null,
    });
  });

  it('skips redundant outer proxied discovery retries after a clean 200 HTML miss while preserving retries for blocks, transport errors, and bot challenges', async () => {
    const { vi } = await import('vitest');
    const dnsMod = await import('node:dns/promises');
    const dnsSpy = vi
      .spyOn(dnsMod.default, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);

    const requestedUrls: string[] = [];
    const validRss =
      '<rss version="2.0"><channel><title>Proxied Site</title><item><title>Entry</title><link>https://proxied.example/1</link></item></channel></rss>';
    const cleanHtml =
      '<!doctype html><html><head><title>Plain Page</title></head><body><p>Hello world</p></body></html>';
    const challengeHtml =
      '<!doctype html><html><head><title>Just a moment...</title></head><body><div id="cf-browser-verification">Checking your browser</div></body></html>';

    const fetchMock = vi.fn(async (input: string | URL) => {
      const target = String(input);
      requestedUrls.push(target);

      // 1. Clean 200 HTML page with no feeds anywhere
      if (target === 'https://clean-miss.example/section/article') {
        return new Response(cleanHtml, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (target.startsWith('https://clean-miss.example/')) {
        return new Response('Not Found', { status: 404 });
      }

      // 2. Direct 403 block -> proxied homepage advertises a valid feed
      if (target === 'https://blocked-site.example/') {
        return new Response('Forbidden', { status: 403 });
      }
      if (
        target ===
        'https://proxy.example.workers.dev/?url=https%3A%2F%2Fblocked-site.example%2F'
      ) {
        return new Response(
          '<!doctype html><html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      if (
        target ===
        'https://proxy.example.workers.dev/?url=https%3A%2F%2Fblocked-site.example%2Ffeed.xml'
      ) {
        return new Response(validRss, {
          status: 200,
          headers: { 'content-type': 'application/rss+xml' },
        });
      }

      // 3. Direct transport error -> proxied retry succeeds
      if (target === 'https://net-error.example/') {
        throw new TypeError('fetch failed');
      }
      if (
        target ===
        'https://proxy.example.workers.dev/?url=https%3A%2F%2Fnet-error.example%2F'
      ) {
        return new Response(validRss, {
          status: 200,
          headers: { 'content-type': 'application/rss+xml' },
        });
      }

      // 4. Direct 200 HTML bot challenge -> outer proxied retry succeeds
      if (target === 'https://challenge-site.example/') {
        return new Response(challengeHtml, {
          status: 200,
          headers: {
            'content-type': 'text/html',
            'cf-mitigated': 'challenge',
          },
        });
      }
      if (target.startsWith('https://challenge-site.example/')) {
        return new Response('Not Found', { status: 404 });
      }
      if (
        target ===
        'https://proxy.example.workers.dev/?url=https%3A%2F%2Fchallenge-site.example%2F'
      ) {
        return new Response(
          '<!doctype html><html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      if (
        target ===
        'https://proxy.example.workers.dev/?url=https%3A%2F%2Fchallenge-site.example%2Ffeed.xml'
      ) {
        return new Response(validRss, {
          status: 200,
          headers: { 'content-type': 'application/rss+xml' },
        });
      }

      return new Response('Not Found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const { discoverAndValidateFeedSource } =
        await import('./feed-management');

      // Clean 200 HTML miss: zero proxied requests
      requestedUrls.length = 0;
      const cleanMiss = await discoverAndValidateFeedSource({
        url: 'https://clean-miss.example/section/article',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
      });
      expect(cleanMiss.ok).toBe(false);
      expect(
        requestedUrls.filter((u) =>
          u.startsWith('https://proxy.example.workers.dev/'),
        ),
      ).toEqual([]);

      // 404 on the entered URL (some sites hide from datacenter IPs this way): one proxied try
      requestedUrls.length = 0;
      await discoverAndValidateFeedSource({
        url: 'https://clean-miss.example/missing',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
      });
      expect(
        requestedUrls.filter((u) =>
          u.startsWith('https://proxy.example.workers.dev/'),
        ),
      ).toEqual([
        'https://proxy.example.workers.dev/?url=https%3A%2F%2Fclean-miss.example%2Fmissing',
      ]);

      // Direct 403 block: outer proxied discovery succeeds
      requestedUrls.length = 0;
      const blocked = await discoverAndValidateFeedSource({
        url: 'https://blocked-site.example/',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
      });
      expect(blocked).toMatchObject({
        ok: true,
        normalizedUrl: 'https://blocked-site.example/feed.xml',
        useProxy: true,
        autoEnabledProxy: true,
      });

      // Direct transport error: outer proxied retry succeeds
      requestedUrls.length = 0;
      const netErr = await discoverAndValidateFeedSource({
        url: 'https://net-error.example/',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
      });
      expect(netErr).toMatchObject({
        ok: true,
        normalizedUrl: 'https://net-error.example/',
        useProxy: true,
        autoEnabledProxy: true,
      });

      // Direct 200 HTML bot challenge: outer proxied discovery succeeds
      requestedUrls.length = 0;
      const challenged = await discoverAndValidateFeedSource({
        url: 'https://challenge-site.example/',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
      });
      expect(challenged).toMatchObject({
        ok: true,
        normalizedUrl: 'https://challenge-site.example/feed.xml',
        useProxy: true,
        autoEnabledProxy: true,
      });
    } finally {
      dnsSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
