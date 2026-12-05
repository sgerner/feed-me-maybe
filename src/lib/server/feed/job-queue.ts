import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { AiTruncationError } from '#lib/server/ai/client.ts';
import {
  DEFAULT_MAX_RETRY_DELAY_MS,
  ProviderHttpError,
} from '#lib/server/ai/provider-error.ts';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import {
  isPermanentSafeFetchError,
  SafeFetchError,
} from '#lib/server/network.ts';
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
  getEffectivePollIntervalMins,
  getGlobalPollIntervalMins,
} from '#lib/server/feed-management.ts';
import {
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import { hasExplicitHide } from '#lib/server/preferences.ts';
import {
  getLatestRankingFeedbackTimestamp,
  getRankingFeedbackRevision,
} from '#lib/server/ranking-freshness.ts';
import { broadcast } from '#lib/server/realtime.ts';

export { hasInteractiveCrawlUpgrade } from '#lib/server/ai/eligibility.ts';

export const FEED_FETCH_JOB_TYPE = 'feed_fetch';
export const ARTICLE_CRAWL_JOB_TYPE = 'article_crawl';
export const AI_PROCESS_JOB_TYPE = 'ai_process';
export const JEV_PROCESS_JOB_TYPE = 'jev_process';
export const WEBHOOK_DELIVER_JOB_TYPE = 'webhook_deliver';

export const DEFAULT_FEED_FETCH_MAX_ATTEMPTS = 4;
const MAX_CONCURRENT_FEED_FETCHES = 3;
export const DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS = 3;
export const DEFAULT_FEED_CRAWL_BACKFILL_LIMIT = 25;
export const MAX_CONCURRENT_ARTICLE_CRAWLS = 3;
export const DEFAULT_ARTICLE_CRAWL_QUEUE_CAPACITY = 25;
export const DEFAULT_ARTICLE_CRAWL_BACKFILL_BATCH_SIZE = 25;
export const ARTICLE_CRAWL_BATCH_STAGGER_MS = 2_000;
export const ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS = 5 * 60 * 1000;
export const MAX_MANUAL_CRAWL_RETRY_BATCH = 25;
export const DEFAULT_AI_PROCESS_MAX_ATTEMPTS = 3;
export const DEFAULT_AI_QUEUE_CAPACITY = 25;
export const DEFAULT_AI_BACKFILL_BATCH_SIZE = 25;
export const DEFAULT_JEV_PROCESS_MAX_ATTEMPTS = 4;
export const DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS = 4;
const MAX_CONCURRENT_WEBHOOK_DELIVERIES = 4;
export const DEFAULT_JEV_QUEUE_CAPACITY = 4;
export const DEFAULT_JEV_BACKFILL_BATCH_SIZE = 4;
export const DEFAULT_JEV_JOBS_PER_RUN = 4;
export const FEED_FETCH_LEASE_MS = 10 * 60 * 1000;
export const ARTICLE_CRAWL_LEASE_MS = 2 * 60 * 1000;
export const AI_PROCESS_LEASE_MS = 5 * 60 * 1000;
export const JEV_PROCESS_LEASE_MS = 5 * 60 * 1000;
export const WEBHOOK_DELIVER_LEASE_MS = 2 * 60 * 1000;
export const DEFAULT_RETRY_BASE_MS = 30 * 1000;
export const MAX_RETRY_DELAY_MS = DEFAULT_MAX_RETRY_DELAY_MS;
const FAILED_JEV_BACKFILL_COOLDOWN_MS = MAX_RETRY_DELAY_MS;
export const FAILED_AI_BACKFILL_COOLDOWN_MS = MAX_RETRY_DELAY_MS;

export type JobStatus = 'queued' | 'processing' | 'completed' | 'failed';

export type FeedFetchJobPayload = {
  feedId: string;
  force?: boolean;
  supersedeProcessing?: boolean;
};

export type ArticleCrawlJobPayload = {
  articleId: string;
  feedId?: string;
  cssSelector?: string;
  useProxy?: boolean;
  forceOverwrite?: boolean;
  force?: boolean;
  interactive?: boolean;
};

export function getArticleCrawlBatchDelayMs(batchIndex: number): number {
  const index = Math.max(0, Math.floor(batchIndex));
  return (
    Math.floor(index / MAX_CONCURRENT_ARTICLE_CRAWLS) *
    ARTICLE_CRAWL_BATCH_STAGGER_MS
  );
}

export function getArticleCrawlJobCooldownUntil(
  resultRaw: string | Record<string, unknown> | null | undefined,
  completedAt: number | null | undefined,
): number | null {
  const parsed =
    typeof resultRaw === 'string'
      ? parseJsonObject(resultRaw)
      : resultRaw && typeof resultRaw === 'object'
        ? resultRaw
        : {};
  const explicitCooldown = parseRetryAt(parsed.cooldownUntil);
  if (explicitCooldown !== undefined) return explicitCooldown;
  const retryAt = parseRetryAt(parsed.retryAt);
  if (retryAt !== undefined) return retryAt;
  if (
    parsed.retryable === true &&
    parsed.permanent !== true &&
    parsed.ssrfBlocked !== true &&
    typeof completedAt === 'number' &&
    Number.isFinite(completedAt)
  ) {
    return completedAt + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS;
  }
  return null;
}
export type CrawlExtractionSettings = {
  cssSelector: string;
  useProxy: boolean;
};

export function normalizeCrawlSettings(input: {
  cssSelector?: string | null;
  useProxy?: boolean | number | null;
}): CrawlExtractionSettings {
  return {
    cssSelector:
      typeof input.cssSelector === 'string' ? input.cssSelector.trim() : '',
    useProxy: Boolean(input.useProxy),
  };
}

export function doesCrawlPayloadMatchSettings(
  payloadRaw: string | Record<string, unknown> | null | undefined,
  settings: CrawlExtractionSettings,
): boolean {
  const payload =
    typeof payloadRaw === 'string'
      ? parseJsonObject(payloadRaw)
      : payloadRaw && typeof payloadRaw === 'object'
        ? payloadRaw
        : {};
  if (
    (payload.forceOverwrite === true || payload.forceOverwrite === 1) &&
    payload.cssSelector === undefined &&
    payload.useProxy === undefined
  ) {
    return true;
  }
  const recordedSelector =
    typeof payload.cssSelector === 'string' ? payload.cssSelector.trim() : '';
  const recordedUseProxy = Boolean(payload.useProxy);
  return (
    recordedSelector === settings.cssSelector &&
    recordedUseProxy === settings.useProxy
  );
}

export type AiProcessJobPayload = {
  articleId: string;
  feedId?: string;
  aiBackfillRecovery?: boolean;
  interactive?: boolean;
};

export type JevProcessJobPayload = {
  articleId: string;
  feedId?: string;
  backfill?: boolean;
  backfillRecovery?: boolean;
  feedback?: boolean;
};

export type WebhookDeliverJobPayload = {
  deliveryId: string;
  webhookId: string;
  replay?: boolean;
  feedId?: undefined;
};

export type JobPayload =
  | FeedFetchJobPayload
  | ArticleCrawlJobPayload
  | AiProcessJobPayload
  | JevProcessJobPayload
  | WebhookDeliverJobPayload;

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
  leaseToken?: symbol;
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
  resetAttempts?: boolean;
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
  /** Invoked when the worker has claimed all immediately eligible work and parks on in-flight jobs. */
  onPark?: () => void;
  /** Restrict claimed jobs to specific job types when set. */
  types?: readonly string[];
};

export type RunJobsResult = {
  processed: number;
  completed: number;
  retried: number;
  failed: number;
  recovered: RecoveryResult;
};

export type CrawlBatchClaimState = {
  processedByFeed: Map<string, number>;
  crawlBudget: number;
};

type DbConnection = ReturnType<typeof getDb>;

type QueuedJobInsertOptions = {
  id?: string;
  type: string;
  payload: JobPayload;
  maxAttempts: number;
  scheduledAt?: number | null;
  now: number;
};

type ArticleVisibility = {
  feedId: string;
  jevScore: number | null;
  feedFetchFullText: boolean;
  isVisible: boolean;
};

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

const activeJobLeaseTokens = new Map<string, symbol>();

function attachJobLeaseToken(job: JobRecord): JobRecord {
  const leaseToken = Symbol(`job-lease:${job.id}:${job.attempts}`);
  activeJobLeaseTokens.set(job.id, leaseToken);
  job.leaseToken = leaseToken;
  return job;
}

function releaseJobLeaseToken(
  job: Pick<JobRecord, 'id'> & { leaseToken?: symbol },
): void {
  if (job.leaseToken === undefined) {
    activeJobLeaseTokens.delete(job.id);
    return;
  }
  if (activeJobLeaseTokens.get(job.id) === job.leaseToken) {
    activeJobLeaseTokens.delete(job.id);
  }
}

export function isActiveJobAttempt(
  job: Pick<JobRecord, 'id' | 'attempts'> & {
    startedAt?: number | null;
    leaseToken?: symbol;
  },
  db: Database.Database = getDb(),
): boolean {
  if (
    job.leaseToken !== undefined &&
    activeJobLeaseTokens.get(job.id) !== job.leaseToken
  ) {
    return false;
  }
  const row = db
    .prepare(
      `
        SELECT 1 FROM jobs
        WHERE id = ?
          AND status = 'processing'
          AND attempts = ?
          AND (? IS NULL OR started_at IS ?)
        LIMIT 1
      `,
    )
    .get(job.id, job.attempts, job.startedAt ?? null, job.startedAt ?? null);
  return Boolean(row);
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
    key === 'articleId'
      ? '$.articleId'
      : key === 'feedId'
        ? '$.feedId'
        : key === 'deliveryId'
          ? '$.deliveryId'
          : null;
  if (!payloadPath) throw new Error(`Unsupported active job key: ${key}`);

  const row = getDb()
    .prepare(
      `
        SELECT * FROM jobs
        WHERE type = ?
          AND status IN ('queued', 'processing')
          AND status = ?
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
  if (type === WEBHOOK_DELIVER_JOB_TYPE) return WEBHOOK_DELIVER_LEASE_MS;
  return FEED_FETCH_LEASE_MS;
}

function getFeedFetchPayloadId(
  type: string,
  payload: JobPayload | Record<string, unknown>,
): string | null {
  const feedId = (payload as Record<string, unknown>).feedId;
  return type === FEED_FETCH_JOB_TYPE && typeof feedId === 'string' && feedId
    ? feedId
    : null;
}

function getWebhookDeliveryPayloadId(
  type: string,
  payload: JobPayload | Record<string, unknown>,
): string {
  if (type !== WEBHOOK_DELIVER_JOB_TYPE) return '';
  const deliveryId = (payload as Record<string, unknown>).deliveryId;
  return typeof deliveryId === 'string' && deliveryId ? deliveryId : '';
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
  const merged = a !== undefined && b !== undefined ? Math.max(a, b) : (a ?? b);
  return merged !== undefined ? Math.round(merged) : undefined;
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

function markJobCompleted(
  db: DbConnection,
  jobId: string,
  expectedStatus: 'queued' | 'processing',
  result: Record<string, unknown>,
  now: number,
  options: {
    attempts?: number;
    guardAttempt?: {
      attempts: number;
      startedAt: number | null;
      exactStartedAt?: boolean;
    };
  } = {},
): boolean {
  const serializedResult = JSON.stringify(result);
  if (expectedStatus === 'processing' && options.guardAttempt) {
    const {
      attempts,
      startedAt,
      exactStartedAt = false,
    } = options.guardAttempt;
    const updateResult = db
      .prepare(
        `
          UPDATE jobs
          SET status = 'completed',
              attempts = COALESCE(?, attempts),
              result = ?,
              error_message = '',
              completed_at = ?,
              started_at = NULL,
              scheduled_at = NULL
          WHERE id = ?
            AND status = 'processing'
            AND attempts = ?
            AND (? = 0 AND ? IS NULL OR started_at IS ?)
        `,
      )
      .run(
        options.attempts ?? null,
        serializedResult,
        now,
        jobId,
        attempts,
        exactStartedAt ? 1 : 0,
        startedAt,
        startedAt,
      );
    return updateResult.changes === 1;
  }

  const updateResult = db
    .prepare(
      `
        UPDATE jobs
        SET status = 'completed',
            attempts = COALESCE(?, attempts),
            result = ?,
            error_message = '',
            completed_at = ?,
            started_at = NULL,
            scheduled_at = NULL
        WHERE id = ? AND status = ?
      `,
    )
    .run(
      options.attempts ?? null,
      serializedResult,
      now,
      jobId,
      expectedStatus,
    );
  return updateResult.changes === 1;
}

function settleProcessingJobOutcome(
  db: DbConnection,
  options: {
    id: string;
    type: string;
    attempts: number;
    expectedAttempts: number;
    expectedStartedAt: number | null;
    exactStartedAt?: boolean;
    leaseToken?: symbol;
    maxAttempts: number;
    payload: JobPayload | Record<string, unknown>;
    exhausted: boolean;
    message: string;
    now: number;
    scheduleFloor: number;
    coalescedScheduleFloor?: (mergedAttempts: number) => number;
    retryAt?: number;
    requeueResult?: Record<string, unknown>;
    failedResult?: Record<string, unknown>;
    preserveWebhookErrorOnRequeue?: boolean;
    webhookMeta?: {
      hasResponseMeta: boolean;
      responseStatus: number | null;
      durationMs: number | null;
    };
  },
): 'retried' | 'superseded' | 'failed' | 'stale' {
  const {
    id,
    type,
    attempts,
    expectedAttempts,
    expectedStartedAt,
    exactStartedAt = false,
    leaseToken,
    maxAttempts,
    payload,
    exhausted,
    message,
    now,
    scheduleFloor,
    coalescedScheduleFloor,
    retryAt,
    requeueResult,
    failedResult,
    preserveWebhookErrorOnRequeue = false,
    webhookMeta,
  } = options;
  const exactGuardFlag = exactStartedAt ? 1 : 0;
  const releaseToken = () => {
    if (leaseToken !== undefined) {
      releaseJobLeaseToken({ id, leaseToken });
    } else {
      activeJobLeaseTokens.delete(id);
    }
  };
  const feedId = getFeedFetchPayloadId(type, payload);
  const webhookDeliveryId = getWebhookDeliveryPayloadId(type, payload);

  const queuedSuccessors = feedId
    ? (
        db
          .prepare(
            `
              SELECT * FROM jobs
              WHERE type = ?
                AND status IN ('queued', 'processing')
                AND status = 'queued'
                AND id != ?
                AND CASE WHEN json_valid(payload) = 1
                         THEN json_extract(payload, '$.feedId') END = ?
              ORDER BY created_at ASC, id ASC
            `,
          )
          .all(FEED_FETCH_JOB_TYPE, id, feedId) as RawJobRow[]
      ).map(toJobRecord)
    : [];

  const supersedingSuccessors = queuedSuccessors.filter((candidate) =>
    isSupersedingFeedPayload(candidate.payload),
  );
  const nonSupersedingSuccessors = queuedSuccessors.filter(
    (candidate) => !isSupersedingFeedPayload(candidate.payload),
  );

  if (exhausted) {
    const failedUpdate =
      failedResult !== undefined
        ? db
            .prepare(
              `
                UPDATE jobs
                SET status = 'failed',
                    attempts = ?,
                    error_message = ?,
                    result = ?,
                    completed_at = ?,
                    started_at = NULL
                WHERE id = ?
                  AND status = 'processing'
                  AND attempts = ?
                  AND (? = 0 AND ? IS NULL OR started_at IS ?)
              `,
            )
            .run(
              attempts,
              message,
              JSON.stringify(failedResult),
              now,
              id,
              expectedAttempts,
              exactGuardFlag,
              expectedStartedAt,
              expectedStartedAt,
            )
        : db
            .prepare(
              `
                UPDATE jobs
                SET status = 'failed',
                    attempts = ?,
                    error_message = ?,
                    completed_at = ?,
                    started_at = NULL
                WHERE id = ?
                  AND status = 'processing'
                  AND attempts = ?
                  AND (? = 0 AND ? IS NULL OR started_at IS ?)
              `,
            )
            .run(
              attempts,
              message,
              now,
              id,
              expectedAttempts,
              exactGuardFlag,
              expectedStartedAt,
              expectedStartedAt,
            );
    if (failedUpdate.changes !== 1) {
      return 'stale';
    }
    releaseToken();

    if (type === AI_PROCESS_JOB_TYPE) {
      const aiArticleId =
        typeof (payload as Record<string, unknown>).articleId === 'string' &&
        (payload as Record<string, unknown>).articleId
          ? ((payload as Record<string, unknown>).articleId as string)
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
      ).run(attempts, message, now, duplicate.id);
    }

    if (webhookDeliveryId) {
      if (webhookMeta?.hasResponseMeta) {
        db.prepare(
          `
            UPDATE webhook_deliveries
            SET status = 'failed',
                attempts = ?,
                response_status = ?,
                duration_ms = COALESCE(?, duration_ms),
                error_message = ?,
                next_retry_at = NULL,
                completed_at = MAX(COALESCE(completed_at, 0), ?),
                updated_at = MAX(updated_at, ?)
            WHERE id = ?
              AND (job_id IS NULL OR job_id = ?)
              AND (
                status IN ('queued', 'retrying')
                OR (status = 'processing' AND attempts = ?)
              )
          `,
        ).run(
          attempts,
          webhookMeta.responseStatus,
          webhookMeta.durationMs,
          message,
          now,
          now,
          webhookDeliveryId,
          id,
          expectedAttempts,
        );
      } else {
        db.prepare(
          `
            UPDATE webhook_deliveries
            SET status = 'failed',
                attempts = ?,
                error_message = ?,
                next_retry_at = NULL,
                completed_at = MAX(COALESCE(completed_at, 0), ?),
                updated_at = MAX(updated_at, ?)
            WHERE id = ?
              AND (job_id IS NULL OR job_id = ?)
              AND (
                status IN ('queued', 'retrying')
                OR (status = 'processing' AND attempts = ?)
              )
          `,
        ).run(
          attempts,
          message,
          now,
          now,
          webhookDeliveryId,
          id,
          expectedAttempts,
        );
      }
    }
    return 'failed';
  }

  if (supersedingSuccessors.length > 0) {
    const supersededResult = { supersededBy: supersedingSuccessors[0].id };
    const completedProcessing = markJobCompleted(
      db,
      id,
      'processing',
      supersededResult,
      now,
      {
        attempts,
        guardAttempt: {
          attempts: expectedAttempts,
          startedAt: expectedStartedAt,
          exactStartedAt,
        },
      },
    );
    if (!completedProcessing) {
      return 'stale';
    }
    releaseToken();
    for (const duplicate of nonSupersedingSuccessors) {
      markJobCompleted(db, duplicate.id, 'queued', supersededResult, now);
    }
    return 'superseded';
  }

  if (nonSupersedingSuccessors.length > 0) {
    const [target, ...extraDuplicates] = nonSupersedingSuccessors;
    const mergedAttempts = Math.max(target.attempts, attempts);
    const rawMergedRetryAt = mergeRetryAt(target.result.retryAt, retryAt);
    const mergedRetryAt =
      rawMergedRetryAt !== undefined ? Math.round(rawMergedRetryAt) : undefined;
    const mergedScheduledAt = Math.max(
      coalescedScheduleFloor
        ? coalescedScheduleFloor(mergedAttempts)
        : scheduleFloor,
      target.scheduledAt ?? 0,
      mergedRetryAt ?? 0,
    );
    const mergedPayload =
      isForcedFeedPayload(payload) || isForcedFeedPayload(target.payload)
        ? { ...target.payload, force: true }
        : target.payload;
    const mergedResult = {
      ...target.result,
      ...(mergedRetryAt !== undefined ? { retryAt: mergedRetryAt } : {}),
    };
    const coalescedResult = {
      coalescedInto: target.id,
      ...(mergedRetryAt !== undefined ? { retryAt: mergedRetryAt } : {}),
    };

    const coalescedProcessing = markJobCompleted(
      db,
      id,
      'processing',
      coalescedResult,
      now,
      {
        attempts,
        guardAttempt: {
          attempts: expectedAttempts,
          startedAt: expectedStartedAt,
          exactStartedAt,
        },
      },
    );
    if (!coalescedProcessing) {
      return 'stale';
    }
    releaseToken();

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
      markJobCompleted(db, duplicate.id, 'queued', coalescedResult, now);
    }
    return 'retried';
  }

  const requeuedUpdate =
    requeueResult !== undefined
      ? db
          .prepare(
            `
              UPDATE jobs
              SET status = 'queued',
                  attempts = ?,
                  error_message = ?,
                  scheduled_at = ?,
                  started_at = NULL,
                  result = ?
              WHERE id = ?
                AND status = 'processing'
                AND attempts = ?
                AND (? = 0 AND ? IS NULL OR started_at IS ?)
            `,
          )
          .run(
            attempts,
            message,
            scheduleFloor,
            JSON.stringify(requeueResult),
            id,
            expectedAttempts,
            exactGuardFlag,
            expectedStartedAt,
            expectedStartedAt,
          )
      : db
          .prepare(
            `
              UPDATE jobs
              SET status = 'queued',
                  attempts = ?,
                  error_message = ?,
                  scheduled_at = ?,
                  started_at = NULL
              WHERE id = ?
                AND status = 'processing'
                AND attempts = ?
                AND (? = 0 AND ? IS NULL OR started_at IS ?)
            `,
          )
          .run(
            attempts,
            message,
            scheduleFloor,
            id,
            expectedAttempts,
            exactGuardFlag,
            expectedStartedAt,
            expectedStartedAt,
          );
  if (requeuedUpdate.changes !== 1) {
    return 'stale';
  }
  releaseToken();

  if (webhookDeliveryId) {
    if (webhookMeta?.hasResponseMeta) {
      db.prepare(
        `
          UPDATE webhook_deliveries
          SET status = 'retrying',
              attempts = ?,
              response_status = ?,
              duration_ms = COALESCE(?, duration_ms),
              error_message = ?,
              next_retry_at = ?,
              completed_at = NULL,
              updated_at = MAX(updated_at, ?)
          WHERE id = ?
            AND (job_id IS NULL OR job_id = ?)
            AND (
              status IN ('queued', 'retrying')
              OR (status = 'processing' AND attempts = ?)
            )
        `,
      ).run(
        attempts,
        webhookMeta.responseStatus,
        webhookMeta.durationMs,
        message,
        scheduleFloor,
        now,
        webhookDeliveryId,
        id,
        expectedAttempts,
      );
    } else {
      db.prepare(
        `
          UPDATE webhook_deliveries
          SET status = 'retrying',
              attempts = ?,
              error_message = CASE
                WHEN ? = 1 AND error_message != '' THEN error_message
                ELSE ?
              END,
              next_retry_at = ?,
              completed_at = NULL,
              updated_at = MAX(updated_at, ?)
          WHERE id = ?
            AND (job_id IS NULL OR job_id = ?)
            AND (
              status IN ('queued', 'retrying')
              OR (status = 'processing' AND attempts = ?)
            )
        `,
      ).run(
        attempts,
        preserveWebhookErrorOnRequeue ? 1 : 0,
        message,
        scheduleFloor,
        now,
        webhookDeliveryId,
        id,
        expectedAttempts,
      );
    }
  }
  return 'retried';
}

function prepareQueuedJobInsert(db: DbConnection) {
  const stmt = db.prepare(
    `
      INSERT INTO jobs (
        id, type, status, payload, result, error_message, attempts,
        max_attempts, scheduled_at, created_at
      ) VALUES (?, ?, 'queued', ?, '{}', '', 0, ?, ?, ?)
    `,
  );
  return (options: QueuedJobInsertOptions): string => {
    const id = options.id ?? crypto.randomUUID();
    const scheduledAt =
      options.scheduledAt === undefined ? options.now : options.scheduledAt;
    stmt.run(
      id,
      options.type,
      JSON.stringify(options.payload),
      options.maxAttempts,
      scheduledAt,
      options.now,
    );
    return id;
  };
}

function insertQueuedJobRecord(
  db: DbConnection,
  options: QueuedJobInsertOptions,
): JobRecord {
  const id = prepareQueuedJobInsert(db)(options);
  return readJob(id) as JobRecord;
}

function countActiveJobsByType(db: DbConnection, type: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM jobs
       WHERE type = ? AND status IN ('queued', 'processing')`,
    )
    .get(type) as { count: number };
  return Number(row.count || 0);
}

