import {
  parseArticleSort,
  type ArticleSort,
} from '#lib/constants/article-sort.ts';
import { OFFLINE_PRIVATE_DATA_CLEARED_EVENT } from '#lib/offline/index.ts';

export type ReconcilableArticle = {
  id: string;
  local_only?: boolean;
  read?: boolean | null;
  saved?: boolean | null;
  hidden?: boolean | null;
  thumbs_up?: boolean | null;
  thumbs_down?: boolean | null;
  boosted?: boolean | null;
  reading_progress_ratio?: number | null;
  reading_checkpoint_heading_id?: string | null;
  reading_checkpoint_heading_text?: string | null;
  reading_checkpoint_updated_at?: string | null;
};

/**
 * Resolves the configured default article sort from layout settings, falling
 * back to `'ranked'` for unrecognized or missing values.
 */
export function resolveDefaultArticleSort(value: unknown): ArticleSort {
  return value === 'newest' || value === 'oldest' ? value : 'ranked';
}

/**
 * Checks whether an incoming offline fallback payload's category and sort match
 * the active browser URL search parameters.
 */
export function matchesCategorySortFallbackUrl(options: {
  searchParams: Pick<URLSearchParams, 'get'>;
  incomingCategory: string;
  incomingSort: ArticleSort;
  defaultSort: ArticleSort;
}): boolean {
  const urlCategory = options.searchParams.get('category')?.trim() || '';
  const urlSort = parseArticleSort(
    options.searchParams.get('sort'),
    options.defaultSort,
  );
  return (
    options.incomingCategory === urlCategory && options.incomingSort === urlSort
  );
}

export type CategorySortSnapshotDecision = {
  category: string;
  sort: ArticleSort;
  viewKey: string;
  viewChanged: boolean;
  skip: boolean;
};

/**
 * Evaluates an incoming category/sort stream snapshot against the active URL
 * fallback guard and prior view/article references. Returns `null` when an
 * offline fallback payload does not match the active URL.
 */
export function evaluateCategorySortSnapshot<T>(options: {
  category?: string | null;
  sort?: ArticleSort | null;
  defaultSort: ArticleSort;
  isFallback: boolean;
  recoveredCount: number;
  getSearchParams: () => Pick<URLSearchParams, 'get'>;
  lastViewKey: string;
  loadedArticles: T[];
  lastLoadedArticles: T[] | null;
  hasLiveSnapshot: boolean;
}): CategorySortSnapshotDecision | null {
  const category = options.category || '';
  const sort: ArticleSort = options.sort || options.defaultSort;
  const viewKey = `${category}:${sort}`;
  if (
    options.isFallback &&
    (options.hasLiveSnapshot || options.recoveredCount > 0) &&
    !matchesCategorySortFallbackUrl({
      searchParams: options.getSearchParams(),
      incomingCategory: category,
      incomingSort: sort,
      defaultSort: options.defaultSort,
    })
  ) {
    return null;
  }
  const viewChanged =
    options.lastViewKey !== '' && viewKey !== options.lastViewKey;
  return {
    category,
    sort,
    viewKey,
    viewChanged,
    skip: options.loadedArticles === options.lastLoadedArticles && !viewChanged,
  };
}

/**
 * Coordinates pull-to-refresh feed syncing with re-entry protection and
 * post-sync data refresh when online or when sync succeeded.
 */
export async function syncFeedsAndRefresh(options: {
  isSyncing: () => boolean;
  setSyncing: (value: boolean) => void;
  sync: () => Promise<boolean>;
  refresh: () => Promise<void>;
  isOnline?: () => boolean;
}): Promise<boolean> {
  if (options.isSyncing()) return false;
  options.setSyncing(true);
  try {
    const synced = await options.sync();
    const online = options.isOnline
      ? options.isOnline()
      : typeof navigator === 'undefined' || navigator.onLine !== false;
    if (synced || online) {
      await options.refresh();
    }
    return synced;
  } finally {
    options.setSyncing(false);
  }
}

/**
 * Registers a listener for `OFFLINE_PRIVATE_DATA_CLEARED_EVENT` and returns a
 * cleanup function suitable for Svelte `$effect` teardowns.
 */
export function subscribePrivateDataCleared(
  onCleared: () => void,
  target?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null,
): (() => void) | undefined {
  const resolvedTarget =
    target === undefined
      ? typeof window === 'undefined'
        ? null
        : window
      : target;
  if (!resolvedTarget) return undefined;
  resolvedTarget.addEventListener(
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
    onCleared,
  );
  return () => {
    resolvedTarget.removeEventListener(
      OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
      onCleared,
    );
  };
}

/**
 * Builds the candidate server articles list for offline reconciliation by
 * combining currently visible non-local articles with previously removed
 * server-snapshot articles that may have been restored offline.
 */
