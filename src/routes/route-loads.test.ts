import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';

describe('pruned route server loads', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-route-loads-');
  });

  beforeEach(() => {
    testDb.reset();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('prunes unread fields from /articles/[id] while keeping archive proxy lookup, returnPath, and 401 guard', async () => {
    const proxyModule = await import('#lib/server/proxy.ts');
    const archiveModule = await import('#lib/server/archive.ts');
    const { load } = await import('./articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'proxy-feed',
      title: 'Proxy Feed',
      useProxy: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'art-proxy-1',
      feedId,
      url: 'https://example.com/story',
      title: 'Proxy Story',
      summary: 'Short summary',
      content: 'Short body',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata (
        id, article_id, summary, topics, content_type, explanation, analysis_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'ready', ?)`,
    ).run(
      'am-1',
      'art-proxy-1',
      'AI summary text',
      '["rss"]',
      'news',
      'Unused explanation',
      now,
    );

    await expect(
      load({
        params: { id: 'art-proxy-1' },
        locals: {},
        url: new URL('http://localhost/articles/art-proxy-1'),
      } as never),
    ).rejects.toMatchObject({ status: 401 });

    vi.spyOn(proxyModule, 'getConfiguredProxyBaseUrl').mockReturnValue(
      'https://proxy.example.workers.dev',
    );
    const archiveSpy = vi
      .spyOn(archiveModule, 'fetchArchivedArticle')
      .mockResolvedValue({
        title: 'Archived Proxy Story',
        content:
          '<p>Archived full article content that is substantially longer than the original summary text.</p>',
        archiveUrl: 'https://archive.ph/example',
        imageUrl: undefined,
      });

    const result = (await load({
      params: { id: 'art-proxy-1' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-proxy-1?mode=archive&from=%2Fsaved',
      ),
    } as never)) as Record<string, unknown> & {
      article: Record<string, unknown>;
      returnPath: string;
      archiveFailed: boolean;
    };

    expect(archiveSpy).toHaveBeenCalledWith(
      'https://example.com/story',
      'Proxy Story',
      'https://proxy.example.workers.dev',
    );
    expect(result.returnPath).toBe('/saved');
    expect(result.archiveFailed).toBe(false);
    expect(result).not.toHaveProperty('proxyBaseUrl');
    expect(result.article.ai_summary).toBe('AI summary text');
    expect(result.article).not.toHaveProperty('topics');
    expect(result.article).not.toHaveProperty('content_type');
    expect(result.article).not.toHaveProperty('explanation');
  });

  it('prunes custom_title, poll_interval_mins, updated_at, article_count, and totalUnread from /feeds load', async () => {
    const { load } = await import('./feeds/+page.server');
    const db = testDb.db;
    const now = Date.now();

    const activeFeed = insertTestFeed(db, {
      id: 'feed-active',
      title: 'Active Tech',
      category: 'Tech',
      enabled: 1,
      pollIntervalMins: 30,
      now,
    });
    db.prepare('UPDATE feeds SET custom_title = 1 WHERE id = ?').run(
      activeFeed,
    );
    insertTestArticle(db, {
      id: 'feed-art-unread',
      feedId: activeFeed,
      read: 0,
      saved: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'feed-art-hidden',
      feedId: activeFeed,
      read: 1,
      hidden: 1,
      now,
    });

    await expect(load({ locals: {} } as never)).rejects.toMatchObject({
      status: 401,
    });

    const result = (await load({
      locals: { sessionId: 'sess-1' },
    } as never)) as Record<string, unknown> & {
      feeds: Array<Record<string, unknown>>;
    };

    expect(result).not.toHaveProperty('totalUnread');
    expect(result.feeds).toHaveLength(1);
    const [feed] = result.feeds;
    expect(feed).toMatchObject({
      id: 'feed-active',
      title: 'Active Tech',
      category: 'Tech',
      enabled: 1,
      unread_count: 1,
      saved_count: 1,
      visible_count: 1,
      health_status: 'never',
      health_stale: true,
    });
    expect(feed).not.toHaveProperty('custom_title');
    expect(feed).not.toHaveProperty('poll_interval_mins');
    expect(feed).not.toHaveProperty('updated_at');
    expect(feed).not.toHaveProperty('article_count');
  });

  it('leaves actively snoozed articles out of unread counts in the sidebar, /feeds, and /api/feeds', async () => {
    const { load: loadLayout } = await import('./+layout.server');
    const { load: loadFeeds } = await import('./feeds/+page.server');
    const { GET } = await import('./api/feeds/+server');
    const { snoozedUnreadCountSql } =
      await import('#lib/server/snoozed-unread.ts');
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, { id: 'feed-badge', now });
    const otherId = insertTestFeed(db, { id: 'feed-other', now });
    const add = (
      id: string,
      snoozedUntil: number | null,
      extra: Record<string, number> = {},
      feed = feedId,
    ) => {
      insertTestArticle(db, { id, feedId: feed, read: 0, now, ...extra });
      db.prepare('UPDATE articles SET snoozed_until = ? WHERE id = ?').run(
        snoozedUntil,
        id,
      );
    };
    const later = now + 86_400_000;
    add('badge-plain', null);
    add('badge-expired', now - 1000);
    add('badge-snoozed', later);
    // Already excluded from unread, so snoozing them must not subtract twice.
    add('badge-snoozed-read', later, { read: 1 });
    add('badge-snoozed-hidden', later, { hidden: 1 });
    add('other-snoozed', later, {}, otherId);

    const locals = { sessionId: 'sess-1' };
    const layout = (await loadLayout({ locals } as never)) as unknown as {
      feeds: Array<{ id: string; unread_count: number }>;
    };
    const page = (await loadFeeds({ locals } as never)) as unknown as {
      feeds: Array<{ id: string; unread_count: number }>;
    };
    const api = (await (await GET({ locals } as never)).json()) as {
      feeds: Array<{ id: string; unread_count: number }>;
      totalUnread: number;
    };
    for (const { feeds } of [layout, page, api]) {
      const counts = Object.fromEntries(
        feeds.map((feed) => [feed.id, feed.unread_count]),
      );
      expect(counts).toEqual({ 'feed-badge': 2, 'feed-other': 0 });
    }
    expect(api.totalUnread).toBe(2);

    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT ${snoozedUnreadCountSql('f.id', { unclearedOnly: true })} FROM feeds f`,
      )
      .all(now) as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join('\n')).toContain(
      'USING COVERING INDEX idx_articles_feed_snoozed',
    );
  });

  it('prunes totalArticles from /feeds/[id] load while preserving pagination and 401/404 guards', async () => {
    const { load } = await import('./feeds/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'detail-feed',
      title: 'Detail Feed',
      now,
    });
    insertTestArticle(db, {
      id: 'detail-art-1',
      feedId,
      title: 'First Story',
      now,
    });

    await expect(
      load({
        locals: {},
        params: { id: feedId },
        url: new URL(`http://localhost/feeds/${feedId}`),
      } as never),
    ).rejects.toMatchObject({ status: 401 });

    await expect(
      load({
        locals: { sessionId: 'sess-1' },
        params: { id: 'missing-feed' },
        url: new URL('http://localhost/feeds/missing-feed'),
      } as never),
    ).rejects.toMatchObject({ status: 404 });

    const result = (await load({
      locals: { sessionId: 'sess-1' },
      params: { id: feedId },
      url: new URL(`http://localhost/feeds/${feedId}?unread=1&sort=newest`),
    } as never)) as Record<string, unknown> & {
      articles: Array<{ id: string }>;
    };

    expect(result).not.toHaveProperty('totalArticles');
    expect(result.feedId).toBe(feedId);
    expect(result.page).toBe(1);
    expect(result.totalPages).toBe(1);
    expect(result.unreadOnly).toBe(true);
    expect(result.sort).toBe('newest');
    expect(result.articles.map((a) => a.id)).toEqual(['detail-art-1']);
  });

  it('returns an empty object from /settings/ai load without querying provider_configs', async () => {
    const { load } = await import('./settings/ai/+page.server');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      `INSERT INTO provider_configs (
        id, provider_id, model_id, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, 1, ?, ?)`,
    ).run('cfg-1', 'openai', 'gpt-4.1-mini', now, now);

    const unauthenticated = await load({ locals: {} } as never);
    const authenticated = await load({
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(unauthenticated).toEqual({});
    expect(authenticated).toEqual({});
    expect(authenticated).not.toHaveProperty('configs');
  });

  it('enforces the 401 guard and returns an empty object from /digest load', async () => {
    const { load } = await import('./digest/+page.server');

    await expect(load({ locals: {} } as never)).rejects.toMatchObject({
      status: 401,
    });

    const authenticated = (await load({
      locals: { sessionId: 'sess-1' },
    } as never)) as Record<string, unknown>;

    expect(authenticated).toEqual({});
    expect(authenticated).not.toHaveProperty('headline');
    expect(authenticated).not.toHaveProperty('topStories');
    expect(authenticated).not.toHaveProperty('totalArticles');
  });

  it('loads saved_count for /feeds/[id] scoped to saved articles in that feed', async () => {
    const { load } = await import('./feeds/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'saved-count-feed',
      title: 'Saved Count Feed',
      now,
    });
    const otherFeedId = insertTestFeed(db, {
      id: 'other-saved-feed',
      title: 'Other Feed',
      now,
    });

    insertTestArticle(db, {
      id: 'sc-saved-1',
      feedId,
      saved: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'sc-saved-2',
      feedId,
      saved: 1,
      hidden: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'sc-unsaved',
      feedId,
      saved: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'sc-other-feed-saved',
      feedId: otherFeedId,
      saved: 1,
      now,
    });

    const result = (await load({
      locals: { sessionId: 'sess-1' },
      params: { id: feedId },
      url: new URL(`http://localhost/feeds/${feedId}`),
    } as never)) as {
      feed: { saved_count: number };
    };

    expect(result.feed.saved_count).toBe(2);
  });

  it('loads /settings/status against real SQLite with joined feed fetch logs, article ranking links, and redacted error context', async () => {
    const { recordAppError } = await import('#lib/server/logging.ts');
    const { load } = await import('./settings/status/+page.server');
    const { render } = await import('svelte/server');
    const { default: StatusPage } =
      await import('./settings/status/+page.svelte');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'real-status-feed',
      title: 'Real SQLite Feed',
      now,
    });
    insertTestArticle(db, {
      id: 'real-status-art',
      feedId,
      title: 'Real SQLite Article',
      now,
    });
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, error_message, completed_at, created_at)
       VALUES ('real-jev-fail', 'jev_process', 'failed', ?, 3, 3, 'HTTP 502', ?, ?)`,
    ).run(JSON.stringify({ articleId: 'real-status-art', feedId }), now, now);
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, articles_found, articles_new, error_message, created_at)
       VALUES ('real-fetch-log', ?, 'error', 0, 0, 'Socket hang up', ?)`,
    ).run(feedId, now);
    db.prepare(
      `INSERT INTO webhooks (id, name, url, secret, events, enabled, created_at, updated_at)
       VALUES ('real-wh', 'Real Ops Hook', 'https://hooks.example/real', '', '["article.saved"]', 1, ?, ?)`,
    ).run(now, now);

    const dynamicToken = ['sk', 'test', 'realdbsecret123'].join('-');
    recordAppError({
      source: 'webhook.delivery',
      error: new Error('Delivery failed with HTTP 503'),
      path: '/api/webhooks/real-wh/test',
      method: 'POST',
      details: {
        feedId,
        articleId: 'real-status-art',
        webhookId: 'real-wh',
        responseStatus: 503,
        attempts: 2,
        apiKey: dynamicToken,
      },
    });

    const result = (await load({
      locals: { sessionId: 'sess-real-status' },
    } as never)) as Exclude<Awaited<ReturnType<typeof load>>, void> &
      import('svelte').ComponentProps<typeof StatusPage>['data'];

    expect(result.jev?.retryableFailedCount).toBe(1);
    expect(result.jev?.recentJobs[0]).toMatchObject({
      id: 'real-jev-fail',
      article_id: 'real-status-art',
      article_title: 'Real SQLite Article',
    });
    expect(result.recentJobs?.[0]).toMatchObject({
      id: 'real-fetch-log',
      feed_id: feedId,
      feed_title: 'Real SQLite Feed',
      error_message: 'Socket hang up',
    });
    expect(result.recentErrors?.[0]?.context).toMatchObject({
      feed: { id: feedId, title: 'Real SQLite Feed', linked: true },
      article: {
        id: 'real-status-art',
        title: 'Real SQLite Article',
        linked: true,
      },
      webhook: { id: 'real-wh', name: 'Real Ops Hook', linked: true },
      badges: ['HTTP 503', '2 attempts'],
    });
    expect(JSON.stringify(result)).not.toContain(dynamicToken);

    const rendered = render(StatusPage, { props: { data: result } });
    expect(rendered.body).toContain('Real SQLite Feed');
    expect(rendered.body).toContain('Real SQLite Article');
    expect(rendered.body).toContain('Real Ops Hook');
    expect(rendered.body).toContain('Socket hang up');
    expect(rendered.body).not.toContain(dynamicToken);
  });

  it('loads unfiltered previewArticles and collidingFeed metadata on /feeds/[id]', async () => {
    const { load } = await import('./feeds/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, poll_suspended_reason, last_error, created_at, updated_at
      ) VALUES
        ('canonical-sub', 'https://canonical.example/feed.xml', 'Canonical Tech Blog', 1, NULL, NULL, ?, ?),
        ('dup-redir-sub', 'https://legacy.example/rss.xml', 'Legacy Tech Blog', 1, 'duplicate_redirect', 'Permanent redirect target https://canonical.example/feed.xml is already subscribed.', ?, ?)`,
    ).run(now, now, now, now);

    insertTestArticle(db, {
      id: 'read-sample-1',
      feedId: 'dup-redir-sub',
      title: 'Already Read Sample',
      read: 1,
      now,
    });

    const result = (await load({
      locals: { sessionId: 'sess-1' },
      params: { id: 'dup-redir-sub' },
      url: new URL('http://localhost/feeds/dup-redir-sub?unread=1'),
    } as never)) as {
      articles: Array<{ id: string }>;
      previewArticles: Array<{ id: string; title: string }>;
      redirectTargetUrl: string | null;
      collidingFeed: { id: string; title: string; url: string } | null;
    };

    expect(result.articles).toEqual([]);
    expect(result.previewArticles).toEqual([
      expect.objectContaining({
        id: 'read-sample-1',
        title: 'Already Read Sample',
      }),
    ]);
    expect(result.redirectTargetUrl).toBe('https://canonical.example/feed.xml');
    expect(result.collidingFeed).toEqual({
      id: 'canonical-sub',
      title: 'Canonical Tech Blog',
      url: 'https://canonical.example/feed.xml',
    });
  });
});
