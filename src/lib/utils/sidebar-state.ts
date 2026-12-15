import { normalizeCategory } from '#lib/category.ts';
import {
  isArticleSort,
  isFeedFilter,
  parseArticleSort,
  parseFeedFilter,
  resolveFeedUnreadOnly,
  type ArticleSort,
  type FeedFilter,
} from '#lib/constants/article-sort.ts';
import {
  buildSearchQuery,
  MAX_SEARCH_LENGTH,
  parseSearchQuery,
  quoteSearchTokenIfNeeded,
  removeCategoryFromSearchQuery,
  renameCategoryInSearchQuery,
  resolveEffectiveSearchSort,
  splitSearchStateFilters,
  stripSearchStateFilters,
} from '#lib/search-query.ts';

export type ArticleStreamSort = ArticleSort;
export type FeedStreamFilter = FeedFilter;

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
const SESSION_ARTICLE_SORT_KEY = 'feed-me-maybe:session-article-sort';
const SESSION_READER_FOCUS_MODE_KEY = 'feed-me-maybe:reader-focus-mode';

export const READER_FOCUS_CONTEXT_KEY = 'feed-me-maybe:reader-focus';

export type ReaderFocusContext = {
  readonly active: boolean;
  setFocusMode: (enabled: boolean) => void;
  toggleFocusMode: () => boolean;
};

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
let sessionArticleSort: ArticleStreamSort | undefined;
let sessionReaderFocusMode: boolean | undefined;

if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener('feed-me-maybe:private-data-cleared', () => {
    sessionOpenCategories = undefined;
    sessionArticleSort = undefined;
    sessionReaderFocusMode = undefined;
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(SESSION_READER_FOCUS_MODE_KEY);
      }
    } catch {
      // Ignore restricted sessionStorage errors.
    }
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

export function getSessionArticleSort(): ArticleStreamSort | null {
  if (sessionArticleSort !== undefined) return sessionArticleSort;
  try {
    if (typeof sessionStorage !== 'undefined') {
      const stored = sessionStorage.getItem(SESSION_ARTICLE_SORT_KEY);
      if (isArticleSort(stored)) {
        sessionArticleSort = stored;
        return stored;
      }
    }
  } catch {
    // Ignore restricted sessionStorage errors.
  }
  return null;
}

export function setSessionArticleSort(sort: ArticleStreamSort | null): void {
  if (sort === null) {
    sessionArticleSort = undefined;
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(SESSION_ARTICLE_SORT_KEY);
      }
    } catch {
      // Ignore restricted sessionStorage errors.
    }
    return;
  }
  if (!isArticleSort(sort)) return;
  sessionArticleSort = sort;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(SESSION_ARTICLE_SORT_KEY, sort);
    }
  } catch {
    // Keep in-memory sessionArticleSort fallback.
  }
}

function isFeedStreamPathname(pathname: string): boolean {
  if (!pathname.startsWith('/feeds/')) return false;
  const segment = pathname.slice('/feeds/'.length).split('/')[0] || '';
  return segment.length > 0;
}

export function isArticleStreamPathname(pathname: string): boolean {
  return (
    pathname === '/' || pathname === '/inbox' || isFeedStreamPathname(pathname)
  );
}

export function getReaderFocusMode(): boolean {
  if (sessionReaderFocusMode !== undefined) return sessionReaderFocusMode;
  try {
    if (typeof sessionStorage !== 'undefined') {
      const stored =
        sessionStorage.getItem(SESSION_READER_FOCUS_MODE_KEY) === 'true';
      sessionReaderFocusMode = stored;
      return stored;
    }
  } catch {
    // Ignore restricted sessionStorage errors.
  }
  return false;
}

export function setReaderFocusMode(enabled: boolean): void {
  const normalized = Boolean(enabled);
  sessionReaderFocusMode = normalized;
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (normalized) {
        sessionStorage.setItem(SESSION_READER_FOCUS_MODE_KEY, 'true');
      } else {
        sessionStorage.removeItem(SESSION_READER_FOCUS_MODE_KEY);
      }
    }
  } catch {
    // Keep in-memory sessionReaderFocusMode fallback.
  }
}

export function resetSidebarSessionStateForTests(): void {
  sessionBrowseSourcesOpen = undefined;
  sessionOpenCategories = undefined;
  sessionSidebarUnreadOnly = undefined;
  sessionArticleSort = undefined;
  sessionReaderFocusMode = undefined;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(SESSION_ARTICLE_SORT_KEY);
      sessionStorage.removeItem(SESSION_READER_FOCUS_MODE_KEY);
    }
  } catch {
    // Ignore restricted sessionStorage errors.
  }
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
  options: {
    defaultSort?: ArticleStreamSort;
    persistSession?: boolean;
  } = {},
): ArticleStreamSort {
  const defaultSort = isArticleSort(options.defaultSort)
    ? options.defaultSort
    : 'ranked';
  if (isArticleStreamPathname(url.pathname)) {
    const resolved = parseArticleSort(
      url.searchParams.get('sort'),
      defaultSort,
    );
    if (options.persistSession !== false) {
      setSessionArticleSort(resolved);
    }
    return resolved;
  }
  return getSessionArticleSort() ?? defaultSort;
}

