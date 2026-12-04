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
    testDb = createTestDb('feed-me-maybe-article-archive-load-');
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

  it('forwards feed css_selector to fetchArchivedArticle and still fetches mirrors when >500-char content has summary provenance', async () => {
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

  it('prefers trimmed external_url for link-post archive upgrades, normalizes mirror and publisher footnote anchors, and preserves hide_on_open ready scores', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('hide_on_open', 'true', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-linkpost-arch',
      'https://aggregator.example/rss',
      'Aggregator Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, external_url, title, summary, content,
         heuristic_score, jev_score, combined_score, state_version,
         fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 68, 0.91, 89, 0, ?, ?, ?)`,
    ).run(
      'art-linkpost-archive',
      'feed-linkpost-arch',
      'https://aggregator.example/items/99',
      '  https://publisher.example/deep-dive  ',
      'Linkpost Deep Dive',
      'Aggregator commentary teaser.',
      '<p>Aggregator commentary teaser.</p>',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (
         id, article_id, summary, topics, ai_relevance_score, novelty_score,
         quality_score, analysis_status, processed_at, created_at
       ) VALUES ('meta-linkpost-arch', 'art-linkpost-archive', 'Preserved linkpost AI summary.', '["systems"]', 0.9, 0.85, 0.88, 'ready', ?, ?)`,
    ).run(now - 1_000, now - 1_000);

    const archiveSpy = vi
      .spyOn(archiveMod, 'fetchArchivedArticle')
      .mockResolvedValueOnce({
        archiveUrl: 'https://archive.ph/snap99',
        title: 'Linkpost Deep Dive',
        content:
          '<article><p>Archived publisher investigation with citation<sup id="fnref1"><a href="https://archive.ph/snap99#fn1">1</a></sup> and detailed benchmark methodology across storage engines.</p><ol><li id="fn1">Primary benchmark dataset <a href="https://publisher.example/deep-dive#fnref1">↩</a></li></ol></article>',
      });

    const loaded = (await load({
      params: { id: 'art-linkpost-archive' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-linkpost-archive?mode=archive',
      ),
    } as never)) as {
      archiveFailed: boolean;
      article: {
        content: string;
        read: number;
        hidden: number;
        ai_summary: string | null;
        jev_score: number | null;
        combined_score: number | null;
      };
    };

    expect(archiveSpy).toHaveBeenCalledWith(
      'https://publisher.example/deep-dive',
      'Linkpost Deep Dive',
      undefined,
    );
    expect(loaded.archiveFailed).toBe(false);
    expect(loaded.article.read).toBe(1);
    expect(loaded.article.hidden).toBe(1);
    expect(loaded.article.ai_summary).toBe('Preserved linkpost AI summary.');
    expect(loaded.article.jev_score).toBe(0.91);
    expect(loaded.article.combined_score).toBeGreaterThanOrEqual(80);
    expect(loaded.article.content).toContain('id="user-content-fnref1"');
    expect(loaded.article.content).toContain('href="#user-content-fn1"');
    expect(loaded.article.content).toContain('id="user-content-fn1"');
    expect(loaded.article.content).toContain('href="#user-content-fnref1"');
    expect(loaded.article.content).not.toContain('target="_blank"');
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM jobs WHERE type IN ('ai_process', 'jev_process')",
        )
        .get(),
    ).toEqual({ count: 0 });
  });

  it('records retryable Retry-After publisher failures with cooldown in app mode and defers synchronous extraction during cooldown', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();
    const retryAt = now + 120_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, open_mode, created_at, updated_at)
       VALUES ('feed-cooldown', 'https://example.com/cooldown-rss', 'Cooldown Feed', 1, 1, 'app', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, state_version, fetched_at, created_at, updated_at)
       VALUES ('art-cooldown', 'feed-cooldown', 'https://example.com/rate-limited', 'Rate Limited Story', 'Short teaser.', '<p>Short teaser.</p>', 0, ?, ?, ?)`,
    ).run(now, now, now);

    const rateLimitError = new ProviderHttpError(
      'Publisher rate limited',
      429,
      retryAt,
    );
    const publisherSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockRejectedValueOnce(rateLimitError);

    const firstLoad = (await load({
      params: { id: 'art-cooldown' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-cooldown?mode=app'),
    } as never)) as { crawlStatus: string };

    expect(publisherSpy).toHaveBeenCalledTimes(1);
    expect(firstLoad.crawlStatus).toBe('failed');
    const settledCrawl = db
      .prepare(
        `SELECT status, payload, result
         FROM jobs
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.articleId') = 'art-cooldown'`,
      )
      .get() as {
      status: string;
      payload: string;
      result: string;
    };
    expect(settledCrawl.status).toBe('failed');
    expect(JSON.parse(settledCrawl.payload)).toMatchObject({
      articleId: 'art-cooldown',
    });
    const settledResult = JSON.parse(settledCrawl.result) as {
      retryable?: boolean;
      permanent?: boolean;
      retryAt?: number;
      cooldownUntil?: number;
    };
    expect(settledResult).toMatchObject({
      retryable: true,
      permanent: false,
      retryAt: Math.round(retryAt),
    });
    expect(settledResult.cooldownUntil).toBeGreaterThanOrEqual(
      Math.round(retryAt),
    );

    // Reopening before Retry-After elapses respects the active cooldown without hammering publisher
    publisherSpy.mockClear();
    const secondLoad = (await load({
      params: { id: 'art-cooldown' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-cooldown?mode=app'),
    } as never)) as { crawlStatus: string };
    expect(secondLoad.crawlStatus).toBe('failed');
    expect(publisherSpy).not.toHaveBeenCalled();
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
