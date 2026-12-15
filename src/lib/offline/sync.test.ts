import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const memory = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>([
    ['articles', new Map()],
    ['digests', new Map()],
    ['outbox', new Map()],
  ]);
  const meta = new Map<string, string | number>();
  const keyFor = (record: unknown): string => {
    const entry = record as { key?: string; id?: string };
    return entry.key ?? entry.id ?? '';
  };

  return {
    stores,
    meta,
    reset() {
      for (const store of stores.values()) store.clear();
      meta.clear();
    },
    normalizeOfflineScope: (scope: string) => scope.trim(),
    scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
    async getAllRecords(name: string) {
      return [...(stores.get(name)?.values() ?? [])];
    },
    async getMetaValue(key: string) {
      return meta.get(key);
    },
    async getMetaValues(keys: readonly string[]) {
      return new Map(keys.map((key) => [key, meta.get(key)]));
    },
    async putMetaValue(key: string, value: string | number) {
      meta.set(key, value);
    },
    async putMetaValues(
      entries: ReadonlyArray<readonly [string, string | number]>,
    ) {
      for (const [key, value] of entries) meta.set(key, value);
    },
    async updateMetaValues<T>(
      readKeys: readonly string[],
      compute: (values: ReadonlyMap<string, string | number | undefined>) => {
        writes?: ReadonlyArray<readonly [string, string | number]>;
        result: T;
      },
    ) {
      const snapshot = new Map(readKeys.map((key) => [key, meta.get(key)]));
      const { writes, result } = compute(snapshot);
      if (writes) {
        for (const [key, value] of writes) meta.set(key, value);
      }
      return result;
    },
    async clearOfflineStores() {
      for (const store of stores.values()) store.clear();
      meta.clear();
    },
    async putRecords(name: string, records: unknown[]) {
      const store = stores.get(name)!;
      for (const record of records) store.set(keyFor(record), record);
    },
    async replaceRecords(name: string, records: unknown[], removed: string[]) {
      const store = stores.get(name)!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(record), record);
    },
    async commitOutboxBatch(
      records: unknown[],
      removed: string[],
      sequenceKey: string,
      nextSequence: number,
    ) {
      const store = stores.get('outbox')!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(record), record);
      meta.set(sequenceKey, nextSequence);
    },
    async settleOutboxReplay(updated: unknown[], removedIds: string[]) {
      const store = stores.get('outbox')!;
      for (const id of removedIds) store.delete(id);
      for (const record of updated as Array<{ id: string }>) {
        if (store.has(record.id)) store.set(record.id, record);
      }
    },
  };
});

vi.mock('./db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db')>();
  return Object.assign(memory, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});

import { getSnapshotRefreshInFlight, refreshCachedSnapshot } from './outbox';
import { abortActiveHeroImagePrefetches, activateOfflineUser } from './store';
import { installOfflineSync } from './sync';

describe('offline sync hero image prefetch lifecycle', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalNavigator = globalThis.navigator;
  const originalCaches = globalThis.caches;

  beforeEach(() => {
    memory.reset();
    abortActiveHeroImagePrefetches();
  });

  afterEach(() => {
    abortActiveHeroImagePrefetches();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: originalWindow,
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: originalDocument,
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    });
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: originalCaches,
    });
  });

  it('aborts in-flight hero image prefetches when the window offline event fires and prevents further cache writes', async () => {
    const windowTarget = new EventTarget();
    const documentTarget = new EventTarget();
    const navigatorState = { onLine: true };
    const cachedEntries = new Map<string, Response>();
    let abortedSignal: AbortSignal | undefined;
    let resolveImageStarted!: () => void;
    const imageStarted = new Promise<void>((resolve) => {
      resolveImageStarted = resolve;
    });

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: windowTarget,
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: Object.assign(documentTarget, { visibilityState: 'visible' }),
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: navigatorState,
    });
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: {
        open: vi.fn(async () => ({
          keys: vi.fn(async () => []),
          put: vi.fn(async (url: string, response: Response) => {
            cachedEntries.set(url, response);
          }),
        })),
      },
    });

    await activateOfflineUser('sync-reader');

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === '/api/offline/articles') {
        return new Response(
          JSON.stringify({
            snapshotAt: 1_750_000_600_000,
            savedArticles: [
              {
                id: 's1',
                url: 'https://example.com/s1',
                title: 'Saved 1',
                saved: true,
                image_url: 'https://cdn.example.net/hanging-hero.jpg',
              },
            ],
            articles: [],
            digests: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      abortedSignal = init?.signal ?? undefined;
      resolveImageStarted();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const cleanup = installOfflineSync('sync-reader', { fetchImpl });
    try {
      const ok = await refreshCachedSnapshot('sync-reader', {
        force: true,
        fetchImpl,
      });
      expect(ok).toBe(true);
      // Snapshot refresh clears entry.inFlight without waiting for hanging hero image downloads.
      expect(getSnapshotRefreshInFlight('sync-reader')).toBeUndefined();

      await imageStarted;
      navigatorState.onLine = false;
      windowTarget.dispatchEvent(new Event('offline'));

      expect(abortedSignal?.aborted).toBe(true);
      expect(cachedEntries.size).toBe(0);
    } finally {
      cleanup();
    }
  });
});