function getRemainingQueueCapacity(
  db: DbConnection,
  type: string,
  defaultCapacity: number,
  requestedLimit: number,
): number {
  const activeCount = countActiveJobsByType(db, type);
  const capacity = Math.max(requestedLimit, defaultCapacity);
  return Math.min(requestedLimit, Math.max(0, capacity - activeCount));
}

function hasActiveArticleCrawl(articleId: string, db: DbConnection): boolean {
  const row = db
    .prepare(
      `SELECT 1 FROM jobs crawl
       WHERE crawl.type = ?
         AND crawl.status IN ('queued', 'processing')
         AND CASE WHEN json_valid(crawl.payload) = 1
                  THEN json_extract(crawl.payload, '$.articleId') END = ?
       LIMIT 1`,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, articleId);
  return Boolean(row);
}

function countUngatedActiveJevJobs(db: DbConnection): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM jobs j
       WHERE j.type = ?
         AND j.status IN ('queued', 'processing')
         AND NOT EXISTS (
           SELECT 1 FROM jobs crawl
           WHERE crawl.type = ?
             AND crawl.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(crawl.payload) = 1
                      THEN json_extract(crawl.payload, '$.articleId') END =
                 CASE WHEN json_valid(j.payload) = 1
                      THEN json_extract(j.payload, '$.articleId') END
         )`,
    )
    .get(JEV_PROCESS_JOB_TYPE, ARTICLE_CRAWL_JOB_TYPE) as { count: number };
  return Number(row.count || 0);
}

function countCrawlGatedActiveJevJobsForFeed(
  feedId: string,
  db: DbConnection,
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM jobs j
       WHERE j.type = ?
         AND j.status IN ('queued', 'processing')
         AND COALESCE(
               CASE WHEN json_valid(j.payload) = 1
                    THEN json_extract(j.payload, '$.feedId') END,
               (SELECT a.feed_id FROM articles a
                WHERE a.id = CASE WHEN json_valid(j.payload) = 1
                                  THEN json_extract(j.payload, '$.articleId') END)
             ) = ?
         AND EXISTS (
           SELECT 1 FROM jobs crawl
           WHERE crawl.type = ?
             AND crawl.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(crawl.payload) = 1
                      THEN json_extract(crawl.payload, '$.articleId') END =
                 CASE WHEN json_valid(j.payload) = 1
                      THEN json_extract(j.payload, '$.articleId') END
         )`,
    )
    .get(JEV_PROCESS_JOB_TYPE, feedId, ARTICLE_CRAWL_JOB_TYPE) as {
    count: number;
  };
  return Number(row.count || 0);
}

function getRemainingUngatedJevQueueCapacity(db: DbConnection): number {
  return Math.max(
    0,
    DEFAULT_JEV_QUEUE_CAPACITY - countUngatedActiveJevJobs(db),
  );
}

function getRemainingJevQueueCapacityForArticle(
  db: DbConnection,
  articleId: string,
  feedId: string,
): number {
  const activeCount = hasActiveArticleCrawl(articleId, db)
    ? countCrawlGatedActiveJevJobsForFeed(feedId, db)
    : countUngatedActiveJevJobs(db);
  return Math.max(0, DEFAULT_JEV_QUEUE_CAPACITY - activeCount);
}
function readArticleVisibility(
  db: DbConnection,
  articleId: string,
): ArticleVisibility | null {
  const row = db
    .prepare(
      `
        SELECT a.feed_id,
               a.jev_score,
               a.hidden,
               a.rejected,
               a.thumbs_down,
               a.cleared_at,
               f.enabled AS feed_enabled,
               f.fetch_full_text AS feed_fetch_full_text
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.id = ?
      `,
    )
    .get(articleId) as
    | {
        feed_id: string;
        jev_score: number | null;
        hidden: number | null;
        rejected: number | null;
        thumbs_down: number | null;
        cleared_at: number | null;
        feed_enabled: number | null;
        feed_fetch_full_text: number | null;
      }
    | undefined;
  if (!row) return null;
  return {
    feedId: row.feed_id,
    jevScore: row.jev_score ?? null,
    feedFetchFullText: Boolean(row.feed_fetch_full_text),
    isVisible:
      Boolean(row.feed_enabled) &&
      row.cleared_at == null &&
      !row.hidden &&
      !row.rejected &&
      !row.thumbs_down,
  };
}

let claimTurnCounter = 0;
const laneFeedTurn = new Map<
  string,
  Map<string, { seq: number; jobId: string }>
>();

function recoverProcessingJobsInternal(
  now: number,
  options: { ignoreLease: boolean },
): RecoveryResult {
  const { ignoreLease } = options;
  const db = getDb();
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
      const exhaustedCrawlArticleIds: string[] = [];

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
        const jobPayload = parseJsonObject(job.payload);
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
        const feedId = getFeedFetchPayloadId(job.type, jobPayload);
        if (feedId) {
          feedIds.add(feedId);
          const prevStart = abandonedFeedStarts.get(feedId);
          if (prevStart === undefined || startedAt < prevStart) {
            abandonedFeedStarts.set(feedId, startedAt);
          }
          if (exhausted) exhaustedFeeds.set(feedId, startedAt);
        }

        const disposition = settleProcessingJobOutcome(db, {
          id: job.id,
          type: job.type,
          attempts,
          expectedAttempts: rawAttempts,
          expectedStartedAt: job.started_at,
          exactStartedAt: true,
          maxAttempts,
          payload: jobPayload,
          exhausted,
          message,
          now,
          scheduleFloor: scheduledAt,
          coalescedScheduleFloor: (mergedAttempts) =>
            ignoreLease ? now : now + getRetryDelayMs(mergedAttempts),
          retryAt: jobRetryAt,
          preserveWebhookErrorOnRequeue: ignoreLease,
          ...(exhausted && job.type === ARTICLE_CRAWL_JOB_TYPE
            ? {
                failedResult: {
                  ...jobResult,
                  retryable: true,
                  permanent: false,
                  cooldownUntil: Math.max(
                    now + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
                    jobRetryAt ?? 0,
                  ),
                },
              }
            : {}),
          ...(rawJobRetryAt !== undefined && jobRetryAt !== undefined
            ? { requeueResult: { ...jobResult, retryAt: jobRetryAt } }
            : {}),
        });
        if (disposition === 'stale') {
          continue;
        }
        if (disposition === 'failed') {
          if (job.type === ARTICLE_CRAWL_JOB_TYPE) {
            const articleId =
              typeof jobPayload.articleId === 'string' && jobPayload.articleId
                ? jobPayload.articleId
                : null;
            if (articleId) exhaustedCrawlArticleIds.push(articleId);
          }
          jobsFailed += 1;
        } else {
          if (disposition === 'superseded' && feedId) {
            supersededFeeds.add(feedId);
          }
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

        const errorMessage = redactSecrets(
          (recoveredLog && logAfterStart?.error_message) ||
            logAfterStart?.error_message ||
            staleLogMessage,
        );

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
                poll_suspended_reason = CASE
                  WHEN COALESCE(poll_suspended_reason, '') != '' THEN poll_suspended_reason
                  WHEN COALESCE(error_count, 0) + 1 >= 10 THEN 'error_limit'
                  ELSE poll_suspended_reason
                END,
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
        exhaustedCrawlArticleIds,
      };
    })
    .immediate();

  for (const articleId of recovered.exhaustedCrawlArticleIds) {
    queueFallbackScoringAfterTerminalCrawl(articleId, { now });
    broadcast('article_updated', {
      articleId,
      status: 'failed',
      upgraded: false,
      error: 'Article crawl interrupted before completion',
      retryable: true,
    });
  }

  return {
    jobsRequeued: recovered.jobsRequeued,
    jobsFailed: recovered.jobsFailed,
    fetchLogsRecovered: recovered.fetchLogsRecovered,
  };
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
  laneFeedTurn.clear();
  return recoverProcessingJobsInternal(now, { ignoreLease: true });
}

let activeRun: Promise<RunJobsResult> | null = null;
let feedFetchSettledHandler: (() => void) | null = null;

export function setFeedFetchSettledHandler(handler: (() => void) | null): void {
  feedFetchSettledHandler = handler;
}

type JobRunControl = {
  feedBudget: number;
  crawlBudget: number;
  scoringBudget: number;
  webhookBudget: number;
  feedProcessed: number;
  crawlProcessed: number;
  scoringProcessed: number;
  webhookProcessed: number;
  allowedTypes: Set<string> | null;
  crawlProcessedByFeed: Map<string, number>;
  targetedFeedJobIds: Set<string>;
  pendingFollowUpJobIds: Set<string>;
  reservedFollowUpJobIds: Set<string>;
  initialPinnedNow: number | null;
  pinnedNow: number | null;
  nowFloor: number;
  startedAtWallClock: number;
  dirtyBackfill: boolean;
  onParkCallbacks: Set<() => void>;
  wake?: () => void;
};
let runControl: JobRunControl | null = null;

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

  let queuedBehindProcessing = false;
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
    const resetAttempts = options.resetAttempts === true || supersedeProcessing;
    const forceArticleCrawl =
      type === ARTICLE_CRAWL_JOB_TYPE &&
      (payload as ArticleCrawlJobPayload).forceOverwrite === true;
    const explicitJevRefresh = type === JEV_PROCESS_JOB_TYPE;
    const existingProcessing = readActiveJobByStatus(
      type,
      key,
      value,
      'processing',
    );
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
          resetAttempts ||
          forceArticleCrawl ||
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
        };
        if (forceRefresh) nextPayload.force = true;
        if (supersedeProcessing) nextPayload.supersedeProcessing = true;
        if (forceArticleCrawl) nextPayload.forceOverwrite = true;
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
                attempts = CASE WHEN ? = 1 THEN 0 ELSE attempts END,
                max_attempts = MAX(max_attempts, ?),
                error_message = '',
                payload = ?,
                result = ?
            WHERE id = ? AND status = 'queued'
          `,
        ).run(
          nextScheduledAt,
          resetAttempts ? 1 : 0,
          maxAttempts,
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
      if (
        existingProcessing &&
        (forceRefresh ||
          supersedeProcessing ||
          resetAttempts ||
          forceArticleCrawl)
      ) {
        queuedBehindProcessing = true;
      }
      return readJob(existingQueued.id) || existingQueued;
    }

    if (existingProcessing) {
      const existingForced =
        type === FEED_FETCH_JOB_TYPE &&
        isForcedFeedPayload(existingProcessing.payload);
      if (
        !supersedeProcessing &&
        !resetAttempts &&
        !forceArticleCrawl &&
        (!forceRefresh || existingForced)
      ) {
        return existingProcessing;
      }
      queuedBehindProcessing = true;
    }

    return insertQueuedJobRecord(db, {
      type,
      payload,
      maxAttempts,
      scheduledAt,
      now,
    });
  });

  const queuedJob = enqueueTx.immediate();
  if (queuedBehindProcessing && runControl) {
    runControl.pendingFollowUpJobIds.add(queuedJob.id);
  }
  return queuedJob;
}

export function enqueueFeedFetch(
  feedId: string,
  options: {
    force?: boolean;
    supersedeProcessing?: boolean;
    now?: number;
    resetAttempts?: boolean;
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
      resetAttempts: options.resetAttempts,
    },
  );
}

export function supersedeWebhookDeliveryJobs(
  filter: { deliveryId?: string; webhookId?: string },
  options: { supersededBy?: string; now?: number } = {},
): number {
  if (!filter.deliveryId && !filter.webhookId) return 0;
  const db = getDb();
  const now = options.now ?? Date.now();
  const supersededBy = options.supersededBy ?? 'superseded';

  const runSupersede = (): number => {
    const clauses = [
      'type = ?',
      "status IN ('queued', 'processing')",
      'json_valid(payload) = 1',
    ];
    const params: Array<string | number> = [WEBHOOK_DELIVER_JOB_TYPE];
    if (filter.deliveryId) {
      clauses.push("json_extract(payload, '$.deliveryId') = ?");
      params.push(filter.deliveryId);
    }
    if (filter.webhookId) {
      clauses.push("json_extract(payload, '$.webhookId') = ?");
      params.push(filter.webhookId);
    }

    const activeRows = db
      .prepare(`SELECT id, status FROM jobs WHERE ${clauses.join(' AND ')}`)
      .all(...params) as Array<{ id: string; status: string }>;
    if (activeRows.length === 0) return 0;

    let changes = 0;
    const deleteQueued = db.prepare(
      "DELETE FROM jobs WHERE id = ? AND status = 'queued'",
    );
    const supersededResult = { supersededBy };

    for (const row of activeRows) {
      activeJobLeaseTokens.delete(row.id);
      if (row.status === 'queued') {
        changes += deleteQueued.run(row.id).changes;
      } else if (
        markJobCompleted(db, row.id, 'processing', supersededResult, now)
      ) {
        changes += 1;
      }
    }
    return changes;
  };

  return db.inTransaction
    ? runSupersede()
    : db.transaction(runSupersede).immediate();
}

export function enqueueWebhookReplayJob(
  deliveryId: string,
  webhookId: string,
  options: {
    now?: number;
    maxAttempts?: number;
    scheduledAt?: number | null;
  } = {},
): JobRecord {
  const db = getDb();
  const now = options.now ?? Date.now();
  const maxAttempts =
    options.maxAttempts ?? DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS;
  const scheduledAt =
    options.scheduledAt === undefined ? now : options.scheduledAt;

  const runEnqueueReplay = (): JobRecord => {
    const id = crypto.randomUUID();
    supersedeWebhookDeliveryJobs({ deliveryId }, { supersededBy: id, now });
    return insertQueuedJobRecord(db, {
      id,
      type: WEBHOOK_DELIVER_JOB_TYPE,
      payload: {
        deliveryId,
        webhookId,
        replay: true,
      },
      maxAttempts,
      scheduledAt,
      now,
    });
  };

  return db.inTransaction
    ? runEnqueueReplay()
    : db.transaction(runEnqueueReplay).immediate();
}

export function enqueueWebhookDelivery(
  deliveryId: string,
  webhookId: string,
  options: {
    replay?: boolean;
    now?: number;
    maxAttempts?: number;
    scheduledAt?: number | null;
  } = {},
): JobRecord {
  if (options.replay) {
    return enqueueWebhookReplayJob(deliveryId, webhookId, {
      now: options.now,
      maxAttempts: options.maxAttempts,
      scheduledAt: options.scheduledAt,
    });
  }
  return enqueueJob(
    WEBHOOK_DELIVER_JOB_TYPE,
    {
      deliveryId,
      webhookId,
    },
    'deliveryId',
    deliveryId,
    {
      now: options.now,
      maxAttempts: options.maxAttempts ?? DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
      scheduledAt: options.scheduledAt,
    },
  );
}

export function hasBlockingArticleCrawlJob(
  articleId: string,
  settings: CrawlExtractionSettings,
  db = getDb(),
  now = Date.now(),
): boolean {
  const activeRows = db
    .prepare(
      `
        SELECT status, payload FROM jobs
        WHERE type = ?
          AND status IN ('queued', 'processing')
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
      `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as Array<{
    status: string;
    payload: string | null;
  }>;
  if (
    activeRows.some(
      (row) =>
        row.status === 'processing' ||
        doesCrawlPayloadMatchSettings(row.payload, settings),
    )
  ) {
    return true;
  }

  const latestSettled = db
    .prepare(
      `
        SELECT status, payload, result, completed_at, created_at FROM jobs
        WHERE type = ?
          AND status IN ('completed', 'failed')
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
        LIMIT 1
      `,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, articleId) as
    | {
        status: string;
        payload: string | null;
        result: string | null;
        completed_at: number | null;
        created_at: number;
      }
    | undefined;
  if (!latestSettled) return false;
  if (!doesCrawlPayloadMatchSettings(latestSettled.payload, settings)) {
    return false;
  }
  if (latestSettled.status === 'completed') {
    return true;
  }

  const parsedResult = parseJsonObject(latestSettled.result);
  if (
    parsedResult.retryable === true &&
    parsedResult.permanent !== true &&
    parsedResult.ssrfBlocked !== true
  ) {
    const cooldownUntil = getArticleCrawlJobCooldownUntil(
      parsedResult,
      latestSettled.completed_at ?? latestSettled.created_at,
    );
    return cooldownUntil === null || now < cooldownUntil;
  }

  return true;
}

export function queueFallbackScoringAfterTerminalCrawl(
  articleId: string,
  options: { now?: number } = {},
): void {
  const db = getDb();
  const now = options.now ?? Date.now();
  const row = db
    .prepare(
      `
        SELECT a.id, a.feed_id, a.summary, a.content, a.jev_score,
               a.read, a.saved,
               a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
               f.enabled AS feed_enabled,
               am.analysis_status, am.processed_at
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id
        WHERE a.id = ?
      `,
    )
    .get(articleId) as
    | {
        id: string;
        feed_id: string;
        summary: string | null;
        content: string | null;
        jev_score: number | null;
        read: number | null;
        saved: number | null;
        hidden: number | null;
        rejected: number | null;
        thumbs_down: number | null;
        cleared_at: number | null;
        feed_enabled: number | null;
        analysis_status: string | null;
        processed_at: number | null;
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

  const activeCrawl = db
    .prepare(
      `
        SELECT 1 FROM jobs
        WHERE type = ?
          AND status IN ('queued', 'processing')
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        LIMIT 1
      `,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, articleId);
  if (activeCrawl) return;

  const activeAi = readActiveJob(AI_PROCESS_JOB_TYPE, 'articleId', articleId);
  if (activeAi) {
    return;
  }

  const aiConfigured = isAiProcessingConfigured();
  const canAnalyzeWithAi =
    aiConfigured &&
    (Number(row.read ?? 0) === 0 || Boolean(row.saved)) &&
    hasArticleAnalysisText(row.summary, row.content);

  if (canAnalyzeWithAi) {
    const settledAi = db
      .prepare(
        `
          SELECT 1 FROM jobs
          WHERE type = ?
            AND status IN ('completed', 'failed')
            AND CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.articleId') END = ?
            AND (
              status = 'failed'
              OR COALESCE(
                CASE WHEN json_valid(result) = 1
                     THEN json_extract(result, '$.skipped') END,
                0
              ) != 1
            )
          LIMIT 1
        `,
      )
      .get(AI_PROCESS_JOB_TYPE, articleId);
    const alreadySettledAi =
      row.analysis_status === 'failed' ||
      row.analysis_status === 'skipped' ||
      row.analysis_status === 'completed' ||
      (row.analysis_status === 'ready' && row.processed_at != null) ||
      Boolean(settledAi);
    if (!alreadySettledAi) {
      const queued = enqueueAiProcess(articleId, {
        feedId: row.feed_id,
        now,
      });
      if (queued) return;
    }
  }

  if (row.jev_score == null) {
    const pendingRefresh = db
      .prepare('SELECT 1 FROM ranking_refresh_queue WHERE article_id = ?')
      .get(articleId);
    if (!pendingRefresh) {
      enqueueJevProcess(articleId, { feedId: row.feed_id, now });
    }
  }
}

export function enqueueArticleCrawl(
  articleId: string,
  options: {
    feedId?: string;
    now?: number;
    scheduledAt?: number | null;
    force?: boolean;
    interactive?: boolean;
    forceOverwrite?: boolean;
    allowRetryFailed?: boolean;
  } = {},
): JobRecord | null {
  const db = getDb();
  const now = options.now ?? Date.now();
  const scheduledAt = options.scheduledAt ?? now;
  const interactive = Boolean(options.interactive);
  const force = Boolean(options.force);
  const forceOverwrite = Boolean(options.forceOverwrite);
  const article = db
    .prepare(
      `SELECT a.feed_id, a.read, a.saved, a.content, a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
              f.enabled AS feed_enabled, f.fetch_full_text AS feed_fetch_full_text,
              f.css_selector AS feed_css_selector, f.use_proxy AS feed_use_proxy
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ?`,
    )
    .get(articleId) as
    | {
        feed_id: string;
        read: number | null;
        saved: number | null;
        content: string | null;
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
    (forceOverwrite && article.saved) ||
    article.cleared_at != null ||
    article.rejected ||
    article.thumbs_down ||
    (article.saved && stripHtml(article.content || '').length > 0 && !force) ||
    (!force &&
      !interactive &&
      (!article.feed_enabled ||
        (!article.feed_fetch_full_text && !forceOverwrite) ||
        article.hidden))
  ) {
    return null;
  }
  if (article.hidden) {
    if (!interactive || !article.read || hasExplicitHide(articleId)) {
      return null;
    }
  }

  const settings = normalizeCrawlSettings({
    cssSelector: article.feed_css_selector,
    useProxy: article.feed_use_proxy,
  });
  const payload: ArticleCrawlJobPayload = forceOverwrite
    ? {
        articleId,
        feedId: options.feedId ?? article.feed_id,
        forceOverwrite: true,
        ...(force ? { force: true } : {}),
        ...(interactive ? { interactive: true } : {}),
      }
    : {
        articleId,
        feedId: options.feedId ?? article.feed_id,
        cssSelector: settings.cssSelector,
        useProxy: settings.useProxy,
        ...(force ? { force: true } : {}),
        ...(interactive ? { interactive: true } : {}),
      };

  return db
    .transaction(() => {
      const existingQueued = readActiveJobByStatus(
        ARTICLE_CRAWL_JOB_TYPE,
        'articleId',
        articleId,
        'queued',
      );
      if (existingQueued) {
        const existingPayload = existingQueued.payload as Record<
          string,
          unknown
        >;
        const forceOverwriteAdded = Boolean(
          forceOverwrite && existingPayload.forceOverwrite !== true,
        );
        const resetRetryState =
          forceOverwrite ||
          !doesCrawlPayloadMatchSettings(existingQueued.payload, settings);
        const forceAdded = Boolean(force && existingPayload.force !== true);
        const interactiveAdded = Boolean(
          interactive && existingPayload.interactive !== true,
        );
        const activeRetryBackoffFloor =
          !resetRetryState &&
          !options.allowRetryFailed &&
          existingQueued.attempts > 0 &&
          existingQueued.scheduledAt != null &&
          existingQueued.scheduledAt > now
            ? existingQueued.scheduledAt
            : 0;
        const retryFloor = resetRetryState
          ? 0
          : Math.max(
              parseRetryAt(existingQueued.result.retryAt) ?? 0,
              activeRetryBackoffFloor,
            );
        const desiredSchedule =
          interactive || force || forceOverwrite
            ? Math.min(existingQueued.scheduledAt ?? now, now)
            : Math.min(existingQueued.scheduledAt ?? scheduledAt, scheduledAt);
        const targetSchedule = Math.max(desiredSchedule, retryFloor);
        if (
          resetRetryState ||
          forceOverwriteAdded ||
          forceAdded ||
          interactiveAdded ||
          targetSchedule !== existingQueued.scheduledAt
        ) {
          const mergedPayload: ArticleCrawlJobPayload = {
            ...payload,
            ...(existingPayload.forceOverwrite === true || forceOverwrite
              ? { forceOverwrite: true }
              : {}),
            ...(existingPayload.force === true || force ? { force: true } : {}),
            ...(existingPayload.interactive === true || interactive
              ? { interactive: true }
              : {}),
          };
          db.prepare(
            `
              UPDATE jobs
              SET payload = ?,
                  attempts = CASE WHEN ? = 1 THEN 0 ELSE attempts END,
                  scheduled_at = ?,
                  error_message = CASE WHEN ? = 1 THEN '' ELSE error_message END,
                  result = CASE WHEN ? = 1 THEN '{}' ELSE result END
              WHERE id = ? AND status = 'queued'
            `,
          ).run(
            JSON.stringify(mergedPayload),
            resetRetryState ? 1 : 0,
            targetSchedule,
            resetRetryState ? 1 : 0,
            resetRetryState ? 1 : 0,
            existingQueued.id,
          );
          return readJob(existingQueued.id) || existingQueued;
        }
        return existingQueued;
      }

      const existingProcessing = readActiveJobByStatus(
        ARTICLE_CRAWL_JOB_TYPE,
        'articleId',
        articleId,
        'processing',
      );
      if (
        existingProcessing &&
        doesCrawlPayloadMatchSettings(existingProcessing.payload, settings) &&
        !force &&
        !forceOverwrite
      ) {
        return existingProcessing;
      }

      const settledRows = db
        .prepare(
          `
            SELECT id, status, payload, result FROM jobs
            WHERE type = ?
              AND status IN ('completed', 'failed')
              AND CASE WHEN json_valid(payload) = 1
                       THEN json_extract(payload, '$.articleId') END = ?
            ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
          `,
        )
        .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as Array<{
        id: string;
        status: string;
        payload: string | null;
        result: string | null;
      }>;

      if (settledRows.length > 0 && !existingProcessing) {
        const [reusable, ...staleDuplicates] = settledRows;
        if (staleDuplicates.length > 0) {
          const dupIds = JSON.stringify(staleDuplicates.map((row) => row.id));
          db.prepare(
            `DELETE FROM jobs WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('completed', 'failed')`,
          ).run(dupIds);
        }
        const reusableResult = parseJsonObject(reusable.result);
        const preserveRetryFloor =
          !options.allowRetryFailed &&
          !force &&
          !forceOverwrite &&
          doesCrawlPayloadMatchSettings(reusable.payload, settings);
        const settledRetryFloor = preserveRetryFloor
          ? (parseRetryAt(reusableResult.retryAt) ?? 0)
          : 0;
        const effectiveScheduledAt = Math.max(scheduledAt, settledRetryFloor);
        const nextResult =
          settledRetryFloor > now
            ? JSON.stringify({ retryAt: settledRetryFloor })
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
                completed_at = NULL,
                created_at = ?
            WHERE id = ? AND status IN ('completed', 'failed')
          `,
        ).run(
          JSON.stringify(payload),
          nextResult,
          DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
          effectiveScheduledAt,
          now,
          reusable.id,
        );
        const reused = readJob(reusable.id);
        if (reused) return reused;
      }

      const id = crypto.randomUUID();
      db.prepare(
        `
          INSERT INTO jobs (
            id, type, status, payload, result, error_message, attempts,
            max_attempts, scheduled_at, created_at
          ) VALUES (?, ?, 'queued', ?, '{}', '', 0, ?, ?, ?)
        `,
      ).run(
        id,
        ARTICLE_CRAWL_JOB_TYPE,
        JSON.stringify(payload),
        DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
        scheduledAt,
        now,
      );
      return readJob(id) as JobRecord;
    })
    .immediate();
}

