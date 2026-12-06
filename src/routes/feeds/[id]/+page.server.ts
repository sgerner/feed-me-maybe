import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { sanitizeExternalHttpUrl } from '#lib/redirect-banner.ts';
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
import { parseArticleSort } from '#lib/server/ranking.ts';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  if (!locals.sessionId) {
    throw error(401, 'Unauthorized');
  }

  const db = getDb();
  const feedId = params.id;
  const page = parseInt(url.searchParams.get('page') || '1', 10);
  const showHiddenContent = url.searchParams.get('showHidden') === '1';
  const unreadOnly = url.searchParams.get('unread') === '1';
  const sort = parseArticleSort(url.searchParams.get('sort'));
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
  const secretState = inspectStoredFeedSecrets({
    auth_password:
      typeof rawFeed.auth_password === 'string' ? rawFeed.auth_password : null,
    cookie_header:
      typeof rawFeed.cookie_header === 'string' ? rawFeed.cookie_header : null,
  });
  const redactedFeed = redactFeedSecrets(rawFeed);
  const feedHealth = getFeedHealth(feedId, snapshotAt);
  const plainDescription = stripHtml(coerceText(rawFeed.description)).trim();
  const safeSiteUrl = sanitizeExternalHttpUrl(rawFeed.site_url);
  const safeLastError =
    typeof rawFeed.last_error === 'string' && rawFeed.last_error
      ? redactSecrets(rawFeed.last_error, [
          secretState.authPassword,
          secretState.cookieHeader,
        ])
      : rawFeed.last_error;
  const feed = {
    ...redactedFeed,
    site_url: safeSiteUrl ?? '',
    description: plainDescription,
    last_error: feedHealth?.lastError || safeLastError,
  };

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
    feedHealth,
    fetchLogs: getRecentFeedFetchLogs(feedId, 15),
    articles: articlePage.articles,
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
