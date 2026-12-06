import { getDb } from '#lib/server/db/index.ts';
import {
  listPinnedSavedSearches,
  listSavedSearches,
  type SavedSearch,
} from '#lib/server/saved-searches.ts';
import { getGlobalStreamDefaults } from '#lib/server/settings.ts';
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
      SELECT f.id, f.url, f.title, f.icon_url, f.category, f.enabled,
             f.poll_suspended_reason, f.last_http_status, f.redirected_from_url,
             f.error_count, f.last_fetch_status, f.last_fetch_at, f.last_error,
             COALESCE(SUM(CASE WHEN a.cleared_at IS NULL AND a.read = 0 AND a.hidden = 0 AND COALESCE(a.rejected, 0) = 0 AND a.thumbs_down = 0 THEN 1 ELSE 0 END), 0) AS unread_count,
             COALESCE(SUM(CASE WHEN a.saved = 1 THEN 1 ELSE 0 END), 0) AS saved_count,
             COALESCE(SUM(CASE WHEN (a.cleared_at IS NULL OR a.saved = 1) AND a.hidden = 0 AND COALESCE(a.rejected, 0) = 0 AND a.thumbs_down = 0 THEN 1 ELSE 0 END), 0) AS visible_count
      FROM feeds f
      LEFT JOIN articles a ON a.feed_id = f.id AND (a.cleared_at IS NULL OR a.saved = 1)
      GROUP BY f.id
      ORDER BY COALESCE(NULLIF(TRIM(f.title), ''), f.url) COLLATE NOCASE ASC
    `,
    )
    .all() as Array<{
    id: string;
    url: string;
    title: string;
    icon_url: string | null;
    category: string | null;
    enabled: number;
    poll_suspended_reason: string | null;
    last_http_status: number | null;
    redirected_from_url: string | null;
    error_count: number;
    last_fetch_status: string | null;
    last_fetch_at: number | null;
    last_error: string | null;
    unread_count: number;
    saved_count: number;
    visible_count: number;
  }>;
  const isSearchRoute =
    url?.pathname === '/search' ||
    Boolean(url?.pathname?.startsWith('/search/'));
  let pinnedSearches: SavedSearch[];
  let savedSearches: Array<{
    id: string;
    name: string;
    query: string;
    description?: string | null;
    sort: 'relevance' | 'recent';
    pinned: boolean;
    unreadCount?: number;
    totalCount?: number;
    createdAt?: number;
    updatedAt?: number;
  }>;

  if (locals.savedSearches || isSearchRoute) {
    const fullSaved = (locals.savedSearches ??= listSavedSearches());
    pinnedSearches = locals.pinnedSearches ??= fullSaved.filter(
      (search) => search.pinned,
    );
    savedSearches = fullSaved;
  } else {
    pinnedSearches = locals.pinnedSearches ??= listPinnedSavedSearches();
    const pinnedById = new Map(pinnedSearches.map((item) => [item.id, item]));
    const savedSearchRows = db
      .prepare(
        `
        SELECT id, name, query, description, sort, pinned, created_at, updated_at
        FROM saved_searches
        ORDER BY pinned DESC, lower(name) ASC, updated_at DESC
      `,
      )
      .all() as Array<{
      id: string;
      name: string;
      query: string;
      description: string | null;
      sort: string | null;
      pinned: number;
      created_at: number;
      updated_at: number;
    }>;
    savedSearches = savedSearchRows.map((row) => {
      const pinnedItem = pinnedById.get(row.id);
      return {
        id: row.id,
        name: row.name,
        query: row.query,
        description: row.description,
        sort: (row.sort === 'recent' ? 'recent' : 'relevance') as
          'relevance' | 'recent',
        pinned: Boolean(row.pinned),
        unreadCount: pinnedItem?.unreadCount,
        totalCount: pinnedItem?.totalCount,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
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
  const streamDefaults = getGlobalStreamDefaults(db);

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
      defaultArticleSort: streamDefaults.defaultArticleSort,
      defaultFeedFilter: streamDefaults.defaultFeedFilter,
    },
  };
};
