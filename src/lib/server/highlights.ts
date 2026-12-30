import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  normalizeArticleTagKey,
  type UserTagSummary,
} from '#lib/article-tags.ts';
import { getArticleTagsMap } from '#lib/server/article-tags.ts';
import { getDb, isCurrentDb } from '#lib/server/db/index.ts';
import { advanceReadingProgressRevision } from '#lib/server/local-ranking-refresh.ts';
import { scheduleReadingDepthRefresh } from '#lib/server/poller.ts';
import { highlightDepthChanged } from '#lib/server/reading-interests.ts';
import {
  MAX_HIGHLIGHT_BODY_ORIGIN_LENGTH,
  MAX_HIGHLIGHT_CONTEXT_LENGTH,
  MAX_HIGHLIGHT_NOTE_LENGTH,
  MAX_HIGHLIGHT_QUOTE_LENGTH,
  type ArticleHighlight,
  type HighlightFeedOption,
  type HighlightListResult,
  type HighlightReviewAction,
  type HighlightReviewItem,
  type HighlightReviewQueueResult,
  type HighlightReviewSchedule,
  type HighlightWithArticle,
} from '#lib/utils/article-highlights.ts';

export const DEFAULT_HIGHLIGHTS_PAGE_LIMIT = 50;
export const MAX_HIGHLIGHTS_PAGE_LIMIT = 200;
export const REVIEW_DAY_MS = 86_400_000;
export const MAX_REVIEW_INTERVAL_DAYS = 180;
export const DEFAULT_DAILY_REVIEW_LIMIT = 5;
export const MAX_DAILY_REVIEW_LIMIT = 20;

interface HighlightRow {
  id: string;
  article_id: string;
  quote_text: string;
  prefix_text: string;
  suffix_text: string;
  note: string;
  body_origin: string;
  created_at: number;
  updated_at: number;
  review_count: number;
  review_interval_days: number;
  last_reviewed_at: number | null;
  next_review_at: number | null;
  review_muted: number;
}

interface HighlightWithArticleRow extends HighlightRow {
  article_title: string;
  article_url: string;
  article_published_at: number | null;
  feed_id: string;
  feed_title: string;
}

interface HighlightCursorPayload {
  createdAt: number;
  id: string;
}

export class HighlightError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'HighlightError';
    this.status = status;
  }
}

function mapHighlightRow(
  row: HighlightRow,
): ArticleHighlight & HighlightReviewSchedule {
  return {
    id: row.id,
    articleId: row.article_id,
    quoteText: row.quote_text,
    prefixText: row.prefix_text,
    suffixText: row.suffix_text,
    note: row.note,
    bodyOrigin: row.body_origin,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reviewCount: Number(row.review_count ?? 0),
    reviewIntervalDays: Math.max(1, Number(row.review_interval_days ?? 1)),
    lastReviewedAt: row.last_reviewed_at ?? null,
    nextReviewAt: row.next_review_at ?? null,
    reviewMuted: Boolean(row.review_muted),
  };
}

function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

function ensureArticleExists(articleId: string, db: Database.Database): void {
  const row = db
    .prepare('SELECT id FROM articles WHERE id = ?')
    .get(articleId) as { id: string } | undefined;
  if (!row) {
    throw new HighlightError('Article not found', 404);
  }
}

export function listArticleHighlights(
  articleId: string,
  db: Database.Database = getDb(),
): ArticleHighlight[] {
  const rows = db
    .prepare(
      `SELECT id, article_id, quote_text, prefix_text, suffix_text, note,
              body_origin, created_at, updated_at,
              review_count, review_interval_days, last_reviewed_at,
              next_review_at, review_muted
       FROM article_highlights
       WHERE article_id = ?
       ORDER BY created_at ASC, id ASC`,
    )
    .all(articleId) as HighlightRow[];

  return rows.map(mapHighlightRow);
}

export function listArticleHighlightsOrThrow(
  articleId: string,
  db: Database.Database = getDb(),
): ArticleHighlight[] {
  ensureArticleExists(articleId, db);
  return listArticleHighlights(articleId, db);
}

