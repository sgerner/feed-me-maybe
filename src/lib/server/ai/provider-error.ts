import { redactSecrets } from '#lib/server/ai/redact.ts';
import {
  isPermanentSafeFetchError,
  readResponseText,
  retryAtFromHeader as parseNetworkRetryAtFromHeader,
} from '#lib/server/network.ts';

/** A provider rejection whose HTTP status survives wrapping by processing jobs. */
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly retryAt?: number;
  readonly activateCooldown: boolean;

  constructor(
    message: string,
    status: number,
    retryAt?: number,
    options?: { activateCooldown?: boolean },
  ) {
    super(message);
    this.status = status;
    this.retryAt = retryAt;
    this.activateCooldown = options?.activateCooldown === true;
  }

  get permanent(): boolean {
    return (
      this.status >= 400 &&
      this.status < 500 &&
      ![408, 425, 429].includes(this.status)
    );
  }
}

export function collectErrorChain(error: unknown): unknown[] {
  const seen = new Set<unknown>();
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current =
      typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return chain;
}

export function extractProviderHttpError(
  error: unknown,
): ProviderHttpError | null {
  for (const item of collectErrorChain(error)) {
    if (item instanceof ProviderHttpError) {
      return item;
    }
  }
  return null;
}

export function isPermanentAiError(error: unknown): boolean {
  for (const item of collectErrorChain(error)) {
    if (item instanceof ProviderHttpError && item.permanent) {
      return true;
    }
    if (
      item instanceof Error &&
      (item as { permanent?: unknown }).permanent === true
    ) {
      return true;
    }
    if (isPermanentSafeFetchError(item)) {
      return true;
    }
  }
  return false;
}

export type AiAttemptRequestIdentity = {
  articleId: string;
  promptHash: string;
  modelScope: string;
  configRevision: number;
};

const AI_ATTEMPT_REQUEST_IDENTITY_SYMBOL = Symbol.for(
  'feed-me-maybe.aiAttemptRequestIdentity',
);

export function attachAiAttemptRequestIdentity<T extends Error>(
  error: T,
  identity: AiAttemptRequestIdentity,
): T {
  Object.defineProperty(error, AI_ATTEMPT_REQUEST_IDENTITY_SYMBOL, {
    value: identity,
    enumerable: false,
    configurable: true,
  });
  return error;
}

export function extractAiAttemptRequestIdentity(
  error: unknown,
  expectedArticleId?: string,
): AiAttemptRequestIdentity | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === 'object') {
      const candidate = (
        current as { [AI_ATTEMPT_REQUEST_IDENTITY_SYMBOL]?: unknown }
      )[AI_ATTEMPT_REQUEST_IDENTITY_SYMBOL];
      if (
        isObjectRecord(candidate) &&
        typeof candidate.articleId === 'string' &&
        candidate.articleId.length > 0 &&
        typeof candidate.promptHash === 'string' &&
        typeof candidate.modelScope === 'string' &&
        typeof candidate.configRevision === 'number' &&
        Number.isFinite(candidate.configRevision)
      ) {
        if (
          expectedArticleId === undefined ||
          candidate.articleId === expectedArticleId
        ) {
          return {
            articleId: candidate.articleId,
            promptHash: candidate.promptHash,
            modelScope: candidate.modelScope,
            configRevision: candidate.configRevision,
          };
        }
      }
      current =
        'cause' in current ? (current as { cause?: unknown }).cause : undefined;
    } else {
      break;
    }
  }
  return null;
}

export const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_RETRY_DELAY_MS = MAX_RETRY_DELAY_MS;
// An empty provider balance (HTTP 402) only clears when someone tops it up, so AI cooldowns wait
// this long instead of a minute. Saving AI settings still clears the cooldown immediately.
export const AI_BILLING_COOLDOWN_MS = 60 * 60 * 1000;
const DEFAULT_AI_PROVIDER_COOLDOWN_MS = 60_000;
const AI_COOLDOWN_STATUS_CODES = new Set([400, 401, 402, 403, 404, 429]);

