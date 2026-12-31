import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { parseHTML } from 'linkedom';
import {
  MAX_ARTICLE_TAGS_PER_ARTICLE,
  normalizeArticleTagKey,
  validateArticleTag,
} from '#lib/article-tags.ts';
import {
  MAX_SAVED_IMPORT_BYTES,
  MAX_SAVED_IMPORT_ITEMS,
  MAX_SAVED_IMPORT_SKIPPED_DETAILS,
  formatSavedImportSizeLimit,
  type SavedImportFormat,
  type SavedImportResult,
  type SavedImportSkippedEntry,
} from '#lib/saved-import.ts';
import {
  addArticleTag,
  getArticleTags,
  replaceArticleTags,
} from '#lib/server/article-tags.ts';
import { getDb } from '#lib/server/db/index.ts';
import { enqueueArticleCrawlBatch } from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  findExistingArticleByCanonicalUrl,
  getOrCreateSavedPagesFeed,
  SavePageError,
  validateSavePageUrl,
} from '#lib/server/saved-pages.ts';
import { canonicalizeArticleUrl } from '#lib/server/source-url.ts';
import { bumpServerStateRevision } from '#lib/server/state-revision.ts';
import {
  MAX_ARTICLE_NOTE_LENGTH,
  normalizeArticleNote,
} from '#lib/utils/article-note.ts';
import { SAVED_EXPORT_SCHEMA_VERSION } from '#lib/utils/saved-export.ts';

const MAX_TITLE_LENGTH = 500;
const MAX_AUTHOR_LENGTH = 200;
const MAX_SUMMARY_LENGTH = 400;

export class SavedImportError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'SavedImportError';
    this.status = status;
  }
}

export interface ParsedSavedImportItem {
  url: string;
  title: string;
  author: string;
  summary: string;
  publishedAt: number | null;
  savedAt: number | null;
  read: boolean;
  tags: string[];
  note: string;
}

export interface ParsedSavedImportFile {
  format: SavedImportFormat;
  items: ParsedSavedImportItem[];
}

function stripBom(raw: string): string {
  return raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
}

function normalizeInlineText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\t\n\f\r ]+/g, ' ').trim();
}

function normalizeNoteValue(value: unknown): string {
  if (typeof value !== 'string') return '';
  const normalized = normalizeArticleNote(value);
  if (!normalized) return '';
  return normalized.slice(0, MAX_ARTICLE_NOTE_LENGTH);
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw < 1e11 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return numeric < 1e11 ? Math.floor(numeric * 1000) : Math.floor(numeric);
  }

  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

function parseReadStatus(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return (
    normalized === 'read' ||
    normalized === 'archive' ||
    normalized === 'archived' ||
    normalized === 'true' ||
    normalized === '1' ||
    normalized === 'yes'
  );
}

function splitTagString(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw
    .split(/[,;|]/)
    .map((part) => normalizeInlineText(part))
    .filter(Boolean);
}

function sanitizeImportedTags(rawTags: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of rawTags) {
    const validated = validateArticleTag(raw);
    if (!validated.ok) continue;
    if (seen.has(validated.value.normalizedTag)) continue;
    seen.add(validated.value.normalizedTag);
    result.push(validated.value.tag);
    if (result.length >= MAX_ARTICLE_TAGS_PER_ARTICLE) break;
  }
  return result;
}

function fallbackTitleFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/+$/, '');
    return path && path !== '/'
      ? `${parsed.hostname}${path}`.slice(0, MAX_TITLE_LENGTH)
      : parsed.hostname.slice(0, MAX_TITLE_LENGTH);
  } catch {
    return url.slice(0, MAX_TITLE_LENGTH) || 'Untitled';
  }
}

/**
 * Zero-dependency RFC 4180 CSV parser supporting quoted fields, escaped quotes,
 * embedded commas, and embedded newlines.
 */
export function parseCsvRows(input: string): string[][] {
  const text = stripBom(input);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }

    if (ch === ',') {
      row.push(field);
      field = '';
      fieldStarted = false;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i += 1;
      }
      row.push(field);
      if (row.some((cell) => cell.trim().length > 0)) {
        rows.push(row);
      }
      row = [];
      field = '';
      fieldStarted = false;
      continue;
    }

    field += ch;
    fieldStarted = true;
  }

  if (fieldStarted || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim().length > 0)) {
      rows.push(row);
    }
  }

  return rows;
}

