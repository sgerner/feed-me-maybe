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

vi.mock('./fetcher', () => ({
  fetchFeed: vi.fn(),
}));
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
  getConfiguredProxyBaseUrl: () => undefined,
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

  it('waits for enrichment before queueing the first ranking score', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const originalJevApiKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'test-ranking-key';
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run(
      'feed-ai-before-jev',
      'https://example.com/ai-before-jev.rss',
      now,
      now,
    );
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const config = encrypt(JSON.stringify({ apiKey: 'fixture-key' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, enabled, api_key_encrypted, api_key_nonce, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)',
    ).run(
      'provider-ai-before-jev',
      'test-provider',
      'test-model',
      config.encrypted,
      config.nonce,
      now,
      now,
    );
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'story',
          url: 'https://example.com/ai-before-jev/story',
          title: 'A useful story',
          summary: 'A grounded summary.',
          categories: [],
        },
      ],
    });

    try {
      expect(
        (await ingestFeed({ feedId: 'feed-ai-before-jev' })).articlesNew,
      ).toBe(1);
      const counts = db
        .prepare(
          `SELECT type, COUNT(*) AS count FROM jobs
           WHERE type IN ('ai_process', 'jev_process') GROUP BY type`,
        )
        .all() as Array<{ type: string; count: number }>;
      expect(counts).toEqual([{ type: 'ai_process', count: 1 }]);
    } finally {
      if (originalJevApiKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = originalJevApiKey;
    }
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
      guid: '',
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
      db.prepare(
        "UPDATE articles SET body_origin = 'crawled' WHERE feed_id = ?",
      ).run('feed-lazy-sanitize');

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

  it('staggers crawl batches within a poll and retries transient failed crawls after cooldown while keeping permanent failures blocked', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const {
      ARTICLE_CRAWL_BATCH_STAGGER_MS,
      ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
      runDueJobs,
    } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?)',
    ).run('feed-stagger', 'https://example.com/stagger.xml', now, now);

    const items = Array.from({ length: 7 }, (_, index) => ({
      guid: `stagger-guid-${index}`,
      url: `https://example.com/stagger/${index}`,
      title: `Stagger Story ${index}`,
      summary: 'Short RSS teaser.',
      content: '<p>Short RSS teaser.</p>',
      categories: [] as string[],
    }));

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items,
    });

    const firstPoll = await ingestFeed({ feedId: 'feed-stagger', force: true });
    expect(firstPoll.success).toBe(true);
    expect(firstPoll.articlesNew).toBe(7);

    const scheduledRows = db
      .prepare(
        `SELECT scheduled_at, created_at, json_extract(payload, '$.articleId') AS article_id
         FROM jobs
         WHERE type = 'article_crawl'
         ORDER BY scheduled_at ASC, rowid ASC`,
      )
      .all() as Array<{
      scheduled_at: number;
      created_at: number;
      article_id: string;
    }>;
    expect(scheduledRows).toHaveLength(7);
    const baseScheduled = scheduledRows[0]!.scheduled_at;
    expect(scheduledRows.map((r) => r.scheduled_at - baseScheduled)).toEqual([
      0,
      0,
      0,
      ARTICLE_CRAWL_BATCH_STAGGER_MS,
      ARTICLE_CRAWL_BATCH_STAGGER_MS,
      ARTICLE_CRAWL_BATCH_STAGGER_MS,
      ARTICLE_CRAWL_BATCH_STAGGER_MS * 2,
    ]);

    // Simulate one transient failure and one permanent failure, then verify poll reconciliation
    const transientArticleId = scheduledRows[0]!.article_id;
    const permanentArticleId = scheduledRows[1]!.article_id;
    db.prepare("DELETE FROM jobs WHERE type = 'article_crawl'").run();

    const transientFailedAt = Date.now();
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES ('transient-fail', 'article_crawl', 'failed', ?, ?, 'HTTP error 503', 3, 3, ?, ?),
              ('permanent-fail', 'article_crawl', 'failed', ?, ?, 'HTTP error 404', 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: transientArticleId,
        feedId: 'feed-stagger',
      }),
      JSON.stringify({
        retryable: true,
        permanent: false,
        httpStatus: 503,
        cooldownUntil: transientFailedAt + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
      }),
      transientFailedAt,
      transientFailedAt,
      JSON.stringify({
        articleId: permanentArticleId,
        feedId: 'feed-stagger',
      }),
      JSON.stringify({
        retryable: false,
        permanent: true,
        httpStatus: 404,
      }),
      transientFailedAt - ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS * 4,
      transientFailedAt - ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS * 4,
    );

    // Poll while transient failure is still cooling down -> neither transient nor permanent re-queues
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: items.slice(0, 2),
    });
    await ingestFeed({ feedId: 'feed-stagger', force: true });
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?",
        )
        .all(transientArticleId),
    ).toEqual([{ status: 'failed' }]);
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?",
        )
        .all(permanentArticleId),
    ).toEqual([{ status: 'failed' }]);

    // Expire transient cooldown -> next poll re-queues transient article and leaves permanent failure blocked
    const expiredAt = Date.now() - ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS - 10_000;
    db.prepare(
      `UPDATE jobs SET completed_at = ?, result = ? WHERE id = 'transient-fail'`,
    ).run(
      expiredAt,
      JSON.stringify({
        retryable: true,
        permanent: false,
        httpStatus: 503,
        cooldownUntil: expiredAt + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
      }),
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: items.slice(0, 2),
    });
    await ingestFeed({ feedId: 'feed-stagger', force: true });

    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?",
        )
        .all(transientArticleId),
    ).toEqual([{ status: 'queued' }]);
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?",
        )
        .all(permanentArticleId),
    ).toEqual([{ status: 'failed' }]);

    const pubSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValueOnce({
        title: 'Stagger Story 0',
        content:
          '<p>Recovered full publisher text after transient 503 cooldown expired during poll reconciliation.</p>',
        imageUrl: undefined,
      });
    try {
      await runDueJobs({ now: Date.now() + 1_000, maxJobs: 4 });
      const upgradedContent = db
        .prepare('SELECT content FROM articles WHERE id = ?')
        .pluck()
        .get(transientArticleId) as string;
      expect(upgradedContent).toContain('Recovered full publisher text');
    } finally {
      pubSpy.mockRestore();
    }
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

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(pollOneXml, {
            headers: { 'content-type': 'application/atom+xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(pollTwoXml, {
            headers: { 'content-type': 'application/atom+xml' },
          }),
        ),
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

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(attributedEmptyDescRss, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(nestedDescRss, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
        ),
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

  it('applies GUID-matched publisher edits to feed-delivered bodies without overwriting crawled full text', async () => {
    const { commitFetchedFeedResult } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-guid-edits',
      'https://guid-edits.example/rss',
      'GUID Edits Feed',
      now,
      now,
    );

    // 1. Initial ingest of two GUID items: one full feed post, one summary teaser
    commitFetchedFeedResult({
      feedId: 'feed-guid-edits',
      startedAt: now,
      fetchResult: {
        success: true,
        title: 'GUID Edits Feed',
        items: [
          {
            guid: 'guid-full-1',
            url: 'https://guid-edits.example/posts/1',
            title: 'Draft Title v1',
            author: 'Alice',
            summary: 'Initial summary v1',
            content:
              '<p>Initial longer draft body with redundant paragraph that the author later tightens in v2.</p>',
            bodyOrigin: 'full',
            categories: ['draft'],
          },
          {
            guid: 'guid-crawled-2',
            url: 'https://guid-edits.example/posts/2',
            title: 'Teaser Post v1',
            author: 'Bob',
            summary: 'Short RSS teaser.',
            content: '<p>Short RSS teaser.</p>',
            bodyOrigin: 'summary',
            categories: ['news'],
          },
        ],
      },
    });

    // Simulate guid-crawled-2 having been upgraded by publisher full-text crawl
    const crawledBody =
      '<article><p>Complete publisher-crawled article body with comprehensive investigation details that must survive subsequent RSS polls.</p></article>';
    db.prepare(
      `UPDATE articles
       SET content = ?, body_origin = 'crawled', updated_at = ?
       WHERE guid = 'guid-crawled-2'`,
    ).run(crawledBody, now + 10);

    // 2. Subsequent poll: publisher edits guid-full-1 (shorter tightened prose + updated title) AND slightly tweaks guid-crawled-2's teaser
    commitFetchedFeedResult({
      feedId: 'feed-guid-edits',
      startedAt: now + 1_000,
      fetchResult: {
        success: true,
        title: 'GUID Edits Feed',
        items: [
          {
            guid: 'guid-full-1',
            url: 'https://guid-edits.example/posts/1',
            title: 'Published Title v2',
            author: 'Alice Chen',
            summary: 'Updated summary v2',
            content: '<p>Tightened corrected v2 body.</p>',
            bodyOrigin: 'full',
            categories: ['published'],
          },
          {
            guid: 'guid-crawled-2',
            url: 'https://guid-edits.example/posts/2',
            title: 'Teaser Post v2',
            author: 'Bob',
            summary: 'Slightly edited short RSS teaser.',
            content: '<p>Slightly edited short RSS teaser.</p>',
            bodyOrigin: 'summary',
            categories: ['news'],
          },
        ],
      },
    });

    const fullRow = db
      .prepare(
        'SELECT title, author, summary, content, body_origin, categories FROM articles WHERE guid = ?',
      )
      .get('guid-full-1');
    expect(fullRow).toEqual({
      title: 'Published Title v2',
      author: 'Alice Chen',
      summary: 'Updated summary v2',
      content: '<p>Tightened corrected v2 body.</p>',
      body_origin: 'full',
      categories: '["published"]',
    });

    const crawledRow = db
      .prepare(
        'SELECT title, summary, content, body_origin FROM articles WHERE guid = ?',
      )
      .get('guid-crawled-2');
    expect(crawledRow).toEqual({
      title: 'Teaser Post v2',
      summary: 'Slightly edited short RSS teaser.',
      content: crawledBody,
      body_origin: 'crawled',
    });
  });
});
