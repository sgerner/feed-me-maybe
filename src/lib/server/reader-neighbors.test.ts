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

  it('preserves explicit mode, falls back per-article when mode is omitted, and skips neighbor SQL only on queued data requests', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    const iframeFeed = insertTestFeed(db, {
      id: 'feed-iframe',
      title: 'Iframe Feed',
      now,
    });
    const tabFeed = insertTestFeed(db, {
      id: 'feed-tab',
      title: 'Tab Feed',
      now,
    });
    const defaultFeed = insertTestFeed(db, {
      id: 'feed-default',
      title: 'Default Feed',
      now,
    });
    db.prepare('UPDATE feeds SET open_mode = ? WHERE id = ?').run(
      'iframe',
      iframeFeed,
    );
    db.prepare('UPDATE feeds SET open_mode = ? WHERE id = ?').run(
      'tab',
      tabFeed,
    );

    insertTestArticle(db, {
      id: 'mode-1',
      feedId: iframeFeed,
      publishedAt: now - 1_000,
      fetchedAt: now - 1_000,
      now,
    });
    insertTestArticle(db, {
      id: 'mode-2',
      feedId: tabFeed,
      publishedAt: now - 2_000,
      fetchedAt: now - 2_000,
      now,
    });
    insertTestArticle(db, {
      id: 'mode-3',
      feedId: defaultFeed,
      publishedAt: now - 3_000,
      fetchedAt: now - 3_000,
      now,
    });

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('article_open_mode', 'proxy', now);

    // Omitted ?mode= resolves per-article feed_open_mode -> global article_open_mode -> 'app'
    const omittedIframe = (await load({
      params: { id: 'mode-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/mode-1?from=%2F%3Fsort%3Dnewest'),
      isDataRequest: false,
    } as never)) as {
      effectiveMode: string;
      neighbors: { previous: string | null; next: string | null };
    };
    expect(omittedIframe.effectiveMode).toBe('iframe');
    expect(omittedIframe.neighbors).toEqual({
      previous: null,
      next: 'mode-2',
    });

    //Explicit ?mode=app overrides feed_open_mode='iframe'
    const explicitApp = (await load({
      params: { id: 'mode-1' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/mode-1?mode=app&from=%2F%3Fsort%3Dnewest',
      ),
      isDataRequest: false,
    } as never)) as { effectiveMode: string };
    expect(explicitApp.effectiveMode).toBe('app');

    // feed_open_mode='tab' normalizes to 'app' in the in-app reader
    const tabNormalized = (await load({
      params: { id: 'mode-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/mode-2?from=%2F%3Fsort%3Dnewest'),
      isDataRequest: false,
    } as never)) as { effectiveMode: string };
    expect(tabNormalized.effectiveMode).toBe('app');

    // Feed without open_mode falls back to global article_open_mode ('proxy')
    const globalFallback = (await load({
      params: { id: 'mode-3' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/mode-3?from=%2F%3Fsort%3Dnewest'),
      isDataRequest: false,
    } as never)) as { effectiveMode: string };
    expect(globalFallback.effectiveMode).toBe('proxy');

    // Queued client `/__data.json` transition (`isDataRequest: true` + `queued=1`) skips server neighbor SQL
    const queuedDataLoad = (await load({
      params: { id: 'mode-2' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/mode-2?from=%2F%3Fsort%3Dnewest&queued=1',
      ),
      isDataRequest: true,
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };
    expect(queuedDataLoad.returnPath).toBe('/?sort=newest');
    expect(queuedDataLoad.neighbors).toEqual({ previous: null, next: null });

    // Full SSR reload (`isDataRequest: false`) on `?queued=1` STILL computes server neighbors
    const ssrQueuedReload = (await load({
      params: { id: 'mode-2' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/mode-2?from=%2F%3Fsort%3Dnewest&queued=1',
      ),
      isDataRequest: false,
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(ssrQueuedReload.neighbors).toEqual({
      previous: 'mode-1',
      next: 'mode-3',
    });
  });

  it('preserves filter parity across streams and treats removed items strictly as ordering anchors', async () => {
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { resolveStreamNeighbors } =
      await import('#lib/server/reader-neighbors.ts');
    const db = testDb.db;
    const now = Date.now();

    const techFeed = insertTestFeed(db, {
      id: 'parity-tech',
      title: 'Parity Tech',
      category: 'Tech',
      now,
    });
    const sciFeed = insertTestFeed(db, {
      id: 'parity-sci',
      title: 'Parity Science',
      category: 'Science',
      now,
    });

    // Seed 3 Tech articles (pt-1, pt-2, pt-3) and 1 Science article (ps-1)
    insertTestArticle(db, {
      id: 'pt-1',
      feedId: techFeed,
      title: 'SQLite Keyset One',
      content: 'sqlite cursor pagination guide',
      heuristicScore: 90,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      saved: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'pt-2',
      feedId: techFeed,
      title: 'SQLite Keyset Two',
      content: 'sqlite neighbor anchor middle',
      heuristicScore: 80,
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      saved: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'pt-3',
      feedId: techFeed,
      title: 'SQLite Keyset Three',
      content: 'sqlite tail item',
      heuristicScore: 70,
      publishedAt: now - 30_000,
      fetchedAt: now - 30_000,
      saved: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'ps-1',
      feedId: sciFeed,
      title: 'Biology Notes',
      content: 'non matching topic',
      heuristicScore: 85,
      publishedAt: now - 15_000,
      fetchedAt: now - 15_000,
      saved: 0,
      now,
    });
    db.prepare('UPDATE articles SET saved_at = ? WHERE id = ?').run(
      now - 1_000,
      'pt-1',
    );
    db.prepare('UPDATE articles SET saved_at = ? WHERE id = ?').run(
      now - 2_000,
      'pt-2',
    );
    db.prepare('UPDATE articles SET saved_at = ? WHERE id = ?').run(
      now - 3_000,
      'pt-3',
    );

    // Cache a 14-day digest before mutating `pt-2`
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'false', now);
    await getWeeklyDigestArticles({ now, windowDays: 14 });

    // 1. `/saved`: unsave `pt-2` via article-state API -> `pt-2` still resolves `{ previous: 'pt-1', next: 'pt-3' }`,
    //    `pt-1` skips `pt-2` (`next: 'pt-3'`), and never-saved `ps-1` returns `{ previous: null, next: null }`!
    applyArticleState({ action: 'unsave', articleIds: ['pt-2'] });
    expect(
      resolveStreamNeighbors(db, { id: 'pt-2', feed_id: techFeed }, '/saved')
        .neighbors,
    ).toEqual({ previous: 'pt-1', next: 'pt-3' });
    expect(
      resolveStreamNeighbors(db, { id: 'pt-1', feed_id: techFeed }, '/saved')
        .neighbors,
    ).toEqual({ previous: null, next: 'pt-3' });
    expect(
      resolveStreamNeighbors(db, { id: 'ps-1', feed_id: sciFeed }, '/saved')
        .neighbors,
    ).toEqual({ previous: null, next: null });

    // 2. Global `/?category=Tech`, `/inbox?category=Tech`, `/search?q=sqlite`, and `/digest?days=14&feedId=parity-tech`:
    //    Explicitly hide `pt-2` -> `pt-2` acts strictly as an ordering anchor,
    //    `pt-1` never sees `pt-2` (`next: 'pt-3'`), and opening `pt-2` under `/?category=Science` returns null neighbors!
    applyArticleState({ action: 'hide', articleIds: ['pt-2'] });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'pt-2', feed_id: techFeed },
        '/?category=Tech&sort=newest',
      ).neighbors,
    ).toEqual({ previous: 'pt-1', next: 'pt-3' });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'pt-1', feed_id: techFeed },
        '/?category=Tech',
      ).neighbors,
    ).toEqual({ previous: null, next: 'pt-3' });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'pt-3', feed_id: techFeed },
        '/?category=Tech',
      ).neighbors,
    ).toEqual({ previous: 'pt-1', next: null });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'pt-2', feed_id: techFeed },
        '/?category=Science',
      ).neighbors,
    ).toEqual({ previous: null, next: null });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'pt-2', feed_id: techFeed },
        '/search?q=sqlite+is%3Aunread&sort=recent',
      ).neighbors,
    ).toEqual({ previous: 'pt-1', next: 'pt-3' });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'ps-1', feed_id: sciFeed },
        '/search?q=sqlite',
      ).neighbors,
    ).toEqual({ previous: null, next: null });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'pt-2', feed_id: techFeed },
        '/digest?days=14&feedId=parity-tech&q=sqlite',
      ).neighbors,
    ).toEqual({ previous: 'pt-1', next: 'pt-3' });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'ps-1', feed_id: sciFeed },
        '/digest?days=14&feedId=parity-tech',
      ).neighbors,
    ).toEqual({ previous: null, next: null });

    // 3. `/feeds/[id]?showHidden=1` and `/recovery` filter scopes (`actionable`, `reason`, `kind`, `feedId`, negation `q`)
    const seedAutoHidden = (id: string, offsetMs: number, extraText = '') => {
      const ts = now - offsetMs;
      insertTestArticle(db, {
        id,
        feedId: techFeed,
        title: `Auto Hidden ${id}`,
        content: `filtered content ${extraText}`,
        hidden: 1,
        publishedAt: ts,
        fetchedAt: ts,
        now,
      });
      db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(ts, id);
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        `ui-${id}`,
        id,
        'hide',
        ts,
        '{"auto":true,"reason":"preference_model"}',
      );
    };
    seedAutoHidden('ah-1', 2_000, 'alpha');
    seedAutoHidden('ah-2', 4_000, 'paywall');
    seedAutoHidden('ah-3', 6_000, 'beta');

    // `hide_on_open` item excluded from default `/recovery` (`actionable`) but included in `?reason=hide_on_open`
    insertTestArticle(db, {
      id: 'hoo-1',
      feedId: techFeed,
      title: 'Hide On Open Story',
      read: 1,
      hidden: 1,
      publishedAt: now - 3_000,
      fetchedAt: now - 3_000,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 3_000,
      'hoo-1',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-hoo-1',
      'hoo-1',
      'hide',
      now - 3_000,
      '{"auto":true,"reason":"hide_on_open"}',
    );

    expect(
      resolveStreamNeighbors(
        db,
        { id: 'hoo-1', feed_id: techFeed },
        '/recovery',
      ).neighbors,
    ).toEqual({ previous: null, next: null });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'ah-2', feed_id: techFeed },
        '/feeds/parity-tech?showHidden=1',
      ).neighbors,
    ).toEqual({ previous: 'ah-1', next: 'ah-3' });

    // Standalone negation `?q=-paywall` excludes `ah-2`
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'ah-2', feed_id: techFeed },
        '/recovery?reason=preference_model&q=-paywall',
      ).neighbors,
    ).toEqual({ previous: null, next: null });

    // Restore `ah-2` -> still resolves ordering anchor in `/feeds/parity-tech?showHidden=1` and `/recovery?reason=preference_model`,
    // while returning null in `/recovery?kind=rejected`!
    applyArticleState({ action: 'restore', articleIds: ['ah-2'] });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'ah-2', feed_id: techFeed },
        '/feeds/parity-tech?showHidden=1',
      ).neighbors,
    ).toEqual({ previous: 'ah-1', next: 'ah-3' });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'ah-2', feed_id: techFeed },
        '/recovery?reason=preference_model&feedId=parity-tech',
      ).neighbors,
    ).toEqual({ previous: 'ah-1', next: 'ah-3' });
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'ah-2', feed_id: techFeed },
        '/recovery?kind=rejected',
      ).neighbors,
    ).toEqual({ previous: null, next: null });

    // Verify keyset neighbor query plan avoids full-stream window materialization on `/saved`
    const planRows = db
      .prepare(
        `
        EXPLAIN QUERY PLAN
        SELECT a.id
        FROM articles a JOIN feeds f ON f.id = a.feed_id
        WHERE (a.saved = 1) AND a.id != ?
          AND (COALESCE(a.saved_at, a.updated_at, a.fetched_at) < ?
               OR (COALESCE(a.saved_at, a.updated_at, a.fetched_at) = ? AND a.id < ?))
        ORDER BY COALESCE(a.saved_at, a.updated_at, a.fetched_at) DESC, a.id DESC
        LIMIT 1
      `,
      )
      .all('pt-1', now - 1_000, now - 1_000, 'pt-1') as Array<{
      detail: string;
    }>;
    expect(
      planRows.some((row) => row.detail.includes('idx_articles_saved_order')),
    ).toBe(true);
    expect(planRows.some((row) => row.detail.includes('USE TEMP B-TREE'))).toBe(
      false,
    );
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
    }

    const collectPlansFor = (
      seed: {
        id: string;
        feed_id: string;
        published_at: number;
        fetched_at: number;
      },
      from: string | null,
      expectedIndex?: string,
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
        if (idx > 0 && expectedIndex) {
          expect(details).toContain(expectedIndex);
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

    collectPlansFor(visSeed, null, 'idx_articles_feed_visible_order');
    collectPlansFor(visSeed, '/?sort=newest', 'idx_articles_visible_order');
    collectPlansFor(visSeed, '/?sort=oldest', 'idx_articles_visible_order');
    collectPlansFor(
      visSeed,
      '/inbox?category=Systems&sort=newest',
      'idx_articles_visible_order',
    );
    collectPlansFor(
      visSeed,
      `/feeds/${feedId}?sort=newest`,
      'idx_articles_feed_visible_order',
    );
    collectPlansFor(
      visSeed,
      `/feeds/${feedId}?unread=1&sort=oldest`,
      'idx_articles_feed_visible_order',
    );
    collectPlansFor(visSeed, '/saved', 'idx_articles_saved_order');
    collectPlansFor(
      recSeed,
      '/recovery',
      'idx_articles_recovery_uncleared_order',
    );
    collectPlansFor(
      recSeed,
      '/recovery?kind=hidden',
      'idx_articles_recovery_uncleared_order',
    );
    collectPlansFor(
      recSeed,
      `/recovery?feedId=${feedId}`,
      'idx_articles_feed_recovery_uncleared_order',
    );
    collectPlansFor(visSeed, '/search?q=is%3Aunread&sort=recent');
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

    const digestNow = Date.now() + 10;
    await getWeeklyDigestArticles({ now: digestNow, windowDays: 7 });
    await getWeeklyDigestArticles({ now: digestNow + 1, windowDays: 1 });
    await getWeeklyDigestArticles({ now: digestNow + 2, windowDays: 3 });
    await getWeeklyDigestArticles({
      now: digestNow - 30 * dayMs,
      windowDays: 7,
    });
    await getWeeklyDigestArticles({
      now: digestNow,
      windowDays: 7,
      forceRefresh: true,
    });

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
});
