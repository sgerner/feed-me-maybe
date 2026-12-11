import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearOfflineStores,
  commitOutboxBatch,
  getAllRecords,
  getMetaValue,
  getMetaValues,
  isQuotaExceededError,
  MAX_QUOTA_EVICTION_PASSES,
  OFFLINE_DB_OPEN_BLOCKED_TIMEOUT_MS,
  OFFLINE_STORE_NAMES,
  openOfflineDatabase,
  putMetaValue,
  putMetaValues,
  putRecords,
  replaceRecords,
  settleOutboxReplay,
  updateMetaValues,
  withQuotaRecovery,
} from './db';
import {
  activateOfflineUser,
  evaluateServerWatermark,
  getClearGeneration,
  persistOfflineGlobalSettings,
  recordServerMutationWatermark,
  resolveWritableScope,
} from './store';
import type { CachedArticle, OfflineMutation } from './types';

function makeStoreNameList(names: readonly string[]): DOMStringList {
  return {
    length: names.length,
    item: (index: number) => names[index] ?? null,
    contains: (name: string) => names.includes(name),
    [Symbol.iterator]: function* () {
      yield* names;
    },
  } as unknown as DOMStringList;
}

function makeInvalidStateError(message = 'Connection is closing'): Error {
  const err = new Error(message);
  err.name = 'InvalidStateError';
  return err;
}

function createInMemoryFakeDb(
  initialStores?: Partial<Record<string, Map<string, unknown>>>,
) {
  const stores = new Map<string, Map<string, unknown>>([
    ['meta', new Map(initialStores?.meta ?? [])],
    ['articles', new Map(initialStores?.articles ?? [])],
    ['digests', new Map(initialStores?.digests ?? [])],
    ['outbox', new Map(initialStores?.outbox ?? [])],
  ]);
  const keyPaths: Record<string, string> = {
    meta: 'key',
    articles: 'key',
    digests: 'key',
    outbox: 'id',
  };

  const db = {
    stores,
    objectStoreNames: makeStoreNameList(OFFLINE_STORE_NAMES),
    onversionchange: null as (() => void) | null,
    onclose: null as (() => void) | null,
    close: vi.fn(),
    transaction: vi.fn(
      (_names: string | string[], _mode?: IDBTransactionMode) => {
        let pending = 0;
        let completed = false;
        let aborted = false;
        const tx: Record<string, unknown> = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          abort: () => {
            if (completed || aborted) return;
            aborted = true;
            completed = true;
            queueMicrotask(() => {
              (tx.onabort as (() => void) | null)?.();
            });
          },
        };
        const maybeComplete = () => {
          if (completed || aborted || pending > 0) return;
          completed = true;
          queueMicrotask(() => {
            (tx.oncomplete as (() => void) | null)?.();
          });
        };
        const makeReq = <T>(getValue: () => T) => {
          pending += 1;
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            pending -= 1;
            maybeComplete();
          };
          const result = getValue();
          let onsuccessHandler: (() => void) | null = null;
          const req: Record<string, unknown> = {
            result,
            onerror: null,
            get onsuccess() {
              return onsuccessHandler;
            },
            set onsuccess(fn: (() => void) | null) {
              onsuccessHandler = fn;
              if (typeof fn === 'function') {
                queueMicrotask(() => {
                  fn();
                  finish();
                });
              } else {
                finish();
              }
            },
          };
          queueMicrotask(() => {
            if (!onsuccessHandler) finish();
          });
          return req;
        };
        tx.objectStore = (storeName: string) => {
          const store = stores.get(storeName)!;
          const keyPath = keyPaths[storeName]!;
          return {
            get: (key: string) => makeReq(() => store.get(key)),
            getAll: () => makeReq(() => [...store.values()]),
            put: (value: Record<string, unknown>) => {
              store.set(String(value[keyPath]), value);
              return makeReq(() => value[keyPath]);
            },
            delete: (key: string) => {
              store.delete(key);
              return makeReq(() => undefined);
            },
            clear: () => {
              store.clear();
              return makeReq(() => undefined);
            },
          };
        };
        queueMicrotask(maybeComplete);
        return tx;
      },
    ),
  };

  return db;
}

