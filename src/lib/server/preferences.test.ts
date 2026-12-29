import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { preferenceTerms } from './preference-terms';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';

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
      updatePreferenceMemoryFromInteractions,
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

    updatePreferenceMemoryFromInteractions([
      { articleId: 'a-train', type: 'hide' },
      { articleId: 'a-train', type: 'thumbs_down' },
      { articleId: 'a-train', type: 'hide' },
    ]);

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
      updatePreferenceMemoryFromInteractions,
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

    updatePreferenceMemoryFromInteractions([
      { articleId: 'a-phrase-1', type: 'thumbs_up' },
    ]);

    const state = getPreferenceStateForArticle('a-phrase-2');
    expect(state.adjustment).toBeGreaterThan(0);
  });

  it('learns international and technical title terms from explicit feedback', async () => {
    const {
      updatePreferenceMemoryFromInteractions,
      getPreferenceStateForArticle,
    } = await import('./preferences');
    const db = testDb.db;
    const feedId = insertTestFeed(db);
    const add = (title: string) => insertTestArticle(db, { feedId, title });
    const learned = add('C++ Node.js AI café 東京');
    const related = add('東京 Cafe\u0301 AI Node.js C++');
    const unrelated = add('F# C# .NET');
    updatePreferenceMemoryFromInteractions([
      { articleId: learned, type: 'thumbs_up' },
    ]);
    const labels = db
      .prepare("SELECT label FROM user_preference_memory WHERE type = 'phrase'")
      .pluck()
      .all();
    for (const name of ['c_plus_plus', 'nodejs', 'ai', 'café', '東京']) {
      expect(labels).toContain('phrase:' + name);
    }
    expect(getPreferenceStateForArticle(related).adjustment).toBeGreaterThan(0);
    expect(getPreferenceStateForArticle(unrelated).adjustment).toBe(0);
  });

  it('keeps technical and international terms distinct and bounds work on long input', () => {
    expect(preferenceTerms('C++ Ｃ＃ F# .NET Node.js AI go 42 the', 8)).toEqual(
      ['c_plus_plus', 'c_sharp', 'f_sharp', 'dotnet', 'nodejs', 'ai'],
    );
    expect(preferenceTerms('東京大学 अवकाश κόσμος', 8)).toEqual([
      '東京',
      '京大',
      '大学',
      'अवकाश',
      'κόσμος',
    ]);
    expect(preferenceTerms('普通文章'.repeat(1000), 2)).toEqual([
      '普通',
      '通文',
    ]);
    expect(preferenceTerms('x'.repeat(4096) + ' C++', 8)).toEqual([]);
    expect(preferenceTerms('x'.repeat(100) + ' Rust', 8)).toEqual(['rust']);
    expect(preferenceTerms('東京AIニュース速報', 8)).toEqual([
      '東京',
      'ai',
      'ニュ',
      'ュー',
      'ース',
      'ス速',
      '速報',
    ]);
  });

  it('ignores HTML and embedded script attributes when inferring a content type', async () => {
    const { getPreferenceFeatureKeysForArticles } =
      await import('./preferences');
    const db = testDb.db;
    const feedId = insertTestFeed(db);
    const articleId = insertTestArticle(db, {
      feedId,
      title: '<span class="podcast">Geology</span>',
      summary: '<a href="/video">Details</a>',
      content: '<script>obituary</script><p>A field guide to minerals</p>',
    });
    const keys = getPreferenceFeatureKeysForArticles([articleId]).get(
      articleId,
    );
    expect(keys).toEqual(
      new Set(['phrase|phrase:geology', 'content_type|content_type:tutorial']),
    );
  });

  it('distinguishes editorial format labels from incidental mentions', async () => {
    const { getPreferenceFeatureKeysForArticles } =
      await import('./preferences');
    const db = testDb.db;
    const feedId = insertTestFeed(db);
    const cases = [
      [
        'Weather service issues alert',
        '',
        'Watch the weather before setting out.',
        'news',
      ],
      ['Apple Watch sales rise', 'Market update', '', 'news'],
      ['Video-game developers unite', '', '', 'news'],
      ['Video games gain ground', '', 'Audio quality also improved.', 'news'],
      ['Lakeside homes', '', 'The stream runs through town.', 'news'],
      ['New ozone regulations', '', 'The rules are under review.', 'news'],
      ['Apple Watch: New colors', '', '', 'news'],
      ['The history of podcast advertising', '', '', 'news'],
      ['A painful episode for lenders', '', '', 'news'],
      ['Gaming update', 'A preview of the fall schedule', '', 'news'],
      ['<b>Watch:</b> Otters at play', '', '', 'video'],
      ['Watch live: Parliament reconvenes', '', '', 'video'],
      ['[Video] Deep ocean discoveries', '', '', 'video'],
      ['The rescue (VIDEO)', '', '', 'video'],
      ['The daily show', '<p>Podcast: Volcano season</p>', '', 'podcast'],
      ['Episode #42 — Satellites', '', '', 'podcast'],
      ['<b>Review</b>: The new sofa', '', '', 'review'],
      ['Hands-on with the newest tablet', '', '', 'review'],
      ['Podcast: Audio archives', 'Video: Additional clips', '', 'podcast'],
      ['Review: Apple Watch', 'Podcast: A conversation', '', 'review'],
      ['Obituary: Ava', 'Video: A tribute', '', 'obituary'],
      [
        'Policy changes',
        '',
        'An opinion followed by a <b>guide</b>',
        'tutorial',
      ],
      ['New project', '', 'Interview about version 23', 'release_note'],
      ['Official statement', 'Announcement', 'Q&amp;A follows.', 'interview'],
      ['Public plans', '', 'Analysis of new product launches', 'announcement'],
      ['Staff report', '', 'An editorial with a deep dive', 'analysis'],
      ['Weekend paper', '', '<p>A guest essay</p>', 'opinion'],
      ['Other news', '', 'Analysist, previewing and changelogs', 'news'],
      ['Podcast: Interview', '', 'In memoriam', 'obituary'],
    ];
    const ids = cases.map(([title, summary, content]) =>
      insertTestArticle(db, { feedId, title, summary, content }),
    );
    const keys = getPreferenceFeatureKeysForArticles(ids);
    cases.forEach(([title, , , expected], index) => {
      const types = [...keys.get(ids[index])!].filter((key) =>
        key.startsWith('content_type|'),
      );
      expect
        .soft(types, title)
        .toEqual(
          expected === 'news' ? [] : [`content_type|content_type:${expected}`],
        );
    });
  });

  it('learns neutral signal and author preferences from article feedback', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      updatePreferenceMemoryFromInteractions,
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

    updatePreferenceMemoryFromInteractions([
      { articleId: 'a-signal-1', type: 'thumbs_down' },
    ]);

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
      updatePreferenceMemoryFromInteractions,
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

    updatePreferenceMemoryFromInteractions([
      { articleId: 'norm-1', type: 'thumbs_down' },
    ]);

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
    updatePreferenceMemoryFromInteractions([
      { articleId: 'norm-1', type: 'thumbs_up' },
      { articleId: 'norm-2', type: 'thumbs_up' },
    ]);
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
      updatePreferenceMemoryFromInteractions,
      reversePreferenceMemoryDeltasBatch,
      getDecayMultiplier,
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

    const { deltasByItem } = updatePreferenceMemoryFromInteractions([
      { articleId: 'clamp-1', type: 'boost' },
      { articleId: 'clamp-2', type: 'boost' },
      { articleId: 'clamp-3', type: 'boost' },
    ]);

    reversePreferenceMemoryDeltasBatch([
      { deltas: deltasByItem[0], timestamp: now },
      { deltas: deltasByItem[1], timestamp: now },
    ]);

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
      remaining!.strength * getDecayMultiplier(remaining!.last_reinforced),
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
      updatePreferenceMemoryFromInteractions,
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
    updatePreferenceMemoryFromInteractions([
      { articleId: 'redos-seed', type: 'boost' },
    ]);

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

  it('exempts read and cleared articles from new auto-hides and guards cleared, hide_on_open, and remaining auto-hides during reconciliation', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      applyPreferenceModelToArticle,
      isArticleExemptFromAutoHide,
      reconcileAutoHiddenArticles,
      reconcileAutoHiddenArticlesWithDetails,
      updatePreferenceMemoryFromInteractions,
    } = await import('./preferences');
    const db = getDb();
    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare('DELETE FROM user_interactions').run();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-guards', 'https://example.com/guards.xml', 'Guards', now, now);

    const seed = (
      id: string,
      opts: {
        read?: number;
        saved?: number;
        hidden?: number;
        clearedAt?: number | null;
        categories?: string[];
      } = {},
    ) => {
      db.prepare(
        `INSERT OR REPLACE INTO articles
           (id, feed_id, url, title, summary, categories, read, saved, hidden, cleared_at, heuristic_score, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-guards', ?, ?, 'Obituary notice.', ?, ?, ?, ?, ?, 50, ?, ?, ?)`,
      ).run(
        id,
        `https://example.com/${id}`,
        `Obituary: Subject ${id}`,
        JSON.stringify(opts.categories ?? ['Obituaries']),
        opts.read ?? 0,
        opts.saved ?? 0,
        opts.hidden ?? 0,
        opts.clearedAt ?? null,
        now,
        now,
        now,
      );
    };

    seed('train-1');
    seed('train-2');
    seed('train-3');
    updatePreferenceMemoryFromInteractions([
      { articleId: 'train-1', type: 'thumbs_down' },
      { articleId: 'train-2', type: 'thumbs_down' },
      { articleId: 'train-3', type: 'thumbs_down' },
    ]);

    seed('unread-target');
    seed('read-exempt', { read: 1 });
    seed('saved-exempt', { saved: 1 });
    seed('cleared-exempt', { clearedAt: now });

    expect(isArticleExemptFromAutoHide('unread-target')).toBe(false);
    expect(isArticleExemptFromAutoHide('read-exempt')).toBe(true);
    expect(isArticleExemptFromAutoHide('saved-exempt')).toBe(true);
    expect(isArticleExemptFromAutoHide('cleared-exempt')).toBe(true);

    db.prepare(
      'INSERT OR REPLACE INTO ranking_refresh_queue (article_id, requested_revision, heuristic_revision, not_before, created_at) VALUES (?, 1, 1, ?, ?)',
    ).run('unread-target', now, now);

    applyPreferenceModelToArticle('unread-target');
    applyPreferenceModelToArticle('read-exempt');
    applyPreferenceModelToArticle('saved-exempt');
    applyPreferenceModelToArticle('cleared-exempt');

    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('unread-target'),
    ).toEqual({ hidden: 1 });
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('unread-target'),
    ).toBeUndefined();
    expect(
      db.prepare('SELECT hidden FROM articles WHERE id = ?').get('read-exempt'),
    ).toEqual({ hidden: 0 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('saved-exempt'),
    ).toEqual({ hidden: 0 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('cleared-exempt'),
    ).toEqual({ hidden: 0 });

    // Remaining auto-hidden sibling refreshes its heuristic_score when still above threshold
    db.prepare('UPDATE articles SET heuristic_score = 50 WHERE id = ?').run(
      'unread-target',
    );
    const stayDetails = reconcileAutoHiddenArticlesWithDetails();
    expect(stayDetails.unhiddenArticleIds).toEqual([]);
    expect(stayDetails.remainingAutoHiddenIds).toContain('unread-target');
    expect(
      (
        db
          .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
          .get('unread-target') as { heuristic_score: number }
      ).heuristic_score,
    ).toBeLessThan(35);

    // Seed cleared and hide_on_open items that also carry stale preference_model rows
    seed('cleared-with-stale-model', {
      read: 1,
      hidden: 1,
      clearedAt: now,
    });
    seed('open-with-stale-model', { read: 1, hidden: 1 });
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'stale-model-cleared',
      'cleared-with-stale-model',
      'hide',
      now - 20,
      '{"auto":true,"reason":"preference_model"}',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'stale-model-open',
      'open-with-stale-model',
      'hide',
      now - 20,
      '{"auto":true,"reason":"preference_model"}',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'active-hide-on-open',
      'open-with-stale-model',
      'hide',
      now - 10,
      '{"auto":true,"reason":"hide_on_open"}',
    );

    db.prepare('DELETE FROM user_preference_memory').run();
    expect(reconcileAutoHiddenArticles()).toBe(1);

    expect(
      db
        .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
        .get('unread-target'),
    ).toEqual({ hidden: 0, heuristic_score: 50 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('cleared-with-stale-model'),
    ).toEqual({ hidden: 1 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('open-with-stale-model'),
    ).toEqual({ hidden: 1 });
  });

  it('does not unhide stale auto-hidden articles older than AUTO_HIDE_RECONCILE_MAX_AGE_MS', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { AUTO_HIDE_RECONCILE_MAX_AGE_MS, reconcileAutoHiddenArticles } =
      await import('./preferences');
    const db = getDb();
    const now = Date.now();
    const staleTimestamp = now - AUTO_HIDE_RECONCILE_MAX_AGE_MS - 60_000;
    const recentTimestamp = now - 60_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-age-bound',
      'https://example.com/age-bound',
      'Age Bound',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, published_at, fetched_at, read, hidden, hidden_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)`,
    ).run(
      'stale-auto-hidden',
      'feed-age-bound',
      'https://example.com/stale-auto-hidden',
      'Stale auto-hidden article from months ago',
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
    );

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, published_at, fetched_at, read, hidden, hidden_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)`,
    ).run(
      'recent-auto-hidden',
      'feed-age-bound',
      'https://example.com/recent-auto-hidden',
      'Recent auto-hidden article',
      recentTimestamp,
      recentTimestamp,
      recentTimestamp,
      recentTimestamp,
      recentTimestamp,
    );

    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'hide-stale',
      'stale-auto-hidden',
      'hide',
      staleTimestamp,
      '{"auto":true,"reason":"preference_model"}',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'hide-recent',
      'recent-auto-hidden',
      'hide',
      recentTimestamp,
      '{"auto":true,"reason":"preference_model"}',
    );

    expect(reconcileAutoHiddenArticles({ now })).toBe(1);

    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('stale-auto-hidden'),
    ).toEqual({ hidden: 1 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('recent-auto-hidden'),
    ).toEqual({ hidden: 0 });
  });

  it('decays eight boosts to 50% at 45 days and 25% at 90 days, and increments gently on a subsequent read', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      updatePreferenceMemoryFromInteractions,
      getDecayMultiplier,
      resolveNetPreferences,
    } = await import('./preferences');
    const db = getDb();
    db.prepare('DELETE FROM user_preference_memory').run();

    const dayMs = 24 * 60 * 60 * 1000;
    const baseNow = Date.now();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(baseNow);
      db.prepare(
        'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run(
        'feed-ai-decay',
        'https://example.com/ai-decay.xml',
        'AI Feed',
        baseNow,
        baseNow,
      );

      for (let i = 1; i <= 9; i++) {
        const id = `ai-decay-${i}`;
        db.prepare(
          'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, hidden, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 50, ?, ?, ?)',
        ).run(
          id,
          'feed-ai-decay',
          `https://example.com/${id}`,
          `Neural Architecture Update ${i}`,
          'Research note.',
          baseNow,
          baseNow,
          baseNow,
        );
        db.prepare(
          "INSERT OR REPLACE INTO article_ai_metadata (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, likely_user_interest, signals, explanation, analysis_status, processed_at, created_at) VALUES (?, ?, 'Summary', ?, '[]', 'news', 0.8, 0.5, 0.7, 'high', '[]', '', 'ready', ?, ?)",
        ).run(`meta-${id}`, id, JSON.stringify(['AI']), baseNow, baseNow);
      }

      updatePreferenceMemoryFromInteractions(
        Array.from({ length: 8 }, (_, idx) => ({
          articleId: `ai-decay-${idx + 1}`,
          type: 'boost' as const,
        })),
      );

      const afterBoosts = db
        .prepare(
          "SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced FROM user_preference_memory WHERE label = 'topic:ai' AND polarity = 'positive'",
        )
        .get() as {
        id: string;
        type: string;
        label: string;
        polarity: string;
        strength: number;
        raw_mass: number;
        evidence_count: number;
        last_reinforced: number;
      };
      expect(afterBoosts.strength).toBe(1);
      expect(afterBoosts.raw_mass).toBeCloseTo(8 * 0.45 * 1.5, 5);

      vi.setSystemTime(baseNow + 45 * dayMs);
      expect(
        afterBoosts.strength * getDecayMultiplier(afterBoosts.last_reinforced),
      ).toBeCloseTo(0.5, 5);

      vi.setSystemTime(baseNow + 90 * dayMs);
      expect(
        afterBoosts.strength * getDecayMultiplier(afterBoosts.last_reinforced),
      ).toBeCloseTo(0.25, 5);
      expect(resolveNetPreferences([afterBoosts])[0]?.strength).toBeCloseTo(
        0.25,
        5,
      );

      updatePreferenceMemoryFromInteractions([
        { articleId: 'ai-decay-9', type: 'read' },
      ]);
      const afterRead = db
        .prepare(
          "SELECT id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced FROM user_preference_memory WHERE label = 'topic:ai' AND polarity = 'positive'",
        )
        .get() as {
        id: string;
        type: string;
        label: string;
        polarity: string;
        strength: number;
        raw_mass: number;
        evidence_count: number;
        last_reinforced: number;
      };

      expect(afterRead.strength).toBeCloseTo(0.25 + 0.01 * 1.5, 5);
      expect(afterRead.strength).toBeLessThan(0.3);
      expect(
        afterRead.strength * getDecayMultiplier(afterRead.last_reinforced),
      ).toBeCloseTo(0.265, 5);
      expect(resolveNetPreferences([afterRead])[0]?.strength).toBeCloseTo(
        0.265,
        5,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains positive AI score adjustment after eight boosts and three rejects, and preserves decayed strength on partial undo', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      updatePreferenceMemoryFromInteractions,
      reversePreferenceMemoryDeltasBatch,
      getPreferenceStateForArticle,
      getDecayMultiplier,
    } = await import('./preferences');
    const db = getDb();
    db.prepare('DELETE FROM user_preference_memory').run();
    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-asymmetric', 'https://example.com/asym.xml', 'Asym', now, now);

    for (let i = 1; i <= 12; i++) {
      const id = `asym-ai-${i}`;
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, hidden, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 50, ?, ?, ?)',
      ).run(
        id,
        'feed-asymmetric',
        `https://example.com/${id}`,
        `Item ${i}`,
        'Summary',
        now,
        now,
        now,
      );
      db.prepare(
        "INSERT OR REPLACE INTO article_ai_metadata (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, likely_user_interest, signals, explanation, analysis_status, processed_at, created_at) VALUES (?, ?, 'Summary', ?, '[]', 'news', 0.7, 0.5, 0.6, 'high', '[]', '', 'ready', ?, ?)",
      ).run(`meta-${id}`, id, JSON.stringify(['AI']), now, now);
    }

    updatePreferenceMemoryFromInteractions([
      ...Array.from({ length: 8 }, (_, idx) => ({
        articleId: `asym-ai-${idx + 1}`,
        type: 'boost' as const,
      })),
      ...Array.from({ length: 3 }, (_, idx) => ({
        articleId: `asym-ai-${idx + 9}`,
        type: 'thumbs_down' as const,
      })),
    ]);

    const prefState = getPreferenceStateForArticle('asym-ai-12');
    expect(prefState.adjustment).toBeGreaterThan(0);
    expect(prefState.totalNegativeEvidence).toBe(0);

    // Also verify undoing two of three boosts after 45 days leaves one boost of decayed strength
    db.prepare('DELETE FROM user_preference_memory').run();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      const { deltasByItem } = updatePreferenceMemoryFromInteractions([
        { articleId: 'asym-ai-1', type: 'boost' },
        { articleId: 'asym-ai-2', type: 'boost' },
        { articleId: 'asym-ai-3', type: 'boost' },
      ]);

      vi.setSystemTime(now + 45 * dayMs);
      reversePreferenceMemoryDeltasBatch([
        { deltas: deltasByItem[0], timestamp: now },
        { deltas: deltasByItem[1], timestamp: now },
      ]);

      const remaining = db
        .prepare(
          "SELECT strength, raw_mass, evidence_count, last_reinforced FROM user_preference_memory WHERE label = 'topic:ai' AND polarity = 'positive'",
        )
        .get() as {
        strength: number;
        raw_mass: number;
        evidence_count: number;
        last_reinforced: number;
      };
      expect(remaining.evidence_count).toBe(1);
      expect(
        remaining.strength * getDecayMultiplier(remaining.last_reinforced),
      ).toBeCloseTo(0.45 * 1.5 * 0.5, 4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves bounded strength and unclamped raw_mass across batch interactions, batch reversals, and batch heuristic scoring', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      updatePreferenceMemoryFromInteractions,
      reversePreferenceMemoryDeltasBatch,
      updateHeuristicScores,
      getDecayMultiplier,
    } = await import('./preferences');
    const db = getDb();
    db.prepare('DELETE FROM user_preference_memory').run();
    const dayMs = 24 * 60 * 60 * 1000;
    const baseNow = Date.now();

    vi.useFakeTimers();
    try {
      vi.setSystemTime(baseNow);
      db.prepare(
        'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run(
        'feed-batch-pref',
        'https://example.com/batch.xml',
        'Batch',
        baseNow,
        baseNow,
      );

      for (let i = 1; i <= 14; i++) {
        const id = `batch-pref-${i}`;
        db.prepare(
          'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, hidden, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 50, ?, ?, ?)',
        ).run(
          id,
          'feed-batch-pref',
          `https://example.com/${id}`,
          `Batch Item ${i}`,
          'Summary',
          baseNow,
          baseNow,
          baseNow,
        );
        db.prepare(
          "INSERT OR REPLACE INTO article_ai_metadata (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, likely_user_interest, signals, explanation, analysis_status, processed_at, created_at) VALUES (?, ?, 'Summary', ?, '[]', 'news', 0.7, 0.5, 0.6, 'high', '[]', '', 'ready', ?, ?)",
        ).run(`meta-${id}`, id, JSON.stringify(['AI']), baseNow, baseNow);
      }

      const batchResult = updatePreferenceMemoryFromInteractions([
        ...Array.from({ length: 8 }, (_, idx) => ({
          articleId: `batch-pref-${idx + 1}`,
          type: 'boost' as const,
        })),
        ...Array.from({ length: 3 }, (_, idx) => ({
          articleId: `batch-pref-${idx + 9}`,
          type: 'thumbs_down' as const,
        })),
      ]);
      expect(batchResult.deltasByItem).toHaveLength(11);

      updateHeuristicScores(['batch-pref-12', 'batch-pref-13']);
      const scoredRows = db
        .prepare(
          'SELECT id, heuristic_score FROM articles WHERE id IN (?, ?) ORDER BY id',
        )
        .all('batch-pref-12', 'batch-pref-13') as Array<{
        id: string;
        heuristic_score: number;
      }>;
      expect(scoredRows[0]?.heuristic_score).toBeGreaterThan(50);
      expect(scoredRows[1]?.heuristic_score).toBeGreaterThan(50);

      // Verify 90-day decay + batch read stays bounded and batch partial undo preserves decayed strength
      db.prepare('DELETE FROM user_preference_memory').run();
      const threeBoosts = updatePreferenceMemoryFromInteractions([
        { articleId: 'batch-pref-1', type: 'boost' },
        { articleId: 'batch-pref-2', type: 'boost' },
        { articleId: 'batch-pref-3', type: 'boost' },
      ]);

      vi.setSystemTime(baseNow + 45 * dayMs);
      reversePreferenceMemoryDeltasBatch([
        { deltas: threeBoosts.deltasByItem[0], timestamp: baseNow },
        { deltas: threeBoosts.deltasByItem[1], timestamp: baseNow },
      ]);

      const afterUndo = db
        .prepare(
          "SELECT strength, raw_mass, evidence_count, last_reinforced FROM user_preference_memory WHERE label = 'topic:ai' AND polarity = 'positive'",
        )
        .get() as {
        strength: number;
        raw_mass: number;
        evidence_count: number;
        last_reinforced: number;
      };
      expect(afterUndo.evidence_count).toBe(1);
      expect(
        afterUndo.strength * getDecayMultiplier(afterUndo.last_reinforced),
      ).toBeCloseTo(0.45 * 1.5 * 0.5, 4);

      vi.setSystemTime(baseNow + 90 * dayMs);
      updatePreferenceMemoryFromInteractions([
        { articleId: 'batch-pref-14', type: 'read' },
      ]);
      const afterRead = db
        .prepare(
          "SELECT strength, raw_mass, evidence_count FROM user_preference_memory WHERE label = 'topic:ai' AND polarity = 'positive'",
        )
        .get() as {
        strength: number;
        raw_mass: number;
        evidence_count: number;
      };
      expect(afterRead.evidence_count).toBe(2);
      expect(afterRead.strength).toBeCloseTo(0.45 * 1.5 * 0.25 + 0.01 * 1.5, 4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('batches scoring and unread auto-hide exemptions in applyPreferenceModelToArticles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      applyPreferenceModelToArticles,
      updatePreferenceMemoryFromInteractions,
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
    updatePreferenceMemoryFromInteractions(
      Array.from({ length: 4 }, () => ({
        articleId: 'bp-train',
        type: 'thumbs_down' as const,
      })),
    );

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
       VALUES ('ash-bp-1', 'op-bp-1', 'idem-bp-1', 'bp-restored-history', 'restore', '{"hidden":true}', '{"hidden":false}', ?, NULL)`,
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
    expect(autoHideInteractions).toHaveLength(1);
    expect(autoHideInteractions[0].article_id).toBe('bp-unread');
    const parsedMeta = JSON.parse(autoHideInteractions[0].metadata) as {
      auto: boolean;
      reason: string;
      matchedFeatures: Array<{
        id: string;
        type: string;
        label: string;
        contribution: number;
      }>;
    };
    expect(parsedMeta.auto).toBe(true);
    expect(parsedMeta.reason).toBe('preference_model');
    expect(parsedMeta.matchedFeatures).toEqual([
      expect.objectContaining({
        id: expect.any(String),
        type: 'topic',
        label: 'topic:casino_promo',
        contribution: expect.any(Number),
      }),
      expect.objectContaining({
        id: expect.any(String),
        type: 'topic',
        label: 'topic:sweepstakes_spam',
        contribution: expect.any(Number),
      }),
      expect.objectContaining({
        id: expect.any(String),
        type: 'phrase',
        label: 'phrase:giveaway:sweepstakes',
        contribution: expect.any(Number),
      }),
    ]);
    for (const feature of parsedMeta.matchedFeatures) {
      expect(feature.id.length).toBeGreaterThan(0);
      expect(feature.contribution).toBeLessThan(0);
    }
  });

  it('ignores no-op unhide history rows when checking auto-hide exemptions', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('./article-state');
    const {
      applyPreferenceModelToArticles,
      isArticleExemptFromAutoHide,
      updatePreferenceMemoryFromInteractions,
    } = await import('./preferences');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-noop-unhide',
      'https://example.com/noop-unhide.xml',
      'No-Op Unhide Feed',
      now,
      now,
    );

    const insArt = db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, url, title, summary, categories, read, saved, hidden, thumbs_up, heuristic_score, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-noop-unhide', ?, ?, 'Sponsored sweepstakes giveaway', '["sweepstakes_spam","casino_promo"]', 0, 0, ?, 0, 50, ?, ?, ?)`,
    );

    insArt.run(
      'nu-train',
      'https://example.com/nu-train',
      'Sweepstakes Giveaway Promo',
      0,
      now,
      now,
      now,
    );
    updatePreferenceMemoryFromInteractions(
      Array.from({ length: 4 }, () => ({
        articleId: 'nu-train',
        type: 'thumbs_down' as const,
      })),
    );

    insArt.run(
      'nu-already-visible',
      'https://example.com/nu-already-visible',
      'Sweepstakes Giveaway Visible',
      0,
      now,
      now,
      now,
    );
    insArt.run(
      'nu-really-hidden',
      'https://example.com/nu-really-hidden',
      'Sweepstakes Giveaway Hidden',
      1,
      now,
      now,
      now,
    );

    const noopResult = applyArticleState({
      articleIds: ['nu-already-visible'],
      action: 'unhide',
      idempotencyKey: 'idem-nu-noop-1',
    });
    expect(noopResult.changes).toHaveLength(1);
    expect(noopResult.changes[0].changed).toBe(false);

    // Idempotency replay row is preserved with identical before_state and after_state
    const noopHistory = db
      .prepare(
        `SELECT before_state, after_state
         FROM article_state_history
         WHERE article_id = ? AND action = 'unhide' AND undone_at IS NULL`,
      )
      .get('nu-already-visible') as
      { before_state: string; after_state: string } | undefined;
    expect(noopHistory).toBeDefined();
    expect(noopHistory!.before_state).toBe(noopHistory!.after_state);

    // No-op unhide does not exempt the article from future auto-hides
    expect(isArticleExemptFromAutoHide('nu-already-visible', db)).toBe(false);

    // Real unhide on a hidden article still exempts it
    const realResult = applyArticleState({
      articleIds: ['nu-really-hidden'],
      action: 'unhide',
      idempotencyKey: 'idem-nu-real-1',
    });
    expect(realResult.changes).toHaveLength(1);
    expect(realResult.changes[0].changed).toBe(true);
    expect(isArticleExemptFromAutoHide('nu-really-hidden', db)).toBe(true);

    // Batched preference evaluation also respects the no-op vs real unhide distinction
    const hiddenIds = applyPreferenceModelToArticles(
      ['nu-already-visible', 'nu-really-hidden'],
      { db, now },
    );
    expect([...hiddenIds]).toEqual(['nu-already-visible']);
  });

  it('keeps weak negative matches in ranking without borrowing evidence from another feature to hide', async () => {
    const {
      applyPreferenceModelToArticle,
      applyPreferenceModelToArticles,
      getPreferenceStateForArticle,
      reconcileAutoHiddenArticlesWithDetails,
      updatePreferenceMemoryFromInteractions,
    } = await import('./preferences');
    testDb.reset();
    const db = testDb.db;
    const feedId = insertTestFeed(db, {});
    const science = '["Science"]';
    const add = (title: string, categories = '[]') =>
      insertTestArticle(db, { feedId, title, categories, jevScore: 0.5 });
    const target = add('The death of Moore’s Law', science);
    const targetState = db.prepare(
      'SELECT hidden, heuristic_score, combined_score FROM articles WHERE id = ?',
    );

    // Three weak category matches, but both strong obituary features
    // come from just one rejection.
    updatePreferenceMemoryFromInteractions([
      ...['Solar forecasts', 'Gemstone origins', 'Ancient shipping'].map(
        (title) => ({
          articleId: add(title, science),
          type: 'hide' as const,
        }),
      ),
      { articleId: add('Obituary: Researcher'), type: 'thumbs_down' },
    ]);
    const state = getPreferenceStateForArticle(target);
    expect(state.totalNegativeEvidence).toBeCloseTo(3);
    expect(state.adjustment).toBe(-24);
    const visible = { hidden: 0, heuristic_score: 26, combined_score: 45 };
    applyPreferenceModelToArticle(target);
    expect(targetState.get(target)).toEqual(visible);
    expect(applyPreferenceModelToArticles([target])).toEqual(new Set());
    expect(targetState.get(target)).toEqual(visible);

    // The third rejection makes the obituary matches independently eligible.
    updatePreferenceMemoryFromInteractions([
      { articleId: add('Obituary: Author'), type: 'thumbs_down' },
      { articleId: add('Obituary: Teacher'), type: 'thumbs_down' },
    ]);
    expect(applyPreferenceModelToArticles([target])).toEqual(new Set([target]));

    // Opposing evidence reduces support back below the threshold while
    // the category still has three matches and the ranking remains low.
    updatePreferenceMemoryFromInteractions([
      { articleId: add('Obituary: Architect'), type: 'open' },
    ]);
    expect(reconcileAutoHiddenArticlesWithDetails().unhiddenArticleIds).toEqual(
      [target],
    );
    expect(targetState.get(target)).toEqual({
      hidden: 0,
      heuristic_score: 25,
      combined_score: 45,
    });
  });

  it('keeps a video dislike from penalizing unrelated articles that mention watching', async () => {
    const {
      getPreferenceStateForArticle,
      updatePreferenceMemoryFromInteractions,
    } = await import('./preferences');
    testDb.reset();
    const db = testDb.db;
    const feedId = insertTestFeed(db);
    const article = (title: string, content = '') =>
      insertTestArticle(db, { feedId, title, content });
    const film = article('Video: Forest trails');
    const weather = article(
      'Tornado hazards',
      'Watch the weather before setting out.',
    );
    const rally = article('Watch: Festival highlights');
    updatePreferenceMemoryFromInteractions([
      { articleId: film, type: 'thumbs_down' },
    ]);

    expect(getPreferenceStateForArticle(weather).adjustment).toBe(0);
    expect(getPreferenceStateForArticle(rally).adjustment).toBeLessThan(0);
  });

  it('counts even a single positive match against supported negative features when deciding to hide', async () => {
    const {
      applyPreferenceModelToArticles,
      updatePreferenceMemoryFromInteractions,
    } = await import('./preferences');
    testDb.reset();
    const db = testDb.db;
    const feedId = insertTestFeed(db, {});
    const add = (title: string, categories: string) =>
      insertTestArticle(db, { feedId, title, categories });
    const topics = '["Cars","Ships"]';
    updatePreferenceMemoryFromInteractions([
      ...['Ferries', 'Tunnels', 'Bridges', 'Harbors'].map((title) => ({
        articleId: add(title, topics),
        type: 'thumbs_down' as const,
      })),
      { articleId: add('Railways', '["Trains"]'), type: 'save' },
      { articleId: add('Obituary: Artist', '[]'), type: 'thumbs_down' },
    ]);
    const control = add('Travel', topics);
    const offset = add('In memoriam', '["Cars","Ships","Trains"]');
    expect(applyPreferenceModelToArticles([control, offset])).toEqual(
      new Set([control]),
    );
    expect(
      db
        .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
        .get(offset),
    ).toEqual({ hidden: 0, heuristic_score: 25 });
  });
});
