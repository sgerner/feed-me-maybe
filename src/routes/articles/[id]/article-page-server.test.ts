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
import { createSavedSearch } from '#lib/server/saved-searches.ts';
import { load as loadLayout } from '../../+layout.server';

describe('/articles/[id]/+page.server load', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-article-load-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('serves stored upgraded full text right away in archive mode with zero external archive requests', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-arch-1', 'https://example.com/rss', 'Archive Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, state_version, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      'art-upgraded-archive',
      'feed-arch-1',
      'https://example.com/upgraded-story',
      'Upgraded Story',
      'Short feed summary.',
      '<p>Short feed summary.</p><p>Substantial already-upgraded full article body stored locally in SQLite so archive navigation is instantaneous.</p>',
      now,
      now,
      now,
    );

    const archiveSpy = vi.spyOn(archiveMod, 'fetchArchivedArticle');

    const loaded = (await load({
      params: { id: 'art-upgraded-archive' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-upgraded-archive?mode=archive',
      ),
    } as never)) as {
      article: { content: string };
      archiveFailed: boolean;
    };

    expect(archiveSpy).not.toHaveBeenCalled();
    expect(loaded.archiveFailed).toBe(false);
    expect(loaded.article.content).toContain(
      'Substantial already-upgraded full article body stored locally',
    );
  });

  it('fetches archive mirrors for summary-only articles, settles queued crawl jobs, and skips mirrors on revisit', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-arch-2',
      'https://example.com/rss-2',
      'Archive Feed 2',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, state_version, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      'art-summary-only',
      'feed-arch-2',
      'https://example.com/summary-story',
      'Summary Story',
      'Brief teaser from RSS feed.',
      '<p>Brief teaser from RSS feed.</p>',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('queued-crawl-arch', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-summary-only',
        feedId: 'feed-arch-2',
      }),
      now,
    );

    const archiveSpy = vi
      .spyOn(archiveMod, 'fetchArchivedArticle')
      .mockResolvedValueOnce({
        archiveUrl:
          'https://archive.is/newest/https://example.com/summary-story',
        title: 'Summary Story',
        content:
          '<p>Complete archived article body retrieved from mirror with full paragraphs and details exceeding the feed summary.</p>',
        imageUrl: 'https://example.com/archive-hero.jpg',
      });

    const firstVisit = (await load({
      params: { id: 'art-summary-only' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-summary-only?mode=archive'),
    } as never)) as {
      article: { content: string; image_url: string; archive_url?: string };
      archiveFailed: boolean;
    };

    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(firstVisit.archiveFailed).toBe(false);
    expect(firstVisit.article.content).toContain(
      'Complete archived article body retrieved from mirror',
    );
    expect(firstVisit.article.image_url).toBe(
      'https://example.com/archive-hero.jpg',
    );
    expect(
      db
        .prepare("SELECT status FROM jobs WHERE id = 'queued-crawl-arch'")
        .get(),
    ).toEqual({ status: 'completed' });

    archiveSpy.mockClear();

    const secondVisit = (await load({
      params: { id: 'art-summary-only' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-summary-only?mode=archive'),
    } as never)) as {
      article: { content: string };
      archiveFailed: boolean;
    };

    expect(archiveSpy).not.toHaveBeenCalled();
    expect(secondVisit.archiveFailed).toBe(false);
    expect(secondVisit.article.content).toContain(
      'Complete archived article body retrieved from mirror',
    );
  });

  it('still queries archive mirrors when stored content is garbage error text', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-arch-3',
      'https://example.com/rss-3',
      'Archive Feed 3',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, state_version, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      'art-garbage-stored',
      'feed-arch-3',
      'https://example.com/garbage-story',
      'Garbage Story',
      'Short summary',
      '<p>Target URL returned error 404: Page not found on this server</p>',
      now,
      now,
      now,
    );

    const archiveSpy = vi
      .spyOn(archiveMod, 'fetchArchivedArticle')
      .mockResolvedValueOnce({
        archiveUrl:
          'https://web.archive.org/web/2026/https://example.com/garbage-story',
        title: 'Garbage Story',
        content:
          '<p>Recovered valid archived body from Wayback Machine with complete narrative paragraphs.</p>',
      });

    const loaded = (await load({
      params: { id: 'art-garbage-stored' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-garbage-stored?mode=archive'),
    } as never)) as {
      article: { content: string };
      archiveFailed: boolean;
    };

    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(loaded.archiveFailed).toBe(false);
    expect(loaded.article.content).toContain('Recovered valid archived body');
  });

  it('fetches trimmed external_url in archive mode, normalizes snapshot and original anchors, and preserves hide_on_open state', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, css_selector, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'feed-arch-linkpost',
      'https://news.ycombinator.com/rss',
      'HN Linkpost Feed',
      'article.post-body',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, external_url, title, summary, content, state_version, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      'art-linkpost-archive',
      'feed-arch-linkpost',
      'https://news.ycombinator.com/item?id=99999',
      '  https://publisher.example/deep-dive  ',
      'Linkpost Deep Dive',
      'Comments',
      '<p><a href="https://news.ycombinator.com/item?id=99999">Comments</a></p>',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, summary, processed_at, created_at)
       VALUES ('ai-meta-arch-1', 'art-linkpost-archive', 'ready', 'Existing concise AI summary.', ?, ?)`,
    ).run(now, now);

    const archiveSpy = vi
      .spyOn(archiveMod, 'fetchArchivedArticle')
      .mockResolvedValueOnce({
        archiveUrl: 'https://archive.ph/snap99',
        title: 'Linkpost Deep Dive',
        content:
          '<p>Archived linkpost body with a <a href="https://archive.ph/snap99#fn1">mirror footnote</a> and <a href="https://publisher.example/deep-dive#fnref1">original backlink</a>.</p><ol><li id="fn1">Footnote detail text exceeding short summary threshold for full text upgrade.</li></ol>',
      });

    const loaded = (await load({
      params: { id: 'art-linkpost-archive' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-linkpost-archive?mode=archive',
      ),
    } as never)) as {
      article: {
        content: string;
        archive_url?: string;
        read: number | boolean;
        hidden: number | boolean;
        ai_summary?: string | null;
      };
      archiveFailed: boolean;
    };

    expect(archiveSpy).toHaveBeenCalledWith(
      'https://publisher.example/deep-dive',
      'Linkpost Deep Dive',
      undefined,
      'article.post-body',
    );
    expect(loaded.archiveFailed).toBe(false);
    expect(loaded.article.archive_url).toBe('https://archive.ph/snap99');
    expect(Boolean(loaded.article.read)).toBe(true);
    expect(Boolean(loaded.article.hidden)).toBe(true);
    expect(loaded.article.ai_summary).toBe('Existing concise AI summary.');
    expect(loaded.article.content).toContain('href="#user-content-fn1"');
    expect(loaded.article.content).toContain('href="#user-content-fnref1"');
    expect(loaded.article.content).toContain('id="user-content-fn1"');
  });

  it('maps tab open_mode to app effectiveMode for automatic extraction and skips neighbor SQL on queued=1 data requests', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const archiveMod = await import('#lib/server/archive.ts');
    const neighborsMod = await import('#lib/server/reader-neighbors.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, open_mode, created_at, updated_at)
       VALUES ('feed-tab-mode', 'https://example.com/tab-rss', 'Tab Mode Feed', 1, 1, 'tab', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, state_version, fetched_at, created_at, updated_at)
       VALUES ('art-tab-open', 'feed-tab-mode', 'https://example.com/tab-story', 'Tab Mode Story', 'Short teaser.', '<p>Short teaser.</p>', 0, ?, ?, ?)`,
    ).run(now, now, now);

    const publisherSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValueOnce({
        title: 'Tab Mode Story',
        content:
          '<p>Extracted full article body when navigating in-app to an item from a tab-configured feed.</p>',
        imageUrl: undefined,
      });
    const neighborSpy = vi.spyOn(neighborsMod, 'resolveStreamNeighbors');

    const loaded = (await load({
      params: { id: 'art-tab-open' },
      locals: { sessionId: 'sess-1' },
      isDataRequest: true,
      url: new URL(
        'http://localhost/articles/art-tab-open?from=%2Finbox&queued=1',
      ),
    } as never)) as {
      article: { content: string };
      effectiveMode: string;
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };

    expect(loaded.effectiveMode).toBe('app');
    expect(publisherSpy).toHaveBeenCalledTimes(1);
    expect(loaded.article.content).toContain(
      'Extracted full article body when navigating in-app',
    );
    expect(neighborSpy).not.toHaveBeenCalled();
    expect(loaded.neighbors).toEqual({ previous: null, next: null });
    expect(loaded.returnPath).toBe('/inbox');
  });

  it('forwards feed css_selector to fetchArchivedArticle and still fetches mirrors when >500-char content has summary provenance, then skips mirrors on revisit', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();
    const longSummary =
      'This RSS feed entry includes a lengthy multi-sentence teaser paragraph exceeding five hundred characters while still representing only a summary stub rather than the full publisher article body. '.repeat(
        4,
      );

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, css_selector, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'feed-arch-css',
      'https://example.com/rss-css',
      'Archive CSS Feed',
      '.entry-body',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, state_version, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      'art-long-summary-arch',
      'feed-arch-css',
      'https://example.com/long-summary-story',
      'Long Summary Story',
      longSummary,
      `<p>${longSummary}</p>`,
      now,
      now,
      now,
    );

    const archiveSpy = vi
      .spyOn(archiveMod, 'fetchArchivedArticle')
      .mockResolvedValueOnce({
        archiveUrl:
          'https://archive.is/newest/https://example.com/long-summary-story',
        title: 'Long Summary Story',
        content: `<p>${longSummary}</p><p>${'Complete archived article continuation with deep technical analysis. '.repeat(10)}</p>`,
      });

    const firstVisit = (await load({
      params: { id: 'art-long-summary-arch' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-long-summary-arch?mode=archive',
      ),
    } as never)) as {
      article: { content: string };
      archiveFailed: boolean;
    };

    expect(archiveSpy).toHaveBeenCalledWith(
      'https://example.com/long-summary-story',
      'Long Summary Story',
      undefined,
      '.entry-body',
    );
    expect(firstVisit.archiveFailed).toBe(false);
    expect(firstVisit.article.content).toContain(
      'Complete archived article continuation',
    );

    archiveSpy.mockClear();
    const revisit = (await load({
      params: { id: 'art-long-summary-arch' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-long-summary-arch?mode=archive',
      ),
    } as never)) as {
      article: { content: string };
      archiveFailed: boolean;
    };
    expect(archiveSpy).not.toHaveBeenCalled();
    expect(revisit.archiveFailed).toBe(false);
  });

  it('settles crawl provenance on unchanged archive body so subsequent archive visits skip mirror lookups while unchanged app_open stubs still query mirrors', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();
    const teaser =
      'Short publisher note whose archived snapshot matches the RSS paragraph verbatim.';

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-arch-same',
      'https://example.com/rss-same',
      'Archive Same Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, state_version, fetched_at, created_at, updated_at)
       VALUES
         ('art-arch-same', 'feed-arch-same', 'https://example.com/same-story', 'Same Story', ?, ?, 0, ?, ?, ?),
         ('art-app-failed', 'feed-arch-same', 'https://example.com/paywall-story', 'Paywall Story', ?, ?, 0, ?, ?, ?)`,
    ).run(
      teaser,
      `<p>${teaser}</p>`,
      now,
      now,
      now,
      teaser,
      `<p>${teaser}</p>`,
      now,
      now,
      now,
    );

    const archiveSpy = vi
      .spyOn(archiveMod, 'fetchArchivedArticle')
      .mockResolvedValueOnce({
        archiveUrl: 'https://archive.is/newest/https://example.com/same-story',
        title: 'Same Story',
        content: `<p>${teaser}</p>`,
      });

    const first = (await load({
      params: { id: 'art-arch-same' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-arch-same?mode=archive'),
    } as never)) as { archiveFailed: boolean; effectiveMode: string };

    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(first.archiveFailed).toBe(false);
    expect(first.effectiveMode).toBe('archive');

    archiveSpy.mockClear();
    const second = (await load({
      params: { id: 'art-arch-same' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-arch-same?mode=archive'),
    } as never)) as { archiveFailed: boolean };

    expect(archiveSpy).not.toHaveBeenCalled();
    expect(second.archiveFailed).toBe(false);

    // An unchanged/failed publisher crawl in mode=app must still allow mode=archive to query mirrors
    vi.spyOn(archiveMod, 'fetchPublisherArticle').mockResolvedValueOnce(null);
    await load({
      params: { id: 'art-app-failed' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-app-failed?mode=app'),
    } as never);

    archiveSpy.mockResolvedValueOnce({
      archiveUrl: 'https://archive.is/newest/https://example.com/paywall-story',
      title: 'Paywall Story',
      content:
        '<p>Full archived article recovered after direct publisher extraction failed on paywall.</p>',
    });
    const recoveredArchive = (await load({
      params: { id: 'art-app-failed' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-app-failed?mode=archive'),
    } as never)) as { article: { content: string }; archiveFailed: boolean };

    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(recoveredArchive.archiveFailed).toBe(false);
    expect(recoveredArchive.article.content).toContain(
      'Full archived article recovered after direct publisher extraction failed',
    );
  });

  it('propagates feed and global open_mode via effectiveMode when ?mode= is omitted, enriches unanalyzed hide_on_open iframe opens, and respects publisher Retry-After backoff', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    process.env.APP_SECRET = 'ci-only-test-key-not-for-production';
    const { encrypted, nonce } = encrypt(
      JSON.stringify({ apiKey: 'sk-test-key' }),
    );
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', 'true', ?), ('hide_on_open', 'true', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
       VALUES ('cfg-arch-srv', 'openai', 'gpt-4o-mini', ?, ?, 1, ?, ?)`,
    ).run(encrypted, nonce, now, now);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, open_mode, created_at, updated_at)
       VALUES
         ('feed-default-arch', 'https://example.com/def-arch', 'Default Archive', 1, 'archive', ?, ?),
         ('feed-default-iframe', 'https://example.com/def-iframe', 'Default Iframe', 1, 'iframe', ?, ?),
         ('feed-backoff', 'https://example.com/backoff-rss', 'Backoff Feed', 1, 'app', ?, ?)`,
    ).run(now, now, now, now, now, now);

    const storedProse =
      'Complete archived full text stored locally on a feed configured with open_mode = archive. '.repeat(
        4,
      );
    const iframeBodyProse =
      'Substantial RSS body text exceeding enrichment threshold when opened in iframe mode with hide_on_open enabled.';

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, state_version, fetched_at, created_at, updated_at)
       VALUES
         ('art-def-arch', 'feed-default-arch', 'https://example.com/def-arch-1', 'Default Archive Story', 'Short summary.', ?, 0, ?, ?, ?),
         ('art-def-iframe', 'feed-default-iframe', 'https://example.com/def-iframe-1', 'Default Iframe Story', ?, ?, 0, ?, ?, ?),
         ('art-backoff', 'feed-backoff', 'https://example.com/backoff-1', 'Backoff Story', 'Teaser only.', '<p>Teaser only.</p>', 0, ?, ?, ?)`,
    ).run(
      `<p>${storedProse}</p>`,
      now,
      now,
      now,
      iframeBodyProse,
      `<p>${iframeBodyProse}</p>`,
      now,
      now,
      now,
      now,
      now,
      now,
    );

    const retryDeadline = now + 120_000;
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, scheduled_at, attempts, max_attempts, created_at)
       VALUES ('job-backoff-1', 'article_crawl', 'queued', ?, ?, ?, 1, 2, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-backoff', feedId: 'feed-backoff' }),
      JSON.stringify({ retryAt: retryDeadline }),
      retryDeadline,
      now,
    );

    const archiveSpy = vi.spyOn(archiveMod, 'fetchArchivedArticle');
    const publisherSpy = vi.spyOn(archiveMod, 'fetchPublisherArticle');

    // 1. Feed open_mode = 'archive' triggers stored archive fast path with no ?mode= query param
    const archLoaded = (await load({
      params: { id: 'art-def-arch' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-def-arch'),
    } as never)) as { effectiveMode: string; archiveFailed: boolean };
    expect(archLoaded.effectiveMode).toBe('archive');
    expect(archLoaded.archiveFailed).toBe(false);
    expect(archiveSpy).not.toHaveBeenCalled();

    // 2. Unanalyzed hide_on_open article opened in default iframe mode queues interactive ai_process
    const iframeLoaded = (await load({
      params: { id: 'art-def-iframe' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-def-iframe'),
    } as never)) as { effectiveMode: string };
    expect(iframeLoaded.effectiveMode).toBe('iframe');
    expect(
      db
        .prepare(
          "SELECT status, json_extract(payload, '$.interactive') AS interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-def-iframe'",
        )
        .get(),
    ).toEqual({ status: 'queued', interactive: 1 });

    // 3. Active publisher Retry-After backoff skips live fetchPublisherArticle and promotes crawl job to interactive without shortening scheduled_at
    const backoffLoaded = (await load({
      params: { id: 'art-backoff' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-backoff?mode=app'),
    } as never)) as { effectiveMode: string };
    expect(backoffLoaded.effectiveMode).toBe('app');
    expect(publisherSpy).not.toHaveBeenCalled();
    expect(
      db
        .prepare(
          "SELECT status, scheduled_at, json_extract(payload, '$.interactive') AS interactive FROM jobs WHERE id = 'job-backoff-1'",
        )
        .get(),
    ).toEqual({
      status: 'queued',
      scheduled_at: retryDeadline,
      interactive: 1,
    });
  });

  it('signals markedReadOnOpen when opening an unread article transitions it to read and updates layout unread counts', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-1',
      'https://example.com/rss.xml',
      'Systems Journal',
      'Infra',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, summary, content,
        published_at, fetched_at, created_at, updated_at, read, saved, hidden, rejected, thumbs_down
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0)`,
    ).run(
      'art-open-1',
      'feed-1',
      'guid-open-1',
      'https://example.com/open-1',
      'Consensus Protocol Deep Dive',
      'Summary',
      '<p>Full content</p>',
      now,
      now,
      now,
      now,
    );

    createSavedSearch({
      name: 'Infra Unread',
      query: 'category:Infra is:unread',
      sort: 'recent',
      pinned: true,
    });

    const beforeLayout = (await loadLayout({
      locals: { sessionId: 'sess-1' },
      depends: () => undefined,
    } as unknown as Parameters<typeof loadLayout>[0])) as {
      feeds: Array<{ id: string; unread_count: number }>;
      pinnedSearches: Array<{ name: string; unreadCount: number }>;
    };
    expect(beforeLayout.feeds[0]?.unread_count).toBe(1);
    expect(beforeLayout.pinnedSearches[0]?.unreadCount).toBe(1);

    const firstOpen = (await load({
      params: { id: 'art-open-1' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-open-1'),
    } as unknown as Parameters<typeof load>[0])) as {
      article: Record<string, unknown>;
      markedReadOnOpen: boolean;
    };

    expect(firstOpen.markedReadOnOpen).toBe(true);
    expect(firstOpen.article.read).toBe(1);
    expect(firstOpen.article.feed_category).toBe('Infra');

    const afterLayout = (await loadLayout({
      locals: { sessionId: 'sess-1' },
      depends: () => undefined,
    } as unknown as Parameters<typeof loadLayout>[0])) as {
      feeds: Array<{ id: string; unread_count: number }>;
      pinnedSearches: Array<{ name: string; unreadCount: number }>;
    };
    expect(afterLayout.feeds[0]?.unread_count).toBe(0);
    expect(afterLayout.pinnedSearches[0]?.unreadCount).toBe(0);

    const secondOpen = (await load({
      params: { id: 'art-open-1' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-open-1'),
    } as unknown as Parameters<typeof load>[0])) as {
      markedReadOnOpen: boolean;
    };
    expect(secondOpen.markedReadOnOpen).toBe(false);
  });
});
