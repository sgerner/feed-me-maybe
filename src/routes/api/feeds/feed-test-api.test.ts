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

const pollerMocks = vi.hoisted(() => ({
  wakePoller: vi.fn(),
  scheduleNextPoll: vi.fn(),
}));
const fetcherMocks = vi.hoisted(() => ({
  fetchFeed: vi.fn(),
}));
const redditMocks = vi.hoisted(() => ({
  fetchRedditSource: vi.fn(),
  isRedditUrl: vi.fn(() => false),
  normalizeRedditUrl: vi.fn((url: string) => ({
    originalUrl: url,
    normalizedUrl: url,
    redditKind: 'subreddit',
    fetchUrl: `${url}.rss`,
    subreddit: 'rust',
  })),
}));
const proxyMocks = vi.hoisted(() => ({
  getConfiguredProxyBaseUrl: vi.fn<() => string | undefined>(() => undefined),
  hasConfiguredProxy: vi.fn(() => false),
}));

vi.mock('#lib/server/poller.ts', () => pollerMocks);
vi.mock('#lib/server/feed/fetcher.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/feed/fetcher.ts')>();
  return {
    ...actual,
    ...fetcherMocks,
  };
});
vi.mock('#lib/server/sources/reddit.ts', () => redditMocks);
vi.mock('#lib/server/proxy.ts', () => proxyMocks);

