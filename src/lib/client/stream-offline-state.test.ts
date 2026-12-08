import { describe, expect, it, vi } from 'vitest';
import { OFFLINE_PRIVATE_DATA_CLEARED_EVENT } from '#lib/offline/index.ts';
import {
  areReconciledArticlesUnchanged,
  buildCandidateServerArticles,
  computeReconciledRemovedDelta,
  createOfflineStreamReconciler,
  evaluateCategorySortSnapshot,
  matchesCategorySortFallbackUrl,
  resolveDefaultArticleSort,
  subscribePrivateDataCleared,
  syncFeedsAndRefresh,
  type ReconcilableArticle,
} from './stream-offline-state.ts';

function makeArticle(
  id: string,
  overrides: Partial<ReconcilableArticle> = {},
): ReconcilableArticle {
  return {
    id,
    local_only: false,
    read: false,
    saved: false,
    hidden: false,
    thumbs_up: false,
    thumbs_down: false,
    boosted: false,
    ...overrides,
  };
}

describe('resolveDefaultArticleSort', () => {
  it('returns newest and oldest verbatim and defaults everything else to ranked', () => {
    expect(resolveDefaultArticleSort('newest')).toBe('newest');
    expect(resolveDefaultArticleSort('oldest')).toBe('oldest');
    expect(resolveDefaultArticleSort('ranked')).toBe('ranked');
    expect(resolveDefaultArticleSort('latest')).toBe('ranked');
    expect(resolveDefaultArticleSort('')).toBe('ranked');
    expect(resolveDefaultArticleSort(undefined)).toBe('ranked');
    expect(resolveDefaultArticleSort(null)).toBe('ranked');
    expect(resolveDefaultArticleSort(123)).toBe('ranked');
  });
});

describe('matchesCategorySortFallbackUrl', () => {
  it('matches trimmed category and parsed sort including latest alias and default fallback', () => {
    expect(
      matchesCategorySortFallbackUrl({
        searchParams: new URLSearchParams('category=%20Tech%20&sort=latest'),
        incomingCategory: 'Tech',
        incomingSort: 'newest',
        defaultSort: 'ranked',
      }),
    ).toBe(true);

    expect(
      matchesCategorySortFallbackUrl({
        searchParams: new URLSearchParams(''),
        incomingCategory: '',
        incomingSort: 'oldest',
        defaultSort: 'oldest',
      }),
    ).toBe(true);

    expect(
      matchesCategorySortFallbackUrl({
        searchParams: new URLSearchParams('sort=unknown'),
        incomingCategory: '',
        incomingSort: 'newest',
        defaultSort: 'newest',
      }),
    ).toBe(true);
  });

  it('returns false when category or sort differs from URL parameters', () => {
    expect(
      matchesCategorySortFallbackUrl({
        searchParams: new URLSearchParams('category=News&sort=oldest'),
        incomingCategory: 'Tech',
        incomingSort: 'oldest',
        defaultSort: 'ranked',
      }),
    ).toBe(false);

    expect(
      matchesCategorySortFallbackUrl({
        searchParams: new URLSearchParams('category=News&sort=ranked'),
        incomingCategory: 'News',
        incomingSort: 'newest',
        defaultSort: 'newest',
      }),
    ).toBe(false);
  });
});

