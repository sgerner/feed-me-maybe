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
import dns from 'node:dns/promises';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { getDb } from '#lib/server/db/index.ts';
import { BROWSER_USER_AGENT, SafeFetchError } from '#lib/server/network.ts';
import { POST } from './+server';

describe('POST /api/reddit/comments', () => {
  let testDb: TestDbHandle;
  const originalProxyBase = process.env.PROXY_BASE_URL;
  const originalRedditBase = process.env.REDDIT_BASE_URL;
  const originalRedditUa = process.env.REDDIT_USER_AGENT;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-reddit-comments-api-');
  });

  beforeEach(() => {
    testDb.reset();
    process.env.PROXY_BASE_URL = '';
    process.env.REDDIT_BASE_URL = '';
    process.env.REDDIT_USER_AGENT = 'test:reddit-comments:v1.0';
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
    if (originalProxyBase === undefined) delete process.env.PROXY_BASE_URL;
    else process.env.PROXY_BASE_URL = originalProxyBase;
    if (originalRedditBase === undefined) delete process.env.REDDIT_BASE_URL;
    else process.env.REDDIT_BASE_URL = originalRedditBase;
    if (originalRedditUa === undefined) delete process.env.REDDIT_USER_AGENT;
    else process.env.REDDIT_USER_AGENT = originalRedditUa;
  });

  function sendPost(url: unknown) {
    return POST({
      request: new Request('http://localhost/api/reddit/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      }),
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof POST>[0]);
  }

  const validCommentsPayload = JSON.stringify([
    { kind: 'Listing', data: { children: [] } },
    {
      kind: 'Listing',
      data: {
        children: [
          {
            kind: 't1',
            data: {
              id: 'c1',
              author: 'alice',
              body: 'Hello world',
              score: 10,
              created_utc: 1700000000,
              replies: '',
            },
          },
        ],
      },
    },
  ]);

  it.each([
    'https://notreddit.com/r/sveltejs/comments/abc/post/',
    'https://reddit.com.evil.example/r/sveltejs/comments/abc/post/',
    'https://example.com/path?url=https://www.reddit.com/r/sveltejs/comments/abc/post/',
  ])('rejects lookalike host %s with 400 Not a Reddit URL', async (url) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await sendPost(url);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Not a Reddit URL' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    'https://www.reddit.com:99999/r/sveltejs/comments/abc/post/',
    'http://reddit.com:bad/r/sveltejs/comments/abc/post/',
    'reddit.com/r/sveltejs/comments/abc/post/',
  ])('rejects malformed Reddit URL %s with 400 Invalid URL', async (url) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await sendPost(url);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid URL' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to old.reddit.com on 403 and then browser User-Agent when old.reddit.com also fails', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('Blocked', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(validCommentsPayload, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const oldFallbackRes = await sendPost(
      'https://www.reddit.com/r/sveltejs/comments/abc123/post/',
    );
    expect(oldFallbackRes.status).toBe(200);
    expect((await oldFallbackRes.json()).comments).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://www.reddit.com/r/sveltejs/comments/abc123/post.json',
    );
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://old.reddit.com/r/sveltejs/comments/abc123/post.json',
    );
    expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({
      'User-Agent': 'test:reddit-comments:v1.0',
    });

    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        new Response('Blocked', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('Not found on old', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(validCommentsPayload, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

    const browserFallbackRes = await sendPost(
      'https://www.reddit.com/r/sveltejs/comments/abc123/post/',
    );
    expect(browserFallbackRes.status).toBe(200);
    expect((await browserFallbackRes.json()).comments).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][0]).toBe(
      'https://www.reddit.com/r/sveltejs/comments/abc123/post.json',
    );
    expect(fetchMock.mock.calls[2][1]?.headers).toMatchObject({
      'User-Agent': BROWSER_USER_AGENT,
    });
  });

  it('keeps the primary 403 status when all fallbacks fail and passes raw caught errors to recordAppError', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('Blocked', { status: 403 }))
      .mockResolvedValueOnce(new Response('Old missing', { status: 404 }))
      .mockResolvedValueOnce(new Response('Upstream down', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    const failedFallbackRes = await sendPost(
      'https://www.reddit.com/r/sveltejs/comments/abc123/post/',
    );
    expect(failedFallbackRes.status).toBe(502);
    expect(await failedFallbackRes.json()).toEqual({
      error: 'Reddit returned HTTP 403',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    fetchMock.mockReset();
    fetchMock.mockRejectedValueOnce(
      new SafeFetchError(
        'Remote response has an unsupported content type',
        'unsupported_content_type',
      ),
    );

    const caughtErrRes = await sendPost(
      'https://www.reddit.com/r/sveltejs/comments/abc123/post/',
    );
    expect(caughtErrRes.status).toBe(502);
    expect(await caughtErrRes.json()).toEqual({
      error: 'Remote response has an unsupported content type',
    });

    const latestLog = getDb()
      .prepare(
        'SELECT source, message, details FROM app_error_logs ORDER BY created_at DESC, rowid DESC LIMIT 1',
      )
      .get() as { source: string; message: string; details: string };
    expect(latestLog.source).toBe('api.reddit.comments');
    expect(latestLog.message).toBe(
      'Remote response has an unsupported content type',
    );
    expect(JSON.parse(latestLog.details)).toMatchObject({
      errorName: 'SafeFetchError',
    });
  });

  it('forwards validated sort parameter, returns moreCount and threadUrl, and rejects invalid sorts with 400', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            kind: 'Listing',
            data: {
              children: [
                {
                  kind: 't3',
                  data: { permalink: '/r/rust/comments/post1/thread_title/' },
                },
              ],
            },
          },
          {
            kind: 'Listing',
            data: {
              children: [
                {
                  kind: 'more',
                  data: { id: 'm1', count: 3, children: ['a', 'b', 'c'] },
                },
              ],
            },
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const badSortRes = await POST({
      request: new Request('http://localhost/api/reddit/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://www.reddit.com/r/rust/comments/post1/thread_title/',
          sort: 'bogus',
        }),
      }),
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof POST>[0]);
    expect(badSortRes.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    const okRes = await POST({
      request: new Request('http://localhost/api/reddit/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://www.reddit.com/r/rust/comments/post1/thread_title/',
          sort: 'qa',
        }),
      }),
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof POST>[0]);
    expect(okRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://www.reddit.com/r/rust/comments/post1/thread_title.json?sort=qa',
      expect.any(Object),
    );
    await expect(okRes.json()).resolves.toEqual({
      comments: [],
      moreCount: 3,
      threadUrl: 'https://www.reddit.com/r/rust/comments/post1/thread_title/',
    });
  });
});