export function stampLegacyCrawlJobSettingsForFeed(
  feedId: string,
  previousSettings: {
    cssSelector?: string | null;
    useProxy?: boolean | number | null;
  },
  db = getDb(),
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

export function enqueueUnreadStubCrawlsForFeed(
  feedId: string,
  options: {
    now?: number;
    limit?: number;
    force?: boolean;
    clearTombstones?: boolean;
    reextractCrawledWithSelector?: boolean;
  } = {},
): number {
  const db = getDb();
  const now = options.now ?? Date.now();
  const maxNewCrawls = Math.max(
    1,
    Math.floor(options.limit ?? MAX_MANUAL_CRAWL_RETRY_BATCH),
  );
  const feed = db
    .prepare(
      `SELECT id, enabled, fetch_full_text, css_selector, use_proxy
       FROM feeds
       WHERE id = ?`,
    )
    .get(feedId) as
    | {
        id: string;
        enabled: number | null;
        fetch_full_text: number | null;
        css_selector: string | null;
        use_proxy: number | null;
      }
    | undefined;
  if (!feed || !feed.enabled || !feed.fetch_full_text) {
    return 0;
  }

  const settings = normalizeCrawlSettings({
    cssSelector: feed.css_selector,
    useProxy: feed.use_proxy,
  });

  const txResult = db
    .transaction(() => {
      let queuedOrUpdated = 0;
      const cancelledArticleIds: string[] = [];

      if (options.clearTombstones) {
        db.prepare(
          `
            DELETE FROM jobs
            WHERE type = ?
              AND status IN ('completed', 'failed')
              AND json_valid(payload) = 1
              AND (
                json_extract(payload, '$.feedId') = ?
                OR EXISTS (
                  SELECT 1 FROM articles a
                  WHERE a.id = json_extract(jobs.payload, '$.articleId')
                    AND a.feed_id = ?
                )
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
          feedId,
          options.force ? 1 : 0,
          settings.useProxy ? 1 : 0,
          now,
          options.reextractCrawledWithSelector ? 1 : 0,
          settings.cssSelector,
        );
      }

      const queuedJobs = db
        .prepare(
          `
            SELECT j.id, j.payload, j.result,
                   a.id AS article_id, a.read, a.saved, a.summary, a.content,
                   a.body_origin, a.hidden, a.rejected, a.thumbs_down, a.cleared_at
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
          `,
        )
        .all(ARTICLE_CRAWL_JOB_TYPE, feedId, feedId) as Array<{
        id: string;
        payload: string | null;
        result: string | null;
        article_id: string | null;
        read: number | null;
        saved: number | null;
        summary: string | null;
        content: string | null;
        body_origin: string | null;
        hidden: number | null;
        rejected: number | null;
        thumbs_down: number | null;
        cleared_at: number | null;
      }>;

      for (const job of queuedJobs) {
        if (!job.article_id) {
          db.prepare("DELETE FROM jobs WHERE id = ? AND status = 'queued'").run(
            job.id,
          );
          continue;
        }
        const origin = resolveArticleBodyOrigin({
          bodyOrigin: job.body_origin,
          summary: job.summary,
          content: job.content,
        });
        const forceCandidate = Boolean(
          options.force || (settings.cssSelector && origin === 'full'),
        );
        const reextractSelectorCandidate = Boolean(
          options.reextractCrawledWithSelector &&
          settings.cssSelector &&
          origin === 'crawled',
        );
        const stillEligible =
          job.cleared_at == null &&
          !job.hidden &&
          !job.rejected &&
          !job.thumbs_down &&
          !(job.saved && stripHtml(job.content || '').length > 0) &&
          (forceCandidate ||
            reextractSelectorCandidate ||
            shouldCrawlArticleBody(origin, settings.cssSelector));
        if (!stillEligible) {
          db.prepare("DELETE FROM jobs WHERE id = ? AND status = 'queued'").run(
            job.id,
          );
          cancelledArticleIds.push(job.article_id);
          continue;
        }
        const parsedPayload = parseJsonObject(job.payload);
        if (
          !doesCrawlPayloadMatchSettings(job.payload, settings) ||
          (forceCandidate && parsedPayload.force !== true)
        ) {
          const nextPayload: ArticleCrawlJobPayload = {
            articleId: job.article_id,
            feedId,
            cssSelector: settings.cssSelector,
            useProxy: settings.useProxy,
            ...(forceCandidate || reextractSelectorCandidate
              ? { force: true }
              : {}),
          };
          const sameProxy =
            Boolean(parsedPayload.useProxy) === settings.useProxy;
          const retryFloor =
            !options.force && sameProxy
              ? (parseRetryAt(parseJsonObject(job.result).retryAt) ?? 0)
              : 0;
          const scheduledAt = Math.max(
            now + getArticleCrawlBatchDelayMs(queuedOrUpdated),
            retryFloor,
          );
          const nextResult =
            retryFloor > now ? JSON.stringify({ retryAt: retryFloor }) : '{}';
          db.prepare(
            `
              UPDATE jobs
              SET payload = ?,
                  attempts = 0,
                  scheduled_at = ?,
                  error_message = '',
                  result = ?
              WHERE id = ? AND status = 'queued'
            `,
          ).run(JSON.stringify(nextPayload), scheduledAt, nextResult, job.id);
          queuedOrUpdated += 1;
        }
      }

      const candidates = db
        .prepare(
          `
            SELECT a.id, a.summary, a.content, a.body_origin, a.saved
            FROM articles a
            WHERE a.feed_id = ?
              AND COALESCE(a.read, 0) = 0
              AND a.cleared_at IS NULL
              AND COALESCE(a.hidden, 0) = 0
              AND COALESCE(a.rejected, 0) = 0
              AND COALESCE(a.thumbs_down, 0) = 0
            ORDER BY COALESCE(a.published_at, a.fetched_at) DESC, a.id DESC
          `,
        )
        .all(feedId) as Array<{
        id: string;
        summary: string | null;
        content: string | null;
        body_origin: string | null;
        saved: number | null;
      }>;

      const insertStmt = db.prepare(
        `
          INSERT INTO jobs (
            id, type, status, payload, result, error_message, attempts,
            max_attempts, scheduled_at, created_at
          ) VALUES (?, ?, 'queued', ?, '{}', '', 0, ?, ?, ?)
        `,
      );
      const reuseStmt = db.prepare(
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
              completed_at = NULL,
              created_at = ?
          WHERE id = ? AND status IN ('completed', 'failed')
        `,
      );

      let newlyQueued = 0;
      for (const candidate of candidates) {
        if (newlyQueued >= maxNewCrawls) break;
        if (candidate.saved && stripHtml(candidate.content || '').length > 0) {
          continue;
        }
        const origin = resolveArticleBodyOrigin({
          bodyOrigin: candidate.body_origin,
          summary: candidate.summary,
          content: candidate.content,
        });
        const forceCandidate = Boolean(
          options.force || (settings.cssSelector && origin === 'full'),
        );
        const reextractSelectorCandidate = Boolean(
          options.reextractCrawledWithSelector &&
          settings.cssSelector &&
          origin === 'crawled',
        );
        if (
          !forceCandidate &&
          !reextractSelectorCandidate &&
          !shouldCrawlArticleBody(origin, settings.cssSelector)
        ) {
          continue;
        }
        if (
          !options.force &&
          hasBlockingArticleCrawlJob(candidate.id, settings, db, now)
        ) {
          continue;
        }
        if (options.force) {
          const active = readActiveJob(
            ARTICLE_CRAWL_JOB_TYPE,
            'articleId',
            candidate.id,
          );
          if (active) continue;
        }

        const payload: ArticleCrawlJobPayload = {
          articleId: candidate.id,
          feedId,
          cssSelector: settings.cssSelector,
          useProxy: settings.useProxy,
          ...(forceCandidate || reextractSelectorCandidate
            ? { force: true }
            : {}),
        };
        const scheduledAt = now + getArticleCrawlBatchDelayMs(queuedOrUpdated);
        const settledRows = db
          .prepare(
            `
              SELECT id, payload, result FROM jobs
              WHERE type = ?
                AND status IN ('completed', 'failed')
                AND CASE WHEN json_valid(payload) = 1
                         THEN json_extract(payload, '$.articleId') END = ?
              ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
            `,
          )
          .all(ARTICLE_CRAWL_JOB_TYPE, candidate.id) as Array<{
          id: string;
          payload: string | null;
          result: string | null;
        }>;
        if (settledRows.length > 0) {
          const [existingSettled, ...extraSettled] = settledRows;
          if (extraSettled.length > 0) {
            const dupIds = JSON.stringify(extraSettled.map((row) => row.id));
            db.prepare(
              `DELETE FROM jobs WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('completed', 'failed')`,
            ).run(dupIds);
          }
          const sameProxy =
            Boolean(parseJsonObject(existingSettled.payload).useProxy) ===
            settings.useProxy;
          const retryFloor =
            !options.force && sameProxy
              ? (parseRetryAt(
                  parseJsonObject(existingSettled.result).retryAt,
                ) ?? 0)
              : 0;
          const effectiveScheduledAt = Math.max(scheduledAt, retryFloor);
          const nextResult =
            retryFloor > now ? JSON.stringify({ retryAt: retryFloor }) : '{}';
          reuseStmt.run(
            JSON.stringify(payload),
            nextResult,
            DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
            effectiveScheduledAt,
            now,
            existingSettled.id,
          );
        } else {
          insertStmt.run(
            crypto.randomUUID(),
            ARTICLE_CRAWL_JOB_TYPE,
            JSON.stringify(payload),
            DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
            scheduledAt,
            now,
          );
        }
        newlyQueued += 1;
        queuedOrUpdated += 1;
      }

      return { queuedOrUpdated, cancelledArticleIds };
    })
    .immediate();

  for (const articleId of txResult.cancelledArticleIds) {
    queueFallbackScoringAfterTerminalCrawl(articleId, { now });
  }

  return txResult.queuedOrUpdated;
}

export function enqueueArticleCrawlBackfill(
  options: { now?: number; limit?: number } = {},
): number {
  const db = getDb();
  const hasFullTextFeed = db
    .prepare(
      'SELECT 1 FROM feeds WHERE enabled = 1 AND fetch_full_text = 1 LIMIT 1',
    )
    .get();
  if (!hasFullTextFeed) return 0;

  const requestedLimit = Math.floor(
    options.limit ?? MAX_MANUAL_CRAWL_RETRY_BATCH,
  );
  if (!Number.isFinite(requestedLimit) || requestedLimit <= 0) return 0;
  const maxQueue = Math.min(50, requestedLimit);
  const activeRow = db
    .prepare(
      `SELECT COUNT(*) AS count FROM jobs
       WHERE type = ? AND status IN ('queued', 'processing')`,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE) as { count: number } | undefined;
  const activeCount = Number(activeRow?.count ?? 0);
  const remaining = maxQueue - activeCount;
  if (remaining <= 0) return 0;

  const now = options.now ?? Date.now();
  return db
    .transaction(() => {
      const candidates = db
        .prepare(
          `
            SELECT id, feed_id, summary, content, body_origin, saved,
                   css_selector, use_proxy
            FROM (
              SELECT a.id, a.feed_id, a.summary, a.content, a.body_origin, a.saved,
                     a.published_at, a.fetched_at,
                     f.css_selector, f.use_proxy,
                     ROW_NUMBER() OVER (
                       PARTITION BY a.feed_id
                       ORDER BY COALESCE(a.published_at, a.fetched_at) DESC, a.id DESC
                     ) AS feed_rank
              FROM articles a
              JOIN feeds f ON f.id = a.feed_id
              WHERE f.enabled = 1
                AND f.fetch_full_text = 1
                AND COALESCE(a.read, 0) = 0
                AND a.cleared_at IS NULL
                AND COALESCE(a.hidden, 0) = 0
                AND COALESCE(a.rejected, 0) = 0
                AND COALESCE(a.thumbs_down, 0) = 0
                AND TRIM(COALESCE(NULLIF(TRIM(a.external_url), ''), a.url, '')) != ''
                AND NOT EXISTS (
                  SELECT 1 FROM jobs active
                  WHERE active.type = ?
                    AND active.status IN ('queued', 'processing')
                    AND CASE WHEN json_valid(active.payload) = 1
                             THEN json_extract(active.payload, '$.articleId') END = a.id
                )
                AND NOT (
                  COALESCE(a.body_origin, '') = 'crawled'
                  AND (
                    TRIM(COALESCE(f.css_selector, '')) = ''
                    OR NOT EXISTS (
                      SELECT 1 FROM jobs prev
                      WHERE prev.type = ?
                        AND prev.status = 'completed'
                        AND CASE WHEN json_valid(prev.payload) = 1
                                 THEN json_extract(prev.payload, '$.articleId') END = a.id
                        AND NOT (
                          json_valid(prev.payload) = 1
                          AND json_extract(prev.payload, '$.forceOverwrite') IN (1, true)
                          AND json_type(prev.payload, '$.cssSelector') IS NULL
                        )
                        AND TRIM(COALESCE(
                              CASE WHEN json_valid(prev.payload) = 1
                                   THEN json_extract(prev.payload, '$.cssSelector') END,
                              ''
                            )) != TRIM(COALESCE(f.css_selector, ''))
                    )
                  )
                )
                AND NOT (
                  COALESCE(a.body_origin, '') = 'full'
                  AND TRIM(COALESCE(f.css_selector, '')) = ''
                )
                AND NOT EXISTS (
                  SELECT 1 FROM jobs latest
                  WHERE latest.rowid = (
                    SELECT j2.rowid FROM jobs j2
                    WHERE j2.type = ?
                      AND j2.status IN ('completed', 'failed')
                      AND CASE WHEN json_valid(j2.payload) = 1
                               THEN json_extract(j2.payload, '$.articleId') END = a.id
                    ORDER BY COALESCE(j2.completed_at, j2.created_at) DESC, j2.rowid DESC
                    LIMIT 1
                  )
                    AND (
                      (
                        json_valid(latest.payload) = 1
                        AND json_extract(latest.payload, '$.forceOverwrite') IN (1, true)
                        AND json_type(latest.payload, '$.cssSelector') IS NULL
                        AND json_type(latest.payload, '$.useProxy') IS NULL
                      )
                      OR (
                        TRIM(COALESCE(
                              CASE WHEN json_valid(latest.payload) = 1
                                   THEN json_extract(latest.payload, '$.cssSelector') END,
                              ''
                            )) = TRIM(COALESCE(f.css_selector, ''))
                        AND CASE
                              WHEN json_valid(latest.payload) = 1
                               AND json_extract(latest.payload, '$.useProxy') IN (1, true)
                              THEN 1 ELSE 0
                            END = CASE WHEN COALESCE(f.use_proxy, 0) != 0 THEN 1 ELSE 0 END
                      )
                    )
                )
            ) ranked
            ORDER BY ranked.feed_rank ASC, COALESCE(ranked.published_at, ranked.fetched_at) DESC, ranked.id DESC
            LIMIT ?
          `,
        )
        .all(
          ARTICLE_CRAWL_JOB_TYPE,
          ARTICLE_CRAWL_JOB_TYPE,
          ARTICLE_CRAWL_JOB_TYPE,
          remaining * 2,
        ) as Array<{
        id: string;
        feed_id: string;
        summary: string | null;
        content: string | null;
        body_origin: string | null;
        saved: number | null;
        css_selector: string | null;
        use_proxy: number | null;
      }>;

      if (candidates.length === 0) return 0;

      const insertStmt = db.prepare(
        `
          INSERT INTO jobs (
            id, type, status, payload, result, error_message, attempts,
            max_attempts, scheduled_at, created_at
          ) VALUES (?, ?, 'queued', ?, '{}', '', 0, ?, ?, ?)
        `,
      );
      const reuseStmt = db.prepare(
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
              completed_at = NULL,
              created_at = ?
          WHERE id = ? AND status IN ('completed', 'failed')
        `,
      );

      let queued = 0;
      for (const candidate of candidates) {
        if (queued >= remaining) break;
        if (candidate.saved && stripHtml(candidate.content || '').length > 0) {
          continue;
        }
        const settings = normalizeCrawlSettings({
          cssSelector: candidate.css_selector,
          useProxy: candidate.use_proxy,
        });
        const origin = resolveArticleBodyOrigin({
          bodyOrigin: candidate.body_origin,
          summary: candidate.summary,
          content: candidate.content,
        });
        const reextractSelectorCandidate = Boolean(
          settings.cssSelector && origin === 'crawled',
        );
        if (
          !reextractSelectorCandidate &&
          !shouldCrawlArticleBody(origin, settings.cssSelector)
        ) {
          continue;
        }
        const payload: ArticleCrawlJobPayload = {
          articleId: candidate.id,
          feedId: candidate.feed_id,
          cssSelector: settings.cssSelector,
          useProxy: settings.useProxy,
          ...(reextractSelectorCandidate ||
          Boolean(settings.cssSelector && origin === 'full')
            ? { force: true }
            : {}),
        };
        const scheduledAt =
          now + getArticleCrawlBatchDelayMs(activeCount + queued);
        const settledRows = db
          .prepare(
            `
              SELECT id, payload, result FROM jobs
              WHERE type = ?
                AND status IN ('completed', 'failed')
                AND CASE WHEN json_valid(payload) = 1
                         THEN json_extract(payload, '$.articleId') END = ?
              ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
            `,
          )
          .all(ARTICLE_CRAWL_JOB_TYPE, candidate.id) as Array<{
          id: string;
          payload: string | null;
          result: string | null;
        }>;
        if (settledRows.length > 0) {
          const [existingSettled, ...extraSettled] = settledRows;
          if (extraSettled.length > 0) {
            const dupIds = JSON.stringify(extraSettled.map((row) => row.id));
            db.prepare(
              `DELETE FROM jobs WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('completed', 'failed')`,
            ).run(dupIds);
          }
          const sameProxy =
            Boolean(parseJsonObject(existingSettled.payload).useProxy) ===
            settings.useProxy;
          const retryFloor = sameProxy
            ? (parseRetryAt(parseJsonObject(existingSettled.result).retryAt) ??
              0)
            : 0;
          const effectiveScheduledAt = Math.max(scheduledAt, retryFloor);
          const nextResult =
            retryFloor > now ? JSON.stringify({ retryAt: retryFloor }) : '{}';
          reuseStmt.run(
            JSON.stringify(payload),
            nextResult,
            DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
            effectiveScheduledAt,
            now,
            existingSettled.id,
          );
        } else {
          insertStmt.run(
            crypto.randomUUID(),
            ARTICLE_CRAWL_JOB_TYPE,
            JSON.stringify(payload),
            DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
            scheduledAt,
            now,
          );
        }
        queued += 1;
      }
      return queued;
    })
    .immediate();
}

export function retryFailedArticleCrawls(
  options: {
    feedId?: string;
    limit?: number;
    now?: number;
    includePermanent?: boolean;
  } = {},
): number {
  const db = getDb();
  const now = options.now ?? Date.now();
  const limit = Math.max(
    1,
    Math.floor(options.limit ?? MAX_MANUAL_CRAWL_RETRY_BATCH),
  );
  const targetFeedId = options.feedId?.trim() || null;

  return db
    .transaction(() => {
      const failedRows = db
        .prepare(
          `
            SELECT j.id, j.payload, j.result,
                   a.id AS article_id, a.feed_id, a.saved, a.summary, a.content,
                   a.body_origin, a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
                   f.enabled AS feed_enabled, f.fetch_full_text AS feed_fetch_full_text,
                   f.css_selector AS feed_css_selector, f.use_proxy AS feed_use_proxy
            FROM jobs j
            JOIN articles a
              ON a.id = CASE WHEN json_valid(j.payload) = 1
                             THEN json_extract(j.payload, '$.articleId') END
            JOIN feeds f ON f.id = a.feed_id
            WHERE j.type = ?
              AND j.status = 'failed'
              AND f.enabled = 1
              AND f.fetch_full_text = 1
              AND a.cleared_at IS NULL
              AND (COALESCE(a.hidden, 0) = 0 OR COALESCE(a.saved, 0) = 1)
              AND COALESCE(a.rejected, 0) = 0
              AND COALESCE(a.thumbs_down, 0) = 0
              AND (? IS NULL OR a.feed_id = ?)
              AND j.rowid = (
                SELECT j2.rowid FROM jobs j2
                WHERE j2.type = j.type
                  AND CASE WHEN json_valid(j2.payload) = 1
                           THEN json_extract(j2.payload, '$.articleId') END = a.id
                ORDER BY COALESCE(j2.completed_at, j2.created_at) DESC, j2.rowid DESC
                LIMIT 1
              )
            ORDER BY COALESCE(j.completed_at, j.created_at) DESC, j.rowid DESC
          `,
        )
        .all(ARTICLE_CRAWL_JOB_TYPE, targetFeedId, targetFeedId) as Array<{
        id: string;
        payload: string | null;
        result: string | null;
        article_id: string;
        feed_id: string;
        saved: number | null;
        summary: string | null;
        content: string | null;
        body_origin: string | null;
        hidden: number | null;
        rejected: number | null;
        thumbs_down: number | null;
        cleared_at: number | null;
        feed_enabled: number | null;
        feed_fetch_full_text: number | null;
        feed_css_selector: string | null;
        feed_use_proxy: number | null;
      }>;

      const seenArticleIds = new Set<string>();
      let retried = 0;

      for (const row of failedRows) {
        if (retried >= limit) break;
        if (seenArticleIds.has(row.article_id)) continue;
        seenArticleIds.add(row.article_id);

        const origin = resolveArticleBodyOrigin({
          bodyOrigin: row.body_origin,
          summary: row.summary,
          content: row.content,
        });
        if (
          row.saved &&
          stripHtml(row.content || '').length > 0 &&
          (origin === 'full' || origin === 'crawled')
        ) {
          continue;
        }
        const parsedResult = parseJsonObject(row.result);
        if (parsedResult.ssrfBlocked === true) {
          continue;
        }
        if (
          !options.includePermanent &&
          (parsedResult.permanent === true || parsedResult.retryable === false)
        ) {
          continue;
        }

        const active = readActiveJob(
          ARTICLE_CRAWL_JOB_TYPE,
          'articleId',
          row.article_id,
        );
        if (active) continue;

        const settings = normalizeCrawlSettings({
          cssSelector: row.feed_css_selector,
          useProxy: row.feed_use_proxy,
        });
        const existingPayload = parseJsonObject(row.payload);
        const nextPayload: ArticleCrawlJobPayload = {
          articleId: row.article_id,
          feedId: row.feed_id,
          cssSelector: settings.cssSelector,
          useProxy: settings.useProxy,
          ...(existingPayload.force === true ||
          Boolean(settings.cssSelector && origin === 'full')
            ? { force: true }
            : {}),
          ...(row.saved ? { interactive: true } : {}),
        };
        const retryFloor = parseRetryAt(parsedResult.retryAt) ?? 0;
        const scheduledAt = Math.max(
          now + getArticleCrawlBatchDelayMs(retried),
          retryFloor,
        );
        const nextResult =
          retryFloor > now ? JSON.stringify({ retryAt: retryFloor }) : '{}';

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
                completed_at = NULL,
                created_at = ?
            WHERE id = ? AND status = 'failed'
          `,
        ).run(
          JSON.stringify(nextPayload),
          nextResult,
          DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
          scheduledAt,
          now,
          row.id,
        );
        db.prepare(
          `
            DELETE FROM jobs
            WHERE type = ?
              AND status IN ('completed', 'failed')
              AND id != ?
              AND CASE WHEN json_valid(payload) = 1
                       THEN json_extract(payload, '$.articleId') END = ?
          `,
        ).run(ARTICLE_CRAWL_JOB_TYPE, row.id, row.article_id);
        retried += 1;
      }

      return retried;
    })
    .immediate();
}

export function retryFailedArticleCrawlsForFeed(
  feedId: string,
  options: { limit?: number; now?: number } = {},
): number {
  return retryFailedArticleCrawls({
    feedId,
    limit: options.limit,
    now: options.now,
    includePermanent: true,
  });
}

export function enqueueFeedCrawlBackfill(
  feedId: string,
  options: { limit?: number; now?: number } = {},
): number {
  const db = getDb();
  const limit = Math.max(
    1,
    Math.min(
      DEFAULT_FEED_CRAWL_BACKFILL_LIMIT,
      Math.floor(options.limit ?? DEFAULT_FEED_CRAWL_BACKFILL_LIMIT),
    ),
  );
  const candidateIds = db
    .prepare(
      `
        SELECT id
        FROM articles
        WHERE feed_id = ?
          AND COALESCE(read, 0) = 0
          AND COALESCE(saved, 0) = 0
          AND COALESCE(hidden, 0) = 0
          AND COALESCE(rejected, 0) = 0
          AND COALESCE(thumbs_down, 0) = 0
          AND cleared_at IS NULL
        ORDER BY COALESCE(published_at, fetched_at) DESC, fetched_at DESC, id DESC
        LIMIT ?
      `,
    )
    .pluck()
    .all(feedId, limit) as string[];

  let queued = 0;
  for (const articleId of candidateIds) {
    const job = enqueueArticleCrawl(articleId, {
      feedId,
      forceOverwrite: true,
      now: options.now,
    });
    if (job) queued += 1;
  }
  return queued;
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
  scheduleForIndex?: (index: number) => number,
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
      const payload = chunk[i];
      const scheduledAt = scheduleForIndex ? scheduleForIndex(offset + i) : now;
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
    db?: Database.Database;
    queuedIds?: Set<string>;
  } = {},
): number {
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (!uniqueIds.length) return 0;

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const runBatch = (): number => {
    const eligibleMetaById = new Map<
      string,
      {
        feedId: string;
        origin: ReturnType<typeof resolveArticleBodyOrigin>;
        settings: CrawlExtractionSettings;
      }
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
          `SELECT a.id, a.feed_id, a.body_origin, a.summary, a.content,
                  COALESCE(a.saved, 0) AS saved,
                  f.css_selector, COALESCE(f.use_proxy, 0) AS use_proxy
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
        body_origin: string | null;
        summary: string | null;
        content: string | null;
        saved: number;
        css_selector: string | null;
        use_proxy: number;
      }>;
      for (const row of rows) {
        if (row.saved === 1 && stripHtml(row.content || '').length > 0) {
          continue;
        }
        const settings = normalizeCrawlSettings({
          cssSelector: row.css_selector,
          useProxy: row.use_proxy,
        });
        const origin = resolveArticleBodyOrigin({
          bodyOrigin: row.body_origin,
          summary: row.summary,
          content: row.content,
        });
        if (!shouldCrawlArticleBody(origin, settings.cssSelector)) {
          continue;
        }
        eligibleMetaById.set(row.id, {
          feedId: row.feed_id,
          origin,
          settings,
        });
      }
    }

    const eligibleIds = uniqueIds.filter((id) => eligibleMetaById.has(id));
    if (!eligibleIds.length) return 0;

    const existingCrawlRows = db
      .prepare(
        `SELECT CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.articleId') END AS article_id,
                status, payload, result, completed_at, created_at
         FROM jobs
         WHERE type = ?
           AND status IN ('queued', 'processing', 'completed', 'failed')
           AND CASE WHEN json_valid(payload) = 1
                    THEN json_extract(payload, '$.articleId') END IN (
                 SELECT value FROM json_each(?)
               )
         ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC`,
      )
      .all(ARTICLE_CRAWL_JOB_TYPE, JSON.stringify(eligibleIds)) as Array<{
      article_id: string;
      status: string;
      payload: string | null;
      result: string | null;
      completed_at: number | null;
      created_at: number;
    }>;

    const blockedIds = new Set<string>();
    const seenLatestSettled = new Set<string>();
    for (const row of existingCrawlRows) {
      const meta = eligibleMetaById.get(row.article_id);
      if (!meta || blockedIds.has(row.article_id)) continue;
      if (row.status === 'processing' || row.status === 'queued') {
        if (
          row.status === 'processing' ||
          doesCrawlPayloadMatchSettings(row.payload, meta.settings)
        ) {
          blockedIds.add(row.article_id);
        }
        continue;
      }
      if (seenLatestSettled.has(row.article_id)) continue;
      seenLatestSettled.add(row.article_id);
      if (!doesCrawlPayloadMatchSettings(row.payload, meta.settings)) {
        continue;
      }
      if (row.status === 'completed') {
        blockedIds.add(row.article_id);
        continue;
      }
      const parsedResult = parseJsonObject(row.result);
      if (
        parsedResult.retryable === true &&
        parsedResult.permanent !== true &&
        parsedResult.ssrfBlocked !== true
      ) {
        const cooldownUntil = getArticleCrawlJobCooldownUntil(
          parsedResult,
          row.completed_at ?? row.created_at,
        );
        if (cooldownUntil === null || now < cooldownUntil) {
          blockedIds.add(row.article_id);
        }
      } else {
        blockedIds.add(row.article_id);
      }
    }

    const payloads: ArticleCrawlJobPayload[] = [];
    for (const articleId of eligibleIds) {
      if (blockedIds.has(articleId)) continue;
      const meta = eligibleMetaById.get(articleId)!;
      payloads.push({
        articleId,
        feedId: options.feedId ?? meta.feedId,
        cssSelector: meta.settings.cssSelector,
        useProxy: meta.settings.useProxy,
        ...(meta.settings.cssSelector && meta.origin === 'full'
          ? { force: true }
          : {}),
      });
      options.queuedIds?.add(articleId);
    }

    return insertQueuedJobsBatch(
      db,
      ARTICLE_CRAWL_JOB_TYPE,
      payloads,
      DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
      now,
      (idx) => now + getArticleCrawlBatchDelayMs(idx),
    );
  };

  return db.inTransaction ? runBatch() : db.transaction(runBatch).immediate();
}

export function settleArticleCrawlJob(
  articleId: string,
  disposition: 'completed' | 'failed',
  options: {
    feedId?: string;
    result?: Record<string, unknown>;
    errorMessage?: string;
    recordIfMissing?: boolean;
    now?: number;
  } = {},
): void {
  const db = getDb();
  const now = options.now ?? Date.now();
  const serializedResult = JSON.stringify(options.result ?? {});
  const errorMessage =
    disposition === 'failed'
      ? options.errorMessage || 'Failed to extract full text from publisher'
      : '';
  const upgraded = options.result?.upgraded === true;

  const feedMeta = db
    .prepare(
      `
        SELECT a.feed_id, f.css_selector, f.use_proxy
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.id = ?
      `,
    )
    .get(articleId) as
    | {
        feed_id: string;
        css_selector: string | null;
        use_proxy: number | null;
      }
    | undefined;
  const settings = normalizeCrawlSettings({
    cssSelector: feedMeta?.css_selector,
    useProxy: feedMeta?.use_proxy,
  });
  const effectiveFeedId = options.feedId || feedMeta?.feed_id;
  const payloadObj: ArticleCrawlJobPayload = {
    articleId,
    ...(effectiveFeedId ? { feedId: effectiveFeedId } : {}),
    cssSelector: settings.cssSelector,
    useProxy: settings.useProxy,
  };
  const serializedPayload = JSON.stringify(payloadObj);

  let settledQueuedJob = false;
  db.transaction(() => {
    const queued = readActiveJobByStatus(
      ARTICLE_CRAWL_JOB_TYPE,
      'articleId',
      articleId,
      'queued',
    );
    if (queued) {
      const mergedQueuedPayload = JSON.stringify({
        ...queued.payload,
        articleId,
        ...(effectiveFeedId ? { feedId: effectiveFeedId } : {}),
        cssSelector: settings.cssSelector,
        useProxy: settings.useProxy,
      } satisfies ArticleCrawlJobPayload);
      db.prepare(
        `
          UPDATE jobs
          SET status = ?, payload = ?, result = ?, error_message = ?,
              completed_at = ?, started_at = NULL, scheduled_at = NULL
          WHERE id = ? AND status = 'queued'
        `,
      ).run(
        disposition,
        mergedQueuedPayload,
        serializedResult,
        errorMessage,
        now,
        queued.id,
      );
      db.prepare(
        `
          DELETE FROM jobs
          WHERE type = ?
            AND status IN ('completed', 'failed')
            AND id != ?
            AND CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.articleId') END = ?
        `,
      ).run(ARTICLE_CRAWL_JOB_TYPE, queued.id, articleId);
      settledQueuedJob = true;
      return;
    }

    if (!options.recordIfMissing) return;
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

    const settledRows = db
      .prepare(
        `
          SELECT id, status, payload, result FROM jobs
          WHERE type = ?
            AND status IN ('completed', 'failed')
            AND CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.articleId') END = ?
          ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
        `,
      )
      .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as Array<{
      id: string;
      status: string;
      payload: string | null;
      result: string | null;
    }>;

    if (settledRows.length > 0) {
      const [latestSettled, ...extraSettled] = settledRows;
      if (extraSettled.length > 0) {
        const dupIds = JSON.stringify(extraSettled.map((row) => row.id));
        db.prepare(
          `DELETE FROM jobs WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('completed', 'failed')`,
        ).run(dupIds);
      }
      if (
        latestSettled.status === disposition &&
        doesCrawlPayloadMatchSettings(latestSettled.payload, settings) &&
        !upgraded
      ) {
        db.prepare(
          `
            UPDATE jobs
            SET payload = ?, result = ?, error_message = ?, completed_at = ?
            WHERE id = ? AND status != 'processing'
          `,
        ).run(
          serializedPayload,
          serializedResult,
          errorMessage,
          now,
          latestSettled.id,
        );
        return;
      }
      db.prepare(
        `
          UPDATE jobs
          SET status = ?, payload = ?, result = ?, error_message = ?,
              attempts = MAX(attempts, 1), completed_at = ?, started_at = NULL, scheduled_at = NULL
          WHERE id = ? AND status != 'processing'
        `,
      ).run(
        disposition,
        serializedPayload,
        serializedResult,
        errorMessage,
        now,
        latestSettled.id,
      );
      return;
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
      serializedPayload,
      serializedResult,
      errorMessage,
      DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
      now,
      now,
    );
  }).immediate();

  if ((settledQueuedJob || disposition === 'failed') && !upgraded) {
    queueFallbackScoringAfterTerminalCrawl(articleId, { now });
  }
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
         AND NOT (${sqlArticleCrawlUnsettled('a', 'f')})`,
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
    const feedIdByArticleId = new Map<string, string>();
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
          `SELECT a.id, a.feed_id, a.saved, a.hidden, a.rejected, a.thumbs_down,
                  a.cleared_at, f.enabled AS feed_enabled
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.id IN (${chunk.map(() => '?').join(', ')})`,
        )
        .all(...chunk) as Array<{
        id: string;
        feed_id: string;
        saved: number | null;
        hidden: number | null;
        rejected: number | null;
        thumbs_down: number | null;
        cleared_at: number | null;
        feed_enabled: number | null;
      }>;
      for (const row of rows) {
        feedIdByArticleId.set(row.id, row.feed_id);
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
      const resolvedFeedId = options.feedId ?? feedIdByArticleId.get(articleId);
      payloads.push({
        articleId,
        ...(resolvedFeedId ? { feedId: resolvedFeedId } : {}),
      });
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
    const feedIdByArticleId = new Map<string, string>();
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
          `SELECT a.id, a.feed_id FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.id IN (${chunk.map(() => '?').join(', ')})
             AND f.enabled = 1
             AND a.cleared_at IS NULL
             AND COALESCE(a.hidden, 0) = 0
             AND COALESCE(a.rejected, 0) = 0
             AND COALESCE(a.thumbs_down, 0) = 0`,
        )
        .all(...chunk) as Array<{ id: string; feed_id: string }>;
      for (const row of rows) {
        feedIdByArticleId.set(row.id, row.feed_id);
      }
    }

    const eligibleIds = uniqueIds.filter((id) => feedIdByArticleId.has(id));
    if (!eligibleIds.length) return 0;

    const activeJobIds = readActiveArticleJobIds(
      db,
      JEV_PROCESS_JOB_TYPE,
      eligibleIds,
    );
    const crawlActiveIds = readActiveArticleJobIds(
      db,
      ARTICLE_CRAWL_JOB_TYPE,
      eligibleIds,
    );
    let ungatedRemaining = getRemainingUngatedJevQueueCapacity(db);
    const crawlGatedRemainingByFeed = new Map<string, number>();

    const payloads: JevProcessJobPayload[] = [];
    for (const articleId of eligibleIds) {
      if (activeJobIds.has(articleId)) continue;
      const resolvedFeedId =
        options.feedId ?? feedIdByArticleId.get(articleId) ?? '';
      if (crawlActiveIds.has(articleId)) {
        let feedRemaining = crawlGatedRemainingByFeed.get(resolvedFeedId);
        if (feedRemaining === undefined) {
          feedRemaining = Math.max(
            0,
            DEFAULT_JEV_QUEUE_CAPACITY -
              countCrawlGatedActiveJevJobsForFeed(resolvedFeedId, db),
          );
        }
        if (feedRemaining <= 0) {
          crawlGatedRemainingByFeed.set(resolvedFeedId, 0);
          continue;
        }
        crawlGatedRemainingByFeed.set(resolvedFeedId, feedRemaining - 1);
      } else {
        if (ungatedRemaining <= 0) continue;
        ungatedRemaining -= 1;
      }
      payloads.push({
        articleId,
        ...(resolvedFeedId ? { feedId: resolvedFeedId } : {}),
      });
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
  const article = readArticleVisibility(db, articleId);
  if (!article?.isVisible) return null;
  const resolvedFeedId = options.feedId ?? article.feedId;

  const now = options.now ?? Date.now();
  if (!options.feedback) {
    const enqueueTx = db.transaction(() => {
      const existing = readActiveJob(
        JEV_PROCESS_JOB_TYPE,
        'articleId',
        articleId,
      );
      if (existing) return existing;
      if (
        getRemainingJevQueueCapacityForArticle(
          db,
          articleId,
          resolvedFeedId,
        ) === 0
      ) {
        return null;
      }
      return insertQueuedJobRecord(db, {
        type: JEV_PROCESS_JOB_TYPE,
        payload: { articleId, feedId: resolvedFeedId },
        maxAttempts: DEFAULT_JEV_PROCESS_MAX_ATTEMPTS,
        now,
      });
    });
    return enqueueTx.immediate();
  }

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

    if (
      getRemainingJevQueueCapacityForArticle(db, articleId, resolvedFeedId) ===
      0
    ) {
      return null;
    }

    return insertQueuedJobRecord(db, {
      type: JEV_PROCESS_JOB_TYPE,
      payload: {
        articleId,
        feedId: resolvedFeedId,
        feedback: true,
      } satisfies JevProcessJobPayload,
      maxAttempts: DEFAULT_JEV_PROCESS_MAX_ATTEMPTS,
      now,
    });
  });

  return enqueueTx.immediate();
}

