import { extractPendingRedirectTargetUrl } from '#lib/redirect-banner.ts';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import {
  normalizeFeedInputUrl,
  normalizeFeedSourceUrl,
} from '#lib/server/source-url.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
  inspectStoredFeedSecrets,
  isSameHttpOrigin,
} from '#lib/server/feed-auth.ts';
import { validatePublicUrl } from '#lib/server/network.ts';
import {
  fetchFeed,
  type FeedFormat,
  type FetchResult,
} from '#lib/server/feed/fetcher.ts';
import { withFallbackIcon } from '#lib/server/feed/favicon.ts';
import { coerceText } from '#lib/server/normalization.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import {
  excludeWebhookFeedSql,
  isWebhookFeedRow,
} from '#lib/server/webhook-ingest.ts';
import {
  fetchRedditSource,
  isRedditUrl,
  normalizeRedditUrl,
  type RedditNormalizedSource,
} from '#lib/server/sources/reddit.ts';
import {
  inferStreamLabelFromFeedUrl,
  tryDiscoverPlatformSource,
} from '#lib/server/sources/platforms.ts';
import {
  fetchWebScrapeSource,
  mergeWebScrapeSourceMetadata,
  type WebScrapeSelectorField,
  type WebScrapeSelectors,
} from '#lib/server/sources/web-scrape.ts';
import {
  cancelQueuedWorkForClearedArticles,
  enqueueFeedFetch,
  enqueueUnreadStubCrawlsForFeed,
  isClaimableFeedFetchJob,
  MAX_CONCURRENT_ARTICLE_CRAWLS,
  retryFailedArticleCrawlsForFeed,
  runDueJobs,
  type JobRecord,
} from '#lib/server/feed/job-queue.ts';
import {
  sqlCrawlJobArticleIdExpr,
  sqlCrawlJobPriorityOrderBy,
  sqlEligibleCrawlJobPredicate,
} from '#lib/server/feed/crawl-eligibility.ts';
import { recordAppError } from '#lib/server/logging.ts';
import { scheduleNextPoll, wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { bumpServerStateRevision } from '#lib/server/state-revision.ts';

const MIN_POLL_INTERVAL_MINS = 1;
const MAX_POLL_INTERVAL_MINS = 24 * 60;
const DORMANT_EMPTY_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DORMANT_INACTIVE_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const DISCOVERY_OVERALL_TIMEOUT_MS = 30_000;
const DISCOVERY_ATTEMPT_TIMEOUT_MS = 15_000;

type FeedHealthStatus =
  | 'healthy'
  | 'dormant'
  | 'queued'
  | 'stale'
  | 'error'
  | 'suspended'
  | 'fetching'
  | 'never'
  | 'disabled';

export type FeedHealth = {
  feedId: string;
  status: FeedHealthStatus;
  enabled: boolean;
  dormant: boolean;
  pollSuspendedReason: string | null;
  lastHttpStatus: number | null;
  stale: boolean;
  ageMs: number | null;
  ageMins: number | null;
  basePollIntervalMins: number;
  effectivePollIntervalMins: number;
  quietBackoffMultiplier: 1 | 2 | 4;
  staleAfterMins: number;
  nextDueAt: number | null;
  errorCount: number;
  recentErrorCount: number;
  lastFetchStatus: string;
  lastFetchAt: number | null;
  lastSuccessAt: number | null;
  lastError: string;
  totalItemCount: number;
  lastActivityAt: number | null;
  crawlFailureCount: number;
  crawlPendingCount: number;
  lastCrawlError: string;
  activeJob: {
    id: string;
    status: string;
    attempts: number;
    maxAttempts: number;
    scheduledAt: number | null;
    startedAt: number | null;
  } | null;
};

export type FeedFetchLogSummary = {
  id: string;
  feedId: string;
  status: string;
  articlesFound: number;
  articlesNew: number;
  errorMessage: string;
  startedAt: number | null;
  completedAt: number | null;
  createdAt: number;
};

type FeedHealthRow = {
  id: string;
  url: string | null;
  source_type: string | null;
  enabled: number | null;
  fetch_full_text: number | null;
  auth_password?: string | null;
  cookie_header?: string | null;
  custom_headers?: string | null;
  poll_interval_mins: number | null;
  fetch_count_since_change: number | null;
  error_count: number | null;
  poll_suspended_reason: string | null;
  last_http_status: number | null;
  last_fetch_status: string | null;
  last_fetch_at: number | null;
  last_error: string | null;
  created_at: number | null;
};

function parsePollInterval(
  value: number | null | undefined,
  fallback: number,
): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(
    MAX_POLL_INTERVAL_MINS,
    Math.max(MIN_POLL_INTERVAL_MINS, Math.floor(parsed)),
  );
}

export { normalizeFeedInputUrl };

export function normalizeFeedUrl(value: string): string {
  return normalizeFeedSourceUrl(value);
}
export function getGlobalPollIntervalMins(): number {
  try {
    const row = getDb()
      .prepare(
        "SELECT value FROM app_settings WHERE key = 'poll_interval_mins'",
      )
      .get() as { value: string } | undefined;
    return parsePollInterval(Number(row?.value), 15);
  } catch {
    return 15;
  }
}

function getQuietPollBackoffMultiplier(
  fetchCountSinceChange: number | null | undefined,
): 1 | 2 | 4 {
  const quietFetches = Math.max(0, Number(fetchCountSinceChange || 0));
  if (quietFetches > 50) return 4;
  if (quietFetches > 10) return 2;
  return 1;
}

export function getEffectivePollIntervalMins(
  feedInterval: number | null | undefined,
  fetchCountSinceChange: number | null | undefined,
  globalInterval = getGlobalPollIntervalMins(),
  errorCount = 0,
  lastFetchStatus?: string | null,
): number {
  let interval = parsePollInterval(feedInterval, globalInterval);
  const quietFetches = Math.max(0, Number(fetchCountSinceChange || 0));
  if (quietFetches > 10) interval *= 2;
  if (quietFetches > 50) interval *= 2;
  const effectiveErrors =
    lastFetchStatus === 'error'
      ? Math.max(1, Math.max(0, errorCount))
      : Math.max(0, errorCount);
  const failureMultiplier = 2 ** Math.min(6, effectiveErrors);
  return Math.min(MAX_POLL_INTERVAL_MINS, interval * failureMultiplier);
}

type GroupedFeedHealthRow = FeedHealthRow & {
  has_active_fetch: number | null;
  last_success_at: number | null;
  recent_error_count: number | null;
  total_item_count: number | null;
  last_activity_at: number | null;
  job_id: string | null;
  job_status: string | null;
  job_forced: number | null;
  job_attempts: number | null;
  job_max_attempts: number | null;
  job_scheduled_at: number | null;
  job_started_at: number | null;
  crawl_failure_count: number | null;
  crawl_pending_count: number | null;
  last_crawl_error: string | null;
};

