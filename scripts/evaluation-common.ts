/**
 * Shared SystemOne transport, cohort/JSONL I/O, HTTP 429 Retry-After backoff,
 * secret redaction, and per-provider circuit breakers for offline evaluation scripts.
 */

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  ProviderHttpError,
  retryAtFromHeader,
} from '../src/lib/server/ai/provider-error.ts';
import { redactSecrets } from '../src/lib/server/ai/redact.ts';

export const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-latest';
export const SUBQ_ENDPOINT = 'https://api.subq.ai/v1/systemone';
export const SUBQ_MODEL = 'subq-snap-preview';
export const FORMAT_VERSION = 1;
export const REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_BACKOFF_BASE_MS = 1_000;
export const DEFAULT_BACKOFF_MAX_MS = 60_000;
export const DEFAULT_MAX_429_RETRIES = 3;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;

export const SYSTEMONE_PROVIDERS = [
  {
    provider: 'jev',
    model: JEV_MODEL,
    endpoint: JEV_ENDPOINT,
    keyFileEnv: 'JEV_API_KEY_FILE',
  },
  {
    provider: 'subq',
    model: SUBQ_MODEL,
    endpoint: SUBQ_ENDPOINT,
    keyFileEnv: 'SUBQ_API_KEY_FILE',
  },
] as const;

export type ProviderConfig = (typeof SYSTEMONE_PROVIDERS)[number];
export type Provider = ProviderConfig['provider'];
export type ProviderKeyFileEnv = ProviderConfig['keyFileEnv'];
export type Label = 0 | 1 | null;
export type JsonRecord = Record<string, unknown>;
export type RawCohortState = JsonRecord & {
  reader_profile: JsonRecord;
  candidate: JsonRecord;
};

export type BackoffOptions = {
  baseMs?: number;
  maxMs?: number;
  maxRetries?: number;
  maxConsecutiveFailures?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
};

export type BackoffCliFlags = {
  backoffBaseMs: number | null;
  maxBackoffMs: number | null;
};

export type BackoffSettings = {
  baseMs: number;
  maxMs: number;
  maxRetries: number;
  maxConsecutiveFailures: number;
  fetchImpl: typeof fetch;
  sleepImpl: (ms: number) => Promise<void>;
  nowImpl: () => number;
};

export type RetryMeta = {
  retryAtMs?: number;
  httpStatus?: number;
};

export type EvaluationErrorRecord = {
  name: string;
  message: string;
  status?: number;
};

export type ParsedCohortRow<TBaseline, TState = RawCohortState> = {
  id: string;
  label: Label;
  state: TState;
  baseline: TBaseline;
};

export function isObject(value: unknown): value is JsonRecord {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function errorMessage(
  error: unknown,
  extraSecrets: Array<string | undefined> = [],
): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecrets(raw, extraSecrets);
}

export function readConfiguredKeySecrets(): string[] {
  const secrets: string[] = [];
  for (const { keyFileEnv } of SYSTEMONE_PROVIDERS) {
    const keyPath = process.env[keyFileEnv]?.trim();
    if (!keyPath) continue;
    try {
      const key = readFileSync(keyPath, 'utf8').trim();
      if (key) secrets.push(key);
    } catch {
      // Ignore missing or unreadable key files when redacting CLI errors.
    }
  }
  return secrets;
}

export function formatCliError(error: unknown): string {
  return errorMessage(error, readConfiguredKeySecrets());
}

export function formatEvaluationError(
  error: unknown,
  extraSecrets: Array<string | undefined> = [],
): EvaluationErrorRecord {
  const status =
    error instanceof ProviderHttpError
      ? error.status
      : isObject(error) && typeof error.status === 'number'
        ? error.status
        : undefined;
  return {
    name: error instanceof Error ? error.name : 'Error',
    message: errorMessage(error, extraSecrets)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500),
    ...(status === undefined ? {} : { status }),
  };
}

