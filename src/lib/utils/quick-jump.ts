import { normalizeCategory } from '#lib/category.ts';
import {
  buildPinnedSearchHref,
  isReadOnlySearchQuery,
} from '#lib/search-query.ts';
import {
  buildCategoryStreamHref,
  buildFeedStreamHref,
  getActiveArticleSort,
  isUnreadStreamContext,
  type ArticleStreamSort,
  type FeedStreamFilter,
  type UrlLike,
  withPreservedArticleSort,
} from './sidebar-state.ts';

export type QuickJumpKind = 'category' | 'feed' | 'search' | 'view' | 'command';

export type QuickJumpFeedInput = {
  id: string;
  title?: string | null;
  category?: string | null;
  unread_count?: number | null;
  icon_url?: string | null;
  enabled?: boolean | number | null;
};

export type QuickJumpSavedSearchInput = {
  id: string;
  name: string;
  query: string;
  sort: 'relevance' | 'recent' | 'oldest';
  unreadCount?: number | null;
  totalCount?: number | null;
};

export type QuickJumpCommandInput = {
  id: string;
  label: string;
  subtitle: string;
  badge?: string;
  keywords?: string[];
  disabled?: boolean;
};

type QuickJumpBaseItem = {
  id: string;
  label: string;
  subtitle: string;
  badge?: string;
  disabled?: boolean;
  keywords: string[];
};

export type QuickJumpNavigationItem = QuickJumpBaseItem & {
  kind: Exclude<QuickJumpKind, 'command'>;
  href: string;
};

export type QuickJumpCommandItem = QuickJumpBaseItem & {
  kind: 'command';
  commandId: string;
};

export type QuickJumpItem = QuickJumpNavigationItem | QuickJumpCommandItem;

const VIEW_DEFINITIONS: ReadonlyArray<{
  id: string;
  label: string;
  href: string;
  subtitle: string;
  keywords: string[];
  requiresOnline?: boolean;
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
    label: 'Settings: General',
    href: '/settings',
    subtitle: 'Settings · General preferences & reading',
    requiresOnline: true,
    keywords: [
      'settings',
      'general',
      'preferences',
      'configuration',
      'reading',
      'appearance',
    ],
  },
  {
    id: 'view:settings-ai',
    label: 'Settings: AI',
    href: '/settings/ai',
    subtitle: 'Settings · AI providers & models',
    requiresOnline: true,
    keywords: [
      'settings',
      'ai',
      'models',
      'providers',
      'llm',
      'openai',
      'anthropic',
      'gemini',
    ],
  },
  {
    id: 'view:settings-memory',
    label: 'Settings: Memory',
    href: '/settings/memory',
    subtitle: 'Settings · AI reader memory & interests',
    requiresOnline: true,
    keywords: ['settings', 'memory', 'interests', 'topics', 'profile'],
  },
  {
    id: 'view:settings-webhooks',
    label: 'Settings: Webhooks',
    href: '/settings/webhooks',
    subtitle: 'Settings · Webhooks & external services',
    requiresOnline: true,
    keywords: [
      'settings',
      'webhooks',
      'integrations',
      'services',
      'notifications',
    ],
  },
  {
    id: 'view:settings-tokens',
    label: 'Settings: Tokens',
    href: '/settings/tokens',
    subtitle: 'Settings · API tokens & access keys',
    requiresOnline: true,
    keywords: ['settings', 'tokens', 'api', 'keys', 'access'],
  },
  {
    id: 'view:settings-status',
    label: 'Settings: System',
    href: '/settings/status',
    subtitle: 'Settings · System status & diagnostics',
    requiresOnline: true,
    keywords: [
      'settings',
      'system',
      'status',
      'diagnostics',
      'health',
      'backup',
      'export',
    ],
  },
];

function buildSavedSearchHref(search: {
  query: string;
  sort: 'relevance' | 'recent' | 'oldest';
}): string {
  return buildPinnedSearchHref(search);
}

export function buildArticleSearchFallbackItem(
  rawQuery: string,
): QuickJumpNavigationItem | null {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return null;
  }
  const params = new URLSearchParams();
  params.set('q', trimmed);
  return {
    id: 'search:article-fallback',
    kind: 'search',
    label: `Search articles for "${trimmed}"`,
    subtitle: 'Search · Full-text search across all articles',
    href: `/search?${params.toString()}`,
    keywords: ['search', 'articles', 'full-text', trimmed.toLowerCase()],
  };
}

