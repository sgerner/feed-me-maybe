import {
  clearSessionExpired,
  markSessionExpired,
} from '#lib/client/session-auth.ts';
import {
  resolveEffectiveSearchSort,
  type SearchSort,
} from '#lib/search-query.ts';

export type { SearchSort };

export type SavedSearchItem = {
  id: string;
  name: string;
  query: string;
  sort: SearchSort;
  pinned: boolean;
  unreadCount: number;
  totalCount: number;
  updatedAt?: number;
};

export function normalizeSavedSearchItem(
  raw: Partial<SavedSearchItem>,
): SavedSearchItem {
  const query = String(raw.query || '');
  const requestedSort: SearchSort =
    raw.sort === 'recent' ? 'recent' : 'relevance';
  return {
    id: String(raw.id || ''),
    name: String(raw.name || ''),
    query,
    sort: query.trim()
      ? resolveEffectiveSearchSort(query, requestedSort)
      : requestedSort,
    pinned: Boolean(raw.pinned),
    unreadCount: Number(raw.unreadCount ?? 0),
    totalCount: Number(raw.totalCount ?? 0),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined,
  };
}

export function sortSavedSearches(items: SavedSearchItem[]): SavedSearchItem[] {
  return [...items].sort(
    (left, right) =>
      Number(right.pinned) - Number(left.pinned) ||
      left.name.toLowerCase().localeCompare(right.name.toLowerCase()) ||
      (right.updatedAt ?? 0) - (left.updatedAt ?? 0),
  );
}

export type SavedSearchesLoader = {
  load: () => Promise<SavedSearchItem[] | null>;
  cancel: () => void;
};

export function createSavedSearchesLoader(options: {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onLoaded?: (searches: SavedSearchItem[]) => void;
}): SavedSearchesLoader {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 12_000;
  let sequence = 0;
  let activeController: AbortController | null = null;

  function cancel(): void {
    sequence += 1;
    activeController?.abort();
    activeController = null;
  }

  async function load(): Promise<SavedSearchItem[] | null> {
    const requestSequence = ++sequence;
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    try {
      const signal =
        timeoutMs > 0
          ? AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)])
          : controller.signal;
      const response = await fetchFn('/api/searches', {
        headers: { Accept: 'application/json' },
        signal,
      });
      if (controller.signal.aborted || requestSequence !== sequence) {
        return null;
      }
      if (!response.ok) {
        if (response.status === 401) {
          markSessionExpired();
        }
        return null;
      }
      clearSessionExpired();
      const payload = (await response.json()) as {
        searches?: Partial<SavedSearchItem>[];
      };
      if (controller.signal.aborted || requestSequence !== sequence) {
        return null;
      }
      const next = sortSavedSearches(
        (payload.searches || []).map(normalizeSavedSearchItem),
      );
      options.onLoaded?.(next);
      return next;
    } catch {
      // Saved searches are an enhancement; aborted or failed reloads leave search usable.
      return null;
    } finally {
      if (requestSequence === sequence) {
        activeController = null;
      }
    }
  }

  return { load, cancel };
}