// Commit the local revision with the highlight. An outer transaction or a
// separate database can catch up on its own next ranking pass.
function writeHighlight(
  db: Database.Database,
  now: number,
  writeAndCheckDepth: () => boolean,
) {
  const changed = db
    .transaction(() => {
      if (!writeAndCheckDepth()) return false;
      advanceReadingProgressRevision(db, now);
      return true;
    })
    .immediate();
  if (changed && !db.inTransaction && isCurrentDb(db))
    scheduleReadingDepthRefresh();
}

export interface CreateArticleHighlightInput {
  quoteText: unknown;
  prefixText?: unknown;
  suffixText?: unknown;
  note?: unknown;
  bodyOrigin?: unknown;
}

export function createArticleHighlight(
  articleId: string,
  input: CreateArticleHighlightInput,
  db: Database.Database = getDb(),
): ArticleHighlight {
  if (typeof input.quoteText !== 'string') {
    throw new HighlightError('quoteText must be a non-empty string', 400);
  }
  const quoteText = normalizeLineEndings(input.quoteText).trim();
  if (!quoteText) {
    throw new HighlightError('quoteText must not be empty', 400);
  }
  if (quoteText.length > MAX_HIGHLIGHT_QUOTE_LENGTH) {
    throw new HighlightError(
      `quoteText must be at most ${MAX_HIGHLIGHT_QUOTE_LENGTH} characters`,
      400,
    );
  }

  let prefixText = '';
  if (input.prefixText !== undefined && input.prefixText !== null) {
    if (typeof input.prefixText !== 'string') {
      throw new HighlightError('prefixText must be a string', 400);
    }
    prefixText = normalizeLineEndings(input.prefixText).slice(
      -MAX_HIGHLIGHT_CONTEXT_LENGTH,
    );
  }

  let suffixText = '';
  if (input.suffixText !== undefined && input.suffixText !== null) {
    if (typeof input.suffixText !== 'string') {
      throw new HighlightError('suffixText must be a string', 400);
    }
    suffixText = normalizeLineEndings(input.suffixText).slice(
      0,
      MAX_HIGHLIGHT_CONTEXT_LENGTH,
    );
  }

  let note = '';
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== 'string') {
      throw new HighlightError('note must be a string', 400);
    }
    note = normalizeLineEndings(input.note).trim();
    if (note.length > MAX_HIGHLIGHT_NOTE_LENGTH) {
      throw new HighlightError(
        `note must be at most ${MAX_HIGHLIGHT_NOTE_LENGTH} characters`,
        400,
      );
    }
  }

  let bodyOrigin = '';
  if (input.bodyOrigin !== undefined && input.bodyOrigin !== null) {
    if (typeof input.bodyOrigin !== 'string') {
      throw new HighlightError('bodyOrigin must be a string', 400);
    }
    bodyOrigin = input.bodyOrigin.trim();
    if (bodyOrigin.length > MAX_HIGHLIGHT_BODY_ORIGIN_LENGTH) {
      throw new HighlightError(
        `bodyOrigin must be at most ${MAX_HIGHLIGHT_BODY_ORIGIN_LENGTH} characters`,
        400,
      );
    }
  }

  const id = crypto.randomUUID();
  const now = Date.now();
  const nextReviewAt = now + REVIEW_DAY_MS;
  writeHighlight(db, now, () => {
    ensureArticleExists(articleId, db);
    const refresh = highlightDepthChanged(db, articleId, now, now);
    db.prepare(
      `INSERT INTO article_highlights (
       id, article_id, quote_text, prefix_text, suffix_text, note,
       body_origin, created_at, updated_at,
       review_count, review_interval_days, last_reviewed_at,
       next_review_at, review_muted
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, NULL, ?, 0)`,
    ).run(
      id,
      articleId,
      quoteText,
      prefixText,
      suffixText,
      note,
      bodyOrigin,
      now,
      now,
      nextReviewAt,
    );
    return refresh;
  });

  return {
    id,
    articleId,
    quoteText,
    prefixText,
    suffixText,
    note,
    bodyOrigin,
    createdAt: now,
    updatedAt: now,
    reviewCount: 0,
    reviewIntervalDays: 1,
    lastReviewedAt: null,
    nextReviewAt,
    reviewMuted: false,
  };
}

