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

export const DEFAULT_MAX_RETRY_DELAY_MS = 60 * 60 * 1000;

const UNIX_EPOCH_SECONDS_THRESHOLD = 1_000_000_000;
const DUPLICATE_RETRY_AFTER_SPLIT =
  /(?<!\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)),/i;
const DATE_LIKE_RETRY_AFTER =
  /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s|\d{1,2}\s+[A-Za-z]{3}\s+\d{2,4}\s+\d{2}:\d{2}|\d{4}-\d{2}-\d{2}(?:[T\s]|$))/i;

function parseSingleRetryAt(
  part: string,
  now: number,
  maxRetryAt: number,
): number | undefined {
  if (!part || part.startsWith('-') || part.startsWith('+')) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(part)) {
    const numeric = Number(part);
    if (!Number.isFinite(numeric) || numeric < 0) return undefined;
    if (numeric >= UNIX_EPOCH_SECONDS_THRESHOLD) {
      const epochMs = Math.round(numeric * 1000);
      if (epochMs < now) return undefined;
      return Math.min(epochMs, maxRetryAt);
    }
    const targetMs = now + Math.round(numeric * 1000);
    return Math.min(targetMs, maxRetryAt);
  }

  if (!DATE_LIKE_RETRY_AFTER.test(part)) return undefined;

  const parsed = Date.parse(part);
  if (!Number.isFinite(parsed) || parsed < now) return undefined;
  return Math.min(Math.round(parsed), maxRetryAt);
}

export function retryAtFromHeader(
  value: string | null | undefined,
  now = Date.now(),
  maxDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
): number | undefined {
  if (!value || !Number.isFinite(now) || !Number.isFinite(maxDelayMs)) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  const maxRetryAt = now + Math.max(0, Math.round(maxDelayMs));
  let latest: number | undefined;
  for (const rawPart of trimmed.split(DUPLICATE_RETRY_AFTER_SPLIT)) {
    const candidate = parseSingleRetryAt(rawPart.trim(), now, maxRetryAt);
    if (candidate !== undefined && Number.isSafeInteger(candidate)) {
      latest = latest === undefined ? candidate : Math.max(latest, candidate);
    }
  }
  return latest;
}
