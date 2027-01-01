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

describe('feed settings, refresh, and batch APIs', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-feeds-ops-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    const { clearFeedPreviewCache } =
      await import('#lib/server/feed-preview.ts');
    clearFeedPreviewCache();
    pollerMocks.wakePoller.mockReset();
    pollerMocks.scheduleNextPoll.mockReset();
    fetcherMocks.fetchFeed
      .mockReset()
      .mockImplementation(async (url: string) => ({
        success: true,
        httpStatus: 200,
        subscriptionUrl: url,
        format: 'rss',
        title: 'Validated Feed',
        items: [],
      }));
    redditMocks.fetchRedditSource.mockReset();
    redditMocks.isRedditUrl.mockReset().mockReturnValue(false);
    proxyMocks.getConfiguredProxyBaseUrl.mockReset().mockReturnValue(undefined);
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
      request: new Request('http://localhost/api/feeds', {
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
      url: new URL('http://localhost/api/feeds'),
    } as never;
  }

  it('preserves title and article_search.feed_title when title is cleared and validates poll_interval_mins', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, custom_title, category, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'feed-title',
      'https://example.com/rss',
      'Original Feed',
      'Tech',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'art-title',
      'feed-title',
      'https://example.com/1',
      'Hello',
      now,
      now,
      now,
    );

    // Invalid JSON body -> 400
    const badJson = await PATCH(
      requestEvent('PATCH', 'null', { id: 'feed-title' }),
    );
    expect(badJson.status).toBe(400);

    // Invalid poll_interval_mins -> 400
    const badPoll = await PATCH(
      requestEvent('PATCH', { poll_interval_mins: 0 }, { id: 'feed-title' }),
    );
    expect(badPoll.status).toBe(400);

    // Clear title -> custom_title becomes 0, title and FTS feed_title preserved
    const cleared = await PATCH(
      requestEvent(
        'PATCH',
        { title: '', poll_interval_mins: 10 },
        { id: 'feed-title' },
      ),
    );
    expect(cleared.status).toBe(200);
    const payload = await cleared.json();
    expect(payload.feed).toMatchObject({
      title: 'Original Feed',
      custom_title: 0,
      poll_interval_mins: 10,
    });
    expect(pollerMocks.scheduleNextPoll).toHaveBeenCalledTimes(1);

    const searchRow = db
      .prepare('SELECT feed_title FROM article_search WHERE article_id = ?')
      .get('art-title') as { feed_title: string };
    expect(searchRow.feed_title).toBe('Original Feed');

    // Sending unchanged title when custom_title = 0 does not lock custom_title = 1
    const unchanged = await PATCH(
      requestEvent('PATCH', { title: 'Original Feed' }, { id: 'feed-title' }),
    );
    expect(unchanged.status).toBe(200);
    expect((await unchanged.json()).feed.custom_title).toBe(0);

    // Distinct non-empty title sets custom_title = 1
    const renamed = await PATCH(
      requestEvent('PATCH', { title: 'Custom Name' }, { id: 'feed-title' }),
    );
    expect(renamed.status).toBe(200);
    expect((await renamed.json()).feed).toMatchObject({
      title: 'Custom Name',
      custom_title: 1,
    });
  });

  it('updates metadata with proxy fallback on URL edit and queues successor when processing', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, custom_title, description, site_url, icon_url, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)',
    ).run(
      'feed-url',
      'https://old.example/rss',
      'Old Title',
      'Old Desc',
      'https://old.example',
      'https://old.example/icon.png',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('inflight-url', 'feed_fetch', 'processing', ?, 1, 4, ?, ?)`,
    ).run(JSON.stringify({ feedId: 'feed-url' }), now, now);

    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue('https://proxy.test');
    fetcherMocks.fetchFeed
      .mockResolvedValueOnce({ success: false, items: [], error: 'Blocked' })
      .mockResolvedValueOnce({
        success: true,
        subscriptionUrl: 'https://new.example/feed.xml',
        title: 'New Title',
        description: 'New Desc',
        link: 'https://new.example',
        imageUrl: 'https://new.example/favicon.ico',
        items: [],
      });

    const res = await PATCH(
      requestEvent('PATCH', { url: 'https://new.example' }, { id: 'feed-url' }),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.feed).toMatchObject({
      url: 'https://new.example/feed.xml',
      title: 'New Title',
      description: 'New Desc',
      site_url: 'https://new.example',
      icon_url: 'https://new.example/favicon.ico',
      use_proxy: 1,
    });
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);

    const queuedJobs = db
      .prepare(
        "SELECT id, status FROM jobs WHERE type = 'feed_fetch' AND json_extract(payload, '$.feedId') = 'feed-url' AND status = 'queued'",
      )
      .all();
    expect(queuedJobs).toHaveLength(1);
  });

  it('validates Reddit URL edits with fetchRedditSource', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT INTO feeds (id, url, title, source_type, created_at, updated_at) VALUES (?, ?, ?, 'reddit', ?, ?)",
    ).run('feed-reddit', 'https://www.reddit.com/r/old', 'Old Sub', now, now);

    redditMocks.isRedditUrl.mockReturnValue(true);
    redditMocks.fetchRedditSource.mockResolvedValue({
      success: false,
      items: [],
      error: 'Subreddit not found',
    });

    const invalid = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'https://www.reddit.com/r/missing' },
        { id: 'feed-reddit' },
      ),
    );
    expect(invalid.status).toBe(422);
    expect(redditMocks.fetchRedditSource).toHaveBeenCalledTimes(1);
  });

  it('resets errors and queues fetch when use_proxy changes or enabled transitions 0 -> 1', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT INTO feeds (id, url, enabled, use_proxy, error_count, last_error, last_fetch_status, created_at, updated_at) VALUES (?, ?, 0, 0, 5, 'Timeout', 'error', ?, ?)",
    ).run('feed-recover-edit', 'https://recover.example/rss', now, now);

    const res = await PATCH(
      requestEvent(
        'PATCH',
        { enabled: true, use_proxy: true },
        { id: 'feed-recover-edit' },
      ),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.feed).toMatchObject({
      enabled: 1,
      use_proxy: 1,
      error_count: 0,
      last_error: null,
    });
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);
    const queued = db
      .prepare(
        "SELECT id FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'feed-recover-edit'",
      )
      .all();
    expect(queued).toHaveLength(1);
  });

  it('cleans up orphaned jobs on DELETE /api/feeds/[id]', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { DELETE } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-del', 'https://del.example/rss', now, now);
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('art-del', 'feed-del', 'https://del.example/1', 'Del', now, now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('job-del-feed', 'feed_fetch', 'queued', ?, 0, 4, ?),
              ('job-del-art', 'ai_process', 'queued', ?, 0, 3, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-del' }),
      now,
      JSON.stringify({ articleId: 'art-del' }),
      now,
    );

    const res = await DELETE(
      requestEvent('DELETE', undefined, { id: 'feed-del' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      deletedArticleIds: ['art-del'],
    });
    expect(db.prepare('SELECT COUNT(*) AS c FROM jobs').get()).toEqual({
      c: 0,
    });
  });

  it('supports atomic bulk actions and cleans up orphaned jobs via POST /api/feeds/batch', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST } = await import('./batch/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, category, error_count, last_error, created_at, updated_at) VALUES (?, ?, 0, ?, 3, ?, ?, ?)',
    ).run('b1', 'https://b1.example/rss', 'Old', 'Err', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, category, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)',
    ).run('b2', 'https://b2.example/rss', 'Old', now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('batch-job-b2', 'feed_fetch', 'queued', ?, 0, 4, ?)`,
    ).run(JSON.stringify({ feedId: 'b2' }), now);

    expect(
      (await POST(requestEvent('POST', {}, { sessionId: '' }))).status,
    ).toBe(401);
    expect((await POST(requestEvent('POST', 'null'))).status).toBe(400);
    expect(
      (await POST(requestEvent('POST', { feedIds: [], action: 'enable' })))
        .status,
    ).toBe(400);

    // Enable b1
    const enableRes = await POST(
      requestEvent('POST', { feedIds: ['b1'], action: 'enable' }),
    );
    expect(enableRes.status).toBe(200);
    expect(await enableRes.json()).toMatchObject({
      success: true,
      action: 'enable',
      updated: 1,
    });
    expect(
      db
        .prepare('SELECT enabled, error_count FROM feeds WHERE id = ?')
        .get('b1'),
    ).toEqual({ enabled: 1, error_count: 0 });
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);

    // Set category on b1 and b2
    const catRes = await POST(
      requestEvent('POST', {
        feedIds: ['b1', 'b2'],
        action: 'set_category',
        category: 'Engineering',
      }),
    );
    expect(catRes.status).toBe(200);
    expect(
      db.prepare('SELECT category FROM feeds WHERE id = ?').get('b1'),
    ).toEqual({ category: 'Engineering' });

    // Disable b1
    const pauseRes = await POST(
      requestEvent('POST', { feedIds: ['b1'], action: 'disable' }),
    );
    expect(pauseRes.status).toBe(200);
    expect(
      db.prepare('SELECT enabled FROM feeds WHERE id = ?').get('b1'),
    ).toEqual({ enabled: 0 });

    // Delete b2 and clean up orphaned job + return deletedArticleIds
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('art-b2-del', 'b2', 'https://b2.example/1', 'B2 Art', now, now, now);
    const delRes = await POST(
      requestEvent('POST', { feedIds: ['b2'], action: 'delete' }),
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toMatchObject({
      success: true,
      action: 'delete',
      updated: 1,
      deletedArticleIds: ['art-b2-del'],
    });
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'batch-job-b2'").get(),
    ).toBeUndefined();
    expect(
      db.prepare('SELECT id FROM feeds WHERE id = ?').get('b2'),
    ).toBeUndefined();
  });

  it('supports batch retry and refresh for active feeds while honoring Retry-After and counting only paused feeds on enable', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getJob } = await import('#lib/server/feed/job-queue.ts');
    const { POST } = await import('./batch/+server');
    const db = getDb();
    const now = Date.now();
    const retryAfterDeadline = now + 180_000;

    db.prepare(
      `INSERT INTO feeds (id, url, enabled, error_count, last_error, last_fetch_status, created_at, updated_at)
       VALUES ('active-backoff', 'https://backoff.example/rss', 1, 3, 'HTTP 503', 'error', ?, ?),
              ('active-ratelimit', 'https://ratelimit.example/rss', 1, 2, 'HTTP 429', 'error', ?, ?),
              ('paused-err', 'https://paused-err.example/rss', 0, 4, 'Paused timeout', 'error', ?, ?)`,
    ).run(now, now, now, now, now, now);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('job-backoff', 'feed_fetch', 'queued', ?, '{}', 'HTTP 503', 2, 4, ?, ?),
              ('job-ratelimit', 'feed_fetch', 'queued', ?, ?, 'HTTP 429', 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'active-backoff' }),
      now + 120_000,
      now,
      JSON.stringify({ feedId: 'active-ratelimit' }),
      JSON.stringify({ retryAt: retryAfterDeadline }),
      retryAfterDeadline,
      now,
    );

    const noopEnable = await POST(
      requestEvent('POST', {
        feedIds: ['active-backoff', 'active-ratelimit'],
        action: 'enable',
      }),
    );
    expect(noopEnable.status).toBe(200);
    expect(await noopEnable.json()).toEqual({
      success: true,
      action: 'enable',
      updated: 0,
    });
    expect(pollerMocks.wakePoller).not.toHaveBeenCalled();
    expect(
      db
        .prepare('SELECT error_count FROM feeds WHERE id = ?')
        .get('active-backoff'),
    ).toEqual({ error_count: 3 });

    const retryRes = await POST(
      requestEvent('POST', {
        feedIds: ['active-backoff', 'active-ratelimit', 'paused-err'],
        action: 'retry',
      }),
    );
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toMatchObject({
      success: true,
      action: 'retry',
      updated: 2,
      queued: 2,
    });
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);

    expect(
      db
        .prepare(
          'SELECT enabled, error_count, last_error, last_fetch_status FROM feeds WHERE id = ?',
        )
        .get('active-backoff'),
    ).toEqual({
      enabled: 1,
      error_count: 0,
      last_error: null,
      last_fetch_status: 'never',
    });
    expect(
      db
        .prepare('SELECT enabled, error_count FROM feeds WHERE id = ?')
        .get('paused-err'),
    ).toEqual({ enabled: 0, error_count: 4 });

    const backoffJob = getJob('job-backoff')!;
    expect(backoffJob.status).toBe('queued');
    expect(backoffJob.attempts).toBe(0);
    expect(backoffJob.scheduledAt).toBeLessThanOrEqual(Date.now());

    const rateLimitJob = getJob('job-ratelimit')!;
    expect(rateLimitJob.status).toBe('queued');
    expect(rateLimitJob.attempts).toBe(0);
    expect(rateLimitJob.scheduledAt).toBe(retryAfterDeadline);

    const refreshRes = await POST(
      requestEvent('POST', {
        feedIds: ['active-backoff', 'paused-err'],
        action: 'refresh',
      }),
    );
    expect(refreshRes.status).toBe(200);
    expect(await refreshRes.json()).toMatchObject({
      success: true,
      action: 'refresh',
      updated: 1,
      queued: 1,
    });
  });

  it('atomically renames and ungroups categories across active and paused feeds and preserves saved-search category references', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { createSavedSearch, listSavedSearches } =
      await import('#lib/server/saved-searches.ts');
    const { POST } = await import('./batch/+server');
    const { load: layoutLoad } = await import('../../+layout.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, category, created_at, updated_at)
       VALUES ('tech-active', 'https://active.example/rss', 'Active Tech', 1, 'Tech', ?, ?),
              ('tech-paused', 'https://paused.example/rss', 'Paused Tech', 0, ' Tech ', ?, ?),
              ('ai-active', 'https://ai.example/rss', 'AI Weekly', 1, 'AI', ?, ?)`,
    ).run(now, now, now, now, now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, hidden, rejected, fetched_at, created_at, updated_at)
       VALUES ('art-tech-active', 'tech-active', 'https://active.example/1', 'Rust Kernel Update', 0, 0, 0, ?, ?, ?),
              ('art-tech-paused', 'tech-paused', 'https://paused.example/1', 'Paused Story', 0, 0, 0, ?, ?, ?)`,
    ).run(now, now, now, now, now, now);

    const pinnedCategorySearch = createSavedSearch({
      name: 'Tech Queue',
      query: 'category:Tech is:unread',
      pinned: true,
    });
    expect(pinnedCategorySearch.sort).toBe('recent');
    const topicCategorySearch = createSavedSearch({
      name: 'Rust in Tech',
      query: 'rust category:tech -hype',
      sort: 'relevance',
      pinned: false,
    });
    const unrelatedSearch = createSavedSearch({
      name: 'AI Queue',
      query: 'category:AI is:unread',
      sort: 'recent',
      pinned: true,
    });
    const quotedPhraseSearch = createSavedSearch({
      name: 'Literal Phrase',
      query: '"category:Tech"',
      pinned: false,
    });

    // Rejects missing/blank source or target category names
    expect(
      (
        await POST(
          requestEvent('POST', {
            action: 'rename_category',
            category: '',
            nextCategory: 'Engineering',
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await POST(
          requestEvent('POST', {
            action: 'rename_category',
            category: 'Tech',
            nextCategory: '   ',
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await POST(
          requestEvent('POST', {
            action: 'clear_category',
            category: '   ',
          }),
        )
      ).status,
    ).toBe(400);

    // Rename Tech -> Engineering & Infra updates active/paused feeds AND saved_searches category tokens atomically
    const renameRes = await POST(
      requestEvent('POST', {
        action: 'rename_category',
        category: 'Tech',
        nextCategory: 'Engineering & Infra',
      }),
    );
    expect(renameRes.status).toBe(200);
    expect(await renameRes.json()).toEqual({
      success: true,
      action: 'rename_category',
      updated: 2,
      category: 'Engineering & Infra',
      feedIds: ['tech-active', 'tech-paused'],
      updatedSavedSearches: 2,
    });

    const renamedRows = db
      .prepare('SELECT id, category FROM feeds ORDER BY id ASC')
      .all();
    expect(renamedRows).toEqual([
      { id: 'ai-active', category: 'AI' },
      { id: 'tech-active', category: 'Engineering & Infra' },
      { id: 'tech-paused', category: 'Engineering & Infra' },
    ]);

    // Verify FTS5 article_search trigger updated category for paused feed's article
    const ftsRow = db
      .prepare('SELECT category FROM article_search WHERE article_id = ?')
      .get('art-tech-paused') as { category: string };
    expect(ftsRow.category).toBe('Engineering & Infra');

    // Verify saved searches referencing category:Tech / category:tech now reference category:"Engineering & Infra"
    // with accurate unread counts, while unrelated and literal-phrase saved searches stay untouched.
    const searchesById = new Map(
      listSavedSearches().map((entry) => [entry.id, entry]),
    );
    expect(searchesById.get(pinnedCategorySearch.id)).toMatchObject({
      query: 'category:"Engineering & Infra" is:unread',
      sort: 'recent',
      pinned: true,
      unreadCount: 1,
    });
    expect(searchesById.get(topicCategorySearch.id)).toMatchObject({
      query: 'rust category:"Engineering & Infra" -hype',
      sort: 'relevance',
      pinned: false,
      unreadCount: 1,
    });
    expect(searchesById.get(unrelatedSearch.id)).toMatchObject({
      query: 'category:AI is:unread',
      sort: 'recent',
    });
    expect(searchesById.get(quotedPhraseSearch.id)?.query).toBe(
      '"category:Tech"',
    );

    // Verify +layout.server.ts feedCategories and pinnedSearches reflect the renamed category
    const layoutAfterRename = (await layoutLoad({
      locals: { sessionId: 'session-1' },
      depends: () => undefined,
    } as never)) as {
      feedCategories: string[];
      pinnedSearches: Array<{ id: string; query: string; unreadCount: number }>;
    };
    expect(layoutAfterRename.feedCategories).toEqual([
      'AI',
      'Engineering & Infra',
    ]);
    expect(
      layoutAfterRename.pinnedSearches.find(
        (item) => item.id === pinnedCategorySearch.id,
      ),
    ).toMatchObject({
      query: 'category:"Engineering & Infra" is:unread',
      unreadCount: 1,
    });

    // Clear Engineering & Infra category -> moves both active and paused feeds to Unsorted ('') while stripping category: filters and removing pure category searches
    const pureCategorySearch = createSavedSearch({
      name: 'Engineering Only',
      query: 'category:"Engineering & Infra"',
      pinned: true,
    });

    const clearRes = await POST(
      requestEvent('POST', {
        action: 'clear_category',
        category: 'Engineering & Infra',
      }),
    );
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({
      success: true,
      action: 'clear_category',
      updated: 2,
      category: '',
      feedIds: ['tech-active', 'tech-paused'],
    });

    const searchesAfterClear = new Map(
      listSavedSearches().map((entry) => [entry.id, entry]),
    );
    expect(searchesAfterClear.has(pureCategorySearch.id)).toBe(false);
    expect(searchesAfterClear.get(pinnedCategorySearch.id)).toMatchObject({
      query: 'is:unread',
      sort: 'recent',
      pinned: true,
    });
    expect(searchesAfterClear.get(topicCategorySearch.id)).toMatchObject({
      query: 'rust -hype',
      sort: 'relevance',
      pinned: false,
    });
    expect(searchesAfterClear.get(unrelatedSearch.id)).toMatchObject({
      query: 'category:AI is:unread',
      sort: 'recent',
    });
    expect(searchesAfterClear.get(quotedPhraseSearch.id)?.query).toBe(
      '"category:Tech"',
    );

    const layoutAfterClear = (await layoutLoad({
      locals: { sessionId: 'session-1' },
      depends: () => undefined,
    } as never)) as {
      feedCategories: string[];
      pinnedSearches: Array<{ id: string; query: string; unreadCount: number }>;
    };
    expect(layoutAfterClear.feedCategories).toEqual(['AI']);
    expect(
      layoutAfterClear.pinnedSearches.some(
        (item) => item.id === pureCategorySearch.id,
      ),
    ).toBe(false);
    expect(
      layoutAfterClear.pinnedSearches.find(
        (item) => item.id === pinnedCategorySearch.id,
      ),
    ).toMatchObject({
      query: 'is:unread',
    });
  });

  it('normalizes legacy categories with non-ASCII whitespace identically across atomic rename, stream queries, and #263 OPML imports', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { exportOpml, importOpml } = await import('#lib/server/opml.ts');
    const { createSavedSearch, listSavedSearches } =
      await import('#lib/server/saved-searches.ts');
    const { POST } = await import('./batch/+server');
    const { load: layoutLoad } = await import('../../+layout.server');
    const { load: homeLoad } = await import('../../+page.server');
    const db = getDb();
    const now = Date.now();

    // Seed legacy feeds whose stored category has non-ASCII surrounding whitespace
    // (U+00A0 NBSP, U+2003 EM SPACE, U+202F NARROW NBSP, U+3000 IDEOGRAPHIC SPACE)
    // plus an internal NBSP that JavaScript .trim() preserves.
    db.prepare(
      `INSERT INTO feeds (id, url, title, custom_title, enabled, category, created_at, updated_at)
       VALUES ('legacy-active', 'https://legacy-active.example/rss.xml', 'Legacy Active', 1, 1, ?, ?, ?),
              ('legacy-paused', 'https://legacy-paused.example/rss.xml', 'Legacy Paused', 1, 0, ?, ?, ?)`,
    ).run(
      '\u00a0Legacy\u00a0Ops\u3000',
      now,
      now,
      '\u2003Legacy\u00a0Ops\u202f',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, hidden, rejected, fetched_at, created_at, updated_at)
       VALUES ('art-legacy-active', 'legacy-active', 'https://legacy-active.example/1', 'Legacy Active Post', 0, 0, 0, ?, ?, ?),
              ('art-legacy-paused', 'legacy-paused', 'https://legacy-paused.example/1', 'Legacy Paused Post', 0, 0, 0, ?, ?, ?)`,
    ).run(now, now, now, now, now, now);

    const legacySearch = createSavedSearch({
      name: 'Legacy Ops Queue',
      query: 'category:"Legacy\u00a0Ops" is:unread',
      pinned: true,
    });

    // Before rename: +layout.server.ts, /?category=..., /inbox?category=..., and saved search unreadCount
    // all normalize non-ASCII surrounding whitespace identically to JavaScript .trim().
    const initialLayout = (await layoutLoad({
      locals: { sessionId: 'session-1' },
      depends: () => undefined,
    } as never)) as {
      feedCategories: string[];
      pinnedSearches: Array<{ id: string; unreadCount: number }>;
    };
    expect(initialLayout.feedCategories).toEqual(['Legacy\u00a0Ops']);
    expect(
      initialLayout.pinnedSearches.find((item) => item.id === legacySearch.id)
        ?.unreadCount,
    ).toBe(1);

    const encodedLegacyCategory = encodeURIComponent('Legacy\u00a0Ops');
    const homeBeforeRename = (await homeLoad({
      locals: { sessionId: 'session-1' },
      url: new URL(`http://localhost/?category=${encodedLegacyCategory}`),
    } as never)) as { articles: Array<{ id: string }> };
    expect(homeBeforeRename.articles.map((row) => row.id)).toEqual([
      'art-legacy-active',
    ]);

    // Pre-rename #263 flat OPML import preserves the legacy non-ASCII-padded category rows intact
    expect(
      importOpml(
        `<opml version="2.0"><body>
          <outline text="Legacy Active" xmlUrl="https://legacy-active.example/rss.xml"/>
          <outline text="Legacy Paused" xmlUrl="https://legacy-paused.example/rss.xml"/>
        </body></opml>`,
      ),
    ).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 2,
      updatedFeeds: [],
      errors: [],
    });
    expect(
      db.prepare('SELECT id, category FROM feeds ORDER BY id ASC').all(),
    ).toEqual([
      { id: 'legacy-active', category: '\u00a0Legacy\u00a0Ops\u3000' },
      { id: 'legacy-paused', category: '\u2003Legacy\u00a0Ops\u202f' },
    ]);

    // Rejects source/target strings containing ONLY non-ASCII whitespace
    expect(
      (
        await POST(
          requestEvent('POST', {
            action: 'rename_category',
            category: '\u00a0\u3000',
            nextCategory: 'Systems',
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await POST(
          requestEvent('POST', {
            action: 'rename_category',
            category: 'Legacy\u00a0Ops',
            nextCategory: '\u00a0\u2003\u3000',
          }),
        )
      ).status,
    ).toBe(400);

    // Renaming a non-existent category accurately reports updated: 0 and feedIds: []
    const missingRes = await POST(
      requestEvent('POST', {
        action: 'rename_category',
        category: 'Missing Category',
        nextCategory: 'Systems',
      }),
    );
    expect(missingRes.status).toBe(200);
    expect(await missingRes.json()).toEqual({
      success: true,
      action: 'rename_category',
      updated: 0,
      category: 'Systems',
      feedIds: [],
      updatedSavedSearches: 0,
    });

    // Atomic rename matches both legacy non-ASCII-padded rows, updates feeds + article_search + saved_searches,
    // and reports the exact row and saved-search counts.
    const targetCategory = 'Systems\u00a0&\u00a0Infra';
    const renameRes = await POST(
      requestEvent('POST', {
        action: 'rename_category',
        category: 'Legacy\u00a0Ops',
        nextCategory: `\u00a0${targetCategory}\u3000`,
      }),
    );
    expect(renameRes.status).toBe(200);
    expect(await renameRes.json()).toEqual({
      success: true,
      action: 'rename_category',
      updated: 2,
      category: targetCategory,
      feedIds: ['legacy-active', 'legacy-paused'],
      updatedSavedSearches: 1,
    });

    expect(
      db.prepare('SELECT id, category FROM feeds ORDER BY id ASC').all(),
    ).toEqual([
      { id: 'legacy-active', category: targetCategory },
      { id: 'legacy-paused', category: targetCategory },
    ]);
    expect(
      db
        .prepare(
          'SELECT article_id, category FROM article_search ORDER BY article_id ASC',
        )
        .all(),
    ).toEqual([
      { article_id: 'art-legacy-active', category: targetCategory },
      { article_id: 'art-legacy-paused', category: targetCategory },
    ]);

    const updatedSearches = listSavedSearches();
    expect(
      updatedSearches.find((entry) => entry.id === legacySearch.id),
    ).toMatchObject({
      query: `category:"${targetCategory}" is:unread`,
      unreadCount: 1,
    });

    // Verify the renamed category remains intact through #263 OPML imports:
    // 1) Flat third-party OPML re-import without folder wrapper or category attribute
    expect(
      importOpml(
        `<opml version="2.0"><body>
          <outline text="External Active Label" xmlUrl="https://legacy-active.example/rss.xml"/>
          <outline text="External Paused Label" xmlUrl="https://legacy-paused.example/rss.xml"/>
        </body></opml>`,
      ),
    ).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 2,
      updatedFeeds: [],
      errors: [],
    });
    expect(
      db.prepare('SELECT id, category FROM feeds ORDER BY id ASC').all(),
    ).toEqual([
      { id: 'legacy-active', category: targetCategory },
      { id: 'legacy-paused', category: targetCategory },
    ]);

    // 2) Full Feed Me Maybe OPML export -> import round-trip is a zero-write no-op
    const exportedXml = exportOpml();
    expect(exportedXml).toContain(
      `<outline text="Systems\u00a0&amp;\u00a0Infra">`,
    );
    expect(importOpml(exportedXml)).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 2,
      updatedFeeds: [],
      errors: [],
    });
    expect(
      db.prepare('SELECT id, category FROM feeds ORDER BY id ASC').all(),
    ).toEqual([
      { id: 'legacy-active', category: targetCategory },
      { id: 'legacy-paused', category: targetCategory },
    ]);

    // 3) External folder-wrapped OPML with surrounding non-ASCII whitespace normalizes identically
    expect(
      importOpml(
        `<opml version="2.0"><body>
          <outline text="&#160;Systems&#160;&amp;&#160;Infra&#12288;">
            <outline text="External Active Label" xmlUrl="https://legacy-active.example/rss.xml"/>
          </outline>
        </body></opml>`,
      ),
    ).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 1,
      updatedFeeds: [],
      errors: [],
    });
    expect(
      db.prepare('SELECT id, category FROM feeds ORDER BY id ASC').all(),
    ).toEqual([
      { id: 'legacy-active', category: targetCategory },
      { id: 'legacy-paused', category: targetCategory },
    ]);

    // 4) Atomic clear_category also matches legacy non-ASCII-padded rows identically
    db.prepare('UPDATE feeds SET category = ? WHERE id = ?').run(
      `\u2003${targetCategory}\u3000`,
      'legacy-paused',
    );
    const clearRes = await POST(
      requestEvent('POST', {
        action: 'clear_category',
        category: `\u00a0${targetCategory}\u202f`,
      }),
    );
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({
      success: true,
      action: 'clear_category',
      updated: 2,
      category: '',
      feedIds: ['legacy-active', 'legacy-paused'],
    });
    expect(
      db.prepare('SELECT id, category FROM feeds ORDER BY id ASC').all(),
    ).toEqual([
      { id: 'legacy-active', category: '' },
      { id: 'legacy-paused', category: '' },
    ]);
  });

  it('queues a refresh successor on POST /api/feeds/[id]/refresh and wakes poller on force=false', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: refreshOne } = await import('./[id]/refresh/+server');
    const { POST: refreshAllFeeds } = await import('./refresh/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('feed-ref', 'https://ref.example/rss', now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('ref-inflight', 'feed_fetch', 'processing', ?, 1, 4, ?, ?)`,
    ).run(JSON.stringify({ feedId: 'feed-ref' }), now, now);

    const wakeRes = await refreshOne(
      requestEvent('POST', { force: false }, { id: 'feed-ref' }),
    );
    expect(wakeRes.status).toBe(202);
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);

    const forceRes = await refreshOne(
      requestEvent('POST', { force: true }, { id: 'feed-ref' }),
    );
    expect(forceRes.status).toBe(202);
    const body = await forceRes.json();
    expect(body.queued).toBe(true);
    expect(body.job.id).not.toBe('ref-inflight');
    expect(body.job.status).toBe('queued');

    const allWake = await refreshAllFeeds(
      requestEvent('POST', { force: false }),
    );
    expect(allWake.status).toBe(200);
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(2);
  });

  it('cancels queued AI jobs when disabling feeds via PATCH or batch disable', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const { POST: batchPost } = await import('./batch/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?), (?, ?, 1, ?, ?)',
    ).run(
      'disable-one',
      'https://d1.example/rss',
      now,
      now,
      'disable-two',
      'https://d2.example/rss',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'art-d1',
      'disable-one',
      'https://d1.example/1',
      'D1',
      now,
      now,
      now,
      'art-d2',
      'disable-two',
      'https://d2.example/1',
      'D2',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('ai-d1', 'ai_process', 'queued', ?, 0, 3, ?),
              ('ai-d2', 'ai_process', 'queued', ?, 0, 3, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-d1', feedId: 'disable-one' }),
      now,
      JSON.stringify({ articleId: 'art-d2', feedId: 'disable-two' }),
      now,
    );

    const patchRes = await PATCH(
      requestEvent('PATCH', { enabled: false }, { id: 'disable-one' }),
    );
    expect(patchRes.status).toBe(200);
    expect(db.prepare("SELECT id FROM jobs WHERE id = 'ai-d1'").all()).toEqual(
      [],
    );

    const batchRes = await batchPost(
      requestEvent('POST', { feedIds: ['disable-two'], action: 'disable' }),
    );
    expect(batchRes.status).toBe(200);
    expect(db.prepare("SELECT id FROM jobs WHERE id = 'ai-d2'").all()).toEqual(
      [],
    );
    const reEnableOne = await PATCH(
      requestEvent('PATCH', { enabled: true }, { id: 'disable-one' }),
    );
    expect(reEnableOne.status).toBe(200);

    const reEnableTwo = await batchPost(
      requestEvent('POST', { feedIds: ['disable-two'], action: 'enable' }),
    );
    expect(reEnableTwo.status).toBe(200);
  });

  it('validates and saves fetch_full_text and css_selector in PATCH /api/feeds/[id] and cancels queued crawl jobs on disable, clear, or delete', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH, DELETE } = await import('./[id]/+server');
    const { POST: clearPost } = await import('./[id]/clear/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at) VALUES (?, ?, ?, 1, 0, ?, ?, ?)',
    ).run(
      'feed-crawl-cfg',
      'https://crawl-cfg.example/rss',
      'Crawl Feed',
      '',
      now,
      now,
    );

    // Rejects invalid CSS selector syntax with HTTP 400 before saving any settings
    const badSelectorRes = await PATCH(
      requestEvent(
        'PATCH',
        {
          title: 'Should Not Save',
          fetch_full_text: true,
          css_selector: 'article > [unclosed',
        },
        { id: 'feed-crawl-cfg' },
      ),
    );
    expect(badSelectorRes.status).toBe(400);
    expect(
      db
        .prepare(
          'SELECT title, fetch_full_text, css_selector FROM feeds WHERE id = ?',
        )
        .get('feed-crawl-cfg'),
    ).toEqual({
      title: 'Crawl Feed',
      fetch_full_text: 0,
      css_selector: '',
    });

    // Rejects non-boolean fetch_full_text with HTTP 400
    const badFlagRes = await PATCH(
      requestEvent(
        'PATCH',
        { fetch_full_text: 'yes' },
        { id: 'feed-crawl-cfg' },
      ),
    );
    expect(badFlagRes.status).toBe(400);

    // Saves valid fetch_full_text and normalized css_selector
    const okRes = await PATCH(
      requestEvent(
        'PATCH',
        {
          fetch_full_text: true,
          css_selector: '  article .entry-content ,  main .post-body  ',
        },
        { id: 'feed-crawl-cfg' },
      ),
    );
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.feed).toMatchObject({
      fetch_full_text: 1,
      css_selector: 'article .entry-content , main .post-body',
    });

    //Turning off fetch_full_text cancels queued article_crawl jobs while keeping ai_process
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'art-crawl-1',
      'feed-crawl-cfg',
      'https://crawl-cfg.example/1',
      'Item 1',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('crawl-q-1', 'article_crawl', 'queued', ?, 0, 2, ?),
              ('ai-q-1', 'ai_process', 'queued', ?, 0, 3, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-crawl-1', feedId: 'feed-crawl-cfg' }),
      now,
      JSON.stringify({ articleId: 'art-crawl-1', feedId: 'feed-crawl-cfg' }),
      now,
    );

    const turnOffCrawl = await PATCH(
      requestEvent(
        'PATCH',
        { fetch_full_text: false },
        { id: 'feed-crawl-cfg' },
      ),
    );
    expect(turnOffCrawl.status).toBe(200);
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'crawl-q-1'").get(),
    ).toBeUndefined();
    expect(db.prepare("SELECT id FROM jobs WHERE id = 'ai-q-1'").get()).toEqual(
      { id: 'ai-q-1' },
    );

    // Re-enable full text and verify clearFeedArticles cancels queued article_crawl for cleared items
    await PATCH(
      requestEvent(
        'PATCH',
        { fetch_full_text: true },
        { id: 'feed-crawl-cfg' },
      ),
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('crawl-q-clear', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-crawl-1', feedId: 'feed-crawl-cfg' }),
      now,
    );

    const clearRes = await clearPost(
      requestEvent('POST', undefined, { id: 'feed-crawl-cfg' }),
    );
    expect(clearRes.status).toBe(200);
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'crawl-q-clear'").get(),
    ).toBeUndefined();

    // Disabling feed cancels queued article_crawl jobs
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'art-crawl-2',
      'feed-crawl-cfg',
      'https://crawl-cfg.example/2',
      'Item 2',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('crawl-q-disable', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-crawl-2', feedId: 'feed-crawl-cfg' }),
      now,
    );
    await PATCH(
      requestEvent('PATCH', { enabled: false }, { id: 'feed-crawl-cfg' }),
    );
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'crawl-q-disable'").get(),
    ).toBeUndefined();

    // Deleting feed removes any remaining crawl jobs
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('crawl-q-delete', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-crawl-2', feedId: 'feed-crawl-cfg' }),
      now,
    );
    const delRes = await DELETE(
      requestEvent('DELETE', undefined, { id: 'feed-crawl-cfg' }),
    );
    expect(delRes.status).toBe(200);
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'crawl-q-delete'").get(),
    ).toBeUndefined();
  });

  it('preserves saved secrets when blank, replaces or clears each secret independently, resets error counters, queues refresh, and redacts secrets in PATCH /api/feeds/[id]', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const { protectFeedSecret, revealFeedSecret } =
      await import('#lib/server/feed-auth.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, error_count, last_error, last_fetch_status,
        auth_username, auth_password, cookie_header, user_agent,
        created_at, updated_at
      ) VALUES (?, ?, ?, 1, 4, 'HTTP 401 Unauthorized', 'error', ?, ?, ?, ?, ?, ?)`,
    ).run(
      'feed-secrets',
      'https://members.example.com/rss',
      'Members Feed',
      'alice',
      protectFeedSecret('initial-pass'),
      protectFeedSecret('sid=initial-cookie'),
      'InitialUA/1.0',
      now,
      now,
    );

    // 1. Keeping password and cookie inputs blank/omitted preserves saved secrets while updating non-secret settings
    const keepRes = await PATCH(
      requestEvent(
        'PATCH',
        {
          category: 'VIP',
          auth_username: 'alice',
          auth_password: '',
          cookie_header: '',
          user_agent: 'InitialUA/1.0',
        },
        { id: 'feed-secrets' },
      ),
    );
    expect(keepRes.status).toBe(200);
    const keepBody = await keepRes.json();
    expect(keepBody.feed).toMatchObject({
      category: 'VIP',
      auth_username: 'alice',
      has_auth_password: true,
      has_cookie_header: true,
      user_agent: 'InitialUA/1.0',
      // Unchanged auth/headers should not reset error_count yet
      error_count: 4,
    });
    expect('auth_password' in keepBody.feed).toBe(false);
    expect('cookie_header' in keepBody.feed).toBe(false);
    expect(JSON.stringify(keepBody)).not.toContain('initial-pass');
    expect(JSON.stringify(keepBody)).not.toContain('v1:');

    const afterKeep = db
      .prepare('SELECT auth_password, cookie_header FROM feeds WHERE id = ?')
      .get('feed-secrets') as { auth_password: string; cookie_header: string };
    expect(revealFeedSecret(afterKeep.auth_password)).toBe('initial-pass');
    expect(revealFeedSecret(afterKeep.cookie_header)).toBe(
      'sid=initial-cookie',
    );

    // 2. Replacing password alone preserves cookie, resets error_count & last_error, and queues a forced refresh
    pollerMocks.wakePoller.mockClear();
    const replacePassRes = await PATCH(
      requestEvent(
        'PATCH',
        { auth_password: 'rotated-pass' },
        { id: 'feed-secrets' },
      ),
    );
    expect(replacePassRes.status).toBe(200);
    const replacePassBody = await replacePassRes.json();
    expect(replacePassBody.feed).toMatchObject({
      has_auth_password: true,
      has_cookie_header: true,
      error_count: 0,
      last_error: null,
    });
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);
    const queuedAfterRotate = db
      .prepare(
        "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'feed-secrets'",
      )
      .pluck()
      .get();
    expect(queuedAfterRotate).toBe(1);

    const afterRotate = db
      .prepare('SELECT auth_password, cookie_header FROM feeds WHERE id = ?')
      .get('feed-secrets') as { auth_password: string; cookie_header: string };
    expect(revealFeedSecret(afterRotate.auth_password)).toBe('rotated-pass');
    expect(revealFeedSecret(afterRotate.cookie_header)).toBe(
      'sid=initial-cookie',
    );

    // 3. Clearing cookie independently via null keeps password intact
    const clearCookieRes = await PATCH(
      requestEvent('PATCH', { cookie_header: null }, { id: 'feed-secrets' }),
    );
    expect(clearCookieRes.status).toBe(200);
    const clearCookieBody = await clearCookieRes.json();
    expect(clearCookieBody.feed).toMatchObject({
      has_auth_password: true,
      has_cookie_header: false,
    });

    // 4. Clearing password independently via clear_auth_password: true
    db.prepare(
      "UPDATE feeds SET error_count = 2, last_error = 'HTTP 403' WHERE id = 'feed-secrets'",
    ).run();
    const clearPassRes = await PATCH(
      requestEvent(
        'PATCH',
        { clear_auth_password: true, user_agent: 'UpdatedUA/2.0' },
        { id: 'feed-secrets' },
      ),
    );
    expect(clearPassRes.status).toBe(200);
    const clearPassBody = await clearPassRes.json();
    expect(clearPassBody.feed).toMatchObject({
      has_auth_password: false,
      has_cookie_header: false,
      user_agent: 'UpdatedUA/2.0',
      error_count: 0,
      last_error: null,
    });

    // 5. Rejects CR/LF or oversized headers in PATCH with HTTP 400
    const badPatch = await PATCH(
      requestEvent(
        'PATCH',
        { cookie_header: 'sid=1\r\nX-Evil: 1' },
        { id: 'feed-secrets' },
      ),
    );
    expect(badPatch.status).toBe(400);
    expect((await badPatch.json()).field).toBe('cookie_header');

    // 6. Changing URL to a different origin without supplying new credentials drops previous origin's saved secrets
    db.prepare(
      `UPDATE feeds
       SET auth_username = ?, auth_password = ?, cookie_header = ?, user_agent = ?
       WHERE id = 'feed-secrets'`,
    ).run(
      'alice',
      protectFeedSecret('members-only-pass'),
      protectFeedSecret('sid=members-only-cookie'),
      'PortableUA/1.0',
    );
    fetcherMocks.fetchFeed.mockImplementationOnce(async (url, opts) => {
      expect(url).toBe('https://other-publisher.example.org/rss.xml');
      expect(opts?.authorization).toBeUndefined();
      expect(opts?.cookie).toBeUndefined();
      expect(opts?.userAgent).toBe('PortableUA/1.0');
      return {
        success: true,
        subscriptionUrl: url,
        title: 'Other Publisher',
        items: [],
      };
    });

    const crossOriginPatch = await PATCH(
      requestEvent(
        'PATCH',
        {
          url: 'https://other-publisher.example.org/rss.xml',
          auth_username: 'alice',
        },
        { id: 'feed-secrets' },
      ),
    );
    expect(crossOriginPatch.status).toBe(200);
    const crossOriginBody = await crossOriginPatch.json();
    expect(crossOriginBody.feed).toMatchObject({
      url: 'https://other-publisher.example.org/rss.xml',
      auth_username: '',
      has_auth_password: false,
      has_cookie_header: false,
      user_agent: 'PortableUA/1.0',
    });
    expect(
      db
        .prepare(
          'SELECT auth_username, auth_password, cookie_header FROM feeds WHERE id = ?',
        )
        .get('feed-secrets'),
    ).toEqual({
      auth_username: '',
      auth_password: '',
      cookie_header: '',
    });

    // 7. URL edit that permanently 301-redirects across origins drops sensitive headers (even if submitted for the pre-redirect URL) and requires explicit reauthorization on the redirected origin
    db.prepare(
      `UPDATE feeds
       SET url = 'https://members.example.com/rss',
           auth_username = ?, auth_password = ?, cookie_header = ?, user_agent = ?
       WHERE id = 'feed-secrets'`,
    ).run(
      'alice',
      protectFeedSecret('same-origin-pass'),
      protectFeedSecret('sid=same-origin-cookie'),
      'PortableUA/2.0',
    );
    fetcherMocks.fetchFeed.mockImplementationOnce(async (url, opts) => {
      expect(url).toBe('https://members.example.com/moved-away.xml');
      expect(opts?.authorization).toBeDefined();
      expect(opts?.cookie).toBe('sid=rotated-origin-a-cookie');
      return {
        success: true,
        permanentRedirect: true,
        subscriptionUrl: 'https://cdn-other.example.net/public.xml',
        title: 'Moved Public Feed',
        items: [],
      };
    });

    const redirectedCrossOriginPatch = await PATCH(
      requestEvent(
        'PATCH',
        {
          url: 'https://members.example.com/moved-away.xml',
          auth_username: 'alice',
          auth_password: 'rotated-origin-a-pass',
          cookie_header: 'sid=rotated-origin-a-cookie',
        },
        { id: 'feed-secrets' },
      ),
    );
    expect(redirectedCrossOriginPatch.status).toBe(200);
    const redirectedPatchRaw = await redirectedCrossOriginPatch.text();
    expect(redirectedPatchRaw).not.toContain('same-origin-pass');
    expect(redirectedPatchRaw).not.toContain('rotated-origin-a-pass');
    expect(redirectedPatchRaw).not.toContain('rotated-origin-a-cookie');
    const redirectedPatchBody = JSON.parse(redirectedPatchRaw);
    expect(redirectedPatchBody.feed).toMatchObject({
      url: 'https://cdn-other.example.net/public.xml',
      auth_username: '',
      has_auth_password: false,
      has_cookie_header: false,
      user_agent: 'PortableUA/2.0',
    });
    expect('auth_password' in redirectedPatchBody.feed).toBe(false);
    expect('cookie_header' in redirectedPatchBody.feed).toBe(false);
    expect(
      db
        .prepare(
          'SELECT url, auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE id = ?',
        )
        .get('feed-secrets'),
    ).toEqual({
      url: 'https://cdn-other.example.net/public.xml',
      auth_username: '',
      auth_password: '',
      cookie_header: '',
      user_agent: 'PortableUA/2.0',
    });

    // Explicit reauthorization targeting the new origin stores encrypted credentials and returns masked booleans
    const reauthorizeNewOrigin = await PATCH(
      requestEvent(
        'PATCH',
        {
          auth_username: 'cdn-member',
          auth_password: 'cdn-explicit-password',
          cookie_header: 'cdn_sid=explicit-reauth',
        },
        { id: 'feed-secrets' },
      ),
    );
    expect(reauthorizeNewOrigin.status).toBe(200);
    const reauthRaw = await reauthorizeNewOrigin.text();
    expect(reauthRaw).not.toContain('cdn-explicit-password');
    expect(reauthRaw).not.toContain('explicit-reauth');
    expect(reauthRaw).not.toContain('v1:');
    const reauthBody = JSON.parse(reauthRaw);
    expect(reauthBody.feed).toMatchObject({
      url: 'https://cdn-other.example.net/public.xml',
      auth_username: 'cdn-member',
      has_auth_password: true,
      has_cookie_header: true,
    });
    expect('auth_password' in reauthBody.feed).toBe(false);
    expect('cookie_header' in reauthBody.feed).toBe(false);
  });

  it('allows proxy fallback on PATCH when use_proxy is false on a non-proxied feed, but skips fallback when disabling an enabled proxy', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, use_proxy, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('feed-patch-proxy', 'https://old.example/rss', 'Old', now, now);

    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue('https://proxy.test');
    fetcherMocks.fetchFeed
      .mockResolvedValueOnce({ success: false, items: [], error: '403' })
      .mockResolvedValueOnce({
        success: true,
        subscriptionUrl: 'https://blocked.example/feed.xml',
        title: 'Blocked Feed',
        items: [],
      });

    // UI settings form sends use_proxy: false when proxy was already off (0)
    const fallbackRes = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'blocked.example/feed.xml', use_proxy: false },
        { id: 'feed-patch-proxy' },
      ),
    );
    expect(fallbackRes.status).toBe(200);
    const fallbackData = await fallbackRes.json();
    expect(fallbackData.feed).toMatchObject({
      url: 'https://blocked.example/feed.xml',
      use_proxy: 1,
    });
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(2);

    // Now existing.use_proxy === 1; explicitly sending use_proxy: false must NOT re-enable proxy via fallback
    fetcherMocks.fetchFeed.mockReset();
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: false,
      items: [],
      error: 'Direct fetch blocked',
    });

    const disableProxyRes = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'another-blocked.example/rss.xml', use_proxy: false },
        { id: 'feed-patch-proxy' },
      ),
    );
    expect(disableProxyRes.status).toBe(422);
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);
  });

  it('returns candidates on multi-feed discovery in PATCH /api/feeds/[id] excluding the current feed from alreadySubscribed, then saves the confirmed candidate', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)',
    ).run(
      'feed-editing',
      'https://multi-edit.example/posts.xml',
      'Editing Feed',
      now,
      now,
      'feed-other',
      'https://multi-edit.example/taken.xml',
      'Other Subscribed Feed',
      now,
      now,
    );

    const postsResult = {
      success: true,
      subscriptionUrl: 'https://multi-edit.example/posts.xml',
      title: 'Posts Stream',
      description: 'Main articles',
      format: 'rss' as const,
      items: [],
    };
    const takenResult = {
      success: true,
      subscriptionUrl: 'https://multi-edit.example/taken.xml',
      title: 'Taken Stream',
      description: 'Already subscribed elsewhere',
      format: 'rss' as const,
      items: [],
    };
    const notesResult = {
      success: true,
      subscriptionUrl: 'https://multi-edit.example/notes.atom',
      title: 'Notes Stream',
      description: 'Short updates',
      format: 'atom' as const,
      items: [
        {
          guid: 'note-1',
          url: 'https://multi-edit.example/notes/1',
          title: 'Cached Note 1',
          categories: [],
        },
      ],
    };

    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue('https://proxy.test');
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      ...postsResult,
      discoveredFeeds: [
        {
          url: 'https://multi-edit.example/posts.xml',
          linkTitle: 'Posts Stream',
          format: 'rss',
          useProxy: false,
          autoEnabledProxy: false,
          fetchResult: postsResult,
        },
        {
          url: 'https://multi-edit.example/taken.xml',
          linkTitle: 'Taken Stream',
          format: 'rss',
          useProxy: false,
          autoEnabledProxy: false,
          fetchResult: takenResult,
        },
        {
          url: 'https://multi-edit.example/notes.atom',
          linkTitle: 'Notes Stream',
          format: 'atom',
          useProxy: true,
          autoEnabledProxy: true,
          fetchResult: notesResult,
        },
      ],
    });

    const discoveryRes = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'multi-edit.example', category: 'Updated' },
        { id: 'feed-editing' },
      ),
    );
    expect(discoveryRes.status).toBe(200);
    const discoveryBody = await discoveryRes.json();
    expect(discoveryBody.feed).toBeUndefined();
    expect(discoveryBody.candidates).toEqual([
      {
        url: 'https://multi-edit.example/posts.xml',
        title: 'Posts Stream',
        type: 'rss',
        format: 'rss',
        description: 'Main articles',
        alreadySubscribed: false,
      },
      {
        url: 'https://multi-edit.example/taken.xml',
        title: 'Taken Stream',
        type: 'rss',
        format: 'rss',
        description: 'Already subscribed elsewhere',
        alreadySubscribed: true,
        feedId: 'feed-other',
        enabled: true,
        pollSuspendedReason: null,
      },
      {
        url: 'https://multi-edit.example/notes.atom',
        title: 'Notes Stream',
        type: 'atom',
        format: 'atom',
        description: 'Short updates',
        alreadySubscribed: false,
      },
    ]);

    // DB was not mutated before confirmation
    expect(
      db
        .prepare('SELECT url, category FROM feeds WHERE id = ?')
        .get('feed-editing'),
    ).toEqual({
      url: 'https://multi-edit.example/posts.xml',
      category: '',
    });

    // Confirming the selected candidate reuses #265's parsed-feed cache with zero extra fetchFeed calls and preserves per-candidate proxy fallback
    const confirmRes = await PATCH(
      requestEvent(
        'PATCH',
        {
          url: 'https://multi-edit.example/notes.atom',
          category: 'Updated',
        },
        { id: 'feed-editing' },
      ),
    );
    expect(confirmRes.status).toBe(200);
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);
    const confirmBody = await confirmRes.json();
    expect(confirmBody.feed).toMatchObject({
      url: 'https://multi-edit.example/notes.atom',
      title: 'Notes Stream',
      category: 'Updated',
      use_proxy: 1,
    });
    expect(
      db
        .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
        .pluck()
        .get('feed-editing'),
    ).toBe(1);
  });

  it('recovers from expired preview cache on PATCH candidate confirmation with direct fetch, proxy fallback, stream title protection, and idempotent same-URL confirm', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { clearFeedPreviewCache } =
      await import('#lib/server/feed-preview.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, custom_title, use_proxy, created_at, updated_at) VALUES (?, ?, ?, 0, 0, ?, ?)',
    ).run(
      'feed-stale-patch',
      'https://stale-patch.example/posts.xml',
      'Shared Publication',
      now,
      now,
    );

    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue('https://proxy.test');

    // Simulate confirming the already-current stream URL with no other field edits (idempotent 200)
    const sameUrlConfirm = await PATCH(
      requestEvent(
        'PATCH',
        {
          url: 'https://stale-patch.example/posts.xml',
          discover: false,
          candidateTitle: 'Main Posts',
        },
        { id: 'feed-stale-patch' },
      ),
    );
    expect(sameUrlConfirm.status).toBe(200);
    expect((await sameUrlConfirm.json()).feed).toMatchObject({
      id: 'feed-stale-patch',
      url: 'https://stale-patch.example/posts.xml',
    });

    // Simulate cache expiry before confirming a different candidate stream that requires proxy fallback
    clearFeedPreviewCache();
    const patchFetchCalls: Array<{
      url: string;
      discover?: boolean;
      proxyBaseUrl?: string;
    }> = [];
    fetcherMocks.fetchFeed
      .mockImplementationOnce(async (url, opts) => {
        patchFetchCalls.push({
          url,
          discover: opts?.discover,
          proxyBaseUrl: opts?.proxyBaseUrl,
        });
        return {
          success: false,
          items: [],
          httpStatus: 403,
          error: 'Blocked directly',
        };
      })
      .mockImplementationOnce(async (url, opts) => {
        patchFetchCalls.push({
          url,
          discover: opts?.discover,
          proxyBaseUrl: opts?.proxyBaseUrl,
        });
        return {
          success: true,
          subscriptionUrl: 'https://stale-patch.example/advisories.atom',
          title: 'Shared Publication',
          format: 'atom',
          items: [
            {
              guid: 'adv-1',
              url: 'https://stale-patch.example/advisories/1',
              title: 'Advisory 1',
              categories: [],
            },
          ],
        };
      });

    const stalePatchRes = await PATCH(
      requestEvent(
        'PATCH',
        {
          url: 'https://stale-patch.example/advisories.atom',
          discover: false,
          candidateTitle: 'Security Advisories',
          use_proxy: false,
        },
        { id: 'feed-stale-patch' },
      ),
    );
    expect(stalePatchRes.status).toBe(200);
    const stalePatchBody = await stalePatchRes.json();
    expect(stalePatchBody.feed).toMatchObject({
      id: 'feed-stale-patch',
      url: 'https://stale-patch.example/advisories.atom',
      title: 'Security Advisories',
      custom_title: 1,
      use_proxy: 1,
    });
    expect(patchFetchCalls).toEqual([
      {
        url: 'https://stale-patch.example/advisories.atom',
        discover: false,
        proxyBaseUrl: undefined,
      },
      {
        url: 'https://stale-patch.example/advisories.atom',
        discover: false,
        proxyBaseUrl: 'https://proxy.test',
      },
    ]);
  });

  it('counts in-flight forced refreshes under alreadyActive and reuses active forced jobs across refresh endpoints', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: refreshOne, GET: getRefreshStatus } =
      await import('./[id]/refresh/+server');
    const { POST: refreshAllFeeds } = await import('./refresh/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?), (?, ?, 1, ?, ?)',
    ).run(
      'feed-active-force',
      'https://active-force.example/rss',
      now,
      now,
      'feed-idle-force',
      'https://idle-force.example/rss',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('active-forced-job', 'feed_fetch', 'processing', ?, 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-active-force', force: true }),
      now - 1_000,
      now - 1_000,
    );

    fetcherMocks.fetchFeed.mockResolvedValue({
      success: true,
      items: [],
    });

    const singleRes = await refreshOne(
      requestEvent('POST', { force: true }, { id: 'feed-active-force' }),
    );
    expect(singleRes.status).toBe(202);
    const singleBody = await singleRes.json();
    expect(singleBody.queued).toBe(false);
    expect(singleBody.job.id).toBe('active-forced-job');
    expect(singleBody.job.status).toBe('processing');
    expect(singleBody.health.activeJob.id).toBe('active-forced-job');

    const allRes = await refreshAllFeeds(requestEvent('POST', { force: true }));
    expect(allRes.status).toBe(200);
    const allBody = await allRes.json();
    expect(allBody).toMatchObject({
      success: true,
      queued: 1,
      alreadyActive: 1,
    });

    // Wait for background runDueJobs on feed-idle-force to settle cleanly
    await vi.waitFor(() => {
      const idleJob = db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'feed_fetch' AND json_extract(payload, '$.feedId') = 'feed-idle-force'",
        )
        .get() as { status: string } | undefined;
      expect(idleJob?.status).toBe('completed');
    });

    // GET /api/feeds/[id]/refresh matches health.activeJob even if a newer queued or completed row exists
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('newer-queued-job', 'feed_fetch', 'queued', ?, 0, 4, ?),
              ('newest-completed-job', 'feed_fetch', 'completed', ?, 1, 4, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-active-force', force: true }),
      now,
      JSON.stringify({ feedId: 'feed-active-force', force: true }),
      now + 1_000,
    );

    const statusRes = await getRefreshStatus({
      locals: { sessionId: 'session-1' },
      params: { id: 'feed-active-force' },
      url: new URL('http://localhost/api/feeds/feed-active-force/refresh'),
    } as never);
    expect(statusRes.status).toBe(200);
    const statusBody = await statusRes.json();
    expect(statusBody.job.id).toBe('active-forced-job');
    expect(statusBody.health.activeJob.id).toBe('active-forced-job');

    // Explicit ?jobId= lookup still returns the requested job and 404s on unknown IDs
    const byIdRes = await getRefreshStatus({
      locals: { sessionId: 'session-1' },
      params: { id: 'feed-active-force' },
      url: new URL(
        'http://localhost/api/feeds/feed-active-force/refresh?jobId=newer-queued-job',
      ),
    } as never);
    expect(byIdRes.status).toBe(200);
    expect((await byIdRes.json()).job.id).toBe('newer-queued-job');

    const missingIdRes = await getRefreshStatus({
      locals: { sessionId: 'session-1' },
      params: { id: 'feed-active-force' },
      url: new URL(
        'http://localhost/api/feeds/feed-active-force/refresh?jobId=missing-job',
      ),
    } as never);
    expect(missingIdRes.status).toBe(404);
  });

  it('supersedes active forced fetches on URL and use_proxy edits and runs follow-up with updated use_proxy', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const { GET: getRefreshStatus } = await import('./[id]/refresh/+server');
    const { enqueueFeedFetch, getJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();

    // 1. URL edit during an active forced fetch queues a supersedeProcessing successor
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-patch-forced-url',
      'https://old-forced.example/rss',
      'Old Forced',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, started_at, created_at)
       VALUES ('forced-url-inflight', 'feed_fetch', 'processing', ?, 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-patch-forced-url', force: true }),
      now,
      now,
    );

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://new-forced.example/rss',
      title: 'New Forced',
      items: [],
    });

    const urlPatchRes = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'https://new-forced.example/rss' },
        { id: 'feed-patch-forced-url' },
      ),
    );
    expect(urlPatchRes.status).toBe(200);

    const urlQueued = db
      .prepare(
        "SELECT id, payload FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'feed-patch-forced-url'",
      )
      .all() as Array<{ id: string; payload: string }>;
    expect(urlQueued).toHaveLength(1);
    expect(JSON.parse(urlQueued[0].payload)).toMatchObject({
      feedId: 'feed-patch-forced-url',
      force: true,
      supersedeProcessing: true,
    });

    // 2. use_proxy edit during an active forced fetch supersedes the active job and runs follow-up with updated use_proxy
    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue(
      'https://proxy.example',
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, use_proxy, created_at, updated_at) VALUES (?, ?, ?, 1, 0, ?, ?)',
    ).run(
      'feed-patch-proxy',
      'https://proxy-toggle.example/rss',
      'Proxy Toggle',
      now,
      now,
    );

    let releaseProxyFetch!: () => void;
    const proxyGate = new Promise<void>((resolve) => {
      releaseProxyFetch = resolve;
    });
    const observedProxies: Array<string | undefined> = [];
    fetcherMocks.fetchFeed
      .mockImplementationOnce(async (_url, opts) => {
        observedProxies.push(opts?.proxyBaseUrl);
        await proxyGate;
        return {
          success: false,
          items: [],
          httpStatus: 503,
          error: 'Direct fetch blocked',
        };
      })
      .mockImplementationOnce(async (url, opts) => {
        observedProxies.push(opts?.proxyBaseUrl);
        return {
          success: true,
          httpStatus: 200,
          subscriptionUrl: url,
          items: [],
        };
      })
      .mockImplementationOnce(async (url, opts) => {
        observedProxies.push(opts?.proxyBaseUrl);
        return {
          success: true,
          httpStatus: 200,
          subscriptionUrl: url,
          items: [],
        };
      });

    const activeForced = enqueueFeedFetch('feed-patch-proxy', {
      force: true,
      now,
    });
    const initialRun = runDueJobs({ now, maxJobs: 1 });
    await vi.waitFor(() => expect(observedProxies).toEqual([undefined]));

    const proxyPatchRes = await PATCH(
      requestEvent('PATCH', { use_proxy: true }, { id: 'feed-patch-proxy' }),
    );
    expect(proxyPatchRes.status).toBe(200);

    // Superseding follow-up job is queued while the stale forced fetch is processing
    const proxyQueued = db
      .prepare(
        "SELECT id, payload FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'feed-patch-proxy'",
      )
      .all() as Array<{ id: string; payload: string }>;
    expect(proxyQueued).toHaveLength(1);
    expect(JSON.parse(proxyQueued[0].payload)).toMatchObject({
      feedId: 'feed-patch-proxy',
      force: true,
      supersedeProcessing: true,
    });

    releaseProxyFetch();
    await initialRun;

    expect(getJob(activeForced.id)).toMatchObject({
      status: 'completed',
    });

    // GET /api/feeds/[id]/refresh reports the superseding follow-up job
    const refreshCheck = await getRefreshStatus({
      locals: { sessionId: 'session-1' },
      params: { id: 'feed-patch-proxy' },
      url: new URL('http://localhost/api/feeds/feed-patch-proxy/refresh'),
    } as never);
    const refreshCheckBody = await refreshCheck.json();
    expect(refreshCheckBody.job.id).toBe(proxyQueued[0].id);
    expect(refreshCheckBody.health.activeJob.id).toBe(proxyQueued[0].id);

    // Follow-up runs immediately and reads updated use_proxy = 1
    await runDueJobs({
      now: Date.now(),
      maxJobs: 1,
    });
    expect(observedProxies).toEqual([
      undefined,
      'https://proxy.example',
      'https://proxy.example',
    ]);
    expect(getJob(proxyQueued[0].id)?.status).toBe('completed');
  });

  it('merges failed unforced poll 429 Retry-After onto POST /api/feeds/[id]/refresh successor and returns matching GET status', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: refreshOne, GET: getRefreshStatus } =
      await import('./[id]/refresh/+server');
    const { enqueueFeedFetch, getJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();
    const retryAt = now + 600_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, error_count, created_at, updated_at) VALUES (?, ?, ?, 1, 0, ?, ?)',
    ).run('feed-api-429', 'https://api429.example/rss', 'API 429', now, now);

    let releasePoll!: () => void;
    const pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    fetcherMocks.fetchFeed.mockImplementationOnce(async () => {
      await pollGate;
      return {
        success: false,
        items: [],
        httpStatus: 429,
        error: 'HTTP 429 Too Many Requests',
        retryAt,
      };
    });

    const bgPoll = enqueueFeedFetch('feed-api-429', { now });
    const workerRun = runDueJobs({ now, maxJobs: 2 });
    await vi.waitFor(() =>
      expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1),
    );

    const postRes = await refreshOne(
      requestEvent('POST', { force: true }, { id: 'feed-api-429' }),
    );
    expect(postRes.status).toBe(202);
    const postBody = await postRes.json();
    expect(postBody.queued).toBe(true);
    const successorId = postBody.job.id as string;
    expect(successorId).not.toBe(bgPoll.id);

    releasePoll();
    await workerRun;

    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);
    expect(getJob(bgPoll.id)?.status).toBe('completed');

    // Client syncFeed polling ?jobId=<successorId> observes the merged Retry-After schedule
    const polledById = await getRefreshStatus({
      locals: { sessionId: 'session-1' },
      params: { id: 'feed-api-429' },
      url: new URL(
        `http://localhost/api/feeds/feed-api-429/refresh?jobId=${encodeURIComponent(successorId)}`,
      ),
    } as never);
    expect(polledById.status).toBe(200);
    const polledByIdBody = await polledById.json();
    expect(polledByIdBody.job).toMatchObject({
      id: successorId,
      status: 'queued',
      attempts: 1,
      scheduledAt: retryAt,
      result: { retryAt },
    });

    // Unparameterized GET /api/feeds/[id]/refresh matches health.activeJob
    const defaultGet = await getRefreshStatus({
      locals: { sessionId: 'session-1' },
      params: { id: 'feed-api-429' },
      url: new URL('http://localhost/api/feeds/feed-api-429/refresh'),
    } as never);
    expect(defaultGet.status).toBe(200);
    const defaultGetBody = await defaultGet.json();
    expect(defaultGetBody.job.id).toBe(successorId);
    expect(defaultGetBody.health.activeJob).toMatchObject({
      id: successorId,
      status: 'queued',
      attempts: 1,
      scheduledAt: retryAt,
    });
  });

  it('retires Retry-After-locked queued feed_fetch jobs on use_proxy change while preserving publisher Retry-After and waking ordinary backoff on batch enable', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const { POST: batchPost } = await import('./batch/+server');
    const db = getDb();
    const now = Date.now();
    const lockedUntil = now + 24 * 60 * 60 * 1000;

    db.prepare(
      "INSERT INTO feeds (id, url, enabled, use_proxy, error_count, last_error, last_fetch_status, created_at, updated_at) VALUES (?, ?, 1, 0, 1, 'HTTP error 429', 'error', ?, ?), (?, ?, 0, 0, 1, 'HTTP error 429', 'error', ?, ?), (?, ?, 0, 0, 2, 'HTTP error 503', 'error', ?, ?)",
    ).run(
      'feed-proxy-unlock',
      'https://proxy-unlock.example/rss',
      now,
      now,
      'feed-batch-preserve-429',
      'https://batch-preserve-429.example/rss',
      now,
      now,
      'feed-batch-wake-backoff',
      'https://batch-wake-backoff.example/rss',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('locked-proxy-job', 'feed_fetch', 'queued', ?, ?, 'HTTP error 429', 1, 4, ?, ?),
              ('locked-batch-job', 'feed_fetch', 'queued', ?, ?, 'HTTP error 429', 2, 4, ?, ?),
              ('backoff-batch-job', 'feed_fetch', 'queued', ?, '{}', 'HTTP error 503', 2, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-proxy-unlock' }),
      JSON.stringify({ retryAt: lockedUntil }),
      lockedUntil,
      now,
      JSON.stringify({ feedId: 'feed-batch-preserve-429' }),
      JSON.stringify({ retryAt: lockedUntil }),
      lockedUntil,
      now,
      JSON.stringify({ feedId: 'feed-batch-wake-backoff' }),
      now + 300_000,
      now,
    );

    const patchRes = await PATCH(
      requestEvent('PATCH', { use_proxy: true }, { id: 'feed-proxy-unlock' }),
    );
    expect(patchRes.status).toBe(200);

    const oldProxyJob = db
      .prepare('SELECT status, scheduled_at FROM jobs WHERE id = ?')
      .get('locked-proxy-job') as {
      status: string;
      scheduled_at: number | null;
    };
    expect(oldProxyJob).toEqual({ status: 'completed', scheduled_at: null });

    const newProxyJob = db
      .prepare(
        "SELECT id, attempts, scheduled_at FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'feed-proxy-unlock'",
      )
      .get() as { id: string; attempts: number; scheduled_at: number };
    expect(newProxyJob.id).not.toBe('locked-proxy-job');
    expect(newProxyJob.attempts).toBe(0);
    expect(newProxyJob.scheduled_at).toBeLessThanOrEqual(Date.now());

    const batchRes = await batchPost(
      requestEvent('POST', {
        feedIds: ['feed-batch-preserve-429', 'feed-batch-wake-backoff'],
        action: 'enable',
      }),
    );
    expect(batchRes.status).toBe(200);

    const preserved429Job = db
      .prepare('SELECT status, attempts, scheduled_at FROM jobs WHERE id = ?')
      .get('locked-batch-job') as {
      status: string;
      attempts: number;
      scheduled_at: number;
    };
    expect(preserved429Job).toEqual({
      status: 'queued',
      attempts: 0,
      scheduled_at: lockedUntil,
    });

    const wokenBackoffJob = db
      .prepare('SELECT status, attempts, scheduled_at FROM jobs WHERE id = ?')
      .get('backoff-batch-job') as {
      status: string;
      attempts: number;
      scheduled_at: number;
    };
    expect(wokenBackoffJob.status).toBe('queued');
    expect(wokenBackoffJob.attempts).toBe(0);
    expect(wokenBackoffJob.scheduled_at).toBeLessThanOrEqual(Date.now());
  });

  it('blocks paused manual refresh, skips article commits and clears conditional headers on paused URL edits, and blocks paused live article ID fetches while keeping archive pagination', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const { POST: refreshOne } = await import('./[id]/refresh/+server');
    const { GET: getArticles } = await import('../articles/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, etag, last_modified_header, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)',
    ).run(
      'feed-paused-lifecycle',
      'https://paused-old.example/rss',
      'Old Paused Feed',
      '"old-etag"',
      'Mon, 01 Jan 2026 00:00:00 GMT',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'archived-art-1',
      'feed-paused-lifecycle',
      'https://paused-old.example/1',
      'Historical Archived Post',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('paused-queued-fetch', 'feed_fetch', 'queued', ?, 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-paused-lifecycle' }),
      now + 30_000,
      now,
    );

    // Pause feed -> deletes queued feed_fetch row
    const pauseRes = await PATCH(
      requestEvent(
        'PATCH',
        { enabled: false },
        { id: 'feed-paused-lifecycle' },
      ),
    );
    expect(pauseRes.status).toBe(200);
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'paused-queued-fetch'").get(),
    ).toBeUndefined();

    // Refreshing paused feed returns 409, queues 0 jobs, calls fetchFeed 0 times
    const refreshRes = await refreshOne(
      requestEvent('POST', { force: true }, { id: 'feed-paused-lifecycle' }),
    );
    expect(refreshRes.status).toBe(409);
    expect(await refreshRes.json()).toMatchObject({
      queued: false,
      skipped: true,
      reason: 'feed_disabled',
      job: null,
    });
    expect(fetcherMocks.fetchFeed).not.toHaveBeenCalled();
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND json_extract(payload, '$.feedId') = 'feed-paused-lifecycle'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // Editing URL on paused feed updates metadata, clears etag/last_modified_header, and inserts 0 new articles
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://paused-new.example/feed.xml',
      title: 'Updated Paused Title',
      description: 'Updated Paused Desc',
      link: 'https://paused-new.example',
      etag: '"new-etag"',
      lastModified: 'Tue, 02 Jan 2026 00:00:00 GMT',
      items: [
        {
          guid: 'live-leak-1',
          url: 'https://paused-new.example/leak',
          title: 'Should Not Insert While Paused',
          categories: [],
        },
      ],
    });

    const editPausedUrl = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'https://paused-new.example/feed.xml' },
        { id: 'feed-paused-lifecycle' },
      ),
    );
    expect(editPausedUrl.status).toBe(200);
    const editedFeed = (await editPausedUrl.json()).feed;
    expect(editedFeed).toMatchObject({
      url: 'https://paused-new.example/feed.xml',
      title: 'Updated Paused Title',
      description: 'Updated Paused Desc',
      enabled: 0,
      etag: null,
      last_modified_header: null,
    });
    expect(
      db
        .prepare('SELECT id FROM articles WHERE feed_id = ?')
        .pluck()
        .all('feed-paused-lifecycle'),
    ).toEqual(['archived-art-1']);

    // Live SSE ID lookup (isArticleIdRequest) requires f.enabled = 1 -> returns []
    const liveIdRes = await getArticles({
      locals: { sessionId: 'session-1' },
      url: new URL(
        'http://localhost/api/articles?feedId=feed-paused-lifecycle&id=archived-art-1',
      ),
    } as never);
    expect((await liveIdRes.json()).articles).toEqual([]);

    // Historical archive pagination (without id) still returns archived articles for paused feed
    const archiveRes = await getArticles({
      locals: { sessionId: 'session-1' },
      url: new URL(
        'http://localhost/api/articles?feedId=feed-paused-lifecycle',
      ),
    } as never);
    expect((await archiveRes.json()).articles).toMatchObject([
      { id: 'archived-art-1', title: 'Historical Archived Post' },
    ]);
  });

  it('requires explicit reauthorization after a cross-origin permanent redirect while preserving masked settings and excluding secrets from OPML export', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { GET: listFeeds } = await import('./+server');
    const { GET: getFeed, PATCH } = await import('./[id]/+server');
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const { exportOpml } = await import('#lib/server/opml.ts');
    const { buildBasicAuthorizationHeader, protectFeedSecret } =
      await import('#lib/server/feed-auth.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, auth_username, auth_password, cookie_header, user_agent, created_at, updated_at
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'feed-reauth-redirect',
      'https://old-members.example.com/private.xml',
      'Members Dispatch',
      'member-old',
      protectFeedSecret('old-secret-password'),
      protectFeedSecret('sid=old-secret-cookie'),
      'MembersReader/1.0',
      now,
      now,
    );

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: false,
      items: [],
      httpStatus: 401,
      permanentRedirect: true,
      subscriptionUrl: 'https://new-members.example.org/private.xml',
      error: 'HTTP error 401',
    });

    const suspended = await ingestFeed({ feedId: 'feed-reauth-redirect' });
    expect(suspended).toMatchObject({
      success: false,
      permanentFailure: true,
      error:
        'Feed permanently redirects to a new origin (https://new-members.example.org/private.xml); update the URL and re-enter credentials in Feed Settings to authorize forwarding.',
    });

    // Masked settings remain intact on both GET /api/feeds/[id] and GET /api/feeds
    const singleGetRes = await getFeed(
      requestEvent('GET', undefined, { id: 'feed-reauth-redirect' }),
    );
    expect(singleGetRes.status).toBe(200);
    const singleGetBody = await singleGetRes.json();
    expect(singleGetBody.feed).toMatchObject({
      id: 'feed-reauth-redirect',
      url: 'https://old-members.example.com/private.xml',
      auth_username: 'member-old',
      has_auth_password: true,
      has_cookie_header: true,
      user_agent: 'MembersReader/1.0',
      poll_suspended_reason: 'auth_redirect',
      last_http_status: 401,
    });
    expect(singleGetBody.feed.auth_password).toBeUndefined();
    expect(singleGetBody.feed.cookie_header).toBeUndefined();

    const listRes = await listFeeds(requestEvent('GET'));
    const listBody = await listRes.json();
    const listedFeed = listBody.feeds.find(
      (f: { id: string }) => f.id === 'feed-reauth-redirect',
    );
    expect(listedFeed).toMatchObject({
      has_auth_password: true,
      has_cookie_header: true,
    });
    expect(listedFeed.auth_password).toBeUndefined();
    expect(listedFeed.cookie_header).toBeUndefined();

    // OPML export includes non-secret username and suspension reason while excluding all passwords and cookies
    const opmlXml = exportOpml();
    expect(opmlXml).toContain(
      'xmlUrl="https://old-members.example.com/private.xml"',
    );
    expect(opmlXml).toContain('fmmUserAgent="MembersReader/1.0"');
    expect(opmlXml).toContain('fmmAuthUsername="member-old"');
    expect(opmlXml).toContain('fmmSuspendedReason="auth_redirect"');
    expect(opmlXml).not.toContain('old-secret-password');
    expect(opmlXml).not.toContain('old-secret-cookie');
    expect(opmlXml).not.toContain('CURLOPT_COOKIE');
    expect(opmlXml).not.toContain('v1:');

    // Updating URL to the new origin WITHOUT re-entering credentials never forwards old-origin secrets
    const seenPatchOpts: Array<Record<string, unknown>> = [];
    fetcherMocks.fetchFeed.mockImplementationOnce(async (_url, opts) => {
      seenPatchOpts.push((opts ?? {}) as Record<string, unknown>);
      return {
        success: false,
        items: [],
        httpStatus: 401,
        error: 'HTTP error 401',
      };
    });
    const unauthPatchRes = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'https://new-members.example.org/private.xml' },
        { id: 'feed-reauth-redirect' },
      ),
    );
    expect(unauthPatchRes.status).toBe(422);
    expect(seenPatchOpts[0]?.authorization).toBeUndefined();
    expect(seenPatchOpts[0]?.cookie).toBeUndefined();

    // Explicitly re-entering credentials for the new origin authorizes forwarding, clears suspension, and preserves masked settings
    seenPatchOpts.length = 0;
    fetcherMocks.fetchFeed.mockImplementationOnce(async (_url, opts) => {
      seenPatchOpts.push((opts ?? {}) as Record<string, unknown>);
      return {
        success: true,
        subscriptionUrl: 'https://new-members.example.org/private.xml',
        title: 'Members Dispatch v2',
        items: [],
      };
    });
    const reauthPatchRes = await PATCH(
      requestEvent(
        'PATCH',
        {
          url: 'https://new-members.example.org/private.xml',
          auth_username: 'member-new',
          auth_password: 'new-secret-password',
          cookie_header: 'sid=new-secret-cookie',
        },
        { id: 'feed-reauth-redirect' },
      ),
    );
    expect(reauthPatchRes.status).toBe(200);
    expect(seenPatchOpts[0]).toMatchObject({
      authorization: buildBasicAuthorizationHeader(
        'member-new',
        'new-secret-password',
      ),
      cookie: 'sid=new-secret-cookie',
      userAgent: 'MembersReader/1.0',
    });

    const reauthBody = await reauthPatchRes.json();
    expect(reauthBody.feed).toMatchObject({
      url: 'https://new-members.example.org/private.xml',
      auth_username: 'member-new',
      has_auth_password: true,
      has_cookie_header: true,
      poll_suspended_reason: null,
      last_http_status: null,
      redirected_from_url: 'https://old-members.example.com/private.xml',
    });
    expect(reauthBody.feed.auth_password).toBeUndefined();
    expect(reauthBody.feed.cookie_header).toBeUndefined();
  });

  it('queues crawls only for unread visible stubs on PATCH /api/feeds/[id], preserves ETag/Last-Modified, and ignores tombstones from older extraction settings', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, use_proxy, fetch_full_text, css_selector,
        etag, last_modified_header, last_fetch_status, created_at, updated_at
      ) VALUES (?, ?, ?, 1, 0, 0, '', '"etag-keep-1"', 'Wed, 28 Nov 2026 10:00:00 GMT', 'success', ?, ?)`,
    ).run(
      'feed-backfill-stubs',
      'https://stubs.example/rss',
      'Stubs Feed',
      now,
      now,
    );

    const longTeaser = 'Long summary teaser text '.repeat(25);
    const insertArticle = db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, body_origin,
        read, saved, hidden, rejected, thumbs_down, cleared_at,
        fetched_at, created_at, updated_at
      ) VALUES (?, 'feed-backfill-stubs', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertArticle.run(
      'stub-unread-empty',
      'https://stubs.example/1',
      'Unread Empty Stub',
      '',
      '',
      'empty',
      0,
      0,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArticle.run(
      'stub-unread-long-teaser',
      'https://stubs.example/2',
      'Unread >500 Teaser',
      longTeaser.slice(0, 500),
      `<p>${longTeaser}</p>`,
      'summary',
      0,
      0,
      0,
      0,
      0,
      null,
      now - 1,
      now - 1,
      now - 1,
    );
    insertArticle.run(
      'art-unread-full',
      'https://stubs.example/3',
      'Unread Full Body',
      'Short summary',
      '<p>Full inline content:encoded body.</p>',
      'full',
      0,
      0,
      0,
      0,
      0,
      null,
      now - 2,
      now - 2,
      now - 2,
    );
    insertArticle.run(
      'stub-read',
      'https://stubs.example/4',
      'Read Stub',
      'Teaser',
      '<p>Teaser</p>',
      'summary',
      1,
      0,
      0,
      0,
      0,
      null,
      now - 3,
      now - 3,
      now - 3,
    );
    insertArticle.run(
      'stub-hidden',
      'https://stubs.example/5',
      'Hidden Stub',
      'Teaser',
      '<p>Teaser</p>',
      'summary',
      0,
      0,
      1,
      0,
      0,
      null,
      now - 4,
      now - 4,
      now - 4,
    );
    insertArticle.run(
      'stub-rejected',
      'https://stubs.example/6',
      'Rejected Stub',
      'Teaser',
      '<p>Teaser</p>',
      'summary',
      0,
      0,
      0,
      1,
      0,
      null,
      now - 5,
      now - 5,
      now - 5,
    );
    insertArticle.run(
      'stub-downvoted',
      'https://stubs.example/7',
      'Downvoted Stub',
      'Teaser',
      '<p>Teaser</p>',
      'summary',
      0,
      0,
      0,
      0,
      1,
      null,
      now - 6,
      now - 6,
      now - 6,
    );
    insertArticle.run(
      'stub-cleared',
      'https://stubs.example/8',
      'Cleared Stub',
      'Teaser',
      '<p>Teaser</p>',
      'summary',
      0,
      0,
      0,
      0,
      0,
      now - 10,
      now - 7,
      now - 7,
      now - 7,
    );
    insertArticle.run(
      'art-saved-body',
      'https://stubs.example/9',
      'Saved Body Article',
      'Teaser',
      '<p>User saved existing article body that must not be overwritten.</p>',
      'full',
      0,
      1,
      0,
      0,
      0,
      null,
      now - 8,
      now - 8,
      now - 8,
    );

    pollerMocks.wakePoller.mockClear();
    const enableRes = await PATCH(
      requestEvent(
        'PATCH',
        { fetch_full_text: true },
        { id: 'feed-backfill-stubs' },
      ),
    );
    expect(enableRes.status).toBe(200);
    expect(pollerMocks.wakePoller).toHaveBeenCalled();

    // ETag and Last-Modified remain intact on the feed row and are sent on conditional poll
    const headersRow = db
      .prepare('SELECT etag, last_modified_header FROM feeds WHERE id = ?')
      .get('feed-backfill-stubs');
    expect(headersRow).toEqual({
      etag: '"etag-keep-1"',
      last_modified_header: 'Wed, 28 Nov 2026 10:00:00 GMT',
    });

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      items: [],
      notModified: true,
      httpStatus: 304,
    });
    await ingestFeed({ feedId: 'feed-backfill-stubs' });
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledWith(
      'https://stubs.example/rss',
      expect.objectContaining({
        etag: '"etag-keep-1"',
        lastModified: 'Wed, 28 Nov 2026 10:00:00 GMT',
      }),
    );

    const queuedIds = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId') AS article_id
         FROM jobs
         WHERE type = 'article_crawl' AND status = 'queued'
         ORDER BY article_id ASC`,
      )
      .all() as Array<{ article_id: string }>;
    expect(queuedIds.map((r) => r.article_id)).toEqual([
      'stub-unread-empty',
      'stub-unread-long-teaser',
    ]);

    // Simulate both crawls settling without upgrade (one failed, one unchanged) under cssSelector='' / useProxy=false
    db.prepare(
      `UPDATE jobs
       SET status = CASE
             WHEN json_extract(payload, '$.articleId') = 'stub-unread-empty' THEN 'failed'
             ELSE 'completed'
           END,
           result = '{"upgraded":false,"status":"unchanged"}',
           completed_at = ?
       WHERE type = 'article_crawl'`,
    ).run(now + 100);

    // Updating css_selector invalidates older crawl tombstones and also includes full-body items
    const selectorRes = await PATCH(
      requestEvent(
        'PATCH',
        { css_selector: 'article.story-body' },
        { id: 'feed-backfill-stubs' },
      ),
    );
    expect(selectorRes.status).toBe(200);

    const requeuedBySelector = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId') AS article_id,
                json_extract(payload, '$.cssSelector') AS css_selector,
                json_extract(payload, '$.useProxy') AS use_proxy
         FROM jobs
         WHERE type = 'article_crawl' AND status = 'queued'
         ORDER BY article_id ASC`,
      )
      .all();
    expect(requeuedBySelector).toEqual([
      {
        article_id: 'art-unread-full',
        css_selector: 'article.story-body',
        use_proxy: 0,
      },
      {
        article_id: 'stub-unread-empty',
        css_selector: 'article.story-body',
        use_proxy: 0,
      },
      {
        article_id: 'stub-unread-long-teaser',
        css_selector: 'article.story-body',
        use_proxy: 0,
      },
    ]);

    // Settle again as failed under cssSelector='article.story-body', useProxy=false, then toggle use_proxy=true
    db.prepare(
      `UPDATE jobs
       SET status = 'failed', completed_at = ?
       WHERE type = 'article_crawl' AND status = 'queued'`,
    ).run(now + 200);

    const proxyRes = await PATCH(
      requestEvent('PATCH', { use_proxy: true }, { id: 'feed-backfill-stubs' }),
    );
    expect(proxyRes.status).toBe(200);

    const requeuedByProxy = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId') AS article_id,
                json_extract(payload, '$.cssSelector') AS css_selector,
                json_extract(payload, '$.useProxy') AS use_proxy
         FROM jobs
         WHERE type = 'article_crawl' AND status = 'queued'
         ORDER BY article_id ASC`,
      )
      .all();
    expect(requeuedByProxy).toEqual([
      {
        article_id: 'art-unread-full',
        css_selector: 'article.story-body',
        use_proxy: 1,
      },
      {
        article_id: 'stub-unread-empty',
        css_selector: 'article.story-body',
        use_proxy: 1,
      },
      {
        article_id: 'stub-unread-long-teaser',
        css_selector: 'article.story-body',
        use_proxy: 1,
      },
    ]);

    // Pausing and resuming without selector skips full/crawled provenance, while resuming with a new selector re-crawls under the new settings
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at)
       VALUES ('feed-resume-origin', 'https://resume-origin.example/rss', 'Resume Origin', 0, 1, '', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, fetched_at, created_at, updated_at)
       VALUES
         ('resume-stub', 'feed-resume-origin', 'https://resume-origin.example/1', 'Resume Stub', 'Teaser', '<p>Teaser</p>', 'summary', 0, ?, ?, ?),
         ('resume-full', 'feed-resume-origin', 'https://resume-origin.example/2', 'Resume Full', 'Short', '<p>Full inline body</p>', 'full', 0, ?, ?, ?),
         ('resume-crawled', 'feed-resume-origin', 'https://resume-origin.example/3', 'Resume Crawled', 'Short', '<p>Already crawled body</p>', 'crawled', 0, ?, ?, ?)`,
    ).run(now, now, now, now - 1, now - 1, now - 1, now - 2, now - 2, now - 2);

    const resumeNoSelector = await PATCH(
      requestEvent('PATCH', { enabled: true }, { id: 'feed-resume-origin' }),
    );
    expect(resumeNoSelector.status).toBe(200);
    expect(
      db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') AS article_id
           FROM jobs
           WHERE type = 'article_crawl' AND status = 'queued'
             AND json_extract(payload, '$.feedId') = 'feed-resume-origin'`,
        )
        .all(),
    ).toEqual([{ article_id: 'resume-stub' }]);

    await PATCH(
      requestEvent('PATCH', { enabled: false }, { id: 'feed-resume-origin' }),
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, saved, fetched_at, created_at, updated_at)
       VALUES ('resume-crawled-saved', 'feed-resume-origin', 'https://resume-origin.example/4', 'Crawled Saved', 'Teaser', '<p>Saved crawled body</p>', 'crawled', 0, 1, ?, ?, ?)`,
    ).run(now, now, now);
    const resumeWithSelector = await PATCH(
      requestEvent(
        'PATCH',
        { enabled: true, css_selector: 'main.article-content' },
        { id: 'feed-resume-origin' },
      ),
    );
    expect(resumeWithSelector.status).toBe(200);
    expect(
      db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') AS article_id,
                  json_extract(payload, '$.cssSelector') AS css_selector
           FROM jobs
           WHERE type = 'article_crawl' AND status = 'queued'
             AND json_extract(payload, '$.feedId') = 'feed-resume-origin'
           ORDER BY article_id ASC`,
        )
        .all(),
    ).toEqual([
      {
        article_id: 'resume-crawled',
        css_selector: 'main.article-content',
      },
      { article_id: 'resume-full', css_selector: 'main.article-content' },
      { article_id: 'resume-stub', css_selector: 'main.article-content' },
    ]);
  });

  it('requeues retryable failed crawls via per-feed refresh { retryCrawls: true } (#170) and global /api/feeds/crawl-retry (#215)', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: refreshPost } = await import('./[id]/refresh/+server');
    const { POST: globalRetryPost } = await import('./crawl-retry/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES
         ('feed-retry-ctrl-1', 'https://retry1.example/rss', 'Retry Feed 1', 1, 1, ?, ?),
         ('feed-retry-ctrl-2', 'https://retry2.example/rss', 'Retry Feed 2', 1, 1, ?, ?)`,
    ).run(now, now, now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, fetched_at, created_at, updated_at)
       VALUES
         ('art-r1-transient', 'feed-retry-ctrl-1', 'https://retry1.example/1', 'Transient 1', 'Teaser', '<p>Teaser</p>', 'summary', 0, ?, ?, ?),
         ('art-r1-perm', 'feed-retry-ctrl-1', 'https://retry1.example/2', 'Perm 404', 'Teaser', '<p>Teaser</p>', 'summary', 0, ?, ?, ?),
         ('art-r2-transient', 'feed-retry-ctrl-2', 'https://retry2.example/1', 'Transient 2', 'Teaser', '<p>Teaser</p>', 'summary', 0, ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now, now);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES
         ('j-r1-trans', 'article_crawl', 'failed', ?, '{"retryable":true,"httpStatus":503}', 'HTTP 503', 3, 3, ?, ?),
         ('j-r1-perm', 'article_crawl', 'failed', ?, '{"retryable":false,"httpStatus":404}', 'HTTP 404', 1, 3, ?, ?),
         ('j-r2-trans', 'article_crawl', 'failed', ?, '{"retryable":true,"httpStatus":429}', 'HTTP 429', 3, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-r1-transient',
        feedId: 'feed-retry-ctrl-1',
      }),
      now,
      now,
      JSON.stringify({
        articleId: 'art-r1-perm',
        feedId: 'feed-retry-ctrl-1',
      }),
      now,
      now,
      JSON.stringify({
        articleId: 'art-r2-transient',
        feedId: 'feed-retry-ctrl-2',
      }),
      now,
      now,
    );

    // Per-feed { retryCrawls: true } requeues failed crawls for feed-retry-ctrl-1 (including manual force retry) without polling the RSS URL
    const perFeedRes = await refreshPost(
      requestEvent(
        'POST',
        { retryCrawls: true },
        { id: 'feed-retry-ctrl-1' },
      ) as never,
    );
    expect(perFeedRes.status).toBe(202);
    const perFeedBody = (await perFeedRes.json()) as {
      queued: boolean;
      retriedCrawls: number;
    };
    expect(perFeedBody.queued).toBe(true);
    expect(perFeedBody.retriedCrawls).toBeGreaterThanOrEqual(1);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Global /api/feeds/crawl-retry validates auth & payload, scopes feedId/limit, and skips disabled feeds & SSRF blocks
    const unauthRes = await globalRetryPost(
      requestEvent('POST', {}, { sessionId: '' }) as never,
    );
    expect(unauthRes.status).toBe(401);

    const invalidLimitRes = await globalRetryPost(
      requestEvent('POST', { limit: 0 }) as never,
    );
    expect(invalidLimitRes.status).toBe(400);

    const invalidFeedIdRes = await globalRetryPost(
      requestEvent('POST', { feedId: '   ' }) as never,
    );
    expect(invalidFeedIdRes.status).toBe(400);

    const malformedJsonRes = await globalRetryPost(
      requestEvent('POST', '{bad-json') as never,
    );
    expect(malformedJsonRes.status).toBe(400);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-retry-disabled', 'https://disabled.example/rss', 'Disabled Feed', 0, 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, fetched_at, created_at, updated_at)
       VALUES
         ('art-r-disabled', 'feed-retry-disabled', 'https://disabled.example/1', 'Disabled Fail', 'Teaser', '<p>Teaser</p>', 'summary', 0, ?, ?, ?),
         ('art-r2-ssrf', 'feed-retry-ctrl-2', 'http://127.0.0.1/admin', 'SSRF Blocked', 'Teaser', '<p>Teaser</p>', 'summary', 0, ?, ?, ?)`,
    ).run(now, now, now, now, now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES
         ('j-r-disabled', 'article_crawl', 'failed', ?, '{"retryable":true,"httpStatus":503}', 'HTTP 503', 3, 3, ?, ?),
         ('j-r2-ssrf', 'article_crawl', 'failed', ?, '{"retryable":false,"ssrfBlocked":true}', 'Blocked private address', 1, 1, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-r-disabled',
        feedId: 'feed-retry-disabled',
      }),
      now,
      now,
      JSON.stringify({
        articleId: 'art-r2-ssrf',
        feedId: 'feed-retry-ctrl-2',
      }),
      now,
      now,
    );

    db.prepare(
      `UPDATE jobs
       SET status = 'failed',
           result = '{"retryable":false,"httpStatus":404}',
           completed_at = ?
       WHERE id = 'j-r1-perm'`,
    ).run(now);

    const scopedRes = await globalRetryPost(
      requestEvent('POST', { feedId: 'feed-retry-ctrl-1', limit: 1 }) as never,
    );
    expect(scopedRes.status).toBe(200);
    expect(await scopedRes.json()).toMatchObject({
      success: true,
      queued: 1,
      retried: 1,
      limit: 1,
    });

    const globalRes = await globalRetryPost(requestEvent('POST', {}) as never);
    expect(globalRes.status).toBe(200);
    const globalBody = (await globalRes.json()) as {
      success: boolean;
      queued: number;
      retried: number;
    };
    expect(globalBody).toMatchObject({
      success: true,
      queued: expect.any(Number),
      retried: expect.any(Number),
    });
    expect(globalBody.queued).toBeGreaterThanOrEqual(1);
    expect(
      db.prepare("SELECT status FROM jobs WHERE id = 'j-r2-trans'").get(),
    ).toEqual({ status: 'queued' });
    expect(
      db.prepare("SELECT status FROM jobs WHERE id = 'j-r-disabled'").get(),
    ).toEqual({ status: 'failed' });
    expect(
      db.prepare("SELECT status FROM jobs WHERE id = 'j-r2-ssrf'").get(),
    ).toEqual({ status: 'failed' });
    await new Promise((resolve) => setTimeout(resolve, 25));
  });

  it('cancels active fetch logs and reconciles feed status on PATCH disable/URL edit and batch disable', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const { POST: batchPost } = await import('./batch/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, last_fetch_status, last_fetch_at, created_at, updated_at)
       VALUES ('feed-patch-pause', 'https://pause.example/rss', 'Pause Me', 1, 'fetching', ?, ?, ?),
              ('feed-batch-pause', 'https://batch.example/rss', 'Batch Pause', 1, 'fetching', NULL, ?, ?)`,
    ).run(now - 60_000, now, now, now, now);
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
       VALUES ('pause-prior-ok', 'feed-patch-pause', 'success', ?, ?, ?),
              ('pause-inflight', 'feed-patch-pause', 'fetching', ?, NULL, ?),
              ('batch-inflight', 'feed-batch-pause', 'fetching', ?, NULL, ?)`,
    ).run(now - 60_000, now - 60_000, now - 60_000, now, now, now, now);

    const patchRes = await PATCH(
      requestEvent('PATCH', { enabled: false }, { id: 'feed-patch-pause' }),
    );
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.feed).toMatchObject({
      enabled: 0,
      last_fetch_status: 'success',
    });
    expect(patchBody.health.status).toBe('disabled');
    expect(
      db
        .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
        .pluck()
        .get('pause-inflight'),
    ).toBe('canceled');

    const batchRes = await batchPost(
      requestEvent('POST', {
        feedIds: ['feed-batch-pause'],
        action: 'disable',
      }),
    );
    expect(batchRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT enabled, last_fetch_status FROM feeds WHERE id = ?')
        .get('feed-batch-pause'),
    ).toEqual({ enabled: 0, last_fetch_status: 'never' });
    expect(
      db
        .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
        .pluck()
        .get('batch-inflight'),
    ).toBe('canceled');
  });
  it('clears poll_suspended_reason and last_http_status on URL edits, PATCH re-enables, and batch enable, and resets deferred retry schedule on forced refresh', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const { POST: batchPost } = await import('./batch/+server');
    const { POST: refreshOne } = await import('./[id]/refresh/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, error_count, poll_suspended_reason, last_http_status, redirected_from_url, last_error, last_fetch_status, created_at, updated_at)
       VALUES ('susp-url-edit', 'https://gone1.example/rss', 'Gone 1', 1, 1, 'gone_410', 410, 'https://older.example/rss', 'HTTP 410', 'error', ?, ?),
              ('susp-reenable', 'https://err1.example/rss', 'Err 1', 1, 10, 'error_limit', 502, NULL, 'HTTP 502', 'error', ?, ?),
              ('susp-batch', 'https://dup1.example/rss', 'Dup 1', 1, 1, 'duplicate_redirect', 200, NULL, 'Duplicate', 'error', ?, ?),
              ('susp-probe', 'https://gone2.example/rss', 'Gone 2', 1, 1, 'gone_410', 410, NULL, 'HTTP 410', 'error', ?, ?)`,
    ).run(now, now, now, now, now, now, now, now);

    // 1. URL edit on suspended feed clears poll_suspended_reason and last_http_status while retaining original redirected_from_url provenance
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://restored.example/feed.xml',
      title: 'Restored Feed',
      items: [
        {
          guid: 'r-1',
          url: 'https://restored.example/1',
          title: 'Restored Post',
          categories: [],
        },
      ],
    });
    const urlPatchRes = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'https://restored.example/feed.xml' },
        { id: 'susp-url-edit' },
      ),
    );
    expect(urlPatchRes.status).toBe(200);
    expect((await urlPatchRes.json()).feed).toMatchObject({
      url: 'https://restored.example/feed.xml',
      poll_suspended_reason: null,
      last_http_status: null,
      redirected_from_url: 'https://older.example/rss',
      error_count: 0,
    });

    // 2. PATCH enabled: true on enabled=1 suspended feed clears suspension and queues forced fetch
    const reenableRes = await PATCH(
      requestEvent('PATCH', { enabled: true }, { id: 'susp-reenable' }),
    );
    expect(reenableRes.status).toBe(200);
    expect((await reenableRes.json()).feed).toMatchObject({
      enabled: 1,
      poll_suspended_reason: null,
      last_http_status: null,
      error_count: 0,
      last_error: null,
    });
    const reenableJob = db
      .prepare(
        "SELECT payload FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'susp-reenable'",
      )
      .get() as { payload: string } | undefined;
    expect(reenableJob).toBeDefined();
    expect(JSON.parse(reenableJob!.payload).force).toBe(true);

    // 3. Batch enable on enabled=1 suspended feed keeps poll_suspended_reason and last_http_status until forced fetch succeeds
    const batchEnableRes = await batchPost(
      requestEvent('POST', { feedIds: ['susp-batch'], action: 'enable' }),
    );
    expect(batchEnableRes.status).toBe(200);
    expect(await batchEnableRes.json()).toMatchObject({
      success: true,
      updated: 1,
    });
    expect(
      db
        .prepare(
          'SELECT enabled, poll_suspended_reason, last_http_status, error_count, last_error FROM feeds WHERE id = ?',
        )
        .get('susp-batch'),
    ).toEqual({
      enabled: 1,
      poll_suspended_reason: 'duplicate_redirect',
      last_http_status: 200,
      error_count: 1,
      last_error: 'Duplicate',
    });

    // 4. POST /api/feeds/[id]/refresh queues and executes a live forced probe even if a deferred job existed
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      notModified: true,
      httpStatus: 304,
      subscriptionUrl: 'https://gone2.example/rss',
      items: [],
    });
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('deferred-susp-job', 'feed_fetch', 'queued', ?, 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'susp-probe', force: false }),
      now + 3_600_000,
      now,
    );
    const probeRes = await refreshOne(
      requestEvent('POST', { force: true }, { id: 'susp-probe' }),
    );
    expect(probeRes.status).toBe(202);
    const probeBody = await probeRes.json();
    expect(probeBody.job.scheduledAt).toBeLessThanOrEqual(Date.now() + 1_000);
    await vi.waitFor(() => {
      expect(
        db
          .prepare('SELECT status FROM jobs WHERE id = ?')
          .pluck()
          .get('deferred-susp-job'),
      ).toBe('completed');
    });
    expect(
      db
        .prepare(
          'SELECT poll_suspended_reason, last_http_status, error_count FROM feeds WHERE id = ?',
        )
        .get('susp-probe'),
    ).toEqual({
      poll_suspended_reason: null,
      last_http_status: 304,
      error_count: 0,
    });
  });

  it('clears stored sensitive credential columns on cross-origin URL PATCH while preserving them on same-origin URL PATCH', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    const existingCols = new Set(
      (
        db.prepare('PRAGMA table_info(feeds)').all() as Array<{ name: string }>
      ).map((col) => col.name),
    );
    for (const col of ['auth_username', 'auth_password', 'cookie_header']) {
      if (!existingCols.has(col)) {
        db.exec(`ALTER TABLE feeds ADD COLUMN ${col} TEXT DEFAULT ''`);
      }
    }

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, auth_username, auth_password, cookie_header, created_at, updated_at)
       VALUES ('feed-patch-cred', 'https://origin-one.example/v1.xml', 'Cred Feed', 1, 'alice', 'enc-pw', 'enc-cookie', ?, ?)`,
    ).run(now, now);

    // 1. Same-origin URL update preserves stored credentials
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://origin-one.example/v2.xml',
      title: 'Cred Feed V2',
      items: [],
    });
    const sameOriginPatch = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'https://origin-one.example/v2.xml' },
        { id: 'feed-patch-cred' },
      ),
    );
    expect(sameOriginPatch.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT url, auth_username, auth_password, cookie_header FROM feeds WHERE id = ?',
        )
        .get('feed-patch-cred'),
    ).toEqual({
      url: 'https://origin-one.example/v2.xml',
      auth_username: 'alice',
      auth_password: 'enc-pw',
      cookie_header: 'enc-cookie',
    });

    // 2. Cross-origin URL update without explicit credentials clears stored credentials
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://origin-two.example/feed.xml',
      title: 'Moved Origin Feed',
      items: [],
    });
    const crossOriginPatch = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'https://origin-two.example/feed.xml' },
        { id: 'feed-patch-cred' },
      ),
    );
    expect(crossOriginPatch.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT url, auth_username, auth_password, cookie_header FROM feeds WHERE id = ?',
        )
        .get('feed-patch-cred'),
    ).toEqual({
      url: 'https://origin-two.example/feed.xml',
      auth_username: '',
      auth_password: '',
      cookie_header: '',
    });
  });

  it('rejects 301/308 redirect loops on PATCH, completes interrupted auth_redirect and duplicate_redirect migrations through normal feed edits, and preserves #196 Retry-After deadlines on suspended feed refreshes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH, DELETE } = await import('./[id]/+server');
    const { POST: refreshOne } = await import('./[id]/refresh/+server');
    const db = getDb();
    const now = Date.now();

    const existingCols = new Set(
      (
        db.prepare('PRAGMA table_info(feeds)').all() as Array<{ name: string }>
      ).map((col) => col.name),
    );
    for (const col of ['auth_username', 'auth_password', 'cookie_header']) {
      if (!existingCols.has(col)) {
        db.exec(`ALTER TABLE feeds ADD COLUMN ${col} TEXT DEFAULT ''`);
      }
    }

    db.prepare(
      `INSERT INTO feeds (
         id, url, title, category, enabled, error_count, poll_suspended_reason, last_http_status,
         last_error, last_fetch_status, auth_username, auth_password, cookie_header, created_at, updated_at
       ) VALUES
         ('interrupted-auth', 'https://old-auth.example/rss.xml', 'Interrupted Auth', 'Security', 1, 1, 'auth_redirect', 200, 'Cross-origin redirect', 'error', 'alice', 'enc-secret', 'sid=1', ?, ?),
         ('colliding-owner', 'https://merged-target.example/feed.xml', 'Existing Owner', 'Tech', 1, 0, NULL, 200, '', 'success', '', '', '', ?, ?),
         ('interrupted-dup', 'https://legacy-dup.example/rss.xml', 'Interrupted Dup', 'Tech', 1, 1, 'duplicate_redirect', 200, 'Duplicate redirect', 'error', '', '', '', ?, ?),
         ('suspended-retry-after', 'https://throttled-susp.example/rss.xml', 'Throttled Suspended', 'News', 1, 10, 'error_limit', 429, 'HTTP 429', 'error', '', '', '', ?, ?)`,
    ).run(now, now, now, now, now, now, now, now);

    // 1. Redirect loop on PATCH /api/feeds/[id] returns 422 without mutating URL or stored credentials
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: false,
      items: [],
      error: 'Redirect loop detected',
      permanentFailure: true,
      errorCode: 'too_many_redirects',
    });
    const loopRes = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'https://loop-start.example/rss.xml', enabled: true },
        { id: 'interrupted-auth' },
      ),
    );
    expect(loopRes.status).toBe(422);
    expect(await loopRes.json()).toEqual({ error: 'Redirect loop detected' });
    expect(
      db
        .prepare(
          'SELECT url, poll_suspended_reason, auth_username, auth_password FROM feeds WHERE id = ?',
        )
        .get('interrupted-auth'),
    ).toEqual({
      url: 'https://old-auth.example/rss.xml',
      poll_suspended_reason: 'auth_redirect',
      auth_username: 'alice',
      auth_password: 'enc-secret',
    });

    // 2. Routine metadata edits on auth_redirect and duplicate_redirect feeds succeed with HTTP 200 without live discovery and preserve credentials
    fetcherMocks.fetchFeed.mockClear();
    const authMetaRes = await PATCH(
      requestEvent(
        'PATCH',
        { category: 'SecOps', title: 'Organized Auth Feed' },
        { id: 'interrupted-auth' },
      ),
    );
    expect(authMetaRes.status).toBe(200);
    expect(fetcherMocks.fetchFeed).not.toHaveBeenCalled();
    expect((await authMetaRes.json()).feed).toMatchObject({
      url: 'https://old-auth.example/rss.xml',
      category: 'SecOps',
      title: 'Organized Auth Feed',
      poll_suspended_reason: 'auth_redirect',
    });

    const dupMetaRes = await PATCH(
      requestEvent(
        'PATCH',
        { category: 'Archive', title: 'Organized Dup Feed' },
        { id: 'interrupted-dup' },
      ),
    );
    expect(dupMetaRes.status).toBe(200);
    expect(fetcherMocks.fetchFeed).not.toHaveBeenCalled();
    expect((await dupMetaRes.json()).feed).toMatchObject({
      url: 'https://legacy-dup.example/rss.xml',
      category: 'Archive',
      title: 'Organized Dup Feed',
      poll_suspended_reason: 'duplicate_redirect',
    });

    // Confirming an interrupted auth_redirect feed completes migration, records redirected_from_url, clears suspension, and retains authorized credentials
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://new-auth-origin.example/feed.xml',
      title: 'Migrated Auth Feed',
      items: [
        {
          guid: 'migrated-auth-1',
          url: 'https://new-auth-origin.example/posts/1',
          title: 'Recovered After Auth Redirect',
          categories: [],
        },
      ],
    });
    const authRecoverRes = await PATCH(
      requestEvent(
        'PATCH',
        {
          confirm_redirect: true,
        },
        { id: 'interrupted-auth' },
      ),
    );
    expect(authRecoverRes.status).toBe(200);
    const authRecoverBody = await authRecoverRes.json();
    expect(authRecoverBody.feed).toMatchObject({
      url: 'https://new-auth-origin.example/feed.xml',
      redirected_from_url: 'https://old-auth.example/rss.xml',
      poll_suspended_reason: null,
      error_count: 0,
      enabled: 1,
    });
    expect(
      db
        .prepare(
          'SELECT auth_username, auth_password, cookie_header FROM feeds WHERE id = ?',
        )
        .get('interrupted-auth'),
    ).toEqual({
      auth_username: 'alice',
      auth_password: 'enc-secret',
      cookie_header: 'sid=1',
    });

    // 3. Confirming an interrupted duplicate_redirect feed returns 409 while collision exists, then completes migration once colliding feed is deleted
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://merged-target.example/feed.xml',
      title: 'Merged Target',
      items: [],
    });
    const stillCollidingRes = await PATCH(
      requestEvent(
        'PATCH',
        { confirm_redirect: true },
        { id: 'interrupted-dup' },
      ),
    );
    expect(stillCollidingRes.status).toBe(409);

    const delRes = await DELETE(
      requestEvent('DELETE', undefined, { id: 'colliding-owner' }),
    );
    expect(delRes.status).toBe(200);

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://merged-target.example/feed.xml',
      title: 'Merged Target',
      items: [
        {
          guid: 'dup-migrated-1',
          url: 'https://merged-target.example/posts/1',
          title: 'Completed Duplicate Migration',
          categories: [],
        },
      ],
    });
    const dupRecoveredRes = await PATCH(
      requestEvent(
        'PATCH',
        { confirm_redirect: true },
        { id: 'interrupted-dup' },
      ),
    );
    expect(dupRecoveredRes.status).toBe(200);
    expect((await dupRecoveredRes.json()).feed).toMatchObject({
      url: 'https://merged-target.example/feed.xml',
      redirected_from_url: 'https://legacy-dup.example/rss.xml',
      poll_suspended_reason: null,
      error_count: 0,
      enabled: 1,
    });

    // 4. Forced refresh on a suspended feed with a #196 publisher Retry-After deadline promotes force=true while honoring retryAt
    const publisherDeadline = now + 6 * 3_600_000;
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('susp-retry-after-job', 'feed_fetch', 'queued', ?, ?, 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'suspended-retry-after', force: false }),
      JSON.stringify({ retryAt: publisherDeadline }),
      publisherDeadline,
      now,
    );

    fetcherMocks.fetchFeed.mockClear();
    const throttledRefreshRes = await refreshOne(
      requestEvent('POST', { force: true }, { id: 'suspended-retry-after' }),
    );
    expect(throttledRefreshRes.status).toBe(202);
    const throttledRefreshBody = await throttledRefreshRes.json();
    expect(throttledRefreshBody.job).toMatchObject({
      id: 'susp-retry-after-job',
      status: 'queued',
      scheduledAt: publisherDeadline,
      payload: { feedId: 'suspended-retry-after', force: true },
      result: { retryAt: publisherDeadline },
    });
    expect(fetcherMocks.fetchFeed).not.toHaveBeenCalled();
  });
  it('previews css_selector and remove_selector on a stored feed article without DB writes and blocks non-feed URLs', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: previewPost } =
      await import('./[id]/preview-selector/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, remove_selector, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?)',
    ).run(
      'feed-preview',
      'https://preview-feed.example/rss',
      'Preview Feed',
      'article',
      '.ads',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-other',
      'https://other-feed.example/rss',
      'Other Feed',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-prev-1', 'feed-preview', 'https://preview-feed.example/post-1', 'Preview Story', 'Original summary', '<p>Original untouched HTML</p>', ?, ?, ?),
              ('art-other-1', 'feed-other', 'https://other-feed.example/secret', 'Other Story', 'Other', '<p>Other</p>', ?, ?, ?)`,
    ).run(now, now, now, now, now, now);

    const previewSpy = vi
      .spyOn(archiveMod, 'previewPublisherArticle')
      .mockResolvedValue({
        title: 'Preview Story',
        content: '<p>Cleaned preview paragraph without sponsor widgets.</p>',
        plainTextLength: 50,
        selectorMatches: 1,
        removedMatches: 3,
        matchCounts: { selector: 1, removed: 3 },
        mode: 'selector',
        usedFallback: false,
        finalUrl: 'https://preview-feed.example/post-1',
      });

    try {
      // Blocks arbitrary external/internal URLs not belonging to stored articles of this feed (SSRF guard)
      const arbitraryUrlRes = await previewPost(
        requestEvent(
          'POST',
          {
            url: 'http://169.254.169.254/latest/meta-data',
            css_selector: 'body',
          },
          { id: 'feed-preview' },
        ),
      );
      expect(arbitraryUrlRes.status).toBe(400);
      expect(previewSpy).not.toHaveBeenCalled();

      // Blocks URL belonging to a different feed
      const crossFeedRes = await previewPost(
        requestEvent(
          'POST',
          {
            url: 'https://other-feed.example/secret',
          },
          { id: 'feed-preview' },
        ),
      );
      expect(crossFeedRes.status).toBe(400);
      expect(previewSpy).not.toHaveBeenCalled();

      // Rejects invalid selector syntax with 400
      const invalidSelRes = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-prev-1',
            remove_selector: 'div[broken',
          },
          { id: 'feed-preview' },
        ),
      );
      expect(invalidSelRes.status).toBe(400);
      expect(previewSpy).not.toHaveBeenCalled();

      // Valid preview succeeds and leaves DB completely untouched
      const okRes = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-prev-1',
            css_selector: 'article .post-body',
            remove_selector: '.ads, .newsletter-cta',
          },
          { id: 'feed-preview' },
        ),
      );
      expect(okRes.status).toBe(200);
      const okBody = await okRes.json();
      expect(okBody).toMatchObject({
        article: {
          id: 'art-prev-1',
          title: 'Preview Story',
          url: 'https://preview-feed.example/post-1',
        },
        content: '<p>Cleaned preview paragraph without sponsor widgets.</p>',
        plainTextLength: 50,
        selectorMatches: 1,
        removedMatches: 3,
        matchCounts: { selector: 1, removed: 3 },
        mode: 'selector',
        usedFallback: false,
      });
      expect(previewSpy).toHaveBeenCalledWith(
        'https://preview-feed.example/post-1',
        {
          proxyBaseUrl: undefined,
          cssSelector: 'article .post-body',
          removeSelector: '.ads, .newsletter-cta',
        },
      );

      // Verify zero DB writes to articles or feeds
      expect(
        db
          .prepare('SELECT content FROM articles WHERE id = ?')
          .get('art-prev-1'),
      ).toEqual({ content: '<p>Original untouched HTML</p>' });
      expect(
        db
          .prepare(
            'SELECT css_selector, remove_selector FROM feeds WHERE id = ?',
          )
          .get('feed-preview'),
      ).toEqual({ css_selector: 'article', remove_selector: '.ads' });
    } finally {
      previewSpy.mockRestore();
    }
  });

  it('executes queued backfill on extraction settings changes end-to-end and coordinates schema-tolerantly with #172 credentials, #222 suspension, and #188 body_origin', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { PATCH } = await import('./[id]/+server');
    const { POST: previewPost } =
      await import('./[id]/preview-selector/+server');

    const db = getDb();
    const now = Date.now();

    const columns = new Set(
      (db.prepare('PRAGMA table_info(feeds)').all() as { name: string }[]).map(
        (col) => col.name,
      ),
    );
    for (const name of [
      'auth_username',
      'auth_password',
      'cookie_header',
      'user_agent',
    ]) {
      if (!columns.has(name))
        db.exec(`ALTER TABLE feeds ADD COLUMN ${name} TEXT DEFAULT ''`);
    }

    const secretPass = ['sub', 'secret-token-99'].join('-');
    const secretCookie = ['session', 'private-cookie-88'].join('=');
    const encPass = encrypt(secretPass);
    const encCookie = encrypt(secretCookie);

    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue('https://proxy.test');

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, use_proxy, fetch_full_text, css_selector, remove_selector,
        auth_username, auth_password, cookie_header, user_agent,
        poll_suspended_reason, last_http_status, redirected_from_url,
        created_at, updated_at
      ) VALUES (?, ?, ?, 1, 1, 1, 'article.entry', '', ?, ?, ?, ?, 'gone_410', 410, 'https://old-member.example/rss', ?, ?)`,
    ).run(
      'feed-coord',
      'https://member.example/rss',
      'Member Feed',
      'subscriber',
      `v1:${encPass.nonce}:${encPass.encrypted}`,
      `v1:${encCookie.nonce}:${encCookie.encrypted}`,
      'MemberReader/1.0',
      now,
      now,
    );

    const bloatedStoredHtml =
      '<p>' +
      'Bloated stored article body with sponsor banners and newsletter widgets repeated. '.repeat(
        8,
      ) +
      '</p>';
    const curatedSavedHtml = '<p>Curated saved body that must never change</p>';

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, external_url, title, summary, content, body_origin, read, saved, hidden, fetched_at, created_at, updated_at
      ) VALUES
        ('art-same-origin', 'feed-coord', 'https://member.example/posts/1', NULL, 'Same Origin Post', 'Short teaser', ?, 'summary', 0, 0, 0, ?, ?, ?),
        ('art-cross-origin', 'feed-coord', 'https://member.example/posts/2', 'https://external-pub.example/story', 'Cross Origin Post', 'Short teaser', ?, 'summary', 0, 0, 0, ?, ?, ?),
        ('art-saved-guard', 'feed-coord', 'https://member.example/posts/3', NULL, 'Saved Post', 'Short teaser', ?, 'crawled', 0, 1, 0, ?, ?, ?)`,
    ).run(
      bloatedStoredHtml,
      now,
      now,
      now,
      bloatedStoredHtml,
      now - 1000,
      now - 1000,
      now - 1000,
      curatedSavedHtml,
      now - 2000,
      now - 2000,
      now - 2000,
    );

    const expectedBasic = `Basic ${Buffer.from(`subscriber:${secretPass}`, 'utf8').toString('base64')}`;

    const previewSpy = vi
      .spyOn(archiveMod, 'previewPublisherArticle')
      .mockResolvedValueOnce({
        title: 'Same Origin Post',
        content: '<p>Clean same-origin preview.</p>',
        plainTextLength: 26,
        selectorMatches: 1,
        removedMatches: 2,
        matchCounts: { selector: 1, removed: 2 },
        mode: 'selector',
        usedFallback: false,
        finalUrl: 'https://member.example/posts/1',
      })
      .mockResolvedValueOnce({
        title: 'Cross Origin Post',
        content: '<p>Clean cross-origin preview.</p>',
        plainTextLength: 27,
        selectorMatches: 1,
        removedMatches: 1,
        matchCounts: { selector: 1, removed: 1 },
        mode: 'selector',
        usedFallback: false,
        finalUrl: 'https://external-pub.example/story',
      })
      .mockRejectedValueOnce(
        new Error(`Upstream leaked ${secretPass} and ${secretCookie}`),
      );

    const publisherSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(
        async (targetUrl, _proxyBaseUrl, _cssSelector, opts) => {
          const removeRule =
            typeof opts === 'string' ? opts : (opts?.removeSelector ?? '');
          return {
            title: 'Extracted Title',
            content: removeRule
              ? `<p>Clean shorter body for ${targetUrl} stripped(${removeRule})</p>`
              : `<p>Unstripped full body for ${targetUrl} after clearing remove_selector</p>`,
            selectorMatched: true,
          };
        },
      );

    try {
      // 1. Same-origin preview forwards decrypted Authorization + Cookie + User-Agent and bypasses proxyBaseUrl
      const sameOriginPreviewRes = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-same-origin',
            remove_selector: '.sponsor-card',
            use_proxy: true,
          },
          { id: 'feed-coord' },
        ),
      );
      expect(sameOriginPreviewRes.status).toBe(200);
      expect(previewSpy).toHaveBeenNthCalledWith(
        1,
        'https://member.example/posts/1',
        {
          proxyBaseUrl: undefined,
          cssSelector: 'article.entry',
          removeSelector: '.sponsor-card',
          feedOrigin: 'https://member.example',
          authorization: expectedBasic,
          cookie: secretCookie,
          userAgent: 'MemberReader/1.0',
        },
      );

      // 2. Cross-origin external_url preview withholds Authorization & Cookie, keeps User-Agent & proxyBaseUrl
      const crossOriginPreviewRes = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-cross-origin',
            remove_selector: '.sponsor-card',
            use_proxy: true,
          },
          { id: 'feed-coord' },
        ),
      );
      expect(crossOriginPreviewRes.status).toBe(200);
      expect(previewSpy).toHaveBeenNthCalledWith(
        2,
        'https://external-pub.example/story',
        {
          proxyBaseUrl: 'https://proxy.test',
          cssSelector: 'article.entry',
          removeSelector: '.sponsor-card',
          feedOrigin: 'https://member.example',
          userAgent: 'MemberReader/1.0',
        },
      );

      // 3. Thrown preview errors redact stored secrets before returning 422
      const redactedErrRes = await previewPost(
        requestEvent(
          'POST',
          { article_id: 'art-same-origin' },
          { id: 'feed-coord' },
        ),
      );
      expect(redactedErrRes.status).toBe(422);
      const redactedErrText = JSON.stringify(await redactedErrRes.json());
      expect(redactedErrText).not.toContain(secretPass);
      expect(redactedErrText).not.toContain(secretCookie);

      // 4. PATCH remove_selector preserves #222 poll_suspended_reason/redirected_from_url, queues forced backfill, and runDueJobs overwrites shorter clean HTML + sets #188 body_origin = 'crawled'
      pollerMocks.wakePoller.mockClear();
      const patchAddRemove = await PATCH(
        requestEvent(
          'PATCH',
          { remove_selector: '.sponsor-card, .newsletter-modal' },
          { id: 'feed-coord' },
        ),
      );
      expect(patchAddRemove.status).toBe(200);
      const patchAddBody = await patchAddRemove.json();
      expect(patchAddBody.queuedCrawls).toBe(2);
      expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);
      expect(
        db
          .prepare(
            'SELECT poll_suspended_reason, last_http_status, redirected_from_url, remove_selector FROM feeds WHERE id = ?',
          )
          .get('feed-coord'),
      ).toEqual({
        poll_suspended_reason: 'gone_410',
        last_http_status: 410,
        redirected_from_url: 'https://old-member.example/rss',
        remove_selector: '.sponsor-card, .newsletter-modal',
      });

      const jobRun1 = await runDueJobs({ now: Date.now() + 50, maxJobs: 10 });
      expect(jobRun1.completed).toBeGreaterThanOrEqual(2);

      const afterStripRows = db
        .prepare(
          'SELECT id, content, body_origin FROM articles WHERE feed_id = ? ORDER BY id ASC',
        )
        .all('feed-coord') as Array<{
        id: string;
        content: string;
        body_origin: string;
      }>;
      expect(afterStripRows).toEqual([
        {
          id: 'art-cross-origin',
          content:
            '<p>Clean shorter body for https://external-pub.example/story stripped(.sponsor-card, .newsletter-modal)</p>',
          body_origin: 'crawled',
        },
        {
          id: 'art-same-origin',
          content:
            '<p>Clean shorter body for https://member.example/posts/1 stripped(.sponsor-card, .newsletter-modal)</p>',
          body_origin: 'crawled',
        },
        {
          id: 'art-saved-guard',
          content: curatedSavedHtml,
          body_origin: 'crawled',
        },
      ]);

      // Verify same-origin crawl received credentials & bypassed proxy while cross-origin crawl did not receive credentials
      expect(publisherSpy).toHaveBeenCalledWith(
        'https://member.example/posts/1',
        undefined,
        'article.entry',
        {
          feedOrigin: 'https://member.example',
          authorization: expectedBasic,
          cookie: secretCookie,
          userAgent: 'MemberReader/1.0',
          removeSelector: '.sponsor-card, .newsletter-modal',
        },
      );
      expect(publisherSpy).toHaveBeenCalledWith(
        'https://external-pub.example/story',
        'https://proxy.test',
        'article.entry',
        {
          feedOrigin: 'https://member.example',
          userAgent: 'MemberReader/1.0',
          removeSelector: '.sponsor-card, .newsletter-modal',
        },
      );

      // 5. Clearing remove_selector back to '' on a full-text feed ALSO queues forced backfill and restores unstripped content
      pollerMocks.wakePoller.mockClear();
      const patchClearRemove = await PATCH(
        requestEvent('PATCH', { remove_selector: '' }, { id: 'feed-coord' }),
      );
      expect(patchClearRemove.status).toBe(200);
      expect((await patchClearRemove.json()).queuedCrawls).toBe(2);
      expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);

      await runDueJobs({ now: Date.now() + 100, maxJobs: 10 });
      expect(
        db
          .prepare('SELECT content FROM articles WHERE id = ?')
          .get('art-same-origin'),
      ).toEqual({
        content:
          '<p>Unstripped full body for https://member.example/posts/1 after clearing remove_selector</p>',
      });
    } finally {
      previewSpy.mockRestore();
      publisherSpy.mockRestore();
    }
  });

  it('retains redirected_from_url across direct feeds.url updates and deduplicates pre-redirect OPML outlines', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { importOpml } = await import('#lib/server/opml.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at)
       VALUES ('direct-migrate-feed', 'https://pre-migration.example/rss.xml', 'Pre Migration', 'Blogs', 1, ?, ?)`,
    ).run(now, now);

    // 1. First manual URL change records original URL in redirected_from_url
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://mid-migration.example/atom.xml',
      title: 'Mid Migration',
      items: [],
    });
    const firstMoveRes = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'https://mid-migration.example/atom.xml' },
        { id: 'direct-migrate-feed' },
      ),
    );
    expect(firstMoveRes.status).toBe(200);
    expect((await firstMoveRes.json()).feed).toMatchObject({
      url: 'https://mid-migration.example/atom.xml',
      redirected_from_url: 'https://pre-migration.example/rss.xml',
    });

    // 2. Second manual URL change retains original pre-migration redirected_from_url
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://final-canonical.example/feed.xml',
      title: 'Final Canonical',
      items: [],
    });
    const secondMoveRes = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'https://final-canonical.example/feed.xml' },
        { id: 'direct-migrate-feed' },
      ),
    );
    expect(secondMoveRes.status).toBe(200);
    expect((await secondMoveRes.json()).feed).toMatchObject({
      url: 'https://final-canonical.example/feed.xml',
      redirected_from_url: 'https://pre-migration.example/rss.xml',
    });

    // 3. Importing a pre-redirect OPML outline deduplicates against redirected_from_url (added: 0)
    const countBefore = Number(
      db.prepare('SELECT COUNT(*) FROM feeds').pluck().get(),
    );
    const opmlResult = importOpml(
      `<?xml version="1.0" encoding="UTF-8"?>
      <opml version="2.0">
        <body>
          <outline text="Blogs">
            <outline text="Pre Migration" xmlUrl="https://pre-migration.example/rss.xml" />
          </outline>
        </body>
      </opml>`,
    );
    expect(opmlResult.added).toBe(0);
    expect(opmlResult.errors).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) FROM feeds').pluck().get()).toBe(
      countBefore,
    );
  });

  it('clears failed article_crawl tombstones on credential and header rotation, preserves active retryAt backoffs, queues unread stubs, and unblocks /articles/[id] load', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { protectFeedSecret } = await import('#lib/server/feed-auth.ts');
    const {
      hasBlockingArticleCrawlJob,
      normalizeCrawlSettings,
      settleArticleCrawlJob,
    } = await import('#lib/server/feed/job-queue.ts');
    const { load: loadArticlePage } =
      await import('../../articles/[id]/+page.server');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    const longFullBody = `<article><p>${'Authenticated full subscriber dispatch paragraph with deep technical analysis. '.repeat(12)}</p></article>`;
    const publisherSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValue({
        title: 'Subscriber Story',
        content: longFullBody,
      });

    try {
      db.prepare(
        `INSERT INTO feeds (
          id, url, title, category, enabled, use_proxy, fetch_full_text, css_selector,
          auth_username, auth_password, cookie_header, user_agent, created_at, updated_at
        ) VALUES (?, ?, ?, 'Members', 1, 0, 1, '', 'reader-1', ?, ?, 'ReaderUA/1.0', ?, ?)`,
      ).run(
        'feed-cred-rotate',
        'https://subscriber.example/rss.xml',
        'Subscriber Dispatch',
        protectFeedSecret('expired-password'),
        protectFeedSecret('sid=expired-cookie'),
        now,
        now,
      );

      const readCrawlSettings = () => {
        const feed = db
          .prepare(
            'SELECT css_selector, use_proxy, auth_username, auth_password, cookie_header, poll_suspended_reason FROM feeds WHERE id = ?',
          )
          .get('feed-cred-rotate') as {
          css_selector: string | null;
          use_proxy: number;
          auth_username: string | null;
          auth_password: string | null;
          cookie_header: string | null;
          poll_suspended_reason: string | null;
        };
        return normalizeCrawlSettings({
          cssSelector: feed.css_selector,
          useProxy: feed.use_proxy,
          authUsername: feed.auth_username,
          authPassword: feed.auth_password,
          cookieHeader: feed.cookie_header,
          pollSuspendedReason: feed.poll_suspended_reason,
        });
      };
      let crawlSettings = readCrawlSettings();

      db.prepare(
        `INSERT INTO articles (
          id, feed_id, guid, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at
        ) VALUES
          ('art-unread-401', 'feed-cred-rotate', 'g-1', 'https://subscriber.example/posts/unread', 'Unread Paywalled', 'Teaser only.', '<p>Teaser only.</p>', 0, 0, 0, ?, ?, ?),
          ('art-read-401', 'feed-cred-rotate', 'g-2', 'https://subscriber.example/posts/read', 'Read Paywalled', 'Teaser only.', '<p>Teaser only.</p>', 1, 0, 0, ?, ?, ?),
          ('art-rate-limited', 'feed-cred-rotate', 'g-3', 'https://subscriber.example/posts/throttled', 'Rate Limited Stub', 'Teaser only.', '<p>Teaser only.</p>', 0, 0, 0, ?, ?, ?)`,
      ).run(now, now, now, now, now, now, now, now, now);

      const recordPermanentAuthFailure = (articleId: string) => {
        settleArticleCrawlJob(articleId, 'failed', {
          feedId: 'feed-cred-rotate',
          recordIfMissing: true,
          now,
          errorMessage: 'HTTP 401 Unauthorized',
          result: {
            upgraded: false,
            status: 'failed',
            retryable: false,
            permanent: true,
            httpStatus: 401,
          },
        });
      };

      recordPermanentAuthFailure('art-unread-401');
      recordPermanentAuthFailure('art-read-401');

      const publisherBackoffUntil = now + 3_600_000;
      settleArticleCrawlJob('art-rate-limited', 'failed', {
        feedId: 'feed-cred-rotate',
        recordIfMissing: true,
        now,
        errorMessage: 'HTTP 429 Too Many Requests',
        result: {
          upgraded: false,
          status: 'failed',
          retryable: true,
          permanent: false,
          httpStatus: 429,
          retryAt: publisherBackoffUntil,
          cooldownUntil: publisherBackoffUntil,
        },
      });

      expect(
        hasBlockingArticleCrawlJob('art-unread-401', crawlSettings, db, now),
      ).toBe(true);
      expect(
        hasBlockingArticleCrawlJob('art-read-401', crawlSettings, db, now),
      ).toBe(true);
      expect(
        hasBlockingArticleCrawlJob('art-rate-limited', crawlSettings, db, now),
      ).toBe(true);

      // 1. Rotating auth_password clears permanent 401 tombstones, preserves active retryAt > now backoff, and queues only the unblocked unread stub
      const rotatePwRes = await PATCH(
        requestEvent(
          'PATCH',
          { auth_password: 'fresh-password-2026' },
          { id: 'feed-cred-rotate' },
        ),
      );
      expect(rotatePwRes.status).toBe(200);
      expect((await rotatePwRes.json()).queuedCrawls).toBe(2);
      crawlSettings = readCrawlSettings();
      expect(
        hasBlockingArticleCrawlJob('art-read-401', crawlSettings, db, now),
      ).toBe(false);
      expect(
        hasBlockingArticleCrawlJob('art-rate-limited', crawlSettings, db, now),
      ).toBe(true);

      // Opening the already-read article in /articles/[id] now runs full-text extraction instead of stopping on the old tombstone
      const loadedRead = (await loadArticlePage({
        params: { id: 'art-read-401' },
        locals: { sessionId: 'session-1' },
        url: new URL('http://localhost/articles/art-read-401'),
        isDataRequest: false,
      } as never)) as {
        article: { content: string };
        crawlStatus: string;
      };
      expect(loadedRead.crawlStatus).toBe('idle');
      expect(loadedRead.article.content).toContain(
        'Authenticated full subscriber dispatch paragraph',
      );

      // 2. Also verify cookie_header, auth_username, and user_agent rotations each clear settled failed crawl tombstones
      for (const rotationPayload of [
        { cookie_header: 'sid=fresh-cookie-2' },
        { auth_username: 'reader-2' },
        { user_agent: 'ReaderUA/2.0' },
      ]) {
        db.prepare(
          "DELETE FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-unread-401'",
        ).run();
        recordPermanentAuthFailure('art-unread-401');
        expect(
          hasBlockingArticleCrawlJob('art-unread-401', crawlSettings, db, now),
        ).toBe(true);

        const rotateRes = await PATCH(
          requestEvent('PATCH', rotationPayload, { id: 'feed-cred-rotate' }),
        );
        expect(rotateRes.status).toBe(200);
        expect((await rotateRes.json()).queuedCrawls).toBeGreaterThanOrEqual(1);
        crawlSettings = readCrawlSettings();
      }

      // Opening the unread article in /articles/[id] also extracts full text cleanly
      const loadedUnread = (await loadArticlePage({
        params: { id: 'art-unread-401' },
        locals: { sessionId: 'session-1' },
        url: new URL('http://localhost/articles/art-unread-401'),
        isDataRequest: false,
      } as never)) as {
        article: { content: string };
        crawlStatus: string;
      };
      expect(loadedUnread.crawlStatus).toBe('idle');
      expect(loadedUnread.article.content).toContain(
        'Authenticated full subscriber dispatch paragraph',
      );
    } finally {
      publisherSpy.mockRestore();
    }
  });

  it('guards unreadable credentials across GET/PATCH/preview/batch under mismatched APP_SECRET, preserves ciphertext on metadata saves, and recovers on credential replacement or clear', async () => {
    const originalSecret = process.env.APP_SECRET;
    const secretA = 'secret-key-alpha-at-least-thirty-two-bytes-long!';
    const secretB = 'secret-key-bravo-at-least-thirty-two-bytes-long!';
    process.env.APP_SECRET = secretA;

    const { getDb } = await import('#lib/server/db/index.ts');
    const { protectFeedSecret } = await import('#lib/server/feed-auth.ts');
    const { GET: listGet } = await import('./+server');
    const { GET: detailGet, PATCH } = await import('./[id]/+server');
    const { POST: previewPost } =
      await import('./[id]/preview-selector/+server');
    const { POST: batchPost } = await import('./batch/+server');
    const { load: loadFeedDetail } =
      await import('../../feeds/[id]/+page.server');
    const archiveMod = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    const previewSpy = vi.spyOn(archiveMod, 'previewPublisherArticle');
    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue('https://proxy.test');

    try {
      const encryptedPw = protectFeedSecret('orig-basic-pass');
      const encryptedCookie = protectFeedSecret('member_sid=orig-cookie');

      db.prepare(
        `INSERT INTO feeds (
          id, url, title, category, enabled, use_proxy, fetch_full_text,
          auth_username, auth_password, cookie_header,
          poll_suspended_reason, error_count, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 1, 1, 1, ?, ?, ?, 'credentials_unreadable', 0, 'Stored feed credentials cannot be decrypted with current APP_SECRET', ?, ?),
        (?, ?, ?, ?, 1, 1, 1, ?, ?, ?, 'credentials_unreadable', 0, 'Stored feed credentials cannot be decrypted with current APP_SECRET', ?, ?)`,
      ).run(
        'feed-broken-replace',
        'https://vault.example/rss.xml',
        'Vault Feed',
        'Security',
        'reader',
        encryptedPw,
        encryptedCookie,
        now,
        now,
        'feed-broken-clear',
        'https://clearable.example/rss.xml',
        'Clearable Feed',
        'Security',
        'reader',
        encryptedPw,
        encryptedCookie,
        now,
        now,
      );

      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
         VALUES ('art-stub-unread', 'feed-broken-replace', 'g-stub', 'https://vault.example/posts/stub', 'Unread Stub', 'Short teaser.', '<p>Short teaser.</p>', 0, 0, ?, ?, ?),
                ('art-unauth-settled', 'feed-broken-replace', 'g-settled', 'https://vault.example/posts/settled', 'Previously Unauth Crawled', 'Teaser.', '<p>Unauthenticated paywall teaser paragraph that exceeded eighty characters during an earlier unauthenticated crawl.</p>', 0, 0, ?, ?, ?)`,
      ).run(now, now, now, now, now, now);

      // Simulate an earlier crawl that settled without valid credentials (no authFingerprint)
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, completed_at, created_at)
         VALUES ('job-unauth-prior', 'article_crawl', 'completed', ?, 1, 2, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'art-unauth-settled',
          feedId: 'feed-broken-replace',
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
        }),
        now - 1000,
        now - 2000,
      );

      // Switch to mismatched APP_SECRET
      process.env.APP_SECRET = secretB;

      // 1. GET /api/feeds, GET /api/feeds/[id], and /feeds/[id] server load report false saved flags and true unreadable flags without leaking secrets
      const listRes = await listGet(requestEvent('GET'));
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        feeds: Array<Record<string, unknown>>;
      };
      const listedBroken = listJson.feeds.find(
        (f) => f.id === 'feed-broken-replace',
      );
      expect(listedBroken).toMatchObject({
        has_auth_password: false,
        auth_password_unreadable: true,
        has_cookie_header: false,
        cookie_header_unreadable: true,
      });
      expect(JSON.stringify(listJson)).not.toContain(encryptedPw);
      expect(JSON.stringify(listJson)).not.toContain('orig-basic-pass');

      const detailRes = await detailGet(
        requestEvent('GET', undefined, { id: 'feed-broken-replace' }),
      );
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as {
        feed: Record<string, unknown>;
      };
      expect(detailJson.feed).toMatchObject({
        has_auth_password: false,
        auth_password_unreadable: true,
        has_cookie_header: false,
        cookie_header_unreadable: true,
      });

      const pageData = (await loadFeedDetail({
        locals: { sessionId: 'session-1' },
        params: { id: 'feed-broken-replace' },
        url: new URL('http://localhost/feeds/feed-broken-replace'),
      } as never)) as { feed: Record<string, unknown> };
      expect(pageData.feed).toMatchObject({
        has_auth_password: false,
        auth_password_unreadable: true,
        has_cookie_header: false,
        cookie_header_unreadable: true,
      });

      // 2. Selector preview and same-origin URL edits fail fast with 422 and zero outbound/proxy requests
      const previewRes = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-stub-unread',
            css_selector: 'article',
            use_proxy: true,
          },
          { id: 'feed-broken-replace' },
        ),
      );
      expect(previewRes.status).toBe(422);
      expect(previewSpy).not.toHaveBeenCalled();

      const sameOriginUrlRes = await PATCH(
        requestEvent(
          'PATCH',
          { url: 'https://vault.example/atom.xml' },
          { id: 'feed-broken-replace' },
        ),
      );
      expect(sameOriginUrlRes.status).toBe(422);
      expect(fetcherMocks.fetchFeed).not.toHaveBeenCalled();

      // 3. Non-URL metadata saves succeed while preserving stored ciphertext and suspension
      const metadataSaveRes = await PATCH(
        requestEvent(
          'PATCH',
          {
            url: 'https://vault.example/rss.xml',
            title: 'Vault Feed Renamed',
            category: 'Ops',
            enabled: true,
          },
          { id: 'feed-broken-replace' },
        ),
      );
      expect(metadataSaveRes.status).toBe(200);
      expect(fetcherMocks.fetchFeed).not.toHaveBeenCalled();
      expect(
        db
          .prepare(
            'SELECT title, category, auth_password, cookie_header, poll_suspended_reason FROM feeds WHERE id = ?',
          )
          .get('feed-broken-replace'),
      ).toEqual({
        title: 'Vault Feed Renamed',
        category: 'Ops',
        auth_password: encryptedPw,
        cookie_header: encryptedCookie,
        poll_suspended_reason: 'credentials_unreadable',
      });

      // 4. Batch refresh skips feeds with unreadable credentials without queueing fetch jobs
      const batchRefreshRes = await batchPost(
        requestEvent('POST', {
          action: 'refresh',
          feedIds: ['feed-broken-replace'],
        }),
      );
      expect(batchRefreshRes.status).toBe(200);
      expect(
        db
          .prepare("SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch'")
          .pluck()
          .get(),
      ).toBe(0);

      // 5. Saving replacement credentials encrypts under current APP_SECRET, clears suspension, resets error_count, syncs, and queues unread + unauthenticated crawls
      pollerMocks.wakePoller.mockClear();
      const replaceRes = await PATCH(
        requestEvent(
          'PATCH',
          {
            url: 'https://vault.example/rss.xml',
            enabled: true,
            auth_username: 'reader',
            auth_password: 'replacement-password',
            cookie_header: 'member_sid=fresh-cookie',
          },
          { id: 'feed-broken-replace' },
        ),
      );
      expect(replaceRes.status).toBe(200);
      const replaceBody = (await replaceRes.json()) as {
        feed: Record<string, unknown>;
        queuedCrawls: number;
      };
      expect(replaceBody.feed).toMatchObject({
        has_auth_password: true,
        auth_password_unreadable: false,
        has_cookie_header: true,
        cookie_header_unreadable: false,
        poll_suspended_reason: null,
        error_count: 0,
      });
      expect(replaceBody.queuedCrawls).toBe(2);
      expect(
        db
          .prepare(
            `SELECT json_extract(payload, '$.articleId') AS article_id,
                    json_extract(payload, '$.authFingerprint') AS auth_fingerprint,
                    json_extract(payload, '$.force') AS force
             FROM jobs
             WHERE type = 'article_crawl' AND status = 'queued'
               AND json_extract(payload, '$.feedId') = 'feed-broken-replace'
             ORDER BY article_id`,
          )
          .all(),
      ).toEqual([
        {
          article_id: 'art-stub-unread',
          auth_fingerprint: expect.any(String),
          force: null,
        },
        {
          article_id: 'art-unauth-settled',
          auth_fingerprint: expect.any(String),
          force: 1,
        },
      ]);
      expect(pollerMocks.wakePoller).toHaveBeenCalled();
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'feed-broken-replace'",
          )
          .pluck()
          .get(),
      ).toBe(1);

      // 6. Clearing broken secrets also clears suspension, resets error_count, and queues sync
      const clearRes = await PATCH(
        requestEvent(
          'PATCH',
          {
            auth_password: null,
            cookie_header: null,
          },
          { id: 'feed-broken-clear' },
        ),
      );
      expect(clearRes.status).toBe(200);
      const clearBody = (await clearRes.json()) as {
        feed: Record<string, unknown>;
      };
      expect(clearBody.feed).toMatchObject({
        has_auth_password: false,
        auth_password_unreadable: false,
        has_cookie_header: false,
        cookie_header_unreadable: false,
        poll_suspended_reason: null,
        error_count: 0,
      });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'feed-broken-clear'",
          )
          .pluck()
          .get(),
      ).toBe(1);
    } finally {
      previewSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('scopes credentials to origin_url in PATCH /api/feeds/[id], hits previewStreamCache with PROXY_BASE_URL, sends zero auth headers cross-origin, and saves same-origin encrypted credentials', async () => {
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'ops-test-origin-scoping-secret-key-32bytes!';
    try {
      const { getDb } = await import('#lib/server/db/index.ts');
      const { protectFeedSecret, revealFeedSecret } =
        await import('#lib/server/feed-auth.ts');
      const { PATCH } = await import('./[id]/+server');
      const db = getDb();
      const now = Date.now();

      proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue(
        'https://proxy.example.workers.dev',
      );

      db.prepare(
        `INSERT INTO feeds (
           id, url, title, category, enabled, use_proxy,
           auth_username, auth_password, cookie_header, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
      ).run(
        'feed-cross-confirm',
        'https://legacy-private.example.com/rss.xml',
        'Legacy Private',
        'Tech',
        'stored-user',
        protectFeedSecret('stored-pass'),
        protectFeedSecret('sid=stored-cookie'),
        now,
        now,
      );

      db.prepare(
        `INSERT INTO feeds (
           id, url, title, category, enabled, use_proxy,
           auth_username, auth_password, cookie_header, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, 0, '', '', '', ?, ?)`,
      ).run(
        'feed-same-confirm',
        'https://before-edit.example.com/rss.xml',
        'Before Same-Origin Edit',
        'Tech',
        now,
        now,
      );

      db.prepare(
        `INSERT INTO feeds (
           id, url, title, category, enabled, use_proxy,
           auth_username, auth_password, cookie_header, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
      ).run(
        'feed-cross-uncached',
        'https://hub.example.com/old.xml',
        'Uncached Cross-Origin',
        'Tech',
        'stored-hub-user',
        protectFeedSecret('stored-hub-pass'),
        protectFeedSecret('sid=stored-hub'),
        now,
        now,
      );

      const hubUser = 'hub-member';
      const hubPass = ['hub', 'secret'].join('-');
      const hubCreds = [hubUser, hubPass].join(':');

      const sameOriginStream = {
        success: true as const,
        httpStatus: 200,
        subscriptionUrl: 'https://hub.example.com/members.xml',
        title: 'Hub Members Stream',
        format: 'rss' as const,
        items: [
          {
            title: 'Member Story',
            link: 'https://hub.example.com/posts/1',
            guid: 'member-1',
          },
        ],
      };
      const crossOriginStream = {
        success: true as const,
        httpStatus: 200,
        subscriptionUrl: 'https://cdn-public.example.com/public.xml',
        title: 'Public CDN Stream',
        format: 'atom' as const,
        items: [
          {
            title: 'Public Story',
            link: 'https://cdn-public.example.com/posts/1',
            guid: 'public-1',
          },
        ],
      };

      fetcherMocks.fetchFeed.mockResolvedValueOnce({
        ...sameOriginStream,
        discoveredFeeds: [
          {
            url: 'https://hub.example.com/members.xml',
            format: 'rss',
            fetchResult: sameOriginStream,
          },
          {
            url: 'https://cdn-public.example.com/public.xml',
            format: 'atom',
            fetchResult: crossOriginStream,
          },
        ],
      });

      // Step 1: Multi-stream discovery with embedded URL credentials on hub.example.com caches same-origin with auth and cross-origin without auth
      const discoverRes = await PATCH(
        requestEvent(
          'PATCH',
          {
            url: `https://${hubCreds}@hub.example.com/`,
            discover: true,
          },
          { id: 'feed-cross-confirm' },
        ),
      );
      expect(discoverRes.status).toBe(200);
      const discoverBody = (await discoverRes.json()) as {
        candidates: Array<{ url: string }>;
      };
      expect(discoverBody.candidates.map((c) => c.url)).toEqual([
        'https://hub.example.com/members.xml',
        'https://cdn-public.example.com/public.xml',
      ]);
      expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);

      // Step 2 (AC1): Confirming cross-origin candidate hits unauthenticated previewStreamCache (0 extra fetches) and clears stored secrets
      const confirmCrossRes = await PATCH(
        requestEvent(
          'PATCH',
          {
            url: 'https://cdn-public.example.com/public.xml',
            discover: false,
            origin_url: 'https://hub.example.com',
            auth_username: hubUser,
            auth_password: hubPass,
          },
          { id: 'feed-cross-confirm' },
        ),
      );
      expect(confirmCrossRes.status).toBe(200);
      expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);
      const crossRow = db
        .prepare(
          'SELECT url, auth_username, auth_password, cookie_header FROM feeds WHERE id = ?',
        )
        .get('feed-cross-confirm') as {
        url: string;
        auth_username: string;
        auth_password: string;
        cookie_header: string;
      };
      expect(crossRow).toEqual({
        url: 'https://cdn-public.example.com/public.xml',
        auth_username: '',
        auth_password: '',
        cookie_header: '',
      });

      // Step 3 (AC2): Confirming same-origin candidate from embedded-credential URL edit hits authenticated previewStreamCache and saves encrypted credentials
      const confirmSameRes = await PATCH(
        requestEvent(
          'PATCH',
          {
            url: 'https://hub.example.com/members.xml',
            discover: false,
            origin_url: 'https://hub.example.com',
            auth_username: hubUser,
            auth_password: hubPass,
          },
          { id: 'feed-same-confirm' },
        ),
      );
      expect(confirmSameRes.status).toBe(200);
      expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);
      const sameRow = db
        .prepare(
          'SELECT url, auth_username, auth_password, cookie_header FROM feeds WHERE id = ?',
        )
        .get('feed-same-confirm') as {
        url: string;
        auth_username: string;
        auth_password: string;
        cookie_header: string;
      };
      expect(sameRow.url).toBe('https://hub.example.com/members.xml');
      expect(sameRow.auth_username).toBe(hubUser);
      expect(sameRow.auth_password).not.toBe(hubPass);
      expect(revealFeedSecret(sameRow.auth_password)).toBe(hubPass);
      expect(sameRow.cookie_header).toBe('');

      // Step 4 (Req 4): Uncached cross-origin candidate strips explicit, embedded, and stored secrets BEFORE fetchFeed and clears stored secrets on save
      const leakCreds = ['leak-user', 'leak-pass'].join(':');
      fetcherMocks.fetchFeed.mockResolvedValueOnce({
        success: true,
        httpStatus: 200,
        subscriptionUrl: 'https://untrusted-cdn.example.com/live.xml',
        title: 'Untrusted CDN Live',
        format: 'rss',
        items: [],
      });
      const uncachedCrossRes = await PATCH(
        requestEvent(
          'PATCH',
          {
            url: `https://${leakCreds}@untrusted-cdn.example.com/live.xml`,
            discover: false,
            origin_url: 'https://hub.example.com',
            auth_username: 'explicit-user',
            auth_password: ['explicit', 'pass'].join('-'),
            cookie_header: 'sid=explicit-cookie',
          },
          { id: 'feed-cross-uncached' },
        ),
      );
      expect(uncachedCrossRes.status).toBe(200);
      expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(2);
      expect(fetcherMocks.fetchFeed.mock.calls[1]?.[0]).toBe(
        'https://untrusted-cdn.example.com/live.xml',
      );
      const uncachedCrossOpts = fetcherMocks.fetchFeed.mock.calls[1]?.[1] as
        Record<string, unknown> | undefined;
      expect(uncachedCrossOpts?.authorization).toBeUndefined();
      expect(uncachedCrossOpts?.cookie).toBeUndefined();
      expect(
        db
          .prepare(
            'SELECT url, auth_username, auth_password, cookie_header FROM feeds WHERE id = ?',
          )
          .get('feed-cross-uncached'),
      ).toEqual({
        url: 'https://untrusted-cdn.example.com/live.xml',
        auth_username: '',
        auth_password: '',
        cookie_header: '',
      });
    } finally {
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('serves cached candidates on repeat PATCH /api/feeds/[id] discover:true for self-linked pages and enforces redirectedFromUrl duplicate checks with excludeFeedId', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue(
      'https://proxy.example.workers.dev',
    );

    db.prepare(
      `INSERT INTO feeds (id, url, redirected_from_url, title, category, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'feed-editing',
      'https://self-edit.example.com/',
      'https://legacy-self-edit.example.com/rss.xml',
      'Currently Edited Feed',
      'Tech',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO feeds (id, url, redirected_from_url, title, category, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'feed-other',
      'https://other-canonical.example.com/feed.xml',
      'https://other-legacy.example.com/old.xml',
      'Other Subscribed Feed',
      'Tech',
      now,
      now,
    );

    const selfResult = {
      success: true as const,
      httpStatus: 200,
      subscriptionUrl: 'https://self-edit.example.com/',
      title: 'Self Edit Main',
      format: 'rss' as const,
      items: [],
    };
    const collidingResult = {
      success: true as const,
      httpStatus: 200,
      subscriptionUrl: 'https://cdn-other.example.com/new.xml',
      title: 'Colliding Via RedirectedFrom',
      format: 'rss' as const,
      items: [],
    };
    const freshResult = {
      success: true as const,
      httpStatus: 200,
      subscriptionUrl: 'https://self-edit.example.com/podcast.xml',
      title: 'Podcast Stream',
      format: 'rss' as const,
      items: [],
    };

    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      ...selfResult,
      discoveredFeeds: [
        {
          url: 'https://self-edit.example.com/',
          format: 'rss',
          fetchResult: selfResult,
        },
        {
          url: 'https://cdn-other.example.com/new.xml',
          redirectedFromUrl: 'https://other-legacy.example.com/old.xml',
          format: 'rss',
          fetchResult: collidingResult,
        },
        {
          url: 'https://self-edit.example.com/podcast.xml',
          format: 'rss',
          fetchResult: freshResult,
        },
      ],
    });

    const firstRes = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'https://self-edit.example.com/directory', discover: true },
        { id: 'feed-editing' },
      ),
    );
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as {
      candidates: Array<{ url: string; alreadySubscribed?: boolean }>;
    };
    expect(firstBody.candidates).toEqual([
      expect.objectContaining({
        url: 'https://self-edit.example.com/',
        alreadySubscribed: false,
      }),
      expect.objectContaining({
        url: 'https://cdn-other.example.com/new.xml',
        alreadySubscribed: true,
      }),
      expect.objectContaining({
        url: 'https://self-edit.example.com/podcast.xml',
        alreadySubscribed: false,
      }),
    ]);
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);

    // Repeat PATCH with discover:true on self-linked hub hits previewDiscoveryCache and returns { candidates }
    const secondRes = await PATCH(
      requestEvent(
        'PATCH',
        { url: 'https://self-edit.example.com/directory', discover: true },
        { id: 'feed-editing' },
      ),
    );
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as {
      candidates: Array<{ url: string; alreadySubscribed?: boolean }>;
    };
    expect(secondBody.candidates).toHaveLength(3);
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);

    // Confirming Candidate 2 returns HTTP 409 because its cached redirectedFromUrl matches feed-other.redirected_from_url
    const collisionConfirm = await PATCH(
      requestEvent(
        'PATCH',
        {
          url: 'https://cdn-other.example.com/new.xml',
          discover: false,
        },
        { id: 'feed-editing' },
      ),
    );
    expect(collisionConfirm.status).toBe(409);
    expect(await collisionConfirm.json()).toEqual({
      error: 'Feed URL already exists',
      field: 'url',
    });
    expect(fetcherMocks.fetchFeed).toHaveBeenCalledTimes(1);
  });

  it('runs forced follow-ups from dispatchFeedRefresh, POST /api/feeds/batch, and PATCH /api/feeds/[id] after unforced exhaustion and reports completed status in GET /api/feeds/[id]/refresh', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { enqueueFeedFetch, getJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { PATCH } = await import('./[id]/+server');
    const { GET: getRefresh, POST: postRefresh } =
      await import('./[id]/refresh/+server');
    const { POST: postBatch } = await import('./batch/+server');

    const db = getDb();
    const now = Date.now();
    proxyMocks.hasConfiguredProxy.mockReturnValue(true);
    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue(
      'https://proxy.example',
    );

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, error_count, created_at, updated_at)
       VALUES ('api-followup-refresh', 'https://followup-refresh.example/rss', 'Refresh Followup', 1, 9, ?, ?),
              ('api-followup-batch', 'https://followup-batch.example/rss', 'Batch Followup', 1, 9, ?, ?),
              ('api-followup-patch', 'https://followup-patch.example/rss', 'Patch Followup', 1, 9, ?, ?),
              ('api-proxy-supersede', 'https://proxy-sup.example/rss', 'Proxy Supersede', 1, 10, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now);

    const runExhaustThenRecoverScenario = async (
      feedId: string,
      triggerFollowUp: () => Promise<Response>,
      expectedOriginalStatus: 'failed' | 'completed' = 'failed',
    ) => {
      let releaseUnforced!: () => void;
      const entered = new Promise<void>((resolve) => {
        fetcherMocks.fetchFeed
          .mockImplementationOnce(async () => {
            resolve();
            await new Promise<void>((r) => {
              releaseUnforced = r;
            });
            return {
              success: false,
              items: [],
              httpStatus: 500,
              error: 'HTTP 500 Upstream Error',
            };
          })
          .mockResolvedValueOnce({
            success: true,
            httpStatus: 200,
            subscriptionUrl: `https://${feedId}.example/rss`,
            title: `${feedId} Recovered`,
            items: [
              {
                guid: `${feedId}-item-1`,
                url: `https://${feedId}.example/item-1`,
                title: 'Recovered Item',
                categories: [],
              },
            ],
          });
      });

      const unforced = enqueueFeedFetch(feedId, { now });
      db.prepare('UPDATE jobs SET attempts = 3 WHERE id = ?').run(unforced.id);
      const worker = runDueJobs({ maxJobs: 1, jobId: unforced.id });
      await entered;

      const apiRes = await triggerFollowUp();
      expect(apiRes.status).toBeLessThan(300);

      releaseUnforced();
      await worker;
      await runDueJobs({ maxJobs: 4 });

      expect(getJob(unforced.id)?.status).toBe(expectedOriginalStatus);
      const refreshStatusRes = await getRefresh(
        requestEvent('GET', undefined, { id: feedId }),
      );
      expect(refreshStatusRes.status).toBe(200);
      const refreshBody = (await refreshStatusRes.json()) as {
        job: { id: string; status: string };
      };
      expect(refreshBody.job.id).not.toBe(unforced.id);
      expect(refreshBody.job.status).toBe('completed');
      expect(
        db
          .prepare(
            'SELECT error_count, poll_suspended_reason, last_fetch_status FROM feeds WHERE id = ?',
          )
          .get(feedId),
      ).toEqual({
        error_count: 0,
        poll_suspended_reason: null,
        last_fetch_status: 'success',
      });
    };

    // 1. dispatchFeedRefresh (POST /api/feeds/[id]/refresh)
    await runExhaustThenRecoverScenario('api-followup-refresh', async () =>
      postRefresh(
        requestEvent('POST', undefined, { id: 'api-followup-refresh' }),
      ),
    );

    // 2. POST /api/feeds/batch (action: 'retry')
    await runExhaustThenRecoverScenario('api-followup-batch', async () =>
      postBatch(
        requestEvent('POST', {
          action: 'retry',
          feedIds: ['api-followup-batch'],
        }),
      ),
    );

    // 3. PATCH /api/feeds/[id] (re-enabling / recovering feed via auth config edit supersedes stale fetch)
    await runExhaustThenRecoverScenario(
      'api-followup-patch',
      async () => {
        db.prepare(
          "UPDATE feeds SET poll_suspended_reason = 'error_limit' WHERE id = ?",
        ).run('api-followup-patch');
        return PATCH(
          requestEvent(
            'PATCH',
            { auth_username: 'updated-user' },
            { id: 'api-followup-patch' },
          ),
        );
      },
      'completed',
    );

    // 4. PATCH /api/feeds/[id] changing use_proxy supersedes failed retryAt floor so retry schedules immediately
    const retryDeadline = Date.now() + 300_000;
    db.prepare(
      "UPDATE feeds SET poll_suspended_reason = 'error_limit' WHERE id = ?",
    ).run('api-proxy-supersede');
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES ('proxy-failed-429', 'feed_fetch', 'failed', ?, ?, 'HTTP 429', 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'api-proxy-supersede' }),
      JSON.stringify({ retryAt: retryDeadline }),
      Date.now(),
      Date.now(),
    );
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://proxy-sup.example/rss',
      title: 'Proxy Recovered',
      items: [],
    });
    const patchProxyRes = await PATCH(
      requestEvent('PATCH', { use_proxy: true }, { id: 'api-proxy-supersede' }),
    );
    expect(patchProxyRes.status).toBe(200);
    await runDueJobs({ maxJobs: 4 });
    const proxyStatusRes = await getRefresh(
      requestEvent('GET', undefined, { id: 'api-proxy-supersede' }),
    );
    expect(
      ((await proxyStatusRes.json()) as { job: { status: string } }).job.status,
    ).toBe('completed');
  });

  it('cancels active fetch logs and supersedes forced fetches on auth edits so stale 401 does not overwrite reset health state', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const { enqueueFeedFetch, getJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();
    const feedId = 'feed-auth-inflight-401';

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, error_count, last_error, last_http_status, last_fetch_status, created_at, updated_at
      ) VALUES (?, ?, ?, 1, 2, 'Previous 401', 401, 'error', ?, ?)`,
    ).run(
      feedId,
      'https://auth-inflight.example/rss',
      'Auth Inflight',
      now,
      now,
    );

    let releaseStale401!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale401 = resolve;
    });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });

    fetcherMocks.fetchFeed
      .mockImplementationOnce(async () => {
        enteredResolve();
        await staleGate;
        return {
          success: false,
          items: [],
          httpStatus: 401,
          error: 'HTTP 401 Unauthorized',
        };
      })
      .mockResolvedValueOnce({
        success: true,
        httpStatus: 200,
        subscriptionUrl: 'https://auth-inflight.example/rss',
        title: 'Auth Inflight',
        items: [],
      })
      .mockResolvedValueOnce({
        success: true,
        httpStatus: 200,
        subscriptionUrl: 'https://auth-inflight.example/rss',
        title: 'Auth Inflight',
        items: [
          {
            guid: 'auth-item-1',
            url: 'https://auth-inflight.example/item-1',
            title: 'Authenticated Item',
            categories: [],
          },
        ],
      });

    const activeForced = enqueueFeedFetch(feedId, { force: true, now });
    const initialRun = runDueJobs({ now, maxJobs: 1 });
    await entered;

    let followUpJobId!: string;
    try {
      const patchRes = await PATCH(
        requestEvent(
          'PATCH',
          { auth_username: 'new-user', auth_password: 'new-password' },
          { id: feedId },
        ),
      );
      expect(patchRes.status).toBe(200);

      // Active fetch log was canceled
      const activeLogs = db
        .prepare(
          "SELECT status FROM feed_fetch_logs WHERE feed_id = ? AND status = 'fetching'",
        )
        .all(feedId);
      expect(activeLogs).toHaveLength(0);

      // Follow-up job is queued with supersedeProcessing: true (not dropped behind forced processing job)
      const queued = db
        .prepare(
          "SELECT id, payload FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = ?",
        )
        .all(feedId) as Array<{ id: string; payload: string }>;
      expect(queued).toHaveLength(1);
      followUpJobId = queued[0].id;
      expect(JSON.parse(queued[0].payload)).toMatchObject({
        feedId,
        force: true,
        supersedeProcessing: true,
      });
    } finally {
      releaseStale401();
    }

    await initialRun;

    // Stale 401 must not overwrite the reset error/health state
    expect(
      db
        .prepare(
          'SELECT error_count, last_error, last_http_status, last_fetch_status FROM feeds WHERE id = ?',
        )
        .get(feedId),
    ).toEqual({
      error_count: 0,
      last_error: null,
      last_http_status: null,
      last_fetch_status: 'never',
    });
    expect(getJob(activeForced.id)?.status).toBe('completed');

    // Follow-up job runs immediately and succeeds
    await runDueJobs({ now: Date.now(), maxJobs: 1 });
    expect(getJob(followUpJobId)?.status).toBe('completed');
    expect(
      db
        .prepare(
          'SELECT error_count, last_error, last_fetch_status FROM feeds WHERE id = ?',
        )
        .get(feedId),
    ).toEqual({
      error_count: 0,
      last_error: '',
      last_fetch_status: 'success',
    });
  });

  it('clears failed 429 retryAt floors on auth and unreadable-credential recovery edits while preserving them on standalone resumedSuspended edits', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();
    const retryDeadline = now + 300_000;

    // 1. Auth/credential edit clears unexpired failed 429 retryAt floor
    const authFeedId = 'feed-auth-clear-429';
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, poll_suspended_reason, created_at, updated_at
      ) VALUES (?, ?, ?, 1, 'error_limit', ?, ?)`,
    ).run(authFeedId, 'https://auth-429.example/rss', 'Auth 429', now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES ('auth-failed-429', 'feed_fetch', 'failed', ?, ?, 'HTTP 429', 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: authFeedId }),
      JSON.stringify({ retryAt: retryDeadline }),
      now,
      now,
    );
    fetcherMocks.fetchFeed
      .mockResolvedValueOnce({
        success: true,
        httpStatus: 200,
        subscriptionUrl: 'https://auth-429.example/rss',
        title: 'Auth 429',
        items: [],
      })
      .mockResolvedValueOnce({
        success: true,
        httpStatus: 200,
        subscriptionUrl: 'https://auth-429.example/rss',
        title: 'Auth 429',
        items: [],
      });

    const authPatchRes = await PATCH(
      requestEvent(
        'PATCH',
        { auth_username: 'fresh-user' },
        { id: authFeedId },
      ),
    );
    expect(authPatchRes.status).toBe(200);

    const authFailedRow = db
      .prepare('SELECT result FROM jobs WHERE id = ?')
      .get('auth-failed-429') as { result: string };
    expect(JSON.parse(authFailedRow.result)).toMatchObject({
      reason: 'superseded',
    });

    const authQueuedJob = db
      .prepare(
        "SELECT id, scheduled_at, payload FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = ?",
      )
      .get(authFeedId) as {
      id: string;
      scheduled_at: number | null;
      payload: string;
    };
    expect(authQueuedJob.scheduled_at).not.toBeNull();
    expect(authQueuedJob.scheduled_at!).toBeLessThan(retryDeadline);
    expect(JSON.parse(authQueuedJob.payload)).toMatchObject({
      feedId: authFeedId,
      force: true,
      supersedeProcessing: true,
    });
    await runDueJobs({ now: Date.now(), maxJobs: 1 });
    expect(
      (
        db
          .prepare('SELECT status FROM jobs WHERE id = ?')
          .get(authQueuedJob.id) as { status: string }
      ).status,
    ).toBe('completed');

    // 2. Unreadable-credential recovery edit clears unexpired failed 429 retryAt floor
    const unreadableFeedId = 'feed-unreadable-clear-429';
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, poll_suspended_reason, auth_password, created_at, updated_at
      ) VALUES (?, ?, ?, 1, 'credentials_unreadable', 'v1:bad:ciphertext', ?, ?)`,
    ).run(
      unreadableFeedId,
      'https://unreadable-429.example/rss',
      'Unreadable 429',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES ('unreadable-failed-429', 'feed_fetch', 'failed', ?, ?, 'HTTP 429', 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: unreadableFeedId }),
      JSON.stringify({ retryAt: retryDeadline }),
      now,
      now,
    );
    fetcherMocks.fetchFeed
      .mockResolvedValueOnce({
        success: true,
        httpStatus: 200,
        subscriptionUrl: 'https://unreadable-429.example/rss',
        title: 'Unreadable 429',
        items: [],
      })
      .mockResolvedValueOnce({
        success: true,
        httpStatus: 200,
        subscriptionUrl: 'https://unreadable-429.example/rss',
        title: 'Unreadable 429',
        items: [],
      });

    const unreadablePatchRes = await PATCH(
      requestEvent(
        'PATCH',
        { clear_auth_password: true },
        { id: unreadableFeedId },
      ),
    );
    expect(unreadablePatchRes.status).toBe(200);

    const unreadableFailedRow = db
      .prepare('SELECT result FROM jobs WHERE id = ?')
      .get('unreadable-failed-429') as { result: string };
    expect(JSON.parse(unreadableFailedRow.result)).toMatchObject({
      reason: 'superseded',
    });

    const unreadableQueuedJob = db
      .prepare(
        "SELECT id, scheduled_at, payload FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = ?",
      )
      .get(unreadableFeedId) as {
      id: string;
      scheduled_at: number | null;
      payload: string;
    };
    expect(unreadableQueuedJob.scheduled_at).not.toBeNull();
    expect(unreadableQueuedJob.scheduled_at!).toBeLessThan(retryDeadline);
    expect(JSON.parse(unreadableQueuedJob.payload)).toMatchObject({
      feedId: unreadableFeedId,
      force: true,
      supersedeProcessing: true,
    });
    await runDueJobs({ now: Date.now(), maxJobs: 1 });
    expect(
      (
        db
          .prepare('SELECT status FROM jobs WHERE id = ?')
          .get(unreadableQueuedJob.id) as { status: string }
      ).status,
    ).toBe('completed');

    // 3. Standalone resumedSuspended edit without config changes preserves failed 429 retryAt floor
    const resumeFeedId = 'feed-resume-keep-429';
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, poll_suspended_reason, created_at, updated_at
      ) VALUES (?, ?, ?, 1, 'error_limit', ?, ?)`,
    ).run(
      resumeFeedId,
      'https://resume-429.example/rss',
      'Resume 429',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES ('resume-failed-429', 'feed_fetch', 'failed', ?, ?, 'HTTP 429', 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: resumeFeedId }),
      JSON.stringify({ retryAt: retryDeadline }),
      now,
      now,
    );
    fetcherMocks.fetchFeed.mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      subscriptionUrl: 'https://resume-429.example/rss',
      title: 'Resume 429',
      items: [],
    });

    const resumePatchRes = await PATCH(
      requestEvent('PATCH', { enabled: true }, { id: resumeFeedId }),
    );
    expect(resumePatchRes.status).toBe(200);

    const resumeFailedRow = db
      .prepare('SELECT result FROM jobs WHERE id = ?')
      .get('resume-failed-429') as { result: string };
    expect(JSON.parse(resumeFailedRow.result)).toEqual({
      retryAt: retryDeadline,
    });

    const resumeQueuedJob = db
      .prepare(
        "SELECT id, scheduled_at, payload FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = ?",
      )
      .get(resumeFeedId) as {
      id: string;
      scheduled_at: number | null;
      payload: string;
    };
    expect(resumeQueuedJob.scheduled_at).toBeGreaterThanOrEqual(retryDeadline);
    expect(JSON.parse(resumeQueuedJob.payload)).not.toHaveProperty(
      'supersedeProcessing',
    );
  });

  it('executes bounded O(1) SQLite queries on PATCH /api/feeds/[id] selector and reload_articles edits without per-article N+1 loops', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, use_proxy, fetch_full_text, css_selector, remove_selector, created_at, updated_at
      ) VALUES ('patch-qcount-feed', 'https://qcount.example/rss', 'Query Count Feed', 1, 0, 1, '', '', ?, ?)`,
    ).run(now, now);

    const insArticle = db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, created_at, updated_at
      ) VALUES (?, 'patch-qcount-feed', ?, ?, 'Stub', '<p>Stub</p>', 'summary', 0, 0, 0, ?, ?, ?, ?)`,
    );
    const insSettledJob = db.prepare(
      `INSERT INTO jobs (
        id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at
      ) VALUES (?, 'article_crawl', 'failed', ?, '{"retryable":true}', 'timeout', 2, 2, ?, ?, ?)`,
    );
    for (let i = 0; i < 35; i++) {
      const artId = `patch-qcount-art-${i}`;
      const ts = now - i * 1000;
      insArticle.run(
        artId,
        `https://qcount.example/p/${i}`,
        `Item ${i}`,
        ts,
        ts,
        ts,
        ts,
      );
      insSettledJob.run(
        `patch-qcount-job-${i}`,
        JSON.stringify({ articleId: artId, feedId: 'patch-qcount-feed' }),
        ts - 600_000,
        ts - 600_000,
        ts - 600_000,
      );
    }
    db.exec('ANALYZE');

    const countQueries = async (run: () => Promise<Response> | Response) => {
      let statements = 0;
      const executedSql: string[] = [];
      const origPrepare = db.prepare.bind(db);
      const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
        const stmt = origPrepare(sql);
        return new Proxy(stmt, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (
              typeof val === 'function' &&
              (prop === 'run' || prop === 'get' || prop === 'all')
            ) {
              return (...args: unknown[]) => {
                statements += 1;
                executedSql.push(sql);
                return (val as (...a: unknown[]) => unknown).apply(
                  target,
                  args,
                );
              };
            }
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
      }) as typeof db.prepare);
      try {
        const res = await run();
        return { res, statements, executedSql };
      } finally {
        spy.mockRestore();
      }
    };

    // 1. css_selector edit queues 25 crawls in < 20 SQLite statements (down from 110-204)
    const cssRun = await countQueries(() =>
      PATCH(
        requestEvent(
          'PATCH',
          { css_selector: 'article.main-body' },
          { id: 'patch-qcount-feed' },
        ),
      ),
    );
    expect(cssRun.res.status).toBe(200);
    const cssBody = (await cssRun.res.json()) as {
      queuedCrawls: number;
      health: { crawlPendingCount: number };
    };
    expect(cssBody.queuedCrawls).toBe(25);
    expect(cssBody.health.crawlPendingCount).toBe(25);
    expect(cssRun.statements).toBeLessThan(20);
    expect(
      cssRun.executedSql.some((s) => s.includes('PRAGMA table_info(feeds)')),
    ).toBe(false);

    // 2. remove_selector edit queues 25 forceOverwrite crawls in < 20 SQLite statements
    const removeRun = await countQueries(() =>
      PATCH(
        requestEvent(
          'PATCH',
          { remove_selector: '.ad-slot, .promo-footer' },
          { id: 'patch-qcount-feed' },
        ),
      ),
    );
    expect(removeRun.res.status).toBe(200);
    expect(
      ((await removeRun.res.json()) as { queuedCrawls: number }).queuedCrawls,
    ).toBe(25);
    expect(removeRun.statements).toBeLessThan(20);

    // 3. reload_articles edit queues 25 forceOverwrite crawls in < 20 SQLite statements
    const reloadRun = await countQueries(() =>
      PATCH(
        requestEvent(
          'PATCH',
          { reload_articles: true },
          { id: 'patch-qcount-feed' },
        ),
      ),
    );
    expect(reloadRun.res.status).toBe(200);
    expect(
      ((await reloadRun.res.json()) as { queuedCrawls: number }).queuedCrawls,
    ).toBe(25);
    expect(reloadRun.statements).toBeLessThan(20);
  });

  it('stamps prior jobs, clears stub tombstones, strips 30 crawled items across 25 immediate + backfill waves on remove_selector edits, protects saved items, and restores unstripped content on clear', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const archiveMod = await import('#lib/server/archive.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text, css_selector, remove_selector, created_at, updated_at
      ) VALUES ('feed-rm-30', 'https://93.184.216.34/feed-30.xml', 'Thirty Item Feed', 'Tech', 1, 0, 1, '', '', ?, ?)`,
    ).run(now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, summary, content, body_origin, read, saved, published_at, fetched_at, created_at, updated_at
      ) VALUES (?, 'feed-rm-30', ?, ?, ?, 'Short teaser.', ?, ?, 0, ?, ?, ?, ?, ?)`,
    );
    const insertLegacyCompleted = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES (?, 'article_crawl', 'completed', ?, '{"status":"upgraded","upgraded":true}', 1, 3, ?, ?)`,
    );

    const clutteredCrawledHtml = (idx: number) =>
      `<article><p>${`Editorial analysis paragraph ${idx} covering distributed storage replication. `.repeat(4)}</p><div class="sponsor-banner"><p>Sponsored placement block ${idx} that should be removed when remove_selector is active.</p></div></article>`;

    for (let i = 1; i <= 30; i++) {
      const rankTs = now - i * 1_000;
      const artId = `art-rm-${String(i).padStart(2, '0')}`;
      insertArticle.run(
        artId,
        `guid-${i}`,
        `https://93.184.216.34/posts/${i}`,
        `Story ${i}`,
        clutteredCrawledHtml(i),
        'crawled',
        0,
        rankTs,
        rankTs,
        rankTs,
        rankTs,
      );
      // Seed legacy unstamped completed payloads to verify stampLegacyCrawlJobSettingsForFeed runs on remove_selector edit
      insertLegacyCompleted.run(
        `job-legacy-${i}`,
        JSON.stringify({ articleId: artId, feedId: 'feed-rm-30' }),
        rankTs,
        rankTs,
      );
    }

    // Seed saved non-empty article (must NOT be overwritten) + saved empty stub with permanent failed tombstone (must be retried)
    insertArticle.run(
      'art-saved-protected',
      'guid-saved-full',
      'https://93.184.216.34/posts/saved-full',
      'Saved Bookmark',
      '<p>Protected user-saved snapshot with sponsor-banner text preserved verbatim.</p>',
      'crawled',
      1,
      now + 5_000,
      now + 5_000,
      now + 5_000,
      now + 5_000,
    );
    insertArticle.run(
      'art-saved-empty-stub',
      'guid-saved-empty',
      'https://93.184.216.34/posts/saved-empty',
      'Saved Empty Stub',
      '',
      'empty',
      1,
      now - 40_000,
      now - 40_000,
      now - 40_000,
      now - 40_000,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES ('job-saved-stub-fail', 'article_crawl', 'failed', ?, '{"permanent":true,"retryable":false,"httpStatus":404}', 'HTTP 404', 3, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-saved-empty-stub',
        feedId: 'feed-rm-30',
      }),
      now - 30_000,
      now - 30_000,
    );

    const crawlSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url, _proxy, cssSel, removeSel) => {
        const match = /(\d+|saved-empty)$/.exec(url);
        const label = match ? match[1] : 'x';
        const effectiveRemove =
          typeof removeSel === 'string'
            ? removeSel
            : removeSel && typeof removeSel === 'object'
              ? removeSel.removeSelector
              : undefined;
        const cleanBody = `<p>${`Editorial analysis paragraph ${label} covering distributed storage replication. `.repeat(3)}</p>`;
        const unstrippedBody = `${cleanBody}<div class="sponsor-banner"><p>Sponsored placement block ${label} restored when remove_selector is cleared.</p></div>`;
        return {
          title: `Story ${label}`,
          content: effectiveRemove ? cleanBody : unstrippedBody,
          ...(cssSel ? { selectorMatched: true } : {}),
          ...(effectiveRemove ? { removedSelectorMatched: true } : {}),
        };
      });

    try {
      // 1. Edit remove_selector -> stamps legacy jobs on ranks 26..30, clears failed stub tombstone, queues 25 immediate forceOverwrite jobs with all 3 settings stamped
      const setRes = await PATCH(
        requestEvent(
          'PATCH',
          { remove_selector: '.sponsor-banner' },
          { id: 'feed-rm-30' },
        ),
      );
      expect(setRes.status).toBe(200);
      expect((await setRes.json()).queuedCrawls).toBe(25);

      expect(
        db
          .prepare("SELECT status FROM jobs WHERE id = 'job-saved-stub-fail'")
          .get(),
      ).toBeUndefined();

      const queuedPayloads = db
        .prepare(
          "SELECT payload FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
        )
        .pluck()
        .all() as string[];
      expect(queuedPayloads).toHaveLength(25);
      for (const raw of queuedPayloads) {
        expect(JSON.parse(raw)).toEqual({
          articleId: expect.stringMatching(/^art-rm-(0[1-9]|1\d|2[0-5])$/),
          feedId: 'feed-rm-30',
          articleUrl: expect.stringMatching(
            /^https:\/\/93\.184\.216\.34\/posts\/\d+$/,
          ),
          cssSelector: '',
          removeSelector: '.sponsor-banner',
          urlRewriteRules: '',
          useProxy: false,
          forceOverwrite: true,
        });
      }

      // Ranks 26..30 settled jobs were stamped with previous settings (removeSelector: '') rather than left unstamped
      const rank30Settled = db
        .prepare("SELECT status, payload FROM jobs WHERE id = 'job-legacy-30'")
        .get() as { status: string; payload: string };
      expect(rank30Settled.status).toBe('completed');
      expect(JSON.parse(rank30Settled.payload)).toEqual({
        articleId: 'art-rm-30',
        feedId: 'feed-rm-30',
        cssSelector: '',
        removeSelector: '',
        urlRewriteRules: '',
        useProxy: false,
      });

      // Drain immediate 25 items, then drain remaining ranks 26..30 + saved empty stub via enqueueArticleCrawlBackfill inside runDueJobs
      await runDueJobs({ types: ['article_crawl'], maxJobs: 40 });
      await runDueJobs({ types: ['article_crawl'], maxJobs: 20 });

      const strippedUnread = db
        .prepare(
          "SELECT id, content FROM articles WHERE feed_id = 'feed-rm-30' AND saved = 0 ORDER BY id",
        )
        .all() as Array<{ id: string; content: string }>;
      expect(strippedUnread).toHaveLength(30);
      for (const row of strippedUnread) {
        expect(row.content).not.toContain('Sponsored placement block');
        expect(row.content).toContain('Editorial analysis paragraph');
      }

      // Saved non-empty bookmark remained untouched, while saved empty stub was populated!
      expect(
        db
          .prepare('SELECT content FROM articles WHERE id = ?')
          .pluck()
          .get('art-saved-protected'),
      ).toBe(
        '<p>Protected user-saved snapshot with sponsor-banner text preserved verbatim.</p>',
      );
      expect(
        db
          .prepare('SELECT content FROM articles WHERE id = ?')
          .pluck()
          .get('art-saved-empty-stub'),
      ).toContain('Editorial analysis paragraph saved-empty');

      // 2. Combined css_selector + remove_selector + use_proxy edit stamps all three settings with zero wildcards
      proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue(
        'https://proxy.example',
      );
      const combinedRes = await PATCH(
        requestEvent(
          'PATCH',
          {
            css_selector: 'article.story',
            remove_selector: '.sponsor-banner, .newsletter',
            use_proxy: true,
          },
          { id: 'feed-rm-30' },
        ),
      );
      expect(combinedRes.status).toBe(200);
      const sampleCombinedPayload = db
        .prepare(
          "SELECT payload FROM jobs WHERE type = 'article_crawl' AND status = 'queued' LIMIT 1",
        )
        .pluck()
        .get() as string;
      expect(JSON.parse(sampleCombinedPayload)).toMatchObject({
        feedId: 'feed-rm-30',
        cssSelector: 'article.story',
        removeSelector: '.sponsor-banner, .newsletter',
        useProxy: true,
        forceOverwrite: true,
      });
      await runDueJobs({ types: ['article_crawl'], maxJobs: 40 });
      await runDueJobs({ types: ['article_crawl'], maxJobs: 20 });

      // 3. Clearing remove_selector back to '' queues forceOverwrite: true crawls and restores unstripped publisher content across all 30 unread items
      const clearRmRes = await PATCH(
        requestEvent(
          'PATCH',
          { css_selector: '', remove_selector: '', use_proxy: false },
          { id: 'feed-rm-30' },
        ),
      );
      expect(clearRmRes.status).toBe(200);
      expect((await clearRmRes.json()).queuedCrawls).toBe(25);

      await runDueJobs({ types: ['article_crawl'], maxJobs: 40 });
      await runDueJobs({ types: ['article_crawl'], maxJobs: 20 });

      const restoredUnread = db
        .prepare(
          "SELECT id, content FROM articles WHERE feed_id = 'feed-rm-30' AND saved = 0 ORDER BY id",
        )
        .all() as Array<{ id: string; content: string }>;
      expect(restoredUnread).toHaveLength(30);
      for (const row of restoredUnread) {
        expect(row.content).toContain(
          'restored when remove_selector is cleared',
        );
      }
    } finally {
      crawlSpy.mockRestore();
      proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue(undefined);
    }
  });

  it('falls back to Readability or returns HTTP 422 in POST /api/feeds/[id]/preview-selector on <nav>, [hidden], or <20-char matches with zero SQLite writes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: previewPost } =
      await import('./[id]/preview-selector/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, fetch_full_text, created_at, updated_at
      ) VALUES ('feed-preview-unify', 'https://93.184.216.34/rss.xml', 'Preview Unify Feed', 1, 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at
      ) VALUES ('art-preview-1', 'feed-preview-unify', 'g-prev-1', 'https://93.184.216.34/posts/preview-1', 'Preview Target', 'Teaser', '<p>Teaser</p>', ?, ?, ?)`,
    ).run(now, now, now);

    let htmlPayload = `<!doctype html><html><head><title>Preview Target</title></head><body>
      <nav class="top-nav"><a href="/a">Alpha navigation link</a> <a href="/b">Bravo navigation link</a> <a href="/c">Charlie navigation link</a></nav>
      <div class="hidden-banner" hidden><p>This hidden block has plenty of characters over twenty but is hidden in the DOM.</p></div>
      <span class="tiny-kicker">Too short</span>
      <article class="real-story">
        <h1>Preview Target</h1>
        <p>${'Substantial Readability body prose explaining compiler register allocation in production systems. '.repeat(4)}</p>
        <aside class="inline-promo"><p>Remove this inline promo block.</p></aside>
      </article>
    </body></html>`;

    const fetchMock = vi.fn(
      async () =>
        new Response(htmlPayload, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const origPrepare = db.prepare.bind(db);
    const writeSql: string[] = [];
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run') {
            return (...args: unknown[]) => {
              writeSql.push(sql);
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    try {
      for (const badSelector of [
        'nav.top-nav',
        '.hidden-banner',
        '.tiny-kicker',
      ]) {
        const res = await previewPost(
          requestEvent(
            'POST',
            {
              article_id: 'art-preview-1',
              css_selector: badSelector,
              remove_selector: '.inline-promo',
            },
            { id: 'feed-preview-unify' },
          ),
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          mode: string;
          usedFallback: boolean;
          selectorMatches: number;
          removedMatches: number;
          content: string;
        };
        expect(body.mode).toBe('readability');
        expect(body.usedFallback).toBe(true);
        expect(body.selectorMatches).toBe(1);
        expect(body.removedMatches).toBe(1);
        expect(body.content).toContain('Substantial Readability body prose');
        expect(body.content).not.toContain('Remove this inline promo block');
      }

      // When selector match is pruned (<nav> / [hidden]) AND Readability also finds no extractable article body -> HTTP 422
      htmlPayload = `<!doctype html><html><head><title>Empty Shell</title></head><body><nav class="top-nav"><script>window.__nav = 1;</script></nav><div class="hidden-banner" hidden style="display:none"></div></body></html>`;
      const failRes = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-preview-1',
            css_selector: 'nav.top-nav',
          },
          { id: 'feed-preview-unify' },
        ),
      );
      expect(failRes.status).toBe(422);

      // Zero SQLite write statements executed across all preview calls
      expect(writeSql).toEqual([]);
    } finally {
      prepareSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('merges unsaved draft preview credentials in memory with origin scoping, proxy bypass, unreadable-secret override, redaction, and zero DB writes', async () => {
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET =
      'preview-draft-secret-alpha-at-least-thirty-two-chars!';
    const archiveMod = await import('#lib/server/archive.ts');
    const { protectFeedSecret } = await import('#lib/server/feed-auth.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: previewPost } =
      await import('./[id]/preview-selector/+server');

    const db = getDb();
    const now = Date.now();
    const storedPassEnc = protectFeedSecret('stored-pass-value');
    const storedCookieEnc = protectFeedSecret('sid=stored-cookie-value');

    proxyMocks.getConfiguredProxyBaseUrl.mockReturnValue('https://proxy.test');

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, use_proxy, fetch_full_text, css_selector, remove_selector,
        auth_username, auth_password, cookie_header, user_agent, created_at, updated_at
      ) VALUES (?, ?, ?, 1, 1, 0, 'article', '', ?, ?, ?, ?, ?, ?)`,
    ).run(
      'feed-draft-preview',
      'https://member.example/rss.xml',
      'Draft Auth Feed',
      'stored-user',
      storedPassEnc,
      storedCookieEnc,
      'StoredAgent/1.0',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, external_url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at
      ) VALUES
        ('art-draft-same', 'feed-draft-preview', 'https://member.example/posts/10', NULL, 'Draft Same Origin', 'Summary', '<p>Original</p>', 0, 0, 0, ?, ?, ?),
        ('art-draft-moved', 'feed-draft-preview', 'https://migrated.example/posts/20', NULL, 'Draft Moved Origin', 'Summary', '<p>Original</p>', 0, 0, 0, ?, ?, ?)`,
    ).run(now, now, now, now - 1000, now - 1000, now - 1000);

    const previewSpy = vi
      .spyOn(archiveMod, 'previewPublisherArticle')
      .mockResolvedValue({
        title: 'Previewed Title',
        content: '<p>Draft-authenticated preview body.</p>',
        plainTextLength: 36,
        selectorMatches: 1,
        removedMatches: 0,
        matchCounts: { selector: 1, removed: 0 },
        mode: 'selector',
        usedFallback: false,
        finalUrl: 'https://member.example/posts/10',
      });

    try {
      // 1. Draft Basic Auth, Cookie, and User-Agent override stored headers in memory, bypass proxy, and leave SQLite untouched
      const draftPass = 'draft-secret-pass-77';
      const draftCookie = 'session=draft-cookie-77';
      const expectedDraftBasic = `Basic ${Buffer.from(`draft-user:${draftPass}`, 'utf8').toString('base64')}`;

      const res1 = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-draft-same',
            css_selector: 'article .entry',
            use_proxy: true,
            auth_username: 'draft-user',
            auth_password: draftPass,
            cookie_header: draftCookie,
            user_agent: 'DraftAgent/2.0',
          },
          { id: 'feed-draft-preview' },
        ),
      );
      expect(res1.status).toBe(200);
      expect(previewSpy).toHaveBeenLastCalledWith(
        'https://member.example/posts/10',
        {
          proxyBaseUrl: undefined,
          cssSelector: 'article .entry',
          removeSelector: '',
          feedOrigin: 'https://member.example',
          authorization: expectedDraftBasic,
          cookie: draftCookie,
          userAgent: 'DraftAgent/2.0',
        },
      );

      // Zero DB writes to stored feed credentials
      expect(
        db
          .prepare(
            'SELECT auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE id = ?',
          )
          .get('feed-draft-preview'),
      ).toEqual({
        auth_username: 'stored-user',
        auth_password: storedPassEnc,
        cookie_header: storedCookieEnc,
        user_agent: 'StoredAgent/1.0',
      });

      // 2. Draft feed_url scopes origin matching: credentials go to migrated.example but NOT to old member.example
      const resCross = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-draft-same',
            use_proxy: true,
            feed_url: 'https://migrated.example/rss.xml',
            auth_username: 'draft-user',
            auth_password: draftPass,
            cookie_header: draftCookie,
            user_agent: 'DraftAgent/2.0',
          },
          { id: 'feed-draft-preview' },
        ),
      );
      expect(resCross.status).toBe(200);
      expect(previewSpy).toHaveBeenLastCalledWith(
        'https://member.example/posts/10',
        {
          proxyBaseUrl: 'https://proxy.test',
          cssSelector: 'article',
          removeSelector: '',
          feedOrigin: 'https://migrated.example',
          userAgent: 'DraftAgent/2.0',
        },
      );

      const resMigratedSame = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-draft-moved',
            use_proxy: true,
            feed_url: 'https://migrated.example/rss.xml',
            auth_username: 'draft-user',
            auth_password: draftPass,
            cookie_header: draftCookie,
          },
          { id: 'feed-draft-preview' },
        ),
      );
      expect(resMigratedSame.status).toBe(200);
      expect(previewSpy).toHaveBeenLastCalledWith(
        'https://migrated.example/posts/20',
        expect.objectContaining({
          proxyBaseUrl: undefined,
          feedOrigin: 'https://migrated.example',
          authorization: expectedDraftBasic,
          cookie: draftCookie,
        }),
      );

      // 3. Under rotated APP_SECRET, draft replacement or clear_auth_password/clear_cookie_header unblocks preview
      process.env.APP_SECRET =
        'preview-draft-secret-bravo-at-least-thirty-two-chars!';

      const blockedRes = await previewPost(
        requestEvent(
          'POST',
          { article_id: 'art-draft-same' },
          { id: 'feed-draft-preview' },
        ),
      );
      expect(blockedRes.status).toBe(422);

      const clearedDraftRes = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-draft-same',
            auth_username: '',
            clear_auth_password: true,
            clear_cookie_header: true,
            user_agent: '',
          },
          { id: 'feed-draft-preview' },
        ),
      );
      expect(clearedDraftRes.status).toBe(200);

      // 4. Error responses redact both draft secrets and embedded feed_url credentials
      previewSpy.mockRejectedValueOnce(
        new Error(
          `Failed with ${draftPass} and ${draftCookie} against https://url-user:url-pass-99@member.example/rss.xml`,
        ),
      );
      const errRes = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-draft-same',
            feed_url: 'https://url-user:url-pass-99@member.example/rss.xml',
            auth_password: draftPass,
            cookie_header: draftCookie,
          },
          { id: 'feed-draft-preview' },
        ),
      );
      expect(errRes.status).toBe(422);
      const errJson = JSON.stringify(await errRes.json());
      expect(errJson).not.toContain(draftPass);
      expect(errJson).not.toContain(draftCookie);
      expect(errJson).not.toContain('url-pass-99');
    } finally {
      previewSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('queues unread crawl backfill when non-empty css_selector is saved with fetch_full_text=false and skips permanent config suspensions in batch retry/refresh', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const { POST: batchPost } = await import('./batch/+server');

    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, remove_selector, created_at, updated_at)
       VALUES ('feed-summary-sel', 'https://summary-sel.example/rss', 'Summary Selector Feed', 1, 0, '', '', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at)
       VALUES ('art-sum-1', 'feed-summary-sel', 'https://summary-sel.example/p1', 'Summary Post', 'Short', '<p>Short</p>', 0, 0, 0, ?, ?, ?)`,
    ).run(now, now, now);

    pollerMocks.wakePoller.mockClear();
    const selRes = await PATCH(
      requestEvent(
        'PATCH',
        { css_selector: 'article .main-body' },
        { id: 'feed-summary-sel' },
      ),
    );
    expect(selRes.status).toBe(200);
    const selBody = (await selRes.json()) as { queuedCrawls: number };
    expect(selBody.queuedCrawls).toBe(1);
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);

    // Batch retry/refresh skips gone_410, auth_redirect, and duplicate_redirect while retrying error_limit
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, error_count, poll_suspended_reason, last_http_status, created_at, updated_at)
       VALUES
         ('batch-410', 'https://410.example/rss', 'Gone Feed', 1, 1, 'gone_410', 410, ?, ?),
         ('batch-auth-redir', 'https://auth-redir.example/rss', 'Auth Redirect Feed', 1, 1, 'auth_redirect', 301, ?, ?),
         ('batch-dup-redir', 'https://dup-redir.example/rss', 'Dup Redirect Feed', 1, 1, 'duplicate_redirect', 308, ?, ?),
         ('batch-err-limit', 'https://err-limit.example/rss', 'Error Limit Feed', 1, 5, 'error_limit', 503, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now);

    const retryBatchRes = await batchPost(
      requestEvent('POST', {
        feedIds: [
          'batch-410',
          'batch-auth-redir',
          'batch-dup-redir',
          'batch-err-limit',
        ],
        action: 'retry',
      }),
    );
    expect(retryBatchRes.status).toBe(200);
    const retryBatchBody = (await retryBatchRes.json()) as { queued: number };
    expect(retryBatchBody.queued).toBe(1);

    const postRetryStates = db
      .prepare(
        `SELECT id, poll_suspended_reason FROM feeds WHERE id IN ('batch-410', 'batch-auth-redir', 'batch-dup-redir', 'batch-err-limit') ORDER BY id`,
      )
      .all();
    expect(postRetryStates).toEqual([
      { id: 'batch-410', poll_suspended_reason: 'gone_410' },
      { id: 'batch-auth-redir', poll_suspended_reason: 'auth_redirect' },
      { id: 'batch-dup-redir', poll_suspended_reason: 'duplicate_redirect' },
      { id: 'batch-err-limit', poll_suspended_reason: null },
    ]);
  });

  it('supports statusFilter errored and suspended in POST /api/feeds/batch with config-suspended exclusion and zero-match handling', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: batchPost } = await import('./batch/+server');

    const db = getDb();
    const now = Date.now();

    // Zero-match when no errored or suspended feeds exist
    const emptyErroredRes = await batchPost(
      requestEvent('POST', { action: 'retry', statusFilter: 'errored' }),
    );
    expect(emptyErroredRes.status).toBe(200);
    expect(await emptyErroredRes.json()).toEqual({
      success: true,
      action: 'retry',
      updated: 0,
      queued: 0,
    });

    const emptySuspendedRes = await batchPost(
      requestEvent('POST', { action: 'retry', statusFilter: 'suspended' }),
    );
    expect(emptySuspendedRes.status).toBe(200);
    expect(await emptySuspendedRes.json()).toEqual({
      success: true,
      action: 'retry',
      updated: 0,
      queued: 0,
    });

    // Seed failing, healthy, paused, retryable suspended, and config-suspended feeds
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, error_count, last_error, last_fetch_status, poll_suspended_reason, created_at, updated_at)
       VALUES
         ('err-count', 'https://err-count.example/rss', 'Err Count', 1, 2, 'HTTP 503', 'error', NULL, ?, ?),
         ('err-status', 'https://err-status.example/rss', 'Err Status', 1, 0, 'Timeout', 'error', NULL, ?, ?),
         ('err-paused', 'https://err-paused.example/rss', 'Err Paused', 0, 3, 'HTTP 500', 'error', NULL, ?, ?),
         ('healthy-feed', 'https://healthy.example/rss', 'Healthy', 1, 0, NULL, 'ok', NULL, ?, ?),
         ('susp-retryable', 'https://susp-retryable.example/rss', 'Auto Paused', 1, 6, 'HTTP 502', 'error', 'error_limit', ?, ?),
         ('susp-410', 'https://susp-410.example/rss', 'Gone 410', 1, 1, 'HTTP 410', 'error', 'gone_410', ?, ?),
         ('susp-auth', 'https://susp-auth.example/rss', 'Auth Redirect', 1, 1, 'Redirect', 'error', 'auth_redirect', ?, ?),
         ('susp-dup', 'https://susp-dup.example/rss', 'Dup Redirect', 1, 1, 'Duplicate', 'error', 'duplicate_redirect', ?, ?),
         ('susp-creds', 'https://susp-creds.example/rss', 'Unreadable Creds', 1, 1, 'Unreadable', 'error', 'credentials_unreadable', ?, ?)`,
    ).run(
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
    );

    // 1. statusFilter: 'errored' retries only enabled non-suspended failing feeds
    pollerMocks.wakePoller.mockClear();
    const erroredRes = await batchPost(
      requestEvent('POST', { action: 'retry', statusFilter: 'errored' }),
    );
    expect(erroredRes.status).toBe(200);
    expect(await erroredRes.json()).toEqual({
      success: true,
      action: 'retry',
      updated: 2,
      queued: 2,
    });
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);

    const erroredAfter = db
      .prepare(
        `SELECT id, error_count, last_fetch_status, poll_suspended_reason
         FROM feeds
         WHERE id IN ('err-count', 'err-status', 'err-paused', 'susp-retryable')
         ORDER BY id`,
      )
      .all();
    expect(erroredAfter).toEqual([
      {
        id: 'err-count',
        error_count: 0,
        last_fetch_status: 'never',
        poll_suspended_reason: null,
      },
      {
        id: 'err-paused',
        error_count: 3,
        last_fetch_status: 'error',
        poll_suspended_reason: null,
      },
      {
        id: 'err-status',
        error_count: 0,
        last_fetch_status: 'never',
        poll_suspended_reason: null,
      },
      {
        id: 'susp-retryable',
        error_count: 6,
        last_fetch_status: 'error',
        poll_suspended_reason: 'error_limit',
      },
    ]);

    // 2. statusFilter: 'suspended' retries only retryable suspended feeds and excludes all config-suspended reasons
    pollerMocks.wakePoller.mockClear();
    const suspendedRes = await batchPost(
      requestEvent('POST', { action: 'retry', statusFilter: 'suspended' }),
    );
    expect(suspendedRes.status).toBe(200);
    expect(await suspendedRes.json()).toEqual({
      success: true,
      action: 'retry',
      updated: 1,
      queued: 1,
    });
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);

    const suspendedAfter = db
      .prepare(
        `SELECT id, poll_suspended_reason
         FROM feeds
         WHERE id IN ('susp-retryable', 'susp-410', 'susp-auth', 'susp-dup', 'susp-creds')
         ORDER BY id`,
      )
      .all();
    expect(suspendedAfter).toEqual([
      { id: 'susp-410', poll_suspended_reason: 'gone_410' },
      { id: 'susp-auth', poll_suspended_reason: 'auth_redirect' },
      { id: 'susp-creds', poll_suspended_reason: 'credentials_unreadable' },
      { id: 'susp-dup', poll_suspended_reason: 'duplicate_redirect' },
      { id: 'susp-retryable', poll_suspended_reason: null },
    ]);

    // 3. Calling statusFilter: 'suspended' again when only config-suspended feeds remain returns zero-match
    const remainingSuspendedRes = await batchPost(
      requestEvent('POST', { action: 'retry', statusFilter: 'suspended' }),
    );
    expect(remainingSuspendedRes.status).toBe(200);
    expect(await remainingSuspendedRes.json()).toEqual({
      success: true,
      action: 'retry',
      updated: 0,
      queued: 0,
    });
  });

  it('mutes authors and tags per feed, hides matching unread articles, preserves saved/read, and supports undo', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const {
      applyFeedFilterRulesToArticles,
      GLOBAL_BLOCK_RULES_SETTING_KEY,
      MAX_FEED_FILTER_RULES_CHARS,
    } = await import('#lib/server/feed/filter-rules.ts');
    const { isArticleExemptFromAutoHide } =
      await import('#lib/server/preferences.ts');
    const { POST, DELETE } = await import('./[id]/mute-rule/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, block_rules, keep_rules, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'feed-mute',
      'https://example.com/mute.xml',
      'Mute Feed',
      'tag:ManualRule',
      '',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO feeds (id, url, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('feed-other', 'https://other.example/rss', 'Other Feed', now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, author, categories, read, saved, hidden, state_version, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // Matching unread visible articles in target feed
    insertArticle.run(
      'art-unread-1',
      'feed-mute',
      'https://example.com/1',
      'Post 1',
      'Alice Writer',
      JSON.stringify(['Tech', 'AI']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-unread-2',
      'feed-mute',
      'https://example.com/2',
      'Post 2',
      'Alice Writer',
      JSON.stringify(['News']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );
    // Matching read article -> must stay visible
    insertArticle.run(
      'art-read',
      'feed-mute',
      'https://example.com/3',
      'Read Post',
      'Alice Writer',
      JSON.stringify(['Tech']),
      1,
      0,
      0,
      1,
      now,
      now,
      now,
    );
    // Matching saved article -> must stay visible
    insertArticle.run(
      'art-saved',
      'feed-mute',
      'https://example.com/4',
      'Saved Post',
      'Alice Writer',
      JSON.stringify(['Tech']),
      0,
      1,
      0,
      1,
      now,
      now,
      now,
    );
    // Non-matching unread article in same feed -> must stay visible
    insertArticle.run(
      'art-other-author',
      'feed-mute',
      'https://example.com/5',
      'Bob Post',
      'Bob Writer',
      JSON.stringify(['Sports']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );
    // Matching unread article in another feed -> must stay visible
    insertArticle.run(
      'art-other-feed',
      'feed-other',
      'https://other.example/1',
      'Other Feed Alice',
      'Alice Writer',
      JSON.stringify(['Tech']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );

    // Auth & validation checks
    expect(
      (
        await POST(
          requestEvent(
            'POST',
            { field: 'author', value: 'Alice Writer' },
            { sessionId: '', id: 'feed-mute' },
          ),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await POST(
          requestEvent(
            'POST',
            { field: 'author', value: 'Alice Writer' },
            { id: 'missing-feed' },
          ),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await POST(
          requestEvent(
            'POST',
            { field: 'title', value: 'Nope' },
            { id: 'feed-mute' },
          ),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await POST(
          requestEvent(
            'POST',
            { field: 'author', value: ' \r\n ' },
            { id: 'feed-mute' },
          ),
        )
      ).status,
    ).toBe(400);

    // 1. POST mutes author (stripping newlines), hides matching unread articles only
    const muteRes = await POST(
      requestEvent(
        'POST',
        { field: 'author', value: 'Alice\nWriter' },
        { id: 'feed-mute' },
      ),
    );
    expect(muteRes.status).toBe(200);
    const mutePayload = await muteRes.json();
    expect(mutePayload).toMatchObject({
      success: true,
      rule: 'author:Alice Writer',
      added: true,
    });
    expect([...mutePayload.hiddenArticleIds].sort()).toEqual([
      'art-unread-1',
      'art-unread-2',
    ]);

    const feedAfterMute = db
      .prepare('SELECT block_rules FROM feeds WHERE id = ?')
      .get('feed-mute') as { block_rules: string };
    expect(feedAfterMute.block_rules).toBe(
      'tag:ManualRule\nauthor:Alice Writer',
    );

    const statesAfterMute = db
      .prepare(
        'SELECT id, hidden, state_version, updated_at FROM articles ORDER BY id',
      )
      .all() as Array<{
      id: string;
      hidden: number;
      state_version: number;
      updated_at: number;
    }>;
    const byIdAfterMute = new Map(statesAfterMute.map((r) => [r.id, r]));
    expect(byIdAfterMute.get('art-unread-1')?.hidden).toBe(1);
    expect(byIdAfterMute.get('art-unread-2')?.hidden).toBe(1);
    expect(byIdAfterMute.get('art-read')?.hidden).toBe(0);
    expect(byIdAfterMute.get('art-saved')?.hidden).toBe(0);
    expect(byIdAfterMute.get('art-other-author')?.hidden).toBe(0);
    expect(byIdAfterMute.get('art-other-feed')?.hidden).toBe(0);

    // 2. Round-trip Undo via DELETE removes the newly added rule and unhides only hiddenArticleIds
    const prevVersion1 = byIdAfterMute.get('art-unread-1')!.state_version;
    const prevUpdated1 = byIdAfterMute.get('art-unread-1')!.updated_at;
    const undoRes = await DELETE(
      requestEvent(
        'DELETE',
        {
          field: 'author',
          value: 'Alice Writer',
          added: true,
          hiddenArticleIds: mutePayload.hiddenArticleIds,
        },
        { id: 'feed-mute' },
      ),
    );
    expect(undoRes.status).toBe(200);
    const undoPayload = await undoRes.json();
    expect(undoPayload).toMatchObject({
      success: true,
      rule: 'author:Alice Writer',
      removed: true,
      restoredCount: 2,
    });
    expect([...undoPayload.restoredArticleIds].sort()).toEqual([
      'art-unread-1',
      'art-unread-2',
    ]);

    const feedAfterUndo = db
      .prepare('SELECT block_rules FROM feeds WHERE id = ?')
      .get('feed-mute') as { block_rules: string };
    expect(feedAfterUndo.block_rules).toBe('tag:ManualRule');

    const restored1 = db
      .prepare(
        'SELECT hidden, hidden_at, state_version, updated_at FROM articles WHERE id = ?',
      )
      .get('art-unread-1') as {
      hidden: number;
      hidden_at: number | null;
      state_version: number;
      updated_at: number;
    };
    expect(restored1.hidden).toBe(0);
    expect(restored1.hidden_at).toBeNull();
    expect(restored1.state_version).toBe(prevVersion1 + 1);
    expect(restored1.updated_at).toBeGreaterThanOrEqual(prevUpdated1);

    // 3. Muting a pre-existing manual rule returns added: false and Undo preserves the manual rule
    insertArticle.run(
      'art-manual-tag',
      'feed-mute',
      'https://example.com/6',
      'Manual Tag Post',
      'Carol',
      JSON.stringify(['ManualRule']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );
    const duplicateMuteRes = await POST(
      requestEvent(
        'POST',
        { field: 'tag', value: 'ManualRule' },
        { id: 'feed-mute' },
      ),
    );
    expect(duplicateMuteRes.status).toBe(200);
    const duplicatePayload = await duplicateMuteRes.json();
    expect(duplicatePayload).toEqual({
      success: true,
      rule: 'tag:ManualRule',
      added: false,
      hiddenArticleIds: ['art-manual-tag'],
    });

    const undoDuplicateRes = await DELETE(
      requestEvent(
        'DELETE',
        {
          field: 'tag',
          value: 'ManualRule',
          added: false,
          hiddenArticleIds: duplicatePayload.hiddenArticleIds,
        },
        { id: 'feed-mute' },
      ),
    );
    expect(undoDuplicateRes.status).toBe(200);
    expect(await undoDuplicateRes.json()).toEqual({
      success: true,
      rule: 'tag:ManualRule',
      removed: false,
      restoredArticleIds: ['art-manual-tag'],
      restoredCount: 1,
    });
    const feedStillHasManualRule = db
      .prepare('SELECT block_rules FROM feeds WHERE id = ?')
      .get('feed-mute') as { block_rules: string };
    expect(feedStillHasManualRule.block_rules).toBe('tag:ManualRule');

    // Undo uses normal unhide bookkeeping so the restored article is exempt
    // from auto-hide and stays visible on subsequent filter-rule passes.
    expect(isArticleExemptFromAutoHide('art-manual-tag', db)).toBe(true);
    const unhideInteraction = db
      .prepare(
        `SELECT interaction_type FROM user_interactions
         WHERE article_id = ? AND interaction_type = 'unhide'`,
      )
      .get('art-manual-tag') as { interaction_type: string } | undefined;
    expect(unhideInteraction?.interaction_type).toBe('unhide');
    const unhideHistory = db
      .prepare(
        `SELECT action FROM article_state_history
         WHERE article_id = ? AND action = 'unhide' AND undone_at IS NULL`,
      )
      .get('art-manual-tag') as { action: string } | undefined;
    expect(unhideHistory?.action).toBe('unhide');

    const rerunHidden = applyFeedFilterRulesToArticles(
      db,
      'feed-mute',
      [
        {
          id: 'art-manual-tag',
          title: 'Manual Tag Post',
          author: 'Carol',
          summary: null,
          url: 'https://example.com/6',
          categories: JSON.stringify(['ManualRule']),
        },
      ],
      { now: now + 5_000 },
    );
    expect(rerunHidden.size).toBe(0);
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('art-manual-tag'),
    ).toEqual({ hidden: 0 });

    // 4. Inline mute stays scoped to its target rule so unrelated feed/global rules do not hide other articles
    db.prepare(
      'UPDATE feeds SET block_rules = ?, keep_rules = ? WHERE id = ?',
    ).run('tag:ManualRule', 'title:RequiredTopic', 'feed-mute');
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run(GLOBAL_BLOCK_RULES_SETTING_KEY, 'title:GlobalBlocked', now);

    insertArticle.run(
      'art-scoped-target',
      'feed-mute',
      'https://example.com/7',
      'RequiredTopic Target Author Story',
      'Scoped Author',
      JSON.stringify(['Tech']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-unrelated-manual',
      'feed-mute',
      'https://example.com/8',
      'RequiredTopic Manual Tag Story',
      'Other Author',
      JSON.stringify(['ManualRule']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-unrelated-keep-miss',
      'feed-mute',
      'https://example.com/9',
      'Unrelated Topic Story',
      'Other Author',
      JSON.stringify(['News']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-unrelated-global-block',
      'feed-mute',
      'https://example.com/10',
      'GlobalBlocked Story',
      'Other Author',
      JSON.stringify(['News']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );

    const scopedMuteRes = await POST(
      requestEvent(
        'POST',
        { field: 'author', value: 'Scoped Author' },
        { id: 'feed-mute' },
      ),
    );
    expect(scopedMuteRes.status).toBe(200);
    const scopedMutePayload = await scopedMuteRes.json();
    expect(scopedMutePayload).toEqual({
      success: true,
      rule: 'author:Scoped Author',
      added: true,
      hiddenArticleIds: ['art-scoped-target'],
    });
    expect(
      db
        .prepare(
          `SELECT id, hidden FROM articles
           WHERE id IN ('art-scoped-target', 'art-unrelated-manual', 'art-unrelated-keep-miss', 'art-unrelated-global-block')
           ORDER BY id`,
        )
        .all(),
    ).toEqual([
      { id: 'art-scoped-target', hidden: 1 },
      { id: 'art-unrelated-global-block', hidden: 0 },
      { id: 'art-unrelated-keep-miss', hidden: 0 },
      { id: 'art-unrelated-manual', hidden: 0 },
    ]);

    // 5. Stale Undo does not overwrite a later hide/reject while still restoring untouched mute-hidden articles
    insertArticle.run(
      'art-stale-untouched',
      'feed-mute',
      'https://example.com/11',
      'Stale Untouched',
      'Stale Author',
      JSON.stringify(['Tech']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-stale-explicit-hide',
      'feed-mute',
      'https://example.com/12',
      'Stale Explicit Hide',
      'Stale Author',
      JSON.stringify(['Tech']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-stale-rejected',
      'feed-mute',
      'https://example.com/13',
      'Stale Rejected',
      'Stale Author',
      JSON.stringify(['Tech']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-stale-rehidden',
      'feed-mute',
      'https://example.com/14',
      'Stale Restored Then Hidden',
      'Stale Author',
      JSON.stringify(['Tech']),
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );

    const staleMuteRes = await POST(
      requestEvent(
        'POST',
        { field: 'author', value: 'Stale Author' },
        { id: 'feed-mute' },
      ),
    );
    expect(staleMuteRes.status).toBe(200);
    const staleMutePayload = await staleMuteRes.json();
    expect([...staleMutePayload.hiddenArticleIds].sort()).toEqual([
      'art-stale-explicit-hide',
      'art-stale-rehidden',
      'art-stale-rejected',
      'art-stale-untouched',
    ]);

    // Later explicit hides/rejects supersede the original mute-rule hide
    applyArticleState({
      articleIds: ['art-stale-explicit-hide'],
      action: 'hide',
    });
    applyArticleState({
      articleIds: ['art-stale-rejected'],
      action: 'reject',
    });
    applyArticleState({
      articleIds: ['art-stale-rehidden'],
      action: 'restore',
    });
    applyArticleState(['art-stale-rehidden'], { hidden: true });

    const staleUndoRes = await DELETE(
      requestEvent(
        'DELETE',
        {
          field: 'author',
          value: 'Stale Author',
          added: true,
          hiddenArticleIds: staleMutePayload.hiddenArticleIds,
        },
        { id: 'feed-mute' },
      ),
    );
    expect(staleUndoRes.status).toBe(200);
    expect(await staleUndoRes.json()).toEqual({
      success: true,
      rule: 'author:Stale Author',
      removed: true,
      restoredArticleIds: ['art-stale-untouched'],
      restoredCount: 1,
    });
    expect(
      db
        .prepare(
          `SELECT id, hidden, rejected FROM articles
           WHERE id IN ('art-stale-untouched', 'art-stale-explicit-hide', 'art-stale-rejected', 'art-stale-rehidden')
           ORDER BY id`,
        )
        .all(),
    ).toEqual([
      { id: 'art-stale-explicit-hide', hidden: 1, rejected: 0 },
      { id: 'art-stale-rehidden', hidden: 1, rejected: 0 },
      { id: 'art-stale-rejected', hidden: 1, rejected: 1 },
      { id: 'art-stale-untouched', hidden: 0, rejected: 0 },
    ]);

    // 6. Rejects appending when the four rule fields exceed MAX_FEED_FILTER_RULES_CHARS
    db.prepare(
      `UPDATE feeds
       SET block_rules = ?, keep_rules = ?, mark_read_rules = ?, auto_save_rules = ?
       WHERE id = ?`,
    ).run(
      'z'.repeat(MAX_FEED_FILTER_RULES_CHARS - 2002),
      '',
      'r'.repeat(1000),
      'a'.repeat(1000),
      'feed-mute',
    );
    const tooLongRes = await POST(
      requestEvent(
        'POST',
        { field: 'tag', value: 'OverflowTag' },
        { id: 'feed-mute' },
      ),
    );
    expect(tooLongRes.status).toBe(400);
    const tooLongPayload = await tooLongRes.json();
    expect(tooLongPayload.field).toBe('block_rules');
    expect(tooLongPayload.error).toContain(String(MAX_FEED_FILTER_RULES_CHARS));
  });

  it('POST /api/feeds/[id]/mute-rule cancels queued article jobs and settles pending AI metadata while keeping processing, non-matching, and exempt articles intact', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST } = await import('./[id]/mute-rule/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      'feed-mute-jobs',
      'https://example.com/mute-jobs.xml',
      'Mute Jobs Feed',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, author, categories, read, saved, hidden, state_version, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)`,
    );
    insertArticle.run(
      'art-api-muted',
      'feed-mute-jobs',
      'https://example.com/mj-1',
      'Muted Post',
      'Noisy Author',
      JSON.stringify(['Promo']),
      0,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-api-processing',
      'feed-mute-jobs',
      'https://example.com/mj-2',
      'Processing Post',
      'Noisy Author',
      JSON.stringify(['Promo']),
      0,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-api-other',
      'feed-mute-jobs',
      'https://example.com/mj-3',
      'Other Author Post',
      'Quiet Author',
      JSON.stringify(['Tech']),
      0,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-api-saved',
      'feed-mute-jobs',
      'https://example.com/mj-4',
      'Saved Exempt Post',
      'Noisy Author',
      JSON.stringify(['Promo']),
      0,
      1,
      now,
      now,
      now,
    );

    const insertMeta = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES (?, ?, '', 'pending', NULL, ?)`,
    );
    insertMeta.run('meta-api-muted', 'art-api-muted', now);
    insertMeta.run('meta-api-processing', 'art-api-processing', now);
    insertMeta.run('meta-api-other', 'art-api-other', now);
    insertMeta.run('meta-api-saved', 'art-api-saved', now);

    const insertJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES (?, ?, ?, ?, 0, 3, ?)`,
    );
    insertJob.run(
      'api-muted-crawl',
      'article_crawl',
      'queued',
      JSON.stringify({ articleId: 'art-api-muted' }),
      now,
    );
    insertJob.run(
      'api-muted-ai',
      'ai_process',
      'queued',
      JSON.stringify({ articleId: 'art-api-muted' }),
      now,
    );
    insertJob.run(
      'api-proc-ai',
      'ai_process',
      'processing',
      JSON.stringify({ articleId: 'art-api-processing' }),
      now,
    );
    insertJob.run(
      'api-other-ai',
      'ai_process',
      'queued',
      JSON.stringify({ articleId: 'art-api-other' }),
      now,
    );
    insertJob.run(
      'api-saved-ai',
      'ai_process',
      'queued',
      JSON.stringify({ articleId: 'art-api-saved' }),
      now,
    );

    const res = await POST(
      requestEvent(
        'POST',
        { field: 'author', value: 'Noisy Author' },
        { id: 'feed-mute-jobs' },
      ),
    );
    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.success).toBe(true);
    expect([...payload.hiddenArticleIds].sort()).toEqual([
      'art-api-muted',
      'art-api-processing',
    ]);

    const remainingJobs = (
      db.prepare('SELECT id FROM jobs ORDER BY id').all() as Array<{
        id: string;
      }>
    ).map((r) => r.id);
    expect(remainingJobs).toEqual([
      'api-other-ai',
      'api-proc-ai',
      'api-saved-ai',
    ]);

    const statuses = db
      .prepare(
        'SELECT article_id, analysis_status FROM article_ai_metadata ORDER BY article_id',
      )
      .all() as Array<{ article_id: string; analysis_status: string }>;
    expect(statuses).toEqual([
      { article_id: 'art-api-muted', analysis_status: 'skipped' },
      { article_id: 'art-api-other', analysis_status: 'pending' },
      { article_id: 'art-api-processing', analysis_status: 'pending' },
      { article_id: 'art-api-saved', analysis_status: 'pending' },
    ]);
  });

  it('applies draft or stored url_rewrite_rules in POST /api/feeds/[id]/preview-selector and blocks unsafe targets', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: previewPost } =
      await import('./[id]/preview-selector/+server');
    const db = getDb();
    const now = Date.now();
    const storedRule =
      'rewrite("^https://www\\\\.npr\\\\.org/(.+)$"|"https://text.npr.org/$1")';

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, url_rewrite_rules, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, ?, ?)`,
    ).run(
      'feed-preview-rewrite',
      'https://www.npr.org/rss/rss.php',
      'NPR Preview',
      storedRule,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
    ).run(
      'art-preview-rewrite',
      'feed-preview-rewrite',
      'g-pr-1',
      'https://www.npr.org/2026/12/28/story',
      'NPR Story',
      'Summary',
      now,
      now,
      now,
      now,
    );

    const previewSpy = vi
      .spyOn(archiveMod, 'previewPublisherArticle')
      .mockResolvedValue({
        title: 'NPR Story',
        content: '<p>Full text preview</p>',
        plainTextLength: 17,
        selectorMatches: 0,
        removedMatches: 0,
        matchCounts: { selector: 0, removed: 0 },
        mode: 'readability',
        usedFallback: false,
        finalUrl: 'https://text.npr.org/2026/12/28/story',
      });

    try {
      // 1. Uses stored url_rewrite_rules when omitted from request
      const storedRes = await previewPost(
        requestEvent(
          'POST',
          { article_id: 'art-preview-rewrite' },
          { id: 'feed-preview-rewrite' },
        ),
      );
      expect(storedRes.status).toBe(200);
      expect(previewSpy).toHaveBeenCalledWith(
        'https://text.npr.org/2026/12/28/story',
        expect.any(Object),
      );

      // 2. Uses draft url_rewrite_rules when provided
      previewSpy.mockClear();
      const draftRes = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-preview-rewrite',
            url_rewrite_rules: 'rewrite("(.+)"|"$1?seite=all")',
          },
          { id: 'feed-preview-rewrite' },
        ),
      );
      expect(draftRes.status).toBe(200);
      expect(previewSpy).toHaveBeenCalledWith(
        'https://www.npr.org/2026/12/28/story?seite=all',
        expect.any(Object),
      );

      // 3. Rejects invalid draft url_rewrite_rules with 400
      previewSpy.mockClear();
      const invalidRes = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-preview-rewrite',
            url_rewrite_rules: 'invalid-rule',
          },
          { id: 'feed-preview-rewrite' },
        ),
      );
      expect(invalidRes.status).toBe(400);
      const invalidBody = (await invalidRes.json()) as { field?: string };
      expect(invalidBody.field).toBe('url_rewrite_rules');
      expect(previewSpy).not.toHaveBeenCalled();

      // 4. Rejects SSRF private-network rewritten target with 422
      const ssrfRes = await previewPost(
        requestEvent(
          'POST',
          {
            article_id: 'art-preview-rewrite',
            url_rewrite_rules:
              'rewrite("^https://www\\\\.npr\\\\.org/(.+)$"|"http://127.0.0.1/$1")',
          },
          { id: 'feed-preview-rewrite' },
        ),
      );
      expect(ssrfRes.status).toBe(422);
      expect(previewSpy).not.toHaveBeenCalled();
    } finally {
      previewSpy.mockRestore();
    }
  });

  it('stamps prior crawl jobs, re-crawls previously crawled articles, and resets retry backoff when url_rewrite_rules changes', async () => {
    const { PATCH } = await import('./[id]/+server');
    const db = testDb.db;
    const now = Date.now();
    const oldRule = '';
    const newRule =
      'rewrite("^https://www\\\\.npr\\\\.org/(.+)$"|"https://text.npr.org/$1")';

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, url_rewrite_rules, created_at, updated_at)
       VALUES ('feed-rw-crawl', 'https://www.npr.org/rss', 'NPR Crawl', 1, 1, ?, ?, ?)`,
    ).run(oldRule, now, now);

    // 1. Previously crawled unread article (should be re-crawled with forceOverwrite + new urlRewriteRules)
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, created_at, updated_at)
       VALUES ('art-rw-crawled', 'feed-rw-crawl', 'https://www.npr.org/2026/story-1', 'Story 1', 'Short summary', '<p>Old crawled body from original URL</p>', 'crawled', 0, 0, 0, ?, ?, ?, ?)`,
    ).run(now - 10_000, now - 10_000, now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES ('job-rw-crawled', 'article_crawl', 'completed', ?, '{"status":"upgraded","upgraded":true}', 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-rw-crawled',
        feedId: 'feed-rw-crawl',
        cssSelector: '',
        removeSelector: '',
        useProxy: false,
      }),
      now - 5_000,
      now - 5_000,
    );

    // 2. Unread article with queued crawl job in future Retry-After backoff (should reset attempts & retryAt)
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, created_at, updated_at)
       VALUES ('art-rw-backoff', 'feed-rw-crawl', 'https://www.npr.org/2026/story-2', 'Story 2', 'Short summary', '<p>Short summary</p>', 'summary', 0, 0, 0, ?, ?, ?, ?)`,
    ).run(now - 20_000, now - 20_000, now, now);
    const futureRetryAt = now + 3_600_000;
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('job-rw-backoff', 'article_crawl', 'queued', ?, ?, 'HTTP 429', 2, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-rw-backoff',
        feedId: 'feed-rw-crawl',
        cssSelector: '',
        removeSelector: '',
        useProxy: false,
      }),
      JSON.stringify({ retryAt: futureRetryAt }),
      futureRetryAt,
      now - 5_000,
    );

    // 3. Read article with legacy unstamped completed job (should be stamped with old urlRewriteRules: '')
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, created_at, updated_at)
       VALUES ('art-rw-read', 'feed-rw-crawl', 'https://www.npr.org/2026/story-3', 'Story 3', 'Short summary', '<p>Read crawled body</p>', 'crawled', 1, 0, 0, ?, ?, ?, ?)`,
    ).run(now - 30_000, now - 30_000, now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES ('job-rw-read', 'article_crawl', 'completed', ?, '{"status":"upgraded","upgraded":true}', 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-rw-read',
        feedId: 'feed-rw-crawl',
      }),
      now - 5_000,
      now - 5_000,
    );

    const patchRes = await PATCH(
      requestEvent(
        'PATCH',
        { url_rewrite_rules: newRule },
        { id: 'feed-rw-crawl' },
      ),
    );
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { queuedCrawls?: number };
    expect(patchBody.queuedCrawls).toBe(2);

    // Previously crawled unread article is re-queued with forceOverwrite + new urlRewriteRules
    const recrawlJob = db
      .prepare("SELECT status, payload FROM jobs WHERE id = 'job-rw-crawled'")
      .get() as { status: string; payload: string };
    expect(recrawlJob.status).toBe('queued');
    expect(JSON.parse(recrawlJob.payload)).toEqual({
      articleId: 'art-rw-crawled',
      feedId: 'feed-rw-crawl',
      articleUrl: 'https://www.npr.org/2026/story-1',
      cssSelector: '',
      removeSelector: '',
      urlRewriteRules: newRule,
      useProxy: false,
      forceOverwrite: true,
    });

    // Queued backoff job was updated to new urlRewriteRules and its retry backoff was reset
    const backoffJob = db
      .prepare(
        "SELECT status, attempts, scheduled_at, error_message, payload, result FROM jobs WHERE id = 'job-rw-backoff'",
      )
      .get() as {
      status: string;
      attempts: number;
      scheduled_at: number;
      error_message: string;
      payload: string;
      result: string;
    };
    expect(backoffJob.status).toBe('queued');
    expect(backoffJob.attempts).toBe(0);
    expect(backoffJob.error_message).toBe('');
    expect(backoffJob.scheduled_at).toBeLessThan(futureRetryAt);
    expect(JSON.parse(backoffJob.result)).toEqual({});
    expect(JSON.parse(backoffJob.payload)).toMatchObject({
      articleId: 'art-rw-backoff',
      urlRewriteRules: newRule,
      forceOverwrite: true,
    });

    // Legacy completed job on read article was stamped with previous settings (urlRewriteRules: '')
    const readJob = db
      .prepare("SELECT status, payload FROM jobs WHERE id = 'job-rw-read'")
      .get() as { status: string; payload: string };
    expect(readJob.status).toBe('completed');
    expect(JSON.parse(readJob.payload)).toEqual({
      articleId: 'art-rw-read',
      feedId: 'feed-rw-crawl',
      cssSelector: '',
      removeSelector: '',
      urlRewriteRules: '',
      useProxy: false,
    });
  });

  it('wakes the worker on webhook feed PATCH only when resume or fetch_full_text queues background jobs, and never queues feed_fetch', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
         id, url, title, source_type, enabled, fetch_full_text, created_at, updated_at
       ) VALUES (?, ?, ?, 'webhook', 1, 0, ?, ?)`,
    ).run(
      'feed-wh-wake',
      'webhook://feed-wh-wake',
      'Webhook Feed',
      now - 10_000,
      now - 10_000,
    );

    // 1. Metadata-only edit on an enabled webhook feed -> no wakePoller, no scheduleNextPoll
    pollerMocks.wakePoller.mockClear();
    pollerMocks.scheduleNextPoll.mockClear();
    const metaRes = await PATCH(
      requestEvent(
        'PATCH',
        { title: 'Webhook Feed Renamed', category: 'Alerts' },
        { id: 'feed-wh-wake' },
      ),
    );
    expect(metaRes.status).toBe(200);
    expect(pollerMocks.wakePoller).not.toHaveBeenCalled();
    expect(pollerMocks.scheduleNextPoll).not.toHaveBeenCalled();

    // 2. Enabling fetch_full_text with zero unread stubs -> queuedCrawls === 0 -> no wakePoller
    pollerMocks.wakePoller.mockClear();
    const emptyFtRes = await PATCH(
      requestEvent('PATCH', { fetch_full_text: true }, { id: 'feed-wh-wake' }),
    );
    expect(emptyFtRes.status).toBe(200);
    const emptyFtBody = (await emptyFtRes.json()) as { queuedCrawls?: number };
    expect(emptyFtBody.queuedCrawls).toBe(0);
    expect(pollerMocks.wakePoller).not.toHaveBeenCalled();
    expect(pollerMocks.scheduleNextPoll).not.toHaveBeenCalled();

    // Disable fetch_full_text again, pause and resume with no articles -> empty resume -> no wakePoller
    await PATCH(
      requestEvent(
        'PATCH',
        { fetch_full_text: false, enabled: false },
        { id: 'feed-wh-wake' },
      ),
    );
    pollerMocks.wakePoller.mockClear();
    pollerMocks.scheduleNextPoll.mockClear();
    const emptyResumeRes = await PATCH(
      requestEvent('PATCH', { enabled: true }, { id: 'feed-wh-wake' }),
    );
    expect(emptyResumeRes.status).toBe(200);
    expect(pollerMocks.wakePoller).not.toHaveBeenCalled();
    expect(pollerMocks.scheduleNextPoll).not.toHaveBeenCalled();

    // 3. Insert an unread stub article and enable fetch_full_text -> queuedCrawls > 0 -> calls wakePoller
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin, read, hidden,
         fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'summary', 0, 0, ?, ?, ?)`,
    ).run(
      'art-wh-stub',
      'feed-wh-wake',
      'https://example.com/wh-stub',
      'Webhook Stub',
      'Short summary',
      'Short summary',
      now - 5_000,
      now - 5_000,
      now - 5_000,
    );

    pollerMocks.wakePoller.mockClear();
    pollerMocks.scheduleNextPoll.mockClear();
    const ftCrawlRes = await PATCH(
      requestEvent('PATCH', { fetch_full_text: true }, { id: 'feed-wh-wake' }),
    );
    expect(ftCrawlRes.status).toBe(200);
    const ftCrawlBody = (await ftCrawlRes.json()) as { queuedCrawls?: number };
    expect(ftCrawlBody.queuedCrawls).toBe(1);
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);
    expect(pollerMocks.scheduleNextPoll).not.toHaveBeenCalled();

    // 4. Pause (cancels queued crawl) then resume -> reconcileResumedFeeds queues article_crawl -> calls wakePoller
    await PATCH(
      requestEvent('PATCH', { enabled: false }, { id: 'feed-wh-wake' }),
    );
    const queuedWhilePaused = db
      .prepare("SELECT COUNT(*) AS c FROM jobs WHERE status = 'queued'")
      .get() as { c: number };
    expect(queuedWhilePaused.c).toBe(0);

    pollerMocks.wakePoller.mockClear();
    pollerMocks.scheduleNextPoll.mockClear();
    const resumeRes = await PATCH(
      requestEvent('PATCH', { enabled: true }, { id: 'feed-wh-wake' }),
    );
    expect(resumeRes.status).toBe(200);
    expect(pollerMocks.wakePoller).toHaveBeenCalledTimes(1);
    expect(pollerMocks.scheduleNextPoll).not.toHaveBeenCalled();

    const crawlJobsAfterResume = db
      .prepare(
        "SELECT COUNT(*) AS c FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
      )
      .get() as { c: number };
    expect(crawlJobsAfterResume.c).toBe(1);

    const fetchJobs = db
      .prepare("SELECT COUNT(*) AS c FROM jobs WHERE type = 'feed_fetch'")
      .get() as { c: number };
    expect(fetchJobs.c).toBe(0);
  });

  it('exposes ignore_entry_updates in GET/PATCH feed endpoints with strict boolean validation', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { GET: listFeeds } = await import('./+server');
    const { GET: getFeed, PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-ignore-api',
      'https://ignore-api.example/rss.xml',
      'Ignore API Feed',
      now,
      now,
    );

    const listRes = await listFeeds(requestEvent('GET'));
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      feeds: Array<{ id: string; ignore_entry_updates?: number }>;
    };
    expect(
      listBody.feeds.find((f) => f.id === 'feed-ignore-api')
        ?.ignore_entry_updates,
    ).toBe(0);

    const getRes = await getFeed(
      requestEvent('GET', undefined, { id: 'feed-ignore-api' }),
    );
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).feed.ignore_entry_updates).toBe(0);

    for (const invalidValue of [1, 'true', null, {}]) {
      const badRes = await PATCH(
        requestEvent(
          'PATCH',
          { ignore_entry_updates: invalidValue },
          { id: 'feed-ignore-api' },
        ),
      );
      expect(badRes.status).toBe(400);
      expect((await badRes.json()).error).toBe(
        'ignore_entry_updates must be a boolean',
      );
    }

    const enableRes = await PATCH(
      requestEvent(
        'PATCH',
        { ignore_entry_updates: true },
        { id: 'feed-ignore-api' },
      ),
    );
    expect(enableRes.status).toBe(200);
    expect((await enableRes.json()).feed.ignore_entry_updates).toBe(1);

    const disableRes = await PATCH(
      requestEvent(
        'PATCH',
        { ignore_entry_updates: false },
        { id: 'feed-ignore-api' },
      ),
    );
    expect(disableRes.status).toBe(200);
    expect((await disableRes.json()).feed.ignore_entry_updates).toBe(0);
  });
});
