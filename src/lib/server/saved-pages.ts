import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { OfflineArticle } from '#lib/offline/types.ts';
import { MAX_INITIAL_SUBSCRIBE_URL_LENGTH } from '#lib/share-target.ts';
import { fetchPublisherArticleDetailed } from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import { SafeFetchError, validatePublicUrl } from '#lib/server/network.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  estimateReadingTimeMinutes,
  hasArticleReadingTimeColumn,
  readingTimeSelectExpression,
} from '#lib/server/reading-time.ts';
import { canonicalizeArticleUrl } from '#lib/server/source-url.ts';
import { bumpServerStateRevision } from '#lib/server/state-revision.ts';
import { sanitizeHtml } from '#lib/utils/format.ts';

export const SAVED_PAGES_SOURCE_TYPE = 'saved_pages';
export const SAVED_PAGES_FEED_URL = 'internal://saved-pages';
export const SAVED_PAGES_FEED_TITLE = 'Saved Pages';

const MAX_TITLE_LENGTH = 500;
const MAX_AUTHOR_LENGTH = 200;
const MAX_SUMMARY_LENGTH = 400;

export type SavedPagesFeedRow = {
  id: string;
  url: string;
  title: string;
  source_type: string;
  enabled: number;
  hide_globally: number;
};

export type SavePageErrorCode =
  | 'invalid_url'
  | 'ssrf_blocked'
  | 'challenge'
  | 'fetch_failed'
  | 'extraction_failed';

export class SavePageError extends Error {
  readonly code: SavePageErrorCode;
  readonly status: number;

  constructor(message: string, code: SavePageErrorCode, status: number) {
    super(message);
    this.name = 'SavePageError';
    this.code = code;
    this.status = status;
  }
}

export type SaveWebPageResult = {
  article: OfflineArticle;
  alreadyExisted: boolean;
  serverRevision: number;
};

const feedsHasSourceTypeCache = new WeakMap<Database.Database, boolean>();

function hasFeedsSourceTypeColumn(db: Database.Database): boolean {
  if (feedsHasSourceTypeCache.get(db)) {
    return true;
  }
  try {
    const columns = db.prepare('PRAGMA table_info(feeds)').all() as Array<{
      name?: string;
    }>;
    const hasColumn = columns.some((col) => col.name === 'source_type');
    if (hasColumn) {
      feedsHasSourceTypeCache.set(db, true);
    }
    return hasColumn;
  } catch {
    return false;
  }
}

export function isSavedPagesFeedRow(row: {
  source_type?: unknown;
  url?: unknown;
}): boolean {
  return (
    row.source_type === SAVED_PAGES_SOURCE_TYPE ||
    row.url === SAVED_PAGES_FEED_URL
  );
}

export function excludeSavedPagesFeedSql(
  alias?: string,
  db: Database.Database = getDb(),
): string {
  const urlCol = alias ? `${alias}.url` : 'url';
  if (!hasFeedsSourceTypeColumn(db)) {
    return `COALESCE(${urlCol}, '') != '${SAVED_PAGES_FEED_URL}'`;
  }
  const sourceTypeCol = alias ? `${alias}.source_type` : 'source_type';
  return `(COALESCE(${sourceTypeCol}, 'rss') != '${SAVED_PAGES_SOURCE_TYPE}' AND COALESCE(${urlCol}, '') != '${SAVED_PAGES_FEED_URL}')`;
}

