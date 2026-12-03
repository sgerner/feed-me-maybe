import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  DEFAULT_MAX_RETRY_DELAY_MS,
  ProviderHttpError,
} from '#lib/server/ai/provider-error.ts';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import { SafeFetchError } from '#lib/server/network.ts';
import { getDb } from '#lib/server/db/index.ts';
import { recordAppError } from '#lib/server/logging.ts';
import { isRankingProviderConfigured } from '#lib/server/ai/jev.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { getAiConfigRevision } from '#lib/server/ai/config-revision.ts';
import {
  canAnalyzeExistingArticle,
  hasInteractiveCrawlUpgrade,
  settlePendingAiMetadataAsSkipped,
} from '#lib/server/ai/eligibility.ts';
import { markTrackedReadyRowsWithChangedPromptsStale } from '#lib/server/ai/prompt-snapshots.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import {
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  getEffectivePollIntervalMins,
  getGlobalPollIntervalMins,
} from '#lib/server/feed-management.ts';
import {
  getLatestRankingFeedbackTimestamp,
  getRankingFeedbackRevision,
} from '#lib/server/ranking-freshness.ts';

export { hasInteractiveCrawlUpgrade } from '#lib/server/ai/eligibility.ts';

export const FEED_FETCH_JOB_TYPE = 'feed_fetch';
export const ARTICLE_CRAWL_JOB_TYPE = 'article_crawl';
export const AI_PROCESS_JOB_TYPE = 'ai_process';
export const JEV_PROCESS_JOB_TYPE = 'jev_process';

export const DEFAULT_FEED_FETCH_MAX_ATTEMPTS = 4;
const MAX_CONCURRENT_FEED_FETCHES = 3;
export const DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS = 3;
export const MAX_CONCURRENT_ARTICLE_CRAWLS = 3;
export const ARTICLE_CRAWL_BATCH_STAGGER_MS = 2_000;
export const DEFAULT_AI_PROCESS_MAX_ATTEMPTS = 3;
export const DEFAULT_JEV_PROCESS_MAX_ATTEMPTS = 4;
export const DEFAULT_JEV_QUEUE_CAPACITY = 4;
export const DEFAULT_JEV_BACKFILL_BATCH_SIZE = 4;
export const DEFAULT_JEV_JOBS_PER_RUN = 4;
export const FEED_FETCH_LEASE_MS = 10 * 60 * 1000;
export const ARTICLE_CRAWL_LEASE_MS = 2 * 60 * 1000;
export const AI_PROCESS_LEASE_MS = 5 * 60 * 1000;
export const JEV_PROCESS_LEASE_MS = 5 * 60 * 1000;
export const DEFAULT_RETRY_BASE_MS = 30 * 1000;
export const MAX_RETRY_DELAY_MS = DEFAULT_MAX_RETRY_DELAY_MS;
const FAILED_JEV_BACKFILL_COOLDOWN_MS = MAX_RETRY_DELAY_MS;
export const ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS = 15 * 60 * 1000;
export const FAILED_ARTICLE_CRAWL_COOLDOWN_MS =
  ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS;
export const DEFAULT_FEED_CRAWL_BACKFILL_LIMIT = 25;
export const MAX_FEED_CRAWL_BACKFILL = DEFAULT_FEED_CRAWL_BACKFILL_LIMIT;
export const MAX_MANUAL_CRAWL_RETRY_BATCH = 25;

export type JobStatus = 'queued' | 'processing' | 'completed' | 'failed';

export type FeedFetchJobPayload = {
  feedId: string;
  force?: boolean;
  supersedeProcessing?: boolean;
};

export type ArticleCrawlJobPayload = {
  articleId: string;
  feedId?: string;
  force?: boolean;
  interactive?: boolean;
  cssSelector?: string;
  useProxy?: boolean;
};

export type AiProcessJobPayload = {
  articleId: string;
  feedId?: string;
  interactive?: boolean;
};

export type JevProcessJobPayload = {
  articleId: string;
  feedId?: string;
  backfill?: boolean;
  backfillRecovery?: boolean;
  feedback?: boolean;
};

export type JobPayload =
  | FeedFetchJobPayload
  | ArticleCrawlJobPayload
  | AiProcessJobPayload
  | JevProcessJobPayload;

export type JobRecord = {
  id: string;
  type: string;
  status: JobStatus;
  payload: JobPayload | Record<string, unknown>;
  result: Record<string, unknown>;
  errorMessage: string;
  attempts: number;
  maxAttempts: number;
  scheduledAt: number | null;
  startedAt: number | null;
  completedAt: number | null;
  createdAt: number;
};

type RawJobRow = {
  id: string;
  type: string;
  status: string;
  payload: string | null;
  result: string | null;
  error_message: string | null;
  attempts: number;
  max_attempts: number;
  scheduled_at: number | null;
  started_at: number | null;
  completed_at: number | null;
  created_at: number;
};

type QueueOptions = {
  now?: number;
  maxAttempts?: number;
  scheduledAt?: number | null;
};

export type RetryDelayOptions = {
  baseMs?: number;
  maxMs?: number;
};

export type RecoveryResult = {
  jobsRequeued: number;
  jobsFailed: number;
  fetchLogsRecovered: number;
};

export type RunJobsOptions = {
  now?: number;
  maxJobs?: number;
  /** Claim this feed fetch job before any unrelated queued work. */
  jobId?: string;
};

export type RunJobsResult = {
  processed: number;
  completed: number;
  retried: number;
  failed: number;
  recovered: RecoveryResult;
};

export type NormalizedCrawlSettings = {
  cssSelector: string;
  useProxy: boolean;
};

export type CrawlJobSummaryRow = {
  status: string;
  payload: string | null;
  result?: string | null;
  completed_at?: number | null;
  created_at?: number | null;
  attempts?: number | null;
  scheduled_at?: number | null;
};

export function normalizeCrawlSettings(
  input: { cssSelector?: unknown; useProxy?: unknown } | null | undefined,
): NormalizedCrawlSettings;
export function normalizeCrawlSettings(
  cssSelector: unknown,
  useProxy?: unknown,
): NormalizedCrawlSettings;
export function normalizeCrawlSettings(
  cssSelectorOrInput: unknown,
  useProxy?: unknown,
): NormalizedCrawlSettings {
  if (
    arguments.length === 1 &&
    cssSelectorOrInput &&
    typeof cssSelectorOrInput === 'object' &&
    !Array.isArray(cssSelectorOrInput)
  ) {
    const record = cssSelectorOrInput as {
      cssSelector?: unknown;
      useProxy?: unknown;
    };
    return {
      cssSelector:
        typeof record.cssSelector === 'string' ? record.cssSelector.trim() : '',
      useProxy: Boolean(record.useProxy),
    };
  }
  return {
    cssSelector:
      typeof cssSelectorOrInput === 'string' ? cssSelectorOrInput.trim() : '',
    useProxy: Boolean(useProxy),
  };
}

function parseJsonObject(
  value: string | null | undefined,
): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function doesCrawlPayloadMatchSettings(
  payload: string | Record<string, unknown> | null | undefined,
  settings: NormalizedCrawlSettings,
): boolean {
  const parsed =
    typeof payload === 'string'
      ? parseJsonObject(payload)
      : payload && typeof payload === 'object'
        ? payload
        : {};
  const payloadSettings = normalizeCrawlSettings(
    parsed.cssSelector,
    parsed.useProxy,
  );
  const selectorMatches =
    !('cssSelector' in parsed) ||
    payloadSettings.cssSelector === settings.cssSelector;
  const proxyMatches =
    !('useProxy' in parsed) || payloadSettings.useProxy === settings.useProxy;
  return selectorMatches && proxyMatches;
}

function toJobRecord(row: RawJobRow): JobRecord {
  const status: JobStatus =
    row.status === 'processing' ||
    row.status === 'completed' ||
    row.status === 'failed'
      ? row.status
      : 'queued';

  return {
    id: row.id,
    type: row.type,
    status,
    payload: parseJsonObject(row.payload),
    result: parseJsonObject(row.result),
    errorMessage: row.error_message || '',
    attempts: Number(row.attempts || 0),
    maxAttempts: Number(row.max_attempts || 0),
    scheduledAt: row.scheduled_at == null ? null : Number(row.scheduled_at),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    completedAt: row.completed_at == null ? null : Number(row.completed_at),
    createdAt: Number(row.created_at),
  };
}

function readJob(id: string): JobRecord | null {
  const row = getDb().prepare('SELECT * FROM jobs WHERE id = ?').get(id) as
    RawJobRow | undefined;
  return row ? toJobRecord(row) : null;
}

function readActiveJobByStatus(
  type: string,
  key: string,
  value: string,
  status: 'queued' | 'processing',
): JobRecord | null {
  const payloadPath =
    key === 'articleId' ? '$.articleId' : key === 'feedId' ? '$.feedId' : null;
  if (!payloadPath) throw new Error(`Unsupported active job key: ${key}`);

  const row = getDb()
    .prepare(
      `
        SELECT * FROM jobs
        WHERE type = ?
          AND status = ?
          AND status IN ('queued', 'processing')
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '${payloadPath}') END = ?
        ORDER BY created_at ASC, id ASC
        LIMIT 1
      `,
    )
    .get(type, status, value) as RawJobRow | undefined;
  return row ? toJobRecord(row) : null;
}

function readActiveJob(
  type: string,
  key: string,
  value: string,
): JobRecord | null {
  return (
    readActiveJobByStatus(type, key, value, 'processing') ??
    readActiveJobByStatus(type, key, value, 'queued')
  );
}

/**
 * Exponential retry delay for the next attempt. `attempt` is one-based and
 * represents the attempt that just failed.
 */
