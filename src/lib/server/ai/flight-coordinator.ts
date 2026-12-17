import type { ProcessArticleTelemetry } from './processor.ts';
import type { AiAttemptRequestIdentity } from './provider-error.ts';

export type AiArticleFlightOutcome = {
  telemetry: ProcessArticleTelemetry | void;
  entered: boolean;
  committed: boolean;
  startedRevision: number;
  aborted: boolean;
};

export type RunCoordinatedAiArticleOptions = {
  articleId: string;
  force?: boolean;
  revision?: number;
  kind: 'manual' | 'worker';
  signal?: AbortSignal;
  onRequestIdentity?: (identity: AiAttemptRequestIdentity) => void;
  run: (context: {
    signal: AbortSignal;
    onRequestIdentity: (identity: AiAttemptRequestIdentity) => void;
    hasManualWaiter: () => boolean;
  }) => Promise<Omit<AiArticleFlightOutcome, 'aborted'>>;
};

type ActiveAiArticleFlight = {
  articleId: string;
  force: boolean;
  revision?: number;
  controller: AbortController;
  waiterCount: number;
  workerLeases: number;
  settled: boolean;
  promise: Promise<AiArticleFlightOutcome>;
  identityListeners: Set<(identity: AiAttemptRequestIdentity) => void>;
  lastIdentity: AiAttemptRequestIdentity | null;
};

const activeFlights = new Map<string, ActiveAiArticleFlight>();

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  return new DOMException(
    typeof reason === 'string' && reason.trim()
      ? reason
      : 'AI summarization request was aborted',
    'AbortError',
  );
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { name?: unknown }).name === 'AbortError';
}

function maybeAbortFlight(flight: ActiveAiArticleFlight): void {
  if (
    !flight.settled &&
    flight.waiterCount === 0 &&
    flight.workerLeases === 0 &&
    !flight.controller.signal.aborted
  ) {
    if (activeFlights.get(flight.articleId) === flight) {
      activeFlights.delete(flight.articleId);
    }
    flight.controller.abort(
      new DOMException('AI summarization flight aborted', 'AbortError'),
    );
  }
}

function waitForSettlement(
  promise: Promise<unknown>,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    return promise.then(
      () => undefined,
      () => undefined,
    );
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
    );
  });
}

function attachToFlight(
  flight: ActiveAiArticleFlight,
  options: RunCoordinatedAiArticleOptions,
): Promise<AiArticleFlightOutcome> {
  const { onRequestIdentity, kind, signal } = options;

  if (onRequestIdentity) {
    if (flight.lastIdentity) {
      onRequestIdentity(flight.lastIdentity);
    }
    flight.identityListeners.add(onRequestIdentity);
  }

  if (signal?.aborted) {
    if (onRequestIdentity) {
      flight.identityListeners.delete(onRequestIdentity);
    }
    maybeAbortFlight(flight);
    return Promise.reject(createAbortError(signal.reason));
  }

  const increment = () => {
    if (kind === 'worker') {
      flight.workerLeases += 1;
    } else {
      flight.waiterCount += 1;
    }
  };
  const decrement = () => {
    if (kind === 'worker') {
      flight.workerLeases -= 1;
    } else {
      flight.waiterCount -= 1;
    }
  };

  increment();
  if (!signal) {
    return flight.promise.finally(() => {
      if (onRequestIdentity) {
        flight.identityListeners.delete(onRequestIdentity);
      }
      decrement();
      maybeAbortFlight(flight);
    });
  }

  return new Promise<AiArticleFlightOutcome>((resolve, reject) => {
    let detached = false;
    const cleanup = () => {
      if (detached) return;
      detached = true;
      signal.removeEventListener('abort', onAbort);
      if (onRequestIdentity) {
        flight.identityListeners.delete(onRequestIdentity);
      }
      decrement();
      maybeAbortFlight(flight);
    };
    const onAbort = () => {
      cleanup();
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void flight.promise.then(
      (outcome) => {
        if (detached) return;
        cleanup();
        resolve(outcome);
      },
      (error: unknown) => {
        if (detached) return;
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export async function runCoordinatedAiArticle(
  options: RunCoordinatedAiArticleOptions,
): Promise<AiArticleFlightOutcome> {
  const { articleId, revision, signal } = options;
  const force = options.force === true;

  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  while (true) {
    const existing = activeFlights.get(articleId);
    if (existing) {
      if ((force && !existing.force) || existing.revision !== revision) {
        await waitForSettlement(existing.promise, signal);
        if (signal?.aborted) {
          throw createAbortError(signal.reason);
        }
        continue;
      }
      return await attachToFlight(existing, options);
    }

    const controller = new AbortController();
    const identityListeners = new Set<
      (identity: AiAttemptRequestIdentity) => void
    >();
    const flight: ActiveAiArticleFlight = {
      articleId,
      force,
      revision,
      controller,
      waiterCount: 0,
      workerLeases: 0,
      settled: false,
      promise: Promise.resolve({
        telemetry: undefined,
        entered: false,
        committed: false,
        startedRevision: 0,
        aborted: false,
      }),
      identityListeners,
      lastIdentity: null,
    };

    const emitIdentity = (identity: AiAttemptRequestIdentity) => {
      flight.lastIdentity = identity;
      for (const listener of flight.identityListeners) {
        listener(identity);
      }
    };

    flight.promise = Promise.resolve()
      .then(() =>
        options.run({
          signal: controller.signal,
          onRequestIdentity: emitIdentity,
          hasManualWaiter: () => flight.waiterCount > 0,
        }),
      )
      .then((result) => ({
        ...result,
        aborted: controller.signal.aborted,
      }))
      .finally(() => {
        flight.settled = true;
        if (activeFlights.get(articleId) === flight) {
          activeFlights.delete(articleId);
        }
      });

    // Ensure detached/aborted flights never trigger unhandled rejections.
    void flight.promise.catch(() => undefined);

    activeFlights.set(articleId, flight);
    return await attachToFlight(flight, options);
  }
}