export function getOrCreateSavedPagesFeed(
  db: Database.Database = getDb(),
  now = Date.now(),
): SavedPagesFeedRow {
  const findExisting = () =>
    db
      .prepare(
        `SELECT id, url, title, source_type, enabled, hide_globally
         FROM feeds
         WHERE source_type = ? OR url = ?
         LIMIT 1`,
      )
      .get(SAVED_PAGES_SOURCE_TYPE, SAVED_PAGES_FEED_URL) as
      SavedPagesFeedRow | undefined;

  const existing = findExisting();
  if (existing) return existing;

  const id = crypto.randomUUID();
  db.prepare(
    `INSERT OR IGNORE INTO feeds (
       id, url, title, enabled, hide_globally, source_type, created_at, updated_at
     ) VALUES (?, ?, ?, 0, 1, ?, ?, ?)`,
  ).run(
    id,
    SAVED_PAGES_FEED_URL,
    SAVED_PAGES_FEED_TITLE,
    SAVED_PAGES_SOURCE_TYPE,
    now,
    now,
  );

  const created = findExisting();
  if (!created) {
    throw new Error('Failed to create hidden Saved Pages virtual feed');
  }
  return created;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validateSavePageUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') {
    throw new SavePageError('URL is required', 'invalid_url', 400);
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new SavePageError('URL is required', 'invalid_url', 400);
  }
  if (trimmed.length > MAX_INITIAL_SUBSCRIBE_URL_LENGTH) {
    throw new SavePageError(
      `URL must be ${MAX_INITIAL_SUBSCRIBE_URL_LENGTH} characters or fewer`,
      'invalid_url',
      400,
    );
  }
  if (hasControlChars(trimmed)) {
    throw new SavePageError('Invalid URL', 'invalid_url', 400);
  }

  let parsed: URL;
  try {
    parsed = validatePublicUrl(trimmed);
  } catch (error) {
    if (error instanceof SafeFetchError) {
      const code: SavePageErrorCode =
        error.code === 'private_network' || error.code === 'unsafe_redirect'
          ? 'ssrf_blocked'
          : 'invalid_url';
      throw new SavePageError(error.message, code, 400);
    }
    throw new SavePageError('Invalid URL', 'invalid_url', 400);
  }

  return parsed.href;
}

function canonicalUrlBucket(url: string): string {
  const trimmed = url.trim();
  const queryIdx = trimmed.indexOf('?');
  const hashIdx = trimmed.indexOf('#');
  let cutoff = trimmed.length;
  if (queryIdx >= 0 && queryIdx < cutoff) cutoff = queryIdx;
  if (hashIdx >= 0 && hashIdx < cutoff) cutoff = hashIdx;
  return trimmed.slice(0, cutoff).replace(/\/+$/, '').toLowerCase();
}

const CANONICAL_URL_BUCKET_EXPR =
  "LOWER(RTRIM(CASE WHEN INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '?') > 0 AND (INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '#') = 0 OR INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '?') < INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '#')) THEN SUBSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), 1, INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '?') - 1) WHEN INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '#') > 0 THEN SUBSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), 1, INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '#') - 1) ELSE COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)) END, '/'))";

const RAW_URL_BUCKET_EXPR =
  "LOWER(RTRIM(CASE WHEN INSTR(TRIM(url), '?') > 0 AND (INSTR(TRIM(url), '#') = 0 OR INSTR(TRIM(url), '?') < INSTR(TRIM(url), '#')) THEN SUBSTR(TRIM(url), 1, INSTR(TRIM(url), '?') - 1) WHEN INSTR(TRIM(url), '#') > 0 THEN SUBSTR(TRIM(url), 1, INSTR(TRIM(url), '#') - 1) ELSE TRIM(url) END, '/'))";

export function findExistingArticleByCanonicalUrl(
  db: Database.Database,
  candidateUrl: string,
): { id: string; saved: number } | null {
  const targetCanonical = canonicalizeArticleUrl(candidateUrl);
  if (!targetCanonical) return null;

  const bucket = canonicalUrlBucket(targetCanonical);
  const candidates = db
    .prepare(
      `SELECT id, url, external_url, saved
       FROM articles
       WHERE ${CANONICAL_URL_BUCKET_EXPR} = ?
          OR ${RAW_URL_BUCKET_EXPR} = ?
       ORDER BY saved DESC, COALESCE(saved_at, updated_at, fetched_at) DESC, id DESC`,
    )
    .all(bucket, bucket) as Array<{
    id: string;
    url: string;
    external_url: string | null;
    saved: number;
  }>;

  for (const row of candidates) {
    if (
      canonicalizeArticleUrl(row.url) === targetCanonical ||
      canonicalizeArticleUrl(row.external_url) === targetCanonical
    ) {
      return { id: row.id, saved: row.saved };
    }
  }
  return null;
}