export function resolveAiProviderCooldownRetryAt(
  error: ProviderHttpError | null | undefined,
  now = Date.now(),
): number | null {
  if (
    !error ||
    (!AI_COOLDOWN_STATUS_CODES.has(error.status) && !error.activateCooldown)
  ) {
    return null;
  }
  const minimumCooldownMs =
    error.status === 402
      ? AI_BILLING_COOLDOWN_MS
      : DEFAULT_AI_PROVIDER_COOLDOWN_MS;
  const providerRetryAt =
    typeof error.retryAt === 'number' && Number.isFinite(error.retryAt)
      ? error.retryAt
      : 0;
  return Math.min(
    Math.max(now + minimumCooldownMs, providerRetryAt),
    now + MAX_RETRY_DELAY_MS,
  );
}
export const ERROR_BODY_MAX_BYTES = 16 * 1024;

const UNIX_EPOCH_MS_THRESHOLD = 1_000_000_000_000;
const UNIX_EPOCH_SECONDS_THRESHOLD = 1_000_000_000;
const DUPLICATE_RETRY_VALUE_SPLIT =
  /(?<!\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)),/i;
const COMPOUND_DURATION_RE = /^(?:\d+(?:\.\d+)?\s*(?:ms|s|m|h)\s*)+$/i;
const DURATION_TOKEN_RE = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/gi;
const RATE_LIMIT_RESET_HEADERS = [
  'x-ratelimit-reset',
  'ratelimit-reset',
  'x-ratelimit-reset-requests',
  'x-ratelimit-reset-tokens',
] as const;

export function retryAtFromHeader(
  value: string | null | undefined,
  now = Date.now(),
  maxDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
): number | undefined {
  return parseNetworkRetryAtFromHeader(value, now, maxDelayMs);
}

export function parseRetryValue(
  value: unknown,
  now = Date.now(),
  maxDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
): number | undefined {
  if (!Number.isFinite(now) || !Number.isFinite(maxDelayMs)) {
    return undefined;
  }
  const maxRetryAt = now + Math.max(0, Math.round(maxDelayMs));

  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    let resolved: number;
    if (value >= UNIX_EPOCH_MS_THRESHOLD) {
      const epochMs = Math.round(value);
      if (epochMs < now) return undefined;
      resolved = Math.min(epochMs, maxRetryAt);
    } else if (value >= UNIX_EPOCH_SECONDS_THRESHOLD) {
      const epochMs = Math.round(value * 1000);
      if (epochMs < now) return undefined;
      resolved = Math.min(epochMs, maxRetryAt);
    } else {
      resolved = Math.min(now + Math.round(value * 1000), maxRetryAt);
    }
    return Number.isSafeInteger(resolved) && resolved > 0
      ? resolved
      : undefined;
  }

  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return parseRetryValue(Number(trimmed), now, maxDelayMs);
  }
  if (COMPOUND_DURATION_RE.test(trimmed)) {
    let totalMs = 0;
    for (const tokenMatch of trimmed.matchAll(DURATION_TOKEN_RE)) {
      const amount = Number(tokenMatch[1]);
      if (!Number.isFinite(amount) || amount < 0) return undefined;
      const unit = tokenMatch[2].toLowerCase();
      const multiplier =
        unit === 'ms'
          ? 1
          : unit === 'm'
            ? 60_000
            : unit === 'h'
              ? 3_600_000
              : 1000;
      totalMs += amount * multiplier;
    }
    if (!Number.isFinite(totalMs) || totalMs <= 0) return undefined;
    const resolved = Math.min(now + Math.round(totalMs), maxRetryAt);
    return Number.isSafeInteger(resolved) && resolved > 0
      ? resolved
      : undefined;
  }
  if (DUPLICATE_RETRY_VALUE_SPLIT.test(trimmed)) {
    let latest: number | undefined;
    for (const part of trimmed.split(DUPLICATE_RETRY_VALUE_SPLIT)) {
      const candidate = parseRetryValue(part.trim(), now, maxDelayMs);
      if (candidate !== undefined) {
        latest = latest === undefined ? candidate : Math.max(latest, candidate);
      }
    }
    return latest;
  }
  return retryAtFromHeader(trimmed, now, maxDelayMs);
}

