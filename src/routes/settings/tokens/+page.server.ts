import type { PageServerLoad } from './$types';
import type { UserTagSummary } from '#lib/article-tags.ts';
import { listUserTags } from '#lib/server/article-tags.ts';
import { listReadTokens } from '#lib/server/auth/tokens.ts';
import { getDb } from '#lib/server/db/index.ts';
import { ensureDatabaseInitialized } from '#lib/server/db/migrate.ts';
import { listSavedSearches } from '#lib/server/saved-searches.ts';

export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.sessionId) {
    return {
      tokens: [],
      categories: [] as string[],
      savedSearches: [],
      tags: [] as UserTagSummary[],
    };
  }

  ensureDatabaseInitialized();
  const db = getDb();
  const categoryRows = db
    .prepare(
      `SELECT DISTINCT TRIM(category) AS category
       FROM feeds
       WHERE category IS NOT NULL AND TRIM(category) != ''
       ORDER BY lower(TRIM(category)) ASC`,
    )
    .all() as Array<{ category: string }>;

  const categories = categoryRows
    .map((row) => row.category)
    .filter((value) => Boolean(value));

  const savedSearches = listSavedSearches().map((item) => ({
    id: item.id,
    name: item.name,
    query: item.query,
    sort: item.sort,
  }));

  const tags = listUserTags(db);

  return {
    tokens: listReadTokens(db),
    categories,
    savedSearches,
    tags,
  };
};
