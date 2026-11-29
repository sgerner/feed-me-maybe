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
});
