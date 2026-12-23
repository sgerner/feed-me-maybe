import type Database from 'better-sqlite3';
import {
  MAX_ARTICLE_TAGS_PER_ARTICLE,
  normalizeArticleTagList,
  validateArticleTag,
  type UserTagSummary,
} from '#lib/article-tags.ts';
import { getDb } from '#lib/server/db/index.ts';

export class ArticleNotFoundError extends Error {
  constructor(message = 'Article not found') {
    super(message);
    this.name = 'ArticleNotFoundError';
  }
}

export class ArticleTagValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArticleTagValidationError';
  }
}

function assertArticleExists(db: Database.Database, articleId: string): void {
  const existing = db
    .prepare('SELECT 1 FROM articles WHERE id = ?')
    .get(articleId);
  if (!existing) {
    throw new ArticleNotFoundError();
  }
}

interface ArticleTagRow {
  article_id?: string;
  tag: string;
  created_at: number;
  normalized_tag: string;
}

function compareArticleTagRows(a: ArticleTagRow, b: ArticleTagRow): number {
  if (a.created_at !== b.created_at) {
    return a.created_at - b.created_at;
  }
  if (a.normalized_tag < b.normalized_tag) return -1;
  if (a.normalized_tag > b.normalized_tag) return 1;
  return 0;
}

export function getArticleTags(
  articleId: string,
  db: Database.Database = getDb(),
): string[] {
  const rows = db
    .prepare(
      `SELECT tag, created_at, normalized_tag
       FROM article_tags
       WHERE article_id = ?`,
    )
    .all(articleId) as ArticleTagRow[];
  rows.sort(compareArticleTagRows);
  return rows.map((row) => row.tag);
}

export function getArticleTagsMap(
  articleIds: readonly string[],
  db: Database.Database = getDb(),
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const uniqueIds = Array.from(new Set(articleIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return map;
  }

  const placeholders = uniqueIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT article_id, tag, created_at, normalized_tag
       FROM article_tags
       WHERE article_id IN (${placeholders})`,
    )
    .all(...uniqueIds) as Array<ArticleTagRow & { article_id: string }>;

  const grouped = new Map<
    string,
    Array<ArticleTagRow & { article_id: string }>
  >();
  for (const row of rows) {
    const existing = grouped.get(row.article_id);
    if (existing) {
      existing.push(row);
    } else {
      grouped.set(row.article_id, [row]);
    }
  }

  for (const [articleId, entries] of grouped) {
    entries.sort(compareArticleTagRows);
    map.set(
      articleId,
      entries.map((entry) => entry.tag),
    );
  }

  return map;
}

export function attachUserTagsToArticles<
  T extends { id: string; user_tags?: string[] },
>(articles: T[], db: Database.Database = getDb()): T[] {
  if (articles.length === 0) return articles;
  const tagMap = getArticleTagsMap(
    articles.map((article) => String(article.id)),
    db,
  );
  return articles.map((article) => ({
    ...article,
    user_tags: tagMap.get(String(article.id)) ?? [],
  }));
}

export function listUserTags(
  db: Database.Database = getDb(),
  options: { savedOnly?: boolean } = {},
): UserTagSummary[] {
  const savedJoin = options.savedOnly
    ? 'JOIN articles a ON a.id = at.article_id WHERE a.saved = 1'
    : '';

  const rows = db
    .prepare(
      `SELECT
         at.normalized_tag AS normalizedTag,
         (
           SELECT at2.tag
           FROM article_tags at2
           WHERE at2.normalized_tag = at.normalized_tag
           ORDER BY at2.created_at DESC, at2.article_id ASC
           LIMIT 1
         ) AS tag,
         COUNT(*) AS count
       FROM article_tags at
       ${savedJoin}
       GROUP BY at.normalized_tag
       ORDER BY count DESC, at.normalized_tag ASC`,
    )
    .all() as Array<{
    tag: string;
    normalizedTag: string;
    count: number;
  }>;

  return rows.map((row) => ({
    tag: row.tag,
    normalizedTag: row.normalizedTag,
    count: Number(row.count),
  }));
}

export function replaceArticleTags(
  articleId: string,
  rawTags: unknown,
  db: Database.Database = getDb(),
  now: number = Date.now(),
): string[] {
  assertArticleExists(db, articleId);
  const validated = normalizeArticleTagList(rawTags);
  if (!validated.ok) {
    throw new ArticleTagValidationError(validated.error);
  }

  const run = db.transaction(() => {
    db.prepare('DELETE FROM article_tags WHERE article_id = ?').run(articleId);
    const insert = db.prepare(
      `INSERT INTO article_tags (article_id, tag, normalized_tag, created_at)
       VALUES (?, ?, ?, ?)`,
    );
    validated.value.forEach((entry, index) => {
      insert.run(articleId, entry.tag, entry.normalizedTag, now + index);
    });
  });
  run();

  return getArticleTags(articleId, db);
}

export function addArticleTag(
  articleId: string,
  rawTag: unknown,
  db: Database.Database = getDb(),
  now: number = Date.now(),
): string[] {
  assertArticleExists(db, articleId);
  const validated = validateArticleTag(rawTag);
  if (!validated.ok) {
    throw new ArticleTagValidationError(validated.error);
  }

  const run = db.transaction(() => {
    const existing = db
      .prepare(
        `SELECT 1 FROM article_tags WHERE article_id = ? AND normalized_tag = ?`,
      )
      .get(articleId, validated.value.normalizedTag);

    if (existing) {
      db.prepare(
        `UPDATE article_tags
         SET tag = ?
         WHERE article_id = ? AND normalized_tag = ?`,
      ).run(validated.value.tag, articleId, validated.value.normalizedTag);
      return;
    }

    const countRow = db
      .prepare(
        'SELECT COUNT(*) AS count FROM article_tags WHERE article_id = ?',
      )
      .get(articleId) as { count: number };
    if (countRow.count >= MAX_ARTICLE_TAGS_PER_ARTICLE) {
      throw new ArticleTagValidationError(
        `An article can have at most ${MAX_ARTICLE_TAGS_PER_ARTICLE} tags`,
      );
    }

    db.prepare(
      `INSERT INTO article_tags (article_id, tag, normalized_tag, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run(articleId, validated.value.tag, validated.value.normalizedTag, now);
  });
  run();

  return getArticleTags(articleId, db);
}

export function removeArticleTag(
  articleId: string,
  rawTag: unknown,
  db: Database.Database = getDb(),
): string[] {
  assertArticleExists(db, articleId);
  const validated = validateArticleTag(rawTag);
  if (!validated.ok) {
    throw new ArticleTagValidationError(validated.error);
  }

  db.prepare(
    'DELETE FROM article_tags WHERE article_id = ? AND normalized_tag = ?',
  ).run(articleId, validated.value.normalizedTag);

  return getArticleTags(articleId, db);
}
