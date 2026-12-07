import crypto from 'node:crypto';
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

vi.mock('#lib/server/ai/runtime.ts', () => ({
  isAiProcessingConfigured: vi.fn(() => false),
}));
vi.mock('#lib/server/ai/jev.ts', () => ({
  isJevConfigured: vi.fn(() => false),
  isRankingProviderConfigured: vi.fn(() => false),
  isSubqConfigured: vi.fn(() => false),
}));

describe('unified crawl eligibility across status, feed health, retries, and worker upgrades', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-crawl-eligibility-');
  });

  beforeEach(() => {
    testDb.reset();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('counts retryableFailedCount = 3 on /settings/status, queues all 3 via POST /api/feeds/crawl-retry, and upgrades full text for read, saved hidden, and hide_on_open summary articles', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { getFeedHealth } = await import('#lib/server/feed-management.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { POST: crawlRetryPost } =
      await import('../../../routes/api/feeds/crawl-retry/+server.ts');
    const { load: loadStatus } =
      await import('../../../routes/settings/status/+page.server.ts');

    const db = testDb.db;
    const now = 1_800_000_000_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-elig-1', 'https://elig.example/rss', 'Eligibility Feed', 1, 1, ?, ?)`,
    ).run(now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, fetched_at, created_at, updated_at
       ) VALUES (?, 'feed-elig-1', ?, ?, 'Short teaser.', '<p>Short teaser.</p>', 'summary', ?, ?, ?, ?, ?, ?)`,
    );
    insertArticle.run(
      'art-read-summary',
      'https://elig.example/read',
      'Read Summary',
      1,
      0,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-saved-hidden-summary',
      'https://elig.example/saved-hidden',
      'Saved Hidden Summary',
      0,
      1,
      1,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-hide-on-open-summary',
      'https://elig.example/hide-on-open',
      'Hide On Open Summary',
      0,
      0,
      0,
      now,
      now,
      now,
    );

    applyArticleState({
      action: 'open',
      articleIds: ['art-hide-on-open-summary'],
      hideOnOpen: true,
    });

    const insertFailedJob = db.prepare(
      `INSERT INTO jobs (
         id, type, status, payload, result, error_message,
         attempts, max_attempts, completed_at, created_at
       ) VALUES (?, 'article_crawl', 'failed', ?, ?, 'Publisher HTTP 503', 3, 3, ?, ?)`,
    );
    for (const id of [
      'art-read-summary',
      'art-saved-hidden-summary',
      'art-hide-on-open-summary',
    ]) {
      insertFailedJob.run(
        `job-${id}`,
        JSON.stringify({ articleId: id, feedId: 'feed-elig-1' }),
        JSON.stringify({ retryable: true, httpStatus: 503 }),
        now + 1_000,
        now,
      );
    }

    const statusBefore = (await loadStatus({
      locals: { sessionId: 'sess-1' },
    } as never)) as { crawl: { retryableFailedCount: number } };
    expect(statusBefore.crawl.retryableFailedCount).toBe(3);
    expect(getFeedHealth('feed-elig-1', now + 2_000)?.crawlFailureCount).toBe(
      3,
    );

    const retryRes = await crawlRetryPost({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds/crawl-retry', {
        method: 'POST',
      }),
    } as never);
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as {
      retried: number;
      queued: number;
      queuedCount: number;
    };
    expect(retryBody).toMatchObject({
      retried: 3,
      queued: 3,
      queuedCount: 3,
    });

    const statusWhileQueued = (await loadStatus({
      locals: { sessionId: 'sess-1' },
    } as never)) as { crawl: { retryableFailedCount: number } };
    expect(statusWhileQueued.crawl.retryableFailedCount).toBe(0);
    expect(getFeedHealth('feed-elig-1', now + 2_000)).toMatchObject({
      crawlFailureCount: 0,
      crawlPendingCount: 3,
    });

    const pubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => ({
        title: 'Extracted Full Title',
        content: `<article><p>Complete publisher full text recovered for ${url} after transient 503 error.</p></article>`,
        imageUrl: undefined,
      }));

    try {
      await runDueJobs({ now: Date.now() + 60_000, maxJobs: 10 });
    } finally {
      pubSpy.mockRestore();
    }

    const upgradedRows = db
      .prepare(
        `SELECT id, content, body_origin
         FROM articles
         WHERE id IN ('art-read-summary', 'art-saved-hidden-summary', 'art-hide-on-open-summary')
         ORDER BY id`,
      )
      .all() as Array<{ id: string; content: string; body_origin: string }>;
    expect(upgradedRows).toHaveLength(3);
    for (const row of upgradedRows) {
      expect(row.body_origin).toBe('crawled');
      expect(row.content).toContain('Complete publisher full text recovered');
    }

    const statusAfter = (await loadStatus({
      locals: { sessionId: 'sess-1' },
    } as never)) as { crawl: { retryableFailedCount: number } };
    expect(statusAfter.crawl.retryableFailedCount).toBe(0);
    expect(getFeedHealth('feed-elig-1', now + 90_000)).toMatchObject({
      crawlFailureCount: 0,
      crawlPendingCount: 0,
      lastCrawlError: '',
    });
  });

  it('reports 0 retryable failures across status, feed health, and retry helpers for ssrfBlocked, superseded, active, excluded visibility states, saved full/crawled snapshots, and non-backfill crawls on fetch_full_text = 0 feeds', async () => {
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { getFeedHealth } = await import('#lib/server/feed-management.ts');
    const { retryFailedArticleCrawls, retryFailedArticleCrawlsForFeed } =
      await import('#lib/server/feed/job-queue.ts');
    const { load: loadStatus } =
      await import('../../../routes/settings/status/+page.server.ts');

    const db = testDb.db;
    const now = 1_810_000_000_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at)
       VALUES
         ('feed-full-on', 'https://full-on.example/rss', 'Full Text On', 1, 1, 'article', ?, ?),
         ('feed-full-off', 'https://full-off.example/rss', 'Full Text Off With Selector', 1, 0, 'article .entry', ?, ?)`,
    ).run(now, now, now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, rejected, thumbs_down, cleared_at,
         fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'Teaser', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // 1. ssrfBlocked failure
    insertArticle.run(
      'art-ssrf',
      'feed-full-on',
      'https://full-on.example/ssrf',
      'SSRF Blocked',
      '<p>Teaser</p>',
      'summary',
      0,
      0,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    // 2. Superseded by completed job
    insertArticle.run(
      'art-superseded-completed',
      'feed-full-on',
      'https://full-on.example/super-ok',
      'Superseded Completed',
      '<p>Teaser</p>',
      'summary',
      0,
      0,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    // 3. Superseded by older-created queued job (active job hides failure)
    insertArticle.run(
      'art-active-queued',
      'feed-full-on',
      'https://full-on.example/active-q',
      'Active Queued',
      '<p>Teaser</p>',
      'summary',
      0,
      0,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    // 4. Cleared, rejected, thumbs_down, bare hidden, manually hidden, preference_model auto-hidden
    insertArticle.run(
      'art-cleared',
      'feed-full-on',
      'https://full-on.example/cleared',
      'Cleared',
      '<p>Teaser</p>',
      'summary',
      0,
      0,
      1,
      0,
      0,
      now,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-rejected',
      'feed-full-on',
      'https://full-on.example/rejected',
      'Rejected',
      '<p>Teaser</p>',
      'summary',
      0,
      0,
      1,
      1,
      0,
      null,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-thumbs-down',
      'feed-full-on',
      'https://full-on.example/td',
      'Thumbs Down',
      '<p>Teaser</p>',
      'summary',
      0,
      0,
      0,
      0,
      1,
      null,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-bare-hidden',
      'feed-full-on',
      'https://full-on.example/bare-hide',
      'Bare Hidden',
      '<p>Teaser</p>',
      'summary',
      1,
      0,
      1,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-manual-hidden',
      'feed-full-on',
      'https://full-on.example/manual-hide',
      'Manual Hidden',
      '<p>Teaser</p>',
      'summary',
      1,
      0,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    applyArticleState({
      action: 'hide',
      articleIds: ['art-manual-hidden'],
    });

    insertArticle.run(
      'art-model-hidden',
      'feed-full-on',
      'https://full-on.example/model-hide',
      'Model Hidden',
      '<p>Teaser</p>',
      'summary',
      1,
      0,
      1,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, 'art-model-hidden', 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
    ).run(crypto.randomUUID(), now);

    // 5. Saved non-empty full and crawled articles without force
    insertArticle.run(
      'art-saved-full',
      'feed-full-on',
      'https://full-on.example/saved-full',
      'Saved Full',
      '<p>Existing complete inline body text.</p>',
      'full',
      0,
      1,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-saved-crawled',
      'feed-full-on',
      'https://full-on.example/saved-crawled',
      'Saved Crawled',
      '<p>Existing crawled body text.</p>',
      'crawled',
      0,
      1,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );

    // 6. Non-backfill crawl on fetch_full_text = 0 feed (even with css_selector configured)
    insertArticle.run(
      'art-off-non-backfill',
      'feed-full-off',
      'https://full-off.example/non-bf',
      'Non Backfill Off Feed',
      '<p>Teaser</p>',
      'summary',
      0,
      0,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );

    const insertJob = db.prepare(
      `INSERT INTO jobs (
         id, type, status, payload, result, error_message,
         attempts, max_attempts, completed_at, created_at
       ) VALUES (?, 'article_crawl', ?, ?, ?, ?, 2, 2, ?, ?)`,
    );

    insertJob.run(
      'j-ssrf',
      'failed',
      JSON.stringify({ articleId: 'art-ssrf', feedId: 'feed-full-on' }),
      JSON.stringify({ ssrfBlocked: true, retryable: false }),
      'Blocked private IP',
      now + 1_000,
      now,
    );
    insertJob.run(
      'j-super-fail',
      'failed',
      JSON.stringify({
        articleId: 'art-superseded-completed',
        feedId: 'feed-full-on',
      }),
      JSON.stringify({ retryable: true }),
      'Old failure',
      now + 1_000,
      now,
    );
    insertJob.run(
      'j-super-done',
      'completed',
      JSON.stringify({
        articleId: 'art-superseded-completed',
        feedId: 'feed-full-on',
      }),
      JSON.stringify({ status: 'upgraded', upgraded: true }),
      '',
      now + 5_000,
      now + 4_000,
    );
    insertJob.run(
      'j-active-old-fail',
      'failed',
      JSON.stringify({
        articleId: 'art-active-queued',
        feedId: 'feed-full-on',
      }),
      JSON.stringify({ retryable: true }),
      'Prior failure while active exists',
      now + 8_000,
      now + 2_000,
    );
    insertJob.run(
      'j-active-q',
      'queued',
      JSON.stringify({
        articleId: 'art-active-queued',
        feedId: 'feed-full-on',
      }),
      '{}',
      '',
      null,
      now + 1_000,
    );

    for (const id of [
      'art-cleared',
      'art-rejected',
      'art-thumbs-down',
      'art-bare-hidden',
      'art-manual-hidden',
      'art-model-hidden',
      'art-saved-full',
      'art-saved-crawled',
    ]) {
      insertJob.run(
        `j-${id}`,
        'failed',
        JSON.stringify({ articleId: id, feedId: 'feed-full-on' }),
        JSON.stringify({ retryable: true, httpStatus: 502 }),
        'Publisher HTTP 502',
        now + 1_000,
        now,
      );
    }

    insertJob.run(
      'j-off-non-bf',
      'failed',
      JSON.stringify({
        articleId: 'art-off-non-backfill',
        feedId: 'feed-full-off',
        cssSelector: 'article .entry',
      }),
      JSON.stringify({ retryable: true, httpStatus: 503 }),
      'Publisher HTTP 503',
      now + 1_000,
      now,
    );

    const statusData = (await loadStatus({
      locals: { sessionId: 'sess-1' },
    } as never)) as { crawl: { retryableFailedCount: number } };
    expect(statusData.crawl.retryableFailedCount).toBe(0);

    expect(getFeedHealth('feed-full-on', now + 10_000)).toMatchObject({
      crawlFailureCount: 0,
      crawlPendingCount: 1,
      lastCrawlError: '',
    });
    expect(getFeedHealth('feed-full-off', now + 10_000)).toMatchObject({
      crawlFailureCount: 0,
      crawlPendingCount: 0,
      lastCrawlError: '',
    });

    expect(
      retryFailedArticleCrawls({ includePermanent: true, now: now + 10_000 }),
    ).toBe(0);
    expect(
      retryFailedArticleCrawlsForFeed('feed-full-on', { now: now + 10_000 }),
    ).toBe(0);
    expect(
      retryFailedArticleCrawlsForFeed('feed-full-off', { now: now + 10_000 }),
    ).toBe(0);

    // Saved full article WITH payload force: true IS eligible across status, feed health, and retry
    insertArticle.run(
      'art-saved-forced',
      'feed-full-on',
      'https://full-on.example/saved-forced',
      'Saved Forced',
      '<p>Existing saved full body.</p>',
      'full',
      0,
      1,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertJob.run(
      'j-saved-forced',
      'failed',
      JSON.stringify({
        articleId: 'art-saved-forced',
        feedId: 'feed-full-on',
        force: true,
      }),
      JSON.stringify({ permanent: true, retryable: false, httpStatus: 404 }),
      'Publisher HTTP 404',
      now + 1_000,
      now,
    );

    const statusWithForcedPermanent = (await loadStatus({
      locals: { sessionId: 'sess-1' },
    } as never)) as { crawl: { retryableFailedCount: number } };
    expect(statusWithForcedPermanent.crawl.retryableFailedCount).toBe(1);
    expect(getFeedHealth('feed-full-on', now + 10_000)).toMatchObject({
      crawlFailureCount: 1,
      lastCrawlError: 'Publisher HTTP 404',
    });

    // Programmatic caller (includePermanent: false) skips permanent HTTP 404, while manual UI retry includes it
    expect(retryFailedArticleCrawls({ now: now + 10_000 })).toBe(0);
    expect(
      retryFailedArticleCrawls({ includePermanent: true, now: now + 10_000 }),
    ).toBe(1);
  });

  it('tracks forceOverwrite backfill health on fetch_full_text = 0 and 1 feeds, preserves forceOverwrite/force/interactive on global and per-feed retries, upgrades shorter clean HTML, and protects saved snapshots', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getAllFeedHealth, getFeedHealth } =
      await import('#lib/server/feed-management.ts');
    const { enqueueFeedCrawlBackfill, getJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { POST: crawlRetryPost } =
      await import('../../../routes/api/feeds/crawl-retry/+server.ts');
    const { POST: feedRefreshPost } =
      await import('../../../routes/api/feeds/[id]/refresh/+server.ts');
    const { load: loadStatus } =
      await import('../../../routes/settings/status/+page.server.ts');

    const db = testDb.db;
    const now = 1_820_000_000_000;

    db.prepare(
      `INSERT INTO feeds (
         id, url, title, enabled, fetch_full_text, css_selector, remove_selector, created_at, updated_at
       ) VALUES
         ('feed-bf-off', 'https://bf-off.example/rss', 'Backfill Off Feed', 1, 0, 'article', '.promo-noise', ?, ?),
         ('feed-bf-on', 'https://bf-on.example/rss', 'Backfill On Feed', 1, 1, 'article', '.promo-noise', ?, ?)`,
    ).run(now, now, now, now);

    const bloatedInlineHtml = `<article><p>${'Bloated inline promotional boilerplate text. '.repeat(35)}</p></article>`;
    const insertArt = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'Short summary', ?, 'full', 0, 0, 0, ?, ?, ?)`,
    );

    insertArt.run(
      'art-off-1',
      'feed-bf-off',
      'https://bf-off.example/1',
      'Off 1',
      bloatedInlineHtml,
      now,
      now,
      now,
    );
    insertArt.run(
      'art-off-2',
      'feed-bf-off',
      'https://bf-off.example/2',
      'Off 2',
      bloatedInlineHtml,
      now - 1,
      now - 1,
      now - 1,
    );
    insertArt.run(
      'art-off-save-before',
      'feed-bf-off',
      'https://bf-off.example/save-before',
      'Saved Before Retry',
      bloatedInlineHtml,
      now - 2,
      now - 2,
      now - 2,
    );
    insertArt.run(
      'art-on-1',
      'feed-bf-on',
      'https://bf-on.example/1',
      'On 1',
      bloatedInlineHtml,
      now,
      now,
      now,
    );
    insertArt.run(
      'art-on-save-after',
      'feed-bf-on',
      'https://bf-on.example/save-after',
      'Saved After Retry',
      bloatedInlineHtml,
      now - 1,
      now - 1,
      now - 1,
    );

    expect(enqueueFeedCrawlBackfill('feed-bf-off', { now })).toBe(3);
    expect(enqueueFeedCrawlBackfill('feed-bf-on', { now })).toBe(2);

    // Pending forceOverwrite backfills appear in getFeedHealth even when fetch_full_text = 0
    expect(getFeedHealth('feed-bf-off', now)).toMatchObject({
      crawlPendingCount: 3,
      crawlFailureCount: 0,
      lastCrawlError: '',
    });

    // Fail art-off-1, art-off-save-before, art-on-1, and art-on-save-after while keeping art-off-2 queued
    db.prepare(
      `UPDATE jobs
       SET status = 'failed',
           error_message = 'Upstream gateway timeout (HTTP 504)',
           result = '{"retryable":true,"httpStatus":504}',
           completed_at = ?
       WHERE type = 'article_crawl'
         AND json_extract(payload, '$.articleId') IN ('art-off-1', 'art-off-save-before', 'art-on-1', 'art-on-save-after')`,
    ).run(now + 1_000);

    // Reader saves art-off-save-before BEFORE retrying -> protected from forceOverwrite retry and excluded from counts
    db.prepare(
      `UPDATE articles SET saved = 1 WHERE id = 'art-off-save-before'`,
    ).run();

    expect(getFeedHealth('feed-bf-off', now + 2_000)).toMatchObject({
      crawlPendingCount: 1,
      crawlFailureCount: 1,
      lastCrawlError: 'Upstream gateway timeout (HTTP 504)',
    });
    expect(
      getAllFeedHealth(now + 2_000).find((h) => h.feedId === 'feed-bf-off'),
    ).toMatchObject({
      crawlPendingCount: 1,
      crawlFailureCount: 1,
      lastCrawlError: 'Upstream gateway timeout (HTTP 504)',
    });
    expect(getFeedHealth('feed-bf-on', now + 2_000)).toMatchObject({
      crawlPendingCount: 0,
      crawlFailureCount: 2,
      lastCrawlError: 'Upstream gateway timeout (HTTP 504)',
    });

    const statusBeforeRetry = (await loadStatus({
      locals: { sessionId: 'sess-1' },
    } as never)) as { crawl: { retryableFailedCount: number } };
    expect(statusBeforeRetry.crawl.retryableFailedCount).toBe(3);

    // Per-feed retry endpoint on fetch_full_text = 0 feed requeues art-off-1 with forceOverwrite: true
    // (stubbing fetchPublisherArticle to reject only if runDueJobs runs in background before assertion, or inspecting payload immediately)
    const pubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => ({
        title: 'Clean Post',
        content: `<article><p>Concise cleaned article body for ${url}.</p></article>`,
        imageUrl: undefined,
      }));

    try {
      const perFeedRes = await feedRefreshPost({
        params: { id: 'feed-bf-off' },
        locals: { sessionId: 'sess-1' },
        request: new Request('http://localhost/api/feeds/feed-bf-off/refresh', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ retryCrawls: true }),
        }),
      } as never);
      expect(perFeedRes.status).toBe(202);
      const perFeedJson = (await perFeedRes.json()) as {
        queued: boolean;
        retriedCrawls: number;
      };
      expect(perFeedJson).toMatchObject({
        queued: true,
        retriedCrawls: 1,
      });

      const off1JobRow = db
        .prepare(
          `SELECT id FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-off-1'`,
        )
        .get() as { id: string };
      expect(getJob(off1JobRow.id)?.payload).toMatchObject({
        articleId: 'art-off-1',
        feedId: 'feed-bf-off',
        forceOverwrite: true,
      });

      // Global retry endpoint requeues remaining 2 failed forceOverwrite jobs on feed-bf-on with forceOverwrite: true
      const globalRes = await crawlRetryPost({
        locals: { sessionId: 'sess-1' },
        request: new Request('http://localhost/api/feeds/crawl-retry', {
          method: 'POST',
        }),
      } as never);
      expect(globalRes.status).toBe(200);
      const globalJson = (await globalRes.json()) as { retried: number };
      expect(globalJson.retried).toBe(2);

      const on1JobRow = db
        .prepare(
          `SELECT id FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-on-1'`,
        )
        .get() as { id: string };
      const saveAfterJobRow = db
        .prepare(
          `SELECT id FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-on-save-after'`,
        )
        .get() as { id: string };
      expect(getJob(on1JobRow.id)?.payload).toMatchObject({
        articleId: 'art-on-1',
        feedId: 'feed-bf-on',
        forceOverwrite: true,
      });
      expect(getJob(saveAfterJobRow.id)?.payload).toMatchObject({
        articleId: 'art-on-save-after',
        feedId: 'feed-bf-on',
        forceOverwrite: true,
      });
      // Must NOT synthesize force: true on forceOverwrite jobs so saving before execution stays protected
      expect(getJob(saveAfterJobRow.id)?.payload).not.toHaveProperty('force');

      // Reader saves art-on-save-after AFTER retry was queued -> execution skips and preserves saved snapshot
      db.prepare(
        `UPDATE articles SET saved = 1 WHERE id = 'art-on-save-after'`,
      ).run();

      await runDueJobs({ now: Date.now() + 60_000, maxJobs: 10 });
    } finally {
      pubSpy.mockRestore();
    }

    const off1After = db
      .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
      .get('art-off-1') as { content: string; body_origin: string };
    expect(off1After.body_origin).toBe('crawled');
    expect(off1After.content).toContain(
      'Concise cleaned article body for https://bf-off.example/1.',
    );
    expect(off1After.content.length).toBeLessThan(bloatedInlineHtml.length);

    const on1After = db
      .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
      .get('art-on-1') as { content: string; body_origin: string };
    expect(on1After.body_origin).toBe('crawled');
    expect(on1After.content).toContain(
      'Concise cleaned article body for https://bf-on.example/1.',
    );

    // Both saved snapshots remain untouched
    const savedBeforeAfter = db
      .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
      .get('art-off-save-before') as { content: string; body_origin: string };
    expect(savedBeforeAfter).toEqual({
      content: bloatedInlineHtml,
      body_origin: 'full',
    });

    const savedAfterExecution = db
      .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
      .get('art-on-save-after') as { content: string; body_origin: string };
    expect(savedAfterExecution).toEqual({
      content: bloatedInlineHtml,
      body_origin: 'full',
    });
  });

  it('counts and retries failed force and forceOverwrite jobs on crawled articles across status, feed health, and per-feed/global retry endpoints while protecting saved forceOverwrite rows and handling malformed JSON', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getAllFeedHealth, getFeedHealth } =
      await import('#lib/server/feed-management.ts');
    const { getJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { POST: crawlRetryPost } =
      await import('../../../routes/api/feeds/crawl-retry/+server.ts');
    const { POST: feedRefreshPost } =
      await import('../../../routes/api/feeds/[id]/refresh/+server.ts');
    const { load: loadStatus } =
      await import('../../../routes/settings/status/+page.server.ts');

    const db = testDb.db;
    const now = 1_825_000_000_000;

    db.prepare(
      `INSERT INTO feeds (
         id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at
       ) VALUES
         ('feed-reextract-1', 'https://re1.example/rss', 'Re-extract Feed 1', 1, 1, 'article', ?, ?),
         ('feed-reextract-2', 'https://re2.example/rss', 'Re-extract Feed 2', 1, 0, NULL, ?, ?)`,
    ).run(now, now, now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'Summary', '<article><p>Existing crawled body.</p></article>', ?, 0, ?, 0, ?, ?, ?)`,
    );

    // Feed 1: force: true on crawled, forceOverwrite: 1 on crawled, non-forced on crawled (excluded), malformed JSON (ignored safely)
    insertArticle.run(
      'art-crawled-force',
      'feed-reextract-1',
      'https://re1.example/force',
      'Crawled Force',
      'crawled',
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-crawled-force-overwrite-num',
      'feed-reextract-1',
      'https://re1.example/force-overwrite-num',
      'Crawled Force Overwrite Num',
      'crawled',
      0,
      now - 1,
      now - 1,
      now - 1,
    );
    insertArticle.run(
      'art-crawled-non-forced',
      'feed-reextract-1',
      'https://re1.example/non-forced',
      'Crawled Non Forced',
      'crawled',
      0,
      now - 2,
      now - 2,
      now - 2,
    );
    insertArticle.run(
      'art-crawled-saved-force-overwrite',
      'feed-reextract-1',
      'https://re1.example/saved-fo',
      'Crawled Saved Force Overwrite',
      'crawled',
      1,
      now - 3,
      now - 3,
      now - 3,
    );

    // Feed 2 (fetch_full_text = 0): forceOverwrite: true on crawled, force: 1 on saved crawled
    insertArticle.run(
      'art-crawled-force-overwrite',
      'feed-reextract-2',
      'https://re2.example/fo',
      'Crawled Force Overwrite',
      'crawled',
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-crawled-saved-force',
      'feed-reextract-2',
      'https://re2.example/saved-force',
      'Crawled Saved Force',
      'crawled',
      1,
      now - 1,
      now - 1,
      now - 1,
    );

    const insertFailedJob = db.prepare(
      `INSERT INTO jobs (
         id, type, status, payload, result, error_message,
         attempts, max_attempts, completed_at, created_at
       ) VALUES (?, 'article_crawl', 'failed', ?, '{"retryable":true,"httpStatus":503}', 'Publisher HTTP 503', 3, 3, ?, ?)`,
    );

    insertFailedJob.run(
      'job-crawled-force',
      JSON.stringify({
        articleId: 'art-crawled-force',
        feedId: 'feed-reextract-1',
        force: true,
      }),
      now + 1_000,
      now,
    );
    insertFailedJob.run(
      'job-crawled-force-overwrite-num',
      JSON.stringify({
        articleId: 'art-crawled-force-overwrite-num',
        feedId: 'feed-reextract-1',
        forceOverwrite: 1,
      }),
      now + 1_000,
      now,
    );
    insertFailedJob.run(
      'job-crawled-non-forced',
      JSON.stringify({
        articleId: 'art-crawled-non-forced',
        feedId: 'feed-reextract-1',
      }),
      now + 1_000,
      now,
    );
    insertFailedJob.run(
      'job-crawled-saved-force-overwrite',
      JSON.stringify({
        articleId: 'art-crawled-saved-force-overwrite',
        feedId: 'feed-reextract-1',
        forceOverwrite: true,
      }),
      now + 1_000,
      now,
    );
    // Malformed payload row must never cause SQLite json_extract errors
    insertFailedJob.run(
      'job-malformed-payload',
      '{not-valid-json',
      now + 1_000,
      now,
    );

    insertFailedJob.run(
      'job-crawled-force-overwrite',
      JSON.stringify({
        articleId: 'art-crawled-force-overwrite',
        feedId: 'feed-reextract-2',
        forceOverwrite: true,
      }),
      now + 1_000,
      now,
    );
    insertFailedJob.run(
      'job-crawled-saved-force',
      JSON.stringify({
        articleId: 'art-crawled-saved-force',
        feedId: 'feed-reextract-2',
        force: 1,
      }),
      now + 1_000,
      now,
    );

    // Feed health counts failed forced re-extractions (and excludes saved forceOverwrite)
    expect(getFeedHealth('feed-reextract-1', now + 2_000)).toMatchObject({
      crawlFailureCount: 3, // feed health also includes non-forced failed job on feed 1
    });
    expect(getFeedHealth('feed-reextract-2', now + 2_000)).toMatchObject({
      crawlFailureCount: 2,
    });
    expect(
      getAllFeedHealth(now + 2_000).find((h) => h.feedId === 'feed-reextract-2')
        ?.crawlFailureCount,
    ).toBe(2);

    // Status page counts the 4 retryable forced re-extractions (excludes non-forced crawled & saved forceOverwrite)
    const statusBefore = (await loadStatus({
      locals: { sessionId: 'sess-1' },
    } as never)) as { crawl: { retryableFailedCount: number } };
    expect(statusBefore.crawl.retryableFailedCount).toBe(4);

    const pubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => ({
        title: 'Re-extracted Title',
        content: `<article><p>Freshly re-extracted body for ${url}.</p></article>`,
        imageUrl: undefined,
      }));

    try {
      // Per-feed retry on feed-reextract-1 requeues the 2 forced jobs and skips non-forced & saved forceOverwrite
      const perFeedRes = await feedRefreshPost({
        params: { id: 'feed-reextract-1' },
        locals: { sessionId: 'sess-1' },
        request: new Request(
          'http://localhost/api/feeds/feed-reextract-1/refresh',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ retryCrawls: true }),
          },
        ),
      } as never);
      expect(perFeedRes.status).toBe(202);
      expect(await perFeedRes.json()).toMatchObject({
        queued: true,
        retriedCrawls: 2,
      });

      expect(getJob('job-crawled-force')?.payload).toMatchObject({
        articleId: 'art-crawled-force',
        feedId: 'feed-reextract-1',
        force: true,
      });
      expect(getJob('job-crawled-force-overwrite-num')?.payload).toMatchObject({
        articleId: 'art-crawled-force-overwrite-num',
        feedId: 'feed-reextract-1',
        forceOverwrite: true,
      });
      expect(getJob('job-crawled-non-forced')?.status).toBe('failed');
      expect(getJob('job-crawled-saved-force-overwrite')?.status).toBe(
        'failed',
      );

      // Global retry requeues the remaining 2 forced jobs on feed-reextract-2
      const globalRes = await crawlRetryPost({
        locals: { sessionId: 'sess-1' },
        request: new Request('http://localhost/api/feeds/crawl-retry', {
          method: 'POST',
        }),
      } as never);
      expect(globalRes.status).toBe(200);
      expect(await globalRes.json()).toMatchObject({ retried: 2 });

      expect(getJob('job-crawled-force-overwrite')?.payload).toMatchObject({
        articleId: 'art-crawled-force-overwrite',
        feedId: 'feed-reextract-2',
        forceOverwrite: true,
      });
      expect(getJob('job-crawled-saved-force')?.payload).toMatchObject({
        articleId: 'art-crawled-saved-force',
        feedId: 'feed-reextract-2',
        force: true,
        interactive: true,
      });

      const statusAfter = (await loadStatus({
        locals: { sessionId: 'sess-1' },
      } as never)) as { crawl: { retryableFailedCount: number } };
      expect(statusAfter.crawl.retryableFailedCount).toBe(0);

      await runDueJobs({ now: Date.now() + 60_000, maxJobs: 10 });
    } finally {
      pubSpy.mockRestore();
    }

    // All 4 forced re-extractions updated their bodies; non-forced & saved forceOverwrite stayed untouched
    for (const [articleId, expectedUrl] of [
      ['art-crawled-force', 'https://re1.example/force'],
      [
        'art-crawled-force-overwrite-num',
        'https://re1.example/force-overwrite-num',
      ],
      ['art-crawled-force-overwrite', 'https://re2.example/fo'],
      ['art-crawled-saved-force', 'https://re2.example/saved-force'],
    ] as const) {
      const row = db
        .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
        .get(articleId) as { content: string; body_origin: string };
      expect(row.body_origin).toBe('crawled');
      expect(row.content).toContain(
        `Freshly re-extracted body for ${expectedUrl}.`,
      );
    }
    for (const untouchedId of [
      'art-crawled-non-forced',
      'art-crawled-saved-force-overwrite',
    ]) {
      const row = db
        .prepare('SELECT content FROM articles WHERE id = ?')
        .get(untouchedId) as { content: string };
      expect(row.content).toBe(
        '<article><p>Existing crawled body.</p></article>',
      );
    }
  });

  it('normalizes legacy and empty body_origin values for non-forced retries on selectorless and selector-configured feeds', async () => {
    const { getJob, retryFailedArticleCrawls } =
      await import('#lib/server/feed/job-queue.ts');
    const { load: loadStatus } =
      await import('../../../routes/settings/status/+page.server.ts');

    const db = testDb.db;
    const now = 1_830_000_000_000;

    db.prepare(
      `INSERT INTO feeds (
         id, url, title, enabled, fetch_full_text, css_selector, remove_selector, created_at, updated_at
       ) VALUES
         ('feed-legacy-plain', 'https://legacy-plain.example/rss', 'Legacy Plain Feed', 1, 1, NULL, NULL, ?, ?),
         ('feed-legacy-sel', 'https://legacy-sel.example/rss', 'Legacy Selector Feed', 1, 1, 'article.main', NULL, ?, ?)`,
    ).run(now, now, now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin,
         read, saved, hidden, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'Teaser summary', ?, ?, 0, 0, 0, ?, ?, ?)`,
    );
    const insertFailedJob = db.prepare(
      `INSERT INTO jobs (
         id, type, status, payload, result, error_message,
         attempts, max_attempts, completed_at, created_at
       ) VALUES (?, 'article_crawl', 'failed', ?, '{"retryable":true,"httpStatus":502}', 'Publisher HTTP 502', 3, 3, ?, ?)`,
    );

    const selectorlessCases: Array<{
      id: string;
      origin: string;
      content: string;
      shouldRetry: boolean;
    }> = [
      {
        id: 'art-leg-blank',
        origin: '',
        content: '<p>Teaser</p>',
        shouldRetry: true,
      },
      {
        id: 'art-leg-feed-summary',
        origin: 'feed_summary',
        content: '<p>Teaser</p>',
        shouldRetry: true,
      },
      {
        id: 'art-leg-feed-excerpt',
        origin: 'feed_excerpt',
        content: '<p>Teaser</p>',
        shouldRetry: true,
      },
      {
        id: 'art-leg-extracted',
        origin: 'extracted',
        content: '<p>Already extracted body</p>',
        shouldRetry: false,
      },
      {
        id: 'art-leg-feed-empty',
        origin: 'feed',
        content: '<p>   </p>',
        shouldRetry: true,
      },
      {
        id: 'art-leg-feed-full-empty',
        origin: 'feed_full',
        content: '',
        shouldRetry: true,
      },
      {
        id: 'art-leg-full-empty',
        origin: 'full',
        content: '',
        shouldRetry: true,
      },
      {
        id: 'art-leg-feed-nonempty',
        origin: 'feed',
        content: '<p>Full inline article body from feed.</p>',
        shouldRetry: false,
      },
      {
        id: 'art-leg-feed-full-nonempty',
        origin: 'feed_full',
        content: '<p>Full inline article body from feed_full.</p>',
        shouldRetry: false,
      },
      {
        id: 'art-leg-feed-full-media',
        origin: 'feed_full',
        content: '<img src="https://legacy-plain.example/hero.jpg">',
        shouldRetry: false,
      },
    ];

    for (const [idx, c] of selectorlessCases.entries()) {
      insertArticle.run(
        c.id,
        'feed-legacy-plain',
        `https://legacy-plain.example/${c.id}`,
        c.id,
        c.content,
        c.origin,
        now - idx,
        now - idx,
        now - idx,
      );
      insertFailedJob.run(
        `job-${c.id}`,
        JSON.stringify({ articleId: c.id, feedId: 'feed-legacy-plain' }),
        now + 1_000,
        now,
      );
    }

    // Selector-configured feed: non-empty 'feed' and 'feed_full' ARE retryable, while legacy 'extracted' stays excluded
    insertArticle.run(
      'art-sel-feed-full',
      'feed-legacy-sel',
      'https://legacy-sel.example/feed-full',
      'Sel Feed Full',
      '<p>Full inline body needing selector cleanup.</p>',
      'feed_full',
      now,
      now,
      now,
    );
    insertFailedJob.run(
      'job-art-sel-feed-full',
      JSON.stringify({
        articleId: 'art-sel-feed-full',
        feedId: 'feed-legacy-sel',
      }),
      now + 1_000,
      now,
    );
    insertArticle.run(
      'art-sel-extracted',
      'feed-legacy-sel',
      'https://legacy-sel.example/extracted',
      'Sel Extracted',
      '<p>Already extracted body.</p>',
      'extracted',
      now - 1,
      now - 1,
      now - 1,
    );
    insertFailedJob.run(
      'job-art-sel-extracted',
      JSON.stringify({
        articleId: 'art-sel-extracted',
        feedId: 'feed-legacy-sel',
      }),
      now + 1_000,
      now,
    );

    const expectedPlainRetries = selectorlessCases.filter((c) => c.shouldRetry);
    const statusBefore = (await loadStatus({
      locals: { sessionId: 'sess-1' },
    } as never)) as { crawl: { retryableFailedCount: number } };
    expect(statusBefore.crawl.retryableFailedCount).toBe(
      expectedPlainRetries.length + 1,
    );

    // Per-feed retry on selectorless feed
    expect(
      retryFailedArticleCrawls({
        feedId: 'feed-legacy-plain',
        now: now + 2_000,
      }),
    ).toBe(expectedPlainRetries.length);

    for (const c of selectorlessCases) {
      expect(getJob(`job-${c.id}`)?.status).toBe(
        c.shouldRetry ? 'queued' : 'failed',
      );
    }

    // Global retry picks up only art-sel-feed-full and leaves art-sel-extracted failed
    expect(retryFailedArticleCrawls({ now: now + 2_000 })).toBe(1);
    expect(getJob('job-art-sel-feed-full')?.status).toBe('queued');
    expect(getJob('job-art-sel-extracted')?.status).toBe('failed');
  });

  it('uses existing partial and expression indexes in EXPLAIN QUERY PLAN without table scans on jobs or user_interactions subqueries', async () => {
    const { sqlCrawlJobArticleIdExpr, sqlRetryableFailedCrawlWhereClause } =
      await import('#lib/server/feed/crawl-eligibility.ts');

    const db = testDb.db;
    const planRows = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT COUNT(DISTINCT a.id) AS count
         FROM jobs j
         JOIN articles a ON a.id = ${sqlCrawlJobArticleIdExpr('j')}
         JOIN feeds f ON f.id = a.feed_id
         WHERE ${sqlRetryableFailedCrawlWhereClause({
           jobAlias: 'j',
           articleAlias: 'a',
           feedAlias: 'f',
           includePermanent: true,
         })}`,
      )
      .all('article_crawl') as Array<{ detail: string }>;

    const details = planRows.map((row) => row.detail).join('\n');
    expect(details).toContain('idx_jobs_article_lookup');
    expect(details).toMatch(
      /SEARCH crawl_active USING COVERING INDEX idx_jobs_(?:active_)?article_lookup/,
    );
    expect(details).toContain('idx_user_interactions_visibility_manual');
    expect(details).toContain('idx_user_interactions_visibility_active');
    expect(details).not.toContain('SCAN user_interactions');
  });
});
