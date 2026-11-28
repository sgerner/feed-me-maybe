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

let sessionBrowseSourcesOpen: boolean | undefined;
let sessionOpenCategories: string[] | undefined;
let sessionSidebarUnreadOnly: boolean | undefined;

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
    const trimmed = entry.trim();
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
  const trimmed = category.trim();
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
  const prevTrimmed = previousCategory.trim();
  const nextTrimmed = nextCategory.trim();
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
    const category = feed.category?.trim() || '';
    const list = grouped[category] || (grouped[category] = []);
    list.push(feed);
    visibleFeedCount += 1;
  }

  const groups = Object.entries(grouped)
    .filter(([, list]) => list.length > 0)
    .sort(([left], [right]) => left.localeCompare(right))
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
  const categoryParam = searchParams.get('category')?.trim() || '';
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
      const feedCategory = matched?.category?.trim() || '';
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
  const trimmed = category.trim();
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
    const category = url.searchParams.get('category')?.trim() || '';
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

  return null;
}

export function buildCategorySearchUnreadHref(category: string): string {
  const trimmed = category.trim();
  if (!trimmed) {
    return '/search?q=is%3Aunread';
  }
  const escaped = trimmed.replace(/"/g, '""');
  const params = new URLSearchParams({
    q: `category:"${escaped}" is:unread`,
  });
  return `/search?${params.toString()}`;
}
