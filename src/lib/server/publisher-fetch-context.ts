import { AsyncLocalStorage } from 'node:async_hooks';
import { SafeFetchError } from './network';

export type PublisherFetchFailureReason =
  | 'http_error'
  | 'timeout'
  | 'dns_failure'
  | 'network_error'
  | 'challenge'
  | 'empty_extraction'
  | 'blocked_fetch';

export type PublisherFetchFailure = {
  error: string;
  retryable: boolean;
  permanent: boolean;
  httpStatus?: number;
  retryAt?: number;
  ssrfBlocked?: boolean;
  reason?: PublisherFetchFailureReason;
  cause?: unknown;
};

export class PublisherFetchError extends Error {
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly retryAt?: number;
  readonly ssrfBlocked?: boolean;

  constructor(
    message: string,
    options?: {
      retryable?: boolean;
      httpStatus?: number;
      retryAt?: number;
      ssrfBlocked?: boolean;
      cause?: unknown;
    },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'PublisherFetchError';
    this.retryable = options?.retryable ?? true;
    if (options?.httpStatus !== undefined) {
      this.httpStatus = options.httpStatus;
    }
    if (options?.retryAt !== undefined) {
      this.retryAt = options.retryAt;
    }
    if (options?.ssrfBlocked !== undefined) {
      this.ssrfBlocked = options.ssrfBlocked;
    }
  }
}

type PublisherDiagnosticsStore = {
  now?: number | (() => number);
  failure: PublisherFetchFailure | null;
};

const publisherDiagnosticsStorage =
  new AsyncLocalStorage<PublisherDiagnosticsStore>();

export function getPublisherDiagnosticsNow(): number {
  const store = publisherDiagnosticsStorage.getStore();
  if (!store || store.now === undefined) return Date.now();
  return typeof store.now === 'function' ? store.now() : store.now;
}

export function recordPublisherFailure(failure: PublisherFetchFailure): void {
  const store = publisherDiagnosticsStorage.getStore();
  if (store) {
    store.failure = failure;
  }
}

export async function capturePublisherFetchFailure<T>(
  fn: () => Promise<T>,
  options: { now?: number | (() => number) } = {},
): Promise<{ value: T; failure: PublisherFetchFailure | null }> {
  const store: PublisherDiagnosticsStore = {
    now: options.now,
    failure: null,
  };
  const value = await publisherDiagnosticsStorage.run(store, fn);
  return { value, failure: store.failure };
}

export function isRetryablePublisherHttpStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  );
}

function getErrorCode(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const code = (value as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

function isTimeoutOrAbortError(error: unknown): boolean {
  const candidates = [
    error,
    error instanceof Error ? error.cause : undefined,
  ].filter(Boolean);
  for (const item of candidates) {
    const name = item instanceof Error ? item.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') return true;
    const code = getErrorCode(item).toUpperCase();
    if (
      code === 'ETIMEDOUT' ||
      code === 'ESOCKETTIMEDOUT' ||
      code === 'UND_ERR_CONNECT_TIMEOUT' ||
      code === 'UND_ERR_HEADERS_TIMEOUT' ||
      code === 'UND_ERR_BODY_TIMEOUT'
    ) {
      return true;
    }
    const msg = item instanceof Error ? item.message : String(item);
    if (/\b(?:timed?\s*out|timeout|aborted)\b/i.test(msg)) {
      return true;
    }
  }
  return false;
}

export function classifyPublisherFetchException(
  error: unknown,
): PublisherFetchFailure {
  const cause = error instanceof Error ? error.cause : undefined;
  const safeFetchErr =
    error instanceof SafeFetchError
      ? error
      : cause instanceof SafeFetchError
        ? cause
        : undefined;
  if (safeFetchErr) {
    if (safeFetchErr.code === 'dns_failure') {
      return {
        error: safeFetchErr.message || 'Unable to resolve remote host',
        retryable: true,
        permanent: false,
        reason: 'dns_failure',
        cause: error,
      };
    }
    const ssrfBlocked =
      safeFetchErr.code === 'private_network' ||
      safeFetchErr.code === 'invalid_url' ||
      safeFetchErr.code === 'unsafe_redirect';
    return {
      error: safeFetchErr.message || 'Blocked publisher fetch',
      retryable: false,
      permanent: true,
      ...(ssrfBlocked ? { ssrfBlocked: true } : {}),
      reason: 'blocked_fetch',
      cause: error,
    };
  }

  if (isTimeoutOrAbortError(error)) {
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Publisher request timed out';
    return {
      error: message,
      retryable: true,
      permanent: false,
      reason: 'timeout',
      cause: error,
    };
  }

  const code = (getErrorCode(error) || getErrorCode(cause)).toUpperCase();
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_FAIL') {
    return {
      error:
        error instanceof Error && error.message
          ? error.message
          : 'Unable to resolve remote host',
      retryable: true,
      permanent: false,
      reason: 'dns_failure',
      cause: error,
    };
  }

  return {
    error:
      error instanceof Error && error.message
        ? error.message
        : 'Publisher network request failed',
    retryable: true,
    permanent: false,
    reason: 'network_error',
    cause: error,
  };
}
