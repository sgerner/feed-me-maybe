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
import { clearFeedPreviewCache } from '#lib/server/feed-preview.ts';
import { ingestFeed } from '#lib/server/feed/ingester.ts';
import { fetchSafe } from '#lib/server/network.ts';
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
});
