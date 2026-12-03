import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import type { PreferenceMemoryDelta } from './preferences';

describe('preference learning model', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-preferences-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('learns negative obituary preference and can auto-hide future similar article', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      updatePreferenceMemoryFromInteraction,
      applyPreferenceModelToArticle,
    } = await import('./preferences');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-obits', 'https://www.nytimes.com/rss', 'NYT', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, categories, hidden, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'a-train',
      'feed-obits',
      'https://www.nytimes.com/a-train',
      'Obituary: Notable Figure Dies at 87',
      'An obituary and remembrance article.',
      JSON.stringify(['Obituaries']),
      0,
      50,
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, categories, hidden, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'a-future',
      'feed-obits',
      'https://www.nytimes.com/a-future',
      'In Memoriam: Community Leader',
      'Obituary coverage for community leader.',
      JSON.stringify(['Obituaries']),
      0,
      50,
      now,
      now,
      now,
    );

    updatePreferenceMemoryFromInteraction('a-train', 'hide');
    updatePreferenceMemoryFromInteraction('a-train', 'thumbs_down');
    updatePreferenceMemoryFromInteraction('a-train', 'hide');

    applyPreferenceModelToArticle('a-future');

    const future = db
      .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
      .get('a-future') as {
      hidden: number;
      heuristic_score: number;
    };
    expect(future.heuristic_score).toBeLessThan(40);
    expect(future.hidden).toBe(1);
  });

  it('decays stale preferences when scoring', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getPreferenceStateForArticle } = await import('./preferences');
    const db = getDb();
    const now = Date.now();
    const stale = now - 180 * 24 * 60 * 60 * 1000;

    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'stale-pref',
      'topic:obituaries',
      'topic',
      'negative',
      1,
      1,
      stale,
      '',
      stale,
    );
    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'fresh-pref',
      'topic:obituaries',
      'topic',
      'negative',
      1,
      1,
      now,
      '',
      now,
    );

    const feedExists = db
      .prepare('SELECT id FROM feeds WHERE id = ?')
      .get('feed-decay') as { id: string } | undefined;
    if (!feedExists) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run('feed-decay', 'https://example.com/decay', 'Decay Feed', now, now);
    }
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, categories, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'a-decay',
      'feed-decay',
      'https://example.com/decay/a',
      'Obituaries roundup',
      JSON.stringify(['Obituaries']),
      50,
      now,
      now,
      now,
    );

    const state = getPreferenceStateForArticle('a-decay');
    expect(state.adjustment).toBeLessThan(0);
    expect(state.adjustment).toBeGreaterThan(-25);
  });

  it('matches phrases in different orders', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      updatePreferenceMemoryFromInteraction,
      getPreferenceStateForArticle,
    } = await import('./preferences');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-phrase', 'https://example.com/phrase', 'Phrase Feed', now, now);

    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'a-phrase-1',
      'feed-phrase',
      'https://example.com/p1',
      'Open Source Software',
      50,
      now,
      now,
      now,
    );

    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'a-phrase-2',
      'feed-phrase',
      'https://example.com/p2',
      'Software Open Source',
      50,
      now,
      now,
      now,
    );

    updatePreferenceMemoryFromInteraction('a-phrase-1', 'thumbs_up');

    const state = getPreferenceStateForArticle('a-phrase-2');
    expect(state.adjustment).toBeGreaterThan(0);
  });

  it('learns neutral signal and author preferences from article feedback', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      updatePreferenceMemoryFromInteraction,
      getPreferenceStateForArticle,
      applyPreferenceModelToArticle,
    } = await import('./preferences');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-signal', 'https://example.com/rss', 'Example', now, now);

    const insertArticle = (id: string, slug: string) => {
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, author, categories, hidden, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-signal',
        `https://example.com/articles/${slug}`,
        slug,
        'Jane Doe',
        JSON.stringify(['AI']),
        0,
        50,
        now,
        now,
        now,
      );
    };

    const insertMetadata = (articleId: string) => {
      db.prepare(
        "INSERT OR REPLACE INTO article_ai_metadata (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, likely_user_interest, signals, explanation, analysis_status, processed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)",
      ).run(
        `meta-${articleId}`,
        articleId,
        'Speculation about Gemini future models.',
        JSON.stringify(['Gemini']),
        JSON.stringify(['Gemini']),
        'news',
        0.6,
        0.3,
        0.2,
        'low',
        JSON.stringify(['specific_details', 'speculation', 'future_guessing']),
        '',
        now,
        now,
      );
    };

    insertArticle('a-signal-1', 'speculation');
    insertArticle('a-signal-2', 'update');
    insertMetadata('a-signal-1');
    insertMetadata('a-signal-2');

    updatePreferenceMemoryFromInteraction('a-signal-1', 'thumbs_down');

    const rows = db
      .prepare(
        'SELECT type, label, polarity FROM user_preference_memory WHERE label IN (?, ?)',
      )
      .all('signal:speculation', 'author:jane_doe') as Array<{
      type: string;
      label: string;
      polarity: string;
    }>;

    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'signal',
          label: 'signal:speculation',
          polarity: 'negative',
        }),
        expect.objectContaining({
          type: 'author',
          label: 'author:jane_doe',
          polarity: 'negative',
        }),
      ]),
    );

    const state = getPreferenceStateForArticle('a-signal-2');
    expect(state.adjustment).toBeLessThan(0);

    applyPreferenceModelToArticle('a-signal-2');
    const future = db
      .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
      .get('a-signal-2') as { heuristic_score: number };
    expect(future.heuristic_score).toBeLessThan(50);
  });

  it('treats open and manual hide as weaker feedback than thumbs', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'false', now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-feedback',
      'https://example.com/feedback',
      'Feedback Feed',
      now,
      now,
    );

    const insertArticle = (id: string, title: string, author: string) => {
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, author, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-feedback',
        `https://example.com/articles/${id}`,
        title,
        author,
        50,
        now,
        now,
        now,
      );
    };

    insertArticle('a-open-feedback', 'Open feedback article', 'Open Example');
    insertArticle('a-hide-feedback', 'Hide feedback article', 'Hide Example');
    insertArticle(
      'a-thumb-up-feedback',
      'Thumb up feedback article',
      'Thumb Up Example',
    );
    insertArticle(
      'a-thumb-down-feedback',
      'Thumb down feedback article',
      'Thumb Down Example',
    );
    insertArticle(
      'a-boost-feedback',
      'Boost feedback article',
      'Boost Example',
    );

    recordInteraction('a-open-feedback', 'open');
    recordInteraction('a-hide-feedback', 'hide');
    recordInteraction('a-thumb-up-feedback', 'thumbs_up');
    recordInteraction('a-thumb-down-feedback', 'thumbs_down');
    recordInteraction('a-boost-feedback', 'boost');

    const rows = db
      .prepare(
        'SELECT type, label, polarity, strength FROM user_preference_memory WHERE label IN (?, ?, ?, ?, ?)',
      )
      .all(
        'author:open_example',
        'author:hide_example',
        'author:thumb_up_example',
        'author:thumb_down_example',
        'author:boost_example',
      ) as Array<{
      type: string;
      label: string;
      polarity: string;
      strength: number;
    }>;

    const getStrength = (label: string, polarity: 'positive' | 'negative') =>
      rows.find((row) => row.label === label && row.polarity === polarity)
        ?.strength || 0;

    const openStrength = getStrength('author:open_example', 'positive');
    const hideStrength = getStrength('author:hide_example', 'negative');
    const thumbsUpStrength = getStrength('author:thumb_up_example', 'positive');
    const thumbsDownStrength = getStrength(
      'author:thumb_down_example',
      'negative',
    );
    const boostStrength = getStrength('author:boost_example', 'positive');

    expect(openStrength).toBeGreaterThan(0);
    expect(hideStrength).toBeGreaterThan(0);
    expect(openStrength).toBeLessThan(thumbsUpStrength);
    expect(hideStrength).toBeLessThan(thumbsDownStrength);
    expect(boostStrength).toBeGreaterThan(thumbsUpStrength);
  });

  it('uses peak decayed negative evidence, gates broad/quality features, normalizes symbols/authors, and reconciles auto-hides', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      updatePreferenceMemoryFromInteraction,
      getPreferenceStateForArticle,
      applyPreferenceModelToArticle,
      reconcileAutoHiddenArticles,
    } = await import('./preferences');
    const { ARTICLE_ANALYSIS_CONTENT_TYPES } = await import('./ai/prompts');
    expect(ARTICLE_ANALYSIS_CONTENT_TYPES).toContain('obituary');

    const db = getDb();
    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare('DELETE FROM user_interactions').run();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-norm', 'https://example.com/norm.xml', 'Norm', now, now);

    const insertWithAi = (
      id: string,
      opts: {
        title: string;
        author: string;
        categories?: string[];
        topics?: string[];
        contentType?: string;
        signals?: string[];
      },
    ) => {
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, author, summary, categories, hidden, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 50, ?, ?, ?)',
      ).run(
        id,
        'feed-norm',
        `https://example.com/${id}`,
        opts.title,
        opts.author,
        'Plain summary.',
        JSON.stringify(opts.categories ?? []),
        now,
        now,
        now,
      );
      db.prepare(
        `INSERT OR REPLACE INTO article_ai_metadata
           (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, likely_user_interest, signals, explanation, analysis_status, processed_at, created_at)
         VALUES (?, ?, ?, ?, '[]', ?, 0.5, 0.5, 0.5, 'medium', ?, '', 'ready', ?, ?)`,
      ).run(
        `meta-${id}`,
        id,
        'Plain summary.',
        JSON.stringify(opts.topics ?? []),
        opts.contentType ?? 'news',
        JSON.stringify(opts.signals ?? []),
        now,
        now,
      );
    };

    insertWithAi('norm-1', {
      title: 'Systems release notes for C++ and C#',
      author: 'By Alice <alice@ex.com>, Bob (bob@ex.com) & Carol and Dave; Eve',
      topics: ['C++', 'C#', 'F#', '.NET', 'Node.js', 'Café'],
      contentType: 'release_note',
      signals: ['primary_source', 'clickbait'],
    });
    insertWithAi('norm-2', {
      title: 'Unrelated generic update',
      author: 'Someone Else',
      topics: ['unrelated'],
      contentType: 'news',
      signals: ['primary_source', 'concrete_update'],
    });

    updatePreferenceMemoryFromInteraction('norm-1', 'thumbs_down');

    const memRows = db
      .prepare('SELECT type, label, polarity FROM user_preference_memory')
      .all() as Array<{ type: string; label: string; polarity: string }>;
    const negLabels = memRows
      .filter((r) => r.polarity === 'negative')
      .map((r) => r.label);
    expect(negLabels).toEqual(
      expect.arrayContaining([
        'topic:c_plus_plus',
        'topic:c_sharp',
        'topic:f_sharp',
        'topic:dotnet',
        'topic:nodejs',
        'topic:café',
        'content_type:release_note',
        'author:alice',
        'author:bob',
        'author:carol',
        'author:dave',
        'signal:clickbait',
      ]),
    );
    expect(negLabels).not.toContain('author:eve');
    expect(negLabels).not.toContain('signal:primary_source');

    // Positive vote must not reward negative quality signals or store news/other
    updatePreferenceMemoryFromInteraction('norm-1', 'thumbs_up');
    updatePreferenceMemoryFromInteraction('norm-2', 'thumbs_up');
    const allLabels = new Set(
      (
        db.prepare('SELECT label FROM user_preference_memory').all() as Array<{
          label: string;
        }>
      ).map((r) => r.label),
    );
    expect(allLabels).not.toContain('content_type:news');
    expect(allLabels).not.toContain('content_type:other');

    const posSignals = new Set(
      (
        db
          .prepare(
            "SELECT label FROM user_preference_memory WHERE polarity = 'positive' AND type = 'signal'",
          )
          .all() as Array<{ label: string }>
      ).map((r) => r.label),
    );
    expect(posSignals).toContain('signal:primary_source');
    expect(posSignals).not.toContain('signal:clickbait');

    // Correlated features from a single downvote stay below peak evidence threshold 2.5
    insertWithAi('single-down-target', {
      title: 'Systems release notes for C++ and C#',
      author: 'Alice',
      topics: ['C++', 'C#', 'F#'],
      contentType: 'release_note',
      signals: ['clickbait'],
    });
    const singleState = getPreferenceStateForArticle('single-down-target');
    expect(singleState.totalNegativeEvidence).toBeLessThanOrEqual(1);
    applyPreferenceModelToArticle('single-down-target');
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('single-down-target'),
    ).toEqual({ hidden: 0 });

    // Reconcile unhides model-auto-hidden article when memory decreases, keeping manual hide
    insertWithAi('auto-hidden-reconcile', {
      title: 'Obituary: Test',
      author: 'Writer',
      topics: ['reconcile_me'],
      contentType: 'obituary',
    });
    insertWithAi('manual-hidden-reconcile', {
      title: 'Manual hide test',
      author: 'Writer',
      topics: ['reconcile_me'],
      contentType: 'obituary',
    });
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-reconcile',
      'topic:reconcile_me',
      'topic',
      'negative',
      1.0,
      4,
      now,
      '',
      now,
    );
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-reconcile-obit',
      'negative_filter:obituary',
      'negative_filter',
      'negative',
      1.0,
      4,
      now,
      '',
      now,
    );
    db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run(
      'auto-hidden-reconcile',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'auto-hide-evt',
      'auto-hidden-reconcile',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );
    db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run(
      'manual-hidden-reconcile',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('manual-hide-evt', 'manual-hidden-reconcile', 'hide', now, '{}');

    expect(reconcileAutoHiddenArticles()).toBe(0);
    db.prepare(
      "UPDATE articles SET heuristic_score = 15, combined_score = 15 WHERE id = 'auto-hidden-reconcile'",
    ).run();
    db.prepare(
      "DELETE FROM user_preference_memory WHERE id IN ('pref-reconcile', 'pref-reconcile-obit')",
    ).run();

    const executedArticleUpdates: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'all' || prop === 'get') {
            return (...args: unknown[]) => {
              if (/\bUPDATE\s+articles\b/i.test(sql)) {
                executedArticleUpdates.push(sql);
              }
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    expect(reconcileAutoHiddenArticles()).toBe(1);
    prepareSpy.mockRestore();

    // Standalone recovery folds hidden=0 and refreshed scores into a single UPDATE articles statement
    expect(executedArticleUpdates).toHaveLength(1);
    expect(
      db
        .prepare(
          'SELECT hidden, heuristic_score, combined_score FROM articles WHERE id = ?',
        )
        .get('auto-hidden-reconcile'),
    ).toEqual({
      hidden: 0,
      heuristic_score: 50,
      combined_score: expect.any(Number),
    });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('manual-hidden-reconcile'),
    ).toEqual({ hidden: 1 });

    // Re-seed an auto-hidden item and verify skipScoreUpdate: true leaves score writes to the caller
    db.prepare(
      "UPDATE articles SET hidden = 1, heuristic_score = 19, combined_score = 19 WHERE id = 'auto-hidden-reconcile'",
    ).run();
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'auto-hide-evt-2',
      'auto-hidden-reconcile',
      'hide',
      now + 100,
      '{"auto":true,"reason":"preference_model"}',
    );
    const skipUpdates: string[] = [];
    const skipSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'all' || prop === 'get') {
            return (...args: unknown[]) => {
              if (/\bUPDATE\s+articles\b/i.test(sql)) {
                skipUpdates.push(sql);
              }
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    expect(reconcileAutoHiddenArticles({ skipScoreUpdate: true })).toBe(1);
    skipSpy.mockRestore();

    expect(skipUpdates).toHaveLength(1);
    expect(skipUpdates[0]).not.toContain('heuristic_score');
    expect(
      db
        .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
        .get('auto-hidden-reconcile'),
    ).toEqual({ hidden: 0, heuristic_score: 19 });
  });

  it('retains active preference rows on partial reversals after multiple boosts', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      updatePreferenceMemoryFromInteraction,
      reversePreferenceMemoryDeltas,
      getDecayedStrength,
    } = await import('./preferences');
    const db = getDb();
    db.prepare('DELETE FROM user_preference_memory').run();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-clamp', 'https://example.com/clamp.xml', 'Clamp', now, now);

    for (const id of ['clamp-1', 'clamp-2', 'clamp-3']) {
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, author, categories, hidden, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 50, ?, ?, ?)',
      ).run(
        id,
        'feed-clamp',
        `https://example.com/${id}`,
        `Distributed Systems ${id}`,
        'Distributed Author',
        JSON.stringify(['Distributed']),
        now,
        now,
        now,
      );
    }

    const deltas1: PreferenceMemoryDelta[] = [];
    const deltas2: PreferenceMemoryDelta[] = [];
    const deltas3: PreferenceMemoryDelta[] = [];
    updatePreferenceMemoryFromInteraction('clamp-1', 'boost', deltas1);
    updatePreferenceMemoryFromInteraction('clamp-2', 'boost', deltas2);
    updatePreferenceMemoryFromInteraction('clamp-3', 'boost', deltas3);

    reversePreferenceMemoryDeltas(deltas1, now);
    reversePreferenceMemoryDeltas(deltas2, now);

    const remaining = db
      .prepare(
        "SELECT strength, evidence_count, last_reinforced FROM user_preference_memory WHERE label = 'topic:distributed' AND polarity = 'positive'",
      )
      .get() as
      | { strength: number; evidence_count: number; last_reinforced: number }
      | undefined;

    expect(remaining).toBeDefined();
    expect(remaining!.evidence_count).toBe(1);
    expect(
      getDecayedStrength(remaining!.strength, remaining!.last_reinforced),
    ).toBeCloseTo(0.45 * 1.1, 3);
  });

  it('preserves text after unclosed delimiters and caps normalized authors at 4', async () => {
    const { parseAuthors } = await import('./preferences');

    expect(
      parseAuthors(
        'By Alice <alice@ex.com>, Bob (bob@ex.com) & Carol and Dave; Eve',
      ),
    ).toEqual(['alice', 'bob', 'carol', 'dave']);
    expect(
      parseAuthors('By <unclosed Alice, Bob & Carol and Dave; Eve'),
    ).toEqual(['unclosed_alice', 'bob', 'carol', 'dave']);
    expect(
      parseAuthors(
        'By (Editorial, Alice <alice@ex.com>, Bob (bob@ex.com) & Carol; Dave',
      ),
    ).toEqual(['editorial', 'alice', 'bob', 'carol']);
    expect(
      parseAuthors('By Alice (Staff Writer) <alice@ex.com>, Bob, and Carol'),
    ).toEqual(['alice_staff_writer', 'bob', 'carol']);
    expect(parseAuthors('By <alice@ex.com>')).toEqual([]);
    expect(parseAuthors(`By Alice, ${'b'.repeat(600)}, Carol`)).not.toContain(
      'carol',
    );
  });

  it('parses adversarial (@, <@, and whitespace author runs in linear time via applyPreferenceModelToArticle and POST /api/feeds', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      applyPreferenceModelToArticle,
      getPreferenceFeatureKeysForArticles,
      parseAuthors,
      updateHeuristicScores,
      updatePreferenceMemoryFromInteraction,
    } = await import('./preferences');
    const { POST } = await import('../../routes/api/feeds/+server');

    const db = getDb();
    db.prepare('DELETE FROM user_preference_memory').run();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-redos', 'https://example.com/redos.xml', 'ReDoS', now, now);

    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, author, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 50, ?, ?, ?)',
    ).run(
      'redos-seed',
      'feed-redos',
      'https://example.com/redos-seed',
      'Seed article',
      'Alice Example',
      now,
      now,
      now,
    );
    updatePreferenceMemoryFromInteraction('redos-seed', 'boost');

    const buildParenAuthor = (pairs: number) =>
      `Alice Example, ${'(@'.repeat(pairs)}`;
    const buildAngleAuthor = (pairs: number) =>
      `Alice Example, ${'<@'.repeat(pairs)}`;
    const buildSpaceAuthor = (spaces: number) =>
      `Alice Example, ${' '.repeat(spaces)}Trailing`;

    const cases = [
      { id: 'redos-paren-300', author: buildParenAuthor(300) },
      { id: 'redos-paren-1200', author: buildParenAuthor(1200) },
      { id: 'redos-angle-300', author: buildAngleAuthor(300) },
      { id: 'redos-angle-1200', author: buildAngleAuthor(1200) },
      { id: 'redos-space-480', author: buildSpaceAuthor(480) },
      { id: 'redos-space-2400', author: buildSpaceAuthor(2400) },
    ];

    for (const entry of cases) {
      // Seed oversized authors directly in SQLite to also exercise substr(a.author, 1, 512)
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, author, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 50, ?, ?, ?)',
      ).run(
        entry.id,
        'feed-redos',
        `https://example.com/${entry.id}`,
        `Story ${entry.id}`,
        entry.author,
        now,
        now,
        now,
      );

      const start = performance.now();
      expect(parseAuthors(entry.author)[0]).toContain('alice_example');
      applyPreferenceModelToArticle(entry.id);
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(50);

      const scored = db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .get(entry.id) as { heuristic_score: number };
      expect(scored.heuristic_score).toBeGreaterThan(50);
    }

    const featureStart = performance.now();
    const featureMap = getPreferenceFeatureKeysForArticles(
      cases.map((entry) => entry.id),
    );
    expect(performance.now() - featureStart).toBeLessThan(50);
    expect(
      featureMap.get('redos-paren-300')?.has('author|author:alice_example'),
    ).toBe(true);
    expect(
      featureMap.get('redos-paren-1200')?.has('author|author:alice_example'),
    ).toBe(true);

    db.prepare(
      `UPDATE articles SET heuristic_score = 50 WHERE id IN (${cases.map(() => '?').join(', ')})`,
    ).run(...cases.map((entry) => entry.id));
    const batchStart = performance.now();
    updateHeuristicScores(cases.map((entry) => entry.id));
    expect(performance.now() - batchStart).toBeLessThan(50);
    for (const entry of cases) {
      const rescored = db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .get(entry.id) as { heuristic_score: number };
      expect(rescored.heuristic_score).toBeGreaterThan(50);
    }

    // Also verify end-to-end via POST /api/feeds comparing 300 pairs vs 1200 pairs
    const escapeXml = (value: string) =>
      value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const makeRss = (pairs: number) => `<?xml version="1.0"?>
      <rss version="2.0">
        <channel>
          <title>Timing Feed ${pairs}</title>
          <item>
            <guid>item-${pairs}</guid>
            <title>Timing Item ${pairs}</title>
            <link>https://1.1.1.1/articles/${pairs}</link>
            <author>${escapeXml(buildParenAuthor(pairs))}</author>
          </item>
        </channel>
      </rss>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        const pairs = target.includes('1200')
          ? 1200
          : target.includes('300')
            ? 300
            : 1;
        return new Response(makeRss(pairs), {
          headers: { 'content-type': 'application/rss+xml' },
        });
      }),
    );

    try {
      // Warm up RSS parser and feed creation path before timing 300 vs 1200 pairs
      const warmupRes = await POST({
        locals: { sessionId: 'sess-redos' },
        request: new Request('http://localhost/api/feeds', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: 'https://1.1.1.1/feed-warmup.xml' }),
        }),
      } as Parameters<typeof POST>[0]);
      expect(warmupRes.status).toBe(201);

      for (const pairs of [300, 1200]) {
        const feedUrl = `https://1.1.1.1/feed-${pairs}.xml`;
        const start = performance.now();
        const res = await POST({
          locals: { sessionId: 'sess-redos' },
          request: new Request('http://localhost/api/feeds', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: feedUrl }),
          }),
        } as Parameters<typeof POST>[0]);
        const elapsedMs = performance.now() - start;

        expect(res.status).toBe(201);
        expect(elapsedMs).toBeLessThan(100);

        const ingested = db
          .prepare(
            'SELECT author, heuristic_score FROM articles WHERE guid = ?',
          )
          .get(`item-${pairs}`) as {
          author: string;
          heuristic_score: number;
        };
        expect(ingested.author).toHaveLength(512);
        expect(ingested.heuristic_score).toBeGreaterThan(50);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('bounds persisted strength to [0, 1] while accumulating raw_mass across reinforcements, reversals, and opposing polarity resolution', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const { resolveNetPreferences } = await import('./preferences');
    const db = getDb();
    const now = Date.now();

    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-mass', 'https://example.com/mass.xml', 'Mass Feed', now, now);

    const insertArt = db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const insertAi = db.prepare(
      `INSERT OR REPLACE INTO article_ai_metadata
        (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, created_at)
       VALUES (?, ?, 'Kernel summary', '["linux_kernel"]', '[]', 'essay', 0.8, 0.8, 0.8, '[]', 'ready', ?)`,
    );

    const boostOps: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const id = `mass-pos-${i}`;
      insertArt.run(
        id,
        'feed-mass',
        `https://example.com/${id}`,
        `Kernel Note ${i}`,
        now,
        now,
        now,
      );
      insertAi.run(`ai-${id}`, id, now);
      // Each boost adds 0.45 * 1.5 = 0.675 -> 3 boosts = 2.025 raw_mass, strength capped at 1.0
      const res = applyArticleState({ articleIds: [id], action: 'boost' });
      boostOps.push(res.operationId);
    }

    const saturatedRow = db
      .prepare(
        "SELECT strength, raw_mass, evidence_count FROM user_preference_memory WHERE label = 'topic:linux_kernel' AND polarity = 'positive'",
      )
      .get() as { strength: number; raw_mass: number; evidence_count: number };
    expect(saturatedRow.strength).toBe(1);
    expect(saturatedRow.raw_mass).toBeCloseTo(2.025, 4);
    expect(saturatedRow.evidence_count).toBe(3);

    // Undoing one boost lowers raw_mass from 2.025 -> 1.35 while bounded strength remains 1.0
    undoArticleState({ operationId: boostOps[2]! });
    const afterOneUndo = db
      .prepare(
        "SELECT strength, raw_mass, evidence_count FROM user_preference_memory WHERE label = 'topic:linux_kernel' AND polarity = 'positive'",
      )
      .get() as { strength: number; raw_mass: number; evidence_count: number };
    expect(afterOneUndo.strength).toBe(1);
    expect(afterOneUndo.raw_mass).toBeCloseTo(1.35, 4);
    expect(afterOneUndo.evidence_count).toBe(2);

    // Undoing a second boost drops raw_mass to 0.675 and brings bounded strength down to 0.675
    undoArticleState({ operationId: boostOps[1]! });
    const afterTwoUndos = db
      .prepare(
        "SELECT strength, raw_mass, evidence_count FROM user_preference_memory WHERE label = 'topic:linux_kernel' AND polarity = 'positive'",
      )
      .get() as { strength: number; raw_mass: number; evidence_count: number };
    expect(afterTwoUndos.strength).toBeCloseTo(0.675, 4);
    expect(afterTwoUndos.raw_mass).toBeCloseTo(0.675, 4);
    expect(afterTwoUndos.evidence_count).toBe(1);

    // Opposing negative vote resolves net polarity using decayed raw_mass without exceeding [0, 1]
    insertArt.run(
      'mass-neg-0',
      'feed-mass',
      'https://example.com/mass-neg-0',
      'Kernel Regression',
      now,
      now,
      now,
    );
    insertAi.run('ai-mass-neg-0', 'mass-neg-0', now);
    applyArticleState({ articleIds: ['mass-neg-0'], action: 'reject' });

    const allRows = db
      .prepare(
        "SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at FROM user_preference_memory WHERE label = 'topic:linux_kernel'",
      )
      .all() as Parameters<typeof resolveNetPreferences>[0];
    const resolved = resolveNetPreferences(allRows, { now });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({
      label: 'topic:linux_kernel',
      polarity: 'positive',
      evidence_count: 1,
      opposing_evidence_count: 1,
    });
    expect(resolved[0]!.strength).toBeCloseTo(0.225, 3);
  });

  it('honors read, saved, liked, cleared, and restored auto-hide exemptions and reconciles siblings on reversal', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const { applyPreferenceModelToArticles } = await import('./preferences');
    const db = getDb();
    const now = Date.now();

    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-exempt',
      'https://example.com/exempt.xml',
      'Exempt Feed',
      now,
      now,
    );

    const insertArt = db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, url, title, summary, categories, read, saved, hidden, thumbs_up, cleared_at, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-exempt', ?, ?, 'Sponsored casino promo', '["casino_spam"]', ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const rejectOps: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const id = `ex-train-${i}`;
      insertArt.run(
        id,
        `https://example.com/${id}`,
        `Sponsored Casino Promo ${i}`,
        0,
        0,
        0,
        0,
        null,
        now,
        now,
        now,
      );
      rejectOps.push(
        applyArticleState({ articleIds: [id], action: 'reject' }).operationId,
      );
    }

    insertArt.run(
      'ex-unread-target',
      'https://example.com/ex-unread',
      'Sponsored Casino Promo Unread',
      0,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'ex-read',
      'https://example.com/ex-read',
      'Sponsored Casino Promo Read',
      1,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'ex-saved',
      'https://example.com/ex-saved',
      'Sponsored Casino Promo Saved',
      0,
      1,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'ex-liked',
      'https://example.com/ex-liked',
      'Sponsored Casino Promo Liked',
      0,
      0,
      0,
      1,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'ex-cleared',
      'https://example.com/ex-cleared',
      'Sponsored Casino Promo Cleared',
      0,
      0,
      0,
      0,
      now,
      now,
      now,
      now,
    );
    insertArt.run(
      'ex-restored',
      'https://example.com/ex-restored',
      'Sponsored Casino Promo Restored',
      0,
      0,
      1,
      0,
      null,
      now,
      now,
      now,
    );
    applyArticleState({ articleIds: ['ex-restored'], action: 'restore' });

    const newlyHidden = applyPreferenceModelToArticles([
      'ex-unread-target',
      'ex-read',
      'ex-saved',
      'ex-liked',
      'ex-cleared',
      'ex-restored',
    ]);
    expect([...newlyHidden]).toEqual(['ex-unread-target']);

    // Reversing training rejections drops negative evidence below auto-hide threshold and unhides ex-unread-target
    for (const opId of rejectOps) {
      undoArticleState({ operationId: opId });
    }
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('ex-unread-target'),
    ).toEqual({ hidden: 0 });
  });

  it('batches scoring and unread auto-hide exemptions in applyPreferenceModelToArticles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      applyPreferenceModelToArticles,
      updatePreferenceMemoryFromInteraction,
    } = await import('./preferences');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-batch-pref',
      'https://example.com/batch-pref',
      'Batch',
      now,
      now,
    );

    const insArt = db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, url, title, summary, categories, read, saved, hidden, thumbs_up, heuristic_score, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-batch-pref', ?, ?, 'Sponsored sweepstakes giveaway', '["sweepstakes_spam","casino_promo"]', ?, ?, ?, ?, 50, ?, ?, ?)`,
    );

    insArt.run(
      'bp-train',
      'https://example.com/bp-train',
      'Sweepstakes Giveaway Promo',
      0,
      0,
      0,
      0,
      now,
      now,
      now,
    );
    for (let i = 0; i < 4; i += 1) {
      updatePreferenceMemoryFromInteraction('bp-train', 'thumbs_down');
    }

    insArt.run(
      'bp-unread',
      'https://example.com/bp-unread',
      'Sweepstakes Giveaway Alert',
      0,
      0,
      0,
      0,
      now,
      now,
      now,
    );
    insArt.run(
      'bp-read',
      'https://example.com/bp-read',
      'Sweepstakes Giveaway Read',
      1,
      0,
      0,
      0,
      now,
      now,
      now,
    );
    insArt.run(
      'bp-saved',
      'https://example.com/bp-saved',
      'Sweepstakes Giveaway Saved',
      0,
      1,
      0,
      0,
      now,
      now,
      now,
    );
    insArt.run(
      'bp-upvoted',
      'https://example.com/bp-upvoted',
      'Sweepstakes Giveaway Upvoted',
      0,
      0,
      0,
      1,
      now,
      now,
      now,
    );
    insArt.run(
      'bp-restored-history',
      'https://example.com/bp-restored-history',
      'Sweepstakes Giveaway History Restored',
      0,
      0,
      0,
      0,
      now,
      now,
      now,
    );
    insArt.run(
      'bp-already-hidden',
      'https://example.com/bp-already-hidden',
      'Sweepstakes Giveaway Already Hidden',
      0,
      0,
      1,
      0,
      now,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO article_state_history
        (id, operation_id, idempotency_key, article_id, action, before_state, after_state, created_at, undone_at)
       VALUES ('ash-bp-1', 'op-bp-1', 'idem-bp-1', 'bp-restored-history', 'restore', '{}', '{}', ?, NULL)`,
    ).run(now);

    const hiddenIds = applyPreferenceModelToArticles(
      [
        'bp-unread',
        'bp-read',
        'bp-saved',
        'bp-upvoted',
        'bp-restored-history',
        'bp-already-hidden',
      ],
      { db, now },
    );

    expect([...hiddenIds]).toEqual(['bp-unread']);

    const states = db
      .prepare(
        `SELECT id, hidden, heuristic_score FROM articles
         WHERE id IN ('bp-unread', 'bp-read', 'bp-saved', 'bp-upvoted', 'bp-restored-history', 'bp-already-hidden')
         ORDER BY id`,
      )
      .all() as Array<{ id: string; hidden: number; heuristic_score: number }>;
    const byId = new Map(states.map((row) => [row.id, row]));

    expect(byId.get('bp-unread')?.hidden).toBe(1);
    expect(byId.get('bp-unread')?.heuristic_score).toBeLessThan(40);
    expect(byId.get('bp-read')?.hidden).toBe(0);
    expect(byId.get('bp-read')?.heuristic_score).toBeLessThan(40);
    expect(byId.get('bp-saved')?.hidden).toBe(0);
    expect(byId.get('bp-upvoted')?.hidden).toBe(0);
    expect(byId.get('bp-restored-history')?.hidden).toBe(0);
    expect(byId.get('bp-already-hidden')?.hidden).toBe(1);

    const autoHideInteractions = db
      .prepare(
        "SELECT article_id, metadata FROM user_interactions WHERE article_id LIKE 'bp-%' AND interaction_type = 'hide'",
      )
      .all() as Array<{ article_id: string; metadata: string }>;
    expect(autoHideInteractions).toEqual([
      {
        article_id: 'bp-unread',
        metadata: '{"auto":true,"reason":"preference_model"}',
      },
    ]);
  });
});