export function getRetryDelayMs(
  attempt: number,
  options: RetryDelayOptions = {},
): number {
  const baseMs = Math.max(1, options.baseMs ?? DEFAULT_RETRY_BASE_MS);
  const maxMs = Math.max(baseMs, options.maxMs ?? MAX_RETRY_DELAY_MS);
  const exponent = Math.max(0, Math.floor(attempt) - 1);
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

function leaseMsForJobType(type: string): number {
  if (type === ARTICLE_CRAWL_JOB_TYPE) return ARTICLE_CRAWL_LEASE_MS;
  if (type === AI_PROCESS_JOB_TYPE) return AI_PROCESS_LEASE_MS;
  if (type === JEV_PROCESS_JOB_TYPE) return JEV_PROCESS_LEASE_MS;
  return FEED_FETCH_LEASE_MS;
}

function getPayloadId(row: RawJobRow, key: string): string | null {
  const payload = parseJsonObject(row.payload);
  const value = payload[key];
  return typeof value === 'string' && value ? value : null;
}

function isAiCooldownJobType(type: string): boolean {
  return type === AI_PROCESS_JOB_TYPE || type === JEV_PROCESS_JOB_TYPE;
}

function clampQueuedJobSchedules(
  db: ReturnType<typeof getDb>,
  now: number,
): void {
  const maxRetryAt = now + MAX_RETRY_DELAY_MS;
  db.prepare(
    `
      UPDATE jobs
      SET scheduled_at = CASE
            WHEN scheduled_at > ? THEN ?
            ELSE scheduled_at
          END,
          result = CASE
            WHEN json_valid(result) = 1
              AND CAST(json_extract(result, '$.retryAt') AS INTEGER) > ?
            THEN json_set(result, '$.retryAt', ?)
            ELSE result
          END
      WHERE status = 'queued'
        AND type IN (?, ?)
        AND (
          scheduled_at > ?
          OR (
            json_valid(result) = 1
            AND CAST(json_extract(result, '$.retryAt') AS INTEGER) > ?
          )
        )
    `,
  ).run(
    maxRetryAt,
    maxRetryAt,
    maxRetryAt,
    maxRetryAt,
    AI_PROCESS_JOB_TYPE,
    JEV_PROCESS_JOB_TYPE,
    maxRetryAt,
    maxRetryAt,
  );
}

function parseRetryAt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function mergeRetryAt(first: unknown, second: unknown): number | undefined {
  const a = parseRetryAt(first);
  const b = parseRetryAt(second);
  if (a !== undefined && b !== undefined) return Math.max(a, b);
  return a ?? b;
}

function isForcedFeedPayload(
  payload: JobPayload | Record<string, unknown>,
): boolean {
  const force = (payload as Record<string, unknown>).force;
  return force === true || force === 1;
}

function isSupersedingFeedPayload(
  payload: JobPayload | Record<string, unknown>,
): boolean {
  const supersede = (payload as Record<string, unknown>).supersedeProcessing;
  return supersede === true || supersede === 1;
}

function advancePostAiScoringReady(
  articleId: string,
  feedId: string | undefined,
  now: number,
  db = getDb(),
): void {
  const article = db
    .prepare(
      `SELECT a.jev_score, a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
              f.enabled AS feed_enabled
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ?`,
    )
    .get(articleId) as
    | {
        jev_score: number | null;
        hidden: number | null;
        rejected: number | null;
        thumbs_down: number | null;
        cleared_at: number | null;
        feed_enabled: number | null;
      }
    | undefined;
  if (
    !article ||
    !article.feed_enabled ||
    article.cleared_at != null ||
    article.hidden ||
    article.rejected ||
    article.thumbs_down
  ) {
    return;
  }

  if (article.jev_score == null) {
    const updatedRefresh = db
      .prepare(
        `UPDATE ranking_refresh_queue
         SET not_before = MIN(not_before, ?)
         WHERE article_id = ?`,
      )
      .run(now, articleId);
    if (!updatedRefresh.changes) {
      enqueueJevProcess(articleId, { feedId, now });
    }
  }
}

export function enqueuePostCrawlEnrichment(
  articleId: string,
  options: {
    feedId?: string;
    now?: number;
    db?: ReturnType<typeof getDb>;
  } = {},
): void {
  if (!articleId) return;
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();

  const activeCrawl = db
    .prepare(
      `SELECT 1 FROM jobs
       WHERE type = ?
         AND status IN ('queued', 'processing')
         AND CASE WHEN json_valid(payload) = 1
                  THEN json_extract(payload, '$.articleId') END = ?
       LIMIT 1`,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, articleId);
  if (activeCrawl) return;

  const row = db
    .prepare(
      `SELECT a.feed_id, a.summary, a.content, a.jev_score,
              a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
              f.enabled AS feed_enabled,
              am.analysis_status AS ai_status
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       LEFT JOIN article_ai_metadata am ON am.article_id = a.id
       WHERE a.id = ?`,
    )
    .get(articleId) as
    | {
        feed_id: string;
        summary: string | null;
        content: string | null;
        jev_score: number | null;
        hidden: number | null;
        rejected: number | null;
        thumbs_down: number | null;
        cleared_at: number | null;
        feed_enabled: number | null;
        ai_status: string | null;
      }
    | undefined;
  if (
    !row ||
    !row.feed_enabled ||
    row.cleared_at != null ||
    row.hidden ||
    row.rejected ||
    row.thumbs_down
  ) {
    return;
  }

  const feedId = options.feedId || row.feed_id;
  if (
    isAiProcessingConfigured() &&
    hasArticleAnalysisText(row.summary, row.content)
  ) {
    if (
      row.ai_status == null ||
      row.ai_status === 'pending' ||
      row.ai_status === 'skipped'
    ) {
      if (row.ai_status === 'skipped') {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_status = 'pending', analysis_error = '', processed_at = NULL
           WHERE article_id = ? AND analysis_status = 'skipped'`,
        ).run(articleId);
      }
      enqueueAiProcess(articleId, { feedId, now });
      return;
    }
  }

  if (row.jev_score == null) {
    enqueueJevProcess(articleId, { feedId, now });
  }
}

export const queueFallbackScoringAfterTerminalCrawl =
  enqueuePostCrawlEnrichment;

function recoverProcessingJobsInternal(
  now: number,
  options: { ignoreLease: boolean },
): RecoveryResult {
  const { ignoreLease } = options;
  const db = getDb();
  const exhaustedPostCrawlArticles: Array<{
    articleId: string;
    feedId?: string;
  }> = [];
  const exhaustedAiArticles: Array<{
    articleId: string;
    feedId?: string;
  }> = [];

  const recovered = db
    .transaction(() => {
      clampQueuedJobSchedules(db, now);
      const candidates = db
        .prepare(
          `
          SELECT *, COALESCE(started_at, created_at) AS lease_started_at
          FROM jobs
          WHERE status = 'processing'
        `,
        )
        .all() as Array<RawJobRow & { lease_started_at: number | null }>;

      let jobsRequeued = 0;
      let jobsFailed = 0;
      const feedIds = new Set<string>();
      const staleFeedIds = new Set<string>();
      const supersededFeeds = new Set<string>();
      const abandonedFeedStarts = new Map<string, number>();
      const exhaustedFeeds = new Map<string, number>();

      for (const job of candidates) {
        const startedAt = Number(
          job.lease_started_at ?? job.started_at ?? job.created_at ?? 0,
        );
        if (!ignoreLease && now - startedAt < leaseMsForJobType(job.type)) {
          continue;
        }

        const rawAttempts = Number(job.attempts || 0);
        const attempts = ignoreLease
          ? Math.max(0, rawAttempts - 1)
          : rawAttempts;
        const maxAttempts = Number(job.max_attempts || 0);
        const exhausted = attempts >= maxAttempts;
        const capRetryAt = isAiCooldownJobType(job.type);
        const maxRetryAt = now + MAX_RETRY_DELAY_MS;
        const jobResult = parseJsonObject(job.result);
        const rawJobRetryAt = parseRetryAt(jobResult.retryAt);
        const jobRetryAt =
          rawJobRetryAt !== undefined
            ? capRetryAt
              ? Math.min(Math.round(rawJobRetryAt), maxRetryAt)
              : Math.round(rawJobRetryAt)
            : undefined;
        const uncappedScheduledAt = Math.max(
          ignoreLease ? now : now + getRetryDelayMs(attempts),
          jobRetryAt ?? 0,
        );
        const scheduledAt = capRetryAt
          ? Math.min(uncappedScheduledAt, maxRetryAt)
          : uncappedScheduledAt;
        const message = ignoreLease
          ? `Reclaimed interrupted ${job.type} job on startup`
          : `Recovered abandoned ${job.type} job after its lease expired`;
        const feedId =
          job.type === FEED_FETCH_JOB_TYPE ? getPayloadId(job, 'feedId') : null;
        if (feedId) {
          feedIds.add(feedId);
          const prevStart = abandonedFeedStarts.get(feedId);
          if (prevStart === undefined || startedAt < prevStart) {
            abandonedFeedStarts.set(feedId, startedAt);
          }
          if (exhausted) exhaustedFeeds.set(feedId, startedAt);
        }

        if (feedId) {
          const queuedSuccessors = (
            db
              .prepare(
                `
                SELECT * FROM jobs
                WHERE type = ?
                  AND status = 'queued'
                  AND id != ?
                  AND CASE WHEN json_valid(payload) = 1
                           THEN json_extract(payload, '$.feedId') END = ?
                ORDER BY created_at ASC, id ASC
              `,
              )
              .all(FEED_FETCH_JOB_TYPE, job.id, feedId) as RawJobRow[]
          ).map(toJobRecord);

          const supersedingSuccessors = queuedSuccessors.filter((candidate) =>
            isSupersedingFeedPayload(candidate.payload),
          );
          const nonSupersedingSuccessors = queuedSuccessors.filter(
            (candidate) => !isSupersedingFeedPayload(candidate.payload),
          );

          if (exhausted) {
            db.prepare(
              `
              UPDATE jobs
              SET status = 'failed', attempts = ?, error_message = ?, completed_at = ?, started_at = NULL
              WHERE id = ? AND status = 'processing'
            `,
            ).run(attempts, message, now, job.id);
            for (const duplicate of nonSupersedingSuccessors) {
              db.prepare(
                `
                UPDATE jobs
                SET status = 'failed',
                    attempts = MAX(attempts, ?),
                    error_message = ?,
                    completed_at = ?,
                    started_at = NULL,
                    scheduled_at = NULL
                WHERE id = ? AND status = 'queued'
              `,
              ).run(attempts, message, now, duplicate.id);
            }
            jobsFailed += 1;
            continue;
          }

          if (supersedingSuccessors.length > 0) {
            supersededFeeds.add(feedId);
            for (const duplicate of nonSupersedingSuccessors) {
              db.prepare(
                `
                UPDATE jobs
                SET status = 'completed',
                    result = ?,
                    error_message = '',
                    completed_at = ?,
                    started_at = NULL,
                    scheduled_at = NULL
                WHERE id = ? AND status = 'queued'
              `,
              ).run(
                JSON.stringify({ supersededBy: supersedingSuccessors[0].id }),
                now,
                duplicate.id,
              );
            }
            db.prepare(
              `
              UPDATE jobs
              SET status = 'completed',
                  attempts = ?,
                  result = ?,
                  error_message = '',
                  completed_at = ?,
                  started_at = NULL,
                  scheduled_at = NULL
              WHERE id = ? AND status = 'processing'
            `,
            ).run(
              attempts,
              JSON.stringify({ supersededBy: supersedingSuccessors[0].id }),
              now,
              job.id,
            );
            jobsRequeued += 1;
            continue;
          }

          if (nonSupersedingSuccessors.length > 0) {
            const [target, ...extraDuplicates] = nonSupersedingSuccessors;
            const jobPayload = parseJsonObject(job.payload);
            const mergedAttempts = Math.max(target.attempts, attempts);
            const rawMergedRetryAt = mergeRetryAt(
              target.result.retryAt,
              jobRetryAt,
            );
            const mergedRetryAt =
              rawMergedRetryAt !== undefined
                ? Math.round(rawMergedRetryAt)
                : undefined;
            const mergedScheduledAt = Math.max(
              ignoreLease ? now : now + getRetryDelayMs(mergedAttempts),
              target.scheduledAt ?? 0,
              mergedRetryAt ?? 0,
            );
            const mergedPayload =
              isForcedFeedPayload(jobPayload) ||
              isForcedFeedPayload(target.payload)
                ? { ...target.payload, force: true }
                : target.payload;
            const mergedResult = {
              ...target.result,
              ...(mergedRetryAt !== undefined
                ? { retryAt: mergedRetryAt }
                : {}),
            };

            db.prepare(
              `
              UPDATE jobs
              SET attempts = MAX(attempts, ?),
                  max_attempts = MAX(max_attempts, ?),
                  scheduled_at = ?,
                  error_message = ?,
                  payload = ?,
                  result = ?
              WHERE id = ? AND status = 'queued'
            `,
            ).run(
              attempts,
              maxAttempts,
              mergedScheduledAt,
              message,
              JSON.stringify(mergedPayload),
              JSON.stringify(mergedResult),
              target.id,
            );

            for (const duplicate of extraDuplicates) {
              db.prepare(
                `
                UPDATE jobs
                SET status = 'completed',
                    result = ?,
                    error_message = '',
                    completed_at = ?,
                    started_at = NULL,
                    scheduled_at = NULL
                WHERE id = ? AND status = 'queued'
              `,
              ).run(
                JSON.stringify({
                  coalescedInto: target.id,
                  ...(mergedRetryAt !== undefined
                    ? { retryAt: mergedRetryAt }
                    : {}),
                }),
                now,
                duplicate.id,
              );
            }

            db.prepare(
              `
              UPDATE jobs
              SET status = 'completed',
                  attempts = ?,
                  result = ?,
                  error_message = '',
                  completed_at = ?,
                  started_at = NULL,
                  scheduled_at = NULL
              WHERE id = ? AND status = 'processing'
            `,
            ).run(
              attempts,
              JSON.stringify({
                coalescedInto: target.id,
                ...(mergedRetryAt !== undefined
                  ? { retryAt: mergedRetryAt }
                  : {}),
              }),
              now,
              job.id,
            );
            jobsRequeued += 1;
            continue;
          }
        }

        if (exhausted) {
          if (job.type === ARTICLE_CRAWL_JOB_TYPE) {
            const cooldownUntil = Math.max(
              now + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
              jobRetryAt ?? 0,
            );
            db.prepare(
              `
              UPDATE jobs
              SET status = 'failed',
                  attempts = ?,
                  error_message = ?,
                  completed_at = ?,
                  started_at = NULL,
                  scheduled_at = NULL,
                  result = ?
              WHERE id = ? AND status = 'processing'
            `,
            ).run(
              attempts,
              message,
              now,
              JSON.stringify({
                ...jobResult,
                retryable: true,
                permanent: false,
                cooldownUntil,
              }),
              job.id,
            );
            const articleId = getPayloadId(job, 'articleId');
            if (articleId) {
              exhaustedPostCrawlArticles.push({
                articleId,
                feedId: getPayloadId(job, 'feedId') || undefined,
              });
            }
          } else {
            db.prepare(
              `
              UPDATE jobs
              SET status = 'failed', attempts = ?, error_message = ?, completed_at = ?, started_at = NULL
              WHERE id = ? AND status = 'processing'
            `,
            ).run(attempts, message, now, job.id);
            if (job.type === AI_PROCESS_JOB_TYPE) {
              const aiArticleId = getPayloadId(job, 'articleId');
              if (aiArticleId) {
                db.prepare(
                  `UPDATE article_ai_metadata
                   SET analysis_status = 'failed',
                       analysis_error = ?,
                       processed_at = ?
                   WHERE article_id = ?
                     AND analysis_status = 'pending'`,
                ).run(message, now, aiArticleId);
                exhaustedAiArticles.push({
                  articleId: aiArticleId,
                  feedId: getPayloadId(job, 'feedId') || undefined,
                });
              }
            }
          }
          jobsFailed += 1;
        } else if (
          capRetryAt &&
          rawJobRetryAt !== undefined &&
          rawJobRetryAt > maxRetryAt
        ) {
          db.prepare(
            `
            UPDATE jobs
            SET status = 'queued',
                attempts = ?,
                error_message = ?,
                scheduled_at = ?,
                started_at = NULL,
                result = ?
            WHERE id = ? AND status = 'processing'
          `,
          ).run(
            attempts,
            message,
            scheduledAt,
            JSON.stringify({ ...jobResult, retryAt: jobRetryAt }),
            job.id,
          );
          jobsRequeued += 1;
        } else {
          db.prepare(
            `
            UPDATE jobs
            SET status = 'queued', attempts = ?, error_message = ?, scheduled_at = ?, started_at = NULL
            WHERE id = ? AND status = 'processing'
          `,
          ).run(attempts, message, scheduledAt, job.id);
          jobsRequeued += 1;
        }
      }

      const staleFetchLogs = (
        ignoreLease
          ? db
              .prepare(
                `
                SELECT id, feed_id FROM feed_fetch_logs
                WHERE status IN ('pending', 'fetching')
              `,
              )
              .all()
          : db
              .prepare(
                `
                SELECT id, feed_id FROM feed_fetch_logs
                WHERE status IN ('pending', 'fetching')
                  AND COALESCE(started_at, created_at) <= ?
              `,
              )
              .all(now - FEED_FETCH_LEASE_MS)
      ) as Array<{
        id: string;
        feed_id: string;
      }>;

      const staleFetchLogIds = new Set<string>();
      for (const log of staleFetchLogs) {
        feedIds.add(log.feed_id);
        staleFeedIds.add(log.feed_id);
        staleFetchLogIds.add(log.id);
      }

      if (ignoreLease) {
        const fetchingFeeds = db
          .prepare(
            "SELECT id FROM feeds WHERE last_fetch_status IN ('pending', 'fetching')",
          )
          .all() as Array<{ id: string }>;
        for (const row of fetchingFeeds) {
          feedIds.add(row.id);
        }
      }

      const staleLogMessage = ignoreLease
        ? 'Fetch interrupted by server restart'
        : 'Fetch abandoned after its lease expired';

      if (staleFetchLogs.length > 0) {
        if (ignoreLease) {
          db.prepare(
            `
            DELETE FROM feed_fetch_logs
            WHERE status IN ('pending', 'fetching')
          `,
          ).run();
        } else {
          db.prepare(
            `
            UPDATE feed_fetch_logs
            SET status = 'error',
                error_message = ?,
                completed_at = ?
            WHERE status IN ('pending', 'fetching')
              AND COALESCE(started_at, created_at) <= ?
          `,
          ).run(staleLogMessage, now, now - FEED_FETCH_LEASE_MS);
        }
      }

      for (const feedId of feedIds) {
        const activeFetch = db
          .prepare(
            `
            SELECT 1 FROM feed_fetch_logs
            WHERE feed_id = ? AND status IN ('pending', 'fetching')
            LIMIT 1
          `,
          )
          .get(feedId);
        if (activeFetch) continue;

        if (supersededFeeds.has(feedId)) {
          db.prepare(
            `
            UPDATE feeds
            SET last_fetch_status = CASE
                  WHEN last_fetch_status IN ('pending', 'fetching') THEN 'never'
                  ELSE last_fetch_status
                END,
                updated_at = ?
            WHERE id = ?
          `,
          ).run(now, feedId);
          continue;
        }

        const exhausted = exhaustedFeeds.has(feedId);
        if (ignoreLease && !exhausted) {
          const restoreFromLog = staleFeedIds.has(feedId) ? 1 : 0;
          db.prepare(
            `
            UPDATE feeds
            SET last_fetch_status = CASE
                  WHEN ? = 1 OR last_fetch_status IN ('pending', 'fetching') THEN COALESCE(
                    (
                      SELECT status FROM feed_fetch_logs
                      WHERE feed_id = feeds.id
                        AND status IN ('success', 'error')
                      ORDER BY COALESCE(completed_at, created_at) DESC, created_at DESC, rowid DESC
                      LIMIT 1
                    ),
                    'never'
                  )
                  ELSE last_fetch_status
                END,
                updated_at = ?
            WHERE id = ?
          `,
          ).run(restoreFromLog, now, feedId);
          continue;
        }

        const abandonedStart = abandonedFeedStarts.get(feedId) ?? null;
        // Only inspect fetch logs created at/after the abandoned job started
        // so 30-day-old errors superseded by newer successes are never copied.
        const logAfterStart = db
          .prepare(
            `
            SELECT id, status, created_at, error_message FROM feed_fetch_logs
            WHERE feed_id = ?
              AND (? IS NULL OR created_at >= ?)
            ORDER BY created_at DESC, rowid DESC
            LIMIT 1
          `,
          )
          .get(feedId, abandonedStart, abandonedStart) as
          | {
              id: string;
              status: string;
              created_at: number;
              error_message: string | null;
            }
          | undefined;

        if (
          logAfterStart?.status === 'success' ||
          logAfterStart?.status === 'canceled'
        ) {
          continue;
        }

        const recoveredLog =
          Boolean(logAfterStart) && staleFetchLogIds.has(logAfterStart!.id);
        const missingErrorRow = !logAfterStart;
        if (!recoveredLog && !missingErrorRow && !exhausted) continue;

        const errorMessage =
          (recoveredLog && logAfterStart?.error_message) ||
          logAfterStart?.error_message ||
          staleLogMessage;

        if (!recoveredLog && !missingErrorRow && exhausted) {
          db.prepare(
            `
            UPDATE feeds
            SET last_fetch_status = 'error',
                last_error = ?,
                error_count = MAX(COALESCE(error_count, 0), 1),
                updated_at = ?
            WHERE id = ?
          `,
          ).run(errorMessage, now, feedId);
        } else {
          db.prepare(
            `
            UPDATE feeds
            SET last_fetch_status = 'error',
                last_error = ?,
                error_count = COALESCE(error_count, 0) + 1,
                updated_at = ?
            WHERE id = ?
          `,
          ).run(errorMessage, now, feedId);
        }
      }

      return {
        jobsRequeued,
        jobsFailed,
        fetchLogsRecovered: staleFetchLogs.length,
      };
    })
    .immediate();

  for (const item of exhaustedPostCrawlArticles) {
    enqueuePostCrawlEnrichment(item.articleId, {
      feedId: item.feedId,
      now,
      db,
    });
  }
  for (const item of exhaustedAiArticles) {
    advancePostAiScoringReady(item.articleId, item.feedId, now, db);
  }

  return recovered;
}

/**
 * Requeue work left in `processing` after a process restart or a worker crash.
 * The existing `started_at` column acts as a lease timestamp. Jobs that have
 * exhausted their attempt budget become terminally failed instead of looping.
 */
export function recoverAbandonedJobs(now = Date.now()): RecoveryResult {
  return recoverProcessingJobsInternal(now, { ignoreLease: false });
}

/**
 * Reclaim any `processing` jobs and `fetching` logs left behind by a previous
 * process on startup instead of waiting 5-30 minute worker leases.
 */
export function reclaimInterruptedProcessingJobs(
  now = Date.now(),
): RecoveryResult {
  return recoverProcessingJobsInternal(now, { ignoreLease: true });
}

function enqueueJob(
  type: string,
  payload: JobPayload,
  key: string,
  value: string,
  options: QueueOptions = {},
): JobRecord {
  const db = getDb();
  const now = options.now ?? Date.now();
  const maxAttempts = options.maxAttempts ?? 3;
  const capSchedule = isAiCooldownJobType(type);
  const maxScheduledAt = now + MAX_RETRY_DELAY_MS;
  const scheduledAt =
    options.scheduledAt === undefined
      ? now
      : options.scheduledAt === null
        ? null
        : capSchedule
          ? Math.min(options.scheduledAt, maxScheduledAt)
          : options.scheduledAt;

  const enqueueTx = db.transaction(() => {
    const feedPayload =
      type === FEED_FETCH_JOB_TYPE
        ? (payload as FeedFetchJobPayload)
        : undefined;
    const aiPayload =
      type === AI_PROCESS_JOB_TYPE
        ? (payload as AiProcessJobPayload)
        : undefined;
    const crawlPayload =
      type === ARTICLE_CRAWL_JOB_TYPE
        ? (payload as ArticleCrawlJobPayload)
        : undefined;
    const forceRefresh = feedPayload?.force === true;
    const supersedeProcessing = feedPayload?.supersedeProcessing === true;
    const interactiveCrawl = crawlPayload?.interactive === true;
    const forceCrawl = crawlPayload?.force === true;
    const explicitJevRefresh = type === JEV_PROCESS_JOB_TYPE;
    const interactiveAi = aiPayload?.interactive === true;
    const urgentCrawl =
      crawlPayload?.interactive === true || crawlPayload?.force === true;

    const existingQueued = readActiveJobByStatus(type, key, value, 'queued');
    if (existingQueued) {
      // Polls should leave retry delays intact. A manual refresh may wake a
      // transient error, but must still honor an upstream Retry-After deadline.
      if (
        scheduledAt !== null &&
        (forceRefresh ||
          supersedeProcessing ||
          explicitJevRefresh ||
          urgentCrawl)
      ) {
        const rawRetryFloor = supersedeProcessing
          ? undefined
          : parseRetryAt(existingQueued.result.retryAt);
        const boundedRetryFloor =
          rawRetryFloor !== undefined
            ? capSchedule
              ? Math.min(Math.round(rawRetryFloor), maxScheduledAt)
              : Math.round(rawRetryFloor)
            : undefined;
        const uncappedNextScheduledAt = Math.max(
          Math.min(existingQueued.scheduledAt ?? scheduledAt, scheduledAt),
          boundedRetryFloor ?? 0,
        );
        const nextScheduledAt = capSchedule
          ? Math.min(uncappedNextScheduledAt, maxScheduledAt)
          : uncappedNextScheduledAt;
        const nextPayload: Record<string, unknown> = {
          ...existingQueued.payload,
          ...(crawlPayload?.cssSelector !== undefined
            ? { cssSelector: crawlPayload.cssSelector }
            : {}),
          ...(crawlPayload?.useProxy !== undefined
            ? { useProxy: crawlPayload.useProxy }
            : {}),
        };
        if (forceRefresh || forceCrawl) nextPayload.force = true;
        if (interactiveCrawl) nextPayload.interactive = true;
        if (supersedeProcessing) nextPayload.supersedeProcessing = true;
        if (explicitJevRefresh) delete nextPayload.backfill;
        if (crawlPayload?.force) nextPayload.force = true;
        if (crawlPayload?.interactive) nextPayload.interactive = true;
        const nextResult: Record<string, unknown> = {
          ...existingQueued.result,
        };
        if (supersedeProcessing) {
          delete nextResult.retryAt;
        } else if (boundedRetryFloor !== undefined) {
          nextResult.retryAt = boundedRetryFloor;
        }

        db.prepare(
          `
            UPDATE jobs
            SET scheduled_at = ?,
                error_message = '',
                payload = ?,
                result = ?
            WHERE id = ? AND status = 'queued'
          `,
        ).run(
          nextScheduledAt,
          JSON.stringify(nextPayload),
          JSON.stringify(nextResult),
          existingQueued.id,
        );
      } else {
        if (
          capSchedule &&
          ((existingQueued.scheduledAt !== null &&
            existingQueued.scheduledAt > maxScheduledAt) ||
            (parseRetryAt(existingQueued.result.retryAt) ?? 0) > maxScheduledAt)
        ) {
          db.prepare(
            `
              UPDATE jobs
              SET scheduled_at = CASE
                    WHEN scheduled_at > ? THEN ?
                    ELSE scheduled_at
                  END,
                  result = CASE
                    WHEN json_valid(result) = 1
                      AND CAST(json_extract(result, '$.retryAt') AS INTEGER) > ?
                    THEN json_set(result, '$.retryAt', ?)
                    ELSE result
                  END
              WHERE id = ? AND status = 'queued'
            `,
          ).run(
            maxScheduledAt,
            maxScheduledAt,
            maxScheduledAt,
            maxScheduledAt,
            existingQueued.id,
          );
        }
        if (
          interactiveAi &&
          (existingQueued.payload as Record<string, unknown>).interactive !==
            true
        ) {
          db.prepare(
            `
              UPDATE jobs
              SET payload = json_set(payload, '$.interactive', json('true'))
              WHERE id = ? AND status = 'queued'
            `,
          ).run(existingQueued.id);
        }
      }
      return readJob(existingQueued.id) || existingQueued;
    }

    const existingProcessing = readActiveJobByStatus(
      type,
      key,
      value,
      'processing',
    );
    if (existingProcessing) {
      const existingForced =
        type === FEED_FETCH_JOB_TYPE &&
        isForcedFeedPayload(existingProcessing.payload);
      if (!supersedeProcessing && (!forceRefresh || existingForced)) {
        return existingProcessing;
      }
    }

    const id = crypto.randomUUID();
    db.prepare(
      `
        INSERT INTO jobs (
          id, type, status, payload, result, error_message, attempts,
          max_attempts, scheduled_at, created_at
        ) VALUES (?, ?, 'queued', ?, '{}', '', 0, ?, ?, ?)
      `,
    ).run(id, type, JSON.stringify(payload), maxAttempts, scheduledAt, now);
    return readJob(id) as JobRecord;
  });

  return enqueueTx.immediate();
}

export function enqueueFeedFetch(
  feedId: string,
  options: {
    force?: boolean;
    supersedeProcessing?: boolean;
    now?: number;
  } = {},
): JobRecord {
  return enqueueJob(
    FEED_FETCH_JOB_TYPE,
    {
      feedId,
      force: options.force,
      ...(options.supersedeProcessing ? { supersedeProcessing: true } : {}),
    },
    'feedId',
    feedId,
    {
      now: options.now,
      maxAttempts: DEFAULT_FEED_FETCH_MAX_ATTEMPTS,
    },
  );
}

export function isFailedArticleCrawlInCooldown(
  row: {
    completed_at?: number | null;
    created_at?: number | null;
    result?: string | Record<string, unknown> | null;
  },
  now = Date.now(),
): boolean {
  const parsedResult =
    typeof row.result === 'string'
      ? parseJsonObject(row.result)
      : row.result && typeof row.result === 'object'
        ? row.result
        : {};
  if (
    parsedResult.ssrfBlocked === true ||
    parsedResult.permanent === true ||
    parsedResult.retryable === false
  ) {
    return true;
  }
  const failedAt = Number(row.completed_at ?? row.created_at ?? 0);
  const retryAt =
    typeof parsedResult.retryAt === 'number' &&
    Number.isFinite(parsedResult.retryAt)
      ? parsedResult.retryAt
      : 0;
  const cooldownUntil =
    typeof parsedResult.cooldownUntil === 'number' &&
    Number.isFinite(parsedResult.cooldownUntil)
      ? parsedResult.cooldownUntil
      : Math.max(failedAt + FAILED_ARTICLE_CRAWL_COOLDOWN_MS, retryAt);
  return now < cooldownUntil;
}

export function hasBlockingArticleCrawlJob(
  articleIdOrRows: string | ReadonlyArray<CrawlJobSummaryRow>,
  settings: NormalizedCrawlSettings,
  now = Date.now(),
  db = getDb(),
): boolean {
  const rows: ReadonlyArray<CrawlJobSummaryRow> =
    typeof articleIdOrRows === 'string'
      ? (db
          .prepare(
            `
              SELECT status, payload, result, completed_at, created_at
              FROM jobs
              WHERE type = ?
                AND CASE WHEN json_valid(payload) = 1
                         THEN json_extract(payload, '$.articleId') END = ?
            `,
          )
          .all(ARTICLE_CRAWL_JOB_TYPE, articleIdOrRows) as CrawlJobSummaryRow[])
      : articleIdOrRows;

  for (const row of rows) {
    if (row.status === 'queued' || row.status === 'processing') {
      return true;
    }
    if (!doesCrawlPayloadMatchSettings(row.payload, settings)) {
      continue;
    }
    if (row.status === 'completed') {
      return true;
    }
    if (row.status === 'failed' && isFailedArticleCrawlInCooldown(row, now)) {
      return true;
    }
  }
  return false;
}

export function shouldExtractArticleCrawlInAppMode(
  existingJobs: ReadonlyArray<CrawlJobSummaryRow>,
  settings: NormalizedCrawlSettings,
  now?: number,
): 'extract_queued' | 'skip' | 'eligible';
export function shouldExtractArticleCrawlInAppMode(
  articleId: string,
  now?: number,
  db?: ReturnType<typeof getDb>,
): 'extract_queued' | 'skip' | 'eligible';
export function shouldExtractArticleCrawlInAppMode(
  articleIdOrJobs: string | ReadonlyArray<CrawlJobSummaryRow>,
  settingsOrNow?: NormalizedCrawlSettings | number,
  nowOrDb?: number | ReturnType<typeof getDb>,
): 'extract_queued' | 'skip' | 'eligible' {
  let existingJobs: ReadonlyArray<CrawlJobSummaryRow>;
  let settings: NormalizedCrawlSettings;
  let now: number;

  if (typeof articleIdOrJobs === 'string') {
    now = typeof settingsOrNow === 'number' ? settingsOrNow : Date.now();
    const db =
      nowOrDb && typeof nowOrDb === 'object'
        ? (nowOrDb as ReturnType<typeof getDb>)
        : getDb();
    const feedRow = db
      .prepare(
        `SELECT f.css_selector, f.use_proxy
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE a.id = ?`,
      )
      .get(articleIdOrJobs) as
      { css_selector: string | null; use_proxy: number | null } | undefined;
    settings = normalizeCrawlSettings(
      feedRow?.css_selector,
      feedRow?.use_proxy,
    );
    existingJobs = db
      .prepare(
        `
          SELECT status, payload, completed_at, created_at, result, attempts, scheduled_at
          FROM jobs
          WHERE type = ?
            AND CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.articleId') END = ?
          ORDER BY created_at DESC
        `,
      )
      .all(ARTICLE_CRAWL_JOB_TYPE, articleIdOrJobs) as CrawlJobSummaryRow[];
  } else {
    existingJobs = articleIdOrJobs;
    settings = (settingsOrNow as NormalizedCrawlSettings) ?? {
      cssSelector: '',
      useProxy: false,
    };
    now = typeof nowOrDb === 'number' ? nowOrDb : Date.now();
  }

  if (existingJobs.some((job) => job.status === 'processing')) {
    return 'skip';
  }
  const queuedJob = existingJobs.find((job) => job.status === 'queued');
  if (queuedJob) {
    const parsedResult = parseJsonObject(queuedJob.result);
    const retryAt = parseRetryAt(parsedResult.retryAt) ?? 0;
    if (
      retryAt > now ||
      (Number(queuedJob.attempts ?? 0) > 0 &&
        Number(queuedJob.scheduled_at ?? 0) > now)
    ) {
      return 'skip';
    }
    return 'extract_queued';
  }
  for (const job of existingJobs) {
    if (!doesCrawlPayloadMatchSettings(job.payload, settings)) {
      continue;
    }
    if (job.status === 'completed') {
      return 'skip';
    }
    if (job.status === 'failed' && isFailedArticleCrawlInCooldown(job, now)) {
      return 'skip';
    }
  }
  return 'eligible';
}

export function enqueueArticleCrawl(
  articleId: string,
  options: {
    feedId?: string;
    cssSelector?: string;
    useProxy?: boolean;
    now?: number;
    scheduledAt?: number | null;
    force?: boolean;
    interactive?: boolean;
  } = {},
): JobRecord | null {
  const db = getDb();
  const article = db
    .prepare(
      `SELECT a.feed_id, a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
              f.enabled AS feed_enabled,
              f.fetch_full_text AS feed_fetch_full_text,
              f.css_selector AS feed_css_selector,
              f.use_proxy AS feed_use_proxy
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ?`,
    )
    .get(articleId) as
    | {
        feed_id: string;
        hidden: number | null;
        rejected: number | null;
        thumbs_down: number | null;
        cleared_at: number | null;
        feed_enabled: number | null;
        feed_fetch_full_text: number | null;
        feed_css_selector: string | null;
        feed_use_proxy: number | null;
      }
    | undefined;
  if (
    !article ||
    (!options.interactive &&
      (article.cleared_at != null ||
        article.rejected ||
        article.thumbs_down ||
        (!options.force &&
          (!article.feed_enabled ||
            !article.feed_fetch_full_text ||
            article.hidden))))
  ) {
    return null;
  }

  const now = options.now ?? Date.now();
  const scheduledAt =
    options.scheduledAt === null ? null : (options.scheduledAt ?? now);
  const feedId = options.feedId ?? article.feed_id;
  const settings = normalizeCrawlSettings(
    options.cssSelector ?? article.feed_css_selector,
    options.useProxy ?? article.feed_use_proxy,
  );
  const nextPayload: ArticleCrawlJobPayload = {
    articleId,
    feedId,
    cssSelector: settings.cssSelector,
    useProxy: settings.useProxy,
    ...(options.force ? { force: true } : {}),
    ...(options.interactive ? { interactive: true } : {}),
  };

  const reused = db
    .transaction(() => {
      const existingProcessing = readActiveJobByStatus(
        ARTICLE_CRAWL_JOB_TYPE,
        'articleId',
        articleId,
        'processing',
      );
      if (existingProcessing) return existingProcessing;

      const existingQueued = readActiveJobByStatus(
        ARTICLE_CRAWL_JOB_TYPE,
        'articleId',
        articleId,
        'queued',
      );
      if (existingQueued) {
        if (options.interactive || options.force) {
          const retryFloor = parseRetryAt(existingQueued.result.retryAt) ?? 0;
          const baseScheduled = scheduledAt ?? now;
          const nextDue = Math.max(
            Math.min(
              existingQueued.scheduledAt ?? baseScheduled,
              baseScheduled,
            ),
            retryFloor,
          );
          const mergedPayload: Record<string, unknown> = {
            ...existingQueued.payload,
            cssSelector: settings.cssSelector,
            useProxy: settings.useProxy,
            ...(options.force ? { force: true } : {}),
            ...(options.interactive ? { interactive: true } : {}),
          };
          db.prepare(
            `
              UPDATE jobs
              SET scheduled_at = ?,
                  payload = ?
              WHERE id = ? AND status = 'queued'
            `,
          ).run(nextDue, JSON.stringify(mergedPayload), existingQueued.id);
          return readJob(existingQueued.id) || existingQueued;
        }
        return existingQueued;
      }

      const finishedRows = db
        .prepare(
          `
            SELECT * FROM jobs
            WHERE type = ?
              AND status IN ('completed', 'failed')
              AND CASE WHEN json_valid(payload) = 1
                       THEN json_extract(payload, '$.articleId') END = ?
            ORDER BY COALESCE(completed_at, created_at) DESC, created_at DESC, id DESC
          `,
        )
        .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as RawJobRow[];
      if (finishedRows.length === 0) return null;

      const [primary, ...duplicates] = finishedRows;
      if (duplicates.length > 0) {
        const placeholders = duplicates.map(() => '?').join(', ');
        db.prepare(`DELETE FROM jobs WHERE id IN (${placeholders})`).run(
          ...duplicates.map((row) => row.id),
        );
      }
      const primaryResult = parseJsonObject(primary.result);
      const primaryPayload = parseJsonObject(primary.payload);
      const primarySettings = normalizeCrawlSettings(
        typeof primaryPayload.cssSelector === 'string'
          ? primaryPayload.cssSelector
          : '',
        primaryPayload.useProxy,
      );
      const preservedRetryAt =
        primarySettings.useProxy === settings.useProxy
          ? parseRetryAt(primaryResult.retryAt)
          : undefined;
      const effectiveScheduledAt =
        scheduledAt === null
          ? preservedRetryAt !== undefined && preservedRetryAt > now
            ? Math.round(preservedRetryAt)
            : null
          : Math.max(
              scheduledAt,
              preservedRetryAt !== undefined && preservedRetryAt > now
                ? Math.round(preservedRetryAt)
                : 0,
            );
      const nextResult =
        preservedRetryAt !== undefined && preservedRetryAt > now
          ? JSON.stringify({ retryAt: Math.round(preservedRetryAt) })
          : '{}';
      db.prepare(
        `
          UPDATE jobs
          SET status = 'queued',
              payload = ?,
              result = ?,
              error_message = '',
              attempts = 0,
              max_attempts = ?,
              scheduled_at = ?,
              started_at = NULL,
              completed_at = NULL
          WHERE id = ?
        `,
      ).run(
        JSON.stringify(nextPayload),
        nextResult,
        DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
        effectiveScheduledAt,
        primary.id,
      );
      return readJob(primary.id);
    })
    .immediate();

  if (reused) return reused;

  return enqueueJob(
    ARTICLE_CRAWL_JOB_TYPE,
    nextPayload,
    'articleId',
    articleId,
    {
      now,
      scheduledAt,
      maxAttempts: DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
    },
  );
}

const BATCH_ARTICLE_SELECT_CHUNK_SIZE = 400;
const BATCH_JOB_INSERT_CHUNK_SIZE = 100;

function readActiveArticleJobIds(
  db: Database.Database,
  type: string,
  articleIds: string[],
): Set<string> {
  if (!articleIds.length) return new Set();
  const rows = db
    .prepare(
      `SELECT je.value AS article_id
       FROM json_each(?) je
       WHERE EXISTS (
         SELECT 1 FROM jobs j
         WHERE j.type = ?
           AND j.status IN ('queued', 'processing')
           AND CASE WHEN json_valid(j.payload) = 1
                    THEN json_extract(j.payload, '$.articleId') END = je.value
       )`,
    )
    .all(JSON.stringify(articleIds), type) as Array<{ article_id: string }>;
  return new Set(rows.map((row) => row.article_id));
}

function insertQueuedJobsBatch(
  db: Database.Database,
  type: string,
  payloads: JobPayload[],
  maxAttempts: number,
  now: number,
  stagger?: { batchSize: number; delayMs: number },
): number {
  if (!payloads.length) return 0;
  for (
    let offset = 0;
    offset < payloads.length;
    offset += BATCH_JOB_INSERT_CHUNK_SIZE
  ) {
    const chunk = payloads.slice(offset, offset + BATCH_JOB_INSERT_CHUNK_SIZE);
    const valuesSql = chunk
      .map(() => "(?, ?, 'queued', ?, '{}', '', 0, ?, ?, ?)")
      .join(', ');
    const params: Array<string | number> = [];
    for (let i = 0; i < chunk.length; i++) {
      const payload = chunk[i]!;
      const itemIndex = offset + i;
      const scheduledAt = stagger
        ? now + Math.floor(itemIndex / stagger.batchSize) * stagger.delayMs
        : now;
      params.push(
        crypto.randomUUID(),
        type,
        JSON.stringify(payload),
        maxAttempts,
        scheduledAt,
        now,
      );
    }
    db.prepare(
      `INSERT INTO jobs (
         id, type, status, payload, result, error_message, attempts,
         max_attempts, scheduled_at, created_at
       ) VALUES ${valuesSql}`,
    ).run(...params);
  }
  return payloads.length;
}

export function enqueueArticleCrawlBatch(
  articleIds: string[],
  options: {
    feedId?: string;
    now?: number;
    replaceFinished?: boolean;
    db?: Database.Database;
  } = {},
): number {
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return 0;

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const runBatch = (): number => {
    const eligibleMetaById = new Map<
      string,
      { feedId: string; cssSelector: string; useProxy: boolean }
    >();
    for (
      let offset = 0;
      offset < uniqueIds.length;
      offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
    ) {
      const chunk = uniqueIds.slice(
        offset,
        offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE,
      );
      const rows = db
        .prepare(
          `SELECT a.id, a.feed_id, f.css_selector, f.use_proxy
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.id IN (${chunk.map(() => '?').join(', ')})
             AND f.enabled = 1
             AND f.fetch_full_text = 1
             AND a.cleared_at IS NULL
             AND COALESCE(a.hidden, 0) = 0
             AND COALESCE(a.rejected, 0) = 0
             AND COALESCE(a.thumbs_down, 0) = 0`,
        )
        .all(...chunk) as Array<{
        id: string;
        feed_id: string;
        css_selector: string | null;
        use_proxy: number | null;
      }>;
      for (const row of rows) {
        const settings = normalizeCrawlSettings(
          row.css_selector,
          row.use_proxy,
        );
        eligibleMetaById.set(row.id, {
          feedId: row.feed_id,
          cssSelector: settings.cssSelector,
          useProxy: settings.useProxy,
        });
      }
    }

    const eligibleIds = uniqueIds.filter((id) => eligibleMetaById.has(id));
    if (!eligibleIds.length) return 0;

    const activeIds = readActiveArticleJobIds(
      db,
      ARTICLE_CRAWL_JOB_TYPE,
      eligibleIds,
    );
    const payloads: ArticleCrawlJobPayload[] = [];
    const toInsertIds: string[] = [];
    for (const articleId of eligibleIds) {
      if (activeIds.has(articleId)) continue;
      const meta = eligibleMetaById.get(articleId)!;
      toInsertIds.push(articleId);
      payloads.push({
        articleId,
        feedId: options.feedId ?? meta.feedId,
        cssSelector: meta.cssSelector,
        useProxy: meta.useProxy,
        ...(meta.cssSelector ? { force: true } : {}),
      });
    }

    if (options.replaceFinished && toInsertIds.length > 0) {
      db.prepare(
        `DELETE FROM jobs
         WHERE type = ?
           AND status IN ('completed', 'failed')
           AND CASE WHEN json_valid(payload) = 1
                    THEN json_extract(payload, '$.articleId') END IN (
             SELECT value FROM json_each(?)
           )`,
      ).run(ARTICLE_CRAWL_JOB_TYPE, JSON.stringify(toInsertIds));
    }

    return insertQueuedJobsBatch(
      db,
      ARTICLE_CRAWL_JOB_TYPE,
      payloads,
      DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
      now,
      {
        batchSize: MAX_CONCURRENT_ARTICLE_CRAWLS,
        delayMs: ARTICLE_CRAWL_BATCH_STAGGER_MS,
      },
    );
  };

  return db.inTransaction ? runBatch() : db.transaction(runBatch).immediate();
}

export function settleArticleCrawlJob(
  articleId: string,
  disposition: 'completed' | 'failed',
  options: {
    feedId?: string;
    cssSelector?: string;
    useProxy?: boolean;
    result?: Record<string, unknown>;
    errorMessage?: string;
    retryable?: boolean;
    explicitPermanent?: boolean;
    ssrfBlocked?: boolean;
    httpStatus?: number;
    retryAt?: number;
    recordIfMissing?: boolean;
    now?: number;
  } = {},
): void {
  const db = getDb();
  const now = options.now ?? Date.now();
  const explicitPermanent =
    options.explicitPermanent === true ||
    options.ssrfBlocked === true ||
    options.retryable === false;
  const retryable = !explicitPermanent && options.retryable !== false;
  const cooldownUntil =
    disposition === 'failed' && retryable
      ? Math.max(
          now + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
          options.retryAt ?? 0,
        )
      : null;

  const resultPayload: Record<string, unknown> = {
    ...(options.result ?? {}),
    ...(disposition === 'failed'
      ? {
          retryable,
          permanent: !retryable,
          cooldownUntil,
          ...(options.httpStatus !== undefined
            ? { httpStatus: options.httpStatus }
            : {}),
          ...(options.retryAt !== undefined
            ? { retryAt: options.retryAt }
            : {}),
          ...(options.ssrfBlocked ? { ssrfBlocked: true } : {}),
        }
      : {}),
  };
  const serializedResult = JSON.stringify(resultPayload);
  const errorMessage =
    disposition === 'failed'
      ? options.errorMessage || 'Failed to extract full text from publisher'
      : '';

  const feedMeta = db
    .prepare(
      `SELECT a.feed_id, f.css_selector, f.use_proxy
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ?`,
    )
    .get(articleId) as
    | {
        feed_id: string;
        css_selector: string | null;
        use_proxy: number | null;
      }
    | undefined;
  const settings = normalizeCrawlSettings(
    options.cssSelector ?? feedMeta?.css_selector,
    options.useProxy ?? feedMeta?.use_proxy,
  );
  const resolvedFeedId = options.feedId || feedMeta?.feed_id || undefined;
  const basePayload: ArticleCrawlJobPayload = {
    articleId,
    ...(resolvedFeedId ? { feedId: resolvedFeedId } : {}),
    cssSelector: settings.cssSelector,
    useProxy: settings.useProxy,
  };

  let settledTerminallyWithoutUpgrade = false;

  db.transaction(() => {
    if (
      disposition === 'completed' &&
      resultPayload.skipped !== true &&
      resultPayload.upgraded !== false
    ) {
      db.prepare(
        `UPDATE articles
         SET body_origin = 'crawled'
         WHERE id = ?
           AND COALESCE(body_origin, '') NOT IN ('crawled', 'full')
           AND content IS NOT NULL
           AND length(trim(content)) > length(trim(COALESCE(summary, ''))) + 32`,
      ).run(articleId);
    }

    const queued = readActiveJobByStatus(
      ARTICLE_CRAWL_JOB_TYPE,
      'articleId',
      articleId,
      'queued',
    );
    if (queued) {
      if (disposition === 'completed') {
        db.prepare(
          `
            UPDATE jobs
            SET status = 'completed',
                attempts = MAX(attempts, 1),
                payload = ?,
                result = ?,
                error_message = '',
                completed_at = ?,
                started_at = NULL,
                scheduled_at = NULL
            WHERE id = ? AND status = 'queued'
          `,
        ).run(
          JSON.stringify({ ...queued.payload, ...basePayload }),
          serializedResult,
          now,
          queued.id,
        );
        settledTerminallyWithoutUpgrade = resultPayload.upgraded !== true;
        return;
      }

      if (retryable && queued.maxAttempts > 1) {
        const nextAttempts = Math.min(
          Math.max(queued.attempts, 1),
          Math.max(1, queued.maxAttempts - 1),
        );
        const scheduledAt = Math.max(
          queued.scheduledAt ?? 0,
          now + getRetryDelayMs(nextAttempts),
          options.retryAt ?? 0,
        );
        db.prepare(
          `
            UPDATE jobs
            SET status = 'queued',
                attempts = ?,
                payload = ?,
                result = ?,
                error_message = ?,
                scheduled_at = ?,
                started_at = NULL
            WHERE id = ? AND status = 'queued'
          `,
        ).run(
          nextAttempts,
          JSON.stringify({ ...queued.payload, ...basePayload }),
          serializedResult,
          errorMessage,
          scheduledAt,
          queued.id,
        );
        return;
      }

      db.prepare(
        `
          UPDATE jobs
          SET status = 'failed',
              attempts = attempts + 1,
              payload = ?,
              result = ?,
              error_message = ?,
              completed_at = ?,
              started_at = NULL,
              scheduled_at = NULL
          WHERE id = ? AND status = 'queued'
        `,
      ).run(
        JSON.stringify({ ...queued.payload, ...basePayload }),
        serializedResult,
        errorMessage,
        now,
        queued.id,
      );
      settledTerminallyWithoutUpgrade = true;
      return;
    }

    if (
      readActiveJobByStatus(
        ARTICLE_CRAWL_JOB_TYPE,
        'articleId',
        articleId,
        'processing',
      )
    ) {
      return;
    }

    const existingRows = db
      .prepare(
        `
          SELECT * FROM jobs
          WHERE type = ?
            AND CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.articleId') END = ?
          ORDER BY COALESCE(completed_at, created_at) DESC, created_at DESC, id DESC
        `,
      )
      .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as RawJobRow[];

    if (existingRows.length > 0) {
      const [latest, ...duplicates] = existingRows;
      if (duplicates.length > 0) {
        const placeholders = duplicates.map(() => '?').join(', ');
        db.prepare(`DELETE FROM jobs WHERE id IN (${placeholders})`).run(
          ...duplicates.map((row) => row.id),
        );
      }
      if (disposition === 'completed') {
        db.prepare(
          `
            UPDATE jobs
            SET status = 'completed',
                attempts = MAX(attempts, 1),
                payload = ?,
                result = ?,
                error_message = '',
                completed_at = ?,
                started_at = NULL,
                scheduled_at = NULL
            WHERE id = ?
          `,
        ).run(
          JSON.stringify({
            ...parseJsonObject(latest.payload),
            ...basePayload,
          }),
          serializedResult,
          now,
          latest.id,
        );
        settledTerminallyWithoutUpgrade = resultPayload.upgraded !== true;
        return;
      }
      if (latest.status === 'failed') {
        db.prepare(
          `
            UPDATE jobs
            SET status = 'failed',
                attempts = attempts + 1,
                payload = ?,
                result = ?,
                error_message = ?,
                completed_at = ?,
                started_at = NULL,
                scheduled_at = NULL
            WHERE id = ?
          `,
        ).run(
          JSON.stringify({
            ...parseJsonObject(latest.payload),
            ...basePayload,
          }),
          serializedResult,
          errorMessage,
          now,
          latest.id,
        );
        settledTerminallyWithoutUpgrade = true;
      }
      return;
    }

    if (!options.recordIfMissing) return;

    if (
      disposition === 'failed' &&
      retryable &&
      DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS > 1
    ) {
      const eligible = db
        .prepare(
          `SELECT 1 FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.id = ?
             AND f.enabled = 1
             AND f.fetch_full_text = 1
             AND a.cleared_at IS NULL
             AND COALESCE(a.hidden, 0) = 0
             AND COALESCE(a.rejected, 0) = 0
             AND COALESCE(a.thumbs_down, 0) = 0`,
        )
        .get(articleId);
      if (eligible) {
        const scheduledAt = Math.max(
          now + getRetryDelayMs(1),
          options.retryAt ?? 0,
        );
        db.prepare(
          `
            INSERT INTO jobs (
              id, type, status, payload, result, error_message, attempts,
              max_attempts, scheduled_at, completed_at, created_at
            ) VALUES (?, ?, 'queued', ?, ?, ?, 1, ?, ?, NULL, ?)
          `,
        ).run(
          crypto.randomUUID(),
          ARTICLE_CRAWL_JOB_TYPE,
          JSON.stringify(basePayload),
          serializedResult,
          errorMessage,
          DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
          scheduledAt,
          now,
        );
        return;
      }
    }

    db.prepare(
      `
        INSERT INTO jobs (
          id, type, status, payload, result, error_message, attempts,
          max_attempts, scheduled_at, completed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?)
      `,
    ).run(
      crypto.randomUUID(),
      ARTICLE_CRAWL_JOB_TYPE,
      disposition,
      JSON.stringify(basePayload),
      serializedResult,
      errorMessage,
      DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
      now,
      now,
    );
    settledTerminallyWithoutUpgrade =
      disposition === 'failed' || resultPayload.upgraded !== true;
  }).immediate();

  if (settledTerminallyWithoutUpgrade) {
    enqueuePostCrawlEnrichment(articleId, {
      feedId: resolvedFeedId,
      now,
      db,
    });
  }
}

export function clearFailedCrawlWorkForFeed(
  feedId: string,
  db = getDb(),
): number {
  const result = db
    .prepare(
      `
        DELETE FROM jobs
        WHERE type = ?
          AND status = 'failed'
          AND json_valid(payload) = 1
          AND (
            json_extract(payload, '$.feedId') = ?
            OR json_extract(payload, '$.articleId') IN (
              SELECT id FROM articles WHERE feed_id = ?
            )
          )
      `,
    )
    .run(ARTICLE_CRAWL_JOB_TYPE, feedId, feedId);
  return result.changes;
}

const CRAWL_BACKFILL_PENDING_PREFIX = 'crawl_backfill_pending:';

function setCrawlBackfillPending(
  db: Database.Database,
  feedId: string,
  pending: boolean,
  now: number,
): void {
  const key = `${CRAWL_BACKFILL_PENDING_PREFIX}${feedId}`;
  if (pending) {
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, '1', ?)
       ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
    ).run(key, now);
  } else {
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
  }
}

function clearCrawlBackfillPendingForFeeds(
  db: Database.Database,
  feedIds: ReadonlyArray<string>,
): void {
  if (!feedIds.length) return;
  const placeholders = feedIds.map(() => '?').join(', ');
  db.prepare(`DELETE FROM app_settings WHERE key IN (${placeholders})`).run(
    ...feedIds.map((id) => `${CRAWL_BACKFILL_PENDING_PREFIX}${id}`),
  );
}

export function stampLegacyCrawlJobSettingsForFeed(
  feedId: string,
  previousSettings: {
    cssSelector?: string | null;
    useProxy?: boolean | number | null;
  },
  db: Database.Database = getDb(),
): number {
  if (!feedId) return 0;
  const normalized = normalizeCrawlSettings(previousSettings);
  const result = db
    .prepare(
      `
        UPDATE jobs
        SET payload = json_set(
          payload,
          '$.cssSelector',
          CASE
            WHEN json_type(payload, '$.cssSelector') IS NULL THEN ?
            ELSE json_extract(payload, '$.cssSelector')
          END,
          '$.useProxy',
          CASE
            WHEN json_type(payload, '$.useProxy') IS NULL
            THEN CASE WHEN ? = 1 THEN json('true') ELSE json('false') END
            ELSE json_extract(payload, '$.useProxy')
          END
        )
        WHERE type = ?
          AND json_valid(payload) = 1
          AND (
            json_type(payload, '$.cssSelector') IS NULL
            OR json_type(payload, '$.useProxy') IS NULL
          )
          AND (
            json_extract(payload, '$.feedId') = ?
            OR EXISTS (
              SELECT 1 FROM articles a
              WHERE a.id = json_extract(jobs.payload, '$.articleId')
                AND a.feed_id = ?
            )
          )
      `,
    )
    .run(
      normalized.cssSelector,
      normalized.useProxy ? 1 : 0,
      ARTICLE_CRAWL_JOB_TYPE,
      feedId,
      feedId,
    );
  return result.changes;
}

export function requeueUnreadArticleCrawlsForFeed(
  feedId: string,
  options: {
    limit?: number;
    now?: number;
    minFetchedAt?: number;
    force?: boolean;
    clearFinishedTombstones?: boolean;
    clearTombstones?: boolean;
    resetQueuedJobs?: boolean;
    reextractCrawledWithSelector?: boolean;
    db?: ReturnType<typeof getDb>;
  } = {},
): number {
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const requestedLimit = Math.floor(
    options.limit ?? DEFAULT_FEED_CRAWL_BACKFILL_LIMIT,
  );
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(0, Math.min(DEFAULT_FEED_CRAWL_BACKFILL_LIMIT, requestedLimit))
    : 0;

  const feedRow = db
    .prepare(
      'SELECT enabled, fetch_full_text, css_selector, use_proxy FROM feeds WHERE id = ?',
    )
    .get(feedId) as
    | {
        enabled: number | null;
        fetch_full_text: number | null;
        css_selector: string | null;
        use_proxy: number | null;
      }
    | undefined;
  const settings = normalizeCrawlSettings(
    feedRow?.css_selector,
    feedRow?.use_proxy,
  );
  const hasCustomSelector = settings.cssSelector.length > 0;
  const reextractCrawled = Boolean(
    options.reextractCrawledWithSelector && hasCustomSelector,
  );
  const shouldClearTombstones =
    options.clearTombstones ?? options.clearFinishedTombstones ?? true;

  if (shouldClearTombstones) {
    // Clear finished crawl tombstones for unread visible articles in this feed
    // so updated extraction settings apply cleanly while preserving read-item
    // history, active publisher Retry-After floors, and upgraded crawl records
    // needed to re-extract crawled items when css_selector changes.
    db.prepare(
      `
        DELETE FROM jobs
        WHERE type = ?
          AND status IN ('completed', 'failed')
          AND json_valid(payload) = 1
          AND json_extract(payload, '$.articleId') IN (
            SELECT id FROM articles
            WHERE feed_id = ?
              AND cleared_at IS NULL
              AND COALESCE(read, 0) = 0
              AND COALESCE(hidden, 0) = 0
              AND COALESCE(rejected, 0) = 0
              AND COALESCE(thumbs_down, 0) = 0
          )
          AND NOT (
            ? = 0
            AND status = 'failed'
            AND CASE
                  WHEN json_extract(payload, '$.useProxy') IN (1, true)
                  THEN 1 ELSE 0
                END = ?
            AND CASE
                  WHEN json_valid(result) = 1
                  THEN COALESCE(CAST(json_extract(result, '$.retryAt') AS INTEGER), 0)
                  ELSE 0
                END > ?
          )
          AND NOT (
            ? = 1
            AND status = 'completed'
            AND CASE
                  WHEN json_valid(result) = 1
                  THEN COALESCE(json_extract(result, '$.upgraded'), 0)
                  ELSE 0
                END = 1
            AND TRIM(COALESCE(json_extract(payload, '$.cssSelector'), '')) != ?
          )
      `,
    ).run(
      ARTICLE_CRAWL_JOB_TYPE,
      feedId,
      options.force ? 1 : 0,
      settings.useProxy ? 1 : 0,
      now,
      reextractCrawled ? 1 : 0,
      settings.cssSelector,
    );
  }

  // Reconcile any queued crawl jobs on this feed when settings change so they
  // run under the updated feed settings while honoring publisher Retry-After.
  const queuedRows = db
    .prepare(
      `
        SELECT j.id, j.payload, j.result,
               a.id AS article_id, a.summary, a.content, a.body_origin,
               COALESCE(a.saved, 0) AS saved,
               COALESCE(a.hidden, 0) AS hidden,
               COALESCE(a.rejected, 0) AS rejected,
               COALESCE(a.thumbs_down, 0) AS thumbs_down,
               a.cleared_at
        FROM jobs j
        LEFT JOIN articles a
          ON a.id = CASE WHEN json_valid(j.payload) = 1
                         THEN json_extract(j.payload, '$.articleId') END
        WHERE j.type = ?
          AND j.status = 'queued'
          AND json_valid(j.payload) = 1
          AND (
            json_extract(j.payload, '$.feedId') = ?
            OR a.feed_id = ?
          )
        ORDER BY j.created_at ASC, j.id ASC
      `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE, feedId, feedId) as Array<{
    id: string;
    payload: string | null;
    result: string | null;
    article_id: string | null;
    summary: string | null;
    content: string | null;
    body_origin: string | null;
    saved: number;
    hidden: number;
    rejected: number;
    thumbs_down: number;
    cleared_at: number | null;
  }>;

  let activeQueuedCount = queuedRows.length;
  const cancelledArticleIds: string[] = [];
  if (options.resetQueuedJobs !== false && queuedRows.length > 0) {
    const deleteQueued = db.prepare(
      "DELETE FROM jobs WHERE id = ? AND status = 'queued'",
    );
    const updateQueued = db.prepare(
      `
        UPDATE jobs
        SET attempts = 0,
            max_attempts = ?,
            scheduled_at = ?,
            error_message = '',
            result = ?,
            payload = ?
        WHERE id = ? AND status = 'queued'
      `,
    );
    activeQueuedCount = 0;
    for (const row of queuedRows) {
      if (!row.article_id) {
        deleteQueued.run(row.id);
        continue;
      }
      const origin = resolveArticleBodyOrigin({
        bodyOrigin: row.body_origin,
        summary: row.summary,
        content: row.content,
      });
      const forceCandidate = Boolean(
        options.force || (hasCustomSelector && origin === 'full'),
      );
      const reextractSelectorCandidate = Boolean(
        reextractCrawled && origin === 'crawled',
      );
      const savedWithBody =
        Boolean(row.saved) &&
        (origin === 'crawled' ||
          stripHtml(row.content || '').length >
            stripHtml(row.summary || '').length);
      const stillEligible =
        Boolean(feedRow?.enabled && feedRow?.fetch_full_text) &&
        row.cleared_at == null &&
        !row.hidden &&
        !row.rejected &&
        !row.thumbs_down &&
        !savedWithBody &&
        (forceCandidate ||
          reextractSelectorCandidate ||
          shouldCrawlArticleBody(origin, settings.cssSelector));
      if (!stillEligible) {
        deleteQueued.run(row.id);
        cancelledArticleIds.push(row.article_id);
        continue;
      }

      const parsed = parseJsonObject(row.payload);
      const sameProxy = Boolean(parsed.useProxy) === settings.useProxy;
      const retryFloor =
        !options.force && sameProxy
          ? (parseRetryAt(parseJsonObject(row.result).retryAt) ?? 0)
          : 0;
      const nextPayload: Record<string, unknown> = {
        ...parsed,
        articleId: row.article_id,
        feedId,
        cssSelector: settings.cssSelector,
        useProxy: settings.useProxy,
      };
      if (forceCandidate || reextractSelectorCandidate || hasCustomSelector) {
        nextPayload.force = true;
      } else {
        delete nextPayload.force;
      }
      const waveOffset =
        Math.floor(activeQueuedCount / MAX_CONCURRENT_ARTICLE_CRAWLS) *
        ARTICLE_CRAWL_BATCH_STAGGER_MS;
      const effectiveScheduledAt = Math.max(now + waveOffset, retryFloor);
      const nextResult =
        retryFloor > now ? JSON.stringify({ retryAt: retryFloor }) : '{}';
      updateQueued.run(
        DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
        effectiveScheduledAt,
        nextResult,
        JSON.stringify(nextPayload),
        row.id,
      );
      activeQueuedCount += 1;
    }
  }

  for (const articleId of cancelledArticleIds) {
    enqueuePostCrawlEnrichment(articleId, { feedId, now });
  }

  if (!feedRow?.enabled || !feedRow?.fetch_full_text) {
    setCrawlBackfillPending(db, feedId, false, now);
    return 0;
  }
  if (limit === 0) {
    return 0;
  }

  const rawCandidates = db
    .prepare(
      `
        SELECT a.id, a.body_origin, a.content, a.summary, a.fetched_at, COALESCE(a.saved, 0) AS saved
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.feed_id = ?
          AND f.enabled = 1
          AND f.fetch_full_text = 1
          AND a.cleared_at IS NULL
          AND COALESCE(a.read, 0) = 0
          AND COALESCE(a.hidden, 0) = 0
          AND COALESCE(a.rejected, 0) = 0
          AND COALESCE(a.thumbs_down, 0) = 0
          AND NOT EXISTS (
            SELECT 1 FROM jobs j
            WHERE j.type = ?
              AND j.status IN ('queued', 'processing')
              AND CASE WHEN json_valid(j.payload) = 1
                       THEN json_extract(j.payload, '$.articleId') END = +a.id
          )
        ORDER BY COALESCE(a.published_at, a.fetched_at) DESC,
                 a.fetched_at DESC,
                 a.id DESC
      `,
    )
    .all(feedId, ARTICLE_CRAWL_JOB_TYPE) as Array<{
    id: string;
    body_origin: string | null;
    content: string | null;
    summary: string | null;
    fetched_at: number;
    saved: number;
  }>;

  const hasOutdatedSelectorCrawlStmt = reextractCrawled
    ? db.prepare(
        `
          SELECT 1 FROM jobs
          WHERE type = ?
            AND status = 'completed'
            AND CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.articleId') END = ?
            AND TRIM(COALESCE(
                  CASE WHEN json_valid(payload) = 1
                       THEN json_extract(payload, '$.cssSelector') END,
                  ''
                )) != ?
          LIMIT 1
        `,
      )
    : null;

  const selected: Array<{ id: string; force: boolean }> = [];
  let hasMoreCandidates = false;
  for (const candidate of rawCandidates) {
    const origin = resolveArticleBodyOrigin({
      bodyOrigin: candidate.body_origin,
      summary: candidate.summary,
      content: candidate.content,
    });
    if (
      candidate.saved &&
      (origin === 'crawled' ||
        stripHtml(candidate.content || '').length >
          stripHtml(candidate.summary || '').length)
    ) {
      continue;
    }
    const forceCandidate = Boolean(
      options.force || (hasCustomSelector && origin === 'full'),
    );
    const reextractSelectorCandidate = Boolean(
      reextractCrawled &&
      origin === 'crawled' &&
      hasOutdatedSelectorCrawlStmt?.get(
        ARTICLE_CRAWL_JOB_TYPE,
        candidate.id,
        settings.cssSelector,
      ),
    );
    if (
      !forceCandidate &&
      !reextractSelectorCandidate &&
      !shouldCrawlArticleBody(origin, settings.cssSelector)
    ) {
      continue;
    }
    if (
      options.minFetchedAt !== undefined &&
      !reextractSelectorCandidate &&
      candidate.fetched_at < options.minFetchedAt
    ) {
      continue;
    }
    if (
      !options.force &&
      !reextractSelectorCandidate &&
      hasBlockingArticleCrawlJob(candidate.id, settings, now, db)
    ) {
      continue;
    }
    if (selected.length >= limit) {
      hasMoreCandidates = true;
      break;
    }
    selected.push({
      id: candidate.id,
      force: Boolean(
        forceCandidate || reextractSelectorCandidate || hasCustomSelector,
      ),
    });
  }
  setCrawlBackfillPending(db, feedId, hasMoreCandidates, now);

  let queuedCount = 0;
  const baseWaveIndex = activeQueuedCount;
  for (let i = 0; i < selected.length; i++) {
    const entry = selected[i]!;
    const scheduledAt =
      now +
      Math.floor((baseWaveIndex + i) / MAX_CONCURRENT_ARTICLE_CRAWLS) *
        ARTICLE_CRAWL_BATCH_STAGGER_MS;
    const job = enqueueArticleCrawl(entry.id, {
      feedId,
      cssSelector: settings.cssSelector,
      useProxy: settings.useProxy,
      now,
      scheduledAt,
      force: entry.force,
    });
    if (job) queuedCount += 1;
  }

  return queuedCount;
}

export function enqueueUnreadStubCrawlsForFeed(
  feedId: string,
  options: {
    now?: number;
    limit?: number;
    force?: boolean;
    clearTombstones?: boolean;
    reextractCrawledWithSelector?: boolean;
    db?: ReturnType<typeof getDb>;
  } = {},
): number {
  return requeueUnreadArticleCrawlsForFeed(feedId, {
    limit: options.limit,
    now: options.now,
    force: options.force,
    clearFinishedTombstones: Boolean(options.clearTombstones),
    resetQueuedJobs: true,
    reextractCrawledWithSelector: options.reextractCrawledWithSelector,
    db: options.db,
  });
}

export function enqueueArticleCrawlBackfill(
  options: {
    now?: number;
    limit?: number;
    db?: ReturnType<typeof getDb>;
  } = {},
): number {
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const requestedLimit = Math.floor(
    options.limit ?? DEFAULT_FEED_CRAWL_BACKFILL_LIMIT,
  );
  const maxActive = Number.isFinite(requestedLimit)
    ? Math.max(0, Math.min(DEFAULT_FEED_CRAWL_BACKFILL_LIMIT, requestedLimit))
    : 0;
  if (maxActive === 0) return 0;

  const enabledFullTextFeeds = db
    .prepare(
      `SELECT id FROM feeds
       WHERE enabled = 1 AND fetch_full_text = 1
       ORDER BY updated_at ASC, id ASC`,
    )
    .all() as Array<{ id: string }>;
  if (enabledFullTextFeeds.length === 0) {
    db.prepare('DELETE FROM app_settings WHERE key LIKE ?').run(
      `${CRAWL_BACKFILL_PENDING_PREFIX}%`,
    );
    return 0;
  }

  const active = db
    .prepare(
      `SELECT COUNT(*) AS count FROM jobs
       WHERE type = ? AND status IN ('queued', 'processing')`,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE) as { count: number };
  let remaining = Math.max(0, maxActive - Number(active.count));
  if (remaining === 0) return 0;

  const pendingFeeds = db
    .prepare(
      `SELECT substr(key, ?) AS feed_id
       FROM app_settings
       WHERE key LIKE ?
       ORDER BY updated_at ASC, key ASC`,
    )
    .all(
      CRAWL_BACKFILL_PENDING_PREFIX.length + 1,
      `${CRAWL_BACKFILL_PENDING_PREFIX}%`,
    ) as Array<{ feed_id: string }>;

  const pendingFeedSet = new Set<string>();
  const orderedFeedIds: string[] = [];
  const seenFeedIds = new Set<string>();
  const enabledIdSet = new Set(enabledFullTextFeeds.map((row) => row.id));
  for (const row of pendingFeeds) {
    if (!row.feed_id) continue;
    if (!enabledIdSet.has(row.feed_id)) {
      setCrawlBackfillPending(db, row.feed_id, false, now);
      continue;
    }
    pendingFeedSet.add(row.feed_id);
    if (!seenFeedIds.has(row.feed_id)) {
      seenFeedIds.add(row.feed_id);
      orderedFeedIds.push(row.feed_id);
    }
  }
  for (const row of enabledFullTextFeeds) {
    if (!seenFeedIds.has(row.id)) {
      seenFeedIds.add(row.id);
      orderedFeedIds.push(row.id);
    }
  }

  const retentionCutoff = now - 30 * 24 * 60 * 60 * 1000;
  let totalQueued = 0;
  for (const feedId of orderedFeedIds) {
    if (remaining <= 0) break;
    const added = requeueUnreadArticleCrawlsForFeed(feedId, {
      limit: remaining,
      now,
      minFetchedAt: pendingFeedSet.has(feedId) ? undefined : retentionCutoff,
      clearFinishedTombstones: false,
      resetQueuedJobs: false,
      reextractCrawledWithSelector: true,
      db,
    });
    totalQueued += added;
    remaining = Math.max(0, remaining - added);
  }
  return totalQueued;
}

export function retryFailedArticleCrawlsForFeed(
  feedId: string,
  options: {
    limit?: number;
    now?: number;
    db?: ReturnType<typeof getDb>;
  } = {},
): number {
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const requestedLimit = Math.floor(
    options.limit ?? MAX_MANUAL_CRAWL_RETRY_BATCH,
  );
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(0, Math.min(MAX_MANUAL_CRAWL_RETRY_BATCH, requestedLimit))
    : 0;
  if (limit === 0) return 0;

  return db
    .transaction(() => {
      const feedRow = db
        .prepare(
          'SELECT enabled, fetch_full_text, css_selector, use_proxy FROM feeds WHERE id = ?',
        )
        .get(feedId) as
        | {
            enabled: number | null;
            fetch_full_text: number | null;
            css_selector: string | null;
            use_proxy: number | null;
          }
        | undefined;
      if (!feedRow?.enabled || !feedRow?.fetch_full_text) return 0;

      const settings = normalizeCrawlSettings(
        feedRow.css_selector,
        feedRow.use_proxy,
      );
      const hasCustomSelector = settings.cssSelector.length > 0;

      const failedRows = db
        .prepare(
          `
            SELECT j.id, a.id AS article_id
            FROM jobs j
            JOIN articles a ON a.id = CASE
              WHEN json_valid(j.payload) = 1
              THEN json_extract(j.payload, '$.articleId')
            END
            WHERE j.type = ?
              AND j.status = 'failed'
              AND a.feed_id = ?
              AND a.cleared_at IS NULL
              AND COALESCE(a.hidden, 0) = 0
              AND COALESCE(a.rejected, 0) = 0
              AND COALESCE(a.thumbs_down, 0) = 0
              AND NOT EXISTS (
                SELECT 1 FROM jobs active
                WHERE active.type = ?
                  AND active.status IN ('queued', 'processing')
                  AND CASE WHEN json_valid(active.payload) = 1
                           THEN json_extract(active.payload, '$.articleId') END = a.id
              )
            ORDER BY COALESCE(j.completed_at, j.created_at) DESC, j.id DESC
          `,
        )
        .all(ARTICLE_CRAWL_JOB_TYPE, feedId, ARTICLE_CRAWL_JOB_TYPE) as Array<{
        id: string;
        article_id: string;
      }>;

      const seenArticles = new Set<string>();
      const primaryRows: Array<{ id: string; article_id: string }> = [];
      const duplicateJobIds: string[] = [];
      for (const row of failedRows) {
        if (seenArticles.has(row.article_id)) {
          duplicateJobIds.push(row.id);
          continue;
        }
        seenArticles.add(row.article_id);
        if (primaryRows.length < limit) {
          primaryRows.push(row);
        }
      }

      if (duplicateJobIds.length > 0) {
        const placeholders = duplicateJobIds.map(() => '?').join(', ');
        db.prepare(`DELETE FROM jobs WHERE id IN (${placeholders})`).run(
          ...duplicateJobIds,
        );
      }

      const requeueStmt = db.prepare(
        `
          UPDATE jobs
          SET status = 'queued',
              payload = ?,
              result = '{}',
              error_message = '',
              attempts = 0,
              max_attempts = ?,
              scheduled_at = ?,
              started_at = NULL,
              completed_at = NULL
          WHERE id = ? AND status = 'failed'
        `,
      );
      let queued = 0;
      primaryRows.forEach((row, idx) => {
        const scheduledAt =
          now +
          Math.floor(idx / MAX_CONCURRENT_ARTICLE_CRAWLS) *
            ARTICLE_CRAWL_BATCH_STAGGER_MS;
        const payload: ArticleCrawlJobPayload = {
          articleId: row.article_id,
          feedId,
          cssSelector: settings.cssSelector,
          useProxy: settings.useProxy,
          ...(hasCustomSelector ? { force: true } : {}),
        };
        const res = requeueStmt.run(
          JSON.stringify(payload),
          DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
          scheduledAt,
          row.id,
        );
        if (res.changes > 0) queued += 1;
      });
      return queued;
    })
    .immediate();
}

export function retryFailedArticleCrawls(
  options: {
    limit?: number;
    now?: number;
    db?: ReturnType<typeof getDb>;
  } = {},
): { queued: number; limit: number } {
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const requestedLimit = Math.floor(
    options.limit ?? MAX_MANUAL_CRAWL_RETRY_BATCH,
  );
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(0, Math.min(MAX_MANUAL_CRAWL_RETRY_BATCH, requestedLimit))
    : 0;
  if (limit === 0) return { queued: 0, limit: 0 };

  const queued = db
    .transaction(() => {
      const failedRows = db
        .prepare(
          `
            SELECT j.id,
                   a.id AS article_id,
                   a.feed_id,
                   f.css_selector,
                   f.use_proxy
            FROM jobs j
            JOIN articles a ON a.id = CASE
              WHEN json_valid(j.payload) = 1
              THEN json_extract(j.payload, '$.articleId')
            END
            JOIN feeds f ON f.id = a.feed_id
            WHERE j.type = ?
              AND j.status = 'failed'
              AND f.enabled = 1
              AND f.fetch_full_text = 1
              AND a.cleared_at IS NULL
              AND COALESCE(a.hidden, 0) = 0
              AND COALESCE(a.rejected, 0) = 0
              AND COALESCE(a.thumbs_down, 0) = 0
              AND NOT EXISTS (
                SELECT 1 FROM jobs active
                WHERE active.type = ?
                  AND active.status IN ('queued', 'processing')
                  AND CASE WHEN json_valid(active.payload) = 1
                           THEN json_extract(active.payload, '$.articleId') END = a.id
              )
            ORDER BY COALESCE(j.completed_at, j.created_at) DESC, j.id DESC
          `,
        )
        .all(ARTICLE_CRAWL_JOB_TYPE, ARTICLE_CRAWL_JOB_TYPE) as Array<{
        id: string;
        article_id: string;
        feed_id: string;
        css_selector: string | null;
        use_proxy: number | null;
      }>;

      const seenArticles = new Set<string>();
      const primaryRows: typeof failedRows = [];
      const duplicateJobIds: string[] = [];
      for (const row of failedRows) {
        if (seenArticles.has(row.article_id)) {
          duplicateJobIds.push(row.id);
          continue;
        }
        seenArticles.add(row.article_id);
        if (primaryRows.length < limit) {
          primaryRows.push(row);
        }
      }

      if (duplicateJobIds.length > 0) {
        const placeholders = duplicateJobIds.map(() => '?').join(', ');
        db.prepare(`DELETE FROM jobs WHERE id IN (${placeholders})`).run(
          ...duplicateJobIds,
        );
      }

      const requeueStmt = db.prepare(
        `
          UPDATE jobs
          SET status = 'queued',
              payload = ?,
              result = '{}',
              error_message = '',
              attempts = 0,
              max_attempts = ?,
              scheduled_at = ?,
              started_at = NULL,
              completed_at = NULL
          WHERE id = ? AND status = 'failed'
        `,
      );
      let count = 0;
      primaryRows.forEach((row, idx) => {
        const settings = normalizeCrawlSettings(
          row.css_selector,
          row.use_proxy,
        );
        const scheduledAt =
          now +
          Math.floor(idx / MAX_CONCURRENT_ARTICLE_CRAWLS) *
            ARTICLE_CRAWL_BATCH_STAGGER_MS;
        const payload: ArticleCrawlJobPayload = {
          articleId: row.article_id,
          feedId: row.feed_id,
          cssSelector: settings.cssSelector,
          useProxy: settings.useProxy,
          ...(settings.cssSelector ? { force: true } : {}),
        };
        const res = requeueStmt.run(
          JSON.stringify(payload),
          DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
          scheduledAt,
          row.id,
        );
        if (res.changes > 0) count += 1;
      });
      return count;
    })
    .immediate();

  return { queued, limit };
}

export function enqueueAiProcess(
  articleId: string,
  options: { feedId?: string; now?: number; interactive?: boolean } = {},
): JobRecord | null {
  const db = getDb();
  const articleFeed = options.feedId
    ? undefined
    : (db
        .prepare(
          `SELECT a.feed_id, f.enabled
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.id = ?`,
        )
        .get(articleId) as { feed_id: string; enabled: number } | undefined);
  const resolvedFeedId = options.feedId ?? articleFeed?.feed_id;
  if (options.feedId) {
    const feed = db
      .prepare('SELECT enabled FROM feeds WHERE id = ?')
      .get(options.feedId) as { enabled: number } | undefined;
    if (feed && !feed.enabled) return null;
  } else if (articleFeed && !articleFeed.enabled) {
    return null;
  }
  if (
    !canAnalyzeExistingArticle(articleId, {
      interactive: options.interactive,
      db,
    })
  ) {
    return null;
  }

  return enqueueJob(
    AI_PROCESS_JOB_TYPE,
    {
      articleId,
      feedId: resolvedFeedId,
      ...(options.interactive ? { interactive: true } : {}),
    },
    'articleId',
    articleId,
    {
      now: options.now,
      maxAttempts: DEFAULT_AI_PROCESS_MAX_ATTEMPTS,
    },
  );
}

export function enqueueAiForEligibleArticles(
  articleIds: readonly string[],
  options: { now?: number } = {},
): number {
  if (!isAiProcessingConfigured()) return 0;
  const uniqueIds = [
    ...new Set(articleIds.map((id) => id.trim()).filter(Boolean)),
  ];
  if (!uniqueIds.length) return 0;

  const db = getDb();
  const now = options.now ?? Date.now();
  markTrackedReadyRowsWithChangedPromptsStale(db, now);

  const candidateRows = db
    .prepare(
      `SELECT a.id, a.feed_id, a.summary, a.content, am.analysis_status
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       LEFT JOIN article_ai_metadata am ON am.article_id = a.id
       WHERE a.id IN (SELECT value FROM json_each(?))
         AND f.enabled = 1
         AND a.cleared_at IS NULL
         AND COALESCE(a.rejected, 0) = 0
         AND COALESCE(a.thumbs_down, 0) = 0
         AND (
           am.article_id IS NULL
           OR am.analysis_status IN ('pending', 'failed', 'skipped')
           OR (am.analysis_status = 'ready' AND am.processed_at IS NULL)
         )
         AND NOT EXISTS (
           SELECT 1 FROM jobs crawl
           WHERE crawl.type = 'article_crawl'
             AND crawl.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(crawl.payload) = 1
                      THEN json_extract(crawl.payload, '$.articleId') END = +a.id
         )`,
    )
    .all(JSON.stringify(uniqueIds)) as Array<{
    id: string;
    feed_id: string;
    summary: string | null;
    content: string | null;
    analysis_status: string | null;
  }>;

  if (candidateRows.length === 0) return 0;

  const resetMetadata = db.prepare(
    `UPDATE article_ai_metadata
     SET analysis_status = 'pending', analysis_error = '', processed_at = NULL
     WHERE article_id = ? AND analysis_status IN ('failed', 'skipped')`,
  );

  let queued = 0;
  for (const row of candidateRows) {
    if (!hasArticleAnalysisText(row.summary, row.content)) continue;
    const interactive = hasInteractiveCrawlUpgrade(row.id, db);
    if (!canAnalyzeExistingArticle(row.id, { interactive, db })) continue;

    const job = enqueueAiProcess(row.id, {
      feedId: row.feed_id,
      now,
      ...(interactive ? { interactive: true } : {}),
    });
    if (!job) continue;
    if (row.analysis_status === 'failed' || row.analysis_status === 'skipped') {
      resetMetadata.run(row.id);
    }
    queued += 1;
  }
  return queued;
}

export function enqueueAiProcessBatch(
  articleIds: string[],
  options: { feedId?: string; now?: number; db?: Database.Database } = {},
): number {
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return 0;

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const runBatch = (): number => {
    if (options.feedId) {
      const feed = db
        .prepare('SELECT enabled FROM feeds WHERE id = ?')
        .get(options.feedId) as { enabled: number } | undefined;
      if (feed && !feed.enabled) return 0;
    }

    const ineligibleIds = new Set<string>();
    for (
      let offset = 0;
      offset < uniqueIds.length;
      offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
    ) {
      const chunk = uniqueIds.slice(
        offset,
        offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE,
      );
      const rows = db
        .prepare(
          `SELECT a.id, a.saved, a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
                  f.enabled AS feed_enabled
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.id IN (${chunk.map(() => '?').join(', ')})`,
        )
        .all(...chunk) as Array<{
        id: string;
        saved: number | null;
        hidden: number | null;
        rejected: number | null;
        thumbs_down: number | null;
        cleared_at: number | null;
        feed_enabled: number | null;
      }>;
      for (const row of rows) {
        if (
          !row.feed_enabled ||
          row.cleared_at != null ||
          row.rejected ||
          row.thumbs_down ||
          (row.hidden && !row.saved) ||
          (row.hidden &&
            row.saved &&
            !canAnalyzeExistingArticle(row.id, { db }))
        ) {
          ineligibleIds.add(row.id);
        }
      }
    }

    const eligibleIds = uniqueIds.filter((id) => !ineligibleIds.has(id));
    if (!eligibleIds.length) return 0;

    const activeIds = readActiveArticleJobIds(
      db,
      AI_PROCESS_JOB_TYPE,
      eligibleIds,
    );
    const payloads: AiProcessJobPayload[] = [];
    for (const articleId of eligibleIds) {
      if (activeIds.has(articleId)) continue;
      payloads.push({ articleId, feedId: options.feedId });
    }

    return insertQueuedJobsBatch(
      db,
      AI_PROCESS_JOB_TYPE,
      payloads,
      DEFAULT_AI_PROCESS_MAX_ATTEMPTS,
      now,
    );
  };

  return db.inTransaction ? runBatch() : db.transaction(runBatch).immediate();
}

export function enqueueJevProcessBatch(
  articleIds: string[],
  options: { feedId?: string; now?: number; db?: Database.Database } = {},
): number {
  if (!isRankingProviderConfigured()) return 0;
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return 0;

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const runBatch = (): number => {
    const active = db
      .prepare(
        `SELECT COUNT(*) AS count FROM jobs
         WHERE type = ? AND status IN ('queued', 'processing')`,
      )
      .get(JEV_PROCESS_JOB_TYPE) as { count: number };
    const remainingCapacity = Math.max(
      0,
      DEFAULT_JEV_QUEUE_CAPACITY - Number(active.count),
    );
    if (remainingCapacity === 0) return 0;

    const activeArticleSet = new Set<string>();
    for (
      let offset = 0;
      offset < uniqueIds.length;
      offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
    ) {
      const chunk = uniqueIds.slice(
        offset,
        offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE,
      );
      const rows = db
        .prepare(
          `SELECT a.id FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.id IN (${chunk.map(() => '?').join(', ')})
             AND f.enabled = 1
             AND a.cleared_at IS NULL
             AND COALESCE(a.hidden, 0) = 0
             AND COALESCE(a.rejected, 0) = 0
             AND COALESCE(a.thumbs_down, 0) = 0`,
        )
        .all(...chunk) as Array<{ id: string }>;
      for (const row of rows) {
        activeArticleSet.add(row.id);
      }
    }

    const eligibleIds = uniqueIds.filter((id) => activeArticleSet.has(id));
    if (!eligibleIds.length) return 0;

    const activeJobIds = readActiveArticleJobIds(
      db,
      JEV_PROCESS_JOB_TYPE,
      eligibleIds,
    );
    const payloads: JevProcessJobPayload[] = [];
    for (const articleId of eligibleIds) {
      if (activeJobIds.has(articleId)) continue;
      payloads.push({ articleId, feedId: options.feedId });
      if (payloads.length >= remainingCapacity) break;
    }

    return insertQueuedJobsBatch(
      db,
      JEV_PROCESS_JOB_TYPE,
      payloads,
      DEFAULT_JEV_PROCESS_MAX_ATTEMPTS,
      now,
    );
  };

  return db.inTransaction ? runBatch() : db.transaction(runBatch).immediate();
}

export function enqueueJevProcess(
  articleId: string,
  options: { feedId?: string; now?: number; feedback?: boolean } = {},
): JobRecord | null {
  if (!isRankingProviderConfigured()) return null;
  const db = getDb();
  const isActiveArticle = db
    .prepare(
      `SELECT 1 FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ?
         AND f.enabled = 1
         AND a.cleared_at IS NULL
         AND COALESCE(a.hidden, 0) = 0
         AND COALESCE(a.rejected, 0) = 0
         AND COALESCE(a.thumbs_down, 0) = 0`,
    )
    .get(articleId);
  if (!isActiveArticle) return null;

  if (!options.feedback) {
    const now = options.now ?? Date.now();
    const enqueueTx = db.transaction(() => {
      const existing = readActiveJob(
        JEV_PROCESS_JOB_TYPE,
        'articleId',
        articleId,
      );
      if (existing) return existing;
      const active = db
        .prepare(
          `SELECT COUNT(*) AS count FROM jobs
           WHERE type = ? AND status IN ('queued', 'processing')`,
        )
        .get(JEV_PROCESS_JOB_TYPE) as { count: number };
      if (Number(active.count) >= DEFAULT_JEV_QUEUE_CAPACITY) return null;
      const id = crypto.randomUUID();
      db.prepare(
        `INSERT INTO jobs (
          id, type, status, payload, result, error_message, attempts,
          max_attempts, scheduled_at, created_at
        ) VALUES (?, ?, 'queued', ?, '{}', '', 0, ?, ?, ?)`,
      ).run(
        id,
        JEV_PROCESS_JOB_TYPE,
        JSON.stringify({ articleId, feedId: options.feedId }),
        DEFAULT_JEV_PROCESS_MAX_ATTEMPTS,
        now,
        now,
      );
      return readJob(id) as JobRecord;
    });
    return enqueueTx.immediate();
  }

  const now = options.now ?? Date.now();
  const enqueueTx = db.transaction(() => {
    const activeRows = db
      .prepare(
        `SELECT * FROM jobs
         WHERE type = ? AND status IN ('queued', 'processing')
           AND CASE WHEN json_valid(payload) = 1
                    THEN json_extract(payload, '$.articleId') END = ?
         ORDER BY CASE status WHEN 'queued' THEN 0 ELSE 1 END, created_at ASC`,
      )
      .all(JEV_PROCESS_JOB_TYPE, articleId) as RawJobRow[];
    const queued = activeRows.find((row) => row.status === 'queued');
    if (queued) {
      db.prepare(
        `UPDATE jobs
         SET payload = json_set(payload, '$.feedback', 1, '$.backfill', 0),
             scheduled_at = CASE
               WHEN attempts = 0 THEN MIN(COALESCE(scheduled_at, ?), ?)
               ELSE scheduled_at
             END
         WHERE id = ? AND status = 'queued'`,
      ).run(now, now, queued.id);
      return readJob(queued.id) || toJobRecord(queued);
    }

    const active = db
      .prepare(
        `SELECT COUNT(*) AS count FROM jobs
         WHERE type = ? AND status IN ('queued', 'processing')`,
      )
      .get(JEV_PROCESS_JOB_TYPE) as { count: number };
    if (Number(active.count) >= DEFAULT_JEV_QUEUE_CAPACITY) return null;

    const id = crypto.randomUUID();
    db.prepare(
      `INSERT INTO jobs (
        id, type, status, payload, result, error_message, attempts,
        max_attempts, scheduled_at, created_at
      ) VALUES (?, ?, 'queued', ?, '{}', '', 0, ?, ?, ?)`,
    ).run(
      id,
      JEV_PROCESS_JOB_TYPE,
      JSON.stringify({
        articleId,
        feedId: options.feedId,
        feedback: true,
      } satisfies JevProcessJobPayload),
      DEFAULT_JEV_PROCESS_MAX_ATTEMPTS,
      now,
      now,
    );
    return readJob(id) as JobRecord;
  });

  return enqueueTx.immediate();
}

/**
 * Queue a bounded batch of existing articles without a Jev score. Active jobs
 * and completed backfill jobs are tombstones. Failed jobs get one backfill
 * recovery after a cooldown; a failed recovery is a permanent tombstone.
 */
export function enqueueJevBackfill(
  options: { now?: number; limit?: number } = {},
): number {
  if (!isRankingProviderConfigured()) return 0;

  const requestedLimit = Math.floor(
    options.limit ?? DEFAULT_JEV_BACKFILL_BATCH_SIZE,
  );
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(0, Math.min(DEFAULT_JEV_BACKFILL_BATCH_SIZE, requestedLimit))
    : 0;
  if (limit === 0) return 0;

  const db = getDb();
  const now = options.now ?? Date.now();
  const aiProcessingEnabled = isAiProcessingConfigured();
  const enqueueTx = db.transaction(() => {
    const active = db
      .prepare(
        `SELECT COUNT(*) AS count FROM jobs
         WHERE type = ? AND status IN ('queued', 'processing')`,
      )
      .get(JEV_PROCESS_JOB_TYPE) as { count: number };
    const remainingCapacity = Math.max(
      0,
      DEFAULT_JEV_QUEUE_CAPACITY - Number(active.count),
    );
    const batchSize = Math.min(limit, remainingCapacity);
    if (batchSize === 0) return 0;

    const feedbackRevision = getRankingFeedbackRevision(db);
    const latestFeedbackAt = getLatestRankingFeedbackTimestamp(db);

    const candidates = db
      .prepare(
        `SELECT a.id, a.feed_id,
                CASE WHEN EXISTS (
                  SELECT 1 FROM jobs j
                  WHERE j.type = 'jev_process'
                    AND CASE WHEN json_valid(j.payload) = 1
                             THEN json_extract(j.payload, '$.articleId') END = +a.id
                    AND j.status = 'failed'
                    AND COALESCE(j.completed_at, j.created_at) <= ?
                ) THEN 1 ELSE 0 END AS backfill_recovery
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE f.enabled = 1
           AND a.cleared_at IS NULL
           AND a.jev_score IS NULL
           AND COALESCE(a.hidden, 0) = 0
           AND COALESCE(a.rejected, 0) = 0
           AND COALESCE(a.thumbs_down, 0) = 0
           AND NOT EXISTS (
             SELECT 1 FROM ranking_refresh_queue r
             WHERE r.article_id = a.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM jobs crawl
             WHERE crawl.type = 'article_crawl'
               AND crawl.status IN ('queued', 'processing')
               AND CASE WHEN json_valid(crawl.payload) = 1
                        THEN json_extract(crawl.payload, '$.articleId') END = +a.id
           )
           AND (? = 0 OR NOT EXISTS (
             SELECT 1 FROM jobs ai
             WHERE ai.type = 'ai_process'
               AND ai.status IN ('queued', 'processing')
               AND CASE WHEN json_valid(ai.payload) = 1
                        THEN json_extract(ai.payload, '$.articleId') END = +a.id
           ))
           AND NOT EXISTS (
             SELECT 1 FROM jobs j
             WHERE j.type = 'jev_process'
               AND CASE WHEN json_valid(j.payload) = 1
                        THEN json_extract(j.payload, '$.articleId')
                   -- Remove column affinity so SQLite can seek the JSON expression index.
                   END = +a.id
               AND (
                 j.status IN ('queued', 'processing')
                 OR (j.status = 'completed'
                     AND CASE WHEN json_valid(j.payload) = 1
                              THEN json_extract(j.payload, '$.backfill') END = 1
                     AND (
                       ? IS NULL
                       OR COALESCE(j.completed_at, j.created_at, 0) > ?
                       OR (
                         COALESCE(j.completed_at, j.created_at, 0) = ?
                         AND CASE WHEN json_valid(j.result) = 1
                                  THEN CAST(COALESCE(json_extract(j.result, '$.feedbackRevision'), -1) AS INTEGER)
                                  ELSE -1 END >= ?
                         AND CASE WHEN json_valid(j.result) = 1
                                  THEN CAST(COALESCE(json_extract(j.result, '$.feedbackTimestamp'), -1) AS INTEGER)
                                  ELSE -1 END >= ?
                       )
                     ))
                 OR (j.status = 'failed'
                     AND (
                       CASE WHEN json_valid(j.payload) = 1
                            THEN json_extract(j.payload, '$.backfillRecovery') END = 1
                       OR COALESCE(j.completed_at, j.created_at) > ?
                     ))
               )
           )
         ORDER BY a.fetched_at DESC, a.id DESC
         LIMIT ?`,
      )
      .all(
        now - FAILED_JEV_BACKFILL_COOLDOWN_MS,
        aiProcessingEnabled ? 1 : 0,
        latestFeedbackAt,
        latestFeedbackAt,
        latestFeedbackAt,
        feedbackRevision,
        latestFeedbackAt,
        now - FAILED_JEV_BACKFILL_COOLDOWN_MS,
        batchSize,
      ) as Array<{
      id: string;
      feed_id: string;
      backfill_recovery: number;
    }>;

    const payloads: JevProcessJobPayload[] = candidates.map((article) => ({
      articleId: article.id,
      feedId: article.feed_id,
      backfill: true,
      ...(article.backfill_recovery ? { backfillRecovery: true } : {}),
    }));

    return insertQueuedJobsBatch(
      db,
      JEV_PROCESS_JOB_TYPE,
      payloads,
      DEFAULT_JEV_PROCESS_MAX_ATTEMPTS,
      now,
    );
  });

  return enqueueTx.immediate();
}

export function enqueueAiBackfill(
  options: { now?: number; limit?: number } = {},
): number {
  if (!isAiProcessingConfigured()) return 0;

  const requestedLimit = Math.floor(options.limit ?? 25);
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(0, Math.min(100, requestedLimit))
    : 0;
  if (limit === 0) return 0;

  const db = getDb();
  const now = options.now ?? Date.now();
  return db
    .transaction(() => {
      markTrackedReadyRowsWithChangedPromptsStale(db, now);

      const candidates = db
        .prepare(
          `SELECT a.id, a.feed_id, a.summary, a.content, am.analysis_status
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           LEFT JOIN article_ai_metadata am ON am.article_id = a.id
           WHERE f.enabled = 1
             AND a.cleared_at IS NULL
             AND COALESCE(a.rejected, 0) = 0
             AND COALESCE(a.thumbs_down, 0) = 0
             AND (
               (COALESCE(a.hidden, 0) = 0 AND COALESCE(a.read, 0) = 0)
               OR COALESCE(a.saved, 0) = 1
               OR (
                 COALESCE(a.hidden, 0) = 1
                 AND (
                   am.analysis_status = 'pending'
                   OR (
                     COALESCE(a.read, 0) = 1
                     AND (
                       am.article_id IS NULL
                       OR am.analysis_status IN ('failed', 'skipped')
                     )
                   )
                 )
               )
               OR EXISTS (
                 SELECT 1 FROM jobs ic
                 WHERE ic.type = 'article_crawl'
                   AND ic.status = 'completed'
                   AND CASE WHEN json_valid(ic.payload) = 1
                            THEN json_extract(ic.payload, '$.articleId') END = +a.id
                   AND CASE WHEN json_valid(ic.result) = 1
                            THEN json_extract(ic.result, '$.upgraded') END = 1
                   AND CASE WHEN json_valid(ic.result) = 1
                            THEN json_extract(ic.result, '$.source') END IN ('app_open', 'manual', 'archive')
               )
             )
             AND (
               am.article_id IS NULL
               OR am.analysis_status IN ('pending', 'failed', 'skipped')
               OR (am.analysis_status = 'ready' AND am.processed_at IS NULL)
             )
             AND NOT EXISTS (
               SELECT 1 FROM jobs ai
               WHERE ai.type = ?
                 AND ai.status IN ('queued', 'processing')
                 AND CASE WHEN json_valid(ai.payload) = 1
                          THEN json_extract(ai.payload, '$.articleId') END = +a.id
             )
             AND NOT EXISTS (
               SELECT 1 FROM jobs crawl
               WHERE crawl.type = 'article_crawl'
                 AND crawl.status IN ('queued', 'processing')
                 AND CASE WHEN json_valid(crawl.payload) = 1
                          THEN json_extract(crawl.payload, '$.articleId') END = +a.id
             )
           ORDER BY a.fetched_at DESC, a.id DESC
           LIMIT ?`,
        )
        .all(AI_PROCESS_JOB_TYPE, limit * 4) as Array<{
        id: string;
        feed_id: string;
        summary: string | null;
        content: string | null;
        analysis_status: string | null;
      }>;

      let queued = 0;
      const insert = db.prepare(
        `INSERT INTO jobs (
          id, type, status, payload, result, error_message, attempts,
          max_attempts, scheduled_at, created_at
        ) VALUES (?, ?, 'queued', ?, '{}', '', 0, ?, ?, ?)`,
      );
      const resetMetadata = db.prepare(
        `UPDATE article_ai_metadata
         SET analysis_status = 'pending', analysis_error = '', processed_at = NULL
         WHERE article_id = ? AND analysis_status IN ('failed', 'skipped')`,
      );

      for (const article of candidates) {
        const interactive = hasInteractiveCrawlUpgrade(article.id, db);
        if (!canAnalyzeExistingArticle(article.id, { interactive, db })) {
          if (article.analysis_status === 'pending') {
            settlePendingAiMetadataAsSkipped(article.id, now, db);
          }
          continue;
        }
        if (!hasArticleAnalysisText(article.summary, article.content)) {
          if (article.analysis_status === 'pending') {
            settlePendingAiMetadataAsSkipped(article.id, now, db);
          }
          continue;
        }
        insert.run(
          crypto.randomUUID(),
          AI_PROCESS_JOB_TYPE,
          JSON.stringify({
            articleId: article.id,
            feedId: article.feed_id,
            ...(interactive ? { interactive: true } : {}),
          } satisfies AiProcessJobPayload),
          DEFAULT_AI_PROCESS_MAX_ATTEMPTS,
          now,
          now,
        );
        if (
          article.analysis_status === 'failed' ||
          article.analysis_status === 'skipped'
        ) {
          resetMetadata.run(article.id);
        }
        queued += 1;
        if (queued >= limit) break;
      }
      return queued;
    })
    .immediate();
}

export function getJob(jobId: string): JobRecord | null {
  return readJob(jobId);
}

export function getLatestFeedFetchJob(feedId: string): JobRecord | null {
  const row = getDb()
    .prepare(
      `
        SELECT * FROM jobs
        WHERE type = ?
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.feedId') END = ?
        ORDER BY CASE status
                   WHEN 'processing' THEN 0
                   WHEN 'queued' THEN 1
                   ELSE 2
                 END ASC,
                 CASE WHEN status IN ('processing', 'queued') THEN created_at END ASC,
                 CASE WHEN status IN ('processing', 'queued') THEN id END ASC,
                 created_at DESC,
                 id DESC
        LIMIT 1
      `,
    )
    .get(FEED_FETCH_JOB_TYPE, feedId) as RawJobRow | undefined;
  return row ? toJobRecord(row) : null;
}

export function deleteJobsForFeeds(feedIds: string[], db = getDb()): number {
  if (feedIds.length === 0) return 0;
  clearCrawlBackfillPendingForFeeds(db, feedIds);
  const placeholders = feedIds.map(() => '?').join(', ');
  const result = db
    .prepare(
      `
        DELETE FROM jobs
        WHERE json_valid(payload) = 1
          AND (
            json_extract(payload, '$.feedId') IN (${placeholders})
            OR json_extract(payload, '$.articleId') IN (
              SELECT id FROM articles WHERE feed_id IN (${placeholders})
            )
          )
      `,
    )
    .run(...feedIds, ...feedIds);
  return result.changes;
}

export function cancelQueuedCrawlWorkForFeeds(
  feedIds: string[],
  db = getDb(),
): number {
  if (feedIds.length === 0) return 0;
  clearCrawlBackfillPendingForFeeds(db, feedIds);
  const placeholders = feedIds.map(() => '?').join(', ');
  const cancelledArticles = db
    .prepare(
      `
        SELECT DISTINCT
          json_extract(payload, '$.articleId') AS article_id,
          json_extract(payload, '$.feedId') AS feed_id
        FROM jobs
        WHERE status = 'queued'
          AND type = ?
          AND json_valid(payload) = 1
          AND (
            json_extract(payload, '$.feedId') IN (${placeholders})
            OR json_extract(payload, '$.articleId') IN (
              SELECT id FROM articles WHERE feed_id IN (${placeholders})
            )
          )
      `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE, ...feedIds, ...feedIds) as Array<{
    article_id: string | null;
    feed_id: string | null;
  }>;

  const result = db
    .prepare(
      `
        DELETE FROM jobs
        WHERE status = 'queued'
          AND type = ?
          AND json_valid(payload) = 1
          AND (
            json_extract(payload, '$.feedId') IN (${placeholders})
            OR json_extract(payload, '$.articleId') IN (
              SELECT id FROM articles WHERE feed_id IN (${placeholders})
            )
          )
      `,
    )
    .run(ARTICLE_CRAWL_JOB_TYPE, ...feedIds, ...feedIds);

  const now = Date.now();
  for (const row of cancelledArticles) {
    if (typeof row.article_id === 'string' && row.article_id) {
      enqueuePostCrawlEnrichment(row.article_id, {
        feedId: typeof row.feed_id === 'string' ? row.feed_id : undefined,
        now,
        db,
      });
    }
  }

  return result.changes;
}

export function cancelQueuedArticleWorkForFeeds(
  feedIds: string[],
  db = getDb(),
): number {
  if (feedIds.length === 0) return 0;
  clearCrawlBackfillPendingForFeeds(db, feedIds);
  const serializedFeedIds = JSON.stringify(feedIds);
  const now = Date.now();
  db.prepare(
    `
      UPDATE article_ai_metadata
      SET analysis_status = 'skipped',
          analysis_error = '',
          processed_at = COALESCE(processed_at, ?)
      WHERE (
        (
          analysis_status = 'failed'
          AND article_id IN (
            SELECT CASE WHEN json_valid(j.payload) = 1
                        THEN json_extract(j.payload, '$.articleId') END
            FROM jobs j
            WHERE j.status = 'queued'
              AND j.type = ?
              AND json_valid(j.payload) = 1
              AND (
                json_extract(j.payload, '$.feedId') IN (SELECT value FROM json_each(?))
                OR json_extract(j.payload, '$.articleId') IN (
                  SELECT id FROM articles
                  WHERE feed_id IN (SELECT value FROM json_each(?))
                )
              )
          )
        )
        OR (
          analysis_status = 'pending'
          AND article_id IN (
            SELECT id FROM articles
            WHERE feed_id IN (SELECT value FROM json_each(?))
          )
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM jobs active_ai
        WHERE active_ai.type = ?
          AND active_ai.status = 'processing'
          AND CASE WHEN json_valid(active_ai.payload) = 1
                   THEN json_extract(active_ai.payload, '$.articleId') END = article_ai_metadata.article_id
      )
    `,
  ).run(
    now,
    AI_PROCESS_JOB_TYPE,
    serializedFeedIds,
    serializedFeedIds,
    serializedFeedIds,
    AI_PROCESS_JOB_TYPE,
  );
  const jobResult = db
    .prepare(
      `
        DELETE FROM jobs
        WHERE status = 'queued'
          AND type IN (?, ?, ?)
          AND json_valid(payload) = 1
          AND (
            json_extract(payload, '$.feedId') IN (SELECT value FROM json_each(?))
            OR json_extract(payload, '$.articleId') IN (
              SELECT id FROM articles
              WHERE feed_id IN (SELECT value FROM json_each(?))
            )
          )
      `,
    )
    .run(
      ARTICLE_CRAWL_JOB_TYPE,
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
      serializedFeedIds,
      serializedFeedIds,
    );
  const refreshResult = db
    .prepare(
      `
        DELETE FROM ranking_refresh_queue
        WHERE article_id IN (
          SELECT id FROM articles
          WHERE feed_id IN (SELECT value FROM json_each(?))
        )
      `,
    )
    .run(serializedFeedIds);
  return jobResult.changes + refreshResult.changes;
}

export function cancelQueuedWorkForClearedArticles(
  feedId: string,
  db = getDb(),
): number {
  const now = Date.now();
  db.prepare(
    `
      UPDATE article_ai_metadata
      SET analysis_status = 'skipped',
          analysis_error = '',
          processed_at = COALESCE(processed_at, ?)
      WHERE analysis_status = 'pending'
        AND article_id IN (
          SELECT id FROM articles
          WHERE feed_id = ? AND cleared_at IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM jobs active_ai
          WHERE active_ai.type = ?
            AND active_ai.status = 'processing'
            AND CASE WHEN json_valid(active_ai.payload) = 1
                     THEN json_extract(active_ai.payload, '$.articleId') END = article_ai_metadata.article_id
        )
    `,
  ).run(now, feedId, AI_PROCESS_JOB_TYPE);
  const jobResult = db
    .prepare(
      `
        DELETE FROM jobs
        WHERE status = 'queued'
          AND type IN (?, ?, ?)
          AND json_valid(payload) = 1
          AND json_extract(payload, '$.articleId') IN (
            SELECT id FROM articles
            WHERE feed_id = ? AND cleared_at IS NOT NULL
          )
      `,
    )
    .run(
      ARTICLE_CRAWL_JOB_TYPE,
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
      feedId,
    );
  const refreshResult = db
    .prepare(
      `
        DELETE FROM ranking_refresh_queue
        WHERE article_id IN (
          SELECT id FROM articles
          WHERE feed_id = ? AND cleared_at IS NOT NULL
        )
      `,
    )
    .run(feedId);
  return jobResult.changes + refreshResult.changes;
}

export function getProviderCooldown(
  type: string,
  dbOrNow?: ReturnType<typeof getDb> | number,
  maybeNow?: number,
): number {
  const db =
    typeof dbOrNow === 'number' || dbOrNow === undefined ? getDb() : dbOrNow;
  const now = typeof dbOrNow === 'number' ? dbOrNow : (maybeNow ?? Date.now());
  const key = `provider_cooldown_${type}`;
  const row = db
    .prepare(
      'SELECT CAST(value AS INTEGER) AS due FROM app_settings WHERE key = ?',
    )
    .get(key) as { due: number } | undefined;
  const due = Number(row?.due ?? 0);
  if (!Number.isFinite(due) || due <= 0) return 0;
  const maxDue = now + MAX_RETRY_DELAY_MS;
  if (due > maxDue) {
    const updateStmt = db.prepare(
      'UPDATE app_settings SET value = ?, updated_at = ? WHERE key = ?',
    ) as { run?: (...args: unknown[]) => unknown } | undefined;
    updateStmt?.run?.(String(maxDue), now, key);
    return maxDue;
  }
  return due;
}

export function setProviderCooldown(
  type: string,
  retryAt: number,
  now = Date.now(),
): void {
  if (!Number.isFinite(retryAt) || retryAt <= 0) return;
  const maxRetryAt = now + MAX_RETRY_DELAY_MS;
  const boundedRetryAt = Math.min(Math.round(retryAt), maxRetryAt);
  getDb()
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = CAST(MIN(MAX(CAST(app_settings.value AS INTEGER), CAST(excluded.value AS INTEGER)), ?) AS TEXT),
       updated_at = excluded.updated_at`,
    )
    .run(`provider_cooldown_${type}`, String(boundedRetryAt), now, maxRetryAt);
}

export function getNextQueuedJobAt(now = Date.now()): number | null {
  const db = getDb();
  clampQueuedJobSchedules(db, now);
  const rankingProviderConfigured = isRankingProviderConfigured();
  const aiConfigured = isAiProcessingConfigured();
  const jevCooldown = getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, now);
  const row = db
    .prepare(
      `
        SELECT MIN(scheduled_at) AS scheduled_at FROM (
          SELECT MIN(MAX(
            COALESCE(scheduled_at, created_at),
            CASE type
              WHEN 'ai_process' THEN ?
              WHEN 'jev_process' THEN MAX(
                ?,
                COALESCE((
                  SELECT q.not_before FROM ranking_refresh_queue q
                  WHERE q.article_id = CASE
                    WHEN json_valid(jobs.payload) = 1
                    THEN json_extract(jobs.payload, '$.articleId')
                  END
                ), 0)
              )
              ELSE 0
            END
          )) AS scheduled_at
          FROM jobs
          WHERE status = 'queued' AND attempts < max_attempts
            AND (? = 1 OR type != ?)
            AND (? = 1 OR type != ?)
            AND (
              type != ?
              OR NOT EXISTS (
                SELECT 1 FROM feeds f
                WHERE f.id = CASE
                  WHEN json_valid(jobs.payload) = 1
                  THEN json_extract(jobs.payload, '$.feedId')
                END
                AND f.enabled = 0
              )
            )
            AND (
              type NOT IN (?, ?)
              OR NOT EXISTS (
                SELECT 1 FROM jobs crawl
                WHERE crawl.type = ?
                  AND crawl.status IN ('queued', 'processing')
                  AND CASE WHEN json_valid(crawl.payload) = 1
                           THEN json_extract(crawl.payload, '$.articleId') END =
                      CASE WHEN json_valid(jobs.payload) = 1
                           THEN json_extract(jobs.payload, '$.articleId') END
              )
            )
            AND (
              ? = 0
              OR type != ?
              OR (json_valid(jobs.payload) = 1 AND json_extract(jobs.payload, '$.feedback') = 1)
              OR NOT EXISTS (
                SELECT 1 FROM jobs ai
                WHERE ai.type = ?
                  AND ai.status IN ('queued', 'processing')
                  AND CASE WHEN json_valid(ai.payload) = 1
                           THEN json_extract(ai.payload, '$.articleId') END =
                      CASE WHEN json_valid(jobs.payload) = 1
                           THEN json_extract(jobs.payload, '$.articleId') END
              )
            )
          UNION ALL
          SELECT MIN(CASE WHEN ? = 1 THEN MAX(not_before, ?) ELSE ? END) AS scheduled_at
          FROM ranking_refresh_queue
          WHERE (? = 0 OR (
            SELECT COUNT(*) FROM jobs
            WHERE type = ? AND status IN ('queued', 'processing')
          ) < ?)
            AND NOT EXISTS (
              SELECT 1 FROM jobs crawl
              WHERE crawl.type = ?
                AND crawl.status IN ('queued', 'processing')
                AND CASE WHEN json_valid(crawl.payload) = 1
                         THEN json_extract(crawl.payload, '$.articleId') END = ranking_refresh_queue.article_id
            )
            AND (? = 0 OR NOT EXISTS (
              SELECT 1 FROM jobs ai
              WHERE ai.type = ?
                AND ai.status IN ('queued', 'processing')
                AND CASE WHEN json_valid(ai.payload) = 1
                         THEN json_extract(ai.payload, '$.articleId') END = ranking_refresh_queue.article_id
            ))
          UNION ALL
          SELECT MIN(
            COALESCE(started_at, created_at) + CASE type
              WHEN 'article_crawl' THEN ?
              WHEN 'ai_process' THEN ?
              WHEN 'jev_process' THEN ?
              ELSE ?
            END
          ) AS scheduled_at
          FROM jobs
          WHERE status = 'processing'
        )
      `,
    )
    .get(
      getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now),
      jevCooldown,
      rankingProviderConfigured ? 1 : 0,
      JEV_PROCESS_JOB_TYPE,
      aiConfigured ? 1 : 0,
      AI_PROCESS_JOB_TYPE,
      FEED_FETCH_JOB_TYPE,
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
      ARTICLE_CRAWL_JOB_TYPE,
      aiConfigured ? 1 : 0,
      JEV_PROCESS_JOB_TYPE,
      AI_PROCESS_JOB_TYPE,
      rankingProviderConfigured ? 1 : 0,
      jevCooldown,
      now,
      rankingProviderConfigured ? 1 : 0,
      JEV_PROCESS_JOB_TYPE,
      DEFAULT_JEV_QUEUE_CAPACITY,
      ARTICLE_CRAWL_JOB_TYPE,
      aiConfigured ? 1 : 0,
      AI_PROCESS_JOB_TYPE,
      ARTICLE_CRAWL_LEASE_MS,
      AI_PROCESS_LEASE_MS,
      JEV_PROCESS_LEASE_MS,
      FEED_FETCH_LEASE_MS,
    ) as { scheduled_at: number | null } | undefined;

  let earliest = row?.scheduled_at == null ? null : Number(row.scheduled_at);

  const globalIntervalMins = getGlobalPollIntervalMins();
  const polledFeeds = db
    .prepare(
      `
        SELECT f.last_fetch_at, f.poll_interval_mins, f.fetch_count_since_change, f.error_count
        FROM feeds f
        WHERE f.enabled = 1
          AND f.last_fetch_at IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM jobs j
            WHERE j.type = ?
              AND j.status IN ('queued', 'processing')
              AND json_valid(j.payload) = 1
              AND json_extract(j.payload, '$.feedId') = f.id
          )
      `,
    )
    .all(FEED_FETCH_JOB_TYPE) as Array<{
    last_fetch_at: number;
    poll_interval_mins: number | null;
    fetch_count_since_change: number | null;
    error_count: number | null;
  }>;

  for (const feed of polledFeeds) {
    const intervalMins = getEffectivePollIntervalMins(
      feed.poll_interval_mins,
      feed.fetch_count_since_change,
      globalIntervalMins,
      feed.error_count ?? 0,
    );
    const dueAt = Number(feed.last_fetch_at) + intervalMins * 60_000;
    earliest = earliest === null ? dueAt : Math.min(earliest, dueAt);
  }

  return earliest;
}

function claimNextJob(
  now: number,
  options: {
    allowJev?: boolean;
    allowFeed?: boolean;
    allowCrawl?: boolean;
    allowAi?: boolean;
    allowScoring?: boolean;
    jobId?: string;
  } = {},
): JobRecord | null {
  const db = getDb();
  const allowJev =
    options.allowScoring === false ? false : options.allowJev !== false;
  const allowAi =
    options.allowScoring === false ? false : options.allowAi !== false;
  const allowFeed = options.allowFeed !== false;
  const allowCrawl = options.allowCrawl !== false;
  const aiConfigured = isAiProcessingConfigured();
  const claimTx = db.transaction(() => {
    if (allowFeed) {
      db.prepare(
        `
          UPDATE jobs
          SET status = 'completed',
              result = '{"skipped":true,"reason":"feed_disabled"}',
              error_message = '',
              completed_at = ?,
              started_at = NULL,
              scheduled_at = NULL
          WHERE type = ?
            AND status = 'queued'
            AND (scheduled_at IS NULL OR scheduled_at <= ?)
            AND (? IS NULL OR id = ?)
            AND EXISTS (
              SELECT 1 FROM feeds f
              WHERE f.id = CASE WHEN json_valid(jobs.payload) = 1
                                THEN json_extract(jobs.payload, '$.feedId') END
                AND f.enabled = 0
            )
        `,
      ).run(
        now,
        FEED_FETCH_JOB_TYPE,
        now,
        options.jobId ?? null,
        options.jobId ?? null,
      );
    }

    const row = db
      .prepare(
        `
          SELECT * FROM jobs
          WHERE status = 'queued'
            AND (scheduled_at IS NULL OR scheduled_at <= ?)
            AND attempts < max_attempts
            AND (? = 1 OR type != ?)
            AND (? = 1 OR type != ?)
            AND (? = 1 OR type != ?)
            AND (? = 1 OR type != ?)
            AND (? IS NULL OR (id = ? AND type = 'feed_fetch'))
            AND (
              type != ?
              OR NOT EXISTS (
                SELECT 1 FROM jobs active_feed
                WHERE active_feed.type = ?
                  AND active_feed.status = 'processing'
                  AND json_valid(active_feed.payload) = 1
                  AND json_extract(active_feed.payload, '$.feedId') =
                      CASE WHEN json_valid(jobs.payload) = 1
                           THEN json_extract(jobs.payload, '$.feedId') END
              )
            )
            AND (
              type != ?
              OR NOT EXISTS (
                SELECT 1 FROM jobs active_article_crawl
                WHERE active_article_crawl.type = ?
                  AND active_article_crawl.status = 'processing'
                  AND active_article_crawl.id != jobs.id
                  AND CASE WHEN json_valid(active_article_crawl.payload) = 1
                           THEN json_extract(active_article_crawl.payload, '$.articleId') END =
                      CASE WHEN json_valid(jobs.payload) = 1
                           THEN json_extract(jobs.payload, '$.articleId') END
              )
            )
            AND (
              type NOT IN (?, ?)
              OR NOT EXISTS (
                SELECT 1 FROM jobs active_crawl
                WHERE active_crawl.type = ?
                  AND active_crawl.status IN ('queued', 'processing')
                  AND CASE WHEN json_valid(active_crawl.payload) = 1
                           THEN json_extract(active_crawl.payload, '$.articleId') END =
                      CASE WHEN json_valid(jobs.payload) = 1
                           THEN json_extract(jobs.payload, '$.articleId') END
              )
            )
            AND (
              type != ?
              OR (json_valid(jobs.payload) = 1 AND json_extract(jobs.payload, '$.feedback') = 1)
              OR NOT EXISTS (
                SELECT 1 FROM jobs active_ai
                WHERE active_ai.type = ?
                  AND (
                    active_ai.status = 'processing'
                    OR (
                      ? = 1
                      AND active_ai.status = 'queued'
                      AND active_ai.attempts < active_ai.max_attempts
                      AND (active_ai.scheduled_at IS NULL OR active_ai.scheduled_at <= ?)
                    )
                  )
                  AND CASE WHEN json_valid(active_ai.payload) = 1
                           THEN json_extract(active_ai.payload, '$.articleId') END =
                      CASE WHEN json_valid(jobs.payload) = 1
                           THEN json_extract(jobs.payload, '$.articleId') END
              )
            )
            AND (type != ? OR NOT EXISTS (
              SELECT 1 FROM ranking_refresh_queue q
              WHERE q.article_id = CASE WHEN json_valid(jobs.payload) = 1
                THEN json_extract(jobs.payload, '$.articleId') END
                AND q.not_before > ?
            ))
          ORDER BY CASE
                     WHEN type = ? THEN 0
                     WHEN type = ? THEN 1
                     WHEN type = ? AND json_valid(payload) = 1
                       AND json_extract(payload, '$.feedback') = 1 THEN 2
                     WHEN type = ? THEN 3
                     ELSE 2
                   END ASC,
                   CASE
                     WHEN type = ? AND json_valid(payload) = 1
                       AND json_extract(payload, '$.interactive') = 1 THEN 0
                     WHEN type IN (?, ?) AND attempts = 0 THEN 0
                     ELSE 1
                   END ASC,
                   COALESCE(scheduled_at, created_at) ASC, created_at ASC
          LIMIT 1
        `,
      )
      .get(
        now,
        allowJev && getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, now) <= now
          ? 1
          : 0,
        JEV_PROCESS_JOB_TYPE,
        allowFeed ? 1 : 0,
        FEED_FETCH_JOB_TYPE,
        allowCrawl ? 1 : 0,
        ARTICLE_CRAWL_JOB_TYPE,
        allowAi &&
          getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now) <= now &&
          aiConfigured
          ? 1
          : 0,
        AI_PROCESS_JOB_TYPE,
        options.jobId ?? null,
        options.jobId ?? null,
        FEED_FETCH_JOB_TYPE,
        FEED_FETCH_JOB_TYPE,
        ARTICLE_CRAWL_JOB_TYPE,
        ARTICLE_CRAWL_JOB_TYPE,
        AI_PROCESS_JOB_TYPE,
        JEV_PROCESS_JOB_TYPE,
        ARTICLE_CRAWL_JOB_TYPE,
        JEV_PROCESS_JOB_TYPE,
        AI_PROCESS_JOB_TYPE,
        aiConfigured && getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now) <= now
          ? 1
          : 0,
        now,
        JEV_PROCESS_JOB_TYPE,
        now,
        FEED_FETCH_JOB_TYPE,
        ARTICLE_CRAWL_JOB_TYPE,
        JEV_PROCESS_JOB_TYPE,
        JEV_PROCESS_JOB_TYPE,
        ARTICLE_CRAWL_JOB_TYPE,
        FEED_FETCH_JOB_TYPE,
        ARTICLE_CRAWL_JOB_TYPE,
      ) as RawJobRow | undefined;
    if (!row) return null;

    const result = db
      .prepare(
        `
          UPDATE jobs
          SET status = 'processing', attempts = attempts + 1,
              started_at = ?, error_message = ''
          WHERE id = ? AND status = 'queued' AND attempts < max_attempts
        `,
      )
      .run(now, row.id);
    if (result.changes !== 1) return null;
    return readJob(row.id);
  });

  return claimTx.immediate();
}

