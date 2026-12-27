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
    expect(preservedMarker).toHaveLength(2);
    const hideMarker = preservedMarker.find((row) => row.id === 'i-1');
    const openMarker = preservedMarker.find((row) => row.id === 'i-open');
    expect(hideMarker).toMatchObject({
      id: 'i-1',
      interaction_type: 'hide',
    });
    expect(openMarker).toMatchObject({
      id: 'i-open',
      interaction_type: 'open',
    });
    const markerMeta = JSON.parse(hideMarker!.metadata) as Record<
      string,
      unknown
    >;
    expect(markerMeta.training_reset_at).toEqual(expect.any(Number));
    expect(markerMeta.preference_deltas).toBeUndefined();
    expect(markerMeta.archived_preference_deltas).toEqual([
      { id: 'pref-2', delta: 0.9 },
    ]);
    const openMeta = JSON.parse(openMarker!.metadata) as Record<
      string,
      unknown
    >;
    expect(openMeta.training_reset_at).toEqual(expect.any(Number));
    expect(openMeta.preference_deltas).toBeUndefined();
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
    const { listRecoveryArticles } =
      await import('#lib/server/article-state.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { load } = await import('../../settings/memory/+page.server');
    const db = getDb();
    db.prepare('DELETE FROM user_preference_memory').run();
    const now = Date.now();
    const staleTimestamp = now - 17 * 24 * 60 * 60 * 1000;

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
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, categories, hidden, published_at, fetched_at, hidden_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)',
    ).run(
      'auto-hide-old-1',
      'feed-pref-del',
      'https://example.com/ah-old-1',
      'Old auto hide target',
      '["Obits"]',
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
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
    ).run(
      'ah-old-1-evt',
      'auto-hide-old-1',
      'hide',
      staleTimestamp,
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
        .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
        .get('auto-hide-old-1'),
    ).toEqual({ hidden: 0, heuristic_score: 50 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('manual-hide-1'),
    ).toEqual({ hidden: 1 });

    // Re-arm auto-hides (both recent and >14 days old) and test selective unhide on reset_training
    db.prepare('UPDATE articles SET hidden = 1 WHERE id IN (?, ?)').run(
      'auto-hide-1',
      'auto-hide-old-1',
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
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ah-old-1-evt-2',
      'auto-hide-old-1',
      'hide',
      staleTimestamp + 1,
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
        .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
        .get('auto-hide-old-1'),
    ).toEqual({ hidden: 0, heuristic_score: 50 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('manual-hide-1'),
    ).toEqual({ hidden: 1 });

    const recovery = listRecoveryArticles({
      feedId: 'feed-pref-del',
      reason: 'all',
    });
    expect(
      recovery.articles.map((article) => ({
        id: article.id,
        hideReason: article.hideReason,
      })),
    ).toEqual([{ id: 'manual-hide-1', hideReason: 'manual_hide' }]);

    const hiddenWithoutProvenance = db
      .prepare(
        `SELECT a.id
         FROM articles a
         WHERE a.feed_id = ?
           AND a.hidden = 1
           AND NOT EXISTS (
             SELECT 1
             FROM user_interactions ui
             WHERE ui.article_id = a.id
               AND ui.interaction_type = 'hide'
               AND COALESCE(
                 json_extract(
                   CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                   '$.undone_at'
                 ),
                 0
               ) = 0
           )`,
      )
      .all('feed-pref-del');
    expect(hiddenWithoutProvenance).toEqual([]);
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
         VALUES (?, ?, ?, ?, 'Obituary notice.', '["Obituaries", "Science"]', ?, ?, ?, 50, ?, ?, ?)`,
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

    // Seed an auto-hidden item that reader restores and opens (hide_on_open = true)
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

    // Seed an auto-hidden item that reader restores and later clears via clearFeedArticles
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

    // Also seed legacy unretracted preference_model rows alongside hide_on_open and cleared_at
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

    // Strong negative obituary evidence counterbalanced by a positive obituary preference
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
      'cb-pos-topic',
      'topic:science',
      'topic',
      'positive',
      1.0,
      4,
      now,
      '',
      now,
    );

    // Deleting the counterbalancing positive preference hides cb-unread-sibling while skipping read/saved and keeping open/cleared items off /
    applySettingsMutation('delete_pref_cb-pos-topic', 'true');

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

    // Deleting negative preferences unhides cb-unread-sibling while still keeping hide_on_open and cleared items off /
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

    // Re-seed legacy unretracted preference_model row on open/cleared items and verify reset_training also keeps them off /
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
        filter_rule: 0,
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

    // Seed active positive & negative preferences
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

    // Seed Migration 3 legacy malformed archive rows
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

    // Guardrail: Migration 3 & malformed rows cannot be restored explicitly or in bulk
    expect(
      applySettingsMutation('restore_pref_legacy-mig3-phrase', 'true').success,
    ).toBe(false);
    expect(
      applySettingsMutation('restore_pref_legacy-malformed-label', 'true')
        .success,
    ).toBe(false);

    // Restore single negative rule -> active scoring & auto-hide apply
    expect(
      applySettingsMutation('restore_pref_pref-neg-author', 'true').success,
    ).toBe(true);
    const restoredTarget = db
      .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
      .get('restore-target') as { hidden: number; heuristic_score: number };
    expect(restoredTarget.hidden).toBe(1);
    expect(restoredTarget.heuristic_score).toBeLessThan(50);

    // Restore remaining archived rules -> merges/restores only valid user-archived rows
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

      // Asymmetric feature: 8 boosts (pos) vs 3 rejects (neg) -> 1 positive net card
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

      // Cancelled feature: equal positive and negative mass -> 0 cards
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

      const afterDeleteLoaded = (await load({
        locals: { sessionId: 's' },
      } as never)) as {
        preferences: Array<{ id: string }>;
        archivedPreferences: Array<{
          id: string;
          label: string;
          polarity: string;
          strength: number;
          evidence_count: number;
          opposing_evidence_count: number;
        }>;
      };
      expect(afterDeleteLoaded.preferences).toEqual([]);
      expect(afterDeleteLoaded.archivedPreferences).toHaveLength(1);
      expect(afterDeleteLoaded.archivedPreferences[0]).toMatchObject({
        id: 'net-ai-pos',
        label: 'topic:ai',
        polarity: 'positive',
        strength: 1,
        evidence_count: 8,
        opposing_evidence_count: 3,
      });

      const dayMs = 24 * 60 * 60 * 1000;
      vi.setSystemTime(now + 45 * dayMs);
      const decayedLoaded = (await load({
        locals: { sessionId: 's' },
      } as never)) as {
        archivedPreferences: Array<{
          id: string;
          polarity: string;
          strength: number;
          evidence_count: number;
          opposing_evidence_count: number;
        }>;
      };
      expect(decayedLoaded.archivedPreferences).toHaveLength(1);
      expect(decayedLoaded.archivedPreferences[0]).toMatchObject({
        id: 'net-ai-pos',
        polarity: 'positive',
        evidence_count: 8,
        opposing_evidence_count: 3,
      });
      expect(decayedLoaded.archivedPreferences[0]!.strength).toBeCloseTo(
        0.5,
        5,
      );

      expect(
        applySettingsMutation('restore_pref_net-ai-pos', 'true'),
      ).toMatchObject({ success: true });
      expect(
        db
          .prepare(
            "SELECT original_id FROM user_preference_memory_archive WHERE label = 'topic:ai'",
          )
          .all(),
      ).toEqual([]);

      const afterRestoreLoaded = (await load({
        locals: { sessionId: 's' },
      } as never)) as {
        preferences: Array<{
          id: string;
          label: string;
          polarity: string;
          strength: number;
          evidence_count: number;
          opposing_evidence_count: number;
        }>;
        archivedPreferences: Array<{ id: string }>;
      };
      expect(afterRestoreLoaded.archivedPreferences).toEqual([]);
      expect(afterRestoreLoaded.preferences).toHaveLength(1);
      expect(afterRestoreLoaded.preferences[0]).toMatchObject({
        id: 'net-ai-pos',
        label: 'topic:ai',
        polarity: 'positive',
        evidence_count: 8,
        opposing_evidence_count: 3,
      });
      expect(afterRestoreLoaded.preferences[0]!.strength).toBeCloseTo(0.5, 5);
    } finally {
      vi.useRealTimers();
    }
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

    // Verify a brand-new connection initializes once on first POST and zero times on second POST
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

  it('rewrites articles once per row on delete_pref_* and reset_training and skips user_interactions lookups after reset_training', async () => {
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
    const expectedArchiveHiddenHeuristic =
      calculateHeuristicScore('sp-archive-hidden');
    expect(expectedArchiveHiddenHeuristic).toBeGreaterThan(40);
    expect(expectedArchiveHiddenHeuristic).toBeLessThan(
      expectedRecentHeuristic,
    );
    expect(
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .get('sp-archive-hidden'),
    ).toEqual({ heuristic_score: expectedArchiveHiddenHeuristic });

    db.prepare('UPDATE _sp_writes SET writes = 0').run();
    const sqlAfterClear: string[] = [];
    let clearedInteractions = false;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      if (clearedInteractions) {
        sqlAfterClear.push(sql);
      }
      if (/DELETE FROM user_interactions/i.test(sql)) {
        clearedInteractions = true;
      }
      return origPrepare(sql);
    }) as typeof db.prepare);

    try {
      applySettingsMutation('reset_training', 'true');
    } finally {
      prepareSpy.mockRestore();
      db.exec(`
        DROP TRIGGER IF EXISTS temp._count_sp_writes;
        DROP TABLE IF EXISTS temp._sp_writes;
      `);
    }

    expect(clearedInteractions).toBe(true);
    expect(
      sqlAfterClear.filter((sql) => /\buser_interactions\b/i.test(sql)),
    ).toHaveLength(0);
    expect(
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .get('sp-archive-hidden'),
    ).toEqual({ heuristic_score: 50 });
    expect(calculateHeuristicScore('sp-archive-hidden')).toBe(50);

    // Subsequent profile mutations keep pre-reset visibility markers neutral (50) while new manual hides apply -10 (40)
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, hidden, hidden_at, fetched_at, created_at, updated_at)
       VALUES ('sp-post-reset-hidden', 'single-pass-feed', 'https://example.com/sp-post-hide', 'Post Reset Hide', 'Summary', 1, ?, ?, ?, ?)`,
    ).run(now, now, now, now);
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('ui-sp-post-hide', 'sp-post-reset-hidden', 'hide', now + 10, '{}');
    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at)
       VALUES ('pref-post-reset-tmp', 'topic:transient', 'topic', 'negative', 0.5, 0.5, 2, ?, '', ?)`,
    ).run(now + 10, now + 10);
    applySettingsMutation('delete_pref_pref-post-reset-tmp', 'true');

    expect(
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .get('sp-archive-hidden'),
    ).toEqual({
      heuristic_score: calculateHeuristicScore('sp-archive-hidden'),
    });
    expect(calculateHeuristicScore('sp-archive-hidden')).toBe(50);
    expect(
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .get('sp-post-reset-hidden'),
    ).toEqual({
      heuristic_score: calculateHeuristicScore('sp-post-reset-hidden'),
    });
    expect(calculateHeuristicScore('sp-post-reset-hidden')).toBe(40);
  });

  it('maintains per-article score parity, deduplicates auto-hide recovery writes, and purges stale refresh queues while preserving in-flight jobs', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { calculateHeuristicScore } =
      await import('#lib/server/preferences.ts');
    const { refreshCombinedScore } = await import('#lib/server/scoring.ts');
    const { getRankingFeedbackRevision, RANKING_REFRESH_RATE_LIMIT_MS } =
      await import('#lib/server/ranking-freshness.ts');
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
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES
         ('parity-enabled-feed', 'https://example.com/parity-enabled.xml', 'Parity Enabled', 1, ?, ?),
         ('parity-paused-feed', 'https://example.com/parity-paused.xml', 'Parity Paused', 0, ?, ?)`,
    ).run(now, now, now, now);

    const lastRefreshed = now - 2_000;
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, categories, read, saved, hidden, thumbs_up, thumbs_down, rejected, cleared_at,
          jev_score, heuristic_score, combined_score, ranking_refreshed_at, fetched_at, created_at, updated_at)
       VALUES
         ('p-recent-ready', 'parity-enabled-feed', 'https://example.com/p-recent-ready', 'Systems programming deep dive', '["Systems","Obits"]', 1, 0, 0, 1, 0, 0, NULL, 0.91, 50, 88, ?, ?, ?, ?),
         ('p-recent-pending', 'parity-enabled-feed', 'https://example.com/p-recent-pending', 'Systems memory safety', '["Systems"]', 0, 0, 0, 0, 0, 0, NULL, 0.77, 50, 74, NULL, ?, ?, ?),
         ('p-recovered-auto', 'parity-enabled-feed', 'https://example.com/p-recovered-auto', 'Systems obituary roundup', '["Systems","Obits"]', 0, 0, 1, 0, 0, 0, NULL, 0.65, 30, 62, NULL, ?, ?, ?),
         ('p-old-saved', 'parity-enabled-feed', 'https://example.com/p-old-saved', 'Saved systems reference', '["Systems"]', 1, 1, 0, 0, 0, 0, NULL, 0.84, 50, 81, NULL, ?, ?, ?),
         ('p-manual-hidden', 'parity-enabled-feed', 'https://example.com/p-manual-hidden', 'Manually hidden item', '["Systems"]', 0, 0, 1, 0, 0, 0, NULL, 0.72, 40, 68, NULL, ?, ?, ?),
         ('p-recent-rejected', 'parity-enabled-feed', 'https://example.com/p-recent-rejected', 'Rejected item', '["Obits"]', 0, 0, 0, 0, 1, 1, NULL, 0.25, 30, 35, NULL, ?, ?, ?),
         ('p-recent-cleared', 'parity-enabled-feed', 'https://example.com/p-recent-cleared', 'Cleared item', '["Systems"]', 0, 0, 0, 0, 0, 0, ?, 0.61, 50, 65, NULL, ?, ?, ?),
         ('p-paused-recent', 'parity-paused-feed', 'https://example.com/p-paused-recent', 'Paused feed item', '["Systems"]', 0, 0, 0, 0, 0, 0, NULL, 0.8, 50, 76, NULL, ?, ?, ?),
         ('p-archive-clamped', 'parity-enabled-feed', 'https://example.com/p-archive-clamped', 'Archived clamped metadata', '[]', 0, 0, 0, 1, 0, 0, NULL, 0.95, 75, 92, NULL, ?, ?, ?)`,
    ).run(
      lastRefreshed,
      now - 1_000,
      now,
      now,
      now - 2_000,
      now,
      now,
      now - 3_000,
      now,
      now,
      now - 95 * dayMs,
      now,
      now,
      now - 4_000,
      now,
      now,
      now - 5_000,
      now,
      now,
      now,
      now - 6_000,
      now,
      now,
      now - 7_000,
      now,
      now,
      now - 100 * dayMs,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, topics, ai_relevance_score, quality_score, novelty_score, analysis_status, created_at)
       VALUES
         ('m-recent-ready', 'p-recent-ready', '["systems"]', 0.85, 0.75, 0.65, 'ready', ?),
         ('m-recent-pending', 'p-recent-pending', '["systems"]', 0.9, 0.8, 0.7, 'pending', ?),
         ('m-recovered-auto', 'p-recovered-auto', '["systems"]', 0.7, 0.6, 0.5, 'ready', ?),
         ('m-old-saved', 'p-old-saved', '["systems"]', 0.8, 0.9, 0.6, 'ready', ?),
         ('m-manual-hidden', 'p-manual-hidden', '[]', 0.5, 0.5, 0.5, 'ready', ?),
         ('m-archive-clamped', 'p-archive-clamped', '[]', 1.5, 1.2, -0.4, 'ready', ?)`,
    ).run(now, now, now, now, now, now);

    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('ui-auto-hide', 'p-recovered-auto', 'hide', ?, '{"auto":true,"reason":"preference_model"}'),
         ('ui-manual-hide', 'p-manual-hidden', 'hide', ?, '{}')`,
    ).run(now, now);

    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at)
       VALUES
         ('pref-pos-systems', 'topic:systems', 'topic', 'positive', 0.85, 0.85, 5, ?, '', ?),
         ('pref-neg-systems', 'topic:systems', 'topic', 'negative', 0.25, 0.25, 1, ?, '', ?),
         ('pref-neg-obits', 'topic:obits', 'topic', 'negative', 1.0, 1.5, 5, ?, '', ?)`,
    ).run(now, now, now, now, now, now);

    const seedStaleQueuesAndJobs = () => {
      db.prepare('DELETE FROM ranking_refresh_queue').run();
      db.prepare('DELETE FROM jobs').run();
      db.prepare(
        `INSERT INTO ranking_refresh_queue
           (article_id, requested_revision, heuristic_revision, not_before, created_at)
         VALUES
           ('p-manual-hidden', 0, 0, ?, ?),
           ('p-paused-recent', 0, 0, ?, ?),
           ('p-recent-cleared', 0, 0, ?, ?),
           ('p-archive-clamped', 0, 0, ?, ?)`,
      ).run(
        now - 5_000,
        now - 5_000,
        now - 5_000,
        now - 5_000,
        now - 5_000,
        now - 5_000,
        now - 5_000,
        now - 5_000,
      );
      db.prepare(
        `INSERT INTO jobs (id, type, payload, status, scheduled_at, started_at, created_at)
         VALUES
           ('job-jev-queued', 'jev_process', '{"articleId":"p-archive-clamped"}', 'queued', ?, NULL, ?),
           ('job-jev-failed', 'jev_process', '{"articleId":"p-paused-recent"}', 'failed', ?, NULL, ?),
           ('job-jev-inflight', 'jev_process', '{"articleId":"p-recent-ready"}', 'processing', ?, ?, ?),
           ('job-crawl-queued', 'article_crawl', '{"articleId":"p-recent-pending"}', 'queued', ?, NULL, ?)`,
      ).run(now, now, now, now, now, now, now, now, now);
    };

    const assertCombinedParityAll = () => {
      const ids = db
        .prepare('SELECT id FROM articles ORDER BY id ASC')
        .pluck()
        .all() as string[];
      for (const id of ids) {
        const before = db
          .prepare(
            'SELECT jev_score, combined_score FROM articles WHERE id = ?',
          )
          .get(id) as {
          jev_score: number | null;
          combined_score: number | null;
        };
        expect(before.jev_score).toBeNull();
        const recomputed = refreshCombinedScore(id, db);
        expect(before.combined_score).toBe(recomputed);
      }
    };

    // 1. Provider switch: purges stale queues/jobs, preserves processing & non-jev jobs,
    //    bypasses rate-limit cooldown, and matches refreshCombinedScore across all rows.
    seedStaleQueuesAndJobs();
    const switchRes = applySettingsMutation('ranking_provider', 'subq');
    expect(switchRes).toMatchObject({
      success: true,
      changed: true,
      provider: 'subq',
    });
    assertCombinedParityAll();

    const postSwitchJobs = db
      .prepare('SELECT id, status FROM jobs ORDER BY id ASC')
      .all() as Array<{ id: string; status: string }>;
    expect(postSwitchJobs).toEqual([
      { id: 'job-crawl-queued', status: 'queued' },
      { id: 'job-jev-inflight', status: 'processing' },
    ]);

    const postSwitchQueue = db
      .prepare(
        'SELECT article_id, requested_revision, heuristic_revision, not_before FROM ranking_refresh_queue ORDER BY article_id ASC',
      )
      .all() as Array<{
      article_id: string;
      requested_revision: number;
      heuristic_revision: number | null;
      not_before: number;
    }>;
    expect(postSwitchQueue.map((r) => r.article_id)).toEqual([
      'p-recent-pending',
      'p-recent-ready',
    ]);
    expect(
      postSwitchQueue.find((r) => r.article_id === 'p-recent-ready')!
        .not_before,
    ).toBeLessThan(lastRefreshed + RANKING_REFRESH_RATE_LIMIT_MS);

    // 2. delete_pref_*: recovers p-recovered-auto without WITH recovered(...) score writes,
    //    purges stale queues/jobs, queues recovered item at new revision respecting rate limit,
    //    and matches per-article calculateHeuristicScore + refreshCombinedScore.
    seedStaleQueuesAndJobs();
    db.exec(`
      CREATE TEMP TABLE _parity_writes (article_id TEXT PRIMARY KEY, writes INTEGER NOT NULL);
      CREATE TEMP TRIGGER _track_parity_writes AFTER UPDATE OF heuristic_score, combined_score ON main.articles
      BEGIN
        INSERT INTO _parity_writes (article_id, writes) VALUES (NEW.id, 1)
        ON CONFLICT(article_id) DO UPDATE SET writes = writes + 1;
      END;
    `);
    const deleteSqls: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      deleteSqls.push(sql);
      return origPrepare(sql);
    }) as typeof db.prepare);

    try {
      const delRes = applySettingsMutation(
        'delete_pref_pref-neg-obits',
        'true',
      );
      expect(delRes.success).toBe(true);
    } finally {
      spy.mockRestore();
      db.exec('DROP TRIGGER IF EXISTS temp._track_parity_writes;');
    }

    expect(
      deleteSqls.some((sql) =>
        sql.includes('WITH recovered(id, heuristic_score, combined_score)'),
      ),
    ).toBe(false);

    const writeCounts = new Map(
      (
        db
          .prepare('SELECT article_id, writes FROM _parity_writes')
          .all() as Array<{ article_id: string; writes: number }>
      ).map((row) => [row.article_id, row.writes]),
    );
    db.exec('DROP TABLE IF EXISTS temp._parity_writes;');
    expect(writeCounts.get('p-recovered-auto')).toBe(1);
    expect(writeCounts.get('p-recent-ready')).toBe(1);
    expect(writeCounts.get('p-old-saved')).toBe(1);
    expect(writeCounts.get('p-manual-hidden')).toBe(1);

    const revAfterDelete = getRankingFeedbackRevision();
    const postDeleteQueue = db
      .prepare(
        'SELECT article_id, requested_revision, heuristic_revision, not_before FROM ranking_refresh_queue ORDER BY article_id ASC',
      )
      .all() as Array<{
      article_id: string;
      requested_revision: number;
      heuristic_revision: number | null;
      not_before: number;
    }>;
    expect(postDeleteQueue.map((r) => r.article_id)).toEqual([
      'p-recent-pending',
      'p-recent-ready',
      'p-recovered-auto',
    ]);
    expect(
      postDeleteQueue.every(
        (r) =>
          r.requested_revision === revAfterDelete &&
          r.heuristic_revision === revAfterDelete,
      ),
    ).toBe(true);
    expect(
      postDeleteQueue.find((r) => r.article_id === 'p-recent-ready')!
        .not_before,
    ).toBeGreaterThanOrEqual(lastRefreshed + RANKING_REFRESH_RATE_LIMIT_MS);

    for (const id of [
      'p-recent-ready',
      'p-recent-pending',
      'p-recovered-auto',
      'p-old-saved',
      'p-manual-hidden',
    ]) {
      const actual = db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .get(id) as { heuristic_score: number };
      expect(actual.heuristic_score).toBe(calculateHeuristicScore(id, { db }));
    }
    assertCombinedParityAll();

    // 3. reset_training: purges stale queues/jobs, preserves processing & non-jev jobs,
    //    and matches per-article calculateHeuristicScore + refreshCombinedScore everywhere.
    seedStaleQueuesAndJobs();
    const resetRes = applySettingsMutation('reset_training', 'true');
    expect(resetRes.success).toBe(true);
    const revAfterReset = getRankingFeedbackRevision();
    expect(revAfterReset).toBe(revAfterDelete + 1);

    const allIds = db
      .prepare('SELECT id FROM articles ORDER BY id ASC')
      .pluck()
      .all() as string[];
    for (const id of allIds) {
      const actual = db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .get(id) as { heuristic_score: number };
      expect(actual.heuristic_score).toBe(calculateHeuristicScore(id, { db }));
    }
    assertCombinedParityAll();

    const postResetQueue = db
      .prepare(
        'SELECT article_id, requested_revision, heuristic_revision FROM ranking_refresh_queue ORDER BY article_id ASC',
      )
      .all() as Array<{
      article_id: string;
      requested_revision: number;
      heuristic_revision: number | null;
    }>;
    expect(postResetQueue).toEqual([
      {
        article_id: 'p-recent-pending',
        requested_revision: revAfterReset,
        heuristic_revision: revAfterReset,
      },
      {
        article_id: 'p-recent-ready',
        requested_revision: revAfterReset,
        heuristic_revision: revAfterReset,
      },
      {
        article_id: 'p-recovered-auto',
        requested_revision: revAfterReset,
        heuristic_revision: revAfterReset,
      },
    ]);
    expect(
      db.prepare('SELECT id, status FROM jobs ORDER BY id ASC').all(),
    ).toEqual([
      { id: 'job-crawl-queued', status: 'queued' },
      { id: 'job-jev-inflight', status: 'processing' },
    ]);
  });

  it('prunes stale cleared, hidden, rejected, and paused-feed entries during flushRankingRefreshQueue', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { flushRankingRefreshQueue } =
      await import('#lib/server/ranking-freshness.ts');
    const db = getDb();
    const now = Date.now();
    const prevJevKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'test-jev-key';

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ranking_provider', 'jev', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(now);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'stale-q-active-feed',
      'https://example.com/stale-q-active.xml',
      'Stale Queue Active',
      1,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'stale-q-paused-feed',
      'https://example.com/stale-q-paused.xml',
      'Stale Queue Paused',
      0,
      now,
      now,
    );

    const insertArt = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, hidden, rejected, thumbs_down, cleared_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertArt.run(
      'sq-cleared',
      'stale-q-active-feed',
      'https://example.com/sq-cleared',
      'Cleared Queued',
      0,
      0,
      0,
      now,
      now,
      now,
      now,
    );
    insertArt.run(
      'sq-hidden',
      'stale-q-active-feed',
      'https://example.com/sq-hidden',
      'Hidden Queued',
      1,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'sq-rejected',
      'stale-q-active-feed',
      'https://example.com/sq-rejected',
      'Rejected Queued',
      0,
      1,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'sq-paused',
      'stale-q-paused-feed',
      'https://example.com/sq-paused',
      'Paused Queued',
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'sq-live',
      'stale-q-active-feed',
      'https://example.com/sq-live',
      'Live Queued',
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );

    db.prepare('DELETE FROM ranking_refresh_queue').run();
    db.prepare("DELETE FROM jobs WHERE type = 'jev_process'").run();

    const insertQueue = db.prepare(
      `INSERT INTO ranking_refresh_queue
         (article_id, requested_revision, heuristic_revision, not_before, created_at)
       VALUES (?, 99, NULL, ?, ?)`,
    );
    for (const id of [
      'sq-cleared',
      'sq-hidden',
      'sq-rejected',
      'sq-paused',
      'sq-live',
    ]) {
      insertQueue.run(id, now - 1000, now - 1000);
    }

    try {
      const flushed = await flushRankingRefreshQueue(now, 10);
      expect(flushed).toBe(1);
      expect(
        db
          .prepare(
            'SELECT article_id FROM ranking_refresh_queue ORDER BY article_id',
          )
          .all(),
      ).toEqual([]);
      expect(
        db
          .prepare(
            "SELECT json_extract(payload, '$.articleId') AS article_id FROM jobs WHERE type = 'jev_process'",
          )
          .all(),
      ).toEqual([{ article_id: 'sq-live' }]);
    } finally {
      if (prevJevKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = prevJevKey;
      db.prepare("DELETE FROM jobs WHERE type = 'jev_process'").run();
    }
  });

  it('groups mixed-polarity and balanced archives by (type, label) and restores full groups without false auto-hides or decay resurrection', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { calculateHeuristicScore } =
      await import('#lib/server/preferences.ts');
    const { formatPreferenceType } =
      await import('#lib/utils/preference-format.ts');
    const { load } = await import('../../settings/memory/+page.server');
    const db = getDb();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    expect(formatPreferenceType('negative_filter', 'neutral')).toBe(
      'Content Filter',
    );
    expect(formatPreferenceType('topic', 'neutral')).toBe('Topic');

    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);

      db.exec(`
        DELETE FROM ranking_refresh_queue;
        DELETE FROM article_ai_metadata;
        DELETE FROM user_interactions;
        DELETE FROM jobs;
        DELETE FROM articles;
        DELETE FROM feeds;
        DELETE FROM user_preference_memory;
        DELETE FROM user_preference_memory_archive;
      `);

      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run('mixed-feed', 'https://example.com/mixed.xml', 'Mixed', now, now);

      const insertArticle = db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, categories, read, hidden, heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES (?, 'mixed-feed', ?, ?, ?, ?, 0, 0, 50, 50, ?, ?, ?)`,
      );
      for (let i = 1; i <= 5; i++) {
        insertArticle.run(
          `obit-unread-${i}`,
          `https://example.com/obit-${i}`,
          `Obituary: Pioneer ${i} Remembered`,
          'Tribute and life retrospective.',
          '["Obituaries"]',
          now - i * 1000,
          now,
          now,
        );
      }
      insertArticle.run(
        'crypto-unread',
        'https://example.com/crypto-1',
        'Crypto Protocol Governance Analysis',
        'Deep dive into consensus.',
        '["Crypto"]',
        now - 6000,
        now,
        now,
      );
      insertArticle.run(
        'gossip-unread',
        'https://example.com/gossip-1',
        'Celebrity Rumor Mill Weekly',
        'Rumor roundup.',
        '["RumorMill"]',
        now - 7000,
        now,
        now,
      );

      // 1. Mixed-polarity rules (net positive) whose negative halves alone would trigger preference_model auto-hide
      const insertActive = db.prepare(
        `INSERT INTO user_preference_memory
           (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertActive.run(
        'obit-filter-pos',
        'negative_filter:obituary',
        'negative_filter',
        'positive',
        1.0,
        1.6,
        5,
        now,
        'Boosted tributes while downvoting routine notices.',
        now - 10_000,
      );
      insertActive.run(
        'obit-filter-neg',
        'negative_filter:obituary',
        'negative_filter',
        'negative',
        1.0,
        1.35,
        3,
        now,
        'Avoided obituary notices.',
        now - 9_000,
      );
      insertActive.run(
        'obit-topic-pos',
        'topic:obituaries',
        'topic',
        'positive',
        1.0,
        1.8,
        5,
        now,
        'Saved memorials.',
        now - 8_000,
      );
      insertActive.run(
        'obit-topic-neg',
        'topic:obituaries',
        'topic',
        'negative',
        1.0,
        1.4,
        4,
        now,
        'Hid routine notices.',
        now - 7_000,
      );

      const baselineObitScore = calculateHeuristicScore('obit-unread-1', {
        db,
        now,
      });
      expect(baselineObitScore).toBeGreaterThan(50);

      expect(
        applySettingsMutation('delete_pref_obit-filter-pos', 'true'),
      ).toMatchObject({
        success: true,
      });
      vi.setSystemTime(now + 1000);
      expect(
        applySettingsMutation('delete_pref_obit-topic-pos', 'true'),
      ).toMatchObject({
        success: true,
      });

      const afterMixedDelete = (await load({
        locals: { sessionId: 's' },
      } as never)) as {
        preferences: Array<{ id: string }>;
        archivedPreferences: Array<{
          id: string;
          label: string;
          polarity: string;
          strength: number;
          evidence_count: number;
          opposing_evidence_count: number;
          displayType: string;
          archived_at: number;
        }>;
      };
      expect(afterMixedDelete.preferences).toHaveLength(0);
      expect(afterMixedDelete.archivedPreferences).toHaveLength(2);
      expect(afterMixedDelete.archivedPreferences[0]).toMatchObject({
        id: 'obit-topic-pos',
        label: 'topic:obituaries',
        polarity: 'positive',
        evidence_count: 5,
        opposing_evidence_count: 4,
        displayType: 'Topic',
        archived_at: now + 1000,
      });
      expect(afterMixedDelete.archivedPreferences[0]!.strength).toBeCloseTo(
        0.4,
        2,
      );
      expect(afterMixedDelete.archivedPreferences[1]).toMatchObject({
        id: 'obit-filter-pos',
        label: 'negative_filter:obituary',
        polarity: 'positive',
        evidence_count: 5,
        opposing_evidence_count: 3,
        displayType: 'Content Filter (Allowed)',
        archived_at: now,
      });
      expect(afterMixedDelete.archivedPreferences[1]!.strength).toBeCloseTo(
        0.25,
        2,
      );

      // Restoring by either polarity's original_id restores the entire (type, label) group atomically
      expect(
        applySettingsMutation('restore_pref_obit-filter-neg', 'true'),
      ).toMatchObject({ success: true });
      expect(
        applySettingsMutation('restore_pref_obit-topic-pos', 'true'),
      ).toMatchObject({ success: true });

      const hiddenObitsAfterMixedRestore = db
        .prepare(
          "SELECT COUNT(*) AS count FROM articles WHERE id LIKE 'obit-unread-%' AND hidden = 1",
        )
        .get() as { count: number };
      expect(hiddenObitsAfterMixedRestore.count).toBe(0);

      for (let i = 1; i <= 5; i++) {
        const row = db
          .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
          .get(`obit-unread-${i}`) as {
          hidden: number;
          heuristic_score: number;
        };
        expect(row).toEqual({
          hidden: 0,
          heuristic_score: baselineObitScore,
        });
      }

      // 2. Equal-mass opposing rows archived via reset_training render one Balanced (neutral) card and restore to neutral scoring
      db.prepare('DELETE FROM user_preference_memory').run();
      db.prepare('DELETE FROM user_preference_memory_archive').run();
      insertActive.run(
        'crypto-tie-pos',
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
      insertActive.run(
        'crypto-tie-neg',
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

      expect(applySettingsMutation('reset_training', 'true')).toMatchObject({
        success: true,
      });

      const afterTieReset = (await load({
        locals: { sessionId: 's' },
      } as never)) as {
        preferences: Array<{ id: string }>;
        archivedPreferences: Array<{
          id: string;
          label: string;
          polarity: string;
          strength: number;
          evidence_count: number;
          opposing_evidence_count: number;
          displayLabel: string;
          displayType: string;
          archive_reason: string;
        }>;
      };
      expect(afterTieReset.preferences).toHaveLength(0);
      expect(afterTieReset.archivedPreferences).toHaveLength(1);
      expect(afterTieReset.archivedPreferences[0]).toMatchObject({
        label: 'topic:crypto',
        polarity: 'neutral',
        strength: 0,
        evidence_count: 2,
        opposing_evidence_count: 2,
        displayLabel: 'Crypto',
        displayType: 'Topic',
        archive_reason: 'reset_training',
      });

      const tieCardId = afterTieReset.archivedPreferences[0]!.id;
      expect(
        applySettingsMutation(`restore_pref_${tieCardId}`, 'true'),
      ).toMatchObject({ success: true });

      const restoredTieRows = db
        .prepare(
          "SELECT polarity, strength, raw_mass, evidence_count FROM user_preference_memory WHERE label = 'topic:crypto' ORDER BY polarity ASC",
        )
        .all();
      expect(restoredTieRows).toEqual([
        {
          polarity: 'negative',
          strength: 0.9,
          raw_mass: 0.9,
          evidence_count: 2,
        },
        {
          polarity: 'positive',
          strength: 0.9,
          raw_mass: 0.9,
          evidence_count: 2,
        },
      ]);
      expect(
        db
          .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
          .get('crypto-unread'),
      ).toEqual({ hidden: 0, heuristic_score: 50 });

      // 3. Bulk restore combines archived and active mass before deciding whether to apply negative auto-hides
      db.prepare('DELETE FROM user_preference_memory').run();
      db.prepare('DELETE FROM user_preference_memory_archive').run();

      const staleTimestamp = now - 180 * dayMs;
      // The archived negative row decays to 0.25, while matching active positive mass makes this group net positive.
      // The active negative row also collides with the archived original_id.
      insertActive.run(
        'rumor-collide-id',
        'topic:rumormill',
        'topic',
        'negative',
        1.0,
        2.5,
        2,
        now,
        'Recent rumor dislikes',
        now,
      );
      insertActive.run(
        'rumor-active-pos',
        'topic:rumormill',
        'topic',
        'positive',
        1.0,
        4.0,
        6,
        now,
        'Enjoyed thoughtful rumor coverage',
        now,
      );
      // This unrelated negative preference would auto-hide the obituary articles if restore
      // incorrectly re-applied the full model based only on the archived rumor dislike.
      insertActive.run(
        'obit-filter-negative',
        'negative_filter:obituary',
        'negative_filter',
        'negative',
        1.0,
        4.0,
        4,
        now,
        'Avoided obituary notices',
        now,
      );
      // Keep these outside the normal recent-score refresh window so only an explicit
      // restored-negative auto-hide pass could change their visibility.
      db.prepare(
        "UPDATE articles SET fetched_at = ? WHERE id LIKE 'obit-unread-%'",
      ).run(now - 90 * dayMs);
      // Stale archived negative mass decays to 0.25 after 180 days.
      db.prepare(
        `INSERT INTO user_preference_memory_archive
           (original_id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at, archive_reason, archived_at)
         VALUES
           ('rumor-collide-id', 'topic:rumormill', 'topic', 'negative', 1.0, 2.0, 4, ?, 'Old rumor dislikes', ?, 'user_deleted', ?),
           ('sqlite-arch-pos', 'topic:sqlite', 'topic', 'positive', 0.8, 1.2, 3, ?, 'Saved SQLite posts', ?, 'reset_training', ?),
           ('sqlite-arch-neg', 'topic:sqlite', 'topic', 'negative', 0.4, 0.4, 1, ?, 'Hid minor note', ?, 'user_deleted', ?)`,
      ).run(
        staleTimestamp,
        staleTimestamp,
        now - 4000,
        now - 10 * dayMs,
        now - 10 * dayMs,
        now - 5000,
        now - 5 * dayMs,
        now - 5 * dayMs,
        now - 1000,
      );

      const beforeBulkRestore = (await load({
        locals: { sessionId: 's' },
      } as never)) as {
        archivedPreferences: Array<{
          label: string;
          archived_at: number;
          archive_reason: string;
        }>;
      };
      expect(beforeBulkRestore.archivedPreferences).toHaveLength(2);
      expect(beforeBulkRestore.archivedPreferences[0]).toMatchObject({
        label: 'topic:sqlite',
        archived_at: now - 1000,
        archive_reason: 'user_deleted',
      });

      const bulkRes = applySettingsMutation(
        'restore_archived_training',
        'true',
      );
      expect(bulkRes).toEqual({
        success: true,
        message: '2 preferences restored',
      });

      const rumorRows = db
        .prepare(
          "SELECT id, strength, raw_mass, evidence_count, last_reinforced FROM user_preference_memory WHERE label = 'topic:rumormill' ORDER BY last_reinforced ASC, id ASC",
        )
        .all() as Array<{
        id: string;
        strength: number;
        raw_mass: number;
        evidence_count: number;
        last_reinforced: number;
      }>;
      expect(rumorRows).toHaveLength(2);
      expect(
        rumorRows.find((row) => row.id === 'rumor-collide-id'),
      ).toMatchObject({
        id: 'rumor-collide-id',
        strength: 1.0,
        raw_mass: 2.5 + 2.0 * Math.pow(0.5, 180 / 45),
        evidence_count: 6,
        last_reinforced: now,
      });
      expect(
        rumorRows.find((row) => row.id === 'rumor-active-pos'),
      ).toMatchObject({
        raw_mass: 4.0,
        evidence_count: 6,
        last_reinforced: now,
      });

      // The restored group is net positive across active and archived rows, so unrelated negative
      // preferences are not re-applied as a side effect of this restore.
      const hiddenObitsAfterNetPositiveBulkRestore = db
        .prepare(
          "SELECT COUNT(*) AS count FROM articles WHERE id LIKE 'obit-unread-%' AND hidden = 1",
        )
        .get() as { count: number };
      expect(hiddenObitsAfterNetPositiveBulkRestore.count).toBe(0);

      const gossipRow = db
        .prepare('SELECT hidden, heuristic_score FROM articles WHERE id = ?')
        .get('gossip-unread') as { hidden: number; heuristic_score: number };
      expect(gossipRow).toEqual({
        hidden: 0,
        heuristic_score: calculateHeuristicScore('gossip-unread', { db, now }),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('computes hasTrainingHistory accurately across interactions and resets, and permanently deletes single or bulk user-archived preferences while preserving audit rows', async () => {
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
    ).run('mem-hist-feed', 'https://example.com/mem.xml', 'Mem Feed', now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, hidden, heuristic_score, fetched_at, created_at, updated_at)
       VALUES ('mem-hist-art', 'mem-hist-feed', 'https://example.com/mem-1', 'Memory Story', 1, 50, ?, ?, ?)`,
    ).run(now, now, now);

    // 1. Empty state -> hasTrainingHistory is false
    let loaded = (await load({ locals: { sessionId: 's' } } as never)) as {
      hasTrainingHistory: boolean;
      preferences: Array<{ id: string }>;
      archivedPreferences: Array<{ id: string }>;
    };
    expect(loaded.hasTrainingHistory).toBe(false);

    // 2. Un-reset manual hide interaction -> hasTrainingHistory becomes true even with 0 learned rules
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, metadata, timestamp)
       VALUES ('int-hide-1', 'mem-hist-art', 'hide', '{}', ?)`,
    ).run(now);
    loaded = (await load({
      locals: { sessionId: 's' },
    } as never)) as typeof loaded;
    expect(loaded.hasTrainingHistory).toBe(true);

    // 3. After reset_training stamps $.training_reset_at on manual hides and clears rules -> hasTrainingHistory becomes false
    expect(applySettingsMutation('reset_training', 'true').success).toBe(true);
    loaded = (await load({
      locals: { sessionId: 's' },
    } as never)) as typeof loaded;
    expect(loaded.hasTrainingHistory).toBe(false);

    // 4. Seed grouped mixed-polarity archived rows + single archived row + Migration 3 audit rows
    const insertArchive = db.prepare(
      `INSERT INTO user_preference_memory_archive
         (original_id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at, archive_reason, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertArchive.run(
      'arch-group-pos',
      'topic:compilers',
      'topic',
      'positive',
      0.8,
      3,
      now,
      'Liked compiler posts',
      now,
      'user_deleted',
      now,
    );
    insertArchive.run(
      'arch-group-neg',
      'topic:compilers',
      'topic',
      'negative',
      0.3,
      1,
      now,
      'Downvoted one compiler post',
      now,
      'reset_training',
      now,
    );
    insertArchive.run(
      'arch-single-author',
      'author:alice',
      'author',
      'positive',
      0.9,
      4,
      now,
      '',
      now,
      'user_deleted',
      now,
    );
    insertArchive.run(
      'arch-second-signal',
      'signal:deep_dive',
      'signal',
      'positive',
      0.7,
      2,
      now,
      '',
      now,
      'reset_training',
      now,
    );
    insertArchive.run(
      'audit-mig3-row',
      'phrase:legacy:bad',
      'phrase',
      'positive',
      0.5,
      1,
      now,
      '',
      now,
      "type = 'phrase' OR label contains a malformed object/string value",
      now,
    );

    // Deleting a non-existent or Migration 3 audit row fails cleanly
    expect(
      applySettingsMutation('delete_archived_pref_missing-id', 'true'),
    ).toEqual({
      success: false,
      message: 'Archived preference not found',
    });
    expect(
      applySettingsMutation('delete_archived_pref_audit-mig3-row', 'true'),
    ).toEqual({
      success: false,
      message: 'Archived preference not found',
    });

    // Deleting one member of a grouped feature removes both polarities of that archived feature
    expect(
      applySettingsMutation('delete_archived_pref_arch-group-pos', 'true'),
    ).toEqual({
      success: true,
      message: 'Archived preference deleted',
    });
    loaded = (await load({
      locals: { sessionId: 's' },
    } as never)) as typeof loaded;
    expect(loaded.archivedPreferences.map((item) => item.id).sort()).toEqual([
      'arch-second-signal',
      'arch-single-author',
    ]);

    // Bulk clear removes remaining user-archived rows while preserving Migration 3 audit rows
    expect(applySettingsMutation('clear_archived_training', 'true')).toEqual({
      success: true,
      message: '2 archived preferences cleared',
    });
    expect(applySettingsMutation('clear_archived_training', 'true')).toEqual({
      success: false,
      message: 'No archived preferences to clear',
    });

    const remainingRawArchive = db
      .prepare('SELECT original_id FROM user_preference_memory_archive')
      .all() as Array<{ original_id: string }>;
    expect(remainingRawArchive).toEqual([{ original_id: 'audit-mig3-row' }]);
  });

  it('rolls back delete_pref_* and restore_archived_training atomically when an interior write fails', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('tx-feed', 'https://example.com/tx.xml', 'Tx Feed', now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, categories, fetched_at, created_at, updated_at)
       VALUES (?, 'tx-feed', 'https://example.com/tx-1', 'Tx Story', 'Summary', 'Content', '["txcat"]', ?, ?, ?)`,
    ).run('tx-art-1', now, now, now);

    applyArticleState({ articleIds: ['tx-art-1'], action: 'reject' });
    const pref = db
      .prepare(
        "SELECT id FROM user_preference_memory WHERE polarity = 'negative' LIMIT 1",
      )
      .get() as { id: string };
    const beforeInteractions = db
      .prepare(
        "SELECT metadata FROM user_interactions WHERE article_id = 'tx-art-1'",
      )
      .get() as { metadata: string };

    db.exec(`
      CREATE TEMP TRIGGER _abort_delete_pref_articles
      BEFORE UPDATE ON articles
      BEGIN
        SELECT RAISE(ABORT, 'simulated article update failure');
      END;
    `);
    try {
      expect(() =>
        applySettingsMutation(`delete_pref_${pref.id}`, 'true'),
      ).toThrow(/simulated article update failure/);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS temp._abort_delete_pref_articles;');
    }

    // Active rule, empty archive, and unfenced interaction metadata remain untouched
    expect(
      db
        .prepare('SELECT id FROM user_preference_memory WHERE id = ?')
        .get(pref.id),
    ).toEqual({ id: pref.id });
    expect(
      db
        .prepare(
          'SELECT COUNT(*) AS c FROM user_preference_memory_archive WHERE original_id = ?',
        )
        .get(pref.id),
    ).toEqual({ c: 0 });
    expect(
      db
        .prepare(
          "SELECT metadata FROM user_interactions WHERE article_id = 'tx-art-1'",
        )
        .get(),
    ).toEqual(beforeInteractions);

    // Succeeds once trigger is removed; then verify restore_archived_training also rolls back atomically
    expect(
      applySettingsMutation(`delete_pref_${pref.id}`, 'true').success,
    ).toBe(true);
    const fencedInteraction = db
      .prepare(
        "SELECT metadata FROM user_interactions WHERE article_id = 'tx-art-1'",
      )
      .get() as { metadata: string };

    db.exec(`
      CREATE TEMP TRIGGER _abort_restore_articles
      BEFORE UPDATE ON articles
      BEGIN
        SELECT RAISE(ABORT, 'simulated restore failure');
      END;
    `);
    try {
      expect(() =>
        applySettingsMutation('restore_archived_training', 'true'),
      ).toThrow(/simulated restore failure/);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS temp._abort_restore_articles;');
    }

    expect(
      db
        .prepare(
          'SELECT COUNT(*) AS c FROM user_preference_memory WHERE id = ?',
        )
        .get(pref.id),
    ).toEqual({ c: 0 });
    expect(
      db
        .prepare(
          'SELECT COUNT(*) AS c FROM user_preference_memory_archive WHERE original_id = ?',
        )
        .get(pref.id),
    ).toEqual({ c: 1 });
    expect(
      db
        .prepare(
          "SELECT metadata FROM user_interactions WHERE article_id = 'tx-art-1'",
        )
        .get(),
    ).toEqual(fencedInteraction);
  });

  it('validates, trims, normalizes, persists, and loads global filter rules via POST /api/settings and /settings loader', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { MAX_FEED_FILTER_RULES_CHARS } =
      await import('#lib/server/feed/filter-rules.ts');
    const { load: loadSettings } = await import('../../settings/+page.server');
    const db = getDb();

    // 1. Individual key mutations trim and normalize newline-separated rules
    const blockRes = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'global_block_rules',
          value: '  Sponsored  \r\n\n  title:Podcast  \n',
        }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
    expect(blockRes.status).toBe(200);
    expect(await blockRes.json()).toMatchObject({
      success: true,
      globalBlockRules: 'Sponsored\ntitle:Podcast',
      globalKeepRules: '',
    });

    const keepRes = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'global_keep_rules',
          value: '  SQLite \n\n  tag:release  ',
        }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
    expect(keepRes.status).toBe(200);
    expect(await keepRes.json()).toMatchObject({
      success: true,
      globalBlockRules: 'Sponsored\ntitle:Podcast',
      globalKeepRules: 'SQLite\ntag:release',
    });

    // Settings loader returns the saved normalized global rules
    const loaded = (await loadSettings({
      locals: { sessionId: 'test-session' },
    } as never)) as {
      globalBlockRules: string;
      globalKeepRules: string;
    };
    expect(loaded.globalBlockRules).toBe('Sponsored\ntitle:Podcast');
    expect(loaded.globalKeepRules).toBe('SQLite\ntag:release');

    // 2. Rejects combined length exceeding MAX_FEED_FILTER_RULES_CHARS with HTTP 400
    const tooLongRes = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'global_filter_rules',
          value: JSON.stringify({
            global_block_rules: 'a'.repeat(2500),
            global_keep_rules: 'b'.repeat(MAX_FEED_FILTER_RULES_CHARS - 2499),
          }),
        }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
    expect(tooLongRes.status).toBe(400);
    const tooLongPayload = (await tooLongRes.json()) as {
      success: boolean;
      message: string;
      field: string;
    };
    expect(tooLongPayload.success).toBe(false);
    expect(tooLongPayload.message).toContain(
      String(MAX_FEED_FILTER_RULES_CHARS),
    );
    expect(tooLongPayload.field).toBe('global_block_rules');

    // 3. Atomic global_filter_rules mutation saves both and clears cleanly
    const clearRes = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'global_filter_rules',
          value: JSON.stringify({
            global_block_rules: '   \n  ',
            global_keep_rules: '',
          }),
        }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toMatchObject({
      success: true,
      globalBlockRules: '',
      globalKeepRules: '',
    });
    expect(
      db
        .prepare(
          "SELECT key, value FROM app_settings WHERE key IN ('global_block_rules', 'global_keep_rules') ORDER BY key",
        )
        .all(),
    ).toEqual([
      { key: 'global_block_rules', value: '' },
      { key: 'global_keep_rules', value: '' },
    ]);
  });

  it('validates, persists, and clears global_mark_read_rules and global_auto_save_rules atomically', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { MAX_FEED_FILTER_RULES_CHARS } =
      await import('#lib/server/feed/filter-rules.ts');
    const db = getDb();

    const saveRes = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'global_filter_rules',
          value: JSON.stringify({
            global_block_rules: '  Sponsored  ',
            global_keep_rules: '',
            global_mark_read_rules: '  title:patch notes \r\n\n tag:changelog ',
            global_auto_save_rules: '  tag:security \n author:Jane Doe ',
          }),
        }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
    expect(saveRes.status).toBe(200);
    expect(await saveRes.json()).toMatchObject({
      success: true,
      globalBlockRules: 'Sponsored',
      globalKeepRules: '',
      globalMarkReadRules: 'title:patch notes\ntag:changelog',
      globalAutoSaveRules: 'tag:security\nauthor:Jane Doe',
    });

    const overCapRes = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'global_filter_rules',
          value: JSON.stringify({
            global_mark_read_rules: 'm'.repeat(2000),
            global_auto_save_rules: 'a'.repeat(
              MAX_FEED_FILTER_RULES_CHARS - 1999,
            ),
          }),
        }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
    expect(overCapRes.status).toBe(400);
    expect(await overCapRes.json()).toMatchObject({
      success: false,
      field: 'global_auto_save_rules',
    });

    const clearRes = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'global_filter_rules',
          value: JSON.stringify({
            global_block_rules: '',
            global_keep_rules: '',
            global_mark_read_rules: '',
            global_auto_save_rules: '',
          }),
        }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
    expect(clearRes.status).toBe(200);
    expect(
      db
        .prepare(
          "SELECT key, value FROM app_settings WHERE key IN ('global_block_rules', 'global_keep_rules', 'global_mark_read_rules', 'global_auto_save_rules') ORDER BY key",
        )
        .all(),
    ).toEqual([
      { key: 'global_auto_save_rules', value: '' },
      { key: 'global_block_rules', value: '' },
      { key: 'global_keep_rules', value: '' },
      { key: 'global_mark_read_rules', value: '' },
    ]);
  });

  it('validates, persists, and clears global_auto_tag_rules atomically and rejects malformed lines', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const saveRes = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'global_filter_rules',
          value: JSON.stringify({
            global_auto_tag_rules:
              '  security <= tag:cve \r\n\n must-read <= author:Jane Doe ',
          }),
        }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
    expect(saveRes.status).toBe(200);
    expect(await saveRes.json()).toMatchObject({
      success: true,
      globalAutoTagRules: 'security <= tag:cve\nmust-read <= author:Jane Doe',
    });

    const badRes = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'global_filter_rules',
          value: JSON.stringify({
            global_auto_tag_rules: 'invalid line without arrow',
          }),
        }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toMatchObject({
      success: false,
      field: 'global_auto_tag_rules',
    });

    const clearSingleRes = await POST({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'global_auto_tag_rules',
          value: '',
        }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
    expect(clearSingleRes.status).toBe(200);
    expect(
      db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'global_auto_tag_rules'",
        )
        .get(),
    ).toEqual({ value: '' });
  });
});
