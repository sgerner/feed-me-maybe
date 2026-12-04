import { AsyncLocalStorage } from 'node:async_hooks';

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
  permanent?: boolean;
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

export function resolvePublisherDiagnosticsNow(): number {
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
  options?: { now?: number | (() => number) },
): Promise<{ value: T; failure: PublisherFetchFailure | null }> {
  const store: PublisherDiagnosticsStore = {
    now: options?.now,
    failure: null,
  };
  const value = await publisherDiagnosticsStorage.run(store, fn);
  return { value, failure: store.failure };
}

export async function runWithPublisherDiagnosticsStore<T>(
  fn: () => Promise<T>,
  options: { now?: number | (() => number) } = {},
): Promise<{ value: T; failure: PublisherFetchFailure | null }> {
  return capturePublisherFetchFailure(fn, options);
}

export function isRetryablePublisherHttpStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  );
}