const GROUPED_FEED_HEALTH_SELECT = `
  SELECT
    f.id,
    f.url,
    f.source_type,
    f.enabled,
    f.fetch_full_text,
    f.auth_password,
    f.cookie_header,
    f.custom_headers,
    f.poll_interval_mins,
    f.fetch_count_since_change,
    f.error_count,
    f.poll_suspended_reason,
    f.last_http_status,
    f.last_fetch_status,
    f.last_fetch_at,
    f.last_error,
    f.created_at,
    COALESCE(l.has_active_fetch, 0) AS has_active_fetch,
    l.last_success_at,
    COALESCE(l.recent_error_count, 0) AS recent_error_count,
    COALESCE(aa.total_item_count, 0) AS total_item_count,
    aa.last_activity_at,
    j.job_id,
    j.job_status,
    j.job_forced,
    j.job_attempts,
    j.job_max_attempts,
    j.job_scheduled_at,
    j.job_started_at,
    COALESCE(c.crawl_failure_count, 0) AS crawl_failure_count,
    COALESCE(c.crawl_pending_count, 0) AS crawl_pending_count,
    c.last_crawl_error
  FROM feeds f
  LEFT JOIN (
    SELECT
      feed_id,
      COUNT(*) AS total_item_count,
      MAX(COALESCE(published_at, fetched_at)) AS last_activity_at
    FROM articles
    GROUP BY feed_id
  ) aa ON aa.feed_id = f.id
  LEFT JOIN (
    SELECT
      feed_id,
      MAX(CASE WHEN status IN ('pending', 'fetching') THEN 1 ELSE 0 END) AS has_active_fetch,
      MAX(CASE WHEN status = 'success' THEN completed_at END) AS last_success_at,
      SUM(CASE WHEN status = 'error' AND created_at >= ? THEN 1 ELSE 0 END) AS recent_error_count
    FROM feed_fetch_logs
    GROUP BY feed_id
  ) l ON l.feed_id = f.id
  LEFT JOIN (
    SELECT
      feed_id,
      id AS job_id,
      status AS job_status,
      job_forced,
      attempts AS job_attempts,
      max_attempts AS job_max_attempts,
      scheduled_at AS job_scheduled_at,
      started_at AS job_started_at
    FROM (
      SELECT
        json_extract(payload, '$.feedId') AS feed_id,
        id,
        status,
        CASE WHEN COALESCE(json_extract(payload, '$.force'), 0) = 1 THEN 1 ELSE 0 END AS job_forced,
        attempts,
        max_attempts,
        scheduled_at,
        started_at,
        ROW_NUMBER() OVER (
          PARTITION BY json_extract(payload, '$.feedId')
          ORDER BY
            CASE status WHEN 'processing' THEN 0 ELSE 1 END,
            CASE WHEN COALESCE(json_extract(payload, '$.force'), 0) = 1 THEN 0 ELSE 1 END,
            created_at ASC,
            id ASC
        ) AS rn
      FROM jobs
      WHERE type = 'feed_fetch'
        AND status IN ('queued', 'processing')
        AND json_valid(payload) = 1
    )
    WHERE rn = 1
  ) j ON j.feed_id = f.id
  LEFT JOIN (
    SELECT
      feed_id,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS crawl_failure_count,
      SUM(CASE WHEN status IN ('queued', 'processing') THEN 1 ELSE 0 END) AS crawl_pending_count,
      MAX(CASE WHEN status = 'failed' AND err_rn = 1 THEN error_message END) AS last_crawl_error
    FROM (
      SELECT
        latest.feed_id,
        latest.status,
        latest.error_message,
        ROW_NUMBER() OVER (
          PARTITION BY latest.feed_id, CASE WHEN latest.status = 'failed' THEN 0 ELSE 1 END
          ORDER BY
            CASE WHEN COALESCE(latest.error_message, '') != '' THEN 0 ELSE 1 END,
            latest.sort_ts DESC,
            latest.created_at DESC,
            latest.job_rowid DESC
        ) AS err_rn
      FROM (
        SELECT
          a.id AS article_id,
          a.feed_id,
          cj.status,
          cj.payload,
          cj.result,
          cj.error_message,
          COALESCE(cj.completed_at, cj.started_at, cj.created_at) AS sort_ts,
          cj.created_at,
          cj.rowid AS job_rowid,
          ROW_NUMBER() OVER (
            PARTITION BY a.id
            ORDER BY ${sqlCrawlJobPriorityOrderBy('cj')}
          ) AS art_rn
        FROM jobs cj
        JOIN articles a
          ON a.id = ${sqlCrawlJobArticleIdExpr('cj')}
        WHERE cj.type = 'article_crawl'
      ) latest
      JOIN articles a ON a.id = latest.article_id
      JOIN feeds cf ON cf.id = latest.feed_id
      WHERE latest.art_rn = 1
        AND latest.status IN ('queued', 'processing', 'failed')
        AND ${sqlEligibleCrawlJobPredicate({
          jobAlias: 'latest',
          articleAlias: 'a',
          feedAlias: 'cf',
          includePermanent: true,
        })}
    )
    GROUP BY feed_id
  ) c ON c.feed_id = f.id
`;

const SINGLE_FEED_HEALTH_SELECT = `
  SELECT
    f.id,
    f.url,
    f.source_type,
    f.enabled,
    f.fetch_full_text,
    f.auth_password,
    f.cookie_header,
    f.custom_headers,
    f.poll_interval_mins,
    f.fetch_count_since_change,
    f.error_count,
    f.poll_suspended_reason,
    f.last_http_status,
    f.last_fetch_status,
    f.last_fetch_at,
    f.last_error,
    f.created_at,
    COALESCE(l.has_active_fetch, 0) AS has_active_fetch,
    l.last_success_at,
    COALESCE(l.recent_error_count, 0) AS recent_error_count,
    j.job_id,
    j.job_status,
    j.job_forced,
    j.job_attempts,
    j.job_max_attempts,
    j.job_scheduled_at,
    j.job_started_at,
    COALESCE(c.crawl_failure_count, 0) AS crawl_failure_count,
    COALESCE(c.crawl_pending_count, 0) AS crawl_pending_count,
    COALESCE(aa.total_item_count, 0) AS total_item_count,
    aa.last_activity_at,
    c.last_crawl_error
  FROM feeds f
  LEFT JOIN (
    SELECT
      feed_id,
      COUNT(*) AS total_item_count,
      MAX(COALESCE(published_at, fetched_at)) AS last_activity_at
    FROM articles
    WHERE feed_id = ?
    GROUP BY feed_id
  ) aa ON aa.feed_id = f.id
  LEFT JOIN (
    SELECT
      feed_id,
      MAX(CASE WHEN status IN ('pending', 'fetching') THEN 1 ELSE 0 END) AS has_active_fetch,
      MAX(CASE WHEN status = 'success' THEN completed_at END) AS last_success_at,
      SUM(CASE WHEN status = 'error' AND created_at >= ? THEN 1 ELSE 0 END) AS recent_error_count
    FROM feed_fetch_logs
    WHERE feed_id = ?
    GROUP BY feed_id
  ) l ON l.feed_id = f.id
  LEFT JOIN (
    SELECT
      feed_id,
      id AS job_id,
      status AS job_status,
      job_forced,
      attempts AS job_attempts,
      max_attempts AS job_max_attempts,
      scheduled_at AS job_scheduled_at,
      started_at AS job_started_at
    FROM (
      SELECT
        CASE WHEN json_valid(payload) = 1 THEN json_extract(payload, '$.feedId') END AS feed_id,
        id,
        status,
        CASE WHEN COALESCE(json_extract(payload, '$.force'), 0) = 1 THEN 1 ELSE 0 END AS job_forced,
        attempts,
        max_attempts,
        scheduled_at,
        started_at,
        ROW_NUMBER() OVER (
          ORDER BY
            CASE status WHEN 'processing' THEN 0 ELSE 1 END,
            CASE WHEN COALESCE(json_extract(payload, '$.force'), 0) = 1 THEN 0 ELSE 1 END,
            created_at ASC,
            id ASC
        ) AS rn
      FROM jobs
      WHERE type = 'feed_fetch'
        AND status IN ('queued', 'processing')
        AND CASE WHEN json_valid(payload) = 1 THEN json_extract(payload, '$.feedId') END = ?
    )
    WHERE rn = 1
  ) j ON j.feed_id = f.id
  LEFT JOIN (
    SELECT
      feed_id,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS crawl_failure_count,
      SUM(CASE WHEN status IN ('queued', 'processing') THEN 1 ELSE 0 END) AS crawl_pending_count,
      MAX(CASE WHEN status = 'failed' AND err_rn = 1 THEN error_message END) AS last_crawl_error
    FROM (
      SELECT
        latest.feed_id,
        latest.status,
        latest.error_message,
        ROW_NUMBER() OVER (
          PARTITION BY latest.feed_id, CASE WHEN latest.status = 'failed' THEN 0 ELSE 1 END
          ORDER BY
            CASE WHEN COALESCE(latest.error_message, '') != '' THEN 0 ELSE 1 END,
            latest.sort_ts DESC,
            latest.created_at DESC,
            latest.job_rowid DESC
        ) AS err_rn
      FROM (
        SELECT
          a.id AS article_id,
          a.feed_id,
          cj.status,
          cj.payload,
          cj.result,
          cj.error_message,
          COALESCE(cj.completed_at, cj.started_at, cj.created_at) AS sort_ts,
          cj.created_at,
          cj.rowid AS job_rowid,
          ROW_NUMBER() OVER (
            PARTITION BY a.id
            ORDER BY ${sqlCrawlJobPriorityOrderBy('cj')}
          ) AS art_rn
        FROM articles a
        CROSS JOIN jobs cj
          ON cj.type = 'article_crawl'
         AND ${sqlCrawlJobArticleIdExpr('cj')} = +a.id
        WHERE a.feed_id = ?
      ) latest
      JOIN articles a ON a.id = latest.article_id
      JOIN feeds cf ON cf.id = latest.feed_id
      WHERE latest.art_rn = 1
        AND latest.status IN ('queued', 'processing', 'failed')
        AND ${sqlEligibleCrawlJobPredicate({
          jobAlias: 'latest',
          articleAlias: 'a',
          feedAlias: 'cf',
          includePermanent: true,
        })}
    )
    GROUP BY feed_id
  ) c ON c.feed_id = f.id
  WHERE f.id = ?
`;

