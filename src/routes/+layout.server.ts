import { getDb } from '#lib/server/db/index.ts';
import {
  listSavedSearches,
  type SavedSearch,
} from '#lib/server/saved-searches.ts';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals, depends, url }) => {
  depends?.('app:reader-counts');
  if (!locals.sessionId) {
    return {
      feeds: [],
      pinnedSearches: [],
      savedSearches: [],
      totalFeeds: 0,
      pausedFeeds: 0,
      feedCategories: [],
      sessionId: undefined,
      userId: 'admin',
    };
  }

  const db = getDb();
  const feeds = db
    .prepare(
      `
      SELECT f.id, f.title, f.icon_url, f.category,
             COALESCE(f.enabled, 1) AS enabled,
             COUNT(CASE WHEN a.read = 0 AND a.hidden = 0 AND a.thumbs_down = 0 THEN 1 END) AS unread_count
      FROM feeds f
      LEFT JOIN articles a ON a.feed_id = f.id
      GROUP BY f.id
      ORDER BY f.title ASC
    `,
    )
    .all() as Array<{
    id: string;
    title: string;
    icon_url: string | null;
    category: string | null;
    enabled: number;
    unread_count: number;
  }>;
  const isSearchRoute =
    url?.pathname === '/search' ||
    Boolean(url?.pathname?.startsWith('/search/'));
  let pinnedSearches: SavedSearch[];
  let savedSearches: SavedSearch[];

  if (locals.savedSearches || isSearchRoute) {
    const fullSaved = (locals.savedSearches ??= listSavedSearches());
    pinnedSearches = locals.pinnedSearches ??= fullSaved.filter(
      (search) => search.pinned,
    );
    savedSearches = fullSaved;
  } else {
    const shellSaved = listSavedSearches({
      includeTotal: false,
      includeReadOnlyTotal: true,
    });
    pinnedSearches = locals.pinnedSearches ??= shellSaved.filter(
      (search) => search.pinned,
    );
    savedSearches = shellSaved;
  }

  const feedSummary = db
    .prepare(
      `
      SELECT
        COUNT(*) AS total_feeds,
        SUM(CASE WHEN COALESCE(enabled, 1) = 0 THEN 1 ELSE 0 END) AS paused_feeds
      FROM feeds
    `,
    )
    .get() as
    { total_feeds: number | null; paused_feeds: number | null } | undefined;

  const categoryRows = db
    .prepare(
      `
      SELECT DISTINCT normalize_category(category) AS category
      FROM feeds
      WHERE category IS NOT NULL AND normalize_category(category) != ''
      ORDER BY category COLLATE NOCASE ASC
    `,
    )
    .all() as Array<{ category: string }>;

  const openMode = db
    .prepare("SELECT value FROM app_settings WHERE key = 'article_open_mode'")
    .get() as { value: string } | undefined;
  const hideOnOpen = db
    .prepare("SELECT value FROM app_settings WHERE key = 'hide_on_open'")
    .get() as { value: string } | undefined;

  return {
    feeds,
    totalFeeds: Number(feedSummary?.total_feeds || 0),
    pausedFeeds: Number(feedSummary?.paused_feeds || 0),
    feedCategories: categoryRows.map((row) => row.category),
    pinnedSearches,
    savedSearches,
    sessionId: locals.sessionId,
    // This app currently has one local account by default; honour session-bound
    // user IDs on user switches while keeping the offline scope stable on expiry.
    userId: locals.userId || 'admin',
    globalSettings: {
      articleOpenMode: openMode?.value || 'app',
      hideOnOpen: hideOnOpen?.value === 'true',
    },
  };
};