function completeJob(
  job: JobRecord,
  result: Record<string, unknown>,
  now: number,
): void {
  getDb()
    .prepare(
      `
        UPDATE jobs
        SET status = 'completed', result = ?, error_message = '',
            completed_at = ?, started_at = NULL, scheduled_at = NULL
        WHERE id = ? AND status = 'processing'
      `,
    )
    .run(JSON.stringify(result), now, job.id);
}

class FeedJobError extends Error {
  readonly permanent: boolean;
  readonly retryAt?: number;
  readonly httpStatus?: number;
  readonly ssrfBlocked?: boolean;

  constructor(
    message: string,
    permanent = false,
    retryAt?: number,
    cause?: unknown,
    extra: { httpStatus?: number; ssrfBlocked?: boolean } = {},
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.permanent = permanent;
    this.retryAt = retryAt;
    this.httpStatus = extra.httpStatus;
    this.ssrfBlocked = extra.ssrfBlocked;
  }
}

function collectErrorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return chain;
}

function extractErrorHttpStatus(chain: unknown[]): number | undefined {
  for (const item of chain) {
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      if (typeof record.httpStatus === 'number') return record.httpStatus;
      if (typeof record.status === 'number') return record.status;
    }
  }
  return undefined;
}

function requeueStaleAiJob(job: JobRecord, now: number, db = getDb()): void {
  db.transaction(() => {
    db.prepare(
      `
        UPDATE jobs
        SET status = 'queued',
            attempts = 0,
            scheduled_at = ?,
            started_at = NULL,
            error_message = '',
            result = '{}'
        WHERE id = ? AND status = 'processing'
      `,
    ).run(now, job.id);
    const articleId =
      typeof (job.payload as Record<string, unknown>).articleId === 'string'
        ? ((job.payload as Record<string, unknown>).articleId as string)
        : '';
    if (articleId) {
      db.prepare(
        `UPDATE article_ai_metadata
         SET analysis_status = 'pending',
             analysis_error = '',
             processed_at = NULL
         WHERE article_id = ? AND analysis_status IN ('failed', 'skipped')`,
      ).run(articleId);
    }
  })();
}

