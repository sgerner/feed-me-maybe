import { describe, expect, it, vi } from 'vitest';
import {
  createSavedSearchesLoader,
  normalizeSavedSearchItem,
  sortSavedSearches,
} from './saved-searches';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('client saved searches loader and state helpers', () => {
  it('normalizes fields and sorts pinned searches before case-insensitive names and recency', () => {
    const items = sortSavedSearches(
      [
        {
          id: 'u-old',
          name: 'alpha',
          query: 'alpha',
          sort: 'recent' as const,
          pinned: false,
          unreadCount: 2,
          totalCount: 5,
          updatedAt: 100,
        },
        {
          id: 'u-new',
          name: 'Alpha',
          query: 'alpha is:unread',
          sort: 'recent' as const,
          pinned: false,
          unreadCount: 1,
          totalCount: 1,
          updatedAt: 200,
        },
        {
          id: 'p-1',
          name: 'zeta',
          query: 'zeta',
          pinned: true,
          unreadCount: 3,
          totalCount: 4,
          updatedAt: 50,
        },
      ].map(normalizeSavedSearchItem),
    );

    expect(items.map((item) => item.id)).toEqual(['p-1', 'u-new', 'u-old']);
    expect(items[0]?.sort).toBe('relevance');
  });

  it('aborts older in-flight requests and ignores stale out-of-order responses', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const signals: AbortSignal[] = [];

    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) {
        signals.push(init.signal);
      }
      return signals.length === 1 ? first.promise : second.promise;
    });

    const loadedSnapshots: string[][] = [];
    const loader = createSavedSearchesLoader({
      fetchImpl: fetchMock as unknown as typeof fetch,
      timeoutMs: 0,
      onLoaded: (searches) => {
        loadedSnapshots.push(searches.map((item) => item.id));
      },
    });

    const firstPromise = loader.load();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    // Starting a second reload immediately aborts the first AbortController.
    const secondPromise = loader.load();
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    // Resolve the newer request first.
    second.resolve(
      Response.json({
        searches: [
          {
            id: 'fresh-search',
            name: 'Fresh',
            query: 'quantum',
            sort: 'relevance',
            pinned: true,
            unreadCount: 4,
            totalCount: 9,
          },
        ],
      }),
    );
    const secondResult = await secondPromise;
    expect(secondResult?.map((item) => item.id)).toEqual(['fresh-search']);

    // Even if the stale first promise resolves late without throwing AbortError,
    // the sequence guard drops it without overwriting state.
    first.resolve(
      Response.json({
        searches: [
          {
            id: 'stale-search',
            name: 'Stale',
            query: 'old',
            sort: 'recent',
            pinned: false,
            unreadCount: 0,
            totalCount: 0,
          },
        ],
      }),
    );
    const firstResult = await firstPromise;
    expect(firstResult).toBeNull();
    expect(loadedSnapshots).toEqual([['fresh-search']]);
  });

  it('cancels active requests cleanly on navigation or teardown', async () => {
    const pending = deferred<Response>();
    let capturedSignal: AbortSignal | undefined;
    const onLoaded = vi.fn();

    const loader = createSavedSearchesLoader({
      fetchImpl: (async (_url, init) => {
        capturedSignal = init?.signal ?? undefined;
        return pending.promise;
      }) as typeof fetch,
      timeoutMs: 0,
      onLoaded,
    });

    const loadPromise = loader.load();
    expect(capturedSignal?.aborted).toBe(false);

    loader.cancel();
    expect(capturedSignal?.aborted).toBe(true);

    pending.resolve(
      Response.json({
        searches: [{ id: 'late', name: 'Late', query: 'rust', pinned: true }],
      }),
    );
    expect(await loadPromise).toBeNull();
    expect(onLoaded).not.toHaveBeenCalled();
  });
});
