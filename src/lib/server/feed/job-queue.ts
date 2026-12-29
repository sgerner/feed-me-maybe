import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { AiTruncationError } from '#lib/server/ai/client.ts';
import {
  AI_BILLING_COOLDOWN_MS,
  collectErrorChain,
  DEFAULT_MAX_RETRY_DELAY_MS,
  extractAiAttemptRequestIdentity,
  isPermanentAiError,
  ProviderHttpError,
  resolveAiProviderCooldownRetryAt,
  type AiAttemptRequestIdentity,
} from '#lib/server/ai/provider-error.ts';
import { runCoordinatedAiArticle } from '#lib/server/ai/flight-coordinator.ts';
import {
  MAX_DIAGNOSTIC_ERROR_LENGTH,
  redactBoundedSecrets,
} from '#lib/server/ai/redact.ts';
import { SafeFetchError } from '#lib/server/network.ts';
import { getDb } from '#lib/server/db/index.ts';
import { recordAppError } from '#lib/server/logging.ts';
import { isRankingProviderConfigured } from '#lib/server/ai/jev.ts';
import {
  hasArticleAnalysisText,
  hashPromptEquivalenceInput,
} from '#lib/server/ai/prompts.ts';
import { getAiConfigRevision } from '#lib/server/ai/config-revision.ts';
import {
  AI_SECRET_KEY_FINGERPRINT_SETTING,
  getAiSecretKeyFingerprint,
  isProviderCredentialsUnreadable,
} from '#lib/server/ai/credentials.ts';
import {
  canAnalyzeExistingArticle,
  findIneligiblePendingAiMetadataArticleIds,
  hasInteractiveCrawlUpgrade,
  settlePendingAiMetadataAsSkipped,
  settlePendingAiMetadataIfIneligibleForArticles,
} from '#lib/server/ai/eligibility.ts';
import {
  hasMatchingPersistedPromptSnapshot,
  markTrackedReadyRowsWithChangedPromptsStale,
  recordReadyRefreshFailureWatermark,
  serializePromptSnapshotModelScope,
} from '#lib/server/ai/prompt-snapshots.ts';
import * as aiRuntime from '#lib/server/ai/runtime.ts';
import {
  getConfiguredAiModelScope,
  isAiProcessingConfigured,
} from '#lib/server/ai/runtime.ts';
import {
  RECENT_AI_STALE_UPGRADE_WINDOW_MS,
  sqlActiveAiModelScope,
  sqlAiFailedJobMatchesCurrentRefresh,
  sqlAiIdentityUnavailableFailureActive,
  sqlArticleAiUnsettled,
  sqlArticleAiWaveHeld,
  sqlArticleCrawlUnsettled,
  sqlArticleEligibleForBackgroundAi,
  sqlArticleHasRecentStaleAiUpgrade,
  sqlArticleNeedsEligibleCrawl,
  sqlArticleReadyRefreshTerminallyFailed,
  sqlHasPermanentTruncationFailure,
  sqlSavedArticleHasProtectedFullBody,
} from '#lib/server/feed/enrichment-sql.ts';
import {
  getEffectivePollIntervalMins,
  getGlobalPollIntervalMins,
} from '#lib/server/feed-management.ts';
import {
  buildStoredFeedCrawlAuthFingerprint,
  CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
  inspectStoredFeedSecrets,
} from '#lib/server/feed-auth.ts';
import {
  hasStoredFullArticleBody,
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import {
  buildRetryArticleCrawlPayload,
  extractCrawlPayloadFlags,
  isCrawlResultBlockedFromRetry,
  isSavedArticleBlockedFromCrawlRetry,
  sqlCrawlJobArticleIdExpr,
  sqlEligibleCrawlJobPredicate,
  sqlIsLatestArticleCrawlJob,
} from '#lib/server/feed/crawl-eligibility.ts';
import * as preferencesMod from '#lib/server/preferences.ts';
import { hasExplicitHide } from '#lib/server/preferences.ts';
import {
  getLatestRankingFeedbackTimestamp,
  getRankingFeedbackRevision,
} from '#lib/server/ranking-freshness.ts';
import { broadcast } from '#lib/server/realtime.ts';

export const FEED_FETCH_JOB_TYPE = 'feed_fetch';
export const ARTICLE_CRAWL_JOB_TYPE = 'article_crawl';
export const AI_PROCESS_JOB_TYPE = 'ai_process';
export const AI_DIGEST_COOLDOWN_TYPE = 'ai_digest';
export const JEV_PROCESS_JOB_TYPE = 'jev_process';
export const WEBHOOK_DELIVER_JOB_TYPE = 'webhook_deliver';

export const DEFAULT_FEED_FETCH_MAX_ATTEMPTS = 4;
const MAX_CONCURRENT_FEED_FETCHES = 3;
export const DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS = 3;
const DEFAULT_FEED_CRAWL_BACKFILL_LIMIT = 25;
export const MAX_CONCURRENT_ARTICLE_CRAWLS = 3;
const DEFAULT_ARTICLE_CRAWL_QUEUE_CAPACITY = 8;
const DEFAULT_ARTICLE_CRAWL_BACKFILL_BATCH_SIZE = 8;
const ARTICLE_CRAWL_BATCH_STAGGER_MS = 2_000;
export { AI_BILLING_COOLDOWN_MS };
export const ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS = 5 * 60 * 1000;
export const MAX_MANUAL_CRAWL_RETRY_BATCH = 25;
export const MAX_MANUAL_JEV_RETRY_BATCH = 25;
export const DEFAULT_AI_PROCESS_MAX_ATTEMPTS = 3;
export const MAX_CONCURRENT_AI_PROCESS = 3;
export const DEFAULT_AI_QUEUE_CAPACITY = 25;
export const DEFAULT_AI_BACKFILL_BATCH_SIZE = 25;
const DEFAULT_JEV_PROCESS_MAX_ATTEMPTS = 4;
export const MAX_CONCURRENT_JEV_PROCESS = 2;
export const DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS = 4;
const MAX_CONCURRENT_WEBHOOK_DELIVERIES = 4;
export const DEFAULT_JEV_QUEUE_CAPACITY = 4;
const DEFAULT_JEV_BACKFILL_BATCH_SIZE = 4;
export const DEFAULT_JEV_JOBS_PER_RUN = 4;
export const FEED_FETCH_LEASE_MS = 10 * 60 * 1000;
export const ARTICLE_CRAWL_LEASE_MS = 2 * 60 * 1000;
export const AI_PROCESS_LEASE_MS = 5 * 60 * 1000;
export const JEV_PROCESS_LEASE_MS = 5 * 60 * 1000;
export const WEBHOOK_DELIVER_LEASE_MS = 2 * 60 * 1000;
const DEFAULT_RETRY_BASE_MS = 30 * 1000;
export const MAX_RETRY_DELAY_MS = DEFAULT_MAX_RETRY_DELAY_MS;
const FAILED_JEV_BACKFILL_COOLDOWN_MS = MAX_RETRY_DELAY_MS;
export const FAILED_AI_BACKFILL_COOLDOWN_MS = MAX_RETRY_DELAY_MS;
const AI_COOLDOWN_SECRET_FINGERPRINT_SETTING =
  'provider_cooldown_ai_process_secret_fingerprint';

function hasUnreadableActiveAiCredentials(db = getDb()): boolean {
  const setting = db
    .prepare("SELECT value FROM app_settings WHERE key = 'ai_enabled'")
    .get() as { value: string } | undefined;
  if (setting?.value === 'false') return false;
  const config = db
    .prepare(
      `SELECT api_key_encrypted, api_key_nonce
       FROM provider_configs WHERE enabled = 1
       ORDER BY updated_at DESC, id DESC LIMIT 1`,
    )
    .get() as
    | { api_key_encrypted: string | null; api_key_nonce: string | null }
    | undefined;
  return Boolean(
    config &&
    isProviderCredentialsUnreadable(
      config.api_key_encrypted,
      config.api_key_nonce,
    ),
  );
}

function readStoredAiSecretFingerprint(db = getDb()): string {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(AI_SECRET_KEY_FINGERPRINT_SETTING) as
    { value: string | null } | undefined;
  return typeof row?.value === 'string' ? row.value.trim() : '';
}

function sqlAiJobMatchesSecretContext(alias: string): string {
  const recordedExpr = `COALESCE(
    NULLIF(TRIM(CASE WHEN json_valid(${alias}.result) = 1 THEN json_extract(${alias}.result, '$.secretFingerprint') END), ''),
    NULLIF(TRIM(CASE WHEN json_valid(${alias}.payload) = 1 THEN json_extract(${alias}.payload, '$.secretFingerprint') END), '')
  )`;
  return `(
    (SELECT current_fp FROM secret_ctx) = ''
    OR (
      (${recordedExpr}) IS NOT NULL
      AND (${recordedExpr}) = (SELECT current_fp FROM secret_ctx)
    )
    OR (
      (${recordedExpr}) IS NULL
      AND (SELECT secret_changed FROM secret_ctx) = 0
    )
  )`;
}

type JobStatus = 'queued' | 'processing' | 'completed' | 'failed';

export type FeedFetchJobPayload = {
  feedId: string;
  force?: boolean;
  supersedeProcessing?: boolean;
};

export type ArticleCrawlJobPayload = {
  articleId: string;
  feedId?: string;
  cssSelector?: string;
  removeSelector?: string;
  urlRewriteRules?: string;
  useProxy?: boolean;
  authFingerprint?: string;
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

function getArticleCrawlJobCooldownUntil(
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
  removeSelector: string;
  urlRewriteRules: string;
  useProxy: boolean;
  authFingerprint: string;
};

export type LegacyCrawlSettingsInput = {
  cssSelector?: string | null;
  removeSelector?: string | null;
  urlRewriteRules?: string | null;
  useProxy?: boolean | number | null;
  authFingerprint?: string | null;
  authUsername?: string | null;
  authPassword?: string | null;
  cookieHeader?: string | null;
  customHeaders?: string | null;
  pollSuspendedReason?: string | null;
};

export function normalizeCrawlSettings(
  input: LegacyCrawlSettingsInput,
): CrawlExtractionSettings {
  const explicitFingerprint =
    typeof input.authFingerprint === 'string'
      ? input.authFingerprint.trim()
      : undefined;
  const authFingerprint =
    explicitFingerprint !== undefined
      ? explicitFingerprint
      : buildStoredFeedCrawlAuthFingerprint({
          auth_username: input.authUsername,
          auth_password: input.authPassword,
          cookie_header: input.cookieHeader,
          custom_headers: input.customHeaders,
          poll_suspended_reason: input.pollSuspendedReason,
        });
  return {
    cssSelector:
      typeof input.cssSelector === 'string' ? input.cssSelector.trim() : '',
    removeSelector:
      typeof input.removeSelector === 'string'
        ? input.removeSelector.trim()
        : '',
    urlRewriteRules:
      typeof input.urlRewriteRules === 'string'
        ? input.urlRewriteRules.trim()
        : '',
    useProxy: Boolean(input.useProxy),
    authFingerprint,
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
  const recordedAuthFingerprint =
    typeof payload.authFingerprint === 'string'
      ? payload.authFingerprint.trim()
      : '';
  const expectedAuthFingerprint = settings.authFingerprint ?? '';
  const recordedSelector =
    typeof payload.cssSelector === 'string' ? payload.cssSelector.trim() : '';
  const recordedRemoveSelector =
    typeof payload.removeSelector === 'string'
      ? payload.removeSelector.trim()
      : '';
  const recordedUrlRewriteRules =
    typeof payload.urlRewriteRules === 'string'
      ? payload.urlRewriteRules.trim()
      : '';
  const expectedUrlRewriteRules =
    typeof settings.urlRewriteRules === 'string'
      ? settings.urlRewriteRules.trim()
      : '';
  const recordedUseProxy = Boolean(payload.useProxy);
  return (
    recordedSelector === settings.cssSelector &&
    recordedRemoveSelector === settings.removeSelector &&
    recordedUrlRewriteRules === expectedUrlRewriteRules &&
    recordedUseProxy === settings.useProxy &&
    recordedAuthFingerprint === expectedAuthFingerprint
  );
}

export type AiProcessJobPayload = {
  articleId: string;
  feedId?: string;
  aiBackfillRecovery?: boolean;
  interactive?: boolean;
  manual?: boolean;
  secretFingerprint?: string;
};

type JevProcessJobPayload = {
  articleId: string;
  feedId?: string;
  backfill?: boolean;
  backfillRecovery?: boolean;
  feedback?: boolean;
};

type WebhookDeliverJobPayload = {
  deliveryId: string;
  webhookId: string;
  replay?: boolean;
  feedId?: undefined;
};

type JobPayload =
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
  id?: string;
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
  result?: Record<string, unknown>;
  maxAttempts: number;
  scheduledAt?: number | null;
  now: number;
};

type ArticleVisibility = {
  feedId: string;
  jevScore: number | null;
  feedFetchFullText: boolean;
  canForceCrawl: boolean;
  isVisible: boolean;
};

function isAiCooldownJobType(type: string): boolean {
  return (
    type === AI_PROCESS_JOB_TYPE ||
    type === AI_DIGEST_COOLDOWN_TYPE ||
    type === JEV_PROCESS_JOB_TYPE
  );
}

function capAiTimestamp(
  type: string,
  timestamp: number | undefined,
  now: number,
): number | undefined {
  if (timestamp === undefined) return undefined;
  const rounded = Math.round(timestamp);
  return isAiCooldownJobType(type)
    ? Math.min(rounded, now + MAX_RETRY_DELAY_MS)
    : rounded;
}

function clampQueuedJobSchedules(db: DbConnection, now: number): void {
  if (db.readonly) return;
  const maxAiSchedule = now + MAX_RETRY_DELAY_MS;
  const stmt = db.prepare(
    `
      UPDATE jobs
      SET scheduled_at = MIN(scheduled_at, ?),
          result = CASE
            WHEN json_valid(result) = 1
              AND CAST(COALESCE(json_extract(result, '$.retryAt'), 0) AS INTEGER) > ?
            THEN json_set(result, '$.retryAt', ?)
            ELSE result
          END
      WHERE status = 'queued'
        AND type IN (?, ?)
        AND (
          scheduled_at > ?
          OR (
            json_valid(result) = 1
            AND CAST(COALESCE(json_extract(result, '$.retryAt'), 0) AS INTEGER) > ?
          )
        )
    `,
  ) as { run?: (...args: unknown[]) => unknown } | undefined;
  stmt?.run?.(
    maxAiSchedule,
    maxAiSchedule,
    maxAiSchedule,
    AI_PROCESS_JOB_TYPE,
    JEV_PROCESS_JOB_TYPE,
    maxAiSchedule,
    maxAiSchedule,
  );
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

function clampRankingRefreshQueueNotBefore(
  db: DbConnection,
  articleId: string,
  settledAt: number,
): void {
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
  ).run(articleId, settledAt, settledAt, articleId, articleId);
}

function isManualAiJobPayload(
  payload?: JobPayload | Record<string, unknown>,
): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const record = payload as Record<string, unknown>;
  return record.manual === true || record.manual === 1;
}

function getActiveAiModelScopeForJob(
  db: DbConnection,
  payload?: JobPayload | Record<string, unknown>,
) {
  if (
    isManualAiJobPayload(payload) &&
    'getManualAiModelScope' in aiRuntime &&
    typeof aiRuntime.getManualAiModelScope === 'function'
  ) {
    return aiRuntime.getManualAiModelScope(db);
  }
  return getConfiguredAiModelScope(db);
}

function isManualAiConfiguredForDb(db: DbConnection): boolean {
  return 'isManualAiConfigured' in aiRuntime &&
    typeof aiRuntime.isManualAiConfigured === 'function'
    ? aiRuntime.isManualAiConfigured(db)
    : isAiProcessingConfigured(db);
}

function doesCapturedAiFailureMatchCurrentRefresh(
  db: DbConnection,
  articleId: string,
  failedResult?: Record<string, unknown>,
  payload?: JobPayload | Record<string, unknown>,
): boolean {
  if (
    !articleId ||
    !failedResult ||
    failedResult.identityUnavailable === true ||
    failedResult.requestIdentity !== true
  ) {
    return false;
  }
  const capturedPromptHash =
    typeof failedResult.promptHash === 'string' ? failedResult.promptHash : '';
  const capturedModelScope =
    typeof failedResult.modelScope === 'string' ? failedResult.modelScope : '';
  if (!capturedPromptHash) {
    return false;
  }
  const liveModelScope = serializePromptSnapshotModelScope(
    getActiveAiModelScopeForJob(db, payload),
  );
  if (capturedModelScope !== liveModelScope) {
    return false;
  }
  const articleRow = db
    .prepare(
      `SELECT title, author, categories, summary, content
       FROM articles
       WHERE id = ?`,
    )
    .get(articleId) as
    | {
        title: string | null;
        author: string | null;
        categories: string | null;
        summary: string | null;
        content: string | null;
      }
    | undefined;
  if (!articleRow) {
    return false;
  }
  return hashPromptEquivalenceInput(articleRow) === capturedPromptHash;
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
    retryAt?: unknown;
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

  if (exhausted) {
    const aiArticleId =
      type === AI_PROCESS_JOB_TYPE &&
      typeof (payload as Record<string, unknown>).articleId === 'string' &&
      (payload as Record<string, unknown>).articleId
        ? ((payload as Record<string, unknown>).articleId as string)
        : '';
    const effectiveFailedResult =
      type === AI_PROCESS_JOB_TYPE
        ? failedResult?.requestIdentity === true
          ? failedResult
          : {
              identityUnavailable: true,
              ...(typeof expectedStartedAt === 'number' &&
              Number.isFinite(expectedStartedAt)
                ? { attemptStartedAt: expectedStartedAt }
                : {}),
              ...(failedResult ?? {}),
            }
        : failedResult;
    const failedUpdate =
      effectiveFailedResult !== undefined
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
              JSON.stringify(effectiveFailedResult),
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

    if (type === AI_PROCESS_JOB_TYPE && aiArticleId) {
      const appliesToCurrentRefresh = doesCapturedAiFailureMatchCurrentRefresh(
        db,
        aiArticleId,
        effectiveFailedResult,
        payload,
      );
      const hasCapturedRequestIdentity =
        effectiveFailedResult?.requestIdentity === true;
      const hasActiveIdentityUnavailableFailure =
        effectiveFailedResult?.identityUnavailable === true &&
        Boolean(
          db
            .prepare(
              `SELECT 1
               FROM jobs ai_failed
               JOIN articles a ON a.id = ?
               WHERE ai_failed.id = ?
                 AND ${sqlAiIdentityUnavailableFailureActive('ai_failed', 'a', '+a.id')}
               LIMIT 1`,
            )
            .get(aiArticleId, id),
        );
      const safeAnalysisError =
        redactBoundedSecrets(message.trimStart(), MAX_DIAGNOSTIC_ERROR_LENGTH)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 500) || 'AI enrichment failed';
      if (!hasCapturedRequestIdentity || appliesToCurrentRefresh) {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_status = 'failed',
               analysis_error = ?,
               processed_at = ?
           WHERE article_id = ?
             AND analysis_status = 'pending'`,
        ).run(safeAnalysisError, now, aiArticleId);
      }
      if (
        (appliesToCurrentRefresh || hasActiveIdentityUnavailableFailure) &&
        !message.includes(
          'Article content changed while AI analysis was running',
        )
      ) {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_error = ?
           WHERE article_id = ?
             AND analysis_status = 'ready'
             AND processed_at IS NULL
             AND COALESCE(analysis_error, '') = ''`,
        ).run(safeAnalysisError, aiArticleId);
        recordReadyRefreshFailureWatermark(db, aiArticleId, now);
      } else if (
        !appliesToCurrentRefresh &&
        !hasActiveIdentityUnavailableFailure
      ) {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_error = ''
           WHERE article_id = ?
             AND analysis_status = 'ready'
             AND processed_at IS NULL
             AND COALESCE(analysis_error, '') != ''`,
        ).run(aiArticleId);
      }
      if (isArticleReadyForRanking(aiArticleId, { waveAware: true })) {
        clampRankingRefreshQueueNotBefore(db, aiArticleId, now);
      }
    }

    const forcedSuccessors = nonSupersedingSuccessors.filter((candidate) =>
      isForcedFeedPayload(candidate.payload),
    );
    const unforcedSuccessors = nonSupersedingSuccessors.filter(
      (candidate) => !isForcedFeedPayload(candidate.payload),
    );

    for (const duplicate of unforcedSuccessors) {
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

    if (forcedSuccessors.length > 0) {
      const [target, ...extraForced] = forcedSuccessors;
      const targetRetryAt = parseRetryAt(target.result.retryAt);
      const activeTargetRetryAt =
        targetRetryAt !== undefined && targetRetryAt > now
          ? targetRetryAt
          : undefined;
      const incomingRetryAt = parseRetryAt(retryAt);
      const activeIncomingRetryAt =
        incomingRetryAt !== undefined && incomingRetryAt > now
          ? incomingRetryAt
          : undefined;
      const rawForcedRetryAt = mergeRetryAt(
        activeTargetRetryAt,
        activeIncomingRetryAt,
      );
      const mergedForcedRetryAt = capAiTimestamp(type, rawForcedRetryAt, now);
      if (mergedForcedRetryAt !== undefined) {
        const nextScheduledAt = Math.max(
          target.scheduledAt ?? now,
          mergedForcedRetryAt,
        );
        const nextResult = {
          ...target.result,
          retryAt: mergedForcedRetryAt,
        };
        db.prepare(
          `
            UPDATE jobs
            SET scheduled_at = ?,
                result = ?
            WHERE id = ? AND status = 'queued'
          `,
        ).run(nextScheduledAt, JSON.stringify(nextResult), target.id);
      }
      for (const extra of extraForced) {
        markJobCompleted(
          db,
          extra.id,
          'queued',
          {
            coalescedInto: target.id,
            ...(mergedForcedRetryAt !== undefined
              ? { retryAt: mergedForcedRetryAt }
              : {}),
          },
          now,
        );
      }
    }

    if (webhookDeliveryId) {
      if (webhookMeta?.hasResponseMeta) {
        db.prepare(
          `
            UPDATE webhook_deliveries
            SET status = 'failed',
                attempts = ?,
                response_status = ?,
                duration_ms = ?,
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

  if (nonSupersedingSuccessors.length > 0) {
    const [target, ...extraDuplicates] = nonSupersedingSuccessors;
    const mergedAttempts = Math.max(target.attempts, attempts);
    const rawMergedRetryAt = mergeRetryAt(target.result.retryAt, retryAt);
    const mergedRetryAt = capAiTimestamp(type, rawMergedRetryAt, now);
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
              duration_ms = ?,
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
    } else if (attempts === 0) {
      db.prepare(
        `
          UPDATE webhook_deliveries
          SET status = 'queued',
              attempts = 0,
              response_status = NULL,
              duration_ms = NULL,
              error_message = '',
              next_retry_at = NULL,
              completed_at = NULL,
              updated_at = MAX(updated_at, ?)
          WHERE id = ?
            AND (job_id IS NULL OR job_id = ?)
            AND (
              status IN ('queued', 'retrying')
              OR (status = 'processing' AND attempts = ?)
            )
        `,
      ).run(now, webhookDeliveryId, id, expectedAttempts);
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
      ) VALUES (?, ?, 'queued', ?, ?, '', 0, ?, ?, ?)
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
      options.result ? JSON.stringify(options.result) : '{}',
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
               a.read,
               a.saved,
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
        read: number | null;
        saved: number | null;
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
    canForceCrawl: row.cleared_at == null && !row.rejected && !row.thumbs_down,
    isVisible:
      Boolean(row.feed_enabled) &&
      row.cleared_at == null &&
      !row.hidden &&
      !row.rejected &&
      !row.thumbs_down &&
      (!row.read || Boolean(row.saved)),
  };
}

let claimTurnCounter = 0;
const laneFeedTurn = new Map<
  string,
  Map<string, { seq: number; jobId: string }>
>();
function isFeedSuspendedForUnforcedPoll(
  db: DbConnection,
  feedId: string,
): boolean {
  const row = db
    .prepare('SELECT poll_suspended_reason FROM feeds WHERE id = ?')
    .get(feedId) as { poll_suspended_reason: string | null } | undefined;
  const reason = row?.poll_suspended_reason?.trim() || '';
  if (!reason) return false;
  if (reason === CREDENTIALS_UNREADABLE_SUSPENDED_REASON) {
    const secretRow = db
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
    if (secretRow && !inspectStoredFeedSecrets(secretRow).hasUnreadableSecret) {
      return false;
    }
  }
  return true;
}

function settleSuspendedUnforcedQueuedPolls(
  db: DbConnection,
  now: number,
  options: {
    jobId?: string | null;
    feedId?: string | null;
    includeDisabled?: boolean;
  } = {},
): void {
  const candidates = db
    .prepare(
      `
        SELECT j.id,
               j.result,
               f.poll_suspended_reason,
               f.auth_password,
               f.cookie_header,
               f.custom_headers
        FROM jobs j
        JOIN feeds f
          ON f.id = CASE WHEN json_valid(j.payload) = 1
                         THEN json_extract(j.payload, '$.feedId') END
        WHERE j.status = 'queued'
          AND j.type = ?
          AND j.attempts < j.max_attempts
          AND COALESCE(CASE WHEN json_valid(j.payload) = 1
                            THEN json_extract(j.payload, '$.force') END, 0) != 1
          AND (? IS NULL OR j.id = ?)
          AND (? IS NULL OR f.id = ?)
          AND (? = 1 OR f.enabled = 1)
          AND COALESCE(f.poll_suspended_reason, '') != ''
      `,
    )
    .all(
      FEED_FETCH_JOB_TYPE,
      options.jobId ?? null,
      options.jobId ?? null,
      options.feedId ?? null,
      options.feedId ?? null,
      options.includeDisabled ? 1 : 0,
    ) as Array<{
    id: string;
    result: string | null;
    poll_suspended_reason: string | null;
    auth_password: string | null;
    cookie_header: string | null;
    custom_headers: string | null;
  }>;
  if (candidates.length === 0) return;

  for (const candidate of candidates) {
    if (
      candidate.poll_suspended_reason ===
        CREDENTIALS_UNREADABLE_SUSPENDED_REASON &&
      !inspectStoredFeedSecrets({
        auth_password: candidate.auth_password,
        cookie_header: candidate.cookie_header,
        custom_headers: candidate.custom_headers,
      }).hasUnreadableSecret
    ) {
      continue;
    }
    const parsedResult = parseJsonObject(candidate.result);
    const retryAt = parseRetryAt(parsedResult.retryAt);
    if (retryAt !== undefined && retryAt > now) {
      db.prepare(
        `
          UPDATE jobs
          SET status = 'failed',
              error_message = CASE
                WHEN COALESCE(error_message, '') != '' THEN error_message
                ELSE 'Feed polling is suspended'
              END,
              completed_at = ?,
              started_at = NULL,
              scheduled_at = NULL
          WHERE id = ? AND status = 'queued'
        `,
      ).run(now, candidate.id);
    } else {
      db.prepare(
        `
          UPDATE jobs
          SET status = 'completed',
              result = '{"skipped":true,"reason":"poll_suspended"}',
              error_message = '',
              completed_at = ?,
              started_at = NULL,
              scheduled_at = NULL
          WHERE id = ? AND status = 'queued'
        `,
      ).run(now, candidate.id);
    }
  }
}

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
      const expiredJobFeedIds = new Set<string>();
      const firstAttemptJobFeedIds = new Set<string>();
      const abandonedFeedStarts = new Map<string, number>();
      const exhaustedFeeds = new Map<string, number>();
      const exhaustedCrawlArticleIds: string[] = [];
      const exhaustedLeaseFailures: Array<{
        jobId: string;
        jobType: string;
        attempts: number;
        message: string;
        feedId?: string;
        articleId?: string;
        webhookId?: string;
        deliveryId?: string;
        target?: string;
        event?: string;
      }> = [];

      const expiredCandidates: Array<{
        job: RawJobRow & { lease_started_at: number | null };
        startedAt: number;
        rawAttempts: number;
        attempts: number;
        maxAttempts: number;
        baseExhausted: boolean;
        jobPayload: Record<string, unknown>;
        jobResult: Record<string, unknown>;
        jobRetryAt: number | undefined;
        scheduledAt: number;
        feedId: string | null;
      }> = [];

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
        const baseExhausted = attempts >= maxAttempts;
        const jobPayload = parseJsonObject(job.payload);
        const jobResult = parseJsonObject(job.result);
        const jobRetryAt = capAiTimestamp(
          job.type,
          parseRetryAt(jobResult.retryAt),
          now,
        );
        const rawScheduledAt = Math.max(
          ignoreLease ? now : now + getRetryDelayMs(attempts),
          jobRetryAt ?? 0,
        );
        const scheduledAt =
          capAiTimestamp(job.type, rawScheduledAt, now) ?? rawScheduledAt;
        const feedId = getFeedFetchPayloadId(job.type, jobPayload);
        if (feedId) {
          feedIds.add(feedId);
          expiredJobFeedIds.add(feedId);
          if (rawAttempts <= 1) {
            firstAttemptJobFeedIds.add(feedId);
          }
          const prevStart = abandonedFeedStarts.get(feedId);
          if (prevStart === undefined || startedAt < prevStart) {
            abandonedFeedStarts.set(feedId, startedAt);
          }
          if (baseExhausted) exhaustedFeeds.set(feedId, startedAt);
        }

        expiredCandidates.push({
          job,
          startedAt,
          rawAttempts,
          attempts,
          maxAttempts,
          baseExhausted,
          jobPayload,
          jobResult,
          jobRetryAt,
          scheduledAt,
          feedId,
        });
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

      const hasQueuedSupersedingStmt = db.prepare(
        `
          SELECT 1 FROM jobs
          WHERE type = ?
            AND status = 'queued'
            AND CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.feedId') END = ?
            AND COALESCE(CASE WHEN json_valid(payload) = 1
                              THEN json_extract(payload, '$.supersedeProcessing') END, 0) = 1
          LIMIT 1
        `,
      );
      for (const feedId of feedIds) {
        if (hasQueuedSupersedingStmt.get(FEED_FETCH_JOB_TYPE, feedId)) {
          supersededFeeds.add(feedId);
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

        if (ignoreLease) {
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

        const exhausted = exhaustedFeeds.has(feedId);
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

        const errorMessage = redactBoundedSecrets(
          (recoveredLog && logAfterStart?.error_message) ||
            logAfterStart?.error_message ||
            staleLogMessage,
          MAX_DIAGNOSTIC_ERROR_LENGTH,
        );

        const isOrphanedLog = !expiredJobFeedIds.has(feedId);
        const isFirstAttempt = firstAttemptJobFeedIds.has(feedId);
        const shouldIncrementErrorCount =
          isOrphanedLog || isFirstAttempt ? 1 : 0;

        if (!recoveredLog && !missingErrorRow && exhausted) {
          db.prepare(
            `
            UPDATE feeds
            SET last_fetch_status = 'error',
                last_fetch_at = MAX(COALESCE(last_fetch_at, 0), ?),
                last_error = ?,
                error_count = MAX(COALESCE(error_count, 0), 1),
                poll_suspended_reason = CASE
                  WHEN COALESCE(poll_suspended_reason, '') != '' THEN poll_suspended_reason
                  WHEN MAX(COALESCE(error_count, 0), 1) >= 10 THEN 'error_limit'
                  ELSE poll_suspended_reason
                END,
                updated_at = ?
            WHERE id = ?
          `,
          ).run(now, errorMessage, now, feedId);
        } else {
          db.prepare(
            `
            UPDATE feeds
            SET last_fetch_status = 'error',
                last_fetch_at = MAX(COALESCE(last_fetch_at, 0), ?),
                last_error = ?,
                error_count = CASE
                  WHEN COALESCE(error_count, 0) = 0 THEN 1
                  WHEN ? = 1 THEN COALESCE(error_count, 0) + 1
                  ELSE COALESCE(error_count, 0)
                END,
                poll_suspended_reason = CASE
                  WHEN COALESCE(poll_suspended_reason, '') != '' THEN poll_suspended_reason
                  WHEN (
                    CASE
                      WHEN COALESCE(error_count, 0) = 0 THEN 1
                      WHEN ? = 1 THEN COALESCE(error_count, 0) + 1
                      ELSE COALESCE(error_count, 0)
                    END
                  ) >= 10 THEN 'error_limit'
                  ELSE poll_suspended_reason
                END,
                updated_at = ?
            WHERE id = ?
          `,
          ).run(
            now,
            errorMessage,
            shouldIncrementErrorCount,
            shouldIncrementErrorCount,
            now,
            feedId,
          );
        }

        if (isFeedSuspendedForUnforcedPoll(db, feedId)) {
          settleSuspendedUnforcedQueuedPolls(db, now, {
            feedId,
            includeDisabled: true,
          });
        }
      }

      for (const candidate of expiredCandidates) {
        const {
          job,
          rawAttempts,
          attempts,
          maxAttempts,
          baseExhausted,
          jobPayload,
          jobResult,
          jobRetryAt,
          scheduledAt,
          feedId,
        } = candidate;

        const suspendedUnforcedPoll = Boolean(
          !ignoreLease &&
          feedId &&
          !supersededFeeds.has(feedId) &&
          !isForcedFeedPayload(jobPayload) &&
          isFeedSuspendedForUnforcedPoll(db, feedId),
        );
        const exhausted = baseExhausted || suspendedUnforcedPoll;
        const message = ignoreLease
          ? !exhausted && attempts === 0
            ? ''
            : !exhausted && job.error_message
              ? job.error_message
              : `Reclaimed interrupted ${job.type} job on startup`
          : `Recovered abandoned ${job.type} job after its lease expired`;

        const crawlFailureResult =
          exhausted && job.type === ARTICLE_CRAWL_JOB_TYPE
            ? {
                ...jobResult,
                retryable: true,
                permanent: false,
                cooldownUntil: Math.max(
                  now + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
                  jobRetryAt ?? 0,
                ),
              }
            : undefined;
        const feedFailureResult =
          exhausted &&
          job.type === FEED_FETCH_JOB_TYPE &&
          jobRetryAt !== undefined &&
          jobRetryAt > now
            ? {
                ...jobResult,
                retryAt: jobRetryAt,
              }
            : undefined;
        const aiFailureResult =
          exhausted && job.type === AI_PROCESS_JOB_TYPE
            ? (() => {
                const persistedSecretFingerprint =
                  typeof jobResult.secretFingerprint === 'string' &&
                  jobResult.secretFingerprint.trim()
                    ? jobResult.secretFingerprint.trim()
                    : '';
                if (
                  jobResult.requestIdentity === true &&
                  typeof jobResult.promptHash === 'string' &&
                  jobResult.promptHash.length > 0
                ) {
                  const recovered: Record<string, unknown> = {
                    ...jobResult,
                    requestIdentity: true,
                    promptHash: jobResult.promptHash,
                    modelScope:
                      typeof jobResult.modelScope === 'string'
                        ? jobResult.modelScope
                        : '',
                    ...(typeof jobResult.configRevision === 'number' &&
                    Number.isFinite(jobResult.configRevision)
                      ? { configRevision: jobResult.configRevision }
                      : {}),
                    ...(persistedSecretFingerprint
                      ? { secretFingerprint: persistedSecretFingerprint }
                      : {}),
                  };
                  delete recovered.identityUnavailable;
                  return recovered;
                }
                return persistedSecretFingerprint
                  ? { secretFingerprint: persistedSecretFingerprint }
                  : undefined;
              })()
            : undefined;
        const failureResult =
          crawlFailureResult ?? feedFailureResult ?? aiFailureResult;
        const hasPersistedAiIdentity =
          job.type === AI_PROCESS_JOB_TYPE &&
          (jobResult.requestIdentity !== undefined ||
            jobResult.promptHash !== undefined ||
            jobResult.modelScope !== undefined ||
            jobResult.configRevision !== undefined ||
            jobResult.identityUnavailable !== undefined);
        const requeueResultForRecovery =
          !exhausted && hasPersistedAiIdentity
            ? (() => {
                const cleaned: Record<string, unknown> = { ...jobResult };
                delete cleaned.requestIdentity;
                delete cleaned.promptHash;
                delete cleaned.modelScope;
                delete cleaned.configRevision;
                delete cleaned.identityUnavailable;
                if (jobRetryAt !== undefined) {
                  cleaned.retryAt = jobRetryAt;
                }
                return cleaned;
              })()
            : jobRetryAt !== undefined
              ? { ...jobResult, retryAt: jobRetryAt }
              : undefined;

        const disposition = settleProcessingJobOutcome(db, {
          id: job.id,
          type: job.type,
          attempts,
          expectedAttempts: rawAttempts,
          expectedStartedAt: job.started_at ?? null,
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
          ...(!ignoreLease
            ? {
                webhookMeta: {
                  hasResponseMeta: true,
                  responseStatus: null,
                  durationMs: null,
                },
              }
            : {}),
          ...(requeueResultForRecovery !== undefined
            ? { requeueResult: requeueResultForRecovery }
            : {}),
          ...(failureResult ? { failedResult: failureResult } : {}),
        });
        if (disposition === 'stale') {
          continue;
        }
        if (disposition === 'failed') {
          const articleId =
            typeof jobPayload.articleId === 'string' && jobPayload.articleId
              ? jobPayload.articleId
              : undefined;
          if (job.type === ARTICLE_CRAWL_JOB_TYPE && articleId) {
            exhaustedCrawlArticleIds.push(articleId);
          }
          if (!ignoreLease) {
            const deliveryId =
              getWebhookDeliveryPayloadId(job.type, jobPayload) || undefined;
            let webhookId =
              typeof jobPayload.webhookId === 'string' && jobPayload.webhookId
                ? jobPayload.webhookId
                : undefined;
            let event: string | undefined;
            let target: string | undefined;
            if (job.type === WEBHOOK_DELIVER_JOB_TYPE) {
              const deliveryMeta = deliveryId
                ? (db
                    .prepare(
                      `SELECT d.webhook_id, d.event_type, w.url
                       FROM webhook_deliveries d
                       LEFT JOIN webhooks w ON w.id = d.webhook_id
                       WHERE d.id = ?`,
                    )
                    .get(deliveryId) as
                    | {
                        webhook_id: string | null;
                        event_type: string | null;
                        url: string | null;
                      }
                    | undefined)
                : undefined;
              webhookId = deliveryMeta?.webhook_id || webhookId;
              event = deliveryMeta?.event_type || undefined;
              let hookUrl = deliveryMeta?.url || undefined;
              if (!hookUrl && webhookId) {
                const hookRow = db
                  .prepare('SELECT url FROM webhooks WHERE id = ?')
                  .get(webhookId) as { url?: string | null } | undefined;
                hookUrl = hookRow?.url || undefined;
              }
              if (hookUrl) {
                try {
                  target = new URL(hookUrl).origin;
                } catch {
                  target = 'invalid-webhook-url';
                }
              }
            }
            exhaustedLeaseFailures.push({
              jobId: job.id,
              jobType: job.type,
              attempts,
              message,
              ...(feedId ? { feedId } : {}),
              ...(articleId ? { articleId } : {}),
              ...(webhookId ? { webhookId } : {}),
              ...(deliveryId ? { deliveryId } : {}),
              ...(target ? { target } : {}),
              ...(event ? { event } : {}),
            });
          }
          jobsFailed += 1;
        } else {
          if (disposition === 'superseded' && feedId) {
            supersededFeeds.add(feedId);
          }
          jobsRequeued += 1;
        }
      }

      return {
        jobsRequeued,
        jobsFailed,
        fetchLogsRecovered: staleFetchLogs.length,
        exhaustedCrawlArticleIds,
        exhaustedLeaseFailures,
      };
    })
    .immediate();

  for (const failure of recovered.exhaustedLeaseFailures) {
    const err = new Error(failure.message);
    if (failure.jobType === WEBHOOK_DELIVER_JOB_TYPE) {
      recordAppError({
        source: 'webhooks',
        error: err,
        details: {
          ...(failure.webhookId ? { webhookId: failure.webhookId } : {}),
          ...(failure.deliveryId ? { deliveryId: failure.deliveryId } : {}),
          ...(failure.target ? { target: failure.target } : {}),
          ...(failure.event ? { event: failure.event } : {}),
          attempt: failure.attempts,
        },
      });
    }
    recordAppError({
      source: 'jobs.worker',
      error: err,
      details: {
        jobId: failure.jobId,
        jobType: failure.jobType,
        attempts: failure.attempts,
        disposition: 'failed',
        ...(failure.feedId ? { feedId: failure.feedId } : {}),
        ...(failure.articleId ? { articleId: failure.articleId } : {}),
        ...(failure.webhookId ? { webhookId: failure.webhookId } : {}),
        ...(failure.deliveryId ? { deliveryId: failure.deliveryId } : {}),
      },
    });
  }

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
  jevBudget: number;
  webhookBudget: number;
  feedProcessed: number;
  crawlProcessed: number;
  scoringProcessed: number;
  jevProcessed: number;
  webhookProcessed: number;
  crawlProcessedByFeed: Map<string, number>;
  allowedTypes: Set<string> | null;
  targetedFeedJobIds: Set<string>;
  pendingFollowUpJobIds: Set<string>;
  reservedFollowUpJobIds: Set<string>;
  initialPinnedNow: number | null;
  pinnedNow: number | null;
  nowFloor: number;
  startedAtWallClock: number;
  dirtyBackfill: boolean;
  draining: boolean;
  onParkCallbacks: Set<() => void>;
  wake?: () => void;
};
let runControl: JobRunControl | null = null;