function failOrRetryJob(
  job: JobRecord,
  error: unknown,
  now: number,
  startedAiRevision: number | null = null,
): {
  disposition: 'retried' | 'failed';
  httpStatus?: number;
  retryable: boolean;
} {
  const db = getDb();
  if (
    job.type === AI_PROCESS_JOB_TYPE &&
    startedAiRevision !== null &&
    getAiConfigRevision(db) !== startedAiRevision
  ) {
    requeueStaleAiJob(job, now, db);
    return { disposition: 'retried', retryable: true };
  }
  const rawMessage =
    error instanceof Error
      ? error.message
      : String(error || 'Unknown job error');
  const message = redactSecrets(rawMessage);
  const capRetryAt = isAiCooldownJobType(job.type);
  const maxRetryAt = now + MAX_RETRY_DELAY_MS;
  const chain = collectErrorChain(error);
  const providerRejection = chain.find(
    (item): item is ProviderHttpError => item instanceof ProviderHttpError,
  );
  if (
    capRetryAt &&
    providerRejection &&
    [400, 401, 402, 403, 404, 429].includes(providerRejection.status)
  ) {
    setProviderCooldown(
      job.type,
      Math.min(
        Math.max(now + 60_000, providerRejection.retryAt ?? 0),
        maxRetryAt,
      ),
      now,
    );
  }
  const networkError = chain.find(
    (item): item is SafeFetchError => item instanceof SafeFetchError,
  );
  const feedJobError = chain.find(
    (item): item is FeedJobError => item instanceof FeedJobError,
  );
  const ssrfBlocked =
    Boolean(feedJobError?.ssrfBlocked) ||
    (networkError instanceof SafeFetchError &&
      (networkError.code === 'private_network' ||
        networkError.code === 'invalid_url' ||
        networkError.code === 'unsafe_redirect'));
  const permanentFlag = chain.some(
    (item) =>
      item instanceof Error &&
      (item as { permanent?: unknown }).permanent === true,
  );
  const permanentFailure =
    permanentFlag ||
    Boolean(providerRejection?.permanent) ||
    ssrfBlocked ||
    (networkError instanceof SafeFetchError &&
      networkError.code !== 'dns_failure');
  const retryable = !permanentFailure;
  const exhausted = job.attempts >= job.maxAttempts || permanentFailure;
  const retryAt = providerRejection?.retryAt;
  const httpStatus = extractErrorHttpStatus(chain);
  const chainRetryAt = chain
    .map((item) =>
      item && typeof item === 'object'
        ? parseRetryAt((item as { retryAt?: unknown }).retryAt)
        : undefined,
    )
    .find((value): value is number => value !== undefined);
  const rawRetryAt = retryAt ?? feedJobError?.retryAt ?? chainRetryAt;
  const effectiveRetryAt =
    rawRetryAt !== undefined && Number.isFinite(rawRetryAt) && rawRetryAt > 0
      ? capRetryAt
        ? Math.min(Math.round(rawRetryAt), maxRetryAt)
        : Math.round(rawRetryAt)
      : undefined;
  const uncappedScheduledAt = Math.max(
    now + getRetryDelayMs(job.attempts),
    effectiveRetryAt ?? 0,
  );
  const scheduledAt = capRetryAt
    ? Math.min(uncappedScheduledAt, maxRetryAt)
    : uncappedScheduledAt;

  const outcomeTx = db.transaction((): 'retried' | 'failed' => {
    const feedId =
      job.type === FEED_FETCH_JOB_TYPE &&
      typeof job.payload.feedId === 'string' &&
      job.payload.feedId
        ? job.payload.feedId
        : null;

    const queuedSuccessors = feedId
      ? (
          db
            .prepare(
              `
                SELECT * FROM jobs
                WHERE type = ?
                  AND status = 'queued'
                  AND id != ?
                  AND CASE WHEN json_valid(payload) = 1
                           THEN json_extract(payload, '$.feedId') END = ?
                ORDER BY created_at ASC, id ASC
              `,
            )
            .all(FEED_FETCH_JOB_TYPE, job.id, feedId) as RawJobRow[]
        ).map(toJobRecord)
      : [];

    const supersedingSuccessors = queuedSuccessors.filter((candidate) =>
      isSupersedingFeedPayload(candidate.payload),
    );
    const nonSupersedingSuccessors = queuedSuccessors.filter(
      (candidate) => !isSupersedingFeedPayload(candidate.payload),
    );

    if (exhausted) {
      if (job.type === ARTICLE_CRAWL_JOB_TYPE) {
        const cooldownUntil = retryable
          ? Math.max(
              now + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
              effectiveRetryAt ?? 0,
            )
          : null;
        const failedResult = JSON.stringify({
          retryable,
          permanent: !retryable,
          cooldownUntil,
          ...(effectiveRetryAt !== undefined
            ? { retryAt: effectiveRetryAt }
            : {}),
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
        });
        db.prepare(
          `
            UPDATE jobs
            SET status = 'failed', error_message = ?, completed_at = ?, started_at = NULL, scheduled_at = NULL, result = ?
            WHERE id = ? AND status = 'processing'
          `,
        ).run(message, now, failedResult, job.id);
      } else {
        db.prepare(
          `
            UPDATE jobs
            SET status = 'failed', error_message = ?, completed_at = ?, started_at = NULL
            WHERE id = ? AND status = 'processing'
          `,
        ).run(message, now, job.id);
      }

      if (job.type === AI_PROCESS_JOB_TYPE) {
        const aiArticleId =
          typeof (job.payload as Record<string, unknown>).articleId ===
            'string' && (job.payload as Record<string, unknown>).articleId
            ? ((job.payload as Record<string, unknown>).articleId as string)
            : '';
        if (aiArticleId) {
          db.prepare(
            `UPDATE article_ai_metadata
             SET analysis_status = 'failed',
                 analysis_error = ?,
                 processed_at = ?
             WHERE article_id = ?
               AND analysis_status = 'pending'`,
          ).run(message, now, aiArticleId);
        }
      }

      for (const duplicate of nonSupersedingSuccessors) {
        db.prepare(
          `
            UPDATE jobs
            SET status = 'failed',
                attempts = MAX(attempts, ?),
                error_message = ?,
                completed_at = ?,
                started_at = NULL,
                scheduled_at = NULL
            WHERE id = ? AND status = 'queued'
          `,
        ).run(job.attempts, message, now, duplicate.id);
      }
      return 'failed';
    }

    if (supersedingSuccessors.length > 0) {
      for (const duplicate of nonSupersedingSuccessors) {
        db.prepare(
          `
            UPDATE jobs
            SET status = 'completed',
                result = ?,
                error_message = '',
                completed_at = ?,
                started_at = NULL,
                scheduled_at = NULL
            WHERE id = ? AND status = 'queued'
          `,
        ).run(
          JSON.stringify({ supersededBy: supersedingSuccessors[0].id }),
          now,
          duplicate.id,
        );
      }
      db.prepare(
        `
          UPDATE jobs
          SET status = 'completed',
              result = ?,
              error_message = '',
              completed_at = ?,
              started_at = NULL,
              scheduled_at = NULL
          WHERE id = ? AND status = 'processing'
        `,
      ).run(
        JSON.stringify({ supersededBy: supersedingSuccessors[0].id }),
        now,
        job.id,
      );
      return 'retried';
    }

    if (nonSupersedingSuccessors.length > 0) {
      const [target, ...extraDuplicates] = nonSupersedingSuccessors;
      const rawMergedRetryAt = mergeRetryAt(
        target.result.retryAt,
        effectiveRetryAt,
      );
      const mergedRetryAt =
        rawMergedRetryAt !== undefined
          ? Math.round(rawMergedRetryAt)
          : undefined;
      const mergedScheduledAt = Math.max(
        target.scheduledAt ?? 0,
        scheduledAt,
        mergedRetryAt ?? 0,
      );
      const mergedPayload =
        isForcedFeedPayload(job.payload) || isForcedFeedPayload(target.payload)
          ? { ...target.payload, force: true }
          : target.payload;
      const mergedResult = {
        ...target.result,
        ...(mergedRetryAt !== undefined ? { retryAt: mergedRetryAt } : {}),
      };

      db.prepare(
        `
          UPDATE jobs
          SET attempts = MAX(attempts, ?),
              max_attempts = MAX(max_attempts, ?),
              scheduled_at = ?,
              error_message = ?,
              payload = ?,
              result = ?
          WHERE id = ? AND status = 'queued'
        `,
      ).run(
        job.attempts,
        job.maxAttempts,
        mergedScheduledAt,
        message,
        JSON.stringify(mergedPayload),
        JSON.stringify(mergedResult),
        target.id,
      );

      for (const duplicate of extraDuplicates) {
        db.prepare(
          `
            UPDATE jobs
            SET status = 'completed',
                result = ?,
                error_message = '',
                completed_at = ?,
                started_at = NULL,
                scheduled_at = NULL
            WHERE id = ? AND status = 'queued'
          `,
        ).run(
          JSON.stringify({
            coalescedInto: target.id,
            ...(mergedRetryAt !== undefined ? { retryAt: mergedRetryAt } : {}),
          }),
          now,
          duplicate.id,
        );
      }

      db.prepare(
        `
          UPDATE jobs
          SET status = 'completed',
              result = ?,
              error_message = '',
              completed_at = ?,
              started_at = NULL,
              scheduled_at = NULL
          WHERE id = ? AND status = 'processing'
        `,
      ).run(
        JSON.stringify({
          coalescedInto: target.id,
          ...(mergedRetryAt !== undefined ? { retryAt: mergedRetryAt } : {}),
        }),
        now,
        job.id,
      );
      return 'retried';
    }

    const queuedRetryResult =
      job.type === ARTICLE_CRAWL_JOB_TYPE
        ? {
            retryable: true,
            permanent: false,
            ...(effectiveRetryAt !== undefined
              ? { retryAt: effectiveRetryAt }
              : {}),
            ...(httpStatus !== undefined ? { httpStatus } : {}),
          }
        : { retryAt: effectiveRetryAt };

    db.prepare(
      `
        UPDATE jobs
        SET status = 'queued', error_message = ?, scheduled_at = ?, started_at = NULL, result = ?
        WHERE id = ? AND status = 'processing'
      `,
    ).run(message, scheduledAt, JSON.stringify(queuedRetryResult), job.id);
    return 'retried';
  });

  return {
    disposition: outcomeTx.immediate(),
    httpStatus,
    retryable,
  };
}