function resolveReadableSecretValues(row: {
  auth_password?: string | null;
  cookie_header?: string | null;
  custom_headers?: string | null;
}): Array<string | undefined> {
  const inspected = inspectStoredFeedSecrets({
    auth_password: row.auth_password ?? null,
    cookie_header: row.cookie_header ?? null,
    custom_headers: row.custom_headers ?? null,
  });
  return [
    inspected.authPassword,
    inspected.cookieHeader,
    ...Object.values(inspected.customHeaders),
  ];
}

function buildFeedHealthFromRow(
  feed: GroupedFeedHealthRow,
  globalInterval: number,
  now: number,
): FeedHealth {
  const basePollIntervalMins = parsePollInterval(
    feed.poll_interval_mins,
    globalInterval,
  );
  const rawQuietMultiplier = getQuietPollBackoffMultiplier(
    feed.fetch_count_since_change,
  );
  const effectivePollIntervalMins = getEffectivePollIntervalMins(
    feed.poll_interval_mins,
    feed.fetch_count_since_change,
    globalInterval,
    feed.error_count ?? 0,
    feed.last_fetch_status,
  );
  const staleAfterMins = Math.min(
    MAX_POLL_INTERVAL_MINS * 2,
    effectivePollIntervalMins * 2,
  );
  const lastSuccessAt =
    feed.last_success_at ??
    (feed.last_fetch_status === 'success'
      ? (feed.last_fetch_at ?? null)
      : null);
  const ageMs = lastSuccessAt == null ? null : Math.max(0, now - lastSuccessAt);
  const ageMins = ageMs == null ? null : Math.floor(ageMs / 60_000);
  const isWebhook = isWebhookFeedRow(feed);
  const pollSuspendedReason = feed.poll_suspended_reason?.trim() || null;
  const isSuspended = Boolean(feed.enabled) && Boolean(pollSuspendedReason);
  const quietBackoffMultiplier: 1 | 2 | 4 =
    !isWebhook &&
    Boolean(feed.enabled) &&
    !isSuspended &&
    effectivePollIntervalMins > basePollIntervalMins
      ? rawQuietMultiplier
      : 1;
  const stale =
    !isWebhook &&
    Boolean(feed.enabled) &&
    !isSuspended &&
    (lastSuccessAt == null || ageMs == null || ageMs > staleAfterMins * 60_000);
  const hasRunnableJob =
    Boolean(feed.job_id) &&
    (feed.job_status === 'processing' ||
      !isSuspended ||
      Boolean(feed.job_forced));
  const activeJob: FeedHealth['activeJob'] =
    hasRunnableJob && feed.job_id
      ? {
          id: feed.job_id,
          status: feed.job_status || 'queued',
          attempts: Number(feed.job_attempts || 0),
          maxAttempts: Number(feed.job_max_attempts || 0),
          scheduledAt:
            feed.job_scheduled_at == null
              ? null
              : Number(feed.job_scheduled_at),
          startedAt:
            feed.job_started_at == null ? null : Number(feed.job_started_at),
        }
      : null;
  const activeFetchLog = Boolean(feed.has_active_fetch);
  const totalItemCount = Math.max(0, Number(feed.total_item_count || 0));
  const lastActivityAt =
    feed.last_activity_at == null ? null : Number(feed.last_activity_at);
  const createdAt = feed.created_at == null ? null : Number(feed.created_at);
  const isDormantByActivity =
    (totalItemCount === 0 &&
      createdAt !== null &&
      now - createdAt >= DORMANT_EMPTY_AGE_MS) ||
    (totalItemCount > 0 &&
      lastActivityAt !== null &&
      now - lastActivityAt >= DORMANT_INACTIVE_AGE_MS);

  let status: FeedHealthStatus;
  if (!feed.enabled) status = 'disabled';
  else if (activeFetchLog || activeJob?.status === 'processing')
    status = 'fetching';
  else if (activeJob?.status === 'queued' && Boolean(feed.job_forced))
    status = 'queued';
  else if (isSuspended) status = 'suspended';
  else if (
    feed.last_fetch_status === 'error' ||
    Number(feed.error_count || 0) > 0
  )
    status = 'error';
  else if (lastSuccessAt != null && stale) status = 'stale';
  else if (activeJob?.status === 'queued') status = 'queued';
  else if (isWebhook && isDormantByActivity) status = 'dormant';
  else if (lastSuccessAt == null) status = 'never';
  else if (isDormantByActivity) status = 'dormant';
  else status = 'healthy';

  const canRunFeedCrawls =
    Boolean(feed.enabled) &&
    !inspectStoredFeedSecrets(feed).hasUnreadableSecret;
  const extraSecrets = resolveReadableSecretValues(feed);
  const safeLastError = feed.last_error
    ? redactSecrets(feed.last_error, extraSecrets)
    : '';
  const safeLastCrawlError =
    canRunFeedCrawls &&
    Number(feed.crawl_failure_count || 0) > 0 &&
    feed.last_crawl_error
      ? redactSecrets(feed.last_crawl_error, extraSecrets)
      : '';

  return {
    feedId: feed.id,
    status,
    enabled: Boolean(feed.enabled),
    dormant: status === 'dormant',
    pollSuspendedReason,
    lastHttpStatus:
      feed.last_http_status == null ? null : Number(feed.last_http_status),
    stale,
    ageMs,
    ageMins,
    basePollIntervalMins,
    effectivePollIntervalMins,
    quietBackoffMultiplier,
    staleAfterMins,
    nextDueAt: isWebhook
      ? null
      : activeJob?.status === 'queued' && activeJob.scheduledAt != null
        ? activeJob.scheduledAt
        : !feed.enabled || isSuspended
          ? null
          : feed.last_fetch_at == null
            ? now
            : feed.last_fetch_at + effectivePollIntervalMins * 60_000,
    errorCount: Number(feed.error_count || 0),
    recentErrorCount: Number(feed.recent_error_count || 0),
    lastFetchStatus: feed.last_fetch_status || 'never',
    lastFetchAt: feed.last_fetch_at,
    lastSuccessAt,
    lastError: safeLastError,
    totalItemCount,
    lastActivityAt,
    crawlFailureCount: canRunFeedCrawls
      ? Number(feed.crawl_failure_count || 0)
      : 0,
    crawlPendingCount: canRunFeedCrawls
      ? Number(feed.crawl_pending_count || 0)
      : 0,
    lastCrawlError: safeLastCrawlError,
    activeJob,
  };
}

