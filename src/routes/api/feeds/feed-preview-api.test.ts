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
import { stringifySetCookie } from 'cookie';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

vi.mock('$app/env', () => ({
  building: true,
  dev: true,
}));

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
  getCachedFeedDiscovery,
  getCachedFeedPreview,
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
    vi.mocked(dispatchWebhookEvent).mockReset().mockResolvedValue({
      queued: 0,
      failed: 0,
      deliveryIds: [],
      errors: [],
    });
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

    const loopbackAuth = ['private-user', 'private-pass'].join(':');
    for (const unsafeUrl of [
      'http://127.0.0.1/feed.xml',
      'http://localhost:8080/rss',
      'http://192.168.1.10/feed.xml',
      'file:///etc/passwd',
      `http://${loopbackAuth}@127.0.0.1/feed.xml`,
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

  it('normalizes schemeless domains and Reddit shorthands on preview and multi-stream subscribe while rejecting unsafe schemes and localhost', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { fetchRedditSource } = await import('#lib/server/sources/reddit.ts');

    for (const rejectedShorthand of [
      'javascript:alert(1)',
      'ftp://example.com/feed.xml',
      'localhost:3000/rss.xml',
    ]) {
      const rejectedRes = await sendPreview({ url: rejectedShorthand });
      expect(rejectedRes.status).toBe(400);
    }

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://bare.example.com/rss.xml',
      title: 'Bare Domain Feed',
      format: 'rss',
      items: [],
    });
    const barePreview = await sendPreview({ url: 'bare.example.com' });
    expect(barePreview.status).toBe(200);
    const bareBody = (await barePreview.json()) as FeedPreviewResponse;
    expect(bareBody.requestedUrl).toBe('https://bare.example.com/');
    expect(bareBody.candidates[0]?.url).toBe(
      'https://bare.example.com/rss.xml',
    );

    vi.mocked(fetchRedditSource).mockResolvedValueOnce({
      success: true,
      title: 'r/typescript',
      items: [],
    });
    const redditShorthandPreview = await sendPreview({ url: 'r/typescript' });
    expect(redditShorthandPreview.status).toBe(200);
    const redditBody =
      (await redditShorthandPreview.json()) as FeedPreviewResponse;
    expect(redditBody.sourceType).toBe('reddit');
    expect(redditBody.candidates[0]?.url).toBe(
      'https://www.reddit.com/r/typescript',
    );

    const multiCreate = await sendCreate({
      urls: ['bare.example.com/rss.xml', 'r/typescript'],
      category: 'Dev',
    });
    expect(multiCreate.status).toBe(201);
    expect(fetchFeed).toHaveBeenCalledTimes(1);
    expect(fetchRedditSource).toHaveBeenCalledTimes(1);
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
          useProxy: true,
          autoEnabledProxy: true,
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
        use_proxy: number;
      }>;
    };
    expect(createdPayload.feeds).toHaveLength(2);
    expect(
      createdPayload.feeds.map((f) => ({
        url: f.url,
        use_proxy: f.use_proxy,
      })),
    ).toEqual([
      { url: 'https://pub.example.com/essays.xml', use_proxy: 0 },
      { url: 'https://pub.example.com/releases.atom', use_proxy: 1 },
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

    expect(
      getCachedFeedPreview(
        'https://cap-0.example.com/rss.xml',
        'https://proxy.example.workers.dev',
        Date.now(),
      ),
    ).not.toBeNull();
    for (let evictedIndex = 1; evictedIndex <= 5; evictedIndex += 1) {
      expect(
        getCachedFeedPreview(
          `https://cap-${evictedIndex}.example.com/rss.xml`,
          'https://proxy.example.workers.dev',
          Date.now(),
        ),
      ).toBeNull();
    }
    for (
      let retainedIndex = 6;
      retainedIndex < PREVIEW_CACHE_MAX_ENTRIES + 5;
      retainedIndex += 1
    ) {
      expect(
        getCachedFeedPreview(
          `https://cap-${retainedIndex}.example.com/rss.xml`,
          'https://proxy.example.workers.dev',
          Date.now(),
        ),
      ).not.toBeNull();
    }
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
    const leakyCreds = ['leaky-user', 'leaky-pass'].join(':');
    const itemCreds = ['item-user', 'item-pass'].join(':');
    const subPreviewCreds = ['sub%40user', 'super-secret-pass'].join(':');
    const errCreds = ['err-user', 'err-pass'].join(':');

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
        link: `https://${leakyCreds}@members.example.com/home`,
        format: 'rss',
        items: [
          {
            guid: 'priv-1',
            url: `https://${itemCreds}@members.example.com/posts/1`,
            title: 'Private Dispatch #1',
            publishedAt: new Date(nowMs - DAY_MS),
            categories: [],
          },
        ],
      };
    });

    const previewRes = await sendPreview({
      url: `https://${subPreviewCreds}@members.example.com/private.xml`,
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
      error: `Upstream rejected https://${errCreds}@members.example.com/fail.xml`,
      items: [],
    });
    const failedPreview = await sendPreview({
      url: `https://${errCreds}@members.example.com/fail.xml`,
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
      discover: false,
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
      const redirCreds = ['redir-user', 'redir-secret'].join(':');
      const res = await sendPreview({
        url: `https://${redirCreds}@origin-a.example.com/private-feed.xml`,
        cookie_header: 'auth_token=never-cross-origin',
        user_agent: 'PreviewRedirectAgent/1.0',
      });
      expect(res.status).toBe(200);

      expect(observedHops).toEqual([
        {
          url: 'https://origin-a.example.com/private-feed.xml',
          authorization: `Basic ${Buffer.from(redirCreds, 'utf8').toString('base64')}`,
          cookie: 'auth_token=never-cross-origin',
          userAgent: 'PreviewRedirectAgent/1.0',
        },
        {
          url: 'https://cdn-b.example.net/public-feed.xml',
          authorization: null,
          cookie: null,
          userAgent: 'PreviewRedirectAgent/1.0',
        },
        {
          url: 'https://origin-a.example.com/',
          authorization: null,
          cookie: null,
          userAgent: 'PreviewRedirectAgent/1.0',
        },
        {
          url: 'https://origin-a.example.com/favicon.ico',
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
        {
          url: 'https://cdn-b.example.net/',
          authorization: null,
          cookie: null,
          userAgent: 'PermPreviewAgent/1.0',
        },
        {
          url: 'https://cdn-b.example.net/favicon.ico',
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
        discover: false,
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

  it('preserves cached preview streams across css_selector validation errors and queues provenance-aware crawls on multi-stream confirmation', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const longTeaser = 'Summary teaser exceeding 500 characters. '.repeat(15);

    const summaryResult = {
      success: true,
      subscriptionUrl: 'https://multi.example.com/summary.xml',
      title: 'Summary Stream',
      format: 'rss' as const,
      items: [
        {
          guid: 'sum-1',
          url: 'https://multi.example.com/posts/sum-1',
          title: 'Long Teaser Entry',
          summary: longTeaser.slice(0, 500),
          content: `<p>${longTeaser}</p>`,
          bodyOrigin: 'summary' as const,
          categories: [],
        },
      ],
    };
    const fullResult = {
      success: true,
      subscriptionUrl: 'https://multi.example.com/full.atom',
      title: 'Full Stream',
      format: 'atom' as const,
      items: [
        {
          guid: 'full-1',
          url: 'https://multi.example.com/posts/full-1',
          title: 'Full Body Entry',
          summary: 'Short abstract.',
          content:
            '<p>Short abstract.</p><p>Complete inline body from Atom content.</p>',
          bodyOrigin: 'full' as const,
          categories: [],
        },
      ],
    };

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...summaryResult,
      discoveredFeeds: [
        {
          url: 'https://multi.example.com/summary.xml',
          linkTitle: 'Summary Stream',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: summaryResult,
        },
        {
          url: 'https://multi.example.com/full.atom',
          linkTitle: 'Full Stream',
          mimeType: 'application/atom+xml',
          format: 'atom',
          fetchResult: fullResult,
        },
      ],
    });

    const previewRes = await sendPreview({ url: 'https://multi.example.com' });
    expect(previewRes.status).toBe(200);
    expect(fetchFeed).toHaveBeenCalledTimes(1);

    // Invalid css_selector returns 400 without evicting cached preview streams
    const badSelectorRes = await sendCreate({
      urls: [
        'https://multi.example.com/summary.xml',
        'https://multi.example.com/full.atom',
      ],
      fetch_full_text: true,
      css_selector: 'article[unclosed',
    });
    expect(badSelectorRes.status).toBe(400);
    expect(await badSelectorRes.json()).toMatchObject({
      field: 'css_selector',
    });

    // Subsequent confirmation with valid css_selector reuses cached streams with zero extra fetches
    const createRes = await sendCreate({
      urls: [
        'https://multi.example.com/summary.xml',
        'https://multi.example.com/full.atom',
      ],
      category: 'Deep Dives',
      fetch_full_text: true,
      css_selector: '  article .post-body  ',
    });
    expect(createRes.status).toBe(201);
    expect(fetchFeed).toHaveBeenCalledTimes(1);

    const created = (await createRes.json()) as {
      feeds: Array<{
        id: string;
        url: string;
        fetch_full_text: number;
        css_selector: string;
      }>;
    };
    expect(created.feeds).toHaveLength(2);
    expect(created.feeds).toEqual([
      expect.objectContaining({
        url: 'https://multi.example.com/summary.xml',
        fetch_full_text: 1,
        css_selector: 'article .post-body',
      }),
      expect.objectContaining({
        url: 'https://multi.example.com/full.atom',
        fetch_full_text: 1,
        css_selector: 'article .post-body',
      }),
    ]);

    const storedArticles = db
      .prepare('SELECT guid, body_origin FROM articles ORDER BY guid ASC')
      .all();
    expect(storedArticles).toEqual([
      { guid: 'full-1', body_origin: 'full' },
      { guid: 'sum-1', body_origin: 'summary' },
    ]);

    // Both the summary stub AND the selector-configured full inline article queued crawls
    const crawlJobs = db
      .prepare(
        `SELECT json_extract(payload, '$.cssSelector') AS css_selector, status
         FROM jobs
         WHERE type = 'article_crawl'`,
      )
      .all();
    expect(crawlJobs).toEqual([
      { css_selector: 'article .post-body', status: 'queued' },
      { css_selector: 'article .post-body', status: 'queued' },
    ]);
  });

  it('enforces the hooks.server CSRF contract with bounded single-retry recovery across #265 preview, multi-stream subscription, and OPML import requests', async () => {
    const { handle } = await import('../../../hooks.server');
    const { POST: importOpmlPost } = await import('../opml/import/+server');
    const { fetchWithCsrf } = await import('#lib/client/csrf.ts');
    const { createSession, getSessionCookieName } =
      await import('#lib/server/auth/session.ts');
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');

    const session = createSession();
    const jar = new Map<string, string>([[getSessionCookieName(), session.id]]);
    let documentCookie = '';
    const syncDocumentCookieFromSetCookies = (setCookies: string[]) => {
      for (const raw of setCookies) {
        const firstSegment = raw.split(';')[0] ?? '';
        const eqIndex = firstSegment.indexOf('=');
        if (eqIndex <= 0) continue;
        const name = firstSegment.slice(0, eqIndex).trim();
        const value = firstSegment.slice(eqIndex + 1).trim();
        if (raw.includes('Max-Age=0')) {
          jar.delete(name);
        } else {
          jar.set(name, value);
        }
      }
      documentCookie = [...jar.entries()]
        .filter(([name]) => name !== getSessionCookieName())
        .map(([name, value]) => `${name}=${value}`)
        .join('; ');
    };

    const cookiesAdapter = {
      get: (name: string) => jar.get(name),
      set: (name: string, value: string, options?: Record<string, unknown>) => {
        if (options?.maxAge === 0) jar.delete(name);
        else jar.set(name, value);
      },
      delete: (name: string) => {
        jar.delete(name);
      },
      serialize: (
        name: string,
        value: string,
        options: Record<string, unknown> = {},
      ) =>
        stringifySetCookie({
          name,
          value,
          httpOnly: true,
          path: '/',
          sameSite: 'lax',
          ...options,
        } as Parameters<typeof stringifySetCookie>[0]),
    };

    let networkCalls = 0;
    let forceForbidden = false;
    let rotateEveryForbiddenCounter = 0;

    vi.stubGlobal('document', {
      get cookie() {
        return documentCookie;
      },
      set cookie(value: string) {
        documentCookie = value;
      },
    });

    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        networkCalls += 1;
        const urlStr = typeof input === 'string' ? input : input.toString();
        const url = new URL(urlStr, 'http://localhost');
        const request = new Request(url, init);

        if (forceForbidden) {
          rotateEveryForbiddenCounter += 1;
          const rotated = `forced-csrf-${rotateEveryForbiddenCounter}`;
          const res = new Response(
            JSON.stringify({ error: 'CSRF validation failed' }),
            {
              status: 403,
              headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
                'Set-Cookie': `feed-me-maybe-csrf=${rotated}; Path=/; SameSite=Strict`,
              },
            },
          );
          syncDocumentCookieFromSetCookies(res.headers.getSetCookie());
          return res;
        }

        const event = {
          cookies: cookiesAdapter,
          locals: {} as App.Locals,
          request,
          url,
        };
        const response = await handle({
          event: event as unknown as Parameters<typeof handle>[0]['event'],
          resolve: async (resolvedEvent) => {
            if (resolvedEvent.url.pathname === '/api/feeds/preview') {
              return previewFeedPost(
                resolvedEvent as unknown as Parameters<
                  typeof previewFeedPost
                >[0],
              );
            }
            if (resolvedEvent.url.pathname === '/api/feeds') {
              return createFeedPost(
                resolvedEvent as unknown as Parameters<
                  typeof createFeedPost
                >[0],
              );
            }
            if (resolvedEvent.url.pathname === '/api/opml/import') {
              return importOpmlPost(
                resolvedEvent as unknown as Parameters<
                  typeof importOpmlPost
                >[0],
              );
            }
            return new Response('Not found', { status: 404 });
          },
        });
        syncDocumentCookieFromSetCookies(response.headers.getSetCookie());
        return response;
      },
    );

    try {
      const streamA = {
        success: true,
        subscriptionUrl: 'https://csrf-pub.example.com/a.xml',
        title: 'Stream A',
        format: 'rss' as const,
        items: [],
      };
      const streamB = {
        success: true,
        subscriptionUrl: 'https://csrf-pub.example.com/b.atom',
        title: 'Stream B',
        format: 'atom' as const,
        items: [],
      };
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        ...streamA,
        discoveredFeeds: [
          {
            url: streamA.subscriptionUrl,
            mimeType: 'application/rss+xml',
            format: 'rss',
            fetchResult: streamA,
          },
          {
            url: streamB.subscriptionUrl,
            mimeType: 'application/atom+xml',
            format: 'atom',
            fetchResult: streamB,
          },
        ],
      });

      // 1. Missing/expired CSRF cookie on POST /api/feeds/preview -> 403 rotates cookie -> 1 retry -> 200
      const previewRes = await fetchWithCsrf('/api/feeds/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://csrf-pub.example.com' }),
      });
      expect(previewRes.status).toBe(200);
      expect(networkCalls).toBe(2); // Initial 403 + 1 retry
      expect(fetchFeed).toHaveBeenCalledTimes(1);

      // 2. Multi-stream POST /api/feeds uses refreshed CSRF cookie on first try and reuses preview cache (0 extra fetchFeed calls)
      networkCalls = 0;
      const createRes = await fetchWithCsrf('/api/feeds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          urls: [streamA.subscriptionUrl, streamB.subscriptionUrl],
          category: 'Security',
        }),
      });
      expect(createRes.status).toBe(201);
      expect(networkCalls).toBe(1);
      expect(fetchFeed).toHaveBeenCalledTimes(1);

      // 2b. POST /api/opml/import with expired CSRF cookie recovers in 1 retry
      jar.delete('feed-me-maybe-csrf');
      documentCookie = 'feed-me-maybe-csrf=stale-opml-csrf';
      networkCalls = 0;
      const opmlRes = await fetchWithCsrf('/api/opml/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          opml: '<?xml version="1.0"?><opml version="2.0"><body><outline text="OPML Feed" xmlUrl="https://opml.example.com/rss.xml"/></body></opml>',
        }),
      });
      expect(opmlRes.status).toBe(200);
      expect(networkCalls).toBe(2);

      // 3. Persistent 403 responses are strictly bounded to 1 retry (2 network calls max)
      networkCalls = 0;
      forceForbidden = true;
      const boundedRes = await fetchWithCsrf('/api/feeds/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://csrf-pub.example.com' }),
      });
      expect(boundedRes.status).toBe(403);
      expect(networkCalls).toBe(2);
      forceForbidden = false;

      // 4. Expired/revoked session on POST /api/feeds/preview returns 401 with session-clearing Set-Cookie and 0 retries
      jar.set(getSessionCookieName(), 'expired-session-token');
      networkCalls = 0;
      const unauthRes = await fetchWithCsrf('/api/feeds/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://csrf-pub.example.com' }),
      });
      expect(unauthRes.status).toBe(401);
      expect(networkCalls).toBe(1);
      expect(jar.has(getSessionCookieName())).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves lazy sanitization getters in consolidated preview cache and protects distinct stream link titles across polls', async () => {
    const nowMs = new Date('2026-12-01T12:00:00Z').getTime();
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);

    const { attachLazySanitizedBodies, fetchFeed, getRawFetchedItemBodies } =
      await import('#lib/server/feed/fetcher.ts');
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    let lazyGetterEvaluations = 0;
    const lazyItem = attachLazySanitizedBodies(
      {
        guid: 'lazy-1',
        url: 'https://shared.example.com/posts/1',
        title: 'Lazy Post',
        publishedAt: new Date(nowMs - DAY_MS),
        categories: [],
      },
      {
        rawSummary: '<p>Summary body</p>',
        summaryBase: 'https://shared.example.com',
        rawContent: '<p>Full HTML content</p>',
        contentBase: 'https://shared.example.com',
      },
    );
    const origDescriptor = Object.getOwnPropertyDescriptor(
      lazyItem,
      'content',
    )!;
    Object.defineProperty(lazyItem, 'content', {
      ...origDescriptor,
      get() {
        lazyGetterEvaluations += 1;
        return origDescriptor.get?.call(this);
      },
    });

    const mainFetch = {
      success: true,
      subscriptionUrl: 'https://shared.example.com/posts.xml',
      title: 'Shared Site Title',
      format: 'rss' as const,
      items: [lazyItem],
    };
    const commentsFetch = {
      success: true,
      subscriptionUrl: 'https://shared.example.com/comments.atom',
      title: 'Shared Site Title',
      format: 'atom' as const,
      items: [],
    };

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...mainFetch,
      discoveredFeeds: [
        {
          url: 'https://shared.example.com/posts.xml',
          linkTitle: 'Main Articles',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: mainFetch,
        },
        {
          url: 'https://shared.example.com/comments.atom',
          linkTitle: 'Reader Comments',
          mimeType: 'application/atom+xml',
          format: 'atom',
          fetchResult: commentsFetch,
        },
      ],
    });

    const previewRes = await sendPreview({ url: 'https://shared.example.com' });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as FeedPreviewResponse;
    expect(
      previewBody.candidates.map((c) => ({
        url: c.url,
        title: c.title,
        hasStreamTitle: c.hasStreamTitle,
      })),
    ).toEqual([
      {
        url: 'https://shared.example.com/posts.xml',
        title: 'Main Articles',
        hasStreamTitle: true,
      },
      {
        url: 'https://shared.example.com/comments.atom',
        title: 'Reader Comments',
        hasStreamTitle: true,
      },
    ]);

    // Previewing and cloning into/out of the consolidated cache must NOT eagerly evaluate lazy content getters
    expect(lazyGetterEvaluations).toBe(0);
    const cachedPosts = getCachedFeedPreview(
      'https://shared.example.com/posts.xml',
      'https://proxy.example.workers.dev',
      Date.now(),
    );
    expect(cachedPosts).not.toBeNull();
    expect(lazyGetterEvaluations).toBe(0);
    const cachedItem = cachedPosts!.fetchResult.items[0]!;
    expect(
      typeof Object.getOwnPropertyDescriptor(cachedItem, 'content')?.get,
    ).toBe('function');
    expect(getRawFetchedItemBodies(cachedItem)).toEqual({
      rawSummary: '<p>Summary body</p>',
      summaryBase: 'https://shared.example.com',
      rawContent: '<p>Full HTML content</p>',
      contentBase: 'https://shared.example.com',
    });

    // Confirm both streams within TTL -> stream-specific <link title> saved with custom_title = 1
    const createRes = await sendCreate({
      urls: [
        'https://shared.example.com/posts.xml',
        'https://shared.example.com/comments.atom',
      ],
      discover: false,
    });
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as {
      feeds: Array<{
        id: string;
        url: string;
        title: string;
        custom_title: number;
      }>;
    };
    expect(
      createdBody.feeds.map((f) => ({
        url: f.url,
        title: f.title,
        custom_title: f.custom_title,
      })),
    ).toEqual([
      {
        url: 'https://shared.example.com/posts.xml',
        title: 'Main Articles',
        custom_title: 1,
      },
      {
        url: 'https://shared.example.com/comments.atom',
        title: 'Reader Comments',
        custom_title: 1,
      },
    ]);

    // Subsequent background poll returning shared <channel><title> does not clobber stream title
    const commentsFeedId = createdBody.feeds[1]!.id;
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://shared.example.com/comments.atom',
      title: 'Shared Site Title',
      format: 'atom',
      items: [],
    });
    const ingestRes = await ingestFeed({
      feedId: commentsFeedId,
      force: true,
    });
    expect(ingestRes.success).toBe(true);
    expect(fetchFeed).toHaveBeenCalledTimes(2);
    const refreshedRow = db
      .prepare('SELECT title, custom_title FROM feeds WHERE id = ?')
      .get(commentsFeedId) as { title: string; custom_title: number };
    expect(refreshedRow).toEqual({
      title: 'Reader Comments',
      custom_title: 1,
    });
  });

  it('recovers from stale preview cache expiry using direct stream fetches (discover: false), per-candidate proxy fallback, and stream titles', async () => {
    const startMs = new Date('2026-12-01T12:00:00Z').getTime();
    vi.useFakeTimers();
    vi.setSystemTime(startMs);

    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');

    const jsonStream = {
      success: true,
      subscriptionUrl: 'https://negotiated.example.com/feed',
      title: 'Negotiated Site',
      format: 'json' as const,
      items: [
        {
          guid: 'j-1',
          url: 'https://negotiated.example.com/1',
          title: 'JSON Item 1',
          categories: [],
        },
      ],
    };
    const blockedRssStream = {
      success: true,
      subscriptionUrl: 'https://negotiated.example.com/releases.xml',
      title: 'Negotiated Site',
      format: 'rss' as const,
      items: [
        {
          guid: 'r-1',
          url: 'https://negotiated.example.com/r1',
          title: 'Release 1',
          categories: [],
        },
      ],
    };

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...jsonStream,
      discoveredFeeds: [
        {
          url: 'https://negotiated.example.com/feed',
          linkTitle: 'JSON Dispatch',
          mimeType: 'application/feed+json',
          format: 'json',
          useProxy: false,
          autoEnabledProxy: false,
          fetchResult: jsonStream,
        },
        {
          url: 'https://negotiated.example.com/releases.xml',
          linkTitle: 'Security Advisories',
          mimeType: 'application/rss+xml',
          format: 'rss',
          useProxy: true,
          autoEnabledProxy: true,
          fetchResult: blockedRssStream,
        },
      ],
    });

    const previewRes = await sendPreview({
      url: 'https://negotiated.example.com',
    });
    expect(previewRes.status).toBe(200);

    // Let the 5-minute preview cache expire before the user clicks Add feeds
    vi.advanceTimersByTime(PREVIEW_CACHE_TTL_MS + 5_000);
    expect(
      getCachedFeedPreview(
        'https://negotiated.example.com/feed',
        'https://proxy.example.workers.dev',
        Date.now(),
      ),
    ).toBeNull();

    const observedCalls: Array<{
      url: string;
      discover?: boolean;
      proxyBaseUrl?: string;
    }> = [];
    vi.mocked(fetchFeed).mockImplementation(async (url, opts) => {
      observedCalls.push({
        url,
        discover: opts?.discover,
        proxyBaseUrl: opts?.proxyBaseUrl,
      });
      // If discover were true, a content-negotiated endpoint serving HTML + <link rel="alternate">
      // would return multiple discoveredFeeds and break confirmation.
      if (opts?.discover !== false) {
        return {
          ...jsonStream,
          discoveredFeeds: [
            {
              url: 'https://negotiated.example.com/feed',
              mimeType: 'application/feed+json',
              format: 'json',
              fetchResult: jsonStream,
            },
            {
              url: 'https://negotiated.example.com/releases.xml',
              mimeType: 'application/rss+xml',
              format: 'rss',
              fetchResult: blockedRssStream,
            },
          ],
        };
      }
      if (url === 'https://negotiated.example.com/feed') {
        return jsonStream;
      }
      if (url === 'https://negotiated.example.com/releases.xml') {
        if (!opts?.proxyBaseUrl) {
          return {
            success: false,
            items: [],
            httpStatus: 403,
            error: 'Direct fetch blocked by WAF',
          };
        }
        return blockedRssStream;
      }
      return { success: false, items: [], error: 'Unexpected URL' };
    });

    const staleConfirmRes = await sendCreate({
      urls: [
        'https://negotiated.example.com/feed',
        'https://negotiated.example.com/releases.xml',
      ],
      discover: false,
      candidateTitles: {
        'https://negotiated.example.com/feed': 'JSON Dispatch',
        'https://negotiated.example.com/releases.xml': 'Security Advisories',
      },
      category: 'Security',
    });
    expect(staleConfirmRes.status).toBe(201);
    const staleBody = (await staleConfirmRes.json()) as {
      feeds: Array<{
        url: string;
        title: string;
        custom_title: number;
        use_proxy: number;
        category: string;
      }>;
    };
    expect(staleBody.feeds).toMatchObject([
      {
        url: 'https://negotiated.example.com/feed',
        title: 'JSON Dispatch',
        custom_title: 1,
        use_proxy: 0,
        category: 'Security',
      },
      {
        url: 'https://negotiated.example.com/releases.xml',
        title: 'Security Advisories',
        custom_title: 1,
        use_proxy: 1,
        category: 'Security',
      },
    ]);
    expect(observedCalls).toEqual([
      {
        url: 'https://negotiated.example.com/feed',
        discover: false,
        proxyBaseUrl: undefined,
      },
      {
        url: 'https://negotiated.example.com/releases.xml',
        discover: false,
        proxyBaseUrl: undefined,
      },
      {
        url: 'https://negotiated.example.com/releases.xml',
        discover: false,
        proxyBaseUrl: 'https://proxy.example.workers.dev',
      },
    ]);
  });
  it('preserves redirected_from_url and last_http_status across preview + confirm on 301/308 redirects and returns 409 with feedId on duplicate confirmation', async () => {
    const nowMs = new Date('2026-12-01T12:00:00Z').getTime();
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);

    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://canonical-preview.example.com/feed.xml',
      title: 'Canonical Previewed Feed',
      format: 'rss',
      items: [
        {
          guid: 'cp-1',
          url: 'https://canonical-preview.example.com/1',
          title: 'Moved Post',
          publishedAt: new Date(nowMs - DAY_MS),
          categories: [],
        },
      ],
    });

    const previewRes = await sendPreview({
      url: 'https://legacy-preview.example.com/rss',
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as FeedPreviewResponse;
    expect(previewBody.candidates[0]?.url).toBe(
      'https://canonical-preview.example.com/feed.xml',
    );
    expect(previewBody.candidates[0]?.redirectedFromUrl).toBe(
      'https://legacy-preview.example.com/rss',
    );

    const confirmRes = await sendCreate({
      url: 'https://canonical-preview.example.com/feed.xml',
    });
    expect(confirmRes.status).toBe(201);
    expect(fetchFeed).toHaveBeenCalledTimes(1);
    const confirmed = (await confirmRes.json()) as {
      feed: {
        id: string;
        url: string;
        redirected_from_url: string | null;
        last_http_status: number | null;
      };
    };
    expect(confirmed.feed).toMatchObject({
      url: 'https://canonical-preview.example.com/feed.xml',
      redirected_from_url: 'https://legacy-preview.example.com/rss',
      last_http_status: 200,
    });

    // Previewing a second 308 alias for the now-subscribed canonical URL marks alreadySubscribed and 409s with feedId on confirm
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://canonical-preview.example.com/feed.xml',
      title: 'Canonical Previewed Feed',
      format: 'rss',
      items: [],
    });
    const dupPreview = await sendPreview({
      url: 'https://second-alias.example.com/rss',
    });
    expect(dupPreview.status).toBe(200);
    const dupPreviewBody = (await dupPreview.json()) as FeedPreviewResponse;
    expect(dupPreviewBody.candidates[0]?.alreadySubscribed).toBe(true);

    const dupConfirm = await sendCreate({
      url: 'https://second-alias.example.com/rss',
    });
    expect(dupConfirm.status).toBe(409);
    expect(await dupConfirm.json()).toEqual({
      error: 'Feed URL already exists',
      field: 'url',
      feedId: confirmed.feed.id,
    });
    expect(db.prepare('SELECT COUNT(*) FROM feeds').pluck().get()).toBe(1);
  });

  it('tracks redirectedFromUrl for HTML-discovered multi-stream candidates that 301/308 redirect and returns 409 with feedId on multi-URL alias collision', async () => {
    const nowMs = new Date('2026-12-01T12:00:00Z').getTime();
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);

    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');

    const essaysResult = {
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://cdn-pub.example.com/essays.xml',
      title: 'Essays Stream',
      format: 'rss' as const,
      items: [],
    };
    const notesResult = {
      success: true,
      httpStatus: 200,
      permanentRedirect: false,
      subscriptionUrl: 'https://pub-home.example.com/notes.atom',
      title: 'Notes Stream',
      format: 'atom' as const,
      items: [],
    };

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...essaysResult,
      discoveredFeeds: [
        {
          url: 'https://cdn-pub.example.com/essays.xml',
          redirectedFromUrl: 'https://pub-home.example.com/old-essays.xml',
          linkTitle: 'Essays',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: essaysResult,
        },
        {
          url: 'https://pub-home.example.com/notes.atom',
          linkTitle: 'Notes',
          mimeType: 'application/atom+xml',
          format: 'atom',
          fetchResult: notesResult,
        },
      ],
    });

    const previewRes = await sendPreview({
      url: 'https://pub-home.example.com',
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as FeedPreviewResponse;
    expect(previewBody.candidates).toHaveLength(2);
    expect(previewBody.candidates[0]).toMatchObject({
      url: 'https://cdn-pub.example.com/essays.xml',
      redirectedFromUrl: 'https://pub-home.example.com/old-essays.xml',
    });
    expect(previewBody.candidates[1]?.redirectedFromUrl).toBeUndefined();

    const batchConfirm = await sendCreate({
      urls: [
        'https://cdn-pub.example.com/essays.xml',
        'https://pub-home.example.com/notes.atom',
      ],
    });
    expect(batchConfirm.status).toBe(201);
    const batchBody = (await batchConfirm.json()) as {
      feeds: Array<{
        id: string;
        url: string;
        redirected_from_url: string | null;
      }>;
    };
    expect(batchBody.feeds).toEqual([
      expect.objectContaining({
        url: 'https://cdn-pub.example.com/essays.xml',
        redirected_from_url: 'https://pub-home.example.com/old-essays.xml',
      }),
      expect.objectContaining({
        url: 'https://pub-home.example.com/notes.atom',
        redirected_from_url: null,
      }),
    ]);

    // Submitting a multi-URL batch where an uncached alias resolves to an existing stream returns 409 with feedId
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://cdn-pub.example.com/essays.xml',
      title: 'Essays Stream',
      format: 'rss',
      items: [],
    });
    const aliasBatch = await sendCreate({
      urls: ['https://legacy-essays.example.com/rss.xml'],
    });
    expect(aliasBatch.status).toBe(409);
    expect(await aliasBatch.json()).toEqual({
      error: 'Feed URL already exists',
      field: 'url',
      feedId: batchBody.feeds[0]?.id,
    });
  });

  it('returns a reauthorization message naming the target URL when previewing a cross-origin 301 feed or homepage with credentials', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    // 1. Direct feed URL redirecting 301 cross-origin then 302 to /login
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      permanentRedirectUrl: 'https://migrated-members.example.org/rss.xml',
      crossOriginAuthTargetUrl: 'https://migrated-members.example.org/rss.xml',
      error:
        'No feed was advertised by this website. Enter the feed URL directly.',
    });
    const feedPreviewRes = await sendPreview({
      url: 'https://legacy-members.example.com/rss.xml',
      cookie_header: 'member_sid=preview-token',
    });
    expect(feedPreviewRes.status).toBe(422);
    expect(await feedPreviewRes.json()).toEqual({
      error:
        'Feed permanently redirects to a new origin (https://migrated-members.example.org/rss.xml); enter that URL directly to authorize credentials for the new origin.',
      field: 'url',
    });

    // 2. Homepage advertising a cross-origin 401/403 feed candidate when credentials were supplied
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      httpStatus: 401,
      crossOriginAuthTargetUrl: 'https://auth-feeds.example.net/private.atom',
      error: 'The website advertised feeds, but none returned a readable feed.',
    });
    const homepagePreviewRes = await sendPreview({
      url: 'https://publication.example.com',
      auth_username: 'subscriber',
      auth_password: 'preview-password',
    });
    expect(homepagePreviewRes.status).toBe(422);
    expect(await homepagePreviewRes.json()).toEqual({
      error:
        'Advertised feed requires reauthorization on a new origin (https://auth-feeds.example.net/private.atom); enter that URL directly to authorize credentials for the new origin.',
      field: 'url',
      httpStatus: 401,
    });
  });

  it('splits previewDiscoveryCache and previewStreamCache so repeat POST /api/feeds discover:true on self-linked pages returns cached candidates while discover:false hits stream cache', async () => {
    vi.useFakeTimers();
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');

    const selfStreamResult = {
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://self-hub.example.com/',
      title: 'Self Hub Main Stream',
      description: 'Root stream',
      format: 'rss' as const,
      items: [
        {
          title: 'Root Post',
          url: 'https://self-hub.example.com/posts/1',
          guid: 'root-1',
          categories: [],
        },
      ],
    };
    const notesStreamResult = {
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://self-hub.example.com/notes.xml',
      title: 'Self Hub Notes',
      description: 'Notes stream',
      format: 'atom' as const,
      items: [
        {
          title: 'Notes Post',
          url: 'https://self-hub.example.com/notes/1',
          guid: 'notes-1',
          categories: [],
        },
      ],
    };

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...selfStreamResult,
      discoveredFeeds: [
        {
          url: 'https://self-hub.example.com/',
          linkTitle: 'Main',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: selfStreamResult,
        },
        {
          url: 'https://self-hub.example.com/notes.xml',
          linkTitle: 'Notes',
          mimeType: 'application/atom+xml',
          format: 'atom',
          fetchResult: notesStreamResult,
        },
      ],
    });

    const firstDiscover = await sendCreate({
      url: 'https://self-hub.example.com/',
      discover: true,
    });
    expect(firstDiscover.status).toBe(200);
    const firstBody = (await firstDiscover.json()) as {
      candidates: Array<{ url: string; alreadySubscribed?: boolean }>;
    };
    expect(firstBody.candidates).toHaveLength(2);
    expect(
      firstBody.candidates.map((candidate) => ({
        url: candidate.url,
        alreadySubscribed: candidate.alreadySubscribed,
      })),
    ).toEqual([
      { url: 'https://self-hub.example.com/', alreadySubscribed: false },
      {
        url: 'https://self-hub.example.com/notes.xml',
        alreadySubscribed: false,
      },
    ]);
    expect(fetchFeed).toHaveBeenCalledTimes(1);
    const proxyUrl = 'https://proxy.example.workers.dev';
    expect(
      getCachedFeedDiscovery(
        'https://self-hub.example.com/',
        proxyUrl,
        Date.now(),
      )?.candidates,
    ).toHaveLength(2);
    expect(
      getCachedFeedPreview(
        'https://self-hub.example.com/',
        proxyUrl,
        Date.now(),
      ),
    ).not.toBeNull();
    expect(
      getCachedFeedPreview(
        'https://self-hub.example.com/',
        proxyUrl,
        Date.now(),
        '',
        { discover: true },
      ),
    ).toBeNull();
    expect(
      getCachedFeedPreview(
        'https://self-hub.example.com/notes.xml',
        proxyUrl,
        Date.now(),
      ),
    ).not.toBeNull();

    // Repeat POST /api/feeds with discover:true hits previewDiscoveryCache and returns { candidates } instead of single-stream auto-subscribing
    const repeatDiscover = await sendCreate({
      url: 'https://self-hub.example.com/',
      discover: true,
    });
    expect(repeatDiscover.status).toBe(200);
    const repeatBody = (await repeatDiscover.json()) as {
      candidates: Array<{ url: string; alreadySubscribed?: boolean }>;
    };
    expect(repeatBody.candidates).toHaveLength(2);
    expect(fetchFeed).toHaveBeenCalledTimes(1);

    // Confirming Candidate 2 with discover:false hits previewStreamCache with 0 extra fetches
    const confirmNotes = await sendCreate({
      url: 'https://self-hub.example.com/notes.xml',
      discover: false,
    });
    expect(confirmNotes.status).toBe(201);
    expect(fetchFeed).toHaveBeenCalledTimes(1);

    // Repeat discover:true still serves { candidates } from previewDiscoveryCache and dynamically refreshes alreadySubscribed
    const afterSubscribeDiscover = await sendCreate({
      url: 'https://self-hub.example.com/',
      discover: true,
    });
    expect(afterSubscribeDiscover.status).toBe(200);
    const afterSubscribeBody = (await afterSubscribeDiscover.json()) as {
      candidates: Array<{ url: string; alreadySubscribed?: boolean }>;
    };
    expect(
      afterSubscribeBody.candidates.map((candidate) => ({
        url: candidate.url,
        alreadySubscribed: candidate.alreadySubscribed,
      })),
    ).toEqual([
      { url: 'https://self-hub.example.com/', alreadySubscribed: false },
      {
        url: 'https://self-hub.example.com/notes.xml',
        alreadySubscribed: true,
      },
    ]);
    expect(fetchFeed).toHaveBeenCalledTimes(1);

    // Confirming the self-linked Candidate 1 with discover:false hits previewStreamCache directly
    const confirmSelf = await sendCreate({
      url: 'https://self-hub.example.com/',
      discover: false,
    });
    expect(confirmSelf.status).toBe(201);
    expect(fetchFeed).toHaveBeenCalledTimes(1);

    // Bounded LRU max entries (PREVIEW_CACHE_MAX_ENTRIES = 50) and TTL (PREVIEW_CACHE_TTL_MS = 5 min) apply to previewDiscoveryCache
    for (let i = 0; i < PREVIEW_CACHE_MAX_ENTRIES + 5; i += 1) {
      const aUrl = `https://cap-${i}.example.com/a.xml`;
      const bUrl = `https://cap-${i}.example.com/b.xml`;
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        subscriptionUrl: aUrl,
        title: `Cap ${i} A`,
        format: 'rss',
        items: [],
        discoveredFeeds: [
          {
            url: aUrl,
            mimeType: 'application/rss+xml',
            format: 'rss',
            fetchResult: {
              success: true,
              subscriptionUrl: aUrl,
              title: `Cap ${i} A`,
              format: 'rss',
              items: [],
            },
          },
          {
            url: bUrl,
            mimeType: 'application/rss+xml',
            format: 'rss',
            fetchResult: {
              success: true,
              subscriptionUrl: bUrl,
              title: `Cap ${i} B`,
              format: 'rss',
              items: [],
            },
          },
        ],
      });
      const res = await sendPreview({ url: `https://cap-${i}.example.com/` });
      expect(res.status).toBe(200);
    }
    expect(
      getCachedFeedDiscovery(
        'https://self-hub.example.com/',
        proxyUrl,
        Date.now(),
      ),
    ).toBeNull();
    for (let evictedIndex = 0; evictedIndex < 5; evictedIndex += 1) {
      expect(
        getCachedFeedDiscovery(
          `https://cap-${evictedIndex}.example.com/`,
          proxyUrl,
          Date.now(),
        ),
      ).toBeNull();
    }
    for (
      let retainedIndex = 5;
      retainedIndex < PREVIEW_CACHE_MAX_ENTRIES + 5;
      retainedIndex += 1
    ) {
      expect(
        getCachedFeedDiscovery(
          `https://cap-${retainedIndex}.example.com/`,
          proxyUrl,
          Date.now(),
        ),
      ).not.toBeNull();
    }

    const firstRetainedStreamBatch =
      PREVIEW_CACHE_MAX_ENTRIES + 5 - PREVIEW_CACHE_MAX_ENTRIES / 2;
    for (
      let evictedStreamBatch = 0;
      evictedStreamBatch < firstRetainedStreamBatch;
      evictedStreamBatch += 1
    ) {
      expect(
        getCachedFeedPreview(
          `https://cap-${evictedStreamBatch}.example.com/a.xml`,
          proxyUrl,
          Date.now(),
        ),
      ).toBeNull();
      expect(
        getCachedFeedPreview(
          `https://cap-${evictedStreamBatch}.example.com/b.xml`,
          proxyUrl,
          Date.now(),
        ),
      ).toBeNull();
    }
    for (
      let retainedStreamBatch = firstRetainedStreamBatch;
      retainedStreamBatch < PREVIEW_CACHE_MAX_ENTRIES + 5;
      retainedStreamBatch += 1
    ) {
      expect(
        getCachedFeedPreview(
          `https://cap-${retainedStreamBatch}.example.com/a.xml`,
          proxyUrl,
          Date.now(),
        ),
      ).not.toBeNull();
      expect(
        getCachedFeedPreview(
          `https://cap-${retainedStreamBatch}.example.com/b.xml`,
          proxyUrl,
          Date.now(),
        ),
      ).not.toBeNull();
    }

    vi.advanceTimersByTime(PREVIEW_CACHE_TTL_MS + 1);
    for (let index = 5; index < PREVIEW_CACHE_MAX_ENTRIES + 5; index += 1) {
      expect(
        getCachedFeedDiscovery(
          `https://cap-${index}.example.com/`,
          proxyUrl,
          Date.now(),
        ),
      ).toBeNull();
    }
    for (
      let index = firstRetainedStreamBatch;
      index < PREVIEW_CACHE_MAX_ENTRIES + 5;
      index += 1
    ) {
      expect(
        getCachedFeedPreview(
          `https://cap-${index}.example.com/a.xml`,
          proxyUrl,
          Date.now(),
        ),
      ).toBeNull();
      expect(
        getCachedFeedPreview(
          `https://cap-${index}.example.com/b.xml`,
          proxyUrl,
          Date.now(),
        ),
      ).toBeNull();
    }
  });

  it('sets alreadySubscribed:true in POST /api/feeds/preview when candidate url or redirectedFromUrl matches feeds.url or feeds.redirected_from_url', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, redirected_from_url, title, category, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'sub-direct',
      'https://canonical-pub.example.com/feed.xml',
      'https://legacy-pub.example.com/rss.xml',
      'Canonical Pub',
      'Tech',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO feeds (id, url, redirected_from_url, title, category, source_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'reddit', ?, ?)`,
    ).run(
      'sub-reddit',
      'https://www.reddit.com/r/sveltejs',
      'https://legacy-reddit-hop.example.com/svelte.rss',
      'r/sveltejs',
      'Tech',
      now,
      now,
    );

    const makeResult = (url: string, title: string) => ({
      success: true as const,
      httpStatus: 200,
      subscriptionUrl: url,
      title,
      format: 'rss' as const,
      items: [],
    });

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      ...makeResult('https://canonical-pub.example.com/feed.xml', 'Cand 1'),
      discoveredFeeds: [
        {
          // 1. candidate.url matches feeds.url
          url: 'https://canonical-pub.example.com/feed.xml',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: makeResult(
            'https://canonical-pub.example.com/feed.xml',
            'Direct URL Match',
          ),
        },
        {
          // 2. candidate.url matches feeds.redirected_from_url
          url: 'https://legacy-pub.example.com/rss.xml',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: makeResult(
            'https://legacy-pub.example.com/rss.xml',
            'Legacy URL Match',
          ),
        },
        {
          // 3. candidate.redirectedFromUrl matches feeds.url
          url: 'https://cdn-mirror-1.example.com/feed.xml',
          redirectedFromUrl: 'https://canonical-pub.example.com/feed.xml',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: makeResult(
            'https://cdn-mirror-1.example.com/feed.xml',
            'RedirectedFrom Matches Canonical',
          ),
        },
        {
          // 4. candidate.redirectedFromUrl matches feeds.redirected_from_url
          url: 'https://cdn-mirror-2.example.com/feed.xml',
          redirectedFromUrl: 'https://legacy-reddit-hop.example.com/svelte.rss',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: makeResult(
            'https://cdn-mirror-2.example.com/feed.xml',
            'RedirectedFrom Matches Legacy',
          ),
        },
        {
          // 5. Reddit alias redirectedFromUrl matches canonical Reddit feed
          url: 'https://cdn-mirror-3.example.com/feed.xml',
          redirectedFromUrl: 'https://old.reddit.com/r/sveltejs/.rss',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: makeResult(
            'https://cdn-mirror-3.example.com/feed.xml',
            'Reddit Alias Match',
          ),
        },
        {
          // 6. Fresh unsubscribed candidate
          url: 'https://brand-new.example.com/feed.xml',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: makeResult(
            'https://brand-new.example.com/feed.xml',
            'Brand New Feed',
          ),
        },
      ],
    });

    const previewRes = await sendPreview({
      url: 'https://directory.example.com/',
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as FeedPreviewResponse;
    expect(
      previewBody.candidates.map((candidate) => ({
        title: candidate.title,
        alreadySubscribed: candidate.alreadySubscribed,
      })),
    ).toEqual([
      { title: 'Direct URL Match', alreadySubscribed: true },
      { title: 'Legacy URL Match', alreadySubscribed: true },
      { title: 'RedirectedFrom Matches Canonical', alreadySubscribed: true },
      { title: 'RedirectedFrom Matches Legacy', alreadySubscribed: true },
      { title: 'Reddit Alias Match', alreadySubscribed: true },
      { title: 'Brand New Feed', alreadySubscribed: false },
    ]);
  });
  it('resolves feed:// URIs, @user@domain Mastodon handles, GitHub/YouTube stream pickers, fallback paths, and canonical self-links across preview, create, edit, and OPML export', async () => {
    const dns = await import('node:dns/promises');
    const actualFetcher = await vi.importActual<
      typeof import('#lib/server/feed/fetcher.ts')
    >('#lib/server/feed/fetcher.ts');
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { exportOpml } = await import('#lib/server/opml.ts');
    const { PATCH: patchFeedById } = await import('./[id]/+server');
    const db = getDb();

    const dnsSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockImplementation((async () => [
        { address: '93.184.216.34', family: 4 },
      ]) as never);
    vi.mocked(fetchFeed).mockImplementation(actualFetcher.fetchFeed);

    const seenAuthHeaders: Array<{ url: string; auth: string | null }> = [];
    const originalFetch = globalThis.fetch;

    const rssXml = (title: string, selfUrl?: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>${title}</title>
          ${selfUrl ? `<atom:link href="${selfUrl}" rel="self" type="application/rss+xml" />` : ''}
          <item>
            <guid>${title}-1</guid>
            <title>${title} Post</title>
            <link>https://example.com/post-1</link>
          </item>
        </channel>
      </rss>`;

    const atomXml = (title: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>${title}</title>
        <entry>
          <id>${title}-1</id>
          <title>${title} Entry</title>
          <link href="https://example.com/entry-1" />
        </entry>
      </feed>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const target = String(input);
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push({
          url: target,
          auth: headers.get('authorization'),
        });

        if (target === 'https://example.com/rss.xml') {
          return new Response(rssXml('Example Podcast'), {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://mastodon.social/@Gargron.rss') {
          return new Response(rssXml('Eugen Rochko (@Gargron)'), {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://host.example/feed.xml') {
          return new Response(rssXml('Protected Member Feed'), {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (
          target === 'https://negotiated.example/@alice' ||
          target === 'https://negotiated.example/@alice.rss'
        ) {
          return new Response(
            rssXml('Alice Negotiated', 'https://negotiated.example/@alice.rss'),
            { headers: { 'content-type': 'application/rss+xml' } },
          );
        }
        if (target === 'https://github.com/miniflux/v2/releases.atom') {
          return new Response(atomXml('Release notes from v2'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (target === 'https://github.com/miniflux/v2/commits.atom') {
          return new Response(atomXml('Recent Commits to v2:main'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (target === 'https://github.com/miniflux/v2/tags.atom') {
          return new Response(atomXml('Tags from v2'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (
          target ===
          'https://www.youtube.com/feeds/videos.xml?playlist_id=PL_DIRECT_1'
        ) {
          return new Response(atomXml('Direct Playlist'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        return new Response('Not Found', { status: 404 });
      }),
    );

    try {
      // 1. feed:// and feed:https:// URIs resolve across preview and create
      const feedSchemePreview = await sendPreview({
        url: 'feed://example.com/rss.xml',
      });
      expect(feedSchemePreview.status).toBe(200);
      const feedSchemeBody =
        (await feedSchemePreview.json()) as FeedPreviewResponse;
      expect(feedSchemeBody.candidates[0]?.url).toBe(
        'https://example.com/rss.xml',
      );

      const feedColonCreate = await sendCreate({
        url: 'feed:https://example.com/rss.xml',
      });
      expect(feedColonCreate.status).toBe(201);

      // 2. @Gargron@mastodon.social resolves without Basic Auth credentials, while https://user:pass@host.example/feed.xml preserves Basic Auth
      const handlePreview = await sendPreview({
        url: '@Gargron@mastodon.social',
      });
      expect(handlePreview.status).toBe(200);
      const handlePreviewBody =
        (await handlePreview.json()) as FeedPreviewResponse;
      expect(handlePreviewBody.candidates[0]?.url).toBe(
        'https://mastodon.social/@Gargron.rss',
      );

      const handleCreate = await sendCreate({
        url: '@Gargron@mastodon.social',
      });
      expect(handleCreate.status).toBe(201);
      const handleFeed = (
        (await handleCreate.json()) as {
          feed: { id: string; url: string; auth_username: string };
        }
      ).feed;
      expect(handleFeed.url).toBe('https://mastodon.social/@Gargron.rss');
      expect(handleFeed.auth_username).toBe('');
      expect(
        seenAuthHeaders
          .filter((h) => h.url.includes('mastodon.social'))
          .every((h) => h.auth === null),
      ).toBe(true);

      const basicCreds = ['user', 'pass'].join(':');
      const authCreate = await sendCreate({
        url: `https://${basicCreds}@host.example/feed.xml`,
      });
      expect(authCreate.status).toBe(201);
      const authFeed = (
        (await authCreate.json()) as {
          feed: {
            url: string;
            auth_username: string;
            has_auth_password: boolean;
          };
        }
      ).feed;
      expect(authFeed.url).toBe('https://host.example/feed.xml');
      expect(authFeed.auth_username).toBe('user');
      expect(authFeed.has_auth_password).toBe(true);
      expect(
        seenAuthHeaders.some(
          (h) =>
            h.url === 'https://host.example/feed.xml' &&
            h.auth === `Basic ${Buffer.from(basicCreds).toString('base64')}`,
        ),
      ).toBe(true);

      // 3. Content-negotiated URL persists canonical self-declared .rss URL in feeds.url and exportOpml()
      const negotiatedCreate = await sendCreate({
        url: 'https://negotiated.example/@alice',
      });
      expect(negotiatedCreate.status).toBe(201);
      const negotiatedFeed = (
        (await negotiatedCreate.json()) as { feed: { id: string; url: string } }
      ).feed;
      expect(negotiatedFeed.url).toBe('https://negotiated.example/@alice.rss');
      const dbUrl = db
        .prepare('SELECT url FROM feeds WHERE id = ?')
        .pluck()
        .get(negotiatedFeed.id);
      expect(dbUrl).toBe('https://negotiated.example/@alice.rss');
      expect(exportOpml()).toContain(
        'xmlUrl="https://negotiated.example/@alice.rss"',
      );

      // 4. GitHub repo preview returns Releases, Commits, and Tags with streamLabels; PATCH /api/feeds/[id] also returns multi-stream candidates with streamLabels
      const ghPreview = await sendPreview({
        url: 'https://github.com/miniflux/v2',
      });
      expect(ghPreview.status).toBe(200);
      const ghPreviewBody = (await ghPreview.json()) as FeedPreviewResponse;
      expect(
        ghPreviewBody.candidates.map((c) => ({
          url: c.url,
          streamLabel: c.streamLabel,
        })),
      ).toEqual([
        {
          url: 'https://github.com/miniflux/v2/releases.atom',
          streamLabel: 'Releases',
        },
        {
          url: 'https://github.com/miniflux/v2/commits.atom',
          streamLabel: 'Commits',
        },
        {
          url: 'https://github.com/miniflux/v2/tags.atom',
          streamLabel: 'Tags',
        },
      ]);

      const patchMultiRes = await patchFeedById({
        locals: { sessionId: 'sess-1' },
        params: { id: handleFeed.id },
        request: new Request(`http://localhost/api/feeds/${handleFeed.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: 'https://github.com/miniflux/v2' }),
        }),
      } as Parameters<typeof patchFeedById>[0]);
      expect(patchMultiRes.status).toBe(200);
      const patchMultiBody = (await patchMultiRes.json()) as {
        candidates: Array<{ url: string; streamLabel?: string }>;
      };
      expect(patchMultiBody.candidates.map((c) => c.streamLabel)).toEqual([
        'Releases',
        'Commits',
        'Tags',
      ]);

      // Selecting YouTube playlist URL on PATCH updates cleanly
      const patchPlaylistRes = await patchFeedById({
        locals: { sessionId: 'sess-1' },
        params: { id: handleFeed.id },
        request: new Request(`http://localhost/api/feeds/${handleFeed.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            url: 'https://www.youtube.com/playlist?list=PL_DIRECT_1',
          }),
        }),
      } as Parameters<typeof patchFeedById>[0]);
      expect(patchPlaylistRes.status).toBe(200);
      const patchedPlaylist = (
        (await patchPlaylistRes.json()) as { feed: { url: string } }
      ).feed;
      expect(patchedPlaylist.url).toBe(
        'https://www.youtube.com/feeds/videos.xml?playlist_id=PL_DIRECT_1',
      );
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      dnsSpy.mockRestore();
    }
  });

  it('forwards use_proxy (bypassed for auth headers), returns upstream httpStatus on 401/403, and includes matched feedId/enabled/pollSuspendedReason on subscribed candidates', async () => {
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    // 1. use_proxy: true forwards configured proxy when no auth headers exist
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://proxied-preview.example.com/rss.xml',
      title: 'Proxied Preview',
      format: 'rss',
      items: [],
    });
    const proxyRes = await sendPreview({
      url: 'https://proxied-preview.example.com/rss.xml',
      use_proxy: true,
    });
    expect(proxyRes.status).toBe(200);
    expect(vi.mocked(fetchFeed).mock.calls.at(-1)?.[1]).toMatchObject({
      proxyBaseUrl: 'https://proxy.example.workers.dev',
    });

    // 2. use_proxy: true with Basic Auth / Cookie headers keeps requests direct (no proxyBaseUrl)
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      httpStatus: 403,
      items: [],
      error: 'HTTP 403 Forbidden',
    });
    const authRes = await sendPreview({
      url: 'https://protected-preview.example.com/rss.xml',
      use_proxy: true,
      cookie_header: 'session=secret-cookie',
    });
    expect(authRes.status).toBe(422);
    expect(await authRes.json()).toEqual({
      error: 'HTTP 403 Forbidden',
      field: 'url',
      httpStatus: 403,
    });
    expect(
      vi.mocked(fetchFeed).mock.calls.at(-1)?.[1]?.proxyBaseUrl,
    ).toBeUndefined();

    // 3. Matched subscribed feed returns feedId, enabled, and pollSuspendedReason
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, category, enabled, poll_suspended_reason, created_at, updated_at)
       VALUES (?, ?, ?, '', 0, ?, ?, ?)`,
    ).run(
      'suspended-feed-1',
      'https://suspended.example.com/feed.xml',
      'Suspended Feed',
      'HTTP 401 Unauthorized',
      now,
      now,
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://suspended.example.com/feed.xml',
      title: 'Suspended Feed',
      format: 'rss',
      items: [],
    });
    const matchedRes = await sendPreview({
      url: 'https://suspended.example.com/feed.xml',
    });
    expect(matchedRes.status).toBe(200);
    const matchedBody = (await matchedRes.json()) as FeedPreviewResponse;
    expect(matchedBody.candidates).toEqual([
      expect.objectContaining({
        url: 'https://suspended.example.com/feed.xml',
        alreadySubscribed: true,
        feedId: 'suspended-feed-1',
        enabled: false,
        pollSuspendedReason: 'HTTP 401 Unauthorized',
      }),
    ]);
  });

  it('persists tokenized feed query parameters through discoverAndValidateFeedSource and keeps distinct platform streams with shared template self-links', async () => {
    const dns = await import('node:dns/promises');
    const actualFetcher = await vi.importActual<
      typeof import('#lib/server/feed/fetcher.ts')
    >('#lib/server/feed/fetcher.ts');
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const dnsLookupSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockImplementation((async () => [
        { address: '93.184.216.34', family: 4 },
      ]) as never);
    vi.mocked(fetchFeed).mockImplementation(actualFetcher.fetchFeed);

    const originalFetch = globalThis.fetch;
    const tokenizedRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>Member Token Feed</title>
          <atom:link href="https://member.example/feed.xml" rel="self" type="application/rss+xml" />
          <item>
            <guid>member-1</guid>
            <title>Member Post</title>
            <link>https://member.example/posts/1</link>
          </item>
        </channel>
      </rss>`;

    const sharedTemplateAtom = (title: string, id: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>${title}</title>
        <link rel="self" type="application/atom+xml" href="https://github.com/miniflux/v2/shared.atom" />
        <entry>
          <id>${id}</id>
          <title>${title} Entry</title>
          <link href="https://github.com/miniflux/v2/entry/${id}" />
        </entry>
      </feed>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target === 'https://member.example/feed.xml?token=secret123') {
          return new Response(tokenizedRss, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://member.example/feed.xml') {
          return new Response('Forbidden', { status: 403 });
        }
        if (target === 'https://github.com/miniflux/v2/releases.atom') {
          return new Response(sharedTemplateAtom('Releases', 'rel-1'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (target === 'https://github.com/miniflux/v2/commits.atom') {
          return new Response(sharedTemplateAtom('Commits', 'com-1'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (target === 'https://github.com/miniflux/v2/tags.atom') {
          return new Response(sharedTemplateAtom('Tags', 'tag-1'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        return new Response('Not Found', { status: 404 });
      }),
    );

    try {
      const { discoverAndValidateFeedSource } =
        await import('#lib/server/feed-management.ts');

      // 1. Tokenized RSS feed keeps ?token=secret123 through discoverAndValidateFeedSource and follow-up poll
      const discoveredTokenFeed = await discoverAndValidateFeedSource({
        url: 'https://member.example/feed.xml?token=secret123',
      });
      expect(discoveredTokenFeed.ok).toBe(true);
      if (discoveredTokenFeed.ok) {
        expect(discoveredTokenFeed.normalizedUrl).toBe(
          'https://member.example/feed.xml?token=secret123',
        );
        const poll = await actualFetcher.fetchFeed(
          discoveredTokenFeed.normalizedUrl,
        );
        expect(poll.success).toBe(true);
        expect(poll.items[0]?.guid).toBe('member-1');
      }

      // 2. Platform probes keep distinct streams even when feeds share a template rel="self"
      const ghDiscovered = await discoverAndValidateFeedSource({
        url: 'https://github.com/miniflux/v2',
      });
      expect(ghDiscovered.ok).toBe(true);
      if (ghDiscovered.ok) {
        expect(ghDiscovered.candidates.map((c) => c.url)).toEqual([
          'https://github.com/miniflux/v2/releases.atom',
          'https://github.com/miniflux/v2/commits.atom',
          'https://github.com/miniflux/v2/tags.atom',
        ]);
      }
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      dnsLookupSpy.mockRestore();
      vi.mocked(fetchFeed).mockReset();
    }
  });

  it('exposes and caches blogrollUrl on preview, persists credential-stripped public blogroll_url on subscribe, and updates/preserves it during RSS polling', async () => {
    const nowMs = new Date('2026-12-01T12:00:00Z').getTime();
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);

    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { commitFetchedFeedResult } =
      await import('#lib/server/feed/ingester.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    const feedUrl = 'https://blogroll-author.example/feed.xml';
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      subscriptionUrl: feedUrl,
      title: 'Author With Blogroll',
      description: 'Weekly essays',
      link: 'https://blogroll-author.example',
      blogrollUrl: 'https://user:pass@blogroll-author.example/blogroll.opml',
      format: 'rss',
      items: [
        {
          guid: 'br-1',
          url: 'https://blogroll-author.example/post-1',
          title: 'First Post',
          publishedAt: new Date(nowMs - DAY_MS),
          categories: [],
        },
      ],
    });

    const previewRes = await sendPreview({
      url: 'https://blogroll-author.example',
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as FeedPreviewResponse;
    expect(previewBody.blogrollUrl).toBe(
      'https://blogroll-author.example/blogroll.opml',
    );
    expect(previewBody.candidates[0]?.blogrollUrl).toBe(
      'https://blogroll-author.example/blogroll.opml',
    );

    // Subscribe using cached preview (0 extra fetchFeed calls) and confirm blogroll_url is persisted
    const createRes = await sendCreate({ url: feedUrl });
    expect(createRes.status).toBe(201);
    expect(fetchFeed).toHaveBeenCalledTimes(1);
    const created = (await createRes.json()) as {
      feed: { id: string; blogroll_url: string | null };
    };
    expect(created.feed.blogroll_url).toBe(
      'https://blogroll-author.example/blogroll.opml',
    );

    const storedAfterCreate = db
      .prepare('SELECT blogroll_url FROM feeds WHERE id = ?')
      .get(created.feed.id) as { blogroll_url: string | null };
    expect(storedAfterCreate.blogroll_url).toBe(
      'https://blogroll-author.example/blogroll.opml',
    );

    // Subsequent RSS poll without <source:blogroll> preserves the previously persisted blogroll_url
    commitFetchedFeedResult({
      feedId: created.feed.id,
      fetchResult: {
        success: true,
        subscriptionUrl: feedUrl,
        title: 'Author With Blogroll',
        format: 'rss',
        items: [],
      },
    });
    expect(
      (
        db
          .prepare('SELECT blogroll_url FROM feeds WHERE id = ?')
          .get(created.feed.id) as { blogroll_url: string | null }
      ).blogroll_url,
    ).toBe('https://blogroll-author.example/blogroll.opml');

    // Subsequent RSS poll with an updated public <source:blogroll> strips credentials and updates feeds.blogroll_url
    commitFetchedFeedResult({
      feedId: created.feed.id,
      fetchResult: {
        success: true,
        subscriptionUrl: feedUrl,
        title: 'Author With Blogroll',
        blogrollUrl: 'https://token:secret@blogroll-author.example/v2.opml',
        format: 'rss',
        items: [],
      },
    });
    expect(
      (
        db
          .prepare('SELECT blogroll_url FROM feeds WHERE id = ?')
          .get(created.feed.id) as { blogroll_url: string | null }
      ).blogroll_url,
    ).toBe('https://blogroll-author.example/v2.opml');

    // Private blogroll URL on poll is ignored and does not overwrite valid persisted blogroll_url
    commitFetchedFeedResult({
      feedId: created.feed.id,
      fetchResult: {
        success: true,
        subscriptionUrl: feedUrl,
        title: 'Author With Blogroll',
        blogrollUrl: 'http://127.0.0.1/private.opml',
        format: 'rss',
        items: [],
      },
    });
    expect(
      (
        db
          .prepare('SELECT blogroll_url FROM feeds WHERE id = ?')
          .get(created.feed.id) as { blogroll_url: string | null }
      ).blogroll_url,
    ).toBe('https://blogroll-author.example/v2.opml');
  });
});
