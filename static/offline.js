(function () {
  /** @typedef {import('../src/lib/offline/types.ts').CachedArticle} CachedArticle */
  /** @typedef {import('../src/lib/offline/types.ts').CachedDigest} CachedDigest */
  /** @typedef {import('../src/lib/offline/types.ts').OfflineMutation} OfflineMutation */
  /** @typedef {import('../src/lib/offline/types.ts').OfflineMutationType} OfflineMutationType */
  /** @typedef {import('../src/lib/offline/types.ts').OfflineReplayResult} OfflineReplayResult */
  /** @typedef {import('../src/lib/offline/types.ts').OfflineSyncStatus} OfflineSyncStatus */
  /** @typedef {ServiceWorkerRegistration & { sync?: { register: (tag: string) => Promise<void> } }} SyncCapableRegistration */
  /** @typedef {[string, string | string[], IDBIndexParameters | undefined]} StoreIndexDefinition */
  /** @typedef {{ key: string, value?: string | number }} OfflineMetaEntry */
  /**
   * @typedef {{
   *   database: IDBDatabase,
   *   scope: string | null,
   *   articles: CachedArticle[],
   *   digests: CachedDigest[]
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
  /** @type {IDBDatabase | null} */
  let activeDatabase = null;
  /** @type {string | null} */
  let activeScope = null;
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

  const clearRetryTimer = () => {
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
  };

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
        candidate.getAttribute(attribute) === expected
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
        const action = current.getAttribute('data-action');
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
    return navigator.serviceWorker.ready
      ? /** @type {Promise<SyncCapableRegistration>} */ (
          navigator.serviceWorker.ready
        )
      : null;
  }

  /**
   * @template T
   * @param {string | null} scope
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function withOutboxLock(scope, fn) {
    if (scope && typeof navigator !== 'undefined' && navigator.locks) {
      return navigator.locks.request(`feed-me-maybe-outbox:${scope}`, fn);
    }
    return fn();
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
    return withOutboxLock(
      scope,
      () =>
        new Promise((resolve) => {
          if (
            !database ||
            !scope ||
            !database.objectStoreNames.contains('outbox')
          ) {
            resolve(0);
            return;
          }
          const hasMeta = database.objectStoreNames.contains('meta');
          const tx = database.transaction(
            hasMeta ? ['meta', 'outbox'] : 'outbox',
            'readwrite',
          );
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
                item.blockedStatus === 401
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
          tx.oncomplete = () => resolve(pendingCount);
          tx.onerror = () => resolve(0);
        }),
    );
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
   * @returns {Promise<Response>}
   */
  async function postInteractionWithCsrf(mutation) {
    const body = JSON.stringify({
      articleId: mutation.articleId,
      type: mutation.type,
      queuedAt: mutation.queuedAt,
      ...(Array.isArray(mutation.visibleArticleIds) &&
      mutation.visibleArticleIds.length
        ? { visibleArticleIds: mutation.visibleArticleIds }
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
          ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
        },
        body,
      });

    const initialToken = getCsrfToken();
    const response = await sendAttempt(initialToken);
    if (response.status !== 403) {
      return response;
    }
    const refreshedToken = getCsrfToken();
    if (!refreshedToken || refreshedToken === initialToken) {
      return response;
    }
    return sendAttempt(refreshedToken);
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
      /** @type {Set<string>} */
      const attempted404SaveIds = new Set();
      /** @type {string | null} */
      let lastError = null;
      /** @type {OfflineMutation[]} */
      let remaining;

      while (true) {
        const now = Date.now();
        const batchState =
          /** @type {{ validScope: boolean, items: OfflineMutation[] }} */ (
            await new Promise((resolve) => {
              const hasMeta = database.objectStoreNames.contains('meta');
              const tx = database.transaction(
                hasMeta ? ['meta', 'outbox'] : 'outbox',
                'readonly',
              );
              const scopeReq = hasMeta
                ? /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
                    tx.objectStore('meta').get('active-scope')
                  )
                : null;
              const req = /** @type {IDBRequest<OfflineMutation[]>} */ (
                tx.objectStore('outbox').getAll()
              );
              tx.oncomplete = () => {
                if (scopeReq && !isMetaScopeMatching(scopeReq.result, scope)) {
                  if (activeScope === scope) activeScope = null;
                  resolve({ validScope: false, items: [] });
                  return;
                }
                resolve({
                  validScope: true,
                  items: (req.result || [])
                    .filter((item) => item.scope === scope)
                    .map((item) =>
                      item.state === 'processing' &&
                      (item.processingAt || 0) + processingLeaseMs <= now
                        ? {
                            ...item,
                            state: /** @type {const} */ ('pending'),
                            processingAt: undefined,
                            nextAttemptAt: now,
                          }
                        : item,
                    )
                    .sort(compareMutations),
                });
              };
              tx.onerror = () => resolve({ validScope: false, items: [] });
            })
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

        for (const mutation of ready) {
          /** @type {number} */
          let statusCode;
          /** @type {boolean} */
          let ok;
          let errorText = '';
          try {
            const response = await postInteractionWithCsrf(mutation);
            ok = response.ok;
            statusCode = response.status;
            if (!ok) {
              errorText = await response.text().catch(() => '');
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

        const settledBatch =
          /** @type {{ validScope: boolean, items: OfflineMutation[] }} */ (
            await new Promise((resolve) => {
              const hasMeta = database.objectStoreNames.contains('meta');
              const stores = hasMeta ? ['outbox', 'meta'] : ['outbox'];
              const tx = database.transaction(stores, 'readwrite');
              const outboxStore = tx.objectStore('outbox');
              const metaStore = hasMeta ? tx.objectStore('meta') : null;
              let validScope = true;
              /** @type {IDBRequest<OfflineMutation[]> | null} */
              let allReq = null;
              const commitWrites = () => {
                for (const id of removedIds) outboxStore.delete(id);
                for (const item of updated) outboxStore.put(item);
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
              tx.oncomplete = () =>
                resolve({
                  validScope,
                  items: validScope
                    ? ((allReq && allReq.result) || [])
                        .filter((item) => item.scope === scope)
                        .sort(compareMutations)
                    : [],
                });
              tx.onerror = () => resolve({ validScope: false, items: [] });
            })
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
        ...(newlyRetainedSaves > 0 ? { rollbackDetected: true } : {}),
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
   * @param {Partial<OfflineReplayResult> | null | undefined} result
   */
  function applyReplayResultStatus(result) {
    if (!result) return;
    syncedSinceOnline += Number(result.synced) || 0;
    sawBlockedReplay = Boolean(
      result.state === 'blocked' || (result.blocked || 0) > 0,
    );
    clearRetryTimer();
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
      scope = await new Promise((resolve) => {
        const tx = database.transaction('meta', 'readonly');
        const req = /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
          tx.objectStore('meta').get('active-scope')
        );
        tx.oncomplete = () => {
          const raw = req.result && req.result.value;
          const trimmed = typeof raw === 'string' ? raw.trim() : '';
          resolve(trimmed || null);
        };
        tx.onerror = () => resolve(null);
      });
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
    if (!delegatedToWorker && pendingCount > 0) {
      const result = await replayOutboxDirectly(database, scope);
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
        void replayOutboxDirectly(activeDatabase, activeScope).then(
          applyReplayResultStatus,
        );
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
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => {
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
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * @param {IDBDatabase} database
   * @returns {Promise<OfflineLibraryData>}
   */
  function readLibrary(database) {
    return new Promise((resolve, reject) => {
      if (
        !database.objectStoreNames.contains('meta') ||
        !database.objectStoreNames.contains('articles')
      ) {
        resolve({ database, scope: null, articles: [], digests: [] });
        return;
      }
      const transaction = database.transaction(
        ['meta', 'articles', 'digests'],
        'readonly',
      );
      const scopeRequest =
        /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
          transaction.objectStore('meta').get('active-scope')
        );
      const articleRequest = /** @type {IDBRequest<CachedArticle[]>} */ (
        transaction.objectStore('articles').getAll()
      );
      const digestRequest = /** @type {IDBRequest<CachedDigest[]>} */ (
        transaction.objectStore('digests').getAll()
      );
      transaction.oncomplete = () => {
        const rawScope = scopeRequest.result && scopeRequest.result.value;
        const trimmedScope =
          typeof rawScope === 'string' ? rawScope.trim() : '';
        resolve({
          database,
          scope: trimmedScope || null,
          articles: articleRequest.result || [],
          digests: digestRequest.result || [],
        });
      };
      transaction.onerror = () => reject(transaction.error);
    });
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
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : match;
        }
        if (hex !== undefined) {
          const code = Number.parseInt(hex, 16);
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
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
    A: ['aria-label'],
    COL: ['span', 'width'],
    COLGROUP: ['span', 'width'],
    DETAILS: ['open'],
    IMG: ['sizes', 'alt', 'width', 'height', 'loading', 'decoding'],
    LI: ['value'],
    OL: ['start', 'reversed', 'type'],
    PRE: ['tabindex', 'role', 'aria-label'],
    SOURCE: ['sizes', 'media', 'type'],
    TABLE: [
      'border',
      'cellpadding',
      'cellspacing',
      'summary',
      'aria-label',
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
      const existing = normalizeUserContentId(el.getAttribute('id'));
      if (existing) usedIds.add(existing);
    }
    for (const el of headings) {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const existing = normalizeUserContentId(el.getAttribute('id'));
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
      el.setAttribute('id', finalId);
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
        const code = document.createElement('code');
        code.textContent = part.slice(1, -1);
        container.append(code);
      } else {
        const lines = part.split('\n');
        lines.forEach((line, idx) => {
          if (idx > 0) container.append(document.createElement('br'));
          if (line) container.append(document.createTextNode(line));
        });
      }
    }
  }

  /**
   * @param {Node} node
   * @param {string | null | undefined} [baseUrl]
   * @returns {Node | null}
   */
  function sanitizeDomNode(node, baseUrl) {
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
        node.getAttribute('id') ||
        (tag === 'A' ? node.getAttribute('name') : null);
      const safeId = normalizeUserContentId(rawId);
      if (safeId) {
        container.setAttribute('id', safeId);
      }
      for (const attr of GLOBAL_SAFE_ATTRS) {
        const val = node.getAttribute(attr);
        if (val !== null) container.setAttribute(attr, val);
      }
      const allowedTagAttrs = TAG_SAFE_ATTRS[tag];
      if (allowedTagAttrs) {
        for (const attr of allowedTagAttrs) {
          const val = node.getAttribute(attr);
          if (val !== null) container.setAttribute(attr, val);
        }
      }
      if (tag === 'TD' || tag === 'TH') {
        const rawHeaders = node.getAttribute('headers');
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
            container.setAttribute('headers', safeHeaders.join(' '));
          }
        }
      }
    }
    if (tag === 'A' && container instanceof HTMLElement) {
      const rawHref = node.getAttribute('href');
      if (extractSameDocumentFragment(rawHref, baseUrl) !== null) {
        const safeFragment = normalizeFragmentHref(rawHref, baseUrl);
        if (safeFragment) {
          container.setAttribute('href', safeFragment);
        }
      } else {
        const safeHref = resolveSafeLinkUrl(rawHref, baseUrl);
        if (safeHref) {
          container.setAttribute('href', safeHref);
          container.setAttribute('target', '_blank');
          container.setAttribute('rel', 'noopener noreferrer');
        }
      }
    } else if (tag === 'IMG' && container instanceof HTMLElement) {
      const primarySrc = node.getAttribute('src');
      const candidateSrc = !isPlaceholderImageSrc(primarySrc)
        ? primarySrc
        : node.getAttribute('data-src') ||
          node.getAttribute('data-lazy-src') ||
          node.getAttribute('data-original');
      const safeSrc = resolveSafeUrl(candidateSrc, baseUrl);
      const safeSrcset = resolveSafeSrcset(
        node.getAttribute('srcset') || node.getAttribute('data-srcset'),
        baseUrl,
      );
      if (!safeSrc && !safeSrcset) return null;
      if (safeSrc) container.setAttribute('src', safeSrc);
      if (safeSrcset) container.setAttribute('srcset', safeSrcset);
      if (!container.hasAttribute('alt')) {
        container.setAttribute('alt', node.getAttribute('alt') || '');
      }
      if (!container.hasAttribute('loading')) {
        container.setAttribute('loading', 'lazy');
      }
    } else if (tag === 'SOURCE' && container instanceof HTMLElement) {
      const safeSrcset = resolveSafeSrcset(
        node.getAttribute('srcset') || node.getAttribute('data-srcset'),
        baseUrl,
      );
      if (safeSrcset) {
        container.setAttribute('srcset', safeSrcset);
      }
    } else if (tag === 'PRE' && container instanceof HTMLElement) {
      if (!(container.getAttribute('tabindex') || '').trim()) {
        container.setAttribute('tabindex', '0');
      }
    }
    for (const child of node.childNodes) {
      const cleanChild = sanitizeDomNode(child, baseUrl);
      if (cleanChild) container.append(cleanChild);
    }
    if (tag === 'A' && container instanceof HTMLElement) {
      const hrefVal = (container.getAttribute('href') || '').trim();
      const childImg = container.querySelector('img');
      if (childImg && hrefVal && !(container.textContent || '').trim()) {
        if (!container.hasAttribute('aria-label')) {
          const alt = (childImg.getAttribute('alt') || '').trim();
          container.setAttribute(
            'aria-label',
            alt || hrefVal || 'Linked image',
          );
        }
        if (!hrefVal.startsWith('#') && !/^(?:mailto|tel):/i.test(hrefVal)) {
          container.setAttribute('data-image-link', 'true');
        }
      }
    }
    return container;
  }

  /**
   * @param {HTMLElement} container
   * @param {string | null | undefined} rawHtml
   * @param {string | null | undefined} [baseUrl]
   */
  function renderRichBody(container, rawHtml, baseUrl) {
    container.replaceChildren();
    let source = String(rawHtml || '').trim();
    if (!source) {
      container.textContent = 'This article has no cached text.';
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
          const pre = document.createElement('pre');
          pre.setAttribute('tabindex', '0');
          const code = document.createElement('code');
          code.textContent = trimmedBlock
            .replace(/^```[^\n]*\n?/, '')
            .replace(/\n?```$/, '');
          pre.append(code);
          container.append(pre);
          continue;
        }
        const p = document.createElement('p');
        appendInlineCodeAndText(p, trimmedBlock);
        container.append(p);
      }
      if (!container.childNodes.length) {
        const p = document.createElement('p');
        p.textContent = source;
        container.append(p);
      }
      return;
    }
    const parsed = new DOMParser().parseFromString(source, 'text/html');
    const parsedRoot =
      parsed.body && parsed.body.childNodes.length > 0 ? parsed.body : parsed;
    for (const child of parsedRoot.childNodes) {
      const clean = sanitizeDomNode(child, baseUrl);
      if (clean) container.append(clean);
    }
    assignOfflineHeadingIds(container);
    if (!container.textContent?.trim() && !container.querySelector('img')) {
      container.textContent =
        readableText(source) || 'This article has no cached text.';
    }
  }

  /**
   * @param {OfflineMutationType} type
   * @returns {'open' | 'read' | 'save' | 'hide' | 'thumbs_up'}
   */
  function dedupeGroupForType(type) {
    if (type === 'open') return 'open';
    if (type === 'read' || type === 'unread') return 'read';
    if (type === 'save' || type === 'unsave') return 'save';
    if (
      type === 'hide' ||
      type === 'unhide' ||
      type === 'restore' ||
      type === 'thumbs_down'
    ) {
      return 'hide';
    }
    return 'thumbs_up';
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
    if (incoming === 'boost') {
      return (
        prior === 'hide' ||
        prior === 'unhide' ||
        prior === 'restore' ||
        prior === 'thumbs_down'
      );
    }
    if (incoming === 'thumbs_down') {
      return (
        prior === 'thumbs_up' || prior === 'unthumbs_up' || prior === 'boost'
      );
    }
    if (incoming === 'thumbs_up') {
      return prior === 'thumbs_down';
    }
    return false;
  }

  /**
   * @param {CachedArticle} article
   * @param {OfflineMutationType} type
   */
  function applyActionToRecord(article, type) {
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
        Boolean(
          article.hide_on_open || article.hide_reason === 'hide_on_open',
        ) &&
        article.hide_reason !== 'manual_hide' &&
        article.hide_reason !== 'preference_model' &&
        article.hide_reason !== 'rejected'
      );
    };

    if (type === 'open' || type === 'read') {
      article.read = true;
      article.read_at = article.read_at || Date.now();
      article.history_cached = true;
    } else if (type === 'unread') {
      article.read = false;
      article.read_at = null;
      article.history_cached = false;
      if (
        (article.hide_on_open || article.hide_reason === 'hide_on_open') &&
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
        article.thumbs_down || article.rejected ? 'rejected' : 'manual_hide';
    } else if (type === 'unhide' || type === 'restore') {
      article.hidden = false;
      article.thumbs_down = false;
      article.rejected = false;
      article.hide_on_open = false;
      article.hide_reason = null;
      if (!article.saved && isHistoryEligible()) {
        article.history_cached = true;
      }
    } else if (type === 'thumbs_up') {
      const wasRejected = Boolean(article.thumbs_down || article.rejected);
      article.thumbs_up = true;
      article.thumbs_down = false;
      article.rejected = false;
      if (wasRejected) {
        article.hidden = false;
        article.hide_reason = null;
      } else if (article.hide_reason === 'rejected') {
        article.hide_reason = article.hidden ? 'manual_hide' : null;
      }
      if (!article.saved && isHistoryEligible()) {
        article.history_cached = true;
      }
    } else if (type === 'unthumbs_up') {
      article.thumbs_up = false;
    } else if (type === 'boost') {
      article.thumbs_up = true;
      article.thumbs_down = false;
      article.rejected = false;
      article.hidden = false;
      article.hide_on_open = false;
      article.hide_reason = null;
      if (!article.saved && isHistoryEligible()) {
        article.history_cached = true;
      }
    } else if (type === 'thumbs_down') {
      article.thumbs_down = true;
      article.rejected = true;
      article.thumbs_up = false;
      article.hidden = true;
      article.hide_on_open = false;
      article.history_cached = false;
      article.hide_reason = 'rejected';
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
   * @param {IDBDatabase | null | undefined} database
   * @param {string | null | undefined} scope
   * @param {CachedArticle | null | undefined} article
   * @param {OfflineMutationType} type
   * @returns {Promise<boolean>}
   */
  function queueOfflineAction(database, scope, article, type) {
    return new Promise((resolve, reject) => {
      if (!database || !scope || !article?.id) {
        resolve(false);
        return;
      }
      let hasAuthBlock = false;
      let queued = false;
      const tx = database.transaction(
        ['meta', 'articles', 'outbox'],
        'readwrite',
      );
      const metaStore = tx.objectStore('meta');
      const articleStore = tx.objectStore('articles');
      const outboxStore = tx.objectStore('outbox');
      const seqKey = `outbox-sequence:${scope}`;
      const scopeReq = /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
        metaStore.get('active-scope')
      );

      scopeReq.onsuccess = () => {
        if (!isMetaScopeMatching(scopeReq.result, scope)) {
          if (activeScope === scope) activeScope = null;
          return;
        }
        const seqReq = /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
          metaStore.get(seqKey)
        );
        seqReq.onsuccess = () => {
          const allOutboxReq = /** @type {IDBRequest<OfflineMutation[]>} */ (
            outboxStore.getAll()
          );
          allOutboxReq.onsuccess = () => {
            queued = true;
            const existing = (allOutboxReq.result || [])
              .filter((item) => item.scope === scope)
              .sort(compareMutations);
            const dedupeKey = `${article.id}:${dedupeGroupForType(type)}`;
            /** @type {OfflineMutation | undefined} */
            let previousSameGroup;
            for (let index = existing.length - 1; index >= 0; index -= 1) {
              const item = existing[index];
              if (item.articleId !== article.id) continue;
              if (!previousSameGroup && item.dedupeKey === dedupeKey) {
                previousSameGroup = item;
              }
              if (
                item.dedupeKey === dedupeKey ||
                supersedesOfflineType(type, item.type)
              ) {
                outboxStore.delete(item.id);
                existing.splice(index, 1);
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
              previousSameGroup?.state === 'blocked' &&
              previousSameGroup.blockedStatus === 401;
            /** @type {OfflineMutation} */
            const mutation = {
              id: createId('offline-mutation'),
              idempotencyKey: createId('offline-idempotency'),
              scope,
              articleId: article.id,
              type,
              dedupeKey,
              sequence: nextSeq,
              queuedAt: now,
              attempts: 0,
              nextAttemptAt: now,
              state: inheritAuthBlock ? 'blocked' : 'pending',
              ...(inheritAuthBlock
                ? {
                    blockedStatus: 401,
                    lastError: previousSameGroup?.lastError || 'Unauthorized',
                  }
                : {}),
            };
            hasAuthBlock =
              inheritAuthBlock ||
              existing.some(
                (item) =>
                  item.state === 'blocked' &&
                  (item.blockedStatus === 401 || item.blockedStatus === 403),
              );
            outboxStore.put(mutation);
            metaStore.put({ key: seqKey, value: nextSeq });
            applyActionToRecord(article, type);
            articleStore.put(article);
          };
        };
      };
      tx.oncomplete = () => {
        if (queued && !hasAuthBlock) {
          void requestOfflineSync(scope).then((delegated) => {
            if (!delegated && navigator.onLine !== false) {
              return replayOutboxDirectly(database, scope).then(
                applyReplayResultStatus,
              );
            }
            return undefined;
          });
        }
        resolve(queued);
      };
      tx.onerror = () => reject(tx.error);
    });
  }

  /**
   * @param {IDBDatabase} database
   * @param {string | null} scope
   * @param {CachedArticle} article
   * @param {() => void} onUpdated
   * @returns {HTMLDivElement}
   */
  function createActionBar(database, scope, article, onUpdated) {
    const bar = document.createElement('div');
    bar.className = 'actions';
    bar.setAttribute('role', 'group');
    bar.setAttribute(
      'aria-label',
      `Offline actions for ${article.title || 'story'}`,
    );

    const readBtn = document.createElement('button');
    readBtn.type = 'button';
    readBtn.setAttribute('data-action', 'read');
    readBtn.textContent = article.read ? 'Mark unread' : 'Mark read';
    readBtn.addEventListener('click', () => {
      const nextType = article.read ? 'unread' : 'read';
      queueOfflineAction(database, scope, article, nextType).then((queued) => {
        if (!queued) return;
        if (status) {
          status.textContent = 'Action queued for sync when online.';
        }
        onUpdated();
      });
    });

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.setAttribute('data-action', 'save');
    saveBtn.textContent = article.saved ? 'Unsave' : 'Save';
    saveBtn.addEventListener('click', () => {
      const nextType = article.saved ? 'unsave' : 'save';
      queueOfflineAction(database, scope, article, nextType).then((queued) => {
        if (!queued) return;
        if (status) {
          status.textContent = 'Action queued for sync when online.';
        }
        onUpdated();
      });
    });

    const hideBtn = document.createElement('button');
    hideBtn.type = 'button';
    hideBtn.setAttribute('data-action', 'hide');
    const canRestore = Boolean(
      article.thumbs_down ||
      article.rejected ||
      (article.hidden &&
        (path === '/recovery' ||
          (!article.hide_on_open && article.hide_reason !== 'hide_on_open'))),
    );
    hideBtn.textContent = canRestore ? 'Restore' : 'Hide';
    hideBtn.addEventListener('click', () => {
      const nextType = canRestore ? 'restore' : 'hide';
      queueOfflineAction(database, scope, article, nextType).then((queued) => {
        if (!queued) return;
        if (status) {
          status.textContent = 'Action queued for sync when online.';
        }
        onUpdated();
      });
    });

    bar.append(readBtn, saveBtn, hideBtn);
    return bar;
  }

  let path = window.location.pathname;
  const results = document.getElementById('results');
  const searchLabel = document.getElementById('search-label');
  const queryElement = document.getElementById('query');
  const query = queryElement instanceof HTMLInputElement ? queryElement : null;
  /** @type {Record<string, string | undefined>} */
  const titles = {
    '/inbox': 'Offline inbox',
    '/saved': 'Saved articles',
    '/history': 'Reading history',
    '/digest': 'Offline digest',
    '/search': 'Search offline articles',
    '/recovery': 'Offline recovery',
  };
  if (heading) {
    heading.textContent = path.startsWith('/articles/')
      ? 'Offline article'
      : titles[path] || 'Offline library';
  }
  for (const link of document.querySelectorAll('nav a')) {
    if (
      link instanceof HTMLAnchorElement &&
      new URL(link.href, window.location.origin).pathname === path
    ) {
      link.setAttribute('aria-current', 'page');
    }
  }

  /**
   * @param {{ id: string, title?: string | null }} article
   * @returns {HTMLAnchorElement}
   */
  function makeArticleLink(article) {
    const link = document.createElement('a');
    link.href = '/articles/' + encodeURIComponent(article.id);
    link.textContent = article.title || 'Untitled story';
    return link;
  }

  /**
   * @param {CachedArticle} article
   * @returns {boolean}
   */
  function isVisibleInFeed(article) {
    if (article.cleared_at != null && !article.saved) return false;
    if (article.feed_enabled === false || article.feed_enabled === 0)
      return false;
    return !article.hidden && !article.thumbs_down && !article.rejected;
  }

  /**
   * @param {CachedArticle[]} articles
   * @param {IDBDatabase} database
   * @param {string | null} scope
   * @param {() => void} rerender
   */
  function renderArticles(articles, database, scope, rerender) {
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
      ? focusedCard.getAttribute('data-article-id')
      : null;
    const focusedAction = active ? findActionName(active, results) : null;

    results.replaceChildren();
    if (!articles.length) {
      const empty = document.createElement('p');
      empty.tabIndex = -1;
      empty.textContent = 'No cached stories in this view.';
      results.append(empty);
      guard.restore([empty, heading]);
      return;
    }
    /** @type {HTMLElement[]} */
    const renderedCards = [];
    for (const article of articles) {
      const card = document.createElement('article');
      card.setAttribute('data-article-id', article.id);
      const title = document.createElement('h2');
      title.append(makeArticleLink(article));
      card.append(title);
      if (article.feed_title) {
        const feed = document.createElement('p');
        feed.className = 'feed';
        feed.textContent = article.feed_title;
        card.append(feed);
      }
      const excerpt = document.createElement('p');
      excerpt.textContent = readableText(
        article.summary || article.content,
      ).slice(0, 280);
      card.append(excerpt);
      card.append(createActionBar(database, scope, article, rerender));
      results.append(card);
      renderedCards.push(card);
    }

    if (guard.shouldRestore()) {
      const keptCard = findByAttribute(
        results,
        'article',
        'data-article-id',
        focusedArticleId,
      );
      if (keptCard) {
        const matchingButton = findByAttribute(
          keptCard,
          'button',
          'data-action',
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
      return Boolean((el.getAttribute('href') || '').trim());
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
      !(target.getAttribute('href') || '').trim() &&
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
      focusEl.setAttribute('tabindex', '-1');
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
        ancestor.setAttribute('open', '');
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
    if (!Number.isFinite(value) || value <= 0) {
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
      const lang = (current.getAttribute('lang') || '').trim();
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
    if (el.hasAttribute('hidden')) return true;
    if (
      (el.getAttribute('aria-hidden') || '').trim().toLowerCase() === 'true'
    ) {
      return true;
    }
    if (tag === 'a') {
      const href = (el.getAttribute('href') || '').trim();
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

      const id = (el.getAttribute('id') || '').trim();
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
    const nav = document.createElement('nav');
    nav.className = 'offline-outline';
    nav.setAttribute('aria-label', 'Table of contents');
    nav.setAttribute('data-offline-outline', 'true');

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'offline-outline-toggle';
    toggleBtn.setAttribute('aria-expanded', 'false');
    toggleBtn.setAttribute('aria-controls', 'offline-reader-outline-list');
    toggleBtn.setAttribute('data-offline-outline-toggle', 'true');
    toggleBtn.textContent = `Table of contents (${headings.length})`;

    const list = document.createElement('ol');
    list.id = 'offline-reader-outline-list';
    list.className = 'offline-outline-list';
    list.hidden = true;

    for (const item of headings) {
      const li = document.createElement('li');
      const indentRem = Math.max(0, item.level - minLevel) * 0.75;
      if (indentRem > 0) {
        li.style.paddingLeft = `${indentRem}rem`;
      }
      const link = document.createElement('a');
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
      toggleBtn.setAttribute('aria-expanded', nextExpanded ? 'true' : 'false');
    };
    toggleBtn.addEventListener('click', toggleOutline);

    nav.append(toggleBtn, list);
    return { nav, toggle: toggleOutline };
  }

  /**
   * @param {CachedArticle[]} articles
   * @param {CachedArticle} currentArticle
   * @returns {{ prev: CachedArticle | null, next: CachedArticle | null }}
   */
  function resolveOfflineNeighborArticles(articles, currentArticle) {
    /** @type {Map<string, CachedArticle>} */
    const byId = new Map();
    for (const item of articles) {
      byId.set(item.id, item);
    }
    const queueIds = readOfflineQueueIds();
    if (queueIds.length > 1) {
      const queuePool = queueIds
        .map((id) => byId.get(id))
        .filter(
          /** @param {CachedArticle | undefined} item @returns {item is CachedArticle} */ (
            item,
          ) => Boolean(item),
        );
      const qIdx = queuePool.findIndex((item) => item.id === currentArticle.id);
      if (qIdx >= 0) {
        return {
          prev: qIdx > 0 ? queuePool[qIdx - 1] : null,
          next: qIdx + 1 < queuePool.length ? queuePool[qIdx + 1] : null,
        };
      }
    }
    const visiblePool = articles.filter(
      (item) => item.id === currentArticle.id || isVisibleInFeed(item),
    );
    const idx = visiblePool.findIndex((item) => item.id === currentArticle.id);
    if (idx < 0) return { prev: null, next: null };
    return {
      prev: idx > 0 ? visiblePool[idx - 1] : null,
      next: idx + 1 < visiblePool.length ? visiblePool[idx + 1] : null,
    };
  }

  /**
   * @param {CachedArticle[]} articles
   * @param {IDBDatabase} database
   * @param {string | null} scope
   * @param {boolean} [autoRead]
   * @param {{ autoStartSpeech?: boolean }} [readerOptions]
   */
  function renderReader(
    articles,
    database,
    scope,
    autoRead = true,
    readerOptions = {},
  ) {
    cleanupOfflineReaderController();
    if (!results) return;
    const guard = createFocusGuard(results);
    const active = guard.hadFocus ? document.activeElement : null;
    const focusedAction = active ? findActionName(active, results) : null;

    results.replaceChildren();
    const id = decodeURIComponent(path.slice('/articles/'.length));
    const article = articles.find((item) => item.id === id);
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
    if (
      autoRead &&
      !article.read &&
      !article.hidden &&
      !article.rejected &&
      !article.thumbs_down
    ) {
      if (scope) {
        article.read = true;
      }
      queueOfflineAction(database, scope, article, 'read')
        .then((queued) => {
          if (!queued && scope) {
            article.read = false;
          }
        })
        .catch(() => undefined);
    }
    const readerBaseUrl =
      resolveSafeHttpHref(article.external_url) || article.url;
    const body = document.createElement('div');
    body.className = 'article-body';
    renderRichBody(body, article.content || article.summary, readerBaseUrl);

    const outlineHeadings = extractOfflineOutlineHeadings(body, article.title);
    const outlineControl = createOfflineOutlineNav(
      outlineHeadings,
      body,
      readerBaseUrl,
    );

    const neighbors = resolveOfflineNeighborArticles(articles, article);
    /**
     * @param {CachedArticle} targetArticle
     * @param {boolean} autoStart
     */
    const navigateToOfflineNeighbor = (targetArticle, autoStart) => {
      path = '/articles/' + encodeURIComponent(targetArticle.id);
      if (window.location) {
        try {
          window.location.pathname = path;
        } catch {
          // Ignore read-only location.pathname in real browsers.
        }
      }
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
      renderReader(articles, database, scope, true, {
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
      if (highlightedEl.getAttribute('aria-current') === 'step') {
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
      targetEl.setAttribute('data-tts-active', 'true');
      if (!targetEl.hasAttribute('aria-current')) {
        targetEl.setAttribute('aria-current', 'step');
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
      const autoOption = document.createElement('option');
      autoOption.value = '';
      autoOption.textContent = 'Automatic (match article language)';
      autoOption.selected = selectedValue === '';
      voiceSelect.append(autoOption);

      const groups = groupOfflineVoicesByLanguage(availableVoices);
      for (const group of groups) {
        const optgroup = document.createElement('optgroup');
        optgroup.label = group.label;
        for (const voice of group.voices) {
          const option = document.createElement('option');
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
          toggleSpeechBtn.setAttribute('aria-pressed', 'true');
        } else if (speechState === 'paused') {
          toggleSpeechBtn.textContent = 'Resume';
          toggleSpeechBtn.setAttribute('aria-pressed', 'false');
        } else {
          toggleSpeechBtn.textContent = 'Listen';
          toggleSpeechBtn.removeAttribute('aria-pressed');
        }
      }
      if (stopSpeechBtn) {
        stopSpeechBtn.hidden = !isActive;
      }
      if (prevBlockBtn) {
        prevBlockBtn.hidden = !isActive;
        prevBlockBtn.disabled = !isActive || speechBlockIndex <= 0;
      }
      if (nextBlockBtn) {
        nextBlockBtn.hidden = !isActive;
        nextBlockBtn.disabled =
          !isActive || speechBlockIndex >= speechBlocks.length - 1;
      }
      if (slowerBtn) {
        slowerBtn.disabled = speechRate <= OFFLINE_MIN_SPEECH_RATE;
      }
      if (fasterBtn) {
        fasterBtn.disabled = speechRate >= OFFLINE_MAX_SPEECH_RATE;
      }
      if (rateBadge) {
        rateBadge.textContent = formatOfflineSpeechRate(speechRate);
      }
      if (autoAdvanceBtn) {
        autoAdvanceBtn.setAttribute(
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
      ttsBar = document.createElement('div');
      ttsBar.className = 'offline-tts-controls';
      ttsBar.setAttribute('role', 'group');
      ttsBar.setAttribute('aria-label', 'Read aloud controls');
      ttsBar.setAttribute('data-offline-tts-controls', 'true');

      toggleSpeechBtn = document.createElement('button');
      toggleSpeechBtn.type = 'button';
      toggleSpeechBtn.setAttribute('data-offline-speech-toggle', 'true');
      toggleSpeechBtn.textContent = 'Listen';
      toggleSpeechBtn.addEventListener('click', toggleOfflineSpeech);

      stopSpeechBtn = document.createElement('button');
      stopSpeechBtn.type = 'button';
      stopSpeechBtn.setAttribute('data-offline-speech-stop', 'true');
      stopSpeechBtn.textContent = 'Stop';
      stopSpeechBtn.hidden = true;
      stopSpeechBtn.addEventListener('click', stopOfflineSpeech);

      prevBlockBtn = document.createElement('button');
      prevBlockBtn.type = 'button';
      prevBlockBtn.setAttribute('data-offline-speech-prev', 'true');
      prevBlockBtn.textContent = 'Previous';
      prevBlockBtn.hidden = true;
      prevBlockBtn.addEventListener('click', () => {
        if (speechBlockIndex > 0) {
          speakOfflineBlockAt(speechBlockIndex - 1);
        }
      });

      nextBlockBtn = document.createElement('button');
      nextBlockBtn.type = 'button';
      nextBlockBtn.setAttribute('data-offline-speech-next', 'true');
      nextBlockBtn.textContent = 'Next';
      nextBlockBtn.hidden = true;
      nextBlockBtn.addEventListener('click', () => {
        if (speechBlockIndex + 1 < speechBlocks.length) {
          speakOfflineBlockAt(speechBlockIndex + 1);
        }
      });

      slowerBtn = document.createElement('button');
      slowerBtn.type = 'button';
      slowerBtn.setAttribute('data-offline-speech-slower', 'true');
      slowerBtn.textContent = 'Slower';
      slowerBtn.addEventListener('click', () => {
        adjustOfflineSpeechRate(-OFFLINE_SPEECH_RATE_STEP);
      });

      rateBadge = document.createElement('span');
      rateBadge.className = 'offline-tts-rate';
      rateBadge.setAttribute('role', 'status');
      rateBadge.setAttribute('aria-live', 'polite');
      rateBadge.setAttribute('data-offline-speech-rate', 'true');

      fasterBtn = document.createElement('button');
      fasterBtn.type = 'button';
      fasterBtn.setAttribute('data-offline-speech-faster', 'true');
      fasterBtn.textContent = 'Faster';
      fasterBtn.addEventListener('click', () => {
        adjustOfflineSpeechRate(OFFLINE_SPEECH_RATE_STEP);
      });

      const voiceLabel = document.createElement('label');
      voiceLabel.className = 'offline-tts-voice-label';
      voiceLabel.textContent = 'Voice ';
      voiceSelect = document.createElement('select');
      voiceSelect.setAttribute('data-offline-speech-voice', 'true');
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

      autoAdvanceBtn = document.createElement('button');
      autoAdvanceBtn.type = 'button';
      autoAdvanceBtn.setAttribute('data-offline-speech-auto-advance', 'true');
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

    activeOfflineReaderCleanup = () => {
      stopOfflineSpeech();
      if (synth && typeof synth.removeEventListener === 'function') {
        synth.removeEventListener('voiceschanged', onVoicesChanged);
      }
      document.removeEventListener('keydown', onReaderKeydown);
    };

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
        const href = anchor.getAttribute('href') || '';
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
    const rerenderReader = () => renderReader(articles, database, scope, false);
    const actionBar = createActionBar(database, scope, article, rerenderReader);
    if (ttsBar) {
      results.append(ttsBar);
    }
    if (outlineControl) {
      results.append(outlineControl.nav);
    }
    results.append(body, actionBar);
    const matchingButton = findByAttribute(
      actionBar,
      'button',
      'data-action',
      focusedAction,
    );
    guard.restore([matchingButton, heading]);
    if (autoRead && window.location.hash) {
      scrollOfflineAnchor(body, window.location.hash, readerBaseUrl, false);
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

  /**
   * @param {CachedDigest[]} digests
   */
  function renderDigest(digests) {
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
        ? rawPayload
        : null;
    if (!digest) {
      if (status) {
        status.textContent =
          'Open the digest while connected to keep a copy on this device.';
      }
      return;
    }
    if (!results) return;
    const briefing =
      digest.briefing &&
      typeof digest.briefing === 'object' &&
      !Array.isArray(digest.briefing)
        ? digest.briefing
        : null;
    const headlineText =
      (typeof briefing?.headline === 'string' && briefing.headline) ||
      (typeof digest.headline === 'string' && digest.headline) ||
      'Offline digest';
    if (heading) {
      heading.textContent = headlineText;
    }
    const summary = document.createElement('p');
    summary.textContent =
      (typeof briefing?.summary === 'string' && briefing.summary) ||
      (typeof digest.summary === 'string' && digest.summary) ||
      '';
    results.append(summary);
    const stories = document.createElement('ul');
    const topStories = Array.isArray(digest.topStories)
      ? digest.topStories
      : [];
    for (const item of topStories) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const storyArticle = item.article;
      if (
        !storyArticle ||
        typeof storyArticle !== 'object' ||
        Array.isArray(storyArticle) ||
        typeof storyArticle.id !== 'string' ||
        !storyArticle.id
      ) {
        continue;
      }
      const story = document.createElement('li');
      story.append(
        makeArticleLink({
          id: storyArticle.id,
          title:
            typeof storyArticle.title === 'string' ? storyArticle.title : null,
        }),
      );
      stories.append(story);
    }
    results.append(stories);
  }

  openDatabase()
    .then(readLibrary)
    .then(({ database, scope, articles, digests }) => {
      activeDatabase = database;
      activeScope = scope;
      /**
       * @template {{ scope: string, cacheVersion: string }} T
       * @param {T} item
       * @returns {boolean}
       */
      const isOwned = (item) =>
        Boolean(scope) &&
        item.scope === scope &&
        item.cacheVersion === cacheVersion;
      const rawSearchParams = new URLSearchParams(location.search);
      const rawSort = rawSearchParams.get('sort');
      const ownArticles = articles.filter(isOwned).sort((left, right) => {
        if (rawSort === 'newest') {
          return (
            (right.published_at || right.fetched_at || right.updatedAt || 0) -
              (left.published_at || left.fetched_at || left.updatedAt || 0) ||
            right.id.localeCompare(left.id)
          );
        }
        if (rawSort === 'oldest') {
          return (
            (left.published_at || left.fetched_at || left.updatedAt || 0) -
              (right.published_at ||
                right.fetched_at ||
                right.updatedAt ||
                0) || left.id.localeCompare(right.id)
          );
        }
        return (
          (right.offline_rank_score ?? -Infinity) -
            (left.offline_rank_score ?? -Infinity) ||
          (right.published_at || right.fetched_at || 0) -
            (left.published_at || left.fetched_at || 0)
        );
      });
      if (status) {
        status.textContent =
          'Showing cached content. Reconnect to refresh your feeds.';
      }

      const renderCurrentRoute = () => {
        const visible = ownArticles.filter(isVisibleInFeed);
        if (!path.startsWith('/articles/')) {
          cleanupOfflineReaderController();
        }
        if (path.startsWith('/articles/')) {
          renderReader(ownArticles, database, scope);
        } else if (path === '/digest') {
          renderDigest(digests.filter(isOwned));
        } else if (path === '/search') {
          if (searchLabel) {
            searchLabel.hidden = false;
          }
          const rawSearch = query ? query.value.trim() : '';
          /**
           * @param {string} raw
           * @returns {string}
           */
          const unquoteToken = (raw) => {
            const trimmed = raw.trim();
            if (
              trimmed.length >= 2 &&
              trimmed.startsWith('"') &&
              trimmed.endsWith('"')
            ) {
              return trimmed.slice(1, -1).replace(/""/g, '"').trim();
            }
            return trimmed;
          };
          /** @type {string[]} */
          const searchTerms = [];
          /** @type {string[]} */
          const excludeTerms = [];
          /** @type {string | null} */
          let categoryOperator = null;
          /** @type {string[]} */
          const excludeCategories = [];
          /** @type {'unread' | 'saved' | 'read' | 'hidden' | 'rejected' | null} */
          let stateOperator = null;
          let excludeHidden = false;
          /** @type {string | null} */
          let queryError = null;
          const rawTokens = Array.from(
            rawSearch.matchAll(
              /"(?:""|[^"])*"|\S+:(?:"(?:""|[^"])*"|\S+)|\S+/g,
            ),
            (match) => match[0],
          );
          for (let i = 0; i < rawTokens.length; i += 1) {
            const rawToken = rawTokens[i];
            if (rawToken === 'OR') continue;

            let negated = false;
            let candidate = rawToken;
            if (rawToken === 'NOT') {
              if (i + 1 < rawTokens.length) {
                const next = rawTokens[i + 1];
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

            if (!candidate.startsWith('"')) {
              const opMatch = /^([a-z][a-z_]*)\s*:(.*)$/i.exec(candidate);
              if (opMatch) {
                const opName = opMatch[1].toLowerCase();
                if (opName === 'category') {
                  const normalizedCat = unquoteToken(opMatch[2])
                    .replace(/\s+/g, ' ')
                    .trim()
                    .toLowerCase();
                  if (!normalizedCat) {
                    queryError = 'category requires a value';
                    break;
                  }
                  if (negated) {
                    excludeCategories.push(normalizedCat);
                  } else {
                    categoryOperator = normalizedCat;
                  }
                  continue;
                }
                if (opName === 'is' || opName === 'status') {
                  const unquotedState = unquoteToken(opMatch[2]);
                  if (!unquotedState) {
                    queryError = `${opName} requires a value`;
                    break;
                  }
                  const stateParts = unquotedState.toLowerCase().split(',');
                  for (const rawPart of stateParts) {
                    const state = rawPart.trim();
                    if (!state) {
                      queryError = `${opName} requires a value`;
                      break;
                    }
                    if (
                      state !== 'unread' &&
                      state !== 'read' &&
                      state !== 'saved' &&
                      state !== 'hidden' &&
                      state !== 'rejected'
                    ) {
                      queryError = `Unsupported ${opName}:${state} filter`;
                      break;
                    }
                    if (negated) {
                      if (state === 'unread') {
                        stateOperator = 'read';
                        excludeHidden = false;
                      } else if (state === 'read') {
                        stateOperator = 'unread';
                        excludeHidden = false;
                      } else if (state === 'hidden') {
                        stateOperator = null;
                        excludeHidden = true;
                      } else {
                        queryError = `Unsupported -${opName}:${state} filter`;
                        break;
                      }
                    } else {
                      stateOperator = state;
                      excludeHidden = false;
                    }
                  }
                  if (queryError) break;
                  continue;
                }
              }
            }

            const cleanedTerm = unquoteToken(candidate).toLowerCase();
            if (cleanedTerm) {
              if (negated) {
                excludeTerms.push(cleanedTerm);
              } else {
                searchTerms.push(cleanedTerm);
              }
            }
          }

          if (queryError) {
            if (status) {
              status.textContent = queryError;
            }
            renderArticles([], database, scope, renderCurrentRoute);
          } else {
            const needle = searchTerms.join(' ').trim().toLowerCase();
            const filtered = ownArticles.filter((article) => {
              const isRead = Boolean(article.read);
              const isSaved = Boolean(article.saved);
              const isHidden = Boolean(article.hidden);
              const isRejected = Boolean(
                article.rejected || article.thumbs_down,
              );
              const isPureHideOnOpenRead =
                isRead &&
                article.cleared_at == null &&
                Boolean(
                  article.hide_on_open ||
                  article.hide_reason === 'hide_on_open',
                ) &&
                article.hide_reason !== 'manual_hide' &&
                article.hide_reason !== 'preference_model' &&
                article.hide_reason !== 'rejected' &&
                !isRejected;

              if (article.cleared_at != null && !isSaved) return false;
              const isFeedEnabled =
                article.feed_enabled !== false && article.feed_enabled !== 0;
              if (
                stateOperator !== 'saved' &&
                stateOperator !== 'hidden' &&
                stateOperator !== 'rejected' &&
                !isFeedEnabled
              ) {
                return false;
              }

              if (excludeHidden) {
                if (
                  isHidden ||
                  (stateOperator !== 'rejected' &&
                    stateOperator !== 'saved' &&
                    isRejected)
                ) {
                  return false;
                }
              } else if (
                stateOperator !== 'hidden' &&
                stateOperator !== 'rejected' &&
                stateOperator !== 'saved'
              ) {
                if ((isHidden && !isPureHideOnOpenRead) || isRejected) {
                  return false;
                }
              }

              if (stateOperator === 'unread' && isRead) return false;
              if (stateOperator === 'read' && !isRead) return false;
              if (stateOperator === 'saved' && !isSaved) return false;
              if (stateOperator === 'hidden' && !isHidden) return false;
              if (stateOperator === 'rejected' && !isRejected) return false;

              const articleCat = String(article.feed_category || '')
                .replace(/\s+/g, ' ')
                .trim()
                .toLowerCase();
              if (categoryOperator && articleCat !== categoryOperator) {
                return false;
              }
              if (
                excludeCategories.length > 0 &&
                excludeCategories.includes(articleCat)
              ) {
                return false;
              }

              const searchableFields = [
                article.title,
                article.feed_title,
                article.feed_category,
                readableText(article.content || article.summary),
              ].map((value) => String(value || '').toLowerCase());

              if (
                excludeTerms.some((term) =>
                  searchableFields.some((field) => field.includes(term)),
                )
              ) {
                return false;
              }
              if (!needle) return true;
              return searchableFields.some((field) => field.includes(needle));
            });

            if (stateOperator === 'read' && !needle) {
              filtered.sort(
                (left, right) =>
                  (right.read_at ||
                    right.updated_at ||
                    right.fetched_at ||
                    right.updatedAt ||
                    0) -
                    (left.read_at ||
                      left.updated_at ||
                      left.fetched_at ||
                      left.updatedAt ||
                      0) ||
                  String(right.id || '').localeCompare(String(left.id || '')),
              );
            }

            if (status) {
              status.textContent = `${filtered.length} cached ${filtered.length === 1 ? 'match' : 'matches'}`;
            }
            renderArticles(filtered, database, scope, renderCurrentRoute);
          }
        } else if (path === '/saved') {
          renderArticles(
            ownArticles.filter((article) => article.saved),
            database,
            scope,
            renderCurrentRoute,
          );
        } else if (path === '/history') {
          const historyItems = ownArticles
            .filter(
              (article) =>
                Boolean(article.read) &&
                article.cleared_at == null &&
                !article.thumbs_down &&
                !article.rejected &&
                (!article.hidden ||
                  (Boolean(
                    article.hide_on_open ||
                    article.hide_reason === 'hide_on_open',
                  ) &&
                    article.hide_reason !== 'manual_hide' &&
                    article.hide_reason !== 'preference_model')),
            )
            .sort(
              (left, right) =>
                (right.read_at ||
                  right.updated_at ||
                  right.fetched_at ||
                  right.updatedAt ||
                  0) -
                  (left.read_at ||
                    left.updated_at ||
                    left.fetched_at ||
                    left.updatedAt ||
                    0) ||
                String(right.id || '').localeCompare(String(left.id || '')),
            );
          renderArticles(historyItems, database, scope, renderCurrentRoute);
        } else if (path === '/recovery') {
          renderArticles(
            ownArticles.filter(
              (article) =>
                article.cleared_at == null &&
                (article.hidden || article.thumbs_down || article.rejected),
            ),
            database,
            scope,
            renderCurrentRoute,
          );
        } else if (path.startsWith('/feeds/')) {
          const unreadOnly =
            new URLSearchParams(location.search).get('unread') === '1';
          renderArticles(
            visible.filter(
              (article) =>
                typeof article.feed_id === 'string' &&
                article.feed_id.length > 0 &&
                '/feeds/' + encodeURIComponent(article.feed_id) === path &&
                (!unreadOnly || !article.read),
            ),
            database,
            scope,
            renderCurrentRoute,
          );
        } else {
          const rawCategory = (
            new URLSearchParams(location.search).get('category') || ''
          ).trim();
          const categoryFilter = rawCategory.toLowerCase();
          if (heading && rawCategory) {
            heading.textContent =
              path === '/inbox' ? rawCategory + ' inbox' : rawCategory;
          }
          const categoryVisible = categoryFilter
            ? visible.filter(
                (article) =>
                  String(article.feed_category || '')
                    .trim()
                    .toLowerCase() === categoryFilter,
              )
            : visible;
          renderArticles(
            path === '/inbox'
              ? categoryVisible.filter((article) => !article.read)
              : categoryVisible,
            database,
            scope,
            renderCurrentRoute,
          );
        }
      };

      if (path === '/search' && query) {
        query.value = new URLSearchParams(location.search).get('q') || '';
        query.addEventListener('input', renderCurrentRoute);
      }
      renderCurrentRoute();
      if (navigator.onLine !== false && scope) {
        void syncOnReconnect(true, false);
      }
    })
    .catch(() => {
      if (status) {
        status.textContent =
          'The offline library could not be opened on this device.';
      }
    });
})();
