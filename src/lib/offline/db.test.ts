import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearOfflineStores,
  getAllRecords,
  OFFLINE_STORE_NAMES,
  openOfflineDatabase,
} from './db';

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

describe('offline IndexedDB resilience', () => {
  afterEach(() => {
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
        const err = new Error('Connection is closing');
        err.name = 'InvalidStateError';
        throw err;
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

    // 1. InvalidStateError on broken handle rejects outbox read AND resets databasePromise
    await expect(getAllRecords('outbox')).rejects.toThrow(
      'Connection is closing',
    );

    // 2. Subsequent clearOfflineStores opens secondDb; multi-store transaction fails, per-store fallback purges meta/articles/digests while rethrowing error
    await expect(clearOfflineStores()).rejects.toThrow(
      'Multi-store transaction failed on outbox',
    );
    expect(storeContents.get('articles')?.size).toBe(0);
    expect(storeContents.get('digests')?.size).toBe(0);
    expect(storeContents.get('meta')?.size).toBe(0);
    expect(secondDb.close).toHaveBeenCalledOnce();
  });
});
