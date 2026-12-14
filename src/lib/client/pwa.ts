const SW_UPDATE_CHECK_INTERVAL_MS = 60_000;
const SW_WAITING_CONFIRM_MS = 500;

export type WaitingClearedReason =
  'controllerchange' | 'offline' | 'statechange' | 'dispose';

export interface RegisterAuthenticatedSwOptions {
  enabled?: boolean;
  sessionId: string | null | undefined;
  pathname: string;
  setupComplete?: boolean | null;
  idleTimeoutMs?: number;
  fallbackDelayMs?: number;
  updateIntervalMs?: number;
  waitingConfirmMs?: number;
  onWaitingUpdate?: (
    applyUpdate: () => boolean,
    waitingWorker: ServiceWorker,
  ) => void;
  onWaitingCleared?: (reason?: WaitingClearedReason) => void;
}

export function isServiceWorkerRegistrationAllowed(
  sessionId: string | null | undefined,
  pathname: string,
  setupComplete: boolean | null | undefined = true,
): boolean {
  return (
    Boolean(sessionId) &&
    sessionId !== 'offline' &&
    setupComplete !== false &&
    pathname !== '/login' &&
    !pathname.startsWith('/login/') &&
    pathname !== '/onboarding' &&
    !pathname.startsWith('/onboarding/')
  );
}

export function collectCurrentDocumentImmutablePaths(
  doc: Pick<Document, 'querySelectorAll'> | undefined = typeof document !==
  'undefined'
    ? document
    : undefined,
  origin: string | undefined = typeof window !== 'undefined'
    ? window.location?.origin
    : undefined,
  moduleUrl: string | undefined = import.meta.url,
): string[] {
  const paths = new Set<string>();
  const baseOrigin = origin || 'http://localhost';

  const recordCandidate = (rawUrl: string | null | undefined) => {
    if (!rawUrl) return;
    try {
      const parsed = new URL(rawUrl, baseOrigin);
      if (origin && parsed.origin !== origin) return;
      if (parsed.pathname.startsWith('/_app/immutable/')) {
        paths.add(parsed.pathname);
      }
    } catch {
      // Ignore malformed asset URLs.
    }
  };

  recordCandidate(moduleUrl);

  if (doc && typeof doc.querySelectorAll === 'function') {
    const elements = doc.querySelectorAll('link[href], script[src]');
    for (const element of elements) {
      recordCandidate(
        element.getAttribute('href') ?? element.getAttribute('src'),
      );
    }
  }

  return [...paths].sort();
}

/**
 * Registers `/service-worker.js` only for an authenticated app shell after the
 * window has finished loading and initial paint/idle work settles. Cancels
 * pending registration cleanly if the user navigates to `/login` or signs out
 * before the idle callback fires, checks for worker build upgrades when
 * returning to a visible online tab, and promotes a waiting worker once all
 * open window clients are already running the new build.
 */
