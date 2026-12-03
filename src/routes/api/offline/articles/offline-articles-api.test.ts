import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { GET } from './+server';

describe('GET /api/offline/articles', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-offline-articles-api-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('includes categories, feed_category, feed_enabled, and rejected metadata in offline snapshots', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, site_url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-1',
      'https://example.com/rss.xml',
      'https://example.com',
      'Example Engineering',
      'Systems',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, author, summary, content, categories,
        published_at, fetched_at, created_at, updated_at, read, saved, hidden, rejected, thumbs_down
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'unread-1',
      'feed-1',
      'guid-unread-1',
      'https://example.com/unread-1',
      'Unread Systems Article',
      'Ada',
      'Short summary',
      '<p>Body</p>',
      '["distributed","consensus"]',
      now - 1000,
      now,
      now,
      now,
      0,
      0,
      0,
      0,
      0,
    );

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, author, summary, content, categories,
        published_at, fetched_at, created_at, updated_at, read, saved, hidden, rejected, thumbs_down
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'saved-rejected-1',
      'feed-1',
      'guid-saved-1',
      'https://example.com/saved-1',
      'Saved Bookmark With Metadata',
      'Grace',
      'Saved summary',
      '<p>Saved body</p>',
      '["compilers"]',
      now - 2000,
      now,
      now,
      now,
      1,
      1,
      1,
      1,
      0,
    );

    const response = await GET({
      locals: { sessionId: 'sess-1' },
    } as unknown as Parameters<typeof GET>[0]);

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      articles: Array<Record<string, unknown>>;
      savedArticles: Array<Record<string, unknown>>;
      historyArticles: Array<Record<string, unknown>>;
    };

    expect(payload.articles).toHaveLength(1);
    expect(payload.articles[0]).toMatchObject({
      id: 'unread-1',
      categories: '["distributed","consensus"]',
      feed_category: 'Systems',
      rejected: 0,
    });

    expect(payload.savedArticles).toHaveLength(1);
    expect(payload.savedArticles[0]).toMatchObject({
      id: 'saved-rejected-1',
      categories: '["compilers"]',
      feed_category: 'Systems',
      rejected: 1,
    });
    expect(payload.historyArticles).toEqual([]);
  });
});