function loadSavedArticleRow(
  db: Database.Database,
  articleId: string,
): OfflineArticle | null {
  const readingTimeExpr = readingTimeSelectExpression(db, 'a');
  const row = db
    .prepare(
      `SELECT a.id, a.feed_id, a.title, a.author, a.categories, a.url, a.external_url, a.comments_url,
              a.summary, a.content, a.body_origin, a.image_url, a.published_at, a.fetched_at, a.updated_at,
              a.saved, a.saved_at, a.read, a.read_at, a.hidden, a.rejected, a.thumbs_up, a.boosted,
              a.thumbs_down, a.cleared_at, a.heuristic_score, a.combined_score,
              ${readingTimeExpr},
              a.reading_progress_ratio, a.reading_checkpoint_heading_id,
              a.reading_checkpoint_heading_text, a.reading_checkpoint_updated_at,
              f.title AS feed_title, f.url AS feed_url,
              f.site_url AS feed_site_url, f.category AS feed_category,
              f.open_mode AS feed_open_mode, f.enabled AS feed_enabled,
              f.hide_globally AS feed_hide_globally
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ?
       LIMIT 1`,
    )
    .get(articleId) as OfflineArticle | undefined;
  return row ?? null;
}

function markExistingArticleSaved(
  db: Database.Database,
  articleId: string,
  now: number,
): { article: OfflineArticle; serverRevision: number } {
  const result = db.transaction(() => {
    db.prepare(
      `UPDATE articles
       SET saved = 1,
           saved_at = ?,
           cleared_at = NULL,
           updated_at = ?,
           state_version = COALESCE(state_version, 0) + 1
       WHERE id = ?`,
    ).run(now, now, articleId);
    const serverRevision = bumpServerStateRevision(db, now);
    const updated = loadSavedArticleRow(db, articleId);
    return { updated, serverRevision };
  })();

  if (!result.updated) {
    throw new Error(`Saved article ${articleId} disappeared after update`);
  }
  return { article: result.updated, serverRevision: result.serverRevision };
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

function buildFallbackSummary(html: string): string {
  const text = stripHtml(html).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= MAX_SUMMARY_LENGTH) return text;
  return `${text.slice(0, MAX_SUMMARY_LENGTH - 1).trimEnd()}…`;
}

