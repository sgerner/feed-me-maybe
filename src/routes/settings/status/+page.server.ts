import type { PageServerLoad } from './$types';
import { extractPendingRedirectTargetUrl } from '#lib/redirect-banner.ts';
import { getDb } from '#lib/server/db/index.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import { redactSecrets } from '#lib/server/ai/redact.ts';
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
import {
  sqlCrawlJobArticleIdExpr,
  sqlRetryableFailedCrawlWhereClause,
} from '#lib/server/feed/crawl-eligibility.ts';
import { sanitizeErrorDetails } from '#lib/server/logging.ts';
import { getWebhooks } from '#lib/server/webhooks.ts';

const JOB_TYPE_LABELS: Record<string, string> = {
  feed_fetch: 'Feed fetch',
  article_crawl: 'Full-text crawl',
  ai_process: 'AI enrichment',
  jev_process: 'Article ranking',
  webhook_deliver: 'Webhook delivery',
};

function formatErrorDiagnosticValue(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((item) =>
        item === null || item === undefined
          ? 'none'
          : typeof item === 'object'
            ? '[item]'
            : String(item),
      )
      .join(', ');
  }
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${k}: ${formatErrorDiagnosticValue(v)}`)
      .join(', ');
  }
  return String(value);
}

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
    db
      .prepare(
        `SELECT COUNT(*) as c FROM feeds WHERE ${excludeSavedPagesFeedSql(undefined, db)}`,
      )
      .get() as { c: number }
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

  const credentialFeedRows = db
    .prepare(
      `SELECT id, title, enabled, poll_suspended_reason, auth_password, cookie_header, custom_headers
       FROM feeds
       WHERE COALESCE(auth_password, '') != ''
          OR COALESCE(cookie_header, '') != ''
          OR COALESCE(custom_headers, '') != ''
       ORDER BY updated_at DESC, id`,
    )
    .all() as Array<{
    id: string;
    title: string | null;
    enabled: number;
    poll_suspended_reason: string | null;
    auth_password: string | null;
    cookie_header: string | null;
    custom_headers: string | null;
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
        custom_headers_unreadable: inspected.customHeadersUnreadable,
        error: inspected.unreadableError || '',
      },
    ];
  });
  const unreadableFeedIds = unreadableCredentialFeeds.map((row) => row.id);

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
         ON a.id = ${sqlCrawlJobArticleIdExpr('j')}
       JOIN feeds f ON f.id = a.feed_id
       WHERE ${sqlRetryableFailedCrawlWhereClause({
         jobAlias: 'j',
         articleAlias: 'a',
         feedAlias: 'f',
         includePermanent: true,
         excludeFeedCount: unreadableFeedIds.length,
       })}`,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, ...unreadableFeedIds) as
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
        errorMessage: row.error_message ? redactSecrets(row.error_message) : '',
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
  const jevErrors = (
    db
      .prepare(
        `SELECT id, title, jev_error, jev_processed_at
       FROM articles
       WHERE jev_error != ''
       ORDER BY jev_processed_at DESC, id DESC
       LIMIT 10`,
      )
      .all() as Array<{
      id: string;
      title: string;
      jev_error: string;
      jev_processed_at: number | null;
    }>
  ).map((row) => ({
    ...row,
    jev_error:
      typeof row.jev_error === 'string' && row.jev_error
        ? redactSecrets(row.jev_error)
        : '',
  }));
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
  const jevJobGroups = db
    .prepare(
      `
      SELECT status, COUNT(*) AS count FROM jobs
      WHERE type = 'jev_process' GROUP BY status
    `,
    )
    .all() as Array<{ status: string; count: number }>;
  const retryableJevRow = db
    .prepare(
      `SELECT COUNT(*) AS retryable_count
       FROM articles a INDEXED BY idx_articles_visible_order
       JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
         AND a.cleared_at IS NULL
         AND a.hidden = 0
         AND a.rejected = 0
         AND a.thumbs_down = 0
         AND (a.jev_score IS NULL OR a.jev_error != '')
         AND (
           (a.jev_score IS NULL AND a.jev_error != '')
           OR EXISTS (
             SELECT 1 FROM jobs j
             WHERE j.type = ?
               AND j.status = 'failed'
               AND CASE WHEN json_valid(j.payload) = 1
                        THEN json_extract(j.payload, '$.articleId') END = +a.id
           )
         )
         AND NOT EXISTS (
           SELECT 1 FROM jobs active
           WHERE active.type = ?
             AND active.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(active.payload) = 1
                      THEN json_extract(active.payload, '$.articleId') END = +a.id
         )`,
    )
    .get(JEV_PROCESS_JOB_TYPE, JEV_PROCESS_JOB_TYPE) as
    { retryable_count?: number | null } | undefined;
  const fallbackFailedJevCount =
    (jevJobGroups.find((group) => group.status === 'failed')?.count ?? 0) ||
    jevErrors.length;
  const retryableJevCount =
    typeof retryableJevRow?.retryable_count === 'number' &&
    Number.isFinite(retryableJevRow.retryable_count)
      ? retryableJevRow.retryable_count
      : fallbackFailedJevCount;
  const jevRecentJobRows = db
    .prepare(
      `
      SELECT j.id, j.status, j.attempts, j.max_attempts, j.scheduled_at,
             j.error_message, a.id AS article_id, a.title AS article_title
      FROM (
        SELECT id, status, attempts, max_attempts, scheduled_at, error_message, payload, created_at
        FROM jobs WHERE type = 'jev_process'
        ORDER BY created_at DESC, id DESC LIMIT 10
      ) j
      LEFT JOIN articles a
        ON a.id = CASE WHEN json_valid(j.payload) = 1
                       THEN json_extract(j.payload, '$.articleId') END
      ORDER BY j.created_at DESC, j.id DESC
    `,
    )
    .all() as Array<{
    id: string;
    status: string;
    attempts: number;
    max_attempts: number;
    scheduled_at: number | null;
    error_message: string | null;
    article_id?: string | null;
    article_title?: string | null;
  }>;
  const jev = {
    configured: isJevConfigured(),
    activeProvider: rankingProvider,
    activeProviderConfigured: isRankingProviderConfigured(rankingProvider),
    subqConfigured: isSubqConfigured(),
    cooldownUntil: jevCooldownUntil,
    oldestQueuedJobAt: jevOldestQueuedJobAt,
    retryableFailedCount: retryableJevCount,
    errors: jevErrors,
    ...(db
      .prepare(
        `
      SELECT total, total - missing AS scored, missing
      FROM (
        SELECT (SELECT COUNT(*) FROM articles) AS total,
               (SELECT COUNT(*) FROM articles WHERE jev_score IS NULL) AS missing
      )
    `,
      )
      .get() as { total: number; scored: number; missing: number | null }),
    jobs: jevJobGroups,
    recentJobs: jevRecentJobRows.map((row) => ({
      id: row.id,
      status: row.status,
      attempts: row.attempts,
      max_attempts: row.max_attempts,
      scheduled_at: row.scheduled_at,
      error_message:
        typeof row.error_message === 'string' && row.error_message
          ? redactSecrets(row.error_message)
          : row.error_message,
      ...(row.article_id !== undefined
        ? {
            article_id: row.article_id,
            article_title: row.article_title ?? null,
          }
        : {}),
    })),
  };
  const failingFeeds = (
    db
      .prepare(
        `SELECT id, title, last_error, error_count, last_http_status
     FROM feeds
     WHERE enabled = 1
       AND COALESCE(poll_suspended_reason, '') = ''
       AND (error_count > 0 OR last_fetch_status = 'error')
       AND ${excludeSavedPagesFeedSql(undefined, db)}
     ORDER BY error_count DESC, id LIMIT 25`,
      )
      .all() as Array<{
      id: string;
      title: string;
      last_error: string;
      error_count: number;
      last_http_status: number | null;
    }>
  ).map((row) => ({
    ...row,
    last_error:
      typeof row.last_error === 'string' && row.last_error
        ? redactSecrets(row.last_error)
        : row.last_error,
  }));
  const rawSuspendedFeeds = db
    .prepare(
      `SELECT id, title, url, last_error, error_count, poll_suspended_reason, last_http_status, redirected_from_url, source_metadata
     FROM feeds
     WHERE enabled = 1
       AND COALESCE(poll_suspended_reason, '') != ''
       AND ${excludeSavedPagesFeedSql(undefined, db)}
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
    source_metadata?: string | null;
  }>;
  const suspendedTargetUrls = Array.from(
    new Set(
      rawSuspendedFeeds
        .map((row) =>
          extractPendingRedirectTargetUrl(row.source_metadata, row.last_error),
        )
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
    const redirectTargetUrl = extractPendingRedirectTargetUrl(
      row.source_metadata,
      row.last_error,
    );
    const collidingFeed = redirectTargetUrl
      ? ((collidingFeedsByUrl.get(redirectTargetUrl) ?? []).find(
          (candidate) => candidate.id !== row.id,
        ) ?? null)
      : null;
    return {
      id: row.id,
      title: row.title,
      url:
        typeof row.url === 'string' && row.url
          ? redactUrlCredentials(row.url)
          : row.url,
      last_error:
        typeof row.last_error === 'string' && row.last_error
          ? redactSecrets(row.last_error)
          : row.last_error,
      error_count: row.error_count,
      poll_suspended_reason: row.poll_suspended_reason,
      last_http_status: row.last_http_status,
      redirected_from_url:
        typeof row.redirected_from_url === 'string' && row.redirected_from_url
          ? redactUrlCredentials(row.redirected_from_url)
          : row.redirected_from_url,
      redirect_target_url: redirectTargetUrl
        ? redactUrlCredentials(redirectTargetUrl)
        : null,
      colliding_feed: collidingFeed,
    };
  });
  const recentJobs = (
    db
      .prepare(
        `SELECT l.id, l.feed_id, f.title AS feed_title,
                l.status, l.articles_found, l.articles_new,
                l.error_message, l.started_at, l.completed_at, l.created_at
         FROM feed_fetch_logs l
         LEFT JOIN feeds f ON f.id = l.feed_id
         ORDER BY l.created_at DESC, l.rowid DESC LIMIT 10`,
      )
      .all() as Array<{
      error_message?: string | null;
      [key: string]: unknown;
    }>
  ).map((row) => ({
    ...row,
    ...(typeof row.error_message === 'string' && row.error_message
      ? { error_message: redactSecrets(row.error_message) }
      : {}),
  }));
  const rawRecentErrors = (
    db
      .prepare(
        `SELECT id, source, message, details, path, method, created_at
         FROM app_error_logs
         ORDER BY created_at DESC, rowid DESC LIMIT 10`,
      )
      .all() as Array<{
      id?: string | number;
      source?: string;
      message?: string;
      details?: string | null;
      path?: string | null;
      method?: string | null;
      created_at?: number;
      [key: string]: unknown;
    }>
  ).map((row) => ({
    ...row,
    message: typeof row.message === 'string' ? redactSecrets(row.message) : '',
    ...(typeof row.path === 'string' && row.path
      ? { path: redactSecrets(row.path) }
      : {}),
    details: sanitizeErrorDetails(parseDetails(row.details)),
  }));

  const errorFeedIds = new Set<string>();
  const errorArticleIds = new Set<string>();
  const errorWebhookIds = new Set<string>();
  for (const row of rawRecentErrors) {
    const d = row.details;
    if (typeof d.feedId === 'string' && d.feedId.trim()) {
      errorFeedIds.add(d.feedId.trim());
    }
    if (typeof d.articleId === 'string' && d.articleId.trim()) {
      errorArticleIds.add(d.articleId.trim());
    } else if (Array.isArray(d.articleIds)) {
      const firstId = d.articleIds.find(
        (val): val is string => typeof val === 'string' && val.trim() !== '',
      );
      if (firstId) errorArticleIds.add(firstId.trim());
    }
    if (typeof d.webhookId === 'string' && d.webhookId.trim()) {
      errorWebhookIds.add(d.webhookId.trim());
    }
  }

  const errorFeedTitleById = new Map<string, string>();
  if (errorFeedIds.size > 0) {
    const ids = [...errorFeedIds];
    const rows = db
      .prepare(
        `SELECT id, title FROM feeds WHERE id IN (${ids.map(() => '?').join(', ')})`,
      )
      .all(...ids) as Array<{ id: string; title: string | null }>;
    for (const feed of rows) {
      errorFeedTitleById.set(feed.id, feed.title || 'Untitled feed');
    }
  }

  const errorArticleTitleById = new Map<string, string>();
  if (errorArticleIds.size > 0) {
    const ids = [...errorArticleIds];
    const rows = db
      .prepare(
        `SELECT id, title FROM articles WHERE id IN (${ids.map(() => '?').join(', ')})`,
      )
      .all(...ids) as Array<{ id: string; title: string | null }>;
    for (const article of rows) {
      errorArticleTitleById.set(
        article.id,
        article.title || 'Untitled article',
      );
    }
  }

  const errorWebhookNameById = new Map<string, string>();
  if (errorWebhookIds.size > 0) {
    const ids = [...errorWebhookIds];
    const rows = db
      .prepare(
        `SELECT id, name FROM webhooks WHERE id IN (${ids.map(() => '?').join(', ')})`,
      )
      .all(...ids) as Array<{ id: string; name: string | null }>;
    for (const hook of rows) {
      errorWebhookNameById.set(hook.id, hook.name || 'Untitled webhook');
    }
  }

  const recentErrors = rawRecentErrors.map((row) => {
    const d = row.details;
    const rawFeedId =
      typeof d.feedId === 'string' && d.feedId.trim() ? d.feedId.trim() : null;
    const rawArticleId =
      typeof d.articleId === 'string' && d.articleId.trim()
        ? d.articleId.trim()
        : Array.isArray(d.articleIds)
          ? (d.articleIds
              .find(
                (val): val is string =>
                  typeof val === 'string' && val.trim() !== '',
              )
              ?.trim() ?? null)
          : null;
    const rawWebhookId =
      typeof d.webhookId === 'string' && d.webhookId.trim()
        ? d.webhookId.trim()
        : null;

    const badges: string[] = [];
    const rawHttpStatus =
      typeof d.httpStatus === 'number' && Number.isFinite(d.httpStatus)
        ? d.httpStatus
        : typeof d.statusCode === 'number' && Number.isFinite(d.statusCode)
          ? d.statusCode
          : typeof d.responseStatus === 'number' &&
              Number.isFinite(d.responseStatus)
            ? d.responseStatus
            : typeof d.status === 'number' && Number.isFinite(d.status)
              ? d.status
              : null;
    if (rawHttpStatus !== null) {
      badges.push(`HTTP ${rawHttpStatus}`);
    }
    if (typeof d.jobType === 'string' && d.jobType.trim()) {
      badges.push(JOB_TYPE_LABELS[d.jobType] || d.jobType);
    }
    const rawAttempts =
      typeof d.attempts === 'number' && Number.isFinite(d.attempts)
        ? d.attempts
        : typeof d.attempt === 'number' && Number.isFinite(d.attempt)
          ? d.attempt
          : null;
    if (rawAttempts !== null) {
      badges.push(
        `${rawAttempts} ${rawAttempts === 1 ? 'attempt' : 'attempts'}`,
      );
    }
    if (typeof d.event === 'string' && d.event.trim()) {
      badges.push(d.event.replace(/[._]+/g, ' '));
    }
    if (
      typeof d.errorName === 'string' &&
      d.errorName.trim() &&
      d.errorName !== 'Error'
    ) {
      badges.push(d.errorName);
    }

    const diagnostics = Object.entries(d).map(([key, val]) => ({
      key,
      value: formatErrorDiagnosticValue(val),
    }));

    return {
      ...row,
      context: {
        feed: rawFeedId
          ? {
              id: rawFeedId,
              title: errorFeedTitleById.get(rawFeedId) || 'Untitled feed',
              linked: errorFeedTitleById.has(rawFeedId),
            }
          : null,
        article: rawArticleId
          ? {
              id: rawArticleId,
              title:
                errorArticleTitleById.get(rawArticleId) || 'Untitled article',
              linked: errorArticleTitleById.has(rawArticleId),
            }
          : null,
        webhook: rawWebhookId
          ? {
              id: rawWebhookId,
              name:
                errorWebhookNameById.get(rawWebhookId) || 'Untitled webhook',
              linked: errorWebhookNameById.has(rawWebhookId),
            }
          : null,
        badges,
        diagnostics,
      },
    };
  });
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
        errorMessage:
          typeof failure.message === 'string' && failure.message
            ? redactSecrets(failure.message)
            : failure.message,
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
