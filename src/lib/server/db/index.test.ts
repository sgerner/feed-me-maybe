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
      expect(versions).toEqual(Array.from({ length: 17 }, (_, i) => i + 1));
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
      ).toEqual(Array.from({ length: 17 }, (_, i) => i + 1));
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

  it('applies migration 17 cleanly to backfill body_origin provenance, indexes escaped code tokens in FTS5, and classifies ambiguous rows before pruning jobs', async () => {
    testDb.reset();
    const db = getDb();

    const versions = db
      .prepare(
        'SELECT version, name FROM schema_migrations WHERE version >= 14 ORDER BY version',
      )
      .all();
    expect(versions).toEqual([
      { version: 14, name: 'article_job_lookup_index' },
      { version: 15, name: 'articles_comments_url' },
      { version: 16, name: 'recovery_visibility_and_uncleared_indexes' },
      { version: 17, name: 'article_body_origin_provenance' },
    ]);

    // Simulate pre-migration-17 legacy rows (body_origin empty)
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('f-mig', 'https://example.com/rss', 'Rust & React', 'dev', now, now);

    const insertLegacy = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES (?, 'f-mig', ?, ?, ?, ?, '', ?, ?, ?)`,
    );
    insertLegacy.run(
      'mig-empty',
      'https://example.com/0',
      'Blank item',
      '',
      '',
      now,
      now,
      now,
    );
    insertLegacy.run(
      'mig-long-teaser',
      'https://example.com/1',
      'Long Summary Teaser',
      's'.repeat(620),
      `<p>${'s'.repeat(620)}</p>`,
      now,
      now,
      now,
    );
    insertLegacy.run(
      'mig-inline-full',
      'https://example.com/2',
      'Inline Full Post',
      'Short intro.',
      '<p>Short intro followed by a complete multi-paragraph inline feed body with <code>Vec&lt;String&gt;</code>.</p>',
      now,
      now,
      now,
    );
    insertLegacy.run(
      'mig-crawled',
      'https://example.com/3',
      'Upgraded Crawl Post',
      'Short teaser.',
      '<p>Publisher extracted article text that replaced the feed teaser.</p>',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, created_at, completed_at)
       VALUES ('job-mig-crawled', 'article_crawl', 'completed', ?, ?, 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({ articleId: 'mig-crawled', feedId: 'f-mig' }),
      JSON.stringify({ upgraded: true }),
      now,
      now,
    );

    db.prepare('DELETE FROM schema_migrations WHERE version = 17').run();

    initializeDatabase();

    const origins = db
      .prepare('SELECT id, body_origin FROM articles ORDER BY id')
      .all();
    expect(origins).toEqual([
      { id: 'mig-crawled', body_origin: 'crawled' },
      { id: 'mig-empty', body_origin: 'empty' },
      { id: 'mig-inline-full', body_origin: 'full' },
      { id: 'mig-long-teaser', body_origin: 'summary' },
    ]);

    const ftsHit = db
      .prepare(
        'SELECT article_id FROM article_search WHERE article_search MATCH \'"Vec" AND "String"\'',
      )
      .all();
    expect(ftsHit).toEqual([{ article_id: 'mig-inline-full' }]);

    // Verify pruneOperationalHistory classifies ambiguous legacy rows before deleting 30-day-old crawl jobs
    // and retains unread stub + custom-selector full markers so post-prune backfill does not re-crawl
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { enqueueArticleCrawlBackfill } =
      await import('#lib/server/feed/job-queue.ts');
    const oldCompletedAt = now - 35 * 24 * 60 * 60 * 1000;
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at)
       VALUES ('f-mig-selector', 'https://selector.example/rss', 'Selector Feed', 1, 1, 'article.prose', ?, ?)`,
    ).run(now, now);
    insertLegacy.run(
      'mig-prune-upgraded',
      'https://example.com/4',
      'Prune Upgraded',
      'Short teaser.',
      '<p>Full upgraded body before job history pruning.</p>',
      now,
      now,
      now,
    );
    insertLegacy.run(
      'mig-prune-teaser',
      'https://example.com/5',
      'Prune Teaser',
      'Short teaser.',
      '<p>Short teaser.</p>',
      now,
      now,
      now,
    );
    insertLegacy.run(
      'mig-prune-iframe',
      'https://example.com/6',
      'Embedded Video Post',
      '',
      '<iframe src="https://video.example/embed/1"></iframe>',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, fetched_at, created_at, updated_at)
       VALUES ('mig-prune-selector-full', 'f-mig-selector', 'https://selector.example/1', 'Selector Full', 'Intro.', '<p>Intro.</p><p>Multi-paragraph inline feed body already checked against custom selector.</p>', '', 0, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, created_at, completed_at)
       VALUES
         ('job-prune-up', 'article_crawl', 'completed', ?, ?, 1, 3, ?, ?),
         ('job-prune-teaser', 'article_crawl', 'completed', ?, ?, 1, 3, ?, ?),
         ('job-prune-selector-full', 'article_crawl', 'completed', ?, ?, 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({ articleId: 'mig-prune-upgraded', feedId: 'f-mig' }),
      JSON.stringify({ upgraded: true }),
      oldCompletedAt,
      oldCompletedAt,
      JSON.stringify({ articleId: 'mig-prune-teaser', feedId: 'f-mig' }),
      JSON.stringify({ upgraded: false }),
      oldCompletedAt,
      oldCompletedAt,
      JSON.stringify({
        articleId: 'mig-prune-selector-full',
        feedId: 'f-mig-selector',
        cssSelector: 'article.prose',
        useProxy: false,
      }),
      JSON.stringify({ upgraded: false }),
      oldCompletedAt,
      oldCompletedAt,
    );

    pruneOperationalHistory(now);

    expect(
      db
        .prepare(
          "SELECT id, body_origin FROM articles WHERE id IN ('mig-prune-upgraded', 'mig-prune-teaser', 'mig-prune-iframe', 'mig-prune-selector-full') ORDER BY id",
        )
        .all(),
    ).toEqual([
      { id: 'mig-prune-iframe', body_origin: 'full' },
      { id: 'mig-prune-selector-full', body_origin: 'full' },
      { id: 'mig-prune-teaser', body_origin: 'summary' },
      { id: 'mig-prune-upgraded', body_origin: 'crawled' },
    ]);
    // Upgraded crawl job can be pruned now that body_origin='crawled' is persisted; unread summary and custom-selector full markers are retained
    expect(
      db
        .prepare(
          "SELECT id FROM jobs WHERE id IN ('job-prune-up', 'job-prune-teaser', 'job-prune-selector-full') ORDER BY id",
        )
        .pluck()
        .all(),
    ).toEqual(['job-prune-selector-full', 'job-prune-teaser']);
    expect(enqueueArticleCrawlBackfill({ now })).toBe(0);
  });
});