export function withPreservedArticleSort(
  baseHref: string,
  currentUrl: Pick<UrlLike, 'pathname' | 'searchParams'>,
  options: {
    defaultSort?: ArticleStreamSort;
  } = {},
): string {
  const defaultSort = isArticleSort(options.defaultSort)
    ? options.defaultSort
    : 'ranked';
  const sort = getActiveArticleSort(currentUrl, { defaultSort });

  const isStreamTarget =
    baseHref === '/' ||
    baseHref.startsWith('/?') ||
    baseHref === '/inbox' ||
    baseHref.startsWith('/inbox?') ||
    baseHref.startsWith('/feeds/');
  if (!isStreamTarget) return baseHref;

  const parsed = new URL(baseHref, 'http://feed-me-maybe.local');
  if (sort === defaultSort) {
    if (!parsed.searchParams.has('sort')) {
      return baseHref;
    }
    parsed.searchParams.delete('sort');
  } else {
    parsed.searchParams.set('sort', sort);
  }
  return `${parsed.pathname}${parsed.search}`;
}

export function isUnreadStreamContext(
  url: Pick<UrlLike, 'pathname' | 'searchParams'>,
  defaultFeedFilter: FeedStreamFilter = 'all',
): boolean {
  if (url.pathname === '/inbox') return true;
  if (isFeedStreamPathname(url.pathname)) {
    return resolveFeedUnreadOnly(
      url.searchParams.get('unread'),
      defaultFeedFilter,
    );
  }
  return false;
}

export function buildFeedStreamHref(
  feedId: string,
  currentUrl: Pick<UrlLike, 'pathname' | 'searchParams'>,
  options: {
    sidebarUnreadOnly?: boolean;
    defaultSort?: ArticleStreamSort;
    defaultFeedFilter?: FeedStreamFilter;
    encodeId?: boolean;
  } = {},
): string {
  const defaultSort = isArticleSort(options.defaultSort)
    ? options.defaultSort
    : 'ranked';
  const defaultFeedFilter = isFeedFilter(options.defaultFeedFilter)
    ? options.defaultFeedFilter
    : 'all';
  const sort = getActiveArticleSort(currentUrl, { defaultSort });
  const encodedId =
    options.encodeId === false ? feedId : encodeURIComponent(feedId);
  const params = new URLSearchParams();

  if (defaultFeedFilter !== 'unread') {
    const preferUnread =
      Boolean(options.sidebarUnreadOnly) ||
      isUnreadStreamContext(currentUrl, defaultFeedFilter);
    if (preferUnread) {
      params.set('unread', '1');
    }
  }

  if (sort !== defaultSort) {
    params.set('sort', sort);
  }

  const query = params.toString();
  return query ? `/feeds/${encodedId}?${query}` : `/feeds/${encodedId}`;
}