function sqlArticleNeedsEligibleCrawl(
  articleAlias = 'a',
  feedAlias = 'f',
): string {
  return `(
    COALESCE(${feedAlias}.fetch_full_text, 0) = 1
    AND COALESCE(${articleAlias}.read, 0) = 0
    AND NOT (
      COALESCE(${articleAlias}.saved, 0) = 1
      AND length(strip_html(COALESCE(${articleAlias}.content, ''))) > 0
    )
    AND COALESCE(${articleAlias}.hidden, 0) = 0
    AND TRIM(COALESCE(NULLIF(TRIM(${articleAlias}.external_url), ''), ${articleAlias}.url, '')) != ''
    AND (
      CASE
        WHEN ${articleAlias}.body_origin IN ('empty', 'summary', 'feed_summary', 'feed_excerpt') THEN 1
        WHEN ${articleAlias}.body_origin IN ('full', 'feed', 'feed_full')
          THEN CASE WHEN TRIM(COALESCE(${feedAlias}.css_selector, '')) != '' THEN 1 ELSE 0 END
        WHEN ${articleAlias}.body_origin IN ('crawled', 'extracted')
          THEN CASE
            WHEN TRIM(COALESCE(${feedAlias}.css_selector, '')) != ''
             AND EXISTS (
               SELECT 1 FROM jobs prev_crawl
               WHERE prev_crawl.type = 'article_crawl'
                 AND prev_crawl.status = 'completed'
                 AND CASE WHEN json_valid(prev_crawl.payload) = 1
                          THEN json_extract(prev_crawl.payload, '$.articleId') END = +${articleAlias}.id
                 AND TRIM(COALESCE(
                       CASE WHEN json_valid(prev_crawl.payload) = 1
                            THEN json_extract(prev_crawl.payload, '$.cssSelector') END,
                       ''
                     )) != TRIM(COALESCE(${feedAlias}.css_selector, ''))
             )
            THEN 1 ELSE 0
          END
        ELSE CASE
          WHEN length(strip_html(COALESCE(${articleAlias}.content, ''))) <= length(strip_html(COALESCE(${articleAlias}.summary, '')))
            OR (
              length(strip_html(COALESCE(${articleAlias}.summary, ''))) = 0
              AND length(strip_html(COALESCE(${articleAlias}.content, ''))) < 400
            )
            OR TRIM(COALESCE(${feedAlias}.css_selector, '')) != ''
          THEN 1 ELSE 0
        END
      END = 1
    )
    AND NOT EXISTS (
      SELECT 1 FROM jobs latest_crawl
      WHERE latest_crawl.rowid = (
        SELECT j2.rowid FROM jobs j2
        WHERE j2.type = 'article_crawl'
          AND j2.status IN ('completed', 'failed')
          AND CASE WHEN json_valid(j2.payload) = 1
                   THEN json_extract(j2.payload, '$.articleId') END = +${articleAlias}.id
        ORDER BY COALESCE(j2.completed_at, j2.created_at) DESC, j2.rowid DESC
        LIMIT 1
      )
        AND (
          latest_crawl.status = 'failed'
          OR COALESCE(
            CASE WHEN json_valid(latest_crawl.result) = 1
                 THEN json_extract(latest_crawl.result, '$.status') END,
            ''
          ) != 'skipped'
        )
        AND TRIM(COALESCE(
              CASE WHEN json_valid(latest_crawl.payload) = 1
                   THEN json_extract(latest_crawl.payload, '$.cssSelector') END,
              ''
            )) = TRIM(COALESCE(${feedAlias}.css_selector, ''))
        AND CASE
              WHEN json_valid(latest_crawl.payload) = 1
               AND json_extract(latest_crawl.payload, '$.useProxy') IN (1, true)
              THEN 1 ELSE 0
            END = CASE WHEN COALESCE(${feedAlias}.use_proxy, 0) != 0 THEN 1 ELSE 0 END
    )
  )`;
}

