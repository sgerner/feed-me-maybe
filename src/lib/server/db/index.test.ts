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
import { getDb } from './index';
import { initializeDatabase } from './migrate';
import { createTestDb, type TestDbHandle } from './test-db';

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
    expect(db.pragma('table_info(articles)')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'external_url' }),
        expect.objectContaining({ name: 'body_origin' }),
        expect.objectContaining({ name: 'comments_url' }),
      ]),
    );
    expect(db.pragma('table_info(feeds)')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'fetch_full_text' }),
        expect.objectContaining({ name: 'css_selector' }),
        expect.objectContaining({ name: 'auth_username' }),
        expect.objectContaining({ name: 'auth_password' }),
        expect.objectContaining({ name: 'cookie_header' }),
        expect.objectContaining({ name: 'user_agent' }),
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
      expect(versions).toEqual([
        ...Array.from({ length: 17 }, (_, i) => i + 1),
        172,
      ]);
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
      ).toEqual([...Array.from({ length: 17 }, (_, i) => i + 1), 172]);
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

      // Verify Migration 172 applies cleanly when peer PR migrations (18, 162, 222) already exist alongside v17
      db.prepare('DELETE FROM schema_migrations WHERE version = 172').run();
      db.prepare(
        'INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (18, ?, ?), (162, ?, ?), (222, ?, ?)',
      ).run(
        'peer_migration_18',
        now,
        'peer_migration_162',
        now,
        'peer_migration_222',
        now,
      );
      initializeDatabase();
      expect(
        db
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 162, 172,
        222,
      ]);
      db.prepare(
        'DELETE FROM schema_migrations WHERE version IN (18, 162, 222)',
      ).run();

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
            'SELECT COUNT(*) AS count FROM articles a JOIN feeds f ON f.id = a.feed_id JOIN article_search ON article_search.rowid = a.rowid WHERE article_search MATCH ?',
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
          .prepare('SELECT rowid FROM articles WHERE id = ?')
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

  it('upgrades a released v13 schema database to migration v172 while preserving feeds, articles, and encrypted secret round-trips', async () => {
    const { closeDb, registerDbFunctions } = await import('./index');
    const { protectFeedSecret, redactFeedSecrets, revealFeedSecret } =
      await import('../feed-auth');

    const upgradeDir = mkdtempSync(join(tmpdir(), 'feed-db-v13-upgrade-'));
    const v13DbPath = join(upgradeDir, 'released-v13.db');
    const previousDbUrl = process.env.DATABASE_URL;
    const now = Date.now();

    // Build a genuine released-schema (v13) SQLite database with all v1..v13 tables, indexes, and FTS5 triggers, minus v14+ changes
    try {
      closeDb();
      process.env.DATABASE_URL = v13DbPath;
      initializeDatabase();
      closeDb();
    } catch (err) {
      closeDb();
      throw err;
    }

    const seedDb = new Database(v13DbPath);
    try {
      registerDbFunctions(seedDb);
      seedDb.exec(`
        DROP INDEX IF EXISTS idx_jobs_article_lookup;
        DROP INDEX IF EXISTS idx_articles_recovery_uncleared_order;
        DROP INDEX IF EXISTS idx_articles_feed_recovery_uncleared_order;
        DROP INDEX IF EXISTS idx_user_interactions_visibility_active;
        DROP INDEX IF EXISTS idx_user_interactions_visibility_manual;
        ALTER TABLE articles DROP COLUMN body_origin;
        ALTER TABLE articles DROP COLUMN comments_url;
        ALTER TABLE feeds DROP COLUMN auth_username;
        ALTER TABLE feeds DROP COLUMN auth_password;
        ALTER TABLE feeds DROP COLUMN cookie_header;
        ALTER TABLE feeds DROP COLUMN user_agent;
        DELETE FROM schema_migrations WHERE version >= 14;
      `);

      expect(
        seedDb
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);

      seedDb
        .prepare(
          `INSERT INTO feeds (
            id, url, title, category, enabled, fetch_full_text, css_selector, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 1, 1, '.article-body', ?, ?), (?, ?, ?, ?, 1, 0, '', ?, ?)`,
        )
        .run(
          'released-feed-1',
          'https://released.example.com/rss.xml',
          'Released Dispatch',
          'Tech',
          now,
          now,
          'released-reddit-feed',
          'https://www.reddit.com/r/programming',
          'r/programming',
          'Dev',
          now,
          now,
        );

      seedDb
        .prepare(
          `INSERT INTO articles (
            id, feed_id, guid, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at
          ) VALUES
            (?, ?, ?, ?, ?, ?, ?, 1, 1, 0, ?, ?, ?),
            (?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?, ?)`,
        )
        .run(
          'released-article-1',
          'released-feed-1',
          'rel-guid-1',
          'https://released.example.com/post-1',
          'Released Schema Upgrade Story',
          'Pre-upgrade summary',
          '<p>Pre-upgrade body</p>',
          now,
          now,
          now,
          'released-reddit-article-1',
          'released-reddit-feed',
          't3_rel1',
          'https://www.reddit.com/r/programming/comments/rel1/schema_upgrade_test/',
          'Reddit Thread Backfill Check',
          'Pre-upgrade thread summary',
          '<p>Thread body</p>',
          now,
          now,
          now,
        );

      seedDb
        .prepare(
          `INSERT INTO user_interactions (
            id, article_id, interaction_type, timestamp, metadata
          ) VALUES (?, ?, 'hide', ?, '{"auto":false}')`,
        )
        .run('released-interaction-1', 'released-reddit-article-1', now);

      seedDb
        .prepare(
          `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
           VALUES ('poll_interval_mins', '30', ?)`,
        )
        .run(now);

      const preUpgradeCols = (
        seedDb.pragma('table_info(feeds)') as Array<{ name: string }>
      ).map((col) => col.name);
      expect(preUpgradeCols).not.toContain('auth_username');
      expect(preUpgradeCols).not.toContain('auth_password');
      expect(preUpgradeCols).not.toContain('cookie_header');
      expect(preUpgradeCols).not.toContain('user_agent');
    } finally {
      seedDb.close();
    }

    try {
      closeDb();
      process.env.DATABASE_URL = v13DbPath;
      initializeDatabase();
      const upgradedDb = getDb();

      expect(
        upgradedDb
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([...Array.from({ length: 17 }, (_, i) => i + 1), 172]);

      const upgradedFeed = upgradedDb
        .prepare(
          `SELECT id, url, title, category, fetch_full_text, css_selector,
                  auth_username, auth_password, cookie_header, user_agent
           FROM feeds WHERE id = ?`,
        )
        .get('released-feed-1') as Record<string, unknown>;
      expect(upgradedFeed).toEqual({
        id: 'released-feed-1',
        url: 'https://released.example.com/rss.xml',
        title: 'Released Dispatch',
        category: 'Tech',
        fetch_full_text: 1,
        css_selector: '.article-body',
        auth_username: '',
        auth_password: '',
        cookie_header: '',
        user_agent: '',
      });

      expect(
        upgradedDb
          .prepare('SELECT id, read, saved FROM articles WHERE id = ?')
          .get('released-article-1'),
      ).toEqual({
        id: 'released-article-1',
        read: 1,
        saved: 1,
      });
      expect(
        upgradedDb
          .prepare('SELECT comments_url FROM articles WHERE id = ?')
          .get('released-reddit-article-1'),
      ).toEqual({
        comments_url:
          'https://www.reddit.com/r/programming/comments/rel1/schema_upgrade_test/',
      });
      expect(
        upgradedDb
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'poll_interval_mins'",
          )
          .pluck()
          .get(),
      ).toBe('30');
      expect(
        upgradedDb
          .prepare(
            'SELECT COUNT(*) FROM article_search WHERE article_search MATCH ?',
          )
          .pluck()
          .get('"Upgrade"'),
      ).toBe(2);

      // Verify upgraded table stores encrypted secrets and redacts masked responses
      upgradedDb
        .prepare(
          `UPDATE feeds
           SET auth_username = ?, auth_password = ?, cookie_header = ?, user_agent = ?
           WHERE id = ?`,
        )
        .run(
          'upgraded-reader',
          protectFeedSecret('upgraded-secret-password'),
          protectFeedSecret('sid=upgraded-cookie'),
          'UpgradedAgent/1.0',
          'released-feed-1',
        );

      const storedAfterWrite = upgradedDb
        .prepare(
          'SELECT auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE id = ?',
        )
        .get('released-feed-1') as Record<string, string>;
      expect(storedAfterWrite.auth_password.startsWith('v1:')).toBe(true);
      expect(revealFeedSecret(storedAfterWrite.auth_password)).toBe(
        'upgraded-secret-password',
      );
      expect(revealFeedSecret(storedAfterWrite.cookie_header)).toBe(
        'sid=upgraded-cookie',
      );
      const { exportOpml } = await import('../opml');
      expect(redactFeedSecrets(storedAfterWrite)).toEqual({
        auth_username: 'upgraded-reader',
        has_auth_password: true,
        has_cookie_header: true,
        user_agent: 'UpgradedAgent/1.0',
      });

      const exportedOpml = exportOpml();
      expect(exportedOpml).toContain(
        'xmlUrl="https://released.example.com/rss.xml"',
      );
      expect(exportedOpml).toContain('fmmUserAgent="UpgradedAgent/1.0"');
      expect(exportedOpml).not.toContain('upgraded-reader');
      expect(exportedOpml).not.toContain('upgraded-secret-password');
      expect(exportedOpml).not.toContain('upgraded-cookie');
      expect(exportedOpml).not.toContain('CURLOPT_COOKIE');

      // Re-running initializeDatabase() on the already-upgraded v172 DB is idempotent and preserves encrypted values
      closeDb();
      initializeDatabase();
      const reopenedDb = getDb();
      expect(
        reopenedDb
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([...Array.from({ length: 17 }, (_, i) => i + 1), 172]);
      const reopenedSecretRow = reopenedDb
        .prepare(
          'SELECT auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE id = ?',
        )
        .get('released-feed-1') as Record<string, string>;
      expect(revealFeedSecret(reopenedSecretRow.auth_password)).toBe(
        'upgraded-secret-password',
      );
      expect(revealFeedSecret(reopenedSecretRow.cookie_header)).toBe(
        'sid=upgraded-cookie',
      );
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

  it('upgrades v13, #166 content_source, #110 content_extracted, and sibling migration DBs to version 17 with single body_origin provenance', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'feed-db-v17-upgrade-'));
    const previousUrl = process.env.DATABASE_URL;
    try {
      // 1. Upgrade a legacy v13 database with sibling migration versions (14, 18, 22, 162)
      //    plus #166 content_source and #110 content_extracted columns and ambiguous rows.
      const legacyPath = join(directory, 'legacy-v13.db');
      const { closeDb, registerDbFunctions } = await import('./index');
      closeDb();
      process.env.DATABASE_URL = legacyPath;
      initializeDatabase();
      closeDb();

      const raw = new Database(legacyPath);
      try {
        registerDbFunctions(raw);
        const now = 1_700_000_000_000;
        raw.exec(`
          DELETE FROM schema_migrations WHERE version >= 14;
          INSERT INTO schema_migrations (version, name, applied_at) VALUES
            (14, 'sibling_pr_138_migration', ${now}),
            (18, 'sibling_pr_163_migration', ${now}),
            (22, 'sibling_pr_92_migration', ${now}),
            (162, 'sibling_pr_162_migration', ${now});
          ALTER TABLE articles ADD COLUMN content_source TEXT DEFAULT '';
          ALTER TABLE articles ADD COLUMN content_extracted INTEGER NOT NULL DEFAULT 0;
          INSERT INTO feeds (id, url, title, created_at, updated_at)
            VALUES ('f1', 'https://legacy.example/rss', 'Legacy Feed', ${now}, ${now});
        `);

        const longTeaser = 'Long single-paragraph RSS teaser sentence. '.repeat(
          16,
        );
        const capTeaserSummary = `${longTeaser.slice(0, 497).trimEnd()}...`;
        const multiBlockBody = `<p>${'Opening context paragraph for full RSS dispatch. '.repeat(6)}</p><h2>Architecture Details</h2><p>${'Second paragraph with concrete implementation notes. '.repeat(6)}</p><ul><li>Point A</li><li>Point B</li></ul>`;
        const multiBlockSummary = multiBlockBody
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 500)
          .trim();
        const fullLongRss = `<p>${'Comprehensive inline essay paragraph with deep technical detail. '.repeat(30)}</p>`;

        const insertArt = raw.prepare(
          `INSERT INTO articles (
             id, feed_id, url, title, summary, content, content_source, content_extracted,
             fetched_at, created_at, updated_at
           ) VALUES (?, 'f1', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        insertArt.run(
          'legacy-crawl-upgraded',
          'https://legacy.example/1',
          'Upgraded Crawl',
          'Short teaser',
          '<p>Publisher extracted article text that replaced the stub.</p>',
          '',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'legacy-crawl-unchanged-stub',
          'https://legacy.example/2',
          'Unchanged Crawl Stub',
          'Short teaser',
          '<p>Short teaser with extra byline</p>',
          '',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'legacy-crawl-unchanged-full',
          'https://legacy.example/3',
          'Already Full Selector Crawl',
          'Short summary',
          fullLongRss,
          '',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'legacy-cap-teaser',
          'https://legacy.example/4',
          'Truncated >500 Teaser',
          capTeaserSummary,
          `<p>${longTeaser}</p>`,
          '',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'legacy-multiblock-full',
          'https://legacy.example/5',
          'Multi-block Full Post',
          multiBlockSummary,
          multiBlockBody,
          '',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'legacy-media-only',
          'https://legacy.example/6',
          'Webcomic Strip',
          '',
          '<figure><img src="https://legacy.example/comic.png" alt=""></figure>',
          '',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'legacy-short-note',
          'https://legacy.example/7',
          'Standalone Microblog',
          '',
          '<p>Released v2.5.0 with faster startup.</p>',
          '',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'legacy-short-teaser',
          'https://legacy.example/8',
          'Short Teaser',
          'Read the full post online.',
          '<p>Read the full post online.</p>',
          '',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'legacy-empty',
          'https://legacy.example/9',
          'Empty Stub',
          '',
          '<p>   </p>',
          '',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'pr166-extracted',
          'https://legacy.example/10',
          'PR 166 Extracted',
          'Teaser',
          '<p>Extracted body from #166</p>',
          'extracted',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'pr166-feed',
          'https://legacy.example/11',
          'PR 166 Feed',
          'Same length',
          '<p>Same length</p>',
          'feed',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'pr166-summary-empty',
          'https://legacy.example/12',
          'PR 166 Empty Summary',
          '',
          '',
          'summary',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'pr110-content-extracted',
          'https://legacy.example/13',
          'PR 110 Extracted',
          'Teaser',
          '<p>Extracted body from #110</p>',
          '',
          1,
          now,
          now,
          now,
        );
        insertArt.run(
          'pr166-feed-full-token',
          'https://legacy.example/14',
          'PR 166 Feed Full Token',
          'Same length',
          '<p>Same length</p>',
          'feed_full',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'pr166-feed-excerpt-token',
          'https://legacy.example/15',
          'PR 166 Feed Excerpt Token',
          '',
          '<p>Excerpt body</p>',
          'feed_excerpt',
          0,
          now,
          now,
          now,
        );
        insertArt.run(
          'legacy-escaped-jsx-note',
          'https://legacy.example/16',
          'Escaped JSX Note',
          '',
          '<pre><code>&lt;Button variant="primary" /&gt;</code></pre>',
          '',
          0,
          now,
          now,
          now,
        );

        const insertJob = raw.prepare(
          `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
           VALUES (?, 'article_crawl', 'completed', ?, ?, ?, ?)`,
        );
        insertJob.run(
          'j-up',
          JSON.stringify({ articleId: 'legacy-crawl-upgraded', feedId: 'f1' }),
          JSON.stringify({ upgraded: true }),
          now,
          now,
        );
        insertJob.run(
          'j-unchanged-stub',
          JSON.stringify({
            articleId: 'legacy-crawl-unchanged-stub',
            feedId: 'f1',
          }),
          JSON.stringify({ upgraded: false }),
          now,
          now,
        );
        insertJob.run(
          'j-unchanged-full',
          JSON.stringify({
            articleId: 'legacy-crawl-unchanged-full',
            feedId: 'f1',
          }),
          JSON.stringify({ upgraded: false }),
          now,
          now,
        );
      } finally {
        raw.close();
      }

      closeDb();
      process.env.DATABASE_URL = legacyPath;
      initializeDatabase();
      // Idempotent second run
      initializeDatabase();

      const upgradedDb = getDb();
      const appliedVersions = upgradedDb
        .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
        .pluck()
        .all() as number[];
      expect(appliedVersions).toContain(14);
      expect(appliedVersions).toContain(15);
      expect(appliedVersions).toContain(16);
      expect(appliedVersions).toContain(17);
      expect(appliedVersions).toContain(18);
      expect(appliedVersions).toContain(22);
      expect(appliedVersions).toContain(162);
      expect(appliedVersions).toContain(172);

      const origins = Object.fromEntries(
        (
          upgradedDb
            .prepare('SELECT id, body_origin FROM articles ORDER BY id ASC')
            .all() as Array<{ id: string; body_origin: string }>
        ).map((row) => [row.id, row.body_origin]),
      );
      expect(origins).toEqual({
        'legacy-cap-teaser': 'summary',
        'legacy-crawl-unchanged-full': 'full',
        'legacy-crawl-unchanged-stub': 'summary',
        'legacy-crawl-upgraded': 'crawled',
        'legacy-empty': 'empty',
        'legacy-escaped-jsx-note': 'full',
        'legacy-media-only': 'full',
        'legacy-multiblock-full': 'full',
        'legacy-short-note': 'full',
        'legacy-short-teaser': 'summary',
        'pr110-content-extracted': 'crawled',
        'pr166-extracted': 'crawled',
        'pr166-feed': 'full',
        'pr166-feed-excerpt-token': 'summary',
        'pr166-feed-full-token': 'full',
        'pr166-summary-empty': 'empty',
      });
    } finally {
      const { closeDb } = await import('./index');
      closeDb();
      if (previousUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousUrl;
      }
      initializeDatabase();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('classifies legacy and ambiguous article bodies from job history before pruning >30-day jobs and retains unread stub/selector markers', async () => {
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { enqueueArticleCrawlBackfill } =
      await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = 1_800_000_000_000;
    const fortyDaysAgo = now - 40 * 24 * 60 * 60 * 1000;

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-prune-classify',
      'https://prune-classify.example/rss',
      'Prune Classify Feed',
      fortyDaysAgo,
      fortyDaysAgo,
    );
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?)',
    ).run(
      'feed-prune-selector',
      'https://prune-selector.example/rss',
      'Prune Selector Feed',
      'article.prose',
      fortyDaysAgo,
      fortyDaysAgo,
    );

    const longTeaser =
      'Truncated single-block summary teaser sentence. '.repeat(14);
    const multiBlockBody = `<p>${'Detailed opening paragraph in legacy inline post. '.repeat(6)}</p><h2>Section</h2><p>${'Follow-up analysis paragraph with structured markup. '.repeat(6)}</p>`;
    const multiBlockSummary = multiBlockBody
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500)
      .trim();
    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles (
         id, feed_id, url, title, summary, content, body_origin, read, cleared_at,
         fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    );
    insertArticle.run(
      'prune-upgraded-crawl',
      'feed-prune-classify',
      'https://prune-classify.example/1',
      'Upgraded 40d Ago',
      'Teaser',
      '<p>Full crawled publisher body stored 40 days ago before body_origin existed.</p>',
      '',
      0,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );
    insertArticle.run(
      'prune-unchanged-unread-stub',
      'feed-prune-classify',
      'https://prune-classify.example/2',
      'Unchanged Unread Stub 40d Ago',
      'Short teaser',
      '<p>Short teaser plus publisher boilerplate</p>',
      '',
      0,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );
    insertArticle.run(
      'prune-unchanged-read-stub',
      'feed-prune-classify',
      'https://prune-classify.example/2b',
      'Unchanged Read Stub 40d Ago',
      'Short teaser',
      '<p>Short teaser on read item</p>',
      '',
      1,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );
    insertArticle.run(
      'prune-long-teaser',
      'feed-prune-classify',
      'https://prune-classify.example/3',
      'Ambiguous >500 Teaser',
      `${longTeaser.slice(0, 497).trimEnd()}…`,
      `<p>${longTeaser}</p>`,
      '',
      1,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );
    insertArticle.run(
      'prune-iframe-embed',
      'feed-prune-classify',
      'https://prune-classify.example/4',
      'Embedded Video Post',
      '',
      '<iframe src="https://video.example/embed/1"></iframe>',
      '',
      0,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );
    insertArticle.run(
      'prune-multiblock-full',
      'feed-prune-classify',
      'https://prune-classify.example/5',
      'Ambiguous Multi-Block Full',
      multiBlockSummary,
      multiBlockBody,
      '',
      0,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );
    insertArticle.run(
      'prune-short-note',
      'feed-prune-classify',
      'https://prune-classify.example/6',
      'Short Standalone Note',
      '',
      '<p>Shipped v3.1 hotfix.</p>',
      '',
      0,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );
    insertArticle.run(
      'prune-empty-html',
      'feed-prune-classify',
      'https://prune-classify.example/7',
      'Whitespace Only HTML',
      '',
      '<div>   </div>',
      '',
      1,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );
    insertArticle.run(
      'prune-legacy-extracted-token',
      'feed-prune-classify',
      'https://prune-classify.example/8',
      'Legacy Extracted Token',
      'Teaser',
      '<p>Previously extracted article text</p>',
      'extracted',
      0,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );
    insertArticle.run(
      'prune-selector-unchanged-full',
      'feed-prune-selector',
      'https://prune-selector.example/1',
      'Custom Selector Unchanged Full',
      'Short teaser',
      multiBlockBody,
      '',
      0,
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
    );

    const insertJob = db.prepare(
      `INSERT OR REPLACE INTO jobs (
         id, type, status, payload, result, completed_at, created_at
       ) VALUES (?, 'article_crawl', 'completed', ?, ?, ?, ?)`,
    );
    insertJob.run(
      'old-upgraded-job',
      JSON.stringify({
        articleId: 'prune-upgraded-crawl',
        feedId: 'feed-prune-classify',
      }),
      JSON.stringify({ upgraded: true }),
      fortyDaysAgo,
      fortyDaysAgo,
    );
    insertJob.run(
      'older-stub-marker',
      JSON.stringify({
        articleId: 'prune-unchanged-unread-stub',
        feedId: 'feed-prune-classify',
        cssSelector: '',
        useProxy: false,
      }),
      JSON.stringify({ upgraded: false }),
      fortyDaysAgo - 1_000,
      fortyDaysAgo - 1_000,
    );
    insertJob.run(
      'newest-stub-marker',
      JSON.stringify({
        articleId: 'prune-unchanged-unread-stub',
        feedId: 'feed-prune-classify',
        cssSelector: '',
        useProxy: false,
      }),
      JSON.stringify({ upgraded: false }),
      fortyDaysAgo,
      fortyDaysAgo,
    );
    insertJob.run(
      'read-stub-marker',
      JSON.stringify({
        articleId: 'prune-unchanged-read-stub',
        feedId: 'feed-prune-classify',
      }),
      JSON.stringify({ upgraded: false }),
      fortyDaysAgo,
      fortyDaysAgo,
    );
    insertJob.run(
      'selector-full-marker',
      JSON.stringify({
        articleId: 'prune-selector-unchanged-full',
        feedId: 'feed-prune-selector',
        cssSelector: 'article.prose',
        useProxy: false,
      }),
      JSON.stringify({ upgraded: false }),
      fortyDaysAgo,
      fortyDaysAgo,
    );

    pruneOperationalHistory(now);

    const origins = Object.fromEntries(
      (
        db
          .prepare(
            `SELECT id, body_origin FROM articles
             WHERE feed_id IN ('feed-prune-classify', 'feed-prune-selector')
             ORDER BY id ASC`,
          )
          .all() as Array<{ id: string; body_origin: string }>
      ).map((row) => [row.id, row.body_origin]),
    );
    expect(origins).toEqual({
      'prune-empty-html': 'empty',
      'prune-iframe-embed': 'full',
      'prune-legacy-extracted-token': 'crawled',
      'prune-long-teaser': 'summary',
      'prune-multiblock-full': 'full',
      'prune-selector-unchanged-full': 'full',
      'prune-short-note': 'full',
      'prune-unchanged-read-stub': 'summary',
      'prune-unchanged-unread-stub': 'summary',
      'prune-upgraded-crawl': 'crawled',
    });

    // Upgraded crawl job >30d and read-stub marker >30d are pruned, while ONLY the newest
    // completed marker for unread stubs and custom-selector unread full items is retained.
    const remainingJobIds = db
      .prepare(
        `SELECT id FROM jobs
         WHERE id IN (
           'old-upgraded-job',
           'older-stub-marker',
           'newest-stub-marker',
           'read-stub-marker',
           'selector-full-marker'
         )
         ORDER BY id ASC`,
      )
      .pluck()
      .all();
    expect(remainingJobIds).toEqual([
      'newest-stub-marker',
      'selector-full-marker',
    ]);

    // Backfill after >30-day pruning must NOT re-crawl any classified or marker-retained article
    expect(enqueueArticleCrawlBackfill({ now })).toBe(0);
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
});
