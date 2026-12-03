import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createTestDb,
  removeDbFiles,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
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
      '{"preference_deltas":[{"id":"pref-2","delta":0.9}]}',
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
    expect(Number.isFinite(article.heuristic_score)).toBe(true);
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

    const executedSqls: string[] = [];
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
              executedSqls.push(sql);
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    applySettingsMutation('delete_pref_del-p1', 'true');
    expect(
      executedSqls.some((sql) =>
        sql.includes('WITH recovered(id, heuristic_score, combined_score)'),
      ),
    ).toBe(false);
    expect(
      db
        .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
        .get('auto-hide-1'),
    ).toEqual({ hidden: 0, heuristic_score: 50 });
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
    executedSqls.length = 0;
    applySettingsMutation('reset_training', 'true');
    prepareSpy.mockRestore();
    expect(
      executedSqls.some((sql) =>
        sql.includes('WITH recovered(id, heuristic_score, combined_score)'),
      ),
    ).toBe(false);
    expect(
      db
        .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
        .get('auto-hide-1'),
    ).toEqual({ hidden: 0, heuristic_score: 50 });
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

  it('preserves hide_on_open recovery classification, digest exclusions, saved/read timestamps, and credentials across reset_training', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { listRecoveryArticles } =
      await import('#lib/server/article-state.ts');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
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

      expect(applySettingsMutation('reset_training', 'true').success).toBe(
        true,
      );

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

  it('exposes and restores user-archived preferences in /settings/memory while blocking Migration 3 malformed rows', async () => {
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
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-neg-author',
      'negative_filter:obituary',
      'negative_filter',
      'negative',
      1.0,
      4,
      now,
      'Avoided obituary filter',
      now,
    );
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-pos-topic',
      'topic:distributed_systems',
      'topic',
      'positive',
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

    applySettingsMutation('delete_pref_pref-neg-author', 'true');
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
    expect(activeIds).toEqual(['pref-neg-author', 'pref-pos-topic']);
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

  it('shows at most one net card per feature and archives and deletes both polarities on delete_pref_*', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { load } = await import('../../settings/memory/+page.server');
    const db = getDb();
    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare('DELETE FROM user_preference_memory_archive').run();
    const now = Date.now();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);

      db.prepare(
        'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'net-ai-pos',
        'topic:ai',
        'topic',
        'positive',
        1.0,
        5.4,
        8,
        now,
        'Positive AI history',
        now,
      );
      db.prepare(
        'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'net-ai-neg',
        'topic:ai',
        'topic',
        'negative',
        1.0,
        1.35,
        3,
        now,
        'Negative AI history',
        now,
      );

      db.prepare(
        'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'tie-pos',
        'topic:crypto',
        'topic',
        'positive',
        0.9,
        0.9,
        2,
        now,
        '',
        now,
      );
      db.prepare(
        'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'tie-neg',
        'topic:crypto',
        'topic',
        'negative',
        0.9,
        0.9,
        2,
        now,
        '',
        now,
      );

      const loaded = (await load({ locals: { sessionId: 's' } } as never)) as {
        preferences: Array<{
          id: string;
          label: string;
          polarity: string;
          strength: number;
          evidence_count: number;
          opposing_evidence_count: number;
        }>;
      };

      expect(loaded.preferences).toHaveLength(1);
      expect(loaded.preferences[0]).toMatchObject({
        id: 'net-ai-pos',
        label: 'topic:ai',
        polarity: 'positive',
        strength: 1,
        evidence_count: 8,
        opposing_evidence_count: 3,
      });

      const deleted = applySettingsMutation('delete_pref_net-ai-pos', 'true');
      expect(deleted.success).toBe(true);

      const remainingAi = db
        .prepare(
          "SELECT id FROM user_preference_memory WHERE label = 'topic:ai'",
        )
        .all();
      expect(remainingAi).toEqual([]);

      const archivedAi = db
        .prepare(
          "SELECT original_id, polarity, archive_reason FROM user_preference_memory_archive WHERE label = 'topic:ai' ORDER BY original_id",
        )
        .all();
      expect(archivedAi).toEqual([
        {
          original_id: 'net-ai-neg',
          polarity: 'negative',
          archive_reason: 'user_deleted',
        },
        {
          original_id: 'net-ai-pos',
          polarity: 'positive',
          archive_reason: 'user_deleted',
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('auto-hides newly qualifying unread siblings when deleting counterbalancing positive preferences and keeps hide_on_open and cleared items off /', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { clearFeedArticles } =
      await import('#lib/server/feed-management.ts');
    const { load: loadMainStream } = await import('../../+page.server');
    const db = getDb();
    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare('DELETE FROM user_interactions').run();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-counterbalance',
      'https://example.com/cb.xml',
      'Counterbalance Feed',
      'main-cb-cat',
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-to-clear',
      'https://example.com/clear-cb.xml',
      'Clearable Feed',
      'main-cb-cat',
      now,
      now,
    );

    const seedItem = (
      id: string,
      feedId: string,
      opts: { read?: number; saved?: number; hidden?: number } = {},
    ) => {
      db.prepare(
        `INSERT OR REPLACE INTO articles
           (id, feed_id, url, title, summary, categories, read, saved, hidden, heuristic_score, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'Obituary notice.', '["Obituaries"]', ?, ?, ?, 50, ?, ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        `Obituary: Story ${id}`,
        opts.read ?? 0,
        opts.saved ?? 0,
        opts.hidden ?? 0,
        now - 100,
        now,
        now,
      );
    };

    seedItem('cb-unread-sibling', 'feed-counterbalance');
    seedItem('cb-read-sibling', 'feed-counterbalance', { read: 1 });
    seedItem('cb-saved-sibling', 'feed-counterbalance', { saved: 1 });

    seedItem('cb-restored-opened', 'feed-counterbalance', { hidden: 1 });
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'pm-cb-open',
      'cb-restored-opened',
      'hide',
      now - 500,
      '{"auto":true,"reason":"preference_model"}',
    );
    applyArticleState({
      articleIds: ['cb-restored-opened'],
      action: 'restore',
    });
    recordInteraction('cb-restored-opened', 'open');

    seedItem('cb-restored-cleared', 'feed-to-clear', { hidden: 1 });
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'pm-cb-clear',
      'cb-restored-cleared',
      'hide',
      now - 500,
      '{"auto":true,"reason":"preference_model"}',
    );
    applyArticleState({
      articleIds: ['cb-restored-cleared'],
      action: 'restore',
    });
    clearFeedArticles('feed-to-clear');

    seedItem('cb-legacy-open', 'feed-counterbalance', { read: 1, hidden: 1 });
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'legacy-pm-open',
      'cb-legacy-open',
      'hide',
      now - 400,
      '{"auto":true,"reason":"preference_model"}',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'legacy-hoo-open',
      'cb-legacy-open',
      'hide',
      now - 300,
      '{"auto":true,"reason":"hide_on_open"}',
    );

    seedItem('cb-legacy-cleared', 'feed-to-clear', { read: 1, hidden: 1 });
    db.prepare('UPDATE articles SET cleared_at = ? WHERE id = ?').run(
      now - 200,
      'cb-legacy-cleared',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'legacy-pm-clear',
      'cb-legacy-cleared',
      'hide',
      now - 400,
      '{"auto":true,"reason":"preference_model"}',
    );

    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'cb-neg-topic',
      'topic:obituaries',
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
      'cb-neg-filter',
      'negative_filter:obituary',
      'negative_filter',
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
      'cb-pos-ctype',
      'content_type:obituary',
      'content_type',
      'positive',
      1.0,
      4,
      now,
      '',
      now,
    );

    applySettingsMutation('delete_pref_cb-pos-ctype', 'true');

    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('cb-unread-sibling'),
    ).toEqual({ hidden: 1 });
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('cb-unread-sibling'),
    ).toBeUndefined();
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('cb-read-sibling'),
    ).toEqual({ hidden: 0 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('cb-saved-sibling'),
    ).toEqual({ hidden: 0 });

    const streamAfterDeletePos = (await loadMainStream({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/?category=main-cb-cat'),
    } as never)) as { articles: Array<{ id: string }> };
    expect(streamAfterDeletePos.articles.map((a) => a.id).sort()).toEqual([
      'cb-read-sibling',
      'cb-saved-sibling',
    ]);

    applySettingsMutation('delete_pref_cb-neg-topic', 'true');
    applySettingsMutation('delete_pref_cb-neg-filter', 'true');

    const streamAfterDeleteNeg = (await loadMainStream({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/?category=main-cb-cat'),
    } as never)) as { articles: Array<{ id: string }> };
    expect(streamAfterDeleteNeg.articles.map((a) => a.id).sort()).toEqual([
      'cb-read-sibling',
      'cb-saved-sibling',
      'cb-unread-sibling',
    ]);

    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'reset-pm-open',
      'cb-legacy-open',
      'hide',
      now - 350,
      '{"auto":true,"reason":"preference_model"}',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'reset-pm-clear',
      'cb-legacy-cleared',
      'hide',
      now - 350,
      '{"auto":true,"reason":"preference_model"}',
    );

    applySettingsMutation('reset_training', 'true');

    const streamAfterReset = (await loadMainStream({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/?category=main-cb-cat'),
    } as never)) as { articles: Array<{ id: string }> };
    expect(streamAfterReset.articles.map((a) => a.id).sort()).toEqual([
      'cb-read-sibling',
      'cb-saved-sibling',
      'cb-unread-sibling',
    ]);
  });

  it('skips DDL and PRAGMA table_info queries on repeated POST /api/settings calls while still initializing fresh connections once', async () => {
    const { closeDb, getDb } = await import('#lib/server/db/index.ts');
    const { initializeDatabase } = await import('#lib/server/db/migrate.ts');
    const db = getDb();

    const preparedSql: string[] = [];
    const pragmaCalls: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const origPragma = db.pragma.bind(db);
    const trackedPrepare = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      preparedSql.push(sql);
      return origPrepare(sql);
    }) as typeof db.prepare);
    const trackedPragma = vi.spyOn(db, 'pragma').mockImplementation(((
      source: string,
      options?: unknown,
    ) => {
      pragmaCalls.push(source);
      return origPragma(source, options as never);
    }) as typeof db.pragma);

    try {
      for (const pollMins of ['20', '30']) {
        const res = await POST({
          request: new Request('http://localhost/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              key: 'poll_interval_mins',
              value: pollMins,
            }),
          }),
          locals: { sessionId: 'test-session' },
        } as Parameters<typeof POST>[0]);
        expect(res.status).toBe(200);
      }
    } finally {
      trackedPrepare.mockRestore();
      trackedPragma.mockRestore();
    }

    expect(pragmaCalls).toHaveLength(0);
    expect(
      preparedSql.filter((sql) =>
        /\b(CREATE|ALTER|DROP|PRAGMA|schema_migrations)\b/i.test(sql),
      ),
    ).toHaveLength(0);

    const savedDbUrl = process.env.DATABASE_URL;
    const freshDbPath = join(testDb.dir, 'fresh-uninitialized.db');
    closeDb();
    process.env.DATABASE_URL = freshDbPath;
    try {
      const firstRes = await POST({
        request: new Request('http://localhost/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: 'poll_interval_mins', value: '25' }),
        }),
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof POST>[0]);
      expect(firstRes.status).toBe(200);

      const freshDb = getDb();
      const secondSql: string[] = [];
      const freshOrigPrepare = freshDb.prepare.bind(freshDb);
      const freshSpy = vi.spyOn(freshDb, 'prepare').mockImplementation(((
        sql: string,
      ) => {
        secondSql.push(sql);
        return freshOrigPrepare(sql);
      }) as typeof freshDb.prepare);
      try {
        const secondRes = await POST({
          request: new Request('http://localhost/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: 'poll_interval_mins', value: '15' }),
          }),
          locals: { sessionId: 'test-session' },
        } as Parameters<typeof POST>[0]);
        expect(secondRes.status).toBe(200);
      } finally {
        freshSpy.mockRestore();
      }
      expect(
        secondSql.filter((sql) =>
          /\b(CREATE|ALTER|DROP|PRAGMA|schema_migrations)\b/i.test(sql),
        ),
      ).toHaveLength(0);
    } finally {
      closeDb();
      process.env.DATABASE_URL = savedDbUrl;
      initializeDatabase();
      removeDbFiles(freshDbPath);
    }
  });

  it('scopes provider switches to at most 300 active enabled articles, updates all fallback scores in one pass, and wakes poller for backfill', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { calculateCombinedScore } = await import('#lib/server/scoring.ts');
    const poller = await import('#lib/server/poller.ts');
    const scoring = await import('#lib/server/scoring.ts');
    const { enqueueJevBackfill } =
      await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    db.exec(`
      DELETE FROM ranking_refresh_queue;
      DELETE FROM article_ai_metadata;
      DELETE FROM user_interactions;
      DELETE FROM jobs;
      DELETE FROM articles;
      DELETE FROM feeds;
      DELETE FROM user_preference_memory;
    `);

    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ranking_provider', 'jev', ?)
       ON CONFLICT(key) DO UPDATE SET value = 'jev', updated_at = excluded.updated_at`,
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'active-switch-feed',
      'https://example.com/active-switch.xml',
      'Active Switch',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run(
      'paused-switch-feed',
      'https://example.com/paused-switch.xml',
      'Paused Switch',
      now,
      now,
    );

    const insertArt = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, hidden, thumbs_down, rejected, cleared_at,
          jev_score, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertMeta = db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, ai_relevance_score, quality_score, novelty_score, analysis_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    db.transaction(() => {
      for (let i = 0; i < 330; i++) {
        const id = `recent-active-${String(i).padStart(3, '0')}`;
        insertArt.run(
          id,
          'active-switch-feed',
          `https://example.com/${id}`,
          `Story ${i}`,
          0,
          0,
          0,
          null,
          0.85,
          60,
          82,
          now - i * 1000,
          now,
          now,
        );
      }
      insertArt.run(
        'recent-hidden',
        'active-switch-feed',
        'https://example.com/recent-hidden',
        'Hidden',
        1,
        0,
        0,
        null,
        0.9,
        50,
        78,
        now,
        now,
        now,
      );
      insertArt.run(
        'recent-paused',
        'paused-switch-feed',
        'https://example.com/recent-paused',
        'Paused',
        0,
        0,
        0,
        null,
        0.9,
        50,
        78,
        now,
        now,
        now,
      );
      insertArt.run(
        'recent-cleared',
        'active-switch-feed',
        'https://example.com/recent-cleared',
        'Cleared',
        0,
        0,
        0,
        now,
        0.9,
        50,
        78,
        now,
        now,
        now,
      );
      insertArt.run(
        'archive-ready',
        'active-switch-feed',
        'https://example.com/archive-ready',
        'Archive Ready',
        0,
        0,
        0,
        null,
        0.92,
        70,
        88,
        now - 75 * dayMs,
        now,
        now,
      );
      insertMeta.run(
        'meta-archive-ready',
        'archive-ready',
        0.8,
        0.6,
        0.4,
        'ready',
        now,
      );
      insertArt.run(
        'archive-clamped',
        'active-switch-feed',
        'https://example.com/archive-clamped',
        'Archive Clamped',
        0,
        0,
        0,
        null,
        0.92,
        125,
        99,
        now - 80 * dayMs,
        now,
        now,
      );
      insertMeta.run(
        'meta-archive-clamped',
        'archive-clamped',
        1.4,
        1.0,
        1.0,
        'ready',
        now,
      );
      insertArt.run(
        'archive-pending',
        'active-switch-feed',
        'https://example.com/archive-pending',
        'Archive Pending',
        0,
        0,
        0,
        null,
        0.92,
        65,
        80,
        now - 85 * dayMs,
        now,
        now,
      );
      insertMeta.run(
        'meta-archive-pending',
        'archive-pending',
        0.9,
        0.9,
        0.9,
        'pending',
        now,
      );
    })();

    db.exec(`
      CREATE TEMP TABLE _article_write_counter (writes INTEGER NOT NULL);
      INSERT INTO _article_write_counter VALUES (0);
      CREATE TEMP TRIGGER _count_article_writes AFTER UPDATE ON main.articles
      BEGIN
        UPDATE _article_write_counter SET writes = writes + 1;
      END;
    `);

    const totalArticles = (
      db.prepare('SELECT COUNT(*) AS count FROM articles').get() as {
        count: number;
      }
    ).count;
    const wakeSpy = vi.spyOn(poller, 'wakePoller');
    const perRowSpy = vi.spyOn(scoring, 'refreshCombinedScore');
    const preparedStatements: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      preparedStatements.push(sql);
      return origPrepare(sql);
    }) as typeof db.prepare);

    try {
      const result = applySettingsMutation('ranking_provider', 'subq');
      expect(result).toMatchObject({
        success: true,
        provider: 'subq',
        changed: true,
      });
    } finally {
      prepareSpy.mockRestore();
      db.exec(`
        DROP TRIGGER IF EXISTS temp._count_article_writes;
      `);
    }

    const rowWrites = (
      db.prepare('SELECT writes FROM _article_write_counter').get() as {
        writes: number;
      }
    ).writes;
    db.exec('DROP TABLE IF EXISTS temp._article_write_counter;');

    expect(perRowSpy).not.toHaveBeenCalled();
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    expect(rowWrites).toBe(totalArticles);
    expect(preparedStatements.length).toBeLessThan(15);

    const queuedIds = db
      .prepare(
        'SELECT article_id FROM ranking_refresh_queue ORDER BY article_id ASC',
      )
      .pluck()
      .all() as string[];
    expect(queuedIds).toHaveLength(300);
    expect(queuedIds).toContain('recent-active-000');
    expect(queuedIds).toContain('recent-active-299');
    expect(queuedIds).not.toContain('recent-active-300');
    expect(queuedIds).not.toContain('recent-hidden');
    expect(queuedIds).not.toContain('recent-paused');
    expect(queuedIds).not.toContain('recent-cleared');
    expect(queuedIds).not.toContain('archive-ready');

    const expectedArchiveReady = calculateCombinedScore({
      heuristic: 70,
      aiComposite: 0.8 * 0.7 + 0.6 * 0.2 + 0.4 * 0.1,
      jevScore: null,
      hasAiAnalysis: true,
    });
    expect(
      db
        .prepare('SELECT jev_score, combined_score FROM articles WHERE id = ?')
        .get('archive-ready'),
    ).toEqual({
      jev_score: null,
      combined_score: expectedArchiveReady,
    });
    expect(
      db
        .prepare('SELECT jev_score, combined_score FROM articles WHERE id = ?')
        .get('archive-clamped'),
    ).toEqual({
      jev_score: null,
      combined_score: 100,
    });
    expect(
      db
        .prepare('SELECT jev_score, combined_score FROM articles WHERE id = ?')
        .get('archive-pending'),
    ).toEqual({
      jev_score: null,
      combined_score: null,
    });

    const savedSubqKey = process.env.SUBQ_API_KEY;
    process.env.SUBQ_API_KEY = 'test-subq-key';
    try {
      const backfilled = enqueueJevBackfill({ now, limit: 10 });
      expect(backfilled).toBe(4);
      const backfillPayloads = (
        db
          .prepare("SELECT payload FROM jobs WHERE type = 'jev_process'")
          .pluck()
          .all() as string[]
      ).map((raw) => (JSON.parse(raw) as { articleId: string }).articleId);
      expect(backfillPayloads).toContain('recent-active-300');
      expect(backfillPayloads).not.toContain('recent-active-000');
    } finally {
      if (savedSubqKey === undefined) delete process.env.SUBQ_API_KEY;
      else process.env.SUBQ_API_KEY = savedSubqKey;
    }

    wakeSpy.mockRestore();
    perRowSpy.mockRestore();
  });

  it('rewrites articles once per row on delete_pref_* and reset_training, preserving manual-hide penalty when markers remain and skipping user_interactions when empty', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { calculateHeuristicScore } =
      await import('#lib/server/preferences.ts');
    const { calculateCombinedScore } = await import('#lib/server/scoring.ts');
    const db = getDb();
    db.exec(`
      DELETE FROM ranking_refresh_queue;
      DELETE FROM article_ai_metadata;
      DELETE FROM user_interactions;
      DELETE FROM jobs;
      DELETE FROM articles;
      DELETE FROM feeds;
      DELETE FROM user_preference_memory;
    `);

    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'single-pass-feed',
      'https://example.com/single-pass.xml',
      'Single Pass',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, categories, read, saved, hidden, thumbs_up, thumbs_down,
          jev_score, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES
         ('sp-recent', 'single-pass-feed', 'https://example.com/sp-recent', 'Rust compiler progress', '["Rust"]', 0, 0, 0, 0, 0, 0.9, 50, 80, ?, ?, ?),
         ('sp-old-saved', 'single-pass-feed', 'https://example.com/sp-old-saved', 'Rust async guide', '["Rust"]', 1, 1, 0, 0, 0, 0.85, 50, 80, ?, ?, ?),
         ('sp-archive-hidden', 'single-pass-feed', 'https://example.com/sp-archive-hidden', 'Rust old hidden', '["Rust"]', 0, 0, 1, 0, 0, 0.7, 50, 70, ?, ?, ?)`,
    ).run(
      now,
      now,
      now,
      now - 90 * dayMs,
      now,
      now,
      now - 90 * dayMs,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, ai_relevance_score, quality_score, novelty_score, analysis_status, created_at)
       VALUES
         ('meta-sp-recent', 'sp-recent', 0.8, 0.7, 0.6, 'ready', ?),
         ('meta-sp-saved', 'sp-old-saved', 0.9, 0.8, 0.5, 'ready', ?)`,
    ).run(now, now);
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('ui-sp-hide', 'sp-archive-hidden', 'hide', now, '{}');
    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at)
       VALUES
         ('pref-keep-rust', 'topic:rust', 'topic', 'positive', 0.9, 4, ?, '', ?),
         ('pref-drop-noise', 'topic:noise', 'topic', 'negative', 0.6, 2, ?, '', ?)`,
    ).run(now, now, now, now);

    db.exec(`
      CREATE TEMP TABLE _sp_writes (writes INTEGER NOT NULL);
      INSERT INTO _sp_writes VALUES (0);
      CREATE TEMP TRIGGER _count_sp_writes AFTER UPDATE ON main.articles
      BEGIN
        UPDATE _sp_writes SET writes = writes + 1;
      END;
    `);

    try {
      applySettingsMutation('delete_pref_pref-drop-noise', 'true');
      const deleteWrites = (
        db.prepare('SELECT writes FROM _sp_writes').get() as { writes: number }
      ).writes;
      expect(deleteWrites).toBe(3);

      const expectedRecentHeuristic = calculateHeuristicScore('sp-recent');
      const expectedSavedHeuristic = calculateHeuristicScore('sp-old-saved');
      expect(expectedRecentHeuristic).toBeGreaterThan(50);
      expect(expectedSavedHeuristic).toBeGreaterThan(62);

      expect(
        db
          .prepare(
            'SELECT heuristic_score, combined_score FROM articles WHERE id = ?',
          )
          .get('sp-recent'),
      ).toEqual({
        heuristic_score: expectedRecentHeuristic,
        combined_score: calculateCombinedScore({
          heuristic: expectedRecentHeuristic,
          aiComposite: 0.8 * 0.7 + 0.7 * 0.2 + 0.6 * 0.1,
          jevScore: null,
          hasAiAnalysis: true,
        }),
      });
      expect(
        db
          .prepare(
            'SELECT heuristic_score, combined_score FROM articles WHERE id = ?',
          )
          .get('sp-old-saved'),
      ).toEqual({
        heuristic_score: expectedSavedHeuristic,
        combined_score: calculateCombinedScore({
          heuristic: expectedSavedHeuristic,
          aiComposite: 0.9 * 0.7 + 0.8 * 0.2 + 0.5 * 0.1,
          jevScore: null,
          hasAiAnalysis: true,
        }),
      });
      expect(
        db
          .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
          .get('sp-archive-hidden'),
      ).toEqual({ heuristic_score: 40 });

      // First reset_training preserves the manual hide marker (#224) and still updates all 3 articles in one pass
      db.prepare('UPDATE _sp_writes SET writes = 0').run();
      applySettingsMutation('reset_training', 'true');
      expect(
        (
          db.prepare('SELECT writes FROM _sp_writes').get() as {
            writes: number;
          }
        ).writes,
      ).toBe(3);
      expect(
        db
          .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
          .get('sp-archive-hidden'),
      ).toEqual({ heuristic_score: 40 });

      // When no manual-hide markers remain, reset_training skips user_interactions lookups after clearing
      db.prepare('DELETE FROM user_interactions').run();
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run('ui-sp-open', 'sp-recent', 'open', now, '{}');
      db.prepare('UPDATE _sp_writes SET writes = 0').run();

      const sqlAfterResetUpdate: string[] = [];
      let taggedSurviving = false;
      const origPrepare = db.prepare.bind(db);
      const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
        sql: string,
      ) => {
        if (taggedSurviving) {
          sqlAfterResetUpdate.push(sql);
        }
        if (/SELECT 1 FROM user_interactions LIMIT 1/i.test(sql)) {
          taggedSurviving = true;
        }
        return origPrepare(sql);
      }) as typeof db.prepare);

      try {
        applySettingsMutation('reset_training', 'true');
      } finally {
        prepareSpy.mockRestore();
      }

      expect(taggedSurviving).toBe(true);
      expect(
        sqlAfterResetUpdate.filter((sql) => /\buser_interactions\b/i.test(sql)),
      ).toHaveLength(0);
      expect(
        db
          .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
          .get('sp-archive-hidden'),
      ).toEqual({ heuristic_score: 50 });
    } finally {
      db.exec(`
        DROP TRIGGER IF EXISTS temp._count_sp_writes;
        DROP TABLE IF EXISTS temp._sp_writes;
      `);
    }
  });
});
