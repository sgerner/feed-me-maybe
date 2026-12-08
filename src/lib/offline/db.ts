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

let databasePromise: Promise<IDBDatabase | null> | null = null;

function getIndexedDbFactory(): IDBFactory | null {
  return typeof indexedDB === 'undefined' ? null : indexedDB;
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

  databasePromise = new Promise<IDBDatabase | null>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
    } catch (error) {
      databasePromise = null;
      reject(error);
      return;
    }

    request.onupgradeneeded = () => {
      createStores(request.result);
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        databasePromise = null;
      };
      database.onclose = () => {
        databasePromise = null;
      };
      resolve(database);
    };
    request.onerror = () => {
      databasePromise = null;
      reject(request.error || new Error('Unable to open offline storage'));
    };
    request.onblocked = () => {
      // A stale tab can hold an older connection open. The existing connection
      // will close on versionchange; keep the request alive until then.
    };
  }).catch((error) => {
    databasePromise = null;
    throw error;
  });

  return databasePromise;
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
  const database = await openOfflineDatabase();
  if (!database) return undefined;
  const transaction = database.transaction('meta', 'readonly');
  const result = await requestResult<OfflineMetaRecord | undefined>(
    transaction.objectStore('meta').get(key),
  );
  await transactionComplete(transaction);
  return result?.value;
}

export async function putMetaValue(
  key: string,
  value: string | number,
): Promise<void> {
  const database = await openOfflineDatabase();
  if (!database) return;
  const transaction = database.transaction('meta', 'readwrite');
  transaction
    .objectStore('meta')
    .put({ key, value } satisfies OfflineMetaRecord);
  await transactionComplete(transaction);
}

export async function clearOfflineStores(): Promise<void> {
  const database = await openOfflineDatabase();
  if (!database) return;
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
    await Promise.allSettled(
      OFFLINE_STORE_NAMES.map(async (storeName) => {
        if (!database.objectStoreNames.contains(storeName)) return;
        const tx = database.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).clear();
        await transactionComplete(tx);
      }),
    );
    databasePromise = null;
    try {
      database.close();
    } catch {
      // Ignore close errors on broken database handles.
    }
    throw error;
  }
}

export async function getAllRecords<T extends OfflineDbRecord>(
  storeName: Exclude<OfflineStoreName, 'meta'>,
): Promise<T[]> {
  const database = await openOfflineDatabase();
  if (!database) return [];
  try {
    const transaction = database.transaction(storeName, 'readonly');
    const result = await requestResult<T[]>(
      transaction.objectStore(storeName).getAll(),
    );
    await transactionComplete(transaction);
    return result;
  } catch (error) {
    if (error instanceof Error && error.name === 'InvalidStateError') {
      databasePromise = null;
    }
    throw error;
  }
}

export async function putRecords(
  storeName: Exclude<OfflineStoreName, 'meta'>,
  records: OfflineDbRecord[],
): Promise<void> {
  const database = await openOfflineDatabase();
  if (!database || records.length === 0) return;
  const transaction = database.transaction(storeName, 'readwrite');
  const store = transaction.objectStore(storeName);
  for (const record of records) store.put(record);
  await transactionComplete(transaction);
}

export async function replaceRecords(
  storeName: Exclude<OfflineStoreName, 'meta'>,
  records: OfflineDbRecord[],
  deleteKeys: IDBValidKey[] = [],
): Promise<void> {
  if (records.length === 0 && deleteKeys.length === 0) return;
  const database = await openOfflineDatabase();
  if (!database) return;
  const transaction = database.transaction(storeName, 'readwrite');
  const store = transaction.objectStore(storeName);
  for (const key of deleteKeys) store.delete(key);
  for (const record of records) store.put(record);
  await transactionComplete(transaction);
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
  const database = await openOfflineDatabase();
  if (!database) return;
  const transaction = database.transaction(['outbox', 'meta'], 'readwrite');
  const outboxStore = transaction.objectStore('outbox');
  for (const key of deleteKeys) outboxStore.delete(key);
  for (const record of records) outboxStore.put(record);
  transaction.objectStore('meta').put({
    key: sequenceKey,
    value: nextSequence,
  } satisfies OfflineMetaRecord);
  await transactionComplete(transaction);
}

export async function settleOutboxReplay(
  updated: OfflineMutation[],
  removedIds: string[],
): Promise<void> {
  const database = await openOfflineDatabase();
  if (!database) return;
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
}
