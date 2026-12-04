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

  it('sets read=1 and resolves neighbors before mode=app extraction, avoids preference_model hides, preserves digest scores, and learns AI features on feedback', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { listRecoveryArticles } =
      await import('#lib/server/article-state.ts');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { getFeedArticles } = await import('#lib/server/feed/articles.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);

    // Seed strong negative preference that would auto-hide an unread obituary if applyPreferenceModelToArticle ran
    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'neg-filter-open',
      'negative_filter:obituary',
      'negative_filter',
      'negative',
      1.0,
      5,
      now,
      '',
      now,
    );

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, fetch_full_text, open_mode, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?)',
    ).run(
      'feed-hoo-app',
      'https://example.com/hoo-app.xml',
      'HOO App Feed',
      'app',
      now,
      now,
    );

    const insertArt = db.prepare(
      `INSERT OR REPLACE INTO articles
       (id, feed_id, url, title, summary, content, heuristic_score, jev_score, combined_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-hoo-app', ?, ?, 'Short teaser.', '<p>Short teaser.</p>', 72, 0.91, 88, ?, ?, ?, ?)`,
    );
    insertArt.run(
      'art-hoo-save',
      'https://example.com/hoo-save',
      'Systems Deep Dive',
      now - 1_000,
      now - 1_000,
      now,
      now,
    );
    insertArt.run(
      'art-hoo-like',
      'https://example.com/hoo-like',
      'Liked Systems Story',
      now - 2_000,
      now - 2_000,
      now,
      now,
    );
    insertArt.run(
      'art-hoo-dislike',
      'https://example.com/hoo-dislike',
      'Disliked Systems Story',
      now - 3_000,
      now - 3_000,
      now,
      now,
    );

    const insertMeta = db.prepare(
      `INSERT OR REPLACE INTO article_ai_metadata
       (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, processed_at, created_at)
       VALUES (?, ?, 'Ready AI summary', ?, ?, 'obituary', 0.92, 0.85, 0.9, ?, 'ready', ?, ?)`,
    );
    insertMeta.run(
      'meta-save',
      'art-hoo-save',
      '["storage-engines"]',
      '["sqlite"]',
      '["deep_dive"]',
      now,
      now,
    );
    insertMeta.run(
      'meta-like',
      'art-hoo-like',
      '["query-planners"]',
      '["duckdb"]',
      '["benchmark"]',
      now,
      now,
    );
    insertMeta.run(
      'meta-dislike',
      'art-hoo-dislike',
      '["hype-cycle"]',
      '["vaporware-corp"]',
      '["clickbait"]',
      now,
      now,
    );

    let stateDuringExtraction: { read: number; hidden: number } | undefined;
    const spy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockImplementation(async (targetUrl: string) => {
        if (targetUrl.endsWith('/hoo-save')) {
          stateDuringExtraction = db
            .prepare('SELECT read, hidden FROM articles WHERE id = ?')
            .get('art-hoo-save') as { read: number; hidden: number };
        }
        return {
          title: 'Expanded Story',
          content:
            '<p>Expanded full article body extracted after open recorded read=1 and hide_on_open=1.</p>',
          imageUrl: undefined,
        };
      });

    try {
      const loaded = (await load({
        params: { id: 'art-hoo-save' },
        locals: { sessionId: 'sess' },
        url: new URL(
          'http://localhost/articles/art-hoo-save?mode=app&from=%2Finbox',
        ),
      } as never)) as {
        article: {
          read: number;
          hidden: number;
          jev_score: number | null;
          combined_score: number | null;
          ai_summary: string | null;
        };
        neighbors: { next: string | null };
      };

      // Open and stream neighbors ran BEFORE extraction
      expect(stateDuringExtraction).toEqual({ read: 1, hidden: 1 });
      expect(loaded.neighbors.next).toBe('art-hoo-like');
      expect(loaded.article.jev_score).toBe(0.91);
      expect(loaded.article.combined_score).not.toBeNull();
      expect(loaded.article.ai_summary).toBe('Ready AI summary');

      // Does not leak into /feeds/[id]?showHidden=1 or /recovery?reason=actionable
      const feedWithHidden = getFeedArticles({
        feedId: 'feed-hoo-app',
        showHiddenContent: true,
      });
      expect(feedWithHidden.articles.some((a) => a.id === 'art-hoo-save')).toBe(
        false,
      );
      const actionableRecovery = listRecoveryArticles({ reason: 'actionable' });
      expect(
        actionableRecovery.articles.some((a) => a.id === 'art-hoo-save'),
      ).toBe(false);

      // Weekly digest retains the upgraded hide_on_open article with its combined_score
      const digest = await getWeeklyDigestArticles({ now: now + 100 });
      const digestEntry = digest.allArticles.find(
        (a) => a.id === 'art-hoo-save',
      );
      expect(digestEntry).toBeDefined();
      expect(digestEntry?.combined_score).toBeGreaterThanOrEqual(80);

      // Open & upgrade the other two articles via mode=app, then test save, like, and dislike learning
      await load({
        params: { id: 'art-hoo-like' },
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/articles/art-hoo-like?mode=app'),
      } as never);
      await load({
        params: { id: 'art-hoo-dislike' },
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/articles/art-hoo-dislike?mode=app'),
      } as never);

      recordInteraction('art-hoo-save', 'save');
      recordInteraction('art-hoo-like', 'thumbs_up');
      recordInteraction('art-hoo-dislike', 'thumbs_down');

      const learnedLabels = new Set(
        db
          .prepare('SELECT label FROM user_preference_memory')
          .pluck()
          .all() as string[],
      );
      // Save learned topics, entities, signals
      expect(learnedLabels.has('topic:storage_engines')).toBe(true);
      expect(learnedLabels.has('entity:sqlite')).toBe(true);
      expect(learnedLabels.has('signal:deep_dive')).toBe(true);
      // Like learned topics, entities, signals
      expect(learnedLabels.has('topic:query_planners')).toBe(true);
      expect(learnedLabels.has('entity:duckdb')).toBe(true);
      expect(learnedLabels.has('signal:benchmark')).toBe(true);
      // Dislike learned topics, entities, signals
      expect(learnedLabels.has('topic:hype_cycle')).toBe(true);
      expect(learnedLabels.has('entity:vaporware_corp')).toBe(true);
      expect(learnedLabels.has('signal:clickbait')).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('retracts preference_model auto-hide rows on unhide and boost so later hide_on_open reads stay hidden', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { reconcileAutoHiddenArticles } = await import('./preferences');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-retract-int',
      'https://example.com/retract-int.xml',
      'Retract Int',
      now,
      now,
    );

    for (const [id, type] of [
      ['int-unhide-open', 'unhide'],
      ['int-boost-open', 'boost'],
    ] as const) {
      db.prepare(
        `INSERT OR REPLACE INTO articles
           (id, feed_id, url, title, hidden, hidden_at, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-retract-int', ?, ?, 1, ?, ?, ?, ?)`,
      ).run(
        id,
        `https://example.com/${id}`,
        `Story ${id}`,
        now - 2000,
        now,
        now,
        now,
      );
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        `pm-${id}`,
        id,
        'hide',
        now - 2000,
        '{"auto":true,"reason":"preference_model"}',
      );

      recordInteraction(id, type);
      const pmMeta = JSON.parse(
        (
          db
            .prepare('SELECT metadata FROM user_interactions WHERE id = ?')
            .get(`pm-${id}`) as { metadata: string }
        ).metadata,
      ) as Record<string, unknown>;
      expect(pmMeta.undone_at).toEqual(expect.any(Number));

      // Reader opens article (triggering hide_on_open) -> reconciliation must NOT resurface it
      recordInteraction(id, 'open');
      expect(
        db.prepare('SELECT read, hidden FROM articles WHERE id = ?').get(id),
      ).toEqual({ read: 1, hidden: 1 });
    }

    expect(reconcileAutoHiddenArticles()).toBe(0);
    expect(
      db
        .prepare(
          "SELECT id, hidden FROM articles WHERE id IN ('int-unhide-open', 'int-boost-open') ORDER BY id",
        )
        .all(),
    ).toEqual([
      { id: 'int-boost-open', hidden: 1 },
      { id: 'int-unhide-open', hidden: 1 },
    ]);
  });

  it('retracts preference_model markers on unhide, reconciles auto-hidden siblings on reversal, and unhides rejected items on thumbs_up unless manually hidden', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { applyPreferenceModelToArticle } = await import('./preferences');
    const db = getDb();
    const now = Date.now();

    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-reconcile-int',
      'https://example.com/reconcile-int.xml',
      'Reconcile Interactions',
      now,
      now,
    );
    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles
         (id, feed_id, url, title, author, categories, hidden, rejected, thumbs_up, thumbs_down, state_version, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-reconcile-int', ?, ?, 'Noisy Commentator', '["clickbait","gossip","rumors"]', 0, 0, 0, 0, 1, ?, ?, ?)`,
    );
    insertArticle.run(
      'int-neg-1',
      'https://example.com/in1',
      'Noisy Story One',
      now,
      now,
      now,
    );
    insertArticle.run(
      'int-neg-2',
      'https://example.com/in2',
      'Noisy Story Two',
      now,
      now,
      now,
    );
    insertArticle.run(
      'int-neg-3',
      'https://example.com/in3',
      'Noisy Story Three',
      now,
      now,
      now,
    );
    insertArticle.run(
      'int-pm-sibling',
      'https://example.com/in4',
      'Noisy Story Four',
      now,
      now,
      now,
    );
    insertArticle.run(
      'int-pm-direct',
      'https://example.com/in5',
      'Direct Auto Hidden',
      now,
      now,
      now,
    );
    insertArticle.run(
      'int-manual-reject',
      'https://example.com/in6',
      'Manual Hide Then Dislike',
      now,
      now,
      now,
    );

    // Direct preference_model marker retraction via unhide
    db.prepare(
      'UPDATE articles SET hidden = 1, hidden_at = ? WHERE id = ?',
    ).run(now, 'int-pm-direct');
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'int-pm-marker',
      'int-pm-direct',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );
    recordInteraction('int-pm-direct', 'unhide');
    const directMeta = JSON.parse(
      (
        db
          .prepare('SELECT metadata FROM user_interactions WHERE id = ?')
          .get('int-pm-marker') as { metadata: string }
      ).metadata,
    ) as Record<string, unknown>;
    expect(directMeta.undone_at).toEqual(expect.any(Number));

    // Build negative evidence -> auto-hide sibling -> reverse via unhide + thumbs_up
    recordInteraction('int-neg-1', 'thumbs_down');
    recordInteraction('int-neg-2', 'thumbs_down');
    recordInteraction('int-neg-3', 'thumbs_down');
    applyPreferenceModelToArticle('int-pm-sibling');
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('int-pm-sibling'),
    ).toEqual({ hidden: 1 });

    recordInteraction('int-neg-1', 'unhide');
    recordInteraction('int-neg-2', 'unhide');
    recordInteraction('int-neg-3', 'thumbs_up');

    // Sibling unhidden when negative evidence drops below threshold, and int-neg-3 unhidden by thumbs_up
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('int-pm-sibling'),
    ).toEqual({ hidden: 0 });
    expect(
      db
        .prepare(
          'SELECT hidden, rejected, thumbs_down, thumbs_up FROM articles WHERE id = ?',
        )
        .get('int-neg-3'),
    ).toEqual({ hidden: 0, rejected: 0, thumbs_down: 0, thumbs_up: 1 });

    // Explicit hide + thumbs_down stays hidden when liked
    recordInteraction('int-manual-reject', 'hide');
    recordInteraction('int-manual-reject', 'thumbs_down');
    recordInteraction('int-manual-reject', 'thumbs_up');
    expect(
      db
        .prepare(
          'SELECT hidden, rejected, thumbs_down, thumbs_up FROM articles WHERE id = ?',
        )
        .get('int-manual-reject'),
    ).toEqual({ hidden: 1, rejected: 0, thumbs_down: 0, thumbs_up: 1 });
  });

  it('exposes hide_reason in reader load, clears hide_on_open on recordInteraction(unread), and preserves other hides', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { clearFeedArticles } = await import('./feed-management');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-provenance',
      'https://example.com/provenance.xml',
      'Provenance Feed',
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-provenance-cleared',
      'https://example.com/provenance-cleared.xml',
      'Cleared Provenance Feed',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, url, title, author, saved, hidden, hidden_at, thumbs_down, rejected, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    insertArticle.run(
      'prov-open',
      'feed-provenance',
      'https://example.com/prov-open',
      'Open Provenance',
      'Provenance Open Author',
      0,
      0,
      null,
      0,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'prov-saved',
      'feed-provenance',
      'https://example.com/prov-saved',
      'Saved Provenance',
      'Saved Author',
      1,
      0,
      null,
      0,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'prov-model',
      'feed-provenance',
      'https://example.com/prov-model',
      'Model Provenance',
      'Model Author',
      0,
      1,
      now,
      0,
      0,
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'i-prov-model',
      'prov-model',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );
    insertArticle.run(
      'prov-cleared',
      'feed-provenance-cleared',
      'https://example.com/prov-cleared',
      'Cleared Provenance',
      'Cleared Author',
      0,
      0,
      null,
      0,
      0,
      now,
      now,
      now,
    );
    clearFeedArticles('feed-provenance-cleared');

    // Unsaved open sets hidden = 1 and exposes hide_reason = 'hide_on_open'
    const openLoaded = (await load({
      params: { id: 'prov-open' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/prov-open'),
    } as never)) as {
      article: { read: number; hidden: number; hide_reason: string | null };
    };
    expect(openLoaded.article).toMatchObject({
      read: 1,
      hidden: 1,
      hide_reason: 'hide_on_open',
    });

    // Saved open keeps hidden = 0 and hide_reason = null
    const savedLoaded = (await load({
      params: { id: 'prov-saved' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/prov-saved'),
    } as never)) as {
      article: { read: number; hidden: number; hide_reason: string | null };
    };
    expect(savedLoaded.article).toMatchObject({
      read: 1,
      hidden: 0,
      hide_reason: null,
    });

    // Model-hidden and cleared loads preserve their provenance
    const modelLoaded = (await load({
      params: { id: 'prov-model' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/prov-model'),
    } as never)) as {
      article: { hidden: number; hide_reason: string | null };
    };
    expect(modelLoaded.article).toMatchObject({
      hidden: 1,
      hide_reason: 'preference_model',
    });

    const clearedLoaded = (await load({
      params: { id: 'prov-cleared' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/prov-cleared'),
    } as never)) as {
      article: { hidden: number; hide_reason: string | null };
    };
    expect(clearedLoaded.article).toMatchObject({
      hidden: 1,
      hide_reason: 'cleared',
    });

    // recordInteraction('prov-open', 'unread') clears read and hidden, and retracts open delta
    recordInteraction('prov-open', 'unread');
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('prov-open'),
    ).toEqual({ read: 0, hidden: 0 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_preference_memory WHERE label = 'author:provenance_open_author'",
        )
        .get(),
    ).toEqual({ count: 0 });

    // recordInteraction('prov-model', 'unread') and ('prov-cleared', 'unread') keep hidden = 1
    recordInteraction('prov-model', 'unread');
    recordInteraction('prov-cleared', 'unread');
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('prov-model'),
    ).toEqual({ read: 0, hidden: 1 });
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('prov-cleared'),
    ).toEqual({ read: 0, hidden: 1 });

    // Re-opening prov-open re-applies open once without creating duplicate open or auto-hide rows
    recordInteraction('prov-open', 'open');
    recordInteraction('prov-open', 'open');
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('prov-open'),
    ).toEqual({ read: 1, hidden: 1 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM user_interactions WHERE article_id = 'prov-open' AND interaction_type = 'open'",
        )
        .get(),
    ).toEqual({ count: 1 });
    expect(
      db
        .prepare(
          "SELECT evidence_count FROM user_preference_memory WHERE label = 'author:provenance_open_author' AND polarity = 'positive'",
        )
        .get(),
    ).toEqual({ evidence_count: 1 });
  });

  it('treats repeated online save, hide, and read calls as no-ops without inflating preference evidence, revisions, jev_score, or auto-hides', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const { POST } = await import('../../routes/api/interactions/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-online-idempotent',
      'https://example.com/idempotent.xml',
      'Idempotent Feed',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, url, title, author, jev_score, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-online-idempotent', ?, ?, ?, 0.82, ?, ?, ?)`,
    );
    insertArticle.run(
      'online-save-1',
      'https://example.com/online-save-1',
      'Online Save',
      'Repeat Save Author',
      now,
      now,
      now,
    );
    insertArticle.run(
      'online-hide-1',
      'https://example.com/online-hide-1',
      'Online Hide',
      'Repeat Hide Author',
      now,
      now,
      now,
    );
    insertArticle.run(
      'online-read-1',
      'https://example.com/online-read-1',
      'Online Read',
      'Repeat Read Author',
      now,
      now,
      now,
    );
    insertArticle.run(
      'online-cohort-peer',
      'https://example.com/online-cohort-peer',
      'Cohort Peer',
      'Repeat Hide Author',
      now,
      now,
      now,
    );

    const insertAi = db.prepare(
      `INSERT OR REPLACE INTO article_ai_metadata
        (article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, created_at)
       VALUES (?, 'Summary', '["zig"]', '[]', 'essay', 0.7, 0.7, 0.7, '[]', 'ready', ?)`,
    );
    for (const id of [
      'online-save-1',
      'online-hide-1',
      'online-read-1',
      'online-cohort-peer',
    ]) {
      insertAi.run(id, now);
    }

    const sendOnline = (articleId: string, type: 'save' | 'hide' | 'read') =>
      POST({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ articleId, type }),
        }),
        locals: { sessionId: 'sess' },
      } as never);

    // First calls apply state mutations cleanly
    expect(await (await sendOnline('online-save-1', 'save')).json()).toEqual({
      success: true,
    });
    expect(await (await sendOnline('online-hide-1', 'hide')).json()).toEqual({
      success: true,
    });
    expect(await (await sendOnline('online-read-1', 'read')).json()).toEqual({
      success: true,
    });

    // Seed cohort peer jev_score snapshot after initial mutations
    db.prepare(
      "UPDATE articles SET jev_score = 0.77, hidden = 0 WHERE id = 'online-cohort-peer'",
    ).run();
    const revAfterFirst = getRankingFeedbackRevision();
    const evidenceBeforeRepeats = db
      .prepare(
        "SELECT label, polarity, strength, evidence_count FROM user_preference_memory WHERE label IN ('author:repeat_save_author', 'author:repeat_hide_author', 'author:repeat_read_author', 'topic:zig') ORDER BY label, polarity",
      )
      .all();

    // Repeat online save, hide, and read calls multiple times
    for (let i = 0; i < 3; i += 1) {
      await sendOnline('online-save-1', 'save');
      await sendOnline('online-hide-1', 'hide');
      await sendOnline('online-read-1', 'read');
    }

    expect(getRankingFeedbackRevision()).toBe(revAfterFirst);
    expect(
      db
        .prepare(
          "SELECT label, polarity, strength, evidence_count FROM user_preference_memory WHERE label IN ('author:repeat_save_author', 'author:repeat_hide_author', 'author:repeat_read_author', 'topic:zig') ORDER BY label, polarity",
        )
        .all(),
    ).toEqual(evidenceBeforeRepeats);
    expect(
      db
        .prepare(
          "SELECT article_id, interaction_type, COUNT(*) AS c FROM user_interactions WHERE article_id IN ('online-save-1', 'online-hide-1', 'online-read-1') GROUP BY article_id, interaction_type ORDER BY article_id",
        )
        .all(),
    ).toEqual([
      { article_id: 'online-hide-1', interaction_type: 'hide', c: 1 },
      { article_id: 'online-read-1', interaction_type: 'read', c: 1 },
      { article_id: 'online-save-1', interaction_type: 'save', c: 1 },
    ]);
    expect(
      db
        .prepare('SELECT hidden, jev_score FROM articles WHERE id = ?')
        .get('online-cohort-peer'),
    ).toEqual({ hidden: 0, jev_score: 0.77 });
  });

  it('routes state-changing read, save, and reversals through cohort invalidation while skipping repeated no-ops', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { getRankingFeedbackRevision } = await import('./ranking-freshness');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-zf-int', 'https://zf.example.com/rss', 'ZF Feed', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-zf-vis', 'https://zf-vis.example.com/rss', 'ZF Vis', now, now);

    db.prepare(
      `INSERT OR REPLACE INTO articles (id, feed_id, url, title, jev_score, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES
         ('zf-int-a', 'feed-zf-int', 'https://zf.example.com/1', 'Go 1.24', 0.8, 50, 71, ?, ?, ?),
         ('zf-int-sib', 'feed-zf-int', 'https://zf.example.com/2', '日本語記事', 0.75, 50, 68, ?, ?, ?),
         ('zf-int-vis', 'feed-zf-vis', 'https://zf-vis.example.com/1', '99%', 0.72, 50, 66, ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now - 90 * 86400000, now, now);

    const resetScores = () => {
      db.prepare(
        "UPDATE articles SET jev_score = 0.8, combined_score = 71 WHERE id IN ('zf-int-a', 'zf-int-sib', 'zf-int-vis')",
      ).run();
    };
    const assertCohortCleared = () => {
      for (const id of ['zf-int-a', 'zf-int-sib', 'zf-int-vis']) {
        expect(
          db
            .prepare(
              'SELECT jev_score, combined_score FROM articles WHERE id = ?',
            )
            .get(id),
        ).toEqual({ jev_score: null, combined_score: null });
      }
    };
    const assertImplicitCohortCleared = (expectedSibling: {
      jev_score: number;
      combined_score: number;
    }) => {
      for (const id of ['zf-int-a', 'zf-int-vis']) {
        expect(
          db
            .prepare(
              'SELECT jev_score, combined_score FROM articles WHERE id = ?',
            )
            .get(id),
        ).toEqual({ jev_score: null, combined_score: null });
      }
      expect(
        db
          .prepare(
            'SELECT jev_score, combined_score FROM articles WHERE id = ?',
          )
          .get('zf-int-sib'),
      ).toEqual(expectedSibling);
    };

    let expectedRev = getRankingFeedbackRevision();

    // read -> repeated read (no-op) -> unread -> repeated unread (no-op)
    recordInteraction('zf-int-a', 'read', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertImplicitCohortCleared({ jev_score: 0.75, combined_score: 68 });

    recordInteraction('zf-int-a', 'read', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expect(getRankingFeedbackRevision()).toBe(expectedRev);

    resetScores();
    recordInteraction('zf-int-a', 'unread', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertImplicitCohortCleared({ jev_score: 0.8, combined_score: 71 });

    recordInteraction('zf-int-a', 'unread', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expect(getRankingFeedbackRevision()).toBe(expectedRev);

    // save -> repeated save (no-op) -> unsave -> repeated unsave (no-op)
    resetScores();
    recordInteraction('zf-int-a', 'save', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertCohortCleared();

    recordInteraction('zf-int-a', 'save', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expect(getRankingFeedbackRevision()).toBe(expectedRev);

    resetScores();
    recordInteraction('zf-int-a', 'unsave', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertCohortCleared();

    recordInteraction('zf-int-a', 'unsave', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expect(getRankingFeedbackRevision()).toBe(expectedRev);

    // thumbs_up -> unthumbs_up -> repeated unthumbs_up (no-op)
    resetScores();
    recordInteraction('zf-int-a', 'thumbs_up', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertCohortCleared();

    resetScores();
    recordInteraction('zf-int-a', 'unthumbs_up', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertCohortCleared();

    recordInteraction('zf-int-a', 'unthumbs_up', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expect(getRankingFeedbackRevision()).toBe(expectedRev);

    // hide -> repeated hide (no-op) -> unhide -> repeated unhide (no-op)
    resetScores();
    recordInteraction('zf-int-a', 'hide', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertCohortCleared();

    recordInteraction('zf-int-a', 'hide', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expect(getRankingFeedbackRevision()).toBe(expectedRev);

    resetScores();
    recordInteraction('zf-int-a', 'unhide', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expectedRev += 1;
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
    assertCohortCleared();

    recordInteraction('zf-int-a', 'unhide', {
      visibleArticleIds: ['zf-int-vis'],
    });
    expect(getRankingFeedbackRevision()).toBe(expectedRev);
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

  it('passes feed.css_selector and settles crawl jobs in ?mode=archive, preserving scores when hidden and refreshing when hide_on_open=false', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const runtimeMod = await import('#lib/server/ai/runtime.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { load } = await import('../../routes/articles/[id]/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?)',
    ).run(
      'feed-archive-mode',
      'https://example.com/archive-mode.xml',
      'Archive Mode Feed',
      '.archive-article-body',
      now,
      now,
    );

    const insertArt = db.prepare(
      `INSERT OR REPLACE INTO articles
       (id, feed_id, url, title, summary, content, heuristic_score, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-archive-mode', ?, ?, 'Short stub.', '<p>Short stub.</p>', 65, 0.89, 85, ?, ?, ?)`,
    );
    insertArt.run(
      'art-archive-hoo',
      'https://example.com/archive-hoo',
      'Archive HOO',
      now,
      now,
      now,
    );
    insertArt.run(
      'art-archive-vis',
      'https://example.com/archive-vis',
      'Archive Visible',
      now,
      now,
      now,
    );

    const insertMeta = db.prepare(
      `INSERT OR REPLACE INTO article_ai_metadata
       (id, article_id, summary, ai_relevance_score, quality_score, novelty_score, analysis_status, processed_at, created_at)
       VALUES (?, ?, 'Cached AI', 0.9, 0.85, 0.8, 'ready', ?, ?)`,
    );
    insertMeta.run('meta-arch-hoo', 'art-archive-hoo', now, now);
    insertMeta.run('meta-arch-vis', 'art-archive-vis', now, now);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('crawl-arch-hoo', 'article_crawl', 'queued', ?, 0, 2, ?),
              ('crawl-arch-vis', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-archive-hoo',
        feedId: 'feed-archive-mode',
      }),
      now,
      JSON.stringify({
        articleId: 'art-archive-vis',
        feedId: 'feed-archive-mode',
      }),
      now,
    );

    const aiConfiguredSpy = vi
      .spyOn(runtimeMod, 'isAiProcessingConfigured')
      .mockReturnValue(true);
    const archiveSpy = vi
      .spyOn(archiveMod, 'fetchArchivedArticle')
      .mockResolvedValue({
        title: 'Archived Full Title',
        content:
          '<p>Archived full article prose extracted with custom feed CSS selector fallback support.</p>',
        archiveUrl: 'https://web.archive.org/web/example',
        imageUrl: 'https://example.com/arch.jpg',
      });

    try {
      // 1. Default hide_on_open = 'true': preserves jev_score, combined_score, and ready AI metadata
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
      ).run(now);
      await load({
        params: { id: 'art-archive-hoo' },
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/articles/art-archive-hoo?mode=archive'),
      } as never);

      expect(archiveSpy).toHaveBeenCalledWith(
        'https://example.com/archive-hoo',
        'Archive HOO',
        undefined,
        '.archive-article-body',
      );
      const hooRow = db
        .prepare(
          'SELECT hidden, read, jev_score, combined_score FROM articles WHERE id = ?',
        )
        .get('art-archive-hoo') as {
        hidden: number;
        read: number;
        jev_score: number | null;
        combined_score: number | null;
      };
      expect(hooRow.hidden).toBe(1);
      expect(hooRow.read).toBe(1);
      expect(hooRow.jev_score).toBe(0.89);
      expect(hooRow.combined_score).not.toBeNull();
      expect(
        db
          .prepare(
            'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
          )
          .pluck()
          .get('art-archive-hoo'),
      ).toBe('ready');
      expect(
        db.prepare("SELECT status FROM jobs WHERE id = 'crawl-arch-hoo'").get(),
      ).toEqual({ status: 'completed' });

      // 2. hide_on_open = 'false': marks ready AI metadata stale while keeping last-good summary, queues interactive AI refresh, settles crawl
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'false', ?)",
      ).run(now + 1);
      await load({
        params: { id: 'art-archive-vis' },
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/articles/art-archive-vis?mode=archive'),
      } as never);

      const visRow = db
        .prepare(
          'SELECT hidden, read, jev_score, combined_score FROM articles WHERE id = ?',
        )
        .get('art-archive-vis') as {
        hidden: number;
        read: number;
        jev_score: number | null;
        combined_score: number | null;
      };
      expect(visRow.hidden).toBe(0);
      expect(visRow.read).toBe(1);
      expect(visRow.jev_score).toBeNull();
      expect(
        db
          .prepare(
            'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
          )
          .get('art-archive-vis'),
      ).toEqual({
        analysis_status: 'ready',
        summary: 'Cached AI',
        processed_at: null,
      });
      expect(
        db
          .prepare(
            'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
          )
          .get('art-archive-vis'),
      ).toEqual({ article_id: 'art-archive-vis' });
      expect(
        db
          .prepare(
            "SELECT status, json_extract(payload, '$.interactive') as interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
          )
          .get('art-archive-vis'),
      ).toEqual({ status: 'queued', interactive: 1 });
      expect(
        db.prepare("SELECT status FROM jobs WHERE id = 'crawl-arch-vis'").get(),
      ).toEqual({ status: 'completed' });
    } finally {
      archiveSpy.mockRestore();
      aiConfiguredSpy.mockRestore();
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