export function isObjectRecord(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function hasInlineError(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'object') {
    return Array.isArray(value)
      ? value.length > 0
      : Object.keys(value).length > 0;
  }
  return true;
}

function getHeaderCaseInsensitive(
  headers: Record<string, unknown>,
  name: string,
): unknown {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function parseMillisecondDelayValue(
  value: unknown,
  now: number,
  maxDelayMs: number,
): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return parseRetryValue(`${value}ms`, now, maxDelayMs);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return parseRetryValue(`${trimmed}ms`, now, maxDelayMs);
    }
    return parseRetryValue(trimmed, now, maxDelayMs);
  }
  return undefined;
}

function resolveLatestRateLimitReset(
  getHeader: (name: string) => unknown,
  now: number,
  maxDelayMs: number,
): number | undefined {
  let latest: number | undefined;
  for (const resetHeader of RATE_LIMIT_RESET_HEADERS) {
    const parsed = parseRetryValue(getHeader(resetHeader), now, maxDelayMs);
    if (parsed !== undefined) {
      latest = latest === undefined ? parsed : Math.max(latest, parsed);
    }
  }
  return latest;
}

function resolveRecordRetryAt(
  rawError: unknown,
  now: number,
  maxDelayMs: number,
): number | undefined {
  const record = isObjectRecord(rawError) ? rawError : undefined;
  if (!record) return undefined;
  const metadata = isObjectRecord(record.metadata)
    ? record.metadata
    : undefined;
  const metaHeaders =
    metadata && isObjectRecord(metadata.headers) ? metadata.headers : undefined;

  for (const msCandidate of [
    record.retryAfterMs,
    record.retry_after_ms,
    metadata?.retryAfterMs,
    metadata?.retry_after_ms,
  ]) {
    const parsed = parseMillisecondDelayValue(msCandidate, now, maxDelayMs);
    if (parsed !== undefined) return parsed;
  }

  const typedCandidates: unknown[] = [
    record.retryAt,
    record.retry_at,
    record.retryAfter,
    record.retry_after,
    record.resetAt,
    record.reset_at,
    metadata?.retryAt,
    metadata?.retry_at,
    metadata?.retryAfter,
    metadata?.retry_after,
    metadata?.resetAt,
    metadata?.reset_at,
  ];
  for (const candidate of typedCandidates) {
    const parsed = parseRetryValue(candidate, now, maxDelayMs);
    if (parsed !== undefined) return parsed;
  }

  if (metaHeaders) {
    const rawMetaRetryAfter = getHeaderCaseInsensitive(
      metaHeaders,
      'retry-after',
    );
    if (typeof rawMetaRetryAfter === 'string') {
      const parsed = retryAtFromHeader(rawMetaRetryAfter, now, maxDelayMs);
      if (parsed !== undefined) return parsed;
    } else if (typeof rawMetaRetryAfter === 'number') {
      const parsed = retryAtFromHeader(
        String(rawMetaRetryAfter),
        now,
        maxDelayMs,
      );
      if (parsed !== undefined) return parsed;
    }
    const latestReset = resolveLatestRateLimitReset(
      (name) => getHeaderCaseInsensitive(metaHeaders, name),
      now,
      maxDelayMs,
    );
    if (latestReset !== undefined) return latestReset;
  }

  return undefined;
}

export function resolveInlineErrorRetryAt(
  rawError: unknown,
  responseHeaders: Headers,
  now = Date.now(),
  maxDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
): number | undefined {
  const recordRetryAt = resolveRecordRetryAt(rawError, now, maxDelayMs);
  if (recordRetryAt !== undefined) return recordRetryAt;

  const headerRetryAfter = retryAtFromHeader(
    responseHeaders.get('retry-after'),
    now,
    maxDelayMs,
  );
  if (headerRetryAfter !== undefined) return headerRetryAfter;

  return resolveLatestRateLimitReset(
    (name) => responseHeaders.get(name),
    now,
    maxDelayMs,
  );
}

