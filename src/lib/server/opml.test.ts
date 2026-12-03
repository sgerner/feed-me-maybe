import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
vi.mock('./poller', () => ({ wakePoller: vi.fn() }));

import {
  exportOpml,
  parseOpml,
  importOpml,
  importOpmlDetailed,
  OpmlValidationError,
  parseMinifluxRemoveSelector,
  redactUrlCredentials,
} from './opml';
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
    expect(importOpml(exported)).toEqual({
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 5,
      errors: [],
    });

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
    ).toEqual({
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 0,
      errors: [],
    });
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
    expect(importOpml(exported)).toEqual({
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 7,
      errors: [],
    });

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
    expect(importOpml(minifluxOpml)).toEqual({
      imported: 2,
      added: 2,
      updated: 0,
      unchanged: 0,
      errors: [],
    });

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
      added: prototypeCategories.length,
      updated: 0,
      unchanged: 10,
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
    expect(importOpml(exported)).toEqual({
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 15,
      errors: [],
    });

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
    ).toEqual({
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 0,
      errors: [],
    });
    expect(
      db
        .prepare('SELECT icon_url FROM feeds WHERE url = ?')
        .get(unsafeInsertUrl),
    ).toEqual({ icon_url: '' });

    expect(
      importOpml(
        `<outline text="Paused Metadata Feed" xmlUrl="${pausedUrl}" category="Reading" fmmIconUrl="data:image/svg+xml,<svg/>"/>`,
      ),
    ).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 1,
      errors: [],
    });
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
    expect(externalUpdate).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
    });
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
    const totalFeedsBeforeNoop = Number(
      db.prepare('SELECT COUNT(*) FROM feeds').pluck().get(),
    );
    const beforeNoop = db
      .prepare('SELECT updated_at FROM feeds WHERE id = ?')
      .get('reimport-feed-1') as { updated_at: number };
    expect(importOpml(exportedSnapshot)).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: totalFeedsBeforeNoop,
      errors: [],
    });
    const afterNoop = db
      .prepare('SELECT updated_at FROM feeds WHERE id = ?')
      .get('reimport-feed-1') as { updated_at: number };
    expect(afterNoop.updated_at).toBe(beforeNoop.updated_at);

    // 3. Disabling via OPML cancels queued article jobs (ai_process + article_crawl).
    expect(
      importOpml(
        `<outline text="NewCat"><outline text="Paused Custom" xmlUrl="${feedUrl}" fmmCustomTitle="true" fmmEnabled="false"/></outline>`,
      ),
    ).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
    });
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
    ).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
    });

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
    expect(result).toEqual({
      imported: 3,
      added: 2,
      updated: 1,
      unchanged: 0,
      errors: [],
    });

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

  it('preserves existing category and article_search.category on flat third-party re-import while clearing top-level full FMM backup and explicit empty category', () => {
    const db = getDb();
    const now = Date.now();
    const feedUrl = 'https://flat-preserve.example/rss.xml';

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, custom_title, category, enabled, use_proxy,
        fetch_full_text, created_at, updated_at
      ) VALUES (?, ?, ?, 0, ?, 1, 0, 0, ?, ?)`,
    ).run(
      'flat-preserve-feed',
      feedUrl,
      'Original Title',
      'Curated Folder',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, categories, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'flat-preserve-art',
      'flat-preserve-feed',
      'https://flat-preserve.example/post-1',
      'Curated Post',
      'TagOne',
      now,
      now,
      now,
    );

    // 1. Flat third-party OPML re-import with identical title is a no-op (unchanged) and preserves category
    expect(
      importOpml(
        `<opml version="2.0"><body><outline text="Original Title" type="rss" xmlUrl="${feedUrl}"/></body></opml>`,
      ),
    ).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 1,
      errors: [],
    });

    // 2. Flat third-party OPML re-import with updated title updates title but keeps feeds.category and article_search.category intact
    expect(
      importOpml(
        `<opml version="2.0"><body><outline text="Renamed Third-Party Title" type="rss" xmlUrl="${feedUrl}"/></body></opml>`,
      ),
    ).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
    });
    expect(
      db
        .prepare('SELECT title, category FROM feeds WHERE id = ?')
        .get('flat-preserve-feed'),
    ).toEqual({
      title: 'Renamed Third-Party Title',
      category: 'Curated Folder',
    });
    expect(
      db
        .prepare(
          'SELECT feed_title, category FROM article_search WHERE article_id = ?',
        )
        .get('flat-preserve-art'),
    ).toEqual({
      feed_title: 'Renamed Third-Party Title',
      category: 'Curated Folder TagOne',
    });

    // 3. Top-level full Feed Me Maybe backup outline clears feeds.category to '' (Unsorted)
    expect(
      importOpml(
        `<opml version="1.0"><body><outline text="Renamed Third-Party Title" type="rss" xmlUrl="${feedUrl}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false"/></body></opml>`,
      ),
    ).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
    });
    expect(
      db
        .prepare('SELECT category FROM feeds WHERE id = ?')
        .get('flat-preserve-feed'),
    ).toEqual({ category: '' });
    expect(
      db
        .prepare('SELECT category FROM article_search WHERE article_id = ?')
        .get('flat-preserve-art'),
    ).toEqual({ category: 'TagOne' });

    // Restore folder, then verify explicit empty category="" attribute also clears category
    db.prepare('UPDATE feeds SET category = ? WHERE id = ?').run(
      'Restored Folder',
      'flat-preserve-feed',
    );
    expect(
      importOpml(
        `<opml version="2.0"><body><outline text="Renamed Third-Party Title" xmlUrl="${feedUrl}" category=""/></body></opml>`,
      ),
    ).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
    });
    expect(
      db
        .prepare('SELECT category FROM feeds WHERE id = ?')
        .get('flat-preserve-feed'),
    ).toEqual({ category: '' });
  });

  it('rejects broken XML, RSS/Atom/JSON feeds, HTML pages, and empty OPML files with actionable OpmlValidationError messages', () => {
    const invalidInputs: Array<[string, RegExp]> = [
      ['   ', /empty/i],
      [
        '<opml><body><outline text="Unclosed" xmlUrl="https://a.example/rss"></body></opml>',
        /not valid XML/i,
      ],
      [
        '<opml><body><outline text="Broken quote xmlUrl="https://a.example/rss"/></body></opml>',
        /not valid XML/i,
      ],
      [
        '<opml><body><outline text="Unescaped & ampersand" xmlUrl="https://a.example/rss"/></body></opml>',
        /not valid XML/i,
      ],
      [
        '<?xml version="1.0"?><rss version="2.0"><channel><title>Single Feed</title></channel></rss>',
        /single RSS or Atom feed.*Add feed/i,
      ],
      [
        '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Feed</title></feed>',
        /single RSS or Atom feed.*Add feed/i,
      ],
      [
        '{"version":"https://jsonfeed.org/version/1.1","title":"JSON Feed","items":[]}',
        /single JSON Feed.*Add feed/i,
      ],
      [
        '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Blog</title></head><body>Hello</body></html>',
        /HTML web page.*opml/i,
      ],
      [
        '<html><body><a href="https://example.com/rss">Subscribe</a></body></html>',
        /HTML web page.*opml/i,
      ],
      [
        '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>',
        /not an OPML subscription list/i,
      ],
      [
        '<opml version="2.0"><head><title>Empty</title></head><body></body></opml>',
        /No feed subscriptions were found/i,
      ],
      [
        '<opml version="2.0"><body><outline text="Empty Folder"/></body></opml>',
        /No feed subscriptions were found/i,
      ],
    ];

    for (const [input, expectedPattern] of invalidInputs) {
      let caught: unknown;
      try {
        importOpml(input);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OpmlValidationError);
      expect((caught as Error).message).toMatch(expectedPattern);
    }
  });

  it('calls reconcileResumedFeeds when OPML transitions feeds.enabled from 0 to 1, clearing stale jev_score and queueing crawl and refresh work', () => {
    const db = getDb();
    const baseNow = Date.now();
    const pausedTime = baseNow - 60_000;
    const feedbackTime = baseNow - 10_000;
    const resumeFeedUrl = 'https://resume-opml.example/feed.xml';

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, fetch_full_text, created_at, updated_at
      ) VALUES (?, ?, ?, 0, 1, ?, ?)`,
    ).run(
      'resume-opml-feed',
      resumeFeedUrl,
      'Paused Crawled Feed',
      pausedTime,
      pausedTime,
    );

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, read, saved,
        jev_score, jev_processed_at, combined_score, heuristic_score,
        fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 82, ?, 78, 60, ?, ?, ?)`,
    ).run(
      'resume-opml-article',
      'resume-opml-feed',
      'https://resume-opml.example/post-1',
      'Missed Post While Paused',
      'Short teaser summary',
      '<p>Short teaser summary</p>',
      pausedTime,
      pausedTime,
      pausedTime,
      pausedTime,
    );

    // Record user ranking feedback newer than jev_processed_at so jev_score is stale
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'feedback-anchor-article',
      'resume-opml-feed',
      'https://resume-opml.example/anchor',
      'Anchor',
      pausedTime,
      pausedTime,
      pausedTime,
    );
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, 'thumbs_up', ?, '{}')`,
    ).run('resume-opml-feedback-1', 'feedback-anchor-article', feedbackTime);

    const result = importOpml(
      `<opml version="1.0"><body><outline text="Paused Crawled Feed" type="rss" xmlUrl="${resumeFeedUrl}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="true" fmmCustomTitle="false"/></body></opml>`,
    );
    expect(result).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
    });

    const refreshedArticle = db
      .prepare(
        'SELECT jev_score, jev_processed_at, combined_score FROM articles WHERE id = ?',
      )
      .get('resume-opml-article') as {
      jev_score: number | null;
      jev_processed_at: number | null;
      combined_score: number | null;
    };
    expect(refreshedArticle.jev_score).toBeNull();
    expect(refreshedArticle.jev_processed_at).toBeNull();

    const queuedRefresh = db
      .prepare(
        'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
      )
      .get('resume-opml-article');
    expect(queuedRefresh).toEqual({ article_id: 'resume-opml-article' });

    const crawlJobCount = db
      .prepare(
        "SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'resume-opml-article'",
      )
      .pluck()
      .get();
    expect(crawlJobCount).toBe(1);

    const fetchJobCount = db
      .prepare(
        "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'resume-opml-feed' AND json_extract(payload, '$.force') = 1",
      )
      .pluck()
      .get();
    expect(fetchJobCount).toBe(1);
  });

  it('preserves fetched publisher titles on pre-fetch fallback URL re-imports, inherits folder over empty nested category="", and skips resume reconciliation if re-disabled in the same OPML', () => {
    const db = getDb();
    const now = Date.now();
    const fallbackFeedUrl = 'https://fallback-title.example/feed.xml';

    // 1. New non-custom-title feed whose outline text is just its URL stores empty title so first fetch populates publisher title
    expect(
      importOpml(
        `<opml version="1.0"><body><outline text="Tech"><outline text="${fallbackFeedUrl}" xmlUrl="${fallbackFeedUrl}" category="" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false"/></outline></body></opml>`,
      ),
    ).toEqual({
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 0,
      errors: [],
    });

    const inserted = db
      .prepare(
        'SELECT id, title, custom_title, category FROM feeds WHERE url = ?',
      )
      .get(fallbackFeedUrl) as {
      id: string;
      title: string;
      custom_title: number;
      category: string;
    };
    expect(inserted).toEqual({
      id: expect.any(String),
      title: '',
      custom_title: 0,
      category: 'Tech',
    });

    // Simulate ingester populating real publisher title and indexing an article
    db.prepare('UPDATE feeds SET title = ? WHERE id = ?').run(
      'Fetched Security Journal',
      inserted.id,
    );
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'fallback-title-article',
      inserted.id,
      'https://fallback-title.example/post-1',
      'Kernel Advisory',
      now,
      now,
      now,
    );

    // 2. Re-importing pre-fetch FMM backup (text === xmlUrl, fmmCustomTitle="false") preserves Fetched Security Journal
    expect(
      importOpml(
        `<opml version="1.0"><body><outline text="Tech"><outline text="${fallbackFeedUrl}" type="rss" xmlUrl="${fallbackFeedUrl}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false"/></outline></body></opml>`,
      ),
    ).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 1,
      errors: [],
    });

    // 3. Re-importing flat external OPML with URL fallback text also preserves Fetched Security Journal
    expect(
      importOpml(
        `<opml version="2.0"><body><outline text="https://FALLBACK-TITLE.EXAMPLE:443/feed.xml" xmlUrl="${fallbackFeedUrl}"/></body></opml>`,
      ),
    ).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 1,
      errors: [],
    });

    expect(
      db
        .prepare('SELECT title, category FROM feeds WHERE id = ?')
        .get(inserted.id),
    ).toEqual({
      title: 'Fetched Security Journal',
      category: 'Tech',
    });
    expect(
      db
        .prepare('SELECT feed_title FROM article_search WHERE article_id = ?')
        .get('fallback-title-article'),
    ).toEqual({
      feed_title: 'Fetched Security Journal',
    });

    // 4. Duplicate outlines in one OPML that enable then re-disable a paused feed do not leave queued resume work
    const flipUrl = 'https://flip-resume.example/rss.xml';
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, fetch_full_text, created_at, updated_at
      ) VALUES (?, ?, ?, 0, 1, ?, ?)`,
    ).run('flip-resume-feed', flipUrl, 'Flip Feed', now - 30_000, now - 30_000);
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'Teaser', '<p>Teaser</p>', ?, ?, ?)`,
    ).run(
      'flip-resume-article',
      'flip-resume-feed',
      'https://flip-resume.example/p1',
      'Flip Post',
      now - 30_000,
      now - 30_000,
      now - 30_000,
    );

    const flipSummary = importOpmlDetailed(
      `<opml version="1.0"><body>
        <outline text="Flip Feed" xmlUrl="${flipUrl}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="true" fmmCustomTitle="false"/>
        <outline text="Flip Feed" xmlUrl="${flipUrl}" fmmEnabled="false" fmmUseProxy="false" fmmFetchFullText="true" fmmCustomTitle="false"/>
      </body></opml>`,
    );
    expect(flipSummary.updatedFeeds).toEqual([
      {
        id: 'flip-resume-feed',
        enabled: false,
        title: 'Flip Feed',
        openMode: null,
      },
    ]);
    const flipCrawlCount = db
      .prepare(
        "SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'flip-resume-article'",
      )
      .pluck()
      .get();
    expect(flipCrawlCount).toBe(0);
  });

  it('imports Basic Auth xmlUrl credentials and FreshRSS user-agent/cookie attributes encrypted, while exporting only fmmUserAgent and omitting all secrets', async () => {
    const { revealFeedSecret } = await import('./feed-auth');
    const db = getDb();
    const memberCreds = ['member%40site.test', 's3cr3t%3Apass'].join(':');
    const ssrfCreds = ['admin', 'leak-me-not'].join(':');

    const freshRssOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0" xmlns:frss="https://freshrss.org/opml">
  <body>
    <outline
      text="Private Members Feed"
      type="rss"
      xmlUrl="https://${memberCreds}@private-opml.example/feed.xml"
      frss:CURLOPT_USERAGENT="FreshRSS-Compat/1.2"
      frss:CURLOPT_COOKIE="sid=cookie-secret-123; paid=1"
    />
    <outline
      text="Private SSRF Attempt"
      type="rss"
      xmlUrl="http://${ssrfCreds}@127.0.0.1/internal.xml"
    />
  </body>
</opml>`;

    const importRes = importOpml(freshRssOpml);
    expect(importRes).toMatchObject({
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 0,
    });
    expect(importRes.errors).toHaveLength(1);
    expect(importRes.errors[0]).not.toContain('leak-me-not');
    expect(importRes.errors[0]).not.toContain('admin');

    const stored = db
      .prepare(
        'SELECT url, auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE url = ?',
      )
      .get('https://private-opml.example/feed.xml') as {
      url: string;
      auth_username: string;
      auth_password: string;
      cookie_header: string;
      user_agent: string;
    };

    expect(stored.url).toBe('https://private-opml.example/feed.xml');
    expect(stored.auth_username).toBe('member@site.test');
    expect(stored.auth_password.startsWith('v1:')).toBe(true);
    expect(stored.auth_password).not.toContain('s3cr3t:pass');
    expect(revealFeedSecret(stored.auth_password)).toBe('s3cr3t:pass');
    expect(stored.cookie_header.startsWith('v1:')).toBe(true);
    expect(stored.cookie_header).not.toContain('cookie-secret-123');
    expect(revealFeedSecret(stored.cookie_header)).toBe(
      'sid=cookie-secret-123; paid=1',
    );
    expect(stored.user_agent).toBe('FreshRSS-Compat/1.2');

    // Export writes non-secret fmmUserAgent and omits all usernames, passwords, and cookies
    const exported = exportOpml();
    expect(exported).toContain(
      'xmlUrl="https://private-opml.example/feed.xml"',
    );
    expect(exported).toContain('fmmUserAgent="FreshRSS-Compat/1.2"');
    expect(exported).not.toContain('member@site.test');
    expect(exported).not.toContain('member%40site.test');
    expect(exported).not.toContain('s3cr3t');
    expect(exported).not.toContain('cookie-secret-123');
    expect(exported).not.toContain('CURLOPT_COOKIE');
    expect(exported).not.toContain('v1:');

    // Re-importing exported OPML preserves fmmUserAgent without secrets
    db.prepare('DELETE FROM feeds WHERE url = ?').run(
      'https://private-opml.example/feed.xml',
    );
    expect(importOpml(exported).errors).toEqual([]);
    expect(
      db
        .prepare(
          'SELECT auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE url = ?',
        )
        .get('https://private-opml.example/feed.xml'),
    ).toEqual({
      auth_username: '',
      auth_password: '',
      cookie_header: '',
      user_agent: 'FreshRSS-Compat/1.2',
    });
  });

  it('never leaks usernames, passwords, cookies, ciphertexts, or legacy URL credentials in GET /api/opml/export responses', async () => {
    const { GET: exportOpmlGet } =
      await import('../../routes/api/opml/export/+server');
    const { protectFeedSecret } = await import('./feed-auth');
    const db = getDb();
    const now = Date.now();
    const legacyUrlCreds = ['legacy-user', 'legacy-pass'].join(':');
    const siteUrlCreds = ['site-user', 'site-pass'].join(':');
    const redditUrlCreds = ['reddit-user', 'reddit-pass'].join(':');
    const titleUrlCreds = ['title-user', 'title-pass'].join(':');

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, site_url, category, source_type, source_metadata,
        auth_username, auth_password, cookie_header, user_agent,
        created_at, updated_at
      ) VALUES
        (?, ?, ?, ?, ?, 'rss', '{}', ?, ?, ?, ?, ?, ?),
        (?, ?, ?, ?, ?, 'rss', '{}', ?, ?, ?, ?, ?, ?),
        (?, ?, ?, ?, ?, 'reddit', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'opml-secret-rss',
      `https://${legacyUrlCreds}@vault.example.com/feed.xml`,
      'Vault Dispatch',
      `https://${siteUrlCreds}@vault.example.com/home`,
      'Private',
      'explicit-vault-user',
      protectFeedSecret('explicit-vault-password'),
      protectFeedSecret('vault_session=ultra-secret-cookie'),
      'VaultAgent/1.0',
      now,
      now,
      'opml-secret-url-title',
      'https://vault.example.com/raw-title-feed.xml',
      `https://${titleUrlCreds}@vault.example.com/raw-title-feed.xml`,
      'https://vault.example.com',
      'Private',
      'raw-title-user',
      protectFeedSecret('raw-title-password'),
      protectFeedSecret('raw_sid=raw-title-cookie'),
      '',
      now,
      now,
      'opml-secret-reddit',
      'https://www.reddit.com/r/privatesub',
      'r/privatesub',
      'https://www.reddit.com/r/privatesub',
      'Social',
      JSON.stringify({
        originalUrl: `https://${redditUrlCreds}@old.reddit.com/r/privatesub`,
        redditKind: 'subreddit',
        subreddit: 'privatesub',
      }),
      'reddit-api-user',
      protectFeedSecret('reddit-api-pass'),
      protectFeedSecret('reddit_session=secret-reddit-cookie'),
      'RedditCustomUA/2.0',
      now,
      now,
    );

    const response = await exportOpmlGet({
      locals: { sessionId: 'sess-opml-check' },
    } as Parameters<typeof exportOpmlGet>[0]);
    expect(response.status).toBe(200);
    const xml = await response.text();

    expect(xml).toContain('xmlUrl="https://vault.example.com/feed.xml"');
    expect(xml).toContain('htmlUrl="https://vault.example.com/home"');
    expect(xml).toContain(
      'text="https://vault.example.com/raw-title-feed.xml"',
    );
    expect(xml).toContain('xmlUrl="https://old.reddit.com/r/privatesub"');
    expect(xml).toContain('fmmUserAgent="VaultAgent/1.0"');
    expect(xml).toContain('fmmUserAgent="RedditCustomUA/2.0"');

    for (const forbidden of [
      'legacy-user',
      'legacy-pass',
      'site-user',
      'site-pass',
      'title-user',
      'title-pass',
      'raw-title-user',
      'raw-title-password',
      'raw-title-cookie',
      'explicit-vault-user',
      'explicit-vault-password',
      'ultra-secret-cookie',
      'reddit-user',
      'reddit-pass',
      'reddit-api-user',
      'reddit-api-pass',
      'secret-reddit-cookie',
      'CURLOPT_COOKIE',
      'v1:',
    ]) {
      expect(xml).not.toContain(forbidden);
    }
  });

  it('redacts URL-shaped outline titles on import and parses remove-selector / Miniflux rewrite rules', () => {
    const db = getDb();
    const outlineTitleCreds = ['outline-user', 'outline-pass'].join(':');
    const customTitleCreds = ['custom-user', 'custom-pass'].join(':');
    const opml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline
      text="https://${outlineTitleCreds}@imported.example.com/feed.xml"
      xmlUrl="https://${outlineTitleCreds}@imported.example.com/feed.xml"
      fmmRemoveSelector=".promo, .newsletter"
      rewrite_rules='add_dynamic_image|remove(".ad-banner, .paywall")|remove(.related-links)'
    />
    <outline
      text="https://${customTitleCreds}@imported.example.com/custom.xml"
      xmlUrl="https://${customTitleCreds}@imported.example.com/custom.xml"
      fmmCustomTitle="true"
    />
  </body>
</opml>`;

    const parsed = parseOpml(opml);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      fmmRemoveSelector: '.promo, .newsletter',
      rewriteRules:
        'add_dynamic_image|remove(".ad-banner, .paywall")|remove(.related-links)',
    });

    expect(parseMinifluxRemoveSelector(parsed[0]?.rewriteRules)).toBe(
      '.ad-banner, .paywall, .related-links',
    );
    expect(
      parseMinifluxRemoveSelector(
        '"remove(.quoted-ignore)"|custom_remove(.not-a-rule)|remove("div:has(> script")',
      ),
    ).toBe('');

    const res = importOpml(opml);
    expect(res).toEqual({
      imported: 2,
      added: 2,
      updated: 0,
      unchanged: 0,
      errors: [],
    });

    const fallbackRow = db
      .prepare('SELECT url, title, auth_username FROM feeds WHERE url = ?')
      .get('https://imported.example.com/feed.xml');
    expect(fallbackRow).toEqual({
      url: 'https://imported.example.com/feed.xml',
      title: '',
      auth_username: 'outline-user',
    });

    const customRow = db
      .prepare('SELECT url, title, auth_username FROM feeds WHERE url = ?')
      .get('https://imported.example.com/custom.xml');
    expect(customRow).toEqual({
      url: 'https://imported.example.com/custom.xml',
      title: 'https://imported.example.com/custom.xml',
      auth_username: 'custom-user',
    });

    const reExported = exportOpml();
    expect(reExported).toContain(
      'text="https://imported.example.com/feed.xml"',
    );
    expect(reExported).toContain(
      'text="https://imported.example.com/custom.xml"',
    );
    expect(reExported).not.toContain('outline-user');
    expect(reExported).not.toContain('outline-pass');
    expect(reExported).not.toContain('custom-user');
    expect(reExported).not.toContain('custom-pass');
  });

  it('coordinates OPML rewrite_rules / fmmRemoveSelector parsing (#162) and encrypts/redacts embedded credentials and FreshRSS auth attributes (#172)', async () => {
    const { revealFeedSecret } = await import('./feed-auth');
    const readerCreds = ['reader', 'leak-me-not'].join(':');
    const adminCreds = ['admin', 'top-secret-pass'].join(':');
    const opmlWithRulesAndAuth = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0" xmlns:frss="https://freshrss.org/opml">
  <body>
    <outline
      text="Miniflux Cleaned Feed"
      xmlUrl="https://miniflux-rules.example/rss"
      fmmRemoveSelector=".promo-banner"
      rewrite_rules='add_image_title|remove(".ads, #sidebar")|remove(".newsletter-box")'
      fmmUserAgent="FeedMeMaybeBot/1.0"
    />
    <outline
      text="FreshRSS Cookie Feed"
      xmlUrl="https://freshrss-auth.example/feed.xml"
      frss:CURLOPT_USERAGENT="FreshRSS/1.24"
      frss:CURLOPT_COOKIE="session=super-secret-cookie; theme=dark"
    />
    <outline
      text="Embedded Credential Public Feed"
      xmlUrl="https://${readerCreds}@example.com/private-rss.xml"
    />
    <outline
      text="Embedded Credential Private Feed"
      xmlUrl="http://${adminCreds}@127.0.0.1/internal.xml"
    />
  </body>
</opml>`;

    const parsed = parseOpml(opmlWithRulesAndAuth);
    expect(parsed[0]).toMatchObject({
      text: 'Miniflux Cleaned Feed',
      fmmRemoveSelector: '.promo-banner',
      rewriteRules:
        'add_image_title|remove(".ads, #sidebar")|remove(".newsletter-box")',
      fmmUserAgent: 'FeedMeMaybeBot/1.0',
    });
    expect(parsed[1]).toMatchObject({
      text: 'FreshRSS Cookie Feed',
      frssUserAgent: 'FreshRSS/1.24',
      frssCookie: 'session=super-secret-cookie; theme=dark',
    });

    expect(parseMinifluxRemoveSelector(parsed[0].rewriteRules)).toBe(
      '.ads, #sidebar, .newsletter-box',
    );
    expect(
      parseMinifluxRemoveSelector('replace("remove(\\"not-a-rule\\")"|"safe")'),
    ).toBe('');
    expect(parseMinifluxRemoveSelector('remove("div[")')).toBe('');

    expect(
      redactUrlCredentials(`https://${readerCreds}@example.com/feed.xml`),
    ).toBe('https://example.com/feed.xml');

    const detailed = importOpmlDetailed(opmlWithRulesAndAuth);
    expect(detailed.added).toBe(3);
    expect(detailed.errors).toHaveLength(1);
    expect(detailed.errors[0]).toMatch(
      /^Error importing http:\/\/127\.0\.0\.1\/internal\.xml:/,
    );

    const serializedPayload = JSON.stringify(detailed);
    expect(serializedPayload).not.toContain('leak-me-not');
    expect(serializedPayload).not.toContain('top-secret-pass');
    expect(serializedPayload).not.toContain('super-secret-cookie');

    const db = getDb();
    const publicCredRow = db
      .prepare('SELECT auth_username, auth_password FROM feeds WHERE url = ?')
      .get('https://example.com/private-rss.xml') as {
      auth_username: string;
      auth_password: string;
    };
    expect(publicCredRow.auth_username).toBe('reader');
    expect(publicCredRow.auth_password.startsWith('v1:')).toBe(true);
    expect(revealFeedSecret(publicCredRow.auth_password)).toBe('leak-me-not');

    // Verify defense-in-depth redaction on exportOpml() if a legacy row contains embedded URL credentials
    const now = Date.now();
    const legacySecret = ['legacy-user', 'do-not-export'].join(':');
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, site_url, category, source_type, source_metadata, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'Private', 'rss', '{}', ?, ?)`,
    ).run(
      'legacy-cred-feed',
      `https://${legacySecret}@legacy-export.example/rss.xml`,
      `https://${legacySecret}@legacy-export.example/rss.xml`,
      `https://${legacySecret}@legacy-export.example/home`,
      now,
      now,
    );
    const exported = exportOpml();
    expect(exported).toContain(
      'xmlUrl="https://legacy-export.example/rss.xml"',
    );
    expect(exported).toContain('text="https://legacy-export.example/rss.xml"');
    expect(exported).toContain('htmlUrl="https://legacy-export.example/home"');
    expect(exported).not.toContain('do-not-export');
    expect(exported).not.toContain('legacy-user');
    expect(exported).not.toContain('leak-me-not');
    expect(exported).not.toContain('super-secret-cookie');

    // Verify OPML import matching a cross-origin migrated feed via #222's redirected_from_url never binds old-origin credentials to the new origin
    db.exec('ALTER TABLE feeds ADD COLUMN redirected_from_url TEXT');
    db.prepare(
      `INSERT INTO feeds (
        id, url, redirected_from_url, title, category, source_type, source_metadata, created_at, updated_at
      ) VALUES (?, ?, ?, ?, '', 'rss', '{}', ?, ?)`,
    ).run(
      'migrated-cross-origin-feed',
      'https://new-cdn.example.org/feed.xml',
      'https://old-origin.example.com/feed.xml',
      'Migrated Feed',
      now,
      now,
    );
    const staleCreds = ['stale-user', 'stale-pass'].join(':');
    const crossOriginImport = importOpmlDetailed(
      `<opml version="2.0" xmlns:frss="https://freshrss.org/opml"><body><outline text="Migrated Feed Renamed" type="rss" xmlUrl="https://${staleCreds}@old-origin.example.com/feed.xml" frss:CURLOPT_COOKIE="sid=stale-cookie" frss:CURLOPT_USERAGENT="SafeUA/1.0"/></body></opml>`,
    );
    expect(crossOriginImport.updated).toBe(1);
    expect(
      db
        .prepare(
          'SELECT url, title, auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE id = ?',
        )
        .get('migrated-cross-origin-feed'),
    ).toEqual({
      url: 'https://new-cdn.example.org/feed.xml',
      title: 'Migrated Feed Renamed',
      auth_username: '',
      auth_password: '',
      cookie_header: '',
      user_agent: 'SafeUA/1.0',
    });
  });
});
