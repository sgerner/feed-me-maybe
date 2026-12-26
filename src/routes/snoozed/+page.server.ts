import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { readingTimeSelectExpression } from '#lib/server/reading-time.ts';

export type SnoozedArticleRow = {
  id: string;
  feed_id: string;
  url: string;
  title: string;
  author: string | null;
  summary: string | null;
  published_at: number | null;
  fetched_at: number;
  read: number;
  saved: number;
  hidden: number;
  snoozed_until: number;
  reading_time_minutes: number | null;
  feed_title: string | null;
  feed_category: string | null;
  feed_url: string | null;
};

export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');

  const db = getDb();
  const snapshotAt = Date.now();
  const readingTimeExpr = readingTimeSelectExpression(db, 'a');

  const articles = db
    .prepare(
      `
      SELECT a.id, a.feed_id, a.url, a.title, a.author, a.summary,
             a.published_at, a.fetched_at, a.read, a.saved, a.hidden,
             a.snoozed_until, ${readingTimeExpr},
             f.title AS feed_title, f.category AS feed_category, f.url AS feed_url
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE a.snoozed_until IS NOT NULL AND a.snoozed_until > ?
      ORDER BY a.snoozed_until ASC, COALESCE(a.published_at, a.fetched_at) DESC, a.id ASC
    `,
    )
    .all(snapshotAt) as SnoozedArticleRow[];

  return {
    articles,
    total: articles.length,
    snapshotAt,
  };
};
