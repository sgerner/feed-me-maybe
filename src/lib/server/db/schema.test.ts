import Database from 'better-sqlite3';
import {
  generateSQLiteDrizzleJson,
  generateSQLiteMigration,
} from 'drizzle-kit/api';
import { describe, expect, it } from 'vitest';
import type {
  ArchivedPreferenceInputRow,
  PreferenceMemoryInputRow,
} from '../preferences';
import * as schema from './schema';
import { createTestDb, insertTestFeed, insertTestArticle } from './test-db';

function listTablesAndColumns(db: Database.Database): Record<string, string[]> {
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%'
         AND name NOT LIKE 'article_search%'
       ORDER BY name`,
    )
    .pluck()
    .all() as string[];

  const result: Record<string, string[]> = {};
  for (const table of tables) {
    result[table] = (
      db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    )
      .map((col) => col.name)
      .sort();
  }
  return result;
}

function listIndexes(db: Database.Database): string[] {
  return (
    db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'index'
           AND name NOT LIKE 'sqlite_autoindex_%'
           AND tbl_name NOT LIKE 'article_search%'
         ORDER BY name`,
      )
      .pluck()
      .all() as string[]
  ).filter(
    (name) =>
      // Drizzle names inline .unique() constraints `<table>_<col>_unique`,
      // whereas raw SQLite DDL creates `sqlite_autoindex_<table>_<n>`.
      !name.endsWith('_unique'),
  );
}

