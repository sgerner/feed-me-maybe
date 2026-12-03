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

  it('returns per-article effectiveMode from server load when mode is omitted across mixed feeds and /recovery', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    const iframeFeed = insertTestFeed(db, {
      id: 'feed-iframe',
      title: 'Iframe Source',
      openMode: 'iframe',
      now,
    });
    const appFeed = insertTestFeed(db, {
      id: 'feed-app',
      title: 'App Source',
      openMode: 'app',
      now,
    });
    const tabFeed = insertTestFeed(db, {
      id: 'feed-tab',
      title: 'Tab Source',
      openMode: 'tab',
      now,
    });

    insertTestArticle(db, {
      id: 'rec-iframe',
      feedId: iframeFeed,
      title: 'Hidden Embedded Story',
      hidden: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'next-app',
      feedId: appFeed,
      title: 'Standard Reader Story',
      now,
    });
    insertTestArticle(db, {
      id: 'next-tab',
      feedId: tabFeed,
      title: 'Tab Feed Story Viewed In Reader',
      now,
    });

    // Opening from /recovery without ?mode= resolves feed's configured `iframe` mode
    const recoveryIframe = (await load({
      params: { id: 'rec-iframe' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/rec-iframe?from=%2Frecovery'),
    } as never)) as { effectiveMode: string };
    expect(recoveryIframe.effectiveMode).toBe('iframe');

    // Stepping onto an `app` feed without ?mode= resolves `app` even if global setting is `proxy`
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('article_open_mode', 'proxy', now);

    const appNeighbor = (await load({
      params: { id: 'next-app' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/next-app?from=%2Finbox'),
    } as never)) as { effectiveMode: string };
    expect(appNeighbor.effectiveMode).toBe('app');

    // Stepping onto a `tab` feed inside `/articles/[id]` falls back cleanly to in-app `app` mode
    const tabNeighbor = (await load({
      params: { id: 'next-tab' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/next-tab?from=%2Finbox'),
    } as never)) as { effectiveMode: string };
    expect(tabNeighbor.effectiveMode).toBe('app');
  });

  it('retains non-null previous and next exit neighbors when reloading after hide_on_open, unsave, hide, or restore', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'reload-feed',
      title: 'Reload Feed',
      now,
    });

    // 1. Reloading in `/inbox` and `/` and `/feeds/[id]` after `hide_on_open` or `hide`
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    for (const [idx, id] of ['h-1', 'h-2', 'h-3'].entries()) {
      insertTestArticle(db, {
        id,
        feedId,
        title: `Stream Story ${idx + 1}`,
        heuristicScore: 50,
        publishedAt: now - (idx + 1) * 10_000,
        fetchedAt: now - (idx + 1) * 10_000,
        read: 0,
        now,
      });
    }

    // First open triggers `hide_on_open` (`h-2` becomes read=1, hidden=1)
    await load({
      params: { id: 'h-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/h-2?from=%2Finbox'),
    } as never);

    const reloadInboxAfterHideOnOpen = (await load({
      params: { id: 'h-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/h-2?from=%2Finbox'),
    } as never)) as {
      article: { hidden: number };
      neighbors: { previous: string | null; next: string | null };
    };
    expect(reloadInboxAfterHideOnOpen.article.hidden).toBe(1);
    expect(reloadInboxAfterHideOnOpen.neighbors).toEqual({
      previous: 'h-1',
      next: 'h-3',
    });

    // Explicit `hide` on `h-2` and reload on `/` and `/feeds/reload-feed` (default ranked sort)
    applyArticleState({ articleIds: ['h-2'], action: 'hide' });
    const reloadHomeAfterHide = (await load({
      params: { id: 'h-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/h-2?from=%2F'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(reloadHomeAfterHide.neighbors).toEqual({
      previous: 'h-1',
      next: 'h-3',
    });

    const reloadFeedAfterHide = (await load({
      params: { id: 'h-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/h-2?from=%2Ffeeds%2Freload-feed'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(reloadFeedAfterHide.neighbors).toEqual({
      previous: 'h-1',
      next: 'h-3',
    });

    // 2. Reloading in `/saved` after `unsave`
    for (const [idx, id] of ['sv-1', 'sv-2', 'sv-3'].entries()) {
      insertTestArticle(db, {
        id,
        feedId,
        title: `Saved Story ${idx + 1}`,
        saved: 1,
        fetchedAt: now - (idx + 1) * 20_000,
        now,
      });
      db.prepare('UPDATE articles SET saved_at = ? WHERE id = ?').run(
        now - (idx + 1) * 5_000,
        id,
      );
    }
    applyArticleState({ articleIds: ['sv-2'], action: 'unsave' });

    const reloadSavedAfterUnsave = (await load({
      params: { id: 'sv-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/sv-2?from=%2Fsaved'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(reloadSavedAfterUnsave.neighbors).toEqual({
      previous: 'sv-1',
      next: 'sv-3',
    });

    // 3. Reloading in `/recovery` after `restore`
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);

    for (const [idx, id] of ['rv-1', 'rv-2', 'rv-3'].entries()) {
      insertTestArticle(db, {
        id,
        feedId,
        title: `Recovery Story ${idx + 1}`,
        hidden: 1,
        fetchedAt: now - 100_000,
        now,
      });
      db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
        now - (idx + 1) * 5_000,
        id,
      );
    }
    applyArticleState({ articleIds: ['rv-2'], action: 'restore' });

    const reloadRecoveryAfterRestore = (await load({
      params: { id: 'rv-2' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/rv-2?from=%2Frecovery'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(reloadRecoveryAfterRestore.neighbors).toEqual({
      previous: 'rv-1',
      next: 'rv-3',
    });
  });

  it('filters /recovery server neighbors by actionable default, reason, and FTS5 q parameters, and resolves 14-day /digest neighbors', async () => {
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'rec-filter-feed',
      title: 'Recovery Filter Feed',
      now,
    });

    insertTestArticle(db, {
      id: 'rf-manual-top',
      feedId,
      title: 'Compiler Optimization Notes',
      content: 'Manual hide compiler story',
      hidden: 1,
      fetchedAt: now - 40_000,
      now,
    });
    insertTestArticle(db, {
      id: 'rf-hoo-mid',
      feedId,
      title: 'Compiler Hide On Open Story',
      content: 'Auto hidden on open compiler story',
      hidden: 1,
      fetchedAt: now - 35_000,
      now,
    });
    insertTestArticle(db, {
      id: 'rf-pref-mid',
      feedId,
      title: 'Compiler Preference Auto Hide',
      content: 'Preference model compiler story',
      hidden: 1,
      fetchedAt: now - 30_000,
      now,
    });
    insertTestArticle(db, {
      id: 'rf-other-topic',
      feedId,
      title: 'Gardening Tips Weekly',
      content: 'Soil and plants without tech keywords',
      hidden: 1,
      fetchedAt: now - 25_000,
      now,
    });
    insertTestArticle(db, {
      id: 'rf-manual-bot',
      feedId,
      title: 'Compiler Backend Architecture',
      content: 'Second manual compiler story',
      hidden: 1,
      fetchedAt: now - 20_000,
      now,
    });

    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 1_000,
      'rf-manual-top',
    );
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 2_000,
      'rf-hoo-mid',
    );
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 3_000,
      'rf-pref-mid',
    );
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 4_000,
      'rf-other-topic',
    );
    db.prepare('UPDATE articles SET hidden_at = ? WHERE id = ?').run(
      now - 5_000,
      'rf-manual-bot',
    );

    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('ui-hoo', 'rf-hoo-mid', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}'),
         ('ui-pref', 'rf-pref-mid', 'hide', ?, '{"auto":true,"reason":"preference_model"}'),
         ('ui-man-1', 'rf-manual-top', 'hide', ?, '{}'),
         ('ui-man-2', 'rf-manual-bot', 'hide', ?, '{}')`,
    ).run(now - 2_000, now - 3_000, now - 1_000, now - 5_000);

    // Default `/recovery` (`actionable`) excludes `rf-hoo-mid` (`hide_on_open`)
    const actionableLoad = (await load({
      params: { id: 'rf-manual-top' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/rf-manual-top?from=%2Frecovery'),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(actionableLoad.neighbors).toEqual({
      previous: null,
      next: 'rf-pref-mid',
    });

    // `/recovery?reason=all` includes `rf-hoo-mid`
    const allReasonLoad = (await load({
      params: { id: 'rf-manual-top' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/rf-manual-top?from=%2Frecovery%3Freason%3Dall',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(allReasonLoad.neighbors).toEqual({
      previous: null,
      next: 'rf-hoo-mid',
    });

    // `/recovery?reason=manual_hide&q=compiler` skips `rf-pref-mid` AND `rf-other-topic`
    const filteredManualSearchLoad = (await load({
      params: { id: 'rf-manual-top' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/rf-manual-top?from=%2Frecovery%3Freason%3Dmanual_hide%26q%3Dcompiler',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(filteredManualSearchLoad.neighbors).toEqual({
      previous: null,
      next: 'rf-manual-bot',
    });

    // 14-day `/digest?days=14` resolves cached 14-day neighbors without AI calls
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'false', now);
    const dayMs = 24 * 60 * 60 * 1000;
    insertTestArticle(db, {
      id: 'd14-recent',
      feedId,
      title: 'Recent Digest Item',
      heuristicScore: 95,
      publishedAt: now - 2 * dayMs,
      fetchedAt: now - 2 * dayMs,
      now,
    });
    insertTestArticle(db, {
      id: 'd14-older',
      feedId,
      title: 'Ten Days Ago Digest Item',
      heuristicScore: 85,
      publishedAt: now - 10 * dayMs,
      fetchedAt: now - 10 * dayMs,
      now,
    });
    await getWeeklyDigestArticles({ now, windowDays: 7 });
    await getWeeklyDigestArticles({ now, windowDays: 14 });
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'true', now);
    aiSpy.mockClear();

    const digest14Load = (await load({
      params: { id: 'd14-recent' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/d14-recent?from=%2Fdigest%3Fdays%3D14',
      ),
    } as never)) as {
      returnPath: string;
      neighbors: { previous: string | null; next: string | null };
    };
    expect(aiSpy).not.toHaveBeenCalled();
    expect(digest14Load.returnPath).toBe('/digest?days=14');
    expect(digest14Load.neighbors).toEqual({
      previous: null,
      next: 'd14-older',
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

  it('skips server neighbor SQL on SvelteKit data requests with queued=1 while resolving SSR and boundary requests normally', async () => {
    const neighborModule = await import('#lib/server/reader-neighbors.ts');
    const resolveSpy = vi.spyOn(neighborModule, 'resolveStreamNeighbors');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, { id: 'q-skip-feed', now });

    for (const [idx, id] of ['qs-1', 'qs-2', 'qs-3'].entries()) {
      insertTestArticle(db, {
        id,
        feedId,
        title: `Queued Story ${idx + 1}`,
        publishedAt: now - (idx + 1) * 1_000,
        fetchedAt: now - (idx + 1) * 1_000,
        now,
      });
    }

    try {
      // Client `/__data.json` transition with `queued=1`: skips `resolveStreamNeighbors`, preserves `returnPath`, still marks read
      const queuedDataRes = (await load({
        params: { id: 'qs-2' },
        locals: { sessionId: 'sess' },
        isDataRequest: true,
        url: new URL('http://localhost/articles/qs-2?from=%2Finbox&queued=1'),
      } as never)) as {
        article: { read: number };
        neighbors: { previous: string | null; next: string | null };
        returnPath: string;
      };
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(queuedDataRes.neighbors).toEqual({ previous: null, next: null });
      expect(queuedDataRes.returnPath).toBe('/inbox');
      expect(queuedDataRes.article.read).toBe(1);

      // Direct SSR reload (`isDataRequest: false`) EVEN if `queued=1` is in URL: still resolves server neighbors
      const ssrRes = (await load({
        params: { id: 'qs-2' },
        locals: { sessionId: 'sess' },
        isDataRequest: false,
        url: new URL('http://localhost/articles/qs-2?from=%2Finbox&queued=1'),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
      };
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(ssrRes.neighbors).toEqual({ previous: 'qs-1', next: 'qs-3' });
    } finally {
      resolveSpy.mockRestore();
    }
  });

  it('returns { previous: null, next: null } for never-member out-of-filter articles while preserving reload-after-triage exit anchors on /digest and /search', async () => {
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('ai_enabled', 'false', now);

    const feedTech = insertTestFeed(db, {
      id: 'f-tech',
      title: 'Tech Feed',
      category: 'Tech',
      now,
    });
    const feedCooking = insertTestFeed(db, {
      id: 'f-cook',
      title: 'Cooking Feed',
      category: 'Food',
      now,
    });

    const { refreshCombinedScore } = await import('#lib/server/scoring.ts');
    const setDigestAiScore = (id: string, score: number) => {
      db.prepare(
        `INSERT OR REPLACE INTO article_ai_metadata (
          article_id, analysis_status, ai_relevance_score, quality_score, novelty_score, created_at
        ) VALUES (?, 'ready', ?, ?, ?, ?)`,
      ).run(id, score, score, score, now);
      refreshCombinedScore(id);
    };

    insertTestArticle(db, {
      id: 'tech-1',
      feedId: feedTech,
      title: 'Rust Async Runtime',
      content: 'Tokio async rust systems guide',
      saved: 1,
      heuristicScore: 60,
      publishedAt: now - 5_000,
      fetchedAt: now - 5_000,
      now,
    });
    setDigestAiScore('tech-1', 1.0);
    insertTestArticle(db, {
      id: 'tech-2',
      feedId: feedTech,
      title: 'Rust Memory Layout',
      content: 'Borrow checker rust compiler internals',
      saved: 1,
      heuristicScore: 60,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      now,
    });
    setDigestAiScore('tech-2', 0.65);
    insertTestArticle(db, {
      id: 'tech-3',
      feedId: feedTech,
      title: 'Rust WebAssembly Notes',
      content: 'Wasm component model rust tooling',
      saved: 1,
      heuristicScore: 60,
      publishedAt: now - 15_000,
      fetchedAt: now - 15_000,
      now,
    });
    setDigestAiScore('tech-3', 0.45);
    insertTestArticle(db, {
      id: 'cook-never-member',
      feedId: feedCooking,
      title: 'Sourdough Starter Guide',
      content: 'Flour water salt fermentation',
      saved: 0,
      hidden: 0,
      heuristicScore: 80,
      publishedAt: now - 8_000,
      fetchedAt: now - 8_000,
      now,
    });
    insertTestArticle(db, {
      id: 'never-eligible-digest',
      feedId: feedTech,
      title: 'Initially Hidden Unread Story',
      content: 'Hidden before digest cache and never eligible',
      read: 0,
      hidden: 1,
      heuristicScore: 92,
      publishedAt: now - 7_000,
      fetchedAt: now - 7_000,
      now,
    });

    await getWeeklyDigestArticles({ now, windowDays: 7 });

    // Out-of-filter checks: `cook-never-member` was never in `f-tech`, `category=Tech`, `/saved`, `/recovery`, or `/search?q=rust`
    for (const origin of [
      '/feeds/f-tech',
      '/?category=Tech',
      '/saved',
      '/recovery',
      '/search?q=rust',
      '/digest?feedId=f-tech&all=1',
    ]) {
      const outOfFilter = (await load({
        params: { id: 'cook-never-member' },
        locals: { sessionId: 'sess' },
        url: new URL(
          `http://localhost/articles/cook-never-member?from=${encodeURIComponent(origin)}`,
        ),
      } as never)) as {
        neighbors: { previous: string | null; next: string | null };
      };
      expect(outOfFilter.neighbors, `origin=${origin}`).toEqual({
        previous: null,
        next: null,
      });
    }

    // `never-eligible-digest` was hidden+unread from birth without prior eligibility -> { previous: null, next: null }
    const neverEligibleDigest = (await load({
      params: { id: 'never-eligible-digest' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/never-eligible-digest?from=%2Fdigest%3Fall%3D1',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(neverEligibleDigest.neighbors).toEqual({
      previous: null,
      next: null,
    });

    // Reload-after-triage on `/search?q=rust+is%3Asaved` after unsaving `tech-2` retains `tech-1` and `tech-3`
    applyArticleState({ articleIds: ['tech-2'], action: 'unsave' });
    const searchReloadAfterUnsave = (await load({
      params: { id: 'tech-2' },
      locals: { sessionId: 'sess' },
      url: new URL(
        `http://localhost/articles/tech-2?from=${encodeURIComponent('/search?q=rust is:saved&sort=recent')}`,
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(searchReloadAfterUnsave.neighbors).toEqual({
      previous: 'tech-1',
      next: 'tech-3',
    });

    // Reload-after-triage on `/digest?feedId=f-tech&q=rust&all=1` after rejecting `tech-2` retains `tech-1` and `tech-3`
    applyArticleState({ articleIds: ['tech-2'], action: 'reject' });
    const digestReloadAfterReject = (await load({
      params: { id: 'tech-2' },
      locals: { sessionId: 'sess' },
      url: new URL(
        `http://localhost/articles/tech-2?from=${encodeURIComponent('/digest?feedId=f-tech&q=rust&all=1')}`,
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(digestReloadAfterReject.neighbors).toEqual({
      previous: 'tech-1',
      next: 'tech-3',
    });

    // Verify SQLite keyset query plans avoid TEMP B-TREE sorting on saved and recovery keyset seeks
    const savedKeysetPlan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id
         WHERE a.saved = 1 AND (
           COALESCE(a.saved_at, a.updated_at, a.fetched_at) < ?
           OR (COALESCE(a.saved_at, a.updated_at, a.fetched_at) = ? AND a.id < ?)
         )
         ORDER BY COALESCE(a.saved_at, a.updated_at, a.fetched_at) DESC, a.id DESC
         LIMIT 1`,
      )
      .all(now, now, 'tech-2') as Array<{ detail: string }>;
    expect(
      savedKeysetPlan.some((row) =>
        row.detail.includes('idx_articles_saved_order'),
      ),
    ).toBe(true);
    expect(
      savedKeysetPlan.some((row) => row.detail.includes('USE TEMP B-TREE')),
    ).toBe(false);
  });
});
