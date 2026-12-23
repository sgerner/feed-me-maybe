import Database from 'better-sqlite3';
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
import { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import * as networkMod from '#lib/server/network.ts';
import { ingestFeed } from '#lib/server/feed/ingester.ts';
import { exportOpml } from '#lib/server/opml.ts';
import { getPollableFeeds } from '#lib/server/poller.ts';
import { buildGlobalStreamFilter } from '#lib/server/ranking.ts';
import {
  getOrCreateSavedPagesFeed,
  SAVED_PAGES_FEED_TITLE,
  SAVED_PAGES_FEED_URL,
  SAVED_PAGES_SOURCE_TYPE,
  saveWebPageByUrl,
} from '#lib/server/saved-pages.ts';
import { load as loadLayout } from '../../routes/+layout.server';
import { GET as getFeedsApi } from '../../routes/api/feeds/+server';
import {
  DELETE as deleteFeedApi,
  GET as getFeedApi,
  PATCH as patchFeedApi,
} from '../../routes/api/feeds/[id]/+server';
import { POST as postClearFeedApi } from '../../routes/api/feeds/[id]/clear/+server';
import { POST as postDiscoverReplacementApi } from '../../routes/api/feeds/[id]/discover-replacement/+server';
import { POST as postPreviewSelectorApi } from '../../routes/api/feeds/[id]/preview-selector/+server';
import {
  GET as getRefreshFeedApi,
  POST as postRefreshFeedApi,
} from '../../routes/api/feeds/[id]/refresh/+server';
import { POST as postTestFeedApi } from '../../routes/api/feeds/[id]/test/+server';
import { POST as postBatchFeedsApi } from '../../routes/api/feeds/batch/+server';
import { load as loadFeedsPage } from '../../routes/feeds/+page.server';
import { load as loadFeedDetailPage } from '../../routes/feeds/[id]/+page.server';
import { load as loadStatusPage } from '../../routes/settings/status/+page.server';

describe('hidden saved_pages virtual feed', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-saved-pages-');
  });

  beforeEach(() => {
    testDb.reset();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('lazily creates one hidden virtual feed row and returns it idempotently', () => {
    const db = getDb();
    const first = getOrCreateSavedPagesFeed(db, 1_700_000_000_000);
    const second = getOrCreateSavedPagesFeed(db, 1_700_000_005_000);

    expect(second.id).toBe(first.id);
    expect(first.source_type).toBe(SAVED_PAGES_SOURCE_TYPE);
    expect(first.url).toBe(SAVED_PAGES_FEED_URL);
    expect(first.title).toBe(SAVED_PAGES_FEED_TITLE);
    expect(first.enabled).toBe(0);
    expect(first.hide_globally).toBe(1);

    const countRow = db
      .prepare('SELECT COUNT(*) AS count FROM feeds')
      .get() as { count: number };
    expect(countRow.count).toBe(1);
  });

  it('excludes saved_pages from /feeds, GET /api/feeds, layout sidebar/counts/setupComplete, status, OPML, poller, and global streams', async () => {
    const db = getDb();
    const now = 1_700_000_000_000;
    const virtualFeed = getOrCreateSavedPagesFeed(db, now);

    // Insert a saved article under the virtual feed.
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, saved, saved_at, read, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 1, ?, 0, ?, ?, ?)`,
    ).run(
      'saved-page-1',
      virtualFeed.id,
      'https://example.com/standalone-page',
      'Standalone Page',
      now,
      now,
      now,
      now,
    );

    // With ONLY the virtual feed present, setupComplete must still be false and counts must be 0.
    const layoutEmpty = (await loadLayout({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as unknown as Parameters<typeof loadLayout>[0])) as {
      feeds: Array<{ id: string }>;
      totalFeeds: number;
      pausedFeeds: number;
      setupComplete: boolean;
    };
    expect(layoutEmpty.feeds).toEqual([]);
    expect(layoutEmpty.totalFeeds).toBe(0);
    expect(layoutEmpty.pausedFeeds).toBe(0);
    expect(layoutEmpty.setupComplete).toBe(false);

    // Now add a real RSS feed (with one already-read article) and verify only the real feed appears everywhere.
    db.prepare(
      `INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      'rss-feed-1',
      'https://blog.example.com/rss.xml',
      'Real Blog',
      'Tech',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, saved, read, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?)`,
    ).run(
      'rss-art-read-1',
      'rss-feed-1',
      'https://blog.example.com/post-1',
      'Read Post',
      now,
      now,
      now,
    );

    const feedsPage = (await loadFeedsPage({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/feeds'),
    } as unknown as Parameters<typeof loadFeedsPage>[0])) as {
      feeds: Array<{ id: string; url: string }>;
    };
    expect(feedsPage.feeds.map((f) => f.id)).toEqual(['rss-feed-1']);

    const apiResponse = await getFeedsApi({
      locals: { sessionId: 'sess-1' },
    } as unknown as Parameters<typeof getFeedsApi>[0]);
    expect(apiResponse.status).toBe(200);
    const apiBody = (await apiResponse.json()) as {
      feeds: Array<{ id: string }>;
      totalUnread: number;
    };
    expect(apiBody.feeds.map((f) => f.id)).toEqual(['rss-feed-1']);
    expect(apiBody.totalUnread).toBe(0);

    const layoutWithRss = (await loadLayout({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/'),
    } as unknown as Parameters<typeof loadLayout>[0])) as {
      feeds: Array<{ id: string }>;
      totalFeeds: number;
      pausedFeeds: number;
      setupComplete: boolean;
    };
    expect(layoutWithRss.feeds.map((f) => f.id)).toEqual(['rss-feed-1']);
    expect(layoutWithRss.totalFeeds).toBe(1);
    expect(layoutWithRss.pausedFeeds).toBe(0);
    expect(layoutWithRss.setupComplete).toBe(true);

    const statusData = (await loadStatusPage({
      locals: { sessionId: 'sess-1' },
    } as unknown as Parameters<typeof loadStatusPage>[0])) as {
      feedCount: number;
    };
    expect(statusData.feedCount).toBe(1);

    // OPML export excludes the virtual feed even when exporting all or passing its id explicitly.
    const opmlAll = exportOpml({ status: 'all' });
    expect(opmlAll).toContain('https://blog.example.com/rss.xml');
    expect(opmlAll).not.toContain(SAVED_PAGES_FEED_URL);
    expect(opmlAll).not.toContain(SAVED_PAGES_FEED_TITLE);

    const opmlExplicit = exportOpml({ feedIds: [virtualFeed.id] });
    expect(opmlExplicit).not.toContain(SAVED_PAGES_FEED_URL);

    // Poller query (enabled = 1) excludes virtual feed.
    const pollable = db
      .prepare(
        "SELECT id FROM feeds WHERE enabled = 1 AND COALESCE(poll_suspended_reason, '') = ''",
      )
      .all() as Array<{ id: string }>;
    expect(pollable.map((r) => r.id)).toEqual(['rss-feed-1']);

    // Global ranked stream filter excludes virtual feed articles.
    const globalFilter = buildGlobalStreamFilter();
    const globalRows = db
      .prepare(
        `SELECT a.id
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE ${globalFilter.whereClause}`,
      )
      .all(...globalFilter.params) as Array<{ id: string }>;
    expect(globalRows.map((r) => r.id)).toEqual(['rss-art-read-1']);
  });

  it('returns complete OfflineArticle metadata and computes reading_time_minutes for newly saved web pages', async () => {
    const db = getDb();
    const now = 1_710_000_050_000;
    const longParagraph = Array.from(
      { length: 260 },
      (_, idx) => `word${idx}`,
    ).join(' ');
    const html = `<!doctype html>
      <html>
        <head><title>Long Offline Guide</title></head>
        <body>
          <article>
            <h1>Long Offline Guide</h1>
            <p>${longParagraph}</p>
          </article>
        </body>
      </html>`;

    vi.spyOn(networkMod, 'fetchSafe').mockResolvedValueOnce({
      response: new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
      finalUrl: 'https://example.com/long-offline-guide',
      permanentRedirect: false,
    });

    const result = await saveWebPageByUrl(
      'https://example.com/long-offline-guide',
      { db, now },
    );

    expect(result.alreadyExisted).toBe(false);
    expect(result.article.saved_at).toBe(now);
    expect(result.article.body_origin).toBe('crawled');
    expect(result.article.feed_hide_globally).toBe(1);
    expect(result.article.reading_time_minutes).toBe(2);

    const persisted = db
      .prepare(
        'SELECT saved_at, body_origin, reading_time_minutes FROM articles WHERE id = ?',
      )
      .get(result.article.id) as {
      saved_at: number | null;
      body_origin: string | null;
      reading_time_minutes: number | null;
    };
    expect(persisted).toEqual({
      saved_at: now,
      body_origin: 'crawled',
      reading_time_minutes: 2,
    });
  });

  it('returns updated saved_at and complete metadata when re-saving an existing article', async () => {
    const db = getDb();
    const earlier = 1_710_000_000_000;
    const later = 1_710_000_080_000;
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, hide_globally, created_at, updated_at)
       VALUES ('rss-meta-1', 'https://blog.example.com/rss.xml', 'Meta Blog', 1, 0, ?, ?)`,
    ).run(earlier, earlier);
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, content, body_origin, reading_time_minutes,
         saved, saved_at, read, fetched_at, created_at, updated_at
       ) VALUES (
         'rss-meta-art-1', 'rss-meta-1', 'https://blog.example.com/existing-post',
         'Existing Post', '<p>Full body</p>', 'full', 4,
         1, ?, 0, ?, ?, ?
       )`,
    ).run(earlier, earlier, earlier, earlier);

    const fetchSpy = vi.spyOn(networkMod, 'fetchSafe');
    const result = await saveWebPageByUrl(
      'https://blog.example.com/existing-post?utm_source=share',
      { db, now: later },
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.alreadyExisted).toBe(true);
    expect(result.article.id).toBe('rss-meta-art-1');
    expect(result.article.saved_at).toBe(later);
    expect(result.article.body_origin).toBe('full');
    expect(result.article.feed_hide_globally).toBe(0);
    expect(result.article.reading_time_minutes).toBe(4);
  });

  it('supports legacy SQLite databases without articles.reading_time_minutes', async () => {
    const legacyDb = new Database(':memory:');
    try {
      legacyDb.exec(`
        CREATE TABLE app_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE article_state_history (
          operation_id TEXT PRIMARY KEY,
          created_at INTEGER,
          undone_at INTEGER
        );
        CREATE TABLE user_interactions (
          id INTEGER PRIMARY KEY AUTOINCREMENT
        );
        CREATE TABLE article_score_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT
        );
        CREATE TABLE feeds (
          id TEXT PRIMARY KEY,
          url TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          site_url TEXT,
          category TEXT,
          open_mode TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          hide_globally INTEGER NOT NULL DEFAULT 0,
          source_type TEXT DEFAULT 'rss',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE articles (
          id TEXT PRIMARY KEY,
          feed_id TEXT NOT NULL,
          guid TEXT,
          url TEXT NOT NULL,
          external_url TEXT,
          comments_url TEXT,
          title TEXT NOT NULL,
          normalized_title TEXT,
          author TEXT,
          categories TEXT,
          summary TEXT,
          content TEXT,
          body_origin TEXT,
          image_url TEXT,
          published_at INTEGER,
          fetched_at INTEGER NOT NULL,
          read INTEGER NOT NULL DEFAULT 0,
          read_at INTEGER,
          saved INTEGER NOT NULL DEFAULT 0,
          saved_at INTEGER,
          hidden INTEGER NOT NULL DEFAULT 0,
          rejected INTEGER NOT NULL DEFAULT 0,
          thumbs_up INTEGER NOT NULL DEFAULT 0,
          boosted INTEGER NOT NULL DEFAULT 0,
          thumbs_down INTEGER NOT NULL DEFAULT 0,
          cleared_at INTEGER,
          heuristic_score REAL,
          combined_score REAL,
          reading_progress_ratio REAL,
          reading_checkpoint_heading_id TEXT,
          reading_checkpoint_heading_text TEXT,
          reading_checkpoint_updated_at INTEGER,
          state_version INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);

      const now = 1_710_000_090_000;
      const html = `<!doctype html>
        <html>
          <head><title>Legacy Schema Page</title></head>
          <body>
            <article>
              <h1>Legacy Schema Page</h1>
              <p>${Array.from({ length: 120 }, (_, idx) => `legacy${idx}`).join(' ')}</p>
            </article>
          </body>
        </html>`;

      vi.spyOn(networkMod, 'fetchSafe').mockResolvedValueOnce({
        response: new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
        finalUrl: 'https://example.com/legacy-schema-page',
        permanentRedirect: false,
      });

      const result = await saveWebPageByUrl(
        'https://example.com/legacy-schema-page',
        { db: legacyDb, now },
      );

      expect(result.alreadyExisted).toBe(false);
      expect(result.article.saved_at).toBe(now);
      expect(result.article.body_origin).toBe('crawled');
      expect(result.article.feed_hide_globally).toBe(1);
      expect(result.article.reading_time_minutes).toBeNull();
    } finally {
      legacyDb.close();
    }
  });

  it('rejects /feeds/[id] load and single-feed + per-feed action endpoints for saved_pages while keeping saved articles intact', async () => {
    const db = getDb();
    const now = 1_700_000_000_000;
    const virtualFeed = getOrCreateSavedPagesFeed(db, now);

    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, saved, saved_at, read, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 1, ?, 0, ?, ?, ?)`,
    ).run(
      'saved-page-1',
      virtualFeed.id,
      'https://example.com/standalone-page',
      'Standalone Page',
      now,
      now,
      now,
      now,
    );

    const authLocals = { sessionId: 'sess-1' };
    const makeJsonRequest = (body: Record<string, unknown>) =>
      new Request('http://localhost/api/feeds/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    // /feeds/[id] page load throws 404
    await expect(
      loadFeedDetailPage({
        locals: authLocals,
        params: { id: virtualFeed.id },
        url: new URL(`http://localhost/feeds/${virtualFeed.id}`),
      } as unknown as Parameters<typeof loadFeedDetailPage>[0]),
    ).rejects.toMatchObject({ status: 404 });

    // GET /api/feeds/[id] -> 404
    const getRes = await getFeedApi({
      locals: authLocals,
      params: { id: virtualFeed.id },
    } as unknown as Parameters<typeof getFeedApi>[0]);
    expect(getRes.status).toBe(404);

    // PATCH /api/feeds/[id] -> 404 and row remains unchanged
    const patchRes = await patchFeedApi({
      locals: authLocals,
      params: { id: virtualFeed.id },
      request: new Request(`http://localhost/api/feeds/${virtualFeed.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, hide_globally: false }),
      }),
    } as unknown as Parameters<typeof patchFeedApi>[0]);
    expect(patchRes.status).toBe(404);

    // DELETE /api/feeds/[id] -> 404 and virtual feed + saved article remain intact
    const deleteRes = await deleteFeedApi({
      locals: authLocals,
      params: { id: virtualFeed.id },
    } as unknown as Parameters<typeof deleteFeedApi>[0]);
    expect(deleteRes.status).toBe(404);

    // Per-feed helper endpoints -> 404
    const clearRes = await postClearFeedApi({
      locals: authLocals,
      params: { id: virtualFeed.id },
    } as unknown as Parameters<typeof postClearFeedApi>[0]);
    expect(clearRes.status).toBe(404);

    const getRefreshRes = await getRefreshFeedApi({
      locals: authLocals,
      params: { id: virtualFeed.id },
      url: new URL(`http://localhost/api/feeds/${virtualFeed.id}/refresh`),
    } as unknown as Parameters<typeof getRefreshFeedApi>[0]);
    expect(getRefreshRes.status).toBe(404);

    const postRefreshRes = await postRefreshFeedApi({
      locals: authLocals,
      params: { id: virtualFeed.id },
      request: makeJsonRequest({ force: true }),
    } as unknown as Parameters<typeof postRefreshFeedApi>[0]);
    expect(postRefreshRes.status).toBe(404);

    const discoverRes = await postDiscoverReplacementApi({
      locals: authLocals,
      params: { id: virtualFeed.id },
    } as unknown as Parameters<typeof postDiscoverReplacementApi>[0]);
    expect(discoverRes.status).toBe(404);

    const previewRes = await postPreviewSelectorApi({
      locals: authLocals,
      params: { id: virtualFeed.id },
      request: makeJsonRequest({ css_selector: 'article' }),
    } as unknown as Parameters<typeof postPreviewSelectorApi>[0]);
    expect(previewRes.status).toBe(404);

    const testRes = await postTestFeedApi({
      locals: authLocals,
      params: { id: virtualFeed.id },
      request: makeJsonRequest({}),
    } as unknown as Parameters<typeof postTestFeedApi>[0]);
    expect(testRes.status).toBe(404);

    // Verify virtual feed and standalone saved article were not modified or deleted
    const feedRow = db
      .prepare('SELECT id, enabled, hide_globally FROM feeds WHERE id = ?')
      .get(virtualFeed.id) as
      { id: string; enabled: number; hide_globally: number } | undefined;
    expect(feedRow).toEqual({
      id: virtualFeed.id,
      enabled: 0,
      hide_globally: 1,
    });
    const savedArticle = db
      .prepare('SELECT id, saved, cleared_at FROM articles WHERE id = ?')
      .get('saved-page-1') as
      { id: string; saved: number; cleared_at: number | null } | undefined;
    expect(savedArticle).toEqual({
      id: 'saved-page-1',
      saved: 1,
      cleared_at: null,
    });
  });

  it('skips saved_pages in batch actions (both virtual-only and mixed batches) while processing real feeds', async () => {
    const db = getDb();
    const now = 1_700_000_000_000;
    const virtualFeed = getOrCreateSavedPagesFeed(db, now);

    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, saved, saved_at, read, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 1, ?, 0, ?, ?, ?)`,
    ).run(
      'saved-page-batch-1',
      virtualFeed.id,
      'https://example.com/standalone-batch',
      'Standalone Batch Page',
      now,
      now,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).run(
      'rss-feed-batch-1',
      'https://blog.example.com/batch.xml',
      'Batch Blog',
      'OldCat',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, saved, read, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?)`,
    ).run(
      'rss-art-batch-1',
      'rss-feed-batch-1',
      'https://blog.example.com/batch-post',
      'Batch Post',
      now,
      now,
      now,
    );

    const runBatch = async (payload: Record<string, unknown>) => {
      const res = await postBatchFeedsApi({
        locals: { sessionId: 'sess-1' },
        request: new Request('http://localhost/api/feeds/batch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      } as unknown as Parameters<typeof postBatchFeedsApi>[0]);
      expect(res.status).toBe(200);
      return (await res.json()) as {
        success: boolean;
        updated: number;
        queued?: number;
        deletedArticleIds?: string[];
      };
    };

    // Virtual-only batch actions are all no-ops
    for (const action of [
      'enable',
      'retry',
      'refresh',
      'disable',
      'set_category',
      'delete',
    ] as const) {
      const body = await runBatch({
        action,
        feedIds: [virtualFeed.id],
        ...(action === 'set_category' ? { category: 'News' } : {}),
      });
      expect(body.updated).toBe(0);
      if (action === 'retry' || action === 'refresh') {
        expect(body.queued).toBe(0);
      }
      if (action === 'delete') {
        expect(body.deletedArticleIds).toEqual([]);
      }
    }

    // Mixed batch: enable processes real feed, skips virtual feed
    const enableMixed = await runBatch({
      action: 'enable',
      feedIds: ['rss-feed-batch-1', virtualFeed.id],
    });
    expect(enableMixed.updated).toBe(1);
    expect(
      (
        db
          .prepare('SELECT enabled FROM feeds WHERE id = ?')
          .get('rss-feed-batch-1') as { enabled: number }
      ).enabled,
    ).toBe(1);
    expect(
      (
        db
          .prepare('SELECT enabled FROM feeds WHERE id = ?')
          .get(virtualFeed.id) as { enabled: number }
      ).enabled,
    ).toBe(0);

    // Mixed batch: set_category updates real feed only
    const categoryMixed = await runBatch({
      action: 'set_category',
      feedIds: ['rss-feed-batch-1', virtualFeed.id],
      category: 'Tech',
    });
    expect(categoryMixed.updated).toBe(1);
    expect(
      (
        db
          .prepare('SELECT category FROM feeds WHERE id = ?')
          .get('rss-feed-batch-1') as { category: string }
      ).category,
    ).toBe('Tech');
    expect(
      (
        db
          .prepare('SELECT category FROM feeds WHERE id = ?')
          .get(virtualFeed.id) as { category: string | null }
      ).category,
    ).toBe('');

    // Mixed batch: retry / refresh / disable process real feed only
    const retryMixed = await runBatch({
      action: 'retry',
      feedIds: ['rss-feed-batch-1', virtualFeed.id],
    });
    expect(retryMixed.updated).toBe(1);

    const refreshMixed = await runBatch({
      action: 'refresh',
      feedIds: ['rss-feed-batch-1', virtualFeed.id],
    });
    expect(refreshMixed.updated).toBe(1);

    const disableMixed = await runBatch({
      action: 'disable',
      feedIds: ['rss-feed-batch-1', virtualFeed.id],
    });
    expect(disableMixed.updated).toBe(1);

    // Mixed batch: delete deletes real feed + its article, keeps virtual feed + saved page intact
    const deleteMixed = await runBatch({
      action: 'delete',
      feedIds: ['rss-feed-batch-1', virtualFeed.id],
    });
    expect(deleteMixed.updated).toBe(1);
    expect(deleteMixed.deletedArticleIds).toEqual(['rss-art-batch-1']);
    expect(
      db.prepare('SELECT id FROM feeds WHERE id = ?').get('rss-feed-batch-1'),
    ).toBeUndefined();
    expect(
      db.prepare('SELECT id FROM feeds WHERE id = ?').get(virtualFeed.id),
    ).toBeDefined();
    expect(
      db
        .prepare('SELECT id FROM articles WHERE id = ?')
        .get('saved-page-batch-1'),
    ).toBeDefined();
  });

  it('excludes saved_pages from getPollableFeeds, ingestFeed, and /settings/status even if enabled or errored in DB', async () => {
    const db = getDb();
    const now = 1_700_000_000_000;
    const virtualFeed = getOrCreateSavedPagesFeed(db, now);

    // Simulate a legacy DB where saved_pages was mutated to enabled = 1 with errors.
    db.prepare(
      `UPDATE feeds
       SET enabled = 1,
           error_count = 3,
           last_error = 'Invalid URL',
           last_fetch_status = 'error'
       WHERE id = ?`,
    ).run(virtualFeed.id);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, error_count, last_error, last_fetch_status, created_at, updated_at)
       VALUES (?, ?, ?, 1, 2, 'Timeout', 'error', ?, ?)`,
    ).run(
      'rss-feed-failing',
      'https://blog.example.com/failing.xml',
      'Failing Blog',
      now,
      now,
    );

    // getPollableFeeds must skip the virtual feed even when enabled = 1
    expect(getPollableFeeds().map((f) => f.id)).toEqual(['rss-feed-failing']);

    // ingestFeed must refuse to ingest the virtual feed
    const ingestResult = await ingestFeed({
      feedId: virtualFeed.id,
      now,
    });
    expect(ingestResult.success).toBe(false);
    expect(ingestResult.error).toBe('Feed not found');

    // /settings/status failingFeeds must exclude the virtual feed
    const statusFailing = (await loadStatusPage({
      locals: { sessionId: 'sess-1' },
    } as unknown as Parameters<typeof loadStatusPage>[0])) as {
      failingFeeds: Array<{ id: string }>;
      suspendedFeeds: Array<{ id: string }>;
    };
    expect(statusFailing.failingFeeds.map((f) => f.id)).toEqual([
      'rss-feed-failing',
    ]);
    expect(statusFailing.suspendedFeeds).toEqual([]);

    // Also verify suspendedFeeds excludes the virtual feed if poll_suspended_reason is set
    db.prepare(
      `UPDATE feeds SET poll_suspended_reason = 'error_limit' WHERE id = ?`,
    ).run(virtualFeed.id);
    const statusSuspended = (await loadStatusPage({
      locals: { sessionId: 'sess-1' },
    } as unknown as Parameters<typeof loadStatusPage>[0])) as {
      suspendedFeeds: Array<{ id: string }>;
    };
    expect(statusSuspended.suspendedFeeds).toEqual([]);
  });
});