export function buildQuickJumpItems(options: {
  feeds: readonly QuickJumpFeedInput[];
  feedCategories?: readonly string[];
  savedSearches?: readonly QuickJumpSavedSearchInput[];
  commands?: readonly QuickJumpCommandInput[];
  currentUrl: Pick<UrlLike, 'pathname' | 'searchParams'>;
  sidebarUnreadOnly?: boolean;
  defaultSort?: ArticleStreamSort;
  defaultFeedFilter?: FeedStreamFilter;
  offline?: boolean;
}): QuickJumpItem[] {
  const {
    feeds,
    feedCategories = [],
    savedSearches = [],
    commands = [],
    currentUrl,
    sidebarUnreadOnly = false,
    defaultSort = 'ranked',
    defaultFeedFilter = 'all',
    offline = false,
  } = options;
  const preferUnreadCategory =
    Boolean(sidebarUnreadOnly) ||
    isUnreadStreamContext(currentUrl, defaultFeedFilter);
  const activeSort = getActiveArticleSort(currentUrl, { defaultSort });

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
    const isEnabled = feed.enabled !== false && feed.enabled !== 0;
    const stats = categoryStats.get(category) ?? {
      feedCount: 0,
      unreadCount: 0,
    };
    stats.feedCount += 1;
    if (isEnabled) {
      stats.unreadCount += Math.max(0, Number(feed.unread_count || 0));
    }
    categoryStats.set(category, stats);
  }

  const categoryItems: QuickJumpItem[] = Array.from(categoryStats.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([category, stats]) => ({
      id: `category:${category}`,
      kind: 'category',
      label: category,
      subtitle:
        stats.feedCount > 0
          ? `Category · ${stats.feedCount} ${stats.feedCount === 1 ? 'feed' : 'feeds'}`
          : 'Category · Paused feeds',
      badge: `${stats.unreadCount} unread`,
      href: buildCategoryStreamHref(
        category,
        preferUnreadCategory,
        activeSort,
        defaultSort,
      ),
      keywords: ['category', 'folder', category.toLowerCase()],
    }));

  const searchItems: QuickJumpItem[] = savedSearches.map((search) => {
    const readOnly = isReadOnlySearchQuery(search.query);
    const badge = readOnly
      ? typeof search.totalCount === 'number'
        ? `${Math.max(0, search.totalCount)} read`
        : undefined
      : typeof search.unreadCount === 'number'
        ? `${Math.max(0, search.unreadCount)} unread`
        : undefined;
    return {
      id: `search:${search.id}`,
      kind: 'search',
      label: search.name,
      subtitle: `Saved search · ${search.query}`,
      badge,
      href: buildSavedSearchHref(search),
      keywords: ['saved search', 'search', search.query.toLowerCase()],
    };
  });

  const commandItems: QuickJumpCommandItem[] = commands.map((command) => ({
    id: `command:${command.id}`,
    kind: 'command',
    commandId: command.id,
    label: command.label,
    subtitle: command.subtitle,
    badge: command.badge,
    disabled: command.disabled,
    keywords: [
      'command',
      'action',
      ...(command.keywords ?? []).map((kw) => kw.toLowerCase()),
    ],
  }));

  const viewItems: QuickJumpNavigationItem[] = VIEW_DEFINITIONS.map((view) => {
    const isOfflineDisabled = Boolean(offline && view.requiresOnline);
    return {
      id: view.id,
      kind: 'view',
      label: view.label,
      subtitle: view.subtitle,
      ...(isOfflineDisabled ? { badge: 'Offline', disabled: true } : {}),
      href: withPreservedArticleSort(view.href, currentUrl, { defaultSort }),
      keywords: ['view', 'page', ...view.keywords],
    };
  });

  const feedItems: QuickJumpNavigationItem[] = [...feeds]
    .sort((left, right) =>
      String(left.title || 'Untitled').localeCompare(
        String(right.title || 'Untitled'),
      ),
    )
    .map((feed) => {
      const title = feed.title?.trim() || 'Untitled';
      const category = normalizeCategory(feed.category);
      const isPaused = feed.enabled === false || feed.enabled === 0;
      const unread = Math.max(0, Number(feed.unread_count || 0));
      const baseSubtitle = category ? `Feed · ${category}` : 'Feed · Unsorted';
      return {
        id: `feed:${feed.id}`,
        kind: 'feed',
        label: title,
        subtitle: isPaused ? `${baseSubtitle} · Paused` : baseSubtitle,
        badge: isPaused
          ? 'Paused'
          : unread > 0
            ? `${unread} unread`
            : '0 unread',
        href: buildFeedStreamHref(feed.id, currentUrl, {
          sidebarUnreadOnly,
          defaultSort,
          defaultFeedFilter,
        }),
        keywords: [
          'feed',
          'source',
          ...(category ? [category.toLowerCase()] : ['unsorted']),
          ...(isPaused ? ['paused', 'archive'] : []),
        ],
      };
    });

  return [
    ...categoryItems,
    ...searchItems,
    ...commandItems,
    ...viewItems,
    ...feedItems,
  ];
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

const KIND_PRIORITY: Record<QuickJumpKind, number> = {
  category: 0,
  search: 1,
  command: 2,
  view: 3,
  feed: 4,
};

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
      KIND_PRIORITY[left.item.kind] - KIND_PRIORITY[right.item.kind] ||
      left.item.label.localeCompare(right.item.label),
  );

  return scored.map((entry) => entry.item);
}
