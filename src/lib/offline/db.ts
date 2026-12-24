import {
  OFFLINE_DB_NAME,
  OFFLINE_DB_VERSION,
  SNAPSHOT_ETAG_PREFIX,
  type CachedArticle,
  type CachedDigest,
  type OfflineMutation,
} from './types';

export const OFFLINE_STORE_NAMES = [
  'meta',
  'articles',
  'digests',
  'outbox',
] as const;

export type OfflineStoreName = (typeof OFFLINE_STORE_NAMES)[number];

export interface OfflineMetaRecord {
  key: string;
  value: string | number;
}

export type OfflineDbRecord =
  OfflineMetaRecord | CachedArticle | CachedDigest | OfflineMutation;

export const OFFLINE_DB_OPEN_BLOCKED_TIMEOUT_MS = 5_000;

let databasePromise: Promise<IDBDatabase | null> | null = null;

function getIndexedDbFactory(): IDBFactory | null {
  return typeof indexedDB === 'undefined' ? null : indexedDB;
}

function isInvalidStateError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'InvalidStateError'
  );
}

function resetOfflineDatabase(
  database?: IDBDatabase | null,
  expectedPromise?: Promise<IDBDatabase | null> | null,
): void {
  if (!expectedPromise || databasePromise === expectedPromise) {
    databasePromise = null;
  }
  if (!database) return;
  try {
    database.close();
  } catch {
    // Ignore close errors on broken database handles.
  }
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error || new Error('IndexedDB request failed'));
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error || new Error('IndexedDB transaction failed'));
    transaction.onabort = () =>
      reject(transaction.error || new Error('IndexedDB transaction aborted'));
  });
}

function createStores(database: IDBDatabase): void {
  if (!database.objectStoreNames.contains('meta')) {
    database.createObjectStore('meta', { keyPath: 'key' });
  }

  if (!database.objectStoreNames.contains('articles')) {
    const store = database.createObjectStore('articles', { keyPath: 'key' });
    store.createIndex('by-scope', 'scope', { unique: false });
    store.createIndex('by-scope-updated', ['scope', 'updatedAt'], {
      unique: false,
    });
    store.createIndex('by-scope-saved', ['scope', 'saved'], { unique: false });
  }

  if (!database.objectStoreNames.contains('digests')) {
    const store = database.createObjectStore('digests', { keyPath: 'key' });
    store.createIndex('by-scope', 'scope', { unique: false });
    store.createIndex('by-scope-updated', ['scope', 'updatedAt'], {
      unique: false,
    });
  }

  if (!database.objectStoreNames.contains('outbox')) {
    const store = database.createObjectStore('outbox', { keyPath: 'id' });
    store.createIndex('by-scope', 'scope', { unique: false });
    store.createIndex('by-scope-sequence', ['scope', 'sequence'], {
      unique: false,
    });
    store.createIndex('by-scope-dedupe', ['scope', 'dedupeKey'], {
      unique: false,
    });
  }
}

export function openOfflineDatabase(): Promise<IDBDatabase | null> {
  if (databasePromise) return databasePromise;

  let factory: IDBFactory | null;
  try {
    factory = getIndexedDbFactory();
  } catch (error) {
    return Promise.reject(error);
  }
  if (!factory) return Promise.resolve(null);

  let openPromise: Promise<IDBDatabase | null> | null = null;
  let failedSynchronously = false;

  const clearCachedPromise = () => {
    if (openPromise && databasePromise === openPromise) {
      databasePromise = null;
    }
  };

  openPromise = new Promise<IDBDatabase | null>((resolve, reject) => {
    let settled = false;
    let blockedTimer: ReturnType<typeof setTimeout> | null = null;

    const clearBlockedTimer = () => {
      if (blockedTimer !== null) {
        clearTimeout(blockedTimer);
        blockedTimer = null;
      }
    };

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearBlockedTimer();
      clearCachedPromise();
      reject(error);
    };

    let request: IDBOpenDBRequest;
    try {
      request = factory.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
    } catch (error) {
      failedSynchronously = true;
      fail(error);
      return;
    }

    request.onupgradeneeded = () => {
      clearBlockedTimer();
      createStores(request.result);
    };
    request.onsuccess = () => {
      const database = request.result;
      clearBlockedTimer();
      if (settled) {
        try {
          database.close();
        } catch {
          // Ignore close errors on late-resolving open requests.
        }
        return;
      }
      settled = true;
      database.onversionchange = () => {
        resetOfflineDatabase(database, openPromise);
      };
      database.onclose = () => {
        clearCachedPromise();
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
      }, OFFLINE_DB_OPEN_BLOCKED_TIMEOUT_MS);
    };
  }).catch((error) => {
    clearCachedPromise();
    throw error;
  });

  if (!failedSynchronously) {
    databasePromise = openPromise;
  }

  return openPromise;
}

