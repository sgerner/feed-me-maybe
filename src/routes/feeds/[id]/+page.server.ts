import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import {
  extractPendingRedirectTargetUrl,
  sanitizeExternalHttpUrl,
} from '#lib/redirect-banner.ts';
import {
  isArticleSort,
  resolveFeedUnreadOnly,
} from '#lib/constants/article-sort.ts';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  inspectStoredFeedSecrets,
  redactFeedSecrets,
} from '#lib/server/feed-auth.ts';
import {
  getFeedHealth,
  getRecentFeedFetchLogs,
} from '#lib/server/feed-management.ts';
import { coerceText, stripHtml } from '#lib/server/normalization.ts';
import { hasConfiguredProxy } from '#lib/server/proxy.ts';
import { getFeedArticles } from '#lib/server/feed/articles.ts';
import { getFilterRuleStats } from '#lib/server/feed/filter-rules.ts';
import { redactUrlCredentials } from '#lib/server/opml.ts';
import { getOpmlSubscriptionByUrl } from '#lib/server/opml-subscriptions.ts';
import { parseArticleSort } from '#lib/server/ranking.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import {
  getGlobalAutoMarkReadDays,
  getGlobalStreamDefaults,
} from '#lib/server/settings.ts';

type PreviewSampleArticle = {
  id: string;
  title: string;
  url: string;
  external_url: string | null;
  hidden: number;
};

type CollidingFeedLink = {
  id: string;
  title: string;
  url: string;
};

type MergeTargetFeedOption = {
  id: string;
  title: string;
  url: string;
  category: string | null;
};