function normalizeCsvHeader(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function findCsvColumnIndex(
  headers: readonly string[],
  aliases: readonly string[],
): number {
  for (const alias of aliases) {
    const idx = headers.indexOf(alias);
    if (idx !== -1) return idx;
  }
  return -1;
}

function parseSavedJsonContent(content: string): ParsedSavedImportFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new SavedImportError('Invalid JSON file.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SavedImportError(
      'Saved JSON file must contain a Feed Me Maybe export object.',
    );
  }

  const envelope = parsed as Record<string, unknown>;
  if (envelope.schemaVersion !== SAVED_EXPORT_SCHEMA_VERSION) {
    throw new SavedImportError(
      `Unsupported Saved JSON schemaVersion (expected ${SAVED_EXPORT_SCHEMA_VERSION}).`,
    );
  }

  if (!Array.isArray(envelope.articles)) {
    throw new SavedImportError('Saved JSON file is missing an articles array.');
  }

  const items: ParsedSavedImportItem[] = [];
  for (const entry of envelope.articles) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      items.push({
        url: '',
        title: '',
        author: '',
        summary: '',
        publishedAt: null,
        savedAt: null,
        read: false,
        tags: [],
        note: '',
      });
      continue;
    }
    const record = entry as Record<string, unknown>;
    const rawTags = Array.isArray(record.tags)
      ? record.tags.filter((tag): tag is string => typeof tag === 'string')
      : [];
    items.push({
      url: typeof record.url === 'string' ? record.url.trim() : '',
      title: normalizeInlineText(record.title),
      author: normalizeInlineText(record.author),
      summary: '',
      publishedAt: parseTimestampMs(record.publishedAt),
      savedAt: parseTimestampMs(record.savedAt),
      read: parseReadStatus(record.read),
      tags: rawTags,
      note: normalizeNoteValue(record.note),
    });
  }

  return { format: 'saved_json', items };
}

function findNetscapeDescription(anchor: Element): string {
  const dt = anchor.closest('dt');
  if (dt) {
    const next = dt.nextElementSibling;
    if (next && next.tagName.toUpperCase() === 'DD') {
      return normalizeNoteValue(next.textContent ?? '');
    }
    // Some malformed bookmark exports nest <DD> inside <DT>.
    const nested = dt.querySelector('dd');
    if (nested) {
      return normalizeNoteValue(nested.textContent ?? '');
    }
  }
  const sibling = anchor.nextElementSibling;
  if (sibling && sibling.tagName.toUpperCase() === 'DD') {
    return normalizeNoteValue(sibling.textContent ?? '');
  }
  return '';
}

function getAttributeCaseInsensitive(
  element: Element,
  name: string,
): string | null {
  const lower = name.toLowerCase();
  const direct = element.getAttribute(lower);
  if (direct !== null) return direct;
  const upper = element.getAttribute(name.toUpperCase());
  if (upper !== null) return upper;
  for (const attr of Array.from(element.attributes)) {
    if (attr.name.toLowerCase() === lower) {
      return attr.value;
    }
  }
  return null;
}

function parseNetscapeHtmlContent(content: string): ParsedSavedImportFile {
  const { document } = parseHTML(content);
  const anchors = Array.from(document.querySelectorAll('a'));
  const items: ParsedSavedImportItem[] = [];

  for (const anchor of anchors) {
    const rawHref = getAttributeCaseInsensitive(anchor, 'href');
    if (rawHref === null) continue;
    const href = rawHref.trim();
    const title = normalizeInlineText(anchor.textContent ?? '');
    const addDate =
      parseTimestampMs(getAttributeCaseInsensitive(anchor, 'add_date')) ??
      parseTimestampMs(getAttributeCaseInsensitive(anchor, 'time_added'));
    const tagsAttr = getAttributeCaseInsensitive(anchor, 'tags') ?? '';
    const tags = splitTagString(tagsAttr);
    const note = findNetscapeDescription(anchor);

    items.push({
      url: href,
      title,
      author: '',
      summary: '',
      publishedAt: null,
      savedAt: addDate,
      read: false,
      tags,
      note,
    });
  }

  return { format: 'netscape_html', items };
}

