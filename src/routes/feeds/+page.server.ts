import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { getAllFeedHealth } from '#lib/server/feed-management.ts';

export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');

  const db = getDb();
  const feeds = db
    .prepare(
      `
      SELECT f.id, f.url, f.title, f.category, f.icon_url,
             f.enabled, f.auth_username, f.user_agent,
             CASE WHEN f.auth_password IS NOT NULL AND f.auth_password != '' THEN 1 ELSE 0 END AS has_auth_password,
             CASE WHEN f.cookie_header IS NOT NULL AND f.cookie_header != '' THEN 1 ELSE 0 END AS has_cookie_header,
             f.error_count, f.poll_suspended_reason, f.last_http_status, f.redirected_from_url, f.last_fetch_status, f.last_fetch_at,
             f.last_error,
             COUNT(CASE WHEN COALESCE(a.read, 0) = 0 AND COALESCE(a.hidden, 0) = 0 AND COALESCE(a.rejected, 0) = 0 AND COALESCE(a.thumbs_down, 0) = 0 THEN 1 END) AS unread_count,
             COUNT(CASE WHEN COALESCE(a.saved, 0) = 1 THEN 1 END) AS saved_count,
             COUNT(CASE WHEN COALESCE(a.hidden, 0) = 0 AND COALESCE(a.rejected, 0) = 0 AND COALESCE(a.thumbs_down, 0) = 0 THEN 1 END) AS visible_count,
             MAX(a.published_at) AS last_published_at
      FROM feeds f
      LEFT JOIN articles a ON a.feed_id = f.id
      GROUP BY f.id
      ORDER BY COALESCE(NULLIF(f.category, ''), 'Unsorted') COLLATE NOCASE,
               COALESCE(NULLIF(f.title, ''), f.url) COLLATE NOCASE
    `,
    )
    .all() as Array<{
    id: string;
    url: string;
    title: string | null;
    category: string | null;
    icon_url: string | null;
    enabled: number;
    auth_username: string | null;
    user_agent: string | null;
    has_auth_password: number;
    has_cookie_header: number;
    error_count: number;
    poll_suspended_reason: string | null;
    last_http_status: number | null;
    redirected_from_url: string | null;
    last_fetch_status: string | null;
    last_fetch_at: number | null;
    last_error: string | null;
    unread_count: number;
    saved_count: number;
    visible_count: number;
    last_published_at: number | null;
  }>;

  const healthByFeed = new Map(
    getAllFeedHealth().map((health) => [health.feedId, health]),
  );

  return {
    feeds: feeds.map((feed) => {
      const health = healthByFeed.get(feed.id);
      const lastSuccessAt =
        health?.lastSuccessAt ??
        (feed.last_fetch_status === 'success'
          ? (feed.last_fetch_at ?? null)
          : null);
      return {
        ...feed,
        last_error: health?.lastError ?? feed.last_error,
        last_success_at: lastSuccessAt,
        has_auth_password: Boolean(feed.has_auth_password),
        has_cookie_header: Boolean(feed.has_cookie_header),
        health_status: health?.status ?? 'never',
        health_stale: health?.stale ?? false,
        crawl_failure_count: health?.crawlFailureCount ?? 0,
        crawl_pending_count: health?.crawlPendingCount ?? 0,
        last_crawl_error: health?.lastCrawlError ?? '',
      };
    }),
  };
};
