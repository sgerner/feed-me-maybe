import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { getDb } from './index';
import { initializeDatabase } from './migrate';
import { createTestDb, type TestDbHandle } from './test-db';

describe('Database initialization', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-db-index-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('should get database instance', () => {
    const db = getDb();
    expect(db).toBeDefined();
    expect(db.open).toBe(true);
  });

  it('should create tables on initialization', () => {
    initializeDatabase();

    const db = getDb();
    expect(db.pragma('table_info(articles)')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'external_url' }),
      ]),
    );
    expect(db.pragma('table_info(feeds)')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'fetch_full_text' }),
        expect.objectContaining({ name: 'css_selector' }),
      ]),
    );

    // Verify sessions table exists
    const sessionsResult = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'",
      )
      .get();
    expect(sessionsResult).toBeDefined();
    expect((sessionsResult as { name: string }).name).toBe('sessions');

    // Verify app_settings table exists
    const settingsResult = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='app_settings'",
      )
      .get();
    expect(settingsResult).toBeDefined();
    expect((settingsResult as { name: string }).name).toBe('app_settings');
  });

  it('should store and retrieve app settings', async () => {
    const { getDb } = await import('./index');
    const db = getDb();

    // Insert a setting
    db.prepare(
      'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('test_key', 'test_value', Date.now());

    // Read it back
    const row = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get('test_key') as { value: string };

    expect(row).toBeDefined();
    expect(row.value).toBe('test_value');
  });

  it('preserves reader state in a live SQLite backup and reapplies migrations safely', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'feed-db-backup-'));
    try {
      const { getDb } = await import('./index');
      const { initializeDatabase } = await import('./migrate');
      const db = getDb();
      const now = Date.now();
      db.prepare(
        'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
      ).run('backup-feed', 'https://example.com/rss', now, now);
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, read, saved, fetched_at, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?)',
      ).run(
        'backup-article',
        'backup-feed',
        'https://example.com/story',
        now,
        now,
        now,
      );

      const versions = db
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .pluck()
        .all();
      expect(versions).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
      ]);
      expect(db.pragma('table_info(articles)')).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'boosted' })]),
      );
      const articleIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'articles'",
        )
        .pluck()
        .all();
      expect(articleIndexes).toContain('idx_articles_feed_url_noguid');
      expect(articleIndexes).toContain('idx_articles_feed_url_lookup');
      expect(articleIndexes).not.toContain('idx_articles_feed_url');
      initializeDatabase();
      expect(
        db
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual(versions);

      const backupPath = join(directory, 'backup.db');
      await db.backup(backupPath);
      const restored = new Database(backupPath, { readonly: true });
      try {
        expect(restored.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(
          restored
            .prepare('SELECT read, saved FROM articles WHERE id = ?')
            .get('backup-article'),
        ).toEqual({
          read: 1,
          saved: 1,
        });
      } finally {
        restored.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('registers deterministic strip_html on in-memory SQLite connections', async () => {
    const { registerDbFunctions } = await import('./index');
    const memoryDb = new Database(':memory:');
    try {
      registerDbFunctions(memoryDb);
      const stripped = memoryDb
        .prepare('SELECT strip_html(?) AS plain')
        .pluck()
        .get('<p class="secret-attr">Hello &amp; <strong>world</strong></p>');
      expect(stripped).toBe('Hello & world');
    } finally {
      memoryDb.close();
    }
  });

  it('backfills raw_mass and caps unbounded strength to 1.0 in migration 14', async () => {
    const { getDb } = await import('./index');
    const { initializeDatabase } = await import('./migrate');
    const db = getDb();
    const now = Date.now();

    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)',
    ).run(
      'legacy-saturated',
      'topic:ai',
      'topic',
      'positive',
      5.4,
      8,
      now,
      '',
      now,
    );
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)',
    ).run(
      'legacy-subunit',
      'topic:systems',
      'topic',
      'positive',
      0.45,
      1,
      now,
      '',
      now,
    );
    db.prepare('DELETE FROM schema_migrations WHERE version = 14').run();
    db.prepare(
      "UPDATE app_settings SET value = 'false' WHERE key = 'ranking_rebuild_pending'",
    ).run();

    initializeDatabase();

    const saturated = db
      .prepare(
        'SELECT strength, raw_mass FROM user_preference_memory WHERE id = ?',
      )
      .get('legacy-saturated') as { strength: number; raw_mass: number };
    const subunit = db
      .prepare(
        'SELECT strength, raw_mass FROM user_preference_memory WHERE id = ?',
      )
      .get('legacy-subunit') as { strength: number; raw_mass: number };
    const rebuildPending = db
      .prepare(
        "SELECT value FROM app_settings WHERE key = 'ranking_rebuild_pending'",
      )
      .get() as { value: string } | undefined;

    expect(saturated.strength).toBe(1);
    expect(saturated.raw_mass).toBeCloseTo(5.4, 5);
    expect(subunit.strength).toBeCloseTo(0.45, 5);
    expect(subunit.raw_mass).toBeCloseTo(0.45, 5);
    expect(rebuildPending?.value).toBe('true');
  });

  it('backfills articles.boosted from active boost interactions during migration 15', async () => {
    const { getDb } = await import('./index');
    const { initializeDatabase } = await import('./migrate');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('mig15-feed', 'https://example.com/mig15.xml', now, now);

    const insertArticle = db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, thumbs_up, thumbs_down, rejected, boosted, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)',
    );
    insertArticle.run(
      'mig15-active-boost',
      'mig15-feed',
      'https://example.com/mig15-1',
      1,
      0,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'mig15-undone-boost',
      'mig15-feed',
      'https://example.com/mig15-2',
      1,
      0,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'mig15-plain-like',
      'mig15-feed',
      'https://example.com/mig15-3',
      1,
      0,
      0,
      now,
      now,
      now,
    );

    const insertInteraction = db.prepare(
      'INSERT OR REPLACE INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    );
    insertInteraction.run(
      'mig15-i1',
      'mig15-active-boost',
      'boost',
      now - 1000,
      '{}',
    );
    insertInteraction.run(
      'mig15-i2',
      'mig15-undone-boost',
      'boost',
      now - 1000,
      JSON.stringify({ undone_at: now - 500 }),
    );
    insertInteraction.run(
      'mig15-i3',
      'mig15-plain-like',
      'thumbs_up',
      now - 1000,
      '{}',
    );

    db.prepare('DELETE FROM schema_migrations WHERE version = 15').run();
    initializeDatabase();

    expect(
      db
        .prepare(
          "SELECT id, boosted FROM articles WHERE id LIKE 'mig15-%' ORDER BY id",
        )
        .all(),
    ).toEqual([
      { id: 'mig15-active-boost', boosted: 1 },
      { id: 'mig15-plain-like', boosted: 0 },
      { id: 'mig15-undone-boost', boosted: 0 },
    ]);
  });
});
