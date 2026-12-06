import type { PageServerLoad } from './$types';
import { extractRedirectTargetUrlFromError } from '#lib/redirect-banner.ts';
import { getDb } from '#lib/server/db/index.ts';
import { inspectStoredFeedSecrets } from '#lib/server/feed-auth.ts';
import { redactUrlCredentials } from '#lib/server/opml.ts';
import {
  isJevConfigured,
  isRankingProviderConfigured,
  isSubqConfigured,
} from '#lib/server/ai/jev.ts';
import { getRankingProvider } from '#lib/server/ranking-provider.ts';
import {
  AI_PROCESS_JOB_TYPE,
  ARTICLE_CRAWL_JOB_TYPE,
  getProviderCooldown,
  JEV_PROCESS_JOB_TYPE,
  WEBHOOK_DELIVER_JOB_TYPE,
} from '#lib/server/feed/job-queue.ts';
import { getWebhooks } from '#lib/server/webhooks.ts';

function parseDetails(
  value: string | null | undefined,
): Record<string, unknown> {
  if (!value) return {};
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.sessionId) return {};
  const db = getDb();

  const feedCount = (
    db.prepare('SELECT COUNT(*) as c FROM feeds').get() as { c: number }
  ).c;
  const articleCount = (
    db.prepare('SELECT COUNT(*) as c FROM articles').get() as { c: number }
  ).c;
  const rankingProvider = getRankingProvider();
  const now = Date.now();
  const jobCount = (
    db
      .prepare(
        "SELECT COUNT(*) as c FROM jobs WHERE status = 'queued' OR status = 'processing'",
      )
      .get() as { c: number }
  ).c;
  const oldestQueuedRow = db
    .prepare(
      "SELECT MIN(created_at) AS oldest FROM jobs WHERE status IN ('queued')",
    )
    .get() as { oldest?: number | null } | undefined;
  const oldestQueuedJobAt =
    typeof oldestQueuedRow?.oldest === 'number' &&
    Number.isFinite(oldestQueuedRow.oldest)
      ? oldestQueuedRow.oldest
      : null;
  const aiCooldownRaw = getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now);
  const jevCooldownRaw = getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, now);
  const aiCooldownUntil = aiCooldownRaw > now ? aiCooldownRaw : null;
  const jevCooldownUntil = jevCooldownRaw > now ? jevCooldownRaw : null;

  const crawlCountsRow = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
         COALESCE(SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END), 0) AS processing,
         COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS completed,
         COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed
       FROM jobs
       WHERE type = 'article_crawl'`,
    )
    .get() as
    | {
        queued: number;
        processing: number;
        completed: number;
        failed: number;
      }
    | undefined;
  const retryableCrawlRow = db
    .prepare(
      `SELECT COUNT(DISTINCT a.id) AS count
       FROM jobs j
       JOIN articles a
         ON a.id = CASE WHEN json_valid(j.payload) = 1 THEN json_extract(j.payload, '$.articleId') END
       JOIN feeds f ON f.id = a.feed_id
       WHERE j.type = ?
         AND j.status = 'failed'
         AND f.enabled = 1
         AND (COALESCE(f.fetch_full_text, 0) = 1 OR COALESCE(TRIM(f.css_selector), '') != '')
         AND COALESCE(a.read, 0) = 0
         AND COALESCE(a.hidden, 0) = 0
         AND COALESCE(a.rejected, 0) = 0
         AND COALESCE(a.thumbs_down, 0) = 0
         AND a.cleared_at IS NULL
         AND (COALESCE(a.saved, 0) = 0 OR COALESCE(a.body_origin, 'empty') IN ('empty', 'summary'))
         AND COALESCE(a.body_origin, 'empty') != 'crawled'
         AND (
           COALESCE(a.body_origin, 'empty') IN ('empty', 'summary')
           OR COALESCE(TRIM(f.css_selector), '') != ''
         )
         AND NOT EXISTS (
           SELECT 1 FROM jobs active
           WHERE active.type = ?
             AND active.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(active.payload) = 1
                      THEN json_extract(active.payload, '$.articleId') END = a.id
         )`,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, ARTICLE_CRAWL_JOB_TYPE) as
    { count?: number | null } | undefined;
  const recentCrawlFailureRows = db
    .prepare(
      `SELECT
         j.id,
         j.status,
         j.payload,
         j.result,
         j.attempts,
         j.max_attempts,
         j.scheduled_at,
         j.completed_at,
         j.created_at,
         j.error_message,
         a.id AS article_id,
         a.title AS article_title,
         f.id AS feed_id,
         f.title AS feed_title
       FROM jobs j
       LEFT JOIN articles a
         ON a.id = CASE WHEN json_valid(j.payload) = 1 THEN json_extract(j.payload, '$.articleId') END
       LEFT JOIN feeds f
         ON f.id = COALESCE(
           a.feed_id,
           CASE WHEN json_valid(j.payload) = 1 THEN json_extract(j.payload, '$.feedId') END
         )
       WHERE j.type = ?
         AND (
           j.status = 'failed'
           OR (j.status = 'queued' AND COALESCE(j.attempts, 0) > 0 AND COALESCE(j.error_message, '') != '')
         )
       ORDER BY COALESCE(j.completed_at, j.created_at) DESC, j.id DESC
       LIMIT 10`,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE) as Array<{
    id: string;
    status: string;
    payload: string | null;
    result: string | null;
    attempts: number;
    max_attempts: number;
    scheduled_at: number | null;
    completed_at: number | null;
    created_at: number;
    error_message: string | null;
    article_id: string | null;
    article_title: string | null;
    feed_id: string | null;
    feed_title: string | null;
  }>;
  const crawl = {
    counts: {
      queued: Number(crawlCountsRow?.queued || 0),
      processing: Number(crawlCountsRow?.processing || 0),
      completed: Number(crawlCountsRow?.completed || 0),
      failed: Number(crawlCountsRow?.failed || 0),
    },
    retryableFailedCount: Number(retryableCrawlRow?.count || 0),
    recentFailures: recentCrawlFailureRows.map((row) => {
      const payload = parseDetails(row.payload);
      const resultDetails = parseDetails(row.result);
      const rawStatus = resultDetails.httpStatus ?? payload.httpStatus;
      const httpStatus =
        typeof rawStatus === 'number' && Number.isFinite(rawStatus)
          ? rawStatus
          : null;
      const rawRetryable = resultDetails.retryable ?? payload.retryable;
      const retryable = typeof rawRetryable === 'boolean' ? rawRetryable : null;
      const rawCooldown = resultDetails.cooldownUntil ?? payload.cooldownUntil;
      const cooldownUntil =
        typeof rawCooldown === 'number' &&
        Number.isFinite(rawCooldown) &&
        rawCooldown > now
          ? rawCooldown
          : null;
      return {
        id: row.id,
        status: row.status,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        scheduledAt: row.scheduled_at,
        completedAt: row.completed_at,
        createdAt: row.created_at,
        errorMessage: row.error_message || '',
        httpStatus,
        retryable,
        cooldownUntil,
        articleId:
          row.article_id ||
          (typeof payload.articleId === 'string' ? payload.articleId : null),
        articleTitle: row.article_title || null,
        feedId:
          row.feed_id ||
          (typeof payload.feedId === 'string' ? payload.feedId : null),
        feedTitle: row.feed_title || null,
      };
    }),
  };
  const jevErrors = db
    .prepare(
      `SELECT id, title, jev_error, jev_processed_at
       FROM articles
       WHERE COALESCE(jev_error, '') != ''
       ORDER BY jev_processed_at DESC, id DESC
       LIMIT 10`,
    )
    .all() as Array<{
    id: string;
    title: string;
    jev_error: string;
    jev_processed_at: number | null;
  }>;
  const jevOldestQueuedRow = db
    .prepare(
      "SELECT MIN(created_at) AS oldest FROM jobs WHERE type = 'jev_process' AND status IN ('queued')",
    )
    .get() as { oldest?: number | null } | undefined;
  const jevOldestQueuedJobAt =
    typeof jevOldestQueuedRow?.oldest === 'number' &&
    Number.isFinite(jevOldestQueuedRow.oldest)
      ? jevOldestQueuedRow.oldest
      : null;
  const jev = {
    configured: isJevConfigured(),
    activeProvider: rankingProvider,
    activeProviderConfigured: isRankingProviderConfigured(rankingProvider),
    subqConfigured: isSubqConfigured(),
    cooldownUntil: jevCooldownUntil,
    oldestQueuedJobAt: jevOldestQueuedJobAt,
    errors: jevErrors,
    ...(db
      .prepare(
        `
      SELECT COUNT(*) AS total,
        COUNT(jev_score) AS scored,
        SUM(CASE WHEN jev_score IS NULL THEN 1 ELSE 0 END) AS missing
      FROM articles
    `,
      )
      .get() as { total: number; scored: number; missing: number | null }),
    jobs: db
      .prepare(
        `
      SELECT status, COUNT(*) AS count FROM jobs
      WHERE type = 'jev_process' GROUP BY status
    `,
      )
      .all() as Array<{ status: string; count: number }>,
    recentJobs: db
      .prepare(
        `
      SELECT id, status, attempts, max_attempts, scheduled_at, error_message
      FROM jobs WHERE type = 'jev_process'
      ORDER BY created_at DESC, id DESC LIMIT 10
    `,
      )
      .all() as Array<{
      id: string;
      status: string;
      attempts: number;
      max_attempts: number;
      scheduled_at: number | null;
      error_message: string | null;
    }>,
  };
  const failingFeeds = db
    .prepare(
      `SELECT id, title, last_error, error_count, last_http_status
     FROM feeds
     WHERE enabled = 1
       AND COALESCE(poll_suspended_reason, '') = ''
       AND (error_count > 0 OR last_fetch_status = 'error')
     ORDER BY error_count DESC, id LIMIT 25`,
    )
    .all() as Array<{
    id: string;
    title: string;
    last_error: string;
    error_count: number;
    last_http_status: number | null;
  }>;
  const rawSuspendedFeeds = db
    .prepare(
      `SELECT id, title, url, last_error, error_count, poll_suspended_reason, last_http_status, redirected_from_url
     FROM feeds
     WHERE enabled = 1
       AND COALESCE(poll_suspended_reason, '') != ''
     ORDER BY updated_at DESC, id LIMIT 25`,
    )
    .all() as Array<{
    id: string;
    title: string;
    url: string;
    last_error: string;
    error_count: number;
    poll_suspended_reason: string;
    last_http_status: number | null;
    redirected_from_url: string | null;
  }>;
  const suspendedTargetUrls = Array.from(
    new Set(
      rawSuspendedFeeds
        .map((row) => extractRedirectTargetUrlFromError(row.last_error))
        .filter((value): value is string => Boolean(value)),
    ),
  );
  const collidingFeedsByUrl = new Map<
    string,
    Array<{ id: string; title: string; url: string }>
  >();
  if (suspendedTargetUrls.length > 0) {
    const targetPlaceholders = suspendedTargetUrls.map(() => '?').join(', ');
    const matchingFeeds = db
      .prepare(
        `SELECT id, title, url, redirected_from_url
         FROM feeds
         WHERE url IN (${targetPlaceholders})
            OR redirected_from_url IN (${targetPlaceholders})
         ORDER BY id ASC`,
      )
      .all(...suspendedTargetUrls, ...suspendedTargetUrls) as Array<{
      id: string;
      title: string | null;
      url: string;
      redirected_from_url?: string | null;
    }>;
    for (const match of Array.isArray(matchingFeeds) ? matchingFeeds : []) {
      const cleanUrl = redactUrlCredentials(match.url);
      const entry = {
        id: match.id,
        title: match.title || cleanUrl,
        url: cleanUrl,
      };
      const urlList = collidingFeedsByUrl.get(match.url) ?? [];
      urlList.push(entry);
      collidingFeedsByUrl.set(match.url, urlList);
      if (
        match.redirected_from_url &&
        match.redirected_from_url !== match.url
      ) {
        const redirList =
          collidingFeedsByUrl.get(match.redirected_from_url) ?? [];
        redirList.push(entry);
        collidingFeedsByUrl.set(match.redirected_from_url, redirList);
      }
    }
  }
  const suspendedFeeds = rawSuspendedFeeds.map((row) => {
    const redirectTargetUrl = extractRedirectTargetUrlFromError(row.last_error);
    const collidingFeed = redirectTargetUrl
      ? ((collidingFeedsByUrl.get(redirectTargetUrl) ?? []).find(
          (candidate) => candidate.id !== row.id,
        ) ?? null)
      : null;
    return {
      ...row,
      redirect_target_url: redirectTargetUrl,
      colliding_feed: collidingFeed,
    };
  });
  const credentialFeedRows = db
    .prepare(
      `SELECT id, title, enabled, poll_suspended_reason, auth_password, cookie_header
       FROM feeds
       WHERE COALESCE(auth_password, '') != '' OR COALESCE(cookie_header, '') != ''
       ORDER BY updated_at DESC, id`,
    )
    .all() as Array<{
    id: string;
    title: string | null;
    enabled: number;
    poll_suspended_reason: string | null;
    auth_password: string | null;
    cookie_header: string | null;
  }>;
  const unreadableCredentialFeeds = credentialFeedRows.flatMap((row) => {
    const inspected = inspectStoredFeedSecrets(row);
    if (!inspected.hasUnreadableSecret) return [];
    return [
      {
        id: row.id,
        title: row.title || '',
        enabled: Boolean(row.enabled),
        poll_suspended_reason: row.poll_suspended_reason || null,
        auth_password_unreadable: inspected.authPasswordUnreadable,
        cookie_header_unreadable: inspected.cookieHeaderUnreadable,
        error: inspected.unreadableError || '',
      },
    ];
  });
  const recentJobs = db
    .prepare(
      `SELECT id, feed_id, status, articles_found, articles_new,
              error_message, started_at, completed_at, created_at
       FROM feed_fetch_logs
       ORDER BY created_at DESC, rowid DESC LIMIT 10`,
    )
    .all();
  const recentErrors = (
    db
      .prepare(
        `SELECT id, source, message, details, path, method, created_at
         FROM app_error_logs
         ORDER BY created_at DESC, rowid DESC LIMIT 10`,
      )
      .all() as Array<{ details?: string | null; [key: string]: unknown }>
  ).map((row) => ({
    ...row,
    details: parseDetails(row.details),
  }));
  const webhookCountsRow = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
         COALESCE(SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END), 0) AS processing,
         COALESCE(SUM(CASE WHEN status = 'retrying' THEN 1 ELSE 0 END), 0) AS retrying,
         COALESCE(SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END), 0) AS delivered,
         COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed
       FROM webhook_deliveries`,
    )
    .get() as
    | {
        queued: number;
        processing: number;
        retrying: number;
        delivered: number;
        failed: number;
      }
    | undefined;
  const webhookOldestQueuedRow = db
    .prepare(
      "SELECT MIN(created_at) AS oldest FROM jobs WHERE type = ? AND status IN ('queued')",
    )
    .get(WEBHOOK_DELIVER_JOB_TYPE) as { oldest?: number | null } | undefined;
  const webhookOldestQueuedJobAt =
    typeof webhookOldestQueuedRow?.oldest === 'number' &&
    Number.isFinite(webhookOldestQueuedRow.oldest)
      ? webhookOldestQueuedRow.oldest
      : null;
  const activeWebhookFailures = getWebhooks(db)
    .filter((hook) => Boolean(hook.enabled) && hook.last_failure !== null)
    .map((hook) => {
      const failure = hook.last_failure!;
      return {
        id: hook.id,
        name: hook.name,
        status: failure.status === 'retrying' ? 'retrying' : 'failed',
        attempts:
          typeof failure.attempts === 'number' ? failure.attempts : null,
        maxAttempts:
          typeof failure.maxAttempts === 'number' ? failure.maxAttempts : null,
        responseStatus:
          typeof failure.responseStatus === 'number'
            ? failure.responseStatus
            : null,
        nextRetryAt:
          typeof failure.nextRetryAt === 'number' ? failure.nextRetryAt : null,
        event: failure.event ?? null,
        errorMessage: failure.message,
        failedAt: failure.failedAt,
      };
    });
  const webhooks = {
    counts: {
      queued: Number(webhookCountsRow?.queued || 0),
      processing: Number(webhookCountsRow?.processing || 0),
      retrying: Number(webhookCountsRow?.retrying || 0),
      delivered: Number(webhookCountsRow?.delivered || 0),
      failed: Number(webhookCountsRow?.failed || 0),
    },
    oldestQueuedJobAt: webhookOldestQueuedJobAt,
    activeFailures: activeWebhookFailures,
  };

  return {
    feedCount,
    articleCount,
    jobCount,
    oldestQueuedJobAt,
    aiCooldownUntil,
    crawl,
    webhooks,
    recentJobs,
    recentErrors,
    jev,
    failingFeeds,
    suspendedFeeds,
    unreadableCredentialFeeds,
  };
};