export function reconcileFeedFetchStatus(
  feedIds: string[],
  now = Date.now(),
  db = getDb(),
): number {
  const uniqueIds = Array.from(
    new Set(feedIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (uniqueIds.length === 0) return 0;
  const serializedIds = JSON.stringify(uniqueIds);
  return db
    .prepare(
      `
        UPDATE feeds
        SET last_fetch_status = CASE
              WHEN COALESCE(error_count, 0) > 0 THEN 'error'
              WHEN EXISTS (
                SELECT 1 FROM feed_fetch_logs l
                WHERE l.feed_id = feeds.id AND l.status = 'success'
              ) THEN 'success'
              WHEN EXISTS (
                SELECT 1 FROM feed_fetch_logs l
                WHERE l.feed_id = feeds.id AND l.status = 'error'
              ) THEN 'never'
              WHEN last_fetch_at IS NOT NULL THEN 'success'
              ELSE 'never'
            END,
            updated_at = ?
        WHERE id IN (SELECT value FROM json_each(?))
          AND last_fetch_status IN ('pending', 'fetching')
          AND NOT EXISTS (
            SELECT 1 FROM feed_fetch_logs l
            WHERE l.feed_id = feeds.id
              AND l.status IN ('pending', 'fetching')
          )
      `,
    )
    .run(now, serializedIds).changes;
}

export function cancelActiveFetchLogsForFeeds(
  feedIds: string[],
  now = Date.now(),
  db = getDb(),
): number {
  const uniqueIds = Array.from(
    new Set(feedIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (uniqueIds.length === 0) return 0;
  const serializedIds = JSON.stringify(uniqueIds);
  const canceled = db
    .prepare(
      `
        UPDATE feed_fetch_logs
        SET status = 'canceled',
            completed_at = COALESCE(completed_at, ?)
        WHERE feed_id IN (SELECT value FROM json_each(?))
          AND status IN ('pending', 'fetching')
      `,
    )
    .run(now, serializedIds).changes;
  reconcileFeedFetchStatus(uniqueIds, now, db);
  return canceled;
}

export function getFeedHealth(
  feedId: string,
  now = Date.now(),
): FeedHealth | null {
  const db = getDb();
  const row = db
    .prepare(SINGLE_FEED_HEALTH_SELECT)
    .get(feedId, now - 24 * 60 * 60 * 1000, feedId, feedId, feedId, feedId) as
    GroupedFeedHealthRow | undefined;
  if (!row) return null;
  return buildFeedHealthFromRow(row, getGlobalPollIntervalMins(), now);
}

export function getAllFeedHealth(now = Date.now()): FeedHealth[] {
  const db = getDb();
  const globalInterval = getGlobalPollIntervalMins();
  const rows = db
    .prepare(`${GROUPED_FEED_HEALTH_SELECT} ORDER BY f.title COLLATE NOCASE`)
    .all(now - 24 * 60 * 60 * 1000) as GroupedFeedHealthRow[];
  return rows.map((row) => buildFeedHealthFromRow(row, globalInterval, now));
}

export function getRecentFeedFetchLogs(
  feedId: string,
  limit = 15,
): FeedFetchLogSummary[] {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 15)));
  const db = getDb();
  const feedRow = db
    .prepare(
      'SELECT auth_password, cookie_header, custom_headers FROM feeds WHERE id = ?',
    )
    .get(feedId) as
    | {
        auth_password: string | null;
        cookie_header: string | null;
        custom_headers: string | null;
      }
    | undefined;
  const extraSecrets = feedRow ? resolveReadableSecretValues(feedRow) : [];
  const rows = db
    .prepare(
      `
        SELECT id, feed_id, status, articles_found, articles_new,
               error_message, started_at, completed_at, created_at
        FROM feed_fetch_logs
        WHERE feed_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      `,
    )
    .all(feedId, safeLimit) as Array<{
    id: string;
    feed_id: string;
    status: string;
    articles_found: number | null;
    articles_new: number | null;
    error_message: string | null;
    started_at: number | null;
    completed_at: number | null;
    created_at: number;
  }>;
  return rows.map((row) => ({
    id: row.id,
    feedId: row.feed_id,
    status: row.status,
    articlesFound: Number(row.articles_found || 0),
    articlesNew: Number(row.articles_new || 0),
    errorMessage: row.error_message
      ? redactSecrets(row.error_message, extraSecrets)
      : '',
    startedAt: row.started_at == null ? null : Number(row.started_at),
    completedAt: row.completed_at == null ? null : Number(row.completed_at),
    createdAt: Number(row.created_at),
  }));
}

export function getLatestFeedFetchLog(
  feedId: string,
): FeedFetchLogSummary | null {
  return getRecentFeedFetchLogs(feedId, 1)[0] ?? null;
}

export function clearFeedArticles(feedId: string): {
  cleared: number;
  preservedSaved: number;
} {
  const db = getDb();
  return db
    .transaction(() => {
      const now = Date.now();
      const preserved = db
        .prepare(
          'SELECT COUNT(*) AS count FROM articles WHERE feed_id = ? AND COALESCE(saved, 0) = 1 AND COALESCE(hidden, 0) = 0',
        )
        .get(feedId) as { count: number };
      const result = db
        .prepare(
          `UPDATE articles
         SET hidden = 1, hidden_at = COALESCE(hidden_at, ?),
             read = 1, read_at = COALESCE(read_at, ?),
             cleared_at = ?, updated_at = ?, state_version = state_version + 1
         WHERE feed_id = ? AND COALESCE(read, 0) = 0 AND COALESCE(saved, 0) = 0`,
        )
        .run(now, now, now, now, feedId);
      cancelQueuedWorkForClearedArticles(feedId, db);
      if (result.changes > 0) {
        bumpServerStateRevision(db, now);
      }
      db.prepare('UPDATE feeds SET updated_at = ? WHERE id = ?').run(
        now,
        feedId,
      );
      return {
        cleared: result.changes,
        preservedSaved: Number(preserved.count || 0),
      };
    })
    .immediate();
}

export function serializeRedditSourceMetadata(
  source: Pick<
    RedditNormalizedSource,
    'redditKind' | 'subreddit' | 'username' | 'query' | 'originalUrl'
  >,
  originalUrl = source.originalUrl,
): string {
  return JSON.stringify({
    originalUrl,
    redditKind: source.redditKind,
    subreddit: source.subreddit,
    username: source.username,
    query: source.query,
  });
}

export function parseRedditSourceMetadata(raw: string | null | undefined): {
  originalUrl?: string;
} {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as { originalUrl?: unknown };
    return typeof parsed?.originalUrl === 'string'
      ? { originalUrl: parsed.originalUrl }
      : {};
  } catch {
    return {};
  }
}