export function resolveInlineErrorStatus(
  rawError: unknown,
  fallbackStatus = 502,
): number {
  const record = isObjectRecord(rawError) ? rawError : undefined;
  const metadata =
    record && isObjectRecord(record.metadata) ? record.metadata : undefined;

  for (const candidate of [
    record?.code,
    record?.status,
    record?.statusCode,
    record?.http_status,
    metadata?.status,
    metadata?.code,
  ]) {
    if (
      typeof candidate === 'number' &&
      Number.isInteger(candidate) &&
      candidate >= 400 &&
      candidate <= 599
    ) {
      return candidate;
    }
    if (typeof candidate === 'string' && /^\d{3}$/.test(candidate.trim())) {
      const parsed = Number(candidate.trim());
      if (parsed >= 400 && parsed <= 599) return parsed;
    }
  }

  const singleTokenString =
    typeof rawError === 'string' && /^[a-z0-9_.:-]+$/i.test(rawError.trim())
      ? rawError.trim()
      : undefined;

  for (const token of [
    record?.code,
    record?.type,
    record?.status,
    metadata?.code,
    metadata?.type,
    singleTokenString,
  ]) {
    if (typeof token !== 'string') continue;
    const normalized = token.trim().toLowerCase();
    if (!normalized) continue;
    if (
      normalized.includes('rate_limit') ||
      normalized.includes('too_many_requests') ||
      normalized.includes('resource_exhausted')
    ) {
      return 429;
    }
    if (
      normalized.includes('insufficient_quota') ||
      normalized.includes('insufficient_credits') ||
      normalized.includes('payment_required') ||
      normalized.includes('credit') ||
      normalized.includes('billing')
    ) {
      return 402;
    }
    if (
      normalized.includes('invalid_api_key') ||
      normalized.includes('authentication') ||
      normalized.includes('unauthorized') ||
      normalized.includes('unauthenticated')
    ) {
      return 401;
    }
    if (
      normalized.includes('permission') ||
      normalized.includes('forbidden') ||
      normalized.includes('access_denied') ||
      normalized.includes('moderation') ||
      normalized.includes('content_filter')
    ) {
      return 403;
    }
    if (normalized.includes('not_found')) {
      return 404;
    }
    if (normalized.includes('timeout')) {
      return 408;
    }
    if (
      normalized.includes('invalid_request') ||
      normalized.includes('bad_request') ||
      normalized.includes('context_length') ||
      normalized.includes('invalid_argument') ||
      normalized.includes('invalid_input') ||
      normalized.includes('invalid_question') ||
      normalized.includes('validation_error')
    ) {
      return 400;
    }
    if (normalized.includes('unprocessable')) {
      return 422;
    }
    if (
      normalized.includes('overloaded') ||
      normalized.includes('service_unavailable')
    ) {
      return 503;
    }
  }

  return fallbackStatus;
}

function formatErrorDetailArray(detail: unknown): string {
  if (!Array.isArray(detail) || detail.length === 0) {
    return '';
  }
  const parts: string[] = [];
  for (const item of detail) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) parts.push(trimmed);
      continue;
    }
    if (!isObjectRecord(item)) {
      continue;
    }
    const loc = Array.isArray(item.loc)
      ? item.loc
          .filter(
            (segment): segment is string | number =>
              (typeof segment === 'string' && segment.trim().length > 0) ||
              (typeof segment === 'number' && Number.isFinite(segment)),
          )
          .map((segment) =>
            typeof segment === 'string' ? segment.trim() : String(segment),
          )
          .join('.')
      : typeof item.loc === 'string'
        ? item.loc.trim()
        : '';
    const msg =
      typeof item.msg === 'string' && item.msg.trim()
        ? item.msg.trim()
        : typeof item.message === 'string' && item.message.trim()
          ? item.message.trim()
          : '';
    if (loc && msg) {
      parts.push(`${loc}: ${msg}`);
    } else if (msg) {
      parts.push(msg);
    } else if (loc) {
      parts.push(loc);
    }
  }
  return parts.join('; ');
}

