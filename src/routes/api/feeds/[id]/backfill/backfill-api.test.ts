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
import {
  createTestDb,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import {
  protectFeedCustomHeaders,
  protectFeedSecret,
} from '#lib/server/feed-auth.ts';
import { commitFetchedFeedResult } from '#lib/server/feed/ingester.ts';
import { applySettingsMutation } from '#lib/server/settings.ts';
import { POST } from './+server.ts';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi.fn().mockImplementation(async (hostname: string) => {
      if (hostname === 'internal.private.test') {
        return [{ address: '127.0.0.1', family: 4 }];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    }),
  },
}));

function buildAtomPage(options: {
  title?: string;
  entries: Array<{ id: string; url: string; title: string; updated?: string }>;
  nextUrl?: string;
  etag?: string;
  lastModified?: string;
}): Response {
  const nextLink = options.nextUrl
    ? `<link rel="next" href="${options.nextUrl}"/>`
    : '';
  const entriesXml = options.entries
    .map(
      (entry) =>
        `<entry><id>${entry.id}</id><title>${entry.title}</title><link href="${entry.url}"/><updated>${entry.updated ?? '2025-01-01T00:00:00Z'}</updated><summary>Summary for ${entry.title}</summary></entry>`,
    )
    .join('');
  const xml = `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>${options.title ?? 'Archive Page Title'}</title>${nextLink}${entriesXml}</feed>`;
  const headers: Record<string, string> = {
    'content-type': 'application/atom+xml',
  };
  if (options.etag) headers.etag = options.etag;
  if (options.lastModified) headers['last-modified'] = options.lastModified;
  return new Response(xml, { status: 200, headers });
}

