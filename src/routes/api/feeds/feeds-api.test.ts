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

vi.mock('#lib/server/feed/fetcher.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/feed/fetcher.ts')>();
  return {
    ...actual,
    fetchFeed: vi.fn(),
  };
});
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
  hasConfiguredProxy: () => true,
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
    const { clearFeedPreviewCache } =
      await import('#lib/server/feed-preview.ts');
    clearFeedPreviewCache();
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { fetchRedditSource } = await import('#lib/server/sources/reddit.ts');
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

  it('validates remove_selector and persists fetch_full_text, css_selector, and remove_selector on POST /api/feeds while queueing initial crawls', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { GET } = await import('./+server');
    const db = getDb();

    // Invalid remove_selector fails with 400 before fetching or creating feed
    const badRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://clean-sub.example/rss.xml',
          fetch_full_text: true,
          remove_selector: 'div[unclosed',
        }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toMatchObject({ field: 'remove_selector' });

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://clean-sub.example/rss.xml',
      title: 'Clean Subscription',
      format: 'rss',
      items: [
        {
          guid: 'item-1',
          url: 'https://clean-sub.example/post-1',
          title: 'Initial Story 1',
          summary: 'Teaser 1',
          categories: [],
        },
      ],
    });

    const createRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://clean-sub.example/rss.xml',
          fetch_full_text: true,
          css_selector: '  article .post-content  ',
          remove_selector: '  .ad-banner ,  .newsletter-box  ',
        }),
      }),
    } as Parameters<typeof POST>[0]);

    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      feed: {
        id: string;
        fetch_full_text: number;
        css_selector: string;
        remove_selector: string;
      };
    };
    expect(created.feed).toMatchObject({
      fetch_full_text: 1,
      css_selector: 'article .post-content',
      remove_selector: '.ad-banner , .newsletter-box',
    });

    const crawlJobs = db
      .prepare(
        "SELECT status FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.feedId') = ?",
      )
      .all(created.feed.id);
    expect(crawlJobs).toEqual([{ status: 'queued' }]);

    const listRes = await GET({
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof GET>[0]);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      feeds: Array<{ id: string; remove_selector: string }>;
    };
    expect(
      listBody.feeds.find((f) => f.id === created.feed.id)?.remove_selector,
    ).toBe('.ad-banner , .newsletter-box');

    // Multi-stream subscription also persists extraction options across all selected streams
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://multi-clean.example/one.xml',
      title: 'Multi Stream One',
      format: 'rss',
      items: [],
    });
    const multiRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          urls: ['https://multi-clean.example/one.xml'],
          fetch_full_text: true,
          css_selector: 'main article',
          remove_selector: '.promo-rail',
        }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(multiRes.status).toBe(201);
    const multiCreated = (await multiRes.json()) as {
      feeds: Array<{
        fetch_full_text: number;
        css_selector: string;
        remove_selector: string;
      }>;
    };
    expect(multiCreated.feeds[0]).toMatchObject({
      fetch_full_text: 1,
      css_selector: 'main article',
      remove_selector: '.promo-rail',
    });
  });

  it('persists fetch_full_text and normalized css_selector on POST /api/feeds and validates invalid selectors', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    const badSelectorRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://example.com/fulltext.xml',
          fetch_full_text: true,
          css_selector: 'div[unclosed',
        }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(badSelectorRes.status).toBe(400);
    expect(await badSelectorRes.json()).toMatchObject({
      field: 'css_selector',
    });

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://example.com/fulltext.xml',
      title: 'Full Text Feed',
      format: 'rss',
      items: [
        {
          guid: 'ft-teaser-1',
          url: 'https://example.com/posts/ft-1',
          title: 'Truncated Post',
          summary: 'Teaser text.',
          content: '<p>Teaser text.</p>',
          bodyOrigin: 'summary',
          categories: [],
        },
      ],
    });

    const okRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://example.com/fulltext.xml',
          fetch_full_text: true,
          css_selector: '  article .entry-content  ',
        }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(okRes.status).toBe(201);
    const created = (await okRes.json()) as {
      feed: { id: string; fetch_full_text: number; css_selector: string };
    };
    expect(created.feed).toMatchObject({
      fetch_full_text: 1,
      css_selector: 'article .entry-content',
    });

    const crawlJob = db
      .prepare(
        `SELECT status,
                json_extract(payload, '$.cssSelector') AS css_selector
         FROM jobs
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.feedId') = ?`,
      )
      .get(created.feed.id);
    expect(crawlJob).toEqual({
      status: 'queued',
      css_selector: 'article .entry-content',
    });
  });

  it('normalizes bare domains and r/ or u/ shorthands in POST /api/feeds while rejecting non-http schemes and private hosts', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { fetchRedditSource } = await import('#lib/server/sources/reddit.ts');

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://bare.example.com/rss.xml',
      title: 'Bare Domain Feed',
      items: [],
    });

    const bareRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'bare.example.com' }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(bareRes.status).toBe(201);
    expect(fetchFeed).toHaveBeenCalledWith(
      'https://bare.example.com/',
      expect.any(Object),
    );

    vi.mocked(fetchRedditSource).mockResolvedValueOnce({
      success: true,
      title: 'r/sveltejs',
      items: [],
    });
    const redditShortRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'r/sveltejs' }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(redditShortRes.status).toBe(201);
    expect((await redditShortRes.json()).feed).toMatchObject({
      url: 'https://www.reddit.com/r/sveltejs',
      source_type: 'reddit',
    });

    vi.mocked(fetchRedditSource).mockResolvedValueOnce({
      success: true,
      title: 'u/sgerner',
      items: [],
    });
    const redditUserRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'u/sgerner' }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(redditUserRes.status).toBe(201);
    expect((await redditUserRes.json()).feed).toMatchObject({
      url: 'https://www.reddit.com/u/sgerner',
      source_type: 'reddit',
    });

    for (const invalidUrl of [
      'ftp://example.com/feed.xml',
      'javascript:alert(1)',
      'localhost:3000/feed.xml',
      '127.0.0.1/feed.xml',
    ]) {
      const badRes = await POST({
        locals: { sessionId: 'sess-1' },
        request: new Request('http://localhost/api/feeds', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: invalidUrl }),
        }),
      } as Parameters<typeof POST>[0]);
      expect(badRes.status).toBe(400);
    }
  });

  it('marks alreadySubscribed candidates and includes candidate descriptions on multi-feed discovery', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'sub-1',
      'https://multi.example.com/posts.xml',
      'Subscribed Posts',
      now,
      now,
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://multi.example.com/posts.xml',
      title: 'Multi Site',
      format: 'rss',
      items: [],
      discoveredFeeds: [
        {
          url: 'https://multi.example.com/posts.xml',
          linkTitle: 'Main Posts',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: {
            success: true,
            subscriptionUrl: 'https://multi.example.com/posts.xml',
            title: 'Main Posts',
            description: 'All feature articles',
            format: 'rss',
            items: [],
          },
        },
        {
          url: 'https://multi.example.com/notes.atom',
          linkTitle: 'Short Notes',
          mimeType: 'application/atom+xml',
          format: 'atom',
          fetchResult: {
            success: true,
            subscriptionUrl: 'https://multi.example.com/notes.atom',
            title: 'Short Notes',
            description: 'Quick links and release notes',
            format: 'atom',
            items: [],
          },
        },
      ],
    });

    const res = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'multi.example.com' }),
      }),
    } as Parameters<typeof POST>[0]);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.candidates).toEqual([
      {
        url: 'https://multi.example.com/posts.xml',
        title: 'Main Posts',
        type: 'rss',
        format: 'rss',
        mimeType: 'application/rss+xml',
        description: 'All feature articles',
        alreadySubscribed: true,
        feedId: 'sub-1',
        enabled: true,
        pollSuspendedReason: null,
      },
      {
        url: 'https://multi.example.com/notes.atom',
        title: 'Short Notes',
        type: 'atom',
        format: 'atom',
        mimeType: 'application/atom+xml',
        description: 'Quick links and release notes',
        alreadySubscribed: false,
      },
    ]);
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
  it('returns HTTP 409 with zero duplicate articles when subscribing to a 301/308 alias of an existing feed, and records redirected_from_url on uncontested permanent redirects', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    // First: subscribe via 301 alias -> uncontested canonical URL
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://canonical-blog.example/feed.xml',
      title: 'Canonical Blog',
      format: 'rss',
      items: [
        {
          guid: 'post-1',
          url: 'https://canonical-blog.example/post-1',
          title: 'Canonical Story',
          categories: [],
        },
      ],
    });

    const firstRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://old-alias.example/rss' }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(firstRes.status).toBe(201);
    const firstBody = (await firstRes.json()) as {
      feed: {
        id: string;
        url: string;
        redirected_from_url: string | null;
        last_http_status: number | null;
      };
    };
    expect(firstBody.feed).toMatchObject({
      url: 'https://canonical-blog.example/feed.xml',
      redirected_from_url: 'https://old-alias.example/rss',
      last_http_status: 200,
    });
    expect(db.prepare('SELECT COUNT(*) FROM articles').pluck().get()).toBe(1);

    // Second: subscribe via another 308 alias or website URL that discovers the same canonical URL -> HTTP 409
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://CANONICAL-BLOG.example:443/feed.xml#frag',
      title: 'Canonical Blog',
      format: 'rss',
      items: [
        {
          guid: 'post-1',
          url: 'https://canonical-blog.example/post-1',
          title: 'Canonical Story',
          categories: [],
        },
      ],
    });

    const dupRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://another-alias.example/feed' }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(dupRes.status).toBe(409);
    const dupBody = (await dupRes.json()) as { error: string; feedId: string };
    expect(dupBody.feedId).toBe(firstBody.feed.id);
    expect(db.prepare('SELECT COUNT(*) FROM feeds').pluck().get()).toBe(1);
    expect(db.prepare('SELECT COUNT(*) FROM articles').pluck().get()).toBe(1);
  });
  it('extracts credentialed URLs, applies explicit-over-URL precedence, encrypts secrets at rest, skips proxy for sensitive headers, and redacts secrets in API and page loaders', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { revealFeedSecret, buildBasicAuthorizationHeader } =
      await import('#lib/server/feed-auth.ts');
    const { load: loadFeedsPage } = await import('../../feeds/+page.server');
    const { load: loadFeedDetailPage } =
      await import('../../feeds/[id]/+page.server');
    const db = getDb();
    const encodedUrlCreds = ['url%40user', 'url%3Apass'].join(':');
    const ignoredUrlCreds = ['ignored-user', 'ignored-pass'].join(':');

    // 1. Credentialed URL alone extracts percent-decoded username & password and stores clean URL
    vi.mocked(fetchFeed).mockImplementationOnce(async (url, opts) => {
      expect(url).toBe('https://members.example.com/private/rss.xml');
      expect(opts?.proxyBaseUrl).toBeUndefined();
      expect(opts?.authorization).toBe(
        buildBasicAuthorizationHeader('url@user', 'url:pass'),
      );
      expect(opts?.cookie).toBe('sid=cookie-123');
      expect(opts?.userAgent).toBe('CustomReader/1.0');
      return {
        success: true,
        subscriptionUrl: url,
        title: 'Members Only',
        items: [],
      };
    });

    const createRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: `https://${encodedUrlCreds}@members.example.com/private/rss.xml`,
          cookie_header: 'sid=cookie-123',
          user_agent: 'CustomReader/1.0',
        }),
      }),
    } as Parameters<typeof POST>[0]);

    expect(createRes.status).toBe(201);
    const createdPayload = await createRes.json();
    const createdJson = JSON.stringify(createdPayload);
    expect(createdPayload.feed).toMatchObject({
      url: 'https://members.example.com/private/rss.xml',
      auth_username: 'url@user',
      has_auth_password: true,
      has_cookie_header: true,
      user_agent: 'CustomReader/1.0',
      use_proxy: 0,
    });
    expect('auth_password' in createdPayload.feed).toBe(false);
    expect('cookie_header' in createdPayload.feed).toBe(false);
    expect(createdJson).not.toContain('url:pass');
    expect(createdJson).not.toContain('cookie-123');
    expect(createdJson).not.toContain('v1:');

    const rawRow = db
      .prepare(
        'SELECT url, auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE id = ?',
      )
      .get(createdPayload.feed.id) as {
      url: string;
      auth_username: string;
      auth_password: string;
      cookie_header: string;
      user_agent: string;
    };
    expect(rawRow.url).toBe('https://members.example.com/private/rss.xml');
    expect(rawRow.auth_password.startsWith('v1:')).toBe(true);
    expect(rawRow.cookie_header.startsWith('v1:')).toBe(true);
    expect(revealFeedSecret(rawRow.auth_password)).toBe('url:pass');
    expect(revealFeedSecret(rawRow.cookie_header)).toBe('sid=cookie-123');

    // 2. Explicit username/password inputs take precedence over URL-embedded credentials
    vi.mocked(fetchFeed).mockImplementationOnce(async (url, opts) => {
      expect(url).toBe('https://override.example.com/feed.xml');
      expect(opts?.authorization).toBe(
        buildBasicAuthorizationHeader('explicit-user', 'explicit-pass'),
      );
      return {
        success: true,
        subscriptionUrl: url,
        title: 'Override Feed',
        items: [],
      };
    });

    const overrideRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: `https://${ignoredUrlCreds}@override.example.com/feed.xml`,
          auth_username: 'explicit-user',
          auth_password: 'explicit-pass',
        }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(overrideRes.status).toBe(201);
    const overrideBody = await overrideRes.json();
    expect(overrideBody.feed.auth_username).toBe('explicit-user');
    const overrideDb = db
      .prepare('SELECT auth_password FROM feeds WHERE id = ?')
      .get(overrideBody.feed.id) as { auth_password: string };
    expect(revealFeedSecret(overrideDb.auth_password)).toBe('explicit-pass');

    // 3. GET /api/feeds, /feeds/+page.server, and /feeds/[id]/+page.server expose booleans and never secrets
    const listRes = await GET({
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof GET>[0]);
    const listPayload = await listRes.json();
    const listJson = JSON.stringify(listPayload);
    expect(listJson).not.toContain('url:pass');
    expect(listJson).not.toContain('explicit-pass');
    expect(listJson).not.toContain('cookie-123');
    expect(listJson).not.toContain('v1:');
    const listedMembers = listPayload.feeds.find(
      (f: { id: string }) => f.id === createdPayload.feed.id,
    );
    expect(listedMembers).toMatchObject({
      has_auth_password: true,
      has_cookie_header: true,
      auth_username: 'url@user',
      user_agent: 'CustomReader/1.0',
    });

    const feedsPageData = await loadFeedsPage({
      locals: { sessionId: 'sess-1' },
      depends: () => undefined,
    } as never);
    expect(JSON.stringify(feedsPageData)).not.toContain('v1:');
    expect(JSON.stringify(feedsPageData)).not.toContain('url:pass');

    const detailPageData = await loadFeedDetailPage({
      locals: { sessionId: 'sess-1' },
      depends: () => undefined,
      params: { id: createdPayload.feed.id },
      url: new URL(`http://localhost/feeds/${createdPayload.feed.id}`),
    } as never);
    if (!detailPageData) {
      throw new Error('Expected detailPageData to be defined');
    }
    expect(detailPageData.feed).toMatchObject({
      has_auth_password: true,
      has_cookie_header: true,
      auth_username: 'url@user',
      user_agent: 'CustomReader/1.0',
    });
    expect(JSON.stringify(detailPageData)).not.toContain('v1:');
    expect(JSON.stringify(detailPageData)).not.toContain('cookie-123');

    // 4. Rejects CR/LF injection, colon in username, and length caps (>256, >512, >4096)
    for (const [badBody, expectedField] of [
      [
        { url: 'https://example.com/a', auth_username: 'bad:user' },
        'auth_username',
      ],
      [
        { url: 'https://example.com/a', auth_username: 'u'.repeat(257) },
        'auth_username',
      ],
      [
        { url: 'https://example.com/a', auth_password: 'p'.repeat(513) },
        'auth_password',
      ],
      [
        { url: 'https://example.com/a', user_agent: 'Bot\r\nInjected: 1' },
        'user_agent',
      ],
      [
        { url: 'https://example.com/a', user_agent: 'a'.repeat(513) },
        'user_agent',
      ],
      [
        { url: 'https://example.com/a', cookie_header: 'c'.repeat(4097) },
        'cookie_header',
      ],
    ] as const) {
      const badRes = await POST({
        locals: { sessionId: 'sess-1' },
        request: new Request('http://localhost/api/feeds', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(badBody),
        }),
      } as Parameters<typeof POST>[0]);
      expect(badRes.status).toBe(400);
      expect((await badRes.json()).field).toBe(expectedField);
    }
  });

  it('persists use_proxy and open_mode on POST /api/feeds and rejects invalid open_mode', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://parity.example.com/rss.xml',
      title: 'Parity Feed',
      format: 'rss',
      items: [],
    });

    const createRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://parity.example.com/rss.xml',
          use_proxy: true,
          open_mode: 'archive',
        }),
      }),
    } as Parameters<typeof POST>[0]);

    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      feed: { id: string; use_proxy: number; open_mode: string };
    };
    expect(created.feed.use_proxy).toBe(1);
    expect(created.feed.open_mode).toBe('archive');

    const stored = db
      .prepare('SELECT use_proxy, open_mode FROM feeds WHERE id = ?')
      .get(created.feed.id) as { use_proxy: number; open_mode: string };
    expect(stored).toEqual({ use_proxy: 1, open_mode: 'archive' });

    const invalidModeRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://parity-bad.example.com/rss.xml',
          open_mode: 'invalid-mode',
        }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(invalidModeRes.status).toBe(400);
    expect(await invalidModeRes.json()).toEqual({
      error: 'Invalid open mode',
      field: 'open_mode',
    });
  });

  it('clears etag and last_modified_header on auth, header, proxy, and unreadable-credential recovery PATCH edits while preserving them on metadata-only edits', async () => {
    const { PATCH } = await import('./[id]/+server');
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { CREDENTIALS_UNREADABLE_SUSPENDED_REASON, protectFeedSecret } =
      await import('#lib/server/feed-auth.ts');
    const db = getDb();
    const now = Date.now();

    const mockOkFetch = (url: string) => ({
      success: true,
      httpStatus: 200,
      subscriptionUrl: url,
      title: 'Validated Feed',
      format: 'rss' as const,
      etag: '"live-validation-etag"',
      lastModified: 'Thu, 02 Jan 2026 00:00:00 GMT',
      items: [],
    });

    const insertFeed = db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy,
        etag, last_modified_header,
        auth_username, auth_password, cookie_header, custom_headers, user_agent,
        poll_suspended_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const getValidators = (id: string) =>
      db
        .prepare(
          'SELECT etag, last_modified_header, poll_suspended_reason FROM feeds WHERE id = ?',
        )
        .get(id) as {
        etag: string | null;
        last_modified_header: string | null;
        poll_suspended_reason: string | null;
      };

    const patchFeed = (id: string, body: Record<string, unknown>) =>
      PATCH({
        locals: { sessionId: 'sess-1' },
        params: { id },
        request: new Request(`http://localhost/api/feeds/${id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      } as Parameters<typeof PATCH>[0]);

    const initialEtag = '"etag-initial"';
    const initialLastMod = 'Wed, 01 Jan 2026 00:00:00 GMT';
    const readableSecret = protectFeedSecret(['restored', 'secret'].join('-'));

    insertFeed.run(
      'feed-meta',
      'https://meta.example.com/rss.xml',
      'Meta Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'feed-ua',
      'https://ua.example.com/rss.xml',
      'UA Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'feed-auth',
      'https://auth.example.com/rss.xml',
      'Auth Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'feed-cookie',
      'https://cookie.example.com/rss.xml',
      'Cookie Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'feed-headers',
      'https://headers.example.com/rss.xml',
      'Headers Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'feed-proxy',
      'https://proxy-toggle.example.com/rss.xml',
      'Proxy Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'feed-disabled-proxy',
      'https://disabled-proxy.example.com/rss.xml',
      'Disabled Proxy Feed',
      'News',
      0,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'feed-disabled-auth',
      'https://disabled-auth.example.com/rss.xml',
      'Disabled Auth Feed',
      'News',
      0,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'feed-unreadable-clear',
      'https://unreadable-clear.example.com/rss.xml',
      'Unreadable Clear Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      'alice',
      'v1:unreadable-ciphertext',
      '',
      '',
      '',
      CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
      now,
      now,
    );
    insertFeed.run(
      'feed-unreadable-restored',
      'https://unreadable-restored.example.com/rss.xml',
      'Unreadable Restored Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      'alice',
      readableSecret,
      '',
      '',
      '',
      CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
      now,
      now,
    );

    vi.mocked(fetchFeed).mockImplementation(async (url) => mockOkFetch(url));

    // 1. Metadata-only edit preserves validators
    const metaRes = await patchFeed('feed-meta', {
      title: 'Renamed Meta Feed',
      category: 'Tech',
    });
    expect(metaRes.status).toBe(200);
    expect(getValidators('feed-meta')).toEqual({
      etag: initialEtag,
      last_modified_header: initialLastMod,
      poll_suspended_reason: null,
    });

    // 2. User-Agent change clears validators
    const uaRes = await patchFeed('feed-ua', { user_agent: 'CustomBot/2.0' });
    expect(uaRes.status).toBe(200);
    expect(getValidators('feed-ua')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });

    // 3. Basic auth credentials change clears validators
    const authRes = await patchFeed('feed-auth', {
      auth_username: 'reader',
      auth_password: ['updated', 'pw'].join('-'),
    });
    expect(authRes.status).toBe(200);
    expect(getValidators('feed-auth')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });

    // 4. Cookie header change clears validators
    const cookieRes = await patchFeed('feed-cookie', {
      cookie_header: ['sid', 'fresh-cookie'].join('='),
    });
    expect(cookieRes.status).toBe(200);
    expect(getValidators('feed-cookie')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });

    // 5. Custom headers change clears validators
    const headersRes = await patchFeed('feed-headers', {
      custom_headers: { 'X-Feed-Token': ['tok', '123'].join('-') },
    });
    expect(headersRes.status).toBe(200);
    expect(getValidators('feed-headers')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });

    // 6. Proxy toggle on enabled feed clears validators
    const proxyRes = await patchFeed('feed-proxy', { use_proxy: true });
    expect(proxyRes.status).toBe(200);
    expect(getValidators('feed-proxy')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });

    // 7. Disabled feed proxy and header edits still clear validators
    const disabledProxyRes = await patchFeed('feed-disabled-proxy', {
      use_proxy: true,
    });
    expect(disabledProxyRes.status).toBe(200);
    expect(getValidators('feed-disabled-proxy')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });

    const disabledAuthRes = await patchFeed('feed-disabled-auth', {
      user_agent: 'DisabledBot/1.0',
    });
    expect(disabledAuthRes.status).toBe(200);
    expect(getValidators('feed-disabled-auth')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });

    // 8. Clearing unreadable credentials recovers suspension and clears validators
    const unreadableClearRes = await patchFeed('feed-unreadable-clear', {
      clear_auth_password: true,
    });
    expect(unreadableClearRes.status).toBe(200);
    expect(getValidators('feed-unreadable-clear')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });

    // 9. Recovering unreadable suspension without changing auth/proxy fields still clears validators
    const unreadableRestoredRes = await patchFeed('feed-unreadable-restored', {
      title: 'Recovered Title',
    });
    expect(unreadableRestoredRes.status).toBe(200);
    expect(getValidators('feed-unreadable-restored')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });
  });

  it('validates and persists dedup_strategy via PATCH /api/feeds/[id] and returns it on GET /api/feeds/[id]', async () => {
    const { GET: GET_FEED, PATCH } = await import('./[id]/+server');
    const now = Date.now();
    testDb.db
      .prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('feed-dedup-api', 'https://dedup-api.example.com/rss.xml', 'Dedup API Feed', 1, ?, ?)`,
      )
      .run(now, now);

    const initialGet = await GET_FEED({
      locals: { sessionId: 'sess-1' },
      params: { id: 'feed-dedup-api' },
    } as Parameters<typeof GET_FEED>[0]);
    expect(initialGet.status).toBe(200);
    const initialBody = (await initialGet.json()) as {
      feed: { dedup_strategy: string };
    };
    expect(initialBody.feed.dedup_strategy).toBe('default');

    for (const strategy of ['url', 'title', 'url_and_title', 'default']) {
      const patchRes = await PATCH({
        locals: { sessionId: 'sess-1' },
        params: { id: 'feed-dedup-api' },
        request: new Request('http://localhost/api/feeds/feed-dedup-api', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ dedup_strategy: strategy }),
        }),
      } as Parameters<typeof PATCH>[0]);
      expect(patchRes.status).toBe(200);

      const getRes = await GET_FEED({
        locals: { sessionId: 'sess-1' },
        params: { id: 'feed-dedup-api' },
      } as Parameters<typeof GET_FEED>[0]);
      expect(getRes.status).toBe(200);
      const body = (await getRes.json()) as {
        feed: { dedup_strategy: string };
      };
      expect(body.feed.dedup_strategy).toBe(strategy);
    }

    for (const invalid of ['invalid', '', null, 123]) {
      const badRes = await PATCH({
        locals: { sessionId: 'sess-1' },
        params: { id: 'feed-dedup-api' },
        request: new Request('http://localhost/api/feeds/feed-dedup-api', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ dedup_strategy: invalid }),
        }),
      } as Parameters<typeof PATCH>[0]);
      expect(badRes.status).toBe(400);
    }
  });

  it('validates, persists, and clears default_sort via PATCH /api/feeds/[id] and returns it on GET /api/feeds/[id]', async () => {
    const { GET: GET_FEED, PATCH } = await import('./[id]/+server');
    const now = Date.now();
    testDb.db
      .prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('feed-default-sort-api', 'https://sort-api.example.com/rss.xml', 'Sort API Feed', 1, ?, ?)`,
      )
      .run(now, now);

    const initialGet = await GET_FEED({
      locals: { sessionId: 'sess-1' },
      params: { id: 'feed-default-sort-api' },
    } as Parameters<typeof GET_FEED>[0]);
    expect(initialGet.status).toBe(200);
    const initialBody = (await initialGet.json()) as {
      feed: { default_sort: string | null };
    };
    expect(initialBody.feed.default_sort).toBeNull();

    for (const sort of ['ranked', 'newest', 'oldest']) {
      const patchRes = await PATCH({
        locals: { sessionId: 'sess-1' },
        params: { id: 'feed-default-sort-api' },
        request: new Request(
          'http://localhost/api/feeds/feed-default-sort-api',
          {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ default_sort: sort }),
          },
        ),
      } as Parameters<typeof PATCH>[0]);
      expect(patchRes.status).toBe(200);
      const patchBody = (await patchRes.json()) as {
        feed: { default_sort: string | null };
      };
      expect(patchBody.feed.default_sort).toBe(sort);

      const getRes = await GET_FEED({
        locals: { sessionId: 'sess-1' },
        params: { id: 'feed-default-sort-api' },
      } as Parameters<typeof GET_FEED>[0]);
      expect(getRes.status).toBe(200);
      const body = (await getRes.json()) as {
        feed: { default_sort: string | null };
      };
      expect(body.feed.default_sort).toBe(sort);
    }

    // Clear with empty string -> stores null
    const clearEmptyRes = await PATCH({
      locals: { sessionId: 'sess-1' },
      params: { id: 'feed-default-sort-api' },
      request: new Request('http://localhost/api/feeds/feed-default-sort-api', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ default_sort: '' }),
      }),
    } as Parameters<typeof PATCH>[0]);
    expect(clearEmptyRes.status).toBe(200);
    expect(
      (
        (await clearEmptyRes.json()) as {
          feed: { default_sort: string | null };
        }
      ).feed.default_sort,
    ).toBeNull();

    // Set to oldest then clear with null -> stores null
    await PATCH({
      locals: { sessionId: 'sess-1' },
      params: { id: 'feed-default-sort-api' },
      request: new Request('http://localhost/api/feeds/feed-default-sort-api', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ default_sort: 'oldest' }),
      }),
    } as Parameters<typeof PATCH>[0]);

    const clearNullRes = await PATCH({
      locals: { sessionId: 'sess-1' },
      params: { id: 'feed-default-sort-api' },
      request: new Request('http://localhost/api/feeds/feed-default-sort-api', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ default_sort: null }),
      }),
    } as Parameters<typeof PATCH>[0]);
    expect(clearNullRes.status).toBe(200);
    expect(
      ((await clearNullRes.json()) as { feed: { default_sort: string | null } })
        .feed.default_sort,
    ).toBeNull();

    for (const invalid of ['invalid', 'latest', 'chronological', 123, true]) {
      const badRes = await PATCH({
        locals: { sessionId: 'sess-1' },
        params: { id: 'feed-default-sort-api' },
        request: new Request(
          'http://localhost/api/feeds/feed-default-sort-api',
          {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ default_sort: invalid }),
          },
        ),
      } as Parameters<typeof PATCH>[0]);
      expect(badRes.status).toBe(400);
      const errBody = (await badRes.json()) as {
        error?: string;
        field?: string;
      };
      expect(errBody.field).toBe('default_sort');
      expect(errBody.error).toBeTruthy();
    }
  });

  it('validates and persists url_rewrite_rules via PATCH /api/feeds/[id] and rejects unsafe patterns', async () => {
    const { GET: GET_FEED, PATCH } = await import('./[id]/+server');
    const now = Date.now();
    testDb.db
      .prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('feed-rewrite-api', 'https://rewrite-api.example.com/rss.xml', 'Rewrite API Feed', 1, ?, ?)`,
      )
      .run(now, now);

    const validRule =
      'rewrite("^https://www\\\\.npr\\\\.org/(.+)$"|"https://text.npr.org/$1")';
    const patchRes = await PATCH({
      locals: { sessionId: 'sess-1' },
      params: { id: 'feed-rewrite-api' },
      request: new Request('http://localhost/api/feeds/feed-rewrite-api', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url_rewrite_rules: `  ${validRule}  ` }),
      }),
    } as Parameters<typeof PATCH>[0]);
    expect(patchRes.status).toBe(200);

    const getRes = await GET_FEED({
      locals: { sessionId: 'sess-1' },
      params: { id: 'feed-rewrite-api' },
    } as Parameters<typeof GET_FEED>[0]);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      feed: { url_rewrite_rules: string };
    };
    expect(getBody.feed.url_rewrite_rules).toBe(validRule);

    // Rejects malformed syntax, ReDoS nested quantifier, and non-string with HTTP 400 + field
    for (const invalid of [
      'not-a-rewrite-rule',
      'rewrite("(a+)+$"|"https://text.npr.org/$1")',
      'rewrite("[unclosed"|"https://text.npr.org/$1")',
      123,
    ]) {
      const badRes = await PATCH({
        locals: { sessionId: 'sess-1' },
        params: { id: 'feed-rewrite-api' },
        request: new Request('http://localhost/api/feeds/feed-rewrite-api', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url_rewrite_rules: invalid }),
        }),
      } as Parameters<typeof PATCH>[0]);
      expect(badRes.status).toBe(400);
      const badBody = (await badRes.json()) as {
        error: string;
        field?: string;
      };
      expect(badBody.field).toBe('url_rewrite_rules');
    }

    // Clearing with empty string succeeds
    const clearRes = await PATCH({
      locals: { sessionId: 'sess-1' },
      params: { id: 'feed-rewrite-api' },
      request: new Request('http://localhost/api/feeds/feed-rewrite-api', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url_rewrite_rules: '' }),
      }),
    } as Parameters<typeof PATCH>[0]);
    expect(clearRes.status).toBe(200);
    const clearedBody = (await clearRes.json()) as {
      feed: { url_rewrite_rules: string };
    };
    expect(clearedBody.feed.url_rewrite_rules).toBe('');
  });
});
