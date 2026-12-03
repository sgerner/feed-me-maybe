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

  const crawlJobsByStatus = db
    .prepare(
      `
      SELECT status, COUNT(*) AS count FROM jobs
      WHERE type = ? GROUP BY status
    `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE) as Array<{ status: string; count: number }>;
  const countByCrawlStatus = (status: string) =>
    Number(
      crawlJobsByStatus.find((group) => group.status === status)?.count ?? 0,
    );
  const queuedCount = countByCrawlStatus('queued');
  const processingCount = countByCrawlStatus('processing');
  const completedCount = countByCrawlStatus('completed');
  const failedCount = countByCrawlStatus('failed');
  const retryableFailedRow = db
    .prepare(
      `
      SELECT COUNT(DISTINCT a.id) AS count
      FROM jobs j
      JOIN articles a ON a.id = CASE
        WHEN json_valid(j.payload) = 1
        THEN json_extract(j.payload, '$.articleId')
      END
      JOIN feeds f ON f.id = a.feed_id
      WHERE j.type = ?
        AND j.status = 'failed'
        AND f.enabled = 1
        AND COALESCE(f.fetch_full_text, 0) = 1
        AND a.cleared_at IS NULL
        AND COALESCE(a.hidden, 0) = 0
        AND COALESCE(a.rejected, 0) = 0
        AND COALESCE(a.thumbs_down, 0) = 0
        AND NOT (COALESCE(a.saved, 0) = 1 AND length(COALESCE(a.content, '')) > 0)
        AND NOT EXISTS (
          SELECT 1 FROM jobs active
          WHERE active.type = ?
            AND active.status IN ('queued', 'processing')
            AND CASE WHEN json_valid(active.payload) = 1
                     THEN json_extract(active.payload, '$.articleId') END = +a.id
        )
        AND CASE WHEN json_valid(j.result) = 1
                 THEN COALESCE(json_extract(j.result, '$.ssrfBlocked'), 0)
                 ELSE 0 END = 0
    `,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, ARTICLE_CRAWL_JOB_TYPE) as
    { count: number } | undefined;
  const retryableFailedCount = Number(retryableFailedRow?.count || 0);
  const activeCrawlLeases = (
    db
      .prepare(
        `
        SELECT j.id,
               CASE WHEN json_valid(j.payload) = 1
                    THEN json_extract(j.payload, '$.articleId') END AS article_id,
               a.title AS article_title,
               f.id AS feed_id,
               f.title AS feed_title,
               j.attempts,
               j.max_attempts,
               COALESCE(j.started_at, j.created_at) AS started_at
        FROM jobs j
        LEFT JOIN articles a ON a.id = CASE
          WHEN json_valid(j.payload) = 1
          THEN json_extract(j.payload, '$.articleId')
        END
        LEFT JOIN feeds f ON f.id = COALESCE(
          a.feed_id,
          CASE WHEN json_valid(j.payload) = 1
               THEN json_extract(j.payload, '$.feedId') END
        )
        WHERE j.type = ? AND j.status = 'processing'
        ORDER BY COALESCE(j.started_at, j.created_at) ASC, j.id ASC
        LIMIT 10
      `,
      )
      .all(ARTICLE_CRAWL_JOB_TYPE) as Array<{
      id: string;
      article_id: string | null;
      article_title: string | null;
      feed_id: string | null;
      feed_title: string | null;
      attempts: number;
      max_attempts: number;
      started_at: number | null;
    }>
  ).map((lease) => ({
    ...lease,
    lease_expires_at:
      typeof lease.started_at === 'number' && Number.isFinite(lease.started_at)
        ? lease.started_at + ARTICLE_CRAWL_LEASE_MS
        : null,
  }));
  const rawCrawlFailures = db
    .prepare(
      `
      SELECT j.id,
             j.status,
             j.payload,
             j.result,
             CASE WHEN json_valid(j.payload) = 1
                  THEN json_extract(j.payload, '$.articleId') END AS article_id,
             a.title AS article_title,
             f.id AS feed_id,
             f.title AS feed_title,
             j.attempts,
             j.max_attempts,
             j.scheduled_at,
             j.completed_at,
             j.created_at,
             j.error_message
      FROM jobs j
      LEFT JOIN articles a ON a.id = CASE
        WHEN json_valid(j.payload) = 1
        THEN json_extract(j.payload, '$.articleId')
      END
      LEFT JOIN feeds f ON f.id = COALESCE(
        a.feed_id,
        CASE WHEN json_valid(j.payload) = 1
             THEN json_extract(j.payload, '$.feedId') END
      )
      WHERE j.type = ?
        AND (
          j.status = 'failed'
          OR (j.status = 'queued' AND j.attempts > 0 AND COALESCE(j.error_message, '') != '')
        )
      ORDER BY COALESCE(j.completed_at, j.scheduled_at, j.created_at) DESC, j.id DESC
      LIMIT 10
    `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE) as Array<{
    id: string;
    status: string;
    payload: string | null;
    result: string | null;
    article_id: string | null;
    article_title: string | null;
    feed_id: string | null;
    feed_title: string | null;
    attempts: number;
    max_attempts: number;
    scheduled_at: number | null;
    completed_at: number | null;
    created_at: number;
    error_message: string | null;
  }>;
  const recentCrawlFailures = rawCrawlFailures.map((row) => {
    const payload = parseDetails(row.payload);
    const resultObj = parseDetails(row.result);
    const articleId =
      row.article_id ||
      (typeof payload.articleId === 'string' ? payload.articleId : null);
    const feedId =
      row.feed_id ||
      (typeof payload.feedId === 'string' ? payload.feedId : null);
    return {
      id: row.id,
      status: row.status,
      article_id: articleId,
      article_title: row.article_title,
      feed_id: feedId,
      feed_title: row.feed_title,
      articleId: articleId || '',
      articleTitle: row.article_title || '',
      feedId: feedId || '',
      feedTitle: row.feed_title || '',
      attempts: Number(row.attempts || 0),
      max_attempts: Number(row.max_attempts || 0),
      maxAttempts: Number(row.max_attempts || 0),
      scheduled_at: row.scheduled_at ?? null,
      scheduledAt: row.scheduled_at ?? null,
      completed_at: row.completed_at ?? null,
      created_at: row.created_at,
      failedAt: row.completed_at ?? row.created_at,
      error_message: row.error_message,
      errorMessage: row.error_message || '',
      httpStatus:
        typeof resultObj.httpStatus === 'number' ? resultObj.httpStatus : null,
      retryable: resultObj.retryable === true,
      cooldownUntil:
        typeof resultObj.cooldownUntil === 'number'
          ? resultObj.cooldownUntil
          : null,
    };
  });
  const crawl = {
    queuedCount,
    processingCount,
    completedCount,
    failedCount,
    counts: {
      queued: queuedCount,
      processing: processingCount,
      completed: completedCount,
      failed: failedCount,
    },
    retryableFailedCount,
    jobs: crawlJobsByStatus,
    activeLeases: activeCrawlLeases,
    recentFailures: recentCrawlFailures,
  };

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
