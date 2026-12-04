import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  isJevConfigured,
  isRankingProviderConfigured,
  isSubqConfigured,
} from '#lib/server/ai/jev.ts';
import { getRankingProvider } from '#lib/server/ranking-provider.ts';
import {
  AI_PROCESS_JOB_TYPE,
  ARTICLE_CRAWL_JOB_TYPE,
  ARTICLE_CRAWL_LEASE_MS,
  getProviderCooldown,
  JEV_PROCESS_JOB_TYPE,
} from '#lib/server/feed/job-queue.ts';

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
         AND COALESCE(
           CASE WHEN json_valid(j.result) = 1
                THEN json_extract(j.result, '$.ssrfBlocked') END,
           0
         ) != 1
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
  const activeCrawlLeaseRows = db
    .prepare(
      `SELECT
         j.id,
         j.payload,
         j.attempts,
         j.max_attempts,
         j.started_at,
         j.created_at,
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
         AND j.status = 'processing'
       ORDER BY COALESCE(j.started_at, j.created_at) ASC, j.id ASC
       LIMIT 10`,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE) as Array<{
    id: string;
    payload: string | null;
    attempts: number;
    max_attempts: number;
    started_at: number | null;
    created_at: number;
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
    activeLeases: activeCrawlLeaseRows.map((row) => {
      const payload = parseDetails(row.payload);
      const startedAt =
        typeof row.started_at === 'number' && Number.isFinite(row.started_at)
          ? row.started_at
          : null;
      return {
        id: row.id,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        startedAt,
        leaseExpiresAt:
          startedAt !== null ? startedAt + ARTICLE_CRAWL_LEASE_MS : null,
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
  const jev = {
    configured: isJevConfigured(),
    activeProvider: rankingProvider,
    activeProviderConfigured: isRankingProviderConfigured(rankingProvider),
    subqConfigured: isSubqConfigured(),
    cooldownUntil: jevCooldownUntil,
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
      `SELECT id, title, last_error, error_count
     FROM feeds WHERE enabled = 1 AND error_count > 0
     ORDER BY error_count DESC, id LIMIT 25`,
    )
    .all() as Array<{
    id: string;
    title: string;
    last_error: string;
    error_count: number;
  }>;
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

  return {
    feedCount,
    articleCount,
    jobCount,
    oldestQueuedJobAt,
    aiCooldownUntil,
    crawl,
    recentJobs,
    recentErrors,
    jev,
    failingFeeds,
  };
};
