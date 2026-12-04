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

  it('preserves ready AI summary and topics on app-mode open under hide_on_open and queues ai_process on save, unhide, and boost', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = getDb();
    const now = Date.now();

    const creds = encrypt(JSON.stringify({ apiKey: 'test-ai-key' }));
    db.prepare(
      `INSERT OR REPLACE INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
       VALUES ('int-ai-cfg', 'test-provider', 'test-model', ?, ?, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, fetch_full_text, open_mode, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?)',
    ).run(
      'feed-preserve-ready',
      'https://example.com/preserve.xml',
      'Preserve Ready Feed',
      'app',
      now,
      now,
    );

    db.prepare(
      `INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, content, state_version, fetched_at, created_at, updated_at)
       VALUES ('art-ssr-ready', 'feed-preserve-ready', 'https://example.com/ssr-ready', 'SSR Ready Story', 'Teaser', '<p>Teaser</p>', 0, ?, ?, ?),
              ('art-ssr-unready', 'feed-preserve-ready', 'https://example.com/ssr-unready', 'SSR Unanalyzed Story', 'Teaser', '<p>Teaser</p>', 0, ?, ?, ?),
              ('art-int-save', 'feed-preserve-ready', 'https://example.com/int-save', 'Save Hidden', 'Readable summary', '<p>Body</p>', 1, ?, ?, ?),
              ('art-int-unhide', 'feed-preserve-ready', 'https://example.com/int-unhide', 'Unhide Hidden', 'Readable summary', '<p>Body</p>', 1, ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now, now, now, now, now);
    db.prepare(
      "UPDATE articles SET hidden = 1 WHERE id IN ('art-int-save', 'art-int-unhide')",
    ).run();
    db.prepare(
      `INSERT OR REPLACE INTO article_ai_metadata (id, article_id, summary, topics, analysis_status, processed_at, created_at)
       VALUES ('meta-ssr-ready', 'art-ssr-ready', 'Preserved SSR summary', '["distributed","sqlite"]', 'ready', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('crawl-ssr-ready', 'article_crawl', 'queued', ?, 0, 2, ?),
              ('crawl-ssr-unready', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-ssr-ready',
        feedId: 'feed-preserve-ready',
      }),
      now,
      JSON.stringify({
        articleId: 'art-ssr-unready',
        feedId: 'feed-preserve-ready',
      }),
      now,
    );

    const spy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValueOnce({
        title: 'SSR Ready Story',
        content:
          '<p>Full extracted publisher body during SSR open under hide_on_open.</p>',
        imageUrl: undefined,
      })
      .mockResolvedValueOnce({
        title: 'SSR Unanalyzed Story',
        content:
          '<p>Full extracted publisher body for unanalyzed SSR open under hide_on_open.</p>',
        imageUrl: undefined,
      });

    try {
      const loaded = (await load({
        params: { id: 'art-ssr-ready' },
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/articles/art-ssr-ready?mode=app'),
      } as never)) as {
        article: {
          hidden: number;
          ai_summary: string | null;
        };
      };

      // Under hide_on_open, opening an unsaved article with already-ready AI metadata preserves summary, topics, and processed_at without queueing redundant ai_process work
      expect(loaded.article.hidden).toBe(1);
      expect(loaded.article.ai_summary).toBe('Preserved SSR summary');
      expect(
        db
          .prepare(
            'SELECT summary, topics, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
          )
          .get('art-ssr-ready'),
      ).toEqual({
        summary: 'Preserved SSR summary',
        topics: '["distributed","sqlite"]',
        analysis_status: 'ready',
        processed_at: now,
      });
      expect(
        db
          .prepare(
            "SELECT id FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-ssr-ready'",
          )
          .get(),
      ).toBeUndefined();

      // Opening an unanalyzed article under hide_on_open DOES queue interactive initial enrichment
      await load({
        params: { id: 'art-ssr-unready' },
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/articles/art-ssr-unready?mode=app'),
      } as never);
      expect(
        db
          .prepare(
            "SELECT status, json_extract(payload, '$.interactive') AS interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-ssr-unready'",
          )
          .get(),
      ).toEqual({ status: 'queued', interactive: 1 });

      // Reloading SSR again still shows the preserved ready metadata
      const reloaded = (await load({
        params: { id: 'art-ssr-ready' },
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/articles/art-ssr-ready?mode=app'),
      } as never)) as {
        article: {
          ai_summary: string | null;
        };
      };
      expect(reloaded.article.ai_summary).toBe('Preserved SSR summary');

      // Saving art-ssr-ready later detects its upgraded full text (c.completed_at > am.processed_at), marks processed_at = null while keeping ready readable, and queues ai_process alongside save & unhide
      recordInteraction('art-ssr-ready', 'save');
      expect(
        db
          .prepare(
            'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
          )
          .get('art-ssr-ready'),
      ).toEqual({
        summary: 'Preserved SSR summary',
        analysis_status: 'ready',
        processed_at: null,
      });

      recordInteraction('art-int-save', 'save');
      recordInteraction('art-int-unhide', 'unhide');

      const queuedIds = db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') AS article_id
           FROM jobs WHERE type = 'ai_process' AND status = 'queued'
           ORDER BY article_id ASC`,
        )
        .pluck()
        .all();
      expect(queuedIds).toEqual([
        'art-int-save',
        'art-int-unhide',
        'art-ssr-ready',
        'art-ssr-unready',
      ]);
    } finally {
      spy.mockRestore();
      db.prepare('DELETE FROM provider_configs WHERE id = ?').run('int-ai-cfg');
    }
  });

  it('clears pure hide_on_open state when marked unread while preserving manual, model, rejected, and cleared hides', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { applyArticleState } = await import('./article-state');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-unread-restore',
      'https://example.com/unread-restore.xml',
      'Unread Restore Feed',
      now,
      now,
    );

    const insert = db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    insert.run(
      'art-pure-open',
      'feed-unread-restore',
      'https://example.com/pure-open',
      'Pure Open Story',
      now,
      now,
      now,
    );
    recordInteraction('art-pure-open', 'open');
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('art-pure-open'),
    ).toEqual({ read: 1, hidden: 1 });

    recordInteraction('art-pure-open', 'unread');
    expect(
      db
        .prepare(
          'SELECT read, read_at, hidden, hidden_at FROM articles WHERE id = ?',
        )
        .get('art-pure-open'),
    ).toEqual({ read: 0, read_at: null, hidden: 0, hidden_at: null });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_interactions WHERE article_id = ? AND interaction_type = 'hide' AND COALESCE(json_extract(metadata, '$.undone_at'), 0) = 0",
        )
        .get('art-pure-open'),
    ).toEqual({ count: 0 });

    // Opened then manually hidden stays hidden = 1 on unread
    insert.run(
      'art-open-manual',
      'feed-unread-restore',
      'https://example.com/open-manual',
      'Open Manual Story',
      now,
      now,
      now,
    );
    recordInteraction('art-open-manual', 'open');
    applyArticleState({ articleIds: ['art-open-manual'], action: 'hide' });
    recordInteraction('art-open-manual', 'unread');
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('art-open-manual'),
    ).toEqual({ read: 0, hidden: 1 });

    // Preference-model auto-hide stays hidden = 1 on unread
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, read, hidden, hidden_at, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?, ?)',
    ).run(
      'art-model-hide',
      'feed-unread-restore',
      'https://example.com/model-hide',
      'Model Hide Story',
      now,
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-model-unread-check',
      'art-model-hide',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );
    recordInteraction('art-model-hide', 'unread');
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('art-model-hide'),
    ).toEqual({ read: 0, hidden: 1 });
  });
  it('gates app-mode extraction on persisted body_origin, protects saved bodies, and retries when crawl settings changed', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, use_proxy, open_mode, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, 0, ?, ?, ?)',
    ).run(
      'feed-origin-open',
      'https://example.com/origin-open.xml',
      'Origin Open Feed',
      '',
      'app',
      now,
      now,
    );

    const longTeaser = 'Long summary teaser '.repeat(35);
    db.prepare(
      `INSERT OR REPLACE INTO articles (
        id, feed_id, url, title, summary, content, body_origin, saved, state_version, fetched_at, created_at, updated_at
      ) VALUES
        ('art-open-long-teaser', 'feed-origin-open', 'https://example.com/open-teaser', 'Long Teaser', ?, ?, 'summary', 0, 0, ?, ?, ?),
        ('art-open-full', 'feed-origin-open', 'https://example.com/open-full', 'Full Inline', 'Short', '<p>Full inline RSS body.</p>', 'full', 0, 0, ?, ?, ?),
        ('art-open-saved', 'feed-origin-open', 'https://example.com/open-saved', 'Saved Body', 'Short', '<p>Saved body text.</p>', 'summary', 1, 0, ?, ?, ?)`,
    ).run(
      longTeaser.slice(0, 500),
      `<p>${longTeaser}</p>`,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
    );

    // Stale failed crawl tombstone recorded before css_selector changed
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, completed_at, created_at)
       VALUES ('stale-tombstone', 'article_crawl', 'failed', ?, 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-open-long-teaser',
        feedId: 'feed-origin-open',
        cssSelector: '.legacy-selector',
        useProxy: false,
      }),
      now - 50,
      now - 100,
    );

    const spy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValue({
        title: 'Long Teaser',
        content: `<p>${longTeaser} Expanded publisher full article body with many additional paragraphs.</p>`,
      });

    try {
      // Skips full inline body when no css_selector is configured
      await load({
        params: { id: 'art-open-full' },
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/articles/art-open-full?mode=app'),
      } as never);
      expect(spy).not.toHaveBeenCalled();

      // Skips saved article that already has body text
      await load({
        params: { id: 'art-open-saved' },
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/articles/art-open-saved?mode=app'),
      } as never);
      expect(spy).not.toHaveBeenCalled();

      // Extracts >500-char summary teaser and ignores stale-selector tombstone
      const loaded = (await load({
        params: { id: 'art-open-long-teaser' },
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/articles/art-open-long-teaser?mode=app'),
      } as never)) as { article: { content: string; body_origin: string } };
      expect(spy).toHaveBeenCalledTimes(1);
      expect(loaded.article.content).toContain(
        'Expanded publisher full article body',
      );
      expect(loaded.article.body_origin).toBe('crawled');
    } finally {
      spy.mockRestore();
    }
  });

  it('defers app-mode reader extraction while publisher Retry-After is active and extracts once Retry-After expires (#159/#215)', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = getDb();
    const now = Date.now();
    const futureRetryAt = now + 10 * 60 * 1000;

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, fetch_full_text, open_mode, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?)',
    ).run(
      'feed-reader-retryafter',
      'https://reader-retryafter.example/rss',
      'Reader Retry-After Feed',
      'app',
      now,
      now,
    );
    db.prepare(
      `INSERT OR REPLACE INTO articles (
         id, feed_id, url, title, summary, content, body_origin, state_version, fetched_at, created_at, updated_at
       ) VALUES
         ('art-queued-retryafter', 'feed-reader-retryafter', 'https://reader-retryafter.example/q', 'Queued 429', 'Teaser', '<p>Teaser</p>', 'summary', 0, ?, ?, ?),
         ('art-failed-retryafter', 'feed-reader-retryafter', 'https://reader-retryafter.example/f', 'Settled 429', 'Teaser', '<p>Teaser</p>', 'summary', 0, ?, ?, ?)`,
    ).run(now, now, now, now, now, now);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, completed_at, created_at)
       VALUES
         ('q-429', 'article_crawl', 'queued', ?, ?, 1, 3, ?, NULL, ?),
         ('f-429', 'article_crawl', 'failed', ?, ?, 3, 3, NULL, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-queued-retryafter',
        feedId: 'feed-reader-retryafter',
        cssSelector: '',
        useProxy: false,
      }),
      JSON.stringify({
        retryable: true,
        httpStatus: 429,
        retryAt: futureRetryAt,
      }),
      futureRetryAt,
      now,
      JSON.stringify({
        articleId: 'art-failed-retryafter',
        feedId: 'feed-reader-retryafter',
        cssSelector: '',
        useProxy: false,
      }),
      JSON.stringify({
        retryable: true,
        httpStatus: 429,
        retryAt: futureRetryAt,
      }),
      now,
      now,
    );

    const spy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValue({
        title: 'Recovered After Window',
        content:
          '<p>Recovered full publisher text after the Retry-After window elapsed.</p>',
      });

    try {
      // 1. Queued retry job with future Retry-After -> returns crawlStatus='pending' without hitting publisher
      const queuedLoad = (await load({
        params: { id: 'art-queued-retryafter' },
        locals: { sessionId: 'sess' },
        url: new URL(
          'http://localhost/articles/art-queued-retryafter?mode=app',
        ),
      } as never)) as { crawlStatus: string };
      expect(queuedLoad.crawlStatus).toBe('pending');
      expect(spy).not.toHaveBeenCalled();
      expect(
        db
          .prepare("SELECT scheduled_at, attempts FROM jobs WHERE id = 'q-429'")
          .get(),
      ).toEqual({ scheduled_at: futureRetryAt, attempts: 1 });

      // 2. Settled failed job still inside Retry-After -> returns crawlStatus='failed' without hitting publisher
      const failedLoad = (await load({
        params: { id: 'art-failed-retryafter' },
        locals: { sessionId: 'sess' },
        url: new URL(
          'http://localhost/articles/art-failed-retryafter?mode=app',
        ),
      } as never)) as { crawlStatus: string };
      expect(failedLoad.crawlStatus).toBe('failed');
      expect(spy).not.toHaveBeenCalled();

      // 3. Once Retry-After has elapsed, opening the reader extracts full text immediately
      db.prepare(`UPDATE jobs SET result = ? WHERE id = 'f-429'`).run(
        JSON.stringify({
          retryable: true,
          httpStatus: 429,
          retryAt: now - 1_000,
          cooldownUntil: now - 1_000,
        }),
      );
      const recoveredLoad = (await load({
        params: { id: 'art-failed-retryafter' },
        locals: { sessionId: 'sess' },
        url: new URL(
          'http://localhost/articles/art-failed-retryafter?mode=app',
        ),
      } as never)) as {
        crawlStatus: string;
        article: { content: string; body_origin: string };
      };
      expect(spy).toHaveBeenCalledTimes(1);
      expect(recoveredLoad.crawlStatus).toBe('idle');
      expect(recoveredLoad.article.body_origin).toBe('crawled');
      expect(recoveredLoad.article.content).toContain(
        'Recovered full publisher text',
      );
    } finally {
      spy.mockRestore();
    }
  });
});