describe('offline IndexedDB resilience', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('rejects cleanly when indexedDB access or open() throws synchronously and recovers on retry', async () => {
    let throwGetter = true;
    const fakeDb = {
      objectStoreNames: makeStoreNameList(OFFLINE_STORE_NAMES),
      onversionchange: null,
      onclose: null,
      close: vi.fn(),
    };
    const openSpy = vi.fn(() => {
      const req: Record<string, unknown> = {
        result: fakeDb,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        (req.onsuccess as (() => void) | null)?.();
      });
      return req;
    });

    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      get() {
        if (throwGetter) {
          throw new DOMException(
            'Blocked by privacy settings',
            'SecurityError',
          );
        }
        return { open: openSpy };
      },
    });

    await expect(openOfflineDatabase()).rejects.toThrow(
      'Blocked by privacy settings',
    );

    throwGetter = false;
    openSpy.mockImplementationOnce(() => {
      throw new DOMException('Transient open failure', 'UnknownError');
    });

    await expect(openOfflineDatabase()).rejects.toThrow(
      'Transient open failure',
    );

    const opened = await openOfflineDatabase();
    expect(opened).toBe(fakeDb);
    (fakeDb as { onclose: (() => void) | null }).onclose?.();
  });

  it('resets cached database handle on InvalidStateError in getAllRecords and clears surviving stores individually if multi-store clear fails', async () => {
    const storeContents = new Map<string, Map<string, unknown>>([
      [
        'meta',
        new Map([['active-scope', { key: 'active-scope', value: 'admin' }]]),
      ],
      [
        'articles',
        new Map([['admin\u0000a1', { key: 'admin\u0000a1', id: 'a1' }]]),
      ],
      [
        'digests',
        new Map([['admin\u0000d1', { key: 'admin\u0000d1', id: 'd1' }]]),
      ],
      ['outbox', new Map([['m1', { id: 'm1', scope: 'admin' }]])],
    ]);

    const brokenDb = {
      objectStoreNames: makeStoreNameList(OFFLINE_STORE_NAMES),
      onversionchange: null,
      onclose: null,
      close: vi.fn(),
      transaction: vi.fn(() => {
        throw makeInvalidStateError();
      }),
    };

    const secondDb = {
      objectStoreNames: makeStoreNameList(OFFLINE_STORE_NAMES),
      onversionchange: null,
      onclose: null,
      close: vi.fn(),
      transaction: vi.fn((names: string | string[]) => {
        if (Array.isArray(names)) {
          throw new Error('Multi-store transaction failed on outbox');
        }
        if (names === 'outbox') {
          throw new Error('Outbox store corrupted');
        }
        const tx: Record<string, unknown> = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: (storeName: string) => ({
            clear: () => {
              storeContents.get(storeName)?.clear();
              queueMicrotask(() => {
                (tx.oncomplete as (() => void) | null)?.();
              });
              return { onsuccess: null, onerror: null };
            },
            getAll: () => {
              const req: Record<string, unknown> = {
                result: [...(storeContents.get(storeName)?.values() ?? [])],
                onsuccess: null,
                onerror: null,
              };
              queueMicrotask(() => {
                (req.onsuccess as (() => void) | null)?.();
                (tx.oncomplete as (() => void) | null)?.();
              });
              return req;
            },
          }),
        };
        return tx;
      }),
    };

    let openCount = 0;
    vi.stubGlobal('indexedDB', {
      open: vi.fn(() => {
        openCount += 1;
        const dbInstance = openCount === 1 ? brokenDb : secondDb;
        const req: Record<string, unknown> = {
          result: dbInstance,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          (req.onsuccess as (() => void) | null)?.();
        });
        return req;
      }),
    });

    // 1. InvalidStateError on broken handle closes it, resets databasePromise, and retries once on secondDb
    await expect(getAllRecords('outbox')).rejects.toThrow(
      'Outbox store corrupted',
    );
    expect(brokenDb.close).toHaveBeenCalledOnce();
    expect(openCount).toBe(2);

    // 2. Subsequent clearOfflineStores uses secondDb; multi-store transaction fails, per-store fallback purges meta/articles/digests while rethrowing error
    await expect(clearOfflineStores()).rejects.toThrow(
      'Multi-store transaction failed on outbox',
    );
    expect(storeContents.get('articles')?.size).toBe(0);
    expect(storeContents.get('digests')?.size).toBe(0);
    expect(storeContents.get('meta')?.size).toBe(0);
    expect(secondDb.close).toHaveBeenCalledOnce();
  });

  it('detects QuotaExceededError across browser variants and bounds withQuotaRecovery to 3 passes', async () => {
    expect(
      isQuotaExceededError(new DOMException('Full', 'QuotaExceededError')),
    ).toBe(true);
    expect(
      isQuotaExceededError(
        Object.assign(new Error('Firefox quota'), {
          name: 'NS_ERROR_DOM_QUOTA_REACHED',
        }),
      ),
    ).toBe(true);
    expect(isQuotaExceededError({ code: 22 })).toBe(true);
    expect(isQuotaExceededError({ code: 1014 })).toBe(true);
    expect(
      isQuotaExceededError(
        new Error('Wrapped', {
          cause: new DOMException('Disk full', 'QuotaExceededError'),
        }),
      ),
    ).toBe(true);
    expect(isQuotaExceededError(new Error('Network failure'))).toBe(false);
    expect(isQuotaExceededError(null)).toBe(false);

    const quotaErr = new DOMException('Quota full', 'QuotaExceededError');
    const evict = vi.fn(async () => true);
    const write = vi.fn(async () => {
      throw quotaErr;
    });

    await expect(withQuotaRecovery(write, evict, 10)).rejects.toBe(quotaErr);
    expect(evict).toHaveBeenCalledTimes(MAX_QUOTA_EVICTION_PASSES);
    expect(write).toHaveBeenCalledTimes(MAX_QUOTA_EVICTION_PASSES + 1);
  });

  it('commits outbox records and outbox-sequence meta in a single readwrite transaction', async () => {
    const outboxStore = new Map<string, unknown>([
      ['old-id', { id: 'old-id' }],
    ]);
    const metaStore = new Map<string, unknown>();
    const transactionSpy = vi.fn((names: string | string[], mode: string) => {
      expect(names).toEqual(['outbox', 'meta']);
      expect(mode).toBe('readwrite');
      const tx: Record<string, unknown> = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore: (storeName: string) => {
          if (storeName === 'outbox') {
            return {
              delete: (key: string) => outboxStore.delete(key),
              put: (record: { id: string }) =>
                outboxStore.set(record.id, record),
            };
          }
          return {
            put: (record: { key: string; value: number }) => {
              metaStore.set(record.key, record.value);
              queueMicrotask(() => {
                (tx.oncomplete as (() => void) | null)?.();
              });
            },
          };
        },
      };
      return tx;
    });

    const fakeDb = {
      objectStoreNames: makeStoreNameList(OFFLINE_STORE_NAMES),
      onversionchange: null,
      onclose: null,
      close: vi.fn(),
      transaction: transactionSpy,
    };

    vi.stubGlobal('indexedDB', {
      open: vi.fn(() => {
        const req: Record<string, unknown> = {
          result: fakeDb,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          (req.onsuccess as (() => void) | null)?.();
        });
        return req;
      }),
    });

    const mutation: OfflineMutation = {
      id: 'mut-1',
      idempotencyKey: 'idem-1',
      scope: 'alice',
      articleId: 'art-1',
      type: 'save',
      dedupeKey: 'art-1:save',
      sequence: 7,
      queuedAt: 1000,
      attempts: 0,
      nextAttemptAt: 1000,
      state: 'pending',
    };

    await commitOutboxBatch([mutation], ['old-id'], 'outbox-sequence:alice', 7);

    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(outboxStore.has('old-id')).toBe(false);
    expect(outboxStore.get('mut-1')).toEqual(mutation);
    expect(metaStore.get('outbox-sequence:alice')).toBe(7);
    (fakeDb as { onclose: (() => void) | null }).onclose?.();
  });

  it('recovers from InvalidStateError on a stale handle with a single retry across all seven db helpers', async () => {
    const sampleArticle = {
      key: 'admin\u0000a1',
      id: 'a1',
      scope: 'admin',
      cacheVersion: 'v1',
      cachedAt: 1_000,
      updatedAt: 1_000,
      url: 'https://example.com/a1',
      title: 'Article 1',
      summary: 'Summary 1',
      content: '<p>Body 1</p>',
      read: false,
      saved: false,
      hidden: false,
    } as unknown as CachedArticle;
    const sampleMutation: OfflineMutation = {
      id: 'm1',
      idempotencyKey: 'idem-1',
      scope: 'admin',
      articleId: 'a1',
      type: 'save',
      dedupeKey: 'a1:save',
      sequence: 1,
      queuedAt: 1_000,
      attempts: 0,
      nextAttemptAt: 1_000,
      state: 'pending',
    };

    const cases: Array<{
      name: string;
      initial?: Partial<Record<string, Map<string, unknown>>>;
      run: () => Promise<unknown>;
      verify: (
        result: unknown,
        freshDb: ReturnType<typeof createInMemoryFakeDb>,
      ) => void;
    }> = [
      {
        name: 'getMetaValue',
        initial: {
          meta: new Map([
            ['active-scope', { key: 'active-scope', value: 'admin' }],
          ]),
        },
        run: () => getMetaValue('active-scope'),
        verify: (result) => {
          expect(result).toBe('admin');
        },
      },
      {
        name: 'putMetaValue',
        run: () => putMetaValue('active-scope', 'admin'),
        verify: (_result, freshDb) => {
          expect(freshDb.stores.get('meta')?.get('active-scope')).toEqual({
            key: 'active-scope',
            value: 'admin',
          });
        },
      },
      {
        name: 'getMetaValues',
        initial: {
          meta: new Map([
            ['active-scope', { key: 'active-scope', value: 'admin' }],
            [
              'server-state-at:admin',
              { key: 'server-state-at:admin', value: 42 },
            ],
          ]),
        },
        run: () =>
          getMetaValues(['active-scope', 'server-state-at:admin', 'missing']),
        verify: (result) => {
          const values = result as Map<string, string | number | undefined>;
          expect(values.get('active-scope')).toBe('admin');
          expect(values.get('server-state-at:admin')).toBe(42);
          expect(values.get('missing')).toBeUndefined();
        },
      },
      {
        name: 'putMetaValues',
        run: () =>
          putMetaValues([
            ['active-scope', 'admin'],
            ['cache-version', 'v1'],
          ]),
        verify: (_result, freshDb) => {
          expect(freshDb.stores.get('meta')?.get('active-scope')).toEqual({
            key: 'active-scope',
            value: 'admin',
          });
          expect(freshDb.stores.get('meta')?.get('cache-version')).toEqual({
            key: 'cache-version',
            value: 'v1',
          });
        },
      },
      {
        name: 'updateMetaValues',
        initial: {
          meta: new Map([
            [
              'server-state-at:admin',
              { key: 'server-state-at:admin', value: 10 },
            ],
          ]),
        },
        run: () =>
          updateMetaValues(['server-state-at:admin'], (values) => {
            const next = Number(values.get('server-state-at:admin') ?? 0) + 5;
            return {
              writes: [['server-state-at:admin', next]],
              result: next,
            };
          }),
        verify: (result, freshDb) => {
          expect(result).toBe(15);
          expect(
            freshDb.stores.get('meta')?.get('server-state-at:admin'),
          ).toEqual({
            key: 'server-state-at:admin',
            value: 15,
          });
        },
      },
      {
        name: 'getAllRecords',
        initial: {
          articles: new Map([[sampleArticle.key, sampleArticle]]),
        },
        run: () => getAllRecords('articles'),
        verify: (result) => {
          expect(result).toEqual([sampleArticle]);
        },
      },
      {
        name: 'putRecords',
        run: () => putRecords('articles', [sampleArticle]),
        verify: (_result, freshDb) => {
          expect(
            freshDb.stores.get('articles')?.get(sampleArticle.key),
          ).toEqual(sampleArticle);
        },
      },
      {
        name: 'replaceRecords',
        initial: {
          articles: new Map([
            ['admin\u0000old', { key: 'admin\u0000old', id: 'old' }],
          ]),
        },
        run: () =>
          replaceRecords('articles', [sampleArticle], ['admin\u0000old']),
        verify: (_result, freshDb) => {
          expect(freshDb.stores.get('articles')?.has('admin\u0000old')).toBe(
            false,
          );
          expect(
            freshDb.stores.get('articles')?.get(sampleArticle.key),
          ).toEqual(sampleArticle);
        },
      },
      {
        name: 'settleOutboxReplay',
        initial: {
          outbox: new Map([
            ['m1', sampleMutation],
            ['m2', { ...sampleMutation, id: 'm2', sequence: 2 }],
          ]),
        },
        run: () =>
          settleOutboxReplay([{ ...sampleMutation, attempts: 1 }], ['m2']),
        verify: (_result, freshDb) => {
          expect(freshDb.stores.get('outbox')?.has('m2')).toBe(false);
          expect(
            (freshDb.stores.get('outbox')?.get('m1') as OfflineMutation)
              ?.attempts,
          ).toBe(1);
        },
      },
      {
        name: 'clearOfflineStores',
        initial: {
          meta: new Map([
            ['active-scope', { key: 'active-scope', value: 'admin' }],
          ]),
          articles: new Map([[sampleArticle.key, sampleArticle]]),
        },
        run: () => clearOfflineStores(),
        verify: (_result, freshDb) => {
          expect(freshDb.stores.get('meta')?.size).toBe(0);
          expect(freshDb.stores.get('articles')?.size).toBe(0);
        },
      },
    ];

    for (const testCase of cases) {
      const brokenDb = {
        objectStoreNames: makeStoreNameList(OFFLINE_STORE_NAMES),
        onversionchange: null as (() => void) | null,
        onclose: null as (() => void) | null,
        close: vi.fn(),
        transaction: vi.fn(() => {
          throw makeInvalidStateError(`stale handle for ${testCase.name}`);
        }),
      };
      const freshDb = createInMemoryFakeDb(testCase.initial);
      let openCount = 0;
      const openSpy = vi.fn(() => {
        openCount += 1;
        const dbInstance = openCount === 1 ? brokenDb : freshDb;
        const req: Record<string, unknown> = {
          result: dbInstance,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          (req.onsuccess as (() => void) | null)?.();
        });
        return req;
      });
      vi.stubGlobal('indexedDB', { open: openSpy });

      const result = await testCase.run();
      testCase.verify(result, freshDb);
      expect(brokenDb.close).toHaveBeenCalledOnce();
      expect(openSpy).toHaveBeenCalledTimes(2);

      // Reset module databasePromise before the next helper case
      freshDb.onclose?.();
    }
  });

  it('caps InvalidStateError retries to at most once per call when storage stays broken', async () => {
    const closeSpies: Array<ReturnType<typeof vi.fn>> = [];
    const openSpy = vi.fn(() => {
      const close = vi.fn();
      closeSpies.push(close);
      const brokenDb = {
        objectStoreNames: makeStoreNameList(OFFLINE_STORE_NAMES),
        onversionchange: null,
        onclose: null,
        close,
        transaction: vi.fn(() => {
          throw makeInvalidStateError('Storage permanently closed');
        }),
      };
      const req: Record<string, unknown> = {
        result: brokenDb,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        (req.onsuccess as (() => void) | null)?.();
      });
      return req;
    });
    vi.stubGlobal('indexedDB', { open: openSpy });

    await expect(getMetaValue('active-scope')).rejects.toThrow(
      'Storage permanently closed',
    );
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(closeSpies).toHaveLength(2);
    expect(closeSpies[0]).toHaveBeenCalledOnce();
    expect(closeSpies[1]).toHaveBeenCalledOnce();
  });

  it('rejects and resets databasePromise when openOfflineDatabase stays blocked past timeout and closes late handles', async () => {
    vi.useFakeTimers();

    const lateDb = createInMemoryFakeDb();
    const freshDb = createInMemoryFakeDb();
    const openRequests: Array<Record<string, unknown>> = [];
    let openCount = 0;

    const openSpy = vi.fn(() => {
      openCount += 1;
      const req: Record<string, unknown> = {
        result: openCount === 1 ? lateDb : freshDb,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      openRequests.push(req);
      if (openCount === 1) {
        queueMicrotask(() => {
          (req.onblocked as (() => void) | null)?.();
        });
      } else {
        queueMicrotask(() => {
          (req.onsuccess as (() => void) | null)?.();
        });
      }
      return req;
    });
    vi.stubGlobal('indexedDB', { open: openSpy });

    const firstOpen = openOfflineDatabase();
    const expectation = expect(firstOpen).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(OFFLINE_DB_OPEN_BLOCKED_TIMEOUT_MS);
    await expectation;

    // If the blocked request resolves late after timeout, it must close immediately
    (openRequests[0]?.onsuccess as (() => void) | null)?.();
    expect(lateDb.close).toHaveBeenCalledOnce();

    // Subsequent open succeeds on a fresh request because databasePromise was cleared
    const secondOpen = openOfflineDatabase();
    await vi.advanceTimersByTimeAsync(0);
    await expect(secondOpen).resolves.toBe(freshDb);
    freshDb.onclose?.();
  });

  it('recovers activateOfflineUser and resolveWritableScope after an idle handle closes with InvalidStateError', async () => {
    let failFirstTx = true;
    const brokenDb = {
      objectStoreNames: makeStoreNameList(OFFLINE_STORE_NAMES),
      onversionchange: null as (() => void) | null,
      onclose: null as (() => void) | null,
      close: vi.fn(),
      transaction: vi.fn(() => {
        if (failFirstTx) {
          failFirstTx = false;
          throw makeInvalidStateError('Idle connection closed');
        }
        throw new Error('Unexpected call on broken handle');
      }),
    };
    const freshDb = createInMemoryFakeDb();
    let openCount = 0;

    vi.stubGlobal('indexedDB', {
      open: vi.fn(() => {
        openCount += 1;
        const dbInstance = openCount === 1 ? brokenDb : freshDb;
        const req: Record<string, unknown> = {
          result: dbInstance,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          (req.onsuccess as (() => void) | null)?.();
        });
        return req;
      }),
    });

    await expect(activateOfflineUser('admin')).resolves.toBe('admin');
    await expect(resolveWritableScope('admin')).resolves.toBe('admin');
    expect(brokenDb.close).toHaveBeenCalledOnce();
    expect(openCount).toBe(2);
    expect(freshDb.stores.get('meta')?.get('active-scope')).toEqual({
      key: 'active-scope',
      value: 'admin',
    });

    freshDb.onclose?.();
  });

  it('batches watermark, anchor, snapshot timestamp, and ETag updates atomically in 1 readwrite meta transaction', async () => {
    const fakeDb = createInMemoryFakeDb({
      meta: new Map([
        ['active-scope', { key: 'active-scope', value: 'atomic-user' }],
        [
          'server-state-at:atomic-user',
          { key: 'server-state-at:atomic-user', value: 1000 },
        ],
        [
          'server-state-lineage:atomic-user',
          { key: 'server-state-lineage:atomic-user', value: 'lineage-1' },
        ],
        [
          'server-state-revision:atomic-user',
          { key: 'server-state-revision:atomic-user', value: 10 },
        ],
        [
          'server-state-anchor:atomic-user',
          { key: 'server-state-anchor:atomic-user', value: 'anchor-10' },
        ],
        [
          'last-snapshot-at:atomic-user',
          { key: 'last-snapshot-at:atomic-user', value: 2000 },
        ],
        [
          'snapshot-etag:atomic-user',
          { key: 'snapshot-etag:atomic-user', value: 'W/"etag-10"' },
        ],
      ]),
    });
    vi.stubGlobal('indexedDB', {
      open: vi.fn(() => {
        const req: Record<string, unknown> = {
          result: fakeDb,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          (req.onsuccess as (() => void) | null)?.();
        });
        return req;
      }),
    });

    const countMetaTransactions = () =>
      fakeDb.transaction.mock.calls.filter(([names]) =>
        Array.isArray(names) ? names.includes('meta') : names === 'meta',
      );

    // 1. Accepted snapshot commits watermark, anchor, snapshotAt, and ETag in 1 readwrite meta tx
    fakeDb.transaction.mockClear();
    const acceptedEval = await evaluateServerWatermark(
      'atomic-user',
      1050,
      getClearGeneration(),
      {
        serverRevision: 11,
        stateLineageId: 'lineage-1',
        stateHistoryAnchor: 'anchor-11',
        stateAnchorPresent: true,
        hasIncomingAnchorField: true,
        snapshotEtag: 'W/"etag-11"',
        checkSnapshotAt: true,
        snapshotAt: 2100,
        updateSavedSnapshotAt: true,
      },
    );
    expect(acceptedEval).toEqual({
      isRollback: false,
      restoredWatermark: null,
      previousWatermark: 1000,
      incomingWatermark: 1050,
      snapshotAccepted: true,
    });
    expect(countMetaTransactions()).toHaveLength(1);
    expect(countMetaTransactions()[0]?.[1]).toBe('readwrite');
    expect(
      fakeDb.stores.get('meta')?.get('server-state-at:atomic-user'),
    ).toEqual({
      key: 'server-state-at:atomic-user',
      value: 1050,
    });
    expect(
      fakeDb.stores.get('meta')?.get('server-state-anchor:atomic-user'),
    ).toEqual({
      key: 'server-state-anchor:atomic-user',
      value: 'anchor-11',
    });
    expect(fakeDb.stores.get('meta')?.get('snapshot-etag:atomic-user')).toEqual(
      {
        key: 'snapshot-etag:atomic-user',
        value: 'W/"etag-11"',
      },
    );

    // 2. Stale snapshotAt (< 2100, non-rollback) does NOT overwrite snapshot-etag
    fakeDb.transaction.mockClear();
    const staleEval = await evaluateServerWatermark(
      'atomic-user',
      1050,
      getClearGeneration(),
      {
        serverRevision: 11,
        stateLineageId: 'lineage-1',
        stateHistoryAnchor: 'anchor-11',
        stateAnchorPresent: true,
        hasIncomingAnchorField: true,
        snapshotEtag: 'W/"stale-etag"',
        checkSnapshotAt: true,
        snapshotAt: 1900,
        updateSavedSnapshotAt: true,
      },
    );
    expect(staleEval.snapshotAccepted).toBe(false);
    expect(countMetaTransactions()).toHaveLength(1);
    expect(fakeDb.stores.get('meta')?.get('snapshot-etag:atomic-user')).toEqual(
      {
        key: 'snapshot-etag:atomic-user',
        value: 'W/"etag-11"',
      },
    );

    // 3. Rollback via recordServerMutationWatermark atomically clears snapshot-etag in 1 readwrite meta tx
    fakeDb.transaction.mockClear();
    const rollbackDetected = await recordServerMutationWatermark(
      'atomic-user',
      900,
      905,
      {
        previousServerRevision: 8,
        serverRevision: 9,
        stateLineageId: 'lineage-1',
        previousStateHistoryAnchor: null,
        stateHistoryAnchor: 'anchor-9',
        stateAnchorPresent: false,
      },
    );
    expect(rollbackDetected).toBe(true);
    expect(countMetaTransactions()).toHaveLength(1);
    expect(countMetaTransactions()[0]?.[1]).toBe('readwrite');
    expect(fakeDb.stores.get('meta')?.get('snapshot-etag:atomic-user')).toEqual(
      {
        key: 'snapshot-etag:atomic-user',
        value: '',
      },
    );

    // 4. Batched helper sanity checks (getMetaValues, putMetaValues, updateMetaValues)
    await putMetaValues([
      ['batch-a', 'val-a'],
      ['batch-b', 42],
    ]);
    const readMap = await getMetaValues(['batch-a', 'batch-b', 'missing']);
    expect(readMap.get('batch-a')).toBe('val-a');
    expect(readMap.get('batch-b')).toBe(42);
    expect(readMap.get('missing')).toBeUndefined();

    const updatedVal = await updateMetaValues(['batch-b'], (values) => {
      const next = Number(values.get('batch-b') ?? 0) + 8;
      return { writes: [['batch-b', next]], result: next };
    });
    expect(updatedVal).toBe(50);

    fakeDb.onclose?.();
  });

  it('batches recordServerMutationWatermark into 1 readwrite meta transaction for steady-state and rollback paths', async () => {
    const fakeDb = createInMemoryFakeDb();
    vi.stubGlobal('indexedDB', {
      open: vi.fn(() => {
        const req: Record<string, unknown> = {
          result: fakeDb,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          (req.onsuccess as (() => void) | null)?.();
        });
        return req;
      }),
    });

    const countMetaTransactions = () =>
      fakeDb.transaction.mock.calls.filter(([names]) =>
        Array.isArray(names) ? names.includes('meta') : names === 'meta',
      );

    await activateOfflineUser('tx-user');

    // Steady-state mutation watermark advance
    fakeDb.transaction.mockClear();
    const steadyRollback = await recordServerMutationWatermark(
      'tx-user',
      1000,
      1005,
      {
        previousServerRevision: 10,
        serverRevision: 11,
        stateLineageId: 'lineage-1',
        previousStateHistoryAnchor: 'anchor-10',
        stateHistoryAnchor: 'anchor-11',
        stateAnchorPresent: true,
      },
    );
    expect(steadyRollback).toBe(false);
    const steadyCalls = countMetaTransactions();
    expect(steadyCalls).toHaveLength(1);
    expect(steadyCalls[0]?.[1]).toBe('readwrite');
    expect(fakeDb.stores.get('meta')?.get('server-state-at:tx-user')).toEqual({
      key: 'server-state-at:tx-user',
      value: 1005,
    });
    expect(
      fakeDb.stores.get('meta')?.get('server-state-revision:tx-user'),
    ).toEqual({
      key: 'server-state-revision:tx-user',
      value: 11,
    });
    expect(
      fakeDb.stores.get('meta')?.get('server-state-anchor:tx-user'),
    ).toEqual({
      key: 'server-state-anchor:tx-user',
      value: 'anchor-11',
    });

    // Rollback detection path (regressed watermark + missing anchor)
    fakeDb.transaction.mockClear();
    const detectedRollback = await recordServerMutationWatermark(
      'tx-user',
      900,
      905,
      {
        previousServerRevision: 8,
        serverRevision: 9,
        stateLineageId: 'lineage-1',
        previousStateHistoryAnchor: null,
        stateHistoryAnchor: 'anchor-9',
        stateAnchorPresent: false,
      },
    );
    expect(detectedRollback).toBe(true);
    const rollbackCalls = countMetaTransactions();
    expect(rollbackCalls).toHaveLength(1);
    expect(rollbackCalls[0]?.[1]).toBe('readwrite');
    expect(fakeDb.stores.get('meta')?.get('save-404-rollback:tx-user')).toEqual(
      {
        key: 'save-404-rollback:tx-user',
        value: 1,
      },
    );
    expect(
      fakeDb.stores.get('meta')?.get('rollback-restored-at:tx-user'),
    ).toEqual({
      key: 'rollback-restored-at:tx-user',
      value: 900,
    });
    expect(fakeDb.stores.get('meta')?.get('server-state-at:tx-user')).toEqual({
      key: 'server-state-at:tx-user',
      value: 905,
    });

    fakeDb.onclose?.();
  });

  it('batches evaluateServerWatermark into 1 readwrite meta transaction for steady-state and rollback-clear paths', async () => {
    const fakeDb = createInMemoryFakeDb({
      meta: new Map([
        ['active-scope', { key: 'active-scope', value: 'eval-user' }],
        [
          'server-state-at:eval-user',
          { key: 'server-state-at:eval-user', value: 1000 },
        ],
        [
          'server-state-lineage:eval-user',
          { key: 'server-state-lineage:eval-user', value: 'lineage-1' },
        ],
        [
          'server-state-revision:eval-user',
          { key: 'server-state-revision:eval-user', value: 10 },
        ],
        [
          'server-state-anchor:eval-user',
          { key: 'server-state-anchor:eval-user', value: 'anchor-10' },
        ],
      ]),
    });
    vi.stubGlobal('indexedDB', {
      open: vi.fn(() => {
        const req: Record<string, unknown> = {
          result: fakeDb,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          (req.onsuccess as (() => void) | null)?.();
        });
        return req;
      }),
    });

    const countMetaTransactions = () =>
      fakeDb.transaction.mock.calls.filter(([names]) =>
        Array.isArray(names) ? names.includes('meta') : names === 'meta',
      );

    // Steady-state evaluation
    fakeDb.transaction.mockClear();
    const steadyEval = await evaluateServerWatermark(
      'eval-user',
      1020,
      getClearGeneration(),
      {
        serverRevision: 12,
        stateLineageId: 'lineage-1',
        stateHistoryAnchor: 'anchor-12',
        stateAnchorPresent: true,
        hasIncomingAnchorField: true,
      },
    );
    expect(steadyEval).toEqual({
      isRollback: false,
      restoredWatermark: null,
      previousWatermark: 1000,
      incomingWatermark: 1020,
    });
    const steadyCalls = countMetaTransactions();
    expect(steadyCalls).toHaveLength(1);
    expect(steadyCalls[0]?.[1]).toBe('readwrite');

    // Latch rollback flags and verify rollback-clear path runs in 1 readwrite meta tx
    fakeDb.stores.get('meta')!.set('save-404-rollback:eval-user', {
      key: 'save-404-rollback:eval-user',
      value: 1,
    });
    fakeDb.stores.get('meta')!.set('rollback-restored-at:eval-user', {
      key: 'rollback-restored-at:eval-user',
      value: 850,
    });

    fakeDb.transaction.mockClear();
    const rollbackEval = await evaluateServerWatermark(
      'eval-user',
      900,
      getClearGeneration(),
      {
        serverRevision: 9,
        stateLineageId: 'lineage-1',
        stateHistoryAnchor: 'anchor-9',
        stateAnchorPresent: true,
        hasIncomingAnchorField: true,
      },
    );
    expect(rollbackEval).toEqual({
      isRollback: true,
      restoredWatermark: 850,
      previousWatermark: 1020,
      incomingWatermark: 900,
    });
    const rollbackCalls = countMetaTransactions();
    expect(rollbackCalls).toHaveLength(1);
    expect(rollbackCalls[0]?.[1]).toBe('readwrite');
    expect(
      fakeDb.stores.get('meta')?.get('save-404-rollback:eval-user'),
    ).toEqual({
      key: 'save-404-rollback:eval-user',
      value: 0,
    });
    expect(
      fakeDb.stores.get('meta')?.get('rollback-restored-at:eval-user'),
    ).toEqual({
      key: 'rollback-restored-at:eval-user',
      value: -1,
    });

    fakeDb.onclose?.();
  });

  it('batches persistOfflineGlobalSettings metadata reads and writes and aborts updateMetaValues on compute throw', async () => {
    const fakeDb = createInMemoryFakeDb({
      meta: new Map([
        ['active-scope', { key: 'active-scope', value: 'prefs-user' }],
      ]),
    });
    vi.stubGlobal('indexedDB', {
      open: vi.fn(() => {
        const req: Record<string, unknown> = {
          result: fakeDb,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          (req.onsuccess as (() => void) | null)?.();
        });
        return req;
      }),
    });

    fakeDb.transaction.mockClear();
    await persistOfflineGlobalSettings('prefs-user', {
      hideOnOpen: true,
      articleOpenMode: 'reader',
      defaultArticleSort: 'newest',
      defaultFeedFilter: 'unread',
    });
    const metaModes = fakeDb.transaction.mock.calls
      .filter(([names]) =>
        Array.isArray(names) ? names.includes('meta') : names === 'meta',
      )
      .map(([, mode]) => mode);
    // 1 readonly (active-scope) + 1 readonly (4 settings keys) + 1 readwrite (4 settings keys)
    expect(metaModes).toEqual(['readonly', 'readonly', 'readwrite']);

    await expect(
      updateMetaValues(['active-scope'], () => {
        throw new Error('compute boom');
      }),
    ).rejects.toThrow('compute boom');

    fakeDb.onclose?.();
  });
});
