import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeCategory, normalizeCategoryKey } from '#lib/category.ts';
import { hashPromptEquivalenceInput } from '#lib/server/ai/prompts.ts';
import { readPrivateEnv } from '#lib/server/env.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import { resolveCanonicalStoryUrl } from '#lib/server/source-url.ts';

let db: Database.Database | null = null;

export function registerDbFunctions(database: Database.Database): void {
  if (typeof database.function !== 'function') return;
  database.function('strip_html', { deterministic: true }, (value: unknown) =>
    typeof value === 'string' ? stripHtml(value) : '',
  );
  database.function(
    'normalize_category',
    { deterministic: true },
    (value: unknown) =>
      typeof value === 'string' ? normalizeCategory(value) : '',
  );
  database.function(
    'lower_category',
    { deterministic: true },
    (value: unknown) =>
      typeof value === 'string' ? normalizeCategoryKey(value) : '',
  );
  database.function(
    'canonical_story_url',
    { deterministic: true },
    (url: unknown, externalUrl: unknown) =>
      resolveCanonicalStoryUrl({
        url: typeof url === 'string' ? url : '',
        external_url: typeof externalUrl === 'string' ? externalUrl : '',
      }),
  );
  database.function(
    'article_prompt_hash',
    { deterministic: true },
    (
      title: unknown,
      author: unknown,
      categories: unknown,
      summary: unknown,
      content: unknown,
    ) =>
      hashPromptEquivalenceInput({
        title: typeof title === 'string' ? title : '',
        author: typeof author === 'string' ? author : '',
        categories: typeof categories === 'string' ? categories : '',
        summary: typeof summary === 'string' ? summary : '',
        content: typeof content === 'string' ? content : '',
      }),
  );
}

/** Check identity without opening a database for an isolated caller. */
export function isCurrentDb(connection: Database.Database): boolean {
  return db === connection;
}

export function getDb(): Database.Database {
  if (db) return db;
  const dbPath = readPrivateEnv('DATABASE_URL') || './data/feed-me-maybe.db';
  const dbDir = path.dirname(dbPath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  // Keep feed refreshes responsive without forcing a full fsync for every
  // small interaction. WAL still protects readers while a refresh is writing.
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('temp_store = MEMORY');
  db.pragma('foreign_keys = ON');
  db.pragma('recursive_triggers = ON');
  registerDbFunctions(db);
  return db;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