export type RedditFeedLookupRow = {
  id: string;
  url: string;
  redirected_from_url?: string | null;
  source_type?: string | null;
  source_metadata: string | null;
};

export function registerNormalizedRedditFeed(
  lookup: Map<string, string>,
  row: RedditFeedLookupRow,
): void {
  if (row.source_type !== undefined && row.source_type !== 'reddit') {
    return;
  }
  if (isRedditUrl(row.url)) {
    const normalizedUrl = normalizeRedditUrl(row.url).normalizedUrl;
    if (!lookup.has(normalizedUrl)) {
      lookup.set(normalizedUrl, row.id);
    }
  }
  if (row.redirected_from_url && isRedditUrl(row.redirected_from_url)) {
    const normalizedRedirectUrl = normalizeRedditUrl(
      row.redirected_from_url,
    ).normalizedUrl;
    if (!lookup.has(normalizedRedirectUrl)) {
      lookup.set(normalizedRedirectUrl, row.id);
    }
  }
  const originalUrl = parseRedditSourceMetadata(
    row.source_metadata,
  ).originalUrl;
  if (originalUrl && isRedditUrl(originalUrl)) {
    const normalizedOriginalUrl = normalizeRedditUrl(originalUrl).normalizedUrl;
    if (!lookup.has(normalizedOriginalUrl)) {
      lookup.set(normalizedOriginalUrl, row.id);
    }
  }
}

export function indexNormalizedRedditFeeds(
  rows: Iterable<RedditFeedLookupRow>,
): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const row of rows) {
    registerNormalizedRedditFeed(lookup, row);
  }
  return lookup;
}

export function findExistingRedditFeedId(
  canonicalNormalizedUrl: string,
  db = getDb(),
  options: { excludeFeedId?: string } = {},
): string | null {
  const excludeFeedId = options.excludeFeedId?.trim() || null;
  const direct = (
    excludeFeedId
      ? db
          .prepare('SELECT id FROM feeds WHERE url = ? AND id != ? LIMIT 1')
          .get(canonicalNormalizedUrl, excludeFeedId)
      : db
          .prepare('SELECT id FROM feeds WHERE url = ? LIMIT 1')
          .get(canonicalNormalizedUrl)
  ) as { id: string } | undefined;
  if (direct) return direct.id;

  const redirected = (
    excludeFeedId
      ? db
          .prepare(
            'SELECT id FROM feeds WHERE redirected_from_url = ? AND id != ? LIMIT 1',
          )
          .get(canonicalNormalizedUrl, excludeFeedId)
      : db
          .prepare('SELECT id FROM feeds WHERE redirected_from_url = ? LIMIT 1')
          .get(canonicalNormalizedUrl)
  ) as { id: string } | undefined;
  if (redirected) return redirected.id;

  const redditFeeds = (
    excludeFeedId
      ? db
          .prepare(
            "SELECT id, url, redirected_from_url, source_metadata FROM feeds WHERE source_type = 'reddit' AND id != ?",
          )
          .all(excludeFeedId)
      : db
          .prepare(
            "SELECT id, url, redirected_from_url, source_metadata FROM feeds WHERE source_type = 'reddit'",
          )
          .all()
  ) as Array<{
    id: string;
    url: string;
    redirected_from_url: string | null;
    source_metadata: string | null;
  }>;

  return (
    indexNormalizedRedditFeeds(redditFeeds).get(canonicalNormalizedUrl) ?? null
  );
}

export function getFeedExists(
  feedId: string,
): { id: string; enabled: number; source_type: string | null } | undefined {
  const db = getDb();
  return db
    .prepare(
      `SELECT id, enabled, source_type FROM feeds WHERE id = ? AND ${excludeSavedPagesFeedSql(undefined, db)}`,
    )
    .get(feedId) as
    { id: string; enabled: number; source_type: string | null } | undefined;
}

export async function parseRefreshOptions(request: Request): Promise<{
  force: boolean;
  retryCrawls: boolean;
}> {
  const body = await readJsonObject(request);
  return {
    force: body?.force !== false,
    retryCrawls: body?.retryCrawls === true,
  };
}

export async function parseRefreshForceFlag(
  request: Request,
): Promise<boolean> {
  return (await parseRefreshOptions(request)).force;
}

export function dispatchFeedCrawlRetry(
  feedId: string,
  options: { path?: string } = {},
): {
  success: true;
  queued: boolean;
  retriedCrawls: number;
  job: null;
  fetch: FeedFetchLogSummary | null;
  health: FeedHealth | null;
} {
  const retriedCrawls = retryFailedArticleCrawlsForFeed(feedId);
  if (retriedCrawls > 0) {
    void runDueJobs({
      maxJobs: Math.min(retriedCrawls, MAX_CONCURRENT_ARTICLE_CRAWLS),
    })
      .catch((error) => {
        recordAppError({
          source: 'api.feed.crawl-retry.worker',
          error,
          details: { feedId, retriedCrawls },
          path: options.path || `/api/feeds/${feedId}/refresh`,
          method: 'POST',
        });
      })
      .finally(() => scheduleNextPoll());
  } else {
    wakePoller();
  }

  return {
    success: true,
    queued: retriedCrawls > 0,
    retriedCrawls,
    job: null,
    fetch: getLatestFeedFetchLog(feedId),
    health: getFeedHealth(feedId),
  };
}

export function recoverFeedsWithRestoredCredentials(
  options: {
    feedIds?: string[];
    now?: number;
    db?: ReturnType<typeof getDb>;
  } = {},
): string[] {
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const scopedIds = options.feedIds
    ? Array.from(
        new Set(options.feedIds.map((id) => id.trim()).filter(Boolean)),
      )
    : null;
  if (scopedIds && scopedIds.length === 0) return [];

  const filterClause = scopedIds
    ? ` AND id IN (${scopedIds.map(() => '?').join(', ')})`
    : '';
  const candidates = db
    .prepare(
      `SELECT id, auth_password, cookie_header, custom_headers
       FROM feeds
       WHERE enabled = 1
         AND poll_suspended_reason = ?${filterClause}`,
    )
    .all(
      CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
      ...(scopedIds ?? []),
    ) as Array<{
    id: string;
    auth_password: string | null;
    cookie_header: string | null;
    custom_headers: string | null;
  }>;
  if (candidates.length === 0) return [];

  const readableIds = candidates
    .filter((row) => !inspectStoredFeedSecrets(row).hasUnreadableSecret)
    .map((row) => row.id);
  if (readableIds.length === 0) return [];

  const placeholders = readableIds.map(() => '?').join(', ');
  const runRecovery = () => {
    db.prepare(
      `UPDATE feeds
       SET poll_suspended_reason = NULL,
           error_count = 0,
           last_error = NULL,
           last_http_status = NULL,
           last_fetch_status = CASE WHEN last_fetch_status = 'error' THEN 'never' ELSE last_fetch_status END,
           last_fetch_at = NULL,
           updated_at = ?
       WHERE id IN (${placeholders})
         AND poll_suspended_reason = ?`,
    ).run(now, ...readableIds, CREDENTIALS_UNREADABLE_SUSPENDED_REASON);
  };
  if (db.inTransaction) {
    runRecovery();
  } else {
    db.transaction(runRecovery).immediate();
  }

  for (const feedId of readableIds) {
    retryFailedArticleCrawlsForFeed(feedId, { now });
    enqueueUnreadStubCrawlsForFeed(feedId, {
      now,
      reextractUnauthenticatedCrawls: true,
    });
  }
  return readableIds;
}

