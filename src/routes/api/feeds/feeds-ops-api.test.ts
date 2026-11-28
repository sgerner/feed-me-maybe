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
}));

vi.mock('#lib/server/poller.ts', () => pollerMocks);
vi.mock('#lib/server/feed/fetcher.ts', () => fetcherMocks);
vi.mock('#lib/server/sources/reddit.ts', () => redditMocks);
vi.mock('#lib/server/proxy.ts', () => proxyMocks);

describe('feed settings, refresh, and batch APIs', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-feeds-ops-api-');
  });

  beforeEach(() => {
    testDb.reset();
    pollerMocks.wakePoller.mockReset();
    pollerMocks.scheduleNextPoll.mockReset();
    fetcherMocks.fetchFeed.mockReset();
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

    // Delete b2 and clean up orphaned job
    const delRes = await POST(
      requestEvent('POST', { feedIds: ['b2'], action: 'delete' }),
    );
    expect(delRes.status).toBe(200);
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'batch-job-b2'").get(),
    ).toBeUndefined();
    expect(
      db.prepare('SELECT id FROM feeds WHERE id = ?').get('b2'),
    ).toBeUndefined();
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

  it('cancels queued ai_process, jev_process, and ranking_refresh_queue work when disabling feeds via PATCH or batch disable', async () => {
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
              ('jev-d1', 'jev_process', 'queued', ?, 0, 4, ?),
              ('ai-d2', 'ai_process', 'queued', ?, 0, 3, ?),
              ('jev-d2', 'jev_process', 'queued', ?, 0, 4, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-d1', feedId: 'disable-one' }),
      now,
      JSON.stringify({ articleId: 'art-d1' }),
      now,
      JSON.stringify({ articleId: 'art-d2', feedId: 'disable-two' }),
      now,
      JSON.stringify({ articleId: 'art-d2' }),
      now,
    );
    db.prepare(
      `INSERT INTO ranking_refresh_queue (article_id, requested_revision, heuristic_revision, not_before, created_at)
       VALUES ('art-d1', 1, 1, ?, ?), ('art-d2', 1, 1, ?, ?)`,
    ).run(now, now, now, now);

    const patchRes = await PATCH(
      requestEvent('PATCH', { enabled: false }, { id: 'disable-one' }),
    );
    expect(patchRes.status).toBe(200);
    expect(
      db.prepare("SELECT id FROM jobs WHERE id IN ('ai-d1', 'jev-d1')").all(),
    ).toEqual([]);
    expect(
      db
        .prepare(
          "SELECT article_id FROM ranking_refresh_queue WHERE article_id = 'art-d1'",
        )
        .all(),
    ).toEqual([]);

    const batchRes = await batchPost(
      requestEvent('POST', { feedIds: ['disable-two'], action: 'disable' }),
    );
    expect(batchRes.status).toBe(200);
    expect(
      db.prepare("SELECT id FROM jobs WHERE id IN ('ai-d2', 'jev-d2')").all(),
    ).toEqual([]);
    expect(
      db
        .prepare(
          "SELECT article_id FROM ranking_refresh_queue WHERE article_id = 'art-d2'",
        )
        .all(),
    ).toEqual([]);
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

  it('retires Retry-After-locked queued feed_fetch jobs on use_proxy or batch enable so fresh fetches run immediately', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const { POST: batchPost } = await import('./batch/+server');
    const db = getDb();
    const now = Date.now();
    const lockedUntil = now + 24 * 60 * 60 * 1000;

    db.prepare(
      "INSERT INTO feeds (id, url, enabled, use_proxy, error_count, last_error, last_fetch_status, created_at, updated_at) VALUES (?, ?, 1, 0, 1, 'HTTP error 429', 'error', ?, ?), (?, ?, 0, 0, 1, 'HTTP error 429', 'error', ?, ?)",
    ).run(
      'feed-proxy-unlock',
      'https://proxy-unlock.example/rss',
      now,
      now,
      'feed-batch-unlock',
      'https://batch-unlock.example/rss',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('locked-proxy-job', 'feed_fetch', 'queued', ?, ?, 'HTTP error 429', 1, 4, ?, ?),
              ('locked-batch-job', 'feed_fetch', 'queued', ?, ?, 'HTTP error 429', 2, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-proxy-unlock' }),
      JSON.stringify({ retryAt: lockedUntil }),
      lockedUntil,
      now,
      JSON.stringify({ feedId: 'feed-batch-unlock' }),
      JSON.stringify({ retryAt: lockedUntil }),
      lockedUntil,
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
        feedIds: ['feed-batch-unlock'],
        action: 'enable',
      }),
    );
    expect(batchRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT status FROM jobs WHERE id = ?')
        .pluck()
        .get('locked-batch-job'),
    ).toBe('completed');
    const newBatchJob = db
      .prepare(
        "SELECT id, attempts, scheduled_at FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'feed-batch-unlock'",
      )
      .get() as { id: string; attempts: number; scheduled_at: number };
    expect(newBatchJob.id).not.toBe('locked-batch-job');
    expect(newBatchJob.attempts).toBe(0);
    expect(newBatchJob.scheduled_at).toBeLessThanOrEqual(Date.now());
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
});
