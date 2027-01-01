import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
vi.mock('./poller', () => ({ wakePoller: vi.fn() }));

import {
  exportOpml,
  parseOpml,
  previewOpml,
  importOpml,
  OpmlValidationError,
  parseMinifluxRemoveSelector,
  redactUrlCredentials,
  sanitizeOpmlTitle,
} from './opml';
import { POST as opmlPreviewPost } from '../../routes/api/opml/preview/+server';
import { POST as opmlImportPost } from '../../routes/api/opml/import/+server';
import { expireAgingUnreadArticles } from './article-state';
import { getDb } from './db';
import { createTestDb, type TestDbHandle } from './db/test-db';
import { wakePoller } from './poller';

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
      updatedFeeds: [],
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
      updatedFeeds: [],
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
      updatedFeeds: [],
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
      updatedFeeds: [],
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
      updatedFeeds: [],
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
      updatedFeeds: [],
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
      updatedFeeds: [],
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
      updatedFeeds: [],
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
      updatedFeeds: [
        {
          id: 'reimport-feed-1',
          enabled: true,
          title: 'Locked Custom Name',
          category: 'NewCat',
          openMode: 'app',
        },
      ],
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
      updatedFeeds: [],
    });
    const afterNoop = db
      .prepare('SELECT updated_at FROM feeds WHERE id = ?')
      .get('reimport-feed-1') as { updated_at: number };
    expect(afterNoop.updated_at).toBe(beforeNoop.updated_at);

    // 3. Disabling via OPML cancels queued article jobs (ai_process + article_crawl) and active fetch logs.
    db.prepare(
      "UPDATE feeds SET last_fetch_status = 'fetching', last_fetch_at = ? WHERE id = ?",
    ).run(fixedPast, 'reimport-feed-1');
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
       VALUES ('opml-prior-ok', 'reimport-feed-1', 'success', ?, ?, ?),
              ('opml-inflight', 'reimport-feed-1', 'fetching', ?, NULL, ?)`,
    ).run(fixedPast, fixedPast, fixedPast, fixedPast + 10, fixedPast + 10);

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
      updatedFeeds: [
        {
          id: 'reimport-feed-1',
          enabled: false,
          title: 'Paused Custom',
          category: 'NewCat',
          openMode: 'app',
        },
      ],
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE status = 'queued' AND json_extract(payload, '$.feedId') = 'reimport-feed-1'",
        )
        .pluck()
        .get(),
    ).toBe(0);
    expect(
      db
        .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
        .pluck()
        .get('opml-inflight'),
    ).toBe('canceled');
    expect(
      db
        .prepare('SELECT last_fetch_status FROM feeds WHERE id = ?')
        .pluck()
        .get('reimport-feed-1'),
    ).toBe('success');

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
      updatedFeeds: [
        {
          id: 'reimport-feed-1',
          enabled: true,
          title: 'Recovered Feed',
          category: 'Tech',
          openMode: 'tab',
        },
      ],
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
      updatedFeeds: [
        {
          id: 'legacy-selfhosted',
          enabled: true,
          title: 'Selfhosted New JSON',
          category: 'Homelab',
          openMode: null,
        },
      ],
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

  it('reconciles resumed feed articles on OPML re-enable and cancels active fetch logs on OPML disable', async () => {
    const { recordInteraction } = await import('./interactions');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('opml-pref-seed', 'https://seed.opml.example/rss', 'Seed', now, now);
    for (let i = 0; i < 4; i += 1) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, categories, fetched_at, created_at, updated_at)
         VALUES (?, 'opml-pref-seed', ?, ?, 'Sponsored casino promo', '["gambling_promo","casino_spam"]', ?, ?, ?)`,
      ).run(
        `opml-seed-${i}`,
        `https://seed.opml.example/${i}`,
        `Sponsored Casino Promo ${i}`,
        now - i,
        now,
        now,
      );
      recordInteraction(`opml-seed-${i}`, 'thumbs_down');
    }

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, last_fetch_status, created_at, updated_at)
       VALUES ('opml-paused-resume', 'https://paused.opml.example/rss', 'Paused OPML', 0, 'success', ?, ?),
              ('opml-active-disable', 'https://disable.opml.example/rss', 'Active OPML', 1, 'fetching', ?, ?),
              ('opml-flip-active', 'https://flip-active.opml.example/rss', 'Flip Active OPML', 1, 'fetching', ?, ?)`,
    ).run(now, now, now, now, now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, categories, read, hidden, fetched_at, created_at, updated_at)
       VALUES ('opml-disliked-art', 'opml-paused-resume', 'https://paused.opml.example/1', 'Sponsored Casino Promo Alert', 'Sponsored casino promo', '["gambling_promo","casino_spam"]', 0, 0, ?, ?, ?),
              ('opml-decayed-art', 'opml-paused-resume', 'https://paused.opml.example/2', 'Healthy Systems Design', 'Distributed systems essay', '["systems"]', 0, 1, ?, ?, ?)`,
    ).run(now, now, now, now - 1, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('opml-auto-hide-1', 'opml-decayed-art', 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
    ).run(now - 1_000);
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
       VALUES ('opml-resume-prev-ok', 'opml-active-disable', 'success', ?, ?, ?),
              ('opml-resume-inflight', 'opml-active-disable', 'fetching', ?, NULL, ?),
              ('opml-flip-inflight', 'opml-flip-active', 'fetching', ?, NULL, ?)`,
    ).run(
      now - 5_000,
      now - 4_900,
      now - 5_000,
      now - 100,
      now - 100,
      now - 100,
      now - 100,
    );

    const fmmOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Paused OPML" title="Paused OPML" type="rss" xmlUrl="https://paused.opml.example/rss" fmmEnabled="true" fmmCustomTitle="false" />
    <outline text="Active OPML" title="Active OPML" type="rss" xmlUrl="https://disable.opml.example/rss" fmmEnabled="false" fmmCustomTitle="false" />
    <outline text="Flip Active OPML" title="Flip Active OPML" type="rss" xmlUrl="https://flip-active.opml.example/rss" fmmEnabled="false" fmmCustomTitle="false" />
    <outline text="Flip Active OPML" title="Flip Active OPML" type="rss" xmlUrl="https://flip-active.opml.example/rss" fmmEnabled="true" fmmCustomTitle="false" />
  </body>
</opml>`;

    const res = importOpml(fmmOpml);
    expect(res).toEqual({
      imported: 2,
      added: 0,
      updated: 2,
      unchanged: 1,
      errors: [],
      updatedFeeds: [
        {
          id: 'opml-paused-resume',
          enabled: true,
          title: 'Paused OPML',
          category: '',
          openMode: null,
        },
        {
          id: 'opml-active-disable',
          enabled: false,
          title: 'Active OPML',
          category: '',
          openMode: null,
        },
      ],
    });

    // Re-enabled OPML feed ran synchronous resume reconciliation (disliked hidden, decayed auto-hide restored)
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('opml-disliked-art'),
    ).toEqual({ hidden: 1 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('opml-decayed-art'),
    ).toEqual({ hidden: 0 });

    // Disabled OPML feed canceled active fetching log and restored last_fetch_status
    expect(
      db
        .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
        .pluck()
        .get('opml-resume-inflight'),
    ).toBe('canceled');
    expect(
      db
        .prepare('SELECT enabled, last_fetch_status FROM feeds WHERE id = ?')
        .get('opml-active-disable'),
    ).toEqual({ enabled: 0, last_fetch_status: 'success' });

    // Duplicate disable -> enable flip with no net disable preserved active fetching log
    expect(
      db
        .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
        .pluck()
        .get('opml-flip-inflight'),
    ).toBe('fetching');
    expect(
      db
        .prepare('SELECT enabled, last_fetch_status FROM feeds WHERE id = ?')
        .get('opml-flip-active'),
    ).toEqual({ enabled: 1, last_fetch_status: 'fetching' });
  });

  it('surfaces warnings when active OPML outlines have invalid CSS selectors and backfills unread stubs when OPML enables full text (#166)', () => {
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at)
       VALUES ('existing-opml-stub-feed', 'https://opml-backfill.example/rss', 'OPML Backfill', 1, 0, '', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, fetched_at, created_at, updated_at)
       VALUES ('opml-unread-stub', 'existing-opml-stub-feed', 'https://opml-backfill.example/1', 'Unread Stub', 'Teaser', '<p>Teaser</p>', 'summary', 0, ?, ?, ?)`,
    ).run(now, now, now);

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="OPML Backfill" xmlUrl="https://opml-backfill.example/rss" fmmFetchFullText="true" fmmCssSelector="article .entry-content" />
    <outline text="Broken Selector Feed" xmlUrl="https://broken-selector.example/rss" crawler="true" scraper_rules="div[" />
  </body>
</opml>`;

    const result = importOpml(xml);
    expect(result.imported).toBe(2);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings?.[0]).toContain('Broken Selector Feed');

    // Broken selector outline still imported with fetch_full_text=1 and fallback css_selector=''
    expect(
      db
        .prepare(
          'SELECT fetch_full_text, css_selector FROM feeds WHERE url = ?',
        )
        .get('https://broken-selector.example/rss'),
    ).toEqual({ fetch_full_text: 1, css_selector: '' });

    // Existing feed had its unread stub queued for full-text crawl with the imported selector
    expect(
      db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') AS article_id,
                  json_extract(payload, '$.cssSelector') AS css_selector
           FROM jobs
           WHERE type = 'article_crawl' AND status = 'queued'
             AND json_extract(payload, '$.feedId') = 'existing-opml-stub-feed'`,
        )
        .all(),
    ).toEqual([
      {
        article_id: 'opml-unread-stub',
        css_selector: 'article .entry-content',
      },
    ]);
  });

  it('preserves renamed categories on flat external OPML re-imports while normalizing non-ASCII whitespace and honoring explicit category="" and full FMM ungrouped backups', () => {
    const db = getDb();
    const now = Date.now();
    const feedUrl = 'https://curated-folder.example/rss.xml';

    db.prepare(
      `INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at)
       VALUES ('curated-folder-feed', ?, 'Curated Feed', '\u00a0Engineering\u3000', 1, ?, ?)`,
    ).run(feedUrl, now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at)
       VALUES ('curated-folder-art', 'curated-folder-feed', 'https://curated-folder.example/1', 'Folder Post', ?, ?, ?)`,
    ).run(now, now, now);

    // Export trims non-ASCII whitespace around folder names so sidebar folders and OPML match
    const exported = exportOpml();
    expect(exported).toContain('<outline text="Engineering">');
    expect(exported).not.toContain('\u00a0Engineering\u3000');

    // Normalize stored category as atomic rename would
    db.prepare('UPDATE feeds SET category = ? WHERE id = ?').run(
      'Engineering',
      'curated-folder-feed',
    );

    // 1. Flat third-party OPML without folder wrapper or category attribute preserves 'Engineering'
    expect(
      importOpml(
        `<opml version="2.0"><body><outline text="Curated Feed" xmlUrl="${feedUrl}"/></body></opml>`,
      ),
    ).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 1,
      errors: [],
      updatedFeeds: [],
    });
    expect(
      db
        .prepare('SELECT category FROM feeds WHERE id = ?')
        .get('curated-folder-feed'),
    ).toEqual({ category: 'Engineering' });
    expect(
      db
        .prepare('SELECT category FROM article_search WHERE article_id = ?')
        .get('curated-folder-art'),
    ).toEqual({ category: 'Engineering' });

    // 2. Explicit empty category="" attribute clears category to Unsorted
    expect(
      importOpml(
        `<opml version="2.0"><body><outline text="Curated Feed" xmlUrl="${feedUrl}" category=""/></body></opml>`,
      ),
    ).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'curated-folder-feed',
          enabled: true,
          title: 'Curated Feed',
          category: '',
          openMode: null,
        },
      ],
    });
    expect(
      db
        .prepare('SELECT category FROM feeds WHERE id = ?')
        .get('curated-folder-feed'),
    ).toEqual({ category: '' });

    // 3. Full FMM backup outline at top-level resets category to Unsorted
    db.prepare('UPDATE feeds SET category = ? WHERE id = ?').run(
      'Engineering',
      'curated-folder-feed',
    );
    expect(
      importOpml(
        `<opml version="1.0"><body><outline text="Curated Feed" type="rss" xmlUrl="${feedUrl}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false"/></body></opml>`,
      ),
    ).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'curated-folder-feed',
          enabled: true,
          title: 'Curated Feed',
          category: '',
          openMode: null,
        },
      ],
    });
    expect(
      db
        .prepare('SELECT category FROM feeds WHERE id = ?')
        .get('curated-folder-feed'),
    ).toEqual({ category: '' });

    // 4. Nested outline with empty category="" inside a folder wrapper with non-ASCII whitespace inherits the normalized parent folder category
    expect(
      importOpml(
        `<opml version="2.0"><body><outline text="&#160;Systems&#12288;"><outline text="Curated Feed" xmlUrl="${feedUrl}" category="&#160;"/></outline></body></opml>`,
      ),
    ).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'curated-folder-feed',
          enabled: true,
          title: 'Curated Feed',
          category: 'Systems',
          openMode: null,
        },
      ],
    });
    expect(
      db
        .prepare('SELECT category FROM feeds WHERE id = ?')
        .get('curated-folder-feed'),
    ).toEqual({ category: 'Systems' });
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
      updatedFeeds: [],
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
      updatedFeeds: [
        {
          id: 'flat-preserve-feed',
          enabled: true,
          title: 'Renamed Third-Party Title',
          category: 'Curated Folder',
          openMode: null,
        },
      ],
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
      updatedFeeds: [
        {
          id: 'flat-preserve-feed',
          enabled: true,
          title: 'Renamed Third-Party Title',
          category: '',
          openMode: null,
        },
      ],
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
      updatedFeeds: [
        {
          id: 'flat-preserve-feed',
          enabled: true,
          title: 'Renamed Third-Party Title',
          category: '',
          openMode: null,
        },
      ],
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

  it('calls reconcileResumedFeeds when OPML transitions feeds.enabled from 0 to 1, queueing crawl work', () => {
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
        combined_score, heuristic_score,
        fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 78, 60, ?, ?, ?)`,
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
    );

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
      updatedFeeds: [
        {
          id: 'resume-opml-feed',
          enabled: true,
          title: 'Paused Crawled Feed',
          category: '',
          openMode: null,
        },
      ],
    });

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

  it('preserves fetched publisher titles on pre-fetch fallback URL re-imports, inherits folder over empty nested category="", and skips resume reconciliation if re-disabled in the same OPML', async () => {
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
      updatedFeeds: [],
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
      updatedFeeds: [],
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
      updatedFeeds: [],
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

    // 4. Single OPML import that re-enables then re-disables the same paused feed does not run resume reconciliation, wipe error state, wake poller, or leave queued fetch/crawl work
    const flipUrl = 'https://flip-resume.example/rss.xml';
    const flipInitialUpdatedAt = now - 30_000;
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, fetch_full_text, error_count, last_error, last_fetch_status, created_at, updated_at
      ) VALUES (?, ?, ?, 'Security', 0, 1, 2, 'HTTP 503', 'error', ?, ?)`,
    ).run(
      'flip-resume-feed',
      flipUrl,
      'Flip Feed',
      flipInitialUpdatedAt,
      flipInitialUpdatedAt,
    );
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, combined_score, heuristic_score, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'Teaser', '<p>Teaser</p>', 79, 60, ?, ?, ?)`,
    ).run(
      'flip-resume-article',
      'flip-resume-feed',
      'https://flip-resume.example/p1',
      'Flip Post',
      flipInitialUpdatedAt,
      flipInitialUpdatedAt,
      flipInitialUpdatedAt,
    );
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('flip-resume-feedback', 'flip-resume-article', 'thumbs_up', ?, '{}')`,
    ).run(now - 5_000);

    vi.mocked(wakePoller).mockClear();

    // 4a. Pure enable -> disable flip in one OPML with no net attribute changes stays unchanged & untouched
    const pureFlipSummary = importOpml(
      `<opml version="1.0"><body>
        <outline text="Security"><outline text="Flip Feed" xmlUrl="${flipUrl}" fmmEnabled="true" fmmUseProxy="true" fmmFetchFullText="true" fmmPollIntervalMins="15" fmmCustomTitle="false"/></outline>
        <outline text="Security"><outline text="Flip Feed" xmlUrl="${flipUrl}" fmmEnabled="false" fmmUseProxy="false" fmmFetchFullText="true" fmmPollIntervalMins="15" fmmCustomTitle="false"/></outline>
      </body></opml>`,
    );
    expect(pureFlipSummary).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 1,
      errors: [],
      updatedFeeds: [],
    });
    expect(wakePoller).not.toHaveBeenCalled();
    expect(
      db
        .prepare(
          'SELECT enabled, category, error_count, last_error, last_fetch_status, updated_at FROM feeds WHERE id = ?',
        )
        .get('flip-resume-feed'),
    ).toEqual({
      enabled: 0,
      category: 'Security',
      error_count: 2,
      last_error: 'HTTP 503',
      last_fetch_status: 'error',
      updated_at: flipInitialUpdatedAt,
    });

    // 4b. Enable -> disable flip in one OPML that also updates category reports updatedFeeds with enabled: false and zero queued work
    const categoryFlipSummary = importOpml(
      `<opml version="1.0"><body>
        <outline text="Security"><outline text="Flip Feed" xmlUrl="${flipUrl}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="true" fmmCustomTitle="false"/></outline>
        <outline text="Archive"><outline text="Flip Feed" xmlUrl="${flipUrl}" fmmEnabled="false" fmmUseProxy="false" fmmFetchFullText="true" fmmCustomTitle="false"/></outline>
      </body></opml>`,
    );
    expect(categoryFlipSummary).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'flip-resume-feed',
          enabled: false,
          title: 'Flip Feed',
          category: 'Archive',
          openMode: null,
        },
      ],
    });
    expect(wakePoller).not.toHaveBeenCalled();
    const flipQueuedJobs = db
      .prepare(
        `SELECT COUNT(*) FROM jobs
         WHERE status = 'queued'
           AND (
             json_extract(payload, '$.feedId') = 'flip-resume-feed'
             OR json_extract(payload, '$.articleId') = 'flip-resume-article'
           )`,
      )
      .pluck()
      .get();
    expect(flipQueuedJobs).toBe(0);

    // 4c. Sequential imports: re-enable import runs resume reconciliation, then re-disable import cancels queued article work
    const reEnableSummary = importOpml(
      `<opml version="1.0"><body><outline text="Security"><outline text="Flip Feed" xmlUrl="${flipUrl}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="true" fmmOpenMode="tab" fmmCustomTitle="false"/></outline></body></opml>`,
    );
    expect(reEnableSummary).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'flip-resume-feed',
          enabled: true,
          title: 'Flip Feed',
          category: 'Security',
          openMode: 'tab',
        },
      ],
    });
    expect(wakePoller).toHaveBeenCalledTimes(1);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'flip-resume-article'",
        )
        .pluck()
        .get(),
    ).toBe(1);

    vi.mocked(wakePoller).mockClear();
    const reDisableSummary = importOpml(
      `<opml version="1.0"><body><outline text="Flip Feed" xmlUrl="${flipUrl}" fmmEnabled="false" fmmUseProxy="false" fmmFetchFullText="true" fmmOpenMode="tab" fmmCustomTitle="false"/></body></opml>`,
    );
    expect(reDisableSummary).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'flip-resume-feed',
          enabled: false,
          title: 'Flip Feed',
          category: '',
          openMode: 'tab',
        },
      ],
    });
    expect(wakePoller).not.toHaveBeenCalled();
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type IN ('article_crawl', 'ai_process') AND status = 'queued' AND json_extract(payload, '$.articleId') = 'flip-resume-article'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // 4d. Newly added feed enabled then disabled in the same OPML ends disabled with zero queued fetch jobs and no poller wake
    vi.mocked(wakePoller).mockClear();
    const addedFlipUrl = 'https://flip-added.example/rss.xml';
    const addedFlipSummary = importOpml(
      `<opml version="1.0"><body>
        <outline text="New Flip Feed" xmlUrl="${addedFlipUrl}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="true" fmmCustomTitle="false"/>
        <outline text="New Flip Feed" xmlUrl="${addedFlipUrl}" fmmEnabled="false" fmmUseProxy="false" fmmFetchFullText="true" fmmCustomTitle="false"/>
      </body></opml>`,
    );
    expect(addedFlipSummary).toEqual({
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 0,
      errors: [],
      updatedFeeds: [],
    });
    expect(wakePoller).not.toHaveBeenCalled();
    const addedFlipRow = db
      .prepare('SELECT id, enabled FROM feeds WHERE url = ?')
      .get(addedFlipUrl) as { id: string; enabled: number };
    expect(addedFlipRow.enabled).toBe(0);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = ?",
        )
        .pluck()
        .get(addedFlipRow.id),
    ).toBe(0);

    // 4e. POST /api/opml/import re-enabling then re-disabling the same Reddit feed across URL aliases settles on net changes
    const { POST: importOpmlPost } =
      await import('../../routes/api/opml/import/+server');
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, source_type, source_metadata, enabled, fetch_full_text, created_at, updated_at
      ) VALUES (?, 'https://www.reddit.com/r/netsec', 'r/netsec', 'Security', 'reddit', '{"originalUrl":"https://www.reddit.com/r/netsec/.rss"}', 0, 1, ?, ?)`,
    ).run('flip-reddit-feed', flipInitialUpdatedAt, flipInitialUpdatedAt);
    vi.mocked(wakePoller).mockClear();
    const routeFlipRes = await importOpmlPost({
      request: new Request('http://localhost/api/opml/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          opml: `<opml version="1.0"><body>
            <outline text="Security"><outline text="r/netsec" xmlUrl="https://www.reddit.com/r/netsec/.rss" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="true" fmmCustomTitle="false"/></outline>
            <outline text="Paused Security"><outline text="r/netsec" xmlUrl="https://old.reddit.com/r/netsec.rss" fmmEnabled="false" fmmUseProxy="false" fmmFetchFullText="true" fmmCustomTitle="false"/></outline>
          </body></opml>`,
        }),
      }),
      locals: { sessionId: 'sess-opml-flip' },
    } as Parameters<typeof importOpmlPost>[0]);
    expect(routeFlipRes.status).toBe(200);
    expect(await routeFlipRes.json()).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'flip-reddit-feed',
          enabled: false,
          title: 'r/netsec',
          category: 'Paused Security',
          openMode: null,
        },
      ],
    });
    expect(wakePoller).not.toHaveBeenCalled();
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

    // Export writes non-secret fmmUserAgent and fmmAuthUsername while omitting all passwords and cookies
    const exported = exportOpml();
    expect(exported).toContain(
      'xmlUrl="https://private-opml.example/feed.xml"',
    );
    expect(exported).toContain('fmmUserAgent="FreshRSS-Compat/1.2"');
    expect(exported).toContain('fmmAuthUsername="member@site.test"');
    expect(exported).not.toContain('member@site.test@');
    expect(exported).not.toContain('member%40site.test');
    expect(exported).not.toContain('s3cr3t');
    expect(exported).not.toContain('cookie-secret-123');
    expect(exported).not.toContain('CURLOPT_COOKIE');
    expect(exported).not.toContain('v1:');

    // Re-importing exported OPML preserves fmmUserAgent and fmmAuthUsername without secrets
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
      auth_username: 'member@site.test',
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
    expect(xml).toContain('fmmAuthUsername="explicit-vault-user"');
    expect(xml).toContain('fmmAuthUsername="raw-title-user"');
    expect(xml).toContain('fmmAuthUsername="reddit-api-user"');

    for (const forbidden of [
      'legacy-user',
      'legacy-pass',
      'site-user',
      'site-pass',
      'https://title-user',
      'title-user:',
      'title-pass',
      'raw-title-password',
      'raw-title-cookie',
      'explicit-vault-password',
      'ultra-secret-cookie',
      'reddit-user',
      'reddit-pass',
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
      updatedFeeds: [],
    });

    // Re-importing the exact same credentialed OPML is a net no-op (unchanged: 2)
    expect(importOpml(opml)).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 2,
      errors: [],
      updatedFeeds: [],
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
    expect(reExported).toContain('fmmAuthUsername="outline-user"');
    expect(reExported).toContain('fmmAuthUsername="custom-user"');
    expect(reExported).not.toContain('outline-user:');
    expect(reExported).not.toContain('outline-user@');
    expect(reExported).not.toContain('outline-pass');
    expect(reExported).not.toContain('custom-user:');
    expect(reExported).not.toContain('custom-user@');
    expect(reExported).not.toContain('custom-pass');
  });

  it('coordinates OPML rewrite_rules / fmmRemoveSelector parsing (#162) and encrypts/redacts embedded credentials, URL attributes, and exported fallback labels (#172, #272)', async () => {
    const { revealFeedSecret } = await import('./feed-auth');
    const publicCreds = ['reader', 'leak-me-not'].join(':');
    const privateCreds = ['admin', 'top-secret-pass'].join(':');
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
      xmlUrl="https://${publicCreds}@example.com/private-rss.xml"
    />
    <outline
      text="Embedded Credential Private Feed"
      xmlUrl="http://${privateCreds}@127.0.0.1/internal.xml"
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
      redactUrlCredentials(`https://${publicCreds}@example.com/feed.xml`),
    ).toBe('https://example.com/feed.xml');
    expect(
      redactUrlCredentials('https://malformed-user:p@ss-secret@[bad]/feed.xml'),
    ).toBe('https://[bad]/feed.xml');

    const summary = importOpml(opmlWithRulesAndAuth);
    expect(summary.imported).toBe(3);
    expect(summary.added).toBe(3);
    expect(summary.updated).toBe(0);
    expect(summary.unchanged).toBe(0);
    expect(summary.updatedFeeds).toEqual([]);
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toMatch(
      /^Error importing http:\/\/127\.0\.0\.1\/internal\.xml:/,
    );

    const serializedPayload = JSON.stringify(summary);
    expect(serializedPayload).not.toContain('leak-me-not');
    expect(serializedPayload).not.toContain('top-secret-pass');
    expect(serializedPayload).not.toContain('super-secret-cookie');

    // Verify defense-in-depth redaction on exportOpml() and GET /api/opml/export across URL attributes AND exported fallback labels using distinct secrets
    const { GET: exportOpmlGet } =
      await import('../../routes/api/opml/export/+server');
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
    const storedHttpLabelCreds = ['title-http-user', 'title-http-secret'].join(
      ':',
    );
    const storedSchemeLabelCreds = [
      'title-scheme-user',
      'title-scheme-secret',
    ].join(':');
    const xmlUrlAttrCreds = ['xml-attr-user', 'xml-attr-secret'].join(':');
    const htmlUrlAttrCreds = ['html-attr-user', 'html-attr-secret'].join(':');
    const iconUrlAttrCreds = ['icon-attr-user', 'icon-attr-secret'].join(':');
    const emptyTitleFallbackCreds = [
      'empty-label-user',
      'empty-label-secret',
    ].join(':');
    const nullTitleFallbackCreds = [
      'null%40label-user',
      'null%3Alabel-secret',
    ].join(':');
    const redditSecret = ['reddit-user', 'reddit-pass'].join(':');
    const insertLegacyFeed = db.prepare(
      `INSERT INTO feeds (
        id, url, title, site_url, icon_url, category, source_type, source_metadata, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'Private', ?, ?, ?, ?)`,
    );

    // 1. Legacy row with clean url but stored https:// fallback label containing credentials
    insertLegacyFeed.run(
      'legacy-cred-clean-url-dirty-title',
      'https://legacy-export.example/clean-feed.xml',
      `https://${storedHttpLabelCreds}@legacy-export.example/clean-feed.xml`,
      '',
      '',
      'rss',
      '{}',
      now,
      now,
    );

    // 2. Legacy row with stored feed:// scheme fallback label AND distinct credentials in xmlUrl, htmlUrl, and fmmIconUrl
    insertLegacyFeed.run(
      'legacy-cred-url-attrs-and-scheme-label',
      `https://${xmlUrlAttrCreds}@legacy-export.example/url-attrs.xml`,
      `feed://${storedSchemeLabelCreds}@legacy-export.example/url-attrs.xml`,
      `https://${htmlUrlAttrCreds}@legacy-export.example/home`,
      `https://${iconUrlAttrCreds}@legacy-export.example/favicon.ico`,
      'rss',
      '{}',
      now,
      now,
    );

    // 3. Legacy row with empty title falling back to credentialed xmlUrl for text="..."
    insertLegacyFeed.run(
      'legacy-cred-empty-title',
      `https://${emptyTitleFallbackCreds}@legacy-export.example/empty-title.xml`,
      '',
      '',
      '',
      'rss',
      '{}',
      now,
      now,
    );

    // 4. Legacy row with NULL title falling back to percent-encoded credentialed xmlUrl for text="..."
    insertLegacyFeed.run(
      'legacy-cred-null-title',
      `https://${nullTitleFallbackCreds}@legacy-export.example/null-title.xml`,
      null,
      '',
      '',
      'rss',
      '{}',
      now,
      now,
    );

    // 5. Legacy Reddit row with whitespace title falling back to source_metadata.originalUrl
    insertLegacyFeed.run(
      'legacy-cred-reddit-fallback',
      'https://www.reddit.com/r/rust',
      '   ',
      '',
      '',
      'reddit',
      JSON.stringify({
        originalUrl: `https://${redditSecret}@old.reddit.com/r/rust/.rss`,
      }),
      now,
      now,
    );

    const exported = exportOpml();
    const exportRouteRes = await exportOpmlGet({
      locals: { sessionId: 'sess-opml-export' },
    } as Parameters<typeof exportOpmlGet>[0]);
    expect(exportRouteRes.status).toBe(200);
    const exportedViaRoute = await exportRouteRes.text();
    expect(exportedViaRoute).toBe(exported);

    expect(exported).toContain(
      'text="https://legacy-export.example/clean-feed.xml" type="rss" xmlUrl="https://legacy-export.example/clean-feed.xml"',
    );
    expect(exported).toContain(
      'text="feed://legacy-export.example/url-attrs.xml" type="rss" xmlUrl="https://legacy-export.example/url-attrs.xml"',
    );
    expect(exported).toContain('htmlUrl="https://legacy-export.example/home"');
    expect(exported).toContain(
      'fmmIconUrl="https://legacy-export.example/favicon.ico"',
    );
    expect(exported).toContain(
      'text="https://legacy-export.example/empty-title.xml" type="rss" xmlUrl="https://legacy-export.example/empty-title.xml"',
    );
    expect(exported).toContain(
      'text="https://legacy-export.example/null-title.xml" type="rss" xmlUrl="https://legacy-export.example/null-title.xml"',
    );
    expect(exported).toContain(
      'text="https://old.reddit.com/r/rust/.rss" type="rss" xmlUrl="https://old.reddit.com/r/rust/.rss"',
    );
    for (const secretFragment of [
      'leak-me-not',
      'top-secret-pass',
      'super-secret-cookie',
      'title-http-user',
      'title-http-secret',
      'title-scheme-user',
      'title-scheme-secret',
      'xml-attr-user',
      'xml-attr-secret',
      'html-attr-user',
      'html-attr-secret',
      'icon-attr-user',
      'icon-attr-secret',
      'empty-label-user',
      'empty-label-secret',
      'null%40label-user',
      'null@label-user',
      'null%3Alabel-secret',
      'null:label-secret',
      'reddit-user',
      'reddit-pass',
      'CURLOPT_COOKIE',
      'v1:',
    ]) {
      expect(exported).not.toContain(secretFragment);
    }

    // Export contract is completely decoupled from credential encryption (succeeds even without APP_SECRET)
    const previousSecret = process.env.APP_SECRET;
    try {
      delete process.env.APP_SECRET;
      expect(exportOpml()).toBe(exported);
    } finally {
      if (previousSecret === undefined) {
        delete process.env.APP_SECRET;
      } else {
        process.env.APP_SECRET = previousSecret;
      }
    }

    // Verify OPML import matching a cross-origin migrated feed via #222's redirected_from_url never binds old-origin credentials to the new origin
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
    const crossOriginImport = importOpml(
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

  it('imports credential-bearing feeds end-to-end without exposing credentials in labels, API responses, fetch logs, error logs, or console output', async () => {
    const { POST: importOpmlPost } =
      await import('../../routes/api/opml/import/+server');
    const { GET: listFeedsGet } =
      await import('../../routes/api/feeds/+server');
    const { ingestFeed } = await import('./feed/ingester');
    const { recordAppError } = await import('./logging');
    const { revealFeedSecret } = await import('./feed-auth');

    const db = getDb();
    const now = Date.now();

    const newUser = 'opml-label-reader';
    const newPass = 'opml-label-s3cr3t-99';
    const newCreds = [newUser, newPass].join(':');
    const newBasicToken = Buffer.from(newCreds, 'utf8').toString('base64');
    const newCookieSecret = 'member_token=opml-cookie-s3cr3t-88';

    const updateUser = 'opml-upd-user';
    const updatePass = 'opml-upd-p@ss-77';
    const encodedUpdateCreds = [
      encodeURIComponent(updateUser),
      encodeURIComponent(updatePass),
    ].join(':');

    const ssrfUser = 'opml-ssrf-user';
    const ssrfPass = 'opml-ssrf-s3cr3t-66';
    const ssrfCreds = [ssrfUser, ssrfPass].join(':');

    // Pre-seed an existing feed with an error state to verify net credential update reconciliation + fallback scheme redaction
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, error_count, last_error, last_fetch_status, created_at, updated_at
      ) VALUES (?, ?, '', 'Private', 1, 3, 'HTTP 401', 'error', ?, ?)`,
    ).run(
      'existing-cred-target',
      'https://existing-vault.example/feed.xml',
      now,
      now,
    );

    const capturedConsole: string[] = [];
    const captureArgs = (...args: unknown[]) => {
      capturedConsole.push(
        args
          .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
          .join(' '),
      );
    };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(captureArgs);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(captureArgs);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(captureArgs);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(captureArgs);

    try {
      const opmlPayload = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0" xmlns:frss="https://freshrss.org/opml">
  <body>
    <outline
      text="https://${newCreds}@new-vault.example/private.xml"
      type="rss"
      xmlUrl="https://${newCreds}@new-vault.example/private.xml"
      frss:CURLOPT_COOKIE="${newCookieSecret}"
      frss:CURLOPT_USERAGENT="VaultReader/2.0"
    />
    <outline
      text="feed://${encodedUpdateCreds}@existing-vault.example/feed.xml"
      type="rss"
      xmlUrl="https://${encodedUpdateCreds}@existing-vault.example/feed.xml"
    />
    <outline
      text="https://${ssrfCreds}@127.0.0.1/private-admin.xml"
      type="rss"
      xmlUrl="http://${ssrfCreds}@127.0.0.1/private-admin.xml"
    />
  </body>
</opml>`;

      const importResponse = await importOpmlPost({
        request: new Request('http://localhost/api/opml/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ opml: opmlPayload }),
        }),
        locals: { sessionId: 'sess-opml-noleak' },
      } as Parameters<typeof importOpmlPost>[0]);

      expect(importResponse.status).toBe(200);
      const importBody = await importResponse.json();
      expect(importBody).toMatchObject({
        imported: 2,
        added: 1,
        updated: 1,
        unchanged: 0,
        updatedFeeds: [
          {
            id: 'existing-cred-target',
            enabled: true,
            title: null,
            category: 'Private',
            openMode: null,
          },
        ],
      });
      expect(importBody.errors).toHaveLength(1);

      // Verify stored rows have empty fallback titles (no credentialed URL labels) and encrypted secrets
      const addedRow = db
        .prepare(
          'SELECT id, url, title, auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE url = ?',
        )
        .get('https://new-vault.example/private.xml') as {
        id: string;
        url: string;
        title: string;
        auth_username: string;
        auth_password: string;
        cookie_header: string;
        user_agent: string;
      };
      expect(addedRow.title).toBe('');
      expect(addedRow.auth_username).toBe(newUser);
      expect(revealFeedSecret(addedRow.auth_password)).toBe(newPass);
      expect(revealFeedSecret(addedRow.cookie_header)).toBe(newCookieSecret);

      const updatedRow = db
        .prepare(
          'SELECT title, auth_username, auth_password, error_count, last_error, last_fetch_status FROM feeds WHERE id = ?',
        )
        .get('existing-cred-target') as {
        title: string;
        auth_username: string;
        auth_password: string;
        error_count: number;
        last_error: string | null;
        last_fetch_status: string;
      };
      expect(updatedRow.title).toBe('');
      expect(updatedRow.auth_username).toBe(updateUser);
      expect(revealFeedSecret(updatedRow.auth_password)).toBe(updatePass);
      expect(updatedRow.error_count).toBe(0);
      expect(updatedRow.last_error).toBeNull();
      expect(updatedRow.last_fetch_status).toBe('never');

      // Exercise feed ingestion failure + app_error_logs recording when upstream errors echo credentials
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi
        .fn()
        .mockRejectedValue(
          new Error(
            `Upstream rejected https://${newCreds}@new-vault.example/private.xml with Authorization: Basic ${newBasicToken} and cookie ${newCookieSecret}`,
          ),
        );
      try {
        const ingestResult = await ingestFeed({
          feedId: addedRow.id,
          force: true,
        });
        expect(ingestResult.success).toBe(false);
      } finally {
        globalThis.fetch = originalFetch;
      }

      recordAppError({
        source: 'opml-import-test',
        error: new Error(
          `Failed syncing https://${encodedUpdateCreds}@existing-vault.example/feed.xml with Authorization: Basic ${newBasicToken}`,
        ),
        details: {
          feedUrl: `https://${newCreds}@new-vault.example/private.xml`,
        },
        path: `https://${ssrfCreds}@127.0.0.1/private-admin.xml`,
      });

      const feedsListRes = await listFeedsGet({
        url: new URL('http://localhost/api/feeds'),
        locals: { sessionId: 'sess-opml-noleak' },
      } as Parameters<typeof listFeedsGet>[0]);
      const feedsListText = await feedsListRes.text();

      const fetchLogsText = JSON.stringify(
        db
          .prepare(
            'SELECT status, error_message FROM feed_fetch_logs WHERE feed_id = ?',
          )
          .all(addedRow.id),
      );
      const feedErrorsText = JSON.stringify(
        db.prepare('SELECT url, title, last_error FROM feeds').all(),
      );
      const appErrorLogsText = JSON.stringify(
        db
          .prepare('SELECT message, details, path, stack FROM app_error_logs')
          .all(),
      );
      const exportedOpmlText = exportOpml();
      const importSummaryText = JSON.stringify(importBody);
      const consoleText = capturedConsole.join('\n');

      // Passwords, cookies, Basic tokens, and SSRF credentials must never appear in any label, API payload, export, DB log, or console output
      for (const secretValue of [
        newPass,
        newCookieSecret,
        'opml-cookie-s3cr3t-88',
        newBasicToken,
        updatePass,
        encodeURIComponent(updatePass),
        ssrfUser,
        ssrfPass,
      ]) {
        expect(importSummaryText).not.toContain(secretValue);
        expect(feedsListText).not.toContain(secretValue);
        expect(exportedOpmlText).not.toContain(secretValue);
        expect(fetchLogsText).not.toContain(secretValue);
        expect(feedErrorsText).not.toContain(secretValue);
        expect(appErrorLogsText).not.toContain(secretValue);
        expect(consoleText).not.toContain(secretValue);
      }

      // v1: ciphertexts must never appear anywhere, and usernames must never appear in summaries, URLs, fetch logs, error logs, or console output (exported OPML uses fmmAuthUsername)
      expect(exportedOpmlText).not.toContain('v1:');
      expect(exportedOpmlText).toContain(`fmmAuthUsername="${newUser}"`);
      expect(exportedOpmlText).toContain(`fmmAuthUsername="${updateUser}"`);
      expect(exportedOpmlText).not.toContain(`${newUser}@`);
      expect(exportedOpmlText).not.toContain(`${updateUser}@`);
      for (const userOrCipher of [newUser, updateUser, 'v1:']) {
        expect(importSummaryText).not.toContain(userOrCipher);
        expect(fetchLogsText).not.toContain(userOrCipher);
        expect(feedErrorsText).not.toContain(userOrCipher);
        expect(appErrorLogsText).not.toContain(userOrCipher);
        expect(consoleText).not.toContain(userOrCipher);
      }
    } finally {
      logSpy.mockRestore();
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('atomically rolls back all feed inserts, metadata updates, active fetch-log cancellations, job mutations, and poller wakes when importTx fails mid-reconciliation, while isolating per-outline savepoints', async () => {
    const db = getDb();
    const { POST: importOpmlPost } =
      await import('../../routes/api/opml/import/+server');
    vi.mocked(wakePoller).mockClear();

    const initialTime = Date.now() - 120_000;
    const activeUrl = 'https://rb-active.example/rss.xml';
    const pausedUrl = 'https://rb-paused.example/rss.xml';
    const brandNewUrl = 'https://rb-new.example/atom.xml';

    // 1. Seed an active feed with an article, FTS row, active 'fetching' log, and queued 'ai_process' job
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, fetch_full_text, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, 1, ?, ?)`,
    ).run(
      'rb-active-feed',
      activeUrl,
      'Original Active',
      'Ops',
      initialTime,
      initialTime,
    );
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, categories, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'rb-active-art',
      'rb-active-feed',
      'https://rb-active.example/post-1',
      'Active Post',
      'Infra',
      initialTime,
      initialTime,
      initialTime,
    );
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, created_at)
       VALUES (?, ?, 'fetching', ?, ?)`,
    ).run('rb-fetch-log-1', 'rb-active-feed', initialTime, initialTime);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, scheduled_at, created_at)
       VALUES (?, 'ai_process', 'queued', ?, ?, ?)`,
    ).run(
      'rb-ai-job-1',
      JSON.stringify({ articleId: 'rb-active-art' }),
      initialTime,
      initialTime,
    );

    // 2. Seed a paused errored feed with an article so resume reconciliation has work to queue
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, error_count, last_error, last_fetch_status, fetch_full_text, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 0, 4, 'HTTP 502 Bad Gateway', 'error', 1, ?, ?)`,
    ).run(
      'rb-paused-feed',
      pausedUrl,
      'Original Paused',
      'OldCat',
      initialTime,
      initialTime,
    );
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'Short', '<p>Short</p>', 0, 0, ?, ?, ?)`,
    ).run(
      'rb-paused-art',
      'rb-paused-feed',
      'https://rb-paused.example/post-1',
      'Paused Post',
      initialTime,
      initialTime,
      initialTime,
    );

    const atomicRollbackOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0">
  <body>
    <outline text="Brand New Feed" type="rss" xmlUrl="${brandNewUrl}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false"/>
    <outline text="Archive">
      <outline text="Renamed Active" type="rss" xmlUrl="${activeUrl}" fmmEnabled="false" fmmUseProxy="false" fmmFetchFullText="true" fmmCustomTitle="false"/>
    </outline>
    <outline text="Recovered">
      <outline text="Resumed Feed" type="rss" xmlUrl="${pausedUrl}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="true" fmmCustomTitle="false"/>
    </outline>
  </body>
</opml>`;

    // Install a temp trigger that aborts during end-of-transaction reconciliation AFTER outline inserts/updates ran
    db.exec(`
      CREATE TEMP TRIGGER fail_opml_fetch_log_cancel
      BEFORE UPDATE ON feed_fetch_logs
      BEGIN
        SELECT RAISE(ABORT, 'simulated mid-transaction fetch log failure');
      END;
    `);
    try {
      expect(() => importOpml(atomicRollbackOpml)).toThrow(
        /simulated mid-transaction fetch log failure/,
      );

      await expect(
        importOpmlPost({
          request: new Request('http://localhost/api/opml/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ opml: atomicRollbackOpml }),
          }),
          locals: { sessionId: 'sess-opml-rollback' },
        } as Parameters<typeof importOpmlPost>[0]),
      ).rejects.toThrow(/simulated mid-transaction fetch log failure/);

      // Verify complete atomic rollback across feeds, article_search, feed_fetch_logs, jobs, and poller
      expect(wakePoller).not.toHaveBeenCalled();
      expect(
        db
          .prepare('SELECT COUNT(*) FROM feeds WHERE url = ?')
          .pluck()
          .get(brandNewUrl),
      ).toBe(0);
      expect(
        db
          .prepare(
            'SELECT title, category, enabled, updated_at FROM feeds WHERE id = ?',
          )
          .get('rb-active-feed'),
      ).toEqual({
        title: 'Original Active',
        category: 'Ops',
        enabled: 1,
        updated_at: initialTime,
      });
      expect(
        db
          .prepare(
            'SELECT feed_title, category FROM article_search WHERE article_id = ?',
          )
          .get('rb-active-art'),
      ).toEqual({
        feed_title: 'Original Active',
        category: 'Ops Infra',
      });
      expect(
        db
          .prepare(
            'SELECT status, error_message FROM feed_fetch_logs WHERE id = ?',
          )
          .get('rb-fetch-log-1'),
      ).toEqual({
        status: 'fetching',
        error_message: '',
      });
      expect(
        db.prepare('SELECT status FROM jobs WHERE id = ?').get('rb-ai-job-1'),
      ).toEqual({
        status: 'queued',
      });
      expect(
        db
          .prepare(
            'SELECT title, category, enabled, error_count, last_error, last_fetch_status, updated_at FROM feeds WHERE id = ?',
          )
          .get('rb-paused-feed'),
      ).toEqual({
        title: 'Original Paused',
        category: 'OldCat',
        enabled: 0,
        error_count: 4,
        last_error: 'HTTP 502 Bad Gateway',
        last_fetch_status: 'error',
        updated_at: initialTime,
      });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') IN ('rb-active-feed', 'rb-paused-feed')",
          )
          .pluck()
          .get(),
      ).toBe(0);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_opml_fetch_log_cancel;');
    }

    // Once the trigger is removed, retrying the same OPML succeeds atomically
    const recoveredSummary = importOpml(atomicRollbackOpml);
    expect(recoveredSummary).toEqual({
      imported: 3,
      added: 1,
      updated: 2,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'rb-active-feed',
          enabled: false,
          title: 'Renamed Active',
          category: 'Archive',
          openMode: null,
        },
        {
          id: 'rb-paused-feed',
          enabled: true,
          title: 'Resumed Feed',
          category: 'Recovered',
          openMode: null,
        },
      ],
    });
    expect(wakePoller).toHaveBeenCalledTimes(1);
    expect(
      db
        .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
        .get('rb-fetch-log-1'),
    ).toEqual({ status: 'canceled' });
    expect(
      db.prepare('SELECT status FROM jobs WHERE id = ?').get('rb-ai-job-1'),
    ).toBeUndefined();
    expect(
      db
        .prepare(
          'SELECT enabled, error_count, last_error, last_fetch_status FROM feeds WHERE id = ?',
        )
        .get('rb-paused-feed'),
    ).toEqual({
      enabled: 1,
      error_count: 0,
      last_error: null,
      last_fetch_status: 'never',
    });

    // 3. Per-outline SAVEPOINT rollback: if one outline fails mid-SQL inside its savepoint, its changes roll back while sibling outlines still commit
    const siblingUrl = 'https://rb-sibling-ok.example/rss.xml';
    db.exec(`
      CREATE TEMP TRIGGER fail_single_outline_savepoint
      AFTER UPDATE ON feeds
      WHEN NEW.title = 'Trigger Savepoint Abort'
      BEGIN
        SELECT RAISE(ABORT, 'savepoint feed update failure');
      END;
    `);
    try {
      const partialSavepointSummary =
        importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="BrokenCat">
      <outline text="Trigger Savepoint Abort" type="rss" xmlUrl="${pausedUrl}"/>
    </outline>
    <outline text="HealthyCat">
      <outline text="Sibling Healthy Feed" type="rss" xmlUrl="${siblingUrl}"/>
    </outline>
  </body>
</opml>`);

      expect(partialSavepointSummary).toEqual({
        imported: 1,
        added: 1,
        updated: 0,
        unchanged: 0,
        errors: [`Error importing ${pausedUrl}: savepoint feed update failure`],
        updatedFeeds: [],
      });

      // rb-paused-feed was NOT left updated with title 'Trigger Savepoint Abort' or category 'BrokenCat'
      expect(
        db
          .prepare('SELECT title, category FROM feeds WHERE id = ?')
          .get('rb-paused-feed'),
      ).toEqual({
        title: 'Resumed Feed',
        category: 'Recovered',
      });
      expect(
        db
          .prepare('SELECT title, category FROM feeds WHERE url = ?')
          .get(siblingUrl),
      ).toEqual({
        title: 'Sibling Healthy Feed',
        category: 'HealthyCat',
      });
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_single_outline_savepoint;');
    }
  });
  it('matches migrated feeds via redirected_from_url, clears suspension state on re-enable, and redacts URL credentials in OPML export and import errors', async () => {
    const { redactUrlCredentials } = await import('./opml');
    const db = getDb();
    const now = Date.now();

    // 1. Pre-redirect OPML URL matches migrated feed via redirected_from_url without creating a duplicate row
    db.prepare(
      `INSERT INTO feeds (
        id, url, redirected_from_url, title, category, enabled,
        poll_suspended_reason, last_http_status, error_count, last_error, last_fetch_status,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 0, 'gone_410', 410, 3, 'HTTP 410 Gone', 'error', ?, ?)`,
    ).run(
      'migrated-feed-1',
      'https://new-canonical.example/feed.xml',
      'https://legacy-source.example/rss.xml',
      'Canonical Title',
      'OldFolder',
      now,
      now,
    );

    const preRedirectOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="MigratedFolder">
      <outline text="Updated Via Legacy URL" xmlUrl="https://legacy-source.example/rss.xml" fmmEnabled="true" />
    </outline>
  </body>
</opml>`;

    const countBefore = Number(
      db.prepare('SELECT COUNT(*) FROM feeds').pluck().get(),
    );
    expect(importOpml(preRedirectOpml)).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'migrated-feed-1',
          enabled: true,
          title: 'Updated Via Legacy URL',
          category: 'MigratedFolder',
          openMode: null,
        },
      ],
    });
    expect(db.prepare('SELECT COUNT(*) FROM feeds').pluck().get()).toBe(
      countBefore,
    );
    expect(
      db
        .prepare(
          `SELECT id, url, redirected_from_url, title, category, enabled,
                  poll_suspended_reason, last_http_status, error_count, last_error
           FROM feeds WHERE id = 'migrated-feed-1'`,
        )
        .get(),
    ).toEqual({
      id: 'migrated-feed-1',
      url: 'https://new-canonical.example/feed.xml',
      redirected_from_url: 'https://legacy-source.example/rss.xml',
      title: 'Updated Via Legacy URL',
      category: 'MigratedFolder',
      enabled: 1,
      poll_suspended_reason: null,
      last_http_status: null,
      error_count: 0,
      last_error: null,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'migrated-feed-1'",
        )
        .pluck()
        .get(),
    ).toBe(1);

    // 2. Flat OPML and fmmEnabled="true" on an already enabled=1 suspended feed preserve suspension, whereas explicit fmmSuspendedReason="" clears suspension
    db.prepare(
      "DELETE FROM jobs WHERE json_extract(payload, '$.feedId') = 'migrated-feed-1'",
    ).run();
    db.prepare(
      `UPDATE feeds
       SET enabled = 1,
           poll_suspended_reason = 'error_limit',
           last_http_status = 503,
           error_count = 10,
           last_error = 'HTTP 503',
           last_fetch_status = 'error'
       WHERE id = 'migrated-feed-1'`,
    ).run();
    const flatOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="MigratedFolder">
      <outline text="Updated Via Legacy URL" xmlUrl="https://new-canonical.example/feed.xml" />
    </outline>
  </body>
</opml>`;
    expect(importOpml(flatOpml)).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 1,
      errors: [],
      updatedFeeds: [],
    });
    expect(
      db
        .prepare(
          "SELECT poll_suspended_reason FROM feeds WHERE id = 'migrated-feed-1'",
        )
        .pluck()
        .get(),
    ).toBe('error_limit');

    const alreadyEnabledOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="MigratedFolder">
      <outline text="Updated Via Legacy URL" xmlUrl="https://new-canonical.example/feed.xml" fmmEnabled="true" />
    </outline>
  </body>
</opml>`;
    expect(importOpml(alreadyEnabledOpml)).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 1,
      errors: [],
      updatedFeeds: [],
    });
    expect(
      db
        .prepare(
          "SELECT poll_suspended_reason FROM feeds WHERE id = 'migrated-feed-1'",
        )
        .pluck()
        .get(),
    ).toBe('error_limit');

    const explicitResumeOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="MigratedFolder">
      <outline text="Updated Via Legacy URL" xmlUrl="https://new-canonical.example/feed.xml" fmmEnabled="true" fmmSuspendedReason="" />
    </outline>
  </body>
</opml>`;
    expect(importOpml(explicitResumeOpml)).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'migrated-feed-1',
          enabled: true,
          title: 'Updated Via Legacy URL',
          category: 'MigratedFolder',
          openMode: null,
        },
      ],
    });
    expect(
      db
        .prepare(
          `SELECT enabled, poll_suspended_reason, last_http_status, error_count, last_error
           FROM feeds WHERE id = 'migrated-feed-1'`,
        )
        .get(),
    ).toEqual({
      enabled: 1,
      poll_suspended_reason: null,
      last_http_status: null,
      error_count: 0,
      last_error: null,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'migrated-feed-1'",
        )
        .pluck()
        .get(),
    ).toBe(1);

    // 3. Duplicate outlines in the same OPML toggling false -> true -> false cancel queued work without leaving a resumed fetch
    db.prepare(
      "DELETE FROM jobs WHERE json_extract(payload, '$.feedId') = 'migrated-feed-1'",
    ).run();
    db.prepare(
      "UPDATE feeds SET enabled = 0 WHERE id = 'migrated-feed-1'",
    ).run();
    const toggleBackOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="MigratedFolder">
      <outline text="Enable First" xmlUrl="https://new-canonical.example/feed.xml" fmmEnabled="true" />
      <outline text="Disable Again" xmlUrl="https://new-canonical.example/feed.xml" fmmEnabled="false" />
    </outline>
  </body>
</opml>`;
    expect(importOpml(toggleBackOpml)).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'migrated-feed-1',
          enabled: false,
          title: 'Disable Again',
          category: 'MigratedFolder',
          openMode: null,
        },
      ],
    });
    expect(
      db
        .prepare("SELECT enabled FROM feeds WHERE id = 'migrated-feed-1'")
        .pluck()
        .get(),
    ).toBe(0);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE status = 'queued' AND json_extract(payload, '$.feedId') = 'migrated-feed-1'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // 4. Embedded URL credentials are redacted in redactUrlCredentials, exportOpml, and importOpml error strings
    const credPair = ['urlonly-member', 's3cr3t-tok'].join(':');
    const credFeedUrl = `https://${credPair}@private-opml.example/feed.xml`;
    const credSiteUrl = `https://${credPair}@private-opml.example/`;

    expect(redactUrlCredentials(credFeedUrl)).toBe(
      'https://private-opml.example/feed.xml',
    );

    db.prepare(
      'INSERT INTO feeds (id, url, title, site_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('cred-export-feed', credFeedUrl, '', credSiteUrl, now, now);

    const exported = exportOpml();
    expect(exported).toContain(
      'xmlUrl="https://private-opml.example/feed.xml"',
    );
    expect(exported).toContain('htmlUrl="https://private-opml.example/"');
    expect(exported).not.toContain('urlonly-member');
    expect(exported).not.toContain('s3cr3t-tok');

    const credentialImport = importOpml(
      `<opml version="2.0"><body><outline text="Cred" xmlUrl="${credFeedUrl}" /></body></opml>`,
    );
    expect(credentialImport.errors).toEqual([]);
    expect(exportOpml()).not.toContain('s3cr3t-tok');
  });
  it('round-trips fmmRemoveSelector and imports Miniflux rewrite_rules remove(...) directives', () => {
    const db = getDb();
    const now = Date.now();
    const roundTripUrl = 'https://remove-opml.example/feed.xml';

    try {
      db.prepare(
        `INSERT INTO feeds (
          id, url, title, enabled, fetch_full_text, css_selector, remove_selector, created_at, updated_at
        ) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?)`,
      ).run(
        'remove-opml-feed',
        roundTripUrl,
        'Remove Selector Feed',
        'article .story-body',
        '.ad-slot, [data-widget="newsletter"]',
        now,
        now,
      );

      const exported = exportOpml();
      expect(exported).toContain(
        'fmmRemoveSelector=".ad-slot, [data-widget=&quot;newsletter&quot;]"',
      );

      db.prepare('DELETE FROM feeds WHERE id = ?').run('remove-opml-feed');
      const item = exported
        .split('\n')
        .find((line) => line.includes(roundTripUrl));
      expect(item).toBeDefined();
      expect(
        importOpml(`<opml version="2.0"><body>${item}</body></opml>`),
      ).toMatchObject({
        imported: 1,
        added: 1,
        errors: [],
      });

      expect(
        db
          .prepare(
            'SELECT fetch_full_text, css_selector, remove_selector FROM feeds WHERE url = ?',
          )
          .get(roundTripUrl),
      ).toEqual({
        fetch_full_text: 1,
        css_selector: 'article .story-body',
        remove_selector: '.ad-slot, [data-widget="newsletter"]',
      });

      const minifluxRewriteOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Miniflux Remove Single" xmlUrl="https://miniflux-remove-1.example/rss" crawler="true" scraper_rules="article" rewrite_rules='remove(".ads, #sidebar")' />
    <outline text="Miniflux Remove Multi" xmlUrl="https://miniflux-remove-2.example/rss" crawler="true" rewrite_rules='add_image_title|remove(".newsletter-box")|remove(".share-links")' />
    <outline text="Miniflux Invalid Remove" xmlUrl="https://miniflux-remove-bad.example/rss" rewrite_rules='remove("div[")' />
  </body>
</opml>`;
      expect(importOpml(minifluxRewriteOpml)).toEqual({
        imported: 3,
        added: 3,
        updated: 0,
        unchanged: 0,
        errors: [],
        updatedFeeds: [],
      });

      expect(
        db
          .prepare(
            'SELECT fetch_full_text, css_selector, remove_selector FROM feeds WHERE url = ?',
          )
          .get('https://miniflux-remove-1.example/rss'),
      ).toEqual({
        fetch_full_text: 1,
        css_selector: 'article',
        remove_selector: '.ads, #sidebar',
      });
      expect(
        db
          .prepare('SELECT remove_selector FROM feeds WHERE url = ?')
          .get('https://miniflux-remove-2.example/rss'),
      ).toEqual({
        remove_selector: '.newsletter-box, .share-links',
      });
      expect(
        db
          .prepare('SELECT remove_selector FROM feeds WHERE url = ?')
          .get('https://miniflux-remove-bad.example/rss'),
      ).toEqual({
        remove_selector: '',
      });

      // Re-importing with updated fmmRemoveSelector merges into existing feed (#263)
      const mergeRemoveOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Remove Selector Feed" xmlUrl="${roundTripUrl}" fmmRemoveSelector=".promo-banner" />
  </body>
</opml>`;
      expect(importOpml(mergeRemoveOpml)).toMatchObject({
        imported: 1,
        added: 0,
        updated: 1,
        unchanged: 0,
        errors: [],
        updatedFeeds: [
          expect.objectContaining({
            enabled: true,
            title: 'Remove Selector Feed',
            category: '',
            openMode: null,
          }),
        ],
      });
      expect(
        db
          .prepare('SELECT remove_selector FROM feeds WHERE url = ?')
          .get(roundTripUrl),
      ).toEqual({
        remove_selector: '.promo-banner',
      });
    } finally {
      db.prepare('DELETE FROM feeds WHERE url IN (?, ?, ?, ?)').run(
        roundTripUrl,
        'https://miniflux-remove-1.example/rss',
        'https://miniflux-remove-2.example/rss',
        'https://miniflux-remove-bad.example/rss',
      );
    }
  });

  it('preserves a single atomic importOpml export (#272) and coordinates Miniflux rewrite_rules backfill with #222 redirected_from_url and poll_suspended_reason', async () => {
    const opmlMod = await import('./opml');
    expect(typeof opmlMod.importOpml).toBe('function');
    expect('importOpmlDetailed' in opmlMod).toBe(false);

    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, fetch_full_text, css_selector, remove_selector,
        poll_suspended_reason, last_http_status, redirected_from_url, created_at, updated_at
      ) VALUES (
        'migrated-miniflux-feed',
        'https://canonical.example/feed.xml',
        'Migrated Miniflux Feed',
        1,
        1,
        '',
        '',
        'error_limit',
        503,
        'https://legacy-redirect.example/rss',
        ?,
        ?
      )`,
    ).run(now, now);

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at
      ) VALUES (
        'migrated-unread-1',
        'migrated-miniflux-feed',
        'https://canonical.example/posts/1',
        'Migrated Unread',
        'Summary',
        '<p>Old body</p>',
        0,
        0,
        0,
        ?,
        ?,
        ?
      )`,
    ).run(now, now, now);

    // 1. Importing Miniflux OPML referencing pre-redirect xmlUrl updates canonical feed's remove_selector, preserves poll_suspended_reason on third-party OPML, and queues forced backfill
    vi.mocked(wakePoller).mockClear();
    const minifluxImport = importOpml(
      `<opml version="2.0"><body>
        <outline text="Migrated Miniflux Feed" xmlUrl="https://legacy-redirect.example/rss" crawler="true" scraper_rules="article.post" rewrite_rules='remove(".cookie-banner")|remove("#promo")'/>
      </body></opml>`,
    );
    expect(minifluxImport).toEqual({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'migrated-miniflux-feed',
          enabled: true,
          title: 'Migrated Miniflux Feed',
          category: '',
          openMode: null,
        },
      ],
    });
    expect(wakePoller).toHaveBeenCalledTimes(1);
    expect(
      db
        .prepare(
          'SELECT url, css_selector, remove_selector, poll_suspended_reason, last_http_status FROM feeds WHERE id = ?',
        )
        .get('migrated-miniflux-feed'),
    ).toEqual({
      url: 'https://canonical.example/feed.xml',
      css_selector: 'article.post',
      remove_selector: '.cookie-banner, #promo',
      poll_suspended_reason: 'error_limit',
      last_http_status: 503,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'migrated-unread-1' AND json_extract(payload, '$.forceOverwrite') = 1",
        )
        .pluck()
        .get(),
    ).toBe(1);

    // 2. Explicit fmmSuspendedReason="" on an enabled=1 suspended feed clears poll_suspended_reason and queues forced feed_fetch
    vi.mocked(wakePoller).mockClear();
    const resumeSuspended = importOpml(
      `<opml version="1.0"><body>
        <outline text="Migrated Miniflux Feed" xmlUrl="https://canonical.example/feed.xml" fmmEnabled="true" fmmSuspendedReason=""/>
      </body></opml>`,
    );
    expect(resumeSuspended.updated).toBe(1);
    expect(wakePoller).toHaveBeenCalledTimes(1);
    expect(
      db
        .prepare(
          'SELECT poll_suspended_reason, last_http_status FROM feeds WHERE id = ?',
        )
        .get('migrated-miniflux-feed'),
    ).toEqual({
      poll_suspended_reason: null,
      last_http_status: null,
    });

    // 3. Atomic transaction rollback: if post-outline job reconciliation fails inside importTx, zero new feeds or updated selectors persist
    db.exec(`
      CREATE TEMP TRIGGER abort_opml_crawl_enqueue
      BEFORE INSERT ON jobs
      WHEN NEW.type = 'feed_fetch' AND json_extract(NEW.payload, '$.feedId') != 'migrated-miniflux-feed'
      BEGIN
        SELECT RAISE(ABORT, 'simulated jobs table failure');
      END;
    `);
    vi.mocked(wakePoller).mockClear();
    expect(() =>
      importOpml(
        `<opml version="1.0"><body>
          <outline text="Migrated Miniflux Feed" xmlUrl="https://canonical.example/feed.xml" fmmRemoveSelector=".should-rollback"/>
          <outline text="Atomic Rollback Feed" xmlUrl="https://atomic-rollback.example/rss.xml"/>
        </body></opml>`,
      ),
    ).toThrow('simulated jobs table failure');
    db.exec('DROP TRIGGER abort_opml_crawl_enqueue;');

    expect(wakePoller).not.toHaveBeenCalled();
    expect(
      db
        .prepare('SELECT COUNT(*) FROM feeds WHERE url = ?')
        .pluck()
        .get('https://atomic-rollback.example/rss.xml'),
    ).toBe(0);
    expect(
      db
        .prepare('SELECT remove_selector FROM feeds WHERE id = ?')
        .get('migrated-miniflux-feed'),
    ).toEqual({
      remove_selector: '.cookie-banner, #promo',
    });
  });

  it('auto-clears non-redirect suspensions, resets error state, and queues superseding feed_fetch jobs on non-full OPML fetch config fixes', async () => {
    const { revealFeedSecret } = await import('./feed-auth');
    const db = getDb();
    const now = Date.now();
    const basicAuthCreds = ['new-opml-user', 'new-opml-pass'].join(':');

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, user_agent,
        source_type, source_metadata, etag,
        poll_suspended_reason, error_count, last_error, last_http_status, last_fetch_status,
        created_at, updated_at
      ) VALUES
        ('recover-cookie', 'https://recover-cookie.example/rss.xml', 'Recover Cookie', 'Tech', 1, 0, '', 'rss', '{}', '"etag-cookie"', 'error_limit', 5, 'HTTP 403 Forbidden', 403, 'error', ?, ?),
        ('recover-ua', 'https://recover-ua.example/rss.xml', 'Recover UA', 'Tech', 1, 0, '', 'rss', '{}', '"etag-ua"', 'error_limit', 4, 'HTTP 403 Forbidden', 403, 'error', ?, ?),
        ('recover-basic', 'https://recover-basic.example/rss.xml', 'Recover Basic', 'Tech', 1, 0, '', 'rss', '{}', '"etag-basic"', 'error_limit', 3, 'HTTP 401 Unauthorized', 401, 'error', ?, ?),
        ('recover-proxy', 'https://recover-proxy.example/rss.xml', 'Recover Proxy', 'Tech', 1, 0, '', 'rss', '{}', '"etag-proxy"', 'error_limit', 5, 'HTTP 429 Too Many Requests', 429, 'error', ?, ?),
        ('recover-scrape', 'https://recover-scrape.example/news', 'Recover Scrape', 'Tech', 1, 0, '', 'web_scrape', '{"item_selector":"article.old","title_selector":"h2","link_selector":"a"}', '"etag-scrape"', 'error_limit', 5, 'No matching items', 200, 'error', ?, ?)`,
    ).run(now, now, now, now, now, now, now, now, now, now);

    const feedIds = [
      'recover-cookie',
      'recover-ua',
      'recover-basic',
      'recover-proxy',
      'recover-scrape',
    ];
    db.prepare(
      `DELETE FROM jobs WHERE type = 'feed_fetch' AND json_extract(payload, '$.feedId') IN (${feedIds.map(() => '?').join(', ')})`,
    ).run(...feedIds);

    // Seed an existing queued feed_fetch job to verify superseding replacement
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('stale-fetch-cookie', 'feed_fetch', 'queued', '{"feedId":"recover-cookie"}', 0, 3, ?, ?)`,
    ).run(now + 60_000, now);

    vi.mocked(wakePoller).mockClear();
    const result = importOpml(
      `<opml version="2.0" xmlns:frss="https://freshrss.org/opml"><body>
        <outline text="Recover Cookie" xmlUrl="https://recover-cookie.example/rss.xml" frss:CURLOPT_COOKIE="session=fresh-cookie-token"/>
        <outline text="Recover UA" xmlUrl="https://recover-ua.example/rss.xml" frss:CURLOPT_USERAGENT="CustomFreshRSSBot/2.0"/>
        <outline text="Recover Basic" xmlUrl="https://${basicAuthCreds}@recover-basic.example/rss.xml"/>
        <outline text="Recover Proxy" xmlUrl="https://recover-proxy.example/rss.xml" fmmUseProxy="true"/>
        <outline text="Recover Scrape" xmlUrl="https://recover-scrape.example/news" fmmSourceType="web_scrape" fmmWebScrapeItemSelector="article.new" fmmWebScrapeTitleSelector="h2.title" fmmWebScrapeLinkSelector="a.link"/>
      </body></opml>`,
    );

    expect(result.updated).toBe(5);
    expect(result.errors).toEqual([]);
    expect(wakePoller).toHaveBeenCalledTimes(1);

    for (const id of feedIds) {
      expect(
        db
          .prepare(
            'SELECT poll_suspended_reason, error_count, last_error, last_http_status, last_fetch_status FROM feeds WHERE id = ?',
          )
          .get(id),
      ).toEqual({
        poll_suspended_reason: null,
        error_count: 0,
        last_error: null,
        last_http_status: null,
        last_fetch_status: 'never',
      });

      const queuedJobs = db
        .prepare(
          "SELECT id, payload, scheduled_at FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = ?",
        )
        .all(id) as Array<{
        id: string;
        payload: string;
        scheduled_at: number;
      }>;
      expect(queuedJobs).toHaveLength(1);
      expect(queuedJobs[0].scheduled_at).toBeLessThanOrEqual(Date.now());
      expect(JSON.parse(queuedJobs[0].payload)).toMatchObject({
        feedId: id,
        force: true,
        supersedeProcessing: true,
      });
    }

    const cookieRow = db
      .prepare('SELECT cookie_header FROM feeds WHERE id = ?')
      .get('recover-cookie') as { cookie_header: string };
    expect(revealFeedSecret(cookieRow.cookie_header)).toBe(
      'session=fresh-cookie-token',
    );

    expect(
      db.prepare('SELECT user_agent FROM feeds WHERE id = ?').get('recover-ua'),
    ).toEqual({ user_agent: 'CustomFreshRSSBot/2.0' });

    const basicRow = db
      .prepare('SELECT auth_username, auth_password FROM feeds WHERE id = ?')
      .get('recover-basic') as { auth_username: string; auth_password: string };
    expect(basicRow.auth_username).toBe('new-opml-user');
    expect(revealFeedSecret(basicRow.auth_password)).toBe('new-opml-pass');

    expect(
      db
        .prepare('SELECT use_proxy FROM feeds WHERE id = ?')
        .get('recover-proxy'),
    ).toEqual({ use_proxy: 1 });

    const scrapeRow = db
      .prepare(
        'SELECT source_type, source_metadata, etag FROM feeds WHERE id = ?',
      )
      .get('recover-scrape') as {
      source_type: string;
      source_metadata: string;
      etag: string | null;
    };
    expect(scrapeRow.source_type).toBe('web_scrape');
    expect(scrapeRow.etag).toBeNull();
    expect(JSON.parse(scrapeRow.source_metadata)).toEqual({
      item_selector: 'article.new',
      title_selector: 'h2.title',
      link_selector: 'a.link',
    });
  });

  it('preserves suspensions on non-full OPML updates for redirect suspensions, gone_410 web_scrape-only updates, explicit fmmSuspendedReason directives, disabled feeds, and non-fetch crawl selectors', () => {
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, user_agent,
        css_selector, remove_selector, source_type, source_metadata,
        poll_suspended_reason, error_count, last_error, last_http_status, last_fetch_status,
        created_at, updated_at
      ) VALUES
        ('keep-auth-redirect', 'https://keep-auth-redirect.example/rss.xml', 'Keep Auth Redirect', 'Tech', 1, 0, '', '', '', 'rss', '{"pending_redirect_url":"https://moved-auth.example/rss.xml"}', 'auth_redirect', 1, 'Cross-origin redirect', 301, 'error', ?, ?),
        ('keep-dup-redirect', 'https://keep-dup-redirect.example/rss.xml', 'Keep Dup Redirect', 'Tech', 1, 0, '', '', '', 'rss', '{"pending_redirect_url":"https://existing-dup.example/rss.xml"}', 'duplicate_redirect', 1, 'Duplicate redirect', 301, 'error', ?, ?),
        ('keep-gone-scrape', 'https://keep-gone-scrape.example/news', 'Keep Gone Scrape', 'Tech', 1, 0, '', '', '', 'web_scrape', '{"item_selector":"article.old","title_selector":"h2","link_selector":"a"}', 'gone_410', 1, 'HTTP 410 Gone', 410, 'error', ?, ?),
        ('keep-explicit-directive', 'https://keep-explicit-directive.example/rss.xml', 'Keep Explicit', 'Tech', 1, 0, '', '', '', 'rss', '{}', 'error_limit', 5, 'HTTP 503', 503, 'error', ?, ?),
        ('keep-disabled', 'https://keep-disabled.example/rss.xml', 'Keep Disabled', 'Tech', 0, 0, '', '', '', 'rss', '{}', 'error_limit', 5, 'HTTP 403', 403, 'error', ?, ?),
        ('keep-crawl-only', 'https://keep-crawl-only.example/rss.xml', 'Keep Crawl Only', 'Tech', 1, 0, '', '', '', 'rss', '{}', 'error_limit', 5, 'HTTP 503', 503, 'error', ?, ?)`,
    ).run(now, now, now, now, now, now, now, now, now, now, now, now);

    const feedIds = [
      'keep-auth-redirect',
      'keep-dup-redirect',
      'keep-gone-scrape',
      'keep-explicit-directive',
      'keep-disabled',
      'keep-crawl-only',
    ];
    db.prepare(
      `DELETE FROM jobs WHERE type = 'feed_fetch' AND json_extract(payload, '$.feedId') IN (${feedIds.map(() => '?').join(', ')})`,
    ).run(...feedIds);

    vi.mocked(wakePoller).mockClear();
    const result = importOpml(
      `<opml version="2.0" xmlns:frss="https://freshrss.org/opml"><body>
        <outline text="Keep Auth Redirect" xmlUrl="https://keep-auth-redirect.example/rss.xml" frss:CURLOPT_COOKIE="session=new-cookie" frss:CURLOPT_USERAGENT="NewUA/1.0"/>
        <outline text="Keep Dup Redirect" xmlUrl="https://keep-dup-redirect.example/rss.xml" fmmUseProxy="true"/>
        <outline text="Keep Gone Scrape" xmlUrl="https://keep-gone-scrape.example/news" fmmSourceType="web_scrape" fmmWebScrapeItemSelector="article.new" fmmWebScrapeTitleSelector="h2.new" fmmWebScrapeLinkSelector="a.new"/>
        <outline text="Keep Explicit" xmlUrl="https://keep-explicit-directive.example/rss.xml" fmmUseProxy="true" fmmSuspendedReason="error_limit"/>
        <outline text="Keep Disabled" xmlUrl="https://keep-disabled.example/rss.xml" frss:CURLOPT_COOKIE="session=disabled-cookie" frss:CURLOPT_USERAGENT="DisabledUA/1.0" fmmUseProxy="true"/>
        <outline text="Keep Crawl Only" xmlUrl="https://keep-crawl-only.example/rss.xml" fmmCssSelector="main article" fmmRemoveSelector=".ads"/>
      </body></opml>`,
    );

    expect(result.updated).toBe(6);
    expect(result.errors).toEqual([]);
    expect(wakePoller).not.toHaveBeenCalled();

    expect(
      db
        .prepare(
          'SELECT poll_suspended_reason, error_count, user_agent FROM feeds WHERE id = ?',
        )
        .get('keep-auth-redirect'),
    ).toEqual({
      poll_suspended_reason: 'auth_redirect',
      error_count: 1,
      user_agent: 'NewUA/1.0',
    });

    expect(
      db
        .prepare(
          'SELECT poll_suspended_reason, error_count, use_proxy FROM feeds WHERE id = ?',
        )
        .get('keep-dup-redirect'),
    ).toEqual({
      poll_suspended_reason: 'duplicate_redirect',
      error_count: 1,
      use_proxy: 1,
    });

    const goneScrape = db
      .prepare(
        'SELECT poll_suspended_reason, error_count, source_metadata FROM feeds WHERE id = ?',
      )
      .get('keep-gone-scrape') as {
      poll_suspended_reason: string;
      error_count: number;
      source_metadata: string;
    };
    expect(goneScrape.poll_suspended_reason).toBe('gone_410');
    expect(goneScrape.error_count).toBe(1);
    expect(JSON.parse(goneScrape.source_metadata)).toEqual({
      item_selector: 'article.new',
      title_selector: 'h2.new',
      link_selector: 'a.new',
    });

    expect(
      db
        .prepare(
          'SELECT poll_suspended_reason, error_count, use_proxy FROM feeds WHERE id = ?',
        )
        .get('keep-explicit-directive'),
    ).toEqual({
      poll_suspended_reason: 'error_limit',
      error_count: 5,
      use_proxy: 1,
    });

    expect(
      db
        .prepare(
          'SELECT enabled, poll_suspended_reason, error_count, use_proxy, user_agent FROM feeds WHERE id = ?',
        )
        .get('keep-disabled'),
    ).toEqual({
      enabled: 0,
      poll_suspended_reason: 'error_limit',
      error_count: 5,
      use_proxy: 1,
      user_agent: 'DisabledUA/1.0',
    });

    expect(
      db
        .prepare(
          'SELECT poll_suspended_reason, error_count, css_selector, remove_selector FROM feeds WHERE id = ?',
        )
        .get('keep-crawl-only'),
    ).toEqual({
      poll_suspended_reason: 'error_limit',
      error_count: 5,
      css_selector: 'main article',
      remove_selector: '.ads',
    });

    for (const id of feedIds) {
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') = ?",
          )
          .pluck()
          .get(id),
      ).toBe(0);
    }
  });

  it('round-trips unmodified exportOpml keeping gone_410 and auth_redirect feeds suspended with 0 forced feed_fetch jobs while preserving fmmRedirectedFromUrl and fmmAuthUsername', async () => {
    const { protectFeedSecret } = await import('./feed-auth');
    const db = getDb();
    const now = Date.now();
    const legacyRedirectCreds = ['legacy-redir-user', 'legacy-redir-pass'].join(
      ':',
    );

    db.prepare(
      `INSERT INTO feeds (
        id, url, redirected_from_url, title, category, enabled,
        poll_suspended_reason, last_http_status, error_count, last_error, last_fetch_status,
        auth_username, auth_password, cookie_header, created_at, updated_at
      ) VALUES
        (?, ?, ?, ?, 'Retired', 1, 'gone_410', 410, 1, 'HTTP 410 Gone', 'error', '', '', '', ?, ?),
        (?, ?, ?, ?, 'Members', 1, 'auth_redirect', 401, 1, 'Cross-origin permanent redirect to https://auth-new.example/feed.xml paused to protect stored credentials.', 'error', ?, ?, ?, ?, ?)`,
    ).run(
      'rt-gone-410',
      'https://retired-410.example/feed.xml',
      `https://${legacyRedirectCreds}@retired-old.example/rss.xml`,
      'Retired 410 Feed',
      now,
      now,
      'rt-auth-redirect',
      'https://auth-current.example/rss.xml',
      'https://auth-legacy.example/rss.xml',
      'Members Redirected Feed',
      'subscriber@members.example',
      protectFeedSecret('roundtrip-secret-password'),
      protectFeedSecret('session=roundtrip-secret-cookie'),
      now,
      now,
    );

    db.prepare(
      "DELETE FROM jobs WHERE type = 'feed_fetch' AND json_extract(payload, '$.feedId') IN ('rt-gone-410', 'rt-auth-redirect')",
    ).run();

    const exportedXml = exportOpml();
    expect(exportedXml).toContain('fmmSuspendedReason="gone_410"');
    expect(exportedXml).toContain('fmmSuspendedReason="auth_redirect"');
    expect(exportedXml).toContain(
      'fmmRedirectedFromUrl="https://retired-old.example/rss.xml"',
    );
    expect(exportedXml).toContain(
      'fmmRedirectedFromUrl="https://auth-legacy.example/rss.xml"',
    );
    expect(exportedXml).toContain(
      'fmmAuthUsername="subscriber@members.example"',
    );
    for (const secret of [
      'legacy-redir-user',
      'legacy-redir-pass',
      'roundtrip-secret-password',
      'roundtrip-secret-cookie',
      'v1:',
    ]) {
      expect(exportedXml).not.toContain(secret);
    }

    const parsedOutlines = parseOpml(exportedXml);
    const parsedGone = parsedOutlines.find(
      (item) => item.xmlUrl === 'https://retired-410.example/feed.xml',
    );
    const parsedAuth = parsedOutlines.find(
      (item) => item.xmlUrl === 'https://auth-current.example/rss.xml',
    );
    expect(parsedGone).toMatchObject({
      fmmEnabled: 'true',
      fmmSuspendedReason: 'gone_410',
      fmmRedirectedFromUrl: 'https://retired-old.example/rss.xml',
    });
    expect(parsedAuth).toMatchObject({
      fmmEnabled: 'true',
      fmmSuspendedReason: 'auth_redirect',
      fmmRedirectedFromUrl: 'https://auth-legacy.example/rss.xml',
      fmmAuthUsername: 'subscriber@members.example',
    });

    // 1. Re-importing unmodified exportOpml over existing rows keeps both feeds suspended with 0 forced feed_fetch jobs
    const inPlaceSummary = importOpml(exportedXml);
    expect(inPlaceSummary.errors).toEqual([]);
    expect(
      db
        .prepare(
          'SELECT id, enabled, poll_suspended_reason, redirected_from_url, auth_username FROM feeds WHERE id IN (?, ?) ORDER BY id',
        )
        .all('rt-auth-redirect', 'rt-gone-410'),
    ).toEqual([
      {
        id: 'rt-auth-redirect',
        enabled: 1,
        poll_suspended_reason: 'auth_redirect',
        redirected_from_url: 'https://auth-legacy.example/rss.xml',
        auth_username: 'subscriber@members.example',
      },
      {
        id: 'rt-gone-410',
        enabled: 1,
        poll_suspended_reason: 'gone_410',
        redirected_from_url: 'https://retired-old.example/rss.xml',
        auth_username: '',
      },
    ]);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') IN ('rt-gone-410', 'rt-auth-redirect')",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // 2. Deleting both feeds and importing unmodified exportOpml restores suspension, redirect history, and username with 0 forced feed_fetch jobs
    db.prepare('DELETE FROM feeds WHERE id IN (?, ?)').run(
      'rt-gone-410',
      'rt-auth-redirect',
    );
    vi.mocked(wakePoller).mockClear();
    const freshImportSummary = importOpml(exportedXml);
    expect(freshImportSummary.errors).toEqual([]);
    expect(freshImportSummary.added).toBe(2);

    const restoredRows = db
      .prepare(
        'SELECT id, url, enabled, poll_suspended_reason, redirected_from_url, auth_username, auth_password, cookie_header FROM feeds WHERE url IN (?, ?) ORDER BY url',
      )
      .all(
        'https://auth-current.example/rss.xml',
        'https://retired-410.example/feed.xml',
      ) as Array<{
      id: string;
      url: string;
      enabled: number;
      poll_suspended_reason: string | null;
      redirected_from_url: string | null;
      auth_username: string;
      auth_password: string;
      cookie_header: string;
    }>;
    expect(restoredRows).toMatchObject([
      {
        url: 'https://auth-current.example/rss.xml',
        enabled: 1,
        poll_suspended_reason: 'auth_redirect',
        redirected_from_url: 'https://auth-legacy.example/rss.xml',
        auth_username: 'subscriber@members.example',
        auth_password: '',
        cookie_header: '',
      },
      {
        url: 'https://retired-410.example/feed.xml',
        enabled: 1,
        poll_suspended_reason: 'gone_410',
        redirected_from_url: 'https://retired-old.example/rss.xml',
        auth_username: '',
        auth_password: '',
        cookie_header: '',
      },
    ]);
    const restoredIds = restoredRows.map((row) => row.id);
    expect(
      db
        .prepare(
          `SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') IN (?, ?)`,
        )
        .pluck()
        .get(restoredIds[0], restoredIds[1]),
    ).toBe(0);
    expect(wakePoller).not.toHaveBeenCalled();
  });

  it('executes constant O(1) SQLite queries on zero-change 200-feed OPML re-imports including Reddit and redirected feeds', () => {
    const db = getDb();
    testDb.reset();
    try {
      const outlines: string[] = [];
      for (let i = 0; i < 200; i++) {
        if (i % 10 === 0) {
          outlines.push(
            `<outline text="Subreddit ${i}" type="rss" xmlUrl="https://old.reddit.com/r/topic_${i}/.rss" category="Reddit" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="true" />`,
          );
        } else if (i % 7 === 0) {
          outlines.push(
            `<outline text="Redirected ${i}" type="rss" xmlUrl="https://canon-${i}.example/feed.xml" fmmRedirectedFromUrl="https://legacy-${i}.example/rss" category="Tech" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="true" fmmCssSelector="article.body" fmmCustomTitle="true" />`,
          );
        } else {
          outlines.push(
            `<outline text="Feed ${i}" type="rss" xmlUrl="https://feed-${i}.example/rss.xml" category="News" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="true" fmmCssSelector=".post-content" fmmRemoveSelector=".ads" fmmCustomTitle="true" />`,
          );
        }
      }
      const opmlXml = `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0"><body>\n${outlines.join('\n')}\n</body></opml>`;

      const initialSummary = importOpml(opmlXml);
      expect(initialSummary).toMatchObject({
        imported: 200,
        added: 200,
        updated: 0,
        unchanged: 0,
        errors: [],
      });

      let queryExecutions = 0;
      let txInvocations = 0;
      const origPrepare = db.prepare.bind(db);
      const origTx = db.transaction.bind(db);
      const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
        sql: string,
      ) => {
        const stmt = origPrepare(sql);
        return new Proxy(stmt, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (
              typeof val === 'function' &&
              (prop === 'run' || prop === 'get' || prop === 'all')
            ) {
              return (...args: unknown[]) => {
                queryExecutions += 1;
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
      const txSpy = vi.spyOn(db, 'transaction').mockImplementation(((
        fn: (...args: unknown[]) => unknown,
      ) => {
        const wrapped = origTx(fn);
        const proxyFn = ((...args: unknown[]) => {
          txInvocations += 1;
          return wrapped(...args);
        }) as ReturnType<typeof db.transaction>;
        proxyFn.deferred = ((...args: unknown[]) => {
          txInvocations += 1;
          return wrapped.deferred(...args);
        }) as typeof wrapped.deferred;
        proxyFn.immediate = ((...args: unknown[]) => {
          txInvocations += 1;
          return wrapped.immediate(...args);
        }) as typeof wrapped.immediate;
        proxyFn.exclusive = ((...args: unknown[]) => {
          txInvocations += 1;
          return wrapped.exclusive(...args);
        }) as typeof wrapped.exclusive;
        return proxyFn;
      }) as typeof db.transaction);

      let reimportSummary;
      try {
        reimportSummary = importOpml(opmlXml);
      } finally {
        prepareSpy.mockRestore();
        txSpy.mockRestore();
      }

      expect(reimportSummary).toMatchObject({
        imported: 0,
        added: 0,
        updated: 0,
        unchanged: 200,
        errors: [],
        updatedFeeds: [],
      });
      // Exactly 1 preload SELECT and 1 outer transaction (0 per-outline savepoints or lookups)
      expect(queryExecutions).toBe(1);
      expect(txInvocations).toBe(1);
    } finally {
      testDb.reset();
    }
  });

  it('preserves exact DB rows, summaries, secret ciphertexts, and queued jobs when duplicate OPML outlines flip fmmEnabled, fmmCssSelector, or fmmRemoveSelector', async () => {
    const { protectFeedSecret } = await import('./feed-auth');
    const db = getDb();
    testDb.reset();
    try {
      const fixedNow = 1_700_000_000_000;
      const origPassCipher = protectFeedSecret('same-secret');
      const origCookieCipher = protectFeedSecret('sid=same');

      const insFeed = db.prepare(
        `INSERT INTO feeds (
          id, url, title, custom_title, category, enabled, use_proxy, fetch_full_text,
          css_selector, remove_selector, auth_username, auth_password, cookie_header,
          created_at, updated_at
        ) VALUES (?, ?, ?, 1, 'Tech', ?, 0, 1, ?, ?, 'reader', ?, ?, ?, ?)`,
      );
      // 1. Enabled 1 -> 0 -> 1 (net unchanged, secret ciphertexts & updated_at restored)
      insFeed.run(
        'flip-enabled-net-same',
        'https://flip-en-same.example/rss',
        'Flip En Same',
        1,
        'article',
        '',
        origPassCipher,
        origCookieCipher,
        fixedNow,
        fixedNow,
      );
      // 2. Enabled 1 -> 0 (net disabled, cancels active feed_fetch & crawl jobs)
      insFeed.run(
        'flip-enabled-net-off',
        'https://flip-en-off.example/rss',
        'Flip En Off',
        1,
        'article',
        '',
        '',
        '',
        fixedNow,
        fixedNow,
      );
      // 3. CssSelector '.old' -> '.mid' -> '.final' (stamps '.old' onto legacy job and queues stub crawl with '.final')
      insFeed.run(
        'flip-css-net-changed',
        'https://flip-css-chg.example/rss',
        'Flip Css Changed',
        1,
        '.old',
        '',
        '',
        '',
        fixedNow,
        fixedNow,
      );
      // 4. CssSelector '.keep' -> '.temp' -> '.keep' (net unchanged)
      insFeed.run(
        'flip-css-net-same',
        'https://flip-css-same.example/rss',
        'Flip Css Same',
        1,
        '.keep',
        '',
        '',
        '',
        fixedNow,
        fixedNow,
      );
      // 5. RemoveSelector '' -> '.ad' -> '.sponsor' (queues forceOverwrite backfill)
      insFeed.run(
        'flip-rem-net-changed',
        'https://flip-rem-chg.example/rss',
        'Flip Rem Changed',
        1,
        'article',
        '',
        '',
        '',
        fixedNow,
        fixedNow,
      );
      // 6. RemoveSelector '.keep-rm' -> '' -> '.keep-rm' (net unchanged)
      insFeed.run(
        'flip-rem-net-same',
        'https://flip-rem-same.example/rss',
        'Flip Rem Same',
        1,
        'article',
        '.keep-rm',
        '',
        '',
        fixedNow,
        fixedNow,
      );

      const insArt = db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'Post', 'Stub', '<p>Stub</p>', 'summary', 0, 0, 0, ?, ?, ?, ?)`,
      );
      insArt.run(
        'art-en-off',
        'flip-enabled-net-off',
        'https://flip-en-off.example/1',
        fixedNow,
        fixedNow,
        fixedNow,
        fixedNow,
      );
      insArt.run(
        'art-css-chg',
        'flip-css-net-changed',
        'https://flip-css-chg.example/1',
        fixedNow,
        fixedNow,
        fixedNow,
        fixedNow,
      );
      insArt.run(
        'art-rem-chg',
        'flip-rem-net-changed',
        'https://flip-rem-chg.example/1',
        fixedNow,
        fixedNow,
        fixedNow,
        fixedNow,
      );

      // Seed active job on flip-enabled-net-off to ensure disable cancels it, and legacy completed job on flip-css-net-changed
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
         VALUES ('job-off-crawl', 'article_crawl', 'queued', '{"articleId":"art-en-off","feedId":"flip-enabled-net-off"}', '{}', '', 0, 2, ?, ?),
                ('job-css-legacy', 'article_crawl', 'completed', '{"articleId":"art-css-chg","feedId":"flip-css-net-changed"}', '{"upgraded":true}', '', 1, 2, ?, ?)`,
      ).run(fixedNow, fixedNow, fixedNow, fixedNow);

      const flipXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Flip En Same" xmlUrl="https://reader:temp-secret@flip-en-same.example/rss" frssCookie="sid=temp" fmmEnabled="false" />
    <outline text="Flip En Same" xmlUrl="https://reader:same-secret@flip-en-same.example/rss" frssCookie="sid=same" fmmEnabled="true" />

    <outline text="Flip En Off" xmlUrl="https://flip-en-off.example/rss" fmmEnabled="true" />
    <outline text="Flip En Off" xmlUrl="https://flip-en-off.example/rss" fmmEnabled="false" />

    <outline text="Flip Css Changed" xmlUrl="https://flip-css-chg.example/rss" fmmCssSelector=".mid" />
    <outline text="Flip Css Changed" xmlUrl="https://flip-css-chg.example/rss" fmmCssSelector=".final" />

    <outline text="Flip Css Same" xmlUrl="https://flip-css-same.example/rss" fmmCssSelector=".temp" />
    <outline text="Flip Css Same" xmlUrl="https://flip-css-same.example/rss" fmmCssSelector=".keep" />

    <outline text="Flip Rem Changed" xmlUrl="https://flip-rem-chg.example/rss" fmmRemoveSelector=".ad" />
    <outline text="Flip Rem Changed" xmlUrl="https://flip-rem-chg.example/rss" fmmRemoveSelector=".sponsor" />

    <outline text="Flip Rem Same" xmlUrl="https://flip-rem-same.example/rss" fmmRemoveSelector="" />
    <outline text="Flip Rem Same" xmlUrl="https://flip-rem-same.example/rss" fmmRemoveSelector=".keep-rm" />
  </body>
</opml>`;

      const summary = importOpml(flipXml);
      expect(summary).toMatchObject({
        imported: 3,
        added: 0,
        updated: 3,
        unchanged: 3,
        errors: [],
      });
      expect(summary.updatedFeeds.map((f) => f.id).sort()).toEqual([
        'flip-css-net-changed',
        'flip-enabled-net-off',
        'flip-rem-net-changed',
      ]);

      // Unchanged secret & timestamp restoration
      expect(
        db
          .prepare(
            'SELECT enabled, auth_password, cookie_header, updated_at FROM feeds WHERE id = ?',
          )
          .get('flip-enabled-net-same'),
      ).toEqual({
        enabled: 1,
        auth_password: origPassCipher,
        cookie_header: origCookieCipher,
        updated_at: fixedNow,
      });
      expect(
        db
          .prepare('SELECT css_selector, updated_at FROM feeds WHERE id = ?')
          .get('flip-css-net-same'),
      ).toEqual({ css_selector: '.keep', updated_at: fixedNow });
      expect(
        db
          .prepare('SELECT remove_selector, updated_at FROM feeds WHERE id = ?')
          .get('flip-rem-net-same'),
      ).toEqual({ remove_selector: '.keep-rm', updated_at: fixedNow });

      // Updated rows & queued/cancelled jobs
      expect(
        db
          .prepare('SELECT enabled FROM feeds WHERE id = ?')
          .get('flip-enabled-net-off'),
      ).toEqual({ enabled: 0 });
      expect(
        db
          .prepare("SELECT COUNT(*) FROM jobs WHERE id = 'job-off-crawl'")
          .pluck()
          .get(),
      ).toBe(0);

      expect(
        db
          .prepare('SELECT css_selector FROM feeds WHERE id = ?')
          .get('flip-css-net-changed'),
      ).toEqual({ css_selector: '.final' });
      const cssJob = db
        .prepare("SELECT status, payload FROM jobs WHERE id = 'job-css-legacy'")
        .get() as { status: string; payload: string };
      expect(cssJob.status).toBe('queued');
      expect(JSON.parse(cssJob.payload)).toMatchObject({
        articleId: 'art-css-chg',
        feedId: 'flip-css-net-changed',
        cssSelector: '.final',
      });

      expect(
        db
          .prepare('SELECT remove_selector FROM feeds WHERE id = ?')
          .get('flip-rem-net-changed'),
      ).toEqual({ remove_selector: '.sponsor' });
      const remJob = db
        .prepare(
          "SELECT status, payload FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-rem-chg'",
        )
        .get() as { status: string; payload: string };
      expect(remJob.status).toBe('queued');
      expect(JSON.parse(remJob.payload)).toMatchObject({
        articleId: 'art-rem-chg',
        feedId: 'flip-rem-net-changed',
        forceOverwrite: true,
      });
    } finally {
      testDb.reset();
    }
  });

  it('stamps prior legacy jobs, clears failed stub tombstones, and stamps all three settings without wildcards on combined OPML selector edits', () => {
    const db = getDb();
    const now = Date.now();
    vi.mocked(wakePoller).mockClear();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text, css_selector, remove_selector, created_at, updated_at
      ) VALUES ('opml-rm-feed', 'https://opml-selectors.example/rss.xml', 'OPML Selector Feed', 'Tech', 1, 0, 1, '.old-body', '', ?, ?)`,
    ).run(now, now);

    // Seed 26 unread crawled articles + 1 failed stub tombstone, with legacy unstamped completed jobs
    for (let i = 1; i <= 26; i++) {
      const ts = now - i * 1_000;
      const artId = `opml-art-${String(i).padStart(2, '0')}`;
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, summary, content, body_origin, read, saved, published_at, fetched_at, created_at, updated_at
        ) VALUES (?, 'opml-rm-feed', ?, ?, 'Teaser', '<p>Previously crawled article body with sponsor block.</p>', 'crawled', 0, 0, ?, ?, ?, ?)`,
      ).run(
        artId,
        `https://opml-selectors.example/posts/${i}`,
        `OPML Post ${i}`,
        ts,
        ts,
        ts,
        ts,
      );
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
         VALUES (?, 'article_crawl', 'completed', ?, '{"status":"upgraded","upgraded":true}', 1, 3, ?, ?)`,
      ).run(
        `opml-legacy-job-${i}`,
        JSON.stringify({ articleId: artId, feedId: 'opml-rm-feed' }),
        ts,
        ts,
      );
    }

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, body_origin, read, saved, published_at, fetched_at, created_at, updated_at
      ) VALUES ('opml-stub-failed', 'opml-rm-feed', 'https://opml-selectors.example/posts/stub', 'Failed Stub', 'Stub', '<p>Stub</p>', 'summary', 0, 0, ?, ?, ?, ?)`,
    ).run(now - 50_000, now - 50_000, now - 50_000, now - 50_000);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES ('opml-stub-tombstone', 'article_crawl', 'failed', ?, '{"permanent":true,"retryable":false}', 'No content', 3, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'opml-stub-failed',
        feedId: 'opml-rm-feed',
      }),
      now - 40_000,
      now - 40_000,
    );

    const opmlXml = `<?xml version="1.0" encoding="UTF-8"?>
      <opml version="2.0">
        <body>
          <outline text="Tech" title="Tech">
            <outline type="rss" text="OPML Selector Feed" title="OPML Selector Feed"
              xmlUrl="https://opml-selectors.example/rss.xml"
              fmmFetchFullText="true"
              fmmUseProxy="true"
              fmmCssSelector="article.new-body"
              fmmRemoveSelector=".sponsor-unit, aside.promo" />
          </outline>
        </body>
      </opml>`;

    const summary = importOpml(opmlXml);
    expect(summary.errors).toEqual([]);
    expect(summary.updated).toBe(1);
    expect(wakePoller).toHaveBeenCalled();

    // Failed stub tombstone was cleared
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'opml-stub-tombstone'").get(),
    ).toBeUndefined();

    // Rank 26 settled job was stamped with previous settings (.old-body, '', false)
    const rank26Job = db
      .prepare(
        "SELECT status, payload FROM jobs WHERE id = 'opml-legacy-job-26'",
      )
      .get() as { status: string; payload: string };
    expect(rank26Job.status).toBe('completed');
    expect(JSON.parse(rank26Job.payload)).toEqual({
      articleId: 'opml-art-26',
      feedId: 'opml-rm-feed',
      cssSelector: '.old-body',
      removeSelector: '',
      urlRewriteRules: '',
      useProxy: false,
    });

    // Ranks 1..25 queued forceOverwrite jobs carry all settings with zero wildcards
    const queuedPayloads = db
      .prepare(
        "SELECT payload FROM jobs WHERE type = 'article_crawl' AND status = 'queued' AND json_extract(payload, '$.feedId') = 'opml-rm-feed'",
      )
      .pluck()
      .all() as string[];
    expect(queuedPayloads).toHaveLength(25);
    for (const raw of queuedPayloads) {
      expect(JSON.parse(raw)).toEqual({
        articleId: expect.stringMatching(/^opml-art-(0[1-9]|1\d|2[0-5])$/),
        feedId: 'opml-rm-feed',
        articleUrl: expect.stringMatching(
          /^https:\/\/opml-selectors\.example\/posts\/\d+$/,
        ),
        cssSelector: 'article.new-body',
        removeSelector: '.sponsor-unit, aside.promo',
        urlRewriteRules: '',
        useProxy: true,
        forceOverwrite: true,
      });
    }
  });
  it('normalizes feed:// URIs and @user@domain Mastodon handles during OPML import without misinterpreting handles as Basic Auth credentials', () => {
    const db = getDb();

    const opmlXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Fediverse &amp; Podcasts">
      <outline text="Example Feed Scheme" xmlUrl="feed://discovery-opml.example.com/rss.xml" />
      <outline text="Example Feed HTTPS" xmlUrl="feed:https://discovery-opml.example.com/atom.xml" />
      <outline text="Example Feed HTTP" xmlUrl="feed:http://legacy.discovery-opml.example.com/rss" />
      <outline text="Eugen Rochko" xmlUrl="@Gargron@mastodon.social" />
      <outline text="Protected Podcast" xmlUrl="feed://patron:s3cr3t@members.discovery-opml.example.com/private.xml" />
      <outline text="Blocked Loopback" xmlUrl="feed://127.0.0.1/private.xml" />
      <outline text="Blocked Handle" xmlUrl="@admin@localhost" />
      <outline text="Blocked JS" xmlUrl="feed:javascript:alert(1)" />
    </outline>
  </body>
</opml>`;

    const summary = importOpml(opmlXml);
    expect(summary.added).toBe(5);
    expect(summary.errors).toHaveLength(3);

    const rows = db
      .prepare(
        'SELECT url, title, auth_username, auth_password FROM feeds WHERE category = ? ORDER BY url',
      )
      .all('Fediverse & Podcasts') as Array<{
      url: string;
      title: string;
      auth_username: string;
      auth_password: string;
    }>;

    expect(rows).toEqual([
      {
        url: 'http://legacy.discovery-opml.example.com/rss',
        title: 'Example Feed HTTP',
        auth_username: '',
        auth_password: '',
      },
      {
        url: 'https://discovery-opml.example.com/atom.xml',
        title: 'Example Feed HTTPS',
        auth_username: '',
        auth_password: '',
      },
      {
        url: 'https://discovery-opml.example.com/rss.xml',
        title: 'Example Feed Scheme',
        auth_username: '',
        auth_password: '',
      },
      {
        url: 'https://mastodon.social/@Gargron.rss',
        title: 'Eugen Rochko',
        auth_username: '',
        auth_password: '',
      },
      {
        url: 'https://members.discovery-opml.example.com/private.xml',
        title: 'Protected Podcast',
        auth_username: 'patron',
        auth_password: expect.stringMatching(/^v1:/),
      },
    ]);

    const exported = exportOpml();
    expect(exported).toContain('xmlUrl="https://mastodon.social/@Gargron.rss"');
    expect(exported).toContain(
      'xmlUrl="https://discovery-opml.example.com/rss.xml"',
    );
    expect(exported).not.toContain('s3cr3t');
  });
  it('imports a 5-feed OPML file containing mdash, nbsp, copy, accented HTML entities, and unescaped query ampersands without aborting', () => {
    const db = getDb();
    db.prepare('DELETE FROM feeds').run();
    const opml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>Real-World Export &mdash; 2026</title></head>
  <body>
    <!-- Comment with raw & and &mdash; stays intact -->
    <outline text="Tech &amp; Culture">
      <outline text="Alpha &mdash; Engineering" xmlUrl="https://alpha-ent.example/rss.xml"/>
      <outline text="Beta&nbsp;Dispatch" xmlUrl="https://beta-ent.example/feed.xml"/>
      <outline text="Gamma &copy; Archive" xmlUrl="https://gamma-ent.example/atom.xml"/>
      <outline text="Delta Unescaped &amp; Query" xmlUrl="https://delta-ent.example/rss?format=xml&limit=25&copy=full"/>
      <outline text="Caf&eacute; &AMP; R&amp;D" xmlUrl="https://epsilon-ent.example/rss?tag=news&sort=top"/>
    </outline>
  </body>
</opml>`;

    const summary = importOpml(opml);
    expect(summary.errors).toEqual([]);
    expect(summary.added).toBe(5);
    expect(summary.imported).toBe(5);

    const rows = db
      .prepare('SELECT url, title, category FROM feeds ORDER BY url')
      .all() as Array<{ url: string; title: string; category: string }>;
    expect(rows).toEqual([
      {
        url: 'https://alpha-ent.example/rss.xml',
        title: 'Alpha — Engineering',
        category: 'Tech & Culture',
      },
      {
        url: 'https://beta-ent.example/feed.xml',
        title: 'Beta Dispatch',
        category: 'Tech & Culture',
      },
      {
        url: 'https://delta-ent.example/rss?format=xml&limit=25&copy=full',
        title: 'Delta Unescaped & Query',
        category: 'Tech & Culture',
      },
      {
        url: 'https://epsilon-ent.example/rss?tag=news&sort=top',
        title: 'Café & R&D',
        category: 'Tech & Culture',
      },
      {
        url: 'https://gamma-ent.example/atom.xml',
        title: 'Gamma © Archive',
        category: 'Tech & Culture',
      },
    ]);
  });

  it('normalizes feed:// and feed:http(s):// subscription links during OPML import while isolating invalid outlines into errors', () => {
    const db = getDb();
    db.prepare('DELETE FROM feeds').run();
    const opml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Legacy Feed Scheme" xmlUrl="feed://example.com/rss.xml"/>
    <outline text="Secure Feed Scheme" xmlUrl="feed:https://example.com/feed.xml" fmmRedirectedFromUrl="feed://old-feed.example.com/rss.xml"/>
    <outline text="Explicit HTTP Feed Scheme" xmlUrl="feed:http://plain.example.com/atom.xml"/>
    <outline text="Blocked Loopback Feed" xmlUrl="feed://127.0.0.1/private.xml"/>
    <outline text="Disallowed Nested Scheme" xmlUrl="feed:javascript:alert(1)"/>
  </body>
</opml>`;

    const summary = importOpml(opml);
    expect(summary.added).toBe(3);
    expect(summary.errors).toHaveLength(2);
    expect(summary.errors[0]).toContain('127.0.0.1');
    expect(summary.errors[1]).toContain('Feed URL must use http or https');

    const rows = db
      .prepare('SELECT url, title, redirected_from_url FROM feeds ORDER BY url')
      .all() as Array<{
      url: string;
      title: string;
      redirected_from_url: string | null;
    }>;
    expect(rows).toEqual([
      {
        url: 'http://plain.example.com/atom.xml',
        title: 'Explicit HTTP Feed Scheme',
        redirected_from_url: null,
      },
      {
        url: 'https://example.com/feed.xml',
        title: 'Secure Feed Scheme',
        redirected_from_url: 'https://old-feed.example.com/rss.xml',
      },
      {
        url: 'https://example.com/rss.xml',
        title: 'Legacy Feed Scheme',
        redirected_from_url: null,
      },
    ]);
  });

  it('imports public remote OPML URLs via POST /api/opml/import and blocks private/loopback/oversized URLs with HTTP 400', async () => {
    const networkMod = await import('./network');
    const { POST } = await import('../../routes/api/opml/import/+server');

    // 1. Private / loopback URLs are rejected by fetchSafe SSRF protection with HTTP 400
    for (const unsafeUrl of [
      'http://127.0.0.1:8080/feeds.opml',
      'http://localhost/subscriptions.opml',
      'http://10.0.0.5/internal.opml',
      'http://169.254.169.254/latest/meta-data/',
    ]) {
      const blockedRes = await POST({
        locals: { sessionId: 'sess-opml-remote' },
        request: new Request('http://localhost/api/opml/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: unsafeUrl }),
        }),
      } as Parameters<typeof POST>[0]);
      expect(blockedRes.status).toBe(400);
      const blockedPayload = (await blockedRes.json()) as { error: string };
      expect(blockedPayload.error).toMatch(/private network|not allowed/i);
    }

    // 2. Public remote OPML URL with ISO-8859-1 XML prolog imports subscriptions cleanly
    const latin1RemoteXml =
      '<?xml version="1.0" encoding="ISO-8859-1"?><opml version="2.0"><body><outline text="Caf\xe9 Remote &mdash; Daily" xmlUrl="https://remote-imported.example/rss.xml"/></body></opml>';
    const latin1Bytes = Uint8Array.from(latin1RemoteXml, (c) =>
      c.charCodeAt(0),
    );
    const fetchSafeSpy = vi
      .spyOn(networkMod, 'fetchSafe')
      .mockResolvedValueOnce({
        response: new Response(latin1Bytes, {
          status: 200,
          headers: { 'Content-Type': 'text/x-opml' },
        }),
        finalUrl: 'https://public-list.example/subscriptions.opml',
        permanentRedirect: false,
      });

    try {
      const okRes = await POST({
        locals: { sessionId: 'sess-opml-remote' },
        request: new Request('http://localhost/api/opml/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: 'https://public-list.example/subscriptions.opml',
          }),
        }),
      } as Parameters<typeof POST>[0]);
      expect(okRes.status).toBe(200);
      expect(fetchSafeSpy).toHaveBeenCalledWith(
        'https://public-list.example/subscriptions.opml',
        expect.any(Object),
        expect.objectContaining({
          maxBytes: networkMod.MAX_FEED_RESPONSE_BYTES,
          maxRedirects: networkMod.DEFAULT_MAX_REDIRECTS,
        }),
      );
      const okPayload = (await okRes.json()) as {
        added: number;
        errors: string[];
      };
      expect(okPayload.added).toBe(1);
      expect(okPayload.errors).toEqual([]);

      const db = getDb();
      const importedRow = db
        .prepare('SELECT title FROM feeds WHERE url = ?')
        .get('https://remote-imported.example/rss.xml') as { title: string };
      expect(importedRow.title).toBe('Café Remote — Daily');

      // 3. Oversized response error from SafeFetchError maps to HTTP 400
      fetchSafeSpy.mockRejectedValueOnce(
        new networkMod.SafeFetchError(
          'Remote response is too large',
          'response_too_large',
        ),
      );
      const largeRes = await POST({
        locals: { sessionId: 'sess-opml-remote' },
        request: new Request('http://localhost/api/opml/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: 'https://public-list.example/huge.opml',
          }),
        }),
      } as Parameters<typeof POST>[0]);
      expect(largeRes.status).toBe(400);
      expect(await largeRes.json()).toEqual({
        error: 'Remote response is too large',
      });
    } finally {
      fetchSafeSpy.mockRestore();
    }
  });

  it('filters OPML exports by Active only, category folder, or selected feed IDs while excluding paused enabled=0, retired gone_410, and encrypted secrets', async () => {
    const db = getDb();
    db.prepare('DELETE FROM feeds').run();
    const { protectFeedSecret } = await import('./feed-auth');
    const { GET } = await import('../../routes/api/opml/export/+server');
    const now = Date.now();
    const secretPw = ['export', 'secret', 'pw'].join('-');
    const secretCookie = ['sid', 'secret', 'cookie'].join('=');
    const encPw = protectFeedSecret(secretPw);
    const encCookie = protectFeedSecret(secretCookie);

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, poll_suspended_reason,
        auth_username, auth_password, cookie_header, created_at, updated_at
      ) VALUES
        ('exp-tech-active', 'https://tech-active.example/rss', 'Tech Active', 'Tech', 1, NULL, 'reader', ?, ?, ?, ?),
        ('exp-tech-paused', 'https://tech-paused.example/rss', 'Tech Paused', 'Tech', 0, NULL, '', '', '', ?, ?),
        ('exp-tech-410', 'https://tech-retired.example/rss', 'Tech Retired 410', 'Tech', 1, 'gone_410', '', '', '', ?, ?),
        ('exp-news-active', 'https://news-active.example/rss', 'News Active', 'News', 1, NULL, '', '', '', ?, ?),
        ('exp-unsorted-active', 'https://unsorted-active.example/rss', 'Unsorted Active', '', 1, NULL, '', '', '', ?, ?)`,
    ).run(encPw, encCookie, now, now, now, now, now, now, now, now, now, now);

    // Default full export includes all 5 feeds (never leaking secrets)
    const fullRes = await GET({
      locals: { sessionId: 'sess-export' },
      url: new URL('http://localhost/api/opml/export'),
    } as Parameters<typeof GET>[0]);
    const fullXml = await fullRes.text();
    expect(fullXml).toContain('https://tech-active.example/rss');
    expect(fullXml).toContain('https://tech-paused.example/rss');
    expect(fullXml).toContain('https://tech-retired.example/rss');
    expect(fullXml).not.toContain('v1:');
    expect(fullXml).not.toContain(secretPw);
    expect(fullXml).not.toContain(secretCookie);

    // 1. Active only filter excludes paused (enabled=0) and retired (gone_410)
    const activeRes = await GET({
      locals: { sessionId: 'sess-export' },
      url: new URL('http://localhost/api/opml/export?status=active'),
    } as Parameters<typeof GET>[0]);
    const activeXml = await activeRes.text();
    expect(activeXml).toContain('https://tech-active.example/rss');
    expect(activeXml).toContain('https://news-active.example/rss');
    expect(activeXml).toContain('https://unsorted-active.example/rss');
    expect(activeXml).not.toContain('https://tech-paused.example/rss');
    expect(activeXml).not.toContain('https://tech-retired.example/rss');
    expect(activeXml).not.toContain('v1:');

    // 2. Category filter excludes other categories AND paused/gone_410 by default
    const catRes = await GET({
      locals: { sessionId: 'sess-export' },
      url: new URL('http://localhost/api/opml/export?category=Tech'),
    } as Parameters<typeof GET>[0]);
    const catXml = await catRes.text();
    expect(catXml).toContain('https://tech-active.example/rss');
    expect(catXml).not.toContain('https://tech-paused.example/rss');
    expect(catXml).not.toContain('https://tech-retired.example/rss');
    expect(catXml).not.toContain('https://news-active.example/rss');
    expect(catXml).not.toContain('https://unsorted-active.example/rss');

    // Explicit status=all on category includes paused/retired within that category
    const catAllXml = exportOpml({ status: 'all', category: 'Tech' });
    expect(catAllXml).toContain('https://tech-active.example/rss');
    expect(catAllXml).toContain('https://tech-paused.example/rss');
    expect(catAllXml).toContain('https://tech-retired.example/rss');
    expect(catAllXml).not.toContain('https://news-active.example/rss');

    // 3. Selected feed IDs filter includes paused (enabled=0) and retired (gone_410) by default
    const selectedRes = await GET({
      locals: { sessionId: 'sess-export' },
      url: new URL(
        'http://localhost/api/opml/export?id=exp-tech-active&id=exp-tech-paused&id=exp-tech-410',
      ),
    } as Parameters<typeof GET>[0]);
    const selectedXml = await selectedRes.text();
    expect(selectedXml).toContain('https://tech-active.example/rss');
    expect(selectedXml).toContain('https://tech-paused.example/rss');
    expect(selectedXml).toContain('https://tech-retired.example/rss');
    expect(selectedXml).not.toContain('https://news-active.example/rss');
    expect(selectedXml).not.toContain('v1:');

    // Selecting only inactive (paused + gone_410) feed IDs still exports all selected outlines
    const inactiveOnlyRes = await GET({
      locals: { sessionId: 'sess-export' },
      url: new URL(
        'http://localhost/api/opml/export?id=exp-tech-paused&id=exp-tech-410',
      ),
    } as Parameters<typeof GET>[0]);
    const inactiveOnlyXml = await inactiveOnlyRes.text();
    expect(inactiveOnlyXml).toContain('https://tech-paused.example/rss');
    expect(inactiveOnlyXml).toContain('https://tech-retired.example/rss');
    expect(inactiveOnlyXml).not.toContain('https://tech-active.example/rss');

    // Explicit status=active with feed IDs still filters to active feeds only
    const selectedActiveRes = await GET({
      locals: { sessionId: 'sess-export' },
      url: new URL(
        'http://localhost/api/opml/export?status=active&id=exp-tech-active&id=exp-tech-paused&id=exp-tech-410',
      ),
    } as Parameters<typeof GET>[0]);
    const selectedActiveXml = await selectedActiveRes.text();
    expect(selectedActiveXml).toContain('https://tech-active.example/rss');
    expect(selectedActiveXml).not.toContain('https://tech-paused.example/rss');
    expect(selectedActiveXml).not.toContain('https://tech-retired.example/rss');
    expect(selectedActiveXml).not.toContain('https://news-active.example/rss');
  });

  it('advances pre-redirect and chained-redirect feed URLs on forward OPML migrations, scopes credentials by target origin, prevents duplicate URL collisions, and protects migrated URLs against retired-URL outlines', async () => {
    const db = getDb();
    testDb.reset();
    const { protectFeedSecret, revealFeedSecret } = await import('./feed-auth');
    const now = Date.now();

    const oldPw = ['retired', 'origin', 'pw'].join('-');
    const oldCookie = ['old_sid', 'retired'].join('=');
    const targetPw = ['target', 'origin', 'pw'].join('-');
    const targetCookie = ['new_sid', 'active'].join('=');
    const retiredAttemptPw = ['stale', 'retired', 'pw'].join('-');
    const retiredAttemptCookie = ['stale_sid', 'ignored'].join('=');

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, etag, last_modified_header,
        auth_username, auth_password, cookie_header,
        poll_suspended_reason, redirected_from_url, source_metadata,
        error_count, last_error, last_http_status, last_fetch_status,
        created_at, updated_at
      ) VALUES
        ('mig-cross', 'https://old-origin.example/rss.xml', 'Cross Origin Feed', 'News', 1, '"etag-old"', 'Wed, 01 Jan 2026 00:00:00 GMT',
         'olduser', ?, ?, 'auth_redirect', NULL, '{"pendingRedirectUrl":"https://new-origin.example/feed.xml"}',
         2, 'Cross-origin redirect paused', 301, 'error', ?, ?),
        ('mig-clear-creds', 'https://private-old.example/rss.xml', 'Moved To Public', 'News', 1, '"etag-priv"', 'Wed, 01 Jan 2026 00:00:00 GMT',
         'privuser', ?, ?, NULL, NULL, '{}',
         0, NULL, 200, 'success', ?, ?),
        ('mig-chain', 'https://mid-hop.example/rss.xml', 'Chained Feed', 'Tech', 1, '"etag-mid"', 'Thu, 02 Jan 2026 00:00:00 GMT',
         '', '', '', NULL, 'https://earliest-hop.example/rss.xml', '{}',
         0, NULL, 200, 'success', ?, ?),
        ('mig-collide-a', 'https://collide-a.example/rss.xml', 'Collide A', 'Tech', 1, '"etag-a"', 'Fri, 03 Jan 2026 00:00:00 GMT',
         '', '', '', NULL, NULL, '{}',
         0, NULL, 200, 'success', ?, ?),
        ('mig-collide-b', 'https://collide-b.example/rss.xml', 'Collide B', 'Tech', 1, '"etag-b"', 'Fri, 03 Jan 2026 00:00:00 GMT',
         '', '', '', NULL, NULL, '{}',
         0, NULL, 200, 'success', ?, ?)`,
    ).run(
      protectFeedSecret(oldPw),
      protectFeedSecret(oldCookie),
      now,
      now,
      protectFeedSecret(oldPw),
      protectFeedSecret(oldCookie),
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
    );

    const targetEmbeddedCreds = ['newuser', targetPw].join(':');
    const forwardOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0" xmlns:frss="https://freshrss.org/opml">
  <body>
    <outline text="Cross Origin Feed" type="rss" xmlUrl="https://${targetEmbeddedCreds}@new-origin.example/feed.xml" frss:CURLOPT_COOKIE="${targetCookie}" fmmRedirectedFromUrl="https://old-origin.example/rss.xml" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
    <outline text="Moved To Public" type="rss" xmlUrl="https://public-new.example/feed.xml" fmmRedirectedFromUrl="https://private-old.example/rss.xml" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
    <outline text="Chained Feed" type="rss" xmlUrl="https://final-hop.example/rss.xml" fmmRedirectedFromUrl="https://mid-hop.example/rss.xml" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
    <outline text="Collide A Migrated" type="rss" xmlUrl="https://shared-dest.example/rss.xml" fmmRedirectedFromUrl="https://collide-a.example/rss.xml" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
    <outline text="Collide B Duplicate Target" type="rss" xmlUrl="https://shared-dest.example/rss.xml" fmmRedirectedFromUrl="https://collide-b.example/rss.xml" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
  </body>
</opml>`;

    const forwardSummary = importOpml(forwardOpml);
    expect(forwardSummary.errors).toEqual([]);
    expect(forwardSummary.added).toBe(0);
    expect(forwardSummary.updated).toBe(4);

    const crossRow = db
      .prepare(
        `SELECT url, redirected_from_url, etag, last_modified_header,
                auth_username, auth_password, cookie_header,
                poll_suspended_reason, source_metadata, error_count, last_error
         FROM feeds WHERE id = 'mig-cross'`,
      )
      .get() as {
      url: string;
      redirected_from_url: string | null;
      etag: string | null;
      last_modified_header: string | null;
      auth_username: string;
      auth_password: string;
      cookie_header: string;
      poll_suspended_reason: string | null;
      source_metadata: string;
      error_count: number;
      last_error: string | null;
    };
    expect(crossRow.url).toBe('https://new-origin.example/feed.xml');
    expect(crossRow.redirected_from_url).toBe(
      'https://old-origin.example/rss.xml',
    );
    expect(crossRow.etag).toBeNull();
    expect(crossRow.last_modified_header).toBeNull();
    expect(crossRow.auth_username).toBe('newuser');
    expect(revealFeedSecret(crossRow.auth_password)).toBe(targetPw);
    expect(revealFeedSecret(crossRow.cookie_header)).toBe(targetCookie);
    expect(crossRow.poll_suspended_reason).toBeNull();
    expect(crossRow.source_metadata).toBe('{}');
    expect(crossRow.error_count).toBe(0);
    expect(crossRow.last_error).toBeNull();

    // Cross-origin forward migration without incoming credentials clears retired old-origin credentials
    const clearedCredsRow = db
      .prepare(
        `SELECT url, redirected_from_url, etag, last_modified_header,
                auth_username, auth_password, cookie_header
         FROM feeds WHERE id = 'mig-clear-creds'`,
      )
      .get() as {
      url: string;
      redirected_from_url: string | null;
      etag: string | null;
      last_modified_header: string | null;
      auth_username: string;
      auth_password: string;
      cookie_header: string;
    };
    expect(clearedCredsRow).toEqual({
      url: 'https://public-new.example/feed.xml',
      redirected_from_url: 'https://private-old.example/rss.xml',
      etag: null,
      last_modified_header: null,
      auth_username: '',
      auth_password: '',
      cookie_header: '',
    });

    // Chained migration preserves earliest redirected_from_url
    const chainRow = db
      .prepare(
        `SELECT url, redirected_from_url, etag, last_modified_header
         FROM feeds WHERE id = 'mig-chain'`,
      )
      .get() as {
      url: string;
      redirected_from_url: string | null;
      etag: string | null;
      last_modified_header: string | null;
    };
    expect(chainRow).toEqual({
      url: 'https://final-hop.example/rss.xml',
      redirected_from_url: 'https://earliest-hop.example/rss.xml',
      etag: null,
      last_modified_header: null,
    });

    // Duplicate target URL in same transaction updated collide-a instead of throwing UNIQUE constraint error on collide-b
    const collideARow = db
      .prepare("SELECT url, title FROM feeds WHERE id = 'mig-collide-a'")
      .get() as { url: string; title: string };
    const collideBRow = db
      .prepare("SELECT url FROM feeds WHERE id = 'mig-collide-b'")
      .get() as { url: string };
    expect(collideARow.url).toBe('https://shared-dest.example/rss.xml');
    expect(collideARow.title).toBe('Collide B Duplicate Target');
    expect(collideBRow.url).toBe('https://collide-b.example/rss.xml');

    // Forced feed_fetch jobs were queued for all migrated feeds
    const queuedFetchFeedIds = (
      db
        .prepare(
          `SELECT json_extract(payload, '$.feedId') AS feed_id,
                  json_extract(payload, '$.force') AS force
           FROM jobs
           WHERE type = 'feed_fetch' AND status = 'queued'`,
        )
        .all() as Array<{ feed_id: string; force: number | boolean }>
    )
      .filter((row) => Boolean(row.force))
      .map((row) => row.feed_id);
    expect(queuedFetchFeedIds).toEqual(
      expect.arrayContaining([
        'mig-cross',
        'mig-clear-creds',
        'mig-chain',
        'mig-collide-a',
      ]),
    );

    // Legacy outline carrying retired URL (both cross-origin and same-origin) must NOT downgrade feeds.url or overwrite target-origin credentials
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, auth_username, auth_password, cookie_header,
        redirected_from_url, created_at, updated_at
      ) VALUES (
        'mig-same-origin', 'https://same-host.example/v2/feed.xml', 'Same Host Feed', 'News', 1,
        'v2user', ?, ?, 'https://same-host.example/v1/rss.xml', ?, ?
      )`,
    ).run(
      protectFeedSecret(targetPw),
      protectFeedSecret(targetCookie),
      now,
      now,
    );
    const retiredEmbeddedCreds = ['staleuser', retiredAttemptPw].join(':');
    const legacyRetiredOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0" xmlns:frss="https://freshrss.org/opml">
  <body>
    <outline text="Legacy Export Name" type="rss" xmlUrl="https://${retiredEmbeddedCreds}@old-origin.example/rss.xml" frss:CURLOPT_COOKIE="${retiredAttemptCookie}" fmmAuthUsername="staleuser" />
    <outline text="Same Host Legacy" type="rss" xmlUrl="https://${retiredEmbeddedCreds}@same-host.example/v1/rss.xml" frss:CURLOPT_COOKIE="${retiredAttemptCookie}" fmmAuthUsername="staleuser" />
  </body>
</opml>`;
    const legacySummary = importOpml(legacyRetiredOpml);
    expect(legacySummary.errors).toEqual([]);
    expect(legacySummary.added).toBe(0);

    const afterSameHostRow = db
      .prepare(
        `SELECT url, redirected_from_url, auth_username, auth_password, cookie_header
         FROM feeds WHERE id = 'mig-same-origin'`,
      )
      .get() as {
      url: string;
      redirected_from_url: string | null;
      auth_username: string;
      auth_password: string;
      cookie_header: string;
    };
    expect(afterSameHostRow.url).toBe('https://same-host.example/v2/feed.xml');
    expect(afterSameHostRow.redirected_from_url).toBe(
      'https://same-host.example/v1/rss.xml',
    );
    expect(afterSameHostRow.auth_username).toBe('v2user');
    expect(revealFeedSecret(afterSameHostRow.auth_password)).toBe(targetPw);
    expect(revealFeedSecret(afterSameHostRow.cookie_header)).toBe(targetCookie);

    const afterLegacyRow = db
      .prepare(
        `SELECT url, redirected_from_url, auth_username, auth_password, cookie_header
         FROM feeds WHERE id = 'mig-cross'`,
      )
      .get() as {
      url: string;
      redirected_from_url: string | null;
      auth_username: string;
      auth_password: string;
      cookie_header: string;
    };
    expect(afterLegacyRow.url).toBe('https://new-origin.example/feed.xml');
    expect(afterLegacyRow.redirected_from_url).toBe(
      'https://old-origin.example/rss.xml',
    );
    expect(afterLegacyRow.auth_username).toBe('newuser');
    expect(revealFeedSecret(afterLegacyRow.auth_password)).toBe(targetPw);
    expect(revealFeedSecret(afterLegacyRow.cookie_header)).toBe(targetCookie);

    // Chained migration A -> B -> C: importing an intermediate historical native export for B (with fmmRedirectedFromUrl="A")
    // must NOT rewrite C back to B, overwrite C's credentials (cross-origin or same-origin), wipe C's conditional headers, or clobber C's suspension state.
    const hopAPw = ['hop', 'a', 'pw'].join('-');
    const hopBPw = ['hop', 'b', 'pw'].join('-');
    const hopBCookie = ['hop_b_sid', 'mid'].join('=');
    const hopCPw = ['hop', 'c', 'pw'].join('-');
    const hopCCookie = ['hop_c_sid', 'final'].join('=');

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text, custom_title, open_mode, poll_interval_mins,
        etag, last_modified_header, auth_username, auth_password, cookie_header,
        poll_suspended_reason, redirected_from_url, source_metadata,
        error_count, last_error, last_http_status, last_fetch_status,
        created_at, updated_at
      ) VALUES
        ('chain-cross', 'https://hop-a.example/rss.xml', 'Chained Cross Feed', 'ChainTech', 1, 0, 0, 0, NULL, NULL,
         '"etag-a"', 'Wed, 01 Jan 2026 00:00:00 GMT', 'user-a', ?, '',
         NULL, NULL, '{}', 0, NULL, 200, 'success', ?, ?),
        ('chain-same', 'https://same-chain.example/v1/rss.xml', 'Chained Same Feed', 'ChainTech', 1, 0, 0, 0, NULL, NULL,
         '"etag-v1"', 'Wed, 01 Jan 2026 00:00:00 GMT', 'user-v1', ?, '',
         NULL, NULL, '{}', 0, NULL, 200, 'success', ?, ?)`,
    ).run(
      protectFeedSecret(hopAPw),
      now,
      now,
      protectFeedSecret(hopAPw),
      now,
      now,
    );

    // Step 1 (A -> B): migrate both feeds to intermediate hop B and capture an authentic native OPML export at stage B
    db.prepare(
      `UPDATE feeds
       SET url = 'https://hop-b.example/rss.xml',
           redirected_from_url = 'https://hop-a.example/rss.xml',
           etag = '"etag-b"',
           last_modified_header = 'Thu, 02 Jan 2026 00:00:00 GMT',
           auth_username = 'user-b',
           auth_password = ?,
           cookie_header = ?
       WHERE id = 'chain-cross'`,
    ).run(protectFeedSecret(hopBPw), protectFeedSecret(hopBCookie));
    db.prepare(
      `UPDATE feeds
       SET url = 'https://same-chain.example/v2/rss.xml',
           redirected_from_url = 'https://same-chain.example/v1/rss.xml',
           etag = '"etag-v2"',
           last_modified_header = 'Thu, 02 Jan 2026 00:00:00 GMT',
           auth_username = 'user-v2',
           auth_password = ?,
           cookie_header = ?
       WHERE id = 'chain-same'`,
    ).run(protectFeedSecret(hopBPw), protectFeedSecret(hopBCookie));

    const stageBNativeExport = exportOpml({
      feedIds: ['chain-cross', 'chain-same'],
      status: 'all',
    });
    expect(stageBNativeExport).toContain(
      'xmlUrl="https://hop-b.example/rss.xml"',
    );
    expect(stageBNativeExport).toContain(
      'fmmRedirectedFromUrl="https://hop-a.example/rss.xml"',
    );
    expect(stageBNativeExport).toContain(
      'xmlUrl="https://same-chain.example/v2/rss.xml"',
    );
    expect(stageBNativeExport).toContain(
      'fmmRedirectedFromUrl="https://same-chain.example/v1/rss.xml"',
    );

    // Step 2 (B -> C): cross-origin hop B hits auth_redirect to C (recording pendingRedirectUrl = C while preserving redirected_from_url = A);
    // importing an authorized native export for C (with fmmRedirectedFromUrl="A") has forward evidence via pendingRedirectUrl and advances B -> C!
    db.prepare(
      `UPDATE feeds
       SET poll_suspended_reason = 'auth_redirect',
           source_metadata = '{"pendingRedirectUrl":"https://hop-c.example/feed.xml"}',
           error_count = 1,
           last_error = 'Cross-origin redirect to https://hop-c.example/feed.xml',
           last_http_status = 308,
           last_fetch_status = 'error'
       WHERE id = 'chain-cross'`,
    ).run();
    db.prepare(
      `UPDATE feeds
       SET url = 'https://same-chain.example/v3/rss.xml',
           redirected_from_url = 'https://same-chain.example/v1/rss.xml',
           etag = '"etag-v3"',
           last_modified_header = 'Fri, 03 Jan 2026 00:00:00 GMT',
           auth_username = 'user-v3',
           auth_password = ?,
           cookie_header = ?
       WHERE id = 'chain-same'`,
    ).run(protectFeedSecret(hopCPw), protectFeedSecret(hopCCookie));

    db.prepare('DELETE FROM jobs').run();
    const hopCEmbedded = ['user-c', hopCPw].join(':');
    const adoptPendingHopCOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0" xmlns:frss="https://freshrss.org/opml">
  <body>
    <outline text="Chained Cross Feed" type="rss" xmlUrl="https://${hopCEmbedded}@hop-c.example/feed.xml" frss:CURLOPT_COOKIE="${hopCCookie}" fmmAuthUsername="user-c" fmmRedirectedFromUrl="https://hop-a.example/rss.xml" category="ChainTech" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
  </body>
</opml>`;
    const adoptHopCSummary = importOpml(adoptPendingHopCOpml);
    expect(adoptHopCSummary.errors).toEqual([]);
    expect(adoptHopCSummary.added).toBe(0);
    expect(adoptHopCSummary.updated).toBe(1);

    db.prepare(
      `UPDATE feeds
       SET etag = '"etag-c"',
           last_modified_header = 'Fri, 03 Jan 2026 00:00:00 GMT'
       WHERE id = 'chain-cross'`,
    ).run();
    db.prepare('DELETE FROM jobs').run();
    const feedCountAtC = Number(
      db.prepare('SELECT COUNT(*) FROM feeds').pluck().get(),
    );

    // Step 3: Re-import the intermediate historical native export from stage B ( plus credentialed & suspended stage-B variants ) after A -> B -> C
    const stageBNativeResult = importOpml(stageBNativeExport);
    expect(stageBNativeResult).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 2,
      errors: [],
      updatedFeeds: [],
    });

    const hopBEmbedded = ['user-b', hopBPw].join(':');
    const intermediateHistoricalStageBOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0" xmlns:frss="https://freshrss.org/opml">
  <body>
    <outline text="Chained Cross Feed" type="rss" xmlUrl="https://${hopBEmbedded}@hop-b.example/rss.xml" frss:CURLOPT_COOKIE="${hopBCookie}" fmmAuthUsername="user-b" fmmRedirectedFromUrl="https://hop-a.example/rss.xml" fmmSuspendedReason="auth_redirect" category="ChainTech" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
    <outline text="Chained Same Feed" type="rss" xmlUrl="https://${hopBEmbedded}@same-chain.example/v2/rss.xml" frss:CURLOPT_COOKIE="${hopBCookie}" fmmAuthUsername="user-v2" fmmRedirectedFromUrl="https://same-chain.example/v1/rss.xml" category="ChainTech" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
  </body>
</opml>`;
    const intermediateResult = importOpml(intermediateHistoricalStageBOpml);
    expect(intermediateResult).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 2,
      errors: [],
      updatedFeeds: [],
    });
    expect(Number(db.prepare('SELECT COUNT(*) FROM feeds').pluck().get())).toBe(
      feedCountAtC,
    );

    const afterChainCross = db
      .prepare(
        `SELECT url, redirected_from_url, etag, last_modified_header,
                auth_username, auth_password, cookie_header,
                poll_suspended_reason, source_metadata
         FROM feeds WHERE id = 'chain-cross'`,
      )
      .get() as {
      url: string;
      redirected_from_url: string | null;
      etag: string | null;
      last_modified_header: string | null;
      auth_username: string;
      auth_password: string;
      cookie_header: string;
      poll_suspended_reason: string | null;
      source_metadata: string;
    };
    expect(afterChainCross.url).toBe('https://hop-c.example/feed.xml');
    expect(afterChainCross.redirected_from_url).toBe(
      'https://hop-a.example/rss.xml',
    );
    expect(afterChainCross.etag).toBe('"etag-c"');
    expect(afterChainCross.last_modified_header).toBe(
      'Fri, 03 Jan 2026 00:00:00 GMT',
    );
    expect(afterChainCross.auth_username).toBe('user-c');
    expect(revealFeedSecret(afterChainCross.auth_password)).toBe(hopCPw);
    expect(revealFeedSecret(afterChainCross.cookie_header)).toBe(hopCCookie);
    expect(afterChainCross.poll_suspended_reason).toBeNull();
    expect(afterChainCross.source_metadata).toBe('{}');

    const afterChainSame = db
      .prepare(
        `SELECT url, redirected_from_url, etag, last_modified_header,
                auth_username, auth_password, cookie_header, poll_suspended_reason
         FROM feeds WHERE id = 'chain-same'`,
      )
      .get() as {
      url: string;
      redirected_from_url: string | null;
      etag: string | null;
      last_modified_header: string | null;
      auth_username: string;
      auth_password: string;
      cookie_header: string;
      poll_suspended_reason: string | null;
    };
    expect(afterChainSame.url).toBe('https://same-chain.example/v3/rss.xml');
    expect(afterChainSame.redirected_from_url).toBe(
      'https://same-chain.example/v1/rss.xml',
    );
    expect(afterChainSame.etag).toBe('"etag-v3"');
    expect(afterChainSame.last_modified_header).toBe(
      'Fri, 03 Jan 2026 00:00:00 GMT',
    );
    expect(afterChainSame.auth_username).toBe('user-v3');
    expect(revealFeedSecret(afterChainSame.auth_password)).toBe(hopCPw);
    expect(revealFeedSecret(afterChainSame.cookie_header)).toBe(hopCCookie);
    expect(afterChainSame.poll_suspended_reason).toBeNull();

    // Also verify that if C is later suspended (e.g., auth_redirect to D), importing a healthy stage-B native export does NOT clear C's suspension or pendingRedirectUrl
    db.prepare(
      `UPDATE feeds
       SET poll_suspended_reason = 'auth_redirect',
           source_metadata = '{"pendingRedirectUrl":"https://hop-d.example/feed.xml"}'
       WHERE id = 'chain-cross'`,
    ).run();
    const healthyStageBOverSuspendedC =
      importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Chained Cross Feed" type="rss" xmlUrl="https://hop-b.example/rss.xml" fmmRedirectedFromUrl="https://hop-a.example/rss.xml" category="ChainTech" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
  </body>
</opml>`);
    expect(healthyStageBOverSuspendedC).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 1,
      errors: [],
      updatedFeeds: [],
    });
    expect(
      db
        .prepare(
          "SELECT url, redirected_from_url, poll_suspended_reason, source_metadata FROM feeds WHERE id = 'chain-cross'",
        )
        .get(),
    ).toEqual({
      url: 'https://hop-c.example/feed.xml',
      redirected_from_url: 'https://hop-a.example/rss.xml',
      poll_suspended_reason: 'auth_redirect',
      source_metadata:
        '{"pendingRedirectUrl":"https://hop-d.example/feed.xml"}',
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'feed_fetch' AND status = 'queued' AND json_extract(payload, '$.feedId') IN ('chain-cross', 'chain-same')",
        )
        .pluck()
        .get(),
    ).toBe(0);
  });

  it('clears error_limit, gone_410, auth_redirect, and duplicate_redirect on healthy full native OPML outlines and resumes pollFeeds polling while keeping third-party outlines non-destructive', async () => {
    const db = getDb();
    testDb.reset();
    const now = Date.now();

    const suspendedReasons = [
      'error_limit',
      'gone_410',
      'auth_redirect',
      'duplicate_redirect',
    ] as const;

    const insertFeed = db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text, custom_title,
        poll_suspended_reason, error_count, last_error, last_http_status, last_fetch_status,
        created_at, updated_at
      ) VALUES (?, ?, ?, 'Tech', ?, 0, 0, 0, ?, 3, 'Auto-suspended error', 503, 'error', ?, ?)`,
    );
    for (const reason of suspendedReasons) {
      insertFeed.run(
        `susp-${reason}`,
        `https://susp-${reason}.example/rss.xml`,
        `Feed ${reason}`,
        1,
        reason,
        now,
        now,
      );
    }
    insertFeed.run(
      'susp-disabled',
      'https://susp-disabled.example/rss.xml',
      'Feed disabled',
      0,
      'gone_410',
      now,
      now,
    );

    // 1. Third-party OPML without fmm* attributes leaves poll_suspended_reason unchanged on enabled=1 feeds
    const thirdPartyOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Tech">
      ${suspendedReasons
        .map(
          (reason) =>
            `<outline text="Feed ${reason}" type="rss" xmlUrl="https://susp-${reason}.example/rss.xml" />`,
        )
        .join('\n      ')}
    </outline>
  </body>
</opml>`;
    const thirdPartySummary = importOpml(thirdPartyOpml);
    expect(thirdPartySummary).toEqual({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 4,
      errors: [],
      updatedFeeds: [],
    });
    for (const reason of suspendedReasons) {
      expect(
        db
          .prepare('SELECT poll_suspended_reason FROM feeds WHERE id = ?')
          .pluck()
          .get(`susp-${reason}`),
      ).toBe(reason);
    }

    // Transitioning enabled 0 -> 1 clears suspension even without fmmSuspendedReason
    const reEnableSummary = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Feed disabled" type="rss" xmlUrl="https://susp-disabled.example/rss.xml" category="Tech" fmmEnabled="true" />
  </body>
</opml>`);
    expect(reEnableSummary.updated).toBe(1);
    expect(
      db
        .prepare(
          "SELECT poll_suspended_reason FROM feeds WHERE id = 'susp-disabled'",
        )
        .pluck()
        .get(),
    ).toBeNull();

    db.prepare('DELETE FROM jobs').run();
    db.prepare("DELETE FROM feeds WHERE id = 'susp-disabled'").run();

    // 2. Healthy full native FMM outlines omitting fmmSuspendedReason clear all 4 exportable auto-suspensions
    const healthyNativeOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Tech">
      ${suspendedReasons
        .map(
          (reason) =>
            `<outline text="Feed ${reason}" type="rss" xmlUrl="https://susp-${reason}.example/rss.xml" category="Tech" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />`,
        )
        .join('\n      ')}
    </outline>
  </body>
</opml>`;
    const nativeSummary = importOpml(healthyNativeOpml);
    expect(nativeSummary.errors).toEqual([]);
    expect(nativeSummary.added).toBe(0);
    expect(nativeSummary.updated).toBe(4);
    expect(nativeSummary.unchanged).toBe(0);

    for (const reason of suspendedReasons) {
      const row = db
        .prepare(
          `SELECT poll_suspended_reason, error_count, last_error, last_http_status, last_fetch_status
           FROM feeds WHERE id = ?`,
        )
        .get(`susp-${reason}`) as {
        poll_suspended_reason: string | null;
        error_count: number;
        last_error: string | null;
        last_http_status: number | null;
        last_fetch_status: string;
      };
      expect(row).toEqual({
        poll_suspended_reason: null,
        error_count: 0,
        last_error: null,
        last_http_status: null,
        last_fetch_status: 'never',
      });
    }

    const forcedJobs = db
      .prepare(
        `SELECT json_extract(payload, '$.feedId') AS feed_id,
                json_extract(payload, '$.force') AS force
         FROM jobs WHERE type = 'feed_fetch' AND status = 'queued'`,
      )
      .all() as Array<{ feed_id: string; force: number | boolean }>;
    expect(forcedJobs).toHaveLength(4);
    expect(forcedJobs.every((j) => Boolean(j.force))).toBe(true);

    // 3. Real pollFeeds selects and polls all 4 recovered feeds
    const ingesterMod = await import('./feed/ingester');
    const ingestSpy = vi.spyOn(ingesterMod, 'ingestFeed').mockResolvedValue({
      success: true,
      notModified: true,
      articlesFound: 0,
      articlesNew: 0,
      aiEligibilityMutated: false,
      status: 'completed',
    });
    try {
      const actualPoller =
        await vi.importActual<typeof import('./poller')>('./poller');
      const cycle = await actualPoller.pollFeeds(now + 60 * 60 * 1000);
      expect(cycle.checked).toBe(4);
      expect(ingestSpy).toHaveBeenCalledTimes(4);
    } finally {
      ingestSpy.mockRestore();
    }
  });

  it('clamps credentials_unreadable, saves non-secret edits without aborting sibling feeds, cancels queued jobs, and retains crawl tombstones during APP_SECRET mismatch so recoverFeedsWithRestoredCredentials recovers crawls', async () => {
    const db = getDb();
    testDb.reset();
    const originalAppSecret = process.env.APP_SECRET;
    const secretA = 'a'.repeat(40);
    const secretB = 'b'.repeat(40);
    const now = Date.now();

    const {
      CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
      UNREADABLE_FEED_COOKIE_ERROR,
      UNREADABLE_FEED_PASSWORD_ERROR,
      protectFeedSecret,
    } = await import('./feed-auth');
    const { recoverFeedsWithRestoredCredentials } =
      await import('./feed-management');

    try {
      process.env.APP_SECRET = secretA;
      const encPw = protectFeedSecret(['alpha', 'secret', 'pw'].join('-'));
      const encCookie = protectFeedSecret(['sid', 'alpha', 'cookie'].join('='));

      db.prepare(
        `INSERT INTO feeds (
          id, url, title, category, enabled, fetch_full_text, css_selector, remove_selector,
          auth_username, auth_password, cookie_header, user_agent,
          poll_suspended_reason, error_count, last_error, last_http_status, last_fetch_status,
          created_at, updated_at
        ) VALUES
          ('priv-pw', 'https://priv-pw.example/rss.xml', 'Private Basic Feed', 'OldCat', 0, 1, 'article', '',
           'reader', ?, '', 'OldAgent/1.0', NULL, 2, 'HTTP 401', 401, 'error', ?, ?),
          ('priv-cookie', 'https://priv-cookie.example/rss.xml', 'Private Cookie Feed', 'OldCat', 1, 1, 'article', '',
           '', '', ?, 'OldCookieAgent/1.0', 'credentials_unreadable', 1, ?, NULL, 'error', ?, ?),
          ('pub-sibling', 'https://pub-sibling.example/rss.xml', 'Public Sibling', 'OldCat', 1, 0, '', '',
           '', '', '', '', NULL, 0, NULL, 200, 'success', ?, ?)`,
      ).run(
        encPw,
        now,
        now,
        encCookie,
        UNREADABLE_FEED_COOKIE_ERROR,
        now,
        now,
        now,
        now,
      );

      // Seed articles: 1 failed crawl tombstone + 1 unauthenticated completed crawl per private feed
      const insertArticle = db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, summary, content, body_origin, read, saved, hidden,
          published_at, fetched_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'Stub summary', ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
      );
      const crawledProse = `<article><p>${'Authenticated full article body text for recovery testing. '.repeat(10)}</p></article>`;
      insertArticle.run(
        'art-pw-failed',
        'priv-pw',
        'https://priv-pw.example/1',
        'PW Failed Crawl',
        '<p>Stub summary</p>',
        'summary',
        now,
        now,
        now,
        now,
      );
      insertArticle.run(
        'art-pw-unauth',
        'priv-pw',
        'https://priv-pw.example/2',
        'PW Unauth Crawl',
        crawledProse,
        'crawled',
        now - 1000,
        now - 1000,
        now - 1000,
        now - 1000,
      );
      insertArticle.run(
        'art-cookie-failed',
        'priv-cookie',
        'https://priv-cookie.example/1',
        'Cookie Failed Crawl',
        '<p>Stub summary</p>',
        'summary',
        now,
        now,
        now,
        now,
      );
      insertArticle.run(
        'art-cookie-unauth',
        'priv-cookie',
        'https://priv-cookie.example/2',
        'Cookie Unauth Crawl',
        crawledProse,
        'crawled',
        now - 1000,
        now - 1000,
        now - 1000,
        now - 1000,
      );

      const insertJob = db.prepare(
        `INSERT INTO jobs (
          id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, '', 1, 2, ?, ?, ?)`,
      );
      // Queued feed_fetch and article_crawl jobs that must be cancelled on mismatched APP_SECRET import
      insertJob.run(
        'q-fetch-pw',
        'feed_fetch',
        'queued',
        JSON.stringify({ feedId: 'priv-pw' }),
        '{}',
        now,
        null,
        now,
      );
      insertJob.run(
        'q-fetch-cookie',
        'feed_fetch',
        'queued',
        JSON.stringify({ feedId: 'priv-cookie' }),
        '{}',
        now,
        null,
        now,
      );
      insertJob.run(
        'q-crawl-cookie',
        'article_crawl',
        'queued',
        JSON.stringify({
          articleId: 'art-cookie-unauth',
          feedId: 'priv-cookie',
        }),
        '{}',
        now,
        null,
        now,
      );
      // Failed article_crawl tombstones that MUST be retained
      insertJob.run(
        'tomb-pw-failed',
        'article_crawl',
        'failed',
        JSON.stringify({
          articleId: 'art-pw-failed',
          feedId: 'priv-pw',
          cssSelector: 'article',
          removeSelector: '',
          useProxy: false,
        }),
        JSON.stringify({ retryable: true }),
        now - 5000,
        now - 5000,
        now - 5000,
      );
      insertJob.run(
        'tomb-cookie-failed',
        'article_crawl',
        'failed',
        JSON.stringify({
          articleId: 'art-cookie-failed',
          feedId: 'priv-cookie',
          cssSelector: 'article',
          removeSelector: '',
          useProxy: false,
        }),
        JSON.stringify({ retryable: true }),
        now - 5000,
        now - 5000,
        now - 5000,
      );
      // Completed unauthenticated crawls (no authFingerprint)
      insertJob.run(
        'done-pw-unauth',
        'article_crawl',
        'completed',
        JSON.stringify({
          articleId: 'art-pw-unauth',
          feedId: 'priv-pw',
          cssSelector: 'main.story',
          removeSelector: '',
          useProxy: false,
        }),
        JSON.stringify({ status: 'upgraded', upgraded: true }),
        now - 5000,
        now - 5000,
        now - 5000,
      );
      insertJob.run(
        'done-cookie-unauth',
        'article_crawl',
        'completed',
        JSON.stringify({
          articleId: 'art-cookie-unauth',
          feedId: 'priv-cookie',
          cssSelector: 'article',
          removeSelector: '.paywall-banner',
          useProxy: false,
        }),
        JSON.stringify({ status: 'upgraded', upgraded: true }),
        now - 5000,
        now - 5000,
        now - 5000,
      );

      // Switch to mismatched APP_SECRET and import OPML re-enabling, clearing suspension, and editing headers/selectors
      process.env.APP_SECRET = secretB;
      const mismatchOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Private Basic Feed" type="rss" xmlUrl="https://priv-pw.example/rss.xml" category="VIP" fmmEnabled="true" fmmSuspendedReason="" fmmUserAgent="NewAgent/2.0" fmmFetchFullText="true" fmmCssSelector="main.story" fmmUseProxy="false" fmmCustomTitle="false" />
    <outline text="Private Cookie Feed" type="rss" xmlUrl="https://priv-cookie.example/rss.xml" category="VIP" fmmEnabled="true" fmmSuspendedReason="" fmmUserAgent="NewCookieAgent/2.0" fmmFetchFullText="true" fmmCssSelector="article" fmmRemoveSelector=".paywall-banner" fmmUseProxy="false" fmmCustomTitle="false" />
    <outline text="Public Sibling" type="rss" xmlUrl="https://pub-sibling.example/rss.xml" category="VIP" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
  </body>
</opml>`;

      const mismatchSummary = importOpml(mismatchOpml);
      expect(mismatchSummary.errors).toEqual([]);
      expect(mismatchSummary.updated).toBe(3);

      // Non-secret edits saved while credentials_unreadable is clamped
      const pwRow = db
        .prepare(
          `SELECT enabled, category, user_agent, css_selector, poll_suspended_reason,
                  error_count, last_error, last_http_status, last_fetch_status
           FROM feeds WHERE id = 'priv-pw'`,
        )
        .get() as Record<string, unknown>;
      expect(pwRow).toEqual({
        enabled: 1,
        category: 'VIP',
        user_agent: 'NewAgent/2.0',
        css_selector: 'main.story',
        poll_suspended_reason: CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
        error_count: 0,
        last_error: UNREADABLE_FEED_PASSWORD_ERROR,
        last_http_status: null,
        last_fetch_status: 'error',
      });

      const cookieRow = db
        .prepare(
          `SELECT enabled, category, user_agent, remove_selector, poll_suspended_reason,
                  last_error, last_http_status, last_fetch_status
           FROM feeds WHERE id = 'priv-cookie'`,
        )
        .get() as Record<string, unknown>;
      expect(cookieRow).toEqual({
        enabled: 1,
        category: 'VIP',
        user_agent: 'NewCookieAgent/2.0',
        remove_selector: '.paywall-banner',
        poll_suspended_reason: CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
        last_error: UNREADABLE_FEED_COOKIE_ERROR,
        last_http_status: null,
        last_fetch_status: 'error',
      });

      // Sibling public feed updated without aborting
      expect(
        db
          .prepare("SELECT category FROM feeds WHERE id = 'pub-sibling'")
          .pluck()
          .get(),
      ).toBe('VIP');

      // Queued feed_fetch and article_crawl jobs for unreadable feeds were cancelled, and no new jobs were queued
      const activePrivateJobs = db
        .prepare(
          `SELECT id, type, status FROM jobs
           WHERE status IN ('queued', 'processing')
             AND json_extract(payload, '$.feedId') IN ('priv-pw', 'priv-cookie')`,
        )
        .all();
      expect(activePrivateJobs).toEqual([]);

      // Failed article_crawl tombstones are retained
      const retainedTombstones = db
        .prepare(
          `SELECT id, status FROM jobs
           WHERE id IN ('tomb-pw-failed', 'tomb-cookie-failed')
           ORDER BY id ASC`,
        )
        .all();
      expect(retainedTombstones).toEqual([
        { id: 'tomb-cookie-failed', status: 'failed' },
        { id: 'tomb-pw-failed', status: 'failed' },
      ]);

      // Restore original APP_SECRET and verify recoverFeedsWithRestoredCredentials clears suspension and re-queues failed + unauthenticated crawls
      process.env.APP_SECRET = secretA;
      const recoveredIds = recoverFeedsWithRestoredCredentials({
        now: now + 60_000,
      });
      expect(recoveredIds.sort()).toEqual(['priv-cookie', 'priv-pw']);

      for (const feedId of ['priv-pw', 'priv-cookie']) {
        const recoveredRow = db
          .prepare(
            `SELECT poll_suspended_reason, error_count, last_error, last_http_status
             FROM feeds WHERE id = ?`,
          )
          .get(feedId);
        expect(recoveredRow).toEqual({
          poll_suspended_reason: null,
          error_count: 0,
          last_error: null,
          last_http_status: null,
        });
      }

      const queuedCrawlsAfterRestore = (
        db
          .prepare(
            `SELECT json_extract(payload, '$.articleId') AS article_id
             FROM jobs
             WHERE type = 'article_crawl' AND status = 'queued'`,
          )
          .all() as Array<{ article_id: string }>
      )
        .map((row) => row.article_id)
        .sort();
      expect(queuedCrawlsAfterRestore).toEqual([
        'art-cookie-failed',
        'art-cookie-unauth',
        'art-pw-failed',
        'art-pw-unauth',
      ]);
    } finally {
      if (originalAppSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalAppSecret;
    }
  });

  it('strips standalone and inline URL userinfo in linear O(n) time across OPML import and export while preserving non-URL @ signs', async () => {
    const db = getDb();
    db.prepare('DELETE FROM feeds').run();
    const { POST: importOpmlPost } =
      await import('../../routes/api/opml/import/+server');
    const { GET: exportOpmlGet } =
      await import('../../routes/api/opml/export/+server');

    // 1. Standalone URLs (http, https, feed://, feed:https://, percent-encoded & colon userinfo)
    expect(sanitizeOpmlTitle(undefined)).toBe('');
    expect(sanitizeOpmlTitle('')).toBe('');
    expect(sanitizeOpmlTitle('  Plain Reader Title  ')).toBe(
      '  Plain Reader Title  ',
    );
    expect(
      sanitizeOpmlTitle(
        '  https://standalone-user:standalone-secret@fixture.example/feed.xml  ',
      ),
    ).toBe('https://fixture.example/feed.xml');
    expect(
      sanitizeOpmlTitle(
        'feed://scheme-user:scheme-secret@fixture.example/atom.xml',
      ),
    ).toBe('feed://fixture.example/atom.xml');
    expect(
      sanitizeOpmlTitle(
        'feed:https://nested-user:nested-secret@fixture.example/rss.xml',
      ),
    ).toBe('feed:https://fixture.example/rss.xml');
    expect(
      sanitizeOpmlTitle(
        'https://acct%40org.example:p%3Ass%23word:extra@fixture.example:8443/private.xml',
      ),
    ).toBe('https://fixture.example:8443/private.xml');

    // 2. Inline credentialed URLs (multiple URLs, colons, percent-encoded & embedded-@ userinfo, nested schemes)
    expect(
      sanitizeOpmlTitle(
        'Mirror https://demo-user:demo-marker@fixture.example/control.xml feed',
      ),
    ).toBe('Mirror https://fixture.example/control.xml feed');
    expect(
      sanitizeOpmlTitle(
        'https://u1:s1@one.example/a.xml + feed:https://u2:s2@two.example/b.xml + custom+rss-v2.1://u3:s3@three.example?k=1#top',
      ),
    ).toBe(
      'https://one.example/a.xml + feed:https://two.example/b.xml + custom+rss-v2.1://three.example?k=1#top',
    );
    expect(
      sanitizeOpmlTitle(
        'Vault (https://user%40team:part1:part2%3Atok@raw@vault.example:9443/feed.xml) & proxy https://proxy.example/fetch?url=https://inner:inner-secret@target.example/rss.xml',
      ),
    ).toBe(
      'Vault (https://vault.example:9443/feed.xml) & proxy https://proxy.example/fetch?url=https://target.example/rss.xml',
    );
    expect(
      sanitizeOpmlTitle(
        'Nested feed://https://chained-user:chained-secret@fixture.example/rss.xml',
      ),
    ).toBe('Nested feed://https://fixture.example/rss.xml');

    // 3. Non-URL @ signs and invalid scheme boundaries preserved
    expect(
      sanitizeOpmlTitle(
        'Notes by editor@fixture.example and @newsdesk (mailto:tips@fixture.example)',
      ),
    ).toBe(
      'Notes by editor@fixture.example and @newsdesk (mailto:tips@fixture.example)',
    );
    expect(
      sanitizeOpmlTitle(
        'Follow @newsdesk or editor@fixture.example — https://fixture.example/@newsdesk?by=@alice#sec@2',
      ),
    ).toBe(
      'Follow @newsdesk or editor@fixture.example — https://fixture.example/@newsdesk?by=@alice#sec@2',
    );
    expect(
      sanitizeOpmlTitle(
        'Pathless https://fixture.example contact@fixture.example',
      ),
    ).toBe('Pathless https://fixture.example contact@fixture.example');
    expect(
      sanitizeOpmlTitle(
        'Contact editor@fixture.example — Mirror https://inline-user:inline-secret@fixture.example/rss.xml (@mirror)',
      ),
    ).toBe(
      'Contact editor@fixture.example — Mirror https://fixture.example/rss.xml (@mirror)',
    );
    expect(
      sanitizeOpmlTitle('foo_https://not-boundary@fixture.example/rss.xml'),
    ).toBe('foo_https://not-boundary@fixture.example/rss.xml');
    expect(sanitizeOpmlTitle('123://digits-only@fixture.example/rss.xml')).toBe(
      '123://digits-only@fixture.example/rss.xml',
    );

    // 4. End-to-end control redaction across POST /api/opml/import and GET /api/opml/export
    const escapeAttr = (val: string) =>
      val
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const buildOpml = (title: string, xmlUrl: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0"><body><outline text="${escapeAttr(title)}" type="rss" xmlUrl="${escapeAttr(xmlUrl)}" /></body></opml>`;

    const controlOpml = buildOpml(
      'Mirror https://demo-user:demo-marker@fixture.example/control.xml feed',
      'https://fixture.example/control.xml',
    );
    const controlImportRes = await importOpmlPost({
      locals: { sessionId: 'sess-opml-linear' },
      request: new Request('http://localhost/api/opml/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ opml: controlOpml }),
      }),
    } as Parameters<typeof importOpmlPost>[0]);
    expect(controlImportRes.status).toBe(200);
    expect(await controlImportRes.json()).toMatchObject({
      imported: 1,
      added: 1,
      errors: [],
    });

    // Also insert a legacy DB row with unredacted inline credentials + non-URL @ signs to exercise renderOutlineAttributes directly on export
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, source_type, source_metadata, created_at, updated_at
      ) VALUES (?, ?, ?, '', 'rss', '{}', ?, ?)`,
    ).run(
      'legacy-inline-export',
      'https://fixture.example/legacy-inline.xml',
      'Curated by editor@fixture.example (@curator): feed:https://leg-u1:leg-marker-1@fixture.example/a.xml & https://leg-u2%40org:leg-marker-2@fixture.example/b.xml',
      now,
      now,
    );

    const controlExportRes = await exportOpmlGet({
      locals: { sessionId: 'sess-opml-linear' },
      url: new URL('http://localhost/api/opml/export'),
    } as Parameters<typeof exportOpmlGet>[0]);
    expect(controlExportRes.status).toBe(200);
    const controlExportXml = await controlExportRes.text();
    expect(controlExportXml).toContain(
      'text="Mirror https://fixture.example/control.xml feed"',
    );
    expect(controlExportXml).toContain(
      'text="Curated by editor@fixture.example (@curator): feed:https://fixture.example/a.xml &amp; https://fixture.example/b.xml"',
    );
    expect(controlExportXml).not.toContain('demo-user');
    expect(controlExportXml).not.toContain('demo-marker');
    expect(controlExportXml).not.toContain('leg-marker-1');
    expect(controlExportXml).not.toContain('leg-marker-2');

    // 5. Linear O(n) scaling across 10,000 vs 40,000 'a.' pairs on import and export
    const elapsedMsSince = (startNs: bigint): number =>
      Number(process.hrtime.bigint() - startNs) / 1_000_000;

    const measureOpmlImport = async (
      pairs: number,
      slug: string,
    ): Promise<{ elapsedMs: number }> => {
      const title = 'a.'.repeat(pairs);
      const xmlUrl = `https://fixture.example/${slug}.xml`;
      const payload = JSON.stringify({ opml: buildOpml(title, xmlUrl) });
      db.prepare('DELETE FROM feeds WHERE url = ?').run(xmlUrl);

      const startNs = process.hrtime.bigint();
      const res = await importOpmlPost({
        locals: { sessionId: 'sess-opml-linear' },
        request: new Request('http://localhost/api/opml/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
        }),
      } as Parameters<typeof importOpmlPost>[0]);
      const elapsedMs = elapsedMsSince(startNs);
      expect(res.status).toBe(200);
      return { elapsedMs };
    };

    const measureOpmlExport = async (): Promise<{
      elapsedMs: number;
      xml: string;
    }> => {
      const startNs = process.hrtime.bigint();
      const res = await exportOpmlGet({
        locals: { sessionId: 'sess-opml-linear' },
        url: new URL('http://localhost/api/opml/export'),
      } as Parameters<typeof exportOpmlGet>[0]);
      const xml = await res.text();
      const elapsedMs = elapsedMsSince(startNs);
      expect(res.status).toBe(200);
      return { elapsedMs, xml };
    };

    // Warm up route & XML parser once
    await measureOpmlImport(1_000, 'import-warmup');
    db.prepare('DELETE FROM feeds WHERE url = ?').run(
      'https://fixture.example/import-warmup.xml',
    );

    const import10k = await measureOpmlImport(10_000, 'import-10k');
    const exp10k = await measureOpmlExport();
    db.prepare('DELETE FROM feeds WHERE url = ?').run(
      'https://fixture.example/import-10k.xml',
    );

    const import40k = await measureOpmlImport(40_000, 'import-40k');
    // Also verify a 40k 'a.' title followed by an inline credentialed URL redacts in linear time
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, source_type, source_metadata, created_at, updated_at
      ) VALUES (?, ?, ?, '', 'rss', '{}', ?, ?)`,
    ).run(
      'tail-40k-inline',
      'https://fixture.example/tail-40k.xml',
      `${'a.'.repeat(40_000)} https://tail-user:tail-marker@fixture.example/tail-40k.xml`,
      now,
      now,
    );
    const exp40k = await measureOpmlExport();

    const importRatio = import40k.elapsedMs / Math.max(import10k.elapsedMs, 1);
    const exportRatio = exp40k.elapsedMs / Math.max(exp10k.elapsedMs, 1);

    expect(import40k.elapsedMs < 350 || importRatio < 8).toBe(true);
    expect(exp40k.elapsedMs < 350 || exportRatio < 8).toBe(true);
    expect(exp40k.xml).toContain('https://fixture.example/tail-40k.xml');
    expect(exp40k.xml).not.toContain('tail-marker');
  });

  it('preserves unexpired failed and processing Retry-After floors when OPML import triggers forced batch feed fetches', () => {
    const db = getDb();
    const now = Date.now();
    const failedRetryAt = now + 240_000;
    const processingRetryAt = now + 360_000;

    const failedFeedUrl = 'https://opml-retry-failed.example/rss.xml';
    const processingFeedUrl = 'https://opml-retry-proc.example/rss.xml';
    const cleanFeedUrl = 'https://opml-retry-clean.example/rss.xml';

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, use_proxy, poll_suspended_reason, created_at, updated_at)
       VALUES (?, ?, ?, 1, 0, 'gone_410', ?, ?)`,
    ).run('opml-rf-failed', failedFeedUrl, 'Failed Retry Feed', now, now);
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, use_proxy, poll_suspended_reason, created_at, updated_at)
       VALUES (?, ?, ?, 1, 0, 'gone_410', ?, ?)`,
    ).run('opml-rf-proc', processingFeedUrl, 'Processing Retry Feed', now, now);
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, use_proxy, poll_suspended_reason, created_at, updated_at)
       VALUES (?, ?, ?, 1, 0, 'gone_410', ?, ?)`,
    ).run('opml-rf-clean', cleanFeedUrl, 'Clean Feed', now, now);

    db.prepare(
      `INSERT INTO jobs (
         id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at
       ) VALUES (?, 'feed_fetch', 'failed', ?, ?, 'HTTP 429', 1, 3, ?, ?, ?)`,
    ).run(
      'opml-rf-job-failed',
      JSON.stringify({ feedId: 'opml-rf-failed' }),
      JSON.stringify({ retryAt: failedRetryAt }),
      now - 10_000,
      now - 5_000,
      now - 20_000,
    );
    db.prepare(
      `INSERT INTO jobs (
         id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at
       ) VALUES (?, 'feed_fetch', 'processing', ?, ?, '', 1, 3, ?, NULL, ?)`,
    ).run(
      'opml-rf-job-proc',
      JSON.stringify({ feedId: 'opml-rf-proc' }),
      JSON.stringify({ retryAt: processingRetryAt }),
      now - 5_000,
      now - 10_000,
    );

    // Clear poll_suspended_reason via standalone fmmSuspendedReason="" (netResumedSuspended) on all three existing feeds to trigger forcedFetchFeedIds -> enqueueFeedFetchBatch({ force: true, resetAttempts: true })
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Failed Retry Feed" type="rss" xmlUrl="${failedFeedUrl}" fmmSuspendedReason=""/>
    <outline text="Processing Retry Feed" type="rss" xmlUrl="${processingFeedUrl}" fmmSuspendedReason=""/>
    <outline text="Clean Feed" type="rss" xmlUrl="${cleanFeedUrl}" fmmSuspendedReason=""/>
  </body>
</opml>`;

    const result = importOpml(xml);
    expect(result.errors).toEqual([]);
    expect(result.updated).toBe(3);

    const readQueued = (feedId: string) =>
      db
        .prepare(
          `SELECT scheduled_at, result, payload
           FROM jobs
           WHERE type = 'feed_fetch'
             AND status = 'queued'
             AND json_extract(payload, '$.feedId') = ?`,
        )
        .get(feedId) as
        | { scheduled_at: number | null; result: string; payload: string }
        | undefined;

    const queuedFailed = readQueued('opml-rf-failed');
    expect(queuedFailed?.scheduled_at).toBe(failedRetryAt);
    expect(JSON.parse(queuedFailed?.result ?? '{}')).toEqual({
      retryAt: failedRetryAt,
    });

    const queuedProc = readQueued('opml-rf-proc');
    expect(queuedProc?.scheduled_at).toBe(processingRetryAt);
    expect(JSON.parse(queuedProc?.result ?? '{}')).toEqual({
      retryAt: processingRetryAt,
    });

    const queuedClean = readQueued('opml-rf-clean');
    expect(queuedClean?.scheduled_at).toBeGreaterThanOrEqual(now);
    expect(queuedClean?.scheduled_at).toBeLessThan(now + 10_000);
    expect(queuedClean?.result).toBe('{}');
  });
});

describe('previewOpml and selective importOpml', () => {
  it('classifies new, existing (url, redirect, reddit), and invalid outlines, deduplicates normalized URLs, redacts credentials, and performs zero DB writes or poller wakeups', () => {
    const db = getDb();
    const now = Date.now();
    const wakeMock = vi.mocked(wakePoller);
    wakeMock.mockClear();

    db.prepare(
      `INSERT INTO feeds (id, url, title, category, source_type, source_metadata, enabled, redirected_from_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(
      'preview-existing-direct',
      'https://direct-existing.example/feed.xml',
      'Direct Existing Feed',
      'Tech',
      'rss',
      '{}',
      null,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO feeds (id, url, title, category, source_type, source_metadata, enabled, redirected_from_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(
      'preview-existing-redirect',
      'https://canonical-redirect.example/rss',
      'Redirected Existing Feed',
      'News',
      'rss',
      '{}',
      'https://legacy-redirect.example/rss',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO feeds (id, url, title, category, source_type, source_metadata, enabled, redirected_from_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(
      'preview-existing-reddit',
      'https://www.reddit.com/r/sveltejs/.rss',
      'r/sveltejs',
      'Community',
      'reddit',
      JSON.stringify({ kind: 'subreddit', subreddit: 'sveltejs' }),
      null,
      now,
      now,
    );

    const feedCountBefore = (
      db.prepare('SELECT COUNT(*) AS count FROM feeds').get() as {
        count: number;
      }
    ).count;

    const authUser = 'readerUser';
    const authPass = 'secretToken123';
    const credNewUrl = [
      'https://',
      authUser,
      ':',
      authPass,
      '@private-blog.example/rss.xml',
    ].join('');
    const credInvalidUrl = [
      'ftp://',
      authUser,
      ':',
      authPass,
      '@legacy.example/feed.xml',
    ].join('');

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Engineering">
      <outline text="Fresh Blog" type="rss" xmlUrl="https://fresh-blog.example/feed.xml"/>
      <outline text="Fresh Blog Duplicate" type="rss" xmlUrl="HTTPS://FRESH-BLOG.EXAMPLE/feed.xml"/>
      <outline text="Private Feed" type="rss" xmlUrl="${credNewUrl}"/>
      <outline text="Direct Existing" type="rss" xmlUrl="https://direct-existing.example/feed.xml"/>
      <outline text="Legacy Redirect" type="rss" xmlUrl="https://legacy-redirect.example/rss"/>
      <outline text="Svelte Subreddit" type="rss" xmlUrl="https://old.reddit.com/r/sveltejs"/>
      <outline text="Broken Scheme" type="rss" xmlUrl="${credInvalidUrl}"/>
      <outline text="Private Network" type="rss" xmlUrl="http://127.0.0.1/internal.xml"/>
    </outline>
  </body>
</opml>`;

    const preview = previewOpml(xml);

    // Strictly read-only: no DB writes and no poller wakeup
    const feedCountAfter = (
      db.prepare('SELECT COUNT(*) AS count FROM feeds').get() as {
        count: number;
      }
    ).count;
    expect(feedCountAfter).toBe(feedCountBefore);
    expect(wakeMock).not.toHaveBeenCalled();

    // Summary counts
    expect(preview.summary).toEqual({
      total: 7,
      newCount: 2,
      existingCount: 3,
      invalidCount: 2,
      duplicateCount: 1,
    });

    // New entries: deduplicated with duplicateCount and credentials redacted
    expect(preview.new).toEqual([
      {
        status: 'new',
        url: 'https://fresh-blog.example/feed.xml',
        displayUrl: 'https://fresh-blog.example/feed.xml',
        title: 'Fresh Blog',
        category: 'Engineering',
        duplicateCount: 1,
      },
      {
        status: 'new',
        url: 'https://private-blog.example/rss.xml',
        displayUrl: 'https://private-blog.example/rss.xml',
        title: 'Private Feed',
        category: 'Engineering',
        duplicateCount: 0,
      },
    ]);

    // Existing entries matched by direct url, redirected_from_url, and normalized Reddit URL
    expect(preview.existing.map((entry) => entry.existingFeedId)).toEqual([
      'preview-existing-direct',
      'preview-existing-redirect',
      'preview-existing-reddit',
    ]);

    // Invalid entries include redacted displayUrl and reason without leaking credentials
    expect(preview.invalid).toHaveLength(2);
    const serialized = JSON.stringify(preview);
    expect(serialized).not.toContain(authPass);
    expect(serialized).not.toContain(authUser);
    expect(preview.invalid[0]?.reason).toMatch(/http or https/i);
    expect(preview.invalid[1]?.reason).toBeTruthy();
  });

  it('imports only matching normalized URLs when selectedFeedUrls is provided and preserves full import when omitted', () => {
    const db = getDb();
    const wakeMock = vi.mocked(wakePoller);
    wakeMock.mockClear();

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Blogroll">
      <outline text="Pick One" type="rss" xmlUrl="https://pick-one.example/rss.xml"/>
      <outline text="Skip Two" type="rss" xmlUrl="https://skip-two.example/rss.xml"/>
      <outline text="Pick Reddit" type="rss" xmlUrl="https://old.reddit.com/r/typescript"/>
      <outline text="Invalid Outline" type="rss" xmlUrl="ftp://invalid.example/rss"/>
    </outline>
  </body>
</opml>`;

    // Empty selection writes nothing and does not wake poller
    const emptyResult = importOpml(xml, { selectedFeedUrls: [] });
    expect(emptyResult.added).toBe(0);
    expect(emptyResult.updated).toBe(0);
    expect(emptyResult.errors).toEqual([]);
    expect(wakeMock).not.toHaveBeenCalled();

    // Selective import subscribes only to matching normalized URLs and skips unselected invalid outlines
    const selectiveResult = importOpml(xml, {
      selectedFeedUrls: [
        'https://pick-one.example/rss.xml',
        'https://www.reddit.com/r/typescript/.rss',
      ],
    });
    expect(selectiveResult.added).toBe(2);
    expect(selectiveResult.updated).toBe(0);
    expect(selectiveResult.errors).toEqual([]);
    expect(wakeMock).toHaveBeenCalledTimes(1);

    const hasPickOne = db
      .prepare('SELECT id FROM feeds WHERE url = ?')
      .get('https://pick-one.example/rss.xml');
    const hasSkipTwo = db
      .prepare('SELECT id FROM feeds WHERE url = ?')
      .get('https://skip-two.example/rss.xml');
    const hasReddit = db
      .prepare("SELECT id, url FROM feeds WHERE url LIKE '%/r/typescript%'")
      .get() as { id: string; url: string } | undefined;
    expect(hasPickOne).toBeTruthy();
    expect(hasSkipTwo).toBeUndefined();
    expect(hasReddit).toBeTruthy();

    // Full import without selectedFeedUrls preserves existing behavior (imports remaining valid + reports invalid error)
    const fullResult = importOpml(xml);
    expect(fullResult.added).toBe(1);
    expect(fullResult.errors).toHaveLength(1);
    expect(fullResult.errors[0]).toContain('ftp://invalid.example/rss');
  });

  it('reports errors for selected outlines that throw during selective import', () => {
    const db = getDb();
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Selected Fails" type="rss" xmlUrl="https://selected-fails.example/rss.xml"/>
    <outline text="Unselected Fails" type="rss" xmlUrl="https://unselected-fails.example/rss.xml"/>
    <outline text="Selected Good" type="rss" xmlUrl="https://selected-good.example/rss.xml"/>
  </body>
</opml>`;

    db.exec(`CREATE TRIGGER opml_test_fail_insert BEFORE INSERT ON feeds
      WHEN NEW.url LIKE 'https://%-fails.example/%'
      BEGIN SELECT RAISE(ABORT, 'forced insert failure'); END`);
    try {
      const result = importOpml(xml, {
        selectedFeedUrls: [
          'https://selected-fails.example/rss.xml',
          'https://selected-good.example/rss.xml',
        ],
      });

      expect(result.added).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('selected-fails.example');
      expect(result.errors[0]).toContain('forced insert failure');
    } finally {
      db.exec('DROP TRIGGER opml_test_fail_insert');
    }
  });

  it('enforces auth, validation, read-only preview, and selective import on /api/opml/preview and /api/opml/import', async () => {
    const db = getDb();
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="API Pick A" type="rss" xmlUrl="https://api-pick-a.example/rss"/>
    <outline text="API Pick B" type="rss" xmlUrl="https://api-pick-b.example/rss"/>
  </body>
</opml>`;

    const makeReq = (body: unknown) =>
      new Request('http://localhost/api/opml/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    // 401 unauthenticated
    const unauthRes = await opmlPreviewPost({
      request: makeReq({ opml: sampleXml }),
      locals: { sessionId: null },
    } as never);
    expect(unauthRes.status).toBe(401);

    // 400 invalid OPML
    const badOpmlRes = await opmlPreviewPost({
      request: makeReq({ opml: '<html><body>Not OPML</body></html>' }),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(badOpmlRes.status).toBe(400);

    // 400 unsafe remote URL
    const unsafeUrlRes = await opmlPreviewPost({
      request: makeReq({ url: 'http://127.0.0.1/private.opml' }),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(unsafeUrlRes.status).toBe(400);

    // 200 valid preview without DB writes
    const countBefore = (
      db.prepare('SELECT COUNT(*) AS count FROM feeds').get() as {
        count: number;
      }
    ).count;
    const previewRes = await opmlPreviewPost({
      request: makeReq({ opml: sampleXml }),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(previewRes.status).toBe(200);
    const previewPayload = (await previewRes.json()) as {
      new: Array<{ url: string }>;
      summary: { newCount: number };
    };
    expect(previewPayload.summary.newCount).toBe(2);
    expect(previewPayload.new.map((entry) => entry.url)).toEqual([
      'https://api-pick-a.example/rss',
      'https://api-pick-b.example/rss',
    ]);
    const countAfterPreview = (
      db.prepare('SELECT COUNT(*) AS count FROM feeds').get() as {
        count: number;
      }
    ).count;
    expect(countAfterPreview).toBe(countBefore);

    // 400 on invalid selectedFeedUrls in /api/opml/import
    const badSelectRes = await opmlImportPost({
      request: makeReq({
        opml: sampleXml,
        selectedFeedUrls: 'https://api-pick-a.example/rss',
      }),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(badSelectRes.status).toBe(400);

    // 200 selective import via /api/opml/import
    const selectiveRes = await opmlImportPost({
      request: makeReq({
        opml: sampleXml,
        selectedFeedUrls: ['https://api-pick-a.example/rss'],
      }),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(selectiveRes.status).toBe(200);
    const importPayload = (await selectiveRes.json()) as { added: number };
    expect(importPayload.added).toBe(1);
    expect(
      db
        .prepare('SELECT id FROM feeds WHERE url = ?')
        .get('https://api-pick-a.example/rss'),
    ).toBeTruthy();
    expect(
      db
        .prepare('SELECT id FROM feeds WHERE url = ?')
        .get('https://api-pick-b.example/rss'),
    ).toBeUndefined();
  });

  it('auto-discovers remote blogroll OPML from HTML links, RSS <source:blogroll>, and /.well-known/recommendations.opml while blocking private targets', async () => {
    const sampleBlogrollOpml = `<?xml version="1.0" encoding="UTF-8"?>
      <opml version="2.0">
        <head><title>Indie Blogroll</title></head>
        <body>
          <outline text="Friend One" type="rss" xmlUrl="https://friend-one.example/rss.xml"/>
          <outline text="Friend Two" type="rss" xmlUrl="https://friend-two.example/atom.xml"/>
        </body>
      </opml>`;

    const dns = await import('node:dns');
    const dnsLookupSpy = vi
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target === 'https://html-link.example/') {
          return new Response(
            '<!doctype html><html><head><link rel="blogroll" type="text/x-opml" href="/lists/roll.opml"/></head><body>Blog</body></html>',
            { headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        if (target === 'https://html-link.example/lists/roll.opml') {
          return new Response(sampleBlogrollOpml, {
            headers: { 'content-type': 'text/x-opml' },
          });
        }
        if (target === 'https://rss-roll.example/feed.xml') {
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?>
             <rss version="2.0" xmlns:source="http://source.scripting.com/">
               <channel>
                 <title>RSS Author</title>
                 <source:blogroll>https://rss-roll.example/blogroll.opml</source:blogroll>
               </channel>
             </rss>`,
            { headers: { 'content-type': 'application/rss+xml' } },
          );
        }
        if (target === 'https://rss-roll.example/blogroll.opml') {
          return new Response(sampleBlogrollOpml, {
            headers: { 'content-type': 'text/x-opml' },
          });
        }
        if (target === 'https://wellknown.example/about') {
          return new Response(
            '<!doctype html><html><head><title>About</title></head><body>No explicit link</body></html>',
            { headers: { 'content-type': 'text/html' } },
          );
        }
        if (
          target ===
          'https://wellknown.example/.well-known/recommendations.opml'
        ) {
          return new Response(sampleBlogrollOpml, {
            headers: { 'content-type': 'text/x-opml' },
          });
        }
        if (target === 'https://private-target.example/') {
          return new Response(
            '<!doctype html><html><head><link rel="blogroll" href="http://127.0.0.1/secret.opml"/></head></html>',
            { headers: { 'content-type': 'text/html' } },
          );
        }
        if (
          target ===
          'https://private-target.example/.well-known/recommendations.opml'
        ) {
          return new Response('Not found', { status: 404 });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    try {
      const { POST: opmlPreviewPost } =
        await import('../../routes/api/opml/preview/+server.ts');
      const { POST: opmlImportPost } =
        await import('../../routes/api/opml/import/+server.ts');
      const { fetchRemoteOpmlWithSource } = await import('./opml');

      const makeReq = (body: unknown) =>
        new Request('http://localhost/api/opml/preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

      // 1. HTML <link rel="blogroll"> via /api/opml/preview reports resolvedUrl and discoveredFromUrl
      const htmlPreviewRes = await opmlPreviewPost({
        request: makeReq({ url: 'https://html-link.example/' }),
        locals: { sessionId: 'session-1' },
      } as never);
      expect(htmlPreviewRes.status).toBe(200);
      const htmlPayload = (await htmlPreviewRes.json()) as {
        resolvedUrl?: string;
        discoveredFromUrl?: string;
        summary: { newCount: number };
      };
      expect(htmlPayload.resolvedUrl).toBe(
        'https://html-link.example/lists/roll.opml',
      );
      expect(htmlPayload.discoveredFromUrl).toBe('https://html-link.example/');
      expect(htmlPayload.summary.newCount).toBe(2);

      // 2. RSS <source:blogroll> auto-discovery via fetchRemoteOpmlWithSource
      const rssResolved = await fetchRemoteOpmlWithSource(
        'https://rss-roll.example/feed.xml',
      );
      expect(rssResolved.resolvedUrl).toBe(
        'https://rss-roll.example/blogroll.opml',
      );
      expect(rssResolved.discoveredFromUrl).toBe(
        'https://rss-roll.example/feed.xml',
      );
      expect(rssResolved.xml).toContain('friend-one.example/rss.xml');

      // 3. HTML fallback to /.well-known/recommendations.opml via /api/opml/import
      const wellKnownImportRes = await opmlImportPost({
        request: makeReq({
          url: 'https://wellknown.example/about',
          selectedFeedUrls: ['https://friend-one.example/rss.xml'],
        }),
        locals: { sessionId: 'session-1' },
      } as never);
      expect(wellKnownImportRes.status).toBe(200);
      const wellKnownPayload = (await wellKnownImportRes.json()) as {
        added: number;
      };
      expect(wellKnownPayload.added).toBe(1);

      // 4. Private blogroll link target is rejected and never fetched
      const privatePreviewRes = await opmlPreviewPost({
        request: makeReq({ url: 'https://private-target.example/' }),
        locals: { sessionId: 'session-1' },
      } as never);
      expect(privatePreviewRes.status).toBe(400);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      dnsLookupSpy.mockRestore();
    }
  });

  it('round-trips multi-line block_rules, keep_rules, hide_globally, and blogroll_url through OPML export and import', () => {
    const db = getDb();
    const feedUrl = 'https://filter-roundtrip.example/rss.xml';
    const plainFeedUrl = 'https://filter-plain.example/rss.xml';
    const now = Date.now();

    db.prepare('DELETE FROM feeds WHERE url IN (?, ?)').run(
      feedUrl,
      plainFeedUrl,
    );

    const feedId = 'feed-filter-roundtrip-1';
    const plainFeedId = 'feed-filter-roundtrip-2';
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text,
        custom_title, block_rules, keep_rules, hide_globally, blogroll_url,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, 0, 0, 1, ?, ?, ?, ?, ?, ?)`,
    ).run(
      feedId,
      feedUrl,
      'Filtered Feed',
      'Tech',
      '  title:sponsored & "ads"  \r\n\r\nauthor:Promo <Bot>\nurl:/promo/',
      'title:release\ntag:security',
      1,
      'https://user:secret@filter-roundtrip.example/blogroll.opml',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text,
        custom_title, block_rules, keep_rules, hide_globally, blogroll_url,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, 0, 0, 0, '', '', 0, ?, ?, ?)`,
    ).run(
      plainFeedId,
      plainFeedUrl,
      'Plain Feed',
      'Tech',
      'http://127.0.0.1/private-blogroll.opml',
      now,
      now,
    );

    const exported = exportOpml({ feedIds: [feedId, plainFeedId] });

    // Multi-line filter rules must escape newlines as &#10; rather than raw newlines
    expect(exported).toContain(
      'fmmBlockRules="title:sponsored &amp; &quot;ads&quot;&#10;author:Promo &lt;Bot&gt;&#10;url:/promo/"',
    );
    expect(exported).toContain('fmmKeepRules="title:release&#10;tag:security"');
    expect(exported).toContain('fmmHideGlobally="true"');
    expect(exported).toContain('fmmHideGlobally="false"');
    expect(exported).toContain(
      'fmmBlogrollUrl="https://filter-roundtrip.example/blogroll.opml"',
    );
    expect(exported).not.toContain('user:secret');
    expect(exported).not.toContain('127.0.0.1');

    const parsed = parseOpml(exported);
    const parsedFiltered = parsed.find((o) => o.xmlUrl === feedUrl);
    const parsedPlain = parsed.find((o) => o.xmlUrl === plainFeedUrl);
    expect(parsedFiltered?.fmmBlockRules).toBe(
      'title:sponsored & "ads"\nauthor:Promo <Bot>\nurl:/promo/',
    );
    expect(parsedFiltered?.fmmKeepRules).toBe('title:release\ntag:security');
    expect(parsedFiltered?.fmmHideGlobally).toBe('true');
    expect(parsedFiltered?.fmmBlogrollUrl).toBe(
      'https://filter-roundtrip.example/blogroll.opml',
    );
    expect(parsedPlain?.fmmHideGlobally).toBe('false');
    expect(parsedPlain?.fmmBlockRules).toBeUndefined();
    expect(parsedPlain?.fmmKeepRules).toBeUndefined();
    expect(parsedPlain?.fmmBlogrollUrl).toBeUndefined();

    // Delete feeds and re-import from the exported OPML
    db.prepare('DELETE FROM feeds WHERE url IN (?, ?)').run(
      feedUrl,
      plainFeedUrl,
    );
    const reimportResult = importOpml(exported);
    expect(reimportResult.added).toBe(2);
    expect(reimportResult.errors).toEqual([]);
    expect(reimportResult.warnings).toBeUndefined();

    const restored = db
      .prepare(
        'SELECT block_rules, keep_rules, hide_globally, blogroll_url FROM feeds WHERE url = ?',
      )
      .get(feedUrl) as {
      block_rules: string;
      keep_rules: string;
      hide_globally: number;
      blogroll_url: string | null;
    };
    expect(restored).toEqual({
      block_rules: 'title:sponsored & "ads"\nauthor:Promo <Bot>\nurl:/promo/',
      keep_rules: 'title:release\ntag:security',
      hide_globally: 1,
      blogroll_url: 'https://filter-roundtrip.example/blogroll.opml',
    });

    const restoredPlain = db
      .prepare(
        'SELECT block_rules, keep_rules, hide_globally, blogroll_url FROM feeds WHERE url = ?',
      )
      .get(plainFeedUrl) as {
      block_rules: string;
      keep_rules: string;
      hide_globally: number;
      blogroll_url: string | null;
    };
    expect(restoredPlain).toEqual({
      block_rules: '',
      keep_rules: '',
      hide_globally: 0,
      blogroll_url: null,
    });

    // Re-importing the exact same export is idempotent (unchanged)
    const idempotentResult = importOpml(exported);
    expect(idempotentResult.updated).toBe(0);
    expect(idempotentResult.unchanged).toBe(2);
  });

  it('round-trips fmmMarkReadRules and fmmAutoSaveRules through OPML export and import without altering unrelated attributes', () => {
    const db = getDb();
    const feedUrl = 'https://action-rules-roundtrip.example/rss.xml';
    const plainFeedUrl = 'https://action-rules-plain.example/rss.xml';
    const now = Date.now();

    db.prepare('DELETE FROM feeds WHERE url IN (?, ?)').run(
      feedUrl,
      plainFeedUrl,
    );

    const feedId = 'feed-action-rules-roundtrip-1';
    const plainFeedId = 'feed-action-rules-roundtrip-2';
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text,
        custom_title, block_rules, keep_rules, mark_read_rules, auto_save_rules,
        hide_globally, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, 0, 0, 1, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(
      feedId,
      feedUrl,
      'Action Rules Feed',
      'Engineering',
      'title:Sponsored',
      'tag:engineering',
      '  title:patch notes & "minor"  \r\n\r\ntag:changelog',
      'tag:security\nauthor:Jane <Lead>',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text,
        custom_title, block_rules, keep_rules, mark_read_rules, auto_save_rules,
        hide_globally, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, 0, 0, 0, '', '', '', '', 0, ?, ?)`,
    ).run(
      plainFeedId,
      plainFeedUrl,
      'Plain Action Feed',
      'Engineering',
      now,
      now,
    );

    const exported = exportOpml({ feedIds: [feedId, plainFeedId] });

    expect(exported).toContain(
      'fmmMarkReadRules="title:patch notes &amp; &quot;minor&quot;&#10;tag:changelog"',
    );
    expect(exported).toContain(
      'fmmAutoSaveRules="tag:security&#10;author:Jane &lt;Lead&gt;"',
    );

    const parsed = parseOpml(exported);
    const parsedAction = parsed.find((o) => o.xmlUrl === feedUrl);
    const parsedPlain = parsed.find((o) => o.xmlUrl === plainFeedUrl);
    expect(parsedAction?.fmmMarkReadRules).toBe(
      'title:patch notes & "minor"\ntag:changelog',
    );
    expect(parsedAction?.fmmAutoSaveRules).toBe(
      'tag:security\nauthor:Jane <Lead>',
    );
    expect(parsedPlain?.fmmMarkReadRules).toBe('');
    expect(parsedPlain?.fmmAutoSaveRules).toBe('');

    db.prepare('DELETE FROM feeds WHERE url IN (?, ?)').run(
      feedUrl,
      plainFeedUrl,
    );
    const reimportResult = importOpml(exported);
    expect(reimportResult.added).toBe(2);
    expect(reimportResult.errors).toEqual([]);
    expect(reimportResult.warnings).toBeUndefined();

    const restored = db
      .prepare(
        'SELECT block_rules, keep_rules, mark_read_rules, auto_save_rules, custom_title FROM feeds WHERE url = ?',
      )
      .get(feedUrl);
    expect(restored).toEqual({
      block_rules: 'title:Sponsored',
      keep_rules: 'tag:engineering',
      mark_read_rules: 'title:patch notes & "minor"\ntag:changelog',
      auto_save_rules: 'tag:security\nauthor:Jane <Lead>',
      custom_title: 1,
    });

    const idempotent = importOpml(exported);
    expect(idempotent.updated).toBe(0);
    expect(idempotent.unchanged).toBe(2);
  });

  it('preserves mark_read_rules and auto_save_rules on third-party, legacy, and pre-#714 full FMM exports', () => {
    const db = getDb();
    const feedUrl = 'https://action-rules-preserve.example/rss.xml';
    const now = Date.now();
    db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text,
        custom_title, block_rules, keep_rules, mark_read_rules, auto_save_rules,
        hide_globally, created_at, updated_at
      ) VALUES (?, ?, ?, '', 1, 0, 0, 0, '', '', ?, ?, 0, ?, ?)`,
    ).run(
      'feed-action-rules-preserve-1',
      feedUrl,
      'Action Rules Preserve',
      'title:changelog',
      'tag:security',
      now,
      now,
    );

    const getRules = () =>
      db
        .prepare(
          'SELECT mark_read_rules, auto_save_rules FROM feeds WHERE url = ?',
        )
        .get(feedUrl) as { mark_read_rules: string; auto_save_rules: string };

    // 1. Third-party OPML preserves action rules
    const thirdPartyResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Action Rules Preserve" type="rss" xmlUrl="${feedUrl}"/>
</body></opml>`);
    expect(thirdPartyResult.updated).toBe(0);
    expect(thirdPartyResult.unchanged).toBe(1);
    expect(getRules()).toEqual({
      mark_read_rules: 'title:changelog',
      auto_save_rules: 'tag:security',
    });

    // 2. Legacy FMM export (without fmmHideGlobally) preserves action rules
    const legacyFmmResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Action Rules Preserve" type="rss" xmlUrl="${feedUrl}"
    fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmPollIntervalMins="15" fmmCustomTitle="false"/>
</body></opml>`);
    expect(legacyFmmResult.updated).toBe(0);
    expect(legacyFmmResult.unchanged).toBe(1);
    expect(getRules()).toEqual({
      mark_read_rules: 'title:changelog',
      auto_save_rules: 'tag:security',
    });

    // 3. Pre-#714 full FMM export (PR #693 style with fmmHideGlobally, without action rule attrs) preserves action rules
    const pre714NoAmrResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Action Rules Preserve" type="rss" xmlUrl="${feedUrl}"
    fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmPollIntervalMins="15" fmmCustomTitle="false" fmmHideGlobally="false"/>
</body></opml>`);
    expect(pre714NoAmrResult.updated).toBe(0);
    expect(pre714NoAmrResult.unchanged).toBe(1);
    expect(getRules()).toEqual({
      mark_read_rules: 'title:changelog',
      auto_save_rules: 'tag:security',
    });

    // 4. Pre-#714 full FMM export (PR #712 style with fmmHideGlobally and fmmAutoMarkReadDays, without action rule attrs) preserves action rules
    const pre714WithAmrResult =
      importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Action Rules Preserve" type="rss" xmlUrl="${feedUrl}"
    fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmPollIntervalMins="15" fmmAutoMarkReadDays="" fmmCustomTitle="false" fmmHideGlobally="false"/>
</body></opml>`);
    expect(pre714WithAmrResult.updated).toBe(0);
    expect(pre714WithAmrResult.unchanged).toBe(1);
    expect(getRules()).toEqual({
      mark_read_rules: 'title:changelog',
      auto_save_rules: 'tag:security',
    });
  });

  it('clears mark_read_rules and auto_save_rules when explicit blank attributes are imported', () => {
    const db = getDb();
    const feedUrl = 'https://action-rules-explicit-blank.example/rss.xml';
    const now = Date.now();
    db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text,
        custom_title, mark_read_rules, auto_save_rules, created_at, updated_at
      ) VALUES (?, ?, ?, '', 1, 0, 0, 0, ?, ?, ?, ?)`,
    ).run(
      'feed-action-rules-blank-1',
      feedUrl,
      'Action Rules Explicit Blank',
      'title:changelog',
      'tag:security',
      now,
      now,
    );

    // 1. Blank fmmMarkReadRules clears mark_read_rules while omitting fmmAutoSaveRules preserves auto_save_rules
    const clearMarkReadResult =
      importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Action Rules Explicit Blank" type="rss" xmlUrl="${feedUrl}" fmmMarkReadRules=""/>
</body></opml>`);
    expect(clearMarkReadResult.updated).toBe(1);
    expect(clearMarkReadResult.unchanged).toBe(0);
    expect(
      db
        .prepare(
          'SELECT mark_read_rules, auto_save_rules FROM feeds WHERE url = ?',
        )
        .get(feedUrl),
    ).toEqual({
      mark_read_rules: '',
      auto_save_rules: 'tag:security',
    });

    // 2. Whitespace-only fmmAutoSaveRules clears auto_save_rules
    const clearAutoSaveResult =
      importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Action Rules Explicit Blank" type="rss" xmlUrl="${feedUrl}" fmmAutoSaveRules="   "/>
</body></opml>`);
    expect(clearAutoSaveResult.updated).toBe(1);
    expect(clearAutoSaveResult.unchanged).toBe(0);
    expect(
      db
        .prepare(
          'SELECT mark_read_rules, auto_save_rules FROM feeds WHERE url = ?',
        )
        .get(feedUrl),
    ).toEqual({
      mark_read_rules: '',
      auto_save_rules: '',
    });
  });

  it('clears existing mark_read_rules and auto_save_rules when a current empty export is round-tripped', () => {
    const db = getDb();
    const feedUrl = 'https://action-rules-empty-roundtrip.example/rss.xml';
    const now = Date.now();
    db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);

    db.prepare(
      `INSERT INTO feeds (id, url, title, created_at, updated_at)
       VALUES ('feed-action-rules-empty-trip', ?, 'Action Rules Empty Round Trip', ?, ?)`,
    ).run(feedUrl, now, now);

    const exported = exportOpml({ feedIds: ['feed-action-rules-empty-trip'] });
    expect(exported).toContain('fmmMarkReadRules=""');
    expect(exported).toContain('fmmAutoSaveRules=""');

    db.prepare(
      'UPDATE feeds SET mark_read_rules = ?, auto_save_rules = ? WHERE url = ?',
    ).run('title:changelog', 'tag:security', feedUrl);

    const reimportResult = importOpml(exported);
    expect(reimportResult.updated).toBe(1);
    expect(reimportResult.unchanged).toBe(0);
    expect(
      db
        .prepare(
          'SELECT mark_read_rules, auto_save_rules FROM feeds WHERE url = ?',
        )
        .get(feedUrl),
    ).toEqual({
      mark_read_rules: '',
      auto_save_rules: '',
    });
  });

  it('falls back safely on oversized filter rules and invalid blogroll or boolean attributes', () => {
    const db = getDb();
    const insertUrl = 'https://invalid-fmm-insert.example/rss.xml';
    const updateUrl = 'https://invalid-fmm-update.example/rss.xml';
    db.prepare('DELETE FROM feeds WHERE url IN (?, ?)').run(
      insertUrl,
      updateUrl,
    );

    const oversizedBlock = 'a'.repeat(2500);
    const oversizedKeep = 'b'.repeat(2000);

    // 1. Insert with oversized filter rules, private blogroll URL, and invalid hideGlobally
    const insertResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Oversized Insert" xmlUrl="${insertUrl}"
    fmmBlockRules="${oversizedBlock}"
    fmmKeepRules="${oversizedKeep}"
    fmmHideGlobally="not-a-bool"
    fmmBlogrollUrl="http://127.0.0.1/secret.opml"/>
</body></opml>`);
    expect(insertResult.added).toBe(1);
    expect(insertResult.errors).toEqual([]);
    expect(insertResult.warnings).toHaveLength(1);
    expect(insertResult.warnings?.[0]).toContain(
      'Ignored invalid filter rules',
    );

    const inserted = db
      .prepare(
        'SELECT block_rules, keep_rules, hide_globally, blogroll_url FROM feeds WHERE url = ?',
      )
      .get(insertUrl) as {
      block_rules: string;
      keep_rules: string;
      hide_globally: number;
      blogroll_url: string | null;
    };
    expect(inserted).toEqual({
      block_rules: '',
      keep_rules: '',
      hide_globally: 0,
      blogroll_url: null,
    });

    // 2. Seed an existing feed with valid settings, then import invalid attributes
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, use_proxy, fetch_full_text, custom_title,
        block_rules, keep_rules, hide_globally, blogroll_url, created_at, updated_at
      ) VALUES (?, ?, ?, 1, 0, 0, 0, ?, ?, 1, ?, ?, ?)`,
    ).run(
      'feed-invalid-update-1',
      updateUrl,
      'Existing Valid Feed',
      'title:spam',
      'tag:rust',
      'https://valid.example/blogroll.opml',
      now,
      now,
    );

    const invalidUpdateResult =
      importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Existing Valid Feed" xmlUrl="${updateUrl}"
    fmmBlockRules="${oversizedBlock}"
    fmmKeepRules="${oversizedKeep}"
    fmmHideGlobally="maybe"
    fmmBlogrollUrl="javascript:alert(1)"/>
</body></opml>`);
    expect(invalidUpdateResult.errors).toEqual([]);
    expect(invalidUpdateResult.warnings).toHaveLength(1);
    expect(invalidUpdateResult.warnings?.[0]).toContain(
      'Ignored invalid filter rules',
    );
    expect(invalidUpdateResult.unchanged).toBe(1);

    const afterInvalidUpdate = db
      .prepare(
        'SELECT block_rules, keep_rules, hide_globally, blogroll_url FROM feeds WHERE url = ?',
      )
      .get(updateUrl) as {
      block_rules: string;
      keep_rules: string;
      hide_globally: number;
      blogroll_url: string | null;
    };
    expect(afterInvalidUpdate).toEqual({
      block_rules: 'title:spam',
      keep_rules: 'tag:rust',
      hide_globally: 1,
      blogroll_url: 'https://valid.example/blogroll.opml',
    });

    // 3. Explicit blank fmmBlogrollUrl clears blogroll_url to null
    const blankBlogrollResult =
      importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Existing Valid Feed" xmlUrl="${updateUrl}" fmmBlogrollUrl="   "/>
</body></opml>`);
    expect(blankBlogrollResult.updated).toBe(1);
    expect(blankBlogrollResult.unchanged).toBe(0);

    const afterBlankBlogroll = db
      .prepare('SELECT blogroll_url FROM feeds WHERE url = ?')
      .get(updateUrl) as { blogroll_url: string | null };
    expect(afterBlankBlogroll.blogroll_url).toBeNull();
  });

  it('clears omitted filter rules and blogroll on modern FMM re-import while preserving them on legacy FMM and third-party OPML', () => {
    const db = getDb();
    const feedUrl = 'https://clear-preserve.example/rss.xml';
    const now = Date.now();
    db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text,
        custom_title, block_rules, keep_rules, hide_globally, blogroll_url,
        created_at, updated_at
      ) VALUES (?, ?, ?, '', 1, 0, 0, 0, ?, ?, 1, ?, ?, ?)`,
    ).run(
      'feed-clear-preserve-1',
      feedUrl,
      'Preserve Test Feed',
      'title:ad\nauthor:bot',
      'tag:important',
      'https://clear-preserve.example/roll.opml',
      now,
      now,
    );

    // 1. Third-party OPML (no fmm* attributes) preserves all four fields
    const thirdPartyResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Preserve Test Feed" type="rss" xmlUrl="${feedUrl}"/>
</body></opml>`);
    expect(thirdPartyResult.updated).toBe(0);
    expect(thirdPartyResult.unchanged).toBe(1);

    const afterThirdParty = db
      .prepare(
        'SELECT block_rules, keep_rules, hide_globally, blogroll_url FROM feeds WHERE url = ?',
      )
      .get(feedUrl) as {
      block_rules: string;
      keep_rules: string;
      hide_globally: number;
      blogroll_url: string | null;
    };
    expect(afterThirdParty).toEqual({
      block_rules: 'title:ad\nauthor:bot',
      keep_rules: 'tag:important',
      hide_globally: 1,
      blogroll_url: 'https://clear-preserve.example/roll.opml',
    });

    // 2. Legacy FMM export (has fmmEnabled/fmmUseProxy/fmmFetchFullText/fmmCustomTitle but NO fmmHideGlobally) preserves all four fields
    const legacyFmmResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Preserve Test Feed" type="rss" xmlUrl="${feedUrl}"
    fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmPollIntervalMins="15" fmmCustomTitle="false"/>
</body></opml>`);
    expect(legacyFmmResult.updated).toBe(0);
    expect(legacyFmmResult.unchanged).toBe(1);

    const afterLegacyFmm = db
      .prepare(
        'SELECT block_rules, keep_rules, hide_globally, blogroll_url FROM feeds WHERE url = ?',
      )
      .get(feedUrl) as {
      block_rules: string;
      keep_rules: string;
      hide_globally: number;
      blogroll_url: string | null;
    };
    expect(afterLegacyFmm).toEqual({
      block_rules: 'title:ad\nauthor:bot',
      keep_rules: 'tag:important',
      hide_globally: 1,
      blogroll_url: 'https://clear-preserve.example/roll.opml',
    });

    // 3. Modern full FMM export (includes fmmHideGlobally) with omitted optional attributes clears them
    const modernFmmResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Preserve Test Feed" type="rss" xmlUrl="${feedUrl}"
    fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmPollIntervalMins="15" fmmCustomTitle="false" fmmHideGlobally="false"/>
</body></opml>`);
    expect(modernFmmResult.updated).toBe(1);
    expect(modernFmmResult.unchanged).toBe(0);

    const afterModernFmm = db
      .prepare(
        'SELECT block_rules, keep_rules, hide_globally, blogroll_url FROM feeds WHERE url = ?',
      )
      .get(feedUrl) as {
      block_rules: string;
      keep_rules: string;
      hide_globally: number;
      blogroll_url: string | null;
    };
    expect(afterModernFmm).toEqual({
      block_rules: '',
      keep_rules: '',
      hide_globally: 0,
      blogroll_url: null,
    });
  });

  it('round-trips auto_mark_read_days values 0, 1..365, and null across OPML export and import', () => {
    const db = getDb();
    const now = Date.now();
    const urls = {
      never: 'https://auto-mark-never.example/rss.xml',
      thirty: 'https://auto-mark-30.example/rss.xml',
      max: 'https://auto-mark-365.example/rss.xml',
      inherit: 'https://auto-mark-null.example/rss.xml',
    };
    for (const url of Object.values(urls)) {
      db.prepare('DELETE FROM feeds WHERE url = ?').run(url);
    }

    const insertFeed = db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text,
        custom_title, auto_mark_read_days, created_at, updated_at
      ) VALUES (?, ?, ?, '', 1, 0, 0, 0, ?, ?, ?)`,
    );
    insertFeed.run('feed-amr-0', urls.never, 'Never Expire Feed', 0, now, now);
    insertFeed.run('feed-amr-30', urls.thirty, '30-Day Feed', 30, now, now);
    insertFeed.run('feed-amr-365', urls.max, '365-Day Feed', 365, now, now);
    insertFeed.run(
      'feed-amr-null',
      urls.inherit,
      'Inherit Global Feed',
      null,
      now,
      now,
    );

    const exported = exportOpml({
      feedIds: ['feed-amr-0', 'feed-amr-30', 'feed-amr-365', 'feed-amr-null'],
    });
    const parsed = parseOpml(exported);
    const byUrl = new Map(parsed.map((outline) => [outline.xmlUrl, outline]));

    expect(byUrl.get(urls.never)?.fmmAutoMarkReadDays).toBe('0');
    expect(byUrl.get(urls.thirty)?.fmmAutoMarkReadDays).toBe('30');
    expect(byUrl.get(urls.max)?.fmmAutoMarkReadDays).toBe('365');
    expect(byUrl.get(urls.inherit)?.fmmAutoMarkReadDays).toBe('');

    // Re-importing the exact same export reports no net changes
    const noopResult = importOpml(exported);
    expect(noopResult.updated).toBe(0);
    expect(noopResult.unchanged).toBe(4);

    // Delete and restore from export to verify fresh import round-trip
    for (const url of Object.values(urls)) {
      db.prepare('DELETE FROM feeds WHERE url = ?').run(url);
    }
    const restoreResult = importOpml(exported);
    expect(restoreResult.imported).toBe(4);
    expect(restoreResult.errors).toHaveLength(0);

    const selectOverride = db.prepare(
      'SELECT auto_mark_read_days FROM feeds WHERE url = ?',
    );
    expect(
      (selectOverride.get(urls.never) as { auto_mark_read_days: number | null })
        .auto_mark_read_days,
    ).toBe(0);
    expect(
      (
        selectOverride.get(urls.thirty) as {
          auto_mark_read_days: number | null;
        }
      ).auto_mark_read_days,
    ).toBe(30);
    expect(
      (selectOverride.get(urls.max) as { auto_mark_read_days: number | null })
        .auto_mark_read_days,
    ).toBe(365);
    expect(
      (
        selectOverride.get(urls.inherit) as {
          auto_mark_read_days: number | null;
        }
      ).auto_mark_read_days,
    ).toBeNull();
  });

  it('ignores invalid fmmAutoMarkReadDays values and allows explicit blank clearing', () => {
    const db = getDb();
    const invalidNewUrls = [
      'https://amr-invalid-neg.example/rss.xml',
      'https://amr-invalid-high.example/rss.xml',
      'https://amr-invalid-float.example/rss.xml',
      'https://amr-invalid-alpha.example/rss.xml',
    ];
    const existingUrl = 'https://amr-existing-invalid.example/rss.xml';
    for (const url of [...invalidNewUrls, existingUrl]) {
      db.prepare('DELETE FROM feeds WHERE url = ?').run(url);
    }

    // 1. Invalid values on new feeds are ignored (stored as null) without failing import
    const newImportResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Neg" type="rss" xmlUrl="${invalidNewUrls[0]}" fmmAutoMarkReadDays="-1"/>
  <outline text="High" type="rss" xmlUrl="${invalidNewUrls[1]}" fmmAutoMarkReadDays="366"/>
  <outline text="Float" type="rss" xmlUrl="${invalidNewUrls[2]}" fmmAutoMarkReadDays="7.5"/>
  <outline text="Alpha" type="rss" xmlUrl="${invalidNewUrls[3]}" fmmAutoMarkReadDays="abc"/>
</body></opml>`);
    expect(newImportResult.imported).toBe(4);
    expect(newImportResult.errors).toHaveLength(0);

    for (const url of invalidNewUrls) {
      const row = db
        .prepare('SELECT auto_mark_read_days FROM feeds WHERE url = ?')
        .get(url) as { auto_mark_read_days: number | null };
      expect(row.auto_mark_read_days).toBeNull();
    }

    // 2. Invalid values on an existing feed keep the existing override unchanged
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text,
        custom_title, auto_mark_read_days, created_at, updated_at
      ) VALUES (?, ?, ?, '', 1, 0, 0, 0, ?, ?, ?)`,
    ).run('feed-amr-existing-1', existingUrl, 'Existing Override', 0, now, now);

    for (const badValue of ['-1', '366', '7.5', 'abc']) {
      const updateResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Existing Override" type="rss" xmlUrl="${existingUrl}" fmmAutoMarkReadDays="${badValue}"/>
</body></opml>`);
      expect(updateResult.updated).toBe(0);
      expect(updateResult.unchanged).toBe(1);
      expect(updateResult.errors).toHaveLength(0);

      const row = db
        .prepare('SELECT auto_mark_read_days FROM feeds WHERE url = ?')
        .get(existingUrl) as { auto_mark_read_days: number | null };
      expect(row.auto_mark_read_days).toBe(0);
    }

    // 3. Explicit blank fmmAutoMarkReadDays clears existing override to null
    const blankResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Existing Override" type="rss" xmlUrl="${existingUrl}" fmmAutoMarkReadDays="   "/>
</body></opml>`);
    expect(blankResult.updated).toBe(1);
    expect(blankResult.unchanged).toBe(0);

    const afterBlank = db
      .prepare('SELECT auto_mark_read_days FROM feeds WHERE url = ?')
      .get(existingUrl) as { auto_mark_read_days: number | null };
    expect(afterBlank.auto_mark_read_days).toBeNull();
  });

  it('round-trips max_unread_items via fmmMaxUnreadItems, clears on blank or 0, ignores invalid values, and preserves when absent', () => {
    const db = getDb();
    const now = Date.now();
    const urls = {
      capped: 'https://max-unread-25.example/rss.xml',
      max: 'https://max-unread-1000.example/rss.xml',
      unlimitedNull: 'https://max-unread-null.example/rss.xml',
      unlimitedZero: 'https://max-unread-zero.example/rss.xml',
    };
    for (const url of Object.values(urls)) {
      db.prepare('DELETE FROM feeds WHERE url = ?').run(url);
    }

    const insertFeed = db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text,
        custom_title, max_unread_items, created_at, updated_at
      ) VALUES (?, ?, ?, '', 1, 0, 0, 0, ?, ?, ?)`,
    );
    insertFeed.run('feed-cap-25', urls.capped, 'Cap 25 Feed', 25, now, now);
    insertFeed.run('feed-cap-1000', urls.max, 'Cap 1000 Feed', 1000, now, now);
    insertFeed.run(
      'feed-cap-null',
      urls.unlimitedNull,
      'Unlimited Null Feed',
      null,
      now,
      now,
    );
    insertFeed.run(
      'feed-cap-zero',
      urls.unlimitedZero,
      'Unlimited Zero Feed',
      0,
      now,
      now,
    );

    const exported = exportOpml({
      feedIds: [
        'feed-cap-25',
        'feed-cap-1000',
        'feed-cap-null',
        'feed-cap-zero',
      ],
    });
    const parsed = parseOpml(exported);
    const byUrl = new Map(parsed.map((outline) => [outline.xmlUrl, outline]));

    expect(byUrl.get(urls.capped)?.fmmMaxUnreadItems).toBe('25');
    expect(byUrl.get(urls.max)?.fmmMaxUnreadItems).toBe('1000');
    expect(byUrl.get(urls.unlimitedNull)?.fmmMaxUnreadItems).toBe('');
    expect(byUrl.get(urls.unlimitedZero)?.fmmMaxUnreadItems).toBe('');

    // Delete and restore from export
    for (const url of Object.values(urls)) {
      db.prepare('DELETE FROM feeds WHERE url = ?').run(url);
    }
    const restoreResult = importOpml(exported);
    expect(restoreResult.imported).toBe(4);
    expect(restoreResult.errors).toHaveLength(0);

    const selectCap = db.prepare(
      'SELECT max_unread_items FROM feeds WHERE url = ?',
    );
    expect(
      (selectCap.get(urls.capped) as { max_unread_items: number | null })
        .max_unread_items,
    ).toBe(25);
    expect(
      (selectCap.get(urls.max) as { max_unread_items: number | null })
        .max_unread_items,
    ).toBe(1000);
    expect(
      (selectCap.get(urls.unlimitedNull) as { max_unread_items: number | null })
        .max_unread_items,
    ).toBeNull();
    expect(
      (selectCap.get(urls.unlimitedZero) as { max_unread_items: number | null })
        .max_unread_items,
    ).toBeNull();

    // Absent fmmMaxUnreadItems preserves existing cap on update
    const absentResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Cap 25 Feed" type="rss" xmlUrl="${urls.capped}"/>
</body></opml>`);
    expect(absentResult.updated).toBe(0);
    expect(absentResult.unchanged).toBe(1);
    expect(
      (selectCap.get(urls.capped) as { max_unread_items: number | null })
        .max_unread_items,
    ).toBe(25);

    // Invalid values are ignored and preserve existing cap
    for (const badVal of ['-1', '1001', '7.5', 'abc']) {
      const badRes = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Cap 25 Feed" type="rss" xmlUrl="${urls.capped}" fmmMaxUnreadItems="${badVal}"/>
</body></opml>`);
      expect(badRes.updated).toBe(0);
      expect(badRes.errors).toHaveLength(0);
      expect(
        (selectCap.get(urls.capped) as { max_unread_items: number | null })
          .max_unread_items,
      ).toBe(25);
    }

    // Blank attribute clears existing cap to null
    const blankRes = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Cap 25 Feed" type="rss" xmlUrl="${urls.capped}" fmmMaxUnreadItems="   "/>
</body></opml>`);
    expect(blankRes.updated).toBe(1);
    expect(
      (selectCap.get(urls.capped) as { max_unread_items: number | null })
        .max_unread_items,
    ).toBeNull();

    // "0" also clears existing cap to null
    const zeroRes = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Cap 1000 Feed" type="rss" xmlUrl="${urls.max}" fmmMaxUnreadItems="0"/>
</body></opml>`);
    expect(zeroRes.updated).toBe(1);
    expect(
      (selectCap.get(urls.max) as { max_unread_items: number | null })
        .max_unread_items,
    ).toBeNull();
  });

  it('preserves auto_mark_read_days on third-party and legacy FMM imports including full exports that predate the attribute', () => {
    const db = getDb();
    const feedUrl = 'https://amr-clear-preserve.example/rss.xml';
    const now = Date.now();
    db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy, fetch_full_text,
        custom_title, auto_mark_read_days, created_at, updated_at
      ) VALUES (?, ?, ?, '', 1, 0, 0, 0, ?, ?, ?)`,
    ).run('feed-amr-preserve-1', feedUrl, 'Auto-Mark Preserve', 0, now, now);

    // 1. Third-party OPML preserves override
    const thirdPartyResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Auto-Mark Preserve" type="rss" xmlUrl="${feedUrl}"/>
</body></opml>`);
    expect(thirdPartyResult.updated).toBe(0);
    expect(thirdPartyResult.unchanged).toBe(1);
    expect(
      (
        db
          .prepare('SELECT auto_mark_read_days FROM feeds WHERE url = ?')
          .get(feedUrl) as { auto_mark_read_days: number | null }
      ).auto_mark_read_days,
    ).toBe(0);

    // 2. Legacy FMM export (without fmmHideGlobally) preserves override
    const legacyFmmResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Auto-Mark Preserve" type="rss" xmlUrl="${feedUrl}"
    fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmPollIntervalMins="15" fmmCustomTitle="false"/>
</body></opml>`);
    expect(legacyFmmResult.updated).toBe(0);
    expect(legacyFmmResult.unchanged).toBe(1);
    expect(
      (
        db
          .prepare('SELECT auto_mark_read_days FROM feeds WHERE url = ?')
          .get(feedUrl) as { auto_mark_read_days: number | null }
      ).auto_mark_read_days,
    ).toBe(0);

    // 3. Full FMM export (with fmmHideGlobally) predating fmmAutoMarkReadDays preserves override
    const modernFmmResult = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Auto-Mark Preserve" type="rss" xmlUrl="${feedUrl}"
    fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmPollIntervalMins="15" fmmCustomTitle="false" fmmHideGlobally="false"/>
</body></opml>`);
    expect(modernFmmResult.updated).toBe(0);
    expect(modernFmmResult.unchanged).toBe(1);
    expect(
      (
        db
          .prepare('SELECT auto_mark_read_days FROM feeds WHERE url = ?')
          .get(feedUrl) as { auto_mark_read_days: number | null }
      ).auto_mark_read_days,
    ).toBe(0);
  });

  it('clears an existing override when a null auto_mark_read_days is round-tripped', () => {
    const db = getDb();
    const feedUrl = 'https://amr-null-round-trip.example/rss.xml';
    const now = Date.now();
    db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);
    db.prepare(
      `INSERT INTO feeds (id, url, title, created_at, updated_at)
       VALUES ('feed-amr-null-trip', ?, 'Null Round Trip', ?, ?)`,
    ).run(feedUrl, now, now);
    const exported = exportOpml({ feedIds: ['feed-amr-null-trip'] });
    db.prepare('UPDATE feeds SET auto_mark_read_days = 0 WHERE url = ?').run(
      feedUrl,
    );

    expect(importOpml(exported).updated).toBe(1);
    expect(
      db
        .prepare('SELECT auto_mark_read_days FROM feeds WHERE url = ?')
        .get(feedUrl),
    ).toEqual({ auto_mark_read_days: null });
  });

  it('preserves unread articles in expireAgingUnreadArticles after OPML round-trip of a feed with auto_mark_read_days = 0', () => {
    const db = getDb();
    const now = Date.now();
    const twentyDaysAgo = now - 20 * 86_400_000;
    const protectedUrl = 'https://amr-expire-protected.example/rss.xml';
    const inheritUrl = 'https://amr-expire-inherit.example/rss.xml';
    const prevGlobalSetting = db
      .prepare(
        "SELECT value FROM app_settings WHERE key = 'auto_mark_read_days'",
      )
      .get() as { value: string } | undefined;

    try {
      db.prepare('DELETE FROM feeds WHERE url IN (?, ?)').run(
        protectedUrl,
        inheritUrl,
      );
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('auto_mark_read_days', '14', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(now);

      db.prepare(
        `INSERT INTO feeds (
          id, url, title, category, enabled, use_proxy, fetch_full_text,
          custom_title, auto_mark_read_days, created_at, updated_at
        ) VALUES (?, ?, ?, '', 1, 0, 0, 0, ?, ?, ?)`,
      ).run('feed-amr-protected', protectedUrl, 'Protected Feed', 0, now, now);
      db.prepare(
        `INSERT INTO feeds (
          id, url, title, category, enabled, use_proxy, fetch_full_text,
          custom_title, auto_mark_read_days, created_at, updated_at
        ) VALUES (?, ?, ?, '', 1, 0, 0, 0, ?, ?, ?)`,
      ).run('feed-amr-inherit', inheritUrl, 'Inherit Feed', null, now, now);

      const exported = exportOpml({
        feedIds: ['feed-amr-protected', 'feed-amr-inherit'],
      });
      db.prepare('DELETE FROM feeds WHERE url IN (?, ?)').run(
        protectedUrl,
        inheritUrl,
      );

      const restored = importOpml(exported);
      expect(restored.imported).toBe(2);

      const protectedFeed = db
        .prepare('SELECT id, auto_mark_read_days FROM feeds WHERE url = ?')
        .get(protectedUrl) as {
        id: string;
        auto_mark_read_days: number | null;
      };
      const inheritFeed = db
        .prepare('SELECT id, auto_mark_read_days FROM feeds WHERE url = ?')
        .get(inheritUrl) as { id: string; auto_mark_read_days: number | null };
      expect(protectedFeed.auto_mark_read_days).toBe(0);
      expect(inheritFeed.auto_mark_read_days).toBeNull();

      const insertArticle = db.prepare(
        `INSERT INTO articles (
          id, feed_id, guid, url, title, read, published_at,
          fetched_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      );
      insertArticle.run(
        'art-opml-protected-1',
        protectedFeed.id,
        'guid-opml-protected-1',
        'https://amr-expire-protected.example/post-1',
        'Protected Old Article',
        twentyDaysAgo,
        twentyDaysAgo,
        twentyDaysAgo,
        twentyDaysAgo,
      );
      insertArticle.run(
        'art-opml-inherit-1',
        inheritFeed.id,
        'guid-opml-inherit-1',
        'https://amr-expire-inherit.example/post-1',
        'Inherited Old Article',
        twentyDaysAgo,
        twentyDaysAgo,
        twentyDaysAgo,
        twentyDaysAgo,
      );

      const expiration = expireAgingUnreadArticles(now, db);
      expect(expiration.affectedArticleIds).not.toContain(
        'art-opml-protected-1',
      );
      expect(expiration.affectedArticleIds).toContain('art-opml-inherit-1');

      const protectedArticle = db
        .prepare('SELECT read FROM articles WHERE id = ?')
        .get('art-opml-protected-1') as { read: number };
      const inheritArticle = db
        .prepare('SELECT read FROM articles WHERE id = ?')
        .get('art-opml-inherit-1') as { read: number };
      expect(protectedArticle.read).toBe(0);
      expect(inheritArticle.read).toBe(1);
    } finally {
      db.prepare('DELETE FROM articles WHERE id IN (?, ?)').run(
        'art-opml-protected-1',
        'art-opml-inherit-1',
      );
      db.prepare('DELETE FROM feeds WHERE url IN (?, ?)').run(
        protectedUrl,
        inheritUrl,
      );
      if (prevGlobalSetting) {
        db.prepare(
          `INSERT INTO app_settings (key, value, updated_at)
           VALUES ('auto_mark_read_days', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(prevGlobalSetting.value, now);
      } else {
        db.prepare(
          "DELETE FROM app_settings WHERE key = 'auto_mark_read_days'",
        ).run();
      }
    }
  });

  describe('web_scrape metadata round-trip', () => {
    it('exports and parses web_scrape attributes with XML escaping and omits empty optional selectors', () => {
      const db = getDb();
      const now = Date.now();
      const fullUrl = 'https://scrape-full.example/news';
      const minimalUrl = 'https://scrape-minimal.example/news';
      const fullId = 'feed-web-scrape-export-full';
      const minimalId = 'feed-web-scrape-export-minimal';

      try {
        db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, source_type, source_metadata,
            enabled, created_at, updated_at
          ) VALUES (?, ?, ?, '', 'web_scrape', ?, 1, ?, ?)`,
        ).run(
          fullId,
          fullUrl,
          'Scrape Full',
          JSON.stringify({
            item_selector: 'section > article.post[data-kind="news"]',
            title_selector: 'h2 > a',
            link_selector: 'h2 > a',
            summary_selector: 'p.excerpt',
            date_selector: 'time[datetime]',
          }),
          now,
          now,
        );

        db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, source_type, source_metadata,
            enabled, created_at, updated_at
          ) VALUES (?, ?, ?, '', 'web_scrape', ?, 1, ?, ?)`,
        ).run(
          minimalId,
          minimalUrl,
          'Scrape Minimal',
          JSON.stringify({
            item_selector: 'li.entry',
            title_selector: '.title',
            link_selector: 'a.permalink',
          }),
          now,
          now,
        );

        const xml = exportOpml({ feedIds: [fullId, minimalId] });
        expect(xml).toContain('type="rss"');
        expect(xml).toContain('fmmSourceType="web_scrape"');
        expect(xml).toContain(
          'fmmWebScrapeItemSelector="section &gt; article.post[data-kind=&quot;news&quot;]"',
        );
        expect(xml).toContain('fmmWebScrapeSummarySelector="p.excerpt"');
        expect(xml).toContain('fmmWebScrapeDateSelector="time[datetime]"');

        const parsed = parseOpml(xml);
        expect(parsed).toHaveLength(2);

        const parsedFull = parsed.find((o) => o.xmlUrl === fullUrl);
        expect(parsedFull).toMatchObject({
          type: 'rss',
          fmmSourceType: 'web_scrape',
          fmmWebScrapeItemSelector: 'section > article.post[data-kind="news"]',
          fmmWebScrapeTitleSelector: 'h2 > a',
          fmmWebScrapeLinkSelector: 'h2 > a',
          fmmWebScrapeSummarySelector: 'p.excerpt',
          fmmWebScrapeDateSelector: 'time[datetime]',
        });

        const parsedMinimal = parsed.find((o) => o.xmlUrl === minimalUrl);
        expect(parsedMinimal).toMatchObject({
          type: 'rss',
          fmmSourceType: 'web_scrape',
          fmmWebScrapeItemSelector: 'li.entry',
          fmmWebScrapeTitleSelector: '.title',
          fmmWebScrapeLinkSelector: 'a.permalink',
        });
        expect(parsedMinimal?.fmmWebScrapeSummarySelector).toBeUndefined();
        expect(parsedMinimal?.fmmWebScrapeDateSelector).toBeUndefined();
      } finally {
        db.prepare('DELETE FROM feeds WHERE url IN (?, ?)').run(
          fullUrl,
          minimalUrl,
        );
      }
    });

    it('restores web_scrape feeds cleanly on export -> delete -> import and is idempotent on re-import', () => {
      const db = getDb();
      const now = Date.now();
      const url = 'https://scrape-roundtrip.example/blog';
      const feedId = 'feed-web-scrape-roundtrip';

      try {
        db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, source_type, source_metadata,
            enabled, created_at, updated_at
          ) VALUES (?, ?, ?, 'Blogs', 'web_scrape', ?, 1, ?, ?)`,
        ).run(
          feedId,
          url,
          'Scraped Blog',
          JSON.stringify({
            item_selector: 'article.card',
            title_selector: 'h3.headline',
            link_selector: 'a.read-more',
            summary_selector: '.dek',
            date_selector: 'time',
          }),
          now,
          now,
        );

        const exported = exportOpml({ feedIds: [feedId] });
        db.prepare('DELETE FROM feeds WHERE url = ?').run(url);

        const restored = importOpml(exported);
        expect(restored.added).toBe(1);
        expect(restored.errors).toEqual([]);
        expect(restored.warnings).toBeUndefined();

        const row = db
          .prepare(
            'SELECT source_type, source_metadata FROM feeds WHERE url = ?',
          )
          .get(url) as { source_type: string; source_metadata: string };
        expect(row.source_type).toBe('web_scrape');
        expect(JSON.parse(row.source_metadata)).toEqual({
          item_selector: 'article.card',
          title_selector: 'h3.headline',
          link_selector: 'a.read-more',
          summary_selector: '.dek',
          date_selector: 'time',
        });

        const secondImport = importOpml(exported);
        expect(secondImport.added).toBe(0);
        expect(secondImport.updated).toBe(0);
        expect(secondImport.unchanged).toBe(1);
        expect(secondImport.errors).toEqual([]);
        expect(secondImport.warnings).toBeUndefined();
      } finally {
        db.prepare('DELETE FROM feeds WHERE url = ?').run(url);
      }
    });

    it('queues fetches for net web_scrape source and selector changes while preserving disabled and suspended safeguards', () => {
      const db = getDb();
      const wakeMock = vi.mocked(wakePoller);
      wakeMock.mockClear();
      const now = Date.now();
      const feedRows = [
        {
          id: 'opml-webscrape-type-change',
          url: 'https://opml-webscrape-type.example/updates',
          sourceType: 'rss',
          sourceMetadata: '{}',
          enabled: 1,
          suspendedReason: null,
          httpStatus: null,
        },
        {
          id: 'opml-webscrape-selector-change',
          url: 'https://opml-webscrape-selector.example/updates',
          sourceType: 'web_scrape',
          sourceMetadata: JSON.stringify({
            item_selector: '.old-entry',
            title_selector: 'h2',
            link_selector: 'h2 a',
          }),
          enabled: 1,
          suspendedReason: null,
          httpStatus: null,
        },
        {
          id: 'opml-webscrape-disabled',
          url: 'https://opml-webscrape-disabled.example/updates',
          sourceType: 'web_scrape',
          sourceMetadata: JSON.stringify({
            item_selector: '.old-entry',
            title_selector: 'h2',
            link_selector: 'h2 a',
          }),
          enabled: 0,
          suspendedReason: null,
          httpStatus: null,
        },
        {
          id: 'opml-webscrape-suspended',
          url: 'https://opml-webscrape-suspended.example/updates',
          sourceType: 'web_scrape',
          sourceMetadata: JSON.stringify({
            item_selector: '.old-entry',
            title_selector: 'h2',
            link_selector: 'h2 a',
          }),
          enabled: 1,
          suspendedReason: 'auth_redirect',
          httpStatus: 302,
        },
      ] as const;
      const feedIds = feedRows.map((row) => row.id);

      try {
        const insertFeed = db.prepare(
          `INSERT INTO feeds (
            id, url, title, source_type, source_metadata, enabled,
            poll_suspended_reason, last_http_status, last_fetch_status,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'never', ?, ?)`,
        );
        for (const row of feedRows) {
          insertFeed.run(
            row.id,
            row.url,
            row.id,
            row.sourceType,
            row.sourceMetadata,
            row.enabled,
            row.suspendedReason,
            row.httpStatus,
            now,
            now,
          );
        }

        const outline = (row: (typeof feedRows)[number]) =>
          `<outline text="${row.id}" type="rss" xmlUrl="${row.url}" fmmEnabled="${row.enabled ? 'true' : 'false'}" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" fmmHideGlobally="false" fmmSourceType="web_scrape" fmmWebScrapeItemSelector="article.release" fmmWebScrapeTitleSelector="h2" fmmWebScrapeLinkSelector="h2 a"${row.suspendedReason ? ` fmmSuspendedReason="${row.suspendedReason}"` : ''}/>`;
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>${feedRows.map(outline).join('')}</body></opml>`;

        const result = importOpml(xml);
        expect(result.updated).toBe(feedRows.length);
        expect(result.errors).toEqual([]);

        const queuedJobs = db
          .prepare(
            `SELECT json_extract(payload, '$.feedId') AS feed_id,
                    json_extract(payload, '$.force') AS force
             FROM jobs
             WHERE type = 'feed_fetch'
               AND status = 'queued'
               AND json_valid(payload) = 1
               AND json_extract(payload, '$.feedId') IN (?, ?, ?, ?)
             ORDER BY feed_id`,
          )
          .all(...feedIds) as Array<{ feed_id: string; force: number }>;
        expect(queuedJobs).toEqual([
          { feed_id: 'opml-webscrape-selector-change', force: 1 },
          { feed_id: 'opml-webscrape-type-change', force: 1 },
        ]);
        expect(wakeMock).toHaveBeenCalledTimes(1);

        const protectedRows = db
          .prepare(
            'SELECT id, enabled, poll_suspended_reason FROM feeds WHERE id IN (?, ?) ORDER BY id',
          )
          .all('opml-webscrape-disabled', 'opml-webscrape-suspended');
        expect(protectedRows).toEqual([
          {
            id: 'opml-webscrape-disabled',
            enabled: 0,
            poll_suspended_reason: null,
          },
          {
            id: 'opml-webscrape-suspended',
            enabled: 1,
            poll_suspended_reason: 'auth_redirect',
          },
        ]);
      } finally {
        db.prepare(
          `DELETE FROM jobs
           WHERE type = 'feed_fetch'
             AND json_valid(payload) = 1
             AND json_extract(payload, '$.feedId') IN (?, ?, ?, ?)`,
        ).run(...feedIds);
        db.prepare('DELETE FROM feeds WHERE id IN (?, ?, ?, ?)').run(
          ...feedIds,
        );
      }
    });

    it('updates existing feeds to web_scrape, clears etag/last_modified_header on source_type change, and clears omitted optional selectors', () => {
      const db = getDb();
      const now = Date.now();
      const url = 'https://scrape-update.example/updates';
      const feedId = 'feed-web-scrape-update';

      try {
        db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, source_type, source_metadata,
            etag, last_modified_header, enabled, created_at, updated_at
          ) VALUES (?, ?, ?, '', 'rss', ?, '"etag-123"', 'Wed, 21 Oct 2015 07:28:00 GMT', 1, ?, ?)`,
        ).run(
          feedId,
          url,
          'Update Target',
          JSON.stringify({ custom_note: 'keep-me' }),
          now,
          now,
        );

        const upgradeXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Update Target" type="rss" xmlUrl="${url}"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="article"
    fmmWebScrapeTitleSelector="h2"
    fmmWebScrapeLinkSelector="a"
    fmmWebScrapeSummarySelector=".summary"
    fmmWebScrapeDateSelector="time" />
</body></opml>`;

        const upgradeResult = importOpml(upgradeXml);
        expect(upgradeResult.updated).toBe(1);
        expect(upgradeResult.errors).toEqual([]);
        expect(upgradeResult.warnings).toBeUndefined();

        const upgraded = db
          .prepare(
            'SELECT source_type, source_metadata, etag, last_modified_header FROM feeds WHERE id = ?',
          )
          .get(feedId) as {
          source_type: string;
          source_metadata: string;
          etag: string | null;
          last_modified_header: string | null;
        };
        expect(upgraded.source_type).toBe('web_scrape');
        expect(upgraded.etag).toBeNull();
        expect(upgraded.last_modified_header).toBeNull();
        expect(JSON.parse(upgraded.source_metadata)).toEqual({
          custom_note: 'keep-me',
          item_selector: 'article',
          title_selector: 'h2',
          link_selector: 'a',
          summary_selector: '.summary',
          date_selector: 'time',
        });

        // Re-import with updated required selectors and omitted optional selectors -> clears optional selectors
        const clearOptionalXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Update Target" type="rss" xmlUrl="${url}"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="div.post"
    fmmWebScrapeTitleSelector="h3"
    fmmWebScrapeLinkSelector="a.link" />
</body></opml>`;

        const clearResult = importOpml(clearOptionalXml);
        expect(clearResult.updated).toBe(1);
        expect(clearResult.errors).toEqual([]);
        expect(clearResult.warnings).toBeUndefined();

        const cleared = db
          .prepare(
            'SELECT source_type, source_metadata FROM feeds WHERE id = ?',
          )
          .get(feedId) as { source_type: string; source_metadata: string };
        expect(cleared.source_type).toBe('web_scrape');
        expect(JSON.parse(cleared.source_metadata)).toEqual({
          custom_note: 'keep-me',
          item_selector: 'div.post',
          title_selector: 'h3',
          link_selector: 'a.link',
        });
      } finally {
        db.prepare('DELETE FROM feeds WHERE url = ?').run(url);
      }
    });

    it('clears backfill cursors on OPML URL migrations and source_type switches while preserving them on metadata-only updates', () => {
      const db = getDb();
      const now = Date.now();
      const urlMigrateId = 'feed-opml-cursor-url-migrate';
      const sourceSwitchId = 'feed-opml-cursor-source-switch';
      const metadataOnlyId = 'feed-opml-cursor-meta-only';
      const feedIds = [urlMigrateId, sourceSwitchId, metadataOnlyId];
      const oldMigrateUrl = 'https://old-opml-cursor.example/rss.xml';
      const newMigrateUrl = 'https://new-opml-cursor.example/feed.xml';
      const switchUrl = 'https://switch-opml-cursor.example/news';
      const metaUrl = 'https://meta-opml-cursor.example/rss.xml';

      try {
        const insertFeed = db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, source_type, next_page_url, next_page_offset,
            enabled, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'rss', ?, ?, 1, ?, ?)`,
        );
        insertFeed.run(
          urlMigrateId,
          oldMigrateUrl,
          'Old Migrate Title',
          'Tech',
          'https://old-opml-cursor.example/rss.xml?page=2',
          10,
          now,
          now,
        );
        insertFeed.run(
          sourceSwitchId,
          switchUrl,
          'Switch Target',
          'News',
          'https://switch-opml-cursor.example/rss.xml?page=3',
          20,
          now,
          now,
        );
        insertFeed.run(
          metadataOnlyId,
          metaUrl,
          'Original Title',
          'Original',
          'https://meta-opml-cursor.example/rss.xml?page=4',
          30,
          now,
          now,
        );

        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Migrated Title" type="rss" xmlUrl="${newMigrateUrl}" fmmRedirectedFromUrl="${oldMigrateUrl}" category="Tech" />
  <outline text="Switch Target" type="rss" xmlUrl="${switchUrl}" category="News"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="article"
    fmmWebScrapeTitleSelector="h2"
    fmmWebScrapeLinkSelector="a" />
  <outline text="Updated Metadata Title" type="rss" xmlUrl="${metaUrl}" category="Updated" />
</body></opml>`;

        const result = importOpml(xml);
        expect(result.updated).toBe(3);
        expect(result.errors).toEqual([]);

        const rows = db
          .prepare(
            `SELECT id, url, source_type, title, category, next_page_url, next_page_offset
             FROM feeds
             WHERE id IN (?, ?, ?)
             ORDER BY id`,
          )
          .all(...feedIds) as Array<{
          id: string;
          url: string;
          source_type: string;
          title: string;
          category: string;
          next_page_url: string | null;
          next_page_offset: number;
        }>;

        expect(rows).toEqual([
          {
            id: metadataOnlyId,
            url: metaUrl,
            source_type: 'rss',
            title: 'Updated Metadata Title',
            category: 'Updated',
            next_page_url: 'https://meta-opml-cursor.example/rss.xml?page=4',
            next_page_offset: 30,
          },
          {
            id: sourceSwitchId,
            url: switchUrl,
            source_type: 'web_scrape',
            title: 'Switch Target',
            category: 'News',
            next_page_url: null,
            next_page_offset: 0,
          },
          {
            id: urlMigrateId,
            url: newMigrateUrl,
            source_type: 'rss',
            title: 'Migrated Title',
            category: 'Tech',
            next_page_url: null,
            next_page_offset: 0,
          },
        ]);
      } finally {
        db.prepare('DELETE FROM feeds WHERE id IN (?, ?, ?)').run(...feedIds);
      }
    });

    it('clears etag and last_modified_header on web_scrape selector updates for enabled, paused, and re-enabled feeds', () => {
      const db = getDb();
      const now = Date.now();
      const enabledId = 'feed-web-scrape-etag-enabled';
      const pausedId = 'feed-web-scrape-etag-paused';
      const reEnabledId = 'feed-web-scrape-etag-reenabled';
      const feedIds = [enabledId, pausedId, reEnabledId];
      const enabledUrl = 'https://scrape-etag-enabled.example/news';
      const pausedUrl = 'https://scrape-etag-paused.example/news';
      const reEnabledUrl = 'https://scrape-etag-reenabled.example/news';
      const initialMetadata = JSON.stringify({
        item_selector: 'article.old',
        title_selector: 'h2',
        link_selector: 'a',
      });

      try {
        const insertFeed = db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, source_type, source_metadata,
            etag, last_modified_header, enabled, created_at, updated_at
          ) VALUES (?, ?, ?, '', 'web_scrape', ?, ?, ?, ?, ?, ?)`,
        );
        insertFeed.run(
          enabledId,
          enabledUrl,
          'Enabled Scrape',
          initialMetadata,
          '"etag-enabled"',
          'Mon, 01 Jan 2024 00:00:00 GMT',
          1,
          now,
          now,
        );
        insertFeed.run(
          pausedId,
          pausedUrl,
          'Paused Scrape',
          initialMetadata,
          '"etag-paused"',
          'Tue, 02 Jan 2024 00:00:00 GMT',
          0,
          now,
          now,
        );
        insertFeed.run(
          reEnabledId,
          reEnabledUrl,
          'Re-enabled Scrape',
          initialMetadata,
          '"etag-reenabled"',
          'Wed, 03 Jan 2024 00:00:00 GMT',
          0,
          now,
          now,
        );

        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Enabled Scrape" type="rss" xmlUrl="${enabledUrl}"
    fmmEnabled="true"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="article.new"
    fmmWebScrapeTitleSelector="h2"
    fmmWebScrapeLinkSelector="a" />
  <outline text="Paused Scrape" type="rss" xmlUrl="${pausedUrl}"
    fmmEnabled="false"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="section.new"
    fmmWebScrapeTitleSelector="h3"
    fmmWebScrapeLinkSelector="a" />
  <outline text="Re-enabled Scrape" type="rss" xmlUrl="${reEnabledUrl}"
    fmmEnabled="true"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="div.new"
    fmmWebScrapeTitleSelector="h2"
    fmmWebScrapeLinkSelector="a.permalink" />
</body></opml>`;

        const result = importOpml(xml);
        expect(result.updated).toBe(3);
        expect(result.errors).toEqual([]);
        expect(result.warnings).toBeUndefined();

        const rows = db
          .prepare(
            `SELECT id, enabled, etag, last_modified_header, source_metadata
             FROM feeds
             WHERE id IN (?, ?, ?)
             ORDER BY id`,
          )
          .all(...feedIds) as Array<{
          id: string;
          enabled: number;
          etag: string | null;
          last_modified_header: string | null;
          source_metadata: string;
        }>;
        const byId = new Map(rows.map((row) => [row.id, row]));

        expect(byId.get(enabledId)?.enabled).toBe(1);
        expect(byId.get(enabledId)?.etag).toBeNull();
        expect(byId.get(enabledId)?.last_modified_header).toBeNull();
        expect(
          JSON.parse(byId.get(enabledId)?.source_metadata ?? '{}'),
        ).toEqual({
          item_selector: 'article.new',
          title_selector: 'h2',
          link_selector: 'a',
        });

        expect(byId.get(pausedId)?.enabled).toBe(0);
        expect(byId.get(pausedId)?.etag).toBeNull();
        expect(byId.get(pausedId)?.last_modified_header).toBeNull();
        expect(JSON.parse(byId.get(pausedId)?.source_metadata ?? '{}')).toEqual(
          {
            item_selector: 'section.new',
            title_selector: 'h3',
            link_selector: 'a',
          },
        );

        expect(byId.get(reEnabledId)?.enabled).toBe(1);
        expect(byId.get(reEnabledId)?.etag).toBeNull();
        expect(byId.get(reEnabledId)?.last_modified_header).toBeNull();
        expect(
          JSON.parse(byId.get(reEnabledId)?.source_metadata ?? '{}'),
        ).toEqual({
          item_selector: 'div.new',
          title_selector: 'h2',
          link_selector: 'a.permalink',
        });
      } finally {
        db.prepare(
          `DELETE FROM jobs
           WHERE type = 'feed_fetch'
             AND json_valid(payload) = 1
             AND json_extract(payload, '$.feedId') IN (?, ?, ?)`,
        ).run(...feedIds);
        db.prepare('DELETE FROM feeds WHERE id IN (?, ?, ?)').run(...feedIds);
      }
    });

    it('cancels and supersedes an in-flight fetch when OPML changes web_scrape selectors', () => {
      const db = getDb();
      const now = Date.now();
      const feedId = 'feed-web-scrape-opml-inflight';
      const feedUrl = 'https://scrape-opml-inflight.example/news';
      const initialMetadata = JSON.stringify({
        item_selector: 'article.old',
        title_selector: 'h2',
        link_selector: 'a',
      });

      try {
        db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, source_type, source_metadata,
            etag, last_modified_header, enabled, created_at, updated_at
          ) VALUES (?, ?, ?, '', 'web_scrape', ?, ?, ?, 1, ?, ?)`,
        ).run(
          feedId,
          feedUrl,
          'In-flight Scrape',
          initialMetadata,
          '"old-etag"',
          'Wed, 21 Oct 2015 07:28:00 GMT',
          now,
          now,
        );
        db.prepare(
          `INSERT INTO jobs (
            id, type, status, payload, result, error_message, attempts,
            max_attempts, scheduled_at, completed_at, created_at
          ) VALUES (?, 'feed_fetch', 'processing', ?, '{}', '', 1, 4, ?, NULL, ?)`,
        ).run(
          'opml-inflight-fetch-job',
          JSON.stringify({ feedId, force: true }),
          now - 100,
          now - 100,
        );
        db.prepare(
          `INSERT INTO feed_fetch_logs (
            id, feed_id, status, started_at, completed_at, created_at
          ) VALUES (?, ?, 'fetching', ?, NULL, ?)`,
        ).run('opml-inflight-fetch-log', feedId, now - 100, now - 100);

        const result = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="In-flight Scrape" type="rss" xmlUrl="${feedUrl}"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="section.new"
    fmmWebScrapeTitleSelector="h3"
    fmmWebScrapeLinkSelector="a.permalink" />
</body></opml>`);

        expect(result.updated).toBe(1);
        expect(
          db
            .prepare(
              'SELECT etag, last_modified_header FROM feeds WHERE id = ?',
            )
            .get(feedId),
        ).toEqual({ etag: null, last_modified_header: null });
        expect(
          db
            .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
            .pluck()
            .get('opml-inflight-fetch-log'),
        ).toBe('canceled');

        const queuedJobs = db
          .prepare(
            `SELECT payload FROM jobs
             WHERE type = 'feed_fetch'
               AND status = 'queued'
               AND json_extract(payload, '$.feedId') = ?`,
          )
          .all(feedId) as Array<{ payload: string }>;
        expect(queuedJobs).toHaveLength(1);
        expect(JSON.parse(queuedJobs[0].payload)).toEqual({
          feedId,
          force: true,
          supersedeProcessing: true,
        });
      } finally {
        db.prepare('DELETE FROM feed_fetch_logs WHERE feed_id = ?').run(feedId);
        db.prepare(
          `DELETE FROM jobs
           WHERE type = 'feed_fetch'
             AND json_valid(payload) = 1
             AND json_extract(payload, '$.feedId') = ?`,
        ).run(feedId);
        db.prepare('DELETE FROM feeds WHERE id = ?').run(feedId);
      }
    });

    it('cancels active fetch logs, clears unexpired HTTP 429 retryAt floors, and supersedes processing forced fetches for proxy, redirect URL, user-agent/auth, and unreadable-credential recovery OPML edits', () => {
      const db = getDb();
      const now = Date.now();
      const futureRetryAt = now + 300_000;

      const proxyFeedId = 'opml-supersede-proxy';
      const redirectFeedId = 'opml-supersede-redirect';
      const uaFeedId = 'opml-supersede-ua';
      const unreadableFeedId = 'opml-supersede-unreadable';
      const feedIds = [proxyFeedId, redirectFeedId, uaFeedId, unreadableFeedId];

      const proxyUrl = 'https://opml-supersede-proxy.example/rss.xml';
      const oldRedirectUrl = 'https://opml-supersede-old.example/rss.xml';
      const newRedirectUrl = 'https://opml-supersede-new.example/rss.xml';
      const uaUrl = 'https://opml-supersede-ua.example/rss.xml';
      const unreadableUrl = 'https://opml-supersede-unreadable.example/rss.xml';

      try {
        db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, enabled, use_proxy, user_agent,
            auth_username, auth_password, poll_suspended_reason,
            error_count, last_error, last_http_status, last_fetch_status,
            created_at, updated_at
          ) VALUES
            (?, ?, 'Proxy Feed', '', 1, 0, '', '', '', NULL, 2, 'HTTP 429', 429, 'error', ?, ?),
            (?, ?, 'Redirect Feed', '', 1, 0, '', '', '', NULL, 2, 'HTTP 429', 429, 'error', ?, ?),
            (?, ?, 'UA Feed', '', 1, 0, 'OldAgent/1.0', '', '', NULL, 2, 'HTTP 429', 429, 'error', ?, ?),
            (?, ?, 'Unreadable Feed', '', 1, 0, '', 'alice', 'enc:v1:invalid-ciphertext', 'credentials_unreadable', 3, 'Unreadable password', 401, 'error', ?, ?)`,
        ).run(
          proxyFeedId,
          proxyUrl,
          now,
          now,
          redirectFeedId,
          oldRedirectUrl,
          now,
          now,
          uaFeedId,
          uaUrl,
          now,
          now,
          unreadableFeedId,
          unreadableUrl,
          now,
          now,
        );

        const insertJob = db.prepare(
          `INSERT INTO jobs (
            id, type, status, payload, result, error_message, attempts,
            max_attempts, scheduled_at, completed_at, created_at
          ) VALUES (?, 'feed_fetch', ?, ?, ?, ?, 1, 4, ?, ?, ?)`,
        );
        const insertLog = db.prepare(
          `INSERT INTO feed_fetch_logs (
            id, feed_id, status, started_at, completed_at, created_at
          ) VALUES (?, ?, 'fetching', ?, NULL, ?)`,
        );

        for (const id of feedIds) {
          insertJob.run(
            `${id}-failed-429`,
            'failed',
            JSON.stringify({ feedId: id }),
            JSON.stringify({ retryAt: futureRetryAt }),
            'HTTP 429',
            now - 10_000,
            now - 5_000,
            now - 20_000,
          );
          insertJob.run(
            `${id}-proc-forced`,
            'processing',
            JSON.stringify({ feedId: id, force: true }),
            '{}',
            '',
            now - 2_000,
            null,
            now - 2_000,
          );
          insertLog.run(`${id}-active-log`, id, now - 2_000, now - 2_000);
        }

        const result = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Proxy Feed" type="rss" xmlUrl="${proxyUrl}" fmmUseProxy="true" />
    <outline text="Redirect Feed" type="rss" xmlUrl="${newRedirectUrl}" fmmRedirectedFromUrl="${oldRedirectUrl}" />
    <outline text="UA Feed" type="rss" xmlUrl="${uaUrl}" fmmUserAgent="RecoveredAgent/2.0" />
    <outline text="Unreadable Feed" type="rss" xmlUrl="${unreadableUrl}" fmmAuthUsername="" fmmSuspendedReason="" />
  </body>
</opml>`);

        expect(result.errors).toEqual([]);
        expect(result.updated).toBe(4);

        for (const id of feedIds) {
          expect(
            db
              .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
              .pluck()
              .get(`${id}-active-log`),
          ).toBe('canceled');

          const failedJobResult = JSON.parse(
            String(
              db
                .prepare('SELECT result FROM jobs WHERE id = ?')
                .pluck()
                .get(`${id}-failed-429`),
            ),
          );
          expect(failedJobResult.reason).toBe('superseded');

          const queuedJobs = db
            .prepare(
              `SELECT payload, result, scheduled_at FROM jobs
               WHERE type = 'feed_fetch'
                 AND status = 'queued'
                 AND json_extract(payload, '$.feedId') = ?`,
            )
            .all(id) as Array<{
            payload: string;
            result: string;
            scheduled_at: number;
          }>;
          expect(queuedJobs).toHaveLength(1);
          expect(JSON.parse(queuedJobs[0].payload)).toEqual({
            feedId: id,
            force: true,
            supersedeProcessing: true,
          });
          expect(JSON.parse(queuedJobs[0].result)).toEqual({});
          expect(queuedJobs[0].scheduled_at).toBeLessThan(futureRetryAt);

          expect(
            db
              .prepare(
                `SELECT error_count, last_error, poll_suspended_reason, last_http_status, last_fetch_status
                 FROM feeds WHERE id = ?`,
              )
              .get(id),
          ).toEqual({
            error_count: 0,
            last_error: null,
            poll_suspended_reason: null,
            last_http_status: null,
            last_fetch_status: 'never',
          });
        }
      } finally {
        for (const id of feedIds) {
          db.prepare('DELETE FROM feed_fetch_logs WHERE feed_id = ?').run(id);
          db.prepare(
            `DELETE FROM jobs
             WHERE type = 'feed_fetch'
               AND json_valid(payload) = 1
               AND json_extract(payload, '$.feedId') = ?`,
          ).run(id);
          db.prepare('DELETE FROM feeds WHERE id = ?').run(id);
        }
      }
    });

    it('re-enables a paused feed with config edits via superseding fetch while clearing unexpired HTTP 429 retryAt floors', () => {
      const db = getDb();
      const now = Date.now();
      const futureRetryAt = now + 300_000;
      const feedId = 'opml-reenable-supersede';
      const feedUrl = 'https://opml-reenable-supersede.example/rss.xml';

      try {
        db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, enabled, use_proxy,
            error_count, last_error, last_http_status, last_fetch_status,
            created_at, updated_at
          ) VALUES (?, ?, 'Paused Proxy Feed', '', 0, 0, 2, 'HTTP 429', 429, 'error', ?, ?)`,
        ).run(feedId, feedUrl, now, now);

        db.prepare(
          `INSERT INTO jobs (
            id, type, status, payload, result, error_message, attempts,
            max_attempts, scheduled_at, completed_at, created_at
          ) VALUES (?, 'feed_fetch', 'failed', ?, ?, 'HTTP 429', 1, 4, ?, ?, ?)`,
        ).run(
          'opml-reenable-failed-429',
          JSON.stringify({ feedId }),
          JSON.stringify({ retryAt: futureRetryAt }),
          now - 10_000,
          now - 5_000,
          now - 20_000,
        );
        db.prepare(
          `INSERT INTO jobs (
            id, type, status, payload, result, error_message, attempts,
            max_attempts, scheduled_at, completed_at, created_at
          ) VALUES (?, 'feed_fetch', 'processing', ?, '{}', '', 1, 4, ?, NULL, ?)`,
        ).run(
          'opml-reenable-proc-forced',
          JSON.stringify({ feedId, force: true }),
          now - 2_000,
          now - 2_000,
        );
        db.prepare(
          `INSERT INTO feed_fetch_logs (
            id, feed_id, status, started_at, completed_at, created_at
          ) VALUES (?, ?, 'fetching', ?, NULL, ?)`,
        ).run('opml-reenable-active-log', feedId, now - 2_000, now - 2_000);

        const result = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Paused Proxy Feed" type="rss" xmlUrl="${feedUrl}" fmmEnabled="true" fmmUseProxy="true" />
  </body>
</opml>`);

        expect(result.errors).toEqual([]);
        expect(result.updated).toBe(1);
        expect(
          db
            .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
            .pluck()
            .get('opml-reenable-active-log'),
        ).toBe('canceled');

        const queuedJobs = db
          .prepare(
            `SELECT payload, result, scheduled_at FROM jobs
             WHERE type = 'feed_fetch'
               AND status = 'queued'
               AND json_extract(payload, '$.feedId') = ?`,
          )
          .all(feedId) as Array<{
          payload: string;
          result: string;
          scheduled_at: number;
        }>;
        expect(queuedJobs).toHaveLength(1);
        expect(JSON.parse(queuedJobs[0].payload)).toEqual({
          feedId,
          force: true,
          supersedeProcessing: true,
        });
        expect(JSON.parse(queuedJobs[0].result)).toEqual({});
        expect(queuedJobs[0].scheduled_at).toBeLessThan(futureRetryAt);
      } finally {
        db.prepare('DELETE FROM feed_fetch_logs WHERE feed_id = ?').run(feedId);
        db.prepare(
          `DELETE FROM jobs
           WHERE type = 'feed_fetch'
             AND json_valid(payload) = 1
             AND json_extract(payload, '$.feedId') = ?`,
        ).run(feedId);
        db.prepare('DELETE FROM feeds WHERE id = ?').run(feedId);
      }
    });

    it('preserves unexpired HTTP 429 retryAt floors and does not set supersedeProcessing for standalone suspended-feed resume without config edits', () => {
      const db = getDb();
      const now = Date.now();
      const futureRetryAt = now + 300_000;
      const feedId = 'opml-standalone-resume-suspended';
      const feedUrl = 'https://opml-standalone-resume.example/rss.xml';

      try {
        db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, enabled, use_proxy, poll_suspended_reason,
            created_at, updated_at
          ) VALUES (?, ?, 'Suspended Feed', '', 1, 0, 'gone_410', ?, ?)`,
        ).run(feedId, feedUrl, now, now);

        db.prepare(
          `INSERT INTO jobs (
            id, type, status, payload, result, error_message, attempts,
            max_attempts, scheduled_at, completed_at, created_at
          ) VALUES (?, 'feed_fetch', 'failed', ?, ?, 'HTTP 429', 1, 4, ?, ?, ?)`,
        ).run(
          'opml-standalone-failed-429',
          JSON.stringify({ feedId }),
          JSON.stringify({ retryAt: futureRetryAt }),
          now - 10_000,
          now - 5_000,
          now - 20_000,
        );
        db.prepare(
          `INSERT INTO feed_fetch_logs (
            id, feed_id, status, started_at, completed_at, created_at
          ) VALUES (?, ?, 'fetching', ?, NULL, ?)`,
        ).run('opml-standalone-active-log', feedId, now - 2_000, now - 2_000);

        const result = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Suspended Feed" type="rss" xmlUrl="${feedUrl}" fmmSuspendedReason="" />
  </body>
</opml>`);

        expect(result.errors).toEqual([]);
        expect(result.updated).toBe(1);
        expect(
          db
            .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
            .pluck()
            .get('opml-standalone-active-log'),
        ).toBe('fetching');

        const queuedJobs = db
          .prepare(
            `SELECT payload, result, scheduled_at FROM jobs
             WHERE type = 'feed_fetch'
               AND status = 'queued'
               AND json_extract(payload, '$.feedId') = ?`,
          )
          .all(feedId) as Array<{
          payload: string;
          result: string;
          scheduled_at: number;
        }>;
        expect(queuedJobs).toHaveLength(1);
        expect(JSON.parse(queuedJobs[0].payload)).toEqual({
          feedId,
          force: true,
        });
        expect(JSON.parse(queuedJobs[0].result)).toEqual({
          retryAt: futureRetryAt,
        });
        expect(queuedJobs[0].scheduled_at).toBe(futureRetryAt);
      } finally {
        db.prepare('DELETE FROM feed_fetch_logs WHERE feed_id = ?').run(feedId);
        db.prepare(
          `DELETE FROM jobs
           WHERE type = 'feed_fetch'
             AND json_valid(payload) = 1
             AND json_extract(payload, '$.feedId') = ?`,
        ).run(feedId);
        db.prepare('DELETE FROM feeds WHERE id = ?').run(feedId);
      }
    });

    it('does not cancel active fetch logs or supersede processing fetches when duplicate OPML outlines revert a proxy or header edit', () => {
      const db = getDb();
      const now = Date.now();
      const feedId = 'opml-dup-revert-proxy';
      const feedUrl = 'https://opml-dup-revert-proxy.example/rss.xml';

      try {
        db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, enabled, use_proxy, user_agent,
            created_at, updated_at
          ) VALUES (?, ?, 'Dup Revert Feed', '', 1, 0, 'InitialAgent/1.0', ?, ?)`,
        ).run(feedId, feedUrl, now, now);

        db.prepare(
          `INSERT INTO jobs (
            id, type, status, payload, result, error_message, attempts,
            max_attempts, scheduled_at, completed_at, created_at
          ) VALUES (?, 'feed_fetch', 'processing', ?, '{}', '', 1, 4, ?, NULL, ?)`,
        ).run(
          'opml-dup-revert-proc',
          JSON.stringify({ feedId, force: true }),
          now - 2_000,
          now - 2_000,
        );
        db.prepare(
          `INSERT INTO feed_fetch_logs (
            id, feed_id, status, started_at, completed_at, created_at
          ) VALUES (?, ?, 'fetching', ?, NULL, ?)`,
        ).run('opml-dup-revert-log', feedId, now - 2_000, now - 2_000);

        const result = importOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Dup Revert Feed" type="rss" xmlUrl="${feedUrl}" fmmUseProxy="true" fmmUserAgent="TempAgent/2.0" />
    <outline text="Dup Revert Feed" type="rss" xmlUrl="${feedUrl}" fmmUseProxy="false" fmmUserAgent="InitialAgent/1.0" />
  </body>
</opml>`);

        expect(result.errors).toEqual([]);
        expect(result.unchanged).toBe(1);
        expect(result.updated).toBe(0);
        expect(
          db
            .prepare('SELECT status FROM feed_fetch_logs WHERE id = ?')
            .pluck()
            .get('opml-dup-revert-log'),
        ).toBe('fetching');
        expect(
          db
            .prepare(
              `SELECT COUNT(*) FROM jobs
               WHERE type = 'feed_fetch'
                 AND status = 'queued'
                 AND json_extract(payload, '$.feedId') = ?`,
            )
            .pluck()
            .get(feedId),
        ).toBe(0);
      } finally {
        db.prepare('DELETE FROM feed_fetch_logs WHERE feed_id = ?').run(feedId);
        db.prepare(
          `DELETE FROM jobs
           WHERE type = 'feed_fetch'
             AND json_valid(payload) = 1
             AND json_extract(payload, '$.feedId') = ?`,
        ).run(feedId);
        db.prepare('DELETE FROM feeds WHERE id = ?').run(feedId);
      }
    });

    it('handles duplicate outlines for the same web_scrape feed by preserving cache headers on revert and clearing on net selector change', () => {
      const db = getDb();
      const now = Date.now();
      const revertId = 'feed-web-scrape-dup-revert';
      const netChangeId = 'feed-web-scrape-dup-change';
      const feedIds = [revertId, netChangeId];
      const revertUrl = 'https://scrape-dup-revert.example/posts';
      const netChangeUrl = 'https://scrape-dup-change.example/posts';
      const initialMetadata = JSON.stringify({
        item_selector: 'article.initial',
        title_selector: 'h2',
        link_selector: 'a',
      });

      try {
        const insertFeed = db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, source_type, source_metadata,
            etag, last_modified_header, enabled, created_at, updated_at
          ) VALUES (?, ?, ?, '', 'web_scrape', ?, ?, ?, 1, ?, ?)`,
        );
        insertFeed.run(
          revertId,
          revertUrl,
          'Duplicate Revert Scrape',
          initialMetadata,
          '"etag-revert"',
          'Thu, 04 Jan 2024 00:00:00 GMT',
          now,
          now,
        );
        insertFeed.run(
          netChangeId,
          netChangeUrl,
          'Duplicate Net Change Scrape',
          initialMetadata,
          '"etag-net-change"',
          'Fri, 05 Jan 2024 00:00:00 GMT',
          now,
          now,
        );

        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Duplicate Revert Scrape" type="rss" xmlUrl="${revertUrl}"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="article.temp"
    fmmWebScrapeTitleSelector="h3"
    fmmWebScrapeLinkSelector="a.temp" />
  <outline text="Duplicate Revert Scrape" type="rss" xmlUrl="${revertUrl}"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="article.initial"
    fmmWebScrapeTitleSelector="h2"
    fmmWebScrapeLinkSelector="a" />
  <outline text="Duplicate Net Change Scrape" type="rss" xmlUrl="${netChangeUrl}"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="article.temp"
    fmmWebScrapeTitleSelector="h3"
    fmmWebScrapeLinkSelector="a.temp" />
  <outline text="Duplicate Net Change Scrape" type="rss" xmlUrl="${netChangeUrl}"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="article.final"
    fmmWebScrapeTitleSelector="h4"
    fmmWebScrapeLinkSelector="a.final" />
</body></opml>`;

        const result = importOpml(xml);
        expect(result.unchanged).toBe(1);
        expect(result.updated).toBe(1);
        expect(result.errors).toEqual([]);
        expect(result.warnings).toBeUndefined();

        const revertRow = db
          .prepare(
            'SELECT etag, last_modified_header, source_metadata FROM feeds WHERE id = ?',
          )
          .get(revertId) as {
          etag: string | null;
          last_modified_header: string | null;
          source_metadata: string;
        };
        expect(revertRow.etag).toBe('"etag-revert"');
        expect(revertRow.last_modified_header).toBe(
          'Thu, 04 Jan 2024 00:00:00 GMT',
        );
        expect(JSON.parse(revertRow.source_metadata)).toEqual({
          item_selector: 'article.initial',
          title_selector: 'h2',
          link_selector: 'a',
        });

        const netChangeRow = db
          .prepare(
            'SELECT etag, last_modified_header, source_metadata FROM feeds WHERE id = ?',
          )
          .get(netChangeId) as {
          etag: string | null;
          last_modified_header: string | null;
          source_metadata: string;
        };
        expect(netChangeRow.etag).toBeNull();
        expect(netChangeRow.last_modified_header).toBeNull();
        expect(JSON.parse(netChangeRow.source_metadata)).toEqual({
          item_selector: 'article.final',
          title_selector: 'h4',
          link_selector: 'a.final',
        });
      } finally {
        db.prepare(
          `DELETE FROM jobs
           WHERE type = 'feed_fetch'
             AND json_valid(payload) = 1
             AND json_extract(payload, '$.feedId') IN (?, ?)`,
        ).run(...feedIds);
        db.prepare('DELETE FROM feeds WHERE id IN (?, ?)').run(...feedIds);
      }
    });

    it('preserves etag and last_modified_header for metadata-only web_scrape updates, invalid selector updates, and non-web_scrape RSS updates', () => {
      const db = getDb();
      const now = Date.now();
      const metaOnlyId = 'feed-web-scrape-meta-only';
      const invalidSelId = 'feed-web-scrape-invalid-sel-etag';
      const rssId = 'feed-rss-meta-only-etag';
      const feedIds = [metaOnlyId, invalidSelId, rssId];
      const metaOnlyUrl = 'https://scrape-meta-only.example/posts';
      const invalidSelUrl = 'https://scrape-invalid-sel-etag.example/posts';
      const rssUrl = 'https://rss-meta-only.example/feed.xml';
      const scrapeMetadata = JSON.stringify({
        item_selector: 'article',
        title_selector: 'h2',
        link_selector: 'a',
      });

      try {
        const insertFeed = db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, source_type, source_metadata,
            etag, last_modified_header, enabled, created_at, updated_at
          ) VALUES (?, ?, ?, '', ?, ?, ?, ?, 1, ?, ?)`,
        );
        insertFeed.run(
          metaOnlyId,
          metaOnlyUrl,
          'Meta Only Scrape',
          'web_scrape',
          scrapeMetadata,
          '"etag-meta-only"',
          'Sat, 06 Jan 2024 00:00:00 GMT',
          now,
          now,
        );
        insertFeed.run(
          invalidSelId,
          invalidSelUrl,
          'Invalid Sel Scrape',
          'web_scrape',
          scrapeMetadata,
          '"etag-invalid-sel"',
          'Sun, 07 Jan 2024 00:00:00 GMT',
          now,
          now,
        );
        insertFeed.run(
          rssId,
          rssUrl,
          'Plain RSS Feed',
          'rss',
          '{}',
          '"etag-rss"',
          'Mon, 08 Jan 2024 00:00:00 GMT',
          now,
          now,
        );

        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Meta Only Scrape Renamed" type="rss" xmlUrl="${metaOnlyUrl}"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="article"
    fmmWebScrapeTitleSelector="h2"
    fmmWebScrapeLinkSelector="a" />
  <outline text="Invalid Sel Scrape" type="rss" xmlUrl="${invalidSelUrl}"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="article["
    fmmWebScrapeTitleSelector="h2"
    fmmWebScrapeLinkSelector="a" />
  <outline text="Plain RSS Feed Renamed" type="rss" xmlUrl="${rssUrl}" />
</body></opml>`;

        const result = importOpml(xml);
        expect(result.updated).toBe(2);
        expect(result.unchanged).toBe(1);
        expect(result.errors).toEqual([]);
        expect(result.warnings).toHaveLength(1);
        expect(result.warnings?.[0]).toContain(
          'Ignored invalid web scrape selectors',
        );

        const rows = db
          .prepare(
            `SELECT id, title, etag, last_modified_header, source_metadata
             FROM feeds
             WHERE id IN (?, ?, ?)`,
          )
          .all(...feedIds) as Array<{
          id: string;
          title: string;
          etag: string | null;
          last_modified_header: string | null;
          source_metadata: string;
        }>;
        const byId = new Map(rows.map((row) => [row.id, row]));

        expect(byId.get(metaOnlyId)?.title).toBe('Meta Only Scrape Renamed');
        expect(byId.get(metaOnlyId)?.etag).toBe('"etag-meta-only"');
        expect(byId.get(metaOnlyId)?.last_modified_header).toBe(
          'Sat, 06 Jan 2024 00:00:00 GMT',
        );

        expect(byId.get(invalidSelId)?.etag).toBe('"etag-invalid-sel"');
        expect(byId.get(invalidSelId)?.last_modified_header).toBe(
          'Sun, 07 Jan 2024 00:00:00 GMT',
        );
        expect(byId.get(invalidSelId)?.source_metadata).toBe(scrapeMetadata);

        expect(byId.get(rssId)?.title).toBe('Plain RSS Feed Renamed');
        expect(byId.get(rssId)?.etag).toBe('"etag-rss"');
        expect(byId.get(rssId)?.last_modified_header).toBe(
          'Mon, 08 Jan 2024 00:00:00 GMT',
        );
      } finally {
        db.prepare(
          `DELETE FROM jobs
           WHERE type = 'feed_fetch'
             AND json_valid(payload) = 1
             AND json_extract(payload, '$.feedId') IN (?, ?, ?)`,
        ).run(...feedIds);
        db.prepare('DELETE FROM feeds WHERE id IN (?, ?, ?)').run(...feedIds);
      }
    });

    it('rejects invalid or missing web_scrape selectors on insert and preserves existing metadata with a warning on update', () => {
      const db = getDb();
      const now = Date.now();
      const insertUrl = 'https://scrape-invalid-insert.example/page';
      const updateUrl = 'https://scrape-invalid-update.example/page';
      const existingId = 'feed-web-scrape-invalid-update';

      try {
        const invalidInsertXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Broken Scrape" type="rss" xmlUrl="${insertUrl}"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="article"
    fmmWebScrapeTitleSelector="h2" />
</body></opml>`;

        const insertResult = importOpml(invalidInsertXml);
        expect(insertResult.added).toBe(0);
        expect(insertResult.errors).toHaveLength(1);
        expect(insertResult.errors[0]).toContain('link_selector is required');
        const insertedRow = db
          .prepare('SELECT id FROM feeds WHERE url = ?')
          .get(insertUrl);
        expect(insertedRow).toBeUndefined();

        const originalMetadata = JSON.stringify({
          item_selector: 'article',
          title_selector: 'h2',
          link_selector: 'a',
        });
        db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, source_type, source_metadata,
            enabled, created_at, updated_at
          ) VALUES (?, ?, ?, '', 'web_scrape', ?, 1, ?, ?)`,
        ).run(
          existingId,
          updateUrl,
          'Valid Scrape',
          originalMetadata,
          now,
          now,
        );

        const invalidUpdateXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Valid Scrape" type="rss" xmlUrl="${updateUrl}"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="article["
    fmmWebScrapeTitleSelector="h2"
    fmmWebScrapeLinkSelector="a" />
</body></opml>`;

        const updateResult = importOpml(invalidUpdateXml);
        expect(updateResult.errors).toEqual([]);
        expect(updateResult.unchanged).toBe(1);
        expect(updateResult.warnings).toHaveLength(1);
        expect(updateResult.warnings?.[0]).toContain(
          'Ignored invalid web scrape selectors',
        );

        const preserved = db
          .prepare(
            'SELECT source_type, source_metadata FROM feeds WHERE id = ?',
          )
          .get(existingId) as { source_type: string; source_metadata: string };
        expect(preserved.source_type).toBe('web_scrape');
        expect(preserved.source_metadata).toBe(originalMetadata);
      } finally {
        db.prepare('DELETE FROM feeds WHERE url IN (?, ?)').run(
          insertUrl,
          updateUrl,
        );
      }
    });

    it('preserves existing web_scrape source_type and metadata when importing a legacy OPML outline without fmmSourceType', () => {
      const db = getDb();
      const now = Date.now();
      const url = 'https://scrape-legacy.example/posts';
      const feedId = 'feed-web-scrape-legacy';
      const metadata = JSON.stringify({
        item_selector: 'li.post',
        title_selector: 'a',
        link_selector: 'a',
      });

      try {
        db.prepare(
          `INSERT INTO feeds (
            id, url, title, category, source_type, source_metadata,
            enabled, created_at, updated_at
          ) VALUES (?, ?, ?, '', 'web_scrape', ?, 1, ?, ?)`,
        ).run(feedId, url, 'Legacy Scrape', metadata, now, now);

        const legacyXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Legacy Scrape Renamed" type="rss" xmlUrl="${url}" />
</body></opml>`;

        const result = importOpml(legacyXml);
        expect(result.updated).toBe(1);
        expect(result.errors).toEqual([]);

        const row = db
          .prepare(
            'SELECT title, source_type, source_metadata FROM feeds WHERE id = ?',
          )
          .get(feedId) as {
          title: string;
          source_type: string;
          source_metadata: string;
        };
        expect(row.title).toBe('Legacy Scrape Renamed');
        expect(row.source_type).toBe('web_scrape');
        expect(row.source_metadata).toBe(metadata);
      } finally {
        db.prepare('DELETE FROM feeds WHERE url = ?').run(url);
      }
    });

    it('skips Reddit URL normalization when fmmSourceType is web_scrape', () => {
      const db = getDb();
      const redditHtmlUrl = 'https://www.reddit.com/r/programming/';

      try {
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
  <outline text="Reddit Scrape" type="rss" xmlUrl="${redditHtmlUrl}"
    fmmSourceType="web_scrape"
    fmmWebScrapeItemSelector="shreddit-post"
    fmmWebScrapeTitleSelector="a[slot='title']"
    fmmWebScrapeLinkSelector="a[slot='title']" />
</body></opml>`;

        const result = importOpml(xml);
        expect(result.added).toBe(1);
        expect(result.errors).toEqual([]);

        const row = db
          .prepare(
            'SELECT url, source_type, source_metadata FROM feeds WHERE url = ?',
          )
          .get(redditHtmlUrl) as {
          url: string;
          source_type: string;
          source_metadata: string;
        };
        expect(row).toBeDefined();
        expect(row.url).toBe(redditHtmlUrl);
        expect(row.source_type).toBe('web_scrape');
        expect(JSON.parse(row.source_metadata)).toEqual({
          item_selector: 'shreddit-post',
          title_selector: "a[slot='title']",
          link_selector: "a[slot='title']",
        });
      } finally {
        db.prepare('DELETE FROM feeds WHERE url = ?').run(redditHtmlUrl);
      }
    });
  });

  describe('follow-only remote OPML blogroll subscriptions', () => {
    it('sends If-None-Match and If-Modified-Since headers and handles HTTP 304 without re-parsing XML', async () => {
      const networkMod = await import('#lib/server/network.ts');
      const { fetchRemoteOpmlWithSource } = await import('./opml');

      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockResolvedValueOnce({
          response: new Response(null, {
            status: 304,
            headers: {
              ETag: '"blogroll-v2"',
              'Last-Modified': 'Wed, 21 Oct 2025 07:28:00 GMT',
            },
          }),
          finalUrl: 'https://curator.example/blogroll.opml',
          permanentRedirect: false,
        });

      try {
        const result = await fetchRemoteOpmlWithSource(
          'https://curator.example/blogroll.opml',
          {
            etag: '"blogroll-v1"',
            lastModified: 'Tue, 20 Oct 2025 07:28:00 GMT',
          },
        );

        expect(fetchSafeSpy).toHaveBeenCalledWith(
          'https://curator.example/blogroll.opml',
          expect.objectContaining({
            headers: expect.objectContaining({
              'If-None-Match': '"blogroll-v1"',
              'If-Modified-Since': 'Tue, 20 Oct 2025 07:28:00 GMT',
            }),
          }),
          expect.objectContaining({
            maxBytes: networkMod.MAX_FEED_RESPONSE_BYTES,
            maxRedirects: networkMod.DEFAULT_MAX_REDIRECTS,
          }),
        );
        expect(result.notModified).toBe(true);
        expect(result.xml).toBe('');
        expect(result.etag).toBe('"blogroll-v2"');
        expect(result.lastModified).toBe('Wed, 21 Oct 2025 07:28:00 GMT');
      } finally {
        fetchSafeSpy.mockRestore();
      }
    });

    it('follows a remote OPML list, adds only missing feeds without overwriting existing feeds, handles 304 re-sync, caps additions, and preserves feeds on unfollow', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const pollerMod = await import('#lib/server/poller.ts');
      const {
        createOpmlSubscription,
        deleteOpmlSubscription,
        listOpmlSubscriptions,
        syncOpmlSubscription,
        updateOpmlSubscription,
      } = await import('./opml-subscriptions');

      const existingUrl = 'https://existing-follow.example/rss.xml';
      const newUrl1 = 'https://new-follow-1.example/rss.xml';
      const newUrl2 = 'https://new-follow-2.example/rss.xml';
      const newUrl3 = 'https://new-follow-3.example/rss.xml';
      const opmlUrl = 'https://user:supersecret@curator.example/blogroll.opml';
      const redactedOpmlUrl = 'https://curator.example/blogroll.opml';
      const now = 1_760_000_000_000;

      db.prepare(
        `INSERT INTO feeds (id, url, title, custom_title, category, enabled, created_at, updated_at)
         VALUES ('existing-follow-feed', ?, 'My Custom Feed Title', 1, 'Favorites', 0, ?, ?)`,
      ).run(existingUrl, now - 10_000, now - 10_000);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at)
         VALUES ('existing-follow-article', 'existing-follow-feed', 'https://existing-follow.example/post-1', 'Keep Me', ?, ?, ?)`,
      ).run(now - 5_000, now - 5_000, now - 5_000);

      const wakePollerSpy = vi
        .spyOn(pollerMod, 'wakePoller')
        .mockImplementation(() => {});

      const initialXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>Curated Engineering Blogroll</title></head>
  <body>
    <outline text="Overwritten Name Attempt" type="rss" xmlUrl="${existingUrl}" fmmEnabled="true" />
    <outline text="New Feed One" type="rss" xmlUrl="${newUrl1}" />
    <outline text="New Feed Two" type="rss" xmlUrl="${newUrl2}" />
    <outline text="New Feed Three" type="rss" xmlUrl="${newUrl3}" />
  </body>
</opml>`;

      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockResolvedValueOnce({
          response: new Response(initialXml, {
            status: 200,
            headers: {
              'Content-Type': 'text/x-opml',
              ETag: '"etag-1"',
              'Last-Modified': 'Wed, 21 Oct 2025 07:28:00 GMT',
            },
          }),
          finalUrl: redactedOpmlUrl,
          permanentRedirect: false,
        })
        .mockResolvedValueOnce({
          response: new Response(initialXml, {
            status: 200,
            headers: {
              'Content-Type': 'text/x-opml',
              ETag: '"etag-1"',
              'Last-Modified': 'Wed, 21 Oct 2025 07:28:00 GMT',
            },
          }),
          finalUrl: redactedOpmlUrl,
          permanentRedirect: false,
        })
        .mockResolvedValueOnce({
          response: new Response(null, {
            status: 304,
            headers: {
              ETag: '"etag-1"',
              'Last-Modified': 'Wed, 21 Oct 2025 07:28:00 GMT',
            },
          }),
          finalUrl: redactedOpmlUrl,
          permanentRedirect: false,
        })
        .mockResolvedValueOnce({
          response: new Response('Server Error', { status: 503 }),
          finalUrl: redactedOpmlUrl,
          permanentRedirect: false,
        });

      try {
        // 1. Follow with cap of 2 new feeds: stores redacted URL, adds at most 2, warns about overflow,
        // wakes poller, and leaves validators unset while overflow work remains.
        const created = await createOpmlSubscription({
          url: opmlUrl,
          syncNow: true,
          maxAdditions: 2,
          now,
        });
        expect(created.created).toBe(true);
        expect(created.subscription.url).toBe(redactedOpmlUrl);
        expect(created.subscription.title).toBe('Curated Engineering Blogroll');
        expect(created.subscription.etag).toBeNull();
        expect(created.subscription.last_modified).toBeNull();
        expect(created.subscription.last_synced_at).toBe(now);
        expect(created.sync).toMatchObject({
          status: 'synced',
          added: 2,
          unchanged: 1,
          skippedOverflow: 1,
          errors: [],
        });
        expect(created.sync?.warnings.join(' ')).toContain('Skipped 1');
        expect(wakePollerSpy).toHaveBeenCalled();

        // Existing feed was NOT overwritten or re-enabled
        const existingRow = db
          .prepare('SELECT title, category, enabled FROM feeds WHERE id = ?')
          .get('existing-follow-feed') as {
          title: string;
          category: string;
          enabled: number;
        };
        expect(existingRow).toEqual({
          title: 'My Custom Feed Title',
          category: 'Favorites',
          enabled: 0,
        });

        // 2. Next capped sync stays unconditional (no conditional headers), imports the remaining feed,
        // and persists validators once skippedOverflow reaches 0.
        const drainNow = now + 30_000;
        const drainResult = await syncOpmlSubscription(
          created.subscription.id,
          { now: drainNow, maxAdditions: 2 },
        );
        const secondCallHeaders = new Headers(
          fetchSafeSpy.mock.calls[1]?.[1]?.headers,
        );
        expect(secondCallHeaders.get('If-None-Match')).toBeNull();
        expect(secondCallHeaders.get('If-Modified-Since')).toBeNull();
        expect(drainResult).toMatchObject({
          status: 'synced',
          added: 1,
          unchanged: 3,
          skippedOverflow: 0,
          errors: [],
        });
        expect(drainResult.subscription.etag).toBe('"etag-1"');
        expect(drainResult.subscription.last_modified).toBe(
          'Wed, 21 Oct 2025 07:28:00 GMT',
        );

        // 3. Re-syncing unchanged list now sends conditional headers, handles 304, and updates last_synced_at
        const resyncNow = now + 60_000;
        const notModResult = await syncOpmlSubscription(
          created.subscription.id,
          { now: resyncNow },
        );
        const thirdCallHeaders = new Headers(
          fetchSafeSpy.mock.calls[2]?.[1]?.headers,
        );
        expect(thirdCallHeaders.get('If-None-Match')).toBe('"etag-1"');
        expect(thirdCallHeaders.get('If-Modified-Since')).toBe(
          'Wed, 21 Oct 2025 07:28:00 GMT',
        );
        expect(notModResult.status).toBe('not_modified');
        expect(notModResult.added).toBe(0);
        expect(notModResult.subscription.last_synced_at).toBe(resyncNow);
        expect(notModResult.subscription.last_error).toBe('');

        // 4. HTTP error records sanitized last_error and preserves all existing feeds
        const errNow = now + 120_000;
        const errResult = await syncOpmlSubscription(created.subscription.id, {
          now: errNow,
        });
        expect(errResult.status).toBe('error');
        expect(errResult.subscription.last_error).toContain('HTTP 503');
        expect(errResult.subscription.last_error).not.toContain('supersecret');

        // 5. Toggle enabled off
        const paused = updateOpmlSubscription(created.subscription.id, {
          enabled: false,
        });
        expect(paused?.enabled).toBe(false);
        expect(listOpmlSubscriptions().length).toBeGreaterThanOrEqual(1);

        // 6. Unfollowing deletes only opml_subscriptions row; feeds & articles stay intact
        expect(deleteOpmlSubscription(created.subscription.id)).toBe(true);
        expect(
          db
            .prepare('SELECT id FROM opml_subscriptions WHERE id = ?')
            .get(created.subscription.id),
        ).toBeUndefined();
        expect(
          db
            .prepare('SELECT id FROM feeds WHERE id = ?')
            .get('existing-follow-feed'),
        ).toBeDefined();
        expect(
          db
            .prepare('SELECT id FROM articles WHERE id = ?')
            .get('existing-follow-article'),
        ).toBeDefined();
        expect(
          db.prepare('SELECT id FROM feeds WHERE url = ?').get(newUrl1),
        ).toBeDefined();
        expect(
          db.prepare('SELECT id FROM feeds WHERE url = ?').get(newUrl3),
        ).toBeDefined();
      } finally {
        fetchSafeSpy.mockRestore();
        wakePollerSpy.mockRestore();
        db.prepare('DELETE FROM opml_subscriptions WHERE url = ?').run(
          redactedOpmlUrl,
        );
        db.prepare('DELETE FROM feeds WHERE url IN (?, ?, ?, ?)').run(
          existingUrl,
          newUrl1,
          newUrl2,
          newUrl3,
        );
      }
    });

    it('imports an unchanged OPML list across multiple capped syncs without stalling on 304, then resumes conditional 304', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const pollerMod = await import('#lib/server/poller.ts');
      const { createOpmlSubscription, syncOpmlSubscription } =
        await import('./opml-subscriptions');

      const opmlUrl = 'https://capped-multi.example/blogroll.opml';
      const feedUrls = [1, 2, 3, 4, 5].map(
        (n) => `https://capped-multi-${n}.example/rss.xml`,
      );
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>Large Unchanged Blogroll</title></head>
  <body>
    ${feedUrls.map((u, i) => `<outline text="Feed ${i + 1}" type="rss" xmlUrl="${u}" />`).join('\n    ')}
  </body>
</opml>`;
      const etag = '"unchanged-etag-v1"';
      const lastModified = 'Thu, 22 Oct 2025 12:00:00 GMT';
      const now = 1_760_050_000_000;

      const wakePollerSpy = vi
        .spyOn(pollerMod, 'wakePoller')
        .mockImplementation(() => {});
      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockImplementation(async (_url, init) => {
          const headers = new Headers(init?.headers);
          if (
            headers.get('If-None-Match') === etag ||
            headers.get('If-Modified-Since') === lastModified
          ) {
            return {
              response: new Response(null, {
                status: 304,
                headers: { ETag: etag, 'Last-Modified': lastModified },
              }),
              finalUrl: opmlUrl,
              permanentRedirect: false,
            };
          }
          return {
            response: new Response(xml, {
              status: 200,
              headers: {
                'Content-Type': 'text/x-opml',
                ETag: etag,
                'Last-Modified': lastModified,
              },
            }),
            finalUrl: opmlUrl,
            permanentRedirect: false,
          };
        });

      try {
        // Pass 1: adds 2, defers 3, clears validators so pass 2 is unconditional
        const created = await createOpmlSubscription({
          url: opmlUrl,
          syncNow: true,
          maxAdditions: 2,
          now,
        });
        expect(created.sync).toMatchObject({
          status: 'synced',
          added: 2,
          skippedOverflow: 3,
        });
        expect(created.subscription.etag).toBeNull();
        expect(created.subscription.last_modified).toBeNull();

        // Pass 2: still unconditional, adds next 2, defers 1, keeps validators unset
        const pass2 = await syncOpmlSubscription(created.subscription.id, {
          now: now + 10_000,
          maxAdditions: 2,
        });
        expect(pass2).toMatchObject({
          status: 'synced',
          added: 2,
          unchanged: 2,
          skippedOverflow: 1,
        });
        expect(pass2.subscription.etag).toBeNull();
        expect(pass2.subscription.last_modified).toBeNull();

        // Pass 3: still unconditional, adds final 1, skippedOverflow = 0 -> persists validators
        const pass3 = await syncOpmlSubscription(created.subscription.id, {
          now: now + 20_000,
          maxAdditions: 2,
        });
        expect(pass3).toMatchObject({
          status: 'synced',
          added: 1,
          unchanged: 4,
          skippedOverflow: 0,
        });
        expect(pass3.subscription.etag).toBe(etag);
        expect(pass3.subscription.last_modified).toBe(lastModified);

        // Pass 4: all feeds imported -> conditional request hits 304 Not Modified
        const pass4 = await syncOpmlSubscription(created.subscription.id, {
          now: now + 30_000,
          maxAdditions: 2,
        });
        expect(pass4).toMatchObject({
          status: 'not_modified',
          added: 0,
          skippedOverflow: 0,
        });

        const storedFeeds = db
          .prepare(
            `SELECT url FROM feeds WHERE url IN (${feedUrls.map(() => '?').join(', ')}) ORDER BY url`,
          )
          .pluck()
          .all(...feedUrls);
        expect(storedFeeds).toEqual(feedUrls);
      } finally {
        fetchSafeSpy.mockRestore();
        wakePollerSpy.mockRestore();
        db.prepare('DELETE FROM opml_subscriptions WHERE url = ?').run(opmlUrl);
        db.prepare(
          `DELETE FROM feeds WHERE url IN (${feedUrls.map(() => '?').join(', ')})`,
        ).run(...feedUrls);
      }
    });

    it('checks scheduled subscriptions before and after remote fetch before importing feeds', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const {
        createOpmlSubscription,
        deleteOpmlSubscription,
        syncDueOpmlSubscriptions,
        updateOpmlSubscription,
      } = await import('./opml-subscriptions');
      const now = 1_780_000_000_000;
      const triggerUrl =
        'https://trigger-scheduled-follow.example/blogroll.opml';
      const pausedBeforeUrl =
        'https://paused-before-fetch-follow.example/blogroll.opml';
      const pausedDuringUrl =
        'https://paused-during-fetch-follow.example/blogroll.opml';
      const deletedDuringUrl =
        'https://deleted-during-fetch-follow.example/blogroll.opml';
      const triggerFeedUrl = 'https://trigger-scheduled-feed.example/rss.xml';
      const pausedBeforeFeedUrl = 'https://paused-before-feed.example/rss.xml';
      const pausedDuringFeedUrl = 'https://paused-during-feed.example/rss.xml';
      const deletedDuringFeedUrl =
        'https://deleted-during-feed.example/rss.xml';

      const subscriptions = await Promise.all([
        createOpmlSubscription({
          url: triggerUrl,
          syncNow: false,
          now,
        }),
        createOpmlSubscription({
          url: pausedDuringUrl,
          syncNow: false,
          now: now + 1,
        }),
        createOpmlSubscription({
          url: pausedBeforeUrl,
          syncNow: false,
          now: now + 2,
        }),
        createOpmlSubscription({
          url: deletedDuringUrl,
          syncNow: false,
          now: now + 3,
        }),
      ]);
      const [trigger, pausedDuring, pausedBefore, deletedDuring] =
        subscriptions.map(({ subscription }) => subscription);
      const xmlFor = (
        feedUrl: string,
        title: string,
      ) => `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><head><title>${title}</title></head><body>
  <outline text="${title}" type="rss" xmlUrl="${feedUrl}" />
</body></opml>`;

      let releaseTrigger!: () => void;
      const triggerGate = new Promise<void>((resolve) => {
        releaseTrigger = resolve;
      });
      let triggerEnteredResolve!: () => void;
      const triggerEntered = new Promise<void>((resolve) => {
        triggerEnteredResolve = resolve;
      });
      let releasePausedDuring!: () => void;
      const pausedDuringGate = new Promise<void>((resolve) => {
        releasePausedDuring = resolve;
      });
      let pausedDuringEnteredResolve!: () => void;
      const pausedDuringEntered = new Promise<void>((resolve) => {
        pausedDuringEnteredResolve = resolve;
      });
      let releaseDeletedDuring!: () => void;
      const deletedDuringGate = new Promise<void>((resolve) => {
        releaseDeletedDuring = resolve;
      });
      let deletedDuringEnteredResolve!: () => void;
      const deletedDuringEntered = new Promise<void>((resolve) => {
        deletedDuringEnteredResolve = resolve;
      });
      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockImplementation(async (url) => {
          const href = String(url);
          if (href === triggerUrl) {
            triggerEnteredResolve();
            await triggerGate;
            return {
              response: new Response(xmlFor(triggerFeedUrl, 'Trigger Feed'), {
                status: 200,
                headers: { 'Content-Type': 'text/x-opml', ETag: '"trigger"' },
              }),
              finalUrl: triggerUrl,
              permanentRedirect: false,
            };
          }
          if (href === pausedDuringUrl) {
            pausedDuringEnteredResolve();
            await pausedDuringGate;
            return {
              response: new Response(
                xmlFor(pausedDuringFeedUrl, 'Paused During Feed'),
                {
                  status: 200,
                  headers: {
                    'Content-Type': 'text/x-opml',
                    ETag: '"paused-during"',
                  },
                },
              ),
              finalUrl: pausedDuringUrl,
              permanentRedirect: false,
            };
          }
          if (href === deletedDuringUrl) {
            deletedDuringEnteredResolve();
            await deletedDuringGate;
            return {
              response: new Response(
                xmlFor(deletedDuringFeedUrl, 'Deleted During Feed'),
                {
                  status: 200,
                  headers: {
                    'Content-Type': 'text/x-opml',
                    ETag: '"deleted-during"',
                  },
                },
              ),
              finalUrl: deletedDuringUrl,
              permanentRedirect: false,
            };
          }
          throw new Error(`Unexpected fetchSafe URL: ${href}`);
        });

      let scheduledSync: ReturnType<typeof syncDueOpmlSubscriptions> | null =
        null;
      try {
        scheduledSync = syncDueOpmlSubscriptions(now + 10_000, {
          intervalMs: 1_000,
          maxAdditions: 10,
        });
        await Promise.all([triggerEntered, pausedDuringEntered]);
        expect(
          updateOpmlSubscription(pausedBefore.id, { enabled: false })?.enabled,
        ).toBe(false);
        expect(
          updateOpmlSubscription(pausedDuring.id, { enabled: false })?.enabled,
        ).toBe(false);
        releaseTrigger();
        releasePausedDuring();

        await deletedDuringEntered;
        expect(deleteOpmlSubscription(deletedDuring.id)).toBe(true);
        releaseDeletedDuring();

        const result = await scheduledSync;
        expect(result).toEqual({
          checked: 4,
          synced: 1,
          notModified: 0,
          failed: 0,
          added: 1,
        });
        expect(fetchSafeSpy).toHaveBeenCalledTimes(3);
        expect(fetchSafeSpy.mock.calls.map(([url]) => String(url))).toEqual([
          triggerUrl,
          pausedDuringUrl,
          deletedDuringUrl,
        ]);
        expect(
          db.prepare('SELECT id FROM feeds WHERE url = ?').get(triggerFeedUrl),
        ).toBeDefined();
        expect(
          db
            .prepare('SELECT id FROM feeds WHERE url IN (?, ?, ?)')
            .all(
              pausedBeforeFeedUrl,
              pausedDuringFeedUrl,
              deletedDuringFeedUrl,
            ),
        ).toEqual([]);
        expect(
          db
            .prepare('SELECT enabled FROM opml_subscriptions WHERE id = ?')
            .get(pausedBefore.id),
        ).toEqual({ enabled: 0 });
        expect(
          db
            .prepare('SELECT enabled FROM opml_subscriptions WHERE id = ?')
            .get(pausedDuring.id),
        ).toEqual({ enabled: 0 });
        expect(
          db
            .prepare('SELECT id FROM opml_subscriptions WHERE id = ?')
            .get(deletedDuring.id),
        ).toBeUndefined();
      } finally {
        releaseTrigger();
        releasePausedDuring();
        releaseDeletedDuring();
        if (scheduledSync) await scheduledSync.catch(() => undefined);
        fetchSafeSpy.mockRestore();
        db.prepare(
          'DELETE FROM opml_subscriptions WHERE id IN (?, ?, ?, ?)',
        ).run(trigger.id, pausedBefore.id, pausedDuring.id, deletedDuring.id);
        db.prepare('DELETE FROM feeds WHERE url IN (?, ?, ?, ?)').run(
          triggerFeedUrl,
          pausedBeforeFeedUrl,
          pausedDuringFeedUrl,
          deletedDuringFeedUrl,
        );
      }
    });

    it('enforces per-row failure cooldown and clears last_error when re-enabled via updateOpmlSubscription', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const {
        createOpmlSubscription,
        getOpmlSubscriptionById,
        OPML_SUBSCRIPTION_FAILURE_COOLDOWN_MS,
        syncDueOpmlSubscriptions,
        updateOpmlSubscription,
      } = await import('./opml-subscriptions');
      const now = 1_780_100_000_000;
      const opmlUrl = 'https://cooldown-follow.example/blogroll.opml';
      const feedUrl = 'https://cooldown-feed.example/rss.xml';
      const { subscription } = await createOpmlSubscription({
        url: opmlUrl,
        syncNow: false,
        now,
      });

      let shouldFail = true;
      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockImplementation(async () => {
          if (shouldFail) {
            return {
              response: new Response('Bad Gateway', { status: 502 }),
              finalUrl: opmlUrl,
              permanentRedirect: false,
            };
          }
          return {
            response: new Response(
              `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><head><title>Cooldown Feed</title></head><body>
  <outline text="Cooldown Feed" type="rss" xmlUrl="${feedUrl}" />
</body></opml>`,
              { status: 200, headers: { 'Content-Type': 'text/x-opml' } },
            ),
            finalUrl: opmlUrl,
            permanentRedirect: false,
          };
        });

      try {
        const firstPass = await syncDueOpmlSubscriptions(now + 10_000);
        expect(firstPass).toEqual({
          checked: 1,
          synced: 0,
          notModified: 0,
          failed: 1,
          added: 0,
        });
        expect(getOpmlSubscriptionById(subscription.id)?.last_error).toContain(
          'HTTP 502',
        );

        // Within cooldown window: skipped
        const skippedPass = await syncDueOpmlSubscriptions(
          now + 10_000 + OPML_SUBSCRIPTION_FAILURE_COOLDOWN_MS - 1_000,
        );
        expect(skippedPass.checked).toBe(0);
        expect(fetchSafeSpy).toHaveBeenCalledTimes(1);

        // Pausing preserves last_error; re-enabling clears last_error so it retries immediately
        const paused = updateOpmlSubscription(subscription.id, {
          enabled: false,
        });
        expect(paused?.last_error).toContain('HTTP 502');
        const reEnabled = updateOpmlSubscription(subscription.id, {
          enabled: true,
        });
        expect(reEnabled?.enabled).toBe(true);
        expect(reEnabled?.last_error).toBe('');

        shouldFail = false;
        const recoveredPass = await syncDueOpmlSubscriptions(now + 20_000);
        expect(recoveredPass).toEqual({
          checked: 1,
          synced: 1,
          notModified: 0,
          failed: 0,
          added: 1,
        });
        expect(fetchSafeSpy).toHaveBeenCalledTimes(2);
      } finally {
        fetchSafeSpy.mockRestore();
        db.prepare('DELETE FROM opml_subscriptions WHERE id = ?').run(
          subscription.id,
        );
        db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);
      }
    });

    it('starts no further OPML syncs once shouldContinue turns false', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const { createOpmlSubscription, syncDueOpmlSubscriptions } =
        await import('./opml-subscriptions');
      const now = 1_780_150_000_000;
      const ids: string[] = [];
      for (const host of ['stop-first', 'stop-second']) {
        const { subscription } = await createOpmlSubscription({
          url: `https://${host}.example/blogroll.opml`,
          syncNow: false,
          now,
        });
        ids.push(subscription.id);
      }

      let stopped = false;
      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockImplementation(async (url) => {
          stopped = true;
          return {
            response: new Response('Bad Gateway', { status: 502 }),
            finalUrl: String(url),
            permanentRedirect: false,
          };
        });

      try {
        await syncDueOpmlSubscriptions(now + 1, {
          concurrency: 1,
          shouldContinue: () => !stopped,
        });
        expect(fetchSafeSpy).toHaveBeenCalledTimes(1);
      } finally {
        fetchSafeSpy.mockRestore();
        for (const id of ids) {
          db.prepare('DELETE FROM opml_subscriptions WHERE id = ?').run(id);
        }
      }
    });

    it('syncs due OPML subscriptions with bounded concurrency so one slow URL does not starve others', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const { createOpmlSubscription, syncDueOpmlSubscriptions } =
        await import('./opml-subscriptions');
      const now = 1_780_200_000_000;
      const slowUrl = 'https://slow-concurrent.example/blogroll.opml';
      const fast1Url = 'https://fast-concurrent-1.example/blogroll.opml';
      const fast2Url = 'https://fast-concurrent-2.example/blogroll.opml';
      const slowFeedUrl = 'https://slow-concurrent-feed.example/rss.xml';
      const fast1FeedUrl = 'https://fast-concurrent-feed-1.example/rss.xml';
      const fast2FeedUrl = 'https://fast-concurrent-feed-2.example/rss.xml';

      const created = await Promise.all([
        createOpmlSubscription({ url: slowUrl, syncNow: false, now }),
        createOpmlSubscription({ url: fast1Url, syncNow: false, now: now + 1 }),
        createOpmlSubscription({ url: fast2Url, syncNow: false, now: now + 2 }),
      ]);
      const ids = created.map(({ subscription }) => subscription.id);

      let slowEnteredResolve!: () => void;
      const slowEntered = new Promise<void>((resolve) => {
        slowEnteredResolve = resolve;
      });
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      let fast2DoneResolve!: () => void;
      const fast2Done = new Promise<void>((resolve) => {
        fast2DoneResolve = resolve;
      });

      let inFlight = 0;
      let maxInFlight = 0;
      const completedUrls: string[] = [];

      const xmlFor = (feedUrl: string, title: string) =>
        `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><head><title>${title}</title></head><body>
  <outline text="${title}" type="rss" xmlUrl="${feedUrl}" />
</body></opml>`;

      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockImplementation(async (url) => {
          const href = String(url);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            if (href === slowUrl) {
              slowEnteredResolve();
              await slowGate;
              completedUrls.push(href);
              return {
                response: new Response(xmlFor(slowFeedUrl, 'Slow Feed'), {
                  status: 200,
                  headers: { 'Content-Type': 'text/x-opml' },
                }),
                finalUrl: slowUrl,
                permanentRedirect: false,
              };
            }
            if (href === fast1Url) {
              completedUrls.push(href);
              return {
                response: new Response(xmlFor(fast1FeedUrl, 'Fast 1'), {
                  status: 200,
                  headers: { 'Content-Type': 'text/x-opml' },
                }),
                finalUrl: fast1Url,
                permanentRedirect: false,
              };
            }
            completedUrls.push(href);
            fast2DoneResolve();
            return {
              response: new Response(xmlFor(fast2FeedUrl, 'Fast 2'), {
                status: 200,
                headers: { 'Content-Type': 'text/x-opml' },
              }),
              finalUrl: fast2Url,
              permanentRedirect: false,
            };
          } finally {
            inFlight -= 1;
          }
        });

      let passPromise: ReturnType<typeof syncDueOpmlSubscriptions> | null =
        null;
      try {
        passPromise = syncDueOpmlSubscriptions(now + 10_000, {
          intervalMs: 1_000,
        });
        await Promise.all([slowEntered, fast2Done]);

        // Both fast subscriptions completed while the slow subscription is still hanging
        expect(completedUrls).toEqual([fast1Url, fast2Url]);
        expect(maxInFlight).toBe(2);

        releaseSlow();
        const result = await passPromise;
        expect(result).toEqual({
          checked: 3,
          synced: 3,
          notModified: 0,
          failed: 0,
          added: 3,
        });
      } finally {
        releaseSlow();
        if (passPromise) await passPromise.catch(() => undefined);
        fetchSafeSpy.mockRestore();
        db.prepare('DELETE FROM opml_subscriptions WHERE id IN (?, ?, ?)').run(
          ...ids,
        );
        db.prepare('DELETE FROM feeds WHERE url IN (?, ?, ?)').run(
          slowFeedUrl,
          fast1FeedUrl,
          fast2FeedUrl,
        );
      }
    });

    it('rejects private/loopback URLs via SSRF protection when following a remote OPML list', async () => {
      const { createOpmlSubscription } = await import('./opml-subscriptions');

      await expect(
        createOpmlSubscription({
          url: 'http://127.0.0.1/internal-blogroll.opml',
          syncNow: false,
        }),
      ).rejects.toThrow(/private|public|not allowed|loopback/i);
    });

    it('enforces auth and supports list, create, toggle, manual sync, and delete on /api/opml/subscriptions routes', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const rootRoute =
        await import('../../routes/api/opml/subscriptions/+server');
      const itemRoute =
        await import('../../routes/api/opml/subscriptions/[id]/+server');
      const syncRoute =
        await import('../../routes/api/opml/subscriptions/[id]/sync/+server');

      // 1. Unauthenticated requests return 401
      const unauthGet = await rootRoute.GET({
        locals: { sessionId: null },
      } as unknown as Parameters<typeof rootRoute.GET>[0]);
      expect(unauthGet.status).toBe(401);

      const unauthPost = await rootRoute.POST({
        locals: { sessionId: null },
        request: new Request('http://localhost/api/opml/subscriptions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://api-sub.example/list.opml' }),
        }),
      } as unknown as Parameters<typeof rootRoute.POST>[0]);
      expect(unauthPost.status).toBe(401);

      const subUrl = 'https://api-sub.example/list.opml';
      const feedUrl = 'https://api-sub-feed.example/rss.xml';
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><head><title>API List</title></head><body>
  <outline text="API Feed" type="rss" xmlUrl="${feedUrl}" />
</body></opml>`;

      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockResolvedValueOnce({
          response: new Response(xml, {
            status: 200,
            headers: {
              'Content-Type': 'text/x-opml',
              ETag: '"api-etag-1"',
            },
          }),
          finalUrl: subUrl,
          permanentRedirect: false,
        })
        .mockResolvedValueOnce({
          response: new Response(null, {
            status: 304,
            headers: { ETag: '"api-etag-1"' },
          }),
          finalUrl: subUrl,
          permanentRedirect: false,
        });

      try {
        // 2. Create subscription via POST
        const createRes = await rootRoute.POST({
          locals: { sessionId: 'sess-opml-sub' },
          request: new Request('http://localhost/api/opml/subscriptions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: subUrl, syncNow: true }),
          }),
        } as Parameters<typeof rootRoute.POST>[0]);
        expect(createRes.status).toBe(201);
        const createPayload = (await createRes.json()) as {
          created: boolean;
          subscription: { id: string; title: string; enabled: boolean };
          sync: { status: string; added: number };
        };
        expect(createPayload.created).toBe(true);
        expect(createPayload.subscription.title).toBe('API List');
        expect(createPayload.sync.added).toBe(1);
        const subId = createPayload.subscription.id;

        // 3. List subscriptions via GET
        const listRes = await rootRoute.GET({
          locals: { sessionId: 'sess-opml-sub' },
        } as Parameters<typeof rootRoute.GET>[0]);
        expect(listRes.status).toBe(200);
        const listPayload = (await listRes.json()) as {
          subscriptions: Array<{ id: string }>;
        };
        expect(listPayload.subscriptions.some((s) => s.id === subId)).toBe(
          true,
        );

        // 4. Manual Sync now via POST /sync -> 304 not_modified
        const syncRes = await syncRoute.POST({
          locals: { sessionId: 'sess-opml-sub' },
          params: { id: subId },
        } as Parameters<typeof syncRoute.POST>[0]);
        expect(syncRes.status).toBe(200);
        const syncPayload = (await syncRes.json()) as { status: string };
        expect(syncPayload.status).toBe('not_modified');

        // 5. Toggle enabled via PATCH
        const patchRes = await itemRoute.PATCH({
          locals: { sessionId: 'sess-opml-sub' },
          params: { id: subId },
          request: new Request(
            `http://localhost/api/opml/subscriptions/${subId}`,
            {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ enabled: false }),
            },
          ),
        } as Parameters<typeof itemRoute.PATCH>[0]);
        expect(patchRes.status).toBe(200);
        const patchPayload = (await patchRes.json()) as {
          subscription: { enabled: boolean };
        };
        expect(patchPayload.subscription.enabled).toBe(false);

        // 6. Delete via DELETE (keeps feed intact)
        const delRes = await itemRoute.DELETE({
          locals: { sessionId: 'sess-opml-sub' },
          params: { id: subId },
        } as Parameters<typeof itemRoute.DELETE>[0]);
        expect(delRes.status).toBe(200);
        expect(
          db.prepare('SELECT id FROM feeds WHERE url = ?').get(feedUrl),
        ).toBeDefined();

        // 7. 404 on missing ID
        const missingRes = await itemRoute.DELETE({
          locals: { sessionId: 'sess-opml-sub' },
          params: { id: 'non-existent-id' },
        } as Parameters<typeof itemRoute.DELETE>[0]);
        expect(missingRes.status).toBe(404);
      } finally {
        fetchSafeSpy.mockRestore();
        db.prepare('DELETE FROM opml_subscriptions WHERE url = ?').run(subUrl);
        db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);
      }
    });

    it('aborts fetchRemoteOpmlWithSource on caller signal and stops blogroll candidate discovery', async () => {
      const networkMod = await import('#lib/server/network.ts');
      const { fetchRemoteOpmlWithSource, OpmlValidationError } =
        await import('./opml');

      // 1. Pre-aborted signal exits immediately without invoking fetchSafe
      const preAborted = new AbortController();
      preAborted.abort(new DOMException('Shutdown', 'AbortError'));
      const preAbortSpy = vi.spyOn(networkMod, 'fetchSafe');
      try {
        await expect(
          fetchRemoteOpmlWithSource(
            'https://preaborted.example/blogroll.opml',
            {
              signal: preAborted.signal,
            },
          ),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(preAbortSpy).not.toHaveBeenCalled();
      } finally {
        preAbortSpy.mockRestore();
      }

      // 2. Abort during first blogroll candidate stops remaining candidates and rethrows abort error
      const controller = new AbortController();
      const requestedUrls: string[] = [];
      const htmlPage = `<!doctype html><html><head>
        <link rel="blogroll" type="text/x-opml" href="/cand-1.opml" />
        <link rel="blogroll" type="text/x-opml" href="/cand-2.opml" />
        <link rel="blogroll" type="text/x-opml" href="/cand-3.opml" />
      </head><body>Blogroll directory</body></html>`;

      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockImplementation(async (url, init) => {
          const href = String(url);
          requestedUrls.push(href);
          if (href === 'https://candidates.example/') {
            return {
              response: new Response(htmlPage, {
                status: 200,
                headers: { 'Content-Type': 'text/html; charset=utf-8' },
              }),
              finalUrl: href,
              permanentRedirect: false,
            };
          }
          if (href === 'https://candidates.example/cand-1.opml') {
            const sig = init?.signal ?? undefined;
            expect(sig).toBeDefined();
            controller.abort(new DOMException('Poller stopped', 'AbortError'));
            expect(sig?.aborted).toBe(true);
            throw (
              sig?.reason ?? new DOMException('Poller stopped', 'AbortError')
            );
          }
          throw new Error(`Unexpected candidate fetch after abort: ${href}`);
        });

      try {
        let caught: unknown;
        try {
          await fetchRemoteOpmlWithSource('https://candidates.example/', {
            signal: controller.signal,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeDefined();
        expect(caught).not.toBeInstanceOf(OpmlValidationError);
        expect((caught as Error).name).toBe('AbortError');
        expect(requestedUrls).toEqual([
          'https://candidates.example/',
          'https://candidates.example/cand-1.opml',
        ]);
      } finally {
        fetchSafeSpy.mockRestore();
      }
    });

    it('skips post-fetch SQLite writes and remaining rows in syncDueOpmlSubscriptions when aborted mid-fetch', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const {
        createOpmlSubscription,
        getOpmlSubscriptionById,
        syncDueOpmlSubscriptions,
      } = await import('./opml-subscriptions');

      const now = 1_760_600_000_000;
      const url1 = 'https://cancel-mid-1.example/blogroll.opml';
      const url2 = 'https://cancel-mid-2.example/blogroll.opml';
      const feedUrl1 = 'https://cancel-mid-feed-1.example/rss.xml';
      const feedUrl2 = 'https://cancel-mid-feed-2.example/rss.xml';

      const { subscription: sub1 } = await createOpmlSubscription({
        url: url1,
        syncNow: false,
        now,
      });
      const { subscription: sub2 } = await createOpmlSubscription({
        url: url2,
        syncNow: false,
        now: now + 1,
      });

      const controller = new AbortController();
      const fetchedUrls: string[] = [];
      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockImplementation(async (url) => {
          const href = String(url);
          fetchedUrls.push(href);
          // Simulate abort occurring right as the first fetch finishes
          controller.abort();
          return {
            response: new Response(
              `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><head><title>Cancelled</title></head><body>
  <outline text="Should Not Import" type="rss" xmlUrl="${href === url1 ? feedUrl1 : feedUrl2}" />
</body></opml>`,
              { status: 200, headers: { 'Content-Type': 'text/x-opml' } },
            ),
            finalUrl: href,
            permanentRedirect: false,
          };
        });

      try {
        const result = await syncDueOpmlSubscriptions(now + 10_000, {
          concurrency: 1,
          signal: controller.signal,
        });

        expect(result.synced).toBe(0);
        expect(result.failed).toBe(0);
        expect(result.added).toBe(0);
        expect(fetchedUrls).toEqual([url1]);
        expect(
          db.prepare('SELECT id FROM feeds WHERE url = ?').get(feedUrl1),
        ).toBeUndefined();
        expect(
          db.prepare('SELECT id FROM feeds WHERE url = ?').get(feedUrl2),
        ).toBeUndefined();
        expect(getOpmlSubscriptionById(sub1.id)?.last_synced_at).toBeNull();
        expect(getOpmlSubscriptionById(sub1.id)?.last_error).toBe('');
        expect(getOpmlSubscriptionById(sub2.id)?.last_synced_at).toBeNull();
      } finally {
        fetchSafeSpy.mockRestore();
        db.prepare('DELETE FROM opml_subscriptions WHERE id IN (?, ?)').run(
          sub1.id,
          sub2.id,
        );
        db.prepare('DELETE FROM feeds WHERE url IN (?, ?)').run(
          feedUrl1,
          feedUrl2,
        );
      }
    });
  });

  it('clears etag and last_modified_header on auth, header, proxy, and unreadable-credential recovery OPML edits while preserving them on metadata-only and no-op imports', async () => {
    const db = getDb();
    testDb.reset();
    const { CREDENTIALS_UNREADABLE_SUSPENDED_REASON, protectFeedSecret } =
      await import('./feed-auth');
    const now = Date.now();

    const initialEtag = '"opml-etag-initial"';
    const initialLastMod = 'Wed, 01 Jan 2026 00:00:00 GMT';
    const readableSecret = protectFeedSecret(['opml', 'restored'].join('-'));

    const insertFeed = db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, use_proxy,
        etag, last_modified_header,
        auth_username, auth_password, cookie_header, custom_headers, user_agent,
        poll_suspended_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    insertFeed.run(
      'opml-noop',
      'https://opml-noop.example/rss.xml',
      'Noop Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'opml-meta',
      'https://opml-meta.example/rss.xml',
      'Old Meta Title',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'opml-ua',
      'https://opml-ua.example/rss.xml',
      'UA Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'opml-cookie',
      'https://opml-cookie.example/rss.xml',
      'Cookie Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'opml-proxy',
      'https://opml-proxy.example/rss.xml',
      'Proxy Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'opml-disabled-proxy',
      'https://opml-disabled-proxy.example/rss.xml',
      'Disabled Proxy Feed',
      'News',
      0,
      0,
      initialEtag,
      initialLastMod,
      '',
      '',
      '',
      '',
      '',
      null,
      now,
      now,
    );
    insertFeed.run(
      'opml-unreadable-recovered',
      'https://opml-unreadable-recovered.example/rss.xml',
      'Unreadable Recovered Feed',
      'News',
      1,
      0,
      initialEtag,
      initialLastMod,
      'alice',
      readableSecret,
      '',
      '',
      '',
      CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
      now,
      now,
    );

    const cookieVal = ['sid', 'opml-cookie'].join('=');
    const opmlXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0" xmlns:frss="https://freshrss.org/opml">
  <body>
    <outline text="News" title="News">
      <outline text="Noop Feed" type="rss" xmlUrl="https://opml-noop.example/rss.xml" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
      <outline text="Renamed Meta Title" type="rss" xmlUrl="https://opml-meta.example/rss.xml" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
      <outline text="UA Feed" type="rss" xmlUrl="https://opml-ua.example/rss.xml" frss:CURLOPT_USERAGENT="OpmlBot/2.0" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
      <outline text="Cookie Feed" type="rss" xmlUrl="https://opml-cookie.example/rss.xml" frss:CURLOPT_COOKIE="${cookieVal}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" />
      <outline text="Proxy Feed" type="rss" xmlUrl="https://opml-proxy.example/rss.xml" fmmEnabled="true" fmmUseProxy="true" fmmFetchFullText="false" fmmCustomTitle="false" />
      <outline text="Disabled Proxy Feed" type="rss" xmlUrl="https://opml-disabled-proxy.example/rss.xml" fmmEnabled="false" fmmUseProxy="true" fmmFetchFullText="false" fmmCustomTitle="false" />
      <outline text="Unreadable Recovered Feed" type="rss" xmlUrl="https://opml-unreadable-recovered.example/rss.xml" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmCustomTitle="false" fmmPollSuspendedReason="" />
    </outline>
  </body>
</opml>`;

    const summary = importOpml(opmlXml);
    expect(summary.errors).toEqual([]);

    const getValidators = (id: string) =>
      db
        .prepare(
          'SELECT etag, last_modified_header, poll_suspended_reason FROM feeds WHERE id = ?',
        )
        .get(id) as {
        etag: string | null;
        last_modified_header: string | null;
        poll_suspended_reason: string | null;
      };

    // No-op re-import and metadata-only edits preserve validators
    expect(getValidators('opml-noop')).toEqual({
      etag: initialEtag,
      last_modified_header: initialLastMod,
      poll_suspended_reason: null,
    });
    expect(getValidators('opml-meta')).toEqual({
      etag: initialEtag,
      last_modified_header: initialLastMod,
      poll_suspended_reason: null,
    });

    // Auth/header, proxy (enabled and disabled), and unreadable-credential recovery clear validators
    expect(getValidators('opml-ua')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });
    expect(getValidators('opml-cookie')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });
    expect(getValidators('opml-proxy')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });
    expect(getValidators('opml-disabled-proxy')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });
    expect(getValidators('opml-unreadable-recovered')).toEqual({
      etag: null,
      last_modified_header: null,
      poll_suspended_reason: null,
    });
  });

  it('round-trips fmmDedupStrategy and maps FreshRSS frss:unicityCriteria with fmmDedupStrategy precedence', () => {
    const db = getDb();
    db.prepare('DELETE FROM feeds').run();
    const importXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0" xmlns:frss="https://freshrss.org/opml">
  <head><title>Dedup Test</title></head>
  <body>
    <outline text="FRSS Link" type="rss" xmlUrl="https://dedup-frss-link.example/rss.xml" frss:unicityCriteria="link" />
    <outline text="FRSS Title" type="rss" xmlUrl="https://dedup-frss-title.example/rss.xml" frss:unicityCriteria="sha1:title" />
    <outline text="FRSS UrlTitle" type="rss" xmlUrl="https://dedup-frss-urltitle.example/rss.xml" frss:unicityCriteria="sha1:link_published_title" />
    <outline text="FRSS Id" type="rss" xmlUrl="https://dedup-frss-id.example/rss.xml" frss:unicityCriteria="id" />
    <outline text="FMM Precedence" type="rss" xmlUrl="https://dedup-precedence.example/rss.xml" fmmDedupStrategy="title" frss:unicityCriteria="link" />
  </body>
</opml>`;

    const imported = importOpml(importXml);
    expect(imported.errors).toEqual([]);
    expect(imported.added).toBe(5);

    const getStrategy = (url: string) =>
      db
        .prepare('SELECT dedup_strategy FROM feeds WHERE url = ?')
        .pluck()
        .get(url);

    expect(getStrategy('https://dedup-frss-link.example/rss.xml')).toBe('url');
    expect(getStrategy('https://dedup-frss-title.example/rss.xml')).toBe(
      'title',
    );
    expect(getStrategy('https://dedup-frss-urltitle.example/rss.xml')).toBe(
      'url_and_title',
    );
    expect(getStrategy('https://dedup-frss-id.example/rss.xml')).toBe(
      'default',
    );
    expect(getStrategy('https://dedup-precedence.example/rss.xml')).toBe(
      'title',
    );

    const exported = exportOpml();
    expect(exported).toContain(
      'xmlUrl="https://dedup-frss-link.example/rss.xml"',
    );
    expect(exported).toContain(
      'fmmDedupStrategy="url" frss:unicityCriteria="link"',
    );
    expect(exported).toContain(
      'fmmDedupStrategy="title" frss:unicityCriteria="sha1:title"',
    );
    expect(exported).toContain(
      'fmmDedupStrategy="url_and_title" frss:unicityCriteria="sha1:link_published_title"',
    );
    // Default strategy emits fmmDedupStrategy="default" without frss:unicityCriteria
    const defaultOutlineLine = exported
      .split('\n')
      .find((line) => line.includes('https://dedup-frss-id.example/rss.xml'));
    expect(defaultOutlineLine).toContain('fmmDedupStrategy="default"');
    expect(defaultOutlineLine).not.toContain('frss:unicityCriteria');

    // Clear feeds and re-import exported OPML to verify full round-trip
    db.prepare('DELETE FROM feeds').run();
    const reimported = importOpml(exported);
    expect(reimported.errors).toEqual([]);
    expect(reimported.added).toBe(5);
    expect(getStrategy('https://dedup-frss-link.example/rss.xml')).toBe('url');
    expect(getStrategy('https://dedup-frss-title.example/rss.xml')).toBe(
      'title',
    );
    expect(getStrategy('https://dedup-frss-urltitle.example/rss.xml')).toBe(
      'url_and_title',
    );
    expect(getStrategy('https://dedup-frss-id.example/rss.xml')).toBe(
      'default',
    );
    expect(getStrategy('https://dedup-precedence.example/rss.xml')).toBe(
      'title',
    );

    // Updating an existing feed's dedup_strategy via OPML marks it updated
    const updateXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0">
  <head><title>Update Dedup</title></head>
  <body>
    <outline text="FRSS Id" type="rss" xmlUrl="https://dedup-frss-id.example/rss.xml" fmmDedupStrategy="url" />
  </body>
</opml>`;
    const updated = importOpml(updateXml);
    expect(updated.updated).toBe(1);
    expect(getStrategy('https://dedup-frss-id.example/rss.xml')).toBe('url');
  });

  it('declares the frss namespace so exports are well-formed XML', () => {
    const db = getDb();
    db.prepare('DELETE FROM feeds').run();
    importOpml(
      '<opml><body><outline text="NS" xmlUrl="https://ns.example/rss.xml" fmmDedupStrategy="url"/></body></opml>',
    );

    // linkedom is not namespace-strict, so check the prefix bindings directly.
    const exported = exportOpml();
    const prefixes = new Set(
      Array.from(exported.matchAll(/\s([a-z]+):[\w.-]+="/gi), (m) => m[1]),
    );
    prefixes.delete('xmlns');
    expect([...prefixes]).toEqual(['frss']);
    expect(exported).toMatch(
      /<opml [^>]*xmlns:frss="https:\/\/freshrss\.org\/opml"/,
    );
  });

  it('round-trips fmmAutoTagRules through both import paths', () => {
    const db = getDb();
    db.prepare('DELETE FROM feeds').run();
    const feedUrl = 'https://auto-tag.example/rss.xml';
    const rules = 'news <= title:foo\nci <= title:"a" & <b>';
    const getRules = () =>
      db
        .prepare('SELECT auto_tag_rules FROM feeds WHERE url = ?')
        .pluck()
        .get(feedUrl);
    importOpml(
      `<opml><body><outline text="Tags" xmlUrl="${feedUrl}"/></body></opml>`,
    );
    db.prepare('UPDATE feeds SET auto_tag_rules = ?').run(rules);

    const exported = exportOpml();
    expect(exported).toContain(
      'fmmAutoTagRules="news &lt;= title:foo&#10;ci &lt;= title:&quot;a&quot; &amp; &lt;b&gt;"',
    );

    // New feed
    db.prepare('DELETE FROM feeds').run();
    expect(importOpml(exported).added).toBe(1);
    expect(getRules()).toBe(rules);
    expect(importOpml(exported).unchanged).toBe(1);

    // Existing feed
    db.prepare("UPDATE feeds SET auto_tag_rules = ''").run();
    expect(importOpml(exported).updated).toBe(1);
    expect(getRules()).toBe(rules);

    // Absent preserves, invalid warns and preserves, blank clears
    const withAttr = (attr: string) =>
      importOpml(
        `<opml><body><outline text="Tags" xmlUrl="${feedUrl}" ${attr}/></body></opml>`,
      );
    withAttr('');
    expect(getRules()).toBe(rules);
    expect(withAttr('fmmAutoTagRules="nope"').warnings?.join()).toContain(
      'Auto-tag rule on line 1',
    );
    expect(getRules()).toBe(rules);
    expect(withAttr('fmmAutoTagRules=""').updated).toBe(1);
    expect(getRules()).toBe('');
  });

  it('counts stored auto_tag_rules against the combined rule budget on import', () => {
    const db = getDb();
    db.prepare('DELETE FROM feeds').run();
    const feedUrl = 'https://auto-tag-budget.example/rss.xml';
    importOpml(
      `<opml><body><outline text="Budget" xmlUrl="${feedUrl}"/></body></opml>`,
    );
    db.prepare('UPDATE feeds SET auto_tag_rules = ?').run(
      `news <= title:${'a'.repeat(3000)}`,
    );

    const result = importOpml(
      `<opml><body><outline text="Budget" xmlUrl="${feedUrl}" fmmBlockRules="title:${'b'.repeat(1500)}"/></body></opml>`,
    );

    expect(result.warnings?.join()).toContain('Combined filter rules');
    expect(db.prepare('SELECT block_rules FROM feeds').pluck().get()).toBe('');
  });

  it('imports Miniflux url_rewrite_rules on new and existing feeds and round-trips OPML export', () => {
    const db = getDb();
    db.prepare('DELETE FROM feeds').run();
    const feedUrl = 'https://www.npr.org/rss/rss.php';
    const rule =
      'rewrite("^https://www\\\\.npr\\\\.org/(.+)$"|"https://text.npr.org/$1")';
    const xmlRule = rule.replaceAll('"', '&quot;');
    const getRule = () =>
      db
        .prepare('SELECT url_rewrite_rules FROM feeds WHERE url = ?')
        .pluck()
        .get(feedUrl);

    // Import Miniflux OPML with url_rewrite_rules on a new feed
    const imported = importOpml(
      `<opml version="2.0"><body><outline text="NPR" xmlUrl="${feedUrl}" crawler="true" url_rewrite_rules="${xmlRule}"/></body></opml>`,
    );
    expect(imported.added).toBe(1);
    expect(getRule()).toBe(rule);

    // Export OPML emits both fmmUrlRewriteRules and url_rewrite_rules
    const exported = exportOpml();
    expect(exported).toContain(`fmmUrlRewriteRules="${xmlRule}"`);
    expect(exported).toContain(`url_rewrite_rules="${xmlRule}"`);

    // Round-trip onto fresh DB
    db.prepare('DELETE FROM feeds').run();
    expect(importOpml(exported).added).toBe(1);
    expect(getRule()).toBe(rule);
    expect(importOpml(exported).unchanged).toBe(1);

    // Update existing feed from Miniflux url_rewrite_rules
    db.prepare("UPDATE feeds SET url_rewrite_rules = ''").run();
    const updated = importOpml(
      `<opml version="2.0"><body><outline text="NPR" xmlUrl="${feedUrl}" url_rewrite_rules="${xmlRule}"/></body></opml>`,
    );
    expect(updated.updated).toBe(1);
    expect(getRule()).toBe(rule);

    // Invalid rule warns and preserves existing rule
    const badImport = importOpml(
      `<opml version="2.0"><body><outline text="NPR" xmlUrl="${feedUrl}" url_rewrite_rules="not-a-valid-rule"/></body></opml>`,
    );
    expect(badImport.warnings?.join()).toContain(
      'Ignored invalid URL rewrite rule',
    );
    expect(getRule()).toBe(rule);

    // Blank attribute clears existing rule
    const cleared = importOpml(
      `<opml version="2.0"><body><outline text="NPR" xmlUrl="${feedUrl}" fmmUrlRewriteRules=""/></body></opml>`,
    );
    expect(cleared.updated).toBe(1);
    expect(getRule()).toBe('');

    // Miniflux urlrewrite_rules alias works on both existing and new feeds
    const aliasUpdated = importOpml(
      `<opml version="2.0"><body><outline text="NPR" xmlUrl="${feedUrl}" urlrewrite_rules="${xmlRule}"/></body></opml>`,
    );
    expect(aliasUpdated.updated).toBe(1);
    expect(getRule()).toBe(rule);

    const aliasNewUrl = 'https://www.heise.de/rss/heise-atom.xml';
    const heiseRule = 'rewrite("(.+)"|"$1?seite=all")';
    const heiseXmlRule = heiseRule.replaceAll('"', '&quot;');
    const aliasAdded = importOpml(
      `<opml version="2.0"><body><outline text="Heise" xmlUrl="${aliasNewUrl}" urlrewrite_rules="${heiseXmlRule}"/></body></opml>`,
    );
    expect(aliasAdded.added).toBe(1);
    expect(
      db
        .prepare('SELECT url_rewrite_rules FROM feeds WHERE url = ?')
        .pluck()
        .get(aliasNewUrl),
    ).toBe(heiseRule);

    // Pre-#828 full FMM OPML export (without fmmUrlRewriteRules) preserves existing url_rewrite_rules
    const legacyFmmRes = importOpml(
      `<opml version="2.0"><body><outline text="NPR" type="rss" xmlUrl="${feedUrl}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="true" fmmAutoMarkReadDays="" fmmCustomTitle="false" fmmHideGlobally="false"/></body></opml>`,
    );
    expect(legacyFmmRes.errors).toEqual([]);
    expect(getRule()).toBe(rule);

    // Re-importing full export after clearing emits fmmUrlRewriteRules="" so round-trip clear works
    db.prepare("UPDATE feeds SET url_rewrite_rules = '' WHERE url = ?").run(
      feedUrl,
    );
    const clearedExport = exportOpml();
    expect(clearedExport).toContain('fmmUrlRewriteRules=""');
    db.prepare('UPDATE feeds SET url_rewrite_rules = ? WHERE url = ?').run(
      rule,
      feedUrl,
    );
    const clearedViaExport = importOpml(clearedExport);
    expect(clearedViaExport.updated).toBe(1);
    expect(getRule()).toBe('');
  });

  it('round-trips fmmDefaultSort on OPML export/import, preserves when absent, clears on blank, and warns on invalid values', () => {
    const db = getDb();
    db.prepare('DELETE FROM feeds').run();
    const now = Date.now();
    const urls = {
      oldest: 'https://sort-oldest.example.com/feed.xml',
      newest: 'https://sort-newest.example.com/feed.xml',
      ranked: 'https://sort-ranked.example.com/feed.xml',
      inherit: 'https://sort-inherit.example.com/feed.xml',
    };

    const ins = db.prepare(
      `INSERT INTO feeds (id, url, title, default_sort, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
    );
    ins.run('sort-oldest', urls.oldest, 'Oldest Feed', 'oldest', now, now);
    ins.run('sort-newest', urls.newest, 'Newest Feed', 'newest', now, now);
    ins.run('sort-ranked', urls.ranked, 'Ranked Feed', 'ranked', now, now);
    ins.run('sort-inherit', urls.inherit, 'Inherit Feed', null, now, now);

    const exported = exportOpml();
    const parsed = parseOpml(exported);
    const byUrl = new Map(parsed.map((item) => [item.xmlUrl, item]));
    expect(byUrl.get(urls.oldest)?.fmmDefaultSort).toBe('oldest');
    expect(byUrl.get(urls.newest)?.fmmDefaultSort).toBe('newest');
    expect(byUrl.get(urls.ranked)?.fmmDefaultSort).toBe('ranked');
    expect(byUrl.get(urls.inherit)?.fmmDefaultSort).toBe('');

    // Round-trip onto fresh DB
    db.prepare('DELETE FROM feeds').run();
    const reimported = importOpml(exported);
    expect(reimported.added).toBe(4);
    expect(reimported.warnings ?? []).toEqual([]);

    const getSort = (url: string) =>
      db
        .prepare('SELECT default_sort FROM feeds WHERE url = ?')
        .pluck()
        .get(url);
    expect(getSort(urls.oldest)).toBe('oldest');
    expect(getSort(urls.newest)).toBe('newest');
    expect(getSort(urls.ranked)).toBe('ranked');
    expect(getSort(urls.inherit)).toBeNull();

    // Idempotent re-import
    expect(importOpml(exported).unchanged).toBe(4);

    // Absent fmmDefaultSort (even on full FMM outline) preserves existing default_sort
    const absentRes = importOpml(
      `<opml version="2.0"><body><outline text="Oldest Feed" type="rss" xmlUrl="${urls.oldest}" fmmEnabled="true" fmmUseProxy="false" fmmFetchFullText="false" fmmAutoMarkReadDays="" fmmCustomTitle="false" fmmHideGlobally="false"/></body></opml>`,
    );
    expect(absentRes.errors).toEqual([]);
    expect(getSort(urls.oldest)).toBe('oldest');

    // Invalid fmmDefaultSort emits warning without aborting and preserves existing value
    const invalidRes = importOpml(
      `<opml version="2.0"><body>
        <outline text="Oldest Feed" xmlUrl="${urls.oldest}" fmmDefaultSort="alphabetical"/>
        <outline text="Brand New Bad Sort" xmlUrl="https://sort-invalid-new.example.com/rss.xml" fmmDefaultSort="random"/>
      </body></opml>`,
    );
    expect(invalidRes.added).toBe(1);
    expect(invalidRes.warnings?.join('\n')).toContain(
      'Ignored invalid default sort',
    );
    expect(getSort(urls.oldest)).toBe('oldest');
    expect(getSort('https://sort-invalid-new.example.com/rss.xml')).toBeNull();

    // Explicit blank fmmDefaultSort clears existing override to null
    const clearedRes = importOpml(
      `<opml version="2.0"><body><outline text="Oldest Feed" xmlUrl="${urls.oldest}" fmmDefaultSort="   "/></body></opml>`,
    );
    expect(clearedRes.updated).toBe(1);
    expect(getSort(urls.oldest)).toBeNull();
  });

  describe('remote OPML redirect metadata handling', () => {
    const makeSimpleOpml = (title: string, feedUrl: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>${title}</title></head>
  <body>
    <outline text="Feed" type="rss" xmlUrl="${feedUrl}" />
  </body>
</opml>`;

    it('uses fetchSafe finalUrl and migrates opml_subscriptions.url on permanent direct redirects (200 and 304)', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const pollerMod = await import('#lib/server/poller.ts');
      const { fetchRemoteOpmlWithSource } = await import('./opml');
      const { createOpmlSubscription, syncOpmlSubscription } =
        await import('./opml-subscriptions');

      const oldUrl = 'https://old-opml-perm.example/blogroll.opml';
      const moved200Url = 'https://moved-200-opml.example/blogroll.opml';
      const moved304Url = 'https://moved-304-opml.example/blogroll.opml';
      const feedUrl = 'https://perm-redirect-feed.example/rss.xml';
      const xml = makeSimpleOpml('Moved Blogroll', feedUrl);
      const now = 1_785_000_000_000;

      const wakePollerSpy = vi
        .spyOn(pollerMod, 'wakePoller')
        .mockImplementation(() => {});
      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockResolvedValueOnce({
          response: new Response(xml, {
            status: 200,
            headers: {
              'Content-Type': 'text/x-opml',
              ETag: '"perm-v1"',
              'Last-Modified': 'Mon, 01 Dec 2025 00:00:00 GMT',
            },
          }),
          finalUrl: moved200Url,
          permanentRedirect: true,
          permanentRedirectUrl: moved200Url,
        })
        .mockResolvedValueOnce({
          response: new Response(xml, {
            status: 200,
            headers: {
              'Content-Type': 'text/x-opml',
              ETag: '"perm-v1"',
              'Last-Modified': 'Mon, 01 Dec 2025 00:00:00 GMT',
            },
          }),
          finalUrl: moved200Url,
          permanentRedirect: true,
          permanentRedirectUrl: moved200Url,
        })
        .mockResolvedValueOnce({
          response: new Response(null, {
            status: 304,
            headers: {
              ETag: '"perm-v1"',
            },
          }),
          finalUrl: moved304Url,
          permanentRedirect: true,
          permanentRedirectUrl: moved304Url,
        });

      try {
        // Direct fetchRemoteOpmlWithSource reports post-redirect finalUrl even though response.url is empty
        const direct = await fetchRemoteOpmlWithSource(oldUrl);
        expect(direct.resolvedUrl).toBe(moved200Url);
        expect(direct.permanentRedirect).toBe(true);
        expect(direct.subscriptionUrl).toBe(moved200Url);

        // 200 permanent redirect migrates opml_subscriptions.url
        const created = await createOpmlSubscription({
          url: oldUrl,
          syncNow: true,
          now,
        });
        expect(created.sync?.status).toBe('synced');
        expect(created.subscription.url).toBe(moved200Url);
        expect(created.subscription.etag).toBe('"perm-v1"');
        expect(created.subscription.last_modified).toBe(
          'Mon, 01 Dec 2025 00:00:00 GMT',
        );

        // 304 permanent redirect migrates opml_subscriptions.url and preserves Last-Modified fallback
        const notMod = await syncOpmlSubscription(created.subscription.id, {
          now: now + 60_000,
        });
        expect(notMod.status).toBe('not_modified');
        expect(notMod.subscription.url).toBe(moved304Url);
        expect(notMod.subscription.etag).toBe('"perm-v1"');
        expect(notMod.subscription.last_modified).toBe(
          'Mon, 01 Dec 2025 00:00:00 GMT',
        );
      } finally {
        fetchSafeSpy.mockRestore();
        wakePollerSpy.mockRestore();
        db.prepare('DELETE FROM opml_subscriptions WHERE url IN (?, ?, ?)').run(
          oldUrl,
          moved200Url,
          moved304Url,
        );
        db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);
      }
    });

    it('reports finalUrl but preserves stored subscription URL on temporary (302/307) and mixed (301->302) redirects', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const pollerMod = await import('#lib/server/poller.ts');
      const { fetchRemoteOpmlWithSource } = await import('./opml');
      const { createOpmlSubscription, syncOpmlSubscription } =
        await import('./opml-subscriptions');

      const originalUrl = 'https://temp-opml-origin.example/blogroll.opml';
      const intermediatePermUrl =
        'https://intermediate-perm.example/blogroll.opml';
      const temp200Url = 'https://temp-mirror-200.example/blogroll.opml';
      const temp304Url = 'https://temp-mirror-304.example/blogroll.opml';
      const feedUrl = 'https://temp-redirect-feed.example/rss.xml';
      const xml = makeSimpleOpml('Temp Mirror Blogroll', feedUrl);
      const now = 1_785_100_000_000;

      const wakePollerSpy = vi
        .spyOn(pollerMod, 'wakePoller')
        .mockImplementation(() => {});
      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockResolvedValueOnce({
          response: new Response(xml, {
            status: 200,
            headers: { 'Content-Type': 'text/x-opml', ETag: '"temp-v1"' },
          }),
          finalUrl: temp200Url,
          permanentRedirect: false,
          permanentRedirectUrl: intermediatePermUrl,
        })
        .mockResolvedValueOnce({
          response: new Response(xml, {
            status: 200,
            headers: { 'Content-Type': 'text/x-opml', ETag: '"temp-v1"' },
          }),
          finalUrl: temp200Url,
          permanentRedirect: false,
          permanentRedirectUrl: intermediatePermUrl,
        })
        .mockResolvedValueOnce({
          response: new Response(null, {
            status: 304,
            headers: { ETag: '"temp-v1"' },
          }),
          finalUrl: temp304Url,
          permanentRedirect: false,
        });

      try {
        const direct = await fetchRemoteOpmlWithSource(originalUrl);
        expect(direct.resolvedUrl).toBe(temp200Url);
        expect(direct.permanentRedirect).toBe(false);
        expect(direct.subscriptionUrl).toBeUndefined();

        const created = await createOpmlSubscription({
          url: originalUrl,
          syncNow: true,
          now,
        });
        expect(created.sync?.status).toBe('synced');
        expect(created.subscription.url).toBe(originalUrl);

        const notMod = await syncOpmlSubscription(created.subscription.id, {
          now: now + 60_000,
        });
        expect(notMod.status).toBe('not_modified');
        expect(notMod.subscription.url).toBe(originalUrl);
      } finally {
        fetchSafeSpy.mockRestore();
        wakePollerSpy.mockRestore();
        db.prepare('DELETE FROM opml_subscriptions WHERE url = ?').run(
          originalUrl,
        );
        db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);
      }
    });

    it('resolves relative HTML blogroll links and well-known recommendations against post-redirect finalUrl', async () => {
      const networkMod = await import('#lib/server/network.ts');
      const { fetchRemoteOpmlWithSource } = await import('./opml');

      const oldSiteUrl = 'https://old-blog.example/';
      const newSiteUrl = 'https://new-blog.example/reading/';
      const expectedRelativeCandidate =
        'https://new-blog.example/reading/picks.opml';
      const expectedWellKnown =
        'https://new-blog.example/.well-known/recommendations.opml';
      const opmlXml = makeSimpleOpml(
        'Discovered Blogroll',
        'https://discovered-feed.example/rss.xml',
      );

      const requestedUrls: string[] = [];
      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockImplementation(async (targetUrl) => {
          requestedUrls.push(targetUrl);
          if (targetUrl === oldSiteUrl) {
            return {
              response: new Response(
                '<!doctype html><html><head><link rel="blogroll" type="text/x-opml" href="picks.opml"></head><body>Hi</body></html>',
                {
                  status: 200,
                  headers: { 'Content-Type': 'text/html; charset=utf-8' },
                },
              ),
              finalUrl: newSiteUrl,
              permanentRedirect: true,
              permanentRedirectUrl: newSiteUrl,
            };
          }
          if (targetUrl === expectedRelativeCandidate) {
            return {
              response: new Response('Not Found', { status: 404 }),
              finalUrl: expectedRelativeCandidate,
              permanentRedirect: false,
            };
          }
          if (targetUrl === expectedWellKnown) {
            return {
              response: new Response(opmlXml, {
                status: 200,
                headers: { 'Content-Type': 'text/x-opml' },
              }),
              finalUrl: expectedWellKnown,
              permanentRedirect: false,
            };
          }
          throw new Error(`Unexpected fetchSafe target: ${targetUrl}`);
        });

      try {
        const result = await fetchRemoteOpmlWithSource(oldSiteUrl);
        expect(requestedUrls).toEqual([
          oldSiteUrl,
          expectedRelativeCandidate,
          expectedWellKnown,
        ]);
        expect(result.discoveredFromUrl).toBe(newSiteUrl);
        expect(result.resolvedUrl).toBe(expectedWellKnown);
        expect(result.subscriptionUrl).toBe(expectedWellKnown);
        expect(result.permanentRedirect).toBe(false);
      } finally {
        fetchSafeSpy.mockRestore();
      }
    });

    it('handles redirected autodiscovered OPML candidates differently for permanent vs temporary redirects', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const pollerMod = await import('#lib/server/poller.ts');
      const { fetchRemoteOpmlWithSource } = await import('./opml');
      const { createOpmlSubscription } = await import('./opml-subscriptions');

      const permSiteUrl = 'https://perm-cand-site.example/';
      const permCandidateUrl = 'https://perm-cand-site.example/blogroll.opml';
      const permCandidateFinalUrl =
        'https://cdn-perm-cand.example/blogroll.opml';
      const tempSiteUrl = 'https://temp-cand-site.example/';
      const tempCandidateUrl = 'https://temp-cand-site.example/blogroll.opml';
      const tempCandidateFinalUrl =
        'https://cdn-temp-cand.example/blogroll.opml';
      const feedUrl = 'https://cand-redirect-feed.example/rss.xml';
      const xml = makeSimpleOpml('Candidate Redirect Blogroll', feedUrl);
      const now = 1_785_200_000_000;

      const wakePollerSpy = vi
        .spyOn(pollerMod, 'wakePoller')
        .mockImplementation(() => {});
      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockImplementation(async (targetUrl) => {
          if (targetUrl === permSiteUrl) {
            return {
              response: new Response(
                '<html><head><link rel="blogroll" href="/blogroll.opml"></head></html>',
                { status: 200, headers: { 'Content-Type': 'text/html' } },
              ),
              finalUrl: permSiteUrl,
              permanentRedirect: false,
            };
          }
          if (targetUrl === permCandidateUrl) {
            return {
              response: new Response(xml, {
                status: 200,
                headers: { 'Content-Type': 'text/x-opml' },
              }),
              finalUrl: permCandidateFinalUrl,
              permanentRedirect: true,
              permanentRedirectUrl: permCandidateFinalUrl,
            };
          }
          if (targetUrl === tempSiteUrl) {
            return {
              response: new Response(
                '<html><head><link rel="blogroll" href="/blogroll.opml"></head></html>',
                { status: 200, headers: { 'Content-Type': 'text/html' } },
              ),
              finalUrl: tempSiteUrl,
              permanentRedirect: false,
            };
          }
          if (targetUrl === tempCandidateUrl) {
            return {
              response: new Response(xml, {
                status: 200,
                headers: { 'Content-Type': 'text/x-opml' },
              }),
              finalUrl: tempCandidateFinalUrl,
              permanentRedirect: false,
            };
          }
          throw new Error(`Unexpected fetchSafe target: ${targetUrl}`);
        });

      try {
        // Permanent redirect on autodiscovered candidate -> persist candidate finalUrl
        const permDirect = await fetchRemoteOpmlWithSource(permSiteUrl);
        expect(permDirect.discoveredFromUrl).toBe(permSiteUrl);
        expect(permDirect.resolvedUrl).toBe(permCandidateFinalUrl);
        expect(permDirect.permanentRedirect).toBe(true);
        expect(permDirect.subscriptionUrl).toBe(permCandidateFinalUrl);

        const permSub = await createOpmlSubscription({
          url: permSiteUrl,
          syncNow: true,
          now,
        });
        expect(permSub.subscription.url).toBe(permCandidateFinalUrl);

        // Temporary redirect on autodiscovered candidate -> resolvedUrl is temporary finalUrl,
        // but subscriptionUrl and stored DB row persist the discovered candidateUrl
        const tempDirect = await fetchRemoteOpmlWithSource(tempSiteUrl);
        expect(tempDirect.discoveredFromUrl).toBe(tempSiteUrl);
        expect(tempDirect.resolvedUrl).toBe(tempCandidateFinalUrl);
        expect(tempDirect.permanentRedirect).toBe(false);
        expect(tempDirect.subscriptionUrl).toBe(tempCandidateUrl);

        const tempSub = await createOpmlSubscription({
          url: tempSiteUrl,
          syncNow: true,
          now: now + 1000,
        });
        expect(tempSub.subscription.url).toBe(tempCandidateUrl);
      } finally {
        fetchSafeSpy.mockRestore();
        wakePollerSpy.mockRestore();
        db.prepare(
          'DELETE FROM opml_subscriptions WHERE url IN (?, ?, ?, ?)',
        ).run(
          permSiteUrl,
          permCandidateFinalUrl,
          tempSiteUrl,
          tempCandidateUrl,
        );
        db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);
      }
    });

    it('skips URL migration when another subscription already owns the redirect target on 200 and 304', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const pollerMod = await import('#lib/server/poller.ts');
      const { createOpmlSubscription, syncOpmlSubscription } =
        await import('./opml-subscriptions');

      const existingOwnerUrl = 'https://collision-target.example/blogroll.opml';
      const redirectingUrl = 'https://collision-source.example/blogroll.opml';
      const feedUrl = 'https://collision-feed.example/rss.xml';
      const xml = makeSimpleOpml('Collision Blogroll', feedUrl);
      const now = 1_785_300_000_000;

      const wakePollerSpy = vi
        .spyOn(pollerMod, 'wakePoller')
        .mockImplementation(() => {});
      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockResolvedValueOnce({
          response: new Response(xml, {
            status: 200,
            headers: { 'Content-Type': 'text/x-opml', ETag: '"col-v1"' },
          }),
          finalUrl: existingOwnerUrl,
          permanentRedirect: true,
          permanentRedirectUrl: existingOwnerUrl,
        })
        .mockResolvedValueOnce({
          response: new Response(null, {
            status: 304,
            headers: { ETag: '"col-v1"' },
          }),
          finalUrl: existingOwnerUrl,
          permanentRedirect: true,
          permanentRedirectUrl: existingOwnerUrl,
        });

      try {
        await createOpmlSubscription({
          url: existingOwnerUrl,
          syncNow: false,
          now,
        });

        const sourceSub = await createOpmlSubscription({
          url: redirectingUrl,
          syncNow: true,
          now: now + 1000,
        });
        expect(sourceSub.sync?.status).toBe('synced');
        expect(sourceSub.subscription.url).toBe(redirectingUrl);

        const notMod = await syncOpmlSubscription(sourceSub.subscription.id, {
          now: now + 60_000,
        });
        expect(notMod.status).toBe('not_modified');
        expect(notMod.subscription.url).toBe(redirectingUrl);
      } finally {
        fetchSafeSpy.mockRestore();
        wakePollerSpy.mockRestore();
        db.prepare('DELETE FROM opml_subscriptions WHERE url IN (?, ?)').run(
          existingOwnerUrl,
          redirectingUrl,
        );
        db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);
      }
    });

    it('redacts embedded credentials on redirected OPML URLs in both return values and storage', async () => {
      const db = getDb();
      const networkMod = await import('#lib/server/network.ts');
      const pollerMod = await import('#lib/server/poller.ts');
      const { fetchRemoteOpmlWithSource } = await import('./opml');
      const { createOpmlSubscription } = await import('./opml-subscriptions');

      const sourceUrl = 'https://cred-redirect-source.example/blogroll.opml';
      const targetWithCreds = new URL(
        'https://cred-redirect-target.example/blogroll.opml',
      );
      targetWithCreds.username = 'reader';
      targetWithCreds.password = 'secret-redirect-token';
      const redactedTargetUrl =
        'https://cred-redirect-target.example/blogroll.opml';
      const feedUrl = 'https://cred-redirect-feed.example/rss.xml';
      const xml = makeSimpleOpml('Redacted Redirect Blogroll', feedUrl);
      const now = 1_785_400_000_000;

      const wakePollerSpy = vi
        .spyOn(pollerMod, 'wakePoller')
        .mockImplementation(() => {});
      const fetchSafeSpy = vi
        .spyOn(networkMod, 'fetchSafe')
        .mockImplementation(async () => ({
          response: new Response(xml, {
            status: 200,
            headers: { 'Content-Type': 'text/x-opml' },
          }),
          finalUrl: targetWithCreds.href,
          permanentRedirect: true,
          permanentRedirectUrl: targetWithCreds.href,
        }));

      try {
        const direct = await fetchRemoteOpmlWithSource(sourceUrl);
        expect(direct.resolvedUrl).toBe(redactedTargetUrl);
        expect(direct.subscriptionUrl).toBe(redactedTargetUrl);
        expect(direct.resolvedUrl).not.toContain('secret-redirect-token');

        const created = await createOpmlSubscription({
          url: sourceUrl,
          syncNow: true,
          now,
        });
        expect(created.subscription.url).toBe(redactedTargetUrl);
        expect(created.subscription.url).not.toContain('secret-redirect-token');
      } finally {
        fetchSafeSpy.mockRestore();
        wakePollerSpy.mockRestore();
        db.prepare('DELETE FROM opml_subscriptions WHERE url IN (?, ?)').run(
          sourceUrl,
          redactedTargetUrl,
        );
        db.prepare('DELETE FROM feeds WHERE url = ?').run(feedUrl);
      }
    });

    it('round-trips fmmIgnoreEntryUpdates and Miniflux ignore_entry_updates without overwriting when omitted', () => {
      const db = getDb();
      const now = Date.now();
      const frozenUrl = 'https://frozen-opml.example/rss.xml';
      const normalUrl = 'https://normal-opml.example/rss.xml';
      const minifluxUrl = 'https://miniflux-opml.example/rss.xml';

      db.prepare(
        `INSERT INTO feeds (id, url, title, category, enabled, ignore_entry_updates, created_at, updated_at)
         VALUES ('feed-opml-frozen', ?, 'Frozen Feed', 'News', 1, 1, ?, ?)`,
      ).run(frozenUrl, now, now);
      db.prepare(
        `INSERT INTO feeds (id, url, title, category, enabled, ignore_entry_updates, created_at, updated_at)
         VALUES ('feed-opml-normal', ?, 'Normal Feed', 'News', 1, 0, ?, ?)`,
      ).run(normalUrl, now, now);

      const exported = exportOpml({
        feedIds: ['feed-opml-frozen', 'feed-opml-normal'],
      });
      expect(exported).toContain(
        'fmmIgnoreEntryUpdates="true" ignore_entry_updates="true"',
      );
      expect(exported).toContain('fmmIgnoreEntryUpdates="false"');

      const parsed = parseOpml(exported);
      const parsedFrozen = parsed.find((o) => o.xmlUrl === frozenUrl);
      const parsedNormal = parsed.find((o) => o.xmlUrl === normalUrl);
      expect(parsedFrozen?.fmmIgnoreEntryUpdates).toBe('true');
      expect(parsedFrozen?.ignoreEntryUpdates).toBe('true');
      expect(parsedNormal?.fmmIgnoreEntryUpdates).toBe('false');
      expect(parsedNormal?.ignoreEntryUpdates).toBeUndefined();

      // Delete and re-import exported OPML
      db.prepare('DELETE FROM feeds WHERE url IN (?, ?)').run(
        frozenUrl,
        normalUrl,
      );
      const reimported = importOpml(exported);
      expect(reimported.added).toBe(2);
      expect(
        db
          .prepare('SELECT ignore_entry_updates FROM feeds WHERE url = ?')
          .get(frozenUrl),
      ).toEqual({ ignore_entry_updates: 1 });
      expect(
        db
          .prepare('SELECT ignore_entry_updates FROM feeds WHERE url = ?')
          .get(normalUrl),
      ).toEqual({ ignore_entry_updates: 0 });

      // Import Miniflux-style OPML with ignore_entry_updates="true" and re-import plain outline without attribute
      const minifluxOpml = `<?xml version="1.0" encoding="UTF-8"?>
        <opml version="2.0">
          <body>
            <outline text="Miniflux Frozen" type="rss" xmlUrl="${minifluxUrl}" ignore_entry_updates="true"/>
            <outline text="Frozen Feed" type="rss" xmlUrl="${frozenUrl}"/>
          </body>
        </opml>`;
      const mfResult = importOpml(minifluxOpml);
      expect(mfResult.added).toBe(1);
      expect(
        db
          .prepare('SELECT ignore_entry_updates FROM feeds WHERE url = ?')
          .get(minifluxUrl),
      ).toEqual({ ignore_entry_updates: 1 });
      // Omitting the attribute on an existing feed preserves ignore_entry_updates = 1
      expect(
        db
          .prepare('SELECT ignore_entry_updates FROM feeds WHERE url = ?')
          .get(frozenUrl),
      ).toEqual({ ignore_entry_updates: 1 });

      // Updating via Miniflux ignore_entry_updates="false" clears the flag
      const mfClearOpml = `<?xml version="1.0" encoding="UTF-8"?>
        <opml version="2.0">
          <body>
            <outline text="Miniflux Frozen" type="rss" xmlUrl="${minifluxUrl}" ignore_entry_updates="false"/>
          </body>
        </opml>`;
      const clearResult = importOpml(mfClearOpml);
      expect(clearResult.updated).toBe(1);
      expect(
        db
          .prepare('SELECT ignore_entry_updates FROM feeds WHERE url = ?')
          .get(minifluxUrl),
      ).toEqual({ ignore_entry_updates: 0 });

      db.prepare('DELETE FROM feeds WHERE url IN (?, ?, ?)').run(
        frozenUrl,
        normalUrl,
        minifluxUrl,
      );
    });
  });
});
