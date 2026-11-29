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

vi.mock('#lib/server/feed/fetcher.ts', () => ({
  fetchFeed: vi.fn(),
}));
vi.mock('#lib/server/sources/reddit.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/sources/reddit.ts')>();
  return {
    ...actual,
    fetchRedditSource: vi.fn(),
  };
});
vi.mock('#lib/server/proxy.ts', () => ({
  getConfiguredProxyBaseUrl: () => 'https://proxy.example.workers.dev',
}));
vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
}));

import { GET, POST } from './+server';

describe('POST /api/feeds discovery timeout budgets', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-feeds-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { fetchRedditSource } = await import('#lib/server/sources/reddit.ts');
    const { clearDiscoveryCache } =
      await import('#lib/server/feed-management.ts');
    clearDiscoveryCache();
    vi.mocked(fetchFeed).mockReset();
    vi.mocked(fetchRedditSource).mockReset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('gives proxy discovery an independent non-aborted timeout after direct discovery times out', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    vi.mocked(fetchFeed)
      .mockImplementationOnce(async (_url, opts) => {
        expect(opts?.deadline?.aborted).toBe(false);
        // Simulate direct timeout exhausting the direct deadline signal.
        return { success: false, items: [], error: 'The operation timed out' };
      })
      .mockImplementationOnce(async (url, opts) => {
        expect(opts?.proxyBaseUrl).toBe('https://proxy.example.workers.dev');
        expect(opts?.deadline?.aborted).toBe(false);
        return {
          success: true,
          subscriptionUrl: url,
          title: 'Proxied Feed',
          items: [],
        };
      });

    const response = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com/feed/?rss' }),
      }),
    } as Parameters<typeof POST>[0]);

    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      feed: { url: string; use_proxy: number; title: string };
    };
    expect(body.feed.url).toBe('https://example.com/feed/?rss');
    expect(body.feed.use_proxy).toBe(1);
    expect(body.feed.title).toBe('Proxied Feed');
    expect(fetchFeed).toHaveBeenCalledTimes(2);
  });

  it('gives Reddit proxy discovery an independent non-aborted timeout after direct Reddit validation fails', async () => {
    const { fetchRedditSource } = await import('#lib/server/sources/reddit.ts');
    vi.mocked(fetchRedditSource)
      .mockImplementationOnce(async (_source, opts) => {
        expect(opts?.deadline?.aborted).toBe(false);
        return { success: false, items: [], error: 'Timed out' };
      })
      .mockImplementationOnce(async (_source, opts) => {
        expect(opts?.proxyBaseUrl).toBe('https://proxy.example.workers.dev');
        expect(opts?.deadline?.aborted).toBe(false);
        return {
          success: true,
          items: [],
          title: 'r/codex',
        };
      });

    const response = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://sh.reddit.com/r/codex/best' }),
      }),
    } as Parameters<typeof POST>[0]);

    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      feed: { source_type: string; use_proxy: number };
    };
    expect(body.feed.source_type).toBe('reddit');
    expect(body.feed.use_proxy).toBe(1);
    expect(fetchRedditSource).toHaveBeenCalledTimes(2);
  });

  it('rejects duplicate canonical and legacy Reddit URLs with 409 before discovery while allowing distinct listings', async () => {
    const { fetchRedditSource } = await import('#lib/server/sources/reddit.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    vi.mocked(fetchRedditSource).mockResolvedValueOnce({
      success: true,
      items: [],
      title: 'r/selfhosted',
    });

    const createRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://old.reddit.com/r/selfhosted/' }),
      }),
    } as Parameters<typeof POST>[0]);

    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as {
      feed: { url: string; source_type: string };
    };
    expect(createdBody.feed).toMatchObject({
      url: 'https://www.reddit.com/r/selfhosted',
      source_type: 'reddit',
    });
    expect(fetchRedditSource).toHaveBeenCalledTimes(1);

    vi.mocked(fetchRedditSource).mockClear();
    for (const duplicateVariant of [
      'https://reddit.com/r/selfhosted',
      'https://www.reddit.com/r/selfhosted.rss',
      'https://www.reddit.com/r/selfhosted/new',
      'https://sh.reddit.com/r/selfhosted/new.json',
    ]) {
      const dupRes = await POST({
        locals: { sessionId: 'sess-1' },
        request: new Request('http://localhost/api/feeds', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: duplicateVariant }),
        }),
      } as Parameters<typeof POST>[0]);
      expect(dupRes.status).toBe(409);
      expect(await dupRes.json()).toEqual({
        error: 'Feed URL already exists',
        field: 'url',
      });
    }
    expect(fetchRedditSource).not.toHaveBeenCalled();

    // Distinct non-new listing succeeds
    vi.mocked(fetchRedditSource).mockResolvedValueOnce({
      success: true,
      items: [],
      title: 'r/selfhosted top',
    });
    const topRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://www.reddit.com/r/selfhosted/top?t=week',
        }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(topRes.status).toBe(201);

    // Also matches legacy uncanonicalized source_type = 'reddit' rows without startup mutation
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, source_type, source_metadata, created_at, updated_at
      ) VALUES (?, ?, ?, 'reddit', ?, ?, ?)`,
    ).run(
      'legacy-linux-row',
      'https://www.reddit.com/r/linux/new.rss',
      'r/linux',
      '{}',
      now,
      now,
    );
    vi.mocked(fetchRedditSource).mockClear();

    const legacyDupRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://reddit.com/r/linux' }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(legacyDupRes.status).toBe(409);
    expect(fetchRedditSource).not.toHaveBeenCalled();
  });

  it('persists validated items, ETag, and Last-Modified on POST /api/feeds without queueing a duplicate fetch job and reports grouped counts in GET /api/feeds', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://example.com/initial.xml',
      title: 'Initial Feed',
      description: 'Initial Desc',
      link: 'https://example.com',
      imageUrl: 'https://example.com/icon.png',
      etag: '"initial-etag"',
      lastModified: 'Wed, 21 Oct 2026 07:28:00 GMT',
      items: [
        {
          guid: 'init-1',
          url: 'https://example.com/posts/1',
          title: 'First Initial Post',
          summary: 'Summary 1',
          content: '<p>Body 1</p>',
          categories: ['news'],
        },
        {
          guid: 'init-2',
          url: 'https://example.com/posts/2',
          title: 'Second Initial Post',
          summary: 'Summary 2',
          content: '<p>Body 2</p>',
          categories: ['tech'],
        },
      ],
    });

    const createRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com/initial.xml' }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      feed: {
        id: string;
        etag: string;
        last_modified_header: string;
        last_fetch_status: string;
      };
    };
    expect(created.feed.etag).toBe('"initial-etag"');
    expect(created.feed.last_modified_header).toBe(
      'Wed, 21 Oct 2026 07:28:00 GMT',
    );
    expect(created.feed.last_fetch_status).toBe('success');

    // Initial articles ingested directly without queueing a duplicate feed_fetch job
    expect(
      db
        .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
        .pluck()
        .get(created.feed.id),
    ).toBe(2);
    expect(
      db
        .prepare("SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch'")
        .pluck()
        .get(),
    ).toBe(0);

    // Mark one article saved and one article rejected, plus add a paused feed with unread item
    db.prepare(
      "UPDATE articles SET saved = 1 WHERE feed_id = ? AND guid = 'init-1'",
    ).run(created.feed.id);
    db.prepare(
      "UPDATE articles SET rejected = 1 WHERE feed_id = ? AND guid = 'init-2'",
    ).run(created.feed.id);
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('paused-f', 'https://paused.example/rss', 'Paused Feed', now, now);
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, read, hidden, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?)',
    ).run(
      'paused-art',
      'paused-f',
      'https://paused.example/1',
      'Paused Unread',
      now,
      now,
      now,
    );

    const listRes = await GET({
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof GET>[0]);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      feeds: Array<{
        id: string;
        unread_count: number;
        saved_count: number;
        health: { status: string };
      }>;
      totalUnread: number;
    };
    const activeFeed = listed.feeds.find((f) => f.id === created.feed.id)!;
    expect(activeFeed.unread_count).toBe(1); // Rejected article excluded from unread_count
    expect(activeFeed.saved_count).toBe(1);
    expect(activeFeed.health.status).toBe('healthy');
    expect(listed.totalUnread).toBe(1); // Paused feed excluded from totalUnread
  });

  it('returns working candidates without creating a subscription when a webpage declares multiple feeds, then creates the chosen feed with title and category', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    const postsResult = {
      success: true,
      subscriptionUrl: 'https://blog.example.com/posts.xml',
      title: 'Blog Posts',
      format: 'rss' as const,
      items: [
        {
          guid: 'post-1',
          url: 'https://blog.example.com/1',
          title: 'Post 1',
          categories: [],
        },
      ],
    };
    const commentsResult = {
      success: true,
      subscriptionUrl: 'https://blog.example.com/comments.atom',
      title: 'Blog Comments',
      format: 'atom' as const,
      items: [],
    };

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...postsResult,
      discoveredFeeds: [
        {
          url: 'https://blog.example.com/posts.xml',
          linkTitle: 'Posts',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: postsResult,
        },
        {
          url: 'https://blog.example.com/comments.atom',
          linkTitle: 'Comments',
          mimeType: 'application/atom+xml',
          format: 'atom',
          fetchResult: commentsResult,
        },
      ],
    });

    const conflictRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://blog.example.com',
          title: 'Custom Blog Title',
          category: 'Engineering',
        }),
      }),
    } as Parameters<typeof POST>[0]);

    expect(conflictRes.status).toBe(200);
    const conflictBody = (await conflictRes.json()) as {
      candidates: Array<{
        url: string;
        title: string;
        type: string;
        format: string;
        alreadySubscribed: boolean;
      }>;
      feed?: unknown;
    };
    expect(conflictBody.feed).toBeUndefined();
    expect(conflictBody.candidates).toEqual([
      {
        url: 'https://blog.example.com/posts.xml',
        title: 'Posts',
        type: 'rss',
        format: 'rss',
        mimeType: 'application/rss+xml',
        alreadySubscribed: false,
      },
      {
        url: 'https://blog.example.com/comments.atom',
        title: 'Comments',
        type: 'atom',
        format: 'atom',
        mimeType: 'application/atom+xml',
        alreadySubscribed: false,
      },
    ]);
    expect(db.prepare('SELECT COUNT(*) FROM feeds').pluck().get()).toBe(0);

    // Selecting a candidate creates the subscription in one request with 201
    vi.mocked(fetchFeed).mockResolvedValueOnce(postsResult);
    const createChosenRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://blog.example.com/posts.xml',
          title: 'Custom Blog Title',
          category: 'Engineering',
        }),
      }),
    } as Parameters<typeof POST>[0]);

    expect(createChosenRes.status).toBe(201);
    const createdBody = (await createChosenRes.json()) as {
      feed: {
        url: string;
        title: string;
        custom_title: number;
        category: string;
      };
    };
    expect(createdBody.feed).toMatchObject({
      url: 'https://blog.example.com/posts.xml',
      title: 'Custom Blog Title',
      custom_title: 1,
      category: 'Engineering',
    });
  });

  it.each([
    ['Atom', 'https://example.com/atom.xml', 'atom' as const],
    ['JSON Feed', 'https://example.com/feed.json', 'json' as const],
  ])(
    'creates a direct %s subscription in one request with status 201',
    async (_label, feedUrl, format) => {
      const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        subscriptionUrl: feedUrl,
        title: `${format.toUpperCase()} Stream`,
        format,
        items: [],
      });

      const res = await POST({
        locals: { sessionId: 'sess-1' },
        request: new Request('http://localhost/api/feeds', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: feedUrl, category: 'Tech' }),
        }),
      } as Parameters<typeof POST>[0]);

      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        feed: { url: string; title: string; category: string };
      };
      expect(body.feed).toMatchObject({
        url: feedUrl,
        title: `${format.toUpperCase()} Stream`,
        category: 'Tech',
      });
    },
  );

  it('confirms cached multi-feed candidates with zero network requests under HTTP 429, saves per-candidate use_proxy and <link title>, and protects stream title across refreshes', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    const postsFetchResult = {
      success: true,
      subscriptionUrl: 'https://rate-limited.example.com/posts.xml',
      title: 'Shared Website Name',
      description: 'Engineering stream',
      link: 'https://rate-limited.example.com',
      format: 'rss' as const,
      etag: '"posts-etag"',
      items: [
        {
          guid: 'rl-post-1',
          url: 'https://rate-limited.example.com/articles/1',
          title: 'Cached Article 1',
          summary: 'Cached summary',
          content: '<p>Cached body</p>',
          categories: [],
        },
      ],
    };
    const commentsFetchResult = {
      success: true,
      subscriptionUrl: 'https://rate-limited.example.com/comments.atom',
      title: 'Shared Website Name',
      format: 'atom' as const,
      items: [],
    };

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...postsFetchResult,
      discoveredFeeds: [
        {
          url: 'https://rate-limited.example.com/posts.xml',
          linkTitle: 'Engineering Articles',
          mimeType: 'application/rss+xml',
          format: 'rss',
          useProxy: true,
          autoEnabledProxy: true,
          fetchResult: postsFetchResult,
        },
        {
          url: 'https://rate-limited.example.com/comments.atom',
          linkTitle: 'Reader Comments',
          mimeType: 'application/atom+xml',
          format: 'atom',
          useProxy: false,
          autoEnabledProxy: false,
          fetchResult: commentsFetchResult,
        },
      ],
    });

    // Any upstream refetch in Step 2 would fail with HTTP 429
    vi.mocked(fetchFeed).mockResolvedValue({
      success: false,
      httpStatus: 429,
      error: 'HTTP error 429',
      items: [],
    });

    const discoverRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://rate-limited.example.com',
          title: '',
          category: 'Engineering',
        }),
      }),
    } as Parameters<typeof POST>[0]);

    expect(discoverRes.status).toBe(200);
    const discoverBody = (await discoverRes.json()) as {
      discoveryToken: string;
      candidates: Array<{ url: string; title: string }>;
    };
    expect(discoverBody.discoveryToken).toBeTruthy();
    expect(discoverBody.candidates.map((c) => c.title)).toEqual([
      'Engineering Articles',
      'Reader Comments',
    ]);
    expect(fetchFeed).toHaveBeenCalledTimes(1);

    // Another session cannot consume sess-1's discoveryToken (hits 429 fallback)
    const wrongSessionRes = await POST({
      locals: { sessionId: 'sess-other' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://rate-limited.example.com/posts.xml',
          title: '',
          discoveryToken: discoverBody.discoveryToken,
        }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(wrongSessionRes.status).toBe(422);

    const callsBeforeStep2 = vi.mocked(fetchFeed).mock.calls.length;

    // Step 2 for sess-1 confirms cached candidate with ZERO upstream HTTP calls
    const confirmRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://rate-limited.example.com/posts.xml',
          title: '',
          category: 'Engineering',
          discoveryToken: discoverBody.discoveryToken,
        }),
      }),
    } as Parameters<typeof POST>[0]);

    expect(confirmRes.status).toBe(201);
    expect(vi.mocked(fetchFeed).mock.calls.length).toBe(callsBeforeStep2);
    const confirmedBody = (await confirmRes.json()) as {
      feed: {
        id: string;
        url: string;
        title: string;
        custom_title: number;
        use_proxy: number;
        category: string;
      };
    };
    expect(confirmedBody.feed).toMatchObject({
      url: 'https://rate-limited.example.com/posts.xml',
      title: 'Engineering Articles',
      custom_title: 1,
      use_proxy: 1,
      category: 'Engineering',
    });
    expect(
      db
        .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
        .pluck()
        .get(confirmedBody.feed.id),
    ).toBe(1);

    // Future background refresh must preserve advertised <link title> over XML <title>
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...postsFetchResult,
      etag: '"posts-etag-2"',
      title: 'Shared Website Name',
    });
    const refreshResult = await ingestFeed({
      feedId: confirmedBody.feed.id,
      force: true,
    });
    expect(refreshResult.success).toBe(true);
    expect(
      db
        .prepare('SELECT title, custom_title FROM feeds WHERE id = ?')
        .get(confirmedBody.feed.id),
    ).toEqual({
      title: 'Engineering Articles',
      custom_title: 1,
    });
  });

  it('validates expired discovery tokens in direct feed mode (discover: false) while enforcing public URL checks', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { DISCOVERY_CACHE_TTL_MS } =
      await import('#lib/server/feed-management.ts');

    // Rejects private URLs on expired/fallback direct requests
    const privateRes = await POST({
      locals: { sessionId: 'sess-exp' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'http://127.0.0.1/feed.json',
          discoveryToken: 'expired-token',
        }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(privateRes.status).toBe(400);
    expect(fetchFeed).not.toHaveBeenCalled();

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-28T12:00:00Z'));
      const jsonFeed = {
        success: true,
        subscriptionUrl: 'https://negotiated.example.com/feed',
        title: 'Site Default Title',
        format: 'json' as const,
        items: [],
      };
      const commentsFeed = {
        success: true,
        subscriptionUrl: 'https://negotiated.example.com/comments.xml',
        title: 'Site Default Title',
        format: 'rss' as const,
        items: [],
      };
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        ...jsonFeed,
        discoveredFeeds: [
          {
            url: 'https://negotiated.example.com/feed',
            linkTitle: 'JSON Articles',
            mimeType: 'application/feed+json',
            format: 'json',
            fetchResult: jsonFeed,
          },
          {
            url: 'https://negotiated.example.com/comments.xml',
            linkTitle: 'Comments',
            mimeType: 'application/rss+xml',
            format: 'rss',
            fetchResult: commentsFeed,
          },
        ],
      });

      const step1 = await POST({
        locals: { sessionId: 'sess-exp' },
        request: new Request('http://localhost/api/feeds', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: 'https://negotiated.example.com' }),
        }),
      } as Parameters<typeof POST>[0]);
      expect(step1.status).toBe(200);
      const { discoveryToken } = (await step1.json()) as {
        discoveryToken: string;
      };

      // Advance past 5-minute TTL
      vi.advanceTimersByTime(DISCOVERY_CACHE_TTL_MS + 1_000);

      vi.mocked(fetchFeed).mockImplementationOnce(async (targetUrl, opts) => {
        expect(targetUrl).toBe('https://negotiated.example.com/feed');
        expect(opts?.discover).toBe(false);
        return jsonFeed;
      });

      const step2 = await POST({
        locals: { sessionId: 'sess-exp' },
        request: new Request('http://localhost/api/feeds', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            url: 'https://negotiated.example.com/feed',
            title: '',
            candidateTitle: 'JSON Articles',
            discoveryToken,
          }),
        }),
      } as Parameters<typeof POST>[0]);

      expect(step2.status).toBe(201);
      const created = (await step2.json()) as {
        feed: { url: string; title: string; custom_title: number };
      };
      expect(created.feed).toMatchObject({
        url: 'https://negotiated.example.com/feed',
        title: 'JSON Articles',
        custom_title: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('creates subscriptions for RSS feeds with attributed or nested channel metadata without HTTP 500', async () => {
    const dns = await import('node:dns/promises');
    const dnsSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const actualFetcher = await vi.importActual<
      typeof import('#lib/server/feed/fetcher.ts')
    >('#lib/server/feed/fetcher.ts');
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    const emptyAttributedRss = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="2.0">
        <channel>
          <title xml:lang="en">Attributed Feed</title>
          <description xml:lang="en"/>
          <link href="https://example.com/attributed"/>
          <item>
            <guid>attr-item-1</guid>
            <title>Attributed Item</title>
            <link>https://example.com/attributed/1</link>
          </item>
        </channel>
      </rss>`;

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(emptyAttributedRss, {
          headers: { 'content-type': 'application/rss+xml' },
        }),
      ),
    );
    vi.mocked(fetchFeed).mockImplementationOnce(actualFetcher.fetchFeed);

    try {
      const firstRes = await POST({
        locals: { sessionId: 'sess-1' },
        request: new Request('http://localhost/api/feeds', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: 'https://example.com/attributed.xml' }),
        }),
      } as Parameters<typeof POST>[0]);

      expect(firstRes.status).toBe(201);
      const firstBody = (await firstRes.json()) as {
        feed: {
          id: string;
          title: string;
          description: string;
          site_url: string;
        };
      };
      expect(firstBody.feed).toMatchObject({
        title: 'Attributed Feed',
        description: '',
        site_url: 'https://example.com/attributed',
      });
      expect(
        db
          .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
          .pluck()
          .get(firstBody.feed.id),
      ).toBe(1);

      // Defense-in-depth when fetchFeed returns raw xml2js objects directly
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        subscriptionUrl: 'https://example.com/nested-meta.xml',
        title: { span: ['Nested', 'Feed'] } as unknown as string,
        description: {
          $: { 'xml:lang': 'en' },
          p: ['First paragraph.', 'Second paragraph.'],
        } as unknown as string,
        link: 'https://example.com/nested',
        items: [
          {
            guid: 'nested-item-1',
            url: 'https://example.com/nested/1',
            title: 'Nested Item',
            categories: [],
          },
        ],
      });

      const secondRes = await POST({
        locals: { sessionId: 'sess-1' },
        request: new Request('http://localhost/api/feeds', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: 'https://example.com/nested-meta.xml' }),
        }),
      } as Parameters<typeof POST>[0]);

      expect(secondRes.status).toBe(201);
      const secondBody = (await secondRes.json()) as {
        feed: { id: string; title: string; description: string };
      };
      expect(secondBody.feed).toMatchObject({
        title: 'Nested Feed',
        description: 'First paragraph. Second paragraph.',
      });
    } finally {
      vi.unstubAllGlobals();
      dnsSpy.mockRestore();
    }
  });
});
