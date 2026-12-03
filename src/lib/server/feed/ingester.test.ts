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

  it('prevents Day-31 re-crawl storms on unread summary-only articles and retries failed crawls once cooldown expires', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { FAILED_ARTICLE_CRAWL_COOLDOWN_MS } = await import('./job-queue');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const t0 = Date.now() - 32 * 24 * 60 * 60 * 1000;

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?)',
    ).run('feed-day31', 'https://example.com/day31.xml', t0, t0);

    const items = [
      {
        guid: 'day31-completed-summary',
        url: 'https://example.com/posts/day31-1',
        title: 'Summary-Only Completed 32 Days Ago',
        summary: 'Summary text only.',
        content: '<p>Summary text only.</p>',
        categories: [],
      },
      {
        guid: 'cooldown-failed-summary',
        url: 'https://example.com/posts/cooldown-2',
        title: 'Temporarily Failed Story',
        summary: 'Summary text awaiting cooldown.',
        content: '<p>Summary text awaiting cooldown.</p>',
        categories: [],
      },
    ];

    vi.mocked(fetchFeed).mockResolvedValue({
      success: true,
      items,
    });

    await ingestFeed({ feedId: 'feed-day31', force: true });

    const completedArtId = db
      .prepare("SELECT id FROM articles WHERE guid = 'day31-completed-summary'")
      .pluck()
      .get() as string;
    const failedArtId = db
      .prepare("SELECT id FROM articles WHERE guid = 'cooldown-failed-summary'")
      .pluck()
      .get() as string;

    // Simulate: first article crawl completed 32 days ago (unchanged summary-only),
    // second article crawl failed 10 minutes ago (within cooldown).
    const tenMinsAgo = Date.now() - 10 * 60 * 1000;
    db.prepare(
      `UPDATE jobs
       SET status = 'completed', attempts = 1, completed_at = ?, scheduled_at = NULL
       WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?`,
    ).run(t0 + 1000, completedArtId);
    db.prepare(
      `UPDATE jobs
       SET status = 'failed', attempts = 2, completed_at = ?, scheduled_at = NULL, error_message = 'HTTP 503'
       WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?`,
    ).run(tenMinsAgo, failedArtId);

    // Run 30-day cleanup (Day 31+ relative to t0) and poll feed
    pruneOperationalHistory(Date.now());
    await ingestFeed({ feedId: 'feed-day31', force: true });

    // Completed summary-only marker survived cleanup -> NOT re-queued!
    // Recent failed marker is still within cooldown -> NOT re-queued yet!
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?",
        )
        .pluck()
        .get(completedArtId),
    ).toBe('completed');
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?",
        )
        .pluck()
        .get(failedArtId),
    ).toBe('failed');

    // Age failed marker past FAILED_ARTICLE_CRAWL_COOLDOWN_MS and poll again
    db.prepare(
      `UPDATE jobs SET completed_at = ?
       WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?`,
    ).run(Date.now() - FAILED_ARTICLE_CRAWL_COOLDOWN_MS - 5000, failedArtId);

    await ingestFeed({ feedId: 'feed-day31', force: true });

    const failedRows = db
      .prepare(
        "SELECT status, attempts FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?",
      )
      .all(failedArtId);
    expect(failedRows).toEqual([{ status: 'queued', attempts: 0 }]);
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?",
        )
        .pluck()
        .get(completedArtId),
    ).toBe('completed');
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

  it('updates shorter RSS retractions and link repairs in-place while preserving body_origin=crawled across repolls and Day-31 job pruning (#110, #161, #188)', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-guid-prov',
      'https://example.com/guid.xml',
      'GUID Feed',
      now,
      now,
    );

    // Initial poll: one >500-char summary-only stub (should queue crawl) and one inline full-text post (should skip crawl)
    const longSummaryOnly = 'Summary sentence from RSS description. '.repeat(
      18,
    );
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'guid-crawled-1',
          url: 'https://example.com/post-1',
          title: 'Original Headline',
          summary: longSummaryOnly.slice(0, 500),
          content: `<p>${longSummaryOnly}</p>`,
          bodyOrigin: 'summary',
          publishedAt: new Date(now - 5_000),
          categories: [],
        },
        {
          guid: 'guid-inline-2',
          url: 'https://example.com/post-2',
          title: 'Inline Edition',
          summary: 'Deck.',
          content:
            '<p>Deck plus first edition inline prose with <a href="https://example.com/broken">link</a> and extra detail that is later retracted.</p>',
          bodyOrigin: 'full',
          publishedAt: new Date(now - 4_000),
          categories: [],
        },
      ],
    });

    await ingestFeed({ feedId: 'feed-guid-prov' });

    const queuedIds = db
      .prepare(
        "SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
      )
      .pluck()
      .all() as string[];
    const post1 = db
      .prepare('SELECT id, body_origin FROM articles WHERE guid = ?')
      .get('guid-crawled-1') as { id: string; body_origin: string };
    const post2 = db
      .prepare('SELECT id, body_origin FROM articles WHERE guid = ?')
      .get('guid-inline-2') as { id: string; body_origin: string };

    expect(post1.body_origin).toBe('summary');
    expect(post2.body_origin).toBe('full');
    expect(queuedIds).toEqual([post1.id]);

    // Simulate completed full-text crawl on post1 and an un-upgraded completed marker on a 3rd unread stub
    const extractedBody = `<p>${'Full publisher article paragraph recovered by crawler. '.repeat(25)}</p>`;
    db.prepare(
      "UPDATE articles SET content = ?, body_origin = 'crawled' WHERE id = ?",
    ).run(extractedBody, post1.id);
    db.prepare(
      `UPDATE jobs
       SET status = 'completed',
           result = ?,
           created_at = ?,
           completed_at = ?
       WHERE type = 'article_crawl'`,
    ).run(
      JSON.stringify({ upgraded: true }),
      now - 40 * 86_400_000,
      now - 40 * 86_400_000,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, body_origin, read, hidden, fetched_at, created_at, updated_at)
       VALUES ('stub-durable', 'feed-guid-prov', 'guid-stub-3', 'https://example.com/post-3', 'Stub 3', 'Short stub', '<p>Short stub</p>', 'summary', 0, 0, ?, ?, ?)`,
    ).run(now - 40 * 86_400_000, now - 40 * 86_400_000, now - 40 * 86_400_000);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, created_at, completed_at)
       VALUES ('old-marker', 'article_crawl', 'completed', ?, '{}', 1, 3, ?, ?),
              ('newest-marker', 'article_crawl', 'completed', ?, '{}', 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'stub-durable',
        feedId: 'feed-guid-prov',
        cssSelector: null,
        useProxy: false,
      }),
      now - 45 * 86_400_000,
      now - 45 * 86_400_000,
      JSON.stringify({
        articleId: 'stub-durable',
        feedId: 'feed-guid-prov',
        cssSelector: null,
        useProxy: false,
      }),
      now - 35 * 86_400_000,
      now - 35 * 86_400_000,
    );

    // Day-31 operational history prune drops old-marker and post1's job, but retains newest-marker for unread stub-durable
    pruneOperationalHistory(now);
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'old-marker'").get(),
    ).toBeUndefined();
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'newest-marker'").get(),
    ).toEqual({ id: 'newest-marker' });

    // Repoll: post1 updates title without clobbering crawled body; post2 applies shorter retraction + link repair; stub-durable does NOT re-crawl
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        {
          guid: 'guid-crawled-1',
          url: 'https://example.com/post-1',
          title: 'Updated Headline After Crawl',
          summary: 'Updated short summary.',
          content: '<p>Updated short summary.</p>',
          bodyOrigin: 'summary',
          publishedAt: new Date(now - 5_000),
          categories: [],
        },
        {
          guid: 'guid-inline-2',
          url: 'https://example.com/post-2',
          title: 'Inline Edition (Corrected)',
          summary: 'Deck.',
          content:
            '<p>Deck plus corrected shorter inline prose with <a href="https://example.com/fixed">link</a>.</p>',
          bodyOrigin: 'full',
          publishedAt: new Date(now - 4_000),
          categories: [],
        },
        {
          guid: 'guid-stub-3',
          url: 'https://example.com/post-3',
          title: 'Stub 3',
          summary: 'Short stub',
          content: '<p>Short stub</p>',
          bodyOrigin: 'summary',
          publishedAt: new Date(now - 3_000),
          categories: [],
        },
      ],
    });

    await ingestFeed({ feedId: 'feed-guid-prov' });

    const updatedPost1 = db
      .prepare('SELECT title, content, body_origin FROM articles WHERE id = ?')
      .get(post1.id) as { title: string; content: string; body_origin: string };
    expect(updatedPost1.title).toBe('Updated Headline After Crawl');
    expect(updatedPost1.body_origin).toBe('crawled');
    expect(updatedPost1.content).toContain(
      'Full publisher article paragraph recovered by crawler.',
    );

    const updatedPost2 = db
      .prepare('SELECT title, content, body_origin FROM articles WHERE id = ?')
      .get(post2.id) as { title: string; content: string; body_origin: string };
    expect(updatedPost2.title).toBe('Inline Edition (Corrected)');
    expect(updatedPost2.content).toContain('https://example.com/fixed');
    expect(updatedPost2.content).not.toContain('later retracted');

    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
        )
        .pluck()
        .get(),
    ).toBe(0);
  });
});
