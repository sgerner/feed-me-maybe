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
      expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
      const articleIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'articles'",
        )
        .pluck()
        .all();
      expect(articleIndexes).toContain('idx_articles_feed_url_noguid');
      expect(articleIndexes).toContain('idx_articles_feed_url_lookup');
      expect(articleIndexes).toContain('idx_articles_url');
      expect(articleIndexes).toContain('idx_articles_normalized_title');
      expect(articleIndexes).not.toContain('idx_articles_feed_url');
      const aiMetadataIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'article_ai_metadata'",
        )
        .pluck()
        .all();
      expect(aiMetadataIndexes).toContain(
        'idx_article_ai_metadata_status_recency',
      );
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

  it('upgrades a populated production v13 database to migration 14 with normalized titles, provider/model backfill, triggers, and indexes', async () => {
    const upgradeDir = mkdtempSync(join(tmpdir(), 'feed-db-v13-upgrade-'));
    const upgradeDbPath = join(upgradeDir, 'prod-v13.db');
    const previousDbUrl = process.env.DATABASE_URL;
    const { closeDb, getDb, registerDbFunctions } = await import('./index');
    const { initializeDatabase } = await import('./migrate');

    try {
      // Seed a baseline schema, then strip Migration 14 columns/triggers/indexes
      // to match the exact production Migration 13 database layout.
      closeDb();
      process.env.DATABASE_URL = upgradeDbPath;
      initializeDatabase();
      closeDb();

      const rawV13 = new Database(upgradeDbPath);
      try {
        registerDbFunctions(rawV13);
        rawV13.pragma('foreign_keys = OFF');
        rawV13.exec(`
          DROP TRIGGER IF EXISTS articles_normalized_title_after_insert;
          DROP TRIGGER IF EXISTS articles_normalized_title_after_update;
          DROP INDEX IF EXISTS idx_articles_url;
          DROP INDEX IF EXISTS idx_articles_normalized_title;
          DROP INDEX IF EXISTS idx_article_ai_metadata_status_recency;
          ALTER TABLE articles DROP COLUMN normalized_title;
          ALTER TABLE article_ai_metadata DROP COLUMN provider_id;
          ALTER TABLE article_ai_metadata DROP COLUMN model_id;
          ALTER TABLE article_ai_metadata DROP COLUMN custom_base_url;
          DELETE FROM schema_migrations WHERE version >= 14;
        `);
        rawV13.pragma('foreign_keys = ON');

        expect(
          rawV13
            .prepare('SELECT version FROM schema_migrations ORDER BY version')
            .pluck()
            .all(),
        ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);

        const now = Date.now();
        rawV13
          .prepare(
            'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
          )
          .run('v13-feed', 'https://example.com/v13.xml', 'V13 Feed', now, now);

        rawV13
          .prepare(
            `INSERT INTO provider_configs
             (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
             VALUES ('cfg-inactive', 'deepseek', 'deepseek-chat', 'enc', 'nonce', NULL, 0, ?, ?),
                    ('cfg-active', 'openrouter', 'anthropic/claude-3.5-haiku', 'enc', 'nonce', 'https://gateway.example/v1///', 1, ?, ?)`,
          )
          .run(now - 1000, now - 1000, now, now);

        const over239Title = `<h1>${'A'.repeat(255)}</h1>`;
        const insertV13Article = rawV13.prepare(
          `INSERT INTO articles
           (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
           VALUES (?, 'v13-feed', ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        insertV13Article.run(
          'v13-html-title',
          'g-1',
          'https://example.com/v13-1',
          '  <strong>Breaking &amp; Systems</strong>  ',
          'Summary 1',
          'Body 1',
          now,
          now,
          now,
        );
        insertV13Article.run(
          'v13-long-title',
          'g-2',
          'https://example.com/v13-2',
          over239Title,
          'Summary 2',
          'Body 2',
          now,
          now,
          now,
        );
        insertV13Article.run(
          'v13-failed-art',
          'g-3',
          'https://example.com/v13-3',
          'Failed Story',
          'Summary 3',
          'Body 3',
          now,
          now,
          now,
        );

        rawV13
          .prepare(
            `INSERT INTO article_ai_metadata
             (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
             VALUES
               ('m-ready', 'v13-html-title', 'Existing ready summary', 'ready', '', ?, ?),
               ('m-pending', 'v13-long-title', '', 'pending', '', NULL, ?),
               ('m-failed', 'v13-failed-art', '', 'failed', 'HTTP 429', ?, ?)`,
          )
          .run(now, now, now, now, now);
      } finally {
        rawV13.close();
      }

      // Run startup upgrade from Migration 13 -> Migration 14
      initializeDatabase();
      const upgraded = getDb();

      expect(
        upgraded
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
      expect(upgraded.pragma('integrity_check', { simple: true })).toBe('ok');

      // Existing v13 titles backfilled accurately
      expect(
        upgraded
          .prepare('SELECT id, normalized_title FROM articles ORDER BY id')
          .all(),
      ).toEqual([
        { id: 'v13-failed-art', normalized_title: 'failed story' },
        { id: 'v13-html-title', normalized_title: 'breaking & systems' },
        { id: 'v13-long-title', normalized_title: 'a'.repeat(239) },
      ]);

      // Ready AI metadata backfilled with active provider/model/normalized base URL; non-ready untouched
      expect(
        upgraded
          .prepare(
            `SELECT article_id, analysis_status, provider_id, model_id, custom_base_url
             FROM article_ai_metadata
             ORDER BY article_id`,
          )
          .all(),
      ).toEqual([
        {
          article_id: 'v13-failed-art',
          analysis_status: 'failed',
          provider_id: '',
          model_id: '',
          custom_base_url: '',
        },
        {
          article_id: 'v13-html-title',
          analysis_status: 'ready',
          provider_id: 'openrouter',
          model_id: 'anthropic/claude-3.5-haiku',
          custom_base_url: 'https://gateway.example/v1',
        },
        {
          article_id: 'v13-long-title',
          analysis_status: 'pending',
          provider_id: '',
          model_id: '',
          custom_base_url: '',
        },
      ]);

      // Post-upgrade INSERT and UPDATE triggers maintain normalized_title
      const postNow = Date.now();
      upgraded
        .prepare(
          `INSERT INTO articles
           (id, feed_id, guid, url, title, fetched_at, created_at, updated_at)
           VALUES ('v14-inserted', 'v13-feed', 'g-4', 'https://example.com/v14-4', '<em>New &amp; Improved</em>', ?, ?, ?)`,
        )
        .run(postNow, postNow, postNow);
      expect(
        upgraded
          .prepare(
            "SELECT normalized_title FROM articles WHERE id = 'v14-inserted'",
          )
          .pluck()
          .get(),
      ).toBe('new & improved');

      upgraded
        .prepare("UPDATE articles SET title = ? WHERE id = 'v14-inserted'")
        .run('<h2>Updated Headline</h2>');
      expect(
        upgraded
          .prepare(
            "SELECT normalized_title FROM articles WHERE id = 'v14-inserted'",
          )
          .pluck()
          .get(),
      ).toBe('updated headline');
    } finally {
      closeDb();
      if (previousDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousDbUrl;
      }
      initializeDatabase();
      rmSync(upgradeDir, { recursive: true, force: true });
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
});
