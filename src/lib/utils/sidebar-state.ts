import { normalizeCategory } from '#lib/category.ts';
import {
  buildSearchQuery,
  MAX_SEARCH_LENGTH,
  parseSearchQuery,
  removeCategoryFromSearchQuery,
  renameCategoryInSearchQuery,
  resolveEffectiveSearchSort,
  splitSearchStateFilters,
  stripSearchStateFilters,
} from '#lib/search-query.ts';

export type ArticleStreamSort = 'ranked' | 'newest' | 'oldest';

export type SearchParamsLike = {
  get(name: string): string | null;
};

export type UrlLike = {
  pathname: string;
  search: string;
  href: string;
  searchParams: SearchParamsLike;
};

export type SidebarFeedItem = {
  id: string;
  title: string | null;
  icon_url: string | null;
  category: string | null;
  unread_count: number;
};

export type SidebarFeedGroup<T extends SidebarFeedItem = SidebarFeedItem> = {
  category: string;
  feeds: T[];
  unreadCount: number;
};

const BROWSE_SOURCES_OPEN_KEY = 'feed-me-maybe:sidebar-browse-open';
const OPEN_CATEGORIES_KEY = 'feed-me-maybe:sidebar-open-categories';
const SIDEBAR_UNREAD_ONLY_KEY = 'feed-me-maybe:sidebar-unread-only';

export const SIDEBAR_STATE_CHANGE_EVENT = 'feed-me-maybe:sidebar-state-change';
export const FEED_STATE_SYNC_EVENT = 'feed-me-maybe:feed-state-sync';

export type FeedStateMutation =
  | {
      type: 'rename_category';
      category: string;
      nextCategory: string;
      feedIds?: readonly string[];
    }
  | {
      type: 'clear_category';
      category: string;
      feedIds?: readonly string[];
    }
  | {
      type: 'set_category';
      feedIds: readonly string[];
      category: string;
    }
  | {
      type: 'set_enabled';
      feedIds: readonly string[];
      enabled: boolean;
    }
  | {
      type: 'update_feed';
      feedId: string;
      title?: string | null;
      category?: string | null;
      enabled?: boolean;
    }
  | {
      type: 'delete_feeds';
      feedIds: readonly string[];
    };

export type FeedStateSyncEventDetail =
  | {
      phase: 'apply';
      id: number;
      mutation: FeedStateMutation;
    }
  | {
      phase: 'complete';
      id: number;
      refreshSucceeded: boolean;
    };

let nextFeedStateMutationId = 0;

let sessionBrowseSourcesOpen: boolean | undefined;
let sessionOpenCategories: string[] | undefined;
let sessionSidebarUnreadOnly: boolean | undefined;

if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener('feed-me-maybe:private-data-cleared', () => {
    sessionOpenCategories = undefined;
  });
}

function emitSidebarStateChange(): void {
  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function'
  ) {
    window.dispatchEvent(new CustomEvent(SIDEBAR_STATE_CHANGE_EVENT));
  }
}

function normalizeCategoryList(categories: Iterable<string>): string[] {
  const unique = new Set<string>();
  for (const entry of categories) {
    if (typeof entry !== 'string') continue;
    const trimmed = normalizeCategory(entry);
    if (trimmed) unique.add(trimmed);
  }
  return Array.from(unique).sort((a, b) => a.localeCompare(b));
}

