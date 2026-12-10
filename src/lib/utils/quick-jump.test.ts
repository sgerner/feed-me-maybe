import { describe, expect, it } from 'vitest';
import {
  buildArticleSearchFallbackItem,
  buildQuickJumpItems,
  filterQuickJumpItems,
  type QuickJumpItem,
} from './quick-jump';

function findHref(
  items: readonly QuickJumpItem[],
  id: string,
): string | undefined {
  const match = items.find((item) => item.id === id);
  return match && match.kind !== 'command' ? match.href : undefined;
}

describe('quick-jump utilities', () => {
  const feeds = [
    { id: 'f-ai', title: 'ArXiv AI', category: 'AI', unread_count: 5 },
    {
      id: 'f-quiet',
      title: 'Zero Unread Blog',
      category: 'Tech',
      unread_count: 0,
    },
    { id: 'f-root', title: 'Indie Notes', category: null, unread_count: 1 },
  ];
  const savedSearches = [
    {
      id: 's1',
      name: 'Rust Releases',
      query: 'rust is:unread',
      sort: 'recent' as const,
      unreadCount: 3,
    },
  ];

  it('includes categories, zero-unread feeds, saved searches, and views while preserving sort', () => {
    const items = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI', 'Tech', 'PausedOnly'],
      savedSearches,
      currentUrl: new URL('http://localhost/inbox?sort=newest'),
    });

    const aiCat = items.find((item) => item.id === 'category:AI');
    expect(aiCat).toMatchObject({
      kind: 'category',
      label: 'AI',
      badge: '5 unread',
      href: '/inbox?category=AI&sort=newest',
    });

    const pausedCat = items.find((item) => item.id === 'category:PausedOnly');
    expect(pausedCat).toMatchObject({
      kind: 'category',
      label: 'PausedOnly',
      badge: '0 unread',
    });

    const quietFeed = items.find((item) => item.id === 'feed:f-quiet');
    expect(quietFeed).toMatchObject({
      kind: 'feed',
      label: 'Zero Unread Blog',
      badge: '0 unread',
      href: '/feeds/f-quiet?unread=1&sort=newest',
    });

    const saved = items.find((item) => item.id === 'search:s1');
    expect(saved).toMatchObject({
      kind: 'search',
      label: 'Rust Releases',
      href: '/search?q=rust+is%3Aunread&sort=recent',
    });
  });

  it('opens feeds in Unread mode when sidebarUnreadOnly or global Unread default is active', () => {
    const onAllItems = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI', 'Tech'],
      currentUrl: new URL('http://localhost/?sort=oldest'),
      sidebarUnreadOnly: false,
      defaultSort: 'ranked',
      defaultFeedFilter: 'all',
    });
    expect(findHref(onAllItems, 'feed:f-ai')).toBe('/feeds/f-ai?sort=oldest');

    const sidebarUnreadItems = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI', 'Tech'],
      currentUrl: new URL('http://localhost/?sort=oldest'),
      sidebarUnreadOnly: true,
      defaultSort: 'ranked',
      defaultFeedFilter: 'all',
    });
    expect(findHref(sidebarUnreadItems, 'feed:f-ai')).toBe(
      '/feeds/f-ai?unread=1&sort=oldest',
    );
    expect(findHref(sidebarUnreadItems, 'category:AI')).toBe(
      '/inbox?category=AI&sort=oldest',
    );

    const globalDefaultItems = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI', 'Tech'],
      currentUrl: new URL('http://localhost/'),
      sidebarUnreadOnly: false,
      defaultSort: 'newest',
      defaultFeedFilter: 'unread',
    });
    expect(findHref(globalDefaultItems, 'feed:f-ai')).toBe('/feeds/f-ai');

    const rankedOverrideItems = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI', 'Tech'],
      currentUrl: new URL('http://localhost/inbox?sort=ranked'),
      sidebarUnreadOnly: false,
      defaultSort: 'newest',
      defaultFeedFilter: 'unread',
    });
    expect(findHref(rankedOverrideItems, 'feed:f-ai')).toBe(
      '/feeds/f-ai?sort=ranked',
    );
    expect(findHref(rankedOverrideItems, 'view:inbox')).toBe(
      '/inbox?sort=ranked',
    );
  });

  it('ranks exact and prefix matches ahead of substring matches across zero-unread feeds', () => {
    const items = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI', 'Tech'],
      savedSearches,
      currentUrl: new URL('http://localhost/'),
    });

    const aiMatches = filterQuickJumpItems(items, 'ai');
    expect(aiMatches[0]?.id).toBe('category:AI');
    expect(aiMatches.some((item) => item.id === 'feed:f-ai')).toBe(true);

    const quietMatches = filterQuickJumpItems(items, 'zero unread');
    expect(quietMatches[0]?.id).toBe('feed:f-quiet');

    const searchMatches = filterQuickJumpItems(items, 'rust');
    expect(searchMatches[0]?.id).toBe('search:s1');

    const viewMatches = filterQuickJumpItems(items, 'briefing');
    expect(viewMatches[0]?.id).toBe('view:digest');
  });

  it('includes paused feeds with Paused badge while keeping category unread counts active-only', () => {
    const items = buildQuickJumpItems({
      feeds: [
        {
          id: 'f-active',
          title: 'Active News',
          category: 'News',
          unread_count: 4,
          enabled: 1,
        },
        {
          id: 'f-paused',
          title: 'Archived Dispatch',
          category: 'News',
          unread_count: 9,
          enabled: 0,
        },
      ],
      feedCategories: ['News'],
      savedSearches: [],
      currentUrl: new URL('http://localhost/'),
    });

    const newsCategory = items.find((item) => item.id === 'category:News');
    expect(newsCategory).toMatchObject({
      kind: 'category',
      label: 'News',
      badge: '4 unread',
    });

    const pausedFeed = items.find((item) => item.id === 'feed:f-paused');
    expect(pausedFeed).toMatchObject({
      kind: 'feed',
      label: 'Archived Dispatch',
      subtitle: 'Feed · News · Paused',
      badge: 'Paused',
      href: '/feeds/f-paused',
    });
  });

  it('indexes all six settings sections and resolves subpage queries directly', () => {
    const items = buildQuickJumpItems({
      feeds: [],
      currentUrl: new URL('http://localhost/inbox?sort=newest'),
    });

    expect(findHref(items, 'view:settings')).toBe('/settings');
    expect(findHref(items, 'view:settings-ai')).toBe('/settings/ai');
    expect(findHref(items, 'view:settings-memory')).toBe('/settings/memory');
    expect(findHref(items, 'view:settings-webhooks')).toBe(
      '/settings/webhooks',
    );
    expect(findHref(items, 'view:settings-tokens')).toBe('/settings/tokens');
    expect(findHref(items, 'view:settings-status')).toBe('/settings/status');

    const aiResults = filterQuickJumpItems(items, 'ai');
    expect(aiResults[0]?.id).toBe('view:settings-ai');
    expect(aiResults.some((item) => item.id === 'view:settings')).toBe(false);

    const memoryResults = filterQuickJumpItems(items, 'memory');
    expect(memoryResults[0]?.id).toBe('view:settings-memory');

    const webhookResults = filterQuickJumpItems(items, 'webhooks');
    expect(webhookResults[0]?.id).toBe('view:settings-webhooks');
    expect(webhookResults.some((item) => item.id === 'view:settings')).toBe(
      false,
    );

    const tokenResults = filterQuickJumpItems(items, 'tokens');
    expect(tokenResults[0]?.id).toBe('view:settings-tokens');

    const systemResults = filterQuickJumpItems(items, 'system');
    expect(systemResults[0]?.id).toBe('view:settings-status');
    expect(systemResults.some((item) => item.id === 'view:settings')).toBe(
      false,
    );

    const statusResults = filterQuickJumpItems(items, 'status');
    expect(statusResults[0]?.id).toBe('view:settings-status');

    const generalResults = filterQuickJumpItems(items, 'general');
    expect(generalResults[0]?.id).toBe('view:settings');
  });

  it('disables all six /settings* views with Offline badges when offline while keeping supported views enabled', () => {
    const settingsIds = [
      'view:settings',
      'view:settings-ai',
      'view:settings-memory',
      'view:settings-webhooks',
      'view:settings-tokens',
      'view:settings-status',
    ];
    const supportedViewIds = [
      'view:all',
      'view:inbox',
      'view:search',
      'view:saved',
      'view:history',
      'view:digest',
      'view:feeds',
      'view:recovery',
    ];

    const offlineItems = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI'],
      savedSearches,
      currentUrl: new URL('http://localhost/inbox'),
      offline: true,
    });

    for (const id of settingsIds) {
      const item = offlineItems.find((entry) => entry.id === id);
      expect(item).toMatchObject({
        id,
        kind: 'view',
        badge: 'Offline',
        disabled: true,
      });
    }

    for (const id of supportedViewIds) {
      const item = offlineItems.find((entry) => entry.id === id);
      expect(item).toBeTruthy();
      expect(item?.disabled).toBeUndefined();
      expect(item?.badge).toBeUndefined();
    }

    const onlineItems = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI'],
      savedSearches,
      currentUrl: new URL('http://localhost/inbox'),
      offline: false,
    });

    for (const id of settingsIds) {
      const item = onlineItems.find((entry) => entry.id === id);
      expect(item).toBeTruthy();
      expect(item?.disabled).toBeUndefined();
      expect(item?.badge).toBeUndefined();
    }
  });

  it('includes and filters command items with disabled state and command priority', () => {
    const items = buildQuickJumpItems({
      feeds: [],
      commands: [
        {
          id: 'sync-feeds',
          label: 'Sync feeds',
          subtitle: 'Command · Refresh all RSS and web feeds',
          badge: 'Syncing…',
          disabled: true,
          keywords: ['refresh', 'sync'],
        },
        {
          id: 'add-feed',
          label: 'Add feed',
          subtitle: 'Command · Subscribe to a new RSS or Atom feed',
          badge: '+',
          keywords: ['subscribe'],
        },
      ],
      currentUrl: new URL('http://localhost/'),
    });

    const syncCmd = items.find((item) => item.id === 'command:sync-feeds');
    expect(syncCmd).toMatchObject({
      kind: 'command',
      commandId: 'sync-feeds',
      label: 'Sync feeds',
      badge: 'Syncing…',
      disabled: true,
    });

    const sMatches = filterQuickJumpItems(items, 's');
    expect(sMatches[0]?.id).toBe('command:sync-feeds');

    const subscribeMatches = filterQuickJumpItems(items, 'subscribe');
    expect(subscribeMatches[0]?.id).toBe('command:add-feed');
  });

  it('builds URL-encoded article-search fallback items and ignores blank queries', () => {
    expect(buildArticleSearchFallbackItem('')).toBeNull();
    expect(buildArticleSearchFallbackItem('   \t\n  ')).toBeNull();

    expect(
      buildArticleSearchFallbackItem('  rust & sqlite:fts5  '),
    ).toMatchObject({
      id: 'search:article-fallback',
      kind: 'search',
      label: 'Search articles for "rust & sqlite:fts5"',
      subtitle: 'Search · Full-text search across all articles',
      href: '/search?q=rust+%26+sqlite%3Afts5',
    });
  });
});
