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
import { getDb } from '#lib/server/db/index.ts';
import {
  extractFaviconRetryAtFromMetadata,
  FAVICON_RETRY_COOLDOWN_MS,
  writeFaviconRetryMetadata,
} from '#lib/server/feed/favicon.ts';
import { ingestFeed } from '#lib/server/feed/ingester.ts';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));
vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
  scheduleNextPoll: vi.fn(),
}));
vi.mock('#lib/server/realtime.ts', () => ({
  broadcast: vi.fn(),
}));
vi.mock('#lib/server/webhooks.ts', () => ({
  dispatchWebhookEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#lib/server/preferences.ts', () => ({
  applyPreferenceModelToArticle: vi.fn(),
  updateHeuristicScore: vi.fn(),
}));

import { POST } from './+server';
import { PATCH } from './[id]/+server';

function createPostEvent(body: Record<string, unknown>) {
  return {
    request: new Request('http://localhost/api/feeds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    locals: { sessionId: 'session-1' },
  } as never;
}

function createPatchEvent(id: string, body: Record<string, unknown>) {
  return {
    request: new Request(`http://localhost/api/feeds/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    params: { id },
    locals: { sessionId: 'session-1' },
  } as never;
}

describe('Website favicon discovery fallback integration', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-favicon-fallback-');
  });

  beforeEach(async () => {
    testDb.reset();
    const { clearFeedPreviewCache } =
      await import('#lib/server/feed-preview.ts');
    clearFeedPreviewCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('persists HTML-discovered website icon in feeds.icon_url on POST /api/feeds with zero extra requests', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: unknown) => {
      const reqUrl = String(input);
      if (reqUrl === 'https://html-blog.example/') {
        return new Response(
          `<!doctype html>
          <html>
            <head>
              <link rel="icon" type="image/png" href="/img/blog-icon.png">
              <link rel="alternate" type="application/rss+xml" href="/rss.xml">
            </head>
          </html>`,
          { headers: { 'content-type': 'text/html' } },
        );
      }
      if (reqUrl === 'https://html-blog.example/rss.xml') {
        return new Response(
          '<rss version="2.0"><channel><title>HTML Blog</title><link>https://html-blog.example/</link></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await POST(
      createPostEvent({ url: 'https://html-blog.example/' }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { feed: { icon_url: string } };
    expect(body.feed.icon_url).toBe(
      'https://html-blog.example/img/blog-icon.png',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('persists homepage /favicon.ico fallback on direct RSS subscription and URL update while clearing stale cooldown', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: unknown) => {
      const reqUrl = String(input);
      if (reqUrl === 'https://direct-rss.example/feed.xml') {
        return new Response(
          '<rss version="2.0"><channel><title>Direct RSS</title><link>https://direct-rss.example/</link></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        );
      }
      if (reqUrl === 'https://direct-rss.example/') {
        return new Response('<html><head></head><body>Home</body></html>', {
          headers: { 'content-type': 'text/html' },
        });
      }
      if (reqUrl === 'https://direct-rss.example/favicon.ico') {
        return new Response(new Uint8Array([0, 0, 1, 0]), {
          status: 200,
          headers: { 'content-type': 'image/x-icon', 'content-length': '4' },
        });
      }
      if (reqUrl === 'https://updated-site.example/atom.xml') {
        return new Response(
          '<feed xmlns="http://www.w3.org/2005/Atom"><title>Updated Site</title><link href="https://updated-site.example/"/></feed>',
          { headers: { 'content-type': 'application/atom+xml' } },
        );
      }
      if (reqUrl === 'https://updated-site.example/') {
        return new Response(
          '<html><head><link rel="apple-touch-icon" href="/brand-touch.png"></head></html>',
          { headers: { 'content-type': 'text/html' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. Direct RSS creation discovers /favicon.ico
    const createRes = await POST(
      createPostEvent({ url: 'https://direct-rss.example/feed.xml' }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      feed: { id: string; icon_url: string };
    };
    expect(created.feed.icon_url).toBe(
      'https://direct-rss.example/favicon.ico',
    );

    // Seed a stale cooldown in source_metadata before updating URL
    const db = getDb();
    db.prepare('UPDATE feeds SET source_metadata = ? WHERE id = ?').run(
      writeFaviconRetryMetadata('{}', Date.now() + 60_000),
      created.feed.id,
    );

    // 2. PATCH feed URL discovers new site's icon and clears stale cooldown
    const patchRes = await PATCH(
      createPatchEvent(created.feed.id, {
        url: 'https://updated-site.example/atom.xml',
      }),
    );
    expect(patchRes.status).toBe(200);
    const updatedRow = db
      .prepare('SELECT icon_url, source_metadata FROM feeds WHERE id = ?')
      .get(created.feed.id) as { icon_url: string; source_metadata: string };
    expect(updatedRow.icon_url).toBe(
      'https://updated-site.example/brand-touch.png',
    );
    expect(
      extractFaviconRetryAtFromMetadata(updatedRow.source_metadata),
    ).toBeNull();
  });

  it('backfills empty icon_url during feed refresh, records negative-cache cooldown when absent, skips during cooldown, and retries after expiry', async () => {
    const db = getDb();
    const t0 = 1_750_000_000_000;
    db.prepare(
      `INSERT INTO feeds (
         id, url, title, site_url, icon_url, source_type, source_metadata, enabled, created_at, updated_at
       ) VALUES (?, ?, ?, ?, '', 'rss', '{}', 1, ?, ?)`,
    ).run(
      'feed-refresh-cooldown',
      'https://iconless.example/feed.xml',
      'Iconless Feed',
      'https://iconless.example/',
      t0,
      t0,
    );

    let siteHasIconNow = false;
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: unknown) => {
        const reqUrl = String(input);
        requestedUrls.push(reqUrl);
        if (reqUrl === 'https://iconless.example/feed.xml') {
          return new Response(
            '<rss version="2.0"><channel><title>Iconless Feed</title><link>https://iconless.example/</link></channel></rss>',
            { headers: { 'content-type': 'application/rss+xml' } },
          );
        }
        if (reqUrl === 'https://iconless.example/') {
          if (siteHasIconNow) {
            return new Response(
              '<html><head><link rel="icon" type="image/png" href="/new-logo.png"></head></html>',
              { headers: { 'content-type': 'text/html' } },
            );
          }
          return new Response('<html><head></head></html>', {
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response('Not Found', { status: 404 });
      }),
    );

    // Poll 1: No icon found -> stores faviconRetryAt cooldown in source_metadata
    const poll1 = await ingestFeed({
      feedId: 'feed-refresh-cooldown',
      now: t0 + 1_000,
    });
    expect(poll1.success).toBe(true);
    expect(requestedUrls).toEqual([
      'https://iconless.example/feed.xml',
      'https://iconless.example/',
      'https://iconless.example/favicon.ico',
    ]);
    const afterPoll1 = db
      .prepare('SELECT icon_url, source_metadata FROM feeds WHERE id = ?')
      .get('feed-refresh-cooldown') as {
      icon_url: string;
      source_metadata: string;
    };
    expect(afterPoll1.icon_url).toBe('');
    const retryAt = extractFaviconRetryAtFromMetadata(
      afterPoll1.source_metadata,
    );
    expect(retryAt).toBe(t0 + 1_000 + FAVICON_RETRY_COOLDOWN_MS);

    // Poll 2 (during cooldown): does NOT re-probe homepage or /favicon.ico
    requestedUrls.length = 0;
    siteHasIconNow = true;
    const poll2 = await ingestFeed({
      feedId: 'feed-refresh-cooldown',
      now: t0 + 60_000,
    });
    expect(poll2.success).toBe(true);
    expect(requestedUrls).toEqual(['https://iconless.example/feed.xml']);

    // Poll 3 (after cooldown expires): retries, backfills icon_url, and clears cooldown
    requestedUrls.length = 0;
    const poll3 = await ingestFeed({
      feedId: 'feed-refresh-cooldown',
      now: (retryAt ?? t0) + 1,
    });
    expect(poll3.success).toBe(true);
    expect(requestedUrls).toEqual([
      'https://iconless.example/feed.xml',
      'https://iconless.example/',
    ]);
    const afterPoll3 = db
      .prepare('SELECT icon_url, source_metadata FROM feeds WHERE id = ?')
      .get('feed-refresh-cooldown') as {
      icon_url: string;
      source_metadata: string;
    };
    expect(afterPoll3.icon_url).toBe('https://iconless.example/new-logo.png');
    expect(
      extractFaviconRetryAtFromMetadata(afterPoll3.source_metadata),
    ).toBeNull();
  });
});