async function executeJob(
  job: JobRecord,
  now = Date.now(),
): Promise<Record<string, unknown>> {
  const payload = job.payload as Record<string, unknown>;

  if (job.type === FEED_FETCH_JOB_TYPE) {
    const feedId = typeof payload.feedId === 'string' ? payload.feedId : '';
    if (!feedId)
      throw new FeedJobError('Feed fetch job is missing feedId', true);
    const feed = getDb()
      .prepare('SELECT enabled FROM feeds WHERE id = ?')
      .get(feedId) as { enabled: number } | undefined;
    if (feed && !feed.enabled) {
      return { feedId, skipped: true, reason: 'feed_disabled' };
    }
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const result = await ingestFeed({
      feedId,
      force: payload.force === true || payload.force === 1,
      countFailure: job.attempts === 1,
    });
    if (!result.success && !result.skipped) {
      throw new FeedJobError(
        result.error || 'Feed ingestion failed',
        result.permanentFailure,
        result.retryAt,
        undefined,
        { httpStatus: result.httpStatus },
      );
    }
    return result as unknown as Record<string, unknown>;
  }

  if (job.type === ARTICLE_CRAWL_JOB_TYPE) {
    const articleId =
      typeof payload.articleId === 'string' ? payload.articleId : '';
    if (!articleId) {
      throw new FeedJobError('Article crawl job is missing articleId', true);
    }
    const { crawlAndSaveArticleFullText } =
      await import('#lib/server/feed/article-crawl.ts');
    const outcome = await crawlAndSaveArticleFullText(articleId, {
      now,
      force: payload.force === true || payload.force === 1,
      interactive: payload.interactive === true || payload.interactive === 1,
    });
    if (outcome.status === 'failed') {
      const retryable =
        'retryable' in outcome &&
        (outcome as { retryable?: unknown }).retryable === true;
      const outcomeRetryAt =
        'retryAt' in outcome
          ? parseRetryAt((outcome as { retryAt?: unknown }).retryAt)
          : undefined;
      throw new FeedJobError(
        outcome.error || 'Failed to extract full text from publisher',
        outcome.permanent ?? !retryable,
        outcomeRetryAt !== undefined ? Math.round(outcomeRetryAt) : undefined,
        outcome.cause,
        {
          httpStatus: outcome.httpStatus,
          ssrfBlocked: outcome.ssrfBlocked,
        },
      );
    }
    return {
      articleId,
      crawled: outcome.status !== 'skipped',
      upgraded: outcome.upgraded,
      status: outcome.status,
      ...(outcome.status === 'skipped' ? { reason: outcome.reason } : {}),
    };
  }

  if (job.type === AI_PROCESS_JOB_TYPE) {
    const articleId =
      typeof payload.articleId === 'string' ? payload.articleId : '';
    if (!articleId) throw new Error('AI process job is missing articleId');
    const interactive =
      payload.interactive === true || payload.interactive === 1;
    const db = getDb();
    if (!canAnalyzeExistingArticle(articleId, { interactive, db })) {
      settlePendingAiMetadataAsSkipped(articleId, now, db);
      return { articleId, processed: false, skipped: true };
    }
    const { processArticle } = await import('#lib/server/ai/processor.ts');
    const telemetry = interactive
      ? await processArticle(articleId, { interactive: true })
      : await processArticle(articleId);
    return {
      articleId,
      processed: true,
      ...(telemetry && typeof telemetry === 'object' ? telemetry : {}),
    };
  }

  if (job.type === JEV_PROCESS_JOB_TYPE) {
    const articleId =
      typeof payload.articleId === 'string' ? payload.articleId : '';
    if (!articleId) throw new Error('Jev process job is missing articleId');
    const article = getDb()
      .prepare(
        `SELECT a.jev_score, a.hidden, a.rejected, a.thumbs_down, a.cleared_at, f.enabled AS feed_enabled
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE a.id = ?`,
      )
      .get(articleId) as
      | {
          jev_score: number | null;
          hidden: number;
          rejected: number;
          thumbs_down: number;
          cleared_at: number | null;
          feed_enabled: number;
        }
      | undefined;
    if (
      !article ||
      !article.feed_enabled ||
      article.cleared_at != null ||
      article.hidden ||
      article.rejected ||
      article.thumbs_down ||
      ((payload.backfill === true || payload.feedback === true) &&
        article.jev_score != null)
    ) {
      return { articleId, processed: false, skipped: true };
    }
    // The claim query excludes Jev jobs when configuration is absent. Keep a
    // second check here in case configuration changes after the claim.
    if (!isRankingProviderConfigured()) {
      throw new Error('Selected ranking provider is not configured');
    }
    const jevModule = await import('#lib/server/ai/jev.ts');
    const telemetry = await jevModule.processJevArticle(articleId);
    const feedbackState =
      telemetry &&
      'getArticleScoredFeedbackState' in jevModule &&
      typeof jevModule.getArticleScoredFeedbackState === 'function'
        ? jevModule.getArticleScoredFeedbackState(articleId)
        : null;
    return {
      articleId,
      processed: true,
      ...(telemetry && typeof telemetry === 'object' ? telemetry : {}),
      ...(feedbackState ?? {
        feedbackRevision: getRankingFeedbackRevision(),
        feedbackTimestamp: getLatestRankingFeedbackTimestamp() ?? 0,
      }),
    };
  }

  throw new Error(`Unsupported job type: ${job.type}`);
}