function parseCsvContent(content: string): ParsedSavedImportFile {
  const rows = parseCsvRows(content);
  if (rows.length === 0) {
    return { format: 'csv', items: [] };
  }

  const headers = rows[0].map(normalizeCsvHeader);
  const urlIdx = findCsvColumnIndex(headers, [
    'url',
    'link',
    'uri',
    'href',
    'address',
  ]);
  if (urlIdx === -1) {
    throw new SavedImportError(
      'CSV file must include a "url" or "link" header column.',
    );
  }

  const titleIdx = findCsvColumnIndex(headers, ['title', 'name']);
  const tagsIdx = findCsvColumnIndex(headers, ['tags', 'tag']);
  const folderIdx = findCsvColumnIndex(headers, [
    'folder',
    'folders',
    'collection',
  ]);
  const noteIdx = findCsvColumnIndex(headers, [
    'note',
    'notes',
    'description',
    'comment',
  ]);
  const excerptIdx = findCsvColumnIndex(headers, [
    'excerpt',
    'summary',
    'selection',
  ]);
  const timestampIdx = findCsvColumnIndex(headers, [
    'time_added',
    'created',
    'saved_at',
    'timestamp',
    'date_added',
    'added_at',
    'created_at',
  ]);
  const statusIdx = findCsvColumnIndex(headers, [
    'status',
    'read',
    'is_read',
    'archived',
  ]);
  const authorIdx = findCsvColumnIndex(headers, ['author', 'byline']);

  const items: ParsedSavedImportItem[] = [];
  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i];
    const url = (row[urlIdx] ?? '').trim();
    const title = titleIdx !== -1 ? normalizeInlineText(row[titleIdx]) : '';
    const author = authorIdx !== -1 ? normalizeInlineText(row[authorIdx]) : '';
    const note = noteIdx !== -1 ? normalizeNoteValue(row[noteIdx]) : '';
    const summary =
      excerptIdx !== -1 ? normalizeInlineText(row[excerptIdx]) : '';
    const savedAt =
      timestampIdx !== -1 ? parseTimestampMs(row[timestampIdx]) : null;
    const rawStatus = statusIdx !== -1 ? (row[statusIdx] ?? '').trim() : '';
    const rawFolder =
      folderIdx !== -1 ? normalizeInlineText(row[folderIdx]) : '';
    const folderLower = rawFolder.toLowerCase();

    const read =
      statusIdx !== -1
        ? parseReadStatus(rawStatus)
        : folderLower === 'archive' || folderLower === 'archived';

    const tags: string[] = [];
    if (tagsIdx !== -1 && row[tagsIdx]) {
      tags.push(...splitTagString(row[tagsIdx]));
    }
    if (
      rawFolder &&
      folderLower !== 'unread' &&
      folderLower !== 'archive' &&
      folderLower !== 'archived' &&
      folderLower !== 'unsorted'
    ) {
      tags.push(rawFolder);
    }

    items.push({
      url,
      title,
      author,
      summary,
      publishedAt: null,
      savedAt,
      read,
      tags,
      note,
    });
  }

  return { format: 'csv', items };
}

function looksLikeNetscapeHtml(trimmed: string, filename?: string): boolean {
  const lowerFilename = (filename ?? '').trim().toLowerCase();
  if (lowerFilename.endsWith('.html') || lowerFilename.endsWith('.htm')) {
    return true;
  }
  const sample = trimmed.slice(0, 4096).toLowerCase();
  return (
    sample.includes('<!doctype netscape-bookmark-file-1') ||
    sample.includes('<dl') ||
    sample.includes('<dt>') ||
    /<a\s+[^>]*href\s*=/i.test(sample)
  );
}

