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

vi.mock('$app/env', () => ({
  building: true,
  dev: true,
}));

vi.mock('#lib/server/network.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/network.ts')>();
  return {
    ...actual,
    fetchSafe: vi.fn(),
  };
});

vi.mock('#lib/server/proxy.ts', () => ({
  getConfiguredProxyBaseUrl: () => undefined,
}));

vi.mock('#lib/server/poller.ts', () => ({
  scheduleNextPoll: vi.fn(),
  wakePoller: vi.fn(),
}));

vi.mock('#lib/server/realtime.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/realtime.ts')>();
  return {
    ...actual,
    broadcast: vi.fn(),
  };
});

vi.mock('#lib/server/webhooks.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/webhooks.ts')>();
  return {
    ...actual,
    dispatchWebhookEvent: vi.fn(),
  };
});

import type { FeedPreviewResponse } from '#lib/feed-preview.ts';
import {
  clearFeedPreviewCache,
  getCachedFeedPreview,
} from '#lib/server/feed-preview.ts';
import {
  buildFeedAuthCacheFingerprint,
  resolvePlainFeedOutboundHeaders,
} from '#lib/server/feed-auth.ts';
import {
  ingestFeed,
  MAX_CONSECUTIVE_POLL_ERRORS,
} from '#lib/server/feed/ingester.ts';
import { fetchSafe } from '#lib/server/network.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { buildWebScrapeCacheFingerprint } from '#lib/server/sources/web-scrape.ts';
import { POST as createFeedPost } from './+server';
import { PATCH as patchFeed } from './[id]/+server';
import { POST as previewFeedPost } from './preview/+server';

const INITIAL_HTML = `<!doctype html>
<html>
  <head>
    <title>Vendor Releases</title>
    <meta name="description" content="Official release notes" />
    <link rel="icon" href="/favicon.ico" />
  </head>
  <body>
    <div class="entry">
      <h2><a href="/releases/1">Version 1.0</a></h2>
      <p class="desc">Initial launch.</p>
      <time datetime="2026-06-01T10:00:00Z">June 1, 2026</time>
    </div>
    <div class="entry">
      <h2><a href="/releases/2">Version 2.0</a></h2>
      <p class="desc">Second release.</p>
      <time datetime="2026-06-10T10:00:00Z">June 10, 2026</time>
    </div>
  </body>
</html>`;

const UPDATED_HTML = `<!doctype html>
<html>
  <head>
    <title>Vendor Releases</title>
  </head>
  <body>
    <div class="entry">
      <h2><a href="/releases/2">Version 2.0</a></h2>
      <p class="desc">Second release.</p>
      <time datetime="2026-06-10T10:00:00Z">June 10, 2026</time>
    </div>
    <div class="entry">
      <h2><a href="/releases/3">Version 3.0</a></h2>
      <p class="desc">Third release with new features.</p>
      <time datetime="2026-06-20T10:00:00Z">June 20, 2026</time>
    </div>
  </body>
</html>`;

const REDESIGNED_HTML = `<!doctype html>
<html>
  <head>
    <title>Vendor Releases</title>
  </head>
  <body>
    <section class="release-card">
      <h3><a href="/releases/4">Version 4.0</a></h3>
      <span class="blurb">Redesigned markup.</span>
    </section>
  </body>
</html>`;