describe('evaluateCategorySortSnapshot', () => {
  it('ignores mismatched fallback payloads and avoids reading searchParams when online', () => {
    const getSearchParams = vi.fn(
      () => new URLSearchParams('category=Tech&sort=newest'),
    );
    const loaded = [makeArticle('a')];

    expect(
      evaluateCategorySortSnapshot({
        category: 'News',
        sort: 'newest',
        defaultSort: 'ranked',
        isFallback: true,
        hasLiveSnapshot: true,
        recoveredCount: 0,
        getSearchParams,
        lastViewKey: 'Tech:newest',
        loadedArticles: loaded,
        lastLoadedArticles: null,
      }),
    ).toBeNull();
    expect(getSearchParams).toHaveBeenCalledTimes(1);

    expect(
      evaluateCategorySortSnapshot({
        category: 'News',
        sort: 'newest',
        defaultSort: 'ranked',
        isFallback: false,
        hasLiveSnapshot: true,
        recoveredCount: 1,
        getSearchParams,
        lastViewKey: 'News:newest',
        loadedArticles: loaded,
        lastLoadedArticles: loaded,
      }),
    ).toEqual({
      category: 'News',
      sort: 'newest',
      viewKey: 'News:newest',
      viewChanged: false,
      skip: true,
    });
    expect(getSearchParams).toHaveBeenCalledTimes(1);

    expect(
      evaluateCategorySortSnapshot({
        category: 'Tech',
        sort: undefined,
        defaultSort: 'oldest',
        isFallback: false,
        hasLiveSnapshot: false,
        recoveredCount: 0,
        getSearchParams,
        lastViewKey: 'News:oldest',
        loadedArticles: loaded,
        lastLoadedArticles: loaded,
      }),
    ).toEqual({
      category: 'Tech',
      sort: 'oldest',
      viewKey: 'Tech:oldest',
      viewChanged: true,
      skip: false,
    });
  });
});

