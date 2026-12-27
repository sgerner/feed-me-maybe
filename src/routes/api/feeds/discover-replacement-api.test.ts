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
import {
  protectFeedSecret,
  UNREADABLE_FEED_COOKIE_ERROR,
  UNREADABLE_FEED_CUSTOM_HEADERS_ERROR,
  UNREADABLE_FEED_PASSWORD_ERROR,
} from '#lib/server/feed-auth.ts';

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
const realtimeMocks = vi.hoisted(() => ({
  broadcast: vi.fn(),
}));
const webhookMocks = vi.hoisted(() => ({
  dispatchWebhookEvent: vi.fn().mockResolvedValue({
    queued: 0,
    failed: 0,
    deliveryIds: [],
    errors: [],
  }),
}));

vi.mock('$app/env', () => ({
  building: true,
  dev: true,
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
vi.mock('#lib/server/realtime.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/realtime.ts')>();
  return {
    ...actual,
    ...realtimeMocks,
  };
});
vi.mock('#lib/server/webhooks.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/webhooks.ts')>();
  return {
    ...actual,
    ...webhookMocks,
  };
});

import { PATCH as patchFeed } from './[id]/+server';
import { POST as discoverReplacementPost } from './[id]/discover-replacement/+server';

describe('POST /api/feeds/[id]/discover-replacement', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-discover-replacement-api-');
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
    realtimeMocks.broadcast.mockReset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  function insertFeed(
    overrides: Partial<{
      id: string;
      url: string;
      title: string;
      site_url: string | null;
      source_type: string;
      source_metadata: string;
      enabled: number;
      error_count: number;
      poll_suspended_reason: string | null;
      last_http_status: number | null;
      last_error: string | null;
      use_proxy: number;
      auth_username: string | null;
      auth_password: string | null;
      cookie_header: string | null;
      custom_headers: string | null;
      user_agent: string | null;
    }> = {},
  ) {
    const now = Date.now();
    const row = {
      id: 'feed-1',
      url: 'https://news.example.com/old-rss.xml',
      title: 'Example News',
      site_url: 'https://news.example.com',
      source_type: 'rss',
      source_metadata: '{}',
      enabled: 1,
      error_count: 10,
      poll_suspended_reason: 'gone_410',
      last_http_status: 410,
      last_error: 'HTTP 410 Gone',
      use_proxy: 0,
      auth_username: null,
      auth_password: null,
      cookie_header: null,
      custom_headers: null,
      user_agent: null,
      ...overrides,
    };
    testDb.db
      .prepare(
        `INSERT INTO feeds (
          id, url, title, site_url, source_type, source_metadata, enabled, error_count,
          poll_suspended_reason, last_http_status, last_error,
          use_proxy, auth_username, auth_password, cookie_header, custom_headers, user_agent,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.url,
        row.title,
        row.site_url,
        row.source_type,
        row.source_metadata,
        row.enabled,
        row.error_count,
        row.poll_suspended_reason,
        row.last_http_status,
        row.last_error,
        row.use_proxy,
        row.auth_username,
        row.auth_password,
        row.cookie_header,
        row.custom_headers,
        row.user_agent,
        now,
        now,
      );
  }

  function callDiscover(id = 'feed-1', sessionId: string | null = 'session-1') {
    return discoverReplacementPost({
      locals: { sessionId: sessionId ?? undefined },
      params: { id },
      request: new Request(
        `http://localhost/api/feeds/${id}/discover-replacement`,
        { method: 'POST' },
      ),
      url: new URL(`http://localhost/api/feeds/${id}/discover-replacement`),
    } as Parameters<typeof discoverReplacementPost>[0]);
  }

  function callPatch(
    id: string,
    body: Record<string, unknown>,
    sessionId: string | null = 'session-1',
  ) {
    return patchFeed({
      locals: { sessionId: sessionId ?? undefined },
      params: { id },
      request: new Request(`http://localhost/api/feeds/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      url: new URL(`http://localhost/api/feeds/${id}`),
    } as Parameters<typeof patchFeed>[0]);
  }

  it('requires authentication and returns 404 for unknown feed IDs', async () => {
    const unauth = await callDiscover('feed-1', null);
    expect(unauth.status).toBe(401);

    const missing = await callDiscover('missing-feed');
    expect(missing.status).toBe(404);
  });

  it('probes site_url, excludes the current broken URL, caches the replacement, and clears suspension on PATCH', async () => {
    insertFeed({
      id: 'feed-1',
      url: 'https://news.example.com/old-rss.xml',
      site_url: 'https://news.example.com/blog',
      error_count: 10,
      poll_suspended_reason: 'gone_410',
    });

    const newFeedFetchResult = {
      success: true,
      subscriptionUrl: 'https://news.example.com/atom.xml',
      title: 'New Atom Feed',
      description: 'Fresh stories',
      link: 'https://news.example.com',
      format: 'atom' as const,
      items: [
        {
          guid: 'post-1',
          title: 'Hello world',
          url: 'https://news.example.com/posts/1',
          publishedAt: new Date(),
          categories: [],
        },
      ],
    };

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://news.example.com/old-rss.xml',
      title: 'Old RSS',
      format: 'rss',
      items: [],
      discoveredFeeds: [
        {
          url: 'https://news.example.com/old-rss.xml',
          linkTitle: 'Old RSS',
          format: 'rss',
          fetchResult: {
            success: true,
            subscriptionUrl: 'https://news.example.com/old-rss.xml',
            title: 'Old RSS',
            format: 'rss',
            items: [],
          },
        },
        {
          url: 'https://news.example.com/atom.xml',
          linkTitle: 'New Atom Feed',
          format: 'atom',
          fetchResult: newFeedFetchResult,
        },
      ],
    });

    const res = await callDiscover('feed-1');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.discoveryUrl).toBe('https://news.example.com/blog');
    expect(data.candidates).toHaveLength(1);
    expect(data.candidates[0]).toMatchObject({
      url: 'https://news.example.com/atom.xml',
      title: 'New Atom Feed',
      alreadySubscribed: false,
    });

    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledWith(
      'https://news.example.com/blog',
      expect.objectContaining({ discover: true }),
    );

    // Saving the chosen replacement through PATCH reuses the preview cache
    // without triggering duplicate upstream fetches, and clears suspension state.
    const patchRes = await callPatch('feed-1', {
      url: 'https://news.example.com/atom.xml',
    });
    expect(patchRes.status, await patchRes.clone().text()).toBe(200);
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);

    const updated = testDb.db
      .prepare(
        'SELECT url, error_count, poll_suspended_reason FROM feeds WHERE id = ?',
      )
      .get('feed-1') as {
      url: string;
      error_count: number;
      poll_suspended_reason: string | null;
    };
    expect(updated).toEqual({
      url: 'https://news.example.com/atom.xml',
      error_count: 0,
      poll_suspended_reason: null,
    });
  });

  it('falls back to the HTTP origin of feeds.url when site_url is blank or invalid', async () => {
    insertFeed({
      id: 'feed-blank',
      url: 'https://fallback.example.org/feeds/retired.xml',
      site_url: '',
      poll_suspended_reason: 'error_limit',
    });
    insertFeed({
      id: 'feed-invalid',
      url: 'https://fallback.example.org/feeds/also-retired.xml',
      site_url: 'http://127.0.0.1/private',
      poll_suspended_reason: 'error_limit',
    });

    fetcherMocks.fetchFeed.mockResolvedValue({
      success: true,
      subscriptionUrl: 'https://fallback.example.org/feed.xml',
      title: 'Fallback Feed',
      format: 'rss',
      items: [],
    });

    const blankRes = await callDiscover('feed-blank');
    expect(blankRes.status).toBe(200);
    const blankData = await blankRes.json();
    expect(blankData.discoveryUrl).toBe('https://fallback.example.org/');
    expect(blankData.candidates.map((c: { url: string }) => c.url)).toEqual([
      'https://fallback.example.org/feed.xml',
    ]);

    const invalidRes = await callDiscover('feed-invalid');
    expect(invalidRes.status).toBe(200);
    const invalidData = await invalidRes.json();
    expect(invalidData.discoveryUrl).toBe('https://fallback.example.org/');
    expect(invalidData.candidates.map((c: { url: string }) => c.url)).toEqual([
      'https://fallback.example.org/feed.xml',
    ]);
  });

  it('marks candidates matching another subscription as alreadySubscribed and PATCH rejects them with 409', async () => {
    insertFeed({
      id: 'feed-broken',
      url: 'https://multi.example.com/old.xml',
      site_url: 'https://multi.example.com',
      poll_suspended_reason: 'gone_410',
    });
    insertFeed({
      id: 'feed-other',
      url: 'https://multi.example.com/comments.xml',
      site_url: 'https://multi.example.com',
      error_count: 0,
      poll_suspended_reason: null,
    });

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://multi.example.com/comments.xml',
      title: 'Comments',
      format: 'rss',
      items: [],
      discoveredFeeds: [
        {
          url: 'https://multi.example.com/comments.xml',
          linkTitle: 'Comments',
          format: 'rss',
          fetchResult: {
            success: true,
            subscriptionUrl: 'https://multi.example.com/comments.xml',
            title: 'Comments',
            format: 'rss',
            items: [],
          },
        },
        {
          url: 'https://multi.example.com/posts.xml',
          linkTitle: 'All Posts',
          format: 'atom',
          fetchResult: {
            success: true,
            subscriptionUrl: 'https://multi.example.com/posts.xml',
            title: 'All Posts',
            format: 'atom',
            items: [],
          },
        },
      ],
    });

    const res = await callDiscover('feed-broken');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.candidates).toHaveLength(2);
    expect(data.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: 'https://multi.example.com/comments.xml',
          alreadySubscribed: true,
        }),
        expect.objectContaining({
          url: 'https://multi.example.com/posts.xml',
          alreadySubscribed: false,
        }),
      ]),
    );

    const dupPatch = await callPatch('feed-broken', {
      url: 'https://multi.example.com/comments.xml',
      discover: false,
    });
    expect(dupPatch.status).toBe(409);
  });

  it('never forwards stored Basic Auth or Cookie credentials to a different-origin site_url, and clears them when saving cross-origin', async () => {
    const encryptedPass = protectFeedSecret('secret-token-value');
    const encryptedCookie = protectFeedSecret('sid=session-cookie-value');
    insertFeed({
      id: 'feed-auth',
      url: 'https://private.example.com/old.xml',
      site_url: 'https://moved.other-example.org',
      poll_suspended_reason: 'gone_410',
      auth_username: 'reader',
      auth_password: encryptedPass,
      cookie_header: encryptedCookie,
      user_agent: 'CustomReader/1.0',
    });

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://moved.other-example.org/feed.xml',
      title: 'Moved Feed',
      format: 'rss',
      items: [],
    });

    const res = await callDiscover('feed-auth');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.candidates).toHaveLength(1);
    expect(data.candidates[0].url).toBe(
      'https://moved.other-example.org/feed.xml',
    );

    // Verify no call to fetchFeed received authorization or cookie headers,
    // while non-sensitive userAgent was preserved.
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);
    const options = (fetcherMocks.fetchFeed.mock.calls[0]?.[1] ?? {}) as Record<
      string,
      unknown
    >;
    expect(options.authorization).toBeUndefined();
    expect(options.cookie).toBeUndefined();
    expect(options.userAgent).toBe('CustomReader/1.0');

    // Saving the cross-origin replacement through PATCH clears stored secrets
    // and reuses the preview cache.
    const patchRes = await callPatch('feed-auth', {
      url: 'https://moved.other-example.org/feed.xml',
    });
    expect(patchRes.status).toBe(200);
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);

    const saved = testDb.db
      .prepare(
        'SELECT url, auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE id = ?',
      )
      .get('feed-auth') as {
      url: string;
      auth_username: string | null;
      auth_password: string | null;
      cookie_header: string | null;
      user_agent: string | null;
    };
    expect(saved.url).toBe('https://moved.other-example.org/feed.xml');
    expect(saved.auth_username || '').toBe('');
    expect(saved.auth_password || '').toBe('');
    expect(saved.cookie_header || '').toBe('');
    expect(saved.user_agent).toBe('CustomReader/1.0');
  });

  it('forwards stored credentials only when site_url shares the same origin as feeds.url', async () => {
    const encryptedPass = protectFeedSecret('same-origin-pass');
    const encryptedCookie = protectFeedSecret('sid=same-origin-cookie');
    insertFeed({
      id: 'feed-same-origin',
      url: 'https://members.example.com/old.xml',
      site_url: 'https://members.example.com/home',
      poll_suspended_reason: 'error_limit',
      auth_username: 'member',
      auth_password: encryptedPass,
      cookie_header: encryptedCookie,
    });

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://members.example.com/new.xml',
      title: 'Members Feed',
      format: 'rss',
      items: [],
    });

    const res = await callDiscover('feed-same-origin');
    expect(res.status).toBe(200);
    const firstCallOptions = (fetcherMocks.fetchFeed.mock.calls[0]?.[1] ??
      {}) as Record<string, unknown>;
    expect(typeof firstCallOptions.authorization).toBe('string');
    expect(firstCallOptions.cookie).toBe('sid=same-origin-cookie');
  });

  it('fails closed with HTTP 422 and zero fetchFeed calls when same-origin stored credentials cannot decrypt', async () => {
    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue(
      'https://proxy.example.com',
    );
    proxyMocks.hasConfiguredProxy.mockReturnValue(true);

    const unreadableCases = [
      {
        id: 'feed-unreadable-password',
        overrides: {
          auth_username: 'member',
          auth_password: 'v1:bad:corrupted-password-ciphertext',
        },
        expectedError: UNREADABLE_FEED_PASSWORD_ERROR,
        expectedField: 'auth_password',
      },
      {
        id: 'feed-unreadable-cookie',
        overrides: {
          cookie_header: 'v1:bad:corrupted-cookie-ciphertext',
        },
        expectedError: UNREADABLE_FEED_COOKIE_ERROR,
        expectedField: 'cookie_header',
      },
      {
        id: 'feed-unreadable-custom-headers',
        overrides: {
          custom_headers: 'v1:bad:corrupted-custom-headers-ciphertext',
        },
        expectedError: UNREADABLE_FEED_CUSTOM_HEADERS_ERROR,
        expectedField: 'custom_headers',
      },
    ] as const;

    for (const testCase of unreadableCases) {
      insertFeed({
        id: testCase.id,
        url: `https://members.example.com/${testCase.id}.xml`,
        site_url: 'https://members.example.com/home',
        use_proxy: 1,
        ...testCase.overrides,
      });

      const res = await callDiscover(testCase.id);
      expect(res.status).toBe(422);
      const data = await res.json();
      expect(data).toEqual({
        error: testCase.expectedError,
        field: testCase.expectedField,
      });
    }

    expect(fetcherMocks.fetchFeed).not.toHaveBeenCalled();
  });

  it('clears proxyBaseUrl and disables proxy fallback on same-origin discovery with readable credentials and use_proxy enabled', async () => {
    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue(
      'https://proxy.example.com',
    );
    proxyMocks.hasConfiguredProxy.mockReturnValue(true);

    insertFeed({
      id: 'feed-auth-proxy-blocked',
      url: 'https://members.example.com/old.xml',
      site_url: 'https://members.example.com/home',
      use_proxy: 1,
      auth_username: 'member',
      auth_password: protectFeedSecret('same-origin-pass'),
    });

    // Return a proxy-eligible HTTP 403 to verify proxy fallback does not trigger.
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: false,
      error: 'HTTP 403 Forbidden',
      httpStatus: 403,
      items: [],
    });

    const failedRes = await callDiscover('feed-auth-proxy-blocked');
    expect(failedRes.status).toBe(422);
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);
    const failedCallOptions = (fetcherMocks.fetchFeed.mock.calls[0]?.[1] ??
      {}) as Record<string, unknown>;
    expect(failedCallOptions.proxyBaseUrl).toBeUndefined();
    expect(typeof failedCallOptions.authorization).toBe('string');

    // When discovery succeeds, preview cache is keyed with effective proxyBaseUrl (undefined).
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://members.example.com/new.xml',
      title: 'Members Feed',
      format: 'rss',
      items: [],
    });

    const okRes = await callDiscover('feed-auth-proxy-blocked');
    expect(okRes.status).toBe(200);
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(2);
    const okCallOptions = (fetcherMocks.fetchFeed.mock.calls[1]?.[1] ??
      {}) as Record<string, unknown>;
    expect(okCallOptions.proxyBaseUrl).toBeUndefined();

    const { getCachedFeedPreview } =
      await import('#lib/server/feed-preview.ts');
    const { buildFeedAuthCacheFingerprint, resolvePlainFeedOutboundHeaders } =
      await import('#lib/server/feed-auth.ts');
    const authFingerprint = buildFeedAuthCacheFingerprint(
      resolvePlainFeedOutboundHeaders({
        authUsername: 'member',
        authPassword: 'same-origin-pass',
      }),
    );
    expect(
      getCachedFeedPreview(
        'https://members.example.com/new.xml',
        undefined,
        Date.now(),
        authFingerprint,
      ),
    ).not.toBeNull();
    expect(
      getCachedFeedPreview(
        'https://members.example.com/new.xml',
        'https://proxy.example.com',
        Date.now(),
        authFingerprint,
      ),
    ).toBeNull();

    // Also verify a feed with only auth_username stored still blocks proxy routing.
    insertFeed({
      id: 'feed-username-only-proxy-blocked',
      url: 'https://members.example.com/old-user.xml',
      site_url: 'https://members.example.com/home',
      use_proxy: 1,
      auth_username: 'member-only',
    });

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: false,
      error: 'HTTP 403 Forbidden',
      httpStatus: 403,
      items: [],
    });

    const userOnlyRes = await callDiscover('feed-username-only-proxy-blocked');
    expect(userOnlyRes.status).toBe(422);
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(3);
    const userOnlyCallOptions = (fetcherMocks.fetchFeed.mock.calls[2]?.[1] ??
      {}) as Record<string, unknown>;
    expect(userOnlyCallOptions.proxyBaseUrl).toBeUndefined();
  });

  it('still runs cross-origin discovery without forwarding credentials when stored secrets cannot decrypt', async () => {
    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue(
      'https://proxy.example.com',
    );
    proxyMocks.hasConfiguredProxy.mockReturnValue(true);

    insertFeed({
      id: 'feed-cross-origin-unreadable',
      url: 'https://private.example.com/old.xml',
      site_url: 'https://moved.other-example.org',
      use_proxy: 1,
      auth_username: 'member',
      auth_password: 'v1:bad:corrupted-password-ciphertext',
      cookie_header: 'v1:bad:corrupted-cookie-ciphertext',
      custom_headers: 'v1:bad:corrupted-custom-headers-ciphertext',
      user_agent: 'CustomReader/2.0',
    });

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://moved.other-example.org/feed.xml',
      title: 'Moved Feed',
      format: 'rss',
      items: [],
    });

    const res = await callDiscover('feed-cross-origin-unreadable');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.candidates).toHaveLength(1);
    expect(data.candidates[0].url).toBe(
      'https://moved.other-example.org/feed.xml',
    );

    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);
    const options = (fetcherMocks.fetchFeed.mock.calls[0]?.[1] ?? {}) as Record<
      string,
      unknown
    >;
    expect(options.authorization).toBeUndefined();
    expect(options.cookie).toBeUndefined();
    expect(options.customHeaders).toBeUndefined();
    expect(options.userAgent).toBe('CustomReader/2.0');
    expect(options.proxyBaseUrl).toBe('https://proxy.example.com');
  });

  it('returns empty candidates when discovery only finds the current broken URL, and 422 when site discovery fails', async () => {
    insertFeed({
      id: 'feed-only-self',
      url: 'https://self.example.com/rss.xml',
      site_url: 'https://self.example.com',
      poll_suspended_reason: 'gone_410',
    });

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://self.example.com/rss.xml',
      title: 'Same Old Feed',
      format: 'rss',
      items: [],
    });

    const selfRes = await callDiscover('feed-only-self');
    expect(selfRes.status).toBe(200);
    const selfData = await selfRes.json();
    expect(selfData.candidates).toEqual([]);

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: false,
      error: 'HTTP 503 Service Unavailable',
      httpStatus: 503,
      items: [],
    });

    const failRes = await callDiscover('feed-only-self');
    expect(failRes.status).toBe(422);
    const failData = await failRes.json();
    expect(failData.error).toContain('503');
    expect(failData.httpStatus).toBe(503);
  });

  it('rejects web_scrape feeds with HTTP 400 without running discovery or caching a preview', async () => {
    insertFeed({
      id: 'feed-web-scrape',
      url: 'https://scrape.example.com/releases',
      site_url: 'https://scrape.example.com',
      source_type: 'web_scrape',
      source_metadata: JSON.stringify({
        item_selector: '.entry',
        title_selector: 'h2',
        link_selector: 'h2 a',
      }),
      poll_suspended_reason: 'error_limit',
      error_count: 10,
      last_error: 'Selector matched 0 items',
    });

    const res = await callDiscover('feed-web-scrape');
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toMatch(/web scrape/i);
    expect(fetcherMocks.fetchFeed).not.toHaveBeenCalled();

    const { getCachedFeedPreview } =
      await import('#lib/server/feed-preview.ts');
    const { buildFeedAuthCacheFingerprint, resolvePlainFeedOutboundHeaders } =
      await import('#lib/server/feed-auth.ts');
    const authFingerprint = buildFeedAuthCacheFingerprint(
      resolvePlainFeedOutboundHeaders({}),
    );
    expect(
      getCachedFeedPreview(
        'https://scrape.example.com',
        undefined,
        Date.now(),
        authFingerprint,
      ),
    ).toBeNull();
  });
});
