import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { applySettingsMutation } from '#lib/server/settings.ts';
import { load } from './+page.server.ts';

describe('/feeds/[id] server loader default_sort precedence', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-feed-page-loader-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  beforeEach(() => {
    testDb.reset();
    applySettingsMutation(
      'stream_defaults',
      JSON.stringify({ sort: 'ranked', feedFilter: 'all' }),
    );
  });

  async function callLoad(feedId: string, query = '') {
    return (await load({
      locals: { sessionId: 'sess-1' },
      params: { id: feedId },
      url: new URL(`http://localhost/feeds/${feedId}${query}`),
    } as Parameters<typeof load>[0])) as {
      sort: string;
      feed: { default_sort: string | null; next_page_url: string | null };
      articles: Array<{ id: string; title: string }>;
    };
  }

  it('uses feed default_sort when set and no ?sort= query parameter is present', async () => {
    const now = Date.now();
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-serial',
      title: 'Webcomic Serial',
      defaultSort: 'oldest',
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-ep-1',
      feedId,
      title: 'Episode 1',
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
    });
    insertTestArticle(testDb.db, {
      id: 'art-ep-2',
      feedId,
      title: 'Episode 2',
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
    });

    const data = await callLoad(feedId);
    expect(data.sort).toBe('oldest');
    expect(data.feed.default_sort).toBe('oldest');
    expect(data.articles.map((a) => a.id)).toEqual(['art-ep-1', 'art-ep-2']);
  });

  it('falls back to global defaultArticleSort when feed default_sort is null', async () => {
    const now = Date.now();
    applySettingsMutation(
      'stream_defaults',
      JSON.stringify({ sort: 'newest', feedFilter: 'all' }),
    );
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-news',
      title: 'Daily News',
      defaultSort: null,
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-older',
      feedId,
      title: 'Older Story',
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
    });
    insertTestArticle(testDb.db, {
      id: 'art-newer',
      feedId,
      title: 'Newer Story',
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
    });

    const data = await callLoad(feedId);
    expect(data.sort).toBe('newest');
    expect(data.feed.default_sort).toBeNull();
    expect(data.articles.map((a) => a.id)).toEqual(['art-newer', 'art-older']);
  });

  it('honors explicit ?sort= query parameter over both feed default_sort and global default', async () => {
    const now = Date.now();
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-serial-override',
      title: 'Webcomic Override',
      defaultSort: 'oldest',
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-1',
      feedId,
      title: 'Chapter 1',
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
    });
    insertTestArticle(testDb.db, {
      id: 'art-2',
      feedId,
      title: 'Chapter 2',
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
    });

    const data = await callLoad(feedId, '?sort=newest');
    expect(data.sort).toBe('newest');
    expect(data.feed.default_sort).toBe('oldest');
    expect(data.articles.map((a) => a.id)).toEqual(['art-2', 'art-1']);
  });

  it('exposes sanitized next_page_url and drops non-HTTP values', async () => {
    const validFeedId = insertTestFeed(testDb.db, {
      id: 'feed-with-cursor',
      title: 'Paged Blog',
    });
    testDb.db
      .prepare('UPDATE feeds SET next_page_url = ? WHERE id = ?')
      .run('https://example.com/feed.xml?page=2', validFeedId);

    const validData = await callLoad(validFeedId);
    expect(validData.feed.next_page_url).toBe(
      'https://example.com/feed.xml?page=2',
    );

    const unsafeFeedId = insertTestFeed(testDb.db, {
      id: 'feed-unsafe-cursor',
      title: 'Unsafe Cursor Blog',
    });
    testDb.db
      .prepare('UPDATE feeds SET next_page_url = ? WHERE id = ?')
      .run('javascript:alert(1)', unsafeFeedId);

    const unsafeData = await callLoad(unsafeFeedId);
    expect(unsafeData.feed.next_page_url).toBeNull();
  });
});