describe('syncFeedsAndRefresh', () => {
  it('prevents concurrent re-entry when already syncing', async () => {
    const setSyncing = vi.fn();
    const sync = vi.fn(async () => true);
    const refresh = vi.fn(async () => undefined);

    const result = await syncFeedsAndRefresh({
      isSyncing: () => true,
      setSyncing,
      sync,
      refresh,
    });

    expect(result).toBe(false);
    expect(setSyncing).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes when sync succeeds even if offline and resets syncing state', async () => {
    let syncing = false;
    const transitions: boolean[] = [];
    const sync = vi.fn(async () => true);
    const refresh = vi.fn(async () => undefined);

    const result = await syncFeedsAndRefresh({
      isSyncing: () => syncing,
      setSyncing: (value) => {
        syncing = value;
        transitions.push(value);
      },
      sync,
      refresh,
      isOnline: () => false,
    });

    expect(result).toBe(true);
    expect(transitions).toEqual([true, false]);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('refreshes when sync returns false while online, skips refresh when offline, and resets syncing on throw', async () => {
    let syncing = false;
    const refreshOnline = vi.fn(async () => undefined);
    const onlineResult = await syncFeedsAndRefresh({
      isSyncing: () => syncing,
      setSyncing: (value) => {
        syncing = value;
      },
      sync: async () => false,
      refresh: refreshOnline,
      isOnline: () => true,
    });
    expect(onlineResult).toBe(false);
    expect(refreshOnline).toHaveBeenCalledTimes(1);
    expect(syncing).toBe(false);

    const refreshOffline = vi.fn(async () => undefined);
    const offlineResult = await syncFeedsAndRefresh({
      isSyncing: () => syncing,
      setSyncing: (value) => {
        syncing = value;
      },
      sync: async () => false,
      refresh: refreshOffline,
      isOnline: () => false,
    });
    expect(offlineResult).toBe(false);
    expect(refreshOffline).not.toHaveBeenCalled();
    expect(syncing).toBe(false);

    await expect(
      syncFeedsAndRefresh({
        isSyncing: () => syncing,
        setSyncing: (value) => {
          syncing = value;
        },
        sync: async () => {
          throw new Error('sync failed');
        },
        refresh: refreshOffline,
        isOnline: () => true,
      }),
    ).rejects.toThrow('sync failed');
    expect(syncing).toBe(false);
  });
});

describe('subscribePrivateDataCleared', () => {
  it('registers and unregisters the cleared event listener on the target', () => {
    const target = new EventTarget();
    const onCleared = vi.fn();

    const cleanup = subscribePrivateDataCleared(onCleared, target);
    expect(cleanup).toBeTypeOf('function');

    target.dispatchEvent(new Event(OFFLINE_PRIVATE_DATA_CLEARED_EVENT));
    expect(onCleared).toHaveBeenCalledTimes(1);

    cleanup?.();
    target.dispatchEvent(new Event(OFFLINE_PRIVATE_DATA_CLEARED_EVENT));
    expect(onCleared).toHaveBeenCalledTimes(1);
  });

  it('returns undefined when no event target is available', () => {
    expect(subscribePrivateDataCleared(() => undefined, null)).toBeUndefined();
  });
});

describe('buildCandidateServerArticles', () => {
  it('excludes local_only items and appends previously removed server items without duplicates', () => {
    const current = [
      makeArticle('a'),
      makeArticle('local-1', { local_only: true }),
      makeArticle('b'),
    ];
    const serverArticles = [
      makeArticle('b', { saved: true }),
      makeArticle('c'),
      makeArticle('d'),
    ];
    const removed = new Set(['b', 'c']);

    const candidates = buildCandidateServerArticles(
      current,
      serverArticles,
      removed,
    );

    expect(candidates.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(candidates[1]).toBe(current[2]);
    expect(candidates[2]).toBe(serverArticles[1]);
  });
});

describe('computeReconciledRemovedDelta', () => {
  it('tracks newly removed and restored server articles without double counting', () => {
    const candidates = [makeArticle('a'), makeArticle('b'), makeArticle('c')];
    const removed = new Set<string>(['b']);
    const reconciled = [
      makeArticle('b'),
      makeArticle('c'),
      makeArticle('a', { local_only: true }),
    ];

    const delta = computeReconciledRemovedDelta(
      candidates,
      reconciled,
      removed,
    );

    // 'a' only exists as local_only so it is newly removed (-1);
    // 'b' was previously removed and is now kept as non-local (+1).
    expect(delta).toBe(0);
    expect([...removed]).toEqual(['a']);

    // Re-running with the same state produces 0 delta.
    expect(computeReconciledRemovedDelta(candidates, reconciled, removed)).toBe(
      0,
    );
    expect([...removed]).toEqual(['a']);

    // Removing 'c' as well decrements by 1.
    expect(
      computeReconciledRemovedDelta(candidates, [makeArticle('b')], removed),
    ).toBe(-1);
    expect([...removed]).toEqual(['a', 'c']);
  });
});

describe('areReconciledArticlesUnchanged', () => {
  it('returns true when all 8 compared fields match with boolean normalization', () => {
    const current: ReconcilableArticle[] = [
      {
        id: 'a',
        local_only: undefined,
        read: null,
        saved: true,
        hidden: false,
        thumbs_up: null,
        thumbs_down: undefined,
        boosted: false,
      },
    ];
    const reconciled: ReconcilableArticle[] = [
      {
        id: 'a',
        local_only: false,
        read: false,
        saved: true,
        hidden: null,
        thumbs_up: false,
        thumbs_down: false,
        boosted: null,
      },
    ];

    expect(areReconciledArticlesUnchanged(current, reconciled)).toBe(true);
  });

  it('returns false on length mismatch or when any of the 8 fields differs', () => {
    const base = makeArticle('a');
    expect(areReconciledArticlesUnchanged([base], [])).toBe(false);

    const changedVariants: ReconcilableArticle[] = [
      makeArticle('b'),
      makeArticle('a', { local_only: true }),
      makeArticle('a', { read: true }),
      makeArticle('a', { saved: true }),
      makeArticle('a', { hidden: true }),
      makeArticle('a', { thumbs_up: true }),
      makeArticle('a', { thumbs_down: true }),
      makeArticle('a', { boosted: true }),
    ];

    for (const variant of changedVariants) {
      expect(areReconciledArticlesUnchanged([base], [variant])).toBe(false);
    }
  });
});

describe('createOfflineStreamReconciler', () => {
  it('skips setArticles when unchanged, applies filterReconciled, and updates delta', async () => {
    const serverArticles = [makeArticle('a'), makeArticle('b')];
    let current = [...serverArticles];
    const setArticles = vi.fn((next: ReconcilableArticle[]) => {
      current = next;
    });
    const applyDelta = vi.fn();
    const removed = new Set<string>();

    const unchangedReconciler = createOfflineStreamReconciler({
      getCurrentArticles: () => current,
      setArticles,
      serverArticles,
      reconciledRemovedIds: removed,
      applySnapshotCountDelta: applyDelta,
      reconcile: async (candidates) => candidates.map((item) => ({ ...item })),
      isCancelled: () => false,
    });

    await unchangedReconciler();
    expect(setArticles).not.toHaveBeenCalled();
    expect(applyDelta).not.toHaveBeenCalled();

    const filteredReconciler = createOfflineStreamReconciler({
      getCurrentArticles: () => current,
      setArticles,
      serverArticles,
      reconciledRemovedIds: removed,
      applySnapshotCountDelta: applyDelta,
      reconcile: async () => [
        makeArticle('a', { saved: true }),
        makeArticle('b', { local_only: true }),
      ],
      isCancelled: () => false,
      filterReconciled: (items) =>
        items.filter((item) => !(item.local_only && item.id === 'b')),
    });

    await filteredReconciler();
    expect(applyDelta).toHaveBeenCalledWith(-1);
    expect([...removed]).toEqual(['b']);
    expect(setArticles).toHaveBeenCalledTimes(1);
    expect(current.map((item) => item.id)).toEqual(['a']);
  });

  it('ignores cancelled or superseded runs and retries when current articles change mid-flight', async () => {
    const serverArticles = [makeArticle('a')];
    let current = [...serverArticles];
    const setArticles = vi.fn((next: ReconcilableArticle[]) => {
      current = next;
    });
    let cancelled = false;
    let firstResolve!: (value: ReconcilableArticle[]) => void;
    let calls = 0;

    const reconciler = createOfflineStreamReconciler({
      getCurrentArticles: () => current,
      setArticles,
      serverArticles,
      reconciledRemovedIds: new Set<string>(),
      applySnapshotCountDelta: vi.fn(),
      reconcile: async (candidates) => {
        calls += 1;
        if (calls === 1) {
          return new Promise<ReconcilableArticle[]>((resolve) => {
            firstResolve = resolve;
          });
        }
        return candidates.map((item) => ({ ...item, read: true }));
      },
      isCancelled: () => cancelled,
    });

    // Superseded run: second call completes, first late resolution is ignored.
    const firstPromise = reconciler();
    await reconciler();
    expect(current[0]?.read).toBe(true);
    firstResolve([makeArticle('a', { read: false })]);
    await firstPromise;
    expect(current[0]?.read).toBe(true);

    // Cancelled run does not mutate state.
    cancelled = true;
    await reconciler();
    expect(setArticles).toHaveBeenCalledTimes(1);

    // Mid-flight change to current articles triggers a retry.
    cancelled = false;
    let retryCalls = 0;
    const retryReconciler = createOfflineStreamReconciler({
      getCurrentArticles: () => current,
      setArticles,
      serverArticles,
      reconciledRemovedIds: new Set<string>(),
      applySnapshotCountDelta: vi.fn(),
      reconcile: async (candidates) => {
        retryCalls += 1;
        if (retryCalls === 1) {
          current = [makeArticle('a'), makeArticle('z')];
        }
        return candidates.map((item) => ({ ...item, saved: true }));
      },
      isCancelled: () => false,
    });

    await retryReconciler();
    expect(retryCalls).toBe(2);
    expect(current.map((item) => item.id)).toEqual(['a', 'z']);
    expect(current.every((item) => item.saved)).toBe(true);
  });
});
