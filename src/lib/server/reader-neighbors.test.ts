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

    // First open of `inbox-2` from `/inbox`: neighbors skip `inbox-read` and span feeds A and B
    const firstLoad = (await load({
      params: { id: 'inbox-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/inbox-2?mode=app&from=%2Finbox'),
    } as never)) as {
      article: { read: number };
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };

    expect(firstLoad.article.read).toBe(1);
    expect(firstLoad.returnPath).toBe('/inbox');
    expect(firstLoad.neighbors).toEqual({
      previous: 'inbox-1',
      next: 'inbox-3',
    });

    // Reloading `inbox-2` while it is now already `read = 1` still keeps its `/inbox` neighbors
    const reloaded = (await load({
      params: { id: 'inbox-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/inbox-2?mode=app&from=%2Finbox'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };

    expect(reloaded.returnPath).toBe('/inbox');
    expect(reloaded.neighbors).toEqual({
      previous: 'inbox-1',
      next: 'inbox-3',
    });

    // With `hide_on_open = true`, opening `inbox-1` resolves `next: 'inbox-3'` BEFORE hiding `inbox-1`
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    const hiddenOnOpenLoad = (await load({
      params: { id: 'inbox-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/inbox-1?mode=app&from=%2Finbox'),
    } as never)) as {
      article: { hidden: number; read: number };
      neighbors: { previous: string | null; next: string | null };
    };

    expect(hiddenOnOpenLoad.article.read).toBe(1);
    expect(hiddenOnOpenLoad.article.hidden).toBe(1);
    expect(hiddenOnOpenLoad.neighbors).toEqual({
      previous: null,
      next: 'inbox-3',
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

    // 5. `/search?q=sqlite&sort=recent` matches FTS results ordered by recent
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

  it('aligns neighbor lookups with auto-hidden feed lists and FTS/filter search ordering', async () => {
    const { resolveStreamNeighbors } = await import('./reader-neighbors');
    const { getFeedArticles } = await import('#lib/server/feed/articles.ts');
    const { searchArticles } = await import('#lib/server/search.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'feed-parity',
      title: 'Parity Feed',
      now,
    });

    for (const [index, id, body] of [
      [
        0,
        'hid-1',
        'rust compiler borrow checker borrow checker borrow checker',
      ],
      [1, 'hid-2', 'rust runtime notes'],
      [2, 'hid-3', 'rust compiler borrow checker'],
    ] as const) {
      insertTestArticle(db, {
        id,
        feedId,
        title: `Story ${id}`,
        content: body,
        hidden: 1,
        publishedAt: now - index * 5_000,
        fetchedAt: now - index * 5_000,
        now,
      });
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        `int-${id}`,
        id,
        'hide',
        now - index * 5_000,
        '{"auto":true,"reason":"preference_model"}',
      );
    }

    const hiddenList = getFeedArticles({
      feedId,
      showHiddenContent: true,
    }).articles.map((row) => row.id);
    expect(hiddenList).toEqual(['hid-1', 'hid-2', 'hid-3']);

    const hiddenMid = resolveStreamNeighbors(
      db,
      { id: 'hid-2', feed_id: feedId },
      `/feeds/${feedId}?showHidden=1`,
    );
    expect(hiddenMid.neighbors).toEqual({
      previous: 'hid-1',
      next: 'hid-3',
    });

    const relevanceIds = searchArticles({
      query: 'borrow is:hidden',
      sort: 'relevance',
    }).articles.map((row) => row.id);
    expect(relevanceIds).toEqual(['hid-1', 'hid-3']);

    const searchRelFirst = resolveStreamNeighbors(
      db,
      { id: relevanceIds[0], feed_id: feedId },
      '/search?q=borrow%20is%3Ahidden&sort=relevance',
    );
    expect(searchRelFirst.neighbors).toEqual({
      previous: null,
      next: relevanceIds[1],
    });

    const filterOnlyIds = searchArticles({
      query: 'is:hidden',
      sort: 'recent',
    }).articles.map((row) => row.id);
    expect(filterOnlyIds).toEqual(['hid-1', 'hid-2', 'hid-3']);

    const searchFilterMid = resolveStreamNeighbors(
      db,
      { id: 'hid-2', feed_id: feedId },
      '/search?q=is%3Ahidden',
    );
    expect(searchFilterMid.neighbors).toEqual({
      previous: 'hid-1',
      next: 'hid-3',
    });

    // Filter-only /search with sort=relevance coerces to recent order instead of returning null
    const coercedRelevanceMid = resolveStreamNeighbors(
      db,
      { id: 'hid-2', feed_id: feedId },
      '/search?q=is%3Ahidden&sort=relevance',
    );
    expect(coercedRelevanceMid.neighbors).toEqual({
      previous: 'hid-1',
      next: 'hid-3',
    });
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
    for (const [idx, id] of ['q-1', 'q-2', 'q-3'].entries()) {
      insertTestArticle(db, {
        id,
        feedId,
        publishedAt: now - (idx + 1) * 10_000,
        fetchedAt: now - (idx + 1) * 10_000,
        now,
      });
    }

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
      expect(queuedDataLoad.returnPath).toBe('/inbox?sort=newest');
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
      expect(ssrReload.neighbors).toEqual({ previous: 'q-1', next: 'q-3' });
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

  it('retains valid neighbors across reloads after hide_on_open, hide, thumbs_down, unsave, and restore, and honors /recovery reason/feedId/q filters', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { refreshCombinedScore } = await import('#lib/server/scoring.ts');
    const db = testDb.db;
    const now = Date.now();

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

    // Open `m-2` with default `hide_on_open = true`, then reload across streams
    const firstInboxLoad = (await load({
      params: { id: 'm-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/m-2?from=%2Finbox'),
    } as never)) as {
      article: { hidden: number };
      neighbors: { previous: string | null; next: string | null };
    };
    expect(firstInboxLoad.article.hidden).toBe(1);
    expect(firstInboxLoad.neighbors).toEqual({
      previous: 'm-1',
      next: 'm-3',
    });

    for (const fromPath of [
      '/inbox',
      '/?sort=newest',
      `/feeds/${feedId}?sort=newest`,
      `/feeds/${feedId}`,
      '/search?q=kernel&sort=recent',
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

    // Thumbs down `m-2` and reload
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

    // Save all 3, unsave `m-2`, and reload `?from=/saved` and `?from=/search?q=is:saved&sort=recent`
    for (const [idx, id] of ['m-1', 'm-2', 'm-3'].entries()) {
      db.prepare(
        'UPDATE articles SET saved = 1, saved_at = ? WHERE id = ?',
      ).run(now - (idx + 1) * 1_000, id);
    }
    applyArticleState({ articleIds: ['m-2'], action: 'unsave' });

    for (const savedFrom of ['/saved', '/search?q=is:saved&sort=recent']) {
      const reloadedSaved = (await load({
        params: { id: 'm-2' },
        locals: { sessionId: 'sess' },
        url: new URL(
          `http://localhost/articles/m-2?from=${encodeURIComponent(savedFrom)}`,
        ),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
      };
      expect(reloadedSaved.neighbors).toEqual({
        previous: 'm-1',
        next: 'm-3',
      });
    }
  });

  it('excludes hide_on_open items by default on /recovery, honors reason/feedId/q filters, and retains neighbors after restore', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);

    const feedAlpha = insertTestFeed(db, { id: 'rec-alpha', now });
    const feedBeta = insertTestFeed(db, { id: 'rec-beta', now });

    const seedRec = (
      id: string,
      fId: string,
      content: string,
      hiddenAt: number,
      meta: string,
    ) => {
      insertTestArticle(db, {
        id,
        feedId: fId,
        title: id,
        content,
        hidden: 1,
        fetchedAt: hiddenAt,
        now,
      });
      db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
        hiddenAt,
        id,
      );
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(`ui-${id}`, id, 'hide', hiddenAt, meta);
    };

    seedRec('act-1', feedAlpha, 'llvm clean', now - 1_000, '{}');
    seedRec(
      'hoo-mid',
      feedAlpha,
      'llvm auto open',
      now - 2_000,
      JSON.stringify({ auto: true, reason: 'hide_on_open' }),
    );
    seedRec(
      'act-2',
      feedAlpha,
      'llvm clean two',
      now - 3_000,
      JSON.stringify({ auto: true, reason: 'preference_model' }),
    );
    seedRec(
      'act-beta',
      feedBeta,
      'llvm paywall edition',
      now - 4_000,
      JSON.stringify({ auto: true, reason: 'preference_model' }),
    );
    seedRec(
      'act-3',
      feedAlpha,
      'llvm clean three',
      now - 5_000,
      JSON.stringify({ auto: true, reason: 'preference_model' }),
    );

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
      next: 'hoo-mid',
    });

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

    const negatedRecovery = (await load({
      params: { id: 'act-2' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/act-2?from=%2Frecovery%3Freason%3Dpreference_model%26q%3D-paywall',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(negatedRecovery.neighbors).toEqual({
      previous: null,
      next: 'act-3',
    });

    // Restore `act-2` and reload `?from=/recovery` -> still sits between `act-1` and `act-beta`
    applyArticleState({ articleIds: ['act-2'], action: 'restore' });
    const restoredRecovery = (await load({
      params: { id: 'act-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/act-2?from=%2Frecovery'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(restoredRecovery.neighbors).toEqual({
      previous: 'act-1',
      next: 'act-beta',
    });
  });

  it('uses index-backed SEARCH and LIMIT 1 keyset seeks without CO-ROUTINE ordered on cold lookups', async () => {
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
    }

    const verifyKeysetPlan = (
      seed: {
        id: string;
        feed_id: string;
        published_at: number;
        fetched_at: number;
      },
      from: string | null,
      options: { forbidTempBTree?: boolean } = {},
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
        if (options.forbidTempBTree) {
          expect(details).not.toContain('USE TEMP B-TREE');
        }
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

    verifyKeysetPlan(visSeed, null);
    verifyKeysetPlan(visSeed, '/?sort=newest');
    verifyKeysetPlan(visSeed, '/?sort=oldest');
    verifyKeysetPlan(visSeed, '/inbox?category=Systems&sort=newest');
    verifyKeysetPlan(visSeed, `/feeds/${feedId}?sort=newest`);
    verifyKeysetPlan(visSeed, `/feeds/${feedId}?unread=1&sort=oldest`);
    verifyKeysetPlan(visSeed, '/saved', { forbidTempBTree: true });
    verifyKeysetPlan(recSeed, '/recovery', { forbidTempBTree: true });
    verifyKeysetPlan(recSeed, '/recovery?kind=hidden', {
      forbidTempBTree: true,
    });
    verifyKeysetPlan(recSeed, `/recovery?feedId=${feedId}`, {
      forbidTempBTree: true,
    });
    verifyKeysetPlan(visSeed, '/search?q=is%3Aunread&sort=recent');
  });
});
