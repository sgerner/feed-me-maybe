import {
  OFFLINE_DB_NAME,
  OFFLINE_DB_VERSION,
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

const blockedOpenTimeoutErrors = new WeakSet<object>();

let databasePromise: Promise<IDBDatabase | null> | null = null;

function getIndexedDbFactory(): IDBFactory | null {
  return typeof indexedDB === 'undefined' ? null : indexedDB;
}

function getErrorName(error: unknown): string | null {
  return typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string'
    ? error.name
    : null;
}

function isRecoverableDatabaseHandleError(error: unknown): boolean {
  const name = getErrorName(error);
  return name === 'InvalidStateError' || name === 'NotFoundError';
}

export function isQuotaExceededError(error: unknown, depth = 0): boolean {
  if (depth > 4 || typeof error !== 'object' || error === null) return false;
  const name = getErrorName(error);
  if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') {
    return true;
  }
  if ('cause' in error && error.cause !== undefined) {
    return isQuotaExceededError(error.cause, depth + 1);
  }
  return false;
}

export function isOfflineDbBlockedTimeoutError(
  error: unknown,
  depth = 0,
): boolean {
  if (depth > 4 || typeof error !== 'object' || error === null) return false;
  if (blockedOpenTimeoutErrors.has(error)) {
    return true;
  }
  const name = getErrorName(error);
  if (
    name === 'TimeoutError' &&
    'message' in error &&
    typeof error.message === 'string' &&
    /timed out/i.test(error.message)
  ) {
    return true;
  }
  if ('cause' in error && error.cause !== undefined) {
    return isOfflineDbBlockedTimeoutError(error.cause, depth + 1);
  }
  return false;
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
        const timeoutError = new Error(
          'Timed out waiting for another tab to release offline storage',
        );
        timeoutError.name = 'TimeoutError';
        blockedOpenTimeoutErrors.add(timeoutError);
        fail(timeoutError);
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
      if (isRecoverableDatabaseHandleError(error)) {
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

export async function getMetaValue(
  key: string,
): Promise<string | number | undefined> {
  return withOfflineDatabase(undefined, async (database) => {
    const transaction = database.transaction('meta', 'readonly');
    const result = await requestResult<OfflineMetaRecord | undefined>(
      transaction.objectStore('meta').get(key),
    );
    await transactionComplete(transaction);
    return result?.value;
  });
}

export async function putMetaValue(
  key: string,
  value: string | number,
): Promise<void> {
  await withOfflineDatabase(undefined, async (database) => {
    const transaction = database.transaction('meta', 'readwrite');
    transaction
      .objectStore('meta')
      .put({ key, value } satisfies OfflineMetaRecord);
    await transactionComplete(transaction);
  });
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
      if (isRecoverableDatabaseHandleError(error)) {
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

export async function putRecords(
  storeName: Exclude<OfflineStoreName, 'meta'>,
  records: OfflineDbRecord[],
): Promise<void> {
  if (records.length === 0) return;
  await withOfflineDatabase(undefined, async (database) => {
    const transaction = database.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    for (const record of records) store.put(record);
    await transactionComplete(transaction);
  });
}

export async function replaceRecords(
  storeName: Exclude<OfflineStoreName, 'meta'>,
  records: OfflineDbRecord[],
  deleteKeys: IDBValidKey[] = [],
): Promise<void> {
  if (records.length === 0 && deleteKeys.length === 0) return;
  await withOfflineDatabase(undefined, async (database) => {
    const transaction = database.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    for (const key of deleteKeys) store.delete(key);
    for (const record of records) store.put(record);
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