export function readKeyFromFile(envName: ProviderKeyFileEnv): string {
  const path = process.env[envName]?.trim();
  if (!path) {
    throw new Error(`${envName} must point to a file containing the API key`);
  }
  const key = readFileSync(path, 'utf8').trim();
  if (!key) throw new Error(`${envName} points to an empty API key file`);
  return key;
}

export function readProviderKeys(): Record<Provider, string> {
  return {
    jev: readKeyFromFile('JEV_API_KEY_FILE'),
    subq: readKeyFromFile('SUBQ_API_KEY_FILE'),
  };
}

export function readCohortFile<TBaseline, TState = RawCohortState>(
  path: string,
  options: {
    parseBaseline: (rawBaseline: unknown, index: number) => TBaseline;
    parseState?: (rawState: RawCohortState, index: number) => TState;
    missingRowsMessage?: string;
  },
): {
  provenance: unknown;
  rows: Array<ParsedCohortRow<TBaseline, TState>>;
  hash: string;
} {
  const source = readFileSync(path, 'utf8');
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch (error) {
    throw new Error(`Input is not valid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  if (!isObject(value) || !Array.isArray(value.rows)) {
    throw new Error(
      options.missingRowsMessage ?? 'Input must be an object with a rows array',
    );
  }

  const ids = new Set<string>();
  const rows = value.rows.map(
    (raw, index): ParsedCohortRow<TBaseline, TState> => {
      if (!isObject(raw)) throw new Error(`rows[${index}] must be an object`);
      const id = String(raw.id ?? '').trim();
      if (!id) throw new Error(`rows[${index}].id must be non-empty`);
      if (ids.has(id)) throw new Error(`Duplicate row id: ${id}`);
      ids.add(id);
      if (raw.label !== null && raw.label !== 0 && raw.label !== 1) {
        throw new Error(`rows[${index}].label must be 0, 1, or null`);
      }
      if (
        !isObject(raw.state) ||
        !isObject(raw.state.reader_profile) ||
        !isObject(raw.state.candidate)
      ) {
        throw new Error(
          `rows[${index}].state must contain reader_profile and candidate objects`,
        );
      }
      const rawState = raw.state as RawCohortState;
      const state = options.parseState
        ? options.parseState(rawState, index)
        : (rawState as unknown as TState);
      return {
        id,
        label: raw.label,
        state,
        baseline: options.parseBaseline(raw.baseline, index),
      };
    },
  );

  return {
    provenance: value.provenance ?? null,
    rows,
    hash: sha256(source),
  };
}

export function readJsonl(path: string): JsonRecord[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  const records: JsonRecord[] = [];
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isObject(parsed)) records.push(parsed);
    } catch (error) {
      throw new Error(
        `Invalid JSONL at ${path}:${index + 1}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  });
  return records;
}

export function appendJsonl(path: string, record: JsonRecord): void {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8');
}

export function completedCallKeys(
  records: JsonRecord[],
  recordType: string,
  cohortHash: string,
  experimentHash: string,
): Set<string> {
  return new Set(
    records
      .filter(
        (record) =>
          record.recordType === recordType &&
          record.cohortHash === cohortHash &&
          record.experimentHash === experimentHash &&
          record.status === 'ok' &&
          typeof record.callKey === 'string',
      )
      .map((record) => String(record.callKey)),
  );
}

export function responseUsageTokens(
  data: unknown,
): Record<string, number> | null {
  if (!isObject(data) || !isObject(data.usage)) return null;
  const tokens: Record<string, number> = {};
  for (const [key, value] of Object.entries(data.usage)) {
    if (!/token/i.test(key)) continue;
    if (
      typeof value !== 'number' &&
      (typeof value !== 'string' || !value.trim())
    ) {
      continue;
    }
    const number = Number(value);
    if (Number.isFinite(number)) tokens[key] = number;
  }
  return Object.keys(tokens).length ? tokens : null;
}

