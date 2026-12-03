import { retryAtFromHeader as parseNetworkRetryAtFromHeader } from '#lib/server/network.ts';

/** A provider rejection whose HTTP status survives wrapping by processing jobs. */
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly retryAt?: number;

  constructor(message: string, status: number, retryAt?: number) {
    super(message);
    this.status = status;
    this.retryAt = retryAt;
  }

  get permanent(): boolean {
    return (
      this.status >= 400 &&
      this.status < 500 &&
      ![408, 425, 429].includes(this.status)
    );
  }
}

export const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_RETRY_DELAY_MS = MAX_RETRY_DELAY_MS;

const UNIX_EPOCH_MS_THRESHOLD = 1_000_000_000_000;
const UNIX_EPOCH_SECONDS_THRESHOLD = 1_000_000_000;
const DUPLICATE_RETRY_VALUE_SPLIT =
  /(?<!\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)),/i;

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
  const durationMatch = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/i.exec(trimmed);
  if (durationMatch) {
    const amount = Number(durationMatch[1]);
    if (!Number.isFinite(amount) || amount <= 0) return undefined;
    const unit = durationMatch[2].toLowerCase();
    const multiplier =
      unit === 'ms'
        ? 1
        : unit === 'm'
          ? 60_000
          : unit === 'h'
            ? 3_600_000
            : 1000;
    const resolved = Math.min(
      now + Math.round(amount * multiplier),
      maxRetryAt,
    );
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