export function isClaimableFeedFetchJob(
  jobId: string,
  now = Date.now(),
): boolean {
  if (!jobId) return false;
  const db = getDb();
  const row = db
    .prepare(
      `
        SELECT 1 FROM jobs
        WHERE id = ?
          AND type = ?
          AND status = 'queued'
          AND (scheduled_at IS NULL OR scheduled_at <= ?)
          AND attempts < max_attempts
          AND NOT EXISTS (
            SELECT 1 FROM jobs active_feed
            WHERE active_feed.type = ?
              AND active_feed.status = 'processing'
              AND json_valid(active_feed.payload) = 1
              AND json_extract(active_feed.payload, '$.feedId') =
                  CASE WHEN json_valid(jobs.payload) = 1
                       THEN json_extract(jobs.payload, '$.feedId') END
          )
      `,
    )
    .get(jobId, FEED_FETCH_JOB_TYPE, now, FEED_FETCH_JOB_TYPE);
  return Boolean(row);
}

let activeRun: Promise<RunJobsResult> | null = null;
type JobRunControl = {
  feedBudget: number;
  crawlBudget: number;
  scoringBudget: number;
  feedProcessed: number;
  crawlProcessed: number;
  scoringProcessed: number;
  targetedFeedJobIds: Set<string>;
  wake?: () => void;
};
let runControl: JobRunControl | null = null;

