import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import {
  MAX_HIGHLIGHT_BODY_ORIGIN_LENGTH,
  MAX_HIGHLIGHT_CONTEXT_LENGTH,
  MAX_HIGHLIGHT_NOTE_LENGTH,
  MAX_HIGHLIGHT_QUOTE_LENGTH,
  type ArticleHighlight,
} from '#lib/utils/article-highlights.ts';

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
}

export class HighlightError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'HighlightError';
    this.status = status;
  }
}

function mapHighlightRow(row: HighlightRow): ArticleHighlight {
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
              body_origin, created_at, updated_at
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

  ensureArticleExists(articleId, db);

  const id = crypto.randomUUID();
  const now = Date.now();
  db.prepare(
    `INSERT INTO article_highlights (
       id, article_id, quote_text, prefix_text, suffix_text, note,
       body_origin, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
  );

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
              body_origin, created_at, updated_at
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
  const result = db
    .prepare('DELETE FROM article_highlights WHERE id = ? AND article_id = ?')
    .run(highlightId, articleId);

  if (result.changes === 0) {
    throw new HighlightError('Highlight not found', 404);
  }

  return { deleted: true, id: highlightId };
}
