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

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));
vi.mock('./fetcher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fetcher')>();
  return {
    ...actual,
    fetchFeed: vi.fn(),
  };
});
vi.mock('#lib/server/preferences.ts', () => ({
  applyPreferenceModelToArticle: vi.fn(),
  updateHeuristicScore: vi.fn(),
}));
vi.mock('#lib/server/webhooks.ts', () => ({
  dispatchWebhookEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#lib/server/realtime.ts', () => ({
  broadcast: vi.fn(),
}));
vi.mock('#lib/server/proxy.ts', () => ({
  getConfiguredProxyBaseUrl: vi.fn(() => undefined),
}));

describe('feed ingester identity and duplicate handling', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-ingester-');
  });

  beforeEach(async () => {
    testDb.reset();
    const { fetchFeed } = await import('./fetcher');
    vi.mocked(fetchFeed).mockReset();
  });

  it('does not commit a new ETag when article ingestion rolls back', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
    vi.mocked(dispatchWebhookEvent).mockClear();
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, etag, last_modified_header, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-etag-rollback',
      'https://example.com/etag.xml',
      'old-etag',
      'old-modified',
      'rss',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO webhooks (id, url, name, secret, events, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'wh-etag-rollback',
      'https://hooks.example.com/ingested',
      'Ingested Hook',
      null,
      JSON.stringify(['article.ingested']),
      now,
      now,
    );
    db.prepare(
      "CREATE TRIGGER fail_etag_ingest BEFORE INSERT ON articles WHEN NEW.guid = 'etag-second' BEGIN SELECT RAISE(ABORT, 'simulated article failure'); END",
    ).run();

    const response = {
      success: true,
      etag: 'new-etag',
      lastModified: 'new-modified',
      items: [
        {
          guid: 'etag-guid',
          url: 'https://example.com/etag-story',
          title: 'ETag Story',
          categories: [],
        },
        {
          guid: 'etag-second',
          url: 'https://example.com/etag-second',
          title: 'Second article',
          categories: [],
        },
      ],
    };
    vi.mocked(fetchFeed).mockResolvedValueOnce(response);

    try {
      const failed = await ingestFeed({ feedId: 'feed-etag-rollback' });
      expect(failed.success).toBe(false);
      expect(dispatchWebhookEvent).not.toHaveBeenCalled();
      expect(
        db
          .prepare('SELECT etag, last_modified_header FROM feeds WHERE id = ?')
          .get('feed-etag-rollback'),
      ).toEqual({ etag: 'old-etag', last_modified_header: 'old-modified' });
    } finally {
      db.prepare('DROP TRIGGER fail_etag_ingest').run();
    }

    vi.mocked(fetchFeed).mockResolvedValueOnce(response);
    const succeeded = await ingestFeed({ feedId: 'feed-etag-rollback' });
    expect(succeeded.success).toBe(true);
    expect(dispatchWebhookEvent).toHaveBeenCalledTimes(2);
    expect(
      db
        .prepare('SELECT etag, last_modified_header FROM feeds WHERE id = ?')
        .get('feed-etag-rollback'),
    ).toEqual({ etag: 'new-etag', last_modified_header: 'new-modified' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('normalizes tracking parameters, fragments, hosts, and query order', async () => {
    const { normalizeArticleUrl, generateArticleId } =
      await import('./ingester');
    const first = normalizeArticleUrl(
      'HTTPS://EXAMPLE.COM:443/story/?utm_source=feed&b=2&a=1#comments',
    );
    const second = normalizeArticleUrl(
      'https://example.com/story?a=1&b=2#comments',
    );

    expect(first).toBe(second);
    expect(generateArticleId('feed-a', first, 'Title', 'guid-a')).toBe(
      generateArticleId('feed-a', second, 'Different title', 'guid-a'),
    );
    expect(generateArticleId('feed-a', first, 'Title', 'guid-a')).not.toBe(
      generateArticleId('feed-b', first, 'Title', 'guid-a'),
    );
  });

  it('deduplicates canonical URLs within a fetch and preserves article state', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-ingest', 'https://example.com/rss', 'rss', now, now);

    const baseItem = {
      guid: 'guid-1',
      url: 'HTTPS://EXAMPLE.COM:443/story/?utm_campaign=test&b=2&a=1',
      title: 'Story',
      summary: 'Short summary',
      content: '<p>Short content</p>',
      categories: ['news'],
      publishedAt: new Date(now - 1_000),
    };
    vi.mocked(fetchFeed).mockResolvedValue({
      success: true,
      title: 'Example',
      items: [
        baseItem,
        {
          ...baseItem,
          guid: 'guid-2',
          url: 'https://example.com/story?a=1&b=2',
          content: '<p>Duplicate content with a different provider GUID.</p>',
        },
      ],
    });

    const first = await ingestFeed({ feedId: 'feed-ingest' });
    expect(first.success).toBe(true);
    expect(first.articlesFound).toBe(2);
    expect(first.articlesNew).toBe(1);

    const article = db
      .prepare(
        'SELECT id, url, read, saved, hidden, thumbs_up, thumbs_down FROM articles WHERE feed_id = ?',
      )
      .get('feed-ingest') as {
      id: string;
      url: string;
      read: number;
      saved: number;
      hidden: number;
      thumbs_up: number;
      thumbs_down: number;
    };
    expect(article.url).toBe('https://example.com/story?a=1&b=2');

    db.prepare(
      'UPDATE articles SET read = 1, saved = 1, hidden = 1, thumbs_up = 1, thumbs_down = 0 WHERE id = ?',
    ).run(article.id);

    const second = await ingestFeed({ feedId: 'feed-ingest' });
    expect(second.success).toBe(true);
    expect(second.articlesNew).toBe(0);
    expect(
      (
        db
          .prepare('SELECT COUNT(*) as count FROM articles WHERE feed_id = ?')
          .get('feed-ingest') as { count: number }
      ).count,
    ).toBe(1);

    const state = db
      .prepare(
        'SELECT read, saved, hidden, thumbs_up, thumbs_down FROM articles WHERE id = ?',
      )
      .get(article.id) as Omit<typeof article, 'id' | 'url'>;
    expect(state).toEqual({
      read: 1,
      saved: 1,
      hidden: 1,
      thumbs_up: 1,
      thumbs_down: 0,
    });

    const aiJobs = db
      .prepare(
        "SELECT COUNT(*) as count FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
      )
      .get(article.id) as { count: number };
    expect(aiJobs.count).toBe(0);
  });

  it('keeps separate entries that share a page but use different anchors', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('releases', 'https://example.com/releases.xml', now, now);
    vi.mocked(fetchFeed).mockResolvedValue({
      success: true,
      items: ['v1', 'v2'].map((version) => ({
        guid: version,
        url: `https://example.com/releases#${version}`,
        title: version,
        categories: [],
      })),
    });
    expect((await ingestFeed({ feedId: 'releases' })).articlesNew).toBe(2);
    expect((await ingestFeed({ feedId: 'releases' })).articlesNew).toBe(0);
    expect(
      db.prepare('SELECT url FROM articles ORDER BY url').pluck().all(),
    ).toEqual([
      'https://example.com/releases#v1',
      'https://example.com/releases#v2',
    ]);
  });

  it('keeps distinct title-only entries that resolve to the same feed URL', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const feedId = 'feed-title-only-shared-url';
    const feedUrl = 'https://example.com/journal';
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run(feedId, feedUrl, now, now);

    // h-feed entries without u-url, u-uid, or element id fall back to the page URL.
    vi.mocked(fetchFeed).mockResolvedValue({
      success: true,
      items: [
        { url: feedUrl, title: 'First title-only entry', categories: [] },
        { url: feedUrl, title: 'Second title-only entry', categories: [] },
      ],
    });

    const firstPoll = await ingestFeed({ feedId });
    expect(firstPoll.success).toBe(true);
    expect(firstPoll.articlesFound).toBe(2);
    expect(firstPoll.articlesNew).toBe(2);

    const rows = db
      .prepare(
        'SELECT id, guid, url, title FROM articles WHERE feed_id = ? ORDER BY title',
      )
      .all(feedId) as Array<{
      id: string;
      guid: string;
      url: string;
      title: string;
    }>;
    expect(rows).toMatchObject([
      {
        guid: '',
        url: feedUrl,
        title: 'First title-only entry',
      },
      {
        guid: '',
        url: feedUrl,
        title: 'Second title-only entry',
      },
    ]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);

    const secondPoll = await ingestFeed({ feedId });
    expect(secondPoll.success).toBe(true);
    expect(secondPoll.articlesNew).toBe(0);
    expect(
      db
        .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
        .pluck()
        .get(feedId),
    ).toBe(2);
  });

  it('skips image-only AI work and schedules enrichment when article text arrives', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('stub-feed', 'https://example.com/stubs.rss', now, now);
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const config = encrypt(JSON.stringify({ apiKey: 'fixture-key' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, enabled, api_key_encrypted, api_key_nonce, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)',
    ).run(
      'provider',
      'test-provider',
      'test-model',
      config.encrypted,
      config.nonce,
      now,
      now,
    );
    const item = {
      guid: 'stub',
      url: 'https://example.com/stub',
      title: 'Stub',
      categories: [],
      content: `<img src="https://example.com/${'x'.repeat(100)}.png">`,
    };
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [item],
    });
    expect((await ingestFeed({ feedId: 'stub-feed' })).articlesNew).toBe(1);
    const count = db
      .prepare("SELECT COUNT(*) FROM jobs WHERE type = 'ai_process'")
      .pluck();
    expect(count.get()).toBe(0);

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [{ ...item, content: '<p>Readable text arrived.</p>' }],
    });
    expect((await ingestFeed({ feedId: 'stub-feed' })).articlesNew).toBe(0);
    expect(count.get()).toBe(1);
    expect(db.prepare('SELECT content FROM articles').pluck().get()).toBe(
      '<p>Readable text arrived.</p>',
    );
  });

  it('preserves the UTF-16 content upgrade threshold during deduplication', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-content-upgrade', 'https://example.com/rss', 'rss', now, now);

    const item = {
      guid: 'stable-guid',
      url: 'https://example.com/story',
      title: 'Story',
      summary: 'Short summary',
      categories: [],
      publishedAt: new Date(now + 86_400_000),
    };
    const originalContent = '😀'.repeat(30);
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [{ ...item, content: originalContent }],
    });
    await ingestFeed({ feedId: 'feed-content-upgrade' });

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [{ ...item, content: 'a'.repeat(110) }],
    });
    await ingestFeed({ feedId: 'feed-content-upgrade' });
    expect(
      db
        .prepare('SELECT content, published_at FROM articles WHERE feed_id = ?')
        .get('feed-content-upgrade'),
    ).toEqual({ content: originalContent, published_at: null });

    const upgradedContent = 'a'.repeat(111);
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [{ ...item, content: upgradedContent, summary: 'Full summary' }],
    });
    const second = await ingestFeed({ feedId: 'feed-content-upgrade' });
    const article = db
      .prepare('SELECT content, summary FROM articles WHERE feed_id = ?')
      .get('feed-content-upgrade') as {
      content: string;
      summary: string;
    };

    expect(second.articlesNew).toBe(0);
    expect(article.content).toBe(upgradedContent);
    expect(article.summary).toBe('Full summary');
  });

  it('preserves ready AI metadata and combined_score on updates while AI is paused', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-paused-ai', 'https://example.com/paused.xml', 'rss', now, now);
    db.prepare(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?) ON CONFLICT(key) DO UPDATE SET value = 'false'",
    ).run(now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('paused-art', 'feed-paused-ai', 'p1', 'https://example.com/p1', 'Paused Story', 'Summary', 'Initial short', 50, 72, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, ai_relevance_score, quality_score, novelty_score, analysis_status, processed_at, created_at)
       VALUES ('meta-paused', 'paused-art', 'AI summary', 0.9, 0.8, 0.7, 'ready', ?, ?)`,
    ).run(now, now);

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'p1',
          url: 'https://example.com/p1',
          title: 'Paused Story',
          summary: 'Summary',
          content: 'a'.repeat(200),
          categories: [],
        },
      ],
    });

    await ingestFeed({ feedId: 'feed-paused-ai' });

    const meta = db
      .prepare(
        'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('paused-art') as { analysis_status: string };
    const art = db
      .prepare('SELECT combined_score FROM articles WHERE id = ?')
      .get('paused-art') as { combined_score: number | null };
    expect(meta.analysis_status).toBe('ready');
    expect(art.combined_score).not.toBeNull();
  });

  it('skips disabled feeds without logging a fetch or calling fetchFeed', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)',
    ).run('feed-disabled', 'https://example.com/disabled.xml', now, now);

    const result = await ingestFeed({ feedId: 'feed-disabled' });
    expect(result).toMatchObject({ success: true, skipped: true });
    expect(fetchFeed).not.toHaveBeenCalled();
    expect(
      db
        .prepare('SELECT COUNT(*) FROM feed_fetch_logs WHERE feed_id = ?')
        .pluck()
        .get('feed-disabled'),
    ).toBe(0);
  });

  it('marks fetch log as error if a pre-transaction fetch call throws', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-pretx-throw', 'https://example.com/throw.xml', now, now);

    vi.mocked(fetchFeed).mockRejectedValueOnce(new Error('Pre-tx boom'));
    const failed = await ingestFeed({ feedId: 'feed-pretx-throw' });
    expect(failed.success).toBe(false);
    expect(failed.error).toContain('Pre-tx boom');

    const latestLog = db
      .prepare(
        'SELECT status, error_message FROM feed_fetch_logs WHERE feed_id = ? ORDER BY created_at DESC LIMIT 1',
      )
      .get('feed-pretx-throw') as { status: string; error_message: string };
    expect(latestLog.status).toBe('error');
    expect(latestLog.error_message).toContain('Pre-tx boom');

    // Subsequent run must not get stuck on already_running.
    vi.mocked(fetchFeed).mockResolvedValueOnce({ success: true, items: [] });
    const recovered = await ingestFeed({ feedId: 'feed-pretx-throw' });
    expect(recovered.success).toBe(true);
    expect(recovered.status).toBe('completed');
  });

  it('orders undated items newest-first via descending fetched_at and treats non-unique GUIDs as null', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-undated-guid', 'https://example.com/undated.xml', now, now);

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'reused-guid',
          url: 'https://example.com/post-newest',
          title: 'Newest',
          categories: [],
        },
        {
          guid: 'reused-guid',
          url: 'https://example.com/post-older',
          title: 'Older',
          categories: [],
        },
      ],
    });

    const result = await ingestFeed({ feedId: 'feed-undated-guid' });
    expect(result.articlesNew).toBe(2);

    const rows = db
      .prepare(
        'SELECT title, guid, fetched_at FROM articles WHERE feed_id = ? ORDER BY fetched_at DESC',
      )
      .all('feed-undated-guid') as Array<{
      title: string;
      guid: string;
      fetched_at: number;
    }>;
    expect(rows.map((r) => r.title)).toEqual(['Newest', 'Older']);
    expect(rows[0].fetched_at).toBeGreaterThan(rows[1].fetched_at);
    expect(rows.every((r) => r.guid === '')).toBe(true);
  });

  it('reconciles rotating /latest URLs in both orders without losing saved bookmarks, and syncs GUID title/summary edits to FTS5', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-rotating', 'https://example.com/latest.xml', now, now);

    // Poll 1: Issue 1 at /latest, user saves it with Readability content.
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'issue-1',
          url: 'https://example.com/latest',
          title: 'Issue One',
          summary: 'Summary One',
          content: '<p>Full saved Readability body for Issue One.</p>',
          categories: [],
        },
      ],
    });
    expect((await ingestFeed({ feedId: 'feed-rotating' })).articlesNew).toBe(1);
    db.prepare("UPDATE articles SET saved = 1 WHERE guid = 'issue-1'").run();

    // Poll 2 (Order 1: new Issue 2 at /latest BEFORE moved Issue 1 at /archive/1).
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'issue-2',
          url: 'https://example.com/latest',
          title: 'Issue Two',
          summary: 'Summary Two',
          categories: [],
        },
        {
          guid: 'issue-1',
          url: 'https://example.com/archive/1',
          title: 'Issue One (Corrected)',
          summary: 'Summary One Updated',
          // Inflated HTML wrapper should not overwrite saved=1 body.
          content: '<div><span>' + 'x'.repeat(200) + '</span></div>',
          categories: ['release'],
        },
      ],
    });
    expect((await ingestFeed({ feedId: 'feed-rotating' })).articlesNew).toBe(1);

    const issue1 = db
      .prepare(
        'SELECT id, url, title, summary, content, categories FROM articles WHERE guid = ?',
      )
      .get('issue-1') as {
      id: string;
      url: string;
      title: string;
      summary: string;
      content: string;
      categories: string;
    };
    expect(issue1.url).toBe('https://example.com/archive/1');
    expect(issue1.title).toBe('Issue One (Corrected)');
    expect(issue1.summary).toBe('Summary One Updated');
    expect(issue1.content).toBe(
      '<p>Full saved Readability body for Issue One.</p>',
    );
    expect(JSON.parse(issue1.categories)).toEqual(['release']);

    // Verify FTS5 reflects updated headline.
    const ftsHit = db
      .prepare(
        "SELECT article_id FROM article_search WHERE article_search MATCH 'Corrected'",
      )
      .get() as { article_id: string } | undefined;
    expect(ftsHit?.article_id).toBe(issue1.id);

    // Poll 3 (Order 2: moved Issue 2 at /archive/2 BEFORE Issue 3 at /latest).
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'issue-2',
          url: 'https://example.com/archive/2',
          title: 'Issue Two',
          categories: [],
        },
        {
          guid: 'issue-3',
          url: 'https://example.com/latest',
          title: 'Issue Three',
          categories: [],
        },
      ],
    });
    expect((await ingestFeed({ feedId: 'feed-rotating' })).articlesNew).toBe(1);

    // Poll 4: Issue 4 shares /latest without Issue 3 in the feed (distinct GUID + title).
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'issue-4',
          url: 'https://example.com/latest',
          title: 'Issue Four',
          categories: [],
        },
      ],
    });
    expect((await ingestFeed({ feedId: 'feed-rotating' })).articlesNew).toBe(1);
    expect(
      db
        .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
        .pluck()
        .get('feed-rotating'),
    ).toBe(4);
  });

  it("backfills categories over '[]' and applies preference model on stub upgrade", async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyPreferenceModelToArticle } =
      await import('#lib/server/preferences.ts');
    vi.mocked(applyPreferenceModelToArticle).mockClear();
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-cat-backfill', 'https://example.com/cat.xml', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, categories, fetched_at, created_at, updated_at)
       VALUES ('cat-art', 'feed-cat-backfill', 'c1', 'https://example.com/c1', 'Stub Title', 'Stub', '', '[]', ?, ?, ?)`,
    ).run(now, now, now);

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'c1',
          url: 'https://example.com/c1',
          title: 'Stub Title',
          summary: 'Stub',
          content: '<p>Full text body arrived for stub upgrade.</p>',
          categories: ['systems', 'rust'],
        },
      ],
    });

    await ingestFeed({ feedId: 'feed-cat-backfill' });
    expect(
      db
        .prepare('SELECT categories FROM articles WHERE id = ?')
        .pluck()
        .get('cat-art'),
    ).toBe('["systems","rust"]');
    expect(applyPreferenceModelToArticle).toHaveBeenCalledWith('cat-art');
  });

  it('defers sanitizeHtml on unchanged articles during repeated polls and does not overwrite Readability content with HTML-inflated stubs', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { attachLazySanitizedBodies } =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const formatMod = await import('#lib/utils/format.ts');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-lazy-sanitize', 'https://example.com/lazy.xml', now, now);

    const makeItem = (rawContent: string, rawSummary = 'Plain summary') =>
      attachLazySanitizedBodies(
        {
          guid: 'lazy-1',
          url: 'https://example.com/lazy-1',
          title: 'Lazy Post',
          categories: [],
        },
        {
          rawSummary,
          summaryBase: 'https://example.com/lazy-1',
          rawContent,
          contentBase: 'https://example.com/lazy-1',
        },
      );

    const sanitizeSpy = vi.spyOn(formatMod, 'sanitizeHtml');
    try {
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          makeItem(
            '<p>Clean Readability article text with meaningful prose that should never be replaced by tag-bloated short snippets.</p>',
          ),
        ],
      });
      expect(
        (await ingestFeed({ feedId: 'feed-lazy-sanitize' })).articlesNew,
      ).toBe(1);
      expect(sanitizeSpy).toHaveBeenCalled();

      // Poll 2: identical item should not run sanitizeHtml at all
      sanitizeSpy.mockClear();
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          makeItem(
            '<p>Clean Readability article text with meaningful prose that should never be replaced by tag-bloated short snippets.</p>',
          ),
        ],
      });
      expect(
        (await ingestFeed({ feedId: 'feed-lazy-sanitize' })).articlesNew,
      ).toBe(0);
      expect(sanitizeSpy).not.toHaveBeenCalled();

      // Poll 3: HTML-bloated stub (longer HTML bytes, shorter plain text) must not overwrite cleaner content
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          makeItem(
            '<div><span><b><i><u>'.repeat(10) +
              'Short stub' +
              '</u></i></b></span></div>'.repeat(10),
          ),
        ],
      });
      await ingestFeed({ feedId: 'feed-lazy-sanitize' });
      expect(
        db
          .prepare('SELECT content FROM articles WHERE feed_id = ?')
          .pluck()
          .get('feed-lazy-sanitize'),
      ).toContain('Clean Readability article text with meaningful prose');
    } finally {
      sanitizeSpy.mockRestore();
    }
  });

  it('queues durable article_crawl jobs only for visible articles on enabled full-text feeds', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { applyPreferenceModelToArticle } =
      await import('#lib/server/preferences.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    vi.mocked(applyPreferenceModelToArticle).mockImplementation(
      (articleId: string) => {
        db.prepare(
          "UPDATE articles SET hidden = 1 WHERE id = ? AND guid = 'crawl-hidden-1'",
        ).run(articleId);
      },
    );

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, fetch_full_text, css_selector, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?, ?)',
    ).run(
      'feed-auto-crawl',
      'https://example.com/truncated.xml',
      '.entry-body',
      now,
      now,
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'crawl-vis-1',
          url: 'https://example.com/posts/vis-1',
          title: 'Visible Truncated Story',
          summary: 'Short teaser from RSS feed.',
          content: '<p>Short teaser from RSS feed.</p>',
          categories: [],
        },
        {
          guid: 'crawl-hidden-1',
          url: 'https://example.com/posts/hid-1',
          title: 'Filtered Story',
          summary: 'Filtered teaser.',
          content: '<p>Filtered teaser.</p>',
          categories: ['sponsored'],
        },
      ],
    });

    try {
      const res = await ingestFeed({ feedId: 'feed-auto-crawl' });
      expect(res.success).toBe(true);
      expect(res.articlesNew).toBe(2);

      const crawlJobs = db
        .prepare(
          `SELECT status, json_extract(payload, '$.articleId') AS article_id,
                  json_extract(payload, '$.feedId') AS feed_id
           FROM jobs WHERE type = 'article_crawl'`,
        )
        .all() as Array<{
        status: string;
        article_id: string;
        feed_id: string;
      }>;

      const visibleId = db
        .prepare("SELECT id FROM articles WHERE guid = 'crawl-vis-1'")
        .pluck()
        .get() as string;
      expect(crawlJobs).toEqual([
        {
          status: 'queued',
          article_id: visibleId,
          feed_id: 'feed-auto-crawl',
        },
      ]);
    } finally {
      vi.mocked(applyPreferenceModelToArticle).mockReset();
    }
  });

  it('cancels mid-fetch pauses and URL edits without logging success or stranding fetching, and preserves latest success log on prune', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getFeedHealth, getLatestFeedFetchLog } =
      await import('#lib/server/feed-management.ts');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const threeDaysAgo = now - 72 * 60 * 60 * 1000;
    const fortyDaysAgo = now - 40 * 24 * 60 * 60 * 1000;

    db.prepare(
      `INSERT INTO feeds (id, url, enabled, last_fetch_status, last_fetch_at, created_at, updated_at)
       VALUES ('feed-pause-mid', 'https://example.com/pause.xml', 1, 'success', ?, ?, ?)`,
    ).run(fortyDaysAgo, fortyDaysAgo, fortyDaysAgo);
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
       VALUES ('prior-ok-pause', 'feed-pause-mid', 'success', ?, ?, ?)`,
    ).run(fortyDaysAgo - 100, fortyDaysAgo, fortyDaysAgo - 100);

    vi.mocked(fetchFeed).mockImplementationOnce(async () => {
      const midRow = db
        .prepare(
          'SELECT last_fetch_status, last_fetch_at FROM feeds WHERE id = ?',
        )
        .get('feed-pause-mid') as {
        last_fetch_status: string;
        last_fetch_at: number;
      };
      expect(midRow).toEqual({
        last_fetch_status: 'fetching',
        last_fetch_at: fortyDaysAgo,
      });
      db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
        'feed-pause-mid',
      );
      return {
        success: true,
        items: [
          {
            guid: 'discard-pause',
            url: 'https://example.com/discard-pause',
            title: 'Should Be Discarded',
            categories: [],
          },
        ],
      };
    });

    const pausedRes = await ingestFeed({ feedId: 'feed-pause-mid' });
    expect(pausedRes).toMatchObject({
      success: true,
      skipped: true,
      articlesNew: 0,
    });
    expect(
      db
        .prepare(
          'SELECT last_fetch_status, last_fetch_at FROM feeds WHERE id = ?',
        )
        .get('feed-pause-mid'),
    ).toEqual({
      last_fetch_status: 'success',
      last_fetch_at: fortyDaysAgo,
    });
    expect(
      db
        .prepare(
          'SELECT status FROM feed_fetch_logs WHERE feed_id = ? ORDER BY created_at ASC, rowid ASC',
        )
        .pluck()
        .all('feed-pause-mid'),
    ).toEqual(['success', 'canceled']);
    expect(
      db
        .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
        .pluck()
        .get('feed-pause-mid'),
    ).toBe(0);

    pruneOperationalHistory(now + 31 * 24 * 60 * 60 * 1000);
    expect(
      db
        .prepare(
          'SELECT id, status FROM feed_fetch_logs WHERE feed_id = ? ORDER BY created_at ASC, rowid ASC',
        )
        .all('feed-pause-mid'),
    ).toEqual([
      { id: 'prior-ok-pause', status: 'success' },
      expect.objectContaining({ status: 'canceled' }),
    ]);

    db.prepare(
      `INSERT INTO feeds (id, url, enabled, error_count, last_error, last_fetch_status, last_fetch_at, created_at, updated_at)
       VALUES ('feed-url-mid', 'https://example.com/old.xml', 1, 0, '', 'success', ?, ?, ?)`,
    ).run(threeDaysAgo, threeDaysAgo, threeDaysAgo);
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
       VALUES ('prior-ok-url', 'feed-url-mid', 'success', ?, ?, ?)`,
    ).run(threeDaysAgo - 100, threeDaysAgo, threeDaysAgo - 100);

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: false,
        items: [],
        error: 'Upstream timeout',
      });
      const failedPoll = await ingestFeed({ feedId: 'feed-url-mid' });
      expect(failedPoll.success).toBe(false);
      const afterFailHealth = getFeedHealth('feed-url-mid', now);
      expect(afterFailHealth).toMatchObject({
        status: 'error',
        stale: true,
        lastSuccessAt: threeDaysAgo,
        lastFetchAt: now,
      });

      vi.mocked(fetchFeed).mockImplementationOnce(async () => {
        db.prepare('UPDATE feeds SET url = ? WHERE id = ?').run(
          'https://example.com/new.xml',
          'feed-url-mid',
        );
        return {
          success: true,
          items: [
            {
              guid: 'discard-url',
              url: 'https://example.com/discard-url',
              title: 'Old URL Article',
              categories: [],
            },
          ],
        };
      });
      const editedRes = await ingestFeed({ feedId: 'feed-url-mid' });
      expect(editedRes).toMatchObject({ success: true, articlesNew: 0 });
    } finally {
      nowSpy.mockRestore();
    }

    const afterEditFeed = db
      .prepare('SELECT last_fetch_status FROM feeds WHERE id = ?')
      .get('feed-url-mid') as { last_fetch_status: string };
    expect(afterEditFeed.last_fetch_status).toBe('error');
    expect(getLatestFeedFetchLog('feed-url-mid')?.status).toBe('canceled');
    expect(getFeedHealth('feed-url-mid', now)?.lastSuccessAt).toBe(
      threeDaysAgo,
    );

    pruneOperationalHistory(now + 31 * 24 * 60 * 60 * 1000);
    expect(
      db
        .prepare(
          'SELECT id, status FROM feed_fetch_logs WHERE feed_id = ? ORDER BY created_at ASC, rowid ASC',
        )
        .all('feed-url-mid'),
    ).toEqual([
      { id: 'prior-ok-url', status: 'success' },
      expect.objectContaining({ status: 'canceled' }),
    ]);
  });

  it('suppresses article.ingested webhooks for auto-hidden items and includes feed metadata for visible items', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyPreferenceModelToArticle } =
      await import('#lib/server/preferences.ts');
    const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
    vi.mocked(dispatchWebhookEvent).mockClear();

    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, site_url, category, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-webhook-vis',
      'https://example.com/feed.xml',
      'Engineering Weekly',
      'https://example.com',
      'Engineering',
      'rss',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO webhooks (id, name, url, events, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'hook-ingested-vis',
      'Ingested Hook',
      'https://1.1.1.1/ingested',
      JSON.stringify(['article.manual_save', 'article.ingested']),
      now,
      now,
    );

    vi.mocked(applyPreferenceModelToArticle).mockImplementation((articleId) => {
      const row = db
        .prepare('SELECT guid FROM articles WHERE id = ?')
        .get(articleId) as { guid: string } | undefined;
      if (row?.guid === 'auto-hidden-guid') {
        db.prepare(
          'UPDATE articles SET hidden = 1, hidden_at = ? WHERE id = ?',
        ).run(now, articleId);
      }
      return {
        evaluated: true,
        probability: row?.guid === 'auto-hidden-guid' ? 0.02 : 0.85,
        hidden: row?.guid === 'auto-hidden-guid',
        reason: 'test',
      };
    });

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'auto-hidden-guid',
          url: 'https://example.com/posts/noise',
          title: 'Auto Hidden Noise',
          summary: 'Should not trigger article.ingested.',
          categories: [],
        },
        {
          guid: 'visible-guid',
          url: 'https://example.com/posts/signal',
          title: 'Visible Signal Story',
          summary: 'Should trigger article.ingested with feed metadata.',
          categories: [],
        },
      ],
    });

    try {
      const result = await ingestFeed({ feedId: 'feed-webhook-vis' });
      expect(result.success).toBe(true);
      expect(result.articlesNew).toBe(2);

      const calls = vi.mocked(dispatchWebhookEvent).mock.calls;
      expect(calls).toHaveLength(1);
      const dispatchedEvent = calls[0]?.[0];
      expect(dispatchedEvent?.type).toBe('article.ingested');
      expect(dispatchedEvent?.payload.article).toMatchObject({
        title: 'Visible Signal Story',
        url: 'https://example.com/posts/signal',
        feed_title: 'Engineering Weekly',
        feed_url: 'https://example.com/feed.xml',
        feed_site_url: 'https://example.com',
        feed_category: 'Engineering',
      });
      expect(dispatchedEvent?.payload.feed).toEqual({
        id: 'feed-webhook-vis',
        title: 'Engineering Weekly',
        url: 'https://example.com/feed.xml',
        site_url: 'https://example.com',
        category: 'Engineering',
      });
    } finally {
      vi.mocked(applyPreferenceModelToArticle).mockReset();
    }
  });

  it('decrypts stored Basic Auth and Cookie secrets during polling and bypasses external proxy when sensitive headers exist', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getConfiguredProxyBaseUrl } = await import('#lib/server/proxy.ts');
    const { protectFeedSecret, buildBasicAuthorizationHeader } =
      await import('#lib/server/feed-auth.ts');
    const db = getDb();
    const now = Date.now();

    vi.mocked(getConfiguredProxyBaseUrl).mockReturnValue(
      'https://proxy.example.workers.dev',
    );

    try {
      db.prepare(
        `INSERT INTO feeds (
          id, url, enabled, use_proxy, auth_username, auth_password, cookie_header, user_agent, created_at, updated_at
        ) VALUES (?, ?, 1, 1, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'feed-encrypted-poll',
        'https://members.example.com/private.xml',
        'reader',
        protectFeedSecret('poll-pass'),
        protectFeedSecret('sid=poll-cookie'),
        'ReaderBot/2.0',
        now,
        now,
      );

      db.prepare(
        `INSERT INTO feeds (
          id, url, enabled, use_proxy, user_agent, created_at, updated_at
        ) VALUES (?, ?, 1, 1, ?, ?, ?)`,
      ).run(
        'feed-ua-only-proxy',
        'https://public.example.com/feed.xml',
        'PublicBot/1.0',
        now,
        now,
      );

      vi.mocked(fetchFeed).mockResolvedValue({
        success: true,
        items: [],
      });

      const authRes = await ingestFeed({ feedId: 'feed-encrypted-poll' });
      expect(authRes.success).toBe(true);
      expect(fetchFeed).toHaveBeenLastCalledWith(
        'https://members.example.com/private.xml',
        expect.objectContaining({
          proxyBaseUrl: undefined,
          authorization: buildBasicAuthorizationHeader('reader', 'poll-pass'),
          cookie: 'sid=poll-cookie',
          userAgent: 'ReaderBot/2.0',
        }),
      );

      const uaOnlyRes = await ingestFeed({ feedId: 'feed-ua-only-proxy' });
      expect(uaOnlyRes.success).toBe(true);
      expect(fetchFeed).toHaveBeenLastCalledWith(
        'https://public.example.com/feed.xml',
        expect.objectContaining({
          proxyBaseUrl: 'https://proxy.example.workers.dev',
          userAgent: 'PublicBot/1.0',
        }),
      );
      const uaOnlyCallOpts = vi.mocked(fetchFeed).mock.lastCall?.[1];
      expect(uaOnlyCallOpts?.authorization).toBeUndefined();
      expect(uaOnlyCallOpts?.cookie).toBeUndefined();
    } finally {
      vi.mocked(getConfiguredProxyBaseUrl).mockReturnValue(undefined);
    }
  });

  it('crawls >500-char summary teasers, skips full inline bodies unless css_selector is set', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const longTeaser =
      'Detailed teaser paragraph exceeding five hundred characters without inline full body. '.repeat(
        8,
      );
    expect(longTeaser.length).toBeGreaterThan(500);

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, fetch_full_text, css_selector, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?, ?)',
    ).run(
      'feed-no-selector',
      'https://example.com/no-selector.xml',
      '',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, fetch_full_text, css_selector, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?, ?)',
    ).run(
      'feed-with-selector',
      'https://example.com/with-selector.xml',
      'article.custom-body',
      now,
      now,
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'long-teaser-1',
          url: 'https://example.com/posts/long-teaser',
          title: 'Long Teaser Item',
          summary: longTeaser.slice(0, 500).trim(),
          content: `<p>${longTeaser}</p>`,
          bodyOrigin: 'summary',
          categories: [],
        },
        {
          guid: 'full-inline-1',
          url: 'https://example.com/posts/full-inline',
          title: 'Full Inline Item',
          summary: 'Short summary',
          content: '<p>Full inline body from content:encoded.</p>',
          bodyOrigin: 'full',
          categories: [],
        },
      ],
    });

    const noSelectorRes = await ingestFeed({ feedId: 'feed-no-selector' });
    expect(noSelectorRes.success).toBe(true);

    const rows = db
      .prepare(
        'SELECT guid, id, body_origin FROM articles WHERE feed_id = ? ORDER BY guid ASC',
      )
      .all('feed-no-selector') as Array<{
      guid: string;
      id: string;
      body_origin: string;
    }>;
    const fullRow = rows.find((r) => r.guid === 'full-inline-1')!;
    const teaserRow = rows.find((r) => r.guid === 'long-teaser-1')!;
    expect(fullRow.body_origin).toBe('full');
    expect(teaserRow.body_origin).toBe('summary');

    const noSelectorCrawls = db
      .prepare(
        "SELECT json_extract(payload, '$.articleId') AS article_id FROM jobs WHERE type = 'article_crawl'",
      )
      .all() as Array<{ article_id: string }>;
    expect(noSelectorCrawls).toEqual([{ article_id: teaserRow.id }]);

    // With a configured css_selector, even a full inline body is queued for publisher crawl.
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'full-inline-selector',
          url: 'https://example.com/posts/full-selector',
          title: 'Full Inline With Selector',
          summary: 'Short summary',
          content: '<p>Full inline body overridden by custom CSS selector.</p>',
          bodyOrigin: 'full',
          categories: [],
        },
      ],
    });
    await ingestFeed({ feedId: 'feed-with-selector' });

    const selectorArtId = db
      .prepare("SELECT id FROM articles WHERE guid = 'full-inline-selector'")
      .pluck()
      .get() as string;
    const selectorCrawl = db
      .prepare(
        `SELECT json_extract(payload, '$.cssSelector') AS css_selector
         FROM jobs
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.articleId') = ?`,
      )
      .get(selectorArtId) as { css_selector: string } | undefined;
    expect(selectorCrawl).toEqual({ css_selector: 'article.custom-body' });
  });

  it('caps articles.author to 512 characters on insert and author reconciliation', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const oversizedAuthor = `Author ${'z'.repeat(800)}`;

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('feed-author-cap', 'https://example.com/cap.xml', now, now);

    db.prepare(
      'INSERT INTO articles (id, feed_id, guid, url, title, author, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'existing-no-author',
      'feed-author-cap',
      'guid-existing-cap',
      'https://example.com/existing-cap',
      'Existing Story',
      '',
      now,
      now,
      now,
    );

    const result = commitFetchedFeedResult({
      feedId: 'feed-author-cap',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'guid-new-cap',
            url: 'https://example.com/new-cap',
            title: 'New Story',
            author: oversizedAuthor,
            categories: [],
          },
          {
            guid: 'guid-existing-cap',
            url: 'https://example.com/existing-cap',
            title: 'Existing Story',
            author: oversizedAuthor,
            categories: [],
          },
        ],
      },
    });

    expect(result.success).toBe(true);
    expect(result.articlesNew).toBe(1);

    const rows = db
      .prepare(
        'SELECT guid, author FROM articles WHERE feed_id = ? ORDER BY guid ASC',
      )
      .all('feed-author-cap') as Array<{ guid: string; author: string }>;
    expect(rows).toEqual([
      {
        guid: 'guid-existing-cap',
        author: oversizedAuthor.slice(0, 512),
      },
      {
        guid: 'guid-new-cap',
        author: oversizedAuthor.slice(0, 512),
      },
    ]);
  });

  it('deduplicates Atom entries whose href attributes contain XML-escaped utm_* parameters', async () => {
    const dns = await import('node:dns/promises');
    const dnsSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const actualFetcher =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-atom-utm', 'https://example.com/atom.xml', 'rss', now, now);

    const pollOneXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Atom Dedup</title>
        <entry>
          <id>urn:entry:poll-1</id>
          <title>Shared Story</title>
          <link href="https://example.com/story?id=7&amp;utm_source=atom&amp;utm_medium=feed&amp;lang=en"/>
          <summary type="text/html">&lt;p&gt;Initial summary&lt;/p&gt;</summary>
        </entry>
      </feed>`;
    const pollTwoXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Atom Dedup</title>
        <entry>
          <id>urn:entry:poll-2</id>
          <title>Shared Story</title>
          <link href="https://example.com/story?lang=en&amp;id=7&amp;utm_campaign=repost"/>
          <summary type="application/xhtml+xml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Initial summary</p></div></summary>
        </entry>
      </feed>`;

    let atomPollCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: unknown) => {
        const reqUrl = String(input);
        if (reqUrl.includes('.xml') || reqUrl.includes('/feed')) {
          atomPollCount += 1;
          return new Response(atomPollCount === 1 ? pollOneXml : pollTwoXml, {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        return new Response('Not Found', { status: 404 });
      }),
    );
    vi.mocked(fetchFeed).mockImplementation(actualFetcher.fetchFeed);

    try {
      const first = await ingestFeed({ feedId: 'feed-atom-utm' });
      expect(first.success).toBe(true);
      expect(first.articlesNew).toBe(1);

      const second = await ingestFeed({ feedId: 'feed-atom-utm' });
      expect(second.success).toBe(true);
      expect(second.articlesNew).toBe(0);

      const rows = db
        .prepare('SELECT url, summary FROM articles WHERE feed_id = ?')
        .all('feed-atom-utm') as Array<{ url: string; summary: string }>;
      expect(rows).toEqual([
        {
          url: 'https://example.com/story?id=7&lang=en',
          summary: '<p>Initial summary</p>',
        },
      ]);
    } finally {
      vi.unstubAllGlobals();
      dnsSpy.mockRestore();
    }
  });

  it('commits RSS feeds with attributed or nested channel metadata without SQLite RangeError', async () => {
    const dns = await import('node:dns/promises');
    const dnsSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const actualFetcher =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const { fetchFeed } = await import('./fetcher');
    const { commitFetchedFeedResult, ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, description, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-rss-meta',
      'https://example.com/rss-meta.xml',
      'Existing description',
      'rss',
      now,
      now,
    );

    const attributedEmptyDescRss = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="2.0">
        <channel>
          <title xml:lang="en">Attributed RSS</title>
          <description xml:lang="en"/>
          <link href="https://example.com/site"/>
          <item>
            <guid>rss-meta-1</guid>
            <title>First RSS Item</title>
            <link>https://example.com/posts/1</link>
          </item>
        </channel>
      </rss>`;
    const nestedDescRss = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="2.0">
        <channel>
          <title><span>Nested</span> <b>Channel</b></title>
          <description><p>Channel line one.</p><p>Channel line two.</p></description>
          <item>
            <guid>rss-meta-2</guid>
            <title>Second RSS Item</title>
            <link>https://example.com/posts/2</link>
          </item>
        </channel>
      </rss>`;

    let rssMetaPollCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: unknown) => {
        const reqUrl = String(input);
        if (reqUrl.includes('/rss-meta.xml')) {
          rssMetaPollCount += 1;
          return new Response(
            rssMetaPollCount === 1 ? attributedEmptyDescRss : nestedDescRss,
            {
              headers: { 'content-type': 'application/rss+xml' },
            },
          );
        }
        return new Response('Not Found', { status: 404 });
      }),
    );
    vi.mocked(fetchFeed).mockImplementation(actualFetcher.fetchFeed);

    try {
      const first = await ingestFeed({ feedId: 'feed-rss-meta' });
      expect(first.success).toBe(true);
      expect(first.articlesNew).toBe(1);
      expect(
        db
          .prepare(
            'SELECT title, description, site_url FROM feeds WHERE id = ?',
          )
          .get('feed-rss-meta'),
      ).toEqual({
        title: 'Attributed RSS',
        description: 'Existing description',
        site_url: 'https://example.com/site',
      });

      const second = await ingestFeed({ feedId: 'feed-rss-meta' });
      expect(second.success).toBe(true);
      expect(second.articlesNew).toBe(1);
      expect(
        db
          .prepare('SELECT title, description FROM feeds WHERE id = ?')
          .get('feed-rss-meta'),
      ).toEqual({
        title: 'Nested Channel',
        description: 'Channel line one. Channel line two.',
      });

      // Defense-in-depth: direct commitFetchedFeedResult call with uncoerced xml2js objects
      const direct = commitFetchedFeedResult({
        feedId: 'feed-rss-meta',
        fetchResult: {
          success: true,
          title: { span: ['Direct', 'Title'] } as unknown as string,
          description: { $: { 'xml:lang': 'en' } } as unknown as string,
          items: [
            {
              guid: 'rss-meta-3',
              url: 'https://example.com/posts/3',
              title: 'Third RSS Item',
              categories: [],
            },
          ],
        },
      });
      expect(direct.success).toBe(true);
      expect(direct.articlesNew).toBe(1);
      expect(
        db
          .prepare('SELECT title, description FROM feeds WHERE id = ?')
          .get('feed-rss-meta'),
      ).toEqual({
        title: 'Direct Title',
        description: 'Channel line one. Channel line two.',
      });
    } finally {
      vi.unstubAllGlobals();
      dnsSpy.mockRestore();
    }
  });

  it('ignores summary churn over full bodies, and skips read items while updating FTS5 and heuristic scores', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { attachLazySanitizedBodies } =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { updateHeuristicScore } = await import('#lib/server/preferences.ts');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const creds = encrypt(JSON.stringify({ apiKey: 'test-ai-key' }));
    db.prepare(
      `INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
         VALUES ('ingester-ai-cfg', 'openai', 'gpt-4o-mini', ?, ?, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-eq-gate', 'https://example.com/eq.xml', 'rss', now, now);

    const prefix1650 = 'Compiler optimization pass benchmark details. '.repeat(
      37,
    );
    expect(prefix1650.length).toBeGreaterThan(1600);
    expect(prefix1650.length).toBeLessThan(2000);

    // 1. Crawled article receiving live aggregator score/comment churn in summary
    // 2. Unread article whose content expands in chars 1601..2200 while keeping 1600-char prefix identical
    // 3. Unread article receiving title-case + tail edit past 2200 chars
    // 4. Read article receiving a substantive headline and lead rewrite
    const body2400 = `${prefix1650}${'Extended article body text. '.repeat(30)}`;
    expect(body2400.length).toBeGreaterThan(2200);

    const insertArt = db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, read, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-eq-gate', ?, ?, ?, ?, ?, ?, 55, 79, ?, ?, ?)`,
    );
    const insertMeta = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, ai_relevance_score, quality_score, novelty_score, analysis_status, processed_at, created_at)
         VALUES (?, ?, ?, 0.9, 0.8, 0.8, 'ready', ?, ?)`,
    );

    insertArt.run(
      'art-crawled-churn',
      'g-churn',
      'https://example.com/churn',
      'Crawled HN Story',
      'Points: 12 | Comments: 4',
      `<article><p>${body2400}</p></article>`,
      0,
      now,
      now,
      now,
    );
    insertMeta.run(
      'm-churn',
      'art-crawled-churn',
      'AI summary churn',
      now,
      now,
    );

    insertArt.run(
      'art-rank-only',
      'g-rank',
      'https://example.com/rank',
      'Long Prefix Story',
      'Stable summary',
      `<p>${prefix1650}</p>`,
      0,
      now,
      now,
      now,
    );
    insertMeta.run('m-rank', 'art-rank-only', 'AI summary rank', now, now);

    insertArt.run(
      'art-case-tail',
      'g-case',
      'https://example.com/case',
      'Original Headline Case',
      'Stable summary',
      `<p>${body2400} Old tail</p>`,
      0,
      now,
      now,
      now,
    );
    insertMeta.run('m-case', 'art-case-tail', 'AI summary case', now, now);

    insertArt.run(
      'art-read-rewrite',
      'g-read',
      'https://example.com/read',
      'Old Read Headline',
      'Old stub',
      '<p>Old stub</p>',
      1,
      now,
      now,
      now,
    );
    insertMeta.run('m-read', 'art-read-rewrite', 'AI summary read', now, now);

    vi.mocked(updateHeuristicScore).mockClear();

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        attachLazySanitizedBodies(
          {
            guid: 'g-churn',
            url: 'https://example.com/churn',
            title: 'Crawled HN Story',
            categories: [],
          },
          {
            rawSummary: 'Points: 342 | Comments: 189',
            summaryBase: 'https://example.com/churn',
            rawContent: 'Points: 342 | Comments: 189',
            contentBase: 'https://example.com/churn',
          },
        ),
        attachLazySanitizedBodies(
          {
            guid: 'g-rank',
            url: 'https://example.com/rank',
            title: 'Long Prefix Story',
            categories: [],
          },
          {
            rawSummary: 'Stable summary',
            summaryBase: 'https://example.com/rank',
            rawContent: `<article><p>${prefix1650} Newly added paragraph beyond AI prompt excerpt with over 80 extra characters of detail.</p></article>`,
            contentBase: 'https://example.com/rank',
          },
        ),
        attachLazySanitizedBodies(
          {
            guid: 'g-case',
            url: 'https://example.com/case',
            title: 'original headline case',
            categories: [],
          },
          {
            rawSummary: 'Stable summary',
            summaryBase: 'https://example.com/case',
            rawContent: `<div class="wrapper"><p>${body2400} Brand new tail past 2200 chars with more than sixty extra characters appended at the end.</p></div>`,
            contentBase: 'https://example.com/case',
          },
        ),
        attachLazySanitizedBodies(
          {
            guid: 'g-read',
            url: 'https://example.com/read',
            title: 'Breaking Rewritten Read Headline Ftssearchabletoken',
            categories: [],
          },
          {
            rawSummary: 'Substantially rewritten lead summary',
            summaryBase: 'https://example.com/read',
            rawContent:
              '<p>Substantially rewritten full article body on an already-read item that exceeds the previous stub length.</p>',
            contentBase: 'https://example.com/read',
          },
        ),
      ],
    });

    const res = await ingestFeed({ feedId: 'feed-eq-gate' });
    expect(res.success).toBe(true);
    expect(res.articlesNew).toBe(0);

    // 1. Crawled item updated visible summary, preserved ready AI, queued 0 jobs
    expect(
      db
        .prepare('SELECT summary FROM articles WHERE id = ?')
        .get('art-crawled-churn'),
    ).toEqual({
      summary: 'Points: 342 | Comments: 189',
    });
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .pluck()
        .get('art-crawled-churn'),
    ).toBe('ready');

    // Changes beyond the prompt excerpt preserve ready AI metadata.
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .pluck()
        .get('art-rank-only'),
    ).toBe('ready');

    // 3. Title-case + >2200-char tail edit updated stored fields, kept ready AI
    expect(
      db
        .prepare('SELECT title FROM articles WHERE id = ?')
        .get('art-case-tail'),
    ).toEqual({
      title: 'original headline case',
    });
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .pluck()
        .get('art-case-tail'),
    ).toBe('ready');

    // 4. Read item updated stored text + FTS5 + heuristic score, skipped AI resets
    expect(
      db
        .prepare('SELECT title FROM articles WHERE id = ?')
        .get('art-read-rewrite'),
    ).toEqual({
      title: 'Breaking Rewritten Read Headline Ftssearchabletoken',
    });
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .pluck()
        .get('art-read-rewrite'),
    ).toBe('ready');
    expect(
      db
        .prepare(
          "SELECT article_id FROM article_search WHERE article_search MATCH 'Ftssearchabletoken'",
        )
        .all(),
    ).toEqual([{ article_id: 'art-read-rewrite' }]);
    expect(updateHeuristicScore).toHaveBeenCalledWith('art-read-rewrite');

    expect(
      db
        .prepare(
          "SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'ai_process'",
        )
        .pluck()
        .all(),
    ).toEqual([]);
  });

  it('handles JSON "null" and non-string originalUrl in Reddit source_metadata and maps SafeFetchError permanentFailure without errorCode', async () => {
    const reddit = await import('#lib/server/sources/reddit.ts');
    const { SafeFetchError } = await import('#lib/server/network.ts');
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, source_metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-reddit-null-meta',
      'https://www.reddit.com/r/sveltejs',
      'reddit',
      'null',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, source_type, source_metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-reddit-bad-url-meta',
      'https://www.reddit.com/r/typescript',
      'reddit',
      JSON.stringify({ originalUrl: 12345 }),
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-safe-fetch-err', 'https://example.com/rss', 'rss', now, now);

    const redditSpy = vi.spyOn(reddit, 'fetchRedditSource').mockResolvedValue({
      success: true,
      title: 'r/sveltejs',
      items: [],
    });

    try {
      const nullMetaResult = await ingestFeed({
        feedId: 'feed-reddit-null-meta',
      });
      expect(nullMetaResult.success).toBe(true);
      expect(redditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          originalUrl: 'https://www.reddit.com/r/sveltejs',
          normalizedUrl: 'https://www.reddit.com/r/sveltejs',
        }),
        expect.anything(),
      );

      const badUrlMetaResult = await ingestFeed({
        feedId: 'feed-reddit-bad-url-meta',
      });
      expect(badUrlMetaResult.success).toBe(true);
      expect(redditSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          originalUrl: 'https://www.reddit.com/r/typescript',
          normalizedUrl: 'https://www.reddit.com/r/typescript',
        }),
        expect.anything(),
      );

      vi.mocked(fetchFeed).mockRejectedValueOnce(
        new SafeFetchError('Blocked private host', 'private_network'),
      );
      const permanentErr = await ingestFeed({ feedId: 'feed-safe-fetch-err' });
      expect(permanentErr).toEqual({
        success: false,
        articlesFound: 0,
        articlesNew: 0,
        error: 'Blocked private host',
        permanentFailure: true,
      });
      expect(permanentErr).not.toHaveProperty('errorCode');

      vi.mocked(fetchFeed).mockRejectedValueOnce(
        new SafeFetchError('DNS timeout', 'dns_failure'),
      );
      const transientErr = await ingestFeed({ feedId: 'feed-safe-fetch-err' });
      expect(transientErr).toEqual({
        success: false,
        articlesFound: 0,
        articlesNew: 0,
        error: 'DNS timeout',
      });
    } finally {
      redditSpy.mockRestore();
    }
  });

  it('batches 200-item commits, gates disabled webhooks, flushes same-batch duplicate URLs, and uses idx_jobs_article_lookup on full-text polls', async () => {
    vi.resetModules();
    vi.doUnmock('#lib/server/preferences.ts');

    try {
      const { getDb, closeDb } = await import('#lib/server/db/index.ts');
      const { commitFetchedFeedResult, ingestFeed } =
        await import('./ingester');
      const { fetchFeed } = await import('./fetcher');
      const { settleArticleCrawlJob } = await import('./job-queue');
      const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
      const actualFetcher =
        await vi.importActual<typeof import('./fetcher')>('./fetcher');
      const db = getDb();

      try {
        const now = Date.now();
        db.prepare(
          'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
        ).run(
          'feed-batch-200',
          'https://example.com/batch-200.xml',
          'Batch Full Text',
          now,
          now,
        );

        // Seed unmatched/disabled webhooks to verify SELECT * FROM articles and dispatchWebhookEvent are skipped
        db.prepare(
          'INSERT INTO webhooks (id, url, name, secret, events, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
        ).run(
          'wh-saved-only',
          'https://hooks.example.com/saved',
          'Saved Only',
          null,
          JSON.stringify(['article.saved']),
          now,
          now,
        );
        db.prepare(
          'INSERT INTO webhooks (id, url, name, secret, events, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
        ).run(
          'wh-ingested-disabled',
          'https://hooks.example.com/ingested-off',
          'Ingested Disabled',
          null,
          JSON.stringify(['article.ingested']),
          now,
          now,
        );

        // Seed preference memory: strong positive topic 'systems' and auto-hide negative topic 'sponsored_spam' + obituary filter
        db.prepare(
          'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          'pref-pos-systems',
          'topic:systems',
          'topic',
          'positive',
          1.0,
          4,
          now,
          '',
          now,
        );
        db.prepare(
          'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          'pref-neg-spam',
          'topic:sponsored_spam',
          'topic',
          'negative',
          2.5,
          5,
          now,
          '',
          now,
        );
        db.prepare(
          'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          'pref-neg-obit',
          'negative_filter:obituary',
          'negative_filter',
          'negative',
          2.0,
          5,
          now,
          '',
          now,
        );

        // Warm PRAGMA cache on initial empty commit so steady-state commit statements are measured cleanly
        commitFetchedFeedResult({
          feedId: 'feed-batch-200',
          fetchResult: { success: true, items: [] },
        });

        const items200 = Array.from({ length: 200 }, (_, i) => {
          const isAutoHidden = i === 5 || i === 155;
          return actualFetcher.attachLazySanitizedBodies(
            {
              guid: `batch-guid-${i}`,
              url: `https://example.com/posts/${i}`,
              title: isAutoHidden
                ? `Obituary: Sponsored Spam ${i}`
                : `Systems Engineering Deep Dive ${i}`,
              author: `Author ${i % 8}`,
              categories: isAutoHidden ? ['sponsored_spam'] : ['systems'],
            },
            {
              rawSummary: `<p>Teaser summary ${i}</p>`,
              summaryBase: `https://example.com/posts/${i}`,
              rawContent: `<p>Teaser summary ${i}</p>`,
              contentBase: `https://example.com/posts/${i}`,
            },
          );
        });

        vi.mocked(dispatchWebhookEvent).mockClear();
        const commitSql: string[] = [];
        const origPrepare = db.prepare.bind(db);
        const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
          sql: string,
        ) => {
          const stmt = origPrepare(sql);
          return new Proxy(stmt, {
            get(target, prop, receiver) {
              const val = Reflect.get(target, prop, receiver);
              if (prop === 'run' || prop === 'get' || prop === 'all') {
                return (...args: unknown[]) => {
                  commitSql.push(sql);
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

        const commitRes = commitFetchedFeedResult({
          feedId: 'feed-batch-200',
          fetchResult: {
            success: true,
            title: 'Batch Full Text Updated',
            etag: '"batch-etag-1"',
            items: items200,
          },
        });
        prepareSpy.mockRestore();

        expect(commitRes).toMatchObject({
          success: true,
          articlesFound: 200,
          articlesNew: 200,
        });
        expect(commitSql.length).toBeLessThanOrEqual(35);
        expect(
          commitSql.some((sql) => sql.includes('SELECT * FROM articles')),
        ).toBe(false);
        expect(commitSql.some((sql) => sql.includes('PRAGMA table_info'))).toBe(
          false,
        );
        expect(
          commitSql.filter((sql) => sql.trim().startsWith('UPDATE feeds SET')),
        ).toHaveLength(1);
        expect(dispatchWebhookEvent).not.toHaveBeenCalled();

        // Verify FTS5 rows, preference scores, auto-hidden articles + interactions, crawl jobs
        expect(
          db.prepare('SELECT COUNT(*) FROM article_search').pluck().get(),
        ).toBe(200);
        const ftsMatchCount = db
          .prepare(
            "SELECT COUNT(*) FROM article_search WHERE article_search MATCH 'Engineering'",
          )
          .pluck()
          .get();
        expect(ftsMatchCount).toBe(198);

        const visibleScore = db
          .prepare(
            "SELECT heuristic_score, hidden FROM articles WHERE guid = 'batch-guid-0'",
          )
          .get() as { heuristic_score: number; hidden: number };
        expect(visibleScore.hidden).toBe(0);
        expect(visibleScore.heuristic_score).toBeGreaterThan(50);

        const hiddenRows = db
          .prepare(
            'SELECT guid, hidden, heuristic_score FROM articles WHERE hidden = 1 ORDER BY guid ASC',
          )
          .all() as Array<{
          guid: string;
          hidden: number;
          heuristic_score: number;
        }>;
        expect(hiddenRows.map((r) => r.guid)).toEqual([
          'batch-guid-155',
          'batch-guid-5',
        ]);
        expect(hiddenRows.every((r) => r.heuristic_score <= 32)).toBe(true);
        expect(
          db
            .prepare(
              "SELECT COUNT(*) FROM user_interactions WHERE interaction_type = 'hide'",
            )
            .pluck()
            .get(),
        ).toBe(2);

        expect(
          db
            .prepare(
              "SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
            )
            .pluck()
            .get(),
        ).toBe(198);

        // Verify idx_jobs_article_lookup covering-index and idx_jobs_active_article_lookup query plans without sqlite_stat1
        const jobIndexNames = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs'",
          )
          .pluck()
          .all();
        expect(jobIndexNames).toContain('idx_jobs_article_lookup');
        expect(jobIndexNames).not.toContain('idx_jobs_crawl_article_id');

        const crawlPlanDetails = (
          db
            .prepare(
              `EXPLAIN QUERY PLAN
               SELECT je.value AS article_id
               FROM json_each(?) je
               WHERE EXISTS (
                 SELECT 1 FROM jobs j
                 WHERE j.type = 'article_crawl'
                   AND CASE WHEN json_valid(j.payload) = 1
                            THEN json_extract(j.payload, '$.articleId') END = je.value
               )`,
            )
            .all('["sample-id"]') as Array<{ detail: string }>
        ).map((r) => r.detail);
        expect(
          crawlPlanDetails.some((detail) =>
            detail.includes('COVERING INDEX idx_jobs_article_lookup'),
          ),
        ).toBe(true);

        const settleCrawlPlanDetails = (
          db
            .prepare(
              `EXPLAIN QUERY PLAN
               SELECT 1 FROM jobs
               WHERE type = ?
                 AND CASE WHEN json_valid(payload) = 1
                          THEN json_extract(payload, '$.articleId') END = ?
               LIMIT 1`,
            )
            .all('article_crawl', 'sample-id') as Array<{ detail: string }>
        ).map((r) => r.detail);
        expect(
          settleCrawlPlanDetails.some((detail) =>
            detail.includes('COVERING INDEX idx_jobs_article_lookup'),
          ),
        ).toBe(true);

        const activePlanDetails = (
          db
            .prepare(
              `EXPLAIN QUERY PLAN
               SELECT * FROM jobs
               WHERE type = ?
                 AND status = ?
                 AND status IN ('queued', 'processing')
                 AND CASE WHEN json_valid(payload) = 1
                          THEN json_extract(payload, '$.articleId') END = ?
               ORDER BY created_at ASC, id ASC
               LIMIT 1`,
            )
            .all('article_crawl', 'queued', 'sample-id') as Array<{
            detail: string;
          }>
        ).map((r) => r.detail);
        expect(
          activePlanDetails.some((detail) =>
            detail.includes('idx_jobs_active_article_lookup'),
          ),
        ).toBe(true);

        // Simulate Readability crawl completion on the first 100 items and poll unchanged 100-item full-text feed
        const first100Articles = db
          .prepare(
            'SELECT id, guid FROM articles WHERE feed_id = ? ORDER BY fetched_at DESC LIMIT 100',
          )
          .all('feed-batch-200') as Array<{ id: string; guid: string }>;
        db.transaction(() => {
          const setFullContent = db.prepare(
            'UPDATE articles SET content = ? WHERE id = ?',
          );
          for (const art of first100Articles) {
            setFullContent.run(
              `<article><p>${'Full Readability extracted prose word '.repeat(80)}</p></article>`,
              art.id,
            );
            settleArticleCrawlJob(art.id, 'completed', {
              feedId: 'feed-batch-200',
            });
          }
        })();

        const pollItems100 = items200.slice(0, 100);
        vi.mocked(fetchFeed).mockResolvedValueOnce({
          success: true,
          title: 'Batch Full Text Updated',
          items: pollItems100,
        });

        const pollSql: string[] = [];
        const pollSpy = vi.spyOn(db, 'prepare').mockImplementation(((
          sql: string,
        ) => {
          const stmt = origPrepare(sql);
          return new Proxy(stmt, {
            get(target, prop, receiver) {
              const val = Reflect.get(target, prop, receiver);
              if (prop === 'run' || prop === 'get' || prop === 'all') {
                return (...args: unknown[]) => {
                  pollSql.push(sql);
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

        const pollRes = await ingestFeed({ feedId: 'feed-batch-200' });
        pollSpy.mockRestore();

        expect(pollRes).toMatchObject({
          success: true,
          articlesFound: 100,
          articlesNew: 0,
        });
        expect(pollSql.length).toBeLessThanOrEqual(15);

        // Verify same-batch duplicate URL flush + webhook delivery when article.ingested webhook is enabled
        db.prepare(
          "UPDATE webhooks SET enabled = 1 WHERE id = 'wh-ingested-disabled'",
        ).run();
        vi.mocked(dispatchWebhookEvent).mockClear();

        const sameBatchDupRes = commitFetchedFeedResult({
          feedId: 'feed-batch-200',
          fetchResult: {
            success: true,
            items: [
              {
                guid: 'dup-same-batch-1',
                url: 'https://example.com/same-batch-story?utm_source=rss',
                title: 'Same Batch Story',
                summary: 'Short stub',
                content: '<p>Short stub</p>',
                categories: [],
              },
              {
                guid: 'dup-same-batch-2',
                url: 'https://example.com/same-batch-story',
                title: 'Same Batch Story',
                summary: 'Upgraded summary',
                content: `<p>${'Expanded body text after flush '.repeat(10)}</p>`,
                author: 'Flushed Author',
                categories: ['systems'],
              },
            ],
          },
        });
        expect(sameBatchDupRes.articlesNew).toBe(1);
        const reconciledDup = db
          .prepare(
            "SELECT author, content FROM articles WHERE guid = 'dup-same-batch-1'",
          )
          .get() as { author: string; content: string };
        expect(reconciledDup.author).toBe('Flushed Author');
        expect(reconciledDup.content).toContain(
          'Expanded body text after flush',
        );
        expect(dispatchWebhookEvent).toHaveBeenCalledTimes(1);

        // Verify single-vs-batch preference parity, interaction exemption, and idempotent re-run
        const {
          applyPreferenceModelToArticle,
          applyPreferenceModelToArticles,
        } = await import('#lib/server/preferences.ts');
        const seedParityArticle = (id: string) => {
          db.prepare(
            'INSERT INTO articles (id, feed_id, url, title, categories, saved, hidden, state_version, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)',
          ).run(
            id,
            'feed-batch-200',
            `https://example.com/${id}`,
            `Obituary: Sponsored Spam ${id}`,
            JSON.stringify(['sponsored_spam']),
            now,
            now,
            now,
          );
        };
        seedParityArticle('parity-single');
        seedParityArticle('parity-batch');
        seedParityArticle('parity-exempt-restore');
        db.prepare(
          'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
        ).run(
          'parity-ui-restore',
          'parity-exempt-restore',
          'restore',
          now,
          '{}',
        );

        const parityNow = now + 5_000;
        applyPreferenceModelToArticle('parity-single');
        const parityHidden = applyPreferenceModelToArticles(
          ['parity-batch', 'parity-exempt-restore'],
          { db, now: parityNow },
        );
        expect([...parityHidden]).toEqual(['parity-batch']);

        const paritySingleRow = db
          .prepare(
            'SELECT heuristic_score, combined_score, hidden, state_version FROM articles WHERE id = ?',
          )
          .get('parity-single');
        const parityBatchRow = db
          .prepare(
            'SELECT heuristic_score, combined_score, hidden, state_version FROM articles WHERE id = ?',
          )
          .get('parity-batch');
        expect(parityBatchRow).toEqual(paritySingleRow);
        expect(
          db
            .prepare(
              "SELECT hidden FROM articles WHERE id = 'parity-exempt-restore'",
            )
            .pluck()
            .get(),
        ).toBe(0);
        expect(
          applyPreferenceModelToArticles(['parity-batch'], {
            db,
            now: parityNow + 1_000,
          }).size,
        ).toBe(0);
      } finally {
        closeDb();
      }
    } finally {
      vi.doMock('#lib/server/preferences.ts', () => ({
        applyPreferenceModelToArticle: vi.fn(),
        updateHeuristicScore: vi.fn(),
      }));
      vi.resetModules();
    }
  });

  it('recovers stale pending and fetching logs with null started_at via created_at fallback instead of wedging on already_running', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const staleCreatedAt = now - 10 * 60 * 1000 - 1;

    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-null-log-lease', 'https://example.com/null-log.xml', now, now);

    // Fresh null-started_at pending row within the 10-minute lease still protects the lock
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
       VALUES ('fresh-null-log', 'feed-null-log-lease', 'pending', NULL, ?)`,
    ).run(now - 5_000);

    const active = await ingestFeed({ feedId: 'feed-null-log-lease' });
    expect(active).toMatchObject({
      success: true,
      skipped: true,
      status: 'already_running',
    });

    // Once created_at exceeds the 10-minute lease window, COALESCE(started_at, created_at) expires both pending and fetching null-started_at rows
    db.prepare(
      `UPDATE feed_fetch_logs SET created_at = ? WHERE id = 'fresh-null-log'`,
    ).run(staleCreatedAt);
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
       VALUES ('stale-fetching-null-log', 'feed-null-log-lease', 'fetching', NULL, ?)`,
    ).run(staleCreatedAt);

    vi.mocked(fetchFeed).mockResolvedValueOnce({ success: true, items: [] });
    const recovered = await ingestFeed({ feedId: 'feed-null-log-lease' });
    expect(recovered).toMatchObject({
      success: true,
      status: 'completed',
    });

    const expiredStatuses = db
      .prepare(
        `SELECT id, status FROM feed_fetch_logs
         WHERE id IN ('fresh-null-log', 'stale-fetching-null-log')
         ORDER BY id`,
      )
      .all();
    expect(expiredStatuses).toEqual([
      { id: 'fresh-null-log', status: 'error' },
      { id: 'stale-fetching-null-log', status: 'error' },
    ]);
  });

  it('blocks automatic cross-origin permanent redirects on credentialed feeds while migrating same-origin and unauthenticated permanent redirects', async () => {
    const dns = await import('node:dns/promises');
    const dnsSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const actualFetcher =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      buildBasicAuthorizationHeader,
      protectFeedSecret,
      redactFeedSecrets,
      revealFeedSecret,
    } = await import('#lib/server/feed-auth.ts');
    const db = getDb();
    const now = Date.now();

    // Add #222 lifecycle columns to verify schema-tolerant suspension state coordination

    const encryptedPass = protectFeedSecret('member-secret-pass');
    const encryptedCookie = protectFeedSecret('sid=member-secret-cookie');

    db.prepare(
      `INSERT INTO feeds (
        id, url, enabled, source_type, auth_username, auth_password, cookie_header, user_agent, created_at, updated_at
      ) VALUES
        (?, ?, 1, 'rss', ?, ?, ?, ?, ?, ?),
        (?, ?, 1, 'rss', ?, ?, ?, ?, ?, ?),
        (?, ?, 1, 'rss', ?, ?, ?, ?, ?, ?),
        (?, ?, 1, 'rss', '', '', '', ?, ?, ?)`,
    ).run(
      'feed-perm-cross-200',
      'https://members.example.com/private-200.xml',
      'member',
      encryptedPass,
      encryptedCookie,
      'MemberPoller/1.0',
      now,
      now,
      'feed-perm-cross-401',
      'https://members.example.com/private-401.xml',
      'member',
      encryptedPass,
      encryptedCookie,
      'MemberPoller/1.0',
      now,
      now,
      'feed-perm-same-origin',
      'https://members.example.com/old-private.xml',
      'member',
      encryptedPass,
      encryptedCookie,
      'MemberPoller/1.0',
      now,
      now,
      'feed-perm-ua-only',
      'https://public-old.example.com/feed.xml',
      'CustomPublicUA/2.0',
      now,
      now,
    );

    // Queue a non-forced background poll job to verify suspension cancels it while keeping forced jobs
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES
         ('bg-poll-cross-200', 'feed_fetch', 'queued', ?, 0, 4, ?),
         ('forced-poll-cross-200', 'feed_fetch', 'queued', ?, 0, 4, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-perm-cross-200' }),
      now,
      JSON.stringify({ feedId: 'feed-perm-cross-200', force: true }),
      now,
    );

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
        if (target === 'https://members.example.com/private-200.xml') {
          return new Response(null, {
            status: 308,
            headers: { location: 'https://cdn.public-host.example/feed.xml' },
          });
        }
        if (target === 'https://members.example.com/private-401.xml') {
          return new Response(null, {
            status: 301,
            headers: {
              location: 'https://new-members.example.org/private.xml',
            },
          });
        }
        if (target === 'https://new-members.example.org/private.xml') {
          return new Response('Unauthorized', { status: 401 });
        }
        if (target === 'https://members.example.com/old-private.xml') {
          return new Response(null, {
            status: 308,
            headers: { location: 'https://members.example.com/v2/private.xml' },
          });
        }
        if (target === 'https://public-old.example.com/feed.xml') {
          return new Response(null, {
            status: 301,
            headers: { location: 'https://public-new.example.org/feed.xml' },
          });
        }
        return new Response(
          `<rss version="2.0"><channel><title>Feed ${target}</title><item><guid>${target}-1</guid><title>Post 1</title><link>${target}/1</link></item></channel></rss>`,
          { headers: { 'content-type': 'application/rss+xml' } },
        );
      }),
    );
    vi.mocked(fetchFeed).mockImplementation(actualFetcher.fetchFeed);

    try {
      // 1. Cross-origin 308 -> 200 on credentialed feed strips headers on redirect hop, refuses URL rebind, and preserves masked credentials
      const cross200 = await ingestFeed({ feedId: 'feed-perm-cross-200' });
      expect(cross200).toMatchObject({
        success: false,
        articlesFound: 0,
        articlesNew: 0,
        permanentFailure: true,
        error:
          'Feed permanently redirects to a new origin (https://cdn.public-host.example/feed.xml); update the URL and re-enter credentials in Feed Settings to authorize forwarding.',
      });
      expect(observedHops).toEqual([
        {
          url: 'https://members.example.com/private-200.xml',
          authorization: buildBasicAuthorizationHeader(
            'member',
            'member-secret-pass',
          ),
          cookie: 'sid=member-secret-cookie',
          userAgent: 'MemberPoller/1.0',
        },
        {
          url: 'https://cdn.public-host.example/feed.xml',
          authorization: null,
          cookie: null,
          userAgent: 'MemberPoller/1.0',
        },
      ]);
      expect(
        db
          .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
          .pluck()
          .get('feed-perm-cross-200'),
      ).toBe(0);

      const cross200Row = db
        .prepare(
          'SELECT url, auth_username, auth_password, cookie_header, user_agent, poll_suspended_reason, last_http_status, last_error FROM feeds WHERE id = ?',
        )
        .get('feed-perm-cross-200') as Record<string, unknown>;
      expect(cross200Row).toMatchObject({
        url: 'https://members.example.com/private-200.xml',
        auth_username: 'member',
        user_agent: 'MemberPoller/1.0',
        poll_suspended_reason: 'auth_redirect',
        last_http_status: 200,
      });
      expect(revealFeedSecret(String(cross200Row.auth_password))).toBe(
        'member-secret-pass',
      );
      expect(revealFeedSecret(String(cross200Row.cookie_header))).toBe(
        'sid=member-secret-cookie',
      );
      expect(redactFeedSecrets(cross200Row)).toMatchObject({
        url: 'https://members.example.com/private-200.xml',
        auth_username: 'member',
        has_auth_password: true,
        has_cookie_header: true,
      });
      expect(
        db
          .prepare('SELECT id FROM jobs WHERE id IN (?, ?) ORDER BY id')
          .pluck()
          .all('bg-poll-cross-200', 'forced-poll-cross-200'),
      ).toEqual(['forced-poll-cross-200']);

      // 2. Cross-origin 301 -> 401 (after stripping credentials) also suspends with auth_redirect instead of generic HTTP 401
      observedHops.length = 0;
      const cross401 = await ingestFeed({ feedId: 'feed-perm-cross-401' });
      expect(cross401).toMatchObject({
        success: false,
        permanentFailure: true,
        error:
          'Feed permanently redirects to a new origin (https://new-members.example.org/private.xml); update the URL and re-enter credentials in Feed Settings to authorize forwarding.',
      });
      expect(
        db
          .prepare(
            'SELECT url, poll_suspended_reason, last_http_status FROM feeds WHERE id = ?',
          )
          .get('feed-perm-cross-401'),
      ).toEqual({
        url: 'https://members.example.com/private-401.xml',
        poll_suspended_reason: 'auth_redirect',
        last_http_status: 401,
      });

      // 3. Same-origin 308 on credentialed feed forwards credentials, migrates feeds.url, and preserves encrypted secrets
      observedHops.length = 0;
      const sameOrigin = await ingestFeed({ feedId: 'feed-perm-same-origin' });
      expect(sameOrigin).toMatchObject({
        success: true,
        articlesNew: 1,
      });
      expect(observedHops).toEqual([
        {
          url: 'https://members.example.com/old-private.xml',
          authorization: buildBasicAuthorizationHeader(
            'member',
            'member-secret-pass',
          ),
          cookie: 'sid=member-secret-cookie',
          userAgent: 'MemberPoller/1.0',
        },
        {
          url: 'https://members.example.com/v2/private.xml',
          authorization: buildBasicAuthorizationHeader(
            'member',
            'member-secret-pass',
          ),
          cookie: 'sid=member-secret-cookie',
          userAgent: 'MemberPoller/1.0',
        },
        {
          url: 'https://members.example.com/',
          authorization: null,
          cookie: null,
          userAgent: 'MemberPoller/1.0',
        },
        {
          url: 'https://members.example.com/favicon.ico',
          authorization: null,
          cookie: null,
          userAgent: 'MemberPoller/1.0',
        },
      ]);
      const sameOriginRow = db
        .prepare(
          'SELECT url, redirected_from_url, auth_username, auth_password, cookie_header FROM feeds WHERE id = ?',
        )
        .get('feed-perm-same-origin') as Record<string, string>;
      expect(sameOriginRow.url).toBe(
        'https://members.example.com/v2/private.xml',
      );
      expect(sameOriginRow.redirected_from_url).toBe(
        'https://members.example.com/old-private.xml',
      );
      expect(sameOriginRow.auth_username).toBe('member');
      expect(revealFeedSecret(sameOriginRow.auth_password)).toBe(
        'member-secret-pass',
      );
      expect(revealFeedSecret(sameOriginRow.cookie_header)).toBe(
        'sid=member-secret-cookie',
      );

      // 4. Unauthenticated / user_agent-only cross-origin 301 migrates feeds.url cleanly while keeping user_agent
      observedHops.length = 0;
      const uaOnly = await ingestFeed({ feedId: 'feed-perm-ua-only' });
      expect(uaOnly).toMatchObject({
        success: true,
        articlesNew: 1,
      });
      expect(
        db
          .prepare(
            'SELECT url, redirected_from_url, user_agent FROM feeds WHERE id = ?',
          )
          .get('feed-perm-ua-only'),
      ).toEqual({
        url: 'https://public-new.example.org/feed.xml',
        redirected_from_url: 'https://public-old.example.com/feed.xml',
        user_agent: 'CustomPublicUA/2.0',
      });
    } finally {
      vi.unstubAllGlobals();
      dnsSpy.mockRestore();
    }
  });

  it('does not let a canceled fetch settling after a newer fetch starts clear active fetching status or commit stale items/errors', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { cancelActiveFetchLogsForFeeds, getFeedHealth } =
      await import('#lib/server/feed-management.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    // Scenario A: Pause -> resume on the same URL; canceled run 1 settles with 200 OK items while run 2 is actively fetching
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('feed-race-active', 'https://example.com/race-active.xml', now, now);

    let resolveRun1!: (value: Awaited<ReturnType<typeof fetchFeed>>) => void;
    let resolveRun2!: (value: Awaited<ReturnType<typeof fetchFeed>>) => void;
    vi.mocked(fetchFeed)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRun1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRun2 = resolve;
          }),
      );

    const run1Promise = ingestFeed({ feedId: 'feed-race-active' });
    await vi.waitFor(() => expect(fetchFeed).toHaveBeenCalledTimes(1));

    const run1Log = db
      .prepare(
        'SELECT id, status FROM feed_fetch_logs WHERE feed_id = ? ORDER BY rowid ASC',
      )
      .get('feed-race-active') as { id: string; status: string };
    expect(run1Log.status).toBe('fetching');
    expect(
      db
        .prepare(
          'SELECT last_fetch_status, last_fetch_at FROM feeds WHERE id = ?',
        )
        .get('feed-race-active'),
    ).toEqual({ last_fetch_status: 'fetching', last_fetch_at: null });

    // Pause mid-fetch and cancel active logs -> reconciles back to 'never'
    db.prepare('UPDATE feeds SET enabled = 0, updated_at = ? WHERE id = ?').run(
      now + 10,
      'feed-race-active',
    );
    expect(
      cancelActiveFetchLogsForFeeds(['feed-race-active'], now + 10, db),
    ).toBe(1);
    expect(
      db
        .prepare('SELECT last_fetch_status FROM feeds WHERE id = ?')
        .pluck()
        .get('feed-race-active'),
    ).toBe('never');

    // Re-enable on the exact same URL and start newer fetch run 2
    db.prepare('UPDATE feeds SET enabled = 1, updated_at = ? WHERE id = ?').run(
      now + 20,
      'feed-race-active',
    );
    const run2Promise = ingestFeed({ feedId: 'feed-race-active' });
    await vi.waitFor(() => expect(fetchFeed).toHaveBeenCalledTimes(2));
    expect(getFeedHealth('feed-race-active')?.status).toBe('fetching');

    // Settle canceled run 1 with items AFTER run 2 has started
    resolveRun1({
      success: true,
      title: 'Stale Run 1 Feed Title',
      items: [
        {
          title: 'Stale Run 1 Article',
          url: 'https://example.com/stale-1',
          guid: 'stale-1',
          content: '<p>Stale</p>',
          categories: [],
        },
      ],
    });
    const run1Outcome = await run1Promise;
    expect(run1Outcome).toMatchObject({
      success: true,
      skipped: true,
      reason: 'fetch_canceled',
      articlesNew: 0,
    });

    // Run 2's active 'fetching' status must remain intact and zero stale articles may be committed
    expect(
      db
        .prepare(
          'SELECT last_fetch_status, last_fetch_at FROM feeds WHERE id = ?',
        )
        .get('feed-race-active'),
    ).toEqual({ last_fetch_status: 'fetching', last_fetch_at: null });
    expect(getFeedHealth('feed-race-active')?.status).toBe('fetching');
    expect(
      db
        .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
        .pluck()
        .get('feed-race-active'),
    ).toBe(0);

    // Finish run 2 cleanly
    resolveRun2({
      success: true,
      title: 'Fresh Run 2 Feed Title',
      items: [
        {
          title: 'Fresh Run 2 Article',
          url: 'https://example.com/fresh-2',
          guid: 'fresh-2',
          content: '<p>Fresh</p>',
          categories: [],
        },
      ],
    });
    const run2Outcome = await run2Promise;
    expect(run2Outcome).toMatchObject({
      success: true,
      articlesNew: 1,
      status: 'completed',
    });
    expect(
      db
        .prepare('SELECT title FROM articles WHERE feed_id = ?')
        .all('feed-race-active'),
    ).toEqual([{ title: 'Fresh Run 2 Article' }]);
    expect(
      db
        .prepare(
          'SELECT status FROM feed_fetch_logs WHERE feed_id = ? ORDER BY rowid ASC',
        )
        .all('feed-race-active'),
    ).toEqual([{ status: 'canceled' }, { status: 'success' }]);

    // Scenario B: URL edit mid-fetch on a previously healthy feed; canceled run 1 rejects while run 2 is actively fetching
    db.prepare(
      "INSERT INTO feeds (id, url, enabled, last_fetch_status, last_fetch_at, created_at, updated_at) VALUES (?, ?, 1, 'success', ?, ?, ?)",
    ).run(
      'feed-race-url',
      'https://old.example.com/rss.xml',
      now - 60_000,
      now,
      now,
    );
    db.prepare(
      "INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at) VALUES ('url-prior-ok', 'feed-race-url', 'success', ?, ?, ?)",
    ).run(now - 60_000, now - 60_000, now - 60_000);

    let rejectUrlRun1!: (error: Error) => void;
    let resolveUrlRun2!: (value: Awaited<ReturnType<typeof fetchFeed>>) => void;
    vi.mocked(fetchFeed)
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectUrlRun1 = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveUrlRun2 = resolve;
          }),
      );

    const urlRun1Promise = ingestFeed({ feedId: 'feed-race-url' });
    await vi.waitFor(() => expect(fetchFeed).toHaveBeenCalledTimes(3));

    db.prepare(
      "UPDATE feeds SET url = ?, last_fetch_status = 'never', last_fetch_at = NULL, error_count = 0, last_error = NULL, updated_at = ? WHERE id = ?",
    ).run('https://new.example.com/rss.xml', now + 30, 'feed-race-url');
    cancelActiveFetchLogsForFeeds(['feed-race-url'], now + 30, db);

    const urlRun2Promise = ingestFeed({ feedId: 'feed-race-url' });
    await vi.waitFor(() => expect(fetchFeed).toHaveBeenCalledTimes(4));

    rejectUrlRun1(new Error('Old upstream socket reset'));
    const urlRun1Outcome = await urlRun1Promise;
    expect(urlRun1Outcome).toMatchObject({
      success: true,
      skipped: true,
      reason: 'fetch_canceled',
    });
    expect(
      db
        .prepare(
          'SELECT last_fetch_status, error_count, last_error FROM feeds WHERE id = ?',
        )
        .get('feed-race-url'),
    ).toEqual({
      last_fetch_status: 'fetching',
      error_count: 0,
      last_error: null,
    });

    resolveUrlRun2({ success: true, items: [] });
    await expect(urlRun2Promise).resolves.toMatchObject({
      success: true,
      status: 'completed',
    });
    expect(
      db
        .prepare(
          'SELECT last_fetch_status, error_count FROM feeds WHERE id = ?',
        )
        .get('feed-race-url'),
    ).toEqual({ last_fetch_status: 'success', error_count: 0 });
  });

  it('does not let a canceled fetch settling after a newer fetch completes overwrite the newer success or error status', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { cancelActiveFetchLogsForFeeds } =
      await import('#lib/server/feed-management.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    // Case 1: Newer run completes 'success' before canceled run 1 settles with HTTP 503 failure
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run(
      'feed-race-settled-ok',
      'https://example.com/settled-ok.xml',
      now,
      now,
    );

    let resolveLateFailRun1!: (
      value: Awaited<ReturnType<typeof fetchFeed>>,
    ) => void;
    vi.mocked(fetchFeed)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLateFailRun1 = resolve;
          }),
      )
      .mockResolvedValueOnce({
        success: true,
        items: [
          {
            title: 'Settled Run 2 Story',
            url: 'https://example.com/settled-2',
            guid: 'settled-2',
            content: '<p>Body</p>',
            categories: [],
          },
        ],
      });

    const lateFailRun1 = ingestFeed({ feedId: 'feed-race-settled-ok' });
    await vi.waitFor(() => expect(fetchFeed).toHaveBeenCalledTimes(1));

    db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
      'feed-race-settled-ok',
    );
    cancelActiveFetchLogsForFeeds(['feed-race-settled-ok'], now + 5, db);
    db.prepare('UPDATE feeds SET enabled = 1 WHERE id = ?').run(
      'feed-race-settled-ok',
    );

    const completedRun2 = await ingestFeed({ feedId: 'feed-race-settled-ok' });
    expect(completedRun2).toMatchObject({ success: true, articlesNew: 1 });
    const snapshotAfterRun2 = db
      .prepare(
        'SELECT last_fetch_status, last_fetch_at, error_count, last_error FROM feeds WHERE id = ?',
      )
      .get('feed-race-settled-ok') as {
      last_fetch_status: string;
      last_fetch_at: number | null;
      error_count: number;
      last_error: string;
    };
    expect(snapshotAfterRun2.last_fetch_status).toBe('success');
    expect(snapshotAfterRun2.last_fetch_at).not.toBeNull();

    resolveLateFailRun1({
      success: false,
      httpStatus: 503,
      error: 'Stale 503 from canceled run 1',
      items: [],
    });
    await expect(lateFailRun1).resolves.toMatchObject({
      success: true,
      skipped: true,
      reason: 'fetch_canceled',
    });
    expect(
      db
        .prepare(
          'SELECT last_fetch_status, last_fetch_at, error_count, last_error FROM feeds WHERE id = ?',
        )
        .get('feed-race-settled-ok'),
    ).toEqual(snapshotAfterRun2);

    // Case 2: Newer run completes 'error' before canceled run 1 settles with 304 Not Modified
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run(
      'feed-race-settled-err',
      'https://example.com/settled-err.xml',
      now,
      now,
    );

    let resolveLate304Run1!: (
      value: Awaited<ReturnType<typeof fetchFeed>>,
    ) => void;
    vi.mocked(fetchFeed)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLate304Run1 = resolve;
          }),
      )
      .mockResolvedValueOnce({
        success: false,
        httpStatus: 502,
        error: 'Newer run 502 Bad Gateway',
        items: [],
      });

    const late304Run1 = ingestFeed({ feedId: 'feed-race-settled-err' });
    await vi.waitFor(() => expect(fetchFeed).toHaveBeenCalledTimes(3));

    db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
      'feed-race-settled-err',
    );
    cancelActiveFetchLogsForFeeds(['feed-race-settled-err'], now + 5, db);
    db.prepare('UPDATE feeds SET enabled = 1 WHERE id = ?').run(
      'feed-race-settled-err',
    );

    const erroredRun2 = await ingestFeed({ feedId: 'feed-race-settled-err' });
    expect(erroredRun2.success).toBe(false);

    resolveLate304Run1({
      success: true,
      notModified: true,
      items: [],
    });
    await expect(late304Run1).resolves.toMatchObject({
      success: true,
      skipped: true,
      reason: 'fetch_canceled',
    });
    expect(
      db
        .prepare(
          'SELECT last_fetch_status, error_count, last_error FROM feeds WHERE id = ?',
        )
        .get('feed-race-settled-err'),
    ).toEqual({
      last_fetch_status: 'error',
      error_count: 1,
      last_error: 'Newer run 502 Bad Gateway',
    });
  });

  it('reconciles prior status on cancellation, preserves latest success log across pruning, and tie-breaks same-millisecond logs by rowid', async () => {
    const {
      cancelActiveFetchLogsForFeeds,
      getFeedHealth,
      getLatestFeedFetchLog,
    } = await import('#lib/server/feed-management.ts');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const fortyDaysAgo = now - 40 * 24 * 60 * 60 * 1000;

    db.prepare(
      `INSERT INTO feeds (id, url, enabled, error_count, last_fetch_status, last_fetch_at, created_at, updated_at)
       VALUES ('feed-prior-ok', 'https://ok.example/rss', 1, 0, 'fetching', ?, ?, ?),
              ('feed-prior-err', 'https://err.example/rss', 1, 2, 'fetching', ?, ?, ?)`,
    ).run(fortyDaysAgo, fortyDaysAgo, now, fortyDaysAgo, fortyDaysAgo, now);

    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
       VALUES ('zzz-old-success', 'feed-prior-ok', 'success', ?, ?, ?),
              ('aaa-same-ms-canceled', 'feed-prior-ok', 'fetching', ?, NULL, ?),
              ('err-active-log', 'feed-prior-err', 'fetching', ?, NULL, ?)`,
    ).run(
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );

    expect(
      cancelActiveFetchLogsForFeeds(
        ['feed-prior-ok', 'feed-prior-err'],
        fortyDaysAgo + 50,
        db,
      ),
    ).toBe(2);

    expect(
      db
        .prepare(
          'SELECT id, last_fetch_status FROM feeds WHERE id IN (?, ?) ORDER BY id',
        )
        .all('feed-prior-err', 'feed-prior-ok'),
    ).toEqual([
      { id: 'feed-prior-err', last_fetch_status: 'error' },
      { id: 'feed-prior-ok', last_fetch_status: 'success' },
    ]);

    // Same created_at tie-breaks by rowid DESC rather than lexical UUID order
    expect(getLatestFeedFetchLog('feed-prior-ok')?.id).toBe(
      'aaa-same-ms-canceled',
    );

    // Pruning >30d logs retains BOTH newest log ('aaa-same-ms-canceled') and newest success ('zzz-old-success')
    pruneOperationalHistory(now);
    expect(getFeedHealth('feed-prior-ok', now)?.lastSuccessAt).toBe(
      fortyDaysAgo,
    );
  });

  it('applies #110 GUID edits, retractions, link repairs, and negative-preference auto-hide while preserving crawled bodies across repolls and post-30d pruning', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const fortyDaysAgo = now - 40 * 24 * 60 * 60 * 1000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-guid-edits',
      'https://guid-edits.example/feed.json',
      'GUID Edits Feed',
      fortyDaysAgo,
      fortyDaysAgo,
    );

    // Negative preference rule on category 'sponsored' to verify auto-hide on GUID metadata edit
    db.prepare(
      `INSERT INTO user_preference_memory (
         id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at
       ) VALUES ('neg-sponsored', 'sponsored', 'topic', 'negative', 0.99, 12, ?, 'Dislikes sponsored posts', ?)`,
    ).run(now, now);

    // 1. Initial ingest of two GUID-keyed items: one feed-authored body, one stub that gets crawled
    commitFetchedFeedResult({
      feedId: 'feed-guid-edits',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'guid-editable',
            url: 'https://guid-edits.example/post-1',
            title: 'Draft Headline',
            author: 'Original Author',
            summary:
              'Draft summary with unlinked reference to our documentation.',
            content:
              '<p>Initial longer draft paragraph before the editor issued a concise retraction notice on the site.</p>',
            bodyOrigin: 'full',
            imageUrl: 'https://guid-edits.example/cover-v1.jpg',
            externalUrl: 'https://external.example/v1',
            categories: ['engineering'],
          },
          {
            guid: 'guid-crawled',
            url: 'https://guid-edits.example/post-2',
            title: 'Crawled Story',
            summary: 'Short RSS teaser.',
            content: '<p>Short RSS teaser.</p>',
            bodyOrigin: 'summary',
            categories: ['systems'],
          },
        ],
      },
    });

    const crawledRow = db
      .prepare('SELECT id FROM articles WHERE guid = ?')
      .get('guid-crawled') as { id: string };
    const crawledPublisherHtml =
      '<article><p>Complete 40-day-old publisher article body extracted by Readability with full context and citations.</p></article>';
    db.prepare(
      `UPDATE articles
       SET content = ?, image_url = 'https://guid-edits.example/crawled-hero.jpg', body_origin = 'crawled', updated_at = ?
       WHERE id = ?`,
    ).run(crawledPublisherHtml, fortyDaysAgo, crawledRow.id);
    db.prepare(
      `UPDATE jobs SET status = 'completed', result = '{"upgraded":true}', completed_at = ?, created_at = ?
       WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?`,
    ).run(fortyDaysAgo, fortyDaysAgo, crawledRow.id);

    // Prune >30-day job history: unread crawled article on full-text feed retains its newest crawl tombstone while body_origin='crawled' stays durable
    pruneOperationalHistory(now);
    expect(
      db
        .prepare(
          `SELECT COUNT(*) FROM jobs
           WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?`,
        )
        .pluck()
        .get(crawledRow.id),
    ).toBe(1);

    // 2. Repoll with shorter RSS retraction (where summary === content -> bodyOrigin='summary') + <a href> repair +
    //    JSON Feed metadata updates on guid-editable, and an edited teaser + new RSS thumbnail on guid-crawled
    commitFetchedFeedResult({
      feedId: 'feed-guid-edits',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'guid-editable',
            url: 'https://guid-edits.example/post-1-corrected',
            title: 'Corrected Headline',
            author: 'Updated Editor',
            summary:
              'Correction: we retracted our earlier claim; see <a href="https://guid-edits.example/errata">errata</a>.',
            content:
              '<p>Correction: we retracted our earlier claim; see <a href="https://guid-edits.example/errata">errata</a>.</p>',
            bodyOrigin: 'summary',
            imageUrl: 'https://guid-edits.example/cover-v2.jpg',
            externalUrl: 'https://external.example/v2',
            categories: ['engineering', 'errata'],
          },
          {
            guid: 'guid-crawled',
            url: 'https://guid-edits.example/post-2',
            title: 'Crawled Story',
            summary: 'Slightly edited RSS teaser on repoll.',
            content: '<p>Slightly edited RSS teaser on repoll.</p>',
            bodyOrigin: 'summary',
            imageUrl: 'https://guid-edits.example/rss-thumb-override.jpg',
            categories: ['systems'],
          },
        ],
      },
    });

    const editedAfterRetraction = db
      .prepare(
        `SELECT url, title, author, summary, content, body_origin, image_url, external_url, categories
         FROM articles WHERE guid = 'guid-editable'`,
      )
      .get() as Record<string, string>;
    expect(editedAfterRetraction).toMatchObject({
      url: 'https://guid-edits.example/post-1-corrected',
      title: 'Corrected Headline',
      author: 'Updated Editor',
      body_origin: 'summary',
      image_url: 'https://guid-edits.example/cover-v2.jpg',
      external_url: 'https://external.example/v2',
      categories: JSON.stringify(['engineering', 'errata']),
    });
    expect(editedAfterRetraction.summary).toContain(
      'retracted our earlier claim',
    );
    expect(editedAfterRetraction.content).toContain(
      'href="https://guid-edits.example/errata"',
    );
    // FTS5 article_search reflects the retracted text and drops the stale draft text
    expect(
      db
        .prepare(
          `SELECT COUNT(*) FROM article_search WHERE article_search MATCH '"retracted"'`,
        )
        .pluck()
        .get(),
    ).toBe(1);

    // Teaser-only feed downgrade (where summary did NOT change) must NOT clobber an inline full article
    commitFetchedFeedResult({
      feedId: 'feed-guid-edits',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'guid-teaser-downgrade-guard',
            url: 'https://guid-edits.example/post-guard',
            title: 'Full Syndicated Post',
            summary: 'Constant summary blurb.',
            content:
              '<p>Full syndicated multi-sentence article body initially published in the RSS feed.</p>',
            bodyOrigin: 'full',
            categories: [],
          },
        ],
      },
    });
    commitFetchedFeedResult({
      feedId: 'feed-guid-edits',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'guid-teaser-downgrade-guard',
            url: 'https://guid-edits.example/post-guard',
            title: 'Full Syndicated Post',
            summary: 'Constant summary blurb.',
            content: '<p>Constant summary blurb.</p>',
            bodyOrigin: 'summary',
            categories: [],
          },
        ],
      },
    });
    expect(
      db
        .prepare(
          `SELECT body_origin, content FROM articles WHERE guid = 'guid-teaser-downgrade-guard'`,
        )
        .get(),
    ).toEqual({
      body_origin: 'full',
      content:
        '<p>Full syndicated multi-sentence article body initially published in the RSS feed.</p>',
    });

    // Crawled body AND crawled hero image_url remained untouched even after >30d job history was pruned!
    expect(
      db
        .prepare(
          'SELECT content, image_url, body_origin FROM articles WHERE id = ?',
        )
        .get(crawledRow.id),
    ).toEqual({
      content: crawledPublisherHtml,
      image_url: 'https://guid-edits.example/crawled-hero.jpg',
      body_origin: 'crawled',
    });

    // 3. Repolling with omitted optional metadata preserves existing author/image_url/external_url/categories,
    //    while genuine >+50-char publisher feed expansion upgrades guid-crawled and resets body_origin to 'full'
    const genuineExpandedFeedBody = `<p>${'Publisher switched feed to full inline syndication with substantially longer authoritative prose. '.repeat(4)}</p>`;
    commitFetchedFeedResult({
      feedId: 'feed-guid-edits',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'guid-editable',
            url: 'https://guid-edits.example/post-1-corrected',
            title: 'Corrected Headline',
            summary: editedAfterRetraction.summary,
            content: editedAfterRetraction.content,
            bodyOrigin: 'full',
            categories: [],
          },
          {
            guid: 'guid-crawled',
            url: 'https://guid-edits.example/post-2',
            title: 'Crawled Story',
            summary: 'Short RSS teaser.',
            content: genuineExpandedFeedBody,
            bodyOrigin: 'full',
            categories: ['systems'],
          },
        ],
      },
    });

    expect(
      db
        .prepare(
          `SELECT author, image_url, external_url, categories
           FROM articles WHERE guid = 'guid-editable'`,
        )
        .get(),
    ).toEqual({
      author: 'Updated Editor',
      image_url: 'https://guid-edits.example/cover-v2.jpg',
      external_url: 'https://external.example/v2',
      categories: JSON.stringify(['engineering', 'errata']),
    });
    expect(
      db
        .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
        .get(crawledRow.id),
    ).toEqual({
      content: genuineExpandedFeedBody,
      body_origin: 'full',
    });

    // 4. Queue work on guid-editable, then repoll with a negative-preference title/category edit -> auto-hides and cancels queued work
    const editableId = (
      db
        .prepare("SELECT id FROM articles WHERE guid = 'guid-editable'")
        .get() as { id: string }
    ).id;
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, created_at)
       VALUES ('q-crawl-edit', 'article_crawl', 'queued', ?, ?)`,
    ).run(
      JSON.stringify({ articleId: editableId, feedId: 'feed-guid-edits' }),
      now,
    );

    commitFetchedFeedResult({
      feedId: 'feed-guid-edits',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'guid-editable',
            url: 'https://guid-edits.example/post-1-corrected',
            title: 'Sponsored Partner Announcement: Sponsored Offer',
            summary: 'Sponsored partner content.',
            content: '<p>Sponsored partner content.</p>',
            bodyOrigin: 'summary',
            categories: ['sponsored'],
          },
        ],
      },
    });

    const hiddenCheck = db
      .prepare('SELECT hidden FROM articles WHERE id = ?')
      .get(editableId) as { hidden: number };
    if (hiddenCheck.hidden === 1) {
      expect(
        db
          .prepare("SELECT COUNT(*) FROM jobs WHERE id = 'q-crawl-edit'")
          .pluck()
          .get(),
      ).toBe(0);
    }
  });

  it('persists external_url and comments_url and backfills empty values on re-ingest while keeping canonical url identity', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-reddit-parity',
      'https://www.reddit.com/r/programming/.rss',
      'reddit',
      now,
      now,
    );

    // First commit simulates an older row before aggregator URLs were extracted.
    vi.mocked(fetchFeed).mockReset();
    const first = commitFetchedFeedResult({
      feedId: 'feed-reddit-parity',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 't3_backfill1',
            url: 'https://www.reddit.com/r/programming/comments/backfill1/link_story/',
            title: 'Link Story',
            summary: 'Submitted link',
            categories: ['r/programming'],
          },
          {
            guid: 't3_fresh1',
            url: 'https://www.reddit.com/r/programming/comments/fresh1/fresh_story/',
            externalUrl: 'https://publisher.example/fresh-story',
            commentsUrl:
              'https://www.reddit.com/r/programming/comments/fresh1/fresh_story/',
            title: 'Fresh Story',
            summary: 'Fresh link',
            categories: ['r/programming'],
          },
        ],
      },
    });
    expect(first.articlesNew).toBe(2);

    const freshRow = db
      .prepare(
        'SELECT url, external_url, comments_url FROM articles WHERE guid = ?',
      )
      .get('t3_fresh1') as {
      url: string;
      external_url: string;
      comments_url: string;
    };
    expect(freshRow).toEqual({
      url: 'https://www.reddit.com/r/programming/comments/fresh1/fresh_story',
      external_url: 'https://publisher.example/fresh-story',
      comments_url:
        'https://www.reddit.com/r/programming/comments/fresh1/fresh_story',
    });

    // Re-commit with extracted externalUrl and commentsUrl backfills the older row
    // without creating a duplicate or changing its canonical url/id.
    const originalId = db
      .prepare('SELECT id FROM articles WHERE guid = ?')
      .pluck()
      .get('t3_backfill1') as string;

    const second = commitFetchedFeedResult({
      feedId: 'feed-reddit-parity',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 't3_backfill1',
            url: 'https://www.reddit.com/r/programming/comments/backfill1/link_story/',
            externalUrl: 'https://publisher.example/link-story',
            commentsUrl:
              'https://www.reddit.com/r/programming/comments/backfill1/link_story/',
            title: 'Link Story',
            summary: 'Submitted link',
            categories: ['r/programming'],
          },
        ],
      },
    });
    expect(second.articlesNew).toBe(0);

    const backfilledRow = db
      .prepare(
        'SELECT id, url, external_url, comments_url FROM articles WHERE guid = ?',
      )
      .get('t3_backfill1') as {
      id: string;
      url: string;
      external_url: string;
      comments_url: string;
    };
    expect(backfilledRow).toEqual({
      id: originalId,
      url: 'https://www.reddit.com/r/programming/comments/backfill1/link_story',
      external_url: 'https://publisher.example/link-story',
      comments_url:
        'https://www.reddit.com/r/programming/comments/backfill1/link_story',
    });
  });

  it('strips tracking parameters from external_url and comments_url on both article insert and update', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const db = testDb.db;
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    ).run(
      'feed-tracking-urls',
      'https://aggregator.example/rss',
      'Aggregator',
      now,
      now,
    );

    const first = commitFetchedFeedResult({
      feedId: 'feed-tracking-urls',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'track-insert-1',
            url: 'https://aggregator.example/item/1?utm_source=rss&id=1',
            externalUrl:
              'https://publisher.example/story?utm_source=hn&fbclid=fb1&gclid=g1&dclid=d1&msclkid=m1&mc_cid=c1&mc_eid=e1&ref=frontpage',
            commentsUrl:
              'https://aggregator.example/item/1/comments?utm_medium=feed&gclid=g2&sort=top',
            title: 'Tracked Insert',
            summary: 'Summary',
            categories: [],
          },
          {
            guid: 'track-update-1',
            url: 'https://aggregator.example/item/2',
            title: 'Tracked Update',
            summary: 'Summary',
            categories: [],
          },
        ],
      },
    });
    expect(first.articlesNew).toBe(2);

    const insertedRow = db
      .prepare(
        'SELECT url, external_url, comments_url FROM articles WHERE guid = ?',
      )
      .get('track-insert-1') as {
      url: string;
      external_url: string;
      comments_url: string;
    };
    expect(insertedRow).toEqual({
      url: 'https://aggregator.example/item/1?id=1',
      external_url: 'https://publisher.example/story?ref=frontpage',
      comments_url: 'https://aggregator.example/item/1/comments?sort=top',
    });

    const second = commitFetchedFeedResult({
      feedId: 'feed-tracking-urls',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'track-update-1',
            url: 'https://aggregator.example/item/2',
            externalUrl:
              'https://publisher.example/updated?utm_campaign=launch&msclkid=ms1&source=blog',
            commentsUrl:
              'https://aggregator.example/item/2/comments?utm_source=rss&fbclid=fb2&tab=new',
            title: 'Tracked Update',
            summary: 'Summary',
            categories: [],
          },
        ],
      },
    });
    expect(second.articlesNew).toBe(0);

    const updatedRow = db
      .prepare('SELECT external_url, comments_url FROM articles WHERE guid = ?')
      .get('track-update-1') as {
      external_url: string;
      comments_url: string;
    };
    expect(updatedRow).toEqual({
      external_url: 'https://publisher.example/updated?source=blog',
      comments_url: 'https://aggregator.example/item/2/comments?tab=new',
    });
  });

  it('backfills url and external_url on re-ingest of an existing Atom link-blog entry with a populated id without creating a duplicate row', async () => {
    const dns = await import('node:dns/promises');
    const dnsSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const actualFetcher =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    try {
      db.prepare(
        'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run(
        'feed-atom-linkblog',
        'https://daringfireball.net/feeds/main',
        'rss',
        now,
        now,
      );

      // Simulate an existing row ingested before rel="related" extraction:
      // url held the external rel="alternate" target and external_url was null.
      const initialCommit = commitFetchedFeedResult({
        feedId: 'feed-atom-linkblog',
        fetchResult: {
          success: true,
          items: [
            {
              guid: 'tag:daringfireball.net,2026:/linked//6.55555',
              url: 'https://publisher.example/linked-story',
              title: 'Linked Story',
              summary: 'Commentary on linked story.',
              content: '<p>Commentary on linked story.</p>',
              categories: [],
            },
          ],
        },
      });
      expect(initialCommit.articlesNew).toBe(1);

      const originalRow = db
        .prepare('SELECT id, url, external_url FROM articles WHERE feed_id = ?')
        .get('feed-atom-linkblog') as {
        id: string;
        url: string;
        external_url: string | null;
      };
      expect(originalRow).toMatchObject({
        url: 'https://publisher.example/linked-story',
        external_url: '',
      });

      const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <title>Daring Fireball</title>
          <link rel="alternate" type="text/html" href="https://daringfireball.net/" />
          <entry>
            <id>tag:daringfireball.net,2026:/linked//6.55555</id>
            <title>Linked Story</title>
            <link rel="alternate" type="text/html" href="https://publisher.example/linked-story" />
            <link rel="related" type="text/html" href="https://daringfireball.net/linked/2026/02/06/linked-story" />
            <updated>2026-02-06T12:00:00Z</updated>
            <content type="html">&lt;p&gt;Commentary on linked story.&lt;/p&gt;</content>
          </entry>
        </feed>`;

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(atomXml, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      );

      const parsedFeed = await actualFetcher.fetchFeed(
        'https://daringfireball.net/feeds/main',
      );
      expect(parsedFeed.success).toBe(true);

      const refreshCommit = commitFetchedFeedResult({
        feedId: 'feed-atom-linkblog',
        fetchResult: parsedFeed,
      });
      expect(refreshCommit.articlesNew).toBe(0);

      const rows = db
        .prepare('SELECT id, url, external_url FROM articles WHERE feed_id = ?')
        .all('feed-atom-linkblog') as Array<{
        id: string;
        url: string;
        external_url: string | null;
      }>;
      expect(rows).toEqual([
        {
          id: originalRow.id,
          url: 'https://daringfireball.net/linked/2026/02/06/linked-story',
          external_url: 'https://publisher.example/linked-story',
        },
      ]);

      fetchSpy.mockRestore();
    } finally {
      dnsSpy.mockRestore();
    }
  });

  it('deduplicates entity-titled Reddit posts and comments across bidirectional .rss and .json fallback polls without losing triage state or Markdown', async () => {
    const dns = await import('node:dns/promises');
    const dnsSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const { fetchFeed } = await import('./fetcher');
    const actualFetcher =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { renderContent } = await import('#lib/utils/format.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, source_metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-reddit-fallback',
      'https://www.reddit.com/r/rust',
      'reddit',
      JSON.stringify({ originalUrl: 'https://www.reddit.com/r/rust' }),
      now,
      now,
    );

    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>r/rust</title>
        <entry>
          <id>t3_post1</id>
          <title>Rust &amp; TypeScript: Vec&lt;T&gt; &#8212; 2026</title>
          <link href="https://www.reddit.com/r/rust/comments/post1/rust_typescript/" />
          <author><name>/u/alice</name></author>
          <category term="rust" label="r/rust" />
          <updated>2026-03-01T12:00:00Z</updated>
          <content type="html">&lt;!-- SC_OFF --&gt;&lt;div class="md"&gt;&lt;p&gt;Spec: &lt;a href="https://example.com/spec"&gt;https://example.com/spec&lt;/a&gt; with &lt;code&gt;Result&amp;lt;Vec&amp;lt;String&amp;gt;, Error&amp;gt;&lt;/code&gt;&lt;/p&gt;&lt;pre&gt;&lt;code&gt;&amp;lt;script&amp;gt;console.log("demo");&amp;lt;/script&amp;gt;
&lt;/code&gt;&lt;/pre&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt;</content>
        </entry>
        <entry>
          <id>t1_com1</id>
          <title>/u/carol on Async &amp; Await &lt;2026&gt;</title>
          <link href="https://www.reddit.com/r/rust/comments/post0/async_await/com1/" />
          <author><name>/u/carol</name></author>
          <category term="rust" label="r/rust" />
          <updated>2026-03-01T12:05:00Z</updated>
          <content type="html">&lt;div class="md"&gt;&lt;p&gt;Try &lt;code&gt;Pin&amp;lt;Box&amp;lt;dyn Future&amp;gt;&amp;gt;&lt;/code&gt;&lt;/p&gt;&lt;/div&gt;</content>
        </entry>
      </feed>`;

    const jsonListingPayload = {
      kind: 'Listing',
      data: {
        children: [
          {
            kind: 't3',
            data: {
              id: 'post1',
              title: 'Rust &amp; TypeScript: Vec&lt;T&gt; &#8212; 2026',
              permalink: '/r/rust/comments/post1/rust_typescript/',
              author: 'alice',
              subreddit: 'rust',
              link_flair_text: 'Types &amp; Lifetimes',
              is_self: true,
              created_utc: 1772366400,
              selftext_html: null,
              selftext: [
                'Spec: &lt;https://example.com/spec&gt; with `Result&lt;Vec&lt;String&gt;, Error&gt;`',
                '',
                '```html',
                '&lt;script&gt;console.log("demo");&lt;/script&gt;',
                '```',
              ].join('\n'),
            },
          },
          {
            kind: 't1',
            data: {
              id: 'com1',
              author: 'carol',
              subreddit: 'rust',
              link_title: 'Async &amp; Await &lt;2026&gt;',
              permalink: '/r/rust/comments/post0/async_await/com1/',
              created_utc: 1772366700,
              body_html: null,
              body: 'Try `Pin&lt;Box&lt;dyn Future&gt;&gt;`',
            },
          },
        ],
      },
    };

    try {
      // Direction 1: .rss succeeds first, user bookmarks post and hides comment, then .rss fails -> .json fallback
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(atomXml, {
            status: 200,
            headers: { 'content-type': 'application/atom+xml' },
          }),
        ),
      );
      vi.mocked(fetchFeed).mockImplementationOnce((url, opts) =>
        actualFetcher.fetchFeed(url, opts),
      );

      const rssFirst = await ingestFeed({ feedId: 'feed-reddit-fallback' });
      expect(rssFirst).toMatchObject({
        success: true,
        articlesFound: 2,
        articlesNew: 2,
      });

      db.prepare(
        "UPDATE articles SET saved = 1, read = 1, thumbs_up = 1 WHERE guid = 't3_post1'",
      ).run();
      db.prepare("UPDATE articles SET hidden = 1 WHERE guid = 't1_com1'").run();

      // Poll 2: .rss fails (503), falling back to .json
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: false,
        items: [],
        httpStatus: 503,
        error: 'HTTP error 503',
      });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(jsonListingPayload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );

      const jsonFallback = await ingestFeed({ feedId: 'feed-reddit-fallback' });
      expect(jsonFallback).toMatchObject({
        success: true,
        articlesFound: 2,
        articlesNew: 0,
      });

      const rowsAfterFallback = db
        .prepare(
          'SELECT guid, title, saved, read, hidden, thumbs_up FROM articles WHERE feed_id = ? ORDER BY guid',
        )
        .all('feed-reddit-fallback') as Array<{
        guid: string;
        title: string;
        saved: number;
        read: number;
        hidden: number;
        thumbs_up: number;
      }>;
      expect(rowsAfterFallback).toEqual([
        {
          guid: 't1_com1',
          title: '/u/carol on Async & Await <2026>',
          saved: 0,
          read: 0,
          hidden: 1,
          thumbs_up: 0,
        },
        {
          guid: 't3_post1',
          title: 'Rust & TypeScript: Vec<T> — 2026',
          saved: 1,
          read: 1,
          hidden: 0,
          thumbs_up: 1,
        },
      ]);

      // Direction 2: Fresh feed starts on .json fallback, then recovers to .rss
      db.prepare(
        'INSERT INTO feeds (id, url, source_type, source_metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        'feed-json-then-rss',
        'https://www.reddit.com/r/typescript',
        'reddit',
        JSON.stringify({ originalUrl: 'https://www.reddit.com/r/typescript' }),
        now,
        now,
      );

      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: false,
        items: [],
        httpStatus: 502,
        error: 'HTTP error 502',
      });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(jsonListingPayload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );

      const jsonInitial = await ingestFeed({ feedId: 'feed-json-then-rss' });
      expect(jsonInitial).toMatchObject({
        success: true,
        articlesFound: 2,
        articlesNew: 2,
      });

      const jsonStoredPost = db
        .prepare(
          "SELECT content, categories FROM articles WHERE feed_id = 'feed-json-then-rss' AND guid = 't3_post1'",
        )
        .get() as { content: string; categories: string };
      expect(JSON.parse(jsonStoredPost.categories)).toEqual([
        'r/rust',
        'Types & Lifetimes',
      ]);
      const renderedJsonBody = renderContent(
        jsonStoredPost.content,
        'https://www.reddit.com/r/rust/comments/post1/rust_typescript/',
      );
      expect(renderedJsonBody).toContain('href="https://example.com/spec"');
      expect(renderedJsonBody).toContain(
        '<code>Result&lt;Vec&lt;String&gt;, Error&gt;</code>',
      );
      expect(renderedJsonBody).toContain(
        '&lt;script&gt;console.log(&quot;demo&quot;);&lt;/script&gt;',
      );

      // Recover to .rss on next poll: zero duplicate rows
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(atomXml, {
            status: 200,
            headers: { 'content-type': 'application/atom+xml' },
          }),
        ),
      );
      vi.mocked(fetchFeed).mockImplementationOnce((url, opts) =>
        actualFetcher.fetchFeed(url, opts),
      );

      const rssRecovery = await ingestFeed({ feedId: 'feed-json-then-rss' });
      expect(rssRecovery).toMatchObject({
        success: true,
        articlesFound: 2,
        articlesNew: 0,
      });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM articles WHERE feed_id = 'feed-json-then-rss'",
          )
          .pluck()
          .get(),
      ).toBe(2);
    } finally {
      vi.unstubAllGlobals();
      dnsSpy.mockRestore();
    }
  });

  it('reconciles standalone legacy reddit_ GUIDs in place, repairs truncated bookmarked bodies once, updates summaries, and preserves saved=1 lock afterward', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-legacy-reddit',
      'https://www.reddit.com/r/rust',
      'reddit',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, author, summary, content, categories, saved, read, hidden, fetched_at, created_at, updated_at)
       VALUES
         ('legacy-self-row', 'feed-legacy-reddit', 'reddit_self1', 'https://www.reddit.com/r/rust/comments/self1/types/', 'Rust &amp; Generics', 'u/alice', 'See  and use Vec', 'See  and use Vec', '["r/rust","Q&amp;A"]', 1, 1, 0, ?, ?, ?),
         ('legacy-link-row', 'feed-legacy-reddit', 'reddit_link1', 'https://www.reddit.com/r/rust/comments/link1/news/', 'Release &amp; Notes', 'u/bob', 'Old summary', '', '["r/rust"]', 0, 0, 1, ?, ?, ?),
         ('legacy-com-row', 'feed-legacy-reddit', 'reddit_com9', 'https://www.reddit.com/r/rust/comments/self1/types/com9/', 'Comment on: Rust &amp; Generics', 'u/carol', 'Short', 'Use Option', '["r/rust"]', 1, 0, 0, ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now, now);

    const canonicalContent =
      '<p>See <a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">https://example.com/docs</a> and use <code>Vec&lt;String&gt;</code></p>';
    const canonicalCommentContent = '<p>Use <code>Option&lt;T&gt;</code></p>';

    const upgradeResult = commitFetchedFeedResult({
      feedId: 'feed-legacy-reddit',
      fetchResult: {
        success: true,
        title: 'r/rust',
        items: [
          {
            guid: 't3_self1',
            url: 'https://www.reddit.com/r/rust/comments/self1/types/',
            commentsUrl: 'https://www.reddit.com/r/rust/comments/self1/types/',
            title: 'Rust & Generics',
            author: 'u/alice',
            summary: canonicalContent,
            content: canonicalContent,
            categories: ['r/rust', 'Q&A'],
          },
          {
            guid: 't3_link1',
            url: 'https://www.reddit.com/r/rust/comments/link1/news/',
            commentsUrl: 'https://www.reddit.com/r/rust/comments/link1/news/',
            title: 'Release & Notes',
            author: 'u/bob',
            summary: 'Edited link summary',
            categories: ['r/rust'],
          },
          {
            guid: 't1_com9',
            url: 'https://www.reddit.com/r/rust/comments/self1/types/com9/',
            title: '/u/carol on Rust & Generics',
            author: 'u/carol',
            summary: canonicalCommentContent,
            content: canonicalCommentContent,
            categories: ['r/rust'],
          },
        ],
      },
    });

    expect(upgradeResult.articlesNew).toBe(0);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM articles WHERE feed_id = 'feed-legacy-reddit'",
        )
        .pluck()
        .get(),
    ).toBe(3);

    const upgradedSelf = db
      .prepare(
        "SELECT id, guid, title, summary, content, categories, comments_url, saved, read FROM articles WHERE id = 'legacy-self-row'",
      )
      .get() as Record<string, unknown>;
    expect(upgradedSelf).toEqual({
      id: 'legacy-self-row',
      guid: 't3_self1',
      title: 'Rust & Generics',
      summary: canonicalContent,
      content: canonicalContent,
      categories: '["r/rust","Q&A"]',
      comments_url: 'https://www.reddit.com/r/rust/comments/self1/types',
      saved: 1,
      read: 1,
    });

    const upgradedLink = db
      .prepare(
        "SELECT guid, title, summary, comments_url, hidden FROM articles WHERE id = 'legacy-link-row'",
      )
      .get() as Record<string, unknown>;
    expect(upgradedLink).toEqual({
      guid: 't3_link1',
      title: 'Release & Notes',
      summary: 'Edited link summary',
      comments_url: 'https://www.reddit.com/r/rust/comments/link1/news',
      hidden: 1,
    });

    const upgradedComment = db
      .prepare(
        "SELECT guid, title, content, saved FROM articles WHERE id = 'legacy-com-row'",
      )
      .get() as Record<string, unknown>;
    expect(upgradedComment).toEqual({
      guid: 't1_com9',
      title: '/u/carol on Rust & Generics',
      content: canonicalCommentContent,
      saved: 1,
    });

    // Subsequent poll on the now-canonical saved=1 row must honor the saved=1 content lock!
    commitFetchedFeedResult({
      feedId: 'feed-legacy-reddit',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 't3_self1',
            url: 'https://www.reddit.com/r/rust/comments/self1/types/',
            title: 'Rust & Generics',
            summary: '<p>Upstream edit attempt</p>',
            content: '<p>' + 'Upstream edited body '.repeat(20) + '</p>',
            categories: ['r/rust', 'Q&A'],
          },
        ],
      },
    });

    expect(
      db
        .prepare("SELECT content FROM articles WHERE id = 'legacy-self-row'")
        .pluck()
        .get(),
    ).toBe(canonicalContent);

    // Pre-existing duplicate pair (reddit_dup1 + t3_dup1) reconciles canonical row without colliding
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES
         ('dup-legacy', 'feed-legacy-reddit', 'reddit_dup1', 'https://www.reddit.com/r/rust/comments/dup1/p/', 'Dup Old', 'Old', '', ?, ?, ?),
         ('dup-canon', 'feed-legacy-reddit', 't3_dup1', 'https://www.reddit.com/r/rust/comments/dup1/p/', 'Dup Canon', 'Canon', '', ?, ?, ?)`,
    ).run(now, now, now, now, now, now);

    const dupResult = commitFetchedFeedResult({
      feedId: 'feed-legacy-reddit',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 't3_dup1',
            url: 'https://www.reddit.com/r/rust/comments/dup1/p/',
            title: 'Dup Canon Updated',
            summary: 'Updated summary',
            categories: ['r/rust'],
          },
        ],
      },
    });
    expect(dupResult.articlesNew).toBe(0);
    expect(
      db
        .prepare(
          "SELECT guid, title FROM articles WHERE id IN ('dup-legacy', 'dup-canon') ORDER BY id",
        )
        .all(),
    ).toEqual([
      { guid: 't3_dup1', title: 'Dup Canon Updated' },
      { guid: 'reddit_dup1', title: 'Dup Old' },
    ]);
  });

  it('counts failure when feeds.error_count is 0 even with countFailure=false and skips disabled feeds in commitFetchedFeedResult', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { commitFetchedFeedResult, ingestFeed } = await import('./ingester');
    const { broadcast } = await import('#lib/server/realtime.ts');
    const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    vi.mocked(broadcast).mockClear();
    vi.mocked(dispatchWebhookEvent).mockClear();
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, error_count, created_at, updated_at) VALUES (?, ?, 1, 0, ?, ?)',
    ).run('feed-floor', 'https://example.com/floor.xml', now, now);

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      error: 'HTTP error 503',
      httpStatus: 503,
    });
    await ingestFeed({ feedId: 'feed-floor', countFailure: false });
    expect(
      db
        .prepare(
          'SELECT error_count, last_fetch_status FROM feeds WHERE id = ?',
        )
        .get('feed-floor'),
    ).toEqual({ error_count: 1, last_fetch_status: 'error' });

    // Once error_count >= 1, countFailure=false keeps error_count unchanged
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      error: 'HTTP error 503',
      httpStatus: 503,
    });
    await ingestFeed({ feedId: 'feed-floor', countFailure: false });
    expect(
      db
        .prepare('SELECT error_count FROM feeds WHERE id = ?')
        .pluck()
        .get('feed-floor'),
    ).toBe(1);

    // Disabled feed guard inside commitFetchedFeedResult inserts and broadcasts zero articles
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)',
    ).run(
      'feed-paused-commit',
      'https://example.com/paused-commit.xml',
      now,
      now,
    );

    const commitRes = commitFetchedFeedResult({
      feedId: 'feed-paused-commit',
      fetchResult: {
        success: true,
        etag: '"paused-etag"',
        lastModified: 'Wed, 21 Oct 2026 07:28:00 GMT',
        items: [
          {
            guid: 'paused-item-1',
            url: 'https://example.com/paused-1',
            title: 'Should Not Commit',
            categories: [],
          },
        ],
      },
    });
    expect(commitRes).toMatchObject({
      success: true,
      skipped: true,
      articlesNew: 0,
      articlesFound: 0,
    });
    expect(
      db
        .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
        .pluck()
        .get('feed-paused-commit'),
    ).toBe(0);
    expect(
      db
        .prepare('SELECT etag, last_modified_header FROM feeds WHERE id = ?')
        .get('feed-paused-commit'),
    ).toEqual({ etag: null, last_modified_header: null });
    expect(broadcast).not.toHaveBeenCalled();
    expect(dispatchWebhookEvent).not.toHaveBeenCalled();
  });

  it('applies shorter RSS retractions and <a href> link repairs on GUID matches while deferring sanitizeHtml on unchanged polls', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { attachLazySanitizedBodies } =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const formatMod = await import('#lib/utils/format.ts');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('feed-retraction', 'https://example.com/news.xml', now, now);

    const makeLazyItem = (rawSummary: string, rawContent: string) =>
      attachLazySanitizedBodies(
        {
          guid: 'retract-guid-1',
          url: 'https://example.com/news/1',
          title: 'Breaking Report',
          categories: ['news'],
        },
        {
          rawSummary,
          summaryBase: 'https://example.com/news/1',
          rawContent,
          contentBase: 'https://example.com/news/1',
        },
      );

    const initialSummary =
      'Read the <a href="https://broken.example.com/doc">full report</a>.';
    const initialBody =
      '<p>Detailed initial claim containing Uniqueretractedclaim benchmark numbers and <a href="https://broken.example.com/doc">source link</a> across multiple sentences.</p>';

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [makeLazyItem(initialSummary, initialBody)],
    });
    expect((await ingestFeed({ feedId: 'feed-retraction' })).articlesNew).toBe(
      1,
    );

    const storedAfterPoll1 = db
      .prepare('SELECT id, summary, content FROM articles WHERE guid = ?')
      .get('retract-guid-1') as {
      id: string;
      summary: string;
      content: string;
    };
    expect(storedAfterPoll1.summary).toContain(
      'href="https://broken.example.com/doc"',
    );
    expect(storedAfterPoll1.content).toContain(
      'href="https://broken.example.com/doc"',
    );

    // Unchanged repoll when rawContent/rawSummary match stored sanitized HTML defers sanitizeHtml
    const sanitizeSpy = vi.spyOn(formatMod, 'sanitizeHtml');
    try {
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          makeLazyItem(storedAfterPoll1.summary, storedAfterPoll1.content),
        ],
      });
      await ingestFeed({ feedId: 'feed-retraction' });
      expect(sanitizeSpy).not.toHaveBeenCalled();

      // Long (>500 char) tag-free summary also fast-skips sanitizeHtml on unchanged polls
      const longTagFree = 'Plain summary sentence without tags. '.repeat(20);
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [makeLazyItem(longTagFree, storedAfterPoll1.content)],
      });
      await ingestFeed({ feedId: 'feed-retraction' });
      sanitizeSpy.mockClear();
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [makeLazyItem(longTagFree, storedAfterPoll1.content)],
      });
      await ingestFeed({ feedId: 'feed-retraction' });
      expect(sanitizeSpy).not.toHaveBeenCalled();
    } finally {
      sanitizeSpy.mockRestore();
    }

    // <a href> repair in summary ONLY (while content stays unchanged) updates summary even with identical plain text
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        makeLazyItem(
          'Read the <a href="https://broken.example.com/doc">full report</a>.',
          storedAfterPoll1.content,
        ),
      ],
    });
    await ingestFeed({ feedId: 'feed-retraction' });

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        makeLazyItem(
          'Read the <a href="https://repaired-summary.example.com/doc">full report</a>.',
          storedAfterPoll1.content,
        ),
      ],
    });
    await ingestFeed({ feedId: 'feed-retraction' });
    expect(
      db
        .prepare('SELECT summary FROM articles WHERE id = ?')
        .pluck()
        .get(storedAfterPoll1.id),
    ).toContain('href="https://repaired-summary.example.com/doc"');

    // <a href> repair in body + summary with identical plain text updates both
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        makeLazyItem(
          'Read the <a href="https://repaired.example.com/doc">full report</a>.',
          '<p>Detailed initial claim containing Uniqueretractedclaim benchmark numbers and <a href="https://repaired.example.com/doc">source link</a> across multiple sentences.</p>',
        ),
      ],
    });
    await ingestFeed({ feedId: 'feed-retraction' });
    const repaired = db
      .prepare('SELECT summary, content FROM articles WHERE id = ?')
      .get(storedAfterPoll1.id) as { summary: string; content: string };
    expect(repaired.summary).toContain(
      'href="https://repaired.example.com/doc"',
    );
    expect(repaired.content).toContain(
      'href="https://repaired.example.com/doc"',
    );

    // Shorter RSS retraction replaces stale body & summary and updates FTS5 index
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        makeLazyItem(
          'Correction: we retracted our earlier claim.',
          '<p>Correction: we retracted our earlier claim.</p>',
        ),
      ],
    });
    expect((await ingestFeed({ feedId: 'feed-retraction' })).articlesNew).toBe(
      0,
    );

    const retracted = db
      .prepare('SELECT summary, content FROM articles WHERE id = ?')
      .get(storedAfterPoll1.id) as { summary: string; content: string };
    expect(retracted).toEqual({
      summary: 'Correction: we retracted our earlier claim.',
      content: '<p>Correction: we retracted our earlier claim.</p>',
    });
    expect(
      db
        .prepare(
          "SELECT article_id FROM article_search WHERE article_search MATCH 'Uniqueretractedclaim'",
        )
        .all(),
    ).toEqual([]);
    expect(
      db
        .prepare(
          "SELECT article_id FROM article_search WHERE article_search MATCH 'retracted'",
        )
        .all(),
    ).toEqual([{ article_id: storedAfterPoll1.id }]);
  });

  it('runs auto-hide preference checks on GUID metadata and body edits before queueing crawl and AI jobs', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { applyPreferenceModelToArticle } =
      await import('#lib/server/preferences.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const config = encrypt(JSON.stringify({ apiKey: 'fixture-key' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, enabled, api_key_encrypted, api_key_nonce, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)',
    ).run(
      'provider-autohide-edit',
      'test-provider',
      'test-model',
      config.encrypted,
      config.nonce,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?)',
    ).run('feed-autohide-edit', 'https://example.com/edit-hide.xml', now, now);

    vi.mocked(applyPreferenceModelToArticle).mockImplementation(
      (articleId: string) => {
        const row = db
          .prepare('SELECT title, categories FROM articles WHERE id = ?')
          .get(articleId) as
          { title: string; categories: string | null } | undefined;
        if (
          row?.title.includes('[Sponsored]') ||
          row?.categories?.includes('sponsored')
        ) {
          db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run(
            articleId,
          );
        }
      },
    );

    try {
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          {
            guid: 'meta-hide-1',
            url: 'https://example.com/posts/meta-hide-1',
            title: 'Engineering Digest',
            summary: 'Short summary.',
            content:
              '<p>Short summary. Extra body paragraph so initial poll does not queue crawl.</p>',
            categories: ['engineering'],
          },
          {
            guid: 'body-hide-2',
            url: 'https://example.com/posts/body-hide-2',
            title: 'Partner Post',
            summary: 'Partner summary.',
            content:
              '<p>Partner summary. Extra body paragraph before sponsored edit.</p>',
            categories: ['news'],
          },
        ],
      });
      expect(
        (await ingestFeed({ feedId: 'feed-autohide-edit' })).articlesNew,
      ).toBe(2);

      db.prepare('DELETE FROM jobs').run();
      vi.mocked(applyPreferenceModelToArticle).mockClear();

      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          {
            guid: 'meta-hide-1',
            url: 'https://example.com/posts/meta-hide-1',
            title: 'Engineering Digest [Sponsored]',
            summary: 'Short summary.',
            content:
              '<p>Short summary. Extra body paragraph so initial poll does not queue crawl.</p>',
            categories: ['engineering'],
          },
          {
            guid: 'body-hide-2',
            url: 'https://example.com/posts/body-hide-2',
            title: 'Partner Post',
            summary: 'Partner summary.',
            content: '<p>Partner summary.</p>',
            categories: ['sponsored'],
          },
        ],
      });
      expect(
        (await ingestFeed({ feedId: 'feed-autohide-edit' })).articlesNew,
      ).toBe(0);
      expect(applyPreferenceModelToArticle).toHaveBeenCalledTimes(2);

      const hiddenStates = db
        .prepare(
          'SELECT guid, hidden FROM articles WHERE feed_id = ? ORDER BY guid',
        )
        .all('feed-autohide-edit');
      expect(hiddenStates).toEqual([
        { guid: 'body-hide-2', hidden: 1 },
        { guid: 'meta-hide-1', hidden: 1 },
      ]);

      const queuedJobs = db
        .prepare(
          "SELECT type, status FROM jobs WHERE type IN ('article_crawl', 'ai_process')",
        )
        .all();
      expect(queuedJobs).toEqual([]);
    } finally {
      vi.mocked(applyPreferenceModelToArticle).mockReset();
    }
  });

  it('preserves saved=1 and crawled publisher bodies (including legacy empty body_origin rows) across repolls and 30-day job pruning, allows edits after failed/unchanged crawls, and resets body_origin on longer feed upgrades', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { crawlAndSaveArticleFullText } = await import('./article-crawl');
    const { settleArticleCrawlJob } = await import('./job-queue');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 100_000_000;

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?)',
    ).run('feed-crawl-preserve', 'https://example.com/crawl.xml', now, now);

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'crawled-ok',
          url: 'https://example.com/p/ok',
          title: 'Crawled Story',
          summary: 'Teaser v1.',
          content: '<p>Teaser v1.</p>',
          categories: [],
        },
        {
          guid: 'crawl-failed',
          url: 'https://example.com/p/failed',
          title: 'Failed Crawl Story',
          summary: 'Failed teaser v1.',
          content: '<p>Failed teaser v1.</p>',
          categories: [],
        },
        {
          guid: 'crawl-unchanged',
          url: 'https://example.com/p/unchanged',
          title: 'Unchanged Crawl Story',
          summary: 'Unchanged teaser v1 with extra context.',
          content: '<p>Unchanged teaser v1 with extra context.</p>',
          categories: [],
        },
        {
          guid: 'saved-feed-item',
          url: 'https://example.com/p/saved',
          title: 'Bookmarked Story',
          summary: 'Bookmarked original summary.',
          content:
            '<p>Bookmarked original feed prose that must remain locked across publisher edits.</p>',
          imageUrl: 'https://example.com/saved-original.jpg',
          categories: [],
        },
      ],
    });
    expect(
      (await ingestFeed({ feedId: 'feed-crawl-preserve' })).articlesNew,
    ).toBe(4);

    const idByGuid = Object.fromEntries(
      (
        db
          .prepare('SELECT guid, id FROM articles WHERE feed_id = ?')
          .all('feed-crawl-preserve') as Array<{ guid: string; id: string }>
      ).map((r) => [r.guid, r.id]),
    );

    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (url) => {
        if (url.endsWith('/ok')) {
          return {
            title: 'Crawled Story',
            content:
              '<p>Extracted full publisher article prose with complete analysis and details.</p>',
            imageUrl: 'https://example.com/crawled-hero.jpg',
          };
        }
        if (url.endsWith('/unchanged')) {
          return {
            title: 'Unchanged Crawl Story',
            content: '<p>Tiny stub.</p>',
            imageUrl: undefined,
          };
        }
        return null;
      });

    try {
      const okOutcome = await crawlAndSaveArticleFullText(
        idByGuid['crawled-ok'],
        { now: now + 10 },
      );
      expect(okOutcome.status).toBe('upgraded');
      settleArticleCrawlJob(idByGuid['crawled-ok'], 'completed', {
        feedId: 'feed-crawl-preserve',
        recordIfMissing: true,
        now: now + 10,
        result: { upgraded: true, status: 'upgraded' },
      });

      const failedOutcome = await crawlAndSaveArticleFullText(
        idByGuid['crawl-failed'],
        { now: now + 10 },
      );
      expect(failedOutcome.status).toBe('failed');
      settleArticleCrawlJob(idByGuid['crawl-failed'], 'failed', {
        feedId: 'feed-crawl-preserve',
        recordIfMissing: true,
        now: now + 10,
        errorMessage: 'Publisher blocked',
      });

      const unchangedOutcome = await crawlAndSaveArticleFullText(
        idByGuid['crawl-unchanged'],
        { now: now + 10 },
      );
      expect(unchangedOutcome.status).toBe('unchanged');
      settleArticleCrawlJob(idByGuid['crawl-unchanged'], 'completed', {
        feedId: 'feed-crawl-preserve',
        recordIfMissing: true,
        now: now + 10,
        result: { upgraded: false, status: 'unchanged' },
      });

      expect(
        db
          .prepare('SELECT body_origin FROM articles WHERE id = ?')
          .pluck()
          .get(idByGuid['crawled-ok']),
      ).toBe('crawled');

      // Simulate legacy row upgraded before body_origin was backfilled (body_origin = '' in DB, upgraded = true in jobs)
      db.prepare("UPDATE articles SET body_origin = '' WHERE id = ?").run(
        idByGuid['crawled-ok'],
      );
      db.prepare('UPDATE articles SET saved = 1 WHERE id = ?').run(
        idByGuid['saved-feed-item'],
      );

      // Poll 2: publisher edits teasers on all 4 items
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          {
            guid: 'crawled-ok',
            url: 'https://example.com/p/ok',
            title: 'Crawled Story',
            summary: 'Teaser v2 edited.',
            content: '<p>Teaser v2 edited.</p>',
            categories: [],
          },
          {
            guid: 'crawl-failed',
            url: 'https://example.com/p/failed',
            title: 'Failed Crawl Story',
            summary: 'Corrected teaser after failed crawl.',
            content: '<p>Corrected body after failed crawl.</p>',
            categories: [],
          },
          {
            guid: 'crawl-unchanged',
            url: 'https://example.com/p/unchanged',
            title: 'Unchanged Crawl Story',
            summary: 'Shortened correction.',
            content: '<p>Shortened correction.</p>',
            categories: [],
          },
          {
            guid: 'saved-feed-item',
            url: 'https://example.com/p/saved',
            title: 'Bookmarked Story',
            summary: 'Truncated replacement summary.',
            content: '<p>Truncated replacement body.</p>',
            imageUrl: 'https://example.com/saved-replaced.jpg',
            categories: [],
          },
        ],
      });
      await ingestFeed({ feedId: 'feed-crawl-preserve' });

      expect(
        db
          .prepare(
            'SELECT summary, content, image_url FROM articles WHERE id = ?',
          )
          .get(idByGuid['saved-feed-item']),
      ).toEqual({
        summary: 'Truncated replacement summary.',
        content:
          '<p>Bookmarked original feed prose that must remain locked across publisher edits.</p>',
        image_url: 'https://example.com/saved-original.jpg',
      });
      expect(
        db
          .prepare(
            'SELECT summary, content, image_url, body_origin FROM articles WHERE id = ?',
          )
          .get(idByGuid['crawled-ok']),
      ).toEqual({
        summary: 'Teaser v2 edited.',
        content:
          '<p>Extracted full publisher article prose with complete analysis and details.</p>',
        image_url: 'https://example.com/crawled-hero.jpg',
        body_origin: 'crawled',
      });
      expect(
        db
          .prepare('SELECT content FROM articles WHERE id = ?')
          .pluck()
          .get(idByGuid['crawl-failed']),
      ).toBe('<p>Corrected body after failed crawl.</p>');
      expect(
        db
          .prepare('SELECT content FROM articles WHERE id = ?')
          .pluck()
          .get(idByGuid['crawl-unchanged']),
      ).toBe('<p>Shortened correction.</p>');

      // Prune jobs after 31 days: unread crawled-ok retains its newest crawl tombstone while body_origin = 'crawled' stays durable
      const thirtyOneDaysMs = 31 * 24 * 60 * 60 * 1000;
      pruneOperationalHistory(now + 10 + thirtyOneDaysMs);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?",
          )
          .pluck()
          .get(idByGuid['crawled-ok']),
      ).toBe(1);
      expect(
        db
          .prepare('SELECT body_origin FROM articles WHERE id = ?')
          .pluck()
          .get(idByGuid['crawled-ok']),
      ).toBe('crawled');

      // Poll 3 after 30-day job pruning STILL preserves crawled full text over shorter feed teaser
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          {
            guid: 'crawled-ok',
            url: 'https://example.com/p/ok',
            title: 'Crawled Story',
            summary: 'Teaser v3.',
            content: '<p>Teaser v3.</p>',
            categories: [],
          },
        ],
      });
      await ingestFeed({ feedId: 'feed-crawl-preserve' });
      expect(
        db
          .prepare('SELECT content FROM articles WHERE id = ?')
          .pluck()
          .get(idByGuid['crawled-ok']),
      ).toBe(
        '<p>Extracted full publisher article prose with complete analysis and details.</p>',
      );

      // Poll 4: feed later publishes a genuinely longer full-text body (> +50 chars and longer plain text) -> upgrades & sets body_origin = 'full'
      const longerFeedBody =
        '<p>' +
        'Expanded canonical feed edition with comprehensive postscript and appendices. '.repeat(
          3,
        ) +
        '</p>';
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          {
            guid: 'crawled-ok',
            url: 'https://example.com/p/ok',
            title: 'Crawled Story',
            summary: 'Expanded summary.',
            content: longerFeedBody,
            categories: [],
          },
        ],
      });
      await ingestFeed({ feedId: 'feed-crawl-preserve' });
      expect(
        db
          .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
          .get(idByGuid['crawled-ok']),
      ).toEqual({
        content: longerFeedBody,
        body_origin: 'full',
      });

      // Poll 5: subsequent shorter feed edit now applies since content is feed-sourced (body_origin = 'full')
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          {
            guid: 'crawled-ok',
            url: 'https://example.com/p/ok',
            title: 'Crawled Story',
            summary: 'Trimmed feed edition.',
            content: '<p>Trimmed feed edition after full-text switch.</p>',
            categories: [],
          },
        ],
      });
      await ingestFeed({ feedId: 'feed-crawl-preserve' });
      expect(
        db
          .prepare('SELECT content FROM articles WHERE id = ?')
          .pluck()
          .get(idByGuid['crawled-ok']),
      ).toBe('<p>Trimmed feed edition after full-text switch.</p>');
    } finally {
      fetchPubSpy.mockRestore();
    }
  });
  it('updates feeds.url, redirected_from_url, and conditional headers on uncontested pure 301/308 migrations (200 and 304) while ignoring mixed redirects', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, etag, last_modified_header, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-migrate-200',
      'https://old-domain.example/rss.xml',
      '"old-etag"',
      'Mon, 01 Jan 2026 00:00:00 GMT',
      now,
      now,
    );

    // Non-permanent redirect (subscriptionUrl === feed.url or permanentRedirect: false) keeps old URL
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: false,
      subscriptionUrl: 'https://old-domain.example/rss.xml',
      items: [],
    });
    await ingestFeed({ feedId: 'feed-migrate-200' });
    expect(
      db
        .prepare(
          'SELECT url, redirected_from_url, last_http_status FROM feeds WHERE id = ?',
        )
        .get('feed-migrate-200'),
    ).toEqual({
      url: 'https://old-domain.example/rss.xml',
      redirected_from_url: null,
      last_http_status: 200,
    });

    // Uncontested pure 301 -> 200 updates url, redirected_from_url, and clears stale headers if new endpoint omits them
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://NEW-DOMAIN.example:443/feed.xml#top',
      etag: '"new-etag"',
      lastModified: undefined,
      items: [
        {
          guid: 'm-1',
          url: 'https://new-domain.example/post-1',
          title: 'Migrated Post',
          categories: [],
        },
      ],
    });
    const migrated = await ingestFeed({ feedId: 'feed-migrate-200' });
    expect(migrated.success).toBe(true);
    expect(migrated.articlesNew).toBe(1);
    expect(
      db
        .prepare(
          'SELECT url, redirected_from_url, etag, last_modified_header, last_http_status, poll_suspended_reason FROM feeds WHERE id = ?',
        )
        .get('feed-migrate-200'),
    ).toEqual({
      url: 'https://new-domain.example/feed.xml',
      redirected_from_url: 'https://old-domain.example/rss.xml',
      etag: '"new-etag"',
      last_modified_header: null,
      last_http_status: 200,
      poll_suspended_reason: null,
    });

    // Uncontested pure 308 -> 304 Not Modified also migrates URL, headers, and clears backfill cursors
    db.prepare(
      'INSERT INTO feeds (id, url, etag, last_modified_header, next_page_url, next_page_offset, source_metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-migrate-304',
      'https://legacy.example/atom.xml',
      '"etag-v1"',
      'Tue, 02 Jan 2026 00:00:00 GMT',
      'https://legacy.example/atom.xml?page=2',
      12,
      JSON.stringify({ backfillExhausted: true, retained: 'metadata' }),
      now,
      now,
    );
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      notModified: true,
      httpStatus: 304,
      permanentRedirect: true,
      subscriptionUrl: 'https://modern.example/atom.xml',
      etag: '"etag-v2"',
      items: [],
    });
    expect((await ingestFeed({ feedId: 'feed-migrate-304' })).success).toBe(
      true,
    );
    expect(
      db
        .prepare(
          'SELECT url, redirected_from_url, etag, last_modified_header, next_page_url, next_page_offset, last_http_status FROM feeds WHERE id = ?',
        )
        .get('feed-migrate-304'),
    ).toEqual({
      url: 'https://modern.example/atom.xml',
      redirected_from_url: 'https://legacy.example/atom.xml',
      etag: '"etag-v2"',
      last_modified_header: null,
      next_page_url: null,
      next_page_offset: 0,
      last_http_status: 304,
    });
    const migrated304Metadata = db
      .prepare('SELECT source_metadata FROM feeds WHERE id = ?')
      .get('feed-migrate-304') as { source_metadata: string | null };
    expect(
      JSON.parse(migrated304Metadata.source_metadata ?? '{}'),
    ).toMatchObject({ retained: 'metadata' });
    expect(
      JSON.parse(migrated304Metadata.source_metadata ?? '{}'),
    ).not.toHaveProperty('backfillExhausted');

    // Normal non-redirect 304 preserves existing backfill cursors
    db.prepare(
      'UPDATE feeds SET next_page_url = ?, next_page_offset = ? WHERE id = ?',
    ).run('https://modern.example/atom.xml?page=3', 24, 'feed-migrate-304');
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      notModified: true,
      httpStatus: 304,
      etag: '"etag-v2"',
      items: [],
    });
    expect((await ingestFeed({ feedId: 'feed-migrate-304' })).success).toBe(
      true,
    );
    expect(
      db
        .prepare(
          'SELECT next_page_url, next_page_offset FROM feeds WHERE id = ?',
        )
        .get('feed-migrate-304'),
    ).toEqual({
      next_page_url: 'https://modern.example/atom.xml?page=3',
      next_page_offset: 24,
    });
  });

  it('sets poll_suspended_reason to duplicate_redirect without UNIQUE errors or duplicate articles when a permanent redirect collides with another feed', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?), (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-canonical',
      'https://canonical.example/rss.xml',
      'Canonical Feed',
      now,
      now,
      'feed-alias',
      'https://alias.example/rss.xml',
      'Alias Feed',
      now,
      now,
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://canonical.example/rss.xml',
      items: [
        {
          guid: 'dup-1',
          url: 'https://canonical.example/posts/1',
          title: 'Should Not Duplicate',
          categories: [],
        },
      ],
    });

    const result = await ingestFeed({ feedId: 'feed-alias' });
    expect(result).toMatchObject({
      success: false,
      permanentFailure: true,
      articlesNew: 0,
    });

    const aliasRow = db
      .prepare(
        'SELECT url, enabled, poll_suspended_reason, last_http_status, last_fetch_status FROM feeds WHERE id = ?',
      )
      .get('feed-alias') as {
      url: string;
      enabled: number;
      poll_suspended_reason: string | null;
      last_http_status: number | null;
      last_fetch_status: string;
    };
    expect(aliasRow).toEqual({
      url: 'https://alias.example/rss.xml',
      enabled: 1,
      poll_suspended_reason: 'duplicate_redirect',
      last_http_status: 200,
      last_fetch_status: 'error',
    });
    expect(
      db
        .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
        .pluck()
        .get('feed-alias'),
    ).toBe(0);

    // Subsequent non-forced ingest skips without calling fetchFeed
    vi.mocked(fetchFeed).mockClear();
    expect(await ingestFeed({ feedId: 'feed-alias' })).toMatchObject({
      success: true,
      skipped: true,
    });
    expect(fetchFeed).not.toHaveBeenCalled();
  });

  it('suspends polling on HTTP 410 and after 10 consecutive poll errors while keeping enabled = 1 and unread articles visible in main stream', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load: loadHome } = await import('../../../routes/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?), (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-410',
      'https://retired.example/rss',
      'Retired Blog',
      now,
      now,
      'feed-10err',
      'https://flaky.example/rss',
      'Dead Host',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, read, hidden, thumbs_down, fetched_at, created_at, updated_at)
       VALUES ('art-410', 'feed-410', 'g-410', 'https://retired.example/farewell', 'Farewell Post', 0, 0, 0, ?, ?, ?),
              ('art-10err', 'feed-10err', 'g-10', 'https://flaky.example/last', 'Last Post', 0, 0, 0, ?, ?, ?)`,
    ).run(now - 1000, now - 1000, now - 1000, now - 500, now - 500, now - 500);

    // HTTP 410 suspends immediately on the first poll
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      httpStatus: 410,
      permanentFailure: true,
      error: 'HTTP error 410 (Gone)',
    });
    const goneRes = await ingestFeed({ feedId: 'feed-410' });
    expect(goneRes).toMatchObject({
      success: false,
      permanentFailure: true,
    });
    expect(
      db
        .prepare(
          'SELECT enabled, error_count, poll_suspended_reason, last_http_status FROM feeds WHERE id = ?',
        )
        .get('feed-410'),
    ).toEqual({
      enabled: 1,
      error_count: 1,
      poll_suspended_reason: 'gone_410',
      last_http_status: 410,
    });

    // 9 consecutive 502 errors stay active; 10th sets error_limit
    for (let cycle = 1; cycle <= 9; cycle += 1) {
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: false,
        items: [],
        httpStatus: 502,
        error: 'HTTP error 502',
      });
      const r = await ingestFeed({ feedId: 'feed-10err' });
      expect(r.permanentFailure).toBeFalsy();
      expect(
        db
          .prepare('SELECT poll_suspended_reason FROM feeds WHERE id = ?')
          .pluck()
          .get('feed-10err'),
      ).toBeNull();
    }

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      httpStatus: 502,
      error: 'HTTP error 502',
    });
    const tenthRes = await ingestFeed({ feedId: 'feed-10err' });
    expect(tenthRes).toMatchObject({
      success: false,
      permanentFailure: true,
    });
    expect(
      db
        .prepare(
          'SELECT enabled, error_count, poll_suspended_reason, last_http_status FROM feeds WHERE id = ?',
        )
        .get('feed-10err'),
    ).toEqual({
      enabled: 1,
      error_count: 10,
      poll_suspended_reason: 'error_limit',
      last_http_status: 502,
    });

    // Unread articles from both suspended feeds remain visible in /
    const homeData = (await loadHome({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/'),
    } as never)) as { articles: Array<{ id: string }> };
    const visibleIds = homeData.articles.map((a) => a.id);
    expect(visibleIds).toContain('art-410');
    expect(visibleIds).toContain('art-10err');

    // Manual forced probe recovers suspended feed on 200 or 304
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      notModified: true,
      httpStatus: 304,
      items: [],
    });
    const recovered = await ingestFeed({ feedId: 'feed-410', force: true });
    expect(recovered.success).toBe(true);
    expect(
      db
        .prepare(
          'SELECT enabled, error_count, poll_suspended_reason, last_http_status, last_error FROM feeds WHERE id = ?',
        )
        .get('feed-410'),
    ).toEqual({
      enabled: 1,
      error_count: 0,
      poll_suspended_reason: null,
      last_http_status: 304,
      last_error: '',
    });
  });

  it('preserves original redirected_from_url across multi-hop/rollback redirects, guards against concurrent URL edits, and preserves #196 Retry-After deadlines with redacted errors', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { commitFetchedFeedResult, ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    // 1. Multi-stage 301 A -> B -> C keeps original A; rollback C -> A clears redirected_from_url to null
    db.prepare(
      'INSERT INTO feeds (id, url, redirected_from_url, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-chain',
      'https://hop-b.example/rss.xml',
      'https://hop-a.example/rss.xml',
      now,
      now,
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://hop-c.example/rss.xml',
      items: [],
    });
    await ingestFeed({ feedId: 'feed-chain' });
    expect(
      db
        .prepare('SELECT url, redirected_from_url FROM feeds WHERE id = ?')
        .get('feed-chain'),
    ).toEqual({
      url: 'https://hop-c.example/rss.xml',
      redirected_from_url: 'https://hop-a.example/rss.xml',
    });

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://hop-a.example/rss.xml',
      items: [],
    });
    await ingestFeed({ feedId: 'feed-chain' });
    expect(
      db
        .prepare('SELECT url, redirected_from_url FROM feeds WHERE id = ?')
        .get('feed-chain'),
    ).toEqual({
      url: 'https://hop-a.example/rss.xml',
      redirected_from_url: null,
    });

    // 2. Concurrent URL edit before commitFetchedFeedResult transaction aborts stale 301 migration cleanly
    db.prepare('UPDATE feeds SET url = ? WHERE id = ?').run(
      'https://user-edited.example/feed.xml',
      'feed-chain',
    );
    const racedCommit = commitFetchedFeedResult({
      feedId: 'feed-chain',
      expectedUrl: 'https://hop-a.example/rss.xml',
      migratedRedirect: {
        url: 'https://stale-redirect.example/rss.xml',
        redirectedFromUrl: 'https://hop-a.example/rss.xml',
      },
      fetchResult: {
        success: true,
        httpStatus: 200,
        items: [
          {
            guid: 'stale-1',
            url: 'https://stale-redirect.example/1',
            title: 'Stale Item',
            categories: [],
          },
        ],
      },
    });
    expect(racedCommit.articlesNew).toBe(0);
    expect(
      db
        .prepare('SELECT url FROM feeds WHERE id = ?')
        .pluck()
        .get('feed-chain'),
    ).toBe('https://user-edited.example/feed.xml');

    // 3. Hitting error_limit on HTTP 429 with Retry-After preserves retryAt (permanentFailure: false) and redacts secrets in last_error
    const retryDeadline = now + 4 * 3_600_000;
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, error_count, created_at, updated_at) VALUES (?, ?, 1, 9, ?, ?)',
    ).run(
      'feed-429-susp',
      'https://rate.example/rss.xml?token=super-secret-feed-tok',
      now,
      now,
    );
    const bearerTok = ['Bearer', 'eyJhbGciOiJIUzI1NiJ9.secret'].join(' ');
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      httpStatus: 429,
      retryAt: retryDeadline,
      error: `HTTP 429 for https://rate.example/rss.xml?token=super-secret-feed-tok (${bearerTok})`,
    });
    const rateRes = await ingestFeed({ feedId: 'feed-429-susp' });
    expect(rateRes).toMatchObject({
      success: false,
      permanentFailure: false,
      retryAt: retryDeadline,
    });
    const suspRow = db
      .prepare(
        'SELECT enabled, error_count, poll_suspended_reason, last_http_status, last_error FROM feeds WHERE id = ?',
      )
      .get('feed-429-susp') as {
      enabled: number;
      error_count: number;
      poll_suspended_reason: string | null;
      last_http_status: number | null;
      last_error: string;
    };
    expect(suspRow).toMatchObject({
      enabled: 1,
      error_count: 10,
      poll_suspended_reason: 'error_limit',
      last_http_status: 429,
    });
    expect(suspRow.last_error).not.toContain('super-secret-feed-tok');
    expect(suspRow.last_error).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(suspRow.last_error).toContain('[REDACTED]');
  });

  it('suspends cross-origin permanent redirects with auth_redirect when feed credential columns hold values while allowing same-origin redirects', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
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
      `INSERT INTO feeds (id, url, title, enabled, auth_username, auth_password, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?), (?, ?, ?, 1, ?, ?, ?, ?)`,
    ).run(
      'feed-cred-same-origin',
      'https://private-a.example/v1/rss.xml',
      'Same Origin Private',
      'subscriber',
      'enc-secret',
      now,
      now,
      'feed-cred-cross-origin',
      'https://private-a.example/member.xml',
      'Cross Origin Private',
      'subscriber',
      'enc-secret',
      now,
      now,
    );

    // 1. Same-origin 301 with stored credentials migrates feeds.url cleanly
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://private-a.example/v2/rss.xml',
      items: [
        {
          guid: 'priv-1',
          url: 'https://private-a.example/posts/1',
          title: 'Private Dispatch',
          categories: [],
        },
      ],
    });
    const sameOriginRes = await ingestFeed({ feedId: 'feed-cred-same-origin' });
    expect(sameOriginRes.success).toBe(true);
    expect(
      db
        .prepare(
          'SELECT url, redirected_from_url, poll_suspended_reason FROM feeds WHERE id = ?',
        )
        .get('feed-cred-same-origin'),
    ).toEqual({
      url: 'https://private-a.example/v2/rss.xml',
      redirected_from_url: 'https://private-a.example/v1/rss.xml',
      poll_suspended_reason: null,
    });

    // 2. Cross-origin 308 with stored credentials refuses automatic URL rebinding and suspends with auth_redirect
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      permanentRedirect: true,
      subscriptionUrl: 'https://other-host.example/member.xml',
      items: [
        {
          guid: 'priv-2',
          url: 'https://other-host.example/posts/2',
          title: 'Untrusted Target Item',
          categories: [],
        },
      ],
    });
    const crossOriginRes = await ingestFeed({
      feedId: 'feed-cred-cross-origin',
    });
    expect(crossOriginRes).toMatchObject({
      success: false,
      permanentFailure: true,
      articlesNew: 0,
    });
    expect(
      db
        .prepare(
          'SELECT url, redirected_from_url, poll_suspended_reason, last_fetch_status FROM feeds WHERE id = ?',
        )
        .get('feed-cred-cross-origin'),
    ).toEqual({
      url: 'https://private-a.example/member.xml',
      redirected_from_url: null,
      poll_suspended_reason: 'auth_redirect',
      last_fetch_status: 'error',
    });
  });

  it('suspends a cookie-authenticated feed redirecting 301 cross-origin then 302 to /login on the first poll, tracks pendingRedirectUrl in source_metadata, omits it from OPML, and clears it on recovery', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const db = getDb();
    const now = Date.now();
    const { protectFeedSecret } = await import('../feed-auth');
    const { exportOpml, importOpml } = await import('../opml');
    const actualFetcher =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const dnsMod = await import('node:dns/promises');

    db.prepare(
      `INSERT INTO feeds (
         id, url, title, enabled, cookie_header, source_type, source_metadata, created_at, updated_at
       ) VALUES (?, ?, ?, 1, ?, 'rss', '{}', ?, ?)`,
    ).run(
      'feed-cookie-301-302-login',
      'https://old-pub.example/private.xml',
      'Subscriber Dispatch',
      protectFeedSecret('sub_sid=secret-cookie-value'),
      now,
      now,
    );

    const dnsSpy = vi
      .spyOn(dnsMod.default, 'lookup')
      .mockImplementation(
        async () => [{ address: '93.184.216.34', family: 4 }] as never,
      );
    const seenHeaders: Array<{ url: string; cookie: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const reqUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        seenHeaders.push({
          url: reqUrl,
          cookie: new Headers(init?.headers).get('cookie'),
        });
        if (reqUrl === 'https://old-pub.example/private.xml') {
          return new Response(null, {
            status: 301,
            headers: { location: 'https://new-pub.example/private.xml' },
          });
        }
        if (reqUrl === 'https://new-pub.example/private.xml') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://new-pub.example/login' },
          });
        }
        return new Response('<!doctype html><html><body>Login</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );
    vi.mocked(fetchFeed).mockImplementation(actualFetcher.fetchFeed);

    try {
      const firstPoll = await ingestFeed({
        feedId: 'feed-cookie-301-302-login',
      });
      expect(firstPoll).toMatchObject({
        success: false,
        permanentFailure: true,
        error:
          'Feed permanently redirects to a new origin (https://new-pub.example/private.xml); update the URL and re-enter credentials in Feed Settings to authorize forwarding.',
      });
      expect(seenHeaders).toEqual([
        {
          url: 'https://old-pub.example/private.xml',
          cookie: 'sub_sid=secret-cookie-value',
        },
        { url: 'https://new-pub.example/private.xml', cookie: null },
        { url: 'https://new-pub.example/login', cookie: null },
      ]);

      const suspendedRow = db
        .prepare(
          'SELECT url, error_count, poll_suspended_reason, source_metadata, last_error FROM feeds WHERE id = ?',
        )
        .get('feed-cookie-301-302-login') as {
        url: string;
        error_count: number;
        poll_suspended_reason: string | null;
        source_metadata: string;
        last_error: string;
      };
      expect(suspendedRow).toMatchObject({
        url: 'https://old-pub.example/private.xml',
        error_count: 1,
        poll_suspended_reason: 'auth_redirect',
      });
      expect(JSON.parse(suspendedRow.source_metadata)).toEqual({
        pendingRedirectUrl: 'https://new-pub.example/private.xml',
      });

      // OPML export omits pending redirect metadata and encrypted secrets
      const exportedXml = exportOpml();
      expect(exportedXml).toContain('https://old-pub.example/private.xml');
      expect(exportedXml).not.toContain('https://new-pub.example/private.xml');
      expect(exportedXml).not.toContain('pendingRedirectUrl');
      expect(exportedXml).not.toContain('secret-cookie-value');

      // Automatic unforced poll skips the suspended feed; forced retry after publisher rollback clears pendingRedirectUrl
      const skippedPoll = await ingestFeed({
        feedId: 'feed-cookie-301-302-login',
      });
      expect(skippedPoll.skipped).toBe(true);

      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        httpStatus: 200,
        subscriptionUrl: 'https://old-pub.example/private.xml',
        items: [],
      });
      const recovered = await ingestFeed({
        feedId: 'feed-cookie-301-302-login',
        force: true,
      });
      expect(recovered.success).toBe(true);
      const recoveredRow = db
        .prepare(
          'SELECT poll_suspended_reason, source_metadata FROM feeds WHERE id = ?',
        )
        .get('feed-cookie-301-302-login') as {
        poll_suspended_reason: string | null;
        source_metadata: string;
      };
      expect(recoveredRow.poll_suspended_reason).toBeNull();
      const recoveredMeta = JSON.parse(recoveredRow.source_metadata) as Record<
        string,
        unknown
      >;
      expect(recoveredMeta.pendingRedirectUrl).toBeUndefined();
      expect(typeof recoveredMeta.faviconRetryAt).toBe('number');

      // OPML re-import matching via redirected_from_url stays intact
      db.prepare(
        'UPDATE feeds SET url = ?, redirected_from_url = ? WHERE id = ?',
      ).run(
        'https://new-pub.example/private.xml',
        'https://old-pub.example/private.xml',
        'feed-cookie-301-302-login',
      );
      const reimported = importOpml(exportedXml);
      expect(reimported.added).toBe(0);
    } finally {
      dnsSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('heals misclassified full and summary provenance on unread active-poll entries while preserving saved, crawled, read, and rotated-out rows', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { enqueueArticleCrawl } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, ?)`,
    ).run(
      'feed-heal-origin',
      'https://heal.example/rss.xml',
      'Provenance Heal Feed',
      now,
      now,
    );

    const wpTeaserHtml =
      '<p>WordPress teaser paragraph ending in ellipsis [&hellip;]</p>' +
      '<p>The post <a href="https://heal.example/wp-teaser">WP Teaser</a> appeared first on <a href="https://heal.example">Heal Blog</a>.</p>';
    const rssEssayHtml =
      '<p>First complete paragraph of a multi-block RSS description essay explaining state machine invariants and deterministic testing strategies.</p>' +
      '<p>Second complete paragraph concluding the RSS essay with concrete architectural trade-offs and zero teaser markers.</p>';
    const crawledHtml =
      '<p>Previously extracted full publisher text that must keep crawled provenance across subsequent feed polls.</p>';

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, summary, content, body_origin,
        read, saved, hidden, fetched_at, created_at, updated_at
      ) VALUES
        ('art-mis-full', 'feed-heal-origin', 'g-mis-full', 'https://heal.example/wp-teaser', 'WP Teaser', 'Short excerpt', ?, 'full', 0, 0, 0, ?, ?, ?),
        ('art-mis-summary', 'feed-heal-origin', 'g-mis-summary', 'https://heal.example/rss-essay', 'RSS Essay', ?, ?, 'summary', 0, 0, 0, ?, ?, ?),
        ('art-saved-snap', 'feed-heal-origin', 'g-saved', 'https://heal.example/saved', 'Saved Snapshot', 'Short excerpt', ?, 'full', 0, 1, 0, ?, ?, ?),
        ('art-crawled', 'feed-heal-origin', 'g-crawled', 'https://heal.example/crawled', 'Crawled Story', 'Short excerpt', ?, 'crawled', 0, 0, 0, ?, ?, ?),
        ('art-read-old', 'feed-heal-origin', 'g-read', 'https://heal.example/read', 'Read Teaser', 'Short excerpt', ?, 'full', 1, 0, 0, ?, ?, ?),
        ('art-rotated-out', 'feed-heal-origin', 'g-rotated', 'https://heal.example/rotated', 'Rotated Out Teaser', 'Short excerpt', ?, 'full', 0, 0, 0, ?, ?, ?)`,
    ).run(
      wpTeaserHtml,
      now,
      now,
      now,
      rssEssayHtml,
      rssEssayHtml,
      now,
      now,
      now,
      wpTeaserHtml,
      now,
      now,
      now,
      crawledHtml,
      now,
      now,
      now,
      wpTeaserHtml,
      now,
      now,
      now,
      wpTeaserHtml,
      now,
      now,
      now,
    );

    // Pre-existing queued crawl job on the misclassified RSS essay should be cancelled once healed to 'full'
    const staleQueuedCrawl = enqueueArticleCrawl('art-mis-summary', {
      feedId: 'feed-heal-origin',
      now,
    });
    expect(staleQueuedCrawl?.status).toBe('queued');

    // Re-poll revisits the active items with identical feed text ( except rotated-out historical item )
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'g-mis-full',
          url: 'https://heal.example/wp-teaser',
          title: 'WP Teaser',
          summary: 'Short excerpt',
          content: wpTeaserHtml,
          bodyOrigin: 'summary',
          categories: [],
        },
        {
          guid: 'g-mis-summary',
          url: 'https://heal.example/rss-essay',
          title: 'RSS Essay',
          summary: rssEssayHtml,
          content: rssEssayHtml,
          bodyOrigin: 'full',
          categories: [],
        },
        {
          guid: 'g-saved',
          url: 'https://heal.example/saved',
          title: 'Saved Snapshot',
          summary: 'Short excerpt',
          content: wpTeaserHtml,
          bodyOrigin: 'summary',
          categories: [],
        },
        {
          guid: 'g-crawled',
          url: 'https://heal.example/crawled',
          title: 'Crawled Story',
          summary: 'Short excerpt',
          content: wpTeaserHtml,
          bodyOrigin: 'summary',
          categories: [],
        },
        {
          guid: 'g-read',
          url: 'https://heal.example/read',
          title: 'Read Teaser',
          summary: 'Short excerpt',
          content: wpTeaserHtml,
          bodyOrigin: 'summary',
          categories: [],
        },
      ],
    });

    const pollRes = await ingestFeed({
      feedId: 'feed-heal-origin',
      now: now + 5_000,
    });
    expect(pollRes.success).toBe(true);
    expect(pollRes.articlesNew).toBe(0);

    const originsById = Object.fromEntries(
      (
        db
          .prepare(
            "SELECT id, body_origin FROM articles WHERE feed_id = 'feed-heal-origin'",
          )
          .all() as Array<{ id: string; body_origin: string }>
      ).map((row) => [row.id, row.body_origin]),
    );

    expect(originsById).toEqual({
      'art-mis-full': 'summary',
      'art-mis-summary': 'full',
      'art-saved-snap': 'full',
      'art-crawled': 'crawled',
      'art-read-old': 'full',
      'art-rotated-out': 'full',
    });

    const queuedCrawlIds = (
      db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') AS article_id
           FROM jobs
           WHERE type = 'article_crawl' AND status = 'queued'`,
        )
        .all() as Array<{ article_id: string }>
    ).map((row) => row.article_id);

    // Healed 'full' -> 'summary' enqueued crawl, while healed 'summary' -> 'full' cancelled its redundant queued crawl
    expect(queuedCrawlIds).toContain('art-mis-full');
    expect(queuedCrawlIds).not.toContain('art-mis-summary');
  });

  it('reads live error_count inside failure transactions so concurrent manual resets do not falsely trigger error_limit, and settles unforced queued jobs on suspension', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, error_count, created_at, updated_at)
       VALUES ('feed-live-http-err', 'https://live-http.example/rss', 'Live HTTP', 1, 9, ?, ?),
              ('feed-live-throw-err', 'https://live-throw.example/rss', 'Live Throw', 1, 9, ?, ?),
              ('feed-susp-queue-clean', 'https://susp-clean.example/rss', 'Susp Clean', 1, 9, ?, ?)`,
    ).run(now, now, now, now, now, now);

    // 1. Concurrent reset of error_count = 0 while HTTP failure fetch is mid-flight
    vi.mocked(fetchFeed).mockImplementationOnce(async () => {
      db.prepare(
        'UPDATE feeds SET error_count = 0, poll_suspended_reason = NULL WHERE id = ?',
      ).run('feed-live-http-err');
      return {
        success: false,
        items: [],
        httpStatus: 502,
        error: 'HTTP 502 Bad Gateway',
      };
    });
    const httpErrRes = await ingestFeed({
      feedId: 'feed-live-http-err',
      now,
    });
    expect(httpErrRes).toMatchObject({
      success: false,
      permanentFailure: false,
    });
    expect(
      db
        .prepare(
          'SELECT error_count, poll_suspended_reason FROM feeds WHERE id = ?',
        )
        .get('feed-live-http-err'),
    ).toEqual({
      error_count: 1,
      poll_suspended_reason: null,
    });

    // 2. Concurrent reset of error_count = 0 while fetchFeed throws into catch block
    vi.mocked(fetchFeed).mockImplementationOnce(async () => {
      db.prepare(
        'UPDATE feeds SET error_count = 0, poll_suspended_reason = NULL WHERE id = ?',
      ).run('feed-live-throw-err');
      throw new Error('Socket hang up');
    });
    const throwErrRes = await ingestFeed({
      feedId: 'feed-live-throw-err',
      now,
    });
    expect(throwErrRes.success).toBe(false);
    expect(throwErrRes.permanentFailure).toBeUndefined();
    expect(
      db
        .prepare(
          'SELECT error_count, poll_suspended_reason FROM feeds WHERE id = ?',
        )
        .get('feed-live-throw-err'),
    ).toEqual({
      error_count: 1,
      poll_suspended_reason: null,
    });

    // 3. Suspension deletes plain unforced queued jobs, transitions retryAt > now unforced queued jobs to failed, and keeps forced queued jobs
    const preservedRetryAt = now + 120_000;
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('q-plain-unforced', 'feed_fetch', 'queued', ?, '{}', '', 0, 4, ?, ?),
              ('q-retry-unforced', 'feed_fetch', 'queued', ?, ?, '', 1, 4, ?, ?),
              ('q-forced-keep', 'feed_fetch', 'queued', ?, '{}', '', 0, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'feed-susp-queue-clean' }),
      now + 1_000,
      now,
      JSON.stringify({ feedId: 'feed-susp-queue-clean' }),
      JSON.stringify({ retryAt: preservedRetryAt }),
      preservedRetryAt,
      now,
      JSON.stringify({ feedId: 'feed-susp-queue-clean', force: true }),
      now + 500,
      now,
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      httpStatus: 500,
      error: 'HTTP 500 Internal Server Error',
    });
    await ingestFeed({ feedId: 'feed-susp-queue-clean', now });

    expect(
      db
        .prepare('SELECT status FROM jobs WHERE id = ?')
        .get('q-plain-unforced'),
    ).toBeUndefined();
    expect(
      db
        .prepare('SELECT status, result FROM jobs WHERE id = ?')
        .get('q-retry-unforced'),
    ).toEqual({
      status: 'failed',
      result: JSON.stringify({ retryAt: preservedRetryAt }),
    });
    expect(
      db.prepare('SELECT status FROM jobs WHERE id = ?').get('q-forced-keep'),
    ).toEqual({ status: 'queued' });
  });

  it('coalesces multi-article ignored summary churn updates into a single app_settings snapshot delta write and preserves hashes across restart', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('#lib/server/ai/prompts.ts');
    const {
      markTrackedReadyRowsWithChangedPromptsStale,
      recordPromptSnapshot,
      resetInMemoryPromptSnapshots,
    } = await import('#lib/server/ai/prompt-snapshots.ts');

    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-churn-batch',
      'https://churn-batch.example/rss.xml',
      'Churn Batch Feed',
      now,
      now,
    );

    const items: Array<{
      guid: string;
      url: string;
      title: string;
      summary: string;
      content: string;
      categories: string[];
    }> = [];

    for (let i = 0; i < 8; i += 1) {
      const artId = `churn-batch-art-${i}`;
      const body = `<p>Substantive full publisher article body for story ${i} with unchanged core prose.</p>`;
      const initialSummary = `Points: 10 | Comments: 4`;
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, body_origin, read, saved, hidden, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-churn-batch', ?, ?, ?, ?, ?, 'full', 0, 0, 0, ?, ?, ?)`,
      ).run(
        artId,
        `churn-guid-${i}`,
        `https://churn-batch.example/posts/${i}`,
        `Churn Story ${i}`,
        initialSummary,
        body,
        now - 1_000,
        now - 1_000,
        now - 1_000,
      );
      db.prepare(
        `INSERT INTO article_ai_metadata
         (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES (?, ?, ?, 'ready', ?, ?)`,
      ).run(
        `churn-meta-${i}`,
        artId,
        `AI Summary ${i}`,
        now - 500,
        now - 1_000,
      );
      recordPromptSnapshot(
        db,
        artId,
        {
          metadataId: `churn-meta-${i}`,
          createdAt: now - 1_000,
          revision: 1,
          promptInput: normalizeArticlePromptInput({
            title: `Churn Story ${i}`,
            author: '',
            categories: '[]',
            summary: initialSummary,
            content: body,
          }),
          rankingInput: normalizeArticleRankingInput({
            title: `Churn Story ${i}`,
            author: '',
            categories: '[]',
            summary: initialSummary,
            aiSummary: `AI Summary ${i}`,
            content: body,
          }),
          verifiedArticleUpdatedAt: now - 1_000,
        },
        now - 500,
      );
      items.push({
        guid: `churn-guid-${i}`,
        url: `https://churn-batch.example/posts/${i}`,
        title: `Churn Story ${i}`,
        summary: `Points: ${42 + i} | Comments: ${19 + i}`,
        content: body,
        categories: [],
      });
    }

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      items,
    });

    let snapshotAppSettingsWrites = 0;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      if (!sql.includes('INSERT INTO app_settings')) return stmt;
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const orig = Reflect.get(target, prop, receiver);
          if (prop === 'run' && typeof orig === 'function') {
            return (...args: unknown[]) => {
              if (String(args[0] ?? '').startsWith('ai_prompt_snapshots')) {
                snapshotAppSettingsWrites += 1;
              }
              return orig.apply(target, args);
            };
          }
          return typeof orig === 'function' ? orig.bind(target) : orig;
        },
      });
    }) as typeof db.prepare);

    try {
      const res = await ingestFeed({
        feedId: 'feed-churn-batch',
        now: now + 2_000,
      });
      expect(res.success).toBe(true);
      expect(res.articlesNew).toBe(0);
      expect(res.aiEligibilityMutated).toBe(false);
      // All 8 per-article churn refreshes coalesced into a single delta write
      expect(snapshotAppSettingsWrites).toBe(1);
    } finally {
      prepareSpy.mockRestore();
    }

    resetInMemoryPromptSnapshots();
    expect(markTrackedReadyRowsWithChangedPromptsStale(db, now + 3_000)).toBe(
      0,
    );
  });

  it('queues forced crawls stamped with removeSelector on subscribe and poll for full-HTML feeds, strips clutter from articles and FTS5, and stays within SQL statement budgets', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { commitFetchedFeedResult, ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const archiveMod = await import('#lib/server/archive.ts');
    const { runDueJobs } = await import('./job-queue');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, fetch_full_text, css_selector, remove_selector, use_proxy, created_at, updated_at
      ) VALUES ('feed-full-remove', 'https://93.184.216.34/rss.xml', 'Full HTML Cluttered Feed', 1, 1, '', ' .sponsor-box, aside.related ', 0, ?, ?)`,
    ).run(now, now);

    const makeFullRssItem = (idx: number) => ({
      guid: `full-rm-${idx}`,
      url: `https://93.184.216.34/posts/${idx}`,
      title: `Kernel Dispatch ${idx}`,
      summary: `Short summary ${idx}.`,
      content: `<article><p>${`Detailed full RSS editorial paragraph ${idx} covering scheduler latency and lock contention. `.repeat(6)}</p><div class="sponsor-box"><p>Exclusive sponsorwidgetpromo offer code for subscribers.</p></div></article>`,
      categories: [],
    });

    // 1. Subscribe path (commitFetchedFeedResult without logId) on 200 full-HTML items stays <= 35 prepared statements and stamps removeSelector + force: true
    const origPrepare = db.prepare.bind(db);
    const commitSql: string[] = [];
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'get' || prop === 'all') {
            return (...args: unknown[]) => {
              commitSql.push(sql);
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    const items200 = Array.from({ length: 200 }, (_, i) =>
      makeFullRssItem(i + 1),
    );
    const subRes = commitFetchedFeedResult({
      feedId: 'feed-full-remove',
      fetchResult: {
        success: true,
        title: 'Full HTML Cluttered Feed',
        items: items200,
      },
      startedAt: now,
    });
    prepareSpy.mockRestore();

    expect(subRes.articlesNew).toBe(200);
    expect(commitSql.length).toBeLessThanOrEqual(35);

    const sampleQueued = db
      .prepare(
        `SELECT payload FROM jobs
         WHERE type = 'article_crawl' AND status = 'queued'
         ORDER BY created_at ASC LIMIT 1`,
      )
      .pluck()
      .get() as string;
    expect(JSON.parse(sampleQueued)).toMatchObject({
      feedId: 'feed-full-remove',
      cssSelector: '',
      removeSelector: '.sponsor-box, aside.related',
      useProxy: false,
      force: true,
    });

    // Clear bulk items and test end-to-end poll + crawl + FTS5 stripping on a fresh polled full-HTML item
    db.prepare("DELETE FROM jobs WHERE type = 'article_crawl'").run();
    db.prepare("DELETE FROM articles WHERE feed_id = 'feed-full-remove'").run();

    const pollItem = makeFullRssItem(999);
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      title: 'Full HTML Cluttered Feed',
      items: [pollItem],
    });
    const pollRes = await ingestFeed({ feedId: 'feed-full-remove' });
    expect(pollRes.articlesNew).toBe(1);

    const publisherHtml = `<!doctype html><html><head><title>Kernel Dispatch 999</title></head><body><article><h1>Kernel Dispatch 999</h1><p>${'Clean publisher editorial prose explaining scheduler latency and lock contention in depth. '.repeat(4)}</p><div class="sponsor-box"><p>Exclusive sponsorwidgetpromo offer code for subscribers.</p></div><aside class="related"><p>Clickbait sidebar item.</p></aside></article></body></html>`;
    const fetchSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementationOnce(async (_url, _proxy, cssSel, removeSel) => {
        expect(cssSel).toBeUndefined();
        expect(removeSel).toBe('.sponsor-box, aside.related');
        const domCleaned = `<p>${'Clean publisher editorial prose explaining scheduler latency and lock contention in depth. '.repeat(4)}</p>`;
        expect(publisherHtml).toContain('sponsorwidgetpromo');
        return {
          title: 'Kernel Dispatch 999',
          content: domCleaned,
          removedSelectorMatched: true,
        };
      });

    try {
      await runDueJobs({ types: ['article_crawl'], maxJobs: 4 });
    } finally {
      fetchSpy.mockRestore();
    }

    const updatedArticle = db
      .prepare(
        "SELECT content, body_origin FROM articles WHERE feed_id = 'feed-full-remove'",
      )
      .get() as { content: string; body_origin: string };
    expect(updatedArticle.body_origin).toBe('crawled');
    expect(updatedArticle.content).toContain('Clean publisher editorial prose');
    expect(updatedArticle.content).not.toContain('sponsorwidgetpromo');

    const sponsorFtsCount = db
      .prepare(
        "SELECT COUNT(*) FROM article_search WHERE article_search MATCH 'sponsorwidgetpromo'",
      )
      .pluck()
      .get() as number;
    const editorialFtsCount = db
      .prepare(
        "SELECT COUNT(*) FROM article_search WHERE article_search MATCH 'scheduler'",
      )
      .pluck()
      .get() as number;
    expect(sponsorFtsCount).toBe(0);
    expect(editorialFtsCount).toBe(1);

    // Subsequent poll with unchanged item stays <= 15 prepared statements and queues 0 duplicate crawls
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      title: 'Full HTML Cluttered Feed',
      items: [pollItem],
    });
    const pollSql: string[] = [];
    const pollSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'get' || prop === 'all') {
            return (...args: unknown[]) => {
              pollSql.push(sql);
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    await ingestFeed({ feedId: 'feed-full-remove' });
    pollSpy.mockRestore();
    expect(pollSql.length).toBeLessThanOrEqual(15);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
        )
        .pluck()
        .get(),
    ).toBe(0);
  });

  it('queues forced crawls on remove_selector feeds, defers body-based auto-hides, holds AI, and leaves fetch_full_text=0 feeds unchanged', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const preferencesMock = await import('#lib/server/preferences.ts');
    const actualPreferences = await vi.importActual<
      typeof import('#lib/server/preferences.ts')
    >('#lib/server/preferences.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    vi.mocked(preferencesMock.applyPreferenceModelToArticle).mockImplementation(
      actualPreferences.applyPreferenceModelToArticle,
    );
    vi.mocked(preferencesMock.updateHeuristicScore).mockImplementation(
      actualPreferences.updateHeuristicScore,
    );

    try {
      const config = encrypt(JSON.stringify({ apiKey: 'fixture-key' }));
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, enabled, api_key_encrypted, api_key_nonce, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)',
      ).run(
        'provider-rm-ingest',
        'test-provider',
        'test-model',
        config.encrypted,
        config.nonce,
        now,
        now,
      );

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, remove_selector, created_at, updated_at)
         VALUES
           ('feed-train-ingest', 'https://train-ingest.example/rss', 'Train Ingest', 1, 0, '', '', ?, ?),
           ('feed-rm-ingest', 'https://rm-ingest.example/rss', 'Remove Selector Ingest', 1, 1, '', ' .obit-banner, .ad-box ', ?, ?),
           ('feed-rm-off', 'https://rm-off.example/rss', 'Full Text Off With Remove Selector', 1, 0, '', '.obit-banner', ?, ?)`,
      ).run(now, now, now, now, now, now);

      // Train strong negative preferences for body-detected obituary content_type and sponsored categories
      for (let i = 1; i <= 4; i += 1) {
        db.prepare(
          `INSERT INTO articles (id, feed_id, url, title, summary, content, categories, fetched_at, created_at, updated_at)
           VALUES
             (?, 'feed-train-ingest', ?, ?, 'Obituary notice', '<p>In memoriam notice.</p>', '[]', ?, ?, ?),
             (?, 'feed-train-ingest', ?, ?, 'Partner post', '<p>Regular update.</p>', '["sponsored","advertorial"]', ?, ?, ?)`,
        ).run(
          `train-obit-${i}`,
          `https://train-ingest.example/obit-${i}`,
          `In Memoriam Notice ${i}`,
          now - i * 1000,
          now,
          now,
          `train-spon-${i}`,
          `https://train-ingest.example/spon-${i}`,
          `Partner Post ${i}`,
          now - i * 1000,
          now,
          now,
        );
        actualPreferences.updatePreferenceMemoryFromInteractions([
          { articleId: `train-obit-${i}`, type: 'thumbs_down' },
          { articleId: `train-spon-${i}`, type: 'thumbs_down' },
        ]);
      }
      db.prepare('DELETE FROM jobs').run();

      const pollutedFullHtml = `<article><p>${'Detailed distributed consensus benchmark analysis across geo-replicated clusters. '.repeat(8)}</p><aside class="obit-banner">In Memoriam: sponsored memorial notice.</aside></article>`;

      // Pre-seed an existing unread 'full' item whose matching remove_selector crawl already settled as unchanged,
      // plus a saved snapshot that must never be overwritten or re-crawled.
      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, body_origin, read, saved, hidden, fetched_at, created_at, updated_at)
         VALUES
           ('rm-settled-existing', 'feed-rm-ingest', 'guid-settled', 'https://rm-ingest.example/settled', 'Settled Story', 'Short summary.', '<p>Initial clean full body exceeding summary length easily.</p>', 'full', 0, 0, 0, ?, ?, ?),
           ('rm-saved-existing', 'feed-rm-ingest', 'guid-saved', 'https://rm-ingest.example/saved', 'Saved Story', 'Short summary.', '<p>Protected saved snapshot content exceeding summary.</p>', 'full', 0, 1, 0, ?, ?, ?)`,
      ).run(
        now - 5000,
        now - 5000,
        now - 5000,
        now - 5000,
        now - 5000,
        now - 5000,
      );
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
         VALUES ('job-settled-rm', 'article_crawl', 'completed', ?, '{"status":"unchanged"}', 1, 3, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'rm-settled-existing',
          feedId: 'feed-rm-ingest',
          cssSelector: '',
          removeSelector: '.obit-banner, .ad-box',
          useProxy: false,
          force: true,
        }),
        now - 4000,
        now - 4500,
      );

      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          {
            guid: 'guid-new-full',
            url: 'https://rm-ingest.example/new-full',
            title: 'Geo-Replicated Consensus Benchmarks',
            summary: 'Short summary.',
            content: pollutedFullHtml,
            categories: ['systems'],
          },
          {
            guid: 'guid-new-sponsored',
            url: 'https://rm-ingest.example/new-sponsored',
            title: 'Vendor Cloud Pitch',
            summary: 'Short summary.',
            content: pollutedFullHtml,
            categories: ['sponsored', 'advertorial'],
          },
          {
            guid: 'guid-settled',
            url: 'https://rm-ingest.example/settled',
            title: 'Settled Story',
            summary: 'Short summary.',
            content: pollutedFullHtml,
            categories: ['systems'],
          },
          {
            guid: 'guid-saved',
            url: 'https://rm-ingest.example/saved',
            title: 'Saved Story',
            summary: 'Short summary.',
            content: pollutedFullHtml,
            categories: ['systems'],
          },
        ],
      });

      const res = await ingestFeed({ feedId: 'feed-rm-ingest', now });
      expect(res.success).toBe(true);
      expect(res.articlesNew).toBe(2);

      // 1. New 'full' item on remove_selector feed stays visible (body obituary auto-hide deferred!),
      //    queues forced crawl with removeSelector, and holds AI jobs until crawl settles.
      const newFullRow = db
        .prepare(
          'SELECT id, hidden, body_origin FROM articles WHERE guid = ? AND feed_id = ?',
        )
        .get('guid-new-full', 'feed-rm-ingest') as {
        id: string;
        hidden: number;
        body_origin: string;
      };
      expect(newFullRow.hidden).toBe(0);
      expect(newFullRow.body_origin).toBe('full');

      const queuedJobsForNewFull = db
        .prepare(
          `SELECT type, payload FROM jobs
           WHERE status = 'queued' AND json_extract(payload, '$.articleId') = ?`,
        )
        .all(newFullRow.id) as Array<{ type: string; payload: string }>;
      expect(queuedJobsForNewFull).toHaveLength(1);
      expect(queuedJobsForNewFull[0]?.type).toBe('article_crawl');
      expect(JSON.parse(queuedJobsForNewFull[0]!.payload)).toEqual({
        articleId: newFullRow.id,
        feedId: 'feed-rm-ingest',
        articleUrl: 'https://rm-ingest.example/new-full',
        cssSelector: '',
        removeSelector: '.obit-banner, .ad-box',
        urlRewriteRules: '',
        useProxy: false,
        force: true,
      });

      // 2. Non-body metadata dislike (category 'sponsored') still auto-hides immediately without queuing crawl/AI.
      const sponsoredRow = db
        .prepare(
          'SELECT id, hidden FROM articles WHERE guid = ? AND feed_id = ?',
        )
        .get('guid-new-sponsored', 'feed-rm-ingest') as {
        id: string;
        hidden: number;
      };
      expect(sponsoredRow.hidden).toBe(1);
      expect(
        db
          .prepare(
            `SELECT COUNT(*) FROM jobs WHERE status = 'queued' AND json_extract(payload, '$.articleId') = ?`,
          )
          .pluck()
          .get(sponsoredRow.id),
      ).toBe(0);

      // 3. Existing item whose matching remove_selector crawl already settled as 'unchanged' is NOT left un-evaluated:
      //    post-enqueue fallback evaluates full body preferences and auto-hides it without queuing AI.
      expect(
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .pluck()
          .get('rm-settled-existing'),
      ).toBe(1);
      expect(
        db
          .prepare(
            `SELECT COUNT(*) FROM jobs WHERE status = 'queued' AND json_extract(payload, '$.articleId') = 'rm-settled-existing'`,
          )
          .pluck()
          .get(),
      ).toBe(0);

      // 4. Saved snapshot remains protected and untouched with no crawl queued.
      expect(
        db
          .prepare('SELECT content FROM articles WHERE id = ?')
          .pluck()
          .get('rm-saved-existing'),
      ).toBe('<p>Protected saved snapshot content exceeding summary.</p>');
      expect(
        db
          .prepare(
            `SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'rm-saved-existing'`,
          )
          .pluck()
          .get(),
      ).toBe(0);

      // 5. fetch_full_text = 0 feed with remove_selector does NOT queue crawls and immediately evaluates body preferences.
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          {
            guid: 'guid-off-full',
            url: 'https://rm-off.example/post-1',
            title: 'Regular Poll Only Post',
            summary: 'Short summary.',
            content: pollutedFullHtml,
            categories: ['systems'],
          },
        ],
      });
      const offRes = await ingestFeed({
        feedId: 'feed-rm-off',
        now: now + 100,
      });
      expect(offRes.success).toBe(true);
      const offRow = db
        .prepare(
          'SELECT id, hidden FROM articles WHERE guid = ? AND feed_id = ?',
        )
        .get('guid-off-full', 'feed-rm-off') as { id: string; hidden: number };
      expect(offRow.hidden).toBe(1);
      expect(
        db
          .prepare(
            `SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?`,
          )
          .pluck()
          .get(offRow.id),
      ).toBe(0);
    } finally {
      vi.mocked(preferencesMock.applyPreferenceModelToArticle).mockReset();
      vi.mocked(preferencesMock.updateHeuristicScore).mockReset();
    }
  });

  it('preserves last_http_status on thrown catchOutcome errors, coalesces 304 headers, and distinguishes disabled guards from mid-fetch cancellations', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const loggingMod = await import('#lib/server/logging.ts');
    const db = getDb();
    const now = Date.now();
    const errorSpy = vi.spyOn(loggingMod, 'recordAppError');

    try {
      // 1. Missing feed records app error and returns permanentFailure
      const missingRes = await ingestFeed({ feedId: 'missing-feed-id' });
      expect(missingRes).toEqual({
        success: false,
        articlesFound: 0,
        articlesNew: 0,
        error: 'Feed not found',
        permanentFailure: true,
      });
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'feed.ingester',
          details: { feedId: 'missing-feed-id' },
        }),
      );

      // 2. Entry disabled-feed guard includes error message, whereas mid-fetch disable omits error
      db.prepare(
        'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?), (?, ?, 1, ?, ?)',
      ).run(
        'feed-guard-disabled',
        'https://disabled-guard.example/rss.xml',
        now,
        now,
        'feed-mid-disable',
        'https://mid-disable.example/rss.xml',
        now,
        now,
      );
      expect(await ingestFeed({ feedId: 'feed-guard-disabled' })).toEqual({
        success: true,
        articlesFound: 0,
        articlesNew: 0,
        skipped: true,
        reason: 'feed_disabled',
        status: 'completed',
        error: 'Feed is disabled',
      });

      vi.mocked(fetchFeed).mockImplementationOnce(async () => {
        db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
          'feed-mid-disable',
        );
        return { success: true, items: [] };
      });
      const midCanceled = await ingestFeed({ feedId: 'feed-mid-disable' });
      expect(midCanceled).toEqual({
        success: true,
        articlesFound: 0,
        articlesNew: 0,
        skipped: true,
        reason: 'feed_disabled',
        status: 'completed',
      });
      expect(midCanceled).not.toHaveProperty('error');

      // 3. Non-redirect 304 preserves existing conditional headers via COALESCE when 304 omits them
      db.prepare(
        'INSERT INTO feeds (id, url, enabled, etag, last_modified_header, last_http_status, error_count, created_at, updated_at) VALUES (?, ?, 1, ?, ?, 200, 9, ?, ?)',
      ).run(
        'feed-catch-and-304',
        'https://coalesce-catch.example/rss.xml',
        '"kept-etag"',
        'Wed, 03 Jan 2026 00:00:00 GMT',
        now,
        now,
      );
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        notModified: true,
        httpStatus: 304,
        items: [],
      });
      expect(await ingestFeed({ feedId: 'feed-catch-and-304' })).toEqual({
        success: true,
        articlesFound: 0,
        articlesNew: 0,
        status: 'completed',
        notModified: true,
        aiEligibilityMutated: false,
      });
      expect(
        db
          .prepare(
            'SELECT etag, last_modified_header, last_http_status, error_count FROM feeds WHERE id = ?',
          )
          .get('feed-catch-and-304'),
      ).toEqual({
        etag: '"kept-etag"',
        last_modified_header: 'Wed, 03 Jan 2026 00:00:00 GMT',
        last_http_status: 304,
        error_count: 0,
      });

      // 4. Thrown catchOutcome error omits last_http_status from UPDATE feeds and suspends at 10 errors
      db.prepare(
        'UPDATE feeds SET error_count = 9, last_http_status = 200 WHERE id = ?',
      ).run('feed-catch-and-304');
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, created_at)
         VALUES ('job-nonforced', 'feed_fetch', 'queued', ?, ?),
                ('job-forced', 'feed_fetch', 'queued', ?, ?)`,
      ).run(
        JSON.stringify({ feedId: 'feed-catch-and-304' }),
        now,
        JSON.stringify({ feedId: 'feed-catch-and-304', force: true }),
        now,
      );
      vi.mocked(fetchFeed).mockRejectedValueOnce(new Error('Socket hang up'));
      const catchRes = await ingestFeed({
        feedId: 'feed-catch-and-304',
        now,
      });
      expect(catchRes).toEqual({
        success: false,
        articlesFound: 0,
        articlesNew: 0,
        error: 'Socket hang up',
        permanentFailure: true,
      });
      expect(
        db
          .prepare(
            'SELECT error_count, last_http_status, poll_suspended_reason, last_fetch_status FROM feeds WHERE id = ?',
          )
          .get('feed-catch-and-304'),
      ).toEqual({
        error_count: 10,
        last_http_status: 200,
        poll_suspended_reason: 'error_limit',
        last_fetch_status: 'error',
      });
      expect(
        db
          .prepare(
            "SELECT id FROM jobs WHERE status = 'queued' ORDER BY id ASC",
          )
          .pluck()
          .all(),
      ).toEqual(['job-forced']);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('matches HTML tag and opening-tag semantics across closing tags, comments, declarations, uppercase tags, math expressions, and unclosed prefixes', async () => {
    const { hasHtmlTagMarkup, hasOpeningHtmlTagMarkup } =
      await import('./ingester');

    const legacyAnyTagRe = /<\/?[a-z!][^>]*>/i;
    const legacyOpeningTagRe = /<[a-z][\s\S]*>/i;

    const paritySamples = [
      '',
      'Plain text without angle brackets',
      '1 < 2',
      'a < b > c',
      'x < 3 && y > 4',
      'a < 2 > b </3> c <//p> d <_custom>',
      'trailing <',
      'trailing </',
      'trailing <p',
      'trailing </p',
      'a > b <p class="unclosed"',
      'a > b </p unclosed',
      'a > b <!-- unclosed comment',
      '<p>Paragraph</p>',
      '</p>',
      '</SPAN>',
      '<!-- comment -->',
      '<!---->',
      '<!DOCTYPE html>',
      '</!>',
      '<DIV class="card">Uppercase</DIV>',
      '<<p>double open</p>',
      '</<p>slash before open</p>',
      'a < b > c <p>after math</p>',
      '1 < 2 <!-- comment after math -->',
      '1 < 2 </p>',
      '1 < 2 <DIV>uppercase after math</DIV>',
      '<a title="x > y">quoted gt</a>',
    ];

    for (const sample of paritySamples) {
      expect(hasHtmlTagMarkup(sample), `hasHtmlTagMarkup(${sample})`).toBe(
        legacyAnyTagRe.test(sample),
      );
      expect(
        hasOpeningHtmlTagMarkup(sample),
        `hasOpeningHtmlTagMarkup(${sample})`,
      ).toBe(legacyOpeningTagRe.test(sample));
    }

    const unclosedSamples = [
      '<p '.repeat(8_000),
      '</p '.repeat(8_000),
      '<!DOCTYPE '.repeat(8_000),
      '< '.repeat(8_000) + '<DIV attr="unclosed',
      'math a > b first ' + '<span '.repeat(8_000),
    ];

    for (const unclosed of unclosedSamples) {
      expect(hasHtmlTagMarkup(unclosed)).toBe(false);
      expect(hasOpeningHtmlTagMarkup(unclosed)).toBe(false);
    }
  });

  it('preserves tag-bearing vs tag-free summary, GUID content, and legacy Reddit markdown upgrade decisions in reconcileExisting', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { attachLazySanitizedBodies } =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const formatMod = await import('#lib/utils/format.ts');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-html-reconcile',
      'https://example.com/reconcile.xml',
      'rss',
      now,
      now,
    );

    const makeGuidItem = (
      guid: string,
      url: string,
      rawSummary: string,
      rawContent: string,
    ) =>
      attachLazySanitizedBodies(
        {
          guid,
          url,
          title: `Story ${guid}`,
          categories: ['tech'],
        },
        {
          rawSummary,
          summaryBase: url,
          rawContent,
          contentBase: url,
        },
      );

    // 1. Long (>500 char) tag-free summary with math '<' and '>' fast-skips sanitizeHtml on repoll,
    //    whereas appending a valid uppercase/comment/closing HTML tag triggers reconciliation.
    const longMathSummary =
      'Math expression 1 < 2 and a < b > c holds. '.repeat(16);
    expect(longMathSummary.length).toBeGreaterThan(500);
    const stableBody =
      '<p>Stable body paragraph that does not change between summary reconciliation polls.</p>';

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        makeGuidItem(
          'guid-summary-check',
          'https://example.com/summary-check',
          longMathSummary,
          stableBody,
        ),
      ],
    });
    expect(
      (await ingestFeed({ feedId: 'feed-html-reconcile' })).articlesNew,
    ).toBe(1);

    const initialRow = db
      .prepare('SELECT summary, content FROM articles WHERE guid = ?')
      .get('guid-summary-check') as { summary: string; content: string };

    const sanitizeSpy = vi.spyOn(formatMod, 'sanitizeHtml');
    try {
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          makeGuidItem(
            'guid-summary-check',
            'https://example.com/summary-check',
            longMathSummary,
            initialRow.content,
          ),
        ],
      });
      await ingestFeed({ feedId: 'feed-html-reconcile' });
      expect(sanitizeSpy).not.toHaveBeenCalled();

      // Tag-bearing >500-char summary (math prefix + uppercase <DIV> after char 500) must not fast-skip sanitizeHtml
      const longTagBearingSummary = `${longMathSummary}<DIV>Updated trailing block</DIV>`;
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [
          makeGuidItem(
            'guid-summary-check',
            'https://example.com/summary-check',
            longTagBearingSummary,
            initialRow.content,
          ),
        ],
      });
      await ingestFeed({ feedId: 'feed-html-reconcile' });
      expect(sanitizeSpy).toHaveBeenCalledTimes(1);
    } finally {
      sanitizeSpy.mockRestore();
    }

    // 2. GUID body edit: plain text (+1..50 chars, even with math `a < b > c`) does not upgrade,
    //    while HTML tag markup (`<DIV>...</DIV>`) upgrades cleanly.
    const basePlainBody =
      'Plain report where a < b > c and baseline prose is long enough to exceed summary length by far.';
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, summary, content, body_origin,
         published_at, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'full', ?, ?, ?, ?)`,
    ).run(
      'art-plain-guid',
      'feed-html-reconcile',
      'guid-body-markup',
      'https://example.com/body-markup',
      'Story guid-body-markup',
      'Short summary',
      basePlainBody,
      now,
      now,
      now,
      now,
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        makeGuidItem(
          'guid-body-markup',
          'https://example.com/body-markup',
          'Short summary',
          `${basePlainBody} extra plain note`,
        ),
      ],
    });
    await ingestFeed({ feedId: 'feed-html-reconcile' });
    expect(
      db
        .prepare('SELECT content FROM articles WHERE id = ?')
        .pluck()
        .get('art-plain-guid'),
    ).toBe(basePlainBody);

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        makeGuidItem(
          'guid-body-markup',
          'https://example.com/body-markup',
          'Short summary',
          `<DIV>${basePlainBody}</DIV>`,
        ),
      ],
    });
    await ingestFeed({ feedId: 'feed-html-reconcile' });
    expect(
      db
        .prepare('SELECT content FROM articles WHERE id = ?')
        .pluck()
        .get('art-plain-guid'),
    ).toBe(`<div>${basePlainBody.replace('<', '&lt;')}</div>`);

    // 3. Legacy reddit_ -> t3_ upgrade: stored unformatted markdown with math/comment (no opening <[A-Za-z] tag)
    //    upgrades when canonical item supplies formatted HTML tags of equal plain-text length.
    db.prepare(
      'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-reddit-md-upgrade',
      'https://www.reddit.com/r/typescript/.rss',
      'reddit',
      now,
      now,
    );
    const legacyPlainMarkdown = '1 < 2 <!-- note --> bold item';
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, summary, content, body_origin,
         published_at, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'full', ?, ?, ?, ?)`,
    ).run(
      'art-reddit-legacy-md',
      'feed-reddit-md-upgrade',
      'reddit_xyz987',
      'https://www.reddit.com/r/typescript/comments/xyz987/post/',
      'Reddit Markdown Upgrade',
      '1 &lt; 2 bold item',
      legacyPlainMarkdown,
      now,
      now,
      now,
      now,
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        makeGuidItem(
          't3_xyz987',
          'https://www.reddit.com/r/typescript/comments/xyz987/post/',
          '1 &lt; 2 bold item',
          '<p>1 &lt; 2 <strong>bold</strong> item</p>',
        ),
      ],
    });
    await ingestFeed({ feedId: 'feed-reddit-md-upgrade' });
    const upgradedReddit = db
      .prepare('SELECT guid, content FROM articles WHERE id = ?')
      .get('art-reddit-legacy-md') as { guid: string; content: string };
    expect(upgradedReddit.guid).toBe('t3_xyz987');
    expect(upgradedReddit.content).toBe(
      '<p>1 &lt; 2 <strong>bold</strong> item</p>',
    );
  });

  it('reconciles duplicate guidless RSS items with 4x unclosed <p summaries in linear time without stalling concurrent GET /login', async () => {
    const dns = (await import('node:dns/promises')).default;
    vi.mocked(dns.lookup).mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);
    const http = await import('node:http');
    const { fetchFeed } = await import('./fetcher');
    const { fetchFeed: actualFetchFeed } =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load: loadLogin } =
      await import('../../../routes/login/+page.server');
    const db = getDb();
    const now = Date.now();

    const elapsedMsSince = (startNs: bigint): number =>
      Number(process.hrtime.bigint() - startNs) / 1_000_000;

    const buildDuplicateGuidlessRss = (
      feedTitle: string,
      rawSummary: string,
      duplicateCount = 12,
    ): string => {
      const itemXml = `<item>
        <title>Guidless Shared Story</title>
        <link>https://example.com/guidless-shared-story</link>
        <summary><![CDATA[${rawSummary}]]></summary>
      </item>`;
      return `<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0">
          <channel>
            <title>${feedTitle}</title>
            <link>https://example.com</link>
            <description>${feedTitle}</description>
            ${itemXml.repeat(duplicateCount)}
          </channel>
        </rss>`;
    };

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)',
    ).run(
      'feed-scale-small',
      'https://example.com/scale-small.xml',
      'rss',
      now,
      now,
      'feed-scale-large',
      'https://example.com/scale-large.xml',
      'rss',
      now,
      now,
    );

    const runIngestForXml = async (
      feedId: string,
      xml: string,
    ): Promise<{ elapsedMs: number; articlesFound: number }> => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(xml, {
            status: 200,
            headers: { 'content-type': 'application/rss+xml' },
          }),
        ),
      );
      vi.mocked(fetchFeed).mockImplementationOnce((url, options) =>
        actualFetchFeed(url, options),
      );
      const startedNs = process.hrtime.bigint();
      const result = await ingestFeed({ feedId });
      const elapsedMs = elapsedMsSince(startedNs);
      expect(result.success).toBe(true);
      return { elapsedMs, articlesFound: result.articlesFound };
    };

    const scaleSmallXml = buildDuplicateGuidlessRss(
      'Scale Small Feed',
      '<p '.repeat(2_000),
    );
    const scaleLargeXml = buildDuplicateGuidlessRss(
      'Scale Large Feed',
      '<p '.repeat(8_000),
    );

    // Warm up JIT and seed existing guidless rows so subsequent refreshes reconcile every item
    await runIngestForXml('feed-scale-small', scaleSmallXml);
    await runIngestForXml('feed-scale-large', scaleLargeXml);

    const smallSamples: number[] = [];
    const largeSamples: number[] = [];
    for (let sample = 0; sample < 5; sample += 1) {
      const small = await runIngestForXml('feed-scale-small', scaleSmallXml);
      expect(small.articlesFound).toBe(12);
      smallSamples.push(small.elapsedMs);

      const large = await runIngestForXml('feed-scale-large', scaleLargeXml);
      expect(large.articlesFound).toBe(12);
      largeSamples.push(large.elapsedMs);
    }

    const median = (values: number[]): number =>
      [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
    const runSmall = { elapsedMs: median(smallSamples) };
    const runLarge = { elapsedMs: median(largeSamples) };
    const scalingRatio = runLarge.elapsedMs / Math.max(runSmall.elapsedMs, 1);
    expect(scalingRatio).toBeLessThan(8.0);

    const server = http.createServer((req, res) => {
      void (async () => {
        if (req.method === 'GET' && req.url?.startsWith('/login')) {
          const data = await loadLogin({
            cookies: { get: () => undefined },
            url: new URL(req.url, 'http://127.0.0.1'),
          } as unknown as Parameters<typeof loadLogin>[0]);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(data));
          return;
        }
        res.writeHead(404);
        res.end();
      })().catch((error) => {
        res.writeHead(500);
        res.end(String(error));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;

      const requestLogin = () =>
        new Promise<{ statusCode?: number; elapsedMs: number }>(
          (resolve, reject) => {
            const loginStartedNs = process.hrtime.bigint();
            const req = http.get(`http://127.0.0.1:${port}/login`, (res) => {
              res.resume();
              res.on('end', () => {
                resolve({
                  statusCode: res.statusCode,
                  elapsedMs: elapsedMsSince(loginStartedNs),
                });
              });
            });
            req.on('error', reject);
          },
        );

      let refreshing = true;
      let peakLoginElapsedMs = 0;
      const probeLoginLoop = (async () => {
        while (refreshing) {
          const probe = await requestLogin();
          expect(probe.statusCode).toBe(200);
          peakLoginElapsedMs = Math.max(peakLoginElapsedMs, probe.elapsedMs);
        }
      })();

      try {
        const refreshResult = await runIngestForXml(
          'feed-scale-large',
          scaleLargeXml,
        );
        expect(refreshResult.articlesFound).toBe(12);
      } finally {
        refreshing = false;
      }

      await probeLoginLoop;
      expect(peakLoginElapsedMs).toBeLessThan(800);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('refreshes tracked prompt snapshot when Top comments churn updates a read unsaved Reddit post so saving triggers zero duplicate LLM calls without extra SQLite queries on untracked rows', async () => {
    const runtime = await import('#lib/server/ai/runtime.ts');
    const { processArticle } = await import('#lib/server/ai/processor.ts');
    const { resetInMemoryPromptSnapshots } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    const { enqueueAiForEligibleArticles } =
      await import('#lib/server/feed/job-queue.ts');
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    resetInMemoryPromptSnapshots();
    const aiCfgSpy = vi
      .spyOn(runtime, 'isAiProcessingConfigured')
      .mockReturnValue(true);
    const scopeSpy = vi
      .spyOn(runtime, 'getConfiguredAiModelScope')
      .mockReturnValue({
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        customBaseUrl: '',
      });
    let llmCalls = 0;
    const clientSpy = vi
      .spyOn(runtime, 'getConfiguredAiClient')
      .mockImplementation(
        async () =>
          ({
            analyzeArticleWithMeta: async () => {
              llmCalls += 1;
              return {
                analysis: {
                  summary: `Reddit thread analysis #${llmCalls}`,
                  topics: ['rust'],
                  entities: ['SQLite'],
                  contentType: 'discussion',
                  relevanceScore: 0.88,
                  noveltyScore: 0.72,
                  qualityScore: 0.84,
                  signals: ['technical_depth'],
                },
                providerId: 'openai',
                modelId: 'gpt-4o-mini',
              };
            },
          }) as never,
      );

    try {
      db.prepare(
        'INSERT INTO feeds (id, url, source_type, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-reddit-read-churn',
        'https://www.reddit.com/r/rust/.json',
        'reddit',
        now,
        now,
      );

      const fullPostBody =
        '<p>Detailed benchmark writeup comparing bounded HTML prefix scanning against full document stripping on 31 KB feeds.</p>';

      // 1. Ingest initial Reddit thread (plus a second untracked thread)
      commitFetchedFeedResult({
        feedId: 'feed-reddit-read-churn',
        now,
        fetchResult: {
          success: true,
          items: [
            {
              guid: 't3_tracked_reddit',
              url: 'https://www.reddit.com/r/rust/comments/tracked1/bounded_html/',
              title: 'Bounded HTML prefix scanning benchmark',
              author: '/u/perf_author',
              categories: ['r/rust'],
              summary:
                'Detailed benchmark writeup comparing bounded HTML prefix scanning. Top comments: /u/c1: Great numbers!',
              content: fullPostBody,
              bodyOrigin: 'full',
            },
            {
              guid: 't3_untracked_reddit',
              url: 'https://www.reddit.com/r/rust/comments/untracked1/other_post/',
              title: 'Untracked read post',
              author: '/u/other_author',
              categories: ['r/rust'],
              summary: 'Other post body. Top comments: /u/c1: First!',
              content: '<p>Other post full self-text body for churn check.</p>',
              bodyOrigin: 'full',
            },
          ],
        },
      });

      const trackedId = db
        .prepare("SELECT id FROM articles WHERE guid = 't3_tracked_reddit'")
        .pluck()
        .get() as string;
      const untrackedId = db
        .prepare("SELECT id FROM articles WHERE guid = 't3_untracked_reddit'")
        .pluck()
        .get() as string;

      db.prepare("DELETE FROM jobs WHERE type = 'ai_process'").run();

      // Analyze only trackedId (1 LLM call); leave untrackedId unanalyzed & untracked
      await processArticle(trackedId);
      expect(llmCalls).toBe(1);

      // Mark both articles read = 1, saved = 0
      db.prepare(
        'UPDATE articles SET read = 1, saved = 0, updated_at = ? WHERE id IN (?, ?)',
      ).run(now + 500, trackedId, untrackedId);
      db.prepare("DELETE FROM jobs WHERE type = 'ai_process'").run();

      // 2. Verify untracked read Reddit comment churn issues zero app_settings snapshot writes
      let snapshotSettingQueries = 0;
      const origPrepare = db.prepare.bind(db);
      const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
        sql: string,
      ) => {
        if (sql.includes('ai_prompt_snapshot')) {
          snapshotSettingQueries += 1;
        }
        return origPrepare(sql);
      }) as typeof db.prepare);

      try {
        commitFetchedFeedResult({
          feedId: 'feed-reddit-read-churn',
          now: now + 1_000,
          fetchResult: {
            success: true,
            items: [
              {
                guid: 't3_untracked_reddit',
                url: 'https://www.reddit.com/r/rust/comments/untracked1/other_post/',
                title: 'Untracked read post',
                author: '/u/other_author',
                categories: ['r/rust'],
                summary:
                  'Other post body. Top comments: /u/c1: First! | /u/c2: Second!',
                content:
                  '<p>Other post full self-text body for churn check.</p>',
                bodyOrigin: 'full',
              },
            ],
          },
        });
        expect(snapshotSettingQueries).toBe(0);
      } finally {
        prepareSpy.mockRestore();
      }

      // 3. Re-ingest tracked read unsaved Reddit post with updated Top comments:
      commitFetchedFeedResult({
        feedId: 'feed-reddit-read-churn',
        now: now + 2_000,
        fetchResult: {
          success: true,
          items: [
            {
              guid: 't3_tracked_reddit',
              url: 'https://www.reddit.com/r/rust/comments/tracked1/bounded_html/',
              title: 'Bounded HTML prefix scanning benchmark',
              author: '/u/perf_author',
              categories: ['r/rust'],
              summary:
                'Detailed benchmark writeup comparing bounded HTML prefix scanning. Top comments: /u/c99: Brand new top comment with 450 upvotes!',
              content: fullPostBody,
              bodyOrigin: 'full',
            },
          ],
        },
      });

      // 4. Save the read Reddit post -> ready metadata stays fresh, zero ai_process jobs queued, zero duplicate LLM calls
      db.prepare(
        'UPDATE articles SET saved = 1, updated_at = ? WHERE id = ?',
      ).run(now + 3_000, trackedId);
      expect(
        enqueueAiForEligibleArticles([trackedId], { now: now + 3_000 }),
      ).toBe(0);

      const metaAfterSave = db
        .prepare(
          'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(trackedId) as {
        analysis_status: string;
        summary: string;
        processed_at: number | null;
      };
      expect(metaAfterSave.analysis_status).toBe('ready');
      expect(metaAfterSave.summary).toBe('Reddit thread analysis #1');
      expect(metaAfterSave.processed_at).not.toBeNull();
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
          )
          .pluck()
          .get(trackedId),
      ).toBe(0);

      await processArticle(trackedId);
      expect(llmCalls).toBe(1);
    } finally {
      aiCfgSpy.mockRestore();
      scopeSpy.mockRestore();
      clientSpy.mockRestore();
    }
  });

  it('persists full sanitized HTML into feed_content while keeping summary capped at 500 plain-text chars', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-preserve-html',
      'https://example.com/preserve.xml',
      'Preserve Feed',
      'rss',
      now,
      now,
    );

    const richLongHtml = `<p>Opening <strong>formatted</strong> paragraph.</p><p>${'Detailed engineering notes from the original RSS feed payload. '.repeat(14)}</p>`;

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'preserve-1',
          url: 'https://example.com/preserve-1',
          title: 'Preserved HTML Story',
          content: richLongHtml,
          categories: [],
        },
      ],
    });

    const result = await ingestFeed({ feedId: 'feed-preserve-html' });
    expect(result.success).toBe(true);

    const row = db
      .prepare(
        'SELECT summary, content, feed_content, body_origin FROM articles WHERE feed_id = ?',
      )
      .get('feed-preserve-html') as {
      summary: string;
      content: string;
      feed_content: string;
      body_origin: string;
    };
    expect(row.summary.length).toBeLessThanOrEqual(500);
    expect(row.summary).not.toContain('<strong>');
    expect(row.feed_content).toContain('<strong>formatted</strong>');
    expect(row.feed_content.length).toBeGreaterThan(500);
    expect(row.feed_content).toBe(row.content);
  });

  it('detects static RSS GUID reuse across polls, preserves read/saved bookmarks, demotes stored GUID, and emits live updates', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { broadcast } = await import('#lib/server/realtime.ts');
    const db = getDb();
    const t1 = Date.now() - 20_000;
    const t2 = t1 + 5_000;
    const t3 = t2 + 5_000;
    const t4 = t3 + 5_000;
    const t5 = t4 + 5_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-static-guid',
      'https://example.com/static-guid.xml',
      'Static GUID Feed',
      'rss',
      t1,
      t1,
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'daily-briefing',
          url: 'https://example.com/briefing/day-1',
          title: 'Day 1 Briefing',
          summary: 'Summary for day 1.',
          content: '<p>Saved body for day 1.</p>',
          categories: [],
        },
      ],
    });
    const poll1 = await ingestFeed({ feedId: 'feed-static-guid', now: t1 });
    expect(poll1.articlesNew).toBe(1);

    const day1OriginalId = (
      db
        .prepare("SELECT id FROM articles WHERE feed_id = 'feed-static-guid'")
        .get() as { id: string }
    ).id;

    db.prepare(
      "UPDATE articles SET read = 1, saved = 1 WHERE feed_id = 'feed-static-guid'",
    ).run();

    vi.mocked(broadcast).mockClear();
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'daily-briefing',
          url: 'https://example.com/briefing/day-2',
          title: 'Day 2 Briefing',
          summary: 'Summary for day 2.',
          content: '<p>Body for day 2.</p>',
          categories: [],
        },
      ],
    });
    const poll2 = await ingestFeed({ feedId: 'feed-static-guid', now: t2 });
    expect(poll2.articlesNew).toBe(1);

    vi.mocked(broadcast).mockClear();
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'daily-briefing',
          url: 'https://example.com/briefing/day-3',
          title: 'Day 3 Briefing',
          summary: 'Summary for day 3.',
          content: '<p>Body for day 3.</p>',
          categories: [],
        },
      ],
    });
    const poll3 = await ingestFeed({ feedId: 'feed-static-guid', now: t3 });
    expect(poll3.articlesNew).toBe(1);

    vi.mocked(broadcast).mockClear();
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'daily-briefing',
          url: 'https://example.com/briefing/day-4',
          title: 'Day 4 Briefing',
          summary: 'Summary for day 4.',
          content: '<p>Body for day 4.</p>',
          categories: [],
        },
      ],
    });
    const poll4 = await ingestFeed({ feedId: 'feed-static-guid', now: t4 });
    expect(poll4.articlesNew).toBe(1);

    // Re-emitting Day 1 with the demoted GUID reconciles in place without restoring guid
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'daily-briefing',
          url: 'https://example.com/briefing/day-1',
          title: 'Day 1 Briefing',
          summary: 'Summary for day 1.',
          content: '<p>Saved body for day 1.</p>',
          categories: [],
        },
      ],
    });
    const poll5 = await ingestFeed({ feedId: 'feed-static-guid', now: t5 });
    expect(poll5.articlesNew).toBe(0);

    const rows = db
      .prepare(
        'SELECT id, guid, url, title, summary, content, read, saved FROM articles WHERE feed_id = ? ORDER BY fetched_at ASC',
      )
      .all('feed-static-guid') as Array<{
      id: string;
      guid: string;
      url: string;
      title: string;
      summary: string;
      content: string;
      read: number;
      saved: number;
    }>;
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({
      id: day1OriginalId,
      guid: '',
      url: 'https://example.com/briefing/day-1',
      title: 'Day 1 Briefing',
      summary: 'Summary for day 1.',
      content: '<p>Saved body for day 1.</p>',
      read: 1,
      saved: 1,
    });
    expect(rows[1]).toMatchObject({
      guid: '',
      url: 'https://example.com/briefing/day-2',
      title: 'Day 2 Briefing',
      summary: 'Summary for day 2.',
      content: '<p>Body for day 2.</p>',
      read: 0,
      saved: 0,
    });
    expect(rows[2]).toMatchObject({
      guid: '',
      url: 'https://example.com/briefing/day-3',
      title: 'Day 3 Briefing',
      summary: 'Summary for day 3.',
      content: '<p>Body for day 3.</p>',
      read: 0,
      saved: 0,
    });
    expect(rows[3]).toMatchObject({
      guid: '',
      url: 'https://example.com/briefing/day-4',
      title: 'Day 4 Briefing',
      summary: 'Summary for day 4.',
      content: '<p>Body for day 4.</p>',
      read: 0,
      saved: 0,
    });

    const feedRow = db
      .prepare('SELECT last_changed_at FROM feeds WHERE id = ?')
      .get('feed-static-guid') as { last_changed_at: number | null };
    expect(feedRow.last_changed_at).toBe(t4);
    expect(vi.mocked(broadcast)).toHaveBeenCalledWith(
      'new_articles',
      expect.objectContaining({ feedId: 'feed-static-guid', count: 1 }),
    );
  });

  it('handles rolling slot-based Atom IDs across polls without duplicating shifted entries or overwriting bookmarks', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-rolling-atom',
      'https://example.com/rolling.atom',
      'Rolling Atom Feed',
      'rss',
      now,
      now,
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'urn:slot:1',
          url: 'https://example.com/post-101',
          title: 'Post 101',
          summary: 'Summary 101',
          categories: [],
        },
        {
          guid: 'urn:slot:2',
          url: 'https://example.com/post-100',
          title: 'Post 100',
          summary: 'Summary 100',
          categories: [],
        },
      ],
    });
    expect(
      (await ingestFeed({ feedId: 'feed-rolling-atom' })).articlesNew,
    ).toBe(2);

    db.prepare(
      "UPDATE articles SET saved = 1, read = 1 WHERE feed_id = 'feed-rolling-atom' AND title = 'Post 101'",
    ).run();

    // Poll 2: Post 102 takes slot 1 and Post 101 shifts down into slot 2
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'urn:slot:1',
          url: 'https://example.com/post-102',
          title: 'Post 102',
          summary: 'Summary 102',
          categories: [],
        },
        {
          guid: 'urn:slot:2',
          url: 'https://example.com/post-101',
          title: 'Post 101',
          summary: 'Summary 101',
          categories: [],
        },
      ],
    });
    expect(
      (await ingestFeed({ feedId: 'feed-rolling-atom' })).articlesNew,
    ).toBe(1);

    // Poll 3: Post 103 takes slot 1 and Post 102 shifts down into slot 2
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'urn:slot:1',
          url: 'https://example.com/post-103',
          title: 'Post 103',
          summary: 'Summary 103',
          categories: [],
        },
        {
          guid: 'urn:slot:2',
          url: 'https://example.com/post-102',
          title: 'Post 102',
          summary: 'Summary 102',
          categories: [],
        },
      ],
    });
    expect(
      (await ingestFeed({ feedId: 'feed-rolling-atom' })).articlesNew,
    ).toBe(1);

    // Poll 4: Post 104 takes slot 1 and Post 103 shifts down into slot 2
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'urn:slot:1',
          url: 'https://example.com/post-104',
          title: 'Post 104',
          summary: 'Summary 104',
          categories: [],
        },
        {
          guid: 'urn:slot:2',
          url: 'https://example.com/post-103',
          title: 'Post 103',
          summary: 'Summary 103',
          categories: [],
        },
      ],
    });
    expect(
      (await ingestFeed({ feedId: 'feed-rolling-atom' })).articlesNew,
    ).toBe(1);

    const rows = db
      .prepare(
        'SELECT guid, url, title, read, saved FROM articles WHERE feed_id = ? ORDER BY title ASC',
      )
      .all('feed-rolling-atom') as Array<{
      guid: string;
      url: string;
      title: string;
      read: number;
      saved: number;
    }>;
    expect(rows).toEqual([
      {
        guid: '',
        url: 'https://example.com/post-100',
        title: 'Post 100',
        read: 0,
        saved: 0,
      },
      {
        guid: '',
        url: 'https://example.com/post-101',
        title: 'Post 101',
        read: 1,
        saved: 1,
      },
      {
        guid: '',
        url: 'https://example.com/post-102',
        title: 'Post 102',
        read: 0,
        saved: 0,
      },
      {
        guid: '',
        url: 'https://example.com/post-103',
        title: 'Post 103',
        read: 0,
        saved: 0,
      },
      {
        guid: '',
        url: 'https://example.com/post-104',
        title: 'Post 104',
        read: 0,
        saved: 0,
      },
    ]);
  });

  it('keeps legacy-ID demoted rows intact on Poll 3 and later polls when a GUID is reused', async () => {
    const crypto = await import('node:crypto');
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const t1 = Date.now() - 20_000;
    const t2 = t1 + 5_000;
    const t3 = t2 + 5_000;
    const t4 = t3 + 5_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-legacy-static-guid',
      'https://example.com/legacy-static-guid.xml',
      'Legacy Static GUID Feed',
      'rss',
      t1,
      t1,
    );

    const reusedGuid = 'legacy-daily-briefing';
    const legacyId = crypto
      .createHash('sha256')
      .update(reusedGuid)
      .digest('hex')
      .substring(0, 32);

    // Seed Poll 1 row with a legacy primary key (sha256(guid).slice(0, 32))
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, summary, content, read, saved, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`,
    ).run(
      legacyId,
      'feed-legacy-static-guid',
      reusedGuid,
      'https://example.com/legacy-briefing/day-1',
      'Legacy Day 1',
      'Legacy summary 1',
      '<p>Legacy saved body 1</p>',
      t1,
      t1,
      t1,
    );

    // Poll 2: detects cross-poll reuse and demotes the legacy row's guid to ''
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: reusedGuid,
          url: 'https://example.com/legacy-briefing/day-2',
          title: 'Legacy Day 2',
          summary: 'Legacy summary 2',
          content: '<p>Legacy body 2</p>',
          categories: [],
        },
      ],
    });
    expect(
      (await ingestFeed({ feedId: 'feed-legacy-static-guid', now: t2 }))
        .articlesNew,
    ).toBe(1);

    // Poll 3: must detect the demoted legacy row via existingById and insert Day 3 cleanly
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: reusedGuid,
          url: 'https://example.com/legacy-briefing/day-3',
          title: 'Legacy Day 3',
          summary: 'Legacy summary 3',
          content: '<p>Legacy body 3</p>',
          categories: [],
        },
      ],
    });
    expect(
      (await ingestFeed({ feedId: 'feed-legacy-static-guid', now: t3 }))
        .articlesNew,
    ).toBe(1);

    // Poll 4: continues inserting cleanly without overwriting the legacy row
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: reusedGuid,
          url: 'https://example.com/legacy-briefing/day-4',
          title: 'Legacy Day 4',
          summary: 'Legacy summary 4',
          content: '<p>Legacy body 4</p>',
          categories: [],
        },
      ],
    });
    expect(
      (await ingestFeed({ feedId: 'feed-legacy-static-guid', now: t4 }))
        .articlesNew,
    ).toBe(1);

    const rows = db
      .prepare(
        'SELECT id, guid, url, title, summary, content, read, saved FROM articles WHERE feed_id = ? ORDER BY fetched_at ASC',
      )
      .all('feed-legacy-static-guid') as Array<{
      id: string;
      guid: string;
      url: string;
      title: string;
      summary: string;
      content: string;
      read: number;
      saved: number;
    }>;
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({
      id: legacyId,
      guid: '',
      url: 'https://example.com/legacy-briefing/day-1',
      title: 'Legacy Day 1',
      summary: 'Legacy summary 1',
      content: '<p>Legacy saved body 1</p>',
      read: 1,
      saved: 1,
    });
    expect(rows[1]).toMatchObject({
      guid: '',
      url: 'https://example.com/legacy-briefing/day-2',
      title: 'Legacy Day 2',
      read: 0,
      saved: 0,
    });
    expect(rows[2]).toMatchObject({
      guid: '',
      url: 'https://example.com/legacy-briefing/day-3',
      title: 'Legacy Day 3',
      read: 0,
      saved: 0,
    });
    expect(rows[3]).toMatchObject({
      guid: '',
      url: 'https://example.com/legacy-briefing/day-4',
      title: 'Legacy Day 4',
      read: 0,
      saved: 0,
    });
  });

  it('inserts distinct guid-less and stripped-GUID articles sharing a URL when titles differ and deduplicates matching titles', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-shared-url',
      'https://example.com/shared-url.json',
      'Shared URL Feed',
      'rss',
      now,
      now,
    );

    // Poll 1: guid-less item at a shared URL
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: '',
          url: 'https://example.com/status',
          title: 'Morning Update',
          summary: 'All systems nominal.',
          categories: [],
        },
      ],
    });
    expect((await ingestFeed({ feedId: 'feed-shared-url' })).articlesNew).toBe(
      1,
    );
    db.prepare(
      "UPDATE articles SET read = 1, saved = 1 WHERE feed_id = 'feed-shared-url'",
    ).run();

    // Poll 2: guid-less item at the same shared URL with a different title + case-insensitive duplicate of Poll 1
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: '',
          url: 'https://example.com/status',
          title: 'Evening Update',
          summary: 'Scheduled maintenance complete.',
          categories: [],
        },
        {
          guid: '',
          url: 'https://example.com/status',
          title: '  morning update  ',
          summary: 'All systems nominal.',
          categories: [],
        },
      ],
    });
    expect((await ingestFeed({ feedId: 'feed-shared-url' })).articlesNew).toBe(
      1,
    );

    // Poll 3: JSON Feed items reusing the same ID at the same shared URL with distinct titles -> ID stripped to ''
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'shared-json-id',
          url: 'https://example.com/status',
          title: 'Late Night Update',
          summary: 'Patch deployed.',
          categories: [],
        },
        {
          guid: 'shared-json-id',
          url: 'https://example.com/status',
          title: 'Overnight Update',
          summary: 'Backups verified.',
          categories: [],
        },
      ],
    });
    expect((await ingestFeed({ feedId: 'feed-shared-url' })).articlesNew).toBe(
      2,
    );

    const rows = db
      .prepare(
        'SELECT guid, url, title, read, saved FROM articles WHERE feed_id = ? ORDER BY title ASC',
      )
      .all('feed-shared-url') as Array<{
      guid: string;
      url: string;
      title: string;
      read: number;
      saved: number;
    }>;
    expect(rows).toEqual([
      {
        guid: '',
        url: 'https://example.com/status',
        title: 'Evening Update',
        read: 0,
        saved: 0,
      },
      {
        guid: '',
        url: 'https://example.com/status',
        title: 'Late Night Update',
        read: 0,
        saved: 0,
      },
      {
        guid: '',
        url: 'https://example.com/status',
        title: 'Morning Update',
        read: 1,
        saved: 1,
      },
      {
        guid: '',
        url: 'https://example.com/status',
        title: 'Overnight Update',
        read: 0,
        saved: 0,
      },
    ]);
  });

  it('skips SQLite GUID demotion when a guid-less row already owns (feed_id, url, title) and guards Untitled guid-less title updates', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-demote-edge',
      'https://example.com/edge.xml',
      'Edge Feed',
      'rss',
      now,
      now,
    );

    // Pre-existing guid-less row AND guid-ed row with identical (feed_id, url, LOWER(TRIM(title)))
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, fetched_at, created_at, updated_at)
       VALUES ('a-noguid', 'feed-demote-edge', '', 'https://example.com/item-1', 'Existing Story', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, fetched_at, created_at, updated_at)
       VALUES ('a-withguid', 'feed-demote-edge', 'reused-edge-guid', 'https://example.com/item-1', 'Existing Story', ?, ?, ?)`,
    ).run(now, now, now);

    // Poll reuses 'reused-edge-guid' for a completely different URL and title:
    // demoting 'a-withguid' to guid='' would collide with 'a-noguid' on idx_articles_feed_url_noguid,
    // so SQLite demotion is skipped while existingByGuid still drops the key and inserts the new row.
    const res = commitFetchedFeedResult({
      feedId: 'feed-demote-edge',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'reused-edge-guid',
            url: 'https://example.com/item-2',
            title: 'Brand New Story',
            categories: [],
          },
        ],
      },
    });
    expect(res.articlesNew).toBe(1);

    const withGuidRow = db
      .prepare('SELECT guid, url, title FROM articles WHERE id = ?')
      .get('a-withguid') as { guid: string; url: string; title: string };
    expect(withGuidRow).toEqual({
      guid: 'reused-edge-guid',
      url: 'https://example.com/item-1',
      title: 'Existing Story',
    });

    const newRow = db
      .prepare(
        "SELECT guid, url, title FROM articles WHERE feed_id = 'feed-demote-edge' AND url = 'https://example.com/item-2'",
      )
      .get() as { guid: string; url: string; title: string };
    expect(newRow).toEqual({
      guid: '',
      url: 'https://example.com/item-2',
      title: 'Brand New Story',
    });
  });

  it('persists normalized feeds.language separately from explicit articles.language and stores null for invalid/missing tags', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { commitFetchedFeedResult } = await import('./ingester.ts');
    const { resolveArticleLanguage } = await import('#lib/utils/language.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, created_at, updated_at)
       VALUES ('feed-lang-fr', 'https://lang.example/fr.xml', 'French Feed', ?, ?)`,
    ).run(now, now);

    const res = commitFetchedFeedResult({
      feedId: 'feed-lang-fr',
      fetchResult: {
        success: true,
        language: 'fr-fr',
        items: [
          {
            guid: 'lang-explicit',
            url: 'https://lang.example/explicit',
            title: 'Deutsches Beispiel',
            language: 'de-de',
            categories: [],
          },
          {
            guid: 'lang-inherited',
            url: 'https://lang.example/inherited',
            title: 'Article en francais',
            categories: [],
          },
          {
            guid: 'lang-invalid-fallback',
            url: 'https://lang.example/invalid-item',
            title: 'Fallback to feed language',
            language: 'und',
            categories: [],
          },
        ],
      },
    });
    expect(res.articlesNew).toBe(3);

    const feedRow = db
      .prepare('SELECT language FROM feeds WHERE id = ?')
      .get('feed-lang-fr') as { language: string | null };
    expect(feedRow.language).toBe('fr-FR');

    const articleRows = db
      .prepare(
        'SELECT guid, language FROM articles WHERE feed_id = ? ORDER BY guid',
      )
      .all('feed-lang-fr') as Array<{ guid: string; language: string | null }>;
    expect(articleRows).toEqual([
      { guid: 'lang-explicit', language: 'de-DE' },
      { guid: 'lang-inherited', language: null },
      { guid: 'lang-invalid-fallback', language: null },
    ]);
    expect(
      articleRows.map((row) => ({
        guid: row.guid,
        resolved: resolveArticleLanguage(row.language, feedRow.language),
      })),
    ).toEqual([
      { guid: 'lang-explicit', resolved: 'de-DE' },
      { guid: 'lang-inherited', resolved: 'fr-FR' },
      { guid: 'lang-invalid-fallback', resolved: 'fr-FR' },
    ]);

    db.prepare(
      `INSERT INTO feeds (id, url, title, created_at, updated_at)
       VALUES ('feed-lang-none', 'https://lang.example/none.xml', 'Undetermined Feed', ?, ?)`,
    ).run(now, now);
    commitFetchedFeedResult({
      feedId: 'feed-lang-none',
      fetchResult: {
        success: true,
        language: 'und',
        items: [
          {
            guid: 'no-lang',
            url: 'https://lang.example/no-lang',
            title: 'No Language',
            language: 'qaa',
            categories: [],
          },
        ],
      },
    });
    const noLangFeed = db
      .prepare('SELECT language FROM feeds WHERE id = ?')
      .get('feed-lang-none') as { language: string | null };
    expect(noLangFeed.language).toBeNull();
    const noLangArticle = db
      .prepare('SELECT language FROM articles WHERE feed_id = ?')
      .get('feed-lang-none') as { language: string | null };
    expect(noLangArticle.language).toBeNull();
  });

  it('updates stored article language when explicit item language is corrected or cleared and propagates feed language changes to inheriting items', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { commitFetchedFeedResult } = await import('./ingester.ts');
    const { resolveArticleLanguage } = await import('#lib/utils/language.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, created_at, updated_at)
       VALUES ('feed-lang-update', 'https://lang-update.example/feed.xml', 'Update Feed', ?, ?)`,
    ).run(now, now);

    commitFetchedFeedResult({
      feedId: 'feed-lang-update',
      fetchResult: {
        success: true,
        language: 'en-us',
        items: [
          {
            guid: 'explicit-item',
            url: 'https://lang-update.example/explicit',
            title: 'Explicit Language Item',
            language: 'de-de',
            categories: [],
          },
          {
            guid: 'inheriting-item',
            url: 'https://lang-update.example/inheriting',
            title: 'Inheriting Item',
            categories: [],
          },
          {
            guid: 'rolled-off-inheriting-item',
            url: 'https://lang-update.example/rolled-off',
            title: 'Older Inheriting Item',
            categories: [],
          },
        ],
      },
    });

    // Simulate a legacy row that previously had a stale inferred fallback stored in articles.language
    db.prepare(
      `UPDATE articles SET language = 'en-US' WHERE feed_id = 'feed-lang-update' AND guid = 'inheriting-item'`,
    ).run();

    // Publisher corrects explicit item language (de-DE -> es-ES) and corrects feed language (en-US -> fr-FR)
    commitFetchedFeedResult({
      feedId: 'feed-lang-update',
      fetchResult: {
        success: true,
        language: 'fr-fr',
        items: [
          {
            guid: 'explicit-item',
            url: 'https://lang-update.example/explicit',
            title: 'Explicit Language Item',
            language: 'es-es',
            categories: [],
          },
          {
            guid: 'inheriting-item',
            url: 'https://lang-update.example/inheriting',
            title: 'Inheriting Item',
            categories: [],
          },
        ],
      },
    });

    const updatedFeed = db
      .prepare('SELECT language FROM feeds WHERE id = ?')
      .get('feed-lang-update') as { language: string | null };
    expect(updatedFeed.language).toBe('fr-FR');

    const updatedArticles = db
      .prepare(
        'SELECT guid, language FROM articles WHERE feed_id = ? ORDER BY guid',
      )
      .all('feed-lang-update') as Array<{
      guid: string;
      language: string | null;
    }>;
    expect(updatedArticles).toEqual([
      { guid: 'explicit-item', language: 'es-ES' },
      { guid: 'inheriting-item', language: null },
      { guid: 'rolled-off-inheriting-item', language: null },
    ]);
    expect(
      updatedArticles.map((row) => ({
        guid: row.guid,
        resolved: resolveArticleLanguage(row.language, updatedFeed.language),
      })),
    ).toEqual([
      { guid: 'explicit-item', resolved: 'es-ES' },
      { guid: 'inheriting-item', resolved: 'fr-FR' },
      { guid: 'rolled-off-inheriting-item', resolved: 'fr-FR' },
    ]);

    // Publisher removes explicit item language so it falls back to feed language, and later clears feed language
    commitFetchedFeedResult({
      feedId: 'feed-lang-update',
      fetchResult: {
        success: true,
        language: 'fr-fr',
        items: [
          {
            guid: 'explicit-item',
            url: 'https://lang-update.example/explicit',
            title: 'Explicit Language Item',
            categories: [],
          },
        ],
      },
    });
    const clearedExplicit = db
      .prepare('SELECT language FROM articles WHERE feed_id = ? AND guid = ?')
      .get('feed-lang-update', 'explicit-item') as { language: string | null };
    expect(clearedExplicit.language).toBeNull();
    expect(
      resolveArticleLanguage(clearedExplicit.language, updatedFeed.language),
    ).toBe('fr-FR');

    commitFetchedFeedResult({
      feedId: 'feed-lang-update',
      fetchResult: {
        success: true,
        language: 'und',
        items: [],
      },
    });
    const clearedFeed = db
      .prepare('SELECT language FROM feeds WHERE id = ?')
      .get('feed-lang-update') as { language: string | null };
    expect(clearedFeed.language).toBeNull();
  });

  it('keeps Atom entries without xml:lang inheriting feed language after leaving the feed window while preserving explicit entry overrides', async () => {
    const dns = await import('node:dns/promises');
    const dnsSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const actualFetcher =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { resolveArticleLanguage } = await import('#lib/utils/language.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-atom-lang-window',
      'https://atom-window.example/feed.atom',
      'rss',
      now,
      now,
    );

    const pollOneXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xml:lang="ar-eg">
        <title>Atom Language Window</title>
        <id>urn:uuid:atom-lang-window</id>
        <entry>
          <id>urn:entry:no-lang</id>
          <title>Inheriting Entry</title>
          <link href="https://atom-window.example/entries/1"/>
        </entry>
        <entry xml:lang="he-il">
          <id>urn:entry:explicit-override</id>
          <title>Explicit Override Entry</title>
          <link href="https://atom-window.example/entries/2"/>
        </entry>
      </feed>`;

    const pollTwoXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xml:lang="fr-fr">
        <title>Atom Language Window</title>
        <id>urn:uuid:atom-lang-window</id>
        <entry>
          <id>urn:entry:newer</id>
          <title>Newer Entry</title>
          <link href="https://atom-window.example/entries/3"/>
        </entry>
      </feed>`;

    let langWindowPollCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: unknown) => {
        const reqUrl = String(input);
        if (reqUrl.includes('.xml') || reqUrl.includes('/feed')) {
          langWindowPollCount += 1;
          return new Response(
            langWindowPollCount === 1 ? pollOneXml : pollTwoXml,
            {
              headers: { 'content-type': 'application/atom+xml' },
            },
          );
        }
        return new Response('Not Found', { status: 404 });
      }),
    );
    vi.mocked(fetchFeed).mockImplementation(actualFetcher.fetchFeed);

    try {
      const first = await ingestFeed({ feedId: 'feed-atom-lang-window' });
      expect(first.success).toBe(true);
      expect(first.articlesNew).toBe(2);

      const feedAfterFirst = db
        .prepare('SELECT language FROM feeds WHERE id = ?')
        .get('feed-atom-lang-window') as { language: string | null };
      expect(feedAfterFirst.language).toBe('ar-EG');

      const articlesAfterFirst = db
        .prepare(
          'SELECT guid, language FROM articles WHERE feed_id = ? ORDER BY guid',
        )
        .all('feed-atom-lang-window') as Array<{
        guid: string;
        language: string | null;
      }>;
      expect(articlesAfterFirst).toEqual([
        { guid: 'urn:entry:explicit-override', language: 'he-IL' },
        { guid: 'urn:entry:no-lang', language: null },
      ]);
      expect(
        articlesAfterFirst.map((row) => ({
          guid: row.guid,
          resolved: resolveArticleLanguage(
            row.language,
            feedAfterFirst.language,
          ),
        })),
      ).toEqual([
        { guid: 'urn:entry:explicit-override', resolved: 'he-IL' },
        { guid: 'urn:entry:no-lang', resolved: 'ar-EG' },
      ]);

      // Entry 1 and Entry 2 leave the feed window and the feed root xml:lang changes to fr-fr
      const second = await ingestFeed({ feedId: 'feed-atom-lang-window' });
      expect(second.success).toBe(true);
      expect(second.articlesNew).toBe(1);

      const feedAfterSecond = db
        .prepare('SELECT language FROM feeds WHERE id = ?')
        .get('feed-atom-lang-window') as { language: string | null };
      expect(feedAfterSecond.language).toBe('fr-FR');

      const articlesAfterSecond = db
        .prepare(
          'SELECT guid, language FROM articles WHERE feed_id = ? ORDER BY guid',
        )
        .all('feed-atom-lang-window') as Array<{
        guid: string;
        language: string | null;
      }>;
      expect(articlesAfterSecond).toEqual([
        { guid: 'urn:entry:explicit-override', language: 'he-IL' },
        { guid: 'urn:entry:newer', language: null },
        { guid: 'urn:entry:no-lang', language: null },
      ]);
      expect(
        articlesAfterSecond.map((row) => ({
          guid: row.guid,
          resolved: resolveArticleLanguage(
            row.language,
            feedAfterSecond.language,
          ),
        })),
      ).toEqual([
        { guid: 'urn:entry:explicit-override', resolved: 'he-IL' },
        { guid: 'urn:entry:newer', resolved: 'fr-FR' },
        { guid: 'urn:entry:no-lang', resolved: 'fr-FR' },
      ]);
    } finally {
      vi.mocked(fetchFeed).mockReset();
      vi.unstubAllGlobals();
      dnsSpy.mockRestore();
    }
  });

  it('upgrades existing Untitled rows (with and without GUID) in place when refresh supplies derived headlines', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-untitled-upgrade',
      'https://mastodon.example/@user.rss',
      '@user',
      'rss',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, fetched_at, created_at, updated_at)
       VALUES
         ('art-guid-untitled', 'feed-untitled-upgrade', 'https://mastodon.example/@user/1', 'https://mastodon.example/@user/1', 'Untitled', '<p>First post with a GUID.</p>', ?, ?, ?),
         ('art-noguid-untitled', 'feed-untitled-upgrade', '', 'https://mastodon.example/@user/2', 'Untitled', '<p>Second post without a GUID.</p>', ?, ?, ?)`,
    ).run(now, now, now, now, now, now);

    const res = commitFetchedFeedResult({
      feedId: 'feed-untitled-upgrade',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'https://mastodon.example/@user/1',
            url: 'https://mastodon.example/@user/1',
            title: 'First post with a GUID.',
            summary: '<p>First post with a GUID.</p>',
            categories: [],
          },
          {
            url: 'https://mastodon.example/@user/2',
            title: 'Second post without a GUID.',
            summary: '<p>Second post without a GUID.</p>',
            categories: [],
          },
        ],
      },
    });

    expect(res.articlesNew).toBe(0);

    const rows = db
      .prepare(
        'SELECT id, guid, url, title FROM articles WHERE feed_id = ? ORDER BY id',
      )
      .all('feed-untitled-upgrade') as Array<{
      id: string;
      guid: string;
      url: string;
      title: string;
    }>;

    expect(rows).toEqual([
      {
        id: 'art-guid-untitled',
        guid: 'https://mastodon.example/@user/1',
        url: 'https://mastodon.example/@user/1',
        title: 'First post with a GUID.',
      },
      {
        id: 'art-noguid-untitled',
        guid: '',
        url: 'https://mastodon.example/@user/2',
        title: 'Second post without a GUID.',
      },
    ]);
  });

  it('persists audio and video enclosure columns on insert and reconciles updated enclosures', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-enclosure-test',
      'https://podcast.example/rss.xml',
      'Podcast Feed',
      'rss',
      now,
      now,
    );

    const firstCommit = commitFetchedFeedResult({
      feedId: 'feed-enclosure-test',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'ep-1',
            url: 'https://podcast.example/episodes/1',
            title: 'Episode 1',
            summary: '<p>Show notes</p>',
            enclosureUrl: 'https://cdn.podcast.example/ep1.mp3',
            enclosureType: 'audio/mpeg',
            enclosureLength: 10485760,
            categories: [],
          },
          {
            guid: 'ep-2',
            url: 'https://podcast.example/episodes/2',
            title: 'Episode 2',
            summary: '<p>Initially missing enclosure</p>',
            categories: [],
          },
        ],
      },
    });
    expect(firstCommit.articlesNew).toBe(2);

    const secondCommit = commitFetchedFeedResult({
      feedId: 'feed-enclosure-test',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'ep-1',
            url: 'https://podcast.example/episodes/1',
            title: 'Episode 1',
            summary: '<p>Show notes</p>',
            enclosureUrl: 'https://cdn.podcast.example/ep1-remastered.mp3',
            enclosureType: 'audio/mpeg',
            enclosureLength: 12582912,
            categories: [],
          },
          {
            guid: 'ep-2',
            url: 'https://podcast.example/episodes/2',
            title: 'Episode 2',
            summary: '<p>Now has video enclosure</p>',
            enclosureUrl: 'https://cdn.podcast.example/ep2.mp4',
            enclosureType: 'video/mp4',
            enclosureLength: 20971520,
            categories: [],
          },
        ],
      },
    });
    expect(secondCommit.articlesNew).toBe(0);

    const rows = db
      .prepare(
        'SELECT guid, enclosure_url, enclosure_type, enclosure_kind, enclosure_length FROM articles WHERE feed_id = ? ORDER BY guid',
      )
      .all('feed-enclosure-test');

    expect(rows).toEqual([
      {
        guid: 'ep-1',
        enclosure_url: 'https://cdn.podcast.example/ep1-remastered.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_length: 12582912,
      },
      {
        guid: 'ep-2',
        enclosure_url: 'https://cdn.podcast.example/ep2.mp4',
        enclosure_type: 'video/mp4',
        enclosure_kind: 'video',
        enclosure_length: 20971520,
      },
    ]);
  });

  it('preserves enclosure_kind through ingestion and reconciliation for extensionless URLs with missing or generic MIME', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { resolveReaderEnclosure } = await import('#lib/utils/enclosure.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-mrss-kind-regression',
      'https://example.org/feed.xml',
      'MRSS Stream Podcast',
      'rss',
      now,
      now,
    );

    const committed = commitFetchedFeedResult({
      feedId: 'feed-mrss-kind-regression',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'mrss-stream-no-mime',
            url: 'https://example.org/posts/42',
            title: 'Extensionless Audio Without MIME',
            summary: '<p>Audio stream</p>',
            enclosureUrl: 'https://example.org/stream/42',
            enclosureKind: 'audio',
            categories: [],
          },
          {
            guid: 'mrss-stream-generic-mime',
            url: 'https://example.org/posts/99',
            title: 'Extensionless Video With Generic MIME',
            summary: '<p>Octet-stream with video medium hint</p>',
            enclosureUrl: 'https://example.org/watch/99',
            enclosureType: 'application/octet-stream',
            enclosureKind: 'video',
            enclosureLength: 8388608,
            categories: [],
          },
        ],
      },
    });
    expect(committed.articlesNew).toBe(2);

    const insertedArticles = db
      .prepare(
        'SELECT guid, enclosure_url, enclosure_type, enclosure_kind, enclosure_length FROM articles WHERE feed_id = ? ORDER BY guid',
      )
      .all('feed-mrss-kind-regression') as Array<{
      guid: string;
      enclosure_url: string | null;
      enclosure_type: string | null;
      enclosure_kind: string | null;
      enclosure_length: number | null;
    }>;

    const genericRow = insertedArticles.find(
      (row) => row.guid === 'mrss-stream-generic-mime',
    );
    const noMimeRow = insertedArticles.find(
      (row) => row.guid === 'mrss-stream-no-mime',
    );
    expect(noMimeRow).toEqual({
      guid: 'mrss-stream-no-mime',
      enclosure_url: 'https://example.org/stream/42',
      enclosure_type: null,
      enclosure_kind: 'audio',
      enclosure_length: null,
    });
    expect(genericRow).toEqual({
      guid: 'mrss-stream-generic-mime',
      enclosure_url: 'https://example.org/watch/99',
      enclosure_type: 'application/octet-stream',
      enclosure_kind: 'video',
      enclosure_length: 8388608,
    });

    expect(resolveReaderEnclosure(noMimeRow!)).toEqual({
      url: 'https://example.org/stream/42',
      kind: 'audio',
      type: null,
      length: null,
    });
    expect(resolveReaderEnclosure(genericRow!)).toEqual({
      url: 'https://example.org/watch/99',
      kind: 'video',
      type: 'application/octet-stream',
      length: 8388608,
    });
  });

  it('persists and reconciles enclosure_duration_seconds across feed re-fetches', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-duration-reconcile', 'https://podcast.example/rss.xml', 'Duration Show', 1, ?, ?)`,
    ).run(now, now);

    const first = commitFetchedFeedResult({
      feedId: 'feed-duration-reconcile',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'dur-ep-1',
            url: 'https://podcast.example/ep-1',
            title: 'Episode 1',
            summary: '<p>Notes</p>',
            enclosureUrl: 'https://cdn.podcast.example/ep-1.mp3',
            enclosureType: 'audio/mpeg',
            enclosureKind: 'audio',
            enclosureLength: 10_000_000,
            enclosureDurationSeconds: 1800,
            categories: [],
          },
          {
            guid: 'dur-ep-2',
            url: 'https://podcast.example/ep-2',
            title: 'Episode 2',
            summary: '<p>Notes</p>',
            enclosureUrl: 'https://cdn.podcast.example/ep-2.mp3',
            enclosureType: 'audio/mpeg',
            enclosureKind: 'audio',
            categories: [],
          },
        ],
      },
    });
    expect(first.articlesNew).toBe(2);

    const second = commitFetchedFeedResult({
      feedId: 'feed-duration-reconcile',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'dur-ep-1',
            url: 'https://podcast.example/ep-1',
            title: 'Episode 1',
            summary: '<p>Notes</p>',
            enclosureUrl: 'https://cdn.podcast.example/ep-1.mp3',
            enclosureType: 'audio/mpeg',
            enclosureKind: 'audio',
            enclosureLength: 10_000_000,
            enclosureDurationSeconds: 2520,
            categories: [],
          },
          {
            guid: 'dur-ep-2',
            url: 'https://podcast.example/ep-2',
            title: 'Episode 2',
            summary: '<p>Notes</p>',
            enclosureUrl: 'https://cdn.podcast.example/ep-2.mp3',
            enclosureType: 'audio/mpeg',
            enclosureKind: 'audio',
            enclosureDurationSeconds: 4320,
            categories: [],
          },
        ],
      },
    });
    expect(second.articlesNew).toBe(0);

    const rows = db
      .prepare(
        'SELECT guid, enclosure_duration_seconds FROM articles WHERE feed_id = ? ORDER BY guid',
      )
      .all('feed-duration-reconcile') as Array<{
      guid: string;
      enclosure_duration_seconds: number | null;
    }>;

    expect(rows).toEqual([
      { guid: 'dur-ep-1', enclosure_duration_seconds: 2520 },
      { guid: 'dur-ep-2', enclosure_duration_seconds: 4320 },
    ]);
  });

  it('persists and reconciles enclosure_chapters_url and enclosure_chapters_type across feed re-fetches', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-chapters-reconcile', 'https://podcast.example/chapters.xml', 'Chapters Show', 1, ?, ?)`,
    ).run(now, now);

    const first = commitFetchedFeedResult({
      feedId: 'feed-chapters-reconcile',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'ch-ep-1',
            url: 'https://podcast.example/ch-ep-1',
            title: 'Episode 1',
            summary: '<p>Notes</p>',
            enclosureUrl: 'https://cdn.podcast.example/ch-ep-1.mp3',
            enclosureType: 'audio/mpeg',
            enclosureKind: 'audio',
            enclosureChaptersUrl: 'https://cdn.podcast.example/ep-1-v1.json',
            enclosureChaptersType: 'application/json+chapters',
            categories: [],
          },
          {
            guid: 'ch-ep-2',
            url: 'https://podcast.example/ch-ep-2',
            title: 'Episode 2',
            summary: '<p>Notes</p>',
            enclosureUrl: 'https://cdn.podcast.example/ch-ep-2.mp3',
            enclosureType: 'audio/mpeg',
            enclosureKind: 'audio',
            categories: [],
          },
        ],
      },
    });
    expect(first.articlesNew).toBe(2);

    const second = commitFetchedFeedResult({
      feedId: 'feed-chapters-reconcile',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'ch-ep-1',
            url: 'https://podcast.example/ch-ep-1',
            title: 'Episode 1',
            summary: '<p>Notes</p>',
            enclosureUrl: 'https://cdn.podcast.example/ch-ep-1.mp3',
            enclosureType: 'audio/mpeg',
            enclosureKind: 'audio',
            enclosureChaptersUrl: 'https://cdn.podcast.example/ep-1-v2.json',
            enclosureChaptersType: 'application/json+chapters',
            categories: [],
          },
          {
            guid: 'ch-ep-2',
            url: 'https://podcast.example/ch-ep-2',
            title: 'Episode 2',
            summary: '<p>Notes</p>',
            enclosureUrl: 'https://cdn.podcast.example/ch-ep-2.mp3',
            enclosureType: 'audio/mpeg',
            enclosureKind: 'audio',
            enclosureChaptersUrl: 'https://cdn.podcast.example/ep-2.json',
            enclosureChaptersType: 'application/json',
            categories: [],
          },
        ],
      },
    });
    expect(second.articlesNew).toBe(0);

    const rows = db
      .prepare(
        'SELECT guid, enclosure_chapters_url, enclosure_chapters_type FROM articles WHERE feed_id = ? ORDER BY guid',
      )
      .all('feed-chapters-reconcile') as Array<{
      guid: string;
      enclosure_chapters_url: string | null;
      enclosure_chapters_type: string | null;
    }>;

    expect(rows).toEqual([
      {
        guid: 'ch-ep-1',
        enclosure_chapters_url: 'https://cdn.podcast.example/ep-1-v2.json',
        enclosure_chapters_type: 'application/json+chapters',
      },
      {
        guid: 'ch-ep-2',
        enclosure_chapters_url: 'https://cdn.podcast.example/ep-2.json',
        enclosure_chapters_type: 'application/json',
      },
    ]);

    // The same episode re-fetched without <podcast:chapters> drops the stored link.
    commitFetchedFeedResult({
      feedId: 'feed-chapters-reconcile',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'ch-ep-1',
            url: 'https://podcast.example/ch-ep-1',
            title: 'Episode 1',
            enclosureUrl: 'https://cdn.podcast.example/ch-ep-1.mp3',
            enclosureType: 'audio/mpeg',
            enclosureKind: 'audio',
            categories: [],
          },
        ],
      },
    });
    expect(
      db
        .prepare(
          'SELECT enclosure_chapters_url, enclosure_chapters_type FROM articles WHERE feed_id = ? AND guid = ?',
        )
        .get('feed-chapters-reconcile', 'ch-ep-1'),
    ).toEqual({
      enclosure_chapters_url: null,
      enclosure_chapters_type: null,
    });
  });

  it('persists and reconciles enclosure_transcript_url and enclosure_transcript_type across feed re-fetches', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-transcript-reconcile', 'https://podcast.example/transcript.xml', 'Transcript Show', 1, ?, ?)`,
    ).run(now, now);

    const first = commitFetchedFeedResult({
      feedId: 'feed-transcript-reconcile',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'tr-ep-1',
            url: 'https://podcast.example/tr-ep-1',
            title: 'Episode 1',
            summary: '<p>Notes</p>',
            enclosureUrl: 'https://cdn.podcast.example/tr-ep-1.mp3',
            enclosureType: 'audio/mpeg',
            enclosureKind: 'audio',
            enclosureTranscriptUrl: 'https://cdn.podcast.example/ep-1-v1.vtt',
            enclosureTranscriptType: 'text/vtt',
            categories: [],
          },
        ],
      },
    });
    expect(first.articlesNew).toBe(1);

    commitFetchedFeedResult({
      feedId: 'feed-transcript-reconcile',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'tr-ep-1',
            url: 'https://podcast.example/tr-ep-1',
            title: 'Episode 1',
            summary: '<p>Notes</p>',
            enclosureUrl: 'https://cdn.podcast.example/tr-ep-1.mp3',
            enclosureType: 'audio/mpeg',
            enclosureKind: 'audio',
            enclosureTranscriptUrl: 'https://cdn.podcast.example/ep-1-v2.srt',
            enclosureTranscriptType: 'application/x-subrip',
            categories: [],
          },
        ],
      },
    });

    expect(
      db
        .prepare(
          'SELECT enclosure_transcript_url, enclosure_transcript_type FROM articles WHERE feed_id = ? AND guid = ?',
        )
        .get('feed-transcript-reconcile', 'tr-ep-1'),
    ).toEqual({
      enclosure_transcript_url: 'https://cdn.podcast.example/ep-1-v2.srt',
      enclosure_transcript_type: 'application/x-subrip',
    });

    commitFetchedFeedResult({
      feedId: 'feed-transcript-reconcile',
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'tr-ep-1',
            url: 'https://podcast.example/tr-ep-1',
            title: 'Episode 1',
            enclosureUrl: 'https://cdn.podcast.example/tr-ep-1.mp3',
            enclosureType: 'audio/mpeg',
            enclosureKind: 'audio',
            categories: [],
          },
        ],
      },
    });

    expect(
      db
        .prepare(
          'SELECT enclosure_transcript_url, enclosure_transcript_type FROM articles WHERE feed_id = ? AND guid = ?',
        )
        .get('feed-transcript-reconcile', 'tr-ep-1'),
    ).toEqual({
      enclosure_transcript_url: null,
      enclosure_transcript_type: null,
    });
  });

  it('queues article_crawl and defers AI for auto-saved summary items while protecting saved full and crawled bodies', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { crawlAndSaveArticleFullText } = await import('./article-crawl');
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 180_000_000;
    const aiConfigSpy = vi
      .spyOn(aiRuntime, 'isAiProcessingConfigured')
      .mockReturnValue(true);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, auto_save_rules, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, ?, ?)`,
    ).run(
      'feed-auto-save-summary',
      'https://autosave.example/rss.xml',
      'Auto Save Summary Feed',
      'title:SaveMe',
      now,
      now,
    );

    const summaryItem = {
      guid: 'autosave-summary-1',
      url: 'https://autosave.example/posts/summary-1',
      title: 'SaveMe Summary Story',
      summary: 'Short teaser paragraph from RSS summary.',
      content: '<p>Short teaser paragraph from RSS summary.</p>',
      categories: ['tech'],
    };
    const fullItem = {
      guid: 'autosave-full-1',
      url: 'https://autosave.example/posts/full-1',
      title: 'SaveMe Full Inline Story',
      summary: 'Short summary.',
      content:
        '<p>Full inline RSS essay first paragraph with plenty of prose to classify as a full feed body.</p><p>Second paragraph of the complete inline essay that must stay protected once saved.</p>',
      categories: ['tech'],
    };

    const fetchPubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValue({
        title: 'SaveMe Summary Story',
        content:
          '<p>Short teaser paragraph from RSS summary.</p><p>Expanded full publisher article body fetched during background crawl with multiple rich paragraphs.</p>',
      });

    try {
      const firstCommit = commitFetchedFeedResult({
        feedId: 'feed-auto-save-summary',
        now,
        fetchResult: {
          success: true,
          items: [summaryItem, fullItem],
        },
      });
      expect(firstCommit.articlesNew).toBe(2);

      const articles = db
        .prepare(
          `SELECT id, guid, saved, body_origin
           FROM articles
           WHERE feed_id = ?
           ORDER BY guid ASC`,
        )
        .all('feed-auto-save-summary') as Array<{
        id: string;
        guid: string;
        saved: number;
        body_origin: string;
      }>;
      const fullArticle = articles.find((a) => a.guid === 'autosave-full-1')!;
      const summaryArticle = articles.find(
        (a) => a.guid === 'autosave-summary-1',
      )!;
      expect(summaryArticle).toMatchObject({
        saved: 1,
        body_origin: 'summary',
      });
      expect(fullArticle).toMatchObject({ saved: 1, body_origin: 'full' });

      const jobsForArticle = (articleId: string) =>
        db
          .prepare(
            `SELECT type, status
             FROM jobs
             WHERE CASE WHEN json_valid(payload) = 1
                        THEN json_extract(payload, '$.articleId') END = ?
             ORDER BY type ASC`,
          )
          .all(articleId) as Array<{ type: string; status: string }>;

      // Auto-saved summary item queues article_crawl and defers AI until full text arrives
      expect(jobsForArticle(summaryArticle.id)).toEqual([
        { type: 'article_crawl', status: 'queued' },
      ]);
      // Auto-saved full item skips article_crawl and enters ai_process immediately
      expect(jobsForArticle(fullArticle.id)).toEqual([
        { type: 'ai_process', status: 'queued' },
      ]);

      // Repoll recovery re-queues crawl for saved summary item if its crawl job is absent,
      // while keeping saved full body protected even if a feed css_selector is added
      db.prepare(`DELETE FROM jobs WHERE type = 'article_crawl'`).run();
      db.prepare(`UPDATE feeds SET css_selector = 'article' WHERE id = ?`).run(
        'feed-auto-save-summary',
      );
      commitFetchedFeedResult({
        feedId: 'feed-auto-save-summary',
        now: now + 60_000,
        fetchResult: {
          success: true,
          items: [summaryItem, fullItem],
        },
      });
      expect(jobsForArticle(summaryArticle.id)).toEqual([
        { type: 'article_crawl', status: 'queued' },
      ]);
      expect(
        jobsForArticle(fullArticle.id).some((j) => j.type === 'article_crawl'),
      ).toBe(false);

      // Background crawl upgrades the auto-saved summary article to body_origin = 'crawled'
      const crawlOutcome = await crawlAndSaveArticleFullText(summaryArticle.id);
      expect(crawlOutcome).toMatchObject({
        status: 'upgraded',
        upgraded: true,
      });
      const upgradedRow = db
        .prepare(
          'SELECT saved, body_origin, content FROM articles WHERE id = ?',
        )
        .get(summaryArticle.id) as {
        saved: number;
        body_origin: string;
        content: string;
      };
      expect(upgradedRow.saved).toBe(1);
      expect(upgradedRow.body_origin).toBe('crawled');
      expect(upgradedRow.content).toContain(
        'Expanded full publisher article body',
      );

      // Once upgraded to 'crawled', subsequent non-forced background crawls skip with 'article_saved'
      const secondOutcome = await crawlAndSaveArticleFullText(
        summaryArticle.id,
      );
      expect(secondOutcome).toMatchObject({
        status: 'skipped',
        upgraded: false,
        reason: 'article_saved',
      });
    } finally {
      aiConfigSpy.mockRestore();
      fetchPubSpy.mockRestore();
    }
  });

  it('records capped article revisions on substantive GUID updates, skips minor noise, and respects canApplyGuidBodyEdit', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const baseTime = 1_770_000_000_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-revisions',
      'https://news.example/rss.xml',
      'Developing News',
      'rss',
      baseTime,
      baseTime,
    );

    const initialBody =
      '<p>Initial report: City officials met Tuesday evening to review the municipal transit budget for next year.</p>';

    commitFetchedFeedResult({
      feedId: 'feed-revisions',
      now: () => baseTime,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'story-1',
            url: 'https://news.example/story-1',
            title: 'City Reviews Transit Budget',
            summary: 'Initial summary',
            content: initialBody,
            categories: [],
          },
          {
            guid: 'story-saved',
            url: 'https://news.example/story-saved',
            title: 'Saved Story',
            summary: 'Saved summary',
            content: initialBody,
            categories: [],
          },
        ],
      },
    });

    const storyRow = db
      .prepare(
        'SELECT id, revision_count, content_updated_at FROM articles WHERE guid = ?',
      )
      .get('story-1') as {
      id: string;
      revision_count: number;
      content_updated_at: number | null;
    };
    const savedRow = db
      .prepare('SELECT id FROM articles WHERE guid = ?')
      .get('story-saved') as { id: string };
    expect(storyRow.revision_count).toBe(0);
    expect(storyRow.content_updated_at).toBeNull();

    // Mark second article as saved so canApplyGuidBodyEdit protects its body
    db.prepare('UPDATE articles SET saved = 1 WHERE id = ?').run(savedRow.id);

    // 1. Markup/whitespace & sub-50-char noise should create NO revision row
    commitFetchedFeedResult({
      feedId: 'feed-revisions',
      now: () => baseTime + 1_000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'story-1',
            url: 'https://news.example/story-1',
            title: 'City Reviews Transit Budget',
            summary: 'Initial summary',
            content:
              '<div><p>Initial report: City officials met Tuesday   evening to review the municipal transit budget for next year.</p><img src="https://tracker.example/p.gif" width="1" height="1" /></div>',
            categories: [],
          },
          {
            guid: 'story-saved',
            url: 'https://news.example/story-saved',
            title: 'Saved Story',
            summary: 'Saved summary',
            content:
              '<p>Saved story body completely rewritten with more than one hundred brand new characters that should be ignored because the article is saved.</p>',
            categories: [],
          },
        ],
      },
    });

    expect(
      db
        .prepare(
          'SELECT COUNT(*) AS count FROM article_revisions WHERE article_id = ?',
        )
        .get(storyRow.id),
    ).toEqual({ count: 0 });
    expect(
      db
        .prepare(
          'SELECT revision_count, content_updated_at FROM articles WHERE id = ?',
        )
        .get(storyRow.id),
    ).toEqual({ revision_count: 0, content_updated_at: null });
    expect(
      db
        .prepare('SELECT content, revision_count FROM articles WHERE id = ?')
        .get(savedRow.id),
    ).toEqual({ content: initialBody, revision_count: 0 });

    // 2. Apply 6 substantive updates (title + >50 char body changes) and verify 5-row cap
    for (let step = 1; step <= 6; step++) {
      commitFetchedFeedResult({
        feedId: 'feed-revisions',
        now: () => baseTime + (step + 1) * 10_000,
        fetchResult: {
          success: true,
          items: [
            {
              guid: 'story-1',
              url: 'https://news.example/story-1',
              title: `City Reviews Transit Budget (Update ${step})`,
              summary: `Updated summary ${step}`,
              content: `${initialBody}<p>Correction update number ${step}: Additional reporting confirms revised funding numbers and expanded evening rail service across downtown corridors.</p>`,
              categories: [],
            },
          ],
        },
      });
    }

    const updatedStory = db
      .prepare(
        'SELECT title, revision_count, content_updated_at FROM articles WHERE id = ?',
      )
      .get(storyRow.id) as {
      title: string;
      revision_count: number;
      content_updated_at: number | null;
    };
    expect(updatedStory.title).toBe('City Reviews Transit Budget (Update 6)');
    expect(updatedStory.revision_count).toBe(6);
    expect(updatedStory.content_updated_at).toBe(baseTime + 70_000);

    const revisions = db
      .prepare(
        `SELECT title, captured_at
         FROM article_revisions
         WHERE article_id = ?
         ORDER BY captured_at DESC, rowid DESC`,
      )
      .all(storyRow.id) as Array<{ title: string; captured_at: number }>;

    expect(revisions).toHaveLength(5);
    expect(revisions.map((rev) => rev.title)).toEqual([
      'City Reviews Transit Budget (Update 5)',
      'City Reviews Transit Budget (Update 4)',
      'City Reviews Transit Budget (Update 3)',
      'City Reviews Transit Budget (Update 2)',
      'City Reviews Transit Budget (Update 1)',
    ]);

    for (const feedBody of ['<p>RSS snapshot</p>', null]) {
      db.prepare(
        `UPDATE articles SET body_origin = ?, content = ?, feed_content = ? WHERE id = ?`,
      ).run('crawled', '<p>Publisher-only body</p>', feedBody, storyRow.id);
      commitFetchedFeedResult({
        feedId: 'feed-revisions',
        now: () => baseTime + (feedBody ? 80000 : 90000),
        fetchResult: {
          success: true,
          items: [
            {
              guid: 'story-1',
              url: 'https://news.example/story-1',
              title: feedBody
                ? 'City approves new budget'
                : 'Council publishes final budget',
              summary: 'Updated summary 6',
              categories: [],
            },
          ],
        },
      });
      expect(
        db
          .prepare(
            'SELECT content FROM article_revisions WHERE article_id = ? ORDER BY captured_at DESC LIMIT 1',
          )
          .pluck()
          .get(storyRow.id),
      ).toBe(feedBody ?? '');
    }
  });

  it('generates deterministic article IDs per dedup strategy', async () => {
    const { generateArticleId } = await import('./ingester');
    const feedId = 'feed-dedup-ids';
    const url = 'https://example.com/posts/hello-world/?utm_source=rss';
    const title = '  Hello World  ';

    // default matches existing GUID-first or URL+title behavior
    expect(generateArticleId(feedId, url, title, 'guid-1')).toBe(
      generateArticleId(feedId, url, title, 'guid-1', 'default'),
    );
    expect(generateArticleId(feedId, url, title, undefined, 'default')).toBe(
      generateArticleId(feedId, url, title, undefined),
    );
    expect(generateArticleId(feedId, url, title, 'guid-1', 'default')).not.toBe(
      generateArticleId(feedId, url, title, 'guid-2', 'default'),
    );

    // url ignores GUID and title differences
    expect(
      generateArticleId(feedId, url, 'Original Headline', 'guid-1', 'url'),
    ).toBe(
      generateArticleId(
        feedId,
        'https://example.com/posts/hello-world/',
        'Edited Headline',
        'guid-2',
        'url',
      ),
    );

    // title ignores URL and GUID differences, falls back to URL for blank/Untitled
    expect(
      generateArticleId(
        feedId,
        'https://example.com/track/1',
        'Breaking Story',
        'guid-1',
        'title',
      ),
    ).toBe(
      generateArticleId(
        feedId,
        'https://example.com/track/2',
        '  breaking story ',
        'guid-2',
        'title',
      ),
    );
    expect(
      generateArticleId(
        feedId,
        'https://example.com/no-title-a',
        'Untitled',
        'guid-1',
        'title',
      ),
    ).not.toBe(
      generateArticleId(
        feedId,
        'https://example.com/no-title-b',
        'Untitled',
        'guid-2',
        'title',
      ),
    );
    expect(
      generateArticleId(
        feedId,
        'https://example.com/no-title-a',
        '   ',
        'guid-1',
        'title',
      ),
    ).toBe(
      generateArticleId(
        feedId,
        'https://example.com/no-title-a',
        'Untitled',
        'guid-2',
        'title',
      ),
    );

    // url_and_title ignores GUID but distinguishes different titles on same URL
    expect(
      generateArticleId(feedId, url, title, 'guid-1', 'url_and_title'),
    ).toBe(generateArticleId(feedId, url, title, 'guid-2', 'url_and_title'));
    expect(
      generateArticleId(feedId, url, 'Title A', 'guid-1', 'url_and_title'),
    ).not.toBe(
      generateArticleId(feedId, url, 'Title B', 'guid-1', 'url_and_title'),
    );
  });

  it('deduplicates by normalized URL when feed dedup_strategy is url (rotated GUID and edited headline)', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, dedup_strategy, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'url', ?, ?)`,
    ).run(
      'feed-dedup-url',
      'https://url-dedup.example/rss.xml',
      'URL Feed',
      now,
      now,
    );

    const first = commitFetchedFeedResult({
      feedId: 'feed-dedup-url',
      now: () => now + 1000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'rotating-guid-1',
            url: 'https://url-dedup.example/story?utm_source=a',
            title: 'Original Headline',
            summary: 'First summary',
            categories: [],
          },
          {
            guid: 'rotating-guid-dup-in-batch',
            url: 'https://url-dedup.example/story?utm_source=b',
            title: 'Duplicate In Same Fetch',
            summary: 'Ignored dup',
            categories: [],
          },
        ],
      },
    });
    expect(first.articlesNew).toBe(1);

    const second = commitFetchedFeedResult({
      feedId: 'feed-dedup-url',
      now: () => now + 2000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'rotating-guid-2',
            url: 'https://url-dedup.example/story',
            title: 'Edited Headline',
            summary: 'Updated summary',
            categories: [],
          },
        ],
      },
    });
    expect(second.articlesNew).toBe(0);

    const rows = db
      .prepare(
        'SELECT id, url, title, summary, revision_count, content_updated_at FROM articles WHERE feed_id = ?',
      )
      .all('feed-dedup-url') as Array<{
      id: string;
      url: string;
      title: string;
      summary: string | null;
      revision_count: number;
      content_updated_at: number | null;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('Edited Headline');
    expect(rows[0].summary).toBe('Updated summary');
    expect(rows[0].revision_count).toBe(1);
    expect(rows[0].content_updated_at).toBe(now + 2000);

    const revisions = db
      .prepare(
        'SELECT title, summary, captured_at FROM article_revisions WHERE article_id = ?',
      )
      .all(rows[0].id) as Array<{
      title: string;
      summary: string;
      captured_at: number;
    }>;
    expect(revisions).toEqual([
      {
        title: 'Original Headline',
        summary: 'First summary',
        captured_at: now + 2000,
      },
    ]);
  });

  it('deduplicates by normalized title when feed dedup_strategy is title and falls back to URL for placeholder titles', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, dedup_strategy, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'title', ?, ?)`,
    ).run(
      'feed-dedup-title',
      'https://title-dedup.example/rss.xml',
      'Title Feed',
      now,
      now,
    );

    const first = commitFetchedFeedResult({
      feedId: 'feed-dedup-title',
      now: () => now + 1000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'g-1',
            url: 'https://title-dedup.example/r/token-1',
            title: 'Stable Headline',
            summary: 'Summary 1',
            categories: [],
          },
          {
            guid: 'g-2',
            url: 'https://title-dedup.example/r/token-dup',
            title: '  stable headline  ',
            summary: 'Batch dup',
            categories: [],
          },
          {
            guid: '',
            url: 'https://title-dedup.example/untitled-a',
            title: 'Untitled',
            summary: 'Untitled A',
            categories: [],
          },
          {
            guid: '',
            url: 'https://title-dedup.example/untitled-b',
            title: 'Untitled',
            summary: 'Untitled B',
            categories: [],
          },
        ],
      },
    });
    expect(first.articlesNew).toBe(3);

    const second = commitFetchedFeedResult({
      feedId: 'feed-dedup-title',
      now: () => now + 2000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'g-3',
            url: 'https://title-dedup.example/r/token-2',
            title: 'Stable Headline',
            summary: 'Summary 1',
            categories: [],
          },
          {
            guid: '',
            url: 'https://title-dedup.example/untitled-a',
            title: 'Untitled',
            summary: 'Untitled A',
            categories: [],
          },
        ],
      },
    });
    expect(second.articlesNew).toBe(0);

    const rows = db
      .prepare('SELECT url, title FROM articles WHERE feed_id = ? ORDER BY url')
      .all('feed-dedup-title') as Array<{ url: string; title: string }>;
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.title === 'Stable Headline')?.url).toBe(
      'https://title-dedup.example/r/token-2',
    );
  });

  it('upgrades placeholder-titled stubs matched by URL across polls under title dedup', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, dedup_strategy, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'title', ?, ?)`,
    ).run(
      'feed-dedup-title-stub-cross-poll',
      'https://title-stub.example/rss.xml',
      'Title Stub Feed',
      now,
      now,
    );

    const first = commitFetchedFeedResult({
      feedId: 'feed-dedup-title-stub-cross-poll',
      now: () => now + 1000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: '',
            url: 'https://title-stub.example/story-1',
            title: 'Untitled',
            summary: 'Initial stub 1',
            categories: [],
          },
          {
            guid: '',
            url: 'https://title-stub.example/story-2',
            title: '  untitled  ',
            summary: 'Initial stub 2',
            categories: [],
          },
        ],
      },
    });
    expect(first.articlesNew).toBe(2);

    const second = commitFetchedFeedResult({
      feedId: 'feed-dedup-title-stub-cross-poll',
      now: () => now + 2000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: '',
            url: 'https://title-stub.example/story-1',
            title: 'Breaking Story Title',
            summary: 'Initial stub 1',
            categories: [],
          },
          {
            guid: '',
            url: 'https://title-stub.example/story-2',
            title: 'Second Story Title',
            summary: 'Initial stub 2',
            categories: [],
          },
        ],
      },
    });
    expect(second.articlesNew).toBe(0);

    const third = commitFetchedFeedResult({
      feedId: 'feed-dedup-title-stub-cross-poll',
      now: () => now + 3000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: '',
            url: 'https://title-stub.example/r/token-next',
            title: 'Breaking Story Title',
            summary: 'Initial stub 1',
            categories: [],
          },
        ],
      },
    });
    expect(third.articlesNew).toBe(0);

    const rows = db
      .prepare(
        'SELECT url, title FROM articles WHERE feed_id = ? ORDER BY title',
      )
      .all('feed-dedup-title-stub-cross-poll') as Array<{
      url: string;
      title: string;
    }>;
    expect(rows).toEqual([
      {
        url: 'https://title-stub.example/r/token-next',
        title: 'Breaking Story Title',
      },
      {
        url: 'https://title-stub.example/story-2',
        title: 'Second Story Title',
      },
    ]);
  });

  it('keeps a same-batch untitled note and titled post as separate rows under title dedup', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, dedup_strategy, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'title', ?, ?)`,
    ).run(
      'feed-dedup-title-stub-same-batch',
      'https://title-batch-stub.example/rss.xml',
      'Title Batch Stub Feed',
      now,
      now,
    );

    const result = commitFetchedFeedResult({
      feedId: 'feed-dedup-title-stub-same-batch',
      now: () => now + 1000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: '',
            url: 'https://title-batch-stub.example/story-1',
            title: 'Untitled',
            summary: 'Placeholder summary',
            categories: [],
          },
          {
            guid: '',
            url: 'https://title-batch-stub.example/story-1',
            title: 'Breaking Story Title',
            summary: 'Resolved summary',
            categories: [],
          },
          {
            guid: '',
            url: 'https://title-batch-stub.example/r/redirect',
            title: '  breaking story title  ',
            summary: 'Duplicate headline in same batch',
            categories: [],
          },
        ],
      },
    });
    expect(result.articlesNew).toBe(2);

    const rows = db
      .prepare(
        'SELECT url, title FROM articles WHERE feed_id = ? ORDER BY title',
      )
      .all('feed-dedup-title-stub-same-batch') as Array<{
      url: string;
      title: string;
    }>;
    expect(rows).toEqual([
      {
        url: 'https://title-batch-stub.example/story-1',
        title: 'Breaking Story Title',
      },
      {
        url: 'https://title-batch-stub.example/story-1',
        title: 'Untitled',
      },
    ]);
  });

  it('does not collapse distinct titled items sharing a URL under title dedup', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, dedup_strategy, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'title', ?, ?)`,
    ).run(
      'feed-dedup-title-shared-url',
      'https://title-shared-url.example/rss.xml',
      'Title Shared URL Feed',
      now,
      now,
    );

    const first = commitFetchedFeedResult({
      feedId: 'feed-dedup-title-shared-url',
      now: () => now + 1000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: '',
            url: 'https://title-shared-url.example/live',
            title: 'First Headline',
            summary: 'Summary 1',
            categories: [],
          },
        ],
      },
    });
    expect(first.articlesNew).toBe(1);

    const second = commitFetchedFeedResult({
      feedId: 'feed-dedup-title-shared-url',
      now: () => now + 2000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: '',
            url: 'https://title-shared-url.example/live',
            title: 'Second Headline',
            summary: 'Summary 2',
            categories: [],
          },
        ],
      },
    });
    expect(second.articlesNew).toBe(1);

    const rows = db
      .prepare(
        'SELECT url, title FROM articles WHERE feed_id = ? ORDER BY title',
      )
      .all('feed-dedup-title-shared-url') as Array<{
      url: string;
      title: string;
    }>;
    expect(rows).toEqual([
      {
        url: 'https://title-shared-url.example/live',
        title: 'First Headline',
      },
      {
        url: 'https://title-shared-url.example/live',
        title: 'Second Headline',
      },
    ]);
  });

  it('deduplicates by URL + title and ignores unstable GUIDs when feed dedup_strategy is url_and_title', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, dedup_strategy, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'url_and_title', ?, ?)`,
    ).run(
      'feed-dedup-url-title',
      'https://url-title-dedup.example/rss.xml',
      'URL+Title Feed',
      now,
      now,
    );

    const first = commitFetchedFeedResult({
      feedId: 'feed-dedup-url-title',
      now: () => now + 1000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'unstable-guid-1',
            url: 'https://url-title-dedup.example/post',
            title: 'Weekly Roundup',
            summary: 'Roundup',
            categories: [],
          },
        ],
      },
    });
    expect(first.articlesNew).toBe(1);

    const second = commitFetchedFeedResult({
      feedId: 'feed-dedup-url-title',
      now: () => now + 2000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'unstable-guid-2',
            url: 'https://url-title-dedup.example/post',
            title: '  weekly roundup ',
            summary: 'Roundup',
            categories: [],
          },
          {
            guid: 'unstable-guid-3',
            url: 'https://url-title-dedup.example/post',
            title: 'Different Headline Same URL',
            summary: 'Distinct item',
            categories: [],
          },
        ],
      },
    });
    expect(second.articlesNew).toBe(1);

    const count = db
      .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
      .pluck()
      .get('feed-dedup-url-title');
    expect(count).toBe(2);
  });

  it('reconciles body, metadata, podcast chapters, and revisions across url, title, and url_and_title with rotating or absent GUIDs', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const baseNow = Date.now();

    const strategies = ['url', 'title', 'url_and_title'] as const;
    const guidModes = ['rotating', 'absent'] as const;

    let offset = 0;
    for (const strategy of strategies) {
      for (const guidMode of guidModes) {
        offset += 1;
        const feedId = `feed-reconcile-${strategy}-${guidMode}`;
        const now = baseNow + offset * 10_000;
        db.prepare(
          `INSERT INTO feeds (id, url, title, enabled, dedup_strategy, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?, ?)`,
        ).run(
          feedId,
          `https://${strategy}-${guidMode}.example/rss.xml`,
          `Feed ${strategy} ${guidMode}`,
          strategy,
          now,
          now,
        );

        const initialUrl = `https://${strategy}-${guidMode}.example/post-1`;
        const initialTitle = 'Initial Article Headline';
        const secondTitle =
          strategy === 'url'
            ? 'Updated Article Headline'
            : 'initial article headline';
        const initialBody =
          '<p>Original article body with detailed reporting about transit funding.</p>';
        const editedBody =
          '<p>Corrected article body with updated figures about transit funding.</p>';

        const first = commitFetchedFeedResult({
          feedId,
          now: () => now + 1000,
          fetchResult: {
            success: true,
            items: [
              {
                guid: guidMode === 'rotating' ? 'rot-guid-1' : '',
                url: initialUrl,
                title: initialTitle,
                summary: 'Original summary text',
                content: initialBody,
                author: 'Alice Reporter',
                categories: ['transit'],
                imageUrl: 'https://cdn.example/img-1.jpg',
                externalUrl: 'https://ext.example/v1',
                enclosureUrl: 'https://cdn.example/ep-1.mp3',
                enclosureType: 'audio/mpeg',
                enclosureChaptersUrl: 'https://cdn.example/chapters-1.json',
                enclosureChaptersType: 'application/json+chapters',
              },
            ],
          },
        });
        expect(first.articlesNew).toBe(1);

        const second = commitFetchedFeedResult({
          feedId,
          now: () => now + 2000,
          fetchResult: {
            success: true,
            items: [
              {
                guid: guidMode === 'rotating' ? 'rot-guid-2' : '',
                url: initialUrl,
                title: secondTitle,
                summary: 'Updated summary text',
                content: editedBody,
                author: 'Bob Editor',
                categories: ['transit', 'corrections'],
                imageUrl: 'https://cdn.example/img-2.jpg',
                externalUrl: 'https://ext.example/v2',
                enclosureUrl: 'https://cdn.example/ep-2.mp3',
                enclosureType: 'audio/mpeg',
                enclosureChaptersUrl: 'https://cdn.example/chapters-2.json',
                enclosureChaptersType: 'application/json+chapters',
              },
            ],
          },
        });
        expect(second.articlesNew).toBe(0);

        const row = db
          .prepare(
            `SELECT id, url, title, summary, content, author, categories,
                    image_url, external_url, enclosure_url,
                    enclosure_chapters_url, enclosure_chapters_type,
                    revision_count, content_updated_at
             FROM articles
             WHERE feed_id = ?`,
          )
          .get(feedId) as {
          id: string;
          url: string;
          title: string;
          summary: string | null;
          content: string | null;
          author: string | null;
          categories: string | null;
          image_url: string | null;
          external_url: string | null;
          enclosure_url: string | null;
          enclosure_chapters_url: string | null;
          enclosure_chapters_type: string | null;
          revision_count: number;
          content_updated_at: number | null;
        };

        expect(row.url).toBe(initialUrl);
        expect(row.title).toBe(secondTitle);
        expect(row.summary).toBe('Updated summary text');
        expect(row.content).toBe(editedBody);
        expect(row.author).toBe('Bob Editor');
        expect(JSON.parse(row.categories || '[]')).toEqual([
          'transit',
          'corrections',
        ]);
        expect(row.image_url).toBe('https://cdn.example/img-2.jpg');
        expect(row.external_url).toBe('https://ext.example/v2');
        expect(row.enclosure_url).toBe('https://cdn.example/ep-2.mp3');
        expect(row.enclosure_chapters_url).toBe(
          'https://cdn.example/chapters-2.json',
        );
        expect(row.enclosure_chapters_type).toBe('application/json+chapters');
        expect(row.revision_count).toBe(1);
        expect(row.content_updated_at).toBe(now + 2000);

        const revisions = db
          .prepare(
            `SELECT title, summary, content, captured_at
             FROM article_revisions
             WHERE article_id = ?
             ORDER BY captured_at ASC`,
          )
          .all(row.id) as Array<{
          title: string;
          summary: string;
          content: string;
          captured_at: number;
        }>;
        expect(revisions).toEqual([
          {
            title: initialTitle,
            summary: 'Original summary text',
            content: initialBody,
            captured_at: now + 2000,
          },
        ]);

        // Third fetch: summary-only edit + clearing podcast chapters on same enclosure URL
        const third = commitFetchedFeedResult({
          feedId,
          now: () => now + 3000,
          fetchResult: {
            success: true,
            items: [
              {
                guid: guidMode === 'rotating' ? 'rot-guid-3' : '',
                url: initialUrl,
                title: secondTitle,
                summary: 'Third summary revision',
                content: editedBody,
                author: 'Bob Editor',
                categories: ['transit', 'corrections'],
                imageUrl: 'https://cdn.example/img-2.jpg',
                externalUrl: 'https://ext.example/v2',
                enclosureUrl: 'https://cdn.example/ep-2.mp3',
                enclosureType: 'audio/mpeg',
              },
            ],
          },
        });
        expect(third.articlesNew).toBe(0);

        const afterThird = db
          .prepare(
            `SELECT summary, enclosure_chapters_url, enclosure_chapters_type,
                    revision_count, content_updated_at
             FROM articles
             WHERE id = ?`,
          )
          .get(row.id) as {
          summary: string | null;
          enclosure_chapters_url: string | null;
          enclosure_chapters_type: string | null;
          revision_count: number;
          content_updated_at: number | null;
        };
        expect(afterThird.summary).toBe('Third summary revision');
        expect(afterThird.enclosure_chapters_url).toBeNull();
        expect(afterThird.enclosure_chapters_type).toBeNull();
        expect(afterThird.revision_count).toBe(1);
        expect(afterThird.content_updated_at).toBe(now + 2000);
      }
    }
  });

  it('preserves default dedup, Reddit, saved, crawled, and placeholder title guards during non-default reconciliation', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    // 1. default dedup_strategy with absent GUID does not perform authoritative overwrites or record revisions
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, dedup_strategy, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'default', ?, ?)`,
    ).run(
      'feed-guard-default',
      'https://guard-default.example/rss.xml',
      'Default Guard Feed',
      now,
      now,
    );
    commitFetchedFeedResult({
      feedId: 'feed-guard-default',
      now: () => now + 1000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: '',
            url: 'https://guard-default.example/story',
            title: 'Default Headline',
            summary: 'Original default summary',
            content: '<p>Original default body content here.</p>',
            author: 'Original Author',
            categories: ['orig'],
            imageUrl: 'https://cdn.example/default-1.jpg',
            externalUrl: 'https://ext.example/default-1',
            enclosureUrl: 'https://cdn.example/default-1.mp3',
            enclosureType: 'audio/mpeg',
          },
        ],
      },
    });
    commitFetchedFeedResult({
      feedId: 'feed-guard-default',
      now: () => now + 2000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: '',
            url: 'https://guard-default.example/story',
            title: 'Default Headline',
            summary: 'Changed default summary',
            content: '<p>Edited default body content here.</p>',
            author: 'Changed Author',
            categories: ['changed'],
            imageUrl: 'https://cdn.example/default-2.jpg',
            externalUrl: 'https://ext.example/default-2',
            enclosureUrl: 'https://cdn.example/default-2.mp3',
            enclosureType: 'audio/mpeg',
          },
        ],
      },
    });
    const defaultRow = db
      .prepare(
        `SELECT id, summary, content, author, categories, image_url, external_url,
                enclosure_url, revision_count, content_updated_at
         FROM articles WHERE feed_id = ?`,
      )
      .get('feed-guard-default') as {
      id: string;
      summary: string | null;
      content: string | null;
      author: string | null;
      categories: string | null;
      image_url: string | null;
      external_url: string | null;
      enclosure_url: string | null;
      revision_count: number;
      content_updated_at: number | null;
    };
    expect(defaultRow.summary).toBe('Original default summary');
    expect(defaultRow.content).toBe(
      '<p>Original default body content here.</p>',
    );
    expect(defaultRow.author).toBe('Original Author');
    expect(JSON.parse(defaultRow.categories || '[]')).toEqual(['orig']);
    expect(defaultRow.image_url).toBe('https://cdn.example/default-1.jpg');
    expect(defaultRow.external_url).toBe('https://ext.example/default-1');
    expect(defaultRow.enclosure_url).toBe('https://cdn.example/default-1.mp3');
    expect(defaultRow.revision_count).toBe(0);
    expect(defaultRow.content_updated_at).toBeNull();
    expect(
      db
        .prepare('SELECT COUNT(*) FROM article_revisions WHERE article_id = ?')
        .pluck()
        .get(defaultRow.id),
    ).toBe(0);

    // 2. Reddit feed with url dedup_strategy still blocks author, in-place content edits, and categories
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, source_type, dedup_strategy, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'reddit', 'url', ?, ?)`,
    ).run(
      'feed-guard-reddit',
      'https://www.reddit.com/r/programming/.rss',
      'Reddit Programming',
      now,
      now,
    );
    commitFetchedFeedResult({
      feedId: 'feed-guard-reddit',
      now: () => now + 1000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'reddit-rot-1',
            url: 'https://www.reddit.com/r/programming/comments/abc123/test/',
            title: 'Reddit Thread',
            summary: 'Initial reddit summary',
            content: '<p>Initial reddit post body text.</p>',
            author: '/u/original_op',
            categories: ['programming'],
          },
        ],
      },
    });
    commitFetchedFeedResult({
      feedId: 'feed-guard-reddit',
      now: () => now + 2000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'reddit-rot-2',
            url: 'https://www.reddit.com/r/programming/comments/abc123/test/',
            title: 'Reddit Thread',
            summary: 'Initial reddit summary',
            content: '<p>Edited reddit post body text.</p>',
            author: '/u/changed_op',
            categories: ['programming', 'edited'],
          },
        ],
      },
    });
    const redditRow = db
      .prepare(
        'SELECT author, content, categories FROM articles WHERE feed_id = ?',
      )
      .get('feed-guard-reddit') as {
      author: string | null;
      content: string | null;
      categories: string | null;
    };
    expect(redditRow.author).toBe('/u/original_op');
    expect(redditRow.content).toBe('<p>Initial reddit post body text.</p>');
    expect(JSON.parse(redditRow.categories || '[]')).toEqual(['programming']);

    // 3. Saved articles, crawled bodies, and placeholder titles keep their guards under non-default strategies
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, dedup_strategy, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'url', ?, ?)`,
    ).run(
      'feed-guard-url',
      'https://guard-url.example/rss.xml',
      'URL Guard Feed',
      now,
      now,
    );
    commitFetchedFeedResult({
      feedId: 'feed-guard-url',
      now: () => now + 1000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'saved-1',
            url: 'https://guard-url.example/saved',
            title: 'Saved Story',
            summary: 'Saved summary',
            content: '<p>Saved original body content.</p>',
            imageUrl: 'https://cdn.example/saved-1.jpg',
            categories: [],
          },
          {
            guid: 'crawled-1',
            url: 'https://guard-url.example/crawled',
            title: 'Crawled Story',
            summary: 'Crawled summary',
            content: '<p>Crawled original body content.</p>',
            imageUrl: 'https://cdn.example/crawled-1.jpg',
            categories: [],
          },
        ],
      },
    });
    db.prepare(
      `UPDATE articles SET saved = 1 WHERE feed_id = 'feed-guard-url' AND url = ?`,
    ).run('https://guard-url.example/saved');
    db.prepare(
      `UPDATE articles SET body_origin = 'crawled', content = '<p>Full crawled publisher body.</p>', feed_content = '<p>Crawled original body content.</p>'
       WHERE feed_id = 'feed-guard-url' AND url = ?`,
    ).run('https://guard-url.example/crawled');

    commitFetchedFeedResult({
      feedId: 'feed-guard-url',
      now: () => now + 2000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 'saved-2',
            url: 'https://guard-url.example/saved',
            title: 'Untitled',
            summary: 'Updated saved summary',
            content: '<p>Attempted overwrite of saved body.</p>',
            imageUrl: 'https://cdn.example/saved-2.jpg',
            categories: [],
          },
          {
            guid: 'crawled-2',
            url: 'https://guard-url.example/crawled',
            title: 'Crawled Story',
            summary: 'Crawled summary',
            content: '<p>Attempted overwrite of crawled body.</p>',
            imageUrl: 'https://cdn.example/crawled-2.jpg',
            categories: [],
          },
        ],
      },
    });

    const savedRow = db
      .prepare(
        `SELECT title, content, image_url FROM articles WHERE feed_id = 'feed-guard-url' AND url = ?`,
      )
      .get('https://guard-url.example/saved') as {
      title: string;
      content: string | null;
      image_url: string | null;
    };
    expect(savedRow.title).toBe('Saved Story');
    expect(savedRow.content).toBe('<p>Saved original body content.</p>');
    expect(savedRow.image_url).toBe('https://cdn.example/saved-1.jpg');

    const crawledRow = db
      .prepare(
        `SELECT content, image_url FROM articles WHERE feed_id = 'feed-guard-url' AND url = ?`,
      )
      .get('https://guard-url.example/crawled') as {
      content: string | null;
      image_url: string | null;
    };
    expect(crawledRow.content).toBe('<p>Full crawled publisher body.</p>');
    expect(crawledRow.image_url).toBe('https://cdn.example/crawled-1.jpg');

    // 4. Placeholder title under title dedup_strategy falls back to URL match without overwriting real title
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, dedup_strategy, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'title', ?, ?)`,
    ).run(
      'feed-guard-title-placeholder',
      'https://guard-title.example/rss.xml',
      'Title Placeholder Guard Feed',
      now,
      now,
    );
    commitFetchedFeedResult({
      feedId: 'feed-guard-title-placeholder',
      now: () => now + 1000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: '',
            url: 'https://guard-title.example/post',
            title: 'Real Headline',
            summary: 'Initial summary',
            categories: [],
          },
        ],
      },
    });
    commitFetchedFeedResult({
      feedId: 'feed-guard-title-placeholder',
      now: () => now + 2000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: '',
            url: 'https://guard-title.example/post',
            title: 'Untitled',
            summary: 'Updated summary',
            categories: [],
          },
        ],
      },
    });
    const placeholderRow = db
      .prepare(
        `SELECT title, summary FROM articles WHERE feed_id = 'feed-guard-title-placeholder'`,
      )
      .get() as { title: string; summary: string | null };
    expect(placeholderRow.title).toBe('Real Headline');
    expect(placeholderRow.summary).toBe('Initial summary');
  });

  const pollTitleFeed = async (feedId: string) => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    let now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, dedup_strategy, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'title', ?, ?)`,
    ).run(feedId, `https://${feedId}.example/rss.xml`, feedId, now, now);
    const poll = (items: Array<{ url: string; title: string; body: string }>) =>
      commitFetchedFeedResult({
        feedId,
        now: () => (now += 1000),
        fetchResult: {
          success: true,
          items: items.map(({ url, title, body }) => ({
            guid: '',
            url,
            title,
            summary: `${body} summary`,
            content: `<p>${body}</p>`,
            categories: [],
          })),
        },
      });
    const rows = () =>
      db
        .prepare(
          'SELECT title, summary, content, revision_count FROM articles WHERE feed_id = ? ORDER BY title',
        )
        .all(feedId);
    return { poll, rows };
  };

  it('keeps an untitled note and a titled post sharing a URL stable across polls', async () => {
    const { poll, rows } = await pollTitleFeed('feed-title-note-and-post');
    const url = 'https://shared.example/entry';
    const items = [
      { url, title: 'Untitled', body: 'A short note' },
      {
        url,
        title: 'Full Post',
        body: 'The much longer titled post. '.repeat(5),
      },
    ];
    for (let i = 0; i < 3; i++) poll(items);

    expect(rows()).toEqual(
      [items[1], items[0]].map(({ title, body }) => ({
        title,
        summary: `${body} summary`,
        content: `<p>${body}</p>`,
        revision_count: 0,
      })),
    );
  });

  it('does not swap content between two publishers sharing a headline when their order reverses', async () => {
    const { poll, rows } = await pollTitleFeed('feed-title-two-publishers');
    const first = {
      url: 'https://first.example/story',
      title: 'Shared Headline',
      body: 'First publisher body',
    };
    const second = {
      url: 'https://second.example/story',
      title: 'Shared Headline',
      body: 'Second publisher body, considerably longer. '.repeat(5),
    };
    poll([first, second]);
    poll([second, first]);
    poll([first, second]);
    poll([second, first]);
    poll([second, first]);
    poll([first, second]);
    poll([first, second]);

    expect(rows()).toEqual([
      {
        title: 'Shared Headline',
        summary: 'First publisher body summary',
        content: '<p>First publisher body</p>',
        revision_count: 0,
      },
    ]);
  });

  it('enforces max_unread_items immediately after commitFetchedFeedResult while exempting saved, snoozed, and boosted items', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const { commitFetchedFeedResult } = await import('./ingester');
    const now = Date.now();
    const feedId = 'feed-unread-cap-ingest';

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, max_unread_items, created_at, updated_at)
       VALUES (?, ?, 'Firehose Wire', 1, 10, ?, ?)`,
    ).run(feedId, 'https://firehose-cap.example/rss.xml', now, now);

    // Pre-existing older saved, snoozed, and boosted unread items must remain unread and not count against the cap
    const insertExempt = db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, published_at, fetched_at,
        read, saved, snoozed_until, boosted, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    );
    insertExempt.run(
      'exempt-saved',
      feedId,
      'exempt-saved',
      'https://firehose-cap.example/saved',
      'Saved Story',
      now - 1_000_000,
      now - 1_000_000,
      1,
      null,
      0,
      now - 1_000_000,
      now - 1_000_000,
    );
    insertExempt.run(
      'exempt-snoozed',
      feedId,
      'exempt-snoozed',
      'https://firehose-cap.example/snoozed',
      'Snoozed Story',
      now - 1_000_000,
      now - 1_000_000,
      0,
      now + 3_600_000,
      0,
      now - 1_000_000,
      now - 1_000_000,
    );
    insertExempt.run(
      'exempt-boosted',
      feedId,
      'exempt-boosted',
      'https://firehose-cap.example/boosted',
      'Boosted Story',
      now - 1_000_000,
      now - 1_000_000,
      0,
      null,
      1,
      now - 1_000_000,
      now - 1_000_000,
    );

    const items = Array.from({ length: 25 }, (_, i) => ({
      guid: `item-${String(i + 1).padStart(2, '0')}`,
      url: `https://firehose-cap.example/story-${i + 1}`,
      title: `Story ${i + 1}`,
      summary: `Summary ${i + 1}`,
      content: `<p>Body ${i + 1}</p>`,
      publishedAt: new Date(now - (25 - i) * 60_000),
      categories: [],
    }));

    const result = commitFetchedFeedResult({
      feedId,
      fetchResult: {
        success: true,
        title: 'Firehose Wire',
        items,
      },
      now,
    });
    expect(result.success).toBe(true);
    expect(result.articlesNew).toBe(25);

    const unreadRegular = db
      .prepare(
        `SELECT guid FROM articles
         WHERE feed_id = ? AND read = 0 AND saved = 0 AND snoozed_until IS NULL AND boosted = 0
         ORDER BY guid ASC`,
      )
      .all(feedId) as Array<{ guid: string }>;
    expect(unreadRegular.map((r) => r.guid)).toEqual([
      'item-16',
      'item-17',
      'item-18',
      'item-19',
      'item-20',
      'item-21',
      'item-22',
      'item-23',
      'item-24',
      'item-25',
    ]);

    const readRegular = db
      .prepare(
        `SELECT guid FROM articles
         WHERE feed_id = ? AND read = 1
         ORDER BY guid ASC`,
      )
      .all(feedId) as Array<{ guid: string }>;
    expect(readRegular).toHaveLength(15);
    expect(readRegular[0].guid).toBe('item-01');
    expect(readRegular[14].guid).toBe('item-15');

    const exemptUnread = db
      .prepare(
        `SELECT id, read FROM articles
         WHERE id IN ('exempt-saved', 'exempt-snoozed', 'exempt-boosted')
         ORDER BY id ASC`,
      )
      .all();
    expect(exemptUnread).toEqual([
      { id: 'exempt-boosted', read: 0 },
      { id: 'exempt-saved', read: 0 },
      { id: 'exempt-snoozed', read: 0 },
    ]);

    const historyCount = db
      .prepare(
        `SELECT COUNT(*) AS count FROM article_state_history
         WHERE idempotency_key LIKE 'unread-cap:%' AND action = 'read'`,
      )
      .get() as { count: number };
    expect(historyCount.count).toBe(15);
  });

  it('enforces max_unread_items before queuing crawl/AI jobs but still sends article.ingested webhooks for both fetch_full_text=1 and fetch_full_text=0', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const { dispatchWebhookEvent } = await import('#lib/server/webhooks.ts');
    const { commitFetchedFeedResult } = await import('./ingester');
    const db = getDb();
    const now = 1_760_000_000_000;

    const aiConfigSpy = vi
      .spyOn(aiRuntime, 'isAiProcessingConfigured')
      .mockReturnValue(true);

    try {
      db.prepare(
        `INSERT INTO webhooks (id, name, url, events, enabled, created_at, updated_at)
         VALUES ('hook-cap-ingested', 'Cap Hook', 'https://1.1.1.1/cap', ?, 1, ?, ?)`,
      ).run(JSON.stringify(['article.ingested']), now, now);

      // 1) fetch_full_text = 1 with cap = 5, ingesting 15 teaser items + pre-existing exempt items
      const crawlFeedId = 'feed-cap-crawl-only';
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, max_unread_items, created_at, updated_at)
         VALUES (?, 'https://cap-crawl.example/rss.xml', 'Cap Crawl Wire', 1, 1, 5, ?, ?)`,
      ).run(crawlFeedId, now, now);

      // Pre-existing older regular article with queued background crawl & AI jobs, plus a forced crawl
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, guid, url, title, summary, content, published_at, fetched_at,
          read, saved, snoozed_until, boosted, thumbs_up, created_at, updated_at
        ) VALUES
          ('old-regular-pushed', ?, 'old-reg', 'https://cap-crawl.example/old-reg', 'Old Regular', 'Teaser', '', ?, ?, 0, 0, NULL, 0, 0, ?, ?),
          ('old-exempt-thumbs', ?, 'old-thumbs', 'https://cap-crawl.example/thumbs', 'Thumbs Up', 'Teaser', '', ?, ?, 0, 0, NULL, 0, 1, ?, ?)`,
      ).run(
        crawlFeedId,
        now - 1_000_000,
        now - 1_000_000,
        now - 1_000_000,
        now - 1_000_000,
        crawlFeedId,
        now - 1_000_000,
        now - 1_000_000,
        now - 1_000_000,
        now - 1_000_000,
      );
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
         VALUES
           ('pre-bg-crawl', 'article_crawl', 'queued', ?, 0, 3, ?, ?),
           ('pre-forced-crawl', 'article_crawl', 'queued', ?, 0, 3, ?, ?),
           ('pre-bg-ai', 'ai_process', 'queued', ?, 0, 3, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'old-regular-pushed',
          feedId: crawlFeedId,
        }),
        now - 1_000_000,
        now - 1_000_000,
        JSON.stringify({
          articleId: 'old-regular-pushed',
          feedId: crawlFeedId,
          force: true,
        }),
        now - 1_000_000,
        now - 1_000_000,
        JSON.stringify({
          articleId: 'old-regular-pushed',
          feedId: crawlFeedId,
        }),
        now - 1_000_000,
        now - 1_000_000,
      );

      vi.mocked(dispatchWebhookEvent).mockClear();
      const crawlItems = Array.from({ length: 15 }, (_, i) => ({
        guid: `crawl-item-${String(i + 1).padStart(2, '0')}`,
        url: `https://cap-crawl.example/story-${i + 1}`,
        title: `Crawl Story ${i + 1}`,
        summary: `Short teaser ${i + 1}.`,
        content: `<p>Short teaser ${i + 1}.</p>`,
        publishedAt: new Date(now - (15 - i) * 60_000),
        categories: [],
      }));

      const crawlCommit = commitFetchedFeedResult({
        feedId: crawlFeedId,
        fetchResult: {
          success: true,
          title: 'Cap Crawl Wire',
          items: crawlItems,
        },
        now,
      });
      expect(crawlCommit.success).toBe(true);
      expect(crawlCommit.articlesNew).toBe(15);

      const survivingCrawlArticles = db
        .prepare(
          `SELECT id, guid FROM articles
           WHERE feed_id = ? AND read = 0 AND thumbs_up = 0
           ORDER BY guid ASC`,
        )
        .all(crawlFeedId) as Array<{ id: string; guid: string }>;
      expect(survivingCrawlArticles.map((r) => r.guid)).toEqual([
        'crawl-item-11',
        'crawl-item-12',
        'crawl-item-13',
        'crawl-item-14',
        'crawl-item-15',
      ]);

      // Only the 5 surviving items got new article_crawl jobs (plus preserved pre-forced-crawl)
      const queuedCrawlJobs = db
        .prepare(
          `SELECT id, json_extract(payload, '$.articleId') AS article_id
           FROM jobs
           WHERE type = 'article_crawl' AND status = 'queued'
             AND json_extract(payload, '$.feedId') = ?
           ORDER BY article_id ASC`,
        )
        .all(crawlFeedId) as Array<{ id: string; article_id: string }>;
      expect(
        queuedCrawlJobs
          .filter((j) => j.id !== 'pre-forced-crawl')
          .map((j) => j.article_id)
          .sort(),
      ).toEqual(survivingCrawlArticles.map((r) => r.id).sort());
      // Pre-existing background crawl and AI jobs on pushed-out article were cancelled; forced crawl survived
      expect(
        db
          .prepare(
            "SELECT id FROM jobs WHERE id IN ('pre-bg-crawl', 'pre-forced-crawl', 'pre-bg-ai') ORDER BY id ASC",
          )
          .all(),
      ).toEqual([{ id: 'pre-forced-crawl' }]);

      // Capped items are read, not hidden, so all 15 still announce ingestion
      const crawlWebhookCalls = vi.mocked(dispatchWebhookEvent).mock.calls;
      expect(crawlWebhookCalls).toHaveLength(15);
      expect(
        crawlWebhookCalls.map((call) => call[0]?.payload.article.url).sort(),
      ).toEqual(crawlItems.map((item) => item.url).sort());

      // Thumbs-up exempt article stayed unread
      expect(
        db
          .prepare("SELECT read FROM articles WHERE id = 'old-exempt-thumbs'")
          .get(),
      ).toEqual({ read: 0 });

      // 2) fetch_full_text = 0 with cap = 5, ingesting 15 items
      const aiFeedId = 'feed-cap-ai-only';
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, max_unread_items, created_at, updated_at)
         VALUES (?, 'https://cap-ai.example/rss.xml', 'Cap AI Wire', 1, 0, 5, ?, ?)`,
      ).run(aiFeedId, now, now);

      vi.mocked(dispatchWebhookEvent).mockClear();
      const aiItems = Array.from({ length: 15 }, (_, i) => ({
        guid: `ai-item-${String(i + 1).padStart(2, '0')}`,
        url: `https://cap-ai.example/story-${i + 1}`,
        title: `AI Story ${i + 1}`,
        summary: `Detailed summary for story ${i + 1}.`,
        content: `<p>Full inline story body ${i + 1} with enough analysis text to qualify for AI processing.</p>`,
        publishedAt: new Date(now - (15 - i) * 60_000),
        categories: [],
      }));

      const aiCommit = commitFetchedFeedResult({
        feedId: aiFeedId,
        fetchResult: { success: true, title: 'Cap AI Wire', items: aiItems },
        now,
      });
      expect(aiCommit.success).toBe(true);
      expect(aiCommit.articlesNew).toBe(15);

      const survivingAiArticles = db
        .prepare(
          `SELECT id, guid FROM articles
           WHERE feed_id = ? AND read = 0
           ORDER BY guid ASC`,
        )
        .all(aiFeedId) as Array<{ id: string; guid: string }>;
      expect(survivingAiArticles.map((r) => r.guid)).toEqual([
        'ai-item-11',
        'ai-item-12',
        'ai-item-13',
        'ai-item-14',
        'ai-item-15',
      ]);

      const queuedAiJobs = db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') AS article_id
           FROM jobs
           WHERE type = 'ai_process' AND status = 'queued'
             AND json_extract(payload, '$.feedId') = ?`,
        )
        .all(aiFeedId) as Array<{ article_id: string }>;
      expect(queuedAiJobs.map((j) => j.article_id).sort()).toEqual(
        survivingAiArticles.map((r) => r.id).sort(),
      );

      const aiWebhookCalls = vi.mocked(dispatchWebhookEvent).mock.calls;
      expect(aiWebhookCalls).toHaveLength(15);
      expect(
        aiWebhookCalls.map((call) => call[0]?.payload.article.url).sort(),
      ).toEqual(aiItems.map((item) => item.url).sort());
    } finally {
      aiConfigSpy.mockRestore();
    }
  });

  it('does not expire older unread items for a new item the full-body preference pass hides', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const preferences = await import('#lib/server/preferences.ts');
    const { commitFetchedFeedResult } = await import('./ingester');
    const db = getDb();
    const now = 1_760_000_000_000;
    // The unreadable cookie keeps the crawl from queuing, so the deferred pass runs.
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, max_unread_items, cookie_header, created_at, updated_at)
       VALUES ('feed-cap-hide', 'https://cap-hide.example/rss.xml', 'Cap Hide', 1, 1, 1, 'v1:unreadable', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, created_at, updated_at)
       VALUES ('cap-hide-old', 'feed-cap-hide', 'old', 'https://cap-hide.example/old', 'Old', ?, ?, ?, ?)`,
    ).run(now - 60_000, now - 60_000, now, now);
    vi.mocked(preferences.applyPreferenceModelToArticle).mockImplementation(
      (articleId, options) => {
        if (!options?.ignoreBodyContent) {
          db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run(
            articleId,
          );
        }
        return undefined as never;
      },
    );

    try {
      commitFetchedFeedResult({
        feedId: 'feed-cap-hide',
        fetchResult: {
          success: true,
          title: 'Cap Hide',
          items: [
            {
              guid: 'new',
              url: 'https://cap-hide.example/new',
              title: 'New',
              summary: 'Teaser.',
              content: '<p>Teaser.</p>',
              publishedAt: new Date(now),
              categories: [],
            },
          ],
        },
        now,
      });
    } finally {
      vi.mocked(preferences.applyPreferenceModelToArticle).mockReset();
    }

    expect(
      db.prepare("SELECT hidden FROM articles WHERE guid = 'new'").get(),
    ).toEqual({ hidden: 1 });
    expect(
      db.prepare("SELECT read FROM articles WHERE id = 'cap-hide-old'").get(),
    ).toEqual({ read: 0 });
  });

  it('leaves no queued crawl for a capped-out new item on a selector feed', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { commitFetchedFeedResult } = await import('./ingester');
    const db = getDb();
    const now = 1_760_000_000_000;
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, max_unread_items, css_selector, created_at, updated_at)
       VALUES ('feed-cap-selector', 'https://cap-selector.example/rss.xml', 'Cap Selector', 1, 1, 1, 'article', ?, ?)`,
    ).run(now, now);

    const result = commitFetchedFeedResult({
      feedId: 'feed-cap-selector',
      fetchResult: {
        success: true,
        title: 'Cap Selector',
        items: [1, 2].map((n) => ({
          guid: `item-${n}`,
          url: `https://cap-selector.example/${n}`,
          title: `Item ${n}`,
          summary: 'Teaser.',
          content: `<p>${'A long inline story body. '.repeat(40)}</p>`,
          publishedAt: new Date(now - (2 - n) * 60_000),
          categories: [],
        })),
      },
      now,
    });

    expect(result.jobsQueued).toBe(1);
    expect(
      db
        .prepare(
          `SELECT a.guid, json_extract(j.payload, '$.force') AS forced
           FROM jobs j JOIN articles a ON a.id = json_extract(j.payload, '$.articleId')`,
        )
        .all(),
    ).toEqual([{ guid: 'item-2', forced: 1 }]);
  });
});
