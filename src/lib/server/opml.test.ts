import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
vi.mock('./poller', () => ({ wakePoller: vi.fn() }));

import { exportOpml, parseOpml, importOpml } from './opml';
import { getDb } from './db';
import { createTestDb, type TestDbHandle } from './db/test-db';

let testDb: TestDbHandle;

beforeAll(() => {
  testDb = createTestDb('feed-me-maybe-opml-');
});

afterAll(() => {
  testDb.cleanup();
});

describe('parseOpml', () => {
  it('should parse simple OPML', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0">
<head><title>Test</title></head>
<body>
  <outline text="Example" type="rss" xmlUrl="https://example.com/rss"/>
</body>
</opml>`;
    const result = parseOpml(xml);
    expect(result).toHaveLength(1);
    expect(result[0].text).toBe('Example');
    expect(result[0].xmlUrl).toBe('https://example.com/rss');
  });

  it('should handle multiple outlines', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0">
<body>
  <outline text="A" type="rss" xmlUrl="https://a.com/rss"/>
  <outline text="B" type="rss" xmlUrl="https://b.com/rss"/>
</body>
</opml>`;
    const result = parseOpml(xml);
    expect(result).toHaveLength(2);
    expect(result[0].text).toBe('A');
    expect(result[1].text).toBe('B');
  });

  it('should handle single quotes', () => {
    const xml = `<outline text='Example' type='rss' xmlUrl='https://example.com/rss'/>`;
    const result = parseOpml(xml);
    expect(result).toHaveLength(1);
    expect(result[0].xmlUrl).toBe('https://example.com/rss');
  });

  it('should handle nested outlines (categories)', () => {
    const xml = `
<outline text="News">
  <outline text="BBC" type="rss" xmlUrl="https://bbc.com/rss"/>
</outline>`;
    const result = parseOpml(xml);
    expect(result).toHaveLength(1);
    expect(result[0].text).toBe('BBC');
    expect(result[0].category).toBe('News');
  });

  it('parses nested non-self-closing outlines and decodes XML entities', () => {
    const result = parseOpml(`<?xml version="1.0"?>
<opml><body><outline text="News &amp; Tech">
  <outline text="Research &quot;Daily&quot;" xmlUrl="https://feed.example/rss?a=1&amp;b=2">
    <outline text="Nested" xmlUrl="https://nested.example/rss" />
  </outline>
</outline></body></opml>`);

    expect(result).toEqual([
      {
        text: 'Research "Daily"',
        xmlUrl: 'https://feed.example/rss?a=1&b=2',
        htmlUrl: undefined,
        type: undefined,
        category: 'News & Tech',
      },
      {
        text: 'Nested',
        xmlUrl: 'https://nested.example/rss',
        htmlUrl: undefined,
        type: undefined,
        category: 'Research "Daily"',
      },
    ]);
  });

  it('should handle htmlUrl attribute', () => {
    const xml = `<outline text="BBC" type="rss" xmlUrl="https://bbc.com/rss" htmlUrl="https://bbc.com"/>`;
    const result = parseOpml(xml);
    expect(result).toHaveLength(1);
    expect(result[0].htmlUrl).toBe('https://bbc.com');
  });

  it('does not persist executable or non-HTTP htmlUrl values', () => {
    const result = importOpml(
      `<outline text="BBC" xmlUrl="https://bbc.example/rss" htmlUrl="javascript:alert(1)"/>`,
    );

    expect(result.imported).toBe(1);
    const feed = getDb()
      .prepare('SELECT site_url FROM feeds WHERE url = ?')
      .get('https://bbc.example/rss') as { site_url: string };
    expect(feed.site_url).toBe('');
  });

  it('rejects non-HTTP feed URLs in OPML', () => {
    const result = importOpml(
      `<outline text="Bad" xmlUrl="javascript:alert(1)" htmlUrl="https://safe.example"/>`,
    );

    expect(result.imported).toBe(0);
    expect(result.errors).toHaveLength(1);
  });

  it('round-trips escaped titles, URLs, site URLs, and categories', () => {
    const db = getDb();
    const now = Date.now();
    const sourceUrl = 'https://entities.example/rss?first=1&second=two';
    db.prepare(
      'INSERT INTO feeds (id, url, title, site_url, category, custom_title, poll_interval_mins, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)',
    ).run(
      'entity-round-trip',
      sourceUrl,
      'R&D "Books" <Tech>',
      'https://entities.example/?a=1&b=2',
      'News & <Research>',
      1,
      now,
      now,
    );

    const exported = exportOpml();
    db.prepare('DELETE FROM feeds WHERE id = ?').run('entity-round-trip');
    const result = importOpml(exported);
    const imported = db
      .prepare(
        'SELECT url, title, site_url, category, custom_title, poll_interval_mins, source_type FROM feeds WHERE url = ?',
      )
      .get(sourceUrl) as Record<string, string | number | null>;

    expect(result.imported).toBe(1);
    expect(result.errors).toEqual([]);
    expect(imported).toEqual({
      url: sourceUrl,
      title: 'R&D "Books" <Tech>',
      site_url: 'https://entities.example/?a=1&b=2',
      category: 'News & <Research>',
      custom_title: 1,
      poll_interval_mins: null,
      source_type: 'rss',
    });
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'feed_fetch' AND json_extract(payload, '$.feedId') = (SELECT id FROM feeds WHERE url = ?)",
        )
        .get(sourceUrl),
    ).toEqual({ status: 'queued' });
  });

  it('round-trips Reddit subscriptions as Reddit sources with a queued fetch', () => {
    const db = getDb();
    const now = Date.now();
    const originalUrl =
      'https://old.reddit.com/r/selfhosted/search?q=caprover&restrict_sr=1';
    const normalized =
      'https://www.reddit.com/r/selfhosted/search?q=caprover&restrict_sr=1';
    db.prepare(
      'INSERT INTO feeds (id, url, title, source_type, source_metadata, poll_interval_mins, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)',
    ).run(
      'reddit-round-trip',
      normalized,
      'Selfhosted search',
      'reddit',
      JSON.stringify({ originalUrl }),
      now,
      now,
    );

    const exported = exportOpml();
    db.prepare('DELETE FROM feeds WHERE id = ?').run('reddit-round-trip');
    const result = importOpml(exported);
    const imported = db
      .prepare(
        'SELECT url, source_type, source_metadata, poll_interval_mins FROM feeds WHERE url = ?',
      )
      .get(normalized) as {
      url: string;
      source_type: string;
      source_metadata: string;
      poll_interval_mins: number | null;
    };

    expect(result.imported).toBe(1);
    expect(imported.url).toBe(normalized);
    expect(imported.source_type).toBe('reddit');
    expect(JSON.parse(imported.source_metadata)).toMatchObject({
      originalUrl,
      redditKind: 'search',
      subreddit: 'selfhosted',
      query: 'caprover',
    });
    expect(imported.poll_interval_mins).toBeNull();
  });

  it('rejects private feed URLs and normalizes accepted feed URLs', () => {
    const privateResult = importOpml(
      '<outline text="Local" xmlUrl="http://127.0.0.1/private.xml"/>',
    );
    expect(privateResult.imported).toBe(0);
    expect(privateResult.errors).toHaveLength(1);

    const result = importOpml(
      '<outline text="Normalized" xmlUrl="HTTPS://NORMALIZE.EXAMPLE:443/feed/?b=2&amp;a=1#latest"/>',
    );
    expect(result.imported).toBe(1);
    expect(
      getDb()
        .prepare('SELECT url FROM feeds WHERE title = ?')
        .get('Normalized'),
    ).toEqual({ url: 'https://normalize.example/feed/?b=2&a=1' });
  });

  it('includes disabled feeds in OPML exports', () => {
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run(
      'disabled-opml-feed',
      'https://disabled-opml.example/rss',
      'Paused Source',
      now,
      now,
    );

    const exported = exportOpml();
    expect(exported).toContain('https://disabled-opml.example/rss');
    expect(exported).toContain('Paused Source');
  });

  it('preserves fmmUseProxy, fmmOpenMode, fmmEnabled, fmmPollIntervalMins, and fmmCustomTitle across OPML round-trip without locking custom_title on external OPML', () => {
    const db = getDb();
    const now = Date.now();
    const url = 'https://fmm-attrs.example/rss';
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, use_proxy, open_mode, poll_interval_mins,
        custom_title, created_at, updated_at
      ) VALUES (?, ?, ?, 0, 1, 'tab', 45, 1, ?, ?)`,
    ).run('fmm-attrs-feed', url, 'Custom Paused Proxy Feed', now, now);

    const exported = exportOpml();
    db.prepare('DELETE FROM feeds WHERE id = ?').run('fmm-attrs-feed');
    expect(importOpml(exported)).toEqual({ imported: 1, errors: [] });

    const roundTripped = db
      .prepare(
        'SELECT enabled, use_proxy, open_mode, poll_interval_mins, custom_title FROM feeds WHERE url = ?',
      )
      .get(url);
    expect(roundTripped).toEqual({
      enabled: 0,
      use_proxy: 1,
      open_mode: 'tab',
      poll_interval_mins: 45,
      custom_title: 1,
    });

    // External OPML without fmmCustomTitle="true" does not lock custom_title = 1
    const externalUrl = 'https://external-opml.example/feed.xml';
    expect(
      importOpml(
        `<outline text="External Title" type="rss" xmlUrl="${externalUrl}"/>`,
      ),
    ).toEqual({ imported: 1, errors: [] });
    expect(
      db
        .prepare('SELECT title, custom_title FROM feeds WHERE url = ?')
        .get(externalUrl),
    ).toEqual({
      title: 'External Title',
      custom_title: 0,
    });
  });

  it('preserves full-text flags, CSS rules, and Miniflux crawler/scraper_rules attributes in OPML export and import', () => {
    const db = getDb();
    const now = Date.now();
    const roundTripUrl = 'https://fulltext-opml.example/feed.xml';

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at
      ) VALUES (?, ?, ?, 1, 1, ?, ?, ?)`,
    ).run(
      'fulltext-opml-feed',
      roundTripUrl,
      'Full Text OPML Feed',
      'article .post-content, [itemprop="articleBody"]',
      now,
      now,
    );

    const exported = exportOpml();
    expect(exported).toContain('fmmFetchFullText="true"');
    expect(exported).toContain('crawler="true"');
    expect(exported).toContain(
      'fmmCssSelector="article .post-content, [itemprop=&quot;articleBody&quot;]"',
    );

    db.prepare('DELETE FROM feeds WHERE id = ?').run('fulltext-opml-feed');
    expect(importOpml(exported)).toEqual({ imported: 1, errors: [] });

    expect(
      db
        .prepare(
          'SELECT fetch_full_text, css_selector FROM feeds WHERE url = ?',
        )
        .get(roundTripUrl),
    ).toEqual({
      fetch_full_text: 1,
      css_selector: 'article .post-content, [itemprop="articleBody"]',
    });

    // Imports Miniflux OPML outlines with crawler="true" and scraper_rules
    const minifluxOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Miniflux Crawled" xmlUrl="https://miniflux-crawled.example/rss" crawler="true" scraper_rules="main .article-body" />
    <outline text="Miniflux Teaser Only" xmlUrl="https://miniflux-plain.example/rss" crawler="false" scraper_rules="div[" />
  </body>
