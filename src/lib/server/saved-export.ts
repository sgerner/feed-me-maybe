import type Database from 'better-sqlite3';
import { getArticleTagsMap } from '#lib/server/article-tags.ts';
import { getDb } from '#lib/server/db/index.ts';
import { savedOrderByClause } from '#lib/server/ranking.ts';
import { resolveArticlePrimaryExternalUrl } from '#lib/utils/article-links.ts';
import type {
  SavedExportArticle,
  SavedExportHighlight,
} from '#lib/utils/saved-export.ts';

const BATCH_CHUNK_SIZE = 500;

interface SavedExportRow {
  id: string;
  title: string | null;
  url: string;
  external_url: string | null;
  author: string | null;
  published_at: number | null;
  saved_at: number | null;
  updated_at: number | null;
  fetched_at: number | null;
  read: number | boolean;
  note: string | null;
  feed_title: string | null;
}

interface SavedHighlightRow {
  id: string;
  article_id: string;
  quote_text: string;
  note: string;
  created_at: number | null;
}

function toIsoTimestamp(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function getBatchedArticleTagsMap(
  articleIds: readonly string[],
  db: Database.Database,
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (let i = 0; i < articleIds.length; i += BATCH_CHUNK_SIZE) {
    const chunk = articleIds.slice(i, i + BATCH_CHUNK_SIZE);
    const chunkMap = getArticleTagsMap(chunk, db);
    for (const [articleId, tags] of chunkMap) {
      result.set(articleId, tags);
    }
  }
  return result;
}

function getBatchedHighlightsMap(
  articleIds: readonly string[],
  db: Database.Database,
): Map<string, SavedExportHighlight[]> {
  const result = new Map<string, SavedExportHighlight[]>();
  if (articleIds.length === 0) return result;

  for (let i = 0; i < articleIds.length; i += BATCH_CHUNK_SIZE) {
    const chunk = articleIds.slice(i, i + BATCH_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT id, article_id, quote_text, note, created_at
         FROM article_highlights
         WHERE article_id IN (${placeholders})
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...chunk) as SavedHighlightRow[];

    for (const row of rows) {
      const entry: SavedExportHighlight = {
        id: String(row.id),
        quoteText: row.quote_text ?? '',
        note: row.note ?? '',
        createdAt: toIsoTimestamp(row.created_at),
      };
      const existing = result.get(row.article_id);
      if (existing) {
        existing.push(entry);
      } else {
        result.set(row.article_id, [entry]);
      }
    }
  }

  return result;
}

/**
 * Loads all saved articles without a row cap, ordered by saved recency, and
 * batch-attaches personal tags and highlights.
 */
export function listSavedArticlesForExport(
  db: Database.Database = getDb(),
): SavedExportArticle[] {
  const rows = db
    .prepare(
      `SELECT a.id, a.title, a.url, a.external_url, a.author,
              a.published_at, a.saved_at, a.updated_at, a.fetched_at,
              a.read, a.note, f.title AS feed_title
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.saved = 1
       ORDER BY ${savedOrderByClause('a')}`,
    )
    .all() as SavedExportRow[];

  if (rows.length === 0) {
    return [];
  }

  const articleIds = rows.map((row) => String(row.id));
  const tagsMap = getBatchedArticleTagsMap(articleIds, db);
  const highlightsMap = getBatchedHighlightsMap(articleIds, db);

  return rows.map((row) => {
    const id = String(row.id);
    const canonicalUrl = resolveArticlePrimaryExternalUrl({
      url: row.url,
      external_url: row.external_url,
    });
    const savedTimestamp = row.saved_at ?? row.updated_at ?? row.fetched_at;
    return {
      id,
      title: (row.title ?? '').trim() || 'Untitled',
      url: canonicalUrl,
      feedTitle: (row.feed_title ?? '').trim(),
      author: (row.author ?? '').trim(),
      publishedAt: toIsoTimestamp(row.published_at),
      savedAt: toIsoTimestamp(savedTimestamp),
      read: Boolean(row.read),
      tags: tagsMap.get(id) ?? [],
      note: row.note ?? '',
      highlights: highlightsMap.get(id) ?? [],
    };
  });
}
