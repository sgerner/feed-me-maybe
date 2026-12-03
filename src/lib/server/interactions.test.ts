import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

describe('interaction side effects', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-interactions-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('hides an article when it is thumbed down', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-interactions', 'https://example.com/rss', 'Example', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'article-interactions',
      'feed-interactions',
      'https://example.com/articles/1',
      'Interaction Article',
      now,
      now,
      now,
    );

    recordInteraction('article-interactions', 'thumbs_down');

    const article = db
      .prepare(
        'SELECT hidden, thumbs_up, thumbs_down FROM articles WHERE id = ?',
      )
      .get('article-interactions') as {
      hidden: number;
      thumbs_up: number;
      thumbs_down: number;
    };
    const interaction = db
      .prepare(
        'SELECT interaction_type FROM user_interactions WHERE article_id = ? ORDER BY timestamp DESC LIMIT 1',
      )
      .get('article-interactions') as { interaction_type: string };

    expect(article.hidden).toBe(1);
    expect(article.thumbs_up).toBe(0);
    expect(article.thumbs_down).toBe(1);
    expect(interaction.interaction_type).toBe('thumbs_down');
  });

  it('restores and strongly boosts an auto-hidden article', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-boost', 'https://example.com/rss', 'Example Boost', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, hidden, thumbs_up, thumbs_down, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'article-boost',
      'feed-boost',
      'https://example.com/articles/boost',
      'Boosted Article',
      1,
      0,
      1,
      now,
      now,
      now,
    );

    recordInteraction('article-boost', 'boost');

    const article = db
      .prepare(
        'SELECT hidden, thumbs_up, thumbs_down FROM articles WHERE id = ?',
      )
      .get('article-boost') as {
      hidden: number;
      thumbs_up: number;
      thumbs_down: number;
    };
    const interaction = db
      .prepare(
        'SELECT interaction_type FROM user_interactions WHERE article_id = ? ORDER BY timestamp DESC LIMIT 1',
      )
      .get('article-boost') as { interaction_type: string };

    expect(article.hidden).toBe(0);
    expect(article.thumbs_up).toBe(1);
    expect(article.thumbs_down).toBe(0);
    expect(interaction.interaction_type).toBe('boost');
  });

  it('learns from an article open only once even when the reader reloads it', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-duplicate-open',
      'https://example.com/duplicate.xml',
      'Duplicate Open Feed',
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, author, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'article-duplicate-open',
      'feed-duplicate-open',
      'https://example.com/duplicate-open',
      'Repeated open article',
      'Repeated Open Author',
      now,
      now,
      now,
    );

    recordInteraction('article-duplicate-open', 'open');
    recordInteraction('article-duplicate-open', 'unread');
    const scoreAfterUnread = (
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .get('article-duplicate-open') as { heuristic_score: number }
    ).heuristic_score;
    recordInteraction('article-duplicate-open', 'open');

    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_interactions WHERE article_id = ? AND interaction_type = 'open'",
        )
        .get('article-duplicate-open'),
    ).toEqual({ count: 1 });
    expect(
      db
        .prepare(
          "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:repeated_open_author' AND polarity = 'positive'",
        )
        .get(),
    ).toEqual({ evidence_count: 1 });
    const article = db
      .prepare('SELECT read, heuristic_score FROM articles WHERE id = ?')
      .get('article-duplicate-open') as {
      read: number;
      heuristic_score: number;
    };
    expect(article.read).toBe(1);
    expect(article.heuristic_score).toBeGreaterThan(scoreAfterUnread);
  });

  it('records hide-on-open as automatic state, not repeated negative interaction', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-auto-hide',
      'https://example.com/auto-hide.xml',
      'Auto Hide Feed',
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'article-auto-hide',
      'feed-auto-hide',
      'https://example.com/auto-hide',
      'Automatically hidden article',
      now,
      now,
      now,
    );

    recordInteraction('article-auto-hide', 'open');
    recordInteraction('article-auto-hide', 'open');

    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('article-auto-hide'),
    ).toEqual({ hidden: 1 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_interactions WHERE article_id = ? AND interaction_type = 'hide' AND json_extract(metadata, '$.auto') = 1",
        )
        .get('article-auto-hide'),
    ).toEqual({ count: 1 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_preference_memory WHERE label LIKE 'author:%' AND polarity = 'negative'",
        )
        .get(),
    ).toEqual({ count: 0 });

    // Saved bookmarks are never hidden by hide_on_open
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, saved, hidden, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?)',
    ).run(
      'article-saved-open',
      'feed-auto-hide',
      'https://example.com/saved-open',
      'Saved bookmark opened',
      now,
      now,
      now,
    );
    recordInteraction('article-saved-open', 'open');
    expect(
      db
        .prepare('SELECT read, saved, hidden FROM articles WHERE id = ?')
        .get('article-saved-open'),
    ).toEqual({ read: 1, saved: 1, hidden: 0 });
  });

  it('records an unchanged like or dislike only once', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-repeated-reaction',
      'https://example.com/reactions.xml',
      'Reactions',
      now,
      now,
    );
    const insertArticle = db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, author, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertArticle.run(
      'article-repeated-like',
      'feed-repeated-reaction',
      'https://example.com/repeated-like',
      'Repeated like',
      'Like Author',
      now,
      now,
      now,
    );
    insertArticle.run(
      'article-repeated-dislike',
      'feed-repeated-reaction',
      'https://example.com/repeated-dislike',
      'Repeated dislike',
      'Dislike Author',
      now,
      now,
      now,
    );

    recordInteraction('article-repeated-like', 'thumbs_up');
    recordInteraction('article-repeated-like', 'thumbs_up');
    recordInteraction('article-repeated-dislike', 'thumbs_down');
    recordInteraction('article-repeated-dislike', 'thumbs_down');

    expect(
      db
        .prepare(
          "SELECT article_id, interaction_type, COUNT(*) AS count FROM user_interactions WHERE article_id IN ('article-repeated-like', 'article-repeated-dislike') GROUP BY article_id, interaction_type ORDER BY article_id",
        )
        .all(),
    ).toEqual([
      {
        article_id: 'article-repeated-dislike',
        interaction_type: 'thumbs_down',
        count: 1,
      },
      {
        article_id: 'article-repeated-like',
        interaction_type: 'thumbs_up',
        count: 1,
      },
    ]);
    expect(
      db
        .prepare(
          "SELECT label, polarity, evidence_count FROM user_preference_memory WHERE label IN ('author:like_author', 'author:dislike_author') ORDER BY label",
        )
        .all(),
    ).toEqual([
      {
        label: 'author:dislike_author',
        polarity: 'negative',
        evidence_count: 1,
      },
      { label: 'author:like_author', polarity: 'positive', evidence_count: 1 },
    ]);
  });

  it('guards repeat boost, supports unthumbs_up, bumps state_version, and reflects hide_on_open in article load', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-load', 'https://example.com/load.xml', 'Load Feed', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, author, state_version, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)',
    ).run(
      'article-load-1',
      'feed-load',
      'https://example.com/load-1',
      'Load Article',
      'Load Author',
      now,
      now,
      now,
    );

    const loaded = (await load({
      params: { id: 'article-load-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/article-load-1'),
    } as never)) as {
      article: { hidden: number; read: number; state_version: number };
    };
    expect(loaded.article.read).toBe(1);
    expect(loaded.article.hidden).toBe(1);
    expect(loaded.article.state_version).toBeGreaterThan(0);

    recordInteraction('article-load-1', 'boost');
    recordInteraction('article-load-1', 'boost');
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM user_interactions WHERE article_id = 'article-load-1' AND interaction_type = 'boost'",
        )
        .get(),
    ).toEqual({ c: 1 });
    expect(
      db
        .prepare(
          "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:load_author'",
        )
        .get(),
    ).toEqual({ evidence_count: 2 });

    recordInteraction('article-load-1', 'unthumbs_up');
    expect(
      db
        .prepare('SELECT thumbs_up FROM articles WHERE id = ?')
        .get('article-load-1'),
    ).toEqual({ thumbs_up: 0 });
    expect(
      db
        .prepare(
          "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:load_author'",
        )
        .get(),
    ).toEqual({ evidence_count: 1 });
  });

  it('immediately extracts and saves full text when opening a pending article in app mode', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, open_mode, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?)',
    ).run(
      'feed-app-open',
      'https://example.com/app-open.xml',
      'App Open Feed',
      '.story-content',
      'app',
      now,
      now,
    );
    db.prepare(
      `INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, content, state_version, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      'article-pending-app',
      'feed-app-open',
      'https://example.com/pending-story',
      'Pending Story',
      'Short RSS teaser.',
      '<p>Short RSS teaser.</p>',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('pending-crawl-job', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'article-pending-app',
        feedId: 'feed-app-open',
      }),
      now,
    );

    const spy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValueOnce({
        title: 'Pending Story',
        content:
          '<p>Immediate app mode extracted full article body with rich details saved directly to SQLite.</p>',
        imageUrl: 'https://example.com/story-cover.jpg',
      });

    try {
      const loaded = (await load({
        params: { id: 'article-pending-app' },
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/articles/article-pending-app?mode=app'),
      } as never)) as {
        article: { content: string; image_url: string; read: number };
      };

      expect(spy).toHaveBeenCalledWith(
        'https://example.com/pending-story',
        undefined,
        '.story-content',
      );
      expect(loaded.article.content).toContain(
        'Immediate app mode extracted full article body',
      );
      expect(loaded.article.image_url).toBe(
        'https://example.com/story-cover.jpg',
      );

      expect(
        db
          .prepare('SELECT content, image_url FROM articles WHERE id = ?')
          .get('article-pending-app'),
      ).toEqual({
        content:
          '<p>Immediate app mode extracted full article body with rich details saved directly to SQLite.</p>',
        image_url: 'https://example.com/story-cover.jpg',
      });
      expect(
        db
          .prepare("SELECT status FROM jobs WHERE id = 'pending-crawl-job'")
          .get(),
      ).toEqual({ status: 'completed' });
    } finally {
      spy.mockRestore();
    }
  });

  it('skips open side effects and positive preference deltas on hidden, rejected, and disliked articles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-guarded-open',
      'https://example.com/guarded-open.xml',
      'Guarded Open Source',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, url, title, author, read, hidden, rejected, thumbs_down, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
    );
    insertArticle.run(
      'guarded-hidden',
      'feed-guarded-open',
      'https://example.com/guarded-hidden',
      'Auto Hidden Candidate',
      'Guarded Hidden Author',
      1,
      0,
      0,
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'auto-hide-guarded',
      'guarded-hidden',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );

    insertArticle.run(
      'guarded-rejected',
      'feed-guarded-open',
      'https://example.com/guarded-rejected',
      'Rejected Candidate',
      'Guarded Rejected Author',
      0,
      1,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'guarded-disliked',
      'feed-guarded-open',
      'https://example.com/guarded-disliked',
      'Disliked Candidate',
      'Guarded Disliked Author',
      1,
      1,
      1,
      now,
      now,
      now,
    );

    expect(recordInteraction('guarded-hidden', 'open')).toEqual({
      read: false,
      hidden: true,
    });
    expect(recordInteraction('guarded-rejected', 'open')).toEqual({
      read: false,
      hidden: false,
    });

    const apiRes = await postInteraction({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ articleId: 'guarded-disliked', type: 'open' }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(apiRes.status).toBe(200);
    expect(await apiRes.json()).toEqual({
      success: true,
      read: false,
      hidden: true,
    });

    expect(
      db
        .prepare(
          "SELECT id, read FROM articles WHERE feed_id = 'feed-guarded-open' ORDER BY id",
        )
        .all(),
    ).toEqual([
      { id: 'guarded-disliked', read: 0 },
      { id: 'guarded-hidden', read: 0 },
      { id: 'guarded-rejected', read: 0 },
    ]);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_interactions WHERE article_id IN ('guarded-hidden', 'guarded-rejected', 'guarded-disliked') AND interaction_type = 'open'",
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_preference_memory WHERE label IN ('author:guarded_hidden_author', 'author:guarded_rejected_author', 'author:guarded_disliked_author')",
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(
      db
        .prepare(
          `SELECT COUNT(DISTINCT a.id) AS count
           FROM user_interactions ui
           JOIN articles a ON a.id = ui.article_id
           WHERE a.feed_id = 'feed-guarded-open'
             AND ui.interaction_type IN ('open', 'read', 'thumbs_up', 'boost', 'save')`,
        )
        .get(),
    ).toEqual({ count: 0 });
  });

  it('returns post-open read/hidden flags and keeps tab pagination duplicate-free across streams', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');
    const { GET: getArticles } =
      await import('../../routes/api/articles/+server');
    const { getFeedArticles } = await import('./feed/articles');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, open_mode, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'feed-tab-paging',
      'https://example.com/tab-paging.xml',
      'Tab Paging Feed',
      'tab',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, url, title, saved, read, hidden, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
    );
    const allIds: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const id = `tab-page-${i.toString().padStart(2, '0')}`;
      allIds.push(id);
      const ts = now - i * 1000;
      insertArticle.run(
        id,
        'feed-tab-paging',
        `https://example.com/${id}`,
        `Tab Story ${i}`,
        i === 0 ? 1 : 0,
        ts,
        ts,
        now,
        now,
      );
    }

    // Open two Page 1 tab articles while hide_on_open is false
    for (const openedId of ['tab-page-00', 'tab-page-01']) {
      const openRes = await postInteraction({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ articleId: openedId, type: 'open' }),
        }),
        locals: { sessionId: 'sess' },
      } as never);
      expect(await openRes.json()).toEqual({
        success: true,
        read: true,
        hidden: false,
      });
    }

    // Even when hide_on_open is true, saved=1 keeps hidden=false
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);
    const savedOpenRes = await postInteraction({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ articleId: 'tab-page-00', type: 'open' }),
      }),
      locals: { sessionId: 'sess' },
    } as never);
    expect(await savedOpenRes.json()).toEqual({
      success: true,
      read: true,
      hidden: false,
    });

    // Normal feed stream keeps all 25 Page 1 IDs in articles (removedFromPage = 0), preventing Page 1 duplicates on loadMore
    const page1Ids = allIds.slice(0, 25);
    const feedPage2Res = await getArticles({
      locals: { sessionId: 'sess' },
      url: new URL(
        `http://localhost/api/articles?feedId=feed-tab-paging&sort=newest&page=2&offset=25&excludeIds=${encodeURIComponent(page1Ids.join(','))}`,
      ),
    } as never);
    const feedPage2 = (await feedPage2Res.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(feedPage2.articles.map((a) => a.id)).toEqual(allIds.slice(25));

    // Unread stream (unread=1) excludes the 2 newly read items, so removedFromPage = 2 and excludeIds holds the 23 remaining Page 1 unread IDs
    const unreadRemainingPage1 = page1Ids.slice(2);
    const inboxPage2Res = await getArticles({
      locals: { sessionId: 'sess' },
      url: new URL(
        `http://localhost/api/articles?feedId=feed-tab-paging&unread=1&sort=newest&page=2&offset=${25 - 2}&excludeIds=${encodeURIComponent(unreadRemainingPage1.join(','))}`,
      ),
    } as never);
    const inboxPage2 = (await inboxPage2Res.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(inboxPage2.articles.map((a) => a.id)).toEqual(allIds.slice(25));

    // Auto-hidden boost candidate remains in showHiddenContent when no hide is sent
    insertArticle.run(
      'tab-boost-candidate',
      'feed-tab-paging',
      'https://example.com/boost-candidate',
      'Boost Candidate',
      0,
      now,
      now,
      now,
      now,
    );
    db.prepare(
      "UPDATE articles SET hidden = 1, hidden_at = ?, heuristic_score = 48 WHERE id = 'tab-boost-candidate'",
    ).run(now);
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'boost-candidate-auto-hide',
      'tab-boost-candidate',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );
    expect(
      getFeedArticles({
        feedId: 'feed-tab-paging',
        showHiddenContent: true,
      }).articles.map((a) => a.id),
    ).toContain('tab-boost-candidate');
  });

  it('clears hidden on thumbs_up when no active hide row remains while retaining active hides', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { listRecoveryArticles } = await import('./article-state');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-like-rejected',
      'https://example.com/like-rejected.xml',
      'Like Rejected Feed',
      now,
      now,
    );
    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, url, title, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-like-rejected', ?, ?, ?, ?, ?)`,
    );
    insertArticle.run(
      'rejected-only-item',
      'https://example.com/rejected-only',
      'Rejected Only',
      now,
      now,
      now,
    );
    insertArticle.run(
      'manual-hidden-rejected',
      'https://example.com/manual-hidden',
      'Manual Hidden And Rejected',
      now,
      now,
      now,
    );
    insertArticle.run(
      'model-hidden-item',
      'https://example.com/model-hidden',
      'Model Hidden Item',
      now,
      now,
      now,
    );

    recordInteraction('rejected-only-item', 'thumbs_down');
    recordInteraction('rejected-only-item', 'thumbs_up');
    expect(
      db
        .prepare(
          'SELECT hidden, hidden_at, rejected, thumbs_down, thumbs_up FROM articles WHERE id = ?',
        )
        .get('rejected-only-item'),
    ).toEqual({
      hidden: 0,
      hidden_at: null,
      rejected: 0,
      thumbs_down: 0,
      thumbs_up: 1,
    });
    expect(
      listRecoveryArticles({
        feedId: 'feed-like-rejected',
        reason: 'all',
      }).articles.map((a) => a.id),
    ).not.toContain('rejected-only-item');

    recordInteraction('manual-hidden-rejected', 'hide');
    recordInteraction('manual-hidden-rejected', 'thumbs_down');
    recordInteraction('manual-hidden-rejected', 'thumbs_up');
    expect(
      db
        .prepare(
          'SELECT hidden, rejected, thumbs_down, thumbs_up FROM articles WHERE id = ?',
        )
        .get('manual-hidden-rejected'),
    ).toEqual({
      hidden: 1,
      rejected: 0,
      thumbs_down: 0,
      thumbs_up: 1,
    });

    db.prepare(
      "UPDATE articles SET hidden = 1, hidden_at = ? WHERE id = 'model-hidden-item'",
    ).run(now);
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'model-hide-row',
      'model-hidden-item',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );
    recordInteraction('model-hidden-item', 'thumbs_up');
    expect(
      db
        .prepare('SELECT hidden, thumbs_up FROM articles WHERE id = ?')
        .get('model-hidden-item'),
    ).toEqual({ hidden: 1, thumbs_up: 1 });
  });

  it('rolls back hide_on_open via recordInteraction unread, re-learns on subsequent open, and upgrades thumbs_up to boost', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-open-rollback',
      'https://example.com/open-rollback.xml',
      'Open Rollback Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT OR REPLACE INTO articles
         (id, feed_id, url, title, author, state_version, fetched_at, created_at, updated_at)
       VALUES ('open-rb-1', 'feed-open-rollback', 'https://example.com/open-rb-1', 'Kernel Scheduler Analysis', 'Ken Thompson', 0, ?, ?, ?)`,
    ).run(now, now, now);

    // 1. Reader SSR load marks read + hide_on_open and exposes hide_reason='hide_on_open'
    const loaded = (await load({
      params: { id: 'open-rb-1' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/open-rb-1'),
    } as never)) as {
      article: {
        read: number;
        hidden: number;
        hide_reason: string | null;
        explicitly_hidden: boolean;
      };
    };
    expect(loaded.article.read).toBe(1);
    expect(loaded.article.hidden).toBe(1);
    expect(loaded.article.hide_reason).toBe('hide_on_open');
    expect(loaded.article.explicitly_hidden).toBe(false);

    // 2. recordInteraction('unread') clears read, hidden, and reverses open learning
    recordInteraction('open-rb-1', 'unread');
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('open-rb-1'),
    ).toEqual({ read: 0, hidden: 0 });
    expect(
      db
        .prepare(
          "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:ken_thompson' AND polarity = 'positive'",
        )
        .get(),
    ).toBeUndefined();

    // 3. Re-opening after unread reactivates open learning exactly once
    expect(recordInteraction('open-rb-1', 'open')).toEqual({
      read: true,
      hidden: true,
    });
    expect(
      db
        .prepare(
          "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:ken_thompson' AND polarity = 'positive'",
        )
        .get(),
    ).toEqual({ evidence_count: 1 });

    // 4. Upgrading thumbs_up -> boost via recordInteraction persists boosted=1 and clears boosted on unthumbs_up
    recordInteraction('open-rb-1', 'unhide');
    recordInteraction('open-rb-1', 'thumbs_up');
    expect(
      db
        .prepare('SELECT thumbs_up, boosted FROM articles WHERE id = ?')
        .get('open-rb-1'),
    ).toEqual({ thumbs_up: 1, boosted: 0 });

    recordInteraction('open-rb-1', 'boost');
    expect(
      db
        .prepare('SELECT thumbs_up, boosted FROM articles WHERE id = ?')
        .get('open-rb-1'),
    ).toEqual({ thumbs_up: 1, boosted: 1 });

    recordInteraction('open-rb-1', 'unthumbs_up');
    expect(
      db
        .prepare('SELECT thumbs_up, boosted FROM articles WHERE id = ?')
        .get('open-rb-1'),
    ).toEqual({ thumbs_up: 0, boosted: 0 });
  });
});