export const load: PageServerLoad = async ({ locals, params, url }) => {
  if (!locals.sessionId) {
    throw error(401, 'Unauthorized');
  }

  const db = getDb();
  const streamDefaults = getGlobalStreamDefaults(db);
  const globalAutoMarkReadDays = getGlobalAutoMarkReadDays(db);
  const feedId = params.id;
  const page = parseInt(url.searchParams.get('page') || '1', 10);
  const showHiddenContent = url.searchParams.get('showHidden') === '1';
  const unreadOnly = resolveFeedUnreadOnly(
    url.searchParams.get('unread'),
    streamDefaults.defaultFeedFilter,
  );
  const snapshotAt = Date.now();

  // Verify feed exists and load article/saved counts for delete/clear/merge confirmations
  const rawFeed = db
    .prepare(
      `SELECT f.*,
              (SELECT COUNT(*) FROM articles WHERE feed_id = f.id) AS article_count,
              (SELECT COUNT(*) FROM articles INDEXED BY idx_articles_saved_order
               WHERE saved = 1 AND feed_id = f.id) AS saved_count
       FROM feeds f
       WHERE f.id = ?
         AND ${excludeSavedPagesFeedSql('f', db)}`,
    )
    .get(feedId) as Record<string, unknown> | undefined;
  if (!rawFeed) {
    throw error(404, 'Feed not found');
  }
  const feedDefaultSort = isArticleSort(rawFeed.default_sort)
    ? rawFeed.default_sort
    : streamDefaults.defaultArticleSort;
  const sort = parseArticleSort(url.searchParams.get('sort'), feedDefaultSort);
  const secretState = inspectStoredFeedSecrets({
    auth_password:
      typeof rawFeed.auth_password === 'string' ? rawFeed.auth_password : null,
    cookie_header:
      typeof rawFeed.cookie_header === 'string' ? rawFeed.cookie_header : null,
    custom_headers:
      typeof rawFeed.custom_headers === 'string'
        ? rawFeed.custom_headers
        : null,
  });
  const redactedFeed = redactFeedSecrets(rawFeed);
  const feedHealth = getFeedHealth(feedId, snapshotAt);
  const plainDescription = stripHtml(coerceText(rawFeed.description)).trim();
  const safeSiteUrl = sanitizeExternalHttpUrl(rawFeed.site_url);
  const safeBlogrollUrl = sanitizeExternalHttpUrl(rawFeed.blogroll_url);
  const safeNextPageUrl = sanitizeExternalHttpUrl(rawFeed.next_page_url);
  const blogrollSubscription = safeBlogrollUrl
    ? getOpmlSubscriptionByUrl(safeBlogrollUrl)
    : null;
  const safeLastError =
    typeof rawFeed.last_error === 'string' && rawFeed.last_error
      ? redactSecrets(rawFeed.last_error, [
          secretState.authPassword,
          secretState.cookieHeader,
          ...Object.values(secretState.customHeaders),
        ])
      : rawFeed.last_error;
  const feed = {
    ...redactedFeed,
    site_url: safeSiteUrl ?? '',
    blogroll_url: safeBlogrollUrl ?? null,
    next_page_url: safeNextPageUrl ?? null,
    description: plainDescription,
    last_error: feedHealth?.lastError || safeLastError,
  };

  const previewOrder = `
    CASE
      WHEN hidden = 0 AND rejected = 0 AND thumbs_down = 0 AND cleared_at IS NULL
      THEN 0
      ELSE 1
    END ASC,
    COALESCE(published_at, fetched_at) DESC,
    fetched_at DESC,
    id DESC`;
  const previewArticles = (
    db
      .prepare(
        // Pick the 25 ids from a covering index before reading any wide article row.
        `SELECT id, title, url, external_url, hidden
         FROM articles
         WHERE id IN (
           SELECT id FROM articles
           WHERE feed_id = ?
           ORDER BY ${previewOrder}
           LIMIT 25
         )
         ORDER BY ${previewOrder}`,
      )
      .all(feedId) as PreviewSampleArticle[]
  ).map((row) => ({
    id: row.id,
    title: row.title,
    url: redactUrlCredentials(row.url),
    external_url: row.external_url
      ? redactUrlCredentials(row.external_url)
      : null,
    hidden: Number(row.hidden || 0),
  }));

  const redirectTargetUrl = extractPendingRedirectTargetUrl(
    typeof rawFeed.source_metadata === 'string'
      ? rawFeed.source_metadata
      : null,
    typeof feed.last_error === 'string' ? feed.last_error : null,
  );
  let collidingFeed: CollidingFeedLink | null = null;
  if (redirectTargetUrl) {
    const matched = db
      .prepare(
        `SELECT id, title, url
         FROM feeds
         WHERE id != ? AND (url = ? OR redirected_from_url = ?)
         ORDER BY CASE WHEN url = ? THEN 0 ELSE 1 END ASC, id ASC
         LIMIT 1`,
      )
      .get(feedId, redirectTargetUrl, redirectTargetUrl, redirectTargetUrl) as
      { id: string; title: string | null; url: string } | undefined;
    if (matched) {
      collidingFeed = {
        id: matched.id,
        title: matched.title || redactUrlCredentials(matched.url),
        url: redactUrlCredentials(matched.url),
      };
    }
  }

  const mergeTargetFeeds: MergeTargetFeedOption[] = (
    db
      .prepare(
        `SELECT id, title, url, category
         FROM feeds
         WHERE id != ?
           AND ${excludeSavedPagesFeedSql(undefined, db)}
         ORDER BY LOWER(COALESCE(NULLIF(TRIM(title), ''), url)) ASC, id ASC`,
      )
      .all(feedId) as Array<{
      id: string;
      title: string | null;
      url: string;
      category: string | null;
    }>
  ).map((row) => ({
    id: row.id,
    title: row.title?.trim() || redactUrlCredentials(row.url),
    url: redactUrlCredentials(row.url),
    category: row.category || null,
  }));

  const articlePage = getFeedArticles({
    feedId,
    page,
    showHiddenContent,
    unreadOnly,
    sort,
    snapshotAt,
  });
  const feedFilterRuleStats = getFilterRuleStats(
    db,
    { scope: 'feed', feedId },
    snapshotAt,
  );

  return {
    feed,
    feedFilterRuleStats,
    blogrollSubscription,
    feedHealth,
    fetchLogs: getRecentFeedFetchLogs(feedId, 15),
    articles: articlePage.articles,
    previewArticles,
    redirectTargetUrl,
    collidingFeed,
    mergeTargetFeeds,
    page: articlePage.page,
    totalPages: articlePage.totalPages,
    ...(showHiddenContent ? { totalArticles: articlePage.totalArticles } : {}),
    hiddenContentLimit: articlePage.hiddenContentLimit,
    initialHasMore: articlePage.hasMore,
    nextCursor: articlePage.nextCursor,
    showHiddenContent,
    unreadOnly,
    sort,
    snapshotAt: articlePage.snapshotAt,
    snapshotRevision: articlePage.snapshotRevision,
    feedId,
    globalAutoMarkReadDays,
    proxyAvailable: hasConfiguredProxy(),
  };
};