describe('POST /api/feeds/[id]/backfill & archive ingestion', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-backfill-api-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  beforeEach(() => {
    testDb.reset();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function callPost(
    feedId: string,
    options: { sessionId?: string | null; body?: Record<string, unknown> } = {},
  ) {
    const request = new Request(
      `http://localhost/api/feeds/${feedId}/backfill`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(options.body ?? {}),
      },
    );
    return POST({
      params: { id: feedId },
      request,
      locals: {
        sessionId:
          options.sessionId === undefined ? 'sess-1' : options.sessionId,
      },
    } as Parameters<typeof POST>[0]);
  }

  it('rejects unauthenticated requests with 401, missing feeds with 404, and paused feeds with 409', async () => {
    const pausedFeedId = insertTestFeed(testDb.db, {
      id: 'feed-paused',
      url: 'https://example.com/feed.xml',
      enabled: false,
    });
    testDb.db
      .prepare('UPDATE feeds SET next_page_url = ? WHERE id = ?')
      .run('https://example.com/feed.xml?page=2', pausedFeedId);

    const unauthRes = await callPost(pausedFeedId, { sessionId: null });
    expect(unauthRes.status).toBe(401);

    const missingRes = await callPost('does-not-exist');
    expect(missingRes.status).toBe(404);

    const pausedRes = await callPost(pausedFeedId);
    expect(pausedRes.status).toBe(409);
    const pausedBody = (await pausedRes.json()) as {
      error: string;
      reason: string;
    };
    expect(pausedBody.reason).toBe('feed_disabled');
  });

  it('fetches bounded pages (default 3, hard cap 5), preserves primary feed metadata, and advances next_page_url', async () => {
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-paged',
      url: 'https://blog.example.com/feed.xml',
      title: 'Primary Title',
    });
    const initialFetchAt = 1_700_000_000_000;
    testDb.db
      .prepare(
        `UPDATE feeds
         SET description = ?, etag = ?, last_modified_header = ?, last_fetch_at = ?, last_fetch_status = ?, next_page_url = ?
         WHERE id = ?`,
      )
      .run(
        'Primary Description',
        '"etag-page-1"',
        'Mon, 01 Jan 2024 00:00:00 GMT',
        initialFetchAt,
        'success',
        'https://blog.example.com/feed.xml?page=2',
        feedId,
      );

    const fetchMock = vi.fn().mockImplementation(async (input: unknown) => {
      const url = typeof input === 'string' ? input : (input as URL).href;
      const pageNum = Number(new URL(url).searchParams.get('page') || '1');
      return buildAtomPage({
        title: `Archive Page ${pageNum} Title`,
        etag: `"etag-page-${pageNum}"`,
        lastModified: 'Tue, 02 Jan 2024 00:00:00 GMT',
        nextUrl:
          pageNum < 10
            ? `https://blog.example.com/feed.xml?page=${pageNum + 1}`
            : undefined,
        entries: [
          {
            id: `post-p${pageNum}-a`,
            url: `https://blog.example.com/posts/p${pageNum}-a`,
            title: `Post P${pageNum} A`,
          },
          {
            id: `post-p${pageNum}-b`,
            url: `https://blog.example.com/posts/p${pageNum}-b`,
            title: `Post P${pageNum} B`,
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Default limit = 3 pages (pages 2, 3, 4)
    const res1 = await callPost(feedId);
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      ok: boolean;
      pagesFetched: number;
      articlesFound: number;
      articlesNew: number;
      nextPageUrl: string | null;
      exhausted: boolean;
    };
    expect(body1).toMatchObject({
      ok: true,
      pagesFetched: 3,
      articlesFound: 6,
      articlesNew: 6,
      nextPageUrl: 'https://blog.example.com/feed.xml?page=5',
      exhausted: false,
    });

    // Primary metadata & etag/last_modified_header/last_fetch_at/last_fetch_status must be untouched
    const feedRow = testDb.db
      .prepare(
        'SELECT title, description, etag, last_modified_header, last_fetch_at, last_fetch_status, next_page_url FROM feeds WHERE id = ?',
      )
      .get(feedId) as {
      title: string;
      description: string;
      etag: string;
      last_modified_header: string;
      last_fetch_at: number;
      last_fetch_status: string;
      next_page_url: string | null;
    };
    expect(feedRow).toEqual({
      title: 'Primary Title',
      description: 'Primary Description',
      etag: '"etag-page-1"',
      last_modified_header: 'Mon, 01 Jan 2024 00:00:00 GMT',
      last_fetch_at: initialFetchAt,
      last_fetch_status: 'success',
      next_page_url: 'https://blog.example.com/feed.xml?page=5',
    });

    // Primary ingestion while a backfill cursor is active must NOT clobber next_page_url back to page 2
    commitFetchedFeedResult({
      feedId,
      fetchResult: {
        success: true,
        title: 'Primary Title',
        etag: '"etag-page-1-fresh"',
        nextPageUrl: 'https://blog.example.com/feed.xml?page=2',
        items: [
          {
            guid: 'post-p1-new',
            url: 'https://blog.example.com/posts/p1-new',
            title: 'Fresh Post',
            categories: [],
          },
        ],
      },
    });
    const afterPrimaryRow = testDb.db
      .prepare('SELECT etag, next_page_url FROM feeds WHERE id = ?')
      .get(feedId) as { etag: string; next_page_url: string | null };
    expect(afterPrimaryRow.etag).toBe('"etag-page-1-fresh"');
    expect(afterPrimaryRow.next_page_url).toBe(
      'https://blog.example.com/feed.xml?page=5',
    );

    // Requesting maxPages=20 is capped at HARD_BACKFILL_MAX_PAGES (5): pages 5, 6, 7, 8, 9
    const res2 = await callPost(feedId, { body: { maxPages: 20 } });
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as {
      pagesFetched: number;
      nextPageUrl: string | null;
    };
    expect(body2.pagesFetched).toBe(5);
    expect(body2.nextPageUrl).toBe('https://blog.example.com/feed.xml?page=10');

    // Final page 10 has no next link -> clears next_page_url and marks exhausted
    const res3 = await callPost(feedId);
    expect(res3.status).toBe(200);
    const body3 = (await res3.json()) as {
      pagesFetched: number;
      nextPageUrl: string | null;
      exhausted: boolean;
      stopReason: string;
    };
    expect(body3).toMatchObject({
      pagesFetched: 1,
      nextPageUrl: null,
      exhausted: true,
      stopReason: 'end_of_archive',
    });
    const clearedRow = testDb.db
      .prepare('SELECT next_page_url FROM feeds WHERE id = ?')
      .get(feedId) as { next_page_url: string | null };
    expect(clearedRow.next_page_url).toBeNull();
  });

  it('stops on URL cycles and clears next_page_url', async () => {
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-cycle',
      url: 'https://cycle.example.com/feed.xml',
    });
    testDb.db
      .prepare('UPDATE feeds SET next_page_url = ? WHERE id = ?')
      .run('https://cycle.example.com/feed.xml?page=2', feedId);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildAtomPage({
          nextUrl: 'https://cycle.example.com/feed.xml?page=3',
          entries: [
            {
              id: 'c2',
              url: 'https://cycle.example.com/2',
              title: 'Page 2 Entry',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        buildAtomPage({
          // Cycle back to page 2
          nextUrl: 'https://cycle.example.com/feed.xml?page=2',
          entries: [
            {
              id: 'c3',
              url: 'https://cycle.example.com/3',
              title: 'Page 3 Entry',
            },
          ],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await callPost(feedId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pagesFetched: number;
      articlesNew: number;
      nextPageUrl: string | null;
      exhausted: boolean;
      stopReason: string;
    };
    expect(body).toMatchObject({
      pagesFetched: 2,
      articlesNew: 2,
      nextPageUrl: null,
      exhausted: true,
      stopReason: 'cycle',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const row = testDb.db
      .prepare('SELECT next_page_url FROM feeds WHERE id = ?')
      .get(feedId) as { next_page_url: string | null };
    expect(row.next_page_url).toBeNull();
  });

  it('stops and clears next_page_url when a page yields zero new articles', async () => {
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-dupes',
      url: 'https://dupes.example.com/feed.xml',
    });
    testDb.db
      .prepare('UPDATE feeds SET next_page_url = ? WHERE id = ?')
      .run('https://dupes.example.com/feed.xml?page=2', feedId);

    commitFetchedFeedResult({
      feedId,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'already-seen',
            url: 'https://dupes.example.com/existing',
            title: 'Already Seen',
            categories: [],
          },
        ],
      },
    });

    const fetchMock = vi.fn().mockResolvedValueOnce(
      buildAtomPage({
        nextUrl: 'https://dupes.example.com/feed.xml?page=3',
        entries: [
          {
            id: 'already-seen',
            url: 'https://dupes.example.com/existing',
            title: 'Already Seen',
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await callPost(feedId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pagesFetched: number;
      articlesNew: number;
      nextPageUrl: string | null;
      exhausted: boolean;
      stopReason: string;
    };
    expect(body).toMatchObject({
      pagesFetched: 1,
      articlesNew: 0,
      nextPageUrl: null,
      exhausted: true,
      stopReason: 'no_new_articles',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('blocks private-network pagination targets via fetchSafe with HTTP 422', async () => {
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-ssrf',
      url: 'https://public.example.com/feed.xml',
    });
    testDb.db
      .prepare('UPDATE feeds SET next_page_url = ? WHERE id = ?')
      .run('http://127.0.0.1:8080/internal-feed.xml', feedId);

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await callPost(feedId);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; errorCode?: string };
    expect(body.errorCode).toBe('private_network');
    expect(fetchMock).not.toHaveBeenCalled();

    const row = testDb.db
      .prepare('SELECT next_page_url FROM feeds WHERE id = ?')
      .get(feedId) as { next_page_url: string | null };
    expect(row.next_page_url).toBeNull();
  });

  it('strips sensitive auth headers on cross-origin pagination links while forwarding them on same-origin links', async () => {
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-auth-origin',
      url: 'https://members.example.com/feed.xml',
    });
    testDb.db
      .prepare(
        `UPDATE feeds
         SET auth_username = ?, auth_password = ?, cookie_header = ?, custom_headers = ?, next_page_url = ?
         WHERE id = ?`,
      )
      .run(
        'alice',
        protectFeedSecret('super-secret-pass'),
        protectFeedSecret('session=secret-cookie'),
        protectFeedCustomHeaders({ 'X-Api-Key': 'secret-api-key' }),
        'https://members.example.com/feed.xml?page=2',
        feedId,
      );

    const seenHeaders: Array<{ url: string; headers: Headers }> = [];
    const fetchMock = vi
      .fn()
      .mockImplementation(async (input: unknown, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : (input as URL).href;
        seenHeaders.push({ url, headers: new Headers(init?.headers) });
        if (url.includes('members.example.com')) {
          return buildAtomPage({
            nextUrl: 'https://cdn-other-origin.example.org/archive/page3.xml',
            entries: [
              {
                id: 'same-origin-item',
                url: 'https://members.example.com/post-2',
                title: 'Same Origin Post',
              },
            ],
          });
        }
        return buildAtomPage({
          entries: [
            {
              id: 'cross-origin-item',
              url: 'https://cdn-other-origin.example.org/post-3',
              title: 'Cross Origin Post',
            },
          ],
        });
      });
    vi.stubGlobal('fetch', fetchMock);

    const res = await callPost(feedId);
    expect(res.status).toBe(200);
    expect(seenHeaders).toHaveLength(2);

    // Same-origin request receives auth, cookie, and custom headers
    expect(seenHeaders[0].headers.get('authorization')).toMatch(/^Basic /);
    expect(seenHeaders[0].headers.get('cookie')).toBe('session=secret-cookie');
    expect(seenHeaders[0].headers.get('x-api-key')).toBe('secret-api-key');

    // Cross-origin request MUST strip authorization, cookie, and custom headers
    expect(seenHeaders[1].headers.get('authorization')).toBeNull();
    expect(seenHeaders[1].headers.get('cookie')).toBeNull();
    expect(seenHeaders[1].headers.get('x-api-key')).toBeNull();
  });

  it('reports effective auto_mark_read_days in backfill response when active', async () => {
    applySettingsMutation('auto_mark_read_days', '14');
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-auto-expire',
      url: 'https://expire.example.com/feed.xml',
    });
    testDb.db
      .prepare('UPDATE feeds SET next_page_url = ? WHERE id = ?')
      .run('https://expire.example.com/feed.xml?page=2', feedId);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        buildAtomPage({
          entries: [
            {
              id: 'old-1',
              url: 'https://expire.example.com/old-1',
              title: 'Old Entry',
              updated: '2020-01-01T00:00:00Z',
            },
          ],
        }),
      ),
    );

    const res = await callPost(feedId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      articlesNew: number;
      autoMarkReadDays: number;
    };
    expect(body.articlesNew).toBe(1);
    expect(body.autoMarkReadDays).toBe(14);

    // Newly backfilled item remains unread immediately after backfill
    const article = testDb.db
      .prepare('SELECT read FROM articles WHERE feed_id = ?')
      .get(feedId) as { read: number };
    expect(article.read).toBe(0);
  });
});
