import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { extractRedirectTargetUrlFromError } from '#lib/redirect-banner.ts';
import { resolveFeedUnreadOnly } from '#lib/constants/article-sort.ts';
import { getDb } from '#lib/server/db/index.ts';
import { redactFeedSecrets } from '#lib/server/feed-auth.ts';
import { getFeedHealth } from '#lib/server/feed-management.ts';
import { hasConfiguredProxy } from '#lib/server/proxy.ts';
import { getFeedArticles } from '#lib/server/feed/articles.ts';
import { redactUrlCredentials } from '#lib/server/opml.ts';
import { parseArticleSort } from '#lib/server/ranking.ts';
import { getGlobalStreamDefaults } from '#lib/server/settings.ts';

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

export const load: PageServerLoad = async ({ locals, params, url }) => {
  if (!locals.sessionId) {
    throw error(401, 'Unauthorized');
  }

  const db = getDb();
  const streamDefaults = getGlobalStreamDefaults(db);
  const feedId = params.id;
  const page = parseInt(url.searchParams.get('page') || '1', 10);
  const showHiddenContent = url.searchParams.get('showHidden') === '1';
  const unreadOnly = resolveFeedUnreadOnly(
    url.searchParams.get('unread'),
    streamDefaults.defaultFeedFilter,
  );
  const sort = parseArticleSort(
    url.searchParams.get('sort'),
    streamDefaults.defaultArticleSort,
  );
  const snapshotAt = Date.now();

  // Verify feed exists and load saved bookmark count for delete/clear confirmations
  const rawFeed = db
    .prepare(
      `SELECT f.*,
              (SELECT COUNT(*) FROM articles a WHERE a.feed_id = f.id AND COALESCE(a.saved, 0) = 1) AS saved_count
       FROM feeds f WHERE f.id = ?`,
    )
    .get(feedId) as Record<string, unknown> | undefined;
  if (!rawFeed) {
    throw error(404, 'Feed not found');
  }
  const feed = redactFeedSecrets(rawFeed);

  const previewArticles = (
    db
      .prepare(
        `SELECT id, title, url, external_url, COALESCE(hidden, 0) AS hidden
         FROM articles
         WHERE feed_id = ?
         ORDER BY CASE
                    WHEN COALESCE(hidden, 0) = 0
                      AND COALESCE(rejected, 0) = 0
                      AND COALESCE(thumbs_down, 0) = 0
                      AND cleared_at IS NULL
                    THEN 0
                    ELSE 1
                  END ASC,
                  COALESCE(published_at, fetched_at) DESC,
                  fetched_at DESC,
                  id DESC
         LIMIT 25`,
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

  const redirectTargetUrl = extractRedirectTargetUrlFromError(
    typeof feed.last_error === 'string' ? feed.last_error : null,
  );
  let collidingFeed: CollidingFeedLink | null = null;
  if (redirectTargetUrl) {
    const matched = db
      .prepare(
        `SELECT id, title, url
         FROM feeds
         WHERE id != ? AND url = ?
         LIMIT 1`,
      )
      .get(feedId, redirectTargetUrl) as
      { id: string; title: string | null; url: string } | undefined;
    if (matched) {
      collidingFeed = {
        id: matched.id,
        title: matched.title || redactUrlCredentials(matched.url),
        url: redactUrlCredentials(matched.url),
      };
    }
  }

  const articlePage = getFeedArticles({
    feedId,
    page,
    showHiddenContent,
    unreadOnly,
    sort,
    snapshotAt,
  });

  return {
    feed,
    feedHealth: getFeedHealth(feedId, snapshotAt),
    articles: articlePage.articles,
    previewArticles,
    redirectTargetUrl,
    collidingFeed,
    page: articlePage.page,
    totalPages: articlePage.totalPages,
    hiddenContentLimit: articlePage.hiddenContentLimit,
    initialHasMore: articlePage.hasMore,
    nextCursor: articlePage.nextCursor,
    showHiddenContent,
    unreadOnly,
    sort,
    snapshotAt: articlePage.snapshotAt,
    snapshotRevision: articlePage.snapshotRevision,
    feedId,
    proxyAvailable: hasConfiguredProxy(),
  };
};