export interface UpdateArticleHighlightInput {
  note: unknown;
}

export function updateArticleHighlight(
  articleId: string,
  highlightId: string,
  input: UpdateArticleHighlightInput,
  db: Database.Database = getDb(),
): ArticleHighlight {
  if (input.note === undefined) {
    throw new HighlightError('note is required', 400);
  }
  let note = '';
  if (input.note !== null) {
    if (typeof input.note !== 'string') {
      throw new HighlightError('note must be a string', 400);
    }
    note = normalizeLineEndings(input.note).trim();
    if (note.length > MAX_HIGHLIGHT_NOTE_LENGTH) {
      throw new HighlightError(
        `note must be at most ${MAX_HIGHLIGHT_NOTE_LENGTH} characters`,
        400,
      );
    }
  }

  const now = Date.now();
  const result = db
    .prepare(
      `UPDATE article_highlights
       SET note = ?, updated_at = ?
       WHERE id = ? AND article_id = ?`,
    )
    .run(note, now, highlightId, articleId);

  if (result.changes === 0) {
    throw new HighlightError('Highlight not found', 404);
  }

  const row = db
    .prepare(
      `SELECT id, article_id, quote_text, prefix_text, suffix_text, note,
              body_origin, created_at, updated_at,
              review_count, review_interval_days, last_reviewed_at,
              next_review_at, review_muted
       FROM article_highlights
       WHERE id = ? AND article_id = ?`,
    )
    .get(highlightId, articleId) as HighlightRow;

  return mapHighlightRow(row);
}

export function deleteArticleHighlight(
  articleId: string,
  highlightId: string,
  db: Database.Database = getDb(),
): { deleted: true; id: string } {
  const now = Date.now();
  writeHighlight(db, now, () => {
    const createdAt = db
      .prepare(
        'DELETE FROM article_highlights WHERE id = ? AND article_id = ? RETURNING created_at',
      )
      .pluck()
      .get(highlightId, articleId) as number | undefined;
    if (createdAt === undefined)
      throw new HighlightError('Highlight not found', 404);
    return highlightDepthChanged(db, articleId, createdAt, now);
  });

  return { deleted: true, id: highlightId };
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function encodeHighlightCursor(payload: HighlightCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeHighlightCursor(cursor: string): HighlightCursorPayload {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid cursor shape');
    }
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.createdAt !== 'number' ||
      !Number.isFinite(record.createdAt) ||
      typeof record.id !== 'string' ||
      record.id.trim().length === 0
    ) {
      throw new Error('Invalid cursor fields');
    }
    return {
      createdAt: record.createdAt,
      id: record.id,
    };
  } catch {
    throw new HighlightError('Invalid cursor', 400);
  }
}

export interface ListAllHighlightsOptions {
  q?: string;
  feedId?: string;
  tag?: string;
  limit?: number | null;
  cursor?: string;
}

