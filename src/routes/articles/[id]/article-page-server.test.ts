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

  it('serves stored verified archive text right away in archive mode with zero external archive requests', async () => {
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
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, created_at, completed_at)
       VALUES ('verified-arch-job-1', 'article_crawl', 'completed', ?, ?, 1, 1, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-upgraded-archive',
        feedId: 'feed-arch-1',
      }),
      JSON.stringify({
        upgraded: true,
        source: 'archive',
        archiveUrl:
          'https://archive.is/newest/https://example.com/upgraded-story',
      }),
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
      article: { content: string; archive_url?: string };
      archiveFailed: boolean;
    };

    expect(archiveSpy).not.toHaveBeenCalled();
    expect(loaded.archiveFailed).toBe(false);
    expect(loaded.article.archive_url).toBe(
      'https://archive.is/newest/https://example.com/upgraded-story',
    );
    expect(loaded.article.content).toContain(
      'Substantial already-upgraded full article body stored locally',
    );
  });

  it('fetches archive mirrors for summary-only articles into isolated archive columns, leaves queued crawl jobs untouched, and skips mirrors on revisit', async () => {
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
      article: {
        content: string;
        archive_content?: string | null;
        image_url: string;
        archive_url?: string;
      };
      archiveFailed: boolean;
    };

    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(firstVisit.archiveFailed).toBe(false);
    expect(firstVisit.article.archive_content).toContain(
      'Complete archived article body retrieved from mirror',
    );
    expect(firstVisit.article.content).toBe(
      '<p>Brief teaser from RSS feed.</p>',
    );
    expect(firstVisit.article.image_url).toBe(
      'https://example.com/archive-hero.jpg',
    );
    expect(
      db
        .prepare("SELECT status FROM jobs WHERE id = 'queued-crawl-arch'")
        .get(),
    ).toEqual({
      status: 'queued',
    });

    archiveSpy.mockClear();

    const secondVisit = (await load({
      params: { id: 'art-summary-only' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-summary-only?mode=archive'),
    } as never)) as {
      article: {
        content: string;
        archive_content?: string | null;
        archive_url?: string;
      };
      archiveFailed: boolean;
    };

    expect(archiveSpy).not.toHaveBeenCalled();
    expect(secondVisit.archiveFailed).toBe(false);
    expect(secondVisit.article.archive_url).toBe(
      'https://archive.is/newest/https://example.com/summary-story',
    );
    expect(secondVisit.article.archive_content).toContain(
      'Complete archived article body retrieved from mirror',
    );
    expect(secondVisit.article.content).toBe(
      '<p>Brief teaser from RSS feed.</p>',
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
      article: { content: string; archive_content?: string | null };
      archiveFailed: boolean;
    };

    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(loaded.archiveFailed).toBe(false);
    expect(loaded.article.archive_content).toContain(
      'Recovered valid archived body',
    );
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
        archive_content?: string | null;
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
    expect(loaded.article.archive_content).toContain(
      'href="#user-content-fn1"',
    );
    expect(loaded.article.archive_content).toContain(
      'href="#user-content-fnref1"',
    );
    expect(loaded.article.archive_content).toContain('id="user-content-fn1"');
    expect(loaded.article.content).toBe(
      '<p><a href="https://news.ycombinator.com/item?id=99999">Comments</a></p>',
    );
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
    expect(loaded.returnPath).toBe('/');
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

  it('blocks outbound publisher, archive, and proxy requests when feed credentials are unreadable and re-extracts on reopen once credentials decrypt', async () => {
    const originalSecret = process.env.APP_SECRET;
    const originalProxy = process.env.PROXY_BASE_URL;
    const secretA = 'reader-secret-alpha-at-least-thirty-two-bytes-long!';
    const secretB = 'reader-secret-bravo-at-least-thirty-two-bytes-long!';
    process.env.APP_SECRET = secretA;
    process.env.PROXY_BASE_URL = 'https://proxy.reader.test';

    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { protectFeedSecret, buildBasicAuthorizationHeader } =
      await import('#lib/server/feed-auth.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { POST: contentPost } =
      await import('../../api/articles/[id]/content/+server');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    const publisherSpy = vi.spyOn(archiveMod, 'fetchPublisherArticle');
    const archiveSpy = vi.spyOn(archiveMod, 'fetchArchivedArticle');

    try {
      const encPw = protectFeedSecret('reader-pw');
      const encCookie = protectFeedSecret('reader_sid=secret-token');

      db.prepare(
        `INSERT INTO feeds (
          id, url, title, enabled, use_proxy, fetch_full_text,
          auth_username, auth_password, cookie_header, created_at, updated_at
        ) VALUES ('feed-reader-priv', 'https://subscribers.example/rss.xml', 'Subscribers Only', 1, 1, 1, 'sub', ?, ?, ?, ?)`,
      ).run(encPw, encCookie, now, now);

      // Article 1: unread stub with queued background crawl
      // Article 2: previously settled crawl that ran without valid credentials (e.g. unauthenticated teaser >= 80 chars)
      const lockedTeaser =
        '<p>This article is for paying subscribers only. Sign in to continue reading the full investigative report.</p>';
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, guid, url, title, summary, content, body_origin, read, saved, state_version, fetched_at, created_at, updated_at
        ) VALUES
          ('art-priv-stub', 'feed-reader-priv', 'g-priv-1', 'https://subscribers.example/posts/1', 'Private Stub', 'Short RSS summary.', '<p>Short RSS summary.</p>', 'summary', 0, 0, 0, ?, ?, ?),
          ('art-priv-prior-unauth', 'feed-reader-priv', 'g-priv-2', 'https://subscribers.example/posts/2', 'Locked Teaser Story', 'Short RSS summary.', ?, 'crawled', 1, 0, 0, ?, ?, ?)`,
      ).run(now, now, now, lockedTeaser, now, now, now);

      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
         VALUES ('job-priv-bg', 'article_crawl', 'queued', ?, 0, 3, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'art-priv-stub',
          feedId: 'feed-reader-priv',
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
        }),
        now,
      );

      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, completed_at, created_at)
         VALUES ('job-prior-unauth', 'article_crawl', 'completed', ?, 1, 2, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'art-priv-prior-unauth',
          feedId: 'feed-reader-priv',
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
        }),
        now - 500,
        now - 1000,
      );

      // Switch to mismatched APP_SECRET
      process.env.APP_SECRET = secretB;

      // 1. Background crawl job settles as retryable failure with zero publisher/proxy requests and preserves article body
      await runDueJobs({ now: now + 10, maxJobs: 5 });
      expect(publisherSpy).not.toHaveBeenCalled();
      const failedBgJob = db
        .prepare(
          "SELECT status, result, error_message FROM jobs WHERE id = 'job-priv-bg'",
        )
        .get() as { status: string; result: string; error_message: string };
      expect(failedBgJob.status).toBe('failed');
      expect(JSON.parse(failedBgJob.result)).toMatchObject({ retryable: true });
      expect(
        db
          .prepare('SELECT content FROM articles WHERE id = ?')
          .pluck()
          .get('art-priv-stub'),
      ).toBe('<p>Short RSS summary.</p>');

      // 2. Opening /articles/[id] in app mode and archive mode sends zero outbound requests and strips secret columns
      const appBlocked = (await load({
        params: { id: 'art-priv-stub' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-priv-stub?mode=app'),
      } as never)) as {
        article: Record<string, unknown>;
        crawlStatus: string;
      };
      expect(appBlocked.crawlStatus).toBe('failed');
      expect(appBlocked.article.content).toBe('<p>Short RSS summary.</p>');
      expect('feed_auth_password' in appBlocked.article).toBe(false);
      expect('feed_cookie_header' in appBlocked.article).toBe(false);
      expect(publisherSpy).not.toHaveBeenCalled();

      const archiveBlocked = (await load({
        params: { id: 'art-priv-stub' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-priv-stub?mode=archive'),
      } as never)) as {
        archiveFailed: boolean;
      };
      expect(archiveBlocked.archiveFailed).toBe(true);
      expect(archiveSpy).not.toHaveBeenCalled();

      // 3. POST /api/articles/[id]/content returns 502 retryable failure with zero outbound requests
      const contentBlockedRes = await contentPost({
        locals: { sessionId: 'sess-1' },
        params: { id: 'art-priv-stub' },
        request: new Request(
          'http://localhost/api/articles/art-priv-stub/content',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ force: true }),
          },
        ),
      } as never);
      expect(contentBlockedRes.status).toBe(502);
      expect(publisherSpy).not.toHaveBeenCalled();
      expect(
        db
          .prepare('SELECT content FROM articles WHERE id = ?')
          .pluck()
          .get('art-priv-stub'),
      ).toBe('<p>Short RSS summary.</p>');

      // 4. Restore matching APP_SECRET: reopening art-priv-prior-unauth triggers fresh authenticated extraction over the unauthenticated teaser!
      process.env.APP_SECRET = secretA;
      publisherSpy.mockResolvedValueOnce({
        title: 'Locked Teaser Story',
        content:
          '<p>Complete subscriber-only investigative report body with full paragraphs and verified authenticated access.</p>',
        imageUrl: undefined,
      });

      const reopened = (await load({
        params: { id: 'art-priv-prior-unauth' },
        locals: { sessionId: 'sess-1' },
        url: new URL(
          'http://localhost/articles/art-priv-prior-unauth?mode=app',
        ),
      } as never)) as {
        article: { content: string };
        crawlStatus: string;
      };
      expect(reopened.crawlStatus).toBe('idle');
      expect(reopened.article.content).toContain(
        'Complete subscriber-only investigative report body',
      );
      expect(publisherSpy).toHaveBeenCalledTimes(1);
      expect(publisherSpy).toHaveBeenCalledWith(
        'https://subscribers.example/posts/2',
        undefined,
        undefined,
        expect.objectContaining({
          authorization: buildBasicAuthorizationHeader('sub', 'reader-pw'),
          cookie: 'reader_sid=secret-token',
          feedOrigin: 'https://subscribers.example',
        }),
      );

      // Reopening a second time with matching authFingerprint does NOT re-fetch
      publisherSpy.mockClear();
      const secondReopen = (await load({
        params: { id: 'art-priv-prior-unauth' },
        locals: { sessionId: 'sess-1' },
        url: new URL(
          'http://localhost/articles/art-priv-prior-unauth?mode=app',
        ),
      } as never)) as { crawlStatus: string };
      expect(secondReopen.crawlStatus).toBe('idle');
      expect(publisherSpy).not.toHaveBeenCalled();
    } finally {
      publisherSpy.mockRestore();
      archiveSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
      if (originalProxy === undefined) delete process.env.PROXY_BASE_URL;
      else process.env.PROXY_BASE_URL = originalProxy;
    }
  });

  it('recovers archived text for paywalled full or crawled teasers, persists and restores archive_url on revisit, and stays skipped after 30-day job pruning', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-arch-paywall',
      'https://journal.example.com/rss.xml',
      'Journal Feed',
      now,
      now,
    );

    // Article A: crawled subscriber-gate teaser settled by an earlier app_open crawl (even with bloated gate text)
    const bloatedPaywallTeaser =
      '<p>Lead paragraph introducing the benchmark results.</p>' +
      '<p>This article is for paying subscribers only. Sign in to continue reading the full investigative report, annual membership plans, and subscriber archive access right now.</p>' +
      '<p>Already a subscriber? Sign in with your institutional account to unlock all charts and appendices immediately.</p>';

    // Article B: feed-origin "full" teaser truncated with trailing ellipsis
    const ellipsisFullTeaser =
      '<p>First paragraph of the analysis covering distributed storage durability.</p>' +
      '<p>Second paragraph introducing erasure coding trade-offs across failure domains…</p>';

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, body_origin, state_version, fetched_at, created_at, updated_at
      ) VALUES
        ('art-crawled-paywall', 'feed-arch-paywall', 'https://journal.example.com/posts/paywalled', 'Paywalled Investigation', 'Short summary.', ?, 'crawled', 0, ?, ?, ?),
        ('art-full-ellipsis', 'feed-arch-paywall', 'https://journal.example.com/posts/ellipsis', 'Ellipsis Teaser', 'Short summary.', ?, 'full', 0, ?, ?, ?)`,
    ).run(
      bloatedPaywallTeaser,
      now,
      now,
      now,
      ellipsisFullTeaser,
      now,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES ('job-app-paywall', 'article_crawl', 'completed', ?, ?, 1, 2, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-crawled-paywall',
        feedId: 'feed-arch-paywall',
      }),
      JSON.stringify({
        upgraded: true,
        status: 'upgraded',
        source: 'app_open',
      }),
      now - 500,
      now - 1000,
    );

    const archiveSpy = vi
      .spyOn(archiveMod, 'fetchArchivedArticle')
      .mockResolvedValueOnce({
        archiveUrl: 'https://archive.ph/paywall-snap-1',
        title: 'Paywalled Investigation',
        content:
          '<p>Lead paragraph introducing the benchmark results.</p><p>Recovered full archived prose with complete methodology and latency percentiles <a href="https://archive.ph/paywall-snap-1#fn1">[1]</a>.</p><ol><li id="fn1">Verified hardware testbed notes.</li></ol>',
      })
      .mockResolvedValueOnce({
        archiveUrl: 'https://archive.is/ellipsis-snap-2',
        title: 'Ellipsis Teaser',
        content:
          '<p>First paragraph of the analysis covering distributed storage durability.</p><p>Second paragraph completing erasure coding trade-offs across availability zones with concrete recovery throughput numbers.</p>',
      });

    // 1. Opening crawled paywalled teaser in ?mode=archive probes archives and records archiveUrl in jobs.result
    const firstPaywallLoad = (await load({
      params: { id: 'art-crawled-paywall' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-crawled-paywall?mode=archive',
      ),
    } as never)) as {
      article: {
        content: string;
        archive_content?: string | null;
        archive_url?: string;
      };
      archiveFailed: boolean;
    };

    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(firstPaywallLoad.archiveFailed).toBe(false);
    expect(firstPaywallLoad.article.archive_url).toBe(
      'https://archive.ph/paywall-snap-1',
    );
    expect(firstPaywallLoad.article.archive_content).toContain(
      'Recovered full archived prose with complete methodology',
    );
    expect(firstPaywallLoad.article.archive_content).toContain(
      'href="#user-content-fn1"',
    );
    expect(firstPaywallLoad.article.archive_content).not.toContain(
      'for paying subscribers only',
    );
    expect(firstPaywallLoad.article.content).toContain(
      'for paying subscribers only',
    );

    // 2. Revisit restores article.archive_url and archive_content from isolated archive columns and skips external probes
    const revisitPaywallLoad = (await load({
      params: { id: 'art-crawled-paywall' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-crawled-paywall?mode=archive',
      ),
    } as never)) as {
      article: {
        content: string;
        archive_content?: string | null;
        archive_url?: string;
      };
      archiveFailed: boolean;
    };
    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(revisitPaywallLoad.archiveFailed).toBe(false);
    expect(revisitPaywallLoad.article.archive_url).toBe(
      'https://archive.ph/paywall-snap-1',
    );
    expect(revisitPaywallLoad.article.archive_content).toContain(
      'Recovered full archived prose with complete methodology',
    );

    // 3. 30-day operational job pruning retains the latest verified archive job, so archive probes stay skipped
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    db.prepare(
      `UPDATE jobs SET completed_at = ?, created_at = ?
       WHERE type = 'article_crawl' AND status = 'completed'`,
    ).run(now - 40 * 24 * 60 * 60 * 1000, now - 40 * 24 * 60 * 60 * 1000);
    pruneOperationalHistory(now);
    const afterPruneLoad = (await load({
      params: { id: 'art-crawled-paywall' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-crawled-paywall?mode=archive',
      ),
    } as never)) as {
      article: { content: string; archive_content?: string | null };
      archiveFailed: boolean;
    };
    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(afterPruneLoad.archiveFailed).toBe(false);
    expect(afterPruneLoad.article.archive_content).toContain(
      'Recovered full archived prose with complete methodology',
    );

    // 4. Truncated 'full' ellipsis teaser also recovers via archive mirrors
    const ellipsisLoad = (await load({
      params: { id: 'art-full-ellipsis' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-full-ellipsis?mode=archive'),
    } as never)) as {
      article: {
        content: string;
        archive_content?: string | null;
        archive_url?: string;
      };
      archiveFailed: boolean;
    };
    expect(archiveSpy).toHaveBeenCalledTimes(2);
    expect(ellipsisLoad.archiveFailed).toBe(false);
    expect(ellipsisLoad.article.archive_url).toBe(
      'https://archive.is/ellipsis-snap-2',
    );
    expect(ellipsisLoad.article.archive_content).toContain(
      'concrete recovery throughput numbers',
    );
  });

  it('forwards proxyBaseUrl, feed_css_selector, feed_remove_selector, and origin-scoped feed publisher auth to fetchArchivedArticle', async () => {
    const originalProxy = process.env.PROXY_BASE_URL;
    process.env.PROXY_BASE_URL = 'https://proxy.archive.example:8443/fetch';

    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { buildBasicAuthorizationHeader, protectFeedSecret } =
      await import('#lib/server/feed-auth.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    const archiveSpy = vi.spyOn(archiveMod, 'fetchArchivedArticle');

    try {
      const encPw = protectFeedSecret('archive-member-pw');
      const encCookie = protectFeedSecret('member_session=tok-99');

      db.prepare(
        `INSERT INTO feeds (
          id, url, title, enabled, use_proxy, fetch_full_text,
          css_selector, remove_selector, auth_username, auth_password, cookie_header, user_agent,
          created_at, updated_at
        ) VALUES (
          'feed-arch-opts', 'https://members.example.com/feed.xml', 'Members Feed', 1, 1, 1,
          'article.story-body', '.promo-banner, .share-tools', 'member1', ?, ?, 'ReaderArchiveAgent/1.0',
          ?, ?
        )`,
      ).run(encPw, encCookie, now, now);

      db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, external_url, title, summary, content, body_origin, state_version, fetched_at, created_at, updated_at
        ) VALUES
          ('art-arch-same-origin', 'feed-arch-opts', 'https://members.example.com/posts/alpha', NULL, 'Alpha Member Post', 'Teaser.', '<p>Teaser.</p>', 'summary', 0, ?, ?, ?),
          ('art-arch-cross-origin', 'feed-arch-opts', 'https://members.example.com/item/12', 'https://external.example.org/deep-dive', 'Cross Origin Linkpost', 'Teaser.', '<p>Teaser.</p>', 'summary', 0, ?, ?, ?)`,
      ).run(now, now, now, now, now, now);

      archiveSpy
        .mockResolvedValueOnce({
          archiveUrl: 'https://archive.ph/alpha-snap',
          title: 'Alpha Member Post',
          content:
            '<p>Full archived member post content with detailed technical analysis exceeding the summary length.</p>',
        })
        .mockResolvedValueOnce({
          archiveUrl: 'https://archive.ph/cross-snap',
          title: 'Cross Origin Linkpost',
          content:
            '<p>Full archived external linkpost content with detailed technical analysis exceeding the summary length.</p>',
        });

      const sameOriginLoaded = (await load({
        params: { id: 'art-arch-same-origin' },
        locals: { sessionId: 'sess-1' },
        url: new URL(
          'http://localhost/articles/art-arch-same-origin?mode=archive',
        ),
      } as never)) as {
        article: Record<string, unknown>;
        archiveFailed: boolean;
      };

      expect(sameOriginLoaded.archiveFailed).toBe(false);
      expect('feed_auth_password' in sameOriginLoaded.article).toBe(false);
      expect('feed_cookie_header' in sameOriginLoaded.article).toBe(false);
      expect(archiveSpy).toHaveBeenNthCalledWith(
        1,
        'https://members.example.com/posts/alpha',
        'Alpha Member Post',
        'https://proxy.archive.example:8443/fetch',
        'article.story-body',
        {
          feedOrigin: 'https://members.example.com',
          authorization: buildBasicAuthorizationHeader(
            'member1',
            'archive-member-pw',
          ),
          cookie: 'member_session=tok-99',
          userAgent: 'ReaderArchiveAgent/1.0',
          removeSelector: '.promo-banner, .share-tools',
        },
      );

      const crossOriginLoaded = (await load({
        params: { id: 'art-arch-cross-origin' },
        locals: { sessionId: 'sess-1' },
        url: new URL(
          'http://localhost/articles/art-arch-cross-origin?mode=archive',
        ),
      } as never)) as {
        article: Record<string, unknown>;
        archiveFailed: boolean;
      };

      expect(crossOriginLoaded.archiveFailed).toBe(false);
      expect(archiveSpy).toHaveBeenNthCalledWith(
        2,
        'https://external.example.org/deep-dive',
        'Cross Origin Linkpost',
        'https://proxy.archive.example:8443/fetch',
        'article.story-body',
        {
          feedOrigin: 'https://members.example.com',
          userAgent: 'ReaderArchiveAgent/1.0',
          removeSelector: '.promo-banner, .share-tools',
        },
      );
    } finally {
      archiveSpy.mockRestore();
      if (originalProxy === undefined) delete process.env.PROXY_BASE_URL;
      else process.env.PROXY_BASE_URL = originalProxy;
    }
  });

  it('replaces bloated full-HTML feed clutter in mode=app with force: true, re-crawls stale removeSelector crawled items with forceOverwrite, and threads removeSelector in mode=archive', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, fetch_full_text, css_selector, remove_selector, open_mode, created_at, updated_at
      ) VALUES ('feed-reader-rm', 'https://reader-rm.example/rss', 'Reader Remove Feed', 1, 1, '', '.feed-clutter, .inline-ad', 'app', ?, ?)`,
    ).run(now, now);

    // 1. Full-HTML article with bloated feed-only clutter (longer than clean publisher body)
    const bloatedFeedHtml = `<p>${'Clean story lead paragraph from RSS feed. '.repeat(6)}</p><div class="feed-clutter"><p>${'Bloated RSS sponsor footer text that makes the stored feed body much longer than the clean publisher article. '.repeat(8)}</p></div>`;
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, body_origin, read, saved, fetched_at, created_at, updated_at
      ) VALUES ('art-app-full-rm', 'feed-reader-rm', 'https://reader-rm.example/full-1', 'Full Cluttered Story', 'Short summary.', ?, 'full', 0, 0, ?, ?, ?)`,
    ).run(bloatedFeedHtml, now, now, now);

    const cleanPublisherBody = `<p>${'Clean publisher article prose without any RSS sponsor footer clutter. '.repeat(4)}</p>`;
    const publisherSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValueOnce({
        title: 'Full Cluttered Story',
        content: cleanPublisherBody,
        removedSelectorMatched: true,
      });

    const archiveSpy = vi.spyOn(archiveMod, 'fetchArchivedArticle');

    try {
      const openedFull = (await load({
        params: { id: 'art-app-full-rm' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-app-full-rm?mode=app'),
      } as never)) as {
        article: { content: string; body_origin: string };
        crawlStatus: string;
      };
      expect(openedFull.crawlStatus).toBe('idle');
      expect(openedFull.article.body_origin).toBe('crawled');
      expect(openedFull.article.content).toContain(
        'Clean publisher article prose',
      );
      expect(openedFull.article.content).not.toContain(
        'Bloated RSS sponsor footer',
      );
      expect(publisherSpy).toHaveBeenCalledWith(
        'https://reader-rm.example/full-1',
        undefined,
        undefined,
        '.feed-clutter, .inline-ad',
      );

      const settledPayload = db
        .prepare(
          "SELECT payload FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-app-full-rm'",
        )
        .pluck()
        .get() as string;
      expect(JSON.parse(settledPayload)).toMatchObject({
        articleId: 'art-app-full-rm',
        feedId: 'feed-reader-rm',
        cssSelector: '',
        removeSelector: '.feed-clutter, .inline-ad',
        useProxy: false,
      });

      // 2. Crawled article whose settled job was recorded with old removeSelector ('') re-crawls with forceOverwrite: true on mode=app open
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, summary, content, body_origin, read, saved, fetched_at, created_at, updated_at
        ) VALUES ('art-app-stale-crawled', 'feed-reader-rm', 'https://reader-rm.example/crawled-2', 'Stale Crawled Story', 'Short summary.', ?, 'crawled', 0, 0, ?, ?, ?)`,
      ).run(bloatedFeedHtml, now, now, now);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
         VALUES ('job-stale-rm', 'article_crawl', 'completed', ?, '{"status":"upgraded","upgraded":true}', 1, 3, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'art-app-stale-crawled',
          feedId: 'feed-reader-rm',
          cssSelector: '',
          removeSelector: '',
          useProxy: false,
        }),
        now,
        now,
      );

      publisherSpy.mockResolvedValueOnce({
        title: 'Stale Crawled Story',
        content: cleanPublisherBody,
        removedSelectorMatched: false,
      });

      const openedStale = (await load({
        params: { id: 'art-app-stale-crawled' },
        locals: { sessionId: 'sess-1' },
        url: new URL(
          'http://localhost/articles/art-app-stale-crawled?mode=app',
        ),
      } as never)) as {
        article: { content: string };
        crawlStatus: string;
      };
      expect(openedStale.crawlStatus).toBe('idle');
      expect(openedStale.article.content).toContain(
        'Clean publisher article prose',
      );
      expect(openedStale.article.content).not.toContain(
        'Bloated RSS sponsor footer',
      );

      // 3. Opening an article in mode=archive threads removeSelector to fetchArchivedArticle and saves shorter clean stripped HTML
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, summary, content, body_origin, read, saved, fetched_at, created_at, updated_at
        ) VALUES ('art-archive-rm', 'feed-reader-rm', 'https://reader-rm.example/arch-3', 'Archive Cluttered Story', 'Short summary.', ?, 'full', 0, 0, ?, ?, ?)`,
      ).run(bloatedFeedHtml, now, now, now);

      archiveSpy.mockResolvedValueOnce({
        title: 'Archive Cluttered Story',
        content: cleanPublisherBody,
        archiveUrl: 'https://archive.is/snap-clean-3',
      });

      const openedArchive = (await load({
        params: { id: 'art-archive-rm' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-archive-rm?mode=archive'),
      } as never)) as {
        article: {
          content: string;
          archive_content?: string | null;
          archive_url: string;
        };
        archiveFailed: boolean;
      };
      expect(archiveSpy).toHaveBeenCalledWith(
        'https://reader-rm.example/arch-3',
        'Archive Cluttered Story',
        undefined,
        undefined,
        { removeSelector: '.feed-clutter, .inline-ad' },
      );
      expect(openedArchive.archiveFailed).toBe(false);
      expect(openedArchive.article.archive_url).toBe(
        'https://archive.is/snap-clean-3',
      );
      expect(openedArchive.article.archive_content).toContain(
        'Clean publisher article prose',
      );
      expect(openedArchive.article.archive_content).not.toContain(
        'Bloated RSS sponsor footer',
      );
      expect(openedArchive.article.content).toContain(
        'Bloated RSS sponsor footer',
      );
    } finally {
      publisherSpy.mockRestore();
      archiveSpy.mockRestore();
    }
  });

  it('forces live publisher extraction in mode=app for full-body articles on remove_selector-only feeds and settles matching removeSelector payloads', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    const publisherSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValue({
        title: 'Clean Publisher Story',
        content: `<p>${'Clean extracted publisher prose with newsletter CTA removed cleanly. '.repeat(6)}</p>`,
        imageUrl: undefined,
      });

    try {
      db.prepare(
        `INSERT INTO feeds (id, url, site_url, title, enabled, fetch_full_text, css_selector, remove_selector, open_mode, created_at, updated_at)
         VALUES ('feed-app-rm', 'https://rm-reader.example/rss', 'https://rm-reader.example', 'RM Reader Feed', 1, 1, '', ' .newsletter-cta ', 'app', ?, ?)`,
      ).run(now, now);

      const bloatedFullBody = `<article><p>${'Original inline RSS full body with bloated newsletter signup widget attached. '.repeat(8)}</p><div class="newsletter-cta">Subscribe now!</div></article>`;
      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, body_origin, read, saved, state_version, fetched_at, created_at, updated_at)
         VALUES ('art-app-rm-full', 'feed-app-rm', 'g-rm-1', 'https://rm-reader.example/posts/1', 'Clean Publisher Story', 'Short teaser.', ?, 'full', 0, 0, 0, ?, ?, ?)`,
      ).run(bloatedFullBody, now, now, now);

      const opened = (await load({
        params: { id: 'art-app-rm-full' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-app-rm-full?mode=app'),
      } as never)) as {
        article: { content: string; body_origin: string };
        crawlStatus: string;
      };

      expect(opened.crawlStatus).toBe('idle');
      expect(opened.article.body_origin).toBe('crawled');
      expect(opened.article.content).toContain(
        'Clean extracted publisher prose',
      );
      expect(opened.article.content).not.toContain('Subscribe now!');
      expect(publisherSpy).toHaveBeenCalledTimes(1);
      expect(publisherSpy).toHaveBeenCalledWith(
        'https://rm-reader.example/posts/1',
        undefined,
        undefined,
        '.newsletter-cta',
      );

      const settledJob = db
        .prepare(
          `SELECT status, payload FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-app-rm-full'`,
        )
        .get() as { status: string; payload: string };
      expect(settledJob.status).toBe('completed');
      expect(JSON.parse(settledJob.payload)).toEqual({
        articleId: 'art-app-rm-full',
        feedId: 'feed-app-rm',
        cssSelector: '',
        removeSelector: '.newsletter-cta',
        urlRewriteRules: '',
        useProxy: false,
      });

      // Second open with unchanged remove_selector sees matching settled job and does not re-fetch
      publisherSpy.mockClear();
      const secondOpen = (await load({
        params: { id: 'art-app-rm-full' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-app-rm-full?mode=app'),
      } as never)) as { crawlStatus: string };
      expect(secondOpen.crawlStatus).toBe('idle');
      expect(publisherSpy).not.toHaveBeenCalled();

      // Updating remove_selector invalidates settled payload match and re-extracts on mode=app open
      db.prepare(
        `UPDATE feeds SET remove_selector = '.newsletter-cta, .related-links' WHERE id = 'feed-app-rm'`,
      ).run();
      publisherSpy.mockResolvedValueOnce({
        title: 'Clean Publisher Story',
        content: `<p>${'Re-extracted publisher prose with both newsletter CTA and related links stripped. '.repeat(6)}</p>`,
        imageUrl: undefined,
      });
      const thirdOpen = (await load({
        params: { id: 'art-app-rm-full' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-app-rm-full?mode=app'),
      } as never)) as { article: { content: string }; crawlStatus: string };
      expect(thirdOpen.crawlStatus).toBe('idle');
      expect(thirdOpen.article.content).toContain(
        'Re-extracted publisher prose',
      );
      expect(publisherSpy).toHaveBeenCalledTimes(1);
    } finally {
      publisherSpy.mockRestore();
    }
  });

  it('calls fetchArchivedArticle on multi-block RSS teasers and unarchived crawled articles, setting archiveFailed when mirrors return shorter text', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-arch-unverified',
      'https://example.com/rss-unverified',
      'Unverified Feed',
      now,
      now,
    );

    // 1. Multi-block RSS teaser (body_origin = 'full', two paragraphs, no archive job)
    const multiBlockRssTeaser =
      '<p>Lead paragraph from multi-block RSS feed teaser before subscriber paywall.</p><p>Read the rest on our website by subscribing today.</p>';
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, state_version, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'full', 0, ?, ?, ?)`,
    ).run(
      'art-multiblock-teaser',
      'feed-arch-unverified',
      'https://example.com/multiblock-teaser',
      'Multi-block Teaser Story',
      'Lead paragraph from multi-block RSS feed teaser before subscriber paywall.',
      multiBlockRssTeaser,
      now,
      now,
      now,
    );

    // 2. Unarchived crawled row (body_origin = 'crawled', settled background_crawl job, no archive job)
    const unarchivedCrawledHtml =
      '<p>Publisher intro paragraph captured by unauthenticated background crawl.</p><p>Sign in to continue reading the full investigation.</p>';
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, state_version, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'crawled', 0, ?, ?, ?)`,
    ).run(
      'art-unarchived-crawled',
      'feed-arch-unverified',
      'https://example.com/unarchived-crawled',
      'Unarchived Crawled Story',
      'Publisher intro paragraph.',
      unarchivedCrawledHtml,
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, created_at, completed_at)
       VALUES ('bg-crawl-only', 'article_crawl', 'completed', ?, ?, 1, 1, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-unarchived-crawled',
        feedId: 'feed-arch-unverified',
      }),
      JSON.stringify({ upgraded: true, source: 'background_crawl' }),
      now,
      now,
    );

    const archiveSpy = vi.spyOn(archiveMod, 'fetchArchivedArticle');

    // Multi-block teaser: mirror returns shorter text -> archiveFailed = true and stored content preserved
    archiveSpy.mockResolvedValueOnce({
      archiveUrl:
        'https://archive.is/newest/https://example.com/multiblock-teaser',
      title: 'Multi-block Teaser Story',
      content: '<p>Shorter mirror snippet.</p>',
    });

    const teaserResult = (await load({
      params: { id: 'art-multiblock-teaser' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-multiblock-teaser?mode=archive',
      ),
    } as never)) as {
      article: {
        content: string;
        archive_content?: string | null;
        archive_url?: string;
      };
      archiveFailed: boolean;
    };

    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(teaserResult.archiveFailed).toBe(false);
    expect(teaserResult.article.content).toBe(multiBlockRssTeaser);
    expect(teaserResult.article.archive_content).toContain(
      'Shorter mirror snippet.',
    );
    expect(teaserResult.article.archive_url).toBe(
      'https://archive.is/newest/https://example.com/multiblock-teaser',
    );

    // Unarchived crawled row: mirror returns longer snapshot -> stores in archive_content without replacing content
    archiveSpy.mockResolvedValueOnce({
      archiveUrl:
        'https://archive.is/20260601/https://example.com/unarchived-crawled',
      title: 'Unarchived Crawled Story',
      content:
        '<p>Publisher intro paragraph captured by unauthenticated background crawl.</p><p>Full archived investigative report with complete analysis, primary source quotes, and concluding findings beyond the paywall.</p>',
    });

    const crawledResult = (await load({
      params: { id: 'art-unarchived-crawled' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-unarchived-crawled?mode=archive',
      ),
    } as never)) as {
      article: {
        content: string;
        archive_content?: string | null;
        archive_url?: string;
      };
      archiveFailed: boolean;
    };

    expect(archiveSpy).toHaveBeenCalledTimes(2);
    expect(crawledResult.archiveFailed).toBe(false);
    expect(crawledResult.article.archive_url).toBe(
      'https://archive.is/20260601/https://example.com/unarchived-crawled',
    );
    expect(crawledResult.article.archive_content).toContain(
      'Full archived investigative report with complete analysis',
    );
    expect(crawledResult.article.content).not.toContain(
      'Full archived investigative report with complete analysis',
    );
  });

  it('keeps unread saved bookmarks unread on initial reader open while loading readingCheckpoint metadata', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { saveReadingCheckpoint } =
      await import('#lib/server/interactions.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, open_mode, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'feed-saved-open',
      'https://example.com/saved-open.xml',
      'Saved Open Feed',
      'app',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, saved, saved_at, read, hidden,
        state_version, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 0, 0, 0, ?, ?, ?)`,
    ).run(
      'art-saved-unread',
      'feed-saved-open',
      'https://example.com/saved-unread',
      'Longform Saved Essay',
      'Summary',
      '<h2 id="part-two">Part Two</h2><p>Deep essay body text that is long enough to not need full text extraction.</p>',
      now,
      now,
      now,
      now,
    );

    const savedOutcome = saveReadingCheckpoint('art-saved-unread', {
      ratio: 0.42,
      headingId: 'part-two',
      headingText: 'Part Two',
    });
    expect(savedOutcome.status).toBe('saved');
    const savedCheckpoint =
      savedOutcome.status === 'saved' ? savedOutcome.checkpoint : null;

    const loaded = (await load({
      params: { id: 'art-saved-unread' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-saved-unread?from=%2Fsaved'),
    } as never)) as {
      article: { read: number | boolean; hidden: number | boolean };
      markedReadOnOpen: boolean;
      readingCheckpoint: {
        ratio: number;
        headingId: string | null;
        headingText: string | null;
        updatedAt: number;
      } | null;
    };

    expect(loaded.markedReadOnOpen).toBe(false);
    expect(Boolean(loaded.article.read)).toBe(false);
    expect(Boolean(loaded.article.hidden)).toBe(false);
    expect(loaded.readingCheckpoint).toEqual(savedCheckpoint);

    const row = db
      .prepare('SELECT read, hidden, saved FROM articles WHERE id = ?')
      .get('art-saved-unread') as {
      read: number;
      hidden: number;
      saved: number;
    };
    expect(row).toEqual({ read: 0, hidden: 0, saved: 1 });
  });

  it('preserves saved-article protection, upgrade length checks, and verified archive reuse when stored prose mentions Cloudflare, reCAPTCHA, or security check', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const {
      applyArticleContentUpgrade,
      crawlAndSaveArticleFullText,
      hasNonEmptyArticleBody,
      isArticleBlockedForBackgroundCrawl,
      shouldExtractArticleFullText,
    } = await import('#lib/server/feed/article-crawl.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    const storedChallengeProseBody =
      '<p>Take just a moment to review our Cloudflare and reCAPTCHA configuration after the annual security check with Ray ID diagnostics enabled across all edge nodes.</p><p>This saved article has plenty of legitimate editorial content that must never be treated as an empty or challenged stub.</p>';
    const richMediaCloudflareBody =
      '<figure><img src="https://cdnjs.cloudflare.com/ajax/libs/hero.png" alt="" /></figure>';

    // 1. hasNonEmptyArticleBody accepts valid text mentioning challenge terms and rich-media Cloudflare URLs
    expect(hasNonEmptyArticleBody(storedChallengeProseBody)).toBe(true);
    expect(hasNonEmptyArticleBody(richMediaCloudflareBody)).toBe(true);
    expect(hasNonEmptyArticleBody('')).toBe(false);
    expect(
      hasNonEmptyArticleBody(
        '<p>Verify you are a human. Enable JavaScript and cookies to continue.</p>',
      ),
    ).toBe(false);

    // 2. Saved-article guards stay active for full/crawled bodies in shouldExtractArticleFullText, isArticleBlockedForBackgroundCrawl, crawlAndSaveArticleFullText, and resolveAppModeCrawl, while allowing saved summary teasers to extract
    expect(
      shouldExtractArticleFullText({
        saved: 1,
        body_origin: 'crawled',
        summary: 'Short summary',
        content: storedChallengeProseBody,
      }),
    ).toBe(false);
    expect(
      shouldExtractArticleFullText({
        saved: 1,
        body_origin: 'summary',
        summary: 'Short summary',
        content: '<p>Short summary</p>',
      }),
    ).toBe(true);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-cf-guard', 'https://example.com/rss', 'CF Guard Feed', 1, 1, ?, ?)`,
    ).run(now, now);

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, state_version, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-cf-guard', 'https://example.com/saved-cf', 'Saved CF Article', 'Short summary.', ?, 'crawled', 0, 1, 1, 0, ?, ?, ?),
              (?, 'feed-cf-guard', 'https://example.com/upgrade-cf', 'Upgrade CF Article', 'Short summary.', ?, 'crawled', 0, 0, 0, 0, ?, ?, ?),
              (?, 'feed-cf-guard', 'https://example.com/archive-cf', 'Archive CF Article', 'Short summary.', ?, 'crawled', 0, 0, 0, 0, ?, ?, ?)`,
    ).run(
      'art-saved-cf',
      storedChallengeProseBody,
      now,
      now,
      now,
      'art-upgrade-cf',
      storedChallengeProseBody,
      now,
      now,
      now,
      'art-archive-cf',
      storedChallengeProseBody,
      now,
      now,
      now,
    );

    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-saved-cf',
        read: 0,
        saved: 1,
        hidden: 1,
        body_origin: 'crawled',
        summary: 'Short summary.',
        content: storedChallengeProseBody,
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(true);
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-saved-cf',
        read: 0,
        saved: 1,
        hidden: 1,
        body_origin: 'summary',
        summary: 'Short summary.',
        content: '<p>Short summary.</p>',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(false);

    const publisherSpy = vi.spyOn(archiveMod, 'fetchPublisherArticle');
    const archiveSpy = vi.spyOn(archiveMod, 'fetchArchivedArticle');
    try {
      const skipOutcome = await crawlAndSaveArticleFullText('art-saved-cf');
      expect(skipOutcome).toMatchObject({
        status: 'skipped',
        upgraded: false,
        reason: 'article_saved',
      });
      expect(publisherSpy).not.toHaveBeenCalled();

      const appLoaded = (await load({
        params: { id: 'art-saved-cf' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-saved-cf?mode=app'),
      } as never)) as { crawlStatus: string; article: { content: string } };
      expect(appLoaded.crawlStatus).toBe('idle');
      expect(appLoaded.article.content).toContain('Cloudflare and reCAPTCHA');
      expect(publisherSpy).not.toHaveBeenCalled();

      // 3. applyArticleContentUpgrade keeps real freshContentPlainText length and refuses shorter replacement
      const upgradeResult = applyArticleContentUpgrade('art-upgrade-cf', {
        content: '<p>Much shorter replacement snippet than stored body.</p>',
        source: 'background_crawl',
      });
      expect(upgradeResult.upgraded).toBe(false);
      const unchangedRow = db
        .prepare('SELECT content FROM articles WHERE id = ?')
        .get('art-upgrade-cf') as { content: string };
      expect(unchangedRow.content).toContain('Cloudflare and reCAPTCHA');

      // 4. Archive mode reuses findVerifiedArchiveCrawl when stored body mentions challenge terms
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, created_at, completed_at)
         VALUES ('verified-cf-arch-job', 'article_crawl', 'completed', ?, ?, 1, 1, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'art-archive-cf',
          feedId: 'feed-cf-guard',
        }),
        JSON.stringify({
          upgraded: true,
          source: 'archive',
          archiveUrl:
            'https://archive.is/cf-snap/https://example.com/archive-cf',
        }),
        now,
        now,
      );

      const archiveLoaded = (await load({
        params: { id: 'art-archive-cf' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-archive-cf?mode=archive'),
      } as never)) as {
        article: { content: string; archive_url?: string };
        archiveFailed: boolean;
      };
      expect(archiveSpy).not.toHaveBeenCalled();
      expect(archiveLoaded.archiveFailed).toBe(false);
      expect(archiveLoaded.article.archive_url).toBe(
        'https://archive.is/cf-snap/https://example.com/archive-cf',
      );
      expect(archiveLoaded.article.content).toContain(
        'Cloudflare and reCAPTCHA',
      );
    } finally {
      publisherSpy.mockRestore();
      archiveSpy.mockRestore();
    }
  });

  it('exposes canSummarize based on usable provider credentials while keeping reader-open auto-queueing gated on ai_enabled', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-can-summarize', 'https://can-summarize.example/rss', 'Can Summarize Feed', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, published_at, fetched_at, read, created_at, updated_at)
       VALUES ('art-can-summarize', 'feed-can-summarize', 'https://can-summarize.example/1', 'Article Title', 'Summary text', '<p>Full readable body text for summarization.</p>', ?, ?, 0, ?, ?)`,
    ).run(now, now, now, now);

    // Without provider credentials: canSummarize is false
    const withoutCreds = (await load({
      params: { id: 'art-can-summarize' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-can-summarize'),
    } as never)) as { canSummarize: boolean };
    expect(withoutCreds.canSummarize).toBe(false);

    // With provider credentials and ai_enabled = 'false': canSummarize is true, but no auto-queued ai_process job
    const creds = encrypt(JSON.stringify({ OPENAI_API_KEY: 'sk-reader-test' }));
    db.prepare(
      `INSERT INTO provider_configs
         (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('cfg-reader-paused', 'openai', 'gpt-4o-mini', ?, ?, NULL, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
    ).run(now);

    const withPausedCreds = (await load({
      params: { id: 'art-can-summarize' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-can-summarize'),
    } as never)) as { canSummarize: boolean };
    expect(withPausedCreds.canSummarize).toBe(true);

    const queuedAiJobs = db
      .prepare(
        "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-can-summarize'",
      )
      .get() as { count: number };
    expect(queuedAiJobs.count).toBe(0);
  });

  it('projects mode-aware HTML columns and allowlists client article keys across app, archive, iframe, and proxy modes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    const OMITTED_KEYS = [
      'guid',
      'normalized_title',
      'saved_at',
      'hidden_at',
      'rejected_at',
      'updated_at',
      'heuristic_score',
      'jev_score',
      'jev_processed_at',
      'jev_error',
      'combined_score',
      'ranking_refreshed_at',
      'created_at',
      'state_version',
      'cleared_at',
      'feed_fetch_full_text',
      'feed_css_selector',
      'feed_remove_selector',
      'feed_auth_username',
      'feed_auth_password',
      'feed_cookie_header',
      'feed_poll_suspended_reason',
      'reading_progress_ratio',
      'reading_checkpoint_heading_id',
      'reading_checkpoint_heading_text',
      'reading_checkpoint_updated_at',
    ];

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, open_mode, fetch_full_text, css_selector, remove_selector, created_at, updated_at)
       VALUES ('feed-proj', 'https://proj.example/rss', 'Projection Feed', 1, 'app', 0, '.body', '.ads', ?, ?)`,
    ).run(now, now);

    const feedHtml = '<p>Original feed HTML body.</p>';
    const crawledHtml = '<p>Crawled publisher full text body.</p>';
    const archiveHtml = '<p>Stored archive mirror snapshot body.</p>';

    // Non-crawled article with duplicate feed_content and stored archive_content
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, normalized_title, summary,
         content, feed_content, archive_content, archive_title, archive_url,
         body_origin, heuristic_score, jev_score, combined_score,
         fetched_at, created_at, updated_at
       ) VALUES (
         'art-non-crawled', 'feed-proj', 'guid-1', 'https://proj.example/1', 'Non-Crawled Story', 'non crawled story', 'Summary text.',
         ?, ?, ?, 'Archived Title', 'https://archive.ph/snap-1',
         'full', 50, 0.8, 75, ?, ?, ?
       )`,
    ).run(feedHtml, feedHtml, archiveHtml, now, now, now);

    // Crawled article with distinct content, feed_content, and archive_content
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, normalized_title, summary,
         content, feed_content, archive_content, archive_title, archive_url,
         body_origin, fetched_at, created_at, updated_at
       ) VALUES (
         'art-crawled', 'feed-proj', 'guid-2', 'https://proj.example/2', 'Crawled Story', 'crawled story', 'Summary text.',
         ?, ?, ?, 'Archived Crawled Title', 'https://archive.ph/snap-2',
         'crawled', ?, ?, ?
       )`,
    ).run(crawledHtml, feedHtml, archiveHtml, now, now, now);

    // 1. app mode, non-crawled: includes content, omits feed_content and archive_content, sets has_archive_content = true
    const appNonCrawled = (await load({
      params: { id: 'art-non-crawled' },
      locals: { sessionId: 'sess-proj' },
      url: new URL('http://localhost/articles/art-non-crawled?mode=app'),
    } as never)) as { article: Record<string, unknown>; effectiveMode: string };
    expect(appNonCrawled.effectiveMode).toBe('app');
    expect(appNonCrawled.article.content).toBe(feedHtml);
    expect('feed_content' in appNonCrawled.article).toBe(false);
    expect('archive_content' in appNonCrawled.article).toBe(false);
    expect(appNonCrawled.article.has_archive_content).toBe(true);
    for (const key of OMITTED_KEYS) {
      expect(key in appNonCrawled.article).toBe(false);
    }

    // 2. app mode, crawled: includes content and feed_content, omits archive_content, sets has_archive_content = true
    const appCrawled = (await load({
      params: { id: 'art-crawled' },
      locals: { sessionId: 'sess-proj' },
      url: new URL('http://localhost/articles/art-crawled?mode=app'),
    } as never)) as { article: Record<string, unknown> };
    expect(appCrawled.article.content).toBe(crawledHtml);
    expect(appCrawled.article.feed_content).toBe(feedHtml);
    expect('archive_content' in appCrawled.article).toBe(false);
    expect(appCrawled.article.has_archive_content).toBe(true);

    // 3. archive mode: includes content and archive_content, and feed_content only for crawled articles
    const archiveNonCrawled = (await load({
      params: { id: 'art-non-crawled' },
      locals: { sessionId: 'sess-proj' },
      url: new URL('http://localhost/articles/art-non-crawled?mode=archive'),
    } as never)) as { article: Record<string, unknown> };
    expect(archiveNonCrawled.article.content).toBe(feedHtml);
    expect(archiveNonCrawled.article.archive_content).toBe(archiveHtml);
    expect(archiveNonCrawled.article.has_archive_content).toBe(true);
    expect('feed_content' in archiveNonCrawled.article).toBe(false);

    const archiveCrawled = (await load({
      params: { id: 'art-crawled' },
      locals: { sessionId: 'sess-proj' },
      url: new URL('http://localhost/articles/art-crawled?mode=archive'),
    } as never)) as { article: Record<string, unknown> };
    expect(archiveCrawled.article.content).toBe(crawledHtml);
    expect(archiveCrawled.article.feed_content).toBe(feedHtml);
    expect(archiveCrawled.article.archive_content).toBe(archiveHtml);

    // 4. iframe and proxy modes: omit all three HTML body columns
    for (const embeddedMode of ['iframe', 'proxy'] as const) {
      const embedded = (await load({
        params: { id: 'art-crawled' },
        locals: { sessionId: 'sess-proj' },
        url: new URL(
          `http://localhost/articles/art-crawled?mode=${embeddedMode}`,
        ),
      } as never)) as {
        article: Record<string, unknown>;
        effectiveMode: string;
      };
      expect(embedded.effectiveMode).toBe(embeddedMode);
      expect('content' in embedded.article).toBe(false);
      expect('feed_content' in embedded.article).toBe(false);
      expect('archive_content' in embedded.article).toBe(false);
      expect(embedded.article.has_archive_content).toBe(true);
      for (const key of OMITTED_KEYS) {
        expect(key in embedded.article).toBe(false);
      }
    }

    // 5. Global article_open_mode = 'iframe' without ?mode= param also omits HTML bodies
    db.prepare("UPDATE feeds SET open_mode = '' WHERE id = 'feed-proj'").run();
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('article_open_mode', 'iframe', ?)",
    ).run(now);
    const globalIframe = (await load({
      params: { id: 'art-crawled' },
      locals: { sessionId: 'sess-proj' },
      url: new URL('http://localhost/articles/art-crawled'),
    } as never)) as { article: Record<string, unknown>; effectiveMode: string };
    expect(globalIframe.effectiveMode).toBe('iframe');
    expect('content' in globalIframe.article).toBe(false);
    expect('feed_content' in globalIframe.article).toBe(false);
    expect('archive_content' in globalIframe.article).toBe(false);
  });

  it('preserves pre-upgrade content in feed_content during inline app-mode crawl and checks server content for AI in iframe mode', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    // 1. Inline app-mode crawl upgrade preserves pre-upgrade content in feed_content
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-upgrade-preserve', 'https://upgrade.example/rss', 'Upgrade Feed', 1, 1, ?, ?)`,
    ).run(now, now);
    const originalTeaserHtml = '<p>Original RSS teaser paragraph.</p>';
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, feed_content, body_origin, fetched_at, created_at, updated_at)
       VALUES ('art-upgrade-preserve', 'feed-upgrade-preserve', 'https://upgrade.example/1', 'Upgrade Story', 'Original RSS teaser paragraph.', ?, ?, 'summary', ?, ?, ?)`,
    ).run(originalTeaserHtml, originalTeaserHtml, now, now, now);

    vi.spyOn(archiveMod, 'fetchPublisherArticle').mockResolvedValueOnce({
      title: 'Upgrade Story',
      content:
        '<p>Original RSS teaser paragraph.</p><p>Expanded full publisher body text with multiple detailed paragraphs for the reader view.</p>',
    });

    const upgraded = (await load({
      params: { id: 'art-upgrade-preserve' },
      locals: { sessionId: 'sess-upgrade' },
      url: new URL('http://localhost/articles/art-upgrade-preserve?mode=app'),
    } as never)) as { article: Record<string, unknown> };

    expect(upgraded.article.body_origin).toBe('crawled');
    expect(upgraded.article.content).toContain('Expanded full publisher body');
    expect(upgraded.article.feed_content).toBe(originalTeaserHtml);

    // 2. iframe mode with empty summary and non-empty DB content still queues interactive AI without serializing content
    const creds = encrypt(JSON.stringify({ OPENAI_API_KEY: 'sk-iframe-ai' }));
    db.prepare(
      `INSERT INTO provider_configs
         (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('cfg-iframe-ai', 'openai', 'gpt-4o-mini', ?, ?, NULL, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES ('art-iframe-ai', 'feed-upgrade-preserve', 'https://upgrade.example/2', 'Iframe AI Story', '', '<p>Substantial server-only article text for AI analysis.</p>', 'full', ?, ?, ?)`,
    ).run(now, now, now);

    const iframeLoaded = (await load({
      params: { id: 'art-iframe-ai' },
      locals: { sessionId: 'sess-upgrade' },
      url: new URL('http://localhost/articles/art-iframe-ai?mode=iframe'),
    } as never)) as { article: Record<string, unknown> };

    expect('content' in iframeLoaded.article).toBe(false);
    const queuedAi = db
      .prepare(
        "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-iframe-ai'",
      )
      .get() as { count: number };
    expect(queuedAi.count).toBe(1);
  });

  it('selects and serializes normalized article language and feed_language', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, language, created_at, updated_at)
       VALUES ('feed-lang-page', 'https://lang.example/feed.xml', 'Le Monde', 'fr-fr', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, language, fetched_at, created_at, updated_at)
       VALUES ('art-lang-explicit', 'feed-lang-page', 'https://lang.example/1', 'Bonjour', 'Resume', '<p>Contenu</p>', 'ja-jp', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, language, fetched_at, created_at, updated_at)
       VALUES ('art-lang-invalid', 'feed-lang-page', 'https://lang.example/2', 'Fallback', 'Resume', '<p>Contenu</p>', 'und', ?, ?, ?)`,
    ).run(now, now, now);

    const explicitLoaded = (await load({
      params: { id: 'art-lang-explicit' },
      locals: { sessionId: 'sess-lang' },
      url: new URL('http://localhost/articles/art-lang-explicit'),
    } as never)) as { article: Record<string, unknown> };
    expect(explicitLoaded.article.language).toBe('ja-JP');
    expect(explicitLoaded.article.feed_language).toBe('fr-FR');

    const invalidLoaded = (await load({
      params: { id: 'art-lang-invalid' },
      locals: { sessionId: 'sess-lang' },
      url: new URL('http://localhost/articles/art-lang-invalid'),
    } as never)) as { article: Record<string, unknown> };
    expect(invalidLoaded.article.language).toBeNull();
    expect(invalidLoaded.article.feed_language).toBe('fr-FR');
  });

  it('selects and serializes enclosure_url, enclosure_type, enclosure_kind, and enclosure_length', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('./+page.server.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, created_at, updated_at)
       VALUES ('feed-enc-page', 'https://podcast.example/feed.xml', 'Podcast', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, enclosure_url, enclosure_type, enclosure_kind, enclosure_length, enclosure_duration_seconds, fetched_at, created_at, updated_at)
       VALUES ('art-enc-audio', 'feed-enc-page', 'https://podcast.example/ep1', 'Episode 1', 'Show notes', '<p>Show notes</p>', 'https://cdn.podcast.example/ep1.mp3', 'audio/mpeg', 'audio', 15728640, 2520, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, enclosure_url, enclosure_type, enclosure_kind, fetched_at, created_at, updated_at)
       VALUES ('art-enc-stream', 'feed-enc-page', 'https://podcast.example/ep2', 'Episode 2', 'Stream notes', '<p>Stream</p>', 'https://example.org/stream/42', NULL, 'audio', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-enc-none', 'feed-enc-page', 'https://podcast.example/text', 'Text Post', 'Summary', '<p>Body</p>', ?, ?, ?)`,
    ).run(now, now, now);

    const withEnclosure = (await load({
      params: { id: 'art-enc-audio' },
      locals: { sessionId: 'sess-enc' },
      url: new URL('http://localhost/articles/art-enc-audio'),
    } as never)) as { article: Record<string, unknown> };
    expect(withEnclosure.article.enclosure_url).toBe(
      'https://cdn.podcast.example/ep1.mp3',
    );
    expect(withEnclosure.article.enclosure_type).toBe('audio/mpeg');
    expect(withEnclosure.article.enclosure_kind).toBe('audio');
    expect(withEnclosure.article.enclosure_length).toBe(15728640);
    expect(withEnclosure.article.enclosure_duration_seconds).toBe(2520);

    const withKindOnly = (await load({
      params: { id: 'art-enc-stream' },
      locals: { sessionId: 'sess-enc' },
      url: new URL('http://localhost/articles/art-enc-stream'),
    } as never)) as { article: Record<string, unknown> };
    expect(withKindOnly.article.enclosure_url).toBe(
      'https://example.org/stream/42',
    );
    expect(withKindOnly.article.enclosure_type).toBeNull();
    expect(withKindOnly.article.enclosure_kind).toBe('audio');
    expect(withKindOnly.article.enclosure_length).toBeNull();
    expect(withKindOnly.article.enclosure_duration_seconds).toBeNull();

    const withoutEnclosure = (await load({
      params: { id: 'art-enc-none' },
      locals: { sessionId: 'sess-enc' },
      url: new URL('http://localhost/articles/art-enc-none'),
    } as never)) as { article: Record<string, unknown> };
    expect(withoutEnclosure.article.enclosure_url).toBeNull();
    expect(withoutEnclosure.article.enclosure_type).toBeNull();
    expect(withoutEnclosure.article.enclosure_kind).toBeNull();
    expect(withoutEnclosure.article.enclosure_length).toBeNull();
    expect(withoutEnclosure.article.enclosure_duration_seconds).toBeNull();
  });

  it('preserves MRSS medium kind from parser through ingestion and reader load for extensionless URLs with missing or generic MIME', async () => {
    const dns = (await import('node:dns/promises')).default;
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { commitFetchedFeedResult } =
      await import('#lib/server/feed/ingester.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { resolveReaderEnclosure } = await import('#lib/utils/enclosure.ts');
    const { load } = await import('./+page.server.ts');

    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>MRSS Stream Podcast</title>
          <link>https://example.org/</link>
          <item>
            <guid>mrss-stream-no-mime</guid>
            <title>Extensionless Audio Without MIME</title>
            <link>https://example.org/posts/42</link>
            <description>Audio stream followed by MP3</description>
            <media:content url="https://example.org/stream/42" medium="audio" />
            <media:content url="https://example.org/fallback.mp3" type="audio/mpeg" />
          </item>
          <item>
            <guid>mrss-stream-generic-mime</guid>
            <title>Extensionless Video With Generic MIME</title>
            <link>https://example.org/posts/99</link>
            <description>Octet-stream with video medium hint</description>
            <media:content url="https://example.org/watch/99" type="application/octet-stream" medium="video" fileSize="8388608" />
          </item>
        </channel>
      </rss>`;

    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);
    let fetchResult: Awaited<ReturnType<typeof fetchFeed>>;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(rssXml, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
      ),
    );
    try {
      fetchResult = await fetchFeed('https://example.org/feed.xml');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchResult.success).toBe(true);

    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, created_at, updated_at)
       VALUES ('feed-mrss-e2e', 'https://example.org/feed.xml', 'MRSS Stream Podcast', 'rss', ?, ?)`,
    ).run(now, now);

    const committed = commitFetchedFeedResult({
      feedId: 'feed-mrss-e2e',
      fetchResult,
    });
    expect(committed.articlesNew).toBe(2);

    const rows = db
      .prepare('SELECT id, guid FROM articles WHERE feed_id = ? ORDER BY guid')
      .all('feed-mrss-e2e') as Array<{ id: string; guid: string }>;
    const noMimeId = rows.find((r) => r.guid === 'mrss-stream-no-mime')?.id;
    const genericId = rows.find(
      (r) => r.guid === 'mrss-stream-generic-mime',
    )?.id;
    expect(noMimeId).toBeTruthy();
    expect(genericId).toBeTruthy();

    const loadedNoMime = (await load({
      params: { id: noMimeId! },
      locals: { sessionId: 'sess-mrss-e2e' },
      url: new URL(`http://localhost/articles/${noMimeId!}`),
    } as never)) as {
      article: {
        enclosure_url?: string | null;
        enclosure_type?: string | null;
        enclosure_kind?: string | null;
        enclosure_length?: number | null;
      };
    };
    expect(resolveReaderEnclosure(loadedNoMime.article)).toEqual({
      url: 'https://example.org/stream/42',
      kind: 'audio',
      type: null,
      length: null,
    });

    const loadedGeneric = (await load({
      params: { id: genericId! },
      locals: { sessionId: 'sess-mrss-e2e' },
      url: new URL(`http://localhost/articles/${genericId!}`),
    } as never)) as {
      article: {
        enclosure_url?: string | null;
        enclosure_type?: string | null;
        enclosure_kind?: string | null;
        enclosure_length?: number | null;
      };
    };
    expect(resolveReaderEnclosure(loadedGeneric.article)).toEqual({
      url: 'https://example.org/watch/99',
      kind: 'video',
      type: 'application/octet-stream',
      length: 8388608,
    });
  });

  it('loads content_updated_at, revision_count, and latest_revision in reader payload', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { _buildClientArticlePayload, load } = await import('./+page.server');
    const db = getDb();
    const now = 1_770_100_000_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-rev-load', 'https://news.example/rss', 'News Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, content_updated_at, revision_count, state_version, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      'art-rev-load',
      'feed-rev-load',
      'https://news.example/developing',
      'Updated Developing Story',
      'Updated summary',
      '<p>Updated story body with new details.</p>',
      now + 20_000,
      2,
      now,
      now,
      now + 20_000,
    );
    db.prepare(
      `INSERT INTO article_revisions (id, article_id, title, summary, content, captured_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'rev-older',
      'art-rev-load',
      'Original Story',
      'Original summary',
      '<p>Original story body.</p>',
      now + 10_000,
    );
    db.prepare(
      `INSERT INTO article_revisions (id, article_id, title, summary, content, captured_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'rev-latest',
      'art-rev-load',
      'First Revision Story',
      'First revision summary',
      '<p>First revision body.</p>',
      now + 20_000,
    );

    const loaded = (await load({
      params: { id: 'art-rev-load' },
      locals: { sessionId: 'sess-rev' },
      url: new URL('http://localhost/articles/art-rev-load?mode=app'),
    } as never)) as {
      article: {
        content_updated_at: number | null;
        revision_count: number;
        latest_revision: {
          id: string;
          title: string;
          summary: string;
          content: string;
          captured_at: number;
        } | null;
      };
    };

    expect(loaded.article.content_updated_at).toBe(now + 20_000);
    expect(loaded.article.revision_count).toBe(2);
    expect(loaded.article.latest_revision).toEqual({
      id: 'rev-latest',
      title: 'First Revision Story',
      summary: 'First revision summary',
      content: '<p>First revision body.</p>',
      captured_at: now + 20_000,
    });

    // Content-disabled modes (iframe, proxy) must omit latest_revision so revision bodies are not serialized
    for (const disabledMode of ['iframe', 'proxy'] as const) {
      const disabledLoaded = (await load({
        params: { id: 'art-rev-load' },
        locals: { sessionId: 'sess-rev' },
        url: new URL(
          `http://localhost/articles/art-rev-load?mode=${disabledMode}`,
        ),
      } as never)) as {
        article: Record<string, unknown>;
        effectiveMode: string;
      };
      expect(disabledLoaded.effectiveMode).toBe(disabledMode);
      expect('content' in disabledLoaded.article).toBe(false);
      expect('latest_revision' in disabledLoaded.article).toBe(false);
      expect(disabledLoaded.article.content_updated_at).toBe(now + 20_000);
      expect(disabledLoaded.article.revision_count).toBe(2);

      const directDisabledPayload = _buildClientArticlePayload(
        {
          id: 'art-rev-load',
          feed_id: 'feed-rev-load',
          url: 'https://news.example/developing',
          title: 'Updated Developing Story',
          content: '<p>Updated story body with new details.</p>',
          content_updated_at: now + 20_000,
          revision_count: 2,
          latest_revision: {
            id: 'rev-latest',
            title: 'First Revision Story',
            summary: 'First revision summary',
            content: '<p>First revision body.</p>',
            captured_at: now + 20_000,
          },
        },
        disabledMode,
      );
      expect('content' in directDisabledPayload).toBe(false);
      expect('latest_revision' in directDisabledPayload).toBe(false);
      expect(directDisabledPayload.revision_count).toBe(2);
    }

    // Archive mode keeps includeContent = true so switching back to Feed HTML can still diff revisions
    const archiveLoaded = (await load({
      params: { id: 'art-rev-load' },
      locals: { sessionId: 'sess-rev' },
      url: new URL('http://localhost/articles/art-rev-load?mode=archive'),
    } as never)) as {
      article: {
        latest_revision: {
          id: string;
          content: string;
        } | null;
      };
    };
    expect(archiveLoaded.article.latest_revision?.id).toBe('rev-latest');
    expect(archiveLoaded.article.latest_revision?.content).toBe(
      '<p>First revision body.</p>',
    );

    const uneditedPayload = _buildClientArticlePayload(
      {
        id: 'art-clean',
        feed_id: 'feed-rev-load',
        url: 'https://news.example/clean',
        title: 'Clean Story',
        revision_count: 0,
        content_updated_at: null,
        latest_revision: null,
      },
      'app',
    );
    expect(uneditedPayload.revision_count).toBe(0);
    expect(uneditedPayload.content_updated_at).toBeNull();
    expect(uneditedPayload.latest_revision).toBeNull();
  });

  it('returns cross-feed canonical sibling coverage deduplicated per feed, excludes unavailable rows and feeds, and uses idx_articles_canonical_url', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load, _buildReaderSiblingCoverageSql } =
      await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    );
    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, external_url, comments_url, title, summary, content,
         read, hidden, published_at, fetched_at, state_version, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    );

    insertFeed.run(
      'feed-main',
      'https://blog.example/rss',
      'Main Blog',
      now,
      now,
    );
    insertFeed.run(
      'feed-hn',
      'https://news.ycombinator.com/rss',
      'Hacker News',
      now,
      now,
    );
    insertFeed.run(
      'feed-lobsters',
      'https://lobste.rs/rss',
      'Lobsters',
      now,
      now,
    );
    insertFeed.run(
      'feed-hidden',
      'https://hidden.example/rss',
      'Hidden Feed',
      now,
      now,
    );
    for (const [id, title] of [
      ['feed-disabled', 'Disabled Feed'],
      ['feed-global-hidden', 'Globally Excluded Feed'],
      ['feed-snoozed', 'Snoozed Feed'],
    ]) {
      insertFeed.run(id, `https://${id}.example/rss`, title, now, now);
    }
    db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
      'feed-disabled',
    );
    db.prepare('UPDATE feeds SET hide_globally = 1 WHERE id = ?').run(
      'feed-global-hidden',
    );
    db.prepare('UPDATE feeds SET snoozed_until = ? WHERE id = ?').run(
      now + 60_000,
      'feed-snoozed',
    );

    // Current article with tracking params & trailing slash
    insertArticle.run(
      'art-main',
      'feed-main',
      'https://Story.Example.com/deep-dive/?utm_source=rss#top',
      null,
      null,
      'Deep Dive into SQLite Indexes',
      'Summary',
      '<p>Full body</p>',
      0,
      0,
      now - 10_000,
      now - 10_000,
      now,
      now,
    );

    // Same-feed duplicate (must be excluded)
    insertArticle.run(
      'art-same-feed',
      'feed-main',
      'https://story.example.com/deep-dive',
      null,
      null,
      'Same Feed Copy',
      'Summary',
      '<p>Body</p>',
      0,
      0,
      now - 5_000,
      now - 5_000,
      now,
      now,
    );

    // Hidden sibling from another feed (must be excluded)
    insertArticle.run(
      'art-hidden-sib',
      'feed-hidden',
      'https://story.example.com/deep-dive',
      null,
      null,
      'Hidden Coverage',
      'Summary',
      '<p>Body</p>',
      0,
      1,
      now - 4_000,
      now - 4_000,
      now,
      now,
    );

    // Two rows from HN covering same canonical URL via external_url -> keep newest only
    insertArticle.run(
      'art-hn-older',
      'feed-hn',
      'https://news.ycombinator.com/item?id=1001',
      'https://story.example.com/deep-dive?ref=hn',
      'https://news.ycombinator.com/item?id=1001',
      'Older HN Submission',
      'Summary',
      '<p>Body</p>',
      0,
      0,
      now - 8_000,
      now - 8_000,
      now,
      now,
    );
    insertArticle.run(
      'art-hn-newer',
      'feed-hn',
      'https://news.ycombinator.com/item?id=1002',
      'https://story.example.com:443/feed/../deep-dive?utm_medium=social',
      'https://news.ycombinator.com/item?id=1002',
      'Newer HN Submission',
      'Summary',
      '<p>Body</p>',
      1,
      0,
      now - 2_000,
      now - 2_000,
      now,
      now,
    );

    // Lobsters sibling with no explicit comments_url but distinct aggregator url
    insertArticle.run(
      'art-lobsters',
      'feed-lobsters',
      'https://lobste.rs/s/abc123/deep_dive',
      'https://story.example.com/deep-dive/',
      null,
      'Lobsters Discussion',
      'Summary',
      '<p>Body</p>',
      0,
      0,
      now - 6_000,
      now - 6_000,
      now,
      now,
    );

    for (const [id, feedId, clearedAt, snoozedUntil] of [
      ['art-cleared', 'feed-hidden', now, null],
      ['art-snoozed', 'feed-hidden', null, now + 60_000],
      ['art-disabled-feed', 'feed-disabled', null, null],
      ['art-globally-hidden-feed', 'feed-global-hidden', null, null],
      ['art-snoozed-feed', 'feed-snoozed', null, null],
    ]) {
      insertArticle.run(
        id,
        feedId,
        'https://story.example.com/deep-dive',
        null,
        null,
        id,
        'Summary',
        '<p>Body</p>',
        0,
        0,
        now,
        now,
        now,
        now,
      );
      db.prepare(
        'UPDATE articles SET cleared_at = ?, snoozed_until = ? WHERE id = ?',
      ).run(clearedAt, snoozedUntil, id);
    }

    // A significant query parameter is a different story.
    insertArticle.run(
      'art-different-query',
      'feed-lobsters',
      'https://story.example.com/deep-dive?page=2',
      null,
      null,
      'Part 2',
      'Summary',
      '<p>Body</p>',
      0,
      0,
      now - 1_000,
      now - 1_000,
      now,
      now,
    );

    // Unrelated article with no siblings
    insertArticle.run(
      'art-solo',
      'feed-main',
      'https://story.example.com/solo-story',
      null,
      null,
      'Solo Story',
      'Summary',
      '<p>Body</p>',
      0,
      0,
      now - 3_000,
      now - 3_000,
      now,
      now,
    );

    const loaded = (await load({
      params: { id: 'art-main' },
      locals: { sessionId: 'sess-sib' },
      url: new URL('http://localhost/articles/art-main'),
    } as never)) as {
      siblingCoverage: Array<{
        id: string;
        feed_id: string;
        feed_title: string;
        title: string;
        read: boolean;
        published_at: number | null;
        comments_url: string | null;
      }>;
    };

    expect(loaded.siblingCoverage).toEqual([
      {
        id: 'art-hn-newer',
        feed_id: 'feed-hn',
        feed_title: 'Hacker News',
        title: 'Newer HN Submission',
        read: true,
        published_at: now - 2_000,
        comments_url: 'https://news.ycombinator.com/item?id=1002',
      },
      {
        id: 'art-lobsters',
        feed_id: 'feed-lobsters',
        feed_title: 'Lobsters',
        title: 'Lobsters Discussion',
        read: false,
        published_at: now - 6_000,
        comments_url: 'https://lobste.rs/s/abc123/deep_dive',
      },
    ]);

    const soloLoaded = (await load({
      params: { id: 'art-solo' },
      locals: { sessionId: 'sess-sib' },
      url: new URL('http://localhost/articles/art-solo'),
    } as never)) as {
      siblingCoverage: unknown[];
    };
    expect(soloLoaded.siblingCoverage).toEqual([]);

    // Add 12 more distinct feeds covering the same story to verify bounded limit (10)
    for (let i = 0; i < 12; i += 1) {
      const feedId = `feed-extra-${i}`;
      insertFeed.run(
        feedId,
        `https://extra-${i}.example/rss`,
        `Extra Feed ${i}`,
        now,
        now,
      );
      insertArticle.run(
        `art-extra-${i}`,
        feedId,
        'https://story.example.com/deep-dive',
        null,
        null,
        `Extra Story ${i}`,
        'Summary',
        '<p>Body</p>',
        0,
        0,
        now - 20_000 - i * 1_000,
        now - 20_000 - i * 1_000,
        now,
        now,
      );
    }

    const boundedLoaded = (await load({
      params: { id: 'art-main' },
      locals: { sessionId: 'sess-sib' },
      url: new URL('http://localhost/articles/art-main'),
    } as never)) as {
      siblingCoverage: Array<{ id: string }>;
    };
    expect(boundedLoaded.siblingCoverage).toHaveLength(10);

    // Insert distinct background articles so ANALYZE reflects realistic selectivity
    for (let i = 0; i < 60; i += 1) {
      insertArticle.run(
        `art-bg-${i}`,
        'feed-main',
        `https://other.example.com/post-${i}`,
        null,
        null,
        `Background Post ${i}`,
        'Summary',
        '<p>Body</p>',
        0,
        0,
        now - 100_000 - i * 1_000,
        now - 100_000 - i * 1_000,
        now,
        now,
      );
    }

    // Verify EXPLAIN QUERY PLAN uses idx_articles_canonical_url
    db.exec('ANALYZE');
    const plan = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${_buildReaderSiblingCoverageSql()}`)
        .all(
          'url:https://story.example.com/deep-dive',
          'art-main',
          'feed-main',
          now,
          now,
        ) as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join(' | ');
    expect(plan).toContain('idx_articles_canonical_url');
  });

  it('applies url_rewrite_rules in SSR mode=archive and flags archiveFailed when rewrite is SSRF-blocked', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { load } = await import('./+page.server');
    const db = testDb.db;
    const now = Date.now();
    const archiveSpy = vi.spyOn(archiveMod, 'fetchArchivedArticle');

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, url_rewrite_rules, created_at, updated_at)
       VALUES
         ('feed-ssr-arch-rw', 'https://www.npr.org/rss', 'NPR SSR', 1, 'rewrite("^https://www\\\\.npr\\\\.org/(.+)$"|"https://text.npr.org/$1")', ?, ?),
         ('feed-ssr-arch-ssrf', 'https://ssrf.example/rss', 'SSRF SSR', 1, 'rewrite("^https://ssrf\\\\.example/(.+)$"|"http://127.0.0.1/$1")', ?, ?)`,
    ).run(now, now, now, now);

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES
         ('art-ssr-arch-rw', 'feed-ssr-arch-rw', 'https://www.npr.org/2026/ssr-story', 'NPR SSR Story', 'Summary', '<p>Summary</p>', ?, ?, ?),
         ('art-ssr-arch-ssrf', 'feed-ssr-arch-ssrf', 'https://ssrf.example/admin', 'SSRF SSR Story', 'Summary', '<p>Summary</p>', ?, ?, ?)`,
    ).run(now, now, now, now, now, now);

    try {
      archiveSpy.mockResolvedValueOnce({
        archiveUrl:
          'https://archive.is/newest/https://text.npr.org/2026/ssr-story',
        title: 'NPR SSR Story',
        content: '<p>Full rewritten SSR archive snapshot body.</p>',
      });

      const okLoaded = (await load({
        params: { id: 'art-ssr-arch-rw' },
        locals: { sessionId: 'sess-arch-rw' },
        url: new URL('http://localhost/articles/art-ssr-arch-rw?mode=archive'),
      } as never)) as {
        archiveFailed: boolean;
        article: { archive_content?: string; archive_url?: string };
      };
      expect(okLoaded.archiveFailed).toBe(false);
      expect(archiveSpy).toHaveBeenCalledWith(
        'https://text.npr.org/2026/ssr-story',
        'NPR SSR Story',
        undefined,
      );
      expect(okLoaded.article.archive_content).toContain(
        'Full rewritten SSR archive snapshot body.',
      );

      archiveSpy.mockClear();
      const ssrfLoaded = (await load({
        params: { id: 'art-ssr-arch-ssrf' },
        locals: { sessionId: 'sess-arch-rw' },
        url: new URL(
          'http://localhost/articles/art-ssr-arch-ssrf?mode=archive',
        ),
      } as never)) as { archiveFailed: boolean };
      expect(ssrfLoaded.archiveFailed).toBe(true);
      expect(archiveSpy).not.toHaveBeenCalled();
    } finally {
      archiveSpy.mockRestore();
    }
  });
});