async function runDueJobsInternal(
  options: RunJobsOptions,
  control: JobRunControl,
): Promise<RunJobsResult> {
  const getNow = () => options.now ?? Date.now();
  const initialNow = getNow();
  const recovered = recoverAbandonedJobs(initialNow);
  const { flushRankingRefreshQueue } =
    await import('#lib/server/ranking-freshness.ts');
  enqueueArticleCrawlBackfill({ now: initialNow });
  // Preference refreshes use their own durable lane and claim Jev capacity
  // before ordinary unscored-article backfill.
  await flushRankingRefreshQueue(initialNow, DEFAULT_JEV_QUEUE_CAPACITY);
  enqueueJevBackfill({ now: initialNow });
  const result: RunJobsResult = {
    processed: 0,
    completed: 0,
    retried: 0,
    failed: 0,
    recovered,
  };
  let jevExecutions = 0;

  async function processJob(job: JobRecord) {
    const payload = job.payload as Record<string, unknown>;
    const articleId =
      typeof payload.articleId === 'string' ? payload.articleId : '';
    const feedId =
      typeof payload.feedId === 'string' ? payload.feedId : undefined;
    const startedAiRevision =
      job.type === AI_PROCESS_JOB_TYPE ? getAiConfigRevision() : null;
    try {
      const output = await executeJob(job, getNow());
      const finishedNow = getNow();
      if (
        startedAiRevision !== null &&
        getAiConfigRevision() !== startedAiRevision
      ) {
        if (output.skipped === true) {
          completeJob(job, output, finishedNow);
          result.completed += 1;
        } else {
          requeueStaleAiJob(job, finishedNow);
          result.retried += 1;
        }
        return;
      }
      completeJob(job, output, finishedNow);
      if (job.type === AI_PROCESS_JOB_TYPE && articleId) {
        advancePostAiScoringReady(articleId, feedId, finishedNow);
      }
      result.completed += 1;
    } catch (error) {
      const failedNow = getNow();
      const failureOutcome = failOrRetryJob(
        job,
        error,
        failedNow,
        startedAiRevision,
      );
      const { disposition } = failureOutcome;
      result[disposition] += 1;
      if (
        startedAiRevision !== null &&
        getAiConfigRevision() !== startedAiRevision
      ) {
        return;
      }

      if (disposition === 'failed') {
        if (job.type === ARTICLE_CRAWL_JOB_TYPE && articleId) {
          enqueuePostCrawlEnrichment(articleId, {
            feedId,
            now: failedNow,
          });
          const { broadcastArticleCrawlUpdate } =
            await import('#lib/server/feed/article-crawl.ts');
          broadcastArticleCrawlUpdate({
            articleId,
            feedId: feedId ?? null,
            status: 'failed',
            crawlStatus: 'failed',
            upgraded: false,
            error:
              error instanceof Error && error.message
                ? error.message
                : String(error),
            retryable: failureOutcome.retryable,
          });
        } else if (job.type === AI_PROCESS_JOB_TYPE && articleId) {
          advancePostAiScoringReady(articleId, feedId, failedNow);
        }
      }

      if (disposition === 'failed' || job.type !== ARTICLE_CRAWL_JOB_TYPE) {
        recordAppError({
          source: 'jobs.worker',
          error,
          details: {
            jobId: job.id,
            jobType: job.type,
            attempts: job.attempts,
            disposition,
            retryable: failureOutcome.retryable,
            ...(failureOutcome.httpStatus !== undefined
              ? { httpStatus: failureOutcome.httpStatus }
              : {}),
          },
        });
      }
    }
  }

  const pending = new Set<Promise<void>>();
  let activeFeeds = 0;
  let activeCrawls = 0;
  let activeAi = false;
  let activeJev = false;
  let workerFailure: { error: unknown } | undefined;
  try {
    while (!workerFailure) {
      let job: JobRecord | null = null;
      const canClaimFeed = () =>
        activeFeeds < MAX_CONCURRENT_FEED_FETCHES &&
        control.feedProcessed < control.feedBudget;
      const canClaimCrawl = () =>
        activeCrawls < MAX_CONCURRENT_ARTICLE_CRAWLS &&
        control.crawlProcessed < control.crawlBudget;
      const canClaimScoring = () =>
        control.scoringProcessed < control.scoringBudget;
      const canClaimAi = () => !activeAi && canClaimScoring();
      const canClaimJev = () =>
        !activeJev &&
        canClaimScoring() &&
        isRankingProviderConfigured() &&
        jevExecutions < DEFAULT_JEV_JOBS_PER_RUN;
      if (canClaimFeed() || canClaimCrawl() || canClaimAi() || canClaimJev()) {
        const now = getNow();
        if (canClaimCrawl() && activeCrawls === 0) {
          enqueueArticleCrawlBackfill({ now });
        }
        if (canClaimScoring()) {
          await flushRankingRefreshQueue(now, DEFAULT_JEV_QUEUE_CAPACITY);
          if (jevExecutions < DEFAULT_JEV_JOBS_PER_RUN) {
            enqueueJevBackfill({ now });
          }
        }
        const allowFeed = canClaimFeed();
        const allowCrawl = canClaimCrawl();
        const allowAi = canClaimAi();
        const allowJev = canClaimJev();
        let jobId: string | undefined;
        if (allowFeed) {
          for (const candidateId of control.targetedFeedJobIds) {
            if (isClaimableFeedFetchJob(candidateId, now)) {
              jobId = candidateId;
              break;
            }
            control.targetedFeedJobIds.delete(candidateId);
          }
        }
        if (jobId) {
          control.targetedFeedJobIds.delete(jobId);
          job = claimNextJob(now, {
            allowFeed: true,
            allowCrawl: false,
            allowAi: false,
            allowJev: false,
            jobId,
          });
        }
        if (!job && (allowFeed || allowCrawl || allowAi || allowJev)) {
          job = claimNextJob(now, {
            allowFeed,
            allowCrawl,
            allowAi,
            allowJev,
          });
        }
      }
      if (!job) {
        if (!pending.size) break;
        const wake = new Promise<void>((resolve) => {
          control.wake = resolve;
        });
        await Promise.race([wake, ...pending]);
        control.wake = undefined;
        continue;
      }
      result.processed += 1;
      const isFeed = job.type === FEED_FETCH_JOB_TYPE;
      const isCrawl = job.type === ARTICLE_CRAWL_JOB_TYPE;
      const isJev = job.type === JEV_PROCESS_JOB_TYPE;
      if (isFeed) {
        control.feedProcessed += 1;
        activeFeeds += 1;
      } else if (isCrawl) {
        control.crawlProcessed += 1;
        activeCrawls += 1;
      } else {
        control.scoringProcessed += 1;
        if (isJev) {
          jevExecutions += 1;
          activeJev = true;
        } else {
          activeAi = true;
        }
      }
      const work = processJob(job)
        .catch((error: unknown) => {
          workerFailure ??= { error };
        })
        .finally(() => {
          if (isFeed) activeFeeds -= 1;
          else if (isCrawl) activeCrawls -= 1;
          else if (isJev) activeJev = false;
          else activeAi = false;
          pending.delete(work);
        });
      pending.add(work);
    }
  } finally {
    await Promise.all(pending);
  }
  if (workerFailure) throw workerFailure.error;
  if (control.crawlProcessed > 0) {
    enqueueArticleCrawlBackfill({ now: getNow() });
  }

  return result;
}

