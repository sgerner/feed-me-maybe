import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import type { ArticleBodyOrigin } from '#lib/server/feed/body-origin.ts';
import { stripHtml } from '#lib/server/normalization.ts';

export const WORDS_PER_MINUTE = 225;
export const CJK_CHARS_PER_MINUTE = 500;
export const MIN_EFFECTIVE_WORD_COUNT = 80;

const CJK_CHAR_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

const readingTimeColumnCache = new WeakMap<
  Database.Database,
  { schemaVersion: number; supported: boolean }
>();

export function hasArticleReadingTimeColumn(db = getDb()): boolean {
  const schemaVersion = Number(
    db.pragma('schema_version', { simple: true }) ?? 0,
  );
  const cached = readingTimeColumnCache.get(db);
  if (cached && cached.schemaVersion === schemaVersion) {
    return cached.supported;
  }
  const columns = db.pragma('table_info(articles)') as Array<{ name?: string }>;
  const supported = columns.some((col) => col.name === 'reading_time_minutes');
  readingTimeColumnCache.set(db, { schemaVersion, supported });
  return supported;
}

export function readingTimeSelectExpression(db = getDb(), alias = 'a'): string {
  return hasArticleReadingTimeColumn(db)
    ? `${alias}.reading_time_minutes`
    : 'NULL AS reading_time_minutes';
}

export function normalizeReadingTimeMinutes(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

/**
 * Estimate reading time in whole minutes for an article body.
 *
 * Returns `null` for incomplete items (`body_origin` of `'empty'` or `'summary'`),
 * non-full/non-crawled origins, empty content, or short bodies under 80 effective words.
 */
export function estimateReadingTimeMinutes(
  content: string | null | undefined,
  bodyOrigin?: ArticleBodyOrigin | string | null,
): number | null {
  if (
    bodyOrigin === 'empty' ||
    bodyOrigin === 'summary' ||
    (bodyOrigin !== undefined &&
      bodyOrigin !== 'full' &&
      bodyOrigin !== 'crawled')
  ) {
    return null;
  }
  if (typeof content !== 'string' || !content.trim()) {
    return null;
  }

  const plainText = stripHtml(content);
  if (!plainText) {
    return null;
  }

  let cjkCount = 0;
  const withoutCjk = plainText.replace(CJK_CHAR_RE, () => {
    cjkCount += 1;
    return ' ';
  });
  const trimmedNonCjk = withoutCjk.trim();
  const wordCount = trimmedNonCjk ? trimmedNonCjk.split(/\s+/).length : 0;

  const effectiveWordCount =
    wordCount + (cjkCount * WORDS_PER_MINUTE) / CJK_CHARS_PER_MINUTE;
  if (effectiveWordCount < MIN_EFFECTIVE_WORD_COUNT) {
    return null;
  }

  const minutes =
    wordCount / WORDS_PER_MINUTE + cjkCount / CJK_CHARS_PER_MINUTE;
  return Math.max(1, Math.ceil(minutes));
}
