import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OFFLINE_DB_OPEN_BLOCKED_TIMEOUT_MS,
  OFFLINE_STORE_NAMES,
  getAllRecords,
} from './db';
import {
  OFFLINE_OUTBOX_FALLBACK_MAX_BYTES,
  OFFLINE_OUTBOX_FALLBACK_MAX_MUTATIONS,
  enqueueOfflineMutation,
  enqueueOfflineMutations,
  getOfflineMutations,
  replayOfflineMutations,
} from './outbox';
import {
  OFFLINE_OUTBOX_FALLBACK_STORAGE_PREFIX,
  activateOfflineUser,
  cacheArticles,
  cacheDigest,
  clearOfflinePrivateData,
  clearReaderWebStorage,
  getCachedArticles,
  getCachedDigests,
  offlineOutboxFallbackStorageKey,
} from './store';
import type { OfflineMutation } from './types';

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

function makeQuotaExceededError(message = 'Storage quota exceeded'): Error {
  const error = new Error(message);
  error.name = 'QuotaExceededError';
  return error;
}

function createFakeLocalStorage() {
  const entries = new Map<string, string>();
  return {
    entries,
    get length() {
      return entries.size;
    },
    key(index: number): string | null {
      return [...entries.keys()][index] ?? null;
    },
    getItem(key: string): string | null {
      return entries.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      entries.set(key, String(value));
    },
    removeItem(key: string): void {
      entries.delete(key);
    },
    clear(): void {
      entries.clear();
    },
  };
}

interface ControllableDbOptions {
  failOutboxPutWithQuota?: boolean;
  blockOpen?: boolean;
}

function createControllableFakeIndexedDb(options: ControllableDbOptions = {}) {
  const stores = new Map<string, Map<string, unknown>>([
    ['meta', new Map()],
    ['articles', new Map()],
    ['digests', new Map()],
    ['outbox', new Map()],
  ]);
  const keyPaths: Record<string, string> = {
    meta: 'key',
    articles: 'key',
    digests: 'key',
    outbox: 'id',
  };
  const state = {
    failOutboxPutWithQuota: Boolean(options.failOutboxPutWithQuota),
    blockOpen: Boolean(options.blockOpen),
  };

  let activeDb: {
    onclose: (() => void) | null;
    close: ReturnType<typeof vi.fn>;
  } | null = null;

  const createDbHandle = () => {
    const db = {
      objectStoreNames: makeStoreNameList(OFFLINE_STORE_NAMES),
      onversionchange: null as (() => void) | null,
      onclose: null as (() => void) | null,
      close: vi.fn(),
      transaction: vi.fn((_names: string | string[]) => {
        let pending = 0;
        let completed = false;
        let aborted = false;
        const tx: Record<string, unknown> = {
          error: null,
          oncomplete: null,
          onerror: null,
          onabort: null,
        };
        const abortWith = (error: Error) => {
          if (completed || aborted) return;
          aborted = true;
          tx.error = error;
          queueMicrotask(() => {
            (tx.onerror as (() => void) | null)?.();
          });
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
              if (storeName === 'outbox' && state.failOutboxPutWithQuota) {
                abortWith(makeQuotaExceededError());
                return { onsuccess: null, onerror: null };
              }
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
      }),
    };
    activeDb = db;
    return db;
  };

  const indexedDbFactory = {
    open: vi.fn(() => {
      const db = createDbHandle();
      const req: Record<string, unknown> = {
        result: db,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (state.blockOpen) {
          (req.onblocked as (() => void) | null)?.();
        } else {
          (req.onsuccess as (() => void) | null)?.();
        }
      });
      return req;
    }),
  };

  return {
    stores,
    state,
    indexedDbFactory,
    resetHandle() {
      activeDb?.onclose?.();
    },
  };
}