export function registerAuthenticatedServiceWorker(
  options: RegisterAuthenticatedSwOptions,
): () => void {
  if (
    typeof window === 'undefined' ||
    options.enabled === false ||
    !('serviceWorker' in navigator) ||
    !isServiceWorkerRegistrationAllowed(
      options.sessionId,
      options.pathname,
      options.setupComplete,
    )
  ) {
    return () => undefined;
  }

  const idleTimeoutMs = options.idleTimeoutMs ?? 1_000;
  const fallbackDelayMs = options.fallbackDelayMs ?? 150;
  const updateIntervalMs =
    options.updateIntervalMs ?? SW_UPDATE_CHECK_INTERVAL_MS;
  const waitingConfirmMs = options.waitingConfirmMs ?? SW_WAITING_CONFIRM_MS;

  let disposed = false;
  let loadHandler: (() => void) | null = null;
  let idleHandle: number | null = null;
  let delayTimer: ReturnType<typeof setTimeout> | null = null;
  let waitingConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  let activeRegistration: ServiceWorkerRegistration | null = null;
  let trackedInstalling: ServiceWorker | null = null;
  let trackedWaiting: ServiceWorker | null = null;
  let notifiedWaitingWorker: ServiceWorker | null = null;
  let reloadOnControllerChange = false;
  let reloading = false;
  let lastUpdateCheckAt = 0;

  const clearWaitingConfirmTimer = () => {
    if (waitingConfirmTimer !== null) {
      clearTimeout(waitingConfirmTimer);
      waitingConfirmTimer = null;
    }
  };

  const handleWaitingStateChange = () => {
    if (disposed || !trackedWaiting) return;
    if (
      trackedWaiting.state === 'activating' ||
      trackedWaiting.state === 'activated' ||
      trackedWaiting.state === 'redundant'
    ) {
      clearWaitingConfirmTimer();
      notifiedWaitingWorker = null;
      trackedWaiting.removeEventListener?.(
        'statechange',
        handleWaitingStateChange,
      );
      trackedWaiting = null;
      options.onWaitingCleared?.('statechange');
    }
  };

  const untrackWaitingWorker = () => {
    trackedWaiting?.removeEventListener?.(
      'statechange',
      handleWaitingStateChange,
    );
    trackedWaiting = null;
  };

  const applyUpdate = (): boolean => {
    if (disposed || navigator.onLine === false) return false;
    const waiting = activeRegistration?.waiting;
    if (!waiting) return false;
    reloadOnControllerChange = true;
    try {
      waiting.postMessage({ type: 'FEED_ME_MAYBE_SKIP_WAITING' });
      return true;
    } catch {
      reloadOnControllerChange = false;
      return false;
    }
  };

  const scheduleWaitingConfirmation = (
    worker: ServiceWorker | null | undefined,
  ) => {
    if (
      disposed ||
      !worker ||
      !options.onWaitingUpdate ||
      !navigator.serviceWorker.controller ||
      navigator.onLine === false
    ) {
      return;
    }
    if (trackedWaiting !== worker) {
      clearWaitingConfirmTimer();
      untrackWaitingWorker();
      trackedWaiting = worker;
      trackedWaiting.addEventListener?.(
        'statechange',
        handleWaitingStateChange,
      );
    }
    if (notifiedWaitingWorker === worker || waitingConfirmTimer !== null) {
      return;
    }
    waitingConfirmTimer = setTimeout(() => {
      waitingConfirmTimer = null;
      if (
        disposed ||
        !navigator.serviceWorker.controller ||
        navigator.onLine === false
      ) {
        return;
      }
      const currentWaiting = activeRegistration?.waiting;
      if (!currentWaiting || currentWaiting !== worker) {
        return;
      }
      if (
        currentWaiting.state === 'activating' ||
        currentWaiting.state === 'activated' ||
        currentWaiting.state === 'redundant'
      ) {
        return;
      }
      if (notifiedWaitingWorker === currentWaiting) {
        return;
      }
      notifiedWaitingWorker = currentWaiting;
      options.onWaitingUpdate?.(applyUpdate, currentWaiting);
    }, waitingConfirmMs);
  };

  const notifyWaitingWorker = (worker: ServiceWorker | null | undefined) => {
    if (disposed || !worker) return;
    const assetPaths = collectCurrentDocumentImmutablePaths();
    if (assetPaths.length > 0) {
      try {
        worker.postMessage({
          type: 'FEED_ME_MAYBE_ACTIVATE_IF_CLIENTS_MATCH',
          assetPaths,
        });
      } catch {
        // Ignore transient worker state transitions.
      }
    }
    scheduleWaitingConfirmation(worker);
  };

  const handleInstallingStateChange = () => {
    if (disposed || !trackedInstalling) return;
    if (trackedInstalling.state === 'installed') {
      notifyWaitingWorker(activeRegistration?.waiting ?? trackedInstalling);
    }
  };

  const handleUpdateFound = () => {
    if (disposed || !activeRegistration) return;
    trackedInstalling?.removeEventListener?.(
      'statechange',
      handleInstallingStateChange,
    );
    trackedInstalling = activeRegistration.installing ?? null;
    if (!trackedInstalling) return;
    if (trackedInstalling.state === 'installed') {
      notifyWaitingWorker(activeRegistration.waiting ?? trackedInstalling);
      return;
    }
    trackedInstalling.addEventListener?.(
      'statechange',
      handleInstallingStateChange,
    );
  };

  const handleSwMessage = (event: MessageEvent) => {
    if (disposed || !activeRegistration?.waiting) return;
    const data = event.data as { type?: string } | null;
    if (data?.type === 'FEED_ME_MAYBE_REPORT_BUILD_ASSETS') {
      notifyWaitingWorker(activeRegistration.waiting);
    }
  };

  const handleControllerChange = () => {
    if (disposed) return;
    clearWaitingConfirmTimer();
    notifiedWaitingWorker = null;
    untrackWaitingWorker();
    options.onWaitingCleared?.('controllerchange');
    if (reloadOnControllerChange && !reloading && navigator.onLine !== false) {
      reloading = true;
      reloadOnControllerChange = false;
      window.location.reload();
    }
  };

  const handleOffline = () => {
    if (disposed) return;
    clearWaitingConfirmTimer();
    reloadOnControllerChange = false;
    notifiedWaitingWorker = null;
    options.onWaitingCleared?.('offline');
  };

  const handleOnline = () => {
    if (disposed || !activeRegistration?.waiting) return;
    notifyWaitingWorker(activeRegistration.waiting);
  };

  const handleWindowFocus = () => {
    if (disposed || !activeRegistration?.waiting) return;
    notifyWaitingWorker(activeRegistration.waiting);
  };

  const handleVisibilityChange = () => {
    if (
      disposed ||
      !activeRegistration ||
      document.visibilityState !== 'visible'
    ) {
      return;
    }
    if (activeRegistration.waiting) {
      notifyWaitingWorker(activeRegistration.waiting);
    }
    if (navigator.onLine === false) {
      return;
    }
    const now = Date.now();
    if (now - lastUpdateCheckAt < updateIntervalMs) return;
    lastUpdateCheckAt = now;
    void activeRegistration.update().catch(() => undefined);
  };

  const performRegister = () => {
    idleHandle = null;
    delayTimer = null;
    if (disposed) return;

    lastUpdateCheckAt = Date.now();
    void navigator.serviceWorker
      .register('/service-worker.js', {
        scope: '/',
        type: 'classic',
        updateViaCache: 'none',
      })
      .then((registration) => {
        if (disposed) return;
        activeRegistration = registration;
        if (registration.waiting) {
          notifyWaitingWorker(registration.waiting);
        }
        if (registration.installing) {
          handleUpdateFound();
        }
        registration.addEventListener?.('updatefound', handleUpdateFound);
        navigator.serviceWorker.addEventListener?.('message', handleSwMessage);
        navigator.serviceWorker.addEventListener?.(
          'controllerchange',
          handleControllerChange,
        );
        window.addEventListener('focus', handleWindowFocus);
        window.addEventListener('offline', handleOffline);
        window.addEventListener('online', handleOnline);
        document.addEventListener('visibilitychange', handleVisibilityChange);
      })
      .catch((error) =>
        console.debug('Service worker registration unavailable', error),
      );
  };

  const scheduleAfterLoad = () => {
    loadHandler = null;
    if (disposed) return;

    if (typeof window.requestIdleCallback === 'function') {
      idleHandle = window.requestIdleCallback(performRegister, {
        timeout: idleTimeoutMs,
      });
    } else {
      delayTimer = setTimeout(performRegister, fallbackDelayMs);
    }
  };

  if (document.readyState === 'complete') {
    scheduleAfterLoad();
  } else {
    loadHandler = scheduleAfterLoad;
    window.addEventListener('load', loadHandler, { once: true });
  }

  return () => {
    if (disposed) return;
    disposed = true;
    clearWaitingConfirmTimer();
    reloadOnControllerChange = false;
    notifiedWaitingWorker = null;
    if (loadHandler) {
      window.removeEventListener('load', loadHandler);
      loadHandler = null;
    }
    if (
      idleHandle !== null &&
      typeof window.cancelIdleCallback === 'function'
    ) {
      window.cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
    if (delayTimer !== null) {
      clearTimeout(delayTimer);
      delayTimer = null;
    }
    trackedInstalling?.removeEventListener?.(
      'statechange',
      handleInstallingStateChange,
    );
    trackedInstalling = null;
    untrackWaitingWorker();
    activeRegistration?.removeEventListener?.('updatefound', handleUpdateFound);
    navigator.serviceWorker.removeEventListener?.('message', handleSwMessage);
    navigator.serviceWorker.removeEventListener?.(
      'controllerchange',
      handleControllerChange,
    );
    window.removeEventListener('focus', handleWindowFocus);
    window.removeEventListener('offline', handleOffline);
    window.removeEventListener('online', handleOnline);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    activeRegistration = null;
    options.onWaitingCleared?.('dispose');
  };
}
