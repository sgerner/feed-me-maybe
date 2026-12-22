import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';

describe('global stream sort and unread defaults', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-stream-defaults-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('seeds default_article_sort and default_feed_filter in app_settings with zero schema changes to feeds', async () => {
    const db = testDb.db;
    const { getGlobalStreamDefaults } = await import('#lib/server/settings.ts');

    const rows = db
      .prepare(
        "SELECT key, value FROM app_settings WHERE key IN ('default_article_sort', 'default_feed_filter') ORDER BY key",
      )
      .all();
    expect(rows).toEqual([
      { key: 'default_article_sort', value: 'ranked' },
      { key: 'default_feed_filter', value: 'all' },
    ]);
    expect(getGlobalStreamDefaults(db)).toEqual({
      defaultArticleSort: 'ranked',
      defaultFeedFilter: 'all',
    });

    const feedColumns = (
      db.prepare('PRAGMA table_info(feeds)').all() as Array<{ name: string }>
    ).map((col) => col.name);
    expect(feedColumns).not.toContain('default_sort');
    expect(feedColumns).not.toContain('default_article_sort');
    expect(feedColumns).not.toContain('default_feed_filter');
  });

  it('loads and saves stream defaults in /settings Reading card alongside openMode and hideOnOpen', async () => {
    const { load, actions } = await import('./+page.server');
    const { load: layoutLoad } = await import('../+layout.server');

    const initial = await load({
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never);
    expect(initial).toMatchObject({
      articleOpenMode: 'app',
      hideOnOpen: true,
      markReadOnScroll: false,
      defaultArticleSort: 'ranked',
      defaultFeedFilter: 'all',
    });

    const form = new FormData();
    form.set('openMode', 'tab');
    form.set('markReadOnScroll', 'on');
    form.set('defaultArticleSort', 'newest');
    form.set('defaultFeedFilter', 'unread');
    // Omitting hideOnOpen checkbox sets hideOnOpen = false

    const actionResult = await actions.updateArticleSettings({
      request: new Request('http://localhost/settings?/updateArticleSettings', {
        method: 'POST',
        body: form,
      }),
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never);

    expect(actionResult).toEqual({
      action: 'updateArticleSettings',
      success: true,
    });

    const updated = await load({
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never);
    expect(updated).toMatchObject({
      articleOpenMode: 'tab',
      hideOnOpen: false,
      markReadOnScroll: true,
      defaultArticleSort: 'newest',
      defaultFeedFilter: 'unread',
    });

    const layoutData = (await layoutLoad({
      locals: { sessionId: 'sess-1', userId: 'admin' },
      depends: () => undefined,
    } as never)) as {
      globalSettings: {
        articleOpenMode: string;
        hideOnOpen: boolean;
        markReadOnScroll: boolean;
        defaultArticleSort: string;
        defaultFeedFilter: string;
      };
    };
    expect(layoutData.globalSettings).toEqual({
      articleOpenMode: 'tab',
      hideOnOpen: false,
      markReadOnScroll: true,
      defaultArticleSort: 'newest',
      defaultFeedFilter: 'unread',
    });

    const invalidSortForm = new FormData();
    invalidSortForm.set('openMode', 'app');
    invalidSortForm.set('defaultArticleSort', 'invalid-sort');
    invalidSortForm.set('defaultFeedFilter', 'all');
    const badSortRes = (await actions.updateArticleSettings({
      request: new Request('http://localhost/settings?/updateArticleSettings', {
        method: 'POST',
        body: invalidSortForm,
      }),
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never)) as { status?: number };
    expect(badSortRes.status).toBe(400);
  });

  it('saves both sort and feedFilter in one atomic action via POST /api/settings stream_defaults', async () => {
    const { POST } = await import('../api/settings/+server');
    const { getGlobalStreamDefaults } = await import('#lib/server/settings.ts');

    const response = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'stream_defaults',
          value: JSON.stringify({ sort: 'oldest', feedFilter: 'unread' }),
        }),
      }),
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      defaultArticleSort: 'oldest',
      defaultFeedFilter: 'unread',
      message: 'Saved as default.',
    });
    expect(getGlobalStreamDefaults(testDb.db)).toEqual({
      defaultArticleSort: 'oldest',
      defaultFeedFilter: 'unread',
    });

    const invalidResponse = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'stream_defaults',
          value: JSON.stringify({ sort: 'oldest', feedFilter: 'bogus' }),
        }),
      }),
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never);
    expect(invalidResponse.status).toBe(400);
    expect(getGlobalStreamDefaults(testDb.db)).toEqual({
      defaultArticleSort: 'oldest',
      defaultFeedFilter: 'unread',
    });
  });

  it('applies saved global defaults on bare /, /inbox, and /feeds/[id] while honoring explicit ?sort=ranked and ?unread=0 overrides', async () => {
    const db = testDb.db;
    const { applySettingsMutation, getGlobalStreamDefaults } =
      await import('#lib/server/settings.ts');
    const { load: rootLoad } = await import('../+page.server');
    const { load: inboxLoad } = await import('../inbox/+page.server');
    const { load: feedLoad } = await import('../feeds/[id]/+page.server');

    const now = 1_700_000_000_000;
    const feedId = insertTestFeed(db, {
      id: 'f-stream',
      title: 'Chronological Dispatch',
      enabled: 1,
      now,
    });

    // Older story has a higher combined_score so Ranked puts it first, while Newest puts newer story first.
    insertTestArticle(db, {
      id: 'art-older-high-rank',
      feedId,
      url: 'https://example.com/older',
      title: 'Older High Rank',
      publishedAt: now - 60_000,
      fetchedAt: now - 60_000,
      read: 0,
      heuristicScore: 98,
      combinedScore: 98,
      now,
    });
    insertTestArticle(db, {
      id: 'art-newer-low-rank',
      feedId,
      url: 'https://example.com/newer',
      title: 'Newer Low Rank',
      publishedAt: now,
      fetchedAt: now,
      read: 0,
      heuristicScore: 15,
      combinedScore: 15,
      now,
    });
    insertTestArticle(db, {
      id: 'art-read-newest',
      feedId,
      url: 'https://example.com/read',
      title: 'Already Read Story',
      publishedAt: now + 30_000,
      fetchedAt: now + 30_000,
      read: 1,
      heuristicScore: 50,
      combinedScore: 50,
      now,
    });

    applySettingsMutation(
      'stream_defaults',
      JSON.stringify({ sort: 'newest', feedFilter: 'unread' }),
    );

    const bareRoot = (await rootLoad({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/'),
    } as never)) as { sort: string; articles: Array<{ id: string }> };
    expect(bareRoot.sort).toBe('newest');
    expect(bareRoot.articles.map((a) => a.id)).toEqual([
      'art-read-newest',
      'art-newer-low-rank',
      'art-older-high-rank',
    ]);

    const bareInbox = (await inboxLoad({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/inbox'),
    } as never)) as { sort: string; articles: Array<{ id: string }> };
    expect(bareInbox.sort).toBe('newest');
    expect(bareInbox.articles.map((a) => a.id)).toEqual([
      'art-newer-low-rank',
      'art-older-high-rank',
    ]);

    const bareFeed = (await feedLoad({
      locals: { sessionId: 'sess-1' },
      params: { id: feedId },
      url: new URL(`http://localhost/feeds/${feedId}`),
    } as never)) as {
      sort: string;
      unreadOnly: boolean;
      articles: Array<{ id: string }>;
    };
    expect(bareFeed.sort).toBe('newest');
    expect(bareFeed.unreadOnly).toBe(true);
    expect(bareFeed.articles.map((a) => a.id)).toEqual([
      'art-newer-low-rank',
      'art-older-high-rank',
    ]);

    // Explicit ?sort=ranked and ?unread=0 override saved defaults for that visit without mutating app_settings
    const rankedInbox = (await inboxLoad({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/inbox?sort=ranked'),
    } as never)) as { sort: string; articles: Array<{ id: string }> };
    expect(rankedInbox.sort).toBe('ranked');
    expect(rankedInbox.articles.map((a) => a.id)).toEqual([
      'art-older-high-rank',
      'art-newer-low-rank',
    ]);

    const allFeedRanked = (await feedLoad({
      locals: { sessionId: 'sess-1' },
      params: { id: feedId },
      url: new URL(`http://localhost/feeds/${feedId}?unread=0&sort=ranked`),
    } as never)) as {
      sort: string;
      unreadOnly: boolean;
      articles: Array<{ id: string }>;
    };
    expect(allFeedRanked.sort).toBe('ranked');
    expect(allFeedRanked.unreadOnly).toBe(false);
    expect(allFeedRanked.articles.map((a) => a.id)).toContain(
      'art-read-newest',
    );
    expect(allFeedRanked.articles[0]?.id).toBe('art-older-high-rank');

    expect(getGlobalStreamDefaults(db)).toEqual({
      defaultArticleSort: 'newest',
      defaultFeedFilter: 'unread',
    });

    const { resolveStreamNeighbors } =
      await import('#lib/server/reader-neighbors.ts');
    const feedNeighbors = resolveStreamNeighbors(
      db,
      {
        id: 'art-newer-low-rank',
        feed_id: feedId,
        published_at: now,
        fetched_at: now,
      },
      `/feeds/${feedId}`,
    );
    expect(feedNeighbors.neighbors).toEqual({
      previous: null,
      next: 'art-older-high-rank',
    });
  });

  it('loads, saves, and validates autoMarkReadDays (0-365) in /settings updateArticleSettings', async () => {
    const { load, actions } = await import('./+page.server');
    const { getGlobalAutoMarkReadDays, resolveEffectiveAutoMarkReadDays } =
      await import('#lib/server/settings.ts');

    expect(getGlobalAutoMarkReadDays(testDb.db)).toBe(0);
    expect(resolveEffectiveAutoMarkReadDays(null, 14)).toBe(14);
    expect(resolveEffectiveAutoMarkReadDays(0, 14)).toBe(0);
    expect(resolveEffectiveAutoMarkReadDays(3, 0)).toBe(3);

    const initial = await load({
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never);
    expect(initial).toMatchObject({ autoMarkReadDays: 0 });

    const validForm = new FormData();
    validForm.set('openMode', 'app');
    validForm.set('autoMarkReadDays', '14');
    const validRes = await actions.updateArticleSettings({
      request: new Request('http://localhost/settings?/updateArticleSettings', {
        method: 'POST',
        body: validForm,
      }),
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never);
    expect(validRes).toEqual({
      action: 'updateArticleSettings',
      success: true,
    });
    expect(getGlobalAutoMarkReadDays(testDb.db)).toBe(14);
    expect(
      await load({
        locals: { sessionId: 'sess-1', userId: 'admin' },
      } as never),
    ).toMatchObject({ autoMarkReadDays: 14 });

    for (const invalidValue of ['-1', '1.5', '366', 'abc', '']) {
      const badForm = new FormData();
      badForm.set('openMode', 'app');
      badForm.set('autoMarkReadDays', invalidValue);
      const badRes = (await actions.updateArticleSettings({
        request: new Request(
          'http://localhost/settings?/updateArticleSettings',
          {
            method: 'POST',
            body: badForm,
          },
        ),
        locals: { sessionId: 'sess-1', userId: 'admin' },
      } as never)) as {
        status?: number;
        data?: { field?: string; error?: string };
      };
      expect(badRes.status).toBe(400);
      expect(badRes.data?.field).toBe('autoMarkReadDays');
    }

    // Stored value remains unchanged after rejected requests
    expect(getGlobalAutoMarkReadDays(testDb.db)).toBe(14);
  });
});