async function withOfflineDatabase<T>(
  fallback: T,
  operation: (database: IDBDatabase) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const currentPromise = openOfflineDatabase();
    const database = await currentPromise;
    if (!database) return fallback;
    try {
      return await operation(database);
    } catch (error) {
      if (isInvalidStateError(error)) {
        resetOfflineDatabase(database, currentPromise);
        if (attempt === 0) {
          continue;
        }
      }
      throw error;
    }
  }
  return fallback;
}

export function scopedKey(scope: string, id: string): string {
  return `${scope}\u0000${id}`;
}

export function normalizeOfflineScope(scope: string): string {
  const normalized = scope.trim();
  if (!normalized) throw new Error('An offline account scope is required');
  if (normalized.length > 128) {
    throw new Error('Offline account scope is too long');
  }
  return normalized;
}

export function serverStateWatermarkKey(scope: string): string {
  return `server-state-at:${normalizeOfflineScope(scope)}`;
}

export type OfflineMetaValue = string | number;

const NO_OFFLINE_DATABASE = Symbol('no-offline-database');

export async function getMetaValue(
  key: string,
): Promise<OfflineMetaValue | undefined> {
  return withOfflineDatabase(undefined, async (database) => {
    const transaction = database.transaction('meta', 'readonly');
    const result = await requestResult<OfflineMetaRecord | undefined>(
      transaction.objectStore('meta').get(key),
    );
    await transactionComplete(transaction);
    return result?.value;
  });
}

export async function getMetaValues(
  keys: readonly string[],
): Promise<Map<string, OfflineMetaValue | undefined>> {
  const uniqueKeys = [...new Set(keys)];
  const empty = new Map<string, OfflineMetaValue | undefined>(
    uniqueKeys.map((key) => [key, undefined]),
  );
  if (uniqueKeys.length === 0) return empty;
  return withOfflineDatabase(empty, async (database) => {
    const transaction = database.transaction('meta', 'readonly');
    const txDone = transactionComplete(transaction);
    const store = transaction.objectStore('meta');
    const results = await Promise.all(
      uniqueKeys.map((key) =>
        requestResult<OfflineMetaRecord | undefined>(store.get(key)),
      ),
    );
    await txDone;
    const values = new Map<string, OfflineMetaValue | undefined>();
    for (let index = 0; index < uniqueKeys.length; index += 1) {
      values.set(uniqueKeys[index], results[index]?.value);
    }
    return values;
  });
}

export async function putMetaValue(
  key: string,
  value: OfflineMetaValue,
): Promise<void> {
  await withOfflineDatabase(undefined, async (database) => {
    const transaction = database.transaction('meta', 'readwrite');
    transaction
      .objectStore('meta')
      .put({ key, value } satisfies OfflineMetaRecord);
    await transactionComplete(transaction);
  });
}

export async function putMetaValues(
  entries: ReadonlyArray<readonly [string, OfflineMetaValue]>,
): Promise<void> {
  if (entries.length === 0) return;
  await withOfflineDatabase(undefined, async (database) => {
    const transaction = database.transaction('meta', 'readwrite');
    const store = transaction.objectStore('meta');
    for (const [key, value] of entries) {
      store.put({ key, value } satisfies OfflineMetaRecord);
    }
    await transactionComplete(transaction);
  });
}