export function dispatchFeedRefresh(
  feedId: string,
  options: { force: boolean; path?: string },
): {
  success: boolean;
  queued: boolean;
  skipped?: boolean;
  reason?: string;
  error?: string;
  job: JobRecord | null;
  fetch: FeedFetchLogSummary | null;
  health: FeedHealth | null;
} {
  const feed = getFeedExists(feedId);
  if (!feed || !feed.enabled) {
    return {
      success: false,
      queued: false,
      skipped: true,
      reason: feed ? 'feed_disabled' : 'feed_not_found',
      error: feed
        ? 'Feed is paused. Enable it before refreshing.'
        : 'Feed not found',
      job: null,
      fetch: feed ? getLatestFeedFetchLog(feedId) : null,
      health: feed ? getFeedHealth(feedId) : null,
    };
  }

  const now = Date.now();
  recoverFeedsWithRestoredCredentials({ feedIds: [feedId], now });

  if (!options.force) {
    wakePoller();
    return {
      success: true,
      queued: false,
      job: null,
      fetch: getLatestFeedFetchLog(feedId),
      health: getFeedHealth(feedId),
    };
  }

  const job = enqueueFeedFetch(feedId, {
    force: true,
    resetAttempts: true,
    now,
  });
  if (isClaimableFeedFetchJob(job.id, now)) {
    void runDueJobs({ maxJobs: 1, jobId: job.id })
      .catch((error) => {
        recordAppError({
          source: 'api.feed.refresh.worker',
          error,
          details: { feedId, jobId: job.id },
          path: options.path || `/api/feeds/${feedId}/refresh`,
          method: 'POST',
        });
      })
      .finally(() => scheduleNextPoll());
  } else {
    scheduleNextPoll();
  }

  return {
    success: true,
    queued: job.status === 'queued',
    job,
    fetch: getLatestFeedFetchLog(feedId),
    health: getFeedHealth(feedId),
  };
}

export function dispatchAllFeedsRefresh(options: { force: boolean }): {
  success: true;
  queued: number;
  alreadyActive: number;
  jobs: JobRecord[];
} {
  const now = Date.now();
  recoverFeedsWithRestoredCredentials({ now });

  if (!options.force) {
    wakePoller();
    return {
      success: true,
      queued: 0,
      alreadyActive: 0,
      jobs: [],
    };
  }

  const db = getDb();
  const feeds = db
    .prepare(
      `SELECT id FROM feeds WHERE enabled = 1 AND COALESCE(poll_suspended_reason, '') = ''
         AND ${excludeSavedPagesFeedSql(undefined, db)}
         AND ${excludeWebhookFeedSql(undefined, db)}`,
    )
    .all() as {
    id: string;
  }[];
  const jobs = feeds.map((feed) =>
    enqueueFeedFetch(feed.id, { force: true, resetAttempts: true, now }),
  );
  void runDueJobs({ maxJobs: Math.max(1, feeds.length) })
    .catch((error) => {
      recordAppError({
        source: 'api.feeds.refresh.worker',
        error,
        details: { feedCount: feeds.length },
        path: '/api/feeds/refresh',
        method: 'POST',
      });
    })
    .finally(() => scheduleNextPoll());

  return {
    success: true,
    queued: jobs.filter((job) => job.status === 'queued').length,
    alreadyActive: jobs.filter((job) => job.status !== 'queued').length,
    jobs,
  };
}

type DiscoveredFeedCandidate = {
  url: string;
  redirectedFromUrl?: string;
  title: string;
  streamLabel?: string;
  format: FeedFormat;
  type: FeedFormat;
  mimeType?: string;
  siteUrl?: string;
  blogrollUrl?: string;
  description?: string;
  useProxy: boolean;
  autoEnabledProxy: boolean;
  hasStreamTitle: boolean;
  fetchResult: FetchResult;
  usedSensitiveAuthHeaders?: boolean;
};

const GENERIC_FEED_FORMAT_LABEL =
  /^(?:rss(?:\s*2(?:\.0)?)?|atom(?:\s*1(?:\.0)?)?|json(?:\s*feed)?|xml|feed)$/i;

export function isGenericFeedFormatLabel(value: string): boolean {
  return GENERIC_FEED_FORMAT_LABEL.test(value.trim());
}

function resolveDiscoveredCandidateTitle(
  linkTitle: unknown,
  feedTitle: unknown,
  fallbackUrl: string,
): { title: string; hasStreamTitle: boolean } {
  const trimmedLinkTitle = coerceText(linkTitle);
  const trimmedFeedTitle = coerceText(feedTitle);
  if (trimmedLinkTitle && !GENERIC_FEED_FORMAT_LABEL.test(trimmedLinkTitle)) {
    return {
      title: trimmedLinkTitle,
      hasStreamTitle: trimmedLinkTitle !== trimmedFeedTitle,
    };
  }
  if (trimmedFeedTitle) {
    return {
      title: trimmedFeedTitle,
      hasStreamTitle: false,
    };
  }
  if (trimmedLinkTitle) {
    return {
      title: trimmedLinkTitle,
      hasStreamTitle: false,
    };
  }
  return {
    title: fallbackUrl,
    hasStreamTitle: false,
  };
}

export type DiscoveredFeedSource =
  | {
      ok: true;
      sourceType: 'reddit' | 'rss' | 'web_scrape';
      normalizedUrl: string;
      sourceMetadata: string;
      useProxy: boolean;
      autoEnabledProxy: boolean;
      fetchResult: FetchResult;
      defaultTitle: string;
      format: FeedFormat | 'reddit' | 'web_scrape';
      blogrollUrl?: string;
      matchedCount?: number;
      candidates: DiscoveredFeedCandidate[];
      usedHtmlDiscovery?: boolean;
    }
  | {
      ok: false;
      sourceType: 'reddit' | 'rss' | 'web_scrape';
      error: string;
      errorField?: WebScrapeSelectorField | 'url';
      useProxy: boolean;
      fetchResult: FetchResult;
    };

export function extractSuspendedRedirectTargetUrl(
  lastError: string | null | undefined,
  sourceMetadata?: string | null | undefined,
): string | null {
  const candidate = extractPendingRedirectTargetUrl(sourceMetadata, lastError);
  if (!candidate) return null;
  try {
    return normalizeFeedUrl(validatePublicUrl(candidate).href);
  } catch {
    return null;
  }
}

function resolveCrossOriginAuthTarget(
  result: FetchResult,
  sourceUrl: string,
): { targetUrl: string; isPermanentRedirect: boolean } | null {
  const rawPermanentTarget =
    result.permanentRedirectUrl ||
    (result.permanentRedirect === true && result.subscriptionUrl
      ? result.subscriptionUrl
      : undefined);
  const rawCandidateTarget = result.crossOriginAuthTargetUrl;
  const rawTarget = rawCandidateTarget || rawPermanentTarget;
  if (!rawTarget) return null;

  const isPermanentRedirect = Boolean(
    rawPermanentTarget &&
    (() => {
      try {
        return new URL(rawPermanentTarget).origin !== new URL(sourceUrl).origin;
      } catch {
        return false;
      }
    })(),
  );

  // Only classify as an auth-related cross-origin failure when either:
  // - a cross-origin autodiscovery candidate/redirect explicitly triggered crossOriginAuthTargetUrl, or
  // - a leading cross-origin permanent redirect hit 401/403 or bounced to an HTML login page (unsupported_content_type).
  const isAuthRelatedFailure = Boolean(
    rawCandidateTarget ||
    result.httpStatus === 401 ||
    result.httpStatus === 403 ||
    result.errorCode === 'unsupported_content_type',
  );
  if (!isAuthRelatedFailure) return null;

  try {
    const normalized = normalizeFeedUrl(validatePublicUrl(rawTarget).href);
    if (isSameHttpOrigin(normalized, sourceUrl)) {
      return null;
    }
    return { targetUrl: normalized, isPermanentRedirect };
  } catch {
    return null;
  }
}