export function sqlArticleCrawlUnsettled(
  articleAlias = 'a',
  feedAlias = 'f',
): string {
  return `(
    EXISTS (
      SELECT 1 FROM jobs crawl_active
      WHERE crawl_active.type = 'article_crawl'
        AND crawl_active.status IN ('queued', 'processing')
        AND CASE WHEN json_valid(crawl_active.payload) = 1
                 THEN json_extract(crawl_active.payload, '$.articleId') END = +${articleAlias}.id
    )
    OR ${sqlArticleNeedsEligibleCrawl(articleAlias, feedAlias)}
  )`;
}

function sqlArticlePendingAiEnrichment(articleAlias = 'a'): string {
  return `(
    (COALESCE(${articleAlias}.read, 0) = 0 OR COALESCE(${articleAlias}.saved, 0) = 1)
    AND NOT EXISTS (
      SELECT 1 FROM article_ai_metadata am_done
      WHERE am_done.article_id = ${articleAlias}.id
        AND (
          am_done.analysis_status IN ('failed', 'skipped')
          OR (
            am_done.analysis_status = 'ready'
            AND am_done.processed_at IS NOT NULL
          )
        )
    )
    AND (
      length(strip_html(COALESCE(${articleAlias}.summary, ''))) > 0
      OR length(strip_html(COALESCE(${articleAlias}.content, ''))) > 0
    )
    AND (
      EXISTS (
        SELECT 1 FROM article_ai_metadata am_pending
        WHERE am_pending.article_id = ${articleAlias}.id
          AND (
            am_pending.analysis_status = 'pending'
            OR (
              am_pending.analysis_status = 'ready'
              AND am_pending.processed_at IS NULL
            )
          )
      )
      OR NOT EXISTS (
        SELECT 1 FROM jobs ai_done
        WHERE ai_done.type = 'ai_process'
          AND CASE WHEN json_valid(ai_done.payload) = 1
                   THEN json_extract(ai_done.payload, '$.articleId') END = +${articleAlias}.id
          AND (
            ai_done.status = 'failed'
            OR (
              ai_done.status = 'completed'
              AND COALESCE(
                CASE WHEN json_valid(ai_done.result) = 1
                     THEN json_extract(ai_done.result, '$.skipped') END,
                0
              ) != 1
            )
          )
      )
    )
  )`;
}

export function sqlArticleAiUnsettled(articleAlias = 'a'): string {
  return `(
    EXISTS (
      SELECT 1 FROM jobs ai_active
      WHERE ai_active.type = 'ai_process'
        AND ai_active.status IN ('queued', 'processing')
        AND CASE WHEN json_valid(ai_active.payload) = 1
                 THEN json_extract(ai_active.payload, '$.articleId') END = +${articleAlias}.id
    )
    OR ${sqlArticlePendingAiEnrichment(articleAlias)}
  )`;
}

export function sqlArticleAiWaveHeld(articleAlias = 'a'): string {
  return `(
    EXISTS (
      SELECT 1 FROM jobs ai_active
      WHERE ai_active.type = 'ai_process'
        AND ai_active.status IN ('queued', 'processing')
        AND CASE WHEN json_valid(ai_active.payload) = 1
                 THEN json_extract(ai_active.payload, '$.articleId') END = +${articleAlias}.id
    )
    OR (
      EXISTS (
        SELECT 1 FROM jobs ai_wave
        WHERE ai_wave.type = 'ai_process'
          AND ai_wave.status IN ('queued', 'processing')
      )
      AND ${sqlArticlePendingAiEnrichment(articleAlias)}
    )
  )`;
}

function sqlHasPermanentTruncationFailure(
  articleAlias = 'a',
  metaAlias = 'am',
): string {
  return `(
    (
      ${metaAlias}.analysis_status = 'failed'
      AND (
        lower(COALESCE(${metaAlias}.analysis_error, '')) LIKE '%truncat%'
        OR lower(COALESCE(${metaAlias}.analysis_error, '')) LIKE '%output limit%'
        OR lower(COALESCE(${metaAlias}.analysis_error, '')) LIKE '%token limit%'
      )
    )
    OR EXISTS (
      SELECT 1 FROM jobs ai_trunc
      WHERE ai_trunc.type = 'ai_process'
        AND ai_trunc.status = 'failed'
        AND CASE WHEN json_valid(ai_trunc.payload) = 1
                 THEN json_extract(ai_trunc.payload, '$.articleId') END = +${articleAlias}.id
        AND (
          COALESCE(
            CASE WHEN json_valid(ai_trunc.result) = 1
                 THEN json_extract(ai_trunc.result, '$.truncation') END,
            0
          ) = 1
          OR lower(COALESCE(ai_trunc.error_message, '')) LIKE '%truncat%'
          OR lower(COALESCE(ai_trunc.error_message, '')) LIKE '%output limit%'
          OR lower(COALESCE(ai_trunc.error_message, '')) LIKE '%token limit%'
        )
    )
  )`;
}

/**
 * Returns true when a visible article in an enabled feed has settled all
 * eligible full-text extraction and AI enrichment work (completed, skipped,
 * failed, or ineligible) and is therefore ready for SystemOne ranking.
 */
export function isArticleReadyForRanking(articleId: string): boolean {
  const db = getDb();
  const aiEnabled = isAiProcessingConfigured() ? 1 : 0;
  const row = db
    .prepare(
      `SELECT 1
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ?
         AND f.enabled = 1
         AND a.cleared_at IS NULL
         AND COALESCE(a.hidden, 0) = 0
         AND COALESCE(a.rejected, 0) = 0
         AND COALESCE(a.thumbs_down, 0) = 0
         AND NOT ${sqlArticleCrawlUnsettled('a', 'f')}
         AND (? = 0 OR NOT ${sqlArticleAiUnsettled('a')})`,
    )
    .get(articleId, aiEnabled);
  return Boolean(row);
}