function looksLikeJson(trimmed: string, filename?: string): boolean {
  const lowerFilename = (filename ?? '').trim().toLowerCase();
  if (lowerFilename.endsWith('.json')) {
    return true;
  }
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

/**
 * Auto-detects and parses Netscape Bookmark HTML, CSV, or Feed Me Maybe Saved JSON.
 */
export function parseSavedImportContent(
  rawContent: string,
  filename?: string,
): ParsedSavedImportFile {
  const cleaned = stripBom(rawContent);
  const trimmed = cleaned.trim();
  if (!trimmed) {
    throw new SavedImportError('Import file is empty.');
  }

  if (looksLikeJson(trimmed, filename)) {
    return parseSavedJsonContent(trimmed);
  }

  if (looksLikeNetscapeHtml(trimmed, filename)) {
    return parseNetscapeHtmlContent(trimmed);
  }

  return parseCsvContent(cleaned);
}

function mergeArticleTagsInPlace(
  db: Database.Database,
  articleId: string,
  rawTags: readonly string[],
  now: number,
): boolean {
  const cleanTags = sanitizeImportedTags(rawTags);
  if (cleanTags.length === 0) return false;

  const existingTags = getArticleTags(articleId, db);
  const existingKeys = new Set(
    existingTags.map((tag) => normalizeArticleTagKey(tag)),
  );
  let remainingCapacity = MAX_ARTICLE_TAGS_PER_ARTICLE - existingTags.length;
  if (remainingCapacity <= 0) return false;

  let changed = false;
  let offset = 0;
  for (const tag of cleanTags) {
    if (remainingCapacity <= 0) break;
    const key = normalizeArticleTagKey(tag);
    if (!key || existingKeys.has(key)) continue;
    addArticleTag(articleId, tag, db, now + offset);
    existingKeys.add(key);
    remainingCapacity -= 1;
    offset += 1;
    changed = true;
  }
  return changed;
}

export interface ImportSavedArticlesOptions {
  filename?: string;
  db?: Database.Database;
  now?: number;
  maxBytes?: number;
  maxItems?: number;
  wake?: () => void;
}

/**
 * Parses and bulk-imports saved articles in a single SQLite transaction,
 * deduplicating by canonical URL, preserving metadata/tags/notes, and queueing
 * background `article_crawl` jobs for newly inserted stub rows.
 */
export function importSavedArticles(
  rawContent: string,
  options: ImportSavedArticlesOptions = {},
): SavedImportResult {
  const maxBytes = options.maxBytes ?? MAX_SAVED_IMPORT_BYTES;
  const maxItems = options.maxItems ?? MAX_SAVED_IMPORT_ITEMS;

  if (Buffer.byteLength(rawContent, 'utf8') > maxBytes) {
    throw new SavedImportError(
      `Import file exceeds the ${formatSavedImportSizeLimit(maxBytes)} upload limit.`,
      413,
    );
  }

  const parsed = parseSavedImportContent(rawContent, options.filename);
  if (parsed.items.length > maxItems) {
    throw new SavedImportError(
      `Import files are limited to ${maxItems.toLocaleString('en-US')} items per upload (found ${parsed.items.length.toLocaleString('en-US')}).`,
      400,
    );
  }

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const skippedItems: SavedImportSkippedEntry[] = [];
  let imported = 0;
  let alreadySaved = 0;
  let skipped = 0;
  const insertedArticleIds: string[] = [];
  let savedPagesFeedId: string | undefined;

  const recordSkip = (url: string, reason: string) => {
    skipped += 1;
    if (skippedItems.length < MAX_SAVED_IMPORT_SKIPPED_DETAILS) {
      skippedItems.push({
        url: url.slice(0, 200),
        reason,
      });
    }
  };

  let serverRevision: number | null = null;

  db.transaction(() => {
    const batchCanonicalToArticleId = new Map<string, string>();
    let mutated = false;

    const selectExistingNoteStmt = db.prepare(
      'SELECT note FROM articles WHERE id = ? LIMIT 1',
    );
    const markSavedStmt = db.prepare(
      `UPDATE articles
       SET saved = 1,
           saved_at = COALESCE(saved_at, ?),
           cleared_at = NULL,
           updated_at = ?,
           state_version = COALESCE(state_version, 0) + 1
       WHERE id = ?`,
    );
    const updateMissingNoteStmt = db.prepare(
      `UPDATE articles
       SET note = ?,
           note_updated_at = ?,
           updated_at = ?
       WHERE id = ?`,
    );
    const insertStubStmt = db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, normalized_title, author, summary,
         content, body_origin, image_url, published_at, fetched_at,
         read, read_at, saved, saved_at, note, note_updated_at,
         state_version, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', '', ?, ?, ?, ?, 1, ?, ?, ?, 1, ?, ?)`,
    );

    const ensureSavedPagesFeedId = (): string => {
      if (!savedPagesFeedId) {
        savedPagesFeedId = getOrCreateSavedPagesFeed(db, now).id;
      }
      return savedPagesFeedId;
    };

    const preserveMissingNote = (articleId: string, note: string): boolean => {
      if (!note) return false;
      const row = selectExistingNoteStmt.get(articleId) as
        { note?: string | null } | undefined;
      if (row && typeof row.note === 'string' && row.note.trim().length > 0) {
        return false;
      }
      updateMissingNoteStmt.run(
        note,
        new Date(now).toISOString(),
        now,
        articleId,
      );
      return true;
    };

    for (const item of parsed.items) {
      let validatedUrl: string;
      try {
        validatedUrl = validateSavePageUrl(item.url);
      } catch (error) {
        if (error instanceof SavePageError) {
          recordSkip(
            item.url,
            error.code === 'ssrf_blocked'
              ? 'Private or local network URL blocked'
              : error.message || 'Invalid URL',
          );
        } else {
          recordSkip(item.url, 'Invalid URL');
        }
        continue;
      }

      const canonicalUrl = canonicalizeArticleUrl(validatedUrl) ?? validatedUrl;
      const batchExistingId = batchCanonicalToArticleId.get(canonicalUrl);
      if (batchExistingId) {
        alreadySaved += 1;
        if (mergeArticleTagsInPlace(db, batchExistingId, item.tags, now)) {
          mutated = true;
        }
        if (preserveMissingNote(batchExistingId, item.note)) {
          mutated = true;
        }
        continue;
      }

      const existing = findExistingArticleByCanonicalUrl(db, validatedUrl);
      if (existing) {
        batchCanonicalToArticleId.set(canonicalUrl, existing.id);
        if (existing.saved) {
          alreadySaved += 1;
        } else {
          markSavedStmt.run(item.savedAt ?? now, now, existing.id);
          imported += 1;
          mutated = true;
        }
        if (mergeArticleTagsInPlace(db, existing.id, item.tags, now)) {
          mutated = true;
        }
        if (preserveMissingNote(existing.id, item.note)) {
          mutated = true;
        }
        continue;
      }

      const feedId = ensureSavedPagesFeedId();
      const articleId = crypto.randomUUID();
      const title = (item.title || fallbackTitleFromUrl(validatedUrl)).slice(
        0,
        MAX_TITLE_LENGTH,
      );
      const normalizedTitle = title.toLowerCase().replace(/\s+/g, ' ').trim();
      const author = item.author.slice(0, MAX_AUTHOR_LENGTH);
      const summary = item.summary.slice(0, MAX_SUMMARY_LENGTH);
      const savedAt = item.savedAt ?? now;
      const readFlag = item.read ? 1 : 0;
      const readAt = item.read ? savedAt : null;
      const note = item.note;
      const noteUpdatedAt = note ? new Date(now).toISOString() : null;

      insertStubStmt.run(
        articleId,
        feedId,
        validatedUrl,
        validatedUrl,
        title,
        normalizedTitle,
        author,
        summary,
        item.publishedAt,
        now,
        readFlag,
        readAt,
        savedAt,
        note,
        noteUpdatedAt,
        now,
        now,
      );

      const cleanTags = sanitizeImportedTags(item.tags);
      if (cleanTags.length > 0) {
        replaceArticleTags(articleId, cleanTags, db, now);
      }

      batchCanonicalToArticleId.set(canonicalUrl, articleId);
      insertedArticleIds.push(articleId);
      imported += 1;
      mutated = true;
    }

    if (mutated) {
      serverRevision = bumpServerStateRevision(db, now);
    }
  })();

  let queuedCrawls = 0;
  if (insertedArticleIds.length > 0) {
    queuedCrawls = enqueueArticleCrawlBatch(insertedArticleIds, {
      db,
      feedId: savedPagesFeedId,
      now,
      force: true,
    });
    if (queuedCrawls > 0) {
      const wake = options.wake ?? (options.db ? undefined : wakePoller);
      wake?.();
    }
  }

  return {
    format: parsed.format,
    totalParsed: parsed.items.length,
    imported,
    alreadySaved,
    skipped,
    queuedCrawls,
    skippedItems,
    serverRevision,
  };
}
