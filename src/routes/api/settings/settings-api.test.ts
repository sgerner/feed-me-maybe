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
    expect(
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .get('sp-archive-hidden'),
    ).toEqual({ heuristic_score: 40 });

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
         (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at)
       VALUES
         ('pref-pos-systems', 'topic:systems', 'topic', 'positive', 0.85, 5, ?, '', ?),
         ('pref-neg-systems', 'topic:systems', 'topic', 'negative', 0.25, 1, ?, '', ?),
         ('pref-neg-obits', 'topic:obits', 'topic', 'negative', 1.0, 5, ?, '', ?)`,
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
    // Provider switch sets respectRateLimit: false so recently refreshed items run immediately.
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
    // Every row—including recovered auto-hides (#274 skipScoreUpdate)—receives exactly 1 score write.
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
      const expected =
        id === 'p-manual-hidden' ? 40 : calculateHeuristicScore(id, { db });
      expect(actual.heuristic_score).toBe(expected);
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
});
