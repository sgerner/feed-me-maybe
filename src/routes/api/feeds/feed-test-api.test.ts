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

  it('encrypts custom_headers on create/patch, rejects conflicts and forbidden headers, auto-clears on cross-origin URL change, redacts API responses, and omits from OPML export', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { revealFeedCustomHeaders } =
      await import('#lib/server/feed-auth.ts');
    const { exportOpml } = await import('#lib/server/opml.ts');
    const { GET: getFeeds, POST: createFeed } = await import('./+server');
    const { PATCH: patchFeed } = await import('./[id]/+server');
    const { POST: testFeed } = await import('./[id]/test/+server');
    const db = getDb();

    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue(
      'https://proxy.example.com',
    );

    // 1. Rejects forbidden header with 400
    const forbiddenRes = await createFeed(
      requestEvent('POST', {
        url: 'https://headers.example.com/rss.xml',
        custom_headers: 'Cookie: sid=123',
      }),
    );
    expect(forbiddenRes.status).toBe(400);
    expect(await forbiddenRes.json()).toMatchObject({
      field: 'custom_headers',
    });

    // 2. Rejects combining Basic Auth with custom Authorization header
    const conflictRes = await createFeed(
      requestEvent('POST', {
        url: 'https://headers.example.com/rss.xml',
        auth_username: 'alice',
        auth_password: 'demo-password',
        custom_headers: 'Authorization: Bearer demo-value-1',
      }),
    );
    expect(conflictRes.status).toBe(400);
    expect(await conflictRes.json()).toMatchObject({
      field: 'custom_headers',
    });

    // 3. Creates feed with custom_headers: bypasses proxy, stores v1: ciphertext, redacts response
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://headers.example.com/rss.xml',
      format: 'rss',
      title: 'Private API Feed',
      items: [
        {
          title: 'Item 1',
          link: 'https://headers.example.com/1',
          guid: '1',
        },
      ],
    });

    const createRes = await createFeed(
      requestEvent('POST', {
        url: 'https://headers.example.com/rss.xml',
        use_proxy: true,
        custom_headers: 'X-API-Key: demo-key-alpha\nX-Tenant: team-7',
      }),
    );
    expect(createRes.status).toBe(201);
    const createdBody = await createRes.json();
    expect(createdBody.feed.has_custom_headers).toBe(true);
    expect(createdBody.feed.custom_headers_unreadable).toBe(false);
    expect(createdBody.feed.custom_header_names).toEqual([
      'X-API-Key',
      'X-Tenant',
    ]);
    expect('custom_headers' in createdBody.feed).toBe(false);
    expect(JSON.stringify(createdBody)).not.toContain('demo-key-alpha');
    expect(JSON.stringify(createdBody)).not.toContain('v1:');

    expect(fetcherMocks.fetchFeed).toHaveBeenCalledWith(
      'https://headers.example.com/rss.xml',
      expect.objectContaining({
        proxyBaseUrl: undefined,
        customHeaders: {
          'X-API-Key': 'demo-key-alpha',
          'X-Tenant': 'team-7',
        },
      }),
    );

    const feedId = createdBody.feed.id as string;
    const storedRow = db
      .prepare('SELECT custom_headers FROM feeds WHERE id = ?')
      .get(feedId) as { custom_headers: string };
    expect(storedRow.custom_headers.startsWith('v1:')).toBe(true);
    expect(storedRow.custom_headers).not.toContain('demo-key-alpha');
    expect(revealFeedCustomHeaders(storedRow.custom_headers)).toEqual({
      'X-API-Key': 'demo-key-alpha',
      'X-Tenant': 'team-7',
    });

    // 4. GET /api/feeds omits raw values and returns metadata flags
    const listRes = await getFeeds(requestEvent('GET'));
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    const listed = listBody.feeds.find((f: { id: string }) => f.id === feedId);
    expect(listed.has_custom_headers).toBe(true);
    expect(listed.custom_header_names).toEqual(['X-API-Key', 'X-Tenant']);
    expect('custom_headers' in listed).toBe(false);
    expect(JSON.stringify(listBody)).not.toContain('demo-key-alpha');

    // 5. OPML export never includes custom_headers or secret values
    const opml = exportOpml();
    expect(opml).not.toContain('demo-key-alpha');
    expect(opml).not.toContain('custom_headers');
    expect(opml).not.toContain('X-API-Key');

    // 6. POST /api/feeds/[id]/test sends stored custom headers and bypasses proxy
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://headers.example.com/rss.xml',
      format: 'rss',
      title: 'Private API Feed',
      items: [],
    });
    const testRes = await testFeed(requestEvent('POST', {}, { id: feedId }));
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toMatchObject({
      ok: true,
      proxyBypassedForAuth: true,
    });
    expect(fetcherMocks.fetchFeed).toHaveBeenLastCalledWith(
      'https://headers.example.com/rss.xml',
      expect.objectContaining({
        proxyBaseUrl: undefined,
        customHeaders: {
          'X-API-Key': 'demo-key-alpha',
          'X-Tenant': 'team-7',
        },
      }),
    );

    // 7. PATCH cross-origin URL change auto-clears custom_headers
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://other-origin.example.com/rss.xml',
      format: 'rss',
      title: 'Other Origin Feed',
      items: [],
    });
    const moveRes = await patchFeed(
      requestEvent(
        'PATCH',
        { url: 'https://other-origin.example.com/rss.xml' },
        { id: feedId },
      ),
    );
    expect(moveRes.status).toBe(200);
    const movedBody = await moveRes.json();
    expect(movedBody.feed.has_custom_headers).toBe(false);
    expect(movedBody.feed.custom_header_names).toEqual([]);
    const rowAfterMove = db
      .prepare('SELECT custom_headers FROM feeds WHERE id = ?')
      .get(feedId) as { custom_headers: string };
    expect(rowAfterMove.custom_headers).toBe('');

    // 8. PATCH set + clear_custom_headers
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://other-origin.example.com/rss.xml',
      format: 'rss',
      title: 'Other Origin Feed',
      items: [],
    });
    const setRes = await patchFeed(
      requestEvent(
        'PATCH',
        { custom_headers: 'X-New-Header: demo-val-2' },
        { id: feedId },
      ),
    );
    expect(setRes.status).toBe(200);
    expect((await setRes.json()).feed.custom_header_names).toEqual([
      'X-New-Header',
    ]);

    // The JSON map form is saved too, not silently ignored
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://other-origin.example.com/rss.xml',
      format: 'rss',
      title: 'Other Origin Feed',
      items: [],
    });
    const mapRes = await patchFeed(
      requestEvent(
        'PATCH',
        { custom_headers: { 'X-Map-Header': 'demo-val-3' } },
        { id: feedId },
      ),
    );
    expect((await mapRes.json()).feed.custom_header_names).toEqual([
      'X-Map-Header',
    ]);

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://other-origin.example.com/rss.xml',
      format: 'rss',
      title: 'Other Origin Feed',
      items: [],
    });
    const clearRes = await patchFeed(
      requestEvent('PATCH', { clear_custom_headers: true }, { id: feedId }),
    );
    expect(clearRes.status).toBe(200);
    const clearedBody = await clearRes.json();
    expect(clearedBody.feed.has_custom_headers).toBe(false);
    expect(clearedBody.feed.custom_header_names).toEqual([]);
  });
});