function jsonRequest(url: string, method: string, body: unknown): Request {
  return new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('web_scrape feed end-to-end API and ingestion', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-web-scrape-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    clearFeedPreviewCache();
    vi.mocked(fetchSafe).mockReset();
    vi.mocked(wakePoller).mockReset();
    const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
    vi.mocked(dispatchWebhookEvent).mockReset().mockResolvedValue({
      queued: 0,
      failed: 0,
      deliveryIds: [],
      errors: [],
    });
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('previews, creates, polls (dedupe + 304 + full-text crawl), and updates web_scrape feeds', async () => {
    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(INITIAL_HTML, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          etag: '"etag-1"',
        },
      }),
      finalUrl: 'https://vendor.example/releases',
      permanentRedirect: false,
    });

    // 1. Preview web_scrape feed
    const previewRes = await previewFeedPost({
      request: jsonRequest('http://localhost/api/feeds/preview', 'POST', {
        url: 'https://vendor.example/releases',
        source_type: 'web_scrape',
        item_selector: '.entry',
        title_selector: 'h2',
        link_selector: 'h2 a',
        summary_selector: '.desc',
        date_selector: 'time',
      }),
      locals: { sessionId: 'test-session' },
    } as never);

    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as FeedPreviewResponse;
    expect(previewBody.sourceType).toBe('web_scrape');
    expect(previewBody.candidates).toHaveLength(1);
    expect(previewBody.candidates[0]).toMatchObject({
      url: 'https://vendor.example/releases',
      title: 'Vendor Releases',
      format: 'web_scrape',
      totalItems: 2,
      matchedCount: 2,
    });
    expect(previewBody.candidates[0].sampleItems).toHaveLength(2);
    expect(fetchSafe).toHaveBeenCalledTimes(1);

    // 2. Confirm subscription via POST /api/feeds (reuses preview cache!)
    const createRes = await createFeedPost({
      request: jsonRequest('http://localhost/api/feeds', 'POST', {
        url: 'https://vendor.example/releases',
        source_type: 'web_scrape',
        item_selector: '.entry',
        title_selector: 'h2',
        link_selector: 'h2 a',
        summary_selector: '.desc',
        date_selector: 'time',
        fetch_full_text: true,
        discover: false,
      }),
      locals: { sessionId: 'test-session' },
    } as never);

    expect(createRes.status).toBe(201);
    // Reused cached preview stream without an extra network fetch
    expect(fetchSafe).toHaveBeenCalledTimes(1);
    const created = (await createRes.json()) as {
      feed: {
        id: string;
        source_type: string;
        source_metadata: string;
        fetch_full_text: number;
      };
    };
    expect(created.feed.source_type).toBe('web_scrape');
    expect(created.feed.fetch_full_text).toBe(1);
    expect(JSON.parse(created.feed.source_metadata)).toEqual({
      item_selector: '.entry',
      title_selector: 'h2',
      link_selector: 'h2 a',
      summary_selector: '.desc',
      date_selector: 'time',
    });

    const feedId = created.feed.id;
    const initialArticles = testDb.db
      .prepare('SELECT url, title FROM articles WHERE feed_id = ? ORDER BY url')
      .all(feedId) as Array<{ url: string; title: string }>;
    expect(initialArticles).toEqual([
      { url: 'https://vendor.example/releases/1', title: 'Version 1.0' },
      { url: 'https://vendor.example/releases/2', title: 'Version 2.0' },
    ]);

    // 3. Scheduled poll with 304 Not Modified
    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(null, { status: 304 }),
      finalUrl: 'https://vendor.example/releases',
      permanentRedirect: false,
    });
    const notModResult = await ingestFeed({ feedId });
    expect(notModResult.error).toBeUndefined();
    expect(notModResult).toMatchObject({
      success: true,
      notModified: true,
      articlesNew: 0,
    });

    // 4. Scheduled poll with 1 existing item + 1 new item (dedupes existing, enqueues full-text crawl for new)
    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(UPDATED_HTML, {
        status: 200,
        headers: {
          'content-type': 'text/html',
          etag: '"etag-2"',
        },
      }),
      finalUrl: 'https://vendor.example/releases',
      permanentRedirect: false,
    });
    const pollResult = await ingestFeed({ feedId });
    expect(pollResult.success).toBe(true);
    expect(pollResult.articlesFound).toBe(2);
    expect(pollResult.articlesNew).toBe(1);

    const crawlJobs = testDb.db
      .prepare(
        "SELECT COUNT(*) as count FROM jobs WHERE type = 'article_crawl'",
      )
      .get() as { count: number };
    expect(crawlJobs.count).toBeGreaterThanOrEqual(1);

    // 5. Site redesign breaks old selectors -> poll records error
    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(REDESIGNED_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
      finalUrl: 'https://vendor.example/releases',
      permanentRedirect: false,
    });
    const failedPoll = await ingestFeed({ feedId });
    expect(failedPoll.success).toBe(false);
    const erroredFeed = testDb.db
      .prepare('SELECT error_count, last_error FROM feeds WHERE id = ?')
      .get(feedId) as { error_count: number; last_error: string };
    expect(erroredFeed.error_count).toBe(1);
    expect(erroredFeed.last_error).toContain('item_selector');

    // 6. PATCH /api/feeds/[id] rejects invalid selector with HTTP 400
    const invalidPatchRes = await patchFeed({
      params: { id: feedId },
      request: jsonRequest(`http://localhost/api/feeds/${feedId}`, 'PATCH', {
        item_selector: 'section[broken',
      }),
      locals: { sessionId: 'test-session' },
    } as never);
    expect(invalidPatchRes.status).toBe(400);
    const invalidPatchBody = (await invalidPatchRes.json()) as {
      error: string;
      field: string;
    };
    expect(invalidPatchBody.field).toBe('item_selector');

    // 7. PATCH /api/feeds/[id] updates selectors in source_metadata and clears etag
    const validPatchRes = await patchFeed({
      params: { id: feedId },
      request: jsonRequest(`http://localhost/api/feeds/${feedId}`, 'PATCH', {
        item_selector: 'section.release-card',
        title_selector: 'h3',
        link_selector: 'h3 a',
        summary_selector: '.blurb',
        date_selector: '',
      }),
      locals: { sessionId: 'test-session' },
    } as never);
    expect(validPatchRes.status).toBe(200);
    const patchedFeed = testDb.db
      .prepare('SELECT source_metadata, etag FROM feeds WHERE id = ?')
      .get(feedId) as { source_metadata: string; etag: string | null };
    expect(JSON.parse(patchedFeed.source_metadata)).toEqual({
      item_selector: 'section.release-card',
      title_selector: 'h3',
      link_selector: 'h3 a',
      summary_selector: '.blurb',
    });
    expect(patchedFeed.etag).toBeNull();

    // 8. Next poll succeeds with updated selectors and clears stale error_count / last_error
    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(REDESIGNED_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
      finalUrl: 'https://vendor.example/releases',
      permanentRedirect: false,
    });
    const recoveredPoll = await ingestFeed({ feedId });
    expect(recoveredPoll.success).toBe(true);
    expect(recoveredPoll.articlesNew).toBe(1);

    const recoveredFeed = testDb.db
      .prepare(
        'SELECT error_count, last_error, last_fetch_status FROM feeds WHERE id = ?',
      )
      .get(feedId) as {
      error_count: number;
      last_error: string | null;
      last_fetch_status: string;
    };
    expect(recoveredFeed.error_count).toBe(0);
    expect(recoveredFeed.last_error).toBe('');
    expect(recoveredFeed.last_fetch_status).toBe('success');
  });

  it('returns HTTP 400 with field-level errors on invalid CSS selector or private/non-HTTP URL', async () => {
    const badSelectorRes = await previewFeedPost({
      request: jsonRequest('http://localhost/api/feeds/preview', 'POST', {
        url: 'https://vendor.example/releases',
        source_type: 'web_scrape',
        item_selector: 'div[unclosed',
        title_selector: 'h2',
        link_selector: 'a',
      }),
      locals: { sessionId: 'test-session' },
    } as never);
    expect(badSelectorRes.status).toBe(400);
    const badSelectorBody = (await badSelectorRes.json()) as {
      error: string;
      field: string;
    };
    expect(badSelectorBody.field).toBe('item_selector');

    const privateUrlRes = await previewFeedPost({
      request: jsonRequest('http://localhost/api/feeds/preview', 'POST', {
        url: 'http://127.0.0.1/admin',
        source_type: 'web_scrape',
        item_selector: 'article',
        title_selector: 'h2',
        link_selector: 'a',
      }),
      locals: { sessionId: 'test-session' },
    } as never);
    expect(privateUrlRes.status).toBe(400);
    const privateUrlBody = (await privateUrlRes.json()) as {
      error: string;
      field: string;
    };
    expect(privateUrlBody.field).toBe('url');

    const nonHttpRes = await previewFeedPost({
      request: jsonRequest('http://localhost/api/feeds/preview', 'POST', {
        url: 'file:///etc/passwd',
        source_type: 'web_scrape',
        item_selector: 'article',
        title_selector: 'h2',
        link_selector: 'a',
      }),
      locals: { sessionId: 'test-session' },
    } as never);
    expect(nonHttpRes.status).toBe(400);
    const nonHttpBody = (await nonHttpRes.json()) as {
      error: string;
      field: string;
    };
    expect(nonHttpBody.field).toBe('url');
  });

  it('recovers an error_limit-suspended web_scrape feed on selector edit, supersedes retry jobs, enqueues a forced fetch, and wakes the poller', async () => {
    const now = Date.now();
    const feedId = 'scrape-error-limit-feed';
    testDb.db
      .prepare(
        `INSERT INTO feeds (
          id, url, title, source_type, source_metadata, enabled,
          error_count, last_error, poll_suspended_reason, last_http_status, last_fetch_status,
          etag, last_modified_header, created_at, updated_at
        ) VALUES (?, ?, ?, 'web_scrape', ?, 1, ?, ?, 'error_limit', 200, 'error', '"old-etag"', 'Wed, 21 Oct 2015 07:28:00 GMT', ?, ?)`,
      )
      .run(
        feedId,
        'https://vendor.example/releases',
        'Vendor Releases',
        JSON.stringify({
          item_selector: '.entry',
          title_selector: 'h2',
          link_selector: 'h2 a',
        }),
        MAX_CONSECUTIVE_POLL_ERRORS,
        'No elements matched item_selector ".entry"',
        now,
        now,
      );

    testDb.db
      .prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('queued-retry', 'feed_fetch', 'queued', ?, '{}', 'previous failure', 2, 4, ?, ?),
                ('failed-backoff', 'feed_fetch', 'failed', ?, ?, 'previous failure', 3, 4, NULL, ?)`,
      )
      .run(
        JSON.stringify({ feedId }),
        now + 120_000,
        now,
        JSON.stringify({ feedId }),
        JSON.stringify({ retryAt: now + 300_000 }),
        now,
      );

    const patchRes = await patchFeed({
      params: { id: feedId },
      request: jsonRequest(`http://localhost/api/feeds/${feedId}`, 'PATCH', {
        item_selector: 'section.release-card',
        title_selector: 'h3',
        link_selector: 'h3 a',
      }),
      locals: { sessionId: 'test-session' },
    } as never);

    expect(patchRes.status).toBe(200);

    const updatedFeed = testDb.db
      .prepare(
        `SELECT source_metadata, poll_suspended_reason, error_count, last_error,
                last_http_status, last_fetch_status, etag, last_modified_header
         FROM feeds WHERE id = ?`,
      )
      .get(feedId) as {
      source_metadata: string;
      poll_suspended_reason: string | null;
      error_count: number;
      last_error: string | null;
      last_http_status: number | null;
      last_fetch_status: string;
      etag: string | null;
      last_modified_header: string | null;
    };

    expect(JSON.parse(updatedFeed.source_metadata)).toEqual({
      item_selector: 'section.release-card',
      title_selector: 'h3',
      link_selector: 'h3 a',
    });
    expect(updatedFeed.poll_suspended_reason).toBeNull();
    expect(updatedFeed.error_count).toBe(0);
    expect(updatedFeed.last_error).toBeNull();
    expect(updatedFeed.last_http_status).toBeNull();
    expect(updatedFeed.last_fetch_status).toBe('never');
    expect(updatedFeed.etag).toBeNull();
    expect(updatedFeed.last_modified_header).toBeNull();

    const supersededQueued = testDb.db
      .prepare('SELECT status, result FROM jobs WHERE id = ?')
      .get('queued-retry') as { status: string; result: string };
    expect(supersededQueued.status).toBe('completed');
    expect(JSON.parse(supersededQueued.result)).toMatchObject({
      skipped: true,
      reason: 'superseded',
    });

    const supersededBackoff = testDb.db
      .prepare('SELECT status, result FROM jobs WHERE id = ?')
      .get('failed-backoff') as { status: string; result: string };
    expect(supersededBackoff.status).toBe('failed');
    expect(JSON.parse(supersededBackoff.result)).toMatchObject({
      reason: 'superseded',
    });

    const forcedJobs = testDb.db
      .prepare(
        `SELECT id, status, payload, attempts FROM jobs
         WHERE type = 'feed_fetch' AND status = 'queued'`,
      )
      .all() as Array<{
      id: string;
      status: string;
      payload: string;
      attempts: number;
    }>;
    expect(forcedJobs).toHaveLength(1);
    expect(JSON.parse(forcedJobs[0].payload)).toEqual({
      feedId,
      force: true,
      supersedeProcessing: true,
    });
    expect(forcedJobs[0].attempts).toBe(0);

    expect(wakePoller).toHaveBeenCalledTimes(1);
  });

  it('cancels active fetch logs and supersedes in-flight forced fetches on web_scrape selector edits so stale 304 does not restore cleared cache headers', async () => {
    const { enqueueFeedFetch, getJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const now = Date.now();
    const feedId = 'scrape-inflight-304-feed';
    testDb.db
      .prepare(
        `INSERT INTO feeds (
          id, url, title, icon_url, source_type, source_metadata, enabled,
          etag, last_modified_header, created_at, updated_at
        ) VALUES (?, ?, ?, 'https://vendor.example/favicon.ico', 'web_scrape', ?, 1, '"old-etag"', 'Wed, 21 Oct 2015 07:28:00 GMT', ?, ?)`,
      )
      .run(
        feedId,
        'https://vendor.example/releases',
        'Vendor Releases',
        JSON.stringify({
          item_selector: '.entry',
          title_selector: 'h2',
          link_selector: 'h2 a',
        }),
        now,
        now,
      );

    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });

    vi.mocked(fetchSafe)
      .mockImplementationOnce(async () => {
        enteredResolve();
        await inFlightGate;
        return {
          response: new Response(null, {
            status: 304,
            headers: {
              etag: '"old-etag"',
              'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
            },
          }),
          finalUrl: 'https://vendor.example/releases',
          permanentRedirect: false,
        };
      })
      .mockImplementation(async () => ({
        response: new Response(REDESIGNED_HTML, {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            etag: '"new-etag"',
          },
        }),
        finalUrl: 'https://vendor.example/releases',
        permanentRedirect: false,
      }));

    const activeJob = enqueueFeedFetch(feedId, { force: true, now });
    const inFlightRun = runDueJobs({ now, maxJobs: 1 });
    await entered;

    try {
      const activeLogsBefore = testDb.db
        .prepare(
          "SELECT status FROM feed_fetch_logs WHERE feed_id = ? AND status = 'fetching'",
        )
        .all(feedId);
      expect(activeLogsBefore).toHaveLength(1);

      const patchRes = await patchFeed({
        params: { id: feedId },
        request: jsonRequest(`http://localhost/api/feeds/${feedId}`, 'PATCH', {
          item_selector: 'section.release-card',
          title_selector: 'h3',
          link_selector: 'h3 a',
        }),
        locals: { sessionId: 'test-session' },
      } as never);
      expect(patchRes.status).toBe(200);

      // Active fetch log was canceled and cache headers were cleared
      const activeLogsAfter = testDb.db
        .prepare(
          "SELECT status FROM feed_fetch_logs WHERE feed_id = ? AND status = 'fetching'",
        )
        .all(feedId);
      expect(activeLogsAfter).toHaveLength(0);

      const queuedFollowUp = testDb.db
        .prepare(
          "SELECT id, payload FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = ?",
        )
        .all(feedId) as Array<{ id: string; payload: string }>;
      expect(queuedFollowUp).toHaveLength(1);
      expect(JSON.parse(queuedFollowUp[0].payload)).toEqual({
        feedId,
        force: true,
        supersedeProcessing: true,
      });
    } finally {
      releaseInFlight();
    }

    await inFlightRun;

    // Stale 304 must not restore cleared etag or last_modified_header
    const feedAfterStale304 = testDb.db
      .prepare('SELECT etag, last_modified_header FROM feeds WHERE id = ?')
      .get(feedId) as {
      etag: string | null;
      last_modified_header: string | null;
    };
    expect(feedAfterStale304).toEqual({
      etag: null,
      last_modified_header: null,
    });
    expect(getJob(activeJob.id)?.status).toBe('completed');

    // Follow-up recovery fetch runs and ingests items with new selectors
    await runDueJobs({ now: Date.now(), maxJobs: 1 });
    const feedAfterRecovery = testDb.db
      .prepare(
        'SELECT etag, last_fetch_status, last_error FROM feeds WHERE id = ?',
      )
      .get(feedId) as {
      etag: string | null;
      last_fetch_status: string;
      last_error: string | null;
    };
    expect(feedAfterRecovery).toEqual({
      etag: '"new-etag"',
      last_fetch_status: 'success',
      last_error: '',
    });
  });

  it('preserves gone_410, redirect, credentials_unreadable, and disabled states on selector edits without scheduling fetches', async () => {
    const cases: Array<{
      id: string;
      enabled: number;
      pollSuspendedReason: string;
      lastHttpStatus: number | null;
      authPassword?: string;
    }> = [
      {
        id: 'scrape-gone-410',
        enabled: 1,
        pollSuspendedReason: 'gone_410',
        lastHttpStatus: 410,
      },
      {
        id: 'scrape-auth-redirect',
        enabled: 1,
        pollSuspendedReason: 'auth_redirect',
        lastHttpStatus: 302,
      },
      {
        id: 'scrape-duplicate-redirect',
        enabled: 1,
        pollSuspendedReason: 'duplicate_redirect',
        lastHttpStatus: 301,
      },
      {
        id: 'scrape-unreadable-creds',
        enabled: 1,
        pollSuspendedReason: 'credentials_unreadable',
        lastHttpStatus: 401,
        authPassword: 'v1:bad:ciphertext',
      },
      {
        id: 'scrape-disabled-error-limit',
        enabled: 0,
        pollSuspendedReason: 'error_limit',
        lastHttpStatus: 200,
      },
    ];

    for (const testCase of cases) {
      testDb.reset();
      vi.mocked(wakePoller).mockReset();

      const now = Date.now();
      testDb.db
        .prepare(
          `INSERT INTO feeds (
            id, url, title, source_type, source_metadata, enabled,
            error_count, last_error, poll_suspended_reason, last_http_status, last_fetch_status,
            auth_password, created_at, updated_at
          ) VALUES (?, ?, ?, 'web_scrape', ?, ?, ?, ?, ?, ?, 'error', ?, ?, ?)`,
        )
        .run(
          testCase.id,
          `https://vendor.example/${testCase.id}`,
          'Vendor Releases',
          JSON.stringify({
            item_selector: '.entry',
            title_selector: 'h2',
            link_selector: 'h2 a',
          }),
          testCase.enabled,
          MAX_CONSECUTIVE_POLL_ERRORS,
          `Suspended: ${testCase.pollSuspendedReason}`,
          testCase.pollSuspendedReason,
          testCase.lastHttpStatus,
          testCase.authPassword ?? '',
          now,
          now,
        );

      testDb.db
        .prepare(
          `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
           VALUES ('existing-queued', 'feed_fetch', 'queued', ?, '{}', 'retry', 1, 4, ?, ?),
                  ('existing-backoff', 'feed_fetch', 'failed', ?, ?, 'retry', 2, 4, NULL, ?)`,
        )
        .run(
          JSON.stringify({ feedId: testCase.id }),
          now + 120_000,
          now,
          JSON.stringify({ feedId: testCase.id }),
          JSON.stringify({ retryAt: now + 300_000 }),
          now,
        );

      const patchRes = await patchFeed({
        params: { id: testCase.id },
        request: jsonRequest(
          `http://localhost/api/feeds/${testCase.id}`,
          'PATCH',
          {
            item_selector: 'section.release-card',
          },
        ),
        locals: { sessionId: 'test-session' },
      } as never);

      expect(patchRes.status).toBe(200);

      const feedRow = testDb.db
        .prepare(
          `SELECT source_metadata, poll_suspended_reason, error_count, last_error,
                  last_http_status, last_fetch_status
           FROM feeds WHERE id = ?`,
        )
        .get(testCase.id) as {
        source_metadata: string;
        poll_suspended_reason: string | null;
        error_count: number;
        last_error: string | null;
        last_http_status: number | null;
        last_fetch_status: string;
      };

      expect(JSON.parse(feedRow.source_metadata).item_selector).toBe(
        'section.release-card',
      );
      expect(feedRow.poll_suspended_reason).toBe(testCase.pollSuspendedReason);
      expect(feedRow.error_count).toBe(MAX_CONSECUTIVE_POLL_ERRORS);
      expect(feedRow.last_error).toBe(
        `Suspended: ${testCase.pollSuspendedReason}`,
      );
      expect(feedRow.last_http_status).toBe(testCase.lastHttpStatus);
      expect(feedRow.last_fetch_status).toBe('error');

      const queuedJobs = testDb.db
        .prepare(
          `SELECT id, status, payload, result FROM jobs WHERE type = 'feed_fetch' ORDER BY id`,
        )
        .all() as Array<{
        id: string;
        status: string;
        payload: string;
        result: string;
      }>;
      expect(queuedJobs).toEqual([
        {
          id: 'existing-backoff',
          status: 'failed',
          payload: JSON.stringify({ feedId: testCase.id }),
          result: JSON.stringify({ retryAt: now + 300_000 }),
        },
        {
          id: 'existing-queued',
          status: 'queued',
          payload: JSON.stringify({ feedId: testCase.id }),
          result: '{}',
        },
      ]);

      expect(wakePoller).not.toHaveBeenCalled();
    }
  });

  it('preserves the requested URL on temporary redirects across preview, create, and patch', async () => {
    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(INITIAL_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
      finalUrl: 'https://mirror.vendor.example/releases',
      permanentRedirect: false,
    });

    const previewRes = await previewFeedPost({
      request: jsonRequest('http://localhost/api/feeds/preview', 'POST', {
        url: 'https://vendor.example/releases',
        source_type: 'web_scrape',
        item_selector: '.entry',
        title_selector: 'h2',
        link_selector: 'h2 a',
      }),
      locals: { sessionId: 'test-session' },
    } as never);

    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as FeedPreviewResponse;
    expect(previewBody.candidates[0].url).toBe(
      'https://vendor.example/releases',
    );
    expect(previewBody.candidates[0].sampleItems[0].url).toBe(
      'https://mirror.vendor.example/releases/1',
    );

    const createRes = await createFeedPost({
      request: jsonRequest('http://localhost/api/feeds', 'POST', {
        url: 'https://vendor.example/releases',
        source_type: 'web_scrape',
        item_selector: '.entry',
        title_selector: 'h2',
        link_selector: 'h2 a',
        discover: false,
      }),
      locals: { sessionId: 'test-session' },
    } as never);

    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      feed: { id: string; url: string };
    };
    expect(created.feed.url).toBe('https://vendor.example/releases');

    const storedAfterCreate = testDb.db
      .prepare('SELECT url FROM feeds WHERE id = ?')
      .get(created.feed.id) as { url: string };
    expect(storedAfterCreate.url).toBe('https://vendor.example/releases');

    const articlesAfterCreate = testDb.db
      .prepare('SELECT url FROM articles WHERE feed_id = ? ORDER BY url')
      .all(created.feed.id) as Array<{ url: string }>;
    expect(articlesAfterCreate).toEqual([
      { url: 'https://mirror.vendor.example/releases/1' },
      { url: 'https://mirror.vendor.example/releases/2' },
    ]);

    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(UPDATED_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
      finalUrl: 'https://temp.vendor.example/v2-releases',
      permanentRedirect: false,
    });

    const patchRes = await patchFeed({
      params: { id: created.feed.id },
      request: jsonRequest(
        `http://localhost/api/feeds/${created.feed.id}`,
        'PATCH',
        {
          url: 'https://vendor.example/v2-releases',
          discover: false,
        },
      ),
      locals: { sessionId: 'test-session' },
    } as never);

    expect(patchRes.status).toBe(200);
    const storedAfterPatch = testDb.db
      .prepare('SELECT url FROM feeds WHERE id = ?')
      .get(created.feed.id) as { url: string };
    expect(storedAfterPatch.url).toBe('https://vendor.example/v2-releases');
  });

  it('adopts finalUrl on permanent redirects across preview, create, and patch', async () => {
    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(INITIAL_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
      finalUrl: 'https://new.vendor.example/releases',
      permanentRedirect: true,
      permanentRedirectUrl: 'https://new.vendor.example/releases',
    });

    const previewRes = await previewFeedPost({
      request: jsonRequest('http://localhost/api/feeds/preview', 'POST', {
        url: 'https://old.vendor.example/releases',
        source_type: 'web_scrape',
        item_selector: '.entry',
        title_selector: 'h2',
        link_selector: 'h2 a',
      }),
      locals: { sessionId: 'test-session' },
    } as never);

    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as FeedPreviewResponse;
    expect(previewBody.candidates[0].url).toBe(
      'https://new.vendor.example/releases',
    );

    const createRes = await createFeedPost({
      request: jsonRequest('http://localhost/api/feeds', 'POST', {
        url: 'https://old.vendor.example/releases',
        source_type: 'web_scrape',
        item_selector: '.entry',
        title_selector: 'h2',
        link_selector: 'h2 a',
        discover: false,
      }),
      locals: { sessionId: 'test-session' },
    } as never);

    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      feed: { id: string; url: string };
    };
    expect(created.feed.url).toBe('https://new.vendor.example/releases');

    const storedAfterCreate = testDb.db
      .prepare('SELECT url FROM feeds WHERE id = ?')
      .get(created.feed.id) as { url: string };
    expect(storedAfterCreate.url).toBe('https://new.vendor.example/releases');

    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(UPDATED_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
      finalUrl: 'https://canonical.vendor.example/changelog',
      permanentRedirect: true,
      permanentRedirectUrl: 'https://canonical.vendor.example/changelog',
    });

    const patchRes = await patchFeed({
      params: { id: created.feed.id },
      request: jsonRequest(
        `http://localhost/api/feeds/${created.feed.id}`,
        'PATCH',
        {
          url: 'https://legacy.vendor.example/changelog',
          discover: false,
        },
      ),
      locals: { sessionId: 'test-session' },
    } as never);

    expect(patchRes.status).toBe(200);
    const storedAfterPatch = testDb.db
      .prepare('SELECT url FROM feeds WHERE id = ?')
      .get(created.feed.id) as { url: string };
    expect(storedAfterPatch.url).toBe(
      'https://canonical.vendor.example/changelog',
    );
  });

  it('ignores cached RSS previews on PATCH for a web_scrape feed and rejects RSS XML with 422', async () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Vendor RSS</title>
    <link>https://vendor.example</link>
    <description>Official RSS</description>
    <item>
      <guid>rss-1</guid>
      <title>RSS Post</title>
      <link>https://vendor.example/posts/1</link>
    </item>
  </channel>
</rss>`;

    // Seed an existing web_scrape feed
    const now = Date.now();
    testDb.db
      .prepare(
        `INSERT INTO feeds (
          id, url, title, site_url, source_type, source_metadata,
          enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'scrape-rss-collision',
        'https://vendor.example/old-releases',
        'Vendor Releases',
        'https://vendor.example',
        'web_scrape',
        JSON.stringify({
          item_selector: '.entry',
          title_selector: 'h2',
          link_selector: 'h2 a',
        }),
        1,
        now,
        now,
      );

    // Populate the preview cache with an RSS preview for the target URL
    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(rssXml, {
        status: 200,
        headers: { 'content-type': 'application/rss+xml; charset=utf-8' },
      }),
      finalUrl: 'https://vendor.example/feed.xml',
      permanentRedirect: false,
    });
    const rssPreviewRes = await previewFeedPost({
      request: jsonRequest('http://localhost/api/feeds/preview', 'POST', {
        url: 'https://vendor.example/feed.xml',
      }),
      locals: { sessionId: 'test-session' },
    } as never);
    expect(rssPreviewRes.status).toBe(200);

    // Confirm the RSS preview is actually present in the bare-fingerprint cache
    const baseAuthFingerprint = buildFeedAuthCacheFingerprint(
      resolvePlainFeedOutboundHeaders({}),
    );
    expect(
      getCachedFeedPreview(
        'https://vendor.example/feed.xml',
        undefined,
        Date.now(),
        baseAuthFingerprint,
      )?.sourceType,
    ).toBe('rss');

    // PATCH the web_scrape feed to that RSS URL: must NOT reuse the cached RSS preview,
    // must fetch live as web_scrape (restricting content types to HTML), and reject XML with HTTP 422.
    vi.mocked(fetchSafe).mockReset();
    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(rssXml, {
        status: 200,
        headers: { 'content-type': 'application/rss+xml; charset=utf-8' },
      }),
      finalUrl: 'https://vendor.example/feed.xml',
      permanentRedirect: false,
    });
    const patchRes = await patchFeed({
      params: { id: 'scrape-rss-collision' },
      request: jsonRequest(
        'http://localhost/api/feeds/scrape-rss-collision',
        'PATCH',
        {
          url: 'https://vendor.example/feed.xml',
        },
      ),
      locals: { sessionId: 'test-session' },
    } as never);

    expect(patchRes.status).toBe(422);
    expect(fetchSafe).toHaveBeenCalledTimes(1);
    expect(fetchSafe).toHaveBeenCalledWith(
      'https://vendor.example/feed.xml',
      expect.any(Object),
      expect.objectContaining({
        allowedContentTypes: ['text/html', 'application/xhtml+xml'],
      }),
    );
    const unchanged = testDb.db
      .prepare('SELECT url, source_type FROM feeds WHERE id = ?')
      .get('scrape-rss-collision') as { url: string; source_type: string };
    expect(unchanged).toEqual({
      url: 'https://vendor.example/old-releases',
      source_type: 'web_scrape',
    });
  });

  it('reuses a cached web_scrape preview on PATCH only when selectors match and consumes it on save', async () => {
    const now = Date.now();
    testDb.db
      .prepare(
        `INSERT INTO feeds (
          id, url, title, site_url, source_type, source_metadata,
          enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'scrape-cache-match',
        'https://vendor.example/old-releases',
        'Vendor Releases',
        'https://vendor.example',
        'web_scrape',
        JSON.stringify({
          item_selector: '.entry',
          title_selector: 'h2',
          link_selector: 'h2 a',
        }),
        1,
        now,
        now,
      );

    // 1. Cache a web_scrape preview with matching selectors
    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(INITIAL_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
      finalUrl: 'https://vendor.example/new-releases',
      permanentRedirect: false,
    });
    const previewRes = await previewFeedPost({
      request: jsonRequest('http://localhost/api/feeds/preview', 'POST', {
        url: 'https://vendor.example/new-releases',
        source_type: 'web_scrape',
        item_selector: '.entry',
        title_selector: 'h2',
        link_selector: 'h2 a',
      }),
      locals: { sessionId: 'test-session' },
    } as never);
    expect(previewRes.status).toBe(200);
    expect(fetchSafe).toHaveBeenCalledTimes(1);

    // 2. PATCH with DIFFERENT selectors must NOT reuse the cached preview
    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(REDESIGNED_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
      finalUrl: 'https://vendor.example/new-releases',
      permanentRedirect: false,
    });
    const mismatchPatchRes = await patchFeed({
      params: { id: 'scrape-cache-match' },
      request: jsonRequest(
        'http://localhost/api/feeds/scrape-cache-match',
        'PATCH',
        {
          url: 'https://vendor.example/new-releases',
          item_selector: 'section.release-card',
          title_selector: 'h3',
          link_selector: 'h3 a',
        },
      ),
      locals: { sessionId: 'test-session' },
    } as never);
    expect(mismatchPatchRes.status).toBe(200);
    // Performed a live fetch instead of reusing the mismatched-selector preview
    expect(fetchSafe).toHaveBeenCalledTimes(2);

    // 3. Cache a new web_scrape preview for a third URL and PATCH with MATCHING selectors
    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(REDESIGNED_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
      finalUrl: 'https://vendor.example/v3-releases',
      permanentRedirect: false,
    });
    const matchingPreviewRes = await previewFeedPost({
      request: jsonRequest('http://localhost/api/feeds/preview', 'POST', {
        url: 'https://vendor.example/v3-releases',
        source_type: 'web_scrape',
        item_selector: 'section.release-card',
        title_selector: 'h3',
        link_selector: 'h3 a',
      }),
      locals: { sessionId: 'test-session' },
    } as never);
    expect(matchingPreviewRes.status).toBe(200);
    expect(fetchSafe).toHaveBeenCalledTimes(3);

    const matchPatchRes = await patchFeed({
      params: { id: 'scrape-cache-match' },
      request: jsonRequest(
        'http://localhost/api/feeds/scrape-cache-match',
        'PATCH',
        {
          url: 'https://vendor.example/v3-releases',
        },
      ),
      locals: { sessionId: 'test-session' },
    } as never);
    expect(matchPatchRes.status).toBe(200);
    // Reused the cached web_scrape preview without another network fetch
    expect(fetchSafe).toHaveBeenCalledTimes(3);

    // Verify the namespaced cache entry was consumed/deleted on save
    const baseAuthFingerprint = buildFeedAuthCacheFingerprint(
      resolvePlainFeedOutboundHeaders({}),
    );
    const namespacedFingerprint = `${baseAuthFingerprint}::web_scrape:${buildWebScrapeCacheFingerprint(
      {
        item_selector: 'section.release-card',
        title_selector: 'h3',
        link_selector: 'h3 a',
      },
    )}`;
    expect(
      getCachedFeedPreview(
        'https://vendor.example/v3-releases',
        undefined,
        Date.now(),
        namespacedFingerprint,
        { discover: false },
      ),
    ).toBeNull();
  });

  it('clears pendingRedirectUrl and faviconRetryAt when PATCH changes both URL and CSS selectors on a web_scrape feed', async () => {
    const now = Date.now();
    testDb.db
      .prepare(
        `INSERT INTO feeds (
          id, url, title, site_url, source_type, source_metadata,
          enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'scrape-meta-cleanup',
        'https://vendor.example/old-releases',
        'Vendor Releases',
        'https://vendor.example',
        'web_scrape',
        JSON.stringify({
          item_selector: '.entry',
          title_selector: 'h2',
          link_selector: 'h2 a',
          pendingRedirectUrl: 'https://vendor.example/stale-redirect',
          faviconRetryAt: now + 60_000,
        }),
        1,
        now,
        now,
      );

    vi.mocked(fetchSafe).mockResolvedValueOnce({
      response: new Response(REDESIGNED_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
      finalUrl: 'https://vendor.example/v2-releases',
      permanentRedirect: false,
    });

    const patchRes = await patchFeed({
      params: { id: 'scrape-meta-cleanup' },
      request: jsonRequest(
        'http://localhost/api/feeds/scrape-meta-cleanup',
        'PATCH',
        {
          url: 'https://vendor.example/v2-releases',
          item_selector: 'section.release-card',
          title_selector: 'h3',
          link_selector: 'h3 a',
          summary_selector: '.blurb',
        },
      ),
      locals: { sessionId: 'test-session' },
    } as never);

    expect(patchRes.status).toBe(200);
    const updated = testDb.db
      .prepare('SELECT url, source_metadata FROM feeds WHERE id = ?')
      .get('scrape-meta-cleanup') as { url: string; source_metadata: string };
    expect(updated.url).toBe('https://vendor.example/v2-releases');
    const parsedMeta = JSON.parse(updated.source_metadata) as Record<
      string,
      unknown
    >;
    expect(parsedMeta).toEqual({
      item_selector: 'section.release-card',
      title_selector: 'h3',
      link_selector: 'h3 a',
      summary_selector: '.blurb',
    });
    expect(parsedMeta).not.toHaveProperty('pendingRedirectUrl');
    expect(parsedMeta).not.toHaveProperty('faviconRetryAt');
  });
});
