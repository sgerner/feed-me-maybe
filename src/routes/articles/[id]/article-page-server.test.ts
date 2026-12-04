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
