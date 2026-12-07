export const SW_UPDATE_CHECK_INTERVAL_MS = 60_000;

export interface RegisterAuthenticatedSwOptions {
  enabled?: boolean;
  sessionId: string | null | undefined;
  pathname: string;
  setupComplete?: boolean | null;
  idleTimeoutMs?: number;
  fallbackDelayMs?: number;
  updateIntervalMs?: number;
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

  let disposed = false;
  let loadHandler: (() => void) | null = null;
  let idleHandle: number | null = null;
  let delayTimer: ReturnType<typeof setTimeout> | null = null;
  let activeRegistration: ServiceWorkerRegistration | null = null;
  let trackedInstalling: ServiceWorker | null = null;
  let lastUpdateCheckAt = 0;

  const notifyWaitingWorker = (worker: ServiceWorker | null | undefined) => {
    if (disposed || !worker) return;
    const assetPaths = collectCurrentDocumentImmutablePaths();
    if (assetPaths.length === 0) return;
    try {
      worker.postMessage({
        type: 'FEED_ME_MAYBE_ACTIVATE_IF_CLIENTS_MATCH',
        assetPaths,
      });
    } catch {
      // Ignore transient worker state transitions.
    }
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
        window.addEventListener('focus', handleWindowFocus);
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
    disposed = true;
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
    activeRegistration?.removeEventListener?.('updatefound', handleUpdateFound);
    navigator.serviceWorker.removeEventListener?.('message', handleSwMessage);
    window.removeEventListener('focus', handleWindowFocus);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    activeRegistration = null;
  };
}