export async function discoverAndValidateFeedSource(input: {
  url: string;
  sourceType?: 'web_scrape';
  webScrapeSelectors?: WebScrapeSelectors;
  proxyBaseUrl?: string;
  requestedUseProxy?: boolean;
  allowProxyFallback?: boolean;
  discover?: boolean;
  discoverFallbackIcon?: boolean;
  authorizeCrossOriginRedirect?: boolean;
  authorization?: string;
  cookie?: string;
  userAgent?: string;
  customHeaders?: Record<string, string>;
  overallTimeoutMs?: number;
}): Promise<DiscoveredFeedSource> {
  const {
    url,
    sourceType: requestedSourceType,
    webScrapeSelectors,
    proxyBaseUrl,
    requestedUseProxy = false,
    allowProxyFallback = true,
    discover = true,
    discoverFallbackIcon = true,
    authorizeCrossOriginRedirect = false,
    authorization,
    cookie,
    userAgent,
    customHeaders,
    overallTimeoutMs = DISCOVERY_OVERALL_TIMEOUT_MS,
  } = input;
  const hasCustomHeaders = Boolean(
    customHeaders && Object.keys(customHeaders).length > 0,
  );
  const hasSensitiveAuthHeaders = Boolean(
    authorization || cookie || hasCustomHeaders,
  );
  const effectiveProxyBaseUrl = hasSensitiveAuthHeaders
    ? undefined
    : proxyBaseUrl;
  const authFetchOptions = {
    ...(authorization ? { authorization } : {}),
    ...(cookie ? { cookie } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(hasCustomHeaders && customHeaders ? { customHeaders } : {}),
  };
  const overallDeadline = AbortSignal.timeout(overallTimeoutMs);
  const attemptTimeoutMs = Math.min(
    DISCOVERY_ATTEMPT_TIMEOUT_MS,
    overallTimeoutMs,
  );
  const nextAttemptDeadline = () =>
    AbortSignal.any([overallDeadline, AbortSignal.timeout(attemptTimeoutMs)]);

  if (requestedSourceType === 'web_scrape') {
    if (!webScrapeSelectors) {
      return {
        ok: false,
        sourceType: 'web_scrape',
        error: 'item_selector is required',
        errorField: 'item_selector',
        useProxy: false,
        fetchResult: {
          success: false,
          items: [],
          error: 'item_selector is required',
        },
      };
    }

    let useProxy = Boolean(requestedUseProxy && effectiveProxyBaseUrl);
    let autoEnabledProxy = false;
    let validation = await fetchWebScrapeSource(url, webScrapeSelectors, {
      proxyBaseUrl: useProxy ? effectiveProxyBaseUrl : undefined,
      deadline: nextAttemptDeadline(),
      ...authFetchOptions,
    });
    if (
      !validation.success &&
      !validation.errorField &&
      !useProxy &&
      allowProxyFallback &&
      effectiveProxyBaseUrl &&
      !overallDeadline.aborted
    ) {
      const proxied = await fetchWebScrapeSource(url, webScrapeSelectors, {
        proxyBaseUrl: effectiveProxyBaseUrl,
        deadline: nextAttemptDeadline(),
        ...authFetchOptions,
      });
      if (proxied.success) {
        validation = proxied;
        useProxy = true;
        autoEnabledProxy = true;
      }
    }
    if (!validation.success) {
      return {
        ok: false,
        sourceType: 'web_scrape',
        error: validation.error || 'Failed to scrape web page',
        ...(validation.errorField ? { errorField: validation.errorField } : {}),
        useProxy,
        fetchResult: validation,
      };
    }

    const normalizedUrl = normalizeFeedUrl(validation.subscriptionUrl || url);
    return {
      ok: true,
      sourceType: 'web_scrape',
      normalizedUrl,
      sourceMetadata: mergeWebScrapeSourceMetadata('{}', webScrapeSelectors),
      useProxy,
      autoEnabledProxy,
      fetchResult: validation,
      defaultTitle: validation.title || normalizedUrl,
      format: 'web_scrape',
      ...(validation.matchedCount !== undefined
        ? { matchedCount: validation.matchedCount }
        : {}),
      candidates: [],
    };
  }

  if (isRedditUrl(url)) {
    const redditSource = normalizeRedditUrl(url);
    let useProxy = Boolean(requestedUseProxy && effectiveProxyBaseUrl);
    let autoEnabledProxy = false;
    let validation = await fetchRedditSource(redditSource, {
      proxyBaseUrl: useProxy ? effectiveProxyBaseUrl : undefined,
      deadline: nextAttemptDeadline(),
      ...authFetchOptions,
    });
    if (
      !validation.success &&
      !useProxy &&
      allowProxyFallback &&
      effectiveProxyBaseUrl &&
      !overallDeadline.aborted
    ) {
      const proxied = await fetchRedditSource(redditSource, {
        proxyBaseUrl: effectiveProxyBaseUrl,
        deadline: nextAttemptDeadline(),
        ...authFetchOptions,
      });
      if (proxied.success) {
        validation = proxied;
        useProxy = true;
        autoEnabledProxy = true;
      }
    }
    if (!validation.success) {
      return {
        ok: false,
        sourceType: 'reddit',
        error:
          validation.error ||
          'This looks like a Reddit URL, but Reddit did not return a readable JSON feed. Check that the subreddit, user, or search URL exists.',
        useProxy,
        fetchResult: validation,
      };
    }
    return {
      ok: true,
      sourceType: 'reddit',
      normalizedUrl: redditSource.normalizedUrl,
      sourceMetadata: serializeRedditSourceMetadata(redditSource, url),
      useProxy,
      autoEnabledProxy,
      fetchResult: validation,
      defaultTitle:
        validation.title ||
        redditSource.subreddit ||
        redditSource.username ||
        'Reddit',
      format: 'reddit',
      candidates: [],
    };
  }

  let useProxy = Boolean(requestedUseProxy && effectiveProxyBaseUrl);
  let autoEnabledProxy = false;
  const canFallbackToProxy = Boolean(
    !useProxy && allowProxyFallback && effectiveProxyBaseUrl,
  );
  const discoveryCandidateFallbackProxyUrl =
    discover && !useProxy && allowProxyFallback ? proxyBaseUrl : undefined;

  const platformResult = await tryDiscoverPlatformSource({
    url,
    discover,
    overallDeadline,
    requestedUseProxy: useProxy,
    canFallbackToProxy,
    effectiveProxyBaseUrl,
    ...authFetchOptions,
  });

  let result: FetchResult;
  let authorizedCrossOriginTarget = false;

  if (platformResult.handled) {
    useProxy = platformResult.useProxy;
    if (!platformResult.ok) {
      return {
        ok: false,
        sourceType: 'rss',
        error: platformResult.error,
        useProxy,
        fetchResult: platformResult.fetchResult,
      };
    }
    autoEnabledProxy = platformResult.autoEnabledProxy;
    result = {
      ...platformResult.primaryFetchResult,
      discoveredFeeds: platformResult.discoveredFeeds,
    };
  } else {
    result = await fetchFeed(url, {
      discover,
      proxyBaseUrl: useProxy ? effectiveProxyBaseUrl : undefined,
      fallbackProxyBaseUrl: discoveryCandidateFallbackProxyUrl,
      deadline:
        !discover && canFallbackToProxy
          ? nextAttemptDeadline()
          : overallDeadline,
      ...authFetchOptions,
    });
    if (
      !result.success &&
      canFallbackToProxy &&
      !overallDeadline.aborted &&
      // Only a readable page with no feed is skipped. Some sites answer datacenter IPs with
      // 401 or 404, so every other failure of the entered URL still gets one proxied attempt.
      !result.htmlDiscoveryMiss
    ) {
      const proxied = await fetchFeed(url, {
        discover,
        proxyBaseUrl: effectiveProxyBaseUrl,
        deadline: nextAttemptDeadline(),
        ...authFetchOptions,
      });
      if (proxied.success) {
        result = proxied;
        useProxy = true;
        autoEnabledProxy = true;
      }
    }
    const detectedCrossOriginAuthTarget =
      hasSensitiveAuthHeaders && !result.success
        ? resolveCrossOriginAuthTarget(result, url)
        : null;
    if (
      authorizeCrossOriginRedirect &&
      hasSensitiveAuthHeaders &&
      !overallDeadline.aborted &&
      !result.success &&
      detectedCrossOriginAuthTarget
    ) {
      const directTargetUrl = detectedCrossOriginAuthTarget.targetUrl;
      const directResult = await fetchFeed(directTargetUrl, {
        discover,
        proxyBaseUrl: undefined,
        fallbackProxyBaseUrl: discoveryCandidateFallbackProxyUrl,
        deadline: overallDeadline,
        ...authFetchOptions,
      });
      result = {
        ...directResult,
        permanentRedirect: true,
        permanentRedirectUrl: directTargetUrl,
        subscriptionUrl: directResult.subscriptionUrl || directTargetUrl,
      };
      if (directResult.success) {
        authorizedCrossOriginTarget = true;
      }
    }
  }
  if (!result.success || !result.subscriptionUrl) {
    const crossOriginAuthRedirect = hasSensitiveAuthHeaders
      ? resolveCrossOriginAuthTarget(result, url)
      : null;
    return {
      ok: false,
      sourceType: 'rss',
      error: crossOriginAuthRedirect
        ? crossOriginAuthRedirect.isPermanentRedirect
          ? `Feed permanently redirects to a new origin (${crossOriginAuthRedirect.targetUrl}); enter that URL directly to authorize credentials for the new origin.`
          : `Advertised feed requires reauthorization on a new origin (${crossOriginAuthRedirect.targetUrl}); enter that URL directly to authorize credentials for the new origin.`
        : result.error || 'This URL did not return a readable feed',
      useProxy,
      fetchResult: result,
    };
  }

  let candidates: DiscoveredFeedCandidate[];
  if (result.discoveredFeeds && result.discoveredFeeds.length > 0) {
    const seenUrls = new Set<string>();
    candidates = [];
    for (const entry of result.discoveredFeeds) {
      const candidateUrl = normalizeFeedUrl(entry.url);
      if (seenUrls.has(candidateUrl)) continue;
      seenUrls.add(candidateUrl);
      const redirectedFromUrl = entry.redirectedFromUrl
        ? normalizeFeedUrl(entry.redirectedFromUrl)
        : undefined;
      const resolvedTitle = resolveDiscoveredCandidateTitle(
        entry.linkTitle,
        entry.fetchResult.title,
        candidateUrl,
      );
      const streamLabel =
        entry.streamLabel ?? inferStreamLabelFromFeedUrl(candidateUrl);
      candidates.push({
        url: candidateUrl,
        ...(redirectedFromUrl && redirectedFromUrl !== candidateUrl
          ? { redirectedFromUrl }
          : {}),
        title: resolvedTitle.title,
        ...(streamLabel ? { streamLabel } : {}),
        format: entry.format,
        type: entry.format,
        mimeType: entry.mimeType,
        siteUrl: entry.fetchResult.link,
        ...(entry.fetchResult.blogrollUrl
          ? { blogrollUrl: entry.fetchResult.blogrollUrl }
          : {}),
        description: coerceText(entry.fetchResult.description) || undefined,
        useProxy: Boolean(useProxy || entry.useProxy),
        autoEnabledProxy: Boolean(autoEnabledProxy || entry.autoEnabledProxy),
        hasStreamTitle: resolvedTitle.hasStreamTitle,
        fetchResult: entry.fetchResult,
        ...(entry.usedSensitiveAuthHeaders !== undefined
          ? { usedSensitiveAuthHeaders: entry.usedSensitiveAuthHeaders }
          : {}),
      });
    }
  } else {
    const normalizedRequestedUrl = normalizeFeedUrl(url);
    const normalizedCandidateUrl = normalizeFeedUrl(result.subscriptionUrl);
    const redirectedFromUrl =
      result.permanentRedirect === true &&
      normalizedCandidateUrl !== normalizedRequestedUrl
        ? normalizedRequestedUrl
        : undefined;
    const format = result.format ?? 'rss';
    const coercedTitle = coerceText(result.title);
    const streamLabel = inferStreamLabelFromFeedUrl(normalizedCandidateUrl);
    candidates = [
      {
        url: normalizedCandidateUrl,
        ...(redirectedFromUrl ? { redirectedFromUrl } : {}),
        title: coercedTitle || normalizedCandidateUrl,
        ...(streamLabel ? { streamLabel } : {}),
        format,
        type: format,
        siteUrl: result.link,
        ...(result.blogrollUrl ? { blogrollUrl: result.blogrollUrl } : {}),
        description: coerceText(result.description) || undefined,
        useProxy,
        autoEnabledProxy,
        hasStreamTitle: false,
        fetchResult: result,
        usedSensitiveAuthHeaders: Boolean(
          hasSensitiveAuthHeaders &&
          (authorizedCrossOriginTarget ||
            isSameHttpOrigin(normalizedCandidateUrl, url)),
        ),
      },
    ];
  }

  const primary = candidates[0];
  const usedHtmlDiscovery = Boolean(result.discoveredFeeds);
  if (
    discoverFallbackIcon &&
    !usedHtmlDiscovery &&
    !primary.fetchResult.imageUrl &&
    !overallDeadline.aborted
  ) {
    primary.fetchResult = await withFallbackIcon(primary.fetchResult, {
      feedUrl: primary.url,
      proxyBaseUrl: primary.useProxy ? effectiveProxyBaseUrl : undefined,
      userAgent,
      deadline: overallDeadline,
    });
  }
  const primaryFeedTitle = coerceText(primary.fetchResult.title);
  const discoveredBlogrollUrl =
    primary.blogrollUrl ??
    candidates.find((candidate) => candidate.blogrollUrl)?.blogrollUrl ??
    result.blogrollUrl;
  return {
    ok: true,
    sourceType: 'rss',
    normalizedUrl: primary.url,
    sourceMetadata: '{}',
    useProxy: primary.useProxy,
    autoEnabledProxy: primary.autoEnabledProxy,
    fetchResult: primary.fetchResult,
    defaultTitle: primary.hasStreamTitle
      ? primary.title
      : primaryFeedTitle ||
        (primary.title !== primary.url ? primary.title : ''),
    format: primary.format,
    ...(discoveredBlogrollUrl ? { blogrollUrl: discoveredBlogrollUrl } : {}),
    candidates,
    usedHtmlDiscovery,
  };
}