export async function updateMetaValues<T>(
  readKeys: readonly string[],
  compute: (values: ReadonlyMap<string, OfflineMetaValue | undefined>) => {
    writes?: ReadonlyArray<readonly [string, OfflineMetaValue]>;
    result: T;
  },
): Promise<T> {
  const uniqueKeys = [...new Set(readKeys)];
  const outcome = await withOfflineDatabase<T | typeof NO_OFFLINE_DATABASE>(
    NO_OFFLINE_DATABASE,
    async (database) => {
      const transaction = database.transaction('meta', 'readwrite');
      const store = transaction.objectStore('meta');
      const txDone = transactionComplete(transaction);
      const readValues = new Map<string, OfflineMetaValue | undefined>();
      let computed:
        | {
            writes?: ReadonlyArray<readonly [string, OfflineMetaValue]>;
            result: T;
          }
        | undefined;
      let computeError: unknown;
      let hasComputeError = false;

      const runComputeAndWrite = () => {
        try {
          computed = compute(readValues);
          if (computed.writes) {
            for (const [key, value] of computed.writes) {
              store.put({ key, value } satisfies OfflineMetaRecord);
            }
          }
        } catch (error) {
          computeError = error;
          hasComputeError = true;
          try {
            transaction.abort();
          } catch {
            // Ignore abort errors if the transaction already settled.
          }
        }
      };

      if (uniqueKeys.length === 0) {
        runComputeAndWrite();
      } else {
        let remaining = uniqueKeys.length;
        for (const key of uniqueKeys) {
          const request = store.get(key) as IDBRequest<
            OfflineMetaRecord | undefined
          >;
          request.onsuccess = () => {
            readValues.set(key, request.result?.value);
            remaining -= 1;
            if (remaining === 0) {
              runComputeAndWrite();
            }
          };
        }
      }

      try {
        await txDone;
      } catch (txError) {
        if (hasComputeError) {
          throw computeError;
        }
        throw txError;
      }
      if (hasComputeError) {
        throw computeError;
      }
      return computed!.result;
    },
  );
  if (outcome === NO_OFFLINE_DATABASE) {
    const empty = new Map<string, OfflineMetaValue | undefined>(
      uniqueKeys.map((key) => [key, undefined]),
    );
    return compute(empty).result;
  }
  return outcome;
}

export async function clearOfflineStores(): Promise<void> {
  await withOfflineDatabase(undefined, async (database) => {
    try {
      const transaction = database.transaction(
        [...OFFLINE_STORE_NAMES],
        'readwrite',
      );
      for (const storeName of OFFLINE_STORE_NAMES) {
        transaction.objectStore(storeName).clear();
      }
      await transactionComplete(transaction);
    } catch (error) {
      if (isInvalidStateError(error)) {
        throw error;
      }
      await Promise.allSettled(
        OFFLINE_STORE_NAMES.map(async (storeName) => {
          if (!database.objectStoreNames.contains(storeName)) return;
          const tx = database.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).clear();
          await transactionComplete(tx);
        }),
      );
      resetOfflineDatabase(database);
      throw error;
    }
  });
}

export async function getAllRecords<T extends OfflineDbRecord>(
  storeName: Exclude<OfflineStoreName, 'meta'>,
): Promise<T[]> {
  return withOfflineDatabase<T[]>([], async (database) => {
    const transaction = database.transaction(storeName, 'readonly');
    const result = await requestResult<T[]>(
      transaction.objectStore(storeName).getAll(),
    );
    await transactionComplete(transaction);
    return result;
  });
}

export interface CacheWriteOptions {
  /** Set only for writes that apply the server snapshot itself. */
  keepSnapshotEtag?: boolean;
}

/**
 * A stored snapshot ETag claims the cache matches the server, so any other
 * write to cached articles or digests drops it in the same transaction.
 * Otherwise a 304 would leave a local-only change in place.
 */
function openRecordWrite(
  database: IDBDatabase,
  storeName: Exclude<OfflineStoreName, 'meta'>,
  records: OfflineDbRecord[],
  deleteKeys: IDBValidKey[],
  { keepSnapshotEtag }: CacheWriteOptions,
): IDBTransaction {
  if (keepSnapshotEtag || storeName === 'outbox') {
    return database.transaction(storeName, 'readwrite');
  }
  const transaction = database.transaction([storeName, 'meta'], 'readwrite');
  const meta = transaction.objectStore('meta');
  const scopes = new Set([
    ...(records as CachedArticle[]).map((record) => record.scope),
    ...deleteKeys.map((key) => String(key).split('\u0000')[0]),
  ]);
  for (const scope of scopes) {
    meta.delete(`${SNAPSHOT_ETAG_PREFIX}${scope}`);
  }
  return transaction;
}