</opml>`;
    expect(importOpml(minifluxOpml)).toEqual({ imported: 2, errors: [] });

    expect(
      db
        .prepare(
          'SELECT fetch_full_text, css_selector FROM feeds WHERE url = ?',
        )
        .get('https://miniflux-crawled.example/rss'),
    ).toEqual({
      fetch_full_text: 1,
      css_selector: 'main .article-body',
    });
    expect(
      db
        .prepare(
          'SELECT fetch_full_text, css_selector FROM feeds WHERE url = ?',
        )
        .get('https://miniflux-plain.example/rss'),
    ).toEqual({
      fetch_full_text: 0,
      css_selector: '',
    });
  });

  it('exports and round-trips Object.prototype category names without crashing', async () => {
    const { GET } = await import('../../routes/api/opml/export/+server');
    const db = getDb();
    const now = Date.now();
    const prototypeCategories = [
      'constructor',
      'toString',
      'valueOf',
      'hasOwnProperty',
      '__proto__',
    ];

    for (const [idx, category] of prototypeCategories.entries()) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        `proto-cat-${idx}`,
        `https://proto-${idx}.example/rss`,
        `Proto Feed ${category}`,
        category,
        now,
        now,
      );
    }

    const response = await GET({
      locals: { sessionId: 'sess-proto' },
    } as Parameters<typeof GET>[0]);
    expect(response.status).toBe(200);
    const exported = await response.text();
    for (const category of prototypeCategories) {
      expect(exported).toContain(`<outline text="${category}">`);
    }

    for (let idx = 0; idx < prototypeCategories.length; idx++) {
      db.prepare('DELETE FROM feeds WHERE id = ?').run(`proto-cat-${idx}`);
    }

    expect(importOpml(exported)).toEqual({
      imported: prototypeCategories.length,
      errors: [],
    });

    for (const [idx, category] of prototypeCategories.entries()) {
      expect(
        db
          .prepare('SELECT category FROM feeds WHERE url = ?')
          .get(`https://proto-${idx}.example/rss`),
      ).toEqual({ category });
    }
  });

  it('round-trips paused feed description and icon_url and rejects non-HTTP fmmIconUrl schemes', async () => {
    const { ingestFeed } = await import('./feed/ingester');
    const db = getDb();
    const now = Date.now();
    const pausedUrl = 'https://paused-meta.example/feed.xml';

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, description, site_url, icon_url, category,
        enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(
      'paused-meta-feed',
      pausedUrl,
      'Paused Metadata Feed',
      'Curated notes & "deep" dives',
      'https://paused-meta.example/',
      'https://paused-meta.example/icon.png',
      'Reading',
      now,
      now,
    );

    const exported = exportOpml();
    expect(exported).toContain(
      'description="Curated notes &amp; &quot;deep&quot; dives"',
    );
    expect(exported).toContain(
      'fmmIconUrl="https://paused-meta.example/icon.png"',
    );

    const parsed = parseOpml(exported).find((o) => o.xmlUrl === pausedUrl);
    expect(parsed).toMatchObject({
      description: 'Curated notes & "deep" dives',
      fmmIconUrl: 'https://paused-meta.example/icon.png',
      fmmEnabled: 'false',
    });

    db.prepare('DELETE FROM feeds WHERE id = ?').run('paused-meta-feed');
    expect(importOpml(exported)).toEqual({ imported: 1, errors: [] });

    const imported = db
      .prepare(
        'SELECT id, title, description, site_url, icon_url, enabled FROM feeds WHERE url = ?',
      )
      .get(pausedUrl) as {
      id: string;
      title: string;
      description: string;
      site_url: string;
      icon_url: string;
      enabled: number;
    };
    expect(imported).toMatchObject({
      title: 'Paused Metadata Feed',
      description: 'Curated notes & "deep" dives',
      site_url: 'https://paused-meta.example/',
      icon_url: 'https://paused-meta.example/icon.png',
      enabled: 0,
    });

    const ingestResult = await ingestFeed({ feedId: imported.id });
    expect(ingestResult.skipped).toBe(true);
    expect(
      db
        .prepare('SELECT description, icon_url FROM feeds WHERE id = ?')
        .get(imported.id),
    ).toEqual({
      description: 'Curated notes & "deep" dives',
      icon_url: 'https://paused-meta.example/icon.png',
    });

    // Rejects non-HTTP fmmIconUrl on insert and retains existing icon_url on update
    const unsafeInsertUrl = 'https://unsafe-icon.example/rss';
    expect(
      importOpml(
        `<outline text="Unsafe Icon" xmlUrl="${unsafeInsertUrl}" fmmIconUrl="javascript:alert(1)"/>`,
      ),
    ).toEqual({ imported: 1, errors: [] });
    expect(
      db
        .prepare('SELECT icon_url FROM feeds WHERE url = ?')
        .get(unsafeInsertUrl),
    ).toEqual({ icon_url: '' });

    expect(
      importOpml(
        `<outline text="Paused Metadata Feed" xmlUrl="${pausedUrl}" category="Reading" fmmIconUrl="data:image/svg+xml,<svg/>"/>`,
      ),
    ).toEqual({ imported: 0, errors: [] });
    expect(
      db.prepare('SELECT icon_url FROM feeds WHERE id = ?').get(imported.id),
    ).toEqual({ icon_url: 'https://paused-meta.example/icon.png' });
  });

  it('updates existing feeds on re-import, syncs queued jobs, preserves unset external fmm* settings, and skips no-op writes', async () => {
    const { wakePoller } = await import('./poller');
    const db = getDb();
    vi.mocked(wakePoller).mockClear();

    const feedUrl = 'https://reimport-sync.example/feed.xml';
    const fixedPast = 1_700_000_000_000;
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, custom_title, description, site_url, icon_url, category,
        enabled, use_proxy, fetch_full_text, css_selector, open_mode,
        poll_interval_mins, error_count, last_error, last_fetch_status,
        created_at, updated_at
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, 1, 0, 1, ?, 'app', 30, 0, '', 'success', ?, ?)`,
    ).run(
      'reimport-feed-1',
      feedUrl,
      'Locked Custom Name',
      'Existing description',
      'https://reimport-sync.example/',
      'https://reimport-sync.example/favicon.ico',
      'InitialCat',
      'article .content',
      fixedPast,
      fixedPast,
    );
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'reimport-art-1',
      'reimport-feed-1',
      'https://reimport-sync.example/post-1',
      'Searchable Post',
      fixedPast,
      fixedPast,
      fixedPast,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('reimport-ai-job', 'ai_process', 'queued', ?, 0, 3, ?),
              ('reimport-crawl-job', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'reimport-art-1',
        feedId: 'reimport-feed-1',
      }),
      fixedPast,
      JSON.stringify({
        articleId: 'reimport-art-1',
        feedId: 'reimport-feed-1',
      }),
      fixedPast,
    );

    // 1. External OPML without fmm* attributes updates category while preserving custom_title = 1,
    // locked title, description, icon_url, and all unset fmm* settings.
    const externalUpdate = importOpml(
      `<outline text="NewCat"><outline text="External Publisher Name" xmlUrl="${feedUrl}"/></outline>`,
    );
    expect(externalUpdate).toEqual({ imported: 1, errors: [] });
    expect(
      db
        .prepare(
          `SELECT title, custom_title, description, icon_url, category, enabled,
                  use_proxy, fetch_full_text, css_selector, open_mode, poll_interval_mins
           FROM feeds WHERE id = ?`,
        )
        .get('reimport-feed-1'),
    ).toEqual({
      title: 'Locked Custom Name',
      custom_title: 1,
      description: 'Existing description',
      icon_url: 'https://reimport-sync.example/favicon.ico',
      category: 'NewCat',
      enabled: 1,
      use_proxy: 0,
      fetch_full_text: 1,
      css_selector: 'article .content',
      open_mode: 'app',
      poll_interval_mins: 30,
    });
    expect(
      db
        .prepare(
          'SELECT feed_title, category FROM article_search WHERE article_id = ?',
        )
        .get('reimport-art-1'),
    ).toEqual({
      feed_title: 'Locked Custom Name',
      category: 'NewCat',
    });

    // 2. Identical no-op re-import skips UPDATE and returns imported: 0 without changing updated_at.
    const exportedSnapshot = exportOpml();
    const beforeNoop = db
      .prepare('SELECT updated_at FROM feeds WHERE id = ?')
      .get('reimport-feed-1') as { updated_at: number };
    expect(importOpml(exportedSnapshot)).toEqual({ imported: 0, errors: [] });
    const afterNoop = db
      .prepare('SELECT updated_at FROM feeds WHERE id = ?')
      .get('reimport-feed-1') as { updated_at: number };
    expect(afterNoop.updated_at).toBe(beforeNoop.updated_at);

    // 3. Disabling via OPML cancels queued article jobs (ai_process + article_crawl).
    expect(
      importOpml(
        `<outline text="NewCat"><outline text="Paused Custom" xmlUrl="${feedUrl}" fmmCustomTitle="true" fmmEnabled="false"/></outline>`,
      ),
    ).toEqual({ imported: 1, errors: [] });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE status = 'queued' AND json_extract(payload, '$.feedId') = 'reimport-feed-1'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // 4. Re-enabling and toggling use_proxy resets error fields, queues feed_fetch, and wakes poller.
    db.prepare(
      "UPDATE feeds SET error_count = 4, last_error = 'Blocked', last_fetch_status = 'error' WHERE id = ?",
    ).run('reimport-feed-1');
    vi.mocked(wakePoller).mockClear();

    expect(
      importOpml(
        `<outline text="Tech"><outline text="Recovered Feed" xmlUrl="${feedUrl}" description="Updated desc" htmlUrl="https://reimport-sync.example/blog" fmmIconUrl="https://reimport-sync.example/new.png" fmmEnabled="true" fmmUseProxy="true" fmmFetchFullText="false" fmmOpenMode="tab" fmmPollIntervalMins="60" fmmCustomTitle="false"/></outline>`,
      ),
    ).toEqual({ imported: 1, errors: [] });

    expect(wakePoller).toHaveBeenCalledTimes(1);
    expect(
      db
        .prepare(
          `SELECT title, custom_title, description, site_url, icon_url, category,
                  enabled, use_proxy, fetch_full_text, css_selector, open_mode,
                  poll_interval_mins, error_count, last_error, last_fetch_status
           FROM feeds WHERE id = ?`,
        )
        .get('reimport-feed-1'),
    ).toEqual({
      title: 'Recovered Feed',
      custom_title: 0,
      description: 'Updated desc',
      site_url: 'https://reimport-sync.example/blog',
      icon_url: 'https://reimport-sync.example/new.png',
      category: 'Tech',
      enabled: 1,
      use_proxy: 1,
      fetch_full_text: 0,
      css_selector: '',
      open_mode: 'tab',
      poll_interval_mins: 60,
      error_count: 0,
      last_error: null,
      last_fetch_status: 'never',
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'reimport-feed-1'",
        )
        .pluck()
        .get(),
    ).toBe(1);
  });

  it('deduplicates equivalent and legacy Reddit URLs during OPML import while keeping non-new listings distinct', () => {
    const db = getDb();
    const now = Date.now();

    // Seed a legacy uncanonicalized Reddit row with trailing slash
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, source_type, source_metadata, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'reddit', ?, ?, ?)`,
    ).run(
      'legacy-selfhosted',
      'https://www.reddit.com/r/selfhosted/',
      'r/selfhosted',
      'OldCat',
      JSON.stringify({ originalUrl: 'https://www.reddit.com/r/selfhosted/' }),
      now,
      now,
    );

    const duplicateRedditOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Homelab">
      <outline text="Selfhosted Bare" xmlUrl="https://reddit.com/r/selfhosted" />
      <outline text="Selfhosted Slash" xmlUrl="https://www.reddit.com/r/selfhosted/" />
      <outline text="Selfhosted RSS" xmlUrl="https://old.reddit.com/r/selfhosted.rss" />
      <outline text="Selfhosted New" xmlUrl="https://www.reddit.com/r/selfhosted/new" />
      <outline text="Selfhosted New JSON" xmlUrl="https://sh.reddit.com/r/selfhosted/new.json" />
      <outline text="Selfhosted Hot" xmlUrl="https://www.reddit.com/r/selfhosted/hot" />
      <outline text="Selfhosted Top Week" xmlUrl="https://www.reddit.com/r/selfhosted/top?t=week" />
    </outline>
  </body>