describe('Drizzle schema parity with runtime migrations', () => {
  it('generates valid executable SQLite SQL and matches runtime tables, columns, and indexes', async () => {
    const emptySnapshot = await generateSQLiteDrizzleJson({});
    const currentSnapshot = await generateSQLiteDrizzleJson(schema);
    const statements = await generateSQLiteMigration(
      emptySnapshot,
      currentSnapshot,
    );

    expect(statements.length).toBeGreaterThan(0);

    const drizzleDb = new Database(':memory:');
    const runtimeHandle = createTestDb('feed-me-maybe-schema-parity-');
    try {
      for (const statement of statements) {
        drizzleDb.exec(statement);
      }

      const runtimeIndexes = listIndexes(runtimeHandle.db);
      expect(listTablesAndColumns(drizzleDb)).toEqual(
        listTablesAndColumns(runtimeHandle.db),
      );
      expect(listIndexes(drizzleDb)).toEqual(runtimeIndexes);
      expect(runtimeIndexes).toEqual(
        expect.arrayContaining([
          'idx_articles_url',
          'idx_articles_normalized_title',
          'idx_articles_unread_visible_fetched',
          'idx_interactions_preference_hide',
          'idx_article_ai_metadata_status_recency',
          'idx_articles_recovery_uncleared_order',
          'idx_articles_feed_recovery_uncleared_order',
          'idx_articles_state_watermark',
          'idx_article_state_history_watermark',
          'idx_user_interactions_visibility_active',
          'idx_user_interactions_visibility_manual',
          'idx_user_interactions_manual_watermark',
          'idx_webhook_deliveries_webhook_activity',
          'idx_webhook_deliveries_webhook_status_updated',
          'idx_fetch_logs_prunable_created',
          'idx_fetch_logs_feed_success_completed',
          'idx_jobs_active_delivery_lookup',
          'idx_jobs_active_webhook_lookup',
          'idx_app_error_logs_source_created',
        ]),
      );
    } finally {
      drizzleDb.close();
      runtimeHandle.cleanup();
    }
  });

  it('upgrades active and archived votes without changing their count or age', async () => {
    const handle = createTestDb('feed-me-maybe-evidence-upgrade-');
    const { db } = handle;
    try {
      const { runVersionedMigrations } = await import('./migrate');
      const {
        resolveNetPreferences,
        resolveArchivedPreferences,
        updatePreferenceMemoryFromInteractions,
        DECAY_HALF_LIFE_DAYS,
      } = await import('../preferences');
      const now = Date.now();
      const old = now - DECAY_HALF_LIFE_DAYS * 86_400_000;
      db.exec(`ALTER TABLE user_preference_memory DROP COLUMN evidence_mass;
        ALTER TABLE user_preference_memory_archive DROP COLUMN evidence_mass;
        DELETE FROM schema_migrations WHERE version = 263`);
      db.prepare(
        `INSERT INTO user_preference_memory
        (id, type, label, polarity, strength, evidence_count, last_reinforced, created_at)
        VALUES ('existing','topic','topic:science','negative',1,3,?,?)`,
      ).run(old, old);
      db.prepare(
        `INSERT INTO user_preference_memory_archive
        (original_id, type, label, polarity, strength, evidence_count, last_reinforced,
         created_at, archive_reason, archived_at)
        VALUES ('archive','topic','topic:nature','positive',1,4,?,?,'user_deleted',?)`,
      ).run(old, old, now);
      runVersionedMigrations();
      runVersionedMigrations();

      const active = () =>
        db
          .prepare("SELECT * FROM user_preference_memory WHERE id = 'existing'")
          .get() as PreferenceMemoryInputRow;
      const archive = db
        .prepare('SELECT * FROM user_preference_memory_archive')
        .all() as ArchivedPreferenceInputRow[];
      expect(active().evidence_mass).toBeNull();
      expect(resolveNetPreferences([active()], { now })[0]).toMatchObject({
        evidenceCount: 3,
        negativeDecayedEvidence: 1.5,
      });
      expect(resolveArchivedPreferences(archive, { now })[0]).toMatchObject({
        evidenceCount: 4,
        positiveDecayedEvidence: 2,
      });

      const feedId = insertTestFeed(db);
      const articleId = insertTestArticle(db, {
        feedId,
        categories: '["Science"]',
      });
      updatePreferenceMemoryFromInteractions(
        [{ articleId, type: 'hide' }],
        now,
      );
      expect(active()).toMatchObject({
        evidence_count: 4,
        evidence_mass: 2.5,
        last_reinforced: now,
      });
      expect(
        resolveNetPreferences([{ ...active(), evidence_mass: 0 }], { now })[0]
          .negativeDecayedEvidence,
      ).toBe(0);
    } finally {
      handle.cleanup();
    }
  });

  it('upgrades hidden feed lookups to seek in chronological order without sorting', async () => {
    const handle = createTestDb('feed-me-maybe-hidden-order-');
    const { db } = handle;
    try {
      const { runVersionedMigrations } = await import('./migrate');
      const { buildAutoHiddenWhereClause } = await import('../feed/articles');
      const { chronologicalOrderByClause, effectiveTimestampExpression } =
        await import('../ranking');
      db.exec(`DROP INDEX idx_articles_feed_hidden_order;
        DELETE FROM schema_migrations WHERE version = 268`);
      runVersionedMigrations();
      runVersionedMigrations();

      const now = Date.now();
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT a.id FROM articles a
           WHERE a.feed_id = ?
             AND (a.snoozed_until IS NULL OR a.snoozed_until <= ?)
             AND ${buildAutoHiddenWhereClause('a')}
             AND ${effectiveTimestampExpression('a')} <= ?
           ORDER BY ${chronologicalOrderByClause('newest', 'a')}
           LIMIT 1`,
        )
        .all('feed', now, now) as Array<{ detail: string }>;
      const details = plan.map((row) => row.detail).join('\n');
      expect(details).toContain(
        'SEARCH a USING INDEX idx_articles_feed_hidden_order',
      );
      expect(details).not.toContain('TEMP B-TREE');
    } finally {
      handle.cleanup();
    }
  });

  it('indexes only active preference hides in existing libraries, including after undo and restore', async () => {
    const handle = createTestDb('feed-me-maybe-auto-hide-index-');
    const { db } = handle;
    try {
      db.exec(`DROP INDEX idx_interactions_preference_hide;
        DELETE FROM schema_migrations WHERE version=262`);
      const now = Date.now();
      const feedId = insertTestFeed(db, { now });
      const log =
        db.prepare(`INSERT INTO user_interactions(id,article_id,interaction_type,timestamp,metadata)
      VALUES (?,?,?,?,?)`);
      const active = { auto: true, reason: 'preference_model' };
      for (const [id, metadata] of [
        ['match', active],
        ['undo', { ...active, undone_at: now }],
        ['manual', { auto: false, reason: 'preference_model' }],
        ['filter', { auto: true, reason: 'filter_rule' }],
        ['opening', { auto: true, reason: 'hide_on_open' }],
        ['wrong-type', active],
        ['malformed', '{'],
      ] as const) {
        insertTestArticle(db, { id, feedId, hidden: true, now });
        log.run(
          id,
          id,
          id === 'wrong-type' ? 'open' : 'hide',
          now,
          typeof metadata === 'string' ? metadata : JSON.stringify(metadata),
        );
      }
      log.run('second', 'match', 'hide', now, JSON.stringify(active));
      const { runVersionedMigrations } = await import('./migrate');
      runVersionedMigrations();
      runVersionedMigrations();
      db.exec('ANALYZE');
      const { reconcileAutoHiddenArticlesWithDetails } =
        await import('../preferences');
      const remaining = () =>
        reconcileAutoHiddenArticlesWithDetails({
          db,
          now,
          allowUnhide: false,
          skipScoreUpdate: true,
        }).remainingAutoHiddenIds.sort();
      expect(remaining()).toEqual(['match']);
      const change = db.prepare(
        "UPDATE user_interactions SET metadata=json_set(metadata,'$.undone_at',?) WHERE article_id=?",
      );
      change.run(now, 'match');
      expect(remaining()).toEqual([]);
      change.run(0, 'undo');
      expect(remaining()).toEqual(['undo']);
      const { ACTIVE_PREFERENCE_HIDE } = await import('./preference-hide');
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT article_id FROM user_interactions INDEXED BY idx_interactions_preference_hide WHERE ${ACTIVE_PREFERENCE_HIDE}`,
        )
        .all();
      expect(plan).toContainEqual(
        expect.objectContaining({
          detail: expect.stringContaining('idx_interactions_preference_hide'),
        }),
      );
    } finally {
      handle.cleanup();
    }
  });

  it('backfills articles.feed_content only for summary and full rows in migration 228', async () => {
    const runtimeHandle = createTestDb('feed-me-maybe-mig-228-');
    try {
      const db = runtimeHandle.db;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('f-228', 'https://example.com/228.xml', 'Mig 228 Feed', 1, ?, ?)`,
      ).run(now, now);
      const insertArticle = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, feed_content, body_origin, fetched_at, created_at, updated_at)
         VALUES (?, 'f-228', ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      );
      insertArticle.run(
        'a-summary',
        'https://example.com/s',
        'Summary Row',
        'Short summary',
        '<p>Summary feed HTML</p>',
        'summary',
        now,
        now,
        now,
      );
      insertArticle.run(
        'a-full',
        'https://example.com/f',
        'Full Row',
        'Full summary',
        '<p>Full feed HTML</p>',
        'full',
        now,
        now,
        now,
      );
      insertArticle.run(
        'a-crawled',
        'https://example.com/c',
        'Crawled Row',
        'Crawled summary',
        '<p>Publisher crawled HTML</p>',
        'crawled',
        now,
        now,
        now,
      );
      insertArticle.run(
        'a-empty',
        'https://example.com/e',
        'Empty Row',
        '',
        '',
        'empty',
        now,
        now,
        now,
      );

      db.prepare('DELETE FROM schema_migrations WHERE version = 228').run();
      const { initializeDatabase } = await import('./migrate');
      initializeDatabase();

      const rows = db
        .prepare(
          'SELECT id, body_origin, feed_content FROM articles ORDER BY id',
        )
        .all() as Array<{
        id: string;
        body_origin: string;
        feed_content: string | null;
      }>;
      expect(rows).toEqual([
        { id: 'a-crawled', body_origin: 'crawled', feed_content: null },
        { id: 'a-empty', body_origin: 'empty', feed_content: null },
        {
          id: 'a-full',
          body_origin: 'full',
          feed_content: '<p>Full feed HTML</p>',
        },
        {
          id: 'a-summary',
          body_origin: 'summary',
          feed_content: '<p>Summary feed HTML</p>',
        },
      ]);
    } finally {
      runtimeHandle.cleanup();
    }
  });

  it('generates idx_articles_state_watermark SQL without updated_at matching runtime DDL', async () => {
    const emptySnapshot = await generateSQLiteDrizzleJson({});
    const currentSnapshot = await generateSQLiteDrizzleJson(schema);
    const statements = await generateSQLiteMigration(
      emptySnapshot,
      currentSnapshot,
    );

    const drizzleDb = new Database(':memory:');
    const runtimeHandle = createTestDb('feed-me-maybe-watermark-parity-');
    try {
      for (const statement of statements) {
        drizzleDb.exec(statement);
      }

      const drizzleSql = drizzleDb
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_articles_state_watermark'",
        )
        .pluck()
        .get() as string | undefined;
      const runtimeSql = runtimeHandle.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_articles_state_watermark'",
        )
        .pluck()
        .get() as string | undefined;

      expect(drizzleSql).toBeDefined();
      expect(runtimeSql).toBeDefined();
      expect(drizzleSql).not.toMatch(/updated_at/i);
      expect(runtimeSql).not.toMatch(/updated_at/i);
      expect(drizzleSql).toContain('saved_at');

      const normalizeIndexSql = (sqlText: string) =>
        sqlText
          .replace(/`/g, '')
          .replace(/"/g, '')
          .replace(/\barticles\./gi, '')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();

      expect(normalizeIndexSql(drizzleSql!)).toBe(
        normalizeIndexSql(runtimeSql!),
      );
    } finally {
      drizzleDb.close();
      runtimeHandle.cleanup();
    }
  });

  it('recreates idx_articles_feed_url_noguid scoped by LOWER(TRIM(title)) in migration 230 and stays idempotent', async () => {
    const runtimeHandle = createTestDb('feed-me-maybe-mig-230-');
    try {
      const db = runtimeHandle.db;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('f-230', 'https://example.com/230.xml', 'Mig 230 Feed', 1, ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, fetched_at, created_at, updated_at)
         VALUES ('a-legacy', 'f-230', '', 'https://example.com/shared', 'First Briefing', ?, ?, ?)`,
      ).run(now, now, now);

      // Simulate pre-230 database with URL-only idx_articles_feed_url_noguid
      db.exec(`
        DROP INDEX IF EXISTS idx_articles_feed_url_noguid;
        CREATE UNIQUE INDEX idx_articles_feed_url_noguid
          ON articles(feed_id, url)
          WHERE guid IS NULL OR guid = '';
      `);
      db.prepare('DELETE FROM schema_migrations WHERE version = 230').run();

      const { initializeDatabase } = await import('./migrate');
      initializeDatabase();
      // Second startup must remain idempotent
      initializeDatabase();

      const indexSql = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_articles_feed_url_noguid'",
        )
        .pluck()
        .get() as string;
      expect(indexSql).toMatch(/LOWER\s*\(\s*TRIM\s*\(\s*title\s*\)\s*\)/i);

      // Distinct title at the same guid-less URL succeeds
      expect(() =>
        db
          .prepare(
            `INSERT INTO articles (id, feed_id, guid, url, title, fetched_at, created_at, updated_at)
             VALUES ('a-second', 'f-230', '', 'https://example.com/shared', 'Second Briefing', ?, ?, ?)`,
          )
          .run(now, now, now),
      ).not.toThrow();

      // Same title (ignoring case and outer whitespace) at the same guid-less URL is rejected
      expect(() =>
        db
          .prepare(
            `INSERT INTO articles (id, feed_id, guid, url, title, fetched_at, created_at, updated_at)
             VALUES ('a-dup', 'f-230', '', 'https://example.com/shared', '  first briefing  ', ?, ?, ?)`,
          )
          .run(now, now, now),
      ).toThrow(/UNIQUE constraint failed/);
    } finally {
      runtimeHandle.cleanup();
    }
  });

  it('backfills denormalized reading checkpoint columns from active user_interactions in migration 231', async () => {
    const runtimeHandle = createTestDb('feed-me-maybe-mig-231-');
    try {
      const db = runtimeHandle.db;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('f-231', 'https://example.com/231.xml', 'Mig 231 Feed', 1, ?, ?)`,
      ).run(now, now);
      const insertArticle = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, saved, saved_at, fetched_at, created_at, updated_at)
         VALUES (?, 'f-231', ?, ?, 1, ?, ?, ?, ?)`,
      );
      insertArticle.run(
        'a-active',
        'https://example.com/active',
        'Active Checkpoint',
        now,
        now,
        now,
        now,
      );
      insertArticle.run(
        'a-undone',
        'https://example.com/undone',
        'Undone Checkpoint',
        now - 1000,
        now - 1000,
        now - 1000,
        now - 1000,
      );

      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, metadata, timestamp)
         VALUES ('ui-active', 'a-active', 'reading_checkpoint', ?, ?)`,
      ).run(
        JSON.stringify({
          ratio: 0.42,
          headingId: 'platform-dynamics',
          headingText: 'Platform dynamics',
          updatedAt: now + 500,
        }),
        now + 500,
      );
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, metadata, timestamp)
         VALUES ('ui-undone', 'a-undone', 'reading_checkpoint', ?, ?)`,
      ).run(
        JSON.stringify({
          ratio: 0.65,
          headingId: 'old-sec',
          headingText: 'Old Sec',
          updatedAt: now,
          undone_at: now + 100,
        }),
        now,
      );

      // Re-run migration 231
      db.prepare('DELETE FROM schema_migrations WHERE version = 231').run();
      const { initializeDatabase } = await import('./migrate');
      initializeDatabase();

      const rows = db
        .prepare(
          `SELECT id, reading_progress_ratio, reading_checkpoint_heading_id, reading_checkpoint_heading_text, reading_checkpoint_updated_at
           FROM articles
           ORDER BY id`,
        )
        .all();

      expect(rows).toEqual([
        {
          id: 'a-active',
          reading_progress_ratio: 0.42,
          reading_checkpoint_heading_id: 'platform-dynamics',
          reading_checkpoint_heading_text: 'Platform dynamics',
          reading_checkpoint_updated_at: now + 500,
        },
        {
          id: 'a-undone',
          reading_progress_ratio: null,
          reading_checkpoint_heading_id: null,
          reading_checkpoint_heading_text: null,
          reading_checkpoint_updated_at: null,
        },
      ]);

      const indexSql = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_articles_saved_in_progress_order'",
        )
        .pluck()
        .get() as string | undefined;
      expect(indexSql).toBeDefined();
      expect(indexSql).toContain('reading_progress_ratio');
    } finally {
      runtimeHandle.cleanup();
    }
  });

  it('upgrades the feed score index to seek by read state', async () => {
    const { initializeDatabase } = await import('./migrate');
    const { db, cleanup } = createTestDb('fmm-score-partition-');
    try {
      const feedId = insertTestFeed(db);
      insertTestArticle(db, { feedId, read: true, heuristicScore: 95 });
      insertTestArticle(db, { feedId, read: false, heuristicScore: 15 });
      const prefix = () =>
        (
          db.pragma("index_info('idx_articles_feed_visible_rank')") as {
            name: string | null;
          }[]
        ).map((row) => row.name);
      const fresh = prefix();
      db.exec(`DROP INDEX idx_articles_feed_visible_rank;
        CREATE INDEX idx_articles_feed_visible_rank ON articles(
          feed_id, COALESCE(NULLIF(combined_score, 0), heuristic_score, 0) DESC, published_at DESC
        ) WHERE hidden = 0;
        DELETE FROM schema_migrations WHERE version = 265;`);
      initializeDatabase();
      initializeDatabase();
      expect(prefix()).toEqual(['feed_id', 'read', null, 'published_at']);
      expect(prefix()).toEqual(fresh);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      cleanup();
    }
  });

  it('backfills and maintains indexed story identity without changing article state', async () => {
    const { initializeDatabase } = await import('./migrate');
    const { db, cleanup } = createTestDb('fmm-story-keys-');
    try {
      const feedId = insertTestFeed(db);
      const id = insertTestArticle(db, {
        feedId,
        url: 'https://EXAMPLE.com:443/news/../Path/?utm_campaign=rss&edition=One',
      });
      const state = () =>
        db
          .prepare(
            'SELECT updated_at, state_version, read, saved, hidden, heuristic_score FROM articles WHERE id=?',
          )
          .get(id);
      const before = state();
      db.exec(`
        DROP TRIGGER articles_story_after_update;
        DROP TRIGGER articles_story_after_insert;
        DROP INDEX idx_articles_canonical_url;
        ALTER TABLE articles DROP COLUMN story_key;
        CREATE INDEX idx_articles_canonical_url ON articles(lower(url),id);
        DELETE FROM schema_migrations WHERE version = 264;
      `);
      initializeDatabase();
      initializeDatabase();
      const key = (articleId: string) =>
        db
          .prepare('SELECT story_key FROM articles WHERE id=?')
          .pluck()
          .get(articleId);
      expect(key(id)).toBe('url:https://example.com/Path?edition=One');
      expect(state()).toEqual(before);
      db.prepare(
        "UPDATE articles SET external_url = 'https://example.com/Link?ref=post' WHERE id=?",
      ).run(id);
      expect(key(id)).toBe('url:https://example.com/Link');
      db.prepare(
        "UPDATE articles SET url = '', external_url = '  ' WHERE id=?",
      ).run(id);
      expect(key(id)).toBe('id:' + id);
      const other = insertTestArticle(db, { feedId, url: 'id:' + id });
      expect(key(other)).toBe('url:id:' + id);
      db.prepare(
        "UPDATE articles SET url = 'https://example.com/new' WHERE id=?",
      ).run(other);
      expect(key(other)).toBe('url:https://example.com/new');
      expect(state()).toEqual(before);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      cleanup();
    }
  });

  it('creates idx_articles_unread_visible_fetched in migration 232 matching Drizzle schema DDL and stays idempotent', async () => {
    const emptySnapshot = await generateSQLiteDrizzleJson({});
    const currentSnapshot = await generateSQLiteDrizzleJson(schema);
    const statements = await generateSQLiteMigration(
      emptySnapshot,
      currentSnapshot,
    );

    const drizzleDb = new Database(':memory:');
    const runtimeHandle = createTestDb('feed-me-maybe-mig-232-');
    try {
      for (const statement of statements) {
        drizzleDb.exec(statement);
      }

      const db = runtimeHandle.db;
      db.exec('DROP INDEX IF EXISTS idx_articles_unread_visible_fetched');
      db.prepare('DELETE FROM schema_migrations WHERE version = 232').run();

      const { initializeDatabase } = await import('./migrate');
      initializeDatabase();
      // Second startup must remain idempotent
      initializeDatabase();

      const drizzleSql = drizzleDb
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_articles_unread_visible_fetched'",
        )
        .pluck()
        .get() as string | undefined;
      const runtimeSql = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_articles_unread_visible_fetched'",
        )
        .pluck()
        .get() as string | undefined;

      expect(drizzleSql).toBeDefined();
      expect(runtimeSql).toBeDefined();

      const normalizeIndexSql = (sqlText: string) =>
        sqlText
          .replace(/`/g, '')
          .replace(/"/g, '')
          .replace(/\barticles\./gi, '')
          .replace(/\s*\(\s*/g, '(')
          .replace(/\s*\)\s*/g, ')')
          .replace(/\s*,\s*/g, ', ')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();

      expect(normalizeIndexSql(drizzleSql!)).toBe(
        normalizeIndexSql(runtimeSql!),
      );
    } finally {
      drizzleDb.close();
      runtimeHandle.cleanup();
    }
  });

  it('adds nullable feeds.blogroll_url column in migration 238 and stays idempotent', async () => {
    const runtimeHandle = createTestDb('feed-me-maybe-mig-238-');
    try {
      const db = runtimeHandle.db;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('f-238', 'https://example.com/238.xml', 'Mig 238 Feed', 1, ?, ?)`,
      ).run(now, now);

      // Re-run migration 238 twice to verify idempotency via ensureColumn
      db.prepare('DELETE FROM schema_migrations WHERE version = 238').run();
      const { initializeDatabase } = await import('./migrate');
      initializeDatabase();
      initializeDatabase();

      const columns = db.prepare('PRAGMA table_info(feeds)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
      }>;
      const blogrollColumn = columns.find((col) => col.name === 'blogroll_url');
      expect(blogrollColumn).toBeDefined();
      expect(blogrollColumn?.type.toUpperCase()).toBe('TEXT');
      expect(blogrollColumn?.notnull).toBe(0);

      const row = db
        .prepare('SELECT blogroll_url FROM feeds WHERE id = ?')
        .get('f-238') as { blogroll_url: string | null };
      expect(row.blogroll_url).toBeNull();
    } finally {
      runtimeHandle.cleanup();
    }
  });

  it('adds nullable feeds.auto_mark_read_days column in migration 242, seeds app_settings default to 0, and stays idempotent', async () => {
    const runtimeHandle = createTestDb('feed-me-maybe-mig-242-');
    try {
      const db = runtimeHandle.db;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('f-242', 'https://example.com/242.xml', 'Mig 242 Feed', 1, ?, ?)`,
      ).run(now, now);

      // Re-run migration 242 twice to verify idempotency via ensureColumn
      db.prepare('DELETE FROM schema_migrations WHERE version = 242').run();
      const { initializeDatabase } = await import('./migrate');
      initializeDatabase();
      initializeDatabase();

      const columns = db.prepare('PRAGMA table_info(feeds)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
      }>;
      const autoMarkReadColumn = columns.find(
        (col) => col.name === 'auto_mark_read_days',
      );
      expect(autoMarkReadColumn).toBeDefined();
      expect(autoMarkReadColumn?.type.toUpperCase()).toBe('INTEGER');
      expect(autoMarkReadColumn?.notnull).toBe(0);

      const feedRow = db
        .prepare('SELECT auto_mark_read_days FROM feeds WHERE id = ?')
        .get('f-242') as { auto_mark_read_days: number | null };
      expect(feedRow.auto_mark_read_days).toBeNull();

      const settingRow = db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'auto_mark_read_days'",
        )
        .get() as { value: string } | undefined;
      expect(settingRow).toEqual({ value: '0' });
    } finally {
      runtimeHandle.cleanup();
    }
  });

  it('creates article_revisions with cascade delete and adds content_updated_at and revision_count in migration 248', async () => {
    const runtimeHandle = createTestDb('feed-me-maybe-mig-248-');
    try {
      const db = runtimeHandle.db;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('f-248', 'https://example.com/248.xml', 'Mig 248 Feed', 1, ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at)
         VALUES ('a-248', 'f-248', 'https://example.com/248', 'Original', ?, ?, ?)`,
      ).run(now, now, now);

      // Re-run migration 248 twice to verify idempotency
      db.prepare('DELETE FROM schema_migrations WHERE version = 248').run();
      const { initializeDatabase } = await import('./migrate');
      initializeDatabase();
      initializeDatabase();

      const articleRow = db
        .prepare(
          'SELECT content_updated_at, revision_count FROM articles WHERE id = ?',
        )
        .get('a-248') as {
        content_updated_at: number | null;
        revision_count: number;
      };
      expect(articleRow).toEqual({
        content_updated_at: null,
        revision_count: 0,
      });

      db.prepare(
        `INSERT INTO article_revisions (id, article_id, title, summary, content, captured_at)
         VALUES ('rev-248', 'a-248', 'Original', 'Summary', '<p>Body</p>', ?)`,
      ).run(now);
      expect(
        db
          .prepare(
            'SELECT COUNT(*) AS count FROM article_revisions WHERE article_id = ?',
          )
          .get('a-248'),
      ).toEqual({ count: 1 });

      // Deleting parent article cascades to article_revisions
      db.prepare('DELETE FROM articles WHERE id = ?').run('a-248');
      expect(
        db
          .prepare(
            'SELECT COUNT(*) AS count FROM article_revisions WHERE article_id = ?',
          )
          .get('a-248'),
      ).toEqual({ count: 0 });
    } finally {
      runtimeHandle.cleanup();
    }
  });

  it('adds daily review columns, backfills next_review_at, creates partial due index in migration 254, and stays idempotent', async () => {
    const runtimeHandle = createTestDb('feed-me-maybe-mig-254-');
    try {
      const db = runtimeHandle.db;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('f-254', 'https://example.com/254.xml', 'Mig 254 Feed', 1, ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at)
         VALUES ('a-254', 'f-254', 'https://example.com/254', 'Mig 254 Article', ?, ?, ?)`,
      ).run(now, now, now);

      // Simulate pre-254 highlight (next_review_at NULL, review_muted 0) and an already-muted row
      db.prepare(
        `INSERT INTO article_highlights (
           id, article_id, quote_text, created_at, updated_at, next_review_at, review_muted
         ) VALUES ('hl-pre', 'a-254', 'Pre-existing quote', ?, ?, NULL, 0)`,
      ).run(now - 5000, now - 5000);
      db.prepare(
        `INSERT INTO article_highlights (
           id, article_id, quote_text, created_at, updated_at, next_review_at, review_muted
         ) VALUES ('hl-muted', 'a-254', 'Muted quote', ?, ?, NULL, 1)`,
      ).run(now - 4000, now - 4000);

      db.prepare('DELETE FROM schema_migrations WHERE version = 254').run();
      const { initializeDatabase } = await import('./migrate');
      initializeDatabase();
      initializeDatabase();

      const rows = db
        .prepare(
          `SELECT id, review_count, review_interval_days, last_reviewed_at, next_review_at, review_muted
           FROM article_highlights
           ORDER BY id`,
        )
        .all() as Array<{
        id: string;
        review_count: number;
        review_interval_days: number;
        last_reviewed_at: number | null;
        next_review_at: number | null;
        review_muted: number;
      }>;

      expect(rows).toEqual([
        {
          id: 'hl-muted',
          review_count: 0,
          review_interval_days: 1,
          last_reviewed_at: null,
          next_review_at: null,
          review_muted: 1,
        },
        {
          id: 'hl-pre',
          review_count: 0,
          review_interval_days: 1,
          last_reviewed_at: null,
          next_review_at: now - 5000,
          review_muted: 0,
        },
      ]);

      const indexSql = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_article_highlights_due_review'",
        )
        .pluck()
        .get() as string | undefined;
      expect(indexSql).toBeDefined();
      expect(indexSql).toMatch(/WHERE\s+review_muted\s*=\s*0/i);
    } finally {
      runtimeHandle.cleanup();
    }
  });

  it('adds note and note_updated_at columns to articles in migration 256 without losing data', async () => {
    const runtimeHandle = createTestDb('feed-me-maybe-mig-256-');
    try {
      const db = runtimeHandle.db;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('f-256', 'https://example.com/256.xml', 'Mig 256 Feed', 1, ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at)
         VALUES ('a-256', 'f-256', 'https://example.com/256', 'Mig 256 Article', ?, ?, ?)`,
      ).run(now, now, now);

      // Simulate re-running migration 256 idempotently and verify defaults on existing rows
      db.prepare('DELETE FROM schema_migrations WHERE version = 256').run();
      const { initializeDatabase } = await import('./migrate');
      initializeDatabase();
      initializeDatabase();

      const columns = db.prepare('PRAGMA table_info(articles)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }>;
      const noteCol = columns.find((col) => col.name === 'note');
      const noteUpdatedAtCol = columns.find(
        (col) => col.name === 'note_updated_at',
      );
      expect(noteCol).toBeDefined();
      expect(noteCol?.type).toBe('TEXT');
      expect(noteCol?.notnull).toBe(1);
      expect(noteCol?.dflt_value).toBe("''");
      expect(noteUpdatedAtCol).toBeDefined();
      expect(noteUpdatedAtCol?.type).toBe('TEXT');
      expect(noteUpdatedAtCol?.notnull).toBe(0);

      const row = db
        .prepare(
          "SELECT id, title, note, note_updated_at FROM articles WHERE id = 'a-256'",
        )
        .get() as {
        id: string;
        title: string;
        note: string;
        note_updated_at: string | null;
      };
      expect(row).toEqual({
        id: 'a-256',
        title: 'Mig 256 Article',
        note: '',
        note_updated_at: null,
      });

      const recorded = db
        .prepare('SELECT name FROM schema_migrations WHERE version = 256')
        .get() as { name: string } | undefined;
      expect(recorded?.name).toBe('article_note_columns');
    } finally {
      runtimeHandle.cleanup();
    }
  });

  it('adds nullable feeds.default_sort column in migration 260 without altering existing rows and stays idempotent', async () => {
    const runtimeHandle = createTestDb('feed-me-maybe-mig-260-');
    try {
      const db = runtimeHandle.db;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('f-260', 'https://example.com/260.xml', 'Mig 260 Feed', 1, ?, ?)`,
      ).run(now, now);

      db.prepare('DELETE FROM schema_migrations WHERE version = 260').run();
      const { initializeDatabase } = await import('./migrate');
      initializeDatabase();
      initializeDatabase();

      const columns = db.prepare('PRAGMA table_info(feeds)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
      }>;
      const defaultSortCol = columns.find((col) => col.name === 'default_sort');
      expect(defaultSortCol).toBeDefined();
      expect(defaultSortCol?.type.toUpperCase()).toBe('TEXT');
      expect(defaultSortCol?.notnull).toBe(0);

      const row = db
        .prepare('SELECT id, title, default_sort FROM feeds WHERE id = ?')
        .get('f-260') as {
        id: string;
        title: string;
        default_sort: string | null;
      };
      expect(row).toEqual({
        id: 'f-260',
        title: 'Mig 260 Feed',
        default_sort: null,
      });

      const recorded = db
        .prepare('SELECT name FROM schema_migrations WHERE version = 260')
        .get() as { name: string } | undefined;
      expect(recorded?.name).toBe('feed_default_sort');
    } finally {
      runtimeHandle.cleanup();
    }
  });

  it('adds nullable feeds audio preference columns in migration 271 without altering existing rows and stays idempotent', async () => {
    const runtimeHandle = createTestDb('feed-me-maybe-mig-271-');
    try {
      const db = runtimeHandle.db;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('f-271', 'https://example.com/271.xml', 'Mig 271 Feed', 1, ?, ?)`,
      ).run(now, now);

      // Start at 270 with the independent update policy already configured.
      db.exec(`
        UPDATE feeds SET ignore_entry_updates = 1 WHERE id = 'f-271';
        ALTER TABLE feeds DROP COLUMN audio_playback_rate;
        ALTER TABLE feeds DROP COLUMN audio_skip_intro_secs;
        ALTER TABLE feeds DROP COLUMN audio_skip_outro_secs;
        DELETE FROM schema_migrations WHERE version = 271;
      `);
      const { initializeDatabase } = await import('./migrate');
      initializeDatabase();

      const columns = db.prepare('PRAGMA table_info(feeds)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
      }>;
      const rateCol = columns.find((col) => col.name === 'audio_playback_rate');
      const introCol = columns.find(
        (col) => col.name === 'audio_skip_intro_secs',
      );
      const outroCol = columns.find(
        (col) => col.name === 'audio_skip_outro_secs',
      );
      expect(rateCol).toBeDefined();
      expect(rateCol?.type.toUpperCase()).toBe('REAL');
      expect(rateCol?.notnull).toBe(0);
      expect(introCol).toBeDefined();
      expect(introCol?.type.toUpperCase()).toBe('INTEGER');
      expect(introCol?.notnull).toBe(0);
      expect(outroCol).toBeDefined();
      expect(outroCol?.type.toUpperCase()).toBe('INTEGER');
      expect(outroCol?.notnull).toBe(0);

      const readSettings = () =>
        db
          .prepare(
            `SELECT ignore_entry_updates, audio_playback_rate, audio_skip_intro_secs, audio_skip_outro_secs
           FROM feeds WHERE id = ?`,
          )
          .get('f-271');
      expect(readSettings()).toEqual({
        ignore_entry_updates: 1,
        audio_playback_rate: null,
        audio_skip_intro_secs: null,
        audio_skip_outro_secs: null,
      });

      db.exec(`
        UPDATE feeds SET audio_playback_rate = 1.5, audio_skip_intro_secs = 30,
          audio_skip_outro_secs = 0 WHERE id = 'f-271';
        DELETE FROM schema_migrations WHERE version IN (270, 271);
      `);
      initializeDatabase();
      initializeDatabase();
      expect(readSettings()).toEqual({
        ignore_entry_updates: 1,
        audio_playback_rate: 1.5,
        audio_skip_intro_secs: 30,
        audio_skip_outro_secs: 0,
      });

      const recorded = db
        .prepare('SELECT name FROM schema_migrations WHERE version = 271')
        .get() as { name: string } | undefined;
      expect(recorded?.name).toBe('feed_audio_preferences');
    } finally {
      runtimeHandle.cleanup();
    }
  });

  it('adds nullable feeds.max_unread_items column in migration 273 without altering existing rows and stays idempotent', async () => {
    const runtimeHandle = createTestDb('feed-me-maybe-mig-273-');
    try {
      const db = runtimeHandle.db;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('f-273', 'https://example.com/273.xml', 'Mig 273 Feed', 1, ?, ?)`,
      ).run(now, now);

      db.prepare('DELETE FROM schema_migrations WHERE version = 273').run();
      const { initializeDatabase } = await import('./migrate');
      initializeDatabase();
      initializeDatabase();

      const columns = db.prepare('PRAGMA table_info(feeds)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
      }>;
      const capCol = columns.find((col) => col.name === 'max_unread_items');
      expect(capCol).toBeDefined();
      expect(capCol?.type.toUpperCase()).toBe('INTEGER');
      expect(capCol?.notnull).toBe(0);

      const row = db
        .prepare('SELECT id, max_unread_items FROM feeds WHERE id = ?')
        .get('f-273') as {
        id: string;
        max_unread_items: number | null;
      };
      expect(row).toEqual({
        id: 'f-273',
        max_unread_items: null,
      });

      db.prepare('UPDATE feeds SET max_unread_items = 25 WHERE id = ?').run(
        'f-273',
      );
      db.prepare('DELETE FROM schema_migrations WHERE version = 273').run();
      initializeDatabase();
      expect(
        db
          .prepare('SELECT max_unread_items FROM feeds WHERE id = ?')
          .get('f-273'),
      ).toEqual({ max_unread_items: 25 });

      const recorded = db
        .prepare('SELECT name FROM schema_migrations WHERE version = 273')
        .get() as { name: string } | undefined;
      expect(recorded?.name).toBe('feed_max_unread_items');
    } finally {
      runtimeHandle.cleanup();
    }
  });
});
