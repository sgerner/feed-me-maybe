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

  it('retains previous and next neighbors across reloads under hide_on_open on /, /today, /inbox, /feeds/[id], and /search', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    const feedId = insertTestFeed(db, {
      id: 'feed-reload',
      title: 'Reload Stream Feed',
      category: 'Tech',
      now,
    });
    const otherFeedId = insertTestFeed(db, {
      id: 'feed-other',
      title: 'Other Category Feed',
      category: 'Finance',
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
      id: 'rel-1',
      feedId,
      title: 'Anchor Query Alpha',
      content: 'anchor query keyword alpha',
      heuristicScore: 50,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'rel-hidden-other',
      feedId,
      title: 'Anchor Query Prehidden',
      content: 'anchor query keyword prehidden',
      heuristicScore: 50,
      publishedAt: now - 15_000,
      fetchedAt: now - 15_000,
      hidden: 1,
      read: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'rel-other-cat',
      feedId: otherFeedId,
      title: 'Anchor Query Finance',
      content: 'anchor query keyword finance',
      heuristicScore: 50,
      publishedAt: now - 18_000,
      fetchedAt: now - 18_000,
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'rel-2',
      feedId,
      title: 'Anchor Query Beta',
      content: 'anchor query keyword beta',
      heuristicScore: 50,
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'rel-3',
      feedId,
      title: 'Anchor Query Gamma',
      content: 'anchor query keyword gamma',
      heuristicScore: 50,
      publishedAt: now - 30_000,
      fetchedAt: now - 30_000,
      read: 0,
      now,
    });
    setAiScore('rel-1', 1.0);
    setAiScore('rel-hidden-other', 0.85);
    setAiScore('rel-other-cat', 0.8);
    setAiScore('rel-2', 0.5);
    setAiScore('rel-3', 0.05);

    // First open on `/` under `hide_on_open = true` marks `rel-2` read=1 and hidden=1
    const initialHomeLoad = (await load({
      params: { id: 'rel-2' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/rel-2?from=%2F%3Fcategory%3DTech',
      ),
    } as never)) as {
      article: { hidden: number; read: number };
      neighbors: { previous: string | null; next: string | null };
    };
    expect(initialHomeLoad.article.read).toBe(1);
    expect(initialHomeLoad.article.hidden).toBe(1);
    expect(initialHomeLoad.neighbors).toEqual({
      previous: 'rel-1',
      next: 'rel-3',
    });

    // Reload across `/`, `/today`, `/inbox`, `/feeds/[id]`, and `/search` while `rel-2` is hidden=1 and read=1
    const streamUrls = [
      '/?category=Tech',
      '/today?category=Tech&sort=newest',
      '/inbox?category=Tech',
      '/feeds/feed-reload?unread=1',
      '/search?q=anchor+query+category%3ATech+is%3Aunread&sort=recent',
    ];

    for (const fromPath of streamUrls) {
      const reloaded = (await load({
        params: { id: 'rel-2' },
        locals: { sessionId: 'sess' },
        url: new URL(
          `http://localhost/articles/rel-2?from=${encodeURIComponent(fromPath)}`,
        ),
      } as never)) as {
        returnPath: string;
        neighbors: { previous: string | null; next: string | null };
      };
      expect(reloaded.returnPath).toBe(fromPath);
      expect(reloaded.neighbors).toEqual({
        previous: 'rel-1',
        next: 'rel-3',
      });
    }
  });

  it('retains adjacent /saved neighbors after unsaving the active article and reloading', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, { id: 'feed-saved-anchor', now });
    insertTestArticle(db, {
      id: 'sav-1',
      feedId,
      title: 'Saved Latest',
      saved: 1,
      fetchedAt: now - 30_000,
      now,
    });
    insertTestArticle(db, {
      id: 'sav-2',
      feedId,
      title: 'Saved Middle',
      saved: 1,
      fetchedAt: now - 20_000,
      now,
    });
    insertTestArticle(db, {
      id: 'sav-unsaved-other',
      feedId,
      title: 'Other Unsaved Article',
      saved: 0,
      fetchedAt: now - 15_000,
      now,
    });
    insertTestArticle(db, {
      id: 'sav-3',
      feedId,
      title: 'Saved Earliest',
      saved: 1,
      fetchedAt: now - 10_000,
      now,
    });

    db.prepare('UPDATE articles SET saved_at = ? WHERE id = ?').run(
      now - 1_000,
      'sav-1',
    );
    db.prepare('UPDATE articles SET saved_at = ? WHERE id = ?').run(
      now - 5_000,
      'sav-2',
    );
    db.prepare('UPDATE articles SET saved_at = ? WHERE id = ?').run(
      now - 9_000,
      'sav-3',
    );

    // Unsave `sav-2` via article-state API (clears saved_at and bumps updated_at to now)
    applyArticleState({
      articleIds: ['sav-2'],
      action: 'unsave',
    });

    const reloaded = (await load({
      params: { id: 'sav-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/sav-2?from=%2Fsaved'),
    } as never)) as {
      article: { saved: number };
      returnPath: string;
      neighbors: { previous: string | null; next: string | null };
    };

    expect(reloaded.article.saved).toBe(0);
    expect(reloaded.returnPath).toBe('/saved');
    expect(reloaded.neighbors).toEqual({
      previous: 'sav-1',
      next: 'sav-3',
    });
  });

  it('applies default actionable reason, explicit reason, kind, feedId, and q filters to /recovery neighbors', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedA = insertTestFeed(db, { id: 'rec-feed-a', now });
    const feedB = insertTestFeed(db, { id: 'rec-feed-b', now });

    // `rec-open` hidden via hide_on_open (excluded from default `actionable` view)
    insertTestArticle(db, {
      id: 'rec-open',
      feedId: feedA,
      title: 'Opened Automatically Rust',
      content: 'rust systems article',
      hidden: 1,
      fetchedAt: now - 40_000,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 1_000,
      'rec-open',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-open-hide',
      'rec-open',
      'hide',
      now - 1_000,
      '{"auto":true,"reason":"hide_on_open"}',
    );

    // `rec-manual-top` manually hidden in feedA
    insertTestArticle(db, {
      id: 'rec-manual-top',
      feedId: feedA,
      title: 'Manual Hide Rust Top',
      content: 'rust compiler article',
      hidden: 1,
      fetchedAt: now - 35_000,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 2_000,
      'rec-manual-top',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('ui-man-top', 'rec-manual-top', 'hide', now - 2_000, '{}');

    // `rec-other-feed` manually hidden in feedB
    insertTestArticle(db, {
      id: 'rec-other-feed',
      feedId: feedB,
      title: 'Manual Hide Rust Other Feed',
      content: 'rust cargo article',
      hidden: 1,
      fetchedAt: now - 30_000,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 3_000,
      'rec-other-feed',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('ui-other-feed', 'rec-other-feed', 'hide', now - 3_000, '{}');

    // `rec-mid` rejected in feedA
    insertTestArticle(db, {
      id: 'rec-mid',
      feedId: feedA,
      title: 'Rejected Rust Middle',
      content: 'rust borrow checker',
      hidden: 1,
      rejected: 1,
      thumbsDown: 1,
      fetchedAt: now - 25_000,
      now,
    });
    db.prepare(
      'UPDATE articles SET hidden_at = ?, rejected_at = ? WHERE id = ?',
    ).run(now - 4_000, now - 4_000, 'rec-mid');

    // `rec-nonmatching-q` manually hidden in feedA without "rust"
    insertTestArticle(db, {
      id: 'rec-python',
      feedId: feedA,
      title: 'Manual Hide Python',
      content: 'python packaging notes',
      hidden: 1,
      fetchedAt: now - 22_000,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 5_000,
      'rec-python',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('ui-python', 'rec-python', 'hide', now - 5_000, '{}');

    // `rec-low` manually hidden in feedA with "rust"
    insertTestArticle(db, {
      id: 'rec-low',
      feedId: feedA,
      title: 'Manual Hide Rust Lower',
      content: 'rust async traits',
      hidden: 1,
      fetchedAt: now - 20_000,
      now,
    });
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 6_000,
      'rec-low',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('ui-low', 'rec-low', 'hide', now - 6_000, '{}');

    // 1. Bare `/recovery` defaults to `reason=actionable`, so `rec-open` (hide_on_open) is skipped!
    const defaultActionable = (await load({
      params: { id: 'rec-manual-top' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/rec-manual-top?from=%2Frecovery'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(defaultActionable.neighbors).toEqual({
      previous: null,
      next: 'rec-other-feed',
    });

    // 2. Explicit `/recovery?reason=all` includes `rec-open`
    const allReasons = (await load({
      params: { id: 'rec-manual-top' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/rec-manual-top?from=%2Frecovery%3Freason%3Dall',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(allReasons.neighbors).toEqual({
      previous: 'rec-open',
      next: 'rec-other-feed',
    });

    // 3. Combined `feedId` + `q=rust` + default actionable skips `rec-open`, `rec-other-feed`, and `rec-python`
    const scopedRecovery = (await load({
      params: { id: 'rec-mid' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/rec-mid?from=%2Frecovery%3FfeedId%3Drec-feed-a%26q%3Drust',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(scopedRecovery.neighbors).toEqual({
      previous: 'rec-manual-top',
      next: 'rec-low',
    });

    // 4. Explicit `kind=rejected` restricts to rejected items
    const rejectedOnly = (await load({
      params: { id: 'rec-mid' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/rec-mid?from=%2Frecovery%3Fkind%3Drejected',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(rejectedOnly.neighbors).toEqual({
      previous: null,
      next: null,
    });

    // 5. Restoring `rec-mid` and reloading `/articles/rec-mid?from=%2Frecovery%3FfeedId%3Drec-feed-a%26q%3Drust` retains its neighbors
    applyArticleState({
      articleIds: ['rec-mid'],
      action: 'restore',
    });
    const restoredReload = (await load({
      params: { id: 'rec-mid' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/rec-mid?from=%2Frecovery%3FfeedId%3Drec-feed-a%26q%3Drust',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(restoredReload.neighbors).toEqual({
      previous: 'rec-manual-top',
      next: 'rec-low',
    });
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

  it('uses index-backed LIMIT 1 keyset seeks without CO-ROUTINE ordered materialization on chronological and saved streams', async () => {
    const { effectiveTimestampExpression, savedTimestampExpression } =
      await import('#lib/server/ranking.ts');
    const db = testDb.db;

    const savedPlan = db
      .prepare(
        `
        EXPLAIN QUERY PLAN
        SELECT a.id AS id
        FROM articles a JOIN feeds f ON f.id = a.feed_id
        WHERE a.saved = 1
          AND ${savedTimestampExpression('a')} <= ?
          AND (${savedTimestampExpression('a')}, a.id) < (?, ?)
        ORDER BY ${savedTimestampExpression('a')} DESC, a.id DESC
        LIMIT 1
      `,
      )
      .all(1_700_000_000_000, 1_700_000_000_000, 'bm-10') as Array<{
      detail: string;
    }>;
    expect(
      savedPlan.some((row) => row.detail.includes('idx_articles_saved_order')),
    ).toBe(true);
    expect(
      savedPlan.some((row) => row.detail.includes('CO-ROUTINE ordered')),
    ).toBe(false);

    const feedChronoPlan = db
      .prepare(
        `
        EXPLAIN QUERY PLAN
        SELECT a.id AS id
        FROM articles a
        WHERE a.feed_id = ? AND a.hidden = 0 AND a.thumbs_down = 0
          AND ${effectiveTimestampExpression('a')} <= ?
          AND (${effectiveTimestampExpression('a')}, a.id) < (?, ?)
        ORDER BY ${effectiveTimestampExpression('a')} DESC, a.id DESC
        LIMIT 1
      `,
      )
      .all('feed-1', 1_700_000_000_000, 1_700_000_000_000, 'art-10') as Array<{
      detail: string;
    }>;
    expect(
      feedChronoPlan.some((row) => row.detail.includes('SEARCH a USING INDEX')),
    ).toBe(true);
    expect(
      feedChronoPlan.some((row) => row.detail.includes('CO-ROUTINE ordered')),
    ).toBe(false);
  });

  it('treats a removed current item strictly as an ordering anchor without perturbing live diversity ranks or returning as a neighbor', async () => {
    const { resolveStreamNeighbors } = await import('./reader-neighbors');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedA = insertTestFeed(db, {
      id: 'div-a',
      title: 'Div A',
      now,
    });
    const feedB = insertTestFeed(db, {
      id: 'div-b',
      title: 'Div B',
      now,
    });

    // `a-removed` was previously the highest-scoring story in Feed A (score 100),
    // `a-live` has score 99, and `b-live` has score 98.
    // If `a-removed` polluted live `feed_rank`, `a-live` would receive rank 2 (-3 diversity penalty -> 96)
    // and fall BEHIND `b-live` (98). Because `a-removed` is strictly an ordering anchor,
    // `a-live` keeps live `feed_rank = 1` (score 99) and stays AHEAD of `b-live` (score 98)!
    insertTestArticle(db, {
      id: 'a-removed',
      feedId: feedA,
      title: 'Removed Top Story',
      heuristicScore: 100,
      publishedAt: now - 1_000,
      fetchedAt: now - 1_000,
      read: 0,
      now,
    });
    applyArticleState({ articleIds: ['a-removed'], action: 'read' });
    applyArticleState({ articleIds: ['a-removed'], action: 'hide' });
    db.prepare('UPDATE articles SET heuristic_score = 100 WHERE id = ?').run(
      'a-removed',
    );

    insertTestArticle(db, {
      id: 'a-live',
      feedId: feedA,
      title: 'Live Story A',
      heuristicScore: 99,
      publishedAt: now - 1_000,
      fetchedAt: now - 1_000,
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'b-live',
      feedId: feedB,
      title: 'Live Story B',
      heuristicScore: 98,
      publishedAt: now - 1_000,
      fetchedAt: now - 1_000,
      read: 0,
      now,
    });

    const seedFor = (id: string, feedId: string) => ({
      id,
      feed_id: feedId,
      published_at: now - 1_000,
      fetched_at: now - 1_000,
    });

    // Live items see exact live order ['a-live', 'b-live'] and NEVER see `a-removed` as previous/next
    expect(
      resolveStreamNeighbors(db, seedFor('a-live', feedA), '/inbox').neighbors,
    ).toEqual({
      previous: null,
      next: 'b-live',
    });
    expect(
      resolveStreamNeighbors(db, seedFor('b-live', feedB), '/inbox').neighbors,
    ).toEqual({
      previous: 'a-live',
      next: null,
    });

    // Reloading `a-removed` itself still anchors ahead of `a-live` so the user can step into `a-live`
    expect(
      resolveStreamNeighbors(db, seedFor('a-removed', feedA), '/inbox')
        .neighbors,
    ).toEqual({
      previous: null,
      next: 'a-live',
    });
  });

  it('maintains exact stream parity across filtered streams (/inbox?category&sort, /feeds/[id], /digest?days&q&feedId&cluster)', async () => {
    const { resolveStreamNeighbors } = await import('./reader-neighbors');
    const { getFeedArticles } = await import('#lib/server/feed/articles.ts');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { GET } = await import('../../routes/api/articles/+server');
    const db = testDb.db;
    const now = Date.now();

    const techA = insertTestFeed(db, {
      id: 'par-tech-a',
      title: 'Tech Alpha',
      category: 'Tech',
      now,
    });
    const techB = insertTestFeed(db, {
      id: 'par-tech-b',
      title: 'Tech Beta',
      category: 'Tech',
      now,
    });
    const sci = insertTestFeed(db, {
      id: 'par-sci',
      title: 'Science Daily',
      category: 'Science',
      now,
    });

    const seeds = new Map<
      string,
      { id: string; feed_id: string; published_at: number; fetched_at: number }
    >();
    const seed = (
      id: string,
      feedId: string,
      title: string,
      score: number,
      ageMs: number,
      read = 0,
    ) => {
      const ts = now - ageMs;
      insertTestArticle(db, {
        id,
        feedId,
        title,
        summary: `${title} summary`,
        heuristicScore: score,
        publishedAt: ts,
        fetchedAt: ts,
        read,
        now,
      });
      seeds.set(id, {
        id,
        feed_id: feedId,
        published_at: ts,
        fetched_at: ts,
      });
    };

    seed('ta-1', techA, 'Rust Kernel Update', 95, 10_000);
    seed('tb-1', techB, 'Rust Async Runtime', 92, 20_000);
    seed('ta-2', techA, 'Rust Compiler Speedup', 88, 30_000);
    seed('ta-read', techA, 'Rust Old Notes', 99, 5_000, 1);
    seed('sci-1', sci, 'Quantum Biology', 99, 8_000);

    const assertNeighborWalkMatchesList = (
      expectedIds: string[],
      rawFrom: string,
    ) => {
      expect(expectedIds.length).toBeGreaterThan(0);
      for (let i = 0; i < expectedIds.length; i += 1) {
        const currentId = expectedIds[i]!;
        const expectedPrev = i > 0 ? expectedIds[i - 1]! : null;
        const expectedNext =
          i < expectedIds.length - 1 ? expectedIds[i + 1]! : null;
        expect(
          resolveStreamNeighbors(db, seeds.get(currentId)!, rawFrom).neighbors,
        ).toEqual({
          previous: expectedPrev,
          next: expectedNext,
        });
      }
    };

    // 1. /inbox?category=Tech&sort=oldest
    const inboxOldestRes = await GET({
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/api/articles?unread=1&category=Tech&sort=oldest&limit=25',
      ),
    } as never);
    const inboxOldest = (await inboxOldestRes.json()) as {
      articles: Array<{ id: string }>;
    };
    assertNeighborWalkMatchesList(
      inboxOldest.articles.map((a) => a.id),
      '/inbox?category=Tech&sort=oldest',
    );

    // 2. /?category=Tech&sort=newest (includes read Tech items, excludes Science)
    const homeNewestRes = await GET({
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/api/articles?category=Tech&sort=newest&limit=25',
      ),
    } as never);
    const homeNewest = (await homeNewestRes.json()) as {
      articles: Array<{ id: string }>;
    };
    assertNeighborWalkMatchesList(
      homeNewest.articles.map((a) => a.id),
      '/?category=Tech&sort=newest',
    );

    // 3. /feeds/par-tech-a?unread=1&sort=ranked
    const feedRanked = getFeedArticles({
      feedId: techA,
      unreadOnly: true,
      sort: 'ranked',
    });
    assertNeighborWalkMatchesList(
      feedRanked.articles.map((a) => a.id),
      `/feeds/${techA}?unread=1&sort=ranked`,
    );

    // 4. /digest?days=7&q=Rust&feedId=par-tech-a
    const digest = await getWeeklyDigestArticles({ windowDays: 7 });
    const digestFilteredIds = digest.allArticles
      .filter(
        (article) =>
          article.feed_id === techA &&
          article.title.toLowerCase().includes('rust'),
      )
      .map((article) => article.id);
    assertNeighborWalkMatchesList(
      digestFilteredIds,
      `/digest?days=7&q=Rust&feedId=${techA}`,
    );
  });

  it('skips server neighbor queries on queued=1 SvelteKit data requests while resolving on SSR reloads and preserving requested vs effective modes', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('article_open_mode', 'tab', now);
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);

    const proxyFeed = insertTestFeed(db, {
      id: 'mode-proxy-feed',
      title: 'Proxy Feed',
      openMode: 'proxy',
      now,
    });
    const inheritFeed = insertTestFeed(db, {
      id: 'mode-inherit-feed',
      title: 'Inherit Feed',
      now,
    });

    insertTestArticle(db, {
      id: 'm-1',
      feedId: proxyFeed,
      publishedAt: now - 1_000,
      fetchedAt: now - 1_000,
      now,
    });
    insertTestArticle(db, {
      id: 'm-2',
      feedId: proxyFeed,
      publishedAt: now - 2_000,
      fetchedAt: now - 2_000,
      now,
    });
    insertTestArticle(db, {
      id: 'm-3',
      feedId: inheritFeed,
      publishedAt: now - 3_000,
      fetchedAt: now - 3_000,
      now,
    });

    // Client data navigation with queued=1 skips server neighbor queries and resolves feed's effectiveMode when ?mode is omitted
    const queuedDataLoad = (await load({
      params: { id: 'm-2' },
      locals: { sessionId: 'sess' },
      isDataRequest: true,
      url: new URL(
        'http://localhost/articles/m-2?from=%2F%3Fsort%3Dnewest&queued=1',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      effectiveMode: string;
      returnPath: string;
    };
    expect(queuedDataLoad.neighbors).toEqual({ previous: null, next: null });
    expect(queuedDataLoad.effectiveMode).toBe('proxy');
    expect(queuedDataLoad.returnPath).toBe('/?sort=newest');

    // Full SSR reload (`isDataRequest: false`) still resolves server neighbors even if `?queued=1` is in the URL,
    // and honors explicit `?mode=iframe` over feed `open_mode = 'proxy'`
    const ssrReload = (await load({
      params: { id: 'm-2' },
      locals: { sessionId: 'sess' },
      isDataRequest: false,
      url: new URL(
        'http://localhost/articles/m-2?mode=iframe&from=%2F%3Fsort%3Dnewest&queued=1',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
      effectiveMode: string;
    };
    expect(ssrReload.neighbors).toEqual({ previous: 'm-1', next: 'm-3' });
    expect(ssrReload.effectiveMode).toBe('iframe');

    // Global `article_open_mode = 'tab'` normalizes to `'app'` inside `/articles/[id]` when feed open_mode is unset
    const fallbackModeLoad = (await load({
      params: { id: 'm-3' },
      locals: { sessionId: 'sess' },
      isDataRequest: true,
      url: new URL('http://localhost/articles/m-3?from=%2F&queued=1'),
    } as never)) as {
      effectiveMode: string;
    };
    expect(fallbackModeLoad.effectiveMode).toBe('app');
  });
});