</opml>`;

    const result = importOpml(duplicateRedditOpml);
    expect(result).toEqual({ imported: 3, errors: [] });

    const selfhostedRows = db
      .prepare(
        "SELECT id, url, title, category FROM feeds WHERE source_type = 'reddit' AND category = 'Homelab' ORDER BY url",
      )
      .all();
    expect(selfhostedRows).toEqual([
      {
        id: 'legacy-selfhosted',
        url: 'https://www.reddit.com/r/selfhosted/',
        title: 'Selfhosted New JSON',
        category: 'Homelab',
      },
      {
        id: expect.any(String),
        url: 'https://www.reddit.com/r/selfhosted/hot',
        title: 'Selfhosted Hot',
        category: 'Homelab',
      },
      {
        id: expect.any(String),
        url: 'https://www.reddit.com/r/selfhosted/top?t=week',
        title: 'Selfhosted Top Week',
        category: 'Homelab',
      },
    ]);
  });

  it('runs full resume reconciliation when OPML re-enables a paused subscription', async () => {
    const { recordInteraction } = await import('./interactions');
    const { encrypt } = await import('./ai/crypto');
    const { JEV_PROCESS_JOB_TYPE } = await import('./feed/job-queue');
    const db = getDb();
    const now = Date.now();
    const t0 = now - 60_000;

    const creds = encrypt(JSON.stringify({ apiKey: 'sk-test-opml-resume' }));
    db.prepare(
      `INSERT INTO provider_configs
        (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
       VALUES ('cfg-opml-resume', 'openai', 'gpt-4o-mini', ?, ?, 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET enabled = 1, updated_at = excluded.updated_at`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', 'true', ?)
       ON CONFLICT(key) DO UPDATE SET value = 'true', updated_at = excluded.updated_at`,
    ).run(now);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('opml-pref-train', 'https://opml-train.example/rss', 'Train Feed', 1, 0, ?, ?),
              ('opml-paused-reconcile', 'https://opml-paused.example/rss', 'Paused Reconcile Feed', 0, 1, ?, ?)`,
    ).run(t0, t0, t0, t0);

    // Seed stale-scored visible article and disliked unread article on paused feed
    const longProse =
      'Comprehensive systems engineering article summary with plenty of prose for AI enrichment.';
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, content, categories, read, saved, hidden, jev_score, jev_processed_at, ranking_refreshed_at, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES
        ('opml-paused-disliked', 'opml-paused-reconcile', 'https://opml-paused.example/1', 'Crypto Token Hype Launch', ?, ?, '["crypto_hype"]', 0, 0, 0, NULL, NULL, NULL, 50, NULL, ?, ?, ?),
        ('opml-paused-visible', 'opml-paused-reconcile', 'https://opml-paused.example/2', 'Distributed Consensus Design', ?, ?, '["distributed_systems"]', 0, 0, 0, 0.88, ?, ?, 50, 77, ?, ?, ?)`,
    ).run(
      longProse,
      `<p>${longProse}</p>`,
      now - 1_000,
      t0,
      t0,
      longProse,
      `<p>${longProse}</p>`,
      t0,
      t0,
      now - 2_000,
      t0,
      t0,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES ('opml-done-jev', ?, 'completed', ?, '{"processed":true}', 1, 4, ?, ?)`,
    ).run(
      JEV_PROCESS_JOB_TYPE,
      JSON.stringify({
        articleId: 'opml-paused-visible',
        feedId: 'opml-paused-reconcile',
        backfill: true,
      }),
      t0,
      t0,
    );

    // Train negative preference on crypto_hype while opml-paused-reconcile is paused
    for (let i = 0; i < 4; i += 1) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, categories, fetched_at, created_at, updated_at)
         VALUES (?, 'opml-pref-train', ?, ?, 'Token launch spam', '["crypto_hype"]', ?, ?, ?)`,
      ).run(
        `opml-train-neg-${i}`,
        `https://opml-train.example/${i}`,
        `Crypto Token Hype ${i}`,
        now - i,
        now,
        now,
      );
      recordInteraction(`opml-train-neg-${i}`, 'thumbs_down');
    }

    const result = importOpml(
      `<outline text="Paused Reconcile Feed" type="rss" xmlUrl="https://opml-paused.example/rss" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="true" fmmCustomTitle="false"/>`,
    );
    expect(result).toEqual({ imported: 1, errors: [] });

    // Disliked unread item hidden synchronously; visible stale item cleared and queued for crawl, AI, refresh, and feed_fetch
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('opml-paused-disliked'),
    ).toEqual({ hidden: 1 });
    expect(
      db
        .prepare('SELECT jev_score, combined_score FROM articles WHERE id = ?')
        .get('opml-paused-visible'),
    ).toEqual({ jev_score: null, combined_score: null });
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('opml-paused-visible'),
    ).toEqual({ article_id: 'opml-paused-visible' });

    const queuedTypes = (
      db
        .prepare(
          `SELECT type FROM jobs
           WHERE status = 'queued'
             AND (
               json_extract(payload, '$.feedId') = 'opml-paused-reconcile'
               OR json_extract(payload, '$.articleId') = 'opml-paused-visible'
             )
           ORDER BY type`,
        )
        .all() as Array<{ type: string }>
    ).map((r) => r.type);
    expect(queuedTypes).toEqual(['ai_process', 'article_crawl', 'feed_fetch']);

    db.prepare(
      "UPDATE app_settings SET value = 'false' WHERE key = 'ai_enabled'",
    ).run();
  });

  it('preserves fetched publisher titles on pre-fetch OPML backup re-imports and keeps categories on flat external OPML imports', async () => {
    const { commitFetchedFeedResult } = await import('./feed/ingester');
    const { searchArticles } = await import('./search');
    const db = getDb();
    const now = Date.now();
    const feedUrl = 'https://prefetch-backup.example/feed.xml';

    // 1. Add subscription before first fetch (title is empty, custom_title = 0) and export pre-fetch backup
    db.prepare(
      `INSERT INTO feeds (id, url, title, custom_title, category, enabled, created_at, updated_at)
       VALUES ('prefetch-feed', ?, '', 0, 'Security', 1, ?, ?)`,
    ).run(feedUrl, now, now);

    const preFetchBackup = exportOpml();
    expect(preFetchBackup).toContain(`text="${feedUrl}"`);
    expect(preFetchBackup).toContain('fmmCustomTitle="false"');

    // 2. Ingester fetches publisher title and an article -> updates feeds.title and article_search
    commitFetchedFeedResult({
      feedId: 'prefetch-feed',
      customTitle: false,
      startedAt: now + 1_000,
      fetchResult: {
        success: true,
        title: 'Fetched Security Journal',
        description: 'Deep security research',
        link: 'https://prefetch-backup.example/',
        items: [
          {
            guid: 'sec-1',
            url: 'https://prefetch-backup.example/advisory-1',
            title: 'Kernel Sandbox Hardening',
            summary: 'Isolation primitives overview',
            content: '<p>Isolation primitives overview</p>',
            categories: ['kernel'],
          },
        ],
      },
    });

    expect(
      db
        .prepare('SELECT title, category FROM feeds WHERE id = ?')
        .get('prefetch-feed'),
    ).toEqual({
      title: 'Fetched Security Journal',
      category: 'Security',
    });

    // 3. Re-importing the pre-fetch OPML backup preserves the fetched publisher title and FTS5 feed_title
    expect(importOpml(preFetchBackup)).toEqual({ imported: 0, errors: [] });
    // Even when another attribute changes on the pre-fetch backup outline, fetched title is preserved
    const toggledPreFetchBackup = preFetchBackup.replace(
      'fmmUseProxy="false"',
      'fmmUseProxy="true"',
    );
    expect(importOpml(toggledPreFetchBackup)).toEqual({
      imported: 1,
      errors: [],
    });
    expect(
      db
        .prepare('SELECT title, custom_title, category FROM feeds WHERE id = ?')
        .get('prefetch-feed'),
    ).toEqual({
      title: 'Fetched Security Journal',
      custom_title: 0,
      category: 'Security',
    });
    expect(
      db
        .prepare(
          `SELECT feed_title, category FROM article_search
           WHERE article_id = (SELECT id FROM articles WHERE feed_id = 'prefetch-feed')`,
        )
        .get(),
    ).toEqual({
      feed_title: 'Fetched Security Journal',
      category: 'Security ["kernel"]',
    });

    // 4. Flat external OPML without folder hierarchy or category attribute preserves existing category & FTS5 category: hits
    const flatExternalOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="${feedUrl}" type="rss" xmlUrl="${feedUrl}" htmlUrl="https://prefetch-backup.example/news" />
  </body>
</opml>`;
    expect(importOpml(flatExternalOpml)).toEqual({ imported: 1, errors: [] });
    expect(
      db
        .prepare('SELECT title, category, site_url FROM feeds WHERE id = ?')
        .get('prefetch-feed'),
    ).toEqual({
      title: 'Fetched Security Journal',
      category: 'Security',
      site_url: 'https://prefetch-backup.example/news',
    });
    const categoryHits = searchArticles({ query: 'category:Security Kernel' });
    expect(
      categoryHits.articles.some((r) => r.title === 'Kernel Sandbox Hardening'),
    ).toBe(true);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM article_search WHERE article_search MATCH 'category:Security'",
        )
        .pluck()
        .get(),
    ).toBeGreaterThanOrEqual(1);

    // 5. Uncategorized Feed Me Maybe full backup outline still clears category (round-trip parity)
    const uncategorizedFmmBackup = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0">
  <body>
    <outline text="Fetched Security Journal" type="rss" xmlUrl="${feedUrl}" fmmEnabled="true" fmmUseProxy="true" fmmFetchFullText="false" fmmCustomTitle="false"/>
  </body>
</opml>`;
    expect(importOpml(uncategorizedFmmBackup)).toEqual({
      imported: 1,
      errors: [],
    });
    expect(
      db
        .prepare('SELECT category FROM feeds WHERE id = ?')
        .get('prefetch-feed'),
    ).toEqual({ category: '' });
  });
});
