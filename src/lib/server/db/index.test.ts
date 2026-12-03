import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { join, resolve } from 'node:path';
import { getDb, closeDb } from './index';
import { initializeDatabase } from './migrate';
import { createTestDb, removeDbFiles, type TestDbHandle } from './test-db';

interface RecordedDockerExec {
  argv: string[];
  containerName: string;
  envFlags: string[];
  cmd: string;
  cmdArgs: string[];
}

function extractVerificationShellCommand(): string {
  const docPath = resolve(process.cwd(), 'docs/backup-restore.md');
  const doc = readFileSync(docPath, 'utf8');
  const section = doc.split('## Verifying a Backup')[1];
  const codeBlock = section?.match(/```bash\n([\s\S]*?)```/)?.[1];
  if (!codeBlock) {
    throw new Error(
      'Missing bash verification snippet in docs/backup-restore.md',
    );
  }
  return codeBlock;
}

function createDockerExecHarness(
  directory: string,
  liveContainerDbPath: string,
): {
  run: (backupDb?: string) => string;
  readInvocations: () => RecordedDockerExec[];
} {
  const binDir = join(directory, 'mock-docker-bin');
  mkdirSync(binDir);
  const logPath = join(directory, 'mock-docker-exec.jsonl');
  const shimMjsPath = join(binDir, 'docker-shim.mjs');
  const wrapperPath = join(binDir, 'docker');

  writeFileSync(
    shimMjsPath,
    `import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args[0] !== 'exec') {
  process.stderr.write('Unexpected docker subcommand: ' + (args[0] ?? '') + '\\n');
  process.exit(2);
}

// Simulate docker exec env isolation: host env vars (like BACKUP_DB) are NOT
// inherited inside the container unless passed explicitly via -e / --env.
const containerEnv = {
  PATH: process.env.PATH ?? '',
  HOME: process.env.HOME ?? '',
};
const envFlags = [];

function applyEnvSpec(spec) {
  envFlags.push(spec);
  const eq = spec.indexOf('=');
  if (eq === -1) {
    if (Object.hasOwn(process.env, spec)) {
      containerEnv[spec] = process.env[spec];
    }
  } else {
    containerEnv[spec.slice(0, eq)] = spec.slice(eq + 1);
  }
}

let i = 1;
while (i < args.length) {
  const arg = args[i];
  if (arg === '-e' || arg === '--env') {
    if (args[i + 1] === undefined) {
      process.stderr.write('Missing value for ' + arg + '\\n');
      process.exit(2);
    }
    applyEnvSpec(args[i + 1]);
    i += 2;
    continue;
  }
  if (arg.startsWith('--env=')) {
    applyEnvSpec(arg.slice('--env='.length));
    i += 1;
    continue;
  }
  if (arg.startsWith('-e') && arg.length > 2) {
    applyEnvSpec(arg.slice(2));
    i += 1;
    continue;
  }
  if (
    arg === '-i' ||
    arg === '-t' ||
    arg === '-it' ||
    arg === '-ti' ||
    arg === '--interactive' ||
    arg === '--tty'
  ) {
    i += 1;
    continue;
  }
  if (arg === '-u' || arg === '--user' || arg === '-w' || arg === '--workdir') {
    i += 2;
    continue;
  }
  break;
}

const containerName = args[i] ?? '';
const cmd = args[i + 1] ?? '';
const cmdArgs = args.slice(i + 2);

appendFileSync(
  process.env.MOCK_DOCKER_LOG,
  JSON.stringify({ argv: args, containerName, envFlags, cmd, cmdArgs }) + '\\n',
);

if (containerName !== 'feed-me-maybe' || !cmd) {
  process.stderr.write('Unexpected container or command: ' + containerName + '\\n');
  process.exit(2);
}

if (
  process.env.MOCK_CONTAINER_LIVE_DB &&
  containerEnv.BACKUP_DB === '/app/data/feed-me-maybe.db'
) {
  containerEnv.BACKUP_DB = process.env.MOCK_CONTAINER_LIVE_DB;
}

const result = spawnSync(cmd, cmdArgs, {
  cwd: process.cwd(),
  env: containerEnv,
  stdio: 'inherit',
});
if (result.error) {
  throw result.error;
}
process.exit(result.status ?? 1);
`,
  );
  writeFileSync(
    wrapperPath,
    `#!/bin/sh\nexec "${process.execPath}" "${shimMjsPath}" "$@"\n`,
  );
  chmodSync(wrapperPath, 0o755);

  const verifyCmd = extractVerificationShellCommand();
  return {
    run(backupDb?: string): string {
      const hostEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        MOCK_DOCKER_LOG: logPath,
        MOCK_CONTAINER_LIVE_DB: liveContainerDbPath,
      };
      if (backupDb === undefined) {
        delete hostEnv.BACKUP_DB;
      } else {
        hostEnv.BACKUP_DB = backupDb;
      }
      return execFileSync('/bin/sh', ['-ec', verifyCmd], {
        cwd: process.cwd(),
        env: hostEnv,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    },
    readInvocations(): RecordedDockerExec[] {
      const raw = readFileSync(logPath, 'utf8').trim();
      return raw ? raw.split('\n').map((line) => JSON.parse(line)) : [];
    },
  };
}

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
    expect(db.pragma('recursive_triggers', { simple: true })).toBe(1);
    expect(db.pragma('table_info(articles)')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'external_url' }),
        expect.objectContaining({ name: 'comments_url' }),
        expect.objectContaining({ name: 'body_origin' }),
      ]),
    );
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='article_search_map'",
        )
        .get(),
    ).toEqual({ name: 'article_search_map' });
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

  it('preserves reader state in a live SQLite backup, resets WAL headers after staging cleanup, and verifies read-only FTS5 parity', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'feed-db-backup-'));
    const readonlyDir = join(directory, 'readonly-audit');
    mkdirSync(readonlyDir);
    try {
      const { getDb, registerDbFunctions } = await import('./index');
      const { initializeDatabase } = await import('./migrate');
      const db = getDb();
      const now = Date.now();
      db.prepare(
        'INSERT INTO feeds (id, title, url, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        'backup-feed',
        'Backup Dispatch',
        'https://example.com/rss',
        'Engineering',
        now,
        now,
      );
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
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, author, summary, content, read, saved, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)',
      ).run(
        'backup-fts-article',
        'backup-feed',
        'https://example.com/fts-story',
        'Resilient Snapshot Verification',
        'Ada Lovelace',
        '<p>Summary with <strong>searchable</strong> markup.</p>',
        '<article><p>Full body text for quorumrestorecheck token.</p></article>',
        now,
        now,
        now,
      );

      const versions = db
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .pluck()
        .all();
      expect(versions).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
      const articleIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'articles'",
        )
        .pluck()
        .all();
      expect(articleIndexes).toContain('idx_articles_feed_url_noguid');
      expect(articleIndexes).toContain('idx_articles_feed_url_lookup');
      expect(articleIndexes).toContain('idx_articles_recovery_uncleared_order');
      expect(articleIndexes).toContain(
        'idx_articles_feed_recovery_uncleared_order',
      );
      expect(articleIndexes).not.toContain('idx_articles_feed_url');
      const interactionIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'user_interactions'",
        )
        .pluck()
        .all();
      expect(interactionIndexes).toContain(
        'idx_user_interactions_visibility_active',
      );
      expect(interactionIndexes).toContain(
        'idx_user_interactions_visibility_manual',
      );
      const jobIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs'",
        )
        .pluck()
        .all();
      expect(jobIndexes).toContain('idx_jobs_article_lookup');
      initializeDatabase();
      expect(
        db
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual(versions);

      // Verify Migration 16 applies cleanly on databases upgrading from v15
      db.exec(`
        DELETE FROM schema_migrations WHERE version = 16;
        DROP INDEX IF EXISTS idx_articles_recovery_uncleared_order;
        DROP INDEX IF EXISTS idx_articles_feed_recovery_uncleared_order;
        DROP INDEX IF EXISTS idx_user_interactions_visibility_active;
        DROP INDEX IF EXISTS idx_user_interactions_visibility_manual;
      `);
      initializeDatabase();
      expect(
        db
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_articles_recovery_uncleared_order', 'idx_articles_feed_recovery_uncleared_order', 'idx_user_interactions_visibility_active', 'idx_user_interactions_visibility_manual') ORDER BY name",
          )
          .pluck()
          .all(),
      ).toEqual([
        'idx_articles_feed_recovery_uncleared_order',
        'idx_articles_recovery_uncleared_order',
        'idx_user_interactions_visibility_active',
        'idx_user_interactions_visibility_manual',
      ]);

      // Live DB stays in WAL mode with header bytes 2, 2.
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect([...readFileSync(testDb.dbPath).subarray(18, 20)]).toEqual([2, 2]);

      // Corrupt leftover staging files fail db.backup() until cleaned up.
      const stagingDir = join(directory, 'staging');
      mkdirSync(stagingDir);
      const stagedPath = join(stagingDir, 'feed-me-maybe.backup.db');
      writeFileSync(stagedPath, 'corrupt-leftover-staging-bytes');
      writeFileSync(`${stagedPath}-wal`, 'stale-wal-bytes');
      writeFileSync(`${stagedPath}-shm`, 'stale-shm-bytes');
      await expect(db.backup(stagedPath)).rejects.toThrow();

      for (const name of readdirSync(stagingDir)) {
        if (name.startsWith('feed-me-maybe.backup.db')) {
          rmSync(join(stagingDir, name), { force: true });
        }
      }

      await db.backup(stagedPath);
      expect([...readFileSync(stagedPath).subarray(18, 20)]).toEqual([2, 2]);
      const stagedDb = new Database(stagedPath);
      try {
        expect(stagedDb.pragma('journal_mode = DELETE', { simple: true })).toBe(
          'delete',
        );
      } finally {
        stagedDb.close();
      }
      expect([...readFileSync(stagedPath).subarray(18, 20)]).toEqual([1, 1]);
      expect(readdirSync(stagingDir)).toEqual(['feed-me-maybe.backup.db']);

      // Verify read-only access and FTS5 parity inside a 0555 directory.
      const readonlySnapshot = join(readonlyDir, 'backup.db');
      copyFileSync(stagedPath, readonlySnapshot);
      chmodSync(readonlyDir, 0o555);

      const restored = new Database(readonlySnapshot, { readonly: true });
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
        const matchHits = restored
          .prepare(
            'SELECT COUNT(*) AS count FROM article_search JOIN article_search_map m ON m.fts_rowid = article_search.rowid JOIN articles a ON a.id = m.article_id JOIN feeds f ON f.id = a.feed_id WHERE article_search MATCH ?',
          )
          .get('"quorumrestorecheck"') as { count: number };
        expect(matchHits.count).toBe(1);
      } finally {
        restored.close();
      }
      expect(readdirSync(readonlyDir)).toEqual(['backup.db']);

      // Execute the unmodified docker exec verification snippet from
      // docs/backup-restore.md against an isolated docker exec shim (which drops
      // host env vars unless explicitly passed via -e / --env):
      // 1) default post-restore path (/app/data/feed-me-maybe.db),
      // 2) the healthy 0555 standalone snapshot,
      // 3) a snapshot missing an article_search row, and
      // 4) a snapshot with blank article_search text for a non-empty article.
      const dockerHarness = createDockerExecHarness(directory, testDb.dbPath);

      const defaultOut = dockerHarness.run();
      expect(defaultOut).toContain("integrity: 'ok'");
      expect(dockerHarness.readInvocations().at(-1)).toMatchObject({
        containerName: 'feed-me-maybe',
        envFlags: ['BACKUP_DB=/app/data/feed-me-maybe.db'],
        cmd: 'node',
      });

      const healthyOut = dockerHarness.run(readonlySnapshot);
      expect(healthyOut).toContain("integrity: 'ok'");
      expect(healthyOut).toContain(readonlySnapshot);
      expect(dockerHarness.readInvocations().at(-1)).toMatchObject({
        containerName: 'feed-me-maybe',
        envFlags: [`BACKUP_DB=${readonlySnapshot}`],
        cmd: 'node',
      });
      expect(readdirSync(readonlyDir)).toEqual(['backup.db']);

      const missingFtsPath = join(directory, 'missing-fts.db');
      copyFileSync(stagedPath, missingFtsPath);
      const missingFtsDb = new Database(missingFtsPath);
      try {
        missingFtsDb
          .prepare('DELETE FROM article_search WHERE article_id = ?')
          .run('backup-fts-article');
      } finally {
        missingFtsDb.close();
      }
      expect(() => dockerHarness.run(missingFtsPath)).toThrow(
        /article_search row parity mismatch/,
      );
      expect(dockerHarness.readInvocations().at(-1)).toMatchObject({
        containerName: 'feed-me-maybe',
        envFlags: [`BACKUP_DB=${missingFtsPath}`],
        cmd: 'node',
      });

      const blankFtsPath = join(directory, 'blank-fts.db');
      copyFileSync(stagedPath, blankFtsPath);
      const blankFtsDb = new Database(blankFtsPath);
      try {
        registerDbFunctions(blankFtsDb);
        const row = blankFtsDb
          .prepare(
            'SELECT fts_rowid AS rowid FROM article_search_map WHERE article_id = ?',
          )
          .get('backup-fts-article') as { rowid: number };
        blankFtsDb
          .prepare('DELETE FROM article_search WHERE rowid = ?')
          .run(row.rowid);
        blankFtsDb
          .prepare(
            "INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category) VALUES (?, ?, '', '', '', '', 'Backup Dispatch', 'Engineering')",
          )
          .run(row.rowid, 'backup-fts-article');
      } finally {
        blankFtsDb.close();
      }
      expect(() => dockerHarness.run(blankFtsPath)).toThrow(
        /article_search contains blank text/,
      );
      expect(dockerHarness.readInvocations().at(-1)).toMatchObject({
        containerName: 'feed-me-maybe',
        envFlags: [`BACKUP_DB=${blankFtsPath}`],
        cmd: 'node',
      });
    } finally {
      chmodSync(readonlyDir, 0o755);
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

  it('restores uncheckpointed .db-wal rows in local file copies and enforces /app/data ownership in docs', () => {
    const directory = mkdtempSync(join(tmpdir(), 'feed-db-restore-'));
    try {
      const docPath = resolve(process.cwd(), 'docs/backup-restore.md');
      const doc = readFileSync(docPath, 'utf8');
      expect(doc).toContain('feed-me-maybe-20250101-120000:/source:ro');
      expect(doc.match(/chown -R 1000:1000 \/app\/data/g)?.length).toBe(2);
      expect(doc).toContain('strip_html');

      const sourceDir = join(directory, 'source-backup-20250101-120000');
      mkdirSync(sourceDir);
      const sourceDbPath = join(sourceDir, 'feed-me-maybe.db');
      const sourceDb = new Database(sourceDbPath);
      try {
        sourceDb.pragma('journal_mode = WAL');
        sourceDb.pragma('wal_autocheckpoint = 0');
        sourceDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT);');
        sourceDb
          .prepare('INSERT INTO items VALUES (?, ?)')
          .run('wal-item', 'Uncheckpointed item');
      } finally {
        // Copy .db and .db-wal before close() checkpoints the WAL on exit.
        const copyDir = join(directory, 'captured-copy');
        mkdirSync(copyDir);
        copyFileSync(sourceDbPath, join(copyDir, 'feed-me-maybe.db'));
        copyFileSync(
          `${sourceDbPath}-wal`,
          join(copyDir, 'feed-me-maybe.db-wal'),
        );
        sourceDb.close();
      }

      const localProjectDir = join(directory, 'local-project');
      mkdirSync(join(localProjectDir, 'data'), { recursive: true });
      writeFileSync(join(localProjectDir, 'data/feed-me-maybe.db'), 'stale-db');
      writeFileSync(
        join(localProjectDir, 'data/feed-me-maybe.db-wal'),
        'stale-wal',
      );
      writeFileSync(
        join(localProjectDir, 'data/feed-me-maybe.db-shm'),
        'stale-shm',
      );

      const localSection = doc.split('### From Local Development')[1];
      const localBlock = localSection?.match(/```bash\n([\s\S]*?)```/)?.[1];
      expect(localBlock).toBeDefined();
      const restoreScript = (localBlock as string)
        .replace(
          '/path/to/backups/feed-me-maybe-20250101-120000/feed-me-maybe.db',
          join(directory, 'captured-copy/feed-me-maybe.db'),
        )
        .replace(/npm run dev\s*$/, '');

      execFileSync('/bin/sh', ['-ec', restoreScript], { cwd: localProjectDir });
      expect(readdirSync(join(localProjectDir, 'data')).sort()).toEqual([
        'feed-me-maybe.db',
        'feed-me-maybe.db-wal',
      ]);

      const restored = new Database(
        join(localProjectDir, 'data/feed-me-maybe.db'),
        { readonly: true },
      );
      try {
        expect(restored.prepare('SELECT id, title FROM items').all()).toEqual([
          { id: 'wal-item', title: 'Uncheckpointed item' },
        ]);
      } finally {
        restored.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('backfills comments_url for existing Reddit /comments/ rows during migration 15', () => {
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'v15-backfill-feed',
      'https://www.reddit.com/r/rust/.rss',
      'r/rust',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, comments_url, title, fetched_at, created_at, updated_at)
       VALUES
         ('v15-reddit-post', 'v15-backfill-feed', 'https://www.reddit.com/r/rust/comments/abc123/story/', '', 'Reddit Story', ?, ?, ?),
         ('v15-regular-post', 'v15-backfill-feed', 'https://example.com/blog/post', '', 'Regular Post', ?, ?, ?)`,
    ).run(now, now, now, now, now, now);

    // Simulate re-running migration 15 after upgrade from v14
    db.prepare('DELETE FROM schema_migrations WHERE version = 15').run();
    initializeDatabase();

    expect(
      db
        .prepare(
          "SELECT id, comments_url FROM articles WHERE id IN ('v15-reddit-post', 'v15-regular-post') ORDER BY id",
        )
        .all(),
    ).toEqual([
      {
        id: 'v15-reddit-post',
        comments_url: 'https://www.reddit.com/r/rust/comments/abc123/story/',
      },
      {
        id: 'v15-regular-post',
        comments_url: '',
      },
    ]);
  });

  it('upgrades an authentic v13 database through v14, v15, and v16 with provenance backfill ahead of history pruning, one final FTS rebuild, and an idempotent restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'feed-db-v13-upgrade-'));
    const v13DbPath = join(directory, 'v13.db');
    const previousDbUrl = process.env.DATABASE_URL;
    const now = 1_772_400_000_000;

    try {
      // 1. Seed a genuine v13 database on disk (versions 1..13, no idx_jobs_article_lookup,
      //    no comments_url, no body_origin, no article_search_map, v11 rowid-coupled FTS triggers).
      const rawV13 = new Database(v13DbPath);
      try {
        rawV13.pragma('journal_mode = WAL');
        rawV13.pragma('foreign_keys = ON');
        rawV13.exec(`
          CREATE TABLE schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at INTEGER NOT NULL
          );
          INSERT INTO schema_migrations (version, name, applied_at) VALUES
            (1, 'article_state_and_search', ${now - 13_000}),
            (2, 'feed_fetch_reliability_and_triage', ${now - 12_000}),
            (3, 'feed_source_types_and_proxy', ${now - 11_000}),
            (4, 'feed_custom_title', ${now - 10_000}),
            (5, 'durable_ai_and_jev_processing', ${now - 9_000}),
            (6, 'ai_signal_consolidation', ${now - 8_000}),
            (7, 'fts_feed_category_and_active_job_indexes', ${now - 7_000}),
            (8, 'recovery_and_digest_article_indexes', ${now - 6_000}),
            (9, 'conditional_article_url_uniqueness', ${now - 5_000}),
            (10, 'fts_rowid_triggers_and_lookup_indexes', ${now - 4_000}),
            (11, 'strip_html_fts_index_and_triggers', ${now - 3_000}),
            (12, 'saved_searches_sort_mode', ${now - 2_000}),
            (13, 'feed_full_text_crawl_and_css_rules', ${now - 1_000});

          CREATE TABLE app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
          INSERT INTO app_settings (key, value, updated_at)
          VALUES ('ranking_feedback_revision', '4', ${now});

          CREATE TABLE feeds (
            id TEXT PRIMARY KEY,
            url TEXT NOT NULL UNIQUE,
            title TEXT DEFAULT '',
            custom_title INTEGER NOT NULL DEFAULT 0,
            description TEXT DEFAULT '',
            site_url TEXT DEFAULT '',
            category TEXT DEFAULT '',
            icon_url TEXT DEFAULT '',
            enabled INTEGER NOT NULL DEFAULT 1,
            use_proxy INTEGER NOT NULL DEFAULT 0,
            fetch_full_text INTEGER NOT NULL DEFAULT 0,
            css_selector TEXT DEFAULT '',
            error_count INTEGER NOT NULL DEFAULT 0,
            last_fetch_status TEXT DEFAULT 'never',
            last_fetch_at INTEGER,
            last_error TEXT DEFAULT '',
            etag TEXT,
            last_modified_header TEXT,
            poll_interval_mins INTEGER DEFAULT 15,
            open_mode TEXT,
            source_type TEXT DEFAULT 'rss',
            source_metadata TEXT DEFAULT '{}',
            last_changed_at INTEGER,
            fetch_count_since_change INTEGER DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );

          CREATE TABLE articles (
            id TEXT PRIMARY KEY,
            feed_id TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
            guid TEXT DEFAULT '',
            url TEXT NOT NULL,
            title TEXT NOT NULL DEFAULT 'Untitled',
            author TEXT DEFAULT '',
            summary TEXT DEFAULT '',
            content TEXT DEFAULT '',
            image_url TEXT DEFAULT '',
            external_url TEXT DEFAULT '',
            categories TEXT DEFAULT '',
            published_at INTEGER,
            fetched_at INTEGER NOT NULL,
            read INTEGER NOT NULL DEFAULT 0,
            read_at INTEGER,
            saved INTEGER NOT NULL DEFAULT 0,
            saved_at INTEGER,
            hidden INTEGER NOT NULL DEFAULT 0,
            hidden_at INTEGER,
            cleared_at INTEGER,
            thumbs_up INTEGER NOT NULL DEFAULT 0,
            thumbs_down INTEGER NOT NULL DEFAULT 0,
            rejected INTEGER NOT NULL DEFAULT 0,
            rejected_at INTEGER,
            state_version INTEGER NOT NULL DEFAULT 0,
            heuristic_score REAL DEFAULT 0,
            jev_score REAL,
            jev_processed_at INTEGER,
            jev_error TEXT NOT NULL DEFAULT '',
            combined_score REAL DEFAULT 0,
            ranking_refreshed_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );

          CREATE TABLE article_ai_metadata (
            id TEXT PRIMARY KEY,
            article_id TEXT NOT NULL UNIQUE REFERENCES articles(id) ON DELETE CASCADE,
            summary TEXT DEFAULT '',
            topics TEXT DEFAULT '[]',
            entities TEXT DEFAULT '[]',
            content_type TEXT DEFAULT '',
            ai_relevance_score REAL DEFAULT 0,
            novelty_score REAL DEFAULT 0,
            quality_score REAL DEFAULT 0,
            likely_user_interest TEXT DEFAULT '',
            signals TEXT DEFAULT '[]',
            explanation TEXT DEFAULT '',
            analysis_status TEXT NOT NULL DEFAULT 'pending',
            analysis_error TEXT NOT NULL DEFAULT '',
            processed_at INTEGER,
            created_at INTEGER NOT NULL
          );

          CREATE TABLE ranking_refresh_queue (
            article_id TEXT PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
            requested_revision INTEGER NOT NULL,
            heuristic_revision INTEGER,
            not_before INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );

          CREATE TABLE jobs (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'queued',
            payload TEXT DEFAULT '{}',
            result TEXT DEFAULT '{}',
            error_message TEXT DEFAULT '',
            attempts INTEGER NOT NULL DEFAULT 0,
            max_attempts INTEGER NOT NULL DEFAULT 3,
            scheduled_at INTEGER,
            started_at INTEGER,
            completed_at INTEGER,
            created_at INTEGER NOT NULL
          );

          CREATE VIRTUAL TABLE article_search USING fts5(
            article_id UNINDEXED,
            title,
            author,
            summary,
            content,
            feed_title,
            category,
            tokenize = 'unicode61 remove_diacritics 2'
          );

          CREATE TRIGGER articles_search_after_insert
          AFTER INSERT ON articles
          BEGIN
            INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
            SELECT NEW.rowid, NEW.id, COALESCE(NEW.title, ''), COALESCE(NEW.author, ''),
                   COALESCE(NEW.summary, ''), COALESCE(NEW.content, ''),
                   COALESCE(f.title, ''),
                   TRIM(COALESCE(f.category, '') || ' ' || COALESCE(NEW.categories, ''))
            FROM feeds f WHERE f.id = NEW.feed_id;
          END;

          CREATE TRIGGER articles_search_after_update
          AFTER UPDATE OF feed_id, title, author, summary, content, categories ON articles
          BEGIN
            DELETE FROM article_search WHERE rowid = OLD.rowid;
            INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
            SELECT NEW.rowid, NEW.id, COALESCE(NEW.title, ''), COALESCE(NEW.author, ''),
                   COALESCE(NEW.summary, ''), COALESCE(NEW.content, ''),
                   COALESCE(f.title, ''),
                   TRIM(COALESCE(f.category, '') || ' ' || COALESCE(NEW.categories, ''))
            FROM feeds f WHERE f.id = NEW.feed_id;
          END;

          CREATE TRIGGER articles_search_after_delete
          AFTER DELETE ON articles
          BEGIN
            DELETE FROM article_search WHERE rowid = OLD.rowid;
          END;

          CREATE TRIGGER feeds_search_after_update
          AFTER UPDATE OF title, category ON feeds
          BEGIN
            DELETE FROM article_search
            WHERE rowid IN (SELECT rowid FROM articles WHERE feed_id = OLD.id);
            INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
            SELECT a.rowid, a.id, COALESCE(a.title, ''), COALESCE(a.author, ''),
                   COALESCE(a.summary, ''), COALESCE(a.content, ''),
                   COALESCE(NEW.title, ''),
                   TRIM(COALESCE(NEW.category, '') || ' ' || COALESCE(a.categories, ''))
            FROM articles a WHERE a.feed_id = NEW.id;
          END;
        `);

        rawV13
          .prepare(
            `INSERT INTO feeds (id, url, title, category, enabled, fetch_full_text, source_type, created_at, updated_at)
             VALUES
               ('v13-feed-main', 'https://systems.example/rss', 'Systems Weekly', 'systems', 1, 1, 'rss', ?, ?),
               ('v13-feed-reddit', 'https://www.reddit.com/r/rust/.rss', 'r/rust', 'reddit', 1, 0, 'reddit', ?, ?)`,
          )
          .run(now, now, now, now);

        const insertV13Article = rawV13.prepare(
          `INSERT INTO articles (
             id, feed_id, guid, url, title, author, summary, content, categories,
             read, saved, hidden, fetched_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        // Insert a sacrificial row first so deleting + VACUUM shifts articles.rowid away from article_search.rowid!
        insertV13Article.run(
          'v13-deleted-spacer',
          'v13-feed-main',
          'g-spacer',
          'https://systems.example/spacer',
          'Temporary Spacer',
          '',
          'Spacer',
          '<p>Spacer</p>',
          '[]',
          0,
          0,
          0,
          now - 500,
          now - 500,
          now - 500,
        );
        insertV13Article.run(
          'v13-crawled',
          'v13-feed-main',
          'g-crawled',
          'https://systems.example/crawled',
          'Crawled Kernel Analysis',
          'Linus',
          'Short feed teaser.',
          '<article><p>Full extracted publisher body with v13crawledtoken and detailed benchmarks.</p></article>',
          '["kernel"]',
          1,
          1,
          0,
          now - 400,
          now - 400,
          now - 400,
        );
        insertV13Article.run(
          'v13-escaped-script',
          'v13-feed-main',
          'g-escaped',
          'https://systems.example/escaped',
          'Escaped Script & Generics',
          'Graydon',
          'Summary of Vec&lt;String&gt;.',
          '<p>Before <code>&lt;script&gt;alpha()&lt;/script&gt;</code> middle v13escapedmidtoken and <code>Result&lt;ArenaBuf, IoErr&gt;</code> after <code>&lt;script&gt;omega()&lt;/script&gt;</code>.</p>',
          '["rust"]',
          0,
          1,
          0,
          now - 300,
          now - 300,
          now - 300,
        );
        insertV13Article.run(
          'v13-reddit-wrapped',
          'v13-feed-reddit',
          't3_v13wrap',
          'https://www.reddit.com/r/rust/comments/v13wrap/entity_wrapped_post/',
          'Entity Wrapped Reddit Selfpost',
          'u/ferris',
          '&lt;!-- SC_OFF --&gt;&lt;div class="md"&gt;&lt;p&gt;Wrapped summary.&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt;',
          '&lt;!-- SC_OFF --&gt;&lt;div class="md"&gt;&lt;script&gt;bad()&lt;/script&gt;&lt;p&gt;Wrapped body with v13redditwrappedtoken and &lt;code&gt;Pin&amp;lt;Box&amp;gt;&lt;/code&gt;.&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt;',
          '["r/rust"]',
          0,
          0,
          0,
          now - 200,
          now - 200,
          now - 200,
        );
        insertV13Article.run(
          'v13-summary-only',
          'v13-feed-main',
          'g-summary',
          'https://systems.example/summary-only',
          'Summary Teaser Only',
          'Barbara',
          'Teaser summary with v13summaryteasertoken.',
          '<p>Teaser summary with v13summaryteasertoken.</p>',
          '["distributed"]',
          0,
          0,
          1,
          now - 150,
          now - 150,
          now - 150,
        );
        insertV13Article.run(
          'v13-empty',
          'v13-feed-main',
          'g-empty',
          'https://systems.example/empty',
          'Link Only Entry',
          '',
          '',
          '',
          '[]',
          0,
          0,
          0,
          now - 120,
          now - 120,
          now - 120,
        );
        insertV13Article.run(
          'v13-media-only',
          'v13-feed-main',
          'g-media',
          'https://systems.example/comic',
          'Architecture Diagram Post',
          '',
          '',
          '<figure><img src="https://systems.example/diagram.png" alt=""></figure>',
          '[]',
          0,
          0,
          0,
          now - 100,
          now - 100,
          now - 100,
        );

        // Delete spacer and VACUUM so articles.rowid compacts to 1..6 while article_search.rowid stays 2..7!
        rawV13
          .prepare('DELETE FROM articles WHERE id = ?')
          .run('v13-deleted-spacer');
        rawV13.exec('VACUUM');

        // Corrupt the pre-v16 FTS entry for v13-escaped-script to simulate old entity-decode-before-strip bug
        rawV13
          .prepare('UPDATE article_search SET content = ? WHERE article_id = ?')
          .run('Before .', 'v13-escaped-script');

        // Seed AI metadata & article_crawl job history (upgraded + unchanged + skipped + queued)
        rawV13
          .prepare(
            `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
             VALUES
               ('ai-escaped', 'v13-escaped-script', 'Truncated AI summary', 'ready', ?, ?),
               ('ai-wrapped', 'v13-reddit-wrapped', 'Entity wrapped AI summary', 'ready', ?, ?),
               ('ai-crawled', 'v13-crawled', 'Clean crawled AI summary', 'ready', ?, ?)`,
          )
          .run(now, now, now, now, now, now);

        rawV13
          .prepare(
            `INSERT INTO jobs (id, type, status, payload, result, created_at, completed_at)
             VALUES
               ('job-crawl-upgraded', 'article_crawl', 'completed', '{"articleId":"v13-crawled"}', '{"upgraded":true,"status":"upgraded"}', ?, ?),
               ('job-crawl-unchanged', 'article_crawl', 'completed', '{"articleId":"v13-summary-only"}', '{"upgraded":false,"status":"unchanged"}', ?, ?),
               ('job-crawl-skipped', 'article_crawl', 'skipped', '{"articleId":"v13-escaped-script"}', '{"upgraded":false,"status":"skipped"}', ?, ?),
               ('job-crawl-queued', 'article_crawl', 'queued', '{"articleId":"v13-empty"}', '{}', ?, NULL)`,
          )
          .run(now, now, now, now, now, now, now);
      } finally {
        rawV13.close();
      }

      // 2. Point runtime DB at v13DbPath and run initializeDatabase() -> upgrades v13 -> v14 -> v15 -> v16.
      closeDb();
      process.env.DATABASE_URL = v13DbPath;
      initializeDatabase();

      const { searchArticles } = await import('#lib/server/search.ts');
      const { listRecoveryArticles } =
        await import('#lib/server/article-state.ts');

      const upgradedDb = getDb();
      const migrationsAfterUpgrade = upgradedDb
        .prepare(
          'SELECT version, name, applied_at FROM schema_migrations ORDER BY version',
        )
        .all() as Array<{ version: number; name: string; applied_at: number }>;
      expect(migrationsAfterUpgrade.map((m) => [m.version, m.name])).toEqual([
        [1, 'article_state_and_search'],
        [2, 'feed_fetch_reliability_and_triage'],
        [3, 'feed_source_types_and_proxy'],
        [4, 'feed_custom_title'],
        [5, 'durable_ai_and_jev_processing'],
        [6, 'ai_signal_consolidation'],
        [7, 'fts_feed_category_and_active_job_indexes'],
        [8, 'recovery_and_digest_article_indexes'],
        [9, 'conditional_article_url_uniqueness'],
        [10, 'fts_rowid_triggers_and_lookup_indexes'],
        [11, 'strip_html_fts_index_and_triggers'],
        [12, 'saved_searches_sort_mode'],
        [13, 'feed_full_text_crawl_and_css_rules'],
        [14, 'article_job_lookup_index'],
        [15, 'articles_comments_url'],
        [16, 'recovery_visibility_and_uncleared_indexes'],
        [17, 'article_body_origin_provenance'],
        [18, 'decouple_fts_keys_and_triggers'],
      ]);

      // Migration 14 index exists
      expect(
        upgradedDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_jobs_article_lookup'",
          )
          .get(),
      ).toEqual({ name: 'idx_jobs_article_lookup' });

      // Migration 15 Reddit comments_url backfill + Migration 16 provenance backfill ahead of history pruning
      expect(
        upgradedDb
          .prepare(
            'SELECT id, comments_url, body_origin, read, saved, hidden FROM articles ORDER BY id',
          )
          .all(),
      ).toEqual([
        {
          id: 'v13-crawled',
          comments_url: '',
          body_origin: 'crawled',
          read: 1,
          saved: 1,
          hidden: 0,
        },
        {
          id: 'v13-empty',
          comments_url: '',
          body_origin: 'empty',
          read: 0,
          saved: 0,
          hidden: 0,
        },
        {
          id: 'v13-escaped-script',
          comments_url: '',
          body_origin: 'full',
          read: 0,
          saved: 1,
          hidden: 0,
        },
        {
          id: 'v13-media-only',
          comments_url: '',
          body_origin: 'full',
          read: 0,
          saved: 0,
          hidden: 0,
        },
        {
          id: 'v13-reddit-wrapped',
          comments_url:
            'https://www.reddit.com/r/rust/comments/v13wrap/entity_wrapped_post/',
          body_origin: 'full',
          read: 0,
          saved: 0,
          hidden: 0,
        },
        {
          id: 'v13-summary-only',
          comments_url: '',
          body_origin: 'summary',
          read: 0,
          saved: 0,
          hidden: 1,
        },
      ]);

      // History pruning happened AFTER body_origin backfill: non-upgraded & skipped crawl tombstones removed, upgraded & queued retained
      expect(
        upgradedDb
          .prepare(
            "SELECT id FROM jobs WHERE type = 'article_crawl' ORDER BY id",
          )
          .pluck()
          .all(),
      ).toEqual(['job-crawl-queued', 'job-crawl-upgraded']);

      // Legacy entity-wrapped Reddit HTML unwrapped & sanitized
      const unwrappedReddit = upgradedDb
        .prepare('SELECT summary, content FROM articles WHERE id = ?')
        .get('v13-reddit-wrapped') as { summary: string; content: string };
      expect(unwrappedReddit.content).not.toContain('script');
      expect(unwrappedReddit.content).toContain('<code>Pin&lt;Box&gt;</code>');

      // AI metadata reset only on affected escaped/wrapped rows; ranking refresh queued on visible affected rows
      expect(
        upgradedDb
          .prepare(
            'SELECT article_id, analysis_status FROM article_ai_metadata ORDER BY article_id',
          )
          .all(),
      ).toEqual([
        { article_id: 'v13-crawled', analysis_status: 'ready' },
        { article_id: 'v13-escaped-script', analysis_status: 'pending' },
        { article_id: 'v13-reddit-wrapped', analysis_status: 'pending' },
      ]);
      expect(
        upgradedDb
          .prepare(
            'SELECT article_id, requested_revision FROM ranking_refresh_queue ORDER BY article_id',
          )
          .all(),
      ).toEqual([
        { article_id: 'v13-escaped-script', requested_revision: 4 },
        { article_id: 'v13-reddit-wrapped', requested_revision: 4 },
      ]);

      // Search & recovery matches work across all repaired and pre-existing rows
      expect(
        searchArticles({
          query: 'v13crawledtoken',
          sort: 'relevance',
        }).articles.map((a) => a.id),
      ).toEqual(['v13-crawled']);
      expect(
        searchArticles({
          query: 'v13escapedmidtoken ArenaBuf',
          sort: 'relevance',
        }).articles.map((a) => a.id),
      ).toEqual(['v13-escaped-script']);
      const redditSearchHits = searchArticles({
        query: 'v13redditwrappedtoken Pin',
        sort: 'relevance',
      });
      expect(redditSearchHits.articles.map((a) => a.id)).toEqual([
        'v13-reddit-wrapped',
      ]);
      expect(redditSearchHits.articles[0]?.commentsUrl).toBe(
        'https://www.reddit.com/r/rust/comments/v13wrap/entity_wrapped_post/',
      );
      expect(
        listRecoveryArticles({ q: 'v13summaryteasertoken' }).articles.map(
          (a) => a.id,
        ),
      ).toEqual(['v13-summary-only']);

      const mapBeforeRestart = upgradedDb
        .prepare(
          'SELECT fts_rowid, article_id FROM article_search_map ORDER BY fts_rowid',
        )
        .all();
      expect(mapBeforeRestart).toHaveLength(6);

      // 3. Simulate a full server restart: close the SQLite connection, reopen, and re-run initializeDatabase().
      closeDb();
      initializeDatabase();
      const restartedDb = getDb();

      expect(restartedDb.pragma('recursive_triggers', { simple: true })).toBe(
        1,
      );
      expect(
        restartedDb
          .prepare(
            'SELECT version, name, applied_at FROM schema_migrations ORDER BY version',
          )
          .all(),
      ).toEqual(migrationsAfterUpgrade);
      expect(
        restartedDb
          .prepare(
            'SELECT fts_rowid, article_id FROM article_search_map ORDER BY fts_rowid',
          )
          .all(),
      ).toEqual(mapBeforeRestart);
      expect(
        restartedDb
          .prepare('SELECT body_origin FROM articles WHERE id = ?')
          .pluck()
          .get('v13-crawled'),
      ).toBe('crawled');

      // Verify post-restart backup verification snippet & trigger invariants (rekey + feed delete cascade)
      const dockerHarness = createDockerExecHarness(directory, v13DbPath);
      expect(dockerHarness.run()).toContain("integrity: 'ok'");

      restartedDb
        .prepare(
          'UPDATE articles SET id = ?, hidden = 0, title = ? WHERE id = ?',
        )
        .run(
          'v13-summary-rekeyed',
          'Summary Teaser Rekeyed After Restart',
          'v13-summary-only',
        );
      expect(
        searchArticles({
          query: 'v13summaryteasertoken Rekeyed',
          sort: 'relevance',
        }).articles.map((a) => a.id),
      ).toEqual(['v13-summary-rekeyed']);

      restartedDb
        .prepare(
          `INSERT OR REPLACE INTO articles (
             id, feed_id, guid, url, title, author, summary, content, body_origin,
             categories, read, saved, hidden, fetched_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 0, ?, ?, ?)`,
        )
        .run(
          'v13-escaped-script',
          'v13-feed-main',
          'g-escaped-v2',
          'https://systems.example/escaped',
          'Escaped Script Conflict Replaced',
          'Graydon',
          'Summary of Vec&lt;String&gt;.',
          '<p>Replaced body with v13postrestartreplaced and <code>Result&lt;ArenaBuf, IoErr&gt;</code>.</p>',
          'full',
          '["rust"]',
          now,
          now,
          now,
        );
      expect(
        searchArticles({
          query: 'v13postrestartreplaced ArenaBuf',
          sort: 'relevance',
        }).articles.map((a) => a.id),
      ).toEqual(['v13-escaped-script']);
      expect(
        searchArticles({ query: 'v13escapedmidtoken', sort: 'relevance' })
          .total,
      ).toBe(0);

      restartedDb
        .prepare('DELETE FROM feeds WHERE id = ?')
        .run('v13-feed-reddit');
      expect(dockerHarness.run()).toContain("integrity: 'ok'");
    } finally {
      closeDb();
      if (previousDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousDbUrl;
      }
      initializeDatabase();
      removeDbFiles(v13DbPath);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('sequences provenance before job-evidence pruning in v17 and pruneOperationalHistory while reserving the single FTS rebuild for v18', async () => {
    const { getDb } = await import('./index');
    const { initializeDatabase } = await import('./migrate');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { reconcileResumedFeeds } =
      await import('#lib/server/feed/resume.ts');
    const db = getDb();
    initializeDatabase();

    const now = 1_800_000_000_000;
    const fortyDaysAgo = now - 40 * 24 * 60 * 60 * 1000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'prune-seq-feed',
      'https://prune-seq.example/rss.xml',
      'Prune Sequence Feed',
      fortyDaysAgo,
      fortyDaysAgo,
    );

    // 1. Verify v17 alone backfills provenance before pruning tombstones and performs ZERO FTS rebuilds.
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, body_origin, read, saved, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, 0, ?, ?, ?)`,
    ).run(
      'v17-only-crawled',
      'prune-seq-feed',
      'g-v17-crawled',
      'https://prune-seq.example/v17-crawled',
      'v17 Provenance Only',
      'Short teaser.',
      '<p>Upgraded full article prose for v17singleftsrebuildcheck.</p>',
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, created_at, completed_at)
       VALUES ('v17-job-upgraded', 'article_crawl', 'completed', '{"articleId":"v17-only-crawled"}', '{"upgraded":true,"status":"upgraded"}', ?, ?),
              ('v17-job-unchanged', 'article_crawl', 'completed', '{"articleId":"v17-only-crawled"}', '{"upgraded":false,"status":"unchanged"}', ?, ?)`,
    ).run(fortyDaysAgo, fortyDaysAgo, fortyDaysAgo, fortyDaysAgo);

    // Seed a sentinel FTS row without v18 triggers; v17 must NOT rebuild or wipe article_search, whereas v18 must.
    db.exec(`
      DROP TRIGGER IF EXISTS articles_search_after_insert;
      DROP TRIGGER IF EXISTS articles_search_after_update;
      DROP TRIGGER IF EXISTS articles_search_after_delete;
      DROP TRIGGER IF EXISTS feeds_search_after_update;
    `);
    db.prepare(
      `INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
       VALUES (999999, 'sentinel-pre-v18', 'Sentinel Title', '', '', 'v17sentineluntouched', '', '')`,
    ).run();
    db.prepare(
      "UPDATE articles SET body_origin = '' WHERE id = 'v17-only-crawled'",
    ).run();

    // Mark v18 as already applied temporarily so initializeDatabase() runs ONLY v17
    db.prepare('DELETE FROM schema_migrations WHERE version = 17').run();
    initializeDatabase();

    expect(
      db
        .prepare('SELECT body_origin FROM articles WHERE id = ?')
        .pluck()
        .get('v17-only-crawled'),
    ).toBe('crawled');
    expect(
      db
        .prepare("SELECT id FROM jobs WHERE id LIKE 'v17-job-%' ORDER BY id")
        .pluck()
        .all(),
    ).toEqual(['v17-job-upgraded']);
    // Sentinel in article_search survived v17 because v17 performs zero FTS rebuilds
    expect(
      db
        .prepare(
          'SELECT COUNT(*) FROM article_search WHERE article_search MATCH ?',
        )
        .pluck()
        .get('"v17sentineluntouched"'),
    ).toBe(1);

    // Now run v18: single final FTS rebuild replaces stale FTS state cleanly
    db.prepare('DELETE FROM schema_migrations WHERE version = 18').run();
    initializeDatabase();
    expect(
      db
        .prepare(
          'SELECT COUNT(*) FROM article_search WHERE article_search MATCH ?',
        )
        .pluck()
        .get('"v17sentineluntouched"'),
    ).toBe(0);
    expect(
      db
        .prepare(
          'SELECT article_id FROM article_search WHERE article_search MATCH ?',
        )
        .pluck()
        .all('"v17singleftsrebuildcheck"'),
    ).toEqual(['v17-only-crawled']);

    // 2. Verify pruneOperationalHistory backfills body_origin BEFORE deleting >30-day jobs
    //    and retains only the newest completed crawl marker per unread non-cleared stub.
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, body_origin, read, saved, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, 1, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, ?, '', 0, 0, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, ?, '', 1, 0, ?, ?, ?)`,
    ).run(
      'prune-legacy-upgraded',
      'prune-seq-feed',
      'g-prune-up',
      'https://prune-seq.example/upgraded',
      'Legacy Upgraded Article',
      'Short teaser.',
      '<p>Short teaser.</p>',
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
      'prune-unread-stub',
      'prune-seq-feed',
      'g-prune-stub',
      'https://prune-seq.example/stub',
      'Unread Unupgradeable Stub',
      'Stub teaser only.',
      '<p>Stub teaser only.</p>',
      now - 5 * 24 * 60 * 60 * 1000,
      fortyDaysAgo,
      fortyDaysAgo,
      'prune-read-stub',
      'prune-seq-feed',
      'g-prune-read',
      'https://prune-seq.example/read-stub',
      'Read Stub',
      'Read stub teaser.',
      '<p>Read stub teaser.</p>',
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );
    // Simulate legacy blank body_origin before 30-day operational prune
    db.prepare(
      "UPDATE articles SET body_origin = '' WHERE id IN ('prune-legacy-upgraded', 'prune-unread-stub', 'prune-read-stub')",
    ).run();

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, created_at, completed_at)
       VALUES ('prune-job-upgraded', 'article_crawl', 'completed', '{"articleId":"prune-legacy-upgraded"}', '{"upgraded":true,"status":"upgraded"}', ?, ?),
              ('prune-job-stub-older', 'article_crawl', 'completed', '{"articleId":"prune-unread-stub"}', '{"upgraded":false,"status":"unchanged"}', ?, ?),
              ('prune-job-stub-newest', 'article_crawl', 'completed', '{"articleId":"prune-unread-stub"}', '{"upgraded":false,"status":"unchanged"}', ?, ?),
              ('prune-job-stub-failed', 'article_crawl', 'failed', '{"articleId":"prune-unread-stub"}', '{"upgraded":false,"status":"failed"}', ?, ?),
              ('prune-job-read-stub', 'article_crawl', 'completed', '{"articleId":"prune-read-stub"}', '{"upgraded":false,"status":"unchanged"}', ?, ?)`,
    ).run(
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo - 1_000,
      fortyDaysAgo - 1_000,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );

    pruneOperationalHistory(now);

    expect(
      db
        .prepare(
          'SELECT id, body_origin FROM articles WHERE id IN (?, ?, ?) ORDER BY id',
        )
        .all('prune-legacy-upgraded', 'prune-unread-stub', 'prune-read-stub'),
    ).toEqual([
      { id: 'prune-legacy-upgraded', body_origin: 'crawled' },
      { id: 'prune-read-stub', body_origin: 'summary' },
      { id: 'prune-unread-stub', body_origin: 'summary' },
    ]);

    // Upgraded >30d job pruned AFTER recording body_origin='crawled'; read & failed jobs pruned; single newest unread stub marker retained
    expect(
      db
        .prepare("SELECT id FROM jobs WHERE id LIKE 'prune-job-%' ORDER BY id")
        .pluck()
        .all(),
    ).toEqual(['prune-job-stub-newest']);

    // Resuming the feed does NOT re-crawl either the >30d upgraded article (body_origin='crawled') or the unread stub (retained marker)
    const resumeOutcome = reconcileResumedFeeds(['prune-seq-feed'], {
      now,
      enqueueFetch: false,
    });
    expect(resumeOutcome.crawlJobsQueued).toBe(0);
  });
});
