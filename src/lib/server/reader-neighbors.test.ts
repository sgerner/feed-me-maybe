import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';

describe('stream-aware reader server neighbors', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-reader-neighbors-');
  });

  beforeEach(() => {
    testDb.reset();
    testDb.db
      .prepare("DELETE FROM app_settings WHERE key != 'admin_password_hash'")
      .run();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it.each([false, true])(
    'skips active article snoozes in both feed directions (showHidden=%s)',
    async (showHiddenContent) => {
      const { getFeedArticles } = await import('#lib/server/feed/articles.ts');
      const { resolveStreamNeighbors } =
        await import('#lib/server/reader-neighbors.ts');
      const db = testDb.db;
      const now = Date.now();
      const feedId = insertTestFeed(db, { now });
      for (const [i, id] of ['first', 'snoozed', 'last'].entries()) {
        insertTestArticle(db, {
          id,
          feedId,
          hidden: showHiddenContent,
          heuristicScore: 90 - i,
          publishedAt: now - i * 1000,
          now,
          externalUrl: 'https://example.com/shared',
        });
        if (showHiddenContent) {
          db.prepare(
            `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
             VALUES (?, ?, 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
          ).run(`hide-${id}`, id, now);
        }
      }
      db.prepare('UPDATE articles SET snoozed_until = ? WHERE id = ?').run(
        now + 60_000,
        'snoozed',
      );
      db.prepare('UPDATE articles SET snoozed_until = ? WHERE id = ?').run(
        now - 1,
        'last',
      );
      const neighbors = (id: string, from: string | null) =>
        resolveStreamNeighbors(db, { id, feed_id: feedId }, from).neighbors;
      for (const sort of ['ranked', 'newest', 'oldest'] as const) {
        const from = `/feeds/${feedId}?sort=${sort}&unread=1&showHidden=${Number(showHiddenContent)}`;
        const ids = getFeedArticles({
          feedId,
          sort,
          unreadOnly: true,
          showHiddenContent,
        }).articles.map((a) => a.id);
        expect(ids).toEqual(
          sort === 'oldest' ? ['last', 'first'] : ['first', 'last'],
        );
        expect(neighbors(ids[0], from)).toEqual({
          previous: null,
          next: ids[1],
        });
        expect(neighbors(ids[1], from)).toEqual({
          previous: ids[0],
          next: null,
        });
      }
      if (!showHiddenContent) {
        expect(neighbors('first', null).next).toBe('last');
        expect(neighbors('last', null).previous).toBe('first');
      }
    },
  );

  it.each(['ranked', 'newest', 'oldest'] as const)(
    'orders restored hidden-feed anchors with SQLite text ordering for %s',
    async (sort) => {
      const { getFeedArticles } = await import('#lib/server/feed/articles.ts');
      const { resolveStreamNeighbors } =
        await import('#lib/server/reader-neighbors.ts');
      const db = testDb.db;
      const now = Date.now();
      const feedId = insertTestFeed(db, { now });
      const ids = ['\uE000', '\u{10000}'];
      for (const id of ids) {
        insertTestArticle(db, {
          id,
          feedId,
          hidden: true,
          heuristicScore: 50,
          publishedAt: now,
          fetchedAt: now,
          now,
        });
        db.prepare(
          `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
           VALUES (?, ?, 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
        ).run(`hide-${id}`, id, now);
      }
      const ordered = getFeedArticles({
        feedId,
        showHiddenContent: true,
        sort,
      }).articles.map((article) => article.id);
      expect(ordered).toEqual(sort === 'oldest' ? ids : [...ids].reverse());
      db.prepare('UPDATE articles SET hidden = 0 WHERE id = ?').run(ids[1]);
      const neighbors = resolveStreamNeighbors(
        db,
        { id: ids[1], feed_id: feedId },
        `/feeds/${feedId}?sort=${sort}&showHidden=1`,
      ).neighbors;
      expect(neighbors).toEqual(
        sort === 'oldest'
          ? { previous: ids[0], next: null }
          : { previous: null, next: ids[0] },
      );
    },
  );

  it.each(['ranked', 'newest', 'oldest'] as const)(
    'matches hidden feed membership and neighbors for %s',
    async (sort) => {
      const { getFeedArticles } = await import('#lib/server/feed/articles.ts');
      const { resolveStreamNeighbors } =
        await import('#lib/server/reader-neighbors.ts');
      const db = testDb.db;
      const now = Date.now();
      const feedId = insertTestFeed(db, { now });
      const ids = ['first', 'read', 'manual', 'rejected', 'cleared', 'last'];
      for (const [i, id] of ids.entries()) {
        insertTestArticle(db, {
          id,
          feedId,
          hidden: true,
          heuristicScore: 90 - i * 5,
          publishedAt: now - i * 1000,
          fetchedAt: now - i * 1000,
          now,
        });
        db.prepare(
          `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
           VALUES (?, ?, 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
        ).run(`hide-${id}`, id, now);
      }
      db.prepare("UPDATE articles SET read = 1 WHERE id = 'read'").run();
      db.prepare(
        "UPDATE articles SET rejected = 1 WHERE id = 'rejected'",
      ).run();
      db.prepare("UPDATE articles SET cleared_at = ? WHERE id = 'cleared'").run(
        now,
      );
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES ('manual-hide', 'manual', 'hide', ?, '{}')`,
      ).run(now);
      const ordered = getFeedArticles({
        feedId,
        sort,
        unreadOnly: true,
        showHiddenContent: true,
      }).articles.map((article) => article.id);
      expect(ordered).toEqual(
        sort === 'oldest' ? ['last', 'first'] : ['first', 'last'],
      );
      for (const [index, id] of ordered.entries()) {
        expect(
          resolveStreamNeighbors(
            db,
            { id, feed_id: feedId },
            `/feeds/${feedId}?sort=${sort}&unread=1&showHidden=1`,
          ).neighbors,
        ).toEqual({
          previous: ordered[index - 1] ?? null,
          next: ordered[index + 1] ?? null,
        });
      }
    },
  );

  it.each(['ranked', 'newest', 'oldest'] as const)(
    'navigates only global %s story representatives, including after hide on open',
    async (sort) => {
      const { queryGlobalArticlePage } = await import('#lib/server/ranking.ts');
      const { resolveStreamNeighbors } =
        await import('#lib/server/reader-neighbors.ts');
      const { applyArticleState } =
        await import('#lib/server/article-state.ts');
      const db = testDb.db;
      const now = Date.now();
      const feed = insertTestFeed(db, { category: 'Tech', now });
      const other = insertTestFeed(db, { category: 'Tech', now });
      const outside = insertTestFeed(db, { category: 'Other', now });
      for (const [id, feedId, score, age, storyUrl] of [
        ['top', feed, 95, 2, 'https://example.com/story/'],
        ['new', other, 85, 1, 'https://example.com/story?ref=other#top'],
        ['last', feed, 70, 3, 'https://example.com/story?id=2'],
        ['snoozed', other, 99, 0, 'https://example.com/story?id=2'],
        ['outside', outside, 100, 0, 'https://example.com/story?id=2'],
      ] as const) {
        insertTestArticle(db, {
          id,
          feedId,
          heuristicScore: score,
          publishedAt: now - age * 1000,
          ...(id === 'top' ? { url: storyUrl } : { externalUrl: storyUrl }),
          now,
        });
      }
      db.prepare(
        "UPDATE articles SET snoozed_until = ? WHERE id = 'snoozed'",
      ).run(now + 60_000);
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
      ).run(now);
      const lead = sort === 'ranked' ? 'top' : 'new';
      const ids = queryGlobalArticlePage<{ id: string }>(db, {
        sort,
        category: 'Tech',
        limit: 10,
      }).articles.map((a) => a.id);
      expect(ids).toEqual(sort === 'oldest' ? ['last', lead] : [lead, 'last']);
      const neighbors = (id: string) =>
        resolveStreamNeighbors(
          db,
          { id, feed_id: id === 'new' ? other : feed },
          `/?sort=${sort}&category=Tech`,
        ).neighbors;
      expect(neighbors(ids[0])).toEqual({ previous: null, next: ids[1] });
      expect(neighbors(ids[1])).toEqual({ previous: ids[0], next: null });
      const beforeOpen = neighbors(lead);
      applyArticleState({ articleIds: [lead], action: 'open' });
      expect(
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .pluck()
          .get(lead),
      ).toBe(1);
      expect(neighbors(lead)).toEqual(beforeOpen);
    },
  );

  it('reuses the indexed URL for ranked windows and the reader anchor', async () => {
    const { registerDbFunctions } = await import('./db/index');
    const { resolveCanonicalStoryUrl } = await import('./source-url');
    const { queryGlobalArticlePage } = await import('./ranking');
    const { resolveStreamNeighbors } = await import('./reader-neighbors');
    const db = testDb.db;
    const feedId = insertTestFeed(db);
    const count = 12;
    for (let i = 0; i < count; i++) {
      insertTestArticle(db, {
        id: String(i),
        feedId,
        url: `https://example.com/${Math.floor(i / 2)}?ref=${i}`,
        heuristicScore: 95 - i,
      });
    }
    let calls = 0;
    db.function(
      'canonical_story_url',
      { deterministic: true },
      (url: string, external_url: string) => {
        calls++;
        return resolveCanonicalStoryUrl({ url, external_url });
      },
    );
    try {
      const page = queryGlobalArticlePage(db, { sort: 'ranked' });
      expect(page.articles).toHaveLength(count / 2);
      expect(calls).toBe(0);
      calls = 0;
      const { neighbors } = resolveStreamNeighbors(
        db,
        { id: '2', feed_id: feedId },
        '/?sort=ranked',
      );
      expect(neighbors).toEqual({ previous: '0', next: '4' });
      expect(calls).toBe(0);
    } finally {
      registerDbFunctions(db);
    }
  });

  it('keeps sibling diversity penalties in the pre-open read partition on ranked reload', async () => {
    const { queryGlobalArticlePage } = await import('#lib/server/ranking.ts');
    const { resolveStreamNeighbors } =
      await import('#lib/server/reader-neighbors.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = Date.now();
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'false', ?)",
    ).run(now);
    const feedId = insertTestFeed(db, { now });
    for (const [id, score, read] of [
      ['lead', 90, 0],
      ['unread', 89, 0],
      ['read', 88, 1],
    ] as const) {
      insertTestArticle(db, { id, feedId, heuristicScore: score, read, now });
    }
    // The 2.5-point penalty drops the second unread article below the read article.
    const page = queryGlobalArticlePage<{ id: string }>(db, {
      sort: 'ranked',
      limit: 10,
    });
    expect(page.articles.map((a) => a.id)).toEqual(['lead', 'read', 'unread']);
    const neighbors = () =>
      resolveStreamNeighbors(
        db,
        { id: 'lead', feed_id: feedId },
        '/?sort=ranked',
      ).neighbors;
    expect(neighbors()).toEqual({ previous: null, next: 'read' });
    applyArticleState({ articleIds: ['lead'], action: 'open' });
    expect(
      db.prepare("SELECT read, hidden FROM articles WHERE id = 'lead'").get(),
    ).toEqual({ read: 1, hidden: 0 });
    expect(neighbors()).toEqual({ previous: null, next: 'read' });
  });

  it('computes /inbox neighbors before recordInteraction marks read/hidden and supports reloading already-read /inbox stories', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);

    const feedA = insertTestFeed(db, {
      id: 'feed-a',
      title: 'Feed A',
      category: 'Tech',
      now,
    });
    const feedB = insertTestFeed(db, {
      id: 'feed-b',
      title: 'Feed B',
      category: 'Tech',
      now,
    });

    const { refreshCombinedScore } = await import('#lib/server/scoring.ts');
    const setAiScore = (id: string, score: number) => {
      db.prepare(
        `INSERT OR REPLACE INTO article_ai_metadata (
          article_id, analysis_status, ai_relevance_score, quality_score, novelty_score, created_at
        ) VALUES (?, 'ready', ?, ?, ?, ?)`,
      ).run(id, score, score, score, now);
      refreshCombinedScore(id);
    };

    insertTestArticle(db, {
      id: 'inbox-1',
      feedId: feedA,
      title: 'Top Unread',
      heuristicScore: 50,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'inbox-read',
      feedId: feedA,
      title: 'Already Read Before Session',
      heuristicScore: 52,
      publishedAt: now - 15_000,
      fetchedAt: now - 15_000,
      read: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'inbox-2',
      feedId: feedB,
      title: 'Middle Unread Across Feed B',
      heuristicScore: 50,
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'inbox-3',
      feedId: feedA,
      title: 'Third Unread',
      heuristicScore: 50,
      publishedAt: now - 30_000,
      fetchedAt: now - 30_000,
      read: 0,
      now,
    });
    setAiScore('inbox-1', 1.0);
    setAiScore('inbox-read', 0.85);
    setAiScore('inbox-2', 0.5);
    setAiScore('inbox-3', 0.05);

    // First open of `inbox-2` from `/`: neighbors include `inbox-read` and span feeds A and B
    const firstLoad = (await load({
      params: { id: 'inbox-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/inbox-2?mode=app&from=%2F'),
    } as never)) as {
      article: { read: number };
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };

    expect(firstLoad.article.read).toBe(1);
    expect(firstLoad.returnPath).toBe('/');
    expect(firstLoad.neighbors).toEqual({
      previous: 'inbox-read',
      next: 'inbox-3',
    });

    // Reloading `inbox-2` while it is now already `read = 1` still keeps its `/` neighbors
    const reloaded = (await load({
      params: { id: 'inbox-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/inbox-2?mode=app&from=%2F'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };

    expect(reloaded.returnPath).toBe('/');
    expect(reloaded.neighbors).toEqual({
      previous: 'inbox-read',
      next: 'inbox-3',
    });

    // With `hide_on_open = true`, opening `inbox-1` resolves `next: 'inbox-read'` BEFORE hiding `inbox-1`
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    const hiddenOnOpenLoad = (await load({
      params: { id: 'inbox-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/inbox-1?mode=app&from=%2F'),
    } as never)) as {
      article: { hidden: number; read: number };
      neighbors: { previous: string | null; next: string | null };
    };

    expect(hiddenOnOpenLoad.article.read).toBe(1);
    expect(hiddenOnOpenLoad.article.hidden).toBe(1);
    expect(hiddenOnOpenLoad.neighbors).toEqual({
      previous: null,
      next: 'inbox-read',
    });
  });

  it('matches /, /feeds/[id], /saved, /recovery, /search, and bare single-feed fallback filters', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    const techFeed = insertTestFeed(db, {
      id: 'feed-tech',
      title: 'Tech Daily',
      category: 'Tech',
      now,
    });
    const newsFeed = insertTestFeed(db, {
      id: 'feed-news',
      title: 'World News',
      category: 'News',
      now,
    });

    insertTestArticle(db, {
      id: 'a-tech-1',
      feedId: techFeed,
      title: 'SQLite Window Functions Guide',
      content: 'Deep dive into sqlite window lag and lead queries',
      heuristicScore: 80,
      publishedAt: now - 30_000,
      fetchedAt: now - 30_000,
      saved: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'a-news-1',
      feedId: newsFeed,
      title: 'SQLite Release Notes',
      content: 'New sqlite release announcement',
      heuristicScore: 70,
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      saved: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'a-tech-2',
      feedId: techFeed,
      title: 'SvelteKit Streaming Architecture',
      content: 'Building fast sqlite readers',
      heuristicScore: 60,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      saved: 1,
      now,
    });

    db.prepare('UPDATE articles SET saved_at = ? WHERE id = ?').run(
      now - 3_000,
      'a-tech-1',
    );
    db.prepare('UPDATE articles SET saved_at = ? WHERE id = ?').run(
      now - 1_000,
      'a-news-1',
    );
    db.prepare('UPDATE articles SET saved_at = ? WHERE id = ?').run(
      now - 2_000,
      'a-tech-2',
    );

    // 1. Bare `/articles/a-tech-1` stays scoped to `feed-tech` (single-feed fallback)
    const bareLoad = (await load({
      params: { id: 'a-tech-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/a-tech-1'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(bareLoad.returnPath).toBe('/');
    expect(bareLoad.neighbors).toEqual({
      previous: 'a-tech-2',
      next: null,
    });

    // 2. Global `/?sort=oldest` spans both feeds in ascending timestamp order
    const oldestLoad = (await load({
      params: { id: 'a-news-1' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/a-news-1?from=%2F%3Fsort%3Doldest',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(oldestLoad.returnPath).toBe('/?sort=oldest');
    expect(oldestLoad.neighbors).toEqual({
      previous: 'a-tech-1',
      next: 'a-tech-2',
    });

    // 3. Category filter `/?category=Tech&sort=newest` excludes `feed-news`
    const categoryLoad = (await load({
      params: { id: 'a-tech-2' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/a-tech-2?from=%2F%3Fcategory%3DTech%26sort%3Dnewest',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(categoryLoad.neighbors).toEqual({
      previous: null,
      next: 'a-tech-1',
    });

    // 4. `/saved` orders by `saved_at DESC` (`a-news-1` -> `a-tech-2` -> `a-tech-1`)
    const savedLoad = (await load({
      params: { id: 'a-tech-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/a-tech-2?from=%2Fsaved'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(savedLoad.returnPath).toBe('/saved');
    expect(savedLoad.neighbors).toEqual({
      previous: 'a-news-1',
      next: 'a-tech-1',
    });

    // 5. `/search` matches both `sort=recent` and `sort=relevance` (text and filter-only)
    const searchLoad = (await load({
      params: { id: 'a-news-1' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/a-news-1?from=%2Fsearch%3Fq%3Dsqlite%26sort%3Drecent',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(searchLoad.returnPath).toBe('/search?q=sqlite&sort=recent');
    expect(searchLoad.neighbors).toEqual({
      previous: 'a-tech-2',
      next: 'a-tech-1',
    });

    const { searchArticles } = await import('#lib/server/search.ts');
    db.prepare('UPDATE articles SET combined_score = ? WHERE id = ?').run(
      95,
      'a-tech-1',
    );
    db.prepare('UPDATE articles SET combined_score = ? WHERE id = ?').run(
      75,
      'a-news-1',
    );
    db.prepare('UPDATE articles SET combined_score = ? WHERE id = ?').run(
      30,
      'a-tech-2',
    );
    expect(
      searchArticles({ query: 'sqlite', sort: 'relevance' }).articles.map(
        (article) => article.id,
      ),
    ).toEqual(['a-tech-1', 'a-news-1', 'a-tech-2']);

    const searchRelevanceLoad = (await load({
      params: { id: 'a-news-1' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/a-news-1?from=%2Fsearch%3Fq%3Dsqlite%26sort%3Drelevance',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(searchRelevanceLoad.returnPath).toBe(
      '/search?q=sqlite&sort=relevance',
    );
    expect(searchRelevanceLoad.neighbors).toEqual({
      previous: 'a-tech-1',
      next: 'a-tech-2',
    });

    expect(
      searchArticles({ query: 'is:saved', sort: 'relevance' }).articles.map(
        (article) => article.id,
      ),
    ).toEqual(['a-tech-1', 'a-news-1', 'a-tech-2']);
    const filterRelevanceLoad = (await load({
      params: { id: 'a-news-1' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/a-news-1?from=%2Fsearch%3Fq%3Dis%253Asaved%26sort%3Drelevance',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(filterRelevanceLoad.returnPath).toBe(
      '/search?q=is%3Asaved&sort=relevance',
    );
    expect(filterRelevanceLoad.neighbors).toEqual({
      previous: 'a-tech-1',
      next: 'a-tech-2',
    });

    // `/history` orders read stories by `COALESCE(read_at, updated_at, fetched_at) DESC, id DESC`
    db.prepare('UPDATE articles SET read = 1, read_at = ? WHERE id = ?').run(
      now - 100,
      'a-tech-1',
    );
    db.prepare('UPDATE articles SET read = 1, read_at = ? WHERE id = ?').run(
      now - 200,
      'a-news-1',
    );
    db.prepare('UPDATE articles SET read = 1, read_at = ? WHERE id = ?').run(
      now - 300,
      'a-tech-2',
    );

    const historyLoad = (await load({
      params: { id: 'a-news-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/a-news-1?from=%2Fhistory'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(historyLoad.returnPath).toBe('/history');
    expect(historyLoad.neighbors).toEqual({
      previous: 'a-tech-1',
      next: 'a-tech-2',
    });

    // 6. `/recovery` orders hidden/rejected items by `COALESCE(hidden_at, rejected_at, fetched_at) DESC`
    insertTestArticle(db, {
      id: 'rec-1',
      feedId: techFeed,
      title: 'Hidden Earlier',
      hidden: 1,
      fetchedAt: now - 50_000,
      now,
    });
    insertTestArticle(db, {
      id: 'rec-2',
      feedId: newsFeed,
      title: 'Rejected Middle',
      rejected: 1,
      thumbsDown: 1,
      fetchedAt: now - 40_000,
      now,
    });
    insertTestArticle(db, {
      id: 'rec-3',
      feedId: techFeed,
      title: 'Hidden Latest',
      hidden: 1,
      fetchedAt: now - 35_000,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 5_000,
      'rec-1',
    );
    db.prepare('UPDATE articles SET rejected_at = ? WHERE id = ?').run(
      now - 3_000,
      'rec-2',
    );
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 1_000,
      'rec-3',
    );

    const recoveryLoad = (await load({
      params: { id: 'rec-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/rec-2?from=%2Frecovery'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(recoveryLoad.returnPath).toBe('/recovery');
    expect(recoveryLoad.neighbors).toEqual({
      previous: 'rec-3',
      next: 'rec-1',
    });

    // 7. `/feeds/[id]?unread=1` scopes to that feed's unread stream
    insertTestArticle(db, {
      id: 'f-unread-1',
      feedId: techFeed,
      title: 'Feed Unread 1',
      heuristicScore: 95,
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'f-unread-2',
      feedId: techFeed,
      title: 'Feed Unread 2',
      heuristicScore: 85,
      read: 0,
      now,
    });
    const feedUnreadLoad = (await load({
      params: { id: 'f-unread-1' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/f-unread-1?from=%2Ffeeds%2Ffeed-tech%3Funread%3D1',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(feedUnreadLoad.returnPath).toBe('/feeds/feed-tech?unread=1');
    expect(feedUnreadLoad.neighbors).toEqual({
      previous: null,
      next: 'f-unread-2',
    });
  });

  it('skips LLM calls when from=/digest without sessionStorage and resolves cached or null neighbors', async () => {
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'true', now);

    const feedId = insertTestFeed(db, {
      id: 'digest-feed',
      title: 'Digest Feed',
      now,
    });
    const { refreshCombinedScore } = await import('#lib/server/scoring.ts');
    insertTestArticle(db, {
      id: 'dig-1',
      feedId,
      title: 'Digest Story One',
      heuristicScore: 50,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      now,
    });
    insertTestArticle(db, {
      id: 'dig-2',
      feedId,
      title: 'Digest Story Two',
      heuristicScore: 50,
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      now,
    });
    db.prepare(
      `INSERT OR REPLACE INTO article_ai_metadata (
        article_id, analysis_status, ai_relevance_score, quality_score, novelty_score, created_at
      ) VALUES (?, 'ready', 1.0, 1.0, 1.0, ?), (?, 'ready', 0.1, 0.1, 0.1, ?)`,
    ).run('dig-1', now, 'dig-2', now);
    refreshCombinedScore('dig-1');
    refreshCombinedScore('dig-2');

    // Uncached digest: must NOT invoke AI client and must return returnPath = '/digest' with null neighbors
    const uncachedLoad = (await load({
      params: { id: 'dig-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/dig-1?mode=app&from=%2Fdigest'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };

    expect(aiSpy).not.toHaveBeenCalled();
    expect(uncachedLoad.returnPath).toBe('/digest');
    expect(uncachedLoad.neighbors).toEqual({ previous: null, next: null });

    // Populate heuristic digest cache (with AI disabled), then re-enable AI and verify cached neighbors resolve without AI calls
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'false', now);
    await getWeeklyDigestArticles({ now, windowDays: 7 });
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'true', now);
    aiSpy.mockClear();

    const cachedLoad = (await load({
      params: { id: 'dig-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/dig-1?mode=app&from=%2Fdigest'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };

    expect(aiSpy).not.toHaveBeenCalled();
    expect(cachedLoad.returnPath).toBe('/digest');
    expect(cachedLoad.neighbors).toEqual({
      previous: null,
      next: 'dig-2',
    });

    aiSpy.mockRestore();
  });

  it('resolves exact custom-window neighbors for /digest?days=14 without leaking across windows or calling AI', async () => {
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'window-feed',
      title: 'Window Feed',
      now,
    });

    insertTestArticle(db, {
      id: 'dig-14-lead',
      feedId,
      title: 'Fourteen Day Top Story',
      heuristicScore: 98,
      publishedAt: now - 10 * 24 * 60 * 60 * 1000,
      fetchedAt: now - 10 * 24 * 60 * 60 * 1000,
      now,
    });
    insertTestArticle(db, {
      id: 'dig-shared',
      feedId,
      title: 'Shared Recent Story',
      heuristicScore: 85,
      publishedAt: now - 2 * 24 * 60 * 60 * 1000,
      fetchedAt: now - 2 * 24 * 60 * 60 * 1000,
      now,
    });
    insertTestArticle(db, {
      id: 'dig-14-tail',
      feedId,
      title: 'Fourteen Day Tail Story',
      heuristicScore: 70,
      publishedAt: now - 12 * 24 * 60 * 60 * 1000,
      fetchedAt: now - 12 * 24 * 60 * 60 * 1000,
      now,
    });

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'false', now);
    await getWeeklyDigestArticles({ now, windowDays: 14 });
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'true', now);
    aiSpy.mockClear();

    // 1. Default `/digest` (7-day) must NOT leak neighbors from `weekly_digest_cache:14` when 7-day cache is absent
    const uncachedSevenDay = (await load({
      params: { id: 'dig-shared' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/dig-shared?mode=app&from=%2Fdigest',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(aiSpy).not.toHaveBeenCalled();
    expect(uncachedSevenDay.returnPath).toBe('/digest');
    expect(uncachedSevenDay.neighbors).toEqual({ previous: null, next: null });

    // 2. `/digest?days=14` resolves exact 14-day neighbors and preserves returnPath `/digest?days=14`
    const fourteenDayLoad = (await load({
      params: { id: 'dig-shared' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/dig-shared?mode=app&from=%2Fdigest%3Fdays%3D14',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(aiSpy).not.toHaveBeenCalled();
    expect(fourteenDayLoad.returnPath).toBe('/digest?days=14');
    expect(fourteenDayLoad.neighbors).toEqual({
      previous: 'dig-14-lead',
      next: 'dig-14-tail',
    });

    // 3. Invalid `/digest?days=99` or `/digest?days=abc` resolves null neighbors without calling AI
    for (const invalidDays of ['99', 'abc']) {
      const invalidLoad = (await load({
        params: { id: 'dig-shared' },
        locals: { sessionId: 'sess' },
        url: new URL(
          `http://localhost/articles/dig-shared?mode=app&from=${encodeURIComponent(`/digest?days=${invalidDays}`)}`,
        ),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
      };
      expect(invalidLoad.neighbors).toEqual({ previous: null, next: null });
    }
    expect(aiSpy).not.toHaveBeenCalled();

    aiSpy.mockRestore();
  });

  it('resolves scoped and historical /digest neighbors without invoking AI', async () => {
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'false', now);

    const newsFeed = insertTestFeed(db, {
      id: 'nbr-news-feed',
      title: 'News Feed',
      category: 'News',
      now,
    });
    const workFeed = insertTestFeed(db, {
      id: 'nbr-work-feed',
      title: 'Work Feed',
      category: 'Work',
      now,
    });

    insertTestArticle(db, {
      id: 'nbr-news-1',
      feedId: newsFeed,
      title: 'Breaking News One',
      heuristicScore: 95,
      publishedAt: now - 5_000,
      fetchedAt: now - 5_000,
      now,
    });
    insertTestArticle(db, {
      id: 'nbr-work-1',
      feedId: workFeed,
      title: 'Work Update One',
      heuristicScore: 80,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      now,
    });
    insertTestArticle(db, {
      id: 'nbr-work-2',
      feedId: workFeed,
      title: 'Work Update Two',
      heuristicScore: 60,
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      now,
    });

    const workDigest = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      category: 'Work',
    });

    insertTestArticle(db, {
      id: 'nbr-work-3',
      feedId: workFeed,
      title: 'Work Update Three',
      heuristicScore: 90,
      publishedAt: now - 1_000,
      fetchedAt: now - 1_000,
      now: now + 5_000,
    });
    await getWeeklyDigestArticles({
      now: now + 5_000,
      windowDays: 7,
      category: 'Work',
      forceRefresh: true,
    });

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'true', now + 6_000);
    aiSpy.mockClear();

    const scopedLoad = (await load({
      params: { id: 'nbr-work-3' },
      locals: { sessionId: 'sess' },
      url: new URL(
        `http://localhost/articles/nbr-work-3?mode=app&from=${encodeURIComponent('/digest?category=Work')}`,
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(aiSpy).not.toHaveBeenCalled();
    expect(scopedLoad.returnPath).toBe('/digest?category=Work');
    expect(scopedLoad.neighbors).toEqual({
      previous: null,
      next: 'nbr-work-1',
    });

    const historicalFrom = `/digest?category=Work&signature=${workDigest.signature}`;
    const historicalLoad = (await load({
      params: { id: 'nbr-work-1' },
      locals: { sessionId: 'sess' },
      url: new URL(
        `http://localhost/articles/nbr-work-1?mode=app&from=${encodeURIComponent(historicalFrom)}`,
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(aiSpy).not.toHaveBeenCalled();
    expect(historicalLoad.returnPath).toBe(historicalFrom);
    expect(historicalLoad.neighbors).toEqual({
      previous: null,
      next: 'nbr-work-2',
    });

    const unknownHistorical = `/digest?category=Work&signature=expired-signature`;
    const missingSnapshotLoad = (await load({
      params: { id: 'nbr-work-1' },
      locals: { sessionId: 'sess' },
      url: new URL(
        `http://localhost/articles/nbr-work-1?mode=app&from=${encodeURIComponent(unknownHistorical)}`,
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(aiSpy).not.toHaveBeenCalled();
    expect(missingSnapshotLoad.neighbors).toEqual({
      previous: null,
      next: null,
    });

    aiSpy.mockRestore();
  });

  it('rejects unsafe from values on server load so returnPath never creates open redirects or self-loops', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, { id: 'safe-feed', now });
    insertTestArticle(db, { id: 'safe-1', feedId, now });

    for (const badFrom of [
      'https://evil.example/phish',
      '//evil.example',
      '/\\evil.example',
      '/articles/safe-1',
    ]) {
      const result = (await load({
        params: { id: 'safe-1' },
        locals: { sessionId: 'sess' },
        url: new URL(
          `http://localhost/articles/safe-1?from=${encodeURIComponent(badFrom)}`,
        ),
      } as never)) as { returnPath: string };
      expect(result.returnPath).toBe('/');
      expect(result).not.toHaveProperty('proxyBaseUrl');
    }
  });

  it('retains valid previous and next neighbors across reloads after hide, thumbs_down, unsave, restore, and default hide_on_open', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { refreshCombinedScore } = await import('#lib/server/scoring.ts');
    const db = testDb.db;
    const now = Date.now();

    // Seed `hide_on_open = true` (the app's default seeded setting)
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    const feedId = insertTestFeed(db, {
      id: 'mut-feed',
      title: 'Mutation Feed',
      category: 'Systems',
      now,
    });

    for (const [idx, id] of ['m-1', 'm-2', 'm-3'].entries()) {
      const aiScore = idx === 0 ? 1.0 : idx === 1 ? 0.55 : 0.05;
      insertTestArticle(db, {
        id,
        feedId,
        title: `Systems Kernel Story ${idx + 1}`,
        content: 'kernel scheduler latency deep dive',
        heuristicScore: 50,
        publishedAt: now - (idx + 1) * 10_000,
        fetchedAt: now - (idx + 1) * 10_000,
        saved: 0,
        read: 0,
        now,
      });
      db.prepare(
        `INSERT OR REPLACE INTO article_ai_metadata (
          article_id, analysis_status, ai_relevance_score, quality_score, novelty_score, created_at
        ) VALUES (?, 'ready', ?, ?, ?, ?)`,
      ).run(id, aiScore, aiScore, aiScore, now);
      refreshCombinedScore(id);
    }

    // Populate 7-day heuristic digest cache before mutations
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'false', now);
    await getWeeklyDigestArticles({ now, windowDays: 7 });

    // 1. Open `m-2` from `/inbox` with default `hide_on_open` (true) -> marks `m-2` read=1, hidden=1
    const firstInboxLoad = (await load({
      params: { id: 'm-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/m-2?from=%2Finbox'),
    } as never)) as {
      article: { hidden: number; read: number };
      neighbors: { previous: string | null; next: string | null };
    };
    expect(firstInboxLoad.article.hidden).toBe(1);
    expect(firstInboxLoad.neighbors).toEqual({
      previous: 'm-1',
      next: 'm-3',
    });

    // Reloading `m-2` while `hidden = 1` still preserves neighbors on `/inbox`, `/?sort=newest`, `/feeds/mut-feed`, `/search`, and `/digest`
    for (const fromPath of [
      '/inbox',
      '/?sort=newest',
      '/feeds/mut-feed?sort=newest',
      '/search?q=kernel&sort=recent',
      '/digest',
    ]) {
      const reloaded = (await load({
        params: { id: 'm-2' },
        locals: { sessionId: 'sess' },
        url: new URL(
          `http://localhost/articles/m-2?from=${encodeURIComponent(fromPath)}`,
        ),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
      };
      expect(reloaded.neighbors).toEqual({
        previous: 'm-1',
        next: 'm-3',
      });
    }

    // 2. Thumbs down / explicit hide on `m-2`, then reload -> still preserves neighbors
    recordInteraction('m-2', 'thumbs_down');
    const afterThumbsDown = (await load({
      params: { id: 'm-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/m-2?from=%2F%3Fsort%3Dnewest'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(afterThumbsDown.neighbors).toEqual({
      previous: 'm-1',
      next: 'm-3',
    });

    // 3. Save all 3 with distinct `saved_at` ranks, unsave `m-2` via `applyArticleState` (which clears `saved_at = NULL` and bumps `updated_at`), then reload `?from=/saved` and `?from=/search?q=is:saved&sort=recent` -> preserves middle rank!
    for (const [idx, id] of ['m-1', 'm-2', 'm-3'].entries()) {
      db.prepare(
        'UPDATE articles SET saved = 1, saved_at = ? WHERE id = ?',
      ).run(now - (idx + 1) * 1_000, id);
    }
    applyArticleState({ articleIds: ['m-2'], action: 'unsave' });
    const afterUnsave = (await load({
      params: { id: 'm-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/m-2?from=%2Fsaved'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(afterUnsave.neighbors).toEqual({
      previous: 'm-1',
      next: 'm-3',
    });

    const afterUnsaveSearch = (await load({
      params: { id: 'm-2' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/m-2?from=%2Fsearch%3Fq%3Dis%253Asaved%26sort%3Drecent',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(afterUnsaveSearch.neighbors).toEqual({
      previous: 'm-1',
      next: 'm-3',
    });

    // 4. Recovery rank preservation after `restore`: create 3 manual_hide recovery items, restore middle item, and reload `?from=/recovery`
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);

    for (const [idx, id] of ['r-top', 'r-mid', 'r-bot'].entries()) {
      insertTestArticle(db, {
        id,
        feedId,
        title: `Recovery Audit ${idx + 1}`,
        hidden: 1,
        fetchedAt: now - 100_000 - idx * 5_000,
        now,
      });
      db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
        now - (idx + 1) * 2_000,
        id,
      );
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(`ui-${id}`, id, 'hide', now - (idx + 1) * 2_000, '{}');
    }

    applyArticleState({
      articleIds: ['r-mid'],
      action: 'restore',
    });

    const afterRestoreRecovery = (await load({
      params: { id: 'r-mid' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/r-mid?from=%2Frecovery'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(afterRestoreRecovery.neighbors).toEqual({
      previous: 'r-top',
      next: 'r-bot',
    });
  });

  it('excludes hide_on_open items by default on /recovery and honors reason, feedId, and FTS q filters', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);

    const feedAlpha = insertTestFeed(db, {
      id: 'rec-alpha',
      title: 'Alpha Feed',
      now,
    });
    const feedBeta = insertTestFeed(db, {
      id: 'rec-beta',
      title: 'Beta Feed',
      now,
    });

    // Actionable manual hide #1 (newest)
    insertTestArticle(db, {
      id: 'act-1',
      feedId: feedAlpha,
      title: 'Compiler Optimization Notes',
      content: 'llvm vectorization pass details',
      hidden: 1,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 1_000,
      'act-1',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('ui-act-1', 'act-1', 'hide', now - 1_000, '{}');

    // hide_on_open item sitting in between `act-1` and `act-2`!
    insertTestArticle(db, {
      id: 'hoo-middle',
      feedId: feedAlpha,
      title: 'Compiler Auto Hidden On Open',
      content: 'llvm auto hidden story',
      read: 1,
      hidden: 1,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 2_000,
      'hoo-middle',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-hoo-1',
      'hoo-middle',
      'hide',
      now - 2_000,
      JSON.stringify({ auto: true, reason: 'hide_on_open' }),
    );

    // Preference-model auto-hidden item
    insertTestArticle(db, {
      id: 'act-2',
      feedId: feedAlpha,
      title: 'Compiler False Positive',
      content: 'llvm register allocation',
      read: 0,
      hidden: 1,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 3_000,
      'act-2',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-pref-2',
      'act-2',
      'hide',
      now - 3_000,
      JSON.stringify({ auto: true, reason: 'preference_model' }),
    );

    // Another feed item + paywall keyword item
    insertTestArticle(db, {
      id: 'act-beta',
      feedId: feedBeta,
      title: 'Compiler Beta Sponsor Paywall',
      content: 'llvm paywall edition',
      read: 0,
      hidden: 1,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 4_000,
      'act-beta',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-pref-beta',
      'act-beta',
      'hide',
      now - 4_000,
      JSON.stringify({ auto: true, reason: 'preference_model' }),
    );

    insertTestArticle(db, {
      id: 'act-3',
      feedId: feedAlpha,
      title: 'Compiler Backend Clean',
      content: 'llvm instruction selection',
      read: 0,
      hidden: 1,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 5_000,
      'act-3',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-pref-3',
      'act-3',
      'hide',
      now - 5_000,
      JSON.stringify({ auto: true, reason: 'preference_model' }),
    );

    // Default `?from=/recovery` (`actionable`) skips `hoo-middle`!
    const defaultRecovery = (await load({
      params: { id: 'act-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/act-1?from=%2Frecovery'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(defaultRecovery.neighbors).toEqual({
      previous: null,
      next: 'act-2',
    });

    // `?from=/recovery?reason=all` includes `hoo-middle`!
    const allRecovery = (await load({
      params: { id: 'act-1' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/act-1?from=%2Frecovery%3Freason%3Dall',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(allRecovery.neighbors).toEqual({
      previous: null,
      next: 'hoo-middle',
    });

    // `?from=/recovery?reason=preference_model&feedId=rec-alpha` excludes manual `act-1` and `rec-beta`!
    const prefAlphaRecovery = (await load({
      params: { id: 'act-2' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/act-2?from=%2Frecovery%3Freason%3Dpreference_model%26feedId%3Drec-alpha',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(prefAlphaRecovery.neighbors).toEqual({
      previous: null,
      next: 'act-3',
    });

    // `?from=/recovery?reason=preference_model&q=-paywall` excludes `act-beta` via standalone negation!
    const negatedQueryRecovery = (await load({
      params: { id: 'act-2' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/act-2?from=%2Frecovery%3Freason%3Dpreference_model%26q%3D-paywall',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(negatedQueryRecovery.neighbors).toEqual({
      previous: null,
      next: 'act-3',
    });
  });

  it('resolves cached /digest neighbors for ?days=14 and active ?q= filters without AI calls', async () => {
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { refreshCombinedScore } = await import('#lib/server/scoring.ts');
    const db = testDb.db;
    const now = Date.now();
    const dayMs = 86_400_000;

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'false', now);

    const feedId = insertTestFeed(db, {
      id: 'dig14-feed',
      title: 'Systems Weekly',
      now,
    });
    const duplicateTitleFeedId = insertTestFeed(db, {
      id: 'dig14-feed-b',
      title: 'Systems Weekly',
      now,
    });
    insertTestArticle(db, {
      id: 'd14-recent-rust',
      feedId,
      title: 'Rust Async Traits Update',
      heuristicScore: 50,
      publishedAt: now - 2 * dayMs,
      fetchedAt: now - 2 * dayMs,
      now,
    });
    insertTestArticle(db, {
      id: 'd14-older-go',
      feedId: duplicateTitleFeedId,
      title: 'Go Runtime Garbage Collector',
      heuristicScore: 50,
      publishedAt: now - 10 * dayMs,
      fetchedAt: now - 10 * dayMs,
      now,
    });
    insertTestArticle(db, {
      id: 'd14-older-rust',
      feedId,
      title: 'Rust Borrow Checker Internals',
      heuristicScore: 50,
      publishedAt: now - 11 * dayMs,
      fetchedAt: now - 11 * dayMs,
      now,
    });

    for (const [id, aiScore] of [
      ['d14-recent-rust', 1.0],
      ['d14-older-go', 0.55],
      ['d14-older-rust', 0.05],
    ] as const) {
      db.prepare(
        `INSERT OR REPLACE INTO article_ai_metadata (
          article_id, analysis_status, ai_relevance_score, quality_score, novelty_score, created_at
        ) VALUES (?, 'ready', ?, ?, ?, ?)`,
      ).run(id, aiScore, aiScore, aiScore, now);
      refreshCombinedScore(id);
    }

    await getWeeklyDigestArticles({ now, windowDays: 7 });
    await getWeeklyDigestArticles({ now, windowDays: 14 });

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'true', now);
    aiSpy.mockClear();

    // 7-day digest only contains `d14-recent-rust`, while `?from=/digest?days=14` resolves 14-day neighbors!
    const load14 = (await load({
      params: { id: 'd14-recent-rust' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/d14-recent-rust?from=%2Fdigest%3Fdays%3D14',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(aiSpy).not.toHaveBeenCalled();
    expect(load14.returnPath).toBe('/digest?days=14');
    expect(load14.neighbors.next).toBe('d14-older-go');

    // Filtered `?from=/digest?days=14&q=Rust` skips `d14-older-go` in the All Included list!
    const load14Filtered = (await load({
      params: { id: 'd14-recent-rust' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/d14-recent-rust?from=%2Fdigest%3Fdays%3D14%26q%3DRust',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(aiSpy).not.toHaveBeenCalled();
    expect(load14Filtered.returnPath).toBe('/digest?days=14&q=Rust');
    expect(load14Filtered.neighbors).toEqual({
      previous: null,
      next: 'd14-older-rust',
    });

    // Source-filtered `?from=/digest?days=14&feedId=dig14-feed` isolates `dig14-feed` even when another feed shares the same title!
    const load14FeedFiltered = (await load({
      params: { id: 'd14-recent-rust' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/d14-recent-rust?from=%2Fdigest%3Fdays%3D14%26feedId%3Ddig14-feed',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(aiSpy).not.toHaveBeenCalled();
    expect(load14FeedFiltered.returnPath).toBe(
      '/digest?days=14&feedId=dig14-feed',
    );
    expect(load14FeedFiltered.neighbors).toEqual({
      previous: null,
      next: 'd14-older-rust',
    });

    aiSpy.mockRestore();
  });

  it('omits unread AI metadata columns and proxyBaseUrl while preserving ai_summary, returnPath, and 401 guard', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, { id: 'meta-feed', now });
    insertTestArticle(db, { id: 'meta-1', feedId, now });

    db.prepare(
      `INSERT OR REPLACE INTO article_ai_metadata (
        id, article_id, summary, topics, content_type, explanation, analysis_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'ready', ?)`,
    ).run(
      'am-meta-1',
      'meta-1',
      'Concise AI summary',
      '["sqlite","sveltekit"]',
      'deep_dive',
      'Detailed ranking explanation',
      now,
    );

    await expect(
      load({
        params: { id: 'meta-1' },
        locals: {},
        url: new URL('http://localhost/articles/meta-1?from=%2Fsaved'),
      } as never),
    ).rejects.toMatchObject({ status: 401 });

    const loaded = (await load({
      params: { id: 'meta-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/meta-1?from=%2Fsaved'),
    } as never)) as Record<string, unknown> & {
      article: Record<string, unknown>;
      returnPath: string;
    };

    expect(loaded.returnPath).toBe('/saved');
    expect(loaded).not.toHaveProperty('proxyBaseUrl');
    expect(loaded.article.ai_summary).toBe('Concise AI summary');
    expect(loaded.article).not.toHaveProperty('topics');
    expect(loaded.article).not.toHaveProperty('content_type');
    expect(loaded.article).not.toHaveProperty('explanation');
  });

  it('treats removed current items strictly as ordering anchors without distorting diversity penalties, showHidden=1 caps, or 3-story digest themes', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { queryGlobalArticlePage } = await import('#lib/server/ranking.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);

    // 1. Global ranked stream: prolific feed has 4 items (`pro-1`..`pro-4`) and peer feed has `peer-mid` (score 74)
    // Live diversity order after hiding `pro-1` (score 95):
    //   `pro-2` (82, rank 1 -> 82), `pro-3` (81, rank 2 -> 78.5), `pro-4` (80, rank 3 -> 75) ALL beat `peer-mid` (74)!
    //   If `pro-1` polluted `ranked_article_ids`, `pro-4` would become rank 4 (`80 - 7.5 = 72.5`) and fall behind `peer-mid`!
    const proFeed = insertTestFeed(db, {
      id: 'anchor-pro',
      title: 'Prolific Anchor',
      now,
    });
    const peerFeed = insertTestFeed(db, {
      id: 'anchor-peer',
      title: 'Peer Anchor',
      now,
    });
    for (const [id, feedId, score, offsetSec] of [
      ['pro-1', proFeed, 95, 1],
      ['pro-2', proFeed, 82, 2],
      ['pro-3', proFeed, 81, 3],
      ['pro-4', proFeed, 80, 4],
      ['peer-mid', peerFeed, 74, 5],
    ] as const) {
      const ts = now - offsetSec * 1_000;
      insertTestArticle(db, {
        id,
        feedId,
        title: id,
        heuristicScore: score,
        publishedAt: ts,
        fetchedAt: ts,
        hidden: 0,
        now,
      });
      db.prepare('UPDATE articles SET combined_score = ? WHERE id = ?').run(
        score,
        id,
      );
    }
    applyArticleState({ articleIds: ['pro-1'], action: 'hide' });
    for (const [id, score] of [
      ['pro-1', 95],
      ['pro-2', 82],
      ['pro-3', 81],
      ['pro-4', 80],
      ['peer-mid', 74],
    ] as const) {
      db.prepare('UPDATE articles SET combined_score = ? WHERE id = ?').run(
        score,
        id,
      );
    }

    const liveRanked = queryGlobalArticlePage<{ id: string }>(db, {
      sort: 'ranked',
      limit: 10,
    }).articles.map((a) => a.id);
    expect(liveRanked).toEqual(['pro-2', 'pro-3', 'pro-4', 'peer-mid']);

    // Anchor `pro-1` (score 95) sits ahead of `pro-2`, and `pro-3`'s next neighbor is `pro-4` (NOT `peer-mid`)
    const fromPro1 = (await load({
      params: { id: 'pro-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/pro-1?from=%2F'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(fromPro1.neighbors).toEqual({ previous: null, next: 'pro-2' });

    // Now test anchor `pro-3` when `pro-3` is hidden (`pro-1` deleted so only `pro-2` and `pro-4` are live):
    // Live stream has `pro-2` (82, rank 1), `pro-4` (80, rank 2 -> 80), `peer-mid` (78).
    // With `pro-2` ahead of `pro-3` (81), `pro-3` has anchor score 81 -> `{ previous: 'pro-2', next: 'pro-4' }`.
    db.prepare('DELETE FROM articles WHERE id = ?').run('pro-1');
    applyArticleState({ articleIds: ['pro-3'], action: 'hide' });
    for (const [id, score] of [
      ['pro-2', 82],
      ['pro-3', 81],
      ['pro-4', 80],
      ['peer-mid', 74],
    ] as const) {
      db.prepare('UPDATE articles SET combined_score = ? WHERE id = ?').run(
        score,
        id,
      );
    }
    // Also add `pro-1b` (83) and `pro-2b` (82.5) so 3 live siblings (`pro-1b`, `pro-2b`, `pro-4`) exist:
    // Live ranks: `pro-1b` (1 -> 83), `pro-2b` (2 -> 82.5), `pro-4` (3 -> 80 > `peer-mid` 78)!
    // If hidden `pro-3` (81) had been counted in `ranked_article_ids`, `pro-4` would get rank 4 (`80 - 5 = 75 < 78`), flipping `pro-3.next` to `peer-mid`!
    for (const [id, score, offsetSec] of [
      ['pro-1b', 83, 1],
      ['pro-2b', 82.5, 2],
    ] as const) {
      const ts = now - offsetSec * 1_000;
      insertTestArticle(db, {
        id,
        feedId: proFeed,
        title: id,
        heuristicScore: score,
        publishedAt: ts,
        fetchedAt: ts,
        now,
      });
      db.prepare('UPDATE articles SET combined_score = ? WHERE id = ?').run(
        score,
        id,
      );
    }
    db.prepare('DELETE FROM articles WHERE id = ?').run('pro-2');

    const fromHiddenPro3 = (await load({
      params: { id: 'pro-3' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/pro-3?from=%2F'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(fromHiddenPro3.neighbors).toEqual({
      previous: 'pro-2b',
      next: 'pro-4',
    });

    // 2. `/feeds/[id]?showHidden=1`: 30 live `preference_model` items (`ah-01`..`ah-30`) + 1 restored `ah-restored` between `ah-29` and `ah-30` + 1 never-auto-hidden `ah-never`
    const showHiddenFeed = insertTestFeed(db, {
      id: 'anchor-show-hidden',
      title: 'Show Hidden Feed',
      now,
    });
    for (let i = 1; i <= 30; i += 1) {
      const id = `ah-${String(i).padStart(2, '0')}`;
      const ts = now - i * 2_000;
      insertTestArticle(db, {
        id,
        feedId: showHiddenFeed,
        title: `Auto Hidden ${i}`,
        publishedAt: ts,
        fetchedAt: ts,
        hidden: 1,
        now,
      });
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        `ui-${id}`,
        id,
        'hide',
        ts,
        JSON.stringify({ auto: true, reason: 'preference_model' }),
      );
    }

    const restoredTs = now - 29 * 2_000 - 1_000; // strictly between `ah-29` and `ah-30`
    insertTestArticle(db, {
      id: 'ah-restored',
      feedId: showHiddenFeed,
      title: 'Restored Auto Hidden',
      publishedAt: restoredTs,
      fetchedAt: restoredTs,
      hidden: 0,
      now,
    });
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-ah-restored',
      'ah-restored',
      'hide',
      restoredTs,
      JSON.stringify({ auto: true, reason: 'preference_model' }),
    );

    insertTestArticle(db, {
      id: 'ah-never',
      feedId: showHiddenFeed,
      title: 'Ordinary Visible Item',
      publishedAt: restoredTs - 100,
      fetchedAt: restoredTs - 100,
      hidden: 0,
      now,
    });

    const restoredShowHidden = (await load({
      params: { id: 'ah-restored' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/ah-restored?from=%2Ffeeds%2Fanchor-show-hidden%3FshowHidden%3D1',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    // Row #30 (`ah-30`) is NOT evicted by restored anchor `ah-restored`!
    expect(restoredShowHidden.neighbors).toEqual({
      previous: 'ah-29',
      next: 'ah-30',
    });

    const neverShowHidden = (await load({
      params: { id: 'ah-never' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/ah-never?from=%2Ffeeds%2Fanchor-show-hidden%3FshowHidden%3D1',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(neverShowHidden.neighbors).toEqual({ previous: null, next: null });

    // 3. `/digest` & `/digest?all=1` / `/digest?all=true`: hiding/disliking 1st story in a 4-article theme does NOT evict 3rd live theme story (`th-4`)
    // Isolate digest window by clearing earlier test articles in this case
    db.prepare('DELETE FROM articles').run();
    const digestFeed = insertTestFeed(db, {
      id: 'anchor-digest-feed',
      title: 'Digest Anchor Feed',
      now,
    });
    const digestTitles = [
      'Rust Borrow Checker Deep Dive',
      'Postgres Btree Page Split Analysis',
      'WebAssembly Component Model Runtime',
      'Linux IoUring Zero Copy Networking',
    ];
    insertTestArticle(db, {
      id: 'top-lead',
      feedId: digestFeed,
      title: 'Solar Neutrino Observatory Calibration',
      heuristicScore: 99,
      publishedAt: now - 500,
      fetchedAt: now - 500,
      read: 1,
      hidden: 0,
      now,
    });
    db.prepare('UPDATE articles SET combined_score = 99 WHERE id = ?').run(
      'top-lead',
    );
    for (let i = 1; i <= 4; i += 1) {
      const id = `th-${i}`;
      const ts = now - i * 1_000;
      insertTestArticle(db, {
        id,
        feedId: digestFeed,
        title: digestTitles[i - 1]!,
        heuristicScore: 90 - i,
        publishedAt: ts,
        fetchedAt: ts,
        read: 1,
        hidden: i === 1 ? 1 : 0,
        now,
      });
      db.prepare('UPDATE articles SET combined_score = ? WHERE id = ?').run(
        90 - i,
        id,
      );
    }
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, NULL)',
    ).run('ui-th-1-open', 'th-1', 'open', now + 100);
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, NULL)',
    ).run('ui-th-1-hide', 'th-1', 'hide', now + 200);

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run(
      'weekly_digest_cache',
      JSON.stringify({
        signature: 'fp-theme',
        generatedAt: now,
        windowDays: 7,
        source: 'ai',
        raw: {
          headline: 'Kernel Week',
          summary: 'Summary',
          takeaways: [],
          themes: [
            {
              name: 'Kernel Theme',
              summary: 'Four stories in theme',
              articleIds: ['th-1', 'th-2', 'th-3', 'th-4'],
            },
          ],
          topStories: [{ articleId: 'top-lead', reason: 'Lead story' }],
          topSignal: [{ articleId: 'top-lead', reason: 'Lead story' }],
          worthYourTime: [{ articleId: 'top-lead', reason: 'Lead story' }],
          whatChanged: [{ articleId: 'top-lead', reason: 'Lead story' }],
          missedStories: [],
        },
      }),
      now,
    );

    // `th-3` is the 2nd live story in the theme, so its `next` MUST be `th-4` (3rd live story, not evicted by hidden `th-1`)!
    const themeThird = (await load({
      params: { id: 'th-3' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/th-3?from=%2Fdigest'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(themeThird.neighbors).toEqual({
      previous: 'th-2',
      next: 'th-4',
    });

    // Hidden `th-1` acts strictly as an ordering anchor between `top-lead` and `th-2` in `?from=/digest?all=1` and `?from=/digest?all=true`
    for (const flag of ['1', 'true']) {
      const allDigest = (await load({
        params: { id: 'th-1' },
        locals: { sessionId: 'sess' },
        url: new URL(
          `http://localhost/articles/th-1?from=%2Fdigest%3Fall%3D${flag}`,
        ),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
      };
      expect(allDigest.neighbors).toEqual({
        previous: 'top-lead',
        next: 'th-2',
      });
    }
  });

  it('enforces exact /recovery?kind=hidden scope, rejects cleared items, and retracts neighbors on Undo across /saved, /recovery, and /search', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { applyArticleState, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);

    const feedId = insertTestFeed(db, {
      id: 'scope-undo-feed',
      title: 'Scope Undo Feed',
      now,
    });

    // Seed `/recovery` items:
    // - `rec-manual` (hidden=1, manual_hide, ts = now - 1000)
    // - `rec-hoo-restored` (restored hide_on_open item, hidden=0, prior hide_on_open at ts = now - 2000)
    // - `rec-rejected-only` (hidden=0, thumbs_down=1, ts = now - 2500)
    // - `rec-pref` (hidden=1, preference_model, ts = now - 3000)
    // - `rec-cleared` (cleared_at != null, hidden=0, thumbs_down=0)
    insertTestArticle(db, {
      id: 'rec-manual',
      feedId,
      title: 'Manual Hidden',
      hidden: 1,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 1_000,
      'rec-manual',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, NULL)',
    ).run('ui-rec-manual', 'rec-manual', 'hide', now - 1_000);

    insertTestArticle(db, {
      id: 'rec-hoo-restored',
      feedId,
      title: 'Restored Hide On Open',
      hidden: 0,
      now,
    });
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-rec-hoo',
      'rec-hoo-restored',
      'hide',
      now - 2_000,
      JSON.stringify({ auto: true, reason: 'hide_on_open' }),
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, NULL)',
    ).run('ui-rec-hoo-unhide', 'rec-hoo-restored', 'unhide', now - 1_500);

    insertTestArticle(db, {
      id: 'rec-rejected-only',
      feedId,
      title: 'Rejected Unhidden',
      hidden: 0,
      thumbsDown: 1,
      now,
    });
    db.prepare('UPDATE articles SET updated_at = ? WHERE id = ?').run(
      now - 2_500,
      'rec-rejected-only',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, NULL)',
    ).run('ui-rec-rej', 'rec-rejected-only', 'thumbs_down', now - 2_500);

    insertTestArticle(db, {
      id: 'rec-pref',
      feedId,
      title: 'Pref Auto Hidden',
      hidden: 1,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 3_000,
      'rec-pref',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-rec-pref',
      'rec-pref',
      'hide',
      now - 3_000,
      JSON.stringify({ auto: true, reason: 'preference_model' }),
    );

    insertTestArticle(db, {
      id: 'rec-cleared',
      feedId,
      title: 'Cleared Only',
      hidden: 0,
      now,
    });
    db.prepare('UPDATE articles SET cleared_at = ? WHERE id = ?').run(
      now - 500,
      'rec-cleared',
    );

    // `?from=/recovery?kind=hidden` includes `hide_on_open` anchor `rec-hoo-restored` and skips unhidden `rec-rejected-only`!
    const kindHiddenFromRestored = (await load({
      params: { id: 'rec-hoo-restored' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/rec-hoo-restored?from=%2Frecovery%3Fkind%3Dhidden',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(kindHiddenFromRestored.neighbors).toEqual({
      previous: 'rec-manual',
      next: 'rec-pref',
    });

    // Default `?from=/recovery` (`actionable`) rejects restored `hide_on_open` item!
    const defaultFromHooRestored = (await load({
      params: { id: 'rec-hoo-restored' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/rec-hoo-restored?from=%2Frecovery',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(defaultFromHooRestored.neighbors).toEqual({
      previous: null,
      next: null,
    });

    // Cleared item (`cleared_at !== null`) without hidden/rejected recovery history returns `{ previous: null, next: null }`
    const fromCleared = (await load({
      params: { id: 'rec-cleared' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/rec-cleared?from=%2Frecovery'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(fromCleared.neighbors).toEqual({ previous: null, next: null });

    // Undo tests:
    // Seed two live saved bookmarks (`bm-top`, `bm-bottom`) bracketing `undo-target`
    for (const [id, savedAt] of [
      ['bm-top', now + 60_000],
      ['bm-bottom', now - 60_000],
    ] as const) {
      insertTestArticle(db, {
        id,
        feedId,
        title: `Bookmark ${id}`,
        saved: 1,
        now,
      });
      db.prepare(
        'UPDATE articles SET saved_at = ?, updated_at = ? WHERE id = ?',
      ).run(savedAt, savedAt, id);
    }
    insertTestArticle(db, {
      id: 'undo-target',
      feedId,
      title: 'Undo Target',
      content: 'searchable undo target content',
      saved: 0,
      hidden: 0,
      now,
    });

    // 1. Save -> Undo retracts `'save'` so `/saved` and `/search?q=is:saved` return `{ previous: null, next: null }`
    const saveRes = applyArticleState({
      articleIds: ['undo-target'],
      action: 'save',
    });
    const undoSave = undoArticleState(saveRes.operationId);
    expect(undoSave.restoredArticleIds).toEqual(['undo-target']);

    const savedAfterUndo = (await load({
      params: { id: 'undo-target' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/undo-target?from=%2Fsaved'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(savedAfterUndo.neighbors).toEqual({ previous: null, next: null });

    const searchSavedAfterUndo = (await load({
      params: { id: 'undo-target' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/undo-target?from=%2Fsearch%3Fq%3Dis%253Asaved',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(searchSavedAfterUndo.neighbors).toEqual({
      previous: null,
      next: null,
    });

    // 2. Save (committed) -> Unsave -> Undo restores `saved = 1` and `/saved` neighbors!
    applyArticleState({
      articleIds: ['undo-target'],
      action: 'save',
    });
    const unsaveRes = applyArticleState({
      articleIds: ['undo-target'],
      action: 'unsave',
    });
    const undoUnsave = undoArticleState(unsaveRes.operationId);
    expect(undoUnsave.restoredArticleIds).toEqual(['undo-target']);

    const savedAfterUndoUnsave = (await load({
      params: { id: 'undo-target' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/undo-target?from=%2Fsaved'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(savedAfterUndoUnsave.neighbors).toEqual({
      previous: 'bm-top',
      next: 'bm-bottom',
    });

    // 3. Hide -> Undo retracts `'hide'` so `/recovery` and `/search?q=is:hidden` return `{ previous: null, next: null }`
    const hideRes = applyArticleState({
      articleIds: ['undo-target'],
      action: 'hide',
    });
    const undoHide = undoArticleState(hideRes.operationId);
    expect(undoHide.restoredArticleIds).toEqual(['undo-target']);

    const recoveryAfterUndoHide = (await load({
      params: { id: 'undo-target' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/undo-target?from=%2Frecovery'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(recoveryAfterUndoHide.neighbors).toEqual({
      previous: null,
      next: null,
    });

    const searchHiddenAfterUndoHide = (await load({
      params: { id: 'undo-target' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/undo-target?from=%2Fsearch%3Fq%3Dis%253Ahidden',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(searchHiddenAfterUndoHide.neighbors).toEqual({
      previous: null,
      next: null,
    });

    // 4. Never-unread & `unread -> Undo` on `/inbox`, `/feeds/[id]?unread=1`, and `/search?q=is:unread`:
    // Seed bracket unread items (`un-top`, `un-bottom`) and pre-read `pre-read-item`
    for (const [id, offsetMs] of [
      ['un-top', 10_000],
      ['un-bottom', 30_000],
    ] as const) {
      insertTestArticle(db, {
        id,
        feedId,
        title: `Unread ${id}`,
        content: 'unread scope token',
        publishedAt: now - offsetMs,
        fetchedAt: now - offsetMs,
        read: 0,
        hidden: 0,
        now,
      });
    }
    insertTestArticle(db, {
      id: 'pre-read-item',
      feedId,
      title: 'Pre Read Item',
      content: 'unread scope token',
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      read: 1,
      hidden: 0,
      now,
    });

    for (const unreadOrigin of [
      `/feeds/${feedId}?unread=1&sort=newest`,
      `/feeds/${feedId}?unread=1`,
      '/search?q=is%3Aunread+unread&sort=recent',
    ]) {
      const res = (await load({
        params: { id: 'pre-read-item' },
        locals: { sessionId: 'sess' },
        url: new URL(
          `http://localhost/articles/pre-read-item?from=${encodeURIComponent(unreadOrigin)}`,
        ),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
      };
      expect(res.neighbors).toEqual({ previous: null, next: null });
    }

    // Note: `load` recorded an `'open'` interaction on `pre-read-item` above; test fresh `pre-read-undo` for `unread -> Undo`!
    insertTestArticle(db, {
      id: 'pre-read-undo',
      feedId,
      title: 'Pre Read Undo',
      content: 'unread scope token',
      publishedAt: now - 21_000,
      fetchedAt: now - 21_000,
      read: 1,
      hidden: 0,
      now,
    });
    const markUnreadRes = applyArticleState({
      articleIds: ['pre-read-undo'],
      action: 'unread',
    });
    const undoUnread = undoArticleState(markUnreadRes.operationId);
    expect(undoUnread.restoredArticleIds).toEqual(['pre-read-undo']);

    for (const unreadOrigin of [
      `/feeds/${feedId}?unread=1&sort=newest`,
      `/feeds/${feedId}?unread=1`,
      '/search?q=is%3Aunread&sort=recent',
    ]) {
      const { resolveStreamNeighbors } =
        await import('#lib/server/reader-neighbors.ts');
      expect(
        resolveStreamNeighbors(
          db,
          {
            id: 'pre-read-undo',
            feed_id: feedId,
            published_at: now - 21_000,
            fetched_at: now - 21_000,
          },
          unreadOrigin,
        ).neighbors,
      ).toEqual({ previous: null, next: null });
    }

    // 5. Never-visible (`preference_model` auto-hidden, `restore -> Undo`, and `cleared_at`) on `/`, `/feeds/[id]`, single-feed fallback, and default `/search`:
    const { resolveStreamNeighbors } =
      await import('#lib/server/reader-neighbors.ts');
    const restorePrefRes = applyArticleState({
      articleIds: ['rec-pref'],
      action: 'restore',
    });
    const undoRestorePref = undoArticleState(restorePrefRes.operationId);
    expect(undoRestorePref.restoredArticleIds).toEqual(['rec-pref']);

    for (const neverVisibleId of ['rec-pref', 'rec-cleared']) {
      for (const visibleOrigin of [
        null,
        '/?sort=newest',
        '/',
        `/feeds/${feedId}?sort=newest`,
        `/feeds/${feedId}`,
        '/search?q=Hidden+OR+Cleared&sort=recent',
      ]) {
        expect(
          resolveStreamNeighbors(
            db,
            {
              id: neverVisibleId,
              feed_id: feedId,
              published_at: now - 3_000,
              fetched_at: now - 3_000,
            },
            visibleOrigin,
          ).neighbors,
        ).toEqual({ previous: null, next: null });
      }
    }
  });

  it('skips resolveStreamNeighbors on queued data requests while preserving SSR reloads and returnPath validation', async () => {
    const neighborsMod = await import('#lib/server/reader-neighbors.ts');
    const neighborSpy = vi.spyOn(neighborsMod, 'resolveStreamNeighbors');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);

    const feedId = insertTestFeed(db, { id: 'q-feed', now });
    insertTestArticle(db, {
      id: 'q-1',
      feedId,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      now,
    });
    insertTestArticle(db, {
      id: 'q-2',
      feedId,
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      now,
    });
    insertTestArticle(db, {
      id: 'q-3',
      feedId,
      publishedAt: now - 30_000,
      fetchedAt: now - 30_000,
      now,
    });

    try {
      const queuedDataLoad = (await load({
        params: { id: 'q-2' },
        locals: { sessionId: 'sess' },
        isDataRequest: true,
        url: new URL(
          'http://localhost/articles/q-2?mode=app&from=%2Finbox%3Fsort%3Dnewest&queued=1',
        ),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
        returnPath: string;
      };

      expect(neighborSpy).not.toHaveBeenCalled();
      expect(queuedDataLoad.returnPath).toBe('/?sort=newest');
      expect(queuedDataLoad.neighbors).toEqual({ previous: null, next: null });

      const unsafeQueuedLoad = (await load({
        params: { id: 'q-2' },
        locals: { sessionId: 'sess' },
        isDataRequest: true,
        url: new URL(
          'http://localhost/articles/q-2?from=%2F%2Fevil.example&queued=1',
        ),
      } as never)) as { returnPath: string };
      expect(neighborSpy).not.toHaveBeenCalled();
      expect(unsafeQueuedLoad.returnPath).toBe('/');

      const ssrReload = (await load({
        params: { id: 'q-2' },
        locals: { sessionId: 'sess' },
        isDataRequest: false,
        url: new URL(
          'http://localhost/articles/q-2?mode=app&from=%2F%3Fsort%3Dnewest&queued=1',
        ),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
        returnPath: string;
      };
      expect(neighborSpy).toHaveBeenCalledTimes(1);
      expect(ssrReload.returnPath).toBe('/?sort=newest');
      expect(ssrReload.neighbors).toEqual({
        previous: 'q-1',
        next: 'q-3',
      });

      const unqueuedBoundaryLoad = (await load({
        params: { id: 'q-2' },
        locals: { sessionId: 'sess' },
        isDataRequest: true,
        url: new URL(
          'http://localhost/articles/q-2?mode=app&from=%2F%3Fsort%3Dnewest',
        ),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
      };
      expect(neighborSpy).toHaveBeenCalledTimes(2);
      expect(unqueuedBoundaryLoad.neighbors).toEqual({
        previous: 'q-1',
        next: 'q-3',
      });
    } finally {
      neighborSpy.mockRestore();
    }
  });

  it('returns null neighbors when the opened article falls outside active stream filters', async () => {
    const { resolveStreamNeighbors } =
      await import('#lib/server/reader-neighbors.ts');
    const db = testDb.db;
    const now = Date.now();

    const techFeed = insertTestFeed(db, {
      id: 'filter-tech',
      category: 'Tech',
      now,
    });
    const sportsFeed = insertTestFeed(db, {
      id: 'filter-sports',
      category: 'Sports',
      now,
    });
    const disabledFeed = insertTestFeed(db, {
      id: 'filter-disabled',
      category: 'Tech',
      enabled: 0,
      now,
    });

    insertTestArticle(db, {
      id: 'tech-prev',
      feedId: techFeed,
      publishedAt: now - 5_000,
      fetchedAt: now - 5_000,
      saved: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'sports-mid',
      feedId: sportsFeed,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      saved: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'disabled-mid',
      feedId: disabledFeed,
      publishedAt: now - 12_000,
      fetchedAt: now - 12_000,
      now,
    });
    insertTestArticle(db, {
      id: 'tech-next',
      feedId: techFeed,
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      saved: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'hidden-only',
      feedId: techFeed,
      hidden: 1,
      publishedAt: now - 15_000,
      fetchedAt: now - 15_000,
      now,
    });
    insertTestArticle(db, {
      id: 'rejected-neighbor',
      feedId: techFeed,
      rejected: 1,
      thumbsDown: 1,
      fetchedAt: now - 18_000,
      now,
    });

    const sportsSeed = {
      id: 'sports-mid',
      feed_id: sportsFeed,
      published_at: now - 10_000,
      fetched_at: now - 10_000,
    };

    expect(
      resolveStreamNeighbors(db, sportsSeed, '/?category=Tech&sort=newest')
        .neighbors,
    ).toEqual({ previous: null, next: null });

    expect(
      resolveStreamNeighbors(
        db,
        {
          id: 'disabled-mid',
          feed_id: disabledFeed,
          published_at: now - 12_000,
          fetched_at: now - 12_000,
        },
        '/?sort=newest',
      ).neighbors,
    ).toEqual({ previous: null, next: null });

    expect(
      resolveStreamNeighbors(db, sportsSeed, `/feeds/${techFeed}?sort=newest`)
        .neighbors,
    ).toEqual({ previous: null, next: null });
    expect(
      resolveStreamNeighbors(db, sportsSeed, `/feeds/${techFeed}`).neighbors,
    ).toEqual({ previous: null, next: null });

    expect(resolveStreamNeighbors(db, sportsSeed, '/saved').neighbors).toEqual({
      previous: null,
      next: null,
    });

    expect(
      resolveStreamNeighbors(db, sportsSeed, '/recovery').neighbors,
    ).toEqual({ previous: null, next: null });
    expect(
      resolveStreamNeighbors(
        db,
        {
          id: 'hidden-only',
          feed_id: techFeed,
          published_at: now - 15_000,
          fetched_at: now - 15_000,
        },
        '/recovery?kind=rejected',
      ).neighbors,
    ).toEqual({ previous: null, next: null });

    expect(
      resolveStreamNeighbors(db, sportsSeed, '/search?q=is%3Asaved&sort=recent')
        .neighbors,
    ).toEqual({ previous: null, next: null });
  });

  it('uses index-backed SEARCH and LIMIT 1 seeks without CO-ROUTINE ordered or temp B-trees on cold lookups', async () => {
    const { resolveStreamNeighbors } =
      await import('#lib/server/reader-neighbors.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'plan-feed',
      category: 'Systems',
      now,
    });
    for (let i = 1; i <= 5; i += 1) {
      insertTestArticle(db, {
        id: `vis-${i}`,
        feedId,
        publishedAt: now - i * 1_000,
        fetchedAt: now - i * 1_000,
        saved: 1,
        read: 0,
        now,
      });
      db.prepare('UPDATE articles SET saved_at = ? WHERE id = ?').run(
        now - i * 1_000,
        `vis-${i}`,
      );
      insertTestArticle(db, {
        id: `rec-plan-${i}`,
        feedId,
        hidden: 1,
        rejected: i % 2,
        thumbsDown: i % 2,
        fetchedAt: now - i * 1_000,
        now,
      });
      db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
        now - i * 1_000,
        `rec-plan-${i}`,
      );
      insertTestArticle(db, {
        id: `hist-plan-${i}`,
        feedId,
        read: 1,
        hidden: 0,
        publishedAt: now - i * 1_000,
        fetchedAt: now - i * 1_000,
        now,
      });
      db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
        now - i * 1_000,
        `hist-plan-${i}`,
      );
    }

    const collectPlansFor = (
      seed: {
        id: string;
        feed_id: string;
        published_at: number;
        fetched_at: number;
      },
      from: string | null,
    ) => {
      const captured: Array<{ sql: string; params: unknown[] }> = [];
      const origPrepare = db.prepare.bind(db);
      const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
        sql: string,
      ) => {
        const stmt = origPrepare(sql);
        const origGet = stmt.get.bind(stmt);
        vi.spyOn(stmt, 'get').mockImplementation((...args: unknown[]) => {
          captured.push({ sql, params: args });
          return origGet(...args);
        });
        return stmt;
      }) as typeof db.prepare);

      try {
        const res = resolveStreamNeighbors(db, seed, from);
        expect(res.neighbors.previous).toBeTruthy();
        expect(res.neighbors.next).toBeTruthy();
      } finally {
        prepareSpy.mockRestore();
      }

      expect(captured.length).toBe(3);
      for (const [idx, query] of captured.entries()) {
        if (idx > 0) {
          expect(query.sql).toMatch(/\bLIMIT\s+1\b/i);
        }
        const planRows = origPrepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(
          ...query.params,
        ) as Array<{ detail: string }>;
        const details = planRows.map((row) => row.detail).join(' | ');
        expect(details).toContain('SEARCH');
        expect(details).not.toContain('CO-ROUTINE ordered');
        expect(details).not.toContain('USE TEMP B-TREE FOR ORDER BY');
      }
    };

    const visSeed = {
      id: 'vis-3',
      feed_id: feedId,
      published_at: now - 3_000,
      fetched_at: now - 3_000,
    };
    const recSeed = {
      id: 'rec-plan-3',
      feed_id: feedId,
      published_at: now - 3_000,
      fetched_at: now - 3_000,
    };
    const histSeed = {
      id: 'hist-plan-3',
      feed_id: feedId,
      published_at: now - 3_000,
      fetched_at: now - 3_000,
    };

    const runAllPlans = () => {
      collectPlansFor(visSeed, null);
      collectPlansFor(visSeed, '/?sort=newest');
      collectPlansFor(visSeed, '/?sort=oldest');
      collectPlansFor(visSeed, '/inbox?category=Systems&sort=newest');
      collectPlansFor(visSeed, `/feeds/${feedId}?sort=newest`);
      collectPlansFor(visSeed, `/feeds/${feedId}?unread=1&sort=oldest`);
      collectPlansFor(visSeed, '/saved');
      collectPlansFor(visSeed, '/saved?unread=1');
      collectPlansFor(visSeed, '/saved?unread=1&sort=oldest');
      collectPlansFor(histSeed, '/history');
      collectPlansFor(recSeed, '/recovery');
      collectPlansFor(recSeed, '/recovery?kind=hidden');
      collectPlansFor(recSeed, `/recovery?feedId=${feedId}`);
      collectPlansFor(visSeed, '/search?q=is%3Aunread&sort=recent');
    };

    runAllPlans();
    db.exec('ANALYZE');
    runAllPlans();
  });

  it('computes /history neighbors including pure hide_on_open items and recovers prior read_at after marking unread', async () => {
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { resolveStreamNeighbors } =
      await import('#lib/server/reader-neighbors.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    const feedId = insertTestFeed(db, { id: 'hist-neighbor-feed', now });
    for (const [id, readAt] of [
      ['h-top', now - 1_000],
      ['h-mid-open', now - 2_000],
      ['h-bottom', now - 3_000],
    ] as const) {
      insertTestArticle(db, {
        id,
        feedId,
        read: id === 'h-mid-open' ? 0 : 1,
        hidden: 0,
        publishedAt: readAt,
        fetchedAt: readAt,
        now,
      });
      if (id === 'h-mid-open') {
        recordInteraction(id, 'open');
      }
      db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
        readAt,
        id,
      );
    }

    // Pure hide_on_open story resolves exact /history neighbors
    expect(
      resolveStreamNeighbors(
        db,
        {
          id: 'h-mid-open',
          feed_id: feedId,
          published_at: now - 2_000,
          fetched_at: now - 2_000,
        },
        '/history',
      ).neighbors,
    ).toEqual({
      previous: 'h-top',
      next: 'h-bottom',
    });

    // Marking `h-mid-open` unread clears `read_at` in `articles` while preserving prior read timestamp recovery for `/history` reload
    applyArticleState({ articleIds: ['h-mid-open'], action: 'unread' });
    expect(
      resolveStreamNeighbors(
        db,
        {
          id: 'h-mid-open',
          feed_id: feedId,
          published_at: now - 2_000,
          fetched_at: now - 2_000,
        },
        '/history',
      ).neighbors,
    ).toEqual({
      previous: 'h-top',
      next: 'h-bottom',
    });

    // Never-read unread item returns `{ previous: null, next: null }` on `/history`
    insertTestArticle(db, {
      id: 'h-never-read',
      feedId,
      read: 0,
      hidden: 0,
      publishedAt: now - 2_500,
      fetchedAt: now - 2_500,
      now,
    });
    expect(
      resolveStreamNeighbors(
        db,
        {
          id: 'h-never-read',
          feed_id: feedId,
          published_at: now - 2_500,
          fetched_at: now - 2_500,
        },
        '/history',
      ).neighbors,
    ).toEqual({ previous: null, next: null });
  });

  it('skips non-matching cached digest windows, batches explicit-hide checks, and preserves story, theme, and allArticles neighbors', async () => {
    const { getCachedDigestNeighbors, getWeeklyDigestArticles } =
      await import('#lib/server/digest.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { refreshCombinedScore } = await import('#lib/server/scoring.ts');
    const db = testDb.db;
    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'false', now);

    const feedA = insertTestFeed(db, {
      id: 'dig-batch-a',
      title: 'Systems Feed',
      now,
    });
    const feedB = insertTestFeed(db, {
      id: 'dig-batch-b',
      title: 'Kernel Feed',
      now,
    });

    for (let i = 1; i <= 3; i += 1) {
      const id = `story-${i}`;
      insertTestArticle(db, {
        id,
        feedId: i % 2 === 0 ? feedB : feedA,
        title: `Unique Headline Alpha ${i} Beta`,
        heuristicScore: 95 - i,
        publishedAt: now - 5 * dayMs - i * 1_000,
        fetchedAt: now - 5 * dayMs - i * 1_000,
        now,
      });
      db.prepare(
        `INSERT OR REPLACE INTO article_ai_metadata (
          article_id, analysis_status, ai_relevance_score, quality_score, novelty_score, created_at
        ) VALUES (?, 'ready', ?, ?, ?, ?)`,
      ).run(id, 1 - i * 0.05, 0.9, 0.9, now);
      refreshCombinedScore(id);
    }

    for (let i = 1; i <= 3; i += 1) {
      insertTestArticle(db, {
        id: `theme-item-${i}`,
        feedId: feedA,
        title: `Rust Async Runtime Variant ${i} Deep Notes`,
        heuristicScore: 30 - i,
        publishedAt: now - 5 * dayMs - (20 + i) * 1_000,
        fetchedAt: now - 5 * dayMs - (20 + i) * 1_000,
        now,
      });
    }

    for (let i = 1; i <= 30; i += 1) {
      const id = `hidden-read-${i}`;
      insertTestArticle(db, {
        id,
        feedId: feedB,
        title: `Memo${i}`,
        heuristicScore: 10,
        read: 1,
        hidden: 1,
        publishedAt: now - 6 * dayMs - i * 1_000,
        fetchedAt: now - 6 * dayMs - i * 1_000,
        now,
      });
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        `auto-hide-${i}`,
        id,
        'hide',
        now - 6 * dayMs,
        JSON.stringify({ auto: 1, reason: 'hide_on_open' }),
      );
    }

    recordInteraction('hidden-read-2', 'hide');

    insertTestArticle(db, {
      id: 'recent-1d',
      feedId: feedA,
      title: 'Today Fresh Briefing Note',
      heuristicScore: 80,
      publishedAt: now - 2_000,
      fetchedAt: now - 2_000,
      now,
    });

    await getWeeklyDigestArticles({ now, windowDays: 7 });
    await getWeeklyDigestArticles({ now: now + 1, windowDays: 1 });
    await getWeeklyDigestArticles({ now: now + 2, windowDays: 3 });
    await getWeeklyDigestArticles({ now: now - 30 * dayMs, windowDays: 7 });
    await getWeeklyDigestArticles({ now, windowDays: 7, forceRefresh: true });

    const countQueriesDuring = (fn: () => unknown) => {
      const sqlStatements: string[] = [];
      const origPrepare = db.prepare.bind(db);
      const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
        sqlStatements.push(sql);
        return origPrepare(sql);
      }) as typeof db.prepare);
      try {
        const value = fn();
        return { value, sqlStatements };
      } finally {
        spy.mockRestore();
      }
    };

    insertTestArticle(db, {
      id: 'outside-all-windows',
      feedId: feedA,
      title: 'Twenty Days Ago Story',
      publishedAt: now - 20 * dayMs,
      fetchedAt: now - 20 * dayMs,
      now,
    });
    const outOfWindowRun = countQueriesDuring(() =>
      getCachedDigestNeighbors('outside-all-windows'),
    );
    expect(outOfWindowRun.value).toEqual({ previous: null, next: null });
    expect(
      outOfWindowRun.sqlStatements.filter((sql) =>
        sql.includes('AS rank_score'),
      ),
    ).toHaveLength(0);
    expect(
      outOfWindowRun.sqlStatements.filter((sql) =>
        sql.includes('FROM user_interactions'),
      ),
    ).toHaveLength(0);

    const explicitHiddenRun = countQueriesDuring(() =>
      getCachedDigestNeighbors('hidden-read-2', 7),
    );
    expect(explicitHiddenRun.value).toEqual({ previous: null, next: null });
    expect(
      explicitHiddenRun.sqlStatements.filter((sql) =>
        sql.includes('FROM user_interactions'),
      ).length,
    ).toBeLessThanOrEqual(1);

    const storyRun = countQueriesDuring(() =>
      getCachedDigestNeighbors('story-2'),
    );
    expect(storyRun.value).toEqual({
      previous: 'story-1',
      next: 'story-3',
    });
    expect(
      storyRun.sqlStatements.filter((sql) => sql.includes('AS rank_score')),
    ).toHaveLength(1);
    expect(
      storyRun.sqlStatements.filter((sql) =>
        sql.includes('FROM user_interactions'),
      ),
    ).toHaveLength(1);

    const themeNeighbors = getCachedDigestNeighbors('theme-item-2', 7);
    expect(themeNeighbors).toEqual({
      previous: 'theme-item-1',
      next: 'theme-item-3',
    });

    const allIncludedNeighbors = getCachedDigestNeighbors('hidden-read-1', 7);
    expect(allIncludedNeighbors.next).toBe('hidden-read-3');
  });

  it('anchors ranked reader reloads and mode switches on pre-open scores and unread state across /inbox, /, /today, and /feeds/[id]', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = Date.now();

    const prevJevKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'jev-reader-reload-test';

    try {
      const feedA = insertTestFeed(db, {
        id: 'reload-feed-a',
        title: 'Reload Feed A',
        category: 'Systems',
        now,
      });
      const feedB = insertTestFeed(db, {
        id: 'reload-feed-b',
        title: 'Reload Feed B',
        category: 'Compilers',
        now,
      });
      const feedC = insertTestFeed(db, {
        id: 'reload-feed-c',
        title: 'Reload Feed C',
        category: 'Storage',
        now,
      });

      // Seed closely scored unread articles (within 1 point so the +2 open read bonus
      // would otherwise push `rel-mid` above `rel-prev` and point `next` backward to `rel-prev`!),
      // plus cohort `combined_score` on `rel-next` that `open` invalidates, plus a read article
      // on Home / Today (`unreadOnly = false`) to verify `rel-mid` stays anchored in the unread partition.
      for (const spec of [
        {
          id: 'rel-prev',
          feedId: feedA,
          heuristic: 51,
          combined: null,
          read: 0,
          offsetMs: 2_000,
          hasAiMeta: true,
        },
        {
          id: 'rel-mid',
          feedId: feedB,
          heuristic: 50,
          combined: null,
          read: 0,
          offsetMs: 2_000,
          hasAiMeta: true,
        },
        {
          id: 'rel-next',
          feedId: feedC,
          heuristic: 44,
          combined: 49.5,
          read: 0,
          offsetMs: 2_000,
          hasAiMeta: false,
        },
        {
          id: 'rel-already-read',
          feedId: feedA,
          heuristic: 95,
          combined: null,
          read: 1,
          offsetMs: 1_000,
          hasAiMeta: true,
        },
      ] as const) {
        insertTestArticle(db, {
          id: spec.id,
          feedId: spec.feedId,
          heuristicScore: spec.heuristic,
          combinedScore: spec.combined,
          read: spec.read,
          publishedAt: now - spec.offsetMs,
          fetchedAt: now - spec.offsetMs,
          now,
        });
        db.prepare('UPDATE articles SET author = ? WHERE id = ?').run(
          'Shared Cohort Author',
          spec.id,
        );
        if (spec.hasAiMeta) {
          db.prepare(
            `INSERT OR REPLACE INTO article_ai_metadata (
               id, article_id, summary, topics, entities, analysis_status, processed_at, created_at
             ) VALUES (?, ?, 'Summary', '["systems","kernels"]', '["linux"]', 'ready', ?, ?)`,
          ).run(`meta-${spec.id}`, spec.id, now, now);
        }
      }

      // 1. Initial SSR open of `rel-mid` from `/`: resolves neighbors BEFORE marking read (+2 bonus)
      const initialInboxOpen = (await load({
        params: { id: 'rel-mid' },
        locals: { sessionId: 'sess' },
        isDataRequest: false,
        url: new URL('http://localhost/articles/rel-mid?from=%2F'),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
      };
      expect(initialInboxOpen.neighbors).toEqual({
        previous: 'rel-prev',
        next: 'rel-next',
      });

      // Verify `open` marked `rel-mid` read, boosted its live heuristic_score above `rel-prev` (54 > 51),
      // and cleared `combined_score` on cohort sibling `rel-next` (49.5 -> null, fallback 44).
      const postOpenMid = db
        .prepare(
          "SELECT read, heuristic_score FROM articles WHERE id = 'rel-mid'",
        )
        .get() as { read: number; heuristic_score: number };
      expect(postOpenMid.read).toBe(1);
      expect(postOpenMid.heuristic_score).toBeGreaterThan(51);
      expect(
        db
          .prepare("SELECT combined_score FROM articles WHERE id = 'rel-next'")
          .pluck()
          .get(),
      ).toBeNull();

      // 2. Reloads & mode switches (`?mode=iframe`, `?mode=app`) across `/` and `/today`
      //    all preserve `{ previous: 'rel-prev', next: 'rel-next' }` without pointing `next` backward to `rel-prev`!
      for (const reloadUrl of [
        'http://localhost/articles/rel-mid?from=%2F',
        'http://localhost/articles/rel-mid?mode=iframe&from=%2F',
        'http://localhost/articles/rel-mid?mode=app&from=%2F',
        'http://localhost/articles/rel-mid?mode=iframe&from=%2Ftoday',
      ]) {
        const reloaded = (await load({
          params: { id: 'rel-mid' },
          locals: { sessionId: 'sess' },
          isDataRequest: false,
          url: new URL(reloadUrl),
        } as never)) as {
          neighbors: { previous: string | null; next: string | null };
        };
        expect(reloaded.neighbors).toEqual({
          previous: 'rel-prev',
          next: 'rel-next',
        });
      }

      // 3. Single-feed ranked view (`/feeds/reload-single-feed` & `?unread=1`):
      const singleFeed = insertTestFeed(db, {
        id: 'reload-single-feed',
        title: 'Single Ranked Feed',
        now,
      });
      for (const [id, score] of [
        ['sf-prev', 51],
        ['sf-mid', 50],
        ['sf-next', 49],
      ] as const) {
        insertTestArticle(db, {
          id,
          feedId: singleFeed,
          heuristicScore: score,
          read: 0,
          publishedAt: now - 3_000,
          fetchedAt: now - 3_000,
          now,
        });
      }
      const initialFeedOpen = (await load({
        params: { id: 'sf-mid' },
        locals: { sessionId: 'sess' },
        isDataRequest: false,
        url: new URL(
          `http://localhost/articles/sf-mid?from=${encodeURIComponent(`/feeds/${singleFeed}`)}`,
        ),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
      };
      expect(initialFeedOpen.neighbors).toEqual({
        previous: 'sf-prev',
        next: 'sf-next',
      });

      for (const feedReloadFrom of [
        `/feeds/${singleFeed}`,
        `/feeds/${singleFeed}?unread=1`,
      ]) {
        const reloadedFeed = (await load({
          params: { id: 'sf-mid' },
          locals: { sessionId: 'sess' },
          isDataRequest: false,
          url: new URL(
            `http://localhost/articles/sf-mid?mode=iframe&from=${encodeURIComponent(feedReloadFrom)}`,
          ),
        } as never)) as {
          neighbors: { previous: string | null; next: string | null };
        };
        expect(reloadedFeed.neighbors).toEqual({
          previous: 'sf-prev',
          next: 'sf-next',
        });
      }

      // 4. Marking `sf-mid` unread and re-opening after its score changed starts a fresh open cycle cleanly.
      applyArticleState({ articleIds: ['sf-mid'], action: 'unread' });
      db.prepare('UPDATE articles SET heuristic_score = 75 WHERE id = ?').run(
        'sf-mid',
      );
      const reopenedTop = (await load({
        params: { id: 'sf-mid' },
        locals: { sessionId: 'sess' },
        isDataRequest: false,
        url: new URL(
          `http://localhost/articles/sf-mid?from=${encodeURIComponent(`/feeds/${singleFeed}`)}`,
        ),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
      };
      expect(reopenedTop.neighbors).toEqual({
        previous: null,
        next: 'sf-prev',
      });
      const reloadedReopenedTop = (await load({
        params: { id: 'sf-mid' },
        locals: { sessionId: 'sess' },
        isDataRequest: false,
        url: new URL(
          `http://localhost/articles/sf-mid?mode=app&from=${encodeURIComponent(`/feeds/${singleFeed}`)}`,
        ),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
      };
      expect(reloadedReopenedTop.neighbors).toEqual({
        previous: null,
        next: 'sf-prev',
      });
    } finally {
      if (prevJevKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = prevJevKey;
    }
  });

  it('resolves /saved stream neighbors across unread=1 and ranked, newest, and oldest sorts with anchor recovery', async () => {
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { resolveStreamNeighbors } =
      await import('#lib/server/reader-neighbors.ts');
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, { id: 'saved-neighbor-feed', now });

    const items = [
      { id: 'sv-1', savedAt: now - 4_000, read: 0, score: 40 },
      { id: 'sv-2', savedAt: now - 3_000, read: 1, score: 95 },
      { id: 'sv-3', savedAt: now - 2_000, read: 0, score: 80 },
      { id: 'sv-4', savedAt: now - 1_000, read: 0, score: 60 },
    ] as const;

    for (const item of items) {
      insertTestArticle(db, {
        id: item.id,
        feedId,
        saved: 1,
        read: item.read,
        heuristicScore: item.score,
        publishedAt: now - 10_000,
        fetchedAt: now - 10_000,
        now,
      });
      db.prepare(
        'UPDATE articles SET saved_at = ?, combined_score = ? WHERE id = ?',
      ).run(item.savedAt, item.score, item.id);
    }

    const seedFor = (id: string) => ({
      id,
      feed_id: feedId,
      published_at: now - 10_000,
      fetched_at: now - 10_000,
    });

    // Unread-only newest: [sv-4, sv-3, sv-1] (sv-2 is read)
    expect(
      resolveStreamNeighbors(db, seedFor('sv-3'), '/saved?unread=1').neighbors,
    ).toEqual({
      previous: 'sv-4',
      next: 'sv-1',
    });

    // Unread-only oldest: [sv-1, sv-3, sv-4]
    expect(
      resolveStreamNeighbors(db, seedFor('sv-3'), '/saved?unread=1&sort=oldest')
        .neighbors,
    ).toEqual({
      previous: 'sv-1',
      next: 'sv-4',
    });

    // All ranked: [sv-2 (95), sv-3 (80), sv-4 (60), sv-1 (40)]
    expect(
      resolveStreamNeighbors(db, seedFor('sv-3'), '/saved?sort=ranked')
        .neighbors,
    ).toEqual({
      previous: 'sv-2',
      next: 'sv-4',
    });

    // Unread ranked: [sv-3 (80), sv-4 (60), sv-1 (40)]
    expect(
      resolveStreamNeighbors(db, seedFor('sv-4'), '/saved?unread=1&sort=ranked')
        .neighbors,
    ).toEqual({
      previous: 'sv-3',
      next: 'sv-1',
    });

    // Anchor recovery after marking sv-3 read inside /saved?unread=1
    applyArticleState({ articleIds: ['sv-3'], action: 'read' });
    expect(
      resolveStreamNeighbors(db, seedFor('sv-3'), '/saved?unread=1').neighbors,
    ).toEqual({
      previous: 'sv-4',
      next: 'sv-1',
    });
  });

  it('reconstructs pre-open scores for /search relevance neighbors across keyword and filter-only queries', async () => {
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { resolveStreamNeighbors } =
      await import('#lib/server/reader-neighbors.ts');
    const {
      captureEffectiveScores,
      recordScoreChangesFromBeforeMap,
      withScoreMutationContext,
    } = await import('#lib/server/score-history.ts');
    const db = testDb.db;
    const now = Date.now();
    const baseTime = now - 60_000;
    const feedId = insertTestFeed(db, {
      id: 'search-ranked-feed',
      title: 'Search Ranked Feed',
      category: 'Tech',
      now,
    });

    const fixtures = [
      { id: 'sr-1', score: 90 },
      { id: 'sr-2', score: 70 },
      { id: 'sr-3', score: 50 },
    ] as const;

    for (const item of fixtures) {
      insertTestArticle(db, {
        id: item.id,
        feedId,
        title: 'Spectroscopy calibration notes',
        summary: 'Spectroscopy calibration summary.',
        content: 'Spectroscopy calibration body.',
        heuristicScore: item.score,
        publishedAt: baseTime,
        fetchedAt: baseTime,
        read: 0,
        now,
      });
      db.prepare('UPDATE articles SET combined_score = ? WHERE id = ?').run(
        item.score,
        item.id,
      );
    }

    const seed = {
      id: 'sr-2',
      feed_id: feedId,
      published_at: baseTime,
      fetched_at: baseTime,
    };

    // Before open: [sr-1 (90), sr-2 (70), sr-3 (50)]
    expect(
      resolveStreamNeighbors(db, seed, '/search?q=spectroscopy&sort=relevance')
        .neighbors,
    ).toEqual({
      previous: 'sr-1',
      next: 'sr-3',
    });
    expect(
      resolveStreamNeighbors(db, seed, '/search?q=is%3Aunread&sort=relevance')
        .neighbors,
    ).toEqual({
      previous: 'sr-1',
      next: 'sr-3',
    });

    // Opening sr-2 marks it read and mutates scores so live order would invert to [sr-2 (99), sr-3 (95), sr-1 (90)]
    applyArticleState({ articleIds: ['sr-2'], action: 'read' });
    withScoreMutationContext(
      { db, reason: 'open', triggerArticleId: 'sr-2' },
      () => {
        const before = captureEffectiveScores(db, ['sr-2', 'sr-3']);
        db.prepare(
          'UPDATE articles SET heuristic_score = ?, combined_score = ? WHERE id = ?',
        ).run(99, 99, 'sr-2');
        db.prepare(
          'UPDATE articles SET heuristic_score = ?, combined_score = ? WHERE id = ?',
        ).run(95, 95, 'sr-3');
        recordScoreChangesFromBeforeMap(db, before, {
          reason: 'open',
          triggerArticleId: 'sr-2',
          now: Date.now(),
        });
      },
    );

    // Reloading /search reader preserves pre-open neighbors for both keyword and filter-only relevance
    expect(
      resolveStreamNeighbors(db, seed, '/search?q=spectroscopy&sort=relevance')
        .neighbors,
    ).toEqual({
      previous: 'sr-1',
      next: 'sr-3',
    });
    expect(
      resolveStreamNeighbors(db, seed, '/search?q=is%3Aunread&sort=relevance')
        .neighbors,
    ).toEqual({
      previous: 'sr-1',
      next: 'sr-3',
    });

    // Marking sr-2 unread starts a fresh cycle using the updated live scores [sr-2 (99), sr-3 (95), sr-1 (90)]
    applyArticleState({ articleIds: ['sr-2'], action: 'unread' });
    db.prepare(
      'UPDATE articles SET heuristic_score = ?, combined_score = ? WHERE id = ?',
    ).run(99, 99, 'sr-2');
    expect(
      resolveStreamNeighbors(db, seed, '/search?q=spectroscopy&sort=relevance')
        .neighbors,
    ).toEqual({
      previous: null,
      next: 'sr-3',
    });
  });

  it('honors per-feed default_sort on bare /feeds/<id> origin while allowing explicit ?sort override', async () => {
    const { resolveStreamNeighbors } =
      await import('#lib/server/reader-neighbors.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'feed-oldest-default',
      title: 'Chronicle Feed',
      now,
    });
    db.prepare('UPDATE feeds SET default_sort = ? WHERE id = ?').run(
      'oldest',
      feedId,
    );

    insertTestArticle(db, {
      id: 'ord-1',
      feedId,
      title: 'Part 1 (Oldest)',
      heuristicScore: 20,
      publishedAt: now - 30_000,
      fetchedAt: now - 30_000,
      now,
    });
    insertTestArticle(db, {
      id: 'ord-2',
      feedId,
      title: 'Part 2 (Middle)',
      heuristicScore: 90,
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      now,
    });
    insertTestArticle(db, {
      id: 'ord-3',
      feedId,
      title: 'Part 3 (Newest)',
      heuristicScore: 50,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      now,
    });

    const seed = {
      id: 'ord-2',
      feed_id: feedId,
      published_at: now - 20_000,
      fetched_at: now - 20_000,
    };

    // Bare /feeds/<id> follows feeds.default_sort = 'oldest' (ord-1 -> ord-2 -> ord-3)
    expect(
      resolveStreamNeighbors(db, seed, `/feeds/${feedId}`).neighbors,
    ).toEqual({
      previous: 'ord-1',
      next: 'ord-3',
    });

    // Explicit ?sort=newest overrides feeds.default_sort (ord-3 -> ord-2 -> ord-1)
    expect(
      resolveStreamNeighbors(db, seed, `/feeds/${feedId}?sort=newest`)
        .neighbors,
    ).toEqual({
      previous: 'ord-3',
      next: 'ord-1',
    });
  });

  it('normalizes legacy /inbox origins to / and queries global or category stream neighbors instead of singleFeedNeighbors', async () => {
    const { resolveStreamNeighbors } =
      await import('#lib/server/reader-neighbors.ts');
    const db = testDb.db;
    const now = Date.now();
    const techFeedA = insertTestFeed(db, {
      id: 'inbox-tech-a',
      title: 'Tech A',
      category: 'Tech',
      now,
    });
    const techFeedB = insertTestFeed(db, {
      id: 'inbox-tech-b',
      title: 'Tech B',
      category: 'Tech',
      now,
    });
    const newsFeed = insertTestFeed(db, {
      id: 'inbox-news',
      title: 'News',
      category: 'News',
      now,
    });

    insertTestArticle(db, {
      id: 'inb-tech-top',
      feedId: techFeedA,
      title: 'Top Tech Story',
      heuristicScore: 95,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      now,
    });
    insertTestArticle(db, {
      id: 'inb-tech-mid',
      feedId: techFeedB,
      title: 'Middle Tech Story',
      heuristicScore: 70,
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      now,
    });
    insertTestArticle(db, {
      id: 'inb-news-low',
      feedId: newsFeed,
      title: 'Lower News Story',
      heuristicScore: 40,
      publishedAt: now - 30_000,
      fetchedAt: now - 30_000,
      now,
    });

    const midSeed = {
      id: 'inb-tech-mid',
      feed_id: techFeedB,
      published_at: now - 20_000,
      fetched_at: now - 20_000,
    };

    // Legacy /inbox spans feeds across the global stream (not singleFeedNeighbors, which would be { previous: null, next: null })
    expect(resolveStreamNeighbors(db, midSeed, '/inbox')).toEqual({
      returnPath: '/',
      neighbors: {
        previous: 'inb-tech-top',
        next: 'inb-news-low',
      },
    });

    // Legacy /inbox with category & sort filters to the category stream and preserves query params on returnPath
    expect(
      resolveStreamNeighbors(db, midSeed, '/inbox?category=Tech&sort=newest'),
    ).toEqual({
      returnPath: '/?category=Tech&sort=newest',
      neighbors: {
        previous: 'inb-tech-top',
        next: null,
      },
    });
  });
});
