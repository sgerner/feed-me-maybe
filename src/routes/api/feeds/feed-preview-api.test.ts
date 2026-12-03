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
  clearDiscoveryCache,
  DISCOVERY_CACHE_TTL_MS,
} from '#lib/server/feed-management.ts';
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
    clearDiscoveryCache();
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
    clearDiscoveryCache();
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
      'https://user:pass@example.com/feed.xml',
    ]) {
      const badPreview = await sendPreview({ url: unsafeUrl });
      expect(badPreview.status).toBe(400);
      expect(await badPreview.json()).toEqual({
        error: 'Only public http/https feed URLs are supported',
        field: 'url',
      });

      const badMultiCreate = await sendCreate({
        urls: ['https://example.com/ok.xml', unsafeUrl],
      });
      expect(badMultiCreate.status).toBe(400);
      expect(await badMultiCreate.json()).toEqual({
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

  it('preserves session-bound discoveryToken, per-candidate use_proxy, <link title> stream protection across refreshes, and discover:false expired-token fallback across preview and multi-stream creation', async () => {
    const startMs = new Date('2026-12-01T12:00:00Z').getTime();
    vi.useFakeTimers();
    vi.setSystemTime(startMs);

    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    const postsStream = {
      success: true,
      subscriptionUrl: 'https://hub-combined.example.com/posts.xml',
      title: 'Shared Hub Title',
      description: 'Engineering deep dives',
      link: 'https://hub-combined.example.com/posts',
      etag: '"posts-v1"',
      format: 'rss' as const,
      items: [
        {
          guid: 'post-1',
          url: 'https://hub-combined.example.com/posts/1',
          title: 'Zero-Refetch Post',
          publishedAt: new Date(startMs - DAY_MS),
          categories: [],
        },
      ],
    };
    const changelogStream = {
      success: true,
      subscriptionUrl: 'https://hub-combined.example.com/changelog.json',
      title: 'Shared Hub Title',
      description: 'Release notes',
      link: 'https://hub-combined.example.com/changelog',
      etag: '"chg-v1"',
      format: 'json' as const,
      items: [
        {
          guid: 'chg-1',
          url: 'https://hub-combined.example.com/changelog/1',
          title: 'v3.0 Shipped',
          publishedAt: new Date(startMs - 2 * DAY_MS),
          categories: [],
        },
      ],
    };

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...postsStream,
      discoveredFeeds: [
        {
          url: 'https://hub-combined.example.com/posts.xml',
          linkTitle: 'Engineering Deep Dives',
          mimeType: 'application/rss+xml',
          format: 'rss',
          useProxy: true,
          autoEnabledProxy: true,
          fetchResult: postsStream,
        },
        {
          url: 'https://hub-combined.example.com/changelog.json',
          linkTitle: 'Product Changelog',
          mimeType: 'application/feed+json',
          format: 'json',
          useProxy: false,
          autoEnabledProxy: false,
          fetchResult: changelogStream,
        },
      ],
    });

    const previewRes = await sendPreview(
      { url: 'https://hub-combined.example.com' },
      'sess-owner',
    );
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as FeedPreviewResponse;
    expect(previewBody.discoveryToken).toBeTruthy();
    expect(previewBody.candidates).toHaveLength(2);
    expect(previewBody.candidates[0]).toMatchObject({
      url: 'https://hub-combined.example.com/posts.xml',
      title: 'Engineering Deep Dives',
      hasStreamTitle: true,
    });
    expect(previewBody.candidates[1]).toMatchObject({
      url: 'https://hub-combined.example.com/changelog.json',
      title: 'Product Changelog',
      hasStreamTitle: true,
    });

    // Upstream starts rate limiting with HTTP 429
    vi.mocked(fetchFeed).mockResolvedValue({
      success: false,
      httpStatus: 429,
      error: 'HTTP error 429',
      items: [],
    });

    // Cross-session replay of sess-owner's discoveryToken does not consume cached entries
    const crossSessionRes = await sendCreate(
      {
        urls: ['https://hub-combined.example.com/posts.xml'],
        discoveryToken: previewBody.discoveryToken,
      },
      'sess-intruder',
    );
    expect(crossSessionRes.status).toBe(422);

    const callsBeforeOwnerConfirm = vi.mocked(fetchFeed).mock.calls.length;

    // Owner confirms both streams at once with zero upstream HTTP requests
    const confirmBothRes = await sendCreate(
      {
        urls: [
          'https://hub-combined.example.com/posts.xml',
          'https://hub-combined.example.com/changelog.json',
        ],
        category: 'Updates',
        discoveryToken: previewBody.discoveryToken,
      },
      'sess-owner',
    );
    expect(confirmBothRes.status).toBe(201);
    expect(vi.mocked(fetchFeed).mock.calls.length).toBe(
      callsBeforeOwnerConfirm,
    );

    const createdBoth = (await confirmBothRes.json()) as {
      feeds: Array<{
        id: string;
        url: string;
        title: string;
        custom_title: number;
        use_proxy: number;
      }>;
    };
    expect(createdBoth.feeds).toMatchObject([
      {
        url: 'https://hub-combined.example.com/posts.xml',
        title: 'Engineering Deep Dives',
        custom_title: 1,
        use_proxy: 1,
      },
      {
        url: 'https://hub-combined.example.com/changelog.json',
        title: 'Product Changelog',
        custom_title: 1,
        use_proxy: 0,
      },
    ]);

    // Subsequent background poll keeps stream-specific <link title> instead of overwriting with Shared Hub Title
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...postsStream,
      etag: '"posts-v2"',
      title: 'Shared Hub Title',
    });
    const refreshPosts = await ingestFeed({
      feedId: createdBoth.feeds[0].id,
      force: true,
    });
    expect(refreshPosts.success).toBe(true);
    expect(
      db
        .prepare('SELECT title, custom_title FROM feeds WHERE id = ?')
        .get(createdBoth.feeds[0].id),
    ).toEqual({
      title: 'Engineering Deep Dives',
      custom_title: 1,
    });

    // Expired discoveryToken on multi-stream confirmation validates with discover: false and preserves candidateTitles
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...postsStream,
      subscriptionUrl: 'https://exp-hub.example.com/feed',
      discoveredFeeds: [
        {
          url: 'https://exp-hub.example.com/feed',
          linkTitle: 'Negotiated Stream',
          mimeType: 'application/feed+json',
          format: 'json',
          fetchResult: {
            ...changelogStream,
            subscriptionUrl: 'https://exp-hub.example.com/feed',
          },
        },
        {
          url: 'https://exp-hub.example.com/comments.xml',
          linkTitle: 'Comments Stream',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: {
            ...postsStream,
            subscriptionUrl: 'https://exp-hub.example.com/comments.xml',
          },
        },
      ],
    });
    const expPreview = await sendPreview(
      { url: 'https://exp-hub.example.com' },
      'sess-owner',
    );
    const expBody = (await expPreview.json()) as FeedPreviewResponse;
    vi.advanceTimersByTime(
      Math.max(PREVIEW_CACHE_TTL_MS, DISCOVERY_CACHE_TTL_MS) + 1_000,
    );

    vi.mocked(fetchFeed).mockImplementationOnce(async (targetUrl, opts) => {
      expect(targetUrl).toBe('https://exp-hub.example.com/feed');
      expect(opts?.discover).toBe(false);
      return {
        ...changelogStream,
        subscriptionUrl: 'https://exp-hub.example.com/feed',
        title: 'Shared Hub Title',
      };
    });

    const expConfirm = await sendCreate(
      {
        urls: ['https://exp-hub.example.com/feed'],
        discoveryToken: expBody.discoveryToken,
        candidateTitles: {
          'https://exp-hub.example.com/feed': 'Negotiated Stream',
        },
      },
      'sess-owner',
    );
    expect(expConfirm.status).toBe(201);
    const expCreated = (await expConfirm.json()) as {
      feeds: Array<{ url: string; title: string; custom_title: number }>;
    };
    expect(expCreated.feeds).toMatchObject([
      {
        url: 'https://exp-hub.example.com/feed',
        title: 'Negotiated Stream',
        custom_title: 1,
      },
    ]);
  });
});