/**
 * Runs a bounded set of feed requests alongside scoring jobs. Separate feed and
 * scoring budgets keep AI/Jev work from starving feeds, while the process-local
 * promise prevents duplicate workers and SQLite claims protect across instances.
 */
export function runDueJobs(
  options: RunJobsOptions = {},
): Promise<RunJobsResult> {
  const budget = Math.max(1, Math.floor(options.maxJobs ?? 16));
  const now = options.now ?? Date.now();
  const claimableJobId =
    options.jobId && isClaimableFeedFetchJob(options.jobId, now)
      ? options.jobId
      : undefined;
  if (activeRun && runControl) {
    runControl.feedBudget = Math.max(
      runControl.feedBudget,
      runControl.feedProcessed + budget,
    );
    runControl.crawlBudget = Math.max(
      runControl.crawlBudget,
      runControl.crawlProcessed + budget,
    );
    runControl.scoringBudget = Math.max(
      runControl.scoringBudget,
      runControl.scoringProcessed + budget,
    );
    if (claimableJobId) runControl.targetedFeedJobIds.add(claimableJobId);
    runControl.wake?.();
    return activeRun;
  }
  runControl = {
    feedBudget: budget,
    crawlBudget: budget,
    scoringBudget: budget,
    feedProcessed: 0,
    crawlProcessed: 0,
    scoringProcessed: 0,
    targetedFeedJobIds: new Set(claimableJobId ? [claimableJobId] : []),
  };
  activeRun = runDueJobsInternal(options, runControl).finally(() => {
    activeRun = null;
    runControl = null;
  });
  return activeRun;
}
