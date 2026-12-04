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
        expect.objectContaining({ name: 'comments_url' }),
        expect.objectContaining({ name: 'boosted' }),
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
      const expectedVersions = [
        ...Array.from({ length: 19 }, (_, i) => i + 1),
        20,
        21,
      ];
      expect(versions).toEqual(expectedVersions);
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
      expect(articleIndexes).toContain('idx_articles_read_order');
      expect(articleIndexes).toContain('idx_articles_search_counts');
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

      // Verify INSERT OR REPLACE and VACUUM keep article_search_map and article_search synchronized
      db.prepare(
        `INSERT OR REPLACE INTO articles
          (id, feed_id, url, title, read, saved, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?)`,
      ).run(
        'backup-article',
        'backup-feed',
        'https://example.com/story',
        'Replaced backup story keyword',
        now,
        now,
        now,
      );
      db.exec('VACUUM');
      expect(
        db
          .prepare(
            "SELECT article_id FROM article_search WHERE article_search MATCH 'Replaced'",
          )
          .pluck()
          .all(),
      ).toEqual(['backup-article']);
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
      ).toEqual(expectedVersions);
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

      const orphanMapPath = join(directory, 'orphan-map.db');
      copyFileSync(stagedPath, orphanMapPath);
      const orphanMapDb = new Database(orphanMapPath);
      try {
        orphanMapDb
          .prepare('DELETE FROM article_search_map WHERE article_id = ?')
          .run('backup-fts-article');
      } finally {
        orphanMapDb.close();
      }
      expect(() => dockerHarness.run(orphanMapPath)).toThrow(
        /article_search row parity mismatch/,
      );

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

  it('backfills raw_mass and caps unbounded strength to 1.0 in migration 20', async () => {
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
    db.prepare('DELETE FROM schema_migrations WHERE version = 20').run();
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

  it('backfills articles.boosted from active boost interactions during migration 21', async () => {
    const { getDb } = await import('./index');
    const { initializeDatabase } = await import('./migrate');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('mig21-feed', 'https://example.com/mig21.xml', now, now);

    const insertArticle = db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, thumbs_up, thumbs_down, rejected, boosted, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)',
    );
    insertArticle.run(
      'mig21-active-boost',
      'mig21-feed',
      'https://example.com/mig21-1',
      1,
      0,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'mig21-undone-boost',
      'mig21-feed',
      'https://example.com/mig21-2',
      1,
      0,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'mig21-plain-like',
      'mig21-feed',
      'https://example.com/mig21-3',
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
      'mig21-i1',
      'mig21-active-boost',
      'boost',
      now - 1000,
      '{}',
    );
    insertInteraction.run(
      'mig21-i2',
      'mig21-undone-boost',
      'boost',
      now - 1000,
      JSON.stringify({ undone_at: now - 500 }),
    );
    insertInteraction.run(
      'mig21-i3',
      'mig21-plain-like',
      'thumbs_up',
      now - 1000,
      '{}',
    );

    db.prepare('DELETE FROM schema_migrations WHERE version = 21').run();
    initializeDatabase();

    expect(
      db
        .prepare(
          "SELECT id, boosted FROM articles WHERE id LIKE 'mig21-%' ORDER BY id",
        )
        .all(),
    ).toEqual([
      { id: 'mig21-active-boost', boosted: 1 },
      { id: 'mig21-plain-like', boosted: 0 },
      { id: 'mig21-undone-boost', boosted: 0 },
    ]);
    expect(
      db
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .pluck()
        .all(),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
  });

  it('upgrades a populated v16 database to v20/v21 while preserving recovery indexes, archive preferences, and v17-v19 migrations', async () => {
    const upgradeDir = mkdtempSync(join(tmpdir(), 'feed-db-v16-upgrade-'));
    const upgradeDbPath = join(upgradeDir, 'populated-v16.db');
    const prevDbUrl = process.env.DATABASE_URL;
    const { closeDb, getDb } = await import('./index');
    const {
      ensureDatabaseInitialized,
      initializeDatabase,
      runPendingRankingRepair,
    } = await import('./migrate');
    const now = 1_735_000_000_000;

    try {
      const legacyDb = new Database(upgradeDbPath);
      try {
        legacyDb.exec(`
          CREATE TABLE schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at INTEGER NOT NULL
          );
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL DEFAULT 'admin',
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
          );
          CREATE TABLE app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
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
            error_count INTEGER NOT NULL DEFAULT 0,
            last_fetch_status TEXT DEFAULT 'never',
            last_fetch_at INTEGER,
            last_error TEXT DEFAULT '',
            etag TEXT,
            last_modified_header TEXT,
            poll_interval_mins INTEGER DEFAULT 15,
            open_mode TEXT,
            last_changed_at INTEGER,
            fetch_count_since_change INTEGER DEFAULT 0,
            source_metadata TEXT DEFAULT '{}',
            source_type TEXT DEFAULT 'rss',
            use_proxy INTEGER NOT NULL DEFAULT 0,
            fetch_full_text INTEGER NOT NULL DEFAULT 0,
            css_selector TEXT DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE articles (
            id TEXT PRIMARY KEY,
            feed_id TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
            guid TEXT DEFAULT '',
            url TEXT NOT NULL,
            external_url TEXT DEFAULT '',
            comments_url TEXT DEFAULT '',
            title TEXT NOT NULL DEFAULT 'Untitled',
            author TEXT DEFAULT '',
            summary TEXT DEFAULT '',
            content TEXT DEFAULT '',
            image_url TEXT DEFAULT '',
            categories TEXT DEFAULT '',
            published_at INTEGER,
            fetched_at INTEGER NOT NULL,
            read INTEGER NOT NULL DEFAULT 0,
            read_at INTEGER,
            saved INTEGER NOT NULL DEFAULT 0,
            saved_at INTEGER,
            hidden INTEGER NOT NULL DEFAULT 0,
            hidden_at INTEGER,
            thumbs_up INTEGER NOT NULL DEFAULT 0,
            thumbs_down INTEGER NOT NULL DEFAULT 0,
            rejected INTEGER NOT NULL DEFAULT 0,
            rejected_at INTEGER,
            state_version INTEGER NOT NULL DEFAULT 0,
            cleared_at INTEGER,
            heuristic_score REAL DEFAULT 0,
            combined_score REAL DEFAULT 0,
            jev_score REAL,
            jev_processed_at INTEGER,
            jev_error TEXT NOT NULL DEFAULT '',
            ranking_refreshed_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE article_state_history (
            id TEXT PRIMARY KEY,
            operation_id TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
            action TEXT NOT NULL,
            before_state TEXT NOT NULL DEFAULT '{}',
            after_state TEXT NOT NULL DEFAULT '{}',
            created_at INTEGER NOT NULL,
            undone_at INTEGER
          );
          CREATE INDEX idx_article_state_history_operation ON article_state_history(operation_id);
          CREATE INDEX idx_article_state_history_article ON article_state_history(article_id, created_at);
          CREATE UNIQUE INDEX idx_article_state_history_idempotency ON article_state_history(idempotency_key, article_id);
          CREATE TABLE ranking_refresh_queue (
            article_id TEXT PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
            requested_revision INTEGER NOT NULL,
            heuristic_revision INTEGER,
            not_before INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX idx_ranking_refresh_due ON ranking_refresh_queue(not_before, created_at);
          CREATE TABLE saved_searches (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            query TEXT NOT NULL DEFAULT '',
            sort TEXT NOT NULL DEFAULT 'relevance',
            description TEXT DEFAULT '',
            pinned INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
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
          CREATE TABLE user_interactions (
            id TEXT PRIMARY KEY,
            article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
            interaction_type TEXT NOT NULL,
            timestamp INTEGER NOT NULL,
            metadata TEXT DEFAULT '{}'
          );
          CREATE TABLE user_preference_memory (
            id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            type TEXT NOT NULL,
            polarity TEXT NOT NULL DEFAULT 'positive',
            strength REAL NOT NULL DEFAULT 0.5,
            evidence_count INTEGER NOT NULL DEFAULT 1,
            last_reinforced INTEGER NOT NULL,
            explanation TEXT DEFAULT '',
            created_at INTEGER NOT NULL
          );
          CREATE TABLE user_preference_memory_archive (
            original_id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            type TEXT NOT NULL,
            polarity TEXT NOT NULL,
            strength REAL NOT NULL,
            evidence_count INTEGER NOT NULL,
            last_reinforced INTEGER NOT NULL,
            explanation TEXT DEFAULT '',
            created_at INTEGER NOT NULL,
            archive_reason TEXT NOT NULL,
            archived_at INTEGER NOT NULL
          );
          CREATE TABLE provider_configs (
            id TEXT PRIMARY KEY,
            provider_id TEXT NOT NULL,
            model_id TEXT NOT NULL,
            api_key_encrypted TEXT DEFAULT '',
            api_key_nonce TEXT DEFAULT '',
            custom_base_url TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX idx_user_interactions_visibility_active
            ON user_interactions (article_id, timestamp DESC)
            WHERE interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
              AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) = 0;
          CREATE INDEX idx_user_interactions_visibility_manual
            ON user_interactions (article_id, timestamp DESC)
            WHERE interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
              AND (
                interaction_type != 'hide'
                OR COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.auto'), 0) = 0
              )
              AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) = 0;
          CREATE INDEX idx_articles_recovery_uncleared_order
            ON articles (COALESCE(hidden_at, rejected_at, fetched_at) DESC, id DESC)
            WHERE cleared_at IS NULL AND (hidden = 1 OR rejected = 1 OR thumbs_down = 1);
          CREATE INDEX idx_articles_feed_recovery_uncleared_order
            ON articles (feed_id, COALESCE(hidden_at, rejected_at, fetched_at) DESC, id DESC)
            WHERE cleared_at IS NULL AND (hidden = 1 OR rejected = 1 OR thumbs_down = 1);
        `);

        const insertMig = legacyDb.prepare(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        );
        for (let v = 1; v <= 16; v += 1) {
          insertMig.run(
            v,
            v === 16
              ? 'recovery_visibility_and_uncleared_indexes'
              : `legacy_v${v}`,
            now - (20 - v) * 1000,
          );
        }

        legacyDb
          .prepare(
            "INSERT INTO app_settings (key, value, updated_at) VALUES ('setup_complete', 'true', ?), ('poll_interval_mins', '30', ?), ('ranking_rebuild_pending', 'false', ?)",
          )
          .run(now, now, now);

        legacyDb
          .prepare(
            'INSERT INTO feeds (id, url, title, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(
            'u-feed',
            'https://example.com/upgrade.xml',
            'Upgrade Dispatch',
            'Systems',
            now,
            now,
          );

        const insertArt = legacyDb.prepare(
          `INSERT INTO articles (
             id, feed_id, url, title, hidden, hidden_at, thumbs_up, thumbs_down, rejected, rejected_at,
             heuristic_score, combined_score, fetched_at, created_at, updated_at
           ) VALUES (?, 'u-feed', ?, ?, ?, ?, ?, ?, ?, ?, 50, 0, ?, ?, ?)`,
        );
        insertArt.run(
          'u-boosted',
          'https://example.com/u1',
          'Active Boost Story',
          0,
          null,
          1,
          0,
          0,
          null,
          now,
          now,
          now,
        );
        insertArt.run(
          'u-overridden-boost',
          'https://example.com/u2',
          'Overridden Boost Story',
          0,
          null,
          0,
          0,
          0,
          null,
          now,
          now,
          now,
        );
        insertArt.run(
          'u-auto-hidden',
          'https://example.com/u3',
          'Auto Hidden Recovery Story',
          1,
          now - 500,
          0,
          0,
          0,
          null,
          now,
          now,
          now,
        );

        const insertUi = legacyDb.prepare(
          'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
        );
        insertUi.run('ui-1', 'u-boosted', 'boost', now - 2000, '{}');
        insertUi.run('ui-2', 'u-overridden-boost', 'boost', now - 2000, '{}');
        insertUi.run(
          'ui-3',
          'u-overridden-boost',
          'unthumbs_up',
          now - 1000,
          '{}',
        );
        insertUi.run(
          'ui-4',
          'u-auto-hidden',
          'hide',
          now - 500,
          JSON.stringify({ auto: 1, reason: 'preference_model' }),
        );

        legacyDb
          .prepare(
            'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            'u-pref-live',
            'topic:distributed-systems',
            'topic',
            'positive',
            3.75,
            6,
            now,
            'High signal',
            now,
          );
        legacyDb
          .prepare(
            'INSERT INTO user_preference_memory_archive (original_id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at, archive_reason, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            'u-pref-archived',
            'topic:crypto',
            'topic',
            'negative',
            2.2,
            4,
            now - 10_000,
            'Archived signal',
            now - 20_000,
            'user_deleted',
            now - 5_000,
          );
        legacyDb
          .prepare(
            'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
          )
          .run(
            'u-provider-1',
            'openai',
            'gpt-5-mini',
            'enc-ciphertext',
            'enc-nonce',
            now,
            now,
          );
      } finally {
        legacyDb.close();
      }

      closeDb();
      process.env.DATABASE_URL = upgradeDbPath;

      initializeDatabase();
      const upgraded = getDb();

      expect(
        upgraded
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
      ]);

      expect(
        upgraded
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

      expect(
        upgraded
          .prepare(
            'SELECT strength, raw_mass FROM user_preference_memory WHERE id = ?',
          )
          .get('u-pref-live'),
      ).toEqual({ strength: 1, raw_mass: 3.75 });
      expect(
        upgraded
          .prepare(
            'SELECT strength, raw_mass, archive_reason FROM user_preference_memory_archive WHERE original_id = ?',
          )
          .get('u-pref-archived'),
      ).toEqual({
        strength: 1,
        raw_mass: 2.2,
        archive_reason: 'user_deleted',
      });
      expect(
        upgraded
          .prepare(
            'SELECT provider_id, model_id, api_key_encrypted, enabled FROM provider_configs WHERE id = ?',
          )
          .get('u-provider-1'),
      ).toEqual({
        provider_id: 'openai',
        model_id: 'gpt-5-mini',
        api_key_encrypted: 'enc-ciphertext',
        enabled: 1,
      });

      expect(
        upgraded.prepare('SELECT id, boosted FROM articles ORDER BY id').all(),
      ).toEqual([
        { id: 'u-auto-hidden', boosted: 0 },
        { id: 'u-boosted', boosted: 1 },
        { id: 'u-overridden-boost', boosted: 0 },
      ]);

      expect(
        upgraded
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'poll_interval_mins'",
          )
          .pluck()
          .get(),
      ).toBe('30');
      expect(
        upgraded
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'ranking_rebuild_pending'",
          )
          .pluck()
          .get(),
      ).toBe('true');

      const { rebuildArticleHeuristicScores } =
        await import('#lib/server/preferences.ts');
      let repairCalls = 0;
      expect(
        runPendingRankingRepair(() => {
          repairCalls += 1;
          return rebuildArticleHeuristicScores();
        }),
      ).toBe(3);
      expect(repairCalls).toBe(1);
      expect(
        runPendingRankingRepair(() => {
          repairCalls += 1;
          return rebuildArticleHeuristicScores();
        }),
      ).toBe(0);
      expect(repairCalls).toBe(1);

      const {
        applyArticleState,
        getArticleState,
        listRecoveryArticles,
        undoArticleState,
      } = await import('#lib/server/article-state.ts');
      expect(getArticleState('u-boosted')).toMatchObject({
        thumbsUp: true,
        boosted: true,
        hidden: false,
      });
      expect(getArticleState('u-overridden-boost')).toMatchObject({
        thumbsUp: false,
        boosted: false,
      });
      const recoveryAfterUpgrade = listRecoveryArticles({
        reason: 'actionable',
        limit: 10,
      });
      expect(recoveryAfterUpgrade.reasonCounts).toEqual({
        actionable: 1,
        all: 1,
        preference_model: 1,
        manual_hide: 0,
        rejected: 0,
        hide_on_open: 0,
      });
      expect(recoveryAfterUpgrade.articles.map((a) => a.id)).toEqual([
        'u-auto-hidden',
      ]);
      expect(recoveryAfterUpgrade.articles[0]?.hideReason).toBe(
        'preference_model',
      );

      // Verify post-upgrade state transitions and undo work cleanly on migrated rows.
      const boostedRecovery = applyArticleState({
        articleIds: ['u-auto-hidden'],
        action: 'boost',
      });
      expect(getArticleState('u-auto-hidden')).toMatchObject({
        thumbsUp: true,
        boosted: true,
        hidden: false,
      });
      undoArticleState(boostedRecovery.operationId);
      expect(getArticleState('u-auto-hidden')).toMatchObject({
        thumbsUp: false,
        boosted: false,
        hidden: true,
      });

      // Re-running initialization is idempotent.
      ensureDatabaseInitialized();
      initializeDatabase();
      expect(
        upgraded
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
      ]);
    } finally {
      closeDb();
      if (prevDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = prevDbUrl;
      }
      initializeDatabase();
      testDb.db = getDb();
      rmSync(upgradeDir, { recursive: true, force: true });
    }
  });
});