export function registerPendingFeedFollowUpJobs(
  jobIds: Iterable<string>,
): void {
  if (!runControl) return;
  for (const jobId of jobIds) {
    if (jobId) {
      runControl.pendingFollowUpJobIds.add(jobId);
    }
  }
}

function readUnexpiredFailedFeedRetryAt(
  db: DbConnection,
  feedId: string,
  now: number,
): number | undefined {
  const row = db
    .prepare(
      `
        SELECT MAX(
          CASE
            WHEN json_valid(result) = 1
            THEN CAST(json_extract(result, '$.retryAt') AS INTEGER)
          END
        ) AS max_retry_at
        FROM jobs
        WHERE type = ?
          AND status = 'failed'
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.feedId') END = ?
          AND COALESCE(
                CASE WHEN json_valid(result) = 1
                     THEN json_extract(result, '$.permanent') END,
                0
              ) != 1
          AND COALESCE(
                CASE WHEN json_valid(result) = 1
                     THEN json_extract(result, '$.reason') END,
                ''
              ) != 'superseded'
          AND COALESCE(
                CASE WHEN json_valid(result) = 1
                     THEN CAST(json_extract(result, '$.retryAt') AS INTEGER) END,
                0
              ) > ?
      `,
    )
    .get(FEED_FETCH_JOB_TYPE, feedId, now) as
    { max_retry_at: number | null } | undefined;
  return parseRetryAt(row?.max_retry_at ?? undefined);
}

function supersedeFailedFeedRetryFloors(
  db: DbConnection,
  feedId: string,
  now: number,
): void {
  db.prepare(
    `
      UPDATE jobs
      SET result = CASE
            WHEN json_valid(result) = 1
            THEN json_set(result, '$.reason', 'superseded')
            ELSE '{"reason":"superseded"}'
          END
      WHERE type = ?
        AND status = 'failed'
        AND CASE WHEN json_valid(payload) = 1
                 THEN json_extract(payload, '$.feedId') END = ?
        AND COALESCE(
              CASE WHEN json_valid(result) = 1
                   THEN CAST(json_extract(result, '$.retryAt') AS INTEGER) END,
              0
            ) > ?
    `,
  ).run(FEED_FETCH_JOB_TYPE, feedId, now);
}

function readUnexpiredFailedFeedRetryAtBatch(
  db: DbConnection,
  feedIds: string[],
  now: number,
): Map<string, number> {
  const retryFloorByFeedId = new Map<string, number>();
  for (
    let offset = 0;
    offset < feedIds.length;
    offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
  ) {
    const chunk = feedIds.slice(
      offset,
      offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE,
    );
    const rows = db
      .prepare(
        `
          SELECT CASE WHEN json_valid(j.payload) = 1
                      THEN json_extract(j.payload, '$.feedId') END AS feed_id,
                 MAX(
                   CASE
                     WHEN json_valid(j.result) = 1
                     THEN CAST(json_extract(j.result, '$.retryAt') AS INTEGER)
                   END
                 ) AS max_retry_at
          FROM json_each(?) je
          CROSS JOIN jobs j
            ON j.type = ?
           AND j.status = 'failed'
           AND CASE WHEN json_valid(j.payload) = 1
                    THEN json_extract(j.payload, '$.feedId') END = +je.value
          WHERE COALESCE(
                  CASE WHEN json_valid(j.result) = 1
                       THEN json_extract(j.result, '$.permanent') END,
                  0
                ) != 1
            AND COALESCE(
                  CASE WHEN json_valid(j.result) = 1
                       THEN json_extract(j.result, '$.reason') END,
                  ''
                ) != 'superseded'
            AND COALESCE(
                  CASE WHEN json_valid(j.result) = 1
                       THEN CAST(json_extract(j.result, '$.retryAt') AS INTEGER) END,
                  0
                ) > ?
          GROUP BY feed_id
        `,
      )
      .all(JSON.stringify(chunk), FEED_FETCH_JOB_TYPE, now) as Array<{
      feed_id: string | null;
      max_retry_at: number | null;
    }>;
    for (const row of rows) {
      if (!row.feed_id) continue;
      const retryAt = parseRetryAt(row.max_retry_at ?? undefined);
      if (retryAt !== undefined && retryAt > now) {
        const merged = mergeRetryAt(
          retryFloorByFeedId.get(row.feed_id),
          retryAt,
        );
        if (merged !== undefined) {
          retryFloorByFeedId.set(row.feed_id, merged);
        }
      }
    }
  }
  return retryFloorByFeedId;
}