export function buildCandidateServerArticles<T extends ReconcilableArticle>(
  current: readonly T[],
  serverArticles: readonly T[],
  reconciledRemovedIds: ReadonlySet<string>,
): T[] {
  const currentNonLocal = current.filter((item) => !item.local_only);
  const currentNonLocalIds = new Set(currentNonLocal.map((item) => item.id));
  const candidateServerArticles = [...currentNonLocal];
  for (const serverItem of serverArticles) {
    if (
      reconciledRemovedIds.has(serverItem.id) &&
      !currentNonLocalIds.has(serverItem.id)
    ) {
      candidateServerArticles.push(serverItem);
    }
  }
  return candidateServerArticles;
}

/**
 * Updates `reconciledRemovedIds` based on which candidate server articles
 * survived offline reconciliation and returns the net snapshot count delta.
 */
export function computeReconciledRemovedDelta<T extends ReconcilableArticle>(
  candidateServerArticles: readonly T[],
  reconciled: readonly T[],
  reconciledRemovedIds: Set<string>,
): number {
  const keptNonLocalIds = new Set(
    reconciled.filter((item) => !item.local_only).map((item) => item.id),
  );
  let deltaAdjustment = 0;
  for (const candidate of candidateServerArticles) {
    if (!keptNonLocalIds.has(candidate.id)) {
      if (!reconciledRemovedIds.has(candidate.id)) {
        reconciledRemovedIds.add(candidate.id);
        deltaAdjustment -= 1;
      }
    } else if (reconciledRemovedIds.has(candidate.id)) {
      reconciledRemovedIds.delete(candidate.id);
      deltaAdjustment += 1;
    }
  }
  return deltaAdjustment;
}

/**
 * Checks whether the reconciled article list matches the current list across
 * order, length, ID, and all 7 boolean offline triage/local flags.
 */
export function areReconciledArticlesUnchanged<T extends ReconcilableArticle>(
  current: readonly T[],
  reconciled: readonly T[],
): boolean {
  return (
    reconciled.length === current.length &&
    reconciled.every(
      (item, index) =>
        current[index]?.id === item.id &&
        Boolean(current[index]?.local_only) === Boolean(item.local_only) &&
        Boolean(current[index]?.read) === Boolean(item.read) &&
        Boolean(current[index]?.saved) === Boolean(item.saved) &&
        Boolean(current[index]?.hidden) === Boolean(item.hidden) &&
        Boolean(current[index]?.thumbs_up) === Boolean(item.thumbs_up) &&
        Boolean(current[index]?.thumbs_down) === Boolean(item.thumbs_down) &&
        Boolean(current[index]?.boosted) === Boolean(item.boosted) &&
        (current[index]?.reading_progress_ratio ?? null) ===
          (item.reading_progress_ratio ?? null) &&
        (current[index]?.reading_checkpoint_heading_id ?? null) ===
          (item.reading_checkpoint_heading_id ?? null) &&
        (current[index]?.reading_checkpoint_heading_text ?? null) ===
          (item.reading_checkpoint_heading_text ?? null) &&
        (current[index]?.reading_checkpoint_updated_at ?? null) ===
          (item.reading_checkpoint_updated_at ?? null),
    )
  );
}

export type OfflineStreamReconcilerOptions<T extends ReconcilableArticle> = {
  getCurrentArticles: () => T[];
  setArticles: (articles: T[]) => void;
  serverArticles: readonly T[];
  reconciledRemovedIds: Set<string>;
  applySnapshotCountDelta: (delta: number) => void;
  reconcile: (candidateServerArticles: T[]) => Promise<T[]>;
  isCancelled: () => boolean;
  filterReconciled?: (reconciled: T[]) => T[];
};

/**
 * Creates a concurrency-safe reconciler that merges IndexedDB offline state
 * into a live stream snapshot, tracks removed-item count deltas, retries when
 * the rendered article array changes mid-flight, and skips redundant renders.
 */
export function createOfflineStreamReconciler<T extends ReconcilableArticle>(
  options: OfflineStreamReconcilerOptions<T>,
): () => Promise<void> {
  let reconcileRunId = 0;

  async function reconcileView(): Promise<void> {
    const runId = ++reconcileRunId;
    const current = options.getCurrentArticles();
    const candidateServerArticles = buildCandidateServerArticles(
      current,
      options.serverArticles,
      options.reconciledRemovedIds,
    );

    const rawReconciled = await options.reconcile(candidateServerArticles);
    if (options.isCancelled() || runId !== reconcileRunId) return;
    if (options.getCurrentArticles() !== current) {
      return reconcileView();
    }

    const reconciled = options.filterReconciled
      ? options.filterReconciled(rawReconciled)
      : rawReconciled;

    const deltaAdjustment = computeReconciledRemovedDelta(
      candidateServerArticles,
      reconciled,
      options.reconciledRemovedIds,
    );
    if (deltaAdjustment !== 0) {
      options.applySnapshotCountDelta(deltaAdjustment);
    }

    if (!areReconciledArticlesUnchanged(current, reconciled)) {
      options.setArticles(reconciled);
    }
  }

  return reconcileView;
}
