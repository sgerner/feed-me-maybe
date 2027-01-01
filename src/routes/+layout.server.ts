import { snoozedUnreadCountSql } from '#lib/server/snoozed-unread.ts';
import { getDb } from '#lib/server/db/index.ts';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import { deriveClientSessionId } from '#lib/server/auth/session.ts';
import { hasConfiguredProxy } from '#lib/server/proxy.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import {
  listSavedSearches,
  type SavedSearch,
} from '#lib/server/saved-searches.ts';
import {
  getGlobalKeywordSpotlights,
  getGlobalStreamDefaults,
} from '#lib/server/settings.ts';
import { getSpeechServerInfo } from '#lib/server/speech.ts';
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
      setupComplete: false,
      proxyAvailable: hasConfiguredProxy(),
      userId: 'admin',
    };
  }

  const db = getDb();
  const feeds = (
    db
      .prepare(
        `
      SELECT f.id, f.url, f.site_url, f.title, f.icon_url, f.category, f.enabled,
             f.default_sort,
             f.poll_suspended_reason, f.last_http_status, f.redirected_from_url,
             f.error_count, f.last_fetch_status, f.last_fetch_at, f.last_error,
             COALESCE(v.unread_count, 0) - ${snoozedUnreadCountSql('f.id', { unclearedOnly: true })} AS unread_count,
             COALESCE(s.saved_count, 0) AS saved_count,
             COALESCE(v.visible_count, 0) AS visible_count
      FROM feeds f
      LEFT JOIN (
        SELECT feed_id, COUNT(*) AS visible_count,
               SUM(cleared_at IS NULL AND read = 0) AS unread_count
        FROM articles INDEXED BY idx_articles_feed_visible_order
        WHERE hidden = 0 AND rejected = 0 AND thumbs_down = 0
          AND (cleared_at IS NULL OR saved = 1)
        GROUP BY feed_id
      ) v ON v.feed_id = f.id
      LEFT JOIN (
        SELECT feed_id, COUNT(*) AS saved_count
        FROM articles INDEXED BY idx_articles_saved_order
        WHERE saved = 1
        GROUP BY feed_id
      ) s ON s.feed_id = f.id
      WHERE ${excludeSavedPagesFeedSql('f', db)}
      ORDER BY COALESCE(NULLIF(TRIM(f.title), ''), f.url) COLLATE NOCASE ASC
    `,
      )
      .all(Date.now()) as Array<{
      id: string;
      url: string;
      site_url?: string | null;
      title: string;
      icon_url: string | null;
      category: string | null;
      enabled: number;
      default_sort?: 'ranked' | 'newest' | 'oldest' | null;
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
    }>
  ).map((row) => ({
    ...row,
    last_error:
      typeof row.last_error === 'string' && row.last_error
        ? redactSecrets(row.last_error)
        : row.last_error,
  }));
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
      WHERE ${excludeSavedPagesFeedSql(undefined, db)}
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
        AND ${excludeSavedPagesFeedSql(undefined, db)}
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
  const markReadOnScroll = db
    .prepare("SELECT value FROM app_settings WHERE key = 'mark_read_on_scroll'")
    .get() as { value: string } | undefined;
  const streamDefaults = getGlobalStreamDefaults(db);
  const keywordSpotlights = getGlobalKeywordSpotlights(db);
  const setupCompleteSetting = db
    .prepare("SELECT value FROM app_settings WHERE key = 'setup_complete'")
    .get() as { value: string } | undefined;
  const totalFeeds = Number(feedSummary?.total_feeds || 0);
  const setupComplete =
    setupCompleteSetting?.value === 'true' || totalFeeds > 0;

  return {
    feeds,
    totalFeeds,
    pausedFeeds: Number(feedSummary?.paused_feeds || 0),
    feedCategories: categoryRows.map((row) => row.category),
    pinnedSearches,
    savedSearches,
    sessionId: deriveClientSessionId(locals.sessionId),
    setupComplete,
    proxyAvailable: hasConfiguredProxy(),
    // This app currently has one local account by default; honour session-bound
    // user IDs on user switches while keeping the offline scope stable on expiry.
    userId: locals.userId || 'admin',
    speech: getSpeechServerInfo(),
    globalSettings: {
      articleOpenMode: openMode?.value || 'app',
      hideOnOpen: hideOnOpen?.value === 'true',
      markReadOnScroll: markReadOnScroll?.value === 'true',
      defaultArticleSort: streamDefaults.defaultArticleSort,
      defaultFeedFilter: streamDefaults.defaultFeedFilter,
      keywordSpotlights: keywordSpotlights.terms,
    },
  };
};
