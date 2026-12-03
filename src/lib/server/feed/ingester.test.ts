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
        'UPDATE articles SET content_extracted = 1 WHERE feed_id = ?',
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

  it('reconciles JSON Feed edits, external_url, author, categories, and thumbnails while preserving omitted URLs', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { attachLazySanitizedBodies } =
      await vi.importActual<typeof import('./fetcher')>('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-json-edits', 'https://example.com/feed.json', 'rss', now, now);

    // Poll 1: initial JSON Feed item
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        attachLazySanitizedBodies(
          {
            guid: 'json-item-1',
            url: 'https://example.com/notes/1',
            externalUrl: 'https://typo.example.org/post',
            imageUrl: 'https://cdn.example.com/thumb-v1.jpg',
            title: 'Linkblog Note',
            author: 'Ada Lovelace',
            categories: ['draft'],
          },
          {
            rawSummary: 'Initial JSON summary',
            summaryBase: 'https://example.com/notes/1',
            rawContent: '<p>Initial JSON content_html body with typo.</p>',
            contentBase: 'https://example.com/notes/1',
          },
        ),
      ],
    });
    expect((await ingestFeed({ feedId: 'feed-json-edits' })).articlesNew).toBe(
      1,
    );

    // Poll 2: in-place JSON Feed edit across body, summary, external_url, image_url, author, and categories
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        attachLazySanitizedBodies(
          {
            guid: 'json-item-1',
            url: 'https://example.com/notes/1',
            externalUrl: 'https://fixed.example.org/post',
            imageUrl: 'https://cdn.example.com/thumb-v2.jpg',
            title: 'Linkblog Note (Updated)',
            author: 'Grace Hopper',
            categories: ['compilers', 'history'],
          },
          {
            rawSummary: 'Updated JSON summary',
            summaryBase: 'https://example.com/notes/1',
            rawContent: '<p>Updated JSON body.</p>',
            contentBase: 'https://example.com/notes/1',
          },
        ),
      ],
    });
    expect((await ingestFeed({ feedId: 'feed-json-edits' })).articlesNew).toBe(
      0,
    );

    const updated = db
      .prepare(
        'SELECT id, title, author, summary, content, image_url, external_url, categories FROM articles WHERE guid = ?',
      )
      .get('json-item-1') as {
      id: string;
      title: string;
      author: string;
      summary: string;
      content: string;
      image_url: string;
      external_url: string;
      categories: string;
    };
    expect(updated).toMatchObject({
      title: 'Linkblog Note (Updated)',
      author: 'Grace Hopper',
      summary: 'Updated JSON summary',
      content: '<p>Updated JSON body.</p>',
      image_url: 'https://cdn.example.com/thumb-v2.jpg',
      external_url: 'https://fixed.example.org/post',
      categories: '["compilers","history"]',
    });
    expect(
      db
        .prepare(
          "SELECT article_id FROM article_search WHERE article_search MATCH 'Hopper AND compilers'",
        )
        .all(),
    ).toEqual([{ article_id: updated.id }]);

    // Poll 3: repolled item omits imageUrl, externalUrl, author, and categories -> existing values stay intact
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        attachLazySanitizedBodies(
          {
            guid: 'json-item-1',
            url: 'https://example.com/notes/1',
            title: 'Linkblog Note (Updated)',
            categories: [],
          },
          {
            rawSummary: 'Updated JSON summary',
            summaryBase: 'https://example.com/notes/1',
            rawContent: '<p>Updated JSON body.</p>',
            contentBase: 'https://example.com/notes/1',
          },
        ),
      ],
    });
    await ingestFeed({ feedId: 'feed-json-edits' });

    const afterOmittedPoll = db
      .prepare(
        'SELECT author, image_url, external_url, categories FROM articles WHERE id = ?',
      )
      .get(updated.id);
    expect(afterOmittedPoll).toEqual({
      author: 'Grace Hopper',
      image_url: 'https://cdn.example.com/thumb-v2.jpg',
      external_url: 'https://fixed.example.org/post',
      categories: '["compilers","history"]',
    });

    // Poll 4 & 5: oversized author edit on populated GUID match is capped to 512 chars and idempotent on repolls
    const oversizedEditedAuthor = `Margaret Hamilton ${'x'.repeat(600)}`;
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        attachLazySanitizedBodies(
          {
            guid: 'json-item-1',
            url: 'https://example.com/notes/1',
            title: 'Linkblog Note (Updated)',
            author: oversizedEditedAuthor,
            categories: ['compilers', 'history'],
          },
          {
            rawSummary: 'Updated JSON summary',
            summaryBase: 'https://example.com/notes/1',
            rawContent: '<p>Updated JSON body.</p>',
            contentBase: 'https://example.com/notes/1',
          },
        ),
      ],
    });
    await ingestFeed({ feedId: 'feed-json-edits' });
    const afterOversizedPoll = db
      .prepare('SELECT author, updated_at FROM articles WHERE id = ?')
      .get(updated.id) as { author: string; updated_at: number };
    expect(afterOversizedPoll.author).toBe(oversizedEditedAuthor.slice(0, 512));

    db.prepare('UPDATE articles SET updated_at = 12345 WHERE id = ?').run(
      updated.id,
    );
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        attachLazySanitizedBodies(
          {
            guid: 'json-item-1',
            url: 'https://example.com/notes/1',
            title: 'Linkblog Note (Updated)',
            author: oversizedEditedAuthor,
            categories: ['compilers', 'history'],
          },
          {
            rawSummary: 'Updated JSON summary',
            summaryBase: 'https://example.com/notes/1',
            rawContent: '<p>Updated JSON body.</p>',
            contentBase: 'https://example.com/notes/1',
          },
        ),
      ],
    });
    await ingestFeed({ feedId: 'feed-json-edits' });
    expect(
      db
        .prepare('SELECT updated_at FROM articles WHERE id = ?')
        .pluck()
        .get(updated.id),
    ).toBe(12345);
  });

  it('runs auto-hide preference checks on GUID metadata and body edits before queueing crawl, AI, or Jev jobs', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { ingestFeed } = await import('./ingester');
    const { applyPreferenceModelToArticle } =
      await import('#lib/server/preferences.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const originalJevApiKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'test-jev-key';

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
      // Poll 1: clean article with longer body than summary so crawl is not queued initially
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

      // Poll 2:
      // - meta-hide-1 gets a title-only edit ("[Sponsored]") without changing content
      // - body-hide-2 gets a categories + shortened teaser edit (which would otherwise queue crawl + AI/Jev)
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

      // Auto-hidden edits must skip crawl, AI, and Jev queues
      const queuedJobs = db
        .prepare(
          "SELECT type, status FROM jobs WHERE type IN ('article_crawl', 'ai_process', 'jev_process')",
        )
        .all();
      expect(queuedJobs).toEqual([]);
    } finally {
      vi.mocked(applyPreferenceModelToArticle).mockReset();
      if (originalJevApiKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = originalJevApiKey;
    }
  });

  it('preserves crawled publisher text across repolls and 30-day job pruning, allows edits after failed/unchanged crawls, and resets content_extracted on longer feed upgrades', async () => {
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

    // Poll 1: ingest 3 truncated feed items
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
      ],
    });
    expect(
      (await ingestFeed({ feedId: 'feed-crawl-preserve' })).articlesNew,
    ).toBe(3);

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
          .prepare('SELECT content_extracted FROM articles WHERE id = ?')
          .pluck()
          .get(idByGuid['crawled-ok']),
      ).toBe(1);

      // Simulate legacy row upgraded before content_extracted existed (content_extracted = 0 in DB, upgraded = true in jobs)
      db.prepare('UPDATE articles SET content_extracted = 0 WHERE id = ?').run(
        idByGuid['crawled-ok'],
      );

      // Poll 2: publisher edits teasers on all 3 items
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
        ],
      });
      await ingestFeed({ feedId: 'feed-crawl-preserve' });

      // Crawled article keeps extracted body + crawled image_url while updating summary;
      // failed and unchanged crawls accept in-place feed body edits!
      expect(
        db
          .prepare(
            'SELECT summary, content, image_url FROM articles WHERE id = ?',
          )
          .get(idByGuid['crawled-ok']),
      ).toEqual({
        summary: 'Teaser v2 edited.',
        content:
          '<p>Extracted full publisher article prose with complete analysis and details.</p>',
        image_url: 'https://example.com/crawled-hero.jpg',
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

      // Prune jobs after 31 days: pruneOperationalHistory backfills content_extracted = 1 before deleting job
      const thirtyOneDaysMs = 31 * 24 * 60 * 60 * 1000;
      pruneOperationalHistory(now + 10 + thirtyOneDaysMs);
      expect(
        db
          .prepare("SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl'")
          .pluck()
          .get(),
      ).toBe(0);
      expect(
        db
          .prepare('SELECT content_extracted FROM articles WHERE id = ?')
          .pluck()
          .get(idByGuid['crawled-ok']),
      ).toBe(1);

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

      // Poll 4: feed later publishes a genuinely longer full-text body (> +50 chars and longer plain text) -> upgrades & resets content_extracted = 0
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
          .prepare(
            'SELECT content, content_extracted FROM articles WHERE id = ?',
          )
          .get(idByGuid['crawled-ok']),
      ).toEqual({
        content: longerFeedBody,
        content_extracted: 0,
      });

      // Poll 5: subsequent shorter feed edit now applies since content is feed-sourced (content_extracted = 0)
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
});
