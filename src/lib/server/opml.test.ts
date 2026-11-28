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

  it('imports Basic Auth xmlUrl credentials and FreshRSS user-agent/cookie attributes encrypted, while exporting only fmmUserAgent and omitting all secrets', async () => {
    const { revealFeedSecret } = await import('./feed-auth');
    const db = getDb();

    const freshRssOpml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0" xmlns:frss="https://freshrss.org/opml">
  <body>
    <outline
      text="Private Members Feed"
      type="rss"
      xmlUrl="https://member%40site.test:s3cr3t%3Apass@private-opml.example/feed.xml"
      frss:CURLOPT_USERAGENT="FreshRSS-Compat/1.2"
      frss:CURLOPT_COOKIE="sid=cookie-secret-123; paid=1"
    />
    <outline
      text="Private SSRF Attempt"
      type="rss"
      xmlUrl="http://admin:leak-me-not@127.0.0.1/internal.xml"
    />
  </body>
</opml>`;

    const importRes = importOpml(freshRssOpml);
    expect(importRes.imported).toBe(1);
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
});