export function buildCategoryStreamHref(
  category: string,
  unreadOnly: boolean,
  sort: ArticleStreamSort = 'ranked',
  defaultSort: ArticleStreamSort = 'ranked',
): string {
  const params = new URLSearchParams();
  const trimmed = normalizeCategory(category);
  if (trimmed) {
    params.set('category', trimmed);
  }
  const normalizedDefault = isArticleSort(defaultSort) ? defaultSort : 'ranked';
  const normalizedSort = parseArticleSort(sort, normalizedDefault);
  if (normalizedSort !== normalizedDefault) {
    params.set('sort', normalizedSort);
  }
  const pathname = unreadOnly ? '/inbox' : '/';
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

export function getUnreadToggleHref(
  url: UrlLike,
  options: {
    defaultSort?: ArticleStreamSort;
    defaultFeedFilter?: FeedStreamFilter;
  } = {},
): string | null {
  const defaultSort = isArticleSort(options.defaultSort)
    ? options.defaultSort
    : 'ranked';
  const defaultFeedFilter = parseFeedFilter(options.defaultFeedFilter, 'all');

  if (url.pathname === '/' || url.pathname === '/inbox') {
    const category = normalizeCategory(url.searchParams.get('category'));
    const sort = getActiveArticleSort(url, { defaultSort });
    return buildCategoryStreamHref(
      category,
      url.pathname !== '/inbox',
      sort,
      defaultSort,
    );
  }

  const isSaved = url.pathname === '/saved';
  if (isSaved || isFeedStreamPathname(url.pathname)) {
    if (!isSaved && url.searchParams.get('showHidden')) return null;
    const toggleDefault: FeedStreamFilter = isSaved ? 'all' : defaultFeedFilter;
    const next = new URL(url.href);
    const currentUnread = resolveFeedUnreadOnly(
      next.searchParams.get('unread'),
      toggleDefault,
    );
    const nextUnread = !currentUnread;
    if (nextUnread) {
      if (toggleDefault === 'unread') {
        next.searchParams.delete('unread');
      } else {
        next.searchParams.set('unread', '1');
      }
    } else if (toggleDefault === 'unread') {
      next.searchParams.set('unread', '0');
    } else {
      next.searchParams.delete('unread');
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
  return buildCategorySearchHref(category, true);
}

export function buildCategorySearchHref(
  category: string,
  unreadOnly = false,
): string {
  const trimmed = normalizeCategory(category);
  if (!trimmed) {
    return unreadOnly ? '/search?q=is%3Aunread' : '/search';
  }
  const escaped = trimmed.replace(/"/g, '""');
  const q = unreadOnly
    ? `category:"${escaped}" is:unread`
    : `category:"${escaped}"`;
  const params = new URLSearchParams({ q });
  return `/search?${params.toString()}`;
}

export function buildFeedSearchHref(
  feedId: string | null | undefined,
  unreadOnly = false,
): string {
  const trimmed = (feedId ?? '').trim();
  if (!trimmed) {
    return unreadOnly ? '/search?q=is%3Aunread' : '/search';
  }
  const feedToken = `feed:${quoteSearchTokenIfNeeded(trimmed)}`;
  const q = unreadOnly ? `${feedToken} is:unread` : feedToken;
  const params = new URLSearchParams({ q });
  return `/search?${params.toString()}`;
}

export function buildScopedSearchHref(
  url: UrlLike,
  options: { defaultFeedFilter?: FeedFilter } = {},
): string {
  const pathname = url.pathname;
  const unreadParam = url.searchParams.get('unread');
  const hasExplicitUnread = unreadParam === '1' || unreadParam === 'true';

  const feedMatch = pathname.match(/^\/feeds\/([^/]+)$/);
  if (feedMatch) {
    let feedId = feedMatch[1];
    try {
      feedId = decodeURIComponent(feedId);
    } catch {
      // Keep raw segment if malformed percent-encoding.
    }
    const unreadOnly = resolveFeedUnreadOnly(
      unreadParam,
      options.defaultFeedFilter ?? 'all',
    );
    return buildFeedSearchHref(feedId, unreadOnly);
  }

  if (pathname === '/') {
    const category = normalizeCategory(url.searchParams.get('category') || '');
    if (category) {
      return buildCategorySearchHref(category, hasExplicitUnread);
    }
    if (hasExplicitUnread) {
      return '/search?q=is%3Aunread';
    }
    return '/search';
  }

  if (pathname === '/inbox') {
    const category = normalizeCategory(url.searchParams.get('category') || '');
    return buildCategorySearchHref(category, true);
  }

  if (pathname === '/saved') {
    const q = hasExplicitUnread ? 'is:saved is:unread' : 'is:saved';
    const params = new URLSearchParams({ q });
    return `/search?${params.toString()}`;
  }

  if (pathname === '/history') {
    const params = new URLSearchParams({ q: 'is:read' });
    return `/search?${params.toString()}`;
  }

  return '/search';
}

export type SearchReturnTarget = {
  href: string;
  label: string;
};

export function describeSearchReturnTarget(
  url: UrlLike | null | undefined,
  feeds: readonly { id: string; title?: string | null }[] = [],
): SearchReturnTarget | null {
  if (!url) return null;
  const pathname = url.pathname;
  const href = `${pathname}${url.search}`;

  const feedMatch = pathname.match(/^\/feeds\/([^/]+)$/);
  if (feedMatch) {
    let feedId = feedMatch[1];
    try {
      feedId = decodeURIComponent(feedId);
    } catch {
      // Keep raw segment if malformed.
    }
    const matched = feeds.find(
      (feed) => feed.id.trim().toLowerCase() === feedId.trim().toLowerCase(),
    );
    const label = matched?.title?.trim() || feedId;
    return { href, label };
  }

  if (pathname === '/') {
    const category = normalizeCategory(url.searchParams.get('category') || '');
    return { href, label: category || 'All Articles' };
  }

  if (pathname === '/inbox') {
    const category = normalizeCategory(url.searchParams.get('category') || '');
    return { href, label: category ? `${category} inbox` : 'Inbox' };
  }

  if (pathname === '/saved') {
    return { href, label: 'Saved' };
  }

  if (pathname === '/history') {
    return { href, label: 'History' };
  }

  return null;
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
    site_url?: string | null;
    title?: string | null;
    icon_url?: string | null;
    category?: string | null;
    unread_count?: number;
    enabled?: boolean | number;
    poll_suspended_reason?: string | null;
    last_http_status?: number | null;
    redirected_from_url?: string | null;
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
    sort: 'relevance' | 'recent' | 'oldest';
    pinned: boolean;
    unreadCount?: number;
    totalCount?: number;
    updatedAt?: number;
  }>;
  getUserId: () => string;
  getTotalFeeds: () => number;
  getPausedFeeds: () => number;
};