describe('offline outbox fallback storage', () => {
  let fakeStorage: ReturnType<typeof createFakeLocalStorage>;
  let fakeIdb: ReturnType<typeof createControllableFakeIndexedDb>;

  beforeEach(async () => {
    fakeStorage = createFakeLocalStorage();
    fakeIdb = createControllableFakeIndexedDb();
    vi.stubGlobal('localStorage', fakeStorage);
    vi.stubGlobal('indexedDB', fakeIdb.indexedDbFactory);
    await clearOfflinePrivateData();
    await activateOfflineUser('alice');
  });

  afterEach(async () => {
    vi.useRealTimers();
    fakeIdb.state.blockOpen = false;
    fakeIdb.state.failOutboxPutWithQuota = false;
    fakeIdb.resetHandle();
    await clearOfflinePrivateData().catch(() => undefined);
    fakeIdb.resetHandle();
    vi.unstubAllGlobals();
  });

  it('persists compact mutations in scoped localStorage on QuotaExceededError, drops articleSnapshot, and evicts disposable unread articles and digests', async () => {
    await cacheArticles('alice', [
      {
        id: 'unread-disposable',
        url: 'https://example.com/unread',
        title: 'Disposable Unread',
        content: '<p>Huge cached body</p>',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'saved-protected',
        url: 'https://example.com/saved',
        title: 'Saved Article',
        content: '<p>Keep me</p>',
        read: true,
        saved: true,
        hidden: false,
      },
    ]);
    await cacheDigest('alice', {
      id: 'digest-1',
      generatedAt: 1_000,
      payload: {
        window: 'morning',
        date: '2026-12-07',
        summary: 'Morning digest',
        topStories: [{ articleId: 'unread-disposable', title: 'Story' }],
      },
    });

    expect((await getCachedArticles('alice')).map((a) => a.id)).toEqual(
      expect.arrayContaining(['unread-disposable', 'saved-protected']),
    );
    expect(await getCachedDigests('alice')).toHaveLength(1);

    // Exhaust IndexedDB quota for outbox writes
    fakeIdb.state.failOutboxPutWithQuota = true;

    const hugeBody = 'x'.repeat(200_000);
    const queued = await enqueueOfflineMutations('alice', [
      {
        articleId: 'art-1',
        type: 'save',
        queuedAt: 10_000,
        articleSnapshot: {
          id: 'art-1',
          url: 'https://example.com/art-1',
          title: 'Oversized Snapshot Article',
          content: hugeBody,
        },
      },
      {
        articleId: 'art-2',
        type: 'hide',
        queuedAt: 10_001,
      },
    ]);

    expect(queued).toHaveLength(2);
    expect(fakeIdb.stores.get('outbox')?.size).toBe(0);

    const fallbackKey = offlineOutboxFallbackStorageKey('alice');
    const rawFallback = fakeStorage.getItem(fallbackKey);
    expect(rawFallback).not.toBeNull();
    expect(rawFallback!).not.toContain(hugeBody);
    expect(rawFallback!).not.toContain('Oversized Snapshot Article');
    expect(rawFallback!).not.toContain('Morning digest');

    const parsed = JSON.parse(rawFallback!) as {
      version: number;
      scope: string;
      mutations: OfflineMutation[];
    };
    expect(parsed.version).toBe(1);
    expect(parsed.scope).toBe('alice');
    expect(parsed.mutations.map((m) => `${m.articleId}:${m.type}`)).toEqual([
      'art-1:save',
      'art-2:hide',
    ]);

    // Wait for background eviction to finish
    await vi.waitFor(async () => {
      expect(await getCachedDigests('alice')).toHaveLength(0);
      expect((await getCachedArticles('alice')).map((a) => a.id)).toEqual([
        'saved-protected',
      ]);
    });
  });

  it('persists mutations to scoped localStorage when openOfflineDatabase hits a blocked-open timeout and drains once IndexedDB unblocks', async () => {
    vi.useFakeTimers();
    fakeIdb.resetHandle();
    fakeIdb.state.blockOpen = true;

    const enqueuePromise = enqueueOfflineMutations('alice', [
      { articleId: 'art-blocked-1', type: 'save', queuedAt: 20_000 },
      { articleId: 'art-blocked-2', type: 'hide', queuedAt: 20_001 },
    ]);

    await vi.advanceTimersByTimeAsync(OFFLINE_DB_OPEN_BLOCKED_TIMEOUT_MS);
    const queued = await enqueuePromise;

    expect(queued.map((m) => `${m.articleId}:${m.type}`)).toEqual([
      'art-blocked-1:save',
      'art-blocked-2:hide',
    ]);
    expect(
      fakeStorage.getItem(offlineOutboxFallbackStorageKey('alice')),
    ).not.toBeNull();

    // Unblock IndexedDB and verify reading drains fallback entries into IndexedDB
    fakeIdb.state.blockOpen = false;
    vi.useRealTimers();

    const drained = await getOfflineMutations('alice');
    expect(drained.map((m) => `${m.articleId}:${m.type}`)).toEqual([
      'art-blocked-1:save',
      'art-blocked-2:hide',
    ]);
    expect(
      fakeStorage.getItem(offlineOutboxFallbackStorageKey('alice')),
    ).toBeNull();
    expect(
      (await getAllRecords<OfflineMutation>('outbox')).map((m) => m.articleId),
    ).toEqual(['art-blocked-1', 'art-blocked-2']);
  });

  it('drains fallback mutations back into IndexedDB in sequence order and coalesces cleanly before replay', async () => {
    // 1. Queue an initial mutation in IndexedDB (sequence 1)
    await enqueueOfflineMutation('alice', {
      articleId: 'art-coalesce',
      type: 'save',
      queuedAt: 1_000,
    });
    await enqueueOfflineMutation('alice', {
      articleId: 'art-keep',
      type: 'read',
      queuedAt: 1_001,
    });

    // 2. Simulate quota exhaustion: enqueue unsave (supersedes save) + hide (new)
    fakeIdb.state.failOutboxPutWithQuota = true;
    await enqueueOfflineMutations('alice', [
      { articleId: 'art-coalesce', type: 'unsave', queuedAt: 2_000 },
      { articleId: 'art-fallback', type: 'hide', queuedAt: 2_001 },
    ]);

    expect(
      fakeStorage.getItem(offlineOutboxFallbackStorageKey('alice')),
    ).not.toBeNull();

    // 3. IndexedDB recovers; replayOfflineMutations must drain + coalesce first
    fakeIdb.state.failOutboxPutWithQuota = false;
    const replayedCalls: Array<{ articleId: string; type: string }> = [];
    const fetchSpy = vi.fn(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          articleId: string;
          type: string;
        };
        replayedCalls.push({ articleId: body.articleId, type: body.type });
        return Response.json({ ok: true, changes: [] });
      },
    );

    const result = await replayOfflineMutations('alice', {
      fetchImpl: fetchSpy as unknown as typeof fetch,
      now: 3_000,
    });

    expect(result.synced).toBe(3);
    expect(result.remaining).toBe(0);
    // art-keep:read (seq 2) -> art-coalesce:unsave (superseded seq 1 save) -> art-fallback:hide
    expect(replayedCalls).toEqual([
      { articleId: 'art-keep', type: 'read' },
      { articleId: 'art-coalesce', type: 'unsave' },
      { articleId: 'art-fallback', type: 'hide' },
    ]);
    expect(
      fakeStorage.getItem(offlineOutboxFallbackStorageKey('alice')),
    ).toBeNull();
    expect(await getAllRecords<OfflineMutation>('outbox')).toEqual([]);
  });

  it('caps the fallback queue size and byte budget well below the 5 MB browser storage limit', async () => {
    fakeIdb.state.failOutboxPutWithQuota = true;

    const batch = Array.from(
      { length: OFFLINE_OUTBOX_FALLBACK_MAX_MUTATIONS + 50 },
      (_, index) => ({
        articleId: `art-${index}`,
        type: 'hide' as const,
        queuedAt: 10_000 + index,
        visibleArticleIds: Array.from(
          { length: 20 },
          (__, visIndex) => `visible-${index}-${visIndex}`,
        ),
        articleSnapshot: {
          id: `art-${index}`,
          url: `https://example.com/${index}`,
          title: `Article ${index}`,
          content: 'z'.repeat(10_000),
        },
      }),
    );

    await enqueueOfflineMutations('alice', batch);

    const raw = fakeStorage.getItem(offlineOutboxFallbackStorageKey('alice'));
    expect(raw).not.toBeNull();
    expect(raw!.length * 2).toBeLessThanOrEqual(
      OFFLINE_OUTBOX_FALLBACK_MAX_BYTES,
    );

    const parsed = JSON.parse(raw!) as { mutations: OfflineMutation[] };
    expect(parsed.mutations.length).toBeLessThanOrEqual(
      OFFLINE_OUTBOX_FALLBACK_MAX_MUTATIONS,
    );
    expect(parsed.mutations.length).toBeGreaterThan(0);
    // Newest mutations are preserved when capping
    expect(parsed.mutations.at(-1)?.articleId).toBe(
      `art-${OFFLINE_OUTBOX_FALLBACK_MAX_MUTATIONS + 49}`,
    );
  });

  it('clears all fallback queue entries in clearReaderWebStorage and during account switching', async () => {
    fakeIdb.state.failOutboxPutWithQuota = true;
    await enqueueOfflineMutation('alice', {
      articleId: 'art-private-1',
      type: 'save',
    });
    expect(
      fakeStorage.getItem(offlineOutboxFallbackStorageKey('alice')),
    ).not.toBeNull();

    // 1. clearReaderWebStorage removes all fallback keys
    clearReaderWebStorage();
    expect(
      [...fakeStorage.entries.keys()].filter((key) =>
        key.startsWith(OFFLINE_OUTBOX_FALLBACK_STORAGE_PREFIX),
      ),
    ).toEqual([]);

    // 2. Account switching in activateOfflineUser removes prior account's fallback queue
    await enqueueOfflineMutation('alice', {
      articleId: 'art-private-2',
      type: 'hide',
    });
    expect(
      fakeStorage.getItem(offlineOutboxFallbackStorageKey('alice')),
    ).not.toBeNull();

    fakeIdb.state.failOutboxPutWithQuota = false;
    await activateOfflineUser('bob');

    expect(
      fakeStorage.getItem(offlineOutboxFallbackStorageKey('alice')),
    ).toBeNull();
    expect(await getOfflineMutations('bob')).toEqual([]);
    expect(await getOfflineMutations('alice')).toEqual([]);

    // 3. Foreign fallback entries are also purged when IndexedDB has no prior active-scope record
    fakeIdb.stores.get('meta')?.delete('active-scope');
    fakeStorage.setItem(
      offlineOutboxFallbackStorageKey('alice'),
      JSON.stringify({
        version: 1,
        scope: 'alice',
        nextSequence: 1,
        mutations: [
          {
            id: 'm-foreign',
            idempotencyKey: 'idem-foreign',
            scope: 'alice',
            articleId: 'art-foreign',
            type: 'save',
            dedupeKey: 'art-foreign:save',
            sequence: 1,
            queuedAt: 1_000,
            attempts: 0,
            nextAttemptAt: 1_000,
            state: 'pending',
          },
        ],
      }),
    );

    await activateOfflineUser('charlie');
    expect(
      fakeStorage.getItem(offlineOutboxFallbackStorageKey('alice')),
    ).toBeNull();
    expect(await getOfflineMutations('charlie')).toEqual([]);
  });

  it('never reads or replays fallback entries for a mismatched scope or after clearOfflinePrivateData', async () => {
    fakeIdb.state.failOutboxPutWithQuota = true;
    await enqueueOfflineMutation('alice', {
      articleId: 'art-scoped',
      type: 'save',
    });

    // Attempting to read 'bob' while 'alice' is active must not return alice's fallback entries
    fakeIdb.state.failOutboxPutWithQuota = false;
    expect(await getOfflineMutations('bob')).toEqual([]);

    // Signing out clears fallback storage and advances clearGeneration
    await clearOfflinePrivateData();
    expect(
      fakeStorage.getItem(offlineOutboxFallbackStorageKey('alice')),
    ).toBeNull();

    // Even if a stale entry is manually injected for alice after sign-out,
    // alice is no longer an active writable scope so getOfflineMutations does not drain or return it.
    fakeStorage.setItem(
      offlineOutboxFallbackStorageKey('alice'),
      JSON.stringify({
        version: 1,
        scope: 'alice',
        nextSequence: 1,
        mutations: [
          {
            id: 'm-stale',
            idempotencyKey: 'idem-stale',
            scope: 'alice',
            articleId: 'art-stale',
            type: 'save',
            dedupeKey: 'art-stale:save',
            sequence: 1,
            queuedAt: 1_000,
            attempts: 0,
            nextAttemptAt: 1_000,
            state: 'pending',
          },
        ],
      }),
    );

    expect(await getOfflineMutations('alice')).toEqual([]);
    expect(await getAllRecords<OfflineMutation>('outbox')).toEqual([]);
  });

  it('handles unavailable or throwing localStorage cleanly in restricted contexts and service workers', async () => {
    // 1. Service worker context (no localStorage)
    vi.stubGlobal('localStorage', undefined);
    expect(() => clearReaderWebStorage()).not.toThrow();
    expect(await getOfflineMutations('alice')).toEqual([]);

    fakeIdb.state.failOutboxPutWithQuota = true;
    await expect(
      enqueueOfflineMutation('alice', {
        articleId: 'art-sw',
        type: 'save',
      }),
    ).rejects.toThrow(/quota/i);

    // 2. Restricted browser context where localStorage getter throws SecurityError
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Access denied', 'SecurityError');
      },
    });
    expect(() => clearReaderWebStorage()).not.toThrow();
    fakeIdb.state.failOutboxPutWithQuota = false;
    expect(await getOfflineMutations('alice')).toEqual([]);
  });
});