export function listAllHighlights(
  options: ListAllHighlightsOptions = {},
  db: Database.Database = getDb(),
): HighlightListResult {
  const whereClauses: string[] = [];
  const filterParams: unknown[] = [];

  const keyword = (options.q ?? '').trim();
  if (keyword) {
    const likePattern = `%${escapeSqlLikePattern(keyword.toLowerCase())}%`;
    whereClauses.push(
      `(LOWER(h.quote_text) LIKE ? ESCAPE '\\' OR LOWER(h.note) LIKE ? ESCAPE '\\' OR LOWER(a.title) LIKE ? ESCAPE '\\')`,
    );
    filterParams.push(likePattern, likePattern, likePattern);
  }

  const feedId = (options.feedId ?? '').trim();
  if (feedId) {
    whereClauses.push('a.feed_id = ?');
    filterParams.push(feedId);
  }

  const normalizedTag = normalizeArticleTagKey(options.tag ?? '');
  if (normalizedTag) {
    whereClauses.push(
      'EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id AND at.normalized_tag = ?)',
    );
    filterParams.push(normalizedTag);
  }

  const baseWhereSql =
    whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const totalRow = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM article_highlights h
       JOIN articles a ON a.id = h.article_id
       JOIN feeds f ON f.id = a.feed_id
       ${baseWhereSql}`,
    )
    .get(...filterParams) as { count: number };
  const total = Number(totalRow?.count ?? 0);

  const pageClauses = [...whereClauses];
  const pageParams = [...filterParams];

  const rawCursor = (options.cursor ?? '').trim();
  if (rawCursor) {
    const decoded = decodeHighlightCursor(rawCursor);
    pageClauses.push('(h.created_at < ? OR (h.created_at = ? AND h.id < ?))');
    pageParams.push(decoded.createdAt, decoded.createdAt, decoded.id);
  }

  const pageWhereSql =
    pageClauses.length > 0 ? `WHERE ${pageClauses.join(' AND ')}` : '';

  const effectiveLimit =
    options.limit === null
      ? null
      : Math.max(
          1,
          Math.min(
            options.limit ?? DEFAULT_HIGHLIGHTS_PAGE_LIMIT,
            MAX_HIGHLIGHTS_PAGE_LIMIT,
          ),
        );

  const limitSql = effectiveLimit !== null ? 'LIMIT ?' : '';
  const queryParams =
    effectiveLimit !== null ? [...pageParams, effectiveLimit + 1] : pageParams;

  const rows = db
    .prepare(
      `SELECT h.id, h.article_id, h.quote_text, h.prefix_text, h.suffix_text,
              h.note, h.body_origin, h.created_at, h.updated_at,
              h.review_count, h.review_interval_days, h.last_reviewed_at,
              h.next_review_at, h.review_muted,
              a.title AS article_title, a.url AS article_url,
              a.published_at AS article_published_at,
              a.feed_id AS feed_id,
              COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS feed_title
       FROM article_highlights h
       JOIN articles a ON a.id = h.article_id
       JOIN feeds f ON f.id = a.feed_id
       ${pageWhereSql}
       ORDER BY h.created_at DESC, h.id DESC
       ${limitSql}`,
    )
    .all(...queryParams) as HighlightWithArticleRow[];

  const hasMore = effectiveLimit !== null && rows.length > effectiveLimit;
  const pageRows =
    effectiveLimit !== null ? rows.slice(0, effectiveLimit) : rows;

  const tagMap = getArticleTagsMap(
    pageRows.map((row) => row.article_id),
    db,
  );

  const highlights: HighlightWithArticle[] = pageRows.map((row) => ({
    ...mapHighlightRow(row),
    articleTitle: row.article_title,
    articleUrl: row.article_url,
    articlePublishedAt: row.article_published_at,
    feedId: row.feed_id,
    feedTitle: row.feed_title,
    articleTags: tagMap.get(row.article_id) ?? [],
  }));

  const last = highlights.at(-1);
  const nextCursor =
    hasMore && last
      ? encodeHighlightCursor({ createdAt: last.createdAt, id: last.id })
      : null;

  return {
    highlights,
    total,
    hasMore,
    nextCursor,
  };
}

export function listHighlightFilterOptions(db: Database.Database = getDb()): {
  feeds: HighlightFeedOption[];
  tags: UserTagSummary[];
} {
  const feedRows = db
    .prepare(
      `SELECT f.id AS id,
              COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS feed_title,
              COUNT(h.id) AS count
       FROM article_highlights h
       JOIN articles a ON a.id = h.article_id
       JOIN feeds f ON f.id = a.feed_id
       GROUP BY f.id
       ORDER BY LOWER(feed_title) ASC, f.id ASC`,
    )
    .all() as Array<{ id: string; feed_title: string; count: number }>;

  const tagRows = db
    .prepare(
      `SELECT at.normalized_tag AS normalizedTag,
              (
                SELECT at2.tag
                FROM article_tags at2
                WHERE at2.normalized_tag = at.normalized_tag
                ORDER BY at2.created_at DESC, at2.article_id ASC
                LIMIT 1
              ) AS tag,
              COUNT(DISTINCT h.id) AS count
       FROM article_highlights h
       JOIN article_tags at ON at.article_id = h.article_id
       GROUP BY at.normalized_tag
       ORDER BY count DESC, at.normalized_tag ASC`,
    )
    .all() as Array<{ tag: string; normalizedTag: string; count: number }>;

  return {
    feeds: feedRows.map((row) => ({
      id: row.id,
      title: row.feed_title,
      count: Number(row.count),
    })),
    tags: tagRows.map((row) => ({
      tag: row.tag,
      normalizedTag: row.normalizedTag,
      count: Number(row.count),
    })),
  };
}

export function isHighlightReviewAction(
  value: unknown,
): value is HighlightReviewAction {
  return (
    value === 'keep' ||
    value === 'sooner' ||
    value === 'mute' ||
    value === 'unmute'
  );
}

export function computeNextReviewSchedule(
  current: { reviewCount: number; reviewIntervalDays: number },
  action: HighlightReviewAction,
  now: number,
): HighlightReviewSchedule {
  const safeCount = Math.max(0, Math.floor(current.reviewCount));
  const safeInterval = Math.max(1, Math.floor(current.reviewIntervalDays));

  if (action === 'unmute') {
    // Undo for mute: back in the queue immediately, without counting as a review.
    return {
      reviewCount: safeCount,
      reviewIntervalDays: safeInterval,
      lastReviewedAt: null,
      nextReviewAt: now,
      reviewMuted: false,
    };
  }

  if (action === 'keep') {
    const nextIntervalDays = Math.min(
      MAX_REVIEW_INTERVAL_DAYS,
      safeInterval * 2,
    );
    return {
      reviewCount: safeCount + 1,
      reviewIntervalDays: nextIntervalDays,
      lastReviewedAt: now,
      nextReviewAt: now + nextIntervalDays * REVIEW_DAY_MS,
      reviewMuted: false,
    };
  }

  if (action === 'sooner') {
    return {
      reviewCount: safeCount + 1,
      reviewIntervalDays: 1,
      lastReviewedAt: now,
      nextReviewAt: now + REVIEW_DAY_MS,
      reviewMuted: false,
    };
  }

  return {
    reviewCount: safeCount,
    reviewIntervalDays: safeInterval,
    lastReviewedAt: now,
    nextReviewAt: null,
    reviewMuted: true,
  };
}

function getStartOfUtcDay(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export function getHighlightReviewSummary(
  db: Database.Database = getDb(),
  now: number = Date.now(),
  since: number = getStartOfUtcDay(now),
): { dueTotal: number; reviewedToday: number } {
  const dueRow = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM article_highlights h
       JOIN articles a ON a.id = h.article_id
       JOIN feeds f ON f.id = a.feed_id
       WHERE h.review_muted = 0
         AND h.next_review_at IS NOT NULL
         AND h.next_review_at <= ?`,
    )
    .get(now) as { count: number } | undefined;

  const reviewedRow = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM article_highlights h
       JOIN articles a ON a.id = h.article_id
       JOIN feeds f ON f.id = a.feed_id
       WHERE h.last_reviewed_at IS NOT NULL
         AND h.last_reviewed_at >= ?`,
    )
    .get(since) as { count: number } | undefined;

  return {
    dueTotal: Number(dueRow?.count ?? 0),
    reviewedToday: Number(reviewedRow?.count ?? 0),
  };
}

export interface ListDueHighlightsOptions {
  limit?: number;
  now?: number;
  /** Start of the reader's local day, for the "reviewed today" count. */
  since?: number;
}

export function listDueHighlights(
  options: ListDueHighlightsOptions = {},
  db: Database.Database = getDb(),
): HighlightReviewQueueResult {
  const now = options.now ?? Date.now();
  const effectiveLimit = Math.max(
    1,
    Math.min(
      options.limit ?? DEFAULT_DAILY_REVIEW_LIMIT,
      MAX_DAILY_REVIEW_LIMIT,
    ),
  );

  const summary = getHighlightReviewSummary(db, now, options.since);

  const rows = db
    .prepare(
      `SELECT h.id, h.article_id, h.quote_text, h.prefix_text, h.suffix_text,
              h.note, h.body_origin, h.created_at, h.updated_at,
              h.review_count, h.review_interval_days, h.last_reviewed_at,
              h.next_review_at, h.review_muted,
              a.title AS article_title, a.url AS article_url,
              a.published_at AS article_published_at,
              a.feed_id AS feed_id,
              COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS feed_title
       FROM article_highlights h
       JOIN articles a ON a.id = h.article_id
       JOIN feeds f ON f.id = a.feed_id
       WHERE h.review_muted = 0
         AND h.next_review_at IS NOT NULL
         AND h.next_review_at <= ?
       ORDER BY h.next_review_at ASC, h.created_at ASC, h.id ASC
       LIMIT ?`,
    )
    .all(now, effectiveLimit) as HighlightWithArticleRow[];

  const tagMap = getArticleTagsMap(
    rows.map((row) => row.article_id),
    db,
  );

  const highlights: HighlightReviewItem[] = rows.map((row) => ({
    ...mapHighlightRow(row),
    articleTitle: row.article_title,
    articleUrl: row.article_url,
    articlePublishedAt: row.article_published_at,
    feedId: row.feed_id,
    feedTitle: row.feed_title,
    articleTags: tagMap.get(row.article_id) ?? [],
  }));

  return {
    highlights,
    dueTotal: summary.dueTotal,
    reviewedToday: summary.reviewedToday,
  };
}

export function reviewHighlight(
  highlightId: string,
  action: unknown,
  db: Database.Database = getDb(),
  now: number = Date.now(),
): ArticleHighlight & HighlightReviewSchedule {
  if (!isHighlightReviewAction(action)) {
    throw new HighlightError(
      'action must be "keep", "sooner", "mute", or "unmute"',
      400,
    );
  }

  const existing = db
    .prepare(
      `SELECT id, article_id, quote_text, prefix_text, suffix_text, note,
              body_origin, created_at, updated_at,
              review_count, review_interval_days, last_reviewed_at,
              next_review_at, review_muted
       FROM article_highlights
       WHERE id = ?`,
    )
    .get(highlightId) as HighlightRow | undefined;

  if (!existing) {
    throw new HighlightError('Highlight not found', 404);
  }

  // Only act on a highlight in the expected state, so a retried or second-tab
  // submission cannot advance the schedule twice.
  const applicable =
    action === 'unmute'
      ? Boolean(existing.review_muted)
      : !existing.review_muted &&
        existing.next_review_at !== null &&
        existing.next_review_at <= now;
  if (!applicable) {
    throw new HighlightError(
      action === 'unmute'
        ? 'Highlight is not muted'
        : 'Highlight is not due for review',
      409,
    );
  }

  const nextSchedule = computeNextReviewSchedule(
    {
      reviewCount: Number(existing.review_count ?? 0),
      reviewIntervalDays: Math.max(
        1,
        Number(existing.review_interval_days ?? 1),
      ),
    },
    action,
    now,
  );

  db.prepare(
    `UPDATE article_highlights
     SET review_count = ?,
         review_interval_days = ?,
         last_reviewed_at = ?,
         next_review_at = ?,
         review_muted = ?
     WHERE id = ?`,
  ).run(
    nextSchedule.reviewCount,
    nextSchedule.reviewIntervalDays,
    nextSchedule.lastReviewedAt,
    nextSchedule.nextReviewAt,
    nextSchedule.reviewMuted ? 1 : 0,
    highlightId,
  );

  return {
    ...mapHighlightRow(existing),
    ...nextSchedule,
  };
}