describe('POST /api/feeds/[id]/test and synchronous PATCH transport validation', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-feed-test-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    const { clearFeedPreviewCache } =
      await import('#lib/server/feed-preview.ts');
    clearFeedPreviewCache();
    pollerMocks.wakePoller.mockReset();
    pollerMocks.scheduleNextPoll.mockReset();
    fetcherMocks.fetchFeed.mockReset();
    redditMocks.fetchRedditSource.mockReset();
    redditMocks.isRedditUrl.mockReset().mockReturnValue(false);
    proxyMocks.getConfiguredProxyBaseUrl.mockReset().mockReturnValue(undefined);
    proxyMocks.hasConfiguredProxy.mockReset().mockReturnValue(false);
  });

  afterAll(() => {
    testDb.cleanup();
  });

  function requestEvent(
    method: string,
    body?: unknown,
    { sessionId = 'session-1', id = 'feed-1' } = {},
  ) {
    return {
      request: new Request(`http://localhost/api/feeds/${id}/test`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body:
          body === undefined
            ? undefined
            : typeof body === 'string'
              ? body
              : JSON.stringify(body),
      }),
      locals: { sessionId: sessionId || undefined },
      params: { id },
      url: new URL(`http://localhost/api/feeds/${id}/test`),
    } as never;
  }

  it('tests saved encrypted secrets and draft overrides without modifying SQLite, bypasses proxy for Basic Auth, and redacts secrets', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { protectFeedSecret } = await import('#lib/server/feed-auth.ts');
    const { POST } = await import('./[id]/test/+server');
    const db = getDb();
    const now = Date.now();

    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue(
      'https://proxy.example.com',
    );

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, use_proxy, error_count, last_error,
        poll_suspended_reason, auth_username, auth_password, cookie_header, user_agent,
        created_at, updated_at
      ) VALUES (?, ?, ?, 1, 1, 5, 'HTTP error 401', 'repeated_errors', ?, ?, ?, ?, ?, ?)`,
    ).run(
      'feed-lwn',
      'https://lwn.net/headlines/rss',
      'LWN.net Subscribers',
      'lwn_subscriber',
      protectFeedSecret('saved-secret-pass'),
      protectFeedSecret('sid=saved-cookie-val'),
      'CustomUA/1.0',
      now,
      now,
    );

    // 1. Reusing saved secrets bypasses proxy and returns HTTP 200 summary without touching SQLite
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://lwn.net/headlines/rss',
      format: 'rss',
      title: 'LWN.net',
      items: [
        { title: 'A', url: 'https://lwn.net/1', guid: '1' },
        { title: 'B', url: 'https://lwn.net/2', guid: '2' },
      ],
    });

    const okRes = await POST(requestEvent('POST', {}, { id: 'feed-lwn' }));
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody).toEqual({
      ok: true,
      httpStatus: 200,
      format: 'rss',
      itemCount: 2,
      title: 'LWN.net',
      usedProxy: false,
      proxyBypassedForAuth: true,
    });
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledWith(
      'https://lwn.net/headlines/rss',
      expect.objectContaining({
        discover: false,
        proxyBaseUrl: undefined,
        authorization: `Basic ${Buffer.from('lwn_subscriber:saved-secret-pass').toString('base64')}`,
        cookie: 'sid=saved-cookie-val',
        userAgent: 'CustomUA/1.0',
      }),
    );

    // SQLite remains untouched
    const rowAfterTest = db
      .prepare(
        'SELECT error_count, poll_suspended_reason, last_error FROM feeds WHERE id = ?',
      )
      .get('feed-lwn');
    expect(rowAfterTest).toEqual({
      error_count: 5,
      poll_suspended_reason: 'repeated_errors',
      last_error: 'HTTP error 401',
    });

    // 2. Draft password override returning 401 redacts secrets in error output
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: false,
      httpStatus: 401,
      items: [],
      error:
        'HTTP error 401 for https://lwn_subscriber:draft-secret-999@lwn.net/headlines/rss with draft-secret-999',
    });

    const failRes = await POST(
      requestEvent(
        'POST',
        { auth_password: 'draft-secret-999' },
        { id: 'feed-lwn' },
      ),
    );
    expect(failRes.status).toBe(422);
    const failBody = await failRes.json();
    expect(failBody.ok).toBe(false);
    expect(failBody.httpStatus).toBe(401);
    expect(JSON.stringify(failBody)).not.toContain('draft-secret-999');
    expect(JSON.stringify(failBody)).not.toContain('saved-secret-pass');
    expect(JSON.stringify(failBody)).not.toContain('saved-cookie-val');

    // 3. SSRF protection rejects private/loopback draft URLs
    const ssrfRes = await POST(
      requestEvent(
        'POST',
        { url: 'http://127.0.0.1:8080/private.xml' },
        { id: 'feed-lwn' },
      ),
    );
    expect(ssrfRes.status).toBe(400);
  });

  it('blocks invalid credentials, blocked proxy disable, and broken resume in PATCH /api/feeds/[id] with HTTP 422 while preserving poll_suspended_reason, and allows paused draft saves without live HTTP validation', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { protectFeedSecret, revealFeedSecret } =
      await import('#lib/server/feed-auth.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue(
      'https://proxy.example.com',
    );

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, use_proxy, error_count, last_error,
        poll_suspended_reason, auth_username, auth_password,
        created_at, updated_at
      ) VALUES (?, ?, ?, 1, 1, 5, 'HTTP error 401', 'repeated_errors', ?, ?, ?, ?)`,
    ).run(
      'feed-suspended',
      'https://private.example.com/rss',
      'Private Feed',
      'member',
      protectFeedSecret('old-pass'),
      now,
      now,
    );

    // 1. Saving invalid credentials returns 422 and preserves poll_suspended_reason and old password
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: false,
      httpStatus: 401,
      items: [],
      error: 'HTTP error 401',
    });

    const badCredRes = await PATCH(
      requestEvent(
        'PATCH',
        { auth_password: 'wrong-new-password' },
        { id: 'feed-suspended' },
      ),
    );
    expect(badCredRes.status).toBe(422);
    const badCredBody = await badCredRes.json();
    expect(badCredBody.httpStatus).toBe(401);
    expect(JSON.stringify(badCredBody)).not.toContain('wrong-new-password');

    const afterBadCred = db
      .prepare(
        'SELECT error_count, poll_suspended_reason, auth_password FROM feeds WHERE id = ?',
      )
      .get('feed-suspended') as {
      error_count: number;
      poll_suspended_reason: string | null;
      auth_password: string;
    };
    expect(afterBadCred.error_count).toBe(5);
    expect(afterBadCred.poll_suspended_reason).toBe('repeated_errors');
    expect(revealFeedSecret(afterBadCred.auth_password)).toBe('old-pass');

    // 2. Resuming suspended feed when upstream is still broken returns 422 and keeps suspension
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: false,
      httpStatus: 401,
      items: [],
      error: 'HTTP error 401',
    });
    const badResumeRes = await PATCH(
      requestEvent('PATCH', { enabled: true }, { id: 'feed-suspended' }),
    );
    expect(badResumeRes.status).toBe(422);
    const afterBadResume = db
      .prepare('SELECT poll_suspended_reason FROM feeds WHERE id = ?')
      .get('feed-suspended') as { poll_suspended_reason: string | null };
    expect(afterBadResume.poll_suspended_reason).toBe('repeated_errors');

    // 3. Disabling use_proxy on a blocked enabled feed returns 422 without falling back to proxy
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, use_proxy, error_count, last_error,
        poll_suspended_reason, created_at, updated_at
      ) VALUES (?, ?, ?, 1, 1, 3, 'HTTP error 403', 'repeated_errors', ?, ?)`,
    ).run(
      'feed-blocked-proxy',
      'https://blocked.example.com/rss',
      'Blocked Feed',
      now,
      now,
    );

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: false,
      httpStatus: 403,
      items: [],
      error: 'HTTP error 403',
    });

    const disableProxyRes = await PATCH(
      requestEvent('PATCH', { use_proxy: false }, { id: 'feed-blocked-proxy' }),
    );
    expect(disableProxyRes.status).toBe(422);
    expect(fetcherMocks.fetchFeed).toHaveBeenLastCalledWith(
      'https://blocked.example.com/rss',
      expect.objectContaining({
        discover: false,
        proxyBaseUrl: undefined,
      }),
    );
    const afterDisableProxy = db
      .prepare(
        'SELECT use_proxy, poll_suspended_reason FROM feeds WHERE id = ?',
      )
      .get('feed-blocked-proxy') as {
      use_proxy: number;
      poll_suspended_reason: string | null;
    };
    expect(afterDisableProxy).toEqual({
      use_proxy: 1,
      poll_suspended_reason: 'repeated_errors',
    });

    // 4. Paused feed (enabled === false) saves draft credentials and proxy toggle without live HTTP validation
    fetcherMocks.fetchFeed.mockClear();
    const pausedSaveRes = await PATCH(
      requestEvent(
        'PATCH',
        {
          enabled: false,
          auth_password: 'draft-paused-pass',
          use_proxy: false,
        },
        { id: 'feed-suspended' },
      ),
    );
    expect(pausedSaveRes.status).toBe(200);
    expect(fetcherMocks.fetchFeed).not.toHaveBeenCalled();
    const afterPausedSave = db
      .prepare(
        'SELECT enabled, use_proxy, poll_suspended_reason, auth_password FROM feeds WHERE id = ?',
      )
      .get('feed-suspended') as {
      enabled: number;
      use_proxy: number;
      poll_suspended_reason: string | null;
      auth_password: string;
    };
    expect(afterPausedSave.enabled).toBe(0);
    expect(afterPausedSave.use_proxy).toBe(0);
    expect(afterPausedSave.poll_suspended_reason).toBe('repeated_errors');
    expect(revealFeedSecret(afterPausedSave.auth_password)).toBe(
      'draft-paused-pass',
    );
  });
});
