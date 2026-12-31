import dns from 'node:dns/promises';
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
vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
  scheduleNextPoll: vi.fn(),
}));
import { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { clearFeedPreviewCache } from '#lib/server/feed-preview.ts';
import {
  BATCH_DISCOVERY_CONCURRENCY,
  discoverBatchFeeds,
  extractOutboundBlogrollLinksFromHtml,
  MAX_BATCH_DISCOVERY_URLS,
  parseUrlListInput,
} from '#lib/server/batch-discovery.ts';
import { POST as discoverBatchPost } from '../../routes/api/feeds/discover-batch/+server.ts';
import { POST as createFeedPost } from '../../routes/api/feeds/+server.ts';

const PUBLIC_IP = '93.184.216.34';

function makeRssXml(
  title: string,
  siteUrl: string,
  itemTitle = 'Hello',
): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${title}</title>
    <link>${siteUrl}</link>
    <description>${title} description</description>
    <item>
      <title>${itemTitle}</title>
      <link>${siteUrl}/post-1</link>
      <guid>${siteUrl}/post-1</guid>
    </item>
  </channel>
</rss>`;
}

function makeDiscoverRequest(body: unknown): Request {
  return new Request('http://localhost/api/feeds/discover-batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('batch-discovery parsing and HTML extraction', () => {
  it('parses Newsboat plain-text URL lists, ignores comments/blank lines, and collapses duplicates', () => {
    const input = `
# Newsboat subscription list

https://alpha.example/feed.xml tech "~Alpha Blog"
https://beta.example/rss.xml news
# duplicate with different host casing
https://ALPHA.EXAMPLE/feed.xml
http://127.0.0.1/private.xml
`;

    const parsed = parseUrlListInput(input);
    expect(parsed.candidates.map((c) => c.rawUrl)).toEqual([
      'https://alpha.example/feed.xml',
      'https://beta.example/rss.xml',
      'http://127.0.0.1/private.xml',
    ]);
    expect(parsed.candidates[0]?.hintTitle).toBe('Alpha Blog');
    expect(parsed.candidates[0]?.duplicateCount).toBe(1);
    expect(parsed.duplicateCount).toBe(1);
  });

  it('parses CSV exports with headers, quoted fields, and URL columns', () => {
    const csv = [
      'Title,Feed URL,Site URL,Category',
      '"Indie, Inc.",https://indie.example/rss.xml,https://indie.example/,Tech',
      'Second Blog,https://second.example/atom.xml,https://second.example/,News',
      'Duplicate Indie,https://indie.example/rss.xml,https://indie.example/,Tech',
    ].join('\n');

    const parsed = parseUrlListInput(csv);
    expect(parsed.candidates.map((c) => c.rawUrl)).toEqual([
      'https://indie.example/rss.xml',
      'https://second.example/atom.xml',
    ]);
    expect(parsed.candidates[0]?.hintTitle).toBe('Indie, Inc.');
    expect(parsed.duplicateCount).toBe(1);
  });

  it('preserves literal commas in plain URL paths and queries', () => {
    const urls = [
      'https://comma.example/path/one,two/feed.xml',
      'https://comma.example/search?tags=alpha,beta&mode=all',
    ];

    const parsed = parseUrlListInput(urls.join('\n'));
    expect(parsed.candidates.map((candidate) => candidate.rawUrl)).toEqual(
      urls,
    );
  });

  it('parses comma-separated multi-URL rows as CSV', () => {
    const parsed = parseUrlListInput(
      [
        'https://first.example/feed.xml,https://second.example/rss.xml',
        'https://third.example/atom.xml,https://fourth.example/feed.xml',
      ].join('\n'),
    );

    expect(parsed.candidates.map((candidate) => candidate.rawUrl)).toEqual([
      'https://first.example/feed.xml',
      'https://second.example/rss.xml',
      'https://third.example/atom.xml',
      'https://fourth.example/feed.xml',
    ]);
  });

  it('extracts outbound HTTP/HTTPS links from HTML blogrolls and drops same-origin navigation anchors', () => {
    const html = `<!doctype html>
<html>
  <head><base href="https://blogroll.example/lists/" /></head>
  <body>
    <nav>
      <a href="/">Home</a>
      <a href="/about">About</a>
      <a href="https://blogroll.example/contact">Contact</a>
      <a href="#top">Top</a>
      <a href="mailto:hi@blogroll.example">Email</a>
      <a href="javascript:void(0)">JS</a>
    </nav>
    <main>
      <a href="https://friend-one.example/">Friend One</a>
      <a href="https://friend-one.example/#bio">Friend One Again</a>
      <a href="https://friend-two.example/blog">Friend Two</a>
    </main>
  </body>
</html>`;

    const parsed = extractOutboundBlogrollLinksFromHtml(
      html,
      'https://blogroll.example/blogroll',
    );
    expect(parsed.candidates.map((c) => c.rawUrl)).toEqual([
      'https://friend-one.example/',
      'https://friend-two.example/blog',
    ]);
    expect(parsed.candidates[0]?.hintTitle).toBe('Friend One');
    expect(parsed.duplicateCount).toBe(1);
  });
});

describe('POST /api/feeds/discover-batch', () => {
  const originalFetch = globalThis.fetch;
  let dnsLookupSpy: ReturnType<typeof vi.spyOn>;
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-batch-discovery-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  beforeEach(() => {
    clearFeedPreviewCache();
    const db = getDb();
    db.prepare(
      "DELETE FROM feeds WHERE url LIKE 'https://%.batch-test.example/%'",
    ).run();
    dnsLookupSpy = vi.spyOn(dns, 'lookup').mockImplementation((async (
      hostname: string,
    ) => {
      if (
        hostname === 'localhost' ||
        hostname.endsWith('.local') ||
        hostname === 'internal-dns.batch-test.example'
      ) {
        return [{ address: '127.0.0.1', family: 4 }];
      }
      return [{ address: PUBLIC_IP, family: 4 }];
    }) as unknown as typeof dns.lookup);
  });

  afterEach(() => {
    vi.stubGlobal('fetch', originalFetch);
    dnsLookupSpy.mockRestore();
    clearFeedPreviewCache();
  });

  it('returns 401 when unauthenticated and 400 on malformed request bodies', async () => {
    const unauthRes = await discoverBatchPost({
      request: makeDiscoverRequest({
        text: 'https://a.batch-test.example/rss',
      }),
      locals: {},
    } as never);
    expect(unauthRes.status).toBe(401);

    const invalidJsonRes = await discoverBatchPost({
      request: makeDiscoverRequest('{not json'),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(invalidJsonRes.status).toBe(400);

    const emptyBodyRes = await discoverBatchPost({
      request: makeDiscoverRequest({}),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(emptyBodyRes.status).toBe(400);

    const emptyTextRes = await discoverBatchPost({
      request: makeDiscoverRequest({ text: '   \n# comment only\n' }),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(emptyTextRes.status).toBe(400);

    const invalidUrlsRes = await discoverBatchPost({
      request: makeDiscoverRequest({ urls: [123] }),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(invalidUrlsRes.status).toBe(400);
  });

  it('discovers newline-separated and CSV URLs, classifies new/existing/invalid, blocks SSRF targets, and supports selective subscription', async () => {
    const db = getDb();
    const now = Date.now();
    const existingFeedUrl = 'https://already.batch-test.example/feed.xml';
    db.prepare(
      `INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at)
       VALUES (?, ?, ?, '', 1, ?, ?)`,
    ).run(
      'existing-batch-feed-1',
      existingFeedUrl,
      'Already Subscribed Blog',
      now,
      now,
    );

    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const href = typeof input === 'string' ? input : input.href;
        fetchedUrls.push(href);

        if (href === 'https://alpha.batch-test.example/feed.xml') {
          return new Response(
            makeRssXml('Alpha Feed', 'https://alpha.batch-test.example'),
            {
              status: 200,
              headers: { 'content-type': 'application/rss+xml' },
            },
          );
        }
        if (href === 'https://beta.batch-test.example/') {
          return new Response(
            '<html><head><link rel="alternate" type="application/rss+xml" title="Beta RSS" href="/rss.xml"></head><body>Beta</body></html>',
            { status: 200, headers: { 'content-type': 'text/html' } },
          );
        }
        if (href === 'https://beta.batch-test.example/rss.xml') {
          return new Response(
            makeRssXml('Beta Feed', 'https://beta.batch-test.example'),
            {
              status: 200,
              headers: { 'content-type': 'application/rss+xml' },
            },
          );
        }
        if (href === existingFeedUrl) {
          return new Response(
            makeRssXml('Already Feed', 'https://already.batch-test.example'),
            {
              status: 200,
              headers: { 'content-type': 'application/rss+xml' },
            },
          );
        }
        if (href === 'https://redirect-private.batch-test.example/rss.xml') {
          return new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1:8080/internal-secret' },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const textPayload = [
      '# My Newsboat feeds',
      'https://alpha.batch-test.example/feed.xml',
      'https://beta.batch-test.example/',
      existingFeedUrl,
      'http://127.0.0.1/secret-feed.xml',
      'http://localhost:3000/admin.xml',
      'https://redirect-private.batch-test.example/rss.xml',
    ].join('\n');

    const res = await discoverBatchPost({
      request: makeDiscoverRequest({ text: textPayload }),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(res.status).toBe(200);

    const payload = (await res.json()) as {
      new: Array<{ url: string; title: string }>;
      existing: Array<{ url: string; existingFeedId?: string }>;
      invalid: Array<{ displayUrl: string; reason: string }>;
      summary: {
        total: number;
        newCount: number;
        existingCount: number;
        invalidCount: number;
      };
    };

    expect(payload.new.map((entry) => entry.url)).toEqual([
      'https://alpha.batch-test.example/feed.xml',
      'https://beta.batch-test.example/rss.xml',
    ]);
    expect(payload.existing.map((entry) => entry.url)).toEqual([
      existingFeedUrl,
    ]);
    expect(payload.existing[0]?.existingFeedId).toBe('existing-batch-feed-1');
    expect(payload.invalid.map((entry) => entry.displayUrl)).toEqual([
      'http://127.0.0.1/secret-feed.xml',
      'http://localhost:3000/admin.xml',
      'https://redirect-private.batch-test.example/rss.xml',
    ]);
    expect(payload.summary).toMatchObject({
      total: 6,
      newCount: 2,
      existingCount: 1,
      invalidCount: 3,
    });

    // Private IPs and loopback hosts must never be fetched
    expect(
      fetchedUrls.some(
        (u) => u.includes('127.0.0.1') || u.includes('localhost'),
      ),
    ).toBe(false);

    // Confirming ONLY the first checked feed creates only that feed and leaves unchecked/invalid untouched
    const subscribeRes = await createFeedPost({
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          urls: ['https://alpha.batch-test.example/feed.xml'],
          discover: false,
        }),
      }),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(subscribeRes.status).toBe(201);

    const storedUrls = (
      db
        .prepare(
          "SELECT url FROM feeds WHERE url LIKE 'https://%.batch-test.example/%' ORDER BY url ASC",
        )
        .all() as Array<{ url: string }>
    ).map((r) => r.url);
    expect(storedUrls).toEqual([
      'https://alpha.batch-test.example/feed.xml',
      existingFeedUrl,
    ]);
  });

  it('discovers outbound links from a plain HTML blogroll URL without OPML metadata', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const href = typeof input === 'string' ? input : input.href;
        if (href === 'https://roll.batch-test.example/links') {
          return new Response(
            `<!doctype html><html><body>
              <a href="/about">About</a>
              <a href="https://friend1.batch-test.example/">Friend One</a>
              <a href="https://friend2.batch-test.example/feed.xml">Friend Two</a>
              <a href="http://10.0.0.5/internal">Internal</a>
            </body></html>`,
            { status: 200, headers: { 'content-type': 'text/html' } },
          );
        }
        if (href === 'https://friend1.batch-test.example/') {
          return new Response(
            '<html><head><link rel="alternate" type="application/rss+xml" href="/rss.xml"></head><body>F1</body></html>',
            { status: 200, headers: { 'content-type': 'text/html' } },
          );
        }
        if (href === 'https://friend1.batch-test.example/rss.xml') {
          return new Response(
            makeRssXml('Friend One', 'https://friend1.batch-test.example'),
            {
              status: 200,
              headers: { 'content-type': 'application/rss+xml' },
            },
          );
        }
        if (href === 'https://friend2.batch-test.example/feed.xml') {
          return new Response(
            makeRssXml('Friend Two', 'https://friend2.batch-test.example'),
            {
              status: 200,
              headers: { 'content-type': 'application/rss+xml' },
            },
          );
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const res = await discoverBatchPost({
      request: makeDiscoverRequest({
        url: 'https://roll.batch-test.example/links',
      }),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(res.status).toBe(200);

    const payload = (await res.json()) as {
      new: Array<{ url: string }>;
      invalid: Array<{ displayUrl: string }>;
      discoveredFromUrl?: string;
    };
    expect(payload.discoveredFromUrl).toBe(
      'https://roll.batch-test.example/links',
    );
    expect(payload.new.map((e) => e.url)).toEqual([
      'https://friend1.batch-test.example/rss.xml',
      'https://friend2.batch-test.example/feed.xml',
    ]);
    expect(payload.invalid.map((e) => e.displayUrl)).toEqual([
      'http://10.0.0.5/internal',
    ]);
  });

  it('caps discovery at 25 unique URLs, reports truncatedCount, and enforces bounded concurrency of 4', async () => {
    let activeFetches = 0;
    let peakConcurrency = 0;
    let totalFetches = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const href = typeof input === 'string' ? input : input.href;
        activeFetches += 1;
        totalFetches += 1;
        peakConcurrency = Math.max(peakConcurrency, activeFetches);
        await new Promise((resolve) => setTimeout(resolve, 10));
        activeFetches -= 1;
        return new Response(makeRssXml(`Feed ${totalFetches}`, href), {
          status: 200,
          headers: { 'content-type': 'application/rss+xml' },
        });
      }),
    );

    const urls = Array.from(
      { length: MAX_BATCH_DISCOVERY_URLS + 3 },
      (_, idx) => `https://site-${idx + 1}.batch-test.example/feed.xml`,
    );

    const parsed = parseUrlListInput(urls.join('\n'));
    const result = await discoverBatchFeeds(parsed, { proxyBaseUrl: '' });

    expect(result.new).toHaveLength(MAX_BATCH_DISCOVERY_URLS);
    expect(result.truncatedCount).toBe(3);
    expect(result.summary.truncatedCount).toBe(3);
    expect(totalFetches).toBe(MAX_BATCH_DISCOVERY_URLS);
    expect(peakConcurrency).toBeLessThanOrEqual(BATCH_DISCOVERY_CONCURRENCY);
    expect(peakConcurrency).toBeGreaterThan(1);
  });
});
