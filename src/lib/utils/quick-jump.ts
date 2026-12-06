import { normalizeCategory } from '#lib/category.ts';
import {
  buildPinnedSearchHref,
  isReadOnlySearchQuery,
} from '#lib/search-query.ts';
import {
  buildCategoryStreamHref,
  getActiveArticleSort,
  type UrlLike,
  withPreservedArticleSort,
} from './sidebar-state.ts';

export type QuickJumpKind = 'category' | 'feed' | 'search' | 'view';

export type QuickJumpFeedInput = {
  id: string;
  title?: string | null;
  category?: string | null;
  enabled?: boolean | number | null;
  unread_count?: number | null;
  icon_url?: string | null;
};

export type QuickJumpSavedSearchInput = {
  id: string;
  name: string;
  query: string;
  sort: 'relevance' | 'recent';
  unreadCount?: number | null;
  totalCount?: number | null;
};

export type QuickJumpItem = {
  id: string;
  kind: QuickJumpKind;
  label: string;
  subtitle: string;
  badge?: string;
  href: string;
  keywords: string[];
  paused?: boolean;
  unreadCount?: number;
};

const VIEW_DEFINITIONS: ReadonlyArray<{
  id: string;
  label: string;
  href: string;
  subtitle: string;
  keywords: string[];
}> = [
  {
    id: 'view:all',
    label: 'All',
    href: '/',
    subtitle: 'View · Ranked & chronological stream',
    keywords: ['home', 'all articles', 'stream', 'every'],
  },
  {
    id: 'view:inbox',
    label: 'Unread',
    href: '/inbox',
    subtitle: 'View · Unread reading queue',
    keywords: ['inbox', 'unread stories', 'queue'],
  },
  {
    id: 'view:search',
    label: 'Search',
    href: '/search',
    subtitle: 'View · Full-text library search',
    keywords: ['find', 'query', 'filter'],
  },
  {
    id: 'view:saved',
    label: 'Saved',
    href: '/saved',
    subtitle: 'View · Bookmarked stories',
    keywords: ['bookmarks', 'starred', 'read later'],
  },
  {
    id: 'view:history',
    label: 'History',
    href: '/history',
    subtitle: 'View · Recently read stories',
    keywords: ['history', 'read', 'recent'],
  },
  {
    id: 'view:digest',
    label: 'Briefing',
    href: '/digest',
    subtitle: 'View · Daily AI briefing',
    keywords: ['digest', 'summary', 'daily'],
  },
  {
    id: 'view:feeds',
    label: 'Feeds',
    href: '/feeds',
    subtitle: 'View · Manage subscriptions & categories',
    keywords: ['subscriptions', 'sources', 'manage', 'categories', 'opml'],
  },
  {
    id: 'view:recovery',
    label: 'Review hidden & rejected',
    href: '/recovery',
    subtitle: 'View · Restore hidden or rejected articles',
    keywords: ['recovery', 'hidden', 'rejected', 'trash'],
  },
  {
    id: 'view:settings',
    label: 'Settings',
    href: '/settings',
    subtitle: 'View · Preferences, AI & webhooks',
    keywords: ['preferences', 'configuration', 'ai', 'webhooks', 'system'],
  },
];

function buildSavedSearchHref(search: {
  query: string;
  sort: 'relevance' | 'recent';
}): string {
  return buildPinnedSearchHref(search);
}

function isQuickJumpFeedEnabled(feed: QuickJumpFeedInput): boolean {
  return feed.enabled === undefined || feed.enabled === null
    ? true
    : Boolean(feed.enabled);
}

const KIND_PRIORITY: Record<QuickJumpKind, number> = {
  category: 0,
  search: 1,
  view: 2,
  feed: 3,
};

function quickJumpItemTier(item: QuickJumpItem): number {
  if (item.paused) return 2;
  if ((item.unreadCount ?? 0) > 0) return 0;
  return 1;
}

