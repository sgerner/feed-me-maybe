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
import { MAX_INITIAL_SUBSCRIBE_URL_LENGTH } from '#lib/share-target.ts';
import { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import * as networkMod from '#lib/server/network.ts';
import {
  SAVED_PAGES_FEED_URL,
  SAVED_PAGES_SOURCE_TYPE,
} from '#lib/server/saved-pages.ts';
import { load as loadArticlePage } from '../../../articles/[id]/+page.server';
import { load as loadSavedPage } from '../../../saved/+page.server';
import { POST } from './+server';

function makeRequest(body: unknown): Request {
  return new Request('http://localhost/api/articles/save-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/articles/save-url', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-save-url-api-');
  });

  beforeEach(() => {
    testDb.reset();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('rejects unauthenticated requests with 401', async () => {
    const res = await POST({
      request: makeRequest({ url: 'https://example.com/post' }),
      locals: {},
    } as unknown as Parameters<typeof POST>[0]);

    expect(res.status).toBe(401);
  });

  it('validates URL protocol, format, and max length without inserting rows', async () => {
    const db = getDb();
    const invalidUrls = [
      '',
      '   ',
      'not-a-url',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'ftp://example.com/file',
      `https://example.com/${'a'.repeat(MAX_INITIAL_SUBSCRIBE_URL_LENGTH)}`,
    ];

    for (const badUrl of invalidUrls) {
      const res = await POST({
        request: makeRequest({ url: badUrl }),
        locals: { sessionId: 'sess-1' },
      } as unknown as Parameters<typeof POST>[0]);

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toBeTruthy();
    }

    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM feeds').get() as { c: number }).c,
    ).toBe(0);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM articles').get() as { c: number })
        .c,
    ).toBe(0);
  });

  it('rejects localhost, loopback, and private network URLs with SSRF protection and inserts zero rows', async () => {
    const db = getDb();
    const fetchSpy = vi.spyOn(networkMod, 'fetchSafe');
    const blockedUrls = [
      'http://localhost/secret',
      'http://127.0.0.1/admin',
      'http://10.0.0.5/internal',
      'http://192.168.1.1/router',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/local',
    ];

    for (const blockedUrl of blockedUrls) {
      const res = await POST({
        request: makeRequest({ url: blockedUrl }),
        locals: { sessionId: 'sess-1' },
      } as unknown as Parameters<typeof POST>[0]);

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string; code?: string };
      expect(body.error).toBeTruthy();
    }

    expect(fetchSpy).not.toHaveBeenCalled();

    // Also verify SSRF-blocked redirect/DNS inside fetchSafe returns 400 and inserts nothing.
    fetchSpy.mockRejectedValueOnce(
      new networkMod.SafeFetchError(
        'Blocked redirect to private IP',
        'private_network',
      ),
    );
    const redirectBlockedRes = await POST({
      request: makeRequest({ url: 'https://public.example.com/redirect' }),
      locals: { sessionId: 'sess-1' },
    } as unknown as Parameters<typeof POST>[0]);
    expect(redirectBlockedRes.status).toBe(400);

    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM feeds').get() as { c: number }).c,
    ).toBe(0);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM articles').get() as { c: number })
        .c,
    ).toBe(0);
  });

  it('extracts a public page, sanitizes HTML, saves under the hidden virtual feed, and renders in /saved and reader view', async () => {
    const db = getDb();
    const sampleHtml = `<!doctype html>
      <html lang="en">
        <head>
          <title>Deep Dive Into SQLite</title>
          <meta name="author" content="Ada Lovelace" />
          <meta name="description" content="A practical look at SQLite WAL mode and single-process web apps." />
          <meta property="og:image" content="https://example.com/images/sqlite.png" />
        </head>
        <body>
          <article>
            <h1>Deep Dive Into SQLite</h1>
            <p>SQLite is an embedded relational database engine that stores an entire database in a single cross-platform file. It is widely used across mobile apps, browsers, and self-hosted tools.</p>
            <p>With WAL mode enabled, readers can run concurrently with a single writer, making it ideal for single-process web applications like feed readers.</p>
            <script>window.__xss = true;</script>
          </article>
        </body>
      </html>`;

    vi.spyOn(networkMod, 'fetchSafe').mockResolvedValueOnce({
      response: new Response(sampleHtml, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
      finalUrl: 'https://example.com/articles/sqlite-deep-dive',
      permanentRedirect: false,
    });

    const res = await POST({
      request: makeRequest({
        url: 'https://example.com/articles/sqlite-deep-dive',
      }),
      locals: { sessionId: 'sess-1' },
    } as unknown as Parameters<typeof POST>[0]);

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      alreadyExisted: boolean;
      article: {
        id: string;
        feed_id: string;
        title: string;
        author: string;
        summary: string;
        content: string;
        image_url: string;
        url: string;
        saved: number;
        read: number;
      };
    };

    expect(body.alreadyExisted).toBe(false);
    expect(body.article.title).toContain('Deep Dive Into SQLite');
    expect(body.article.author).toContain('Ada Lovelace');
    expect(body.article.summary.length).toBeGreaterThan(20);
    expect(body.article.content).toContain('WAL mode enabled');
    expect(body.article.content).not.toContain('<script');
    expect(body.article.image_url).toBe(
      'https://example.com/images/sqlite.png',
    );
    expect(body.article.saved).toBe(1);
    expect(body.article.read).toBe(0);

    // Virtual feed was created with expected attributes.
    const feedRow = db
      .prepare(
        'SELECT id, url, title, source_type, enabled, hide_globally FROM feeds WHERE id = ?',
      )
      .get(body.article.feed_id) as {
      id: string;
      url: string;
      title: string;
      source_type: string;
      enabled: number;
      hide_globally: number;
    };
    expect(feedRow.url).toBe(SAVED_PAGES_FEED_URL);
    expect(feedRow.source_type).toBe(SAVED_PAGES_SOURCE_TYPE);
    expect(feedRow.enabled).toBe(0);
    expect(feedRow.hide_globally).toBe(1);

    // Appears at the top of /saved.
    const savedData = (await loadSavedPage({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof loadSavedPage>[0])) as {
      articles: Array<{ id: string; title: string }>;
      totalArticles: number;
    };
    expect(savedData.totalArticles).toBe(1);
    expect(savedData.articles[0]?.id).toBe(body.article.id);

    // Opens cleanly in /articles/[id] reader view.
    const readerData = (await loadArticlePage({
      locals: { sessionId: 'sess-1' },
      params: { id: body.article.id },
      url: new URL(`http://localhost/articles/${body.article.id}`),
    } as unknown as Parameters<typeof loadArticlePage>[0])) as {
      article: { id: string; content: string; title: string };
    };
    expect(readerData.article.id).toBe(body.article.id);
    expect(readerData.article.content).toContain('WAL mode enabled');
  });

  it('deduplicates by canonical URL against existing RSS articles, repeat submissions, and redirects', async () => {
    const db = getDb();
    const earlier = 1_700_000_000_000;
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('rss-1', 'https://news.example.com/feed.xml', 'News', 1, ?, ?)`,
    ).run(earlier, earlier);
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, saved, saved_at, read, fetched_at, created_at, updated_at
       ) VALUES (
         'rss-art-1', 'rss-1', 'https://news.example.com/story/42', 'Existing Story',
         0, NULL, 0, ?, ?, ?
       )`,
    ).run(earlier, earlier, earlier);

    const fetchSpy = vi.spyOn(networkMod, 'fetchSafe');

    // 1. Submit URL with tracking params + trailing slash matching existing RSS article.
    const res1 = await POST({
      request: makeRequest({
        url: 'https://news.example.com/story/42/?utm_source=friend&utm_medium=chat',
      }),
      locals: { sessionId: 'sess-1' },
    } as unknown as Parameters<typeof POST>[0]);

    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      alreadyExisted: boolean;
      article: { id: string; saved: number };
    };
    expect(body1.alreadyExisted).toBe(true);
    expect(body1.article.id).toBe('rss-art-1');
    expect(body1.article.saved).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    const savedAtAfterFirst = (
      db
        .prepare('SELECT saved, saved_at FROM articles WHERE id = ?')
        .get('rss-art-1') as { saved: number; saved_at: number }
    ).saved_at;
    expect(savedAtAfterFirst).toBeGreaterThan(earlier);

    // 2. Submit a short URL that redirects to the existing article's final URL.
    fetchSpy.mockResolvedValueOnce({
      response: new Response(
        `<!doctype html><html><head><title>Existing Story</title></head><body><article><h1>Existing Story</h1><p>Full extracted body content for the existing story that has enough text for Readability extraction to succeed cleanly.</p></article></body></html>`,
        {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        },
      ),
      finalUrl: 'https://news.example.com/story/42',
      permanentRedirect: false,
    });

    const res2 = await POST({
      request: makeRequest({ url: 'https://short.example.com/abc' }),
      locals: { sessionId: 'sess-1' },
    } as unknown as Parameters<typeof POST>[0]);

    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as {
      alreadyExisted: boolean;
      article: { id: string };
    };
    expect(body2.alreadyExisted).toBe(true);
    expect(body2.article.id).toBe('rss-art-1');

    // Still only 1 article and 1 feed in the database (no duplicate, no virtual feed needed).
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM articles').get() as { c: number })
        .c,
    ).toBe(1);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM feeds').get() as { c: number }).c,
    ).toBe(1);
  });

  it('returns 422 and inserts no rows when page extraction fails or hits a bot challenge', async () => {
    const db = getDb();
    vi.spyOn(networkMod, 'fetchSafe').mockResolvedValueOnce({
      response: new Response(
        '<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing</body></html>',
        {
          status: 403,
          headers: {
            'content-type': 'text/html',
            'cf-mitigated': 'challenge',
          },
        },
      ),
      finalUrl: 'https://protected.example.com/post',
      permanentRedirect: false,
    });

    const res = await POST({
      request: makeRequest({ url: 'https://protected.example.com/post' }),
      locals: { sessionId: 'sess-1' },
    } as unknown as Parameters<typeof POST>[0]);

    expect(res.status).toBe(422);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBeTruthy();

    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM articles').get() as { c: number })
        .c,
    ).toBe(0);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM feeds').get() as { c: number }).c,
    ).toBe(0);
  });
});
