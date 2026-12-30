(function () {
  const READING_CHECKPOINT = 'reading_checkpoint';
  const HIDE_ON_OPEN = 'hide_on_open';
  const DATA_ARTICLE_ID = 'data-article-id';
  const PREFERENCE_MODEL = 'preference_model';
  const FILTER_RULE = 'filter_rule';
  const MANUAL_HIDE = 'manual_hide';
  const DATA_DIGEST_SECTION = 'data-digest-section';
  const REJECTED = 'rejected';
  const ARIA_LABEL = 'aria-label';
  const THUMBS_DOWN = 'thumbs_down';
  const DATA_ACTION = 'data-action';
  const THUMBS_UP = 'thumbs_up';
  /**
   * @param {unknown} value
   * @returns {value is number}
   */
  function isFiniteNum(value) {
    return Number.isFinite(value);
  }

  /** @typedef {import('../src/lib/offline/types.ts').CachedArticle} CachedArticle */
  /** @typedef {import('../src/lib/offline/types.ts').CachedDigest} CachedDigest */
  /** @typedef {import('../src/lib/offline/types.ts').OfflineHideReason} OfflineHideReason */
  /** @typedef {import('../src/lib/offline/types.ts').OfflineMutation} OfflineMutation */
  /** @typedef {import('../src/lib/offline/types.ts').OfflineMutationType} OfflineMutationType */
  /** @typedef {import('../src/lib/offline/types.ts').OfflineReadingCheckpoint} OfflineReadingCheckpoint */
  /** @typedef {import('../src/lib/offline/types.ts').OfflineReplayResult} OfflineReplayResult */
  /** @typedef {import('../src/lib/offline/types.ts').OfflineSyncStatus} OfflineSyncStatus */
  /** @typedef {import('../src/lib/search-query.ts').SearchFilters} SearchFilters */
  /** @typedef {import('../src/lib/search-query.ts').SearchSort} SearchSort */
  /** @typedef {import('../src/lib/search-query.ts').ExplicitSearchStateFilter} ExplicitSearchStateFilter */
  /** @typedef {import('../src/lib/search-query.ts').FtsFieldTarget} FtsFieldTarget */
  /** @typedef {import('../src/lib/search-query.ts').FtsClauseItem} FtsClauseItem */
  /** @typedef {import('../src/lib/search-query.ts').FtsTokenEntry} FtsTokenEntry */
  /** @typedef {import('../src/lib/search-query.ts').ParsedSearchQuery} ParsedSearchQuery */
  /** @typedef {import('../src/lib/search-query.ts').SearchFeedMetadata} SearchFeedMetadata */
  /** @typedef {import('../src/lib/search-query.ts').CachedSearchableArticle} CachedSearchableArticle */
  /** @typedef {import('../src/lib/client/recovery.ts').RecoveryReasonFilter} RecoveryReasonFilter */
  /** @typedef {import('../src/lib/client/recovery.ts').RecoveryReasonCounts} RecoveryReasonCounts */
  /** @typedef {import('../src/lib/client/recovery.ts').RecoveryFeedOption} RecoveryFeedOption */
  /** @typedef {import('../src/lib/client/recovery.ts').RecoveryArticle} RecoveryArticle */
  /** @typedef {ServiceWorkerRegistration & { sync?: { register: (tag: string) => Promise<void> } }} SyncCapableRegistration */
  /** @typedef {[string, string | string[], IDBIndexParameters | undefined]} StoreIndexDefinition */
  /** @typedef {{ key: string, value?: string | number | boolean | null }} OfflineMetaEntry */
  /**
   * @typedef {{
   *   database: IDBDatabase,
   *   scope: string | null,
   *   articles: CachedArticle[],
   *   hideOnOpen: boolean,
   *   digests: CachedDigest[],
   *   outbox: OfflineMutation[],
   *   feeds: SearchFeedMetadata[],
   *   defaultSort: 'ranked' | 'newest' | 'oldest',
   *   defaultFeedFilter: 'all' | 'unread'
   * }} OfflineLibraryData
   */

  const databaseName = 'feed-me-maybe-offline';
  const cacheVersion = 'v1';
  const syncTag = 'feed-me-maybe-outbox-v1';
  const processingLeaseMs = 2 * 60 * 1000;
  const retryBaseMs = 1000;
  const retryMaxMs = 5 * 60 * 1000;
  const heading = document.getElementById('heading');
  const status = document.getElementById('status');
  const reconnect = document.getElementById('reconnect');
  /** @type {HTMLElement | null} */
  let imagePreviewEl = document.getElementById('image-preview');
  /** @type {HTMLElement | null} */
  let imagePreviewOpener = null;
  /** @type {Array<{ element: HTMLElement, hadInert: boolean }>} */
  let imagePreviewInertSiblings = [];
  /** @type {IDBDatabase | null} */
  let activeDatabase = null;
  /** @type {string | null} */
  let activeScope = null;
  let activeHideOnOpen = true;
  let syncedSinceOnline = 0;
  let retryExpiredSession = true;
  let sawBlockedReplay = false;
  /** @type {Promise<OfflineReplayResult>} */
  let directReplayQueue = Promise.resolve({
    state: 'idle',
    synced: 0,
    retried: 0,
    blocked: 0,
    conflicts: 0,
    remaining: 0,
    nextAttemptAt: null,
    lastError: null,
  });
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let retryTimer;

  /**
   * @template {keyof HTMLElementTagNameMap} K
   * @param {K} tag
   * @param {string} [className]
   * @param {string} [text]
   * @returns {HTMLElementTagNameMap[K]}
   */
  function createEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /**
   * @param {Element} el
   * @param {string} name
   * @param {string} value
   */
  function setAttr(el, name, value) {
    el.setAttribute(name, value);
  }

  /**
   * @param {Element} el
   * @param {string} name
   * @returns {string | null}
   */
  function getAttr(el, name) {
    return el.getAttribute(name);
  }

  /**
   * @param {HTMLButtonElement | null} button
   * @param {boolean} disabled
   */
  function setOfflineAriaDisabled(button, disabled) {
    if (!button) return;
    setAttr(button, 'aria-disabled', disabled ? 'true' : 'false');
  }

  /**
   * @param {Event} event
   * @returns {boolean}
   */
  function guardOfflineAriaDisabledClick(event) {
    const target = event.currentTarget;
    if (
      !(target instanceof HTMLElement) ||
      getAttr(target, 'aria-disabled') !== 'true'
    ) {
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation();
    }
    return true;
  }

  /**
   * @param {KeyboardEvent} event
   * @returns {boolean}
   */
  function guardOfflineAriaDisabledKeydown(event) {
    const target = event.currentTarget;
    if (
      !(target instanceof HTMLElement) ||
      getAttr(target, 'aria-disabled') !== 'true'
    ) {
      return false;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) {
      return false;
    }
    if (
      event.key !== 'Enter' &&
      event.key !== ' ' &&
      event.key !== 'Spacebar'
    ) {
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation();
    }
    return true;
  }

  /**
   * @param {Array<HTMLButtonElement | null>} hidingButtons
   * @param {HTMLButtonElement | null} fallbackTarget
   */
  function relocateOfflineTtsFocus(hidingButtons, fallbackTarget) {
    if (!fallbackTarget || fallbackTarget.hidden) return;
    const active = document.activeElement;
    if (!active) return;
    const activeWillHide = hidingButtons.some(
      (btn) => btn !== null && (active === btn || btn.contains(active)),
    );
    if (!activeWillHide) return;
    if (typeof fallbackTarget.focus === 'function') {
      fallbackTarget.focus({ preventScroll: true });
    }
  }

  const clearRetryTimer = () => {
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  /**
   * @param {string} value
   * @returns {boolean}
   */
  function hasControlChars(value) {
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
  }

  /**
   * @param {unknown} value
   * @returns {string}
   */
  function safeReturnTo(value) {
    if (
      typeof value !== 'string' ||
      !value.startsWith('/') ||
      value.startsWith('//') ||
      value.includes('\\') ||
      hasControlChars(value)
    ) {
      return '/';
    }

    try {
      const target = new URL(value, 'http://feed-me-maybe.local');
      if (
        target.origin !== 'http://feed-me-maybe.local' ||
        target.pathname.startsWith('//') ||
        target.pathname.includes('\\')
      ) {
        return '/';
      }
      if (
        target.pathname === '/login' ||
        target.pathname.startsWith('/login/') ||
        target.pathname === '/api' ||
        target.pathname.startsWith('/api/')
      ) {
        return '/';
      }
      return `${target.pathname}${target.search}${target.hash}`;
    } catch {
      return '/';
    }
  }

  /**
   * @param {unknown} [returnTo]
   * @returns {string}
   */
  function buildLoginHref(returnTo) {
    const sanitized = safeReturnTo(returnTo);
    const loginUrl = new URL('/login', 'http://feed-me-maybe.local');
    loginUrl.searchParams.set('returnTo', sanitized);
    return `${loginUrl.pathname}${loginUrl.search}`;
  }

  /**
   * @returns {string | null}
   */
  function getCsrfToken() {
    if (
      typeof document === 'undefined' ||
      typeof document.cookie !== 'string'
    ) {
      return null;
    }
    const prefix = 'feed-me-maybe-csrf=';
    const cookie = document.cookie
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(prefix));
    if (!cookie) return null;
    try {
      return decodeURIComponent(cookie.slice(prefix.length));
    } catch {
      return null;
    }
  }

  /**
   * @param {Element | null | undefined} activeElement
   * @returns {boolean}
   */
  function isActiveElementUnfocused(activeElement) {
    return (
      !activeElement ||
      activeElement === document.body ||
      activeElement === document.documentElement
    );
  }

  /**
   * @param {Node | null | undefined} container
   * @param {Node | null | undefined} target
   * @returns {boolean}
   */
  function isNodeWithin(container, target) {
    let current = target || null;
    while (current) {
      if (current === container) return true;
      current = current.parentNode;
    }
    return false;
  }

  /**
   * @param {Element | null | undefined} target
   * @returns {boolean}
   */
  function focusElement(target) {
    if (!(target instanceof HTMLElement)) return false;
    if (target.isConnected === false || target.hidden) return false;
    if ('disabled' in target && Boolean(target.disabled)) return false;
    target.focus({ preventScroll: true });
    return document.activeElement === target;
  }

  /**
   * @param {ParentNode | null | undefined} root
   * @param {string} selector
   * @param {string} attribute
   * @param {string | null | undefined} expected
   * @returns {HTMLElement | null}
   */
  function findByAttribute(root, selector, attribute, expected) {
    if (!root || !expected) return null;
    for (const candidate of root.querySelectorAll(selector)) {
      if (
        candidate instanceof HTMLElement &&
        getAttr(candidate, attribute) === expected
      ) {
        return candidate;
      }
    }
    return null;
  }

  /**
   * @param {Node | null | undefined} target
   * @param {Node | null | undefined} stopAt
   * @returns {string | null}
   */
  function findActionName(target, stopAt) {
    let current = target || null;
    while (current && current !== stopAt) {
      if (current instanceof HTMLElement) {
        const action = getAttr(current, DATA_ACTION);
        if (action) return action;
      }
      current = current.parentNode;
    }
    return null;
  }

  /**
   * @param {HTMLElement | null} container
   */
  function createFocusGuard(container) {
    const active = document.activeElement;
    const hadFocus = Boolean(container && isNodeWithin(container, active));
    return {
      hadFocus,
      shouldRestore() {
        if (!hadFocus) return false;
        const current = document.activeElement;
        return (
          isActiveElementUnfocused(current) ||
          Boolean(container && isNodeWithin(container, current))
        );
      },
      /**
       * @param {Array<Element | null | undefined>} candidates
       */
      restore(candidates) {
        if (!this.shouldRestore()) return;
        for (const candidate of candidates) {
          if (focusElement(candidate)) return;
        }
      },
    };
  }

  const updateConnection = () => {
    if (!reconnect) return;
    const shouldHide = navigator.onLine === false;
    const reconnectHadFocus = isNodeWithin(reconnect, document.activeElement);
    reconnect.hidden = shouldHide;
    if (shouldHide && reconnectHadFocus) {
      focusElement(heading);
    }
  };

  /**
   * @returns {Promise<SyncCapableRegistration | null>}
   */
  async function getWorkerRegistration() {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker) {
      return null;
    }
    if (typeof navigator.serviceWorker.getRegistration === 'function') {
      const registration = await navigator.serviceWorker.getRegistration();
      if (registration) {
        return /** @type {SyncCapableRegistration} */ (registration);
      }
      if (!navigator.serviceWorker.controller) return null;
    }
    return 'ready' in navigator.serviceWorker
      ? /** @type {Promise<SyncCapableRegistration>} */ (
          navigator.serviceWorker.ready
        )
      : null;
  }

  const openDatabaseBlockedTimeoutMs = 5_000;

  /**
   * @param {unknown} error
   * @returns {boolean}
   */
  function isInvalidStateError(error) {
    return (
      typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      /** @type {{ name?: unknown }} */ (error).name === 'InvalidStateError'
    );
  }

  /**
   * @param {IDBDatabase | null | undefined} database
   */
  function clearActiveDatabase(database) {
    if (!database || activeDatabase === database) {
      activeDatabase = null;
    }
    if (database && typeof database.close === 'function') {
      try {
        database.close();
      } catch {
        // Ignore close errors on broken database handles.
      }
    }
  }

  /**
   * @template T
   * @param {IDBDatabase} database
   * @param {string | string[]} storeNames
   * @param {IDBTransactionMode} mode
   * @param {(tx: IDBTransaction) => (() => T) | void} setup
   * @param {{ onError?: (error: unknown) => T }} [options]
   * @returns {Promise<T>}
   */
  function runDatabaseTransaction(database, storeNames, mode, setup, options) {
    return new Promise((resolve, reject) => {
      let settled = false;
      /**
       * @param {T} value
       */
      const settleResolve = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      /**
       * @param {unknown} error
       */
      const settleFailure = (error) => {
        if (settled) return;
        settled = true;
        if (isInvalidStateError(error)) {
          clearActiveDatabase(database);
        }
        if (options && typeof options.onError === 'function') {
          resolve(options.onError(error));
          return;
        }
        reject(error);
      };

      /** @type {IDBTransaction} */
      let tx;
      /** @type {(() => T) | void} */
      let readResult;
      try {
        tx = database.transaction(storeNames, mode);
        readResult = setup(tx);
      } catch (error) {
        settleFailure(error);
        return;
      }

      tx.oncomplete = () => {
        try {
          const value =
            typeof readResult === 'function'
              ? readResult()
              : /** @type {T} */ (undefined);
          settleResolve(value);
        } catch (error) {
          settleFailure(error);
        }
      };
      tx.onerror = () => {
        settleFailure(tx.error || new Error('IndexedDB transaction failed'));
      };
      tx.onabort = () => {
        settleFailure(tx.error || new Error('IndexedDB transaction aborted'));
      };
    });
  }

  /** @type {Map<string, Promise<void>>} */
  const outboxLockQueues = new Map();

  /**
   * @template T
   * @param {string | null} scope
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function withOutboxLock(scope, fn) {
    if (!scope) {
      return Promise.resolve().then(fn);
    }
    const runSerialized = () => {
      const previous = outboxLockQueues.get(scope) || Promise.resolve();
      const result = previous.then(fn, fn);
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      outboxLockQueues.set(scope, tail);
      void tail.finally(() => {
        if (outboxLockQueues.get(scope) === tail) {
          outboxLockQueues.delete(scope);
        }
      });
      return result;
    };
    if (typeof navigator !== 'undefined' && navigator.locks) {
      return navigator.locks.request(
        `feed-me-maybe-outbox:${scope}`,
        runSerialized,
      );
    }
    return runSerialized();
  }

  /**
   * @param {string} scope
   * @returns {Promise<boolean>}
   */
  async function requestOfflineSync(scope) {
    let registeredSync = false;
    try {
      const registration = await getWorkerRegistration();
      if (
        registration?.sync &&
        typeof registration.sync.register === 'function'
      ) {
        await registration.sync.register(syncTag);
        registeredSync = true;
      }
      if (navigator.onLine === false) {
        return registeredSync;
      }
      const worker =
        registration?.active || navigator.serviceWorker?.controller || null;
      if (worker) {
        worker.postMessage({
          type: 'FEED_ME_MAYBE_REPLAY_OUTBOX',
          scope,
        });
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  /**
   * @param {OfflineMetaEntry | undefined} entry
   * @param {string | null | undefined} expectedScope
   * @returns {boolean}
   */
  function isMetaScopeMatching(entry, expectedScope) {
    if (!expectedScope) return false;
    const raw = entry && entry.value;
    const current = typeof raw === 'string' ? raw.trim() : '';
    return current === expectedScope;
  }

  /**
   * @param {IDBDatabase | null} database
   * @param {string | null} scope
   * @param {boolean} [retryUnauthorized]
   * @returns {Promise<number>}
   */
  function prepareOutboxForOnlineReplay(
    database,
    scope,
    retryUnauthorized = false,
  ) {
    return withOutboxLock(scope, () => {
      if (
        !database ||
        !scope ||
        !database.objectStoreNames.contains('outbox')
      ) {
        return Promise.resolve(0);
      }
      const hasMeta = database.objectStoreNames.contains('meta');
      return runDatabaseTransaction(
        database,
        hasMeta ? ['meta', 'outbox'] : 'outbox',
        'readwrite',
        (tx) => {
          const store = tx.objectStore('outbox');
          let pendingCount = 0;
          /**
           * @param {IDBRequest<OfflineMutation[]>} req
           */
          const processItems = (req) => {
            const now = Date.now();
            for (const item of req.result || []) {
              if (item.scope !== scope) continue;
              if (
                retryUnauthorized &&
                item.state === 'blocked' &&
                (item.blockedStatus === 401 || item.blockedStatus === 403)
              ) {
                pendingCount += 1;
                store.put({
                  ...item,
                  attempts: 0,
                  state: 'pending',
                  processingAt: undefined,
                  nextAttemptAt: now,
                  lastError: undefined,
                  blockedStatus: undefined,
                });
              } else if (
                item.state === 'processing' &&
                (item.processingAt || 0) + processingLeaseMs <= now
              ) {
                pendingCount += 1;
                store.put({
                  ...item,
                  state: 'pending',
                  processingAt: undefined,
                  nextAttemptAt: now,
                });
              } else if (item.state === 'pending') {
                pendingCount += 1;
                if (item.nextAttemptAt > now) {
                  store.put({ ...item, nextAttemptAt: now });
                }
              }
            }
          };
          if (hasMeta) {
            const scopeReq =
              /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
                tx.objectStore('meta').get('active-scope')
              );
            scopeReq.onsuccess = () => {
              if (!isMetaScopeMatching(scopeReq.result, scope)) {
                if (activeScope === scope) activeScope = null;
                return;
              }
              const req = /** @type {IDBRequest<OfflineMutation[]>} */ (
                store.getAll()
              );
              req.onsuccess = () => processItems(req);
            };
          } else {
            const req = /** @type {IDBRequest<OfflineMutation[]>} */ (
              store.getAll()
            );
            req.onsuccess = () => processItems(req);
          }
          return () => pendingCount;
        },
        { onError: () => 0 },
      );
    });
  }

  /**
   * @param {OfflineMutation} a
   * @param {OfflineMutation} b
   * @returns {number}
   */
  function compareMutations(a, b) {
    return (
      (a.sequence || 0) - (b.sequence || 0) ||
      (a.queuedAt || 0) - (b.queuedAt || 0) ||
      String(a.id || '').localeCompare(String(b.id || ''))
    );
  }

  /**
   * @param {number} attempt
   * @returns {number}
   */
  function retryDelayForAttempt(attempt) {
    const exponent = Math.max(0, Math.min(9, attempt - 1));
    return Math.min(retryBaseMs * 2 ** exponent, retryMaxMs);
  }

  /**
   * @param {OfflineMutation} mutation
   * @param {string | null} [stateHistoryAnchor]
   * @returns {Promise<Response>}
   */
  async function postInteractionWithCsrf(mutation, stateHistoryAnchor = null) {
    const trimmedAnchor =
      typeof stateHistoryAnchor === 'string' && stateHistoryAnchor.trim()
        ? stateHistoryAnchor.trim()
        : null;
    const body = JSON.stringify({
      articleId: mutation.articleId,
      type: mutation.type,
      queuedAt: mutation.queuedAt,
      ...(mutation.type === READING_CHECKPOINT && mutation.checkpoint
        ? {
            ratio: mutation.checkpoint.ratio,
            headingId: mutation.checkpoint.headingId,
            headingText: mutation.checkpoint.headingText,
            updatedAt: mutation.checkpoint.updatedAt,
          }
        : {}),
      ...(Array.isArray(mutation.visibleArticleIds) &&
      mutation.visibleArticleIds.length
        ? { visibleArticleIds: mutation.visibleArticleIds }
        : {}),
      ...(Array.isArray(mutation.feedbackArticleIds)
        ? { feedbackArticleIds: mutation.feedbackArticleIds }
        : {}),
      ...(String(mutation.type) === 'open' &&
      'hideOnOpen' in mutation &&
      typeof mutation.hideOnOpen === 'boolean'
        ? { hideOnOpen: mutation.hideOnOpen }
        : {}),
    });
    const sendAttempt = (/** @type {string | null} */ csrfToken) =>
      fetch('/api/interactions', {
        method: 'POST',
        credentials: 'include',
        ...(typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
          ? { signal: AbortSignal.timeout(15_000) }
          : {}),
        headers: {
          'Content-Type': 'application/json',
          'X-Offline-Mutation-Id': mutation.id,
          'X-Offline-Idempotency-Key': mutation.idempotencyKey,
          'X-Offline-Protocol': cacheVersion,
          'X-Offline-Queued-At': String(mutation.queuedAt),
          ...(trimmedAnchor ? { 'X-Offline-State-Anchor': trimmedAnchor } : {}),
          ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
        },
        body,
      });

    const initialToken = getCsrfToken();
    const response = await sendAttempt(initialToken);
    if (response.status !== 403) {
      return response;
    }
    let refreshedToken = getCsrfToken();
    if (!refreshedToken) {
      await fetch('/login', {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        ...(typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
          ? { signal: AbortSignal.timeout(15_000) }
          : {}),
      }).catch(() => null);
      refreshedToken = getCsrfToken();
    }
    if (!refreshedToken || refreshedToken === initialToken) {
      return response;
    }
    return sendAttempt(refreshedToken);
  }

  /**
   * @param {unknown} value
   * @returns {string | null}
   */
  function normalizeMetaString(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /**
   * @param {unknown} value
   * @returns {number | null}
   */
  function normalizeMetaRevision(value) {
    return typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 0
      ? value
      : null;
  }

  /**
   * @param {IDBDatabase} database
   * @param {string} scope
   * @param {Record<string, unknown>} payload
   * @returns {Promise<boolean>}
   */
  function recordDirectMutationWatermark(database, scope, payload) {
    if (!database.objectStoreNames.contains('meta')) {
      return Promise.resolve(false);
    }
    const prevWatermark =
      typeof payload.previousServerStateAt === 'number' &&
      isFiniteNum(payload.previousServerStateAt) &&
      payload.previousServerStateAt >= 0
        ? Math.floor(payload.previousServerStateAt)
        : null;
    const nextWatermark =
      typeof payload.serverStateAt === 'number' &&
      isFiniteNum(payload.serverStateAt) &&
      payload.serverStateAt >= 0
        ? Math.floor(payload.serverStateAt)
        : null;
    const prevRevision = normalizeMetaRevision(payload.previousServerRevision);
    const nextRevision = normalizeMetaRevision(payload.serverRevision);
    const observedPreRevision = prevRevision ?? nextRevision;
    const incomingLineage = normalizeMetaString(payload.stateLineageId);
    const hasPrevAnchorField = 'previousStateHistoryAnchor' in payload;
    const hasNextAnchorField = 'stateHistoryAnchor' in payload;
    const prevAnchor = normalizeMetaString(payload.previousStateHistoryAnchor);
    const nextAnchor = normalizeMetaString(payload.stateHistoryAnchor);
    const anchorPresent =
      typeof payload.stateAnchorPresent === 'boolean'
        ? payload.stateAnchorPresent
        : null;
    if (
      prevWatermark === null &&
      nextWatermark === null &&
      observedPreRevision === null &&
      incomingLineage === null &&
      anchorPresent === null &&
      !hasPrevAnchorField &&
      !hasNextAnchorField
    ) {
      return Promise.resolve(false);
    }

    return runDatabaseTransaction(
      database,
      'meta',
      'readwrite',
      (tx) => {
        let rollbackDetected = false;
        const metaStore = tx.objectStore('meta');
        const scopeReq =
          /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
            metaStore.get('active-scope')
          );
        scopeReq.onsuccess = () => {
          if (!isMetaScopeMatching(scopeReq.result, scope)) {
            if (activeScope === scope) activeScope = null;
            return;
          }
          const watermarkKey = `server-state-at:${scope}`;
          const lineageKey = `server-state-lineage:${scope}`;
          const revisionKey = `server-state-revision:${scope}`;
          const anchorKey = `server-state-anchor:${scope}`;
          const save404Key = `save-404-rollback:${scope}`;
          const restoredAtKey = `rollback-restored-at:${scope}`;
          const allMetaReq = /** @type {IDBRequest<OfflineMetaEntry[]>} */ (
            metaStore.getAll()
          );
          allMetaReq.onsuccess = () => {
            /** @type {Map<string, OfflineMetaEntry['value']>} */
            const byKey = new Map();
            for (const entry of allMetaReq.result || []) {
              byKey.set(entry.key, entry.value);
            }
            const rawStoredWm = byKey.get(watermarkKey);
            const storedWatermark =
              typeof rawStoredWm === 'number' && isFiniteNum(rawStoredWm)
                ? rawStoredWm
                : null;
            const storedLineage = normalizeMetaString(byKey.get(lineageKey));
            const storedRevision = normalizeMetaRevision(
              byKey.get(revisionKey),
            );
            const storedAnchor = normalizeMetaString(byKey.get(anchorKey));

            const observedPreWrite = prevWatermark ?? nextWatermark;
            const watermarkRegressed =
              observedPreWrite !== null &&
              storedWatermark !== null &&
              observedPreWrite < storedWatermark;
            const lineageChanged =
              storedLineage !== null &&
              incomingLineage !== null &&
              storedLineage !== incomingLineage &&
              (storedWatermark !== null ||
                storedRevision !== null ||
                storedAnchor !== null);
            const sameLineageRevisionRegressed =
              observedPreRevision !== null &&
              storedRevision !== null &&
              observedPreRevision < storedRevision &&
              (!storedLineage ||
                !incomingLineage ||
                storedLineage === incomingLineage);
            const missingHistoryAnchor =
              anchorPresent === false ||
              (storedAnchor !== null &&
                ((hasPrevAnchorField && prevAnchor === null) ||
                  (!hasPrevAnchorField &&
                    hasNextAnchorField &&
                    nextAnchor === null)));

            rollbackDetected =
              watermarkRegressed ||
              lineageChanged ||
              sameLineageRevisionRegressed ||
              missingHistoryAnchor;
            if (rollbackDetected) {
              metaStore.put({ key: save404Key, value: 1 });
              if (watermarkRegressed && observedPreWrite !== null) {
                const existingRestored = byKey.get(restoredAtKey);
                const nextRestored =
                  typeof existingRestored === 'number' &&
                  isFiniteNum(existingRestored) &&
                  existingRestored >= 0
                    ? Math.min(existingRestored, observedPreWrite)
                    : observedPreWrite;
                metaStore.put({ key: restoredAtKey, value: nextRestored });
              }
            }
            if (
              nextWatermark !== null &&
              (rollbackDetected ||
                storedWatermark === null ||
                nextWatermark > storedWatermark)
            ) {
              metaStore.put({ key: watermarkKey, value: nextWatermark });
            }
            if (incomingLineage !== null) {
              metaStore.put({ key: lineageKey, value: incomingLineage });
            }
            if (
              nextRevision !== null &&
              (rollbackDetected ||
                storedRevision === null ||
                nextRevision > storedRevision)
            ) {
              metaStore.put({ key: revisionKey, value: nextRevision });
            }
            const canAdvanceAnchor =
              rollbackDetected ||
              storedAnchor === null ||
              anchorPresent === true ||
              prevAnchor === storedAnchor ||
              nextAnchor === storedAnchor;
            if (canAdvanceAnchor) {
              if (nextAnchor !== null) {
                metaStore.put({ key: anchorKey, value: nextAnchor });
              } else if (
                rollbackDetected &&
                hasNextAnchorField &&
                storedAnchor !== null
              ) {
                metaStore.put({ key: anchorKey, value: '' });
              }
            }
          };
        };
        return () => rollbackDetected;
      },
      { onError: () => false },
    );
  }

  /**
   * @param {IDBDatabase} database
   * @param {string} scope
   * @returns {Promise<boolean>}
   */
  async function reconcileRollbackSavesDirectly(database, scope) {
    if (
      !database.objectStoreNames.contains('meta') ||
      !database.objectStoreNames.contains('articles') ||
      !database.objectStoreNames.contains('outbox')
    ) {
      return false;
    }
    /** @type {string | null} */
    const storedAnchor = await runDatabaseTransaction(
      database,
      'meta',
      'readonly',
      (tx) => {
        const req = /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
          tx.objectStore('meta').get(`server-state-anchor:${scope}`)
        );
        return () => normalizeMetaString(req.result && req.result.value);
      },
      { onError: () => null },
    );

    /** @type {Response} */
    let response;
    try {
      response = await fetch('/api/offline/articles', {
        credentials: 'include',
        cache: 'no-store',
        ...(storedAnchor
          ? { headers: { 'X-Offline-State-Anchor': storedAnchor } }
          : {}),
        ...(typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
          ? { signal: AbortSignal.timeout(15_000) }
          : {}),
      });
    } catch {
      return false;
    }
    if (!response.ok) return false;
    /** @type {unknown} */
    let rawPayload;
    try {
      rawPayload = await response.json();
    } catch {
      return false;
    }
    if (
      !rawPayload ||
      typeof rawPayload !== 'object' ||
      Array.isArray(rawPayload)
    ) {
      return false;
    }
    const snapshot = /** @type {Record<string, unknown>} */ (rawPayload);
    if (
      snapshot.offlineFallback === true ||
      snapshot.sessionId === 'offline' ||
      !Array.isArray(snapshot.savedArticles)
    ) {
      return false;
    }

    /** @type {Set<string>} */
    const serverSavedIds = new Set();
    for (const item of snapshot.savedArticles) {
      if (item && typeof item === 'object' && 'id' in item) {
        const id = /** @type {{ id?: unknown }} */ (item).id;
        if (typeof id === 'string' && id) serverSavedIds.add(id);
      }
    }
    if (Array.isArray(snapshot.savedArticleIds)) {
      for (const id of snapshot.savedArticleIds) {
        if (typeof id === 'string' && id) serverSavedIds.add(id);
      }
    }
    const incomingWatermark =
      typeof snapshot.serverStateAt === 'number' &&
      isFiniteNum(snapshot.serverStateAt) &&
      snapshot.serverStateAt >= 0
        ? Math.floor(snapshot.serverStateAt)
        : null;
    const incomingRevision = normalizeMetaRevision(snapshot.serverRevision);
    const incomingLineage = normalizeMetaString(snapshot.stateLineageId);
    const hasIncomingAnchorField = 'stateHistoryAnchor' in snapshot;
    const incomingAnchor = normalizeMetaString(snapshot.stateHistoryAnchor);

    return runDatabaseTransaction(
      database,
      ['meta', 'articles', 'outbox'],
      'readwrite',
      (tx) => {
        let queuedAny = false;
        const metaStore = tx.objectStore('meta');
        const articleStore = tx.objectStore('articles');
        const outboxStore = tx.objectStore('outbox');
        const scopeReq =
          /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
            metaStore.get('active-scope')
          );
        scopeReq.onsuccess = () => {
          if (!isMetaScopeMatching(scopeReq.result, scope)) {
            if (activeScope === scope) activeScope = null;
            return;
          }
          const metaReq = /** @type {IDBRequest<OfflineMetaEntry[]>} */ (
            metaStore.getAll()
          );
          const artReq = /** @type {IDBRequest<CachedArticle[]>} */ (
            articleStore.getAll()
          );
          const outboxReq = /** @type {IDBRequest<OfflineMutation[]>} */ (
            outboxStore.getAll()
          );
          outboxReq.onsuccess = () => {
            /** @type {Map<string, OfflineMetaEntry['value']>} */
            const byKey = new Map();
            for (const entry of metaReq.result || []) {
              byKey.set(entry.key, entry.value);
            }
            const rawPrevWm = byKey.get(`server-state-at:${scope}`);
            const prevWatermark =
              typeof rawPrevWm === 'number' && isFiniteNum(rawPrevWm)
                ? rawPrevWm
                : null;
            const rawLatched = byKey.get(`rollback-restored-at:${scope}`);
            const latchedRestoredAt =
              typeof rawLatched === 'number' &&
              isFiniteNum(rawLatched) &&
              rawLatched >= 0
                ? Math.floor(rawLatched)
                : null;
            const regressed =
              incomingWatermark !== null &&
              prevWatermark !== null &&
              incomingWatermark < prevWatermark;
            const candidateIncomingRestored =
              regressed && incomingWatermark !== null
                ? incomingWatermark
                : null;
            const restoredWatermark =
              latchedRestoredAt !== null
                ? candidateIncomingRestored !== null
                  ? Math.min(latchedRestoredAt, candidateIncomingRestored)
                  : latchedRestoredAt
                : candidateIncomingRestored;

            const scopedOutbox = (outboxReq.result || [])
              .filter((item) => item.scope === scope)
              .sort(compareMutations);
            /** @type {Set<string>} */
            const pendingSaveIds = new Set();
            /** @type {Set<string>} */
            const failedSaveIds = new Set();
            /** @type {Map<string, OfflineMutation[]>} */
            const activeByArticleId = new Map();
            for (const item of scopedOutbox) {
              if (item.type === 'save') {
                if (item.state === 'pending' || item.state === 'processing') {
                  pendingSaveIds.add(item.articleId);
                } else if (
                  item.state === 'blocked' &&
                  item.blockedStatus === 401
                ) {
                  pendingSaveIds.add(item.articleId);
                } else {
                  failedSaveIds.add(item.articleId);
                }
              }
              if (
                item.state === 'pending' ||
                item.state === 'processing' ||
                (item.state === 'blocked' && item.blockedStatus === 401)
              ) {
                const list = activeByArticleId.get(item.articleId) || [];
                list.push(item);
                activeByArticleId.set(item.articleId, list);
              }
            }

            const scopedArticles = (artReq.result || []).filter(
              (item) => item.scope === scope,
            );
            /** @type {CachedArticle[]} */
            const candidates = [];
            for (const article of scopedArticles) {
              const clone = { ...article };
              for (const mut of activeByArticleId.get(article.id) || []) {
                applyActionToRecord(
                  clone,
                  mut.type,
                  mut.type === 'open'
                    ? {
                        hideOnOpen:
                          typeof mut.hideOnOpen === 'boolean'
                            ? mut.hideOnOpen
                            : activeHideOnOpen,
                      }
                    : mut.type === READING_CHECKPOINT
                      ? {
                          checkpoint: mut.checkpoint,
                          timestamp: mut.queuedAt,
                        }
                      : undefined,
                );
              }
              if (clone.saved !== true) continue;
              if (serverSavedIds.has(article.id)) continue;
              if (
                pendingSaveIds.has(article.id) ||
                failedSaveIds.has(article.id)
              ) {
                if (!article.local_only) {
                  articleStore.put({ ...article, local_only: true });
                }
                continue;
              }
              const isPostBackup =
                restoredWatermark === null
                  ? true
                  : typeof article.saved_at === 'number' &&
                      isFiniteNum(article.saved_at)
                    ? article.saved_at > restoredWatermark
                    : typeof article.syncedServerStateAt === 'number' &&
                        isFiniteNum(article.syncedServerStateAt)
                      ? article.syncedServerStateAt > restoredWatermark
                      : prevWatermark !== null
                        ? prevWatermark > restoredWatermark
                        : true;
              if (isPostBackup) {
                candidates.push(article);
              }
            }

            candidates.sort(
              (a, b) =>
                (b.saved_at || b.published_at || b.fetched_at || 0) -
                  (a.saved_at || a.published_at || a.fetched_at || 0) ||
                String(b.id).localeCompare(String(a.id)),
            );
            const budget = Math.max(0, 100 - pendingSaveIds.size);
            let nextSeq = Math.max(
              Number(byKey.get(`outbox-sequence:${scope}`) || 0),
              0,
              ...scopedOutbox.map((item) => Number(item.sequence) || 0),
            );
            const now = Date.now();
            for (const article of candidates.slice(0, budget)) {
              nextSeq += 1;
              queuedAny = true;
              /** @type {OfflineMutation} */
              const saveMut = {
                id: createId('offline-mutation'),
                idempotencyKey: createId('offline-idempotency'),
                scope,
                articleId: article.id,
                type: 'save',
                dedupeKey: `${article.id}:save`,
                sequence: nextSeq,
                queuedAt: now,
                attempts: 0,
                nextAttemptAt: now,
                state: 'pending',
              };
              outboxStore.put(saveMut);
              articleStore.put({
                ...article,
                saved: true,
                local_only: true,
                updatedAt: now,
              });
            }
            if (queuedAny) {
              metaStore.put({
                key: `outbox-sequence:${scope}`,
                value: nextSeq,
              });
            }
            metaStore.put({ key: `save-404-rollback:${scope}`, value: 0 });
            if (latchedRestoredAt !== null) {
              metaStore.put({
                key: `rollback-restored-at:${scope}`,
                value: -1,
              });
            }
            if (incomingWatermark !== null) {
              metaStore.put({
                key: `server-state-at:${scope}`,
                value: incomingWatermark,
              });
            }
            if (incomingLineage !== null) {
              metaStore.put({
                key: `server-state-lineage:${scope}`,
                value: incomingLineage,
              });
            }
            if (incomingRevision !== null) {
              metaStore.put({
                key: `server-state-revision:${scope}`,
                value: incomingRevision,
              });
            }
            if (incomingAnchor !== null) {
              metaStore.put({
                key: `server-state-anchor:${scope}`,
                value: incomingAnchor,
              });
            } else if (hasIncomingAnchorField) {
              metaStore.put({
                key: `server-state-anchor:${scope}`,
                value: '',
              });
            }
          };
        };
        return () => queuedAny;
      },
      { onError: () => false },
    );
  }

  /**
   * @param {IDBDatabase | null} database
   * @param {string | null} scope
   * @returns {Promise<OfflineReplayResult>}
   */
  async function replayOutboxDirectly(database, scope) {
    const runReplay = async () => {
      if (
        !database ||
        !scope ||
        !database.objectStoreNames.contains('outbox')
      ) {
        /** @type {OfflineReplayResult} */
        const emptyResult = {
          state: 'idle',
          synced: 0,
          retried: 0,
          blocked: 0,
          conflicts: 0,
          remaining: 0,
          nextAttemptAt: null,
          lastError: null,
        };
        return emptyResult;
      }

      let synced = 0;
      let retried = 0;
      let blocked = 0;
      let conflicts = 0;
      let newlyRetainedSaves = 0;
      let watermarkRollbackDetected = false;
      /** @type {Set<string>} */
      const attempted404SaveIds = new Set();
      /** @type {string | null} */
      let lastError = null;
      /** @type {OfflineMutation[]} */
      let remaining;

      while (true) {
        const now = Date.now();
        const hasMeta = database.objectStoreNames.contains('meta');
        const batchState = await runDatabaseTransaction(
          database,
          hasMeta ? ['meta', 'outbox'] : 'outbox',
          'readonly',
          (tx) => {
            const scopeReq = hasMeta
              ? /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
                  tx.objectStore('meta').get('active-scope')
                )
              : null;
            const anchorReq = hasMeta
              ? /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
                  tx.objectStore('meta').get(`server-state-anchor:${scope}`)
                )
              : null;
            const req = /** @type {IDBRequest<OfflineMutation[]>} */ (
              tx.objectStore('outbox').getAll()
            );
            return () => {
              if (scopeReq && !isMetaScopeMatching(scopeReq.result, scope)) {
                if (activeScope === scope) activeScope = null;
                return {
                  validScope: false,
                  storedAnchor: null,
                  items: /** @type {OfflineMutation[]} */ ([]),
                };
              }
              return {
                validScope: true,
                storedAnchor: anchorReq
                  ? normalizeMetaString(
                      anchorReq.result && anchorReq.result.value,
                    )
                  : null,
                items: (req.result || [])
                  .filter((item) => item.scope === scope)
                  .map((item) => {
                    if (
                      item.state === 'processing' &&
                      (item.processingAt || 0) + processingLeaseMs <= now
                    ) {
                      return {
                        ...item,
                        state: /** @type {const} */ ('pending'),
                        processingAt: undefined,
                        nextAttemptAt: now,
                      };
                    }
                    if (
                      item.type === READING_CHECKPOINT &&
                      item.state === 'blocked' &&
                      item.blockedStatus === 400 &&
                      !item.recoveredCheckpoint400 &&
                      item.checkpoint &&
                      typeof item.checkpoint.ratio === 'number' &&
                      isFiniteNum(item.checkpoint.ratio) &&
                      item.checkpoint.ratio >= 0 &&
                      item.checkpoint.ratio <= 1
                    ) {
                      return {
                        ...item,
                        attempts: 0,
                        state: /** @type {const} */ ('pending'),
                        processingAt: undefined,
                        nextAttemptAt: now,
                        lastError: undefined,
                        blockedStatus: undefined,
                        recoveredCheckpoint400: true,
                      };
                    }
                    return item;
                  })
                  .sort(compareMutations),
              };
            };
          },
          {
            onError: () => ({
              validScope: false,
              storedAnchor: null,
              items: /** @type {OfflineMutation[]} */ ([]),
            }),
          },
        );
        if (!batchState.validScope) {
          return /** @type {OfflineReplayResult} */ ({
            state: 'idle',
            synced: 0,
            retried: 0,
            blocked: 0,
            conflicts: 0,
            remaining: 0,
            nextAttemptAt: null,
            lastError: null,
          });
        }
        const all = batchState.items;

        /** @type {OfflineMutation[]} */
        const ready = [];
        let haltedBeforeReady = false;
        for (const item of all) {
          if (attempted404SaveIds.has(item.id)) continue;
          if (item.state === 'processing') {
            haltedBeforeReady = true;
            break;
          }
          if (
            item.state === 'blocked' &&
            (item.blockedStatus === 401 || item.blockedStatus === 403)
          ) {
            haltedBeforeReady = true;
            break;
          }
          if (item.state !== 'pending') continue;
          if (item.nextAttemptAt > now && item.blockedStatus !== 404) {
            haltedBeforeReady = true;
            break;
          }
          ready.push(item);
        }

        if (ready.length === 0) {
          remaining = all;
          break;
        }

        /** @type {string[]} */
        const removedIds = [];
        /** @type {OfflineMutation[]} */
        const updated = [];
        let batchSynced = 0;
        let stopped = haltedBeforeReady;

        let currentStoredAnchor = batchState.storedAnchor;
        for (const mutation of ready) {
          /** @type {number} */
          let statusCode;
          /** @type {boolean} */
          let ok;
          let errorText = '';
          try {
            const response = await postInteractionWithCsrf(
              mutation,
              currentStoredAnchor,
            );
            ok = response.ok;
            statusCode = response.status;
            const rawBodyText = await response.text().catch(() => '');
            if (rawBodyText) {
              try {
                const parsed = /** @type {Record<string, unknown>} */ (
                  JSON.parse(rawBodyText)
                );
                if (parsed && typeof parsed === 'object') {
                  const detected = await recordDirectMutationWatermark(
                    database,
                    scope,
                    parsed,
                  );
                  if (detected) {
                    watermarkRollbackDetected = true;
                  }
                  const updatedAnchor = normalizeMetaString(
                    parsed.stateHistoryAnchor,
                  );
                  if (updatedAnchor) {
                    currentStoredAnchor = updatedAnchor;
                  }
                  if (!ok && typeof parsed.error === 'string') {
                    errorText = parsed.error;
                  }
                }
              } catch {
                if (!ok) {
                  errorText = rawBodyText;
                }
              }
            }
            if (!ok && !errorText) {
              errorText = rawBodyText;
            }
          } catch (err) {
            ok = false;
            statusCode = 0;
            errorText =
              err instanceof Error ? err.message : 'Network request failed';
          }

          if (ok || (statusCode >= 200 && statusCode < 300)) {
            removedIds.push(mutation.id);
            batchSynced += 1;
            continue;
          }

          if (statusCode === 404) {
            if (mutation.type === 'save') {
              const attempts = (mutation.attempts || 0) + 1;
              attempted404SaveIds.add(mutation.id);
              if (mutation.blockedStatus !== 404) {
                newlyRetainedSaves += 1;
              }
              updated.push({
                ...mutation,
                attempts,
                state: 'pending',
                processingAt: undefined,
                blockedStatus: 404,
                nextAttemptAt: Date.now() + retryDelayForAttempt(attempts),
                lastError: undefined,
              });
            } else {
              removedIds.push(mutation.id);
            }
            continue;
          }

          const message = errorText || `Sync failed with HTTP ${statusCode}`;
          lastError = message;
          if (statusCode === 409 || statusCode === 412) {
            updated.push({
              ...mutation,
              state: 'conflict',
              processingAt: undefined,
              lastError: message,
              blockedStatus: statusCode,
            });
            conflicts += 1;
            continue;
          }

          if (
            statusCode === 0 ||
            statusCode === 408 ||
            statusCode === 425 ||
            statusCode === 429 ||
            statusCode >= 500
          ) {
            const attempts = (mutation.attempts || 0) + 1;
            updated.push({
              ...mutation,
              attempts,
              state: 'pending',
              processingAt: undefined,
              nextAttemptAt: Date.now() + retryDelayForAttempt(attempts),
              lastError: message,
            });
            retried += 1;
            stopped = true;
            break;
          }

          updated.push({
            ...mutation,
            state: 'blocked',
            processingAt: undefined,
            lastError: message,
            blockedStatus: statusCode,
          });
          blocked += 1;
          if (statusCode === 401 || statusCode === 403) {
            stopped = true;
            break;
          }
        }

        const settleHasMeta = database.objectStoreNames.contains('meta');
        const settleStores = settleHasMeta ? ['outbox', 'meta'] : ['outbox'];
        const settledBatch = await runDatabaseTransaction(
          database,
          settleStores,
          'readwrite',
          (tx) => {
            const outboxStore = tx.objectStore('outbox');
            const metaStore = settleHasMeta ? tx.objectStore('meta') : null;
            let validScope = true;
            /** @type {IDBRequest<OfflineMutation[]> | null} */
            let allReq = null;
            const finishReadAll = () => {
              if (metaStore) {
                if (batchSynced > 0) {
                  metaStore.put({
                    key: `outbox-last-synced:${scope}`,
                    value: Date.now(),
                  });
                }
                if (newlyRetainedSaves > 0) {
                  metaStore.put({
                    key: `save-404-rollback:${scope}`,
                    value: 1,
                  });
                }
              }
              allReq = /** @type {IDBRequest<OfflineMutation[]>} */ (
                outboxStore.getAll()
              );
            };
            const commitWrites = () => {
              const existingReq = /** @type {IDBRequest<OfflineMutation[]>} */ (
                outboxStore.getAll()
              );
              existingReq.onsuccess = () => {
                const currentIds = new Set(
                  (existingReq.result || []).map((entry) => entry.id),
                );
                for (const id of removedIds) {
                  outboxStore.delete(id);
                  currentIds.delete(id);
                }
                for (const item of updated) {
                  if (currentIds.has(item.id)) {
                    outboxStore.put(item);
                  }
                }
                finishReadAll();
              };
            };
            if (metaStore) {
              const scopeReq =
                /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
                  metaStore.get('active-scope')
                );
              scopeReq.onsuccess = () => {
                if (!isMetaScopeMatching(scopeReq.result, scope)) {
                  validScope = false;
                  if (activeScope === scope) activeScope = null;
                  return;
                }
                commitWrites();
              };
            } else {
              commitWrites();
            }
            return () => ({
              validScope,
              items: validScope
                ? ((allReq && allReq.result) || [])
                    .filter((item) => item.scope === scope)
                    .sort(compareMutations)
                : /** @type {OfflineMutation[]} */ ([]),
            });
          },
          {
            onError: () => ({
              validScope: false,
              items: /** @type {OfflineMutation[]} */ ([]),
            }),
          },
        );
        if (!settledBatch.validScope) {
          return /** @type {OfflineReplayResult} */ ({
            state: 'idle',
            synced: 0,
            retried: 0,
            blocked: 0,
            conflicts: 0,
            remaining: 0,
            nextAttemptAt: null,
            lastError: null,
          });
        }
        synced += batchSynced;
        remaining = settledBatch.items;

        if (stopped || removedIds.length + updated.length === 0) {
          break;
        }
      }

      const activePending = remaining.filter(
        (item) => item.state === 'pending' && item.blockedStatus !== 404,
      );
      const needsSignIn = remaining.some(
        (item) => item.state === 'blocked' && item.blockedStatus === 401,
      );
      const hasAuthBlock = remaining.some(
        (item) =>
          item.state === 'blocked' &&
          (item.blockedStatus === 401 || item.blockedStatus === 403),
      );
      const hasAnyBlocked = remaining.some((item) => item.state === 'blocked');
      const hasAnyConflict = remaining.some(
        (item) => item.state === 'conflict',
      );
      const nextAttemptAt = hasAuthBlock
        ? null
        : (activePending
            .map((item) => item.nextAttemptAt)
            .sort((a, b) => a - b)[0] ?? null);
      /** @type {OfflineSyncStatus['state']} */
      let state = 'idle';
      if (hasAuthBlock) state = 'blocked';
      else if (retried > 0 || activePending.length > 0) state = 'retrying';
      else if (blocked > 0 || conflicts > 0 || hasAnyBlocked || hasAnyConflict)
        state = 'blocked';

      return {
        state,
        needsSignIn,
        authBlocked: hasAuthBlock,
        ...(newlyRetainedSaves > 0 || watermarkRollbackDetected
          ? { rollbackDetected: true }
          : {}),
        synced,
        retried,
        blocked,
        conflicts,
        remaining: remaining.length,
        nextAttemptAt,
        lastError,
      };
    };

    const runLocked = () => withOutboxLock(scope, runReplay);
    const next = directReplayQueue.then(runLocked, runLocked);
    directReplayQueue = next;
    return next;
  }

  /**
   * @param {IDBDatabase} database
   * @param {string} scope
   * @returns {Promise<OfflineReplayResult>}
   */
  async function replayOutboxDirectlyWithRollbackRecovery(database, scope) {
    let result = await replayOutboxDirectly(database, scope);
    if (result.rollbackDetected && !result.needsSignIn && !result.authBlocked) {
      const queuedRecoverySaves = await reconcileRollbackSavesDirectly(
        database,
        scope,
      );
      if (queuedRecoverySaves) {
        const followUp = await replayOutboxDirectly(database, scope);
        result = {
          ...followUp,
          rollbackDetected: true,
          synced: result.synced + followUp.synced,
          blocked: result.blocked + followUp.blocked,
          conflicts: result.conflicts + followUp.conflicts,
        };
      }
    }
    return result;
  }

  /**
   * @param {Partial<OfflineReplayResult> | null | undefined} result
   */
  function applyReplayResultStatus(result) {
    if (!result) return;
    syncedSinceOnline += Number(result.synced) || 0;
    sawBlockedReplay = Boolean(
      result.state === 'blocked' || (result.blocked || 0) > 0,
    );
    clearRetryTimer();
    if (result.needsSignIn) {
      if (status) {
        const returnTarget = `${location.pathname || '/'}${location.search || ''}${location.hash || ''}`;
        const loginLink = createEl('a');
        loginLink.href = buildLoginHref(returnTarget);
        loginLink.textContent = 'Sign in';
        status.replaceChildren(
          'Session expired — queued actions need sign-in to sync. ',
          loginLink,
          ' when online to continue.',
        );
      }
      return;
    }
    if (
      result.state === 'blocked' ||
      (result.blocked || 0) > 0 ||
      (result.conflicts || 0) > 0
    ) {
      if (status) {
        status.textContent =
          'Some offline actions need attention. Reload online to review.';
      }
      return;
    }
    if (result.state === 'retrying' || result.nextAttemptAt) {
      if (status) {
        status.textContent = 'Back online — retrying queued actions…';
      }
      if (navigator.onLine !== false && result.nextAttemptAt) {
        const nextAttemptAt = result.nextAttemptAt;
        retryTimer = setTimeout(
          () => void syncOnReconnect(false),
          Math.max(0, nextAttemptAt - Date.now()),
        );
      }
      return;
    }
    if (syncedSinceOnline > 0) {
      if (status) {
        status.textContent = `${syncedSinceOnline} offline ${syncedSinceOnline === 1 ? 'action' : 'actions'} synced. Reload online to refresh your feeds.`;
      }
      return;
    }
    if (navigator.onLine !== false && status) {
      status.textContent = 'Back online. Reload online to refresh your feeds.';
    }
  }

  /**
   * @param {boolean} [resetTimers]
   * @param {boolean} [announceIdleOnline]
   */
  async function syncOnReconnect(
    resetTimers = true,
    announceIdleOnline = false,
  ) {
    if (navigator.onLine === false) return;
    const database = activeDatabase || (await openDatabase().catch(() => null));
    if (!database) return;
    activeDatabase = database;
    let scope = activeScope;
    if (!scope && database.objectStoreNames.contains('meta')) {
      scope = await runDatabaseTransaction(
        database,
        'meta',
        'readonly',
        (tx) => {
          const req = /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
            tx.objectStore('meta').get('active-scope')
          );
          return () => {
            const raw = req.result && req.result.value;
            const trimmed = typeof raw === 'string' ? raw.trim() : '';
            return trimmed || null;
          };
        },
        { onError: () => null },
      );
      activeScope = scope;
    }
    if (!scope) return;
    const shouldRetryUnauthorized = resetTimers && retryExpiredSession;
    if (resetTimers) {
      retryExpiredSession = false;
    }
    const pendingCount = resetTimers
      ? await prepareOutboxForOnlineReplay(
          database,
          scope,
          shouldRetryUnauthorized,
        )
      : 1;
    if (pendingCount > 0) {
      if (status) {
        status.textContent = 'Back online — syncing queued actions…';
      }
    } else if (announceIdleOnline && syncedSinceOnline === 0 && status) {
      status.textContent = 'Back online. Reload online to refresh your feeds.';
    }
    const delegatedToWorker = await requestOfflineSync(scope);
    if (!delegatedToWorker && (pendingCount > 0 || sawBlockedReplay)) {
      const result = await replayOutboxDirectlyWithRollbackRecovery(
        database,
        scope,
      );
      applyReplayResultStatus(result);
    }
  }

  const handleOnline = () => {
    syncedSinceOnline = 0;
    clearRetryTimer();
    retryExpiredSession = true;
    updateConnection();
    void syncOnReconnect(true, true);
  };
  const handleOffline = () => {
    clearRetryTimer();
    updateConnection();
    if (status) {
      status.textContent =
        'Showing cached content. Reconnect to refresh your feeds.';
    }
  };
  const handleVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      clearRetryTimer();
      return;
    }
    if (navigator.onLine === false) return;
    if (sawBlockedReplay) {
      retryExpiredSession = true;
      void syncOnReconnect(true, false);
    }
  };
  const handleWindowFocus = () => {
    if (navigator.onLine === false || document.visibilityState === 'hidden') {
      return;
    }
    if (sawBlockedReplay) {
      retryExpiredSession = true;
      void syncOnReconnect(true, false);
    }
  };
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      const message =
        /** @type {{ type?: string, scope?: string, result?: OfflineReplayResult } | null} */ (
          event.data
        );
      if (
        message &&
        message.type === 'FEED_ME_MAYBE_OUTBOX_RESULT' &&
        (!activeScope || message.scope === activeScope) &&
        message.result
      ) {
        applyReplayResultStatus(message.result);
        return;
      }
      if (
        message &&
        message.type === 'FEED_ME_MAYBE_REPLAY_OUTBOX' &&
        (!message.scope || !activeScope || message.scope === activeScope) &&
        navigator.onLine !== false &&
        activeDatabase &&
        activeScope
      ) {
        void replayOutboxDirectlyWithRollbackRecovery(
          activeDatabase,
          activeScope,
        ).then(applyReplayResultStatus);
      }
    });
  }
  if (reconnect) {
    reconnect.addEventListener('click', () => location.reload());
  }
  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);
  window.addEventListener('focus', handleWindowFocus);
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }
  updateConnection();

  /**
   * @param {IDBDatabase} database
   * @param {string} name
   * @param {IDBObjectStoreParameters} options
   * @param {StoreIndexDefinition[]} [indexes]
   */
  function addStore(database, name, options, indexes = []) {
    if (database.objectStoreNames.contains(name)) return;
    const store = database.createObjectStore(name, options);
    for (const [indexName, path, indexOptions] of indexes) {
      store.createIndex(indexName, path, indexOptions);
    }
  }

  /**
   * @returns {Promise<IDBDatabase>}
   */
  function openDatabase() {
    return new Promise((resolve, reject) => {
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let blockedTimer = null;

      const clearBlockedTimer = () => {
        if (blockedTimer !== null) {
          clearTimeout(blockedTimer);
          blockedTimer = null;
        }
      };

      /**
       * @param {unknown} error
       */
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearBlockedTimer();
        reject(error);
      };

      /** @type {IDBOpenDBRequest} */
      let request;
      try {
        request = indexedDB.open(databaseName, 1);
      } catch (error) {
        fail(error);
        return;
      }

      request.onupgradeneeded = () => {
        clearBlockedTimer();
        const database = request.result;
        addStore(database, 'meta', { keyPath: 'key' });
        addStore(database, 'articles', { keyPath: 'key' }, [
          ['by-scope', 'scope', { unique: false }],
          ['by-scope-updated', ['scope', 'updatedAt'], { unique: false }],
          ['by-scope-saved', ['scope', 'saved'], { unique: false }],
        ]);
        addStore(database, 'digests', { keyPath: 'key' }, [
          ['by-scope', 'scope', { unique: false }],
          ['by-scope-updated', ['scope', 'updatedAt'], { unique: false }],
        ]);
        addStore(database, 'outbox', { keyPath: 'id' }, [
          ['by-scope', 'scope', { unique: false }],
          ['by-scope-sequence', ['scope', 'sequence'], { unique: false }],
          ['by-scope-dedupe', ['scope', 'dedupeKey'], { unique: false }],
        ]);
      };
      request.onsuccess = () => {
        const database = request.result;
        clearBlockedTimer();
        if (settled) {
          if (database && typeof database.close === 'function') {
            try {
              database.close();
            } catch {
              // Ignore close errors on late-resolving open requests.
            }
          }
          return;
        }
        settled = true;
        database.onversionchange = () => {
          clearActiveDatabase(database);
        };
        database.onclose = () => {
          if (activeDatabase === database) {
            activeDatabase = null;
          }
        };
        resolve(database);
      };
      request.onerror = () => {
        fail(request.error || new Error('Unable to open offline storage'));
      };
      request.onblocked = () => {
        if (settled || blockedTimer !== null) return;
        blockedTimer = setTimeout(() => {
          fail(
            new Error(
              'Timed out waiting for another tab to release offline storage',
            ),
          );
        }, openDatabaseBlockedTimeoutMs);
      };
    });
  }

  /**
   * @param {unknown} raw
   * @returns {SearchFeedMetadata[]}
   */
  function parseStoredFeedMetadata(raw) {
    /** @type {unknown} */
    let parsed = raw;
    if (typeof raw === 'string') {
      if (!raw.trim()) return [];
      try {
        parsed = JSON.parse(raw);
      } catch {
        return [];
      }
    }
    const rawItems = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === 'object' &&
          Array.isArray(/** @type {{ feeds?: unknown }} */ (parsed).feeds)
        ? /** @type {unknown[]} */ (
            /** @type {{ feeds: unknown[] }} */ (parsed).feeds
          )
        : [];
    if (rawItems.length === 0) return [];
    /** @type {SearchFeedMetadata[]} */
    const feeds = [];
    for (const item of rawItems) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = /** @type {Record<string, unknown>} */ (item);
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!id) continue;
      feeds.push({
        id,
        title: typeof rec.title === 'string' ? rec.title : null,
        category: typeof rec.category === 'string' ? rec.category : null,
        url: typeof rec.url === 'string' ? rec.url : null,
        site_url:
          typeof rec.site_url === 'string'
            ? rec.site_url
            : typeof rec.siteUrl === 'string'
              ? rec.siteUrl
              : null,
        enabled:
          typeof rec.enabled === 'boolean' || typeof rec.enabled === 'number'
            ? rec.enabled
            : null,
      });
    }
    return feeds;
  }

  /**
   * @param {unknown} value
   * @returns {boolean}
   */
  function parseStoredHideOnOpen(value) {
    if (value === undefined || value === null) {
      return true;
    }
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    return value === 'true' || value === '1';
  }

  /**
   * @param {IDBDatabase} database
   * @returns {Promise<OfflineLibraryData>}
   */
  function readLibrary(database) {
    if (
      !database.objectStoreNames.contains('meta') ||
      !database.objectStoreNames.contains('articles')
    ) {
      return Promise.resolve({
        database,
        scope: null,
        hideOnOpen: true,
        articles: [],
        digests: [],
        outbox: [],
        feeds: [],
        defaultSort: 'ranked',
        defaultFeedFilter: 'all',
      });
    }
    const hasOutbox = database.objectStoreNames.contains('outbox');
    const storeNames = ['meta', 'articles', 'digests'];
    if (hasOutbox) storeNames.push('outbox');
    return runDatabaseTransaction(
      database,
      storeNames,
      'readonly',
      (transaction) => {
        const metaStore = transaction.objectStore('meta');
        const scopeRequest =
          /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
            metaStore.get('active-scope')
          );
        const allMetaRequest =
          typeof metaStore.getAll === 'function'
            ? /** @type {IDBRequest<OfflineMetaEntry[]>} */ (metaStore.getAll())
            : null;
        const articleRequest = /** @type {IDBRequest<CachedArticle[]>} */ (
          transaction.objectStore('articles').getAll()
        );
        const digestRequest = /** @type {IDBRequest<CachedDigest[]>} */ (
          transaction.objectStore('digests').getAll()
        );
        const outboxRequest = hasOutbox
          ? /** @type {IDBRequest<OfflineMutation[]>} */ (
              transaction.objectStore('outbox').getAll()
            )
          : null;
        return () => {
          const rawScope = scopeRequest.result && scopeRequest.result.value;
          const trimmedScope =
            typeof rawScope === 'string' ? rawScope.trim() : '';
          /** @type {SearchFeedMetadata[]} */
          let feeds = [];
          /** @type {'ranked' | 'newest' | 'oldest'} */
          let defaultSort = 'ranked';
          /** @type {'all' | 'unread'} */
          let defaultFeedFilter = 'all';
          let hideOnOpen = true;
          if (
            trimmedScope &&
            allMetaRequest &&
            Array.isArray(allMetaRequest.result)
          ) {
            const metaMap = new Map(
              allMetaRequest.result
                .filter((entry) => entry && typeof entry.key === 'string')
                .map((entry) => [entry.key, entry.value]),
            );
            const storedHide = metaMap.get('hide-on-open:' + trimmedScope);
            const storedSort = metaMap.get(
              'default-article-sort:' + trimmedScope,
            );
            const storedFilter = metaMap.get(
              'default-feed-filter:' + trimmedScope,
            );
            const rawSummary = metaMap.get(
              'layout-feed-summary:' + trimmedScope,
            );
            /** @type {{ globalSettings?: { hideOnOpen?: boolean | number | string | null, defaultArticleSort?: string, defaultFeedFilter?: string } } | null} */
            let parsedSummary = null;
            if (typeof rawSummary === 'string' && rawSummary) {
              try {
                parsedSummary = JSON.parse(rawSummary);
              } catch {
                parsedSummary = null;
              }
            }
            const candidateHide =
              storedHide !== undefined
                ? storedHide
                : parsedSummary?.globalSettings?.hideOnOpen;
            hideOnOpen = parseStoredHideOnOpen(candidateHide);
            const candidateSort =
              storedSort !== undefined
                ? storedSort
                : parsedSummary?.globalSettings?.defaultArticleSort;
            if (
              candidateSort === 'newest' ||
              candidateSort === 'oldest' ||
              candidateSort === 'ranked'
            ) {
              defaultSort = candidateSort;
            } else if (candidateSort === 'latest') {
              defaultSort = 'newest';
            }
            const candidateFilter =
              storedFilter !== undefined
                ? storedFilter
                : parsedSummary?.globalSettings?.defaultFeedFilter;
            if (candidateFilter === 'unread' || candidateFilter === 'all') {
              defaultFeedFilter = candidateFilter;
            }
            const feedMetaValue = metaMap.get(
              'layout-feed-summary:' + trimmedScope,
            );
            if (feedMetaValue !== undefined) {
              feeds = parseStoredFeedMetadata(feedMetaValue);
            }
          }
          return {
            database,
            scope: trimmedScope || null,
            hideOnOpen,
            articles: articleRequest.result || [],
            digests: digestRequest.result || [],
            outbox: outboxRequest ? outboxRequest.result || [] : [],
            feeds,
            defaultSort,
            defaultFeedFilter,
          };
        };
      },
    );
  }

  /**
   * @param {string | null | undefined} value
   * @returns {string}
   */
  function decodeOfflineEntities(value) {
    const text = String(value || '');
    if (!text.includes('&')) return text;
    /** @type {Record<string, string | undefined>} */
    const named = {
      '&amp;': '&',
      '&lt;': '<',
      '&gt;': '>',
      '&quot;': '"',
      '&apos;': "'",
      '&#39;': "'",
      '&#x27;': "'",
      '&#x2f;': '/',
      '&#47;': '/',
      '&nbsp;': ' ',
      '&colon;': ':',
      '&tab;': '\t',
      '&newline;': '\n',
      '&hellip;': '…',
      '&ldquo;': '“',
      '&lsquo;': '‘',
      '&mdash;': '—',
      '&ndash;': '–',
      '&rdquo;': '”',
      '&rsquo;': '’',
    };
    return text.replace(
      /&(?:amp|lt|gt|quot|apos|nbsp|colon|tab|newline|hellip|ldquo|lsquo|mdash|ndash|rdquo|rsquo|#39|#x27|#x2F|#47|#(\d+)|#x([0-9a-fA-F]+));/gi,
      (match, dec, hex) => {
        if (dec !== undefined) {
          const code = Number.parseInt(dec, 10);
          return isFiniteNum(code) && code >= 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : match;
        }
        if (hex !== undefined) {
          const code = Number.parseInt(hex, 16);
          return isFiniteNum(code) && code >= 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : match;
        }
        return named[match.toLowerCase()] ?? match;
      },
    );
  }

  /**
   * @param {string | null | undefined} value
   * @returns {string}
   */
  function readableText(value) {
    return decodeOfflineEntities(
      String(value || '')
        .replace(
          /<(script|style|noscript|template|svg|math|iframe|object|embed|form|button|select|option|textarea|label)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
          ' ',
        )
        .replace(/<\/(?:p|li|h[1-6]|blockquote|div)>|<br\b[^>]*>/gi, '\n')
        .replace(/<[^>]*>/g, ' '),
    )
      .replace(/\u00a0/g, ' ')
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  const OFFLINE_RESULTS_PAGE_SIZE = 50;
  const OFFLINE_SEARCH_INPUT_DEBOUNCE_MS = 150;
  const OFFLINE_SEARCH_TOKEN_CACHE_LIMIT = 512;
  const OFFLINE_PRIVATE_DATA_CLEARED_EVENT_NAME =
    'feed-me-maybe:private-data-cleared';
  /** @type {readonly string[]} */
  const EMPTY_SEARCH_TOKENS = Object.freeze([]);

  /**
   * @typedef {{
   *   length: number,
   *   hash: number,
   *   tokens: readonly string[]
   * }} FieldTokenCacheSlot
   */

  /**
   * @typedef {{
   *   title?: FieldTokenCacheSlot,
   *   author?: FieldTokenCacheSlot,
   *   summary?: FieldTokenCacheSlot,
   *   content?: FieldTokenCacheSlot,
   *   feedTitle?: FieldTokenCacheSlot,
   *   category?: FieldTokenCacheSlot
   * }} ArticleTokenCacheRecord
   */

  /**
   * @typedef {{
   *   length: number,
   *   hash: number,
   *   excerpt: string
   * }} ArticleExcerptCacheRecord
   */

  /** @type {WeakMap<object, ArticleTokenCacheRecord>} */
  let articleTokenCacheByObject = new WeakMap();
  /** @type {Map<string, ArticleTokenCacheRecord>} */
  const articleTokenCacheByKey = new Map();
  /** @type {WeakMap<object, ArticleExcerptCacheRecord>} */
  let articleExcerptCacheByObject = new WeakMap();
  /** @type {Map<string, ArticleExcerptCacheRecord>} */
  const articleExcerptCacheByKey = new Map();

  function clearOfflineSearchCaches() {
    articleTokenCacheByKey.clear();
    articleTokenCacheByObject = new WeakMap();
    articleExcerptCacheByKey.clear();
    articleExcerptCacheByObject = new WeakMap();
  }

  if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    window.addEventListener(
      OFFLINE_PRIVATE_DATA_CLEARED_EVENT_NAME,
      clearOfflineSearchCaches,
    );
  }

  /**
   * @param {string} value
   * @returns {number}
   */
  function hashSearchText53(value) {
    const len = value.length;
    let h1 = 0xdeadbeef ^ len;
    let h2 = 0x41c6ce57 ^ len;
    let i = 0;
    const limit = len - 3;
    for (; i < limit; i += 4) {
      const w1 = (value.charCodeAt(i) << 16) | value.charCodeAt(i + 1);
      const w2 = (value.charCodeAt(i + 2) << 16) | value.charCodeAt(i + 3);
      h1 = Math.imul(h1 ^ w1, 2654435761);
      h2 = Math.imul(h2 ^ w2, 1597334677);
    }
    for (; i < len; i += 1) {
      const ch = value.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 =
      Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
      Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 =
      Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
      Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
  }

  /**
   * @param {Pick<CachedSearchableArticle, 'id' | 'scope'>} article
   * @returns {string | null}
   */
  function getArticleTokenCacheKey(article) {
    if (typeof article.id !== 'string' || article.id.trim().length === 0) {
      return null;
    }
    const scope = typeof article.scope === 'string' ? article.scope : '';
    return `${scope.length}:${scope}\0${article.id}`;
  }

  /**
   * @param {string} key
   * @returns {ArticleTokenCacheRecord | undefined}
   */
  function getLruTokenCacheRecord(key) {
    const existing = articleTokenCacheByKey.get(key);
    if (existing === undefined) return undefined;
    articleTokenCacheByKey.delete(key);
    articleTokenCacheByKey.set(key, existing);
    return existing;
  }

  /**
   * @param {string} key
   * @param {ArticleTokenCacheRecord} record
   */
  function setLruTokenCacheRecord(key, record) {
    if (articleTokenCacheByKey.has(key)) {
      articleTokenCacheByKey.delete(key);
    } else if (
      articleTokenCacheByKey.size >= OFFLINE_SEARCH_TOKEN_CACHE_LIMIT
    ) {
      const oldestKey = articleTokenCacheByKey.keys().next().value;
      if (oldestKey !== undefined) {
        articleTokenCacheByKey.delete(oldestKey);
      }
    }
    articleTokenCacheByKey.set(key, record);
  }

  /**
   * @param {CachedSearchableArticle} article
   * @returns {ArticleTokenCacheRecord}
   */
  function getOrCreateArticleTokenCacheRecord(article) {
    const cacheKey = getArticleTokenCacheKey(article);
    let record = articleTokenCacheByObject.get(article);

    if (cacheKey !== null) {
      const keyedRecord = getLruTokenCacheRecord(cacheKey);
      if (keyedRecord !== undefined) {
        if (record !== keyedRecord) {
          record = keyedRecord;
          articleTokenCacheByObject.set(article, record);
        }
        return record;
      }
      if (record === undefined) {
        record = {};
        articleTokenCacheByObject.set(article, record);
      }
      setLruTokenCacheRecord(cacheKey, record);
      return record;
    }

    if (record === undefined) {
      record = {};
      articleTokenCacheByObject.set(article, record);
    }
    return record;
  }

  /**
   * @param {ArticleTokenCacheRecord} record
   * @param {keyof ArticleTokenCacheRecord} field
   * @param {string | null | undefined} rawValue
   * @returns {readonly string[]}
   */
  function resolveCachedFieldTokens(record, field, rawValue) {
    if (typeof rawValue !== 'string' || rawValue.length === 0) {
      return EMPTY_SEARCH_TOKENS;
    }
    const length = rawValue.length;
    const hash = hashSearchText53(rawValue);
    const slot = record[field];
    if (slot !== undefined && slot.length === length && slot.hash === hash) {
      return slot.tokens;
    }
    const stripped = stripSearchHtml(rawValue);
    const tokens =
      stripped.length === 0
        ? EMPTY_SEARCH_TOKENS
        : tokenizeNormalizedWords(stripped);
    record[field] = { length, hash, tokens };
    return tokens;
  }

  /**
   * @param {CachedSearchableArticle} article
   * @param {SearchFeedMetadata | undefined} fallbackFeed
   * @param {() => string} getResolvedFeedCategory
   * @returns {TokenizedArticleFields}
   */
  function createLazyTokenizedArticleFields(
    article,
    fallbackFeed,
    getResolvedFeedCategory,
  ) {
    /** @type {ArticleTokenCacheRecord | undefined} */
    let record;
    /** @type {readonly string[] | undefined} */
    let titleTokens;
    /** @type {readonly string[] | undefined} */
    let authorTokens;
    /** @type {readonly string[] | undefined} */
    let summaryTokens;
    /** @type {readonly string[] | undefined} */
    let contentTokens;
    /** @type {readonly string[] | undefined} */
    let feedTitleTokens;
    /** @type {readonly string[] | undefined} */
    let categoryTokens;

    const ensureRecord = () => {
      if (record === undefined) {
        record = getOrCreateArticleTokenCacheRecord(article);
      }
      return record;
    };

    return {
      get title() {
        if (titleTokens === undefined) {
          titleTokens = resolveCachedFieldTokens(
            ensureRecord(),
            'title',
            article.title,
          );
        }
        return titleTokens;
      },
      get author() {
        if (authorTokens === undefined) {
          authorTokens = resolveCachedFieldTokens(
            ensureRecord(),
            'author',
            article.author,
          );
        }
        return authorTokens;
      },
      get summary() {
        if (summaryTokens === undefined) {
          summaryTokens = resolveCachedFieldTokens(
            ensureRecord(),
            'summary',
            article.summary,
          );
        }
        return summaryTokens;
      },
      get content() {
        if (contentTokens === undefined) {
          contentTokens = resolveCachedFieldTokens(
            ensureRecord(),
            'content',
            article.content,
          );
        }
        return contentTokens;
      },
      get feedTitle() {
        if (feedTitleTokens === undefined) {
          const resolvedFeedTitle = (
            article.feed_title ??
            fallbackFeed?.title ??
            ''
          ).trim();
          feedTitleTokens = resolveCachedFieldTokens(
            ensureRecord(),
            'feedTitle',
            resolvedFeedTitle,
          );
        }
        return feedTitleTokens;
      },
      get category() {
        if (categoryTokens === undefined) {
          const resolvedFeedCategory = getResolvedFeedCategory();
          const itemCategories = article.categories ?? '';
          const rawCategory =
            resolvedFeedCategory.length > 0 || itemCategories.length > 0
              ? `${resolvedFeedCategory} ${itemCategories}`
              : '';
          categoryTokens = resolveCachedFieldTokens(
            ensureRecord(),
            'category',
            rawCategory,
          );
        }
        return categoryTokens;
      },
    };
  }

  /**
   * @param {CachedArticle} article
   * @returns {string}
   */
  function getCachedArticleExcerpt(article) {
    const raw = article.summary || article.content;
    if (typeof raw !== 'string' || raw.length === 0) {
      return '';
    }
    const length = raw.length;
    const hash = hashSearchText53(raw);
    const cacheKey = getArticleTokenCacheKey(article);

    let cached = articleExcerptCacheByObject.get(article);
    if (cacheKey !== null) {
      const keyed = articleExcerptCacheByKey.get(cacheKey);
      if (keyed !== undefined) {
        articleExcerptCacheByKey.delete(cacheKey);
        articleExcerptCacheByKey.set(cacheKey, keyed);
        cached = keyed;
        articleExcerptCacheByObject.set(article, keyed);
      }
    }

    if (
      cached !== undefined &&
      cached.length === length &&
      cached.hash === hash
    ) {
      return cached.excerpt;
    }

    const excerpt = readableText(raw).slice(0, 280);
    /** @type {ArticleExcerptCacheRecord} */
    const nextRecord = { length, hash, excerpt };
    articleExcerptCacheByObject.set(article, nextRecord);
    if (cacheKey !== null) {
      if (articleExcerptCacheByKey.has(cacheKey)) {
        articleExcerptCacheByKey.delete(cacheKey);
      } else if (
        articleExcerptCacheByKey.size >= OFFLINE_SEARCH_TOKEN_CACHE_LIMIT
      ) {
        const oldestKey = articleExcerptCacheByKey.keys().next().value;
        if (oldestKey !== undefined) {
          articleExcerptCacheByKey.delete(oldestKey);
        }
      }
      articleExcerptCacheByKey.set(cacheKey, nextRecord);
    }
    return excerpt;
  }

  const SAFE_TAGS = new Set([
    'A',
    'ABBR',
    'B',
    'BLOCKQUOTE',
    'BR',
    'CAPTION',
    'CITE',
    'CODE',
    'COL',
    'COLGROUP',
    'DD',
    'DEL',
    'DETAILS',
    'DIV',
    'DL',
    'DT',
    'EM',
    'FIGCAPTION',
    'FIGURE',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'HR',
    'I',
    'IMG',
    'INS',
    'KBD',
    'LI',
    'MARK',
    'OL',
    'P',
    'PICTURE',
    'PRE',
    'Q',
    'S',
    'SAMP',
    'SMALL',
    'SOURCE',
    'SPAN',
    'STRONG',
    'SUB',
    'SUMMARY',
    'SUP',
    'TABLE',
    'TBODY',
    'TD',
    'TFOOT',
    'TH',
    'THEAD',
    'TR',
    'U',
    'UL',
  ]);

  const NON_TEXT_TAGS = new Set([
    'BUTTON',
    'EMBED',
    'FORM',
    'IFRAME',
    'INPUT',
    'LABEL',
    'MATH',
    'NOSCRIPT',
    'OBJECT',
    'OPTION',
    'SCRIPT',
    'SELECT',
    'STYLE',
    'SVG',
    'TEMPLATE',
    'TEXTAREA',
  ]);

  const GLOBAL_SAFE_ATTRS = new Set(['dir', 'lang', 'title']);

  /** @type {Record<string, ReadonlyArray<string> | undefined>} */
  const TAG_SAFE_ATTRS = {
    A: [ARIA_LABEL],
    COL: ['span', 'width'],
    COLGROUP: ['span', 'width'],
    DETAILS: ['open'],
    IMG: ['sizes', 'alt', 'width', 'height', 'loading', 'decoding'],
    LI: ['value'],
    OL: ['start', 'reversed', 'type'],
    PRE: ['tabindex', 'role', ARIA_LABEL],
    SOURCE: ['sizes', 'media', 'type'],
    TABLE: [
      'border',
      'cellpadding',
      'cellspacing',
      'summary',
      ARIA_LABEL,
      'aria-describedby',
    ],
    TD: ['colspan', 'rowspan'],
    TH: ['colspan', 'rowspan', 'scope', 'abbr'],
  };

  const HTML_TAG_DETECT_RE =
    /<\/?(?:p|div|span|a|ul|ol|li|blockquote|h[1-6]|img|figure|figcaption|table|thead|tbody|tfoot|tr|td|th|caption|colgroup|col|details|summary|pre|code|br|hr|picture|source|section|article|header|footer|main|aside)\b/i;

  const USER_CONTENT_ID_PREFIX = 'user-content-';
  const SAFE_ANCHOR_TOKEN_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u;
  const MAX_ANCHOR_TOKEN_LENGTH = 200;
  const MAX_RAW_ANCHOR_LENGTH = 2048;
  const MAX_RAW_FRAGMENT_HREF_LENGTH = 2048;

  /**
   * @param {string | null | undefined} raw
   * @returns {string | null}
   */
  function normalizeUserContentId(raw) {
    if (!raw || raw.length > MAX_RAW_ANCHOR_LENGTH) return null;
    const trimmed = String(raw).trim();
    const prefixLength = USER_CONTENT_ID_PREFIX.length;
    let offset = 0;
    while (
      offset + prefixLength <= trimmed.length &&
      trimmed.slice(offset, offset + prefixLength).toLowerCase() ===
        USER_CONTENT_ID_PREFIX
    ) {
      offset += prefixLength;
    }
    const token = offset > 0 ? trimmed.slice(offset) : trimmed;
    if (
      !token ||
      token.length > MAX_ANCHOR_TOKEN_LENGTH ||
      !SAFE_ANCHOR_TOKEN_RE.test(token)
    ) {
      return null;
    }
    return USER_CONTENT_ID_PREFIX + token;
  }

  const TRACKING_SEARCH_PARAM_RE =
    /^(?:utm_|fbclid$|gclid$|mc_cid$|mc_eid$|ref$|rss$|feed$|source$)/i;

  const OUTBOUND_TRACKING_PARAM_RE =
    /^(?:utm_|fbclid$|gclid$|dclid$|msclkid$|mc_cid$|mc_eid$)/i;

  const TRACKING_PIXEL_DIMENSION_RE = /^\s*(0|1)\s*(?:px)?\s*$/i;

  /**
   * @param {string} value
   * @returns {string}
   */
  function stripTrackingParamsFromUrl(value) {
    if (!value) return value;
    try {
      const url = new URL(value);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return value;
      }
      /** @type {string[]} */
      const keysToDelete = [];
      for (const key of url.searchParams.keys()) {
        if (OUTBOUND_TRACKING_PARAM_RE.test(key)) {
          keysToDelete.push(key);
        }
      }
      if (keysToDelete.length === 0) {
        return value;
      }
      for (const key of keysToDelete) {
        url.searchParams.delete(key);
      }
      return url.href;
    } catch {
      return value;
    }
  }

  /**
   * @param {string | null | undefined} value
   * @returns {number | null}
   */
  function parseTrackingPixelDimension(value) {
    if (typeof value !== 'string') return null;
    const match = TRACKING_PIXEL_DIMENSION_RE.exec(value);
    return match ? Number(match[1]) : null;
  }

  /**
   * @param {string | null | undefined} width
   * @param {string | null | undefined} height
   * @returns {boolean}
   */
  function isTrackingPixelDimensions(width, height) {
    const parsedWidth = parseTrackingPixelDimension(width);
    const parsedHeight = parseTrackingPixelDimension(height);
    return (
      (parsedWidth === 0 && parsedHeight === 0) ||
      (parsedWidth === 1 && parsedHeight === 1)
    );
  }

  /**
   * @param {string} hostname
   * @returns {string}
   */
  function normalizeComparableHostname(hostname) {
    return hostname.toLowerCase().replace(/^www\./, '');
  }

  /**
   * @param {string} segment
   * @returns {string}
   */
  function decodeNonDelimiterPathSegment(segment) {
    return segment
      .split(/%2[fF]/)
      .map((part) =>
        part.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
          try {
            return decodeURIComponent(run).replace(/%/g, '%25');
          } catch {
            return run.toUpperCase();
          }
        }),
      )
      .join('%2F');
  }

  /**
   * @param {string} pathname
   * @returns {string}
   */
  function normalizeComparablePathname(pathname) {
    const trimmed = pathname.replace(/\/+$/, '') || '/';
    if (trimmed === '/') return '/';
    return trimmed.split('/').map(decodeNonDelimiterPathSegment).join('/');
  }

  /**
   * @param {string} search
   * @returns {string}
   */
  function stripTrackingSearchParams(search) {
    if (!search) return '';
    const params = new URLSearchParams(search);
    /** @type {Array<[string, string]>} */
    const kept = [];
    for (const [key, val] of params.entries()) {
      if (!TRACKING_SEARCH_PARAM_RE.test(key)) {
        kept.push([key, val]);
      }
    }
    if (kept.length === 0) return '';
    kept.sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
    return new URLSearchParams(kept).toString();
  }

  /**
   * @param {URL} candidate
   * @param {URL} reference
   * @returns {boolean}
   */
  function urlsReferToSameDocument(candidate, reference) {
    if (
      (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') ||
      (reference.protocol !== 'http:' && reference.protocol !== 'https:')
    ) {
      return false;
    }
    if (
      normalizeComparableHostname(candidate.hostname) !==
        normalizeComparableHostname(reference.hostname) ||
      candidate.port !== reference.port
    ) {
      return false;
    }
    if (
      normalizeComparablePathname(candidate.pathname) !==
      normalizeComparablePathname(reference.pathname)
    ) {
      return false;
    }
    return (
      stripTrackingSearchParams(candidate.search) ===
      stripTrackingSearchParams(reference.search)
    );
  }

  /**
   * @param {string | null | undefined} rawHref
   * @param {string | null | undefined} [baseUrl]
   * @returns {string | null}
   */
  function extractSameDocumentFragment(rawHref, baseUrl) {
    if (!rawHref) return null;
    const rawStr = String(rawHref);
    const hashPrefixMatch = /^\s*#/.exec(rawStr);
    if (hashPrefixMatch) {
      const fragmentStart = hashPrefixMatch[0].length;
      if (rawStr.length - fragmentStart > MAX_RAW_FRAGMENT_HREF_LENGTH) {
        return '';
      }
      return rawStr.slice(fragmentStart).trim();
    }
    if (!baseUrl) return null;
    if (/^\s*(?:mailto|tel|javascript|data|blob|about):/i.test(rawStr)) {
      return null;
    }
    const hashIndex = rawStr.indexOf('#');
    if (hashIndex === -1 || hashIndex > MAX_RAW_FRAGMENT_HREF_LENGTH) {
      return null;
    }
    try {
      const base = new URL(baseUrl);
      if (base.protocol !== 'http:' && base.protocol !== 'https:') {
        return null;
      }
      if (rawStr.length - hashIndex > MAX_RAW_FRAGMENT_HREF_LENGTH) {
        const resolvedPrefix = new URL(rawStr.slice(0, hashIndex).trim(), base);
        if (urlsReferToSameDocument(resolvedPrefix, base)) {
          return '';
        }
        return null;
      }
      const trimmed = rawStr.trim();
      const resolved = new URL(trimmed, base);
      if (urlsReferToSameDocument(resolved, base)) {
        const trimmedHashIndex = trimmed.indexOf('#');
        const fragment = resolved.hash
          ? resolved.hash.slice(1)
          : trimmed.slice(trimmedHashIndex + 1);
        return fragment.trim();
      }
    } catch {
      return null;
    }
    return null;
  }

  /**
   * @param {string | null | undefined} rawHref
   * @param {string | null | undefined} [baseUrl]
   * @returns {string | null}
   */
  function normalizeFragmentHref(rawHref, baseUrl) {
    const rawFragment = extractSameDocumentFragment(rawHref, baseUrl);
    if (!rawFragment || rawFragment.length > MAX_RAW_FRAGMENT_HREF_LENGTH) {
      return null;
    }
    let decoded = rawFragment;
    try {
      decoded = decodeURIComponent(rawFragment);
    } catch {
      // Keep raw fragment when percent-encoding is malformed.
    }
    const normalizedId = normalizeUserContentId(decoded);
    return normalizedId ? '#' + normalizedId : null;
  }

  /**
   * @param {string | null | undefined} text
   * @returns {string}
   */
  function slugifyHeadingText(text) {
    const slug = String(text || '')
      .toLowerCase()
      .trim()
      .replace(/['’]/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80)
      .replace(/-+$/g, '');
    return slug || 'section';
  }

  /**
   * @param {HTMLElement} container
   */
  function assignOfflineHeadingIds(container) {
    const headings = Array.from(container.querySelectorAll('h1, h2, h3, h4'));
    if (!headings.length) return;
    /** @type {Set<Element>} */
    const headingSet = new Set(headings);
    /** @type {Set<string>} */
    const usedIds = new Set();
    for (const el of container.querySelectorAll('[id]')) {
      if (headingSet.has(el)) continue;
      const existing = normalizeUserContentId(getAttr(el, 'id'));
      if (existing) usedIds.add(existing);
    }
    for (const el of headings) {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const existing = normalizeUserContentId(getAttr(el, 'id'));
      const baseId =
        existing ||
        normalizeUserContentId(slugifyHeadingText(text)) ||
        USER_CONTENT_ID_PREFIX + 'section';
      let finalId = baseId;
      if (usedIds.has(finalId)) {
        let suffix = 2;
        while (usedIds.has(baseId + '-' + suffix)) suffix += 1;
        finalId = baseId + '-' + suffix;
      }
      usedIds.add(finalId);
      setAttr(el, 'id', finalId);
    }
  }

  /**
   * @param {Node} node
   * @returns {node is Element}
   */
  function isElementNode(node) {
    return node.nodeType === Node.ELEMENT_NODE;
  }

  /**
   * @param {string | null | undefined} raw
   * @returns {string}
   */
  function resolveSafeHttpHref(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return '';
      }
      if (parsed.username || parsed.password) return '';
      return parsed.href;
    } catch {
      return '';
    }
  }

  /**
   * @param {string} value
   * @returns {string}
   */
  function stripControlAndSpace(value) {
    let out = '';
    for (let i = 0; i < value.length; i += 1) {
      if (value.charCodeAt(i) > 32) {
        out += value[i];
      }
    }
    return out;
  }

  /**
   * @param {string | null | undefined} raw
   * @returns {boolean}
   */
  function isPlaceholderImageSrc(raw) {
    if (!raw) return true;
    const cleaned = stripControlAndSpace(
      decodeOfflineEntities(raw),
    ).toLowerCase();
    return !cleaned || /^(?:data:|blob:|about:)/.test(cleaned);
  }

  /**
   * @param {string | null | undefined} raw
   * @param {string | null | undefined} [baseUrl]
   * @returns {string | null}
   */
  function resolveSafeUrl(raw, baseUrl) {
    if (!raw) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    try {
      if (trimmed.startsWith('//')) {
        const protoBase = baseUrl
          ? new URL(trimmed, baseUrl)
          : new URL('https:' + trimmed);
        return protoBase.protocol === 'http:' || protoBase.protocol === 'https:'
          ? protoBase.href
          : null;
      }
      const parsed = new URL(trimmed, baseUrl || window.location.origin);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
        ? parsed.href
        : null;
    } catch {
      return null;
    }
  }

  /**
   * @param {string | null | undefined} raw
   * @param {string | null | undefined} [baseUrl]
   * @returns {string | null}
   */
  function resolveSafeLinkUrl(raw, baseUrl) {
    if (!raw) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    const cleaned = stripControlAndSpace(decodeOfflineEntities(trimmed));
    if (/^(?:mailto|tel):/i.test(cleaned)) {
      return trimmed;
    }
    return resolveSafeUrl(trimmed, baseUrl);
  }

  /**
   * @param {string | null | undefined} raw
   * @param {string | null | undefined} [baseUrl]
   * @returns {string | null}
   */
  function resolveSafeSrcset(raw, baseUrl) {
    if (!raw) return null;
    const tokens = String(raw).trim().split(/\s+/).filter(Boolean);
    /** @type {string[]} */
    const entries = [];
    let i = 0;
    while (i < tokens.length) {
      let urlToken = tokens[i++];
      if (urlToken === ',') continue;
      let hadTrailingComma = false;
      if (urlToken.endsWith(',')) {
        urlToken = urlToken.slice(0, -1);
        hadTrailingComma = true;
      }
      const validUrl = !isPlaceholderImageSrc(urlToken)
        ? resolveSafeUrl(urlToken, baseUrl)
        : null;
      let descriptor = '';
      if (!hadTrailingComma && i < tokens.length) {
        const next = tokens[i];
        const commaIdx = next.indexOf(',');
        const candidateDesc = commaIdx === -1 ? next : next.slice(0, commaIdx);
        if (/^(\d+(?:\.\d+)?)([wx])$/i.test(candidateDesc)) {
          descriptor = candidateDesc;
          if (commaIdx !== -1 && commaIdx < next.length - 1) {
            tokens[i] = next.slice(commaIdx + 1);
          } else {
            i++;
          }
        }
      }
      if (validUrl) {
        entries.push(descriptor ? `${validUrl} ${descriptor}` : validUrl);
      }
    }
    return entries.length ? entries.join(', ') : null;
  }

  /**
   * @param {string} source
   * @returns {boolean}
   */
  function looksLikeOfflineRawHtml(source) {
    const withoutCode = source
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`[^`\n]+`/g, '')
      .trim();
    return Boolean(withoutCode) && HTML_TAG_DETECT_RE.test(withoutCode);
  }

  /**
   * @param {HTMLElement} container
   * @param {string} text
   */
  function appendInlineCodeAndText(container, text) {
    const parts = text.split(/(`[^`\n]+`)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
        const code = createEl('code');
        code.textContent = part.slice(1, -1);
        container.append(code);
      } else {
        const lines = part.split('\n');
        lines.forEach((line, idx) => {
          if (idx > 0) container.append(createEl('br'));
          if (line) container.append(document.createTextNode(line));
        });
      }
    }
  }

  /**
   * @param {Node} node
   * @param {string | null | undefined} [baseUrl]
   * @param {boolean} [hideImages]
   * @returns {Node | null}
   */
  function sanitizeDomNode(node, baseUrl, hideImages) {
    if (node.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(node.textContent || '');
    }
    if (!isElementNode(node)) return null;
    const tag = node.tagName.toUpperCase();
    if (NON_TEXT_TAGS.has(tag)) {
      return null;
    }
    const container = SAFE_TAGS.has(tag)
      ? document.createElement(tag.toLowerCase())
      : document.createDocumentFragment();
    if (container instanceof HTMLElement) {
      const rawId =
        getAttr(node, 'id') || (tag === 'A' ? getAttr(node, 'name') : null);
      const safeId = normalizeUserContentId(rawId);
      if (safeId) {
        setAttr(container, 'id', safeId);
      }
      for (const attr of GLOBAL_SAFE_ATTRS) {
        const val = getAttr(node, attr);
        if (val !== null) setAttr(container, attr, val);
      }
      const allowedTagAttrs = TAG_SAFE_ATTRS[tag];
      if (allowedTagAttrs) {
        for (const attr of allowedTagAttrs) {
          const val = getAttr(node, attr);
          if (val !== null) setAttr(container, attr, val);
        }
      }
      if (tag === 'TD' || tag === 'TH') {
        const rawHeaders = getAttr(node, 'headers');
        if (rawHeaders && rawHeaders.length <= 4096) {
          const safeHeaders = rawHeaders
            .trim()
            .split(/\s+/, 64)
            .map((token) => normalizeUserContentId(token))
            .filter(
              /** @param {string | null} t @returns {t is string} */ (t) =>
                Boolean(t),
            );
          if (safeHeaders.length > 0) {
            setAttr(container, 'headers', safeHeaders.join(' '));
          }
        }
      }
    }
    if (tag === 'A' && container instanceof HTMLElement) {
      const rawHref = getAttr(node, 'href');
      if (extractSameDocumentFragment(rawHref, baseUrl) !== null) {
        const safeFragment = normalizeFragmentHref(rawHref, baseUrl);
        if (safeFragment) {
          setAttr(container, 'href', safeFragment);
        }
      } else {
        const safeHref = resolveSafeLinkUrl(rawHref, baseUrl);
        if (safeHref) {
          setAttr(container, 'href', stripTrackingParamsFromUrl(safeHref));
          setAttr(container, 'target', '_blank');
          setAttr(container, 'rel', 'noopener noreferrer');
          setAttr(container, 'referrerpolicy', 'no-referrer');
        }
      }
    } else if (tag === 'IMG' && container instanceof HTMLElement) {
      const primarySrc = getAttr(node, 'src');
      const candidateSrc = !isPlaceholderImageSrc(primarySrc)
        ? primarySrc
        : getAttr(node, 'data-src') ||
          getAttr(node, 'data-lazy-src') ||
          getAttr(node, 'data-original');
      const safeSrc = resolveSafeUrl(candidateSrc, baseUrl);
      const safeSrcset = resolveSafeSrcset(
        getAttr(node, 'srcset') || getAttr(node, 'data-srcset'),
        baseUrl,
      );
      if (!safeSrc && !safeSrcset) return null;
      if (
        isTrackingPixelDimensions(
          getAttr(container, 'width'),
          getAttr(container, 'height'),
        )
      ) {
        return null;
      }
      if (hideImages) {
        if (safeSrc) setAttr(container, 'data-deferred-src', safeSrc);
        if (safeSrcset) setAttr(container, 'data-deferred-srcset', safeSrcset);
      } else {
        if (safeSrc) setAttr(container, 'src', safeSrc);
        if (safeSrcset) setAttr(container, 'srcset', safeSrcset);
      }
      if (!container.hasAttribute('alt')) {
        setAttr(container, 'alt', getAttr(node, 'alt') || '');
      }
      if (!container.hasAttribute('loading')) {
        setAttr(container, 'loading', 'lazy');
      }
      setAttr(container, 'referrerpolicy', 'no-referrer');
    } else if (tag === 'SOURCE' && container instanceof HTMLElement) {
      const safeSrcset = resolveSafeSrcset(
        getAttr(node, 'srcset') || getAttr(node, 'data-srcset'),
        baseUrl,
      );
      if (safeSrcset) {
        setAttr(
          container,
          hideImages ? 'data-deferred-srcset' : 'srcset',
          safeSrcset,
        );
      }
    } else if (tag === 'PRE' && container instanceof HTMLElement) {
      if (!(getAttr(container, 'tabindex') || '').trim()) {
        setAttr(container, 'tabindex', '0');
      }
    }
    for (const child of node.childNodes) {
      const cleanChild = sanitizeDomNode(child, baseUrl, hideImages);
      if (cleanChild) container.append(cleanChild);
    }
    if (tag === 'A' && container instanceof HTMLElement) {
      const hrefVal = (getAttr(container, 'href') || '').trim();
      const childImg = container.querySelector('img');
      if (childImg && hrefVal && !(container.textContent || '').trim()) {
        if (!container.hasAttribute(ARIA_LABEL)) {
          const alt = (getAttr(childImg, 'alt') || '').trim();
          setAttr(container, ARIA_LABEL, alt || hrefVal || 'Linked image');
        }
        if (!hrefVal.startsWith('#') && !/^(?:mailto|tel):/i.test(hrefVal)) {
          setAttr(container, 'data-image-link', 'true');
        }
      }
    }
    return container;
  }

  /**
   * @param {CachedArticle} article
   * @returns {HTMLElement | null}
   */
  function createOfflineEnclosureNotice(article) {
    const url = resolveSafeHttpHref(article.enclosure_url);
    if (!url) return null;
    const t = (article.enclosure_type || '').trim();
    const k = (article.enclosure_kind || '').trim();
    const p = new URL(url).pathname;
    const rawKind =
      /^(audio|video)\//i.exec(t)?.[1] ||
      (!t || /^(?:application|binary)\/octet-stream(?:\s*;|$)/i.test(t)
        ? /^(?:audio|video)$/i.test(k)
          ? k
          : /\.(?:mp3|m4a|ogg|oga|opus|wav|aac|flac|weba)$/i.test(p)
            ? 'audio'
            : /\.(?:mp4|webm|mov|m4v|ogv)$/i.test(p)
              ? 'video'
              : ''
        : '');
    if (!rawKind) return null;
    const label = `Attached ${rawKind.toLowerCase()}`;
    const box = createEl('section');
    box.className = 'offline-enclosure';
    setAttr(box, ARIA_LABEL, label);
    const link = createEl('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Download';
    box.append(`${label} requires a connection. `);
    const bytes = article.enclosure_length;
    if (typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0) {
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let value = bytes;
      let unit = 0;
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
      }
      const size = value >= 100 ? Math.round(value) : Number(value.toFixed(1));
      box.append(`${size} ${units[unit]} · `);
    }
    box.append(link);
    return box;
  }

  /**
   * @param {HTMLElement} container
   * @param {string | null | undefined} rawHtml
   * @param {string | null | undefined} [baseUrl]
   * @param {boolean} [allowEmpty]
   * @param {boolean} [hideImages]
   */
  function renderRichBody(container, rawHtml, baseUrl, allowEmpty, hideImages) {
    container.replaceChildren();
    let source = String(rawHtml || '').trim();
    if (!source) {
      if (!allowEmpty) {
        container.textContent = 'This article has no cached text.';
      }
      return;
    }
    let isHtmlPayload = looksLikeOfflineRawHtml(source);
    if (!isHtmlPayload && /^\s*&lt;[a-zA-Z]/.test(source)) {
      const decoded = decodeOfflineEntities(source);
      if (looksLikeOfflineRawHtml(decoded)) {
        source = decoded;
        isHtmlPayload = true;
      }
    }
    if (!isHtmlPayload) {
      const paragraphs = source.split(/\n{2,}/);
      for (const block of paragraphs) {
        const trimmedBlock = block.trim();
        if (!trimmedBlock) continue;
        if (trimmedBlock.startsWith('```') && trimmedBlock.endsWith('```')) {
          const pre = createEl('pre');
          setAttr(pre, 'tabindex', '0');
          const code = createEl('code');
          code.textContent = trimmedBlock
            .replace(/^```[^\n]*\n?/, '')
            .replace(/\n?```$/, '');
          pre.append(code);
          container.append(pre);
          continue;
        }
        const p = createEl('p');
        appendInlineCodeAndText(p, trimmedBlock);
        container.append(p);
      }
      if (!container.childNodes.length) {
        const p = createEl('p');
        p.textContent = source;
        container.append(p);
      }
      return;
    }
    const parsed = new DOMParser().parseFromString(source, 'text/html');
    const parsedRoot =
      parsed.body && parsed.body.childNodes.length > 0 ? parsed.body : parsed;
    for (const child of parsedRoot.childNodes) {
      const clean = sanitizeDomNode(child, baseUrl, hideImages);
      if (clean) container.append(clean);
    }
    assignOfflineHeadingIds(container);
    if (hideImages) {
      syncOfflineBodyImages(container, true);
    }
    if (!container.textContent?.trim() && !container.querySelector('img')) {
      container.textContent =
        readableText(source) || 'This article has no cached text.';
    }
  }

  /**
   * @param {CachedArticle | null | undefined} article
   * @returns {boolean}
   */
  function isArticleInProgress(article) {
    const ratio = article?.reading_progress_ratio;
    return (
      typeof ratio === 'number' &&
      isFiniteNum(ratio) &&
      ratio >= 0.05 &&
      ratio < 0.95
    );
  }

  /**
   * @param {OfflineMutationType} type
   * @returns {'open' | 'read' | 'save' | 'hide' | 'thumbs_up' | 'reading_checkpoint'}
   */
  function dedupeGroupForType(type) {
    if (type === 'open') return 'open';
    if (type === 'read' || type === 'unread') return 'read';
    if (type === 'save' || type === 'unsave') return 'save';
    if (type === READING_CHECKPOINT) return READING_CHECKPOINT;
    if (
      type === 'hide' ||
      type === 'unhide' ||
      type === 'restore' ||
      type === THUMBS_DOWN
    ) {
      return 'hide';
    }
    return THUMBS_UP;
  }

  /**
   * @param {OfflineMutationType} incoming
   * @param {OfflineMutationType} prior
   * @returns {boolean}
   */
  function supersedesOfflineType(incoming, prior) {
    if (dedupeGroupForType(incoming) === dedupeGroupForType(prior)) {
      return true;
    }
    if (incoming === 'open') {
      return prior === 'read' || prior === 'unread';
    }
    if (prior === 'open') {
      return (
        incoming === 'unread' ||
        incoming === 'read' ||
        incoming === 'hide' ||
        incoming === 'unhide' ||
        incoming === 'restore' ||
        incoming === THUMBS_DOWN
      );
    }
    if (incoming === 'boost') {
      return (
        prior === 'hide' ||
        prior === 'unhide' ||
        prior === 'restore' ||
        prior === THUMBS_DOWN
      );
    }
    if (prior === 'boost') {
      return (
        incoming === 'hide' ||
        incoming === 'unhide' ||
        incoming === 'restore' ||
        incoming === THUMBS_DOWN
      );
    }
    if (incoming === THUMBS_DOWN) {
      return prior === THUMBS_UP || prior === 'unthumbs_up';
    }
    if (incoming === THUMBS_UP) {
      return prior === THUMBS_DOWN;
    }
    return false;
  }

  /**
   * @param {CachedArticle} article
   * @param {OfflineMutationType} type
   * @param {{ hideOnOpen?: boolean, checkpoint?: OfflineReadingCheckpoint, timestamp?: number }} [options]
   */
  function applyActionToRecord(article, type, options) {
    const isHistoryEligible = () => {
      if (
        !article.read ||
        article.cleared_at != null ||
        article.thumbs_down ||
        article.rejected
      ) {
        return false;
      }
      if (!article.hidden) return true;
      return (
        Boolean(article.hide_on_open || article.hide_reason === HIDE_ON_OPEN) &&
        article.hide_reason !== MANUAL_HIDE &&
        article.hide_reason !== PREFERENCE_MODEL &&
        article.hide_reason !== FILTER_RULE &&
        article.hide_reason !== REJECTED
      );
    };

    if (type === 'open') {
      const canAutoHide =
        Boolean(options && options.hideOnOpen) &&
        !article.saved &&
        !article.hidden &&
        article.cleared_at == null &&
        !article.thumbs_down &&
        !article.rejected &&
        article.hide_reason !== MANUAL_HIDE &&
        article.hide_reason !== PREFERENCE_MODEL &&
        article.hide_reason !== FILTER_RULE;
      article.read = true;
      article.read_at = article.read_at || Date.now();
      article.history_cached = true;
      if (canAutoHide) {
        article.hidden = true;
        article.hide_on_open = true;
        article.hide_reason = HIDE_ON_OPEN;
      }
    } else if (type === 'read') {
      article.read = true;
      article.read_at = article.read_at || Date.now();
      article.history_cached = true;
    } else if (type === 'unread') {
      article.read = false;
      article.read_at = null;
      article.history_cached = false;
      if (
        (article.hide_on_open || article.hide_reason === HIDE_ON_OPEN) &&
        article.hide_reason !== MANUAL_HIDE &&
        article.hide_reason !== PREFERENCE_MODEL &&
        article.hide_reason !== FILTER_RULE &&
        article.hide_reason !== REJECTED &&
        !article.thumbs_down &&
        !article.rejected &&
        article.cleared_at == null
      ) {
        article.hidden = false;
        article.hide_on_open = false;
        article.hide_reason = null;
      }
    } else if (type === 'save') {
      article.saved = true;
    } else if (type === 'unsave') {
      article.saved = false;
      if (isHistoryEligible()) {
        article.history_cached = true;
      }
    } else if (type === 'hide') {
      article.hidden = true;
      article.hide_on_open = false;
      article.history_cached = false;
      article.hide_reason =
        article.thumbs_down || article.rejected ? REJECTED : MANUAL_HIDE;
    } else if (type === 'unhide' || type === 'restore') {
      article.hidden = false;
      article.thumbs_down = false;
      article.rejected = false;
      article.hide_on_open = false;
      article.hide_reason = null;
      if (!article.saved && isHistoryEligible()) {
        article.history_cached = true;
      }
    } else if (type === THUMBS_UP) {
      const wasRejected = Boolean(article.thumbs_down || article.rejected);
      if (wasRejected) {
        article.boosted = false;
      }
      article.thumbs_up = true;
      article.thumbs_down = false;
      article.rejected = false;
      if (wasRejected) {
        article.hidden = false;
        article.hide_reason = null;
      } else if (article.hide_reason === REJECTED) {
        article.hide_reason = article.hidden ? MANUAL_HIDE : null;
      }
      if (!article.saved && isHistoryEligible()) {
        article.history_cached = true;
      }
    } else if (type === 'unthumbs_up') {
      article.thumbs_up = false;
      article.boosted = false;
    } else if (type === 'boost') {
      article.thumbs_up = true;
      article.boosted = true;
      article.thumbs_down = false;
      article.rejected = false;
      article.hidden = false;
      article.hide_on_open = false;
      article.hide_reason = null;
      if (!article.saved && isHistoryEligible()) {
        article.history_cached = true;
      }
    } else if (type === THUMBS_DOWN) {
      article.thumbs_down = true;
      article.rejected = true;
      article.thumbs_up = false;
      article.boosted = false;
      article.hidden = true;
      article.hide_on_open = false;
      article.history_cached = false;
      article.hide_reason = REJECTED;
    } else if (type === READING_CHECKPOINT) {
      const checkpoint = options && options.checkpoint;
      if (!checkpoint) return;
      const incomingUpdatedAt =
        typeof checkpoint.updatedAt === 'number' &&
        isFiniteNum(checkpoint.updatedAt) &&
        checkpoint.updatedAt > 0
          ? Math.floor(checkpoint.updatedAt)
          : options &&
              typeof options.timestamp === 'number' &&
              isFiniteNum(options.timestamp) &&
              options.timestamp > 0
            ? Math.floor(options.timestamp)
            : Date.now();
      const existingUpdatedAt =
        typeof article.reading_checkpoint_updated_at === 'number' &&
        isFiniteNum(article.reading_checkpoint_updated_at)
          ? article.reading_checkpoint_updated_at
          : 0;
      if (existingUpdatedAt > incomingUpdatedAt) {
        return;
      }
      article.reading_progress_ratio = checkpoint.ratio;
      article.reading_checkpoint_heading_id = checkpoint.headingId;
      article.reading_checkpoint_heading_text = checkpoint.headingText;
      article.reading_checkpoint_updated_at = incomingUpdatedAt;
    }
    article.updatedAt = Date.now();
  }

  /**
   * @param {string} prefix
   * @returns {string}
   */
  function createId(prefix) {
    const uuid = globalThis.crypto?.randomUUID?.();
    return `${prefix}-${uuid || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
  }

  /**
   * @param {OfflineMutation} mutation
   * @param {OfflineMutationType} nextType
   * @returns {OfflineMutation}
   */
  function rewriteOfflineMutationType(mutation, nextType) {
    /** @type {OfflineMutation} */
    const rewritten = {
      ...mutation,
      type: nextType,
      dedupeKey: `${mutation.articleId}:${dedupeGroupForType(nextType)}`,
    };
    delete rewritten.hideOnOpen;
    delete rewritten.visibleArticleIds;
    delete rewritten.feedbackArticleIds;
    delete rewritten.clearedRejection;
    delete rewritten.cancelledOpen;
    return rewritten;
  }

  /**
   * @param {OfflineMutation} target
   * @param {OfflineMutation | undefined} source
   * @returns {OfflineMutation}
   */
  function withInheritedOfflineAuthBlock(target, source) {
    if (
      source?.state === 'blocked' &&
      source.blockedStatus === 401 &&
      target.state === 'pending'
    ) {
      return {
        ...target,
        state: 'blocked',
        blockedStatus: 401,
        lastError: source.lastError || 'Unauthorized',
      };
    }
    return target;
  }

  /**
   * @param {IDBDatabase | null | undefined} database
   * @param {string | null | undefined} scope
   * @param {CachedArticle | null | undefined} article
   * @param {OfflineMutationType} type
   * @param {{ hideOnOpen?: boolean, preActionRejected?: boolean, checkpoint?: OfflineReadingCheckpoint }} [options]
   * @returns {Promise<boolean>}
   */
  async function queueOfflineAction(database, scope, article, type, options) {
    if (!database || !scope || !article?.id) {
      return false;
    }
    const txOutcome = await withOutboxLock(scope, () =>
      runDatabaseTransaction(
        database,
        ['meta', 'articles', 'outbox'],
        'readwrite',
        (tx) => {
          let hasAuthBlock = false;
          let queued = false;
          const metaStore = tx.objectStore('meta');
          const articleStore = tx.objectStore('articles');
          const outboxStore = tx.objectStore('outbox');
          const seqKey = `outbox-sequence:${scope}`;
          const scopeReq =
            /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
              metaStore.get('active-scope')
            );

          scopeReq.onsuccess = () => {
            if (!isMetaScopeMatching(scopeReq.result, scope)) {
              if (activeScope === scope) activeScope = null;
              return;
            }
            const seqReq =
              /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
                metaStore.get(seqKey)
              );
            seqReq.onsuccess = () => {
              const allOutboxReq =
                /** @type {IDBRequest<OfflineMutation[]>} */ (
                  outboxStore.getAll()
                );
              allOutboxReq.onsuccess = () => {
                queued = true;
                const wasArticleRejected =
                  options?.preActionRejected !== undefined
                    ? Boolean(options.preActionRejected)
                    : Boolean(article.thumbs_down || article.rejected);
                const existing = (allOutboxReq.result || [])
                  .filter((item) => item.scope === scope)
                  .sort(compareMutations);
                const dedupeKey = `${article.id}:${dedupeGroupForType(type)}`;
                let absorbedIntoIndex = -1;
                for (let index = 0; index < existing.length; index += 1) {
                  const item = existing[index];
                  if (item.articleId !== article.id) continue;
                  if (
                    (type === 'read' && item.type === 'open') ||
                    (type === THUMBS_UP && item.type === 'boost') ||
                    (type === 'hide' && item.type === THUMBS_DOWN) ||
                    ((type === 'restore' || type === 'unhide') &&
                      item.type === 'boost')
                  ) {
                    absorbedIntoIndex = index;
                    break;
                  }
                }

                if (absorbedIntoIndex >= 0) {
                  /** @type {OfflineMutation | undefined} */
                  let authSource;
                  for (
                    let index = existing.length - 1;
                    index >= 0;
                    index -= 1
                  ) {
                    if (index === absorbedIntoIndex) continue;
                    const item = existing[index];
                    if (item.articleId !== article.id) continue;
                    if (
                      (type === 'restore' || type === 'unhide') &&
                      item.type === 'open'
                    ) {
                      if (
                        !authSource &&
                        item.state === 'blocked' &&
                        item.blockedStatus === 401
                      ) {
                        authSource = item;
                      }
                      if (item.hideOnOpen !== false) {
                        const updatedOpen = { ...item, hideOnOpen: false };
                        existing[index] = updatedOpen;
                        outboxStore.put(updatedOpen);
                      }
                      continue;
                    }
                    if (
                      item.dedupeKey === dedupeKey ||
                      supersedesOfflineType(type, item.type)
                    ) {
                      if (
                        !authSource &&
                        item.state === 'blocked' &&
                        item.blockedStatus === 401
                      ) {
                        authSource = item;
                      }
                      outboxStore.delete(item.id);
                      existing.splice(index, 1);
                      if (index < absorbedIntoIndex) {
                        absorbedIntoIndex -= 1;
                      }
                    }
                  }
                  const absorbed = existing[absorbedIntoIndex];
                  const nextAbsorbed = withInheritedOfflineAuthBlock(
                    absorbed,
                    authSource,
                  );
                  if (nextAbsorbed !== absorbed) {
                    existing[absorbedIntoIndex] = nextAbsorbed;
                    outboxStore.put(nextAbsorbed);
                  }
                  hasAuthBlock = existing.some(
                    (item) =>
                      item.state === 'blocked' &&
                      (item.blockedStatus === 401 ||
                        item.blockedStatus === 403),
                  );
                  applyActionToRecord(article, type, options);
                  articleStore.put(article);
                  return;
                }

                const hideGroupKey = `${article.id}:hide`;
                const thumbsUpGroupKey = `${article.id}:thumbs_up`;
                /** @type {OfflineMutation | undefined} */
                let previousAuthBlocked;
                let hasNewerHideGroup = false;
                let hasNewerThumbsUpGroup = false;
                let clearedRejection = type === THUMBS_UP && wasArticleRejected;
                let cancelledOpen = false;
                /** @type {number[]} */
                const rewrittenIndices = [];

                /** @param {number} removeIndex */
                const spliceExistingAt = (removeIndex) => {
                  existing.splice(removeIndex, 1);
                  for (let idx = 0; idx < rewrittenIndices.length; idx += 1) {
                    if (rewrittenIndices[idx] > removeIndex) {
                      rewrittenIndices[idx] -= 1;
                    }
                  }
                };

                for (let index = existing.length - 1; index >= 0; index -= 1) {
                  const item = existing[index];
                  if (item.articleId !== article.id) continue;
                  const itemIsHideGroup = item.dedupeKey === hideGroupKey;
                  const itemIsThumbsUpGroup =
                    item.dedupeKey === thumbsUpGroupKey;

                  if (
                    type === 'read' &&
                    item.type === 'unread' &&
                    !item.cancelledOpen
                  ) {
                    continue;
                  }
                  if (
                    type === 'unthumbs_up' &&
                    item.type === THUMBS_UP &&
                    !item.clearedRejection
                  ) {
                    if (
                      !previousAuthBlocked &&
                      item.state === 'blocked' &&
                      item.blockedStatus === 401
                    ) {
                      previousAuthBlocked = item;
                    }
                    hasNewerThumbsUpGroup = true;
                    continue;
                  }
                  if (
                    type === 'unthumbs_up' &&
                    (item.type === 'boost' ||
                      (item.type === THUMBS_UP && item.clearedRejection))
                  ) {
                    if (
                      !previousAuthBlocked &&
                      item.state === 'blocked' &&
                      item.blockedStatus === 401
                    ) {
                      previousAuthBlocked = item;
                    }
                    if (!hasNewerHideGroup) {
                      const rewritten = rewriteOfflineMutationType(
                        item,
                        'restore',
                      );
                      existing[index] = rewritten;
                      outboxStore.put(rewritten);
                      rewrittenIndices.push(index);
                      hasNewerHideGroup = true;
                    } else {
                      outboxStore.delete(item.id);
                      spliceExistingAt(index);
                    }
                    continue;
                  }
                  if (
                    (type === 'restore' || type === 'unhide') &&
                    item.type === THUMBS_DOWN
                  ) {
                    if (
                      !previousAuthBlocked &&
                      item.state === 'blocked' &&
                      item.blockedStatus === 401
                    ) {
                      previousAuthBlocked = item;
                    }
                    if (!hasNewerThumbsUpGroup) {
                      const rewritten = rewriteOfflineMutationType(
                        item,
                        'unthumbs_up',
                      );
                      existing[index] = rewritten;
                      outboxStore.put(rewritten);
                      rewrittenIndices.push(index);
                      hasNewerThumbsUpGroup = true;
                    } else {
                      outboxStore.delete(item.id);
                      spliceExistingAt(index);
                    }
                    continue;
                  }
                  if (
                    (type === 'hide' ||
                      type === 'unhide' ||
                      type === 'restore') &&
                    item.type === 'open'
                  ) {
                    if (
                      !previousAuthBlocked &&
                      item.state === 'blocked' &&
                      item.blockedStatus === 401
                    ) {
                      previousAuthBlocked = item;
                    }
                    if (item.hideOnOpen !== false) {
                      const rewritten = { ...item, hideOnOpen: false };
                      existing[index] = rewritten;
                      outboxStore.put(rewritten);
                    }
                    continue;
                  }
                  if (
                    type === 'hide' &&
                    (item.type === 'boost' ||
                      item.type === 'restore' ||
                      item.type === 'unhide')
                  ) {
                    if (itemIsHideGroup) hasNewerHideGroup = true;
                    if (itemIsThumbsUpGroup) hasNewerThumbsUpGroup = true;
                    continue;
                  }
                  if (
                    item.dedupeKey === dedupeKey ||
                    supersedesOfflineType(type, item.type)
                  ) {
                    if (
                      !previousAuthBlocked &&
                      item.state === 'blocked' &&
                      item.blockedStatus === 401
                    ) {
                      previousAuthBlocked = item;
                    }
                    if (type === THUMBS_UP && item.type === THUMBS_DOWN) {
                      clearedRejection = true;
                    }
                    if (type === 'unread' && item.type === 'open') {
                      cancelledOpen = true;
                    }
                    outboxStore.delete(item.id);
                    spliceExistingAt(index);
                    continue;
                  }
                  if (itemIsHideGroup) hasNewerHideGroup = true;
                  if (itemIsThumbsUpGroup) hasNewerThumbsUpGroup = true;
                }

                for (const rwIndex of rewrittenIndices) {
                  const currentRw = existing[rwIndex];
                  const nextRw = withInheritedOfflineAuthBlock(
                    currentRw,
                    previousAuthBlocked,
                  );
                  if (nextRw !== currentRw) {
                    existing[rwIndex] = nextRw;
                    outboxStore.put(nextRw);
                  }
                }

                const nextSeq =
                  Math.max(
                    Number((seqReq.result && seqReq.result.value) || 0),
                    0,
                    ...existing.map((item) => Number(item.sequence) || 0),
                  ) + 1;
                const now = Date.now();
                const inheritAuthBlock =
                  previousAuthBlocked?.state === 'blocked' &&
                  previousAuthBlocked.blockedStatus === 401;
                /** @type {OfflineMutation} */
                const mutation = {
                  id: createId('offline-mutation'),
                  idempotencyKey: createId('offline-idempotency'),
                  scope,
                  articleId: article.id,
                  type,
                  ...(type === 'open' &&
                  typeof options?.hideOnOpen === 'boolean'
                    ? { hideOnOpen: options.hideOnOpen }
                    : {}),
                  ...(type === READING_CHECKPOINT && options?.checkpoint
                    ? { checkpoint: options.checkpoint }
                    : {}),
                  ...(type === THUMBS_UP && clearedRejection
                    ? { clearedRejection: true }
                    : {}),
                  ...(type === 'unread' && cancelledOpen
                    ? { cancelledOpen: true }
                    : {}),
                  dedupeKey,
                  sequence: nextSeq,
                  queuedAt: now,
                  attempts: 0,
                  nextAttemptAt: now,
                  state: inheritAuthBlock ? 'blocked' : 'pending',
                  ...(inheritAuthBlock
                    ? {
                        blockedStatus: 401,
                        lastError:
                          previousAuthBlocked?.lastError || 'Unauthorized',
                      }
                    : {}),
                };
                hasAuthBlock =
                  inheritAuthBlock ||
                  existing.some(
                    (item) =>
                      item.state === 'blocked' &&
                      (item.blockedStatus === 401 ||
                        item.blockedStatus === 403),
                  );
                outboxStore.put(mutation);
                metaStore.put({ key: seqKey, value: nextSeq });
                applyActionToRecord(article, type, options);
                articleStore.put(article);
              };
            };
          };
          return () => ({ queued, hasAuthBlock });
        },
      ),
    );
    if (txOutcome.queued && !txOutcome.hasAuthBlock) {
      void requestOfflineSync(scope).then((delegated) => {
        if (!delegated && navigator.onLine !== false) {
          return replayOutboxDirectlyWithRollbackRecovery(database, scope).then(
            applyReplayResultStatus,
          );
        }
        return undefined;
      });
    } else if (
      txOutcome.queued &&
      txOutcome.hasAuthBlock &&
      navigator.onLine !== false &&
      !navigator.serviceWorker?.controller
    ) {
      void Promise.resolve()
        .then(() => replayOutboxDirectly(database, scope))
        .then(applyReplayResultStatus);
    }
    return txOutcome.queued;
  }

  /**
   * @param {unknown} value
   * @returns {value is OfflineHideReason}
   */
  function isValidOfflineHideReason(value) {
    return (
      value === PREFERENCE_MODEL ||
      value === FILTER_RULE ||
      value === MANUAL_HIDE ||
      value === REJECTED ||
      value === HIDE_ON_OPEN
    );
  }

  /**
   * @param {{
   *   hide_reason?: OfflineHideReason | string | null,
   *   hide_on_open?: boolean | number | null,
   *   thumbs_down?: boolean | number | null,
   *   rejected?: boolean | number | null,
   *   hidden?: boolean | number | null
   * }} article
   * @returns {OfflineHideReason | null}
   */
  function resolveOfflineHideReason(article) {
    if (!article.hidden && !article.thumbs_down && !article.rejected) {
      return null;
    }
    if (article.thumbs_down || article.rejected) {
      return REJECTED;
    }
    if (isValidOfflineHideReason(article.hide_reason)) {
      return article.hide_reason;
    }
    if (article.hide_on_open) {
      return HIDE_ON_OPEN;
    }
    return MANUAL_HIDE;
  }

  /**
   * @param {string} targetPathAndSearch
   */
  function replaceOfflineUrl(targetPathAndSearch) {
    const current = `${location.pathname}${location.search}`;
    if (targetPathAndSearch === current) return;
    const activeHistory =
      window.history || (typeof history !== 'undefined' ? history : null);
    if (activeHistory && typeof activeHistory.replaceState === 'function') {
      try {
        activeHistory.replaceState(null, '', targetPathAndSearch);
      } catch {
        // Ignore SecurityError in synthetic or sandboxed environments.
      }
    }
  }

  /**
   * @param {IDBDatabase} database
   * @param {string | null} scope
   * @param {CachedArticle} article
   * @param {() => void} onUpdated
   * @param {(sync: () => void) => void} [onSyncReady]
   * @returns {HTMLDivElement}
   */
  function createActionBar(database, scope, article, onUpdated, onSyncReady) {
    const bar = createEl('div');
    bar.className = 'actions';
    setAttr(bar, 'role', 'group');
    setAttr(bar, ARIA_LABEL, `Offline actions for ${article.title || 'story'}`);

    let actionPending = false;

    const readBtn = createEl('button');
    readBtn.type = 'button';
    setAttr(readBtn, DATA_ACTION, 'read');

    const saveBtn = createEl('button');
    saveBtn.type = 'button';
    setAttr(saveBtn, DATA_ACTION, 'save');

    const hideBtn = createEl('button');
    hideBtn.type = 'button';
    setAttr(hideBtn, DATA_ACTION, 'hide');

    const actionButtons = [readBtn, saveBtn, hideBtn];

    /**
     * @param {boolean} disabled
     */
    const setBarDisabled = (disabled) => {
      for (const button of actionButtons) {
        setOfflineAriaDisabled(button, disabled);
      }
    };

    const isArticleRestorable = () => {
      const hideReason = resolveOfflineHideReason(article);
      return (
        hideReason !== null &&
        (path === '/recovery' || hideReason !== HIDE_ON_OPEN)
      );
    };

    const syncActionLabels = () => {
      readBtn.textContent = article.read ? 'Mark unread' : 'Mark read';
      saveBtn.textContent = article.saved ? 'Unsave' : 'Save';
      hideBtn.textContent = isArticleRestorable() ? 'Restore' : 'Hide';
    };

    /**
     * @param {Event} event
     * @param {() => OfflineMutationType} resolveNextType
     */
    const handleActionClick = (event, resolveNextType) => {
      if (guardOfflineAriaDisabledClick(event) || actionPending) return;
      actionPending = true;
      setBarDisabled(true);
      const nextType = resolveNextType();
      void queueOfflineAction(database, scope, article, nextType)
        .then((queued) => {
          if (!queued) {
            if (status) {
              status.textContent = 'Could not queue the article action.';
            }
            return;
          }
          syncActionLabels();
          if (status) {
            status.textContent = 'Action queued for sync when online.';
          }
          onUpdated();
        })
        .catch((error) => {
          console.error('Failed to queue offline action', error);
          if (status) {
            status.textContent = 'Could not queue the article action.';
          }
        })
        .finally(() => {
          actionPending = false;
          setBarDisabled(false);
        });
    };

    syncActionLabels();
    onSyncReady?.(syncActionLabels);
    setBarDisabled(false);

    for (const button of actionButtons) {
      button.addEventListener('keydown', guardOfflineAriaDisabledKeydown);
    }

    readBtn.addEventListener('click', (event) => {
      handleActionClick(event, () => (article.read ? 'unread' : 'read'));
    });

    saveBtn.addEventListener('click', (event) => {
      handleActionClick(event, () => (article.saved ? 'unsave' : 'save'));
    });

    hideBtn.addEventListener('click', (event) => {
      handleActionClick(event, () =>
        isArticleRestorable() ? 'restore' : 'hide',
      );
    });

    bar.append(readBtn, saveBtn, hideBtn);
    return bar;
  }

  let path = window.location.pathname;
  const isLoginPath = path === '/login' || path.startsWith('/login/');
  const results = document.getElementById('results');
  const searchLabel = document.getElementById('search-label');
  const queryElement = document.getElementById('query');
  const query = queryElement instanceof HTMLInputElement ? queryElement : null;
  const recoveryControls = document.getElementById('recovery-controls');
  const recoveryQueryEl = document.getElementById('recovery-query');
  const recoveryQuery =
    recoveryQueryEl instanceof HTMLInputElement ? recoveryQueryEl : null;
  const recoveryFeedEl = document.getElementById('recovery-feed');
  const recoveryFeed =
    recoveryFeedEl && recoveryFeedEl.tagName === 'SELECT'
      ? /** @type {HTMLSelectElement} */ (recoveryFeedEl)
      : null;
  const recoveryReasons = document.getElementById('recovery-reasons');
  /** @type {Record<string, string | undefined>} */
  const titles = {
    '/saved': 'Saved articles',
    '/history': 'Reading history',
    '/digest': 'Offline digest',
    '/search': 'Search offline articles',
    '/recovery': 'Offline recovery',
    '/feeds': 'Feed subscription unavailable offline',
    '/highlights': 'Highlights unavailable offline',
    '/snoozed': 'Snoozed articles unavailable offline',
  };
  if (heading) {
    heading.textContent = isLoginPath
      ? 'Sign in unavailable offline'
      : path.startsWith('/articles/')
        ? 'Offline article'
        : titles[path] || 'Offline library';
  }

  /**
   * @param {string} attr
   * @param {string} statusText
   * @param {string} headingText
   * @param {string} messageText
   * @param {HTMLElement | null} [extra]
   */
  function renderOfflineNoticeCard(
    attr,
    statusText,
    headingText,
    messageText,
    extra,
  ) {
    if (searchLabel) searchLabel.hidden = true;
    if (status) status.textContent = statusText;
    if (!results) return;
    results.replaceChildren();

    const card = createEl('section');
    setAttr(card, attr, '');
    card.className = 'card';

    const title = createEl('h2');
    title.textContent = headingText;

    const message = createEl('p');
    message.textContent = messageText;

    const cachedNav = createEl('p');
    /** @type {Array<[string, string]>} */
    const cachedViews = [
      ['/', 'Stream'],
      ['/saved', 'Saved'],
      ['/digest', 'Briefing'],
      ['/history', 'History'],
    ];
    cachedViews.forEach(([href, label], index) => {
      if (index > 0) cachedNav.append(' · ');
      const viewLink = createEl('a');
      viewLink.href = href;
      viewLink.textContent = label;
      cachedNav.append(viewLink);
    });

    card.append(title, message);
    if (extra) card.append(extra);
    card.append(cachedNav);
    results.append(card);
  }

  function renderOfflineLoginNotice() {
    const returnHref = safeReturnTo(
      new URLSearchParams(location.search).get('returnTo'),
    );
    const actions = createEl('p');
    const backLink = createEl('a');
    backLink.href = returnHref;
    backLink.textContent =
      returnHref === '/'
        ? 'Return to cached stream'
        : `Return to cached view (${returnHref})`;
    actions.append(backLink);
    renderOfflineNoticeCard(
      'data-offline-login-notice',
      'Sign-in needs network access. Reconnect to sign in, or return to your cached views.',
      'Sign-in needs network access',
      'You are currently offline, so password verification and session sign-in cannot reach your server. Reconnect and reload to sign in, or browse your cached views below.',
      actions,
    );
  }

  function renderOfflineFeedsNotice() {
    const params = new URLSearchParams(location.search);
    const sharedTarget =
      ['subscribe', 'share_url', 'share_text', 'share_title']
        .map((key) => (params.get(key) || '').trim())
        .find(Boolean) || '';
    let shared = null;
    if (sharedTarget) {
      shared = createEl('p');
      setAttr(shared, 'data-offline-shared-link', '');
      shared.textContent = `Shared link: ${sharedTarget.slice(0, 2048)}`;
    }
    renderOfflineNoticeCard(
      'data-offline-feeds-notice',
      'Subscribing requires a connection. Reconnect and tap Reload online.',
      'Subscribing requires a connection',
      sharedTarget
        ? 'Shared link kept in this URL. Reconnect and tap Reload online.'
        : 'Feed management needs a connection. Reconnect or browse cached views.',
      shared,
    );
  }
  for (const link of document.querySelectorAll('nav a')) {
    if (
      link instanceof HTMLAnchorElement &&
      new URL(link.href, window.location.origin).pathname === path
    ) {
      setAttr(link, 'aria-current', 'page');
    }
  }

  /**
   * @param {{ id: string, title?: string | null }} article
   * @returns {HTMLAnchorElement}
   */
  function makeArticleLink(article) {
    const link = createEl('a');
    link.href = '/articles/' + encodeURIComponent(article.id);
    link.textContent = article.title || 'Untitled story';
    return link;
  }

  /**
   * @param {unknown} until
   * @param {number} now
   * @returns {boolean}
   */
  function isSnoozed(until, now) {
    return typeof until === 'number' && Number.isFinite(until) && until > now;
  }

  /**
   * @param {CachedArticle} article
   * @param {boolean} [allowHiddenGlobally]
   * @returns {boolean}
   */
  function isVisibleInFeed(article, allowHiddenGlobally) {
    if (article.cleared_at != null && !article.saved) return false;
    if (article.feed_enabled === false || article.feed_enabled === 0)
      return false;
    const now = Date.now();
    if (isSnoozed(article.snoozed_until, now)) return false;
    if (
      allowHiddenGlobally !== true &&
      (article.feed_hide_globally || isSnoozed(article.feed_snoozed_until, now))
    )
      return false;
    return !article.hidden && !article.thumbs_down && !article.rejected;
  }

  let articleListPaginationKey = '';
  let articleListVisibleLimit = OFFLINE_RESULTS_PAGE_SIZE;

  /**
   * @param {CachedArticle[]} articles
   * @param {IDBDatabase} database
   * @param {string | null} scope
   * @param {() => void} rerender
   * @param {string} [paginationKey]
   */
  function renderArticles(articles, database, scope, rerender, paginationKey) {
    if (!results) return;
    const resolvedKey = paginationKey ?? '';
    if (resolvedKey !== articleListPaginationKey) {
      articleListPaginationKey = resolvedKey;
      articleListVisibleLimit = OFFLINE_RESULTS_PAGE_SIZE;
    }

    const guard = createFocusGuard(results);
    const active = guard.hadFocus ? document.activeElement : null;
    const previousCards = guard.hadFocus
      ? Array.from(results.querySelectorAll('article'))
      : [];
    const previousIndex = active
      ? previousCards.findIndex((card) => isNodeWithin(card, active))
      : -1;
    const focusedCard =
      previousIndex >= 0 ? previousCards[previousIndex] : null;
    const focusedArticleId = focusedCard
      ? getAttr(focusedCard, DATA_ARTICLE_ID)
      : null;
    const focusedAction = active ? findActionName(active, results) : null;

    results.replaceChildren();
    if (!articles.length) {
      const empty = createEl('p');
      empty.tabIndex = -1;
      empty.textContent = 'No cached stories in this view.';
      results.append(empty);
      guard.restore([empty, heading]);
      return;
    }

    const visibleArticles = articles.slice(0, articleListVisibleLimit);
    const remainingCount = articles.length - visibleArticles.length;
    const fragment = document.createDocumentFragment();

    /** @type {HTMLElement[]} */
    const renderedCards = [];
    for (const article of visibleArticles) {
      const card = createEl('article');
      setAttr(card, DATA_ARTICLE_ID, article.id);
      const title = createEl('h2');
      title.append(makeArticleLink(article));
      card.append(title);
      if (article.feed_title) {
        const feed = createEl('p');
        feed.className = 'feed';
        feed.textContent = article.feed_title;
        card.append(feed);
      }
      const excerpt = createEl('p');
      excerpt.textContent = getCachedArticleExcerpt(article);
      card.append(excerpt);
      card.append(createActionBar(database, scope, article, rerender));
      fragment.append(card);
      renderedCards.push(card);
    }

    /** @type {HTMLButtonElement | null} */
    let showMoreBtn = null;
    if (remainingCount > 0) {
      const moreWrap = createEl('div');
      moreWrap.className = 'actions';
      showMoreBtn = createEl('button');
      showMoreBtn.type = 'button';
      setAttr(showMoreBtn, DATA_ACTION, 'show-more');
      showMoreBtn.textContent = `Show more (${remainingCount} remaining)`;
      showMoreBtn.addEventListener('click', () => {
        articleListVisibleLimit += OFFLINE_RESULTS_PAGE_SIZE;
        renderArticles(articles, database, scope, rerender, resolvedKey);
      });
      moreWrap.append(showMoreBtn);
      fragment.append(moreWrap);
    }

    results.append(fragment);

    if (guard.shouldRestore()) {
      if (focusedAction === 'show-more') {
        const firstNewCard = renderedCards[previousCards.length] || null;
        const lastCard = renderedCards[renderedCards.length - 1] || null;
        guard.restore([
          showMoreBtn,
          firstNewCard ? firstNewCard.querySelector('a') : null,
          lastCard ? lastCard.querySelector('a') : null,
          heading,
        ]);
        return;
      }
      const keptCard = findByAttribute(
        results,
        'article',
        DATA_ARTICLE_ID,
        focusedArticleId,
      );
      if (keptCard) {
        const matchingButton = findByAttribute(
          keptCard,
          'button',
          DATA_ACTION,
          focusedAction,
        );
        guard.restore([matchingButton, keptCard.querySelector('a'), heading]);
      } else {
        const neighborIndex =
          previousIndex >= 0
            ? Math.min(previousIndex, renderedCards.length - 1)
            : 0;
        const neighborCard = renderedCards[neighborIndex] || null;
        guard.restore([
          neighborCard ? neighborCard.querySelector('a') : null,
          heading,
        ]);
      }
    }
  }

  /**
   * @param {Element} el
   * @returns {boolean}
   */
  function hasOfflineNativeFocus(el) {
    const tag = el.tagName.toUpperCase();
    if (tag === 'A') {
      return Boolean((getAttr(el, 'href') || '').trim());
    }
    if (tag === 'SUMMARY') return true;
    if (
      tag === 'BUTTON' ||
      tag === 'INPUT' ||
      tag === 'SELECT' ||
      tag === 'TEXTAREA'
    ) {
      return !el.hasAttribute('disabled');
    }
    return false;
  }

  /**
   * @param {HTMLElement} target
   * @param {HTMLElement} container
   * @returns {HTMLElement}
   */
  function resolveOfflineAnchorFocusTarget(target, container) {
    /** @type {HTMLElement} */
    let focusEl = target;
    const isLinklessEmptyAnchor =
      target.tagName.toUpperCase() === 'A' &&
      !(getAttr(target, 'href') || '').trim() &&
      !(target.textContent || '').trim() &&
      !target.querySelector('img');
    if (isLinklessEmptyAnchor) {
      const headingOrSummary = target.closest(
        'h1, h2, h3, h4, h5, h6, summary',
      );
      if (
        headingOrSummary instanceof HTMLElement &&
        isNodeWithin(container, headingOrSummary)
      ) {
        focusEl = headingOrSummary;
      } else if (
        target.nextElementSibling instanceof HTMLElement &&
        isNodeWithin(container, target.nextElementSibling)
      ) {
        focusEl = target.nextElementSibling;
      } else if (
        target.parentElement instanceof HTMLElement &&
        isNodeWithin(container, target.parentElement)
      ) {
        focusEl = target.parentElement;
      }
    }
    if (
      focusEl.tabIndex < 0 &&
      !focusEl.hasAttribute('tabindex') &&
      !hasOfflineNativeFocus(focusEl)
    ) {
      setAttr(focusEl, 'tabindex', '-1');
    }
    return focusEl;
  }

  /**
   * @param {HTMLElement} container
   * @param {string | null | undefined} rawHref
   * @param {string | null | undefined} baseUrl
   * @param {boolean} smooth
   * @returns {boolean}
   */
  function scrollOfflineAnchor(container, rawHref, baseUrl, smooth) {
    const rawFragment = extractSameDocumentFragment(rawHref, baseUrl);
    if (!rawFragment || rawFragment.length > MAX_RAW_FRAGMENT_HREF_LENGTH) {
      return false;
    }
    let decoded = rawFragment;
    try {
      decoded = decodeURIComponent(rawFragment);
    } catch {
      // Keep raw fragment when percent-encoding is malformed.
    }
    /** @type {string[]} */
    const candidates = [];
    const directId = normalizeUserContentId(decoded);
    if (directId) candidates.push(directId);
    const slugId = normalizeUserContentId(slugifyHeadingText(decoded));
    if (slugId && !candidates.includes(slugId)) {
      candidates.push(slugId);
    }
    /** @type {Element | null} */
    let target = null;
    for (const candidateId of candidates) {
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(candidateId)
          : candidateId.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
      target = container.querySelector('#' + escaped);
      if (target) break;
    }
    if (!(target instanceof HTMLElement)) return false;
    let ancestor = target.parentElement;
    while (ancestor && ancestor !== container) {
      if (ancestor.tagName === 'DETAILS' && !ancestor.hasAttribute('open')) {
        setAttr(ancestor, 'open', '');
      }
      ancestor = ancestor.parentElement;
    }
    const focusEl = resolveOfflineAnchorFocusTarget(target, container);
    const prefersReduced = Boolean(
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    );
    focusEl.scrollIntoView({
      behavior: smooth && !prefersReduced ? 'smooth' : 'auto',
      block: 'start',
    });
    focusEl.focus({ preventScroll: true });
    return true;
  }

  const OFFLINE_SPEECH_RATE_KEY = 'feed-me-maybe:speech-rate';
  const OFFLINE_SPEECH_VOICE_KEY = 'feed-me-maybe:speech-voice';
  const OFFLINE_SPEECH_AUTO_ADVANCE_KEY = 'feed-me-maybe:speech-auto-advance';
  const OFFLINE_READER_QUEUE_KEY = 'feed-me-maybe:reader-queue';
  const OFFLINE_READING_PROGRESS_KEY = 'feed-me-maybe:reading-progress';
  const OFFLINE_READING_PROGRESS_MAX_ENTRIES = 200;
  const OFFLINE_READING_PROGRESS_DEBOUNCE_MS = 150;
  const OFFLINE_READING_CHECKPOINT_DEBOUNCE_MS = 1000;
  const OFFLINE_SAVED_READ_COMPLETION_RATIO = 0.95;

  /**
   * @typedef {{
   *   ratio: number,
   *   scrollTop: number,
   *   updatedAt: number
   * }} OfflineSavedReadingProgress
   */

  /**
   * @param {string} key
   * @returns {boolean}
   */
  function isOfflinePrototypeKey(key) {
    return key === '__proto__' || key === 'constructor' || key === 'prototype';
  }

  /**
   * @param {string | null | undefined} raw
   * @returns {Record<string, OfflineSavedReadingProgress>}
   */
  function parseOfflineReadingProgressRecord(raw) {
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {};
      }
      /** @type {Record<string, OfflineSavedReadingProgress>} */
      const clean = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (isOfflinePrototypeKey(key)) continue;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          clean[key] = /** @type {OfflineSavedReadingProgress} */ (value);
        }
      }
      return clean;
    } catch {
      return {};
    }
  }

  /**
   * @param {string} articleId
   * @returns {OfflineSavedReadingProgress | null}
   */
  function readOfflineReadingProgress(articleId) {
    if (!articleId || isOfflinePrototypeKey(articleId)) return null;
    try {
      const storage = getOfflineLocalStorage();
      if (!storage) return null;
      const map = parseOfflineReadingProgressRecord(
        storage.getItem(OFFLINE_READING_PROGRESS_KEY),
      );
      if (!Object.prototype.hasOwnProperty.call(map, articleId)) return null;
      const entry = map[articleId];
      if (!entry || typeof entry !== 'object') return null;
      const ratio =
        typeof entry.ratio === 'number' && isFiniteNum(entry.ratio)
          ? Math.min(1, Math.max(0, entry.ratio))
          : 0;
      const scrollTop =
        typeof entry.scrollTop === 'number' && isFiniteNum(entry.scrollTop)
          ? Math.max(0, Math.round(entry.scrollTop))
          : 0;
      const updatedAt =
        typeof entry.updatedAt === 'number' && isFiniteNum(entry.updatedAt)
          ? entry.updatedAt
          : 0;
      return { ratio, scrollTop, updatedAt };
    } catch {
      return null;
    }
  }

  /**
   * @param {string} articleId
   * @param {OfflineSavedReadingProgress} entry
   */
  function writeOfflineReadingProgressEntry(articleId, entry) {
    if (!articleId || isOfflinePrototypeKey(articleId)) return;
    try {
      const storage = getOfflineLocalStorage();
      if (!storage) return;
      const map = parseOfflineReadingProgressRecord(
        storage.getItem(OFFLINE_READING_PROGRESS_KEY),
      );
      map[articleId] = entry;
      const entries = Object.entries(map);
      /** @type {Record<string, OfflineSavedReadingProgress>} */
      const trimmed =
        entries.length > OFFLINE_READING_PROGRESS_MAX_ENTRIES
          ? Object.fromEntries(
              entries
                .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
                .slice(0, OFFLINE_READING_PROGRESS_MAX_ENTRIES),
            )
          : map;
      storage.setItem(OFFLINE_READING_PROGRESS_KEY, JSON.stringify(trimmed));
    } catch {
      // Storage quota or privacy mode must not break scrolling.
    }
  }

  /**
   * @returns {{ scrollTop: number, maxScroll: number }}
   */
  function getOfflineWindowScrollMetrics() {
    try {
      const docEl = document.documentElement;
      const docBody = document.body;
      const rawScrollTop =
        typeof window.scrollY === 'number' && isFiniteNum(window.scrollY)
          ? window.scrollY
          : typeof docEl?.scrollTop === 'number' && isFiniteNum(docEl.scrollTop)
            ? docEl.scrollTop
            : 0;
      const scrollHeight = Math.max(
        docEl?.scrollHeight || 0,
        docBody?.scrollHeight || 0,
      );
      const viewportHeight =
        typeof window.innerHeight === 'number' &&
        isFiniteNum(window.innerHeight) &&
        window.innerHeight > 0
          ? window.innerHeight
          : docEl?.clientHeight || 0;
      return {
        scrollTop: Math.max(0, rawScrollTop),
        maxScroll: Math.max(0, scrollHeight - viewportHeight),
      };
    } catch {
      return { scrollTop: 0, maxScroll: 0 };
    }
  }

  /**
   * @param {number} top
   */
  function scrollOfflineWindowTo(top) {
    const safeTop = isFiniteNum(top) ? Math.max(0, Math.round(top)) : 0;
    try {
      if (typeof window.scrollTo === 'function') {
        try {
          window.scrollTo({ top: safeTop, behavior: 'auto' });
        } catch {
          window.scrollTo(0, safeTop);
        }
      }
      if (
        document.documentElement &&
        typeof window.scrollY === 'number' &&
        window.scrollY !== safeTop
      ) {
        document.documentElement.scrollTop = safeTop;
      }
    } catch {
      // Ignore restricted scroll API errors.
    }
  }
  const OFFLINE_MIN_SPEECH_RATE = 0.75;
  const OFFLINE_MAX_SPEECH_RATE = 2;
  const OFFLINE_SPEECH_RATE_STEP = 0.25;
  const OFFLINE_DEFAULT_SPEECH_RATE = 1;
  const OFFLINE_MAX_SPEECH_CHUNK_LENGTH = 1800;

  const OFFLINE_SPEECH_SKIPPED_TAGS = new Set([
    'audio',
    'button',
    'canvas',
    'embed',
    'hr',
    'iframe',
    'img',
    'input',
    'math',
    'noscript',
    'object',
    'picture',
    'pre',
    'script',
    'select',
    'source',
    'style',
    'svg',
    'table',
    'template',
    'textarea',
    'video',
  ]);

  const OFFLINE_SPEECH_BLOCK_TAGS = new Set([
    'article',
    'aside',
    'blockquote',
    'dd',
    'details',
    'div',
    'dl',
    'dt',
    'figcaption',
    'figure',
    'footer',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'header',
    'li',
    'main',
    'nav',
    'ol',
    'p',
    'section',
    'summary',
    'ul',
  ]);

  /**
   * @typedef {{
   *   index: number,
   *   text: string,
   *   element: HTMLElement | null,
   *   isTitle: boolean
   * }} OfflineSpeechBlock
   */

  /**
   * @typedef {{
   *   id: string,
   *   level: number,
   *   text: string
   * }} OfflineOutlineHeading
   */

  /** @type {(() => void) | null} */
  let activeOfflineReaderCleanup = null;

  function cleanupOfflineReaderController() {
    if (activeOfflineReaderCleanup) {
      const fn = activeOfflineReaderCleanup;
      activeOfflineReaderCleanup = null;
      fn();
    }
  }

  window.addEventListener('pagehide', () => {
    cleanupOfflineReaderController();
  });

  /**
   * @returns {Storage | null}
   */
  function getOfflineLocalStorage() {
    try {
      if (
        typeof window !== 'undefined' &&
        'localStorage' in window &&
        window.localStorage
      ) {
        return window.localStorage;
      }
      return 'localStorage' in globalThis && globalThis.localStorage
        ? globalThis.localStorage
        : null;
    } catch {
      return null;
    }
  }

  const OFFLINE_TYPOGRAPHY_KEY = 'feed-me-maybe:reader-typography';
  const OFFLINE_LEGACY_SCALE_KEY = 'feed-me-maybe:reader-scale';
  /** @type {Record<string, string>} */
  const OFFLINE_FONT_STACKS = {
    sans: 'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    serif: 'ui-serif, Georgia, Cambria, "Times New Roman", Times, serif',
    mono: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
  };
  /** @type {Record<string, string>} */
  const OFFLINE_LINE_HEIGHTS = {
    compact: '1.5',
    default: '1.75',
    relaxed: '2',
  };
  /** @type {Record<string, string>} */
  const OFFLINE_COL_WIDTHS = {
    narrow: '40rem',
    medium: '48rem',
    wide: '56rem',
  };
  const themeAttribute = 'data-reader-surface-theme';
  /**
   * @param {Record<string, string>} choices
   * @param {unknown} value
   * @param {string} fallback
   */
  function typographyChoice(choices, value, fallback) {
    return choices[
      typeof value === 'string' && Object.hasOwn(choices, value)
        ? value
        : fallback
    ];
  }

  /**
   * @param {unknown} value
   * @returns {number | null}
   */
  function parseOfflineScale(value) {
    const n =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim() !== ''
          ? Number(value)
          : NaN;
    return isFiniteNum(n) && n > 0
      ? Math.round(Math.max(0.85, Math.min(1.5, n)) * 100) / 100
      : null;
  }

  /**
   * @param {HTMLElement} bodyEl
   * @returns {{ hideImages: boolean }}
   */
  function applyOfflineReaderTypography(bodyEl) {
    const store = getOfflineLocalStorage();
    /** @type {Record<string, unknown> | null} */
    let rec = null;
    /** @type {number | null} */
    let scale = null;
    if (store) {
      try {
        const raw = store.getItem(OFFLINE_TYPOGRAPHY_KEY);
        if (raw && raw.trim()) {
          /** @type {unknown} */
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            rec = /** @type {Record<string, unknown>} */ (parsed);
            scale = parseOfflineScale(rec.fontScale);
          }
        }
      } catch {
        // Fall back to legacy reader-scale key or defaults when storage is invalid/unavailable.
      }
      if (scale === null) {
        try {
          scale = parseOfflineScale(store.getItem(OFFLINE_LEGACY_SCALE_KEY));
        } catch {
          // Ignore unavailable storage.
        }
      }
    }
    const fam = typographyChoice(OFFLINE_FONT_STACKS, rec?.fontFamily, 'sans');
    const lh = typographyChoice(
      OFFLINE_LINE_HEIGHTS,
      rec?.lineSpacing,
      'default',
    );
    const width = typographyChoice(
      OFFLINE_COL_WIDTHS,
      rec?.columnWidth,
      'wide',
    );
    const theme = rec?.surfaceTheme;
    const hideImages = rec?.hideImages === true;
    document.documentElement?.setAttribute(
      themeAttribute,
      theme === 'light' || theme === 'sepia' || theme === 'high-contrast'
        ? theme
        : 'dark',
    );
    if (hideImages) {
      setAttr(bodyEl, 'data-hide-images', 'true');
    } else {
      bodyEl.removeAttribute('data-hide-images');
    }
    const style = bodyEl.style;
    style.setProperty('--reader-font-scale', String(scale ?? 1));
    style.setProperty('--reader-font-family', fam);
    style.setProperty('--reader-line-height', lh);
    if (document.body && document.body.style) {
      document.body.style.setProperty('--reader-max-width', width);
    }
    return { hideImages };
  }

  /**
   * @returns {Storage | null}
   */
  function getOfflineSessionStorage() {
    try {
      if (
        typeof window !== 'undefined' &&
        'sessionStorage' in window &&
        window.sessionStorage
      ) {
        return window.sessionStorage;
      }
      return 'sessionStorage' in globalThis && globalThis.sessionStorage
        ? globalThis.sessionStorage
        : null;
    } catch {
      return null;
    }
  }

  /**
   * @param {number} value
   * @returns {number}
   */
  function clampOfflineSpeechRate(value) {
    if (!isFiniteNum(value) || value <= 0) {
      return OFFLINE_DEFAULT_SPEECH_RATE;
    }
    const clamped = Math.max(
      OFFLINE_MIN_SPEECH_RATE,
      Math.min(OFFLINE_MAX_SPEECH_RATE, value),
    );
    return Number(clamped.toFixed(2));
  }

  /**
   * @param {number} rate
   * @returns {string}
   */
  function formatOfflineSpeechRate(rate) {
    const normalized = clampOfflineSpeechRate(rate);
    return `${Number(normalized.toFixed(2))}x`;
  }

  /**
   * @returns {number}
   */
  function readOfflineSpeechRate() {
    const store = getOfflineLocalStorage();
    if (!store) return OFFLINE_DEFAULT_SPEECH_RATE;
    try {
      const raw = store.getItem(OFFLINE_SPEECH_RATE_KEY);
      if (!raw || !raw.trim()) return OFFLINE_DEFAULT_SPEECH_RATE;
      const parsed = Number(raw);
      return clampOfflineSpeechRate(parsed);
    } catch {
      return OFFLINE_DEFAULT_SPEECH_RATE;
    }
  }

  /**
   * @param {number} rate
   */
  function writeOfflineSpeechRate(rate) {
    const store = getOfflineLocalStorage();
    if (!store) return;
    try {
      store.setItem(
        OFFLINE_SPEECH_RATE_KEY,
        String(clampOfflineSpeechRate(rate)),
      );
    } catch {
      // Ignore storage quota or privacy errors.
    }
  }

  /**
   * @returns {string}
   */
  function readOfflineSpeechVoice() {
    const store = getOfflineLocalStorage();
    if (!store) return '';
    try {
      const raw = store.getItem(OFFLINE_SPEECH_VOICE_KEY);
      if (!raw) return '';
      const trimmed = raw.trim();
      return trimmed.length <= 512 ? trimmed : '';
    } catch {
      return '';
    }
  }

  /**
   * @param {string} voiceURI
   */
  function writeOfflineSpeechVoice(voiceURI) {
    const store = getOfflineLocalStorage();
    if (!store) return;
    try {
      const trimmed = voiceURI.trim();
      if (!trimmed) {
        store.removeItem(OFFLINE_SPEECH_VOICE_KEY);
      } else if (trimmed.length <= 512) {
        store.setItem(OFFLINE_SPEECH_VOICE_KEY, trimmed);
      }
    } catch {
      // Ignore storage quota or privacy errors.
    }
  }

  /**
   * @returns {boolean}
   */
  function readOfflineSpeechAutoAdvance() {
    const store = getOfflineLocalStorage();
    if (!store) return false;
    try {
      const raw = store.getItem(OFFLINE_SPEECH_AUTO_ADVANCE_KEY);
      if (!raw) return false;
      const normalized = raw.trim().toLowerCase();
      return normalized === 'true' || normalized === '1';
    } catch {
      return false;
    }
  }

  /**
   * @param {boolean} enabled
   */
  function writeOfflineSpeechAutoAdvance(enabled) {
    const store = getOfflineLocalStorage();
    if (!store) return;
    try {
      store.setItem(
        OFFLINE_SPEECH_AUTO_ADVANCE_KEY,
        enabled ? 'true' : 'false',
      );
    } catch {
      // Ignore storage quota or privacy errors.
    }
  }

  const OFFLINE_IMAGE_EXTENSION_RE =
    /\.(?:apng|avif|bmp|gif|heic|heif|ico|jfif|jpe?g|png|svg|tiff?|webp)$/i;
  const OFFLINE_IMAGE_FORMAT_PARAM_RE =
    /^(?:apng|avif|bmp|gif|heic|heif|jfif|jpe?g|png|svg|tiff?|webp)$/i;
  const OFFLINE_CDN_SIZING_QUERY_PARAMS = new Set([
    'ar',
    'aspect',
    'auto',
    'bg',
    'blur',
    'ch',
    'crop',
    'cs',
    'cw',
    'dpr',
    'fit',
    'fm',
    'format',
    'gravity',
    'h',
    'height',
    'ixlib',
    'lossless',
    'max-h',
    'max-height',
    'max-w',
    'max-width',
    'max_h',
    'max_height',
    'max_w',
    'max_width',
    'maxh',
    'maxheight',
    'maxw',
    'maxwidth',
    'mh',
    'min-h',
    'min-height',
    'min-w',
    'min-width',
    'min_h',
    'min_height',
    'min_w',
    'min_width',
    'minh',
    'minheight',
    'minw',
    'minwidth',
    'mw',
    'orient',
    'pad',
    'progressive',
    'q',
    'ql',
    'quality',
    'resize',
    'scale',
    'sharp',
    'sh',
    'size',
    'strip',
    'sw',
    'sz',
    'trim',
    'upscale',
    'w',
    'width',
    'zoom',
  ]);

  /**
   * @param {string} url
   * @returns {boolean}
   */
  function isOfflineImageTargetUrl(url) {
    try {
      const parsed = new URL(url, 'https://example.invalid');
      let pathname = parsed.pathname;
      try {
        pathname = decodeURIComponent(pathname);
      } catch {
        // Keep raw pathname when percent-encoding is malformed.
      }
      if (OFFLINE_IMAGE_EXTENSION_RE.test(pathname)) {
        return true;
      }
      const formatParam =
        parsed.searchParams.get('format') || parsed.searchParams.get('fm');
      if (
        formatParam &&
        OFFLINE_IMAGE_FORMAT_PARAM_RE.test(formatParam.trim())
      ) {
        return true;
      }
      return false;
    } catch {
      const withoutQuery = url.split(/[?#]/, 1)[0] || '';
      return OFFLINE_IMAGE_EXTENSION_RE.test(withoutQuery);
    }
  }

  /**
   * @returns {string[]}
   */
  function readOfflineQueueIds() {
    const store = getOfflineSessionStorage();
    if (!store) return [];
    try {
      const raw = store.getItem(OFFLINE_READER_QUEUE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.ids)) {
        return [];
      }
      return parsed.ids.filter(
        /** @param {unknown} item @returns {item is string} */ (item) =>
          typeof item === 'string' && item.length > 0,
      );
    } catch {
      return [];
    }
  }

  /**
   * @returns {(new (text?: string) => SpeechSynthesisUtterance) | null}
   */
  function getOfflineUtteranceConstructor() {
    if (
      typeof window !== 'undefined' &&
      'SpeechSynthesisUtterance' in window &&
      typeof window.SpeechSynthesisUtterance === 'function'
    ) {
      return /** @type {new (text?: string) => SpeechSynthesisUtterance} */ (
        window.SpeechSynthesisUtterance
      );
    }
    if (
      'SpeechSynthesisUtterance' in globalThis &&
      typeof globalThis.SpeechSynthesisUtterance === 'function'
    ) {
      return globalThis.SpeechSynthesisUtterance;
    }
    return null;
  }

  /**
   * @returns {SpeechSynthesis | null}
   */
  function getOfflineSpeechSynthesis() {
    if (
      typeof window === 'undefined' ||
      !('speechSynthesis' in window) ||
      !getOfflineUtteranceConstructor() ||
      !window.speechSynthesis
    ) {
      return null;
    }
    return window.speechSynthesis;
  }

  /**
   * @param {SpeechSynthesis | null} synth
   * @returns {SpeechSynthesisVoice[]}
   */
  function getOfflineSpeechVoices(synth) {
    if (!synth || typeof synth.getVoices !== 'function') return [];
    try {
      const rawVoices = synth.getVoices();
      if (!Array.isArray(rawVoices)) return [];
      /** @type {Set<string>} */
      const seen = new Set();
      /** @type {SpeechSynthesisVoice[]} */
      const result = [];
      for (const voice of rawVoices) {
        if (!voice || typeof voice.name !== 'string') continue;
        const key = (
          voice.voiceURI || `${voice.name}:${voice.lang || ''}`
        ).trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        result.push(voice);
      }
      return result;
    } catch {
      return [];
    }
  }

  /**
   * @param {string | null | undefined} lang
   * @returns {string}
   */
  function normalizeOfflineLangTag(lang) {
    if (!lang) return '';
    const cleaned = String(lang).trim().replace(/_/g, '-');
    if (!cleaned) return '';
    const parts = cleaned.split('-').filter(Boolean);
    if (parts.length === 0) return '';
    return parts
      .map((part, idx) => {
        if (idx === 0) return part.toLowerCase();
        if (part.length === 2 || /^\d{3}$/.test(part)) {
          return part.toUpperCase();
        }
        if (part.length === 4) {
          return part[0].toUpperCase() + part.slice(1).toLowerCase();
        }
        return part.toLowerCase();
      })
      .join('-');
  }

  /**
   * @param {string | null | undefined} lang
   * @returns {string}
   */
  function getOfflinePrimaryLang(lang) {
    const normalized = normalizeOfflineLangTag(lang);
    if (!normalized) return '';
    return normalized.split('-')[0]?.toLowerCase() || '';
  }

  /**
   * @param {string} langTag
   * @returns {string}
   */
  function formatOfflineLanguageLabel(langTag) {
    const normalized = normalizeOfflineLangTag(langTag);
    if (!normalized) return 'System default';
    try {
      if (
        typeof Intl !== 'undefined' &&
        typeof Intl.DisplayNames === 'function'
      ) {
        const uiLang =
          normalizeOfflineLangTag(
            (typeof document !== 'undefined' &&
              document.documentElement?.lang) ||
              (typeof navigator !== 'undefined' ? navigator.language : 'en'),
          ) || 'en';
        const display = new Intl.DisplayNames([uiLang], { type: 'language' });
        const label = display.of(normalized);
        if (label && label.trim()) {
          return `${label} (${normalized})`;
        }
      }
    } catch {
      // Fall back to normalized BCP-47 tag.
    }
    return normalized;
  }

  /**
   * @param {SpeechSynthesisVoice[]} voices
   * @returns {{ lang: string, label: string, voices: SpeechSynthesisVoice[] }[]}
   */
  function groupOfflineVoicesByLanguage(voices) {
    /** @type {Map<string, SpeechSynthesisVoice[]>} */
    const map = new Map();
    for (const voice of voices) {
      const tag = normalizeOfflineLangTag(voice.lang) || 'und';
      const bucket = map.get(tag);
      if (bucket) {
        bucket.push(voice);
      } else {
        map.set(tag, [voice]);
      }
    }
    const uiPrimary = getOfflinePrimaryLang(
      (typeof document !== 'undefined' && document.documentElement?.lang) ||
        (typeof navigator !== 'undefined' ? navigator.language : ''),
    );
    const groups = Array.from(map.entries()).map(([lang, list]) => ({
      lang,
      label:
        lang === 'und' ? 'System default' : formatOfflineLanguageLabel(lang),
      voices: [...list].sort(
        (a, b) =>
          Number(Boolean(b.default)) - Number(Boolean(a.default)) ||
          a.name.localeCompare(b.name),
      ),
    }));
    groups.sort((a, b) => {
      const aPrimary = getOfflinePrimaryLang(a.lang);
      const bPrimary = getOfflinePrimaryLang(b.lang);
      const aMatchesUi = Boolean(uiPrimary && aPrimary === uiPrimary);
      const bMatchesUi = Boolean(uiPrimary && bPrimary === uiPrimary);
      if (aMatchesUi !== bMatchesUi) return aMatchesUi ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
    return groups;
  }

  /**
   * @param {SpeechSynthesisVoice[]} voices
   * @param {string} preferredVoiceURI
   * @param {string | null | undefined} blockLang
   * @param {string | null | undefined} articleLang
   * @returns {{ voice: SpeechSynthesisVoice | null, lang: string }}
   */
  function resolveOfflineSpeechVoice(
    voices,
    preferredVoiceURI,
    blockLang,
    articleLang,
  ) {
    const docLang =
      typeof document !== 'undefined' ? document.documentElement?.lang : '';
    const navLang = typeof navigator !== 'undefined' ? navigator.language : '';
    const candidateLangs = [blockLang, articleLang, docLang, navLang]
      .map((item) => normalizeOfflineLangTag(item))
      .filter(Boolean);
    const fallbackLang = candidateLangs[0] || '';

    if (voices.length === 0) {
      return { voice: null, lang: fallbackLang };
    }

    const trimmedUri = preferredVoiceURI.trim();
    if (trimmedUri) {
      const direct = voices.find(
        (v) => v.voiceURI === trimmedUri || v.name === trimmedUri,
      );
      if (direct) {
        return {
          voice: direct,
          lang: normalizeOfflineLangTag(direct.lang) || fallbackLang,
        };
      }
    }

    for (const candidate of candidateLangs) {
      const lower = candidate.toLowerCase();
      const exactMatches = voices.filter(
        (v) => normalizeOfflineLangTag(v.lang).toLowerCase() === lower,
      );
      if (exactMatches.length > 0) {
        const picked =
          exactMatches.find((v) => v.default) ||
          exactMatches.find((v) => v.localService) ||
          exactMatches[0];
        return {
          voice: picked,
          lang: normalizeOfflineLangTag(picked.lang) || candidate,
        };
      }
      const primary = getOfflinePrimaryLang(candidate);
      if (primary) {
        const primaryMatches = voices.filter(
          (v) => getOfflinePrimaryLang(v.lang) === primary,
        );
        if (primaryMatches.length > 0) {
          const picked =
            primaryMatches.find((v) => v.default) ||
            primaryMatches.find((v) => v.localService) ||
            primaryMatches[0];
          return {
            voice: picked,
            lang: normalizeOfflineLangTag(picked.lang) || candidate,
          };
        }
      }
    }

    const defaultVoice = voices.find((v) => v.default) || voices[0] || null;
    return {
      voice: defaultVoice,
      lang:
        (defaultVoice ? normalizeOfflineLangTag(defaultVoice.lang) : '') ||
        fallbackLang,
    };
  }

  /**
   * @param {HTMLElement | null} element
   * @param {HTMLElement | null} boundary
   * @returns {string}
   */
  function findNearestElementLang(element, boundary) {
    /** @type {HTMLElement | null} */
    let current = element;
    while (current) {
      const lang = (getAttr(current, 'lang') || '').trim();
      if (lang) return lang;
      if (current === boundary) break;
      current = current.parentElement;
    }
    return '';
  }

  /**
   * @param {Element} el
   * @returns {boolean}
   */
  function isSkippedOfflineSpeechElement(el) {
    const tag = el.tagName.toLowerCase();
    if (OFFLINE_SPEECH_SKIPPED_TAGS.has(tag)) return true;
    if (el.hasAttribute('hidden') || el.hasAttribute('data-tts-ignore')) {
      return true;
    }
    if ((getAttr(el, 'aria-hidden') || '').trim().toLowerCase() === 'true') {
      return true;
    }
    if (tag === 'a') {
      const href = (getAttr(el, 'href') || '').trim();
      const text = (el.textContent || '').trim();
      if (/^#(?:user-content-)?fnref/i.test(href)) return true;
      if (/^(?:\u21a9[\ufe0e\ufe0f]?)+$/u.test(text)) return true;
    }
    return false;
  }

  /**
   * @param {string} raw
   * @returns {string}
   */
  function normalizeOfflineSpeechText(raw) {
    return raw
      .replace(/\u21a9[\ufe0e\ufe0f]?/gu, '')
      .replace(/\s+/gu, ' ')
      .trim();
  }

  /**
   * @param {string} rawText
   * @returns {string[]}
   */
  function splitOfflineSpeechChunks(rawText) {
    const normalized = normalizeOfflineSpeechText(rawText);
    if (!normalized) return [];
    const hardLimit = OFFLINE_MAX_SPEECH_CHUNK_LENGTH - 1;
    if (normalized.length <= hardLimit) return [normalized];

    const sentenceMatches = normalized.match(
      /[^.!?。！？]+(?:[.!?。！？]+['"”’)\]]*)?\s*/gu,
    );
    const sentences = sentenceMatches
      ? sentenceMatches.map((part) => part.trim()).filter(Boolean)
      : [normalized];
    /** @type {string[]} */
    const chunks = [];
    let current = '';
    for (const sentence of sentences) {
      if (sentence.length > hardLimit) {
        if (current) {
          chunks.push(current);
          current = '';
        }
        const words = sentence.split(/\s+/u).filter(Boolean);
        let wordChunk = '';
        for (const word of words) {
          if (word.length > hardLimit) {
            if (wordChunk) {
              chunks.push(wordChunk);
              wordChunk = '';
            }
            for (let i = 0; i < word.length; i += hardLimit) {
              chunks.push(word.slice(i, i + hardLimit));
            }
            continue;
          }
          const nextCandidate = wordChunk ? `${wordChunk} ${word}` : word;
          if (nextCandidate.length <= hardLimit) {
            wordChunk = nextCandidate;
          } else {
            if (wordChunk) chunks.push(wordChunk);
            wordChunk = word;
          }
        }
        if (wordChunk) chunks.push(wordChunk);
        continue;
      }
      const candidate = current ? `${current} ${sentence}` : sentence;
      if (candidate.length <= hardLimit) {
        current = candidate;
      } else {
        if (current) chunks.push(current);
        current = sentence;
      }
    }
    if (current) chunks.push(current);
    return chunks;
  }

  /**
   * @param {Node} node
   * @returns {string}
   */
  function collectOfflineSpeechInlineText(node) {
    if (node.nodeType === 3) {
      return node.nodeValue || '';
    }
    if (!isElementNode(node)) return '';
    if (isSkippedOfflineSpeechElement(node)) return '';
    if (node.tagName.toLowerCase() === 'br') return ' ';
    let out = '';
    for (const child of Array.from(node.childNodes)) {
      out += collectOfflineSpeechInlineText(child);
    }
    return out;
  }

  /**
   * @param {HTMLElement} contentRoot
   * @param {string | null | undefined} title
   * @param {HTMLElement | null} titleElement
   * @returns {OfflineSpeechBlock[]}
   */
  function extractOfflineSpeechBlocks(contentRoot, title, titleElement) {
    /** @type {OfflineSpeechBlock[]} */
    const blocks = [];
    /**
     * @param {string} rawText
     * @param {HTMLElement | null} element
     * @param {boolean} isTitle
     */
    const pushChunks = (rawText, element, isTitle) => {
      for (const chunk of splitOfflineSpeechChunks(rawText)) {
        blocks.push({
          index: blocks.length,
          text: chunk,
          element,
          isTitle,
        });
      }
    };

    if (title) {
      const cleanTitle = normalizeOfflineSpeechText(title);
      if (cleanTitle) {
        pushChunks(cleanTitle, titleElement, true);
      }
    }

    /**
     * @param {ParentNode} parent
     * @param {HTMLElement | null} fallbackEl
     */
    const walk = (parent, fallbackEl) => {
      /** @type {ChildNode[]} */
      let inlineRun = [];
      const flush = () => {
        if (inlineRun.length === 0) return;
        const run = inlineRun;
        inlineRun = [];
        let raw = '';
        for (const item of run) {
          raw += collectOfflineSpeechInlineText(item);
        }
        const clean = normalizeOfflineSpeechText(raw);
        if (!clean) return;
        let targetEl = fallbackEl;
        if (!targetEl || targetEl === contentRoot) {
          const firstEl = run.find(
            /** @param {ChildNode} n @returns {n is HTMLElement} */ (n) =>
              n instanceof HTMLElement,
          );
          if (firstEl) targetEl = firstEl;
        }
        pushChunks(clean, targetEl, false);
      };

      for (const child of Array.from(parent.childNodes)) {
        if (isElementNode(child)) {
          if (isSkippedOfflineSpeechElement(child)) {
            const skippedTag = child.tagName.toLowerCase();
            if (
              skippedTag === 'pre' ||
              skippedTag === 'table' ||
              skippedTag === 'hr' ||
              OFFLINE_SPEECH_BLOCK_TAGS.has(skippedTag)
            ) {
              flush();
            }
            continue;
          }
          const tag = child.tagName.toLowerCase();
          if (OFFLINE_SPEECH_BLOCK_TAGS.has(tag)) {
            flush();
            if (child instanceof HTMLElement) {
              walk(child, child);
            }
            continue;
          }
        }
        inlineRun.push(child);
      }
      flush();
    };

    walk(contentRoot, contentRoot);
    return blocks;
  }

  /**
   * @param {OfflineSpeechBlock[]} blocks
   * @param {Element | null} target
   * @param {HTMLElement} contentRoot
   * @returns {number}
   */
  function findOfflineClickedSpeechBlockIndex(blocks, target, contentRoot) {
    if (!target || blocks.length === 0) return -1;
    try {
      if (typeof window.getSelection === 'function') {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && String(sel).trim().length > 0) {
          return -1;
        }
      }
    } catch {
      // Ignore selection inspection errors.
    }

    if (!isNodeWithin(contentRoot, target)) return -1;
    if (
      target.closest(
        'a[href], button, summary, input, select, textarea, label, audio, video, iframe, pre, table, nav, [role="button"], [role="link"], [data-offline-outline]',
      )
    ) {
      return -1;
    }

    /** @type {Element | null} */
    let current = target;
    while (current && isNodeWithin(contentRoot, current)) {
      const idx = blocks.findIndex(
        (block) => !block.isTitle && block.element === current,
      );
      if (idx >= 0) return idx;
      if (current === contentRoot) break;
      current = current.parentElement;
    }
    return -1;
  }

  /**
   * @param {CachedArticle} article
   * @param {'playing' | 'paused' | 'none'} playbackState
   * @param {{
   *   onPlay: () => void,
   *   onPause: () => void,
   *   onStop: () => void,
   *   onSeekBackward: () => void,
   *   onSeekForward: () => void,
   *   onPreviousTrack: (() => void) | null,
   *   onNextTrack: (() => void) | null
   * }} handlers
   */
  function syncOfflineMediaSession(article, playbackState, handlers) {
    if (
      typeof navigator === 'undefined' ||
      !('mediaSession' in navigator) ||
      !navigator.mediaSession
    ) {
      return;
    }
    const session = navigator.mediaSession;
    try {
      const MetadataCtor =
        typeof window !== 'undefined' &&
        'MediaMetadata' in window &&
        typeof window.MediaMetadata === 'function'
          ? window.MediaMetadata
          : 'MediaMetadata' in globalThis && typeof MediaMetadata === 'function'
            ? MediaMetadata
            : null;
      if (MetadataCtor) {
        /** @type {MediaImage[]} */
        const artwork = [];
        const safeImage = resolveSafeHttpHref(article.image_url);
        if (safeImage) {
          artwork.push({ src: safeImage });
        }
        const origin =
          typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : '';
        if (origin) {
          artwork.push(
            {
              src: `${origin}/android-chrome-192x192.png`,
              sizes: '192x192',
              type: 'image/png',
            },
            {
              src: `${origin}/android-chrome-512x512.png`,
              sizes: '512x512',
              type: 'image/png',
            },
          );
        }
        session.metadata = new MetadataCtor({
          title: article.title || 'Untitled story',
          artist:
            (article.author && article.author.trim()) ||
            (article.feed_title && article.feed_title.trim()) ||
            'Feed Me Maybe',
          album:
            (article.feed_title && article.feed_title.trim()) ||
            'Feed Me Maybe',
          artwork,
        });
      }
    } catch {
      // Ignore MediaMetadata constructor failures on partial implementations.
    }
    try {
      session.playbackState = playbackState;
    } catch {
      // Ignore read-only playbackState errors.
    }
    /** @type {[MediaSessionAction, MediaSessionActionHandler | null][]} */
    const bindings = [
      ['play', handlers.onPlay],
      ['pause', handlers.onPause],
      ['stop', handlers.onStop],
      ['seekbackward', handlers.onSeekBackward],
      ['seekforward', handlers.onSeekForward],
      ['previoustrack', handlers.onPreviousTrack],
      ['nexttrack', handlers.onNextTrack],
    ];
    for (const [action, handler] of bindings) {
      try {
        session.setActionHandler(action, handler);
      } catch {
        // Ignore unsupported MediaSession actions.
      }
    }
  }

  function clearOfflineMediaSession() {
    if (
      typeof navigator === 'undefined' ||
      !('mediaSession' in navigator) ||
      !navigator.mediaSession
    ) {
      return;
    }
    const session = navigator.mediaSession;
    try {
      session.playbackState = 'none';
    } catch {
      // Ignore playbackState errors.
    }
    try {
      session.metadata = null;
    } catch {
      // Ignore metadata reset errors.
    }
    /** @type {MediaSessionAction[]} */
    const actions = [
      'play',
      'pause',
      'stop',
      'seekbackward',
      'seekforward',
      'previoustrack',
      'nexttrack',
    ];
    for (const action of actions) {
      try {
        session.setActionHandler(action, null);
      } catch {
        // Ignore unsupported MediaSession actions.
      }
    }
  }

  /**
   * @param {HTMLElement} container
   * @param {string | null | undefined} articleTitle
   * @returns {OfflineOutlineHeading[]}
   */
  function extractOfflineOutlineHeadings(container, articleTitle) {
    const normalizedTitle = String(articleTitle || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    /** @type {OfflineOutlineHeading[]} */
    const headings = [];
    let seenLeadingHeading = false;

    for (const el of Array.from(
      container.querySelectorAll('h1[id], h2[id], h3[id], h4[id]'),
    )) {
      if (!(el instanceof HTMLElement)) continue;
      let insideBlockquote = false;
      /** @type {HTMLElement | null} */
      let parent = el.parentElement;
      while (parent && parent !== container) {
        if (parent.tagName.toUpperCase() === 'BLOCKQUOTE') {
          insideBlockquote = true;
          break;
        }
        parent = parent.parentElement;
      }
      if (insideBlockquote) continue;

      const id = (getAttr(el, 'id') || '').trim();
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!id || !text) continue;
      const level = Number(el.tagName.slice(1)) || 2;

      if (!seenLeadingHeading) {
        if (
          level === 1 &&
          normalizedTitle.length > 0 &&
          text.toLowerCase() === normalizedTitle
        ) {
          continue;
        }
        seenLeadingHeading = true;
      }
      headings.push({ id, level, text });
    }
    return headings;
  }

  /**
   * @param {OfflineOutlineHeading[]} headings
   * @param {HTMLElement} body
   * @param {string | null | undefined} readerBaseUrl
   * @returns {{ nav: HTMLElement, toggle: () => void } | null}
   */
  function createOfflineOutlineNav(headings, body, readerBaseUrl) {
    if (headings.length < 2) return null;
    const minLevel = headings.reduce(
      (min, item) => Math.min(min, item.level),
      6,
    );
    const nav = createEl('nav');
    nav.className = 'offline-outline';
    setAttr(nav, ARIA_LABEL, 'Table of contents');
    setAttr(nav, 'data-offline-outline', 'true');

    const toggleBtn = createEl('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'offline-outline-toggle';
    setAttr(toggleBtn, 'aria-expanded', 'false');
    setAttr(toggleBtn, 'aria-controls', 'offline-reader-outline-list');
    setAttr(toggleBtn, 'data-offline-outline-toggle', 'true');
    toggleBtn.textContent = `Table of contents (${headings.length})`;

    const list = createEl('ol');
    list.id = 'offline-reader-outline-list';
    list.className = 'offline-outline-list';
    list.hidden = true;

    for (const item of headings) {
      const li = createEl('li');
      const indentRem = Math.max(0, item.level - minLevel) * 0.75;
      if (indentRem > 0) {
        li.style.paddingLeft = `${indentRem}rem`;
      }
      const link = createEl('a');
      link.href = `#${item.id}`;
      link.textContent = item.text;
      link.addEventListener('click', (event) => {
        event.preventDefault();
        scrollOfflineAnchor(body, `#${item.id}`, readerBaseUrl, true);
      });
      li.append(link);
      list.append(li);
    }

    const toggleOutline = () => {
      const nextExpanded = list.hidden;
      list.hidden = !nextExpanded;
      setAttr(toggleBtn, 'aria-expanded', nextExpanded ? 'true' : 'false');
    };
    toggleBtn.addEventListener('click', toggleOutline);

    nav.append(toggleBtn, list);
    return { nav, toggle: toggleOutline };
  }

  /**
   * @param {string} url
   * @returns {string}
   */
  function getOfflineCanonicalImageKey(url) {
    try {
      const parsed = new URL(url);
      parsed.hash = '';
      const host = parsed.hostname.toLowerCase();
      /** @type {Array<[string, string]>} */
      const keptParams = [];
      for (const [key, value] of parsed.searchParams.entries()) {
        const lowerKey = key.toLowerCase();
        if (OFFLINE_CDN_SIZING_QUERY_PARAMS.has(lowerKey)) continue;
        if (
          lowerKey === 's' &&
          (/^\d+(?:x\d+)?$/i.test(value) ||
            ((host === 'redd.it' || host.endsWith('.redd.it')) &&
              /^[0-9a-f]{32,64}$/i.test(value)))
        ) {
          continue;
        }
        if (
          lowerKey === 'name' &&
          /^(?:thumb|small|medium|large|orig|\d+x\d+)$/i.test(value)
        ) {
          continue;
        }
        keptParams.push([key, value]);
      }
      keptParams.sort((a, b) =>
        a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
      );
      parsed.search = '';
      for (const [key, value] of keptParams) {
        parsed.searchParams.append(key, value);
      }
      return parsed.href;
    } catch {
      return url.split('#', 1)[0] || url;
    }
  }

  /**
   * @param {string | null | undefined} rawSrcset
   * @param {string | null | undefined} baseUrl
   * @returns {string[]}
   */
  function extractOfflineSrcsetUrls(rawSrcset, baseUrl) {
    if (!rawSrcset) return [];
    /** @type {string[]} */
    const urls = [];
    for (const part of String(rawSrcset).split(',')) {
      const token = part.trim().split(/\s+/, 1)[0] || '';
      if (!token || isPlaceholderImageSrc(token)) continue;
      const resolved = resolveSafeUrl(token, baseUrl);
      if (resolved && !urls.includes(resolved)) {
        urls.push(resolved);
      }
    }
    return urls;
  }

  /**
   * @param {string} heroSrc
   * @param {HTMLElement} bodyEl
   * @param {string | null | undefined} baseUrl
   * @returns {boolean}
   */
  function shouldShowOfflineHero(heroSrc, bodyEl, baseUrl) {
    /** @type {Element | null} */
    let firstContentImg = null;
    for (const img of bodyEl.querySelectorAll('img')) {
      const enclosingAnchor = img.closest('a[href]');
      if (enclosingAnchor && (enclosingAnchor.textContent || '').trim()) {
        continue;
      }
      firstContentImg = img;
      break;
    }
    if (!firstContentImg) return true;

    /** @type {string[]} */
    const candidateUrls = [];
    /** @param {string | null | undefined} raw */
    const pushUrl = (raw) => {
      if (!raw || isPlaceholderImageSrc(raw)) return;
      const resolved = resolveSafeUrl(raw, baseUrl);
      if (resolved && !candidateUrls.includes(resolved)) {
        candidateUrls.push(resolved);
      }
    };

    pushUrl(
      getAttr(firstContentImg, 'src') ||
        getAttr(firstContentImg, 'data-deferred-src'),
    );
    for (const url of extractOfflineSrcsetUrls(
      getAttr(firstContentImg, 'srcset') ||
        getAttr(firstContentImg, 'data-deferred-srcset'),
      baseUrl,
    )) {
      if (!candidateUrls.includes(url)) candidateUrls.push(url);
    }
    const picture = firstContentImg.closest('picture');
    if (picture) {
      for (const sourceEl of picture.querySelectorAll('source')) {
        const mime = (getAttr(sourceEl, 'type') || '').trim();
        if (mime && !/^image\//i.test(mime)) continue;
        for (const url of extractOfflineSrcsetUrls(
          getAttr(sourceEl, 'srcset') ||
            getAttr(sourceEl, 'data-deferred-srcset'),
          baseUrl,
        )) {
          if (!candidateUrls.includes(url)) candidateUrls.push(url);
        }
      }
    }
    const imageLinkAnchor = firstContentImg.closest(
      'a[data-image-link="true"]',
    );
    if (imageLinkAnchor) {
      const linkHref = resolveSafeLinkUrl(
        getAttr(imageLinkAnchor, 'href'),
        baseUrl,
      );
      if (linkHref && isOfflineImageTargetUrl(linkHref)) {
        if (!candidateUrls.includes(linkHref)) candidateUrls.push(linkHref);
      }
    }

    const heroKey = getOfflineCanonicalImageKey(heroSrc);
    for (const url of candidateUrls) {
      if (getOfflineCanonicalImageKey(url) === heroKey) {
        return false;
      }
    }
    return true;
  }

  /**
   * @typedef {{
   *   src: string,
   *   fallbackSrc: string | null,
   *   alt: string,
   *   title: string | null,
   *   caption: string,
   *   linkHref: string | null
   * }} OfflineImagePreviewData
   */

  /**
   * @param {string | null | undefined} value
   * @returns {string}
   */
  function normalizeOfflineImageText(value) {
    return (value || '').replace(/\s+/g, ' ').trim();
  }

  /**
   * @param {string | null | undefined} figCaption
   * @param {string | null | undefined} title
   * @param {string | null | undefined} alt
   * @returns {string}
   */
  function resolveOfflineImageCaption(figCaption, title, alt) {
    const cleanCaption = normalizeOfflineImageText(figCaption);
    const cleanTitle = normalizeOfflineImageText(title);
    const cleanAlt = normalizeOfflineImageText(alt);
    if (cleanCaption && cleanTitle) {
      if (cleanCaption.toLowerCase() === cleanTitle.toLowerCase()) {
        return cleanCaption;
      }
      return cleanCaption + ' — ' + cleanTitle;
    }
    return cleanCaption || cleanTitle || cleanAlt;
  }

  /**
   * @param {Element} img
   */
  function deferOfflineImageElement(img) {
    const src = getAttr(img, 'src');
    if (src !== null) {
      setAttr(img, 'data-deferred-src', src);
      img.removeAttribute('src');
    }
    const srcset = getAttr(img, 'srcset');
    if (srcset !== null) {
      setAttr(img, 'data-deferred-srcset', srcset);
      img.removeAttribute('srcset');
    }
    img.removeAttribute('data-image-revealed');
    const picture = img.closest('picture');
    if (picture) {
      picture.removeAttribute('data-image-revealed');
      for (const sourceEl of picture.querySelectorAll('source')) {
        const sourceSrcset = getAttr(sourceEl, 'srcset');
        if (sourceSrcset !== null) {
          setAttr(sourceEl, 'data-deferred-srcset', sourceSrcset);
          sourceEl.removeAttribute('srcset');
        }
        const sourceSrc = getAttr(sourceEl, 'src');
        if (sourceSrc !== null) {
          setAttr(sourceEl, 'data-deferred-src', sourceSrc);
          sourceEl.removeAttribute('src');
        }
      }
    }
  }

  /**
   * @param {Element} img
   * @param {boolean} markRevealed
   */
  function restoreOfflineImageElement(img, markRevealed) {
    const deferredSrc = getAttr(img, 'data-deferred-src');
    if (deferredSrc !== null) {
      if (!img.hasAttribute('src')) {
        setAttr(img, 'src', deferredSrc);
      }
      img.removeAttribute('data-deferred-src');
    }
    const deferredSrcset = getAttr(img, 'data-deferred-srcset');
    if (deferredSrcset !== null) {
      if (!img.hasAttribute('srcset')) {
        setAttr(img, 'srcset', deferredSrcset);
      }
      img.removeAttribute('data-deferred-srcset');
    }
    if (markRevealed) {
      setAttr(img, 'data-image-revealed', 'true');
    } else {
      img.removeAttribute('data-image-revealed');
    }
    const picture = img.closest('picture');
    if (picture) {
      for (const sourceEl of picture.querySelectorAll('source')) {
        const sourceDeferredSrcset = getAttr(sourceEl, 'data-deferred-srcset');
        if (sourceDeferredSrcset !== null) {
          if (!sourceEl.hasAttribute('srcset')) {
            setAttr(sourceEl, 'srcset', sourceDeferredSrcset);
          }
          sourceEl.removeAttribute('data-deferred-srcset');
        }
        const sourceDeferredSrc = getAttr(sourceEl, 'data-deferred-src');
        if (sourceDeferredSrc !== null) {
          if (!sourceEl.hasAttribute('src')) {
            setAttr(sourceEl, 'src', sourceDeferredSrc);
          }
          sourceEl.removeAttribute('data-deferred-src');
        }
      }
      if (markRevealed) {
        setAttr(picture, 'data-image-revealed', 'true');
      } else {
        picture.removeAttribute('data-image-revealed');
      }
    }
  }

  /**
   * @param {Element} img
   */
  function appendOfflineImageTitleCaptionForImage(img) {
    const titleText = normalizeOfflineImageText(getAttr(img, 'title'));
    if (!titleText) return;
    const figure = img.closest('figure');
    const figCaptionEl = figure ? figure.querySelector('figcaption') : null;
    const figCaptionText = figCaptionEl
      ? normalizeOfflineImageText(figCaptionEl.textContent)
      : '';
    if (titleText.toLowerCase() === figCaptionText.toLowerCase()) return;
    const wrapperTarget = img.closest('picture') || img;
    const captionAnchor =
      wrapperTarget.closest('a[href], button') || wrapperTarget;
    if (!captionAnchor.parentNode) return;
    const nextEl = captionAnchor.nextElementSibling;
    if (
      nextEl &&
      getAttr(nextEl, 'data-image-title-caption') === 'true' &&
      nextEl.textContent === titleText
    ) {
      return;
    }
    const captionEl = createEl('span');
    captionEl.className = 'article-image-title-caption';
    setAttr(captionEl, 'data-image-title-caption', 'true');
    setAttr(captionEl, 'data-tts-ignore', 'true');
    captionEl.textContent = titleText;
    captionAnchor.after(captionEl);
  }

  /**
   * @param {string} captionText
   * @param {() => void} onReveal
   * @param {boolean} [isHero]
   * @returns {HTMLButtonElement}
   */
  function createOfflineImagePlaceholder(captionText, onReveal, isHero) {
    const placeholder = /** @type {HTMLButtonElement} */ (createEl('button'));
    placeholder.type = 'button';
    placeholder.className = 'article-image-placeholder';
    setAttr(placeholder, 'data-reader-image-placeholder', 'true');
    if (isHero) {
      setAttr(placeholder, 'data-reader-hero-placeholder', 'true');
    }
    setAttr(placeholder, 'data-tts-ignore', 'true');

    const labelEl = createEl('span');
    labelEl.className = 'article-image-placeholder-label';
    labelEl.textContent = 'Show image';
    placeholder.append(labelEl);

    if (captionText) {
      const captionEl = createEl('span');
      captionEl.className = 'article-image-placeholder-caption';
      captionEl.textContent = captionText;
      placeholder.append(captionEl);
    }

    placeholder.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      onReveal();
    });
    return placeholder;
  }

  /**
   * @param {HTMLElement} container
   * @param {boolean} hideImages
   */
  function syncOfflineBodyImages(container, hideImages) {
    for (const existing of Array.from(
      container.querySelectorAll('[data-reader-image-placeholder="true"]'),
    )) {
      existing.remove();
    }
    if (!hideImages) {
      for (const img of Array.from(container.querySelectorAll('img'))) {
        restoreOfflineImageElement(img, false);
      }
      appendOfflineImageTitleCaptions(container);
      return;
    }
    for (const captionEl of Array.from(
      container.querySelectorAll('[data-image-title-caption="true"]'),
    )) {
      captionEl.remove();
    }
    for (const img of Array.from(container.querySelectorAll('img'))) {
      if (getAttr(img, 'data-image-revealed') === 'true') {
        restoreOfflineImageElement(img, true);
        appendOfflineImageTitleCaptionForImage(img);
        continue;
      }
      deferOfflineImageElement(img);
      const anchor = img.closest('a[href]');
      const picture = img.closest('picture');
      const wrapperTarget = picture || img;
      const insertAnchor = anchor || wrapperTarget;
      if (!insertAnchor.parentNode) continue;

      const figure = img.closest('figure');
      const figureHasSingleImage =
        figure !== null && figure.querySelectorAll('img').length === 1;
      const captionText =
        normalizeOfflineImageText(getAttr(img, 'alt')) ||
        normalizeOfflineImageText(getAttr(img, 'title')) ||
        (figureHasSingleImage
          ? normalizeOfflineImageText(
              figure.querySelector('figcaption')?.textContent,
            )
          : '');
      const placeholder = createOfflineImagePlaceholder(
        captionText,
        () => {
          restoreOfflineImageElement(img, true);
          placeholder.hidden = true;
          placeholder.remove();
          appendOfflineImageTitleCaptionForImage(img);
          const focusTarget =
            anchor instanceof HTMLElement
              ? anchor
              : img instanceof HTMLElement
                ? img
                : null;
          if (focusTarget) {
            if (focusTarget === img && !focusTarget.hasAttribute('tabindex')) {
              setAttr(focusTarget, 'tabindex', '-1');
            }
            if (typeof focusTarget.focus === 'function') {
              focusTarget.focus({ preventScroll: true });
            }
          }
        },
        false,
      );
      insertAnchor.after(placeholder);
    }
  }

  /**
   * @param {HTMLElement} container
   */
  function appendOfflineImageTitleCaptions(container) {
    const hideImages = getAttr(container, 'data-hide-images') === 'true';
    for (const img of Array.from(container.querySelectorAll('img'))) {
      if (hideImages && getAttr(img, 'data-image-revealed') !== 'true') {
        continue;
      }
      appendOfflineImageTitleCaptionForImage(img);
    }
  }

  const OFFLINE_PREVIEW_FOCUSABLE =
    'a[href],button,input,select,textarea,[tabindex]';

  /**
   * @param {HTMLElement} el
   * @param {boolean} inert
   */
  function applyElementInert(el, inert) {
    if (inert) setAttr(el, 'inert', '');
    else el.removeAttribute('inert');
    try {
      /** @type {HTMLElement & { inert?: boolean }} */ (el).inert = inert;
    } catch {
      // Ignore read-only inert property in minimal DOM shims.
    }
  }

  function restoreOfflineImagePreviewBackgroundInert() {
    for (const entry of imagePreviewInertSiblings) {
      applyElementInert(entry.element, entry.hadInert);
    }
    imagePreviewInertSiblings = [];
  }

  /**
   * @param {HTMLElement} modal
   */
  function setOfflineImagePreviewBackgroundInert(modal) {
    restoreOfflineImagePreviewBackgroundInert();
    const parent = modal.parentElement;
    if (!parent) return;
    for (const child of Array.from(parent.children)) {
      if (child === modal || !(child instanceof HTMLElement)) continue;
      imagePreviewInertSiblings.push({
        element: child,
        hadInert:
          child.hasAttribute('inert') ||
          Boolean(
            /** @type {HTMLElement & { inert?: boolean }} */ (child).inert,
          ),
      });
      applyElementInert(child, true);
    }
  }

  /**
   * @param {HTMLElement} container
   * @returns {HTMLElement[]}
   */
  function getOfflinePreviewFocusableElements(container) {
    /** @type {HTMLElement[]} */
    const focusable = [];
    for (const el of container.querySelectorAll(OFFLINE_PREVIEW_FOCUSABLE)) {
      if (
        !(el instanceof HTMLElement) ||
        el.hidden ||
        el.hasAttribute('inert')
      ) {
        continue;
      }
      const rawTab = getAttr(el, 'tabindex');
      if (rawTab !== null) {
        const parsed = Number.parseInt(rawTab.trim(), 10);
        if (!Number.isNaN(parsed) && parsed < 0) continue;
      }
      if (
        ('disabled' in el && Boolean(el.disabled)) ||
        (typeof el.closest === 'function' && el.closest('[hidden],[inert]')) ||
        (typeof el.getClientRects === 'function' &&
          el.getClientRects().length === 0)
      ) {
        continue;
      }
      focusable.push(el);
    }
    return focusable;
  }

  /**
   * @param {boolean} restoreFocus
   */
  function closeOfflineImagePreview(restoreFocus) {
    const opener = imagePreviewOpener;
    imagePreviewOpener = null;
    if (imagePreviewEl) {
      imagePreviewEl.hidden = true;
      imagePreviewEl.replaceChildren();
    }
    restoreOfflineImagePreviewBackgroundInert();
    if (restoreFocus && opener) {
      focusElement(opener);
    }
  }

  /**
   * @returns {HTMLElement}
   */
  function ensureImagePreviewElement() {
    if (imagePreviewEl && imagePreviewEl.isConnected !== false) {
      return imagePreviewEl;
    }
    const existing = document.getElementById('image-preview');
    if (existing instanceof HTMLElement) {
      imagePreviewEl = existing;
      return existing;
    }
    const created = createEl('div');
    created.id = 'image-preview';
    created.className = 'image-preview';
    created.tabIndex = -1;
    setAttr(created, 'role', 'dialog');
    setAttr(created, 'aria-modal', 'true');
    setAttr(created, ARIA_LABEL, 'Article image viewer');
    created.hidden = true;
    const host = document.querySelector('main') || document.body;
    if (host) host.append(created);
    imagePreviewEl = created;
    return created;
  }

  /**
   * @param {Element} anchor
   * @param {string | null | undefined} baseUrl
   * @param {string | null | undefined} articleTitle
   * @returns {OfflineImagePreviewData | null}
   */
  function resolveOfflineImageLinkPreview(anchor, baseUrl, articleTitle) {
    const img = anchor.querySelector('img');
    const rawCurrentSrc =
      img &&
      'currentSrc' in img &&
      typeof img.currentSrc === 'string' &&
      !(
        'complete' in img &&
        img.complete === true &&
        'naturalWidth' in img &&
        typeof img.naturalWidth === 'number' &&
        img.naturalWidth === 0
      )
        ? img.currentSrc
        : '';
    const srcsetUrls = img
      ? extractOfflineSrcsetUrls(getAttr(img, 'srcset'), baseUrl)
      : [];
    const inlineSrc =
      (rawCurrentSrc && !isPlaceholderImageSrc(rawCurrentSrc)
        ? resolveSafeUrl(rawCurrentSrc, baseUrl)
        : null) ||
      (img && !isPlaceholderImageSrc(getAttr(img, 'src'))
        ? resolveSafeUrl(getAttr(img, 'src'), baseUrl)
        : null) ||
      srcsetUrls[0] ||
      null;
    const href = resolveSafeLinkUrl(getAttr(anchor, 'href'), baseUrl);
    const upgradesToHref = Boolean(href && isOfflineImageTargetUrl(href));
    const primarySrc = upgradesToHref ? href : inlineSrc;
    if (!primarySrc) return null;

    const fallbackSrc =
      upgradesToHref && inlineSrc && inlineSrc !== primarySrc
        ? inlineSrc
        : null;
    const alt = img ? (getAttr(img, 'alt') || '').trim() : '';
    const title = img ? normalizeOfflineImageText(getAttr(img, 'title')) : '';
    const figure = anchor.closest('figure');
    const figCaptionEl = figure ? figure.querySelector('figcaption') : null;
    const figCaption = figCaptionEl
      ? normalizeOfflineImageText(figCaptionEl.textContent)
      : '';
    const caption = resolveOfflineImageCaption(figCaption, title, alt);
    return {
      src: primarySrc,
      fallbackSrc,
      alt:
        alt ||
        title ||
        caption ||
        'Illustration for ' + (articleTitle || 'Untitled story'),
      title: title || null,
      caption,
      linkHref: !upgradesToHref && href ? href : null,
    };
  }

  /**
   * @param {OfflineImagePreviewData} preview
   * @param {HTMLElement} opener
   */
  function openOfflineImagePreview(preview, opener) {
    const modal = ensureImagePreviewElement();
    imagePreviewOpener = opener;
    modal.replaceChildren();

    const header = createEl('div');
    header.className = 'image-preview-header';
    const closeBtn = createEl('button');
    closeBtn.type = 'button';
    closeBtn.className = 'image-preview-close';
    setAttr(closeBtn, ARIA_LABEL, 'Close image viewer');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => {
      closeOfflineImagePreview(true);
    });
    header.append(closeBtn);

    const stage = createEl('div');
    stage.className = 'image-preview-stage';
    const previewImg = createEl('img');
    setAttr(previewImg, 'src', preview.src);
    setAttr(previewImg, 'alt', preview.alt);
    if (preview.title) {
      setAttr(previewImg, 'title', preview.title);
    }
    setAttr(previewImg, 'decoding', 'async');
    let triedFallback = false;
    previewImg.addEventListener('error', () => {
      if (
        !triedFallback &&
        preview.fallbackSrc &&
        preview.fallbackSrc !== preview.src
      ) {
        triedFallback = true;
        setAttr(previewImg, 'src', preview.fallbackSrc);
      }
    });
    stage.append(previewImg);

    modal.append(header, stage);

    if (preview.caption || preview.linkHref) {
      const footer = createEl('div');
      footer.className = 'image-preview-footer';
      if (preview.caption) {
        const captionEl = createEl('p');
        captionEl.className = 'image-preview-caption';
        captionEl.textContent = preview.caption;
        footer.append(captionEl);
      }
      if (preview.linkHref) {
        const externalLink = createEl('a');
        externalLink.className = 'image-preview-link';
        setAttr(externalLink, 'href', preview.linkHref);
        setAttr(externalLink, 'target', '_blank');
        setAttr(externalLink, 'rel', 'noopener noreferrer');
        externalLink.textContent = 'Open link';
        footer.append(externalLink);
      }
      modal.append(footer);
    }

    modal.onclick = (event) => {
      const target =
        event.target &&
        typeof event.target === 'object' &&
        'nodeType' in event.target &&
        isElementNode(/** @type {Node} */ (event.target))
          ? event.target
          : null;
      if (target && !target.closest('img, button, a, .image-preview-footer')) {
        closeOfflineImagePreview(true);
      }
    };

    setOfflineImagePreviewBackgroundInert(modal);
    modal.hidden = false;
    focusElement(closeBtn);
  }

  if (
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function'
  ) {
    document.addEventListener('keydown', (event) => {
      if (!imagePreviewEl || imagePreviewEl.hidden) return;
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeOfflineImagePreview(true);
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = getOfflinePreviewFocusableElements(imagePreviewEl);
      if (focusable.length === 0) {
        event.preventDefault();
        focusElement(imagePreviewEl);
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const activeEl = document.activeElement;
      const next =
        !activeEl || !isNodeWithin(imagePreviewEl, activeEl)
          ? event.shiftKey
            ? last
            : first
          : event.shiftKey &&
              (activeEl === first || activeEl === imagePreviewEl)
            ? last
            : !event.shiftKey && activeEl === last
              ? first
              : null;
      if (next) {
        event.preventDefault();
        focusElement(next);
      }
    });
  }

  /**
   * @param {CachedArticle[]} articles
   * @param {CachedArticle | undefined} article
   * @param {IDBDatabase} database
   * @param {string | null} scope
   * @param {boolean} [autoRead]
   * @param {{ autoStartSpeech?: boolean, hideOnOpen?: boolean, preserveScrollY?: number | null }} [readerOptions]
   */
  function renderReader(
    articles,
    article,
    database,
    scope,
    autoRead = true,
    readerOptions = {},
  ) {
    cleanupOfflineReaderController();
    if (!results) return;
    if (autoRead) {
      closeOfflineImagePreview(false);
    }
    const guard = createFocusGuard(results);
    const active = guard.hadFocus ? document.activeElement : null;
    const focusedAction = active ? findActionName(active, results) : null;

    results.replaceChildren();
    if (!article) {
      if (status) {
        status.textContent = 'This article is unavailable offline.';
      }
      guard.restore([heading]);
      return;
    }
    if (heading) {
      heading.textContent = article.title || 'Untitled story';
    }
    let readerDisposed = false;
    /** @type {HTMLDivElement | null} */
    let readerActionBar = null;
    /** @type {(() => void) | null} */
    let syncReaderActionLabels = null;
    const syncActiveReaderActionLabels = () => {
      if (readerDisposed) return;
      if (readerActionBar && readerActionBar.isConnected === false) return;
      syncReaderActionLabels?.();
    };
    let autoMarkedRead = Boolean(article.read);
    const effectiveHideOnOpen =
      typeof readerOptions.hideOnOpen === 'boolean'
        ? readerOptions.hideOnOpen
        : activeHideOnOpen;
    if (
      autoRead &&
      !article.read &&
      !article.hidden &&
      !article.rejected &&
      !article.thumbs_down
    ) {
      const prevState = {
        read: article.read,
        read_at: article.read_at,
        history_cached: article.history_cached,
        hidden: article.hidden,
        hide_on_open: article.hide_on_open,
        hide_reason: article.hide_reason,
      };
      const preActionRejected = Boolean(
        article.thumbs_down || article.rejected,
      );
      if (scope) {
        applyActionToRecord(article, 'open', {
          hideOnOpen: effectiveHideOnOpen,
        });
        autoMarkedRead = Boolean(article.read);
      }
      const rollbackOpen = () => {
        if (!scope) return;
        article.read = prevState.read;
        article.read_at = prevState.read_at;
        article.history_cached = prevState.history_cached;
        article.hidden = prevState.hidden;
        article.hide_on_open = prevState.hide_on_open;
        article.hide_reason = prevState.hide_reason;
        autoMarkedRead = Boolean(article.read);
        syncActiveReaderActionLabels();
      };
      queueOfflineAction(database, scope, article, 'open', {
        hideOnOpen: effectiveHideOnOpen,
        preActionRejected,
      })
        .then((queued) => {
          if (!queued) {
            rollbackOpen();
          }
        })
        .catch(() => {
          rollbackOpen();
        });
    }
    const readerBaseUrl =
      resolveSafeHttpHref(article.external_url) || article.url;
    const body = createEl('div');
    body.className = 'article-body';
    setAttr(body, 'dir', 'auto');
    let hideImages = applyOfflineReaderTypography(body).hideImages;
    const resolvedArticleLang =
      (typeof article.language === 'string' && article.language.trim()) ||
      (typeof article.feed_language === 'string' &&
        article.feed_language.trim()) ||
      '';
    if (resolvedArticleLang) {
      setAttr(body, 'lang', resolvedArticleLang);
    }
    const enclosureNotice = createOfflineEnclosureNotice(article);
    renderRichBody(
      body,
      article.content || article.summary,
      readerBaseUrl,
      Boolean(enclosureNotice),
      hideImages,
    );
    appendOfflineImageTitleCaptions(body);

    const outlineHeadings = extractOfflineOutlineHeadings(body, article.title);
    const outlineControl = createOfflineOutlineNav(
      outlineHeadings,
      body,
      readerBaseUrl,
    );

    const index = articles.indexOf(article);
    const neighbors = { prev: articles[index - 1], next: articles[index + 1] };
    /**
     * @param {CachedArticle} targetArticle
     * @param {boolean} autoStart
     */
    const navigateToOfflineNeighbor = (targetArticle, autoStart) => {
      cleanupOfflineReaderController();
      path = '/articles/' + encodeURIComponent(targetArticle.id);
      try {
        const hist =
          typeof window !== 'undefined' && 'history' in window && window.history
            ? window.history
            : 'history' in globalThis && globalThis.history
              ? globalThis.history
              : null;
        if (hist && typeof hist.replaceState === 'function') {
          hist.replaceState(null, '', path);
        }
      } catch {
        // Ignore history update errors in sandboxed/test contexts.
      }
      renderReader(articles, targetArticle, database, scope, true, {
        autoStartSpeech: autoStart,
      });
    };

    const synth = getOfflineSpeechSynthesis();
    const speechBlocks = synth
      ? extractOfflineSpeechBlocks(body, article.title, heading)
      : [];
    /** @type {'idle' | 'speaking' | 'paused'} */
    let speechState = 'idle';
    let speechBlockIndex = -1;
    let speechRate = readOfflineSpeechRate();
    let preferredVoiceURI = readOfflineSpeechVoice();
    let speechAutoAdvance = readOfflineSpeechAutoAdvance();
    let utteranceSession = 0;
    /** @type {HTMLElement | null} */
    let highlightedEl = null;
    /** @type {SpeechSynthesisVoice[]} */
    let availableVoices = synth ? getOfflineSpeechVoices(synth) : [];

    const clearHighlight = () => {
      if (!highlightedEl) return;
      highlightedEl.removeAttribute('data-tts-active');
      if (getAttr(highlightedEl, 'aria-current') === 'step') {
        highlightedEl.removeAttribute('aria-current');
      }
      highlightedEl = null;
    };

    /**
     * @param {HTMLElement | null} targetEl
     */
    const applyHighlight = (targetEl) => {
      if (highlightedEl === targetEl) return;
      clearHighlight();
      if (!targetEl) return;
      setAttr(targetEl, 'data-tts-active', 'true');
      if (!targetEl.hasAttribute('aria-current')) {
        setAttr(targetEl, 'aria-current', 'step');
      }
      highlightedEl = targetEl;
      if (typeof targetEl.scrollIntoView === 'function') {
        const prefersReduced = Boolean(
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        );
        targetEl.scrollIntoView({
          behavior: prefersReduced ? 'auto' : 'smooth',
          block: 'nearest',
        });
      }
    };

    /** @type {HTMLDivElement | null} */
    let ttsBar = null;
    /** @type {HTMLButtonElement | null} */
    let toggleSpeechBtn = null;
    /** @type {HTMLButtonElement | null} */
    let stopSpeechBtn = null;
    /** @type {HTMLButtonElement | null} */
    let prevBlockBtn = null;
    /** @type {HTMLButtonElement | null} */
    let nextBlockBtn = null;
    /** @type {HTMLButtonElement | null} */
    let slowerBtn = null;
    /** @type {HTMLSpanElement | null} */
    let rateBadge = null;
    /** @type {HTMLButtonElement | null} */
    let fasterBtn = null;
    /** @type {HTMLSelectElement | null} */
    let voiceSelect = null;
    /** @type {HTMLButtonElement | null} */
    let autoAdvanceBtn = null;

    const populateVoiceOptions = () => {
      if (!voiceSelect || !synth) return;
      availableVoices = getOfflineSpeechVoices(synth);
      const hasSavedVoice =
        preferredVoiceURI.length > 0 &&
        availableVoices.some((v) => v.voiceURI === preferredVoiceURI);
      const selectedValue = hasSavedVoice ? preferredVoiceURI : '';

      voiceSelect.replaceChildren();
      const autoOption = createEl('option');
      autoOption.value = '';
      autoOption.textContent = 'Automatic (match article language)';
      autoOption.selected = selectedValue === '';
      voiceSelect.append(autoOption);

      const groups = groupOfflineVoicesByLanguage(availableVoices);
      for (const group of groups) {
        const optgroup = createEl('optgroup');
        optgroup.label = group.label;
        for (const voice of group.voices) {
          const option = createEl('option');
          option.value = voice.voiceURI;
          option.textContent = voice.name;
          option.selected = voice.voiceURI === selectedValue;
          optgroup.append(option);
        }
        voiceSelect.append(optgroup);
      }
      if (voiceSelect.value !== selectedValue) {
        try {
          voiceSelect.value = selectedValue;
        } catch {
          // LinkeDOM HTMLSelectElement.value is getter-only; option.selected updates it.
        }
      }
    };

    const updateTtsControlsUi = () => {
      const isActive = speechState === 'speaking' || speechState === 'paused';
      if (toggleSpeechBtn) {
        if (speechState === 'speaking') {
          toggleSpeechBtn.textContent = 'Pause';
          setAttr(toggleSpeechBtn, 'aria-pressed', 'true');
        } else if (speechState === 'paused') {
          toggleSpeechBtn.textContent = 'Resume';
          setAttr(toggleSpeechBtn, 'aria-pressed', 'false');
        } else {
          toggleSpeechBtn.textContent = 'Listen';
          toggleSpeechBtn.removeAttribute('aria-pressed');
        }
      }
      if (!isActive) {
        relocateOfflineTtsFocus(
          [stopSpeechBtn, prevBlockBtn, nextBlockBtn],
          toggleSpeechBtn,
        );
      }
      if (stopSpeechBtn) {
        stopSpeechBtn.hidden = !isActive;
      }
      if (prevBlockBtn) {
        prevBlockBtn.hidden = !isActive;
        setOfflineAriaDisabled(
          prevBlockBtn,
          !isActive || speechBlockIndex <= 0,
        );
      }
      if (nextBlockBtn) {
        nextBlockBtn.hidden = !isActive;
        setOfflineAriaDisabled(
          nextBlockBtn,
          !isActive || speechBlockIndex >= speechBlocks.length - 1,
        );
      }
      if (slowerBtn) {
        setOfflineAriaDisabled(
          slowerBtn,
          speechRate <= OFFLINE_MIN_SPEECH_RATE,
        );
      }
      if (fasterBtn) {
        setOfflineAriaDisabled(
          fasterBtn,
          speechRate >= OFFLINE_MAX_SPEECH_RATE,
        );
      }
      if (rateBadge) {
        rateBadge.textContent = formatOfflineSpeechRate(speechRate);
      }
      if (autoAdvanceBtn) {
        setAttr(
          autoAdvanceBtn,
          'aria-pressed',
          speechAutoAdvance ? 'true' : 'false',
        );
      }
    };

    const refreshOfflineMediaSession = () => {
      if (speechState === 'idle') {
        clearOfflineMediaSession();
        return;
      }
      syncOfflineMediaSession(
        article,
        speechState === 'speaking' ? 'playing' : 'paused',
        {
          onPlay: () => {
            if (speechState === 'paused') {
              resumeOfflineSpeech();
            } else if (speechState === 'idle') {
              speakOfflineBlockAt(0);
            }
          },
          onPause: () => {
            if (speechState === 'speaking') {
              pauseOfflineSpeech();
            }
          },
          onStop: () => {
            stopOfflineSpeech();
          },
          onSeekBackward: () => {
            if (speechBlockIndex > 0) {
              speakOfflineBlockAt(speechBlockIndex - 1);
            }
          },
          onSeekForward: () => {
            if (speechBlockIndex + 1 < speechBlocks.length) {
              speakOfflineBlockAt(speechBlockIndex + 1);
            }
          },
          onPreviousTrack: neighbors.prev
            ? () => {
                const prevTarget = neighbors.prev;
                if (!prevTarget) return;
                const shouldSpeak = speechState !== 'idle';
                stopOfflineSpeech();
                navigateToOfflineNeighbor(prevTarget, shouldSpeak);
              }
            : null,
          onNextTrack: neighbors.next
            ? () => {
                const nextTarget = neighbors.next;
                if (!nextTarget) return;
                const shouldSpeak = speechState !== 'idle';
                stopOfflineSpeech();
                navigateToOfflineNeighbor(nextTarget, shouldSpeak);
              }
            : null,
        },
      );
    };

    const stopOfflineSpeech = () => {
      utteranceSession += 1;
      if (synth) {
        try {
          synth.cancel();
        } catch {
          // Ignore SpeechSynthesis cancel errors.
        }
      }
      speechState = 'idle';
      speechBlockIndex = -1;
      clearHighlight();
      clearOfflineMediaSession();
      updateTtsControlsUi();
    };

    const pauseOfflineSpeech = () => {
      if (!synth || speechState !== 'speaking') return;
      try {
        synth.pause();
      } catch {
        // Fall through to state update when pause is unsupported.
      }
      speechState = 'paused';
      updateTtsControlsUi();
      refreshOfflineMediaSession();
    };

    const resumeOfflineSpeech = () => {
      if (!synth || speechState !== 'paused') return;
      if (synth.paused) {
        try {
          synth.resume();
          speechState = 'speaking';
          updateTtsControlsUi();
          refreshOfflineMediaSession();
          return;
        } catch {
          // Re-speak current block if native resume fails.
        }
      }
      speakOfflineBlockAt(speechBlockIndex >= 0 ? speechBlockIndex : 0);
    };

    /**
     * @param {number} index
     */
    const speakOfflineBlockAt = (index) => {
      if (!synth || index < 0 || index >= speechBlocks.length) {
        stopOfflineSpeech();
        return;
      }
      const block = speechBlocks[index];
      const session = ++utteranceSession;
      try {
        synth.cancel();
      } catch {
        // Ignore cancel errors.
      }

      speechBlockIndex = index;
      speechState = 'speaking';
      applyHighlight(block.element);
      updateTtsControlsUi();
      refreshOfflineMediaSession();

      const UtteranceCtor = getOfflineUtteranceConstructor();
      if (!UtteranceCtor) {
        stopOfflineSpeech();
        return;
      }
      const utterance = new UtteranceCtor(block.text);
      utterance.rate = clampOfflineSpeechRate(speechRate);
      availableVoices = getOfflineSpeechVoices(synth);
      const blockLang = findNearestElementLang(block.element, body);
      const articleLang = findNearestElementLang(body, body);
      const resolved = resolveOfflineSpeechVoice(
        availableVoices,
        preferredVoiceURI,
        blockLang,
        articleLang,
      );
      if (resolved.voice) {
        utterance.voice = resolved.voice;
      }
      if (resolved.lang) {
        utterance.lang = resolved.lang;
      }

      utterance.onend = () => {
        if (session !== utteranceSession) return;
        const nextIdx = index + 1;
        if (nextIdx < speechBlocks.length) {
          speakOfflineBlockAt(nextIdx);
          return;
        }
        if (speechAutoAdvance && neighbors.next) {
          const nextArticle = neighbors.next;
          stopOfflineSpeech();
          navigateToOfflineNeighbor(nextArticle, true);
          return;
        }
        stopOfflineSpeech();
      };

      utterance.onerror = () => {
        if (session !== utteranceSession) return;
        stopOfflineSpeech();
      };

      try {
        synth.speak(utterance);
      } catch {
        stopOfflineSpeech();
      }
    };

    const toggleOfflineSpeech = () => {
      if (speechState === 'speaking') {
        pauseOfflineSpeech();
      } else if (speechState === 'paused') {
        resumeOfflineSpeech();
      } else {
        speakOfflineBlockAt(0);
      }
    };

    /**
     * @param {number} delta
     */
    const adjustOfflineSpeechRate = (delta) => {
      const nextRate = clampOfflineSpeechRate(speechRate + delta);
      if (nextRate === speechRate) return;
      speechRate = nextRate;
      writeOfflineSpeechRate(nextRate);
      updateTtsControlsUi();
      if (speechState === 'speaking' && speechBlockIndex >= 0) {
        speakOfflineBlockAt(speechBlockIndex);
      }
    };

    if (synth && speechBlocks.length > 0) {
      ttsBar = createEl('div');
      ttsBar.className = 'offline-tts-controls';
      setAttr(ttsBar, 'role', 'group');
      setAttr(ttsBar, ARIA_LABEL, 'Read aloud controls');
      setAttr(ttsBar, 'data-offline-tts-controls', 'true');

      toggleSpeechBtn = createEl('button');
      toggleSpeechBtn.type = 'button';
      setAttr(toggleSpeechBtn, 'data-offline-speech-toggle', 'true');
      toggleSpeechBtn.textContent = 'Listen';
      toggleSpeechBtn.addEventListener('click', toggleOfflineSpeech);

      stopSpeechBtn = createEl('button');
      stopSpeechBtn.type = 'button';
      setAttr(stopSpeechBtn, 'data-offline-speech-stop', 'true');
      stopSpeechBtn.textContent = 'Stop';
      stopSpeechBtn.hidden = true;
      stopSpeechBtn.addEventListener('click', stopOfflineSpeech);

      prevBlockBtn = createEl('button');
      prevBlockBtn.type = 'button';
      setAttr(prevBlockBtn, 'data-offline-speech-prev', 'true');
      prevBlockBtn.textContent = 'Previous';
      prevBlockBtn.hidden = true;
      prevBlockBtn.addEventListener('click', (event) => {
        if (guardOfflineAriaDisabledClick(event)) return;
        if (speechBlockIndex > 0) {
          speakOfflineBlockAt(speechBlockIndex - 1);
        }
      });
      prevBlockBtn.addEventListener('keydown', guardOfflineAriaDisabledKeydown);

      nextBlockBtn = createEl('button');
      nextBlockBtn.type = 'button';
      setAttr(nextBlockBtn, 'data-offline-speech-next', 'true');
      nextBlockBtn.textContent = 'Next';
      nextBlockBtn.hidden = true;
      nextBlockBtn.addEventListener('click', (event) => {
        if (guardOfflineAriaDisabledClick(event)) return;
        if (speechBlockIndex + 1 < speechBlocks.length) {
          speakOfflineBlockAt(speechBlockIndex + 1);
        }
      });
      nextBlockBtn.addEventListener('keydown', guardOfflineAriaDisabledKeydown);

      slowerBtn = createEl('button');
      slowerBtn.type = 'button';
      setAttr(slowerBtn, 'data-offline-speech-slower', 'true');
      slowerBtn.textContent = 'Slower';
      slowerBtn.addEventListener('click', (event) => {
        if (guardOfflineAriaDisabledClick(event)) return;
        adjustOfflineSpeechRate(-OFFLINE_SPEECH_RATE_STEP);
      });
      slowerBtn.addEventListener('keydown', guardOfflineAriaDisabledKeydown);

      rateBadge = createEl('span');
      rateBadge.className = 'offline-tts-rate';
      setAttr(rateBadge, 'role', 'status');
      setAttr(rateBadge, 'aria-live', 'polite');
      setAttr(rateBadge, 'data-offline-speech-rate', 'true');

      fasterBtn = createEl('button');
      fasterBtn.type = 'button';
      setAttr(fasterBtn, 'data-offline-speech-faster', 'true');
      fasterBtn.textContent = 'Faster';
      fasterBtn.addEventListener('click', (event) => {
        if (guardOfflineAriaDisabledClick(event)) return;
        adjustOfflineSpeechRate(OFFLINE_SPEECH_RATE_STEP);
      });
      fasterBtn.addEventListener('keydown', guardOfflineAriaDisabledKeydown);

      const voiceLabel = createEl('label');
      voiceLabel.className = 'offline-tts-voice-label';
      voiceLabel.textContent = 'Voice ';
      voiceSelect = createEl('select');
      setAttr(voiceSelect, 'data-offline-speech-voice', 'true');
      populateVoiceOptions();
      voiceSelect.addEventListener('change', () => {
        if (!voiceSelect) return;
        preferredVoiceURI = voiceSelect.value;
        writeOfflineSpeechVoice(preferredVoiceURI);
        if (
          (speechState === 'speaking' || speechState === 'paused') &&
          speechBlockIndex >= 0
        ) {
          speakOfflineBlockAt(speechBlockIndex);
        }
      });
      voiceLabel.append(voiceSelect);

      autoAdvanceBtn = createEl('button');
      autoAdvanceBtn.type = 'button';
      setAttr(autoAdvanceBtn, 'data-offline-speech-auto-advance', 'true');
      autoAdvanceBtn.textContent = 'Auto-advance';
      autoAdvanceBtn.addEventListener('click', () => {
        speechAutoAdvance = !speechAutoAdvance;
        writeOfflineSpeechAutoAdvance(speechAutoAdvance);
        updateTtsControlsUi();
      });

      ttsBar.append(
        toggleSpeechBtn,
        stopSpeechBtn,
        prevBlockBtn,
        nextBlockBtn,
        slowerBtn,
        rateBadge,
        fasterBtn,
        voiceLabel,
        autoAdvanceBtn,
      );
      updateTtsControlsUi();
    }

    const onVoicesChanged = () => {
      populateVoiceOptions();
    };
    if (synth && typeof synth.addEventListener === 'function') {
      synth.addEventListener('voiceschanged', onVoicesChanged);
    }

    /**
     * @param {KeyboardEvent} event
     */
    const onReaderKeydown = (event) => {
      if (imagePreviewEl && !imagePreviewEl.hidden) {
        return;
      }
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      ) {
        return;
      }
      const activeEl = document.activeElement;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'SELECT' ||
          activeEl.tagName === 'TEXTAREA' ||
          (activeEl instanceof HTMLElement && activeEl.isContentEditable))
      ) {
        return;
      }
      if (event.key === '[' && !event.shiftKey && outlineControl) {
        event.preventDefault();
        outlineControl.toggle();
        return;
      }
      if (!synth || speechBlocks.length === 0) return;
      if (event.key === 'p' && !event.shiftKey) {
        event.preventDefault();
        toggleOfflineSpeech();
      } else if (
        event.key === 'P' &&
        event.shiftKey &&
        speechState !== 'idle'
      ) {
        event.preventDefault();
        stopOfflineSpeech();
      } else if (event.key === ',' && !event.shiftKey) {
        event.preventDefault();
        adjustOfflineSpeechRate(-OFFLINE_SPEECH_RATE_STEP);
      } else if (event.key === '.' && !event.shiftKey) {
        event.preventDefault();
        adjustOfflineSpeechRate(OFFLINE_SPEECH_RATE_STEP);
      } else if (event.key === 'ArrowLeft' && speechState !== 'idle') {
        if (speechBlockIndex > 0) {
          event.preventDefault();
          speakOfflineBlockAt(speechBlockIndex - 1);
        }
      } else if (event.key === 'ArrowRight' && speechState !== 'idle') {
        if (speechBlockIndex + 1 < speechBlocks.length) {
          event.preventDefault();
          speakOfflineBlockAt(speechBlockIndex + 1);
        }
      }
    };
    document.addEventListener('keydown', onReaderKeydown);

    let restoringScroll = false;
    let programmaticScroll = false;
    /** @type {number | null} */
    let programmaticScrollTarget = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let programmaticScrollTimer = null;
    /** @type {OfflineSavedReadingProgress | null} */
    let pendingLocalProgress = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let localProgressTimer = null;
    /** @type {{ ratio: number, headingId: string | null, headingText: string | null } | null} */
    let pendingCheckpoint = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let checkpointTimer = null;
    let lastQueuedCheckpointSignature = '';
    /** @type {number | null} */
    let scrollRafId = null;

    const clearProgrammaticScroll = () => {
      programmaticScroll = false;
      programmaticScrollTarget = null;
      if (programmaticScrollTimer !== null) {
        if (typeof clearTimeout === 'function') {
          clearTimeout(programmaticScrollTimer);
        }
        programmaticScrollTimer = null;
      }
    };

    /**
     * @param {number | null} [targetTop]
     */
    const beginProgrammaticScroll = (targetTop = null) => {
      clearProgrammaticScroll();
      programmaticScroll = true;
      programmaticScrollTarget =
        typeof targetTop === 'number' && isFiniteNum(targetTop)
          ? Math.max(0, Math.round(targetTop))
          : null;
      if (typeof setTimeout === 'function') {
        programmaticScrollTimer = setTimeout(() => {
          programmaticScroll = false;
          programmaticScrollTarget = null;
          programmaticScrollTimer = null;
        }, 80);
      }
    };

    const resolveOfflineCheckpointHeading = () => {
      if (outlineHeadings.length === 0) return null;
      const { scrollTop, maxScroll } = getOfflineWindowScrollMetrics();
      const atBottom = maxScroll > 0 && scrollTop >= maxScroll - 2;
      const viewportBottom =
        typeof window.innerHeight === 'number' && window.innerHeight > 0
          ? window.innerHeight
          : 800;
      /** @type {OfflineOutlineHeading | null} */
      let current = null;
      for (const item of outlineHeadings) {
        const escaped =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(item.id)
            : item.id.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
        const el = body.querySelector('#' + escaped);
        if (!(el instanceof HTMLElement)) continue;
        const rect = el.getBoundingClientRect();
        const rectBottom =
          typeof rect.bottom === 'number' ? rect.bottom : rect.top;
        if (rect.top <= 96) {
          current = item;
        } else if (atBottom && rect.top < viewportBottom && rectBottom > 0) {
          current = item;
        } else {
          break;
        }
      }
      if (!current && outlineHeadings.length >= 2) {
        current = outlineHeadings[0] || null;
      }
      return current ? { id: current.id, text: current.text } : null;
    };

    const flushLocalProgress = () => {
      if (localProgressTimer !== null) {
        clearTimeout(localProgressTimer);
        localProgressTimer = null;
      }
      if (!pendingLocalProgress) return;
      const entry = pendingLocalProgress;
      pendingLocalProgress = null;
      writeOfflineReadingProgressEntry(article.id, entry);
    };

    const flushCheckpoint = () => {
      if (checkpointTimer !== null) {
        clearTimeout(checkpointTimer);
        checkpointTimer = null;
      }
      if (!pendingCheckpoint) return;
      const payload = pendingCheckpoint;
      pendingCheckpoint = null;
      const signature = `${article.id}:${payload.ratio.toFixed(3)}:${payload.headingId || ''}`;
      if (signature === lastQueuedCheckpointSignature) return;
      lastQueuedCheckpointSignature = signature;
      /** @type {OfflineReadingCheckpoint} */
      const checkpoint = {
        ratio: payload.ratio,
        headingId: payload.headingId,
        headingText: payload.headingText,
        updatedAt: Date.now(),
      };
      void queueOfflineAction(database, scope, article, READING_CHECKPOINT, {
        checkpoint,
      }).catch(() => undefined);
    };

    const flushAllProgress = () => {
      if (scrollRafId !== null) {
        const handle = scrollRafId;
        scrollRafId = null;
        if (typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(handle);
        }
      }
      flushLocalProgress();
      flushCheckpoint();
    };

    const handleScrollFrame = () => {
      if (restoringScroll) return;
      const { scrollTop, maxScroll } = getOfflineWindowScrollMetrics();
      if (maxScroll <= 0) return;
      if (programmaticScroll) {
        const matchesTarget =
          programmaticScrollTarget === null ||
          Math.abs(scrollTop - programmaticScrollTarget) <= 2;
        clearProgrammaticScroll();
        if (matchesTarget) return;
      }
      const ratio = Math.min(1, Math.max(0, scrollTop / maxScroll));
      const hadExisting =
        pendingLocalProgress !== null ||
        readOfflineReadingProgress(article.id) !== null;
      if (scrollTop > 0 || hadExisting) {
        pendingLocalProgress = {
          ratio,
          scrollTop: Math.max(0, Math.round(scrollTop)),
          updatedAt: Date.now(),
        };
        if (localProgressTimer !== null) {
          clearTimeout(localProgressTimer);
        }
        localProgressTimer = setTimeout(() => {
          localProgressTimer = null;
          flushLocalProgress();
        }, OFFLINE_READING_PROGRESS_DEBOUNCE_MS);
      }

      const normalizedRatio = Math.max(
        0,
        Math.min(1, Number(ratio.toFixed(4))),
      );
      const activeHeading = resolveOfflineCheckpointHeading();
      pendingCheckpoint = {
        ratio: normalizedRatio,
        headingId: activeHeading ? activeHeading.id : null,
        headingText: activeHeading ? activeHeading.text : null,
      };
      if (checkpointTimer !== null) {
        clearTimeout(checkpointTimer);
      }
      checkpointTimer = setTimeout(() => {
        checkpointTimer = null;
        flushCheckpoint();
      }, OFFLINE_READING_CHECKPOINT_DEBOUNCE_MS);

      if (
        article.saved &&
        !article.read &&
        !autoMarkedRead &&
        scrollTop / maxScroll >= OFFLINE_SAVED_READ_COMPLETION_RATIO
      ) {
        const prevReadState = {
          read: article.read,
          read_at: article.read_at,
          history_cached: article.history_cached,
        };
        autoMarkedRead = true;
        if (scope) {
          applyActionToRecord(article, 'read');
          syncActiveReaderActionLabels();
        }
        const rollbackScrollRead = () => {
          if (scope) {
            article.read = prevReadState.read;
            article.read_at = prevReadState.read_at;
            article.history_cached = prevReadState.history_cached;
          }
          autoMarkedRead = false;
          syncActiveReaderActionLabels();
        };
        void queueOfflineAction(database, scope, article, 'read')
          .then((queued) => {
            if (!queued) {
              rollbackScrollRead();
            }
          })
          .catch(() => {
            rollbackScrollRead();
          });
      }
    };

    const onReaderScroll = () => {
      if (restoringScroll) return;
      if (scrollRafId !== null) return;
      if (typeof window.requestAnimationFrame === 'function') {
        scrollRafId = window.requestAnimationFrame(() => {
          scrollRafId = null;
          if (restoringScroll) return;
          handleScrollFrame();
        });
      } else {
        handleScrollFrame();
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushAllProgress();
      }
    };

    /**
     * @param {Event} event
     */
    const onTypographyStorage = (event) => {
      if (readerDisposed) return;
      const key =
        'key' in event ? /** @type {StorageEvent} */ (event).key : undefined;
      if (
        key === null ||
        key === OFFLINE_TYPOGRAPHY_KEY ||
        key === OFFLINE_LEGACY_SCALE_KEY
      ) {
        const nextHideImages = applyOfflineReaderTypography(body).hideImages;
        if (nextHideImages !== hideImages) {
          if (nextHideImages) {
            for (const img of Array.from(body.querySelectorAll('img'))) {
              img.removeAttribute('data-image-revealed');
            }
            for (const pic of Array.from(body.querySelectorAll('picture'))) {
              pic.removeAttribute('data-image-revealed');
            }
            heroRevealed = false;
          }
          hideImages = nextHideImages;
          syncOfflineBodyImages(body, hideImages);
          syncOfflineHeroVisibility(hideImages);
        }
      }
    };

    if (typeof window.addEventListener === 'function') {
      window.addEventListener('scroll', onReaderScroll, { passive: true });
      window.addEventListener('storage', onTypographyStorage);
    }
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    activeOfflineReaderCleanup = () => {
      readerDisposed = true;
      clearProgrammaticScroll();
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('scroll', onReaderScroll);
        window.removeEventListener('storage', onTypographyStorage);
      }
      if (document.body && document.body.style) {
        document.body.style.removeProperty('--reader-max-width');
      }
      document.documentElement?.removeAttribute(themeAttribute);
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      flushAllProgress();
      stopOfflineSpeech();
      if (synth && typeof synth.removeEventListener === 'function') {
        synth.removeEventListener('voiceschanged', onVoicesChanged);
      }
      document.removeEventListener('keydown', onReaderKeydown);
    };

    const heroSrc = !isPlaceholderImageSrc(article.image_url)
      ? resolveSafeUrl(article.image_url, readerBaseUrl)
      : null;
    /** @type {HTMLElement | null} */
    let heroContainer = null;
    /** @type {HTMLElement | null} */
    let heroImgEl = null;
    /** @type {HTMLButtonElement | null} */
    let heroPlaceholderEl = null;
    let heroRevealed = false;
    const heroAltText =
      'Illustration for ' + (article.title || 'Untitled story');
    /**
     * @param {boolean} shouldHide
     */
    const syncOfflineHeroVisibility = (shouldHide) => {
      if (!heroContainer || !heroImgEl) return;
      if (shouldHide && !heroRevealed) {
        setAttr(heroContainer, 'data-hide-images', 'true');
        deferOfflineImageElement(heroImgEl);
        if (!heroPlaceholderEl) {
          const placeholder = createOfflineImagePlaceholder(
            heroAltText,
            () => {
              heroRevealed = true;
              if (heroImgEl) {
                restoreOfflineImageElement(heroImgEl, true);
              }
              if (heroPlaceholderEl) {
                heroPlaceholderEl.hidden = true;
                heroPlaceholderEl.remove();
                heroPlaceholderEl = null;
              }
              if (heroImgEl && typeof heroImgEl.focus === 'function') {
                heroImgEl.focus({ preventScroll: true });
              }
            },
            true,
          );
          heroPlaceholderEl = placeholder;
          heroContainer.append(placeholder);
        }
      } else {
        if (!shouldHide) {
          heroContainer.removeAttribute('data-hide-images');
        }
        restoreOfflineImageElement(heroImgEl, shouldHide);
        if (heroPlaceholderEl) {
          heroPlaceholderEl.hidden = true;
          heroPlaceholderEl.remove();
          heroPlaceholderEl = null;
        }
      }
    };
    if (heroSrc && shouldShowOfflineHero(heroSrc, body, readerBaseUrl)) {
      heroContainer = createEl('div');
      heroContainer.className = 'article-hero';
      const heroImg = createEl('img');
      heroImgEl = heroImg;
      if (hideImages) {
        setAttr(heroImg, 'data-deferred-src', heroSrc);
      } else {
        setAttr(heroImg, 'src', heroSrc);
      }
      setAttr(heroImg, 'alt', heroAltText);
      setAttr(heroImg, 'decoding', 'async');
      setAttr(heroImg, 'tabindex', '-1');
      let heroFailed = false;
      heroImg.addEventListener('error', () => {
        if (heroFailed) return;
        heroFailed = true;
        if (heroContainer) {
          heroContainer.hidden = true;
          heroContainer.remove();
        }
      });
      heroContainer.append(heroImg);
      syncOfflineHeroVisibility(hideImages);
    }

    body.addEventListener('click', (event) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target =
        event.target &&
        typeof event.target === 'object' &&
        'nodeType' in event.target &&
        isElementNode(/** @type {Node} */ (event.target))
          ? event.target
          : null;
      const anchor = target ? target.closest('a[href]') : null;
      if (anchor) {
        if (
          getAttr(anchor, 'data-image-link') === 'true' &&
          anchor instanceof HTMLElement
        ) {
          const preview = resolveOfflineImageLinkPreview(
            anchor,
            readerBaseUrl,
            article.title,
          );
          if (preview) {
            event.preventDefault();
            openOfflineImagePreview(preview, anchor);
            return;
          }
        }
        const href = getAttr(anchor, 'href') || '';
        if (extractSameDocumentFragment(href, readerBaseUrl) !== null) {
          event.preventDefault();
          scrollOfflineAnchor(body, href, readerBaseUrl, true);
        }
        return;
      }
      if (speechState !== 'idle' && target) {
        const clickedIndex = findOfflineClickedSpeechBlockIndex(
          speechBlocks,
          target,
          body,
        );
        if (clickedIndex >= 0) {
          speakOfflineBlockAt(clickedIndex);
        }
      }
    });
    const updateReaderActionBarInPlace = () => {
      // Action button labels are synced in place by createActionBar so reader
      // speech, highlights, scroll position, and focus remain intact.
      autoMarkedRead = Boolean(article.read);
    };
    const actionBar = createActionBar(
      database,
      scope,
      article,
      updateReaderActionBarInPlace,
      (syncLabels) => {
        syncReaderActionLabels = syncLabels;
      },
    );
    readerActionBar = actionBar;
    if (ttsBar) {
      results.append(ttsBar);
    }
    if (outlineControl) {
      results.append(outlineControl.nav);
    }
    if (heroContainer) results.append(heroContainer);
    if (enclosureNotice) results.append(enclosureNotice);
    const noteText =
      typeof article.note === 'string' ? article.note.trim() : '';
    if (noteText) {
      const box = createEl('section');
      box.className = 'offline-enclosure';
      setAttr(box, 'data-offline-article-note', 'true');
      setAttr(box, ARIA_LABEL, 'Article note');
      const heading = createEl('strong');
      heading.textContent = 'Article note';
      const p = createEl('p');
      p.style.cssText = 'white-space:pre-wrap;margin-top:.35rem';
      p.textContent = noteText;
      box.append(heading, p);
      results.append(box);
    }
    results.append(body, actionBar);
    const matchingButton = findByAttribute(
      actionBar,
      'button',
      DATA_ACTION,
      focusedAction,
    );
    guard.restore([matchingButton, heading]);
    restoringScroll = true;
    try {
      if (
        !autoRead &&
        typeof readerOptions.preserveScrollY === 'number' &&
        isFiniteNum(readerOptions.preserveScrollY)
      ) {
        const nextTop = Math.max(0, Math.round(readerOptions.preserveScrollY));
        beginProgrammaticScroll(nextTop);
        scrollOfflineWindowTo(nextTop);
      } else if (autoRead && window.location.hash) {
        beginProgrammaticScroll(null);
        if (
          !scrollOfflineAnchor(body, window.location.hash, readerBaseUrl, false)
        ) {
          clearProgrammaticScroll();
        }
      } else if (autoRead) {
        const savedProgress = readOfflineReadingProgress(article.id);
        const { maxScroll } = getOfflineWindowScrollMetrics();
        if (
          savedProgress &&
          (savedProgress.scrollTop > 0 || savedProgress.ratio > 0)
        ) {
          const targetTop =
            maxScroll > 0 && savedProgress.ratio > 0
              ? Math.round(savedProgress.ratio * maxScroll)
              : savedProgress.scrollTop;
          const nextTop = Math.max(
            0,
            maxScroll > 0 ? Math.min(maxScroll, targetTop) : targetTop,
          );
          beginProgrammaticScroll(nextTop);
          scrollOfflineWindowTo(nextTop);
        } else {
          let scrolledToHeading = false;
          if (article.reading_checkpoint_heading_id) {
            beginProgrammaticScroll(null);
            scrolledToHeading = scrollOfflineAnchor(
              body,
              '#' + article.reading_checkpoint_heading_id,
              readerBaseUrl,
              false,
            );
            if (!scrolledToHeading) {
              clearProgrammaticScroll();
            }
          }
          if (
            !scrolledToHeading &&
            typeof article.reading_progress_ratio === 'number' &&
            isFiniteNum(article.reading_progress_ratio) &&
            article.reading_progress_ratio > 0 &&
            maxScroll > 0
          ) {
            const ratio = Math.min(
              1,
              Math.max(0, article.reading_progress_ratio),
            );
            const nextTop = Math.max(
              0,
              Math.min(maxScroll, Math.round(ratio * maxScroll)),
            );
            beginProgrammaticScroll(nextTop);
            scrollOfflineWindowTo(nextTop);
          }
        }
      }
    } finally {
      restoringScroll = false;
    }
    if (readerOptions.autoStartSpeech && synth && speechBlocks.length > 0) {
      speakOfflineBlockAt(0);
    }
  }

  /**
   * @param {CachedDigest} entry
   * @returns {boolean}
   */
  function isAiDigestEntry(entry) {
    const payload = entry.payload;
    return (
      payload !== null &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      (payload.aiGenerated === true || payload.synthesisStatus === 'ai')
    );
  }

  /**
   * @param {CachedDigest} entry
   * @returns {boolean}
   */
  function isAuthoritativeDigestEntry(entry) {
    if (isAiDigestEntry(entry)) return true;
    const payload = entry.payload;
    return (
      payload !== null &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      (payload.synthesisStatus === 'heuristic' ||
        (payload.aiEnabled === false && payload.synthesisStatus !== 'fallback'))
    );
  }

  /**
   * @param {CachedDigest} entry
   * @returns {boolean}
   */
  function isHistoricalDigestEntry(entry) {
    const payload = entry.payload;
    return (
      payload !== null &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      payload.isHistorical === true
    );
  }

  const MAX_SEARCH_LENGTH = 500;
  const EMPTY_SEARCH_QUERY_MESSAGE = 'Enter a search word or supported filter.';
  const STRICT_ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const STRICT_ISO_DATETIME_RE =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

  const KNOWN_SEARCH_OPERATORS = new Set([
    'feed',
    'from',
    'category',
    'before',
    'after',
    'date',
    'is',
    'title',
    'intitle',
    'author',
    'content',
    'intext',
    'url',
    'inurl',
    'domain',
  ]);

  const VALID_SEARCH_STATES = new Set([
    'unread',
    'saved',
    'read',
    'hidden',
    REJECTED,
  ]);

  /**
   * @typedef {{
   *   title: readonly string[],
   *   author: readonly string[],
   *   summary: readonly string[],
   *   content: readonly string[],
   *   feedTitle: readonly string[],
   *   category: readonly string[]
   * }} TokenizedArticleFields
   */

  /** @typedef {{ key: keyof TokenizedArticleFields, weight: number }} FieldWeightEntry */

  /** @type {readonly FieldWeightEntry[]} */
  const SEARCH_FIELD_WEIGHTS = [
    { key: 'title', weight: 8 },
    { key: 'author', weight: 5 },
    { key: 'summary', weight: 3 },
    { key: 'feedTitle', weight: 2 },
    { key: 'category', weight: 1.5 },
    { key: 'content', weight: 1 },
  ];

  const TITLE_FIELD_WEIGHTS = SEARCH_FIELD_WEIGHTS.filter(
    (entry) => entry.key === 'title',
  );
  const AUTHOR_FIELD_WEIGHTS = SEARCH_FIELD_WEIGHTS.filter(
    (entry) => entry.key === 'author',
  );
  const CONTENT_FIELD_WEIGHTS = SEARCH_FIELD_WEIGHTS.filter(
    (entry) => entry.key === 'summary' || entry.key === 'content',
  );

  /** @type {ReadonlyArray<{ value: RecoveryReasonFilter, label: string }>} */
  const RECOVERY_REASON_OPTIONS = [
    { value: 'actionable', label: 'Actionable' },
    { value: PREFERENCE_MODEL, label: 'Auto-hidden' },
    { value: FILTER_RULE, label: 'Filter rule' },
    { value: MANUAL_HIDE, label: 'Manual' },
    { value: REJECTED, label: 'Rejected' },
    { value: HIDE_ON_OPEN, label: 'Hidden on open' },
    { value: 'all', label: 'All' },
  ];

  class OfflineSearchQueryError extends Error {
    /**
     * @param {string} message
     */
    constructor(message) {
      super(message);
      this.name = 'SearchQueryError';
    }
  }

  const HISTORY_DAY_MS = 86_400_000;
  const HISTORY_ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

  /**
   * @param {string | null | undefined} value
   * @returns {'newest' | 'oldest'}
   */
  function parseHistorySortValue(value) {
    return value === 'oldest' ? 'oldest' : 'newest';
  }

  /**
   * @param {string | null | undefined} value
   * @returns {'all' | 'today' | '7d' | '30d' | 'custom'}
   */
  function parseHistoryDateRangeValue(value) {
    if (
      value === 'today' ||
      value === '7d' ||
      value === '30d' ||
      value === 'custom'
    ) {
      return value;
    }
    return 'all';
  }

  /**
   * @param {string | null | undefined} value
   * @returns {string}
   */
  function sanitizeHistoryDateInputValue(value) {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    const match = HISTORY_ISO_DATE_RE.exec(trimmed);
    if (!match) return '';
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (
      probe.getUTCFullYear() !== year ||
      probe.getUTCMonth() !== month - 1 ||
      probe.getUTCDate() !== day
    ) {
      return '';
    }
    return trimmed;
  }

  /**
   * @param {string | null | undefined} value
   * @param {boolean} endOfDay
   * @returns {number | undefined}
   */
  function parseHistoryDateInputMsValue(value, endOfDay) {
    const clean = sanitizeHistoryDateInputValue(value);
    if (!clean) return undefined;
    const match = HISTORY_ISO_DATE_RE.exec(clean);
    if (!match) return undefined;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    return endOfDay
      ? Date.UTC(year, month - 1, day, 23, 59, 59, 999)
      : Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  }

  /**
   * @param {'all' | 'today' | '7d' | '30d' | 'custom'} range
   * @param {string} from
   * @param {string} to
   * @param {number} now
   * @returns {{ readAfter?: number; readBefore?: number; invalidCustomRange: boolean }}
   */
  function resolveHistoryDateBoundsValue(range, from, to, now) {
    if (range === 'all') {
      return { invalidCustomRange: false };
    }
    if (range === 'today') {
      const date = new Date(now);
      const startOfToday = Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
        0,
        0,
        0,
        0,
      );
      return { readAfter: startOfToday, invalidCustomRange: false };
    }
    if (range === '7d') {
      return {
        readAfter: Math.max(0, now - 7 * HISTORY_DAY_MS),
        invalidCustomRange: false,
      };
    }
    if (range === '30d') {
      return {
        readAfter: Math.max(0, now - 30 * HISTORY_DAY_MS),
        invalidCustomRange: false,
      };
    }
    const readAfter = parseHistoryDateInputMsValue(from, false);
    const readBefore = parseHistoryDateInputMsValue(to, true);
    if (
      readAfter !== undefined &&
      readBefore !== undefined &&
      readAfter > readBefore
    ) {
      return { invalidCustomRange: true };
    }
    return {
      ...(readAfter !== undefined ? { readAfter } : {}),
      ...(readBefore !== undefined ? { readBefore } : {}),
      invalidCustomRange: false,
    };
  }

  /**
   * @param {string | null | undefined} value
   * @returns {string}
   */
  function normalizeCategoryValue(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  /**
   * @param {string | null | undefined} value
   * @returns {string}
   */
  function normalizeCategoryKeyValue(value) {
    return normalizeCategoryValue(value).toLowerCase();
  }

  /**
   * @param {string} value
   * @returns {value is ExplicitSearchStateFilter}
   */
  function isExplicitSearchStateFilter(value) {
    return VALID_SEARCH_STATES.has(value);
  }

  /**
   * @param {string} token
   * @returns {boolean}
   */
  function isQuotedSearchToken(token) {
    return token.length >= 2 && token.startsWith('"') && token.endsWith('"');
  }

  /**
   * @param {string} value
   * @returns {string}
   */
  function unquoteSearchValue(value) {
    const trimmed = value.trim();
    if (isQuotedSearchToken(trimmed)) {
      return trimmed.slice(1, -1).replace(/""/g, '"');
    }
    return trimmed;
  }

  /**
   * @param {string} value
   * @returns {string[]}
   */
  function tokenizeSearchInput(value) {
    return value.trim().match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  }

  /**
   * @param {string} raw
   * @returns {string[]}
   */
  function extractPhraseWords(raw) {
    return unquoteSearchValue(raw)
      .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
      .trim()
      .split(/\s+/)
      .filter((word) => /[\p{L}\p{N}]/u.test(word));
  }

  /**
   * @param {FtsFieldTarget} target
   * @param {string} phrase
   * @returns {string}
   */
  function formatFtsColumnExpr(target, phrase) {
    if (!phrase) return '';
    if (target === 'title') return `title : ${phrase}`;
    if (target === 'author') return `author : ${phrase}`;
    if (target === 'content') return `{summary content} : ${phrase}`;
    return phrase;
  }

  /**
   * @param {number} year
   * @param {number} monthZeroBased
   * @returns {number}
   */
  function daysInUtcMonth(year, monthZeroBased) {
    return new Date(Date.UTC(year, monthZeroBased + 1, 0)).getUTCDate();
  }

  /**
   * @param {number} nowMs
   * @param {{
   *   years?: number,
   *   months?: number,
   *   weeks?: number,
   *   days?: number,
   *   hours?: number,
   *   minutes?: number,
   *   seconds?: number
   * }} parts
   * @returns {number}
   */
  function subtractCalendarDuration(nowMs, parts) {
    const years = parts.years ?? 0;
    const months = parts.months ?? 0;
    const weeks = parts.weeks ?? 0;
    const days = parts.days ?? 0;
    const hours = parts.hours ?? 0;
    const minutes = parts.minutes ?? 0;
    const seconds = parts.seconds ?? 0;

    if (years > 5000 || months > 60000 || weeks > 260000 || days > 2000000) {
      throw new RangeError('Duration out of range');
    }

    let ts = nowMs;
    if (years > 0 || months > 0) {
      const base = new Date(ts);
      const totalMonths =
        base.getUTCFullYear() * 12 + base.getUTCMonth() - (years * 12 + months);
      const targetYear = Math.floor(totalMonths / 12);
      const targetMonth = ((totalMonths % 12) + 12) % 12;
      const clampedDay = Math.min(
        base.getUTCDate(),
        daysInUtcMonth(targetYear, targetMonth),
      );
      ts = Date.UTC(
        targetYear,
        targetMonth,
        clampedDay,
        base.getUTCHours(),
        base.getUTCMinutes(),
        base.getUTCSeconds(),
        base.getUTCMilliseconds(),
      );
    }

    const fixedOffsetMs =
      (weeks * 7 + days) * 86_400_000 +
      hours * 3_600_000 +
      minutes * 60_000 +
      seconds * 1_000;
    const result = ts - fixedOffsetMs;
    if (!isFiniteNum(result)) {
      throw new RangeError('Duration out of range');
    }
    return result;
  }

  /**
   * @param {string} raw
   * @param {number} nowMs
   * @returns {number | null}
   */
  function tryParseRelativeDuration(raw, nowMs) {
    const shorthand = raw.match(/^(\d+)([hdwmy])$/i);
    if (shorthand) {
      const amount = Number.parseInt(shorthand[1], 10);
      if (!isFiniteNum(amount) || amount <= 0) {
        throw new RangeError('Zero duration');
      }
      const unit = shorthand[2].toLowerCase();
      if (unit === 'h')
        return subtractCalendarDuration(nowMs, { hours: amount });
      if (unit === 'd')
        return subtractCalendarDuration(nowMs, { days: amount });
      if (unit === 'w')
        return subtractCalendarDuration(nowMs, { weeks: amount });
      if (unit === 'm')
        return subtractCalendarDuration(nowMs, { months: amount });
      if (unit === 'y')
        return subtractCalendarDuration(nowMs, { years: amount });
    }

    if (/^P/i.test(raw)) {
      const hasTimeSeparator = /T/i.test(raw);
      const isoMatch = raw.match(
        /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i,
      );
      if (!isoMatch) {
        throw new RangeError('Invalid ISO duration');
      }
      const [
        ,
        yearsRaw,
        monthsRaw,
        weeksRaw,
        daysRaw,
        hoursRaw,
        minutesRaw,
        secondsRaw,
      ] = isoMatch;
      if (
        hasTimeSeparator &&
        hoursRaw === undefined &&
        minutesRaw === undefined &&
        secondsRaw === undefined
      ) {
        throw new RangeError('Empty time component in ISO duration');
      }
      if (
        yearsRaw === undefined &&
        monthsRaw === undefined &&
        weeksRaw === undefined &&
        daysRaw === undefined &&
        hoursRaw === undefined &&
        minutesRaw === undefined &&
        secondsRaw === undefined
      ) {
        throw new RangeError('Empty ISO duration');
      }
      const years = yearsRaw ? Number.parseInt(yearsRaw, 10) : 0;
      const months = monthsRaw ? Number.parseInt(monthsRaw, 10) : 0;
      const weeks = weeksRaw ? Number.parseInt(weeksRaw, 10) : 0;
      const days = daysRaw ? Number.parseInt(daysRaw, 10) : 0;
      const hours = hoursRaw ? Number.parseInt(hoursRaw, 10) : 0;
      const minutes = minutesRaw ? Number.parseInt(minutesRaw, 10) : 0;
      const seconds = secondsRaw ? Number.parseInt(secondsRaw, 10) : 0;
      if (years + months + weeks + days + hours + minutes + seconds <= 0) {
        throw new RangeError('Zero ISO duration');
      }
      return subtractCalendarDuration(nowMs, {
        years,
        months,
        weeks,
        days,
        hours,
        minutes,
        seconds,
      });
    }

    return null;
  }

  /**
   * @param {string} value
   * @param {'before' | 'after' | 'date'} [operator]
   * @param {number} [now]
   * @returns {number}
   */
  function parseSearchDate(value, operator = 'after', now = Date.now()) {
    const errorMessage = `${operator} must be an ISO date, YYYY-MM-DD, or relative span (e.g. 24h, 7d, P1W)`;
    let normalized = unquoteSearchValue(value);
    if (!normalized) {
      throw new OfflineSearchQueryError(errorMessage);
    }

    if (/^date:/i.test(normalized)) {
      normalized = unquoteSearchValue(normalized.slice(5));
    }
    if (operator !== 'before' && normalized.endsWith('/')) {
      normalized = normalized.slice(0, -1).trim();
    } else if (operator === 'before' && normalized.startsWith('/')) {
      normalized = normalized.slice(1).trim();
    }
    if (!normalized || normalized.includes('/')) {
      throw new OfflineSearchQueryError(errorMessage);
    }

    try {
      const relative = tryParseRelativeDuration(normalized, now);
      if (relative !== null) {
        return relative;
      }
    } catch {
      throw new OfflineSearchQueryError(errorMessage);
    }

    const dateOnlyMatch = normalized.match(STRICT_ISO_DATE_ONLY_RE);
    if (dateOnlyMatch) {
      const year = Number.parseInt(dateOnlyMatch[1], 10);
      const month = Number.parseInt(dateOnlyMatch[2], 10);
      const day = Number.parseInt(dateOnlyMatch[3], 10);
      if (
        month < 1 ||
        month > 12 ||
        day < 1 ||
        day > daysInUtcMonth(year, month - 1)
      ) {
        throw new OfflineSearchQueryError(errorMessage);
      }
      return Date.UTC(year, month - 1, day, 0, 0, 0, 0);
    }

    if (!STRICT_ISO_DATETIME_RE.test(normalized)) {
      throw new OfflineSearchQueryError(errorMessage);
    }

    const timestamp = Date.parse(normalized);
    if (!isFiniteNum(timestamp)) {
      throw new OfflineSearchQueryError(errorMessage);
    }
    return timestamp;
  }

  /**
   * @param {string} raw
   * @returns {string}
   */
  function normalizeDomainFilter(raw) {
    let cleaned = unquoteSearchValue(raw).trim().toLowerCase();
    if (!cleaned) {
      throw new OfflineSearchQueryError('domain requires a value');
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) {
      try {
        cleaned = new URL(cleaned).hostname.toLowerCase();
      } catch {
        cleaned = cleaned.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
      }
    }
    cleaned = (cleaned.split(/[/?#]/)[0] ?? '').trim();
    const atIndex = cleaned.lastIndexOf('@');
    if (atIndex !== -1) {
      cleaned = cleaned.slice(atIndex + 1);
    }
    cleaned = cleaned.replace(/:\d+$/, '').replace(/^\.+|\.+$/g, '');
    if (!cleaned || /\s/.test(cleaned) || !/[\p{L}\p{N}]/u.test(cleaned)) {
      throw new OfflineSearchQueryError('domain must be a valid hostname');
    }
    return cleaned;
  }

  /**
   * @param {FtsTokenEntry[]} entries
   * @returns {{ text: string, standaloneNegation: string | null, positiveTerms: string[] }}
   */
  function compileFtsEntries(entries) {
    /** @type {string[]} */
    const positiveParts = [];
    /** @type {string[]} */
    const negatedExprs = [];
    /** @type {string[]} */
    const positiveTerms = [];
    let pendingOr = false;

    for (const entry of entries) {
      if (entry.kind === 'or') {
        if (positiveParts.length > 0) {
          pendingOr = true;
        }
        continue;
      }

      const expr = formatFtsColumnExpr(entry.target, entry.phrase);
      if (!expr) continue;

      if (entry.negated) {
        negatedExprs.push(expr);
        pendingOr = false;
        continue;
      }

      const joinedWords = entry.words.join(' ');
      if (joinedWords && !positiveTerms.includes(joinedWords)) {
        positiveTerms.push(joinedWords);
      }
      if (pendingOr && positiveParts.length > 0) {
        positiveParts.push('OR', expr);
      } else {
        positiveParts.push(expr);
      }
      pendingOr = false;
    }

    const positiveExpr = positiveParts.join(' ');
    const negationExpr = negatedExprs.map((expr) => `NOT ${expr}`).join(' ');

    if (!positiveExpr) {
      return {
        text: negationExpr,
        standaloneNegation: negatedExprs.length
          ? negatedExprs.join(' OR ')
          : null,
        positiveTerms,
      };
    }
    if (!negationExpr) {
      return { text: positiveExpr, standaloneNegation: null, positiveTerms };
    }
    const wrappedPositive = positiveParts.includes('OR')
      ? `(${positiveExpr})`
      : positiveExpr;
    return {
      text: `${wrappedPositive} ${negationExpr}`,
      standaloneNegation: null,
      positiveTerms,
    };
  }

  /**
   * @param {SearchFilters} filters
   * @param {'excludeFeeds' | 'excludeCategories' | 'title' | 'excludeTitle' | 'author' | 'excludeAuthor' | 'content' | 'excludeContent' | 'url' | 'excludeUrl' | 'domain' | 'excludeDomain'} key
   * @param {string} value
   */
  function pushSearchFilterValue(filters, key, value) {
    const existing = filters[key];
    if (existing) {
      existing.push(value);
    } else {
      filters[key] = [value];
    }
  }

  /**
   * @param {SearchFilters} filters
   * @param {string} rawValue
   * @param {boolean} negated
   * @param {number} now
   */
  function applySearchDateOperator(filters, rawValue, negated, now) {
    if (negated) {
      throw new OfflineSearchQueryError('Date filters do not support negation');
    }
    const value = unquoteSearchValue(rawValue);
    if (!value) {
      throw new OfflineSearchQueryError('date requires a value');
    }
    const slashIndex = value.indexOf('/');
    if (slashIndex !== -1) {
      const startPart = value.slice(0, slashIndex).trim();
      const endPart = value.slice(slashIndex + 1).trim();
      if (!startPart && !endPart) {
        throw new OfflineSearchQueryError(
          'date must be an ISO date, YYYY-MM-DD, or relative span (e.g. 24h, 7d, P1W)',
        );
      }
      if (startPart) {
        filters.after = parseSearchDate(startPart, 'date', now);
      } else {
        delete filters.after;
      }
      if (endPart) {
        filters.before = parseSearchDate(endPart, 'date', now);
      } else {
        delete filters.before;
      }
      return;
    }

    const exactDayMatch = value.match(STRICT_ISO_DATE_ONLY_RE);
    if (exactDayMatch) {
      const startOfDay = parseSearchDate(value, 'date', now);
      filters.after = startOfDay;
      filters.before = startOfDay + 86_400_000;
      return;
    }

    filters.after = parseSearchDate(value, 'date', now);
    delete filters.before;
  }

  /**
   * @param {string} rawValue
   * @returns {ExplicitSearchStateFilter[]}
   */
  function parseStateTokenValues(rawValue) {
    const unquoted = unquoteSearchValue(rawValue);
    if (!unquoted) {
      throw new OfflineSearchQueryError('is requires a value');
    }
    const rawParts = unquoted.toLowerCase().split(',');
    /** @type {ExplicitSearchStateFilter[]} */
    const states = [];
    for (const rawPart of rawParts) {
      const state = rawPart.trim();
      if (!state) {
        throw new OfflineSearchQueryError('is requires a value');
      }
      if (!isExplicitSearchStateFilter(state)) {
        throw new OfflineSearchQueryError(`Unsupported is:${state} filter`);
      }
      states.push(state);
    }
    return states;
  }

  /**
   * @param {SearchFilters} filters
   */
  function clearStateFilters(filters) {
    delete filters.unread;
    delete filters.read;
    delete filters.saved;
    delete filters.hidden;
    delete filters.excludeHidden;
    delete filters.rejected;
  }

  /**
   * @param {SearchFilters} filters
   * @param {ExplicitSearchStateFilter} state
   * @param {boolean} negated
   */
  function applyRecognizedStateFilter(filters, state, negated) {
    if (negated) {
      if (state === 'unread') {
        clearStateFilters(filters);
        filters.read = true;
        return;
      }
      if (state === 'read') {
        clearStateFilters(filters);
        filters.unread = true;
        return;
      }
      if (state === 'hidden') {
        clearStateFilters(filters);
        filters.excludeHidden = true;
        return;
      }
      throw new OfflineSearchQueryError(`Unsupported -is:${state} filter`);
    }
    clearStateFilters(filters);
    filters[state] = true;
  }

  /**
   * @param {SearchFilters} filters
   * @returns {boolean}
   */
  function hasSearchFilters(filters) {
    return Object.values(filters).some((val) =>
      Array.isArray(val) ? val.length > 0 : val !== undefined,
    );
  }

  /**
   * @param {string} rawQuery
   * @param {{ now?: number }} [options]
   * @returns {ParsedSearchQuery}
   */
  function parseOfflineSearchQuery(rawQuery, options = {}) {
    const queryStr = rawQuery.trim();
    if (queryStr.length > MAX_SEARCH_LENGTH) {
      throw new OfflineSearchQueryError(
        `Search queries are limited to ${MAX_SEARCH_LENGTH} characters`,
      );
    }

    const now = options.now ?? Date.now();
    /** @type {SearchFilters} */
    const filters = {};
    /** @type {FtsTokenEntry[]} */
    const ftsEntries = [];
    const tokens = tokenizeSearchInput(queryStr);

    for (let i = 0; i < tokens.length; i += 1) {
      const rawToken = tokens[i];

      if (rawToken === 'OR') {
        ftsEntries.push({ kind: 'or' });
        continue;
      }

      let negated = false;
      let candidate = rawToken;

      if (rawToken === 'NOT') {
        if (i + 1 < tokens.length) {
          const next = tokens[i + 1];
          if (next !== 'OR' && next !== 'NOT') {
            negated = true;
            i += 1;
            candidate = next;
            if (candidate.startsWith('-') && candidate.length > 1) {
              candidate = candidate.slice(1);
            }
          } else {
            continue;
          }
        } else {
          continue;
        }
      } else if (rawToken.startsWith('-') && rawToken.length > 1) {
        negated = true;
        candidate = rawToken.slice(1);
      }

      const operator = isQuotedSearchToken(candidate)
        ? null
        : candidate.match(/^([a-z][a-z_]*)\s*:(.*)$/i);

      if (!operator || !KNOWN_SEARCH_OPERATORS.has(operator[1].toLowerCase())) {
        const words = extractPhraseWords(candidate);
        const phrase = words.length
          ? `"${words.join(' ').replace(/"/g, '""')}"`
          : '';
        if (phrase) {
          ftsEntries.push({
            kind: 'term',
            target: 'all',
            phrase,
            words,
            negated,
          });
        }
        continue;
      }

      const name = operator[1].toLowerCase();
      const value = unquoteSearchValue(operator[2]);
      if (!value) {
        throw new OfflineSearchQueryError(`${name} requires a value`);
      }

      switch (name) {
        case 'feed':
        case 'from':
          if (negated) {
            pushSearchFilterValue(filters, 'excludeFeeds', value);
          } else {
            filters.feed = value;
          }
          break;
        case 'category': {
          const normalizedCat = normalizeCategoryValue(value);
          if (!normalizedCat) {
            throw new OfflineSearchQueryError('category requires a value');
          }
          if (negated) {
            pushSearchFilterValue(filters, 'excludeCategories', normalizedCat);
          } else {
            filters.category = normalizedCat;
          }
          break;
        }
        case 'before':
          if (negated) {
            throw new OfflineSearchQueryError(
              'before filter does not support negation',
            );
          }
          filters.before = parseSearchDate(value, 'before', now);
          break;
        case 'after':
          if (negated) {
            throw new OfflineSearchQueryError(
              'after filter does not support negation',
            );
          }
          filters.after = parseSearchDate(value, 'after', now);
          break;
        case 'date':
          applySearchDateOperator(filters, value, negated, now);
          break;
        case 'is': {
          const states = parseStateTokenValues(operator[2]);
          for (const state of states) {
            applyRecognizedStateFilter(filters, state, negated);
          }
          break;
        }
        case 'title':
        case 'intitle':
        case 'author':
        case 'content':
        case 'intext': {
          const words = extractPhraseWords(value);
          const phrase = words.length
            ? `"${words.join(' ').replace(/"/g, '""')}"`
            : '';
          if (!phrase) {
            throw new OfflineSearchQueryError(
              `${name} requires a searchable word`,
            );
          }
          /** @type {'title' | 'author' | 'content'} */
          const target =
            name === 'author'
              ? 'author'
              : name === 'content' || name === 'intext'
                ? 'content'
                : 'title';
          const filterKey =
            target === 'author'
              ? negated
                ? 'excludeAuthor'
                : 'author'
              : target === 'content'
                ? negated
                  ? 'excludeContent'
                  : 'content'
                : negated
                  ? 'excludeTitle'
                  : 'title';
          pushSearchFilterValue(filters, filterKey, value);
          ftsEntries.push({
            kind: 'term',
            target,
            phrase,
            words,
            negated,
          });
          break;
        }
        case 'url':
        case 'inurl': {
          const cleaned = value.trim();
          if (!cleaned) {
            throw new OfflineSearchQueryError(`${name} requires a value`);
          }
          if (negated) pushSearchFilterValue(filters, 'excludeUrl', cleaned);
          else pushSearchFilterValue(filters, 'url', cleaned);
          break;
        }
        case 'domain': {
          const domain = normalizeDomainFilter(value);
          if (negated) pushSearchFilterValue(filters, 'excludeDomain', domain);
          else filters.domain = [domain];
          break;
        }
      }
    }

    const compiled = compileFtsEntries(ftsEntries);
    const hasFilters = hasSearchFilters(filters);
    if (queryStr && !compiled.text && !hasFilters) {
      throw new OfflineSearchQueryError(EMPTY_SEARCH_QUERY_MESSAGE);
    }

    return {
      text: compiled.text,
      standaloneNegation: compiled.standaloneNegation,
      positiveTerms: compiled.positiveTerms,
      ftsEntries,
      filters,
      tokens,
    };
  }

  /**
   * @param {Pick<ParsedSearchQuery, 'text' | 'filters'>} parsed
   * @param {SearchSort} [requestedSort]
   * @returns {SearchSort}
   */
  function resolveOfflineSearchSort(parsed, requestedSort) {
    if (
      requestedSort !== undefined &&
      requestedSort !== 'recent' &&
      requestedSort !== 'oldest' &&
      requestedSort !== 'relevance'
    ) {
      throw new OfflineSearchQueryError(
        'sort must be recent, oldest, or relevance',
      );
    }
    if (!parsed.text && !hasSearchFilters(parsed.filters)) {
      return requestedSort === 'oldest' ? 'oldest' : 'recent';
    }
    if (requestedSort !== undefined) {
      return requestedSort;
    }
    return parsed.text ? 'relevance' : 'recent';
  }

  /**
   * @param {string} source
   * @param {number} start
   * @returns {number}
   */
  function findSearchTagEnd(source, start) {
    let quote = 0;
    for (let i = start; i < source.length; i += 1) {
      const code = source.charCodeAt(i);
      if (quote !== 0) {
        if (code === quote) quote = 0;
      } else if (code === 0x22 || code === 0x27) {
        quote = code;
      } else if (code === 0x3e) {
        return i;
      }
    }
    return -1;
  }

  /**
   * @param {string} source
   * @param {number} attrStart
   * @param {number} openEnd
   * @returns {boolean}
   */
  function isSearchSelfClosingOpenTag(source, attrStart, openEnd) {
    let pos = openEnd - 1;
    while (pos >= attrStart) {
      const code = source.charCodeAt(pos);
      if (
        code !== 0x20 &&
        code !== 0x09 &&
        code !== 0x0a &&
        code !== 0x0c &&
        code !== 0x0d
      ) {
        break;
      }
      pos -= 1;
    }
    return pos >= attrStart && source.charCodeAt(pos) === 0x2f;
  }

  /**
   * @param {string} source
   * @param {number} start
   * @param {'script' | 'style'} tagName
   * @returns {number}
   */
  function findSearchRawTextCloseEnd(source, start, tagName) {
    const lower = source.toLowerCase();
    const needle = `</${tagName}`;
    let searchPos = start;
    while (searchPos < source.length) {
      const closeIdx = lower.indexOf(needle, searchPos);
      if (closeIdx === -1) return -1;
      const afterIdx = closeIdx + needle.length;
      if (afterIdx >= source.length) return -1;
      const afterCode = source.charCodeAt(afterIdx);
      const isCont =
        (afterCode >= 0x41 && afterCode <= 0x5a) ||
        (afterCode >= 0x61 && afterCode <= 0x7a) ||
        (afterCode >= 0x30 && afterCode <= 0x39) ||
        afterCode === 0x2d ||
        afterCode === 0x5f ||
        afterCode === 0x3a;
      if (!isCont) {
        const gtIdx = source.indexOf('>', afterIdx);
        return gtIdx === -1 ? -1 : gtIdx + 1;
      }
      searchPos = afterIdx;
    }
    return -1;
  }

  /**
   * @param {string} value
   * @returns {string}
   */
  function unwrapSearchCdataLinear(value) {
    let cdataStart = value.indexOf('<![CDATA[');
    if (cdataStart === -1) return value;

    /** @type {string[]} */
    const parts = [];
    let cursor = 0;
    while (cdataStart !== -1) {
      if (cdataStart > cursor) parts.push(value.slice(cursor, cdataStart));
      const contentStart = cdataStart + 9;
      const cdataEnd = value.indexOf(']]>', contentStart);
      if (cdataEnd === -1) {
        parts.push(value.slice(contentStart));
        cursor = value.length;
        break;
      }
      parts.push(value.slice(contentStart, cdataEnd));
      cursor = cdataEnd + 3;
      cdataStart = value.indexOf('<![CDATA[', cursor);
    }
    if (cursor < value.length) parts.push(value.slice(cursor));
    return parts.join('');
  }

  /**
   * @param {string} rawValue
   * @returns {string}
   */
  function stripRawSearchHtmlMarkup(rawValue) {
    const source = unwrapSearchCdataLinear(rawValue);
    let firstLt = source.indexOf('<');
    if (firstLt === -1) return source;

    /** @type {string[]} */
    const chunks = [];
    let textStart = 0;
    let scanPos = firstLt;

    while (scanPos < source.length) {
      const lt = firstLt !== -1 ? firstLt : source.indexOf('<', scanPos);
      firstLt = -1;
      if (lt === -1 || lt + 1 >= source.length) break;

      if (source.startsWith('<!--', lt)) {
        if (lt > textStart) chunks.push(source.slice(textStart, lt));
        chunks.push(' ');
        if (source.charCodeAt(lt + 4) === 0x3e) {
          textStart = lt + 5;
          scanPos = textStart;
          continue;
        }
        if (
          source.charCodeAt(lt + 4) === 0x2d &&
          source.charCodeAt(lt + 5) === 0x3e
        ) {
          textStart = lt + 6;
          scanPos = textStart;
          continue;
        }
        const commentEnd = source.indexOf('-->', lt + 4);
        if (commentEnd === -1) {
          textStart = source.length;
          break;
        }
        textStart = commentEnd + 3;
        scanPos = textStart;
        continue;
      }

      if (source.charCodeAt(lt + 1) === 0x3f) {
        if (lt > textStart) chunks.push(source.slice(textStart, lt));
        chunks.push(' ');
        const piEnd = source.indexOf('?>', lt + 2);
        if (piEnd === -1) {
          textStart = source.length;
          break;
        }
        textStart = piEnd + 2;
        scanPos = textStart;
        continue;
      }

      const head = source.slice(lt + 1, lt + 8).toLowerCase();
      if (
        head.startsWith('script') &&
        (lt + 7 >= source.length || !/[a-z0-9_:-]/i.test(source.charAt(lt + 7)))
      ) {
        if (lt > textStart) chunks.push(source.slice(textStart, lt));
        chunks.push(' ');
        const openEnd = findSearchTagEnd(source, lt + 7);
        if (openEnd === -1) {
          textStart = source.length;
          break;
        }
        if (isSearchSelfClosingOpenTag(source, lt + 7, openEnd)) {
          textStart = openEnd + 1;
          scanPos = textStart;
          continue;
        }
        const closeEnd = findSearchRawTextCloseEnd(
          source,
          openEnd + 1,
          'script',
        );
        if (closeEnd === -1) {
          textStart = source.length;
          break;
        }
        textStart = closeEnd;
        scanPos = textStart;
        continue;
      }

      if (
        head.startsWith('style') &&
        (lt + 6 >= source.length || !/[a-z0-9_:-]/i.test(source.charAt(lt + 6)))
      ) {
        if (lt > textStart) chunks.push(source.slice(textStart, lt));
        chunks.push(' ');
        const openEnd = findSearchTagEnd(source, lt + 6);
        if (openEnd === -1) {
          textStart = source.length;
          break;
        }
        if (isSearchSelfClosingOpenTag(source, lt + 6, openEnd)) {
          textStart = openEnd + 1;
          scanPos = textStart;
          continue;
        }
        const closeEnd = findSearchRawTextCloseEnd(
          source,
          openEnd + 1,
          'style',
        );
        if (closeEnd === -1) {
          textStart = source.length;
          break;
        }
        textStart = closeEnd;
        scanPos = textStart;
        continue;
      }

      const c1 = source.charCodeAt(lt + 1);
      const isStartOrDecl =
        (c1 >= 0x41 && c1 <= 0x5a) || (c1 >= 0x61 && c1 <= 0x7a) || c1 === 0x21;
      const c2 = source.charCodeAt(lt + 2);
      const isCloseTag =
        c1 === 0x2f &&
        ((c2 >= 0x41 && c2 <= 0x5a) || (c2 >= 0x61 && c2 <= 0x7a));
      if (isStartOrDecl || isCloseTag) {
        if (lt > textStart) chunks.push(source.slice(textStart, lt));
        chunks.push(' ');
        const tagEnd = findSearchTagEnd(source, isCloseTag ? lt + 3 : lt + 2);
        if (tagEnd === -1) {
          textStart = source.length;
          break;
        }
        textStart = tagEnd + 1;
        scanPos = textStart;
        continue;
      }

      scanPos = lt + 1;
    }

    if (textStart < source.length) {
      chunks.push(source.slice(textStart));
    }
    return chunks.length === 1 ? chunks[0] : chunks.join('');
  }

  /**
   * @param {string | null | undefined} value
   * @returns {string}
   */
  function stripSearchHtml(value) {
    if (!value) return '';
    return decodeOfflineEntities(stripRawSearchHtmlMarkup(value))
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * @param {string} value
   * @returns {string}
   */
  function foldSearchDiacritics(value) {
    return value
      .normalize('NFD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase();
  }

  /**
   * @param {string} raw
   * @returns {string[]}
   */
  function tokenizeNormalizedWords(raw) {
    return extractPhraseWords(foldSearchDiacritics(raw));
  }

  /**
   * @param {readonly string[]} fieldTokens
   * @param {readonly string[]} phraseTokens
   * @returns {number}
   */
  function countPhraseOccurrences(fieldTokens, phraseTokens) {
    const phraseLen = phraseTokens.length;
    if (phraseLen === 0 || fieldTokens.length < phraseLen) return 0;
    let matches = 0;
    const limit = fieldTokens.length - phraseLen;
    for (let i = 0; i <= limit; i += 1) {
      let matched = true;
      for (let j = 0; j < phraseLen; j += 1) {
        if (fieldTokens[i + j] !== phraseTokens[j]) {
          matched = false;
          break;
        }
      }
      if (matched) matches += 1;
    }
    return matches;
  }

  /**
   * @param {string} rawUrl
   * @returns {string}
   */
  function extractUrlHost(rawUrl) {
    const trimmed = rawUrl.trim().toLowerCase();
    if (!trimmed) return '';
    try {
      return new URL(trimmed).hostname.toLowerCase();
    } catch {
      let rest = trimmed.includes('://')
        ? trimmed.slice(trimmed.indexOf('://') + 3)
        : trimmed;
      rest = rest.split(/[/?#]/)[0] ?? '';
      const atIdx = rest.lastIndexOf('@');
      if (atIdx !== -1) rest = rest.slice(atIdx + 1);
      return rest.replace(/:\d+$/, '');
    }
  }

  /**
   * @param {string} articleUrl
   * @param {string} domainFilter
   * @returns {boolean}
   */
  function matchesDomainHost(articleUrl, domainFilter) {
    const host = extractUrlHost(articleUrl);
    if (!host) return false;
    const target = domainFilter.trim().toLowerCase();
    return host === target || host.endsWith(`.${target}`);
  }

  /**
   * @typedef {'id' | 'exact' | 'substring'} FeedPredicateMatchMode
   */

  /**
   * @param {string} value
   * @returns {string}
   */
  function trimFeedUrlSlash(value) {
    return value.length > 1 ? value.replace(/\/+$/, '') : value;
  }

  /**
   * @param {string} needleRaw
   * @param {readonly { id: string, title: string, url: string, siteUrl: string }[]} catalog
   * @returns {FeedPredicateMatchMode}
   */
  function resolveFeedPredicateMatchMode(needleRaw, catalog) {
    const needle = needleRaw.trim().toLowerCase();
    if (!needle) return 'substring';
    if (catalog.some((entry) => entry.id === needle)) {
      return 'id';
    }
    const normalizedNeedleUrl = trimFeedUrlSlash(needle);
    if (
      catalog.some(
        (entry) =>
          entry.title === needle ||
          entry.url === needle ||
          (Boolean(entry.url) &&
            trimFeedUrlSlash(entry.url) === normalizedNeedleUrl) ||
          entry.siteUrl === needle ||
          (Boolean(entry.siteUrl) &&
            trimFeedUrlSlash(entry.siteUrl) === normalizedNeedleUrl),
      )
    ) {
      return 'exact';
    }
    return 'substring';
  }

  /**
   * @param {CachedSearchableArticle} article
   * @param {string} needleRaw
   * @param {SearchFeedMetadata} [fallbackFeed]
   * @param {FeedPredicateMatchMode} [matchMode]
   * @returns {boolean}
   */
  function matchesFeedPredicate(article, needleRaw, fallbackFeed, matchMode) {
    const needle = needleRaw.trim().toLowerCase();
    if (!needle) return false;
    const feedId = (article.feed_id ?? '').trim().toLowerCase();
    if (matchMode === 'id') {
      return feedId === needle;
    }
    const normalizedNeedleUrl = trimFeedUrlSlash(needle);
    const feedTitle = (article.feed_title ?? fallbackFeed?.title ?? '')
      .trim()
      .toLowerCase();
    const feedUrl = (article.feed_url ?? fallbackFeed?.url ?? '')
      .trim()
      .toLowerCase();
    const feedSiteUrl = (article.feed_site_url ?? fallbackFeed?.site_url ?? '')
      .trim()
      .toLowerCase();
    const matchesExactMeta =
      feedTitle === needle ||
      feedUrl === needle ||
      (Boolean(feedUrl) && trimFeedUrlSlash(feedUrl) === normalizedNeedleUrl) ||
      feedSiteUrl === needle ||
      (Boolean(feedSiteUrl) &&
        trimFeedUrlSlash(feedSiteUrl) === normalizedNeedleUrl);
    if (matchMode === 'exact') {
      return matchesExactMeta;
    }
    if (matchMode === 'substring') {
      return feedTitle.includes(needle);
    }
    return feedId === needle || matchesExactMeta || feedTitle.includes(needle);
  }

  /**
   * @param {CachedSearchableArticle} article
   * @param {string} needleRaw
   * @param {string} resolvedFeedCategory
   * @returns {boolean}
   */
  function matchesCategoryPredicate(article, needleRaw, resolvedFeedCategory) {
    const needle = normalizeCategoryKeyValue(needleRaw);
    if (!needle) return false;
    const feedCatLower = normalizeCategoryKeyValue(resolvedFeedCategory);
    const itemCatsLower = (article.categories ?? '').toLowerCase();
    return feedCatLower === needle || itemCatsLower.includes(needle);
  }

  /**
   * @typedef {{
   *   readonly target: FtsFieldTarget,
   *   readonly foldedPhrase: readonly string[],
   *   readonly negated: boolean,
   *   readonly candidateWeights: readonly FieldWeightEntry[]
   * }} CompiledFtsClause
   */

  /**
   * @typedef {{
   *   readonly negatedClauses: readonly CompiledFtsClause[],
   *   readonly orGroups: ReadonlyArray<readonly CompiledFtsClause[]>,
   *   readonly hasPositiveClauses: boolean,
   *   readonly uniquePositiveClauses: readonly CompiledFtsClause[]
   * }} CompiledOfflineFtsPlan
   */

  /** @type {WeakMap<readonly FtsTokenEntry[], CompiledOfflineFtsPlan>} */
  const compiledFtsPlanCache = new WeakMap();

  /**
   * @param {FtsFieldTarget} target
   * @returns {readonly FieldWeightEntry[]}
   */
  function candidateWeightsForTarget(target) {
    if (target === 'title') return TITLE_FIELD_WEIGHTS;
    if (target === 'author') return AUTHOR_FIELD_WEIGHTS;
    if (target === 'content') return CONTENT_FIELD_WEIGHTS;
    return SEARCH_FIELD_WEIGHTS;
  }

  /**
   * @param {FtsClauseItem} item
   * @returns {CompiledFtsClause}
   */
  function compileFtsClause(item) {
    const foldedPhrase = item.words
      .map((word) => foldSearchDiacritics(word))
      .filter(Boolean);
    return {
      target: item.target,
      foldedPhrase,
      negated: item.negated,
      candidateWeights: candidateWeightsForTarget(item.target),
    };
  }

  /**
   * @param {readonly FtsTokenEntry[]} entries
   * @returns {CompiledOfflineFtsPlan}
   */
  function getCompiledOfflineFtsPlan(entries) {
    const cached = compiledFtsPlanCache.get(entries);
    if (cached !== undefined) return cached;

    /** @type {CompiledFtsClause[]} */
    const negatedClauses = [];
    /** @type {CompiledFtsClause[][]} */
    const orGroups = [];
    /** @type {CompiledFtsClause[]} */
    const positiveClauses = [];
    let pendingOr = false;

    for (const entry of entries) {
      if (entry.kind === 'or') {
        if (orGroups.length > 0) pendingOr = true;
        continue;
      }
      const compiled = compileFtsClause(entry);
      if (entry.negated) {
        negatedClauses.push(compiled);
        pendingOr = false;
        continue;
      }
      positiveClauses.push(compiled);
      if (pendingOr && orGroups.length > 0) {
        orGroups[orGroups.length - 1].push(compiled);
      } else {
        orGroups.push([compiled]);
      }
      pendingOr = false;
    }

    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {CompiledFtsClause[]} */
    const uniquePositiveClauses = [];
    for (const clause of positiveClauses) {
      if (clause.foldedPhrase.length === 0) continue;
      const signature = `${clause.target}:${clause.foldedPhrase.join(' ')}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      uniquePositiveClauses.push(clause);
    }

    /** @type {CompiledOfflineFtsPlan} */
    const plan = {
      negatedClauses,
      orGroups,
      hasPositiveClauses: positiveClauses.length > 0,
      uniquePositiveClauses,
    };
    compiledFtsPlanCache.set(entries, plan);
    return plan;
  }

  /**
   * @param {CompiledFtsClause} clause
   * @param {TokenizedArticleFields} fields
   * @returns {boolean}
   */
  function clauseMatchesFields(clause, fields) {
    const phrase = clause.foldedPhrase;
    if (phrase.length === 0) return true;
    if (clause.target === 'title') {
      return countPhraseOccurrences(fields.title, phrase) > 0;
    }
    if (clause.target === 'author') {
      return countPhraseOccurrences(fields.author, phrase) > 0;
    }
    if (clause.target === 'content') {
      return (
        countPhraseOccurrences(fields.summary, phrase) > 0 ||
        countPhraseOccurrences(fields.content, phrase) > 0
      );
    }
    for (const { key } of SEARCH_FIELD_WEIGHTS) {
      if (countPhraseOccurrences(fields[key], phrase) > 0) {
        return true;
      }
    }
    return false;
  }

  /**
   * @param {CompiledOfflineFtsPlan} plan
   * @param {TokenizedArticleFields} fields
   * @returns {boolean}
   */
  function evaluateOfflineFtsClauses(plan, fields) {
    for (const negated of plan.negatedClauses) {
      if (clauseMatchesFields(negated, fields)) {
        return false;
      }
    }

    for (const group of plan.orGroups) {
      if (!group.some((clause) => clauseMatchesFields(clause, fields))) {
        return false;
      }
    }

    return true;
  }

  /**
   * @param {Pick<CachedSearchableArticle, 'published_at' | 'fetched_at'>} article
   * @returns {number | null}
   */
  function effectivePublicationTimestamp(article) {
    if (isFiniteNum(article.published_at)) {
      return article.published_at;
    }
    if (isFiniteNum(article.fetched_at)) {
      return article.fetched_at;
    }
    return null;
  }

  /**
   * @param {CachedSearchableArticle} article
   * @returns {number | null}
   */
  function effectiveReadTimestamp(article) {
    for (const candidate of [
      article.read_at,
      article.updated_at,
      article.fetched_at,
      article.updatedAt,
      article.published_at,
    ]) {
      if (isFiniteNum(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  /**
   * @param {CachedSearchableArticle} article
   * @param {number} nowMs
   * @returns {number}
   */
  function computeOfflinePersonalizedRankScore(article, nowMs) {
    if (isFiniteNum(article.offline_rank_score)) {
      return article.offline_rank_score;
    }
    if (isFiniteNum(article.rank_score)) {
      return article.rank_score;
    }
    const baseScore =
      isFiniteNum(article.combined_score) && article.combined_score !== 0
        ? article.combined_score
        : isFiniteNum(article.heuristic_score)
          ? article.heuristic_score
          : 0;
    // Mirror scoreWithFreshness in src/lib/publication-freshness.ts.
    const now = Math.floor(nowMs / 1000) * 1000;
    const published = article.published_at;
    const dated = isFiniteNum(published) && published <= now + 5 * 60_000;
    const timestamp = dated ? published : article.fetched_at;
    if (!isFiniteNum(timestamp)) return baseScore;
    const days = Math.max(0, (now - timestamp) / 86_400_000);
    const bonus = !dated
      ? 0
      : days <= 1
        ? 8
        : days <= 3
          ? 4
          : days <= 7
            ? 2
            : 0;
    return baseScore + bonus - Math.min(10, days / 45);
  }

  /**
   * @param {CachedSearchableArticle} article
   * @param {number} nowMs
   * @returns {number}
   */
  function computeOfflineBaseRankScore(article, nowMs) {
    if (isFiniteNum(article.offline_base_rank_score)) {
      return article.offline_base_rank_score;
    }
    return computeOfflinePersonalizedRankScore(article, nowMs);
  }

  /**
   * @param {TokenizedArticleFields} fields
   * @param {readonly CompiledFtsClause[]} uniquePositiveClauses
   * @param {number} personalizedRank
   * @returns {number}
   */
  function scorePositiveFtsRelevance(
    fields,
    uniquePositiveClauses,
    personalizedRank,
  ) {
    let lexicalScore = 0;

    for (const clause of uniquePositiveClauses) {
      const phrase = clause.foldedPhrase;
      let matchedAny = false;
      for (const { key, weight } of clause.candidateWeights) {
        const count = countPhraseOccurrences(fields[key], phrase);
        if (count > 0) {
          matchedAny = true;
          lexicalScore += (count / (count + 1.2)) * weight;
        }
      }
      if (matchedAny) {
        lexicalScore += 10;
      }
    }

    const clampedRank = Math.max(-25, Math.min(120, personalizedRank));
    return lexicalScore + 0.05 * clampedRank;
  }

  /**
   * @param {CachedSearchableArticle} article
   * @param {ParsedSearchQuery} parsed
   * @param {{
   *   fallbackFeed?: SearchFeedMetadata,
   *   sort: SearchSort,
   *   nowMs: number,
   *   constrainToVisibleStream: boolean,
   *   ftsPlan?: CompiledOfflineFtsPlan,
   *   feedMatchModes?: Map<string, FeedPredicateMatchMode>
   * }} options
   * @returns {{ matched: boolean, score: number, sortTimestamp: number }}
   */
  function evaluateSingleArticleMatch(article, parsed, options) {
    const { filters } = parsed;
    const {
      fallbackFeed,
      sort,
      nowMs,
      constrainToVisibleStream,
      feedMatchModes,
    } = options;

    const isRead = Boolean(article.read);
    const isSaved = Boolean(article.saved);
    const isHidden = Boolean(article.hidden);
    const isRejected = Boolean(article.rejected || article.thumbs_down);
    const isPureHideOnOpenRead =
      isRead &&
      article.cleared_at == null &&
      (Boolean(article.hide_on_open || article.hidden_by_open) ||
        article.hide_reason === HIDE_ON_OPEN) &&
      article.hide_reason !== MANUAL_HIDE &&
      article.hide_reason !== PREFERENCE_MODEL &&
      article.hide_reason !== FILTER_RULE &&
      article.hide_reason !== REJECTED &&
      !isRejected;

    if (article.cleared_at != null && !isSaved) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }

    const rawEnabled = article.feed_enabled ?? fallbackFeed?.enabled;
    const isFeedEnabled = rawEnabled !== false && rawEnabled !== 0;

    if (constrainToVisibleStream) {
      if (
        !filters.feed &&
        !filters.saved &&
        !filters.hidden &&
        !filters.rejected &&
        !isFeedEnabled
      ) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }

      if (filters.excludeHidden) {
        if (isHidden || (!filters.rejected && !filters.saved && isRejected)) {
          return { matched: false, score: 0, sortTimestamp: 0 };
        }
      } else if (!filters.hidden && !filters.rejected && !filters.saved) {
        if ((isHidden && !isPureHideOnOpenRead) || isRejected) {
          return { matched: false, score: 0, sortTimestamp: 0 };
        }
      }
    } else if (filters.excludeHidden && isHidden) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }

    if (filters.unread && isRead) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
    if (filters.read && !isRead) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
    if (filters.saved && !isSaved) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
    if (filters.hidden && !isHidden) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
    if (filters.rejected && !isRejected) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }

    if (
      filters.feed &&
      !matchesFeedPredicate(
        article,
        filters.feed,
        fallbackFeed,
        feedMatchModes?.get(filters.feed.trim().toLowerCase()),
      )
    ) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
    if (
      filters.excludeFeeds?.some((f) =>
        matchesFeedPredicate(
          article,
          f,
          fallbackFeed,
          feedMatchModes?.get(f.trim().toLowerCase()),
        ),
      )
    ) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }

    /** @type {string | undefined} */
    let cachedResolvedFeedCategory;
    const getResolvedFeedCategory = () => {
      if (cachedResolvedFeedCategory === undefined) {
        cachedResolvedFeedCategory = normalizeCategoryValue(
          article.feed_category ?? fallbackFeed?.category ?? '',
        );
      }
      return cachedResolvedFeedCategory;
    };

    if (
      filters.category &&
      !matchesCategoryPredicate(
        article,
        filters.category,
        getResolvedFeedCategory(),
      )
    ) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
    if (
      filters.excludeCategories?.some((c) =>
        matchesCategoryPredicate(article, c, getResolvedFeedCategory()),
      )
    ) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }

    const pubTimestamp = effectivePublicationTimestamp(article);
    if (filters.before !== undefined) {
      if (pubTimestamp === null || !(pubTimestamp < filters.before)) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
    }
    if (filters.after !== undefined) {
      if (pubTimestamp === null || !(pubTimestamp >= filters.after)) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
    }

    if (filters.url?.length || filters.excludeUrl?.length) {
      const lowerUrl = (article.url || '').toLowerCase();
      if (
        filters.url?.some((sub) => !lowerUrl.includes(sub.trim().toLowerCase()))
      ) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
      if (
        filters.excludeUrl?.some((sub) =>
          lowerUrl.includes(sub.trim().toLowerCase()),
        )
      ) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
    }

    if (
      filters.domain?.some((dom) => !matchesDomainHost(article.url || '', dom))
    ) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
    if (
      filters.excludeDomain?.some((dom) =>
        matchesDomainHost(article.url || '', dom),
      )
    ) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }

    const entries = parsed.ftsEntries ?? [];
    const ftsPlan =
      options.ftsPlan ??
      (entries.length > 0 ? getCompiledOfflineFtsPlan(entries) : undefined);
    let score = 0;

    if (ftsPlan !== undefined) {
      const fields = createLazyTokenizedArticleFields(
        article,
        fallbackFeed,
        getResolvedFeedCategory,
      );
      if (!evaluateOfflineFtsClauses(ftsPlan, fields)) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
      if (sort === 'relevance') {
        const personalized = computeOfflinePersonalizedRankScore(
          article,
          nowMs,
        );
        score = ftsPlan.hasPositiveClauses
          ? scorePositiveFtsRelevance(
              fields,
              ftsPlan.uniquePositiveClauses,
              personalized,
            )
          : personalized;
      }
    } else if (sort === 'relevance') {
      score = computeOfflinePersonalizedRankScore(article, nowMs);
    }

    const isReadOrder = Boolean(filters.read && !filters.unread);
    const sortTimestamp = isReadOrder
      ? (effectiveReadTimestamp(article) ?? 0)
      : (pubTimestamp ?? 0);

    return { matched: true, score, sortTimestamp };
  }

  /**
   * @template {CachedSearchableArticle} T
   * @param {readonly T[]} articles
   * @param {{
   *   query?: string,
   *   sort?: SearchSort,
   *   feeds?: readonly SearchFeedMetadata[],
   *   now?: number,
   *   constrainToVisibleStream?: boolean,
   *   preserveRankTieBreakWhenUnqueried?: boolean
   * }} [options]
   * @returns {{ parsed: ParsedSearchQuery, sort: SearchSort, total: number, articles: T[] }}
   */
  function searchOfflineCachedArticles(articles, options = {}) {
    const nowMs = options.now ?? Date.now();
    const rawQuery = options.query ?? '';
    const constrainToVisibleStream = options.constrainToVisibleStream !== false;
    const parsed = parseOfflineSearchQuery(rawQuery, { now: nowMs });
    const hasCriteria = Boolean(
      parsed.text || hasSearchFilters(parsed.filters),
    );
    const sort = resolveOfflineSearchSort(parsed, options.sort);
    const entries = parsed.ftsEntries ?? [];
    const ftsPlan =
      entries.length > 0 ? getCompiledOfflineFtsPlan(entries) : undefined;

    /** @type {Map<string, SearchFeedMetadata>} */
    const feedMap = new Map();
    for (const feed of options.feeds ?? []) {
      if (feed?.id) {
        feedMap.set(feed.id, feed);
      }
    }

    /** @type {Map<string, FeedPredicateMatchMode> | undefined} */
    let feedMatchModes;
    /** @type {string[]} */
    const feedNeedles = [];
    if (parsed.filters.feed) feedNeedles.push(parsed.filters.feed);
    if (parsed.filters.excludeFeeds?.length) {
      feedNeedles.push(...parsed.filters.excludeFeeds);
    }
    if (feedNeedles.length > 0) {
      /** @type {Map<string, { id: string, title: string, url: string, siteUrl: string }>} */
      const catalogByKey = new Map();
      /**
       * @param {{ id?: string | null, title?: string | null, url?: string | null, siteUrl?: string | null }} entry
       */
      const addCatalogEntry = (entry) => {
        const id = (entry.id ?? '').trim().toLowerCase();
        const title = (entry.title ?? '').trim().toLowerCase();
        const url = (entry.url ?? '').trim().toLowerCase();
        const siteUrl = (entry.siteUrl ?? '').trim().toLowerCase();
        if (!id && !title && !url && !siteUrl) return;
        const key = id || `meta:${title}|${url}|${siteUrl}`;
        const existing = catalogByKey.get(key);
        if (existing) {
          if (!existing.title && title) existing.title = title;
          if (!existing.url && url) existing.url = url;
          if (!existing.siteUrl && siteUrl) existing.siteUrl = siteUrl;
        } else {
          catalogByKey.set(key, { id, title, url, siteUrl });
        }
      };
      for (const feed of options.feeds ?? []) {
        addCatalogEntry({
          id: feed.id,
          title: feed.title,
          url: feed.url,
          siteUrl: feed.site_url,
        });
      }
      for (const article of articles) {
        const fallbackFeed = article.feed_id
          ? feedMap.get(article.feed_id)
          : undefined;
        addCatalogEntry({
          id: article.feed_id,
          title: article.feed_title ?? fallbackFeed?.title,
          url: article.feed_url ?? fallbackFeed?.url,
          siteUrl: article.feed_site_url ?? fallbackFeed?.site_url,
        });
      }
      const catalog = Array.from(catalogByKey.values());
      feedMatchModes = new Map();
      for (const needle of feedNeedles) {
        const key = needle.trim().toLowerCase();
        if (!key || feedMatchModes.has(key)) continue;
        feedMatchModes.set(key, resolveFeedPredicateMatchMode(needle, catalog));
      }
    }

    /** @type {Array<{ article: T, score: number, timestamp: number }>} */
    const matched = [];
    for (const article of articles) {
      const fallbackFeed = article.feed_id
        ? feedMap.get(article.feed_id)
        : undefined;
      const evaluation = evaluateSingleArticleMatch(article, parsed, {
        fallbackFeed,
        sort,
        nowMs,
        constrainToVisibleStream,
        ftsPlan,
        feedMatchModes,
      });
      if (!evaluation.matched) continue;
      matched.push({
        article,
        score: evaluation.score,
        timestamp: evaluation.sortTimestamp,
      });
    }

    const preserveRankTieBreak =
      Boolean(options.preserveRankTieBreakWhenUnqueried) && !hasCriteria;

    matched.sort((left, right) => {
      if (sort === 'relevance' && right.score !== left.score) {
        return right.score - left.score;
      }
      if (sort === 'oldest') {
        if (left.timestamp !== right.timestamp) {
          return left.timestamp - right.timestamp;
        }
        return left.article.id.localeCompare(right.article.id);
      }
      if (right.timestamp !== left.timestamp) {
        return right.timestamp - left.timestamp;
      }
      if (
        preserveRankTieBreak &&
        left.timestamp === 0 &&
        right.timestamp === 0
      ) {
        const rankDiff =
          computeOfflinePersonalizedRankScore(right.article, nowMs) -
          computeOfflinePersonalizedRankScore(left.article, nowMs);
        if (rankDiff !== 0) return rankDiff;
      }
      return right.article.id.localeCompare(left.article.id);
    });

    return {
      parsed,
      sort,
      total: matched.length,
      articles: matched.map((entry) => entry.article),
    };
  }

  /**
   * @param {OfflineHideReason} reason
   * @param {RecoveryReasonFilter} filter
   * @returns {boolean}
   */
  function matchesActiveRecoveryReason(reason, filter) {
    if (filter === 'all') return true;
    if (filter === 'actionable') return reason !== HIDE_ON_OPEN;
    return reason === filter;
  }

  /**
   * @param {RecoveryArticle} article
   * @returns {OfflineHideReason}
   */
  function effectiveRecoveryHideReason(article) {
    return (
      resolveOfflineHideReason({
        hidden: article.hidden || true,
        rejected: article.rejected,
        thumbs_down: article.thumbsDown,
        hide_reason: article.hideReason,
      }) ?? MANUAL_HIDE
    );
  }

  /**
   * @param {OfflineHideReason} reason
   * @returns {string}
   */
  function recoveryReasonLabel(reason) {
    if (reason === PREFERENCE_MODEL) return 'Auto-hidden';
    if (reason === FILTER_RULE) return 'Filter rule';
    if (reason === REJECTED) return 'Rejected';
    if (reason === HIDE_ON_OPEN) return 'Hidden on open';
    return 'Manual';
  }

  /**
   * @param {number | null | undefined} timestamp
   * @returns {string}
   */
  function formatRelativeRecoveryTime(timestamp) {
    if (typeof timestamp !== 'number' || !isFiniteNum(timestamp)) {
      return '';
    }
    const diffMs = Math.max(0, Date.now() - timestamp);
    const days = Math.floor(diffMs / 86_400_000);
    if (days <= 0) return 'Today';
    if (days === 1) return 'Yesterday';
    return `${days} days ago`;
  }

  /**
   * @param {RecoveryArticle} left
   * @param {RecoveryArticle} right
   * @returns {number}
   */
  function compareRecoveryOrder(left, right) {
    const leftTime = left.stateChangedAt ?? 0;
    const rightTime = right.stateChangedAt ?? 0;
    if (rightTime !== leftTime) return rightTime - leftTime;
    return right.id.localeCompare(left.id);
  }

  /**
   * @param {URLSearchParams} searchParams
   * @returns {{
   *   reason: RecoveryReasonFilter,
   *   kind: 'hidden' | null,
   *   feedId: string,
   *   searchInput: string,
   *   appliedQuery: string
   * }}
   */
  function parseRecoveryUrlFiltersWithKind(searchParams) {
    const rawReason = (searchParams.get('reason') || '').trim().toLowerCase();
    const matchedReason = RECOVERY_REASON_OPTIONS.find(
      (option) => option.value === rawReason,
    );
    /** @type {RecoveryReasonFilter} */
    let reason = matchedReason ? matchedReason.value : 'actionable';
    /** @type {'hidden' | null} */
    let kind = null;
    if (!matchedReason) {
      const rawKind = (searchParams.get('kind') || '').trim().toLowerCase();
      if (rawKind === 'hidden') {
        kind = 'hidden';
        reason = 'all';
      } else if (rawKind === REJECTED) {
        reason = REJECTED;
      } else if (rawKind === 'all') {
        reason = 'all';
      }
    }
    const feedId = (searchParams.get('feedId') || '').trim();
    const rawQuery = searchParams.get('q');
    return {
      reason,
      kind,
      feedId,
      searchInput: rawQuery ?? '',
      appliedQuery: (rawQuery ?? '').trim(),
    };
  }

  /**
   * @param {{
   *   reason: RecoveryReasonFilter,
   *   kind: 'hidden' | null,
   *   feedId: string,
   *   appliedQuery: string
   * }} filters
   * @returns {string}
   */
  function buildRecoveryUrlSearch(filters) {
    const params = new URLSearchParams();
    if (filters.kind === 'hidden') {
      params.set('kind', 'hidden');
    } else if (filters.reason !== 'actionable') {
      params.set('reason', filters.reason);
    }
    if (filters.feedId) {
      params.set('feedId', filters.feedId);
    }
    if (filters.appliedQuery.trim()) {
      params.set('q', filters.appliedQuery.trim());
    }
    const qs = params.toString();
    return qs ? `?${qs}` : '';
  }

  /**
   * @param {RecoveryArticle} article
   * @returns {CachedSearchableArticle}
   */
  function toRecoverySearchableArticle(article) {
    const cached = article.cached;
    const rawFeedTitle =
      cached?.feed_title !== undefined
        ? cached.feed_title
        : article.feedTitle && article.feedTitle !== 'Unknown source'
          ? article.feedTitle
          : null;
    return {
      id: article.id,
      scope: cached?.scope ?? null,
      url: article.url,
      title: article.title,
      get author() {
        return cached?.author ?? null;
      },
      get summary() {
        return cached?.summary ?? null;
      },
      get content() {
        return cached?.content ?? null;
      },
      categories: cached?.categories ?? null,
      published_at: cached?.published_at ?? null,
      fetched_at: cached?.fetched_at ?? null,
      feed_id: article.feedId ?? cached?.feed_id ?? null,
      feed_title: rawFeedTitle,
      feed_url: cached?.feed_url ?? null,
      feed_site_url: cached?.feed_site_url ?? null,
      feed_category: cached?.feed_category ?? null,
      feed_enabled: cached?.feed_enabled ?? null,
      cleared_at: cached?.cleared_at ?? null,
      read: article.read,
      saved: article.saved,
      hidden: article.hidden,
      thumbs_up: article.thumbsUp ?? cached?.thumbs_up ?? false,
      thumbs_down: article.thumbsDown,
      rejected: article.rejected,
    };
  }

  /**
   * @param {CachedArticle[]} cached
   * @param {{
   *   reason: RecoveryReasonFilter,
   *   feedId: string,
   *   appliedQuery: string
   * }} filters
   * @param {RecoveryFeedOption[]} previousFeeds
   * @param {readonly SearchFeedMetadata[]} feedMetadata
   * @returns {{
   *   articles: Array<RecoveryArticle & { cached: CachedArticle }>,
   *   reasonCounts: RecoveryReasonCounts,
   *   feeds: RecoveryFeedOption[],
   *   errorMessage?: string
   * }}
   */
  function projectOfflineRecoveryArticles(
    cached,
    filters,
    previousFeeds,
    feedMetadata,
  ) {
    /** @type {Map<string, SearchFeedMetadata>} */
    const feedMetaById = new Map();
    for (const feed of feedMetadata) {
      if (feed?.id) feedMetaById.set(feed.id, feed);
    }

    /** @type {Map<string, RecoveryFeedOption>} */
    const previousFeedById = new Map();
    for (const feed of previousFeeds) {
      if (feed?.id) previousFeedById.set(feed.id, feed);
    }

    /** @type {RecoveryReasonCounts} */
    const emptyCounts = {
      actionable: 0,
      all: 0,
      preference_model: 0,
      filter_rule: 0,
      manual_hide: 0,
      rejected: 0,
      hide_on_open: 0,
    };

    const hiddenOrRejected = cached.filter(
      (item) =>
        item.cleared_at == null &&
        Boolean(item.hidden || item.thumbs_down || item.rejected),
    );

    /** @type {Array<RecoveryArticle & { cached: CachedArticle }>} */
    const mapped = hiddenOrRejected
      .map((item) => {
        const rejected = Boolean(item.thumbs_down || item.rejected);
        /** @type {OfflineHideReason} */
        const hideReason =
          resolveOfflineHideReason(item) ?? (rejected ? REJECTED : MANUAL_HIDE);
        const feedMeta = item.feed_id
          ? feedMetaById.get(item.feed_id)
          : undefined;
        return {
          id: item.id,
          title: item.title,
          url: item.url,
          feedId: item.feed_id ?? undefined,
          feedTitle: item.feed_title || feedMeta?.title || 'Unknown source',
          read: Boolean(item.read),
          saved: Boolean(item.saved),
          hidden: Boolean(item.hidden),
          rejected,
          thumbsDown: Boolean(item.thumbs_down),
          thumbsUp: Boolean(item.thumbs_up),
          hideReason,
          stateChangedAt:
            item.state_changed_at ??
            item.updatedAt ??
            item.fetched_at ??
            item.published_at ??
            null,
          cached: item,
        };
      })
      .sort(compareRecoveryOrder);

    /**
     * @param {string} feedId
     * @param {RecoveryArticle} [article]
     * @param {RecoveryFeedOption} [prior]
     * @returns {boolean}
     */
    const resolveFeedEnabled = (feedId, article, prior) => {
      if (article?.cached?.feed_enabled != null) {
        return (
          article.cached.feed_enabled !== false &&
          article.cached.feed_enabled !== 0
        );
      }
      if (prior) return prior.enabled;
      const meta = feedMetaById.get(feedId);
      if (meta?.enabled != null) {
        return meta.enabled !== false && meta.enabled !== 0;
      }
      return true;
    };

    /**
     * @returns {RecoveryFeedOption[]}
     */
    const buildSelectedOnlyFeeds = () => {
      if (!filters.feedId) return [];
      const anyFromSelected = mapped.find((a) => a.feedId === filters.feedId);
      const prior = previousFeedById.get(filters.feedId);
      const meta = feedMetaById.get(filters.feedId);
      return [
        {
          id: filters.feedId,
          title:
            anyFromSelected?.feedTitle ||
            prior?.title ||
            meta?.title ||
            'Selected feed',
          enabled: resolveFeedEnabled(filters.feedId, anyFromSelected, prior),
          count: 0,
        },
      ];
    };

    let queryMatched = mapped;
    const trimmedQuery = filters.appliedQuery.trim();
    if (trimmedQuery) {
      try {
        const searchable = mapped.map(toRecoverySearchableArticle);
        const searchResult = searchOfflineCachedArticles(searchable, {
          query: trimmedQuery,
          sort: 'recent',
          feeds: feedMetadata,
          constrainToVisibleStream: false,
        });
        const matchedIds = new Set(
          searchResult.articles.map((item) => item.id),
        );
        queryMatched = mapped.filter((article) => matchedIds.has(article.id));
      } catch (error) {
        if (error instanceof OfflineSearchQueryError) {
          if (error.message === EMPTY_SEARCH_QUERY_MESSAGE) {
            return {
              articles: [],
              reasonCounts: { ...emptyCounts },
              feeds: buildSelectedOnlyFeeds(),
            };
          }
          return {
            articles: [],
            reasonCounts: { ...emptyCounts },
            feeds: buildSelectedOnlyFeeds(),
            errorMessage: error.message,
          };
        }
        throw error;
      }
    }

    /** @type {Record<string, RecoveryFeedOption>} */
    const feedMap = Object.create(null);
    for (const article of queryMatched) {
      const id = article.feedId || '';
      if (!id) continue;
      const prior = previousFeedById.get(id);
      const enabled = resolveFeedEnabled(id, article, prior);
      const entry =
        feedMap[id] ||
        (feedMap[id] = {
          id,
          title: article.feedTitle || 'Unknown source',
          enabled,
          count: 0,
        });
      if (
        matchesActiveRecoveryReason(
          effectiveRecoveryHideReason(article),
          filters.reason,
        )
      ) {
        entry.count += 1;
      }
    }

    if (filters.feedId && !feedMap[filters.feedId]) {
      const fallback = buildSelectedOnlyFeeds()[0];
      if (fallback) {
        feedMap[filters.feedId] = fallback;
      }
    }

    const feeds = Object.values(feedMap).sort(
      (a, b) =>
        a.title.toLowerCase().localeCompare(b.title.toLowerCase()) ||
        a.id.localeCompare(b.id),
    );

    const feedAndQueryMatched = filters.feedId
      ? queryMatched.filter((article) => article.feedId === filters.feedId)
      : queryMatched;

    /** @type {RecoveryReasonCounts} */
    const reasonCounts = { ...emptyCounts };
    for (const item of feedAndQueryMatched) {
      const reason = effectiveRecoveryHideReason(item);
      reasonCounts[reason] += 1;
      reasonCounts.all += 1;
      if (reason !== HIDE_ON_OPEN) reasonCounts.actionable += 1;
    }

    const filteredArticles = feedAndQueryMatched.filter((item) =>
      matchesActiveRecoveryReason(
        effectiveRecoveryHideReason(item),
        filters.reason,
      ),
    );

    return {
      articles: filteredArticles,
      reasonCounts,
      feeds,
    };
  }

  /**
   * @param {CachedDigest[]} digests
   * @param {CachedArticle[]} ownArticles
   * @param {IDBDatabase} database
   * @param {string | null} scope
   * @param {() => void} rerender
   */
  function renderDigest(digests, ownArticles, database, scope, rerender) {
    const sorted = [...digests].sort(
      (left, right) =>
        Number(isAuthoritativeDigestEntry(right)) -
          Number(isAuthoritativeDigestEntry(left)) ||
        Number(!isHistoricalDigestEntry(right)) -
          Number(!isHistoricalDigestEntry(left)) ||
        right.updatedAt - left.updatedAt,
    );
    const searchParams = new URLSearchParams(location.search);
    const rawDays = searchParams.get('days');
    const requestedDays =
      rawDays && /^\d+$/.test(rawDays) ? Number(rawDays) : 7;
    const requestedCategory = (searchParams.get('category') || '').trim();
    const requestedFeedId = !requestedCategory
      ? (searchParams.get('feedId') || '').trim()
      : '';
    const requestedSignature = (searchParams.get('signature') || '').trim();
    const signatureMatch = requestedSignature
      ? sorted.find((entry) => {
          const payload = entry.payload;
          return (
            payload !== null &&
            typeof payload === 'object' &&
            !Array.isArray(payload) &&
            payload.signature === requestedSignature
          );
        })
      : null;
    const liveCandidates = sorted.filter(
      (entry) => !isHistoricalDigestEntry(entry),
    );
    const windowMatches = liveCandidates.filter((entry) => {
      const payload = entry.payload;
      if (
        payload !== null &&
        typeof payload === 'object' &&
        !Array.isArray(payload)
      ) {
        const entryCat =
          typeof payload.category === 'string' ? payload.category : '';
        const entryFeed =
          typeof payload.feedId === 'string' ? payload.feedId : '';
        if (entryCat !== requestedCategory || entryFeed !== requestedFeedId) {
          return false;
        }
        return payload.windowDays === requestedDays;
      }
      return (
        !requestedCategory &&
        !requestedFeedId &&
        entry.id === 'briefing-' + requestedDays
      );
    });
    const sameScopeFallbacks =
      requestedCategory || requestedFeedId
        ? liveCandidates.filter((entry) => {
            const payload = entry.payload;
            if (
              payload === null ||
              typeof payload !== 'object' ||
              Array.isArray(payload)
            ) {
              return false;
            }
            const entryCat =
              typeof payload.category === 'string' ? payload.category : '';
            const entryFeed =
              typeof payload.feedId === 'string' ? payload.feedId : '';
            return (
              entryCat === requestedCategory && entryFeed === requestedFeedId
            );
          })
        : liveCandidates;
    const matched = requestedSignature
      ? signatureMatch
      : windowMatches.find(isAuthoritativeDigestEntry) ||
        windowMatches[0] ||
        sameScopeFallbacks[0];
    const rawPayload = matched?.payload;
    const digest =
      rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
        ? /** @type {Record<string, unknown>} */ (rawPayload)
        : null;
    if (!digest) {
      if (status) {
        status.textContent =
          'Open the digest while connected to keep a copy on this device.';
      }
      return;
    }
    if (!results) return;

    const guard = createFocusGuard(results);
    const active = guard.hadFocus ? document.activeElement : null;
    const previousCards = guard.hadFocus
      ? Array.from(results.querySelectorAll('article'))
      : [];
    const focusedCard = active
      ? previousCards.find((card) => isNodeWithin(card, active)) || null
      : null;
    const focusedArticleId = focusedCard
      ? getAttr(focusedCard, DATA_ARTICLE_ID)
      : null;
    const focusedSection = focusedCard
      ? getAttr(focusedCard, DATA_DIGEST_SECTION)
      : null;
    const focusedAction = active ? findActionName(active, results) : null;

    results.replaceChildren();

    const briefing =
      digest.briefing &&
      typeof digest.briefing === 'object' &&
      !Array.isArray(digest.briefing)
        ? /** @type {Record<string, unknown>} */ (digest.briefing)
        : null;
    const headlineText =
      (typeof briefing?.headline === 'string' && briefing.headline) ||
      (typeof digest.headline === 'string' && digest.headline) ||
      'Offline digest';
    if (heading) {
      heading.textContent = headlineText;
    }

    const summary = createEl('p');
    summary.textContent =
      (typeof briefing?.summary === 'string' && briefing.summary) ||
      (typeof digest.summary === 'string' && digest.summary) ||
      '';
    results.append(summary);

    /**
     * @param {Record<string, unknown>} rawArticle
     * @param {string | null} fallbackTitle
     * @param {string | null} fallbackSummary
     * @returns {CachedArticle | null}
     */
    const resolveDigestCachedArticle = (
      rawArticle,
      fallbackTitle,
      fallbackSummary,
    ) => {
      const id =
        typeof rawArticle.id === 'string' && rawArticle.id.trim()
          ? rawArticle.id.trim()
          : typeof rawArticle.articleId === 'string' &&
              rawArticle.articleId.trim()
            ? rawArticle.articleId.trim()
            : '';
      if (!id) return null;
      const existing = ownArticles.find((item) => item.id === id);
      if (existing) {
        if (!existing.title && fallbackTitle) existing.title = fallbackTitle;
        if (!existing.summary && fallbackSummary) {
          existing.summary = fallbackSummary;
        }
        return existing;
      }
      const now = Date.now();
      const resolvedScope = scope || '';
      /** @type {CachedArticle} */
      const synthesized = {
        key: `${resolvedScope}\u0000${id}`,
        scope: resolvedScope,
        cacheVersion,
        cachedAt: now,
        updatedAt: now,
        id,
        url:
          typeof rawArticle.url === 'string' && rawArticle.url
            ? rawArticle.url
            : '/articles/' + encodeURIComponent(id),
        title:
          (typeof rawArticle.title === 'string' && rawArticle.title) ||
          fallbackTitle ||
          'Untitled story',
        author:
          typeof rawArticle.author === 'string' ? rawArticle.author : null,
        summary:
          (typeof rawArticle.summary === 'string' && rawArticle.summary) ||
          fallbackSummary ||
          null,
        content:
          typeof rawArticle.content === 'string' ? rawArticle.content : null,
        published_at:
          typeof rawArticle.published_at === 'number'
            ? rawArticle.published_at
            : null,
        fetched_at:
          typeof rawArticle.fetched_at === 'number'
            ? rawArticle.fetched_at
            : null,
        feed_id:
          typeof rawArticle.feed_id === 'string' ? rawArticle.feed_id : null,
        feed_title:
          typeof rawArticle.feed_title === 'string'
            ? rawArticle.feed_title
            : null,
        read: Boolean(rawArticle.read),
        saved: Boolean(rawArticle.saved),
        hidden: Boolean(rawArticle.hidden),
        thumbs_up: Boolean(rawArticle.thumbs_up),
        thumbs_down: Boolean(rawArticle.thumbs_down),
        rejected: Boolean(rawArticle.rejected || rawArticle.thumbs_down),
      };
      if (scope) {
        ownArticles.push(synthesized);
      }
      return synthesized;
    };

    /**
     * @param {CachedArticle} record
     * @param {string | null} reasonText
     * @param {string | null} uncertaintyText
     * @param {string} sectionKey
     * @returns {HTMLLIElement}
     */
    const createDigestStoryItem = (
      record,
      reasonText,
      uncertaintyText,
      sectionKey,
    ) => {
      const li = createEl('li');
      const card = createEl('article');
      setAttr(card, DATA_ARTICLE_ID, record.id);
      setAttr(card, DATA_DIGEST_SECTION, sectionKey);

      const titleEl = createEl('h3');
      titleEl.append(makeArticleLink(record));
      card.append(titleEl);

      /** @type {string[]} */
      const metaParts = [];
      if (record.feed_title) metaParts.push(record.feed_title);
      if (record.saved) metaParts.push('Saved');
      if (record.read) metaParts.push('Read');
      if (record.rejected || record.thumbs_down) metaParts.push('Rejected');
      else if (
        record.hidden &&
        resolveOfflineHideReason(record) !== HIDE_ON_OPEN
      ) {
        metaParts.push('Hidden');
      }
      if (metaParts.length > 0) {
        const meta = createEl('p');
        meta.className = 'feed';
        meta.textContent = metaParts.join(' · ');
        card.append(meta);
      }

      if (reasonText) {
        const reasonEl = createEl('p');
        reasonEl.className = 'story-reason';
        reasonEl.textContent = reasonText;
        card.append(reasonEl);
      } else if (record.summary) {
        const excerpt = createEl('p');
        excerpt.textContent = readableText(record.summary).slice(0, 240);
        card.append(excerpt);
      }

      if (uncertaintyText) {
        const uncEl = createEl('p');
        uncEl.className = 'feed';
        uncEl.textContent = uncertaintyText;
        card.append(uncEl);
      }

      card.append(createActionBar(database, scope, record, rerender));
      li.append(card);
      return li;
    };

    /**
     * @param {string} sectionTitle
     * @param {string} sectionKey
     * @param {unknown[]} rawItems
     */
    const appendStorySection = (sectionTitle, sectionKey, rawItems) => {
      /** @type {HTMLLIElement[]} */
      const storyElements = [];
      for (const rawItem of rawItems) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
          continue;
        }
        const itemObj = /** @type {Record<string, unknown>} */ (rawItem);
        const nestedArticle =
          itemObj.article &&
          typeof itemObj.article === 'object' &&
          !Array.isArray(itemObj.article)
            ? /** @type {Record<string, unknown>} */ (itemObj.article)
            : itemObj;
        const fallbackTitle =
          typeof itemObj.title === 'string' ? itemObj.title : null;
        const fallbackSummary =
          typeof itemObj.summary === 'string' ? itemObj.summary : null;
        const record = resolveDigestCachedArticle(
          nestedArticle,
          fallbackTitle,
          fallbackSummary,
        );
        if (!record) continue;
        const reasonText =
          typeof itemObj.reason === 'string' && itemObj.reason.trim()
            ? itemObj.reason.trim()
            : fallbackSummary;
        const uncertaintyText =
          typeof itemObj.uncertainty === 'string' && itemObj.uncertainty.trim()
            ? itemObj.uncertainty.trim()
            : null;
        storyElements.push(
          createDigestStoryItem(
            record,
            reasonText,
            uncertaintyText,
            sectionKey,
          ),
        );
      }
      if (storyElements.length === 0) return;

      const section = createEl('section');
      section.className = 'digest-section';
      setAttr(section, DATA_DIGEST_SECTION, sectionKey);
      const h2 = createEl('h2');
      h2.textContent = sectionTitle;
      const list = createEl('ul');
      list.className = 'digest-stories';
      for (const el of storyElements) {
        list.append(el);
      }
      section.append(h2, list);
      results.append(section);
    };

    const rawTakeaways = Array.isArray(briefing?.takeaways)
      ? briefing.takeaways
      : Array.isArray(digest.takeaways)
        ? digest.takeaways
        : [];
    const takeaways = rawTakeaways.filter(
      /** @returns {item is string} */
      (item) => typeof item === 'string' && item.trim().length > 0,
    );
    if (takeaways.length > 0) {
      const takeawaySection = createEl('section');
      takeawaySection.className = 'digest-section';
      setAttr(takeawaySection, DATA_DIGEST_SECTION, 'takeaways');
      const h2 = createEl('h2');
      h2.textContent = 'Key takeaways';
      const ul = createEl('ul');
      for (const point of takeaways) {
        const li = createEl('li');
        li.textContent = point.trim();
        ul.append(li);
      }
      takeawaySection.append(h2, ul);
      results.append(takeawaySection);
    }

    const rawUncertainty = Array.isArray(briefing?.uncertainty)
      ? briefing.uncertainty
      : [];
    const uncertaintyNotes = rawUncertainty.filter(
      /** @returns {item is string} */
      (item) => typeof item === 'string' && item.trim().length > 0,
    );
    if (uncertaintyNotes.length > 0) {
      const uncertaintySection = createEl('section');
      uncertaintySection.className = 'digest-section';
      setAttr(uncertaintySection, DATA_DIGEST_SECTION, 'uncertainty');
      const h2 = createEl('h2');
      h2.textContent = 'Coverage notes';
      const ul = createEl('ul');
      for (const note of uncertaintyNotes) {
        const li = createEl('li');
        li.textContent = note.trim();
        ul.append(li);
      }
      uncertaintySection.append(h2, ul);
      results.append(uncertaintySection);
    }

    const topSignal = Array.isArray(briefing?.topSignal)
      ? briefing.topSignal
      : Array.isArray(digest.topStories)
        ? digest.topStories
        : [];
    appendStorySection('Top signal', 'top-signal', topSignal);

    const worthYourTime = Array.isArray(briefing?.worthYourTime)
      ? briefing.worthYourTime
      : Array.isArray(digest.missedStories)
        ? digest.missedStories
        : [];
    appendStorySection('Worth your time', 'worth-your-time', worthYourTime);

    const whatChanged = Array.isArray(briefing?.whatChanged)
      ? briefing.whatChanged
      : [];
    appendStorySection('What changed', 'what-changed', whatChanged);

    const legacySections = Array.isArray(briefing?.sections)
      ? briefing.sections
      : [];
    for (let index = 0; index < legacySections.length; index += 1) {
      const sec = legacySections[index];
      if (!sec || typeof sec !== 'object' || Array.isArray(sec)) continue;
      const secObj = /** @type {Record<string, unknown>} */ (sec);
      const secTitle =
        typeof secObj.title === 'string' && secObj.title.trim()
          ? secObj.title.trim()
          : `Section ${index + 1}`;
      const secItems = Array.isArray(secObj.items) ? secObj.items : [];
      appendStorySection(secTitle, `section-${index}`, secItems);
    }

    const rawThemes = Array.isArray(digest.themes) ? digest.themes : [];
    /** @type {HTMLDivElement[]} */
    const themeCards = [];
    for (let tIndex = 0; tIndex < rawThemes.length; tIndex += 1) {
      const rawTheme = rawThemes[tIndex];
      if (
        !rawTheme ||
        typeof rawTheme !== 'object' ||
        Array.isArray(rawTheme)
      ) {
        continue;
      }
      const themeObj = /** @type {Record<string, unknown>} */ (rawTheme);
      const themeName =
        typeof themeObj.name === 'string' && themeObj.name.trim()
          ? themeObj.name.trim()
          : '';
      const themeSummary =
        typeof themeObj.summary === 'string' && themeObj.summary.trim()
          ? themeObj.summary.trim()
          : '';
      const rawThemeArticles = Array.isArray(themeObj.articles)
        ? themeObj.articles
        : [];
      /** @type {HTMLLIElement[]} */
      const themeStoryItems = [];
      for (const rawArt of rawThemeArticles) {
        if (!rawArt || typeof rawArt !== 'object' || Array.isArray(rawArt)) {
          continue;
        }
        const record = resolveDigestCachedArticle(
          /** @type {Record<string, unknown>} */ (rawArt),
          null,
          null,
        );
        if (!record) continue;
        themeStoryItems.push(
          createDigestStoryItem(record, null, null, `theme-${tIndex}`),
        );
      }
      if (!themeName && !themeSummary && themeStoryItems.length === 0) continue;

      const themeDiv = createEl('div');
      themeDiv.className = 'theme-card';
      if (themeName) {
        const h3 = createEl('h3');
        h3.textContent = themeName;
        themeDiv.append(h3);
      }
      if (themeSummary) {
        const p = createEl('p');
        p.textContent = themeSummary;
        themeDiv.append(p);
      }
      if (themeStoryItems.length > 0) {
        const ul = createEl('ul');
        ul.className = 'digest-stories';
        for (const li of themeStoryItems) {
          ul.append(li);
        }
        themeDiv.append(ul);
      }
      themeCards.push(themeDiv);
    }
    if (themeCards.length > 0) {
      const themesSection = createEl('section');
      themesSection.className = 'digest-section';
      setAttr(themesSection, DATA_DIGEST_SECTION, 'themes');
      const h2 = createEl('h2');
      h2.textContent = 'Themes';
      themesSection.append(h2, ...themeCards);
      results.append(themesSection);
    }

    const rawAllArticles = Array.isArray(digest.allArticles)
      ? digest.allArticles
      : [];
    appendStorySection('All included', 'all-articles', rawAllArticles);

    if (guard.shouldRestore()) {
      /** @type {HTMLElement | null} */
      let keptCard = null;
      if (focusedArticleId) {
        for (const candidate of results.querySelectorAll('article')) {
          if (
            candidate instanceof HTMLElement &&
            getAttr(candidate, DATA_ARTICLE_ID) === focusedArticleId &&
            (!focusedSection ||
              getAttr(candidate, DATA_DIGEST_SECTION) === focusedSection)
          ) {
            keptCard = candidate;
            break;
          }
        }
        if (!keptCard) {
          keptCard = findByAttribute(
            results,
            'article',
            DATA_ARTICLE_ID,
            focusedArticleId,
          );
        }
      }
      if (keptCard) {
        const matchingButton = findByAttribute(
          keptCard,
          'button',
          DATA_ACTION,
          focusedAction,
        );
        guard.restore([matchingButton, keptCard.querySelector('a'), heading]);
      } else {
        guard.restore([heading]);
      }
    }
  }

  /**
   * @param {CachedArticle} article
   * @param {OfflineMutation[]} mutations
   * @param {boolean} defaultHideOnOpen
   */
  function applyOutboxMutationsToRecord(article, mutations, defaultHideOnOpen) {
    for (const mutation of mutations) {
      if (mutation.type === 'open') {
        const shouldHide =
          typeof mutation.hideOnOpen === 'boolean'
            ? mutation.hideOnOpen
            : defaultHideOnOpen;
        applyActionToRecord(article, 'open', { hideOnOpen: shouldHide });
      } else if (mutation.type === READING_CHECKPOINT) {
        applyActionToRecord(article, READING_CHECKPOINT, {
          checkpoint: mutation.checkpoint,
          timestamp: mutation.queuedAt,
        });
      } else {
        applyActionToRecord(article, mutation.type);
      }
    }
  }

  openDatabase()
    .then(readLibrary)
    .then(
      ({
        database,
        scope,
        hideOnOpen,
        articles,
        digests,
        outbox,
        feeds,
        defaultSort,
        defaultFeedFilter,
      }) => {
        activeDatabase = database;
        activeScope = scope;
        activeHideOnOpen = hideOnOpen;
        /**
         * @template {{ scope: string, cacheVersion: string }} T
         * @param {T} item
         * @returns {boolean}
         */
        const isOwned = (item) =>
          Boolean(scope) &&
          item.scope === scope &&
          item.cacheVersion === cacheVersion;

        /**
         * @param {CachedArticle} article
         * @returns {number}
         */
        const getSavedSortTimestamp = (article) =>
          article.saved_at ??
          article.updated_at ??
          article.fetched_at ??
          article.updatedAt ??
          0;

        /**
         * @param {CachedArticle[]} items
         * @param {string | null} sortMode
         * @param {boolean} [allowHiddenGlobally]
         * @param {boolean} [groupStories]
         * @returns {CachedArticle[]}
         */
        const sortStreamArticles = (
          items,
          sortMode,
          allowHiddenGlobally,
          groupStories,
        ) => {
          const nowMs = Date.now();
          const feed = path.startsWith('/feeds/');
          const chronological =
            sortMode === 'oldest' ||
            sortMode === 'newest' ||
            sortMode === 'recent';
          /**
           * @param {CachedArticle} item
           * @param {boolean} chooseCopy
           */
          const timestamp = (item, chooseCopy) =>
            effectivePublicationTimestamp(item) ??
            (chronological && !chooseCopy ? item.updatedAt : 0);
          /** @param {CachedArticle} item */
          const unread = (item) =>
            Number(
              !item.read &&
                (feed || isVisibleInFeed(item, allowHiddenGlobally)),
            );
          /**
           * @param {CachedArticle} item
           * @param {boolean} base
           */
          const rank = (item, base) => {
            const leader = item.offline_story_leader_id;
            // Keep the shared global rank when only the cache limit excludes the leader.
            const lostLeader =
              groupStories &&
              leader &&
              leader !== item.id &&
              (item.read || allowHiddenGlobally || cachedIds.has(leader));
            return item.offline_story_key && (base || feed || lostLeader)
              ? computeOfflineBaseRankScore(item, nowMs)
              : computeOfflinePersonalizedRankScore(item, nowMs);
          };
          /**
           * @param {CachedArticle} left
           * @param {CachedArticle} right
           * @param {boolean} [chooseCopy]
           */
          const compare = (left, right, chooseCopy = false) => {
            if (!chronological) {
              const diff =
                unread(right) - unread(left) ||
                rank(right, chooseCopy) - rank(left, chooseCopy);
              if (diff) return diff;
            }
            const newest =
              timestamp(right, chooseCopy) - timestamp(left, chooseCopy) ||
              (chooseCopy
                ? left.id < right.id
                  ? 1
                  : left.id > right.id
                    ? -1
                    : 0
                : right.id.localeCompare(left.id));
            return !chooseCopy && sortMode === 'oldest' ? -newest : newest;
          };
          if (!groupStories) return [...items].sort(compare);
          // Choose among eligible copies before ordering stories by their stream score.
          /** @type {Map<string | CachedArticle, CachedArticle>} */
          const stories = new Map();
          for (const article of items) {
            const key = article.offline_story_key || article;
            const previous = stories.get(key);
            if (!previous || compare(article, previous, true) < 0)
              stories.set(key, article);
          }
          return [...stories.values()].sort(compare);
        };

        /**
         * @param {CachedArticle[]} items
         * @param {string | null} sortMode
         * @returns {CachedArticle[]}
         */
        const sortSavedArticles = (items, sortMode) => {
          const nowMs = Date.now();
          return [...items].sort((left, right) => {
            if (sortMode === 'oldest') {
              return (
                getSavedSortTimestamp(left) - getSavedSortTimestamp(right) ||
                left.id.localeCompare(right.id)
              );
            }
            if (sortMode === 'ranked') {
              const scoreDiff =
                computeOfflineBaseRankScore(right, nowMs) -
                computeOfflineBaseRankScore(left, nowMs);
              if (scoreDiff !== 0) return scoreDiff;
            }
            return (
              getSavedSortTimestamp(right) - getSavedSortTimestamp(left) ||
              right.id.localeCompare(left.id)
            );
          });
        };

        const initialSearchParams = new URLSearchParams(location.search);
        const isStreamPath = path === '/' || path.startsWith('/feeds/');
        /**
         * @param {string | null} rawSort
         * @returns {string | null}
         */
        const resolveEffectiveSort = (rawSort) => {
          if (path === '/saved') {
            if (rawSort === 'ranked') return 'ranked';
            if (rawSort === 'oldest') return 'oldest';
            return 'newest';
          }
          return rawSort === 'ranked'
            ? 'ranked'
            : rawSort === 'newest' || rawSort === 'latest'
              ? 'newest'
              : rawSort === 'oldest'
                ? 'oldest'
                : rawSort === 'recent' || rawSort === 'relevance'
                  ? rawSort
                  : isStreamPath
                    ? defaultSort
                    : rawSort;
        };
        const activeOutbox = (outbox || [])
          .filter(
            (item) =>
              Boolean(scope) &&
              item.scope === scope &&
              (item.state === undefined ||
                item.state === 'pending' ||
                item.state === 'processing' ||
                item.state === 'blocked'),
          )
          .sort(compareMutations);
        if (activeOutbox.some((item) => item.state === 'blocked')) {
          sawBlockedReplay = true;
        }
        /** @type {Map<string, OfflineMutation[]>} */
        const outboxByArticleId = new Map();
        for (const mutation of activeOutbox) {
          if (!mutation.articleId) continue;
          const list = outboxByArticleId.get(mutation.articleId);
          if (list) list.push(mutation);
          else outboxByArticleId.set(mutation.articleId, [mutation]);
        }
        const ownedArticles = articles.filter(isOwned);
        for (const article of ownedArticles) {
          const pendingForArticle = outboxByArticleId.get(article.id);
          if (pendingForArticle && pendingForArticle.length > 0) {
            applyOutboxMutationsToRecord(
              article,
              pendingForArticle,
              hideOnOpen,
            );
          }
        }
        const cachedIds = new Set(ownedArticles.map((item) => item.id));
        const ownArticles = sortStreamArticles(
          ownedArticles,
          resolveEffectiveSort(initialSearchParams.get('sort')),
        );

        /**
         * Resolve the queue once, before opening an article can hide it and
         * promote a different copy of the same story during playback.
         * @param {CachedArticle} current
         * @param {string | null} sortMode
         * @returns {CachedArticle[]}
         */
        const resolveReaderQueue = (current, sortMode) => {
          const ids = readOfflineQueueIds();
          if (ids.includes(current.id)) {
            const byId = new Map(ownArticles.map((item) => [item.id, item]));
            return ids
              .map((id) => byId.get(id))
              .filter((item) => item !== undefined);
          }

          const visible = ownArticles.filter(
            (item) => item === current || isVisibleInFeed(item),
          );
          // A direct link to another copy still opens that exact article in
          // the position occupied by its story in the global stream.
          return sortStreamArticles(visible, sortMode, false, true).map(
            (item) =>
              current.offline_story_key &&
              item.offline_story_key === current.offline_story_key
                ? current
                : item,
          );
        };

        if (status) {
          status.textContent =
            'Showing cached content. Reconnect to refresh your feeds.';
        }

        const initialRecoveryFilters =
          parseRecoveryUrlFiltersWithKind(initialSearchParams);
        /** @type {RecoveryReasonFilter} */
        let recoveryReason = initialRecoveryFilters.reason;
        /** @type {'hidden' | null} */
        let recoveryKind = initialRecoveryFilters.kind;
        let recoveryFeedId = initialRecoveryFilters.feedId;
        let recoveryAppliedQuery = initialRecoveryFilters.appliedQuery;
        /** @type {RecoveryFeedOption[]} */
        let previousRecoveryFeeds = [];
        let recoveryPaginationKey = '';
        let recoveryVisibleLimit = OFFLINE_RESULTS_PAGE_SIZE;
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let searchRenderTimer;

        const cancelPendingSearchRender = () => {
          if (searchRenderTimer !== undefined) {
            clearTimeout(searchRenderTimer);
            searchRenderTimer = undefined;
          }
        };

        const scheduleDebouncedRouteRender = () => {
          cancelPendingSearchRender();
          searchRenderTimer = setTimeout(() => {
            searchRenderTimer = undefined;
            renderCurrentRoute();
          }, OFFLINE_SEARCH_INPUT_DEBOUNCE_MS);
        };

        const syncRecoveryLocation = () => {
          const nextSearch = buildRecoveryUrlSearch({
            reason: recoveryReason,
            kind: recoveryKind,
            feedId: recoveryFeedId,
            appliedQuery: recoveryAppliedQuery,
          });
          replaceOfflineUrl(`/recovery${nextSearch}`);
        };

        /**
         * @param {Array<RecoveryArticle & { cached: CachedArticle }>} recoveryItems
         */
        const renderRecoveryCards = (recoveryItems) => {
          if (!results) return;
          const guard = createFocusGuard(results);
          const active = guard.hadFocus ? document.activeElement : null;
          const previousCards = guard.hadFocus
            ? Array.from(results.querySelectorAll('article'))
            : [];
          const previousIndex = active
            ? previousCards.findIndex((card) => isNodeWithin(card, active))
            : -1;
          const focusedCard =
            previousIndex >= 0 ? previousCards[previousIndex] : null;
          const focusedArticleId = focusedCard
            ? getAttr(focusedCard, DATA_ARTICLE_ID)
            : null;
          const focusedAction = active ? findActionName(active, results) : null;

          results.replaceChildren();
          if (!recoveryItems.length) {
            const empty = createEl('p');
            empty.tabIndex = -1;
            empty.textContent = 'No cached stories in this view.';
            results.append(empty);
            guard.restore([empty, heading]);
            return;
          }

          const visibleRecoveryItems = recoveryItems.slice(
            0,
            recoveryVisibleLimit,
          );
          const remainingCount =
            recoveryItems.length - visibleRecoveryItems.length;
          const fragment = document.createDocumentFragment();

          /** @type {HTMLElement[]} */
          const renderedCards = [];
          for (const item of visibleRecoveryItems) {
            const article = item.cached;
            const card = createEl('article');
            setAttr(card, DATA_ARTICLE_ID, article.id);

            const title = createEl('h2');
            title.append(makeArticleLink(article));
            card.append(title);

            const reason = effectiveRecoveryHideReason(item);
            const metaParts = [
              item.feedTitle || 'Unknown source',
              recoveryReasonLabel(reason),
            ];
            const relTime = formatRelativeRecoveryTime(item.stateChangedAt);
            if (relTime) metaParts.push(relTime);

            const meta = createEl('p');
            meta.className = 'feed';
            setAttr(meta, 'data-hide-reason', reason);
            meta.textContent = metaParts.join(' · ');
            card.append(meta);

            const excerpt = createEl('p');
            excerpt.textContent = getCachedArticleExcerpt(article);
            card.append(excerpt);

            card.append(
              createActionBar(database, scope, article, renderCurrentRoute),
            );
            fragment.append(card);
            renderedCards.push(card);
          }

          /** @type {HTMLButtonElement | null} */
          let showMoreBtn = null;
          if (remainingCount > 0) {
            const moreWrap = createEl('div');
            moreWrap.className = 'actions';
            showMoreBtn = createEl('button');
            showMoreBtn.type = 'button';
            setAttr(showMoreBtn, DATA_ACTION, 'show-more');
            showMoreBtn.textContent = `Show more (${remainingCount} remaining)`;
            showMoreBtn.addEventListener('click', () => {
              recoveryVisibleLimit += OFFLINE_RESULTS_PAGE_SIZE;
              renderRecoveryCards(recoveryItems);
            });
            moreWrap.append(showMoreBtn);
            fragment.append(moreWrap);
          }

          results.append(fragment);

          if (guard.shouldRestore()) {
            if (focusedAction === 'show-more') {
              const firstNewCard = renderedCards[previousCards.length] || null;
              const lastCard = renderedCards[renderedCards.length - 1] || null;
              guard.restore([
                showMoreBtn,
                firstNewCard ? firstNewCard.querySelector('a') : null,
                lastCard ? lastCard.querySelector('a') : null,
                heading,
              ]);
              return;
            }
            const keptCard = findByAttribute(
              results,
              'article',
              DATA_ARTICLE_ID,
              focusedArticleId,
            );
            if (keptCard) {
              const matchingButton = findByAttribute(
                keptCard,
                'button',
                DATA_ACTION,
                focusedAction,
              );
              guard.restore([
                matchingButton,
                keptCard.querySelector('a'),
                heading,
              ]);
            } else {
              const neighborIndex =
                previousIndex >= 0
                  ? Math.min(previousIndex, renderedCards.length - 1)
                  : 0;
              const neighborCard = renderedCards[neighborIndex] || null;
              guard.restore([
                neighborCard ? neighborCard.querySelector('a') : null,
                heading,
              ]);
            }
          }
        };

        const renderRecoveryView = () => {
          if (recoveryControls) {
            recoveryControls.hidden = false;
          }
          const nextRecoveryKey = `${recoveryKind ?? ''}\0${recoveryReason}\0${recoveryFeedId}\0${recoveryAppliedQuery}`;
          if (nextRecoveryKey !== recoveryPaginationKey) {
            recoveryPaginationKey = nextRecoveryKey;
            recoveryVisibleLimit = OFFLINE_RESULTS_PAGE_SIZE;
          }
          const projected = projectOfflineRecoveryArticles(
            ownArticles,
            {
              reason: recoveryKind === 'hidden' ? 'all' : recoveryReason,
              feedId: recoveryFeedId,
              appliedQuery: recoveryAppliedQuery,
            },
            previousRecoveryFeeds,
            feeds,
          );
          previousRecoveryFeeds = projected.feeds;
          const recoveryItems =
            recoveryKind === 'hidden'
              ? projected.articles.filter((item) => item.hidden)
              : projected.articles;

          if (recoveryFeed) {
            recoveryFeed.replaceChildren();
            const allOpt = createEl('option');
            allOpt.value = '';
            allOpt.textContent = 'All feeds';
            recoveryFeed.append(allOpt);
            for (const feedOpt of projected.feeds) {
              const option = createEl('option');
              option.value = feedOpt.id;
              option.textContent = `${feedOpt.title}${feedOpt.enabled ? '' : ' (Paused)'} (${feedOpt.count})`;
              recoveryFeed.append(option);
            }
            recoveryFeed.value = recoveryFeedId;
          }

          if (recoveryReasons) {
            if (
              recoveryReasons.children.length !== RECOVERY_REASON_OPTIONS.length
            ) {
              recoveryReasons.replaceChildren();
              for (const option of RECOVERY_REASON_OPTIONS) {
                const btn = createEl('button');
                btn.type = 'button';
                setAttr(btn, 'data-reason', option.value);
                btn.addEventListener('click', () => {
                  cancelPendingSearchRender();
                  recoveryKind = null;
                  recoveryReason = option.value;
                  syncRecoveryLocation();
                  renderCurrentRoute();
                });
                recoveryReasons.append(btn);
              }
            }
            for (const option of RECOVERY_REASON_OPTIONS) {
              const btn = findByAttribute(
                recoveryReasons,
                'button',
                'data-reason',
                option.value,
              );
              if (!btn) continue;
              const count = projected.reasonCounts[option.value] ?? 0;
              btn.textContent = `${option.label} (${count})`;
              const isPressed =
                recoveryKind === null && recoveryReason === option.value;
              setAttr(btn, 'aria-pressed', isPressed ? 'true' : 'false');
            }
          }

          if (status) {
            if (projected.errorMessage) {
              status.textContent = projected.errorMessage;
            } else {
              const activeOption = RECOVERY_REASON_OPTIONS.find(
                (opt) => opt.value === recoveryReason,
              );
              const reasonDesc =
                recoveryKind === 'hidden'
                  ? 'hidden'
                  : (activeOption?.label || 'Actionable').toLowerCase();
              status.textContent = `${recoveryItems.length} cached ${reasonDesc} recovery ${recoveryItems.length === 1 ? 'story' : 'stories'}`;
            }
          }

          renderRecoveryCards(recoveryItems);
        };

        const renderCurrentRoute = () => {
          cancelPendingSearchRender();
          const liveParams = new URLSearchParams(location.search);
          const liveSort = resolveEffectiveSort(liveParams.get('sort'));
          const defaultPaginationKey = `${path}\0${location.search}`;
          /**
           * @param {CachedArticle[]} items
           * @param {string} [paginationKey]
           */
          const renderRouteArticles = (items, paginationKey) =>
            renderArticles(
              items,
              database,
              scope,
              renderCurrentRoute,
              paginationKey ?? defaultPaginationKey,
            );
          if (!path.startsWith('/articles/')) {
            cleanupOfflineReaderController();
          }

          if (path.startsWith('/articles/')) {
            const id = decodeURIComponent(path.slice('/articles/'.length));
            const article = ownArticles.find((item) => item.id === id);
            const queue = article
              ? resolveReaderQueue(article, liveSort ?? defaultSort)
              : [];
            renderReader(queue, article, database, scope, true, { hideOnOpen });
          } else if (path === '/digest') {
            renderDigest(
              digests.filter(isOwned),
              ownArticles,
              database,
              scope,
              renderCurrentRoute,
            );
          } else if (path === '/search') {
            if (searchLabel) {
              searchLabel.hidden = false;
            }
            const rawSearch = query ? query.value.trim() : '';
            const searchPaginationKey = `${path}\0${rawSearch}\0${liveSort ?? ''}`;
            try {
              const preParsed = parseOfflineSearchQuery(rawSearch);
              /** @type {SearchSort | undefined} */
              let requestedSort;
              if (liveSort === 'recent' || liveSort === 'newest') {
                requestedSort = 'recent';
              } else if (liveSort === 'oldest') {
                requestedSort = 'oldest';
              } else if (liveSort === 'relevance') {
                requestedSort = 'relevance';
              } else if (
                preParsed.filters.read &&
                !preParsed.filters.unread &&
                !preParsed.text
              ) {
                requestedSort = 'recent';
              }
              const searchResult = searchOfflineCachedArticles(ownArticles, {
                query: rawSearch,
                sort: requestedSort,
                feeds,
                constrainToVisibleStream: true,
                preserveRankTieBreakWhenUnqueried: !liveSort,
              });
              if (status) {
                status.textContent = `${searchResult.total} cached ${searchResult.total === 1 ? 'match' : 'matches'}`;
              }
              renderRouteArticles(searchResult.articles, searchPaginationKey);
            } catch (error) {
              if (status) {
                status.textContent =
                  error instanceof OfflineSearchQueryError
                    ? error.message
                    : 'Offline search is unavailable right now.';
              }
              renderRouteArticles([], searchPaginationKey);
            }
          } else if (path === '/saved') {
            const unreadOnly = liveParams.get('unread') === '1';
            const inProgressOnly = liveParams.get('inProgress') === '1';
            renderRouteArticles(
              sortSavedArticles(
                ownArticles.filter(
                  (article) =>
                    article.saved &&
                    (!unreadOnly || !article.read) &&
                    (!inProgressOnly || isArticleInProgress(article)),
                ),
                liveSort,
              ),
            );
          } else if (path === '/history') {
            const historyFeedId = (liveParams.get('feedId') || '').trim();
            const historyCategoryKey = normalizeCategoryKeyValue(
              liveParams.get('category'),
            );
            const historyRange = parseHistoryDateRangeValue(
              liveParams.get('range'),
            );
            const historyFrom =
              historyRange === 'custom'
                ? sanitizeHistoryDateInputValue(liveParams.get('from'))
                : '';
            const historyTo =
              historyRange === 'custom'
                ? sanitizeHistoryDateInputValue(liveParams.get('to'))
                : '';
            const historySort = parseHistorySortValue(liveParams.get('sort'));
            const historyBounds = resolveHistoryDateBoundsValue(
              historyRange,
              historyFrom,
              historyTo,
              Date.now(),
            );
            const historyDir = historySort === 'oldest' ? 1 : -1;
            const historyItems = ownArticles
              .filter((article) => {
                if (!(
                  Boolean(article.read) &&
                  article.cleared_at == null &&
                  !article.thumbs_down &&
                  !article.rejected &&
                  (!article.hidden ||
                    (Boolean(
                      article.hide_on_open ||
                      article.hide_reason === HIDE_ON_OPEN,
                    ) &&
                      article.hide_reason !== MANUAL_HIDE &&
                      article.hide_reason !== PREFERENCE_MODEL &&
                      article.hide_reason !== FILTER_RULE))
                )) {
                  return false;
                }
                if (historyFeedId && article.feed_id !== historyFeedId) {
                  return false;
                }
                if (
                  historyCategoryKey &&
                  normalizeCategoryKeyValue(article.feed_category) !==
                    historyCategoryKey
                ) {
                  return false;
                }
                const readTs =
                  article.read_at ||
                  article.updated_at ||
                  article.fetched_at ||
                  article.updatedAt ||
                  0;
                if (
                  historyBounds.readAfter !== undefined &&
                  readTs < historyBounds.readAfter
                ) {
                  return false;
                }
                if (
                  historyBounds.readBefore !== undefined &&
                  readTs > historyBounds.readBefore
                ) {
                  return false;
                }
                return true;
              })
              .sort((left, right) => {
                const leftRead =
                  left.read_at ||
                  left.updated_at ||
                  left.fetched_at ||
                  left.updatedAt ||
                  0;
                const rightRead =
                  right.read_at ||
                  right.updated_at ||
                  right.fetched_at ||
                  right.updatedAt ||
                  0;
                return (
                  (leftRead - rightRead) * historyDir ||
                  String(left.id || '').localeCompare(String(right.id || '')) *
                    historyDir
                );
              });
            renderRouteArticles(historyItems);
          } else if (path === '/recovery') {
            renderRecoveryView();
          } else if (path.startsWith('/feeds/')) {
            const orderedStream = sortStreamArticles(
              ownArticles,
              liveSort,
              true,
            );
            const rawUnread = liveParams.get('unread');
            const unreadOnly =
              rawUnread === '1' || rawUnread === 'true'
                ? true
                : rawUnread === '0' || rawUnread === 'false'
                  ? false
                  : defaultFeedFilter === 'unread';
            const showHidden = liveParams.get('showHidden') === '1';
            const now = Date.now();
            renderRouteArticles(
              orderedStream.filter((article) => {
                if (article.cleared_at != null && !article.saved) return false;
                if (isSnoozed(article.snoozed_until, now)) return false;
                if (
                  typeof article.feed_id !== 'string' ||
                  article.feed_id.length === 0 ||
                  '/feeds/' + encodeURIComponent(article.feed_id) !== path
                ) {
                  return false;
                }
                const isHidden = Boolean(article.hidden);
                const isRejected = Boolean(
                  article.thumbs_down || article.rejected,
                );
                const isPureHideOnOpen =
                  (Boolean(article.hide_on_open) ||
                    article.hide_reason === HIDE_ON_OPEN) &&
                  article.hide_reason !== MANUAL_HIDE &&
                  article.hide_reason !== PREFERENCE_MODEL &&
                  article.hide_reason !== FILTER_RULE &&
                  article.hide_reason !== REJECTED;
                const matchesVisibility = showHidden
                  ? isHidden &&
                    !isRejected &&
                    !isPureHideOnOpen &&
                    article.hide_reason === PREFERENCE_MODEL
                  : !isHidden && !isRejected;
                return matchesVisibility && (!unreadOnly || !article.read);
              }),
            );
          } else if (path === '/feeds') {
            renderOfflineFeedsNotice();
          } else if (path === '/highlights' || path === '/snoozed') {
            const isSnoozed = path === '/snoozed';
            renderOfflineNoticeCard(
              isSnoozed
                ? 'data-offline-snoozed-notice'
                : 'data-offline-highlights-notice',
              isSnoozed
                ? 'Reconnect to view snoozed articles.'
                : 'Reconnect to view highlights.',
              titles[path] || '',
              'Reconnect or browse cached views.',
            );
          } else if (isLoginPath) {
            renderOfflineLoginNotice();
          } else {
            const rawCategory = normalizeCategoryValue(
              liveParams.get('category'),
            );
            const categoryFilter = rawCategory.toLowerCase();
            if (heading && rawCategory) heading.textContent = rawCategory;
            const visible = ownArticles.filter(
              (article) =>
                isVisibleInFeed(article, !!categoryFilter) &&
                (!categoryFilter ||
                  normalizeCategoryKeyValue(article.feed_category) ===
                    categoryFilter),
            );
            renderRouteArticles(
              sortStreamArticles(visible, liveSort, !!categoryFilter, true),
            );
          }
        };

        if (path === '/search' && query) {
          query.value = initialSearchParams.get('q') || '';
          query.addEventListener('input', () => {
            const params = new URLSearchParams(location.search);
            const trimmedQ = query.value.trim();
            if (trimmedQ) {
              params.set('q', trimmedQ);
            } else {
              params.delete('q');
            }
            const qs = params.toString();
            replaceOfflineUrl(qs ? `/search?${qs}` : '/search');
            scheduleDebouncedRouteRender();
          });
          window.addEventListener('popstate', () => {
            cancelPendingSearchRender();
            query.value = new URLSearchParams(location.search).get('q') || '';
            renderCurrentRoute();
          });
        } else if (path === '/recovery') {
          if (recoveryQuery) {
            recoveryQuery.value = initialRecoveryFilters.searchInput;
            recoveryQuery.addEventListener('input', () => {
              recoveryAppliedQuery = recoveryQuery.value.trim();
              syncRecoveryLocation();
              scheduleDebouncedRouteRender();
            });
          }
          if (recoveryFeed) {
            recoveryFeed.addEventListener('change', () => {
              cancelPendingSearchRender();
              recoveryFeedId = recoveryFeed.value;
              syncRecoveryLocation();
              renderCurrentRoute();
            });
          }
          window.addEventListener('popstate', () => {
            cancelPendingSearchRender();
            const nextFilters = parseRecoveryUrlFiltersWithKind(
              new URLSearchParams(location.search),
            );
            recoveryReason = nextFilters.reason;
            recoveryKind = nextFilters.kind;
            recoveryFeedId = nextFilters.feedId;
            recoveryAppliedQuery = nextFilters.appliedQuery;
            if (recoveryQuery) {
              recoveryQuery.value = nextFilters.searchInput;
            }
            renderCurrentRoute();
          });
        }

        renderCurrentRoute();
        if (!isLoginPath && navigator.onLine !== false && scope) {
          void syncOnReconnect(true, false);
        }
      },
    )
    .catch(() => {
      if (isLoginPath) {
        renderOfflineLoginNotice();
        return;
      }
      if (path === '/feeds') {
        renderOfflineFeedsNotice();
        return;
      }
      if (status) {
        status.textContent =
          'The offline library could not be opened on this device.';
      }
    });
})();
