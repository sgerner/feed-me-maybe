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

  it('prunes totalArticles from /feeds/[id] load while preserving pagination and 401/404 guards', async () => {
    const { load } = await import('./feeds/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now() - 1_000;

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

  it('orders open auto-hide before /articles/[id] extraction to preserve ready AI results, interactively enrich unanalyzed opens, and re-enrich saved bookmarks', async () => {
    const archiveModule = await import('#lib/server/archive.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { load } = await import('./articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    const creds = encrypt(JSON.stringify({ apiKey: 'test-ai-key' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'route-ai-cfg',
      'test-provider',
      'test-model',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );

    const feedId = insertTestFeed(db, {
      id: 'open-order-feed',
      title: 'Open Order Feed',
      now,
    });
    insertTestArticle(db, {
      id: 'open-ready-unsaved',
      feedId,
      url: 'https://example.com/open-ready',
      title: 'Ready Unsaved',
      summary: 'Teaser',
      content: '<p>Teaser</p>',
      jevScore: 0.84,
      now,
    });
    insertTestArticle(db, {
      id: 'open-unready-archive',
      feedId,
      url: 'https://example.com/open-unready',
      title: 'Unready Archive',
      summary: 'Teaser',
      content: '<p>Teaser</p>',
      jevScore: 0.72,
      now,
    });
    insertTestArticle(db, {
      id: 'open-ready-saved',
      feedId,
      url: 'https://example.com/open-saved',
      title: 'Ready Saved Bookmark',
      summary: 'Teaser',
      content: '<p>Teaser</p>',
      saved: 1,
      jevScore: 0.91,
      now,
    });

    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('m-oru', 'open-ready-unsaved', 'Ready teaser summary', '["web"]', 0.8, 'ready', ?, ?),
              ('m-ors', 'open-ready-saved', 'Saved bookmark summary', '["web"]', 0.9, 'ready', ?, ?)`,
    ).run(now, now, now, now);

    vi.spyOn(archiveModule, 'fetchPublisherArticle').mockResolvedValueOnce({
      title: 'Ready Unsaved',
      content:
        '<p>Full extracted publisher body that upgrades the unsaved ready article during app open.</p>',
      imageUrl: undefined,
    });

    const readyLoad = (await load({
      params: { id: 'open-ready-unsaved' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/open-ready-unsaved'),
    } as never)) as { article: Record<string, unknown> };

    expect(readyLoad.article.hidden).toBe(1);
    expect(readyLoad.article.ai_summary).toBe('Ready teaser summary');
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('open-ready-unsaved'),
    ).toEqual({ analysis_status: 'ready' });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('open-ready-unsaved'),
    ).toEqual({ jev_score: 0.84 });
    expect(
      db
        .prepare(
          "SELECT id FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'open-ready-unsaved'",
        )
        .get(),
    ).toBeUndefined();

    vi.spyOn(archiveModule, 'fetchArchivedArticle').mockResolvedValue({
      title: 'Archived Full Story',
      content:
        '<p>Full extracted archive body that is substantially longer than the original teaser summary.</p>',
      archiveUrl: 'https://archive.ph/full',
      imageUrl: undefined,
    });

    await load({
      params: { id: 'open-unready-archive' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/open-unready-archive?mode=archive',
      ),
    } as never);
    expect(
      db
        .prepare(
          "SELECT status, json_extract(payload, '$.interactive') AS interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'open-unready-archive'",
        )
        .get(),
    ).toEqual({ status: 'queued', interactive: 1 });

    const savedLoad = (await load({
      params: { id: 'open-ready-saved' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/open-ready-saved?mode=archive'),
    } as never)) as { article: Record<string, unknown> };
    expect(savedLoad.article.ai_summary).toBe('Saved bookmark summary');
    expect(
      db
        .prepare(
          'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('open-ready-saved'),
    ).toEqual({ analysis_status: 'ready', processed_at: null });
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'open-ready-saved'",
        )
        .get(),
    ).toEqual({ status: 'queued' });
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
});
