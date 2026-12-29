import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { snoozedUnreadCountSql } from '#lib/server/snoozed-unread.ts';
import { getDb } from '#lib/server/db/index.ts';
import { redactFeedSecrets } from '#lib/server/feed-auth.ts';
import { getAllFeedHealth } from '#lib/server/feed-management.ts';
import { listOpmlSubscriptions } from '#lib/server/opml-subscriptions.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import { extractInitialSubscribeUrl } from '#lib/share-target.ts';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');

  const initialSubscribeUrl = extractInitialSubscribeUrl(url?.searchParams);

  const db = getDb();
  const snapshotAt = Date.now();
  const cutoff30d = snapshotAt - THIRTY_DAYS_MS;

  const feeds = db
    .prepare(
      `
      SELECT f.id, f.url, f.title, f.category, f.icon_url, f.blogroll_url,
             f.source_type, f.webhook_token_prefix,
             f.enabled, f.snoozed_until, f.auth_username, f.user_agent,
             f.auth_password, f.cookie_header, f.custom_headers,
             f.error_count, f.poll_suspended_reason, f.last_http_status, f.redirected_from_url, f.last_fetch_status, f.last_fetch_at,
             f.last_error,
             COUNT(CASE WHEN a.id IS NOT NULL AND COALESCE(a.read, 0) = 0 AND COALESCE(a.hidden, 0) = 0 AND COALESCE(a.rejected, 0) = 0 AND COALESCE(a.thumbs_down, 0) = 0 THEN 1 END) - ${snoozedUnreadCountSql('f.id')} AS unread_count,
             (SELECT COUNT(*) FROM articles INDEXED BY idx_articles_saved_order
               WHERE saved = 1 AND feed_id = f.id) AS saved_count,
             COUNT(CASE WHEN a.id IS NOT NULL AND COALESCE(a.hidden, 0) = 0 AND COALESCE(a.rejected, 0) = 0 AND COALESCE(a.thumbs_down, 0) = 0 THEN 1 END) AS visible_count,
             COUNT(a.id) AS total_items,
             MAX(a.published_at) AS last_published_at,
             MAX(COALESCE(a.published_at, a.fetched_at)) AS last_activity_at,
             COUNT(CASE WHEN a.id IS NOT NULL AND COALESCE(a.published_at, a.fetched_at) >= ? THEN 1 END) AS posts_30d,
             COUNT(CASE WHEN a.id IS NOT NULL AND a.cleared_at IS NULL AND COALESCE(a.published_at, a.fetched_at) >= ? THEN 1 END) AS tracked_30d,
             COUNT(CASE WHEN a.id IS NOT NULL AND a.cleared_at IS NULL AND COALESCE(a.published_at, a.fetched_at) >= ? AND COALESCE(a.read, 0) = 1 THEN 1 END) AS read_count_30d,
             COUNT(CASE WHEN a.id IS NOT NULL AND a.cleared_at IS NULL AND COALESCE(a.published_at, a.fetched_at) >= ? AND (COALESCE(a.hidden, 0) = 1 OR COALESCE(a.rejected, 0) = 1 OR COALESCE(a.thumbs_down, 0) = 1) THEN 1 END) AS hidden_count_30d
      FROM feeds f
      LEFT JOIN articles a ON a.feed_id = f.id
      WHERE ${excludeSavedPagesFeedSql('f', db)}
      GROUP BY f.id
      ORDER BY COALESCE(NULLIF(f.category, ''), 'Unsorted') COLLATE NOCASE,
               COALESCE(NULLIF(f.title, ''), f.url) COLLATE NOCASE
    `,
    )
    .all(snapshotAt, cutoff30d, cutoff30d, cutoff30d, cutoff30d) as Array<{
    id: string;
    url: string;
    title: string | null;
    category: string | null;
    icon_url: string | null;
    blogroll_url: string | null;
    source_type: string | null;
    webhook_token_prefix: string | null;
    enabled: number;
    snoozed_until: number | null;
    auth_username: string | null;
    user_agent: string | null;
    auth_password: string | null;
    cookie_header: string | null;
    custom_headers: string | null;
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
    total_items: number;
    last_published_at: number | null;
    last_activity_at: number | null;
    posts_30d: number;
    tracked_30d: number;
    read_count_30d: number;
    hidden_count_30d: number;
  }>;

  const healthByFeed = new Map(
    getAllFeedHealth(snapshotAt).map((health) => [health.feedId, health]),
  );

  const opmlSubscriptions = listOpmlSubscriptions();

  return {
    initialSubscribeUrl,
    opmlSubscriptions,
    feeds: feeds.map((feed) => {
      const { tracked_30d: tracked30dRaw, ...feedRow } = feed;
      const redacted = redactFeedSecrets(feedRow);
      const health = healthByFeed.get(feed.id);
      const lastSuccessAt =
        health?.lastSuccessAt ??
        (feed.last_fetch_status === 'success'
          ? (feed.last_fetch_at ?? null)
          : null);
      const posts30d = Math.max(0, Number(feed.posts_30d || 0));
      const tracked30d = Math.max(0, Number(tracked30dRaw || 0));
      const readCount30d = Math.max(0, Number(feed.read_count_30d || 0));
      const hiddenCount30d = Math.max(0, Number(feed.hidden_count_30d || 0));
      const postsPerWeek =
        posts30d > 0 ? Math.round(((posts30d * 7) / 30) * 10) / 10 : 0;
      const readRate30d =
        tracked30d > 0 ? Math.round((readCount30d / tracked30d) * 100) : null;
      const hiddenRate30d =
        tracked30d > 0 ? Math.round((hiddenCount30d / tracked30d) * 100) : 0;
      const lastActivityAt = feed.last_activity_at ?? null;
      const lastPublishedAt = feed.last_published_at ?? null;
      const lastActivityUndated =
        lastActivityAt !== null &&
        (lastPublishedAt === null || lastActivityAt > lastPublishedAt);

      return {
        ...redacted,
        total_items: Math.max(0, Number(feed.total_items || 0)),
        last_activity_at: lastActivityAt,
        last_activity_undated: lastActivityUndated,
        posts_30d: posts30d,
        tracked_30d: tracked30d,
        posts_per_week: postsPerWeek,
        read_count_30d: readCount30d,
        read_rate_30d: readRate30d,
        hidden_count_30d: hiddenCount30d,
        hidden_rate_30d: hiddenRate30d,
        last_error: health?.lastError ?? feed.last_error,
        last_success_at: lastSuccessAt,
        health_status: health?.status ?? 'never',
        health_stale: health?.stale ?? false,
        is_dormant: health?.dormant ?? false,
        effective_poll_interval_mins: health?.effectivePollIntervalMins ?? 15,
        quiet_backoff_multiplier: health?.quietBackoffMultiplier ?? 1,
        crawl_failure_count: health?.crawlFailureCount ?? 0,
        crawl_pending_count: health?.crawlPendingCount ?? 0,
        last_crawl_error: health?.lastCrawlError ?? '',
      };
    }),
  };
};