export async function saveWebPageByUrl(
  rawUrl: unknown,
  options: {
    db?: Database.Database;
    now?: number;
  } = {},
): Promise<SaveWebPageResult> {
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const validatedUrl = validateSavePageUrl(rawUrl);

  const existingByRequested = findExistingArticleByCanonicalUrl(
    db,
    validatedUrl,
  );
  if (existingByRequested) {
    const { article, serverRevision } = markExistingArticleSaved(
      db,
      existingByRequested.id,
      now,
    );
    return { article, alreadyExisted: true, serverRevision };
  }

  const { article: extracted, failure } = await fetchPublisherArticleDetailed(
    validatedUrl,
    undefined,
    null,
    { now },
  );

  if (failure?.ssrfBlocked || failure?.reason === 'blocked_fetch') {
    throw new SavePageError(
      failure.error || 'URL is blocked by network security policy',
      'ssrf_blocked',
      400,
    );
  }

  if (failure?.reason === 'challenge') {
    throw new SavePageError(
      'Could not extract page: site returned a bot challenge.',
      'challenge',
      422,
    );
  }

  if (extracted?.retryable) {
    throw new SavePageError(
      extracted.error || 'Temporary error fetching page. Please try again.',
      'fetch_failed',
      502,
    );
  }

  if (!extracted || !extracted.content.trim()) {
    if (failure?.httpStatus) {
      throw new SavePageError(
        `Failed to fetch page (HTTP ${failure.httpStatus}).`,
        'fetch_failed',
        422,
      );
    }
    throw new SavePageError(
      failure?.error || 'Could not extract readable content from this page.',
      'extraction_failed',
      422,
    );
  }

  const finalUrl = extracted.finalUrl?.trim() || validatedUrl;
  if (finalUrl !== validatedUrl) {
    const existingByFinal = findExistingArticleByCanonicalUrl(db, finalUrl);
    if (existingByFinal) {
      const { article, serverRevision } = markExistingArticleSaved(
        db,
        existingByFinal.id,
        now,
      );
      return { article, alreadyExisted: true, serverRevision };
    }
  }

  const sanitizedContent = sanitizeHtml(extracted.content).trim();
  if (!sanitizedContent) {
    throw new SavePageError(
      'Could not extract readable content from this page.',
      'extraction_failed',
      422,
    );
  }

  const title = (
    extracted.title?.trim() || fallbackTitleFromUrl(finalUrl)
  ).slice(0, MAX_TITLE_LENGTH);
  const normalizedTitle = title.toLowerCase().replace(/\s+/g, ' ').trim();
  const author = (extracted.author?.trim() || '').slice(0, MAX_AUTHOR_LENGTH);
  const summary = (
    extracted.summary?.trim() || buildFallbackSummary(sanitizedContent)
  ).slice(0, MAX_SUMMARY_LENGTH);
  const imageUrl = extracted.imageUrl?.trim() || '';
  const readingTimeMinutes = estimateReadingTimeMinutes(
    sanitizedContent,
    'crawled',
  );

  const article = db.transaction(() => {
    // Re-check deduplication inside transaction in case of concurrent requests.
    const concurrentMatch =
      findExistingArticleByCanonicalUrl(db, finalUrl) ??
      findExistingArticleByCanonicalUrl(db, validatedUrl);
    if (concurrentMatch) {
      const { article, serverRevision } = markExistingArticleSaved(
        db,
        concurrentMatch.id,
        now,
      );
      return {
        article,
        alreadyExisted: true,
        serverRevision,
      };
    }

    const savedPagesFeed = getOrCreateSavedPagesFeed(db, now);
    const articleId = crypto.randomUUID();
    if (hasArticleReadingTimeColumn(db)) {
      db.prepare(
        `INSERT INTO articles (
           id, feed_id, guid, url, title, normalized_title, author, summary,
           content, body_origin, image_url, published_at, fetched_at,
           read, saved, saved_at, reading_time_minutes, state_version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'crawled', ?, NULL, ?, 0, 1, ?, ?, 1, ?, ?)`,
      ).run(
        articleId,
        savedPagesFeed.id,
        finalUrl,
        finalUrl,
        title,
        normalizedTitle,
        author,
        summary,
        sanitizedContent,
        imageUrl,
        now,
        now,
        readingTimeMinutes,
        now,
        now,
      );
    } else {
      db.prepare(
        `INSERT INTO articles (
           id, feed_id, guid, url, title, normalized_title, author, summary,
           content, body_origin, image_url, published_at, fetched_at,
           read, saved, saved_at, state_version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'crawled', ?, NULL, ?, 0, 1, ?, 1, ?, ?)`,
      ).run(
        articleId,
        savedPagesFeed.id,
        finalUrl,
        finalUrl,
        title,
        normalizedTitle,
        author,
        summary,
        sanitizedContent,
        imageUrl,
        now,
        now,
        now,
        now,
      );
    }
    const serverRevision = bumpServerStateRevision(db, now);
    const inserted = loadSavedArticleRow(db, articleId);
    if (!inserted) {
      throw new Error(`Inserted saved page ${articleId} could not be loaded`);
    }
    return { article: inserted, alreadyExisted: false, serverRevision };
  })();

  return article;
}