export function getBrowseSourcesOpen(): boolean {
  if (sessionBrowseSourcesOpen !== undefined) return sessionBrowseSourcesOpen;
  try {
    return localStorage.getItem(BROWSE_SOURCES_OPEN_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setBrowseSourcesOpen(open: boolean): void {
  try {
    localStorage.setItem(BROWSE_SOURCES_OPEN_KEY, String(open));
    sessionBrowseSourcesOpen = undefined;
  } catch {
    sessionBrowseSourcesOpen = open;
  }
  emitSidebarStateChange();
}

export function getOpenSidebarCategories(): string[] {
  if (sessionOpenCategories !== undefined) return [...sessionOpenCategories];
  try {
    const raw = localStorage.getItem(OPEN_CATEGORIES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizeCategoryList(parsed);
  } catch {
    return [];
  }
}

export function setOpenSidebarCategories(
  categories: Iterable<string>,
): string[] {
  const normalized = normalizeCategoryList(categories);
  try {
    localStorage.setItem(OPEN_CATEGORIES_KEY, JSON.stringify(normalized));
    sessionOpenCategories = undefined;
  } catch {
    sessionOpenCategories = normalized;
  }
  emitSidebarStateChange();
  return normalized;
}

export function toggleSidebarCategoryOpen(
  category: string,
  open: boolean,
): string[] {
  const trimmed = normalizeCategory(category);
  if (!trimmed) return getOpenSidebarCategories();
  const next = new Set(getOpenSidebarCategories());
  if (open) {
    next.add(trimmed);
  } else {
    next.delete(trimmed);
  }
  return setOpenSidebarCategories(next);
}

export function renameSidebarCategory(
  previousCategory: string,
  nextCategory: string,
): string[] {
  const prevTrimmed = normalizeCategory(previousCategory);
  const nextTrimmed = normalizeCategory(nextCategory);
  const current = getOpenSidebarCategories();
  if (!prevTrimmed || !current.includes(prevTrimmed)) return current;
  const updated = current.filter((item) => item !== prevTrimmed);
  if (nextTrimmed) updated.push(nextTrimmed);
  return setOpenSidebarCategories(updated);
}

export function removeSidebarCategory(category: string): string[] {
  return toggleSidebarCategoryOpen(category, false);
}

export function getSidebarUnreadOnly(): boolean {
  if (sessionSidebarUnreadOnly !== undefined) return sessionSidebarUnreadOnly;
  try {
    return localStorage.getItem(SIDEBAR_UNREAD_ONLY_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setSidebarUnreadOnly(unreadOnly: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_UNREAD_ONLY_KEY, String(unreadOnly));
    sessionSidebarUnreadOnly = undefined;
  } catch {
    sessionSidebarUnreadOnly = unreadOnly;
  }
  emitSidebarStateChange();
}

export function resetSidebarSessionStateForTests(): void {
  sessionBrowseSourcesOpen = undefined;
  sessionOpenCategories = undefined;
  sessionSidebarUnreadOnly = undefined;
}

export function filterSidebarFeedGroups<T extends SidebarFeedItem>(
  feeds: readonly T[],
  unreadOnly: boolean,
): {
  groups: SidebarFeedGroup<T>[];
  visibleFeedCount: number;
} {
  const grouped: Record<string, T[]> = Object.create(null);
  let visibleFeedCount = 0;

  for (const feed of feeds) {
    const unread = Math.max(0, Number(feed.unread_count || 0));
    if (unreadOnly && unread <= 0) {
      continue;
    }
    const category = normalizeCategory(feed.category);
    const list = grouped[category] || (grouped[category] = []);
    list.push(feed);
    visibleFeedCount += 1;
  }

  const groups = Object.entries(grouped)
    .filter(([, list]) => list.length > 0)
    .sort(([left], [right]) => {
      if (!left && right) return 1;
      if (left && !right) return -1;
      return left.localeCompare(right);
    })
    .map(([category, list]) => ({
      category,
      feeds: list,
      unreadCount: list.reduce(
        (sum, feed) => sum + Math.max(0, Number(feed.unread_count || 0)),
        0,
      ),
    }));

  return { groups, visibleFeedCount };
}

export function resolveAutoExpandedSidebarTargets(
  pathname: string,
  searchParams: SearchParamsLike,
  feeds: ReadonlyArray<{ id: string; category?: string | null }>,
): {
  expandBrowse: boolean;
  expandCategory: string | null;
} {
  const categoryParam = normalizeCategory(searchParams.get('category'));
  if (categoryParam) {
    return {
      expandBrowse: true,
      expandCategory: categoryParam,
    };
  }

  if (pathname.startsWith('/feeds/')) {
    const rawSegment = pathname.slice('/feeds/'.length).split('/')[0] || '';
    let feedId = rawSegment;
    try {
      feedId = decodeURIComponent(rawSegment);
    } catch {
      feedId = rawSegment;
    }
    if (feedId) {
      const matched = feeds.find((feed) => feed.id === feedId);
      const feedCategory = normalizeCategory(matched?.category);
      return {
        expandBrowse: true,
        expandCategory: feedCategory || null,
      };
    }
  }

  if (pathname === '/digest') {
    const feedId = (searchParams.get('feedId') ?? '').trim();
    if (feedId) {
      const matched = feeds.find((feed) => feed.id === feedId);
      const feedCategory = normalizeCategory(matched?.category);
      return {
        expandBrowse: true,
        expandCategory: feedCategory || null,
      };
    }
  }

  return {
    expandBrowse: false,
    expandCategory: null,
  };
}

export function getActiveArticleSort(
  url: Pick<UrlLike, 'pathname' | 'searchParams'>,
): ArticleStreamSort {
  const rawSort = url.searchParams.get('sort');
  if (rawSort === 'newest' || rawSort === 'oldest') {
    return rawSort;
  }
  return 'ranked';
}

export function withPreservedArticleSort(
  baseHref: string,
  currentUrl: Pick<UrlLike, 'pathname' | 'searchParams'>,
): string {
  const sort = getActiveArticleSort(currentUrl);
  if (sort === 'ranked') return baseHref;

  const isStreamTarget =
    baseHref === '/' ||
    baseHref.startsWith('/?') ||
    baseHref === '/inbox' ||
    baseHref.startsWith('/inbox?') ||
    baseHref.startsWith('/feeds/');
  if (!isStreamTarget) return baseHref;

  const parsed = new URL(baseHref, 'http://feed-me-maybe.local');
  parsed.searchParams.set('sort', sort);
  return `${parsed.pathname}${parsed.search}`;
}

export function buildCategoryStreamHref(
  category: string,
  unreadOnly: boolean,
  sort: ArticleStreamSort = 'ranked',
): string {
  const params = new URLSearchParams();
  const trimmed = normalizeCategory(category);
  if (trimmed) {
    params.set('category', trimmed);
  }
  if (sort === 'newest' || sort === 'oldest') {
    params.set('sort', sort);
  }
  const pathname = unreadOnly ? '/inbox' : '/';
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

export function getUnreadToggleHref(url: UrlLike): string | null {
  if (url.pathname === '/' || url.pathname === '/inbox') {
    const category = normalizeCategory(url.searchParams.get('category'));
    const sort = getActiveArticleSort(url);
    return buildCategoryStreamHref(category, url.pathname !== '/inbox', sort);
  }

  if (url.pathname.startsWith('/feeds/')) {
    if (url.searchParams.get('showHidden')) return null;
    const next = new URL(url.href);
    if (next.searchParams.get('unread') === '1') {
      next.searchParams.delete('unread');
    } else {
      next.searchParams.set('unread', '1');
    }
    next.searchParams.delete('page');
    return `${next.pathname}${next.search}`;
  }

  if (url.pathname === '/search') {
    const rawQuery = (url.searchParams.get('q') ?? '').trim();
    if (!rawQuery || !stripSearchStateFilters(rawQuery)) return null;

    const split = splitSearchStateFilters(rawQuery);
    if (
      !split.valid ||
      (split.activeFilter !== 'unread' && split.activeFilter !== 'all')
    ) {
      return null;
    }

    const nextFilter = split.activeFilter === 'unread' ? 'all' : 'unread';
    const nextQuery = buildSearchQuery(rawQuery, nextFilter);
    if (!nextQuery) return null;

    const params = new URLSearchParams();
    params.set('q', nextQuery);
    params.set(
      'sort',
      resolveEffectiveSearchSort(nextQuery, url.searchParams.get('sort')),
    );
    return `/search?${params.toString()}`;
  }

  return null;
}

export function buildCategorySearchUnreadHref(category: string): string {
  const trimmed = normalizeCategory(category);
  if (!trimmed) {
    return '/search?q=is%3Aunread';
  }
  const escaped = trimmed.replace(/"/g, '""');
  const params = new URLSearchParams({
    q: `category:"${escaped}" is:unread`,
  });
  return `/search?${params.toString()}`;
}

export function emitFeedStateMutation(mutation: FeedStateMutation): number {
  const id = ++nextFeedStateMutationId;
  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function'
  ) {
    const detail: FeedStateSyncEventDetail = {
      phase: 'apply',
      id,
      mutation,
    };
    window.dispatchEvent(new CustomEvent(FEED_STATE_SYNC_EVENT, { detail }));
  }
  return id;
}

export function completeFeedStateMutation(
  id: number,
  options: { refreshSucceeded: boolean },
): void {
  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function'
  ) {
    const detail: FeedStateSyncEventDetail = {
      phase: 'complete',
      id,
      refreshSucceeded: options.refreshSucceeded,
    };
    window.dispatchEvent(new CustomEvent(FEED_STATE_SYNC_EVENT, { detail }));
  }
}

export function applyFeedStateMutationToFeeds<
  T extends {
    id: string;
    title?: string | null;
    category?: string | null;
    enabled?: boolean | number;
  },
>(
  feeds: readonly T[],
  mutation: FeedStateMutation,
  options: { activeOnly?: boolean } = {},
): T[] {
  if (mutation.type === 'delete_feeds') {
    const idSet = new Set(mutation.feedIds);
    return feeds.filter((feed) => !idSet.has(feed.id));
  }

  if (mutation.type === 'rename_category') {
    const fromTrimmed = normalizeCategory(mutation.category);
    const toTrimmed = normalizeCategory(mutation.nextCategory);
    if (mutation.feedIds !== undefined && mutation.feedIds.length === 0) {
      return [...feeds];
    }
    const idSet = mutation.feedIds?.length ? new Set(mutation.feedIds) : null;
    return feeds.map((feed) => {
      const matches =
        (idSet !== null && idSet.has(feed.id)) ||
        normalizeCategory(feed.category) === fromTrimmed;
      return matches ? { ...feed, category: toTrimmed } : feed;
    });
  }

  if (mutation.type === 'clear_category') {
    const fromTrimmed = normalizeCategory(mutation.category);
    if (mutation.feedIds !== undefined && mutation.feedIds.length === 0) {
      return [...feeds];
    }
    const idSet = mutation.feedIds?.length ? new Set(mutation.feedIds) : null;
    return feeds.map((feed) => {
      const matches =
        (idSet !== null && idSet.has(feed.id)) ||
        normalizeCategory(feed.category) === fromTrimmed;
      return matches ? { ...feed, category: '' } : feed;
    });
  }

  if (mutation.type === 'set_category') {
    const idSet = new Set(mutation.feedIds);
    const toTrimmed = normalizeCategory(mutation.category);
    return feeds.map((feed) =>
      idSet.has(feed.id) ? { ...feed, category: toTrimmed } : feed,
    );
  }

  if (mutation.type === 'set_enabled') {
    const idSet = new Set(mutation.feedIds);
    if (options.activeOnly && !mutation.enabled) {
      return feeds.filter((feed) => !idSet.has(feed.id));
    }
    return feeds.map((feed) =>
      idSet.has(feed.id) ? { ...feed, enabled: mutation.enabled } : feed,
    );
  }

  // update_feed
  if (options.activeOnly && mutation.enabled === false) {
    return feeds.filter((feed) => feed.id !== mutation.feedId);
  }
  return feeds.map((feed) => {
    if (feed.id !== mutation.feedId) return feed;
    return {
      ...feed,
      ...(mutation.title !== undefined ? { title: mutation.title } : {}),
      ...(mutation.category !== undefined
        ? { category: normalizeCategory(mutation.category) }
        : {}),
      ...(mutation.enabled !== undefined ? { enabled: mutation.enabled } : {}),
    };
  });
}

export function applyFeedStateMutationToCategories(
  categories: readonly string[] | undefined,
  mutation: FeedStateMutation,
): string[] | undefined {
  if (categories === undefined) return undefined;
  const set = new Set(
    categories
      .map((entry) => normalizeCategory(entry))
      .filter((entry) => entry.length > 0),
  );
  if (mutation.type === 'rename_category') {
    set.delete(normalizeCategory(mutation.category));
    const nextTrimmed = normalizeCategory(mutation.nextCategory);
    if (nextTrimmed) set.add(nextTrimmed);
  } else if (mutation.type === 'clear_category') {
    set.delete(normalizeCategory(mutation.category));
  } else if (mutation.type === 'set_category') {
    const nextTrimmed = normalizeCategory(mutation.category);
    if (nextTrimmed) set.add(nextTrimmed);
  } else if (mutation.type === 'update_feed' && mutation.category) {
    const nextTrimmed = normalizeCategory(mutation.category);
    if (nextTrimmed) set.add(nextTrimmed);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

export type ClearCategorySavedSearchPreview<T extends { query: string }> = {
  updated: Array<{ search: T; nextQuery: string }>;
  deleted: T[];
};

export function previewClearCategorySavedSearches<T extends { query: string }>(
  searches: readonly T[],
  sourceCategory: string,
  options: { caseInsensitive?: boolean } = {},
): ClearCategorySavedSearchPreview<T> {
  const updated: Array<{ search: T; nextQuery: string }> = [];
  const deleted: T[] = [];

  for (const search of searches) {
    const nextQuery = removeCategoryFromSearchQuery(
      search.query,
      sourceCategory,
      options,
    );
    if (nextQuery === search.query) {
      continue;
    }
    if (!nextQuery.trim()) {
      deleted.push(search);
      continue;
    }
    if (nextQuery.length > MAX_SEARCH_LENGTH) {
      continue;
    }
    try {
      parseSearchQuery(nextQuery);
      updated.push({ search, nextQuery });
    } catch {
      deleted.push(search);
    }
  }

  return { updated, deleted };
}

export function applyFeedStateMutationToSearches<T extends { query: string }>(
  searches: readonly T[],
  mutation: FeedStateMutation,
): T[] {
  if (mutation.type === 'rename_category') {
    return searches.map((search) => {
      const rewritten = renameCategoryInSearchQuery(
        search.query,
        mutation.category,
        mutation.nextCategory,
      );
      return rewritten === search.query
        ? search
        : { ...search, query: rewritten };
    });
  }

  if (mutation.type === 'clear_category') {
    const result: T[] = [];
    for (const search of searches) {
      const rewritten = removeCategoryFromSearchQuery(
        search.query,
        mutation.category,
      );
      if (rewritten === search.query) {
        result.push(search);
        continue;
      }
      if (!rewritten.trim()) {
        continue;
      }
      if (rewritten.length > MAX_SEARCH_LENGTH) {
        result.push(search);
        continue;
      }
      try {
        parseSearchQuery(rewritten);
        result.push({
          ...search,
          query: rewritten,
        });
      } catch {
        // Pure or invalid remaining query after stripping category filter is deleted.
      }
    }
    return result;
  }

  return [...searches];
}

export const SHELL_FEED_STATE_CONTEXT_KEY = 'feed-me-maybe:shell-feed-state';

export type ShellFeedStateContext = {
  getFeeds: () => ReadonlyArray<{
    id: string;
    url?: string;
    title?: string | null;
    icon_url?: string | null;
    category?: string | null;
    unread_count?: number;
    enabled?: boolean | number;
    error_count?: number;
    last_fetch_status?: string | null;
    last_fetch_at?: number | null;
    last_error?: string | null;
    health_status?: string;
    health_stale?: boolean;
    saved_count?: number;
    visible_count?: number;
  }>;
  getFeedCategories: () => ReadonlyArray<string> | undefined;
  getSavedSearches: () => ReadonlyArray<{
    id: string;
    name: string;
    query: string;
    sort: 'relevance' | 'recent';
    pinned: boolean;
    unreadCount?: number;
    totalCount?: number;
    updatedAt?: number;
  }>;
  getUserId: () => string;
  getTotalFeeds: () => number;
  getPausedFeeds: () => number;
};
