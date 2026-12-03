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
    ).run('i-1', 'article-1', 'hide', now, '{}');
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
    const interactions = db
      .prepare('SELECT COUNT(*) as c FROM user_interactions')
      .get() as { c: number };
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
    expect(interactions.c).toBe(0);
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
      'cb-pos-filter',
      'negative_filter:obituary',
      'negative_filter',
      'positive',
      1.0,
      4,
      now,
      '',
      now,
    );

    // Deleting the counterbalancing positive preference hides cb-unread-sibling while skipping read/saved and keeping open/cleared items off /
    applySettingsMutation('delete_pref_cb-pos-filter', 'true');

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
});