function envNonNegativeInt(
  name: string,
  fallback: number,
  minimum = 0,
): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}`);
  }
  return parsed;
}

function defaultSleep(ms: number): Promise<void> {
  return ms <= 0
    ? Promise.resolve()
    : new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs = Date.now(),
): number | undefined {
  const trimmed = headerValue?.trim() ?? null;
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const validated = retryAtFromHeader(trimmed);
    if (validated === undefined) return undefined;
    const target = nowMs + Number(trimmed) * 1000;
    return Number.isSafeInteger(target) && target > 0 ? target : undefined;
  }
  return retryAtFromHeader(trimmed);
}

export function computeRateLimitDelayMs(
  attempt: number,
  retryAtMs: number | undefined,
  nowMs = Date.now(),
  options: { baseMs?: number; maxMs?: number } = {},
): number {
  const maxMs = Math.max(0, options.maxMs ?? DEFAULT_BACKOFF_MAX_MS);
  const baseMs = Math.max(0, options.baseMs ?? DEFAULT_BACKOFF_BASE_MS);
  const exponent = Math.max(0, Math.floor(attempt) - 1);
  const expDelayMs = baseMs * 2 ** exponent;
  const headerDelayMs =
    retryAtMs !== undefined ? Math.max(0, retryAtMs - nowMs) : 0;
  return Math.min(maxMs, Math.max(expDelayMs, headerDelayMs));
}

export function consumeBackoffFlag(
  args: string[],
  index: number,
  flags: BackoffCliFlags,
): number | null {
  const argument = args[index];
  if (argument === '--backoff-base-ms') {
    const value = Number(args[index + 1]);
    if (!Number.isInteger(value) || value < 0) {
      throw new Error('--backoff-base-ms must be a non-negative integer');
    }
    flags.backoffBaseMs = value;
    return index + 1;
  }
  if (argument === '--max-backoff-ms') {
    const value = Number(args[index + 1]);
    if (!Number.isInteger(value) || value < 0) {
      throw new Error('--max-backoff-ms must be a non-negative integer');
    }
    flags.maxBackoffMs = value;
    return index + 1;
  }
  return null;
}

export function resolveBackoffSettings(
  cli: { backoffBaseMs?: number | null; maxBackoffMs?: number | null },
  options: BackoffOptions,
): BackoffSettings {
  return {
    baseMs: Math.max(
      0,
      options.baseMs ??
        cli.backoffBaseMs ??
        envNonNegativeInt('EVAL_BACKOFF_BASE_MS', DEFAULT_BACKOFF_BASE_MS),
    ),
    maxMs: Math.max(
      0,
      options.maxMs ??
        cli.maxBackoffMs ??
        envNonNegativeInt('EVAL_BACKOFF_MAX_MS', DEFAULT_BACKOFF_MAX_MS),
    ),
    maxRetries: Math.max(
      0,
      options.maxRetries ??
        envNonNegativeInt('EVAL_MAX_429_RETRIES', DEFAULT_MAX_429_RETRIES),
    ),
    maxConsecutiveFailures: Math.max(
      1,
      options.maxConsecutiveFailures ??
        envNonNegativeInt(
          'EVAL_MAX_CONSECUTIVE_FAILURES',
          DEFAULT_MAX_CONSECUTIVE_FAILURES,
          1,
        ),
    ),
    fetchImpl: options.fetchImpl ?? fetch,
    sleepImpl: options.sleepImpl ?? defaultSleep,
    nowImpl: options.nowImpl ?? Date.now,
  };
}

export function toBackoffOptions(settings: BackoffSettings): BackoffOptions {
  return {
    baseMs: settings.baseMs,
    maxMs: settings.maxMs,
    maxRetries: settings.maxRetries,
    maxConsecutiveFailures: settings.maxConsecutiveFailures,
    fetchImpl: settings.fetchImpl,
    sleepImpl: settings.sleepImpl,
    nowImpl: settings.nowImpl,
  };
}

export async function postSystemOne(params: {
  endpoint: string;
  apiKey: string;
  body: string;
  settings: BackoffSettings;
  retryMeta?: RetryMeta;
  onResponseBytes?: (bytes: number) => void;
}): Promise<{ data: unknown; responseBytes: number }> {
  const { endpoint, apiKey, body, settings, retryMeta, onResponseBytes } =
    params;
  let response: Response | null = null;
  let responseText = '';
  let responseBytes = 0;
  let lastRetryAtMs: number | undefined;

  for (let attempt = 1; attempt <= settings.maxRetries + 1; attempt += 1) {
    response = await settings.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    responseText = await response.text();
    responseBytes = Buffer.byteLength(responseText, 'utf8');
    onResponseBytes?.(responseBytes);

    if (response.status === 429) {
      const nowMs = settings.nowImpl();
      lastRetryAtMs = parseRetryAfterMs(
        response.headers.get('retry-after'),
        nowMs,
      );
      if (retryMeta) {
        retryMeta.httpStatus = 429;
        retryMeta.retryAtMs = lastRetryAtMs;
      }
      if (attempt <= settings.maxRetries) {
        const delayMs = computeRateLimitDelayMs(attempt, lastRetryAtMs, nowMs, {
          baseMs: settings.baseMs,
          maxMs: settings.maxMs,
        });
        await settings.sleepImpl(delayMs);
        continue;
      }
    }
    break;
  }

  if (!response || !response.ok) {
    const status = response?.status ?? 0;
    if (retryMeta) retryMeta.httpStatus = status;
    const detail = redactSecrets(responseText, [apiKey])
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 400);
    throw new ProviderHttpError(
      `HTTP ${status}${detail ? `: ${detail}` : ''}`,
      status,
      status === 429 ? lastRetryAtMs : undefined,
    );
  }

  let data: unknown;
  try {
    data = JSON.parse(responseText);
  } catch {
    throw new Error(
      'API returned a successful response that was not valid JSON',
    );
  }
  return { data, responseBytes };
}

export function isPermanentHttpStatus(status: number | undefined): boolean {
  return status !== undefined && new ProviderHttpError('', status).permanent;
}

export function createFailureTracker(
  settings: BackoffSettings,
  callLabel: 'API' | 'batch',
) {
  let failures = 0;
  const consecutiveFailures: Record<Provider, number> = {
    jev: 0,
    subq: 0,
  };
  const providerCooldownUntil: Partial<Record<Provider, number>> = {};

  return {
    get failures(): number {
      return failures;
    },
    async waitForCooldown(provider: Provider): Promise<void> {
      const cooldownUntil = providerCooldownUntil[provider];
      if (cooldownUntil === undefined) return;
      delete providerCooldownUntil[provider];
      const remainingMs = cooldownUntil - settings.nowImpl();
      if (remainingMs > 0) {
        await settings.sleepImpl(Math.min(settings.maxMs, remainingMs));
      }
    },
    recordSuccess(provider: Provider): void {
      consecutiveFailures[provider] = 0;
      delete providerCooldownUntil[provider];
    },
    recordFailure(
      provider: Provider,
      errorStatus: number | undefined,
      retryMeta?: RetryMeta,
    ): string | null {
      failures += 1;
      consecutiveFailures[provider] += 1;
      const status = retryMeta?.httpStatus ?? errorStatus;
      if (status === 429 && retryMeta?.retryAtMs !== undefined) {
        providerCooldownUntil[provider] = retryMeta.retryAtMs;
      }
      if (isPermanentHttpStatus(status)) {
        return `${provider} returned HTTP ${status}; stopped before further calls`;
      }
      if (consecutiveFailures[provider] >= settings.maxConsecutiveFailures) {
        const countLabel =
          settings.maxConsecutiveFailures === 3
            ? 'Three'
            : String(settings.maxConsecutiveFailures);
        return `${countLabel} consecutive ${provider} ${callLabel} calls failed; stopped before further calls`;
      }
      return null;
    },
  };
}
