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
vi.mock('#lib/server/realtime.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/realtime.ts')>();
  return {
    ...actual,
    broadcast: vi.fn(),
  };
});
vi.mock('#lib/server/webhooks.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/webhooks.ts')>();
  return {
    ...actual,
    dispatchWebhookEvent: vi.fn(),
  };
});

import type { FeedPreviewResponse } from '#lib/feed-preview.ts';
import {
  clearFeedPreviewCache,
  getCachedFeedPreview,
  getFeedPreviewCacheSize,
  PREVIEW_CACHE_MAX_ENTRIES,
  PREVIEW_CACHE_TTL_MS,
} from '#lib/server/feed-preview.ts';
import { POST as createFeedPost } from './+server';
import { POST as previewFeedPost } from './preview/+server';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('POST /api/feeds/preview and cached POST /api/feeds confirmation', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-feed-preview-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    clearFeedPreviewCache();
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { fetchRedditSource } = await import('#lib/server/sources/reddit.ts');
    const { broadcast } = await import('#lib/server/realtime.ts');
    const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
    const { wakePoller } = await import('#lib/server/poller.ts');
    vi.mocked(fetchFeed).mockReset();
    vi.mocked(fetchRedditSource).mockReset();
    vi.mocked(broadcast).mockReset();
    vi.mocked(dispatchWebhookEvent).mockReset().mockResolvedValue(undefined);
    vi.mocked(wakePoller).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    clearFeedPreviewCache();
    testDb.cleanup();
  });

  function sendPreview(
    body: Record<string, unknown>,
    sessionId: string | undefined = 'sess-1',
  ) {
    return previewFeedPost({
      locals: { sessionId },
      request: new Request('http://localhost/api/feeds/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    } as Parameters<typeof previewFeedPost>[0]);
  }

  function sendCreate(
    body: Record<string, unknown>,
    sessionId: string | undefined = 'sess-1',
  ) {
    return createFeedPost({
      locals: { sessionId },
      request: new Request('http://localhost/api/feeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    } as Parameters<typeof createFeedPost>[0]);
  }

  it('enforces session auth and public URL validation on preview and multi-stream creation', async () => {
    const unauthPreview = await sendPreview(
      { url: 'https://example.com/feed.xml' },
      '',
    );
    expect(unauthPreview.status).toBe(401);

    for (const unsafeUrl of [
      'http://127.0.0.1/feed.xml',
      'http://localhost:8080/rss',
      'http://192.168.1.10/feed.xml',
      'file:///etc/passwd',
      'http://private-user:private-pass@127.0.0.1/feed.xml',
    ]) {
      const badPreview = await sendPreview({ url: unsafeUrl });
      expect(badPreview.status).toBe(400);
      const badPreviewText = await badPreview.text();
      expect(badPreviewText).not.toContain('private-user');
      expect(badPreviewText).not.toContain('private-pass');
      expect(JSON.parse(badPreviewText)).toEqual({
        error: 'Only public http/https feed URLs are supported',
        field: 'url',
      });

      const badMultiCreate = await sendCreate({
        urls: ['https://example.com/ok.xml', unsafeUrl],
      });
      expect(badMultiCreate.status).toBe(400);
      const badMultiText = await badMultiCreate.text();
      expect(badMultiText).not.toContain('private-user');
      expect(badMultiText).not.toContain('private-pass');
      expect(JSON.parse(badMultiText)).toEqual({
        error: 'Only public http/https feed URLs are supported',
        field: 'url',
      });
    }
  });

  it('returns preview metadata, 30-day cadence, dormant state, and up to 5 headlines with zero DB writes, jobs, broadcasts, or webhooks', async () => {
    const fixedNow = new Date('2026-12-01T12:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);

    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { fetchRedditSource } = await import('#lib/server/sources/reddit.ts');
    const { broadcast } = await import('#lib/server/realtime.ts');
    const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
    const { wakePoller } = await import('#lib/server/poller.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    // Active feed with 6 dated posts (4 within 30d, 2 older)
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://engineering.example.com/rss.xml',
      title: 'Engineering Notes',
      description: '<p>Deep dives on <strong>systems</strong> &amp; craft.</p>',
      link: 'https://engineering.example.com',
      format: 'rss',
      items: [
        {
          guid: 'p-3',
          url: 'https://engineering.example.com/posts/3',
          title: 'Post 3 (10d ago)',
          publishedAt: new Date(fixedNow.getTime() - 10 * DAY_MS),
          categories: [],
        },
        {
          guid: 'p-1',
          url: 'https://engineering.example.com/posts/1',
          title: 'Newest Post (1d ago)',
          publishedAt: new Date(fixedNow.getTime() - 1 * DAY_MS),
          categories: [],
        },
        {
          guid: 'p-2',
          url: 'https://engineering.example.com/posts/2',
          title: 'Post 2 (5d ago)',
          publishedAt: new Date(fixedNow.getTime() - 5 * DAY_MS),
          categories: [],
        },
        {
          guid: 'p-4',
          url: 'https://engineering.example.com/posts/4',
          title: 'Post 4 (20d ago)',
          publishedAt: new Date(fixedNow.getTime() - 20 * DAY_MS),
          categories: [],
        },
        {
          guid: 'p-5',
          url: 'https://engineering.example.com/posts/5',
          title: 'Post 5 (45d ago)',
          publishedAt: new Date(fixedNow.getTime() - 45 * DAY_MS),
          categories: [],
        },
        {
          guid: 'p-6',
          url: 'https://engineering.example.com/posts/6',
          title: 'Post 6 (90d ago)',
          publishedAt: new Date(fixedNow.getTime() - 90 * DAY_MS),
          categories: [],
        },
      ],
    });

    const activeRes = await sendPreview({
      url: 'https://engineering.example.com/rss.xml',
    });
    expect(activeRes.status).toBe(200);
    const activeBody = (await activeRes.json()) as FeedPreviewResponse;
    expect(activeBody.sourceType).toBe('rss');
    expect(activeBody.candidates).toHaveLength(1);
    expect(activeBody.candidates[0]).toMatchObject({
      url: 'https://engineering.example.com/rss.xml',
      title: 'Engineering Notes',
      description: 'Deep dives on systems & craft.',
      siteUrl: 'https://engineering.example.com/',
      format: 'rss',
      alreadySubscribed: false,
      totalItems: 6,
      latestPostAt: fixedNow.getTime() - 1 * DAY_MS,
      recentPostCount30d: 4,
      postsPerWeek: 0.9, // Math.round(((4 * 7) / 30) * 10) / 10
      hasPublishDates: true,
      isDormant: false,
    });
    expect(activeBody.candidates[0].sampleItems).toHaveLength(5);
    expect(activeBody.candidates[0].sampleItems.map((i) => i.title)).toEqual([
      'Newest Post (1d ago)',
      'Post 2 (5d ago)',
      'Post 3 (10d ago)',
      'Post 4 (20d ago)',
      'Post 5 (45d ago)',
    ]);

    // Dormant feed (posts exist, but all older than 30 days)
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://archive.example.com/atom.xml',
      title: 'Archived Journal',
      description: 'Occasional essays',
      link: 'https://archive.example.com',
      format: 'atom',
      items: [
        {
          guid: 'old-1',
          url: 'https://archive.example.com/2024',
          title: 'Last Essay from 2024',
          publishedAt: new Date(fixedNow.getTime() - 400 * DAY_MS),
          categories: [],
        },
      ],
    });
    const dormantRes = await sendPreview({
      url: 'https://archive.example.com/atom.xml',
    });
    expect(dormantRes.status).toBe(200);
    const dormantBody = (await dormantRes.json()) as FeedPreviewResponse;
    expect(dormantBody.candidates[0]).toMatchObject({
      title: 'Archived Journal',
      format: 'atom',
      recentPostCount30d: 0,
      postsPerWeek: 0,
      isDormant: true,
    });

    // Empty feed (zero items) is also highlighted as dormant
    vi.mocked(fetchRedditSource).mockResolvedValueOnce({
      success: true,
      title: 'r/emptyroom',
      description: 'Nothing posted yet',
      items: [],
    });
    const emptyRedditRes = await sendPreview({
      url: 'https://old.reddit.com/r/emptyroom',
    });
    expect(emptyRedditRes.status).toBe(200);
    const emptyRedditBody =
      (await emptyRedditRes.json()) as FeedPreviewResponse;
    expect(emptyRedditBody.candidates[0]).toMatchObject({
      url: 'https://www.reddit.com/r/emptyroom',
      title: 'r/emptyroom',
      siteUrl: 'https://www.reddit.com/r/emptyroom',
      format: 'reddit',
      totalItems: 0,
      latestPostAt: null,
      postsPerWeek: 0,
      isDormant: true,
    });

    // Failed Reddit preview also performs zero persistent writes (no app_errors row)
    vi.mocked(fetchRedditSource).mockResolvedValue({
      success: false,
      error: 'Subreddit not found',
      items: [],
    });
    const failedRedditRes = await sendPreview({
      url: 'https://www.reddit.com/r/missing_sub',
    });
    expect(failedRedditRes.status).toBe(422);

    // Zero persistent writes or outbound notifications across all previews
    expect(db.prepare('SELECT COUNT(*) FROM feeds').pluck().get()).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM articles').pluck().get()).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM jobs').pluck().get()).toBe(0);
    expect(
      db.prepare('SELECT COUNT(*) FROM feed_fetch_logs').pluck().get(),
    ).toBe(0);
    expect(
      db.prepare('SELECT COUNT(*) FROM app_error_logs').pluck().get(),
    ).toBe(0);
    expect(broadcast).not.toHaveBeenCalled();
    expect(dispatchWebhookEvent).not.toHaveBeenCalled();
    expect(wakePoller).not.toHaveBeenCalled();
  });

  it('confirms a previewed single feed or Reddit source within TTL with zero extra network fetches, and refetches after TTL expiry', async () => {
    const startMs = new Date('2026-12-01T12:00:00Z').getTime();
    vi.useFakeTimers();
    vi.setSystemTime(startMs);

    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { fetchRedditSource } = await import('#lib/server/sources/reddit.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    // 1. Website URL discovering a single RSS feed -> confirm within TTL -> 0 extra fetchFeed calls
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://signal.example.com/feed.xml',
      title: 'Signal Dispatch',
      description: 'Weekly dispatch',
      link: 'https://signal.example.com',
      etag: '"sig-1"',
      format: 'rss',
      items: [
        {
          guid: 'sig-item-1',
          url: 'https://signal.example.com/1',
          title: 'Issue 1',
          publishedAt: new Date(startMs - DAY_MS),
          categories: [],
        },
      ],
    });

    const previewRes = await sendPreview({ url: 'https://signal.example.com' });
    expect(previewRes.status).toBe(200);
    expect(fetchFeed).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(30_000); // Within 5-minute TTL

    const confirmRes = await sendCreate({
      url: 'https://signal.example.com/feed.xml',
      category: 'Newsletters',
    });
    expect(confirmRes.status).toBe(201);
    expect(fetchFeed).toHaveBeenCalledTimes(1); // Zero extra upstream fetches!

    const created = (await confirmRes.json()) as {
      feed: { id: string; url: string; title: string; category: string };
    };
    expect(created.feed).toMatchObject({
      url: 'https://signal.example.com/feed.xml',
      title: 'Signal Dispatch',
      category: 'Newsletters',
    });
    expect(
      db
        .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
        .pluck()
        .get(created.feed.id),
    ).toBe(1);

    // 2. Reddit URL variant previewed -> confirmed within TTL -> 0 extra fetchRedditSource calls
    vi.mocked(fetchRedditSource).mockResolvedValueOnce({
      success: true,
      title: 'r/sveltejs',
      items: [
        {
          guid: 't3_abc',
          url: 'https://www.reddit.com/r/sveltejs/comments/abc/hello/',
          title: 'Svelte 5 Runes',
          publishedAt: new Date(startMs - DAY_MS),
          categories: [],
        },
      ],
    });
    const redditPreviewRes = await sendPreview({
      url: 'https://old.reddit.com/r/sveltejs/',
    });
    expect(redditPreviewRes.status).toBe(200);
    const redditPreviewBody =
      (await redditPreviewRes.json()) as FeedPreviewResponse;
    expect(redditPreviewBody.candidates[0]).toMatchObject({
      url: 'https://www.reddit.com/r/sveltejs',
      description: 'Posts from r/sveltejs on Reddit.',
      siteUrl: 'https://www.reddit.com/r/sveltejs',
      format: 'reddit',
    });
    expect(fetchRedditSource).toHaveBeenCalledTimes(1);

    const redditConfirmRes = await sendCreate({
      url: 'https://www.reddit.com/r/sveltejs',
    });
    expect(redditConfirmRes.status).toBe(201);
    expect(fetchRedditSource).toHaveBeenCalledTimes(1); // Zero extra upstream fetches!

    // 3. Preview a feed, let TTL expire, then confirm -> transparently re-validates via fetchFeed
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://expiring.example.com/rss.xml',
      title: 'Expiring Preview',
      format: 'rss',
      items: [],
    });
    const expPreview = await sendPreview({
      url: 'https://expiring.example.com/rss.xml',
    });
    expect(expPreview.status).toBe(200);
    expect(fetchFeed).toHaveBeenCalledTimes(2);

    // Advance past TTL
    vi.advanceTimersByTime(PREVIEW_CACHE_TTL_MS + 1_000);
    expect(
      getCachedFeedPreview(
        'https://expiring.example.com/rss.xml',
        'https://proxy.example.workers.dev',
        Date.now(),
      ),
    ).toBeNull();

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://expiring.example.com/rss.xml',
      title: 'Refetched After Expiry',
      format: 'rss',
      items: [
        {
          guid: 'fresh-1',
          url: 'https://expiring.example.com/fresh-1',
          title: 'Fresh Post',
          categories: [],
        },
      ],
    });

    const expConfirm = await sendCreate({
      url: 'https://expiring.example.com/rss.xml',
    });
    expect(expConfirm.status).toBe(201);
    expect(fetchFeed).toHaveBeenCalledTimes(3); // Refetched once after expiry
    const expCreated = (await expConfirm.json()) as {
      feed: { id: string; title: string };
    };
    expect(expCreated.feed.title).toBe('Refetched After Expiry');
  });

  it('previews multiple discovered streams with alreadySubscribed flags and subscribes to selected streams at once without refetching', async () => {
    const nowMs = new Date('2026-12-01T12:00:00Z').getTime();
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);

    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    // Seed an already-subscribed hourly links stream
    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, created_at, updated_at)
       VALUES ('existing-links', 'https://pub.example.com/links.json', 'Hourly Links', 'rss', ?, ?)`,
    ).run(nowMs, nowMs);

    const essaysResult = {
      success: true,
      subscriptionUrl: 'https://pub.example.com/essays.xml',
      title: 'Publication Essays',
      description: 'Long-form essays',
      link: 'https://pub.example.com/essays',
      format: 'rss' as const,
      items: [
        {
          guid: 'essay-1',
          url: 'https://pub.example.com/essays/1',
          title: 'Architecture Essay',
          publishedAt: new Date(nowMs - 2 * DAY_MS),
          categories: [],
        },
      ],
    };
    const releasesResult = {
      success: true,
      subscriptionUrl: 'https://pub.example.com/releases.atom',
      title: 'Release Notes',
      description: 'Product changelog',
      link: 'https://pub.example.com/releases',
      format: 'atom' as const,
      items: [
        {
          guid: 'rel-1',
          url: 'https://pub.example.com/releases/1',
          title: 'v2.4 Released',
          publishedAt: new Date(nowMs - 4 * DAY_MS),
          categories: [],
        },
      ],
    };
    const linksResult = {
      success: true,
      subscriptionUrl: 'https://pub.example.com/links.json',
      title: 'Hourly Links',
      description: 'High-volume link blog',
      link: 'https://pub.example.com/links',
      format: 'json' as const,
      items: [
        {
          guid: 'lnk-1',
          url: 'https://pub.example.com/links/1',
          title: 'Link 1',
          publishedAt: new Date(nowMs - 1_000),
          categories: [],
        },
      ],
    };

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...essaysResult,
      discoveredFeeds: [
        {
          url: 'https://pub.example.com/essays.xml',
          linkTitle: 'Essays',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: essaysResult,
        },
        {
          url: 'https://pub.example.com/releases.atom',
          linkTitle: 'Release Notes',
          mimeType: 'application/atom+xml',
          format: 'atom',
          fetchResult: releasesResult,
        },
        {
          url: 'https://pub.example.com/links.json',
          linkTitle: 'Hourly Links',
          mimeType: 'application/feed+json',
          format: 'json',
          fetchResult: linksResult,
        },
      ],
    });

    const previewRes = await sendPreview({ url: 'https://pub.example.com' });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as FeedPreviewResponse;
    expect(previewBody.candidates).toHaveLength(3);
    expect(
      previewBody.candidates.map((c) => ({
        url: c.url,
        alreadySubscribed: c.alreadySubscribed,
        description: c.description,
        siteUrl: c.siteUrl,
      })),
    ).toEqual([
      {
        url: 'https://pub.example.com/essays.xml',
        alreadySubscribed: false,
        description: 'Long-form essays',
        siteUrl: 'https://pub.example.com/essays',
      },
      {
        url: 'https://pub.example.com/releases.atom',
        alreadySubscribed: false,
        description: 'Product changelog',
        siteUrl: 'https://pub.example.com/releases',
      },
      {
        url: 'https://pub.example.com/links.json',
        alreadySubscribed: true,
        description: 'High-volume link blog',
        siteUrl: 'https://pub.example.com/links',
      },
    ]);
    expect(fetchFeed).toHaveBeenCalledTimes(1);

    // Attempting to include an already-subscribed URL returns 409 without partial writes
    const dupMultiRes = await sendCreate({
      urls: [
        'https://pub.example.com/essays.xml',
        'https://pub.example.com/links.json',
      ],
    });
    expect(dupMultiRes.status).toBe(409);
    expect(db.prepare('SELECT COUNT(*) FROM feeds').pluck().get()).toBe(1);

    // Confirming the two unsubscribed streams creates both in one confirmation step with 0 extra fetches
    const multiCreateRes = await sendCreate({
      urls: [
        'https://pub.example.com/essays.xml',
        'https://pub.example.com/releases.atom',
      ],
      category: 'Engineering',
    });
    expect(multiCreateRes.status).toBe(201);
    expect(fetchFeed).toHaveBeenCalledTimes(1); // Zero extra fetches!

    const createdPayload = (await multiCreateRes.json()) as {
      feed: { id: string; url: string };
      feeds: Array<{
        id: string;
        url: string;
        title: string;
        category: string;
      }>;
    };
    expect(createdPayload.feeds).toHaveLength(2);
    expect(createdPayload.feeds.map((f) => f.url)).toEqual([
      'https://pub.example.com/essays.xml',
      'https://pub.example.com/releases.atom',
    ]);
    expect(
      createdPayload.feeds.every((f) => f.category === 'Engineering'),
    ).toBe(true);
    expect(db.prepare('SELECT COUNT(*) FROM feeds').pluck().get()).toBe(3);
    expect(db.prepare('SELECT COUNT(*) FROM articles').pluck().get()).toBe(2);
  });

  it('caps in-memory preview cache size at PREVIEW_CACHE_MAX_ENTRIES using LRU eviction', async () => {
    const baseMs = new Date('2026-12-01T12:00:00Z').getTime();
    vi.useFakeTimers();
    vi.setSystemTime(baseMs);

    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');

    for (let i = 0; i < PREVIEW_CACHE_MAX_ENTRIES + 5; i += 1) {
      const feedUrl = `https://cap-${i}.example.com/rss.xml`;
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        subscriptionUrl: feedUrl,
        title: `Feed ${i}`,
        format: 'rss',
        items: [],
      });
      const res = await sendPreview({ url: feedUrl });
      expect(res.status).toBe(200);

      // Touch entry 0 partway through so it stays warm while entries 1..5 get evicted
      if (i === 10) {
        expect(
          getCachedFeedPreview(
            'https://cap-0.example.com/rss.xml',
            'https://proxy.example.workers.dev',
            Date.now(),
          ),
        ).not.toBeNull();
      }
    }

    expect(getFeedPreviewCacheSize(Date.now())).toBe(PREVIEW_CACHE_MAX_ENTRIES);
    expect(
      getCachedFeedPreview(
        'https://cap-0.example.com/rss.xml',
        'https://proxy.example.workers.dev',
        Date.now(),
      ),
    ).not.toBeNull();
    expect(
      getCachedFeedPreview(
        'https://cap-1.example.com/rss.xml',
        'https://proxy.example.workers.dev',
        Date.now(),
      ),
    ).toBeNull();
    expect(
      getCachedFeedPreview(
        `https://cap-${PREVIEW_CACHE_MAX_ENTRIES + 4}.example.com/rss.xml`,
        'https://proxy.example.workers.dev',
        Date.now(),
      ),
    ).not.toBeNull();
  });

  it('authenticates preview requests, strips credentials from preview and error responses, scopes cache by auth fingerprint, and scopes multi-stream confirmation credentials by origin', async () => {
    const nowMs = new Date('2026-12-01T12:00:00Z').getTime();
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);

    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { buildBasicAuthorizationHeader, revealFeedSecret } =
      await import('#lib/server/feed-auth.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    const expectedAuth = buildBasicAuthorizationHeader(
      'sub@user',
      'super-secret-pass',
    );

    // 1. Credentialed preview bypasses global proxy, authenticates upstream, and never leaks secrets in preview JSON
    vi.mocked(fetchFeed).mockImplementationOnce(async (url, opts) => {
      expect(url).toBe('https://members.example.com/private.xml');
      expect(opts?.proxyBaseUrl).toBeUndefined();
      expect(opts?.authorization).toBe(expectedAuth);
      expect(opts?.cookie).toBe('sid=top-secret-cookie');
      expect(opts?.userAgent).toBe('PrivatePreviewBot/1.0');
      return {
        success: true,
        subscriptionUrl: 'https://members.example.com/private.xml',
        title: 'Subscriber Edition',
        description: 'Members-only briefings',
        link: 'https://leaky-user:leaky-pass@members.example.com/home',
        format: 'rss',
        items: [
          {
            guid: 'priv-1',
            url: 'https://item-user:item-pass@members.example.com/posts/1',
            title: 'Private Dispatch #1',
            publishedAt: new Date(nowMs - DAY_MS),
            categories: [],
          },
        ],
      };
    });

    const previewRes = await sendPreview({
      url: 'https://sub%40user:super-secret-pass@members.example.com/private.xml',
      cookie_header: 'sid=top-secret-cookie',
      user_agent: 'PrivatePreviewBot/1.0',
    });
    expect(previewRes.status).toBe(200);
    const rawPreviewJson = await previewRes.text();
    for (const secretToken of [
      'sub@user',
      'sub%40user',
      'super-secret-pass',
      'top-secret-cookie',
      'leaky-user',
      'leaky-pass',
      'item-user',
      'item-pass',
      'Basic ',
      'v1:',
    ]) {
      expect(rawPreviewJson).not.toContain(secretToken);
    }

    const previewPayload = JSON.parse(rawPreviewJson) as FeedPreviewResponse;
    expect(previewPayload.requestedUrl).toBe(
      'https://members.example.com/private.xml',
    );
    expect(previewPayload.candidates[0]).toMatchObject({
      url: 'https://members.example.com/private.xml',
      siteUrl: 'https://members.example.com/home',
      sampleItems: [
        {
          title: 'Private Dispatch #1',
          url: 'https://members.example.com/posts/1',
        },
      ],
    });

    // Unauthenticated cache lookup must miss an authenticated preview entry
    expect(
      getCachedFeedPreview(
        'https://members.example.com/private.xml',
        'https://proxy.example.workers.dev',
        nowMs,
      ),
    ).toBeNull();

    // Unauthenticated POST /api/feeds misses the authenticated cache and fails upstream 401
    vi.mocked(fetchFeed)
      .mockResolvedValueOnce({
        success: false,
        httpStatus: 401,
        error: 'HTTP 401 Unauthorized',
        items: [],
      })
      .mockResolvedValueOnce({
        success: false,
        httpStatus: 401,
        error: 'HTTP 401 Unauthorized',
        items: [],
      });
    const unauthConfirm = await sendCreate({
      url: 'https://members.example.com/private.xml',
    });
    expect(unauthConfirm.status).toBe(422);
    expect(fetchFeed).toHaveBeenCalledTimes(3);

    // Authenticated POST /api/feeds with matching credentials hits cache (0 extra fetchFeed calls!)
    const authedConfirm = await sendCreate({
      url: 'https://members.example.com/private.xml',
      origin_url: 'https://members.example.com/private.xml',
      auth_username: 'sub@user',
      auth_password: 'super-secret-pass',
      cookie_header: 'sid=top-secret-cookie',
      user_agent: 'PrivatePreviewBot/1.0',
    });
    expect(authedConfirm.status).toBe(201);
    expect(fetchFeed).toHaveBeenCalledTimes(3); // Zero extra upstream fetches!

    const confirmRaw = await authedConfirm.text();
    expect(confirmRaw).not.toContain('super-secret-pass');
    expect(confirmRaw).not.toContain('top-secret-cookie');
    expect(confirmRaw).not.toContain('v1:');
    const confirmBody = JSON.parse(confirmRaw) as {
      feed: {
        id: string;
        url: string;
        auth_username: string;
        has_auth_password: boolean;
        has_cookie_header: boolean;
        user_agent: string;
        use_proxy: number;
      };
    };
    expect(confirmBody.feed).toMatchObject({
      url: 'https://members.example.com/private.xml',
      auth_username: 'sub@user',
      has_auth_password: true,
      has_cookie_header: true,
      user_agent: 'PrivatePreviewBot/1.0',
      use_proxy: 0,
    });
    const storedPrivate = db
      .prepare('SELECT auth_password, cookie_header FROM feeds WHERE id = ?')
      .get(confirmBody.feed.id) as {
      auth_password: string;
      cookie_header: string;
    };
    expect(revealFeedSecret(storedPrivate.auth_password)).toBe(
      'super-secret-pass',
    );
    expect(revealFeedSecret(storedPrivate.cookie_header)).toBe(
      'sid=top-secret-cookie',
    );

    // 2. Failed preview redacts any embedded URL credentials from upstream error strings
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      error:
        'Upstream rejected https://err-user:err-pass@members.example.com/fail.xml',
      items: [],
    });
    const failedPreview = await sendPreview({
      url: 'https://err-user:err-pass@members.example.com/fail.xml',
    });
    expect(failedPreview.status).toBe(422);
    const failedText = await failedPreview.text();
    expect(failedText).not.toContain('err-user');
    expect(failedText).not.toContain('err-pass');

    // 3. Multi-stream preview + confirmation scopes sensitive credentials strictly to same-origin streams and redacts feeds[]
    const sameOriginStream = {
      success: true,
      subscriptionUrl: 'https://hub.example.com/insider.xml',
      title: 'Insider Stream',
      format: 'rss' as const,
      items: [],
    };
    const crossOriginStream = {
      success: true,
      subscriptionUrl: 'https://cdn.external.org/public.atom',
      title: 'Public CDN Stream',
      format: 'atom' as const,
      items: [],
    };
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...sameOriginStream,
      discoveredFeeds: [
        {
          url: sameOriginStream.subscriptionUrl,
          linkTitle: 'Insider Stream',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: sameOriginStream,
          usedSensitiveAuthHeaders: true,
        },
        {
          url: crossOriginStream.subscriptionUrl,
          linkTitle: 'Public CDN Stream',
          mimeType: 'application/atom+xml',
          format: 'atom',
          fetchResult: crossOriginStream,
          usedSensitiveAuthHeaders: false,
        },
      ],
    });

    const multiPreviewRes = await sendPreview({
      url: 'https://hub.example.com/',
      auth_username: 'hub-member',
      auth_password: 'hub-password',
      cookie_header: 'hub_sid=secret-999',
      user_agent: 'HubReader/2.0',
    });
    expect(multiPreviewRes.status).toBe(200);
    const callsBeforeMultiConfirm = vi.mocked(fetchFeed).mock.calls.length;

    const multiConfirmRes = await sendCreate({
      urls: [
        'https://hub.example.com/insider.xml',
        'https://cdn.external.org/public.atom',
      ],
      origin_url: 'https://hub.example.com/',
      auth_username: 'hub-member',
      auth_password: 'hub-password',
      cookie_header: 'hub_sid=secret-999',
      user_agent: 'HubReader/2.0',
    });
    expect(multiConfirmRes.status).toBe(201);
    // Both same-origin and cross-origin streams hit their respective preview cache entries!
    expect(vi.mocked(fetchFeed).mock.calls.length).toBe(
      callsBeforeMultiConfirm,
    );

    const multiRaw = await multiConfirmRes.text();
    expect(multiRaw).not.toContain('hub-password');
    expect(multiRaw).not.toContain('secret-999');
    expect(multiRaw).not.toContain('v1:');
    const multiBody = JSON.parse(multiRaw) as {
      feeds: Array<{
        id: string;
        url: string;
        auth_username: string;
        has_auth_password: boolean;
        has_cookie_header: boolean;
        user_agent: string;
      }>;
    };
    expect(multiBody.feeds).toEqual([
      expect.objectContaining({
        url: 'https://hub.example.com/insider.xml',
        auth_username: 'hub-member',
        has_auth_password: true,
        has_cookie_header: true,
        user_agent: 'HubReader/2.0',
      }),
      expect.objectContaining({
        url: 'https://cdn.external.org/public.atom',
        auth_username: '',
        has_auth_password: false,
        has_cookie_header: false,
        user_agent: 'HubReader/2.0',
      }),
    ]);

    const cdnStored = db
      .prepare(
        'SELECT auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE url = ?',
      )
      .get('https://cdn.external.org/public.atom');
    expect(cdnStored).toEqual({
      auth_username: '',
      auth_password: '',
      cookie_header: '',
      user_agent: 'HubReader/2.0',
    });
  });

  it('drops Authorization and Cookie when POST /api/feeds/preview follows a cross-origin redirect and never echoes secrets', async () => {
    const dns = await import('node:dns/promises');
    const dnsSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const actualFetcher = await vi.importActual<
      typeof import('#lib/server/feed/fetcher.ts')
    >('#lib/server/feed/fetcher.ts');
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');

    const observedHops: Array<{
      url: string;
      authorization: string | null;
      cookie: string | null;
      userAgent: string | null;
    }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const target = String(input);
        const headers = new Headers(init?.headers);
        observedHops.push({
          url: target,
          authorization: headers.get('authorization'),
          cookie: headers.get('cookie'),
          userAgent: headers.get('user-agent'),
        });
        if (target === 'https://origin-a.example.com/private-feed.xml') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cdn-b.example.net/public-feed.xml' },
          });
        }
        return new Response(
          '<rss version="2.0"><channel><title>Redirected Preview</title><item><title>Item 1</title><link>https://cdn-b.example.net/1</link></item></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        );
      }),
    );
    vi.mocked(fetchFeed).mockImplementationOnce(actualFetcher.fetchFeed);

    try {
      const res = await sendPreview({
        url: 'https://redir-user:redir-secret@origin-a.example.com/private-feed.xml',
        cookie_header: 'auth_token=never-cross-origin',
        user_agent: 'PreviewRedirectAgent/1.0',
      });
      expect(res.status).toBe(200);

      expect(observedHops).toEqual([
        {
          url: 'https://origin-a.example.com/private-feed.xml',
          authorization: `Basic ${Buffer.from('redir-user:redir-secret', 'utf8').toString('base64')}`,
          cookie: 'auth_token=never-cross-origin',
          userAgent: 'PreviewRedirectAgent/1.0',
        },
        {
          url: 'https://cdn-b.example.net/public-feed.xml',
          authorization: null,
          cookie: null,
          userAgent: 'PreviewRedirectAgent/1.0',
        },
      ]);

      const text = await res.text();
      expect(text).not.toContain('redir-user');
      expect(text).not.toContain('redir-secret');
      expect(text).not.toContain('never-cross-origin');
      expect(text).not.toContain('Basic ');

      // Permanent 301 cross-origin redirect drops sensitive headers, hits preview cache on confirm, and clears stored credentials on the created feed
      const { getDb } = await import('#lib/server/db/index.ts');
      const db = getDb();
      observedHops.length = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL, init?: RequestInit) => {
          const target = String(input);
          const headers = new Headers(init?.headers);
          observedHops.push({
            url: target,
            authorization: headers.get('authorization'),
            cookie: headers.get('cookie'),
            userAgent: headers.get('user-agent'),
          });
          if (target === 'https://origin-a.example.com/permanent-feed.xml') {
            return new Response(null, {
              status: 301,
              headers: {
                location: 'https://cdn-b.example.net/permanent-public.xml',
              },
            });
          }
          return new Response(
            '<rss version="2.0"><channel><title>Permanent Redirected Feed</title><item><guid>p-1</guid><title>Perm Item 1</title><link>https://cdn-b.example.net/p1</link></item></channel></rss>',
            { headers: { 'content-type': 'application/rss+xml' } },
          );
        }),
      );
      vi.mocked(fetchFeed).mockImplementation(actualFetcher.fetchFeed);

      const permCreds = ['perm-user', 'perm-secret'].join(':');
      const permPreviewRes = await sendPreview({
        url: `https://${permCreds}@origin-a.example.com/permanent-feed.xml`,
        cookie_header: 'perm_sid=never-persist-cross-origin',
        user_agent: 'PermPreviewAgent/1.0',
      });
      expect(permPreviewRes.status).toBe(200);
      expect(observedHops).toEqual([
        {
          url: 'https://origin-a.example.com/permanent-feed.xml',
          authorization: `Basic ${Buffer.from(permCreds, 'utf8').toString('base64')}`,
          cookie: 'perm_sid=never-persist-cross-origin',
          userAgent: 'PermPreviewAgent/1.0',
        },
        {
          url: 'https://cdn-b.example.net/permanent-public.xml',
          authorization: null,
          cookie: null,
          userAgent: 'PermPreviewAgent/1.0',
        },
      ]);

      const permPreviewRaw = await permPreviewRes.text();
      for (const secret of [
        'perm-user',
        'perm-secret',
        'never-persist-cross-origin',
        'Basic ',
        'v1:',
      ]) {
        expect(permPreviewRaw).not.toContain(secret);
      }
      const permPreviewBody = JSON.parse(permPreviewRaw) as FeedPreviewResponse;
      expect(permPreviewBody.candidates[0]?.url).toBe(
        'https://cdn-b.example.net/permanent-public.xml',
      );

      // Confirming subscription hits preview cache (zero extra upstream HTTP hops!) and does not persist old-origin secrets
      observedHops.length = 0;
      const permConfirmRes = await sendCreate({
        url: 'https://cdn-b.example.net/permanent-public.xml',
        origin_url: 'https://origin-a.example.com/permanent-feed.xml',
        auth_username: 'perm-user',
        auth_password: 'perm-secret',
        cookie_header: 'perm_sid=never-persist-cross-origin',
        user_agent: 'PermPreviewAgent/1.0',
      });
      expect(permConfirmRes.status).toBe(201);
      expect(observedHops).toEqual([]);

      const permConfirmRaw = await permConfirmRes.text();
      for (const secret of [
        'perm-user',
        'perm-secret',
        'never-persist-cross-origin',
        'Basic ',
        'v1:',
      ]) {
        expect(permConfirmRaw).not.toContain(secret);
      }

      const permStored = db
        .prepare(
          'SELECT url, auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE url = ?',
        )
        .get('https://cdn-b.example.net/permanent-public.xml');
      expect(permStored).toEqual({
        url: 'https://cdn-b.example.net/permanent-public.xml',
        auth_username: '',
        auth_password: '',
        cookie_header: '',
        user_agent: 'PermPreviewAgent/1.0',
      });
    } finally {
      vi.unstubAllGlobals();
      dnsSpy.mockRestore();
    }
  });
});