export function extractInlineErrorDetail(rawError: unknown): string {
  if (typeof rawError === 'string') {
    return rawError.trim();
  }
  if (!isObjectRecord(rawError)) {
    return '';
  }
  const detailText =
    typeof rawError.detail === 'string' && rawError.detail.trim()
      ? rawError.detail.trim()
      : formatErrorDetailArray(rawError.detail);
  const rawMessageText =
    typeof rawError.message === 'string' && rawError.message.trim()
      ? rawError.message.trim()
      : typeof rawError.error === 'string' && rawError.error.trim()
        ? rawError.error.trim()
        : typeof rawError.reason === 'string' && rawError.reason.trim()
          ? rawError.reason.trim()
          : typeof rawError.code === 'string' && rawError.code.trim()
            ? rawError.code.trim()
            : '';
  const messageText = detailText
    ? rawMessageText && !rawMessageText.includes(detailText)
      ? `${rawMessageText}: ${detailText}`
      : detailText
    : rawMessageText;
  const metadata = isObjectRecord(rawError.metadata)
    ? rawError.metadata
    : undefined;
  const rawMeta =
    metadata && typeof metadata.raw === 'string' ? metadata.raw.trim() : '';
  if (messageText && rawMeta && !messageText.includes(rawMeta)) {
    return `${messageText} - ${rawMeta}`;
  }
  return messageText || rawMeta;
}

export function buildInlineProviderHttpError(
  rawError: unknown,
  responseHeaders: Headers,
  options: {
    providerLabel: string;
    extraSecrets?: Array<string | null | undefined>;
    now?: number;
    maxDelayMs?: number;
    fallbackStatus?: number;
  },
): ProviderHttpError {
  const now = options.now ?? Date.now();
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const status = resolveInlineErrorStatus(rawError, options.fallbackStatus);
  const retryAt = resolveInlineErrorRetryAt(
    rawError,
    responseHeaders,
    now,
    maxDelayMs,
  );
  const rawDetail = extractInlineErrorDetail(rawError);
  const detail = redactSecrets(
    rawDetail.replace(/\s+/g, ' ').trim(),
    options.extraSecrets,
  ).slice(0, 300);
  const message = `${options.providerLabel} returned HTTP ${status}${detail ? `: ${detail}` : ''}`;
  return new ProviderHttpError(message, status, retryAt);
}

export async function readNonOkProviderHttpError(
  response: Response,
  options: {
    providerLabel: string;
    extraSecrets?: Array<string | null | undefined>;
    now?: number;
    maxDelayMs?: number;
    maxBytes?: number;
  },
): Promise<ProviderHttpError> {
  const now = options.now ?? Date.now();
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const maxBytes = options.maxBytes ?? ERROR_BODY_MAX_BYTES;
  const rawError = await readResponseText(response, maxBytes).catch(() => '');

  let parsedRecord: Record<string, unknown> | undefined;
  let envelopeError: unknown;
  try {
    const parsed = JSON.parse(rawError) as unknown;
    if (isObjectRecord(parsed)) {
      parsedRecord = parsed;
      if (hasInlineError(parsed.error)) {
        envelopeError = parsed.error;
      } else if (
        Array.isArray(parsed.errors) &&
        parsed.errors.length > 0 &&
        hasInlineError(parsed.errors[0])
      ) {
        envelopeError = parsed.errors[0];
      }
    }
  } catch {
    // Non-JSON upstream error body.
  }

  const retryAt =
    retryAtFromHeader(response.headers.get('retry-after'), now, maxDelayMs) ??
    resolveRecordRetryAt(envelopeError, now, maxDelayMs) ??
    resolveRecordRetryAt(parsedRecord, now, maxDelayMs) ??
    resolveInlineErrorRetryAt(undefined, response.headers, now, maxDelayMs);

  const structuredDetail =
    extractInlineErrorDetail(envelopeError) ||
    extractInlineErrorDetail(parsedRecord);
  const rawDetail = structuredDetail || rawError;
  const detail = redactSecrets(
    rawDetail.replace(/\s+/g, ' ').trim(),
    options.extraSecrets,
  ).slice(0, 300);
  const message = `${options.providerLabel} returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`;
  return new ProviderHttpError(message, response.status, retryAt);
}