export async function putRecords(
  storeName: Exclude<OfflineStoreName, 'meta'>,
  records: OfflineDbRecord[],
  options: CacheWriteOptions = {},
): Promise<void> {
  if (records.length === 0) return;
  await withOfflineDatabase(undefined, async (database) => {
    const transaction = openRecordWrite(
      database,
      storeName,
      records,
      [],
      options,
    );
    const store = transaction.objectStore(storeName);
    for (const record of records) store.put(record);
    await transactionComplete(transaction);
  });
}

export async function replaceRecords(
  storeName: Exclude<OfflineStoreName, 'meta'>,
  records: OfflineDbRecord[],
  deleteKeys: IDBValidKey[] = [],
  options: CacheWriteOptions = {},
): Promise<void> {
  if (records.length === 0 && deleteKeys.length === 0) return;
  await withOfflineDatabase(undefined, async (database) => {
    const transaction = openRecordWrite(
      database,
      storeName,
      records,
      deleteKeys,
      options,
    );
    const store = transaction.objectStore(storeName);
    for (const key of deleteKeys) store.delete(key);
    for (const record of records) store.put(record);
    await transactionComplete(transaction);
  });
}

export const MAX_QUOTA_EVICTION_PASSES = 3;

const QUOTA_ERROR_MESSAGE_PATTERN =
  /quota.*exceeded|exceeded.*quota|QuotaExceededError|NS_ERROR_DOM_QUOTA_REACHED/i;

export function isQuotaExceededError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 3) return false;
  const candidate = error as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (
    candidate.name === 'QuotaExceededError' ||
    candidate.name === 'NS_ERROR_DOM_QUOTA_REACHED'
  ) {
    return true;
  }
  if (candidate.code === 22 || candidate.code === 1014) {
    return true;
  }
  if (
    typeof candidate.message === 'string' &&
    QUOTA_ERROR_MESSAGE_PATTERN.test(candidate.message)
  ) {
    return true;
  }
  if (candidate.cause !== undefined && candidate.cause !== error) {
    return isQuotaExceededError(candidate.cause, depth + 1);
  }
  return false;
}

export function withQuotaRecovery<T>(
  write: () => Promise<T>,
  evict: (pass: number) => Promise<boolean>,
  maxPasses: number = MAX_QUOTA_EVICTION_PASSES,
): Promise<T> {
  const boundedPasses = Math.max(
    0,
    Math.min(Math.floor(maxPasses), MAX_QUOTA_EVICTION_PASSES),
  );
  return write().catch(async (error) => {
    if (!isQuotaExceededError(error) || boundedPasses === 0) {
      throw error;
    }
    let lastError: unknown = error;
    for (let pass = 1; pass <= boundedPasses; pass += 1) {
      let freed: boolean;
      try {
        freed = await evict(pass);
      } catch {
        throw lastError;
      }
      if (!freed) {
        throw lastError;
      }
      try {
        return await write();
      } catch (retryError) {
        if (!isQuotaExceededError(retryError)) {
          throw retryError;
        }
        lastError = retryError;
      }
    }
    throw lastError;
  });
}

export async function commitOutboxBatch(
  records: OfflineMutation[],
  deleteKeys: IDBValidKey[],
  sequenceKey: string,
  nextSequence: number,
): Promise<void> {
  await withOfflineDatabase(undefined, async (database) => {
    const transaction = database.transaction(['outbox', 'meta'], 'readwrite');
    const outboxStore = transaction.objectStore('outbox');
    for (const key of deleteKeys) outboxStore.delete(key);
    for (const record of records) outboxStore.put(record);
    transaction.objectStore('meta').put({
      key: sequenceKey,
      value: nextSequence,
    } satisfies OfflineMetaRecord);
    await transactionComplete(transaction);
  });
}

export async function settleOutboxReplay(
  updated: OfflineMutation[],
  removedIds: string[],
): Promise<void> {
  await withOfflineDatabase(undefined, async (database) => {
    const transaction = database.transaction('outbox', 'readwrite');
    const store = transaction.objectStore('outbox');
    for (const id of removedIds) store.delete(id);
    for (const mutation of updated) {
      const request = store.get(mutation.id);
      request.onsuccess = () => {
        // An action queued during replay may have replaced this mutation.
        if (request.result) store.put(mutation);
      };
    }
    await transactionComplete(transaction);
  });
}
