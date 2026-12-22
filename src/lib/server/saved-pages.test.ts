import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { exportOpml } from '#lib/server/opml.ts';
import { buildGlobalStreamFilter } from '#lib/server/ranking.ts';
import {
  getOrCreateSavedPagesFeed,
  SAVED_PAGES_FEED_TITLE,
  SAVED_PAGES_FEED_URL,
  SAVED_PAGES_SOURCE_TYPE,
} from '#lib/server/saved-pages.ts';
import { load as loadLayout } from '../../routes/+layout.server';
import { GET as getFeedsApi } from '../../routes/api/feeds/+server';
import { load as loadFeedsPage } from '../../routes/feeds/+page.server';
import { load as loadStatusPage } from '../../routes/settings/status/+page.server';

describe('hidden saved_pages virtual feed', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-saved-pages-');
  });

  beforeEach(() => {
    testDb.reset();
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
});