export function canEnqueueRankingRefreshJevJob(
  articleId: string,
  feedId?: string,
  db = getDb(),
): boolean {
  if (!isRankingProviderConfigured()) return false;
  const existingQueued = readActiveJobByStatus(
    JEV_PROCESS_JOB_TYPE,
    'articleId',
    articleId,
    'queued',
  );
  if (existingQueued) return true;
  const resolvedFeedId =
    feedId ||
    (
      db.prepare('SELECT feed_id FROM articles WHERE id = ?').get(articleId) as
        { feed_id: string } | undefined
    )?.feed_id ||
    '';
  return (
    getRemainingJevQueueCapacityForArticle(db, articleId, resolvedFeedId) > 0
  );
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
  if (getRemainingUngatedJevQueueCapacity(db) === 0) return 0;

  const now = options.now ?? Date.now();
  const aiProcessingEnabled = isAiProcessingConfigured();
  const enqueueTx = db.transaction(() => {
    const remainingCapacity = getRemainingUngatedJevQueueCapacity(db);
    const batchSize = Math.min(limit, remainingCapacity);
    if (batchSize === 0) return 0;

    const feedbackRevision = getRankingFeedbackRevision(db);
    const latestFeedbackAt = getLatestRankingFeedbackTimestamp(db);

    const candidates = db
      .prepare(
        `SELECT id, feed_id, backfill_recovery
         FROM (
           SELECT a.id, a.feed_id, a.fetched_at,
                  CASE WHEN EXISTS (
                    SELECT 1 FROM jobs j
                    WHERE j.type = 'jev_process'
                      AND CASE WHEN json_valid(j.payload) = 1
                               THEN json_extract(j.payload, '$.articleId') END = +a.id
                      AND j.status = 'failed'
                      AND COALESCE(j.completed_at, j.created_at) <= ?
                  ) THEN 1 ELSE 0 END AS backfill_recovery,
                  (
                    SELECT COUNT(*) FROM jobs active_jev
                    WHERE active_jev.type = 'jev_process'
                      AND active_jev.status IN ('queued', 'processing')
                      AND CASE WHEN json_valid(active_jev.payload) = 1
                               THEN json_extract(active_jev.payload, '$.feedId') END = a.feed_id
                      AND NOT EXISTS (
                        SELECT 1 FROM jobs crawl
                        WHERE crawl.type = 'article_crawl'
                          AND crawl.status IN ('queued', 'processing')
                          AND CASE WHEN json_valid(crawl.payload) = 1
                                   THEN json_extract(crawl.payload, '$.articleId') END =
                              CASE WHEN json_valid(active_jev.payload) = 1
                                   THEN json_extract(active_jev.payload, '$.articleId') END
                      )
                  ) + ROW_NUMBER() OVER (
                    PARTITION BY a.feed_id
                    ORDER BY a.fetched_at DESC, a.id DESC
                  ) AS feed_rank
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
             AND NOT ${sqlArticleCrawlUnsettled('a', 'f')}
             AND (? = 0 OR NOT ${sqlArticleAiWaveHeld('a')})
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
         ) ranked
         ORDER BY ranked.feed_rank ASC, ranked.fetched_at DESC, ranked.id DESC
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
  options: {
    now?: number;
    limit?: number;
    includeFailed?: boolean;
    onlyWhenIdle?: boolean;
    respectFailureCooldown?: boolean;
  } = {},
): number {
  if (!isAiProcessingConfigured()) return 0;

  const requestedLimit = Math.floor(
    options.limit ?? DEFAULT_AI_BACKFILL_BATCH_SIZE,
  );
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(0, Math.min(100, requestedLimit))
    : 0;
  if (limit === 0) return 0;

  const includeFailed = options.includeFailed !== false;
  const onlyWhenIdle = options.onlyWhenIdle === true;
  const respectFailureCooldown = options.respectFailureCooldown ?? onlyWhenIdle;
  const db = getDb();
  const now = options.now ?? Date.now();
  if (onlyWhenIdle) {
    if (
      countActiveJobsByType(db, AI_PROCESS_JOB_TYPE) > 0 ||
      getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now) > now
    ) {
      return 0;
    }
  } else if (
    getRemainingQueueCapacity(
      db,
      AI_PROCESS_JOB_TYPE,
      DEFAULT_AI_QUEUE_CAPACITY,
      limit,
    ) === 0
  ) {
    return 0;
  }
  const cooldownCutoff = now - FAILED_AI_BACKFILL_COOLDOWN_MS;

  return db
    .transaction(() => {
      if (
        onlyWhenIdle &&
        getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now) > now
      ) {
        return 0;
      }

      const activeCount = countActiveJobsByType(db, AI_PROCESS_JOB_TYPE);
      if (onlyWhenIdle && activeCount > 0) return 0;

      const batchSize = getRemainingQueueCapacity(
        db,
        AI_PROCESS_JOB_TYPE,
        DEFAULT_AI_QUEUE_CAPACITY,
        limit,
      );
      if (batchSize === 0) return 0;

      markTrackedReadyRowsWithChangedPromptsStale(db, now);

      const candidates = db
        .prepare(
          `SELECT id, feed_id, summary, content, analysis_status, ai_backfill_recovery
           FROM (
             SELECT a.id, a.feed_id, a.summary, a.content, a.fetched_at,
                    am.analysis_status,
                    CASE WHEN (
                      am.analysis_status = 'failed'
                      OR EXISTS (
                        SELECT 1 FROM jobs j_prev_fail
                        WHERE j_prev_fail.type = ?
                          AND j_prev_fail.status = 'failed'
                          AND CASE WHEN json_valid(j_prev_fail.payload) = 1
                                   THEN json_extract(j_prev_fail.payload, '$.articleId') END = +a.id
                      )
                    ) THEN 1 ELSE 0 END AS ai_backfill_recovery,
                    ROW_NUMBER() OVER (
                      PARTITION BY a.feed_id
                      ORDER BY a.fetched_at DESC, a.id DESC
                    ) AS feed_rank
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
                         OR (am.analysis_status = 'ready' AND am.processed_at IS NULL)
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
                 (? = 1 AND (
                   am.article_id IS NULL
                   OR am.analysis_status IN ('pending', 'failed', 'skipped')
                   OR (am.analysis_status = 'ready' AND am.processed_at IS NULL)
                 ))
                 OR (? = 0 AND (
                   am.analysis_status = 'pending'
                   OR (am.analysis_status = 'ready' AND am.processed_at IS NULL)
                   OR (
                     am.article_id IS NULL
                     AND NOT EXISTS (
                       SELECT 1 FROM jobs ai_prior_fail
                       WHERE ai_prior_fail.type = ?
                         AND ai_prior_fail.status = 'failed'
                         AND CASE WHEN json_valid(ai_prior_fail.payload) = 1
                                  THEN json_extract(ai_prior_fail.payload, '$.articleId') END = +a.id
                     )
                   )
                 ))
               )
               AND NOT EXISTS (
                 SELECT 1 FROM jobs ai
                 WHERE ai.type = ?
                   AND ai.status IN ('queued', 'processing')
                   AND CASE WHEN json_valid(ai.payload) = 1
                            THEN json_extract(ai.payload, '$.articleId') END = +a.id
               )
               AND (
                 am.article_id IS NOT NULL
                 OR NOT EXISTS (
                   SELECT 1 FROM jobs ai_done
                   WHERE ai_done.type = ?
                     AND ai_done.status = 'completed'
                     AND CASE WHEN json_valid(ai_done.payload) = 1
                              THEN json_extract(ai_done.payload, '$.articleId') END = +a.id
                     AND COALESCE(
                       CASE WHEN json_valid(ai_done.result) = 1
                            THEN json_extract(ai_done.result, '$.skipped') END,
                       0
                     ) != 1
                 )
               )
               AND NOT ${sqlArticleCrawlUnsettled('a', 'f')}
               AND NOT ${sqlHasPermanentTruncationFailure('a', 'am')}
               AND (
                 ? = 0
                 OR (
                   NOT (
                     am.analysis_status = 'failed'
                     AND COALESCE(am.processed_at, am.created_at, 0) > ?
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM jobs ai_fail
                     WHERE ai_fail.type = ?
                       AND ai_fail.status = 'failed'
                       AND CASE WHEN json_valid(ai_fail.payload) = 1
                                THEN json_extract(ai_fail.payload, '$.articleId') END = +a.id
                       AND (
                         COALESCE(ai_fail.completed_at, ai_fail.created_at) > ?
                         OR CASE WHEN json_valid(ai_fail.payload) = 1
                                 THEN json_extract(ai_fail.payload, '$.aiBackfillRecovery') END = 1
                       )
                   )
                 )
               )
           ) ranked
           ORDER BY ranked.feed_rank ASC, ranked.fetched_at DESC, ranked.id DESC
           LIMIT ?`,
        )
        .all(
          AI_PROCESS_JOB_TYPE,
          includeFailed ? 1 : 0,
          includeFailed ? 1 : 0,
          AI_PROCESS_JOB_TYPE,
          AI_PROCESS_JOB_TYPE,
          AI_PROCESS_JOB_TYPE,
          respectFailureCooldown ? 1 : 0,
          cooldownCutoff,
          AI_PROCESS_JOB_TYPE,
          cooldownCutoff,
          batchSize * 4,
        ) as Array<{
        id: string;
        feed_id: string;
        summary: string | null;
        content: string | null;
        analysis_status: string | null;
        ai_backfill_recovery: number;
      }>;

      let queued = 0;
      const insertQueuedJob = prepareQueuedJobInsert(db);
      const resetMetadata = db.prepare(
        `UPDATE article_ai_metadata
         SET analysis_status = 'pending', analysis_error = '', processed_at = NULL
         WHERE article_id = ? AND analysis_status IN ('failed', 'skipped')`,
      );
      const clearFailedJobs = db.prepare(
        `DELETE FROM jobs
         WHERE type = ? AND status = 'failed'
           AND CASE WHEN json_valid(payload) = 1
                    THEN json_extract(payload, '$.articleId') END = ?`,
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
        clearFailedJobs.run(AI_PROCESS_JOB_TYPE, article.id);
        insertQueuedJob({
          type: AI_PROCESS_JOB_TYPE,
          payload: {
            articleId: article.id,
            feedId: article.feed_id,
            ...(interactive ? { interactive: true } : {}),
            ...(onlyWhenIdle && article.ai_backfill_recovery
              ? { aiBackfillRecovery: true }
              : {}),
          } satisfies AiProcessJobPayload,
          maxAttempts: DEFAULT_AI_PROCESS_MAX_ATTEMPTS,
          now,
        });
        if (
          article.analysis_status === 'failed' ||
          article.analysis_status === 'skipped'
        ) {
          resetMetadata.run(article.id);
        }
        queued += 1;
        if (queued >= batchSize) break;
      }
      return queued;
    })
    .immediate();
}

export function refillAiBackfillWave(options: { now?: number } = {}): number {
  return enqueueAiBackfill({
    now: options.now,
    limit: DEFAULT_AI_BACKFILL_BATCH_SIZE,
    includeFailed: true,
    onlyWhenIdle: true,
    respectFailureCooldown: true,
  });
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

function buildFeedJobPayloadClause(payloadColumn = 'payload'): string {
  return `json_valid(${payloadColumn}) = 1
    AND (
      json_extract(${payloadColumn}, '$.feedId') IN (SELECT value FROM json_each(?))
      OR json_extract(${payloadColumn}, '$.articleId') IN (
        SELECT id FROM articles
        WHERE feed_id IN (SELECT value FROM json_each(?))
      )
    )`;
}

function deleteFeedMatchingJobs(
  db: DbConnection,
  feedIds: string[],
  options: {
    status?: JobStatus;
    types?: readonly [string, ...string[]];
    serializedFeedIds?: string;
  } = {},
): number {
  if (feedIds.length === 0) return 0;
  const conditions: string[] = [];
  const params: string[] = [];
  if (options.status) {
    conditions.push('status = ?');
    params.push(options.status);
  }
  if (options.types) {
    conditions.push(
      options.types.length === 1
        ? 'type = ?'
        : `type IN (${options.types.map(() => '?').join(', ')})`,
    );
    params.push(...options.types);
  }
  conditions.push(buildFeedJobPayloadClause());
  const serializedFeedIds =
    options.serializedFeedIds ?? JSON.stringify(feedIds);
  params.push(serializedFeedIds, serializedFeedIds);

  return db
    .prepare(`DELETE FROM jobs WHERE ${conditions.join(' AND ')}`)
    .run(...params).changes;
}

export function deleteJobsForFeeds(feedIds: string[], db = getDb()): number {
  return deleteFeedMatchingJobs(db, feedIds);
}

export function cancelQueuedCrawlWorkForFeeds(
  feedIds: string[],
  db = getDb(),
): number {
  if (feedIds.length === 0) return 0;
  const serializedFeedIds = JSON.stringify(feedIds);
  const affectedRows = db
    .prepare(
      `
        SELECT DISTINCT CASE WHEN json_valid(payload) = 1
                             THEN json_extract(payload, '$.articleId') END AS article_id
        FROM jobs
        WHERE status = 'queued'
          AND type = ?
          AND ${buildFeedJobPayloadClause()}
      `,
    )
    .all(
      ARTICLE_CRAWL_JOB_TYPE,
      serializedFeedIds,
      serializedFeedIds,
    ) as Array<{ article_id: string | null }>;
  const deleted = deleteFeedMatchingJobs(db, feedIds, {
    status: 'queued',
    types: [ARTICLE_CRAWL_JOB_TYPE],
    serializedFeedIds,
  });
  if (db === getDb() && affectedRows.length > 0) {
    const hasDisabledFullTextCheck = db.prepare(
      `SELECT 1 FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ?
         AND f.enabled = 1
         AND COALESCE(f.fetch_full_text, 0) = 0`,
    );
    for (const row of affectedRows) {
      if (row.article_id && hasDisabledFullTextCheck.get(row.article_id)) {
        queueFallbackScoringAfterTerminalCrawl(row.article_id);
      }
    }
  }
  return deleted;
}

export function cancelQueuedArticleWorkForFeeds(
  feedIds: string[],
  db = getDb(),
): number {
  if (feedIds.length === 0) return 0;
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
              AND ${buildFeedJobPayloadClause('j.payload')}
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
  const deletedJobs = deleteFeedMatchingJobs(db, feedIds, {
    status: 'queued',
    types: [ARTICLE_CRAWL_JOB_TYPE, AI_PROCESS_JOB_TYPE, JEV_PROCESS_JOB_TYPE],
    serializedFeedIds,
  });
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
  return deletedJobs + refreshResult.changes;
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
                AND (
                  f.enabled = 0
                  OR (
                    COALESCE(f.poll_suspended_reason, '') != ''
                    AND COALESCE(CASE
                      WHEN json_valid(jobs.payload) = 1
                      THEN json_extract(jobs.payload, '$.force')
                    END, 0) != 1
                  )
                )
              )
            )
            AND (
              type != ?
              OR NOT EXISTS (
                SELECT 1 FROM jobs active_feed
                WHERE active_feed.type = ?
                  AND active_feed.status IN ('queued', 'processing')
                  AND active_feed.status = 'processing'
                  AND CASE WHEN json_valid(active_feed.payload) = 1
                           THEN json_extract(active_feed.payload, '$.feedId') END =
                      CASE WHEN json_valid(jobs.payload) = 1
                           THEN json_extract(jobs.payload, '$.feedId') END
              )
            )
            AND (
              type != ?
              OR (
                NOT EXISTS (
                  SELECT 1 FROM jobs active_crawl
                  WHERE active_crawl.type = ?
                    AND active_crawl.status IN ('queued', 'processing')
                    AND active_crawl.status = 'processing'
                    AND CASE WHEN json_valid(active_crawl.payload) = 1
                             THEN json_extract(active_crawl.payload, '$.feedId') END =
                        COALESCE(
                          CASE WHEN json_valid(jobs.payload) = 1
                               THEN json_extract(jobs.payload, '$.feedId') END,
                          (SELECT a_j.feed_id FROM articles a_j
                           WHERE a_j.id = CASE WHEN json_valid(jobs.payload) = 1
                                               THEN json_extract(jobs.payload, '$.articleId') END)
                        )
                )
                AND NOT EXISTS (
                  SELECT 1 FROM jobs active_crawl_legacy
                  WHERE active_crawl_legacy.type = ?
                    AND active_crawl_legacy.status IN ('queued', 'processing')
                    AND active_crawl_legacy.status = 'processing'
                    AND CASE WHEN json_valid(active_crawl_legacy.payload) = 1
                             THEN json_extract(active_crawl_legacy.payload, '$.feedId') END IS NULL
                    AND (SELECT a_c.feed_id FROM articles a_c
                         WHERE a_c.id = CASE WHEN json_valid(active_crawl_legacy.payload) = 1
                                             THEN json_extract(active_crawl_legacy.payload, '$.articleId') END) =
                        COALESCE(
                          CASE WHEN json_valid(jobs.payload) = 1
                               THEN json_extract(jobs.payload, '$.feedId') END,
                          (SELECT a_j.feed_id FROM articles a_j
                           WHERE a_j.id = CASE WHEN json_valid(jobs.payload) = 1
                                               THEN json_extract(jobs.payload, '$.articleId') END)
                        )
                )
              )
            )
            AND (
              type NOT IN (?, ?)
              OR (
                NOT EXISTS (
                  SELECT 1 FROM jobs crawl
                  WHERE crawl.type = ?
                    AND crawl.status IN ('queued', 'processing')
                    AND CASE WHEN json_valid(crawl.payload) = 1
                             THEN json_extract(crawl.payload, '$.articleId') END =
                        CASE WHEN json_valid(jobs.payload) = 1
                             THEN json_extract(jobs.payload, '$.articleId') END
                )
                AND NOT EXISTS (
                  SELECT 1 FROM articles a
                  JOIN feeds f ON f.id = a.feed_id
                  WHERE a.id = CASE WHEN json_valid(jobs.payload) = 1
                                    THEN json_extract(jobs.payload, '$.articleId') END
                    AND f.enabled = 1
                    AND a.cleared_at IS NULL
                    AND COALESCE(a.hidden, 0) = 0
                    AND COALESCE(a.rejected, 0) = 0
                    AND COALESCE(a.thumbs_down, 0) = 0
                    AND ${sqlArticleNeedsEligibleCrawl('a', 'f')}
                )
              )
            )
            AND (
              type != ?
              OR ? = 0
              OR NOT EXISTS (
                SELECT 1 FROM articles a
                JOIN feeds f ON f.id = a.feed_id
                WHERE a.id = CASE
                  WHEN json_valid(jobs.payload) = 1
                  THEN json_extract(jobs.payload, '$.articleId')
                END
                AND f.enabled = 1
              )
              OR (
                NOT EXISTS (
                  SELECT 1 FROM jobs active_ai
                  WHERE active_ai.type = ?
                    AND active_ai.status IN ('queued', 'processing')
                    AND CASE WHEN json_valid(active_ai.payload) = 1
                             THEN json_extract(active_ai.payload, '$.articleId') END =
                        CASE WHEN json_valid(jobs.payload) = 1
                             THEN json_extract(jobs.payload, '$.articleId') END
                )
                AND NOT EXISTS (
                  SELECT 1 FROM articles a
                  JOIN feeds f ON f.id = a.feed_id
                  WHERE a.id = CASE
                    WHEN json_valid(jobs.payload) = 1
                    THEN json_extract(jobs.payload, '$.articleId')
                  END
                  AND f.enabled = 1
                  AND a.cleared_at IS NULL
                  AND COALESCE(a.hidden, 0) = 0
                  AND COALESCE(a.rejected, 0) = 0
                  AND COALESCE(a.thumbs_down, 0) = 0
                  AND ${sqlArticleAiWaveHeld('a')}
                )
              )
            )
            AND (
              type != ?
              OR NOT EXISTS (
                SELECT 1 FROM jobs ai
                WHERE ai.type = ?
                  AND (
                    ai.status = 'processing'
                    OR (? = 1 AND ai.status = 'queued' AND ai.attempts < ai.max_attempts)
                  )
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
            SELECT COUNT(*) FROM jobs j
            WHERE j.type = ?
              AND j.status IN ('queued', 'processing')
              AND NOT EXISTS (
                SELECT 1 FROM jobs crawl
                WHERE crawl.type = ?
                  AND crawl.status IN ('queued', 'processing')
                  AND CASE WHEN json_valid(crawl.payload) = 1
                           THEN json_extract(crawl.payload, '$.articleId') END =
                      CASE WHEN json_valid(j.payload) = 1
                           THEN json_extract(j.payload, '$.articleId') END
              )
          ) < ?)
            AND NOT EXISTS (
              SELECT 1 FROM jobs crawl
              WHERE crawl.type = ?
                AND crawl.status IN ('queued', 'processing')
                AND CASE WHEN json_valid(crawl.payload) = 1
                         THEN json_extract(crawl.payload, '$.articleId') END = +ranking_refresh_queue.article_id
            )
            AND (
              ? = 0
              OR ranking_refresh_queue.heuristic_revision IS NULL
              OR NOT EXISTS (
                SELECT 1 FROM articles a
                JOIN feeds f ON f.id = a.feed_id
                WHERE a.id = ranking_refresh_queue.article_id
                  AND f.enabled = 1
                  AND a.cleared_at IS NULL
                  AND COALESCE(a.hidden, 0) = 0
                  AND COALESCE(a.rejected, 0) = 0
                  AND COALESCE(a.thumbs_down, 0) = 0
                  AND (
                    ${sqlArticleCrawlUnsettled('a', 'f')}
                    OR (? = 1 AND ${sqlArticleAiWaveHeld('a')})
                  )
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM jobs ai
              WHERE ai.type = ?
                AND (
                  ai.status = 'processing'
                  OR (? = 1 AND ai.status = 'queued' AND ai.attempts < ai.max_attempts)
                )
                AND CASE WHEN json_valid(ai.payload) = 1
                         THEN json_extract(ai.payload, '$.articleId') END = ranking_refresh_queue.article_id
            )
          UNION ALL
          SELECT MIN(
            COALESCE(started_at, created_at) + CASE type
              WHEN 'article_crawl' THEN ?
              WHEN 'ai_process' THEN ?
              WHEN 'jev_process' THEN ?
              WHEN 'webhook_deliver' THEN ?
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
      FEED_FETCH_JOB_TYPE,
      FEED_FETCH_JOB_TYPE,
      ARTICLE_CRAWL_JOB_TYPE,
      ARTICLE_CRAWL_JOB_TYPE,
      ARTICLE_CRAWL_JOB_TYPE,
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
      ARTICLE_CRAWL_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
      aiConfigured ? 1 : 0,
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
      AI_PROCESS_JOB_TYPE,
      aiConfigured ? 1 : 0,
      rankingProviderConfigured ? 1 : 0,
      jevCooldown,
      now,
      rankingProviderConfigured ? 1 : 0,
      JEV_PROCESS_JOB_TYPE,
      ARTICLE_CRAWL_JOB_TYPE,
      DEFAULT_JEV_QUEUE_CAPACITY,
      ARTICLE_CRAWL_JOB_TYPE,
      rankingProviderConfigured ? 1 : 0,
      aiConfigured ? 1 : 0,
      AI_PROCESS_JOB_TYPE,
      aiConfigured ? 1 : 0,
      ARTICLE_CRAWL_LEASE_MS,
      AI_PROCESS_LEASE_MS,
      JEV_PROCESS_LEASE_MS,
      WEBHOOK_DELIVER_LEASE_MS,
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
          AND COALESCE(f.poll_suspended_reason, '') = ''
          AND f.last_fetch_at IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM jobs j
            WHERE j.type = ?
              AND j.status IN ('queued', 'processing')
              AND CASE WHEN json_valid(j.payload) = 1
                       THEN json_extract(j.payload, '$.feedId') END = f.id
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

function getFeedTurnOrder(
  db: DbConnection,
  laneKey: string,
  jobType: string,
  feedId: string,
): { seq: number; lastTs: number } {
  if (!feedId) return { seq: 0, lastTs: 0 };
  const laneMap = laneFeedTurn.get(laneKey);
  const entry = laneMap?.get(feedId);
  if (entry) {
    const stillExists = db
      .prepare('SELECT 1 FROM jobs WHERE id = ?')
      .get(entry.jobId);
    if (stillExists) {
      return { seq: entry.seq, lastTs: 0 };
    }
    laneMap?.delete(feedId);
  }
  const prior = db
    .prepare(
      `SELECT MAX(COALESCE(completed_at, started_at, created_at)) AS last_ts
       FROM jobs
       WHERE type = ?
         AND CASE WHEN json_valid(payload) = 1
                  THEN json_extract(payload, '$.feedId') END = ?
         AND status != 'queued'`,
    )
    .get(jobType, feedId) as { last_ts: number | null } | undefined;
  return {
    seq: 0,
    lastTs: prior?.last_ts == null ? 0 : Number(prior.last_ts),
  };
}

function recordFeedTurn(laneKey: string, feedId: string, jobId: string): void {
  if (!feedId) return;
  let laneMap = laneFeedTurn.get(laneKey);
  if (!laneMap) {
    laneMap = new Map();
    laneFeedTurn.set(laneKey, laneMap);
  }
  claimTurnCounter += 1;
  laneMap.set(feedId, { seq: claimTurnCounter, jobId });
}

function resolveJobRecordFeedId(job: JobRecord, db = getDb()): string {
  const payload = job.payload as Record<string, unknown>;
  const fromPayload =
    typeof payload.feedId === 'string' && payload.feedId ? payload.feedId : '';
  if (fromPayload) return fromPayload;
  const articleId =
    typeof payload.articleId === 'string' && payload.articleId
      ? payload.articleId
      : '';
  if (!articleId) return '';
  const article = db
    .prepare('SELECT feed_id FROM articles WHERE id = ?')
    .get(articleId) as { feed_id: string } | undefined;
  return article?.feed_id || '';
}

function hasActiveProcessingCrawlForFeed(
  feedId: string,
  db = getDb(),
): boolean {
  if (!feedId) return false;
  const byPayloadFeed = db
    .prepare(
      `SELECT 1 FROM jobs active_crawl
       WHERE active_crawl.type = ?
         AND active_crawl.status IN ('queued', 'processing')
         AND active_crawl.status = 'processing'
         AND CASE WHEN json_valid(active_crawl.payload) = 1
                  THEN json_extract(active_crawl.payload, '$.feedId') END = ?
       LIMIT 1`,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, feedId);
  if (byPayloadFeed) return true;

  const byArticleFeed = db
    .prepare(
      `SELECT 1 FROM jobs active_crawl
       WHERE active_crawl.type = ?
         AND active_crawl.status IN ('queued', 'processing')
         AND active_crawl.status = 'processing'
         AND CASE WHEN json_valid(active_crawl.payload) = 1
                  THEN json_extract(active_crawl.payload, '$.feedId') END IS NULL
         AND EXISTS (
           SELECT 1 FROM articles a
           WHERE a.id = CASE WHEN json_valid(active_crawl.payload) = 1
                             THEN json_extract(active_crawl.payload, '$.articleId') END
             AND a.feed_id = ?
         )
       LIMIT 1`,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, feedId);
  return Boolean(byArticleFeed);
}

export function claimNextJob(
  now: number,
  options: {
    allowJev?: boolean;
    allowFeed?: boolean;
    allowCrawl?: boolean;
    allowAi?: boolean;
    allowWebhook?: boolean;
    allowScoring?: boolean;
    jobId?: string;
    crawlBatch?: CrawlBatchClaimState;
  } = {},
): JobRecord | null {
  const db = getDb();
  const allowJev =
    options.allowScoring === false ? false : options.allowJev !== false;
  const allowAi =
    options.allowScoring === false ? false : options.allowAi !== false;
  const allowFeed = options.allowFeed !== false;
  const allowCrawl = options.allowCrawl !== false;
  const allowWebhook = options.allowWebhook !== false;
  const aiConfigured = isAiProcessingConfigured();
  const jevReady =
    allowJev && getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, now) <= now;
  const aiReady =
    allowAi &&
    getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now) <= now &&
    aiConfigured;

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

    let chosenRow: RawJobRow | undefined;
    let chosenLaneKey = '';
    let chosenFeedId = '';

    if (allowFeed || (allowWebhook && !options.jobId)) {
      chosenRow = db
        .prepare(
          `
            SELECT * FROM jobs
            WHERE status IN ('queued', 'processing')
              AND +status = 'queued'
              AND (scheduled_at IS NULL OR scheduled_at <= ?)
              AND attempts < max_attempts
              AND (
                (
                  ? = 1
                  AND type = ?
                  AND (? IS NULL OR id = ?)
                  AND NOT EXISTS (
                    SELECT 1 FROM jobs active_feed
                    WHERE active_feed.type = ?
                      AND active_feed.status IN ('queued', 'processing')
                      AND active_feed.status = 'processing'
                      AND CASE WHEN json_valid(active_feed.payload) = 1
                               THEN json_extract(active_feed.payload, '$.feedId') END =
                          CASE WHEN json_valid(jobs.payload) = 1
                               THEN json_extract(jobs.payload, '$.feedId') END
                  )
                )
                OR (? = 1 AND ? IS NULL AND type = ?)
              )
            ORDER BY CASE WHEN attempts = 0 THEN 0 ELSE 1 END ASC,
                     COALESCE(scheduled_at, created_at) ASC,
                     created_at ASC,
                     rowid ASC
            LIMIT 1
          `,
        )
        .get(
          now,
          allowFeed ? 1 : 0,
          FEED_FETCH_JOB_TYPE,
          options.jobId ?? null,
          options.jobId ?? null,
          FEED_FETCH_JOB_TYPE,
          allowWebhook ? 1 : 0,
          options.jobId ?? null,
          WEBHOOK_DELIVER_JOB_TYPE,
        ) as RawJobRow | undefined;
    }

    if (!chosenRow && !options.jobId && allowCrawl) {
      type CrawlCandidateRow = RawJobRow & {
        job_rowid: number;
        resolved_feed_id: string;
      };
      const crawlCandidates = db
        .prepare(
          `
            SELECT * FROM (
              SELECT j.rowid AS job_rowid, j.*,
                     COALESCE(
                       CASE WHEN json_valid(j.payload) = 1
                            THEN json_extract(j.payload, '$.feedId') END,
                       (SELECT a.feed_id FROM articles a
                        WHERE a.id = CASE WHEN json_valid(j.payload) = 1
                                          THEN json_extract(j.payload, '$.articleId') END),
                       ''
                     ) AS resolved_feed_id,
                     ROW_NUMBER() OVER (
                       PARTITION BY COALESCE(
                         NULLIF(
                           COALESCE(
                             CASE WHEN json_valid(j.payload) = 1
                                  THEN json_extract(j.payload, '$.feedId') END,
                             (SELECT a.feed_id FROM articles a
                              WHERE a.id = CASE WHEN json_valid(j.payload) = 1
                                                THEN json_extract(j.payload, '$.articleId') END)
                           ),
                           ''
                         ),
                         j.id
                       )
                       ORDER BY CASE WHEN j.attempts = 0 THEN 0 ELSE 1 END ASC,
                                COALESCE(j.scheduled_at, j.created_at) ASC,
                                j.created_at ASC,
                                j.rowid ASC
                     ) AS feed_queue_rank
              FROM jobs j
              WHERE j.type = ?
                AND j.status IN ('queued', 'processing')
                AND +j.status = 'queued'
                AND (j.scheduled_at IS NULL OR j.scheduled_at <= ?)
                AND j.attempts < j.max_attempts
                AND NOT EXISTS (
                  SELECT 1 FROM jobs active_crawl_run
                  WHERE active_crawl_run.type = ?
                    AND active_crawl_run.status = 'processing'
                    AND CASE WHEN json_valid(active_crawl_run.payload) = 1
                             THEN json_extract(active_crawl_run.payload, '$.articleId') END =
                        CASE WHEN json_valid(j.payload) = 1
                             THEN json_extract(j.payload, '$.articleId') END
                )
            ) candidate
            WHERE candidate.feed_queue_rank = 1
          `,
        )
        .all(
          ARTICLE_CRAWL_JOB_TYPE,
          now,
          ARTICLE_CRAWL_JOB_TYPE,
        ) as CrawlCandidateRow[];

      if (crawlCandidates.length > 0) {
        const dueFeedIds = new Set<string>();
        for (const candidate of crawlCandidates) {
          if (candidate.resolved_feed_id) {
            dueFeedIds.add(candidate.resolved_feed_id);
          }
        }

        const crawlBatch = options.crawlBatch;
        const batchFeedIds = crawlBatch
          ? new Set<string>([
              ...crawlBatch.processedByFeed.keys(),
              ...dueFeedIds,
            ])
          : null;
        const perFeedCap =
          crawlBatch && batchFeedIds && batchFeedIds.size > 0
            ? Math.max(1, Math.ceil(crawlBatch.crawlBudget / batchFeedIds.size))
            : Number.POSITIVE_INFINITY;

        const eligibleCrawls: Array<{
          row: CrawlCandidateRow;
          freshRank: number;
          turn: { seq: number; lastTs: number };
          dueAt: number;
        }> = [];

        for (const candidate of crawlCandidates) {
          const feedId = candidate.resolved_feed_id;
          if (feedId && hasActiveProcessingCrawlForFeed(feedId, db)) {
            continue;
          }
          if (crawlBatch && feedId) {
            const hasOtherWaitingFeeds =
              dueFeedIds.size > (dueFeedIds.has(feedId) ? 1 : 0);
            if (
              hasOtherWaitingFeeds &&
              (crawlBatch.processedByFeed.get(feedId) ?? 0) >= perFeedCap
            ) {
              continue;
            }
          }
          eligibleCrawls.push({
            row: candidate,
            freshRank: Number(candidate.attempts || 0) === 0 ? 0 : 1,
            turn: getFeedTurnOrder(
              db,
              ARTICLE_CRAWL_JOB_TYPE,
              ARTICLE_CRAWL_JOB_TYPE,
              feedId,
            ),
            dueAt: Number(candidate.scheduled_at ?? candidate.created_at),
          });
        }

        eligibleCrawls.sort((a, b) => {
          if (a.freshRank !== b.freshRank) return a.freshRank - b.freshRank;
          if (a.turn.seq !== b.turn.seq) return a.turn.seq - b.turn.seq;
          if (a.turn.lastTs !== b.turn.lastTs) {
            return a.turn.lastTs - b.turn.lastTs;
          }
          if (a.dueAt !== b.dueAt) return a.dueAt - b.dueAt;
          const createdDiff =
            Number(a.row.created_at) - Number(b.row.created_at);
          if (createdDiff !== 0) return createdDiff;
          return Number(a.row.job_rowid) - Number(b.row.job_rowid);
        });

        if (eligibleCrawls.length > 0) {
          chosenRow = eligibleCrawls[0].row;
          chosenLaneKey = ARTICLE_CRAWL_JOB_TYPE;
          chosenFeedId = eligibleCrawls[0].row.resolved_feed_id;
        }
      }
    }

    if (!chosenRow && !options.jobId && (aiReady || jevReady)) {
      type ScoringCandidateRow = RawJobRow & {
        job_rowid: number;
        resolved_feed_id: string;
        tier: number;
      };
      const scoringCandidates = db
        .prepare(
          `
            SELECT * FROM (
              SELECT j.rowid AS job_rowid, j.*,
                     COALESCE(
                       CASE WHEN json_valid(j.payload) = 1
                            THEN json_extract(j.payload, '$.feedId') END,
                       (SELECT a.feed_id FROM articles a
                        WHERE a.id = CASE WHEN json_valid(j.payload) = 1
                                          THEN json_extract(j.payload, '$.articleId') END),
                       ''
                     ) AS resolved_feed_id,
                     CASE
                       WHEN j.type = ? AND json_valid(j.payload) = 1
                         AND json_extract(j.payload, '$.feedback') = 1 THEN 2
                       WHEN j.type = ? THEN 3
                       ELSE 2
                     END AS tier,
                     ROW_NUMBER() OVER (
                       PARTITION BY j.type,
                         CASE
                           WHEN j.type = ? AND json_valid(j.payload) = 1
                             AND json_extract(j.payload, '$.feedback') = 1 THEN 1
                           ELSE 0
                         END,
                         COALESCE(
                           NULLIF(
                             COALESCE(
                               CASE WHEN json_valid(j.payload) = 1
                                    THEN json_extract(j.payload, '$.feedId') END,
                               (SELECT a.feed_id FROM articles a
                                WHERE a.id = CASE WHEN json_valid(j.payload) = 1
                                                  THEN json_extract(j.payload, '$.articleId') END)
                             ),
                             ''
                           ),
                           j.id
                         )
                       ORDER BY COALESCE(j.scheduled_at, j.created_at) ASC,
                                j.created_at ASC,
                                j.rowid ASC
                     ) AS feed_queue_rank
              FROM jobs j
              WHERE j.status IN ('queued', 'processing')
                AND +j.status = 'queued'
                AND (j.scheduled_at IS NULL OR j.scheduled_at <= ?)
                AND j.attempts < j.max_attempts
                AND j.type NOT IN (?, ?)
                AND (? = 1 OR j.type != ?)
                AND (? = 1 OR j.type != ?)
                AND (
                  j.type NOT IN (?, ?)
                  OR (
                    NOT EXISTS (
                      SELECT 1 FROM jobs active_crawl
                      WHERE active_crawl.type = ?
                        AND active_crawl.status IN ('queued', 'processing')
                        AND CASE WHEN json_valid(active_crawl.payload) = 1
                                 THEN json_extract(active_crawl.payload, '$.articleId') END =
                            CASE WHEN json_valid(j.payload) = 1
                                 THEN json_extract(j.payload, '$.articleId') END
                    )
                    AND NOT EXISTS (
                      SELECT 1 FROM articles a
                      JOIN feeds f ON f.id = a.feed_id
                      WHERE a.id = CASE WHEN json_valid(j.payload) = 1
                                        THEN json_extract(j.payload, '$.articleId') END
                        AND f.enabled = 1
                        AND a.cleared_at IS NULL
                        AND COALESCE(a.hidden, 0) = 0
                        AND COALESCE(a.rejected, 0) = 0
                        AND COALESCE(a.thumbs_down, 0) = 0
                        AND ${sqlArticleNeedsEligibleCrawl('a', 'f')}
                    )
                  )
                )
                AND (
                  j.type != ?
                  OR (
                    NOT EXISTS (
                      SELECT 1 FROM jobs active_ai_proc
                      WHERE active_ai_proc.type = ?
                        AND active_ai_proc.status = 'processing'
                        AND CASE WHEN json_valid(active_ai_proc.payload) = 1
                                 THEN json_extract(active_ai_proc.payload, '$.articleId') END =
                            CASE WHEN json_valid(j.payload) = 1
                                 THEN json_extract(j.payload, '$.articleId') END
                    )
                    AND (
                      ? = 0
                      OR NOT EXISTS (
                        SELECT 1 FROM articles a
                        JOIN feeds f ON f.id = a.feed_id
                        WHERE a.id = CASE WHEN json_valid(j.payload) = 1
                                          THEN json_extract(j.payload, '$.articleId') END
                          AND f.enabled = 1
                      )
                      OR (
                        NOT EXISTS (
                          SELECT 1 FROM jobs active_ai
                          WHERE active_ai.type = ?
                            AND active_ai.status IN ('queued', 'processing')
                            AND CASE WHEN json_valid(active_ai.payload) = 1
                                     THEN json_extract(active_ai.payload, '$.articleId') END =
                                CASE WHEN json_valid(j.payload) = 1
                                     THEN json_extract(j.payload, '$.articleId') END
                        )
                        AND NOT EXISTS (
                          SELECT 1 FROM articles a
                          JOIN feeds f ON f.id = a.feed_id
                          WHERE a.id = CASE WHEN json_valid(j.payload) = 1
                                            THEN json_extract(j.payload, '$.articleId') END
                            AND f.enabled = 1
                            AND a.cleared_at IS NULL
                            AND COALESCE(a.hidden, 0) = 0
                            AND COALESCE(a.rejected, 0) = 0
                            AND COALESCE(a.thumbs_down, 0) = 0
                            AND ${sqlArticleAiWaveHeld('a')}
                        )
                      )
                    )
                  )
                )
                AND (j.type != ? OR NOT EXISTS (
                  SELECT 1 FROM ranking_refresh_queue q
                  WHERE q.article_id = CASE WHEN json_valid(j.payload) = 1
                    THEN json_extract(j.payload, '$.articleId') END
                    AND q.not_before > ?
                ))
            ) candidate
            WHERE candidate.feed_queue_rank = 1
          `,
        )
        .all(
          JEV_PROCESS_JOB_TYPE,
          JEV_PROCESS_JOB_TYPE,
          JEV_PROCESS_JOB_TYPE,
          now,
          FEED_FETCH_JOB_TYPE,
          ARTICLE_CRAWL_JOB_TYPE,
          jevReady ? 1 : 0,
          JEV_PROCESS_JOB_TYPE,
          aiReady ? 1 : 0,
          AI_PROCESS_JOB_TYPE,
          AI_PROCESS_JOB_TYPE,
          JEV_PROCESS_JOB_TYPE,
          ARTICLE_CRAWL_JOB_TYPE,
          JEV_PROCESS_JOB_TYPE,
          AI_PROCESS_JOB_TYPE,
          aiConfigured ? 1 : 0,
          AI_PROCESS_JOB_TYPE,
          JEV_PROCESS_JOB_TYPE,
          now,
        ) as ScoringCandidateRow[];

      if (scoringCandidates.length > 0) {
        const rankedScoring = scoringCandidates.map((candidate) => {
          const laneKey =
            candidate.type === JEV_PROCESS_JOB_TYPE && candidate.tier === 2
              ? 'jev_process_feedback'
              : candidate.type;
          return {
            row: candidate,
            laneKey,
            tier: Number(candidate.tier),
            turn: getFeedTurnOrder(
              db,
              laneKey,
              candidate.type,
              candidate.resolved_feed_id,
            ),
            dueAt: Number(candidate.scheduled_at ?? candidate.created_at),
          };
        });

        rankedScoring.sort((a, b) => {
          if (a.tier !== b.tier) return a.tier - b.tier;
          if (a.turn.seq !== b.turn.seq) return a.turn.seq - b.turn.seq;
          if (a.turn.lastTs !== b.turn.lastTs) {
            return a.turn.lastTs - b.turn.lastTs;
          }
          if (a.dueAt !== b.dueAt) return a.dueAt - b.dueAt;
          const createdDiff =
            Number(a.row.created_at) - Number(b.row.created_at);
          if (createdDiff !== 0) return createdDiff;
          return Number(a.row.job_rowid) - Number(b.row.job_rowid);
        });

        chosenRow = rankedScoring[0].row;
        chosenLaneKey = rankedScoring[0].laneKey;
        chosenFeedId = rankedScoring[0].row.resolved_feed_id;
      }
    }

    if (!chosenRow) return null;

    const result = db
      .prepare(
        `
          UPDATE jobs
          SET status = 'processing', attempts = attempts + 1,
              started_at = ?, error_message = ''
          WHERE id = ? AND status = 'queued' AND attempts < max_attempts
        `,
      )
      .run(now, chosenRow.id);
    if (result.changes !== 1) return null;
    if (chosenLaneKey && chosenFeedId) {
      recordFeedTurn(chosenLaneKey, chosenFeedId, chosenRow.id);
    }
    const claimed = readJob(chosenRow.id);
    return claimed ? attachJobLeaseToken(claimed) : null;
  });

  return claimTx.immediate();
}

function claimJobById(jobId: string, now: number): JobRecord | null {
  const db = getDb();
  return db
    .transaction(() => {
      const result = db
        .prepare(
          `
            UPDATE jobs
            SET status = 'processing', attempts = attempts + 1,
                started_at = ?, error_message = ''
            WHERE id = ?
              AND status = 'queued'
              AND (scheduled_at IS NULL OR scheduled_at <= ?)
              AND attempts < max_attempts
          `,
        )
        .run(now, jobId, now);
      if (result.changes !== 1) return null;
      const claimed = readJob(jobId);
      return claimed ? attachJobLeaseToken(claimed) : null;
    })
    .immediate();
}

function completeJob(
  job: JobRecord,
  result: Record<string, unknown>,
  now = Date.now(),
): boolean {
  const db = getDb();
  if (!isActiveJobAttempt(job, db)) {
    return false;
  }
  const completedAt = Math.max(now, job.startedAt ?? 0);
  const completed = markJobCompleted(
    db,
    job.id,
    'processing',
    result,
    completedAt,
    {
      guardAttempt: {
        attempts: job.attempts,
        startedAt: job.startedAt,
      },
    },
  );
  if (!completed) {
    return false;
  }
  releaseJobLeaseToken(job);
  return true;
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
    meta: { httpStatus?: number; ssrfBlocked?: boolean } = {},
  ) {
    super(message);
    this.permanent = permanent;
    this.retryAt = retryAt;
    this.httpStatus = meta.httpStatus;
    this.ssrfBlocked = meta.ssrfBlocked;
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

function requeueStaleAiJob(job: JobRecord, now: number, db = getDb()): boolean {
  if (!isActiveJobAttempt(job, db)) {
    return false;
  }
  return db.transaction(() => {
    const updated = db
      .prepare(
        `
          UPDATE jobs
          SET status = 'queued',
              attempts = 0,
              scheduled_at = ?,
              started_at = NULL,
              error_message = '',
              result = '{}'
          WHERE id = ?
            AND status = 'processing'
            AND attempts = ?
            AND (? IS NULL OR started_at IS ?)
        `,
      )
      .run(
        now,
        job.id,
        job.attempts,
        job.startedAt ?? null,
        job.startedAt ?? null,
      );
    if (updated.changes !== 1) {
      return false;
    }
    releaseJobLeaseToken(job);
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
    return true;
  })();
}

function failOrRetryJob(
  job: JobRecord,
  error: unknown,
  now = Date.now(),
  startedAiRevision: number | null = null,
): 'retried' | 'failed' | 'superseded' {
  const db = getDb();
  if (!isActiveJobAttempt(job, db)) {
    return 'superseded';
  }
  const failedAt = Math.max(now, job.startedAt ?? 0);
  if (
    job.type === AI_PROCESS_JOB_TYPE &&
    startedAiRevision !== null &&
    getAiConfigRevision(db) !== startedAiRevision
  ) {
    return requeueStaleAiJob(job, failedAt, db) ? 'retried' : 'superseded';
  }
  const rawMessage =
    error instanceof Error
      ? error.message
      : String(error || 'Unknown job error');
  const message = redactSecrets(rawMessage);
  const capRetryAt = isAiCooldownJobType(job.type);
  const maxRetryAt = failedAt + MAX_RETRY_DELAY_MS;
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
        Math.max(failedAt + 60_000, providerRejection.retryAt ?? 0),
        maxRetryAt,
      ),
      failedAt,
    );
  }
  const networkError = chain.find(
    (item): item is SafeFetchError => item instanceof SafeFetchError,
  );
  const permanentFlag = chain.some(
    (item) =>
      item instanceof Error &&
      (item as { permanent?: unknown }).permanent === true,
  );
  const truncationFlag = chain.some(
    (item) =>
      item instanceof AiTruncationError ||
      (item instanceof Error && item.name === 'AiTruncationError'),
  );
  const permanentCause =
    permanentFlag ||
    Boolean(providerRejection?.permanent) ||
    isPermanentSafeFetchError(networkError);
  const feedJobError = chain.find(
    (item): item is FeedJobError => item instanceof FeedJobError,
  );
  const ssrfBlocked =
    Boolean(feedJobError?.ssrfBlocked) ||
    (networkError instanceof SafeFetchError &&
      (networkError.code === 'private_network' ||
        networkError.code === 'invalid_url' ||
        networkError.code === 'unsafe_redirect'));
  const httpStatus =
    typeof feedJobError?.httpStatus === 'number'
      ? feedJobError.httpStatus
      : providerRejection?.status;
  const errorMeta =
    chain.find((item): item is Record<string, unknown> =>
      Boolean(item && typeof item === 'object'),
    ) ?? null;
  const webhookStatus =
    typeof errorMeta?.status === 'number' ? errorMeta.status : null;
  const webhookDurationMs =
    typeof errorMeta?.durationMs === 'number' ? errorMeta.durationMs : null;
  const exhausted = job.attempts >= job.maxAttempts || permanentCause;
  const retryAt = providerRejection?.retryAt;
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
    failedAt + getRetryDelayMs(job.attempts),
    effectiveRetryAt ?? 0,
  );
  const scheduledAt = capRetryAt
    ? Math.min(uncappedScheduledAt, maxRetryAt)
    : uncappedScheduledAt;
  const crawlFailureResult =
    job.type === ARTICLE_CRAWL_JOB_TYPE
      ? {
          retryable: !permanentCause && !ssrfBlocked,
          permanent: permanentCause || ssrfBlocked,
          ...(!permanentCause && !ssrfBlocked
            ? {
                cooldownUntil: Math.max(
                  failedAt + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
                  effectiveRetryAt ?? 0,
                ),
              }
            : {}),
          ...(effectiveRetryAt !== undefined
            ? { retryAt: effectiveRetryAt }
            : {}),
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
        }
      : null;
  const failedResult =
    crawlFailureResult ??
    (permanentFlag || truncationFlag
      ? {
          ...(permanentFlag ? { permanent: true } : {}),
          ...(truncationFlag ? { truncation: true } : {}),
        }
      : undefined);
  const requeueResult =
    job.type === ARTICLE_CRAWL_JOB_TYPE
      ? {
          ...job.result,
          retryable: true,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(effectiveRetryAt !== undefined
            ? { retryAt: effectiveRetryAt }
            : {}),
        }
      : { retryAt: effectiveRetryAt };

  const outcomeTx = db.transaction((): 'retried' | 'failed' | 'superseded' => {
    if (!isActiveJobAttempt(job, db)) {
      return 'superseded';
    }
    const disposition = settleProcessingJobOutcome(db, {
      id: job.id,
      type: job.type,
      attempts: job.attempts,
      expectedAttempts: job.attempts,
      expectedStartedAt: job.startedAt,
      leaseToken: job.leaseToken,
      maxAttempts: job.maxAttempts,
      payload: job.payload,
      exhausted,
      message,
      now: failedAt,
      scheduleFloor: scheduledAt,
      retryAt: effectiveRetryAt,
      requeueResult,
      ...(failedResult !== undefined ? { failedResult } : {}),
      webhookMeta: {
        hasResponseMeta: true,
        responseStatus: webhookStatus,
        durationMs: webhookDurationMs,
      },
    });
    if (disposition === 'stale') {
      return 'superseded';
    }
    return disposition === 'failed' ? 'failed' : 'retried';
  });

  const outcome = outcomeTx.immediate();
  const payloadRecord = job.payload as Record<string, unknown>;
  if (
    outcome === 'failed' &&
    job.type === ARTICLE_CRAWL_JOB_TYPE &&
    typeof payloadRecord.articleId === 'string' &&
    payloadRecord.articleId
  ) {
    broadcast('article_updated', {
      articleId: payloadRecord.articleId,
      ...(typeof payloadRecord.feedId === 'string' && payloadRecord.feedId
        ? { feedId: payloadRecord.feedId }
        : {}),
      status: 'failed',
      upgraded: false,
      error: message,
      retryable: Boolean(crawlFailureResult?.retryable),
    });
  }
  return outcome;
}

async function executeJob(
  job: JobRecord,
  now: number | (() => number) = Date.now,
): Promise<Record<string, unknown>> {
  const payload = job.payload as Record<string, unknown>;
  const getJobNow = typeof now === 'function' ? now : () => now;

  if (job.type === FEED_FETCH_JOB_TYPE) {
    const feedId = typeof payload.feedId === 'string' ? payload.feedId : '';
    if (!feedId)
      throw new FeedJobError('Feed fetch job is missing feedId', true);
    const force = payload.force === true || payload.force === 1;
    const feed = getDb()
      .prepare('SELECT enabled, poll_suspended_reason FROM feeds WHERE id = ?')
      .get(feedId) as
      { enabled: number; poll_suspended_reason: string | null } | undefined;
    if (feed && !feed.enabled) {
      return { feedId, skipped: true, reason: 'feed_disabled' };
    }
    if (feed && feed.poll_suspended_reason && !force) {
      return { feedId, skipped: true, reason: 'poll_suspended' };
    }
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const result = await ingestFeed({
      feedId,
      force,
      countFailure: job.attempts === 1,
      now: getJobNow,
    });
    if (!result.success && !result.skipped) {
      throw new FeedJobError(
        result.error || 'Feed ingestion failed',
        result.permanentFailure,
        result.retryAt,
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
    const forceOverwrite =
      payload.forceOverwrite === true || payload.forceOverwrite === 1;
    const outcome = await crawlAndSaveArticleFullText(articleId, {
      now: getJobNow,
      ...(forceOverwrite ? { forceOverwrite: true } : {}),
      ...(payload.interactive === true || payload.interactive === 1
        ? { interactive: true }
        : {}),
      ...(payload.force === true || payload.force === 1 ? { force: true } : {}),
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
        !retryable,
        outcomeRetryAt !== undefined ? Math.round(outcomeRetryAt) : undefined,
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
      settlePendingAiMetadataAsSkipped(articleId, getJobNow(), db);
      return { articleId, processed: false, skipped: true };
    }
    const { processArticle } = await import('#lib/server/ai/processor.ts');
    const telemetry = interactive
      ? await processArticle(articleId, { interactive: true })
      : await processArticle(articleId);
    const settledAiNow = getJobNow();
    db.prepare(
      `UPDATE ranking_refresh_queue
       SET not_before = CASE
         WHEN EXISTS (
           SELECT 1 FROM articles a
           WHERE a.id = ? AND a.ranking_refreshed_at IS NULL
         ) THEN MIN(not_before, ?)
         ELSE MIN(
           not_before,
           MAX(
             ?,
             COALESCE(
               (SELECT ranking_refreshed_at FROM articles a WHERE a.id = ?),
               0
             ) + 10000
           )
         )
       END
       WHERE article_id = ?`,
    ).run(articleId, settledAiNow, settledAiNow, articleId, articleId);
    const metaRow = db
      .prepare(
        'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(articleId) as { analysis_status: string | null } | undefined;
    if (metaRow?.analysis_status === 'skipped') {
      const article = db
        .prepare('SELECT feed_id, jev_score FROM articles WHERE id = ?')
        .get(articleId) as
        { feed_id: string; jev_score: number | null } | undefined;
      if (article && article.jev_score == null) {
        const pendingRefresh = db
          .prepare('SELECT 1 FROM ranking_refresh_queue WHERE article_id = ?')
          .get(articleId);
        if (!pendingRefresh) {
          enqueueJevProcess(articleId, {
            feedId:
              typeof payload.feedId === 'string' && payload.feedId
                ? payload.feedId
                : article.feed_id,
            now: settledAiNow,
          });
        }
      }
    }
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
    const article = readArticleVisibility(getDb(), articleId);
    if (
      !article?.isVisible ||
      ((payload.backfill === true || payload.feedback === true) &&
        article.jevScore != null)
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

  if (job.type === WEBHOOK_DELIVER_JOB_TYPE) {
    const deliveryId =
      typeof payload.deliveryId === 'string' ? payload.deliveryId : '';
    if (!deliveryId) {
      throw new FeedJobError(
        'Webhook delivery job is missing deliveryId',
        true,
      );
    }
    const { executeWebhookDeliveryJob } =
      await import('#lib/server/webhooks.ts');
    return await executeWebhookDeliveryJob(deliveryId, job, getJobNow());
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
              AND active_feed.status IN ('queued', 'processing')
              AND active_feed.status = 'processing'
              AND CASE WHEN json_valid(active_feed.payload) = 1
                       THEN json_extract(active_feed.payload, '$.feedId') END =
                  CASE WHEN json_valid(jobs.payload) = 1
                       THEN json_extract(jobs.payload, '$.feedId') END
          )
      `,
    )
    .get(jobId, FEED_FETCH_JOB_TYPE, now, FEED_FETCH_JOB_TYPE);
  return Boolean(row);
}

function getControlNow(control: JobRunControl): number {
  const current = control.pinnedNow ?? Date.now();
  control.nowFloor = Math.max(control.nowFloor, current);
  return control.nowFloor;
}

function advanceControlClock(
  control: JobRunControl,
  explicitNow?: number,
): number {
  const wallNow = Date.now();
  const current = getControlNow(control);
  if (explicitNow === undefined) {
    if (control.pinnedNow === null) {
      control.nowFloor = Math.max(control.nowFloor, wallNow);
    } else if (
      control.initialPinnedNow !== null &&
      Math.abs(control.startedAtWallClock - control.initialPinnedNow) <
        86_400_000 &&
      wallNow >= current
    ) {
      control.pinnedNow = null;
      control.nowFloor = Math.max(control.nowFloor, wallNow);
    } else if (control.initialPinnedNow !== null) {
      const elapsed = Math.max(0, wallNow - control.startedAtWallClock);
      control.nowFloor = Math.max(
        control.nowFloor,
        control.initialPinnedNow + elapsed,
      );
    }
  } else if (explicitNow > current) {
    if (control.pinnedNow !== null) {
      control.pinnedNow = explicitNow;
    }
    control.nowFloor = Math.max(control.nowFloor, explicitNow);
  }
  return getControlNow(control);
}

export function wakeActiveWorker(
  options: {
    maxJobs?: number;
    now?: number;
    jobId?: string;
    expandScoring?: boolean;
  } = {},
): boolean {
  if (!activeRun || !runControl) return false;
  const budget = Math.max(1, Math.floor(options.maxJobs ?? 24));
  const effectiveNow = advanceControlClock(runControl, options.now);
  const claimableJobId =
    options.jobId && isClaimableFeedFetchJob(options.jobId, effectiveNow)
      ? options.jobId
      : undefined;
  if (claimableJobId) runControl.targetedFeedJobIds.add(claimableJobId);
  runControl.feedBudget = Math.max(
    runControl.feedBudget,
    runControl.feedProcessed +
      Math.max(budget, runControl.targetedFeedJobIds.size),
  );
  runControl.crawlBudget = Math.max(
    runControl.crawlBudget,
    runControl.crawlProcessed + budget,
  );
  runControl.webhookBudget = Math.max(
    runControl.webhookBudget,
    runControl.webhookProcessed + budget,
  );
  if (options.expandScoring !== false) {
    runControl.scoringBudget = Math.max(
      runControl.scoringBudget,
      runControl.scoringProcessed + budget,
    );
  }
  runControl.dirtyBackfill = true;
  runControl.wake?.();
  return true;
}

async function settleClaimedJob(
  job: JobRecord,
  getNow: () => number,
): Promise<'completed' | 'retried' | 'failed' | 'superseded'> {
  const payloadObj = job.payload as Record<string, unknown>;
  const payloadFeedId =
    typeof payloadObj.feedId === 'string' && payloadObj.feedId
      ? payloadObj.feedId
      : undefined;
  const payloadArticleId =
    typeof payloadObj.articleId === 'string' && payloadObj.articleId
      ? payloadObj.articleId
      : undefined;
  const crawlArticleId =
    job.type === ARTICLE_CRAWL_JOB_TYPE && payloadArticleId
      ? payloadArticleId
      : '';
  const startedAiRevision =
    job.type === AI_PROCESS_JOB_TYPE ? getAiConfigRevision() : null;
  try {
    const output = await executeJob(job, getNow);
    const finishNow = getNow();
    if (
      startedAiRevision !== null &&
      getAiConfigRevision() !== startedAiRevision
    ) {
      if (output.skipped === true) {
        return completeJob(job, output, finishNow) ? 'completed' : 'superseded';
      }
      return requeueStaleAiJob(job, finishNow) ? 'retried' : 'superseded';
    }
    if (!completeJob(job, output, finishNow)) {
      return 'superseded';
    }
    if (crawlArticleId && output.upgraded !== true) {
      queueFallbackScoringAfterTerminalCrawl(crawlArticleId, {
        now: finishNow,
      });
    }
    return 'completed';
  } catch (error) {
    const failNow = getNow();
    const disposition = failOrRetryJob(job, error, failNow, startedAiRevision);
    if (
      disposition === 'superseded' ||
      (startedAiRevision !== null &&
        getAiConfigRevision() !== startedAiRevision)
    ) {
      return disposition;
    }
    if (crawlArticleId && disposition === 'failed') {
      queueFallbackScoringAfterTerminalCrawl(crawlArticleId, {
        now: failNow,
      });
    } else if (
      job.type === AI_PROCESS_JOB_TYPE &&
      payloadArticleId &&
      disposition === 'failed'
    ) {
      const db = getDb();
      const pendingRefresh = db
        .prepare('SELECT 1 FROM ranking_refresh_queue WHERE article_id = ?')
        .get(payloadArticleId);
      if (!pendingRefresh) {
        enqueueJevProcess(payloadArticleId, {
          feedId: payloadFeedId,
          now: failNow,
        });
      }
    }
    if (disposition === 'failed') {
      const httpStatus =
        error instanceof FeedJobError && typeof error.httpStatus === 'number'
          ? error.httpStatus
          : error instanceof ProviderHttpError
            ? error.status
            : undefined;
      recordAppError({
        source: 'jobs.worker',
        error,
        details: {
          jobId: job.id,
          jobType: job.type,
          attempts: job.attempts,
          disposition,
          ...(payloadFeedId ? { feedId: payloadFeedId } : {}),
          ...(payloadArticleId ? { articleId: payloadArticleId } : {}),
          ...(httpStatus !== undefined ? { httpStatus } : {}),
        },
      });
    }
    return disposition;
  }
}

export async function runWebhookJobAttempt(
  jobId: string,
  now?: number,
): Promise<'completed' | 'retried' | 'failed' | 'superseded' | 'unclaimed'> {
  const getNow = () => now ?? Date.now();
  const job = claimJobById(jobId, getNow());
  if (!job) return 'unclaimed';
  return await settleClaimedJob(job, getNow);
}

async function runDueJobsInternal(
  _options: RunJobsOptions,
  control: JobRunControl,
): Promise<RunJobsResult> {
  const getNow = () => getControlNow(control);
  const initialNow = getNow();
  const isTypeAllowed = (type: string) =>
    control.allowedTypes === null || control.allowedTypes.has(type);
  const recovered = recoverAbandonedJobs(initialNow);
  const { flushRankingRefreshQueue } =
    await import('#lib/server/ranking-freshness.ts');
  if (isTypeAllowed(ARTICLE_CRAWL_JOB_TYPE)) {
    enqueueArticleCrawlBackfill({ now: initialNow });
  }
  if (isTypeAllowed(AI_PROCESS_JOB_TYPE)) {
    refillAiBackfillWave({ now: initialNow });
  }
  if (isTypeAllowed(JEV_PROCESS_JOB_TYPE)) {
    // Preference refreshes use their own durable lane and claim Jev capacity
    // before ordinary unscored-article backfill.
    await flushRankingRefreshQueue(initialNow, DEFAULT_JEV_QUEUE_CAPACITY);
    if (isTypeAllowed(ARTICLE_CRAWL_JOB_TYPE)) {
      enqueueArticleCrawlBackfill({ now: initialNow });
    }
    enqueueJevBackfill({ now: initialNow });
  }
  control.dirtyBackfill = false;

  const result: RunJobsResult = {
    processed: 0,
    completed: 0,
    retried: 0,
    failed: 0,
    recovered,
  };
  let jevExecutions = 0;

  async function processJob(job: JobRecord) {
    try {
      const disposition = await settleClaimedJob(job, getNow);
      if (disposition !== 'superseded') {
        result[disposition] += 1;
      }
      if (job.type === ARTICLE_CRAWL_JOB_TYPE && disposition === 'failed') {
        crawlBackfillDirty = true;
      }
    } finally {
      if (job.type === ARTICLE_CRAWL_JOB_TYPE) {
        crawlBackfillDirty = true;
      }
      if (job.type === FEED_FETCH_JOB_TYPE) {
        const feedId =
          typeof (job.payload as FeedFetchJobPayload).feedId === 'string'
            ? (job.payload as FeedFetchJobPayload).feedId
            : '';
        if (feedId) {
          const settledNow = getNow();
          const followUp = readActiveJobByStatus(
            FEED_FETCH_JOB_TYPE,
            'feedId',
            feedId,
            'queued',
          );
          if (followUp && isClaimableFeedFetchJob(followUp.id, settledNow)) {
            const wasPending = control.pendingFollowUpJobIds.delete(
              followUp.id,
            );
            const isForced =
              isForcedFeedPayload(followUp.payload) ||
              isSupersedingFeedPayload(followUp.payload);
            if (!control.reservedFollowUpJobIds.has(followUp.id)) {
              if (wasPending) {
                control.reservedFollowUpJobIds.add(followUp.id);
                control.targetedFeedJobIds.add(followUp.id);
                control.feedBudget = Math.max(
                  control.feedBudget,
                  control.feedProcessed +
                    Math.max(1, control.targetedFeedJobIds.size),
                );
              } else if (
                isForced &&
                control.feedProcessed < control.feedBudget
              ) {
                control.reservedFollowUpJobIds.add(followUp.id);
                control.targetedFeedJobIds.add(followUp.id);
              }
            }
          }
        }
      }
    }
  }

  const pending = new Set<Promise<void>>();
  let activeFeeds = 0;
  let activeCrawls = 0;
  let activeWebhooks = 0;
  let activeAi = false;
  let activeJev = false;
  let crawlBackfillDirty = false;
  let aiBackfillDirty = false;
  let jevBackfillDirty = false;
  let workerFailure: { error: unknown } | undefined;
  try {
    while (!workerFailure) {
      let job: JobRecord | null = null;
      const canClaimFeed = () =>
        isTypeAllowed(FEED_FETCH_JOB_TYPE) &&
        activeFeeds < MAX_CONCURRENT_FEED_FETCHES &&
        control.feedProcessed < control.feedBudget;
      const canClaimCrawl = () =>
        isTypeAllowed(ARTICLE_CRAWL_JOB_TYPE) &&
        activeCrawls < MAX_CONCURRENT_ARTICLE_CRAWLS &&
        control.crawlProcessed < control.crawlBudget;
      const canClaimWebhook = () =>
        isTypeAllowed(WEBHOOK_DELIVER_JOB_TYPE) &&
        activeWebhooks < MAX_CONCURRENT_WEBHOOK_DELIVERIES &&
        control.webhookProcessed < control.webhookBudget;
      const canClaimScoring = () =>
        control.scoringProcessed < control.scoringBudget;
      const canClaimAi = () =>
        isTypeAllowed(AI_PROCESS_JOB_TYPE) && !activeAi && canClaimScoring();
      const canClaimJev = () =>
        isTypeAllowed(JEV_PROCESS_JOB_TYPE) &&
        !activeJev &&
        canClaimScoring() &&
        isRankingProviderConfigured() &&
        jevExecutions < DEFAULT_JEV_JOBS_PER_RUN;
      if (control.dirtyBackfill) {
        control.dirtyBackfill = false;
        crawlBackfillDirty = true;
        aiBackfillDirty = true;
        jevBackfillDirty = true;
      }
      if (
        canClaimFeed() ||
        canClaimCrawl() ||
        canClaimWebhook() ||
        canClaimAi() ||
        canClaimJev()
      ) {
        if (crawlBackfillDirty && canClaimCrawl()) {
          crawlBackfillDirty = false;
          enqueueArticleCrawlBackfill({ now: getNow() });
        }
        if (aiBackfillDirty && canClaimAi()) {
          aiBackfillDirty = false;
          refillAiBackfillWave({ now: getNow() });
        }
        if (
          jevBackfillDirty &&
          canClaimScoring() &&
          isTypeAllowed(JEV_PROCESS_JOB_TYPE) &&
          (canClaimJev() || !isRankingProviderConfigured())
        ) {
          jevBackfillDirty = false;
          const scoringNow = getNow();
          await flushRankingRefreshQueue(
            scoringNow,
            DEFAULT_JEV_QUEUE_CAPACITY,
          );
          if (jevExecutions < DEFAULT_JEV_JOBS_PER_RUN) {
            enqueueJevBackfill({ now: getNow() });
          }
        }
        const now = getNow();
        const allowFeed = canClaimFeed();
        const allowCrawl = canClaimCrawl();
        const allowWebhook = canClaimWebhook();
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
            allowWebhook: false,
            allowAi: false,
            allowJev: false,
            jobId,
          });
        }
        if (
          !job &&
          (allowFeed || allowCrawl || allowWebhook || allowAi || allowJev)
        ) {
          job = claimNextJob(now, {
            allowFeed,
            allowCrawl,
            allowWebhook,
            allowAi,
            allowJev,
            crawlBatch: {
              processedByFeed: control.crawlProcessedByFeed,
              crawlBudget: control.crawlBudget,
            },
          });
        }
      }
      if (!job) {
        if (!pending.size) break;
        const wake = new Promise<void>((resolve) => {
          control.wake = resolve;
        });
        if (control.onParkCallbacks.size > 0) {
          const callbacks = [...control.onParkCallbacks];
          control.onParkCallbacks.clear();
          for (const cb of callbacks) {
            try {
              cb();
            } catch {
              // Ignore listener errors so the worker loop stays resilient.
            }
          }
        }
        await Promise.race([wake, ...pending]);
        control.wake = undefined;
        continue;
      }
      result.processed += 1;
      const isFeed = job.type === FEED_FETCH_JOB_TYPE;
      const isCrawl = job.type === ARTICLE_CRAWL_JOB_TYPE;
      const isWebhook = job.type === WEBHOOK_DELIVER_JOB_TYPE;
      const isJev = job.type === JEV_PROCESS_JOB_TYPE;
      if (isFeed) {
        control.feedProcessed += 1;
        activeFeeds += 1;
      } else if (isCrawl) {
        control.crawlProcessed += 1;
        activeCrawls += 1;
        const crawlFeedId = resolveJobRecordFeedId(job);
        if (crawlFeedId) {
          control.crawlProcessedByFeed.set(
            crawlFeedId,
            (control.crawlProcessedByFeed.get(crawlFeedId) ?? 0) + 1,
          );
        }
      } else if (isWebhook) {
        control.webhookProcessed += 1;
        activeWebhooks += 1;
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
          if (isFeed) {
            activeFeeds -= 1;
            crawlBackfillDirty = true;
            aiBackfillDirty = true;
            jevBackfillDirty = true;
          } else if (isCrawl) {
            activeCrawls -= 1;
            crawlBackfillDirty = true;
            aiBackfillDirty = true;
            jevBackfillDirty = true;
          } else if (isWebhook) {
            activeWebhooks -= 1;
          } else if (isJev) {
            activeJev = false;
            jevBackfillDirty = true;
          } else {
            activeAi = false;
            aiBackfillDirty = true;
            jevBackfillDirty = true;
          }
          pending.delete(work);
          if (isFeed) feedFetchSettledHandler?.();
        });
      pending.add(work);
    }
  } finally {
    await Promise.all(pending);
  }
  if (workerFailure) throw workerFailure.error;

  if (
    crawlBackfillDirty ||
    aiBackfillDirty ||
    jevBackfillDirty ||
    control.crawlProcessed >= control.crawlBudget ||
    control.scoringProcessed >= control.scoringBudget ||
    jevExecutions >= DEFAULT_JEV_JOBS_PER_RUN
  ) {
    const finalNow = getNow();
    if (isTypeAllowed(ARTICLE_CRAWL_JOB_TYPE)) {
      enqueueArticleCrawlBackfill({ now: finalNow });
    }
    if (isTypeAllowed(AI_PROCESS_JOB_TYPE)) {
      refillAiBackfillWave({ now: finalNow });
    }
    if (isTypeAllowed(JEV_PROCESS_JOB_TYPE)) {
      await flushRankingRefreshQueue(finalNow, DEFAULT_JEV_QUEUE_CAPACITY);
      enqueueJevBackfill({ now: finalNow });
    }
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
  if (activeRun && runControl) {
    const effectiveNow = advanceControlClock(runControl, options.now);
    const claimableJobId =
      options.jobId && isClaimableFeedFetchJob(options.jobId, effectiveNow)
        ? options.jobId
        : undefined;
    if (claimableJobId) runControl.targetedFeedJobIds.add(claimableJobId);
    if (options.onPark) runControl.onParkCallbacks.add(options.onPark);
    runControl.feedBudget = Math.max(
      runControl.feedBudget,
      runControl.feedProcessed +
        Math.max(budget, runControl.targetedFeedJobIds.size),
    );
    runControl.crawlBudget = Math.max(
      runControl.crawlBudget,
      runControl.crawlProcessed + budget,
    );
    runControl.scoringBudget = Math.max(
      runControl.scoringBudget,
      runControl.scoringProcessed + budget,
    );
    runControl.webhookBudget = Math.max(
      runControl.webhookBudget,
      runControl.webhookProcessed + budget,
    );
    if (!options.types) {
      runControl.allowedTypes = null;
    } else if (runControl.allowedTypes !== null) {
      for (const type of options.types) {
        runControl.allowedTypes.add(type);
      }
    }
    runControl.dirtyBackfill = true;
    runControl.wake?.();
    return activeRun;
  }
  const startedAtWallClock = Date.now();
  const initialNow = options.now ?? startedAtWallClock;
  const claimableJobId =
    options.jobId && isClaimableFeedFetchJob(options.jobId, initialNow)
      ? options.jobId
      : undefined;
  runControl = {
    feedBudget: budget,
    crawlBudget: budget,
    scoringBudget: budget,
    webhookBudget: budget,
    feedProcessed: 0,
    crawlProcessed: 0,
    scoringProcessed: 0,
    webhookProcessed: 0,
    allowedTypes: options.types ? new Set(options.types) : null,
    crawlProcessedByFeed: new Map(),
    targetedFeedJobIds: new Set(claimableJobId ? [claimableJobId] : []),
    pendingFollowUpJobIds: new Set(),
    reservedFollowUpJobIds: new Set(),
    initialPinnedNow: options.now ?? null,
    pinnedNow: options.now ?? null,
    nowFloor: initialNow,
    startedAtWallClock,
    dirtyBackfill: false,
    onParkCallbacks: new Set(options.onPark ? [options.onPark] : []),
  };
  activeRun = runDueJobsInternal(options, runControl).finally(() => {
    activeRun = null;
    runControl = null;
    feedFetchSettledHandler?.();
  });
  return activeRun;
}