export function buildQuickJumpItems(options: {
  feeds: readonly QuickJumpFeedInput[];
  feedCategories?: readonly string[];
  savedSearches?: readonly QuickJumpSavedSearchInput[];
  currentUrl: Pick<UrlLike, 'pathname' | 'searchParams'>;
}): QuickJumpItem[] {
  const {
    feeds,
    feedCategories = [],
    savedSearches = [],
    currentUrl,
  } = options;
  const preferUnreadCategory = currentUrl.pathname === '/inbox';
  const activeSort = getActiveArticleSort(currentUrl);

  const categoryStats = new Map<
    string,
    { feedCount: number; unreadCount: number }
  >();
  for (const rawCategory of feedCategories) {
    const trimmed = normalizeCategory(rawCategory);
    if (trimmed && !categoryStats.has(trimmed)) {
      categoryStats.set(trimmed, { feedCount: 0, unreadCount: 0 });
    }
  }
  for (const feed of feeds) {
    const category = normalizeCategory(feed.category);
    if (!category) continue;
    const stats = categoryStats.get(category) ?? {
      feedCount: 0,
      unreadCount: 0,
    };
    if (isQuickJumpFeedEnabled(feed)) {
      stats.feedCount += 1;
      stats.unreadCount += Math.max(0, Number(feed.unread_count || 0));
    }
    categoryStats.set(category, stats);
  }

  const categoryItems: QuickJumpItem[] = Array.from(categoryStats.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([category, stats]) => {
      const paused = stats.feedCount === 0;
      return {
        id: `category:${category}`,
        kind: 'category',
        label: category,
        subtitle: paused
          ? 'Category · Paused feeds'
          : `Category · ${stats.feedCount} ${stats.feedCount === 1 ? 'feed' : 'feeds'}`,
        badge: `${stats.unreadCount} unread`,
        href: buildCategoryStreamHref(
          category,
          preferUnreadCategory,
          activeSort,
        ),
        keywords: [
          'category',
          'folder',
          category.toLowerCase(),
          ...(paused ? ['paused'] : []),
        ],
        paused,
        unreadCount: stats.unreadCount,
      };
    });

  const searchItems: QuickJumpItem[] = savedSearches.map((search) => {
    const readOnly = isReadOnlySearchQuery(search.query);
    const unreadCount =
      !readOnly && typeof search.unreadCount === 'number'
        ? Math.max(0, search.unreadCount)
        : 0;
    const badge = readOnly
      ? typeof search.totalCount === 'number'
        ? `${Math.max(0, search.totalCount)} read`
        : undefined
      : typeof search.unreadCount === 'number'
        ? `${unreadCount} unread`
        : undefined;
    return {
      id: `search:${search.id}`,
      kind: 'search',
      label: search.name,
      subtitle: `Saved search · ${search.query}`,
      badge,
      href: buildSavedSearchHref(search),
      keywords: ['saved search', 'search', search.query.toLowerCase()],
      paused: false,
      unreadCount,
    };
  });

  const viewItems: QuickJumpItem[] = VIEW_DEFINITIONS.map((view) => ({
    id: view.id,
    kind: 'view',
    label: view.label,
    subtitle: view.subtitle,
    href: withPreservedArticleSort(view.href, currentUrl),
    keywords: ['view', 'page', ...view.keywords],
    paused: false,
    unreadCount: 0,
  }));

  const feedItems: QuickJumpItem[] = [...feeds]
    .sort((left, right) =>
      String(left.title || 'Untitled').localeCompare(
        String(right.title || 'Untitled'),
      ),
    )
    .map((feed) => {
      const title = feed.title?.trim() || 'Untitled';
      const category = normalizeCategory(feed.category);
      const enabled = isQuickJumpFeedEnabled(feed);
      const unread = enabled ? Math.max(0, Number(feed.unread_count || 0)) : 0;
      return {
        id: `feed:${feed.id}`,
        kind: 'feed',
        label: title,
        subtitle: category ? `Feed · ${category}` : 'Feed · Unsorted',
        badge: !enabled
          ? 'Paused'
          : unread > 0
            ? `${unread} unread`
            : '0 unread',
        href: withPreservedArticleSort(
          `/feeds/${encodeURIComponent(feed.id)}`,
          currentUrl,
        ),
        keywords: [
          'feed',
          'source',
          ...(category ? [category.toLowerCase()] : ['unsorted']),
          ...(!enabled ? ['paused'] : []),
        ],
        paused: !enabled,
        unreadCount: unread,
      };
    });

  const combined = [
    ...categoryItems,
    ...searchItems,
    ...viewItems,
    ...feedItems,
  ];
  return combined
    .map((item, index) => ({ item, index }))
    .sort(
      (left, right) =>
        quickJumpItemTier(left.item) - quickJumpItemTier(right.item) ||
        KIND_PRIORITY[left.item.kind] - KIND_PRIORITY[right.item.kind] ||
        left.index - right.index,
    )
    .map((entry) => entry.item);
}

function scoreQuickJumpItem(item: QuickJumpItem, needle: string): number {
  const label = item.label.toLowerCase();
  const subtitle = item.subtitle.toLowerCase();
  const keywords = item.keywords.map((kw) => kw.toLowerCase());

  if (label === needle) return 100;
  if (label.startsWith(needle)) return 85;

  const words = label.split(/[\s/_-]+/);
  if (words.some((word) => word.startsWith(needle))) return 75;
  if (label.includes(needle)) return 60;
  if (keywords.some((kw) => kw === needle || kw.startsWith(needle))) return 45;
  if (subtitle.includes(needle) || keywords.some((kw) => kw.includes(needle))) {
    return 30;
  }

  // Support multi-token queries (e.g. "tech hn" or "category ai")
  const tokens = needle.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const haystack = `${label} ${subtitle} ${keywords.join(' ')}`;
    if (tokens.every((token) => haystack.includes(token))) {
      return 25;
    }
  }

  return 0;
}

export function filterQuickJumpItems(
  items: readonly QuickJumpItem[],
  rawQuery: string,
): QuickJumpItem[] {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) {
    return [...items];
  }

  const scored: Array<{ item: QuickJumpItem; score: number }> = [];
  for (const item of items) {
    const score = scoreQuickJumpItem(item, needle);
    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort(
    (left, right) =>
      right.score - left.score ||
      quickJumpItemTier(left.item) - quickJumpItemTier(right.item) ||
      KIND_PRIORITY[left.item.kind] - KIND_PRIORITY[right.item.kind] ||
      left.item.label.localeCompare(right.item.label),
  );

  return scored.map((entry) => entry.item);
}
