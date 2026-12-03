import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { POST } from './+server';

describe('settings API mutations', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-settings-api-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('deletes a specific preference via delete_pref_* key', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { getRankingFeedbackRevision } =
      await import('#lib/server/ranking-freshness.ts');
    const db = getDb();
    const now = Date.now();
    const revision = getRankingFeedbackRevision();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'delete-pref-feed',
      'https://example.com/delete-pref.xml',
      'Delete Preference',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, jev_score, heuristic_score, combined_score,
          fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'delete-pref-article',
      'delete-pref-feed',
      'https://example.com/delete-pref-article',
      'Preference target',
      0.91,
      78,
      88,
      now,
      now,
      now,
    );

    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-1',
      'topic:obituary',
      'topic',
      'negative',
      0.7,
      2,
      now,
      '',
      now,
    );

    const result = applySettingsMutation('delete_pref_pref-1', 'true');
    const row = db
      .prepare('SELECT id FROM user_preference_memory WHERE id = ?')
      .get('pref-1');

    expect(result.success).toBe(true);
    expect(row).toBeUndefined();
    expect(getRankingFeedbackRevision()).toBe(revision + 1);
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('delete-pref-article'),
    ).toEqual({ jev_score: null });
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('delete-pref-article'),
    ).toEqual({ article_id: 'delete-pref-article' });
  });

  it('selects a ranking provider through the settings API without returning key material', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ranking-feed',
      'https://example.com/ranking.xml',
      'Ranking',
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, jev_score, heuristic_score, combined_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'ranking-article',
      'ranking-feed',
      'https://example.com/ranking-article',
      'Article',
      0.91,
      50,
      77,
      now,
      now,
      now,
    );

    const response = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'ranking_provider', value: 'subq' }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({
      success: true,
      provider: 'subq',
      changed: true,
    });
    expect(Object.keys(payload).sort()).toEqual(
      ['changed', 'configured', 'message', 'provider', 'success'].sort(),
    );
    expect(
      db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'ranking_provider'",
        )
        .get(),
    ).toEqual({ value: 'subq' });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('ranking-article'),
    ).toEqual({ jev_score: null });
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('ranking-article'),
    ).toEqual({ article_id: 'ranking-article' });
  });

  it('resets learned ranking inputs while preserving article state and metadata', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-1', 'https://example.com/rss', 'Example', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, hidden, read, saved, saved_at, thumbs_up, thumbs_down, heuristic_score, combined_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'article-1',
      'feed-1',
      'https://example.com/a1',
      'A1',
      1,
      1,
      1,
      now,
      1,
      0,
      92,
      88,
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'i-1',
      'article-1',
      'hide',
      now,
      '{"preference_deltas":[{"preferenceId":"pref-2","type":"topic","label":"topic:obituary","polarity":"negative","delta":0.9}]}',
    );
    db.prepare(
      'INSERT OR REPLACE INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('i-open', 'article-1', 'open', now + 1, '{}');
    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-2',
      'topic:obituary',
      'topic',
      'negative',
      0.9,
      5,
      now,
      '',
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO article_ai_metadata (id, article_id, summary, topics, entities, content_type, ai_relevance_score, explanation, analysis_status, processed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'meta-1',
      'article-1',
      '',
      '[]',
      '[]',
      'news',
      0.1,
      '',
      'ready',
      now,
      now,
    );

    const result = applySettingsMutation('reset_training', 'true');
    const learningInteractions = db
      .prepare(
        `SELECT COUNT(*) as c FROM user_interactions
         WHERE COALESCE(json_extract(metadata, '$.training_reset_at'), 0) = 0`,
      )
      .get() as { c: number };
    const preservedMarker = db
      .prepare('SELECT id, interaction_type, metadata FROM user_interactions')
      .all() as Array<{
      id: string;
      interaction_type: string;
      metadata: string;
    }>;
    const prefs = db
      .prepare('SELECT COUNT(*) as c FROM user_preference_memory')
      .get() as { c: number };
    const aiMeta = db
      .prepare('SELECT COUNT(*) as c FROM article_ai_metadata')
      .get() as { c: number };
    const article = db
      .prepare(
        'SELECT hidden, read, saved, saved_at, thumbs_up, thumbs_down, rejected, jev_score, heuristic_score, combined_score FROM articles WHERE id = ?',
      )
      .get('article-1') as Record<string, number>;

    expect(result.success).toBe(true);
    expect(learningInteractions.c).toBe(0);
    expect(preservedMarker).toHaveLength(1);
    expect(preservedMarker[0]).toMatchObject({
      id: 'i-1',
      interaction_type: 'hide',
    });
    const markerMeta = JSON.parse(preservedMarker[0].metadata) as Record<
      string,
      unknown
    >;
    expect(markerMeta.training_reset_at).toEqual(expect.any(Number));
    expect(markerMeta.preference_deltas).toBeUndefined();
    expect(prefs.c).toBe(0);
    expect(aiMeta.c).toBe(1);
    expect(article.hidden).toBe(1);
    expect(article.read).toBe(1);
    expect(article.saved).toBe(1);
    expect(article.saved_at).toBe(now);
    expect(article.thumbs_up).toBe(1);
    expect(article.thumbs_down).toBe(0);
    expect(article.rejected).toBe(0);
    expect(article.jev_score).toBeNull();
    // Preserved visibility-only hide marker carries zero -10 heuristic penalty:
    // 50 + 2 (read) + 10 (saved) + 25 (thumbs_up) = 87.
    expect(article.heuristic_score).toBe(87);
    expect(Number.isFinite(article.combined_score)).toBe(true);
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('article-1'),
    ).toBeUndefined();
  });

  it('rolls back the entire training reset when an article update fails', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'reset-rollback-feed',
      'https://example.com/reset.xml',
      'Reset',
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, hidden, read, saved, thumbs_down, heuristic_score, combined_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1, 1, 1, 90, 80, ?, ?, ?)',
    ).run(
      'reset-rollback-article',
      'reset-rollback-feed',
      'https://example.com/reset-article',
      'Reset article',
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'reset-rollback-interaction',
      'reset-rollback-article',
      'hide',
      now,
      '{}',
    );
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'reset-rollback-pref',
      'topic:rollback',
      'topic',
      'negative',
      0.9,
      1,
      now,
      '',
      now,
    );
    db.prepare(
      "CREATE TRIGGER fail_training_reset BEFORE UPDATE OF jev_score ON articles BEGIN SELECT RAISE(ABORT, 'simulated reset failure'); END",
    ).run();

    try {
      expect(() => applySettingsMutation('reset_training', 'true')).toThrow(
        'simulated reset failure',
      );
    } finally {
      db.prepare('DROP TRIGGER fail_training_reset').run();
    }

    expect(
      db
        .prepare('SELECT COUNT(*) AS count FROM user_interactions WHERE id = ?')
        .get('reset-rollback-interaction'),
    ).toEqual({ count: 1 });
    expect(
      db
        .prepare(
          'SELECT COUNT(*) AS count FROM user_preference_memory WHERE id = ?',
        )
        .get('reset-rollback-pref'),
    ).toEqual({ count: 1 });
    expect(
      db
        .prepare('SELECT hidden, read, saved FROM articles WHERE id = ?')
        .get('reset-rollback-article'),
    ).toEqual({ hidden: 1, read: 1, saved: 1 });
    expect(
      db
        .prepare(
          'SELECT COUNT(*) AS count FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('reset-rollback-article'),
    ).toEqual({ count: 0 });
  });

  it('unhides preference_model auto-hides on delete_pref_ and reset_training while preserving manual hides, and sorts memory by decayed strength', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { load } = await import('../../settings/memory/+page.server');
    const db = getDb();
    db.prepare('DELETE FROM user_preference_memory').run();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-pref-del', 'https://example.com/pdel.xml', 'PDel', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, categories, hidden, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'auto-hide-1',
      'feed-pref-del',
      'https://example.com/ah1',
      'Auto hide target',
      '["Obits"]',
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, categories, hidden, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'manual-hide-1',
      'feed-pref-del',
      'https://example.com/mh1',
      'Manual hide target',
      '["Obits"]',
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ah1-evt',
      'auto-hide-1',
      'hide',
      now,
      '{"auto":true,"reason":"preference_model"}',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('mh1-evt', 'manual-hide-1', 'hide', now, '{}');

    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('del-p1', 'topic:obits', 'topic', 'negative', 1.0, 4, now, '', now);
    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'stale-p2',
      'topic:stale_topic',
      'topic',
      'positive',
      1.0,
      5,
      now - 180 * 24 * 60 * 60 * 1000,
      '',
      now - 180 * 24 * 60 * 60 * 1000,
    );

    const loaded = (await load({ locals: { sessionId: 's' } } as never)) as {
      preferences: Array<{ id: string; strength: number }>;
    };
    expect(loaded.preferences[0]?.id).toBe('del-p1');
    expect(loaded.preferences[1]?.id).toBe('stale-p2');
    expect(loaded.preferences[1]!.strength).toBeLessThan(0.2);

    applySettingsMutation('delete_pref_del-p1', 'true');
    expect(
      db.prepare('SELECT hidden FROM articles WHERE id = ?').get('auto-hide-1'),
    ).toEqual({ hidden: 0 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('manual-hide-1'),
    ).toEqual({ hidden: 1 });

    // Re-arm auto-hide and test selective unhide on reset_training
    db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run(
      'auto-hide-1',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ah1-evt-2',
      'auto-hide-1',
      'hide',
      now + 1,
      '{"auto":true,"reason":"preference_model"}',
    );
    applySettingsMutation('reset_training', 'true');
    expect(
      db.prepare('SELECT hidden FROM articles WHERE id = ?').get('auto-hide-1'),
    ).toEqual({ hidden: 0 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('manual-hide-1'),
    ).toEqual({ hidden: 1 });
  });

  it('archives deleted preferences and formats raw preference labels and types into human-readable display values', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const {
      formatPreferenceLabel: sharedFormatPreferenceLabel,
      formatPreferenceType: sharedFormatPreferenceType,
    } = await import('#lib/utils/preference-format.ts');
    const {
      _formatPreferenceLabel: formatPreferenceLabel,
      _formatPreferenceType: formatPreferenceType,
      load,
    } = await import('../../settings/memory/+page.server');
    const db = getDb();
    const now = Date.now();

    expect(formatPreferenceLabel).toBe(sharedFormatPreferenceLabel);
    expect(formatPreferenceType).toBe(sharedFormatPreferenceType);

    expect(formatPreferenceLabel('phrase:apps:fast:web', 'phrase')).toBe(
      'Apps · Fast · Web',
    );
    expect(
      formatPreferenceLabel('phrase:open-source:api-design', 'phrase'),
    ).toBe('Open Source · API Design');
    expect(
      formatPreferenceLabel('phrase:c_plus_plus:c_sharp:f_sharp', 'phrase'),
    ).toBe('C++ · C# · F#');
    expect(formatPreferenceLabel('topic:c_plus_plus', 'topic')).toBe('C++');
    expect(formatPreferenceLabel('topic:c_sharp', 'topic')).toBe('C#');
    expect(formatPreferenceLabel('topic:f_sharp', 'f_sharp')).toBe('F#');
    expect(formatPreferenceLabel('entity:dotnet', 'entity')).toBe('.NET');
    expect(formatPreferenceLabel('entity:nodejs', 'entity')).toBe('Node.js');
    expect(formatPreferenceLabel('topic:llms_and_apis', 'topic')).toBe(
      'LLMs And APIs',
    );
    expect(formatPreferenceLabel('   ', 'topic')).toBe('Unnamed preference');
    expect(
      formatPreferenceLabel('negative_filter:obituary', 'negative_filter'),
    ).toBe('Obituary');
    expect(formatPreferenceLabel('signal:technical_depth', 'signal')).toBe(
      'Technical Depth',
    );
    expect(formatPreferenceType('signal', 'positive')).toBe('Quality Signal');
    expect(formatPreferenceType('negative_filter', 'positive')).toBe(
      'Content Filter (Allowed)',
    );
    expect(formatPreferenceType('negative_filter', 'negative')).toBe(
      'Content Filter',
    );
    expect(formatPreferenceType('phrase', 'negative')).toBe('Title Phrase');
    expect(formatPreferenceType('custom_type-name')).toBe('Custom Type Name');
    expect(formatPreferenceType('')).toBe('Preference');

    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'archive-test-pref',
      'topic:machine_learning',
      'topic',
      'positive',
      0.85,
      3,
      now,
      'Boosted from 3 saved articles',
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'phrase-hyphen-test-pref',
      'phrase:open-source:api-design',
      'phrase',
      'positive',
      0.65,
      2,
      now,
      'Boosted from saved titles',
      now,
    );

    const loaded = (await load({ locals: { sessionId: 's' } } as never)) as {
      preferences: Array<{
        id: string;
        displayLabel: string;
        displayType: string;
      }>;
    };
    const item = loaded.preferences.find((p) => p.id === 'archive-test-pref');
    expect(item?.displayLabel).toBe('Machine Learning');
    expect(item?.displayType).toBe('Topic');
    const phraseItem = loaded.preferences.find(
      (p) => p.id === 'phrase-hyphen-test-pref',
    );
    expect(phraseItem?.displayLabel).toBe('Open Source · API Design');
    expect(phraseItem?.displayType).toBe('Title Phrase');

    applySettingsMutation('delete_pref_archive-test-pref', 'true');
    const archived = db
      .prepare(
        'SELECT original_id, archive_reason FROM user_preference_memory_archive WHERE original_id = ?',
      )
      .get('archive-test-pref');
    expect(archived).toEqual({
      original_id: 'archive-test-pref',
      archive_reason: 'user_deleted',
    });
  });

  it('preserves visibility-only hide markers, recovery classification, digest exclusions, reader profile purity, and zero hide penalty across reset_training', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { listRecoveryArticles } =
      await import('#lib/server/article-state.ts');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const { calculateHeuristicScore } =
      await import('#lib/server/preferences.ts');
    const { getLatestRankingFeedbackTimestamp } =
      await import('#lib/server/ranking-freshness.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { decryptProviderCredentials } =
      await import('#lib/server/ai/credentials.ts');
    const db = getDb();
    const now = Date.now();
    const prevSecret = process.env.APP_SECRET;
    if (!prevSecret || prevSecret.length < 32) {
      process.env.APP_SECRET =
        'test-app-secret-which-is-at-least-32-characters';
    }

    try {
      db.prepare('DELETE FROM user_interactions').run();
      db.prepare('DELETE FROM articles').run();
      db.prepare('DELETE FROM feeds').run();

      const sealed = encrypt(
        JSON.stringify({ OPENAI_API_KEY: 'sk-reset-durability-key' }),
      );
      db.prepare(
        `INSERT OR REPLACE INTO provider_configs
           (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
         VALUES ('cfg-durability', 'openai', 'gpt-4o-mini', ?, ?, 1, ?, ?)`,
      ).run(sealed.encrypted, sealed.nonce, now, now);

      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'durability-feed',
        'https://example.com/durability.xml',
        'Durability Feed',
        now,
        now,
      );

      const insertArticle = db.prepare(
        `INSERT INTO articles
         (id, feed_id, url, title, hidden, hidden_at, read, read_at, saved, saved_at, published_at, fetched_at, created_at, updated_at)
       VALUES (?, 'durability-feed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertArticle.run(
        'hide-on-open-read',
        'https://example.com/hoo',
        'Hide on open read',
        1,
        now - 1000,
        1,
        now - 1000,
        0,
        null,
        now - 2000,
        now - 2000,
        now - 2000,
        now - 1000,
      );
      insertArticle.run(
        'manual-hidden-read',
        'https://example.com/manual',
        'Manually hidden read',
        1,
        now - 900,
        1,
        now - 950,
        0,
        null,
        now - 2000,
        now - 2000,
        now - 2000,
        now - 900,
      );
      insertArticle.run(
        'auto-hidden-unread',
        'https://example.com/auto',
        'Auto hidden unread',
        1,
        now - 850,
        0,
        null,
        0,
        null,
        now - 2000,
        now - 2000,
        now - 2000,
        now - 850,
      );
      insertArticle.run(
        'saved-read',
        'https://example.com/saved',
        'Saved read story',
        0,
        null,
        1,
        now - 800,
        1,
        now - 700,
        now - 2000,
        now - 2000,
        now - 2000,
        now - 700,
      );

      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run('hoo-open', 'hide-on-open-read', 'open', now - 1000, '{}');
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        'hoo-hide',
        'hide-on-open-read',
        'hide',
        now - 1000,
        '{"auto":true,"reason":"hide_on_open"}',
      );
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run('mh-open', 'manual-hidden-read', 'open', now - 950, '{}');
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run('mh-hide', 'manual-hidden-read', 'hide', now - 900, '{}');
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        'auto-hide',
        'auto-hidden-unread',
        'hide',
        now - 850,
        '{"auto":true,"reason":"preference_model"}',
      );

      expect(applySettingsMutation('reset_training', 'true').success).toBe(
        true,
      );

      // Preference-model auto-hide was unhidden while manual_hide and hide_on_open stay hidden
      expect(
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .pluck()
          .get('auto-hidden-unread'),
      ).toBe(0);

      // Visibility-only manual_hide marker applies zero -10 heuristic penalty (50 + 2 read = 52)
      expect(calculateHeuristicScore('manual-hidden-read')).toBe(52);
      expect(
        db
          .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
          .pluck()
          .get('manual-hidden-read'),
      ).toBe(52);

      // Visibility-only markers are ignored by getLatestRankingFeedbackTimestamp
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'ranking_feedback_revision'",
      ).run();
      db.prepare('DELETE FROM user_preference_memory_archive').run();
      expect(getLatestRankingFeedbackTimestamp(db)).toBeNull();

      const recovery = listRecoveryArticles({ reason: 'all' });
      expect(recovery.reasonCounts).toEqual({
        actionable: 1,
        all: 2,
        preference_model: 0,
        manual_hide: 1,
        rejected: 0,
        hide_on_open: 1,
      });

      const digest = await getWeeklyDigestArticles({ now: now + 1000 });
      const digestIds = digest.allArticles.map((a) => a.id);
      expect(digestIds).toContain('hide-on-open-read');
      expect(digestIds).toContain('saved-read');
      expect(digestIds).not.toContain('manual-hidden-read');

      const savedRow = db
        .prepare(
          'SELECT saved, saved_at, read, read_at FROM articles WHERE id = ?',
        )
        .get('saved-read');
      expect(savedRow).toEqual({
        saved: 1,
        saved_at: now - 700,
        read: 1,
        read_at: now - 800,
      });
      const providerRow = db
        .prepare(
          'SELECT api_key_encrypted, api_key_nonce FROM provider_configs WHERE id = ?',
        )
        .get('cfg-durability') as {
        api_key_encrypted: string;
        api_key_nonce: string;
      };
      expect(
        decryptProviderCredentials(
          providerRow.api_key_encrypted,
          providerRow.api_key_nonce,
        ),
      ).toEqual({ OPENAI_API_KEY: 'sk-reset-durability-key' });
    } finally {
      if (prevSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
    }
  });

  it('archives both polarities on delete_pref_ and restores user-archived preferences while blocking Migration 3 malformed rows', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { load } = await import('../../settings/memory/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare('DELETE FROM user_preference_memory_archive').run();
    db.prepare('DELETE FROM user_interactions').run();
    db.prepare('DELETE FROM articles').run();
    db.prepare('DELETE FROM feeds').run();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('restore-feed', 'https://example.com/r.xml', 'Restore', now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, author, hidden, heuristic_score, fetched_at, created_at, updated_at)
       VALUES ('restore-target', 'restore-feed', 'https://example.com/rt', 'Obituary: Notable Pioneer Dies at 92', 'Noisy Writer', 0, 50, ?, ?, ?)`,
    ).run(now, now, now);

    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-neg-author',
      'negative_filter:obituary',
      'negative_filter',
      'negative',
      1.0,
      1.3,
      4,
      now,
      'Avoided obituary filter',
      now,
    );
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-pos-author-pair',
      'negative_filter:obituary',
      'negative_filter',
      'positive',
      0.2,
      0.2,
      1,
      now,
      'Opposing evidence on same feature',
      now,
    );
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-pos-topic',
      'topic:distributed_systems',
      'topic',
      'positive',
      0.75,
      0.75,
      3,
      now,
      'Saved topic',
      now,
    );

    db.prepare(
      `INSERT INTO user_preference_memory_archive
         (original_id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at, archive_reason, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'legacy-mig3-phrase',
      'phrase:bad:legacy',
      'phrase',
      'positive',
      0.8,
      2,
      now,
      '',
      now,
      "type = 'phrase' OR label contains a malformed object/string value",
      now,
    );
    db.prepare(
      `INSERT INTO user_preference_memory_archive
         (original_id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at, archive_reason, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'legacy-malformed-label',
      'topic:[object Object]',
      'topic',
      'positive',
      0.8,
      2,
      now,
      '',
      now,
      'user_deleted',
      now,
    );

    // Deleting one polarity row archives BOTH polarities of (type, label)
    applySettingsMutation('delete_pref_pref-neg-author', 'true');
    expect(
      db
        .prepare(
          'SELECT COUNT(*) AS c FROM user_preference_memory WHERE type = ? AND label = ?',
        )
        .pluck()
        .get('negative_filter', 'negative_filter:obituary'),
    ).toBe(0);

    applySettingsMutation('reset_training', 'true');

    const loaded = (await load({ locals: { sessionId: 's' } } as never)) as {
      preferences: Array<{ id: string }>;
      archivedPreferences: Array<{
        id: string;
        archive_reason: string;
        displayLabel: string;
      }>;
    };
    expect(loaded.preferences).toHaveLength(0);
    expect(loaded.archivedPreferences.map((p) => p.id).sort()).toEqual([
      'pref-neg-author',
      'pref-pos-author-pair',
      'pref-pos-topic',
    ]);

    expect(
      applySettingsMutation('restore_pref_legacy-mig3-phrase', 'true').success,
    ).toBe(false);
    expect(
      applySettingsMutation('restore_pref_legacy-malformed-label', 'true')
        .success,
    ).toBe(false);

    expect(
      applySettingsMutation('restore_pref_pref-neg-author', 'true').success,
    ).toBe(true);
    const restoredTarget = db
      .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
      .get('restore-target') as { hidden: number; heuristic_score: number };
    expect(restoredTarget.hidden).toBe(1);
    expect(restoredTarget.heuristic_score).toBeLessThan(50);

    expect(
      applySettingsMutation('restore_archived_training', 'true').success,
    ).toBe(true);
    const activeIds = (
      db
        .prepare('SELECT id FROM user_preference_memory ORDER BY id ASC')
        .all() as Array<{ id: string }>
    ).map((r) => r.id);
    expect(activeIds).toEqual([
      'pref-neg-author',
      'pref-pos-author-pair',
      'pref-pos-topic',
    ]);
    const remainingArchived = (
      db
        .prepare(
          'SELECT original_id FROM user_preference_memory_archive ORDER BY original_id ASC',
        )
        .all() as Array<{ original_id: string }>
    ).map((r) => r.original_id);
    expect(remainingArchived).toEqual([
      'legacy-malformed-label',
      'legacy-mig3-phrase',
    ]);
  });
});