function supersedeFailedFeedRetryFloorsBatch(
  db: DbConnection,
  feedIds: string[],
  now: number,
): void {
  for (
    let offset = 0;
    offset < feedIds.length;
    offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
  ) {
    const chunk = feedIds.slice(
      offset,
      offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE,
    );
    db.prepare(
      `
        UPDATE jobs
        SET result = CASE
              WHEN json_valid(result) = 1
              THEN json_set(result, '$.reason', 'superseded')
              ELSE '{"reason":"superseded"}'
            END
        WHERE rowid IN (
          SELECT j.rowid
          FROM json_each(?) je
          CROSS JOIN jobs j
            ON j.type = ?
           AND j.status = 'failed'
           AND CASE WHEN json_valid(j.payload) = 1
                    THEN json_extract(j.payload, '$.feedId') END = +je.value
          WHERE COALESCE(
                  CASE WHEN json_valid(j.result) = 1
                       THEN CAST(json_extract(j.result, '$.retryAt') AS INTEGER) END,
                  0
                ) > ?
        )
      `,
    ).run(JSON.stringify(chunk), FEED_FETCH_JOB_TYPE, now);
  }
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
  const rawScheduledAt =
    options.scheduledAt === undefined ? now : options.scheduledAt;
  const scheduledAt =
    rawScheduledAt === null
      ? null
      : (capAiTimestamp(type, rawScheduledAt, now) ?? rawScheduledAt);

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
    const forceRefresh =
      feedPayload?.force === true || crawlPayload?.force === true;
    const forceArticleCrawl = crawlPayload?.forceOverwrite === true;
    const urgentCrawl =
      crawlPayload?.interactive === true || crawlPayload?.force === true;
    const interactiveAi = aiPayload?.interactive === true;
    const supersedeProcessing = feedPayload?.supersedeProcessing === true;
    const resetAttempts = options.resetAttempts === true || supersedeProcessing;
    const explicitJevRefresh = type === JEV_PROCESS_JOB_TYPE;
    if (type === FEED_FETCH_JOB_TYPE && supersedeProcessing) {
      supersedeFailedFeedRetryFloors(db, value, now);
    }
    const failedFeedRetryFloor =
      type === FEED_FETCH_JOB_TYPE && !supersedeProcessing
        ? readUnexpiredFailedFeedRetryAt(db, value, now)
        : undefined;
    const existingProcessing = readActiveJobByStatus(
      type,
      key,
      value,
      'processing',
    );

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
          : mergeRetryAt(existingQueued.result.retryAt, failedFeedRetryFloor);
        const boundedRetryFloor = capAiTimestamp(type, rawRetryFloor, now);
        const existingSchedule =
          existingQueued.scheduledAt == null
            ? scheduledAt
            : (capAiTimestamp(type, existingQueued.scheduledAt, now) ??
              existingQueued.scheduledAt);
        const nextScheduledAt = Math.max(
          Math.min(existingSchedule, scheduledAt),
          boundedRetryFloor ?? 0,
        );
        const nextPayload: Record<string, unknown> = {
          ...existingQueued.payload,
        };
        if (forceRefresh) nextPayload.force = true;
        if (crawlPayload?.interactive === true || interactiveAi) {
          nextPayload.interactive = true;
        }
        if (supersedeProcessing) nextPayload.supersedeProcessing = true;
        if (forceArticleCrawl) nextPayload.forceOverwrite = true;
        if (explicitJevRefresh) delete nextPayload.backfill;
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
      } else if (
        failedFeedRetryFloor !== undefined &&
        (existingQueued.scheduledAt ?? 0) < failedFeedRetryFloor
      ) {
        const nextResult: Record<string, unknown> = {
          ...existingQueued.result,
          retryAt: failedFeedRetryFloor,
        };
        db.prepare(
          `
            UPDATE jobs
            SET scheduled_at = MAX(COALESCE(scheduled_at, 0), ?),
                result = ?
            WHERE id = ? AND status = 'queued'
          `,
        ).run(
          failedFeedRetryFloor,
          JSON.stringify(nextResult),
          existingQueued.id,
        );
      } else if (isAiCooldownJobType(type)) {
        const maxScheduledAt = now + MAX_RETRY_DELAY_MS;
        if (
          (existingQueued.scheduledAt !== null &&
            existingQueued.scheduledAt > maxScheduledAt) ||
          (parseRetryAt(existingQueued.result.retryAt) ?? 0) > maxScheduledAt
        ) {
          db.prepare(
            `
              UPDATE jobs
              SET scheduled_at = MIN(scheduled_at, ?),
                  result = CASE
                    WHEN json_valid(result) = 1
                      AND CAST(COALESCE(json_extract(result, '$.retryAt'), 0) AS INTEGER) > ?
                    THEN json_set(result, '$.retryAt', ?)
                    ELSE result
                  END
              WHERE id = ? AND status = 'queued'
            `,
          ).run(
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
        type === FEED_FETCH_JOB_TYPE &&
        existingProcessing &&
        (forceRefresh || supersedeProcessing)
      ) {
        queuedBehindProcessing = true;
      }
      return readJob(existingQueued.id) || existingQueued;
    }

    if (existingProcessing) {
      const existingForced =
        type === FEED_FETCH_JOB_TYPE &&
        isForcedFeedPayload(existingProcessing.payload);
      const canFollowUpProcessing =
        (type === FEED_FETCH_JOB_TYPE &&
          (supersedeProcessing ||
            (feedPayload?.force === true && !existingForced))) ||
        (type === ARTICLE_CRAWL_JOB_TYPE && forceArticleCrawl);
      if (!canFollowUpProcessing) {
        return existingProcessing;
      }
      queuedBehindProcessing = true;
    }

    const processingRetryAt =
      type === FEED_FETCH_JOB_TYPE && !supersedeProcessing && existingProcessing
        ? parseRetryAt(existingProcessing.result.retryAt)
        : undefined;
    const activeProcessingRetryFloor =
      processingRetryAt !== undefined && processingRetryAt > now
        ? processingRetryAt
        : undefined;
    const insertRetryFloor = capAiTimestamp(
      type,
      mergeRetryAt(failedFeedRetryFloor, activeProcessingRetryFloor),
      now,
    );
    const effectiveInsertScheduledAt =
      scheduledAt === null
        ? (insertRetryFloor ?? null)
        : Math.max(scheduledAt, insertRetryFloor ?? 0);

    return insertQueuedJobRecord(db, {
      id: options.id,
      type,
      payload,
      maxAttempts,
      scheduledAt: effectiveInsertScheduledAt,
      ...(insertRetryFloor !== undefined
        ? { result: { retryAt: insertRetryFloor } }
        : {}),
      now,
    });
  });

  const queuedJob = enqueueTx.immediate();
  if (queuedBehindProcessing && type === FEED_FETCH_JOB_TYPE && runControl) {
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
      ...(options.force ? { force: true } : {}),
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

export function enqueueFeedFetchBatch(
  feedIds: string[],
  options: {
    force?: boolean;
    supersedeProcessing?: boolean;
    now?: number;
    resetAttempts?: boolean;
    db?: DbConnection;
  } = {},
): number {
  const uniqueFeedIds = [...new Set(feedIds.filter(Boolean))];
  if (uniqueFeedIds.length === 0) return 0;

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const maxAttempts = DEFAULT_FEED_FETCH_MAX_ATTEMPTS;
  const forceRefresh = options.force === true;
  const supersedeProcessing = options.supersedeProcessing === true;
  const resetAttempts = options.resetAttempts === true || supersedeProcessing;
  const pendingFollowUpIds: string[] = [];

  const runBatch = (): number => {
    if (supersedeProcessing) {
      supersedeFailedFeedRetryFloorsBatch(db, uniqueFeedIds, now);
    }
    const failedRetryFloorByFeedId = !supersedeProcessing
      ? readUnexpiredFailedFeedRetryAtBatch(db, uniqueFeedIds, now)
      : new Map<string, number>();

    type ActiveFeedJobRow = {
      id: string;
      status: string;
      payload: string | null;
      result: string | null;
      scheduled_at: number | null;
      feed_id: string | null;
    };
    const firstQueuedByFeedId = new Map<string, ActiveFeedJobRow>();
    const firstProcessingByFeedId = new Map<string, ActiveFeedJobRow>();

    for (
      let offset = 0;
      offset < uniqueFeedIds.length;
      offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
    ) {
      const chunk = uniqueFeedIds.slice(
        offset,
        offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE,
      );
      const activeRows = db
        .prepare(
          `
            SELECT j.id, j.status, j.payload, j.result, j.scheduled_at,
                   CASE WHEN json_valid(j.payload) = 1
                        THEN json_extract(j.payload, '$.feedId') END AS feed_id
            FROM json_each(?) je
            CROSS JOIN jobs j
              ON j.type = ?
             AND j.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(j.payload) = 1
                      THEN json_extract(j.payload, '$.feedId') END = +je.value
            ORDER BY j.created_at ASC, j.id ASC
          `,
        )
        .all(JSON.stringify(chunk), FEED_FETCH_JOB_TYPE) as ActiveFeedJobRow[];

      for (const row of activeRows) {
        if (!row.feed_id) continue;
        if (row.status === 'queued' && !firstQueuedByFeedId.has(row.feed_id)) {
          firstQueuedByFeedId.set(row.feed_id, row);
        } else if (
          row.status === 'processing' &&
          !firstProcessingByFeedId.has(row.feed_id)
        ) {
          firstProcessingByFeedId.set(row.feed_id, row);
        }
      }
    }

    const queuedUpdates: Array<{
      id: string;
      scheduledAt: number;
      resetAttempts: number;
      maxAttempts: number;
      payload: string;
      result: string;
    }> = [];
    const queuedFloorUpdates: Array<{
      id: string;
      scheduledAt: number;
      result: string;
    }> = [];
    const inserts: Array<{
      id: string;
      payload: FeedFetchJobPayload;
      scheduledAt: number;
      result: string;
    }> = [];

    for (const feedId of uniqueFeedIds) {
      const failedFeedRetryFloor = failedRetryFloorByFeedId.get(feedId);
      const existingProcessing = firstProcessingByFeedId.get(feedId);
      const existingQueued = firstQueuedByFeedId.get(feedId);

      if (existingQueued) {
        if (forceRefresh || supersedeProcessing || resetAttempts) {
          const parsedPayload = parseJsonObject(existingQueued.payload);
          const parsedResult = parseJsonObject(existingQueued.result);
          const rawRetryFloor = supersedeProcessing
            ? undefined
            : mergeRetryAt(parsedResult.retryAt, failedFeedRetryFloor);
          const existingSchedule =
            existingQueued.scheduled_at == null
              ? now
              : Number(existingQueued.scheduled_at);
          const nextScheduledAt = Math.max(
            Math.min(existingSchedule, now),
            rawRetryFloor ?? 0,
          );
          const nextPayload: Record<string, unknown> = { ...parsedPayload };
          if (forceRefresh) nextPayload.force = true;
          if (supersedeProcessing) nextPayload.supersedeProcessing = true;
          const nextResult: Record<string, unknown> = { ...parsedResult };
          if (supersedeProcessing) {
            delete nextResult.retryAt;
          } else if (rawRetryFloor !== undefined) {
            nextResult.retryAt = rawRetryFloor;
          }
          queuedUpdates.push({
            id: existingQueued.id,
            scheduledAt: nextScheduledAt,
            resetAttempts: resetAttempts ? 1 : 0,
            maxAttempts,
            payload: JSON.stringify(nextPayload),
            result: JSON.stringify(nextResult),
          });
        } else if (
          failedFeedRetryFloor !== undefined &&
          (existingQueued.scheduled_at == null
            ? 0
            : Number(existingQueued.scheduled_at)) < failedFeedRetryFloor
        ) {
          const parsedResult = parseJsonObject(existingQueued.result);
          const nextRetryFloor =
            mergeRetryAt(parsedResult.retryAt, failedFeedRetryFloor) ??
            failedFeedRetryFloor;
          const nextResult: Record<string, unknown> = {
            ...parsedResult,
            retryAt: nextRetryFloor,
          };
          queuedFloorUpdates.push({
            id: existingQueued.id,
            scheduledAt: nextRetryFloor,
            result: JSON.stringify(nextResult),
          });
        }
        if (existingProcessing && (forceRefresh || supersedeProcessing)) {
          pendingFollowUpIds.push(existingQueued.id);
        }
        continue;
      }

      if (existingProcessing) {
        const existingForced = isForcedFeedPayload(
          parseJsonObject(existingProcessing.payload),
        );
        const canFollowUpProcessing =
          supersedeProcessing || (forceRefresh && !existingForced);
        if (!canFollowUpProcessing) {
          continue;
        }
      }

      const processingRetryAt =
        !supersedeProcessing && existingProcessing
          ? parseRetryAt(parseJsonObject(existingProcessing.result).retryAt)
          : undefined;
      const activeProcessingRetryFloor =
        processingRetryAt !== undefined && processingRetryAt > now
          ? processingRetryAt
          : undefined;
      const insertRetryFloor = !supersedeProcessing
        ? mergeRetryAt(failedFeedRetryFloor, activeProcessingRetryFloor)
        : undefined;
      const effectiveInsertScheduledAt = Math.max(now, insertRetryFloor ?? 0);
      const insertResult =
        insertRetryFloor !== undefined
          ? JSON.stringify({ retryAt: insertRetryFloor })
          : '{}';

      const jobId = crypto.randomUUID();
      if (existingProcessing) {
        pendingFollowUpIds.push(jobId);
      }
      inserts.push({
        id: jobId,
        payload: {
          feedId,
          ...(forceRefresh ? { force: true } : {}),
          ...(supersedeProcessing ? { supersedeProcessing: true } : {}),
        },
        scheduledAt: effectiveInsertScheduledAt,
        result: insertResult,
      });
    }

    for (
      let offset = 0;
      offset < queuedUpdates.length;
      offset += BATCH_JOB_INSERT_CHUNK_SIZE
    ) {
      const chunk = queuedUpdates.slice(
        offset,
        offset + BATCH_JOB_INSERT_CHUNK_SIZE,
      );
      db.prepare(
        `
          UPDATE jobs
          SET scheduled_at = CAST(json_extract(u.value, '$.scheduledAt') AS INTEGER),
              attempts = CASE WHEN CAST(json_extract(u.value, '$.resetAttempts') AS INTEGER) = 1 THEN 0 ELSE attempts END,
              max_attempts = MAX(max_attempts, CAST(json_extract(u.value, '$.maxAttempts') AS INTEGER)),
              error_message = '',
              payload = json_extract(u.value, '$.payload'),
              result = json_extract(u.value, '$.result')
          FROM json_each(?) AS u
          WHERE jobs.id = json_extract(u.value, '$.id')
            AND +jobs.status = 'queued'
        `,
      ).run(JSON.stringify(chunk));
    }

    for (
      let offset = 0;
      offset < queuedFloorUpdates.length;
      offset += BATCH_JOB_INSERT_CHUNK_SIZE
    ) {
      const chunk = queuedFloorUpdates.slice(
        offset,
        offset + BATCH_JOB_INSERT_CHUNK_SIZE,
      );
      db.prepare(
        `
          UPDATE jobs
          SET scheduled_at = MAX(
                COALESCE(scheduled_at, 0),
                CAST(json_extract(u.value, '$.scheduledAt') AS INTEGER)
              ),
              result = json_extract(u.value, '$.result')
          FROM json_each(?) AS u
          WHERE jobs.id = json_extract(u.value, '$.id')
            AND +jobs.status = 'queued'
        `,
      ).run(JSON.stringify(chunk));
    }

    for (
      let offset = 0;
      offset < inserts.length;
      offset += BATCH_JOB_INSERT_CHUNK_SIZE
    ) {
      const chunk = inserts.slice(offset, offset + BATCH_JOB_INSERT_CHUNK_SIZE);
      const valuesSql = chunk
        .map(() => "(?, ?, 'queued', ?, ?, '', 0, ?, ?, ?)")
        .join(', ');
      const params: Array<string | number> = [];
      for (const entry of chunk) {
        params.push(
          entry.id,
          FEED_FETCH_JOB_TYPE,
          JSON.stringify(entry.payload),
          entry.result,
          maxAttempts,
          entry.scheduledAt,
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

    return uniqueFeedIds.length;
  };

  const count = db.inTransaction
    ? runBatch()
    : db.transaction(runBatch).immediate();
  if (pendingFollowUpIds.length > 0 && runControl) {
    for (const jobId of pendingFollowUpIds) {
      runControl.pendingFollowUpJobIds.add(jobId);
    }
  }
  return count;
}

export function supersedeWebhookDeliveryJobs(
  filter: { deliveryId?: string; webhookId?: string },
  options: {
    supersededBy?: string;
    now?: number;
    excludeReplay?: boolean;
    preserveQueuedRecord?: boolean;
  } = {},
): number {
  if (!filter.deliveryId && !filter.webhookId) return 0;
  const db = getDb();
  const now = options.now ?? Date.now();
  const supersededBy = options.supersededBy ?? 'superseded';

  const runSupersede = (): number => {
    const clauses = ['type = ?', "status IN ('queued', 'processing')"];
    const params: Array<string | number> = [WEBHOOK_DELIVER_JOB_TYPE];
    if (filter.deliveryId) {
      clauses.push(
        "CASE WHEN json_valid(payload) = 1 THEN json_extract(payload, '$.deliveryId') END = ?",
      );
      params.push(filter.deliveryId);
    }
    if (filter.webhookId) {
      clauses.push(
        "CASE WHEN json_valid(payload) = 1 THEN json_extract(payload, '$.webhookId') END = ?",
      );
      params.push(filter.webhookId);
    }
    if (options.excludeReplay) {
      clauses.push(
        "COALESCE(CASE WHEN json_valid(payload) = 1 THEN json_extract(payload, '$.replay') END, 0) != 1",
      );
    }

    const activeRows = db
      .prepare(
        `SELECT id, status, result FROM jobs WHERE ${clauses.join(' AND ')}`,
      )
      .all(...params) as Array<{
      id: string;
      status: string;
      result: string | null;
    }>;
    if (activeRows.length === 0) return 0;

    let changes = 0;
    const deleteQueued = db.prepare(
      "DELETE FROM jobs WHERE id = ? AND status = 'queued'",
    );

    for (const row of activeRows) {
      activeJobLeaseTokens.delete(row.id);
      let mergedResult: Record<string, unknown> = { supersededBy };
      if (row.result) {
        try {
          const parsed = JSON.parse(row.result) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            mergedResult = {
              ...(parsed as Record<string, unknown>),
              supersededBy,
            };
          }
        } catch {
          // Ignore malformed job result JSON
        }
      }
      if (row.status === 'queued') {
        if (options.preserveQueuedRecord) {
          if (markJobCompleted(db, row.id, 'queued', mergedResult, now)) {
            changes += 1;
          }
        } else {
          changes += deleteQueued.run(row.id).changes;
        }
      } else if (
        markJobCompleted(db, row.id, 'processing', mergedResult, now)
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
    id?: string;
    now?: number;
    maxAttempts?: number;
    scheduledAt?: number | null;
    allowDisabled?: boolean;
  } = {},
): JobRecord {
  const db = getDb();
  const now = options.now ?? Date.now();
  const maxAttempts =
    options.maxAttempts ?? DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS;
  const scheduledAt =
    options.scheduledAt === undefined ? now : options.scheduledAt;

  const runEnqueueReplay = (): JobRecord => {
    const id = options.id ?? crypto.randomUUID();
    supersedeWebhookDeliveryJobs({ deliveryId }, { supersededBy: id, now });
    return insertQueuedJobRecord(db, {
      id,
      type: WEBHOOK_DELIVER_JOB_TYPE,
      payload: {
        deliveryId,
        webhookId,
        ...(options.allowDisabled === true ? { replay: true } : {}),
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
    id?: string;
    replay?: boolean;
    now?: number;
    maxAttempts?: number;
    scheduledAt?: number | null;
  } = {},
): JobRecord {
  if (options.replay) {
    return enqueueWebhookReplayJob(deliveryId, webhookId, {
      id: options.id,
      now: options.now,
      maxAttempts: options.maxAttempts,
      scheduledAt: options.scheduledAt,
      allowDisabled: true,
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
      id: options.id,
      now: options.now,
      maxAttempts: options.maxAttempts ?? DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
      scheduledAt: options.scheduledAt,
    },
  );
}

export function enqueueWebhookDeliveriesBatch(
  items: ReadonlyArray<{
    deliveryId: string;
    webhookId: string;
    id?: string;
  }>,
  options: {
    now: number;
    maxAttempts?: number;
    scheduledAt?: number | null;
  },
  db: DbConnection = getDb(),
): string[] {
  if (items.length === 0) return [];
  const maxAttempts =
    options.maxAttempts ?? DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS;
  const scheduledAt =
    options.scheduledAt === undefined ? options.now : options.scheduledAt;

  const activeJobIdByDeliveryId = new Map<string, string>();
  const hasAnyActiveWebhookJob = Boolean(
    db
      .prepare(
        `SELECT 1 FROM jobs
         WHERE type = ?
           AND status IN ('queued', 'processing')
         LIMIT 1`,
      )
      .get(WEBHOOK_DELIVER_JOB_TYPE),
  );
  if (hasAnyActiveWebhookJob) {
    const uniqueDeliveryIds = [
      ...new Set(items.map((item) => item.deliveryId)),
    ];
    const lookupChunkSize = 400;
    for (
      let offset = 0;
      offset < uniqueDeliveryIds.length;
      offset += lookupChunkSize
    ) {
      const chunk = uniqueDeliveryIds.slice(offset, offset + lookupChunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const activeRows = db
        .prepare(
          `SELECT
             id,
             status,
             CASE WHEN json_valid(payload) = 1
                  THEN json_extract(payload, '$.deliveryId') END AS delivery_id
           FROM jobs
           WHERE type = ?
             AND status IN ('queued', 'processing')
             AND CASE WHEN json_valid(payload) = 1
                      THEN json_extract(payload, '$.deliveryId') END IN (${placeholders})
           ORDER BY
             CASE WHEN status = 'queued' THEN 0 ELSE 1 END ASC,
             created_at ASC,
             id ASC`,
        )
        .all(WEBHOOK_DELIVER_JOB_TYPE, ...chunk) as Array<{
        id: string;
        status: string;
        delivery_id: string | null;
      }>;
      for (const row of activeRows) {
        if (
          typeof row.delivery_id === 'string' &&
          !activeJobIdByDeliveryId.has(row.delivery_id)
        ) {
          activeJobIdByDeliveryId.set(row.delivery_id, row.id);
        }
      }
    }
  }

  const resolvedJobIds: string[] = new Array(items.length);
  const toInsert: Array<{ jobId: string; payloadJson: string }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const existingId = activeJobIdByDeliveryId.get(item.deliveryId);
    if (existingId) {
      resolvedJobIds[i] = existingId;
      continue;
    }
    const jobId = item.id ?? crypto.randomUUID();
    resolvedJobIds[i] = jobId;
    activeJobIdByDeliveryId.set(item.deliveryId, jobId);
    toInsert.push({
      jobId,
      payloadJson: JSON.stringify({
        deliveryId: item.deliveryId,
        webhookId: item.webhookId,
      }),
    });
  }

  const insertChunkSize = 250;
  const singleRowSql = "(?, ?, 'queued', ?, '{}', '', 0, ?, ?, ?)";
  let fullChunkStmt: Database.Statement<unknown[]> | null = null;
  for (let offset = 0; offset < toInsert.length; offset += insertChunkSize) {
    const chunk = toInsert.slice(offset, offset + insertChunkSize);
    const params: Array<string | number | null> = [];
    for (const row of chunk) {
      params.push(
        row.jobId,
        WEBHOOK_DELIVER_JOB_TYPE,
        row.payloadJson,
        maxAttempts,
        scheduledAt,
        options.now,
      );
    }
    if (chunk.length === insertChunkSize) {
      if (!fullChunkStmt) {
        const fullValuesSql = Array.from(
          { length: insertChunkSize },
          () => singleRowSql,
        ).join(', ');
        fullChunkStmt = db.prepare<unknown[]>(
          `INSERT INTO jobs (
            id, type, status, payload, result, error_message, attempts,
            max_attempts, scheduled_at, created_at
          ) VALUES ${fullValuesSql}`,
        );
      }
      fullChunkStmt.run(...params);
    } else {
      const valuesSql = chunk.map(() => singleRowSql).join(', ');
      db.prepare(
        `INSERT INTO jobs (
          id, type, status, payload, result, error_message, attempts,
          max_attempts, scheduled_at, created_at
        ) VALUES ${valuesSql}`,
      ).run(...params);
    }
  }

  return resolvedJobIds;
}

type ArticleFeedCrawlFields = {
  content: string | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  cleared_at: number | null;
  feed_enabled: number | null;
  feed_fetch_full_text: number | null;
  feed_css_selector: string | null;
  feed_remove_selector: string | null;
  feed_url_rewrite_rules: string | null;
  feed_use_proxy: number | null;
  feed_auth_username: string | null;
  feed_auth_password: string | null;
  feed_cookie_header: string | null;
  feed_custom_headers?: string | null;
  feed_poll_suspended_reason: string | null;
};

type SettledCrawlJobSummary = {
  status: string;
  payload: string | null;
  result: string | null;
  completed_at: number | null;
  created_at: number;
};

type SettledCrawlJobRow = SettledCrawlJobSummary & {
  id: string;
  article_id: string;
};

type SettledCrawlReuseUpdate = {
  id: string;
  payload: string;
  result: string;
  maxAttempts: number;
  scheduledAt: number;
};

type AiBackfillCandidateRow = {
  id: string;
  feed_id: string;
  title: string | null;
  author: string | null;
  categories: string | null;
  summary: string | null;
  content: string | null;
  hidden: number | null;
  saved: number | null;
  metadata_id: string | null;
  metadata_created_at: number | null;
  analysis_status: string | null;
  processed_at: number | null;
};

type AiArticleEligibilityRow = {
  id: string;
  feed_id: string;
  read: number | null;
  saved: number | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  cleared_at: number | null;
  feed_enabled: number | null;
};

function normalizeUniqueArticleIds(articleIds: readonly string[]): string[] {
  return [...new Set(articleIds)].filter(Boolean);
}

function runArticleBatchTransaction(
  articleIds: readonly string[],
  options: { now?: number; db?: Database.Database },
  fn: (ctx: {
    uniqueIds: string[];
    db: Database.Database;
    now: number;
  }) => number,
): number {
  const uniqueIds = normalizeUniqueArticleIds(articleIds);
  if (!uniqueIds.length) return 0;
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const runBatch = () => fn({ uniqueIds, db, now });
  return db.inTransaction ? runBatch() : db.transaction(runBatch).immediate();
}

function forEachChunk<T>(
  items: readonly T[],
  chunkSize: number,
  callback: (chunk: T[]) => void,
): void {
  for (let offset = 0; offset < items.length; offset += chunkSize) {
    callback(items.slice(offset, offset + chunkSize));
  }
}

function appendGroupedRow<T>(map: Map<string, T[]>, key: string, row: T): void {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(row);
}

function isSkippedCompletedCrawlJob(
  row: Pick<SettledCrawlJobSummary, 'status' | 'result'>,
): boolean {
  return (
    row.status === 'completed' &&
    parseJsonObject(row.result).status === 'skipped'
  );
}

function isSettledArticleCrawlBlockedByCooldown(
  latestSettled: SettledCrawlJobSummary,
  settings: CrawlExtractionSettings,
  now: number,
): boolean {
  if (!doesCrawlPayloadMatchSettings(latestSettled.payload, settings)) {
    return false;
  }
  const parsedResult = parseJsonObject(latestSettled.result);
  if (latestSettled.status === 'completed') {
    return parsedResult.status !== 'skipped';
  }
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

function buildBaseArticleCrawlPayload(
  articleId: string,
  feedId: string | undefined,
  settings: CrawlExtractionSettings,
): ArticleCrawlJobPayload {
  return {
    articleId,
    ...(feedId ? { feedId } : {}),
    cssSelector: settings.cssSelector,
    removeSelector: settings.removeSelector,
    urlRewriteRules: settings.urlRewriteRules,
    useProxy: settings.useProxy,
    ...(settings.authFingerprint
      ? { authFingerprint: settings.authFingerprint }
      : {}),
  };
}

function deleteSettledJobsByIds(
  db: DbConnection,
  ids: readonly string[],
  chunkSize = BATCH_ARTICLE_SELECT_CHUNK_SIZE,
): void {
  if (ids.length === 0) return;
  const stmt = db.prepare(
    `DELETE FROM jobs WHERE id IN (SELECT value FROM json_each(?)) AND +status IN ('completed', 'failed')`,
  );
  forEachChunk(ids, chunkSize, (chunk) => {
    stmt.run(JSON.stringify(chunk));
  });
}

function buildSettledCrawlReuseUpdate(params: {
  reusable: { id: string; result: string | null };
  payload: ArticleCrawlJobPayload;
  desiredSchedule: number;
  now: number;
  preserveRetryFloor: boolean;
  maxAttempts?: number;
}): SettledCrawlReuseUpdate {
  const retryFloor = params.preserveRetryFloor
    ? (parseRetryAt(parseJsonObject(params.reusable.result).retryAt) ?? 0)
    : 0;
  const effectiveScheduledAt = Math.max(params.desiredSchedule, retryFloor);
  const nextResult =
    retryFloor > params.now ? JSON.stringify({ retryAt: retryFloor }) : '{}';
  return {
    id: params.reusable.id,
    payload: JSON.stringify(params.payload),
    result: nextResult,
    maxAttempts: params.maxAttempts ?? DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
    scheduledAt: effectiveScheduledAt,
  };
}

function requeueSettledCrawlJobsBatch(
  db: DbConnection,
  reuses: readonly SettledCrawlReuseUpdate[],
  now: number,
): void {
  if (reuses.length === 0) return;
  const stmt = db.prepare(
    `
      UPDATE jobs
      SET status = 'queued',
          payload = json_extract(u.value, '$.payload'),
          result = json_extract(u.value, '$.result'),
          error_message = '',
          attempts = 0,
          max_attempts = CAST(json_extract(u.value, '$.maxAttempts') AS INTEGER),
          scheduled_at = CAST(json_extract(u.value, '$.scheduledAt') AS INTEGER),
          started_at = NULL,
          completed_at = NULL,
          created_at = ?
      FROM json_each(?) AS u
      WHERE jobs.id = json_extract(u.value, '$.id')
        AND +jobs.status IN ('completed', 'failed')
    `,
  );
  forEachChunk(reuses, BATCH_JOB_INSERT_CHUNK_SIZE, (chunk) => {
    stmt.run(now, JSON.stringify(chunk));
  });
}

function requeueFailedJobAndPruneSettled(
  db: DbConnection,
  params: {
    type: JobRecord['type'];
    jobId: string;
    articleId: string;
    payload: Record<string, unknown>;
    resultJson?: string;
    maxAttempts: number;
    scheduledAt: number;
    now: number;
  },
): number {
  const updated = db
    .prepare(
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
    )
    .run(
      JSON.stringify(params.payload),
      params.resultJson ?? '{}',
      params.maxAttempts,
      params.scheduledAt,
      params.now,
      params.jobId,
    );
  if (updated.changes === 0) return 0;
  db.prepare(
    `
      DELETE FROM jobs
      WHERE type = ?
        AND status IN ('completed', 'failed')
        AND id != ?
        AND CASE WHEN json_valid(payload) = 1
                 THEN json_extract(payload, '$.articleId') END = ?
    `,
  ).run(params.type, params.jobId, params.articleId);
  return updated.changes;
}

function classifyUnreadStubCrawlCandidate(
  entry: UnreadStubCrawlFeedEntry,
  settings: CrawlExtractionSettings,
  origin: ReturnType<typeof resolveArticleBodyOrigin>,
  hasSettledRows = false,
): {
  forceCandidate: boolean;
  reextractSelectorCandidate: boolean;
  reextractUnauthenticatedCandidate: boolean;
} {
  return {
    forceCandidate: Boolean(
      entry.force ||
      ((settings.cssSelector || settings.removeSelector) && origin === 'full'),
    ),
    reextractSelectorCandidate: Boolean(
      entry.reextractCrawledWithSelector &&
      (settings.cssSelector || settings.removeSelector) &&
      origin === 'crawled',
    ),
    reextractUnauthenticatedCandidate: Boolean(
      entry.reextractUnauthenticatedCrawls &&
      settings.authFingerprint &&
      (origin === 'crawled' || hasSettledRows),
    ),
  };
}

function loadAiArticleEligibilityRows(
  db: DbConnection,
  articleIds: readonly string[],
): AiArticleEligibilityRow[] {
  const rows: AiArticleEligibilityRow[] = [];
  forEachChunk(articleIds, BATCH_ARTICLE_SELECT_CHUNK_SIZE, (chunk) => {
    const chunkRows = db
      .prepare(
        `SELECT a.id, a.feed_id, a.read, a.saved, a.hidden, a.rejected, a.thumbs_down,
                a.cleared_at, f.enabled AS feed_enabled
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE a.id IN (${chunk.map(() => '?').join(', ')})`,
      )
      .all(...chunk) as AiArticleEligibilityRow[];
    rows.push(...chunkRows);
  });
  return rows;
}

function clearReadyAiMetadataErrors(
  db: DbConnection,
  articleIds: readonly string[],
): void {
  if (articleIds.length === 0) return;
  db.prepare(
    `UPDATE article_ai_metadata
     SET analysis_error = ''
     WHERE analysis_status = 'ready'
       AND COALESCE(analysis_error, '') != ''
       AND article_id IN (SELECT value FROM json_each(?))`,
  ).run(JSON.stringify(articleIds));
}

function compareFeedTurnCandidates(
  a: {
    priority: number;
    turn: { seq: number; lastTs: number };
    dueAt: number;
    row: { created_at: number; job_rowid: number };
  },
  b: {
    priority: number;
    turn: { seq: number; lastTs: number };
    dueAt: number;
    row: { created_at: number; job_rowid: number };
  },
): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.turn.seq !== b.turn.seq) return a.turn.seq - b.turn.seq;
  if (a.turn.lastTs !== b.turn.lastTs) {
    return a.turn.lastTs - b.turn.lastTs;
  }
  if (a.dueAt !== b.dueAt) return a.dueAt - b.dueAt;
  const createdDiff = Number(a.row.created_at) - Number(b.row.created_at);
  if (createdDiff !== 0) return createdDiff;
  return Number(a.row.job_rowid) - Number(b.row.job_rowid);
}

function settleCompletedJobLease(
  db: DbConnection,
  job: JobRecord,
  result: Record<string, unknown>,
  completedAt: number,
  upgraded: boolean,
): { settled: boolean; upgraded: boolean } {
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
  if (!completed) return { settled: false, upgraded: false };
  releaseJobLeaseToken(job);
  return { settled: true, upgraded };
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
          AND (
            status = 'failed'
            OR COALESCE(
              CASE WHEN json_valid(result) = 1
                   THEN json_extract(result, '$.status') END,
              ''
            ) != 'skipped'
          )
        ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
        LIMIT 1
      `,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, articleId) as
    SettledCrawlJobSummary | undefined;
  if (!latestSettled) return false;
  return isSettledArticleCrawlBlockedByCooldown(latestSettled, settings, now);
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
               COALESCE(a.read, 0) AS read,
               COALESCE(a.saved, 0) AS saved,
               COALESCE(a.thumbs_up, 0) AS thumbs_up,
               a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
               f.enabled AS feed_enabled,
               am.analysis_status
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
        read: number;
        saved: number;
        thumbs_up: number;
        hidden: number | null;
        rejected: number | null;
        thumbs_down: number | null;
        cleared_at: number | null;
        feed_enabled: number | null;
        analysis_status: string | null;
      }
    | undefined;

  if (!row) {
    return;
  }

  if (
    !row.feed_enabled ||
    row.cleared_at != null ||
    row.hidden ||
    row.rejected ||
    row.thumbs_down
  ) {
    settlePendingAiMetadataIfIneligibleForArticles([articleId], now, db);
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

  if (
    !row.read &&
    !row.saved &&
    !row.thumbs_up &&
    typeof preferencesMod.applyPreferenceModelToArticle === 'function'
  ) {
    preferencesMod.applyPreferenceModelToArticle(articleId, { db, now });
    const refreshed = db
      .prepare(
        'SELECT hidden, rejected, thumbs_down, cleared_at FROM articles WHERE id = ?',
      )
      .get(articleId) as
      | {
          hidden: number | null;
          rejected: number | null;
          thumbs_down: number | null;
          cleared_at: number | null;
        }
      | undefined;
    if (
      !refreshed ||
      refreshed.cleared_at != null ||
      refreshed.hidden ||
      refreshed.rejected ||
      refreshed.thumbs_down
    ) {
      db.prepare(
        `DELETE FROM jobs
         WHERE type IN (?, ?)
           AND status != 'processing'
           AND CASE WHEN json_valid(payload) = 1
                    THEN json_extract(payload, '$.articleId') END = ?`,
      ).run(AI_PROCESS_JOB_TYPE, JEV_PROCESS_JOB_TYPE, articleId);
      return;
    }
  }

  const activeAi = readActiveJob(AI_PROCESS_JOB_TYPE, 'articleId', articleId);
  if (activeAi) {
    return;
  }

  const aiConfigured = isAiProcessingConfigured();
  const canAnalyzeWithAi =
    aiConfigured && hasArticleAnalysisText(row.summary, row.content);

  if (canAnalyzeWithAi) {
    const hasPermanentTruncation = db
      .prepare(
        `
          SELECT 1
          FROM articles a
          LEFT JOIN article_ai_metadata am ON am.article_id = a.id
          WHERE a.id = ?
            AND ${sqlHasPermanentTruncationFailure('a', 'am')}
          LIMIT 1
        `,
      )
      .get(articleId);
    if (!hasPermanentTruncation) {
      const hasPendingOrStaleMeta = db
        .prepare(
          `
            SELECT 1
            FROM articles a
            JOIN article_ai_metadata am ON am.article_id = a.id
            WHERE a.id = ?
              AND (
                am.analysis_status = 'pending'
                OR (
                  am.analysis_status = 'ready'
                  AND am.processed_at IS NULL
                  AND NOT ${sqlArticleReadyRefreshTerminallyFailed('a', 'am', '+a.id')}
                )
              )
            LIMIT 1
          `,
        )
        .get(articleId);
      const alreadySettledAi = hasPendingOrStaleMeta
        ? undefined
        : db
            .prepare(
              `
                SELECT 1
                FROM articles a
                JOIN article_ai_metadata am ON am.article_id = a.id
                WHERE a.id = ?
                  AND (
                    (am.analysis_status = 'ready' AND am.processed_at IS NOT NULL)
                    OR ${sqlArticleReadyRefreshTerminallyFailed('a', 'am', '+a.id')}
                    OR am.analysis_status IN ('failed', 'skipped', 'completed')
                  )
                UNION ALL
                SELECT 1
                FROM articles a
                JOIN jobs ai_done
                  ON ai_done.type = ?
                 AND CASE WHEN json_valid(ai_done.payload) = 1
                          THEN json_extract(ai_done.payload, '$.articleId') END = +a.id
                WHERE a.id = ?
                  AND (
                    (
                      ai_done.status = 'failed'
                      AND (
                        ${sqlAiFailedJobMatchesCurrentRefresh('ai_done', 'a', '+a.id')}
                        OR ${sqlAiIdentityUnavailableFailureActive('ai_done', 'a', '+a.id')}
                      )
                    )
                    OR (
                      ai_done.status = 'completed'
                      AND COALESCE(
                        CASE WHEN json_valid(ai_done.result) = 1
                             THEN json_extract(ai_done.result, '$.skipped') END,
                        0
                      ) != 1
                    )
                  )
                LIMIT 1
              `,
            )
            .get(articleId, AI_PROCESS_JOB_TYPE, articleId);
      if (!alreadySettledAi) {
        const queuedAi = enqueueAiProcess(articleId, {
          feedId: row.feed_id,
          now,
        });
        if (queuedAi) return;
      }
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
    maxAttempts?: number;
    force?: boolean;
    interactive?: boolean;
    forceOverwrite?: boolean;
    allowRetryFailed?: boolean;
  } = {},
): JobRecord | null {
  const db = getDb();
  const now = options.now ?? Date.now();
  const scheduledAt = options.scheduledAt ?? now;
  const maxAttempts = options.maxAttempts ?? DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS;
  const interactive = Boolean(options.interactive);
  const force = Boolean(options.force);
  const forceOverwrite = Boolean(options.forceOverwrite);
  const article = db
    .prepare(
      `SELECT a.feed_id, a.read, a.saved, a.summary, a.content, a.body_origin, a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
              f.enabled AS feed_enabled, f.fetch_full_text AS feed_fetch_full_text,
              f.css_selector AS feed_css_selector, f.remove_selector AS feed_remove_selector,
              f.url_rewrite_rules AS feed_url_rewrite_rules,
              f.use_proxy AS feed_use_proxy,
              f.auth_username AS feed_auth_username, f.auth_password AS feed_auth_password,
              f.cookie_header AS feed_cookie_header, f.custom_headers AS feed_custom_headers,
              f.poll_suspended_reason AS feed_poll_suspended_reason
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ?`,
    )
    .get(articleId) as
    | ({
        feed_id: string;
        read: number | null;
        saved: number | null;
        summary: string | null;
        body_origin: string | null;
      } & ArticleFeedCrawlFields)
    | undefined;
  const feedSecrets = inspectStoredFeedSecrets({
    auth_password: article?.feed_auth_password,
    cookie_header: article?.feed_cookie_header,
    custom_headers: article?.feed_custom_headers,
  });
  if (
    !article ||
    (feedSecrets.hasUnreadableSecret && !interactive) ||
    (forceOverwrite && article.saved) ||
    article.cleared_at != null ||
    article.rejected ||
    article.thumbs_down ||
    (article.saved && !force && hasStoredFullArticleBody(article)) ||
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
    removeSelector: article.feed_remove_selector,
    urlRewriteRules: article.feed_url_rewrite_rules,
    useProxy: article.feed_use_proxy,
    authUsername: article.feed_auth_username,
    authPassword: article.feed_auth_password,
    cookieHeader: article.feed_cookie_header,
    customHeaders: article.feed_custom_headers,
    pollSuspendedReason: article.feed_poll_suspended_reason,
  });
  const payload: ArticleCrawlJobPayload = {
    articleId,
    feedId: options.feedId ?? article.feed_id,
    cssSelector: settings.cssSelector,
    removeSelector: settings.removeSelector,
    urlRewriteRules: settings.urlRewriteRules,
    useProxy: settings.useProxy,
    ...(forceOverwrite ? { forceOverwrite: true } : {}),
    ...(settings.authFingerprint
      ? { authFingerprint: settings.authFingerprint }
      : {}),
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
          maxAttempts,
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
        maxAttempts,
        scheduledAt,
        now,
      );
      return readJob(id) as JobRecord;
    })
    .immediate();
}

const LEGACY_STAMP_SET_SQL = `
  SET payload = CASE
    WHEN ? = 1 AND json_type(payload, '$.authFingerprint') IS NULL
    THEN json_set(
      payload,
      '$.cssSelector',
      CASE
        WHEN json_type(payload, '$.cssSelector') IS NULL THEN ?
        ELSE json_extract(payload, '$.cssSelector')
      END,
      '$.removeSelector',
      CASE
        WHEN json_type(payload, '$.removeSelector') IS NULL THEN ?
        ELSE json_extract(payload, '$.removeSelector')
      END,
      '$.urlRewriteRules',
      CASE
        WHEN json_type(payload, '$.urlRewriteRules') IS NULL THEN ?
        ELSE json_extract(payload, '$.urlRewriteRules')
      END,
      '$.useProxy',
      CASE
        WHEN json_type(payload, '$.useProxy') IS NULL
        THEN CASE WHEN ? = 1 THEN json('true') ELSE json('false') END
        ELSE json_extract(payload, '$.useProxy')
      END,
      '$.authFingerprint',
      ?
    )
    ELSE json_set(
      payload,
      '$.cssSelector',
      CASE
        WHEN json_type(payload, '$.cssSelector') IS NULL THEN ?
        ELSE json_extract(payload, '$.cssSelector')
      END,
      '$.removeSelector',
      CASE
        WHEN json_type(payload, '$.removeSelector') IS NULL THEN ?
        ELSE json_extract(payload, '$.removeSelector')
      END,
      '$.urlRewriteRules',
      CASE
        WHEN json_type(payload, '$.urlRewriteRules') IS NULL THEN ?
        ELSE json_extract(payload, '$.urlRewriteRules')
      END,
      '$.useProxy',
      CASE
        WHEN json_type(payload, '$.useProxy') IS NULL
        THEN CASE WHEN ? = 1 THEN json('true') ELSE json('false') END
        ELSE json_extract(payload, '$.useProxy')
      END
    )
  END
`;

export function stampLegacyCrawlJobSettingsForFeed(
  feedId: string,
  previousSettings: LegacyCrawlSettingsInput,
  db = getDb(),
): number {
  if (!feedId) return 0;
  return stampLegacyCrawlJobSettingsForFeeds(
    [{ feedId, previousSettings }],
    db,
  );
}

export function stampLegacyCrawlJobSettingsForFeeds(
  entries: Array<{
    feedId: string;
    previousSettings: LegacyCrawlSettingsInput;
  }>,
  db = getDb(),
): number {
  if (entries.length === 0) return 0;

  const groups = new Map<
    string,
    { settings: CrawlExtractionSettings; feedIds: string[] }
  >();
  for (const entry of entries) {
    if (!entry.feedId) continue;
    const normalized = normalizeCrawlSettings(entry.previousSettings);
    const key = `${normalized.cssSelector}\0${normalized.removeSelector}\0${normalized.urlRewriteRules}\0${normalized.useProxy ? 1 : 0}\0${normalized.authFingerprint}`;
    let group = groups.get(key);
    if (!group) {
      group = { settings: normalized, feedIds: [] };
      groups.set(key, group);
    }
    group.feedIds.push(entry.feedId);
  }
  if (groups.size === 0) return 0;

  let totalChanges = 0;
  const multiStmt = db.prepare(
    `
      UPDATE jobs
      ${LEGACY_STAMP_SET_SQL}
      WHERE rowid IN (
        SELECT j.rowid FROM json_each(?) je
        CROSS JOIN jobs j
          ON j.type = ?
         AND CASE WHEN json_valid(j.payload) = 1
                  THEN json_extract(j.payload, '$.feedId') END = +je.value
        UNION
        SELECT j.rowid FROM json_each(?) je
        CROSS JOIN articles a ON a.feed_id = +je.value
        CROSS JOIN jobs j
          ON j.type = ?
         AND CASE WHEN json_valid(j.payload) = 1
                  THEN json_extract(j.payload, '$.articleId') END = +a.id
      )
        AND json_valid(payload) = 1
        AND (
          json_type(payload, '$.cssSelector') IS NULL
          OR json_type(payload, '$.removeSelector') IS NULL
          OR json_type(payload, '$.urlRewriteRules') IS NULL
          OR json_type(payload, '$.useProxy') IS NULL
          OR (? = 1 AND json_type(payload, '$.authFingerprint') IS NULL)
        )
    `,
  );

  for (const { settings, feedIds } of groups.values()) {
    const uniqueFeedIds = [...new Set(feedIds)];
    const stampAuth = settings.authFingerprint ? 1 : 0;
    forEachChunk(uniqueFeedIds, BATCH_ARTICLE_SELECT_CHUNK_SIZE, (chunk) => {
      const chunkJson = JSON.stringify(chunk);
      totalChanges += multiStmt.run(
        stampAuth,
        settings.cssSelector,
        settings.removeSelector,
        settings.urlRewriteRules,
        settings.useProxy ? 1 : 0,
        settings.authFingerprint,
        settings.cssSelector,
        settings.removeSelector,
        settings.urlRewriteRules,
        settings.useProxy ? 1 : 0,
        chunkJson,
        ARTICLE_CRAWL_JOB_TYPE,
        chunkJson,
        ARTICLE_CRAWL_JOB_TYPE,
        stampAuth,
      ).changes;
    });
  }

  return totalChanges;
}

export function clearFailedArticleCrawlTombstonesForFeed(
  feedId: string,
  options: {
    now?: number;
    force?: boolean;
    preserveCompleted?: boolean;
    db?: ReturnType<typeof getDb>;
  } = {},
): number {
  if (!feedId) return 0;
  return clearFailedArticleCrawlTombstonesForFeeds([feedId], options);
}

export function clearFailedArticleCrawlTombstonesForFeeds(
  feedIds: string[],
  options: {
    now?: number;
    force?: boolean;
    preserveCompleted?: boolean;
    db?: ReturnType<typeof getDb>;
  } = {},
): number {
  const uniqueFeedIds = normalizeUniqueArticleIds(feedIds);
  if (uniqueFeedIds.length === 0) return 0;

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();

  const runClearBatch = (): number => {
    const transportByFeedId = new Map<
      string,
      { useProxy: boolean; urlRewriteRules: string }
    >();
    const transportGroups = new Map<
      string,
      { useProxyFlag: number; urlRewriteRules: string; feedIds: string[] }
    >();

    for (
      let offset = 0;
      offset < uniqueFeedIds.length;
      offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
    ) {
      const chunk = uniqueFeedIds.slice(
        offset,
        offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE,
      );
      const rows = db
        .prepare(
          'SELECT f.id, f.use_proxy, f.url_rewrite_rules, f.auth_password, f.cookie_header, f.custom_headers FROM json_each(?) je CROSS JOIN feeds f ON f.id = je.value',
        )
        .all(JSON.stringify(chunk)) as Array<{
        id: string;
        use_proxy: number | null;
        url_rewrite_rules: string | null;
        auth_password: string | null;
        cookie_header: string | null;
        custom_headers: string | null;
      }>;
      for (const row of rows) {
        if (
          (row.auth_password || row.cookie_header || row.custom_headers) &&
          inspectStoredFeedSecrets(row).hasUnreadableSecret
        ) {
          continue;
        }
        const useProxy = Boolean(row.use_proxy);
        const urlRewriteRules = (row.url_rewrite_rules ?? '').trim();
        transportByFeedId.set(row.id, { useProxy, urlRewriteRules });
        const key = `${useProxy ? 1 : 0}\0${urlRewriteRules}`;
        let group = transportGroups.get(key);
        if (!group) {
          group = {
            useProxyFlag: useProxy ? 1 : 0,
            urlRewriteRules,
            feedIds: [],
          };
          transportGroups.set(key, group);
        }
        group.feedIds.push(row.id);
      }
    }
    if (transportByFeedId.size === 0) return 0;

    const deleteGroupStmt = db.prepare(
      `
        DELETE FROM jobs
        WHERE rowid IN (
          SELECT j.rowid FROM json_each(?) je
          CROSS JOIN jobs j
            ON j.type = ?
           AND CASE WHEN json_valid(j.payload) = 1
                    THEN json_extract(j.payload, '$.feedId') END = +je.value
           AND j.status IN ('completed', 'failed')
          UNION
          SELECT j.rowid FROM json_each(?) je
          CROSS JOIN articles a ON a.feed_id = +je.value
          CROSS JOIN jobs j
            ON j.type = ?
           AND CASE WHEN json_valid(j.payload) = 1
                    THEN json_extract(j.payload, '$.articleId') END = +a.id
           AND j.status IN ('completed', 'failed')
        )
          AND status IN ('completed', 'failed')
          AND json_valid(payload) = 1
          AND NOT (
            status = 'completed'
            AND (
              CASE
                WHEN json_valid(result) = 1
                THEN COALESCE(json_extract(result, '$.upgraded'), 0)
                ELSE 0
              END = 1
              OR EXISTS (
                SELECT 1 FROM articles a_crawled
                WHERE a_crawled.id = json_extract(jobs.payload, '$.articleId')
                  AND a_crawled.body_origin = 'crawled'
              )
            )
          )
          AND NOT (? = 1 AND status = 'completed')
          AND NOT (
            ? = 0
            AND status = 'failed'
            AND CASE
                  WHEN json_extract(payload, '$.useProxy') IN (1, true)
                  THEN 1 ELSE 0
                END = ?
            AND TRIM(COALESCE(json_extract(payload, '$.urlRewriteRules'), '')) = ?
            AND CASE
                  WHEN json_valid(result) = 1
                  THEN COALESCE(CAST(json_extract(result, '$.retryAt') AS INTEGER), 0)
                  ELSE 0
                END > ?
          )
      `,
    );

    let deleted = 0;
    for (const group of transportGroups.values()) {
      for (
        let offset = 0;
        offset < group.feedIds.length;
        offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
      ) {
        const chunkJson = JSON.stringify(
          group.feedIds.slice(offset, offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE),
        );
        deleted += deleteGroupStmt.run(
          chunkJson,
          ARTICLE_CRAWL_JOB_TYPE,
          chunkJson,
          ARTICLE_CRAWL_JOB_TYPE,
          options.preserveCompleted ? 1 : 0,
          options.force ? 1 : 0,
          group.useProxyFlag,
          group.urlRewriteRules,
          now,
        ).changes;
      }
    }

    const existingFeedIds = [...transportByFeedId.keys()];
    let resetQueued = 0;
    const selectQueuedStmt = db.prepare(
      `
        SELECT j.id, j.payload, j.result,
               COALESCE(
                 a.feed_id,
                 CASE WHEN json_valid(j.payload) = 1
                      THEN json_extract(j.payload, '$.feedId') END
               ) AS resolved_feed_id
        FROM jobs j
        LEFT JOIN articles a
          ON a.id = CASE WHEN json_valid(j.payload) = 1
                         THEN json_extract(j.payload, '$.articleId') END
        WHERE j.rowid IN (
          SELECT j1.rowid FROM json_each(?) je
          CROSS JOIN jobs j1
            ON j1.type = ?
           AND j1.status IN ('queued', 'processing')
           AND j1.status = 'queued'
           AND CASE WHEN json_valid(j1.payload) = 1
                    THEN json_extract(j1.payload, '$.feedId') END = +je.value
          UNION
          SELECT j2.rowid FROM json_each(?) je
          CROSS JOIN articles a2 ON a2.feed_id = +je.value
          CROSS JOIN jobs j2
            ON j2.type = ?
           AND j2.status IN ('queued', 'processing')
           AND j2.status = 'queued'
           AND CASE WHEN json_valid(j2.payload) = 1
                    THEN json_extract(j2.payload, '$.articleId') END = +a2.id
        )
          AND j.status = 'queued'
          AND json_valid(j.payload) = 1
          AND COALESCE(j.attempts, 0) > 0
      `,
    );

    const queuedUpdates: Array<{
      id: string;
      scheduledAt: number;
      result: string;
    }> = [];
    for (
      let offset = 0;
      offset < existingFeedIds.length;
      offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
    ) {
      const chunkJson = JSON.stringify(
        existingFeedIds.slice(offset, offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE),
      );
      const queuedRows = selectQueuedStmt.all(
        chunkJson,
        ARTICLE_CRAWL_JOB_TYPE,
        chunkJson,
        ARTICLE_CRAWL_JOB_TYPE,
      ) as Array<{
        id: string;
        payload: string | null;
        result: string | null;
        resolved_feed_id: string | null;
      }>;
      for (const row of queuedRows) {
        const feedTransport = row.resolved_feed_id
          ? transportByFeedId.get(row.resolved_feed_id)
          : undefined;
        const feedUseProxy = feedTransport?.useProxy ?? false;
        const feedUrlRewriteRules = feedTransport?.urlRewriteRules ?? '';
        const parsedPayload = parseJsonObject(row.payload);
        const prevUrlRewriteRules =
          typeof parsedPayload.urlRewriteRules === 'string'
            ? parsedPayload.urlRewriteRules.trim()
            : '';
        const sameTransport =
          Boolean(parsedPayload.useProxy) === feedUseProxy &&
          prevUrlRewriteRules === feedUrlRewriteRules;
        const retryFloor =
          !options.force && sameTransport
            ? (parseRetryAt(parseJsonObject(row.result).retryAt) ?? 0)
            : 0;
        const nextSchedule = Math.max(now, retryFloor);
        const nextResult =
          retryFloor > now ? JSON.stringify({ retryAt: retryFloor }) : '{}';
        queuedUpdates.push({
          id: row.id,
          scheduledAt: nextSchedule,
          result: nextResult,
        });
      }
    }

    for (
      let offset = 0;
      offset < queuedUpdates.length;
      offset += BATCH_JOB_INSERT_CHUNK_SIZE
    ) {
      const chunk = queuedUpdates.slice(
        offset,
        offset + BATCH_JOB_INSERT_CHUNK_SIZE,
      );
      resetQueued += db
        .prepare(
          `
            UPDATE jobs
            SET attempts = 0,
                scheduled_at = CAST(json_extract(u.value, '$.scheduledAt') AS INTEGER),
                error_message = '',
                result = json_extract(u.value, '$.result')
            FROM json_each(?) AS u
            WHERE jobs.id = json_extract(u.value, '$.id')
              AND +jobs.status = 'queued'
          `,
        )
        .run(JSON.stringify(chunk)).changes;
    }

    return deleted + resetQueued;
  };

  return db.inTransaction
    ? runClearBatch()
    : db.transaction(runClearBatch).immediate();
}

export type UnreadStubCrawlFeedEntry = {
  feedId: string;
  limit?: number;
  force?: boolean;
  clearTombstones?: boolean;
  reextractCrawledWithSelector?: boolean;
  reextractUnauthenticatedCrawls?: boolean;
};

export function enqueueUnreadStubCrawlsForFeed(
  feedId: string,
  options: {
    now?: number;
    limit?: number;
    force?: boolean;
    clearTombstones?: boolean;
    reextractCrawledWithSelector?: boolean;
    reextractUnauthenticatedCrawls?: boolean;
    db?: DbConnection;
  } = {},
): number {
  if (!feedId) return 0;
  return enqueueUnreadStubCrawlsForFeeds(
    [
      {
        feedId,
        limit: options.limit,
        force: options.force,
        clearTombstones: options.clearTombstones,
        reextractCrawledWithSelector: options.reextractCrawledWithSelector,
        reextractUnauthenticatedCrawls: options.reextractUnauthenticatedCrawls,
      },
    ],
    { now: options.now, db: options.db },
  );
}

export function enqueueUnreadStubCrawlsForFeeds(
  entries: UnreadStubCrawlFeedEntry[],
  options: {
    now?: number;
    db?: DbConnection;
  } = {},
): number {
  if (entries.length === 0) return 0;
  const entryByFeedId = new Map<string, UnreadStubCrawlFeedEntry>();
  for (const entry of entries) {
    if (entry.feedId) {
      entryByFeedId.set(entry.feedId, entry);
    }
  }
  if (entryByFeedId.size === 0) return 0;

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const requestedFeedIds = [...entryByFeedId.keys()];

  type FeedStubRow = {
    id: string;
    enabled: number | null;
    fetch_full_text: number | null;
    css_selector: string | null;
    remove_selector: string | null;
    url_rewrite_rules: string | null;
    use_proxy: number | null;
    auth_username: string | null;
    auth_password: string | null;
    cookie_header: string | null;
    custom_headers: string | null;
    poll_suspended_reason: string | null;
  };

  const feedRows: FeedStubRow[] = [];
  if (requestedFeedIds.length === 1) {
    const single = db
      .prepare(
        `SELECT id, enabled, fetch_full_text, css_selector, remove_selector, url_rewrite_rules, use_proxy,
                auth_username, auth_password, cookie_header, custom_headers, poll_suspended_reason
         FROM feeds
         WHERE id = ?`,
      )
      .get(requestedFeedIds[0]) as FeedStubRow | undefined;
    if (single) feedRows.push(single);
  } else {
    for (
      let offset = 0;
      offset < requestedFeedIds.length;
      offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
    ) {
      const chunk = requestedFeedIds.slice(
        offset,
        offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE,
      );
      const rows = db
        .prepare(
          `SELECT f.id, f.enabled, f.fetch_full_text, f.css_selector, f.remove_selector, f.url_rewrite_rules, f.use_proxy,
                  f.auth_username, f.auth_password, f.cookie_header, f.custom_headers, f.poll_suspended_reason
           FROM json_each(?) je
           CROSS JOIN feeds f ON f.id = je.value`,
        )
        .all(JSON.stringify(chunk)) as FeedStubRow[];
      feedRows.push(...rows);
    }
  }

  type EligibleFeedState = {
    feedId: string;
    entry: UnreadStubCrawlFeedEntry;
    settings: CrawlExtractionSettings;
    maxNewCrawls: number;
    queuedOrUpdated: number;
  };

  const feedStateById = new Map<string, EligibleFeedState>();
  for (const feed of feedRows) {
    if (!feed.enabled || !feed.fetch_full_text) continue;
    if (inspectStoredFeedSecrets(feed).hasUnreadableSecret) continue;
    const entry = entryByFeedId.get(feed.id);
    if (!entry) continue;
    const settings = normalizeCrawlSettings({
      cssSelector: feed.css_selector,
      removeSelector: feed.remove_selector,
      urlRewriteRules: feed.url_rewrite_rules,
      useProxy: feed.use_proxy,
      authUsername: feed.auth_username,
      authPassword: feed.auth_password,
      cookieHeader: feed.cookie_header,
      customHeaders: feed.custom_headers,
      pollSuspendedReason: feed.poll_suspended_reason,
    });
    const maxNewCrawls = Math.max(
      1,
      Math.floor(entry.limit ?? MAX_MANUAL_CRAWL_RETRY_BATCH),
    );
    feedStateById.set(feed.id, {
      feedId: feed.id,
      entry,
      settings,
      maxNewCrawls,
      queuedOrUpdated: 0,
    });
  }

  if (feedStateById.size === 0) return 0;
  const orderedStates = requestedFeedIds
    .map((id) => feedStateById.get(id))
    .filter((s): s is EligibleFeedState => s !== undefined);

  const runStubBatch = (): {
    totalQueuedOrUpdated: number;
    cancelledArticleIds: string[];
  } => {
    const cancelledArticleIds: string[] = [];

    // 1. Clear tombstones for feeds with clearTombstones = true
    const tombstoneGroups = new Map<
      string,
      {
        forceFlag: number;
        useProxyFlag: number;
        urlRewriteRules: string;
        preserveCompletedFlag: number;
        feedIds: string[];
      }
    >();
    for (const state of orderedStates) {
      if (!state.entry.clearTombstones) continue;
      const forceFlag = state.entry.force ? 1 : 0;
      const useProxyFlag = state.settings.useProxy ? 1 : 0;
      const urlRewriteRules = state.settings.urlRewriteRules;
      const preserveCompletedFlag =
        state.entry.reextractUnauthenticatedCrawls &&
        state.settings.authFingerprint
          ? 1
          : 0;
      const key = `${forceFlag}\0${useProxyFlag}\0${urlRewriteRules}\0${preserveCompletedFlag}`;
      let group = tombstoneGroups.get(key);
      if (!group) {
        group = {
          forceFlag,
          useProxyFlag,
          urlRewriteRules,
          preserveCompletedFlag,
          feedIds: [],
        };
        tombstoneGroups.set(key, group);
      }
      group.feedIds.push(state.feedId);
    }

    if (tombstoneGroups.size > 0) {
      const tombstoneTailSql = `
        AND status IN ('completed', 'failed')
        AND json_valid(payload) = 1
        AND NOT (
          ? = 0
          AND status = 'failed'
          AND CASE
                WHEN json_extract(payload, '$.useProxy') IN (1, true)
                THEN 1 ELSE 0
              END = ?
          AND TRIM(COALESCE(json_extract(payload, '$.urlRewriteRules'), '')) = ?
          AND CASE
                WHEN json_valid(result) = 1
                THEN COALESCE(CAST(json_extract(result, '$.retryAt') AS INTEGER), 0)
                ELSE 0
              END > ?
        )
        AND NOT (
          status = 'completed'
          AND (
            CASE
              WHEN json_valid(result) = 1
              THEN COALESCE(json_extract(result, '$.upgraded'), 0)
              ELSE 0
            END = 1
            OR EXISTS (
              SELECT 1 FROM articles a_crawled
              WHERE a_crawled.id = json_extract(jobs.payload, '$.articleId')
                AND a_crawled.body_origin = 'crawled'
            )
          )
        )
        AND NOT (
          ? = 1
          AND status = 'completed'
        )
      `;

      for (const group of tombstoneGroups.values()) {
        if (group.feedIds.length === 1) {
          db.prepare(
            `
              DELETE FROM jobs
              WHERE rowid IN (
                SELECT j.rowid FROM jobs j
                WHERE j.type = ?
                  AND CASE WHEN json_valid(j.payload) = 1
                           THEN json_extract(j.payload, '$.feedId') END = ?
                  AND j.status IN ('completed', 'failed')
                UNION
                SELECT j.rowid FROM articles a
                CROSS JOIN jobs j
                  ON j.type = ?
                 AND CASE WHEN json_valid(j.payload) = 1
                          THEN json_extract(j.payload, '$.articleId') END = +a.id
                 AND j.status IN ('completed', 'failed')
                WHERE a.feed_id = ?
              )
              ${tombstoneTailSql}
            `,
          ).run(
            ARTICLE_CRAWL_JOB_TYPE,
            group.feedIds[0],
            ARTICLE_CRAWL_JOB_TYPE,
            group.feedIds[0],
            group.forceFlag,
            group.useProxyFlag,
            group.urlRewriteRules,
            now,
            group.preserveCompletedFlag,
          );
        } else {
          const multiDeleteStmt = db.prepare(
            `
              DELETE FROM jobs
              WHERE rowid IN (
                SELECT j.rowid FROM json_each(?) je
                CROSS JOIN jobs j
                  ON j.type = ?
                 AND CASE WHEN json_valid(j.payload) = 1
                          THEN json_extract(j.payload, '$.feedId') END = +je.value
                 AND j.status IN ('completed', 'failed')
                UNION
                SELECT j.rowid FROM json_each(?) je
                CROSS JOIN articles a ON a.feed_id = +je.value
                CROSS JOIN jobs j
                  ON j.type = ?
                 AND CASE WHEN json_valid(j.payload) = 1
                          THEN json_extract(j.payload, '$.articleId') END = +a.id
                 AND j.status IN ('completed', 'failed')
              )
              ${tombstoneTailSql}
            `,
          );
          for (
            let offset = 0;
            offset < group.feedIds.length;
            offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
          ) {
            const chunkJson = JSON.stringify(
              group.feedIds.slice(
                offset,
                offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE,
              ),
            );
            multiDeleteStmt.run(
              chunkJson,
              ARTICLE_CRAWL_JOB_TYPE,
              chunkJson,
              ARTICLE_CRAWL_JOB_TYPE,
              group.forceFlag,
              group.useProxyFlag,
              group.urlRewriteRules,
              now,
              group.preserveCompletedFlag,
            );
          }
        }
      }
    }

    // 2. Reconcile existing queued jobs across all eligible feeds
    type QueuedCrawlRow = {
      id: string;
      payload: string | null;
      result: string | null;
      resolved_feed_id: string | null;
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
    };

    const queuedJobs: QueuedCrawlRow[] = [];
    const activeFeedIds = orderedStates.map((s) => s.feedId);
    if (activeFeedIds.length === 1) {
      const rows = db
        .prepare(
          `
            SELECT j.id, j.payload, j.result,
                   COALESCE(
                     a.feed_id,
                     CASE WHEN json_valid(j.payload) = 1
                          THEN json_extract(j.payload, '$.feedId') END
                   ) AS resolved_feed_id,
                   a.id AS article_id, a.read, a.saved, a.summary, a.content,
                   a.body_origin, a.hidden, a.rejected, a.thumbs_down, a.cleared_at
            FROM jobs j
            LEFT JOIN articles a
              ON a.id = CASE WHEN json_valid(j.payload) = 1
                             THEN json_extract(j.payload, '$.articleId') END
            WHERE j.rowid IN (
              SELECT j1.rowid FROM jobs j1
              WHERE j1.type = ?
                AND j1.status IN ('queued', 'processing')
                AND j1.status = 'queued'
                AND CASE WHEN json_valid(j1.payload) = 1
                         THEN json_extract(j1.payload, '$.feedId') END = ?
              UNION
              SELECT j2.rowid FROM articles a2
              CROSS JOIN jobs j2
                ON j2.type = ?
               AND j2.status IN ('queued', 'processing')
               AND j2.status = 'queued'
               AND CASE WHEN json_valid(j2.payload) = 1
                        THEN json_extract(j2.payload, '$.articleId') END = +a2.id
              WHERE a2.feed_id = ?
            )
              AND j.status = 'queued'
              AND json_valid(j.payload) = 1
          `,
        )
        .all(
          ARTICLE_CRAWL_JOB_TYPE,
          activeFeedIds[0],
          ARTICLE_CRAWL_JOB_TYPE,
          activeFeedIds[0],
        ) as QueuedCrawlRow[];
      queuedJobs.push(...rows);
    } else {
      const selectQueuedMultiStmt = db.prepare(
        `
          SELECT j.id, j.payload, j.result,
                 COALESCE(
                   a.feed_id,
                   CASE WHEN json_valid(j.payload) = 1
                        THEN json_extract(j.payload, '$.feedId') END
                 ) AS resolved_feed_id,
                 a.id AS article_id, a.read, a.saved, a.summary, a.content,
                 a.body_origin, a.hidden, a.rejected, a.thumbs_down, a.cleared_at
          FROM jobs j
          LEFT JOIN articles a
            ON a.id = CASE WHEN json_valid(j.payload) = 1
                           THEN json_extract(j.payload, '$.articleId') END
          WHERE j.rowid IN (
            SELECT j1.rowid FROM json_each(?) je
            CROSS JOIN jobs j1
              ON j1.type = ?
             AND j1.status IN ('queued', 'processing')
             AND j1.status = 'queued'
             AND CASE WHEN json_valid(j1.payload) = 1
                      THEN json_extract(j1.payload, '$.feedId') END = +je.value
            UNION
            SELECT j2.rowid FROM json_each(?) je
            CROSS JOIN articles a2 ON a2.feed_id = +je.value
            CROSS JOIN jobs j2
              ON j2.type = ?
             AND j2.status IN ('queued', 'processing')
             AND j2.status = 'queued'
             AND CASE WHEN json_valid(j2.payload) = 1
                      THEN json_extract(j2.payload, '$.articleId') END = +a2.id
          )
            AND j.status = 'queued'
            AND json_valid(j.payload) = 1
        `,
      );
      for (
        let offset = 0;
        offset < activeFeedIds.length;
        offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
      ) {
        const chunkJson = JSON.stringify(
          activeFeedIds.slice(offset, offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE),
        );
        const rows = selectQueuedMultiStmt.all(
          chunkJson,
          ARTICLE_CRAWL_JOB_TYPE,
          chunkJson,
          ARTICLE_CRAWL_JOB_TYPE,
        ) as QueuedCrawlRow[];
        queuedJobs.push(...rows);
      }
    }

    const queuedIdsToDelete: string[] = [];
    const queuedJobsToUpdate: Array<{
      id: string;
      payload: string;
      scheduledAt: number;
      result: string;
    }> = [];

    for (const job of queuedJobs) {
      if (!job.article_id || !job.resolved_feed_id) {
        queuedIdsToDelete.push(job.id);
        continue;
      }
      const state = feedStateById.get(job.resolved_feed_id);
      if (!state) continue;
      const { entry, settings } = state;
      const origin = resolveArticleBodyOrigin({
        bodyOrigin: job.body_origin,
        summary: job.summary,
        content: job.content,
      });
      const {
        forceCandidate,
        reextractSelectorCandidate,
        reextractUnauthenticatedCandidate,
      } = classifyUnreadStubCrawlCandidate(entry, settings, origin);
      const stillEligible =
        job.cleared_at == null &&
        !job.hidden &&
        !job.rejected &&
        !job.thumbs_down &&
        !(
          job.saved &&
          hasStoredFullArticleBody({
            content: job.content,
            resolvedOrigin: origin,
          })
        ) &&
        (forceCandidate ||
          reextractSelectorCandidate ||
          reextractUnauthenticatedCandidate ||
          shouldCrawlArticleBody(
            origin,
            settings.cssSelector,
            settings.removeSelector,
          ));
      if (!stillEligible) {
        queuedIdsToDelete.push(job.id);
        cancelledArticleIds.push(job.article_id);
        continue;
      }
      const parsedPayload = parseJsonObject(job.payload);
      const needsForce =
        forceCandidate ||
        reextractSelectorCandidate ||
        reextractUnauthenticatedCandidate;
      if (
        !doesCrawlPayloadMatchSettings(job.payload, settings) ||
        (needsForce && parsedPayload.force !== true)
      ) {
        const nextPayload: ArticleCrawlJobPayload = {
          articleId: job.article_id,
          feedId: state.feedId,
          cssSelector: settings.cssSelector,
          removeSelector: settings.removeSelector,
          urlRewriteRules: settings.urlRewriteRules,
          useProxy: settings.useProxy,
          ...(parsedPayload.forceOverwrite === true && !job.saved
            ? { forceOverwrite: true }
            : {}),
          ...(settings.authFingerprint
            ? { authFingerprint: settings.authFingerprint }
            : {}),
          ...(needsForce ? { force: true } : {}),
        };
        const prevUrlRewriteRules =
          typeof parsedPayload.urlRewriteRules === 'string'
            ? parsedPayload.urlRewriteRules.trim()
            : '';
        const sameTransport =
          Boolean(parsedPayload.useProxy) === settings.useProxy &&
          prevUrlRewriteRules === settings.urlRewriteRules;
        const retryFloor =
          !entry.force && sameTransport
            ? (parseRetryAt(parseJsonObject(job.result).retryAt) ?? 0)
            : 0;
        const scheduledAt = Math.max(
          now + getArticleCrawlBatchDelayMs(state.queuedOrUpdated),
          retryFloor,
        );
        const nextResult =
          retryFloor > now ? JSON.stringify({ retryAt: retryFloor }) : '{}';
        queuedJobsToUpdate.push({
          id: job.id,
          payload: JSON.stringify(nextPayload),
          scheduledAt,
          result: nextResult,
        });
        state.queuedOrUpdated += 1;
      }
    }

    for (
      let offset = 0;
      offset < queuedIdsToDelete.length;
      offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
    ) {
      const chunk = queuedIdsToDelete.slice(
        offset,
        offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE,
      );
      db.prepare(
        "DELETE FROM jobs WHERE id IN (SELECT value FROM json_each(?)) AND +status = 'queued'",
      ).run(JSON.stringify(chunk));
    }

    for (
      let offset = 0;
      offset < queuedJobsToUpdate.length;
      offset += BATCH_JOB_INSERT_CHUNK_SIZE
    ) {
      const chunk = queuedJobsToUpdate.slice(
        offset,
        offset + BATCH_JOB_INSERT_CHUNK_SIZE,
      );
      db.prepare(
        `
          UPDATE jobs
          SET payload = json_extract(u.value, '$.payload'),
              attempts = 0,
              scheduled_at = CAST(json_extract(u.value, '$.scheduledAt') AS INTEGER),
              error_message = '',
              result = json_extract(u.value, '$.result')
          FROM json_each(?) AS u
          WHERE jobs.id = json_extract(u.value, '$.id')
            AND +jobs.status = 'queued'
        `,
      ).run(JSON.stringify(chunk));
    }

    // 3. Bounded candidate selection per feed group using idx_articles_feed_visible_order + sqlArticleNeedsEligibleCrawl
    type StubCandidateRow = {
      feed_id: string;
      id: string;
      summary: string | null;
      content: string | null;
      body_origin: string | null;
      saved: number | null;
    };

    const candidateGroups = new Map<
      string,
      {
        force: boolean;
        reextractSelector: boolean;
        allowUnauthReextract: boolean;
        authFingerprint: string;
        candidateLimit: number;
        feedIds: string[];
      }
    >();
    for (const state of orderedStates) {
      const force = Boolean(state.entry.force);
      const reextractSelector = Boolean(
        state.entry.reextractCrawledWithSelector,
      );
      const allowUnauthReextract = Boolean(
        state.entry.reextractUnauthenticatedCrawls &&
        state.settings.authFingerprint,
      );
      const authFp = force ? '' : state.settings.authFingerprint;
      const candidateLimit = state.maxNewCrawls * 2;
      const key = `${force ? 1 : 0}\0${reextractSelector ? 1 : 0}\0${allowUnauthReextract ? 1 : 0}\0${candidateLimit}\0${authFp}`;
      let group = candidateGroups.get(key);
      if (!group) {
        group = {
          force,
          reextractSelector,
          allowUnauthReextract,
          authFingerprint: authFp,
          candidateLimit,
          feedIds: [],
        };
        candidateGroups.set(key, group);
      }
      group.feedIds.push(state.feedId);
    }

    const candidatesByFeedId = new Map<string, StubCandidateRow[]>();
    for (const group of candidateGroups.values()) {
      const eligibilitySql = group.force
        ? `NOT ${sqlSavedArticleHasProtectedFullBody('a2')}`
        : sqlArticleNeedsEligibleCrawl('a2', 'f', {
            requireArticleUrl: false,
            allowCrawledSelectorMismatch: false,
            reextractCrawledWithSelector: group.reextractSelector,
            allowUnauthenticatedReextract: group.allowUnauthReextract,
            legacyContentMaxChars: 1200,
            authFingerprintExpr: '?',
            transientFailureNowExpr: '?',
            transientCooldownMs: ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
          });

      if (group.feedIds.length === 1) {
        const singleFeedId = group.feedIds[0];
        const singleSql = group.force
          ? `
              SELECT a2.feed_id, a2.id, a2.summary, a2.content, a2.body_origin, a2.saved
              FROM articles a2
              WHERE a2.feed_id = ?
                AND a2.hidden = 0
                AND COALESCE(a2.read, 0) = 0
                AND a2.cleared_at IS NULL
                AND COALESCE(a2.rejected, 0) = 0
                AND COALESCE(a2.thumbs_down, 0) = 0
                AND ${eligibilitySql}
                AND NOT EXISTS (
                  SELECT 1 FROM jobs crawl_active
                  WHERE crawl_active.type = 'article_crawl'
                    AND crawl_active.status IN ('queued', 'processing')
                    AND CASE WHEN json_valid(crawl_active.payload) = 1
                             THEN json_extract(crawl_active.payload, '$.articleId') END = +a2.id
                )
              ORDER BY COALESCE(a2.published_at, a2.fetched_at) DESC, a2.id DESC
              LIMIT ?
            `
          : `
              SELECT a2.feed_id, a2.id, a2.summary, a2.content, a2.body_origin, a2.saved
              FROM articles a2
              CROSS JOIN feeds f ON f.id = a2.feed_id
              WHERE a2.feed_id = ?
                AND a2.hidden = 0
                AND COALESCE(a2.read, 0) = 0
                AND a2.cleared_at IS NULL
                AND COALESCE(a2.rejected, 0) = 0
                AND COALESCE(a2.thumbs_down, 0) = 0
                AND NOT EXISTS (
                  SELECT 1 FROM jobs crawl_active
                  WHERE crawl_active.type = 'article_crawl'
                    AND crawl_active.status IN ('queued', 'processing')
                    AND CASE WHEN json_valid(crawl_active.payload) = 1
                             THEN json_extract(crawl_active.payload, '$.articleId') END = +a2.id
                )
                AND ${eligibilitySql}
              ORDER BY COALESCE(a2.published_at, a2.fetched_at) DESC, a2.id DESC
              LIMIT ?
            `;
        const rows = (
          group.force
            ? db.prepare(singleSql).all(singleFeedId, group.candidateLimit)
            : db
                .prepare(singleSql)
                .all(
                  singleFeedId,
                  now,
                  group.authFingerprint,
                  group.candidateLimit,
                )
        ) as StubCandidateRow[];
        candidatesByFeedId.set(singleFeedId, rows);
      } else {
        const multiSql = group.force
          ? `
              SELECT a.feed_id, a.id, a.summary, a.content, a.body_origin, a.saved
              FROM json_each(?) je
              CROSS JOIN articles a
              WHERE a.id IN (
                SELECT a2.id
                FROM articles a2
                WHERE a2.feed_id = +je.value
                  AND a2.hidden = 0
                  AND COALESCE(a2.read, 0) = 0
                  AND a2.cleared_at IS NULL
                  AND COALESCE(a2.rejected, 0) = 0
                  AND COALESCE(a2.thumbs_down, 0) = 0
                  AND ${eligibilitySql}
                  AND NOT EXISTS (
                    SELECT 1 FROM jobs crawl_active
                    WHERE crawl_active.type = 'article_crawl'
                      AND crawl_active.status IN ('queued', 'processing')
                      AND CASE WHEN json_valid(crawl_active.payload) = 1
                               THEN json_extract(crawl_active.payload, '$.articleId') END = +a2.id
                  )
                ORDER BY COALESCE(a2.published_at, a2.fetched_at) DESC, a2.id DESC
                LIMIT ?
              )
              ORDER BY CAST(je.key AS INTEGER) ASC, COALESCE(a.published_at, a.fetched_at) DESC, a.id DESC
            `
          : `
              SELECT a.feed_id, a.id, a.summary, a.content, a.body_origin, a.saved
              FROM json_each(?) je
              CROSS JOIN feeds f ON f.id = je.value
              CROSS JOIN articles a
              WHERE a.id IN (
                SELECT a2.id
                FROM articles a2
                WHERE a2.feed_id = +f.id
                  AND a2.hidden = 0
                  AND COALESCE(a2.read, 0) = 0
                  AND a2.cleared_at IS NULL
                  AND COALESCE(a2.rejected, 0) = 0
                  AND COALESCE(a2.thumbs_down, 0) = 0
                  AND NOT EXISTS (
                    SELECT 1 FROM jobs crawl_active
                    WHERE crawl_active.type = 'article_crawl'
                      AND crawl_active.status IN ('queued', 'processing')
                      AND CASE WHEN json_valid(crawl_active.payload) = 1
                               THEN json_extract(crawl_active.payload, '$.articleId') END = +a2.id
                  )
                  AND ${eligibilitySql}
                ORDER BY COALESCE(a2.published_at, a2.fetched_at) DESC, a2.id DESC
                LIMIT ?
              )
              ORDER BY CAST(je.key AS INTEGER) ASC, COALESCE(a.published_at, a.fetched_at) DESC, a.id DESC
            `;
        const multiStmt = db.prepare(multiSql);
        for (
          let offset = 0;
          offset < group.feedIds.length;
          offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
        ) {
          const chunkJson = JSON.stringify(
            group.feedIds.slice(
              offset,
              offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE,
            ),
          );
          const rows = (
            group.force
              ? multiStmt.all(chunkJson, group.candidateLimit)
              : multiStmt.all(
                  chunkJson,
                  now,
                  group.authFingerprint,
                  group.candidateLimit,
                )
          ) as StubCandidateRow[];
          for (const row of rows) {
            let list = candidatesByFeedId.get(row.feed_id);
            if (!list) {
              list = [];
              candidatesByFeedId.set(row.feed_id, list);
            }
            list.push(row);
          }
        }
      }
    }

    // 4. Batch-read settled crawl jobs for all selected candidates
    const allCandidateIds: string[] = [];
    for (const rows of candidatesByFeedId.values()) {
      for (const row of rows) {
        allCandidateIds.push(row.id);
      }
    }

    const settledByArticleId = new Map<string, SettledCrawlJobRow[]>();
    if (allCandidateIds.length > 0) {
      const selectSettledBatchStmt = db.prepare(
        `
          SELECT j.id,
                 CASE WHEN json_valid(j.payload) = 1
                      THEN json_extract(j.payload, '$.articleId') END AS article_id,
                 j.status, j.payload, j.result, j.completed_at, j.created_at
          FROM json_each(?) je
          CROSS JOIN jobs j
            ON j.type = ?
           AND CASE WHEN json_valid(j.payload) = 1
                    THEN json_extract(j.payload, '$.articleId') END = +je.value
           AND j.status IN ('completed', 'failed')
          ORDER BY COALESCE(j.completed_at, j.created_at) DESC, j.rowid DESC
        `,
      );
      forEachChunk(
        allCandidateIds,
        BATCH_ARTICLE_SELECT_CHUNK_SIZE,
        (chunk) => {
          const rows = selectSettledBatchStmt.all(
            JSON.stringify(chunk),
            ARTICLE_CRAWL_JOB_TYPE,
          ) as SettledCrawlJobRow[];
          for (const row of rows) {
            appendGroupedRow(settledByArticleId, row.article_id, row);
          }
        },
      );
    }

    const dupSettledIdsToDelete: string[] = [];
    const settledReuses: SettledCrawlReuseUpdate[] = [];
    const newJobInserts: Array<{
      payload: ArticleCrawlJobPayload;
      scheduledAt: number;
    }> = [];

    for (const state of orderedStates) {
      const candidates = candidatesByFeedId.get(state.feedId);
      if (!candidates || candidates.length === 0) continue;
      const { entry, settings } = state;
      let newlyQueued = 0;

      for (const candidate of candidates) {
        if (newlyQueued >= state.maxNewCrawls) break;
        if (candidate.saved && hasStoredFullArticleBody(candidate)) {
          continue;
        }
        const origin = resolveArticleBodyOrigin({
          bodyOrigin: candidate.body_origin,
          summary: candidate.summary,
          content: candidate.content,
        });
        const settledRows = settledByArticleId.get(candidate.id) ?? [];
        const {
          forceCandidate,
          reextractSelectorCandidate,
          reextractUnauthenticatedCandidate,
        } = classifyUnreadStubCrawlCandidate(
          entry,
          settings,
          origin,
          settledRows.length > 0,
        );
        if (
          !forceCandidate &&
          !reextractSelectorCandidate &&
          !reextractUnauthenticatedCandidate &&
          !shouldCrawlArticleBody(
            origin,
            settings.cssSelector,
            settings.removeSelector,
          )
        ) {
          continue;
        }
        const latestNonSkippedSettled = settledRows.find(
          (row) => !isSkippedCompletedCrawlJob(row),
        );
        if (
          !entry.force &&
          latestNonSkippedSettled &&
          isSettledArticleCrawlBlockedByCooldown(
            latestNonSkippedSettled,
            settings,
            now,
          )
        ) {
          continue;
        }

        const payload: ArticleCrawlJobPayload = {
          ...buildBaseArticleCrawlPayload(candidate.id, state.feedId, settings),
          ...(forceCandidate ||
          reextractSelectorCandidate ||
          reextractUnauthenticatedCandidate
            ? { force: true }
            : {}),
        };
        const scheduledAt =
          now + getArticleCrawlBatchDelayMs(state.queuedOrUpdated);
        if (settledRows.length > 0) {
          const [existingSettled, ...extraSettled] = settledRows;
          for (const extra of extraSettled) {
            dupSettledIdsToDelete.push(extra.id);
          }
          const existingSettledPayload = parseJsonObject(
            existingSettled.payload,
          );
          const prevUrlRewriteRules =
            typeof existingSettledPayload.urlRewriteRules === 'string'
              ? existingSettledPayload.urlRewriteRules.trim()
              : '';
          const sameTransport =
            Boolean(existingSettledPayload.useProxy) === settings.useProxy &&
            prevUrlRewriteRules === settings.urlRewriteRules;
          settledReuses.push(
            buildSettledCrawlReuseUpdate({
              reusable: existingSettled,
              payload,
              desiredSchedule: scheduledAt,
              now,
              preserveRetryFloor: !entry.force && sameTransport,
            }),
          );
        } else {
          newJobInserts.push({ payload, scheduledAt });
        }
        newlyQueued += 1;
        state.queuedOrUpdated += 1;
      }
    }

    deleteSettledJobsByIds(db, dupSettledIdsToDelete);
    requeueSettledCrawlJobsBatch(db, settledReuses, now);

    if (newJobInserts.length > 0) {
      insertQueuedJobsBatch(
        db,
        ARTICLE_CRAWL_JOB_TYPE,
        newJobInserts.map((item) => item.payload),
        DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
        now,
        (idx) => newJobInserts[idx].scheduledAt,
      );
    }

    let totalQueuedOrUpdated = 0;
    for (const state of orderedStates) {
      totalQueuedOrUpdated += state.queuedOrUpdated;
    }
    return { totalQueuedOrUpdated, cancelledArticleIds };
  };

  const txResult = db.inTransaction
    ? runStubBatch()
    : db.transaction(runStubBatch).immediate();

  for (const articleId of txResult.cancelledArticleIds) {
    queueFallbackScoringAfterTerminalCrawl(articleId, { now });
  }

  return txResult.totalQueuedOrUpdated;
}

type CrawlBackfillCandidateRow = {
  id: string;
  feed_id: string;
  summary: string | null;
  content: string | null;
  body_origin: string | null;
  saved: number | null;
  css_selector: string | null;
  remove_selector: string | null;
  url_rewrite_rules: string | null;
  use_proxy: number | null;
  auth_username: string | null;
  auth_password: string | null;
  cookie_header: string | null;
  custom_headers: string | null;
  poll_suspended_reason: string | null;
};

function evaluateCrawlBackfillCandidate(
  candidate: CrawlBackfillCandidateRow,
  db: DbConnection,
  now: number,
): {
  settings: CrawlExtractionSettings;
  origin: ReturnType<typeof resolveArticleBodyOrigin>;
} | null {
  if (candidate.saved && hasStoredFullArticleBody(candidate)) {
    return null;
  }
  if (inspectStoredFeedSecrets(candidate).hasUnreadableSecret) {
    return null;
  }
  const settings = normalizeCrawlSettings({
    cssSelector: candidate.css_selector,
    removeSelector: candidate.remove_selector,
    urlRewriteRules: candidate.url_rewrite_rules,
    useProxy: candidate.use_proxy,
    authUsername: candidate.auth_username,
    authPassword: candidate.auth_password,
    cookieHeader: candidate.cookie_header,
    customHeaders: candidate.custom_headers,
    pollSuspendedReason: candidate.poll_suspended_reason,
  });
  if (hasBlockingArticleCrawlJob(candidate.id, settings, db, now)) {
    return null;
  }
  const origin = resolveArticleBodyOrigin({
    bodyOrigin: candidate.body_origin,
    summary: candidate.summary,
    content: candidate.content,
  });
  // Loose check: whether a crawled body may need selector re-extraction is
  // confirmed against settled jobs inside the write transaction.
  const mayReextractSelector = origin === 'crawled';
  if (
    !mayReextractSelector &&
    !shouldCrawlArticleBody(
      origin,
      settings.cssSelector,
      settings.removeSelector,
    )
  ) {
    return null;
  }
  return { settings, origin };
}

/**
 * Queue a bounded batch of visible unread articles in enabled full-text feeds
 * that still need publisher extraction, interleaved across feeds while stamping
 * current crawl settings and reusing settled crawl job rows.
 */
export function enqueueArticleCrawlBackfill(
  options: { now?: number; limit?: number } = {},
): number {
  const requestedLimit = Math.floor(
    options.limit ?? DEFAULT_ARTICLE_CRAWL_BACKFILL_BATCH_SIZE,
  );
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(0, Math.min(50, requestedLimit))
    : 0;
  if (limit === 0) return 0;

  const db = getDb();
  const hasFullTextFeed = db
    .prepare(
      'SELECT 1 FROM feeds WHERE enabled = 1 AND fetch_full_text = 1 LIMIT 1',
    )
    .get();
  if (!hasFullTextFeed) return 0;

  const prelockBatchSize = getRemainingQueueCapacity(
    db,
    ARTICLE_CRAWL_JOB_TYPE,
    DEFAULT_ARTICLE_CRAWL_QUEUE_CAPACITY,
    limit,
  );
  if (prelockBatchSize === 0) {
    return 0;
  }

  const now = options.now ?? Date.now();
  const preCandidates = db
    .prepare(
      `SELECT id, feed_id, summary, content, body_origin, saved,
              css_selector, remove_selector, url_rewrite_rules, use_proxy, auth_username, auth_password,
              cookie_header, custom_headers, poll_suspended_reason
       FROM (
         SELECT u.id, u.feed_id, u.fetched_at, u.summary, u.content,
                u.body_origin, u.saved, u.css_selector, u.remove_selector, u.url_rewrite_rules, u.use_proxy,
                u.auth_username, u.auth_password, u.cookie_header, u.custom_headers,
                u.poll_suspended_reason,
                ROW_NUMBER() OVER (
                  PARTITION BY u.feed_id
                  ORDER BY u.fetched_at DESC, u.id DESC
                ) AS feed_rank
         FROM (
           SELECT a.id, a.feed_id, a.fetched_at, a.summary, a.content,
                  a.body_origin, a.saved, f.css_selector, f.remove_selector, f.url_rewrite_rules, f.use_proxy,
                  f.auth_username, f.auth_password, f.cookie_header, f.custom_headers,
                  f.poll_suspended_reason
           FROM feeds f
           CROSS JOIN articles a ON a.feed_id = f.id
           WHERE f.enabled = 1
             AND f.fetch_full_text = 1
             AND COALESCE(f.poll_suspended_reason, '') != ?
             AND a.read = 0
             AND a.hidden = 0
             AND a.rejected = 0
             AND a.thumbs_down = 0
             AND a.saved = 0
             AND a.cleared_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM jobs crawl_active
               WHERE crawl_active.type = 'article_crawl'
                 AND crawl_active.status IN ('queued', 'processing')
                 AND CASE WHEN json_valid(crawl_active.payload) = 1
                          THEN json_extract(crawl_active.payload, '$.articleId') END = +a.id
             )
             AND ${sqlArticleNeedsEligibleCrawl('a', 'f')}
           UNION ALL
           SELECT a.id, a.feed_id, a.fetched_at, a.summary, a.content,
                  a.body_origin, a.saved, f.css_selector, f.remove_selector, f.url_rewrite_rules, f.use_proxy,
                  f.auth_username, f.auth_password, f.cookie_header, f.custom_headers,
                  f.poll_suspended_reason
           FROM articles a
           CROSS JOIN feeds f ON f.id = a.feed_id
           WHERE a.saved = 1
             AND a.rejected = 0
             AND a.thumbs_down = 0
             AND a.cleared_at IS NULL
             AND f.enabled = 1
             AND f.fetch_full_text = 1
             AND COALESCE(f.poll_suspended_reason, '') != ?
             AND NOT EXISTS (
               SELECT 1 FROM jobs crawl_active
               WHERE crawl_active.type = 'article_crawl'
                 AND crawl_active.status IN ('queued', 'processing')
                 AND CASE WHEN json_valid(crawl_active.payload) = 1
                          THEN json_extract(crawl_active.payload, '$.articleId') END = +a.id
             )
             AND ${sqlArticleNeedsEligibleCrawl('a', 'f')}
         ) u
       ) ranked
       ORDER BY ranked.feed_rank ASC, ranked.fetched_at DESC, ranked.id DESC
       LIMIT ?`,
    )
    .all(
      CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
      CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
      prelockBatchSize * 2,
    ) as CrawlBackfillCandidateRow[];

  if (preCandidates.length === 0) return 0;

  const matchedIds: string[] = [];
  for (const candidate of preCandidates) {
    if (evaluateCrawlBackfillCandidate(candidate, db, now)) {
      matchedIds.push(candidate.id);
    }
  }
  if (matchedIds.length === 0) return 0;

  return db
    .transaction(() => {
      const batchSize = getRemainingQueueCapacity(
        db,
        ARTICLE_CRAWL_JOB_TYPE,
        DEFAULT_ARTICLE_CRAWL_QUEUE_CAPACITY,
        limit,
      );
      if (batchSize === 0) return 0;

      const recheckStmt = db.prepare(
        `SELECT a.id, a.feed_id, a.summary, a.content, a.body_origin, a.saved,
                f.css_selector, f.remove_selector, f.url_rewrite_rules, f.use_proxy, f.auth_username, f.auth_password,
                f.cookie_header, f.custom_headers, f.poll_suspended_reason
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE a.id = ?
           AND f.enabled = 1
           AND f.fetch_full_text = 1
           AND COALESCE(f.poll_suspended_reason, '') != ?
           AND a.cleared_at IS NULL
           AND (a.hidden = 0 OR a.saved = 1)
           AND a.rejected = 0
           AND a.thumbs_down = 0
           AND NOT EXISTS (
             SELECT 1 FROM jobs crawl_active
             WHERE crawl_active.type = 'article_crawl'
               AND crawl_active.status IN ('queued', 'processing')
               AND CASE WHEN json_valid(crawl_active.payload) = 1
                        THEN json_extract(crawl_active.payload, '$.articleId') END = +a.id
           )
           AND ${sqlArticleNeedsEligibleCrawl('a', 'f')}`,
      );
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
      const settledStmt = db.prepare(
        `
          SELECT id, status, payload, result FROM jobs
          WHERE type = ?
            AND status IN ('completed', 'failed')
            AND CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.articleId') END = ?
          ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
        `,
      );

      let queued = 0;
      for (const candidateId of matchedIds) {
        if (queued >= batchSize) break;
        const candidate = recheckStmt.get(
          candidateId,
          CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
        ) as CrawlBackfillCandidateRow | undefined;
        if (!candidate) continue;
        const evaluated = evaluateCrawlBackfillCandidate(candidate, db, now);
        if (!evaluated) continue;
        const { settings, origin } = evaluated;
        const settledRows = settledStmt.all(
          ARTICLE_CRAWL_JOB_TYPE,
          candidate.id,
        ) as Array<{
          id: string;
          status: string;
          payload: string | null;
          result: string | null;
        }>;
        const latestCompleted = settledRows.find(
          (row) =>
            row.status === 'completed' && !isSkippedCompletedCrawlJob(row),
        );
        const latestCompletedPayload = latestCompleted
          ? parseJsonObject(latestCompleted.payload)
          : null;
        const prevCssSelector =
          latestCompletedPayload &&
          typeof latestCompletedPayload.cssSelector === 'string'
            ? latestCompletedPayload.cssSelector.trim()
            : '';
        const prevRemoveSelector =
          latestCompletedPayload &&
          typeof latestCompletedPayload.removeSelector === 'string'
            ? latestCompletedPayload.removeSelector.trim()
            : '';
        const prevUrlRewriteRules =
          latestCompletedPayload &&
          typeof latestCompletedPayload.urlRewriteRules === 'string'
            ? latestCompletedPayload.urlRewriteRules.trim()
            : '';
        const cssSelectorDiff = Boolean(
          origin === 'crawled' &&
          latestCompleted &&
          settings.cssSelector &&
          prevCssSelector !== settings.cssSelector,
        );
        const removeSelectorDiff = Boolean(
          origin === 'crawled' &&
          latestCompleted &&
          prevRemoveSelector !== settings.removeSelector,
        );
        const urlRewriteRulesDiff = Boolean(
          origin === 'crawled' &&
          latestCompleted &&
          prevUrlRewriteRules !== settings.urlRewriteRules,
        );
        const reextractSelectorCandidate =
          cssSelectorDiff || removeSelectorDiff || urlRewriteRulesDiff;
        if (
          !reextractSelectorCandidate &&
          !shouldCrawlArticleBody(
            origin,
            settings.cssSelector,
            settings.removeSelector,
          )
        ) {
          continue;
        }
        const forceFullWithSelector = Boolean(
          (settings.cssSelector || settings.removeSelector) &&
          origin === 'full',
        );
        const payload: ArticleCrawlJobPayload = {
          articleId: candidate.id,
          feedId: candidate.feed_id,
          cssSelector: settings.cssSelector,
          removeSelector: settings.removeSelector,
          urlRewriteRules: settings.urlRewriteRules,
          useProxy: settings.useProxy,
          ...(settings.authFingerprint
            ? { authFingerprint: settings.authFingerprint }
            : {}),
          ...((removeSelectorDiff || urlRewriteRulesDiff) && !candidate.saved
            ? { forceOverwrite: true }
            : {}),
          ...(cssSelectorDiff || forceFullWithSelector ? { force: true } : {}),
        };
        if (settledRows.length > 0) {
          const [existingSettled, ...extraSettled] = settledRows;
          deleteSettledJobsByIds(
            db,
            extraSettled.map((row) => row.id),
          );
          const existingSettledPayload = parseJsonObject(
            existingSettled.payload,
          );
          const prevSettledRewriteRules =
            typeof existingSettledPayload.urlRewriteRules === 'string'
              ? existingSettledPayload.urlRewriteRules.trim()
              : '';
          const sameTransport =
            Boolean(existingSettledPayload.useProxy) === settings.useProxy &&
            prevSettledRewriteRules === settings.urlRewriteRules;
          const reuse = buildSettledCrawlReuseUpdate({
            reusable: existingSettled,
            payload,
            desiredSchedule: now,
            now,
            preserveRetryFloor: sameTransport,
          });
          reuseStmt.run(
            reuse.payload,
            reuse.result,
            reuse.maxAttempts,
            reuse.scheduledAt,
            now,
            reuse.id,
          );
        } else {
          insertStmt.run(
            crypto.randomUUID(),
            ARTICLE_CRAWL_JOB_TYPE,
            JSON.stringify(payload),
            DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
            now,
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
    db?: DbConnection;
  } = {},
): number {
  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const limit = Math.max(
    1,
    Math.floor(options.limit ?? MAX_MANUAL_CRAWL_RETRY_BATCH),
  );
  const targetFeedId = options.feedId?.trim() || null;

  type FailedCrawlRow = {
    id: string;
    payload: string | null;
    result: string | null;
    article_id: string;
    feed_id: string;
    saved: number | null;
    summary: string | null;
    body_origin: string | null;
  } & ArticleFeedCrawlFields;

  const eligibleRetryWhere = sqlEligibleCrawlJobPredicate({
    jobAlias: 'j',
    articleAlias: 'a',
    feedAlias: 'f',
    includePermanent: Boolean(options.includePermanent),
  });
  const runRetry = (): number => {
    const failedRows = (
      targetFeedId !== null
        ? db
            .prepare(
              `
                SELECT j.id, j.payload, j.result,
                       a.id AS article_id, a.feed_id, a.saved, a.summary, a.content,
                       a.body_origin, a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
                       f.enabled AS feed_enabled, f.fetch_full_text AS feed_fetch_full_text,
                       f.css_selector AS feed_css_selector, f.remove_selector AS feed_remove_selector,
                       f.url_rewrite_rules AS feed_url_rewrite_rules,
                       f.use_proxy AS feed_use_proxy,
                       f.auth_username AS feed_auth_username, f.auth_password AS feed_auth_password,
                       f.cookie_header AS feed_cookie_header, f.custom_headers AS feed_custom_headers,
                       f.poll_suspended_reason AS feed_poll_suspended_reason
                FROM feeds f
                CROSS JOIN articles a ON a.feed_id = f.id
                CROSS JOIN jobs j
                  ON j.type = ?
                 AND ${sqlCrawlJobArticleIdExpr('j')} = +a.id
                 AND j.status = 'failed'
                WHERE f.id = ?
                  AND ${eligibleRetryWhere}
                  AND ${sqlIsLatestArticleCrawlJob('j', 'a')}
                ORDER BY COALESCE(j.completed_at, j.created_at) DESC, j.rowid DESC
              `,
            )
            .all(ARTICLE_CRAWL_JOB_TYPE, targetFeedId)
        : db
            .prepare(
              `
                SELECT j.id, j.payload, j.result,
                       a.id AS article_id, a.feed_id, a.saved, a.summary, a.content,
                       a.body_origin, a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
                       f.enabled AS feed_enabled, f.fetch_full_text AS feed_fetch_full_text,
                       f.css_selector AS feed_css_selector, f.remove_selector AS feed_remove_selector,
                       f.url_rewrite_rules AS feed_url_rewrite_rules,
                       f.use_proxy AS feed_use_proxy,
                       f.auth_username AS feed_auth_username, f.auth_password AS feed_auth_password,
                       f.cookie_header AS feed_cookie_header, f.custom_headers AS feed_custom_headers,
                       f.poll_suspended_reason AS feed_poll_suspended_reason
                FROM jobs j
                JOIN articles a
                  ON a.id = ${sqlCrawlJobArticleIdExpr('j')}
                JOIN feeds f ON f.id = a.feed_id
                WHERE j.type = ?
                  AND j.status = 'failed'
                  AND ${eligibleRetryWhere}
                  AND ${sqlIsLatestArticleCrawlJob('j', 'a')}
                ORDER BY COALESCE(j.completed_at, j.created_at) DESC, j.rowid DESC
              `,
            )
            .all(ARTICLE_CRAWL_JOB_TYPE)
    ) as FailedCrawlRow[];

    const seenArticleIds = new Set<string>();
    let retried = 0;

    for (const row of failedRows) {
      if (retried >= limit) break;
      if (seenArticleIds.has(row.article_id)) continue;
      seenArticleIds.add(row.article_id);

      const payloadFlags = extractCrawlPayloadFlags(row.payload);
      const origin = resolveArticleBodyOrigin({
        bodyOrigin: row.body_origin,
        summary: row.summary,
        content: row.content,
      });
      if (
        isSavedArticleBlockedFromCrawlRetry(
          {
            saved: row.saved,
            bodyOrigin: row.body_origin,
            summary: row.summary,
            content: row.content,
          },
          payloadFlags,
        )
      ) {
        continue;
      }
      const parsedResult = parseJsonObject(row.result);
      if (
        isCrawlResultBlockedFromRetry(parsedResult, {
          includePermanent: options.includePermanent,
        })
      ) {
        continue;
      }

      if (
        inspectStoredFeedSecrets({
          auth_password: row.feed_auth_password,
          cookie_header: row.feed_cookie_header,
          custom_headers: row.feed_custom_headers,
        }).hasUnreadableSecret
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
        removeSelector: row.feed_remove_selector,
        urlRewriteRules: row.feed_url_rewrite_rules,
        useProxy: row.feed_use_proxy,
        authUsername: row.feed_auth_username,
        authPassword: row.feed_auth_password,
        cookieHeader: row.feed_cookie_header,
        customHeaders: row.feed_custom_headers,
        pollSuspendedReason: row.feed_poll_suspended_reason,
      });
      const nextPayload = buildRetryArticleCrawlPayload({
        articleId: row.article_id,
        feedId: row.feed_id,
        settings,
        existingPayload: row.payload,
        saved: Boolean(row.saved),
        origin,
      });
      const retryFloor = parseRetryAt(parsedResult.retryAt) ?? 0;
      const scheduledAt = Math.max(
        now + getArticleCrawlBatchDelayMs(retried),
        retryFloor,
      );
      const nextResult =
        retryFloor > now ? JSON.stringify({ retryAt: retryFloor }) : '{}';

      requeueFailedJobAndPruneSettled(db, {
        type: ARTICLE_CRAWL_JOB_TYPE,
        jobId: row.id,
        articleId: row.article_id,
        payload: nextPayload,
        resultJson: nextResult,
        maxAttempts: DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
        scheduledAt,
        now,
      });
      retried += 1;
    }

    return retried;
  };

  return db.inTransaction ? runRetry() : db.transaction(runRetry).immediate();
}

export function retryFailedArticleCrawlsForFeed(
  feedId: string,
  options: { limit?: number; now?: number; db?: DbConnection } = {},
): number {
  return retryFailedArticleCrawls({
    feedId,
    limit: options.limit,
    now: options.now,
    includePermanent: true,
    db: options.db,
  });
}

export function enqueueFeedCrawlBackfill(
  feedId: string,
  options: { limit?: number; now?: number; db?: Database.Database } = {},
): number {
  if (!feedId) return 0;
  return enqueueFeedsCrawlBackfill([feedId], options);
}

/**
 * Queued crawls outside the bounded backfill window still carry the feed's
 * previous extraction settings; restamp them with the current settings.
 */
function restampRemainingQueuedCrawlsForFeeds(
  feedIds: string[],
  handledArticleIds: Set<string>,
  now: number,
  db: Database.Database,
): void {
  const settingsByFeedId = new Map<string, CrawlExtractionSettings>();
  const selectFeedsStmt = db.prepare(
    `SELECT f.id, f.css_selector, f.remove_selector, f.url_rewrite_rules, f.use_proxy,
            f.auth_username, f.auth_password, f.cookie_header, f.custom_headers,
            f.poll_suspended_reason
     FROM json_each(?) je
     CROSS JOIN feeds f ON f.id = je.value`,
  );
  const selectQueuedStmt = db.prepare(
    `SELECT j.id, j.payload, j.result, j.scheduled_at,
            a.id AS article_id, a.feed_id, a.saved, a.summary, a.content,
            a.body_origin
     FROM json_each(?) je
     CROSS JOIN articles a ON a.feed_id = +je.value
     CROSS JOIN jobs j
       ON j.type = ?
      AND j.status = 'queued'
      AND CASE WHEN json_valid(j.payload) = 1
               THEN json_extract(j.payload, '$.articleId') END = +a.id`,
  );
  const updateStmt = db.prepare(
    `UPDATE jobs
     SET payload = ?,
         attempts = 0,
         scheduled_at = ?,
         error_message = '',
         result = ?
     WHERE id = ? AND status = 'queued'`,
  );

  for (
    let offset = 0;
    offset < feedIds.length;
    offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
  ) {
    const chunkJson = JSON.stringify(
      feedIds.slice(offset, offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE),
    );
    const feeds = selectFeedsStmt.all(chunkJson) as Array<{
      id: string;
      css_selector: string | null;
      remove_selector: string | null;
      url_rewrite_rules: string | null;
      use_proxy: number | null;
      auth_username: string | null;
      auth_password: string | null;
      cookie_header: string | null;
      custom_headers: string | null;
      poll_suspended_reason: string | null;
    }>;
    for (const feed of feeds) {
      if (inspectStoredFeedSecrets(feed).hasUnreadableSecret) continue;
      settingsByFeedId.set(
        feed.id,
        normalizeCrawlSettings({
          cssSelector: feed.css_selector,
          removeSelector: feed.remove_selector,
          urlRewriteRules: feed.url_rewrite_rules,
          useProxy: feed.use_proxy,
          authUsername: feed.auth_username,
          authPassword: feed.auth_password,
          cookieHeader: feed.cookie_header,
          customHeaders: feed.custom_headers,
          pollSuspendedReason: feed.poll_suspended_reason,
        }),
      );
    }
    if (settingsByFeedId.size === 0) continue;

    const rows = selectQueuedStmt.all(
      chunkJson,
      ARTICLE_CRAWL_JOB_TYPE,
    ) as Array<{
      id: string;
      payload: string | null;
      result: string | null;
      scheduled_at: number | null;
      article_id: string;
      feed_id: string;
      saved: number | null;
      summary: string | null;
      content: string | null;
      body_origin: string | null;
    }>;
    for (const row of rows) {
      const settings = settingsByFeedId.get(row.feed_id);
      if (!settings || handledArticleIds.has(row.article_id)) continue;
      if (row.saved && hasStoredFullArticleBody(row)) continue;
      const existingPayload = parseJsonObject(row.payload);
      const origin = resolveArticleBodyOrigin({
        bodyOrigin: row.body_origin,
        summary: row.summary,
        content: row.content,
      });
      const forceFull = Boolean(
        (settings.cssSelector || settings.removeSelector) && origin === 'full',
      );
      const nextPayload: ArticleCrawlJobPayload = {
        articleId: row.article_id,
        feedId: row.feed_id,
        cssSelector: settings.cssSelector,
        removeSelector: settings.removeSelector,
        urlRewriteRules: settings.urlRewriteRules,
        useProxy: settings.useProxy,
        ...(!row.saved ? { forceOverwrite: true } : {}),
        ...(settings.authFingerprint
          ? { authFingerprint: settings.authFingerprint }
          : {}),
        ...(existingPayload.force === true || forceFull ? { force: true } : {}),
        ...(existingPayload.interactive === true ? { interactive: true } : {}),
      };
      const prevUrlRewriteRules =
        typeof existingPayload.urlRewriteRules === 'string'
          ? existingPayload.urlRewriteRules.trim()
          : '';
      const sameTransport =
        Boolean(existingPayload.useProxy) === settings.useProxy &&
        prevUrlRewriteRules === settings.urlRewriteRules;
      const retryFloor = sameTransport
        ? (parseRetryAt(parseJsonObject(row.result).retryAt) ?? 0)
        : 0;
      const nextSchedule = Math.max(row.scheduled_at ?? now, now, retryFloor);
      const nextResult =
        retryFloor > now ? JSON.stringify({ retryAt: retryFloor }) : '{}';
      updateStmt.run(
        JSON.stringify(nextPayload),
        nextSchedule,
        nextResult,
        row.id,
      );
    }
  }
}

export function enqueueFeedsCrawlBackfill(
  feedIds: string[],
  options: { limit?: number; now?: number; db?: Database.Database } = {},
): number {
  const uniqueFeedIds = [...new Set(feedIds.filter(Boolean))];
  if (uniqueFeedIds.length === 0) return 0;

  const db = options.db ?? getDb();
  const perFeedLimit = Math.max(
    1,
    Math.min(
      DEFAULT_FEED_CRAWL_BACKFILL_LIMIT,
      Math.floor(options.limit ?? DEFAULT_FEED_CRAWL_BACKFILL_LIMIT),
    ),
  );

  const runBackfill = (): number => {
    const candidateIds: string[] = [];
    if (uniqueFeedIds.length === 1) {
      const ids = db
        .prepare(
          `
            SELECT id
            FROM articles
            WHERE feed_id = ?
              AND hidden = 0
              AND COALESCE(read, 0) = 0
              AND COALESCE(saved, 0) = 0
              AND COALESCE(rejected, 0) = 0
              AND COALESCE(thumbs_down, 0) = 0
              AND cleared_at IS NULL
            ORDER BY COALESCE(published_at, fetched_at) DESC, id DESC
            LIMIT ?
          `,
        )
        .pluck()
        .all(uniqueFeedIds[0], perFeedLimit) as string[];
      candidateIds.push(...ids);
    } else {
      const multiSelectStmt = db
        .prepare(
          `
            SELECT a.id
            FROM json_each(?) je
            CROSS JOIN articles a
            WHERE a.id IN (
              SELECT a2.id
              FROM articles a2
              WHERE a2.feed_id = +je.value
                AND a2.hidden = 0
                AND COALESCE(a2.read, 0) = 0
                AND COALESCE(a2.saved, 0) = 0
                AND COALESCE(a2.rejected, 0) = 0
                AND COALESCE(a2.thumbs_down, 0) = 0
                AND a2.cleared_at IS NULL
              ORDER BY COALESCE(a2.published_at, a2.fetched_at) DESC, a2.id DESC
              LIMIT ?
            )
            ORDER BY CAST(je.key AS INTEGER) ASC, COALESCE(a.published_at, a.fetched_at) DESC, a.id DESC
          `,
        )
        .pluck();
      for (
        let offset = 0;
        offset < uniqueFeedIds.length;
        offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
      ) {
        const chunkJson = JSON.stringify(
          uniqueFeedIds.slice(offset, offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE),
        );
        const ids = multiSelectStmt.all(chunkJson, perFeedLimit) as string[];
        candidateIds.push(...ids);
      }
    }

    const queued =
      candidateIds.length === 0
        ? 0
        : enqueueArticleCrawlBatch(candidateIds, {
            ...(uniqueFeedIds.length === 1 ? { feedId: uniqueFeedIds[0] } : {}),
            forceOverwrite: true,
            perFeedLimit,
            now: options.now,
            db,
          });

    restampRemainingQueuedCrawlsForFeeds(
      uniqueFeedIds,
      new Set(candidateIds),
      options.now ?? Date.now(),
      db,
    );
    return queued;
  };

  return db.inTransaction
    ? runBackfill()
    : db.transaction(runBackfill).immediate();
}

const BATCH_ARTICLE_SELECT_CHUNK_SIZE = 400;
const BATCH_JOB_INSERT_CHUNK_SIZE = 100;

function readActiveArticleJobIds(
  db: Database.Database,
  type: string | readonly string[],
  articleIds: string[],
): Set<string> {
  if (!articleIds.length) return new Set();
  const types = typeof type === 'string' ? [type] : [...type];
  if (!types.length) return new Set();
  const typePredicate =
    types.length === 1
      ? 'j.type = ?'
      : `j.type IN (${types.map(() => '?').join(', ')})`;
  const rows = db
    .prepare(
      `SELECT je.value AS article_id
       FROM json_each(?) je
       WHERE EXISTS (
         SELECT 1 FROM jobs j
         WHERE ${typePredicate}
           AND j.status IN ('queued', 'processing')
           AND CASE WHEN json_valid(j.payload) = 1
                    THEN json_extract(j.payload, '$.articleId') END = +je.value
       )`,
    )
    .all(JSON.stringify(articleIds), ...types) as Array<{ article_id: string }>;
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
    activeOrQueuedIds?: Set<string>;
    forceOverwrite?: boolean;
    force?: boolean;
    allowRetryFailed?: boolean;
    limit?: number;
    perFeedLimit?: number;
  } = {},
): number {
  const forceOverwrite = Boolean(options.forceOverwrite);
  const force = Boolean(options.force);
  const allowRetryFailed = Boolean(options.allowRetryFailed);
  const perFeedCap =
    options.perFeedLimit !== undefined
      ? Math.max(
          1,
          Math.min(
            DEFAULT_FEED_CRAWL_BACKFILL_LIMIT,
            Math.floor(options.perFeedLimit),
          ),
        )
      : forceOverwrite
        ? Math.max(
            1,
            Math.min(
              DEFAULT_FEED_CRAWL_BACKFILL_LIMIT,
              Math.floor(options.limit ?? DEFAULT_FEED_CRAWL_BACKFILL_LIMIT),
            ),
          )
        : Infinity;
  const totalCap =
    options.limit !== undefined
      ? Math.max(
          1,
          forceOverwrite
            ? Math.min(
                DEFAULT_FEED_CRAWL_BACKFILL_LIMIT,
                Math.floor(options.limit),
              )
            : Math.floor(options.limit),
        )
      : Infinity;

  return runArticleBatchTransaction(
    articleIds,
    options,
    ({ uniqueIds, db, now }) => {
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
        const isForced = forceOverwrite || force ? 1 : 0;
        const rows = db
          .prepare(
            `SELECT a.id, a.feed_id, a.body_origin, a.summary, a.content,
                  COALESCE(a.saved, 0) AS saved,
                  COALESCE(f.fetch_full_text, 0) AS fetch_full_text,
                  f.css_selector, f.remove_selector, f.url_rewrite_rules, COALESCE(f.use_proxy, 0) AS use_proxy,
                  f.auth_username, f.auth_password, f.cookie_header, f.custom_headers,
                  f.poll_suspended_reason
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.id IN (${chunk.map(() => '?').join(', ')})
             AND f.enabled = 1
             AND (? = 1 OR f.fetch_full_text = 1)
             AND a.cleared_at IS NULL
             AND a.hidden = 0
             AND COALESCE(a.rejected, 0) = 0
             AND COALESCE(a.thumbs_down, 0) = 0
             AND (? = 1 OR COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)`,
          )
          .all(...chunk, isForced, isForced) as Array<{
          id: string;
          feed_id: string;
          body_origin: string | null;
          summary: string | null;
          content: string | null;
          saved: number;
          fetch_full_text: number;
          css_selector: string | null;
          remove_selector: string | null;
          url_rewrite_rules: string | null;
          use_proxy: number;
          auth_username: string | null;
          auth_password: string | null;
          cookie_header: string | null;
          custom_headers: string | null;
          poll_suspended_reason: string | null;
        }>;
        for (const row of rows) {
          if (forceOverwrite && row.saved === 1) {
            continue;
          }
          if (
            !forceOverwrite &&
            !force &&
            row.saved === 1 &&
            hasStoredFullArticleBody(row)
          ) {
            continue;
          }
          if (inspectStoredFeedSecrets(row).hasUnreadableSecret) {
            continue;
          }
          const settings = normalizeCrawlSettings({
            cssSelector: row.css_selector,
            removeSelector: row.remove_selector,
            urlRewriteRules: row.url_rewrite_rules,
            useProxy: row.use_proxy,
            authUsername: row.auth_username,
            authPassword: row.auth_password,
            cookieHeader: row.cookie_header,
            customHeaders: row.custom_headers,
            pollSuspendedReason: row.poll_suspended_reason,
          });
          const origin = resolveArticleBodyOrigin({
            bodyOrigin: row.body_origin,
            summary: row.summary,
            content: row.content,
          });
          if (
            !forceOverwrite &&
            !force &&
            !shouldCrawlArticleBody(
              origin,
              settings.cssSelector,
              settings.removeSelector,
            )
          ) {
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

      type ExistingCrawlRow = {
        id: string;
        article_id: string;
        status: string;
        payload: string | null;
        result: string | null;
        attempts: number;
        scheduled_at: number | null;
        completed_at: number | null;
        created_at: number;
      };

      const firstQueuedByArticleId = new Map<string, ExistingCrawlRow>();
      const firstProcessingByArticleId = new Map<string, ExistingCrawlRow>();
      const settledByArticleId = new Map<string, ExistingCrawlRow[]>();

      const selectExistingJobsStmt = db.prepare(
        `SELECT j.id,
              CASE WHEN json_valid(j.payload) = 1
                   THEN json_extract(j.payload, '$.articleId') END AS article_id,
              j.status, j.payload, j.result,
              COALESCE(j.attempts, 0) AS attempts,
              j.scheduled_at, j.completed_at, j.created_at
       FROM json_each(?) je
       CROSS JOIN jobs j
         ON j.type = ?
        AND CASE WHEN json_valid(j.payload) = 1
                 THEN json_extract(j.payload, '$.articleId') END = +je.value
        AND j.status IN ('queued', 'processing', 'completed', 'failed')
       ORDER BY
         CASE WHEN j.status IN ('queued', 'processing') THEN 0 ELSE 1 END ASC,
         CASE WHEN j.status IN ('queued', 'processing') THEN j.created_at END ASC,
         CASE WHEN j.status IN ('queued', 'processing') THEN j.id END ASC,
         COALESCE(j.completed_at, j.created_at) DESC,
         j.rowid DESC`,
      );

      for (
        let offset = 0;
        offset < eligibleIds.length;
        offset += BATCH_ARTICLE_SELECT_CHUNK_SIZE
      ) {
        const chunkJson = JSON.stringify(
          eligibleIds.slice(offset, offset + BATCH_ARTICLE_SELECT_CHUNK_SIZE),
        );
        const rows = selectExistingJobsStmt.all(
          chunkJson,
          ARTICLE_CRAWL_JOB_TYPE,
        ) as ExistingCrawlRow[];
        for (const row of rows) {
          if (row.status === 'queued') {
            if (!firstQueuedByArticleId.has(row.article_id)) {
              firstQueuedByArticleId.set(row.article_id, row);
            }
          } else if (row.status === 'processing') {
            if (!firstProcessingByArticleId.has(row.article_id)) {
              firstProcessingByArticleId.set(row.article_id, row);
            }
          } else {
            appendGroupedRow(settledByArticleId, row.article_id, row);
          }
        }
      }

      const dupSettledIdsToDelete: string[] = [];
      const queuedUpdates: Array<{
        id: string;
        payload: string;
        resetRetry: number;
        scheduledAt: number;
      }> = [];
      const settledReuses: SettledCrawlReuseUpdate[] = [];
      const newInserts: Array<{
        payload: ArticleCrawlJobPayload;
        scheduledAt: number;
      }> = [];

      const queuedCountByFeedId = new Map<string, number>();
      let totalQueued = 0;

      for (const articleId of eligibleIds) {
        if (totalQueued >= totalCap) break;
        const meta = eligibleMetaById.get(articleId)!;
        const effectiveFeedId = options.feedId ?? meta.feedId;
        const feedQueuedCount = queuedCountByFeedId.get(effectiveFeedId) ?? 0;
        if (feedQueuedCount >= perFeedCap) continue;

        const payload: ArticleCrawlJobPayload = {
          articleId,
          feedId: effectiveFeedId,
          cssSelector: meta.settings.cssSelector,
          removeSelector: meta.settings.removeSelector,
          urlRewriteRules: meta.settings.urlRewriteRules,
          useProxy: meta.settings.useProxy,
          ...(forceOverwrite ? { forceOverwrite: true } : {}),
          ...(meta.settings.authFingerprint
            ? { authFingerprint: meta.settings.authFingerprint }
            : {}),
          ...(force ||
          (!forceOverwrite &&
            Boolean(
              (meta.settings.cssSelector || meta.settings.removeSelector) &&
              meta.origin === 'full',
            ))
            ? { force: true }
            : {}),
        };

        const desiredSchedule =
          forceOverwrite || force
            ? now
            : now + getArticleCrawlBatchDelayMs(totalQueued);

        const existingQueued = firstQueuedByArticleId.get(articleId);
        if (existingQueued) {
          const existingPayload = parseJsonObject(existingQueued.payload);
          const matchesSettings = doesCrawlPayloadMatchSettings(
            existingPayload,
            meta.settings,
          );
          if (!forceOverwrite && !force && matchesSettings) {
            options.activeOrQueuedIds?.add(articleId);
            continue;
          }
          const forceOverwriteAdded = Boolean(
            forceOverwrite && existingPayload.forceOverwrite !== true,
          );
          const resetRetryState = forceOverwrite || !matchesSettings;
          const forceAdded = Boolean(
            payload.force === true && existingPayload.force !== true,
          );
          const activeRetryBackoffFloor =
            !resetRetryState &&
            !allowRetryFailed &&
            existingQueued.attempts > 0 &&
            existingQueued.scheduled_at != null &&
            existingQueued.scheduled_at > now
              ? existingQueued.scheduled_at
              : 0;
          const parsedExistingResult = parseJsonObject(existingQueued.result);
          const retryFloor = resetRetryState
            ? 0
            : Math.max(
                parseRetryAt(parsedExistingResult.retryAt) ?? 0,
                activeRetryBackoffFloor,
              );
          const rawDesired =
            forceOverwrite || force
              ? Math.min(existingQueued.scheduled_at ?? now, now)
              : Math.min(
                  existingQueued.scheduled_at ?? desiredSchedule,
                  desiredSchedule,
                );
          const targetSchedule = Math.max(rawDesired, retryFloor);
          if (
            resetRetryState ||
            forceOverwriteAdded ||
            forceAdded ||
            targetSchedule !== existingQueued.scheduled_at
          ) {
            const mergedPayload: ArticleCrawlJobPayload = {
              ...payload,
              ...(existingPayload.forceOverwrite === true || forceOverwrite
                ? { forceOverwrite: true }
                : {}),
              ...(existingPayload.force === true || payload.force === true
                ? { force: true }
                : {}),
              ...(existingPayload.interactive === true
                ? { interactive: true }
                : {}),
            };
            queuedUpdates.push({
              id: existingQueued.id,
              payload: JSON.stringify(mergedPayload),
              resetRetry: resetRetryState ? 1 : 0,
              scheduledAt: targetSchedule,
            });
          }
          totalQueued += 1;
          queuedCountByFeedId.set(effectiveFeedId, feedQueuedCount + 1);
          options.queuedIds?.add(articleId);
          options.activeOrQueuedIds?.add(articleId);
          continue;
        }

        const existingProcessing = firstProcessingByArticleId.get(articleId);
        if (existingProcessing) {
          options.activeOrQueuedIds?.add(articleId);
          if (
            !forceOverwrite &&
            !force &&
            doesCrawlPayloadMatchSettings(
              existingProcessing.payload,
              meta.settings,
            )
          ) {
            continue;
          }
          newInserts.push({ payload, scheduledAt: desiredSchedule });
          totalQueued += 1;
          queuedCountByFeedId.set(effectiveFeedId, feedQueuedCount + 1);
          options.queuedIds?.add(articleId);
          continue;
        }

        const settledRows = settledByArticleId.get(articleId) ?? [];
        const latestNonSkippedSettled = settledRows.find(
          (row) => !isSkippedCompletedCrawlJob(row),
        );
        if (
          !forceOverwrite &&
          !force &&
          latestNonSkippedSettled &&
          isSettledArticleCrawlBlockedByCooldown(
            latestNonSkippedSettled,
            meta.settings,
            now,
          )
        ) {
          continue;
        }

        if (settledRows.length > 0) {
          const [reusable, ...staleDuplicates] = settledRows;
          for (const dup of staleDuplicates) {
            dupSettledIdsToDelete.push(dup.id);
          }
          const preserveRetryFloor =
            !allowRetryFailed &&
            !force &&
            !forceOverwrite &&
            doesCrawlPayloadMatchSettings(reusable.payload, meta.settings);
          settledReuses.push(
            buildSettledCrawlReuseUpdate({
              reusable,
              payload,
              desiredSchedule,
              now,
              preserveRetryFloor,
            }),
          );
        } else {
          newInserts.push({ payload, scheduledAt: desiredSchedule });
        }

        totalQueued += 1;
        queuedCountByFeedId.set(effectiveFeedId, feedQueuedCount + 1);
        options.queuedIds?.add(articleId);
        options.activeOrQueuedIds?.add(articleId);
      }

      deleteSettledJobsByIds(db, dupSettledIdsToDelete);

      forEachChunk(queuedUpdates, BATCH_JOB_INSERT_CHUNK_SIZE, (chunk) => {
        db.prepare(
          `
          UPDATE jobs
          SET payload = json_extract(u.value, '$.payload'),
              attempts = CASE WHEN CAST(json_extract(u.value, '$.resetRetry') AS INTEGER) = 1 THEN 0 ELSE attempts END,
              scheduled_at = CAST(json_extract(u.value, '$.scheduledAt') AS INTEGER),
              error_message = CASE WHEN CAST(json_extract(u.value, '$.resetRetry') AS INTEGER) = 1 THEN '' ELSE error_message END,
              result = CASE WHEN CAST(json_extract(u.value, '$.resetRetry') AS INTEGER) = 1 THEN '{}' ELSE result END
          FROM json_each(?) AS u
          WHERE jobs.id = json_extract(u.value, '$.id')
            AND +jobs.status = 'queued'
        `,
        ).run(JSON.stringify(chunk));
      });

      requeueSettledCrawlJobsBatch(db, settledReuses, now);

      if (newInserts.length > 0) {
        insertQueuedJobsBatch(
          db,
          ARTICLE_CRAWL_JOB_TYPE,
          newInserts.map((item) => item.payload),
          DEFAULT_ARTICLE_CRAWL_MAX_ATTEMPTS,
          now,
          (idx) => newInserts[idx].scheduledAt,
        );
      }

      return totalQueued;
    },
  );
}

function cleanUpgradedCrawlResult(
  base: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = { ...base, upgraded: true };
  if (typeof cleaned.status !== 'string' || cleaned.status === 'failed') {
    cleaned.status = 'upgraded';
  }
  delete cleaned.retryable;
  delete cleaned.permanent;
  delete cleaned.retryAt;
  delete cleaned.cooldownUntil;
  delete cleaned.httpStatus;
  delete cleaned.ssrfBlocked;
  delete cleaned.concurrentFailed;
  delete cleaned.concurrentErrorMessage;
  return cleaned;
}

function mergeSettledCrawlJobState(input: {
  existingStatus: 'completed' | 'failed';
  existingResultRaw: string | Record<string, unknown> | null | undefined;
  existingErrorMessage?: string | null;
  incomingDisposition: 'completed' | 'failed';
  incomingResult: Record<string, unknown>;
  incomingErrorMessage: string;
  now: number;
}): {
  disposition: 'completed' | 'failed';
  result: Record<string, unknown>;
  errorMessage: string;
} {
  const existingResult =
    typeof input.existingResultRaw === 'string'
      ? parseJsonObject(input.existingResultRaw)
      : input.existingResultRaw && typeof input.existingResultRaw === 'object'
        ? input.existingResultRaw
        : {};
  const existingUpgraded = existingResult.upgraded === true;
  const incomingUpgraded = input.incomingResult.upgraded === true;

  if (incomingUpgraded) {
    const merged: Record<string, unknown> = {
      ...existingResult,
      ...input.incomingResult,
    };
    if (input.incomingResult.promptUnchanged !== true) {
      delete merged.promptUnchanged;
    }
    return {
      disposition: 'completed',
      result: cleanUpgradedCrawlResult(merged),
      errorMessage: '',
    };
  }

  if (existingUpgraded) {
    return {
      disposition: 'completed',
      result: cleanUpgradedCrawlResult({
        ...input.incomingResult,
        ...existingResult,
      }),
      errorMessage: '',
    };
  }

  const mergedRetryAt = mergeRetryAt(
    existingResult.retryAt,
    input.incomingResult.retryAt,
  );
  const mergedCooldownUntil = mergeRetryAt(
    existingResult.cooldownUntil,
    input.incomingResult.cooldownUntil,
  );
  const hasActiveBackoff =
    (mergedRetryAt !== undefined && mergedRetryAt > input.now) ||
    (mergedCooldownUntil !== undefined && mergedCooldownUntil > input.now);

  if (
    input.incomingDisposition === 'failed' ||
    (input.existingStatus === 'failed' && hasActiveBackoff)
  ) {
    const ssrfBlocked =
      input.incomingResult.ssrfBlocked === true ||
      existingResult.ssrfBlocked === true;
    const retryable =
      !ssrfBlocked &&
      (input.incomingResult.retryable === true ||
        existingResult.retryable === true ||
        (mergedRetryAt !== undefined && mergedRetryAt > input.now));
    const httpStatus =
      typeof input.incomingResult.httpStatus === 'number'
        ? input.incomingResult.httpStatus
        : typeof existingResult.httpStatus === 'number'
          ? existingResult.httpStatus
          : undefined;
    const baseResult: Record<string, unknown> =
      input.incomingDisposition === 'failed'
        ? { ...existingResult, ...input.incomingResult }
        : { ...input.incomingResult, ...existingResult };
    baseResult.upgraded = false;
    baseResult.status = 'failed';
    baseResult.retryable = retryable;
    baseResult.permanent = !retryable;
    if (mergedRetryAt !== undefined) {
      baseResult.retryAt = mergedRetryAt;
    }
    const effectiveCooldown =
      retryable &&
      (mergedCooldownUntil !== undefined || mergedRetryAt !== undefined)
        ? Math.max(mergedCooldownUntil ?? 0, mergedRetryAt ?? 0)
        : mergedCooldownUntil;
    if (effectiveCooldown !== undefined && effectiveCooldown > 0) {
      baseResult.cooldownUntil = effectiveCooldown;
    }
    if (httpStatus !== undefined) {
      baseResult.httpStatus = httpStatus;
    }
    if (ssrfBlocked) {
      baseResult.ssrfBlocked = true;
    }
    delete baseResult.concurrentFailed;
    delete baseResult.concurrentErrorMessage;
    return {
      disposition: 'failed',
      result: baseResult,
      errorMessage:
        input.incomingErrorMessage ||
        input.existingErrorMessage ||
        'Failed to extract full text from publisher',
    };
  }

  const completedResult: Record<string, unknown> = {
    ...existingResult,
    ...input.incomingResult,
  };
  if (mergedRetryAt !== undefined) {
    completedResult.retryAt = mergedRetryAt;
  }
  if (mergedCooldownUntil !== undefined) {
    completedResult.cooldownUntil = mergedCooldownUntil;
  }
  delete completedResult.concurrentFailed;
  delete completedResult.concurrentErrorMessage;
  return {
    disposition: input.incomingDisposition,
    result: completedResult,
    errorMessage: input.incomingErrorMessage,
  };
}

export function settleArticleCrawlJob(
  articleId: string,
  disposition: 'completed' | 'failed',
  options: {
    feedId?: string;
    result?: Record<string, unknown>;
    errorMessage?: string;
    retryable?: boolean;
    retryAt?: number;
    httpStatus?: number;
    recordIfMissing?: boolean;
    now?: number;
  } = {},
): void {
  const db = getDb();
  const now = options.now ?? Date.now();
  const rawResult = options.result ?? {};
  const retryAt = mergeRetryAt(options.retryAt, rawResult.retryAt);
  const effectiveRetryable =
    typeof options.retryable === 'boolean'
      ? options.retryable
      : typeof rawResult.retryable === 'boolean'
        ? rawResult.retryable
        : undefined;
  const effectiveHttpStatus =
    typeof options.httpStatus === 'number'
      ? options.httpStatus
      : typeof rawResult.httpStatus === 'number'
        ? rawResult.httpStatus
        : undefined;
  const cooldownUntil = mergeRetryAt(
    rawResult.cooldownUntil,
    disposition === 'failed' && effectiveRetryable === true
      ? Math.max(now + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS, retryAt ?? 0)
      : undefined,
  );
  const mergedResult: Record<string, unknown> = {
    ...rawResult,
    ...(disposition === 'failed' && effectiveRetryable !== undefined
      ? { retryable: effectiveRetryable, permanent: !effectiveRetryable }
      : {}),
    ...(disposition === 'failed' && retryAt !== undefined ? { retryAt } : {}),
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    ...(disposition === 'failed' && effectiveHttpStatus !== undefined
      ? { httpStatus: effectiveHttpStatus }
      : {}),
  };
  const serializedResult = JSON.stringify(mergedResult);
  const errorMessage =
    disposition === 'failed'
      ? options.errorMessage || 'Failed to extract full text from publisher'
      : '';
  const upgraded = rawResult.upgraded === true;

  const feedMeta = db
    .prepare(
      `
        SELECT a.feed_id, f.css_selector, f.remove_selector, f.url_rewrite_rules, f.use_proxy,
               f.auth_username, f.auth_password, f.cookie_header, f.custom_headers,
               f.poll_suspended_reason
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE a.id = ?
      `,
    )
    .get(articleId) as
    | {
        feed_id: string;
        css_selector: string | null;
        remove_selector: string | null;
        url_rewrite_rules: string | null;
        use_proxy: number | null;
        auth_username: string | null;
        auth_password: string | null;
        cookie_header: string | null;
        custom_headers: string | null;
        poll_suspended_reason: string | null;
      }
    | undefined;
  const settings = normalizeCrawlSettings({
    cssSelector: feedMeta?.css_selector,
    removeSelector: feedMeta?.remove_selector,
    urlRewriteRules: feedMeta?.url_rewrite_rules,
    useProxy: feedMeta?.use_proxy,
    authUsername: feedMeta?.auth_username,
    authPassword: feedMeta?.auth_password,
    cookieHeader: feedMeta?.cookie_header,
    customHeaders: feedMeta?.custom_headers,
    pollSuspendedReason: feedMeta?.poll_suspended_reason,
  });
  const effectiveFeedId = options.feedId || feedMeta?.feed_id;
  const payloadObj = buildBaseArticleCrawlPayload(
    articleId,
    effectiveFeedId,
    settings,
  );
  const serializedPayload = JSON.stringify(payloadObj);

  let settledQueuedJob = false;
  let finalUpgraded = upgraded;
  db.transaction(() => {
    const queued = readActiveJobByStatus(
      ARTICLE_CRAWL_JOB_TYPE,
      'articleId',
      articleId,
      'queued',
    );
    if (queued) {
      const queuedMatchesSettings = doesCrawlPayloadMatchSettings(
        queued.payload,
        settings,
      );
      const queuedPayloadWithoutAuth = { ...queued.payload };
      delete (queuedPayloadWithoutAuth as Record<string, unknown>)
        .authFingerprint;
      delete (queuedPayloadWithoutAuth as Record<string, unknown>)
        .removeSelector;
      delete (queuedPayloadWithoutAuth as Record<string, unknown>)
        .urlRewriteRules;
      const mergedQueuedPayload = JSON.stringify({
        ...queuedPayloadWithoutAuth,
        ...payloadObj,
      } satisfies ArticleCrawlJobPayload);

      const existingQueuedRetryAt = mergeRetryAt(
        queued.result?.retryAt,
        Number(queued.attempts || 0) > 0 &&
          queued.scheduledAt != null &&
          queued.scheduledAt > now
          ? queued.scheduledAt
          : undefined,
      );
      const existingQueuedCooldown = parseRetryAt(queued.result?.cooldownUntil);

      if (
        !upgraded &&
        queuedMatchesSettings &&
        Number(queued.attempts || 0) > 0 &&
        existingQueuedRetryAt !== undefined &&
        existingQueuedRetryAt > now
      ) {
        const nextRetryAt =
          mergeRetryAt(existingQueuedRetryAt, retryAt) ?? existingQueuedRetryAt;
        const nextCooldown = mergeRetryAt(
          existingQueuedCooldown,
          cooldownUntil,
        );
        const nextScheduledAt = Math.max(queued.scheduledAt ?? 0, nextRetryAt);
        const nextQueuedResult: Record<string, unknown> = {
          ...queued.result,
          retryAt: nextRetryAt,
          ...(nextCooldown !== undefined
            ? { cooldownUntil: nextCooldown }
            : {}),
          ...(effectiveHttpStatus !== undefined
            ? { httpStatus: effectiveHttpStatus }
            : {}),
        };
        db.prepare(
          `
            UPDATE jobs
            SET payload = ?, result = ?, scheduled_at = ?
            WHERE id = ? AND status = 'queued'
          `,
        ).run(
          mergedQueuedPayload,
          JSON.stringify(nextQueuedResult),
          nextScheduledAt,
          queued.id,
        );
        return;
      }

      const settledQueuedState = queuedMatchesSettings
        ? mergeSettledCrawlJobState({
            existingStatus:
              existingQueuedRetryAt !== undefined && existingQueuedRetryAt > now
                ? 'failed'
                : disposition,
            existingResultRaw: {
              ...queued.result,
              ...(existingQueuedRetryAt !== undefined
                ? { retryAt: existingQueuedRetryAt, retryable: true }
                : {}),
            },
            existingErrorMessage: queued.errorMessage,
            incomingDisposition: disposition,
            incomingResult: mergedResult,
            incomingErrorMessage: errorMessage,
            now,
          })
        : {
            disposition,
            result: mergedResult,
            errorMessage,
          };
      finalUpgraded = settledQueuedState.result.upgraded === true;

      db.prepare(
        `
          UPDATE jobs
          SET status = ?, payload = ?, result = ?, error_message = ?,
              completed_at = ?, started_at = NULL, scheduled_at = NULL
          WHERE id = ? AND status = 'queued'
        `,
      ).run(
        settledQueuedState.disposition,
        mergedQueuedPayload,
        JSON.stringify(settledQueuedState.result),
        settledQueuedState.errorMessage,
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

    const processing = readActiveJobByStatus(
      ARTICLE_CRAWL_JOB_TYPE,
      'articleId',
      articleId,
      'processing',
    );
    if (processing) {
      if (doesCrawlPayloadMatchSettings(processing.payload, settings)) {
        const existingProcessingResult = processing.result ?? {};
        let nextProcessingResult: Record<string, unknown>;
        if (upgraded) {
          const mergedProcessing: Record<string, unknown> = {
            ...existingProcessingResult,
            ...mergedResult,
          };
          if (mergedResult.promptUnchanged !== true) {
            delete mergedProcessing.promptUnchanged;
          }
          nextProcessingResult = cleanUpgradedCrawlResult(mergedProcessing);
        } else if (existingProcessingResult.upgraded === true) {
          nextProcessingResult = cleanUpgradedCrawlResult({
            ...mergedResult,
            ...existingProcessingResult,
          });
          finalUpgraded = true;
        } else if (disposition === 'failed') {
          const nextRetryAt = mergeRetryAt(
            existingProcessingResult.retryAt,
            retryAt,
          );
          const nextCooldown = mergeRetryAt(
            existingProcessingResult.cooldownUntil,
            cooldownUntil,
          );
          nextProcessingResult = {
            ...existingProcessingResult,
            ...mergedResult,
            concurrentFailed: true,
            concurrentErrorMessage: errorMessage,
            ...(nextRetryAt !== undefined ? { retryAt: nextRetryAt } : {}),
            ...(nextCooldown !== undefined
              ? { cooldownUntil: nextCooldown }
              : {}),
          };
        } else {
          const nextRetryAt = mergeRetryAt(
            existingProcessingResult.retryAt,
            retryAt,
          );
          const nextCooldown = mergeRetryAt(
            existingProcessingResult.cooldownUntil,
            cooldownUntil,
          );
          nextProcessingResult = {
            ...mergedResult,
            ...existingProcessingResult,
            ...(nextRetryAt !== undefined ? { retryAt: nextRetryAt } : {}),
            ...(nextCooldown !== undefined
              ? { cooldownUntil: nextCooldown }
              : {}),
          };
        }
        db.prepare(
          `
            UPDATE jobs
            SET result = ?
            WHERE id = ? AND status = 'processing'
          `,
        ).run(JSON.stringify(nextProcessingResult), processing.id);
      }
      return;
    }

    const settledRows = db
      .prepare(
        `
          SELECT id, status, payload, result, error_message FROM jobs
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
      error_message: string | null;
    }>;

    if (settledRows.length > 0) {
      const [latestSettled, ...extraSettled] = settledRows;
      deleteSettledJobsByIds(
        db,
        extraSettled.map((row) => row.id),
      );
      const latestMatchesSettings = doesCrawlPayloadMatchSettings(
        latestSettled.payload,
        settings,
      );
      if (
        !options.recordIfMissing &&
        latestSettled.status !== 'failed' &&
        !(disposition === 'completed' && upgraded)
      ) {
        return;
      }
      const mergedSettled = latestMatchesSettings
        ? mergeSettledCrawlJobState({
            existingStatus:
              latestSettled.status === 'failed' ? 'failed' : 'completed',
            existingResultRaw: latestSettled.result,
            existingErrorMessage: latestSettled.error_message,
            incomingDisposition: disposition,
            incomingResult: mergedResult,
            incomingErrorMessage: errorMessage,
            now,
          })
        : {
            disposition,
            result: mergedResult,
            errorMessage,
          };
      finalUpgraded = mergedSettled.result.upgraded === true;
      const mergedSettledResultJson = JSON.stringify(mergedSettled.result);

      if (
        latestSettled.status === mergedSettled.disposition &&
        latestMatchesSettings &&
        !finalUpgraded
      ) {
        db.prepare(
          `
            UPDATE jobs
            SET payload = ?, result = ?, error_message = ?, completed_at = ?
            WHERE id = ? AND status != 'processing'
          `,
        ).run(
          serializedPayload,
          mergedSettledResultJson,
          mergedSettled.errorMessage,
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
        mergedSettled.disposition,
        serializedPayload,
        mergedSettledResultJson,
        mergedSettled.errorMessage,
        now,
        latestSettled.id,
      );
      return;
    }

    if (!options.recordIfMissing) return;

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

  if ((settledQueuedJob || disposition === 'failed') && !finalUpgraded) {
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

  const job = enqueueJob(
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
  if (job) {
    db.prepare(
      `UPDATE article_ai_metadata
       SET analysis_error = ''
       WHERE article_id = ?
         AND analysis_status = 'ready'
         AND COALESCE(analysis_error, '') != ''`,
    ).run(articleId);
  }
  return job;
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
  markTrackedReadyRowsWithChangedPromptsStale(db, now, uniqueIds);

  const candidateRows = db
    .prepare(
      `SELECT a.id, a.feed_id, a.title, a.author, a.categories,
              a.summary, a.content, a.hidden, a.saved,
              am.id AS metadata_id, am.created_at AS metadata_created_at,
              am.analysis_status, am.processed_at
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
           OR (
             am.analysis_status = 'ready'
             AND NOT ${sqlArticleReadyRefreshTerminallyFailed('a', 'am', '+a.id')}
             AND (
               am.processed_at IS NULL
               OR EXISTS (
                 SELECT 1 FROM jobs c
                 WHERE c.type = 'article_crawl'
                   AND c.status = 'completed'
                   AND CASE WHEN json_valid(c.payload) = 1
                            THEN json_extract(c.payload, '$.articleId') END = +a.id
                   AND CASE WHEN json_valid(c.result) = 1
                            THEN json_extract(c.result, '$.upgraded') END = 1
                   AND COALESCE(
                     CASE WHEN json_valid(c.result) = 1
                          THEN json_extract(c.result, '$.promptUnchanged') END,
                     0
                   ) != 1
                   AND COALESCE(c.completed_at, c.created_at) > am.processed_at
               )
             )
           )
         )
         AND NOT ${sqlHasPermanentTruncationFailure('a', 'am')}
         AND NOT EXISTS (
           SELECT 1 FROM jobs crawl
           WHERE crawl.type = 'article_crawl'
             AND crawl.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(crawl.payload) = 1
                      THEN json_extract(crawl.payload, '$.articleId') END = +a.id
         )`,
    )
    .all(JSON.stringify(uniqueIds)) as AiBackfillCandidateRow[];

  if (candidateRows.length === 0) return 0;

  const markReadyStale = db.prepare(
    `UPDATE article_ai_metadata
     SET analysis_error = '', processed_at = NULL
     WHERE article_id = ? AND analysis_status = 'ready'`,
  );
  const resetMetadata = db.prepare(
    `UPDATE article_ai_metadata
     SET analysis_status = 'pending', analysis_error = '', processed_at = NULL
     WHERE article_id = ? AND analysis_status IN ('failed', 'skipped')`,
  );

  let queued = 0;
  for (const row of candidateRows) {
    if (!hasArticleAnalysisText(row.summary, row.content)) continue;
    if (!canAnalyzeExistingArticle(row.id, { interactive: false, now, db })) {
      continue;
    }
    const interactiveRefresh =
      Boolean(row.hidden) &&
      !row.saved &&
      hasInteractiveCrawlUpgrade(row.id, db);
    if (row.analysis_status === 'ready') {
      if (
        row.processed_at != null &&
        row.metadata_id &&
        row.metadata_created_at != null &&
        hasMatchingPersistedPromptSnapshot(db, row.id, {
          metadataId: row.metadata_id,
          metadataCreatedAt: row.metadata_created_at,
          title: row.title,
          author: row.author,
          categories: row.categories,
          summary: row.summary,
          content: row.content,
        })
      ) {
        continue;
      }
      if (
        !row.hidden ||
        (!hasExplicitHide(row.id, db) &&
          (Boolean(row.saved) || interactiveRefresh))
      ) {
        markReadyStale.run(row.id);
      }
    }

    const job = enqueueAiProcess(row.id, {
      feedId: row.feed_id,
      now,
      ...(interactiveRefresh ? { interactive: true } : {}),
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
  return runArticleBatchTransaction(
    articleIds,
    options,
    ({ uniqueIds, db, now }) => {
      if (options.feedId) {
        const feed = db
          .prepare('SELECT enabled FROM feeds WHERE id = ?')
          .get(options.feedId) as { enabled: number } | undefined;
        if (feed && !feed.enabled) return 0;
      }

      const ineligibleIds = new Set<string>();
      const feedIdByArticleId = new Map<string, string>();
      for (const row of loadAiArticleEligibilityRows(db, uniqueIds)) {
        feedIdByArticleId.set(row.id, row.feed_id);
        if (
          !row.feed_enabled ||
          row.cleared_at != null ||
          row.rejected ||
          row.thumbs_down ||
          (row.read && !row.saved) ||
          (row.hidden && !row.saved) ||
          (row.hidden &&
            row.saved &&
            !canAnalyzeExistingArticle(row.id, { db }))
        ) {
          ineligibleIds.add(row.id);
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
        const resolvedFeedId =
          options.feedId ?? feedIdByArticleId.get(articleId);
        payloads.push({
          articleId,
          ...(resolvedFeedId ? { feedId: resolvedFeedId } : {}),
        });
      }

      const inserted = insertQueuedJobsBatch(
        db,
        AI_PROCESS_JOB_TYPE,
        payloads,
        DEFAULT_AI_PROCESS_MAX_ATTEMPTS,
        now,
      );
      if (inserted > 0) {
        clearReadyAiMetadataErrors(
          db,
          payloads.map((item) => item.articleId),
        );
      }
      return inserted;
    },
  );
}

export type AiRetryBatchCandidate = {
  articleId: string;
  feedId?: string;
  interactive?: boolean;
  manual?: boolean;
};

export function enqueueAiRetryBatch(
  candidates: readonly AiRetryBatchCandidate[],
  options: {
    now?: number;
    limit?: number;
    db?: Database.Database;
    trustedHiddenEligibility?: boolean;
  } = {},
): string[] {
  const deduped = new Map<string, AiRetryBatchCandidate>();
  for (const candidate of candidates) {
    const articleId = candidate.articleId.trim();
    if (!articleId) continue;
    const prev = deduped.get(articleId);
    if (!prev) {
      deduped.set(articleId, { ...candidate, articleId });
    } else if (candidate.interactive && !prev.interactive) {
      prev.interactive = true;
    }
  }
  const uniqueCandidates = [...deduped.values()];
  if (!uniqueCandidates.length) return [];

  const maxQueued =
    options.limit === undefined
      ? uniqueCandidates.length
      : Math.max(0, Math.floor(options.limit));
  if (maxQueued <= 0) return [];

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const runBatch = (): string[] => {
    const uniqueIds = uniqueCandidates.map((item) => item.articleId);
    const ineligibleIds = new Set<string>();
    const articleMetaById = new Map<
      string,
      { feedId: string; read: boolean; saved: boolean; hidden: boolean }
    >();

    for (const row of loadAiArticleEligibilityRows(db, uniqueIds)) {
      const read = Boolean(row.read);
      const saved = Boolean(row.saved);
      const hidden = Boolean(row.hidden);
      articleMetaById.set(row.id, {
        feedId: row.feed_id,
        read,
        saved,
        hidden,
      });
      const candidate = deduped.get(row.id);
      if (
        !row.feed_enabled ||
        row.cleared_at != null ||
        row.rejected ||
        row.thumbs_down ||
        ((hidden || (read && !saved)) &&
          !options.trustedHiddenEligibility &&
          !canAnalyzeExistingArticle(row.id, {
            interactive: candidate?.interactive,
            now,
            db,
          }))
      ) {
        ineligibleIds.add(row.id);
      }
    }

    const unseededFeedIds = [
      ...new Set(
        uniqueCandidates
          .filter(
            (item) =>
              !articleMetaById.has(item.articleId) && Boolean(item.feedId),
          )
          .map((item) => item.feedId as string),
      ),
    ];
    if (unseededFeedIds.length > 0) {
      const disabledFeedIds = new Set(
        (
          db
            .prepare(
              `SELECT id FROM feeds
               WHERE enabled = 0
                 AND id IN (SELECT value FROM json_each(?))`,
            )
            .all(JSON.stringify(unseededFeedIds)) as Array<{ id: string }>
        ).map((row) => row.id),
      );
      for (const item of uniqueCandidates) {
        if (
          !articleMetaById.has(item.articleId) &&
          item.feedId &&
          disabledFeedIds.has(item.feedId)
        ) {
          ineligibleIds.add(item.articleId);
        }
      }
    }

    const eligibleCandidates = uniqueCandidates.filter(
      (item) => !ineligibleIds.has(item.articleId),
    );
    if (!eligibleCandidates.length) return [];

    const activeIds = readActiveArticleJobIds(
      db,
      [AI_PROCESS_JOB_TYPE, ARTICLE_CRAWL_JOB_TYPE],
      eligibleCandidates.map((item) => item.articleId),
    );

    const payloads: AiProcessJobPayload[] = [];
    const queuedIds: string[] = [];
    for (const item of eligibleCandidates) {
      if (activeIds.has(item.articleId)) continue;
      const meta = articleMetaById.get(item.articleId);
      const resolvedFeedId = item.feedId ?? meta?.feedId;
      const includeInteractive = meta
        ? Boolean(item.interactive) && !meta.saved && (meta.hidden || meta.read)
        : Boolean(item.interactive);
      payloads.push({
        articleId: item.articleId,
        ...(resolvedFeedId ? { feedId: resolvedFeedId } : {}),
        ...(includeInteractive ? { interactive: true } : {}),
        ...(item.manual ? { manual: true } : {}),
      });
      queuedIds.push(item.articleId);
      if (queuedIds.length >= maxQueued) break;
    }

    if (!payloads.length) return [];

    insertQueuedJobsBatch(
      db,
      AI_PROCESS_JOB_TYPE,
      payloads,
      DEFAULT_AI_PROCESS_MAX_ATTEMPTS,
      now,
    );
    clearReadyAiMetadataErrors(db, queuedIds);
    return queuedIds;
  };

  return db.inTransaction ? runBatch() : db.transaction(runBatch).immediate();
}

export function enqueueJevProcessBatch(
  articleIds: string[],
  options: { feedId?: string; now?: number; db?: Database.Database } = {},
): number {
  if (!isRankingProviderConfigured()) return 0;
  return runArticleBatchTransaction(
    articleIds,
    options,
    ({ uniqueIds, db, now }) => {
      const feedIdByArticleId = new Map<string, string>();
      forEachChunk(uniqueIds, BATCH_ARTICLE_SELECT_CHUNK_SIZE, (chunk) => {
        const rows = db
          .prepare(
            `SELECT a.id, a.feed_id FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           WHERE a.id IN (${chunk.map(() => '?').join(', ')})
             AND f.enabled = 1
             AND a.cleared_at IS NULL
             AND COALESCE(a.hidden, 0) = 0
             AND COALESCE(a.rejected, 0) = 0
             AND COALESCE(a.thumbs_down, 0) = 0
             AND (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)`,
          )
          .all(...chunk) as Array<{ id: string; feed_id: string }>;
        for (const row of rows) {
          feedIdByArticleId.set(row.id, row.feed_id);
        }
      });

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
    },
  );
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
         ORDER BY CASE WHEN status = 'processing' THEN 0 ELSE 1 END ASC,
                  created_at ASC, id ASC`,
      )
      .all(JEV_PROCESS_JOB_TYPE, articleId) as RawJobRow[];
    const queued = activeRows.find((row) => row.status === 'queued');
    if (queued) {
      const nextPayload = parseJsonObject(queued.payload);
      delete nextPayload.backfill;
      nextPayload.feedback = true;
      db.prepare(
        `UPDATE jobs
         SET scheduled_at = CASE
               WHEN attempts = 0 THEN MIN(COALESCE(scheduled_at, ?), ?)
               ELSE scheduled_at
             END,
             error_message = '',
             payload = ?
         WHERE id = ? AND status = 'queued'`,
      ).run(now, now, JSON.stringify(nextPayload), queued.id);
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

/**
 * Returns true when a visible article in an enabled feed has settled all
 * eligible full-text extraction and AI enrichment work (completed, skipped,
 * failed, or ineligible) and is therefore ready for ranking.
 */
export function isArticleReadyForRanking(
  articleId: string,
  options: { waveAware?: boolean } = {},
): boolean {
  const db = getDb();
  const aiEnabled = isAiProcessingConfigured() ? 1 : 0;
  const aiGateSql = options.waveAware
    ? sqlArticleAiWaveHeld('a')
    : sqlArticleAiUnsettled('a');
  const row = db
    .prepare(
      `SELECT 1
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE a.id = ?
         AND f.enabled = 1
         AND a.cleared_at IS NULL
         AND (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
         AND COALESCE(a.hidden, 0) = 0
         AND COALESCE(a.rejected, 0) = 0
         AND COALESCE(a.thumbs_down, 0) = 0
         AND NOT ${sqlArticleCrawlUnsettled('a', 'f')}
         AND (? = 0 OR NOT ${aiGateSql})`,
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
  const prelockRemainingCapacity = getRemainingUngatedJevQueueCapacity(db);
  const prelockBatchSize = Math.min(limit, prelockRemainingCapacity);
  if (prelockBatchSize === 0) return 0;

  const now = options.now ?? Date.now();
  const aiProcessingEnabled = isAiProcessingConfigured();
  const feedbackRevision = getRankingFeedbackRevision(db);
  const latestFeedbackAt = getLatestRankingFeedbackTimestamp(db);
  const failedCooldownCutoff = now - FAILED_JEV_BACKFILL_COOLDOWN_MS;

  const jevTombstoneNotExistsSql = `NOT EXISTS (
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
            AND CASE WHEN json_valid(j.result) = 1
                     THEN COALESCE(json_extract(j.result, '$.skipped'), 0)
                     ELSE 0 END != 1
            AND CASE WHEN json_valid(j.result) = 1
                     THEN COALESCE(json_extract(j.result, '$.processed'), 1)
                     ELSE 1 END != 0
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
  )`;

  const backfillRecoveryExpr = `CASE WHEN EXISTS (
    SELECT 1 FROM jobs j
    WHERE j.type = 'jev_process'
      AND CASE WHEN json_valid(j.payload) = 1
               THEN json_extract(j.payload, '$.articleId') END = +a.id
      AND j.status = 'failed'
      AND COALESCE(j.completed_at, j.created_at) <= ?
  ) THEN 1 ELSE 0 END`;

  const preCandidates = db
    .prepare(
      `WITH active_jev_counts AS (
         SELECT
           CASE WHEN json_valid(active_jev.payload) = 1
                THEN json_extract(active_jev.payload, '$.feedId') END AS feed_id,
           COUNT(*) AS active_count
         FROM jobs active_jev
         WHERE active_jev.type = 'jev_process'
           AND active_jev.status IN ('queued', 'processing')
           AND CASE WHEN json_valid(active_jev.payload) = 1
                    THEN json_extract(active_jev.payload, '$.feedId') END IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM jobs crawl
             WHERE crawl.type = 'article_crawl'
               AND crawl.status IN ('queued', 'processing')
               AND CASE WHEN json_valid(crawl.payload) = 1
                        THEN json_extract(crawl.payload, '$.articleId') END =
                   CASE WHEN json_valid(active_jev.payload) = 1
                        THEN json_extract(active_jev.payload, '$.articleId') END
           )
         GROUP BY feed_id
       )
       SELECT id, feed_id, backfill_recovery
       FROM (
         SELECT a.id, a.feed_id, a.fetched_at,
                ${backfillRecoveryExpr} AS backfill_recovery,
                COALESCE(ajc.active_count, 0) + ROW_NUMBER() OVER (
                  PARTITION BY a.feed_id
                  ORDER BY a.fetched_at DESC, a.id DESC
                ) AS feed_rank
         FROM feeds f
         CROSS JOIN articles a INDEXED BY idx_articles_jev_feed_backfill ON a.feed_id = f.id
         LEFT JOIN active_jev_counts ajc ON ajc.feed_id = a.feed_id
         WHERE f.enabled = 1
           AND a.cleared_at IS NULL
           AND a.jev_score IS NULL
           AND a.hidden = 0
           AND a.rejected = 0
           AND a.thumbs_down = 0
           AND (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
           AND NOT EXISTS (
             SELECT 1 FROM ranking_refresh_queue r
             WHERE r.article_id = a.id
           )
           AND NOT ${sqlArticleCrawlUnsettled('a', 'f')}
           AND (? = 0 OR NOT ${sqlArticleAiWaveHeld('a')})
           AND ${jevTombstoneNotExistsSql}
       ) ranked
       ORDER BY ranked.feed_rank ASC, ranked.fetched_at DESC, ranked.id DESC
       LIMIT ?`,
    )
    .all(
      failedCooldownCutoff,
      aiProcessingEnabled ? 1 : 0,
      latestFeedbackAt,
      latestFeedbackAt,
      latestFeedbackAt,
      feedbackRevision,
      latestFeedbackAt,
      failedCooldownCutoff,
      prelockBatchSize * 2,
    ) as Array<{
    id: string;
    feed_id: string;
    backfill_recovery: number;
  }>;

  if (preCandidates.length === 0) return 0;

  const recheckStmt = db.prepare(
    `SELECT a.id, a.feed_id,
            ${backfillRecoveryExpr} AS backfill_recovery
     FROM articles a
     JOIN feeds f ON f.id = a.feed_id
     WHERE a.id IN (SELECT value FROM json_each(?))
       AND f.enabled = 1
       AND a.cleared_at IS NULL
       AND a.jev_score IS NULL
       AND a.hidden = 0
       AND a.rejected = 0
       AND a.thumbs_down = 0
       AND (COALESCE(a.read, 0) = 0 OR COALESCE(a.saved, 0) = 1)
       AND NOT EXISTS (
         SELECT 1 FROM ranking_refresh_queue r
         WHERE r.article_id = a.id
       )
       AND NOT ${sqlArticleCrawlUnsettled('a', 'f')}
       AND (? = 0 OR NOT ${sqlArticleAiWaveHeld('a')})
       AND ${jevTombstoneNotExistsSql}`,
  );
  const serializedCandidateIds = JSON.stringify(
    preCandidates.map((candidate) => candidate.id),
  );

  const enqueueTx = db.transaction(() => {
    const remainingCapacity = getRemainingUngatedJevQueueCapacity(db);
    const batchSize = Math.min(limit, remainingCapacity);
    if (batchSize === 0) return 0;

    const txFeedbackRevision = getRankingFeedbackRevision(db);
    const txLatestFeedbackAt =
      txFeedbackRevision === feedbackRevision
        ? latestFeedbackAt
        : getLatestRankingFeedbackTimestamp(db);

    const verifiedRows = recheckStmt.all(
      failedCooldownCutoff,
      serializedCandidateIds,
      aiProcessingEnabled ? 1 : 0,
      txLatestFeedbackAt,
      txLatestFeedbackAt,
      txLatestFeedbackAt,
      txFeedbackRevision,
      txLatestFeedbackAt,
      failedCooldownCutoff,
    ) as Array<{
      id: string;
      feed_id: string;
      backfill_recovery: number;
    }>;
    const verifiedById = new Map(verifiedRows.map((row) => [row.id, row]));

    const payloads: JevProcessJobPayload[] = [];
    for (const candidate of preCandidates) {
      if (payloads.length >= batchSize) break;
      const verified = verifiedById.get(candidate.id);
      if (!verified) continue;
      payloads.push({
        articleId: verified.id,
        feedId: verified.feed_id,
        backfill: true,
        ...(verified.backfill_recovery ? { backfillRecovery: true } : {}),
      });
    }

    if (payloads.length === 0) return 0;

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

export function retryFailedJevJobs(
  options: { limit?: number; now?: number } = {},
): number {
  if (!isRankingProviderConfigured()) return 0;

  const db = getDb();
  const now = options.now ?? Date.now();
  const limit = Math.max(
    1,
    Math.floor(options.limit ?? MAX_MANUAL_JEV_RETRY_BATCH),
  );

  const runRetry = (): number => {
    getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, now);

    const candidates = db
      .prepare(
        `
          SELECT
            a.id AS article_id,
            a.feed_id AS feed_id,
            MAX(COALESCE(j.completed_at, j.created_at, a.jev_processed_at, 0)) AS failed_at
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          LEFT JOIN jobs j
            ON j.type = ?
           AND j.status = 'failed'
           AND CASE WHEN json_valid(j.payload) = 1
                    THEN json_extract(j.payload, '$.articleId') END = +a.id
          WHERE f.enabled = 1
            AND a.cleared_at IS NULL
            AND COALESCE(a.hidden, 0) = 0
            AND COALESCE(a.rejected, 0) = 0
            AND COALESCE(a.thumbs_down, 0) = 0
            AND (
              j.id IS NOT NULL
              OR (a.jev_score IS NULL AND COALESCE(a.jev_error, '') != '')
            )
            AND (a.jev_score IS NULL OR COALESCE(a.jev_error, '') != '')
            AND NOT EXISTS (
              SELECT 1 FROM jobs active
              WHERE active.type = ?
                AND active.status IN ('queued', 'processing')
                AND CASE WHEN json_valid(active.payload) = 1
                         THEN json_extract(active.payload, '$.articleId') END = +a.id
            )
          GROUP BY a.id
          ORDER BY failed_at DESC, a.id DESC
          LIMIT ?
        `,
      )
      .all(JEV_PROCESS_JOB_TYPE, JEV_PROCESS_JOB_TYPE, limit) as Array<{
      article_id: string;
      feed_id: string;
      failed_at: number;
    }>;

    const findLatestFailedJob = db.prepare(
      `
        SELECT id FROM jobs
        WHERE type = ?
          AND status = 'failed'
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
        LIMIT 1
      `,
    );
    const clearArticleJevError = db.prepare(
      `
        UPDATE articles
        SET jev_error = ''
        WHERE id = ? AND COALESCE(jev_error, '') != ''
      `,
    );

    let retried = 0;
    for (const candidate of candidates) {
      if (
        readActiveJob(JEV_PROCESS_JOB_TYPE, 'articleId', candidate.article_id)
      ) {
        continue;
      }
      const nextPayload: JevProcessJobPayload = {
        articleId: candidate.article_id,
        feedId: candidate.feed_id,
      };
      const existingFailed = findLatestFailedJob.get(
        JEV_PROCESS_JOB_TYPE,
        candidate.article_id,
      ) as { id: string } | undefined;

      if (existingFailed) {
        const updatedChanges = requeueFailedJobAndPruneSettled(db, {
          type: JEV_PROCESS_JOB_TYPE,
          jobId: existingFailed.id,
          articleId: candidate.article_id,
          payload: nextPayload,
          maxAttempts: DEFAULT_JEV_PROCESS_MAX_ATTEMPTS,
          scheduledAt: now,
          now,
        });
        if (updatedChanges === 0) continue;
      } else {
        insertQueuedJobRecord(db, {
          type: JEV_PROCESS_JOB_TYPE,
          payload: nextPayload,
          maxAttempts: DEFAULT_JEV_PROCESS_MAX_ATTEMPTS,
          now,
        });
      }
      clearArticleJevError.run(candidate.article_id);
      retried += 1;
    }

    return retried;
  };

  return db.inTransaction ? runRetry() : db.transaction(runRetry).immediate();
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
  const currentSecretFingerprint = getAiSecretKeyFingerprint();
  const storedSecretFingerprint = readStoredAiSecretFingerprint(db);
  const secretFingerprintChanged = Boolean(
    currentSecretFingerprint &&
    storedSecretFingerprint &&
    storedSecretFingerprint !== currentSecretFingerprint,
  );
  const needsSecretFingerprintPersist = Boolean(
    currentSecretFingerprint &&
    storedSecretFingerprint !== currentSecretFingerprint,
  );

  if (onlyWhenIdle) {
    if (
      countActiveJobsByType(db, AI_PROCESS_JOB_TYPE) > 0 ||
      (!secretFingerprintChanged &&
        getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now) > now)
    ) {
      return 0;
    }
  }
  const prelockBatchSize = getRemainingQueueCapacity(
    db,
    AI_PROCESS_JOB_TYPE,
    DEFAULT_AI_QUEUE_CAPACITY,
    limit,
  );
  if (prelockBatchSize === 0) {
    return 0;
  }

  const cooldownCutoff = now - FAILED_AI_BACKFILL_COOLDOWN_MS;

  // Run read-only prompt-snapshot and pending-metadata checks outside any write
  // lock; open short IMMEDIATE transactions only when state actually changes.
  markTrackedReadyRowsWithChangedPromptsStale(db, now, {
    wrapWritesInImmediate: true,
  });
  const ineligiblePendingIds = findIneligiblePendingAiMetadataArticleIds(
    now,
    db,
  );
  if (ineligiblePendingIds.length > 0) {
    db.transaction(() => {
      settlePendingAiMetadataIfIneligibleForArticles(
        ineligiblePendingIds,
        now,
        db,
      );
    }).immediate();
  }

  const activeScopeExpr = '(SELECT active_model_scope FROM secret_ctx)';
  const recentStaleCutoffSql = String(
    Math.floor(now - RECENT_AI_STALE_UPGRADE_WINDOW_MS),
  );
  const eligibleStateSql = sqlArticleEligibleForBackgroundAi(
    'a',
    'am',
    recentStaleCutoffSql,
  );
  const staleReadyStatusSql = `(
    am.analysis_status = 'ready'
    AND (
      am.processed_at IS NULL
      OR EXISTS (
        SELECT 1 FROM jobs c
        WHERE c.type = 'article_crawl'
          AND c.status = 'completed'
          AND CASE WHEN json_valid(c.payload) = 1
                   THEN json_extract(c.payload, '$.articleId') END = +a.id
          AND CASE WHEN json_valid(c.result) = 1
                   THEN json_extract(c.result, '$.upgraded') END = 1
          AND COALESCE(
            CASE WHEN json_valid(c.result) = 1
                 THEN json_extract(c.result, '$.promptUnchanged') END,
            0
          ) != 1
          AND COALESCE(c.completed_at, c.created_at) > am.processed_at
      )
    )
  )`;
  const metadataCandidateSql = `(
    (? = 1 AND (
      am.article_id IS NULL
      OR am.analysis_status IN ('pending', 'failed', 'skipped')
      OR ${staleReadyStatusSql}
    ))
    OR (? = 0 AND (
      am.analysis_status = 'pending'
      OR (
        ${staleReadyStatusSql}
        AND (
          NOT ${sqlArticleReadyRefreshTerminallyFailed('a', 'am', '+a.id', activeScopeExpr)}
          OR (SELECT secret_changed FROM secret_ctx) = 1
          OR EXISTS (
            SELECT 1 FROM jobs ai_ready_secret_mismatch
            WHERE ai_ready_secret_mismatch.type = 'ai_process'
              AND ai_ready_secret_mismatch.status = 'failed'
              AND CASE WHEN json_valid(ai_ready_secret_mismatch.payload) = 1
                       THEN json_extract(ai_ready_secret_mismatch.payload, '$.articleId') END = +a.id
              AND NOT ${sqlAiJobMatchesSecretContext('ai_ready_secret_mismatch')}
          )
        )
      )
      OR (
        am.article_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM jobs ai_prior_fail
          WHERE ai_prior_fail.type = ?
            AND ai_prior_fail.status = 'failed'
            AND CASE WHEN json_valid(ai_prior_fail.payload) = 1
                     THEN json_extract(ai_prior_fail.payload, '$.articleId') END = +a.id
            AND ${sqlAiJobMatchesSecretContext('ai_prior_fail')}
            AND (
              ${sqlAiFailedJobMatchesCurrentRefresh('ai_prior_fail', 'a', '+a.id', activeScopeExpr)}
              OR ${sqlAiIdentityUnavailableFailureActive('ai_prior_fail', 'a', '+a.id')}
            )
        )
      )
    ))
  )`;
  const aiBackfillRecoverySql = `CASE WHEN (
    (
      (
        am.analysis_status = 'failed'
        OR ${sqlArticleReadyRefreshTerminallyFailed('a', 'am', '+a.id', activeScopeExpr)}
      )
      AND (SELECT secret_changed FROM secret_ctx) = 0
      AND NOT EXISTS (
        SELECT 1 FROM jobs j_prev_mismatch
        WHERE j_prev_mismatch.type = 'ai_process'
          AND j_prev_mismatch.status = 'failed'
          AND CASE WHEN json_valid(j_prev_mismatch.payload) = 1
                   THEN json_extract(j_prev_mismatch.payload, '$.articleId') END = +a.id
          AND NOT ${sqlAiJobMatchesSecretContext('j_prev_mismatch')}
      )
    )
    OR EXISTS (
      SELECT 1 FROM jobs j_prev_fail
      WHERE j_prev_fail.type = ?
        AND j_prev_fail.status = 'failed'
        AND CASE WHEN json_valid(j_prev_fail.payload) = 1
                 THEN json_extract(j_prev_fail.payload, '$.articleId') END = +a.id
        AND ${sqlAiJobMatchesSecretContext('j_prev_fail')}
        AND (
          ${sqlAiFailedJobMatchesCurrentRefresh('j_prev_fail', 'a', '+a.id', activeScopeExpr)}
          OR ${sqlAiIdentityUnavailableFailureActive('j_prev_fail', 'a', '+a.id')}
        )
    )
  ) THEN 1 ELSE 0 END`;
  const commonTailFiltersSql = `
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
    AND NOT ${sqlHasPermanentTruncationFailure('a', 'am', activeScopeExpr)}
    AND (
      ? = 0
      OR (
        NOT (
          am.analysis_status = 'failed'
          AND (SELECT secret_changed FROM secret_ctx) = 0
          AND COALESCE(am.processed_at, am.created_at, 0) > ?
          AND NOT EXISTS (
            SELECT 1 FROM jobs ai_meta_mismatch
            WHERE ai_meta_mismatch.type = 'ai_process'
              AND ai_meta_mismatch.status = 'failed'
              AND CASE WHEN json_valid(ai_meta_mismatch.payload) = 1
                       THEN json_extract(ai_meta_mismatch.payload, '$.articleId') END = +a.id
              AND NOT ${sqlAiJobMatchesSecretContext('ai_meta_mismatch')}
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM jobs ai_fail
          WHERE ai_fail.type = ?
            AND ai_fail.status = 'failed'
            AND CASE WHEN json_valid(ai_fail.payload) = 1
                     THEN json_extract(ai_fail.payload, '$.articleId') END = +a.id
            AND ${sqlAiJobMatchesSecretContext('ai_fail')}
            AND (
              ${sqlAiFailedJobMatchesCurrentRefresh('ai_fail', 'a', '+a.id', activeScopeExpr)}
              OR ${sqlAiIdentityUnavailableFailureActive('ai_fail', 'a', '+a.id')}
            )
            AND (
              COALESCE(ai_fail.completed_at, ai_fail.created_at) > ?
              OR CASE WHEN json_valid(ai_fail.payload) = 1
                      THEN json_extract(ai_fail.payload, '$.aiBackfillRecovery') END = 1
            )
        )
      )
    )`;

  const selectCandidates = db.prepare(
    `WITH secret_ctx(current_fp, secret_changed, active_model_scope) AS (
       SELECT ?, ?, ${sqlActiveAiModelScope()}
     )
     SELECT id, feed_id, title, author, categories, summary, content,
            hidden, saved, updated_at, metadata_id, metadata_created_at,
            analysis_status, processed_at, ai_backfill_recovery
     FROM (
       SELECT a.id, a.feed_id, a.title, a.author, a.categories,
              a.summary, a.content, a.hidden, a.saved, a.updated_at, u.fetched_at,
              am.id AS metadata_id, am.created_at AS metadata_created_at,
              am.analysis_status, am.processed_at,
              ${aiBackfillRecoverySql} AS ai_backfill_recovery,
              u.priority_tier,
              ROW_NUMBER() OVER (
                PARTITION BY a.feed_id, u.priority_tier
                ORDER BY u.fetched_at DESC, u.article_id DESC
              ) AS feed_rank
       FROM (
         SELECT a.id AS article_id, a.feed_id, a.fetched_at, 0 AS priority_tier
         FROM feeds f
         CROSS JOIN articles a INDEXED BY idx_articles_ai_unread_backfill ON a.feed_id = f.id
         WHERE f.enabled = 1
           AND a.cleared_at IS NULL
           AND a.read = 0
           AND a.hidden = 0
           AND a.rejected = 0
           AND a.thumbs_down = 0
           AND a.saved = 0
         UNION ALL
         SELECT a.id AS article_id, a.feed_id, a.fetched_at, 0 AS priority_tier
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         WHERE a.saved = 1
           AND a.cleared_at IS NULL
           AND a.rejected = 0
           AND a.thumbs_down = 0
           AND f.enabled = 1
         UNION ALL
         SELECT a.id AS article_id, a.feed_id, a.fetched_at, 1 AS priority_tier
         FROM article_ai_metadata am
         JOIN articles a ON a.id = am.article_id
         JOIN feeds f ON f.id = a.feed_id
         WHERE am.analysis_status = 'ready'
           AND am.processed_at IS NULL
           AND a.read = 1
           AND a.saved = 0
           AND a.cleared_at IS NULL
           AND a.rejected = 0
           AND a.thumbs_down = 0
           AND f.enabled = 1
           AND ${sqlArticleHasRecentStaleAiUpgrade('a', 'am', recentStaleCutoffSql, { requireNullProcessedAt: true })}
         UNION ALL
         SELECT a.id AS article_id, a.feed_id, a.fetched_at, 1 AS priority_tier
         FROM (
           SELECT DISTINCT
             CASE WHEN json_valid(c_recent.payload) = 1
                  THEN json_extract(c_recent.payload, '$.articleId') END AS article_id
           FROM jobs c_recent
           WHERE c_recent.type = 'article_crawl'
             AND c_recent.status = 'completed'
             AND CASE WHEN json_valid(c_recent.result) = 1
                      THEN json_extract(c_recent.result, '$.upgraded') END = 1
             AND CASE WHEN json_valid(c_recent.result) = 1
                      THEN json_extract(c_recent.result, '$.source') END IN ('app_open', 'manual', 'archive')
             AND COALESCE(c_recent.completed_at, c_recent.created_at) >= ${recentStaleCutoffSql}
         ) rc
         JOIN articles a ON a.id = rc.article_id
         JOIN feeds f ON f.id = a.feed_id
         JOIN article_ai_metadata am ON am.article_id = a.id
         WHERE am.analysis_status = 'ready'
           AND am.processed_at IS NOT NULL
           AND a.read = 1
           AND a.saved = 0
           AND a.cleared_at IS NULL
           AND a.rejected = 0
           AND a.thumbs_down = 0
           AND f.enabled = 1
           AND ${sqlArticleHasRecentStaleAiUpgrade('a', 'am', recentStaleCutoffSql)}
       ) u
       JOIN articles a ON a.id = u.article_id
       JOIN feeds f ON f.id = a.feed_id
       LEFT JOIN article_ai_metadata am ON am.article_id = a.id
       WHERE ${metadataCandidateSql}
         AND a.id NOT IN (SELECT value FROM json_each(?))
         ${commonTailFiltersSql}
         AND (
           COALESCE(am.analysis_status, '') = 'pending'
           OR TRIM(COALESCE(a.summary, '')) != ''
           OR TRIM(COALESCE(a.content, '')) != ''
         )
     ) ranked
     ORDER BY ranked.priority_tier ASC, ranked.feed_rank ASC, ranked.fetched_at DESC, ranked.id DESC
     LIMIT ?`,
  );

  const targetCandidateCount = prelockBatchSize * 2;
  const queryLimit = prelockBatchSize * 4;
  const seenIds = new Set<string>();
  const matchedCandidateIds: string[] = [];
  const matchedCandidateMetaById = new Map<
    string,
    {
      updated_at: number | null;
      metadata_id: string | null;
      metadata_created_at: number | null;
    }
  >();
  const pendingToSkipIds: string[] = [];
  const MAX_AI_BACKFILL_SCAN_PASSES = 10;
  let passes = 0;

  while (
    matchedCandidateIds.length < targetCandidateCount &&
    passes < MAX_AI_BACKFILL_SCAN_PASSES
  ) {
    passes += 1;
    const seenBeforePass = seenIds.size;
    const serializedSkipIds =
      seenIds.size > 0 ? JSON.stringify([...seenIds]) : '[]';
    const candidates = selectCandidates.all(
      currentSecretFingerprint,
      secretFingerprintChanged ? 1 : 0,
      AI_PROCESS_JOB_TYPE,
      includeFailed ? 1 : 0,
      includeFailed ? 1 : 0,
      AI_PROCESS_JOB_TYPE,
      serializedSkipIds,
      AI_PROCESS_JOB_TYPE,
      AI_PROCESS_JOB_TYPE,
      respectFailureCooldown ? 1 : 0,
      cooldownCutoff,
      AI_PROCESS_JOB_TYPE,
      cooldownCutoff,
      queryLimit,
    ) as Array<
      AiBackfillCandidateRow & {
        updated_at: number | null;
        ai_backfill_recovery: number;
      }
    >;

    if (candidates.length === 0) break;

    for (const article of candidates) {
      if (seenIds.has(article.id)) continue;
      seenIds.add(article.id);
      if (!hasArticleAnalysisText(article.summary, article.content)) {
        if (article.analysis_status === 'pending') {
          pendingToSkipIds.push(article.id);
        }
        continue;
      }
      if (
        !canAnalyzeExistingArticle(article.id, {
          interactive: false,
          now,
          db,
        })
      ) {
        if (article.analysis_status === 'pending') {
          pendingToSkipIds.push(article.id);
        }
        continue;
      }
      if (
        article.analysis_status === 'ready' &&
        article.processed_at != null &&
        article.metadata_id &&
        article.metadata_created_at != null &&
        hasMatchingPersistedPromptSnapshot(db, article.id, {
          metadataId: article.metadata_id,
          metadataCreatedAt: article.metadata_created_at,
          title: article.title,
          author: article.author,
          categories: article.categories,
          summary: article.summary,
          content: article.content,
        })
      ) {
        continue;
      }
      matchedCandidateIds.push(article.id);
      matchedCandidateMetaById.set(article.id, {
        updated_at: article.updated_at,
        metadata_id: article.metadata_id,
        metadata_created_at: article.metadata_created_at,
      });
      if (matchedCandidateIds.length >= targetCandidateCount) break;
    }

    if (
      matchedCandidateIds.length >= targetCandidateCount ||
      candidates.length < queryLimit ||
      seenIds.size === seenBeforePass
    ) {
      break;
    }
  }

  if (
    matchedCandidateIds.length === 0 &&
    pendingToSkipIds.length === 0 &&
    !needsSecretFingerprintPersist
  ) {
    return 0;
  }

  // Prepare write-phase statements outside the IMMEDIATE lock so SQLite
  // compilation and planning never hold the write lock.
  const matchedIdPlaceholders = matchedCandidateIds.map(() => '?').join(', ');
  const recheckCandidates =
    matchedCandidateIds.length > 0
      ? db.prepare(
          `WITH secret_ctx(current_fp, secret_changed, active_model_scope) AS (
             SELECT ?, ?, ${sqlActiveAiModelScope()}
           )
           SELECT a.id, a.feed_id, a.read, a.hidden, a.saved, a.updated_at,
                  am.id AS metadata_id, am.created_at AS metadata_created_at,
                  am.analysis_status, am.processed_at,
                  ${aiBackfillRecoverySql} AS ai_backfill_recovery
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           LEFT JOIN article_ai_metadata am ON am.article_id = a.id
           WHERE a.id IN (${matchedIdPlaceholders})
             AND f.enabled = 1
             AND a.cleared_at IS NULL
             AND a.rejected = 0
             AND a.thumbs_down = 0
             AND ${eligibleStateSql}
             AND ${metadataCandidateSql}
             ${commonTailFiltersSql}`,
        )
      : null;
  const recheckArticleBody =
    matchedCandidateIds.length > 0
      ? db.prepare(
          `SELECT title, author, categories, summary, content
           FROM articles
           WHERE id = ?`,
        )
      : null;
  const insertQueuedJob =
    matchedCandidateIds.length > 0 ? prepareQueuedJobInsert(db) : null;
  const markReadyStale =
    matchedCandidateIds.length > 0
      ? db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_error = '', processed_at = NULL
           WHERE article_id = ? AND analysis_status = 'ready'`,
        )
      : null;
  const resetMetadata =
    matchedCandidateIds.length > 0
      ? db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_status = 'pending', analysis_error = '', processed_at = NULL
           WHERE article_id = ? AND analysis_status IN ('failed', 'skipped')`,
        )
      : null;
  const clearFailedJobs =
    matchedCandidateIds.length > 0
      ? db.prepare(
          `DELETE FROM jobs
           WHERE type = ? AND status = 'failed'
             AND CASE WHEN json_valid(payload) = 1
                      THEN json_extract(payload, '$.articleId') END = ?`,
        )
      : null;

  return db
    .transaction(() => {
      if (secretFingerprintChanged) {
        db.prepare('DELETE FROM app_settings WHERE key IN (?, ?)').run(
          `provider_cooldown_${AI_PROCESS_JOB_TYPE}`,
          AI_COOLDOWN_SECRET_FINGERPRINT_SETTING,
        );
      }
      if (needsSecretFingerprintPersist) {
        db.prepare(
          `INSERT INTO app_settings (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(AI_SECRET_KEY_FINGERPRINT_SETTING, currentSecretFingerprint, now);
      }

      for (const articleId of pendingToSkipIds) {
        settlePendingAiMetadataAsSkipped(articleId, now, db);
      }

      if (
        matchedCandidateIds.length === 0 ||
        !recheckCandidates ||
        !insertQueuedJob ||
        !markReadyStale ||
        !resetMetadata ||
        !clearFailedJobs
      ) {
        return 0;
      }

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

      const verifiedRows = recheckCandidates.all(
        currentSecretFingerprint,
        secretFingerprintChanged ? 1 : 0,
        AI_PROCESS_JOB_TYPE,
        ...matchedCandidateIds,
        includeFailed ? 1 : 0,
        includeFailed ? 1 : 0,
        AI_PROCESS_JOB_TYPE,
        AI_PROCESS_JOB_TYPE,
        AI_PROCESS_JOB_TYPE,
        respectFailureCooldown ? 1 : 0,
        cooldownCutoff,
        AI_PROCESS_JOB_TYPE,
        cooldownCutoff,
      ) as Array<{
        id: string;
        feed_id: string;
        read: number;
        hidden: number;
        saved: number;
        updated_at: number | null;
        metadata_id: string | null;
        metadata_created_at: number | null;
        analysis_status: string | null;
        processed_at: number | null;
        ai_backfill_recovery: number;
      }>;
      const verifiedById = new Map(verifiedRows.map((row) => [row.id, row]));

      let queued = 0;
      for (const candidateId of matchedCandidateIds) {
        if (queued >= batchSize) break;
        const article = verifiedById.get(candidateId);
        if (!article) continue;

        const prevMeta = matchedCandidateMetaById.get(candidateId);
        const contentOrMetadataChanged =
          !prevMeta ||
          article.updated_at !== prevMeta.updated_at ||
          (article.analysis_status === 'ready' &&
            article.processed_at != null &&
            (article.metadata_id !== prevMeta.metadata_id ||
              article.metadata_created_at !== prevMeta.metadata_created_at));
        let refreshedBody: {
          title: string;
          author: string | null;
          categories: string | null;
          summary: string | null;
          content: string | null;
        } | null = null;
        if (contentOrMetadataChanged && recheckArticleBody) {
          refreshedBody =
            (recheckArticleBody.get(article.id) as {
              title: string;
              author: string | null;
              categories: string | null;
              summary: string | null;
              content: string | null;
            } | null) ?? null;
          if (
            !refreshedBody ||
            !hasArticleAnalysisText(
              refreshedBody.summary,
              refreshedBody.content,
            )
          ) {
            if (article.analysis_status === 'pending') {
              settlePendingAiMetadataAsSkipped(article.id, now, db);
            }
            continue;
          }
        }
        const needsExtraEligibilityCheck =
          Boolean(article.hidden) || (Boolean(article.read) && !article.saved);
        if (
          needsExtraEligibilityCheck &&
          !canAnalyzeExistingArticle(article.id, {
            interactive: false,
            now,
            db,
          })
        ) {
          if (article.analysis_status === 'pending') {
            settlePendingAiMetadataAsSkipped(article.id, now, db);
          }
          continue;
        }
        const interactiveRefresh =
          Boolean(article.hidden) &&
          !article.saved &&
          hasInteractiveCrawlUpgrade(article.id, db);
        if (article.analysis_status === 'ready') {
          if (
            refreshedBody &&
            article.processed_at != null &&
            article.metadata_id &&
            article.metadata_created_at != null &&
            hasMatchingPersistedPromptSnapshot(db, article.id, {
              metadataId: article.metadata_id,
              metadataCreatedAt: article.metadata_created_at,
              title: refreshedBody.title,
              author: refreshedBody.author,
              categories: refreshedBody.categories,
              summary: refreshedBody.summary,
              content: refreshedBody.content,
            })
          ) {
            continue;
          }
          if (
            !article.hidden ||
            (!hasExplicitHide(article.id, db) &&
              (Boolean(article.saved) || interactiveRefresh))
          ) {
            markReadyStale.run(article.id);
          }
        }
        clearFailedJobs.run(AI_PROCESS_JOB_TYPE, article.id);
        insertQueuedJob({
          type: AI_PROCESS_JOB_TYPE,
          payload: {
            articleId: article.id,
            feedId: article.feed_id,
            ...(interactiveRefresh ? { interactive: true } : {}),
            ...(onlyWhenIdle && article.ai_backfill_recovery
              ? { aiBackfillRecovery: true }
              : {}),
            ...(currentSecretFingerprint
              ? { secretFingerprint: currentSecretFingerprint }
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
                 CASE WHEN status = 'queued' THEN created_at END ASC,
                 CASE WHEN status != 'queued'
                   THEN COALESCE(completed_at, started_at, created_at)
                 END DESC,
                 created_at DESC,
                 CASE WHEN status = 'queued' THEN id END ASC,
                 rowid DESC
        LIMIT 1
      `,
    )
    .get(FEED_FETCH_JOB_TYPE, feedId) as RawJobRow | undefined;
  return row ? toJobRecord(row) : null;
}

const ALL_FEED_SCOPED_JOB_TYPES = [
  FEED_FETCH_JOB_TYPE,
  ARTICLE_CRAWL_JOB_TYPE,
  AI_PROCESS_JOB_TYPE,
  JEV_PROCESS_JOB_TYPE,
] as const;

function buildFeedJobRowidSubquery(options: {
  status?: JobStatus;
  types: readonly [string, ...string[]];
}): {
  sql: string;
  bindParams: (serializedFeedIds: string) => string[];
} {
  const isActiveOnly =
    options.status === 'queued' || options.status === 'processing';
  const statusClause = options.status
    ? isActiveOnly
      ? "AND j.status IN ('queued', 'processing') AND j.status = ?"
      : 'AND j.status = ?'
    : '';
  const typeClause =
    options.types.length === 1
      ? 'j.type = ?'
      : `j.type IN (${options.types.map(() => '?').join(', ')})`;

  const sql = `
    SELECT j.rowid
    FROM json_each(?) je
    CROSS JOIN jobs j
      ON ${typeClause}
     ${statusClause}
     AND CASE WHEN json_valid(j.payload) = 1
              THEN json_extract(j.payload, '$.feedId') END = +je.value
    UNION
    SELECT j.rowid
    FROM json_each(?) je
    CROSS JOIN articles a ON a.feed_id = +je.value
    CROSS JOIN jobs j
      ON ${typeClause}
     ${statusClause}
     AND CASE WHEN json_valid(j.payload) = 1
              THEN json_extract(j.payload, '$.articleId') END = +a.id
  `;

  return {
    sql,
    bindParams: (serializedFeedIds: string) => {
      const branchParams = [
        serializedFeedIds,
        ...options.types,
        ...(options.status ? [options.status] : []),
      ];
      return [...branchParams, ...branchParams];
    },
  };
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
  const types = options.types ?? ALL_FEED_SCOPED_JOB_TYPES;
  const subquery = buildFeedJobRowidSubquery({
    status: options.status,
    types,
  });
  const serializedFeedIds =
    options.serializedFeedIds ?? JSON.stringify(feedIds);
  const statusGuard = options.status ? 'AND +status = ?' : '';
  const params = [
    ...subquery.bindParams(serializedFeedIds),
    ...(options.status ? [options.status] : []),
  ];

  return db
    .prepare(`DELETE FROM jobs WHERE rowid IN (${subquery.sql}) ${statusGuard}`)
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
  const isLiveDb = db === getDb();
  const crawlSubquery = buildFeedJobRowidSubquery({
    status: 'queued',
    types: [ARTICLE_CRAWL_JOB_TYPE],
  });
  const affectedRows = isLiveDb
    ? (db
        .prepare(
          `
            SELECT DISTINCT CASE WHEN json_valid(payload) = 1
                                 THEN json_extract(payload, '$.articleId') END AS article_id
            FROM jobs
            WHERE rowid IN (${crawlSubquery.sql})
              AND +status = 'queued'
          `,
        )
        .all(...crawlSubquery.bindParams(serializedFeedIds)) as Array<{
        article_id: string | null;
      }>)
    : [];
  const deleted = deleteFeedMatchingJobs(db, feedIds, {
    status: 'queued',
    types: [ARTICLE_CRAWL_JOB_TYPE],
    serializedFeedIds,
  });
  if (isLiveDb) {
    for (const row of affectedRows) {
      if (row.article_id) {
        queueFallbackScoringAfterTerminalCrawl(row.article_id);
      }
    }
  }
  return deleted;
}

export function cancelQueuedFeedFetchJobsForFeeds(
  feedIds: string[],
  now = Date.now(),
  db = getDb(),
): number {
  if (feedIds.length === 0) return 0;
  const serializedFeedIds = JSON.stringify(feedIds);
  return db
    .prepare(
      `
        DELETE FROM jobs
        WHERE rowid IN (
          SELECT j.rowid
          FROM json_each(?) je
          CROSS JOIN jobs j
            ON j.type = ?
           AND j.status IN ('queued', 'processing')
           AND j.status = 'queued'
           AND CASE WHEN json_valid(j.payload) = 1
                    THEN json_extract(j.payload, '$.feedId') END = +je.value
        )
          AND +status = 'queued'
          AND COALESCE(
                CASE WHEN json_valid(result) = 1
                     THEN CAST(json_extract(result, '$.retryAt') AS INTEGER) END,
                0
              ) <= ?
      `,
    )
    .run(serializedFeedIds, FEED_FETCH_JOB_TYPE, now).changes;
}

export function cancelQueuedArticleWorkForFeeds(
  feedIds: string[],
  db = getDb(),
): number {
  if (feedIds.length === 0) return 0;
  const serializedFeedIds = JSON.stringify(feedIds);
  const now = Date.now();
  const aiQueuedSubquery = buildFeedJobRowidSubquery({
    status: 'queued',
    types: [AI_PROCESS_JOB_TYPE],
  });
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
            WHERE j.rowid IN (${aiQueuedSubquery.sql})
              AND +j.status = 'queued'
          )
        )
        OR (
          analysis_status = 'pending'
          AND article_id IN (
            SELECT a.id FROM json_each(?) je
            CROSS JOIN articles a ON a.feed_id = +je.value
          )
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM jobs active_ai
        WHERE active_ai.type = ?
          AND active_ai.status IN ('queued', 'processing')
          AND active_ai.status = 'processing'
          AND CASE WHEN json_valid(active_ai.payload) = 1
                   THEN json_extract(active_ai.payload, '$.articleId') END = +article_ai_metadata.article_id
      )
    `,
  ).run(
    now,
    ...aiQueuedSubquery.bindParams(serializedFeedIds),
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
          SELECT a.id FROM json_each(?) je
          CROSS JOIN articles a ON a.feed_id = +je.value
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
  dbOrNow?: Database.Database | number,
  maybeNow?: number,
): number {
  const db =
    typeof dbOrNow === 'object' && dbOrNow !== null ? dbOrNow : getDb();
  const now =
    typeof dbOrNow === 'number'
      ? dbOrNow
      : typeof maybeNow === 'number'
        ? maybeNow
        : Date.now();
  const key = `provider_cooldown_${type}`;
  const row = db
    .prepare(
      'SELECT CAST(value AS INTEGER) AS due FROM app_settings WHERE key = ?',
    )
    .get(key) as { due: number } | undefined;
  const rawDue = Number(row?.due ?? 0);
  if (!Number.isFinite(rawDue) || rawDue <= 0) return 0;
  if (!isAiCooldownJobType(type)) {
    return rawDue;
  }
  if (type === AI_PROCESS_JOB_TYPE && rawDue > now) {
    const currentFp = getAiSecretKeyFingerprint();
    if (currentFp) {
      const fpRows = db
        .prepare('SELECT key, value FROM app_settings WHERE key IN (?, ?)')
        .all(
          AI_COOLDOWN_SECRET_FINGERPRINT_SETTING,
          AI_SECRET_KEY_FINGERPRINT_SETTING,
        ) as Array<{ key: string; value: string | null }>;
      let cooldownFp = '';
      let savedFp = '';
      for (const fpRow of fpRows) {
        if (fpRow.key === AI_COOLDOWN_SECRET_FINGERPRINT_SETTING) {
          cooldownFp = (fpRow.value ?? '').trim();
        } else if (fpRow.key === AI_SECRET_KEY_FINGERPRINT_SETTING) {
          savedFp = (fpRow.value ?? '').trim();
        }
      }
      const mismatchedFp = cooldownFp
        ? cooldownFp !== currentFp
        : Boolean(savedFp && savedFp !== currentFp);
      if (
        mismatchedFp &&
        (isAiProcessingConfigured(db) || isManualAiConfiguredForDb(db))
      ) {
        try {
          if (!db.readonly) {
            db.prepare('DELETE FROM app_settings WHERE key IN (?, ?)').run(
              key,
              AI_COOLDOWN_SECRET_FINGERPRINT_SETTING,
            );
          }
        } catch {
          // Ignore read-side self-heal errors on busy/readonly handles.
        }
        return 0;
      }
    }
  }
  const maxDue = now + MAX_RETRY_DELAY_MS;
  if (rawDue > maxDue) {
    try {
      if (!db.readonly) {
        const updateStmt = db.prepare(
          'UPDATE app_settings SET value = ?, updated_at = ? WHERE key = ? AND CAST(value AS INTEGER) > ?',
        ) as { run?: (...args: unknown[]) => unknown } | undefined;
        updateStmt?.run?.(String(maxDue), now, key, maxDue);
      }
    } catch {
      // Ignore read-side self-heal errors on busy/readonly handles.
    }
    return maxDue;
  }
  return rawDue;
}

export function setProviderCooldown(
  type: string,
  retryAt: number,
  now = Date.now(),
): void {
  if (!Number.isFinite(retryAt) || retryAt <= 0) return;
  const db = getDb();
  const key = `provider_cooldown_${type}`;
  if (isAiCooldownJobType(type)) {
    const maxDue = now + MAX_RETRY_DELAY_MS;
    const cappedRetryAt = Math.min(Math.round(retryAt), maxDue);
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = CAST(
           MIN(
             ?,
             MAX(
               MIN(CAST(app_settings.value AS INTEGER), ?),
               CAST(excluded.value AS INTEGER)
             )
           ) AS TEXT
         ),
         updated_at = excluded.updated_at`,
    ).run(key, String(cappedRetryAt), now, maxDue, maxDue);
    if (type === AI_PROCESS_JOB_TYPE) {
      const currentFp = getAiSecretKeyFingerprint();
      if (currentFp) {
        db.prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(AI_COOLDOWN_SECRET_FINGERPRINT_SETTING, currentFp, now);
      }
    }
    return;
  }
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = MAX(CAST(app_settings.value AS INTEGER), CAST(excluded.value AS INTEGER)),
       updated_at = excluded.updated_at`,
  ).run(key, String(Math.round(retryAt)), now);
}

export function getNextQueuedJobAt(now = Date.now()): number | null {
  const db = getDb();
  clampQueuedJobSchedules(db, now);
  const rankingProviderConfigured = isRankingProviderConfigured();
  const aiConfigured = isAiProcessingConfigured();
  const manualAiConfigured =
    'isManualAiConfigured' in aiRuntime &&
    typeof aiRuntime.isManualAiConfigured === 'function'
      ? aiRuntime.isManualAiConfigured()
      : aiConfigured;
  const aiCooldown = getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now);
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
            AND (
              ? = 1
              OR type != ?
              OR (
                ? = 1
                AND json_valid(jobs.payload) = 1
                AND json_extract(jobs.payload, '$.manual') = 1
              )
            )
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
              OR NOT EXISTS (
                SELECT 1 FROM jobs active_ai
                WHERE active_ai.type = ?
                  AND (
                    active_ai.status = 'processing'
                    OR (
                      ? = 1
                      AND active_ai.status = 'queued'
                      AND active_ai.attempts < active_ai.max_attempts
                      AND EXISTS (
                        SELECT 1 FROM articles a
                        JOIN feeds f ON f.id = a.feed_id
                        WHERE a.id = CASE
                          WHEN json_valid(jobs.payload) = 1
                          THEN json_extract(jobs.payload, '$.articleId')
                        END
                        AND f.enabled = 1
                      )
                    )
                  )
                  AND CASE WHEN json_valid(active_ai.payload) = 1
                           THEN json_extract(active_ai.payload, '$.articleId') END =
                      CASE WHEN json_valid(jobs.payload) = 1
                           THEN json_extract(jobs.payload, '$.articleId') END
              )
            )
          UNION ALL
          SELECT MIN(CASE WHEN ? = 1 THEN MAX(not_before, ?) ELSE MIN(created_at, ?) END) AS scheduled_at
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
                    ${sqlArticleNeedsEligibleCrawl('a', 'f')}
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
      aiCooldown,
      jevCooldown,
      rankingProviderConfigured ? 1 : 0,
      JEV_PROCESS_JOB_TYPE,
      aiConfigured ? 1 : 0,
      AI_PROCESS_JOB_TYPE,
      manualAiConfigured ? 1 : 0,
      FEED_FETCH_JOB_TYPE,
      FEED_FETCH_JOB_TYPE,
      FEED_FETCH_JOB_TYPE,
      AI_PROCESS_JOB_TYPE,
      JEV_PROCESS_JOB_TYPE,
      ARTICLE_CRAWL_JOB_TYPE,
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
        SELECT f.last_fetch_at, f.poll_interval_mins, f.fetch_count_since_change, f.error_count, f.last_fetch_status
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
    last_fetch_status: string | null;
  }>;

  for (const feed of polledFeeds) {
    const intervalMins = getEffectivePollIntervalMins(
      feed.poll_interval_mins,
      feed.fetch_count_since_change,
      globalIntervalMins,
      feed.error_count ?? 0,
      feed.last_fetch_status,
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
  clampQueuedJobSchedules(db, now);
  const allowJev =
    options.allowScoring === false ? false : options.allowJev !== false;
  const allowAi =
    options.allowScoring === false ? false : options.allowAi !== false;
  const allowFeed = options.allowFeed !== false;
  const allowCrawl = options.allowCrawl !== false;
  const allowWebhook = options.allowWebhook !== false;
  const aiConfigured = isAiProcessingConfigured();
  const manualAiConfigured =
    'isManualAiConfigured' in aiRuntime &&
    typeof aiRuntime.isManualAiConfigured === 'function'
      ? aiRuntime.isManualAiConfigured()
      : aiConfigured;
  const aiCooldownReady =
    getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now) <= now;
  const jevReady =
    allowJev && getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, now) <= now;
  const aiReady = allowAi && aiCooldownReady && aiConfigured;
  const manualAiReady = allowAi && aiCooldownReady && manualAiConfigured;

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
          WHERE status = 'queued'
            AND type = ?
            AND (scheduled_at IS NULL OR scheduled_at <= ?)
            AND attempts < max_attempts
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
      settleSuspendedUnforcedQueuedPolls(db, now, {
        jobId: options.jobId ?? null,
      });
    }

    let chosenRow: RawJobRow | undefined;
    let chosenLaneKey = '';
    let chosenFeedId = '';

    const feedCandidate = allowFeed
      ? (db
          .prepare(
            `
              SELECT * FROM jobs
              WHERE type = ?
                AND status IN ('queued', 'processing')
                AND +status = 'queued'
                AND (scheduled_at IS NULL OR scheduled_at <= ?)
                AND attempts < max_attempts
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
              ORDER BY CASE WHEN attempts = 0 THEN 0 ELSE 1 END ASC,
                       COALESCE(scheduled_at, created_at) ASC,
                       created_at ASC,
                       rowid ASC
              LIMIT 1
            `,
          )
          .get(
            FEED_FETCH_JOB_TYPE,
            now,
            options.jobId ?? null,
            options.jobId ?? null,
            FEED_FETCH_JOB_TYPE,
          ) as RawJobRow | undefined)
      : undefined;

    const webhookCandidate =
      !options.jobId && allowWebhook
        ? (db
            .prepare(
              `
                SELECT * FROM jobs
                WHERE type = ?
                  AND status IN ('queued', 'processing')
                  AND +status = 'queued'
                  AND (scheduled_at IS NULL OR scheduled_at <= ?)
                  AND attempts < max_attempts
                ORDER BY CASE WHEN attempts = 0 THEN 0 ELSE 1 END ASC,
                         COALESCE(scheduled_at, created_at) ASC,
                         created_at ASC,
                         rowid ASC
                LIMIT 1
              `,
            )
            .get(WEBHOOK_DELIVER_JOB_TYPE, now) as RawJobRow | undefined)
        : undefined;

    if (feedCandidate && webhookCandidate) {
      const feedFresh = Number(feedCandidate.attempts || 0) === 0 ? 0 : 1;
      const webhookFresh = Number(webhookCandidate.attempts || 0) === 0 ? 0 : 1;
      const feedDue = Number(
        feedCandidate.scheduled_at ?? feedCandidate.created_at,
      );
      const webhookDue = Number(
        webhookCandidate.scheduled_at ?? webhookCandidate.created_at,
      );
      if (webhookFresh !== feedFresh) {
        chosenRow = webhookFresh < feedFresh ? webhookCandidate : feedCandidate;
      } else if (webhookDue !== feedDue) {
        chosenRow = webhookDue < feedDue ? webhookCandidate : feedCandidate;
      } else {
        chosenRow =
          Number(webhookCandidate.created_at) < Number(feedCandidate.created_at)
            ? webhookCandidate
            : feedCandidate;
      }
    } else {
      chosenRow = feedCandidate ?? webhookCandidate;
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
                    AND active_crawl_run.status IN ('queued', 'processing')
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
          priority: number;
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
            priority: Number(candidate.attempts || 0) === 0 ? 0 : 1,
            turn: getFeedTurnOrder(
              db,
              ARTICLE_CRAWL_JOB_TYPE,
              ARTICLE_CRAWL_JOB_TYPE,
              feedId,
            ),
            dueAt: Number(candidate.scheduled_at ?? candidate.created_at),
          });
        }

        eligibleCrawls.sort(compareFeedTurnCandidates);

        if (eligibleCrawls.length > 0) {
          chosenRow = eligibleCrawls[0].row;
          chosenLaneKey = ARTICLE_CRAWL_JOB_TYPE;
          chosenFeedId = eligibleCrawls[0].row.resolved_feed_id;
        }
      }
    }

    if (
      !chosenRow &&
      !options.jobId &&
      (aiReady || manualAiReady || jevReady)
    ) {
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
                         AND (
                           json_extract(j.payload, '$.interactive') = 1
                           OR json_extract(j.payload, '$.manual') = 1
                         ) THEN 1
                       WHEN j.type = ? AND json_valid(j.payload) = 1
                         AND json_extract(j.payload, '$.feedback') = 1 THEN 2
                       WHEN j.type = ? THEN 3
                       ELSE 2
                     END AS tier,
                     ROW_NUMBER() OVER (
                       PARTITION BY j.type,
                         CASE
                           WHEN j.type = ? AND json_valid(j.payload) = 1
                             AND (
                               json_extract(j.payload, '$.interactive') = 1
                               OR json_extract(j.payload, '$.manual') = 1
                             ) THEN 1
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
              WHERE j.status = 'queued'
                AND (j.scheduled_at IS NULL OR j.scheduled_at <= ?)
                AND j.attempts < j.max_attempts
                AND j.type NOT IN (?, ?, ?)
                AND (? = 1 OR j.type != ?)
                AND (
                  ? = 1
                  OR j.type != ?
                  OR (
                    ? = 1
                    AND json_valid(j.payload) = 1
                    AND json_extract(j.payload, '$.manual') = 1
                  )
                )
                AND (
                  j.type NOT IN (?, ?)
                  OR (
                    NOT EXISTS (
                      SELECT 1 FROM jobs active_same_type
                      WHERE active_same_type.type = j.type
                        AND active_same_type.status IN ('queued', 'processing')
                        AND active_same_type.status = 'processing'
                        AND CASE WHEN json_valid(active_same_type.payload) = 1
                                 THEN json_extract(active_same_type.payload, '$.articleId') END =
                            CASE WHEN json_valid(j.payload) = 1
                                 THEN json_extract(j.payload, '$.articleId') END
                    )
                    AND NOT EXISTS (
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
                  OR NOT EXISTS (
                    SELECT 1 FROM jobs active_ai
                    WHERE active_ai.type = ?
                      AND active_ai.status IN ('queued', 'processing')
                      AND (
                        active_ai.status = 'processing'
                        OR (
                          ? = 1
                          AND active_ai.status = 'queued'
                          AND active_ai.attempts < active_ai.max_attempts
                          AND EXISTS (
                            SELECT 1 FROM articles a
                            JOIN feeds f ON f.id = a.feed_id
                            WHERE a.id = CASE WHEN json_valid(j.payload) = 1
                                              THEN json_extract(j.payload, '$.articleId') END
                              AND f.enabled = 1
                          )
                        )
                      )
                      AND CASE WHEN json_valid(active_ai.payload) = 1
                               THEN json_extract(active_ai.payload, '$.articleId') END =
                          CASE WHEN json_valid(j.payload) = 1
                               THEN json_extract(j.payload, '$.articleId') END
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
          AI_PROCESS_JOB_TYPE,
          JEV_PROCESS_JOB_TYPE,
          JEV_PROCESS_JOB_TYPE,
          AI_PROCESS_JOB_TYPE,
          JEV_PROCESS_JOB_TYPE,
          now,
          FEED_FETCH_JOB_TYPE,
          ARTICLE_CRAWL_JOB_TYPE,
          WEBHOOK_DELIVER_JOB_TYPE,
          jevReady ? 1 : 0,
          JEV_PROCESS_JOB_TYPE,
          aiReady ? 1 : 0,
          AI_PROCESS_JOB_TYPE,
          manualAiReady ? 1 : 0,
          AI_PROCESS_JOB_TYPE,
          JEV_PROCESS_JOB_TYPE,
          ARTICLE_CRAWL_JOB_TYPE,
          JEV_PROCESS_JOB_TYPE,
          AI_PROCESS_JOB_TYPE,
          aiConfigured ? 1 : 0,
          JEV_PROCESS_JOB_TYPE,
          now,
        ) as ScoringCandidateRow[];

      if (scoringCandidates.length > 0) {
        const rankedScoring = scoringCandidates.map((candidate) => {
          const laneKey =
            candidate.type === JEV_PROCESS_JOB_TYPE && candidate.tier === 2
              ? 'jev_process_feedback'
              : candidate.type === AI_PROCESS_JOB_TYPE && candidate.tier === 1
                ? 'ai_process_interactive'
                : candidate.type;
          return {
            row: candidate,
            laneKey,
            priority: Number(candidate.tier),
            turn: getFeedTurnOrder(
              db,
              laneKey,
              candidate.type,
              candidate.resolved_feed_id,
            ),
            dueAt: Number(candidate.scheduled_at ?? candidate.created_at),
          };
        });

        rankedScoring.sort(compareFeedTurnCandidates);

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
): { settled: boolean; upgraded: boolean } {
  const db = getDb();
  if (!isActiveJobAttempt(job, db)) {
    return { settled: false, upgraded: false };
  }
  const completedAt = Math.max(now, job.startedAt ?? 0);
  if (job.type === ARTICLE_CRAWL_JOB_TYPE) {
    return db
      .transaction(() => {
        if (!isActiveJobAttempt(job, db)) {
          return { settled: false, upgraded: false };
        }
        const liveRow = db
          .prepare(
            "SELECT result FROM jobs WHERE id = ? AND status = 'processing'",
          )
          .get(job.id) as { result: string | null } | undefined;
        const liveResult = liveRow ? parseJsonObject(liveRow.result) : {};
        if (result.upgraded === true) {
          const rawMerged: Record<string, unknown> = {
            ...liveResult,
            ...result,
          };
          if (result.promptUnchanged !== true) {
            delete rawMerged.promptUnchanged;
          }
          return settleCompletedJobLease(
            db,
            job,
            cleanUpgradedCrawlResult(rawMerged),
            completedAt,
            true,
          );
        }
        if (liveResult.upgraded === true) {
          return settleCompletedJobLease(
            db,
            job,
            cleanUpgradedCrawlResult({
              ...result,
              ...liveResult,
            }),
            completedAt,
            true,
          );
        }

        const mergedRetryAt = mergeRetryAt(liveResult.retryAt, result.retryAt);
        const mergedCooldownUntil = mergeRetryAt(
          liveResult.cooldownUntil,
          result.cooldownUntil,
        );
        const hasConcurrentActiveBackoff =
          liveResult.concurrentFailed === true &&
          ((mergedRetryAt !== undefined && mergedRetryAt > completedAt) ||
            (mergedCooldownUntil !== undefined &&
              mergedCooldownUntil > completedAt));
        if (hasConcurrentActiveBackoff) {
          const concurrentError =
            typeof liveResult.concurrentErrorMessage === 'string' &&
            liveResult.concurrentErrorMessage
              ? liveResult.concurrentErrorMessage
              : 'Failed to extract full text from publisher';
          const failedCrawlResult: Record<string, unknown> = {
            ...result,
            ...liveResult,
            upgraded: false,
            status: 'failed',
            retryable: true,
            permanent: false,
            ...(mergedRetryAt !== undefined ? { retryAt: mergedRetryAt } : {}),
            ...(mergedCooldownUntil !== undefined
              ? { cooldownUntil: mergedCooldownUntil }
              : {}),
          };
          delete failedCrawlResult.concurrentFailed;
          delete failedCrawlResult.concurrentErrorMessage;
          const updated = db
            .prepare(
              `
                UPDATE jobs
                SET status = 'failed',
                    result = ?,
                    error_message = ?,
                    completed_at = ?,
                    started_at = NULL,
                    scheduled_at = NULL
                WHERE id = ?
                  AND status = 'processing'
                  AND attempts = ?
                  AND (? IS NULL OR started_at IS ?)
              `,
            )
            .run(
              JSON.stringify(failedCrawlResult),
              concurrentError,
              completedAt,
              job.id,
              job.attempts,
              job.startedAt,
              job.startedAt,
            );
          if (updated.changes !== 1) return { settled: false, upgraded: false };
          releaseJobLeaseToken(job);
          return { settled: true, upgraded: false };
        }

        const mergedNonUpgraded: Record<string, unknown> = {
          ...liveResult,
          ...result,
          ...(mergedRetryAt !== undefined ? { retryAt: mergedRetryAt } : {}),
          ...(mergedCooldownUntil !== undefined
            ? { cooldownUntil: mergedCooldownUntil }
            : {}),
        };
        delete mergedNonUpgraded.concurrentFailed;
        delete mergedNonUpgraded.concurrentErrorMessage;
        return settleCompletedJobLease(
          db,
          job,
          mergedNonUpgraded,
          completedAt,
          false,
        );
      })
      .immediate();
  }

  return settleCompletedJobLease(
    db,
    job,
    result,
    completedAt,
    result.upgraded === true,
  );
}

class FeedJobError extends Error {
  readonly permanent: boolean;
  readonly retryAt?: number;
  readonly httpStatus?: number;
  readonly ssrfBlocked?: boolean;
  readonly settleImmediately?: boolean;

  constructor(
    message: string,
    permanent = false,
    retryAt?: number,
    metaOrHttpStatus?:
      | number
      | {
          httpStatus?: number;
          ssrfBlocked?: boolean;
          settleImmediately?: boolean;
        },
  ) {
    super(message);
    this.name = 'FeedJobError';
    this.permanent = permanent;
    this.retryAt = retryAt;
    if (typeof metaOrHttpStatus === 'number') {
      this.httpStatus = metaOrHttpStatus;
    } else if (metaOrHttpStatus) {
      this.httpStatus = metaOrHttpStatus.httpStatus;
      this.ssrfBlocked = metaOrHttpStatus.ssrfBlocked;
      this.settleImmediately = metaOrHttpStatus.settleImmediately;
    }
  }
}

function requeueStaleAiJob(job: JobRecord, now: number, db = getDb()): boolean {
  if (!isActiveJobAttempt(job, db)) {
    return false;
  }
  return db
    .transaction(() => {
      if (!isActiveJobAttempt(job, db)) {
        return false;
      }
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
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_error = ''
           WHERE article_id = ?
             AND analysis_status = 'ready'
             AND COALESCE(analysis_error, '') != ''`,
        ).run(articleId);
      }
      return true;
    })
    .immediate();
}

function failOrRetryJob(
  job: JobRecord,
  error: unknown,
  now = Date.now(),
  startedAiRevision: number | null = null,
): 'retried' | 'failed' | 'superseded' | 'completed' {
  const db = getDb();
  if (!isActiveJobAttempt(job, db)) {
    return 'superseded';
  }

  const failedAt = Math.max(now, job.startedAt ?? 0);
  if (
    job.type === AI_PROCESS_JOB_TYPE &&
    ((startedAiRevision !== null &&
      getAiConfigRevision(db) !== startedAiRevision) ||
      hasUnreadableActiveAiCredentials(db))
  ) {
    return requeueStaleAiJob(job, failedAt, db) ? 'retried' : 'superseded';
  }
  const rawMessage =
    error instanceof Error
      ? error.message
      : String(error || 'Unknown job error');
  const message = redactBoundedSecrets(rawMessage, MAX_DIAGNOSTIC_ERROR_LENGTH);
  const chain = collectErrorChain(error);
  const providerRejection = chain.find(
    (item): item is ProviderHttpError => item instanceof ProviderHttpError,
  );
  const networkError = chain.find(
    (item): item is SafeFetchError => item instanceof SafeFetchError,
  );
  const feedJobError = chain.find(
    (item): item is FeedJobError => item instanceof FeedJobError,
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
  const permanentCause = isPermanentAiError(error) || ssrfBlocked;
  const payloadFeedId = getFeedFetchPayloadId(job.type, job.payload);
  const unforcedSuspendedFeed = Boolean(
    payloadFeedId &&
    !isForcedFeedPayload(job.payload) &&
    isFeedSuspendedForUnforcedPoll(db, payloadFeedId),
  );
  const exhausted =
    job.attempts >= job.maxAttempts ||
    permanentCause ||
    Boolean(feedJobError?.settleImmediately) ||
    unforcedSuspendedFeed;
  const chainRetryAt = chain
    .map((item) =>
      item && typeof item === 'object'
        ? parseRetryAt((item as { retryAt?: unknown }).retryAt)
        : undefined,
    )
    .find((value): value is number => value !== undefined);
  const rawErrorRetryAt =
    providerRejection?.retryAt ?? feedJobError?.retryAt ?? chainRetryAt;
  const priorJobRetryAt = parseRetryAt(job.result.retryAt);
  const unexpiredPriorRetryAt =
    !permanentCause &&
    priorJobRetryAt !== undefined &&
    priorJobRetryAt > failedAt
      ? priorJobRetryAt
      : undefined;
  const rawRetryAt = mergeRetryAt(rawErrorRetryAt, unexpiredPriorRetryAt);
  const effectiveRetryAt = capAiTimestamp(job.type, rawRetryAt, failedAt);
  const rawScheduledAt = Math.max(
    failedAt + getRetryDelayMs(job.attempts),
    effectiveRetryAt ?? 0,
  );
  const scheduledAt =
    capAiTimestamp(job.type, rawScheduledAt, failedAt) ?? rawScheduledAt;

  const isCrawl = job.type === ARTICLE_CRAWL_JOB_TYPE;
  const crawlRetryable = !permanentCause;
  const crawlCooldownUntil =
    isCrawl && crawlRetryable
      ? Math.max(
          failedAt + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
          effectiveRetryAt ?? 0,
        )
      : undefined;
  const hasUnexpiredRetryAt =
    !permanentCause &&
    effectiveRetryAt !== undefined &&
    effectiveRetryAt > failedAt;

  const aiSecretFingerprint =
    job.type === AI_PROCESS_JOB_TYPE ? getAiSecretKeyFingerprint() : '';
  const aiArticleId =
    job.type === AI_PROCESS_JOB_TYPE &&
    typeof (job.payload as Record<string, unknown>).articleId === 'string'
      ? ((job.payload as Record<string, unknown>).articleId as string)
      : '';
  const aiRequestIdentity =
    job.type === AI_PROCESS_JOB_TYPE && aiArticleId
      ? extractAiAttemptRequestIdentity(error, aiArticleId)
      : null;
  const aiFailureContext: Record<string, unknown> | undefined =
    job.type === AI_PROCESS_JOB_TYPE
      ? aiRequestIdentity
        ? {
            requestIdentity: true,
            promptHash: aiRequestIdentity.promptHash,
            modelScope: aiRequestIdentity.modelScope,
            configRevision: aiRequestIdentity.configRevision,
          }
        : {
            identityUnavailable: true,
          }
      : undefined;

  const failureResult: Record<string, unknown> = {
    ...(aiFailureContext ?? {}),
    ...(permanentFlag ? { permanent: true } : {}),
    ...(truncationFlag ? { truncation: true } : {}),
    ...(hasUnexpiredRetryAt ? { retryAt: effectiveRetryAt } : {}),
    ...(aiSecretFingerprint ? { secretFingerprint: aiSecretFingerprint } : {}),
    ...(isCrawl
      ? {
          retryable: crawlRetryable,
          permanent: !crawlRetryable,
          ...(effectiveRetryAt !== undefined
            ? { retryAt: effectiveRetryAt }
            : {}),
          ...(crawlCooldownUntil !== undefined
            ? { cooldownUntil: crawlCooldownUntil }
            : {}),
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
        }
      : {}),
  };

  const requeueResult: Record<string, unknown> = {
    ...(effectiveRetryAt !== undefined ? { retryAt: effectiveRetryAt } : {}),
    ...(aiSecretFingerprint ? { secretFingerprint: aiSecretFingerprint } : {}),
    ...(isCrawl && httpStatus !== undefined ? { httpStatus } : {}),
  };

  const outcomeTx = db.transaction(
    (): 'retried' | 'failed' | 'superseded' | 'completed' => {
      if (!isActiveJobAttempt(job, db)) {
        return 'superseded';
      }
      let effectiveScheduleFloor = scheduledAt;
      let effectiveCrawlRetryAt = effectiveRetryAt;
      let effectiveRequeueResult = requeueResult;
      let effectiveFailureResult = failureResult;

      if (isCrawl) {
        const liveRow = db
          .prepare(
            "SELECT result FROM jobs WHERE id = ? AND status = 'processing'",
          )
          .get(job.id) as { result: string | null } | undefined;
        const liveResult = liveRow ? parseJsonObject(liveRow.result) : {};
        if (liveResult.upgraded === true) {
          const completedUpgraded = markJobCompleted(
            db,
            job.id,
            'processing',
            cleanUpgradedCrawlResult(liveResult),
            failedAt,
            {
              guardAttempt: {
                attempts: job.attempts,
                startedAt: job.startedAt,
              },
            },
          );
          if (!completedUpgraded) {
            return 'superseded';
          }
          releaseJobLeaseToken(job);
          return 'completed';
        }
        const mergedCrawlRetryAt = mergeRetryAt(
          liveResult.retryAt,
          effectiveRetryAt,
        );
        const mergedCrawlCooldown = mergeRetryAt(
          liveResult.cooldownUntil,
          crawlCooldownUntil,
        );
        effectiveCrawlRetryAt = mergedCrawlRetryAt;
        effectiveScheduleFloor = Math.max(scheduledAt, mergedCrawlRetryAt ?? 0);
        effectiveRequeueResult = {
          ...requeueResult,
          ...(mergedCrawlRetryAt !== undefined
            ? { retryAt: mergedCrawlRetryAt }
            : {}),
          ...(mergedCrawlCooldown !== undefined
            ? { cooldownUntil: mergedCrawlCooldown }
            : {}),
        };
        effectiveFailureResult = {
          ...failureResult,
          ...(mergedCrawlRetryAt !== undefined
            ? { retryAt: mergedCrawlRetryAt }
            : {}),
          ...(mergedCrawlCooldown !== undefined
            ? { cooldownUntil: mergedCrawlCooldown }
            : {}),
        };
      }
      if (job.type === WEBHOOK_DELIVER_JOB_TYPE && !exhausted) {
        const whPayload = job.payload as Record<string, unknown>;
        const whId =
          typeof whPayload.webhookId === 'string' ? whPayload.webhookId : '';
        const whDeliveryId =
          typeof whPayload.deliveryId === 'string' ? whPayload.deliveryId : '';
        if (whId && whDeliveryId) {
          const hookRow = db
            .prepare('SELECT enabled FROM webhooks WHERE id = ?')
            .get(whId) as { enabled: number } | undefined;
          if (hookRow && !hookRow.enabled) {
            const pausedResult: Record<string, unknown> = {
              skipped: true,
              reason: 'webhook_disabled',
              ...(effectiveRetryAt !== undefined
                ? { retryAt: effectiveRetryAt }
                : {}),
            };
            const completedPaused = markJobCompleted(
              db,
              job.id,
              'processing',
              pausedResult,
              failedAt,
              {
                attempts: job.attempts,
                guardAttempt: {
                  attempts: job.attempts,
                  startedAt: job.startedAt,
                  exactStartedAt: job.startedAt !== undefined,
                },
              },
            );
            if (!completedPaused) {
              return 'superseded';
            }
            if (
              job.leaseToken === undefined ||
              activeJobLeaseTokens.get(job.id) === job.leaseToken
            ) {
              activeJobLeaseTokens.delete(job.id);
            }
            db.prepare(
              `UPDATE webhook_deliveries
             SET status = 'retrying',
                 attempts = ?,
                 job_id = NULL,
                 response_status = ?,
                 duration_ms = COALESCE(?, duration_ms),
                 error_message = ?,
                 next_retry_at = NULL,
                 completed_at = NULL,
                 updated_at = MAX(updated_at, ?)
             WHERE id = ?
               AND (job_id IS NULL OR job_id = ?)
               AND (
                 status IN ('queued', 'retrying')
                 OR (status = 'processing' AND attempts = ?)
               )`,
            ).run(
              job.attempts,
              webhookStatus,
              webhookDurationMs,
              message,
              failedAt,
              whDeliveryId,
              job.id,
              job.attempts,
            );
            return 'superseded';
          }
        }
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
        scheduleFloor: effectiveScheduleFloor,
        retryAt: !permanentCause ? effectiveCrawlRetryAt : undefined,
        requeueResult: effectiveRequeueResult,
        failedResult: effectiveFailureResult,
        webhookMeta: {
          hasResponseMeta: true,
          responseStatus: webhookStatus,
          durationMs: webhookDurationMs,
        },
      });
      if (disposition === 'stale') {
        return 'superseded';
      }
      const shouldSkipStaleModelCooldown =
        job.type === AI_PROCESS_JOB_TYPE &&
        aiRequestIdentity !== null &&
        aiRequestIdentity.modelScope !==
          serializePromptSnapshotModelScope(
            getActiveAiModelScopeForJob(db, job.payload),
          );
      if (!shouldSkipStaleModelCooldown && isAiCooldownJobType(job.type)) {
        const cooldownRetryAt =
          job.type === AI_PROCESS_JOB_TYPE
            ? resolveAiProviderCooldownRetryAt(providerRejection, failedAt)
            : providerRejection &&
                [400, 401, 402, 403, 404, 429].includes(
                  providerRejection.status,
                )
              ? Math.max(failedAt + 60_000, providerRejection.retryAt ?? 0)
              : null;
        if (cooldownRetryAt !== null) {
          setProviderCooldown(job.type, cooldownRetryAt, failedAt);
        }
      }
      return disposition === 'failed' ? 'failed' : 'retried';
    },
  );

  const outcome = outcomeTx.immediate();
  const payloadRecord = job.payload as Record<string, unknown>;
  if (
    outcome === 'failed' &&
    isCrawl &&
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
      retryable: crawlRetryable,
    });
  }
  return outcome;
}

async function executeJob(
  job: JobRecord,
  now: number | (() => number) = Date.now,
  leaseSignal?: AbortSignal,
  onAiFlightStartedRevision?: (revision: number) => void,
): Promise<Record<string, unknown>> {
  const payload = job.payload as Record<string, unknown>;
  const getJobNow = typeof now === 'function' ? now : () => now;

  if (job.type === FEED_FETCH_JOB_TYPE) {
    const feedId = typeof payload.feedId === 'string' ? payload.feedId : '';
    if (!feedId)
      throw new FeedJobError('Feed fetch job is missing feedId', true);
    const force = payload.force === true || payload.force === 1;
    const db = getDb();
    if (!isActiveJobAttempt(job, db)) {
      return { feedId, skipped: true, reason: 'fetch_canceled' };
    }
    const feed = db
      .prepare(
        'SELECT enabled, error_count, poll_suspended_reason FROM feeds WHERE id = ?',
      )
      .get(feedId) as
      | {
          enabled: number;
          error_count: number | null;
          poll_suspended_reason: string | null;
        }
      | undefined;
    if (feed && !feed.enabled) {
      return { feedId, skipped: true, reason: 'feed_disabled' };
    }
    if (feed && feed.poll_suspended_reason && !force) {
      let canRecoverReadableCredentials = false;
      if (
        feed.poll_suspended_reason === CREDENTIALS_UNREADABLE_SUSPENDED_REASON
      ) {
        const secretRow = db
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
        canRecoverReadableCredentials = Boolean(
          secretRow && !inspectStoredFeedSecrets(secretRow).hasUnreadableSecret,
        );
      }
      if (!canRecoverReadableCredentials) {
        return { feedId, skipped: true, reason: 'poll_suspended' };
      }
    }
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    if (!isActiveJobAttempt(job, db)) {
      return { feedId, skipped: true, reason: 'fetch_canceled' };
    }
    const result = await ingestFeed({
      feedId,
      force,
      countFailure: job.attempts === 1 || Number(feed?.error_count ?? 0) === 0,
      now: getJobNow,
    });
    if (!result.success && !result.skipped) {
      const suspendedAfterIngest =
        !force && isFeedSuspendedForUnforcedPoll(db, feedId);
      throw new FeedJobError(
        result.error || 'Feed ingestion failed',
        Boolean(result.permanentFailure),
        result.retryAt,
        {
          httpStatus: result.httpStatus,
          ...(suspendedAfterIngest ? { settleImmediately: true } : {}),
        },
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
      const outcomeRetryAt = parseRetryAt(outcome.retryAt);
      throw new FeedJobError(
        outcome.error || 'Failed to extract full text from publisher',
        !outcome.retryable,
        outcomeRetryAt !== undefined ? Math.round(outcomeRetryAt) : undefined,
        {
          httpStatus: outcome.httpStatus,
          ssrfBlocked: outcome.ssrfBlocked,
          settleImmediately: outcome.failureReason === 'credentials_unreadable',
        },
      );
    }
    return {
      articleId,
      crawled: outcome.status !== 'skipped',
      upgraded: outcome.upgraded,
      status: outcome.status,
      ...(payload.interactive === true || payload.interactive === 1
        ? { source: 'app_open' }
        : {}),
      ...('reason' in outcome ? { reason: outcome.reason } : {}),
      ...('promptUnchanged' in outcome && outcome.promptUnchanged
        ? { promptUnchanged: true }
        : {}),
    };
  }

  if (job.type === AI_PROCESS_JOB_TYPE) {
    const articleId =
      typeof payload.articleId === 'string' ? payload.articleId : '';
    if (!articleId) throw new Error('AI process job is missing articleId');
    const interactive =
      payload.interactive === true || payload.interactive === 1;
    const manual = payload.manual === true || payload.manual === 1;
    const db = getDb();
    if (!canAnalyzeExistingArticle(articleId, { interactive, db })) {
      settlePendingAiMetadataAsSkipped(articleId, getJobNow(), db);
      return { articleId, processed: false, skipped: true };
    }
    const processorModule = await import('#lib/server/ai/processor.ts');
    const isFinalAttempt = job.attempts >= job.maxAttempts;
    const persistAttemptIdentity = (identity: AiAttemptRequestIdentity) => {
      if (!isActiveJobAttempt(job, db)) return;
      const aiSecretFingerprint = getAiSecretKeyFingerprint();
      const existingRow = db
        .prepare(
          `SELECT result FROM jobs
           WHERE id = ?
             AND status = 'processing'
             AND attempts = ?
             AND (? IS NULL OR started_at IS ?)`,
        )
        .get(
          job.id,
          job.attempts,
          job.startedAt ?? null,
          job.startedAt ?? null,
        ) as { result: string | null } | undefined;
      if (!existingRow) return;
      const existingResult = parseJsonObject(existingRow.result);
      const nextResult: Record<string, unknown> = {
        ...existingResult,
        requestIdentity: true,
        promptHash: identity.promptHash,
        modelScope: identity.modelScope,
        configRevision: identity.configRevision,
        ...(aiSecretFingerprint
          ? { secretFingerprint: aiSecretFingerprint }
          : {}),
      };
      delete nextResult.identityUnavailable;
      db.prepare(
        `UPDATE jobs
         SET result = ?
         WHERE id = ?
           AND status = 'processing'
           AND attempts = ?
           AND (? IS NULL OR started_at IS ?)`,
      ).run(
        JSON.stringify(nextResult),
        job.id,
        job.attempts,
        job.startedAt ?? null,
        job.startedAt ?? null,
      );
    };
    const processOptions = {
      ...(interactive ? { interactive: true } : {}),
      ...(manual ? { manual: true } : {}),
      ...(!isFinalAttempt ? { isFinalAttempt: false } : {}),
    };
    const observed = await runCoordinatedAiArticle({
      articleId,
      force: false,
      revision: getAiConfigRevision(db),
      kind: 'worker',
      signal: leaseSignal,
      onRequestIdentity: persistAttemptIdentity,
      run: async ({
        signal: flightSignal,
        onRequestIdentity,
        hasManualWaiter,
      }) => {
        const startedRevision = getAiConfigRevision(db);
        const runProcessArticle = () =>
          processorModule.processArticle(articleId, {
            ...processOptions,
            isManual: () => manual || hasManualWaiter(),
            signal: flightSignal,
          });
        const runWithIdentity = () =>
          'observeAiAttemptRequestIdentity' in processorModule &&
          typeof processorModule.observeAiAttemptRequestIdentity === 'function'
            ? processorModule.observeAiAttemptRequestIdentity(
                onRequestIdentity,
                runProcessArticle,
              )
            : runProcessArticle();
        const result =
          'observeAiArticleRun' in processorModule &&
          typeof processorModule.observeAiArticleRun === 'function'
            ? await processorModule.observeAiArticleRun(runWithIdentity)
            : {
                value: await runWithIdentity(),
                entered: false,
                committed: false,
              };
        return {
          telemetry: result.value,
          entered: result.entered,
          committed: result.committed,
          startedRevision,
        };
      },
    });
    onAiFlightStartedRevision?.(observed.startedRevision);
    const settledAt = getJobNow();
    clampRankingRefreshQueueNotBefore(db, articleId, settledAt);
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
            now: settledAt,
          });
        }
      }
    }
    if (observed.entered && !observed.committed) {
      return { articleId, processed: false, skipped: true, aborted: true };
    }
    const telemetry = observed.telemetry;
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
    const observed =
      'observeJevArticleRun' in jevModule &&
      typeof jevModule.observeJevArticleRun === 'function'
        ? await jevModule.observeJevArticleRun(() =>
            jevModule.processJevArticle(articleId),
          )
        : {
            value: await jevModule.processJevArticle(articleId),
            entered: false,
            stored: false,
          };
    if (observed.entered && !observed.stored) {
      return { articleId, processed: false, skipped: true };
    }
    const telemetry = observed.value;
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
  const row = getDb()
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
        LIMIT 1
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

function isTargetableFeedJob(
  jobId: string | undefined,
  atNow: number,
): boolean {
  if (!jobId) return false;
  if (isClaimableFeedFetchJob(jobId, atNow)) return true;
  const candidate = readJob(jobId);
  return (
    candidate?.type === FEED_FETCH_JOB_TYPE &&
    candidate.status === 'queued' &&
    candidate.attempts < candidate.maxAttempts &&
    (candidate.scheduledAt === null || candidate.scheduledAt <= atNow)
  );
}

export function drainActiveWorker(): void {
  if (!activeRun || !runControl) return;
  runControl.draining = true;
  runControl.wake?.();
}

export function wakeActiveWorker(
  options: {
    maxJobs?: number;
    now?: number;
    jobId?: string;
    onPark?: () => void;
    types?: readonly string[];
  } = {},
): boolean {
  if (!activeRun || !runControl || runControl.draining) return false;
  const effectiveNow = advanceControlClock(runControl, options.now);
  const claimableJobId = isTargetableFeedJob(options.jobId, effectiveNow)
    ? options.jobId
    : undefined;
  if (claimableJobId) runControl.targetedFeedJobIds.add(claimableJobId);
  if (options.onPark) runControl.onParkCallbacks.add(options.onPark);
  if (options.types !== undefined) {
    if (runControl.allowedTypes !== null) {
      for (const type of options.types) {
        runControl.allowedTypes.add(type);
      }
    }
  } else {
    runControl.allowedTypes = null;
  }
  const jevAllowed =
    options.types === undefined || options.types.includes(JEV_PROCESS_JOB_TYPE);
  if (options.maxJobs !== undefined) {
    const budget = Math.max(1, Math.floor(options.maxJobs));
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
    if (jevAllowed) {
      runControl.jevBudget = Math.max(
        runControl.jevBudget,
        runControl.jevProcessed + Math.min(budget, DEFAULT_JEV_JOBS_PER_RUN),
      );
    }
    runControl.webhookBudget = Math.max(
      runControl.webhookBudget,
      runControl.webhookProcessed + budget,
    );
  } else {
    if (claimableJobId) {
      runControl.feedBudget = Math.max(
        runControl.feedBudget,
        runControl.feedProcessed + runControl.targetedFeedJobIds.size,
      );
    }
    if (jevAllowed) {
      runControl.jevBudget = Math.max(
        runControl.jevBudget,
        runControl.jevProcessed + DEFAULT_JEV_JOBS_PER_RUN,
      );
    }
  }
  if (
    options.types === undefined ||
    options.types.some(
      (type) =>
        type === ARTICLE_CRAWL_JOB_TYPE ||
        type === AI_PROCESS_JOB_TYPE ||
        type === JEV_PROCESS_JOB_TYPE,
    )
  ) {
    runControl.dirtyBackfill = true;
  }
  runControl.wake?.();
  return true;
}

type SettledJobOutcome = {
  disposition: 'completed' | 'retried' | 'failed' | 'superseded';
  output?: Record<string, unknown>;
};

type ActiveJobTask = {
  job: JobRecord;
  isFeed: boolean;
  isCrawl: boolean;
  isWebhook: boolean;
  isJev: boolean;
  released: boolean;
  leaseController?: AbortController;
  disposition?: SettledJobOutcome['disposition'];
  output?: Record<string, unknown>;
};

async function settleClaimedJobWithOutput(
  job: JobRecord,
  getNow: () => number,
  leaseSignal?: AbortSignal,
): Promise<SettledJobOutcome> {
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
  let observedAiFlightRevision: number | null = null;
  try {
    const output = await executeJob(job, getNow, leaseSignal, (revision) => {
      observedAiFlightRevision = revision;
    });
    const finishNow = getNow();
    const currentAiRevision =
      startedAiRevision !== null ? getAiConfigRevision() : null;
    if (
      startedAiRevision !== null &&
      (currentAiRevision !== startedAiRevision ||
        (observedAiFlightRevision !== null &&
          currentAiRevision !== observedAiFlightRevision) ||
        hasUnreadableActiveAiCredentials())
    ) {
      if (output.skipped === true && output.aborted !== true) {
        return {
          disposition: completeJob(job, output, finishNow).settled
            ? 'completed'
            : 'superseded',
          output,
        };
      }
      return {
        disposition: requeueStaleAiJob(job, finishNow)
          ? 'retried'
          : 'superseded',
      };
    }
    const completion = completeJob(job, output, finishNow);
    if (!completion.settled) {
      return { disposition: 'superseded' };
    }
    if (crawlArticleId && !completion.upgraded) {
      queueFallbackScoringAfterTerminalCrawl(crawlArticleId, {
        now: finishNow,
      });
    }
    return { disposition: 'completed', output };
  } catch (error) {
    const failNow = getNow();
    const disposition = failOrRetryJob(job, error, failNow, startedAiRevision);
    if (disposition === 'superseded' || disposition === 'completed') {
      return { disposition };
    }
    if (crawlArticleId && disposition === 'failed') {
      queueFallbackScoringAfterTerminalCrawl(crawlArticleId, {
        now: failNow,
      });
    } else if (
      job.type === AI_PROCESS_JOB_TYPE &&
      payloadArticleId &&
      disposition === 'failed' &&
      isArticleReadyForRanking(payloadArticleId, { waveAware: true })
    ) {
      const db = getDb();
      const article = db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get(payloadArticleId) as { jev_score: number | null } | undefined;
      if (article && article.jev_score == null) {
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
    }
    if (
      startedAiRevision !== null &&
      getAiConfigRevision() !== startedAiRevision
    ) {
      return { disposition };
    }
    if (disposition === 'failed') {
      const chain = collectErrorChain(error);
      const feedJobErr = chain.find(
        (item): item is FeedJobError => item instanceof FeedJobError,
      );
      const providerErr = chain.find(
        (item): item is ProviderHttpError => item instanceof ProviderHttpError,
      );
      const httpStatus =
        typeof feedJobErr?.httpStatus === 'number'
          ? feedJobErr.httpStatus
          : providerErr?.status;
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
    return { disposition };
  }
}

async function settleClaimedJob(
  job: JobRecord,
  getNow: () => number,
): Promise<'completed' | 'retried' | 'failed' | 'superseded'> {
  const settled = await settleClaimedJobWithOutput(job, getNow);
  return settled.disposition;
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
  control.dirtyBackfill = false;
  const startupNow = getNow();
  if (!control.draining) {
    if (isTypeAllowed(ARTICLE_CRAWL_JOB_TYPE)) {
      enqueueArticleCrawlBackfill({ now: startupNow });
    }
    if (isTypeAllowed(AI_PROCESS_JOB_TYPE)) {
      refillAiBackfillWave({ now: startupNow });
    }
    if (isTypeAllowed(JEV_PROCESS_JOB_TYPE)) {
      // Preference refreshes use their own durable lane and claim Jev capacity
      // before ordinary unscored-article backfill.
      await flushRankingRefreshQueue(startupNow, DEFAULT_JEV_QUEUE_CAPACITY);
      if (!control.draining) {
        enqueueJevBackfill({ now: getNow() });
      }
    }
  }
  const result: RunJobsResult = {
    processed: 0,
    completed: 0,
    retried: 0,
    failed: 0,
    recovered: { ...recovered },
  };

  function promoteReadyFeedFollowUp(feedId: string, settledNow: number): void {
    if (!feedId || control.draining) return;
    const followUp = readActiveJobByStatus(
      FEED_FETCH_JOB_TYPE,
      'feedId',
      feedId,
      'queued',
    );
    if (followUp && isClaimableFeedFetchJob(followUp.id, settledNow)) {
      const wasPending = control.pendingFollowUpJobIds.delete(followUp.id);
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
        } else if (isForced && control.feedProcessed < control.feedBudget) {
          control.reservedFollowUpJobIds.add(followUp.id);
          control.targetedFeedJobIds.add(followUp.id);
        }
      }
    }
  }

  function promoteClaimablePendingFollowUps(settledNow: number): void {
    if (control.pendingFollowUpJobIds.size === 0) return;
    for (const pendingId of [...control.pendingFollowUpJobIds]) {
      const candidate = readJob(pendingId);
      if (!candidate || candidate.status !== 'queued') {
        control.pendingFollowUpJobIds.delete(pendingId);
        continue;
      }
      if (!isClaimableFeedFetchJob(pendingId, settledNow)) continue;
      control.pendingFollowUpJobIds.delete(pendingId);
      if (!control.reservedFollowUpJobIds.has(pendingId)) {
        control.reservedFollowUpJobIds.add(pendingId);
        control.targetedFeedJobIds.add(pendingId);
        control.feedBudget = Math.max(
          control.feedBudget,
          control.feedProcessed + Math.max(1, control.targetedFeedJobIds.size),
        );
      }
    }
  }

  async function processJob(task: ActiveJobTask) {
    const { job } = task;
    try {
      const settled = await settleClaimedJobWithOutput(
        job,
        getNow,
        task.leaseController?.signal,
      );
      if (task.released) return;
      task.disposition = settled.disposition;
      task.output = settled.output;
      if (settled.disposition !== 'superseded') {
        result[settled.disposition] += 1;
      }
    } finally {
      if (!task.released && job.type === FEED_FETCH_JOB_TYPE) {
        const feedId =
          typeof (job.payload as FeedFetchJobPayload).feedId === 'string'
            ? (job.payload as FeedFetchJobPayload).feedId
            : '';
        promoteReadyFeedFollowUp(feedId, getNow());
      }
    }
  }

  const pending = new Set<Promise<void>>();
  const activeTasks = new Map<Promise<void>, ActiveJobTask>();
  let activeFeeds = 0;
  let activeCrawls = 0;
  let activeWebhooks = 0;
  let activeAiCount = 0;
  let activeJevCount = 0;
  let crawlBackfillDirty = false;
  let aiBackfillDirty = false;
  let jevBackfillDirty = false;
  let workerFailure: { error: unknown } | undefined;

  function releaseTaskSlot(task: ActiveJobTask, settledNow: number): void {
    if (task.released) return;
    task.released = true;
    if (task.isFeed) {
      activeFeeds = Math.max(0, activeFeeds - 1);
      const completedOutput =
        task.disposition === 'completed' ? task.output : undefined;
      if (
        completedOutput &&
        completedOutput.skipped !== true &&
        completedOutput.notModified !== true
      ) {
        crawlBackfillDirty = true;
        jevBackfillDirty = true;
      }
      if (
        completedOutput &&
        (completedOutput.aiEligibilityMutated === true ||
          Number(completedOutput.articlesNew ?? 0) > 0)
      ) {
        aiBackfillDirty = true;
      }
      const feedId =
        typeof (task.job.payload as FeedFetchJobPayload).feedId === 'string'
          ? (task.job.payload as FeedFetchJobPayload).feedId
          : '';
      promoteReadyFeedFollowUp(feedId, settledNow);
      feedFetchSettledHandler?.();
    } else if (task.isCrawl) {
      activeCrawls = Math.max(0, activeCrawls - 1);
      crawlBackfillDirty = true;
      if (task.disposition === 'completed' && task.output?.upgraded === true) {
        aiBackfillDirty = true;
        jevBackfillDirty = true;
      } else if (
        task.disposition === 'completed' ||
        task.disposition === 'failed'
      ) {
        jevBackfillDirty = true;
      }
    } else if (task.isWebhook) {
      activeWebhooks = Math.max(0, activeWebhooks - 1);
    } else if (task.isJev) {
      activeJevCount = Math.max(0, activeJevCount - 1);
      jevBackfillDirty = true;
    } else {
      activeAiCount = Math.max(0, activeAiCount - 1);
      aiBackfillDirty = true;
      jevBackfillDirty = true;
    }
  }

  try {
    while (!workerFailure) {
      if (control.draining) {
        break;
      }
      if (activeTasks.size > 0) {
        const checkNow = getNow();
        let anyLeaseExpired = false;
        for (const task of activeTasks.values()) {
          if (task.released) continue;
          const startedAt = Number(task.job.startedAt ?? task.job.createdAt);
          if (checkNow - startedAt >= leaseMsForJobType(task.job.type)) {
            anyLeaseExpired = true;
            break;
          }
        }
        if (anyLeaseExpired) {
          const midRecovered = recoverAbandonedJobs(checkNow);
          result.recovered.jobsRequeued += midRecovered.jobsRequeued;
          result.recovered.jobsFailed += midRecovered.jobsFailed;
          result.recovered.fetchLogsRecovered +=
            midRecovered.fetchLogsRecovered;
          crawlBackfillDirty = true;
          const db = getDb();
          for (const [work, task] of activeTasks.entries()) {
            if (!task.released && !isActiveJobAttempt(task.job, db)) {
              task.leaseController?.abort();
              releaseTaskSlot(task, checkNow);
              pending.delete(work);
              activeTasks.delete(work);
            }
          }
        }
      }
      promoteClaimablePendingFollowUps(getNow());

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
        isTypeAllowed(AI_PROCESS_JOB_TYPE) &&
        activeAiCount < MAX_CONCURRENT_AI_PROCESS &&
        canClaimScoring();
      const canClaimJev = () =>
        isTypeAllowed(JEV_PROCESS_JOB_TYPE) &&
        activeJevCount < MAX_CONCURRENT_JEV_PROCESS &&
        canClaimScoring() &&
        isRankingProviderConfigured() &&
        control.jevProcessed < control.jevBudget;
      if (control.dirtyBackfill) {
        control.dirtyBackfill = false;
        crawlBackfillDirty ||= isTypeAllowed(ARTICLE_CRAWL_JOB_TYPE);
        aiBackfillDirty ||= isTypeAllowed(AI_PROCESS_JOB_TYPE);
        jevBackfillDirty ||= isTypeAllowed(JEV_PROCESS_JOB_TYPE);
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
          isTypeAllowed(JEV_PROCESS_JOB_TYPE) &&
          canClaimScoring() &&
          (canClaimJev() || !isRankingProviderConfigured())
        ) {
          jevBackfillDirty = false;
          const scoringNow = getNow();
          await flushRankingRefreshQueue(
            scoringNow,
            DEFAULT_JEV_QUEUE_CAPACITY,
          );
          if (control.draining) {
            break;
          }
          if (control.jevProcessed < control.jevBudget) {
            enqueueJevBackfill({ now: getNow() });
          }
        }
        const now = getNow();
        const allowFeed = canClaimFeed();
        const allowCrawl = canClaimCrawl();
        const allowWebhook = canClaimWebhook();
        const allowAi = canClaimAi();
        const allowJev = canClaimJev();
        if (allowFeed && control.targetedFeedJobIds.size > 0) {
          for (const candidateId of [...control.targetedFeedJobIds]) {
            const targetRow = readJob(candidateId);
            if (
              !targetRow ||
              targetRow.status !== 'queued' ||
              targetRow.attempts >= targetRow.maxAttempts ||
              (targetRow.scheduledAt !== null && targetRow.scheduledAt > now)
            ) {
              control.targetedFeedJobIds.delete(candidateId);
              continue;
            }
            if (!isClaimableFeedFetchJob(candidateId, now)) continue;
            control.targetedFeedJobIds.delete(candidateId);
            job = claimNextJob(now, {
              allowFeed: true,
              allowCrawl: false,
              allowWebhook: false,
              allowAi: false,
              allowJev: false,
              jobId: candidateId,
            });
            if (job) break;
          }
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
        let woken = false;
        const wake = new Promise<void>((resolve) => {
          control.wake = () => {
            woken = true;
            resolve();
          };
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
        let leaseTimer: ReturnType<typeof setTimeout> | null = null;
        const racePromises: Array<Promise<void>> = [wake, ...pending];
        if (!woken && control.pinnedNow === null && activeTasks.size > 0) {
          let earliestLeaseDeadline = Number.POSITIVE_INFINITY;
          for (const task of activeTasks.values()) {
            if (task.released) continue;
            const startedAt = Number(task.job.startedAt ?? task.job.createdAt);
            const deadline = startedAt + leaseMsForJobType(task.job.type);
            if (deadline < earliestLeaseDeadline) {
              earliestLeaseDeadline = deadline;
            }
          }
          if (Number.isFinite(earliestLeaseDeadline)) {
            const delayMs = Math.max(0, earliestLeaseDeadline - getNow());
            racePromises.push(
              new Promise<void>((resolve) => {
                leaseTimer = setTimeout(resolve, delayMs);
                if (
                  typeof leaseTimer === 'object' &&
                  leaseTimer !== null &&
                  'unref' in leaseTimer &&
                  typeof leaseTimer.unref === 'function'
                ) {
                  leaseTimer.unref();
                }
              }),
            );
          }
        }
        try {
          await Promise.race(racePromises);
        } finally {
          if (leaseTimer !== null) {
            clearTimeout(leaseTimer);
            leaseTimer = null;
          }
          control.wake = undefined;
        }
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
          control.jevProcessed += 1;
          activeJevCount += 1;
        } else {
          activeAiCount += 1;
        }
      }
      const task: ActiveJobTask = {
        job,
        isFeed,
        isCrawl,
        isWebhook,
        isJev,
        released: false,
        ...(job.type === AI_PROCESS_JOB_TYPE
          ? { leaseController: new AbortController() }
          : {}),
      };
      const work = processJob(task)
        .catch((error: unknown) => {
          if (!task.released) {
            workerFailure ??= { error };
          }
        })
        .finally(() => {
          if (!task.released) {
            releaseTaskSlot(task, getNow());
          }
          pending.delete(work);
          activeTasks.delete(work);
        });
      pending.add(work);
      activeTasks.set(work, task);
    }
  } finally {
    await Promise.allSettled(pending);
  }
  if (workerFailure) throw workerFailure.error;
  if (control.draining) {
    return result;
  }

  if (control.dirtyBackfill) {
    control.dirtyBackfill = false;
    crawlBackfillDirty ||= isTypeAllowed(ARTICLE_CRAWL_JOB_TYPE);
    aiBackfillDirty ||= isTypeAllowed(AI_PROCESS_JOB_TYPE);
    jevBackfillDirty ||= isTypeAllowed(JEV_PROCESS_JOB_TYPE);
  }

  const needExitCrawlBackfill =
    isTypeAllowed(ARTICLE_CRAWL_JOB_TYPE) &&
    (crawlBackfillDirty || control.crawlProcessed >= control.crawlBudget);
  const needExitAiBackfill =
    isTypeAllowed(AI_PROCESS_JOB_TYPE) &&
    (aiBackfillDirty || control.scoringProcessed >= control.scoringBudget);
  const needExitJevBackfill =
    isTypeAllowed(JEV_PROCESS_JOB_TYPE) &&
    (jevBackfillDirty ||
      control.scoringProcessed >= control.scoringBudget ||
      control.jevProcessed >= control.jevBudget);
  if (needExitCrawlBackfill || needExitAiBackfill || needExitJevBackfill) {
    const finalNow = getNow();
    if (needExitCrawlBackfill) {
      enqueueArticleCrawlBackfill({ now: finalNow });
    }
    if (needExitAiBackfill) {
      refillAiBackfillWave({ now: finalNow });
    }
    if (needExitJevBackfill) {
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
  if (activeRun && runControl?.draining) {
    return activeRun;
  }
  if (
    activeRun &&
    wakeActiveWorker({
      maxJobs: budget,
      now: options.now,
      jobId: options.jobId,
      onPark: options.onPark,
      types: options.types,
    })
  ) {
    return activeRun;
  }
  const startedAtWallClock = Date.now();
  const initialNow = options.now ?? startedAtWallClock;
  const claimableJobId = isTargetableFeedJob(options.jobId, initialNow)
    ? options.jobId
    : undefined;
  runControl = {
    feedBudget: budget,
    crawlBudget: budget,
    scoringBudget: budget,
    jevBudget: DEFAULT_JEV_JOBS_PER_RUN,
    webhookBudget: budget,
    feedProcessed: 0,
    crawlProcessed: 0,
    scoringProcessed: 0,
    jevProcessed: 0,
    webhookProcessed: 0,
    crawlProcessedByFeed: new Map(),
    allowedTypes: options.types ? new Set(options.types) : null,
    targetedFeedJobIds: new Set(claimableJobId ? [claimableJobId] : []),
    pendingFollowUpJobIds: new Set(),
    reservedFollowUpJobIds: new Set(),
    initialPinnedNow: options.now ?? null,
    pinnedNow: options.now ?? null,
    nowFloor: initialNow,
    startedAtWallClock,
    dirtyBackfill: false,
    draining: false,
    onParkCallbacks: new Set(options.onPark ? [options.onPark] : []),
  };
  const currentControl = runControl;
  activeRun = runDueJobsInternal(options, currentControl).finally(() => {
    activeRun = null;
    runControl = null;
    if (currentControl.onParkCallbacks.size > 0) {
      const callbacks = [...currentControl.onParkCallbacks];
      currentControl.onParkCallbacks.clear();
      for (const cb of callbacks) {
        try {
          cb();
        } catch {
          // Ignore listener errors so the worker loop stays resilient.
        }
      }
    }
    feedFetchSettledHandler?.();
  });
  return activeRun;
}
