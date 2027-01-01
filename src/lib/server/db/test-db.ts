import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { closeDb, getDb } from './index.ts';
import { initializeDatabase } from './migrate.ts';

export type TestDbHandle = {
  db: Database.Database;
  dbPath: string;
  dir: string;
  reset: () => void;
  cleanup: () => void;
};

export function removeDbFiles(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      unlinkSync(`${dbPath}${suffix}`);
    } catch {
      // Ignore missing or already-removed SQLite files.
    }
  }
}

/**
 * Creates an isolated temporary SQLite database, points `DATABASE_URL` at it,
 * initializes the schema/migrations, and provides reset + full cleanup helpers.
 */
export function createTestDb(prefix = 'feed-me-maybe-test-'): TestDbHandle {
  const originalDbUrl = process.env.DATABASE_URL;
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, 'test.db');

  closeDb();
  // Temporary test databases live in mkdtemp directories and are removed in
  // cleanup(); pre-enabling WAL with synchronous = OFF avoids OS fsyncs both
  // during getDb() bootstrap and across initializeDatabase() / reset().
  const bootstrapDb = new Database(dbPath);
  bootstrapDb.pragma('synchronous = OFF');
  bootstrapDb.pragma('journal_mode = WAL');
  bootstrapDb.close();

  process.env.DATABASE_URL = dbPath;
  const db = getDb();
  db.pragma('synchronous = OFF');
  initializeDatabase();

  const resetTables = db.transaction(() => {
    db.exec(`
      DELETE FROM ranking_refresh_queue;
      DELETE FROM article_score_history;
      DELETE FROM sqlite_sequence WHERE name = 'article_score_history';
      DELETE FROM article_state_history;
      DELETE FROM article_ai_metadata;
      DELETE FROM article_translations;
      DELETE FROM article_highlights;
      DELETE FROM user_interactions;
      DELETE FROM feed_fetch_logs;
      DELETE FROM jobs;
      DELETE FROM article_tags;
      DELETE FROM article_revisions;
      DELETE FROM articles;
      DELETE FROM feeds;
      DELETE FROM opml_subscriptions;
      DELETE FROM saved_searches;
      DELETE FROM user_preference_memory;
      DELETE FROM user_preference_memory_archive;
      DELETE FROM provider_configs;
      DELETE FROM app_settings
        WHERE key IN (
          'ai_secret_key_fingerprint',
          'ai_provider_catalog_snapshot',
          'provider_cooldown_ai_process_secret_fingerprint',
          'last_history_prune_at',
          'auto_hide_strong_dislikes',
          'reading_interest_mode',
          'last_opml_sync_at',
          'preferred_reading_language'
        );
      UPDATE app_settings SET value = '0' WHERE key = 'auto_mark_read_days';
      DELETE FROM webhook_deliveries;
      DELETE FROM webhooks;
      DELETE FROM app_error_logs;
      DELETE FROM read_tokens;
      DELETE FROM sessions;
    `);
  });

  return {
    db,
    dbPath,
    dir,
    reset() {
      resetTables();
    },
    cleanup() {
      closeDb();
      if (originalDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDbUrl;
      }
      removeDbFiles(dbPath);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type InsertTestFeedOptions = {
  id?: string;
  url?: string;
  title?: string | null;
  category?: string;
  enabled?: boolean | number;
  ignoreEntryUpdates?: boolean | number;
  useProxy?: boolean | number;
  pollIntervalMins?: number;
  openMode?: string | null;
  defaultSort?: string | null;
  dedupStrategy?: string;
  autoMarkReadDays?: number | null;
  maxUnreadItems?: number | null;
  sourceType?: string;
  etag?: string | null;
  lastModifiedHeader?: string | null;
  errorCount?: number;
  language?: string | null;
  blockRules?: string;
  keepRules?: string;
  markReadRules?: string;
  autoSaveRules?: string;
  autoTagRules?: string;
  now?: number;
};

export function insertTestFeed(
  db: Database.Database,
  options: InsertTestFeedOptions = {},
): string {
  const now = options.now ?? Date.now();
  const id = options.id ?? `feed-${crypto.randomUUID()}`;
  const url = options.url ?? `https://example.com/${id}.xml`;
  db.prepare(
    `INSERT INTO feeds (
      id, url, title, category, enabled, ignore_entry_updates, use_proxy, poll_interval_mins,
      open_mode, default_sort, dedup_strategy, auto_mark_read_days, max_unread_items, source_type, etag, last_modified_header,
      error_count, language, block_rules, keep_rules, mark_read_rules,
      auto_save_rules, auto_tag_rules, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    url,
    options.title ?? '',
    options.category ?? '',
    options.enabled === undefined ? 1 : Number(Boolean(options.enabled)),
    options.ignoreEntryUpdates ? 1 : 0,
    options.useProxy ? 1 : 0,
    options.pollIntervalMins ?? 15,
    options.openMode ?? null,
    options.defaultSort ?? null,
    options.dedupStrategy ?? 'default',
    options.autoMarkReadDays ?? null,
    options.maxUnreadItems ?? null,
    options.sourceType ?? 'rss',
    options.etag ?? null,
    options.lastModifiedHeader ?? null,
    options.errorCount ?? 0,
    options.language ?? null,
    options.blockRules ?? '',
    options.keepRules ?? '',
    options.markReadRules ?? '',
    options.autoSaveRules ?? '',
    options.autoTagRules ?? '',
    now,
    now,
  );
  return id;
}

export type InsertTestArticleOptions = {
  id?: string;
  feedId: string;
  guid?: string;
  url?: string;
  title?: string;
  author?: string;
  summary?: string;
  content?: string;
  imageUrl?: string;
  enclosureUrl?: string | null;
  enclosureType?: string | null;
  enclosureKind?: string | null;
  enclosureLength?: number | null;
  enclosureDurationSeconds?: number | null;
  enclosureChaptersUrl?: string | null;
  enclosureChaptersType?: string | null;
  enclosureTranscriptUrl?: string | null;
  enclosureTranscriptType?: string | null;
  externalUrl?: string;
  commentsUrl?: string;
  language?: string | null;
  categories?: string;
  publishedAt?: number | null;
  fetchedAt?: number;
  read?: boolean | number;
  saved?: boolean | number;
  hidden?: boolean | number;
  clearedAt?: number | null;
  thumbsUp?: boolean | number;
  boosted?: boolean | number;
  thumbsDown?: boolean | number;
  rejected?: boolean | number;
  stateVersion?: number;
  heuristicScore?: number | null;
  jevScore?: number | null;
  combinedScore?: number | null;
  now?: number;
};

export function insertTestArticle(
  db: Database.Database,
  options: InsertTestArticleOptions,
): string {
  const now = options.now ?? Date.now();
  const id = options.id ?? `article-${crypto.randomUUID()}`;
  const url = options.url ?? `https://example.com/${id}`;
  db.prepare(
    `INSERT INTO articles (
      id, feed_id, guid, url, title, author, summary, content, image_url,
      enclosure_url, enclosure_type, enclosure_kind, enclosure_length, enclosure_duration_seconds,
      enclosure_chapters_url, enclosure_chapters_type,
      enclosure_transcript_url, enclosure_transcript_type,
      external_url, comments_url, language, categories, published_at, fetched_at, read, saved, hidden,
      cleared_at, thumbs_up, boosted, thumbs_down, rejected, state_version,
      heuristic_score, jev_score, combined_score, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    options.feedId,
    options.guid ?? '',
    url,
    options.title ?? 'Test Article',
    options.author ?? '',
    options.summary ?? '',
    options.content ?? '',
    options.imageUrl ?? '',
    options.enclosureUrl ?? null,
    options.enclosureType ?? null,
    options.enclosureKind ?? null,
    options.enclosureLength ?? null,
    options.enclosureDurationSeconds ?? null,
    options.enclosureChaptersUrl ?? null,
    options.enclosureChaptersType ?? null,
    options.enclosureTranscriptUrl ?? null,
    options.enclosureTranscriptType ?? null,
    options.externalUrl ?? '',
    options.commentsUrl ?? '',
    options.language ?? null,
    options.categories ?? '',
    options.publishedAt === undefined ? now : options.publishedAt,
    options.fetchedAt ?? now,
    options.read ? 1 : 0,
    options.saved ? 1 : 0,
    options.hidden ? 1 : 0,
    options.clearedAt ?? null,
    options.thumbsUp ? 1 : 0,
    options.boosted ? 1 : 0,
    options.thumbsDown ? 1 : 0,
    options.rejected ? 1 : 0,
    options.stateVersion ?? 0,
    options.heuristicScore === undefined ? 0 : options.heuristicScore,
    options.jevScore ?? null,
    options.combinedScore === undefined ? 0 : options.combinedScore,
    now,
    now,
  );
  return id;
}
