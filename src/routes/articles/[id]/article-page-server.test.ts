import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { createSavedSearch } from '#lib/server/saved-searches.ts';
import { load as loadLayout } from '../../+layout.server';
import { load } from './+page.server';

describe('/articles/[id]/+page.server load', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-article-load-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('signals markedReadOnOpen when opening an unread article transitions it to read and updates layout unread counts', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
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
